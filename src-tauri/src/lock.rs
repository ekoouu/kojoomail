//! 打开时验证密码：开着的话，启动时、窗口关到托盘再打开时，要先输对密码才看得到邮件。
//!
//! 它挡的是「别人顺手点开这台电脑上的 Kojoo Mail」：
//!   - 锁着的时候，界面的请求除了下面白名单里的全部被拒（`gate`），不只是盖一层画面；
//!   - 新邮件通知不带发件人和主题。
//! 它挡不住能直接读这台电脑硬盘的人：邮件库没有加密，邮箱密码在系统凭据管理器里（登录了这个系统账号就能读）。
//! 用户自己打开的 MCP（给 AI 助手读邮件）也不受它管。设置页和使用说明里照这个意思写，别写成「加密」。
//!
//! 密码不存：存的是加盐后反复哈希的结果，放在邮件库的 settings 表里（app_lock 这一行）。
//! 它不是邮箱密码 / 授权 / 密钥，不适用「只放系统凭据管理器」那条规矩，而且必须跟着邮件库走：
//! 放凭据管理器的话，便携版挪个文件夹（凭据名字跟着路径变）、Linux 上没装密钥环、Mac 钥匙串这次没读到，
//! 都会变成「查不到 → 当成没设密码 → 直接放行」，或者反过来把没设密码的人锁在外面。
//! 能读到这一行的人本来就读得到整个邮件库，所以放这儿不比锁本身多漏什么。导出备份不带它（备份只带 app 那一行）。
//!
//! 忘了密码：在数据文件夹里放一个叫 reset-lock 的文件再重新打开程序，锁就去掉了（`init`）。

use crate::{settings, Ctx};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};

const KEY: &str = "app_lock";
const KEY_FAILS: &str = "app_lock_fails";
const ITER: u32 = 150_000;
/// 密码最短几个字
const MIN_LEN: usize = 4;
/// 忘了密码时用来去掉锁的记号文件（放在数据文件夹里）
const RESET_FILE: &str = "reset-lock";
/// 发信许可的有效期（秒）：撤销发送的倒计时最长 30 秒，留足余量
const TICKET_SECS: i64 = 120;

static LOCKED: AtomicBool = AtomicBool::new(false);
/// 每锁一次加一。解锁请求算密码要一会儿，这期间要是又锁了一次（比如验证到一半把窗口关了），那次解锁作废
static GEN: AtomicU64 = AtomicU64::new(0);
/// 窗口刚关到托盘、界面还在存草稿，马上就要锁（见 `request`）
static PENDING: AtomicBool = AtomicBool::new(false);

struct Saved {
    /// 存着的那一串（pbkdf2$次数$盐$结果）；None = 没开这个功能
    hash: Option<String>,
    fails: u32,
    wait_until: i64,
}
/// 同时兼作「一次只验一个密码」的锁：几个请求一起来也只能一个个验，等待时间绕不过去
static SAVED: Mutex<Saved> = Mutex::new(Saved { hash: None, fails: 0, wait_until: 0 });
/// 锁上之前用户已经点了发送的那几封（内容的指纹，到期时间）。见 `ticket_add`
static TICKETS: Mutex<Vec<([u8; 32], i64)>> = Mutex::new(Vec::new());

/// 锁着的时候界面还能调的命令：看锁的状态、解锁、把窗口显示出来、界面语言、退出。
/// send_mail 也在这里，但它自己还要核对发信许可（`ticket_take`）：只有锁上之前用户已经点了发送的那一封、内容一字不差，才发得出去
pub const WHILE_LOCKED: &[&str] = &["lock_status", "lock_unlock", "show_main", "ui_lang", "quit", "send_mail"];

pub fn is_locked() -> bool {
    LOCKED.load(Ordering::SeqCst)
}

/// 已锁定，或窗口刚收起进入 3 秒落锁过渡期（两者都不得在通知里泄露任何邮件内容）
pub fn is_locked_or_pending() -> bool {
    LOCKED.load(Ordering::SeqCst) || PENDING.load(Ordering::SeqCst)
}

