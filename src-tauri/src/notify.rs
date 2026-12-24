//! 桌面通知中心：
//! - 统一入口（新邮件、AI 分类完成、验证码正文就绪、测试通知）与最终状态重检；
//! - 4 档通知范围（all / normal / important / none）+ 分账号独立覆盖；
//! - 跨午夜免打扰时段、主窗口前台静默、3 档内容预览 + 锁屏/落锁过渡期严格脱敏；
//! - 内存去重 (account_id, folder_id, uidvalidity, uid) + 突发邮件合并；
//! - Windows 安装版/Scoop 自动注册 AUMID + 显式提示音，纯便携版默认轻量 Win32 右下角不抢焦点卡片；
//! - 绝不绕过用户关闭的系统通知开关与专注助手，提供脱敏诊断日志与局部原子保存。

use crate::store::now;
use crate::{ai, lock, mailbox, settings, text, Ctx};
use chrono::Timelike;
use rusqlite::OptionalExtension;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::State;
#[cfg(not(windows))]
use tauri_plugin_notification::NotificationExt;

type Res<T> = Result<T, String>;

const DEVICE_CFG_KEY: &str = "notify_device";
const IMPORTANT_AI_WAIT_SECS: u64 = 60;
const CODE_WAIT_SECS: u64 = 15;
const BURST_WINDOW_MS: u64 = 1500;
const DEDUP_CAP: usize = 1000;
const DIAG_CAP: usize = 30;

/// 仅存于本机 SQLite settings 表（key = "notify_device"），不进 "app"，不随 .kjm-backup 跨设备同步
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct DeviceNotifyConfig {
    #[serde(default)]
    pub channel: Option<String>,
    #[serde(default)]
    pub portable_registered: bool,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NotificationStatus {
    pub platform: String,
    pub install_kind: String,
    pub channel: String,
    pub aumid: String,
    pub portable_registered: bool,
    pub registered_in_registry: bool,
    pub system_enabled: Option<bool>,
    pub app_enabled: Option<bool>,
    pub quiet_hours_active: bool,
    pub focus_assist: String,
    pub can_open_os_settings: bool,
    pub last_error: Option<String>,
    pub last_success_at: Option<i64>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NotificationDiagEntry {
    pub at: i64,
    pub event: String,
    pub result: String,
    pub detail: String,
}

#[derive(Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct NotificationPatch {
    pub notify: Option<String>,
    pub notify_preview_mode: Option<String>,
    pub notify_sound: Option<bool>,
    pub notify_show_code: Option<bool>,
    pub notify_dnd_enabled: Option<bool>,
    pub notify_dnd_start: Option<u16>,
    pub notify_dnd_end: Option<u16>,
    pub notify_suppress_foreground: Option<bool>,
}

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct NotificationTestResult {
    pub ok: bool,
    pub channel: String,
    pub message: String,
}

/// 通知点击核验目标：保留完整邮件身份，防止删除旧邮件后 SQLite rowid 被新邮件复用导致点旧通知打开并标已读另一封邮件
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NotifTarget {
    pub msg_id: i64,
    pub account_id: i64,
    pub folder_id: i64,
    pub uid: u32,
    pub msgid: String,
}

#[derive(Clone, Debug)]
struct ReadyAlert {
    target: NotifTarget,
    who: String,
    account_label: String,
    subject: String,
    summary: Option<String>,
    code: Option<String>,
}

struct DiagState {
    entries: VecDeque<NotificationDiagEntry>,
    last_error: Option<String>,
    last_success_at: Option<i64>,
}

impl Default for DiagState {
    fn default() -> Self {
        Self { entries: VecDeque::new(), last_error: None, last_success_at: None }
    }
}

static DIAG: OnceLock<Mutex<DiagState>> = OnceLock::new();
static DEDUP: OnceLock<Mutex<(VecDeque<(i64, i64, u32, u32)>, HashSet<(i64, i64, u32, u32)>)>> = OnceLock::new();
static BURST: OnceLock<Mutex<(bool, Vec<ReadyAlert>)>> = OnceLock::new();
/// 非 Windows 系统通知 id → 完整邮件身份（上限 500 条循环淘汰，点击时核对原邮件仍在才跳转）
static NOTIF_MAP: OnceLock<Mutex<(i32, VecDeque<i32>, HashMap<i32, NotifTarget>)>> = OnceLock::new();

#[cfg(not(windows))]
fn alloc_notif_id(target: NotifTarget) -> i32 {
    let lock = NOTIF_MAP.get_or_init(|| Mutex::new((0, VecDeque::new(), HashMap::new())));
    let mut g = lock.lock().unwrap();
    let nid = if g.0 >= i32::MAX - 1 { 1 } else { g.0 + 1 };
    g.0 = nid;
    if g.1.len() >= 500 {
        if let Some(old) = g.1.pop_front() {
            g.2.remove(&old);
        }
    }
    g.1.push_back(nid);
    g.2.insert(nid, target);
    nid
}

pub fn notif_target(nid: i32) -> Option<NotifTarget> {
    NOTIF_MAP.get()?.lock().unwrap().2.get(&nid).cloned()
}

pub(crate) fn target_still_matches(conn: &rusqlite::Connection, t: &NotifTarget) -> bool {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM messages WHERE id = ?1 AND account_id = ?2 AND folder_id = ?3 AND uid = ?4 AND msgid = ?5 AND moving = 0)",
        rusqlite::params![t.msg_id, t.account_id, t.folder_id, t.uid, &t.msgid],
        |r| r.get::<_, bool>(0),
    )
    .unwrap_or(false)
}

/// 点击通知统一入口：先唤醒主窗口，仅当原邮件身份仍与库中记录完全吻合时才发 open-mail
pub fn open_verified_target(app: &tauri::AppHandle, target: Option<&NotifTarget>) {
    let h_ui = app.clone();
    let _ = app.run_on_main_thread(move || crate::show_main(&h_ui));
    let Some(t) = target else { return };
    use tauri::{Emitter, Manager};
    let ok = app
        .try_state::<Arc<Ctx>>()
        .is_some_and(|ctx| target_still_matches(&ctx.store.lock().unwrap().conn, t));
    if ok {
        let _ = app.emit("open-mail", t.msg_id);
    }
}

fn record_diag(event: &str, result: &str, detail: &str) {
    let cell = DIAG.get_or_init(|| Mutex::new(DiagState::default()));
    let mut g = cell.lock().unwrap();
    let ts = now();
    if result.starts_with("sent_") {
        g.last_success_at = Some(ts);
        g.last_error = None;
    } else if result == "error" || result == "suppressed_os_disabled" {
        g.last_error = Some(detail.to_string());
    }
    if g.entries.len() >= DIAG_CAP {
        g.entries.pop_front();
    }
    g.entries.push_back(NotificationDiagEntry {
        at: ts,
        event: event.to_string(),
        result: result.to_string(),
        detail: detail.chars().take(200).collect(),
    });
}

