//! YouTube 采集：粘贴视频链接 → 用 yt-dlp（见 ytdlp.rs）解析成一张视频卡片（频道、标题、数据、标签、画质档位）→
//! 后台静默下载视频流和音频流，合成一个 MP4 → 保存到「下载」或复制到剪贴板。
//! 默认取 1080p（没有就取低一档）；更高的画质列在档位里，用户点了才下载。
//!
//! - 链接：watch?v=、youtu.be 短链、Shorts、直播回放、嵌入链接；带播放列表 / 合辑参数时只取这一条视频。
//! - 选流：同一画质里优先 AVC（兼容最好），其次 AV1（要用 Homebrew 的 ffmpeg 合成，没装就只取 AVC）；不取 VP9（系统播放器打不开）。
//!   音频取原声 AAC。只存原片，不带字幕。
//! - 缓存规则和其他平台一致：最近 10 条、总量 1GB、超过 200MB 的视频不自动预取。

use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::AsyncBufReadExt;

use super::storage::{dir_size, Db, Paths};
use super::ytdlp;

const MODULE_ID: &str = "youtube-collector";
const HISTORY_LIMIT: usize = 10;
const CACHE_MAX_BYTES: u64 = 1024 * 1024 * 1024;
const AUTO_MAX_BYTES: u64 = 200 * 1024 * 1024;
/// 默认画质；更高的等用户点
const DEFAULT_TIER: u32 = 1080;
/// 解析结果里的流地址大约 6 小时过期；5 小时内下载直接用它，省一次解析
const INFO_FRESH_MS: i64 = 5 * 3600 * 1000;
const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Stat {
    pub view: u64,
    pub like: Option<u64>,
    pub comment: Option<u64>,
}