fn enabled() -> bool {
    SAVED.lock().unwrap().hash.is_some()
}

/// 窗口已经关到托盘、锁还没落下的那几秒（`request`）里额外能调的：存草稿（就是为它才等的）和「可以锁了」。
/// 其余和锁着时一样全拒——不然这几秒里读信、发信、改设置都还放行着
const WHILE_PENDING: &[&str] = &["save_draft", "lock_now"];

/// 界面发来的这个命令现在能不能执行
pub fn gate(cmd: &str) -> bool {
    if is_locked() {
        return WHILE_LOCKED.contains(&cmd);
    }
    if PENDING.load(Ordering::SeqCst) {
        return WHILE_LOCKED.contains(&cmd) || WHILE_PENDING.contains(&cmd);
    }
    true
}

/// 启动时：读出存着的校验信息，开着就先锁上
pub fn init(conn: &rusqlite::Connection, data_dir: &std::path::Path) {
    // Windows 默认不显示扩展名：用户「新建文本文档」改名成 reset-lock，实际文件叫 reset-lock.txt，两种都认
    for name in [RESET_FILE.to_string(), format!("{RESET_FILE}.txt")] {
        let reset = data_dir.join(name);
        if !reset.exists() {
            continue;
        }
        let _ = conn.execute("DELETE FROM settings WHERE key IN (?1, ?2)", [KEY, KEY_FAILS]);
        if std::fs::remove_file(&reset).or_else(|_| std::fs::remove_dir(&reset)).is_err() {
            crate::applog::warn("reset-lock 删不掉：它留着的话，每次启动都会把「打开时验证密码」去掉");
        }
        crate::applog::info("数据文件夹里有 reset-lock：已去掉「打开时验证密码」");
    }
    let get = |k: &str| conn.query_row("SELECT value FROM settings WHERE key=?", [k], |r| r.get::<_, String>(0)).ok();
    let mut s = SAVED.lock().unwrap();
    // 只有明确「没有这一行」才算没设密码。读的时候出错、读出来是空的或者不像样（库坏了一块）：按设了密码算，
    // 存一个谁也对不上的值——宁可让人去放 reset-lock，不能因为读不出来就把设了锁的放进去
    use rusqlite::OptionalExtension;
    s.hash = match conn.query_row("SELECT value FROM settings WHERE key=?", [KEY], |r| r.get::<_, String>(0)).optional() {
        Ok(None) => None,
        Ok(Some(v)) if well_formed(&v) => Some(v),
        Ok(Some(_)) | Err(_) => {
            crate::applog::warn("「打开时验证密码」的校验信息读不出来或者不完整：按锁着处理（去掉锁的办法见锁定画面上的「忘了密码？」）");
            Some("unreadable".into())
        }
    };
    // 输错的次数和要等到什么时候也存着：不然关掉重开就能接着猜
    if let Some((n, until)) = get(KEY_FAILS).and_then(|v| v.split_once(',').and_then(|(a, b)| Some((a.parse().ok()?, b.parse().ok()?)))) {
        s.fails = n;
        s.wait_until = until;
    }
    LOCKED.store(s.hash.is_some(), Ordering::SeqCst);
}

/// 锁上（没开这个功能就什么都不做），并告诉界面换成输密码的画面。已经锁着也照样算一次：正在验证的解锁请求会因此作废
pub fn lock(app: &AppHandle) {
    {
        // 拿着 SAVED 改：和「验完密码 → 核对代次 → 标成已解锁」（lock_unlock）互斥，不会夹在它两步中间
        let s = SAVED.lock().unwrap();
        PENDING.store(false, Ordering::SeqCst);
        // 没开这个功能也照样加一：正在第一次设密码的那个请求（lock_set）看到代次变了，就知道设的这一会儿里窗口被关过，要补锁
        GEN.fetch_add(1, Ordering::SeqCst);
        if s.hash.is_none() {
            return;
        }
        LOCKED.store(true, Ordering::SeqCst);
    }
    let _ = app.emit("app-lock", ());
    crate::notify::on_lock();
}

