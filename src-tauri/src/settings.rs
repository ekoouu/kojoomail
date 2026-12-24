//! 应用设置（存在 settings 表的 "app" 键里，一个 JSON）

use crate::Ctx;
use serde::{Deserialize, Serialize};

/// 一家模型服务（OpenAI 兼容接口）：地址 + 三个模型。密钥不在这里，在系统凭据库（`secret::ai_key_name(id)`）
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct AiService {
    /// 小写字母数字，建的时候定下来不再变；密钥、运行状态都按它记
    pub id: String,
    /// 设置页选的服务商（deepseek / qwen / kimi / openai / newapi / custom）；只用于界面显示
    pub provider: String,
    /// 用户自己起的名字；空 = 界面显示服务商名
    pub name: String,
    pub base: String,
    pub model: String,
    pub model_fine: String,
    pub model_backup: String,
    /// 停用：配置和密钥都留着，只是不用它
    pub enabled: bool,
    /// 凭据库里那把密钥是给哪个接口存的（`origin()` 的样子）。和现在的地址对不上就不用这把密钥：
    /// 换了地址、导入了别处的设置、删密钥没删成，都不会把旧密钥发给新地址。
    /// 只有后端写（存密钥、老设置搬迁、从备份放回密钥时）；界面传回来的值不算数
    pub key_origin: String,
}

impl Default for AiService {
    fn default() -> Self {
        AiService { id: String::new(), provider: String::new(), name: String::new(), base: String::new(), model: String::new(), model_fine: String::new(), model_backup: String::new(), enabled: true, key_origin: String::new() }
    }
}

impl AiService {
    /// 接口地址里的主机名（小写），显示和写日志用
    pub fn host(&self) -> String {
        url::Url::parse(&self.base).ok().and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase())).unwrap_or_default()
    }

    /// 这个接口是谁：协议 + 主机 + 端口（小写，端口没写就按协议补上）。密钥跟着它走；地址不像样时是空的
    pub fn origin(&self) -> String {
        origin_of(&self.base)
    }

    /// 凭据库里的密钥是不是给现在这个地址存的
    pub fn key_fits(&self) -> bool {
        !self.key_origin.is_empty() && self.key_origin == self.origin()
    }
}

pub fn origin_of(base: &str) -> String {
    let Ok(u) = url::Url::parse(base.trim()) else { return String::new() };
    match (u.scheme(), u.host_str(), u.port_or_known_default()) {
        ("http" | "https", Some(h), Some(p)) if !h.is_empty() => format!("{}://{}:{p}", u.scheme(), h.to_ascii_lowercase()),
        _ => String::new(),
    }
}

/// 只有一家的老版本留下的那一家用这个 id：它的密钥还在原来的位置（`secret::AI_KEY`），升级后不用重填
pub const AI_DEFAULT_ID: &str = "default";
pub const AI_MAX_SERVICES: usize = 8;

