//! Windows 通知底层：
//! 1. AUMID 进程绑定与 HKCU\Software\Classes\AppUserModelId 登记/注销；
//! 2. 读取 Windows 全局/应用通知开关与专注助手/锁屏状态（绝不绕过用户关闭的系统开关）；
//! 3. 通过 tauri-winrt-notification 同步发送 Windows 原生 Toast（显式控制 Sound::Mail vs 静音，避免 notify-rust 强插 silent="true"）；
//! 4. 纯便携版默认（及用户主动切换的兼容模式）使用的原生 Win32 右下角轻量不抢焦点卡片弹窗。

#![cfg(windows)]

use crate::notify::NotifTarget;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex, OnceLock};
use tauri::AppHandle;
use tauri_winrt_notification::{Duration as ToastDuration, IconCrop, Sound, Toast};
use windows::core::{w, HSTRING, PCWSTR};
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Gdi::{
    BeginPaint, CreateFontW, CreatePen, CreateSolidBrush, DeleteObject, DrawTextW, EndPaint, FillRect,
    InvalidateRect, LineTo, MoveToEx, RoundRect, SelectObject, SetBkMode, SetTextColor,
    CLEARTYPE_QUALITY, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DEFAULT_PITCH, DT_END_ELLIPSIS,
    DT_LEFT, DT_NOPREFIX, DT_SINGLELINE, DT_WORDBREAK, FF_SWISS, FW_NORMAL, FW_SEMIBOLD, HFONT,
    OUT_DEFAULT_PRECIS, PAINTSTRUCT, PS_SOLID, TRANSPARENT,
};
use windows::Win32::System::Diagnostics::Debug::MessageBeep;
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::GetDpiForSystem;
use windows::Win32::UI::Shell::{
    SHQueryUserNotificationState, SetCurrentProcessExplicitAppUserModelID, ShellExecuteW,
    QUNS_ACCEPTS_NOTIFICATIONS, QUNS_APP, QUNS_BUSY, QUNS_NOT_PRESENT, QUNS_PRESENTATION_MODE,
    QUNS_QUIET_TIME, QUNS_RUNNING_D3D_FULL_SCREEN,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetClientRect, GetMessageW,
    GetWindowLongPtrW, KillTimer, LoadCursorW, PostMessageW, RegisterClassExW, SetTimer,
    SetWindowLongPtrW, SetWindowPos, ShowWindow, SystemParametersInfoW, TranslateMessage,
    CS_DROPSHADOW, CS_HREDRAW, CS_VREDRAW, GWLP_USERDATA, HWND_TOPMOST, IDC_HAND, MB_ICONASTERISK,
    MSG, SPI_GETWORKAREA, SWP_NOACTIVATE, SWP_NOSIZE, SWP_NOZORDER, SW_SHOWNOACTIVATE,
    SW_SHOWNORMAL, WM_APP, WM_CLOSE, WM_DESTROY, WM_ERASEBKGND, WM_LBUTTONUP, WM_NCDESTROY,
    WM_PAINT, WM_RBUTTONUP, WM_TIMER, WNDCLASSEXW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
    WS_EX_TOPMOST, WS_POPUP,
};

const ICON_PNG: &[u8] = include_bytes!("../icons/128x128.png");

/// 检测是否由 Scoop 安装（portable 标记在，但 exe 位于 \scoop\apps\kojoomail\ 下）
pub fn is_scoop_install() -> bool {
    if crate::portable::dir().is_none() {
        return false;
    }
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let p = exe.to_string_lossy().to_lowercase().replace('/', "\\");
    p.contains("\\scoop\\apps\\kojoomail\\")
}

/// 将内置 PNG 图标落盘到数据目录供 Windows Toast 显示
pub fn ensure_icon_file(data_dir: &Path) -> Option<PathBuf> {
    let path = data_dir.join("notif-icon.png");
    let need = match std::fs::metadata(&path) {
        Ok(m) => m.len() != ICON_PNG.len() as u64,
        Err(_) => true,
    };
    if need {
        let _ = std::fs::create_dir_all(data_dir);
        if std::fs::write(&path, ICON_PNG).is_err() {
            return None;
        }
    }
    Some(path)
}

