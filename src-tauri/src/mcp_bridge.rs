//! MCP 写操作的本机通道（主程序这一侧）。--mcp 进程照旧只读打开数据库，三个写工具把请求经这里交给开着的主程序执行。
//! 边界：
//! - 只听 127.0.0.1；每次启动换一个随机口令，端口和口令写在数据目录的 mcp-bridge.json
//! - 只认 draft（存草稿）/ mark（标已读未读）/ move（移到文件夹）三种请求；不发信、不删除、不移到已删除 / 垃圾邮件 / 草稿 / 已发送
//! - 每次动手前重新读设置里的 mcpRead / mcpWrite 和账号的 ai_allowed（关了「允许发给 AI」的邮箱碰不到）
//! - 草稿不收密送和附件（附件是本机路径，放开等于让 Agent 把任意文件塞进邮件）
//! - 一次处理一个连接，单个请求最多 512KB、10 秒

use crate::mime::Addr;
use crate::{settings, Ctx};
use rusqlite::{params, OptionalExtension};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

/// 监听任务句柄与代次计数：关闭开关时立刻停掉监听并删掉 mcp-bridge.json，重新打开时换新端口和新随机口令
static TASK: Mutex<Option<tauri::async_runtime::JoinHandle<()>>> = Mutex::new(None);
static GEN: AtomicU64 = AtomicU64::new(0);

const OFF: &str = "Writing through MCP is turned off in Kojoo Mail settings.";
const NOT_SHARED: &str = "not found or not shared";

fn remove_info() {
    let dir = crate::data_dir();
    let _ = std::fs::remove_file(dir.join("mcp-bridge.json"));
    let _ = std::fs::remove_file(dir.join("mcp-bridge.json.tmp"));
}

/// 关掉 MCP 读/写开关时停止本机写通道并清掉口令文件
pub fn stop() {
    GEN.fetch_add(1, Ordering::SeqCst);
    let handle = TASK.lock().unwrap().take();
    if let Some(h) = handle {
        h.abort();
    }
    remove_info();
}

/// 开着「允许 AI Agent 写草稿和整理邮件」时调用；已经在听就什么也不做
pub fn ensure(ctx: Arc<Ctx>) {
    let mut slot = TASK.lock().unwrap();
    if slot.is_some() {
        return;
    }
    let gen = GEN.fetch_add(1, Ordering::SeqCst) + 1;
    *slot = Some(tauri::async_runtime::spawn(async move {
        let reset = |g: u64| {
            if GEN.load(Ordering::SeqCst) == g {
                *TASK.lock().unwrap() = None;
            }
        };
        let listener = match tokio::net::TcpListener::bind("127.0.0.1:0").await {
            Ok(l) => l,
            Err(err) => {
                crate::applog::warn(&format!("MCP 写操作通道开不起来：{err}"));
                reset(gen);
                return;
            }
        };
        let port = match listener.local_addr() {
            Ok(a) => a.port(),
            Err(err) => {
                crate::applog::warn(&format!("MCP 写操作通道开不起来：{err}"));
                reset(gen);
                return;
            }
        };
        let mut raw = [0u8; 32];
        if let Err(err) = getrandom::fill(&mut raw) {
            crate::applog::warn(&format!("MCP 写操作通道取随机口令失败：{err}"));
            reset(gen);
            return;
        }
        let token: String = raw.iter().map(|b| format!("{b:02x}")).collect();
        if GEN.load(Ordering::SeqCst) != gen {
            return;
        }
        if let Err(err) = write_info(port, &token) {
            crate::applog::warn(&format!("MCP 写操作通道写不了口令文件：{err}"));
            reset(gen);
            return;
        }
        if GEN.load(Ordering::SeqCst) != gen {
            remove_info();
            return;
        }
        loop {
            let Ok((sock, _)) = listener.accept().await else {
                // 出错时歇一下，别空转
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            };
            if GEN.load(Ordering::SeqCst) != gen {
                break;
            }
            let _ = tokio::time::timeout(Duration::from_secs(10), serve(&ctx, &token, sock)).await;
        }
    }));
}

