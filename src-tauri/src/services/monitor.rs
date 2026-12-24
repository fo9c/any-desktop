//! 监控调度器：按每个模块的 refreshSec 定时检测，写原始数据表，并发 "module-status"。
//!
//! 判定规则：
//! - 连续 2 次失败才算 fail（1 次失败记为 warn）；
//! - 延迟超过最近 1 小时中位数的 3 倍算 warn（只对 tcp / http-check 这类“延迟”数据）。

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use rusqlite::{params, Connection};
use serde::Serialize;
use tauri::{async_runtime::JoinHandle, AppHandle, Emitter, Manager, Runtime, State};
use tokio::net::TcpStream;

use super::http;
use super::modules::{Kind, Module, Registry, Source};
use super::storage::{self, Db};

/// 判定参数（与保留上限无关，所以单独放在这里）。
pub const FAILS_FOR_FAIL: u32 = 2;
pub const WARN_MEDIAN_FACTOR: f64 = 3.0;
pub const MEDIAN_WINDOW_MS: i64 = 3600 * 1000;
pub const MEDIAN_MIN_SAMPLES: usize = 5;
const MIN_REFRESH_SEC: u64 = 5;

#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Ok,
    Warn,
    Fail,
    Running,
}

#[derive(Clone, Debug, Serialize)]
pub struct ModuleStatus {
    pub module_id: String,
    pub status: Level,
    pub value: Option<f64>,
    pub ts: i64,
    /// 附加说明，例如 "HTTP 200"、错误信息
    pub detail: String,
}

struct Task {
    module: Module,
    handle: JoinHandle<()>,
}

#[derive(Default)]
pub struct Monitor {
    tasks: Mutex<HashMap<String, Task>>,
    fails: Mutex<HashMap<String, u32>>,
    pub latest: Mutex<HashMap<String, ModuleStatus>>,
}

fn is_scheduled(m: &Module) -> bool {
    matches!(
        (&m.kind, &m.source),
        (Kind::Monitor, Some(Source::Tcp { .. } | Source::HttpCheck { .. })) | (Kind::Metric, Some(Source::HttpJson { .. }))
    )
}

/// 让正在运行的任务与注册表对齐：删掉的停、改过的重启、新增的启动。
pub fn reconcile<R: Runtime>(app: &AppHandle<R>) {
    let wanted: Vec<Module> = {
        let reg = app.state::<Registry>();
        let r = reg.0.lock().unwrap();
        r.effective().into_iter().filter(is_scheduled).collect()
    };
    let mon = app.state::<Monitor>();
    let mut tasks = mon.tasks.lock().unwrap();

    let gone: Vec<String> = tasks
        .iter()
        .filter(|(id, t)| !wanted.iter().any(|m| &m.id == *id && *m == t.module))
        .map(|(id, _)| id.clone())
        .collect();
    for id in gone {
        if let Some(t) = tasks.remove(&id) {
            t.handle.abort();
        }
        mon.fails.lock().unwrap().remove(&id);
        if !wanted.iter().any(|m| m.id == id) {
            mon.latest.lock().unwrap().remove(&id);
        }
    }
    for m in wanted {
        if tasks.contains_key(&m.id) {
            continue;
        }
        let a = app.clone();
        let module = m.clone();
        let handle = tauri::async_runtime::spawn(async move { run_loop(a, module).await });
        tasks.insert(m.id.clone(), Task { module: m, handle });
    }
}

async fn run_loop<R: Runtime>(app: AppHandle<R>, m: Module) {
    let every = Duration::from_secs(m.refresh_sec.unwrap_or(60).max(MIN_REFRESH_SEC));
    let mut tick = tokio::time::interval(every);
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        tick.tick().await;
        let outcome = probe(&m).await;
        record(&app, &m, outcome);
    }
}

/// 一次检测的结果：Ok((数值, 说明)) 或 Err(错误)。
type Outcome = Result<(f64, String), String>;

async fn probe(m: &Module) -> Outcome {
    match &m.source {
        Some(Source::Tcp { host, port }) => {
            let t = Instant::now();
            match tokio::time::timeout(http::TIMEOUT, TcpStream::connect((host.as_str(), *port))).await {
                Ok(Ok(_)) => Ok((t.elapsed().as_secs_f64() * 1000.0, format!("{host}:{port}"))),
                Ok(Err(e)) => Err(format!("连接失败：{e}")),
                Err(_) => Err(format!("连接超时（{} 秒）", http::TIMEOUT.as_secs())),
            }
        }
        Some(Source::HttpCheck { url }) => match http::check(url).await {
            Ok((code, ms)) if code < 400 => Ok((ms, format!("HTTP {code}"))),
            Ok((code, _)) => Err(format!("HTTP {code}")),
            Err(e) => Err(e),
        },
        Some(Source::HttpJson { url, pointer, .. }) => http::fetch_json_number(url, pointer).await.map(|v| (v, String::new())),
        _ => Err("不支持的数据来源".into()),
    }
}

