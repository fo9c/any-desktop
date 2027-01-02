//! 「工具」栏里两个图片小工具的后端：文字识别（ocr）、图片转换（imgconv）。
//!
//! 负担：点了才运行，没有常驻任务；全走 macOS 自带框架（Vision 认字、ImageIO 读写图），WebP 用已经打包的 libwebp。
//! 不联网、不下载模型。
//! 数据：每个工具一个工作目录 cache/<工具>/，只留当前这一张（原图副本 + 结果），换图或关掉就清空；卸载随数据目录删除。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use serde::Serialize;
use tauri::{AppHandle, Manager};

use super::storage::{now_ms, Paths};

const TOOLS: [&str; 2] = ["ocr", "imgconv"];

fn work_dir(app: &AppHandle, tool: &str) -> Result<PathBuf, String> {
    if !TOOLS.contains(&tool) {
        return Err("未知工具".into());
    }
    let d = app.state::<Paths>().cache.join(tool);
    fs::create_dir_all(&d).map_err(|e| e.to_string())?;
    Ok(d)
}

fn clean(dir: &Path, keep: Option<&Path>) {
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.flatten() {
            let p = e.path();
            if Some(p.as_path()) != keep {
                let _ = fs::remove_file(&p);
            }
        }
    }
}

fn inside(dir: &Path, p: &Path) -> bool {
    match (dir.canonicalize(), p.canonicalize()) {
        (Ok(d), Ok(p)) => p.starts_with(d),
        _ => false,
    }
}

/// 把原图放进工作目录（界面从这里读）；已经在里面（剪贴板图片、调参数重跑）就直接用。只清掉旧结果，不动这张原图。
fn stage(dir: &Path, path: &Path) -> Result<PathBuf, String> {
    if !path.is_file() {
        return Err("找不到这个文件".into());
    }
    if inside(dir, path) {
        let keep = path.canonicalize().map_err(|e| e.to_string())?;
        if let Ok(rd) = fs::read_dir(dir) {
            for e in rd.flatten() {
                let p = e.path();
                if p.canonicalize().ok().as_deref() != Some(keep.as_path()) {
                    let _ = fs::remove_file(&p);
                }
            }
        }
        return Ok(path.to_path_buf());
    }
    clean(dir, None);
    let ext = path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_else(|| "img".into());
    let p = dir.join(format!("input-{}.{ext}", now_ms()));
    fs::copy(path, &p).map_err(|e| format!("读不了这个文件：{e}"))?;
    Ok(p)
}

fn stem_of(path: &Path, name: Option<String>) -> String {
    name.filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "图片".into()))
}

fn size(p: &Path) -> u64 {
    fs::metadata(p).map(|m| m.len()).unwrap_or(0)
}

// ───────────────────────── 文字识别 ─────────────────────────

#[derive(Serialize, Clone)]
pub struct OcrLine {
    pub text: String,
    /// 归一化坐标，左上角为原点
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
    pub conf: f32,
}

#[derive(Serialize)]
pub struct OcrOut {
    pub name: String,
    pub src: String,
    pub width: usize,
    pub height: usize,
    pub lines: Vec<OcrLine>,
    pub ms: u64,
}

#[derive(Serialize)]
pub struct SilentOcrOut {
    pub available: bool,
    pub width: usize,
    pub height: usize,
    pub lines: Vec<OcrLine>,
    pub ms: u64,
}