fn default_notify_legacy() -> String {
    "important".into()
}
fn default_true() -> bool {
    true
}
fn default_dnd_start() -> u16 {
    22 * 60
}
fn default_dnd_end() -> u16 {
    8 * 60
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    /// system | light | dark
    pub theme: String,
    pub font_size: f32,
    /// compact | standard | cozy
    pub density: String,
    pub serif_titles: bool,
    pub autostart: bool,
    pub close_to_tray: bool,
    pub default_account: Option<i64>,
    /// all（全部）| normal（排除订阅广告，0.5.0 新装默认）| important（仅重点与询盘，老用户升级保留）| none（不提醒）
    #[serde(default = "default_notify_legacy")]
    pub notify: String,
    /// 兼容旧版字段：通知里显示主题和摘要（随 notify_preview_mode 同步）
    pub notify_preview: bool,
    /// 通知预览三档：""（按旧 notify_preview 推导）| full（显示内容）| sender（仅发件人）| hidden（隐藏全部）
    #[serde(default)]
    pub notify_preview_mode: String,
    /// 通知中自动前置显示验证码（仅在预览为 full 且未锁定时生效，默认开）
    #[serde(default = "default_true")]
    pub notify_show_code: bool,
    /// 新邮件通知带系统提示音（全平台生效；默认开）
    pub notify_sound: bool,
    /// 免打扰时段开关（按本机当地时间，支持跨午夜，默认关）
    #[serde(default)]
    pub notify_dnd_enabled: bool,
    /// 免打扰开始分钟（0..1439，默认 22:00 = 1320）
    #[serde(default = "default_dnd_start")]
    pub notify_dnd_start: u16,
    /// 免打扰结束分钟（0..1439，默认 08:00 = 480）
    #[serde(default = "default_dnd_end")]
    pub notify_dnd_end: u16,
    /// 主窗口可见且获焦时不弹系统通知（默认关）
    #[serde(default)]
    pub notify_suppress_foreground: bool,
    /// ask | always
    pub remote_images: String,
    pub undo_send_secs: u32,
    /// 模型服务，排在前面的优先用；一家整个不行时这一次请求换下一家（`ai.rs` 的 `run`）
    pub ai_services: Vec<AiService>,
    /// 老版本那一家已经搬进 ai_services 了（搬过就不再搬：否则用户把服务删光后又会从下面几项里冒出来）
    pub ai_migrated: bool,
    /// 以下五项是只有一家时的老字段：现在只跟着 id 为 default 的那一家抄一份（装回旧版还能用），程序自己不再读
    pub ai_provider: String,
    pub ai_base: String,
    pub ai_model: String,
    pub ai_model_fine: String,
    pub ai_model_backup: String,
    pub ai_auto: bool,
    /// AI 分析邮件时顺带把要办的事提取成待办（默认开；关掉后只有自己手动加的待办）
    pub ai_todos: bool,
    /// skip_bulk | all | important
    pub ai_scope: String,
    pub ai_daily_limit: i64,
    /// 用户自己写的补充要求（语气、侧重点、称呼）：追加到批注、起草回复、跟进邮件的提示词末尾；空=不加
    pub ai_custom: String,
    /// 界面语言：auto（跟随系统）| zh | en
    pub language: String,
    /// 按会话显示：同一来回的邮件在列表里合成一行（默认关）
    pub conversation_view: bool,
    /// 代理：system 跟随系统 | off 不用代理 | custom 自定义
    pub proxy_mode: String,
    /// 自定义代理的 主机:端口（只支持 HTTP 代理）
    pub proxy_addr: String,
    /// 允许外部 AI Agent 通过 MCP 只读本机邮件（默认关）
    pub mcp_read: bool,
    /// 允许外部 AI Agent 通过 MCP 存草稿、标已读、移动邮件（默认关；要 mcp_read 也开着才生效）
    pub mcp_write: bool,
    /// 用户自备的 Google OAuth 桌面客户端 ID（BYOC，可选；对应的 Client Secret 存在系统凭据库 `secret::GOOGLE_OAUTH_SECRET`）
    pub google_oauth_client_id: String,
    /// AI 生成且未标截止日期的待办多少天后自动过期隐藏（0 = 永不过期，默认 14 天，#78）
    pub ai_todo_expire_days: i64,
    /// 已发送邮件满几天未回复列入「待跟进」（1~30 天，默认 3 天，#30）
    pub followup_days: i64,
    /// 待跟进自动排除转发邮件（Fw: / Fwd: / 转发:，默认开，#30）
    pub followup_skip_forward: bool,
    /// 待跟进忽略的收件人邮箱或域名（如 alice@corp.com 或 @corp.com，小写，最多 50 条，#30）
    pub followup_ignore: Vec<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            theme: "system".into(),
            font_size: 13.0,
            density: "standard".into(),
            serif_titles: true,
            autostart: false,
            close_to_tray: true,
            default_account: None,
            notify: "normal".into(),
            notify_preview: true,
            notify_preview_mode: "full".into(),
            notify_show_code: true,
            notify_sound: true,
            notify_dnd_enabled: false,
            notify_dnd_start: 22 * 60,
            notify_dnd_end: 8 * 60,
            notify_suppress_foreground: false,
            remote_images: "ask".into(),
            undo_send_secs: 5,
            // 默认不接任何服务：用户在设置里选服务商、填密钥后才启用
            ai_services: vec![],
            ai_migrated: false,
            ai_provider: String::new(),
            ai_base: String::new(),
            ai_model: String::new(),
            ai_model_fine: String::new(),
            ai_model_backup: String::new(),
            ai_auto: true,
            ai_todos: true,
            ai_scope: "skip_bulk".into(),
            ai_daily_limit: 200,
            ai_custom: String::new(),
            language: "auto".into(),
            conversation_view: false,
            proxy_mode: "system".into(),
            proxy_addr: String::new(),
            mcp_read: false,
            mcp_write: false,
            google_oauth_client_id: String::new(),
            ai_todo_expire_days: 14,
            followup_days: 3,
            followup_skip_forward: true,
            followup_ignore: vec![],
        }
    }
}

