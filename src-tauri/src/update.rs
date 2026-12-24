//! 自动更新（tauri-plugin-updater）：启动 30 秒后查一次，之后每 6 小时一次；从托盘打开窗口时距上次超过 6 小时也顺手查一次。
//! 以前是每天一次：常驻托盘的用户最长要等一天才知道有新版（2026-12-16 发 0.4.0 后一柯自己就没收到）。每次只下载一个约 2 KB 的 latest.json
//! 有新版只发 update-available 事件，用户点了才下载安装。更新包用 .local/updater.key 签名，公钥在 tauri.conf.json，
//! 检查更新的地址和公钥在 tauri.conf.json 的 plugins.updater

use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tauri_plugin_updater::UpdaterExt;

/// 同一时刻只允许跑一次下载安装；RAII 保证出错 / 超时 / 提前返回都会清掉
static INSTALLING: AtomicBool = AtomicBool::new(false);
/// 上次后台检查的时间（0 = 还没查过，启动后那 30 秒里打开窗口不另查）
static LAST_CHECK: AtomicI64 = AtomicI64::new(0);
/// 后台检查正在进行（定时的和打开窗口顺手的不叠在一起）
static CHECKING: AtomicBool = AtomicBool::new(false);
const EVERY_SECS: i64 = 6 * 3600;

struct InstallGuard;
impl Drop for InstallGuard {
    fn drop(&mut self) {
        INSTALLING.store(false, Ordering::SeqCst);
    }
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    version: String,
    notes: String,
}

/// 这一份是不是由系统的包管理器装的、归它更新（比如 Arch 的 AUR 包）。是的话返回包管理器的名字。
/// 认的是打包时放的记号文件 /usr/share/kojoomail/package-managed（内容 = 名字，见 docs/aur.md）。
/// 这种装法下程序不能自己更新：它以为自己是 .deb 装的，会去调那个系统上没有的 dpkg，装上了也和包管理器记的文件对不上
pub fn managed_by() -> Option<String> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    managed_file()
}

fn managed_file() -> Option<String> {
    let name = std::fs::read_to_string("/usr/share/kojoomail/package-managed").ok()?;
    let name: String = name.trim().chars().filter(|c| !c.is_control()).take(40).collect();
    Some(if name.is_empty() { crate::i18n::t("系统的包管理器", "your package manager").to_string() } else { name })
}

fn managed_msg(m: &str) -> String {
    tr!("这一份 Kojoo Mail 是通过 {m} 安装的，请用它来更新（程序自己不更新，免得和它打架）", "This copy of Kojoo Mail was installed through {m}. Please update it there (the app doesn't update itself, to avoid conflicts).")
}

/// 便携版（见 portable.rs）不能自己装更新：更新包是安装程序，会装到系统的用户目录里去，变成另一份。
/// 有新版照样提示，点「更新」时告诉用户怎么换
fn portable_msg() -> String {
    crate::i18n::t(
        "这是便携版，不能自己更新。到 GitHub 发布页下载新的 portable 压缩包，解压后覆盖现在的文件（data 文件夹别删，数据都在里面）；用 Scoop 装的运行 scoop update kojoomail",
        "This is the portable build, which can't update itself. Download the new portable zip from the GitHub releases page and extract it over the current files (keep the data folder: everything is in there). If you installed with Scoop, run: scoop update kojoomail",
    )
    .into()
}

async fn check(app: &AppHandle) -> Result<Option<UpdateInfo>, String> {
    if let Some(m) = managed_by() {
        return Err(managed_msg(&m));
    }
    let u = app.updater().map_err(|e| e.to_string())?.check().await.map_err(|e| tr!("检查更新失败：{e}", "Couldn't check for updates: {e}"))?;
    Ok(u.map(|u| UpdateInfo { version: u.version.clone(), notes: u.body.clone().unwrap_or_default() }))
}

