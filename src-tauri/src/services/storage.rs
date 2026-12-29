//! 数据根目录、目录结构、SQLite 连接与应用日志。
//!
//! 铁律：所有业务数据只能落在 `data_root()` 返回的目录下。其他代码一律通过
//! `Paths`（由 `data_root()` 构造）拿路径，不允许自己拼 ~/Library 之类的位置。

use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension};
use tauri::{AppHandle, Manager, Runtime};

/// 唯一的数据根目录入口。
/// - debug 构建：项目里的 `.devdata/`（开发时绝不往 ~/Library 写业务数据）
/// - release 构建：Tauri 的 app_data_dir()，即 ~/Library/Application Support/dev.fo9c.gongjutai/
pub fn data_root<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    if cfg!(debug_assertions) {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .expect("找不到项目根目录")
            .join(".devdata")
    } else {
        app.path().app_data_dir().expect("无法获取 app_data_dir")
    }
}

/// 数据根目录下的固定结构。
#[derive(Clone, Debug)]
pub struct Paths {
    pub root: PathBuf,
    pub config: PathBuf,
    pub db_dir: PathBuf,
    pub logs: PathBuf,
    pub tmp: PathBuf,
    /// 可重新下载的缓存（X 采集的帖子文件），由模块自己限量；随数据目录一起清除，不进备份
    pub cache: PathBuf,
}

impl Paths {
    pub fn new(root: PathBuf) -> Self {
        Self {
            config: root.join("config"),
            db_dir: root.join("db"),
            logs: root.join("logs"),
            tmp: root.join("tmp"),
            cache: root.join("cache"),
            root,
        }
    }
    pub fn db_file(&self) -> PathBuf {
        self.db_dir.join("data.sqlite")
    }

