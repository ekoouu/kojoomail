//! 连邮件服务器：系统设置了代理（比如 Clash 的 127.0.0.1:7890）就走代理的 HTTP CONNECT 隧道，否则直连。
//! 国内访问 Gmail 要靠代理；代理软件按规则分流，国内邮箱照样直连。代理没开（连不上）时退回直连。
//! 设置里可改成不用代理，或自定义代理地址（自定义时代理连不上直接报错，不退回直连）。

use base64::Engine;
use std::collections::HashMap;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

/// HTTP 代理认证凭据（仅驻留内存与系统凭据库，Debug 输出绝不打印密码）
#[derive(Clone, PartialEq, Eq)]
pub struct ProxyAuth {
    pub user: String,
    pub pass: String,
}

impl std::fmt::Debug for ProxyAuth {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProxyAuth").field("user", &self.user).field("pass", &"***").finish()
    }
}

/// 一个具体代理目标：主机:端口 + 可选认证
#[derive(Clone, PartialEq, Eq, Debug)]
pub struct ProxySpec {
    pub addr: String,
    pub auth: Option<ProxyAuth>,
}

/// 代理模式：跟随系统 / 不用代理 / 自定义 HTTP 代理（主机:端口 + 可选账密）/ 无效的自定义代理（明确阻断，绝不静默直连）
#[derive(Clone, PartialEq, Debug)]
enum Mode {
    System,
    Off,
    Custom(ProxySpec),
    InvalidCustom(String),
}

static MODE: std::sync::RwLock<Mode> = std::sync::RwLock::new(Mode::System);
/// 分账号代理覆盖表（#81）：未记录或设成 global 的账号自动沿用全局 MODE
static ACCOUNT_MODES: std::sync::LazyLock<std::sync::RwLock<HashMap<i64, Mode>>> = std::sync::LazyLock::new(|| std::sync::RwLock::new(HashMap::new()));

/// 用户填的代理地址整理成 主机:端口；只允许 HTTP 代理，显式保留 :80 端口，明确拒绝缺端口、https:// / socks5://、账密（@）及未加括号的 IPv6
pub fn clean_addr(v: &str) -> Option<String> {
    let v = v.trim();
    if v.is_empty() || v.contains('@') || v.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    // 严禁按字节硬切 v[..7]：输入中文域名或非 ASCII 字符时会触发 UTF-8 边界 panic（正式版 panic = "abort"）
    let rest = match v.get(..7) {
        Some(prefix) if prefix.eq_ignore_ascii_case("http://") => v.get(7..)?.trim_end_matches('/'),
        _ if v.contains("://") => return None,
        _ => v.trim_end_matches('/'),
    };
    if rest.is_empty() || rest.contains('/') || rest.contains('?') || rest.contains('#') {
        return None;
    }
    // 在交给 url::Url 规范化之前先确认用户明确写了 :端口（url::Url 会把 HTTP 默认端口 80 归一成 port() == None）
    let (raw_host, raw_port) = if let Some(after_open) = rest.strip_prefix('[') {
        let close = after_open.find(']')?;
        let tail = after_open.get(close + 1..)?;
        let port_str = tail.strip_prefix(':')?;
        (rest.get(..=close + 1)?, port_str)
    } else {
        let (h, p) = rest.rsplit_once(':')?;
        if h.contains(':') {
            return None;
        }
        (h, p)
    };
    if raw_host.is_empty() || raw_port.is_empty() || !raw_port.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let explicit_port: u16 = raw_port.parse().ok()?;
    if explicit_port == 0 {
        return None;
    }
    let parsed = url::Url::parse(&format!("http://{rest}")).ok()?;
    if !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.path() != "/"
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return None;
    }
    let host = parsed.host_str()?;
    if parsed.port_or_known_default() != Some(explicit_port) {
        return None;
    }
    Some(format!("{host}:{explicit_port}"))
}

/// 底层建连实际走的路径：区分直连、系统代理（允许 SMTP 失败回退直连）、自定义代理（严禁回退直连）
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum DialVia {
    Direct,
    SystemProxy,
    CustomProxy,
}

fn clean_auth(auth: Option<ProxyAuth>) -> Option<ProxyAuth> {
    auth.and_then(|a| {
        if a.user.is_empty() && a.pass.is_empty() {
            None
        } else if a.user.chars().any(char::is_control) || a.pass.chars().any(char::is_control) {
            None
        } else {
            Some(a)
        }
    })
}

/// 按设置切换全局代理模式（兼容旧调用，无认证）
#[allow(dead_code)]
pub fn configure(mode: &str, addr: &str) {
    configure_with_auth(mode, addr, None);
}

/// 按设置切换全局代理模式与可选认证。自定义代理地址无效时进入 InvalidCustom 明确阻断，绝不静默退回系统代理或直连
pub fn configure_with_auth(mode: &str, addr: &str, auth: Option<ProxyAuth>) {
    let m = match mode {
        "off" => Mode::Off,
        "custom" => match clean_addr(addr) {
            Some(a) => Mode::Custom(ProxySpec { addr: a, auth: clean_auth(auth) }),
            None => Mode::InvalidCustom(addr.trim().to_string()),
        },
        _ => Mode::System,
    };
    *MODE.write().unwrap() = m;
    clear_proxy_cache();
}

