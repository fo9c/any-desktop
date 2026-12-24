//! 账号台账：手动记录在各平台注册的账号，以及它们绑定的邮箱和手机号。
//!
//! 数据：全部在 data.sqlite 的 ledger_accounts / ledger_ids / ledger_links 三张表，不另存文件。
//! 密码按用户要求和其他字段一样存在本地数据库里（工具台完全本地，不联网、不同步）。
//! 分组就是账号上的一个文字字段，没有账号用它时自然消失。
//! 附件（恢复码文件、截图等）复制到数据目录的 ledger_files/<账号 id>/ 下，删账号时一起删。
//! 上限：账号 2000 个、邮箱和手机号 200 个、每个文字字段 4000 字；
//!       附件单个 20MB、每个账号 20 个、全部附件合计 500MB。
//! 删除：数据目录一起删除（清除数据、一键卸载已覆盖），备份会带上附件。

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

use super::storage::{now_ms, Db, Paths};

const MAX_ACCOUNTS: i64 = 2000;
const MAX_IDENTS: i64 = 200;
const MAX_TEXT: usize = 4000;
const MAX_FILE_BYTES: u64 = 20 * 1024 * 1024;
const MAX_FILES_PER_ACCOUNT: i64 = 20;
const MAX_FILES_TOTAL_BYTES: i64 = 500 * 1024 * 1024;

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS ledger_accounts (
    id         INTEGER PRIMARY KEY,
    grp        TEXT    NOT NULL DEFAULT '',
    name       TEXT    NOT NULL,
    url        TEXT    NOT NULL DEFAULT '',
    username   TEXT    NOT NULL DEFAULT '',
    password   TEXT    NOT NULL DEFAULT '',
    note       TEXT    NOT NULL DEFAULT '',
    todo       TEXT    NOT NULL DEFAULT '',
    logo       TEXT,
    created_ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ledger_ids (
    id         INTEGER PRIMARY KEY,
    kind       TEXT    NOT NULL,
    value      TEXT    NOT NULL,
    password   TEXT    NOT NULL DEFAULT '',
    note       TEXT    NOT NULL DEFAULT '',
    color      INTEGER NOT NULL,
    parent_id  INTEGER,
    created_ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ledger_links (
    account_id INTEGER NOT NULL,
    ident_id   INTEGER NOT NULL,
    PRIMARY KEY (account_id, ident_id)
);
CREATE INDEX IF NOT EXISTS idx_ledger_links_ident ON ledger_links(ident_id);
CREATE TABLE IF NOT EXISTS ledger_files (
    id         INTEGER PRIMARY KEY,
    account_id INTEGER NOT NULL,
    name       TEXT    NOT NULL,
    size       INTEGER NOT NULL,
    stored     TEXT    NOT NULL,
    slot       TEXT    NOT NULL DEFAULT 'note',
    created_ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_files_acc ON ledger_files(account_id);
"#;

/// 0.22.0 建的表没有 logo 列，补上
pub fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    let has: bool = conn
        .prepare("SELECT 1 FROM pragma_table_info('ledger_accounts') WHERE name = 'logo'")?
        .exists([])?;
    if !has {
        conn.execute_batch("ALTER TABLE ledger_accounts ADD COLUMN logo TEXT")?;
    }
    // 0.22.3：邮箱 / 手机号的别名（改名前的地址等）挂在主地址下面
    let has: bool = conn.prepare("SELECT 1 FROM pragma_table_info('ledger_ids') WHERE name = 'parent_id'")?.exists([])?;
    if !has {
        conn.execute_batch("ALTER TABLE ledger_ids ADD COLUMN parent_id INTEGER")?;
    }
    // 0.22.4：恢复码（备用验证码）
    let has: bool = conn.prepare("SELECT 1 FROM pragma_table_info('ledger_accounts') WHERE name = 'recovery'")?.exists([])?;
    if !has {
        conn.execute_batch("ALTER TABLE ledger_accounts ADD COLUMN recovery TEXT NOT NULL DEFAULT ''")?;
    }
    // 0.22.5：附件分属「恢复码」或「备注」
    let has: bool = conn.prepare("SELECT 1 FROM pragma_table_info('ledger_files') WHERE name = 'slot'")?.exists([])?;
    if !has {
        conn.execute_batch("ALTER TABLE ledger_files ADD COLUMN slot TEXT NOT NULL DEFAULT 'note'")?;
    }
    // 0.22.7：绑定分主要 / 辅助（备用邮箱、备用手机号）
    let has: bool = conn.prepare("SELECT 1 FROM pragma_table_info('ledger_links') WHERE name = 'backup'")?.exists([])?;
    if !has {
        conn.execute_batch("ALTER TABLE ledger_links ADD COLUMN backup INTEGER NOT NULL DEFAULT 0")?;
    }
    // 0.23.0：提醒带颜色（0 橙 1 红 2 蓝 3 绿 4 紫 5 灰）；邮箱 / 手机号可拖动排序
    let has: bool = conn.prepare("SELECT 1 FROM pragma_table_info('ledger_accounts') WHERE name = 'todo_color'")?.exists([])?;
    if !has {
        conn.execute_batch("ALTER TABLE ledger_accounts ADD COLUMN todo_color INTEGER NOT NULL DEFAULT 0")?;
    }
    let has: bool = conn.prepare("SELECT 1 FROM pragma_table_info('ledger_ids') WHERE name = 'sort'")?.exists([])?;
    if !has {
        conn.execute_batch(
            "ALTER TABLE ledger_ids ADD COLUMN sort INTEGER NOT NULL DEFAULT 0;
             UPDATE ledger_ids SET sort = (SELECT COUNT(*) FROM ledger_ids b WHERE b.created_ts < ledger_ids.created_ts OR (b.created_ts = ledger_ids.created_ts AND b.id < ledger_ids.id));",
        )?;
    }
    // 0.22.8：左栏可拖动排序；老数据按创建先后编号
    let has: bool = conn.prepare("SELECT 1 FROM pragma_table_info('ledger_accounts') WHERE name = 'sort'")?.exists([])?;
    if !has {
        conn.execute_batch(
            "ALTER TABLE ledger_accounts ADD COLUMN sort INTEGER NOT NULL DEFAULT 0;
             UPDATE ledger_accounts SET sort = (SELECT COUNT(*) FROM ledger_accounts b WHERE b.created_ts < ledger_accounts.created_ts OR (b.created_ts = ledger_accounts.created_ts AND b.id < ledger_accounts.id));",
        )?;
    }
    // 0.24.0：右栏多一类「社交账号」（微信、QQ…），记平台；邮箱等也能存恢复码文件
    let has: bool = conn.prepare("SELECT 1 FROM pragma_table_info('ledger_ids') WHERE name = 'platform'")?.exists([])?;
    if !has {
        conn.execute_batch("ALTER TABLE ledger_ids ADD COLUMN platform TEXT NOT NULL DEFAULT ''")?;
    }
    let has: bool = conn.prepare("SELECT 1 FROM pragma_table_info('ledger_files') WHERE name = 'ident_id'")?.exists([])?;
    if !has {
        conn.execute_batch("ALTER TABLE ledger_files ADD COLUMN ident_id INTEGER; CREATE INDEX IF NOT EXISTS idx_ledger_files_ident ON ledger_files(ident_id);")?;
    }
    Ok(())
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct LFile {
    pub id: i64,
    /// 属于账号时是账号 id；属于右栏的一条时为 0，见 ident_id
    pub account_id: i64,
    #[serde(default)]
    pub ident_id: Option<i64>,
    pub name: String,
    pub size: i64,
    /// "recovery"（恢复码）或 "note"（备注）
    pub slot: String,
    pub created_ts: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Account {
    pub id: i64,
    pub group: String,
    pub name: String,
    pub url: String,
    pub username: String,
    pub password: String,
    pub note: String,
    pub todo: String,
    /// 提醒的颜色序号
    pub todo_color: i64,
    /// 恢复码 / 备用验证码，原样多行文字
    pub recovery: String,
    pub files: Vec<LFile>,
    /// 网站图标 data URL（从官网自动抓，subs::subs_fetch_logo 已限 300KB）
    pub logo: Option<String>,
    /// 绑定的邮箱 / 手机号 id
    pub links: Vec<i64>,
    /// links 里属于辅助（备用 / 找回用）的那部分，其余为主要
    pub backups: Vec<i64>,
    pub created_ts: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Ident {
    pub id: i64,
    /// "email"、"phone" 或 "social"
    pub kind: String,
    /// 社交账号的平台（微信、QQ…），其它类型为空
    pub platform: String,
    pub value: String,
    pub password: String,
    pub note: String,
    /// 恢复码文件（最多一个）
    pub files: Vec<LFile>,
    /// 分类色序号，对应 tokens.css 的 --series-N
    pub color: i64,
    /// 别名挂在哪个主地址下；主地址为 null（只有一级）
    pub parent_id: Option<i64>,
    pub created_ts: i64,
}

#[derive(Deserialize)]
pub struct AccountInput {
    pub id: Option<i64>,
    pub group: String,
    pub name: String,
    pub url: String,
    pub username: String,
    pub password: String,
    pub note: String,
    pub todo: String,
    #[serde(default)]
    pub todo_color: i64,
    #[serde(default)]
    pub recovery: String,
    pub logo: Option<String>,
    pub links: Vec<i64>,
    #[serde(default)]
    pub backups: Vec<i64>,
}

#[derive(Deserialize)]
pub struct IdentInput {
    pub id: Option<i64>,
    pub kind: String,
    #[serde(default)]
    pub platform: String,
    pub value: String,
    pub password: String,
    pub note: String,
    pub parent_id: Option<i64>,
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn clip(s: &str) -> String {
    let s = s.trim();
    if s.chars().count() <= MAX_TEXT {
        s.to_string()
    } else {
        s.chars().take(MAX_TEXT).collect()
    }
}

fn accounts(conn: &Connection) -> rusqlite::Result<Vec<Account>> {
    let mut links = std::collections::HashMap::<i64, Vec<i64>>::new();
    let mut backups = std::collections::HashMap::<i64, Vec<i64>>::new();
    let mut st = conn.prepare("SELECT account_id, ident_id, backup FROM ledger_links ORDER BY ident_id")?;
    for r in st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)))? {
        let (a, i, b) = r?;
        links.entry(a).or_default().push(i);
        if b != 0 {
            backups.entry(a).or_default().push(i);
        }
    }
    let mut files = std::collections::HashMap::<i64, Vec<LFile>>::new();
    let mut st = conn.prepare("SELECT id, account_id, name, size, created_ts, slot FROM ledger_files WHERE ident_id IS NULL ORDER BY id")?;
    for r in st.query_map([], |r| Ok(LFile { id: r.get(0)?, account_id: r.get(1)?, ident_id: None, name: r.get(2)?, size: r.get(3)?, created_ts: r.get(4)?, slot: r.get(5)? }))? {
        let f = r?;
        files.entry(f.account_id).or_default().push(f);
    }
    let mut st = conn.prepare("SELECT id, grp, name, url, username, password, note, todo, created_ts, logo, recovery, todo_color FROM ledger_accounts ORDER BY sort, created_ts, id")?;
    let rows = st.query_map([], |r| {
        Ok(Account {
            id: r.get(0)?,
            group: r.get(1)?,
            name: r.get(2)?,
            url: r.get(3)?,
            username: r.get(4)?,
            password: r.get(5)?,
            note: r.get(6)?,
            todo: r.get(7)?,
            todo_color: r.get(11)?,
            logo: r.get(9)?,
            recovery: r.get(10)?,
            files: vec![],
            links: vec![],
            backups: vec![],
            created_ts: r.get(8)?,
        })
    })?;
    let mut out = vec![];
    for a in rows {
        let mut a = a?;
        a.links = links.remove(&a.id).unwrap_or_default();
        a.backups = backups.remove(&a.id).unwrap_or_default();
        a.files = files.remove(&a.id).unwrap_or_default();
        out.push(a);
    }
    Ok(out)
}

fn read_ident(r: &rusqlite::Row) -> rusqlite::Result<Ident> {
    Ok(Ident {
        id: r.get(0)?,
        kind: r.get(1)?,
        value: r.get(2)?,
        password: r.get(3)?,
        note: r.get(4)?,
        color: r.get(5)?,
        created_ts: r.get(6)?,
        parent_id: r.get(7)?,
        platform: r.get(8)?,
        files: vec![],
    })
}
const IDENT_COLS: &str = "id, kind, value, password, note, color, created_ts, parent_id, platform";

fn ident_files(conn: &Connection, only: Option<i64>) -> rusqlite::Result<std::collections::HashMap<i64, Vec<LFile>>> {
    let mut map = std::collections::HashMap::<i64, Vec<LFile>>::new();
    let mut st = conn.prepare("SELECT id, ident_id, name, size, created_ts, slot FROM ledger_files WHERE ident_id IS NOT NULL AND (?1 IS NULL OR ident_id = ?1) ORDER BY id")?;
    for r in st.query_map([only], |r| Ok(LFile { id: r.get(0)?, account_id: 0, ident_id: r.get(1)?, name: r.get(2)?, size: r.get(3)?, created_ts: r.get(4)?, slot: r.get(5)? }))? {
        let f = r?;
        map.entry(f.ident_id.unwrap_or(0)).or_default().push(f);
    }
    Ok(map)
}

fn idents(conn: &Connection) -> rusqlite::Result<Vec<Ident>> {
    let mut files = ident_files(conn, None)?;
    let mut st = conn.prepare(&format!("SELECT {IDENT_COLS} FROM ledger_ids ORDER BY sort, created_ts, id"))?;
    let rows = st.query_map([], read_ident)?;
    rows.map(|r| {
        r.map(|mut i| {
            i.files = files.remove(&i.id).unwrap_or_default();
            i
        })
    })
    .collect()
}

#[tauri::command]
pub fn ledger_list(db: State<'_, Db>) -> Result<Value, String> {
    let conn = db.0.lock().map_err(err)?;
    Ok(serde_json::json!({
        "accounts": accounts(&conn).map_err(err)?,
        "idents": idents(&conn).map_err(err)?,
    }))
}

#[tauri::command]
pub fn ledger_account_save(app: tauri::AppHandle, db: State<'_, Db>, acc: AccountInput) -> Result<Account, String> {
    let name = clip(&acc.name);
    if name.is_empty() {
        return Err("平台名称不能为空".into());
    }
    let mut conn = db.0.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    let vals = (clip(&acc.group), clip(&acc.url), clip(&acc.username), acc.password.chars().take(MAX_TEXT).collect::<String>(), clip(&acc.note), clip(&acc.todo));
    // 图标只收 data URL，再兜一道大小（正常由 subs_fetch_logo 产生，≤300KB）
    let recovery: String = acc.recovery.trim().chars().take(MAX_TEXT).collect();
    let logo = acc.logo.as_ref().filter(|l| l.starts_with("data:image/") && l.len() <= 420 * 1024).cloned();
    let id = match acc.id {
        Some(id) => {
            tx.execute(
                "UPDATE ledger_accounts SET grp=?1, name=?2, url=?3, username=?4, password=?5, note=?6, todo=?7, logo=?8, recovery=?9, todo_color=?11, updated_ts=?12 WHERE id=?10",
                params![vals.0, name, vals.1, vals.2, vals.3, vals.4, vals.5, logo, recovery, id, acc.todo_color.clamp(0, 5), now_ms()],
            )
            .map_err(err)?;
            id
        }
        None => {
            let n: i64 = tx.query_row("SELECT COUNT(*) FROM ledger_accounts", [], |r| r.get(0)).map_err(err)?;
            if n >= MAX_ACCOUNTS {
                return Err(format!("最多记录 {MAX_ACCOUNTS} 个账号"));
            }
            tx.execute(
                "INSERT INTO ledger_accounts(grp, name, url, username, password, note, todo, logo, recovery, created_ts, sort, todo_color) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,(SELECT COALESCE(MAX(sort), -1) + 1 FROM ledger_accounts),?11)",
                params![vals.0, name, vals.1, vals.2, vals.3, vals.4, vals.5, logo, recovery, now_ms(), acc.todo_color.clamp(0, 5)],
            )
            .map_err(err)?;
            tx.last_insert_rowid()
        }
    };
    tx.execute("DELETE FROM ledger_links WHERE account_id = ?1", [id]).map_err(err)?;
    for i in &acc.links {
        let b = acc.backups.contains(i) as i64;
        tx.execute("INSERT OR IGNORE INTO ledger_links(account_id, ident_id, backup) SELECT ?1, id, ?3 FROM ledger_ids WHERE id = ?2", params![id, i, b]).map_err(err)?;
    }
    tx.commit().map_err(err)?;
    let saved = accounts(&conn).map_err(err)?.into_iter().find(|a| a.id == id).ok_or_else(|| "保存失败".to_string())?;
    super::lan::notify_local_data_changed(&app, "ledger");
    Ok(saved)
}

/// 拖动排序后整体写回：按给定先后重新编号，并顺带改分组（拖到别的分组里）
#[derive(Deserialize)]
pub struct OrderItem {
    pub id: i64,
    pub group: String,
}

#[tauri::command]
pub fn ledger_account_order(app: tauri::AppHandle, db: State<'_, Db>, items: Vec<OrderItem>) -> Result<Vec<Account>, String> {
    if items.len() as i64 > MAX_ACCOUNTS {
        return Err("账号太多".into());
    }
    let mut conn = db.0.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    let ts = now_ms();
    for (n, it) in items.iter().enumerate() {
        tx.execute("UPDATE ledger_accounts SET sort = ?1, grp = ?2, updated_ts = ?4 WHERE id = ?3", params![n as i64, clip(&it.group), it.id, ts]).map_err(err)?;
    }
    tx.commit().map_err(err)?;
    let list = accounts(&conn).map_err(err)?;
    super::lan::notify_local_data_changed(&app, "ledger");
    Ok(list)
}

/// 右栏拖动排序后整体写回（别名跟着主地址，前端按显示顺序给全部 id）
#[tauri::command]
pub fn ledger_ident_order(app: tauri::AppHandle, db: State<'_, Db>, ids: Vec<i64>) -> Result<Vec<Ident>, String> {
    if ids.len() as i64 > MAX_IDENTS {
        return Err("条目太多".into());
    }
    let mut conn = db.0.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    let ts = now_ms();
    for (n, id) in ids.iter().enumerate() {
        tx.execute("UPDATE ledger_ids SET sort = ?1, updated_ts = ?3 WHERE id = ?2", params![n as i64, id, ts]).map_err(err)?;
    }
    tx.commit().map_err(err)?;
    let list = idents(&conn).map_err(err)?;
    super::lan::notify_local_data_changed(&app, "ledger");
    Ok(list)
}

#[tauri::command]
pub fn ledger_account_delete(db: State<'_, Db>, paths: State<'_, Paths>, id: i64) -> Result<(), String> {
    let mut conn = db.0.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    tx.execute("DELETE FROM ledger_links WHERE account_id = ?1", [id]).map_err(err)?;
    tx.execute("DELETE FROM ledger_files WHERE ident_id IS NULL AND account_id = ?1", [id]).map_err(err)?;
    tx.execute("DELETE FROM ledger_accounts WHERE id = ?1", [id]).map_err(err)?;
    tx.commit().map_err(err)?;
    let _ = std::fs::remove_dir_all(files_dir(&paths).join(id.to_string()));
    Ok(())
}

// ---------- 附件 ----------

fn files_dir(paths: &Paths) -> std::path::PathBuf {
    paths.root.join("ledger_files")
}

/// 文件名只留安全字符，避免路径穿越
fn safe_name(name: &str) -> String {
    let s: String = name.chars().map(|c| if c == '/' || c == '\\' || c == ':' || c.is_control() { '_' } else { c }).collect();
    let s = s.trim_start_matches('.').to_string();
    if s.is_empty() { "file".into() } else { s.chars().take(120).collect() }
}

/// 附件属于谁：账号，或右栏的一条（邮箱 / 手机号 / 社交账号）
#[derive(Clone, Copy)]
enum Owner {
    Acc(i64),
    Ident(i64),
}
impl Owner {
    fn of(account_id: i64, ident_id: Option<i64>) -> Owner {
        match ident_id {
            Some(i) => Owner::Ident(i),
            None => Owner::Acc(account_id),
        }
    }
    fn dir(self) -> String {
        match self {
            Owner::Acc(a) => a.to_string(),
            Owner::Ident(i) => format!("i{i}"),
        }
    }
    /// SQL 条件（?1 = 主人 id）和主人 id
    fn cond(self) -> (&'static str, i64) {
        match self {
            Owner::Acc(a) => ("ident_id IS NULL AND account_id = ?1", a),
            Owner::Ident(i) => ("ident_id = ?1", i),
        }
    }
}

fn stored_path(paths: &Paths, owner: Owner, stored: &str) -> std::path::PathBuf {
    files_dir(paths).join(owner.dir()).join(stored)
}

enum Src<'a> {
    Path(&'a std::path::Path),
    Text(&'a str),
}

/// 存一个附件：限额检查 → 记一行 → 写文件（失败回滚这一行）。恢复码只留一个文件，新的存好后删掉旧的。
fn store_file(conn: &Connection, paths: &Paths, owner: Owner, name: String, slot: &str, src: Src) -> Result<LFile, String> {
    let size = match &src {
        Src::Path(p) => {
            let meta = std::fs::metadata(p).map_err(|_| "读不到这个文件".to_string())?;
            if !meta.is_file() {
                return Err("只能添加文件".into());
            }
            meta.len()
        }
        Src::Text(t) => t.len() as u64,
    };
    if size > MAX_FILE_BYTES {
        return Err("单个附件不能超过 20MB".into());
    }
    let (cond, oid) = owner.cond();
    let exists_sql = match owner {
        Owner::Acc(_) => "SELECT 1 FROM ledger_accounts WHERE id = ?1",
        Owner::Ident(_) => "SELECT 1 FROM ledger_ids WHERE id = ?1",
    };
    if !conn.prepare(exists_sql).map_err(err)?.exists([oid]).map_err(err)? {
        return Err("这一条不存在".into());
    }
    let (n, total): (i64, i64) = conn
        .query_row(&format!("SELECT (SELECT COUNT(*) FROM ledger_files WHERE {cond}), (SELECT COALESCE(SUM(size), 0) FROM ledger_files)"), [oid], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(err)?;
    if n >= MAX_FILES_PER_ACCOUNT {
        return Err(format!("每个账号最多 {MAX_FILES_PER_ACCOUNT} 个附件"));
    }
    if total + size as i64 > MAX_FILES_TOTAL_BYTES {
        return Err("附件合计已到 500MB 上限".into());
    }
    let ts = now_ms();
    let (account_id, ident_id) = match owner {
        Owner::Acc(a) => (a, None),
        Owner::Ident(i) => (0, Some(i)),
    };
    conn.execute("INSERT INTO ledger_files(account_id, ident_id, name, size, stored, slot, created_ts) VALUES (?1,?2,?3,?4,'',?5,?6)", params![account_id, ident_id, name, size as i64, slot, ts]).map_err(err)?;
    let id = conn.last_insert_rowid();
    let stored = format!("{id}-{name}");
    let dest = stored_path(paths, owner, &stored);
    let written = std::fs::create_dir_all(dest.parent().unwrap()).and_then(|_| match src {
        Src::Path(p) => std::fs::copy(p, &dest).map(|_| ()),
        Src::Text(t) => std::fs::write(&dest, t),
    });
    if let Err(e) = written {
        let _ = conn.execute("DELETE FROM ledger_files WHERE id = ?1", [id]);
        return Err(format!("保存失败：{e}"));
    }
    conn.execute("UPDATE ledger_files SET stored = ?1 WHERE id = ?2", params![stored, id]).map_err(err)?;
    if slot == "recovery" {
        let mut st = conn.prepare(&format!("SELECT stored FROM ledger_files WHERE {cond} AND slot = 'recovery' AND id <> ?2")).map_err(err)?;
        let old: Vec<String> = st.query_map(params![oid, id], |r| r.get(0)).map_err(err)?.filter_map(Result::ok).collect();
        for o in old {
            let _ = std::fs::remove_file(stored_path(paths, owner, &o));
        }
        conn.execute(&format!("DELETE FROM ledger_files WHERE {cond} AND slot = 'recovery' AND id <> ?2"), params![oid, id]).map_err(err)?;
    }
    Ok(LFile { id, account_id, ident_id, name, size: size as i64, slot: slot.into(), created_ts: ts })
}

/// 把用户选的 / 拖进来的文件复制进数据目录
#[tauri::command]
pub fn ledger_file_add(app: tauri::AppHandle, db: State<'_, Db>, paths: State<'_, Paths>, account_id: i64, ident_id: Option<i64>, path: String, slot: Option<String>) -> Result<LFile, String> {
    // 右栏的条目只存恢复码
    let slot = if slot.as_deref() == Some("recovery") || ident_id.is_some() { "recovery" } else { "note" };
    let src = std::path::Path::new(&path);
    let name = safe_name(&src.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default());
    let conn = db.0.lock().map_err(err)?;
    let out = store_file(&conn, &paths, Owner::of(account_id, ident_id), name, slot, Src::Path(src))?;
    super::lan::notify_local_data_changed(&app, "ledger");
    Ok(out)
}

/// 粘贴的恢复码文字存成文本文件（可以点开）
#[tauri::command]
pub fn ledger_file_add_text(app: tauri::AppHandle, db: State<'_, Db>, paths: State<'_, Paths>, account_id: i64, ident_id: Option<i64>, slot: Option<String>, name: String, text: String) -> Result<LFile, String> {
    let slot = if slot.as_deref() == Some("recovery") || ident_id.is_some() { "recovery" } else { "note" };
    if text.trim().is_empty() {
        return Err("内容是空的".into());
    }
    let conn = db.0.lock().map_err(err)?;
    let out = store_file(&conn, &paths, Owner::of(account_id, ident_id), safe_name(&name), slot, Src::Text(&text))?;
    super::lan::notify_local_data_changed(&app, "ledger");
    Ok(out)
}

fn file_path(db: &State<'_, Db>, paths: &Paths, id: i64) -> Result<std::path::PathBuf, String> {
    let conn = db.0.lock().map_err(err)?;
    let (acc, ident, stored): (i64, Option<i64>, String) = conn
        .query_row("SELECT account_id, ident_id, stored FROM ledger_files WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()
        .map_err(err)?
        .ok_or("附件不存在")?;
    Ok(stored_path(paths, Owner::of(acc, ident), &stored))
}

/// 用系统默认应用打开附件
#[tauri::command]
pub fn ledger_file_open(db: State<'_, Db>, paths: State<'_, Paths>, id: i64) -> Result<(), String> {
    let p = file_path(&db, &paths, id)?;
    if !p.is_file() {
        return Err("附件文件丢失了".into());
    }
    super::storage::open_path(&p)
}

#[tauri::command]
pub fn ledger_file_delete(db: State<'_, Db>, paths: State<'_, Paths>, id: i64) -> Result<(), String> {
    let p = file_path(&db, &paths, id)?;
    let conn = db.0.lock().map_err(err)?;
    conn.execute("DELETE FROM ledger_files WHERE id = ?1", [id]).map_err(err)?;
    let _ = std::fs::remove_file(p);
    Ok(())
}

#[tauri::command]
pub fn ledger_ident_save(app: tauri::AppHandle, db: State<'_, Db>, ident: IdentInput) -> Result<Ident, String> {
    // 手机号只存数字（和开头的 +），空格、横线是显示用的
    let value = if ident.kind == "phone" { clip(&ident.value).chars().filter(|c| c.is_ascii_digit() || *c == '+').collect() } else { clip(&ident.value) };
    if value.is_empty() {
        return Err("不能为空".into());
    }
    let kind = match ident.kind.as_str() {
        "phone" => "phone",
        "social" => "social",
        _ => "email",
    };
    let platform = if kind == "social" { clip(&ident.platform) } else { String::new() };
    let password: String = ident.password.chars().take(MAX_TEXT).collect();
    let note = clip(&ident.note);
    let conn = db.0.lock().map_err(err)?;
    // 别名只挂一级：父地址必须存在且本身不是别名；别名跟随父地址的类型和颜色
    let parent: Option<(i64, String, i64)> = match ident.parent_id {
        Some(p) => Some(
            conn.query_row("SELECT id, kind, color FROM ledger_ids WHERE id = ?1 AND parent_id IS NULL", [p], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .optional()
                .map_err(err)?
                .ok_or("主地址不存在")?,
        ),
        None => None,
    };
    let kind = parent.as_ref().map(|p| p.1.as_str()).unwrap_or(kind);
    let id = match ident.id {
        Some(id) => {
            conn.execute("UPDATE ledger_ids SET kind=?1, value=?2, password=?3, note=?4, platform=?5, updated_ts=?7 WHERE id=?6", params![kind, value, password, note, platform, id, now_ms()]).map_err(err)?;
            conn.execute("UPDATE ledger_ids SET kind=?1, updated_ts=?3 WHERE parent_id=?2", params![kind, id, now_ms()]).map_err(err)?;
            id
        }
        None => {
            let n: i64 = conn.query_row("SELECT COUNT(*) FROM ledger_ids", [], |r| r.get(0)).map_err(err)?;
            if n >= MAX_IDENTS {
                return Err(format!("右栏最多记录 {MAX_IDENTS} 条"));
            }
            let roots: i64 = conn.query_row("SELECT COUNT(*) FROM ledger_ids WHERE parent_id IS NULL", [], |r| r.get(0)).map_err(err)?;
            let color = parent.as_ref().map(|p| p.2).unwrap_or(roots % 6 + 1);
            conn.execute(
                "INSERT INTO ledger_ids(kind, value, password, note, color, parent_id, created_ts, sort, platform) VALUES (?1,?2,?3,?4,?5,?6,?7,(SELECT COALESCE(MAX(sort), -1) + 1 FROM ledger_ids),?8)",
                params![kind, value, password, note, color, parent.as_ref().map(|p| p.0), now_ms(), platform],
            )
            .map_err(err)?;
            conn.last_insert_rowid()
        }
    };
    let mut out = conn.query_row(&format!("SELECT {IDENT_COLS} FROM ledger_ids WHERE id = ?1"), [id], read_ident).optional().map_err(err)?.ok_or("保存失败")?;
    out.files = ident_files(&conn, Some(id)).map_err(err)?.remove(&id).unwrap_or_default();
    super::lan::notify_local_data_changed(&app, "ledger");
    Ok(out)
}

#[tauri::command]
pub fn ledger_ident_delete(db: State<'_, Db>, paths: State<'_, Paths>, id: i64) -> Result<(), String> {
    let mut conn = db.0.lock().map_err(err)?;
    let gone: Vec<i64> = conn
        .prepare("SELECT id FROM ledger_ids WHERE id = ?1 OR parent_id = ?1")
        .map_err(err)?
        .query_map([id], |r| r.get(0))
        .map_err(err)?
        .filter_map(Result::ok)
        .collect();
    let tx = conn.transaction().map_err(err)?;
    tx.execute("DELETE FROM ledger_files WHERE ident_id = ?1 OR ident_id IN (SELECT id FROM ledger_ids WHERE parent_id = ?1)", [id]).map_err(err)?;
    // 删主地址时它的别名一起删
    tx.execute("DELETE FROM ledger_links WHERE ident_id = ?1 OR ident_id IN (SELECT id FROM ledger_ids WHERE parent_id = ?1)", [id]).map_err(err)?;
    tx.execute("DELETE FROM ledger_ids WHERE id = ?1 OR parent_id = ?1", [id]).map_err(err)?;
    tx.commit().map_err(err)?;
    for i in gone {
        let _ = std::fs::remove_dir_all(files_dir(&paths).join(Owner::Ident(i).dir()));
    }
    Ok(())
}