fn mark_dedup(key: (i64, i64, u32, u32)) -> bool {
    let cell = DEDUP.get_or_init(|| Mutex::new((VecDeque::new(), HashSet::new())));
    let mut g = cell.lock().unwrap();
    if g.1.contains(&key) {
        return false;
    }
    if g.0.len() >= DEDUP_CAP {
        if let Some(old) = g.0.pop_front() {
            g.1.remove(&old);
        }
    }
    g.0.push_back(key);
    g.1.insert(key);
    true
}

// ---------------- 安装形态、AUMID 与设备本地配置 ----------------

pub fn install_kind() -> &'static str {
    #[cfg(windows)]
    {
        if crate::notify_win::is_scoop_install() {
            "scoop"
        } else if crate::portable::dir().is_some() {
            "portable"
        } else {
            "installed"
        }
    }
    #[cfg(not(windows))]
    {
        "installed"
    }
}

pub fn is_test_instance() -> bool {
    std::env::var_os("KOJOOMAIL_DATA").is_some_and(|v| !v.is_empty())
}

pub fn current_aumid() -> String {
    if let Some(v) = std::env::var_os("KOJOOMAIL_DATA").filter(|v| !v.is_empty()) {
        return format!("co.kojoo.mail.test.{}", crate::portable::path_tag(std::path::Path::new(&v)));
    }
    match install_kind() {
        "portable" => format!("co.kojoo.mail.p.{}", crate::portable::tag().unwrap_or("default")),
        _ => "co.kojoo.mail".to_string(),
    }
}

pub fn load_device_cfg(ctx: &Ctx) -> DeviceNotifyConfig {
    let st = ctx.store.lock().unwrap();
    let raw: Option<String> = st
        .conn
        .query_row("SELECT value FROM settings WHERE key = ?", [DEVICE_CFG_KEY], |r| r.get(0))
        .optional()
        .ok()
        .flatten();
    raw.and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}

#[cfg(windows)]
fn save_device_cfg(ctx: &Ctx, cfg: &DeviceNotifyConfig) -> Res<()> {
    let json = serde_json::to_string(cfg).map_err(|e| e.to_string())?;
    let st = ctx.store.lock().unwrap();
    st.set_setting(DEVICE_CFG_KEY, &json).map_err(|e| e.to_string())
}

pub fn effective_channel(kind: &str, cfg: &DeviceNotifyConfig) -> &'static str {
    if !cfg!(windows) {
        return "system";
    }
    match kind {
        "portable" => {
            if cfg.channel.as_deref() == Some("system") && cfg.portable_registered {
                "system"
            } else {
                "portable"
            }
        }
        _ => {
            if cfg.channel.as_deref() == Some("portable") {
                "portable"
            } else {
                "system"
            }
        }
    }
}

/// 启动时初始化通知通道：安装版 / Scoop 自动登记 AUMID，纯便携版零注册表写入（除非用户曾显式勾选注册）
pub fn init(ctx: &Ctx) {
    #[cfg(windows)]
    {
        let kind = install_kind();
        let aumid = current_aumid();
        let cfg = load_device_cfg(ctx);
        let dir = crate::data_dir();
        let should_register = kind != "portable" || cfg.portable_registered;
        if should_register {
            match crate::notify_win::register_aumid(&aumid, &dir) {
                Ok(()) => record_diag("startup", "registered", &format!("kind={kind} aumid={aumid}")),
                Err(err) => {
                    crate::applog::warn(&format!("Windows 通知身份注册失败：{err}"));
                    record_diag("startup", "error", &format!("register failed: {err}"));
                }
            }
        } else {
            record_diag("startup", "ready", "kind=portable channel=portable zero_registry=true");
        }
    }
    #[cfg(not(windows))]
    {
        let _ = ctx;
        record_diag("startup", "ready", "channel=system");
    }
}

/// 密码锁触发或进入落锁过渡期时立即关闭仍在屏幕上的轻量卡片，防止残留隐私
pub fn on_lock() {
    #[cfg(windows)]
    crate::notify_win::dismiss_all_popups();
}

// ---------------- 策略与时间判断（纯函数，便于完整单测） ----------------

pub fn normalize_scope(v: &str) -> &'static str {
    match v {
        "all" => "all",
        "normal" => "normal",
        "important" => "important",
        "none" => "none",
        _ => "normal",
    }
}

/// 全局设成 "none"（全部关闭）时为最高总开关，覆盖所有账号设置，确保共享屏幕/专注时零弹窗泄漏
pub fn effective_scope(global: &str, account_mode: &str) -> &'static str {
    let g = normalize_scope(global);
    if g == "none" {
        return "none";
    }
    if account_mode.is_empty() || account_mode == "inherit" {
        g
    } else {
        normalize_scope(account_mode)
    }
}

pub fn effective_preview_mode(s: &settings::Settings) -> &'static str {
    match s.notify_preview_mode.as_str() {
        "full" => "full",
        "sender" => "sender",
        "hidden" => "hidden",
        _ => if s.notify_preview { "full" } else { "hidden" },
    }
}

/// 4 档通知范围判定
pub fn scope_allows(scope: &str, bulk: bool, ai_priority: Option<&str>, ai_category: Option<&str>, flagged: bool) -> bool {
    match normalize_scope(scope) {
        "none" => false,
        "all" => true,
        "normal" => !bulk && !matches!(ai_category, Some("通知" | "订阅")),
        "important" => {
            if flagged {
                return true;
            }
            if bulk || matches!(ai_category, Some("通知" | "订阅")) {
                return false;
            }
            match (ai_priority, ai_category) {
                (Some("high"), _) | (_, Some("询盘")) => true,
                (Some(_), _) => false,
                // AI 未配置、失败或超时（60s）时，不丢弃非群发普通新邮件
                (None, _) => true,
            }
        }
        _ => false,
    }
}

/// 判断当前分钟是否在免打扰时段内（支持同日如 12:00-14:00 及跨午夜如 22:00-08:00）
pub fn in_quiet_hours_at(now_min: u16, start: u16, end: u16) -> bool {
    if start >= 1440 || end >= 1440 || start == end {
        return false;
    }
    if start < end {
        now_min >= start && now_min < end
    } else {
        now_min >= start || now_min < end
    }
}

pub fn in_quiet_hours_now(s: &settings::Settings) -> bool {
    if !s.notify_dnd_enabled {
        return false;
    }
    let local = chrono::Local::now();
    let now_min = (local.hour() * 60 + local.minute()) as u16;
    in_quiet_hours_at(now_min, s.notify_dnd_start, s.notify_dnd_end)
}