/// 静默后台实况文本识别（用于看图灯箱自动划选复制）：
/// 直接原地读取图片，不改动 cache/ocr/ 工作区；Windows 尚未下载 OCR 引擎时静默返回 available: false，不报错、不打扰看图。
#[tauri::command]
pub async fn ocr_detect_silent(app: AppHandle, path: String) -> Result<SilentOcrOut, String> {
    let paths = app.state::<Paths>().inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let t0 = Instant::now();
        let p = PathBuf::from(&path);
        if !p.is_file() {
            return Ok(SilentOcrOut {
                available: false,
                width: 0,
                height: 0,
                lines: Vec::new(),
                ms: 0,
            });
        }
        #[cfg(target_os = "macos")]
        {
            let _ = &paths;
            match super::imgtool_mac::recognize(&p) {
                Ok((width, height, lines)) => Ok(SilentOcrOut {
                    available: true,
                    width,
                    height,
                    lines,
                    ms: t0.elapsed().as_millis() as u64,
                }),
                Err(_) => Ok(SilentOcrOut {
                    available: true,
                    width: 0,
                    height: 0,
                    lines: Vec::new(),
                    ms: t0.elapsed().as_millis() as u64,
                }),
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            if !super::ai_engine::compute_status(&paths).ocr_ready {
                return Ok(SilentOcrOut {
                    available: false,
                    width: 0,
                    height: 0,
                    lines: Vec::new(),
                    ms: 0,
                });
            }
            match super::ai_engine::ocr_recognize(&paths, &p) {
                Ok((width, height, lines)) => Ok(SilentOcrOut {
                    available: true,
                    width,
                    height,
                    lines,
                    ms: t0.elapsed().as_millis() as u64,
                }),
                Err(_) => Ok(SilentOcrOut {
                    available: true,
                    width: 0,
                    height: 0,
                    lines: Vec::new(),
                    ms: t0.elapsed().as_millis() as u64,
                }),
            }
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn ocr_run(app: AppHandle, path: String, name: Option<String>) -> Result<OcrOut, String> {
    let dir = work_dir(&app, "ocr")?;
    let paths = app.state::<Paths>().inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let t0 = Instant::now();
        let path = PathBuf::from(path);
        let name = stem_of(&path, name);
        let input = stage(&dir, &path)?;
        #[cfg(target_os = "macos")]
        {
            let _ = &paths;
            let (width, height, lines) = super::imgtool_mac::recognize(&input)?;
            Ok(OcrOut { name, src: input.to_string_lossy().into_owned(), width, height, lines, ms: t0.elapsed().as_millis() as u64 })
        }
        #[cfg(not(target_os = "macos"))]
        {
            let (width, height, lines) = super::ai_engine::ocr_recognize(&paths, &input)?;
            Ok(OcrOut { name, src: input.to_string_lossy().into_owned(), width, height, lines, ms: t0.elapsed().as_millis() as u64 })
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

// ───────────────────────── 图片转换 ─────────────────────────

#[derive(Serialize)]
pub struct ConvOut {
    pub name: String,
    pub src: String,
    pub src_format: String,
    pub src_bytes: u64,
    pub src_w: usize,
    pub src_h: usize,
    /// 动图只转第一帧
    pub frames: usize,
    pub out: String,
    pub format: String,
    pub bytes: u64,
    pub width: usize,
    pub height: usize,
    /// 原图带拍摄地点
    pub had_gps: bool,
    pub ms: u64,
}

/// format: jpg | png | webp | heic | avif；quality 0–100（png 忽略，webp 100 为无损）；max_side 0 = 原尺寸
#[tauri::command]
pub async fn imgconv_run(
    app: AppHandle,
    path: String,
    name: Option<String>,
    format: String,
    quality: u8,
    max_side: u32,
    keep_meta: bool,
) -> Result<ConvOut, String> {
    let dir = work_dir(&app, "imgconv")?;
    if !["jpg", "png", "webp", "heic", "avif"].contains(&format.as_str()) {
        return Err("不支持这种格式".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let t0 = Instant::now();
        let path = PathBuf::from(path);
        let name = stem_of(&path, name);
        let input = stage(&dir, &path)?;
        let out = dir.join(format!("out-{}.{format}", now_ms()));
        #[cfg(target_os = "macos")]
        {
            let info = super::imgtool_mac::convert(&input, &out, &format, quality.min(100), max_side as usize, keep_meta)?;
            Ok(ConvOut {
                name,
                src: input.to_string_lossy().into_owned(),
                src_format: info.src_format,
                src_bytes: size(&input),
                src_w: info.src_w,
                src_h: info.src_h,
                frames: info.frames,
                bytes: size(&out),
                out: out.to_string_lossy().into_owned(),
                format,
                width: info.w,
                height: info.h,
                had_gps: info.had_gps,
                ms: t0.elapsed().as_millis() as u64,
            })
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = keep_meta;
            let info = super::media_compat::convert_image(&input, &out, &format, quality.min(100) as u8, max_side as usize)?;
            Ok(ConvOut {
                name,
                src: input.to_string_lossy().into_owned(),
                src_format: info.src_format,
                src_bytes: size(&input),
                src_w: info.src_w,
                src_h: info.src_h,
                frames: info.frames,
                bytes: size(&out),
                out: out.to_string_lossy().into_owned(),
                format,
                width: info.w,
                height: info.h,
                had_gps: info.had_gps,
                ms: t0.elapsed().as_millis() as u64,
            })
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

// ───────────────────────── 共用：剪贴板、保存、复制、清空 ─────────────────────────

/// 从剪贴板取图：访达里复制的文件给原路径，截图 / 网页图片写进工作目录
#[tauri::command]
pub async fn imgtool_paste(app: AppHandle, tool: String) -> Result<String, String> {
    let dir = work_dir(&app, &tool)?;
    let p = super::media_compat::paste_image(&app, dir)?;
    Ok(p.to_string_lossy().into_owned())
}

fn result_file(app: &AppHandle, tool: &str, file: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(file);
    if !p.is_file() || !inside(&work_dir(app, tool)?, &p) {
        return Err("结果已失效，请重新处理".into());
    }
    Ok(p)
}

/// 保存到「下载」：原名_后缀.扩展名，重名加 (2)、(3)…
#[tauri::command]
pub fn imgtool_save(app: AppHandle, tool: String, file: String, name: String, suffix: String) -> Result<String, String> {
    let src = result_file(&app, &tool, &file)?;
    let ext = src.extension().map(|e| e.to_string_lossy().into_owned()).unwrap_or_else(|| "png".into());
    let clean_name = |s: &str| s.chars().filter(|c| !matches!(c, '/' | ':' | '\\')).collect::<String>();
    let stem = clean_name(&name);
    let stem = if stem.trim().is_empty() { "图片".to_string() } else { stem };
    let suffix = clean_name(&suffix);
    let out = app.path().download_dir().unwrap_or_else(|_| PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Downloads"));
    let mut dest = out.join(format!("{stem}{suffix}.{ext}"));
    let mut k = 2;
    while dest.exists() {
        dest = out.join(format!("{stem}{suffix} ({k}).{ext}"));
        k += 1;
    }
    fs::copy(&src, &dest).map_err(|e| format!("无法写入下载文件夹：{e}"))?;
    Ok(dest.to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn imgtool_copy(app: AppHandle, tool: String, file: String) -> Result<(), String> {
    let p = result_file(&app, &tool, &file)?;
    super::media_compat::copy_files(&app, vec![p])
}

#[tauri::command]
pub fn imgtool_clear(app: AppHandle, tool: String) -> Result<(), String> {
    clean(&work_dir(&app, &tool)?, None);
    Ok(())
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    /// IMG_SRC=/path/a.png cargo test --lib imgtool::tests -- --ignored --nocapture
    #[test]
    #[ignore]
    fn run_file() {
        let src = std::env::var("IMG_SRC").unwrap();
        let (w, h, lines) = super::super::imgtool_mac::recognize(src.as_ref()).unwrap();
        println!("{w}x{h} {} 行", lines.len());
        for l in lines.iter().take(12) {
            println!("{:.2} [{:.3},{:.3},{:.3},{:.3}] {}", l.conf, l.x, l.y, l.w, l.h, l.text);
        }
        let dir = std::env::temp_dir().join("imgconv-test");
        let _ = std::fs::create_dir_all(&dir);
        for f in ["jpg", "png", "webp", "heic", "avif"] {
            let out = dir.join(format!("o.{f}"));
            let i = super::super::imgtool_mac::convert(src.as_ref(), &out, f, 80, 1024, false).unwrap();
            println!("{f}: {}x{} → {}x{} {}B src={}", i.src_w, i.src_h, i.w, i.h, std::fs::metadata(&out).unwrap().len(), i.src_format);
        }
    }
}
