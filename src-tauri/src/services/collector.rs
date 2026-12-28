//! X 采集：给帖子链接，取出帖子内容和其中图片 / GIF / 视频的最高规格，保存到「下载」或复制到剪贴板。
//!
//! 负担：只在用户操作时运行，没有常驻任务和轮询。查询走 X 网页嵌入用的公开接口
//! cdn.syndication.twimg.com（403 时用 FxTwitter 解析公开帖子 ID）；下载边收边写盘，内存不随文件变大。
//!
//! 数据（全部在数据目录 cache/x-collector/ 下，「清除所有数据」「一键卸载」会一起删，不进备份）：
//! - 每条帖子一个文件夹 <帖子ID>/：post.json、头像、缩略图、取色结果、原文件（GIF 另存一份 mp4 供预览播放）。
//! - 最近列表 = 最近 10 条帖子，记录在 script_runs 表（module_id = x-collector）；超过 10 条连文件夹删最旧的，
//!   缓存总量超过 1 GB 也从最旧删起。没有定时任务：只在解析新帖子时清理。
//! - 同一帖子（按 ID 判断）再次出现时直接读本地，不联网；最近列表只记第一次采集的时间，再次打开不改顺序。
//! 流程：解析 → 立刻返回帖子 → 后台静默下载头像、缩略图、原文件（并行），GIF 下完立即转换；
//! 点「复制 / 保存」时等后台下完（进度从当时的位置继续显示）再执行，已下完则立即完成。
//! 外部依赖：无。GIF 转换和取色用 macOS 自带框架（collector_mac.rs）；只有视频的 mp4 低于原片分辨率时，
//! 才调用系统已装的 ffmpeg 合并 HLS 流，没装就用最高的 mp4。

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

use super::storage::{dir_size, now_ms, Db, Paths};

const MODULE_ID: &str = "x-collector";
const HISTORY_LIMIT: usize = 10;
const CACHE_MAX_BYTES: u64 = 1024 * 1024 * 1024;
/// 估算超过这个大小的视频不自动下载，点按钮才下
const AUTO_MAX_BYTES: u64 = 200 * 1024 * 1024;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct MediaItem {
    /// photo / gif / video
    pub kind: String,
    /// 下载文件的分辨率（exact = false 时是接口给的原片尺寸，不可靠）
    pub width: u32,
    pub height: u32,
    pub exact: bool,
    pub orig_w: u32,
    pub orig_h: u32,
    /// 最高规格的下载地址
    pub url: String,
    pub hls: Option<String>,
    /// 预览缩略图（小图）
    pub thumb: String,
    /// 下载文件的扩展名（GIF 下载的是 mp4，再转成 gif）
    pub ext: String,
    pub bitrate: Option<u64>,
    pub duration_ms: Option<u64>,
    pub alt: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Post {
    pub id: String,
    pub url: String,
    pub author: String,
    pub name: String,
    pub avatar: String,
    pub verified: bool,
    pub text: String,
    pub created_at: String,
    pub likes: u64,
    pub replies: u64,
    pub reply_to: Option<String>,
    pub media: Vec<MediaItem>,
}

#[derive(Serialize, Clone, Debug)]
pub struct SavedFile {
    pub path: String,
    pub bytes: u64,
    /// true = 下载目录里已有同名文件，没有覆盖
    pub existed: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct HistoryEntry {
    pub ts: i64,
    pub id: String,
    pub url: String,
    pub author: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct FileInfo {
    pub path: String,
    pub bytes: u64,
}

/// 一条帖子在本地已经有的东西（路径给界面用 asset 协议读取）。
#[derive(Serialize, Clone, Debug, Default)]
pub struct Local {
    pub avatar: Option<String>,
    pub thumbs: Vec<Option<String>>,
    /// 最终文件（复制 / 保存用）
    pub files: Vec<Option<FileInfo>>,
    /// 可播放的预览（视频 = 原 mp4，GIF = 下载的 mp4）
    pub previews: Vec<Option<String>>,
    /// 第一张媒体的 3×3 取色，行优先
    pub palette: Vec<[u8; 3]>,
}

#[derive(Serialize, Clone)]
struct Progress {
    post_id: String,
    index: usize,
    /// download / convert / done / skipped
    stage: &'static str,
    received: u64,
    total: Option<u64>,
}

#[derive(Serialize, Clone)]
struct LocalEvent {
    post_id: String,
    local: Local,
}

/// 每条帖子一把锁：后台预取和复制 / 保存排队，复制会等预取下完，不重复下载。
#[derive(Default)]
pub struct Locks(Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>);

fn lock_for(app: &AppHandle, id: &str) -> Arc<tokio::sync::Mutex<()>> {
    app.state::<Locks>().0.lock().unwrap().entry(id.to_string()).or_default().clone()
}

fn client() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(30))
            .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15")
            .build()
            .expect("无法创建 HTTP 客户端")
    })
}

/// 面向 FxTwitter / VxTwitter 公共 JSON API 的专用客户端：使用真实应用 UA，避免伪装浏览器 UA 触发 Cloudflare 质询拦截。
fn api_client() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(20))
            .user_agent("AnyDesktop/1.0")
            .build()
            .expect("无法创建 API 客户端")
    })
}