/// 更新单个账号的代理覆盖（global = 移除覆盖，跟随全局；off = 强制直连；custom = 账号专用代理，地址无效时阻断而非退回全局/直连）
pub fn configure_account(account_id: i64, mode: &str, addr: &str, auth: Option<ProxyAuth>) {
    let mut map = ACCOUNT_MODES.write().unwrap();
    match mode {
        "off" => {
            map.insert(account_id, Mode::Off);
        }
        "custom" => match clean_addr(addr) {
            Some(a) => {
                map.insert(account_id, Mode::Custom(ProxySpec { addr: a, auth: clean_auth(auth) }));
            }
            None => {
                map.insert(account_id, Mode::InvalidCustom(addr.trim().to_string()));
            }
        },
        _ => {
            map.remove(&account_id);
        }
    }
}

pub fn remove_account_proxy(account_id: i64) {
    ACCOUNT_MODES.write().unwrap().remove(&account_id);
}

/// 把 ProxySpec 拼成供 reqwest 使用的 http://[user:pass@]host:port（URL 编码账密，永不写日志）
fn proxy_url(spec: &ProxySpec) -> Option<String> {
    let mut u = url::Url::parse(&format!("http://{}", spec.addr)).ok()?;
    if let Some(a) = &spec.auth {
        let _ = u.set_username(&a.user);
        let _ = u.set_password(Some(&a.pass));
    }
    Some(u.into())
}

fn is_loopback(host: &str) -> bool {
    let h = host.trim_start_matches('[').trim_end_matches(']').to_lowercase();
    h == "localhost" || h == "::1" || h.starts_with("127.")
}

fn invalid_proxy_msg(account_id: Option<i64>, _raw: &str) -> String {
    let is_acc = account_id.is_some_and(|id| ACCOUNT_MODES.read().unwrap().contains_key(&id));
    // 绝不回显原始代理字符串，彻底杜绝旧版含 user:pass@ 的代理配置泄漏到错误提示或日志中
    if is_acc {
        crate::i18n::t(
            "该账号的自定义代理地址无效，已暂停连接以防绕过代理，请前往「设置 → 账号 → 代理」重新填写 HTTP 代理（主机:端口）",
            "This account's custom proxy address is invalid. Connection blocked to prevent bypassing the proxy; fix it in Settings → Accounts → Proxy (host:port)",
        )
        .to_string()
    } else {
        crate::i18n::t(
            "自定义代理地址无效，已暂停连接以防绕过代理，请前往「设置 → 隐私与网络 → 代理」重新填写 HTTP 代理（主机:端口）",
            "Custom proxy address is invalid. Connection blocked to prevent bypassing the proxy; fix it in Settings → Privacy & network → Proxy (host:port)",
        )
        .to_string()
    }
}

/// 这次连接走哪个代理：返回（代理配置, 是否严格——连不上就报错、不退回直连）；自定义代理无效时返回 Err 明确阻断
fn pick(mode: &Mode, sys: impl FnOnce() -> Option<(String, Vec<String>)>, host: &str, account_id: Option<i64>) -> Result<Option<(ProxySpec, bool)>, String> {
    match mode {
        Mode::Off => Ok(None),
        Mode::InvalidCustom(raw) => {
            if is_loopback(host) {
                Ok(None)
            } else {
                Err(invalid_proxy_msg(account_id, raw))
            }
        }
        Mode::Custom(spec) => Ok((!is_loopback(host)).then(|| (spec.clone(), true))),
        Mode::System => {
            if is_loopback(host) {
                return Ok(None);
            }
            Ok(sys().filter(|(_, b)| !bypassed(host, b)).map(|(p, _)| (ProxySpec { addr: p, auth: None }, false)))
        }
    }
}

fn effective_mode(account_id: Option<i64>) -> Mode {
    if let Some(id) = account_id {
        if let Some(m) = ACCOUNT_MODES.read().unwrap().get(&id).cloned() {
            return m;
        }
    }
    MODE.read().unwrap().clone()
}

/// 校验当前代理配置对目标 URL 是否有效（防止无效自定义代理被静默绕过）
pub fn ensure_proxy_ok_url(account_id: Option<i64>, url: &str) -> Result<(), String> {
    let host = url::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default();
    let mode = effective_mode(account_id);
    if let Mode::InvalidCustom(raw) = mode {
        if !host.is_empty() && !is_loopback(&host) {
            return Err(invalid_proxy_msg(account_id, &raw));
        }
    }
    Ok(())
}

/// 当前设置下访问 host 应该走哪个代理（account_id 为 Some 时优先用该账号的代理覆盖）
pub fn proxy_for_account(account_id: Option<i64>, host: &str) -> Option<(ProxySpec, bool)> {
    let mode = effective_mode(account_id);
    pick(&mode, system_proxy, host, account_id).ok().flatten()
}

/// 全局设置下访问 host 应该走哪个代理
#[cfg(test)]
pub fn proxy_for(host: &str) -> Option<(ProxySpec, bool)> {
    proxy_for_account(None, host)
}

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);