/// 生成单封邮件通知的标题与正文行（应用 3 档预览、验证码独立开关、锁屏/落锁脱敏）
pub fn format_alert_content(
    who: &str,
    account_label: &str,
    subject: &str,
    summary: Option<&str>,
    code: Option<&str>,
    preview_mode: &str,
    show_code: bool,
    locked: bool,
) -> (String, String, Option<String>) {
    if locked || preview_mode == "hidden" {
        return ("Kojoo Mail".to_string(), crate::i18n::t("有一封新邮件", "New email").to_string(), None);
    }
    let title = if account_label.trim().is_empty() {
        who.to_string()
    } else {
        format!("{who} · {account_label}")
    };
    if preview_mode == "sender" {
        return (title, crate::i18n::t("有一封新邮件", "New email").to_string(), None);
    }
    let subj = if subject.trim().is_empty() {
        crate::i18n::t("（无主题）", "(no subject)").to_string()
    } else {
        subject.trim().to_string()
    };
    let line1 = if show_code {
        if let Some(c) = code.filter(|c| !c.trim().is_empty()) {
            format!("{} {c} · {subj}", crate::i18n::t("验证码", "Code"))
        } else {
            subj
        }
    } else {
        subj
    };
    let line2 = summary.map(|x| x.trim().to_string()).filter(|x| !x.is_empty());
    (title, line1, line2)
}

/// 生成突发多封合并通知的标题与正文
pub fn format_burst_content(count: usize, first_who: &str, preview_mode: &str, locked: bool) -> (String, String) {
    let title = "Kojoo Mail".to_string();
    if locked || preview_mode == "hidden" || first_who.trim().is_empty() {
        let body = tr!("收到 {count} 封新邮件", "{count} new emails");
        return (title, body);
    }
    let body = tr!("收到 {count} 封新邮件（含 {first_who} 等）", "{count} new emails (including {first_who})");
    (title, body)
}

/// 解析 macOS `ioreg -n Root -d1` 输出判断屏幕是否锁定；无法可靠解析时 fail-closed 返回 true（隐藏通知内容）
#[cfg(any(target_os = "macos", test))]
pub(crate) fn parse_macos_ioreg_locked(output: &str) -> bool {
    if output.contains("\"CGSSessionScreenIsLocked\" = Yes") || output.contains("CGSSessionScreenIsLocked = 1") {
        return true;
    }
    if output.contains("\"IOConsoleUsers\"") {
        // 只要存在当前桌面会话且没有 ScreenIsLocked=Yes 才视为已解锁
        if output.contains("\"CGSSessionScreenIsLocked\" = No")
            || output.contains("\"kCGSSessionOnConsoleKey\" = Yes")
        {
            return false;
        }
    }
    true
}

/// 解析 Linux `loginctl LockedHint` / `org.freedesktop.ScreenSaver.GetActive` 输出；均不可靠时 fail-closed 返回 true（隐藏通知内容）
#[cfg(any(target_os = "linux", test))]
pub(crate) fn parse_linux_locked(loginctl_out: Option<&str>, screensaver_out: Option<&str>) -> bool {
    let ss_locked = screensaver_out.and_then(|raw| {
        let low = raw.trim().to_ascii_lowercase();
        if low.contains("true") {
            Some(true)
        } else if low.contains("false") {
            Some(false)
        } else {
            None
        }
    });
    if ss_locked == Some(true) {
        return true;
    }
    let lc_locked = loginctl_out.and_then(|raw| match raw.trim().to_ascii_lowercase().as_str() {
        "yes" | "true" | "1" => Some(true),
        "no" | "false" | "0" => Some(false),
        _ => None,
    });
    match (lc_locked, ss_locked) {
        (Some(true), _) => true,
        (Some(false), _) | (_, Some(false)) => false,
        // 两者都无法可靠判断时默认按锁屏脱敏，绝不泄露发件人/主题/验证码
        _ => true,
    }
}

fn os_session_locked() -> bool {
    #[cfg(windows)]
    {
        crate::notify_win::session_is_locked()
    }
    #[cfg(target_os = "macos")]
    {
        let out = std::process::Command::new("ioreg")
            .args(["-n", "Root", "-d1"])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| String::from_utf8(o.stdout).ok());
        match out {
            Some(s) => parse_macos_ioreg_locked(&s),
            None => true,
        }
    }
    #[cfg(target_os = "linux")]
    {
        let sid = std::env::var("XDG_SESSION_ID").ok().filter(|s| !s.trim().is_empty()).unwrap_or_else(|| "auto".into());
        let lc = std::process::Command::new("loginctl")
            .args(["show-session", &sid, "-p", "LockedHint", "--value"])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| String::from_utf8(o.stdout).ok());
        let ss = std::process::Command::new("gdbus")
            .args([
                "call",
                "--session",
                "--dest",
                "org.freedesktop.ScreenSaver",
                "--object-path",
                "/org/freedesktop/ScreenSaver",
                "--method",
                "org.freedesktop.ScreenSaver.GetActive",
            ])
            .output()
            .ok()
            .filter(|o| o.status.success())
            .and_then(|o| String::from_utf8(o.stdout).ok());
        parse_linux_locked(lc.as_deref(), ss.as_deref())
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        true
    }
}

fn is_app_foreground(ctx: &Ctx) -> bool {
    if lock::is_locked_or_pending() {
        return false;
    }
    use tauri::Manager;
    let Some(w) = ctx.app.get_webview_window("main") else {
        return false;
    };
    let visible = w.is_visible().unwrap_or(false);
    let focused = w.is_focused().unwrap_or(false);
    let minimized = w.is_minimized().unwrap_or(false);
    visible && focused && !minimized
}

// ---------------- 新邮件接入、AI 联动、验证码等待、统一出口 ----------------

fn notify_now_or_code(ctx: &Arc<Ctx>, id: i64, s: &settings::Settings) {
    let preview = effective_preview_mode(s);
    if preview == "full" && s.notify_show_code && ai::wait_code(ctx, id) {
        ctx.code_wait.lock().unwrap().insert(id);
        let c = ctx.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_secs(CODE_WAIT_SECS)).await;
            code_ready(&c, id);
        });
        return;
    }
    submit_msg(ctx, id, None);
}

pub fn code_ready(ctx: &Arc<Ctx>, id: i64) {
    if ctx.code_wait.lock().unwrap().remove(&id) {
        submit_msg(ctx, id, None);
    }
}

