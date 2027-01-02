//! 视频剪辑后端：macOS 走系统原生 AVFoundation（零外部依赖），Windows 按需自动下载 FFmpeg 静态单文件执行无损快剪 / 精准重编 / 导出 GIF。
//! 工作目录在 cache/vidtrim/：同磁盘优先硬链接（0 毫秒、0 额外空间），跨盘自动回退复制；清空时只删工作目录，绝不碰原视频。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use serde::Serialize;
use tauri::{AppHandle, Manager};

use super::storage::{now_ms, Paths};

fn work_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let d = app.state::<Paths>().cache.join("vidtrim");
    fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

fn inside(dir: &Path, p: &Path) -> bool {
    match (dir.canonicalize(), p.canonicalize()) {
        (Ok(d), Ok(p)) => p.starts_with(d),
        _ => false,
    }
}

fn clean_dir(dir: &Path, keep: Option<&Path>) {
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.flatten() {
            let p = e.path();
            if Some(p.as_path()) == keep {
                continue;
            }
            if p.is_dir() {
                let _ = fs::remove_dir_all(&p);
            } else {
                let _ = fs::remove_file(&p);
            }
        }
    }
}

/// 将视频放进 cache 供前端 xcache:// 流式播放：
/// 1) 已经在 cache/ 内（例如来自采集工具）：直接复用，零拷贝；
/// 2) 同盘文件（下载目录/桌面等）：硬链接（0ms，不占双倍空间）；
/// 3) 跨盘/外接硬盘：回退复制。
fn stage_video(cache_root: &Path, work: &Path, path: &Path) -> Result<PathBuf, String> {
    if !path.is_file() {
        return Err("找不到这个视频文件".into());
    }
    if inside(cache_root, path) {
        // 清理上一次的临时剪辑结果与缩略图，不动原缓存视频
        let keep = if inside(work, path) { Some(path) } else { None };
        clean_dir(work, keep);
        return Ok(path.to_path_buf());
    }
    clean_dir(work, None);
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .filter(|e| !e.is_empty())
        .unwrap_or_else(|| "mp4".into());
    let dest = work.join(format!("src-{}.{ext}", now_ms()));
    if fs::hard_link(path, &dest).is_err() {
        fs::copy(path, &dest).map_err(|e| format!("无法读取视频文件：{e}"))?;
    }
    Ok(dest)
}

fn stem_of(path: &Path, name: Option<String>) -> String {
    name.filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "视频".into()))
}

fn format_mmss(sec: f64) -> String {
    let s = sec.max(0.0).round() as u64;
    format!("{:02}{:02}", s / 60, s % 60)
}

#[derive(Serialize, Clone)]
pub struct VidtrimEngineStatus {
    pub native_apple: bool,
    pub ready: bool,
    pub path: Option<String>,
}

#[derive(Serialize)]
pub struct VideoInfo {
    pub name: String,
    pub src: String,
    pub format: String,
    pub size: u64,
    pub duration: f64,
    pub width: usize,
    pub height: usize,
    pub fps: f64,
    pub has_audio: bool,
    pub thumbs: Vec<String>,
}

#[derive(Serialize)]
pub struct TrimOut {
    pub out: String,
    pub format: String,
    pub bytes: u64,
    pub duration: f64,
    pub ms: u64,
}

#[cfg(not(target_os = "macos"))]
mod win_ffmpeg {
    use std::fs;
    use std::io::{Read, Write};
    use std::path::{Path, PathBuf};
    use std::process::Command;

    use tauri::{AppHandle, Emitter};

    use super::super::storage::Paths;

    const FFMPEG_ZIP_URL: &str = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip";

    pub fn managed_path(paths: &Paths) -> PathBuf {
        paths.root.join("tools").join("ffmpeg.exe")
    }

    /// 纯文件检测系统 PATH 与本机托管目录中的 ffmpeg，不额外派生 shell 命令
    pub fn find_ffmpeg(paths: &Paths) -> Option<PathBuf> {
        let managed = managed_path(paths);
        if managed.is_file() {
            return Some(managed);
        }
        if let Ok(env_path) = std::env::var("PATH") {
            for dir in std::env::split_paths(&env_path) {
                let cand = dir.join("ffmpeg.exe");
                if cand.is_file() {
                    return Some(cand);
                }
                let cand_unix = dir.join("ffmpeg");
                if cand_unix.is_file() {
                    return Some(cand_unix);
                }
            }
        }
        None
    }

