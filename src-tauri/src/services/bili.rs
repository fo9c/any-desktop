//! B 站采集：粘贴视频链接 → 解析成一张视频卡片（UP 主、标题、数据、标签、画质档位）→
//! 后台静默下载视频流和音频流，用系统 AVFoundation 无损合成一个 MP4 → 保存到「下载」或复制到剪贴板。
//!
//! - 链接：网页链接、分享文案（【标题】+ 链接）、客户端链接、BV 号、av 号、b23.tv 短链、?p= 分 P。
//! - 画质：带上「设置 → 账号授权」里的登录凭证时按账号权限取（普通账号 1080P，大会员 4K 等）；没登录最高 480P。
//! - 默认取 1080P（含 1080P+ / 1080P60，没有就取低一档）；4K、HDR、8K 列在档位里，用户点了才下载。
//! - 选流：同一画质里优先 AVC（码率最高、兼容最好），没有 AVC 用 HEVC（合成后把 hev1 改成 hvc1），不用 AV1（系统合成不了）。
//! - 只存原片，不带字幕、弹幕。缓存规则和 X 采集一致：最近 10 条、总量 1GB、超过 200MB 的视频不自动预取。

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

use super::storage::{dir_size, Db, Paths};

const MODULE_ID: &str = "bili-collector";
const HISTORY_LIMIT: usize = 10;
const CACHE_MAX_BYTES: u64 = 1024 * 1024 * 1024;
const AUTO_MAX_BYTES: u64 = 200 * 1024 * 1024;
/// 默认画质上限（B 站画质编号）：80 是 1080P、112 是 1080P+、116 是 1080P60，120 起是 4K / HDR / 8K
const DEFAULT_TIER: u32 = 116;
const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
const REFERER: &str = "https://www.bilibili.com/";

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Stat {
    pub view: u64,
    pub danmaku: u64,
    pub like: u64,
    pub coin: u64,
    pub favorite: u64,
    /// 评论、分享：旧缓存里没有（None 时不显示）
    #[serde(default)]
    pub reply: Option<u64>,
    #[serde(default)]
    pub share: Option<u64>,
}

/// 画质档位：available = 这个账号能拿到；否则 lock 说明原因（登录 / 大会员）
#[derive(Serialize, Deserialize, Clone)]
pub struct Tier {
    pub id: u32,
    pub label: String,
    pub available: bool,
    pub lock: Option<String>,
    /// 这一档会用的编码：AVC 优先，其次 HEVC、AV1（拿不到的档位没有）
    #[serde(default)]
    pub codec: Option<String>,
    /// 这一档要下载的流（拿不到的档位和旧缓存里没有）
    #[serde(default)]
    pub stream: Option<Stream>,
}

/// 选中的那一档流的参数（显示在文件行）
#[derive(Serialize, Deserialize, Clone)]
pub struct Stream {
    pub quality: u32,
    pub label: String,
    pub width: u32,
    pub height: u32,
    pub codec: String,
    pub vkbps: u32,
    pub fps: String,
    pub akbps: u32,
    /// 估算大小（码率 × 时长）
    pub est_bytes: u64,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Video {
    /// 缓存键：BV 号，分 P 时加 _p2
    pub id: String,
    pub bvid: String,
    pub page: u32,
    pub pages: u32,
    /// 分 P 标题（只有多 P 时有）
    pub part: Option<String>,
    pub url: String,
    pub title: String,
    pub up: String,
    pub up_face: String,
    pub up_level: u32,
    /// 1 原创 / 2 转载
    pub copyright: u8,
    /// 发布时间（秒）
    pub pubdate: i64,
    /// 本 P 时长（秒）
    pub duration: u32,
    pub width: u32,
    pub height: u32,
    pub cover: String,
    pub stat: Stat,
    pub tags: Vec<String>,
    pub stream: Stream,
    pub tiers: Vec<Tier>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct HistoryEntry {
    pub ts: i64,
    pub id: String,
    pub url: String,
    pub title: String,
}

#[derive(Serialize, Clone)]
pub struct FileInfo {
    pub path: String,
    pub bytes: u64,
}

#[derive(Serialize, Clone)]
pub struct Local {
    pub avatar: Option<String>,
    pub cover: Option<String>,
    pub file: Option<FileInfo>,
    pub palette: Vec<[u8; 3]>,
}

#[derive(Serialize, Clone)]
pub struct SavedFile {
    pub path: String,
    pub bytes: u64,
    pub existed: bool,
}

#[derive(Serialize, Clone)]
struct Progress {
    post_id: String,
    index: usize,
    quality: u32,
    /// download / convert（合成中）/ done / skipped
    stage: &'static str,
    received: u64,
    total: Option<u64>,
}

#[derive(Serialize, Clone)]
struct LocalEvent {
    id: String,
    quality: u32,
    local: Local,
}

#[derive(Default)]
pub struct Locks(Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>);

/// 每条视频的每个画质一把锁：点 4K 时不用等后台的 1080P 下完
fn lock_for(app: &AppHandle, v: &Video) -> Arc<tokio::sync::Mutex<()>> {
    app.state::<Locks>().0.lock().unwrap().entry(format!("{}-{}", v.id, v.stream.quality)).or_default().clone()
}

fn client() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(30))
            .user_agent(UA)
            .build()
            .expect("无法创建 HTTP 客户端")
    })
}