/// 后台新邮件主入口（由 lib.rs 的 nm_rx 消费者调用）：
/// - all / normal：规则后立刻发通知（绝不卡等 AI），同时后台照常排队 AI 分析；
/// - important：星标立刻发，其余需等 AI 的最多等 60 秒（不再是 600 秒）。
pub fn on_new_mail(ctx: &Arc<Ctx>, ids: Vec<i64>) {
    let s = settings::load(ctx);
    // 清理滞留超过 60 秒的待 AI 提醒条目
    let stale: Vec<i64> = {
        let mut p = ctx.pending_notify.lock().unwrap();
        let old: Vec<i64> = p
            .iter()
            .filter(|(_, t)| now() - **t > IMPORTANT_AI_WAIT_SECS as i64)
            .map(|(id, _)| *id)
            .collect();
        for id in &old {
            p.remove(id);
        }
        old
    };
    for id in stale {
        submit_msg(ctx, id, None);
    }

    for id in ids {
        // 先跑本地规则分类（不进 AI 队列）
        let local_cat = ai::apply_local(ctx, id);
        let meta: Option<(bool, bool, String)> = {
            let st = ctx.store.lock().unwrap();
            st.conn
                .query_row(
                    "SELECT m.bulk != 0, m.flagged != 0, a.notify_mode
                     FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.id = ?",
                    [id],
                    |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
                )
                .optional()
                .ok()
                .flatten()
        };
        let Some((bulk, flagged, acc_mode)) = meta else {
            continue;
        };
        let scope = effective_scope(&s.notify, &acc_mode);
        let will_ai = local_cat.is_none() && ai::will_auto(ctx, id) && mailbox::in_prefetch(ctx, id);

        match scope {
            "none" => {
                if will_ai {
                    let _ = ctx.ai_tx.send(ai::Job::Auto(id));
                }
                record_diag("new_mail", "suppressed_scope", "scope=none");
            }
            "all" => {
                if will_ai {
                    let _ = ctx.ai_tx.send(ai::Job::Auto(id));
                }
                notify_now_or_code(ctx, id, &s);
            }
            "normal" => {
                if bulk || local_cat.is_some() {
                    record_diag("new_mail", "suppressed_scope", "scope=normal bulk");
                } else {
                    if will_ai {
                        let _ = ctx.ai_tx.send(ai::Job::Auto(id));
                    }
                    notify_now_or_code(ctx, id, &s);
                }
            }
            "important" => {
                if flagged {
                    if will_ai {
                        let _ = ctx.ai_tx.send(ai::Job::Auto(id));
                    }
                    notify_now_or_code(ctx, id, &s);
                } else if bulk || local_cat.is_some() {
                    record_diag("new_mail", "suppressed_scope", "scope=important bulk");
                } else if will_ai {
                    ctx.pending_notify.lock().unwrap().insert(id, now());
                    let _ = ctx.ai_tx.send(ai::Job::Auto(id));
                    let c3 = ctx.clone();
                    tauri::async_runtime::spawn(async move {
                        tokio::time::sleep(std::time::Duration::from_secs(IMPORTANT_AI_WAIT_SECS + 2)).await;
                        if c3.pending_notify.lock().unwrap().remove(&id).is_none() {
                            return;
                        }
                        record_diag("new_mail", "ai_timeout_fallback", "60s_elapsed");
                        submit_msg(&c3, id, None);
                    });
                } else {
                    notify_now_or_code(ctx, id, &s);
                }
            }
            _ => {}
        }
    }
}

/// AI 分析完成后回调（仅处理仍在 pending_notify 里的 important 模式邮件）
pub fn on_ai_done(ctx: &Arc<Ctx>, id: i64, ai_res: Option<(&str, &str, String)>) {
    if ctx.pending_notify.lock().unwrap().remove(&id).is_none() {
        return;
    }
    let meta: Option<(bool, bool, String)> = {
        let st = ctx.store.lock().unwrap();
        st.conn
            .query_row(
                "SELECT m.bulk != 0, m.flagged != 0, a.notify_mode
                 FROM messages m JOIN accounts a ON a.id = m.account_id WHERE m.id = ?",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .ok()
            .flatten()
    };
    let Some((bulk, flagged, acc_mode)) = meta else {
        return;
    };
    let s = settings::load(ctx);
    let scope = effective_scope(&s.notify, &acc_mode);
    let allowed = scope_allows(
        scope,
        bulk,
        ai_res.as_ref().map(|x| x.0),
        ai_res.as_ref().map(|x| x.1),
        flagged,
    );
    if !allowed {
        record_diag("new_mail", "suppressed_scope", &format!("scope={scope} filtered_after_ai"));
        return;
    }
    submit_msg(ctx, id, ai_res.map(|x| x.2));
}

/// 统一发送出口：发送前重查消息状态（未读/仍在收件箱/未移动/未稍后处理）、范围、免打扰、前台抑制、去重，并进入突发合并窗口
pub fn submit_msg(ctx: &Arc<Ctx>, id: i64, summary: Option<String>) {
    #[allow(clippy::type_complexity)]
    let row: Option<(i64, i64, u32, u32, String, bool, bool, bool, bool, Option<i64>, String, String, String, String, String, String, String)> = {
        let st = ctx.store.lock().unwrap();
        st.conn
            .query_row(
                "SELECT m.account_id, m.folder_id, f.uidvalidity, m.uid, m.msgid, m.seen != 0, m.moving != 0, m.bulk != 0, m.flagged != 0, m.later_until,
                        f.role, m.from_name, m.from_addr, m.subject, a.label, a.notify_mode, substr(m.body_text, 1, 4000)
                 FROM messages m
                 JOIN folders f ON f.id = m.folder_id
                 JOIN accounts a ON a.id = m.account_id
                 WHERE m.id = ?",
                [id],
                |r| {
                    Ok((
                        r.get(0)?,
                        r.get(1)?,
                        r.get::<_, i64>(2)?.max(0) as u32,
                        r.get::<_, i64>(3)?.max(0) as u32,
                        r.get(4)?,
                        r.get(5)?,
                        r.get(6)?,
                        r.get(7)?,
                        r.get(8)?,
                        r.get(9)?,
                        r.get(10)?,
                        r.get(11)?,
                        r.get(12)?,
                        r.get(13)?,
                        r.get(14)?,
                        r.get(15)?,
                        r.get(16)?,
                    ))
                },
            )
            .optional()
            .ok()
            .flatten()
    };
    let Some((acc_id, folder_id, uidvalidity, uid, msgid, seen, moving, bulk, flagged, later_until, role, name, addr, subject, label, acc_mode, body)) = row else {
        record_diag("new_mail", "suppressed_state", "missing");
        return;
    };
    if seen || moving || role != "inbox" || later_until.is_some_and(|u| u > now()) {
        record_diag("new_mail", "suppressed_state", "read_moved_or_snoozed");
        return;
    }
    let s = settings::load(ctx);
    let scope = effective_scope(&s.notify, &acc_mode);
    if scope == "none" || (bulk && !flagged && matches!(scope, "normal" | "important")) {
        record_diag("new_mail", "suppressed_scope", &format!("scope={scope}"));
        return;
    }
    if in_quiet_hours_now(&s) {
        record_diag("new_mail", "suppressed_dnd", "quiet_hours");
        return;
    }
    if s.notify_suppress_foreground && is_app_foreground(ctx) {
        record_diag("new_mail", "suppressed_foreground", "window_focused");
        return;
    }
    if uid > 0 && !mark_dedup((acc_id, folder_id, uidvalidity, uid)) {
        record_diag("new_mail", "suppressed_dedup", "already_notified");
        return;
    }

    let who = if name.trim().is_empty() { addr } else { name.trim().to_string() };
    let code = text::find_code(&subject, &body);
    let item = ReadyAlert {
        target: NotifTarget { msg_id: id, account_id: acc_id, folder_id, uid, msgid },
        who,
        account_label: label,
        subject,
        summary: summary.filter(|x| !x.trim().is_empty()),
        code,
    };

    let need_timer = {
        let cell = BURST.get_or_init(|| Mutex::new((false, Vec::new())));
        let mut g = cell.lock().unwrap();
        g.1.push(item);
        if g.0 {
            false
        } else {
            g.0 = true;
            true
        }
    };
    if need_timer {
        let c = ctx.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(BURST_WINDOW_MS)).await;
            let batch = {
                let cell = BURST.get_or_init(|| Mutex::new((false, Vec::new())));
                let mut g = cell.lock().unwrap();
                g.0 = false;
                std::mem::take(&mut g.1)
            };
            if !batch.is_empty() {
                flush_alerts(&c, batch);
            }
        });
    }
}