/// 脱敏错误字符串里可能出现的代理凭据（含带协议的 http(s)://user:pass@ 与无协议的 user:pass@host:port，含特殊字符如 !/@），绝不进入日志或界面提示
pub fn scrub_url_creds(s: &str) -> String {
    static RE_URL: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)(https?://)[^\s/]+@").unwrap());
    static RE_BARE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"([^\s/@:]+):[^\s/]*@([A-Za-z0-9._\[\]:-]+)").unwrap());
    let s1 = RE_URL.replace_all(s, "${1}***@");
    RE_BARE.replace_all(&s1, "***@$2").into_owned()
}

/// 把一个错误连同它背后的原因一起写出来。reqwest 的报错自己只说「error sending request for url (…)」，
/// 真正的原因（连接被拒、域名解析不了、证书不对、代理回了什么）在它里面一层层套着：不写出来，日志里永远看不出为什么连不上
pub fn why(e: &(dyn std::error::Error + 'static)) -> String {
    let mut s = e.to_string();
    let mut cur = e.source();
    while let Some(c) = cur {
        let t = c.to_string();
        if !t.is_empty() && !s.contains(&t) {
            s.push_str("：");
            s.push_str(&t);
        }
        cur = c.source();
    }
    scrub_url_creds(&s)
}

/// 只跟着跳到同一个接口（协议 + 主机 + 端口都一样）的地址；跳去别处的不跟，把那个 3xx 原样交回去。
/// 不这样的话：模型服务回一个 307 / 308 指向别的域名，带着邮件正文的请求会被原样再发到那里，
/// 而那个地址不在用户配的名单里、也没经过任何核对
fn same_origin_redirects() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() > 5 {
            return attempt.stop();
        }
        let same = attempt.previous().last().is_some_and(|prev| {
            let next = attempt.url();
            prev.scheme() == next.scheme() && prev.host_str() == next.host_str() && prev.port_or_known_default() == next.port_or_known_default()
        });
        if same { attempt.follow() } else { attempt.stop() }
    })
}

/// 供 AI / OAuth / Graph 共用的 HTTP 客户端：每次请求实时按当前代理设置和系统代理决定走哪条路，
/// 不使用 reqwest 默认在启动时拍一次快照的静态系统代理（issue #16：开关代理软件后 AI 连不上）
pub fn http_client() -> Result<reqwest::Client, reqwest::Error> {
    http_client_for(None)
}

/// 按账号构造 HTTP 客户端（用于 Outlook Graph 发信、OAuth 换令牌等需要遵循分账号代理的场景）
pub fn http_client_for(account_id: Option<i64>) -> Result<reqwest::Client, reqwest::Error> {
    reqwest::Client::builder()
        // 连接阶段单独限时：不限的话，连不上的主机（包被丢掉、没有拒绝）要等到整个请求超时才知道
        .connect_timeout(CONNECT_TIMEOUT)
        .redirect(same_origin_redirects())
        .pool_idle_timeout(Duration::from_secs(30))
        .pool_max_idle_per_host(1)
        .proxy(reqwest::Proxy::custom(move |url| {
            let host = url.host_str()?;
            match pick(&effective_mode(account_id), system_proxy, host, account_id) {
                Ok(Some((spec, _))) => proxy_url(&spec),
                Ok(None) => None,
                // 自定义代理无效时返回一个不可达的本地占位地址，绝不让 reqwest 静默直连泄漏真实出口 IP
                Err(_) => Some("http://0.0.0.0:1".to_string()),
            }
        }))
        .build()
}

/// 账号没有覆盖代理时直接复用全局 client；设了「直连」时用直连 client；设了专用代理时用该账号的 client
pub fn account_http(global: &reqwest::Client, account_id: Option<i64>) -> reqwest::Client {
    let Some(id) = account_id else { return global.clone() };
    let mode = ACCOUNT_MODES.read().unwrap().get(&id).cloned();
    match mode {
        None => global.clone(),
        Some(Mode::Off) => http_direct().clone(),
        Some(_) => http_client_for(Some(id)).unwrap_or_else(|_| global.clone()),
    }
}

/// 不走代理的直连 HTTP 客户端：跟随系统代理但代理软件没开（端口连不上）时退回直连用
pub fn http_direct() -> &'static reqwest::Client {
    static DIRECT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    DIRECT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(CONNECT_TIMEOUT)
            .redirect(same_origin_redirects())
            .pool_idle_timeout(Duration::from_secs(30))
            .pool_max_idle_per_host(1)
            .build()
            .expect("direct http client")
    })
}

/// HTTP 请求连接失败时：如果当前是「跟随系统」且走了系统代理，清缓存并允许退回直连重试一次
pub fn http_fallback_direct(url: &str, err: &reqwest::Error) -> bool {
    http_fallback_direct_for(None, url, err)
}

pub fn http_fallback_direct_for(account_id: Option<i64>, url: &str, err: &reqwest::Error) -> bool {
    if !err.is_connect() {
        return false;
    }
    let Some(host) = url::Url::parse(url).ok().and_then(|u| u.host_str().map(str::to_string)) else {
        return false;
    };
    if matches!(proxy_for_account(account_id, &host), Some((_, false))) {
        clear_proxy_cache();
        return true;
    }
    false
}