/// 从各种链接里取出帖子 ID：x.com / twitter.com / mobile / i/status / 带分享参数 / /photo/1 /video/1。
pub fn parse_id(input: &str) -> Option<String> {
    let s = input.trim();
    if !s.is_empty() && s.len() <= 25 && s.bytes().all(|b| b.is_ascii_digit()) {
        return Some(s.to_string());
    }
    let pos = s.find("/status/").or_else(|| s.find("/statuses/"))?;
    let rest = &s[pos + 1..];
    let rest = &rest[rest.find('/')? + 1..];
    let id: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
    (!id.is_empty()).then_some(id)
}

/// 接口要求 token 非空；按 react-tweet 的算法生成：((id / 1e15) * π) 的 36 进制，去掉 0 和小数点。
fn token(id: &str) -> String {
    let x = id.parse::<f64>().unwrap_or(1.0) / 1e15 * std::f64::consts::PI;
    const D: &[u8] = b"0123456789abcdefghijklmnopqrstuvwxyz";
    let mut int = x.trunc() as u64;
    let mut frac = x.fract();
    let mut s = Vec::new();
    loop {
        s.push(D[(int % 36) as usize]);
        int /= 36;
        if int == 0 {
            break;
        }
    }
    s.reverse();
    for _ in 0..10 {
        frac *= 36.0;
        s.push(D[frac.trunc() as usize]);
        frac = frac.fract();
    }
    let t: String = s.into_iter().map(char::from).filter(|c| *c != '0').collect();
    if t.is_empty() { "a".into() } else { t }
}

fn ext_of(url: &str) -> String {
    let path = url.split('?').next().unwrap_or(url);
    path.rsplit('.').next().filter(|e| e.len() <= 4 && !e.contains('/')).unwrap_or("jpg").to_lowercase()
}

/// 视频地址里的分辨率段，例如 /1280x720/。
fn dims_in_url(url: &str) -> Option<(u32, u32)> {
    let seg = url.split('?').next()?.split('/').find(|s| {
        let mut p = s.split('x');
        matches!((p.next(), p.next(), p.next()), (Some(a), Some(b), None) if !a.is_empty() && !b.is_empty() && a.bytes().chain(b.bytes()).all(|c| c.is_ascii_digit()))
    })?;
    let (a, b) = seg.split_once('x')?;
    Some((a.parse().ok()?, b.parse().ok()?))
}

fn parse_media(m: &Value) -> Option<MediaItem> {
    let kind = m["type"].as_str()?;
    let base = m["media_url_https"].as_str()?.to_string();
    let w = m["original_info"]["width"].as_u64().unwrap_or(0) as u32;
    let h = m["original_info"]["height"].as_u64().unwrap_or(0) as u32;
    let stem = base.rsplit_once('.').map(|(a, _)| a).unwrap_or(&base).to_string();
    let base_ext = ext_of(&base);
    let thumb = format!("{stem}?format={}&name=small", if base_ext == "png" { "png" } else { "jpg" });
    let alt = m["ext_alt_text"].as_str().map(String::from);
    match kind {
        "photo" => Some(MediaItem {
            kind: "photo".into(),
            width: w,
            height: h,
            exact: true,
            orig_w: w,
            orig_h: h,
            url: format!("{stem}?format={base_ext}&name=orig"),
            hls: None,
            thumb,
            ext: base_ext,
            bitrate: None,
            duration_ms: None,
            alt,
        }),
        "video" | "animated_gif" => {
            let variants = m["video_info"]["variants"].as_array()?;
            let best = variants
                .iter()
                .filter(|v| v["content_type"] == "video/mp4")
                .max_by_key(|v| v["bitrate"].as_u64().unwrap_or(0))?;
            let hls = variants
                .iter()
                .find(|v| v["content_type"] == "application/x-mpegURL")
                .and_then(|v| v["url"].as_str())
                .map(String::from);
            let url = best["url"].as_str()?.to_string();
            let dims = dims_in_url(&url);
            Some(MediaItem {
                kind: if kind == "video" { "video".into() } else { "gif".into() },
                width: dims.map(|d| d.0).unwrap_or(w),
                height: dims.map(|d| d.1).unwrap_or(h),
                exact: dims.is_some(),
                orig_w: w,
                orig_h: h,
                url,
                hls,
                thumb,
                ext: "mp4".into(),
                bitrate: best["bitrate"].as_u64().filter(|b| *b > 0),
                duration_ms: m["video_info"]["duration_millis"].as_u64(),
                alt,
            })
        }
        _ => None,
    }
}

/// 帖子正文：按 display_text_range 去掉回复开头的 @ 和结尾的媒体短链，t.co 链接换成真实地址。
fn clean_text(d: &Value) -> String {
    let text = d["text"].as_str().unwrap_or("");
    let chars: Vec<char> = text.chars().collect();
    let (a, b) = match d["display_text_range"].as_array() {
        Some(r) if r.len() == 2 => (r[0].as_u64().unwrap_or(0) as usize, r[1].as_u64().unwrap_or(chars.len() as u64) as usize),
        _ => (0, chars.len()),
    };
    let mut s: String = chars[a.min(chars.len())..b.min(chars.len())].iter().collect();
    if let Some(urls) = d["entities"]["urls"].as_array() {
        for u in urls {
            if let (Some(short), Some(disp)) = (u["url"].as_str(), u["expanded_url"].as_str()) {
                s = s.replace(short, disp);
            }
        }
    }
    s.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").trim().to_string()
}

