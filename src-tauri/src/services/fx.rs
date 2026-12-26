//! 「工具 → 汇率」：两种货币互换 + 历史走势。
//!
//! 极速无感架构（本地持久化缓存 + 后台静默刷新）：
//! - 全币种实时表：单次拉取 USD 基准全币种表（open.er-api.com 优先，Frankfurter 兜底），落盘 cache/fx_cache.json；
//!   任意 40 种货币互换 0ms 秒算，30 分钟内零重复请求，超期后台无缝刷新不闪 loading。
//! - 历史走势：同样持久化在 cache/fx_cache.json（最多保留 48 组，6 小时新鲜期），且 1w/1m 可直接复用已缓存的 1y 切片，
//!   重开应用或切年份无需反复苦等。

use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use super::storage::{now_ms, Paths};

const FRANKFURTER_API: &str = "https://api.frankfurter.dev/v2";
const ER_API_USD: &str = "https://open.er-api.com/v6/latest/USD";
const TABLE_TTL_MS: i64 = 30 * 60 * 1000; // 全币种表 30 分钟内直接用本地，超期静默刷新
const HIST_TTL_MS: i64 = 6 * 3600 * 1000; // 走势曲线 6 小时内直接用本地，超期静默刷新
const MAX_CACHED_HISTORIES: usize = 48;