/// 自定义代理模式下 HTTP 连接失败时给出明确提示（与 dial_by 保持一致，绝不输出账密）
pub fn custom_proxy_err(url: &str, err: &reqwest::Error) -> Option<String> {
    custom_proxy_err_for(None, url, err)
}

pub fn custom_proxy_err_for(account_id: Option<i64>, url: &str, err: &reqwest::Error) -> Option<String> {
    if let Err(msg) = ensure_proxy_ok_url(account_id, url) {
        return Some(msg);
    }
    if !err.is_connect() {
        return None;
    }
    let host = url::Url::parse(url).ok()?.host_str()?.to_string();
    match proxy_for_account(account_id, &host) {
        Some((spec, true)) => {
            let proxy = &spec.addr;
            Some(if account_id.is_some() && ACCOUNT_MODES.read().unwrap().contains_key(&account_id.unwrap()) {
                tr!(
                    "连不上该账号的自定义代理 {proxy}，请确认代理可用、地址和账密没填错（设置 → 账号 → 代理）",
                    "Can't reach this account's custom proxy {proxy}. Check that the proxy is running and its address/credentials are right (Settings → Accounts → Proxy)"
                )
            } else {
                tr!(
                    "连不上自定义代理 {proxy}，请确认代理软件开着、地址和账密没填错（设置 → 隐私与网络 → 代理）",
                    "Can't reach the custom proxy {proxy}. Check that your proxy app is running and its address/credentials are right (Settings → Privacy & network → Proxy)"
                )
            })
        }
        _ => None,
    }
}

/// 系统代理地址和不走代理的名单（Windows「设置 → 网络 → 代理」，读注册表）
#[cfg(windows)]
fn system_proxy() -> Option<(String, Vec<String>)> {
    let k = windows_registry::CURRENT_USER.open(r"Software\Microsoft\Windows\CurrentVersion\Internet Settings").ok()?;
    if k.get_u32("ProxyEnable").ok()? == 0 {
        return None;
    }
    let server = parse_server(&k.get_string("ProxyServer").ok()?)?;
    let bypass = k.get_string("ProxyOverride").unwrap_or_default().split(';').map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()).collect();
    Some((server, bypass))
}

/// macOS「系统设置 → 网络 → 代理」（ClashX 等设成系统代理时在这里），用 scutil --proxy 读
#[cfg(target_os = "macos")]
static MAC_PROXY_CACHE: std::sync::Mutex<Option<(std::time::Instant, Option<(String, Vec<String>)>)>> = std::sync::Mutex::new(None);

#[cfg(target_os = "macos")]
fn system_proxy() -> Option<(String, Vec<String>)> {
    if let Some((at, v)) = MAC_PROXY_CACHE.lock().unwrap().as_ref() {
        if at.elapsed() < Duration::from_secs(30) {
            return v.clone();
        }
    }
    let v = std::process::Command::new("scutil").arg("--proxy").output().ok().and_then(|o| parse_scutil(&String::from_utf8_lossy(&o.stdout)));
    *MAC_PROXY_CACHE.lock().unwrap() = Some((std::time::Instant::now(), v.clone()));
    v
}

#[cfg(target_os = "macos")]
pub fn clear_proxy_cache() {
    *MAC_PROXY_CACHE.lock().unwrap() = None;
}

#[cfg(not(target_os = "macos"))]
pub fn clear_proxy_cache() {}

#[cfg(not(any(windows, target_os = "macos")))]
fn system_proxy() -> Option<(String, Vec<String>)> {
    let raw = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]
        .iter()
        .find_map(|k| std::env::var(k).ok().filter(|v| !v.trim().is_empty()))?;
    let no = std::env::var("NO_PROXY").or_else(|_| std::env::var("no_proxy")).unwrap_or_default();
    parse_env_proxy(&raw, &no)
}

/// Linux / 类 Unix 环境变量代理（HTTPS_PROXY / HTTP_PROXY + NO_PROXY），只认 HTTP(S) 代理
#[cfg_attr(any(windows, target_os = "macos"), allow(dead_code))]
fn parse_env_proxy(raw: &str, no_proxy: &str) -> Option<(String, Vec<String>)> {
    let server = clean_addr(raw)?;
    let bypass = no_proxy
        .split(',')
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .map(|s| if s.starts_with('.') { format!("*{s}") } else { s })
        .collect();
    Some((server, bypass))
}

/// scutil --proxy 的输出：优先 HTTPS 代理，没有再用 HTTP 代理；ExceptionsList 是不走代理的名单
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn parse_scutil(t: &str) -> Option<(String, Vec<String>)> {
    let val = |k: &str| t.lines().find_map(|l| l.trim().strip_prefix(k).and_then(|r| r.trim_start().strip_prefix(':')).map(|v| v.trim().to_string()));
    let pick = |p: &str| (val(&format!("{p}Enable")).as_deref() == Some("1")).then(|| Some(format!("{}:{}", val(&format!("{p}Proxy"))?, val(&format!("{p}Port"))?))).flatten();
    let server = pick("HTTPS").or_else(|| pick("HTTP"))?;
    let mut bypass = Vec::new();
    // 「不对简单主机名使用代理」：和 Windows 的 <local> 一个意思
    if val("ExcludeSimpleHostnames").as_deref() == Some("1") {
        bypass.push("<local>".to_string());
    }
    let mut inside = false;
    for l in t.lines() {
        let l = l.trim();
        if l.starts_with("ExceptionsList") {
            inside = true;
        } else if inside && l.starts_with('}') {
            break;
        } else if inside {
            if let Some((_, v)) = l.split_once(':') {
                bypass.push(v.trim().to_lowercase());
            }
        }
    }
    Some((server, bypass))
}

