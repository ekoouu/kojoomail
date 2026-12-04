//! 和系统打交道的小事，Windows / macOS / Linux 各一份：用默认程序打开、在文件夹里选中、打开网址、给来自邮件的文件打网络来源标记

use std::path::Path;
use std::process::Command;

/// 用系统默认程序打开文件
pub fn open_path(p: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    let c = Command::new("explorer").arg(p).spawn();
    #[cfg(target_os = "macos")]
    let c = Command::new("open").arg(p).spawn();
    #[cfg(not(any(windows, target_os = "macos")))]
    let c = Command::new("xdg-open").arg(p).spawn();
    c.map(|_| ())
}

/// 打开文件所在的文件夹并选中它
pub fn reveal(p: &Path) {
    #[cfg(windows)]
    let _ = Command::new("explorer").arg("/select,").arg(p).spawn();
    #[cfg(target_os = "macos")]
    let _ = Command::new("open").arg("-R").arg(p).spawn();
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        // Linux：优先通过标准桌面总线高亮选中文件，失败时退回打开所在文件夹
        let shown = url::Url::from_file_path(p)
            .ok()
            .and_then(|u| {
                Command::new("dbus-send")
                    .args([
                        "--session",
                        "--dest=org.freedesktop.FileManager1",
                        "--type=method_call",
                        "/org/freedesktop/FileManager1",
                        "org.freedesktop.FileManager1.ShowItems",
                        &format!("array:string:{}", u.as_str()),
                        "string:",
                    ])
                    .status()
                    .ok()
            })
            .is_some_and(|s| s.success());
        if !shown {
            let dir = p.parent().unwrap_or(p);
            let _ = Command::new("xdg-open").arg(dir).spawn();
        }
    }
}

/// 用默认浏览器 / 邮件程序打开网址（调用方已经校验过协议）
pub fn open_url(u: &str) -> std::io::Result<()> {
    #[cfg(windows)]
    unsafe {
        // 不经过 rundll32：那样浏览器拿不到「切到前台」的许可，已开着的浏览器只在后面加个标签页，看起来像点了没反应。
        // 由本程序（正在前台）直接打开，并允许被打开的浏览器把窗口切到前面
        use windows::core::{w, PCWSTR};
        use windows::Win32::UI::Shell::ShellExecuteW;
        use windows::Win32::UI::WindowsAndMessaging::{AllowSetForegroundWindow, ASFW_ANY, SW_SHOWNORMAL};
        let _ = AllowSetForegroundWindow(ASFW_ANY);
        let url: Vec<u16> = u.encode_utf16().chain(Some(0)).collect();
        let r = ShellExecuteW(None, w!("open"), PCWSTR(url.as_ptr()), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL);
        // 返回值大于 32 才是成功
        if r.0 as isize <= 32 {
            return Err(std::io::Error::other(tr!("系统没能打开链接（错误 {}）", "The system couldn't open the link (error {})", r.0 as isize)));
        }
        Ok(())
    }
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg(u).spawn().map(|_| ())
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        Command::new("xdg-open").arg(u).spawn().map(|_| ())
    }
}

/// 标成「从网上下载的」（和浏览器下载的一样）：Windows 上 Office 用受保护视图打开、拦宏；macOS 上打开前由系统检查
pub fn mark_from_internet(p: &Path) {
    #[cfg(not(any(windows, target_os = "macos")))]
    let _ = p;
    #[cfg(windows)]
    {
        let mut ads = p.as_os_str().to_owned();
        ads.push(":Zone.Identifier");
        let _ = std::fs::write(std::path::PathBuf::from(ads), "[ZoneTransfer]\r\nZoneId=3\r\n");
    }
    #[cfg(target_os = "macos")]
    {
        let v = format!("0081;{:x};Kojoo Mail;", chrono::Utc::now().timestamp());
        let _ = Command::new("xattr").args(["-w", "com.apple.quarantine", &v]).arg(p).status();
    }
}

