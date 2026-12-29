//! 订阅提醒：分组、订阅、续费记录、网站图标、汇率。
//!
//! 数据：全部在 data.sqlite 的 sub_groups / subs / sub_payments 三张表和 meta 的 subs_rates。
//! 上限：每个订阅的续费记录最多留 100 条；图标存成 data URL，单个不超过 300KB。
//! 删除：数据目录一起删除（清除数据、一键卸载已覆盖），没有别的文件。
//! 联网：只有添加订阅时抓一次图标、每 12 小时最多拉一次汇率，都是点了才跑，不常驻。

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::State;

use super::http;
use super::storage::{meta_get, meta_set, now_ms, Db};

const PAYMENTS_PER_SUB: i64 = 100;
const LOGO_MAX_BYTES: usize = 300 * 1024;
const RATES_TTL_MS: i64 = 12 * 3600 * 1000;
const RATES_URL: &str = "https://open.er-api.com/v6/latest/CNY";
/// 每 1 元人民币能换多少外币（2026-11-20 open.er-api.com），从没联网成功过时用它
const DEFAULT_RATES: &[(&str, f64)] = &[
    ("CNY", 1.0),
    ("USD", 0.149433),
    ("EUR", 0.136198),
    ("GBP", 0.113982),
    ("JPY", 23.877343),
    ("HKD", 1.172212),
    ("CAD", 0.21409),
    ("TRY", 7.541478),
];

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Group {
    pub id: i64,
    pub name: String,
    /// 分类色序号，对应 tokens.css 的 --series-N
    pub color: i64,
    pub sort: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Sub {
    pub id: i64,
    pub group_id: i64,
    pub name: String,
    pub domain: String,
    pub logo: Option<String>,
    pub amount: f64,
    pub currency: String,
    pub cycle: i64,
    pub start_date: String,
    pub due_date: String,
    pub created_ts: i64,
    #[serde(default)]
    pub voided: bool,
    #[serde(default)]
    pub voided_ts: Option<i64>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Payment {
    pub id: i64,
    pub sub_id: i64,
    pub paid_ts: i64,
    /// 这一笔付的是哪一期（勾选前的到期日），撤销时还原
    pub due_date: String,
    pub amount: f64,
    pub currency: String,
}

/// 删除前的快照，撤销时原样写回
#[derive(Serialize, Deserialize, Default)]
pub struct Snapshot {
    pub groups: Vec<Group>,
    pub subs: Vec<Sub>,
    pub payments: Vec<Payment>,
}

#[derive(Deserialize)]
pub struct SubInput {
    pub id: Option<i64>,
    pub group_id: i64,
    pub name: String,
    pub domain: String,
    pub logo: Option<String>,
    pub amount: f64,
    pub currency: String,
    pub cycle: i64,
    pub start_date: String,
    pub due_date: String,
}

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS sub_groups (
    id    INTEGER PRIMARY KEY,
    name  TEXT    NOT NULL,
    color INTEGER NOT NULL,
    sort  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS subs (
    id         INTEGER PRIMARY KEY,
    group_id   INTEGER NOT NULL,
    name       TEXT    NOT NULL,
    domain     TEXT    NOT NULL,
    logo       TEXT,
    amount     REAL    NOT NULL,
    currency   TEXT    NOT NULL,
    cycle      INTEGER NOT NULL,
    start_date TEXT    NOT NULL,
    due_date   TEXT    NOT NULL,
    created_ts INTEGER NOT NULL,
    voided     INTEGER NOT NULL DEFAULT 0,
    voided_ts  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_subs_group ON subs(group_id);
CREATE TABLE IF NOT EXISTS sub_payments (
    id       INTEGER PRIMARY KEY,
    sub_id   INTEGER NOT NULL,
    paid_ts  INTEGER NOT NULL,
    due_date TEXT    NOT NULL,
    amount   REAL    NOT NULL,
    currency TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sub_pay ON sub_payments(sub_id, paid_ts);
"#;

// ---------- 日期：到期日按开始日期的「几号」走，月底不够就取当月最后一天 ----------

fn parse_date(s: &str) -> Option<(i32, u32, u32)> {
    let mut it = s.split('-');
    let y = it.next()?.parse().ok()?;
    let m = it.next()?.parse().ok()?;
    let d = it.next()?.parse().ok()?;
    (1..=12).contains(&m).then_some((y, m, d))
}

fn days_in_month(y: i32, m: u32) -> u32 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 => 29,
        _ => 28,
    }
}

/// due 往后推 months 个月，日子取 anchor_day（开始日期的几号），超出当月天数取月底
pub fn add_cycle(due: &str, months: i64, anchor_day: u32) -> Option<String> {
    let (y, m, _) = parse_date(due)?;
    let total = y as i64 * 12 + (m as i64 - 1) + months;
    let (ny, nm) = ((total.div_euclid(12)) as i32, (total.rem_euclid(12) + 1) as u32);
    let d = anchor_day.min(days_in_month(ny, nm)).max(1);
    Some(format!("{ny:04}-{nm:02}-{d:02}"))
}

/// 老库增量迁移：补齐「已作废」字段，幂等可重跑
pub fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    let mut st = conn.prepare("PRAGMA table_info(subs)")?;
    let cols: Vec<String> = st.query_map([], |r| r.get(1))?.collect::<rusqlite::Result<_>>()?;
    if !cols.iter().any(|c| c == "voided") {
        conn.execute("ALTER TABLE subs ADD COLUMN voided INTEGER NOT NULL DEFAULT 0", [])?;
    }
    if !cols.iter().any(|c| c == "voided_ts") {
        conn.execute("ALTER TABLE subs ADD COLUMN voided_ts INTEGER", [])?;
    }
    Ok(())
}

// ---------- 数据库 ----------

fn read_group(r: &rusqlite::Row) -> rusqlite::Result<Group> {
    Ok(Group { id: r.get(0)?, name: r.get(1)?, color: r.get(2)?, sort: r.get(3)? })
}

const SUB_COLS: &str = "id, group_id, name, domain, logo, amount, currency, cycle, start_date, due_date, created_ts, voided, voided_ts";
fn read_sub(r: &rusqlite::Row) -> rusqlite::Result<Sub> {
    Ok(Sub {
        id: r.get(0)?,
        group_id: r.get(1)?,
        name: r.get(2)?,
        domain: r.get(3)?,
        logo: r.get(4)?,
        amount: r.get(5)?,
        currency: r.get(6)?,
        cycle: r.get(7)?,
        start_date: r.get(8)?,
        due_date: r.get(9)?,
        created_ts: r.get(10)?,
        voided: r.get::<_, i64>(11).unwrap_or(0) != 0,
        voided_ts: r.get(12)?,
    })
}

const PAY_COLS: &str = "id, sub_id, paid_ts, due_date, amount, currency";
fn read_payment(r: &rusqlite::Row) -> rusqlite::Result<Payment> {
    Ok(Payment { id: r.get(0)?, sub_id: r.get(1)?, paid_ts: r.get(2)?, due_date: r.get(3)?, amount: r.get(4)?, currency: r.get(5)? })
}

fn groups(conn: &Connection) -> rusqlite::Result<Vec<Group>> {
    let mut st = conn.prepare("SELECT id, name, color, sort FROM sub_groups ORDER BY sort, id")?;
    let v = st.query_map([], read_group)?.collect();
    v
}

fn subs_where(conn: &Connection, filter: &str, p: impl rusqlite::Params) -> rusqlite::Result<Vec<Sub>> {
    let mut st = conn.prepare(&format!("SELECT {SUB_COLS} FROM subs {filter} ORDER BY due_date, id"))?;
    let v = st.query_map(p, read_sub)?.collect();
    v
}

fn payments_of(conn: &Connection, sub_ids: &[i64]) -> rusqlite::Result<Vec<Payment>> {
    let mut out = Vec::new();
    let mut st = conn.prepare(&format!("SELECT {PAY_COLS} FROM sub_payments WHERE sub_id = ?1"))?;
    for id in sub_ids {
        out.extend(st.query_map([id], read_payment)?.collect::<rusqlite::Result<Vec<_>>>()?);
    }
    Ok(out)
}

/// 每个订阅最近一次勾选「已续费」的时间（界面用它判断今天是否已经点过）
fn last_paid(conn: &Connection) -> rusqlite::Result<std::collections::HashMap<String, i64>> {
    let mut st = conn.prepare("SELECT sub_id, MAX(paid_ts) FROM sub_payments GROUP BY sub_id")?;
    let v = st.query_map([], |r| Ok((r.get::<_, i64>(0)?.to_string(), r.get::<_, i64>(1)?)))?.collect();
    v
}

/// 第一次打开时建好用户定的三个默认分组（之后删光了也不再补）
fn seed(conn: &Connection) -> rusqlite::Result<()> {
    if meta_get(conn, "subs_seeded")?.is_some() {
        return Ok(());
    }
    let n: i64 = conn.query_row("SELECT COUNT(*) FROM sub_groups", [], |r| r.get(0))?;
    if n == 0 {
        for (i, (name, color)) in [("AI", 2), ("软件", 1), ("服务器", 3)].iter().enumerate() {
            conn.execute("INSERT INTO sub_groups(name, color, sort) VALUES (?1, ?2, ?3)", params![name, color, i as i64])?;
        }
    }
    meta_set(conn, "subs_seeded", "1")
}

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

// ---------- 命令 ----------

#[tauri::command]
pub fn subs_list(db: State<'_, Db>) -> Result<Value, String> {
    let conn = db.0.lock().map_err(err)?;
    seed(&conn).map_err(err)?;
    Ok(serde_json::json!({
        "groups": groups(&conn).map_err(err)?,
        "subs": subs_where(&conn, "", []).map_err(err)?,
        "last_paid": last_paid(&conn).map_err(err)?,
    }))
}

#[tauri::command]
pub fn subs_group_save(app: tauri::AppHandle, db: State<'_, Db>, id: Option<i64>, name: String, color: Option<i64>) -> Result<Group, String> {
    let name = name.trim().to_string();
    if name.is_empty() {
        return Err("分组名称不能为空".into());
    }
    let conn = db.0.lock().map_err(err)?;
    let id = match id {
        Some(id) => {
            conn.execute("UPDATE sub_groups SET name = ?1, color = COALESCE(?2, color), updated_ts = ?4 WHERE id = ?3", params![name, color, id, now_ms()]).map_err(err)?;
            id
        }
        None => {
            let next: i64 = conn.query_row("SELECT COALESCE(MAX(sort), -1) + 1 FROM sub_groups", [], |r| r.get(0)).map_err(err)?;
            let color = color.unwrap_or_else(|| next % 6 + 1);
            conn.execute("INSERT INTO sub_groups(name, color, sort) VALUES (?1, ?2, ?3)", params![name, color, next]).map_err(err)?;
            conn.last_insert_rowid()
        }
    };
    let g = conn.query_row("SELECT id, name, color, sort FROM sub_groups WHERE id = ?1", [id], read_group).map_err(err)?;
    super::lan::notify_local_data_changed(&app, "subs");
    Ok(g)
}

/// 删除分组：里面的订阅和它们的续费记录一起删，返回快照供撤销
#[tauri::command]
pub fn subs_group_delete(db: State<'_, Db>, id: i64) -> Result<Snapshot, String> {
    let mut conn = db.0.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    let snap = {
        let g = tx.query_row("SELECT id, name, color, sort FROM sub_groups WHERE id = ?1", [id], read_group).optional().map_err(err)?;
        let subs = subs_where(&tx, "WHERE group_id = ?1", [id]).map_err(err)?;
        let ids: Vec<i64> = subs.iter().map(|s| s.id).collect();
        let payments = payments_of(&tx, &ids).map_err(err)?;
        Snapshot { groups: g.into_iter().collect(), subs, payments }
    };
    tx.execute("DELETE FROM sub_payments WHERE sub_id IN (SELECT id FROM subs WHERE group_id = ?1)", [id]).map_err(err)?;
    tx.execute("DELETE FROM subs WHERE group_id = ?1", [id]).map_err(err)?;
    tx.execute("DELETE FROM sub_groups WHERE id = ?1", [id]).map_err(err)?;
    tx.commit().map_err(err)?;
    Ok(snap)
}

#[tauri::command]
pub fn subs_save(app: tauri::AppHandle, db: State<'_, Db>, sub: SubInput) -> Result<Sub, String> {
    if parse_date(&sub.start_date).is_none() || parse_date(&sub.due_date).is_none() {
        return Err("日期格式不对".into());
    }
    if ![1, 3, 6, 12].contains(&sub.cycle) {
        return Err("周期不对".into());
    }
    let logo = sub.logo.filter(|l| l.starts_with("data:image/") && l.len() <= LOGO_MAX_BYTES * 4 / 3 + 64);
    let name = if sub.name.trim().is_empty() { sub.domain.clone() } else { sub.name.trim().to_string() };
    let conn = db.0.lock().map_err(err)?;
    let id = match sub.id {
        Some(id) => {
            conn.execute(
                "UPDATE subs SET group_id=?1, name=?2, domain=?3, logo=COALESCE(?4, logo), amount=?5, currency=?6, cycle=?7, start_date=?8, due_date=?9, updated_ts=?11 WHERE id=?10",
                params![sub.group_id, name, sub.domain, logo, sub.amount, sub.currency, sub.cycle, sub.start_date, sub.due_date, id, now_ms()],
            )
            .map_err(err)?;
            id
        }
        None => {
            conn.execute(
                "INSERT INTO subs(group_id, name, domain, logo, amount, currency, cycle, start_date, due_date, created_ts) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
                params![sub.group_id, name, sub.domain, logo, sub.amount, sub.currency, sub.cycle, sub.start_date, sub.due_date, now_ms()],
            )
            .map_err(err)?;
            conn.last_insert_rowid()
        }
    };
    let saved = conn.query_row(&format!("SELECT {SUB_COLS} FROM subs WHERE id = ?1"), [id], read_sub).map_err(err)?;
    super::lan::notify_local_data_changed(&app, "subs");
    Ok(saved)
}

#[tauri::command]
pub fn subs_delete(db: State<'_, Db>, id: i64) -> Result<Snapshot, String> {
    let mut conn = db.0.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    let subs = subs_where(&tx, "WHERE id = ?1", [id]).map_err(err)?;
    let payments = payments_of(&tx, &[id]).map_err(err)?;
    tx.execute("DELETE FROM sub_payments WHERE sub_id = ?1", [id]).map_err(err)?;
    tx.execute("DELETE FROM subs WHERE id = ?1", [id]).map_err(err)?;
    tx.commit().map_err(err)?;
    Ok(Snapshot { groups: vec![], subs, payments })
}

/// 撤销删除：按原 id 写回
#[tauri::command]
pub fn subs_restore(app: tauri::AppHandle, db: State<'_, Db>, snap: Snapshot) -> Result<(), String> {
    let mut conn = db.0.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    for g in &snap.groups {
        tx.execute("INSERT OR REPLACE INTO sub_groups(id, name, color, sort) VALUES (?1,?2,?3,?4)", params![g.id, g.name, g.color, g.sort]).map_err(err)?;
    }
    for s in &snap.subs {
        tx.execute(
            &format!("INSERT OR REPLACE INTO subs({SUB_COLS}) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)"),
            params![s.id, s.group_id, s.name, s.domain, s.logo, s.amount, s.currency, s.cycle, s.start_date, s.due_date, s.created_ts, if s.voided { 1i64 } else { 0i64 }, s.voided_ts],
        )
        .map_err(err)?;
    }
    for p in &snap.payments {
        tx.execute(
            &format!("INSERT OR REPLACE INTO sub_payments({PAY_COLS}) VALUES (?1,?2,?3,?4,?5,?6)"),
            params![p.id, p.sub_id, p.paid_ts, p.due_date, p.amount, p.currency],
        )
        .map_err(err)?;
    }
    tx.commit().map_err(err)?;
    super::lan::notify_local_data_changed(&app, "subs");
    Ok(())
}

/// 作废 / 恢复订阅：作废后不再计入月度/年度费用与到期提醒，但保留历史记录供随时查看或恢复
#[tauri::command]
pub fn subs_set_voided(app: tauri::AppHandle, db: State<'_, Db>, id: i64, voided: bool) -> Result<Sub, String> {
    let conn = db.0.lock().map_err(err)?;
    let ts = now_ms();
    let voided_i: i64 = if voided { 1 } else { 0 };
    let voided_ts: Option<i64> = if voided { Some(ts) } else { None };
    conn.execute(
        "UPDATE subs SET voided = ?1, voided_ts = ?2, updated_ts = ?3 WHERE id = ?4",
        params![voided_i, voided_ts, ts, id],
    )
    .map_err(err)?;
    let saved = conn.query_row(&format!("SELECT {SUB_COLS} FROM subs WHERE id = ?1"), [id], read_sub).map_err(err)?;
    super::lan::notify_local_data_changed(&app, "subs");
    Ok(saved)
}

/// 勾选已续费：记一笔，到期日推后一个周期
#[tauri::command]
pub fn subs_mark_paid(app: tauri::AppHandle, db: State<'_, Db>, id: i64) -> Result<Value, String> {
    let mut conn = db.0.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    let s = tx.query_row(&format!("SELECT {SUB_COLS} FROM subs WHERE id = ?1"), [id], read_sub).map_err(err)?;
    let anchor = parse_date(&s.start_date).map(|d| d.2).unwrap_or(1);
    let next = add_cycle(&s.due_date, s.cycle, anchor).ok_or("到期日格式不对")?;
    let ts = now_ms();
    tx.execute(
        "INSERT INTO sub_payments(sub_id, paid_ts, due_date, amount, currency) VALUES (?1,?2,?3,?4,?5)",
        params![id, ts, s.due_date, s.amount, s.currency],
    )
    .map_err(err)?;
    let pid = tx.last_insert_rowid();
    tx.execute("UPDATE subs SET due_date = ?1, updated_ts = ?3 WHERE id = ?2", params![next, id, ts]).map_err(err)?;
    tx.execute(
        "DELETE FROM sub_payments WHERE sub_id = ?1 AND id NOT IN (SELECT id FROM sub_payments WHERE sub_id = ?1 ORDER BY paid_ts DESC, id DESC LIMIT ?2)",
        params![id, PAYMENTS_PER_SUB],
    )
    .map_err(err)?;
    tx.commit().map_err(err)?;
    super::lan::notify_local_data_changed(&app, "subs");
    Ok(serde_json::json!({ "payment_id": pid, "due_date": next }))
}

/// 分组排序：按传入顺序写 sort
#[tauri::command]
pub fn subs_group_reorder(app: tauri::AppHandle, db: State<'_, Db>, ids: Vec<i64>) -> Result<(), String> {
    let mut conn = db.0.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    let ts = now_ms();
    for (i, id) in ids.iter().enumerate() {
        tx.execute("UPDATE sub_groups SET sort = ?1, updated_ts = ?3 WHERE id = ?2", params![i as i64, id, ts]).map_err(err)?;
    }
    tx.commit().map_err(err)?;
    super::lan::notify_local_data_changed(&app, "subs");
    Ok(())
}

/// 一个订阅的续费记录，最近的在前
#[tauri::command]
pub fn subs_payments(db: State<'_, Db>, id: i64) -> Result<Vec<Payment>, String> {
    let conn = db.0.lock().map_err(err)?;
    let mut st = conn
        .prepare(&format!("SELECT {PAY_COLS} FROM sub_payments WHERE sub_id = ?1 ORDER BY paid_ts DESC, id DESC"))
        .map_err(err)?;
    let v = st.query_map([id], read_payment).map_err(err)?.collect::<rusqlite::Result<Vec<_>>>().map_err(err);
    v
}

/// 回退一期：到期日往前推一个周期；如果那一期有续费记录，一并删掉。不能退到开始日期之前
#[tauri::command]
pub fn subs_step_back(app: tauri::AppHandle, db: State<'_, Db>, id: i64) -> Result<String, String> {
    let mut conn = db.0.lock().map_err(err)?;
    let tx = conn.transaction().map_err(err)?;
    let s = tx.query_row(&format!("SELECT {SUB_COLS} FROM subs WHERE id = ?1"), [id], read_sub).map_err(err)?;
    let anchor = parse_date(&s.start_date).map(|d| d.2).unwrap_or(1);
    let prev = add_cycle(&s.due_date, -s.cycle, anchor).ok_or("到期日格式不对")?;
    if prev <= s.start_date {
        return Err("已经是第一期".into());
    }
    tx.execute(
        "DELETE FROM sub_payments WHERE id = (SELECT id FROM sub_payments WHERE sub_id = ?1 AND due_date = ?2 ORDER BY paid_ts DESC LIMIT 1)",
        params![id, prev],
    )
    .map_err(err)?;
    tx.execute("UPDATE subs SET due_date = ?1, updated_ts = ?3 WHERE id = ?2", params![prev, id, now_ms()]).map_err(err)?;
    tx.commit().map_err(err)?;
    super::lan::notify_local_data_changed(&app, "subs");
    Ok(prev)
}

// ---------- 汇率 ----------

#[tauri::command]
pub async fn subs_rates(db: State<'_, Db>) -> Result<Value, String> {
    let cached: Option<Value> = {
        let conn = db.0.lock().map_err(err)?;
        meta_get(&conn, "subs_rates").map_err(err)?.and_then(|s| serde_json::from_str(&s).ok())
    };
    let fresh = cached
        .as_ref()
        .and_then(|v| v["ts"].as_i64())
        .is_some_and(|ts| now_ms() - ts < RATES_TTL_MS);
    if fresh {
        return Ok(cached.unwrap());
    }
    if let Some(v) = fetch_rates().await {
        let conn = db.0.lock().map_err(err)?;
        let _ = meta_set(&conn, "subs_rates", &v.to_string());
        return Ok(v);
    }
    Ok(cached.unwrap_or_else(|| {
        let rates: serde_json::Map<String, Value> = DEFAULT_RATES.iter().map(|(k, v)| (k.to_string(), Value::from(*v))).collect();
        serde_json::json!({ "ts": 0, "rates": rates })
    }))
}

async fn fetch_rates() -> Option<Value> {
    let v: Value = http::client().get(RATES_URL).send().await.ok()?.json().await.ok()?;
    let all = v.get("rates")?.as_object()?;
    let rates: serde_json::Map<String, Value> = DEFAULT_RATES
        .iter()
        .filter_map(|(k, _)| all.get(*k).filter(|x| x.as_f64().is_some_and(|f| f > 0.0)).map(|x| (k.to_string(), x.clone())))
        .collect();
    (rates.len() == DEFAULT_RATES.len()).then(|| serde_json::json!({ "ts": now_ms(), "rates": rates }))
}

// ---------- 网站图标 ----------

/// 输入网址或域名，返回规范域名、网站名（有就给）和图标 data URL
#[tauri::command]
pub async fn subs_fetch_logo(url: String) -> Result<Value, String> {
    let domain = normalize_domain(&url).ok_or("看不出是哪个网站")?;
    let page = format!("https://{domain}/");
    let mut candidates: Vec<String> = Vec::new();
    let mut site_name: Option<String> = None;
    if let Ok(resp) = http::client().get(&page).header("Accept", "text/html").send().await {
        let base = resp.url().clone();
        if let Ok(html) = resp.text().await {
            let head = &html[..html.len().min(200_000)];
            site_name = meta_content(head, "og:site_name").or_else(|| meta_content(head, "application-name"));
            for href in icon_links(head) {
                if let Ok(u) = base.join(&href) {
                    candidates.push(u.to_string());
                }
            }
        }
    }
    candidates.push(format!("https://www.google.com/s2/favicons?domain={domain}&sz=128"));
    candidates.push(format!("https://{domain}/favicon.ico"));
    let mut logo = None;
    for c in candidates {
        if let Some(d) = download_image(&c).await {
            logo = Some(d);
            break;
        }
    }
    Ok(serde_json::json!({ "domain": domain, "site_name": site_name, "logo": logo }))
}

pub fn normalize_domain(input: &str) -> Option<String> {
    let s = input.trim().to_lowercase();
    let s = s.strip_prefix("https://").or_else(|| s.strip_prefix("http://")).unwrap_or(&s);
    let host = s.split(['/', '?', '#']).next()?.split('@').last()?.split(':').next()?;
    let host = host.strip_prefix("www.").unwrap_or(host);
    let ok = host.contains('.')
        && host.rsplit('.').next().is_some_and(|t| t.len() >= 2 && t.chars().all(|c| c.is_ascii_alphabetic()))
        && host.chars().all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-');
    ok.then(|| host.to_string())
}

/// 取 <link> 标签的属性
fn attr(tag: &str, name: &str) -> Option<String> {
    let lower = tag.to_lowercase();
    let mut from = 0;
    while let Some(i) = lower[from..].find(name).map(|i| i + from) {
        let before_ok = i == 0 || !lower.as_bytes()[i - 1].is_ascii_alphanumeric() && lower.as_bytes()[i - 1] != b'-';
        let rest = lower[i + name.len()..].trim_start();
        if before_ok && rest.starts_with('=') {
            let off = tag.len() - rest.len() + 1;
            let v = tag[off..].trim_start();
            let (q, body) = match v.chars().next()? {
                c @ ('"' | '\'') => (Some(c), &v[1..]),
                _ => (None, v),
            };
            let end = match q {
                Some(c) => body.find(c)?,
                None => body.find(|c: char| c.is_whitespace() || c == '>').unwrap_or(body.len()),
            };
            return Some(body[..end].replace("&amp;", "&"));
        }
        from = i + name.len();
    }
    None
}

fn tags<'a>(html: &'a str, name: &str) -> Vec<&'a str> {
    let lower = html.to_lowercase();
    let open = format!("<{name}");
    let mut out = Vec::new();
    let mut from = 0;
    while let Some(i) = lower[from..].find(&open).map(|i| i + from) {
        let end = lower[i..].find('>').map(|e| i + e + 1).unwrap_or(lower.len());
        out.push(&html[i..end]);
        from = end;
    }
    out
}