/// 窗口关到托盘时：先让界面把写到一半的邮件存成草稿（锁上之后存草稿会被拒），它存完会调 lock_now。
/// 界面 3 秒内没动静也照样锁；这期间窗口要是又被打开，`before_show` 会先锁上再显示，不会露出邮件
pub fn request(app: &AppHandle) {
    if !enabled() || is_locked() {
        // 没开：只记一次代次（见 lock）；已经锁着：再锁一次，让正在验证的解锁请求作废
        lock(app);
        return;
    }
    PENDING.store(true, Ordering::SeqCst);
    crate::notify::on_lock();
    let _ = app.emit("app-lock-request", ());
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        if PENDING.load(Ordering::SeqCst) {
            lock(&app);
        }
    });
}

/// 窗口要显示出来之前：有一次还没落下的锁（`request`）就先落下
pub fn before_show(app: &AppHandle) {
    if PENDING.load(Ordering::SeqCst) {
        lock(app);
    }
}

/// 用户点了「发送」（这时没锁）：记下这封信内容的指纹。撤销倒计时那几秒里窗口被关到托盘、锁上了，倒计时结束后的发送凭它放行。
/// 认的是内容，不是「正在倒计时」这件事：锁着的时候拿别的收件人、别的附件来调发信，指纹对不上，发不出去
pub fn ticket_add(print: [u8; 32]) {
    let now = crate::store::now();
    let mut t = TICKETS.lock().unwrap();
    t.retain(|(_, until)| *until > now);
    t.push((print, now + TICKET_SECS));
}

/// 撤销发送 / 没发成：把这封的许可收回
pub fn ticket_drop(print: &[u8; 32]) {
    TICKETS.lock().unwrap().retain(|(p, _)| p != print);
}

/// 这封信有没有发信许可（用掉就没了）
pub fn ticket_take(print: &[u8; 32]) -> bool {
    let now = crate::store::now();
    let mut t = TICKETS.lock().unwrap();
    t.retain(|(_, until)| *until > now);
    match t.iter().position(|(p, _)| p == print) {
        Some(i) => {
            t.remove(i);
            true
        }
        None => false,
    }
}