    fn run_cmd(ff: &Path) -> Command {
        let mut c = Command::new(ff);
        #[cfg(target_os = "windows")]
        {
            use std::os::windows::process::CommandExt;
            c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        c
    }

    pub fn probe_and_thumbs(ff: &Path, src: &Path, thumbs_dir: &Path) -> (f64, usize, usize, f64, bool, Vec<String>) {
        let out = run_cmd(ff).args(["-hide_banner", "-i"]).arg(src).output();
        let stderr = out.map(|o| String::from_utf8_lossy(&o.stderr).into_owned()).unwrap_or_default();

        let duration = parse_duration(&stderr).unwrap_or(0.0);
        let (width, height) = parse_dimensions(&stderr).unwrap_or((0, 0));
        let has_audio = stderr.contains("Audio:");

        let mut thumbs = Vec::new();
        if duration > 0.1 && fs::create_dir_all(thumbs_dir).is_ok() {
            let count = 10usize;
            for i in 0..count {
                let t = duration * ((i as f64 + 0.5) / count as f64);
                let dst = thumbs_dir.join(format!("t{i}.jpg"));
                let ok = run_cmd(ff)
                    .args([
                        "-y",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-ss",
                        &format!("{t:.3}"),
                        "-i",
                    ])
                    .arg(src)
                    .args(["-frames:v", "1", "-vf", "scale=240:-2", "-q:v", "6"])
                    .arg(&dst)
                    .status()
                    .map(|s| s.success())
                    .unwrap_or(false);
                if ok && dst.is_file() {
                    thumbs.push(dst.to_string_lossy().into_owned());
                }
            }
        }
        (duration, width, height, 30.0, has_audio, thumbs)
    }

    fn parse_duration(s: &str) -> Option<f64> {
        let idx = s.find("Duration:")?;
        let rest = s[idx + 9..].trim_start();
        let token = rest.split(',').next()?.trim();
        let mut parts = token.split(':');
        let h: f64 = parts.next()?.parse().ok()?;
        let m: f64 = parts.next()?.parse().ok()?;
        let sec: f64 = parts.next()?.parse().ok()?;
        Some(h * 3600.0 + m * 60.0 + sec)
    }

    fn parse_dimensions(s: &str) -> Option<(usize, usize)> {
        for line in s.lines() {
            if !line.contains("Video:") {
                continue;
            }
            for part in line.split(',') {
                let token = part.trim().split_whitespace().next().unwrap_or("");
                if let Some((w, h)) = token.split_once('x') {
                    if let (Ok(w), Ok(h)) = (w.parse::<usize>(), h.parse::<usize>()) {
                        if w >= 64 && h >= 64 {
                            return Some((w, h));
                        }
                    }
                }
            }
        }
        None
    }

    pub fn trim(ff: &Path, src: &Path, dest: &Path, start_sec: f64, end_sec: f64, mode: &str, mute: bool, gif_fps: u32, gif_width: u32) -> Result<(), String> {
        let len = (end_sec - start_sec).max(0.1);
        let mut c = run_cmd(ff);
        c.args(["-y", "-hide_banner", "-loglevel", "error"]);
        if mode == "gif" {
            let gif_len = len.min(20.0);
            let fps = gif_fps.clamp(6, 24);
            let scale_part = if gif_width > 0 {
                format!(",scale='min({},iw)':-2:flags=lanczos", gif_width.clamp(240, 1920))
            } else {
                String::new()
            };
            let vf = format!(
                "fps={fps}{scale_part},split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle"
            );
            c.args(["-ss", &format!("{start_sec:.3}"), "-t", &format!("{gif_len:.3}"), "-i"])
                .arg(src)
                .args(["-vf", &vf])
                .arg(dest);
        } else if mode == "accurate" {
            c.args(["-ss", &format!("{start_sec:.3}"), "-t", &format!("{len:.3}"), "-i"])
                .arg(src)
                .args(["-c:v", "libx264", "-preset", "fast", "-crf", "20"]);
            if mute {
                c.arg("-an");
            } else {
                c.args(["-c:a", "aac", "-b:a", "192k"]);
            }
            c.args(["-movflags", "+faststart"]).arg(dest);
        } else {
            // 无损快剪：流拷贝秒出
            c.args(["-ss", &format!("{start_sec:.3}"), "-t", &format!("{len:.3}"), "-i"])
                .arg(src)
                .args(["-c:v", "copy"]);
            if mute {
                c.arg("-an");
            } else {
                c.args(["-c:a", "copy"]);
            }
            c.args(["-movflags", "+faststart", "-avoid_negative_ts", "make_zero"]).arg(dest);
        }

        let out = c.output().map_err(|e| format!("无法启动 FFmpeg：{e}"))?;
        if !out.status.success() {
            let msg = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if msg.is_empty() { "视频剪辑失败".into() } else { format!("剪辑失败：{msg}") });
        }
        Ok(())
    }

