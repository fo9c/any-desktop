//! 抖音采集：粘贴作品链接 → 在隐藏的网页视图里打开作品页（不登录、无痕、不碰用户自己的浏览器）→
//! 注入脚本从页面里读出作品数据（douyin_extract.js）→ 关掉网页视图 → Rust 下载。
//!
//! - 链接：douyin.com/video|note|slides/<id>、?modal_id=<id>、iesdouyin.com/share/…/<id>、v.douyin.com 短链、分享文案。
//! - 视频：只用音视频合一的 MP4 档位；最高分辨率里优先 AVC，没有就 HEVC（hev1 改 hvc1）。无水印。
//! - 图文：每张图取无水印 JPEG（抖音给的最高规格：全分辨率、q75）；实况图带一段 MP4；背景音乐可单独保存。
//! - 为什么要网页视图：抖音的详情接口要浏览器指纹和签名（a_bogus），纯 HTTP 请求会被拦。
//!   必须用 Chrome 的 UA：用 Safari UA 时图文图片会被按屏幕缩小（2160→1440）。
//! - 缓存规则和 X / B 站一致：最近 10 条、总量 1GB、超过 200MB 的视频不自动预取（预览直接在线播放）。

use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use rusqlite::params;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

use super::storage::{dir_size, Db, Paths};

const MODULE_ID: &str = "douyin-collector";
const HISTORY_LIMIT: usize = 10;
const CACHE_MAX_BYTES: u64 = 1024 * 1024 * 1024;
const AUTO_MAX_BYTES: u64 = 200 * 1024 * 1024;
const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const EXTRACT_JS: &str = include_str!("douyin_extract.js");
const EXTRACT_TIMEOUT: Duration = Duration::from_secs(30);

// ---------- 数据结构（Raw* 与 douyin_extract.js 的输出一一对应） ----------

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Author {
    pub name: String,
    pub avatar: String,
    pub uid: String,
    pub sec_uid: String,
    pub followers: u64,
    pub likes: u64,
    pub verify: String,
}

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Stats {
    pub digg: u64,
    pub comment: u64,
    pub collect: u64,
    pub share: u64,
    pub recommend: u64,
}

#[derive(Deserialize, Clone)]
struct RawMusic {
    title: String,
    author: String,
    duration: u32,
    cover: String,
    urls: Vec<String>,
}

#[derive(Deserialize, Clone)]
#[allow(dead_code)]
struct RawGear {
    name: String,
    width: u32,
    height: u32,
    h265: bool,
    bitrate: u64,
    size: u64,
    format: String,
    urls: Vec<String>,
}

#[derive(Deserialize, Clone)]
#[allow(dead_code)]
struct RawVideo {
    width: u32,
    height: u32,
    duration_ms: u64,
    cover: String,
    gears: Vec<RawGear>,
}

#[derive(Deserialize, Clone)]
struct RawImage {
    width: u32,
    height: u32,
    urls: Vec<String>,
    live: Vec<String>,
    #[serde(default)]
    anim: bool,
}

#[derive(Deserialize, Clone)]
struct Raw {
    id: String,
    kind: String,
    desc: String,
    create_time: i64,
    author: Author,
    stats: Stats,
    hashtags: Vec<String>,
    category: Vec<String>,
    mix: Option<String>,
    music: Option<RawMusic>,
    video: Option<RawVideo>,
    images: Vec<RawImage>,
}

#[derive(Deserialize)]
struct Envelope {
    ok: Option<Raw>,
    error: Option<String>,
}