/// 模型服务这一块理成规矩的样子：老版本的那一家搬进列表、id 理干净去重、老字段跟着 default 那一家抄一份。
/// 读出来、存进去、导入备份都过一遍
pub fn normalize_ai(s: &mut Settings) {
    if !s.ai_migrated {
        if s.ai_services.is_empty() && (!s.ai_base.trim().is_empty() || !s.ai_provider.is_empty()) {
            s.ai_services.push(AiService {
                id: AI_DEFAULT_ID.into(),
                provider: s.ai_provider.clone(),
                name: String::new(),
                base: s.ai_base.clone(),
                model: s.ai_model.clone(),
                model_fine: s.ai_model_fine.clone(),
                model_backup: s.ai_model_backup.clone(),
                enabled: true,
                // 老版本换主机时会清密钥：留下来的那把就是给这个地址的
                key_origin: origin_of(&s.ai_base),
            });
        }
        s.ai_migrated = true;
    }
    let mut seen = std::collections::HashSet::new();
    s.ai_services.retain_mut(|x| {
        x.id = x.id.chars().filter(|c| c.is_ascii_lowercase() || c.is_ascii_digit()).take(24).collect();
        x.name = x.name.trim().chars().take(40).collect();
        x.base = x.base.trim().to_string();
        x.model = x.model.trim().to_string();
        x.model_fine = x.model_fine.trim().to_string();
        x.model_backup = x.model_backup.trim().to_string();
        !x.id.is_empty() && seen.insert(x.id.clone())
    });
    s.ai_services.truncate(AI_MAX_SERVICES);
    // 老字段只在 default 那家开着、密钥也对得上时才抄：旧版不认识「停用」，抄过去的话装回旧版会接着往停用的那家发邮件
    let d = s.ai_services.iter().find(|x| x.id == AI_DEFAULT_ID && x.enabled && x.key_fits()).cloned().unwrap_or_default();
    s.ai_provider = d.provider;
    s.ai_base = d.base;
    s.ai_model = d.model;
    s.ai_model_fine = d.model_fine;
    s.ai_model_backup = d.model_backup;
}

/// 「读出设置 → 改 → 存回去」要整个做完才轮到下一个：拿着它再读。
/// 不这样的话，两处同时改会互相盖掉（存密钥的那一下把刚停用的服务又存成了开着的）
pub fn write_lock() -> std::sync::MutexGuard<'static, ()> {
    static L: std::sync::Mutex<()> = std::sync::Mutex::new(());
    L.lock().unwrap_or_else(|e| e.into_inner())
}

/// 整理待跟进忽略列表：去空、小写、去重、最多 50 条
pub fn clean_followup_ignore(list: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    for raw in list {
        let s: String = raw.trim().to_lowercase().chars().take(120).collect();
        if s.is_empty() || s.chars().any(char::is_whitespace) {
            continue;
        }
        if !out.contains(&s) {
            out.push(s);
            if out.len() >= 50 {
                break;
            }
        }
    }
    out
}