/// "127.0.0.1:7890" 或 "http=…;https=…;socks=…"：取 HTTPS 的，没有就取 HTTP 的（只有 SOCKS 时不用）
#[cfg_attr(not(windows), allow(dead_code))]
fn parse_server(v: &str) -> Option<String> {
    let v = v.trim();
    let pick = if v.contains('=') {
        let part = |name: &str| v.split(';').find_map(|p| p.trim().strip_prefix(name).map(|x| x.trim().to_string()));
        part("https=").or_else(|| part("http="))?
    } else {
        v.to_string()
    };
    let pick = pick.trim_start_matches("http://").trim_end_matches('/').to_string();
    (!pick.is_empty() && pick.contains(':')).then_some(pick)
}

fn bypassed(host: &str, list: &[String]) -> bool {
    let h = host.to_lowercase();
    list.iter().any(|p| {
        if p == "<local>" {
            return !h.contains('.');
        }
        if let Some(hit) = in_cidr(&h, p) {
            return hit;
        }
        match p.split_once('*') {
            None => *p == h,
            Some((a, b)) => h.len() >= a.len() + b.len() && h.starts_with(a) && h.ends_with(b),
        }
    })
}

/// 连上 host:port（遵循全局代理），返回可以直接在上面跑 TLS 的 TCP 连接，以及实际建连路径
#[allow(dead_code)]
pub async fn dial(host: &str, port: u16) -> Result<(TcpStream, DialVia), String> {
    dial_for(None, host, port).await
}

/// 连上 host:port（优先遵循指定账号的代理设置；account_id 为 None 时走全局代理）
pub async fn dial_for(account_id: Option<i64>, host: &str, port: u16) -> Result<(TcpStream, DialVia), String> {
    let mode = effective_mode(account_id);
    let via = pick(&mode, system_proxy, host, account_id)?;
    dial_by(via, host, port).await
}

/// 给长连接（IMAP / 代理隧道）打开内核 TCP Keepalive：休眠唤醒或代理节点静默断流时，
/// 1~2 分钟内就能被系统发现并触发静默重连，不用干等 9 分钟 IDLE 超时
fn enable_keepalive(s: &TcpStream) {
    let ka = socket2::TcpKeepalive::new()
        .with_time(Duration::from_secs(60))
        .with_interval(Duration::from_secs(15));
    let _ = socket2::SockRef::from(s).set_tcp_keepalive(&ka);
}

/// via：（代理配置, 是否严格）。严格时代理连不上或拒绝都直接报错，不退回直连；报错里绝不打印账密
async fn dial_by(via: Option<(ProxySpec, bool)>, host: &str, port: u16) -> Result<(TcpStream, DialVia), String> {
    if let Some((spec, strict)) = via {
        let proxy = &spec.addr;
        if let Ok(Ok(s)) = tokio::time::timeout(Duration::from_secs(5), TcpStream::connect(proxy.as_str())).await {
            enable_keepalive(&s);
            let first = match tokio::time::timeout(Duration::from_secs(20), tunnel(s, host, port, spec.auth.as_ref())).await {
                Ok(Ok(s)) => return Ok((s, if strict { DialVia::CustomProxy } else { DialVia::SystemProxy })),
                Ok(Err(e)) => tr!("经代理 {proxy} 连 {host}:{port} 失败：{e}", "Connecting to {host}:{port} through proxy {proxy} failed: {e}"),
                Err(_) => return Err(tr!("经代理 {proxy} 连 {host}:{port} 超时", "Connecting to {host}:{port} through proxy {proxy} timed out")),
            };
            if strict {
                return Err(first);
            }
            // 代理明确拒绝（公司代理常只放行 443 端口）：直连再试一次，两个原因都报出来
            crate::applog::info(&format!("{first}，改直连"));
            return match dial_direct(host, port).await {
                Ok(s) => Ok((s, DialVia::Direct)),
                Err(e) => Err(tr!("{first}；改直连也失败：{e}", "{first}; a direct connection also failed: {e}")),
            };
        }
        if strict {
            return Err(tr!(
                "连不上自定义代理 {proxy}，请确认代理软件开着、地址和账密没填错",
                "Can't reach the custom proxy {proxy}. Check that your proxy app is running and its address/credentials are right"
            ));
        }
        // 代理没开：直连
    }
    dial_direct(host, port).await.map(|s| (s, DialVia::Direct))
}

