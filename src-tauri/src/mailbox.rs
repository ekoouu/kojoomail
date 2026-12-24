//! 每个账号一个同步任务，只保持一条 IMAP 连接：
//!   - 空闲时在收件箱上 IDLE，服务器有新信会主动推送，不轮询
//!   - 用户操作（标已读、移动、取正文）通过队列交给它，先打断 IDLE，做完再回去等
//!   - 断线指数退避重连；密码错误连续 3 次就暂停，等用户修复，避免被服务器封号

use crate::mime;
use crate::store::{now, Store};
use crate::text;
use crate::oauth::{self, Auth};
use crate::{secret, Ctx};
use anyhow::{anyhow, Result};
use futures::TryStreamExt;
use rusqlite::params;
use serde::Serialize;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::Emitter;
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot, Notify};

type Tls = tokio_native_tls::TlsStream<TcpStream>;
type Session = async_imap::Session<Tls>;
type ImapErr = async_imap::error::Error;

fn timed_out() -> ImapErr {
    ImapErr::Io(std::io::Error::new(std::io::ErrorKind::TimedOut, crate::i18n::t("服务器迟迟没有回应", "the server stopped responding")))
}

/// 给一条 IMAP 命令限时。连接半死不活时（本机代理还连着、代理后面已经断了）服务器的回应永远等不来，
/// 不限时这个账号就一直停在「同步中」，走不到重连那一步。超时算连接坏了（和读写出错一样），由外层断开重连
async fn tmo<T>(secs: u64, f: impl std::future::Future<Output = std::result::Result<T, ImapErr>>) -> std::result::Result<T, ImapErr> {
    tokio::time::timeout(Duration::from_secs(secs), f).await.unwrap_or_else(|_| Err(timed_out()))
}

/// 同上，用于回应是一串数据的命令（取邮件、列文件夹、改标记）：发命令和收完整串回应合起来限时
async fn tmo_all<S, T>(secs: u64, f: impl std::future::Future<Output = std::result::Result<S, ImapErr>>) -> std::result::Result<Vec<T>, ImapErr>
where
    S: futures::Stream<Item = std::result::Result<T, ImapErr>>,
{
    tokio::time::timeout(Duration::from_secs(secs), async { f.await?.try_collect::<Vec<T>>().await }).await.unwrap_or_else(|_| Err(timed_out()))
}

/// 这个错误是不是说明连接本身不能再用了（读写出错、超时、回应解析不了）。服务器明确说「不行」（NO / BAD）的不算：连接是好的
fn conn_broken(e: &anyhow::Error) -> bool {
    match e.downcast_ref::<ImapErr>() {
        Some(ImapErr::No(_) | ImapErr::Bad(_)) | None => false,
        Some(_) => true,
    }
}

/// 自动预取时下载到一半连接坏了的邮件（编号 → 到什么时候之前不再自动取）。
/// 网很慢时一封几兆的信 5 分钟下不完：每次重连完整同步又先取它、又超时，后面的文件夹和排队的操作永远轮不到。
/// 所以失败一次就歇半小时，用户自己点开不受影响
static PREFETCH_COOL: std::sync::LazyLock<std::sync::Mutex<HashMap<i64, i64>>> = std::sync::LazyLock::new(Default::default);
/// 账号 → 到什么时候之前整个不自动预取。光让失败的那一封歇着不够：最新 40 封里有好几封都下不完时，它们轮流超时，
/// 账号照样一直在重连。所以预取时连接坏过一次，这个账号半小时内不再自动预取，先把别的文件夹和排队的操作做了
static PREFETCH_PAUSE: std::sync::LazyLock<std::sync::Mutex<HashMap<i64, i64>>> = std::sync::LazyLock::new(Default::default);

/// 这封信会不会被自动取正文（已经有了，或者在它那个文件夹最新的 PREFETCH 封里）。
/// 新邮件提醒要不要「等 AI 分析完再弹」看这个：不会被取正文的信 AI 也分析不了，等下去提醒永远不来
pub fn in_prefetch(ctx: &Ctx, id: i64) -> bool {
    let st = ctx.store.lock().unwrap();
    st.conn
        .query_row(
            "SELECT m.has_body OR m.id IN (SELECT id FROM messages WHERE folder_id=m.folder_id AND uid>0 ORDER BY date DESC LIMIT ?2) FROM messages m WHERE m.id=?1",
            params![id, PREFETCH as i64],
            |r| r.get::<_, bool>(0),
        )
        .unwrap_or(false)
}

/// 服务器拒绝登录时说的话像不像「一时不行」（繁忙、限流、维护），而不是密码 / 授权不对。
/// 一时不行的按连不上处理（过一会儿自己重试）；当成密码错的话，连着三次就停 24 小时等用户来修
fn login_temporary(msg: &str) -> bool {
    let m = msg.to_lowercase();
    // 服务器明说是密码 / 授权问题的，不管还带了什么别的词
    if ["authenticationfailed", "authorizationfailed", "invalid credentials", "[expired]", "application-specific password", "授权码", "密码错误"].iter().any(|k| m.contains(k)) {
        return false;
    }
    ["[unavailable]", "[inuse]", "[limit]", "[serverbug]", "temporar", "try again", "too many", "rate limit", "unavailable", "server busy", "system busy", "maintenance", "繁忙", "频繁", "稍后"]
        .iter()
        .any(|k| m.contains(k))
}

/// 首次同步只拉最近这么多天、每个文件夹最多这么多封，旧邮件不主动下载
const INITIAL_DAYS: i64 = 60;
const INITIAL_MAX: usize = 800;
/// 收件箱最新这么多封预取正文（预览和 AI 要用），其余点开再取
const PREFETCH: usize = 40;
const IDLE_SECS: u64 = 9 * 60;
/// 一条连接用了这么久才断，算服务器到点收回（不是出了问题）：直接重连，界面上不报断线
const ROUTINE_DROP_SECS: i64 = 120;
const FULL_SYNC_SECS: i64 = 15 * 60;

pub enum Op {
    Body { msg_id: i64, path: String, uid: u32, reply: oneshot::Sender<Result<(), String>> },
    Flags { path: String, uids: Vec<u32>, flag: &'static str, add: bool },
    /// ids 和 uids 一一对应；本地已先挪到目标文件夹（uid 记成 -id 占位），失败会挪回去
    Move { from: String, uids: Vec<u32>, to: String, ids: Vec<i64> },
    Delete { path: String, uids: Vec<u32> },
    /// 清空整个文件夹（只用于「已删除」「垃圾邮件」），包括本地没同步下来的旧邮件。
    /// upto = 点清空那一刻本机这个文件夹里最大的编号：只清到它为止，之后才进来的信用户没见过，不能跟着删
    /// （0 = 本机一封都没有，只能整个清，这种不重试，而且只在点了之后马上轮到时才做：排了一阵才轮到——比如离线时点的——
    /// 这期间进来的信用户没见过，整个清会把它们一起永久删掉，所以作废，让用户联网后再点）。
    /// uv = 那一刻文件夹的 UIDVALIDITY，服务器重建过就不清了。at = 点清空的时间
    Empty { path: String, upto: u32, uv: i64, at: i64 },
    FolderCreate { parent: Option<String>, name: String, reply: oneshot::Sender<Result<(), String>> },
    FolderRename { path: String, name: String, reply: oneshot::Sender<Result<(), String>> },
    FolderDelete { path: String, reply: oneshot::Sender<Result<(), String>> },
    /// retry = 这是失败后的重试：上一次可能其实存上了、只是回应没等到，先按 Message-ID 查一下有没有，有就不再存
    Append { role: &'static str, raw: Vec<u8>, retry: bool },
    /// 把本机 .eml 导入到指定路径的文件夹（不自动重试，避免重复写入）
    AppendPath { path: String, raw: Vec<u8>, seen: bool, reply: oneshot::Sender<Result<(), String>> },
    /// 在服务器上按关键词搜索（拉回最多 40 封本机缺的邮件头，不发提醒、不跑规则、不进 AI）
    Search { folder_id: Option<i64>, query: String, reply: oneshot::Sender<Result<(usize, Vec<i64>), String>> },
    SyncFolder { folder_id: i64 },
    /// 导入 .eml 后的同步：不弹提醒、不跑邮件规则（规则只对新到的邮件生效）
    SyncFolderQuiet { folder_id: i64 },
    SyncAll,
    /// 账号的「历史邮件」范围改了，叫同步任务去补旧邮件
    History,
    /// 代理配置变更：断开当前连接，立刻按新代理重连
    Reconnect,
}

impl Op {
    /// 失败后重试用的副本（取正文的请求不重试，直接告诉界面失败）
    fn again(&self) -> Option<Op> {
        Some(match self {
            Op::Body { .. } => return None,
            Op::Flags { path, uids, flag, add } => Op::Flags { path: path.clone(), uids: uids.clone(), flag, add: *add },
            Op::Move { from, uids, to, ids } => Op::Move { from: from.clone(), uids: uids.clone(), to: to.clone(), ids: ids.clone() },
            Op::Delete { path, uids } => Op::Delete { path: path.clone(), uids: uids.clone() },
            // 没有范围的整个清：重试时会把第一次之后才进来的信也清掉，不重试（用户可以再点一次）
            Op::Empty { upto: 0, .. } => return None,
            Op::Empty { path, upto, uv, at } => Op::Empty { path: path.clone(), upto: *upto, uv: *uv, at: *at },
            Op::FolderCreate { .. } | Op::FolderRename { .. } | Op::FolderDelete { .. } => return None,
            Op::Append { role, raw, .. } => Op::Append { role, raw: raw.clone(), retry: true },
            Op::AppendPath { .. } | Op::Search { .. } => return None,
            Op::SyncFolder { folder_id } => Op::SyncFolder { folder_id: *folder_id },
            Op::SyncFolderQuiet { folder_id } => Op::SyncFolderQuiet { folder_id: *folder_id },
            Op::SyncAll => Op::SyncAll,
            Op::History => Op::History,
            Op::Reconnect => return None,
        })
    }
}

/// 一个操作最多试几次（每次失败都会断开重连）
const MAX_TRIES: u8 = 3;
/// 断线期间最多攒这么多待执行的操作
const MAX_BACKLOG: usize = 5000;
type Backlog = VecDeque<(Op, u8)>;

pub struct Worker {
    pub tx: mpsc::UnboundedSender<Op>,
    pub wake: Arc<Notify>,
    pub stop: Arc<Notify>,
    /// 用户点了「重试」/改了密码：密码错误暂停时也立刻重连
    pub force: Arc<AtomicBool>,
}

impl Worker {
    pub fn send(&self, op: Op) {
        let _ = self.tx.send(op);
        self.wake.notify_one();
    }
    pub fn retry(&self) {
        self.force.store(true, Ordering::Relaxed);
        self.wake.notify_one();
    }
}

/// 移动最终失败：把本地占位挪回原文件夹，下次同步按服务器实际情况对账
fn rollback_move(ctx: &Ctx, account_id: i64, ids: &[i64]) {
    let st = ctx.store.lock().unwrap();
    st.undo_moves(Some(ids));
    let _ = st.refresh_counts(account_id);
    drop(st);
    let _ = ctx.app.emit("mail-changed", serde_json::json!({ "accountId": account_id }));
}

fn give_up(ctx: &Ctx, account_id: i64, op: Op) {
    match op {
        Op::Move { ids, .. } => {
            log_line(ctx, account_id, crate::i18n::t("移动邮件多次失败，已放回原文件夹", "Moving emails failed several times; they're back in their original folder").into());
            rollback_move(ctx, account_id, &ids);
        }
        Op::Append { role, .. } => log_line(ctx, account_id, tr!("保存到「{role}」文件夹失败", "Couldn't save to the \"{role}\" folder")),
        _ => log_line(ctx, account_id, crate::i18n::t("有一个操作多次失败，已放弃", "An action failed several times and was dropped").into()),
    }
}

/// p 是不是 base 这个文件夹本身，或者在它下面。delim 是服务器的层级分隔符，还不知道（空）时只认本身
pub fn path_under(p: &str, base: &str, delim: &str) -> bool {
    p == base || (!delim.is_empty() && p.strip_prefix(base).is_some_and(|rest| rest.starts_with(delim)))
}

/// 服务器明确标了用途的文件夹（收件箱按名字、其余按 SPECIAL-USE 标记）；没标的返回空
fn marked_role(path: &str, attrs: &[String]) -> &'static str {
    if path.eq_ignore_ascii_case("INBOX") {
        return "inbox";
    }
    for (attr, role) in [("sent", "sent"), ("drafts", "drafts"), ("trash", "trash"), ("junk", "junk"), ("archive", "archive"), ("all", "all"), ("flagged", "starred")] {
        if attrs.iter().any(|a| a == attr) {
            return role;
        }
    }
    ""
}

/// 按名字认系统文件夹（服务器没标用途时用）
pub fn role_of_leaf(leaf: &str) -> &'static str {
    match leaf.to_lowercase().as_str() {
        "sent" | "sent messages" | "sent items" | "sent mail" | "已发送" | "已发送邮件" => "sent",
        "drafts" | "draft" | "草稿" | "草稿箱" => "drafts",
        "trash" | "deleted" | "deleted messages" | "deleted items" | "已删除" | "已删除邮件" => "trash",
        "junk" | "spam" | "junk e-mail" | "junk email" | "垃圾邮件" | "垃圾箱" => "junk",
        "archive" | "archives" | "归档" => "archive",
        _ => "",
    }
}

/// 连不上的时候：取正文的请求马上回失败，其余操作攒着等连上再做
fn park_ops(rx: &mut mpsc::UnboundedReceiver<Op>, backlog: &mut Backlog, why: &str) {
    while let Ok(op) = rx.try_recv() {
        match op {
            Op::Body { reply, .. } => {
                let _ = reply.send(Err(why.to_string()));
            }
            Op::FolderCreate { reply, .. } | Op::FolderRename { reply, .. } | Op::FolderDelete { reply, .. } | Op::AppendPath { reply, .. } => {
                let _ = reply.send(Err(why.to_string()));
            }
            Op::Search { reply, .. } => {
                let _ = reply.send(Err(why.to_string()));
            }
            Op::Reconnect => {}
            op => {
                if backlog.len() < MAX_BACKLOG {
                    backlog.push_back((op, 0));
                }
            }
        }
    }
}

#[derive(Serialize, Clone, Default, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub account_id: i64,
    /// connecting | syncing | idle | error | offline
    pub state: String,
    pub error: String,
    /// auth | network | ""
    pub error_kind: String,
    pub last_ok: i64,
    pub fails: u32,
    pub progress_done: u32,
    pub progress_total: u32,
    pub log: Vec<String>,
}

#[derive(Clone)]
struct Cfg {
    id: i64,
    #[allow(dead_code)]
    email: String,
    username: String,
    host: String,
    port: u16,
    provider: String,
    oauth: bool,
}

fn load_cfg(ctx: &Ctx, id: i64) -> Result<Cfg> {
    let st = ctx.store.lock().unwrap();
    Ok(st.conn.query_row(
        "SELECT id, email, username, imap_host, imap_port, provider, auth FROM accounts WHERE id=?",
        [id],
        |r| Ok(Cfg { id: r.get(0)?, email: r.get(1)?, username: r.get(2)?, host: r.get(3)?, port: r.get::<_, i64>(4)? as u16, provider: r.get(5)?, oauth: r.get::<_, String>(6)? == "oauth" }),
    )?)
}

pub struct ConnErr {
    pub auth: bool,
    pub msg: String,
}

/// XOAUTH2：第一次回应发令牌；登录失败时服务器会再发一段错误说明，回空串结束
struct XOAuth2(Option<String>);

impl async_imap::Authenticator for XOAuth2 {
    type Response = String;
    fn process(&mut self, _: &[u8]) -> String {
        self.0.take().unwrap_or_default()
    }
}

