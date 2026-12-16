/// 按界面语言选格式串：tr!("连不上 {host}", "Can't connect to {host}")；参数写法和 format! 一样
macro_rules! tr {
    ($zh:literal, $en:literal $(, $arg:expr)* $(,)?) => {
        if crate::i18n::en() { format!($en $(, $arg)*) } else { format!($zh $(, $arg)*) }
    };
}

mod ai;
mod applog;
mod assist;
mod backup;
mod commands;
mod graph;
mod i18n;
mod invoice;
mod lock;
mod mailbox;
mod mcp;
mod mcp_bridge;
mod mime;
mod net;
mod oauth;
mod os;
mod portable;
mod rules;
mod secret;
mod settings;
mod smtp;
mod store;
mod text;
mod thread;
mod update;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Listener, Manager, WindowEvent};
use tauri_plugin_notification::NotificationExt;
use tokio::sync::mpsc;

pub struct Ctx {
    pub app: tauri::AppHandle,
    pub store: Mutex<store::Store>,
    pub status: Mutex<HashMap<i64, mailbox::Status>>,
    pub workers: Mutex<HashMap<i64, mailbox::Worker>>,
    pub ai_tx: mpsc::UnboundedSender<ai::Job>,
    pub newmail_tx: mpsc::UnboundedSender<Vec<i64>>,
    /// 等 AI 结果再提醒的新邮件：id → 加入时间
    pub pending_notify: Mutex<HashMap<i64, i64>>,
    /// 等正文到了再提醒的验证码邮件（好把验证码放进通知）
    pub code_wait: Mutex<std::collections::HashSet<i64>>,
    pub pending_moves: Mutex<HashMap<u64, Vec<i64>>>,
    pub next_token: Mutex<u64>,
    pub settings_cache: Mutex<Option<settings::Settings>>,
    pub http: reqwest::Client,
}

/// 马上提醒；主题像验证码邮件、正文还没取的先等正文（预取完由 mailbox 调 `ai::code_ready`），
/// 最多等 15 秒（一次性的，不是轮询）：正文没取到也照常提醒，只是通知里没有验证码
fn notify_now_or_code(ctx: &Arc<Ctx>, id: i64) {
    if !ai::wait_code(ctx, id) {
        ai::notify_msg(ctx, id, None);
        return;
    }
    ctx.code_wait.lock().unwrap().insert(id);
    let c = ctx.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(15)).await;
        ai::code_ready(&c, id);
    });
}

#[cfg(windows)]
const WV_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,Translate,msEdgeTranslate,AutofillServerCommunication,OptimizationHints,MediaRouter,SpareRendererForSitePerProcess --disable-background-networking --disable-component-update --disable-sync --no-pings --disable-gpu";

/// 开机静默启动（--hidden）：前端启动完成时不弹窗口
pub static HIDDEN_START: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static TRAY_OK: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 本地标记（已读、重点）每改一次加一：同步线程拿服务器标记前后对一下，变了就不把旧标记写回本地
pub static FLAG_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 缩到托盘时让 WebView2 把内存降到最低（释放缓存、压缩页面），显示时恢复
pub fn set_low_memory(w: &tauri::WebviewWindow, low: bool) {
    #[cfg(not(windows))]
    let _ = (w, low);
    #[cfg(windows)]
    let _ = w.with_webview(move |wv| unsafe {
        use webview2_com::Microsoft::Web::WebView2::Win32::*;
        use windows::core::Interface;
        let Ok(core) = wv.controller().CoreWebView2() else { return };
        if let Ok(c19) = core.cast::<ICoreWebView2_19>() {
            let level = if low { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW } else { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL };
            let _ = c19.SetMemoryUsageTargetLevel(level);
        }
    });
}