/// 查一次，有新版发 update-available。失败只写日志，不打扰用户
async fn background_check(app: &AppHandle) {
    if CHECKING.swap(true, Ordering::SeqCst) {
        return;
    }
    LAST_CHECK.store(crate::store::now(), Ordering::SeqCst);
    match check(app).await {
        Ok(Some(i)) => {
            crate::applog::info(&format!("发现新版本 {}", i.version));
            let _ = app.emit("update-available", i);
        }
        Ok(None) => {}
        Err(e) => crate::applog::warn(&e),
    }
    CHECKING.store(false, Ordering::SeqCst);
}

/// 窗口被打开时调：已经查过、而且距上次超过 6 小时，就顺手再查一次（不等下一个定时）
pub fn maybe_check(app: &AppHandle) {
    let last = LAST_CHECK.load(Ordering::SeqCst);
    if last == 0 || crate::store::now() - last < EVERY_SECS {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move { background_check(&app).await });
}

/// 后台定时检查（调试版和测试实例不查）
pub fn spawn(app: AppHandle) {
    if cfg!(debug_assertions) || std::env::var_os("KOJOOMAIL_DATA").is_some_and(|v| !v.is_empty()) {
        return;
    }
    if let Some(m) = managed_by() {
        crate::applog::info(&format!("这一份由 {m} 管理，不自己查更新"));
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(30)).await;
        loop {
            background_check(&app).await;
            tokio::time::sleep(Duration::from_secs(EVERY_SECS as u64)).await;
        }
    });
}

#[tauri::command]
pub async fn check_update(app: AppHandle) -> Result<Option<UpdateInfo>, String> {
    check(&app).await
}

/// 下载、验签、运行安装包（安装时程序会退出），装完重启。
/// 返回 Ok(false) 表示已经是最新版（前端直接收起卡片并提示），正常安装重启不会返回
#[tauri::command]
pub async fn install_update(app: AppHandle) -> Result<bool, String> {
    if let Some(m) = managed_by() {
        return Err(managed_msg(&m));
    }
    if crate::portable::dir().is_some() {
        return Err(portable_msg());
    }
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return Err(crate::i18n::t("正在下载更新，请稍候", "An update is already downloading").into());
    }
    let _guard = InstallGuard;
    let Some(u) = app
        .updater()
        .map_err(|e| e.to_string())?
        .check()
        .await
        .map_err(|e| tr!("检查更新失败：{e}", "Couldn't check for updates: {e}"))?
    else {
        return Ok(false);
    };
    let ver = u.version.clone();
    let notes = u.body.clone().unwrap_or_default();
    crate::applog::info(&format!("开始更新到 {ver}"));
    // 先把实际要装的版本号和说明同步给前端（防止期间发了更新版本导致卡片显示旧版本）
    let _ = app.emit("update-progress", serde_json::json!({ "version": &ver, "notes": &notes, "done": 0u64, "total": 0u64 }));
    // 下载进度报给界面右下角的更新卡片：每多 1% 报一次；下完开始安装时再报一次
    let (a1, a2) = (app.clone(), app.clone());
    let (v1, v2) = (ver.clone(), ver.clone());
    let (mut done, mut last) = (0u64, u64::MAX);
    tokio::time::timeout(
        Duration::from_secs(600),
        u.download_and_install(
            move |n, total| {
                done += n as u64;
                let total = total.filter(|&t| t > 0);
                let pct = total.map(|t| done * 100 / t).unwrap_or(done / (256 * 1024));
                if pct != last {
                    last = pct;
                    let _ = a1.emit("update-progress", serde_json::json!({ "version": &v1, "done": done, "total": total }));
                }
            },
            move || {
                let _ = a2.emit("update-progress", serde_json::json!({ "version": &v2, "installing": true }));
            },
        ),
    )
    .await
    .map_err(|_| {
        let msg = crate::i18n::t("下载更新超时，请检查网络后重试", "Update download timed out. Check your network and try again.").to_string();
        crate::applog::warn(&msg);
        msg
    })?
    .map_err(|e| {
        crate::applog::warn(&tr!("更新失败：{e}", "Update failed: {e}"));
        tr!("更新失败：{e}", "Update failed: {e}")
    })?;
    app.restart();
}