fn net_err(e: reqwest::Error) -> String {
    #[cfg(test)]
    eprintln!("net error: {e:?}");
    if e.is_timeout() {
        "连接 B 站超时，请检查网络或代理".into()
    } else if e.is_connect() {
        "连不上 B 站，请检查网络或代理".into()
    } else {
        e.to_string()
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

// ---------- 链接解析 ----------

#[derive(Debug, PartialEq)]
pub struct Target {
    pub bvid: Option<String>,
    pub aid: Option<u64>,
    pub page: u32,
}

/// 从文字里找出第一个 http 链接（分享文案前面带【标题】）
fn first_url(s: &str) -> Option<&str> {
    let i = s.find("http")?;
    let rest = &s[i..];
    Some(rest.split(|c: char| c.is_whitespace() || c == '】' || c == '」').next().unwrap_or(rest))
}

/// 识别 BV 号 / av 号 / 分 P。b23.tv 短链要先跳转（见 resolve_target）。
pub fn parse_target(input: &str) -> Option<Target> {
    let s = input.trim();
    let page = s
        .split(['?', '&'])
        .find_map(|kv| kv.strip_prefix("p="))
        .and_then(|v| v.chars().take_while(|c| c.is_ascii_digit()).collect::<String>().parse().ok())
        .filter(|p: &u32| *p >= 1)
        .unwrap_or(1);
    let b = s.as_bytes();
    for i in 0..b.len().saturating_sub(11) {
        if (b[i] == b'B' || b[i] == b'b') && (b[i + 1] == b'V' || b[i + 1] == b'v') && b[i + 2] == b'1' {
            let cand = &s[i..i + 12];
            if cand[2..].bytes().all(|c| c.is_ascii_alphanumeric()) && (i + 12 == b.len() || !b[i + 12].is_ascii_alphanumeric()) {
                return Some(Target { bvid: Some(format!("BV{}", &cand[2..])), aid: None, page });
            }
        }
    }
    // av 号：/video/av123 或单独的 av123
    let lower = s.to_ascii_lowercase();
    for (i, _) in lower.match_indices("av") {
        let before_ok = i == 0 || !lower.as_bytes()[i - 1].is_ascii_alphanumeric();
        let digits: String = lower[i + 2..].chars().take_while(|c| c.is_ascii_digit()).collect();
        if before_ok && !digits.is_empty() {
            return digits.parse().ok().map(|aid| Target { bvid: None, aid: Some(aid), page });
        }
    }
    None
}

async fn resolve_target(input: &str) -> Result<Target, String> {
    if let Some(t) = parse_target(input) {
        return Ok(t);
    }
    if let Some(u) = first_url(input).filter(|u| u.contains("b23.tv")) {
        let resp = client().get(u).send().await.map_err(net_err)?;
        if let Some(t) = parse_target(resp.url().as_str()) {
            return Ok(t);
        }
    }
    Err("没有识别出 B 站视频链接，请粘贴视频页链接、分享链接或 BV 号".into())
}

// ---------- 接口 ----------

fn cookie(app: &AppHandle) -> Option<String> {
    super::accounts::bilibili_cookie(&app.state::<Paths>())
}

async fn get_json(ck: &Option<String>, url: &str) -> Result<Value, String> {
    let mut req = client().get(url).header("Referer", REFERER);
    if let Some(c) = ck {
        req = req.header("Cookie", c);
    }
    let v: Value = req.send().await.map_err(net_err)?.json().await.map_err(|e| e.to_string())?;
    if v["code"].as_i64().unwrap_or(0) != 0 {
        return Err(match v["code"].as_i64() {
            Some(-404) | Some(62002) | Some(62004) => "视频不存在或已被删除".into(),
            Some(-403) => "没有权限访问这个视频（可能需要登录或大会员）".into(),
            Some(-412) => "请求太频繁，被 B 站暂时拦截，稍后再试".into(),
            _ => v["message"].as_str().unwrap_or("B 站接口返回错误").to_string(),
        });
    }
    Ok(v)
}

const MIXIN: [usize; 64] = [
    46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16,
    24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

/// B 站接口签名（wbi）：用 nav 接口给的两段 key 打乱拼接，再对参数 md5。
async fn wbi_sign(ck: &Option<String>, mut params: Vec<(String, String)>) -> Result<String, String> {
    // 未登录时 nav 返回 code -101，但签名用的 wbi_img 照样在 data 里，所以这里不检查 code
    let mut req = client().get("https://api.bilibili.com/x/web-interface/nav").header("Referer", REFERER);
    if let Some(c) = ck {
        req = req.header("Cookie", c);
    }
    let nav: Value = req.send().await.map_err(net_err)?.json().await.map_err(|e| e.to_string())?;
    let key = |field: &str| -> String {
        nav["data"]["wbi_img"][field].as_str().unwrap_or("").rsplit('/').next().unwrap_or("").split('.').next().unwrap_or("").to_string()
    };
    let raw: Vec<char> = format!("{}{}", key("img_url"), key("sub_url")).chars().collect();
    if raw.len() < 64 {
        return Err("拿不到 B 站接口签名".into());
    }
    let mixin: String = MIXIN.iter().map(|&i| raw[i]).take(32).collect();
    let wts = (now_ms() / 1000).to_string();
    params.push(("wts".into(), wts));
    params.sort_by(|a, b| a.0.cmp(&b.0));
    let query = params
        .iter()
        .map(|(k, v)| {
            let v: String = v.chars().filter(|c| !"!'()*".contains(*c)).collect();
            format!("{}={}", urlencode(k), urlencode(&v))
        })
        .collect::<Vec<_>>()
        .join("&");
    let rid = format!("{:x}", md5::compute(format!("{query}{mixin}")));
    Ok(format!("{query}&w_rid={rid}"))
}

fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

struct Picked {
    stream: Stream,
    /// 主地址 + 备用地址，B 站自家 CDN 排前面；P2P 节点（mcdn / 8082 端口）放最后，常常连不上
    video_urls: Vec<String>,
    audio_urls: Vec<String>,
    tiers: Vec<Tier>,
}

fn candidates(x: &Value) -> Vec<String> {
    let mut v: Vec<String> = [x["baseUrl"].as_str().or_else(|| x["base_url"].as_str())]
        .into_iter()
        .flatten()
        .map(String::from)
        .chain(
            x["backupUrl"].as_array().or_else(|| x["backup_url"].as_array()).into_iter().flatten().filter_map(|u| u.as_str().map(String::from)),
        )
        .collect();
    let p2p = |u: &String| u.contains(".mcdn.") || u.contains(":8082") || u.contains("szbdyd.com");
    v.sort_by_key(p2p);
    v.dedup();
    v
}

/// 取播放地址并选流。地址几个小时就过期，所以下载前会重新取一次。
async fn play(ck: &Option<String>, bvid: &str, cid: u64, duration: u32, want: Option<u32>) -> Result<Picked, String> {
    let q = wbi_sign(
        ck,
        vec![
            ("bvid".into(), bvid.into()),
            ("cid".into(), cid.to_string()),
            ("qn".into(), "127".into()),
            ("fnval".into(), "4048".into()),
            ("fnver".into(), "0".into()),
            ("fourk".into(), "1".into()),
        ],
    )
    .await?;
    let v = get_json(ck, &format!("https://api.bilibili.com/x/player/wbi/playurl?{q}")).await?;
    let d = &v["data"];
    let videos = d["dash"]["video"].as_array().ok_or("这个视频没有可下载的视频流")?;
    let audios = d["dash"]["audio"].as_array().cloned().unwrap_or_default();
    let audio = audios.iter().max_by_key(|a| a["bandwidth"].as_u64().unwrap_or(0)).ok_or("这个视频没有音频流")?;
    // 某一档里能合成的流：AVC 优先，其次 HEVC
    let at = |id: u32| {
        let of = |c: u64| videos.iter().find(|x| x["id"].as_u64() == Some(id as u64) && x["codecid"].as_u64() == Some(c));
        of(7).or_else(|| of(12))
    };
    let stream_of = |x: &Value, label: &str| {
        let (vbw, abw) = (x["bandwidth"].as_u64().unwrap_or(0), audio["bandwidth"].as_u64().unwrap_or(0));
        Stream {
            quality: x["id"].as_u64().unwrap_or(0) as u32,
            label: label.to_string(),
            width: x["width"].as_u64().unwrap_or(0) as u32,
            height: x["height"].as_u64().unwrap_or(0) as u32,
            codec: if x["codecid"].as_u64() == Some(7) { "AVC".into() } else { "HEVC".into() },
            vkbps: (vbw / 1000) as u32,
            fps: x["frameRate"].as_str().map(|f| f.trim_end_matches(".000").to_string()).unwrap_or_default(),
            akbps: (abw / 1000) as u32,
            est_bytes: (vbw + abw) * duration as u64 / 8,
        }
    };

    let available: Vec<u64> = videos.iter().filter_map(|x| x["id"].as_u64()).collect();
    let logged_in = ck.is_some();
    let descs = d["accept_description"].as_array().cloned().unwrap_or_default();
    let tiers = d["accept_quality"]
        .as_array()
        .cloned()
        .unwrap_or_default()
        .iter()
        .enumerate()
        .filter_map(|(i, q)| {
            let id = q.as_u64()? as u32;
            let label = descs.get(i).and_then(|x| x.as_str()).unwrap_or("").split_whitespace().last().unwrap_or("").to_string();
            let ok = available.contains(&(id as u64));
            let lock = (!ok).then(|| if !logged_in && id <= 80 { "需要登录".to_string() } else { "大会员".to_string() });
            let has = |c: u64| videos.iter().any(|x| x["id"].as_u64() == Some(id as u64) && x["codecid"].as_u64() == Some(c));
            let codec = if has(7) { Some("AVC") } else if has(12) { Some("HEVC") } else if has(13) { Some("AV1") } else { None }.map(String::from);
            let stream = at(id).map(|x| stream_of(x, &label));
            Some(Tier { id, label, available: ok, lock, codec, stream })
        })
        .collect::<Vec<_>>();
    let mut ids: Vec<u32> = available.iter().map(|&q| q as u32).filter(|&q| at(q).is_some()).collect();
    ids.sort_unstable();
    let quality = choose(&ids, want)?;
    let pick = at(quality).ok_or("没有可用的视频流")?;
    let label = tiers.iter().find(|t| t.id == quality).map(|t| t.label.clone()).unwrap_or_else(|| quality.to_string());
    Ok(Picked { stream: stream_of(pick, &label), video_urls: candidates(pick), audio_urls: candidates(audio), tiers })
}

/// 选哪一档（ids 从低到高，都是能合成的）：指定的那档还在就用它；没指定时取不超过 1080P 的最高一档。
/// 指定了 4K 以上却拿不到（大会员到期等）就报错，不悄悄换成低画质。
fn choose(ids: &[u32], want: Option<u32>) -> Result<u32, String> {
    if let Some(w) = want {
        if ids.contains(&w) {
            return Ok(w);
        }
        if w > DEFAULT_TIER {
            return Err("这个画质现在拿不到，可能需要大会员或重新登录".into());
        }
    }
    ids.iter().rev().find(|&&q| q <= DEFAULT_TIER).or(ids.first()).copied().ok_or_else(|| "没有系统能合成的视频编码（只有 AV1）".into())
}

async fn fetch_video(ck: &Option<String>, t: &Target) -> Result<Video, String> {
    let q = match (&t.bvid, t.aid) {
        (Some(b), _) => format!("bvid={b}"),
        (None, Some(a)) => format!("aid={a}"),
        _ => return Err("没有识别出视频编号".into()),
    };
    let v = get_json(ck, &format!("https://api.bilibili.com/x/web-interface/view?{q}")).await?;
    let d = &v["data"];
    let bvid = d["bvid"].as_str().ok_or("B 站没有返回视频信息")?.to_string();
    let pages = d["pages"].as_array().cloned().unwrap_or_default();
    let page = t.page.min(pages.len().max(1) as u32);
    let p = pages.get(page as usize - 1).cloned().unwrap_or(Value::Null);
    let cid = p["cid"].as_u64().or_else(|| d["cid"].as_u64()).ok_or("拿不到视频分 P 信息")?;
    let duration = p["duration"].as_u64().or_else(|| d["duration"].as_u64()).unwrap_or(0) as u32;
    let dim = if p["dimension"].is_object() { &p["dimension"] } else { &d["dimension"] };
    let (mut w, mut h) = (dim["width"].as_u64().unwrap_or(0) as u32, dim["height"].as_u64().unwrap_or(0) as u32);
    if dim["rotate"].as_u64() == Some(1) {
        std::mem::swap(&mut w, &mut h);
    }
    let mid = d["owner"]["mid"].as_u64().unwrap_or(0);
    let picked = play(ck, &bvid, cid, duration, None).await?;
    // UP 主等级和标签：失败不影响下载
    let level = get_json(ck, &format!("https://api.bilibili.com/x/web-interface/card?mid={mid}"))
        .await
        .ok()
        .and_then(|c| c["data"]["card"]["level_info"]["current_level"].as_u64())
        .unwrap_or(0) as u32;
    let tags = get_json(ck, &format!("https://api.bilibili.com/x/tag/archive/tags?bvid={bvid}"))
        .await
        .ok()
        .and_then(|t| t["data"].as_array().map(|a| a.iter().filter_map(|x| x["tag_name"].as_str().map(String::from)).collect()))
        .unwrap_or_default();
    let s = &d["stat"];
    let n = |k: &str| s[k].as_u64().unwrap_or(0);
    let id = if page > 1 { format!("{bvid}_p{page}") } else { bvid.clone() };
    Ok(Video {
        url: format!("https://www.bilibili.com/video/{bvid}{}", if page > 1 { format!("?p={page}") } else { String::new() }),
        id,
        bvid,
        page,
        pages: pages.len() as u32,
        part: (pages.len() > 1).then(|| p["part"].as_str().unwrap_or("").to_string()),
        title: d["title"].as_str().unwrap_or("").to_string(),
        up: d["owner"]["name"].as_str().unwrap_or("").to_string(),
        up_face: d["owner"]["face"].as_str().unwrap_or("").replace("http://", "https://"),
        up_level: level,
        copyright: d["copyright"].as_u64().unwrap_or(1) as u8,
        pubdate: d["pubdate"].as_i64().unwrap_or(0),
        duration,
        width: if picked.stream.width > 0 { picked.stream.width } else { w },
        height: if picked.stream.height > 0 { picked.stream.height } else { h },
        cover: d["pic"].as_str().unwrap_or("").replace("http://", "https://"),
        stat: Stat {
            view: n("view"),
            danmaku: n("danmaku"),
            like: n("like"),
            coin: n("coin"),
            favorite: n("favorite"),
            reply: Some(n("reply")),
            share: Some(n("share")),
        },
        tags,
        stream: picked.stream,
        tiers: picked.tiers,
    })
}

// ---------- 缓存 ----------

fn cache_root(app: &AppHandle) -> PathBuf {
    app.state::<Paths>().cache.join("bili-collector")
}
fn video_dir(app: &AppHandle, id: &str) -> PathBuf {
    cache_root(app).join(id)
}
fn sanitize(s: &str, max: usize) -> String {
    let t: String = s.chars().map(|c| if c.is_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect();
    let t = t.trim_matches('_').to_string();
    t.chars().take(max).collect()
}
fn plain_name(v: &Video) -> String {
    let p = if v.page > 1 { format!("_p{}", v.page) } else { String::new() };
    format!("{}_{}_{}{}", sanitize(&v.up, 20), sanitize(&v.title, 40), v.bvid, p)
}
/// 4K 以上的文件名带上画质，和默认的那份分开存
fn file_name(v: &Video) -> String {
    let q = if v.stream.quality > DEFAULT_TIER { format!("_{}", sanitize(&v.stream.label, 12)) } else { String::new() };
    format!("{}{q}.mp4", plain_name(v))
}
fn final_path(app: &AppHandle, v: &Video) -> PathBuf {
    video_dir(app, &v.id).join(file_name(v))
}
fn exists(p: &Path) -> Option<String> {
    p.is_file().then(|| p.to_string_lossy().into_owned())
}

fn local_state(app: &AppHandle, v: &Video) -> Local {
    let dir = video_dir(app, &v.id);
    let f = final_path(app, v);
    Local {
        avatar: exists(&dir.join("avatar.jpg")),
        cover: exists(&dir.join("cover.jpg")),
        file: fs::metadata(&f).ok().filter(|m| m.is_file()).map(|m| FileInfo { path: f.to_string_lossy().into_owned(), bytes: m.len() }),
        palette: fs::read_to_string(dir.join("palette.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default(),
    }
}

fn emit_local(app: &AppHandle, v: &Video) {
    let _ = app.emit("bili-local", LocalEvent { id: v.id.clone(), quality: v.stream.quality, local: local_state(app, v) });
}
fn emit(app: &AppHandle, v: &Video, stage: &'static str, received: u64, total: Option<u64>) {
    let _ = app.emit("bili-progress", Progress { post_id: v.id.clone(), index: 0, quality: v.stream.quality, stage, received, total });
}

#[tauri::command]
pub async fn bili_resolve(app: AppHandle, link: String) -> Result<(Video, Local), String> {
    let t = resolve_target(&link).await?;
    // 已在最近列表里：直接读本地，不联网
    if let Some(b) = &t.bvid {
        let id = if t.page > 1 { format!("{b}_p{}", t.page) } else { b.clone() };
        if let Some(mut v) = fs::read_to_string(video_dir(&app, &id).join("video.json")).ok().and_then(|s| serde_json::from_str::<Video>(&s).ok()) {
            // 旧版默认取最高画质：4K 以上的那份改成带画质的名字留着，下面重新解析成默认 1080P
            if v.stream.quality > DEFAULT_TIER {
                let d = video_dir(&app, &id);
                let fresh = fetch_video(&cookie(&app), &t).await?;
                let _ = fs::rename(d.join(format!("{}.mp4", plain_name(&v))), d.join(file_name(&v)));
                v = fresh;
                let _ = fs::write(d.join("video.json"), serde_json::to_vec(&v).unwrap_or_default());
            }
            // 旧缓存没有评论 / 分享数：补一次（只请求视频信息接口，失败就照旧显示）
            if v.stat.reply.is_none() {
                if let Ok(j) = get_json(&cookie(&app), &format!("https://api.bilibili.com/x/web-interface/view?bvid={}", v.bvid)).await {
                    let s = &j["data"]["stat"];
                    v.stat.reply = s["reply"].as_u64();
                    v.stat.share = s["share"].as_u64();
                    let _ = fs::write(video_dir(&app, &id).join("video.json"), serde_json::to_vec(&v).unwrap_or_default());
                }
            }
            let _ = record(&app, &v);
            let local = local_state(&app, &v);
            let (a, vv) = (app.clone(), v.clone());
            tauri::async_runtime::spawn(async move { prefetch(a, vv).await });
            return Ok((v, local));
        }
    }
    let v = fetch_video(&cookie(&app), &t).await?;
    let dir = video_dir(&app, &v.id);
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建缓存目录：{e}"))?;
    fs::write(dir.join("video.json"), serde_json::to_vec(&v).unwrap_or_default()).map_err(|e| e.to_string())?;
    if let Err(e) = record(&app, &v) {
        eprintln!("最近列表写入失败：{e}");
    }
    let local = local_state(&app, &v);
    let (a, vv) = (app.clone(), v.clone());
    tauri::async_runtime::spawn(async move { prefetch(a, vv).await });
    Ok((v, local))
}

#[tauri::command]
pub fn bili_local(app: AppHandle, video: Video) -> Local {
    local_state(&app, &video)
}

async fn fetch_small(url: &str, dest: &Path) -> Result<(), String> {
    let bytes = client().get(url).header("Referer", REFERER).send().await.map_err(net_err)?.bytes().await.map_err(net_err)?;
    let part = dest.with_extension("part");
    fs::write(&part, &bytes).map_err(|e| e.to_string())?;
    fs::rename(&part, dest).map_err(|e| e.to_string())
}

async fn prefetch(app: AppHandle, v: Video) {
    let lock = lock_for(&app, &v);
    let _guard = lock.lock().await;
    let dir = video_dir(&app, &v.id);
    if !dir.is_dir() {
        return;
    }
    let cover = dir.join("cover.jpg");
    let avatar = dir.join("avatar.jpg");
    let (c, a) = (
        (!cover.is_file() && !v.cover.is_empty()).then(|| format!("{}@1280w_720h_1c.jpg", v.cover)),
        (!avatar.is_file() && !v.up_face.is_empty()).then(|| format!("{}@120w_120h_1c.jpg", v.up_face)),
    );
    let (r1, r2) = tokio::join!(
        async { if let Some(u) = &c { let _ = fetch_small(u, &cover).await; } },
        async { if let Some(u) = &a { let _ = fetch_small(u, &avatar).await; } }
    );
    let _ = (r1, r2);
    #[cfg(target_os = "macos")]
    if !dir.join("palette.json").is_file() && cover.is_file() {
        let t = cover.clone();
        if let Ok(Some(colors)) = tauri::async_runtime::spawn_blocking(move || super::collector_mac::palette(&t)).await {
            let _ = fs::write(dir.join("palette.json"), serde_json::to_vec(&colors).unwrap_or_default());
        }
    }
    emit_local(&app, &v);
    let _ = materialize(&app, &v, true).await;
    emit_local(&app, &v);
    enforce_cache_cap(&app, &v.id);
}

/// 依次尝试候选地址，直到有一个下完；失败的那次已收的字节从进度里扣掉
async fn download_any(urls: &[String], dest: &Path, done: Arc<std::sync::atomic::AtomicU64>, on_chunk: impl Fn() + Clone) -> Result<(), String> {
    let mut last = "没有可用的下载地址".to_string();
    for u in urls {
        let before = done.load(std::sync::atomic::Ordering::Relaxed);
        match download(u, dest, done.clone(), on_chunk.clone()).await {
            Ok(()) => return Ok(()),
            Err(e) => {
                let now = done.load(std::sync::atomic::Ordering::Relaxed);
                done.fetch_sub(now.saturating_sub(before), std::sync::atomic::Ordering::Relaxed);
                last = e;
            }
        }
    }
    Err(last)
}

/// 一边下载一边汇报「视频 + 音频」合计进度
async fn download(url: &str, dest: &Path, done: Arc<std::sync::atomic::AtomicU64>, on_chunk: impl Fn()) -> Result<(), String> {
    let mut resp = client().get(url).header("Referer", REFERER).send().await.map_err(net_err)?;
    if !resp.status().is_success() {
        return Err(format!("下载失败：HTTP {}", resp.status().as_u16()));
    }
    let part = dest.with_extension("part");
    let mut f = fs::File::create(&part).map_err(|e| format!("无法写入缓存：{e}"))?;
    let r: Result<(), String> = async {
        while let Some(chunk) = resp.chunk().await.map_err(net_err)? {
            f.write_all(&chunk).map_err(|e| e.to_string())?;
            done.fetch_add(chunk.len() as u64, std::sync::atomic::Ordering::Relaxed);
            on_chunk();
        }
        Ok(())
    }
    .await;
    drop(f);
    if let Err(e) = r {
        let _ = fs::remove_file(&part);
        return Err(e);
    }
    fs::rename(&part, dest).map_err(|e| e.to_string())
}

async fn materialize(app: &AppHandle, v: &Video, auto: bool) -> Result<(), String> {
    let dest = final_path(app, v);
    if let Ok(m) = fs::metadata(&dest) {
        emit(app, v, "done", m.len(), Some(m.len()));
        return Ok(());
    }
    if auto && v.stream.est_bytes > AUTO_MAX_BYTES {
        emit(app, v, "skipped", 0, Some(v.stream.est_bytes));
        return Ok(());
    }
    let dir = video_dir(app, &v.id);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    // 地址会过期：下载前重新取
    let ck = cookie(app);
    let cid_v = get_json(&ck, &format!("https://api.bilibili.com/x/web-interface/view?bvid={}", v.bvid)).await?;
    let cid = cid_v["data"]["pages"]
        .as_array()
        .and_then(|p| p.get(v.page as usize - 1))
        .and_then(|p| p["cid"].as_u64())
        .or_else(|| cid_v["data"]["cid"].as_u64())
        .ok_or("拿不到视频分 P 信息")?;
    let picked = play(&ck, &v.bvid, cid, v.duration, Some(v.stream.quality)).await?;
    // 扩展名要用 mp4 / m4a，系统按扩展名识别格式（.m4s 读不出轨道）
    let (vpath, apath) = (dir.join(format!("stream-{}-video.mp4", v.stream.quality)), dir.join(format!("stream-{}-audio.m4a", v.stream.quality)));
    let total = picked.stream.est_bytes.max(1);
    let done = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let last = Arc::new(std::sync::atomic::AtomicU64::new(0));
    emit(app, v, "download", 0, Some(total));
    let report = {
        let (app, v, done, last) = (app.clone(), v.clone(), done.clone(), last.clone());
        move || {
            let n = done.load(std::sync::atomic::Ordering::Relaxed);
            if n - last.load(std::sync::atomic::Ordering::Relaxed) > 256 * 1024 {
                last.store(n, std::sync::atomic::Ordering::Relaxed);
                emit(&app, &v, "download", n.min(total), Some(total));
            }
        }
    };
    let (rv, ra) = tokio::join!(
        download_any(&picked.video_urls, &vpath, done.clone(), report.clone()),
        download_any(&picked.audio_urls, &apath, done.clone(), report)
    );
    rv?;
    ra?;
    emit(app, v, "convert", total, Some(total));
    #[cfg(target_os = "macos")]
    {
        let (vp, ap, d) = (vpath.clone(), apath.clone(), dest.clone());
        let r = tauri::async_runtime::spawn_blocking(move || super::collector_mac::mux_av(&vp, &ap, &d)).await.map_err(|e| e.to_string())?;
        let _ = fs::remove_file(&vpath);
        let _ = fs::remove_file(&apath);
        r?;
    }
    let bytes = fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
    emit(app, v, "done", bytes, Some(bytes));
    Ok(())
}

async fn ready_file(app: &AppHandle, v: &Video) -> Result<PathBuf, String> {
    let lock = lock_for(app, v);
    let _guard = lock.lock().await;
    materialize(app, v, false).await?;
    emit_local(app, v);
    Ok(final_path(app, v))
}

#[tauri::command]
pub async fn bili_save(app: AppHandle, video: Video) -> Result<SavedFile, String> {
    let src = ready_file(&app, &video).await?;
    let out = app.path().download_dir().unwrap_or_else(|_| PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Downloads"));
    let dest = out.join(src.file_name().unwrap_or_default());
    let (bytes, existed) = match fs::metadata(&dest) {
        Ok(m) => (m.len(), true),
        Err(_) => (fs::copy(&src, &dest).map_err(|e| format!("无法写入下载文件夹：{e}"))?, false),
    };
    Ok(SavedFile { path: dest.to_string_lossy().into_owned(), bytes, existed })
}

#[tauri::command]
pub async fn bili_copy(app: AppHandle, video: Video) -> Result<(), String> {
    let path = ready_file(&app, &video).await?;
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(super::collector_mac::copy_files(&[path]));
        })
        .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())??;
    }
    Ok(())
}

// ---------- 最近列表 ----------

fn record(app: &AppHandle, v: &Video) -> rusqlite::Result<()> {
    let entry = HistoryEntry { ts: now_ms(), id: v.id.clone(), url: v.url.clone(), title: v.title.clone() };
    let kept = {
        let db = app.state::<Db>();
        let conn = db.0.lock().unwrap();
        let exists: i64 = conn.query_row(
            "SELECT COUNT(*) FROM script_runs WHERE module_id = ?1 AND json_extract(output, '$.id') = ?2",
            params![MODULE_ID, entry.id],
            |r| r.get(0),
        )?;
        if exists > 0 {
            return Ok(());
        }
        conn.execute(
            "INSERT INTO script_runs(module_id, started_ts, duration_ms, exit_code, output) VALUES (?1, ?2, 0, 0, ?3)",
            params![MODULE_ID, entry.ts, serde_json::to_string(&entry).unwrap_or_default()],
        )?;
        prune_rows(&conn)?
    };
    if let Ok(rd) = fs::read_dir(cache_root(app)) {
        for e in rd.flatten() {
            if !kept.contains(&e.file_name().to_string_lossy().into_owned()) {
                let _ = fs::remove_dir_all(e.path());
            }
        }
    }
    Ok(())
}

fn prune_rows(conn: &rusqlite::Connection) -> rusqlite::Result<Vec<String>> {
    conn.execute(
        "DELETE FROM script_runs WHERE module_id = ?1 AND id NOT IN (
            SELECT id FROM script_runs WHERE module_id = ?1 ORDER BY started_ts DESC, id DESC LIMIT ?2)",
        params![MODULE_ID, HISTORY_LIMIT as i64],
    )?;
    let mut s = conn.prepare("SELECT json_extract(output, '$.id') FROM script_runs WHERE module_id = ?1 ORDER BY started_ts DESC, id DESC")?;
    let ids = s.query_map([MODULE_ID], |r| r.get::<_, Option<String>>(0))?.flatten().flatten().collect();
    Ok(ids)
}

fn enforce_cache_cap(app: &AppHandle, current: &str) {
    let root = cache_root(app);
    if dir_size(&root) <= CACHE_MAX_BYTES {
        return;
    }
    let ids = {
        let db = app.state::<Db>();
        let conn = db.0.lock().unwrap();
        prune_rows(&conn).unwrap_or_default()
    };
    let mut total = dir_size(&root);
    for id in ids.iter().rev() {
        if total <= CACHE_MAX_BYTES || id == current {
            continue;
        }
        let d = root.join(id);
        total = total.saturating_sub(dir_size(&d));
        let _ = fs::remove_dir_all(&d);
        let db = app.state::<Db>();
        let conn = db.0.lock().unwrap();
        let _ = conn.execute("DELETE FROM script_runs WHERE module_id = ?1 AND json_extract(output, '$.id') = ?2", params![MODULE_ID, id]);
    }
}

#[tauri::command]
pub fn bili_history(app: AppHandle) -> Result<Vec<HistoryEntry>, String> {
    let db = app.state::<Db>();
    let conn = db.0.lock().unwrap();
    let mut s = conn
        .prepare("SELECT output FROM script_runs WHERE module_id = ?1 ORDER BY started_ts DESC, id DESC LIMIT ?2")
        .map_err(|e| e.to_string())?;
    let rows = s.query_map(params![MODULE_ID, HISTORY_LIMIT as i64], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
    Ok(rows.flatten().filter_map(|s| serde_json::from_str(&s).ok()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn links() {
        let bv = |s: &str| parse_target(s).and_then(|t| t.bvid);
        assert_eq!(bv("https://www.bilibili.com/video/BV1mz4y1q7rV/?spm_id_from=333.337.search-card.all.click&vd_source=8a600506baaefaea11b526e8a4fe1ced").as_deref(), Some("BV1mz4y1q7rV"));
        assert_eq!(bv("【[4K|中字]油管3.1亿播放的神级MV】 https://www.bilibili.com/video/BV1mz4y1q7rV/?share_source=copy_web&vd_source=df9d").as_deref(), Some("BV1mz4y1q7rV"));
        assert_eq!(bv("【谁把我认知滤镜关了】https://www.bilibili.com/video/BV1jPxn6HEPh?vd_source=df9d62b28b869fa06816344d63cfaca0").as_deref(), Some("BV1jPxn6HEPh"));
        assert_eq!(bv("BV1dhn163E2V").as_deref(), Some("BV1dhn163E2V"));
        assert_eq!(parse_target("https://www.bilibili.com/video/BV1dhn163E2V?p=3").unwrap().page, 3);
        assert_eq!(parse_target("https://www.bilibili.com/video/av170001").unwrap().aid, Some(170001));
        assert!(parse_target("https://www.bilibili.com/").is_none());
        assert_eq!(first_url("【标题】 https://b23.tv/abc123 看看"), Some("https://b23.tv/abc123"));
    }

    #[test]
    fn default_1080() {
        // 大会员能拿到 4K 也默认 1080P；点了 4K 才用 4K
        assert_eq!(choose(&[32, 64, 80, 120, 127], None), Ok(80));
        assert_eq!(choose(&[64, 80, 112, 116, 120], None), Ok(116));
        assert_eq!(choose(&[64, 80, 120], Some(120)), Ok(120));
        assert_eq!(choose(&[16, 32], None), Ok(32));
        assert_eq!(choose(&[32, 80], Some(64)), Ok(80));
        assert!(choose(&[64, 80], Some(120)).is_err());
        assert!(choose(&[], None).is_err());
    }

    /// 联网端到端：解析 → 取流 → 下载 → 无损合成。用本机已登录的凭证（没有就按未登录）。
    /// BILI_LINK=… BILI_OUT=/tmp/x.mp4 cargo test --lib bili::tests::live -- --ignored --nocapture
    #[test]
    #[ignore]
    fn live() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let home = std::env::var("HOME").unwrap();
        let ck = std::fs::read(format!("{home}/Library/Application Support/dev.fo9c.gongjutai/secrets/bilibili.json"))
            .ok()
            .and_then(|b| serde_json::from_slice::<serde_json::Value>(&b).ok())
            .map(|v| v["cookies"].as_object().unwrap().iter().map(|(k, v)| format!("{k}={}", v.as_str().unwrap())).collect::<Vec<_>>().join("; "));
        println!("logged in: {}", ck.is_some());
        for link in [
            "https://www.bilibili.com/video/BV1mz4y1q7rV/?spm_id_from=333.337.search-card.all.click&vd_source=8a600506baaefaea11b526e8a4fe1ced",
            "【谁把我认知滤镜关了】https://www.bilibili.com/video/BV1jPxn6HEPh?vd_source=df9d62b28b869fa06816344d63cfaca0",
            "BV1dhn163E2V",
        ] {
            let t = rt.block_on(resolve_target(link)).unwrap();
            let v = rt.block_on(fetch_video(&ck, &t)).unwrap();
            println!(
                "{} | {} LV{} | {} | {}s {}x{} | {} {} {}kbps {}fps + AAC {}kbps ≈{}MB | tiers {:?} | tags {}",
                v.bvid, v.up, v.up_level, v.title, v.duration, v.width, v.height, v.stream.label, v.stream.codec, v.stream.vkbps,
                v.stream.fps, v.stream.akbps, v.stream.est_bytes / 1_000_000,
                v.tiers.iter().map(|t| format!("{}{}", t.label, if t.available { "" } else { "🔒" })).collect::<Vec<_>>(), v.tags.len()
            );
        }
        if let (Ok(link), Ok(out)) = (std::env::var("BILI_LINK"), std::env::var("BILI_OUT")) {
            let t = rt.block_on(resolve_target(&link)).unwrap();
            let v = rt.block_on(fetch_video(&ck, &t)).unwrap();
            let cid = rt.block_on(get_json(&ck, &format!("https://api.bilibili.com/x/web-interface/view?bvid={}", v.bvid))).unwrap()["data"]["cid"].as_u64().unwrap();
            let p = rt.block_on(play(&ck, &v.bvid, cid, v.duration, None)).unwrap();
            let dir = std::path::Path::new(&out).parent().unwrap().to_path_buf();
            let done = Arc::new(std::sync::atomic::AtomicU64::new(0));
            let (vp, ap) = (dir.join("t-video.mp4"), dir.join("t-audio.m4a"));
            let t0 = std::time::Instant::now();
            rt.block_on(async {
                let (a, b) = tokio::join!(download_any(&p.video_urls, &vp, done.clone(), || {}), download_any(&p.audio_urls, &ap, done.clone(), || {}));
                a.unwrap();
                b.unwrap();
            });
            println!("downloaded {} bytes in {:.1}s", done.load(std::sync::atomic::Ordering::Relaxed), t0.elapsed().as_secs_f64());
            let t1 = std::time::Instant::now();
            super::super::collector_mac::mux_av(&vp, &ap, std::path::Path::new(&out)).unwrap();
            println!("muxed in {:.2}s -> {} ({} bytes)", t1.elapsed().as_secs_f64(), out, std::fs::metadata(&out).unwrap().len());
            let _ = std::fs::remove_file(vp);
            let _ = std::fs::remove_file(ap);
        }
    }
}