fn parse_post(id: &str, d: &Value) -> Result<Post, String> {
    match d["__typename"].as_str() {
        Some("Tweet") => {}
        Some("TweetTombstone") => return Err("这条帖子不公开（私密账号、敏感内容或已删除），目前只支持公开帖子".into()),
        _ => return Err("没有找到这条帖子，可能已被删除".into()),
    }
    let mut media: Vec<MediaItem> = d["mediaDetails"].as_array().map(|a| a.iter().filter_map(parse_media).collect()).unwrap_or_default();
    if media.is_empty() {
        if let Some(a) = d["quoted_tweet"]["mediaDetails"].as_array() {
            media = a.iter().filter_map(parse_media).collect();
        }
    }
    if media.is_empty() {
        return Err("这条帖子里没有图片、GIF 或视频".into());
    }
    let u = &d["user"];
    let author = u["screen_name"].as_str().unwrap_or("x").to_string();
    Ok(Post {
        id: id.to_string(),
        url: format!("https://x.com/{author}/status/{id}"),
        name: u["name"].as_str().unwrap_or("").to_string(),
        avatar: u["profile_image_url_https"].as_str().unwrap_or("").replace("_normal.", "_bigger."),
        verified: u["is_blue_verified"].as_bool().unwrap_or(false) || u["verified"].as_bool().unwrap_or(false),
        author,
        text: clean_text(d),
        created_at: d["created_at"].as_str().unwrap_or("").to_string(),
        likes: d["favorite_count"].as_u64().unwrap_or(0),
        replies: d["conversation_count"].as_u64().unwrap_or(0),
        reply_to: d["in_reply_to_screen_name"].as_str().map(String::from),
        media,
    })
}


// 备用线路 1：向 FxTwitter 提交公开帖子 ID。
async fn fallback_fx(id: &str) -> Result<Post, String> {
    let response = api_client()
        .get(format!("https://api.fxtwitter.com/i/status/{id}"))
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(net_err)?;
    let code = response.status().as_u16();
    if !response.status().is_success() {
        return Err(if code == 404 {
            "404（未找到/受限）".into()
        } else {
            format!("HTTP {code}")
        });
    }
    let body: Value = serde_json::from_str(&response.text().await.map_err(net_err)?)
        .map_err(|_| "返回非 JSON 数据".to_string())?;
    parse_fx(id, &body["tweet"])
}

// 备用线路 2：向 VxTwitter 提交公开帖子 ID（必须使用应用 UA 而非浏览器 UA，否则会被 Cloudflare 拦截）。
async fn fallback_vx(id: &str) -> Result<Post, String> {
    let response = api_client()
        .get(format!("https://api.vxtwitter.com/i/status/{id}"))
        .header("Accept", "application/json")
        .send()
        .await
        .map_err(net_err)?;
    let code = response.status().as_u16();
    if !response.status().is_success() {
        return Err(if code == 404 {
            "404（未找到/受限）".into()
        } else {
            format!("HTTP {code}")
        });
    }
    let body: Value = serde_json::from_str(&response.text().await.map_err(net_err)?)
        .map_err(|_| "返回非 JSON 数据".to_string())?;
    parse_vx(id, &body)
}

async fn fallback_with_reason(id: &str, primary_reason: &str, likely_restricted: bool) -> Result<Post, String> {
    match fallback_fx(id).await {
        Ok(post) => Ok(post),
        Err(fx_err) => match fallback_vx(id).await {
            Ok(post) => Ok(post),
            Err(vx_err) => {
                let both_not_found = fx_err.contains("404") && vx_err.contains("404");
                let summary = if likely_restricted || both_not_found {
                    "该帖子可能为敏感/需登录可见内容、私密账号或已被删除"
                } else {
                    "三条解析接口均未返回有效数据（可能受接口限流、风控或代理网络波动影响）"
                };
                Err(format!(
                    "{summary}。\n详细原因：X 主接口 {primary_reason}；FxTwitter {fx_err}；VxTwitter {vx_err}"
                ))
            }
        },
    }
}

fn parse_fx(id: &str, t: &Value) -> Result<Post, String> {
    use serde_json::json;
    let user = &t["author"];
    if t["id"] != id || user["protected"] == true {
        return Err("没有取得对应的公开帖子".into());
    }
    let media = |post: &Value| {
        post["media"]["all"].as_array().into_iter().flatten().filter_map(|m| {
            let kind = m["type"].as_str()?;
            let image = if kind == "photo" { &m["url"] } else { &m["thumbnail_url"] };
            let base = image.as_str()?.split('?').next()?;
            if !base.starts_with("https://pbs.twimg.com/") || !matches!(ext_of(base).as_str(), "jpg" | "jpeg" | "png" | "webp") {
                return None;
            }
            let mut variants: Vec<_> = m["variants"].as_array().into_iter().flatten()
                .filter(|v| v["url"].as_str().is_some_and(|u| u.starts_with("https://video.twimg.com/")))
                .cloned().collect();
            if let Some(url) = m["url"].as_str().filter(|u| u.starts_with("https://video.twimg.com/") && u.split('?').next().unwrap_or("").ends_with(".mp4")) {
                variants.push(json!({"content_type":"video/mp4", "url":url}));
            }
            Some(json!({
                "type": if kind == "gif" { "animated_gif" } else { kind },
                "media_url_https":base, "ext_alt_text":m["altText"],
                "original_info":{"width":m["width"],"height":m["height"]},
                "video_info":{"variants":variants,"duration_millis":m["duration"].as_f64().map(|d| (d*1000.0).round() as u64)}
            }))
        }).collect::<Vec<_>>()
    };
    let avatar = user["avatar_url"].as_str().filter(|u| u.starts_with("https://pbs.twimg.com/"));
    let mut p = parse_post(id, &json!({
        "__typename":"Tweet", "mediaDetails":media(t), "quoted_tweet":{"mediaDetails":media(&t["quote"])},
        "user":{"name":user["name"],"screen_name":user["screen_name"],"profile_image_url_https":avatar,
                "verified":user["verification"]["verified"]},
        "created_at":t["created_at"],"favorite_count":t["likes"],"conversation_count":t["replies"],
        "in_reply_to_screen_name":t["replying_to"]
    }))?;
    p.text = t["text"].as_str().unwrap_or_default().to_owned();
    Ok(p)
}