    pub async fn download_ffmpeg(app: &AppHandle, paths: &Paths) -> Result<PathBuf, String> {
        let tools_dir = paths.root.join("tools");
        fs::create_dir_all(&tools_dir).map_err(|e| e.to_string())?;
        let zip_path = tools_dir.join("ffmpeg-download.zip");
        let dest = managed_path(paths);

        let client = reqwest::Client::builder()
            .user_agent("AnyDesktop/1.0")
            .build()
            .map_err(|e| e.to_string())?;
        let mut resp = client
            .get(FFMPEG_ZIP_URL)
            .send()
            .await
            .map_err(|e| format!("下载 FFmpeg 失败：{e}"))?;
        if !resp.status().is_success() {
            return Err(format!("下载 FFmpeg 返回状态码 {}", resp.status()));
        }
        let total = resp.content_length().unwrap_or(0);
        let mut file = fs::File::create(&zip_path).map_err(|e| e.to_string())?;
        let mut received: u64 = 0;
        let mut last_emit: u64 = 0;
        while let Some(chunk) = resp.chunk().await.map_err(|e| format!("下载中断：{e}"))? {
            file.write_all(&chunk).map_err(|e| e.to_string())?;
            received += chunk.len() as u64;
            if received.saturating_sub(last_emit) >= 256 * 1024 || (total > 0 && received >= total) {
                last_emit = received;
                let _ = app.emit("vidtrim-engine-progress", serde_json::json!({ "received": received, "total": total }));
            }
        }
        drop(file);

        let zip_clone = zip_path.clone();
        let dest_clone = dest.clone();
        tauri::async_runtime::spawn_blocking(move || -> Result<(), String> {
            let f = fs::File::open(&zip_clone).map_err(|e| e.to_string())?;
            let mut archive = zip::ZipArchive::new(f).map_err(|e| format!("解压 FFmpeg 失败：{e}"))?;
            let mut found = false;
            for i in 0..archive.len() {
                let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
                if entry.name().ends_with("/ffmpeg.exe") || entry.name() == "ffmpeg.exe" {
                    let tmp = dest_clone.with_extension("part.exe");
                    let mut out = fs::File::create(&tmp).map_err(|e| e.to_string())?;
                    let mut buf = [0u8; 64 * 1024];
                    loop {
                        let n = entry.read(&mut buf).map_err(|e| e.to_string())?;
                        if n == 0 {
                            break;
                        }
                        out.write_all(&buf[..n]).map_err(|e| e.to_string())?;
                    }
                    drop(out);
                    fs::rename(&tmp, &dest_clone).map_err(|e| e.to_string())?;
                    found = true;
                    break;
                }
            }
            let _ = fs::remove_file(&zip_clone);
            if !found {
                return Err("压缩包内未找到 ffmpeg.exe".into());
            }
            Ok(())
        })
        .await
        .map_err(|e| e.to_string())??;

        Ok(dest)
    }
}