/// 规范化通知相关设置：保留老用户原有档位、兼容旧 notify_preview 布尔值、限制免打扰分钟范围
pub fn normalize_notify(s: &mut Settings) {
    if !["all", "normal", "important", "none"].contains(&s.notify.as_str()) {
        s.notify = "important".into();
    }
    if !["full", "sender", "hidden"].contains(&s.notify_preview_mode.as_str()) {
        s.notify_preview_mode = if s.notify_preview { "full".into() } else { "sender".into() };
    }
    s.notify_preview = s.notify_preview_mode == "full";
    s.notify_dnd_start = s.notify_dnd_start.min(1439);
    s.notify_dnd_end = s.notify_dnd_end.min(1439);
}

/// 同步全局代理设置与凭据到 net.rs（凭据必须与当前代理地址绑定，换了地址绝不发旧密码；无效自定义地址进入阻断状态）
pub fn apply_global_proxy(s: &Settings) {
    let clean = if s.proxy_mode == "custom" { crate::net::clean_addr(&s.proxy_addr) } else { None };
    let auth = match (&clean, crate::secret::vault_loaded(), crate::commands::is_proxy_key_cleared(crate::secret::PROXY_AUTH_GLOBAL)) {
        (Some(addr), true, false) => crate::secret::get(crate::secret::PROXY_AUTH_GLOBAL)
            .and_then(|raw| crate::secret::decode_proxy_auth_for(&raw, addr))
            .map(|(user, pass)| crate::net::ProxyAuth { user, pass }),
        _ => None,
    };
    let effective_addr = if s.proxy_mode == "custom" { clean.as_deref().unwrap_or(s.proxy_addr.as_str()) } else { "" };
    crate::net::configure_with_auth(&s.proxy_mode, effective_addr, auth);
}

pub fn load(ctx: &Ctx) -> Settings {
    if let Some(s) = ctx.settings_cache.lock().unwrap().clone() {
        return s;
    }
    let mut s: Settings = {
        let st = ctx.store.lock().unwrap();
        match st.setting("app") {
            Some(v) => serde_json::from_str(&v).unwrap_or_default(),
            None => Settings::default(),
        }
    };
    if !s.mcp_read {
        s.mcp_write = false;
    }
    s.ai_todo_expire_days = s.ai_todo_expire_days.clamp(0, 90);
    s.followup_days = s.followup_days.clamp(1, 30);
    s.followup_ignore = clean_followup_ignore(&s.followup_ignore);
    // 旧版迁移：若普通设置里残留含 `@` 凭据的旧代理地址，立即清空地址（保留 proxy_mode="custom" 继续阻断连接），绝不让旧密码泄漏到日志或备份
    if s.proxy_addr.contains('@') {
        s.proxy_addr.clear();
        if let Ok(json) = serde_json::to_string(&s) {
            let st = ctx.store.lock().unwrap();
            let _ = st.set_setting("app", &json);
        }
        crate::applog::warn("检测到旧版全局代理地址含内嵌账密，已清空地址并暂停连接，请前往「设置 → 隐私与网络」重新填写代理地址与认证");
    }
    normalize_notify(&mut s);
    normalize_ai(&mut s);
    crate::i18n::apply(&s.language);
    apply_global_proxy(&s);
    *ctx.settings_cache.lock().unwrap() = Some(s.clone());
    s
}