/// 界面的缩放和窗口所在那块屏的对一下，对不上就改过来（Windows，几块屏缩放不一样时）。
/// 窗口藏着 / 最小化期间屏幕有变动（熄屏、接上或断开一块屏、远程连进来）时，界面那层可能还留着另一块屏的缩放，
/// 打开后内容偏大或偏小、过一会儿才跳回来。打开窗口、窗口拿到焦点时各对一次；真改了会记一行日志
pub fn sync_scale(w: &tauri::WebviewWindow) {
    #[cfg(windows)]
    {
        let Ok(h) = w.hwnd() else { return };
        let h = h.0 as isize;
        let _ = w.with_webview(move |wv| unsafe {
            use webview2_com::Microsoft::Web::WebView2::Win32::*;
            use windows::core::Interface;
            use windows::Win32::Foundation::HWND;
            use windows::Win32::Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTONEAREST};
            use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
            use windows::Win32::UI::WindowsAndMessaging::IsIconic;
            let h = HWND(h as *mut core::ffi::c_void);
            // 最小化着的窗口在屏幕外面，「所在的屏」不作数
            if IsIconic(h).as_bool() {
                return;
            }
            let (mut x, mut y) = (0u32, 0u32);
            if GetDpiForMonitor(MonitorFromWindow(h, MONITOR_DEFAULTTONEAREST), MDT_EFFECTIVE_DPI, &mut x, &mut y).is_err() || x == 0 {
                return;
            }
            let want = x as f64 / 96.0;
            let Ok(c3) = wv.controller().cast::<ICoreWebView2Controller3>() else { return };
            let mut cur = 0f64;
            if c3.RasterizationScale(&mut cur).is_ok() && (cur - want).abs() > 0.01 {
                let _ = c3.SetRasterizationScale(want);
                applog::info(&format!("界面缩放和屏幕对不上，已改正：{cur} → {want}"));
            }
        });
    }
    #[cfg(not(windows))]
    let _ = w;
}

/// 托盘菜单项：改界面语言时重设文字
pub struct TrayItems {
    open: MenuItem<tauri::Wry>,
    compose: MenuItem<tauri::Wry>,
    sync: MenuItem<tauri::Wry>,
    quit: MenuItem<tauri::Wry>,
}

impl TrayItems {
    pub fn set_texts(&self) {
        use i18n::t;
        let _ = self.open.set_text(t("打开 Kojoo Mail", "Open Kojoo Mail"));
        let _ = self.compose.set_text(t("写邮件", "New email"));
        let _ = self.sync.set_text(t("立即同步", "Sync now"));
        let _ = self.quit.set_text(t("退出", "Quit"));
    }
}

/// 磨砂玻璃用系统的亚克力材质：Windows 11 22H2（build 22621）起由系统绘制，拖动、缩放不卡；
/// 更早的系统透明窗口没有底或会卡，用不透明的
fn glass_supported() -> bool {
    if std::env::var_os("KOJOOMAIL_NO_GLASS").is_some() {
        return false;
    }
    #[cfg(windows)]
    {
        windows_registry::LOCAL_MACHINE
            .open(r"SOFTWARE\Microsoft\Windows NT\CurrentVersion")
            .and_then(|k| k.get_string("CurrentBuildNumber"))
            .ok()
            .and_then(|b| b.trim().parse::<u32>().ok())
            .is_some_and(|b| b >= 22621)
    }
    #[cfg(not(windows))]
    false
}

pub fn show_main(app: &tauri::AppHandle) {
    // 刚关到托盘、还没来得及锁上就又被打开：先锁上再显示
    lock::before_show(app);
    if let Some(w) = app.get_webview_window("main") {
        set_low_memory(&w, false);
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        sync_scale(&w);
    }
}

static BADGE_BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
static BADGE_LAST: std::sync::atomic::AtomicI64 = std::sync::atomic::AtomicI64::new(-1);

/// Mac 的 Dock 图标显示收件箱未读数（0 时清掉）。由 mail-changed 事件触发，不轮询；Windows 不支持角标，直接返回
pub fn refresh_badge(ctx: &Arc<Ctx>) {
    use std::sync::atomic::Ordering::Relaxed;
    if !cfg!(target_os = "macos") {
        return;
    }
    // 已经排了一次就不再排
    if BADGE_BUSY.swap(true, Relaxed) {
        return;
    }
    let c = ctx.clone();
    tauri::async_runtime::spawn(async move {
        // 400 毫秒是一次性的合并等待（一次同步会连发很多次 mail-changed），不是轮询
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        // 必须先清标记再数：数的过程中又来的变化才会再排一轮
        BADGE_BUSY.store(false, Relaxed);
        // 数据库锁只能在这个新开的任务里拿，不能在监听回调里直接拿：发 mail-changed 的线程有的还拿着锁，直接拿会卡死
        let n = {
            let st = c.store.lock().unwrap();
            commands::inbox_unread(&st.conn)
        };
        if BADGE_LAST.load(Relaxed) == n {
            return;
        }
        if let Some(w) = c.app.get_webview_window("main") {
            if w.set_badge_count(if n > 0 { Some(n) } else { None }).is_ok() {
                BADGE_LAST.store(n, Relaxed);
            }
        }
    });
}