pub fn median_last_hour(conn: &Connection, module_id: &str, now: i64) -> Option<f64> {
    let mut stmt = conn
        .prepare_cached("SELECT value FROM samples_raw WHERE module_id = ?1 AND ts >= ?2 AND ok = 1 AND value IS NOT NULL ORDER BY value")
        .ok()?;
    let vals: Vec<f64> = stmt
        .query_map(params![module_id, now - MEDIAN_WINDOW_MS], |r| r.get(0))
        .ok()?
        .flatten()
        .collect();
    if vals.len() < MEDIAN_MIN_SAMPLES {
        return None;
    }
    let n = vals.len();
    Some(if n % 2 == 1 { vals[n / 2] } else { (vals[n / 2 - 1] + vals[n / 2]) / 2.0 })
}

fn record<R: Runtime>(app: &AppHandle<R>, m: &Module, outcome: Outcome) {
    // 模块可能刚被删除：任务已 abort 但这一轮还在跑，不再写入
    if !app.state::<Monitor>().tasks.lock().unwrap().contains_key(&m.id) {
        return;
    }
    let now = storage::now_ms();
    let is_latency = matches!(m.kind, Kind::Monitor);
    let mon = app.state::<Monitor>();

    let (status, value, detail) = {
        let db = app.state::<Db>();
        let conn = db.0.lock().unwrap();
        let median = if is_latency { median_last_hour(&conn, &m.id, now) } else { None };
        let (value, ok, info) = match &outcome {
            Ok((v, info)) => (Some(*v), 1, info.clone()),
            Err(e) => (None, 0, e.clone()),
        };
        let _ = conn.execute(
            "INSERT INTO samples_raw(module_id, ts, value, ok, info) VALUES (?1, ?2, ?3, ?4, ?5)",
            params![m.id, now, value, ok, info],
        );

        let mut fails = mon.fails.lock().unwrap();
        let f = fails.entry(m.id.clone()).or_insert(0);
        match outcome {
            Ok((v, info)) => {
                *f = 0;
                match median {
                    Some(md) if v > md * WARN_MEDIAN_FACTOR => {
                        (Level::Warn, Some(v), format!("{info}，高于近 1 小时中位数 {md:.0} ms 的 {WARN_MEDIAN_FACTOR} 倍"))
                    }
                    _ => (Level::Ok, Some(v), info),
                }
            }
            Err(e) => {
                *f += 1;
                let level = if *f >= FAILS_FOR_FAIL { Level::Fail } else { Level::Warn };
                if *f == FAILS_FOR_FAIL {
                    let _ = storage::insert_event(&conn, now, Some(&m.id), "fail", &e);
                }
                (level, None, e)
            }
        }
    };

    let st = ModuleStatus { module_id: m.id.clone(), status, value, ts: now, detail };
    mon.latest.lock().unwrap().insert(m.id.clone(), st.clone());
    let _ = app.emit("module-status", st);
}

/// 当前全部模块的最新状态（监控来自内存，脚本来自最近一次运行记录）。
#[tauri::command]
pub fn get_statuses<R: Runtime>(app: AppHandle<R>, mon: State<'_, Monitor>) -> Vec<ModuleStatus> {
    let mut out: Vec<ModuleStatus> = mon.latest.lock().unwrap().values().cloned().collect();
    out.extend(super::scripts::script_statuses(&app));
    out
}

#[derive(Serialize)]
pub struct Point {
    pub ts: i64,
    pub value: Option<f64>,
    pub max: Option<f64>,
    pub ok_rate: f64,
}