/// 内置兜底基准汇率（1 USD = X），确保首次离线打开也零等待、零空白骨架
const DEFAULT_USD_RATES: &[(&str, f64)] = &[
    ("USD", 1.0),
    ("CNY", 7.25),
    ("HKD", 7.78),
    ("EUR", 0.92),
    ("JPY", 156.0),
    ("GBP", 0.79),
    ("KRW", 1430.0),
    ("SGD", 1.35),
    ("TWD", 32.6),
    ("MOP", 8.01),
    ("AUD", 1.59),
    ("NZD", 1.75),
    ("CAD", 1.43),
    ("CHF", 0.89),
    ("SEK", 10.9),
    ("NOK", 11.2),
    ("DKK", 7.05),
    ("MYR", 4.48),
    ("THB", 34.2),
    ("VND", 25400.0),
    ("IDR", 16100.0),
    ("PHP", 58.2),
    ("INR", 85.2),
    ("AED", 3.6725),
    ("SAR", 3.75),
    ("QAR", 3.64),
    ("ILS", 3.65),
    ("TRY", 35.2),
    ("RUB", 99.0),
    ("BRL", 6.1),
    ("MXN", 20.2),
    ("ZAR", 18.4),
    ("PLN", 4.08),
    ("CZK", 24.0),
    ("HUF", 392.0),
    ("KZT", 520.0),
    ("PKR", 278.0),
    ("EGP", 50.5),
    ("ARS", 1020.0),
    ("CLP", 985.0),
];

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Rate {
    /// 1 from = rate to
    pub rate: f64,
    /// 汇率对应的日期 YYYY-MM-DD
    pub date: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CachedHistory {
    pub ts: i64,
    pub points: Vec<(String, f64)>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct FxCacheSnapshot {
    pub table_ts: i64,
    pub table_date: String,
    pub rates: HashMap<String, f64>,
    pub history: HashMap<String, CachedHistory>,
}

#[derive(Clone, Debug, Serialize)]
pub struct FxTable {
    pub ts: i64,
    pub date: String,
    pub rates: HashMap<String, f64>,
}

#[derive(Deserialize)]
struct Row {
    date: String,
    #[serde(default)]
    quote: String,
    rate: f64,
}

fn code_ok(c: &str) -> bool {
    c.len() == 3 && c.bytes().all(|b| b.is_ascii_uppercase())
}

fn default_rates_map() -> HashMap<String, f64> {
    DEFAULT_USD_RATES.iter().map(|(k, v)| ((*k).to_string(), *v)).collect()
}

fn cache_path(app: &AppHandle) -> PathBuf {
    app.state::<Paths>().cache.join("fx_cache.json")
}

fn load_cache(app: &AppHandle) -> FxCacheSnapshot {
    let p = cache_path(app);
    let mut snap = fs::read(&p)
        .ok()
        .and_then(|b| serde_json::from_slice::<FxCacheSnapshot>(&b).ok())
        .unwrap_or_default();
    if snap.rates.is_empty() {
        snap.rates = default_rates_map();
        if snap.table_date.is_empty() {
            snap.table_date = ymd(now_days());
        }
    } else {
        snap.rates.entry("USD".into()).or_insert(1.0);
    }
    snap
}

fn save_cache(app: &AppHandle, snap: &mut FxCacheSnapshot) {
    if snap.history.len() > MAX_CACHED_HISTORIES {
        let mut keys: Vec<(String, i64)> = snap.history.iter().map(|(k, v)| (k.clone(), v.ts)).collect();
        keys.sort_by_key(|(_, ts)| *ts);
        let drop_n = snap.history.len().saturating_sub(MAX_CACHED_HISTORIES);
        for (k, _) in keys.into_iter().take(drop_n) {
            snap.history.remove(&k);
        }
    }
    let p = cache_path(app);
    if let Some(parent) = p.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(bytes) = serde_json::to_vec(snap) {
        let tmp = p.with_extension("json.tmp");
        if fs::write(&tmp, bytes).is_ok() {
            let _ = fs::rename(&tmp, &p);
        }
    }
}

async fn get<T: serde::de::DeserializeOwned>(url: String, secs: u64) -> Result<T, String> {
    let resp = super::http::client()
        .get(&url)
        .timeout(std::time::Duration::from_secs(secs))
        .send()
        .await
        .map_err(|e| if e.is_timeout() { "连接超时".to_string() } else { "连不上汇率服务".to_string() })?;
    if !resp.status().is_success() {
        return Err(format!("汇率服务返回 {}", resp.status().as_u16()));
    }
    resp.json().await.map_err(|_| "汇率数据格式不对".to_string())
}

/// 拉取最新 USD 基准全币种表（优先 open.er-api，失败回退 Frankfurter）
async fn fetch_latest_table() -> Result<FxTable, String> {
    if let Ok(v) = get::<serde_json::Value>(ER_API_USD.to_string(), 10).await {
        if let Some(obj) = v.get("rates").and_then(|r| r.as_object()) {
            let mut rates = HashMap::new();
            for (k, val) in obj {
                if code_ok(k) {
                    if let Some(n) = val.as_f64() {
                        if n.is_finite() && n > 0.0 {
                            rates.insert(k.clone(), n);
                        }
                    }
                }
            }
            if rates.len() >= 20 {
                rates.insert("USD".into(), 1.0);
                let date = v
                    .get("time_last_update_unix")
                    .and_then(|x| x.as_i64())
                    .map(|s| ymd(s / 86400))
                    .unwrap_or_else(|| ymd(now_days()));
                return Ok(FxTable { ts: now_ms(), date, rates });
            }
        }
    }

    let rows: Vec<Row> = get(format!("{FRANKFURTER_API}/rates?base=USD"), 15).await?;
    let mut rates = default_rates_map();
    let mut date = ymd(now_days());
    for r in rows {
        if code_ok(&r.quote) && r.rate.is_finite() && r.rate > 0.0 {
            rates.insert(r.quote, r.rate);
            if !r.date.is_empty() {
                date = r.date;
            }
        }
    }
    rates.insert("USD".into(), 1.0);
    Ok(FxTable { ts: now_ms(), date, rates })
}

fn rate_from_table(rates: &HashMap<String, f64>, from: &str, to: &str) -> Option<f64> {
    if from == to {
        return Some(1.0);
    }
    let rf = *rates.get(from)?;
    let rt = *rates.get(to)?;
    if rf > 0.0 && rt > 0.0 {
        Some(rt / rf)
    } else {
        None
    }
}

/// 尝试从已缓存的更长周期（如 1y）中切片出 1w / 1m，免除重复请求
fn slice_from_longer(history: &HashMap<String, CachedHistory>, from: &str, to: &str, range: &str) -> Option<(i64, Vec<(String, f64)>)> {
    let days = match range {
        "1w" => 7,
        "1m" => 31,
        _ => return None,
    };
    let cutoff = ymd(now_days() - days);
    let direct_key = format!("{from}-{to}-1y");
    if let Some(c) = history.get(&direct_key) {
        let pts: Vec<(String, f64)> = c.points.iter().filter(|(d, _)| d >= &cutoff).cloned().collect();
        if pts.len() >= 2 {
            return Some((c.ts, pts));
        }
    }
    let inv_key = format!("{to}-{from}-1y");
    if let Some(c) = history.get(&inv_key) {
        let pts: Vec<(String, f64)> = c
            .points
            .iter()
            .filter(|(d, v)| d >= &cutoff && *v > 0.0)
            .map(|(d, v)| (d.clone(), 1.0 / *v))
            .collect();
        if pts.len() >= 2 {
            return Some((c.ts, pts));
        }
    }
    None
}

/// 立即读取本地落盘的汇率表 + 已缓存历史走势（< 1ms，绝不阻塞 UI）
#[tauri::command]
pub fn fx_cache_get(app: AppHandle) -> FxCacheSnapshot {
    load_cache(&app)
}

/// 静默刷新全币种汇率表（30 分钟内直接返回本地表，零冗余请求）
#[tauri::command]
pub async fn fx_table_refresh(app: AppHandle, force: Option<bool>) -> Result<FxTable, String> {
    let mut snap = load_cache(&app);
    let fresh = snap.table_ts > 0 && now_ms() - snap.table_ts < TABLE_TTL_MS;
    if fresh && !force.unwrap_or(false) {
        return Ok(FxTable {
            ts: snap.table_ts,
            date: snap.table_date,
            rates: snap.rates,
        });
    }
    match fetch_latest_table().await {
        Ok(tbl) => {
            snap.table_ts = tbl.ts;
            snap.table_date = tbl.date.clone();
            snap.rates = tbl.rates.clone();
            save_cache(&app, &mut snap);
            Ok(tbl)
        }
        Err(e) => {
            if snap.table_ts > 0 {
                Ok(FxTable {
                    ts: snap.table_ts,
                    date: snap.table_date,
                    rates: snap.rates,
                })
            } else {
                Err(e)
            }
        }
    }
}

#[tauri::command]
pub async fn fx_rate(app: AppHandle, from: String, to: String) -> Result<Rate, String> {
    if !code_ok(&from) || !code_ok(&to) {
        return Err("币种代码不对".into());
    }
    if from == to {
        return Ok(Rate { rate: 1.0, date: ymd(now_days()) });
    }
    if let Ok(tbl) = fx_table_refresh(app, Some(false)).await {
        if let Some(r) = rate_from_table(&tbl.rates, &from, &to) {
            return Ok(Rate { rate: r, date: tbl.date });
        }
    }
    let r: Row = get(format!("{FRANKFURTER_API}/rate/{from}/{to}"), 15).await?;
    Ok(Rate { rate: r.rate, date: r.date })
}

/// 走势：range = 1w | 1m | 1y | 5y | max。优先命中本地持久化缓存（含反向与 1y 切片），超期再联网更新并落盘。
#[tauri::command]
pub async fn fx_history(app: AppHandle, from: String, to: String, range: String, force: Option<bool>) -> Result<Vec<(String, f64)>, String> {
    if !code_ok(&from) || !code_ok(&to) || from == to {
        return Err("币种代码不对".into());
    }
    let key = format!("{from}-{to}-{range}");
    let inv_key = format!("{to}-{from}-{range}");
    let mut snap = load_cache(&app);
    let now = now_ms();
    let force_fetch = force.unwrap_or(false);

    if !force_fetch {
        if let Some(c) = snap.history.get(&key) {
            if now - c.ts < HIST_TTL_MS && c.points.len() >= 2 {
                return Ok(c.points.clone());
            }
        }
        if let Some(c) = snap.history.get(&inv_key) {
            if now - c.ts < HIST_TTL_MS && c.points.len() >= 2 {
                return Ok(c.points.iter().filter(|(_, v)| *v > 0.0).map(|(d, v)| (d.clone(), 1.0 / *v)).collect());
            }
        }
        if let Some((ts, pts)) = slice_from_longer(&snap.history, &from, &to, &range) {
            if now - ts < HIST_TTL_MS {
                return Ok(pts);
            }
        }
    }

    let (days, group) = match range.as_str() {
        "1w" => (7, ""),
        "1m" => (31, ""),
        "1y" => (366, ""),
        "5y" => (366 * 5, "&group=month"),
        "max" => (0, "&group=month"),
        _ => return Err("时间范围不对".into()),
    };
    let start = if days == 0 { "1970-01-01".to_string() } else { ymd(now_days() - days) };
    let url = format!("{FRANKFURTER_API}/rates?base={from}&quotes={to}&from={start}{group}");
    match get::<Vec<Row>>(url, 30).await {
        Ok(rows) => {
            let mut out: Vec<(String, f64)> = rows
                .into_iter()
                .filter(|r| r.rate.is_finite() && r.rate > 0.0)
                .map(|r| (r.date, r.rate))
                .collect();
            out.sort_by(|a, b| a.0.cmp(&b.0));
            if out.len() >= 2 {
                snap.history.insert(key, CachedHistory { ts: now_ms(), points: out.clone() });
                save_cache(&app, &mut snap);
            }
            Ok(out)
        }
        Err(e) => {
            // 离线或接口抖动时优雅回退旧缓存
            if let Some(c) = snap.history.get(&key) {
                return Ok(c.points.clone());
            }
            if let Some(c) = snap.history.get(&inv_key) {
                return Ok(c.points.iter().filter(|(_, v)| *v > 0.0).map(|(d, v)| (d.clone(), 1.0 / *v)).collect());
            }
            Err(e)
        }
    }
}

fn now_days() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64 / 86400).unwrap_or(0)
}