/// 画质档位（按高度）：拿不到的档位在 lock 里写原因（只有 VP9 / 没装 ffmpeg）
#[derive(Serialize, Deserialize, Clone)]
pub struct Tier {
    pub id: u32,
    pub label: String,
    pub available: bool,
    pub lock: Option<String>,
    pub codec: Option<String>,
    /// 这一档要下载的流（能下载的档位都有；0.27.5 及以前的缓存里没有）
    #[serde(default)]
    pub stream: Option<Stream>,
}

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
    pub est_bytes: u64,
    /// yt-dlp 的格式编号（下载时用）
    pub video_format: String,
    pub audio_format: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Video {
    /// 11 位视频 ID（也是缓存键）
    pub id: String,
    pub url: String,
    pub title: String,
    pub channel: String,
    /// @handle（可能没有）
    pub handle: Option<String>,
    pub channel_url: String,
    pub subscribers: Option<u64>,
    pub verified: bool,
    /// 发布时间（秒）
    pub pubdate: i64,
    pub duration: u32,
    pub width: u32,
    pub height: u32,
    pub cover: String,
    pub stat: Stat,
    pub tags: Vec<String>,
    pub shorts: bool,
    pub was_live: bool,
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

/// 每条视频的每个画质一把锁：点 4K 时不用等后台的 1080p 下完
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

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

// ---------- 链接 ----------

fn valid_id(s: &str) -> Option<String> {
    let id: String = s.chars().take(11).collect();
    (id.len() == 11 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')).then_some(id)
}

/// 从链接或分享文案里取出 11 位视频 ID
pub fn parse_id(input: &str) -> Option<String> {
    let s = input.trim();
    if let Some(i) = s.find("youtu.be/") {
        return valid_id(&s[i + 9..]);
    }
    let i = s.find("youtube.com/")?;
    let rest = &s[i + 12..];
    for p in ["shorts/", "live/", "embed/", "v/"] {
        if let Some(r) = rest.strip_prefix(p) {
            return valid_id(r);
        }
    }
    let q = rest.find('?').map(|k| &rest[k + 1..])?;
    q.split('&').find_map(|kv| kv.strip_prefix("v=")).and_then(valid_id)
}

// ---------- 解析 ----------

fn codec_name(v: &str) -> &'static str {
    if v.starts_with("avc1") {
        "AVC"
    } else if v.starts_with("av01") {
        "AV1"
    } else if v.starts_with("vp09") || v.starts_with("vp9") {
        "VP9"
    } else {
        "其他"
    }
}
fn codec_rank(v: &str) -> u8 {
    match codec_name(v) {
        "AVC" => 3,
        "AV1" => 2,
        "VP9" => 1,
        _ => 0,
    }
}
fn tier_label(h: u32) -> String {
    match h {
        4320.. => "8K".into(),
        2160.. => "4K".into(),
        h => format!("{h}p"),
    }
}

/// 画质档位按 YouTube 自己的叫法（format_note 开头的数字）：竖屏 1080×1920 是 1080p，宽银幕 3840×1600 是 2160p。没有就取短边
fn tier_of(f: &Value) -> u32 {
    let note = f["format_note"].as_str().unwrap_or("");
    let digits: String = note.chars().take_while(|c| c.is_ascii_digit()).collect();
    if note[digits.len()..].starts_with('p') {
        if let Ok(n) = digits.parse() {
            return n;
        }
    }
    let h = f["height"].as_u64().unwrap_or(0);
    f["width"].as_u64().filter(|&w| w > 0).map_or(h, |w| w.min(h)) as u32
}

fn num(v: &Value) -> f64 {
    v.as_f64().unwrap_or(0.0)
}

/// 选流：默认取不超过 1080p 的最高一档 → 同分辨率 AVC 优先于 AV1 → 帧率 → 码率。音频取原声 AAC 里码率最高的。
fn pick(info: &Value, can_ffmpeg: bool) -> Result<(Stream, Vec<Tier>), String> {
    let formats = info["formats"].as_array().ok_or("解析结果里没有视频流")?;
    let duration = num(&info["duration"]);
    let https = |f: &&Value| f["protocol"].as_str().is_some_and(|p| p == "https");
    let vids: Vec<&Value> = formats
        .iter()
        .filter(https)
        .filter(|f| f["vcodec"].as_str().is_some_and(|v| v != "none") && f["acodec"].as_str() == Some("none") && f["height"].as_u64().is_some())
        .collect();
    // VP9 封进 MP4 后系统播放器（QuickTime、应用内预览）打不开，不选
    let usable = |f: &&&Value| match codec_name(f["vcodec"].as_str().unwrap_or("")) {
        "AVC" => true,
        "AV1" => can_ffmpeg,
        _ => false,
    };
    let size = |f: &Value| f["filesize"].as_u64().or(f["filesize_approx"].as_u64()).unwrap_or((num(&f["tbr"]) * 125.0 * duration) as u64);

    // 每个画质一档，显示这一档会用的编码
    let mut levels: Vec<u32> = vids.iter().map(|f| tier_of(f)).collect();
    levels.sort_unstable_by(|a, b| b.cmp(a));
    levels.dedup();
    let best_at = |q: u32, only_usable: bool| {
        vids.iter()
            .filter(|f| tier_of(f) == q)
            .filter(|f| !only_usable || usable(f))
            .max_by(|a, b| {
                let k = |f: &Value| (f["height"].as_u64(), codec_rank(f["vcodec"].as_str().unwrap_or("")), num(&f["fps"]) as u32, num(&f["tbr"]) as u64);
                k(a).cmp(&k(b))
            })
            .copied()
    };
    let audio = formats
        .iter()
        .filter(https)
        .filter(|f| f["vcodec"].as_str() == Some("none") && f["acodec"].as_str().is_some_and(|a| a.starts_with("mp4a")))
        .filter(|f| !f["format_id"].as_str().unwrap_or("").contains("drc"))
        .max_by(|a, b| {
            let k = |f: &Value| (f["language_preference"].as_i64().unwrap_or(-1), num(&f["abr"]) as u64);
            k(a).cmp(&k(b))
        });

    let stream_of = |v: &Value, a: Option<&Value>| {
        let fps = num(&v["fps"]);
        Stream {
            quality: tier_of(v),
            label: tier_label(tier_of(v)),
            width: v["width"].as_u64().unwrap_or(0) as u32,
            height: v["height"].as_u64().unwrap_or(0) as u32,
            codec: codec_name(v["vcodec"].as_str().unwrap_or("")).to_string(),
            vkbps: num(&v["vbr"]).max(num(&v["tbr"])) as u32,
            fps: if fps > 0.0 { format!("{}", fps.round() as u32) } else { String::new() },
            akbps: a.map(|a| num(&a["abr"]).max(num(&a["tbr"])).round() as u32).unwrap_or(num(&v["abr"]) as u32),
            est_bytes: size(v) + a.map(size).unwrap_or(0),
            video_format: v["format_id"].as_str().unwrap_or_default().to_string(),
            audio_format: a.and_then(|a| a["format_id"].as_str()).map(String::from),
        }
    };
    let tiers: Vec<Tier> = levels
        .iter()
        .map(|&q| {
            let f = best_at(q, true);
            let any = f.or(best_at(q, false)).map(|f| codec_name(f["vcodec"].as_str().unwrap_or("")));
            Tier {
                id: q,
                label: tier_label(q),
                available: f.is_some(),
                lock: f.is_none().then(|| if any == Some("AV1") { "需要 ffmpeg" } else { "系统不能播放" }.to_string()),
                codec: any.map(String::from),
                stream: f.zip(audio).map(|(f, a)| stream_of(f, Some(a))),
            }
        })
        .collect();

    // levels 从高到低：先找不超过 1080p 的最高一档，都比 1080p 高就取最低的
    let ready = || tiers.iter().filter_map(|t| t.stream.as_ref());
    let stream = match ready().find(|s| s.quality <= DEFAULT_TIER).or(ready().last()) {
        Some(s) => s.clone(),
        None => {
            // 没有分开的流：退回带音频的单个 MP4（一般是 360p 的 18 号格式）
            let f = formats
                .iter()
                .filter(https)
                .filter(|f| f["ext"].as_str() == Some("mp4") && f["vcodec"].as_str().is_some_and(|v| v != "none") && f["acodec"].as_str().is_some_and(|a| a != "none"))
                .max_by_key(|f| f["height"].as_u64().unwrap_or(0))
                .ok_or("没有找到可下载的视频流")?;
            stream_of(f, None)
        }
    };
    Ok((stream, tiers))
}

/// 20261207 → 当天 0 点（UTC）的秒数
fn date_secs(d: &str) -> i64 {
    let (y, m, day) = (d.get(0..4).and_then(|s| s.parse::<i64>().ok()), d.get(4..6).and_then(|s| s.parse::<i64>().ok()), d.get(6..8).and_then(|s| s.parse::<i64>().ok()));
    let (Some(y), Some(m), Some(day)) = (y, m, day) else { return 0 };
    let y2 = if m <= 2 { y - 1 } else { y };
    let era = y2.div_euclid(400);
    let yoe = y2 - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    (era * 146097 + doe - 719468) * 86400
}

fn to_video(info: &Value, id: &str) -> Result<Video, String> {
    let (stream, tiers) = pick(info, super::collector::ffmpeg().is_some())?;
    let s = |k: &str| info[k].as_str().unwrap_or_default().to_string();
    let page_url = s("webpage_url");
    let mut tags: Vec<String> = info["tags"].as_array().map(|a| a.iter().filter_map(|t| t.as_str().map(String::from)).collect()).unwrap_or_default();
    tags.dedup();
    tags.truncate(12);
    Ok(Video {
        id: id.to_string(),
        url: format!("https://www.youtube.com/watch?v={id}"),
        title: s("title"),
        channel: info["channel"].as_str().or(info["uploader"].as_str()).unwrap_or_default().to_string(),
        handle: info["uploader_id"].as_str().filter(|h| h.starts_with('@')).map(String::from),
        channel_url: info["channel_url"].as_str().or(info["uploader_url"].as_str()).unwrap_or_default().to_string(),
        subscribers: info["channel_follower_count"].as_u64(),
        verified: info["channel_is_verified"].as_bool().unwrap_or(false),
        pubdate: info["timestamp"].as_i64().unwrap_or_else(|| date_secs(info["upload_date"].as_str().unwrap_or(""))),
        duration: num(&info["duration"]) as u32,
        width: stream.width,
        height: stream.height,
        cover: format!("https://i.ytimg.com/vi/{id}/maxresdefault.jpg"),
        stat: Stat { view: info["view_count"].as_u64().unwrap_or(0), like: info["like_count"].as_u64(), comment: info["comment_count"].as_u64() },
        tags,
        shorts: page_url.contains("/shorts/") || info["media_type"].as_str() == Some("short"),
        was_live: info["was_live"].as_bool().unwrap_or(false),
        stream,
        tiers,
    })
}

/// yt-dlp -J：先不带登录；需要登录且已导入时带上；其他失败先自更新再试一次。返回（解析结果, 是否用了登录）
async fn extract(app: &AppHandle, url: &str) -> Result<(Value, String, bool), String> {
    ytdlp::ensure(app).await?;
    let paths = app.state::<Paths>().inner().clone();
    let has_ck = ytdlp::cookie_file(&paths).is_file();
    let args = ["-J", "--no-playlist", url];
    let mut out = ytdlp::run(&paths, &args, false).await?;
    let mut used_ck = false;
    if !out.ok && has_ck && ytdlp::needs_login(&out.stderr) {
        out = ytdlp::run(&paths, &args, true).await?;
        used_ck = true;
    }
    if !out.ok && !ytdlp::needs_login(&out.stderr) && !out.stderr.contains("unavailable") && ytdlp::update(&paths).await {
        out = ytdlp::run(&paths, &args, used_ck).await?;
    }
    if !out.ok {
        return Err(ytdlp::friendly(&out.stderr, has_ck));
    }
    let v: Value = serde_json::from_str(&out.stdout).map_err(|_| "YouTube 解析结果读不懂".to_string())?;
    ytdlp::update_if_due(app);
    Ok((v, out.stdout, used_ck))
}

// ---------- 缓存 ----------

fn cache_root(app: &AppHandle) -> PathBuf {
    app.state::<Paths>().cache.join(MODULE_ID)
}
fn video_dir(app: &AppHandle, id: &str) -> PathBuf {
    cache_root(app).join(id)
}
fn sanitize(s: &str, max: usize) -> String {
    let t: String = s.chars().map(|c| if c.is_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect();
    let t = t.trim_matches('_').to_string();
    t.chars().take(max).collect()
}
/// 高于 1080p 的文件名带上画质，和默认的那份分开存
fn file_name(v: &Video) -> String {
    let q = if v.stream.quality > DEFAULT_TIER { format!("_{}", v.stream.label) } else { String::new() };
    format!("{}_{}_{}{q}.mp4", sanitize(&v.channel, 20), sanitize(&v.title, 40), v.id)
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
    let _ = app.emit("youtube-local", LocalEvent { id: v.id.clone(), quality: v.stream.quality, local: local_state(app, v) });
}
fn emit(app: &AppHandle, v: &Video, stage: &'static str, received: u64, total: Option<u64>) {
    let _ = app.emit("youtube-progress", Progress { post_id: v.id.clone(), index: 0, quality: v.stream.quality, stage, received, total });
}

#[tauri::command]
pub async fn youtube_resolve(app: AppHandle, link: String) -> Result<(Video, Local), String> {
    let id = parse_id(&link).ok_or("没有识别出 YouTube 视频链接，请粘贴视频页、Shorts 或 youtu.be 分享链接")?;
    let dir = video_dir(&app, &id);
    let cached = fs::read_to_string(dir.join("video.json")).ok().and_then(|s| serde_json::from_str::<Video>(&s).ok());
    // 0.27.5 及以前默认取最高画质，缓存里没有各档位的流：重新解析一次
    let (cached, old) = match cached {
        Some(v) if v.stream.quality > DEFAULT_TIER => (None, Some(v)),
        c => (c, None),
    };
    // 已在最近列表里：直接读本地，不联网
    if let Some(v) = cached {
        let _ = record(&app, &v);
        let local = local_state(&app, &v);
        let (a, vv) = (app.clone(), v.clone());
        tauri::async_runtime::spawn(async move { prefetch(a, vv).await });
        return Ok((v, local));
    }
    let (info, raw, used_ck) = extract(&app, &format!("https://www.youtube.com/watch?v={id}")).await?;
    let v = to_video(&info, &id)?;
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建缓存目录：{e}"))?;
    if let Some(o) = old {
        // 旧的高画质文件改成带画质的名字，继续用
        let plain = dir.join(format!("{}_{}_{}.mp4", sanitize(&o.channel, 20), sanitize(&o.title, 40), o.id));
        let _ = fs::rename(plain, dir.join(file_name(&o)));
    }
    fs::write(dir.join("video.json"), serde_json::to_vec(&v).unwrap_or_default()).map_err(|e| e.to_string())?;
    // 带登录解析的结果里可能夹着 Cookie，不落盘（下载时重新解析）
    if used_ck {
        let _ = fs::write(dir.join("needs-login"), "");
    } else {
        let _ = fs::write(dir.join("info.json"), raw);
    }
    if let Err(e) = record(&app, &v) {
        eprintln!("最近列表写入失败：{e}");
    }
    let local = local_state(&app, &v);
    let (a, vv) = (app.clone(), v.clone());
    tauri::async_runtime::spawn(async move { prefetch(a, vv).await });
    Ok((v, local))
}

async fn fetch_small(url: &str, dest: &Path) -> Result<(), String> {
    let resp = client().get(url).send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    let part = dest.with_extension("part");
    fs::write(&part, &bytes).map_err(|e| e.to_string())?;
    fs::rename(&part, dest).map_err(|e| e.to_string())
}

/// 频道头像：频道页的 og:image（yt3 图床，=s900 改成 =s176）
async fn channel_avatar(channel_url: &str) -> Option<String> {
    if channel_url.is_empty() {
        return None;
    }
    let html = client().get(channel_url).header("Accept-Language", "zh-CN,zh;q=0.9").send().await.ok()?.text().await.ok()?;
    let i = html.find("property=\"og:image\" content=\"")? + 29;
    let url = &html[i..i + html[i..].find('"')?];
    let url = url.replace("&amp;", "&");
    Some(match url.find("=s") {
        Some(k) => {
            let rest = &url[k + 2..];
            let end = rest.find(|c: char| !c.is_ascii_digit()).unwrap_or(rest.len());
            format!("{}=s176{}", &url[..k], &rest[end..])
        }
        None => url,
    })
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
    tokio::join!(
        async {
            if !cover.is_file() && fetch_small(&v.cover, &cover).await.is_err() {
                let _ = fetch_small(&format!("https://i.ytimg.com/vi/{}/hqdefault.jpg", v.id), &cover).await;
            }
        },
        async {
            if !avatar.is_file() {
                if let Some(u) = channel_avatar(&v.channel_url).await {
                    let _ = fetch_small(&u, &avatar).await;
                }
            }
        }
    );
    #[cfg(target_os = "macos")]
    if !dir.join("palette.json").is_file() && cover.is_file() {
        let t = cover.clone();
        if let Ok(Some(colors)) = tauri::async_runtime::spawn_blocking(move || super::collector_mac::palette(&t)).await {
            let _ = fs::write(dir.join("palette.json"), serde_json::to_vec(&colors).unwrap_or_default());
        }
    }
    emit_local(&app, &v);
    if let Err(e) = materialize(&app, &v, true).await {
        eprintln!("YouTube 预取失败：{e}");
        emit(&app, &v, "skipped", 0, Some(v.stream.est_bytes));
    }
    emit_local(&app, &v);
    enforce_cache_cap(&app, &v.id);
}

/// 用 yt-dlp 把选中的视频流、音频流分别下到缓存目录，一边读进度一边汇报
async fn download_streams(app: &AppHandle, v: &Video, dir: &Path, use_info: bool, with_ck: bool) -> Result<(), String> {
    let paths = app.state::<Paths>().inner().clone();
    let fmt = match &v.stream.audio_format {
        Some(a) => format!("{},{}", v.stream.video_format, a),
        None => v.stream.video_format.clone(),
    };
    let tpl = dir.join(format!("stream-{}-%(format_id)s.%(ext)s", v.stream.quality)).to_string_lossy().into_owned();
    let info = dir.join("info.json").to_string_lossy().into_owned();
    let mut args: Vec<&str> = vec![
        "-f",
        &fmt,
        "-o",
        &tpl,
        "--no-playlist",
        "--no-mtime",
        "--fixup",
        "never",
        "--newline",
        "--progress-template",
        "download:@@ %(info.format_id)s %(progress.downloaded_bytes)s %(progress.total_bytes)s",
    ];
    if use_info {
        args.extend(["--load-info-json", &info]);
    } else {
        args.push(&v.url);
    }
    let mut child = ytdlp::command(&paths, &args, with_ck)?
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法运行 YouTube 解析组件：{e}"))?;
    let total = v.stream.est_bytes.max(1);
    let mut lines = tokio::io::BufReader::new(child.stdout.take().unwrap()).lines();
    let mut stderr = child.stderr.take().unwrap();
    let err_task = tokio::spawn(async move {
        let mut s = String::new();
        let _ = tokio::io::AsyncReadExt::read_to_string(&mut stderr, &mut s).await;
        s
    });
    let mut got: HashMap<String, u64> = HashMap::new();
    let mut last = 0u64;
    while let Ok(Some(line)) = lines.next_line().await {
        let Some(rest) = line.strip_prefix("@@ ") else { continue };
        let mut it = rest.split_whitespace();
        let (Some(fid), Some(n)) = (it.next(), it.next().and_then(|n| n.parse::<f64>().ok())) else { continue };
        got.insert(fid.to_string(), n as u64);
        let sum: u64 = got.values().sum();
        if sum.saturating_sub(last) > 256 * 1024 {
            last = sum;
            emit(app, v, "download", sum.min(total), Some(total));
        }
    }
    let status = child.wait().await.map_err(|e| e.to_string())?;
    let err = err_task.await.unwrap_or_default();
    if status.success() {
        Ok(())
    } else {
        Err(err)
    }
}

fn stream_file(dir: &Path, quality: u32, format_id: &str) -> Option<PathBuf> {
    let prefix = format!("stream-{quality}-{format_id}.");
    fs::read_dir(dir).ok()?.flatten().map(|e| e.path()).find(|p| {
        let n = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        n.starts_with(&prefix) && !n.ends_with(".part") && !n.ends_with(".ytdl")
    })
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
    ytdlp::ensure(app).await?;
    let total = v.stream.est_bytes.max(1);
    emit(app, v, "download", 0, Some(total));
    let with_ck = dir.join("needs-login").is_file();
    let fresh = fs::metadata(dir.join("info.json"))
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|d| (d.as_millis() as i64) < INFO_FRESH_MS);
    let mut r = download_streams(app, v, &dir, fresh, with_ck).await;
    if r.is_err() && fresh {
        // 地址过期或被拒：重新解析再下
        r = download_streams(app, v, &dir, false, with_ck).await;
    }
    if let Err(e) = r {
        let paths = app.state::<Paths>();
        return Err(ytdlp::friendly(&e, ytdlp::cookie_file(&paths).is_file()));
    }
    let vfile = stream_file(&dir, v.stream.quality, &v.stream.video_format).ok_or("视频流没有下载完整")?;
    match &v.stream.audio_format {
        None => fs::rename(&vfile, &dest).map_err(|e| e.to_string())?,
        Some(a) => {
            let afile = stream_file(&dir, v.stream.quality, a).ok_or("音频流没有下载完整")?;
            emit(app, v, "convert", total, Some(total));
            let r = mux(&vfile, &afile, &dest, &v.stream.codec, v.duration, super::collector::ffmpeg()).await;
            let _ = fs::remove_file(&vfile);
            let _ = fs::remove_file(&afile);
            r?;
        }
    }
    let bytes = fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
    emit(app, v, "done", bytes, Some(bytes));
    Ok(())
}

/// 有 ffmpeg 就直接封装（不重新编码）；没有时 AVC + AAC 用系统 AVFoundation 无损合成，并限定真实时长
async fn mux(vfile: &Path, afile: &Path, dest: &Path, codec: &str, secs: u32, ffmpeg: Option<&str>) -> Result<(), String> {
    let part = dest.with_extension("part.mp4");
    let _ = fs::remove_file(&part);
    #[cfg(target_os = "macos")]
    if ffmpeg.is_none() && codec == "AVC" && afile.extension().is_some_and(|e| e == "m4a") {
        let (vp, ap, d) = (vfile.to_path_buf(), afile.to_path_buf(), part.clone());
        tauri::async_runtime::spawn_blocking(move || super::collector_mac::mux_av_limited(&vp, &ap, &d, (secs > 0).then_some(secs as f64 + 0.5))).await.map_err(|e| e.to_string())??;
        return fs::rename(&part, dest).map_err(|e| e.to_string());
    }
    let ff = ffmpeg.ok_or("合成需要 ffmpeg（brew install ffmpeg）")?;
    let out = tokio::process::Command::new(ff)
        .args(["-y", "-loglevel", "error", "-i"])
        .arg(vfile)
        .arg("-i")
        .arg(afile)
        .args(["-map", "0:v:0", "-map", "1:a:0", "-c", "copy", "-movflags", "+faststart"])
        .arg(&part)
        .output()
        .await
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        let _ = fs::remove_file(&part);
        return Err(format!("合成视频失败：{}", String::from_utf8_lossy(&out.stderr).trim()));
    }
    fs::rename(&part, dest).map_err(|e| e.to_string())
}