/// 最小化再打开时，不让窗口跟着「换屏」跑位置、变大小（Windows，几块屏缩放不一样时）。
///
/// 最小化的窗口被系统放在 (-32000, -32000)，离那儿最近的屏要是和原来那块缩放不一样，系统会发「缩放变了」
/// （有时在最小化期间发，有时在恢复的那一下发，给的新位置还跟鼠标在哪有关）。窗口库（tao）收到就照系统给的
/// 位置和大小改窗口：再打开时窗口跑到另一块屏上、变了大小。2026-12 一柯的三块屏（主屏 100%，左上方一块 150%）上实测。
/// 做法：这条消息说的缩放和窗口实际所在那块屏的对不上（或窗口还最小化着），就不往下传；
/// 用户自己拖窗口的过程中不管，照常传。拦过之后等窗口稳定下来对一遍：所在的屏真换了（那块屏没了）就补发一次。
/// 补发不能在恢复的当下做：那一刻系统报的缩放还是最小化时那个
#[cfg(windows)]
pub fn keep_size_when_minimized(hwnd: isize) {
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering::Relaxed};
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTONEAREST};
    use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
    use windows::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, IsIconic, KillTimer, SetTimer, WM_DPICHANGED, WM_ENTERSIZEMOVE, WM_EXITSIZEMOVE, WM_SIZE, WM_TIMER,
    };

    /// 窗口库以为的缩放（它最后一次收到的）
    static DPI: AtomicU32 = AtomicU32::new(0);
    /// 拦过消息，窗口稳定后要对一下
    static HELD: AtomicBool = AtomicBool::new(false);
    /// 用户正在拖窗口 / 拉大小
    static DRAGGING: AtomicBool = AtomicBool::new(false);
    const TIMER: usize = 0x4B4A_0001;
    const SIZE_MINIMIZED: usize = 1;

    /// 窗口实际所在那块屏的缩放（读不到是 0）
    unsafe fn screen_dpi(h: HWND) -> u32 {
        let (mut x, mut y) = (0u32, 0u32);
        let _ = GetDpiForMonitor(MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST), MDT_EFFECTIVE_DPI, &mut x, &mut y);
        x
    }

    unsafe extern "system" fn hook(h: HWND, msg: u32, wp: WPARAM, lp: LPARAM, _id: usize, _data: usize) -> LRESULT {
        match msg {
            WM_ENTERSIZEMOVE => DRAGGING.store(true, Relaxed),
            WM_EXITSIZEMOVE => DRAGGING.store(false, Relaxed),
            WM_DPICHANGED => {
                let new = (wp.0 & 0xffff) as u32;
                if !DRAGGING.load(Relaxed) {
                    let iconic = IsIconic(h).as_bool();
                    let here = if iconic { 0 } else { screen_dpi(h) };
                    if iconic || (here != 0 && here != new) {
                        HELD.store(true, Relaxed);
                        if !iconic {
                            SetTimer(Some(h), TIMER, 1500, None);
                        }
                        return LRESULT(0);
                    }
                }
                DPI.store(new, Relaxed);
            }
            WM_TIMER if wp.0 == TIMER => {
                let _ = KillTimer(Some(h), TIMER);
                if IsIconic(h).as_bool() || DRAGGING.load(Relaxed) || !HELD.swap(false, Relaxed) {
                    return LRESULT(0);
                }
                let (old, here) = (DPI.load(Relaxed), screen_dpi(h));
                let mut rc = RECT::default();
                if old != 0 && here != 0 && here != old && GetWindowRect(h, &mut rc).is_ok() {
                    DPI.store(here, Relaxed);
                    rc.right = rc.left + ((rc.right - rc.left) as i64 * here as i64 / old as i64) as i32;
                    rc.bottom = rc.top + ((rc.bottom - rc.top) as i64 * here as i64 / old as i64) as i32;
                    DefSubclassProc(h, WM_DPICHANGED, WPARAM(((here << 16) | here) as usize), LPARAM(&rc as *const RECT as isize));
                }
                return LRESULT(0);
            }
            _ => {}
        }
        let r = DefSubclassProc(h, msg, wp, lp);
        if msg == WM_SIZE && wp.0 != SIZE_MINIMIZED && HELD.load(Relaxed) {
            SetTimer(Some(h), TIMER, 1500, None);
        }
        r
    }

    unsafe {
        let h = HWND(hwnd as *mut core::ffi::c_void);
        DPI.store(windows::Win32::UI::HiDpi::GetDpiForWindow(h), Relaxed);
        let _ = SetWindowSubclass(h, Some(hook), 0x4B4A, 0);
    }
}