/// 不走代理直连（代理节点封了某些端口时用，比如不少节点封 SMTP 的 587）
pub async fn dial_direct(host: &str, port: u16) -> Result<TcpStream, String> {
    let s = tokio::time::timeout(Duration::from_secs(15), TcpStream::connect((host, port)))
        .await
        .map_err(|_| tr!("连接 {host}:{port} 超时", "Connecting to {host}:{port} timed out"))?
        .map_err(|e| tr!("连不上 {host}:{port}：{e}", "Can't connect to {host}:{port}: {e}"))?;
    enable_keepalive(&s);
    Ok(s)
}

async fn tunnel(mut s: TcpStream, host: &str, port: u16, auth: Option<&ProxyAuth>) -> Result<TcpStream, String> {
    let auth_hdr = match auth {
        Some(a) if !a.user.is_empty() || !a.pass.is_empty() => {
            let b64 = base64::engine::general_purpose::STANDARD.encode(format!("{}:{}", a.user, a.pass));
            format!("Proxy-Authorization: Basic {b64}\r\n")
        }
        _ => String::new(),
    };
    s.write_all(format!("CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n{auth_hdr}\r\n").as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    // 逐字节读到响应头结束：邮件服务器的欢迎语可能紧跟在后面，不能多读
    let mut head = Vec::with_capacity(256);
    let mut b = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() > 8192 || s.read(&mut b).await.map_err(|e| e.to_string())? == 0 {
            return Err(crate::i18n::t("代理断开了连接", "The proxy closed the connection").into());
        }
        head.push(b[0]);
    }
    let line = String::from_utf8_lossy(&head).lines().next().unwrap_or("").to_string();
    match line.split_whitespace().nth(1) {
        Some("200") => Ok(s),
        Some("407") => Err(crate::i18n::t("代理需要账号密码认证（407），请检查代理用户名和密码", "Proxy authentication required (407). Check your proxy username and password.").into()),
        _ => Err(tr!("代理拒绝：{line}", "The proxy refused: {line}")),
    }
}