fn parse_vx(id: &str, t: &Value) -> Result<Post, String> {
    use serde_json::json;
    if t["tweetID"].as_str() != Some(id) {
        return Err("没有取得对应的公开帖子".into());
    }
    let media = |post: &Value| {
        post["media_extended"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|m| {
                let raw_kind = m["type"].as_str()?;
                let kind = match raw_kind {
                    "image" | "photo" => "photo",
                    "gif" | "animated_gif" => "animated_gif",
                    "video" => "video",
                    _ => return None,
                };
                let image = if kind == "photo" { &m["url"] } else { &m["thumbnail_url"] };
                let base = image.as_str()?.split('?').next()?;
                if !base.starts_with("https://pbs.twimg.com/") || !matches!(ext_of(base).as_str(), "jpg" | "jpeg" | "png" | "webp") {
                    return None;
                }
                let mut variants = Vec::new();
                if kind != "photo" {
                    if let Some(url) = m["url"].as_str().filter(|u| u.starts_with("https://video.twimg.com/")) {
                        variants.push(json!({"content_type": "video/mp4", "url": url}));
                    }
                }
                Some(json!({
                    "type": kind,
                    "media_url_https": base,
                    "ext_alt_text": m["altText"],
                    "original_info": {
                        "width": m["size"]["width"],
                        "height": m["size"]["height"]
                    },
                    "video_info": {
                        "variants": variants,
                        "duration_millis": m["duration_millis"]
                    }
                }))
            })
            .collect::<Vec<_>>()
    };
    let avatar = t["user_profile_image_url"]
        .as_str()
        .filter(|u| u.starts_with("https://pbs.twimg.com/"));
    let mut p = parse_post(
        id,
        &json!({
            "__typename": "Tweet",
            "mediaDetails": media(t),
            "quoted_tweet": { "mediaDetails": media(&t["qrt"]) },
            "user": {
                "name": t["user_name"],
                "screen_name": t["user_screen_name"],
                "profile_image_url_https": avatar,
                "verified": false
            },
            "created_at": t["date"],
            "favorite_count": t["likes"],
            "conversation_count": t["replies"],
            "in_reply_to_screen_name": t["replyingTo"]
        }),
    )?;
    p.text = t["text"].as_str().unwrap_or_default().to_owned();
    Ok(p)
}

async fn fetch_post(link: &str) -> Result<Post, String> {
    let id = parse_id(link).ok_or("没有识别出帖子链接，请粘贴 x.com 或 twitter.com 的帖子地址")?;
    let url = format!("https://cdn.syndication.twimg.com/tweet-result?id={id}&token={}&lang=zh-cn", token(&id));
    let resp = match client().get(&url).send().await {
        Ok(r) => r,
        Err(e) => {
            let reason = net_err(e);
            return fallback_with_reason(&id, &reason, false).await;
        }
    };
    let code = resp.status().as_u16();
    if code == 403 {
        return fallback_with_reason(&id, "HTTP 403（拒绝公开嵌入，可能为敏感/需登录帖或接口限流）", false).await;
    }
    if code == 404 {
        return fallback_with_reason(&id, "HTTP 404（未找到）", true).await;
    }
    if code == 429 || resp.status().is_server_error() {
        return fallback_with_reason(&id, &format!("HTTP {code}（接口繁忙/限流）"), false).await;
    }
    if !resp.status().is_success() {
        return fallback_with_reason(&id, &format!("HTTP {code}"), false).await;
    }
    let text = resp.text().await.map_err(net_err)?;
    let d: Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(_) => return fallback_with_reason(&id, "返回非 JSON 数据", false).await,
    };
    if d.as_object().map(|o| o.is_empty()).unwrap_or(true) {
        return fallback_with_reason(&id, "返回空对象（常为敏感/年龄限制或私密帖）", true).await;
    }
    if d["__typename"].as_str() == Some("TweetTombstone") {
        return fallback_with_reason(&id, "返回 TweetTombstone（敏感内容、私密账号或已删除）", true).await;
    }
    parse_post(&id, &d)
}


fn net_err(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "网络超时".into()
    } else if e.is_connect() {
        "无法连接 X，请检查网络或代理".into()
    } else {
        e.to_string()
    }
}


// ---------- 本地缓存布局 ----------

fn cache_root(app: &AppHandle) -> PathBuf {
    app.state::<Paths>().cache.join("x-collector")
}