/// 合并三张表（原始 / 每分钟 / 每小时）后按桶聚合。range: "1h" | "24h" | "7d" | "90d"。
pub fn query_series(conn: &Connection, module_id: &str, range: &str, now: i64) -> rusqlite::Result<Vec<Point>> {
    const MIN: i64 = 60_000;
    let (span, bucket) = match range {
        "1h" => (60 * MIN, 0),
        "7d" => (7 * 24 * 60 * MIN, 60 * MIN),
        "90d" => (90 * 24 * 60 * MIN, 24 * 60 * MIN),
        _ => (24 * 60 * MIN, 5 * MIN),
    };
    let start = now - span;
    // (ts, 数值和, 数值个数, 最大值, 成功数, 样本数)
    let mut rows: Vec<(i64, f64, i64, Option<f64>, f64, i64)> = Vec::new();
    let mut s = conn.prepare_cached(
        "SELECT ts, COALESCE(value, 0), value IS NOT NULL, value, ok, 1 FROM samples_raw WHERE module_id = ?1 AND ts >= ?2
         UNION ALL
         SELECT ts, COALESCE(v_avg, 0) * n_val, n_val, v_max, ok_rate * n, n FROM samples_min WHERE module_id = ?1 AND ts >= ?2
         UNION ALL
         SELECT ts, COALESCE(v_avg, 0) * n_val, n_val, v_max, ok_rate * n, n FROM samples_hour WHERE module_id = ?1 AND ts >= ?2
         ORDER BY 1",
    )?;
    for r in s.query_map(params![module_id, start], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?)))? {
        rows.push(r?);
    }
    let mut out: Vec<Point> = Vec::new();
    let mut acc: Option<(i64, f64, i64, Option<f64>, f64, i64)> = None;
    let flush = |a: (i64, f64, i64, Option<f64>, f64, i64), out: &mut Vec<Point>| {
        out.push(Point {
            ts: a.0,
            value: (a.2 > 0).then(|| a.1 / a.2 as f64),
            max: a.3,
            ok_rate: if a.5 > 0 { a.4 / a.5 as f64 } else { 0.0 },
        })
    };
    for (ts, sum, n_val, max, ok, n) in rows {
        let key = if bucket > 0 { (ts / bucket) * bucket } else { ts };
        match &mut acc {
            Some(a) if a.0 == key => {
                a.1 += sum;
                a.2 += n_val;
                a.3 = match (a.3, max) {
                    (Some(x), Some(y)) => Some(x.max(y)),
                    (x, y) => x.or(y),
                };
                a.4 += ok;
                a.5 += n;
            }
            _ => {
                if let Some(a) = acc.take() {
                    flush(a, &mut out);
                }
                acc = Some((key, sum, n_val, max, ok, n));
            }
        }
    }
    if let Some(a) = acc {
        flush(a, &mut out);
    }
    Ok(out)
}

#[tauri::command]
pub fn get_series(db: State<'_, Db>, module_id: String, range: String) -> Result<Vec<Point>, String> {
    let conn = db.0.lock().unwrap();
    query_series(&conn, &module_id, &range, storage::now_ms()).map_err(|e| e.to_string())
}

/// 停掉全部任务（清除数据前用）。
pub fn stop_all<R: Runtime>(app: &AppHandle<R>) {
    let mon = app.state::<Monitor>();
    for (_, t) in mon.tasks.lock().unwrap().drain() {
        t.handle.abort();
    }
    mon.latest.lock().unwrap().clear();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::storage::init_schema;

    #[test]
    fn series_merges_tables() {
        let c = Connection::open_in_memory().unwrap();
        init_schema(&c).unwrap();
        let now = 1_800_000_000_000i64;
        let h = 3_600_000i64;
        c.execute("INSERT INTO samples_raw VALUES ('m', ?1, 10.0, 1, NULL)", [now - h]).unwrap();
        c.execute("INSERT INTO samples_min VALUES ('m', ?1, 20.0, 30.0, 0.5, 2, 2)", [now - 2 * 24 * h]).unwrap();
        c.execute("INSERT INTO samples_hour VALUES ('m', ?1, 5.0, 5.0, 1.0, 60, 60)", [now - 9 * 24 * h]).unwrap();
        assert_eq!(query_series(&c, "m", "1h", now).unwrap().len(), 1);
        assert_eq!(query_series(&c, "m", "7d", now).unwrap().len(), 2);
        let all = query_series(&c, "m", "90d", now).unwrap();
        assert_eq!(all.len(), 3);
        assert_eq!(all[0].value, Some(5.0));
        assert_eq!(all[1].max, Some(30.0));
    }

    #[test]
    fn median_needs_enough_samples() {
        let c = Connection::open_in_memory().unwrap();
        init_schema(&c).unwrap();
        let now = 1_800_000_000_000i64;
        for (i, v) in [10.0, 12.0, 11.0, 13.0].iter().enumerate() {
            c.execute("INSERT INTO samples_raw VALUES ('m', ?1, ?2, 1, NULL)", params![now - 1000 * i as i64, v]).unwrap();
        }
        assert_eq!(median_last_hour(&c, "m", now), None);
        c.execute("INSERT INTO samples_raw VALUES ('m', ?1, 100.0, 1, NULL)", [now - 10]).unwrap();
        assert_eq!(median_last_hour(&c, "m", now), Some(12.0));
    }
}