/// 连接并登录（添加账号时的测试也用它）
pub async fn connect(host: &str, port: u16, user: &str, auth: &Auth) -> Result<Session, ConnErr> {
    connect_for(None, host, port, user, auth).await
}

/// 按指定账号的代理设置连接并登录（None = 走全局代理）
pub async fn connect_for(account_id: Option<i64>, host: &str, port: u16, user: &str, auth: &Auth) -> Result<Session, ConnErr> {
    let net = |m: String| ConnErr { auth: false, msg: m };
    let (tcp, _) = crate::net::dial_for(account_id, host, port).await.map_err(net)?;
    let cx = native_tls::TlsConnector::new().map_err(|e| net(tr!("TLS 初始化失败：{e}", "TLS setup failed: {e}")))?;
    let tls = tokio::time::timeout(Duration::from_secs(15), tokio_native_tls::TlsConnector::from(cx).connect(host, tcp))
        .await
        .map_err(|_| net(crate::i18n::t("TLS 握手超时", "TLS handshake timed out").into()))?
        .map_err(|e| net(tr!("TLS 握手失败：{e}", "TLS handshake failed: {e}")))?;
    let mut client = async_imap::Client::new(tls);
    match tokio::time::timeout(Duration::from_secs(15), client.read_response()).await {
        Ok(Some(Ok(_))) => {}
        _ => return Err(net(crate::i18n::t("服务器没有响应", "The server didn't respond").into())),
    }
    let login = async {
        match auth {
            Auth::Password(p) => client.login(user, p).await,
            Auth::Bearer(t) => client.authenticate("XOAUTH2", XOAuth2(Some(format!("user={user}auth=Bearer {t}")))).await,
        }
    };
    let mut s = match tokio::time::timeout(Duration::from_secs(20), login).await {
        Err(_) => return Err(net(crate::i18n::t("登录超时", "Sign-in timed out").into())),
        Ok(Err((e, _))) => {
            let m = e.to_string();
            let auth = matches!(e, async_imap::error::Error::No(_) | async_imap::error::Error::Bad(_)) && !login_temporary(&m);
            return Err(ConnErr { auth, msg: if auth { tr!("服务器拒绝了登录：{m}", "The server refused the sign-in: {m}") } else { m } });
        }
        Ok(Ok(s)) => s,
    };
    // 网易邮箱要求先发 ID 才允许选择文件夹；其他服务器忽略即可
    match tokio::time::timeout(
        Duration::from_secs(10),
        s.id([("name", Some("KojooMail")), ("version", Some(env!("CARGO_PKG_VERSION"))), ("vendor", Some("kojoo"))]),
    )
    .await
    {
        // 办成了，或者服务器明说不认这条命令：都照常往下
        Ok(Ok(_)) | Ok(Err(ImapErr::No(_) | ImapErr::Bad(_))) => {}
        // 没等到回应 / 回应读坏了：它迟到的回应会被当成下一条命令的回应，后面全部错位。这条连接不要了，重连
        Ok(Err(e)) => return Err(net(e.to_string())),
        Err(_) => return Err(net(crate::i18n::t("服务器没有响应", "The server didn't respond").into())),
    }
    Ok(s)
}

pub fn spawn(ctx: Arc<Ctx>, account_id: i64) -> Worker {
    let (tx, rx) = mpsc::unbounded_channel();
    let wake = Arc::new(Notify::new());
    let stop = Arc::new(Notify::new());
    let force = Arc::new(AtomicBool::new(false));
    let w = Worker { tx, wake: wake.clone(), stop: stop.clone(), force: force.clone() };
    tauri::async_runtime::spawn(run(ctx, account_id, rx, wake, stop, force));
    w
}

fn set_status(ctx: &Ctx, id: i64, f: impl FnOnce(&mut Status)) {
    let mut lines: Vec<(&str, String)> = Vec::new();
    let snap = {
        let mut map = ctx.status.lock().unwrap();
        let s = map.entry(id).or_insert_with(|| Status { account_id: id, ..Default::default() });
        let (state, error, logs) = (s.state.clone(), s.error.clone(), s.log.len());
        f(s);
        // 要写进日志文件的：新出现的错误、从出错恢复、过程记录（都不含邮件内容）。锁外再写
        let bad = |x: &str| x == "error" || x == "offline";
        if s.error != error && !s.error.is_empty() {
            lines.push(("WARN", format!("账号 {id} {} {} {}", s.state, s.error_kind, s.error)));
        } else if bad(&state) && s.state == "idle" {
            lines.push(("INFO", format!("账号 {id} 已恢复")));
        }
        lines.extend(s.log.iter().skip(logs).map(|l| ("INFO", format!("账号 {id} {l}"))));
        if s.log.len() > 20 {
            let n = s.log.len() - 20;
            s.log.drain(0..n);
        }
        s.clone()
    };
    for (level, l) in lines {
        crate::applog::write(level, &l);
    }
    let _ = ctx.app.emit("account-status", snap);
}

/// 服务器回了解析不了的话（比如 Outlook 断开前的「Unavailable … BYE」），错误里是一串字节数字：还原成文字，只留第一行
fn readable(e: &str) -> String {
    static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"Error\(Error \{ input: \[([0-9, ]+)\].*").unwrap());
    RE.replace(e, |c: &regex::Captures| {
        let bytes: Vec<u8> = c[1].split(", ").filter_map(|n| n.trim().parse().ok()).collect();
        let text = String::from_utf8_lossy(&bytes);
        tr!("服务器回了无法识别的内容：{}", "The server sent an unrecognized response: {}", text.lines().next().unwrap_or("").trim())
    })
    .into_owned()
}

fn log_line(ctx: &Ctx, id: i64, line: String) {
    let t = chrono::Local::now().format("%m-%d %H:%M:%S");
    set_status(ctx, id, |s| s.log.push(format!("{t} {line}")));
}

async fn run(ctx: Arc<Ctx>, id: i64, rx: mpsc::UnboundedReceiver<Op>, wake: Arc<Notify>, stop: Arc<Notify>, force: Arc<AtomicBool>) {
    let mut backoff = 10u64;
    let mut auth_fails = 0u32;
    let mut serve_fails = 0u32;
    let mut rx = Some(rx);
    let mut backlog: Backlog = VecDeque::new();
    let mut copied: HashSet<String> = HashSet::new();
    let mut copy_unsure: HashSet<String> = HashSet::new();
    loop {
        let cfg = match load_cfg(&ctx, id) {
            Ok(c) => c,
            Err(_) => return, // 账号被删了
        };
        // 读凭据可能卡在系统弹窗上等用户点，别占着异步线程
        let read = tokio::task::spawn_blocking(move || secret::read(&secret::account_key(id))).await.unwrap_or_else(|e| Err(e.to_string()));
        let stored = match read {
            Ok(v) => v,
            Err(e) => {
                // 这次没读到（Mac 锁屏 / 睡眠时钥匙串锁着）：密码还在，别报成授权失效，等一会儿自己再读
                log_line(&ctx, id, tr!("读不到系统里保存的密码：{e}", "Couldn't read the saved password from the system: {e}"));
                set_status(&ctx, id, |s| {
                    // 要人去点系统弹窗才会好：算「需要处理」，不算网络问题
                    s.state = "error".into();
                    s.error_kind = "store".into();
                    s.error = if cfg!(target_os = "macos") {
                        tr!("读不到钥匙串里保存的密码。系统弹出「Kojoo Mail 想要使用钥匙串」时，请输入开机密码并点「始终允许」（更新后常会问一次）；稍后会自动再试。（{e}）", "Couldn't read the saved password from the keychain. When macOS asks whether Kojoo Mail may use the keychain, enter your login password and choose Always Allow (it often asks once after an update). It will try again shortly. ({e})")
                    } else {
                        tr!("暂时读不到系统里保存的密码，稍后会自动再试。（{e}）", "Couldn't read the saved password from the system just now. It will try again shortly. ({e})")
                    };
                });
                // 平时的操作（点开邮件）不触发重读，免得一点就弹一次系统窗口；到点、点了「重试」、重新填了密码才再读
                let base = secret::cred_gen(id);
                let deadline = tokio::time::Instant::now() + Duration::from_secs(backoff);
                loop {
                    tokio::select! {
                        _ = tokio::time::sleep_until(deadline) => break,
                        _ = wake.notified() => {
                            park_ops(rx.as_mut().unwrap(), &mut backlog, crate::i18n::t("读不到这个账号保存的密码，请先处理", "Can't read this account's saved password. Fix that first."));
                            if force.swap(false, Ordering::Relaxed) || secret::cred_gen(id) != base {
                                secret::retry_now();
                                break;
                            }
                        }
                        _ = stop.notified() => return,
                    }
                }
                backoff = (backoff * 2).min(300);
                park_ops(rx.as_mut().unwrap(), &mut backlog, crate::i18n::t("读不到这个账号保存的密码，请先处理", "Can't read this account's saved password. Fix that first."));
                continue;
            }
        };
        let Some(stored) = stored else {
            set_status(&ctx, id, |s| { s.state = "error".into(); s.error_kind = "auth".into(); s.fails = 0; s.error = crate::i18n::t("没有找到这个账号的密码，请重新填写", "No password found for this account. Please enter it again.").into(); });
            loop {
                tokio::select! { _ = wake.notified() => {}, _ = stop.notified() => return }
                park_ops(rx.as_mut().unwrap(), &mut backlog, crate::i18n::t("这个账号还没有密码", "This account has no password yet"));
                let again = tokio::task::spawn_blocking(move || secret::read(&secret::account_key(id))).await;
                if !matches!(again, Ok(Ok(None))) {
                    break;
                }
            }
            continue;
        };
        // 钥匙串此时已在上面的 spawn_blocking 中解锁（Mac）；确保全局与本账号的代理账密已载入 net.rs
        crate::commands::hydrate_proxy_auth(&ctx, Some(id));
        set_status(&ctx, id, |s| s.state = "connecting".into());
        // 一键登录的账号：先用长期授权换短期令牌（换不到时同样分授权失效 / 网络问题）
        let used_cached_oauth = cfg.oauth && oauth::has_cached(id);
        let auth = if cfg.oauth {
            oauth::access_token(&ctx.http, id, &cfg.provider).await.map(Auth::Bearer).map_err(|e| ConnErr { auth: e.auth, msg: e.msg })
        } else {
            Ok(Auth::Password(stored))
        };
        // 用户改密码 / 重新登录时版本号会加一（见 secret::cred_gen）
        let base = secret::cred_gen(id);
        let mut res = match auth {
            Ok(a) => connect_for(Some(id), &cfg.host, cfg.port, &cfg.username, &a).await,
            Err(e) => Err(e),
        };
        // 缓存里的短期令牌偶尔会被服务器提前失效（或休眠唤醒边界）：静默换一次新令牌立刻重试，不误报红色「授权失效」
        if used_cached_oauth && matches!(&res, Err(e) if e.auth) {
            oauth::forget(id);
            res = match oauth::access_token(&ctx.http, id, &cfg.provider).await {
                Ok(t) => connect_for(Some(id), &cfg.host, cfg.port, &cfg.username, &Auth::Bearer(t)).await,
                Err(e) => Err(ConnErr { auth: e.auth, msg: e.msg }),
            };
        }
        match res {
            Err(e) => {
                log_line(&ctx, id, tr!("连接失败：{}", "Connection failed: {}", e.msg));
                if e.auth {
                    oauth::forget(id);
                    auth_fails += 1;
                    let paused = auth_fails >= 3;
                    set_status(&ctx, id, |s| {
                        s.state = "error".into();
                        s.error_kind = "auth".into();
                        s.error = e.msg.clone();
                        s.fails = auth_fails;
                    });
                    // 密码错了：重试几次（可能是服务器抽风），连续 3 次就停。
                    // 平时的操作（点开邮件、标星）不会触发重新登录，只有改了密码或点「重试」才会，免得被服务器封号
                    let wait = if paused { 24 * 3600 } else { 60 };
                    let deadline = tokio::time::Instant::now() + Duration::from_secs(wait);
                    loop {
                        tokio::select! {
                            _ = tokio::time::sleep_until(deadline) => break,
                            _ = wake.notified() => {
                                park_ops(rx.as_mut().unwrap(), &mut backlog, crate::i18n::t("账号授权失效，请先修复", "The account's authorization has expired. Fix it first."));
                                let changed = secret::cred_gen(id) != base;
                                if force.swap(false, Ordering::Relaxed) || changed {
                                    auth_fails = 0;
                                    break;
                                }
                            }
                            _ = stop.notified() => return,
                        }
                    }
                } else {
                    set_status(&ctx, id, |s| { s.state = "offline".into(); s.error_kind = "network".into(); s.error = e.msg.clone(); });
                    let deadline = tokio::time::Instant::now() + Duration::from_secs(backoff);
                    loop {
                        tokio::select! {
                            _ = tokio::time::sleep_until(deadline) => break,
                            _ = wake.notified() => {
                                park_ops(rx.as_mut().unwrap(), &mut backlog, crate::i18n::t("邮件服务器暂时连不上", "Can't reach the mail server right now"));
                                if force.swap(false, Ordering::Relaxed) {
                                    break;
                                }
                            }
                            _ = stop.notified() => return,
                        }
                    }
                    backoff = (backoff * 2).min(300);
                }
                park_ops(rx.as_mut().unwrap(), &mut backlog, crate::i18n::t("邮件服务器暂时连不上", "Can't reach the mail server right now"));
            }
            Ok(session) => {
                backoff = 10;
                auth_fails = 0;
                force.store(false, Ordering::Relaxed);
                log_line(&ctx, id, crate::i18n::t("已连接", "Connected").into());
                let started = now();
                let mut w = SessionWorker {
                    ctx: ctx.clone(),
                    cfg,
                    s: Some(session),
                    selected: String::new(),
                    caps: HashSet::new(),
                    last_full: 0,
                    rx: rx.take().unwrap(),
                    backlog: std::mem::take(&mut backlog),
                    copied: std::mem::take(&mut copied),
                    copy_unsure: std::mem::take(&mut copy_unsure),
                    backfill_skip: HashSet::new(),
                    prefetch_due: false,
                    skip_rules: false,
                    inbox_next: None,
                    backfill: false,
                    backfill_q: None,
                    last_peek: 0,
                    broken: false,
                    reconnect: false,
                };
                let r = w.serve(&wake, &stop).await;
                let want_reconnect = w.reconnect;
                if let Some(s) = w.s.take() {
                    let _ = tokio::time::timeout(Duration::from_secs(5), async move { let mut s = s; s.logout().await }).await;
                }
                rx = Some(w.rx);
                backlog = w.backlog;
                copied = w.copied;
                copy_unsure = w.copy_unsure;
                if want_reconnect {
                    serve_fails = 0;
                    set_status(&ctx, id, |s| { s.state = "connecting".into(); s.error.clear(); s.error_kind.clear(); });
                    continue;
                }
                match r {
                    Ok(()) => return, // 收到停止信号
                    Err(e) => {
                        let e = readable(&e.to_string());
                        log_line(&ctx, id, tr!("连接中断：{e}", "Connection lost: {e}"));
                        // 连了好一阵才断：多半是服务器到点主动断开（实测 Outlook 约 72 分钟一次、QQ 约 2 小时一次），马上重连就好。
                        // 不报「网络断开」，排着的操作也不退回，重连上接着做；真连不上时由上面「连接失败」那条路报
                        if now() - started >= ROUTINE_DROP_SECS {
                            serve_fails = 0;
                            set_status(&ctx, id, |s| { s.state = "connecting".into(); s.error.clear(); s.error_kind.clear(); });
                            tokio::select! {
                                _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                                _ = stop.notified() => return,
                            }
                            continue;
                        }
                        set_status(&ctx, id, |s| { s.state = "offline".into(); s.error_kind = "network".into(); s.error = e.clone(); });
                        // 连上没多久又出错（多半每次都会错）：越等越久，别每 5 秒重来一遍；点「重试」或改代理时立刻打断睡眠
                        serve_fails += 1;
                        let wait = (5u64 << (serve_fails - 1).min(6)).min(300);
                        let deadline = tokio::time::Instant::now() + Duration::from_secs(wait);
                        loop {
                            tokio::select! {
                                _ = tokio::time::sleep_until(deadline) => break,
                                _ = wake.notified() => {
                                    park_ops(rx.as_mut().unwrap(), &mut backlog, crate::i18n::t("邮件服务器暂时连不上", "Can't reach the mail server right now"));
                                    if force.swap(false, Ordering::Relaxed) {
                                        serve_fails = 0;
                                        break;
                                    }
                                }
                                _ = stop.notified() => return,
                            }
                        }
                        park_ops(rx.as_mut().unwrap(), &mut backlog, crate::i18n::t("邮件服务器暂时连不上", "Can't reach the mail server right now"));
                    }
                }
            }
        }
    }
}