pub fn save(ctx: &Ctx, s: &Settings) -> anyhow::Result<()> {
    let mut s = s.clone();
    s.font_size = s.font_size.clamp(12.0, 16.0);
    s.ai_daily_limit = s.ai_daily_limit.clamp(0, 5000);
    s.undo_send_secs = s.undo_send_secs.min(30);
    s.ai_custom = s.ai_custom.trim().chars().take(500).collect();
    s.ai_todo_expire_days = s.ai_todo_expire_days.clamp(0, 90);
    s.followup_days = s.followup_days.clamp(1, 30);
    s.followup_ignore = clean_followup_ignore(&s.followup_ignore);
    if s.notify_dnd_enabled && s.notify_dnd_start.min(1439) == s.notify_dnd_end.min(1439) {
        anyhow::bail!(crate::i18n::t("免打扰开始时间和结束时间不能相同", "Quiet hours start and end times cannot be the same"));
    }
    normalize_notify(&mut s);
    normalize_ai(&mut s);
    if !["auto", "zh", "en"].contains(&s.language.as_str()) {
        s.language = "auto".into();
    }
    if !["system", "off", "custom"].contains(&s.proxy_mode.as_str()) {
        s.proxy_mode = "system".into();
    }
    s.proxy_addr = s.proxy_addr.trim().to_string();
    if s.proxy_mode == "custom" {
        match crate::net::clean_addr(&s.proxy_addr) {
            Some(a) => s.proxy_addr = a,
            None => anyhow::bail!(crate::i18n::t("代理地址要写成 主机:端口，比如 127.0.0.1:7890（只支持 HTTP 代理，用户名和密码请填在下面单独的输入框）", "Enter the proxy as host:port, for example 127.0.0.1:7890 (HTTP proxies only; put username and password in the separate fields below)")),
        }
    }
    if !s.mcp_read {
        s.mcp_write = false;
    }
    s.google_oauth_client_id = s.google_oauth_client_id.trim().chars().take(256).collect();
    {
        let st = ctx.store.lock().unwrap();
        st.set_setting("app", &serde_json::to_string(&s)?)?;
    }
    crate::i18n::apply(&s.language);
    apply_global_proxy(&s);
    *ctx.settings_cache.lock().unwrap() = Some(s);
    Ok(())
}