fn meta_content(html: &str, key: &str) -> Option<String> {
    tags(html, "meta").into_iter().find_map(|t| {
        let k = attr(t, "property").or_else(|| attr(t, "name"))?;
        (k.eq_ignore_ascii_case(key)).then(|| attr(t, "content")).flatten().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
    })
}

/// 图标候选：apple-touch-icon 优先（通常是 180 的满版方形），再是大尺寸 icon，按尺寸从大到小
pub fn icon_links(html: &str) -> Vec<String> {
    let mut found: Vec<(i32, String)> = Vec::new();
    for t in tags(html, "link") {
        let Some(rel) = attr(t, "rel").map(|r| r.to_lowercase()) else { continue };
        let Some(href) = attr(t, "href").filter(|h| !h.is_empty() && !h.starts_with("data:")) else { continue };
        let size = attr(t, "sizes")
            .and_then(|s| s.split(['x', 'X']).next().and_then(|n| n.trim().parse::<i32>().ok()))
            .unwrap_or(0);
        let svg = href.to_lowercase().ends_with(".svg") || attr(t, "type").is_some_and(|ty| ty.contains("svg"));
        let score = if rel.contains("apple-touch-icon") {
            10_000 + size.max(180)
        } else if rel.split_whitespace().any(|r| r == "icon") {
            if svg { 5_000 } else { size.max(16) }
        } else {
            continue;
        };
        found.push((score, href));
    }
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found.into_iter().map(|(_, h)| h).collect()
}

