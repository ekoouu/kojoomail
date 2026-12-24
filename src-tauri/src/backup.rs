//! 加密配置备份导入导出（#21）：
//! AES-256-CBC (PKCS#7) + HMAC-SHA256 (Encrypt-then-MAC，常量时间校验) + PBKDF2-HMAC-SHA256 (100,000 次)。
//! 仅复用 Cargo.lock 中已有的纯 Rust 密码学依赖，不引入新下载。

use crate::settings::{self, Settings};
use crate::store::now;
use crate::{mailbox, secret, Ctx};
use aes::cipher::{block_padding::Pkcs7, BlockDecryptMut, BlockEncryptMut, KeyIvInit};
use anyhow::{anyhow, bail, Result};
use base64::Engine;
use hmac::{Hmac, Mac};
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use tauri::{Emitter, State};

type HmacSha256 = Hmac<Sha256>;
type Aes256CbcEnc = cbc::Encryptor<aes::Aes256>;
type Aes256CbcDec = cbc::Decryptor<aes::Aes256>;

const MAGIC: &str = "KJM-BACKUP";
const VERSION: u32 = 1;
const KDF_NAME: &str = "pbkdf2-hmac-sha256";
const DEFAULT_ITER: u32 = 100_000;
const MIN_ITER: u32 = 10_000;
const MAX_ITER: u32 = 2_000_000;
const MIN_PASSWORD_CHARS: usize = 6;
const MAX_BACKUP_BYTES: u64 = 32 * 1024 * 1024;

type Res<T> = Result<T, String>;