/// 「192.168.0.0/16」「169.254/16」这类网段写法（macOS 默认例外里就有）；不是网段写法返回 None
fn in_cidr(host: &str, pat: &str) -> Option<bool> {
    let (net, bits) = pat.split_once('/')?;
    let bits: u32 = bits.parse().ok().filter(|b| *b <= 32)?;
    let mut parts: Vec<u8> = net.split('.').map(|x| x.parse().ok()).collect::<Option<_>>()?;
    if parts.is_empty() || parts.len() > 4 {
        return Some(false);
    }
    parts.resize(4, 0);
    let net = u32::from_be_bytes([parts[0], parts[1], parts[2], parts[3]]);
    let Ok(ip) = host.parse::<std::net::Ipv4Addr>() else { return Some(false) };
    let mask = if bits == 0 { 0 } else { u32::MAX << (32 - bits) };
    Some(u32::from(ip) & mask == net & mask)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn proxy_server_formats() {
        assert_eq!(parse_server("127.0.0.1:7890").as_deref(), Some("127.0.0.1:7890"));
        assert_eq!(parse_server("http=127.0.0.1:1080;https=127.0.0.1:1081;socks=127.0.0.1:1082").as_deref(), Some("127.0.0.1:1081"));
        assert_eq!(parse_server("http://proxy.lan:8080/").as_deref(), Some("proxy.lan:8080"));
        assert_eq!(parse_server("socks=127.0.0.1:1080"), None);
    }

    #[test]
    fn scutil_output() {
        let t = "<dictionary> {\n  ExceptionsList : <array> {\n    0 : 127.0.0.1\n    1 : *.local\n  }\n  HTTPEnable : 1\n  HTTPPort : 7890\n  HTTPProxy : 127.0.0.1\n  HTTPSEnable : 1\n  HTTPSPort : 7891\n  HTTPSProxy : 127.0.0.1\n}";
        let (s, b) = parse_scutil(t).unwrap();
        assert_eq!(s, "127.0.0.1:7891");
        assert_eq!(b, vec!["127.0.0.1", "*.local"]);
        assert!(parse_scutil("<dictionary> {\n  HTTPEnable : 0\n}").is_none());
    }

    #[test]
    fn bypass_list() {
        let l: Vec<String> = ["localhost", "127.*", "*.corp.cn", "<local>"].iter().map(|s| s.to_string()).collect();
        assert!(bypassed("127.0.0.1", &l));
        assert!(bypassed("mail.corp.cn", &l));
        assert!(bypassed("intranet", &l));
        assert!(!bypassed("imap.gmail.com", &l));
        let m: Vec<String> = ["192.168.0.0/16", "169.254/16"].iter().map(|s| s.to_string()).collect();
        assert!(bypassed("192.168.1.10", &m));
        assert!(bypassed("169.254.3.4", &m));
        assert!(!bypassed("10.0.0.1", &m));
        assert!(!bypassed("mail.example.com", &m));
    }

    #[test]
    fn proxy_modes() {
        let sys = || Some(("1.2.3.4:7890".to_string(), vec!["*.corp.cn".to_string()]));
        assert_eq!(pick(&Mode::System, sys, "imap.gmail.com", None), Ok(Some((ProxySpec { addr: "1.2.3.4:7890".to_string(), auth: None }, false))));
        assert_eq!(pick(&Mode::System, sys, "mail.corp.cn", None), Ok(None));
        assert_eq!(pick(&Mode::Off, || panic!("不该读系统代理"), "imap.gmail.com", None), Ok(None));
        let c = Mode::Custom(ProxySpec { addr: "127.0.0.1:7890".into(), auth: None });
        assert_eq!(pick(&c, || panic!("不该读系统代理"), "imap.gmail.com", None), Ok(Some((ProxySpec { addr: "127.0.0.1:7890".to_string(), auth: None }, true))));
        assert_eq!(pick(&c, || panic!("不该读系统代理"), "intranet", None), Ok(Some((ProxySpec { addr: "127.0.0.1:7890".to_string(), auth: None }, true))));
        assert_eq!(pick(&c, || panic!("不该读系统代理"), "127.0.0.1", None), Ok(None));
        assert_eq!(pick(&c, || panic!("不该读系统代理"), "localhost", None), Ok(None));
        // 自定义代理无效时必须明确阻断，严禁回退系统代理或直连，且报错绝不回显含凭据的原始字符串
        let bad = Mode::InvalidCustom("alice:topsecret@127.0.0.1:7890".into());
        let err = pick(&bad, || panic!("不该读系统代理"), "imap.gmail.com", None).unwrap_err();
        assert!(!err.contains("topsecret") && !err.contains("alice"), "无效代理报错绝不能泄露旧凭据：{err}");
        assert_eq!(pick(&bad, || panic!("不该读系统代理"), "127.0.0.1", None), Ok(None));
        assert_eq!(scrub_url_creds("alice:topsecret@127.0.0.1:7890"), "***@127.0.0.1:7890");
    }

    #[test]
    fn clean_addr_formats() {
        assert_eq!(clean_addr("127.0.0.1:7890").as_deref(), Some("127.0.0.1:7890"));
        assert_eq!(clean_addr(" http://proxy.lan:8080/ ").as_deref(), Some("proxy.lan:8080"));
        assert_eq!(clean_addr("[::1]:7890").as_deref(), Some("[::1]:7890"));
        // 显式 80 端口（HTTP 默认端口）必须保留，不能被 URL 规范化吞掉
        assert_eq!(clean_addr("proxy.company.com:80").as_deref(), Some("proxy.company.com:80"));
        assert_eq!(clean_addr("http://proxy.company.com:80/").as_deref(), Some("proxy.company.com:80"));
        assert_eq!(clean_addr("HTTP://PROXY.COMPANY.COM:80").as_deref(), Some("proxy.company.com:80"));
        assert_eq!(clean_addr("[::1]:80").as_deref(), Some("[::1]:80"));
        // 中文域名/非法多字节字符绝不能触发切片 panic
        assert!(clean_addr("代理服务器.example:8080").is_some());
        for bad in [
            "https://127.0.0.1:7890",
            "socks5://127.0.0.1:1080",
            "::1:7890",
            "127.0.0.1",
            "proxy.company.com",
            "http://proxy.company.com",
            ":7890",
            "a:0",
            "a:99999",
            "代理服务器",
            "你好世界：8080",
            "🚀",
            "http://",
            "user:pass@127.0.0.1:7890",
            "http://u:p@proxy.lan:8080",
        ] {
            assert_eq!(clean_addr(bad), None, "{bad}");
        }
        // 绑定地址校验：换代理后绝不复发旧代理密码
        let raw = crate::secret::encode_proxy_auth("alice", "pw", "127.0.0.1:7890");
        assert_eq!(crate::secret::decode_proxy_auth_for(&raw, "127.0.0.1:7890"), Some(("alice".into(), "pw".into())));
        assert_eq!(crate::secret::decode_proxy_auth_for(&raw, "10.0.0.2:8080"), None);
    }

    /// 自定义代理没开：直接报错、报错里带代理地址，不退回直连，且绝不泄露密码
    #[tokio::test]
    async fn custom_proxy_down_is_error() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap().to_string();
        drop(l);
        let spec = ProxySpec { addr: addr.clone(), auth: Some(ProxyAuth { user: "alice".into(), pass: "s3cr3t-pw".into() }) };
        let r = dial_by(Some((spec, true)), "imap.example.com", 993).await;
        let e = r.err().expect("应该报错");
        assert!(e.contains(&addr), "{e}");
        assert!(!e.contains("s3cr3t-pw"), "密码绝不能出现在报错里：{e}");
    }

    /// 假代理：带账密认证时必须发 Proxy-Authorization: Basic，且欢迎语不被吃掉；407 给明确提示
    #[tokio::test]
    async fn tunnel_keeps_greeting_and_sends_proxy_auth() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            // 第一次：验证带 Basic auth 后回 200 + 欢迎语
            let (mut s, _) = l.accept().await.unwrap();
            let mut buf = [0u8; 512];
            let n = s.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            assert!(req.starts_with("CONNECT imap.example.com:993 HTTP/1.1"), "{req}");
            let expect = format!("Proxy-Authorization: Basic {}", base64::engine::general_purpose::STANDARD.encode("bob:p@ss:1"));
            assert!(req.contains(&expect), "缺少认证头：{req}");
            s.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n* OK hello\r\n").await.unwrap();
            // 第二次：模拟 407 认证失败
            let (mut s2, _) = l.accept().await.unwrap();
            let _ = s2.read(&mut buf).await.unwrap();
            s2.write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n").await.unwrap();
        });
        let s = TcpStream::connect(addr).await.unwrap();
        let auth = ProxyAuth { user: "bob".into(), pass: "p@ss:1".into() };
        let mut s = tunnel(s, "imap.example.com", 993, Some(&auth)).await.unwrap();
        let mut g = [0u8; 12];
        s.read_exact(&mut g).await.unwrap();
        assert_eq!(&g, b"* OK hello\r\n");

        let s2 = TcpStream::connect(addr).await.unwrap();
        let err = tunnel(s2, "imap.example.com", 993, None).await.err().unwrap();
        assert!(err.contains("407"), "{err}");
        srv.await.unwrap();

        // 验证 dial_by 严格区分 CustomProxy 与 SystemProxy，避免 SMTP 错误回退直连
        let l3 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr3 = l3.local_addr().unwrap().to_string();
        let srv3 = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut s, _) = l3.accept().await.unwrap();
                let mut b = [0u8; 256];
                let _ = s.read(&mut b).await;
                let _ = s.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n").await;
            }
        });
        let (_, v_custom) = dial_by(Some((ProxySpec { addr: addr3.clone(), auth: None }, true)), "smtp.example.com", 587).await.unwrap();
        assert_eq!(v_custom, DialVia::CustomProxy);
        let (_, v_sys) = dial_by(Some((ProxySpec { addr: addr3, auth: None }, false)), "smtp.example.com", 587).await.unwrap();
        assert_eq!(v_sys, DialVia::SystemProxy);
        srv3.await.unwrap();
    }

    static TEST_GLOBAL_MODE: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[test]
    fn per_account_proxy_overrides_global() {
        let _guard = TEST_GLOBAL_MODE.lock().unwrap_or_else(|e| e.into_inner());
        configure_with_auth("custom", "10.0.0.1:7890", None);
        configure_account(9901, "off", "", None);
        configure_account(9902, "custom", "10.0.0.2:8080", Some(ProxyAuth { user: "u".into(), pass: "p".into() }));
        assert_eq!(proxy_for_account(Some(9901), "imap.qq.com"), None);
        let p2 = proxy_for_account(Some(9902), "imap.gmail.com").unwrap();
        assert_eq!(p2.0.addr, "10.0.0.2:8080");
        assert_eq!(p2.0.auth.as_ref().map(|a| a.user.as_str()), Some("u"));
        assert!(p2.1);
        // 未覆盖的账号跟随全局
        let p3 = proxy_for_account(Some(9903), "imap.gmail.com").unwrap();
        assert_eq!(p3.0.addr, "10.0.0.1:7890");
        remove_account_proxy(9901);
        remove_account_proxy(9902);
        configure_with_auth("system", "", None);
    }

    #[test]
    fn env_proxy_formats() {
        let (s, b) = parse_env_proxy("http://127.0.0.1:7890/", "localhost, .corp.cn, 127.0.0.1").unwrap();
        assert_eq!(s, "127.0.0.1:7890");
        assert!(bypassed("mail.corp.cn", &b));
        assert!(bypassed("localhost", &b));
        assert!(!bypassed("api.openai.com", &b));
        assert!(parse_env_proxy("socks5://127.0.0.1:1080", "").is_none());
    }

    /// 同一个 http_client() 在切换代理设置后立刻生效，且带账密时会发送 Proxy-Authorization（issue #16 + #81）
    #[tokio::test]
    async fn http_client_follows_proxy_changes() {
        let _guard = TEST_GLOBAL_MODE.lock().unwrap_or_else(|e| e.into_inner());
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let mut buf = [0u8; 1024];
            let n = s.read(&mut buf).await.unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await.unwrap();
            req
        });
        let client = http_client().unwrap();
        // 先设成带账密的自定义代理，发往外部域名应该走到本地假代理并带 Basic 认证
        configure_with_auth("custom", &addr.to_string(), Some(ProxyAuth { user: "alice".into(), pass: "pw123".into() }));
        let body = client.get("http://proxy-test.invalid/v1/models").timeout(Duration::from_secs(5)).send().await.unwrap().text().await.unwrap();
        assert_eq!(body, "ok");
        let got = srv.await.unwrap();
        assert!(got.starts_with("GET http://proxy-test.invalid/v1/models"), "{got}");
        let expect_auth = base64::engine::general_purpose::STANDARD.encode("alice:pw123");
        assert!(got.contains(&expect_auth), "HTTP 请求缺少代理认证头：{got}");
        // 再切回不用代理，同一个 client 对外域名不应再走代理
        configure_with_auth("off", "", None);
        assert_eq!(proxy_for("proxy-test.invalid"), None);
        configure_with_auth("system", "", None);
        // 脱敏检查：URL 里的代理账密不能出现在错误日志里
        assert_eq!(scrub_url_creds("connect http://alice:pw123@127.0.0.1:7890 failed"), "connect http://***@127.0.0.1:7890 failed");
    }
}