/// 绑定当前进程的 AUMID
pub fn bind_process_aumid(aumid: &str) -> Result<(), String> {
    let wide = HSTRING::from(aumid);
    unsafe { SetCurrentProcessExplicitAppUserModelID(PCWSTR(wide.as_ptr())) }
        .map_err(|e| format!("SetCurrentProcessExplicitAppUserModelID: {e}"))
}

/// 在当前用户注册表登记 AUMID（HKCU\Software\Classes\AppUserModelId\{aumid}），不写系统目录、不需要管理员权限
pub fn register_aumid(aumid: &str, data_dir: &Path) -> Result<(), String> {
    bind_process_aumid(aumid)?;
    let sub = format!(r"Software\Classes\AppUserModelId\{aumid}");
    let key = windows_registry::CURRENT_USER
        .create(&sub)
        .map_err(|e| format!("无法写入注册表 {sub}: {e}"))?;
    key.set_string("DisplayName", "Kojoo Mail")
        .map_err(|e| format!("写入 DisplayName 失败: {e}"))?;
    if let Some(icon) = ensure_icon_file(data_dir) {
        let win_path = icon.to_string_lossy().replace('/', "\\");
        let _ = key.set_string("IconUri", &win_path);
    }
    Ok(())
}

/// 检查 HKCU 下是否已登记指定 AUMID
pub fn is_aumid_registered(aumid: &str) -> bool {
    let sub = format!(r"Software\Classes\AppUserModelId\{aumid}");
    windows_registry::CURRENT_USER
        .open(&sub)
        .and_then(|k| k.get_string("DisplayName"))
        .is_ok_and(|s| !s.trim().is_empty())
}

/// 注销便携版或测试实例自己的 HKCU AUMID 项（只允许删除 co.kojoo.mail.p.* / co.kojoo.mail.test.* 前缀，绝不误删安装版）
pub fn unregister_portable_aumid(aumid: &str) -> Result<(), String> {
    if !aumid.starts_with("co.kojoo.mail.p.") && !aumid.starts_with("co.kojoo.mail.test.") {
        return Err("仅便携版可注销独立通知注册项".into());
    }
    let sub = format!(r"Software\Classes\AppUserModelId\{aumid}");
    match windows_registry::CURRENT_USER.remove_tree(&sub) {
        Ok(()) => Ok(()),
        Err(e) => {
            // 项本来就不存在也算清理完成
            if !is_aumid_registered(aumid) {
                Ok(())
            } else {
                Err(format!("注销注册表项失败: {e}"))
            }
        }
    }
}

pub struct OsNotifyProbe {
    pub system_enabled: Option<bool>,
    pub app_enabled: Option<bool>,
    pub focus_assist: &'static str,
}

/// 读取 Windows 系统通知总开关、应用独立开关和当前专注助手/全屏/锁屏状态
pub fn probe_os_state(aumid: &str) -> OsNotifyProbe {
    let system_enabled = windows_registry::CURRENT_USER
        .open(r"Software\Microsoft\Windows\CurrentVersion\PushNotifications")
        .and_then(|k| k.get_u32("ToastEnabled"))
        .ok()
        .map(|v| v != 0)
        .or(Some(true));

    let app_key = format!(r"Software\Microsoft\Windows\CurrentVersion\Notifications\Settings\{aumid}");
    let app_enabled = windows_registry::CURRENT_USER
        .open(&app_key)
        .and_then(|k| k.get_u32("Enabled"))
        .ok()
        .map(|v| v != 0)
        .or(Some(true));

    let focus_assist = match unsafe { SHQueryUserNotificationState() } {
        Ok(state) if state == QUNS_NOT_PRESENT => "locked",
        Ok(state) if state == QUNS_QUIET_TIME => "quiet",
        Ok(state) if state == QUNS_BUSY || state == QUNS_RUNNING_D3D_FULL_SCREEN || state == QUNS_PRESENTATION_MODE => {
            "busy"
        }
        Ok(state) if state == QUNS_ACCEPTS_NOTIFICATIONS || state == QUNS_APP => "available",
        _ => "unknown",
    };

    OsNotifyProbe { system_enabled, app_enabled, focus_assist }
}