/// 画质档位（只列音视频合一的 MP4）
#[derive(Serialize, Deserialize, Clone)]
pub struct Tier {
    pub label: String,
    pub codec: String,
    pub current: bool,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Stream {
    pub label: String,
    pub width: u32,
    pub height: u32,
    pub codec: String,
    pub kbps: u32,
    pub bytes: u64,
    /// 下载地址（主 + 备用）；也用来在线预览没下完的视频。约一天后过期，过期会重新打开作品页取新的
    pub urls: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct VideoInfo {
    pub width: u32,
    pub height: u32,
    pub duration_ms: u64,
    pub cover: String,
    pub stream: Stream,
    pub tiers: Vec<Tier>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Image {
    pub width: u32,
    pub height: u32,
    pub url: String,
    /// 实况图 / 动图的那段视频
    pub live: Option<String>,
    /// 动图：下载那段短视频再转成 .gif
    #[serde(default)]
    pub gif: bool,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Music {
    pub title: String,
    pub author: String,
    pub duration: u32,
    pub cover: String,
    pub url: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Work {
    pub id: String,
    pub url: String,
    /// video / note
    pub kind: String,
    pub desc: String,
    pub create_time: i64,
    pub author: Author,
    pub stats: Stats,
    pub hashtags: Vec<String>,
    pub category: Vec<String>,
    pub mix: Option<String>,
    pub music: Option<Music>,
    pub video: Option<VideoInfo>,
    pub images: Vec<Image>,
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
    /// 每一项的缩略图（视频：封面；图文：就是下好的图）
    pub thumbs: Vec<Option<String>>,
    /// 每一项下好的文件（视频只有一项）
    pub files: Vec<Option<FileInfo>>,
    pub music: Option<FileInfo>,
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
    /// download / done / skipped
    stage: &'static str,
    received: u64,
    total: Option<u64>,
}

#[derive(Serialize, Clone)]
struct LocalEvent {
    id: String,
    local: Local,
}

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
            .user_agent(UA)
            .build()
            .expect("无法创建 HTTP 客户端")
    })
}

fn net_err(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "连接抖音超时，请检查网络或代理".into()
    } else if e.is_connect() {
        "连不上抖音，请检查网络或代理".into()
    } else {
        e.to_string()
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

// ---------- 链接解析 ----------

fn first_url(s: &str) -> Option<&str> {
    let i = s.find("http")?;
    let rest = &s[i..];
    Some(rest.split(|c: char| c.is_whitespace() || c == '】' || c == '」' || c == '，').next().unwrap_or(rest))
}

/// 作品 ID：/video|note|slides/<数字>、modal_id=<数字>、/share/…/<数字>
pub fn parse_id(input: &str) -> Option<String> {
    let s = input.trim();
    let digits = |t: &str| -> Option<String> {
        let d: String = t.chars().take_while(|c| c.is_ascii_digit()).collect();
        (d.len() >= 15).then_some(d)
    };
    for key in ["/video/", "/note/", "/slides/", "modal_id=", "vid=", "item_ids="] {
        if let Some(i) = s.find(key) {
            if let Some(d) = digits(&s[i + key.len()..]) {
                return Some(d);
            }
        }
    }
    if s.chars().all(|c| c.is_ascii_digit()) && (15..=21).contains(&s.len()) {
        return Some(s.to_string());
    }
    None
}

async fn resolve_id(input: &str) -> Result<String, String> {
    if let Some(id) = parse_id(input) {
        return Ok(id);
    }
    if let Some(u) = first_url(input).filter(|u| u.contains("douyin.com")) {
        let resp = client().get(u).send().await.map_err(net_err)?;
        if let Some(id) = parse_id(resp.url().as_str()) {
            return Ok(id);
        }
    }
    Err("没有识别出抖音作品链接，请粘贴作品链接或分享文案".into())
}

// ---------- 打开作品页取数据 ----------

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// 在隐藏、无痕的网页视图里打开作品页，等注入脚本把数据带回来（跳转到 dyx://result#…，这里拦下）。
/// 网页视图用完立即关掉；它没有任何工具台接口的权限（不在 capabilities 的窗口列表里）。
async fn extract(app: &AppHandle, id: &str) -> Result<Raw, String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let tx = Arc::new(Mutex::new(Some(tx)));
    let label = format!("douyin-{}", now_ms());
    let url: tauri::Url = format!("https://www.douyin.com/video/{id}").parse().map_err(|e| format!("{e}"))?;
    let t2 = tx.clone();
    let win = WebviewWindowBuilder::new(app, &label, WebviewUrl::External(url))
        .title("抖音")
        .visible(false)
        .focused(false)
        .skip_taskbar(true)
        .inner_size(1280.0, 800.0)
        .user_agent(UA)
        .incognito(true)
        .initialization_script(EXTRACT_JS)
        .on_navigation(move |u| {
            if u.scheme() == "dyx" {
                if let Some(s) = t2.lock().unwrap().take() {
                    let _ = s.send(percent_decode(u.fragment().unwrap_or("")));
                }
                return false;
            }
            // 抖音页面偶尔会尝试唤起 App（snssdk1128:// 等），一律拦下
            matches!(u.scheme(), "https" | "http" | "about" | "blob" | "data")
        })
        .build()
        .map_err(|e| format!("无法打开抖音页面：{e}"))?;
    let r = tokio::time::timeout(EXTRACT_TIMEOUT, rx).await;
    let _ = win.destroy();
    let body = match r {
        Ok(Ok(b)) => b,
        _ => return Err("打开作品页超时，拿不到作品数据".into()),
    };
    let env: Envelope = serde_json::from_str(&body).map_err(|e| format!("作品数据格式变了：{e}"))?;
    if let Some(e) = env.error {
        return Err(e);
    }
    env.ok.ok_or_else(|| "没有拿到作品数据".into())
}

fn res_label(w: u32, h: u32) -> String {
    let s = w.min(h);
    match s {
        s if s >= 2160 => "4K".into(),
        s if s >= 1440 => "2K".into(),
        s if s >= 1080 => "1080P".into(),
        s if s >= 720 => "720P".into(),
        s if s >= 540 => "540P".into(),
        s => format!("{s}P"),
    }
}

fn pick_jpeg(urls: &[String]) -> String {
    urls.iter().find(|u| u.contains(".jpeg") || u.contains(".jpg")).or_else(|| urls.first()).cloned().unwrap_or_default()
}

fn build(raw: Raw) -> Result<Work, String> {
    let url = if raw.kind == "note" {
        format!("https://www.douyin.com/note/{}", raw.id)
    } else {
        format!("https://www.douyin.com/video/{}", raw.id)
    };
    let video = match &raw.video {
        Some(v) if raw.kind != "note" => {
            let mp4: Vec<&RawGear> = v.gears.iter().filter(|g| g.format == "mp4" && !g.urls.is_empty() && g.width > 0).collect();
            let best = mp4
                .iter()
                .max_by_key(|g| ((g.width as u64) * (g.height as u64), !g.h265, g.bitrate))
                .ok_or("这个作品没有可下载的视频")?;
            let codec = |g: &RawGear| if g.h265 { "HEVC" } else { "AVC" }.to_string();
            let mut tiers: Vec<(u32, Tier)> = Vec::new();
            for g in &mp4 {
                let t = Tier { label: res_label(g.width, g.height), codec: codec(g), current: false };
                if !tiers.iter().any(|(_, x)| x.label == t.label && x.codec == t.codec) {
                    tiers.push((g.width.min(g.height), t));
                }
            }
            tiers.sort_by(|a, b| b.0.cmp(&a.0).then(a.1.codec.cmp(&b.1.codec)));
            let label = res_label(best.width, best.height);
            let cur = codec(best);
            let tiers = tiers
                .into_iter()
                .map(|(_, mut t)| {
                    t.current = t.label == label && t.codec == cur;
                    t
                })
                .collect();
            Some(VideoInfo {
                width: best.width,
                height: best.height,
                duration_ms: v.duration_ms,
                cover: v.cover.clone(),
                stream: Stream {
                    label,
                    width: best.width,
                    height: best.height,
                    codec: cur,
                    kbps: (best.bitrate / 1000) as u32,
                    bytes: if best.size > 0 { best.size } else { best.bitrate * v.duration_ms / 8000 },
                    urls: best.urls.clone(),
                },
                tiers,
            })
        }
        _ => None,
    };
    if video.is_none() && raw.images.is_empty() {
        return Err("这个作品既没有视频也没有图片".into());
    }
    Ok(Work {
        id: raw.id,
        url,
        kind: if video.is_some() { "video".into() } else { "note".into() },
        desc: raw.desc,
        create_time: raw.create_time,
        author: raw.author,
        stats: raw.stats,
        hashtags: raw.hashtags,
        category: raw.category,
        mix: raw.mix.filter(|m| !m.is_empty()),
        music: raw.music.and_then(|m| {
            let url = m.urls.first().cloned()?;
            Some(Music { title: m.title, author: m.author, duration: m.duration, cover: m.cover, url })
        }),
        video,
        images: raw
            .images
            .into_iter()
            .map(|i| {
                let live = i.live.first().cloned();
                Image { width: i.width, height: i.height, url: pick_jpeg(&i.urls), gif: i.anim && live.is_some(), live }
            })
            .collect(),
    })
}

// ---------- 缓存 ----------

fn cache_root(app: &AppHandle) -> PathBuf {
    app.state::<Paths>().cache.join("douyin-collector")
}
fn work_dir(app: &AppHandle, id: &str) -> PathBuf {
    cache_root(app).join(id)
}
fn sanitize(s: &str, max: usize) -> String {
    // 正文只取第一行、去掉话题
    let first = s.lines().next().unwrap_or("").split('#').next().unwrap_or("");
    let t: String = first.chars().map(|c| if c.is_alphanumeric() || c == '_' || c == '-' { c } else { '_' }).collect();
    let t = t.trim_matches('_').to_string();
    t.chars().take(max).collect()
}
fn stem(w: &Work) -> String {
    let d = sanitize(&w.desc, 30);
    if d.is_empty() {
        format!("{}_{}", sanitize(&w.author.name, 20), w.id)
    } else {
        format!("{}_{}_{}", sanitize(&w.author.name, 20), d, w.id)
    }
}
fn is_gif(w: &Work, i: usize) -> bool {
    w.kind == "note" && w.images.get(i).map(|m| m.gif).unwrap_or(false)
}
/// 第 i 项最终文件名（视频 .mp4；图文 _1.jpg …，动图 _1.gif）
fn item_path(app: &AppHandle, w: &Work, i: usize) -> PathBuf {
    let dir = work_dir(app, &w.id);
    if w.kind == "video" {
        dir.join(format!("{}.mp4", stem(w)))
    } else {
        dir.join(format!("{}_{}.{}", stem(w), i + 1, if is_gif(w, i) { "gif" } else { "jpg" }))
    }
}
fn music_path(app: &AppHandle, w: &Work) -> PathBuf {
    let ext = w.music.as_ref().map(|m| if m.url.contains(".mp3") { "mp3" } else { "m4a" }).unwrap_or("m4a");
    work_dir(app, &w.id).join(format!("{}_音乐.{ext}", stem(w)))
}
fn count(w: &Work) -> usize {
    if w.kind == "video" { 1 } else { w.images.len() }
}
fn file_info(p: &Path) -> Option<FileInfo> {
    fs::metadata(p).ok().filter(|m| m.is_file()).map(|m| FileInfo { path: p.to_string_lossy().into_owned(), bytes: m.len() })
}

fn local_state(app: &AppHandle, w: &Work) -> Local {
    let dir = work_dir(app, &w.id);
    let files: Vec<Option<FileInfo>> = (0..count(w)).map(|i| file_info(&item_path(app, w, i))).collect();
    let thumbs = if w.kind == "video" {
        vec![file_info(&dir.join("cover.jpg")).map(|f| f.path)]
    } else {
        files.iter().map(|f| f.as_ref().map(|f| f.path.clone())).collect()
    };
    Local {
        avatar: file_info(&dir.join("avatar.jpg")).map(|f| f.path),
        thumbs,
        files,
        music: file_info(&music_path(app, w)),
        palette: fs::read_to_string(dir.join("palette.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default(),
    }
}

fn emit_local(app: &AppHandle, w: &Work) {
    let _ = app.emit("douyin-local", LocalEvent { id: w.id.clone(), local: local_state(app, w) });
}
fn emit(app: &AppHandle, id: &str, index: usize, stage: &'static str, received: u64, total: Option<u64>) {
    let _ = app.emit("douyin-progress", Progress { post_id: id.to_string(), index, stage, received, total });
}

fn read_cached(app: &AppHandle, id: &str) -> Option<Work> {
    let s = fs::read_to_string(work_dir(app, id).join("work.json")).ok()?;
    // 旧版缓存没区分动图和实况：带短视频的图文重新取一次
    if s.contains("\"live\":\"") && !s.contains("\"gif\":") {
        return None;
    }
    serde_json::from_str(&s).ok()
}
fn write_cached(app: &AppHandle, w: &Work) -> Result<(), String> {
    let dir = work_dir(app, &w.id);
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建缓存目录：{e}"))?;
    fs::write(dir.join("work.json"), serde_json::to_vec(w).unwrap_or_default()).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn douyin_resolve(app: AppHandle, link: String) -> Result<(Work, Local), String> {
    let id = resolve_id(&link).await?;
    // 已在最近列表里：直接读本地，不联网
    if let Some(w) = read_cached(&app, &id) {
        let _ = record(&app, &w);
        let local = local_state(&app, &w);
        let (a, ww) = (app.clone(), w.clone());
        tauri::async_runtime::spawn(async move { prefetch(a, ww).await });
        return Ok((w, local));
    }
    let w = build(extract(&app, &id).await?)?;
    write_cached(&app, &w)?;
    if let Err(e) = record(&app, &w) {
        eprintln!("最近列表写入失败：{e}");
    }
    let local = local_state(&app, &w);
    let (a, ww) = (app.clone(), w.clone());
    tauri::async_runtime::spawn(async move { prefetch(a, ww).await });
    Ok((w, local))
}

#[tauri::command]
pub fn douyin_local(app: AppHandle, work: Work) -> Local {
    local_state(&app, &work)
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

async fn prefetch(app: AppHandle, w: Work) {
    let lock = lock_for(&app, &w.id);
    let _guard = lock.lock().await;
    let dir = work_dir(&app, &w.id);
    if !dir.is_dir() {
        return;
    }
    let cover = dir.join("cover.jpg");
    let avatar = dir.join("avatar.jpg");
    let cover_url = w.video.as_ref().map(|v| v.cover.clone()).filter(|c| !c.is_empty() && !cover.is_file());
    let avatar_url = (!w.author.avatar.is_empty() && !avatar.is_file()).then(|| w.author.avatar.clone());
    tokio::join!(
        async { if let Some(u) = &cover_url { let _ = fetch_small(u, &cover).await; } },
        async { if let Some(u) = &avatar_url { let _ = fetch_small(u, &avatar).await; } }
    );
    // 图文：先把第一张下好用来取色
    if w.kind == "note" {
        let _ = materialize(&app, &w, 0, true).await;
    }
    #[cfg(target_os = "macos")]
    {
        let src = if w.kind == "video" { cover.clone() } else { item_path(&app, &w, 0) };
        if !dir.join("palette.json").is_file() && src.is_file() {
            if let Ok(Some(colors)) = tauri::async_runtime::spawn_blocking(move || super::collector_mac::palette(&src)).await {
                let _ = fs::write(dir.join("palette.json"), serde_json::to_vec(&colors).unwrap_or_default());
            }
        }
    }
    emit_local(&app, &w);
    for i in 0..count(&w) {
        let _ = materialize(&app, &w, i, true).await;
        emit_local(&app, &w);
    }
    enforce_cache_cap(&app, &w.id);
}

/// 一边下载一边汇报进度；HTTP 403 说明地址过期，交给上层重新取
async fn download(url: &str, dest: &Path, report: impl Fn(u64, Option<u64>)) -> Result<(), String> {
    let mut resp = client().get(url).send().await.map_err(net_err)?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    let total = resp.content_length();
    let part = dest.with_extension("part");
    let mut f = fs::File::create(&part).map_err(|e| format!("无法写入缓存：{e}"))?;
    let mut got = 0u64;
    let mut last = 0u64;
    let r: Result<(), String> = async {
        while let Some(chunk) = resp.chunk().await.map_err(net_err)? {
            f.write_all(&chunk).map_err(|e| e.to_string())?;
            got += chunk.len() as u64;
            if got - last > 256 * 1024 {
                last = got;
                report(got, total);
            }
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

async fn download_any(urls: &[String], dest: &Path, report: impl Fn(u64, Option<u64>) + Clone) -> Result<(), String> {
    let mut last = "没有可用的下载地址".to_string();
    for u in urls {
        match download(u, dest, report.clone()).await {
            Ok(()) => return Ok(()),
            Err(e) => last = e,
        }
    }
    Err(last)
}

/// 地址过期（下载失败）时重新打开作品页取一次新地址
async fn fresh(app: &AppHandle, w: &Work) -> Result<Work, String> {
    let nw = build(extract(app, &w.id).await?)?;
    write_cached(app, &nw)?;
    Ok(nw)
}

fn item_urls(w: &Work, i: usize) -> Vec<String> {
    if w.kind == "video" {
        w.video.as_ref().map(|v| v.stream.urls.clone()).unwrap_or_default()
    } else if is_gif(w, i) {
        w.images.get(i).and_then(|m| m.live.clone()).into_iter().collect()
    } else {
        w.images.get(i).map(|m| vec![m.url.clone()]).unwrap_or_default()
    }
}

async fn materialize(app: &AppHandle, w: &Work, i: usize, auto: bool) -> Result<(), String> {
    let dest = item_path(app, w, i);
    if let Ok(m) = fs::metadata(&dest) {
        emit(app, &w.id, i, "done", m.len(), Some(m.len()));
        return Ok(());
    }
    let est = w.video.as_ref().map(|v| v.stream.bytes).unwrap_or(0);
    if auto && w.kind == "video" && est > AUTO_MAX_BYTES {
        emit(app, &w.id, i, "skipped", 0, Some(est));
        return Ok(());
    }
    fs::create_dir_all(work_dir(app, &w.id)).map_err(|e| e.to_string())?;
    emit(app, &w.id, i, "download", 0, (est > 0).then_some(est));
    let report = {
        let (app, id) = (app.clone(), w.id.clone());
        move |got: u64, total: Option<u64>| emit(&app, &id, i, "download", got, total.or((est > 0).then_some(est)))
    };
    // 动图先下那段短视频到临时文件，再转成 GIF
    let gif = is_gif(w, i);
    let target = if gif { dest.with_extension("clip.mp4") } else { dest.clone() };
    if download_any(&item_urls(w, i), &target, report.clone()).await.is_err() {
        let nw = fresh(app, w).await?;
        download_any(&item_urls(&nw, i), &target, report).await.map_err(|e| format!("下载失败：{e}"))?;
    }
    if gif {
        emit(app, &w.id, i, "convert", 0, None);
        #[cfg(target_os = "macos")]
        {
            let (s, d) = (target.clone(), dest.clone());
            let r = tauri::async_runtime::spawn_blocking(move || super::collector_mac::mp4_to_gif(&s, &d)).await.map_err(|e| e.to_string());
            let _ = fs::remove_file(&target);
            r??;
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = fs::remove_file(&target);
            return Err("这个系统还不支持转 GIF".into());
        }
    }
    #[cfg(target_os = "macos")]
    if w.kind == "video" {
        let d = dest.clone();
        let _ = tauri::async_runtime::spawn_blocking(move || super::collector_mac::retag_hevc(&d)).await;
    }
    let bytes = fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
    emit(app, &w.id, i, "done", bytes, Some(bytes));
    Ok(())
}

async fn ready_files(app: &AppHandle, w: &Work, indices: &[usize]) -> Result<Vec<PathBuf>, String> {
    let lock = lock_for(app, &w.id);
    let _guard = lock.lock().await;
    let all: Vec<usize> = if indices.is_empty() { (0..count(w)).collect() } else { indices.to_vec() };
    let mut out = Vec::new();
    for i in all {
        materialize(app, w, i, false).await?;
        out.push(item_path(app, w, i));
    }
    emit_local(app, w);
    Ok(out)
}

fn downloads_dir(app: &AppHandle) -> PathBuf {
    app.path().download_dir().unwrap_or_else(|_| PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Downloads"))
}

fn save_to_downloads(app: &AppHandle, src: &Path) -> Result<SavedFile, String> {
    let dest = downloads_dir(app).join(src.file_name().unwrap_or_default());
    let (bytes, existed) = match fs::metadata(&dest) {
        Ok(m) => (m.len(), true),
        Err(_) => (fs::copy(src, &dest).map_err(|e| format!("无法写入下载文件夹：{e}"))?, false),
    };
    Ok(SavedFile { path: dest.to_string_lossy().into_owned(), bytes, existed })
}

#[tauri::command]
pub async fn douyin_save(app: AppHandle, work: Work, indices: Vec<usize>) -> Result<Vec<SavedFile>, String> {
    let files = ready_files(&app, &work, &indices).await?;
    files.iter().map(|f| save_to_downloads(&app, f)).collect()
}

#[cfg(target_os = "macos")]
fn copy_paths(app: &AppHandle, paths: Vec<PathBuf>) -> Result<(), String> {
    let (tx, rx) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = tx.send(super::collector_mac::copy_files(&paths));
    })
    .map_err(|e| e.to_string())?;
    rx.recv().map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn douyin_copy(app: AppHandle, work: Work, indices: Vec<usize>) -> Result<(), String> {
    let files = ready_files(&app, &work, &indices).await?;
    #[cfg(target_os = "macos")]
    copy_paths(&app, files)?;
    #[cfg(not(target_os = "macos"))]
    let _ = files;
    Ok(())
}

async fn ready_music(app: &AppHandle, w: &Work) -> Result<PathBuf, String> {
    let m = w.music.as_ref().ok_or("这个作品没有背景音乐")?;
    let dest = music_path(app, w);
    if !dest.is_file() {
        fs::create_dir_all(work_dir(app, &w.id)).map_err(|e| e.to_string())?;
        if download(&m.url, &dest, |_, _| {}).await.is_err() {
            let nw = fresh(app, w).await?;
            let u = nw.music.as_ref().map(|m| m.url.clone()).ok_or("这个作品没有背景音乐")?;
            download(&u, &dest, |_, _| {}).await.map_err(|e| format!("音乐下载失败：{e}"))?;
        }
        emit_local(app, w);
    }
    Ok(dest)
}

#[tauri::command]
pub async fn douyin_save_music(app: AppHandle, work: Work) -> Result<SavedFile, String> {
    let p = ready_music(&app, &work).await?;
    save_to_downloads(&app, &p)
}

#[tauri::command]
pub async fn douyin_copy_music(app: AppHandle, work: Work) -> Result<(), String> {
    let p = ready_music(&app, &work).await?;
    #[cfg(target_os = "macos")]
    copy_paths(&app, vec![p])?;
    Ok(())
}

// ---------- 最近列表 ----------

fn title_of(w: &Work) -> String {
    let d = w.desc.lines().next().unwrap_or("").trim();
    if d.is_empty() {
        format!("@{}", w.author.name)
    } else {
        d.to_string()
    }
}

fn record(app: &AppHandle, w: &Work) -> rusqlite::Result<()> {
    let entry = HistoryEntry { ts: now_ms(), id: w.id.clone(), url: w.url.clone(), title: title_of(w) };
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
pub fn douyin_history(app: AppHandle) -> Result<Vec<HistoryEntry>, String> {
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
        assert_eq!(parse_id("https://www.douyin.com/user/self?from_tab_name=main&modal_id=7511202339421703474&showTab=like").as_deref(), Some("7511202339421703474"));
        assert_eq!(parse_id("https://www.douyin.com/video/7511202339421703474").as_deref(), Some("7511202339421703474"));
        assert_eq!(parse_id("https://www.douyin.com/note/7693724788707424933?previous_page=app_code_link").as_deref(), Some("7693724788707424933"));
        assert_eq!(parse_id("https://www.iesdouyin.com/share/video/7693724788707424933/?region=CN").as_deref(), Some("7693724788707424933"));
        assert_eq!(parse_id("7511202339421703474").as_deref(), Some("7511202339421703474"));
        assert!(parse_id("https://www.douyin.com/").is_none());
        assert_eq!(
            first_url("7.66 :4pm G@i.cN mQX:/ 08/16 澡。# 表情包 https://v.douyin.com/abcDEF12/ 复制此链接，打开Dou音搜索"),
            Some("https://v.douyin.com/abcDEF12/")
        );
        assert_eq!(percent_decode("%7B%22a%22%3A%22%E4%B8%AD%22%7D"), "{\"a\":\"中\"}");
        assert_eq!(res_label(3840, 2160), "4K");
        assert_eq!(res_label(1080, 1918), "1080P");
        assert_eq!(res_label(576, 1022), "540P");
    }
}

#[cfg(test)]
mod dump {
    /// 把网页视图取回的原始数据整理成卡片数据（界面验收用）：
    /// DY_RAW=a.json,b.json DY_OUT=dir cargo test --lib douyin::dump -- --ignored
    #[test]
    #[ignore]
    fn dump() {
        let out = std::env::var("DY_OUT").unwrap();
        for f in std::env::var("DY_RAW").unwrap().split(',') {
            let s = std::fs::read_to_string(f).unwrap();
            let env: super::Envelope = serde_json::from_str(&s).unwrap();
            let w = super::build(env.ok.unwrap()).unwrap();
            std::fs::write(format!("{out}/{}.json", w.id), serde_json::to_vec(&w).unwrap()).unwrap();
            println!("{} {} {:?}", w.id, w.kind, w.video.as_ref().map(|v| (v.stream.label.clone(), v.stream.codec.clone(), v.stream.bytes, v.tiers.len())));
        }
    }
}