/// 早期版本的默认接口写死在代码里、没存进设置。已经填过密钥的老用户：把当时的默认值存下来，升级后照常可用
pub fn keep_legacy_ai(ctx: &Ctx) {
    // Mac 版从第一版起设置里就存了接口，没有这种老用户；而且这里在建窗口之前、主线程上跑，
    // 读钥匙串可能弹系统窗口等人点，窗口和托盘都出不来，看着像程序没启动
    if cfg!(target_os = "macos") {
        return;
    }
    let (saved, accounts) = {
        let st = ctx.store.lock().unwrap();
        (st.setting("app"), st.conn.query_row("SELECT COUNT(*) FROM accounts", [], |r| r.get::<_, i64>(0)).unwrap_or(0))
    };
    // 全新安装（库里没账号）时凭据管理器里残留的旧密钥不算：让用户自己选服务商、看到确认
    if accounts == 0 || saved.as_deref().is_some_and(|v| v.contains("\"aiBase\"")) || crate::secret::get(crate::secret::AI_KEY).is_none() {
        return;
    }
    let mut s = load(ctx);
    // 读出来时已经标成「搬过了」（当时老字段是空的）：填上老字段后要让它重新搬一次
    s.ai_migrated = false;
    s.ai_services.clear();
    s.ai_base = "https://s.lconai.com/v1".into();
    s.ai_model = "claude-haiku-5-5".into();
    s.ai_model_fine = "claude-opus-5-5".into();
    s.ai_model_backup = "deepseek-v4-flash".into();
    if let Err(e) = save(ctx, &s) {
        crate::applog::warn(&format!("保存旧版 AI 设置失败：{e}"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_single_service_moves_into_the_list_once() {
        // 老版本存下来的设置：只有老字段
        let mut s: Settings = serde_json::from_str(r#"{"aiProvider":"deepseek","aiBase":"https://api.deepseek.com/v1","aiModel":"a","aiModelFine":"b","aiModelBackup":"c"}"#).unwrap();
        normalize_ai(&mut s);
        assert_eq!(s.ai_services.len(), 1);
        let d = &s.ai_services[0];
        assert_eq!((d.id.as_str(), d.base.as_str(), d.model.as_str(), d.model_fine.as_str(), d.model_backup.as_str(), d.enabled), (AI_DEFAULT_ID, "https://api.deepseek.com/v1", "a", "b", "c", true));
        assert_eq!(d.host(), "api.deepseek.com");
        assert_eq!(d.key_origin, "https://api.deepseek.com:443");
        assert!(d.key_fits());
        assert_eq!(s.ai_base, "https://api.deepseek.com/v1");
        // 用户把服务删光：老字段跟着清空，再读也不会又冒出来
        s.ai_services.clear();
        normalize_ai(&mut s);
        assert!(s.ai_services.is_empty() && s.ai_base.is_empty() && s.ai_model.is_empty());
        let mut again: Settings = serde_json::from_str(&serde_json::to_string(&s).unwrap()).unwrap();
        normalize_ai(&mut again);
        assert!(again.ai_services.is_empty());
    }

    #[test]
    fn list_is_cleaned_and_old_fields_follow_default() {
        let svc = |id: &str, base: &str| AiService { id: id.into(), base: base.into(), model: " m ".into(), key_origin: origin_of(base), ..Default::default() };
        let mut s = Settings { ai_migrated: true, ai_base: "https://stale.example/v1".into(), ..Default::default() };
        s.ai_services = vec![svc("B2 x!", "https://b.example/v1 "), svc("default", "https://a.example/v1"), svc("default", "https://dup.example/v1"), svc("", "https://noid.example/v1")];
        normalize_ai(&mut s);
        let ids: Vec<&str> = s.ai_services.iter().map(|x| x.id.as_str()).collect();
        assert_eq!(ids, ["2x", "default"]);
        assert_eq!(s.ai_services[0].base, "https://b.example/v1");
        assert_eq!(s.ai_services[0].model, "m");
        // 老字段抄的是 default 那一家，不是排第一的
        assert_eq!(s.ai_base, "https://a.example/v1");
        // default 那一家停用了 / 密钥不是给现在这个地址的：老字段清空（旧版不认识停用，装回旧版不能接着往它那儿发）
        s.ai_services[1].enabled = false;
        normalize_ai(&mut s);
        assert!(s.ai_base.is_empty() && s.ai_model.is_empty());
        s.ai_services[1].enabled = true;
        normalize_ai(&mut s);
        assert_eq!(s.ai_base, "https://a.example/v1");
        s.ai_services[1].base = "https://a.example:8443/v1".into();
        normalize_ai(&mut s);
        assert!(s.ai_base.is_empty());
        // 没有 default 那一家：老字段是空的
        s.ai_services.retain(|x| x.id != AI_DEFAULT_ID);
        normalize_ai(&mut s);
        assert!(s.ai_base.is_empty());
        // 最多留这么多家
        s.ai_services = (0..20).map(|i| svc(&format!("s{i}"), "https://x.example/v1")).collect();
        normalize_ai(&mut s);
        assert_eq!(s.ai_services.len(), AI_MAX_SERVICES);
    }

    #[test]
    fn origin_tells_endpoints_apart() {
        assert_eq!(origin_of("https://API.Example.com/v1"), "https://api.example.com:443");
        assert_eq!(origin_of(" https://api.example.com:443/other "), "https://api.example.com:443");
        // 端口、协议不同就是另一个接口
        assert_ne!(origin_of("http://127.0.0.1:8000/v1"), origin_of("http://127.0.0.1:9000/v1"));
        assert_ne!(origin_of("https://api.example.com/v1"), origin_of("http://api.example.com/v1"));
        // 不像样的地址：没有身份，什么密钥都对不上
        for bad in ["", "api.example.com/v1", "ftp://x.example/v1", "https://"] {
            assert_eq!(origin_of(bad), "", "{bad}");
        }
        let x = AiService { base: "not a url".into(), key_origin: String::new(), ..Default::default() };
        assert!(!x.key_fits());
    }
}