fn post_dir(app: &AppHandle, id: &str) -> PathBuf {
    cache_root(app).join(id)
}

fn sanitize(s: &str) -> String {
    s.chars().map(|c| if c.is_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect()
}

/// 最终文件名（复制 / 保存时用户看到的名字）
fn file_name(post: &Post, i: usize, m: &MediaItem) -> String {
    let ext = if m.kind == "gif" { "gif" } else { m.ext.as_str() };
    format!("{}_{}_{}.{}", sanitize(&post.author), post.id, i + 1, ext)
}

fn final_path(dir: &Path, post: &Post, i: usize, m: &MediaItem) -> PathBuf {
    dir.join(file_name(post, i, m))
}

/// 可播放的预览文件：视频就是原文件，GIF 是下载的 mp4
fn preview_path(dir: &Path, post: &Post, i: usize, m: &MediaItem) -> Option<PathBuf> {
    match m.kind.as_str() {
        "video" => Some(final_path(dir, post, i, m)),
        "gif" => Some(dir.join(format!("{}_{}_{}.mp4", sanitize(&post.author), post.id, i + 1))),
        _ => None,
    }
}

fn thumb_path(dir: &Path, i: usize) -> PathBuf {
    dir.join(format!("thumb-{i}.jpg"))
}

fn exists(p: &Path) -> Option<String> {
    p.is_file().then(|| p.to_string_lossy().into_owned())
}

fn local_state(app: &AppHandle, post: &Post) -> Local {
    let dir = post_dir(app, &post.id);
    let palette = fs::read_to_string(dir.join("palette.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    Local {
        avatar: exists(&dir.join("avatar.jpg")),
        thumbs: (0..post.media.len()).map(|i| exists(&thumb_path(&dir, i))).collect(),
        files: post
            .media
            .iter()
            .enumerate()
            .map(|(i, m)| {
                let p = final_path(&dir, post, i, m);
                fs::metadata(&p).ok().filter(|x| x.is_file()).map(|x| FileInfo { path: p.to_string_lossy().into_owned(), bytes: x.len() })
            })
            .collect(),
        previews: post.media.iter().enumerate().map(|(i, m)| preview_path(&dir, post, i, m).and_then(|p| exists(&p))).collect(),
        palette,
    }
}

fn emit_local(app: &AppHandle, post: &Post) {
    let _ = app.emit("collector-local", LocalEvent { post_id: post.id.clone(), local: local_state(app, post) });
}

fn emit(app: &AppHandle, post_id: &str, index: usize, stage: &'static str, received: u64, total: Option<u64>) {
    let _ = app.emit("collector-progress", Progress { post_id: post_id.to_string(), index, stage, received, total });
}

// ---------- 解析 ----------

/// 解析链接：同一帖子已在最近 10 条里就直接读本地；否则联网解析并建文件夹。
/// 返回后在后台静默预取头像、缩略图和原文件。
#[tauri::command]
pub async fn collector_resolve(app: AppHandle, link: String) -> Result<(Post, Local), String> {
    let id = parse_id(&link).ok_or("没有识别出帖子链接，请粘贴 x.com 或 twitter.com 的帖子地址")?;
    let dir = post_dir(&app, &id);
    let cached = fs::read_to_string(dir.join("post.json")).ok().and_then(|s| serde_json::from_str::<Post>(&s).ok());
    let post = match cached {
        Some(p) => p,
        None => {
            let p = fetch_post(&link).await?;
            fs::create_dir_all(&dir).map_err(|e| format!("无法创建缓存目录：{e}"))?;
            fs::write(dir.join("post.json"), serde_json::to_vec(&p).unwrap_or_default()).map_err(|e| e.to_string())?;
            p
        }
    };
    if let Err(e) = record(&app, &post) {
        eprintln!("最近列表写入失败：{e}");
    }
    let local = local_state(&app, &post);
    let (a, p) = (app.clone(), post.clone());
    tauri::async_runtime::spawn(async move { prefetch(a, p).await });
    Ok((post, local))
}

/// 后台预取：先头像和缩略图（显示用），再原文件（复制 / 保存用）。持有该帖子的锁直到完成。
async fn prefetch(app: AppHandle, post: Post) {
    let lock = lock_for(&app, &post.id);
    let _guard = lock.lock().await;
    let dir = post_dir(&app, &post.id);
    if !dir.is_dir() {
        return;
    }

    // 头像 + 缩略图（小文件，并行）
    let mut jobs = Vec::new();
    let avatar = dir.join("avatar.jpg");
    if !avatar.is_file() && !post.avatar.is_empty() {
        jobs.push((post.avatar.clone(), avatar));
    }
    for (i, m) in post.media.iter().enumerate() {
        let t = thumb_path(&dir, i);
        if !t.is_file() {
            jobs.push((m.thumb.clone(), t));
        }
    }
    if !jobs.is_empty() {
        let handles: Vec<_> = jobs
            .into_iter()
            .map(|(url, dest)| tauri::async_runtime::spawn(async move { fetch_small(&url, &dest).await }))
            .collect();
        for h in handles {
            let _ = h.await;
        }
    }
    if !dir.join("palette.json").is_file() {
        let t = thumb_path(&dir, 0);
        if let Ok(Some(colors)) = tauri::async_runtime::spawn_blocking(move || super::media_compat::palette(&t)).await {
            let _ = fs::write(dir.join("palette.json"), serde_json::to_vec(&colors).unwrap_or_default());
        }
    }
    emit_local(&app, &post);

    // 原文件
    let _ = ensure(&app, &post, &[], true).await;
    emit_local(&app, &post);
    enforce_cache_cap(&app, &post.id);
}

async fn fetch_small(url: &str, dest: &Path) -> Result<(), String> {
    let resp = client().get(url).send().await.map_err(net_err)?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    let bytes = resp.bytes().await.map_err(net_err)?;
    let part = dest.with_extension("part");
    fs::write(&part, &bytes).map_err(|e| e.to_string())?;
    fs::rename(&part, dest).map_err(|e| e.to_string())
}

/// 帖子在本地已有的东西（界面切回来时刷新用）。
#[tauri::command]
pub fn collector_local(app: AppHandle, post: Post) -> Local {
    local_state(&app, &post)
}

// ---------- 下载原文件 ----------

pub(crate) fn ffmpeg() -> Option<&'static str> {
    ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].into_iter().find(|p| Path::new(p).exists())
}