    /// 建好全部子目录，并清空 tmp/。
    pub fn ensure_layout(&self) -> std::io::Result<()> {
        for d in [&self.config, &self.db_dir, &self.logs, &self.tmp, &self.cache] {
            fs::create_dir_all(d)?;
        }
        for entry in fs::read_dir(&self.tmp)?.flatten() {
            let p = entry.path();
            if p.is_dir() {
                let _ = fs::remove_dir_all(&p);
            } else {
                let _ = fs::remove_file(&p);
            }
        }
        // 图片工具（抠图 / 识字 / 转换）的工作副本只服务当前打开的这一张，界面结果不跨启动保留，启动时清掉
        for sub in ["matte", "ocr", "imgconv"] {
            let _ = fs::remove_dir_all(self.cache.join(sub));
        }
        Ok(())
    }
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 用 SQLite 的 strftime 取本地时间字符串，避免为了格式化日期再引入依赖。
pub fn local_time(fmt: &str) -> String {
    Connection::open_in_memory()
        .and_then(|c| c.query_row("SELECT strftime(?1, 'now', 'localtime')", [fmt], |r| r.get(0)))
        .unwrap_or_else(|_| "unknown".into())
}

/// SQLite 连接（单连接 + 互斥锁，写入量很小）。
pub struct Db(pub Mutex<Connection>);

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS samples_raw (
    module_id TEXT    NOT NULL,
    ts        INTEGER NOT NULL,
    value     REAL,
    ok        INTEGER NOT NULL,
    info      TEXT
);
CREATE INDEX IF NOT EXISTS idx_raw_module_ts ON samples_raw(module_id, ts);
CREATE INDEX IF NOT EXISTS idx_raw_ts ON samples_raw(ts);

CREATE TABLE IF NOT EXISTS samples_min (
    module_id TEXT    NOT NULL,
    ts        INTEGER NOT NULL,
    v_avg     REAL,
    v_max     REAL,
    ok_rate   REAL    NOT NULL,
    n         INTEGER NOT NULL,
    n_val     INTEGER NOT NULL,
    PRIMARY KEY (module_id, ts)
);
CREATE INDEX IF NOT EXISTS idx_min_ts ON samples_min(ts);

CREATE TABLE IF NOT EXISTS samples_hour (
    module_id TEXT    NOT NULL,
    ts        INTEGER NOT NULL,
    v_avg     REAL,
    v_max     REAL,
    ok_rate   REAL    NOT NULL,
    n         INTEGER NOT NULL,
    n_val     INTEGER NOT NULL,
    PRIMARY KEY (module_id, ts)
);
CREATE INDEX IF NOT EXISTS idx_hour_ts ON samples_hour(ts);

CREATE TABLE IF NOT EXISTS script_runs (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    module_id   TEXT    NOT NULL,
    started_ts  INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    exit_code   INTEGER,
    timed_out   INTEGER NOT NULL DEFAULT 0,
    stopped     INTEGER NOT NULL DEFAULT 0,
    output      TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_module ON script_runs(module_id, started_ts);

CREATE TABLE IF NOT EXISTS events (
    id        INTEGER PRIMARY KEY AUTOINCREMENT,
    ts        INTEGER NOT NULL,
    module_id TEXT,
    kind      TEXT    NOT NULL,
    message   TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_ts ON events(ts);

CREATE TABLE IF NOT EXISTS net_envs (
    id           INTEGER PRIMARY KEY,
    fingerprint  TEXT UNIQUE NOT NULL,
    name         TEXT NOT NULL,
    kind         TEXT NOT NULL,
    isp          TEXT,
    region       TEXT,
    created_ts   INTEGER,
    last_seen_ts INTEGER
);

CREATE TABLE IF NOT EXISTS net_snapshots (
    ts          INTEGER NOT NULL,
    env_id      INTEGER,
    iface       TEXT,
    local_ip    TEXT,
    isp         TEXT,
    region      TEXT,
    exit_ip     TEXT,
    exit_org    TEXT,
    exit_region TEXT,
    entries     TEXT
);
CREATE INDEX IF NOT EXISTS idx_net_snap_ts ON net_snapshots(ts);

CREATE TABLE IF NOT EXISTS net_ip_info (
    ip     TEXT PRIMARY KEY,
    org    TEXT,
    region TEXT,
    ts     INTEGER
);

CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
"#;

/// 建表（测试里对内存数据库也直接调用）。
pub fn init_schema(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(SCHEMA)?;
    conn.execute_batch(super::subs::SCHEMA)?;
    super::subs::migrate(conn)?;
    conn.execute_batch(super::ledger::SCHEMA)?;
    super::ledger::migrate(conn)?;
    super::lan_sync::ensure_sync_schema(conn)
}

/// 打开 db/data.sqlite：WAL + auto_vacuum=INCREMENTAL。
pub fn open_db(path: &Path) -> rusqlite::Result<Connection> {
    let conn = Connection::open(path)?;
    conn.busy_timeout(std::time::Duration::from_secs(5))?;
    // auto_vacuum 只能在建表前设置；老库需要一次 VACUUM 才会生效
    let mode: i64 = conn.query_row("PRAGMA auto_vacuum", [], |r| r.get(0))?;
    if mode != 2 {
        conn.pragma_update(None, "auto_vacuum", "INCREMENTAL")?;
        conn.execute_batch("VACUUM")?;
    }
    let _: String = conn.pragma_update_and_check(None, "journal_mode", "WAL", |r| r.get(0))?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    init_schema(&conn)?;
    Ok(conn)
}

pub fn meta_get(conn: &Connection, key: &str) -> rusqlite::Result<Option<String>> {
    conn.query_row("SELECT value FROM meta WHERE key = ?1", [key], |r| r.get(0))
        .optional()
}

pub fn meta_set(conn: &Connection, key: &str, value: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO meta(key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![key, value],
    )?;
    Ok(())
}

pub fn insert_event(conn: &Connection, ts: i64, module_id: Option<&str>, kind: &str, message: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO events(ts, module_id, kind, message) VALUES (?1, ?2, ?3, ?4)",
        params![ts, module_id, kind, message],
    )?;
    Ok(())
}

/// 追加一行应用日志到 logs/YYYY-MM-DD.log。
pub fn append_log(paths: &Paths, message: &str) {
    let file = paths.logs.join(format!("{}.log", local_time("%Y-%m-%d")));
    if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(file) {
        let _ = writeln!(f, "{} {}", local_time("%H:%M:%S"), message);
    }
}

/// 同时写事件表和日志文件。
pub fn log_event<R: Runtime>(app: &AppHandle<R>, module_id: Option<&str>, kind: &str, message: &str) {
    let paths = app.state::<Paths>();
    append_log(&paths, &format!("[{kind}]{} {message}", module_id.map(|m| format!(" {m}")).unwrap_or_default()));
    if let Some(db) = app.try_state::<Db>() {
        if let Ok(conn) = db.0.lock() {
            let _ = insert_event(&conn, now_ms(), module_id, kind, message);
        }
    }
}

/// 递归统计目录大小（字节）。
pub fn dir_size(path: &Path) -> u64 {
    let Ok(meta) = fs::symlink_metadata(path) else { return 0 };
    if meta.is_file() {
        return meta.len();
    }
    if !meta.is_dir() {
        return 0;
    }
    fs::read_dir(path)
        .map(|rd| rd.flatten().map(|e| dir_size(&e.path())).sum())
        .unwrap_or(0)
}

/// 跨平台打开 http/https 链接。
pub fn open_url(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("/usr/bin/open");
        c.arg(url);
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("rundll32");
        c.args(["url.dll,FileProtocolHandler", url]);
        c
    };
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(url);
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// 跨平台用系统默认程序打开文件或目录。
pub fn open_path(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("/usr/bin/open");
        c.arg(path);
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("explorer");
        c.arg(path);
        c
    };
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(path);
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// 跨平台在文件管理器中定位并选中文件（如果是目录则直接打开）。
pub fn reveal_path(path: &Path) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("/usr/bin/open");
        if path.is_file() {
            c.arg("-R");
        }
        c.arg(path);
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("explorer");
        if path.is_file() {
            c.arg(format!("/select,{}", path.display()));
        } else {
            c.arg(path);
        }
        c
    };
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    let mut cmd = {
        let target = if path.is_file() { path.parent().unwrap_or(path) } else { path };
        let mut c = std::process::Command::new("xdg-open");
        c.arg(target);
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| e.to_string())
}
