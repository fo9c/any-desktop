//! 共享 HTTP 客户端：reqwest（rustls-tls + json），超时 10 秒。

use std::sync::OnceLock;
use std::time::{Duration, Instant};

pub const TIMEOUT: Duration = Duration::from_secs(10);

pub fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(TIMEOUT)
            .user_agent(concat!("gongjutai/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("无法创建 HTTP 客户端")
    })
}

/// http-check：返回 (状态码, 耗时毫秒)。
pub async fn check(url: &str) -> Result<(u16, f64), String> {
    let t = Instant::now();
    let resp = client().get(url).send().await.map_err(describe)?;
    let ms = t.elapsed().as_secs_f64() * 1000.0;
    Ok((resp.status().as_u16(), ms))
}

/// http-json：请求 JSON 并按 JSON Pointer 取数值。
pub async fn fetch_json_number(url: &str, pointer: &str) -> Result<f64, String> {
    let resp = client().get(url).send().await.map_err(describe)?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("HTTP {}", status.as_u16()));
    }
    let json: serde_json::Value = resp.json().await.map_err(|e| format!("不是有效的 JSON：{e}"))?;
    let v = json.pointer(pointer).ok_or_else(|| format!("JSON Pointer {pointer} 没有取到值"))?;
    match v {
        serde_json::Value::Number(n) => n.as_f64().ok_or_else(|| "数值无法转换".into()),
        serde_json::Value::String(s) => s.trim().parse::<f64>().map_err(|_| format!("取到的不是数值：{s}")),
        serde_json::Value::Bool(b) => Ok(if *b { 1.0 } else { 0.0 }),
        other => Err(format!("取到的不是数值：{other}")),
    }
}

fn describe(e: reqwest::Error) -> String {
    if e.is_timeout() {
        format!("请求超时（{} 秒）", TIMEOUT.as_secs())
    } else if e.is_connect() {
        "无法连接".into()
    } else {
        e.to_string()
    }
}
