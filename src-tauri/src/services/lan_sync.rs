//! 局域网端到端加密数据同步（X25519 + ChaCha20-Poly1305）。
//!
//! 仅在已信任设备间运行，同步：
//! - 账号台账（ledger_ids / ledger_accounts / ledger_links / ledger_files 及附件文件）
//! - 订阅管理（sub_groups / subs / sub_payments）
//! - 基础配置（config/fx.json / config/netwatch.json）

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use chacha20poly1305::aead::{Aead, KeyInit};
use chacha20poly1305::{ChaCha20Poly1305, Nonce};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey as X25519Public, StaticSecret as X25519Secret};

use super::storage::{now_ms, Paths};

const MAX_SYNC_FILE_BYTES: u64 = 20 * 1024 * 1024;
const CONFIG_FILES: [&str; 2] = ["fx.json", "netwatch.json"];

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SyncScopes {
    pub ledger: bool,
    pub subs: bool,
    pub config: bool,
}

impl Default for SyncScopes {
    fn default() -> Self {
        Self { ledger: true, subs: true, config: true }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct SyncSummary {
    pub peer_id: String,
    pub peer_name: String,
    pub accounts_merged: usize,
    pub idents_merged: usize,
    pub files_merged: usize,
    pub subs_merged: usize,
    pub configs_merged: usize,
    pub ts: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct SyncIdent {
    sync_id: String,
    updated_ts: i64,
    kind: String,
    platform: String,
    value: String,
    password: String,
    note: String,
    color: i64,
    parent_sync_id: Option<String>,
    sort: i64,
    created_ts: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct SyncAccount {
    sync_id: String,
    updated_ts: i64,
    grp: String,
    name: String,
    url: String,
    username: String,
    password: String,
    note: String,
    todo: String,
    todo_color: i64,
    recovery: String,
    logo: Option<String>,
    sort: i64,
    created_ts: i64,
    links: Vec<(String, i64)>, // (ident_sync_id, backup)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct SyncFile {
    sync_id: String,
    updated_ts: i64,
    account_sync_id: Option<String>,
    ident_sync_id: Option<String>,
    name: String,
    size: i64,
    slot: String,
    created_ts: i64,
    data_b64: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct SyncSubGroup {
    sync_id: String,
    updated_ts: i64,
    name: String,
    color: i64,
    sort: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct SyncSub {
    sync_id: String,
    updated_ts: i64,
    group_sync_id: String,
    name: String,
    domain: String,
    logo: Option<String>,
    amount: f64,
    currency: String,
    cycle: i64,
    start_date: String,
    due_date: String,
    created_ts: i64,
    #[serde(default)]
    voided: bool,
    #[serde(default)]
    voided_ts: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct SyncSubPayment {
    sync_id: String,
    updated_ts: i64,
    sub_sync_id: String,
    paid_ts: i64,
    due_date: String,
    amount: f64,
    currency: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct SyncConfigFile {
    name: String,
    updated_ts: i64,
    content: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct SyncBundle {
    pub v: u8,
    pub ts: i64,
    idents: Vec<SyncIdent>,
    accounts: Vec<SyncAccount>,
    files: Vec<SyncFile>,
    sub_groups: Vec<SyncSubGroup>,
    subs: Vec<SyncSub>,
    sub_payments: Vec<SyncSubPayment>,
    configs: Vec<SyncConfigFile>,
}

// ---------- 加密（X25519 + ChaCha20-Poly1305） ----------

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut b = [0u8; N];
    let _ = getrandom::fill(&mut b);
    b
}

fn new_sync_id() -> String {
    let b = random_bytes::<12>();
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    format!("s-{hex}")
}

pub fn new_ephemeral_keypair() -> (X25519Secret, [u8; 32]) {
    let secret = X25519Secret::from(random_bytes::<32>());
    let pubkey = X25519Public::from(&secret).to_bytes();
    (secret, pubkey)
}

pub fn derive_session_key(secret: &X25519Secret, peer_pub: [u8; 32], pk_a: &str, pk_b: &str) -> [u8; 32] {
    let shared = secret.diffie_hellman(&X25519Public::from(peer_pub));
    let (first, second) = if pk_a <= pk_b { (pk_a, pk_b) } else { (pk_b, pk_a) };
    let mut h = Sha256::new();
    h.update(b"any-lan-sync-v1:");
    h.update(shared.as_bytes());
    h.update(first.as_bytes());
    h.update(b":");
    h.update(second.as_bytes());
    h.finalize().into()
}

pub fn encrypt_raw(key: &[u8; 32], plain: &[u8]) -> Result<Vec<u8>, String> {
    let cipher = ChaCha20Poly1305::new(key.into());
    let nonce_bytes = random_bytes::<12>();
    let nonce = Nonce::from_slice(&nonce_bytes);
    let mut ct = cipher.encrypt(nonce, plain).map_err(|_| "加密失败".to_string())?;
    let mut out = Vec::with_capacity(12 + ct.len());
    out.extend_from_slice(&nonce_bytes);
    out.append(&mut ct);
    Ok(out)
}

pub fn decrypt_raw(key: &[u8; 32], data: &[u8]) -> Result<Vec<u8>, String> {
    if data.len() < 12 + 16 {
        return Err("密文长度无效".into());
    }
    let cipher = ChaCha20Poly1305::new(key.into());
    let nonce = Nonce::from_slice(&data[..12]);
    cipher
        .decrypt(nonce, &data[12..])
        .map_err(|_| "解密失败或数据被篡改".to_string())
}

pub fn encrypt_bundle(key: &[u8; 32], bundle: &SyncBundle) -> Result<Vec<u8>, String> {
    let plain = serde_json::to_vec(bundle).map_err(|e| format!("序列化同步数据失败：{e}"))?;
    let cipher = ChaCha20Poly1305::new(key.into());
    let nonce_bytes = random_bytes::<12>();
    let nonce = Nonce::from_slice(&nonce_bytes);
    let mut ct = cipher.encrypt(nonce, plain.as_ref()).map_err(|_| "同步数据加密失败".to_string())?;
    let mut out = Vec::with_capacity(12 + ct.len());
    out.extend_from_slice(&nonce_bytes);
    out.append(&mut ct);
    Ok(out)
}

pub fn decrypt_bundle(key: &[u8; 32], data: &[u8]) -> Result<SyncBundle, String> {
    if data.len() < 13 {
        return Err("加密数据包过短".into());
    }
    let cipher = ChaCha20Poly1305::new(key.into());
    let nonce = Nonce::from_slice(&data[..12]);
    let plain = cipher.decrypt(nonce, &data[12..]).map_err(|_| "同步数据解密失败（密钥或内容校验不通过）".to_string())?;
    serde_json::from_slice(&plain).map_err(|e| format!("同步数据解析失败：{e}"))
}

// ---------- 数据库迁移（兼容旧库） ----------

fn add_col_if_missing(conn: &Connection, table: &str, col: &str, ddl: &str) -> rusqlite::Result<()> {
    let has: bool = conn
        .prepare(&format!("SELECT 1 FROM pragma_table_info('{table}') WHERE name = ?1"))?
        .exists([col])?;
    if !has {
        conn.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {ddl}"))?;
    }
    Ok(())
}

pub fn ensure_sync_schema(conn: &Connection) -> rusqlite::Result<()> {
    for table in ["ledger_accounts", "ledger_ids", "ledger_files", "sub_groups", "subs", "sub_payments"] {
        add_col_if_missing(conn, table, "sync_id", "sync_id TEXT NOT NULL DEFAULT ''")?;
        add_col_if_missing(conn, table, "updated_ts", "updated_ts INTEGER NOT NULL DEFAULT 0")?;
    }
    Ok(())
}

fn backfill_table(conn: &Connection, table: &str, ts_col: Option<&str>) -> rusqlite::Result<()> {
    let sql = match ts_col {
        Some(c) => format!("SELECT id, {c} FROM {table} WHERE sync_id = '' OR updated_ts = 0"),
        None => format!("SELECT id, 0 FROM {table} WHERE sync_id = '' OR updated_ts = 0"),
    };
    let mut st = conn.prepare(&sql)?;
    let rows: Vec<(i64, i64)> = st
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?
        .filter_map(Result::ok)
        .collect();
    let now = now_ms();
    for (id, created) in rows {
        let cur_sid: String = conn.query_row(&format!("SELECT sync_id FROM {table} WHERE id = ?1"), [id], |r| r.get(0))?;
        let sid = if cur_sid.is_empty() { new_sync_id() } else { cur_sid };
        let ts = if created > 0 { created } else { now };
        conn.execute(
            &format!("UPDATE {table} SET sync_id = ?1, updated_ts = CASE WHEN updated_ts = 0 THEN ?2 ELSE updated_ts END WHERE id = ?3"),
            params![sid, ts, id],
        )?;
    }
    Ok(())
}

pub fn ensure_all_sync_ids(conn: &Connection) -> rusqlite::Result<()> {
    ensure_sync_schema(conn)?;
    backfill_table(conn, "ledger_ids", Some("created_ts"))?;
    backfill_table(conn, "ledger_accounts", Some("created_ts"))?;
    backfill_table(conn, "ledger_files", Some("created_ts"))?;
    backfill_table(conn, "sub_groups", None)?;
    backfill_table(conn, "subs", Some("created_ts"))?;
    backfill_table(conn, "sub_payments", Some("paid_ts"))?;
    Ok(())
}

fn file_mtime_ms(p: &Path) -> i64 {
    std::fs::metadata(p)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn ledger_file_path(paths: &Paths, account_id: i64, ident_id: Option<i64>, stored: &str) -> PathBuf {
    let dir = match ident_id {
        Some(iid) => format!("id_{iid}"),
        None => account_id.to_string(),
    };
    paths.root.join("ledger_files").join(dir).join(stored)
}

// ---------- 导出与合并 ----------

pub fn export_bundle(conn: &Connection, paths: &Paths, scopes: &SyncScopes) -> Result<SyncBundle, String> {
    ensure_all_sync_ids(conn).map_err(|e| e.to_string())?;
    let mut bundle = SyncBundle { v: 1, ts: now_ms(), ..Default::default() };

    if scopes.ledger {
        let mut id_to_sid: HashMap<i64, String> = HashMap::new();
        {
            let mut st = conn.prepare("SELECT id, sync_id FROM ledger_ids").map_err(|e| e.to_string())?;
            for row in st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))).map_err(|e| e.to_string())?.flatten() {
                id_to_sid.insert(row.0, row.1);
            }
        }
        {
            let mut st = conn
                .prepare("SELECT sync_id, updated_ts, kind, platform, value, password, note, color, parent_id, sort, created_ts FROM ledger_ids ORDER BY parent_id IS NOT NULL, sort, id")
                .map_err(|e| e.to_string())?;
            bundle.idents = st
                .query_map([], |r| {
                    let parent_id: Option<i64> = r.get(8)?;
                    Ok(SyncIdent {
                        sync_id: r.get(0)?,
                        updated_ts: r.get(1)?,
                        kind: r.get(2)?,
                        platform: r.get(3)?,
                        value: r.get(4)?,
                        password: r.get(5)?,
                        note: r.get(6)?,
                        color: r.get(7)?,
                        parent_sync_id: parent_id.and_then(|pid| id_to_sid.get(&pid).cloned()),
                        sort: r.get(9)?,
                        created_ts: r.get(10)?,
                    })
                })
                .map_err(|e| e.to_string())?
                .filter_map(Result::ok)
                .collect();
        }

        let mut acc_to_sid: HashMap<i64, String> = HashMap::new();
        let mut links_map: HashMap<i64, Vec<(String, i64)>> = HashMap::new();
        {
            let mut st = conn.prepare("SELECT account_id, ident_id, backup FROM ledger_links").map_err(|e| e.to_string())?;
            for row in st.query_map([], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?))).map_err(|e| e.to_string())?.flatten() {
                if let Some(isid) = id_to_sid.get(&row.1) {
                    links_map.entry(row.0).or_default().push((isid.clone(), row.2));
                }
            }
        }
        {
            let mut st = conn
                .prepare("SELECT id, sync_id, updated_ts, grp, name, url, username, password, note, todo, todo_color, recovery, logo, sort, created_ts FROM ledger_accounts ORDER BY sort, id")
                .map_err(|e| e.to_string())?;
            bundle.accounts = st
                .query_map([], |r| {
                    let id: i64 = r.get(0)?;
                    let sid: String = r.get(1)?;
                    acc_to_sid.insert(id, sid.clone());
                    Ok(SyncAccount {
                        sync_id: sid,
                        updated_ts: r.get(2)?,
                        grp: r.get(3)?,
                        name: r.get(4)?,
                        url: r.get(5)?,
                        username: r.get(6)?,
                        password: r.get(7)?,
                        note: r.get(8)?,
                        todo: r.get(9)?,
                        todo_color: r.get(10)?,
                        recovery: r.get(11)?,
                        logo: r.get(12)?,
                        sort: r.get(13)?,
                        created_ts: r.get(14)?,
                        links: links_map.remove(&id).unwrap_or_default(),
                    })
                })
                .map_err(|e| e.to_string())?
                .filter_map(Result::ok)
                .collect();
        }
        {
            let mut st = conn
                .prepare("SELECT sync_id, updated_ts, account_id, ident_id, name, size, stored, slot, created_ts FROM ledger_files")
                .map_err(|e| e.to_string())?;
            let rows: Vec<(String, i64, i64, Option<i64>, String, i64, String, String, i64)> = st
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?)))
                .map_err(|e| e.to_string())?
                .filter_map(Result::ok)
                .collect();
            for (sid, updated_ts, account_id, ident_id, name, size, stored, slot, created_ts) in rows {
                let p = ledger_file_path(paths, account_id, ident_id, &stored);
                let Ok(meta) = std::fs::metadata(&p) else { continue };
                if !meta.is_file() || meta.len() > MAX_SYNC_FILE_BYTES {
                    continue;
                }
                let Ok(bytes) = std::fs::read(&p) else { continue };
                bundle.files.push(SyncFile {
                    sync_id: sid,
                    updated_ts,
                    account_sync_id: if ident_id.is_none() { acc_to_sid.get(&account_id).cloned() } else { None },
                    ident_sync_id: ident_id.and_then(|iid| id_to_sid.get(&iid).cloned()),
                    name,
                    size,
                    slot,
                    created_ts,
                    data_b64: B64.encode(bytes),
                });
            }
        }
    }

    if scopes.subs {
        let mut grp_to_sid: HashMap<i64, String> = HashMap::new();
        {
            let mut st = conn.prepare("SELECT id, sync_id, updated_ts, name, color, sort FROM sub_groups ORDER BY sort, id").map_err(|e| e.to_string())?;
            bundle.sub_groups = st
                .query_map([], |r| {
                    let id: i64 = r.get(0)?;
                    let sid: String = r.get(1)?;
                    grp_to_sid.insert(id, sid.clone());
                    Ok(SyncSubGroup { sync_id: sid, updated_ts: r.get(2)?, name: r.get(3)?, color: r.get(4)?, sort: r.get(5)? })
                })
                .map_err(|e| e.to_string())?
                .filter_map(Result::ok)
                .collect();
        }
        let mut sub_to_sid: HashMap<i64, String> = HashMap::new();
        {
            let mut st = conn
                .prepare("SELECT id, sync_id, updated_ts, group_id, name, domain, logo, amount, currency, cycle, start_date, due_date, created_ts, voided, voided_ts FROM subs ORDER BY id")
                .map_err(|e| e.to_string())?;
            bundle.subs = st
                .query_map([], |r| {
                    let id: i64 = r.get(0)?;
                    let sid: String = r.get(1)?;
                    let gid: i64 = r.get(3)?;
                    sub_to_sid.insert(id, sid.clone());
                    Ok(SyncSub {
                        sync_id: sid,
                        updated_ts: r.get(2)?,
                        group_sync_id: grp_to_sid.get(&gid).cloned().unwrap_or_default(),
                        name: r.get(4)?,
                        domain: r.get(5)?,
                        logo: r.get(6)?,
                        amount: r.get(7)?,
                        currency: r.get(8)?,
                        cycle: r.get(9)?,
                        start_date: r.get(10)?,
                        due_date: r.get(11)?,
                        created_ts: r.get(12)?,
                        voided: r.get::<_, i64>(13).unwrap_or(0) != 0,
                        voided_ts: r.get(14)?,
                    })
                })
                .map_err(|e| e.to_string())?
                .filter_map(Result::ok)
                .collect();
        }
        {
            let mut st = conn
                .prepare("SELECT sync_id, updated_ts, sub_id, paid_ts, due_date, amount, currency FROM sub_payments")
                .map_err(|e| e.to_string())?;
            bundle.sub_payments = st
                .query_map([], |r| {
                    let sub_id: i64 = r.get(2)?;
                    Ok(SyncSubPayment {
                        sync_id: r.get(0)?,
                        updated_ts: r.get(1)?,
                        sub_sync_id: sub_to_sid.get(&sub_id).cloned().unwrap_or_default(),
                        paid_ts: r.get(3)?,
                        due_date: r.get(4)?,
                        amount: r.get(5)?,
                        currency: r.get(6)?,
                    })
                })
                .map_err(|e| e.to_string())?
                .filter_map(Result::ok)
                .filter(|p| !p.sub_sync_id.is_empty())
                .collect();
        }
    }

    if scopes.config {
        for name in CONFIG_FILES {
            let p = paths.config.join(name);
            if let Ok(content) = std::fs::read_to_string(&p) {
                bundle.configs.push(SyncConfigFile {
                    name: name.into(),
                    updated_ts: file_mtime_ms(&p),
                    content,
                });
            }
        }
    }

    Ok(bundle)
}

pub fn merge_bundle(
    conn: &mut Connection,
    paths: &Paths,
    remote: &SyncBundle,
    scopes: &SyncScopes,
    peer_id: &str,
    peer_name: &str,
) -> Result<SyncSummary, String> {
    ensure_all_sync_ids(conn).map_err(|e| e.to_string())?;
    let mut sum = SyncSummary {
        peer_id: peer_id.into(),
        peer_name: peer_name.into(),
        ts: now_ms(),
        ..Default::default()
    };

    let tx = conn.transaction().map_err(|e| e.to_string())?;

    if scopes.ledger {
        let mut ident_sid_to_id: HashMap<String, i64> = HashMap::new();
        {
            let mut st = tx.prepare("SELECT sync_id, id FROM ledger_ids").map_err(|e| e.to_string())?;
            for r in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))).map_err(|e| e.to_string())?.flatten() {
                ident_sid_to_id.insert(r.0, r.1);
            }
        }

        // 先合主地址，再合别名（避免父地址尚未插入）
        for pass in [false, true] {
            for ri in remote.idents.iter().filter(|x| x.parent_sync_id.is_some() == pass) {
                let parent_id = ri.parent_sync_id.as_ref().and_then(|ps| ident_sid_to_id.get(ps).copied());
                let existing: Option<(i64, i64)> = tx
                    .query_row("SELECT id, updated_ts FROM ledger_ids WHERE sync_id = ?1", [&ri.sync_id], |r| Ok((r.get(0)?, r.get(1)?)))
                    .optional()
                    .map_err(|e| e.to_string())?
                    .or_else(|| {
                        tx.query_row(
                            "SELECT id, updated_ts FROM ledger_ids WHERE kind = ?1 AND value = ?2 AND platform = ?3 LIMIT 1",
                            params![ri.kind, ri.value, ri.platform],
                            |r| Ok((r.get(0)?, r.get(1)?)),
                        )
                        .optional()
                        .ok()
                        .flatten()
                    });
                match existing {
                    Some((local_id, local_ts)) => {
                        if ri.updated_ts > local_ts {
                            tx.execute(
                                "UPDATE ledger_ids SET sync_id=?1, updated_ts=?2, kind=?3, platform=?4, value=?5, password=?6, note=?7, color=?8, parent_id=?9, sort=?10 WHERE id=?11",
                                params![ri.sync_id, ri.updated_ts, ri.kind, ri.platform, ri.value, ri.password, ri.note, ri.color, parent_id, ri.sort, local_id],
                            )
                            .map_err(|e| e.to_string())?;
                            sum.idents_merged += 1;
                        }
                        ident_sid_to_id.insert(ri.sync_id.clone(), local_id);
                    }
                    None => {
                        tx.execute(
                            "INSERT INTO ledger_ids(sync_id, updated_ts, kind, platform, value, password, note, color, parent_id, sort, created_ts) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
                            params![ri.sync_id, ri.updated_ts, ri.kind, ri.platform, ri.value, ri.password, ri.note, ri.color, parent_id, ri.sort, ri.created_ts],
                        )
                        .map_err(|e| e.to_string())?;
                        let nid = tx.last_insert_rowid();
                        ident_sid_to_id.insert(ri.sync_id.clone(), nid);
                        sum.idents_merged += 1;
                    }
                }
            }
        }

        let mut acc_sid_to_id: HashMap<String, i64> = HashMap::new();
        {
            let mut st = tx.prepare("SELECT sync_id, id FROM ledger_accounts").map_err(|e| e.to_string())?;
            for r in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))).map_err(|e| e.to_string())?.flatten() {
                acc_sid_to_id.insert(r.0, r.1);
            }
        }
        for ra in &remote.accounts {
            let existing: Option<(i64, i64)> = tx
                .query_row("SELECT id, updated_ts FROM ledger_accounts WHERE sync_id = ?1", [&ra.sync_id], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()
                .map_err(|e| e.to_string())?
                .or_else(|| {
                    tx.query_row(
                        "SELECT id, updated_ts FROM ledger_accounts WHERE name = ?1 AND username = ?2 AND url = ?3 LIMIT 1",
                        params![ra.name, ra.username, ra.url],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()
                    .ok()
                    .flatten()
                });
            let (local_id, write_links) = match existing {
                Some((local_id, local_ts)) => {
                    if ra.updated_ts > local_ts {
                        tx.execute(
                            "UPDATE ledger_accounts SET sync_id=?1, updated_ts=?2, grp=?3, name=?4, url=?5, username=?6, password=?7, note=?8, todo=?9, todo_color=?10, recovery=?11, logo=?12, sort=?13 WHERE id=?14",
                            params![ra.sync_id, ra.updated_ts, ra.grp, ra.name, ra.url, ra.username, ra.password, ra.note, ra.todo, ra.todo_color, ra.recovery, ra.logo, ra.sort, local_id],
                        )
                        .map_err(|e| e.to_string())?;
                        sum.accounts_merged += 1;
                        (local_id, true)
                    } else {
                        (local_id, false)
                    }
                }
                None => {
                    tx.execute(
                        "INSERT INTO ledger_accounts(sync_id, updated_ts, grp, name, url, username, password, note, todo, todo_color, recovery, logo, sort, created_ts) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
                        params![ra.sync_id, ra.updated_ts, ra.grp, ra.name, ra.url, ra.username, ra.password, ra.note, ra.todo, ra.todo_color, ra.recovery, ra.logo, ra.sort, ra.created_ts],
                    )
                    .map_err(|e| e.to_string())?;
                    sum.accounts_merged += 1;
                    (tx.last_insert_rowid(), true)
                }
            };
            acc_sid_to_id.insert(ra.sync_id.clone(), local_id);
            if write_links {
                tx.execute("DELETE FROM ledger_links WHERE account_id = ?1", [local_id]).map_err(|e| e.to_string())?;
                for (isid, backup) in &ra.links {
                    if let Some(&iid) = ident_sid_to_id.get(isid) {
                        tx.execute(
                            "INSERT OR IGNORE INTO ledger_links(account_id, ident_id, backup) VALUES (?1, ?2, ?3)",
                            params![local_id, iid, backup],
                        )
                        .map_err(|e| e.to_string())?;
                    }
                }
            }
        }

        // 附件合并
        for rf in &remote.files {
            let exists: bool = tx
                .query_row("SELECT 1 FROM ledger_files WHERE sync_id = ?1", [&rf.sync_id], |_| Ok(true))
                .optional()
                .map_err(|e| e.to_string())?
                .unwrap_or(false);
            if exists {
                continue;
            }
            let (acc_id, ident_id) = if let Some(isid) = &rf.ident_sync_id {
                let Some(&iid) = ident_sid_to_id.get(isid) else { continue };
                (0i64, Some(iid))
            } else if let Some(asid) = &rf.account_sync_id {
                let Some(&aid) = acc_sid_to_id.get(asid) else { continue };
                (aid, None)
            } else {
                continue;
            };
            let Ok(bytes) = B64.decode(&rf.data_b64) else { continue };
            let ext = Path::new(&rf.name).extension().and_then(|e| e.to_str()).unwrap_or("bin");
            let stored = format!("{}.{ext}", rf.sync_id);
            let dest = ledger_file_path(paths, acc_id, ident_id, &stored);
            if let Some(parent) = dest.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            if std::fs::write(&dest, &bytes).is_err() {
                continue;
            }
            tx.execute(
                "INSERT INTO ledger_files(sync_id, updated_ts, account_id, ident_id, name, size, stored, slot, created_ts) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                params![rf.sync_id, rf.updated_ts, acc_id, ident_id, rf.name, rf.size, stored, rf.slot, rf.created_ts],
            )
            .map_err(|e| e.to_string())?;
            sum.files_merged += 1;
        }
    }

    if scopes.subs {
        let mut grp_sid_to_id: HashMap<String, i64> = HashMap::new();
        {
            let mut st = tx.prepare("SELECT sync_id, id FROM sub_groups").map_err(|e| e.to_string())?;
            for r in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))).map_err(|e| e.to_string())?.flatten() {
                grp_sid_to_id.insert(r.0, r.1);
            }
        }
        for rg in &remote.sub_groups {
            let existing: Option<(i64, i64)> = tx
                .query_row("SELECT id, updated_ts FROM sub_groups WHERE sync_id = ?1", [&rg.sync_id], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()
                .map_err(|e| e.to_string())?
                .or_else(|| {
                    tx.query_row("SELECT id, updated_ts FROM sub_groups WHERE name = ?1 LIMIT 1", [&rg.name], |r| Ok((r.get(0)?, r.get(1)?)))
                        .optional()
                        .ok()
                        .flatten()
                });
            match existing {
                Some((local_id, local_ts)) => {
                    if rg.updated_ts > local_ts {
                        tx.execute(
                            "UPDATE sub_groups SET sync_id=?1, updated_ts=?2, name=?3, color=?4, sort=?5 WHERE id=?6",
                            params![rg.sync_id, rg.updated_ts, rg.name, rg.color, rg.sort, local_id],
                        )
                        .map_err(|e| e.to_string())?;
                    }
                    grp_sid_to_id.insert(rg.sync_id.clone(), local_id);
                }
                None => {
                    tx.execute(
                        "INSERT INTO sub_groups(sync_id, updated_ts, name, color, sort) VALUES (?1,?2,?3,?4,?5)",
                        params![rg.sync_id, rg.updated_ts, rg.name, rg.color, rg.sort],
                    )
                    .map_err(|e| e.to_string())?;
                    grp_sid_to_id.insert(rg.sync_id.clone(), tx.last_insert_rowid());
                }
            }
        }

        let mut sub_sid_to_id: HashMap<String, i64> = HashMap::new();
        {
            let mut st = tx.prepare("SELECT sync_id, id FROM subs").map_err(|e| e.to_string())?;
            for r in st.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))).map_err(|e| e.to_string())?.flatten() {
                sub_sid_to_id.insert(r.0, r.1);
            }
        }
        let fallback_gid: i64 = tx.query_row("SELECT id FROM sub_groups ORDER BY sort, id LIMIT 1", [], |r| r.get(0)).unwrap_or(1);
        for rs in &remote.subs {
            let gid = grp_sid_to_id.get(&rs.group_sync_id).copied().unwrap_or(fallback_gid);
            let existing: Option<(i64, i64)> = tx
                .query_row("SELECT id, updated_ts FROM subs WHERE sync_id = ?1", [&rs.sync_id], |r| Ok((r.get(0)?, r.get(1)?)))
                .optional()
                .map_err(|e| e.to_string())?
                .or_else(|| {
                    tx.query_row(
                        "SELECT id, updated_ts FROM subs WHERE name = ?1 AND domain = ?2 LIMIT 1",
                        params![rs.name, rs.domain],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()
                    .ok()
                    .flatten()
                });
            match existing {
                Some((local_id, local_ts)) => {
                    if rs.updated_ts > local_ts {
                        tx.execute(
                            "UPDATE subs SET sync_id=?1, updated_ts=?2, group_id=?3, name=?4, domain=?5, logo=?6, amount=?7, currency=?8, cycle=?9, start_date=?10, due_date=?11, voided=?12, voided_ts=?13 WHERE id=?14",
                            params![rs.sync_id, rs.updated_ts, gid, rs.name, rs.domain, rs.logo, rs.amount, rs.currency, rs.cycle, rs.start_date, rs.due_date, if rs.voided { 1i64 } else { 0i64 }, rs.voided_ts, local_id],
                        )
                        .map_err(|e| e.to_string())?;
                        sum.subs_merged += 1;
                    }
                    sub_sid_to_id.insert(rs.sync_id.clone(), local_id);
                }
                None => {
                    tx.execute(
                        "INSERT INTO subs(sync_id, updated_ts, group_id, name, domain, logo, amount, currency, cycle, start_date, due_date, created_ts, voided, voided_ts) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14)",
                        params![rs.sync_id, rs.updated_ts, gid, rs.name, rs.domain, rs.logo, rs.amount, rs.currency, rs.cycle, rs.start_date, rs.due_date, rs.created_ts, if rs.voided { 1i64 } else { 0i64 }, rs.voided_ts],
                    )
                    .map_err(|e| e.to_string())?;
                    sub_sid_to_id.insert(rs.sync_id.clone(), tx.last_insert_rowid());
                    sum.subs_merged += 1;
                }
            }
        }

        for rp in &remote.sub_payments {
            let Some(&sub_id) = sub_sid_to_id.get(&rp.sub_sync_id) else { continue };
            let exists: bool = tx
                .query_row(
                    "SELECT 1 FROM sub_payments WHERE sync_id = ?1 OR (sub_id = ?2 AND due_date = ?3 AND paid_ts = ?4) LIMIT 1",
                    params![rp.sync_id, sub_id, rp.due_date, rp.paid_ts],
                    |_| Ok(true),
                )
                .optional()
                .map_err(|e| e.to_string())?
                .unwrap_or(false);
            if !exists {
                tx.execute(
                    "INSERT INTO sub_payments(sync_id, updated_ts, sub_id, paid_ts, due_date, amount, currency) VALUES (?1,?2,?3,?4,?5,?6,?7)",
                    params![rp.sync_id, rp.updated_ts, sub_id, rp.paid_ts, rp.due_date, rp.amount, rp.currency],
                )
                .map_err(|e| e.to_string())?;
            }
        }
    }

    tx.commit().map_err(|e| e.to_string())?;

    if scopes.config {
        for cf in &remote.configs {
            if !CONFIG_FILES.contains(&cf.name.as_str()) {
                continue;
            }
            let p = paths.config.join(&cf.name);
            let local_ts = file_mtime_ms(&p);
            if cf.updated_ts > local_ts {
                if std::fs::write(&p, &cf.content).is_ok() {
                    sum.configs_merged += 1;
                }
            }
        }
    }

    Ok(sum)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::storage::init_schema;

    #[test]
    fn encrypted_sync_roundtrip_and_dedup_merge() {
        let dir_a = std::env::temp_dir().join(format!("any-sync-a-{}", now_ms()));
        let dir_b = std::env::temp_dir().join(format!("any-sync-b-{}", now_ms()));
        let paths_a = Paths::new(dir_a.clone());
        let paths_b = Paths::new(dir_b.clone());
        paths_a.ensure_layout().unwrap();
        paths_b.ensure_layout().unwrap();

        let conn_a = Connection::open_in_memory().unwrap();
        let mut conn_b = Connection::open_in_memory().unwrap();
        init_schema(&conn_a).unwrap();
        init_schema(&conn_b).unwrap();

        // A 写入 1 个社交账号 + 1 个平台账号 + 1 个订阅
        conn_a
            .execute(
                "INSERT INTO ledger_ids(kind, platform, value, password, note, color, created_ts, sort) VALUES ('social','QQ','123456','','',1,1000,0)",
                [],
            )
            .unwrap();
        let id_a = conn_a.last_insert_rowid();
        conn_a
            .execute(
                "INSERT INTO ledger_accounts(grp, name, url, username, password, note, todo, created_ts, sort, todo_color, recovery) VALUES ('开发','GitHub','https://github.com','fo9c','secret','n','',1000,0,0,'')",
                [],
            )
            .unwrap();
        let acc_a = conn_a.last_insert_rowid();
        conn_a
            .execute("INSERT INTO ledger_links(account_id, ident_id, backup) VALUES (?1, ?2, 0)", params![acc_a, id_a])
            .unwrap();
        conn_a
            .execute("INSERT INTO sub_groups(name, color, sort) VALUES ('效率', 1, 0)", [])
            .unwrap();
        let gid_a = conn_a.last_insert_rowid();
        conn_a
            .execute(
                "INSERT INTO subs(group_id, name, domain, amount, currency, cycle, start_date, due_date, created_ts) VALUES (?1,'iCloud','icloud.com',21,'CNY',1,'2026-01-01','2027-01-01',1000)",
                [gid_a],
            )
            .unwrap();

        // X25519 + ChaCha20-Poly1305 加密往返
        let scopes = SyncScopes::default();
        let bundle_a = export_bundle(&conn_a, &paths_a, &scopes).unwrap();
        let (sec_a, pub_a) = new_ephemeral_keypair();
        let (sec_b, pub_b) = new_ephemeral_keypair();
        let key_a = derive_session_key(&sec_a, pub_b, "pka", "pkb");
        let key_b = derive_session_key(&sec_b, pub_a, "pkb", "pka");
        assert_eq!(key_a, key_b);

        let ct = encrypt_bundle(&key_a, &bundle_a).unwrap();
        let mut tampered = ct.clone();
        tampered[20] ^= 0xFF;
        assert!(decrypt_bundle(&key_b, &tampered).is_err());

        let dec = decrypt_bundle(&key_b, &ct).unwrap();
        let sum = merge_bundle(&mut conn_b, &paths_b, &dec, &scopes, "peer-a", "Mac").unwrap();
        assert_eq!(sum.accounts_merged, 1);
        assert_eq!(sum.idents_merged, 1);
        assert_eq!(sum.subs_merged, 1);

        // 再次同步同一份数据不会产生重复行
        let sum2 = merge_bundle(&mut conn_b, &paths_b, &dec, &scopes, "peer-a", "Mac").unwrap();
        assert_eq!(sum2.accounts_merged, 0);
        let cnt: i64 = conn_b.query_row("SELECT COUNT(*) FROM ledger_accounts", [], |r| r.get(0)).unwrap();
        assert_eq!(cnt, 1);

        let _ = std::fs::remove_dir_all(dir_a);
        let _ = std::fs::remove_dir_all(dir_b);
    }
}
