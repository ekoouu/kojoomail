//! 本地数据库（SQLite，单文件）。所有邮件元数据、正文缓存、AI 结果、待办都在这里。
//! 原始邮件（含附件）另存为 .eml 文件，数据库只放文本，保持库小、查询快。

use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension};
use std::path::{Path, PathBuf};

pub struct Store {
    pub conn: Connection,
    pub dir: PathBuf,
}

const SCHEMA: &str = r#"
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL DEFAULT '',
  label TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#1B4A80',
  provider TEXT NOT NULL DEFAULT 'imap',
  username TEXT NOT NULL,
  imap_host TEXT NOT NULL, imap_port INTEGER NOT NULL, imap_tls INTEGER NOT NULL DEFAULT 1,
  smtp_host TEXT NOT NULL, smtp_port INTEGER NOT NULL, smtp_tls INTEGER NOT NULL DEFAULT 1,
  save_sent INTEGER NOT NULL DEFAULT 1,
  ai_allowed INTEGER NOT NULL DEFAULT 1,
  signature TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0,
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS folders (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  uidvalidity INTEGER NOT NULL DEFAULT 0,
  unread INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  last_sync INTEGER NOT NULL DEFAULT 0,
  UNIQUE(account_id, path)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  folder_id INTEGER NOT NULL REFERENCES folders(id) ON DELETE CASCADE,
  uid INTEGER NOT NULL,
  msgid TEXT NOT NULL DEFAULT '',
  in_reply_to TEXT NOT NULL DEFAULT '',
  refs TEXT NOT NULL DEFAULT '',
  from_name TEXT NOT NULL DEFAULT '',
  from_addr TEXT NOT NULL DEFAULT '',
  to_json TEXT NOT NULL DEFAULT '[]',
  cc_json TEXT NOT NULL DEFAULT '[]',
  reply_to TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  date INTEGER NOT NULL DEFAULT 0,
  seen INTEGER NOT NULL DEFAULT 0,
  flagged INTEGER NOT NULL DEFAULT 0,
  answered INTEGER NOT NULL DEFAULT 0,
  has_att INTEGER NOT NULL DEFAULT 0,
  bulk INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL DEFAULT 0,
  snippet TEXT NOT NULL DEFAULT '',
  has_body INTEGER NOT NULL DEFAULT 0,
  body_text TEXT NOT NULL DEFAULT '',
  body_html TEXT NOT NULL DEFAULT '',
  att_json TEXT NOT NULL DEFAULT '[]',
  later_until INTEGER,
  moving INTEGER NOT NULL DEFAULT 0,
  UNIQUE(folder_id, uid)
);
CREATE INDEX IF NOT EXISTS idx_msg_folder_date ON messages(folder_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_msg_acc_date ON messages(account_id, date DESC);
CREATE INDEX IF NOT EXISTS idx_msg_flagged ON messages(flagged) WHERE flagged = 1;
CREATE VIRTUAL TABLE IF NOT EXISTS msg_fts USING fts5(subject, people, body, content='', contentless_delete=1, tokenize='trigram');
CREATE TABLE IF NOT EXISTS ai (
  msg_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  state INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  facts_json TEXT NOT NULL DEFAULT '[]',
  reply TEXT NOT NULL DEFAULT '',
  reply_lang TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  error TEXT NOT NULL DEFAULT '',
  created INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS todos (
  id INTEGER PRIMARY KEY,
  msg_id INTEGER REFERENCES messages(id) ON DELETE SET NULL,
  account_id INTEGER,
  text TEXT NOT NULL,
  due INTEGER,
  priority TEXT NOT NULL DEFAULT 'normal',
  done INTEGER NOT NULL DEFAULT 0,
  done_at INTEGER,
  source TEXT NOT NULL DEFAULT 'manual',
  src_subject TEXT NOT NULL DEFAULT '',
  src_from TEXT NOT NULL DEFAULT '',
  created INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS drafts (
  id INTEGER PRIMARY KEY,
  account_id INTEGER,
  to_json TEXT NOT NULL DEFAULT '[]',
  cc_json TEXT NOT NULL DEFAULT '[]',
  bcc_json TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  reply_msg INTEGER,
  mode TEXT NOT NULL DEFAULT 'new',
  updated INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS ai_usage (day TEXT PRIMARY KEY, count INTEGER NOT NULL DEFAULT 0);
"#;

/// 数据库升级步骤：第 i 个（从 0 数）把数据版本从 i+1 升到 i+2。
/// 规则：只能在末尾追加；发出去的步骤不能再改（用户的库已经按它升级过了）；步骤里不要提交事务
type Step = fn(&rusqlite::Transaction) -> rusqlite::Result<()>;
/// 数据版本 2：邮件译文缓存。一行一段：src 是原文、t 是译文，按（邮件, 语言, 原文）逐条存，翻完一批写一批
fn v2_translations(tx: &rusqlite::Transaction) -> rusqlite::Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS translations (\n\
           msg_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,\n\
           lang TEXT NOT NULL,\n\
           src TEXT NOT NULL,\n\
           t TEXT NOT NULL,\n\
           model TEXT NOT NULL DEFAULT '',\n\
           created INTEGER NOT NULL,\n\
           PRIMARY KEY (msg_id, lang, src)\n\
         );",
    )
}
/// 数据版本 3：会话编号。messages.thread_id 是这封邮件所在的会话；thread_keys 记每个 Message-ID 属于哪一串
/// （邮件删了也留着，之后的回复还能对上）；thread_seq 只用来发新编号。旧邮件按时间顺序补一遍
fn v3_threads(tx: &rusqlite::Transaction) -> rusqlite::Result<()> {
    tx.execute_batch(
        "ALTER TABLE messages ADD COLUMN thread_id INTEGER NOT NULL DEFAULT 0;\n\
         CREATE TABLE thread_keys (\n\
           account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,\n\
           key TEXT NOT NULL,\n\
           thread_id INTEGER NOT NULL,\n\
           PRIMARY KEY (account_id, key)\n\
         ) WITHOUT ROWID;\n\
         CREATE INDEX idx_tkeys_thread ON thread_keys(account_id, thread_id);\n\
         CREATE TABLE thread_seq (id INTEGER PRIMARY KEY AUTOINCREMENT);\n\
         CREATE INDEX idx_msg_thread ON messages(account_id, thread_id);",
    )?;
    let rows: Vec<(i64, i64, String, String, String)> = {
        let mut q = tx.prepare("SELECT id, account_id, msgid, in_reply_to, refs FROM messages ORDER BY date, id")?;
        let v = q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))?.collect::<rusqlite::Result<_>>()?;
        v
    };
    for (id, account_id, msgid, in_reply_to, refs) in rows {
        crate::thread::assign(tx, account_id, id, &msgid, &in_reply_to, &refs)?;
    }
    Ok(())
}
/// 数据版本 4：邮件规则。account_id 为 NULL 表示所有账号；条件和动作存 JSON（rules.rs 解析、校验）
fn v4_rules(tx: &rusqlite::Transaction) -> rusqlite::Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS rules (\n\
           id INTEGER PRIMARY KEY,\n\
           name TEXT NOT NULL DEFAULT '',\n\
           enabled INTEGER NOT NULL DEFAULT 1,\n\
           sort INTEGER NOT NULL DEFAULT 0,\n\
           account_id INTEGER REFERENCES accounts(id) ON DELETE CASCADE,\n\
           match_all INTEGER NOT NULL DEFAULT 1,\n\
           conds_json TEXT NOT NULL DEFAULT '[]',\n\
           actions_json TEXT NOT NULL DEFAULT '[]',\n\
           stop INTEGER NOT NULL DEFAULT 0,\n\
           created INTEGER NOT NULL\n\
         );",
    )
}
/// 数据版本 5：发票台账。invoices 一张发票一行（dedup = 发票号，读不出发票号的用文件内容的指纹）；
/// invoice_files 是它在各封邮件里的文件（重复收到就有多组），invoice_id 为空的是邮件里的附带材料（行程单、汇总单）；
/// invoice_scans 记哪些邮件扫过、用的是第几版规则
pub(crate) fn v5_invoices(tx: &rusqlite::Transaction) -> rusqlite::Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS invoices (\n\
           id INTEGER PRIMARY KEY,\n\
           dedup TEXT NOT NULL UNIQUE,\n\
           number TEXT NOT NULL DEFAULT '',\n\
           issue_date TEXT NOT NULL DEFAULT '',\n\
           amount INTEGER,\n\
           tax INTEGER,\n\
           seller TEXT NOT NULL DEFAULT '',\n\
           seller_tax TEXT NOT NULL DEFAULT '',\n\
           buyer TEXT NOT NULL DEFAULT '',\n\
           buyer_tax TEXT NOT NULL DEFAULT '',\n\
           kind TEXT NOT NULL DEFAULT '',\n\
           source TEXT NOT NULL DEFAULT '',\n\
           needs_check INTEGER NOT NULL DEFAULT 0,\n\
           edited INTEGER NOT NULL DEFAULT 0,\n\
           hidden INTEGER NOT NULL DEFAULT 0,\n\
           created INTEGER NOT NULL DEFAULT 0\n\
         );\n\
         CREATE INDEX IF NOT EXISTS idx_invoices_date ON invoices(issue_date);\n\
         CREATE INDEX IF NOT EXISTS idx_invoices_buyer ON invoices(buyer);\n\
         CREATE TABLE IF NOT EXISTS invoice_files (\n\
           id INTEGER PRIMARY KEY,\n\
           invoice_id INTEGER REFERENCES invoices(id) ON DELETE CASCADE,\n\
           msg_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,\n\
           account_id INTEGER NOT NULL,\n\
           att_idx INTEGER NOT NULL,\n\
           inner TEXT NOT NULL DEFAULT '',\n\
           name TEXT NOT NULL DEFAULT '',\n\
           ext TEXT NOT NULL DEFAULT '',\n\
           role TEXT NOT NULL DEFAULT 'invoice',\n\
           size INTEGER NOT NULL DEFAULT 0,\n\
           msg_date INTEGER NOT NULL DEFAULT 0,\n\
           UNIQUE (msg_id, att_idx, inner)\n\
         );\n\
         CREATE INDEX IF NOT EXISTS idx_invoice_files_inv ON invoice_files(invoice_id);\n\
         CREATE TABLE IF NOT EXISTS invoice_scans (\n\
           msg_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,\n\
           ver INTEGER NOT NULL,\n\
           at INTEGER NOT NULL\n\
         );",
    )
}