async fn ready_file(app: &AppHandle, v: &Video) -> Result<PathBuf, String> {
    let lock = lock_for(app, v);
    let _guard = lock.lock().await;
    materialize(app, v, false).await?;
    emit_local(app, v);
    Ok(final_path(app, v))
}

#[tauri::command]
pub async fn youtube_save(app: AppHandle, video: Video) -> Result<SavedFile, String> {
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
pub async fn youtube_copy(app: AppHandle, video: Video) -> Result<(), String> {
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
pub fn youtube_history(app: AppHandle) -> Result<Vec<HistoryEntry>, String> {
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
        assert_eq!(parse_id("https://www.youtube.com/watch?v=Mflde7JQuH4&list=RDMflde7JQuH4&start_radio=1").as_deref(), Some("Mflde7JQuH4"));
        assert_eq!(parse_id("https://youtu.be/Mflde7JQuH4?si=abc").as_deref(), Some("Mflde7JQuH4"));
        assert_eq!(parse_id("https://www.youtube.com/shorts/abcdefghijk").as_deref(), Some("abcdefghijk"));
        assert_eq!(parse_id("https://m.youtube.com/watch?feature=share&v=Mflde7JQuH4").as_deref(), Some("Mflde7JQuH4"));
        assert_eq!(parse_id("https://music.youtube.com/watch?v=Mflde7JQuH4&list=x").as_deref(), Some("Mflde7JQuH4"));
        assert_eq!(parse_id("https://www.youtube.com/live/Mflde7JQuH4?feature=share").as_deref(), Some("Mflde7JQuH4"));
        assert!(parse_id("https://www.youtube.com/@channel").is_none());
        assert!(parse_id("https://www.youtube.com/watch?v=short").is_none());
        assert_eq!(date_secs("19700102"), 86400);
    }

    #[test]
    fn skips_vp9() {
        let f = |id: &str, vc: &str, ac: &str, h: u32| serde_json::json!({"format_id": id, "protocol": "https", "vcodec": vc, "acodec": ac, "height": h, "width": h * 16 / 9, "filesize": 1000, "ext": "mp4"});
        let mut audio = f("140", "none", "mp4a.40.2", 0);
        audio["height"] = Value::Null;
        let mut info = serde_json::json!({"duration": 10, "formats": [f("313", "vp9", "none", 2160), f("137", "avc1.640028", "none", 1080), audio]});
        let (s, t) = pick(&info, true).unwrap();
        assert_eq!((s.video_format.as_str(), s.audio_format.as_deref()), ("137", Some("140")));
        assert_eq!(t[0].lock.as_deref(), Some("系统不能播放"));
        info["formats"].as_array_mut().unwrap().push(f("401", "av01.0.12M.08", "none", 2160));
        let (s, t) = pick(&info, true).unwrap();
        // 有 4K 也默认 1080p；4K 那一档带着自己的流，等用户点
        assert_eq!(s.video_format, "137");
        let hi = t[0].stream.as_ref().unwrap();
        assert_eq!((hi.quality, hi.video_format.as_str(), hi.audio_format.as_deref()), (2160, "401", Some("140")));
        let (s, t) = pick(&info, false).unwrap();
        assert_eq!((s.video_format.as_str(), t[0].lock.as_deref()), ("137", Some("需要 ffmpeg")));
    }

    /// 竖屏和宽银幕的档位名跟 YouTube 一致，同一档不重复出现
    #[test]
    fn tier_names() {
        let f = |id: &str, vc: &str, w: u32, h: u32, note: &str| serde_json::json!({"format_id": id, "protocol": "https", "vcodec": vc, "acodec": "none", "height": h, "width": w, "format_note": note, "filesize": 1000, "ext": "mp4"});
        let labels = |t: &[Tier]| t.iter().map(|t| t.label.clone()).collect::<Vec<_>>();
        let audio = serde_json::json!({"format_id": "140", "protocol": "https", "vcodec": "none", "acodec": "mp4a.40.2"});
        let shorts = serde_json::json!({"duration": 10, "formats": [f("135", "avc1", 480, 854, "480p"), f("788", "av01", 608, 1080, "480p"), f("137", "avc1", 1080, 1920, "1080p60"), audio.clone()]});
        let (s, t) = pick(&shorts, true).unwrap();
        assert_eq!((s.label.as_str(), s.quality, s.video_format.as_str()), ("1080p", 1080, "137"));
        assert_eq!(labels(&t), ["1080p", "480p"]);
        let wide = serde_json::json!({"duration": 10, "formats": [f("401", "av01", 3840, 1600, "2160p"), f("137", "avc1", 1920, 800, "1080p"), audio]});
        let (s, t) = pick(&wide, true).unwrap();
        assert_eq!((s.label.as_str(), s.height), ("1080p", 800));
        assert_eq!(t[0].stream.as_ref().unwrap().height, 1600);
        assert_eq!(labels(&t), ["4K", "1080p"]);
        assert_eq!(tier_of(&f("x", "avc1", 1080, 1920, "Default")), 1080);
    }

    /// 两条合成路径的时长都要等于原片：YT_V=视频流 YT_A=音频流 YT_SECS=139 YT_OUT=输出目录
    #[test]
    #[ignore]
    fn mux_live() {
        let e = |k: &str| std::env::var(k).unwrap();
        let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let (v, a, out, secs) = (PathBuf::from(e("YT_V")), PathBuf::from(e("YT_A")), PathBuf::from(e("YT_OUT")), e("YT_SECS").parse().unwrap());
        rt.block_on(mux(&v, &a, &out.join("system.mp4"), "AVC", secs, None)).unwrap();
        rt.block_on(mux(&v, &a, &out.join("ffmpeg.mp4"), "AVC", secs, super::super::collector::ffmpeg())).unwrap();
    }

    /// 用离线保存的 yt-dlp -J 结果验证选流：YT_INFO=/path/info.json cargo test --lib youtube::tests::pick_live -- --ignored --nocapture
    #[test]
    #[ignore]
    fn pick_live() {
        let info: Value = serde_json::from_str(&fs::read_to_string(std::env::var("YT_INFO").unwrap()).unwrap()).unwrap();
        for ff in [true, false] {
            let v = to_video(&info, "Mflde7JQuH4").unwrap();
            let (s, t) = pick(&info, ff).unwrap();
            println!("ffmpeg={ff} | {} | {} | {} {}x{} {} {}kbps {}fps + {:?} {}kbps ≈{}MB | {:?}", v.title, v.channel, s.label, s.width, s.height, s.codec, s.vkbps, s.fps, s.audio_format, s.akbps, s.est_bytes / 1_000_000,
                t.iter().map(|t| format!("{}{}", t.label, t.codec.clone().unwrap_or_default())).collect::<Vec<_>>());
        }
    }
}