async fn download(app: &AppHandle, post_id: &str, index: usize, url: &str, dest: &Path) -> Result<u64, String> {
    let mut resp = client().get(url).send().await.map_err(net_err)?;
    if !resp.status().is_success() {
        return Err(format!("下载失败：HTTP {}", resp.status().as_u16()));
    }
    let total = resp.content_length();
    let part = dest.with_extension("part");
    let mut f = fs::File::create(&part).map_err(|e| format!("无法写入缓存：{e}"))?;
    let mut received = 0u64;
    let mut last_emit = 0u64;
    emit(app, post_id, index, "download", 0, total);
    let result: Result<(), String> = async {
        while let Some(chunk) = resp.chunk().await.map_err(net_err)? {
            f.write_all(&chunk).map_err(|e| e.to_string())?;
            received += chunk.len() as u64;
            if received - last_emit > 64 * 1024 {
                last_emit = received;
                emit(app, post_id, index, "download", received, total);
            }
        }
        Ok(())
    }
    .await;
    drop(f);
    if let Err(e) = result {
        let _ = fs::remove_file(&part);
        return Err(e);
    }
    fs::rename(&part, dest).map_err(|e| e.to_string())?;
    Ok(received)
}

async fn download_hls(hls: &str, dest: &Path, ff: &str) -> Result<u64, String> {
    let part = dest.with_extension("part.mp4");
    let out = tokio::process::Command::new(ff)
        .args(["-y", "-loglevel", "error", "-i", hls, "-c", "copy", "-movflags", "+faststart"])
        .arg(&part)
        .output()
        .await
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        let _ = fs::remove_file(&part);
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    fs::rename(&part, dest).map_err(|e| e.to_string())?;
    Ok(fs::metadata(dest).map(|m| m.len()).unwrap_or(0))
}

/// 把一个媒体的最终文件落到缓存里（已有就直接报完成）。auto = 后台预取，太大的视频跳过。
async fn materialize(app: &AppHandle, post: &Post, i: usize, auto: bool) -> Result<(), String> {
    let m = &post.media[i];
    let dir = post_dir(app, &post.id);
    let dest = final_path(&dir, post, i, m);
    if let Ok(meta) = fs::metadata(&dest) {
        emit(app, &post.id, i, "done", meta.len(), Some(meta.len()));
        return Ok(());
    }
    if auto && m.kind == "video" {
        let est = m.bitrate.unwrap_or(0) * m.duration_ms.unwrap_or(0) / 8000;
        if est > AUTO_MAX_BYTES {
            emit(app, &post.id, i, "skipped", 0, Some(est));
            return Ok(());
        }
    }
    match m.kind.as_str() {
        "gif" => {
            let src = preview_path(&dir, post, i, m).unwrap();
            if !src.is_file() {
                download(app, &post.id, i, &m.url, &src).await?;
            }
            emit(app, &post.id, i, "convert", 0, None);
            let (s, d) = (src.clone(), dest.clone());
            #[cfg(target_os = "macos")]
            tauri::async_runtime::spawn_blocking(move || super::collector_mac::mp4_to_gif(&s, &d)).await.map_err(|e| e.to_string())??;
        }
        "video" if (m.width as u64) * (m.height as u64) < (m.orig_w as u64) * (m.orig_h as u64) => {
            let ok = match (&m.hls, ffmpeg()) {
                (Some(hls), Some(ff)) => download_hls(hls, &dest, ff).await.is_ok(),
                _ => false,
            };
            if !ok {
                download(app, &post.id, i, &m.url, &dest).await?;
            }
        }
        _ => {
            download(app, &post.id, i, &m.url, &dest).await?;
        }
    }
    let bytes = fs::metadata(&dest).map(|x| x.len()).unwrap_or(0);
    emit(app, &post.id, i, "done", bytes, Some(bytes));
    Ok(())
}