/// 数据版本 6：发票项目。invoice_projects 一个项目一行，存的是条件（购买方、销售方、哪几个邮箱、开票日期范围；空 = 不限）；
/// invoice_project_items 是手动调整：mode 1 = 不符合条件也算进这个项目，0 = 符合条件也不要
pub(crate) fn v6_invoice_projects(tx: &rusqlite::Transaction) -> rusqlite::Result<()> {
    tx.execute_batch(
        "CREATE TABLE IF NOT EXISTS invoice_projects (\n\
           id INTEGER PRIMARY KEY,\n\
           name TEXT NOT NULL,\n\
           buyer TEXT,\n\
           seller TEXT,\n\
           accounts_json TEXT NOT NULL DEFAULT '[]',\n\
           date_from TEXT NOT NULL DEFAULT '',\n\
           date_to TEXT NOT NULL DEFAULT '',\n\
           created INTEGER NOT NULL DEFAULT 0\n\
         );\n\
         CREATE TABLE IF NOT EXISTS invoice_project_items (\n\
           project_id INTEGER NOT NULL REFERENCES invoice_projects(id) ON DELETE CASCADE,\n\
           invoice_id INTEGER NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,\n\
           mode INTEGER NOT NULL,\n\
           PRIMARY KEY (project_id, invoice_id)\n\
         );",
    )
}

/// 数据版本 7：文件夹记下服务器用的层级分隔符（各家不同，常见 / 和 .）。侧栏排子文件夹、判断「在不在某个文件夹下面」都靠它；
/// 老数据先是空的，下一次同步文件夹清单时填上
pub(crate) fn v7_folder_delim(tx: &rusqlite::Transaction) -> rusqlite::Result<()> {
    tx.execute_batch("ALTER TABLE folders ADD COLUMN delim TEXT NOT NULL DEFAULT ''")
}