fn clear_pending_burst() {
    if let Some(cell) = BURST.get() {
        let mut g = cell.lock().unwrap();
        g.0 = false;
        g.1.clear();
    }
}

fn filter_alerts_by_scope(conn: &rusqlite::Connection, global_notify: &str, batch: Vec<ReadyAlert>) -> Vec<ReadyAlert> {
    if global_notify == "none" {
        return Vec::new();
    }
    batch
        .into_iter()
        .filter(|item| {
            let acc_mode: String = conn
                .query_row("SELECT notify_mode FROM accounts WHERE id = ?", [item.target.account_id], |r| r.get(0))
                .unwrap_or_else(|_| "inherit".into());
            effective_scope(global_notify, &acc_mode) != "none"
        })
        .collect()
}

fn flush_alerts(ctx: &Ctx, batch: Vec<ReadyAlert>) {
    let s = settings::load(ctx);
    if s.notify == "none" {
        record_diag("new_mail", "suppressed_scope", "global_none_on_flush");
        return;
    }
    if in_quiet_hours_now(&s) {
        record_diag("new_mail", "suppressed_dnd", "quiet_hours_on_flush");
        return;
    }
    if s.notify_suppress_foreground && is_app_foreground(ctx) {
        record_diag("new_mail", "suppressed_foreground", "window_focused_on_flush");
        return;
    }
    let batch = {
        let st = ctx.store.lock().unwrap();
        filter_alerts_by_scope(&st.conn, &s.notify, batch)
    };
    if batch.is_empty() {
        record_diag("new_mail", "suppressed_scope", "account_none_on_flush");
        return;
    }
    let locked = lock::is_locked_or_pending() || os_session_locked();
    let preview_mode = effective_preview_mode(&s);
    if batch.len() >= 3 {
        let first_who = batch.first().map(|x| x.who.as_str()).unwrap_or("");
        let (title, body) = format_burst_content(batch.len(), first_who, preview_mode, locked);
        let _ = dispatch_alert(ctx, &s, &title, &body, None, None, false);
        record_diag("new_mail", "coalesced", &format!("count={}", batch.len()));
        return;
    }
    for item in batch {
        let (title, line1, line2) = format_alert_content(
            &item.who,
            &item.account_label,
            &item.subject,
            item.summary.as_deref(),
            item.code.as_deref(),
            preview_mode,
            s.notify_show_code,
            locked,
        );
        let _ = dispatch_alert(ctx, &s, &title, &line1, line2.as_deref(), Some(item.target), false);
    }
}

fn dispatch_alert(
    ctx: &Ctx,
    s: &settings::Settings,
    title: &str,
    line1: &str,
    line2: Option<&str>,
    target: Option<NotifTarget>,
    is_test: bool,
) -> Res<String> {
    let event = if is_test { "test" } else { "new_mail" };
    #[cfg(windows)]
    {
        let kind = install_kind();
        let aumid = current_aumid();
        let cfg = load_device_cfg(ctx);
        let channel = effective_channel(kind, &cfg);
        let probe = crate::notify_win::probe_os_state(&aumid);

        // 统一尊重 Windows 全局通知开关与本应用独立通知开关（无论是系统原生 Toast 还是轻量卡片，绝不绕过）
        if probe.system_enabled == Some(false) {
            let msg = crate::i18n::t(
                "Windows 系统通知总开关已关闭，请点击「打开 Windows 通知设置」开启",
                "Windows notifications are turned off. Click \"Open Windows notification settings\" to enable them.",
            )
            .to_string();
            record_diag(event, "suppressed_os_disabled", "windows_toast_disabled");
            return Err(msg);
        }
        if probe.app_enabled == Some(false) {
            let msg = crate::i18n::t(
                "Windows 已单独禁用 Kojoo Mail 的通知权限，请在 Windows 通知设置中重新开启",
                "Notifications for Kojoo Mail are disabled in Windows Settings. Re-enable them there.",
            )
            .to_string();
            record_diag(event, "suppressed_os_disabled", "windows_app_disabled");
            return Err(msg);
        }

        if channel == "system" {
            let icon = crate::notify_win::ensure_icon_file(&crate::data_dir());
            match crate::notify_win::send_winrt_toast(
                &ctx.app,
                &aumid,
                icon.as_deref(),
                title,
                line1,
                line2,
                s.notify_sound,
                target,
            ) {
                Ok(()) => {
                    record_diag(event, "sent_system", &format!("aumid={aumid} sound={}", s.notify_sound));
                    return Ok("system".into());
                }
                Err(err) => {
                    crate::applog::warn(&format!("Windows 系统通知发送失败（aumid={aumid}）：{err}"));
                    record_diag(event, "error", &format!("winrt_failed: {err}"));
                    return Err(tr!("发送 Windows 系统通知失败：{err}", "Failed to send Windows notification: {err}"));
                }
            }
        } else {
            if !is_test && (probe.focus_assist == "quiet" || probe.focus_assist == "busy") {
                record_diag(event, "suppressed_focus_assist", probe.focus_assist);
                return Ok("portable".into());
            }
            match crate::notify_win::show_portable_popup(
                &ctx.app,
                title,
                line1,
                line2,
                s.notify_sound,
                &s.theme,
                target,
            ) {
                Ok(()) => {
                    record_diag(event, "sent_portable", &format!("sound={}", s.notify_sound));
                    return Ok("portable".into());
                }
                Err(err) => {
                    crate::applog::warn(&format!("轻量通知卡片弹出失败：{err}"));
                    record_diag(event, "error", &format!("portable_popup_failed: {err}"));
                    return Err(tr!("轻量通知卡片弹出失败：{err}", "Popup notification failed: {err}"));
                }
            }
        }
    }

    #[cfg(not(windows))]
    {
        let body = match line2.filter(|x| !x.trim().is_empty()) {
            Some(l2) => format!("{line1}\n{l2}"),
            None => line1.to_string(),
        };
        let mut builder = ctx.app.notification().builder().title(title).body(body);
        if let Some(t) = target {
            builder = builder.id(alloc_notif_id(t));
        }
        if s.notify_sound {
            if cfg!(target_os = "macos") {
                builder = builder.sound("NSUserNotificationDefaultSoundName");
            } else if cfg!(target_os = "linux") {
                builder = builder.sound("message-new-email");
            }
        }
        match builder.show() {
            Ok(()) => {
                record_diag(event, "sent_system", &format!("sound={}", s.notify_sound));
                Ok("system".into())
            }
            Err(err) => {
                let msg = err.to_string();
                record_diag(event, "error", &format!("os_notify_failed: {msg}"));
                Err(tr!("发送系统通知失败：{msg}", "Failed to send notification: {msg}"))
            }
        }
    }
}