/// 并行把指定媒体（空 = 全部）落到缓存。
async fn ensure(app: &AppHandle, post: &Post, indices: &[usize], auto: bool) -> Result<(), String> {
    let dir = post_dir(app, &post.id);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    if !dir.join("post.json").is_file() {
        let _ = fs::write(dir.join("post.json"), serde_json::to_vec(post).unwrap_or_default());
    }
    let targets: Vec<usize> = if indices.is_empty() { (0..post.media.len()).collect() } else { indices.to_vec() };
    let handles: Vec<_> = targets
        .into_iter()
        .filter(|i| *i < post.media.len())
        .map(|i| {
            let (a, p) = (app.clone(), post.clone());
            tauri::async_runtime::spawn(async move { materialize(&a, &p, i, auto).await })
        })
        .collect();
    let mut first_err = None;
    for h in handles {
        if let Ok(Err(e)) = h.await {
            first_err.get_or_insert(e);
        }
    }
    first_err.map_or(Ok(()), Err)
}

/// 等后台预取结束，再补齐没下的，返回最终文件路径。
async fn ready_files(app: &AppHandle, post: &Post, indices: &[usize]) -> Result<Vec<PathBuf>, String> {
    let lock = lock_for(app, &post.id);
    let _guard = lock.lock().await;
    ensure(app, post, indices, false).await?;
    emit_local(app, post);
    let dir = post_dir(app, &post.id);
    let targets: Vec<usize> = if indices.is_empty() { (0..post.media.len()).collect() } else { indices.to_vec() };
    Ok(targets.into_iter().filter(|i| *i < post.media.len()).map(|i| final_path(&dir, post, i, &post.media[i])).collect())
}

fn downloads_dir(app: &AppHandle) -> PathBuf {
    app.path().download_dir().unwrap_or_else(|_| PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Downloads"))
}

/// 保存到「下载」：从缓存复制过去（原样字节，不重新压缩）。indices 为空 = 全部。
#[tauri::command]
pub async fn collector_save(app: AppHandle, post: Post, indices: Vec<usize>) -> Result<Vec<SavedFile>, String> {
    let files = ready_files(&app, &post, &indices).await?;
    let out = downloads_dir(&app);
    let mut saved = Vec::new();
    for src in files {
        let dest = out.join(src.file_name().unwrap_or_default());
        let (bytes, existed) = match fs::metadata(&dest) {
            Ok(meta) => (meta.len(), true),
            Err(_) => (fs::copy(&src, &dest).map_err(|e| format!("无法写入下载文件夹：{e}"))?, false),
        };
        saved.push(SavedFile { path: dest.to_string_lossy().into_owned(), bytes, existed });
    }
    Ok(saved)
}

/// 复制到剪贴板：直接引用缓存里的文件（单张图片同时放图片数据）。
#[tauri::command]
pub async fn collector_copy(app: AppHandle, post: Post, indices: Vec<usize>) -> Result<usize, String> {
    let paths = ready_files(&app, &post, &indices).await?;
    let n = paths.len();
    super::media_compat::copy_files(&app, paths)?;
    Ok(n)
}

#[tauri::command]
pub fn collector_reveal(path: String) -> Result<(), String> {
    super::storage::reveal_path(Path::new(&path))
}

// ---------- 最近列表（= 缓存里的帖子） ----------

/// 第一次采集这条帖子时写入最近列表；已经在列表里就什么都不改（时间和顺序保持不变）。
fn record(app: &AppHandle, post: &Post) -> rusqlite::Result<()> {
    let entry = HistoryEntry { ts: now_ms(), id: post.id.clone(), url: post.url.clone(), author: post.author.clone() };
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
    remove_orphans(app, &kept);
    Ok(())
}

/// 只留最近 10 行，返回留下的帖子 ID（新到旧）。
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

/// 删掉不在最近列表里的帖子文件夹。
fn remove_orphans(app: &AppHandle, kept: &[String]) {
    let Ok(rd) = fs::read_dir(cache_root(app)) else { return };
    for e in rd.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !kept.contains(&name) {
            let _ = fs::remove_dir_all(e.path());
        }
    }
}

/// 缓存总量超过上限时，从最旧的帖子删起（当前帖子保留）。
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
        let _ = conn.execute(
            "DELETE FROM script_runs WHERE module_id = ?1 AND json_extract(output, '$.id') = ?2",
            params![MODULE_ID, id],
        );
    }
}

/// 从最近列表里删掉一条（四个平台共用）：记录和它的缓存一起删；已经存到「下载」的文件不动。
#[tauri::command]
pub fn collector_forget(app: AppHandle, platform: String, id: String) -> Result<(), String> {
    // 各平台的 MODULE_ID 和缓存目录同名
    let module = match platform.as_str() {
        "x" => "x-collector",
        "bili" => "bili-collector",
        "douyin" => "douyin-collector",
        "youtube" => "youtube-collector",
        _ => return Err("不认识的平台".into()),
    };
    let n = {
        let db = app.state::<Db>();
        let conn = db.0.lock().unwrap();
        forget_row(&conn, module, &id).map_err(|e| format!("删除失败：{e}"))?
    };
    // 编号会拼进路径：只认列表里真有的、由字母数字和 - _ 组成的
    if n > 0 && !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
        let dir = app.state::<Paths>().cache.join(module).join(&id);
        if dir.is_dir() {
            fs::remove_dir_all(&dir).map_err(|e| format!("缓存没有删干净：{e}"))?;
        }
    }
    Ok(())
}

fn forget_row(conn: &rusqlite::Connection, module: &str, id: &str) -> rusqlite::Result<usize> {
    conn.execute("DELETE FROM script_runs WHERE module_id = ?1 AND json_extract(output, '$.id') = ?2", params![module, id])
}