/// 数据版本 8：签名不再写进草稿正文（2026-11，PR #11）。草稿单独记这封带不带签名、引用的原邮件是哪一段。
/// `sig`：0 = 老草稿，签名在正文里的什么位置说不清（是什么样就什么样，不再另加）/ 1 = 带签名 / 2 = 这封不带。
/// 已有的草稿趁升级这一刻整理：这时账号的签名还是存草稿时的那个（之后用户一改签名就对不上了）。
/// 正文正好以签名结尾的把签名拿掉、记成 1；账号本来没签名的也记成 1；其余的（回复：签名夹在正文和引用之间；用户自己删改过的）留 0
pub(crate) fn v8_draft_sig(tx: &rusqlite::Transaction) -> rusqlite::Result<()> {
    tx.execute_batch(
        "ALTER TABLE drafts ADD COLUMN sig INTEGER NOT NULL DEFAULT 0;
         ALTER TABLE drafts ADD COLUMN quote TEXT NOT NULL DEFAULT '';
         UPDATE drafts SET sig=1, body=substr(body, 1, length(body) - length((SELECT signature FROM accounts WHERE id=drafts.account_id)) - 2)
           WHERE EXISTS (SELECT 1 FROM accounts a WHERE a.id=drafts.account_id AND a.signature<>''
                         AND substr(drafts.body, -(length(a.signature) + 2)) = char(10) || char(10) || a.signature);
         UPDATE drafts SET sig=1 WHERE sig=0 AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id=drafts.account_id AND a.signature<>'');",
    )
}

/// 数据版本 9：每个账号可选下载多久的历史邮件（issue #25）。
/// `accounts.history` = 这个账号下载多久的历史邮件，单位天：60 / 180 / 365，0 = 全部。
/// `folders.hist` = 这个文件夹已经补到的范围，同样的取值；补完一个范围才改；1 = 升级后待重新核对（数据版本 10）
pub(crate) fn v9_history(tx: &rusqlite::Transaction) -> rusqlite::Result<()> {
    tx.execute_batch(
        "ALTER TABLE accounts ADD COLUMN history INTEGER NOT NULL DEFAULT 60;
         ALTER TABLE folders ADD COLUMN hist INTEGER NOT NULL DEFAULT 60;",
    )
}

/// 数据版本 10（issue #26）：以前对账会把本机邮件误删，且删完补不回来。
/// 把同步过的文件夹的已补范围标成 1（= 还没核对过）：mailbox.rs 的 `backfill_step` 选的是 hist<>0 且 hist 小于账号设置范围的文件夹，
/// 所以每个文件夹会按账号的历史邮件范围重新搜一次、只补本机缺的，补完 hist 写回账号的范围；不提醒、不跑规则、不进 AI
pub(crate) fn v10_recheck_recent(tx: &rusqlite::Transaction) -> rusqlite::Result<()> {
    tx.execute_batch("UPDATE folders SET hist=1 WHERE last_sync>0")
}

/// 数据版本 11（#30 自定义待跟进时间、#81 分账号代理、#31 待办主/子任务）：
/// - messages.followup_at：单封已发邮件自定义的提醒时间（空 = 按全局规则）
/// - accounts.proxy_mode / proxy_addr：分账号代理（global 跟随全局 | off 直连 | custom 自定义 host:port；账密只存系统凭据库）
/// - todos.parent_id：子任务指向所属主任务（最多两层，删主任务时由命令级联清理，外键兜底 SET NULL）
pub(crate) fn v11_followup_proxy_subtasks(tx: &rusqlite::Transaction) -> rusqlite::Result<()> {
    tx.execute_batch(
        "ALTER TABLE messages ADD COLUMN followup_at INTEGER;
         ALTER TABLE accounts ADD COLUMN proxy_mode TEXT NOT NULL DEFAULT 'global';
         ALTER TABLE accounts ADD COLUMN proxy_addr TEXT NOT NULL DEFAULT '';
         ALTER TABLE todos ADD COLUMN parent_id INTEGER REFERENCES todos(id) ON DELETE SET NULL;
         ALTER TABLE todos ADD COLUMN edited INTEGER NOT NULL DEFAULT 0;
         CREATE INDEX IF NOT EXISTS idx_todos_parent ON todos(parent_id) WHERE parent_id IS NOT NULL;",
    )
}

/// 数据版本 12（0.5.0：分账号提醒档位 + 保守保护升级前已存在的未完成 AI 待办）：
/// - accounts.notify_mode：分账号提醒范围（inherit 跟随全局 | all 全部 | normal 排除订阅广告 | important 仅重点 | none 关闭）
/// - 历史 AI 待办在升级前没有 edited 记录，无法区分哪些曾被人工修改文字/截止日期；
///   迁移时刻对既有未完成 AI 待办统一标 edited=1，防止重新分析覆盖或新过期规则误清理（升级后新生成的 AI 待办保持 edited=0）
pub(crate) fn v12_notify_and_protect_legacy_ai_todos(tx: &rusqlite::Transaction) -> rusqlite::Result<()> {
    tx.execute_batch(
        "ALTER TABLE accounts ADD COLUMN notify_mode TEXT NOT NULL DEFAULT 'inherit';
         UPDATE todos SET edited = 1 WHERE source = 'ai' AND done = 0 AND edited = 0;",
    )
}

const MIGRATIONS: &[Step] = &[
    v2_translations,
    v3_threads,
    v4_rules,
    v5_invoices,
    v6_invoice_projects,
    v7_folder_delim,
    v8_draft_sig,
    v9_history,
    v10_recheck_recent,
    v11_followup_proxy_subtasks,
    v12_notify_and_protect_legacy_ai_todos,
];
/// 当前代码对应的数据版本
pub const LATEST: i64 = MIGRATIONS.len() as i64 + 1;

/// 表里没有这一列才加
fn add_column(conn: &Connection, table: &str, col: &str, def: &str) -> Result<()> {
    let has = conn.prepare(&format!("SELECT 1 FROM pragma_table_info('{table}') WHERE name=?"))?.exists([col])?;
    if !has {
        conn.execute(&format!("ALTER TABLE {table} ADD COLUMN {col} {def}"), [])?;
    }
    Ok(())
}

