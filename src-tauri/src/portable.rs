//! 便携版（免安装，Windows）：解压出来的文件夹里有一个叫 portable 的记号文件，程序看到它就把数据放在旁边的 data 文件夹里，
//! 不写系统的用户目录；也不自己装更新（覆盖新版的压缩包，或者由 Scoop 更新）。
//! 带不走的只有一样：邮箱密码、登录授权、AI 密钥仍然在这台电脑的系统凭据管理器里（规矩：密码不落文件）。
//! 所以把文件夹拷到另一台电脑、或者在这台电脑上挪个地方，邮件和设置都在，密码要重新填一次。

use std::path::PathBuf;
use std::sync::OnceLock;

/// 便携版的数据目录（程序旁边的 data）；不是便携版返回 None
pub fn dir() -> Option<&'static PathBuf> {
    static D: OnceLock<Option<PathBuf>> = OnceLock::new();
    D.get_or_init(|| {
        if !cfg!(windows) {
            return None;
        }
        let exe = std::env::current_exe().ok()?;
        let base = exe.parent()?;
        base.join("portable").is_file().then(|| base.join("data"))
    })
    .as_ref()
}

/// 这一份数据的记号（8 字节，十六进制）：按 data 文件夹的真实位置算。凭据的名字、临时文件夹都带着它，各份之间互不相干
pub fn tag() -> Option<&'static str> {
    static T: OnceLock<Option<String>> = OnceLock::new();
    T.get_or_init(|| {
        let d = dir()?;
        let _ = std::fs::create_dir_all(d);
        // 取真实路径：Scoop 里 data 是指向 persist 目录的链接，程序每次更新换文件夹，真实位置不变，密码不会丢
        let real = std::fs::canonicalize(d).unwrap_or_else(|_| d.clone());
        Some(path_tag(&real))
    })
    .as_deref()
}

/// 便携版在系统凭据管理器里用的名字。
/// 不能和安装版共用「KojooMail」：两边的账号编号各排各的，共用的话便携版的 1 号账号会读到安装版 1 号账号的密码，拿去登录另一个邮箱的服务器。
/// 也不能用存在 data 里的随机编号：把用过的文件夹复制一份，编号跟着复制过去，两份又会共用、互相盖密码。
/// 所以按文件夹的位置算：每个位置一个名字，复制出来的那份是另一个名字（密码要重新填，这正是我们要的）
///
/// 光按位置还不够：把这份数据挪走、另一份便携版的数据放到同一个位置，新来的那份会按同样的名字读到旧的那份留下的密码，
/// 拿去登录它自己配的服务器。所以名字里再带上这份邮件库自己的随机编号（`bind`，存在库里，跟着库走）：位置和库都对得上才是同一组密码
pub fn vault() -> Option<String> {
    let t = tag()?;
    Some(match DB_ID.get() {
        Some(id) => format!("KojooMail-p-{t}-{id}"),
        // 还没打开邮件库就来问（不该发生）：给一个什么都读不到的名字，不去碰任何一份真的密码
        None => format!("KojooMail-p-{t}-unbound"),
    })
}

static DB_ID: OnceLock<String> = OnceLock::new();

/// 启动时打开邮件库之后调：读出（没有就生成）这份库自己的编号，凭据的名字从此带着它
pub fn bind(conn: &rusqlite::Connection) -> rusqlite::Result<()> {
    if dir().is_none() {
        return Ok(());
    }
    use rusqlite::OptionalExtension;
    let ok = |s: &str| s.len() == 16 && s.chars().all(|c| c.is_ascii_hexdigit());
    let have: Option<String> = conn.query_row("SELECT value FROM settings WHERE key='vault_id'", [], |r| r.get(0)).optional()?;
    let id = match have.filter(|s| ok(s)) {
        Some(id) => id,
        None => {
            let mut raw = [0u8; 8];
            getrandom::fill(&mut raw).map_err(|e| rusqlite::Error::ToSqlConversionFailure(e.to_string().into()))?;
            let id = hex(&raw);
            conn.execute("INSERT INTO settings(key, value) VALUES('vault_id', ?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value", [&id])?;
            id
        }
    };
    let _ = DB_ID.set(id);
    Ok(())
}

/// 同一个便携文件夹同一时间只开一个（两个进程同时写一个邮件库会写坏）。
/// 便携版不用安装版那套「全机只开一个」：那样开着安装版就开不了便携版；而且两边数据各放各的，同时开没有问题。
/// 做法：独占打开 data/running.lock 并一直拿着，进程退出系统自己放掉（崩了也不会留下死锁）。
/// 拿不到就不让启动——不管是因为已经有一个在跑，还是别的原因：放行的话就可能两个进程一起写
pub fn claim() -> Result<(), Busy> {
    static HOLD: OnceLock<std::fs::File> = OnceLock::new();
    let Some(d) = dir() else { return Ok(()) };
    std::fs::create_dir_all(d).map_err(|e| Busy::Other(e.to_string()))?;
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        match std::fs::OpenOptions::new().write(true).create(true).truncate(false).share_mode(0).open(d.join("running.lock")) {
            Ok(f) => {
                let _ = HOLD.set(f);
                Ok(())
            }
            // 32 = 文件正被另一个进程占着
            Err(e) if e.raw_os_error() == Some(32) => Err(Busy::Running),
            Err(e) => Err(Busy::Other(e.to_string())),
        }
    }
    #[cfg(not(windows))]
    {
        let _ = &HOLD;
        Ok(())
    }
}

pub enum Busy {
    /// 这个文件夹里的已经在运行
    Running,
    /// data 文件夹不能用（只读、没权限……）
    Other(String),
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

pub fn path_tag(d: &std::path::Path) -> String {
    use sha2::{Digest, Sha256};
    hex(&Sha256::digest(d.to_string_lossy().to_lowercase().as_bytes())[..8])
}

#[cfg(test)]
mod tests {
    #[test]
    fn each_folder_gets_its_own_tag() {
        let a = super::path_tag(std::path::Path::new(r"D:\Apps\KojooMail\data"));
        assert_eq!(a.len(), 16);
        assert_eq!(a, super::path_tag(std::path::Path::new(r"d:\apps\kojoomail\DATA")), "同一个位置，大小写写法不同也是同一个");
        assert_ne!(a, super::path_tag(std::path::Path::new(r"D:\Apps\KojooMail - 副本\data")), "复制出来的那一份是另一个");
    }
}