#[derive(Serialize, Deserialize)]
struct Envelope {
    magic: String,
    v: u32,
    kdf: String,
    iter: u32,
    salt: String,
    iv: String,
    ct: String,
    mac: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BackupAccount {
    pub email: String,
    #[serde(default)]
    pub display_name: String,
    #[serde(default)]
    pub label: String,
    #[serde(default = "default_color")]
    pub color: String,
    #[serde(default = "default_provider")]
    pub provider: String,
    pub username: String,
    pub imap_host: String,
    pub imap_port: i64,
    #[serde(default = "default_true")]
    pub imap_tls: bool,
    pub smtp_host: String,
    pub smtp_port: i64,
    #[serde(default = "default_true")]
    pub smtp_tls: bool,
    #[serde(default = "default_true")]
    pub save_sent: bool,
    #[serde(default = "default_true")]
    pub ai_allowed: bool,
    #[serde(default)]
    pub signature: String,
    #[serde(default)]
    pub sort: i64,
    #[serde(default = "default_auth")]
    pub auth: String,
    #[serde(default = "default_focus")]
    pub focus: String,
    #[serde(default = "default_ai_level")]
    pub ai_level: String,
    #[serde(default = "default_history")]
    pub history: i64,
    #[serde(default = "default_proxy_mode")]
    pub proxy_mode: String,
    #[serde(default)]
    pub proxy_addr: String,
    #[serde(default = "default_notify_mode")]
    pub notify_mode: String,
}

fn default_color() -> String { "#1B4A80".into() }
fn default_provider() -> String { "imap".into() }
fn default_true() -> bool { true }
fn default_auth() -> String { "password".into() }
fn default_focus() -> String { "[\"待办\"]".into() }
fn default_ai_level() -> String { "full".into() }
fn default_history() -> i64 { 60 }
fn default_proxy_mode() -> String { "global".into() }
fn default_notify_mode() -> String { "inherit".into() }

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BackupRule {
    #[serde(default)]
    pub name: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub sort: i64,
    #[serde(default)]
    pub account_email: Option<String>,
    #[serde(default = "default_true")]
    pub match_all: bool,
    #[serde(default = "default_arr")]
    pub conds_json: String,
    #[serde(default = "default_arr")]
    pub actions_json: String,
    #[serde(default)]
    pub stop: bool,
}

fn default_arr() -> String { "[]".into() }

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BackupInvoiceProject {
    pub name: String,
    #[serde(default)]
    pub buyer: Option<String>,
    #[serde(default)]
    pub seller: Option<String>,
    #[serde(default)]
    pub account_emails: Vec<String>,
    #[serde(default)]
    pub date_from: String,
    #[serde(default)]
    pub date_to: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct BackupSecrets {
    /// 只有一家模型服务的老版本存的那一把；现在是 default 那一家的（照样写，老版本导入还认得）
    #[serde(default)]
    pub ai_key: Option<String>,
    /// 每家模型服务的密钥：服务 id → 密钥
    #[serde(default)]
    pub ai_keys: HashMap<String, String>,
    #[serde(default)]
    pub accounts: HashMap<String, String>,
    /// 用户自备（BYOC）Google 客户端对应的 Client Secret
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub google_oauth_secret: Option<String>,
    /// 全局自定义代理账密（JSON 编码，仅存系统凭据库）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global_proxy_auth: Option<String>,
    /// 分账号自定义代理账密：邮箱地址(小写) → 编码后的账密
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub account_proxy_auths: HashMap<String, String>,
}

impl BackupSecrets {
    fn any(&self) -> bool {
        self.ai_key.as_deref().is_some_and(|k| !k.is_empty())
            || self.ai_keys.values().any(|k| !k.is_empty())
            || !self.accounts.is_empty()
            || self.google_oauth_secret.as_deref().is_some_and(|k| !k.is_empty())
            || self.global_proxy_auth.as_deref().is_some_and(|k| !k.is_empty())
            || self.account_proxy_auths.values().any(|k| !k.is_empty())
    }

    /// 备份里每家模型服务的密钥（老备份的那一把算 default 的）
    fn ai_by_id(&self) -> HashMap<String, String> {
        let mut m: HashMap<String, String> = self.ai_keys.iter().map(|(k, v)| (k.clone(), v.trim().to_string())).filter(|(_, v)| !v.is_empty()).collect();
        if let Some(k) = self.ai_key.as_deref().map(str::trim).filter(|k| !k.is_empty()) {
            m.entry(settings::AI_DEFAULT_ID.into()).or_insert_with(|| k.to_string());
        }
        m
    }
}

/// 备份里的密钥要不要放回这台电脑上的这一家：id 对得上、接口（协议 + 主机 + 端口）也是同一个才放（密钥不能发给别的地址）
fn ai_key_fits(cur: &[settings::AiService], bak: &[settings::AiService], id: &str) -> bool {
    match (cur.iter().find(|x| x.id == id), bak.iter().find(|x| x.id == id)) {
        (Some(c), Some(b)) => !c.origin().is_empty() && c.origin() == b.origin(),
        _ => false,
    }
}

/// 设置换成备份里的那份时，每家「密钥是给哪个接口存的」怎么定：备份自己说的不算数（那是另一台电脑上的情况）。
/// 这台电脑上原来就有这一家、接口没变、密钥也对得上的，照旧；其余一律清空——
/// 凭据库里就算留着同名的旧密钥（重装前的、别家的）也不会被拿来用，等从备份放回密钥或用户重新填了才算有
fn import_key_origins(old: &[settings::AiService], new: &mut [settings::AiService]) {
    for n in new {
        let kept = old.iter().any(|o| o.id == n.id && o.key_fits() && o.origin() == n.origin());
        n.key_origin = if kept { n.origin() } else { String::new() };
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct BackupPayload {
    pub exported_at: i64,
    #[serde(default)]
    pub app_version: String,
    #[serde(default)]
    pub settings: Option<Settings>,
    #[serde(default)]
    pub default_account_email: Option<String>,
    #[serde(default)]
    pub accounts: Vec<BackupAccount>,
    #[serde(default)]
    pub rules: Vec<BackupRule>,
    #[serde(default)]
    pub invoice_projects: Vec<BackupInvoiceProject>,
    #[serde(default)]
    pub secrets: Option<BackupSecrets>,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BackupSummary {
    pub accounts: usize,
    pub existing_accounts: usize,
    pub rules: usize,
    pub invoice_projects: usize,
    pub has_settings: bool,
    pub has_secrets: bool,
    pub exported_at: i64,
    pub app_version: String,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ImportBackupOut {
    pub accounts_added: usize,
    pub accounts_skipped: usize,
    pub rules_added: usize,
    pub invoice_projects_added: usize,
    pub settings_applied: bool,
    pub secrets_restored: usize,
    pub secret_warnings: usize,
}

/// 标准 RFC 2898 PBKDF2-HMAC-SHA256
pub(crate) fn pbkdf2_hmac_sha256(password: &[u8], salt: &[u8], iter: u32, out: &mut [u8]) {
    let mut block_idx = 1u32;
    for chunk in out.chunks_mut(32) {
        let mut mac = <HmacSha256 as Mac>::new_from_slice(password).expect("HMAC accepts any key length");
        mac.update(salt);
        mac.update(&block_idx.to_be_bytes());
        let mut u: [u8; 32] = mac.finalize().into_bytes().into();
        let mut t = u;
        for _ in 1..iter {
            let mut m = <HmacSha256 as Mac>::new_from_slice(password).expect("HMAC accepts any key length");
            m.update(&u);
            u = m.finalize().into_bytes().into();
            for i in 0..32 {
                t[i] ^= u[i];
            }
        }
        chunk.copy_from_slice(&t[..chunk.len()]);
        block_idx = block_idx.wrapping_add(1);
    }
}

fn new_mac(mac_key: &[u8], v: u32, kdf: &str, iter: u32, salt: &[u8], iv: &[u8], ct: &[u8]) -> HmacSha256 {
    let mut m = <HmacSha256 as Mac>::new_from_slice(mac_key).expect("HMAC accepts any key length");
    m.update(MAGIC.as_bytes());
    m.update(&[0u8]);
    m.update(&v.to_be_bytes());
    m.update(kdf.as_bytes());
    m.update(&[0u8]);
    m.update(&iter.to_be_bytes());
    m.update(salt);
    m.update(iv);
    m.update(ct);
    m
}

fn write_private(path: &str, bytes: &[u8]) -> Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
        f.write_all(bytes)?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, bytes)?;
        Ok(())
    }
}

pub(crate) fn seal(payload: &BackupPayload, password: &str, iter: u32) -> Result<Vec<u8>> {
    if password.chars().count() < MIN_PASSWORD_CHARS {
        bail!(tr!("备份密码至少需要 6 个字符", "Backup password must be at least 6 characters"));
    }
    let mut plain = serde_json::to_vec(payload)?;
    let mut salt = [0u8; 16];
    let mut iv = [0u8; 16];
    getrandom::fill(&mut salt).map_err(|e| anyhow!("random salt failed: {e}"))?;
    getrandom::fill(&mut iv).map_err(|e| anyhow!("random iv failed: {e}"))?;
    let mut keys = [0u8; 64];
    pbkdf2_hmac_sha256(password.as_bytes(), &salt, iter, &mut keys);
    let (enc_key, mac_key) = keys.split_at(32);
    let ct = Aes256CbcEnc::new_from_slices(enc_key, &iv)
        .map_err(|e| anyhow!("{e}"))?
        .encrypt_padded_vec_mut::<Pkcs7>(&plain);
    let tag: [u8; 32] = new_mac(mac_key, VERSION, KDF_NAME, iter, &salt, &iv, &ct).finalize().into_bytes().into();
    keys.fill(0);
    plain.fill(0);
    let b64 = base64::engine::general_purpose::STANDARD;
    let env = Envelope {
        magic: MAGIC.into(),
        v: VERSION,
        kdf: KDF_NAME.into(),
        iter,
        salt: b64.encode(salt),
        iv: b64.encode(iv),
        ct: b64.encode(ct),
        mac: b64.encode(tag),
    };
    Ok(serde_json::to_vec_pretty(&env)?)
}

pub(crate) fn open(raw: &[u8], password: &str) -> Result<BackupPayload> {
    if password.is_empty() {
        bail!(tr!("请输入备份密码", "Enter the backup password"));
    }
    let env: Envelope = serde_json::from_slice(raw)
        .map_err(|_| anyhow!(tr!("这不是有效的 Kojoo Mail 备份文件", "This isn't a valid Kojoo Mail backup file")))?;
    if env.magic != MAGIC || env.kdf != KDF_NAME {
        bail!(tr!("这不是有效的 Kojoo Mail 备份文件", "This isn't a valid Kojoo Mail backup file"));
    }
    if env.v != VERSION {
        bail!(tr!("备份文件版本不受支持（v{}），请升级 Kojoo Mail", "Unsupported backup version (v{}). Please update Kojoo Mail.", env.v));
    }
    if !(MIN_ITER..=MAX_ITER).contains(&env.iter) {
        bail!(tr!("备份文件参数异常，已拒绝读取", "Backup file parameters are invalid"));
    }
    let b64 = base64::engine::general_purpose::STANDARD;
    let salt = b64.decode(env.salt.trim()).map_err(|_| anyhow!(tr!("备份文件已损坏", "Backup file is corrupted")))?;
    let iv = b64.decode(env.iv.trim()).map_err(|_| anyhow!(tr!("备份文件已损坏", "Backup file is corrupted")))?;
    let ct = b64.decode(env.ct.trim()).map_err(|_| anyhow!(tr!("备份文件已损坏", "Backup file is corrupted")))?;
    let tag = b64.decode(env.mac.trim()).map_err(|_| anyhow!(tr!("备份文件已损坏", "Backup file is corrupted")))?;
    if salt.len() != 16 || iv.len() != 16 || ct.is_empty() || ct.len() % 16 != 0 || tag.len() != 32 {
        bail!(tr!("备份文件已损坏", "Backup file is corrupted"));
    }
    let mut keys = [0u8; 64];
    pbkdf2_hmac_sha256(password.as_bytes(), &salt, env.iter, &mut keys);
    let (enc_key, mac_key) = keys.split_at(32);
    // 先常量时间校验 MAC，再解密（防填充预言攻击与篡改）
    let verify = new_mac(mac_key, env.v, &env.kdf, env.iter, &salt, &iv, &ct).verify_slice(&tag);
    if verify.is_err() {
        keys.fill(0);
        bail!(tr!("密码不正确，或备份文件已被篡改", "Wrong password, or the backup file has been modified"));
    }
    let plain_res = Aes256CbcDec::new_from_slices(enc_key, &iv)
        .map_err(|e| anyhow!("{e}"))
        .and_then(|dec| {
            dec.decrypt_padded_vec_mut::<Pkcs7>(&ct)
                .map_err(|_| anyhow!(tr!("解密失败：密码不正确或文件已损坏", "Decryption failed: wrong password or corrupted file")))
        });
    keys.fill(0);
    let mut plain = plain_res?;
    let parsed = serde_json::from_slice(&plain).map_err(|_| anyhow!(tr!("备份内容格式损坏", "Backup payload is corrupted")));
    plain.fill(0);
    parsed
}

fn read_backup_file(path: &str, password: &str) -> Result<BackupPayload> {
    use std::io::Read;
    let p = Path::new(path.trim());
    let fh = std::fs::File::open(p).map_err(|e| anyhow!(tr!("打不开备份文件：{e}", "Can't open backup file: {e}")))?;
    let mut raw = Vec::new();
    fh.take(MAX_BACKUP_BYTES + 1)
        .read_to_end(&mut raw)
        .map_err(|e| anyhow!(tr!("读取备份文件失败：{e}", "Couldn't read backup file: {e}")))?;
    if raw.is_empty() || raw.len() as u64 > MAX_BACKUP_BYTES {
        bail!(tr!("备份文件大小异常（上限 32 MB）", "Backup file size is invalid (max 32 MB)"));
    }
    open(&raw, password)
}

fn collect_payload(conn: &Connection, st_settings: Settings) -> Result<(BackupPayload, Vec<(i64, String)>)> {
    let mut id_to_email: HashMap<i64, String> = HashMap::new();
    let mut acc_ids: Vec<(i64, String)> = vec![];
    let accounts: Vec<BackupAccount> = {
        let mut q = conn.prepare(
            "SELECT id, email, display_name, label, color, provider, username, imap_host, imap_port, imap_tls,
                    smtp_host, smtp_port, smtp_tls, save_sent, ai_allowed, signature, sort, auth, focus, ai_level, history,
                    proxy_mode, proxy_addr, notify_mode
             FROM accounts ORDER BY sort, id",
        )?;
        let rows = q.query_map([], |r| {
            let id: i64 = r.get(0)?;
            let email: String = r.get(1)?;
            Ok((
                id,
                BackupAccount {
                    email,
                    display_name: r.get(2)?,
                    label: r.get(3)?,
                    color: r.get(4)?,
                    provider: r.get(5)?,
                    username: r.get(6)?,
                    imap_host: r.get(7)?,
                    imap_port: r.get(8)?,
                    imap_tls: r.get(9)?,
                    smtp_host: r.get(10)?,
                    smtp_port: r.get(11)?,
                    smtp_tls: r.get(12)?,
                    save_sent: r.get(13)?,
                    ai_allowed: r.get(14)?,
                    signature: r.get(15)?,
                    sort: r.get(16)?,
                    auth: r.get(17)?,
                    focus: r.get(18)?,
                    ai_level: r.get(19)?,
                    history: r.get(20)?,
                    proxy_mode: r.get(21)?,
                    proxy_addr: r.get(22)?,
                    notify_mode: r.get(23)?,
                },
            ))
        })?;
        let mut out = vec![];
        for row in rows {
            let (id, a) = row?;
            let lower = a.email.trim().to_lowercase();
            id_to_email.insert(id, lower.clone());
            acc_ids.push((id, lower));
            out.push(a);
        }
        out
    };
    let rules: Vec<BackupRule> = {
        let mut q = conn.prepare("SELECT name, enabled, sort, account_id, match_all, conds_json, actions_json, stop FROM rules ORDER BY sort, id")?;
        let rows = q.query_map([], |r| {
            let aid: Option<i64> = r.get(3)?;
            Ok(BackupRule {
                name: r.get(0)?,
                enabled: r.get(1)?,
                sort: r.get(2)?,
                account_email: aid.and_then(|id| id_to_email.get(&id).cloned()),
                match_all: r.get(4)?,
                conds_json: r.get(5)?,
                actions_json: r.get(6)?,
                stop: r.get(7)?,
            })
        })?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    let invoice_projects: Vec<BackupInvoiceProject> = {
        let mut q = conn.prepare("SELECT name, buyer, seller, accounts_json, date_from, date_to FROM invoice_projects ORDER BY id")?;
        let rows = q.query_map([], |r| {
            let accs_raw: String = r.get(3)?;
            let ids: Vec<i64> = serde_json::from_str(&accs_raw).unwrap_or_default();
            let account_emails: Vec<String> = ids.into_iter().filter_map(|id| id_to_email.get(&id).cloned()).collect();
            Ok(BackupInvoiceProject {
                name: r.get(0)?,
                buyer: r.get(1)?,
                seller: r.get(2)?,
                account_emails,
                date_from: r.get(4)?,
                date_to: r.get(5)?,
            })
        })?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    let default_account_email = st_settings.default_account.and_then(|id| id_to_email.get(&id).cloned());
    let mut clean_settings = st_settings;
    clean_settings.default_account = None;
    // 导出前强制净化全局与分账号代理地址：绝不把旧版残留的 user:pass@host:port 带入备份（即便用户未勾选「包含密码」）
    if clean_settings.proxy_mode == "custom" {
        clean_settings.proxy_addr = crate::net::clean_addr(&clean_settings.proxy_addr).unwrap_or_default();
    } else {
        clean_settings.proxy_addr.clear();
    }
    let accounts: Vec<BackupAccount> = accounts
        .into_iter()
        .map(|mut a| {
            if a.proxy_mode == "custom" {
                a.proxy_addr = crate::net::clean_addr(&a.proxy_addr).unwrap_or_default();
            } else {
                a.proxy_addr.clear();
            }
            a
        })
        .collect();
    // 给老版本看的那五项不进备份：老版本导入时只换地址、不换密钥，会带着它本机的旧密钥去问备份里的地址。
    // 清空后老版本导入得到的是「没配 AI」，要用户自己重填；新版本导入用的是 ai_services，不受影响
    clean_settings.ai_provider.clear();
    clean_settings.ai_base.clear();
    clean_settings.ai_model.clear();
    clean_settings.ai_model_fine.clear();
    clean_settings.ai_model_backup.clear();
    let payload = BackupPayload {
        exported_at: now(),
        app_version: env!("CARGO_PKG_VERSION").into(),
        settings: Some(clean_settings),
        default_account_email,
        accounts,
        rules,
        invoice_projects,
        secrets: None,
    };
    Ok((payload, acc_ids))
}

fn summarize(conn: &Connection, p: &BackupPayload) -> BackupSummary {
    let existing: HashSet<String> = conn
        .prepare("SELECT lower(email) FROM accounts")
        .and_then(|mut q| {
            let v: HashSet<String> = q.query_map([], |r| r.get(0))?.filter_map(|x| x.ok()).collect();
            Ok(v)
        })
        .unwrap_or_default();
    let existing_accounts = p.accounts.iter().filter(|a| existing.contains(&a.email.trim().to_lowercase())).count();
    let has_secrets = p.secrets.as_ref().is_some_and(BackupSecrets::any);
    BackupSummary {
        accounts: p.accounts.len(),
        existing_accounts,
        rules: p.rules.len(),
        invoice_projects: p.invoice_projects.len(),
        has_settings: p.settings.is_some(),
        has_secrets,
        exported_at: p.exported_at,
        app_version: p.app_version.clone(),
    }
}

struct DbImportRes {
    added_accounts: Vec<(i64, String)>,
    accounts_skipped: usize,
    rules_added: usize,
    invoice_projects_added: usize,
    settings_applied: bool,
}

/// 在单个 SQLite 事务内导入配置，保留已有账号不覆盖，并按邮箱地址重映射规则、发票项目与默认账号的 ID
fn apply_import(conn: &mut Connection, payload: &BackupPayload, apply_settings: bool) -> Result<DbImportRes> {
    let tx = conn.transaction()?;
    let mut email_to_id: HashMap<String, i64> = {
        let mut q = tx.prepare("SELECT id, lower(email) FROM accounts")?;
        let rows = q.query_map([], |r| Ok((r.get::<_, String>(1)?, r.get::<_, i64>(0)?)))?;
        let mut m = HashMap::new();
        for r in rows {
            let (e, id) = r?;
            m.insert(e, id);
        }
        m
    };
    let mut added_accounts: Vec<(i64, String)> = vec![];
    let mut accounts_skipped = 0usize;
    let ts = now();
    let mut next_sort: i64 = tx.query_row("SELECT COALESCE(MAX(sort), -1) + 1 FROM accounts", [], |r| r.get(0)).unwrap_or(0);
    for a in &payload.accounts {
        let email = a.email.trim();
        let lower = email.to_lowercase();
        if email.is_empty() || !email.contains('@') || a.imap_host.trim().is_empty() || a.smtp_host.trim().is_empty() || !(1..=65535).contains(&a.imap_port) || !(1..=65535).contains(&a.smtp_port) {
            accounts_skipped += 1;
            continue;
        }
        if email_to_id.contains_key(&lower) {
            accounts_skipped += 1;
            continue;
        }
        let auth = if a.auth == "oauth" { "oauth" } else { "password" };
        let ai_level = if a.ai_level == "classify" { "classify" } else { "full" };
        let history = if matches!(a.history, 0 | 60 | 180 | 365) { a.history } else { 60 };
        let focus = if serde_json::from_str::<Vec<String>>(&a.focus).is_ok() { a.focus.as_str() } else { "[\"待办\"]" };
        // 代理地址无效时：清除可能含账密的非法字符串，但保留 proxy_mode='custom'，由 net.rs 明确阻断连接而非静默绕过直连
        let (proxy_mode, proxy_addr) = match a.proxy_mode.as_str() {
            "off" => ("off", String::new()),
            "custom" => match crate::net::clean_addr(&a.proxy_addr) {
                Some(addr) => ("custom", addr),
                None => ("custom", String::new()),
            },
            _ => ("global", String::new()),
        };
        let notify_mode = if ["inherit", "all", "normal", "important", "none"].contains(&a.notify_mode.as_str()) {
            a.notify_mode.as_str()
        } else {
            "inherit"
        };
        // 编号不让库自己取：删掉的账号的编号不能再给恢复进来的账号用（系统里可能还留着旧账号的密码）
        let new_id = crate::store::next_account_id(&tx)?;
        tx.execute(
            "INSERT INTO accounts(id, email, display_name, label, color, provider, username, imap_host, imap_port, imap_tls,
                                  smtp_host, smtp_port, smtp_tls, save_sent, ai_allowed, signature, sort, created, auth, focus, ai_level, history,
                                  proxy_mode, proxy_addr, notify_mode)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            params![
                new_id,
                lower,
                a.display_name,
                a.label,
                if a.color.trim().is_empty() { "#1B4A80" } else { a.color.trim() },
                if a.provider.trim().is_empty() { "imap" } else { a.provider.trim() },
                if a.username.trim().is_empty() { lower.as_str() } else { a.username.trim() },
                a.imap_host.trim(),
                a.imap_port,
                a.imap_tls,
                a.smtp_host.trim(),
                a.smtp_port,
                a.smtp_tls,
                a.save_sent,
                a.ai_allowed,
                a.signature,
                next_sort,
                ts,
                auth,
                focus,
                ai_level,
                history,
                proxy_mode,
                proxy_addr,
                notify_mode,
            ],
        )?;
        let id = tx.last_insert_rowid();
        next_sort += 1;
        email_to_id.insert(lower.clone(), id);
        added_accounts.push((id, lower));
    }

    let mut rules_added = 0usize;
    let mut rule_sort: i64 = tx.query_row("SELECT COALESCE(MAX(sort), -1) + 1 FROM rules", [], |r| r.get(0)).unwrap_or(0);
    for r in &payload.rules {
        let aid = match r.account_email.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            None => None,
            Some(em) => match email_to_id.get(&em.to_lowercase()) {
                Some(&id) => Some(id),
                // 指向不存在的邮箱时跳过，绝不静默变成「所有账号」
                None => continue,
            },
        };
        if serde_json::from_str::<Vec<crate::rules::Cond>>(&r.conds_json).is_err()
            || serde_json::from_str::<Vec<crate::rules::Action>>(&r.actions_json).is_err()
        {
            continue;
        }
        let exists: bool = tx
            .prepare_cached("SELECT 1 FROM rules WHERE name=? AND account_id IS ? AND conds_json=? AND actions_json=? LIMIT 1")?
            .exists(params![r.name, aid, r.conds_json, r.actions_json])?;
        if exists {
            continue;
        }
        tx.execute(
            "INSERT INTO rules(name, enabled, sort, account_id, match_all, conds_json, actions_json, stop, created) VALUES(?,?,?,?,?,?,?,?,?)",
            params![r.name, r.enabled, rule_sort, aid, r.match_all, r.conds_json, r.actions_json, r.stop, ts],
        )?;
        rule_sort += 1;
        rules_added += 1;
    }

    let mut invoice_projects_added = 0usize;
    for p in &payload.invoice_projects {
        let name = p.name.trim();
        if name.is_empty() {
            continue;
        }
        let exists: bool = tx.prepare_cached("SELECT 1 FROM invoice_projects WHERE name=? LIMIT 1")?.exists([name])?;
        if exists {
            continue;
        }
        let ids: Vec<i64> = p
            .account_emails
            .iter()
            .filter_map(|em| email_to_id.get(&em.trim().to_lowercase()).copied())
            .collect();
        // 原项目限定了邮箱但导入后全部映射不到时跳过，避免静默扩大成「所有账号」
        if !p.account_emails.is_empty() && ids.is_empty() {
            continue;
        }
        let accounts_json = serde_json::to_string(&ids)?;
        tx.execute(
            "INSERT INTO invoice_projects(name, buyer, seller, accounts_json, date_from, date_to, created) VALUES(?,?,?,?,?,?,?)",
            params![name, p.buyer, p.seller, accounts_json, p.date_from, p.date_to, ts],
        )?;
        invoice_projects_added += 1;
    }

    let mut settings_applied = false;
    if apply_settings {
        if let Some(raw_s) = &payload.settings {
            let mut s = raw_s.clone();
            s.font_size = s.font_size.clamp(12.0, 16.0);
            s.ai_daily_limit = s.ai_daily_limit.clamp(0, 5000);
            s.undo_send_secs = s.undo_send_secs.min(30);
            s.ai_custom = s.ai_custom.trim().chars().take(500).collect();
            s.ai_todo_expire_days = s.ai_todo_expire_days.clamp(0, 90);
            s.followup_days = s.followup_days.clamp(1, 30);
            s.followup_ignore = settings::clean_followup_ignore(&s.followup_ignore);
            settings::normalize_notify(&mut s);
            settings::normalize_ai(&mut s);
            let old_ai = tx
                .query_row("SELECT value FROM settings WHERE key='app'", [], |r| r.get::<_, String>(0))
                .ok()
                .and_then(|v| serde_json::from_str::<Settings>(&v).ok())
                .map(|mut o| {
                    settings::normalize_ai(&mut o);
                    o.ai_services
                })
                .unwrap_or_default();
            import_key_origins(&old_ai, &mut s.ai_services);
            // 老字段跟着再理一遍（default 那家的密钥对不上时不能抄过去）
            settings::normalize_ai(&mut s);
            if !["auto", "zh", "en"].contains(&s.language.as_str()) {
                s.language = "auto".into();
            }
            if !["system", "off", "custom"].contains(&s.proxy_mode.as_str()) {
                s.proxy_mode = "system".into();
            }
            if s.proxy_mode == "custom" {
                match crate::net::clean_addr(&s.proxy_addr) {
                    Some(addr) => s.proxy_addr = addr,
                    // 严禁把无效的自定义代理静默降级为 system/直连：清空非法地址但保留 custom，由 net.rs 明确阻断并提示修正
                    None => s.proxy_addr.clear(),
                }
            } else {
                s.proxy_addr = s.proxy_addr.trim().to_string();
            }
            if !s.mcp_read {
                s.mcp_write = false;
            }
            s.google_oauth_client_id = s.google_oauth_client_id.trim().chars().take(256).collect();
            if !s.google_oauth_client_id.is_empty() && crate::oauth::validate_google_client_id(&s.google_oauth_client_id).is_err() {
                s.google_oauth_client_id.clear();
            }
            s.default_account = payload
                .default_account_email
                .as_deref()
                .and_then(|em| email_to_id.get(&em.trim().to_lowercase()).copied());
            let json = serde_json::to_string(&s)?;
            tx.execute("INSERT INTO settings(key, value) VALUES('app', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [json])?;
            settings_applied = true;
        }
    }

    tx.commit()?;
    Ok(DbImportRes { added_accounts, accounts_skipped, rules_added, invoice_projects_added, settings_applied })
}

#[tauri::command]
pub async fn export_backup(ctx: State<'_, Arc<Ctx>>, path: String, password: String, include_secrets: bool) -> Res<BackupSummary> {
    if password.chars().count() < MIN_PASSWORD_CHARS {
        return Err(crate::i18n::t("备份密码至少需要 6 个字符", "Backup password must be at least 6 characters").into());
    }
    let cur_settings = settings::load(&ctx);
    // 只带密钥对得上现在地址的那几家
    let ai_ids: Vec<String> = cur_settings.ai_services.iter().filter(|x| x.key_fits()).map(|x| x.id.clone()).collect();
    let has_google_cid = !cur_settings.google_oauth_client_id.trim().is_empty();
    let global_proxy_addr = if cur_settings.proxy_mode == "custom" { crate::net::clean_addr(&cur_settings.proxy_addr) } else { None };
    let (mut payload, acc_ids) = {
        let st = ctx.store.lock().unwrap();
        collect_payload(&st.conn, cur_settings).map_err(|e| e.to_string())?
    };
    let acc_proxy_addrs: HashMap<String, String> = payload
        .accounts
        .iter()
        .filter(|a| a.proxy_mode == "custom")
        .filter_map(|a| crate::net::clean_addr(&a.proxy_addr).map(|addr| (a.email.trim().to_lowercase(), addr)))
        .collect();
    let dest = path.trim().to_string();
    let summary = tokio::task::spawn_blocking(move || -> Result<BackupSummary> {
        if include_secrets {
            let mut sec = BackupSecrets::default();
            for id in ai_ids {
                match secret::read(&secret::ai_key_name(&id)) {
                    Ok(Some(k)) => {
                        let k = secret::unwrap_ai_key(&k);
                        if !k.is_empty() {
                            // 只按 id 记；老版本认的那一把（ai_key）不再写：老版本导入时不看地址，
                            // 会把它补给本机随便哪一家没密钥的服务
                            sec.ai_keys.insert(id, k);
                        }
                    }
                    Ok(None) => {}
                    Err(e) => bail!(tr!("无法读取系统凭据库里的 AI 密钥，已中止导出：{e}", "Couldn't read the AI key from your credential store; export aborted: {e}")),
                }
            }
            for (id, email) in acc_ids {
                match secret::read(&secret::account_key(id)) {
                    Ok(Some(v)) if !v.is_empty() => {
                        sec.accounts.insert(email.clone(), v);
                    }
                    Ok(_) => {}
                    Err(e) => bail!(tr!("无法读取 {email} 的已保存密码/授权，已中止导出（请先允许访问系统凭据库，或取消勾选「包含密码与密钥」）：{e}", "Couldn't read saved credentials for {email}; export aborted (grant credential store access or turn off \"Include secrets\"): {e}")),
                }
                if let Some(addr) = acc_proxy_addrs.get(&email) {
                    match secret::read(&secret::account_proxy_key(id)) {
                        Ok(Some(v)) if secret::decode_proxy_auth_for(&v, addr).is_some() => {
                            sec.account_proxy_auths.insert(email, v);
                        }
                        Ok(_) => {}
                        Err(e) => bail!(tr!("无法读取 {email} 的代理账密，已中止导出：{e}", "Couldn't read proxy credentials for {email}; export aborted: {e}")),
                    }
                }
            }
            if has_google_cid {
                match secret::read(secret::GOOGLE_OAUTH_SECRET) {
                    Ok(Some(v)) if !v.trim().is_empty() => {
                        sec.google_oauth_secret = Some(v.trim().to_string());
                    }
                    Ok(_) => {}
                    Err(e) => bail!(tr!("无法读取系统凭据库里的 Google 客户端密钥，已中止导出：{e}", "Couldn't read the Google Client Secret from your credential store; export aborted: {e}")),
                }
            }
            if let Some(addr) = global_proxy_addr.as_deref() {
                match secret::read(secret::PROXY_AUTH_GLOBAL) {
                    Ok(Some(v)) if secret::decode_proxy_auth_for(&v, addr).is_some() => {
                        sec.global_proxy_auth = Some(v);
                    }
                    Ok(_) => {}
                    Err(e) => bail!(tr!("无法读取系统凭据库里的代理账密，已中止导出：{e}", "Couldn't read global proxy credentials from your credential store; export aborted: {e}")),
                }
            }
            payload.secrets = Some(sec);
        }
        let has_secrets = payload.secrets.as_ref().is_some_and(BackupSecrets::any);
        let sum = BackupSummary {
            accounts: payload.accounts.len(),
            existing_accounts: 0,
            rules: payload.rules.len(),
            invoice_projects: payload.invoice_projects.len(),
            has_settings: payload.settings.is_some(),
            has_secrets,
            exported_at: payload.exported_at,
            app_version: payload.app_version.clone(),
        };
        let bytes = seal(&payload, &password, DEFAULT_ITER)?;
        write_private(&dest, &bytes).map_err(|e| anyhow!(tr!("写入备份文件失败：{e}", "Couldn't write backup file: {e}")))?;
        Ok(sum)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())?;
    Ok(summary)
}

#[tauri::command]
pub async fn peek_backup(ctx: State<'_, Arc<Ctx>>, path: String, password: String) -> Res<BackupSummary> {
    let payload = tokio::task::spawn_blocking(move || read_backup_file(&path, &password))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    let st = ctx.store.lock().unwrap();
    Ok(summarize(&st.conn, &payload))
}

#[tauri::command]
pub async fn import_backup(app: tauri::AppHandle, ctx: State<'_, Arc<Ctx>>, path: String, password: String, apply_settings: bool) -> Res<ImportBackupOut> {
    let payload = tokio::task::spawn_blocking(move || read_backup_file(&path, &password))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    let old_settings = settings::load(&ctx);
    let db_res = {
        let mut st = ctx.store.lock().unwrap();
        apply_import(&mut st.conn, &payload, apply_settings).map_err(|e| e.to_string())?
    };

    // 设置换成备份里的了：先按新的服务列表清一遍密钥（没了的、换了主机的那几家），再往回放备份里的
    if db_res.settings_applied {
        *ctx.settings_cache.lock().unwrap() = None;
        crate::ai::services_changed(&old_settings.ai_services, &settings::load(&ctx).ai_services);
    }
    let cur_settings_after = settings::load(&ctx);
    let cur_ai = cur_settings_after.ai_services;
    let cur_google_cid = cur_settings_after.google_oauth_client_id.trim().to_string();
    let cur_proxy_mode = cur_settings_after.proxy_mode.clone();
    let cur_proxy_addr = cur_settings_after.proxy_addr.clone();
    let clear_stale_google_secret = db_res.settings_applied && old_settings.google_oauth_client_id.trim() != cur_google_cid;
    let clear_stale_proxy_auth = db_res.settings_applied && (old_settings.proxy_addr != cur_proxy_addr || cur_proxy_mode != "custom");
    let bak_google_cid = payload
        .settings
        .as_ref()
        .map(|s| s.google_oauth_client_id.trim().to_string())
        .unwrap_or_default();
    let bak_proxy_addr = payload
        .settings
        .as_ref()
        .and_then(|s| if s.proxy_mode == "custom" { crate::net::clean_addr(&s.proxy_addr) } else { None })
        .unwrap_or_default();
    let bak_ai = payload
        .settings
        .clone()
        .map(|mut s| {
            settings::normalize_ai(&mut s);
            s.ai_services
        })
        .unwrap_or_default();
    let overwrite_ai = db_res.settings_applied;

    let added_for_sec: Vec<(i64, String, Option<String>)> = {
        let st = ctx.store.lock().unwrap();
        db_res
            .added_accounts
            .iter()
            .map(|(id, em)| {
                let addr = st
                    .conn
                    .query_row("SELECT proxy_mode, proxy_addr FROM accounts WHERE id=?", [id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
                    .ok()
                    .and_then(|(m, a)| if m == "custom" { crate::net::clean_addr(&a) } else { None });
                (*id, em.clone(), addr)
            })
            .collect()
    };
    let secrets_opt = payload.secrets;
    let (secrets_restored, secret_warnings, ai_restored) = tokio::task::spawn_blocking(move || {
        let mut ok = 0usize;
        let mut warn = 0usize;
        // 放回了密钥的那几家：(id, 这把密钥是给哪个接口的)
        let mut ai_restored: Vec<(String, String)> = vec![];
        if clear_stale_google_secret {
            secret::delete(secret::GOOGLE_OAUTH_SECRET);
        }
        if clear_stale_proxy_auth {
            secret::delete(secret::PROXY_AUTH_GLOBAL);
        }
        if let Some(sec) = secrets_opt {
            let google_sec = sec.google_oauth_secret.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(String::from);
            let global_proxy_sec = sec.global_proxy_auth.as_deref().filter(|s| secret::decode_proxy_auth_for(s, &cur_proxy_addr).is_some()).map(String::from);
            let ai_keys = sec.ai_by_id();
            let acc_map: HashMap<String, String> = sec
                .accounts
                .into_iter()
                .map(|(k, v)| (k.trim().to_lowercase(), v))
                .collect();
            let acc_proxy_map: HashMap<String, String> = sec
                .account_proxy_auths
                .into_iter()
                .map(|(k, v)| (k.trim().to_lowercase(), v))
                .collect();
            for (id, lower_email, acc_proxy_addr) in added_for_sec {
                if let Some(val) = acc_map.get(&lower_email).filter(|v| !v.is_empty()) {
                    match secret::set(&secret::account_key(id), val) {
                        Ok(()) => {
                            secret::bump_cred(id);
                            ok += 1;
                        }
                        Err(_) => warn += 1,
                    }
                }
                if let (Some(addr), Some(val)) = (acc_proxy_addr.as_deref(), acc_proxy_map.get(&lower_email)) {
                    if secret::decode_proxy_auth_for(val, addr).is_some() {
                        let k = secret::account_proxy_key(id);
                        match secret::set(&k, val) {
                            Ok(()) => {
                                crate::commands::mark_proxy_key_cleared(&k, false);
                                ok += 1;
                            }
                            Err(_) => warn += 1,
                        }
                    }
                }
            }
            for (id, ai_k) in ai_keys {
                if !ai_key_fits(&cur_ai, &bak_ai, &id) {
                    continue;
                }
                let Some(cur) = cur_ai.iter().find(|x| x.id == id) else { continue };
                let name = secret::ai_key_name(&id);
                // 没用备份里的设置时，只补这台电脑上没有的（这一家已经有对得上的密钥就不动）；
                // 必须用 secret::read 区分「确实没有」和「这次没读到」（macOS 钥匙串约定）
                let need = if overwrite_ai || !cur.key_fits() {
                    true
                } else {
                    match secret::read(&name) {
                        Ok(None) => true,
                        Ok(Some(v)) => v.trim().is_empty(),
                        Err(_) => {
                            warn += 1;
                            false
                        }
                    }
                };
                if need {
                    match secret::set(&name, &ai_k) {
                        Ok(()) => {
                            crate::ai::health_forget(&id);
                            ai_restored.push((id.clone(), cur.origin()));
                            ok += 1
                        }
                        Err(_) => warn += 1,
                    }
                }
            }
            if let Some(gs) = google_sec {
                if !cur_google_cid.is_empty() && cur_google_cid == bak_google_cid {
                    let need = if overwrite_ai {
                        true
                    } else {
                        match secret::read(secret::GOOGLE_OAUTH_SECRET) {
                            Ok(None) => true,
                            Ok(Some(v)) => v.trim().is_empty(),
                            Err(_) => {
                                warn += 1;
                                false
                            }
                        }
                    };
                    if need {
                        match secret::set(secret::GOOGLE_OAUTH_SECRET, &gs) {
                            Ok(()) => ok += 1,
                            Err(_) => warn += 1,
                        }
                    }
                }
            }
            // 仅在用户明确勾选「同时覆盖应用设置」时才恢复全局代理认证，绝不静默影响现有账号的网络认证
            if overwrite_ai {
                if let Some(gpa) = global_proxy_sec {
                    if cur_proxy_mode == "custom" && !cur_proxy_addr.is_empty() && cur_proxy_addr == bak_proxy_addr {
                        match secret::set(secret::PROXY_AUTH_GLOBAL, &gpa) {
                            Ok(()) => {
                                crate::commands::mark_proxy_key_cleared(secret::PROXY_AUTH_GLOBAL, false);
                                ok += 1;
                            }
                            Err(_) => warn += 1,
                        }
                    }
                }
            }
        }
        (ok, warn, ai_restored)
    })
    .await
    .map_err(|e| e.to_string())?;
    // 放回了密钥的那几家：记下密钥是给哪个接口的（这之间地址又变了的不记，那把密钥就不会被用）
    if !ai_restored.is_empty() {
        let _w = settings::write_lock();
        *ctx.settings_cache.lock().unwrap() = None;
        let mut s = settings::load(&ctx);
        for (id, origin) in &ai_restored {
            if let Some(x) = s.ai_services.iter_mut().find(|x| &x.id == id && &x.origin() == origin) {
                x.key_origin = origin.clone();
            }
        }
        if let Err(err) = settings::save(&ctx, &s) {
            crate::applog::warn(&format!("导入备份后记录 AI 密钥归属失败：{err}"));
        }
    }
    // 密钥放回去了、归属却没记上的那几家其实还用不了：不算恢复成功，算一条要留意的
    let unusable = {
        let now_ai = settings::load(&ctx).ai_services;
        ai_restored.iter().filter(|(id, _)| !now_ai.iter().any(|x| &x.id == id && x.key_fits())).count()
    };
    let (secrets_restored, secret_warnings) = (secrets_restored.saturating_sub(unusable), secret_warnings + unusable);

    if db_res.settings_applied {
        *ctx.settings_cache.lock().unwrap() = None;
        let loaded = settings::load(&ctx);
        if loaded.mcp_read && loaded.mcp_write {
            crate::mcp_bridge::ensure(ctx.inner().clone());
        } else {
            crate::mcp_bridge::stop();
        }
        if old_settings.proxy_mode != loaded.proxy_mode || old_settings.proxy_addr != loaded.proxy_addr {
            let offline_ids: Vec<i64> = ctx
                .status
                .lock()
                .unwrap()
                .iter()
                .filter(|(_, st)| st.state == "offline")
                .map(|(id, _)| *id)
                .collect();
            let workers = ctx.workers.lock().unwrap();
            for id in offline_ids {
                if let Some(w) = workers.get(&id) {
                    w.retry();
                }
            }
        }
        if old_settings.language != loaded.language {
            if let Some(items) = tauri::Manager::try_state::<crate::TrayItems>(&app) {
                items.set_texts();
            }
        }
        if old_settings.autostart != loaded.autostart && crate::portable::dir().is_none() {
            use tauri_plugin_autostart::ManagerExt;
            let al = app.autolaunch();
            let r = if loaded.autostart { al.enable() } else { al.disable() };
            if let Err(err) = r {
                crate::applog::warn(&format!("导入备份后同步开机自启失败：{err}"));
            }
        }
    }

    // 恢复后的全局与分账号代理在启动新同步任务之前生效；若覆盖了应用设置则触发既有全局代理账号重连以启用新认证
    settings::apply_global_proxy(&settings::load(&ctx));
    crate::commands::load_account_proxies(&ctx);
    if db_res.settings_applied {
        let workers = ctx.workers.lock().unwrap();
        for w in workers.values() {
            w.send(mailbox::Op::Reconnect);
        }
    }
    for (id, _) in &db_res.added_accounts {
        let w = mailbox::spawn(ctx.inner().clone(), *id);
        ctx.workers.lock().unwrap().insert(*id, w);
    }
    let _ = ctx.app.emit("mail-changed", serde_json::json!({}));

    Ok(ImportBackupOut {
        accounts_added: db_res.added_accounts.len(),
        accounts_skipped: db_res.accounts_skipped,
        rules_added: db_res.rules_added,
        invoice_projects_added: db_res.invoice_projects_added,
        settings_applied: db_res.settings_applied,
        secrets_restored,
        secret_warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn pbkdf2_matches_rfc6070_sha256_vectors() {
        let mut out = [0u8; 32];
        pbkdf2_hmac_sha256(b"password", b"salt", 1, &mut out);
        assert_eq!(hex(&out), "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b");
        pbkdf2_hmac_sha256(b"password", b"salt", 2, &mut out);
        assert_eq!(hex(&out), "ae4d0c95af6b46d32d0adff928f06dd02a303f8ef3c251dfd6e2d85a95474c43");
    }

    fn sample_payload() -> BackupPayload {
        let mut s = Settings::default();
        s.theme = "dark".into();
        s.ai_model = "deepseek-chat".into();
        let mut acc_sec = HashMap::new();
        acc_sec.insert("new@example.com".into(), "secret-pass".into());
        BackupPayload {
            exported_at: 1_700_000_000,
            app_version: "0.3.9".into(),
            settings: Some(s),
            default_account_email: Some("NEW@example.com".into()),
            accounts: vec![
                BackupAccount {
                    email: "OLD@example.com".into(),
                    display_name: "Dup".into(),
                    label: "Old".into(),
                    color: "#1B4A80".into(),
                    provider: "imap".into(),
                    username: "old@example.com".into(),
                    imap_host: "imap.example.com".into(),
                    imap_port: 993,
                    imap_tls: true,
                    smtp_host: "smtp.example.com".into(),
                    smtp_port: 465,
                    smtp_tls: true,
                    save_sent: true,
                    ai_allowed: true,
                    signature: String::new(),
                    sort: 0,
                    auth: "password".into(),
                    focus: "[\"待办\"]".into(),
                    ai_level: "full".into(),
                    history: 60,
                    proxy_mode: "global".into(),
                    proxy_addr: String::new(),
                    notify_mode: "inherit".into(),
                },
                BackupAccount {
                    email: "new@example.com".into(),
                    display_name: "New User".into(),
                    label: "Work".into(),
                    color: "#C63E1F".into(),
                    provider: "imap".into(),
                    username: "new@example.com".into(),
                    imap_host: "imap.work.com".into(),
                    imap_port: 993,
                    imap_tls: true,
                    smtp_host: "smtp.work.com".into(),
                    smtp_port: 465,
                    smtp_tls: true,
                    save_sent: true,
                    ai_allowed: false,
                    signature: "Best".into(),
                    sort: 1,
                    auth: "password".into(),
                    focus: "[\"询盘\"]".into(),
                    ai_level: "classify".into(),
                    history: 180,
                    proxy_mode: "custom".into(),
                    proxy_addr: "127.0.0.1:7890".into(),
                    notify_mode: "important".into(),
                },
            ],
            rules: vec![
                BackupRule {
                    name: "All rule".into(),
                    enabled: true,
                    sort: 0,
                    account_email: None,
                    match_all: true,
                    conds_json: "[{\"field\":\"subject\",\"op\":\"contains\",\"value\":\"VIP\"}]".into(),
                    actions_json: "[{\"kind\":\"flag\",\"folder\":\"\"}]".into(),
                    stop: false,
                },
                BackupRule {
                    name: "New acc rule".into(),
                    enabled: true,
                    sort: 1,
                    account_email: Some("new@example.com".into()),
                    match_all: true,
                    conds_json: "[]".into(),
                    actions_json: "[{\"kind\":\"read\",\"folder\":\"\"}]".into(),
                    stop: true,
                },
                BackupRule {
                    name: "Ghost acc rule".into(),
                    enabled: true,
                    sort: 2,
                    account_email: Some("missing@example.com".into()),
                    match_all: true,
                    conds_json: "[]".into(),
                    actions_json: "[]".into(),
                    stop: false,
                },
            ],
            invoice_projects: vec![
                BackupInvoiceProject {
                    name: "Q4 Travel".into(),
                    buyer: Some("Acme".into()),
                    seller: None,
                    account_emails: vec!["old@example.com".into(), "new@example.com".into()],
                    date_from: "2026-10-01".into(),
                    date_to: "2026-12-31".into(),
                },
                BackupInvoiceProject {
                    name: "Ghost Project".into(),
                    buyer: Some("Acme".into()),
                    seller: None,
                    account_emails: vec!["nobody@example.com".into()],
                    date_from: String::new(),
                    date_to: String::new(),
                },
            ],
            secrets: Some(BackupSecrets {
                ai_key: Some("sk-test".into()),
                ai_keys: HashMap::new(),
                accounts: acc_sec,
                google_oauth_secret: None,
                global_proxy_auth: None,
                account_proxy_auths: HashMap::new(),
            }),
        }
    }

    #[test]
    fn ai_keys_go_back_only_to_the_same_service_on_the_same_host() {
        let svc = |id: &str, base: &str| settings::AiService { id: id.into(), base: base.into(), key_origin: settings::origin_of(base), ..Default::default() };
        // 老备份：只有一把，算 default 那一家的；新备份里两处都有时以按 id 记的为准
        let old = BackupSecrets { ai_key: Some(" sk-old ".into()), ..Default::default() };
        assert_eq!(old.ai_by_id(), HashMap::from([("default".to_string(), "sk-old".to_string())]));
        let new = BackupSecrets { ai_key: Some("sk-legacy".into()), ai_keys: HashMap::from([("default".into(), "sk-a".into()), ("x1".into(), "sk-b".into()), ("empty".into(), " ".into())]), ..Default::default() };
        assert_eq!(new.ai_by_id(), HashMap::from([("default".to_string(), "sk-a".to_string()), ("x1".to_string(), "sk-b".to_string())]));
        assert!(old.any() && new.any() && !BackupSecrets::default().any());

        let bak = [svc("default", "https://api.a.example/v1"), svc("x1", "https://b.example/v1")];
        // 同一家、同一个主机（路径不同也算）
        assert!(ai_key_fits(&[svc("default", "https://API.a.example/other")], &bak, "default"));
        // 这台电脑上这个 id 指向别的地址：不放
        assert!(!ai_key_fits(&[svc("default", "https://evil.example/v1")], &bak, "default"));
        // 同一个主机、换了端口或协议：是另一个接口，不放
        assert!(!ai_key_fits(&[svc("default", "https://api.a.example:8443/v1")], &bak, "default"));
        assert!(!ai_key_fits(&[svc("default", "http://api.a.example/v1")], &bak, "default"));
        // 这台电脑上没有这一家 / 备份的设置里没有这一家 / 地址没填
        assert!(!ai_key_fits(&[svc("default", "https://api.a.example/v1")], &bak, "x1"));
        assert!(!ai_key_fits(&[svc("zz", "https://b.example/v1")], &bak, "zz"));
        assert!(!ai_key_fits(&[svc("default", "")], &[svc("default", "")], "default"));
    }

    #[test]
    fn imported_settings_never_adopt_a_key_left_on_this_computer() {
        let svc = |id: &str, base: &str| settings::AiService { id: id.into(), base: base.into(), key_origin: settings::origin_of(base), ..Default::default() };
        // 重装后这台电脑上一家都没有（凭据库里可能还留着以前 default 的密钥）；导入的设置里 default 指向另一家：不认那把密钥
        let mut new = vec![svc("default", "https://b.example/v1")];
        import_key_origins(&[], &mut new);
        assert!(new[0].key_origin.is_empty() && !new[0].key_fits());
        // 这台电脑上 default 是 A（有密钥），导入的 default 是 B：不认；x1 两边是同一个接口、原来就有密钥：照旧
        let old = [svc("default", "https://a.example/v1"), svc("x1", "https://c.example/v1")];
        let mut new = vec![svc("default", "https://b.example/v1"), svc("x1", "https://C.example/other"), svc("y2", "https://d.example/v1")];
        import_key_origins(&old, &mut new);
        assert!(!new[0].key_fits() && new[1].key_fits() && !new[2].key_fits());
        // 这台电脑上那家本来就没有对得上的密钥：导入后也没有
        let mut stale = svc("x1", "https://c.example/v1");
        stale.key_origin = String::new();
        let mut new = vec![svc("x1", "https://c.example/v1")];
        import_key_origins(&[stale], &mut new);
        assert!(!new[0].key_fits());
    }

    #[test]
    fn old_backup_settings_become_one_service_on_import() {
        // 老版本导出的备份：设置里只有老字段
        let mut s: Settings = serde_json::from_str(r#"{"aiBase":"https://api.deepseek.com/v1","aiModel":"deepseek-chat"}"#).unwrap();
        settings::normalize_ai(&mut s);
        assert_eq!(s.ai_services.len(), 1);
        assert!(ai_key_fits(&s.ai_services, &s.ai_services, settings::AI_DEFAULT_ID));
    }

    #[test]
    fn seal_open_roundtrip_and_tamper_rejection() {
        let p = sample_payload();
        assert!(seal(&p, "12345", 10_000).is_err());
        let raw = seal(&p, "my-secret-pass", 10_000).unwrap();
        let dec = open(&raw, "my-secret-pass").unwrap();
        assert_eq!(dec.accounts.len(), 2);
        assert_eq!(dec.secrets.unwrap().ai_key.as_deref(), Some("sk-test"));
        // Wrong password
        assert!(open(&raw, "wrong-password").is_err());
        // Tampered ciphertext
        let mut env: serde_json::Value = serde_json::from_slice(&raw).unwrap();
        let mut ct = base64::engine::general_purpose::STANDARD.decode(env["ct"].as_str().unwrap()).unwrap();
        ct[0] ^= 0x01;
        env["ct"] = serde_json::Value::String(base64::engine::general_purpose::STANDARD.encode(ct));
        assert!(open(&serde_json::to_vec(&env).unwrap(), "my-secret-pass").is_err());
        // Tampered iter
        let mut env2: serde_json::Value = serde_json::from_slice(&raw).unwrap();
        env2["iter"] = serde_json::json!(10_001);
        assert!(open(&serde_json::to_vec(&env2).unwrap(), "my-secret-pass").is_err());
    }

    #[test]
    fn import_dedups_and_remaps_ids_in_transaction() {
        let dir = std::env::temp_dir().join(format!("kjm-backup-test-{}", now()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut st = crate::store::Store::open(&dir).unwrap();
        st.conn
            .execute(
                "INSERT INTO accounts(id,email,display_name,username,imap_host,imap_port,smtp_host,smtp_port,created)
                 VALUES(42,'old@example.com','KeepMe','old','imap.old',993,'smtp.old',465,?)",
                [now()],
            )
            .unwrap();
        let p = sample_payload();
        let sum = summarize(&st.conn, &p);
        assert_eq!(sum.accounts, 2);
        assert_eq!(sum.existing_accounts, 1);
        assert!(sum.has_secrets);

        let r1 = apply_import(&mut st.conn, &p, true).unwrap();
        assert_eq!(r1.added_accounts.len(), 1);
        assert_eq!(r1.accounts_skipped, 1);
        assert_eq!(r1.rules_added, 2); // ghost rule skipped
        assert_eq!(r1.invoice_projects_added, 1);
        assert!(r1.settings_applied);
        let new_id = r1.added_accounts[0].0;
        // Existing account kept intact
        let kept_name: String = st.conn.query_row("SELECT display_name FROM accounts WHERE id=42", [], |r| r.get(0)).unwrap();
        assert_eq!(kept_name, "KeepMe");
        // Rule account_id remapped to new_id
        let rule_aid: Option<i64> = st.conn.query_row("SELECT account_id FROM rules WHERE name='New acc rule'", [], |r| r.get(0)).unwrap();
        assert_eq!(rule_aid, Some(new_id));
        // Invoice project remapped to [42, new_id]
        let proj_accs: String = st.conn.query_row("SELECT accounts_json FROM invoice_projects WHERE name='Q4 Travel'", [], |r| r.get(0)).unwrap();
        assert_eq!(serde_json::from_str::<Vec<i64>>(&proj_accs).unwrap(), vec![42, new_id]);
        // Default account remapped to new_id
        let app_s: Settings = serde_json::from_str(&st.setting("app").unwrap()).unwrap();
        assert_eq!(app_s.default_account, Some(new_id));
        assert_eq!(app_s.theme, "dark");

        // Re-importing the exact same backup adds nothing duplicate
        let r2 = apply_import(&mut st.conn, &p, false).unwrap();
        assert_eq!(r2.added_accounts.len(), 0);
        assert_eq!(r2.accounts_skipped, 2);
        assert_eq!(r2.rules_added, 0);
        assert_eq!(r2.invoice_projects_added, 0);
        assert!(!r2.settings_applied);

        drop(st);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn google_oauth_secret_roundtrip_and_invalid_client_id_cleared() {
        let mut p = sample_payload();
        p.settings.as_mut().unwrap().google_oauth_client_id = "bad-not-google-id".into();
        p.secrets.as_mut().unwrap().google_oauth_secret = Some("GOCSPX-test".into());
        assert!(BackupSecrets { google_oauth_secret: Some("GOCSPX-test".into()), ..Default::default() }.any());

        let raw = seal(&p, "my-secret-pass", 10_000).unwrap();
        let dec = open(&raw, "my-secret-pass").unwrap();
        assert_eq!(dec.secrets.as_ref().unwrap().google_oauth_secret.as_deref(), Some("GOCSPX-test"));

        let dir = std::env::temp_dir().join(format!("kjm-backup-byoc-{}", now()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut st = crate::store::Store::open(&dir).unwrap();
        apply_import(&mut st.conn, &dec, true).unwrap();
        let app_s: Settings = serde_json::from_str(&st.setting("app").unwrap()).unwrap();
        assert!(app_s.google_oauth_client_id.is_empty(), "无效的 Google Client ID 应被清理");
        // 验证分账号代理导入与非法带账密地址自动降级
        let (pm, pa): (String, String) = st.conn.query_row("SELECT proxy_mode, proxy_addr FROM accounts WHERE email='new@example.com'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((pm.as_str(), pa.as_str()), ("custom", "127.0.0.1:7890"));
        drop(st);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn proxy_secrets_roundtrip_and_invalid_proxy_addr_sanitized() {
        let mut p = sample_payload();
        p.accounts[1].proxy_mode = "custom".into();
        p.accounts[1].proxy_addr = "user:pass@127.0.0.1:7890".into();
        p.secrets.as_mut().unwrap().global_proxy_auth = Some(secret::encode_proxy_auth("gu", "gp", "127.0.0.1:7890"));
        p.secrets.as_mut().unwrap().account_proxy_auths.insert("new@example.com".into(), secret::encode_proxy_auth("au", "ap", "127.0.0.1:8080"));
        assert!(BackupSecrets { global_proxy_auth: Some(secret::encode_proxy_auth("u", "p", "127.0.0.1:7890")), ..Default::default() }.any());

        let raw = seal(&p, "my-secret-pass", 10_000).unwrap();
        let dec = open(&raw, "my-secret-pass").unwrap();
        assert_eq!(secret::decode_proxy_auth_for(dec.secrets.as_ref().unwrap().global_proxy_auth.as_deref().unwrap(), "127.0.0.1:7890"), Some(("gu".into(), "gp".into())));
        assert_eq!(secret::decode_proxy_auth_for(dec.secrets.as_ref().unwrap().global_proxy_auth.as_deref().unwrap(), "10.0.0.9:7890"), None);
        assert_eq!(
            secret::decode_proxy_auth_for(dec.secrets.as_ref().unwrap().account_proxy_auths.get("new@example.com").unwrap(), "127.0.0.1:8080"),
            Some(("au".into(), "ap".into()))
        );

        let dir = std::env::temp_dir().join(format!("kjm-backup-proxy-{}", now()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut st = crate::store::Store::open(&dir).unwrap();
        apply_import(&mut st.conn, &dec, true).unwrap();
        let (pm, pa): (String, String) = st.conn.query_row("SELECT proxy_mode, proxy_addr FROM accounts WHERE email='new@example.com'", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((pm.as_str(), pa.as_str()), ("custom", ""), "带 @ 账密的非法代理地址必须清空地址但保留 custom 阻断，绝不静默回退直连");
        drop(st);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn desktop_050_and_ios_v1_backup_interop() {
        // 1) 模拟 iOS 0.5.0（kojoo-core）导出的精简 v1 JSON（不含桌面新增的 proxyMode / notifyMode / notifyDnd* 等字段）
        let ios_json = r#"{
            "v": 1,
            "exportedAt": 1760000000,
            "appVersion": "0.5.0",
            "settings": {
                "theme": "dark",
                "notify": "important",
                "notifyPreview": false,
                "notifySound": true,
                "language": "zh"
            },
            "accounts": [{
                "email": "ios-user@example.com",
                "username": "ios-user@example.com",
                "imapHost": "imap.example.com",
                "imapPort": 993,
                "smtpHost": "smtp.example.com",
                "smtpPort": 465
            }],
            "rules": [],
            "invoiceProjects": []
        }"#;
        let payload: BackupPayload = serde_json::from_str(ios_json).unwrap();
        let raw = seal(&payload, "interop-pass", 10_000).unwrap();
        let dec = open(&raw, "interop-pass").unwrap();
        assert_eq!(dec.app_version, "0.5.0");
        assert_eq!(dec.accounts[0].proxy_mode, "global");
        assert_eq!(dec.accounts[0].notify_mode, "inherit");

        let dir = std::env::temp_dir().join(format!("kjm-backup-ios-interop-{}", now()));
        let _ = std::fs::remove_dir_all(&dir);
        let mut st = crate::store::Store::open(&dir).unwrap();
        apply_import(&mut st.conn, &dec, true).unwrap();
        let nm: String = st.conn.query_row("SELECT notify_mode FROM accounts WHERE email='ios-user@example.com'", [], |r| r.get(0)).unwrap();
        assert_eq!(nm, "inherit");
        let app_s: Settings = serde_json::from_str(&st.setting("app").unwrap()).unwrap();
        assert_eq!(app_s.notify, "important");
        assert_eq!(app_s.notify_preview_mode, "sender");

        // 2) 桌面 0.5.0 导出外层信封必须保持 magic="KJM-BACKUP", v=1 且含完整通知/代理字段，同时不含设备本地 notify_device
        let mut desktop_p = sample_payload();
        desktop_p.app_version = "0.5.0".into();
        desktop_p.accounts[0].notify_mode = "none".into();
        let raw2 = seal(&desktop_p, "interop-pass", 10_000).unwrap();
        let env: Envelope = serde_json::from_slice(&raw2).unwrap();
        assert_eq!(env.magic, "KJM-BACKUP");
        assert_eq!(env.v, 1);
        let dec2 = open(&raw2, "interop-pass").unwrap();
        assert_eq!(dec2.accounts[0].notify_mode, "none");
        let json2 = serde_json::to_string(&dec2).unwrap();
        assert!(!json2.contains("notify_device") && !json2.contains("portableRegistered"));

        drop(st);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn collect_payload_strips_legacy_credentials_in_proxy_addrs() {
        let dir = std::env::temp_dir().join(format!("kjm-backup-strip-proxy-{}", now()));
        let _ = std::fs::remove_dir_all(&dir);
        let st = crate::store::Store::open(&dir).unwrap();
        let t = now();
        st.conn
            .execute(
                "INSERT INTO accounts(id,email,username,imap_host,imap_port,smtp_host,smtp_port,proxy_mode,proxy_addr,created)
                 VALUES(1,'a@ex.com','a','h',993,'h',465,'custom','alice:topsecret@127.0.0.1:7890',?)",
                [t],
            )
            .unwrap();
        st.conn
            .execute(
                "INSERT INTO accounts(id,email,username,imap_host,imap_port,smtp_host,smtp_port,proxy_mode,proxy_addr,created)
                 VALUES(2,'b@ex.com','b','h',993,'h',465,'global','bob:leaked@10.0.0.2:8080',?)",
                [t],
            )
            .unwrap();
        let mut s = Settings::default();
        s.proxy_mode = "custom".into();
        s.proxy_addr = "root:globalpw@127.0.0.1:1080".into();

        let (payload, _) = collect_payload(&st.conn, s).unwrap();
        let dumped = serde_json::to_string(&payload).unwrap();
        assert!(!dumped.contains("topsecret") && !dumped.contains("leaked") && !dumped.contains("globalpw"));
        assert_eq!(payload.settings.as_ref().unwrap().proxy_addr, "");
        assert_eq!(payload.accounts[0].proxy_addr, "");
        assert_eq!(payload.accounts[1].proxy_addr, "");

        drop(st);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