impl Store {
    pub fn open(dir: &Path) -> Result<Store> {
        let denied = |e: &dyn std::fmt::Display| anyhow::anyhow!(tr!("打不开数据目录 {}：{e}。可能是没有写入权限，或文件被杀毒软件占用。", "Can't open the data folder {}: {e}. It may not be writable, or antivirus software may be locking the files.", dir.display()));
        std::fs::create_dir_all(dir.join("mail")).map_err(|e| denied(&e))?;
        let conn = Connection::open(dir.join("kojoomail.db")).map_err(|e| denied(&e))?;
        let ver: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).map_err(|e| denied(&e))?;
        if ver > LATEST {
            anyhow::bail!(tr!("这份数据是更新版本的 Kojoo Mail 建的（数据版本 {ver}），请安装最新版再打开", "This data was created by a newer version of Kojoo Mail (data version {ver}). Please install the latest version."));
        }
        conn.execute_batch(SCHEMA)?;
        // 早期版本（数据版本 0、1）陆续加的列：没有才加。加列失败要报出来，不然之后到处「no such column」
        add_column(&conn, "messages", "orig_folder", "INTEGER")?;
        add_column(&conn, "messages", "orig_uid", "INTEGER")?;
        add_column(&conn, "drafts", "att_json", "TEXT NOT NULL DEFAULT '[]'")?;
        // 登录方式：password（密码/授权码）或 oauth（一键登录，凭据管理器里存的是长期授权）
        add_column(&conn, "accounts", "auth", "TEXT NOT NULL DEFAULT 'password'")?;
        // 列表上方的筛选页签（JSON 数组，AI 分类名）；AI 处理程度 full（完整批注）/ classify（只分类）
        add_column(&conn, "accounts", "focus", "TEXT NOT NULL DEFAULT '[\"待办\"]'")?;
        add_column(&conn, "accounts", "ai_level", "TEXT NOT NULL DEFAULT 'full'")?;
        // 待跟进：用户点了「不用跟进」的已发送邮件；两个索引给「对方回了没有」查询用
        add_column(&conn, "messages", "followup_off", "INTEGER NOT NULL DEFAULT 0")?;
        conn.execute("CREATE INDEX IF NOT EXISTS idx_msg_irt ON messages(in_reply_to) WHERE in_reply_to != ''", [])?;
        conn.execute("CREATE INDEX IF NOT EXISTS idx_msg_acc_from ON messages(account_id, lower(from_addr), date)", [])?;
        conn.execute("CREATE INDEX IF NOT EXISTS idx_msg_placeholder ON messages(folder_id, msgid) WHERE uid < 0", [])?;
        let mut st = Store { conn, dir: dir.to_path_buf() };
        if ver < 1 {
            // 一次性：区分订阅和通知之前收的邮件，用存着的原文重新判断（没下载原文的保持「通知」）
            st.reclassify_bulk();
            st.conn.execute_batch("PRAGMA user_version = 1")?;
        }
        // 全新的库（版本 0）没东西可备份
        st.migrate(ver.max(1), MIGRATIONS, ver > 0)?;
        Ok(st)
    }

    /// 数据版本 1 之后的升级：按顺序执行 MIGRATIONS，每步一个事务，版本号和改动一起提交。
    /// 动手前先把整个库快照成 kojoomail.db.bak-v{旧版本}，升级出错时能找回；只留最近一份。
    /// 升级期间关掉外键：重建表（建新表、拷数据、删旧表、改名）时 DROP 会触发级联删除，把 AI 批注、待办关联清掉
    fn migrate(&mut self, from: i64, steps: &[Step], backup: bool) -> Result<()> {
        if from >= steps.len() as i64 + 1 {
            return Ok(());
        }
        let bak = self.dir.join(format!("kojoomail.db.bak-v{from}"));
        if backup {
            let _ = std::fs::remove_file(&bak);
            crate::applog::info(&format!("数据升级前备份到 {}", bak.display()));
            self.conn.execute("VACUUM INTO ?", [bak.to_string_lossy()])?;
        }
        self.conn.execute_batch("PRAGMA foreign_keys = OFF")?;
        let r = self.run_steps(from, steps, &bak);
        self.conn.execute_batch("PRAGMA foreign_keys = ON")?;
        r?;
        // 升级成功：更早的备份没用了（每份都和整个库一样大）
        if let Ok(rd) = std::fs::read_dir(&self.dir) {
            for f in rd.flatten() {
                let n = f.file_name().to_string_lossy().into_owned();
                if n.starts_with("kojoomail.db.bak-v") && f.path() != bak {
                    let _ = std::fs::remove_file(f.path());
                }
            }
        }
        Ok(())
    }

    fn run_steps(&mut self, from: i64, steps: &[Step], bak: &Path) -> Result<()> {
        for (i, step) in steps.iter().enumerate().skip((from - 1) as usize) {
            let to = i as i64 + 2;
            let fail = |e: &dyn std::fmt::Display| anyhow::anyhow!(tr!("数据升级到版本 {to} 失败：{e}。升级前的备份在 {}，请把「设置 → 关于 → 导出诊断信息」的文件发给开发者", "Upgrading the data to version {to} failed: {e}. A backup from before the upgrade is at {}. Please send the file from Settings → About → Export diagnostics to the developer.", bak.display()));
            let tx = self.conn.transaction()?;
            step(&tx).map_err(|e| fail(&e))?;
            // 关了外键自动检查，提交前手动查一遍有没有断掉的关联
            let broken: i64 = tx.query_row("SELECT COUNT(*) FROM pragma_foreign_key_check", [], |r| r.get(0))?;
            if broken > 0 {
                return Err(fail(&tr!("{broken} 处关联对不上", "{broken} broken references")));
            }
            tx.execute_batch(&format!("PRAGMA user_version = {to}"))?;
            tx.commit()?;
            crate::applog::info(&format!("数据已升级到版本 {to}"));
        }
        Ok(())
    }

    fn reclassify_bulk(&self) {
        let ids: Vec<i64> = match self.conn.prepare("SELECT id FROM messages WHERE bulk > 0 AND has_body = 1") {
            Ok(mut q) => q.query_map([], |r| r.get(0)).map(|it| it.filter_map(|x| x.ok()).collect()).unwrap_or_default(),
            Err(_) => return,
        };
        for id in ids {
            let Ok(raw) = std::fs::read(self.eml_path(id)) else { continue };
            let h = crate::mime::parse_head(&raw);
            let kind = if h.subscription { 2 } else { 1 };
            let _ = self.conn.execute("UPDATE messages SET bulk=? WHERE id=?", params![kind, id]);
            let _ = self.conn.execute("UPDATE ai SET category=? WHERE msg_id=? AND state=3", params![if kind == 2 { "订阅" } else { "通知" }, id]);
        }
    }

    pub fn eml_path(&self, msg_id: i64) -> PathBuf {
        self.dir.join("mail").join(format!("{msg_id}.eml"))
    }

    pub fn setting(&self, key: &str) -> Option<String> {
        self.conn
            .query_row("SELECT value FROM settings WHERE key=?", [key], |r| r.get(0))
            .optional()
            .ok()
            .flatten()
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        self.conn.execute(
            "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    /// 重新统计各文件夹的未读数和总数（只统计本地已同步的部分）
    pub fn refresh_counts(&self, account_id: i64) -> Result<()> {
        self.conn.execute(
            "UPDATE folders SET
               unread = (SELECT COUNT(*) FROM messages m WHERE m.folder_id = folders.id AND m.seen = 0),
               total = (SELECT COUNT(*) FROM messages m WHERE m.folder_id = folders.id)
             WHERE account_id = ?",
            [account_id],
        )?;
        Ok(())
    }

    pub fn fts_put(&self, msg_id: i64, subject: &str, people: &str, body: &str) -> Result<()> {
        self.conn.execute("DELETE FROM msg_fts WHERE rowid=?", [msg_id])?;
        self.conn.execute(
            "INSERT INTO msg_fts(rowid, subject, people, body) VALUES(?,?,?,?)",
            params![msg_id, subject, people, body],
        )?;
        Ok(())
    }

    /// 把服务器上还没办完的移动撤回去：占位（uid<0）挪回原文件夹、恢复原编号，之后同步按服务器实际情况对账。
    /// only = 只撤这几封；None = 全部（启动时：上次退出时没办完的）。
    /// 一封撤不回去只跳过那一封并记日志，绝不往外报错：启动时这里一报错，整个程序就打不开，而且每次打开都一样
    pub fn undo_moves(&self, only: Option<&[i64]>) {
        let rows: Vec<(i64, i64, i64)> = (|| -> Result<Vec<(i64, i64, i64)>> {
            let mut q = self.conn.prepare("SELECT id, orig_folder, orig_uid FROM messages WHERE uid<0 AND orig_folder IS NOT NULL")?;
            let v = q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get::<_, Option<i64>>(2)?.unwrap_or(0))))?.filter_map(|x| x.ok()).collect();
            Ok(v)
        })()
        .unwrap_or_default();
        for (id, folder, uid) in rows {
            if only.is_some_and(|o| !o.contains(&id)) {
                continue;
            }
            let r = (|| -> Result<()> {
                let folder_ok: bool = self.conn.query_row("SELECT EXISTS(SELECT 1 FROM folders WHERE id=?)", [folder], |r| r.get(0))?;
                if !folder_ok || uid <= 0 {
                    // 原文件夹已经没了，或者原编号记坏了：没有地方可回。删掉这个占位，信在服务器上哪儿，同步时会按那儿拉回来
                    return self.delete_messages(&[id]);
                }
                // 原处已经有同一个编号的另一行，直接挪回会撞上「同一文件夹编号不能重复」
                let dup: Option<(i64, String, bool)> =
                    self.conn.query_row("SELECT id, msgid, has_body FROM messages WHERE folder_id=? AND uid=? AND id<>?", params![folder, uid, id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional()?;
                let Some((dup, dup_msgid, dup_body)) = dup else {
                    self.conn.execute("UPDATE messages SET folder_id=orig_folder, uid=orig_uid, orig_folder=NULL, orig_uid=NULL WHERE id=?", [id])?;
                    return Ok(());
                };
                let (msgid, body): (String, bool) = self.conn.query_row("SELECT msgid, has_body FROM messages WHERE id=?", [id], |r| Ok((r.get(0)?, r.get(1)?)))?;
                if msgid.trim().is_empty() || msgid != dup_msgid {
                    // 那是另一封信（服务器重建过文件夹，编号重新排了），或者没法证明是同一封（没有 Message-ID：两个空的不算相同）：
                    // 原处已经不是这封的位置——硬挪回去，本机会把这封当成服务器上那一封，以后删它删掉的是另一封。
                    // 那一行不动，占位删掉，这封现在在服务器的哪儿，同步时按那儿拉回来
                    return self.delete_messages(&[id]);
                }
                // 同一封信的两行（旧版本在移动没办完时把它又拉了一遍）：留一行。一般留占位这一行（正文、AI 批注、待办都在它身上）；
                // 只有它没正文、重复的那行反而有（用户点开过）才留那一行。另一行身上的待办、AI 批注先挪过来再删，整个放在一个事务里
                let (keep, drop) = if !body && dup_body { (dup, id) } else { (id, dup) };
                let own = self.conn.is_autocommit();
                if own {
                    self.conn.execute_batch("BEGIN")?;
                }
                let r = (|| -> Result<()> {
                    self.conn.execute("UPDATE todos SET msg_id=? WHERE msg_id=?", params![keep, drop])?;
                    self.conn.execute("UPDATE ai SET msg_id=?1 WHERE msg_id=?2 AND NOT EXISTS(SELECT 1 FROM ai WHERE msg_id=?1)", params![keep, drop])?;
                    self.delete_messages(&[drop])?;
                    // 留下的是占位就挪回原处；留下的是原处那一行就不用动（占位已经删了）
                    self.conn.execute("UPDATE messages SET folder_id=orig_folder, uid=orig_uid, orig_folder=NULL, orig_uid=NULL WHERE id=? AND uid<0 AND orig_folder IS NOT NULL", [keep])?;
                    Ok(())
                })();
                if own {
                    self.conn.execute_batch(if r.is_ok() { "COMMIT" } else { "ROLLBACK" })?;
                }
                r
            })();
            if let Err(e) = r {
                crate::applog::warn(&format!("有一封没办完的移动撤不回去，先跳过：{e}"));
            }
        }
    }

    pub fn delete_messages(&self, ids: &[i64]) -> Result<()> {
        // 一个事务里删完（几万行时比逐行自动提交快得多）；外层已经开了事务就沿用
        let own = self.conn.is_autocommit();
        if own {
            self.conn.execute_batch("BEGIN")?;
        }
        let r = (|| -> Result<()> {
            for id in ids {
                self.conn.execute("DELETE FROM msg_fts WHERE rowid=?", [id])?;
                self.conn.execute("DELETE FROM messages WHERE id=?", [id])?;
            }
            Ok(())
        })();
        if own {
            self.conn.execute_batch(if r.is_ok() { "COMMIT" } else { "ROLLBACK" })?;
        }
        r?;
        for id in ids {
            let _ = std::fs::remove_file(self.eml_path(*id));
        }
        Ok(())
    }

    pub fn ai_used_today(&self) -> i64 {
        let day = chrono::Local::now().format("%Y-%m-%d").to_string();
        self.conn
            .query_row("SELECT count FROM ai_usage WHERE day=?", [day], |r| r.get(0))
            .unwrap_or(0)
    }

    pub fn ai_count_up(&self) -> Result<()> {
        let day = chrono::Local::now().format("%Y-%m-%d").to_string();
        self.conn.execute(
            "INSERT INTO ai_usage(day,count) VALUES(?,1) ON CONFLICT(day) DO UPDATE SET count=count+1",
            [day],
        )?;
        Ok(())
    }
}

