//! 「工具 → 汇率」：两种货币互换 + 历史走势。
//!
//! 数据来源：Frankfurter（api.frankfurter.dev/v2，免密钥，汇总各国央行公布的参考汇率，每天更新；界面注明来源）。
//! 只在打开页面、换币种或换时间范围时请求，不常驻、不轮询。走势按范围取样：
//! 1 周 / 1 个月 / 1 年按日，5 年和最长按月（接口按周取长区间很慢，按月一两秒）。
//!
//! 数据：只有 config/fx.json（选的币种、金额、上次拿到的汇率，几百字节），走势不落盘。卸载随数据目录删除。

use std::fs;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use super::storage::Paths;

const API: &str = "https://api.frankfurter.dev/v2";

#[derive(Serialize)]
pub struct Rate {
    /// 1 from = rate to
    pub rate: f64,
    /// 汇率对应的日期 YYYY-MM-DD
    pub date: String,
}

#[derive(Deserialize)]
struct Row {
    date: String,
    rate: f64,
}

fn code_ok(c: &str) -> bool {
    c.len() == 3 && c.bytes().all(|b| b.is_ascii_uppercase())
}

async fn get<T: serde::de::DeserializeOwned>(url: String) -> Result<T, String> {
    let resp = super::http::client()
        .get(&url)
        // 这个接口偶尔要十几秒（长区间、跨境线路慢），单独放宽到 30 秒
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| if e.is_timeout() { "连接超时".to_string() } else { "连不上汇率服务".to_string() })?;
    if !resp.status().is_success() {
        return Err(format!("汇率服务返回 {}", resp.status().as_u16()));
    }
    resp.json().await.map_err(|_| "汇率数据格式不对".to_string())
}

#[tauri::command]
pub async fn fx_rate(from: String, to: String) -> Result<Rate, String> {
    if !code_ok(&from) || !code_ok(&to) {
        return Err("币种代码不对".into());
    }
    if from == to {
        return Ok(Rate { rate: 1.0, date: ymd(now_days()) });
    }
    let r: Row = get(format!("{API}/rate/{from}/{to}")).await?;
    Ok(Rate { rate: r.rate, date: r.date })
}

/// 走势：range = 1w | 1m | 1y | 5y | max。返回按日期升序的 [日期, 汇率]。
#[tauri::command]
pub async fn fx_history(from: String, to: String, range: String) -> Result<Vec<(String, f64)>, String> {
    if !code_ok(&from) || !code_ok(&to) || from == to {
        return Err("币种代码不对".into());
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
    let rows: Vec<Row> = get(format!("{API}/rates?base={from}&quotes={to}&from={start}{group}")).await?;
    let mut out: Vec<(String, f64)> = rows.into_iter().filter(|r| r.rate.is_finite() && r.rate > 0.0).map(|r| (r.date, r.rate)).collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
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

/// 界面偏好（币种、金额、上次的汇率），原样存取，限制 4KB。顺手删掉旧版留下的缓存文件。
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
}