fn sniff(bytes: &[u8], ctype: &str) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"GIF8") {
        Some("image/gif")
    } else if bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        Some("image/webp")
    } else if bytes.starts_with(&[0, 0, 1, 0]) {
        Some("image/x-icon")
    } else if ctype.contains("svg") || bytes.iter().take(400).map(|&b| b as char).collect::<String>().contains("<svg") {
        Some("image/svg+xml")
    } else {
        None
    }
}

async fn download_image(url: &str) -> Option<String> {
    use base64::Engine;
    let resp = http::client().get(url).send().await.ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let ctype = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_lowercase();
    let bytes = resp.bytes().await.ok()?;
    // 太小的多半是 1x1 占位或 Google 的默认地球图标（16px，约 700 字节）
    if bytes.len() < 300 || bytes.len() > LOGO_MAX_BYTES {
        return None;
    }
    let mime = sniff(&bytes, &ctype)?;
    Some(format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cycles() {
        assert_eq!(add_cycle("2026-01-31", 1, 31).unwrap(), "2026-02-28");
        assert_eq!(add_cycle("2026-02-28", 1, 31).unwrap(), "2026-03-31");
        assert_eq!(add_cycle("2026-11-23", 12, 23).unwrap(), "2027-11-23");
        assert_eq!(add_cycle("2026-12-05", 1, 5).unwrap(), "2027-01-05");
        assert_eq!(add_cycle("2024-01-29", 1, 29).unwrap(), "2024-02-29");
    }

    #[test]
    fn domains() {
        assert_eq!(normalize_domain("https://x.com/home").unwrap(), "x.com");
        assert_eq!(normalize_domain("www.Cursor.com").unwrap(), "cursor.com");
        assert_eq!(normalize_domain("http://a.b.co.uk:8080/x?y").unwrap(), "a.b.co.uk");
        assert!(normalize_domain("hello").is_none());
    }

    #[test]
    fn icons() {
        let html = r#"<link rel="icon" href="/f.ico"><link rel='apple-touch-icon' sizes="180x180" href="/a.png">
            <link rel="icon" type="image/png" sizes="32x32" href="/32.png"><meta property="og:site_name" content="Cursor">"#;
        assert_eq!(icon_links(html), vec!["/a.png", "/32.png", "/f.ico"]);
        assert_eq!(meta_content(html, "og:site_name").unwrap(), "Cursor");
    }
}