/// 数据目录：测试时用 KOJOOMAIL_DATA 指定独立目录，不碰正式数据；便携版放在程序旁边的 data 里
pub(crate) fn data_dir() -> std::path::PathBuf {
    std::env::var_os("KOJOOMAIL_DATA")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| portable::dir().cloned())
        .unwrap_or_else(|| dirs::data_dir().unwrap_or_else(std::env::temp_dir).join("KojooMail"))
}

/// 临时文件夹（打开附件时解出来的文件、打印用的网页……）。安装版、每一份便携版、测试实例各用各的：
/// 共用的话，两边都有「第 1 封邮件的第 1 个附件 报价单.pdf」时后打开的会直接打开先打开的那一份，启动时还会互相清掉对方的
pub(crate) fn tmp_dir() -> std::path::PathBuf {
    let base = std::env::temp_dir();
    if let Some(v) = std::env::var_os("KOJOOMAIL_DATA").filter(|v| !v.is_empty()) {
        return base.join(format!("KojooMail-{}", portable::path_tag(std::path::Path::new(&v))));
    }
    match portable::tag() {
        Some(t) => base.join(format!("KojooMail-{t}")),
        None => base.join("KojooMail"),
    }
}

pub fn run() {
    // MCP：不开窗口、不连邮箱、不写日志、不做单实例检查（必须在 applog::init 和建 Builder 之前）
    if std::env::args().any(|a| a == "--mcp") {
        i18n::apply("auto");
        std::process::exit(mcp::run(&data_dir()));
    }
    // 读 PDF 文字的子进程（发票台账用，见 invoice::pdf_text）：只把文字打到标准输出就退出，不开窗口、不碰数据
    if let Some(i) = std::env::args().position(|a| a == "--pdf-text") {
        std::process::exit(std::env::args().nth(i + 1).map(|p| invoice::pdf_text_main(&p)).unwrap_or(1));
    }
    // 读到设置之前先按系统语言：启动失败的弹窗也能看懂；读到设置后按用户选的
    i18n::apply("auto");
    applog::init(&data_dir());
    let hidden_start = std::env::args().any(|a| a == "--hidden");
    HIDDEN_START.store(hidden_start, std::sync::atomic::Ordering::Relaxed);
    // 测试实例（KOJOOMAIL_DATA 指定独立数据目录）不做单实例检查，正式版开着也能跑测试
    let test_instance = std::env::var_os("KOJOOMAIL_DATA").is_some_and(|v| !v.is_empty());
    // 便携版：同一个文件夹只开一个（portable::claim），不参加「全机只开一个」——开着安装版也能开便携版，两边数据各放各的
    let portable = portable::dir().is_some();
    if portable && !test_instance {
        match portable::claim() {
            Ok(()) => {}
            Err(portable::Busy::Running) => {
                applog::notice(i18n::t("这个文件夹里的 Kojoo Mail 已经在运行了，看一下任务栏右下角的托盘图标。", "Kojoo Mail from this folder is already running. Look for its icon in the system tray."));
                return;
            }
            Err(portable::Busy::Other(e)) => {
                applog::notice(&tr!("便携版要把数据放在程序旁边的 data 文件夹里，但这个文件夹现在用不了（{e}）。请把整个文件夹放到能写入的位置再打开。", "The portable build keeps its data in the \"data\" folder next to the app, but that folder can't be used right now ({e}). Move the whole folder somewhere writable and try again."));
                return;
            }
        }
    }
    let mut builder = tauri::Builder::default();
    if !test_instance && !portable {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_main(app)));
    }
    let r = builder
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(tauri_plugin_autostart::MacosLauncher::LaunchAgent, Some(vec!["--hidden"])))
        .setup(move |app| {
            let dir = data_dir();
            // 上次打开附件时解出来的临时文件（正被别的程序占着的删不掉，跳过）
            let _ = std::fs::remove_dir_all(tmp_dir());
            let st = store::Store::open(&dir)?;
            // 便携版：凭据的名字要带上这份邮件库自己的编号，必须在读任何密码之前定下来
            portable::bind(&st.conn)?;
            // 「打开时验证密码」开着的话，窗口出来之前就先锁上
            lock::init(&st.conn, &dir);
            // 上次退出时没来得及执行的移动：恢复显示
            st.conn.execute("UPDATE messages SET moving=0 WHERE moving=1", [])?;
            // 上次退出时服务器那边还没移动完的：挪回原处，同步时按服务器实际情况对账
            st.undo_moves(None);
            // 挪回去之后各文件夹的未读数 / 总数要重算（这时可能没网，等不到同步来算）
            let accounts: Vec<i64> = st.conn.prepare("SELECT id FROM accounts").and_then(|mut q| q.query_map([], |r| r.get(0)).map(|it| it.filter_map(|x| x.ok()).collect())).unwrap_or_default();
            for a in accounts {
                let _ = st.refresh_counts(a);
            }
            let (ai_tx, ai_rx) = mpsc::unbounded_channel();
            let (nm_tx, mut nm_rx) = mpsc::unbounded_channel::<Vec<i64>>();
            let http = net::http_client()?;
            let ctx = Arc::new(Ctx {
                app: app.handle().clone(),
                store: Mutex::new(st),
                status: Mutex::new(HashMap::new()),
                workers: Mutex::new(HashMap::new()),
                ai_tx,
                newmail_tx: nm_tx,
                pending_notify: Mutex::new(HashMap::new()),
                code_wait: Mutex::new(std::collections::HashSet::new()),
                pending_moves: Mutex::new(HashMap::new()),
                next_token: Mutex::new(0),
                settings_cache: Mutex::new(None),
                http,
            });
            app.manage(ctx.clone());
            settings::keep_legacy_ai(&ctx);
            // 先把设置读进来（代理模式要在收信线程开始连接前生效）
            settings::load(&ctx);
            {
                let s = settings::load(&ctx);
                if s.mcp_read && s.mcp_write {
                    mcp_bridge::ensure(ctx.clone());
                } else {
                    mcp_bridge::stop();
                }
            }
            ai::spawn(ctx.clone(), ai_rx);
            // 启动一分半后补一次上次没分析成 / 没轮到的邮件（只这一次，不是轮询；等账号先连上、正文先取到）
            {
                let c = ctx.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(90)).await;
                    ai::catch_up(&c);
                });
            }
            update::spawn(app.handle().clone());

            // 点击系统新邮件通知直达对应邮件（#19）；必须在发出任何通知之前注册
            {
                let h = app.handle().clone();
                let _ = app.notification().on_action(move |ev| {
                    if ev.action_id() == "dismiss" {
                        return;
                    }
                    let msg_id = ev.notification().and_then(|n| ai::notif_msg_id(n.id()));
                    let h_ui = h.clone();
                    let _ = h.run_on_main_thread(move || show_main(&h_ui));
                    if let Some(id) = msg_id {
                        let _ = tauri::Emitter::emit(&h, "open-mail", id);
                    }
                });
            }

            // 新邮件提醒：会被 AI 分析的先等结果，其余马上提醒
            let c2 = ctx.clone();
            tauri::async_runtime::spawn(async move {
                while let Some(ids) = nm_rx.recv().await {
                    let mode = settings::load(&c2).notify;
                    if mode == "none" {
                        continue;
                    }
                    // 等了 10 分钟还没出结果的（正文一直没取到等）：别再等了，直接提醒
                    let stale: Vec<i64> = {
                        let mut p = c2.pending_notify.lock().unwrap();
                        let old: Vec<i64> = p.iter().filter(|(_, t)| store::now() - **t > 600).map(|(id, _)| *id).collect();
                        old.iter().for_each(|id| { p.remove(id); });
                        old
                    };
                    for id in stale {
                        let bulk: bool = c2.store.lock().unwrap().conn.query_row("SELECT bulk FROM messages WHERE id=?", [id], |r| r.get(0)).unwrap_or(true);
                        if mode == "all" || (mode == "important" && !bulk) {
                            ai::notify_msg(&c2, id, None);
                        }
                    }
                    for id in ids {
                        // 广告、通知、订阅：当场本地分类，只有「全部提醒」才弹
                        if ai::apply_local(&c2, id).is_some() {
                            if mode == "all" {
                                notify_now_or_code(&c2, id);
                            }
                            continue;
                        }
                        // 等 AI 分析完再弹的前提是它真会被分析：不在自动取正文范围里的信（一次来了四十多封时较早的那些）
                        // AI 拿不到正文，等下去提醒永远不来，直接按普通新信提醒
                        if ai::will_auto(&c2, id) && mailbox::in_prefetch(&c2, id) {
                            c2.pending_notify.lock().unwrap().insert(id, store::now());
                            let _ = c2.ai_tx.send(ai::Job::Auto(id));
                            // 十分钟还没等到结果就不等了。以前只在「下一批新信到的时候」才回头看有没有等超时的：
                            // 之后一直没新信的话，这一封的提醒就一直不发
                            let c3 = c2.clone();
                            tauri::async_runtime::spawn(async move {
                                tokio::time::sleep(std::time::Duration::from_secs(605)).await;
                                if c3.pending_notify.lock().unwrap().remove(&id).is_none() {
                                    return;
                                }
                                let mode = settings::load(&c3).notify;
                                let bulk: bool = c3.store.lock().unwrap().conn.query_row("SELECT bulk FROM messages WHERE id=?", [id], |r| r.get(0)).unwrap_or(true);
                                if mode == "all" || (mode == "important" && !bulk) {
                                    ai::notify_msg(&c3, id, None);
                                }
                            });
                        } else {
                            let bulk: bool = c2.store.lock().unwrap().conn.query_row("SELECT bulk FROM messages WHERE id=?", [id], |r| r.get(0)).unwrap_or(true);
                            if mode == "all" || !bulk {
                                notify_now_or_code(&c2, id);
                            }
                        }
                    }
                }
            });

            // 每个账号一个同步任务
            let ids: Vec<i64> = {
                let st = ctx.store.lock().unwrap();
                let mut q = st.conn.prepare("SELECT id FROM accounts ORDER BY sort, id")?;
                let v = q.query_map([], |r| r.get(0))?.filter_map(|x| x.ok()).collect();
                v
            };
            for id in ids {
                let w = mailbox::spawn(ctx.clone(), id);
                ctx.workers.lock().unwrap().insert(id, w);
            }

            // 主窗口（代码创建：测试时可以打开 WebView2 调试端口，正式版不开）
            let mut wb = tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::App("index.html".into()))
                .title("Kojoo Mail")
                .inner_size(1280.0, 820.0)
                .min_inner_size(960.0, 600.0)
                .visible(false)
                .center();
            #[cfg(windows)]
            {
                wb = wb.decorations(false);
            }
            #[cfg(target_os = "macos")]
            {
                wb = wb.title_bar_style(tauri::TitleBarStyle::Overlay).hidden_title(true);
            }
            #[cfg(any(target_os = "macos", target_os = "linux"))]
            {
                // 邮件正文里的链接：WebKit（macOS WKWebView / Linux WebKitGTK）不让页面在不允许脚本的正文框里收点击事件，
                // 点了以后是正文框自己发起跳转。在跳转发出去之前拦下来，把地址交给前端（Reader.tsx 的 mail-link），
                // 由它按老规矩处理（防钓鱼提醒、用浏览器打开、写信）。
                // 对应的 tauri.macos.conf.json / tauri.linux.conf.json 放开了正文框的 frame-src，
                // 所以这里是唯一拦着「网页载进程序窗口」的地方，别删、别放宽。
                // 程序自己的页面是 tauri:// 和 about:srcdoc，照常放行；网页地址一律不放（调试版放行本机的开发服务器）
                let h = app.handle().clone();
                wb = wb.on_navigation(move |url| {
                    let outside = match url.scheme() {
                        "http" | "https" => !(cfg!(debug_assertions) && url.host_str() == Some("localhost")),
                        "mailto" => true,
                        _ => false,
                    };
                    if outside {
                        let _ = tauri::Emitter::emit(&h, "mail-link", url.as_str());
                    }
                    !outside
                });
            }
            // WebView2 参数：在 Tauri 默认值上关掉邮件客户端用不到的后台功能
            #[cfg(windows)]
            {
                let mut args = String::from(WV_ARGS);
                if let Ok(extra) = std::env::var("KOJOOMAIL_WV_ARGS") {
                    args = format!("{args} {extra}");
                }
                if let Ok(port) = std::env::var("KOJOOMAIL_CDP_PORT") {
                    args = format!("{args} --remote-debugging-port={port}");
                }
                wb = wb.additional_browser_args(&args);
                // 测试实例的 WebView2 数据放在测试目录里：和正在运行的正式版共用会启动失败（参数不同）。
                // 便携版也放在自己的 data 里：不往系统的用户目录写东西
                if std::env::var_os("KOJOOMAIL_DATA").is_some_and(|v| !v.is_empty()) || portable::dir().is_some() {
                    wb = wb.data_directory(dir.join("webview"));
                }
            }
            // 磨砂玻璃（亚克力）：标题栏和侧栏透出窗口后面实际的内容（模糊后），像微信。
            // 不用云母（Mica）：它只取系统登记的壁纸，用 Wallpaper Engine 之类时颜色和屏幕上看到的对不上
            if glass_supported() {
                wb = wb
                    .transparent(true)
                    .effects(tauri::utils::config::WindowEffectsConfig {
                        effects: vec![tauri::window::Effect::Acrylic],
                        state: None,
                        radius: None,
                        color: None,
                        ..Default::default()
                    })
                    .initialization_script("window.__KJM_GLASS__ = true");
            }
            let main = wb.build()?;
            #[cfg(windows)]
            if let Ok(h) = main.hwnd() {
                os::keep_size_when_minimized(h.0 as isize);
            }
            if hidden_start {
                set_low_memory(&main, true);
            }
            // Mac 的 Dock 未读数：邮件有变化时重算（启动时先算一次）
            {
                let c = ctx.clone();
                app.listen_any("mail-changed", move |_| refresh_badge(&c));
            }
            refresh_badge(&ctx);

            // 托盘（文字按界面语言；改语言时 tray_texts 重设）
            settings::load(&ctx);
            let open = MenuItem::with_id(app, "open", "", true, None::<&str>)?;
            let compose = MenuItem::with_id(app, "compose", "", true, None::<&str>)?;
            let sync = MenuItem::with_id(app, "sync", "", true, None::<&str>)?;
            let sep = PredefinedMenuItem::separator(app)?;
            let quit = MenuItem::with_id(app, "quit", "", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &compose, &sync, &sep, &quit])?;
            let items = TrayItems { open, compose, sync, quit };
            items.set_texts();
            app.manage(items);
            let c3 = ctx.clone();
            let tray_res = TrayIconBuilder::with_id("main")
                .icon(app.default_window_icon().cloned().expect("icon"))
                .tooltip("Kojoo Mail")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(move |app, ev| match ev.id().as_ref() {
                    "open" => show_main(app),
                    "compose" => {
                        show_main(app);
                        let _ = tauri::Emitter::emit(app, "tray-compose", ());
                    }
                    "sync" => {
                        for w in c3.workers.lock().unwrap().values() {
                            w.send(mailbox::Op::SyncAll);
                        }
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, ev| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = ev {
                        show_main(tray.app_handle());
                    }
                })
                .build(app);
            match tray_res {
                Ok(_) => TRAY_OK.store(true, std::sync::atomic::Ordering::Relaxed),
                Err(err) => {
                    #[cfg(target_os = "linux")]
                    applog::warn(&format!("系统托盘不可用，已降级为普通窗口模式：{err}"));
                    #[cfg(not(target_os = "linux"))]
                    return Err(err.into());
                }
            }

            // 兜底：前端 4 秒内没把窗口显示出来就主动显示（开机静默启动除外）
            if !hidden_start {
                let h = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(std::time::Duration::from_secs(4)).await;
                    if let Some(w) = h.get_webview_window("main") {
                        if !w.is_visible().unwrap_or(true) {
                            set_low_memory(&w, false);
                            let _ = w.show();
                        }
                    }
                });
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::Focused(true) = event {
                if let Some(w) = window.app_handle().get_webview_window("main") {
                    sync_scale(&w);
                }
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                let ctx = window.state::<Arc<Ctx>>();
                if TRAY_OK.load(std::sync::atomic::Ordering::Relaxed) && settings::load(&ctx).close_to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                    // 开了「打开时验证密码」：窗口一收起就锁（先给界面一点时间把写到一半的邮件存成草稿，见 lock::request）
                    lock::request(window.app_handle());
                    if let Some(w) = window.app_handle().get_webview_window("main") {
                        set_low_memory(&w, true);
                    }
                }
            }
        })
        .invoke_handler({
            let handler: Box<dyn Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync> = Box::new(tauri::generate_handler![
            lock::lock_status,
            lock::lock_unlock,
            lock::lock_set,
            lock::lock_now,
            commands::bootstrap,
            commands::oauth_login,
            commands::mark_view_read,
            commands::oauth_cancel,
            commands::get_counts,
            commands::category_counts,
            commands::view_ids,
            assist::digest,
            assist::digest_overview,
            assist::ai_ask,
            assist::followup_set,
            assist::ai_followup,
            commands::get_folders,
            commands::list_messages,
            commands::search_server,
            commands::get_message,
            commands::thread_messages,
            commands::mark,
            commands::snooze,
            commands::move_to,
            commands::undo_move,
            commands::delete_forever,
            commands::create_folder,
            commands::rename_folder,
            commands::delete_folder,
            commands::open_folder,
            commands::empty_folder,
            commands::open_attachment,
            commands::preview_attachment,
            commands::save_all_attachments,
            commands::import_eml,
            commands::print_html,
            commands::sync_now,
            commands::test_account,
            commands::add_account,
            commands::update_account,
            commands::remove_account,
            commands::account_local_only,
            commands::retry_account,
            commands::account_order,
            commands::send_mail,
            commands::precheck_send,
            commands::send_ticket,
            commands::send_ticket_cancel,
            commands::save_draft,
            commands::list_drafts,
            commands::delete_draft,
            commands::contacts,
            commands::save_attachment,
            commands::open_url,
            commands::list_todos,
            commands::todo_set,
            commands::todo_add,
            commands::todo_delete,
            commands::todo_clear,
            commands::invoice_list,
            commands::invoice_detail,
            commands::invoice_update,
            commands::invoice_sync,
            commands::invoice_open,
            commands::invoice_export,
            commands::export_mail,
            commands::export_cancel,
            commands::invoice_project_save,
            commands::invoice_project_delete,
            commands::invoice_project_item,
            commands::ai_analyze,
            commands::ai_draft,
            commands::ai_rewrite,
            commands::ai_translate,
            rules::rule_list,
            rules::rule_save,
            rules::rule_delete,
            rules::rule_order,
            commands::save_settings,
            commands::set_ai_key,
            commands::ai_test,
            commands::ai_models,
            commands::export_diagnostics,
            backup::export_backup,
            backup::peek_backup,
            backup::import_backup,
            update::check_update,
            update::install_update,
            commands::ai_status,
            commands::status_list,
            commands::quit,
            commands::show_main,
            commands::ui_lang,
            ]);
            // 锁着的时候（「打开时验证密码」），界面的请求只放行白名单里的那几个，其余在这里统一拒掉：
            // 新加的命令不用各自记得检查，默认就是锁着不能调
            move |invoke| {
                if !lock::gate(invoke.message.command()) {
                    invoke.resolver.reject(i18n::t("已锁定，请先输入密码", "Locked. Enter the password first."));
                    return true;
                }
                handler(invoke)
            }
        })
        .build(tauri::generate_context!());
    match r {
        Ok(app) => app.run(|_h, _ev| {
            // macOS：点 Dock 图标时，关窗口缩到后台的主窗口要重新显示
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen { .. } = _ev {
                show_main(_h);
            }
        }),
        Err(e) => applog::fatal(&e.to_string()),
    }
}