/// 1970-01-01 起的天数 → YYYY-MM-DD（Howard Hinnant 的 civil_from_days）
fn ymd(z: i64) -> String {
    let z = z + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}")
}

/// 界面偏好（币种、金额、上次的汇率），原样存取，限制 4KB。
#[tauri::command]
pub fn fx_prefs_get(app: AppHandle) -> Option<serde_json::Value> {
    let paths = app.state::<Paths>();
    let _ = fs::remove_file(paths.cache.join("fx-rates.json"));
    let b = fs::read(paths.config.join("fx.json")).ok()?;
    serde_json::from_slice(&b).ok()
}

#[tauri::command]
pub fn fx_prefs_set(app: AppHandle, prefs: serde_json::Value) -> Result<(), String> {
    let b = serde_json::to_vec(&prefs).map_err(|e| e.to_string())?;
    if b.len() > 4096 {
        return Err("偏好太大".into());
    }
    fs::write(app.state::<Paths>().config.join("fx.json"), b).map_err(|e| e.to_string())?;
    super::lan::notify_local_data_changed(&app, "config");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates() {
        assert_eq!(super::ymd(0), "1970-01-01");
        assert_eq!(super::ymd(20433), "2025-12-11");
        assert_eq!(super::ymd(11016), "2000-02-29");
    }

    #[test]
    fn parses_rows() {
        let j = r#"[{"date":"2026-12-01","base":"USD","quote":"CNY","rate":6.6646}]"#;
        let r: Vec<super::Row> = serde_json::from_str(j).unwrap();
        assert_eq!(r[0].rate, 6.6646);
    }

    #[test]
    fn cross_rate_from_usd_table() {
        let rates = default_rates_map();
        let cny_to_jpy = rate_from_table(&rates, "CNY", "JPY").unwrap();
        assert!(cny_to_jpy > 15.0 && cny_to_jpy < 30.0);
        assert_eq!(rate_from_table(&rates, "JPY", "JPY"), Some(1.0));
    }
}