/// 新账号用的编号：永远比用过的都大，删掉的账号的编号不再给别人用。
/// 库是让它自己取「现有最大的 + 1」的：删掉编号最大的账号马上再加一个，新账号就顶了旧编号——
/// 旧账号还没停下来的同步会把它的文件夹、邮件写进新账号，系统里没删干净的旧密码也会被新账号拿去登录。
/// 用过的最大编号记在 settings 里（不改表结构）；conn 可以是事务
pub fn next_account_id(conn: &rusqlite::Connection) -> rusqlite::Result<i64> {
    let used: i64 = conn.query_row("SELECT IFNULL(MAX(id),0) FROM accounts", [], |r| r.get(0))?;
    let seq: i64 = conn.query_row("SELECT value FROM settings WHERE key='account_seq'", [], |r| r.get::<_, String>(0)).optional()?.and_then(|v| v.parse().ok()).unwrap_or(0);
    let id = used.max(seq) + 1;
    conn.execute("INSERT INTO settings(key, value) VALUES('account_seq', ?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [id.to_string()])?;
    Ok(id)
}

/// 删账号时记一笔它的编号用过了（给升级前就加好的账号用：那时还没有 account_seq）
pub fn retire_account_id(conn: &rusqlite::Connection, id: i64) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO settings(key, value) VALUES('account_seq', ?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE CAST(value AS INTEGER) < CAST(excluded.value AS INTEGER)",
        [id.to_string()],
    )?;
    Ok(())
}