pub fn session_is_locked() -> bool {
    matches!(unsafe { SHQueryUserNotificationState() }, Ok(s) if s == QUNS_NOT_PRESENT)
}

/// 打开 Windows「系统 → 通知」设置页
pub fn open_os_settings() -> Result<(), String> {
    let uri = HSTRING::from("ms-settings:notifications");
    let ret = unsafe { ShellExecuteW(None, w!("open"), PCWSTR(uri.as_ptr()), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL) };
    if (ret.0 as isize) <= 32 {
        return Err(crate::i18n::t("打不开 Windows 通知设置，请手动前往「设置 → 系统 → 通知」", "Couldn't open Windows Notification Settings. Open Settings → System → Notifications manually.").into());
    }
    Ok(())
}

/// 发送 Windows 原生 WinRT Toast，同步返回真实结果（不再吞错），显式传入 Sound::Mail 或静音
pub fn send_winrt_toast(
    app: &AppHandle,
    aumid: &str,
    icon_path: Option<&Path>,
    title: &str,
    line1: &str,
    line2: Option<&str>,
    sound: bool,
    target: Option<NotifTarget>,
) -> Result<(), String> {
    let mut toast = Toast::new(aumid)
        .title(title)
        .text1(line1)
        .duration(ToastDuration::Short)
        .sound(if sound { Some(Sound::Mail) } else { None });
    if let Some(l2) = line2.filter(|s| !s.trim().is_empty()) {
        toast = toast.text2(l2);
    }
    if let Some(ic) = icon_path.filter(|p| p.is_file()) {
        toast = toast.icon(ic, IconCrop::Square, "Kojoo Mail");
    }
    let h = app.clone();
    toast = toast.on_activated(move |_action| {
        crate::notify::open_verified_target(&h, target.as_ref());
        Ok(())
    });
    toast.show().map_err(|e| e.to_string())
}

// ---------------- 原生 Win32 轻量右下角弹窗（便携版默认 / 兼容模式） ----------------

const POPUP_CLASS: windows::core::PCWSTR = w!("KojooMailPopupToastV1");
const WM_KJM_SHOW: u32 = WM_APP + 11;
const WM_KJM_DISMISS_ALL: u32 = WM_APP + 12;
const TIMER_AUTOCLOSE: usize = 1;
const MAX_STACK: usize = 3;

struct PopupReq {
    app: AppHandle,
    title: String,
    line1: String,
    line2: Option<String>,
    sound: bool,
    dark: bool,
    target: Option<NotifTarget>,
}

struct PopupState {
    app: AppHandle,
    title: String,
    line1: String,
    line2: Option<String>,
    dark: bool,
    target: Option<NotifTarget>,
    dpi: i32,
    close_rect: RECT,
}

static POPUP_TX: OnceLock<Mutex<Option<(isize, mpsc::Sender<PopupReq>)>>> = OnceLock::new();
static ACTIVE_POPUPS: Mutex<Vec<isize>> = Mutex::new(Vec::new());