/// 存着的那一串像不像样（pbkdf2$次数$盐$结果）
fn well_formed(stored: &str) -> bool {
    let p: Vec<&str> = stored.split('$').collect();
    p.len() == 4 && p[0] == "pbkdf2" && p[1].parse::<u32>().is_ok_and(|n| (1_000..=5_000_000).contains(&n)) && unhex(p[2]).is_some_and(|s| !s.is_empty()) && unhex(p[3]).is_some_and(|h| h.len() == 32)
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn unhex(s: &str) -> Option<Vec<u8>> {
    if s.len() % 2 != 0 {
        return None;
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok()).collect()
}

/// 存下来的那一串：pbkdf2$次数$盐$结果
fn make(password: &str) -> Result<String, String> {
    let mut salt = [0u8; 16];
    getrandom::fill(&mut salt).map_err(|e| e.to_string())?;
    let mut out = [0u8; 32];
    crate::backup::pbkdf2_hmac_sha256(password.as_bytes(), &salt, ITER, &mut out);
    Ok(format!("pbkdf2${ITER}${}${}", hex(&salt), hex(&out)))
}

fn verify(password: &str, stored: &str) -> bool {
    let p: Vec<&str> = stored.split('$').collect();
    let (Some(iter), Some(salt), Some(want)) = (p.get(1).and_then(|x| x.parse::<u32>().ok()), p.get(2).and_then(|x| unhex(x)), p.get(3).and_then(|x| unhex(x))) else { return false };
    if p.len() != 4 || p[0] != "pbkdf2" || want.len() != 32 || !(1_000..=5_000_000).contains(&iter) {
        return false;
    }
    let mut out = [0u8; 32];
    crate::backup::pbkdf2_hmac_sha256(password.as_bytes(), &salt, iter, &mut out);
    // 逐字节比完再下结论，不在第一个不同的地方提前返回
    out.iter().zip(&want).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

/// 连着输错之后要等多久才能再试：前 4 次不等，之后 30 秒、1 分钟、2 分钟……最多 10 分钟
fn penalty(fails: u32) -> i64 {
    if fails < 5 {
        0
    } else {
        (30i64 << (fails - 5).min(5)).min(600)
    }
}

fn put(ctx: &Ctx, key: &str, value: Option<&str>) -> Result<(), String> {
    let st = ctx.store.lock().unwrap();
    match value {
        Some(v) => st.set_setting(key, v).map_err(|e| e.to_string()),
        None => st.conn.execute("DELETE FROM settings WHERE key=?", [key]).map(|_| ()).map_err(|e| e.to_string()),
    }
}

/// 验一次密码。整个过程拿着 SAVED 这把锁：同时来的几个请求只能排队，一个个算、一个个记输错次数
fn check(ctx: &Ctx, password: &str) -> Result<(), String> {
    let mut s = SAVED.lock().unwrap();
    let Some(stored) = s.hash.clone() else { return Ok(()) };
    let now = crate::store::now();
    // 等待最多 10 分钟：存着的时间比这还远（系统时间被往回拨过）就按 10 分钟算，不会被锁到天荒地老
    let wait = (s.wait_until - now).min(600);
    if wait > 0 {
        return Err(tr!("输错次数太多，请等 {wait} 秒再试", "Too many wrong attempts. Try again in {wait} seconds."));
    }
    if verify(password, &stored) {
        s.fails = 0;
        s.wait_until = 0;
        let _ = put(ctx, KEY_FAILS, None);
        return Ok(());
    }
    s.fails += 1;
    s.wait_until = now + penalty(s.fails);
    let _ = put(ctx, KEY_FAILS, Some(&format!("{},{}", s.fails, s.wait_until)));
    Err(crate::i18n::t("密码不对", "Wrong password").into())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockStatus {
    enabled: bool,
    locked: bool,
    /// 输密码的画面要用的深浅色（这时候界面还拿不到设置）
    theme: String,
    /// 数据文件夹（「忘了密码」的说明里要告诉用户去哪儿放 reset-lock）
    data_dir: String,
}

#[tauri::command]
pub async fn lock_status(ctx: State<'_, Arc<Ctx>>) -> Result<LockStatus, String> {
    Ok(LockStatus { enabled: enabled(), locked: is_locked(), theme: settings::load(&ctx).theme, data_dir: crate::data_dir().to_string_lossy().into_owned() })
}

#[tauri::command]
pub async fn lock_unlock(ctx: State<'_, Arc<Ctx>>, password: String) -> Result<(), String> {
    let gen = GEN.load(Ordering::SeqCst);
    let c = ctx.inner().clone();
    // 哈希要算一会儿，别占着异步线程
    tokio::task::spawn_blocking(move || check(&c, &password)).await.map_err(|e| e.to_string())??;
    // 算的这一会儿里又锁了一次（验证到一半把窗口关到了托盘）：这次不算，下一个打开窗口的人要重新输。
    // 核对代次和标成已解锁拿着 SAVED 一起做，`lock` 也要拿它，所以插不进这两步中间
    let _s = SAVED.lock().unwrap();
    if GEN.load(Ordering::SeqCst) != gen {
        return Err(crate::i18n::t("刚才又锁上了，请再输一次密码", "It was locked again in the meantime. Please enter the password once more.").into());
    }
    LOCKED.store(false, Ordering::SeqCst);
    Ok(())
}

/// 开启 / 改密码 / 关闭。已经开着的话要给对现在的密码；password 为空 = 关闭。返回改完之后开没开
#[tauri::command]
pub async fn lock_set(app: AppHandle, ctx: State<'_, Arc<Ctx>>, current: Option<String>, password: Option<String>) -> Result<bool, String> {
    let c = ctx.inner().clone();
    let gen = GEN.load(Ordering::SeqCst);
    let on = tokio::task::spawn_blocking(move || {
        if enabled() {
            check(&c, current.as_deref().unwrap_or(""))?;
        }
        match password.filter(|p| !p.is_empty()) {
            Some(p) => {
                if p.chars().count() < MIN_LEN {
                    return Err(tr!("密码至少 {MIN_LEN} 个字", "The password needs at least {MIN_LEN} characters"));
                }
                let h = make(&p)?;
                put(&c, KEY, Some(&h))?;
                SAVED.lock().unwrap().hash = Some(h);
                Ok(true)
            }
            None => {
                put(&c, KEY, None)?;
                SAVED.lock().unwrap().hash = None;
                Ok(false)
            }
        }
    })
    .await
    .map_err(|e| e.to_string())??;
    // 设密码要算一会儿，这期间窗口被关到了托盘（那时还没有密码，没锁上）：现在补锁
    if on && GEN.load(Ordering::SeqCst) != gen {
        lock(&app);
    }
    Ok(on)
}

#[tauri::command]
pub async fn lock_now(app: AppHandle) -> Result<(), String> {
    lock(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stored_form_verifies_only_the_right_password() {
        let s = make("correct horse").unwrap();
        assert!(s.starts_with("pbkdf2$150000$"));
        assert!(!s.contains("correct"));
        assert!(verify("correct horse", &s));
        assert!(!verify("correct horsf", &s));
        assert!(!verify("", &s));
        // 同一个密码每次存出来不一样（盐是随机的）
        assert_ne!(s, make("correct horse").unwrap());
        // 坏掉的 / 被改过的内容一律不认
        for bad in ["", "pbkdf2$150000$zz$00", "pbkdf2$1$00$00", "plain", &s.replace("pbkdf2", "md5"), &format!("{s}$x")] {
            assert!(!verify("correct horse", bad), "{bad}");
        }
    }

    #[test]
    fn wrong_guesses_get_slower() {
        assert_eq!((penalty(1), penalty(4)), (0, 0));
        assert_eq!((penalty(5), penalty(6), penalty(7)), (30, 60, 120));
        assert_eq!(penalty(50), 600);
    }

    #[test]
    fn only_a_short_list_works_while_locked() {
        LOCKED.store(true, Ordering::SeqCst);
        assert!(gate("lock_unlock") && gate("quit"));
        for cmd in ["bootstrap", "list_messages", "get_message", "save_settings", "export_backup", "lock_set", "lock_now", "list_drafts", "save_draft", "send_ticket", "send_ticket_cancel", "precheck_send"] {
            assert!(!gate(cmd), "{cmd}");
        }
        LOCKED.store(false, Ordering::SeqCst);
        // 窗口刚关、锁还没落下的那几秒：只多放行存草稿和「可以锁了」
        PENDING.store(true, Ordering::SeqCst);
        assert!(gate("save_draft") && gate("lock_now") && gate("lock_status"));
        for cmd in ["bootstrap", "list_messages", "get_message", "send_ticket", "save_settings", "lock_set"] {
            assert!(!gate(cmd), "{cmd}");
        }
        PENDING.store(false, Ordering::SeqCst);
        assert!(gate("bootstrap"));
    }

    #[test]
    fn a_damaged_record_is_not_a_missing_one() {
        assert!(well_formed(&make("abcd").unwrap()));
        for bad in ["", "unreadable", "pbkdf2$150000$$", "pbkdf2$150000$00$00"] {
            assert!(!well_formed(bad), "{bad}");
            assert!(!verify("", bad) && !verify("unreadable", bad));
        }
    }

    #[test]
    fn a_send_ticket_fits_one_exact_mail_once() {
        let (a, b) = ([1u8; 32], [2u8; 32]);
        ticket_add(a);
        assert!(!ticket_take(&b), "别的内容不行");
        assert!(ticket_take(&a));
        assert!(!ticket_take(&a), "用过一次就没了");
        ticket_add(a);
        ticket_drop(&a);
        assert!(!ticket_take(&a), "撤销之后收回了");
    }
}
