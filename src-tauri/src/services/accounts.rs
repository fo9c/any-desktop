//! 账号授权：哔哩哔哩扫码登录。
//!
//! 工具台作为一台独立的登录设备（和浏览器、手机互不影响），扫码后拿到自己的一套 Cookie。
//! 凭证存在数据目录的 secrets/bilibili.json（目录 0700、文件 0600，不进备份），
//! 不放钥匙串：本应用是临时签名，每次更新签名都会变，钥匙串会在每次更新后弹密码框。
//! 退出登录会先通知 B 站注销这台设备，再删除本地文件；「清除所有数据」「卸载」随数据目录一起删除。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

use super::storage::Paths;

const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const REFERER: &str = "https://www.bilibili.com/";
/// 登录后要保存的 Cookie（其余的不需要）
const KEEP: [&str; 5] = ["SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5", "sid"];

fn client() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(12))
            .user_agent(UA)
            .build()
            .expect("无法创建 HTTP 客户端")
    })
}

#[derive(Serialize, Deserialize, Clone, Default)]
struct Session {
    cookies: BTreeMap<String, String>,
    refresh_token: String,
    /// 登录时间（毫秒）
    saved_at: i64,
    /// 上次成功读到的账号资料，离线时也能显示
    profile: Option<Profile>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Profile {
    pub mid: u64,
    pub uname: String,
    pub level: u32,
    /// 「大会员」「年度大会员」等；不是会员为 None
    pub vip: Option<String>,
    /// 本地缓存的头像路径（界面用 xcache 协议显示）
    pub face: Option<String>,
}

#[derive(Serialize)]
pub struct Status {
    /// none 未登录 / ok 已登录 / expired 登录已失效 / offline 连不上 B 站（显示上次的资料）
    state: &'static str,
    profile: Option<Profile>,
    saved_at: Option<i64>,
}

#[derive(Serialize)]
pub struct QrStart {
    key: String,
    /// 二维码 SVG
    svg: String,
}

#[derive(Serialize)]
pub struct QrPoll {
    /// waiting 等待扫码 / scanned 已扫码待确认 / expired 二维码过期 / done 登录完成
    state: &'static str,
    status: Option<Status>,
}

pub(crate) fn secrets_dir(paths: &Paths) -> PathBuf {
    paths.root.join("secrets")
}
fn session_file(paths: &Paths) -> PathBuf {
    secrets_dir(paths).join("bilibili.json")
}
fn face_file(paths: &Paths) -> PathBuf {
    paths.cache.join("accounts").join("bilibili-face.jpg")
}

fn load(paths: &Paths) -> Option<Session> {
    let bytes = std::fs::read(session_file(paths)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn store(paths: &Paths, s: &Session) -> Result<(), String> {
    let dir = secrets_dir(paths);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    restrict(&dir, 0o700);
    let file = session_file(paths);
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(s).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    restrict(&tmp, 0o600);
    std::fs::rename(&tmp, &file).map_err(|e| e.to_string())
}

pub(crate) fn restrict(p: &Path, mode: u32) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode));
    }
}

fn wipe(paths: &Paths) {
    let _ = std::fs::remove_file(session_file(paths));
    let _ = std::fs::remove_file(face_file(paths));
}

fn cookie_header(s: &Session) -> String {
    s.cookies.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("; ")
}

/// 给以后的下载功能用：已登录时返回 Cookie 头
#[allow(dead_code)]
pub fn bilibili_cookie(paths: &Paths) -> Option<String> {
    load(paths).map(|s| cookie_header(&s))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// 用 nav 接口读账号资料。Ok(None) 表示 B 站说没登录（凭证失效）
async fn fetch_profile(paths: &Paths, s: &Session) -> Result<Option<Profile>, String> {
    let v: serde_json::Value = client()
        .get("https://api.bilibili.com/x/web-interface/nav")
        .header("Referer", REFERER)
        .header("Cookie", cookie_header(s))
        .send()
        .await
        .map_err(|e| e.to_string())?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    let d = &v["data"];
    if !d["isLogin"].as_bool().unwrap_or(false) {
        return Ok(None);
    }
    let vip = (d["vipStatus"].as_i64().unwrap_or(0) == 1)
        .then(|| d["vip"]["label"]["text"].as_str().filter(|t| !t.is_empty()).unwrap_or("大会员").to_string());
    let face = match d["face"].as_str() {
        Some(url) if !url.is_empty() => save_face(paths, url).await,
        _ => None,
    };
    Ok(Some(Profile {
        mid: d["mid"].as_u64().unwrap_or(0),
        uname: d["uname"].as_str().unwrap_or("").to_string(),
        level: d["level_info"]["current_level"].as_u64().unwrap_or(0) as u32,
        vip,
        face,
    }))
}

async fn save_face(paths: &Paths, url: &str) -> Option<String> {
    let url = format!("{}@120w_120h_1c.jpg", url.replace("http://", "https://"));
    let bytes = client().get(&url).header("Referer", REFERER).send().await.ok()?.bytes().await.ok()?;
    let f = face_file(paths);
    std::fs::create_dir_all(f.parent()?).ok()?;
    std::fs::write(&f, &bytes).ok()?;
    Some(f.to_string_lossy().into_owned())
}

async fn status_of(paths: &Paths) -> Status {
    let Some(mut s) = load(paths) else {
        return Status { state: "none", profile: None, saved_at: None };
    };
    match fetch_profile(paths, &s).await {
        Ok(Some(p)) => {
            s.profile = Some(p.clone());
            let _ = store(paths, &s);
            Status { state: "ok", profile: Some(p), saved_at: Some(s.saved_at) }
        }
        Ok(None) => Status { state: "expired", profile: s.profile, saved_at: Some(s.saved_at) },
        Err(_) => Status { state: "offline", profile: s.profile, saved_at: Some(s.saved_at) },
    }
}

fn paths(app: &AppHandle) -> Result<tauri::State<'_, Paths>, String> {
    app.try_state::<Paths>().ok_or_else(|| "数据目录未就绪".to_string())
}