#[tauri::command]
pub fn collector_history(app: AppHandle) -> Result<Vec<HistoryEntry>, String> {
    // 0.8.4 留下的保存目录配置、0.8.5 的复制临时目录都已不用
    let _ = fs::remove_file(app.state::<Paths>().config.join("x-collector.json"));
    let _ = fs::remove_dir_all(app.state::<Paths>().tmp.join("x-collector"));
    let db = app.state::<Db>();
    let conn = db.0.lock().unwrap();
    let _ = conn.execute(
        "DELETE FROM script_runs WHERE module_id = ?1 AND json_extract(output, '$.id') IS NULL",
        [MODULE_ID],
    );
    let mut s = conn
        .prepare("SELECT output FROM script_runs WHERE module_id = ?1 ORDER BY started_ts DESC, id DESC LIMIT ?2")
        .map_err(|e| e.to_string())?;
    let rows = s
        .query_map(params![MODULE_ID, HISTORY_LIMIT as i64], |r| r.get::<_, String>(0))
        .map_err(|e| e.to_string())?;
    Ok(rows.flatten().filter_map(|s| serde_json::from_str(&s).ok()).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_links() {
        for (link, id) in [
            ("https://x.com/leelee474769274/status/2121771796953452709/video/1", "2121771796953452709"),
            ("https://x.com/i/status/2121642271376585114", "2121642271376585114"),
            ("https://x.com/NinnjinnagoP/status/2121838807096135700/photo/1", "2121838807096135700"),
            ("https://x.com/NinnjinnagoP/status/2121838807096135700?a=xu_X3ISljkGTiTX7b8E&s=20", "2121838807096135700"),
            ("https://twitter.com/a/statuses/123", "123"),
            ("  2121838807096135700 ", "2121838807096135700"),
        ] {
            assert_eq!(parse_id(link).as_deref(), Some(id), "{link}");
        }
        assert_eq!(parse_id("https://x.com/home"), None);
        assert!(!token("2121838807096135700").is_empty());
    }

    #[test]
    fn history_keeps_ten() {
        let c = rusqlite::Connection::open_in_memory().unwrap();
        super::super::storage::init_schema(&c).unwrap();
        let now = now_ms();
        for i in 0..15 {
            c.execute(
                "INSERT INTO script_runs(module_id, started_ts, duration_ms, exit_code, output) VALUES (?1, ?2, 0, 0, ?3)",
                params![MODULE_ID, now - i * 1000, format!("{{\"id\":\"p{i}\"}}")],
            )
            .unwrap();
        }
        let kept = prune_rows(&c).unwrap();
        assert_eq!(kept.len(), HISTORY_LIMIT);
        assert_eq!(kept[0], "p0");
        assert_eq!(kept[9], "p9");
        // 右键删除：只删这个平台的这一条
        assert_eq!(forget_row(&c, "bili-collector", "p3").unwrap(), 0);
        assert_eq!(forget_row(&c, MODULE_ID, "p3").unwrap(), 1);
        let left = prune_rows(&c).unwrap();
        assert!(left.len() == 9 && !left.contains(&"p3".to_string()));
    }

    #[test]
    fn parse_vx_photo() {
        let raw = serde_json::json!({
            "tweetID": "2137526067254681911",
            "user_name": "gaku @🐺",
            "user_screen_name": "gaku69229487",
            "user_profile_image_url": "https://pbs.twimg.com/profile_images/1721603476692807680/Lj0jJ94k_normal.jpg",
            "text": "🩸▽▽\n#鳴潮 #WutheringWaves #アンナ",
            "date": "Mon Dec 28 12:28:22 +0000 2026",
            "likes": 1516,
            "replies": 2,
            "replyingTo": null,
            "media_extended": [{
                "altText": null,
                "size": { "height": 3515, "width": 2332 },
                "thumbnail_url": "https://pbs.twimg.com/media/HaoETQ2bsAAxS1a.jpg",
                "type": "image",
                "url": "https://pbs.twimg.com/media/HaoETQ2bsAAxS1a.jpg"
            }],
            "qrt": null
        });
        let post = parse_vx("2137526067254681911", &raw).unwrap();
        assert_eq!(post.author, "gaku69229487");
        assert_eq!(post.media.len(), 1);
        assert_eq!(post.media[0].kind, "photo");
        assert_eq!(post.media[0].width, 2332);
        assert_eq!(post.media[0].height, 3515);
        assert!(post.media[0].url.contains("name=orig"));
    }

    /// 联网测试：cargo test --lib collector::tests::live -- --ignored --nocapture
    #[test]
    #[ignore]
    fn live() {
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        for link in [
            "https://x.com/leelee474769274/status/2121771796953452709/video/1",
            "https://x.com/i/status/2121724555945492951",
            "https://x.com/NinnjinnagoP/status/2121838807096135700?a=xu_X3ISljkGTiTX7b8E&s=20",
        ] {
            let p = rt.block_on(fetch_post(link)).unwrap();
            for item in &p.media {
                let r = rt.block_on(async { client().get(&item.url).header("Range", "bytes=0-1023").send().await }).unwrap();
                assert!(r.status().is_success(), "{}", r.status());
                println!("{} {:?}", item.kind, r.headers().get("content-type"));
            }
            println!("{} {} reply={:?} likes={} media={}", p.name, p.author, p.reply_to, p.likes, p.media.len());
        }
    }
}