fn system_is_dark() -> bool {
    windows_registry::CURRENT_USER
        .open(r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize")
        .and_then(|k| k.get_u32("AppsUseLightTheme"))
        .map(|v| v == 0)
        .unwrap_or(false)
}

pub fn resolve_dark(theme_setting: &str) -> bool {
    match theme_setting {
        "dark" => true,
        "light" => false,
        _ => system_is_dark(),
    }
}

fn ensure_popup_thread() -> Result<(isize, mpsc::Sender<PopupReq>), String> {
    let cell = POPUP_TX.get_or_init(|| Mutex::new(None));
    let mut g = cell.lock().unwrap();
    if let Some((hwnd, tx)) = g.as_ref() {
        return Ok((*hwnd, tx.clone()));
    }
    let (tx, rx) = mpsc::channel::<PopupReq>();
    let (ready_tx, ready_rx) = mpsc::channel::<Result<isize, String>>();
    std::thread::Builder::new()
        .name("kjm-notify-popup".into())
        .spawn(move || popup_thread_main(rx, ready_tx))
        .map_err(|e| format!("无法创建通知弹窗线程: {e}"))?;
    let host_hwnd = ready_rx
        .recv()
        .map_err(|_| "通知弹窗线程未能就绪".to_string())??;
    *g = Some((host_hwnd, tx.clone()));
    Ok((host_hwnd, tx))
}

/// 在屏幕右下角展示一张不抢焦点的原生 Win32 轻量通知卡片（无需唤醒主窗口或 WebView2）
pub fn show_portable_popup(
    app: &AppHandle,
    title: &str,
    line1: &str,
    line2: Option<&str>,
    sound: bool,
    theme_setting: &str,
    target: Option<NotifTarget>,
) -> Result<(), String> {
    let (host_hwnd, tx) = ensure_popup_thread()?;
    let req = PopupReq {
        app: app.clone(),
        title: title.to_string(),
        line1: line1.to_string(),
        line2: line2.map(|s| s.to_string()).filter(|s| !s.trim().is_empty()),
        sound,
        dark: resolve_dark(theme_setting),
        target,
    };
    tx.send(req).map_err(|_| "通知弹窗队列已关闭".to_string())?;
    unsafe {
        let _ = PostMessageW(Some(HWND(host_hwnd as *mut core::ffi::c_void)), WM_KJM_SHOW, WPARAM(0), LPARAM(0));
    }
    Ok(())
}

/// 立即关闭全部可见的轻量通知卡片（锁屏或密码锁触发时调用）
pub fn dismiss_all_popups() {
    if let Some(cell) = POPUP_TX.get() {
        if let Some((host_hwnd, _)) = cell.lock().unwrap().as_ref() {
            unsafe {
                let _ = PostMessageW(Some(HWND(*host_hwnd as *mut core::ffi::c_void)), WM_KJM_DISMISS_ALL, WPARAM(0), LPARAM(0));
            }
        }
    }
}

fn scale(px: i32, dpi: i32) -> i32 {
    (px * dpi + 48) / 96
}

fn rgb(r: u8, g: u8, b: u8) -> COLORREF {
    COLORREF((r as u32) | ((g as u32) << 8) | ((b as u32) << 16))
}

fn work_area() -> RECT {
    let mut rc = RECT { left: 0, top: 0, right: 1280, bottom: 720 };
    unsafe {
        let _ = SystemParametersInfoW(SPI_GETWORKAREA, 0, Some((&mut rc as *mut RECT).cast()), Default::default());
    }
    rc
}

fn relayout_popups(dpi: i32) {
    let list: Vec<isize> = ACTIVE_POPUPS.lock().unwrap().clone();
    let wa = work_area();
    let margin = scale(16, dpi);
    let gap = scale(10, dpi);
    let mut bottom = wa.bottom - margin;
    for raw in list.iter().rev() {
        let hwnd = HWND(*raw as *mut core::ffi::c_void);
        let mut rc = RECT::default();
        unsafe {
            if GetClientRect(hwnd, &mut rc).is_ok() {
                let w = rc.right - rc.left;
                let h = rc.bottom - rc.top;
                let x = wa.right - margin - w;
                let y = bottom - h;
                let _ = SetWindowPos(hwnd, Some(HWND_TOPMOST), x, y, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE | SWP_NOZORDER);
                bottom = y - gap;
            }
        }
    }
}

fn spawn_one_popup(req: PopupReq) {
    let dpi = unsafe {
        let d = GetDpiForSystem() as i32;
        if d >= 72 { d } else { 96 }
    };
    let w = scale(360, dpi);
    let h = scale(if req.line2.is_some() { 104 } else { 84 }, dpi);
    let wa = work_area();
    let margin = scale(16, dpi);
    let x = wa.right - margin - w;
    let y = wa.bottom - margin - h;

    // 最多叠放 3 张，超出则先关最旧的一张（必须先释放锁再 DestroyWindow，避免 WM_DESTROY 同线程重入死锁）
    let to_close: Vec<isize> = {
        let mut list = ACTIVE_POPUPS.lock().unwrap();
        let mut out = Vec::new();
        while list.len() >= MAX_STACK {
            out.push(list.remove(0));
        }
        out
    };
    for old in to_close {
        unsafe {
            let _ = DestroyWindow(HWND(old as *mut core::ffi::c_void));
        }
    }

    let close_size = scale(24, dpi);
    let close_rect = RECT {
        left: w - close_size - scale(8, dpi),
        top: scale(8, dpi),
        right: w - scale(8, dpi),
        bottom: scale(8, dpi) + close_size,
    };
    let state = Box::new(PopupState {
        app: req.app,
        title: req.title,
        line1: req.line1,
        line2: req.line2,
        dark: req.dark,
        target: req.target,
        dpi,
        close_rect,
    });
    let ptr = Box::into_raw(state);
    let hinst = unsafe { GetModuleHandleW(None).unwrap_or_default() };
    let hwnd = unsafe {
        CreateWindowExW(
            WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            POPUP_CLASS,
            w!("Kojoo Mail"),
            WS_POPUP,
            x,
            y,
            w,
            h,
            None,
            None,
            Some(hinst.into()),
            None,
        )
    };
    let Ok(hwnd) = hwnd else {
        unsafe { drop(Box::from_raw(ptr)) };
        return;
    };
    unsafe {
        SetWindowLongPtrW(hwnd, GWLP_USERDATA, ptr as isize);
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        let _ = InvalidateRect(Some(hwnd), None, true);
        SetTimer(Some(hwnd), TIMER_AUTOCLOSE, 6500, None);
    }
    ACTIVE_POPUPS.lock().unwrap().push(hwnd.0 as isize);
    relayout_popups(dpi);
    if req.sound {
        unsafe {
            let _ = MessageBeep(MB_ICONASTERISK);
        }
    }
}

fn popup_thread_main(rx: mpsc::Receiver<PopupReq>, ready: mpsc::Sender<Result<isize, String>>) {
    let hinst = unsafe { GetModuleHandleW(None).unwrap_or_default() };
    let wc = WNDCLASSEXW {
        cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
        style: CS_HREDRAW | CS_VREDRAW | CS_DROPSHADOW,
        lpfnWndProc: Some(popup_wnd_proc),
        hInstance: hinst.into(),
        hCursor: unsafe { LoadCursorW(None, IDC_HAND).unwrap_or_default() },
        lpszClassName: POPUP_CLASS,
        ..Default::default()
    };
    let atom = unsafe { RegisterClassExW(&wc) };
    if atom == 0 {
        let _ = ready.send(Err("注册通知窗口类失败".into()));
        return;
    }
    // 创建一个不可见的辅助调度窗口用来收 WM_KJM_SHOW / WM_KJM_DISMISS_ALL
    let host_class = w!("KojooMailPopupHostV1");
    let hwc = WNDCLASSEXW {
        cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
        lpfnWndProc: Some(host_wnd_proc),
        hInstance: hinst.into(),
        lpszClassName: host_class,
        ..Default::default()
    };
    let _ = unsafe { RegisterClassExW(&hwc) };
    let host = unsafe {
        CreateWindowExW(Default::default(), host_class, w!(""), WS_POPUP, 0, 0, 0, 0, None, None, Some(hinst.into()), None)
    };
    let Ok(host) = host else {
        let _ = ready.send(Err("创建通知调度窗口失败".into()));
        return;
    };
    let _ = ready.send(Ok(host.0 as isize));

    let mut msg = MSG::default();
    while unsafe { GetMessageW(&mut msg, None, 0, 0).as_bool() } {
        if msg.hwnd == host && msg.message == WM_KJM_SHOW {
            while let Ok(req) = rx.try_recv() {
                spawn_one_popup(req);
            }
            continue;
        }
        if msg.hwnd == host && msg.message == WM_KJM_DISMISS_ALL {
            let all: Vec<isize> = ACTIVE_POPUPS.lock().unwrap().drain(..).collect();
            for raw in all {
                unsafe {
                    let _ = DestroyWindow(HWND(raw as *mut core::ffi::c_void));
                }
            }
            continue;
        }
        unsafe {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
}

unsafe extern "system" fn host_wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    DefWindowProcW(hwnd, msg, wparam, lparam)
}

unsafe fn make_font(dpi: i32, pt: i32, bold: bool) -> HFONT {
    CreateFontW(
        -scale(pt, dpi),
        0,
        0,
        0,
        if bold { FW_SEMIBOLD.0 as i32 } else { FW_NORMAL.0 as i32 },
        0,
        0,
        0,
        DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS,
        CLIP_DEFAULT_PRECIS,
        CLEARTYPE_QUALITY,
        (DEFAULT_PITCH.0 | FF_SWISS.0) as u32,
        w!("Segoe UI"),
    )
}

unsafe fn draw_text(hdc: windows::Win32::Graphics::Gdi::HDC, text: &str, rc: &mut RECT, color: COLORREF, font: HFONT, flags: u32) {
    let old = SelectObject(hdc, font.into());
    SetTextColor(hdc, color);
    let mut wide: Vec<u16> = text.encode_utf16().collect();
    let _ = DrawTextW(hdc, &mut wide, rc, windows::Win32::Graphics::Gdi::DRAW_TEXT_FORMAT(flags));
    SelectObject(hdc, old);
}

unsafe extern "system" fn popup_wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    match msg {
        WM_ERASEBKGND => LRESULT(1),
        WM_PAINT => {
            let mut ps = PAINTSTRUCT::default();
            let hdc = BeginPaint(hwnd, &mut ps);
            let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const PopupState;
            if !ptr.is_null() {
                let st = &*ptr;
                let mut rc = RECT::default();
                let _ = GetClientRect(hwnd, &mut rc);
                let dpi = st.dpi;

                let (bg, border, accent, ink, sec, muted) = if st.dark {
                    (rgb(30, 34, 42), rgb(54, 61, 74), rgb(224, 137, 107), rgb(236, 239, 244), rgb(186, 194, 206), rgb(142, 152, 168))
                } else {
                    (rgb(255, 255, 255), rgb(224, 220, 213), rgb(200, 109, 78), rgb(31, 42, 55), rgb(75, 85, 99), rgb(138, 148, 162))
                };

                let bg_brush = CreateSolidBrush(bg);
                let border_pen = CreatePen(PS_SOLID, 1, border);
                let old_b = SelectObject(hdc, bg_brush.into());
                let old_p = SelectObject(hdc, border_pen.into());
                let _ = FillRect(hdc, &rc, bg_brush);
                let _ = RoundRect(hdc, rc.left, rc.top, rc.right, rc.bottom, scale(8, dpi), scale(8, dpi));
                SelectObject(hdc, old_b);
                SelectObject(hdc, old_p);
                let _ = DeleteObject(bg_brush.into());
                let _ = DeleteObject(border_pen.into());

                // 左侧品牌色条
                let stripe = RECT { left: 1, top: 1, right: scale(5, dpi), bottom: rc.bottom - 1 };
                let acc_brush = CreateSolidBrush(accent);
                let _ = FillRect(hdc, &stripe, acc_brush);
                let _ = DeleteObject(acc_brush.into());

                SetBkMode(hdc, TRANSPARENT);
                let f_title = make_font(dpi, 13, true);
                let f_body = make_font(dpi, 13, false);
                let f_sub = make_font(dpi, 12, false);

                let pad_l = scale(16, dpi);
                let pad_r = scale(38, dpi);
                let mut r_title = RECT { left: pad_l, top: scale(12, dpi), right: rc.right - pad_r, bottom: scale(32, dpi) };
                draw_text(hdc, &st.title, &mut r_title, ink, f_title, (DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX).0);

                let mut r_l1 = RECT {
                    left: pad_l,
                    top: scale(36, dpi),
                    right: rc.right - scale(14, dpi),
                    bottom: if st.line2.is_some() { scale(58, dpi) } else { rc.bottom - scale(12, dpi) },
                };
                let l1_flags = if st.line2.is_some() {
                    (DT_LEFT | DT_SINGLELINE | DT_END_ELLIPSIS | DT_NOPREFIX).0
                } else {
                    (DT_LEFT | DT_WORDBREAK | DT_END_ELLIPSIS | DT_NOPREFIX).0
                };
                draw_text(hdc, &st.line1, &mut r_l1, sec, f_body, l1_flags);

                if let Some(l2) = &st.line2 {
                    let mut r_l2 = RECT { left: pad_l, top: scale(60, dpi), right: rc.right - scale(14, dpi), bottom: rc.bottom - scale(10, dpi) };
                    draw_text(hdc, l2, &mut r_l2, muted, f_sub, (DT_LEFT | DT_WORDBREAK | DT_END_ELLIPSIS | DT_NOPREFIX).0);
                }

                // 右上角 × 关闭图标
                let x_pen = CreatePen(PS_SOLID, scale(1, dpi).max(1), muted);
                let old_xp = SelectObject(hdc, x_pen.into());
                let cr = st.close_rect;
                let pad = scale(7, dpi);
                let _ = MoveToEx(hdc, cr.left + pad, cr.top + pad, None);
                let _ = LineTo(hdc, cr.right - pad, cr.bottom - pad);
                let _ = MoveToEx(hdc, cr.right - pad, cr.top + pad, None);
                let _ = LineTo(hdc, cr.left + pad, cr.bottom - pad);
                SelectObject(hdc, old_xp);
                let _ = DeleteObject(x_pen.into());

                let _ = DeleteObject(f_title.into());
                let _ = DeleteObject(f_body.into());
                let _ = DeleteObject(f_sub.into());
            }
            let _ = EndPaint(hwnd, &ps);
            LRESULT(0)
        }
        WM_LBUTTONUP => {
            let x = (lparam.0 & 0xFFFF) as i16 as i32;
            let y = ((lparam.0 >> 16) & 0xFFFF) as i16 as i32;
            let pt = POINT { x, y };
            let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const PopupState;
            let mut open: Option<(AppHandle, Option<NotifTarget>)> = None;
            if !ptr.is_null() {
                let st = &*ptr;
                let cr = st.close_rect;
                let hit_close = pt.x >= cr.left && pt.x <= cr.right && pt.y >= cr.top && pt.y <= cr.bottom;
                if !hit_close {
                    open = Some((st.app.clone(), st.target.clone()));
                }
            }
            let _ = DestroyWindow(hwnd);
            if let Some((app, target)) = open {
                crate::notify::open_verified_target(&app, target.as_ref());
            }
            LRESULT(0)
        }
        WM_RBUTTONUP | WM_TIMER | WM_CLOSE => {
            let _ = DestroyWindow(hwnd);
            LRESULT(0)
        }
        WM_DESTROY => {
            let _ = KillTimer(Some(hwnd), TIMER_AUTOCLOSE);
            let raw = hwnd.0 as isize;
            let mut list = ACTIVE_POPUPS.lock().unwrap();
            list.retain(|x| *x != raw);
            let dpi = {
                let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const PopupState;
                if !ptr.is_null() { (*ptr).dpi } else { 96 }
            };
            drop(list);
            relayout_popups(dpi);
            LRESULT(0)
        }
        WM_NCDESTROY => {
            let ptr = SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0) as *mut PopupState;
            if !ptr.is_null() {
                drop(Box::from_raw(ptr));
            }
            LRESULT(0)
        }
        _ => DefWindowProcW(hwnd, msg, wparam, lparam),
    }
}