// ---------------- Tauri 命令 ----------------

fn build_status(ctx: &Ctx) -> NotificationStatus {
    let kind = install_kind();
    let aumid = current_aumid();
    let cfg = load_device_cfg(ctx);
    let channel = effective_channel(kind, &cfg).to_string();
    let s = settings::load(ctx);
    let quiet_hours_active = in_quiet_hours_now(&s);
    let (last_error, last_success_at) = {
        let cell = DIAG.get_or_init(|| Mutex::new(DiagState::default()));
        let g = cell.lock().unwrap();
        (g.last_error.clone(), g.last_success_at)
    };
    #[cfg(windows)]
    {
        let probe = crate::notify_win::probe_os_state(&aumid);
        let registered_in_registry = crate::notify_win::is_aumid_registered(&aumid);
        NotificationStatus {
            platform: "windows".into(),
            install_kind: kind.into(),
            channel,
            aumid,
            portable_registered: cfg.portable_registered,
            registered_in_registry,
            system_enabled: probe.system_enabled,
            app_enabled: probe.app_enabled,
            quiet_hours_active,
            focus_assist: probe.focus_assist.into(),
            can_open_os_settings: true,
            last_error,
            last_success_at,
        }
    }
    #[cfg(not(windows))]
    {
        let platform = if cfg!(target_os = "macos") { "macos" } else { "linux" };
        NotificationStatus {
            platform: platform.into(),
            install_kind: kind.into(),
            channel,
            aumid,
            portable_registered: false,
            registered_in_registry: true,
            system_enabled: None,
            app_enabled: None,
            quiet_hours_active,
            focus_assist: "unknown".into(),
            can_open_os_settings: cfg!(target_os = "macos"),
            last_error,
            last_success_at,
        }
    }
}

#[tauri::command]
pub async fn notification_status(ctx: State<'_, Arc<Ctx>>) -> Res<NotificationStatus> {
    Ok(build_status(&ctx))
}

#[tauri::command]
pub async fn notification_diagnostics() -> Res<Vec<NotificationDiagEntry>> {
    let cell = DIAG.get_or_init(|| Mutex::new(DiagState::default()));
    let g = cell.lock().unwrap();
    Ok(g.entries.iter().rev().cloned().collect())
}

#[tauri::command]
pub async fn notification_test(ctx: State<'_, Arc<Ctx>>) -> Res<NotificationTestResult> {
    let s = settings::load(&ctx);
    let title = crate::i18n::t("Kojoo Mail 测试通知", "Kojoo Mail Test Notification");
    let line1 = crate::i18n::t("如果你看到这条卡片，说明桌面提醒通道已正常工作。", "If you see this card, desktop notifications are working.");
    let line2 = if s.notify_sound {
        Some(crate::i18n::t("提示音：已开启", "Sound: On"))
    } else {
        Some(crate::i18n::t("提示音：静音", "Sound: Silent"))
    };
    match dispatch_alert(&ctx, &s, title, line1, line2, None, true) {
        Ok(channel) => Ok(NotificationTestResult {
            ok: true,
            channel: channel.clone(),
            message: if channel == "portable" {
                crate::i18n::t("已弹出右下角轻量通知卡片", "Popup notification displayed in bottom-right").into()
            } else {
                crate::i18n::t("已发送系统通知，请留意屏幕右下角或通知中心", "System notification sent — check your corner or notification center").into()
            },
        }),
        Err(msg) => Ok(NotificationTestResult {
            ok: false,
            channel: effective_channel(install_kind(), &load_device_cfg(&ctx)).into(),
            message: msg,
        }),
    }
}

/// 局部保存通知设置（持有 settings::write_lock()，避免并发修改通知项时覆盖其他设置字段）
pub(crate) fn apply_notification_patch(s: &mut settings::Settings, patch: &NotificationPatch) -> Res<()> {
    if let Some(n) = &patch.notify {
        if !["all", "normal", "important", "none"].contains(&n.as_str()) {
            return Err(crate::i18n::t("通知范围档位无效", "Invalid notification scope").into());
        }
        s.notify = n.clone();
    }
    if let Some(pm) = &patch.notify_preview_mode {
        match pm.as_str() {
            "full" | "sender" | "hidden" => {
                s.notify_preview_mode = pm.clone();
                s.notify_preview = pm == "full";
            }
            _ => return Err(crate::i18n::t("通知预览档位无效", "Invalid preview mode").into()),
        }
    }
    if let Some(snd) = patch.notify_sound {
        s.notify_sound = snd;
    }
    if let Some(sc) = patch.notify_show_code {
        s.notify_show_code = sc;
    }
    if let Some(dnd) = patch.notify_dnd_enabled {
        s.notify_dnd_enabled = dnd;
    }
    if let Some(st) = patch.notify_dnd_start {
        if st >= 1440 {
            return Err(crate::i18n::t("免打扰开始时间无效", "Invalid quiet hours start time").into());
        }
        s.notify_dnd_start = st;
    }
    if let Some(en) = patch.notify_dnd_end {
        if en >= 1440 {
            return Err(crate::i18n::t("免打扰结束时间无效", "Invalid quiet hours end time").into());
        }
        s.notify_dnd_end = en;
    }
    if let Some(fg) = patch.notify_suppress_foreground {
        s.notify_suppress_foreground = fg;
    }
    settings::normalize_notify(s);
    Ok(())
}