struct SessionWorker {
    ctx: Arc<Ctx>,
    cfg: Cfg,
    s: Option<Session>,
    selected: String,
    caps: HashSet<String>,
    last_full: i64,
    rx: mpsc::UnboundedReceiver<Op>,
    backlog: Backlog,
    /// Op::Move 同步目标文件夹时为真：本机移动带进来的信不跑邮件规则
    skip_rules: bool,
    /// 上次同步收件箱时服务器报的 UIDNEXT；进 IDLE 前对一下，变了说明有新信没推过来（QQ 等声明支持 IDLE 却不推）
    inbox_next: Option<u32>,
    /// 还有没有旧邮件要补（完整同步后和收到 Op::History 时置真）
    backfill: bool,
    /// 正在往回补的那个文件夹
    backfill_q: Option<Backfill>,
    /// 补旧邮件期间上次看收件箱有没有新信的时间
    last_peek: i64,
    /// 不支持 MOVE 的服务器上移动 = 复制 + 删原件。已经复制成功、原件还没删掉的批次记在这里（跨重连留着）：
    /// 重试时只补删原件，不再复制一遍（不然目标文件夹里一封变两三封）。键 = 原文件夹 \n 目标文件夹 \n UID 集合
    copied: HashSet<String>,
    /// 复制命令发出去了、回应没等到的批次：不知道复制没有。重试前先去目标文件夹按 Message-ID 查
    copy_unsure: HashSet<String>,
    /// 这次连接里服务器不让打开的文件夹：补旧邮件时跳过它们，别反复撞
    backfill_skip: HashSet<i64>,
    /// 收件箱刚同步过、正文还没预取（服务器搜索带出来的同步）：排队的操作做完后补上，不让搜索等它
    prefetch_due: bool,
    /// 操作本身办成了、但随后发现连接坏了（比如邮件已经存进「已发送」，接着的同步超时）：
    /// 操作不能重做，连接也不能接着用，记在这里，由 run_ops 断开重连
    broken: bool,
    /// 用户改了代理设置，需要立刻用新配置重连
    reconnect: bool,
}

/// 正在往回补的那个文件夹。uids 是服务器上有、本机还没有的，从新到旧排，只存在内存里，断线重连后重新找
struct Backfill {
    folder: FolderRow,
    want: i64,
    uids: Vec<u32>,
    batches: u32,
}

#[derive(Clone)]
struct FolderRow {
    id: i64,
    path: String,
    role: String,
    uidvalidity: i64,
    last_sync: i64,
}

impl SessionWorker {
    fn sess(&mut self) -> &mut Session {
        self.s.as_mut().expect("session")
    }

    /// 依次执行排队的操作；失败的放回队首（最多试 MAX_TRIES 次），并断开重连
    async fn run_ops(&mut self) -> Result<()> {
        while let Ok(op) = self.rx.try_recv() {
            self.backlog.push_back((op, 0));
        }
        while let Some((op, tries)) = self.backlog.pop_front() {
            let again = op.again();
            if let Err(e) = self.do_op(op).await {
                if let Some(a) = again {
                    if tries + 1 < MAX_TRIES {
                        self.backlog.push_front((a, tries + 1));
                    } else {
                        self.forget_copies(&a);
                        give_up(&self.ctx, self.cfg.id, a);
                    }
                }
                return Err(e);
            }
            if self.reconnect {
                return Err(anyhow!("reconnect"));
            }
            if self.broken {
                return Err(anyhow!("{}", crate::i18n::t("连接出错，重新连接", "Connection error; reconnecting")));
            }
        }
        Ok(())
    }

    /// 一次移动不再做了（放弃 / 作废）：它记着的「已复制」进度一起清掉。
    /// 不清的话，以后同样这几封再移一次会被当成「已经复制过」，直接删原件
    fn forget_copies(&mut self, op: &Op) {
        if let Op::Move { from, to, .. } = op {
            let prefix = format!("{from}\n{to}\n");
            self.copied.retain(|k| !k.starts_with(&prefix));
            self.copy_unsure.retain(|k| !k.starts_with(&prefix));
        }
    }

    /// 服务器重建了 path 这个文件夹（UIDVALIDITY 变了）：排着队、按旧编号指着它的操作全部作废。
    /// 照做的话动的是另一封信：旧的 101 号是 A，重建后的 101 号可能是 B
    fn drop_stale_ops(&mut self, path: &str) {
        while let Ok(op) = self.rx.try_recv() {
            self.backlog.push_back((op, 0));
        }
        let gone = crate::i18n::t("这个文件夹刚被服务器重建，请稍后再试", "The server just rebuilt this folder. Try again in a moment.");
        let mut keep = VecDeque::new();
        let mut dropped = 0;
        for (op, tries) in std::mem::take(&mut self.backlog) {
            let stale = match &op {
                Op::Body { path: p, .. } | Op::Flags { path: p, .. } | Op::Delete { path: p, .. } | Op::Empty { path: p, .. } => p == path,
                Op::Move { from, .. } => from == path,
                _ => false,
            };
            if !stale {
                keep.push_back((op, tries));
                continue;
            }
            dropped += 1;
            self.forget_copies(&op);
            if let Op::Body { reply, .. } = op {
                let _ = reply.send(Err(gone.to_string()));
            }
        }
        self.backlog = keep;
        let prefix = format!("{path}\n");
        self.copied.retain(|k| !k.starts_with(&prefix));
        self.copy_unsure.retain(|k| !k.starts_with(&prefix));
        if dropped > 0 {
            crate::applog::warn(&format!("账号 {} 的一个文件夹被服务器重建，按旧编号排着的 {dropped} 个操作作废", self.cfg.id));
        }
    }

    /// 刚选中的文件夹是不是已经被服务器重建过（和本机记的 UIDVALIDITY 不一样）。是的话按旧编号的操作不能做
    fn rebuilt_since(&self, path: &str, mb: &async_imap::types::Mailbox) -> bool {
        let Some(now) = mb.uid_validity else { return false };
        let st = self.ctx.store.lock().unwrap();
        let known: i64 = st.conn.query_row("SELECT uidvalidity FROM folders WHERE account_id=? AND path=?", params![self.cfg.id, path], |r| r.get(0)).unwrap_or(0);
        known != 0 && known != now as i64
    }

    /// 当前选中的文件夹里有没有 Message-ID 正好是这个的信。
    /// 服务器的搜索是「包含」就算：找 123@x 会把 1123@x 也搜出来。所以搜到的只是候选，要把候选的邮件头取回来一字不差地比；
    /// 拿搜索结果直接当「有」，会把别的信认成副本，接着把原件删掉
    async fn has_msgid(&mut self, want: &str) -> Result<bool> {
        let m = norm_msgid(want);
        if m.is_empty() || !m.is_ascii() || m.contains('"') || m.contains('\\') || m.chars().any(|c| c.is_control()) {
            return Ok(false);
        }
        let mut found: Vec<u32> = match tmo(90, self.sess().uid_search(format!("HEADER Message-ID \"{m}\""))).await {
            Ok(s) => s.into_iter().collect(),
            Err(ImapErr::No(_) | ImapErr::Bad(_)) => return Ok(false),
            Err(e) => return Err(e.into()),
        };
        if found.is_empty() {
            return Ok(false);
        }
        found.sort_unstable_by(|a, b| b.cmp(a));
        found.truncate(20);
        let set = found.iter().map(|u| u.to_string()).collect::<Vec<_>>().join(",");
        let heads: Vec<async_imap::types::Fetch> = tmo_all(90, self.sess().uid_fetch(&set, "(UID BODY.PEEK[HEADER])")).await?;
        Ok(heads.iter().any(|f| norm_msgid(&mime::parse_head(f.header().unwrap_or(b"")).msgid) == m))
    }

    /// 这几封是不是已经都在 to 文件夹里了。Some(true) 都在；Some(false) 至少有一封确实不在（复制是整批成或整批不成，所以就是没复制）；
    /// None 核对不了（有的信没有 Message-ID，或者太多）
    async fn already_copied(&mut self, to: &str, ids: &[i64]) -> Result<Option<bool>> {
        let msgids: Vec<String> = {
            let st = self.ctx.store.lock().unwrap();
            ids.iter().map(|id| st.conn.query_row("SELECT msgid FROM messages WHERE id=?", [id], |r| r.get::<_, String>(0)).unwrap_or_default()).collect()
        };
        if msgids.is_empty() || msgids.len() > 300 || msgids.iter().any(|m| norm_msgid(m).is_empty() || !m.is_ascii()) {
            return Ok(None);
        }
        self.select(to).await?;
        for m in &msgids {
            if !self.has_msgid(m).await? {
                return Ok(Some(false));
            }
        }
        Ok(Some(true))
    }

    /// 长时间同步中途插空：用户点开的邮件取正文、标记已读/星标马上做，其余等同步完
    async fn quick_ops(&mut self) -> Result<()> {
        while let Ok(op) = self.rx.try_recv() {
            self.backlog.push_back((op, 0));
        }
        let mut rest = VecDeque::new();
        while let Some((op, tries)) = self.backlog.pop_front() {
            if matches!(op, Op::Body { .. } | Op::Flags { .. }) {
                let again = op.again();
                if let Err(e) = self.do_light(op).await {
                    // 和 run_ops 一样最多试 MAX_TRIES 次。以前这里不限次数：一个总是失败的标记操作会让账号
                    // 「连上 → 同步前先做它 → 失败断线 → 再连上」没完没了，一封新信都收不到
                    if let Some(a) = again {
                        if tries + 1 < MAX_TRIES {
                            rest.push_back((a, tries + 1));
                        } else {
                            self.forget_copies(&a);
                            give_up(&self.ctx, self.cfg.id, a);
                        }
                    }
                    rest.extend(self.backlog.drain(..));
                    self.backlog = rest;
                    return Err(e);
                }
            } else {
                rest.push_back((op, tries));
            }
        }
        self.backlog = rest;
        Ok(())
    }

    async fn serve(&mut self, wake: &Arc<Notify>, stop: &Arc<Notify>) -> Result<()> {
        let caps = tmo(30, self.sess().capabilities()).await?;
        for c in ["IDLE", "MOVE", "UIDPLUS", "SPECIAL-USE"] {
            if caps.has_str(c) {
                self.caps.insert(c.to_string());
            }
        }
        self.sync_folder_list().await?;
        self.full_sync().await?;
        loop {
            // 先把排队的操作做完
            self.run_ops().await?;
            if std::mem::take(&mut self.prefetch_due) {
                self.after_inbox_sync().await?;
                continue;
            }
            if now() - self.last_full > FULL_SYNC_SECS {
                // 到点对账时文件夹清单也重新对一遍（以前只在连上时对）。Gmail 改了界面语言，系统文件夹的名字会跟着变
                // （[Gmail]/Trash → [Gmail]/已删除邮件），不重新对的话本机一直按旧名字找
                self.sync_folder_list().await?;
                self.full_sync().await?;
                continue;
            }
            if self.backfill_step().await? {
                // 补旧邮件期间没在 IDLE 上等新信：每分钟顺带问一次收件箱的 UIDNEXT，变了就照来新信那样拉。
                // 这不是定时轮询：只在补旧邮件那几分钟里看，补完回到 IDLE
                if now() - self.last_peek > 60 {
                    self.last_peek = now();
                    if let Some(inbox) = self.folder_by_role("inbox") {
                        if self.uid_next(&inbox.path).await? != self.inbox_next {
                            self.sync_folder(&inbox, true).await?;
                            self.after_inbox_sync().await?;
                        }
                    }
                }
                continue;
            }
            set_status(&self.ctx, self.cfg.id, |s| { s.state = "idle".into(); s.error.clear(); s.error_kind.clear(); s.last_ok = now(); });
            // 然后在收件箱上等新邮件 / 新操作 / 停止
            let woke = self.wait(wake, stop).await?;
            match woke {
                Wake::Stop => return Ok(()),
                Wake::NewMail => {
                    if let Some(inbox) = self.folder_by_role("inbox") {
                        self.sync_folder(&inbox, true).await?;
                        self.after_inbox_sync().await?;
                    }
                }
                Wake::Timeout | Wake::Op => {}
            }
        }
    }