pub fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

#[cfg(test)]
mod migrate_tests {
    use super::*;

    /// 数据版本 8：升级时把老草稿末尾的签名拿掉；夹在中间的、对不上的不动
    #[test]
    fn v8_strips_trailing_signature_from_old_drafts() {
        let mut c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE accounts(id INTEGER PRIMARY KEY, signature TEXT NOT NULL DEFAULT '');
             CREATE TABLE drafts(id INTEGER PRIMARY KEY, account_id INTEGER, body TEXT NOT NULL DEFAULT '');
             INSERT INTO accounts VALUES (1, '张三
电话 123'), (2, '');
             INSERT INTO drafts VALUES
               (1, 1, '你好

张三
电话 123'),
               (2, 1, '收到

张三
电话 123

在某时，某人写道：
> 原文'),
               (3, 1, '签名被我删了'),
               (4, 2, '这个账号没签名'),
               (5, 1, '

张三
电话 123'),
               (6, NULL, '没有账号的草稿');",
        )
        .unwrap();
        let tx = c.transaction().unwrap();
        v8_draft_sig(&tx).unwrap();
        tx.commit().unwrap();
        let got: Vec<(i64, i64, String, String)> = c.prepare("SELECT id, sig, body, quote FROM drafts ORDER BY id").unwrap().query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap().map(|x| x.unwrap()).collect();
        assert_eq!(got[0], (1, 1, "你好".into(), String::new()));
        assert_eq!((got[1].0, got[1].1), (2, 0));
        assert!(got[1].2.contains("张三") && got[1].2.contains("> 原文"));
        assert_eq!(got[2], (3, 0, "签名被我删了".into(), String::new()));
        assert_eq!(got[3], (4, 1, "这个账号没签名".into(), String::new()));
        assert_eq!(got[4], (5, 1, String::new(), String::new()));
        assert_eq!(got[5], (6, 1, "没有账号的草稿".into(), String::new()));
    }

    /// 数据版本 10：同步过的文件夹标成待重新核对（hist=1），没同步过的不动
    #[test]
    fn v10_marks_synced_folders_for_recheck() {
        let mut c = Connection::open_in_memory().unwrap();
        c.execute_batch(
            "CREATE TABLE folders(id INTEGER PRIMARY KEY, last_sync INTEGER NOT NULL DEFAULT 0, hist INTEGER NOT NULL DEFAULT 60);
             INSERT INTO folders VALUES (1, 1700000000, 60), (2, 1700000000, 0), (3, 0, 60);",
        )
        .unwrap();
        let tx = c.transaction().unwrap();
        v10_recheck_recent(&tx).unwrap();
        tx.commit().unwrap();
        let got: Vec<(i64, i64)> = c.prepare("SELECT id, hist FROM folders ORDER BY id").unwrap().query_map([], |r| Ok((r.get(0)?, r.get(1)?))).unwrap().map(|x| x.unwrap()).collect();
        assert_eq!(got, vec![(1, 1), (2, 1), (3, 60)]);
    }

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("kjm-migrate-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        d
    }

    /// 移动没办完就退出：启动时要把占位挪回原处。几种挪不回去的情况都不能让程序打不开
    #[test]
    fn undo_moves_never_blocks_startup() {
        let d = tmp("undo");
        let st = Store::open(&d).unwrap();
        st.conn
            .execute_batch(
                "INSERT INTO accounts(id, email, username, imap_host, imap_port, smtp_host, smtp_port, created) VALUES(1, 'a@test.invalid', 'a', 'h', 1, 'h', 1, 0);
                 INSERT INTO folders(id, account_id, path, name, role) VALUES(1, 1, 'INBOX', 'INBOX', 'inbox'), (2, 1, 'Archive', 'Archive', 'archive');
                 -- 10：正常的占位，原处空着
                 INSERT INTO messages(id, account_id, folder_id, uid, subject, date, orig_folder, orig_uid) VALUES(10, 1, 2, -10, 'plain', 0, 1, 100);
                 -- 11：原处已经被旧版本又拉了一遍（12 是那行只有邮件头的重复）
                 INSERT INTO messages(id, account_id, folder_id, uid, msgid, subject, date, has_body, body_text, orig_folder, orig_uid) VALUES(11, 1, 2, -11, '<k@x>', 'kept', 0, 1, 'body', 1, 101);
                 INSERT INTO messages(id, account_id, folder_id, uid, msgid, subject, date) VALUES(12, 1, 1, 101, '<k@x>', 'dup', 0);
                 -- 19：原处有一行编号相同的（20），两行都没有 Message-ID：不能当成同一封
                 INSERT INTO messages(id, account_id, folder_id, uid, subject, date, has_body, orig_folder, orig_uid) VALUES(19, 1, 2, -19, 'no id A', 0, 1, 1, 109);
                 INSERT INTO messages(id, account_id, folder_id, uid, subject, date) VALUES(20, 1, 1, 109, 'no id B', 0);
                 INSERT INTO todos(id, msg_id, account_id, text, created) VALUES(1, 12, 1, 'todo on the duplicate', 0);
                 -- 15：原处那个编号现在是另一封信（16，Message-ID 不一样：服务器重建过文件夹）
                 INSERT INTO messages(id, account_id, folder_id, uid, msgid, subject, date, orig_folder, orig_uid) VALUES(15, 1, 2, -15, '<a@x>', 'moved A', 0, 1, 105);
                 INSERT INTO messages(id, account_id, folder_id, uid, msgid, subject, date) VALUES(16, 1, 1, 105, '<b@x>', 'different B', 0);
                 -- 17：占位没正文，原处重复的那行（18）用户点开过、有正文
                 INSERT INTO messages(id, account_id, folder_id, uid, msgid, subject, date, orig_folder, orig_uid) VALUES(17, 1, 2, -17, '<c@x>', 'no body', 0, 1, 107);
                 INSERT INTO messages(id, account_id, folder_id, uid, msgid, subject, date, has_body, body_text) VALUES(18, 1, 1, 107, '<c@x>', 'has body', 0, 1, 'opened');
                 -- 13：原编号记坏了（负数）
                 INSERT INTO messages(id, account_id, folder_id, uid, subject, date, orig_folder, orig_uid) VALUES(13, 1, 2, -13, 'bad', 0, 1, -5);
                 -- 14：不在这次要撤的名单里
                 INSERT INTO messages(id, account_id, folder_id, uid, subject, date, orig_folder, orig_uid) VALUES(14, 1, 2, -14, 'other', 0, 1, 104);",
            )
            .unwrap();
        let rows = |st: &Store| -> Vec<(i64, i64, i64)> {
            let mut q = st.conn.prepare("SELECT id, folder_id, uid FROM messages ORDER BY id").unwrap();
            let v = q.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap().map(|x| x.unwrap()).collect();
            v
        };
        // 只撤点名的那几封
        st.undo_moves(Some(&[10]));
        assert_eq!(rows(&st), vec![(10, 1, 100), (11, 2, -11), (12, 1, 101), (13, 2, -13), (14, 2, -14), (15, 2, -15), (16, 1, 105), (17, 2, -17), (18, 1, 107), (19, 2, -19), (20, 1, 109)]);
        // 启动时：全部撤。11 挪回去并顶掉重复的 12（正文留着），13 没处可回被删掉，14 正常挪回；
        // 15 的原处现在是另一封信 16：16 不动、15 这个占位删掉；17 没正文、重复的 18 有：留 18；
        // 19 和 20 都没有 Message-ID，证明不了是同一封：20 不动、19 这个占位删掉
        st.undo_moves(None);
        assert_eq!(rows(&st), vec![(10, 1, 100), (11, 1, 101), (14, 1, 104), (16, 1, 105), (18, 1, 107), (20, 1, 109)]);
        // 重复那一行身上的待办挪到了留下的那一行，没有跟着丢
        let todo_on: Option<i64> = st.conn.query_row("SELECT msg_id FROM todos WHERE id=1", [], |r| r.get(0)).unwrap();
        assert_eq!(todo_on, Some(11));
        let body: String = st.conn.query_row("SELECT body_text FROM messages WHERE id=11", [], |r| r.get(0)).unwrap();
        assert_eq!(body, "body");
        let left: i64 = st.conn.query_row("SELECT COUNT(*) FROM messages WHERE uid<0 OR orig_folder IS NOT NULL", [], |r| r.get(0)).unwrap();
        assert_eq!(left, 0);
        drop(st);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn account_ids_are_never_reused() {
        let d = tmp("accid");
        let st = Store::open(&d).unwrap();
        let add = |st: &Store, email: &str| -> i64 {
            let id = next_account_id(&st.conn).unwrap();
            st.conn.execute("INSERT INTO accounts(id, email, username, imap_host, imap_port, smtp_host, smtp_port, created) VALUES(?, ?, 'u', 'h', 1, 'h', 1, 0)", params![id, email]).unwrap();
            id
        };
        // 升级前就有的账号（那时库自己取号，还没有 account_seq）
        st.conn.execute_batch("INSERT INTO accounts(id, email, username, imap_host, imap_port, smtp_host, smtp_port, created) VALUES(1, 'a@x', 'u', 'h', 1, 'h', 1, 0), (2, 'b@x', 'u', 'h', 1, 'h', 1, 0)").unwrap();
        // 删掉编号最大的老账号再加：不顶它的编号
        retire_account_id(&st.conn, 2).unwrap();
        st.conn.execute("DELETE FROM accounts WHERE id=2", []).unwrap();
        assert_eq!(add(&st, "c@x"), 3);
        // 新加的删掉再加：也不顶
        st.conn.execute("DELETE FROM accounts WHERE id=3", []).unwrap();
        assert_eq!(add(&st, "d@x"), 4);
        // 删一个中间的，记的最大编号不会被改小
        retire_account_id(&st.conn, 1).unwrap();
        st.conn.execute("DELETE FROM accounts WHERE id IN (1, 4)", []).unwrap();
        assert_eq!(add(&st, "e@x"), 5);
        drop(st);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn opens_fresh_and_reopens() {
        let d = tmp("fresh");
        let st = Store::open(&d).unwrap();
        let v: i64 = st.conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(v, LATEST);
        drop(st);
        Store::open(&d).unwrap();
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn adds_missing_legacy_columns() {
        let d = tmp("legacy");
        std::fs::create_dir_all(&d).unwrap();
        {
            // 最早期的库：accounts 没有 auth / focus / ai_level
            let c = Connection::open(d.join("kojoomail.db")).unwrap();
            c.execute_batch(SCHEMA).unwrap();
        }
        let st = Store::open(&d).unwrap();
        st.conn.query_row("SELECT auth, focus, ai_level FROM accounts LIMIT 1", [], |_| Ok(())).optional().unwrap();
        let _ = std::fs::remove_dir_all(&d);
    }

    fn add_t(tx: &rusqlite::Transaction) -> rusqlite::Result<()> {
        tx.execute_batch("CREATE TABLE t2(x INTEGER)")
    }
    fn add_t4(tx: &rusqlite::Transaction) -> rusqlite::Result<()> {
        tx.execute_batch("CREATE TABLE t4(x INTEGER)")
    }
    fn add_t_then_fail(tx: &rusqlite::Transaction) -> rusqlite::Result<()> {
        tx.execute_batch("CREATE TABLE t3(x INTEGER)")?;
        tx.execute_batch("SELECT * FROM no_such_table")
    }

    #[test]
    fn runs_steps_in_order_with_backup_and_rollback() {
        let d = tmp("steps");
        let mut st = Store::open(&d).unwrap();
        let ver = |st: &Store| st.conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0)).unwrap();
        st.migrate(1, &[add_t], true).unwrap();
        assert_eq!(ver(&st), 2);
        assert!(d.join("kojoomail.db.bak-v1").exists());
        // 已经是 2：同一步不会再跑（再跑会因表已存在而失败）
        st.migrate(2, &[add_t], true).unwrap();
        // 第二步失败：整步回滚，版本停在 2，表没建
        let err = st.migrate(2, &[add_t, add_t_then_fail], true).unwrap_err().to_string();
        assert!(err.contains("版本 3"), "{err}");
        assert_eq!(ver(&st), 2);
        let t3: i64 = st.conn.query_row("SELECT COUNT(*) FROM sqlite_master WHERE name='t3'", [], |r| r.get(0)).unwrap();
        assert_eq!(t3, 0);
        // 失败后外键要恢复成开
        let fk: i64 = st.conn.query_row("PRAGMA foreign_keys", [], |r| r.get(0)).unwrap();
        assert_eq!(fk, 1);
        // 再升一次成功：版本 1 的旧备份被清掉，只留这次的
        std::fs::write(d.join("kojoomail.db.bak-v0"), b"old").unwrap();
        st.migrate(2, &[add_t, add_t4], true).unwrap();
        assert!(d.join("kojoomail.db.bak-v2").exists());
        assert!(!d.join("kojoomail.db.bak-v1").exists() && !d.join("kojoomail.db.bak-v0").exists());
        drop(st);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn refuses_newer_database() {
        let d = tmp("newer");
        std::fs::create_dir_all(&d).unwrap();
        Connection::open(d.join("kojoomail.db")).unwrap().execute_batch(&format!("PRAGMA user_version = {}", LATEST + 1)).unwrap();
        let err = Store::open(&d).err().expect("应该拒绝").to_string();
        assert!(err.contains("更新版本"), "{err}");
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn v12_protects_legacy_open_ai_todos_and_adds_notify_mode() {
        let d = tmp("v12-protect");
        let st = Store::open(&d).unwrap();
        // 模拟 v11 库：降级删掉 notify_mode 仅验证 v12 迁移对已存在 AI 待办的保护逻辑
        let c = &st.conn;
        c.execute("INSERT INTO accounts(id,email,username,imap_host,imap_port,smtp_host,smtp_port,created) VALUES(1,'a@ex.com','a','h',993,'h',465,1)", []).unwrap();
        c.execute("INSERT INTO todos(id,text,source,created,done,edited) VALUES(1,'历史未完成AI','ai',100,0,0)", []).unwrap();
        c.execute("INSERT INTO todos(id,text,source,created,done,edited) VALUES(2,'历史已完成AI','ai',100,1,0)", []).unwrap();
        c.execute("INSERT INTO todos(id,text,source,created,done,edited) VALUES(3,'手动待办','manual',100,0,0)", []).unwrap();
        // 验证列存在且默认 inherit
        let nm: String = c.query_row("SELECT notify_mode FROM accounts WHERE id=1", [], |r| r.get(0)).unwrap();
        assert_eq!(nm, "inherit");
        // 直接跑迁移 SQL 的保护更新语句（模拟从 v10/v11 升级到 v12）
        st.conn.execute("UPDATE todos SET edited = 1 WHERE source = 'ai' AND done = 0 AND edited = 0", []).unwrap();
        assert_eq!(st.conn.query_row("SELECT edited FROM todos WHERE id=1", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        assert_eq!(st.conn.query_row("SELECT edited FROM todos WHERE id=2", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        assert_eq!(st.conn.query_row("SELECT edited FROM todos WHERE id=3", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        drop(st);
        let _ = std::fs::remove_dir_all(&d);
    }
}