#[tauri::command]
pub async fn save_notification_settings(ctx: State<'_, Arc<Ctx>>, patch: NotificationPatch) -> Res<settings::Settings> {
    let ctx_arc = ctx.inner().clone();
    tokio::task::spawn_blocking(move || -> Res<settings::Settings> {
        let _w = settings::write_lock();
        let mut s = settings::load(&ctx_arc);
        apply_notification_patch(&mut s, &patch)?;
        settings::save(&ctx_arc, &s).map_err(|e| e.to_string())?;
        if s.notify == "none" {
            clear_pending_burst();
        }
        Ok(s)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn notification_set_channel(ctx: State<'_, Arc<Ctx>>, channel: String) -> Res<NotificationStatus> {
    if !matches!(channel.as_str(), "system" | "portable") {
        return Err(crate::i18n::t("通知方式无效", "Invalid notification channel").into());
    }
    #[cfg(windows)]
    {
        let kind = install_kind();
        let aumid = current_aumid();
        let mut cfg = load_device_cfg(&ctx);
        if channel == "system" {
            crate::notify_win::register_aumid(&aumid, &crate::data_dir())?;
            if kind == "portable" {
                cfg.portable_registered = true;
            }
            cfg.channel = Some("system".into());
            record_diag("channel", "set_system", &format!("kind={kind} aumid={aumid}"));
        } else {
            cfg.channel = Some("portable".into());
            record_diag("channel", "set_portable", &format!("kind={kind}"));
        }
        save_device_cfg(&ctx, &cfg)?;
    }
    #[cfg(not(windows))]
    {
        let _ = (ctx.inner(), channel);
    }
    Ok(build_status(&ctx))
}

#[tauri::command]
pub async fn notification_register_windows(ctx: State<'_, Arc<Ctx>>) -> Res<NotificationStatus> {
    #[cfg(windows)]
    {
        let kind = install_kind();
        let aumid = current_aumid();
        crate::notify_win::register_aumid(&aumid, &crate::data_dir())?;
        let mut cfg = load_device_cfg(&ctx);
        if kind == "portable" {
            cfg.portable_registered = true;
        }
        cfg.channel = Some("system".into());
        save_device_cfg(&ctx, &cfg)?;
        record_diag("register", "registered", &format!("kind={kind} aumid={aumid}"));
    }
    Ok(build_status(&ctx))
}

#[tauri::command]
pub async fn notification_unregister_windows(ctx: State<'_, Arc<Ctx>>) -> Res<NotificationStatus> {
    #[cfg(windows)]
    {
        let kind = install_kind();
        let aumid = current_aumid();
        if kind != "portable" && !is_test_instance() {
            return Err(crate::i18n::t("仅便携版支持注销独立通知项", "Only portable builds can unregister their standalone entry").into());
        }
        crate::notify_win::unregister_portable_aumid(&aumid)?;
        let mut cfg = load_device_cfg(&ctx);
        cfg.portable_registered = false;
        cfg.channel = Some("portable".into());
        save_device_cfg(&ctx, &cfg)?;
        record_diag("unregister", "unregistered", &format!("aumid={aumid}"));
    }
    Ok(build_status(&ctx))
}

#[tauri::command]
pub async fn notification_open_settings() -> Res<()> {
    #[cfg(windows)]
    {
        return crate::notify_win::open_os_settings();
    }
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("open")
            .arg("x-apple.systempreferences:com.apple.Notifications-Settings.extension")
            .status()
            .map_err(|e| e.to_string())?;
        if !status.success() {
            return Err(crate::i18n::t("打不开系统通知设置", "Couldn't open System Notification Settings").into());
        }
        return Ok(());
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        Err(crate::i18n::t("请在桌面环境的系统设置中调整通知权限", "Adjust notification permissions in your desktop environment settings").into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scope_precedence_and_four_tier_matrix() {
        assert_eq!(effective_scope("normal", "inherit"), "normal");
        assert_eq!(effective_scope("normal", "important"), "important");
        // 全局「全部关闭」必须覆盖所有分账号设置，确保共享屏幕/免打扰时零弹窗泄漏
        assert_eq!(effective_scope("none", "all"), "none");
        assert_eq!(effective_scope("none", "important"), "none");
        assert_eq!(effective_scope("all", "none"), "none");

        // macOS / Linux 锁屏解析（无法可靠判断时 fail-closed 隐藏内容）
        assert!(parse_macos_ioreg_locked("\"IOConsoleUsers\" = ({\"CGSSessionScreenIsLocked\" = Yes})"));
        assert!(!parse_macos_ioreg_locked("\"IOConsoleUsers\" = ({\"kCGSSessionOnConsoleKey\" = Yes})"));
        assert!(parse_macos_ioreg_locked("unexpected output"));
        assert!(parse_linux_locked(Some("yes\n"), Some("(false,)")));
        assert!(parse_linux_locked(Some("no\n"), Some("(true,)")));
        assert!(!parse_linux_locked(Some("no\n"), Some("(false,)")));
        assert!(parse_linux_locked(None, None));

        // all: 全部放行
        assert!(scope_allows("all", true, Some("low"), Some("订阅"), false));
        // normal: 排除 bulk 和 通知/订阅，普通邮件立即放行
        assert!(scope_allows("normal", false, None, None, false));
        assert!(!scope_allows("normal", true, None, None, false));
        assert!(!scope_allows("normal", false, Some("low"), Some("订阅"), false));
        assert!(!scope_allows("normal", false, Some("low"), Some("通知"), false));
        // important: 高优、询盘、星标放行；普通低优/订阅拦截；AI 缺失/超时时非群发回退放行
        assert!(scope_allows("important", false, Some("high"), Some("待办"), false));
        assert!(scope_allows("important", false, Some("normal"), Some("询盘"), false));
        assert!(scope_allows("important", true, Some("low"), Some("订阅"), true)); // 星标必提醒
        assert!(!scope_allows("important", false, Some("normal"), Some("个人"), false));
        assert!(!scope_allows("important", true, None, None, false));
        assert!(scope_allows("important", false, None, None, false)); // AI 超时/未配置回退
        // none: 全部拦截
        assert!(!scope_allows("none", false, Some("high"), Some("询盘"), true));
    }

    #[test]
    fn quiet_hours_supports_same_day_and_cross_midnight() {
        // 跨午夜 22:00 ~ 08:00
        assert!(in_quiet_hours_at(22 * 60, 22 * 60, 8 * 60));
        assert!(in_quiet_hours_at(23 * 60 + 59, 22 * 60, 8 * 60));
        assert!(in_quiet_hours_at(0, 22 * 60, 8 * 60));
        assert!(in_quiet_hours_at(7 * 60 + 59, 22 * 60, 8 * 60));
        assert!(!in_quiet_hours_at(8 * 60, 22 * 60, 8 * 60));
        assert!(!in_quiet_hours_at(14 * 60, 22 * 60, 8 * 60));

        // 同日午休 12:30 ~ 14:00
        assert!(in_quiet_hours_at(12 * 60 + 30, 12 * 60 + 30, 14 * 60));
        assert!(in_quiet_hours_at(13 * 60 + 59, 12 * 60 + 30, 14 * 60));
        assert!(!in_quiet_hours_at(12 * 60 + 29, 12 * 60 + 30, 14 * 60));
        assert!(!in_quiet_hours_at(14 * 60, 12 * 60 + 30, 14 * 60));

        // 起止相同或超范围 -> 不生效
        assert!(!in_quiet_hours_at(10 * 60, 22 * 60, 22 * 60));
        assert!(!in_quiet_hours_at(10 * 60, 1500, 8 * 60));
    }

    #[test]
    fn preview_modes_code_toggle_and_lock_masking() {
        // full + code 开启
        let (t, l1, l2) = format_alert_content("Alice", "工作", "登录验证码", Some("请及时使用"), Some("482910"), "full", true, false);
        assert_eq!(t, "Alice · 工作");
        assert!(l1.contains("482910") && l1.contains("登录验证码"));
        assert_eq!(l2.as_deref(), Some("请及时使用"));

        // full + code 关闭 -> 不提前展示验证码
        let (_, l1_nocode, _) = format_alert_content("Alice", "工作", "登录验证码", None, Some("482910"), "full", false, false);
        assert!(!l1_nocode.contains("482910"));

        // sender -> 仅发件人和账号，不露主题/摘要/验证码
        let (ts, l1s, l2s) = format_alert_content("Alice", "工作", "机密合同", Some("摘要"), Some("482910"), "sender", true, false);
        assert_eq!(ts, "Alice · 工作");
        assert!(!l1s.contains("机密合同") && !l1s.contains("482910"));
        assert!(l2s.is_none());

        // hidden 或 locked -> 彻底隐藏发件人/主题/验证码/摘要
        for (mode, locked) in [("hidden", false), ("full", true), ("sender", true)] {
            let (th, l1h, l2h) = format_alert_content("Alice", "工作", "机密合同", Some("摘要"), Some("482910"), mode, true, locked);
            assert_eq!(th, "Kojoo Mail");
            assert!(!l1h.contains("Alice") && !l1h.contains("机密合同") && !l1h.contains("482910"));
            assert!(l2h.is_none());
        }

        // 突发合并在锁定时也不露发件人
        let (bt, bb) = format_burst_content(5, "Alice", "full", true);
        assert_eq!(bt, "Kojoo Mail");
        assert!(!bb.contains("Alice") && bb.contains('5'));
    }

    #[test]
    fn partial_patch_validates_and_preserves_other_settings() {
        let mut s = settings::Settings::default();
        s.theme = "dark".into();
        s.proxy_addr = "127.0.0.1:7890".into();
        apply_notification_patch(
            &mut s,
            &NotificationPatch {
                notify: Some("important".into()),
                notify_preview_mode: Some("sender".into()),
                notify_sound: Some(false),
                notify_show_code: Some(false),
                notify_dnd_enabled: Some(true),
                notify_dnd_start: Some(23 * 60),
                notify_dnd_end: Some(7 * 60 + 30),
                notify_suppress_foreground: Some(false),
            },
        )
        .unwrap();
        assert_eq!(s.theme, "dark");
        assert_eq!(s.proxy_addr, "127.0.0.1:7890");
        assert_eq!(s.notify, "important");
        assert_eq!(s.notify_preview_mode, "sender");
        assert!(!s.notify_preview);
        assert!(!s.notify_sound);
        assert!(!s.notify_show_code);
        assert!(s.notify_dnd_enabled);
        assert_eq!(s.notify_dnd_start, 23 * 60);
        assert_eq!(s.notify_dnd_end, 7 * 60 + 30);
        assert!(!s.notify_suppress_foreground);

        // 非法时间报错
        assert!(apply_notification_patch(
            &mut s,
            &NotificationPatch { notify_dnd_start: Some(1500), ..Default::default() }
        )
        .is_err());
    }

    #[test]
    fn target_still_matches_blocks_reused_rowid_or_moved_mail() {
        let dir = std::env::temp_dir().join(format!("kjm-notify-target-{}", now()));
        let _ = std::fs::remove_dir_all(&dir);
        let st = crate::store::Store::open(&dir).unwrap();
        let c = &st.conn;
        let t = now();
        c.execute("INSERT INTO accounts(id,email,username,imap_host,imap_port,smtp_host,smtp_port,created) VALUES(1,'a@ex.com','a','h',993,'h',465,?)", [t]).unwrap();
        c.execute("INSERT INTO folders(id,account_id,path,name,role) VALUES(1,1,'INBOX','INBOX','inbox')", []).unwrap();
        c.execute("INSERT INTO messages(id,account_id,folder_id,uid,msgid,date,moving) VALUES(50,1,1,100,'<orig@ex.com>',?,0)", [t]).unwrap();

        let target = NotifTarget { msg_id: 50, account_id: 1, folder_id: 1, uid: 100, msgid: "<orig@ex.com>".into() };
        assert!(target_still_matches(c, &target));

        // 正在移走 -> 不允许误打开
        c.execute("UPDATE messages SET moving=1 WHERE id=50", []).unwrap();
        assert!(!target_still_matches(c, &target));

        // 原邮件删除后 SQLite 复用同 rowid 50，但 uid/msgid 已是另一封邮件 -> 必须拒绝
        c.execute("DELETE FROM messages WHERE id=50", []).unwrap();
        c.execute("INSERT INTO messages(id,account_id,folder_id,uid,msgid,date,moving) VALUES(50,1,1,101,'<new@ex.com>',?,0)", [t]).unwrap();
        assert!(!target_still_matches(c, &target));

        drop(st);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn flush_scope_filter_drops_queued_alerts_when_global_or_account_muted() {
        let dir = std::env::temp_dir().join(format!("kjm-notify-flush-mute-{}", now()));
        let _ = std::fs::remove_dir_all(&dir);
        let st = crate::store::Store::open(&dir).unwrap();
        let c = &st.conn;
        let t = now();
        c.execute("INSERT INTO accounts(id,email,username,imap_host,imap_port,smtp_host,smtp_port,notify_mode,created) VALUES(1,'a@ex.com','a','h',993,'h',465,'inherit',?)", [t]).unwrap();
        c.execute("INSERT INTO accounts(id,email,username,imap_host,imap_port,smtp_host,smtp_port,notify_mode,created) VALUES(2,'b@ex.com','b','h',993,'h',465,'none',?)", [t]).unwrap();

        let mk = |acc: i64, id: i64| ReadyAlert {
            target: NotifTarget { msg_id: id, account_id: acc, folder_id: 1, uid: id as u32, msgid: format!("<m{id}@ex.com>") },
            who: "Alice".into(),
            account_label: "Work".into(),
            subject: "Secret".into(),
            summary: None,
            code: Some("123456".into()),
        };

        // 全局切换为「全部关闭」后，排队中的邮件必须全部丢弃
        let muted_all = filter_alerts_by_scope(c, "none", vec![mk(1, 10), mk(2, 11)]);
        assert!(muted_all.is_empty());

        // 全局开启但账号 2 已静音：只放行账号 1
        let filtered = filter_alerts_by_scope(c, "normal", vec![mk(1, 10), mk(2, 11)]);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].target.account_id, 1);

        drop(st);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