    async fn wait(&mut self, wake: &Arc<Notify>, stop: &Arc<Notify>) -> Result<Wake> {
        if !self.caps.contains("IDLE") {
            // 不支持 IDLE 的服务器（163 等）：每分钟问一次收件箱状态，UIDNEXT 变了就是来了新信，最多 5 分钟做一次完整同步。
            // 必须是 STATUS 这类真命令：163 不把 NOOP 算活动，4 分钟就「Autologout; idle for too long」，每次查信都得重新登录（实测）
            let inbox = self.folder_by_role("inbox").map(|f| f.path).unwrap_or_else(|| "INBOX".into());
            let first = self.uid_next(&inbox).await?;
            for _ in 0..5 {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_secs(60)) => {}
                    _ = wake.notified() => return Ok(Wake::Op),
                    _ = stop.notified() => return Ok(Wake::Stop),
                }
                if self.uid_next(&inbox).await? != first {
                    return Ok(Wake::NewMail);
                }
            }
            return Ok(Wake::NewMail);
        }
        let inbox = self.folder_by_role("inbox").map(|f| f.path).unwrap_or_else(|| "INBOX".into());
        let mb = self.select(&inbox).await?;
        // 服务器声明支持 IDLE 却不推（QQ 等）：这次选中收件箱顺带拿到的 UIDNEXT 和上次同步时不一样，就是有新信，不等推送直接去拉
        if let (Some(a), Some(b)) = (mb.uid_next, self.inbox_next) {
            if a != b {
                return Ok(Wake::NewMail);
            }
        }
        let session = self.s.take().expect("session");
        let mut handle = session.idle();
        match tokio::time::timeout(Duration::from_secs(30), handle.init()).await {
            Ok(Ok(())) => {}
            Ok(Err(e)) => return Err(anyhow!(tr!("IDLE 失败：{e}", "IDLE failed: {e}"))),
            Err(_) => return Err(anyhow!("{}", crate::i18n::t("进入 IDLE 超时", "Entering IDLE timed out"))),
        }
        let outcome = {
            let (fut, _stop_src) = handle.wait_with_timeout(Duration::from_secs(IDLE_SECS));
            tokio::select! {
                r = fut => match r {
                    Ok(async_imap::extensions::idle::IdleResponse::NewData(_)) => Wake::NewMail,
                    Ok(_) => Wake::Timeout,
                    Err(e) => return Err(anyhow!(tr!("IDLE 中断：{e}", "IDLE interrupted: {e}"))),
                },
                _ = wake.notified() => Wake::Op,
                _ = stop.notified() => Wake::Stop,
            }
        };
        let session = tokio::time::timeout(Duration::from_secs(20), handle.done())
            .await
            .map_err(|_| anyhow!("{}", crate::i18n::t("退出 IDLE 超时", "Leaving IDLE timed out")))??;
        self.s = Some(session);
        Ok(outcome)
    }

    async fn uid_next(&mut self, path: &str) -> Result<Option<u32>> {
        let mb = tokio::time::timeout(Duration::from_secs(20), self.sess().status(path, "(UIDNEXT)"))
            .await
            .map_err(|_| anyhow!("{}", crate::i18n::t("服务器没有响应", "The server didn't respond")))??;
        Ok(mb.uid_next)
    }

    async fn select(&mut self, path: &str) -> Result<async_imap::types::Mailbox> {
        let mb = tmo(30, self.sess().select(path)).await?;
        self.selected = path.to_string();
        Ok(mb)
    }

    fn folder_by_role(&self, role: &str) -> Option<FolderRow> {
        let st = self.ctx.store.lock().unwrap();
        st.conn
            .query_row(
                "SELECT id, path, role, uidvalidity, last_sync FROM folders WHERE account_id=? AND role=? LIMIT 1",
                params![self.cfg.id, role],
                |r| Ok(FolderRow { id: r.get(0)?, path: r.get(1)?, role: r.get(2)?, uidvalidity: r.get(3)?, last_sync: r.get(4)? }),
            )
            .ok()
    }

    fn folder_by_id(&self, id: i64) -> Option<FolderRow> {
        let st = self.ctx.store.lock().unwrap();
        st.conn
            .query_row(
                "SELECT id, path, role, uidvalidity, last_sync FROM folders WHERE id=? AND account_id=?",
                params![id, self.cfg.id],
                |r| Ok(FolderRow { id: r.get(0)?, path: r.get(1)?, role: r.get(2)?, uidvalidity: r.get(3)?, last_sync: r.get(4)? }),
            )
            .ok()
    }

    async fn sync_folder_list(&mut self) -> Result<()> {
        let names: Vec<async_imap::types::Name> = tmo_all(60, self.sess().list(Some(""), Some("*"))).await?;
        let gmail = self.cfg.host.contains("gmail") || self.cfg.provider == "gmail";
        let mut seen_roles = HashSet::new();
        let mut rows = vec![];
        let attrs_of = |n: &async_imap::types::Name| -> Vec<String> { n.attributes().iter().map(|a| format!("{a:?}").to_lowercase()).collect() };
        let skip = |attrs: &[String]| attrs.iter().any(|a| a.contains("noselect") || a.contains("nonexistent"));
        // 服务器明确标了用途的先占住：不然用户自己建的、名字叫 Trash / Deleted 的普通文件夹排在前面时，
        // 会按名字被当成「已删除」，点「清空」清掉的是它
        let marked: HashSet<&'static str> = names.iter().filter(|n| !skip(&attrs_of(n))).map(|n| marked_role(n.name(), &attrs_of(n))).filter(|r| !r.is_empty()).collect();
        for n in &names {
            let attrs = attrs_of(n);
            if skip(&attrs) {
                continue;
            }
            let path = n.name().to_string();
            let delim = n.delimiter().unwrap_or("/");
            let decoded = text::decode_mutf7(&path);
            let leaf = decoded.rsplit(delim).next().unwrap_or(&decoded).to_string();
            let lower = decoded.to_lowercase();
            let mut role = marked_role(&path, &attrs);
            if role.is_empty() {
                let guess = role_of_leaf(&leaf);
                if !marked.contains(guess) {
                    role = guess;
                }
            }
            if gmail && lower.contains("[gmail]/important") {
                continue; // Gmail 的「重要」是视图，不同步
            }
            if !role.is_empty() && !seen_roles.insert(role) {
                role = ""; // 同一角色只认第一个
            }
            rows.push((path, leaf, role.to_string(), delim.to_string()));
        }
        let st = self.ctx.store.lock().unwrap();
        let existing: Vec<(i64, String)> = {
            let mut q = st.conn.prepare("SELECT id, path FROM folders WHERE account_id=?")?;
            let v = q.query_map([self.cfg.id], |r| Ok((r.get(0)?, r.get(1)?)))?.filter_map(|x| x.ok()).collect();
            v
        };
        let keep: HashSet<&String> = rows.iter().map(|r| &r.0).collect();
        for (fid, p) in &existing {
            if !keep.contains(p) {
                // 有本机刚挪进来的占位（文件夹还在创建中）先不删
                let pending: i64 = st.conn.query_row("SELECT COUNT(*) FROM messages WHERE folder_id=? AND uid<0", [fid], |r| r.get(0))?;
                if pending > 0 {
                    continue;
                }
                let ids: Vec<i64> = {
                    let mut q = st.conn.prepare("SELECT id FROM messages WHERE folder_id=?")?;
                    let v = q.query_map([fid], |r| r.get(0))?.filter_map(|x| x.ok()).collect();
                    v
                };
                st.delete_messages(&ids)?; // 连同搜索索引和 .eml 一起清
                st.conn.execute("DELETE FROM folders WHERE id=?", [fid])?;
            }
        }
        for (path, name, role, delim) in rows {
            st.conn.execute(
                "INSERT INTO folders(account_id, path, name, role, delim) VALUES(?,?,?,?,?)
                 ON CONFLICT(account_id, path) DO UPDATE SET name=excluded.name, role=excluded.role, delim=excluded.delim",
                params![self.cfg.id, path, name, role, delim],
            )?;
        }
        drop(st);
        let _ = self.ctx.app.emit("mail-changed", serde_json::json!({ "accountId": self.cfg.id, "folders": true }));
        Ok(())
    }

    async fn full_sync(&mut self) -> Result<()> {
        set_status(&self.ctx, self.cfg.id, |s| s.state = "syncing".into());
        let folders: Vec<FolderRow> = {
            let st = self.ctx.store.lock().unwrap();
            let mut q = st.conn.prepare(
                "SELECT id, path, role, uidvalidity, last_sync FROM folders WHERE account_id=? AND role IN ('inbox','sent','drafts','junk','archive','trash')
                 ORDER BY CASE role WHEN 'inbox' THEN 0 WHEN 'sent' THEN 1 ELSE 2 END",
            )?;
            let v = q
                .query_map([self.cfg.id], |r| Ok(FolderRow { id: r.get(0)?, path: r.get(1)?, role: r.get(2)?, uidvalidity: r.get(3)?, last_sync: r.get(4)? }))?
                .filter_map(|x| x.ok())
                .collect();
            v
        };
        let total = folders.len() as u32;
        for (i, f) in folders.iter().enumerate() {
            set_status(&self.ctx, self.cfg.id, |s| { s.progress_done = i as u32; s.progress_total = total; });
            self.quick_ops().await?;
            match self.sync_folder(f, f.role == "inbox").await {
                Ok(()) => {}
                // 服务器明确不让打开 / 不让查这个文件夹：连接是好的，跳过它接着同步别的。
                // 当成断线的话每次重连都卡在同一个文件夹上，后面的文件夹和排队的操作永远轮不到。收件箱不行还是算出错
                Err(e) if f.role != "inbox" && matches!(e.downcast_ref::<ImapErr>(), Some(ImapErr::No(_) | ImapErr::Bad(_))) => {
                    crate::applog::warn(&format!("账号 {} 的文件夹（{}）服务器不让同步，这一轮跳过：{e}", self.cfg.id, f.role));
                }
                Err(e) => return Err(e),
            }
            if f.role == "inbox" {
                self.after_inbox_sync().await?;
            }
        }
        set_status(&self.ctx, self.cfg.id, |s| { s.progress_done = total; s.progress_total = total; });
        self.last_full = now();
        self.backfill = true;
        Ok(())
    }

    /// 同步一个文件夹：新邮件头 + 已有邮件的已读/星标/删除变化
    async fn sync_folder(&mut self, f: &FolderRow, notify_new: bool) -> Result<()> {
        let mb = self.select(&f.path).await?;
        if f.role == "inbox" {
            self.inbox_next = mb.uid_next;
        }
        let uv = mb.uid_validity.unwrap_or(0) as i64;
        let rebuilt = f.uidvalidity != 0 && uv != 0 && f.uidvalidity != uv;
        // 第一次同步这个文件夹（不是「本地刚好清空了」）才算首次，首次不发提醒
        let initial = f.last_sync == 0;
        let (local_count, local_max, local_min): (i64, i64, i64) = {
            let st = self.ctx.store.lock().unwrap();
            if rebuilt {
                // 服务器重建了文件夹：本地缓存作废
                let ids: Vec<i64> = {
                    let mut q = st.conn.prepare("SELECT id FROM messages WHERE folder_id=?")?;
                    let v = q.query_map([f.id], |r| r.get(0))?.filter_map(|x| x.ok()).collect();
                    v
                };
                crate::applog::warn(&format!("文件夹（{}）被服务器重建：UIDVALIDITY {} → {}，本地 {} 封作废重拉", f.role, f.uidvalidity, uv, ids.len()));
                st.delete_messages(&ids)?;
                // 从这个文件夹移走、服务器上还没办完的占位：它们记的原编号是重建前的，现在那个编号可能是另一封信。
                // 占位删掉（这些信现在在服务器的哪儿，重拉时按那儿来），对应的移动在下面一起作废
                let leaving: Vec<i64> = {
                    let mut q = st.conn.prepare("SELECT id FROM messages WHERE uid<0 AND orig_folder=?")?;
                    let v = q.query_map([f.id], |r| r.get(0))?.filter_map(|x| x.ok()).collect();
                    v
                };
                st.delete_messages(&leaving)?;
                // 整批重拉只拉最近 60 天：已补到的历史范围也作废，之后按账号设置重新往回补
                st.conn.execute("UPDATE folders SET hist=60 WHERE id=?", [f.id])?;
            }
            st.conn.execute("UPDATE folders SET uidvalidity=? WHERE id=?", params![uv, f.id])?;
            // uid<0 是刚挪进来、还没对上服务器 UID 的占位，不算
            st.conn.query_row("SELECT COUNT(*), IFNULL(MAX(uid),0), IFNULL(MIN(uid),0) FROM messages WHERE folder_id=? AND uid>0", [f.id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?
        };
        if rebuilt {
            self.drop_stale_ops(&f.path);
        }
        // 正在补这个文件夹的旧邮件：清单里的 UID 是重建前的，作废
        if rebuilt && self.backfill_q.as_ref().is_some_and(|q| q.folder.id == f.id) {
            self.backfill_q = None;
        }

        // 1. 新邮件
        let new_uids: Vec<u32> = if mb.exists == 0 {
            vec![]
        } else if local_count == 0 {
            let since = chrono::Utc::now() - chrono::Duration::days(INITIAL_DAYS);
            let q = format!("SINCE {}", since.format("%d-%b-%Y"));
            let mut v: Vec<u32> = tmo(90, self.sess().uid_search(&q)).await?.into_iter().collect();
            v.sort_unstable_by(|a, b| b.cmp(a));
            v.truncate(INITIAL_MAX);
            v
        } else {
            let found: HashSet<u32> = tmo(90, self.sess().uid_search(format!("UID {}:*", local_max + 1))).await?;
            let mut v: Vec<u32> = found.into_iter().filter(|u| *u as i64 > local_max).collect();
            v.sort_unstable_by(|a, b| b.cmp(a));
            v
        };
        // 新邮件头是从新到旧一批批（150 封）写进库的。拉到一半断线的话，重连后只会找比本机最新一封更新的，
        // 没拉到的那些更早的就再也补不回来。所以要拉不止一批时，先把这个文件夹标成「待核对」（hist=1），全拉完再改回原值；
        // 中途断了它就留着 1，`backfill_step` 会按账号的历史邮件范围回头把缺的补上
        let many = new_uids.len() > 150;
        let hist0: i64 = if many {
            let st = self.ctx.store.lock().unwrap();
            let h = st.conn.query_row("SELECT hist FROM folders WHERE id=?", [f.id], |r| r.get(0)).unwrap_or(60);
            st.conn.execute("UPDATE folders SET hist=1 WHERE id=?", [f.id])?;
            h
        } else {
            0
        };
        // 邮件头是一批批入库的。入库之后、下面的对账做完之前断线的话，重连后这些信「已经在本机了」，不会再被当成新信：
        // 所以规则和提醒紧跟着入库做，哪怕这一轮后面出错（连取到一半出错也一样，已经入库的照做）
        let mut inserted = vec![];
        let fetched = self.fetch_heads_into(f, &new_uids, &mut inserted).await;
        // 邮件规则只对收件箱里这次新到的信跑一次；首次同步、服务器重建文件夹后整批重拉的、本机移动带进来的都不算
        let mut quiet = HashSet::new();
        if f.role == "inbox" && !initial && !rebuilt && !self.skip_rules && !inserted.is_empty() {
            let ids: Vec<i64> = inserted.iter().map(|x| x.0).collect();
            let (ops, q) = crate::rules::run(&self.ctx, self.cfg.id, f.id, &f.path, &ids);
            for op in ops {
                self.backlog.push_back((op, 0));
            }
            quiet = q;
        }
        if !inserted.is_empty() {
            let _ = self.ctx.store.lock().unwrap().refresh_counts(self.cfg.id);
            let _ = self.ctx.app.emit("mail-changed", serde_json::json!({ "accountId": self.cfg.id, "folderId": f.id }));
        }
        // 新邮件提醒（首次同步、UIDVALIDITY 重建、静默移动重扫都不提醒；未读、两天内的才算）
        if notify_new && !initial && !rebuilt && !self.skip_rules {
            let fresh: Vec<i64> = inserted.iter().filter(|(id, seen, _, date)| !seen && now() - date < 2 * 86400 && !quiet.contains(id)).map(|x| x.0).collect();
            if !fresh.is_empty() {
                let _ = self.ctx.newmail_tx.send(fresh);
            }
        }
        fetched?;
        if many {
            let st = self.ctx.store.lock().unwrap();
            st.conn.execute("UPDATE folders SET hist=? WHERE id=? AND hist=1", params![hist0, f.id])?;
        }

        // 2. 已有邮件的标记变化和删除（只看本地已有范围）。先把排队的标记推上去，免得刚标的已读被旧状态盖回去
        if local_count > 0 {
            self.quick_ops().await?;
            let gen0 = crate::FLAG_GEN.load(std::sync::atomic::Ordering::SeqCst);
            if self.selected != f.path {
                self.select(&f.path).await?;
            }
            let local_uids: Vec<u32> = {
                let st = self.ctx.store.lock().unwrap();
                let mut q = st.conn.prepare("SELECT uid FROM messages WHERE folder_id=? AND uid BETWEEN ? AND ? ORDER BY uid")?;
                let v = q.query_map(params![f.id, local_min, local_max], |r| r.get(0))?.filter_map(|x| x.ok()).collect();
                v
            };
            // 远程搜索拉回极旧单封 UID 时，local_min:local_max 可能跨越大片未同步区间；改按实际本地 UID 集合分批查，避免全历史 FLAGS 风暴
            let span = local_max.saturating_sub(local_min);
            let sets: Vec<String> = if span > (local_uids.len() as i64).saturating_mul(4).saturating_add(200) {
                uid_sets(&local_uids)
            } else {
                vec![format!("{local_min}:{local_max}")]
            };
            let mut server: HashMap<u32, (bool, bool, bool)> = HashMap::new();
            for set in sets {
                let fetches: Vec<async_imap::types::Fetch> = tmo_all(180, self.sess().uid_fetch(&set, "(UID FLAGS)")).await?;
                for ft in &fetches {
                    let Some(uid) = ft.uid else { continue };
                    let mut t = (false, false, false);
                    for fl in ft.flags() {
                        match fl {
                            async_imap::types::Flag::Seen => t.0 = true,
                            async_imap::types::Flag::Flagged => t.1 = true,
                            async_imap::types::Flag::Answered => t.2 = true,
                            _ => {}
                        }
                    }
                    server.insert(uid, t);
                }
            }
            // 标记清单里没有的本机邮件先记下来，不当场删（锁不能跨下面的 await）
            let missing: Vec<(i64, u32)> = {
                let st = self.ctx.store.lock().unwrap();
                let locals: Vec<(i64, u32, bool, bool, bool)> = {
                    let mut q = st.conn.prepare("SELECT id, uid, seen, flagged, answered FROM messages WHERE folder_id=? AND uid BETWEEN ? AND ?")?;
                    let v = q
                        .query_map(params![f.id, local_min, local_max], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?
                        .filter_map(|x| x.ok())
                        .collect();
                    v
                };
                let mut missing: Vec<(i64, u32)> = vec![];
                // 拿服务器标记期间用户在本地标过（比如一键已读）：这轮不覆盖标记，等排队的操作推上去后下轮再对
                let flags_fresh = crate::FLAG_GEN.load(std::sync::atomic::Ordering::SeqCst) == gen0;
                let tx = st.conn.unchecked_transaction()?;
                for (id, uid, seen, flagged, answered) in locals {
                    match server.get(&uid) {
                        None => missing.push((id, uid)),
                        Some(&(s2, f2, a2)) if flags_fresh && (s2, f2, a2) != (seen, flagged, answered) => {
                            tx.execute("UPDATE messages SET seen=?, flagged=?, answered=? WHERE id=?", params![s2, f2, a2, id])?;
                        }
                        _ => {}
                    }
                }
                tx.commit()?;
                missing
            };
            // 删之前按编号搜索再问服务器一遍（issue #26：标记清单回得不全时整批误删）；两次对不上这一轮一封都不删
            if !missing.is_empty() {
                let uids: Vec<u32> = missing.iter().map(|x| x.1).collect();
                let mut still: HashSet<u32> = HashSet::new();
                for set in uid_sets(&uids) {
                    still.extend(tmo(90, self.sess().uid_search(format!("UID {}", set))).await?);
                }
                match confirmed_gone(&missing, &still) {
                    Some(gone) => {
                        self.ctx.store.lock().unwrap().delete_messages(&gone)?;
                    }
                    None => {
                        let n = missing.iter().filter(|x| still.contains(&x.1)).count();
                        crate::applog::warn(&format!(
                            "文件夹（{}）对账：服务器回的标记清单里少了 {} 封，但按编号搜索其中 {} 封还在，这一轮不删，下一轮再对",
                            f.role,
                            missing.len(),
                            n
                        ));
                    }
                }
            }
        }
        {
            let st = self.ctx.store.lock().unwrap();
            st.conn.execute("UPDATE folders SET last_sync=? WHERE id=?", params![now(), f.id])?;
            st.refresh_counts(self.cfg.id)?;
        }
        let _ = self.ctx.app.emit("mail-changed", serde_json::json!({ "accountId": self.cfg.id, "folderId": f.id }));
        Ok(())
    }

    /// 按 UID 分批（每批 150 封）取邮件头写进库，返回这次新插入的 (id, 已读, 通知类, 日期)。
    /// 本机刚挪进来的占位按 Message-ID 对上，不算新插入
    async fn fetch_heads(&mut self, f: &FolderRow, uids: &[u32]) -> Result<Vec<(i64, bool, bool, i64)>> {
        let mut inserted = vec![];
        self.fetch_heads_into(f, uids, &mut inserted).await?;
        Ok(inserted)
    }

    /// 同上，新插入的边取边记进 inserted：取到一半出错时，前面已经入库的调用方也拿得到
    async fn fetch_heads_into(&mut self, f: &FolderRow, uids: &[u32], inserted: &mut Vec<(i64, bool, bool, i64)>) -> Result<()> {
        for chunk in uids.chunks(150) {
            let set = chunk.iter().map(|u| u.to_string()).collect::<Vec<_>>().join(",");
            let fetches: Vec<async_imap::types::Fetch> = tmo_all(180, self.sess().uid_fetch(&set, "(UID FLAGS INTERNALDATE RFC822.SIZE BODY.PEEK[HEADER])")).await?;
            let st = self.ctx.store.lock().unwrap();
            // 本机已经从这个文件夹移走、服务器上还没办完的信：它在服务器上还在原处，但本机那一行在目标文件夹里当占位。
            // 这时不能再往原处插一行：同一封信会出现两份、再被当成新信提醒 / 跑规则，移动最后没办成往回挪时还会撞上它
            let leaving: HashSet<i64> = {
                let mut q = st.conn.prepare("SELECT orig_uid FROM messages WHERE uid<0 AND orig_folder=?")?;
                let v = q.query_map([f.id], |r| r.get(0))?.filter_map(|x| x.ok()).collect();
                v
            };
            let tx = st.conn.unchecked_transaction()?;
            for ft in &fetches {
                let Some(uid) = ft.uid else { continue };
                if leaving.contains(&(uid as i64)) {
                    continue;
                }
                let h = mime::parse_head(ft.header().unwrap_or(b""));
                let (mut seen, mut flagged, mut answered) = (false, false, false);
                for fl in ft.flags() {
                    match fl {
                        async_imap::types::Flag::Seen => seen = true,
                        async_imap::types::Flag::Flagged => flagged = true,
                        async_imap::types::Flag::Answered => answered = true,
                        _ => {}
                    }
                }
                // 本机刚挪进来的邮件：按 Message-ID 对上占位，保留正文、AI 批注和待办
                if !h.msgid.is_empty() {
                    let n = tx.execute(
                        "UPDATE messages SET uid=?, seen=?, flagged=?, answered=?, orig_folder=NULL, orig_uid=NULL
                         WHERE id=(SELECT id FROM messages WHERE folder_id=? AND uid<0 AND msgid=? LIMIT 1)",
                        params![uid, seen, flagged, answered, f.id, h.msgid],
                    )?;
                    if n > 0 {
                        continue;
                    }
                }
                let date = if h.date > 0 { h.date } else { ft.internal_date().map(|d| d.timestamp()).unwrap_or_else(now) };
                let n = tx.execute(
                    "INSERT OR IGNORE INTO messages(account_id, folder_id, uid, msgid, in_reply_to, refs, from_name, from_addr, to_json, cc_json, reply_to, subject, date, seen, flagged, answered, has_att, bulk, size)
                     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    params![
                        self.cfg.id, f.id, uid, h.msgid, h.in_reply_to, h.refs, h.from.name, h.from.email,
                        serde_json::to_string(&h.to)?, serde_json::to_string(&h.cc)?, h.reply_to, h.subject, date,
                        seen, flagged, answered, h.multipart_mixed, if h.subscription { 2 } else { h.bulk as i64 }, ft.size.unwrap_or(0)
                    ],
                )?;
                if n > 0 {
                    let id = tx.last_insert_rowid();
                    // 定会话编号（要在取到 id 之后：里面也会插入行）
                    crate::thread::assign(&tx, self.cfg.id, id, &h.msgid, &h.in_reply_to, &h.refs)?;
                    let people = format!("{} {} {}", h.from.name, h.from.email, h.to.iter().map(|a| format!("{} {}", a.name, a.email)).collect::<Vec<_>>().join(" "));
                    tx.execute("INSERT INTO msg_fts(rowid, subject, people, body) VALUES(?,?,?,'')", params![id, h.subject, people])?;
                    inserted.push((id, seen, h.bulk, date));
                }
            }
            tx.commit()?;
        }
        Ok(())
    }

    /// 往回补旧邮件（账号的「历史邮件」范围设得比 60 天长时）。返回 true = 这一轮做了事，主循环应 continue。
    /// 一次只做一批（150 封），做完回主循环，用户操作和到点的完整同步都能插进来；
    /// 只取邮件头，不发提醒、不跑规则、不进 AI 队列
    async fn backfill_step(&mut self) -> Result<bool> {
        if !self.backfill {
            return Ok(false);
        }
        // 每次都从库里重新读设置：用户可能刚改过范围
        let want: Option<i64> = {
            let st = self.ctx.store.lock().unwrap();
            st.conn.query_row("SELECT history FROM accounts WHERE id=?", [self.cfg.id], |r| r.get(0)).ok()
        };
        let Some(want) = want else {
            // 账号刚被删
            self.backfill = false;
            self.backfill_q = None;
            return Ok(false);
        };
        if self.backfill_q.as_ref().is_some_and(|q| q.want != want) {
            self.backfill_q = None;
        }
        if self.backfill_q.is_none() {
            // 找下一个没补够的文件夹（同步过的才补）
            let next: Option<FolderRow> = {
                let st = self.ctx.store.lock().unwrap();
                st.conn
                    .prepare(
                        "SELECT id, path, role, uidvalidity, last_sync FROM folders WHERE account_id=?1 AND last_sync>0 AND hist<>0 AND (?2=0 OR hist<?2)
                         ORDER BY CASE role WHEN 'inbox' THEN 0 WHEN 'sent' THEN 1 ELSE 2 END, id",
                    )
                    .and_then(|mut q| {
                        let v: Vec<FolderRow> = q
                            .query_map(params![self.cfg.id, want], |r| Ok(FolderRow { id: r.get(0)?, path: r.get(1)?, role: r.get(2)?, uidvalidity: r.get(3)?, last_sync: r.get(4)? }))?
                            .filter_map(|x| x.ok())
                            .collect();
                        Ok(v)
                    })
                    .unwrap_or_default()
                    .into_iter()
                    .find(|f| !self.backfill_skip.contains(&f.id))
            };
            let Some(f) = next else {
                self.backfill = false;
                return Ok(false);
            };
            set_status(&self.ctx, self.cfg.id, |s| s.state = "syncing".into());
            let mb = match self.select(&f.path).await {
                Ok(mb) => mb,
                // 服务器明确不让打开（没权限了、成了空壳）：这次连接里不再补它，接着补别的。当成出错会每次重连都撞在它上面
                Err(e) if matches!(e.downcast_ref::<ImapErr>(), Some(ImapErr::No(_) | ImapErr::Bad(_))) => {
                    crate::applog::warn(&format!("账号 {} 补旧邮件：文件夹（{}）服务器不让打开，先跳过：{e}", self.cfg.id, f.role));
                    self.backfill_skip.insert(f.id);
                    return Ok(true);
                }
                Err(e) => return Err(e),
            };
            if mb.uid_validity.unwrap_or(0) as i64 != f.uidvalidity {
                // 服务器重建了这个文件夹：留给完整同步处理
                self.backfill = false;
                return Ok(false);
            }
            let found: HashSet<u32> = if want == 0 {
                tmo(90, self.sess().uid_search("ALL")).await?
            } else {
                let since = chrono::Utc::now() - chrono::Duration::days(want);
                let q = format!("SINCE {}", since.format("%d-%b-%Y"));
                tmo(90, self.sess().uid_search(&q)).await?
            };
            let local: HashSet<u32> = {
                let st = self.ctx.store.lock().unwrap();
                let mut q = st.conn.prepare("SELECT uid FROM messages WHERE folder_id=? AND uid>0")?;
                let v = q.query_map([f.id], |r| r.get(0))?.filter_map(|x| x.ok()).collect();
                v
            };
            // 只补比本机最新一封更早的：搜索前一刻刚到的新信留给正常同步，照常提醒、跑规则
            let top = local.iter().max().copied();
            let mut uids: Vec<u32> = found.into_iter().filter(|u| !local.contains(u) && top.is_none_or(|t| *u < t)).collect();
            uids.sort_unstable_by(|a, b| b.cmp(a));
            if !uids.is_empty() {
                let name = text::decode_mutf7(&f.path);
                let n = uids.len();
                log_line(&self.ctx, self.cfg.id, tr!("正在补「{name}」里更早的邮件，共 {n} 封", "Downloading older mail in \"{name}\": {n} emails"));
            }
            self.backfill_q = Some(Backfill { folder: f, want, uids, batches: 0 });
        }
        let Some(mut q) = self.backfill_q.take() else { return Ok(false) };
        if q.uids.is_empty() {
            // 这个文件夹补完了：记下补到的范围，下次查询就不再选它
            {
                let st = self.ctx.store.lock().unwrap();
                st.conn.execute("UPDATE folders SET hist=? WHERE id=?", params![q.want, q.folder.id])?;
                st.refresh_counts(self.cfg.id)?;
            }
            let _ = self.ctx.app.emit("mail-changed", serde_json::json!({ "accountId": self.cfg.id, "folderId": q.folder.id }));
            return Ok(true);
        }
        let n = q.uids.len().min(150);
        let batch: Vec<u32> = q.uids.drain(..n).collect();
        if self.selected != q.folder.path {
            let mb = self.select(&q.folder.path).await?;
            if mb.uid_validity.unwrap_or(0) as i64 != q.folder.uidvalidity {
                // 服务器重建了这个文件夹：清单作废，留给完整同步处理
                self.backfill = false;
                return Ok(false);
            }
        }
        // 返回值故意不用：补下来的旧邮件不发新邮件提醒（newmail_tx）、不跑邮件规则，别把它接上去
        self.fetch_heads(&q.folder, &batch).await?;
        q.batches += 1;
        if q.batches % 10 == 0 {
            {
                let st = self.ctx.store.lock().unwrap();
                st.refresh_counts(self.cfg.id)?;
            }
            let _ = self.ctx.app.emit("mail-changed", serde_json::json!({ "accountId": self.cfg.id, "folderId": q.folder.id }));
        }
        self.backfill_q = Some(q);
        Ok(true)
    }

    /// 收件箱同步后：预取最新几十封的正文（预览和 AI 要用）
    async fn after_inbox_sync(&mut self) -> Result<()> {
        let Some(inbox) = self.folder_by_role("inbox") else { return Ok(()) };
        if PREFETCH_PAUSE.lock().unwrap().get(&self.cfg.id).is_some_and(|until| *until > now()) {
            return Ok(());
        }
        // 先圈出收件箱最新的 PREFETCH 封，再在里面挑还没正文的。以前是「没正文的里面最新的 40 封」：
        // 每同步一次就往回多取 40 封，几轮下来 30 天内的正文全下载了，和「只预取最新 40 封」不符。
        // 占位（uid<0，正在移走）不算在内
        let todo: Vec<(i64, u32)> = {
            let st = self.ctx.store.lock().unwrap();
            let mut q = st.conn.prepare(
                "SELECT id, uid FROM (SELECT id, uid, has_body, size, date FROM messages WHERE folder_id=?1 AND uid>0 ORDER BY date DESC LIMIT ?3)
                 WHERE has_body=0 AND size < 8000000 AND date > ?2",
            )?;
            let v = q.query_map(params![inbox.id, now() - 30 * 86400, PREFETCH as i64], |r| Ok((r.get(0)?, r.get(1)?)))?.filter_map(|x| x.ok()).collect();
            v
        };
        for (id, uid) in todo {
            if PREFETCH_COOL.lock().unwrap().get(&id).is_some_and(|until| *until > now()) {
                continue;
            }
            self.quick_ops().await?;
            match self.fetch_body(id, &inbox.path, uid).await {
                Ok(()) => {}
                // 连接坏了：往上报，断开重连（接着用这条连接，后面的回应会错位）。
                // 这一封 6 小时内不再自动取，这个账号半小时内不再自动预取
                Err(e) if conn_broken(&e) => {
                    let mut cool = PREFETCH_COOL.lock().unwrap();
                    cool.retain(|_, until| *until > now());
                    cool.insert(id, now() + 6 * 3600);
                    drop(cool);
                    PREFETCH_PAUSE.lock().unwrap().insert(self.cfg.id, now() + 1800);
                    return Err(e);
                }
                // 只是这一封取不到（服务器上没了、解析不了）：跳过它，别连累后面的
                Err(e) => {
                    crate::applog::warn(&format!("预取正文：有一封取不到，跳过：{e}"));
                    continue;
                }
            }
            crate::notify::code_ready(&self.ctx, id);
            let _ = self.ctx.ai_tx.send(crate::ai::Job::Auto(id));
        }
        Ok(())
    }

    async fn fetch_body(&mut self, msg_id: i64, path: &str, uid: u32) -> Result<()> {
        if self.selected != path {
            self.select(path).await?;
        }
        let fetches: Vec<async_imap::types::Fetch> = tmo_all(300, self.sess().uid_fetch(uid.to_string(), "(UID BODY.PEEK[])")).await?;
        let raw = fetches.iter().find_map(|f| f.body().map(|b| b.to_vec())).ok_or_else(|| anyhow!("{}", crate::i18n::t("服务器上找不到这封邮件了", "This email is no longer on the server")))?;
        store_body(&self.ctx, msg_id, &raw)?;
        // 带 PDF / XML / OFD / 压缩包的：后台看一下里面有没有发票（发票台账）
        crate::invoice::on_body(&self.ctx, &mime::parse_full(&raw).atts);
        Ok(())
    }

    /// 不会触发同步的轻操作：取正文、改标记（同步中途也能插空做）
    async fn do_light(&mut self, op: Op) -> Result<()> {
        match op {
            Op::Body { msg_id, path, uid, reply } => {
                let r = self.fetch_body(msg_id, &path, uid).await;
                let failed_conn = r.as_ref().err().map(|e| e.downcast_ref::<async_imap::error::Error>().is_some()).unwrap_or(false);
                let _ = reply.send(r.as_ref().map(|_| ()).map_err(|e| e.to_string()));
                if failed_conn {
                    // 原样往上报（别换成一句文字）：外层要靠错误的类型判断连接还能不能用
                    return r;
                }
            }
            Op::Flags { path, uids, flag, add } => {
                if uids.is_empty() {
                    return Ok(());
                }
                match self.select(&path).await {
                    Ok(mb) if self.rebuilt_since(&path, &mb) => {
                        crate::applog::warn("要标记的文件夹已被服务器重建，旧编号不能用了，放弃这次标记");
                        return Ok(());
                    }
                    Ok(_) => {}
                    // 服务器明确拒绝打开这个文件夹（NO）：离线时标的，之后文件夹在别处被删了 / 改名了，或者只剩个不能打开的空壳。
                    // 这个标记没地方做了，丢掉（连接本身是好的）。当成出错会断线重连，重连后完整同步里又先做它（quick_ops 不限次数），
                    // 这个账号就一直收不了信。服务器只是一时拒绝的话，丢掉的这次标记下次对账会按服务器的状态改回去，不会坏别的
                    Err(e) if matches!(e.downcast_ref::<async_imap::error::Error>(), Some(async_imap::error::Error::No(_))) => {
                        crate::applog::warn(&format!("标记已读 / 星标时服务器不让打开这个文件夹，放弃这次标记：{e}"));
                        return Ok(());
                    }
                    Err(e) => return Err(e),
                }
                let q = format!("{}FLAGS.SILENT ({})", if add { "+" } else { "-" }, flag);
                for set in uid_sets(&uids) {
                    match tmo_all(90, self.sess().uid_store(&set, &q)).await {
                        Ok(v) => {
                            let _: Vec<async_imap::types::Fetch> = v;
                        }
                        // 服务器明确不让改（只读的共享文件夹等）：连接是好的，这个标记做不了就放弃。
                        // 本机显示的已读 / 星标下次对账会按服务器的改回去
                        Err(e @ (ImapErr::No(_) | ImapErr::Bad(_))) => {
                            crate::applog::warn(&format!("标记已读 / 星标被服务器拒绝（文件夹可能是只读的），放弃这次标记：{e}"));
                            return Ok(());
                        }
                        Err(e) => return Err(e.into()),
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// 文件夹操作在服务器上办成之后刷新本机的文件夹清单。刷新失败不算操作没办成（不然界面说「失败」，服务器上其实已经改了）：
    /// 记一笔，下一次同步会再对
    async fn refresh_folders_after(&mut self, what: &str) {
        if let Err(e) = self.sync_folder_list().await {
            self.broken |= conn_broken(&e);
            log_line(&self.ctx, self.cfg.id, tr!("{what}已经办成，刷新文件夹清单没成功，稍后会再同步：{e}", "{what} went through, but refreshing the folder list failed; it will sync again later: {e}"));
        }
    }

    async fn hierarchy_delimiter(&mut self) -> Result<String> {
        let names: Vec<async_imap::types::Name> = tmo_all(60, self.sess().list(Some(""), Some("%"))).await?;
        Ok(names.iter().find_map(|n| n.delimiter()).unwrap_or("/").to_string())
    }

    fn folder_leaf(path: &str, delimiter: &str) -> String {
        let decoded = text::decode_mutf7(path);
        decoded.rsplit(delimiter).next().unwrap_or(&decoded).to_string()
    }

    fn checked_folder_name(name: &str, delimiter: &str) -> Result<String> {
        let name = name.trim();
        if name.is_empty() {
            return Err(anyhow!("{}", crate::i18n::t("文件夹名称不能为空", "Folder name can't be empty")));
        }
        if name.chars().any(|c| c.is_control()) || name.contains(delimiter) {
            return Err(anyhow!(tr!("文件夹名称不能包含「{delimiter}」", "Folder names can't contain \"{delimiter}\"")));
        }
        // % 和 * 是服务器列文件夹时的通配符，放进名字里有的服务器会列不出来
        if name.contains('%') || name.contains('*') {
            return Err(anyhow!("{}", crate::i18n::t("文件夹名称不能包含 % 和 *", "Folder names can't contain % or *")));
        }
        if name.chars().count() > 60 {
            return Err(anyhow!("{}", crate::i18n::t("文件夹名称太长了（最多 60 个字）", "That folder name is too long (60 characters at most)")));
        }
        // 「已发送」「草稿」「归档」这类名字，同步文件夹清单时会被认成系统文件夹：可能顶掉真的那个，之后发出的信、删掉的信都进它，而且在这里再也改不了名、删不掉
        if !role_of_leaf(name).is_empty() || name.eq_ignore_ascii_case("inbox") {
            return Err(anyhow!(tr!("「{name}」是系统文件夹用的名字，换一个", "\"{name}\" is a name used by system folders. Pick another one.")));
        }
        Ok(name.to_string())
    }

    /// 这个路径上已经有文件夹就报错（不分大小写：多数服务器不让只差大小写的两个并存）
    fn no_such_folder(&self, path: &str, name: &str) -> Result<()> {
        let n: i64 = self.ctx.store.lock().unwrap().conn.query_row(
            "SELECT COUNT(*) FROM folders WHERE account_id=? AND lower(path)=lower(?)",
            params![self.cfg.id, path],
            |r| r.get(0),
        )?;
        if n > 0 {
            return Err(anyhow!(tr!("已经有一个叫「{name}」的文件夹了", "There's already a folder named \"{name}\"")));
        }
        Ok(())
    }

    async fn create_folder(&mut self, parent: Option<String>, name: String) -> Result<()> {
        let delimiter = self.hierarchy_delimiter().await?;
        let name = Self::checked_folder_name(&name, &delimiter)?;
        let encoded = text::encode_mutf7(&name);
        let path = parent.map(|p| format!("{p}{delimiter}{encoded}")).unwrap_or(encoded);
        self.no_such_folder(&path, &name)?;
        tmo(60, self.sess().create(&path)).await.map_err(|e| {
            let m = tr!("创建文件夹「{name}」失败：{e}", "Couldn't create folder \"{name}\": {e}");
            anyhow::Error::from(e).context(m)
        })?;
        self.refresh_folders_after(crate::i18n::t("新建文件夹", "Creating the folder")).await;
        Ok(())
    }

    async fn rename_folder(&mut self, path: String, name: String) -> Result<()> {
        let delimiter = self.hierarchy_delimiter().await?;
        let name = Self::checked_folder_name(&name, &delimiter)?;
        let encoded = text::encode_mutf7(&name);
        let parent = path.rsplit_once(&delimiter).map(|(p, _)| p);
        let new_path = parent.map(|p| format!("{p}{delimiter}{encoded}")).unwrap_or(encoded);
        if new_path == path {
            return Ok(());
        }
        if new_path.to_lowercase() != path.to_lowercase() {
            self.no_such_folder(&new_path, &name)?;
        }
        let old_prefix = format!("{path}{delimiter}");
        if self.selected == path || self.selected.starts_with(&old_prefix) {
            if let Err(e) = self.select("INBOX").await {
                if conn_broken(&e) {
                    return Err(e);
                }
            }
        }
        tmo(60, self.sess().rename(&path, &new_path)).await.map_err(|e| {
            let m = tr!("重命名文件夹失败：{e}", "Couldn't rename folder: {e}");
            anyhow::Error::from(e).context(m)
        })?;
        let new_prefix = format!("{new_path}{delimiter}");
        {
            let st = self.ctx.store.lock().unwrap();
            let rows: Vec<(i64, String)> = {
                let mut q = st.conn.prepare("SELECT id, path FROM folders WHERE account_id=?")?;
                let v = q.query_map([self.cfg.id], |r| Ok((r.get(0)?, r.get(1)?)))?.filter_map(|x| x.ok()).collect();
                v
            };
            let tx = st.conn.unchecked_transaction()?;
            for (id, old) in rows {
                let next = if old == path {
                    Some(new_path.clone())
                } else {
                    old.strip_prefix(&old_prefix).map(|suffix| format!("{new_prefix}{suffix}"))
                };
                if let Some(next) = next {
                    let leaf = Self::folder_leaf(&next, &delimiter);
                    tx.execute("UPDATE folders SET path=?, name=? WHERE id=?", params![next, leaf, id])?;
                }
            }
            // 邮件规则里「移动到」记的是路径：跟着改，不然规则会指向一个不存在的文件夹
            let rules: Vec<(i64, String)> = {
                let mut q = tx.prepare("SELECT id, actions_json FROM rules WHERE account_id=?")?;
                let v = q.query_map([self.cfg.id], |r| Ok((r.get(0)?, r.get(1)?)))?.filter_map(|x| x.ok()).collect();
                v
            };
            for (rid, json) in rules {
                let Ok(mut acts) = serde_json::from_str::<Vec<crate::rules::Action>>(&json) else { continue };
                let mut changed = false;
                for a in acts.iter_mut().filter(|a| a.kind == "move") {
                    let next = if a.folder == path { Some(new_path.clone()) } else { a.folder.strip_prefix(&old_prefix).map(|suffix| format!("{new_prefix}{suffix}")) };
                    if let Some(next) = next {
                        a.folder = next;
                        changed = true;
                    }
                }
                if changed {
                    tx.execute("UPDATE rules SET actions_json=? WHERE id=?", params![serde_json::to_string(&acts)?, rid])?;
                }
            }
            tx.commit()?;
        }
        self.selected.clear();
        self.refresh_folders_after(crate::i18n::t("重命名文件夹", "Renaming the folder")).await;
        Ok(())
    }

    async fn delete_folder(&mut self, path: String) -> Result<()> {
        let delimiter = self.hierarchy_delimiter().await?;
        let prefix = format!("{path}{delimiter}");
        // 带着子文件夹删，各家服务器做法不一样（有的拒绝，有的只删这一层留下子文件夹）：让用户先删里面的
        let kids: i64 = self.ctx.store.lock().unwrap().conn.query_row(
            "SELECT COUNT(*) FROM folders WHERE account_id=?1 AND substr(path, 1, length(?2))=?2",
            params![self.cfg.id, prefix],
            |r| r.get(0),
        )?;
        if kids > 0 {
            return Err(anyhow!("{}", crate::i18n::t("这个文件夹里还有子文件夹，先删掉里面的子文件夹", "This folder has subfolders. Delete them first.")));
        }
        if self.selected == path || self.selected.starts_with(&prefix) {
            if let Err(e) = self.select("INBOX").await {
                if conn_broken(&e) {
                    return Err(e);
                }
            }
        }
        tmo(60, self.sess().delete(&path)).await.map_err(|e| {
            let m = tr!("删除文件夹失败：{e}", "Couldn't delete folder: {e}");
            anyhow::Error::from(e).context(m)
        })?;
        self.selected.clear();
        self.refresh_folders_after(crate::i18n::t("删除文件夹", "Deleting the folder")).await;
        Ok(())
    }

    async fn do_op(&mut self, op: Op) -> Result<()> {
        match op {
            op @ (Op::Body { .. } | Op::Flags { .. }) => self.do_light(op).await?,
            Op::Move { from, uids, to, ids } => {
                if uids.is_empty() {
                    return Ok(());
                }
                let mut exists = {
                    let names: Vec<async_imap::types::Name> = tmo_all(60, self.sess().list(Some(""), Some(&to))).await?;
                    !names.is_empty()
                };
                if !exists {
                    // 有的服务器（实测 Stalwart）按名字单查中文文件夹查不到，其实是有的：再对一遍完整清单，
                    // 不然会去建一个已经存在的文件夹，服务器的报错又带中文、解析不了，被当成断线反复重连
                    let all: Vec<async_imap::types::Name> = tmo_all(60, self.sess().list(Some(""), Some("*"))).await?;
                    exists = all.iter().any(|n| n.name() == to);
                }
                let mut to = to;
                if !exists {
                    // 目标在服务器上没有。先别急着建：可能是系统文件夹改名了（Gmail 换界面语言后「已删除」「垃圾邮件」这些的名字都会变），
                    // 照旧名字建一个，Gmail 里就凭空多出一个标签，信也没进真正的「已删除」。
                    // 重新对一遍清单，同一个用途（已删除 / 归档 / 垃圾邮件…）现在叫别的名字的话，改投到那儿
                    let role: String = {
                        let st = self.ctx.store.lock().unwrap();
                        st.conn.query_row("SELECT role FROM folders WHERE account_id=? AND path=?", params![self.cfg.id, to], |r| r.get(0)).unwrap_or_default()
                    };
                    if !role.is_empty() {
                        self.sync_folder_list().await?;
                        let now_at: Option<(i64, String)> = {
                            let st = self.ctx.store.lock().unwrap();
                            st.conn.query_row("SELECT id, path FROM folders WHERE account_id=? AND role=? AND path<>? ORDER BY id DESC LIMIT 1", params![self.cfg.id, role, to], |r| Ok((r.get(0)?, r.get(1)?))).ok()
                        };
                        if let Some((new_id, new_path)) = now_at {
                            let all: Vec<async_imap::types::Name> = tmo_all(60, self.sess().list(Some(""), Some("*"))).await?;
                            if all.iter().any(|n| n.name() == new_path) {
                                crate::applog::info(&format!("账号 {} 的「{role}」文件夹在服务器上换了名字，这次移动改投到新的那个", self.cfg.id));
                                {
                                    let st = self.ctx.store.lock().unwrap();
                                    for id in &ids {
                                        st.conn.execute("UPDATE messages SET folder_id=? WHERE id=? AND uid<0", params![new_id, id])?;
                                    }
                                    st.refresh_counts(self.cfg.id)?;
                                }
                                // 占位挪走了，旧名字那一行本机文件夹可以清掉了（再对一遍清单就会删）：不然下次删信还会先找到它
                                self.sync_folder_list().await?;
                                to = new_path;
                                exists = true;
                            }
                        }
                    }
                }
                if !exists {
                    // 没有归档文件夹的邮箱（如 Stalwart 默认）：先建再移
                    tmo(60, self.sess().create(&to)).await.map_err(|e| {
                        let m = tr!("创建文件夹「{to}」失败：{e}", "Couldn't create folder \"{to}\": {e}");
                        anyhow::Error::from(e).context(m)
                    })?;
                    self.sync_folder_list().await?;
                }
                let sets = uid_sets(&uids);
                let key = |set: &str| format!("{from}\n{to}\n{set}");
                // 上一次复制命令发出去了、回应没等到的批次：先去目标文件夹一封封核对在不在。
                // 都在 = 复制过了，只补删原件；确实不在 = 没复制，照常复制；核对不了 = 不敢再自动复制（会一封变几封），这次移动作废。
                // 「不确定」的记号核对完才抹掉：核对到一半断线，下次还要再核
                if !self.caps.contains("MOVE") {
                    let id_of: HashMap<u32, i64> = uids.iter().copied().zip(ids.iter().copied()).collect();
                    for set in &sets {
                        let k = key(set);
                        if !self.copy_unsure.contains(&k) {
                            continue;
                        }
                        let set_ids: Vec<i64> = set_uids(set, &uids).iter().filter_map(|u| id_of.get(u).copied()).collect();
                        match self.already_copied(&to, &set_ids).await? {
                            Some(true) => {
                                self.copied.insert(k.clone());
                            }
                            Some(false) => {}
                            None => {
                                log_line(&self.ctx, self.cfg.id, crate::i18n::t("有一次移动没等到服务器的回应，也核对不了结果：邮件已放回原文件夹，目标文件夹里可能已经有一份，请看一下", "A move got no reply from the server and its result couldn't be verified. The emails are back in their original folder; the target folder may already hold a copy. Please check.").into());
                                self.forget_copies(&Op::Move { from: from.clone(), uids: vec![], to: to.clone(), ids: vec![] });
                                rollback_move(&self.ctx, self.cfg.id, &ids);
                                return Ok(());
                            }
                        }
                        self.copy_unsure.remove(&k);
                    }
                }
                let mb = self.select(&from).await?;
                if self.rebuilt_since(&from, &mb) {
                    // 原文件夹被服务器重建了：这些编号现在可能是别的信，不能照着移。占位删掉，信在哪儿由同步按服务器的来
                    crate::applog::warn("要移走邮件的文件夹已被服务器重建，旧编号不能用了，这次移动作废");
                    self.forget_copies(&Op::Move { from: from.clone(), uids: vec![], to: to.clone(), ids: vec![] });
                    let left = self.placeholders_left(&ids);
                    if !left.is_empty() {
                        let st = self.ctx.store.lock().unwrap();
                        st.delete_messages(&left)?;
                        st.refresh_counts(self.cfg.id)?;
                    }
                    return Ok(());
                }
                // 分批发：一次几千个 UID 拼成的命令有的服务器会拒收。重试时已经移走的 UID 在原文件夹里不存在，服务器按空操作处理
                for set in sets {
                    if self.caps.contains("MOVE") {
                        tmo(180, self.sess().uid_mv(&set, &to)).await?;
                    } else {
                        // 复制 → 标删除 → 清除，三步。复制成了、后两步没成（超时、断线）时整个操作会重来：
                        // 记着这一批已经复制过，重来时不再复制，否则目标文件夹里一封变两三封
                        let k = key(&set);
                        if !self.copied.contains(&k) {
                            match tmo(180, self.sess().uid_copy(&set, &to)).await {
                                Ok(_) => {
                                    self.copied.insert(k.clone());
                                }
                                Err(e) => {
                                    // 服务器明说没复制（NO / BAD）就是没复制；别的错（超时、断线）是「不知道」
                                    if !matches!(e, ImapErr::No(_) | ImapErr::Bad(_)) {
                                        self.copy_unsure.insert(k);
                                    }
                                    return Err(e.into());
                                }
                            }
                        }
                        let _: Vec<_> = tmo_all(90, self.sess().uid_store(&set, "+FLAGS.SILENT (\\Deleted)")).await?;
                        self.expunge(&set, &uids).await?;
                        self.copied.remove(&k);
                    }
                }
                // 同步目标文件夹，按 Message-ID 对上占位；对不上的（没有 Message-ID）删掉占位，用服务器上的新副本
                if let Some(fid) = self.folder_id_by_path(&to) {
                    if let Some(f) = self.folder_by_id(fid) {
                        self.skip_rules = true;
                        let r = self.sync_folder(&f, false).await;
                        self.skip_rules = false;
                        r?;
                    }
                }
                // 还没对上的占位：目标文件夹本机是空的时，上面的同步只拉最近 60 天，移进去的是更早的信就拉不到。
                // 这时去服务器上把编号最大的那几封的邮件头取回来对一遍，对上了正文、AI 批注、待办都留着
                if !self.placeholders_left(&ids).is_empty() {
                    if let Some(f) = self.folder_id_by_path(&to).and_then(|fid| self.folder_by_id(fid)) {
                        // 按这次移动的总数取：一起移的近期邮件已经被同步拉到了，它们的编号可能比旧信的还大
                        self.adopt_moved(&f, uids.len()).await?;
                    }
                }
                let left = self.placeholders_left(&ids);
                // 还对不上的（没有 Message-ID 的）：新副本已经被上面的同步当新邮件拉下来了，占位删掉即可
                if !left.is_empty() {
                    let st = self.ctx.store.lock().unwrap();
                    st.delete_messages(&left)?;
                    st.refresh_counts(self.cfg.id)?;
                }
            }
            Op::Delete { path, uids } => {
                if uids.is_empty() {
                    return Ok(());
                }
                let mb = self.select(&path).await?;
                if self.rebuilt_since(&path, &mb) {
                    crate::applog::warn("要彻底删除邮件的文件夹已被服务器重建，旧编号不能用了，这次删除作废（宁可不删，不能删错）");
                    return Ok(());
                }
                for set in uid_sets(&uids) {
                    let _: Vec<_> = tmo_all(90, self.sess().uid_store(&set, "+FLAGS.SILENT (\\Deleted)")).await?;
                    self.expunge(&set, &uids).await?;
                }
            }
            Op::FolderCreate { parent, name, reply } => {
                // 界面那头等超时、已经告诉用户「没办成」了：就真的不办，免得过几分钟文件夹自己没了
                if reply.is_closed() {
                    return Ok(());
                }
                let r = self.create_folder(parent, name).await;
                // 界面照常收到「没办成」；连接要是坏了，记下来由 run_ops 断开重连，别接着用
                self.broken |= r.as_ref().err().is_some_and(conn_broken);
                let _ = reply.send(r.map_err(|e| e.to_string()));
            }
            Op::FolderRename { path, name, reply } => {
                // 界面那头等超时、已经告诉用户「没办成」了：就真的不办，免得过几分钟文件夹自己没了
                if reply.is_closed() {
                    return Ok(());
                }
                let r = self.rename_folder(path, name).await;
                self.broken |= r.as_ref().err().is_some_and(conn_broken);
                let _ = reply.send(r.map_err(|e| e.to_string()));
            }
            Op::FolderDelete { path, reply } => {
                // 界面那头等超时、已经告诉用户「没办成」了：就真的不办，免得过几分钟文件夹自己没了
                if reply.is_closed() {
                    return Ok(());
                }
                let r = self.delete_folder(path).await;
                self.broken |= r.as_ref().err().is_some_and(conn_broken);
                let _ = reply.send(r.map_err(|e| e.to_string()));
            }
            Op::Empty { path, upto, uv, at } => {
                if upto == 0 && now() - at > 60 {
                    log_line(&self.ctx, self.cfg.id, crate::i18n::t("离线时点的「清空」没有执行（这期间可能进了新信），需要的话请再点一次", "An \"Empty\" requested while offline was not carried out (new mail may have arrived since). Click it again if you still want it.").into());
                    return Ok(());
                }
                let mb = self.select(&path).await?;
                if uv != 0 && mb.uid_validity.is_some_and(|v| v as i64 != uv) {
                    crate::applog::warn("要清空的文件夹已被服务器重建，这次清空作废（里面现在的信用户没确认过）");
                    return Ok(());
                }
                if mb.exists > 0 && upto > 0 {
                    // 只清到点清空那一刻为止：这个操作可能排了很久才轮到（离线），也可能是超时后的重试，
                    // 这期间新进来的信（垃圾邮件里可能有被误判的正常信）用户没见过，不能跟着永久删除
                    let set = format!("1:{upto}");
                    let ours: Vec<u32> = tmo(90, self.sess().uid_search(format!("UID {set}"))).await?.into_iter().filter(|u| *u <= upto).collect();
                    for s in uid_sets(&ours) {
                        let _: Vec<_> = tmo_all(90, self.sess().uid_store(&s, "+FLAGS.SILENT (\\Deleted)")).await?;
                        self.expunge(&s, &ours).await?;
                    }
                } else if mb.exists > 0 {
                    let _: Vec<_> = tmo_all(90, self.sess().uid_store("1:*", "+FLAGS.SILENT (\\Deleted)")).await?;
                    // 整个文件夹都要清，普通 EXPUNGE 也不会误伤
                    let _: Vec<_> = tmo_all(180, self.sess().expunge()).await?;
                }
                // 点清空之后才挪进来的（删除的占位后来对上了 UID）服务器上也清掉了，本地一起删；撤销窗口里的不动
                if let Some(fid) = self.folder_id_by_path(&path) {
                    let st = self.ctx.store.lock().unwrap();
                    // 有范围时只删范围以内的：范围之后的信服务器上没清
                    let mut q = st.conn.prepare("SELECT id FROM messages WHERE folder_id=?1 AND uid>0 AND moving=0 AND (?2=0 OR uid<=?2)")?;
                    let ids: Vec<i64> = q.query_map(params![fid, upto], |r| r.get(0))?.filter_map(|x| x.ok()).collect();
                    drop(q);
                    if !ids.is_empty() {
                        st.delete_messages(&ids)?;
                        st.refresh_counts(self.cfg.id)?;
                        drop(st);
                        crate::commands::notify_changed(&self.ctx);
                    }
                }
            }
            Op::Append { role, raw, retry } => {
                if let Some(f) = self.folder_by_role(role) {
                    let flags = if role == "drafts" { "(\\Seen \\Draft)" } else { "(\\Seen)" };
                    // 重试：上一次可能已经存上了、只是回应没等到。按 Message-ID 查一下，在就不再存第二份
                    let mut there = false;
                    if retry {
                        self.select(&f.path).await?;
                        there = self.has_msgid(&mime::parse_head(&raw).msgid).await?;
                    }
                    if !there {
                        tmo(300, self.sess().append(&f.path, Some(flags), None, &raw)).await?;
                    }
                    // 已经存上了：后面的同步出错不能算这个操作失败，否则重连后会再存一份。连接真断了的话下一个操作会发现
                    if let Err(e) = self.sync_folder(&f, false).await {
                        self.broken |= conn_broken(&e);
                        crate::applog::warn(&format!("已存到「{role}」，随后的同步没成功，稍后会再同步：{e}"));
                    }
                }
            }
            Op::AppendPath { path, raw, seen, reply } => {
                if reply.is_closed() {
                    return Ok(());
                }
                let flags = if seen { Some("(\\Seen)") } else { None };
                match tmo(300, self.sess().append(&path, flags, None, &raw)).await {
                    Ok(()) => {
                        let _ = reply.send(Ok(()));
                    }
                    Err(e @ (async_imap::error::Error::No(_) | async_imap::error::Error::Bad(_))) => {
                        let _ = reply.send(Err(e.to_string()));
                    }
                    Err(e) => {
                        let _ = reply.send(Err(e.to_string()));
                        return Err(e.into());
                    }
                }
            }
            Op::Search { folder_id, query, reply } => {
                if reply.is_closed() {
                    return Ok(());
                }
                match self.search_remote(folder_id, &query).await {
                    Ok(v) => {
                        let _ = reply.send(Ok(v));
                    }
                    Err(RemoteErr::Proto(msg)) => {
                        let _ = reply.send(Err(msg));
                    }
                    Err(RemoteErr::Conn(e)) => {
                        let _ = reply.send(Err(e.to_string()));
                        return Err(e);
                    }
                }
            }
            Op::SyncFolder { folder_id } => {
                if let Some(f) = self.folder_by_id(folder_id) {
                    let notify_inbox = f.role == "inbox";
                    self.sync_folder(&f, notify_inbox).await?;
                }
            }
            Op::SyncFolderQuiet { folder_id } => {
                if let Some(f) = self.folder_by_id(folder_id) {
                    self.skip_rules = true;
                    let r = self.sync_folder(&f, false).await;
                    self.skip_rules = false;
                    r?;
                }
            }
            Op::SyncAll => {
                self.sync_folder_list().await?;
                self.full_sync().await?;
            }
            Op::History => self.backfill = true,
            Op::Reconnect => self.reconnect = true,
        }
        Ok(())
    }

    /// 彻底清除打了删除标记的信。服务器没有 UIDPLUS 时只能用普通 EXPUNGE，它会把整个文件夹里所有带删除标记的都清掉，
    /// 包括用户在别的客户端标了、还没清的：先把那些的标记暂时去掉，清完再标回去
    async fn expunge(&mut self, set: &str, ours: &[u32]) -> Result<()> {
        if self.caps.contains("UIDPLUS") {
            let _: Vec<_> = tmo_all(180, self.sess().uid_expunge(set)).await?;
            return Ok(());
        }
        let marked: HashSet<u32> = tmo(90, self.sess().uid_search("DELETED")).await?;
        let ours: HashSet<u32> = ours.iter().copied().collect();
        let mut others: Vec<u32> = marked.difference(&ours).copied().collect();
        others.sort_unstable();
        for set in uid_sets(&others) {
            let _: Vec<_> = tmo_all(90, self.sess().uid_store(&set, "-FLAGS.SILENT (\\Deleted)")).await?;
        }
        let r: Result<()> = tmo_all(180, self.sess().expunge()).await.map(|_: Vec<_>| ()).map_err(Into::into);
        // 清除时连接坏了（超时、断线）：这条连接上不能再发命令，直接往上报。别处那些删除标记这次没还回去——
        // 它们只是「没被标成待删」，信都在，不会丢
        if r.as_ref().err().is_some_and(conn_broken) {
            return r;
        }
        // 不管清没清成，都把别处的删除标记还回去
        for set in uid_sets(&others) {
            let _: Vec<_> = tmo_all(90, self.sess().uid_store(&set, "+FLAGS.SILENT (\\Deleted)")).await?;
        }
        r?;
        Ok(())
    }

    /// 这批本机邮件里还是占位（uid<0，没对上服务器编号）的
    fn placeholders_left(&self, ids: &[i64]) -> Vec<i64> {
        let st = self.ctx.store.lock().unwrap();
        ids.iter().copied().filter(|id| st.conn.query_row("SELECT uid<0 FROM messages WHERE id=?", [id], |r| r.get::<_, bool>(0)).unwrap_or(false)).collect()
    }

    /// 这次往 f 移了 n 封，有的没被同步拉到：刚移进来的副本编号一定是这个文件夹里最大的那 n 个，取其中本机还没有的，
    /// 拉邮件头（`fetch_heads` 按 Message-ID 把占位对上）。返回值不用：移进来的信不提醒、不跑规则
    async fn adopt_moved(&mut self, f: &FolderRow, n: usize) -> Result<()> {
        if self.selected != f.path {
            self.select(&f.path).await?;
        }
        let mut all: Vec<u32> = tmo(90, self.sess().uid_search("ALL")).await?.into_iter().collect();
        all.sort_unstable_by(|a, b| b.cmp(a));
        // 多取 10 封：移完到现在这一会儿要是正好又进来了新信，只取 n 封会取到新信、把移进来的那封挤掉
        all.truncate(n + 10);
        let local: HashSet<u32> = {
            let st = self.ctx.store.lock().unwrap();
            let mut q = st.conn.prepare("SELECT uid FROM messages WHERE folder_id=? AND uid>0")?;
            let v = q.query_map([f.id], |r| r.get(0))?.filter_map(|x| x.ok()).collect();
            v
        };
        let want: Vec<u32> = all.into_iter().filter(|u| !local.contains(u)).collect();
        if want.is_empty() {
            return Ok(());
        }
        self.fetch_heads(f, &want).await?;
        self.ctx.store.lock().unwrap().refresh_counts(self.cfg.id)?;
        let _ = self.ctx.app.emit("mail-changed", serde_json::json!({ "accountId": self.cfg.id, "folderId": f.id }));
        Ok(())
    }

    fn folder_id_by_path(&self, path: &str) -> Option<i64> {
        let st = self.ctx.store.lock().unwrap();
        st.conn.query_row("SELECT id FROM folders WHERE account_id=? AND path=?", params![self.cfg.id, path], |r| r.get(0)).ok()
    }

    /// 远程 UID SEARCH：返回 (这次新拉回的邮件头数, 命中的本地消息 id 列表，最多 80 个)
    async fn search_remote(&mut self, folder_id: Option<i64>, query: &str) -> std::result::Result<(usize, Vec<i64>), RemoteErr> {
        let toks = build_search_tokens(query);
        if toks.is_empty() {
            return Ok((0, vec![]));
        }
        let Some(f) = folder_id.and_then(|fid| self.folder_by_id(fid)).or_else(|| self.folder_by_role("inbox")) else {
            return Ok((0, vec![]));
        };
        if self.select(&f.path).await.map_err(RemoteErr::Conn)?.exists == 0 {
            return Ok((0, vec![]));
        }
        let ascii = toks.iter().all(|t| t.is_ascii());
        let expr = toks.iter().map(|t| format!("TEXT \"{t}\"")).collect::<Vec<_>>().join(" ");
        let found: HashSet<u32> = if ascii {
            match tmo(90, self.sess().uid_search(&expr)).await {
                Ok(s) => s,
                Err(e @ (async_imap::error::Error::No(_) | async_imap::error::Error::Bad(_))) => return Err(RemoteErr::Proto(e.to_string())),
                Err(e) => return Err(RemoteErr::Conn(e.into())),
            }
        } else {
            let utf8 = format!("CHARSET UTF-8 {expr}");
            match tmo(90, self.sess().uid_search(&utf8)).await {
                Ok(s) => s,
                Err(async_imap::error::Error::No(_)) | Err(async_imap::error::Error::Bad(_)) => {
                    match tmo(90, self.sess().uid_search(&expr)).await {
                        Ok(s) => s,
                        Err(async_imap::error::Error::No(_)) | Err(async_imap::error::Error::Bad(_)) => {
                            return Err(RemoteErr::Proto(tr!(
                                "该邮箱服务器不支持中文远程搜索，可尝试英文/数字关键词，或在账号设置里扩大「历史邮件」范围",
                                "This mail server doesn't support non-ASCII remote search. Try ASCII keywords or increase Mail history in account settings."
                            )));
                        }
                        Err(e) => return Err(RemoteErr::Conn(e.into())),
                    }
                }
                Err(e) => return Err(RemoteErr::Conn(e.into())),
            }
        };
        if found.is_empty() {
            return Ok((0, vec![]));
        }
        let mut uids: Vec<u32> = found.into_iter().collect();
        uids.sort_unstable_by(|a, b| b.cmp(a));
        uids.truncate(80);
        // 正常收信是从「本机最新一封的编号」往后找新信的。搜索要是把一封更新的信直接放进库，夹在中间还没收的那些就永远不会再收了
        // （还没同步过的文件夹同理：放进去一封，它就不再按「第一次同步」拉最近 60 天）。
        // 所以搜到本机进度之后的信、或者这个文件夹还没同步过：先照常同步一遍（该提醒提醒、该跑规则跑规则），搜索只补进度以内缺的
        let behind = {
            let st = self.ctx.store.lock().unwrap();
            let max: i64 = st.conn.query_row("SELECT IFNULL(MAX(uid),0) FROM messages WHERE folder_id=? AND uid>0", [f.id], |r| r.get(0)).unwrap_or(0);
            f.last_sync == 0 || uids.iter().any(|u| *u as i64 > max)
        };
        if behind {
            let inbox = f.role == "inbox";
            self.sync_folder(&f, inbox).await.map_err(RemoteErr::Conn)?;
            // 正文预取（最多 40 封）不在这里做：界面只等搜索 30 秒。记一笔，排队的操作做完后补
            self.prefetch_due |= inbox;
            if self.selected != f.path {
                self.select(&f.path).await.map_err(RemoteErr::Conn)?;
            }
        }
        let local: HashMap<u32, i64> = {
            let st = self.ctx.store.lock().unwrap();
            let mut q = st.conn.prepare("SELECT uid, id FROM messages WHERE folder_id=? AND uid>0").map_err(|e| RemoteErr::Conn(e.into()))?;
            let m = q.query_map([f.id], |r| Ok((r.get(0)?, r.get(1)?))).map_err(|e| RemoteErr::Conn(e.into()))?.filter_map(|x| x.ok()).collect();
            m
        };
        // 同步之后才到的（比本机最新一封还新）留给下一次正常收信；本机一封都没有的文件夹（最近 60 天没信）不受这个限制
        let top = local.keys().max().copied();
        let mut ids: Vec<i64> = vec![];
        let mut missing: Vec<u32> = vec![];
        for u in uids {
            if let Some(&id) = local.get(&u) {
                ids.push(id);
            } else if missing.len() < 40 && top.is_none_or(|t| u < t) {
                missing.push(u);
            }
        }
        let mut fetched = 0usize;
        if !missing.is_empty() {
            let inserted = self.fetch_heads(&f, &missing).await.map_err(RemoteErr::Conn)?;
            fetched = inserted.len();
            ids.extend(inserted.into_iter().map(|x| x.0));
            self.ctx.store.lock().unwrap().refresh_counts(self.cfg.id).map_err(RemoteErr::Conn)?;
            let _ = self.ctx.app.emit("mail-changed", serde_json::json!({ "accountId": self.cfg.id, "folderId": f.id }));
        }
        Ok((fetched, ids))
    }
}

enum RemoteErr {
    /// 服务器明确拒绝（NO/BAD）：不断开当前连接
    Proto(String),
    /// 传输/解析/本地错误：需要断开重连
    Conn(anyhow::Error),
}

/// 清理 IMAP SEARCH 关键词：去掉换行、控制字符、引号和反斜杠，防命令注入，最多取 6 个词，单词上限 64 字符
pub(crate) fn build_search_tokens(query: &str) -> Vec<String> {
    query
        .chars()
        .map(|c| if c.is_control() || matches!(c, '"' | '\\') { ' ' } else { c })
        .collect::<String>()
        .split_whitespace()
        .take(6)
        .map(|s| s.chars().take(64).collect())
        .collect()
}

enum Wake {
    NewMail,
    Timeout,
    Op,
    Stop,
}

/// 保存正文：原始邮件写 .eml 文件，文本进数据库和全文索引
/// UID 列表转成 IMAP 的集合写法：排序去重，连续的并成 a:b，每批最多 400 段（命令长度有限）
fn uid_sets(uids: &[u32]) -> Vec<String> {
    let mut v = uids.to_vec();
    v.sort_unstable();
    v.dedup();
    let mut ranges: Vec<(u32, u32)> = Vec::new();
    for u in v {
        match ranges.last_mut() {
            Some((_, b)) if *b + 1 == u => *b = u,
            _ => ranges.push((u, u)),
        }
    }
    ranges
        .chunks(400)
        .map(|c| c.iter().map(|(a, b)| if a == b { a.to_string() } else { format!("{a}:{b}") }).collect::<Vec<_>>().join(","))
        .collect()
}

/// Message-ID 去掉尖括号和空白，比对用
fn norm_msgid(s: &str) -> String {
    s.trim().trim_start_matches('<').trim_end_matches('>').trim().to_string()
}

/// `uid_sets` 出来的一段集合写法（"3:5,9"）里到底是 uids 中的哪几个
fn set_uids(set: &str, uids: &[u32]) -> Vec<u32> {
    let ranges: Vec<(u32, u32)> = set
        .split(',')
        .filter_map(|p| {
            let (a, b) = p.split_once(':').unwrap_or((p, p));
            Some((a.trim().parse().ok()?, b.trim().parse().ok()?))
        })
        .collect();
    uids.iter().copied().filter(|u| ranges.iter().any(|(a, b)| a <= u && u <= b)).collect()
}

/// 对账时决定哪些本机邮件真的可以删（issue #26：服务器回的标记清单不全时，本机邮件曾被整批误删、且补不回来）。
/// `missing` 是标记清单里没有的（本机邮件 id, uid），`still` 是随后按编号搜索时服务器说还在的 uid。
/// 两次回答有任何一封对不上就返回 None：这一轮一封都不删，下一轮再对；全对得上才返回要删的 id
fn confirmed_gone(missing: &[(i64, u32)], still: &HashSet<u32>) -> Option<Vec<i64>> {
    if missing.iter().any(|(_, uid)| still.contains(uid)) {
        return None;
    }
    Some(missing.iter().map(|(id, _)| *id).collect())
}

pub fn store_body(ctx: &Ctx, msg_id: i64, raw: &[u8]) -> Result<()> {
    let full = mime::parse_full(raw);
    let st: std::sync::MutexGuard<'_, Store> = ctx.store.lock().unwrap();
    std::fs::write(st.eml_path(msg_id), raw)?;
    let visible: Vec<&mime::AttInfo> = full.atts.iter().filter(|a| !a.inline).collect();
    let snip = text::snippet(&text::strip_quotes(&full.text), 160);
    st.conn.execute(
        "UPDATE messages SET has_body=1, body_text=?, body_html=?, att_json=?, snippet=?, has_att=? WHERE id=?",
        params![full.text, full.html, serde_json::to_string(&full.atts)?, snip, !visible.is_empty(), msg_id],
    )?;
    let (subject, people): (String, String) = st.conn.query_row(
        "SELECT subject, from_name || ' ' || from_addr || ' ' || to_json FROM messages WHERE id=?",
        [msg_id],
        |r| Ok((r.get(0)?, r.get(1)?)),
    )?;
    let body: String = full.text.chars().take(20000).collect();
    st.fts_put(msg_id, &subject, &people, &body)?;
    Ok(())
}

#[cfg(test)]
mod set_tests {
    #[test]
    fn a_set_maps_back_to_its_own_uids() {
        let uids = [9, 3, 4, 5, 20, 21, 40];
        let sets = super::uid_sets(&uids);
        assert_eq!(sets, vec!["3:5,9,20:21,40".to_string()]);
        let mut back = super::set_uids(&sets[0], &uids);
        back.sort_unstable();
        assert_eq!(back, vec![3, 4, 5, 9, 20, 21, 40]);
        assert_eq!(super::set_uids("3:4,20", &uids), vec![3, 4, 20]);
        assert_eq!(super::norm_msgid(" <123@example.com> "), "123@example.com");
        // 「包含」不算同一个：1123@… 不是 123@…
        assert_ne!(super::norm_msgid("<1123@example.com>"), super::norm_msgid("<123@example.com>"));
    }
}

#[cfg(test)]
mod login_tests {
    #[test]
    fn temporary_refusals_are_not_wrong_passwords() {
        use super::login_temporary as t;
        // 一时不行：过一会儿自己重试
        assert!(t("no: [UNAVAILABLE] Temporary authentication failure"));
        assert!(t("no: Too many simultaneous connections. (Failure)"));
        assert!(t("no: [INUSE] mailbox in use, try again later"));
        assert!(t("no: LOGIN failed, system busy"));
        assert!(t("no: 登录过于频繁，请稍后再试"));
        // 密码 / 授权不对：照旧算授权失效
        assert!(!t("no: [AUTHENTICATIONFAILED] Invalid credentials (Failure)"));
        assert!(!t("no: AUTHENTICATE failed."));
        assert!(!t("no: LOGIN Login error or password error"));
        assert!(!t("no: Application-specific password required"));
        // 明说是密码问题的，就算带着「稍后」也不算一时不行
        assert!(!t("no: [AUTHENTICATIONFAILED] too many failed logins, try again later"));
    }

    #[tokio::test]
    async fn a_silent_server_times_out_as_a_broken_connection() {
        let never = std::future::pending::<std::result::Result<(), super::ImapErr>>();
        let e = tokio::time::timeout(std::time::Duration::from_secs(5), super::tmo(0, never)).await.unwrap().unwrap_err();
        assert!(super::conn_broken(&e.into()));
        assert!(!super::conn_broken(&anyhow::Error::from(super::ImapErr::No("nope".into()))));
        assert!(!super::conn_broken(&anyhow::anyhow!("这封信不在了")));
    }
}

#[cfg(test)]
mod readable_tests {
    #[test]
    fn bytes_to_text() {
        let e = "io: Error(Error { input: [85, 110, 97, 118, 97, 105, 108, 97, 98, 108, 101, 46, 32, 49, 53, 13, 10, 42, 32, 66, 89, 69], code: Tag })";
        assert_eq!(super::readable(e), "io: 服务器回了无法识别的内容：Unavailable. 15");
        assert_eq!(super::readable("connection lost"), "connection lost");
    }
}

#[cfg(test)]
mod uid_set_tests {
    use super::uid_sets;

    #[test]
    fn ranges_and_batches() {
        assert_eq!(uid_sets(&[5, 3, 4, 9, 1, 3]), vec!["1,3:5,9"]);
        assert!(uid_sets(&[]).is_empty());
        // 5000 个不连续的 UID：400 段一批
        let spread: Vec<u32> = (0..5000).map(|i| i * 2).collect();
        let sets = uid_sets(&spread);
        assert_eq!(sets.len(), 13);
        assert_eq!(sets[0].split(',').count(), 400);
        // 连续的 5000 个只要一段
        let dense: Vec<u32> = (1..=5000).collect();
        assert_eq!(uid_sets(&dense), vec!["1:5000"]);
    }
}

#[cfg(test)]
mod reconcile_tests {
    use super::confirmed_gone;
    use std::collections::HashSet;

    /// 服务器回了空的标记清单，但按编号搜索 3 封都还在：一封都不删
    #[test]
    fn empty_flag_list_deletes_nothing() {
        let missing = vec![(1, 101), (2, 102), (3, 103)];
        let still: HashSet<u32> = [101, 102, 103].into_iter().collect();
        assert_eq!(confirmed_gone(&missing, &still), None);
    }

    /// 回了一半清单：少的两封里有一封搜得到，两次对不上，这一轮不删
    #[test]
    fn partial_flag_list_deletes_nothing() {
        let missing = vec![(7, 201), (8, 202)];
        let still: HashSet<u32> = [202].into_iter().collect();
        assert_eq!(confirmed_gone(&missing, &still), None);
    }

    /// 服务器上确实删了：搜不到（或只搜到不相干的编号），照删
    #[test]
    fn really_deleted_are_removed() {
        let missing = vec![(11, 301), (12, 305)];
        assert_eq!(confirmed_gone(&missing, &HashSet::new()), Some(vec![11, 12]));
        let other: HashSet<u32> = [302, 999].into_iter().collect();
        assert_eq!(confirmed_gone(&missing, &other), Some(vec![11, 12]));
    }
}

#[cfg(test)]
mod role_tests {
    use super::{marked_role, role_of_leaf};

    /// 服务器标了用途的按标记认；没标的返回空，留给按名字猜
    #[test]
    fn marked_roles_come_from_server_flags() {
        let a = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(marked_role("INBOX", &a(&[])), "inbox");
        assert_eq!(marked_role("[Gmail]/Bin", &a(&["hasnochildren", "trash"])), "trash");
        // 用户自己建的、名字叫 Deleted 的普通文件夹：服务器没标，按标记不认；名字会猜成「已删除」，
        // 所以同步文件夹清单时，已经有带标记的「已删除」就不能再让它按名字占这个位置
        assert_eq!(marked_role("Deleted", &a(&["hasnochildren"])), "");
        assert_eq!(role_of_leaf("Deleted"), "trash");
    }
}