#[tauri::command]
pub async fn bili_status(app: AppHandle) -> Result<Status, String> {
    let p = paths(&app)?;
    Ok(status_of(&p).await)
}

#[tauri::command]
pub async fn bili_qr_start() -> Result<QrStart, String> {
    let v: serde_json::Value = client()
        .get("https://passport.bilibili.com/x/passport-login/web/qrcode/generate")
        .header("Referer", REFERER)
        .send()
        .await
        .map_err(|e| format!("连不上 B 站：{e}"))?
        .json()
        .await
        .map_err(|e| e.to_string())?;
    let url = v["data"]["url"].as_str().ok_or("B 站没有返回二维码")?;
    let key = v["data"]["qrcode_key"].as_str().ok_or("B 站没有返回二维码")?.to_string();
    let code = qrcode::QrCode::new(url.as_bytes()).map_err(|e| e.to_string())?;
    let svg = code
        .render::<qrcode::render::svg::Color>()
        .quiet_zone(false)
        .dark_color(qrcode::render::svg::Color("#000000"))
        .light_color(qrcode::render::svg::Color("#ffffff"))
        .build();
    Ok(QrStart { key, svg })
}

#[tauri::command]
pub async fn bili_qr_poll(app: AppHandle, key: String) -> Result<QrPoll, String> {
    let resp = client()
        .get("https://passport.bilibili.com/x/passport-login/web/qrcode/poll")
        .query(&[("qrcode_key", key.as_str())])
        .header("Referer", REFERER)
        .send()
        .await
        .map_err(|e| format!("连不上 B 站：{e}"))?;
    let mut cookies = BTreeMap::new();
    for h in resp.headers().get_all(reqwest::header::SET_COOKIE) {
        let Ok(h) = h.to_str() else { continue };
        let Some((k, rest)) = h.split_once('=') else { continue };
        let v = rest.split(';').next().unwrap_or("");
        if KEEP.contains(&k.trim()) && !v.is_empty() {
            cookies.insert(k.trim().to_string(), v.to_string());
        }
    }
    let v: serde_json::Value = resp.json().await.map_err(|e| e.to_string())?;
    let d = &v["data"];
    let state = match d["code"].as_i64().unwrap_or(-1) {
        0 => "done",
        86090 => "scanned",
        86038 => "expired",
        86101 => "waiting",
        _ => return Err(d["message"].as_str().unwrap_or("扫码登录失败").to_string()),
    };
    if state != "done" {
        return Ok(QrPoll { state, status: None });
    }
    if !cookies.contains_key("SESSDATA") {
        return Err("B 站没有返回登录凭证，请重试".into());
    }
    let p = paths(&app)?;
    let session = Session {
        cookies,
        refresh_token: d["refresh_token"].as_str().unwrap_or("").to_string(),
        saved_at: now_ms(),
        profile: None,
    };
    store(&p, &session)?;
    Ok(QrPoll { state, status: Some(status_of(&p).await) })
}

#[tauri::command]
pub async fn bili_logout(app: AppHandle) -> Result<(), String> {
    let p = paths(&app)?;
    if let Some(s) = load(&p) {
        // 通知 B 站注销这台设备；网络失败也照样删除本地凭证
        if let Some(csrf) = s.cookies.get("bili_jct") {
            let _ = client()
                .post("https://passport.bilibili.com/login/exit/v2")
                .header("Referer", REFERER)
                .header("Cookie", cookie_header(&s))
                .form(&[("biliCSRF", csrf.as_str())])
                .send()
                .await;
        }
    }
    wipe(&p);
    Ok(())
}