#[tauri::command]
pub fn vidtrim_engine_status(app: AppHandle) -> VidtrimEngineStatus {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        VidtrimEngineStatus {
            native_apple: true,
            ready: true,
            path: None,
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let paths = app.state::<Paths>();
        let found = win_ffmpeg::find_ffmpeg(&paths);
        VidtrimEngineStatus {
            native_apple: false,
            ready: found.is_some(),
            path: found.map(|p| p.to_string_lossy().into_owned()),
        }
    }
}

#[tauri::command]
pub async fn vidtrim_download_engine(app: AppHandle) -> Result<VidtrimEngineStatus, String> {
    #[cfg(target_os = "macos")]
    {
        let _ = app;
        Ok(VidtrimEngineStatus {
            native_apple: true,
            ready: true,
            path: None,
        })
    }
    #[cfg(not(target_os = "macos"))]
    {
        let paths = app.state::<Paths>().inner().clone();
        let p = win_ffmpeg::download_ffmpeg(&app, &paths).await?;
        Ok(VidtrimEngineStatus {
            native_apple: false,
            ready: true,
            path: Some(p.to_string_lossy().into_owned()),
        })
    }
}

#[tauri::command]
pub async fn vidtrim_open(app: AppHandle, path: String, name: Option<String>) -> Result<VideoInfo, String> {
    let paths = app.state::<Paths>().inner().clone();
    let dir = work_dir(&app)?;
    tauri::async_runtime::spawn_blocking(move || {
        let orig = PathBuf::from(path);
        let name = stem_of(&orig, name);
        let staged = stage_video(&paths.cache, &dir, &orig)?;
        let size = fs::metadata(&staged).map(|m| m.len()).unwrap_or(0);
        let format = staged
            .extension()
            .map(|e| e.to_string_lossy().to_ascii_uppercase())
            .unwrap_or_else(|| "MP4".into());
        let thumbs_dir = dir.join(format!("thumbs-{}", now_ms()));

        #[cfg(target_os = "macos")]
        {
            let probe = super::vidtrim_mac::probe_and_thumbs(&staged, &thumbs_dir)?;
            Ok(VideoInfo {
                name,
                src: staged.to_string_lossy().into_owned(),
                format,
                size,
                duration: probe.duration,
                width: probe.width,
                height: probe.height,
                fps: probe.fps,
                has_audio: probe.has_audio,
                thumbs: probe.thumbs,
            })
        }
        #[cfg(not(target_os = "macos"))]
        {
            let (duration, width, height, fps, has_audio, thumbs) = match win_ffmpeg::find_ffmpeg(&paths) {
                Some(ff) => win_ffmpeg::probe_and_thumbs(&ff, &staged, &thumbs_dir),
                None => (0.0, 0, 0, 30.0, true, Vec::new()),
            };
            Ok(VideoInfo {
                name,
                src: staged.to_string_lossy().into_owned(),
                format,
                size,
                duration,
                width,
                height,
                fps,
                has_audio,
                thumbs,
            })
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn vidtrim_export(
    app: AppHandle,
    src: String,
    start_sec: f64,
    end_sec: f64,
    mode: String,
    mute: bool,
    gif_fps: Option<u32>,
    gif_width: Option<u32>,
) -> Result<TrimOut, String> {
    let paths = app.state::<Paths>().inner().clone();
    let dir = work_dir(&app)?;
    if !["fast", "accurate", "gif"].contains(&mode.as_str()) {
        return Err("不支持的导出模式".into());
    }
    if !(start_sec.is_finite() && end_sec.is_finite() && end_sec > start_sec + 0.05) {
        return Err("剪辑区间太短，请至少选择 0.1 秒".into());
    }
    let gif_fps = gif_fps.unwrap_or(15).clamp(6, 24);
    let gif_width = gif_width.unwrap_or(720);
    tauri::async_runtime::spawn_blocking(move || {
        let t0 = Instant::now();
        let src_path = PathBuf::from(&src);
        if !src_path.is_file() || !inside(&paths.cache, &src_path) {
            return Err("视频文件已失效，请重新拖入".into());
        }
        let ext = if mode == "gif" { "gif" } else { "mp4" };
        let out = dir.join(format!("clip-{}.{ext}", now_ms()));

        #[cfg(target_os = "macos")]
        {
            if mode == "gif" {
                super::vidtrim_mac::trim_gif(&src_path, &out, start_sec, end_sec, gif_fps, gif_width)?;
            } else {
                super::vidtrim_mac::trim_mp4(&src_path, &out, start_sec, end_sec, mode == "accurate", mute)?;
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let ff = win_ffmpeg::find_ffmpeg(&paths).ok_or("请先点击「下载剪辑引擎」以启用视频导出")?;
            win_ffmpeg::trim(&ff, &src_path, &out, start_sec, end_sec, &mode, mute, gif_fps, gif_width)?;
        }

        let bytes = fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
        Ok(TrimOut {
            out: out.to_string_lossy().into_owned(),
            format: ext.to_ascii_uppercase(),
            bytes,
            duration: (end_sec - start_sec).max(0.1),
            ms: t0.elapsed().as_millis() as u64,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn vidtrim_save(app: AppHandle, file: String, name: String, start_sec: f64, end_sec: f64) -> Result<String, String> {
    let dir = work_dir(&app)?;
    let src = PathBuf::from(&file);
    if !src.is_file() || !inside(&dir, &src) {
        return Err("导出结果已失效，请重新剪辑".into());
    }
    let ext = src.extension().map(|e| e.to_string_lossy().into_owned()).unwrap_or_else(|| "mp4".into());
    let stem: String = name.chars().filter(|c| !matches!(c, '/' | ':' | '\\' | '*' | '?' | '"' | '<' | '>' | '|')).collect();
    let stem = if stem.trim().is_empty() { "视频".to_string() } else { stem };
    let suffix = format!("_{}-{}", format_mmss(start_sec), format_mmss(end_sec));
    let out_dir = app
        .path()
        .download_dir()
        .unwrap_or_else(|_| PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Downloads"));
    let mut dest = out_dir.join(format!("{stem}{suffix}.{ext}"));
    let mut k = 2;
    while dest.exists() {
        dest = out_dir.join(format!("{stem}{suffix} ({k}).{ext}"));
        k += 1;
    }
    fs::copy(&src, &dest).map_err(|e| format!("无法写入下载文件夹：{e}"))?;
    Ok(dest.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn vidtrim_copy(app: AppHandle, file: String) -> Result<(), String> {
    let dir = work_dir(&app)?;
    let p = PathBuf::from(&file);
    if !p.is_file() || !inside(&dir, &p) {
        return Err("导出结果已失效，请重新剪辑".into());
    }
    super::media_compat::copy_files(&app, vec![p])
}

#[tauri::command]
pub fn vidtrim_clear(app: AppHandle) -> Result<(), String> {
    clean_dir(&work_dir(&app)?, None);
    Ok(())
}

#[derive(Serialize)]
pub struct PastedMedia {
    /// "image" | "video"
    pub kind: &'static str,
    pub path: String,
    pub name: String,
}

const IMG_EXTS: [&str; 11] = ["png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "tif", "tiff", "bmp", "avif"];
const VID_EXTS: [&str; 5] = ["mp4", "mov", "m4v", "webm", "mkv"];

/// 统一媒体剪贴板读取：支持访达/资源管理器里复制的图片或视频文件，也支持截图/网页复制的位图。
#[tauri::command]
pub async fn media_paste(app: AppHandle) -> Result<PastedMedia, String> {
    let dir = app.state::<Paths>().cache.join("media-paste");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let p = super::media_compat::paste_image(&app, dir)
        .map_err(|_| "剪贴板里没有图片或视频文件（可先在访达/文件夹中复制文件，或直接截图）".to_string())?;
    let ext = p
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    let kind = if VID_EXTS.contains(&ext.as_str()) {
        "video"
    } else if IMG_EXTS.contains(&ext.as_str()) {
        "image"
    } else {
        return Err(format!("剪贴板中的文件（.{ext}）暂不支持作为图片或视频导入"));
    };
    let path_str = p.to_string_lossy().into_owned();
    let name = if path_str.contains("clipboard-") || path_str.contains("clip-") {
        "剪贴板图片".to_string()
    } else {
        stem_of(&p, None)
    };
    Ok(PastedMedia { kind, path: path_str, name })
}