fn write_info(port: u16, token: &str) -> std::io::Result<()> {
    let dir = crate::data_dir();
    std::fs::create_dir_all(&dir)?;
    let tmp = dir.join("mcp-bridge.json.tmp");
    let dst = dir.join("mcp-bridge.json");
    std::fs::write(&tmp, json!({ "port": port, "token": token }).to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::rename(&tmp, &dst)
}

/// 逐字节比较，耗时和哪一位不同无关
fn same(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

async fn serve(ctx: &Arc<Ctx>, token: &str, mut sock: tokio::net::TcpStream) {
    let (rd, mut wr) = sock.split();
    let mut reader = BufReader::new(rd.take(512 * 1024));
    let mut line = String::new();
    let r = match reader.read_line(&mut line).await {
        Ok(n) if n > 0 => match serde_json::from_str::<Value>(line.trim()) {
            Ok(req) => {
                let got = req.get("token").and_then(Value::as_str).unwrap_or("");
                if !same(got.as_bytes(), token.as_bytes()) {
                    Err("unauthorized".to_string())
                } else {
                    let op = req.get("op").and_then(Value::as_str).unwrap_or("");
                    let args = req.get("args").cloned().unwrap_or(Value::Null);
                    handle(ctx, op, &args)
                }
            }
            Err(_) => Err("bad request".to_string()),
        },
        _ => Err("bad request".to_string()),
    };
    let (ok, text) = match r {
        Ok(t) => (true, t),
        Err(t) => (false, t),
    };
    let out = format!("{}\n", json!({ "ok": ok, "text": text }));
    let _ = wr.write_all(out.as_bytes()).await;
    let _ = wr.flush().await;
}

fn handle(ctx: &Arc<Ctx>, op: &str, args: &Value) -> Result<String, String> {
    let s = settings::load(ctx);
    if !(s.mcp_read && s.mcp_write) {
        return Err(OFF.into());
    }
    match op {
        "mark" => mark(ctx, args),
        "move" => move_mail(ctx, args),
        "draft" => draft(ctx, args),
        _ => Err("unknown request".into()),
    }
}

/// args.ids：1 到 50 个整数，去重
fn ids_of(args: &Value) -> Result<Vec<i64>, String> {
    let arr = args.get("ids").and_then(Value::as_array).ok_or("ids must be a list of message ids")?;
    if arr.is_empty() || arr.len() > 50 {
        return Err("ids must have 1 to 50 message ids".into());
    }
    let mut set = BTreeSet::new();
    for v in arr {
        set.insert(v.as_i64().ok_or("ids must be integers")?);
    }
    Ok(set.into_iter().collect())
}

/// 这些邮件都在允许发给 AI 的邮箱里、不在移动中、不是占位、不在草稿文件夹
fn all_visible(ctx: &Ctx, ids: &[i64]) -> Result<(), String> {
    let json = serde_json::to_string(ids).map_err(|e| e.to_string())?;
    let st = ctx.store.lock().unwrap();
    let n: i64 = st
        .conn
        .query_row(
            "SELECT COUNT(*) FROM messages m JOIN accounts a ON a.id=m.account_id JOIN folders f ON f.id=m.folder_id
             WHERE m.id IN (SELECT value FROM json_each(?)) AND a.ai_allowed=1 AND m.moving=0 AND m.uid>0 AND f.role<>'drafts'",
            [json],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    if n as usize != ids.len() {
        return Err(NOT_SHARED.into());
    }
    Ok(())
}

fn mark(ctx: &Arc<Ctx>, args: &Value) -> Result<String, String> {
    let ids = ids_of(args)?;
    let seen = args.get("seen").and_then(Value::as_bool).ok_or("seen must be true or false")?;
    all_visible(ctx, &ids)?;
    crate::commands::mark_inner(ctx, &ids, Some(seen), None)?;
    let what = if seen { "已读" } else { "未读" };
    crate::applog::info(&format!("外部 AI Agent 通过 MCP 把 {} 封邮件标成{what}", ids.len()));
    Ok(format!("Marked {} message(s).", ids.len()))
}

fn move_mail(ctx: &Arc<Ctx>, args: &Value) -> Result<String, String> {
    let ids = ids_of(args)?;
    let folder_id = args.get("folder_id").and_then(Value::as_i64).ok_or("folder_id is required")?;
    all_visible(ctx, &ids)?;
    let dest: Option<(String, i64)> = {
        let st = ctx.store.lock().unwrap();
        st.conn
            .query_row("SELECT f.role, a.ai_allowed FROM folders f JOIN accounts a ON a.id=f.account_id WHERE f.id=?", [folder_id], |r| Ok((r.get(0)?, r.get(1)?)))
            .optional()
            .map_err(|e| e.to_string())?
    };
    let Some((role, allowed)) = dest else { return Err(NOT_SHARED.into()) };
    if allowed != 1 {
        return Err(NOT_SHARED.into());
    }
    if ["trash", "junk", "drafts", "sent"].contains(&role.as_str()) {
        return Err("Mail can't be moved to this folder through MCP.".into());
    }
    let n = crate::commands::move_direct(ctx, &ids, folder_id)?;
    crate::applog::info(&format!("外部 AI Agent 通过 MCP 移动了 {n} 封邮件"));
    Ok(format!("Moved {n} message(s)."))
}

/// to / cc：字符串数组，最多 20 个；没有这个字段算空
fn addrs(args: &Value, key: &str) -> Result<Vec<Addr>, String> {
    let Some(v) = args.get(key).filter(|v| !v.is_null()) else { return Ok(vec![]) };
    let arr = v.as_array().ok_or_else(|| format!("{key} must be a list of email addresses"))?;
    if arr.len() > 20 {
        return Err(format!("{key} can have at most 20 addresses"));
    }
    let mut out = vec![];
    for x in arr {
        let a = x.as_str().ok_or_else(|| format!("{key} must be a list of email addresses"))?.trim();
        if a.chars().count() > 254 || a.chars().any(|c| c.is_whitespace() || c.is_control() || matches!(c, ',' | ';' | '<' | '>')) || a.parse::<lettre::Address>().is_err() {
            return Err(format!("Bad email address in {key}: {a:?}"));
        }
        out.push(Addr { name: String::new(), email: a.to_string() });
    }
    Ok(out)
}

fn draft(ctx: &Arc<Ctx>, args: &Value) -> Result<String, String> {
    if args.get("bcc").is_some() {
        return Err("Bcc is not supported through MCP.".into());
    }
    if args.get("attachments").is_some() {
        return Err("Attachments are not supported through MCP.".into());
    }
    let account_id = args.get("account_id").and_then(Value::as_i64).ok_or("account_id is required")?;
    let to = addrs(args, "to")?;
    let cc = addrs(args, "cc")?;
    let subject = match args.get("subject").filter(|v| !v.is_null()) {
        None => String::new(),
        Some(v) => v.as_str().ok_or("subject must be text")?.to_string(),
    };
    if subject.chars().count() > 500 {
        return Err("subject is too long (at most 500 characters)".into());
    }
    let body = args.get("body").and_then(Value::as_str).ok_or("body is required")?.to_string();
    if body.chars().count() > 100_000 {
        return Err("body is too long (at most 100000 characters)".into());
    }
    let reply_to = match args.get("reply_to_id").filter(|v| !v.is_null()) {
        None => None,
        Some(v) => Some(v.as_i64().ok_or("reply_to_id must be a message id")?),
    };
    let j = |v: &Vec<Addr>| serde_json::to_string(v).unwrap_or_else(|_| "[]".into());
    let id = {
        let st = ctx.store.lock().unwrap();
        let allowed = st
            .conn
            .query_row("SELECT 1 FROM accounts WHERE id=? AND ai_allowed=1", [account_id], |_| Ok(()))
            .optional()
            .map_err(|e| e.to_string())?
            .is_some();
        if !allowed {
            return Err(NOT_SHARED.into());
        }
        if let Some(rid) = reply_to {
            let ok = st
                .conn
                .query_row(
                    "SELECT 1 FROM messages m JOIN accounts a ON a.id=m.account_id JOIN folders f ON f.id=m.folder_id
                     WHERE m.id=? AND m.account_id=? AND a.ai_allowed=1 AND m.moving=0 AND m.uid>0 AND f.role<>'drafts'",
                    params![rid, account_id],
                    |_| Ok(()),
                )
                .optional()
                .map_err(|e| e.to_string())?
                .is_some();
            if !ok {
                return Err(format!("reply_to_id: {NOT_SHARED}"));
            }
        }
        let mode = if reply_to.is_some() { "reply" } else { "new" };
        st.conn
            .execute(
                "INSERT INTO drafts(account_id, to_json, cc_json, bcc_json, subject, body, reply_msg, mode, updated, att_json, quote, sig) VALUES(?,?,?,'[]',?,?,?,?,?,'[]','',1)",
                params![account_id, j(&to), j(&cc), subject, body, reply_to, mode, crate::store::now()],
            )
            .map_err(|e| e.to_string())?;
        st.conn.last_insert_rowid()
    };
    crate::commands::notify_changed(ctx);
    crate::applog::info("外部 AI Agent 通过 MCP 存了一封草稿");
    Ok(format!("Saved as draft #{id}. It has not been sent: the user must open it in Kojoo Mail, review it and press Send."))
}
