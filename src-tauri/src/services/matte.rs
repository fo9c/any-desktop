//! 「工具 → 抠图」：图片、GIF、动态 WebP 去背景。点了才跑，跑完就释放，不常驻。
//!
//! 数据：只用 cache/matte/ 一个目录，放当前这一张的原图副本和结果；每处理一张新图就清空，所以永远只占一张图的空间。
//! 保存时复制到「下载」，文件名是「原名_抠图.png / .webp / .gif」。卸载时随数据目录一起删除。

use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

use serde::Serialize;
use tauri::{AppHandle, Manager};

use super::matte_core::{self as core, Bg};
use super::storage::{now_ms, Paths};

/// 单张图最长边上限（Vision 和内存都扛得住）
const STILL_MAX: usize = 4096;
/// 动图最长边上限：超过就等比缩小，避免几百帧大图占满内存
const ANIM_MAX: usize = 1280;
const MAX_FRAMES: usize = 600;

#[derive(Serialize, Clone)]
pub struct MatteOut {
    /// 原文件名（不含扩展名），保存时拼「_抠图」
    pub name: String,
    /// 原图副本（界面对比用）
    pub src: String,
    /// 主结果：单张图是 PNG，动图是 WebP（边缘半透明）
    pub out: String,
    pub bytes: u64,
    /// 动图另出一份 GIF（只有全透明 / 不透明两档）
    pub gif: Option<String>,
    pub gif_bytes: Option<u64>,
    /// 动图的对比预览：原图在上、抠图在下拼成一张。界面两边用同一个文件各显示一半，
    /// 浏览器对同一张动图只走一个时钟，两边永远同一帧（两个文件各自播放会错开，切走应用再回来更明显）
    pub preview: Option<String>,
    pub width: usize,
    pub height: usize,
    pub frames: usize,
    /// "solid" 纯色底 | "smart" 智能识别
    pub method: String,
    /// 方法是自动判断的（用户没手动指定）
    pub auto: bool,
    /// 纯色底时识别出的背景色
    pub bg: Option<[u8; 3]>,
    /// 智能识别时没认出主体、整帧透明的帧数
    pub empty: usize,
    pub ms: u64,
}

fn work_dir(app: &AppHandle) -> PathBuf {
    app.state::<Paths>().cache.join("matte")
}

fn downloads_dir(app: &AppHandle) -> PathBuf {
    app.path().download_dir().unwrap_or_else(|_| PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Downloads"))
}

/// 清空工作目录，只留 `keep`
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

/// 处理一张图。`method` 为空时自动判断：边框是一种颜色 → 纯色底，否则 → 智能识别。
#[tauri::command]
pub async fn matte_run(app: AppHandle, path: String, method: Option<String>, name: Option<String>) -> Result<MatteOut, String> {
    let dir = work_dir(&app);
    let paths = app.state::<Paths>().inner().clone();
    tauri::async_runtime::spawn_blocking(move || run(&paths, &dir, Path::new(&path), method.as_deref(), name))
        .await
        .map_err(|e| e.to_string())?
}

fn run(paths: &Paths, dir: &Path, path: &Path, method: Option<&str>, name: Option<String>) -> Result<MatteOut, String> {
    let t0 = Instant::now();
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    if !path.is_file() {
        return Err("找不到这个文件".into());
    }
    let name = name
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "图片".into()));
    // 原图放进工作目录（界面从这里读），已经在里面（换方法重跑、剪贴板图片）就直接用
    let input = if inside(dir, path) {
        clean(dir, Some(path));
        path.to_path_buf()
    } else {
        clean(dir, None);
        let ext = path.extension().map(|e| e.to_string_lossy().to_ascii_lowercase()).unwrap_or_else(|| "img".into());
        let p = dir.join(format!("input-{}.{ext}", now_ms()));
        fs::copy(path, &p).map_err(|e| format!("读不了这个文件：{e}"))?;
        p
    };
    process(paths, dir, &input, method, name, t0)
}

#[cfg(target_os = "macos")]
fn process(_paths: &Paths, dir: &Path, input: &Path, method: Option<&str>, name: String, t0: Instant) -> Result<MatteOut, String> {
    use super::matte_mac::{vision_mask, write_png, GifWriter, Source};

    let src = Source::open(input, STILL_MAX, ANIM_MAX, MAX_FRAMES)?;
    let (w, h, n) = (src.w, src.h, src.frames());

    // 判断方法：最多均匀取 12 帧看边框
    let sample: Vec<Vec<u8>> = {
        let picks: Vec<usize> = if n <= 12 { (0..n).collect() } else { (0..12).map(|i| i * (n - 1) / 11).collect() };
        picks.into_iter().map(|i| src.frame(i).map(|f| f.0)).collect::<Result<_, _>>()?
    };
    let refs: Vec<&[u8]> = sample.iter().map(|v| v.as_slice()).collect();
    let auto = method.is_none();
    let bg: Option<Bg> = match method {
        Some("smart") => None,
        // 手动指定纯色底：取边框最多的那种颜色，不要求占比
        Some("solid") => Some(core::detect_bg(&refs, w, h, 0.0).ok_or("这张图看不出背景颜色")?),
        _ => core::detect_bg(&refs, w, h, 0.55),
    };
    drop(sample);

    let stamp = now_ms();
    let mut empty = 0;
    // 返回（原图像素，抠图结果）
    let matte = |i: usize, empty: &mut usize| -> Result<(Vec<u8>, Vec<u8>), String> {
        let (px, img) = src.frame(i)?;
        let out = match bg {
            Some(bg) => core::solid(&px, w, h, bg),
            None => match vision_mask(&img, w, h)? {
                Some(mask) => core::apply_mask(&px, &mask),
                None => {
                    *empty += 1;
                    vec![0u8; w * h * 4]
                }
            },
        };
        Ok((px, out))
    };

    let (out, gif, preview) = if n == 1 {
        let out = dir.join(format!("out-{stamp}.png"));
        let (_, rgba) = matte(0, &mut empty)?;
        write_png(&out, &rgba, w, h)?;
        (out, None, None)
    } else {
        use webp_animation::{Encoder, EncoderOptions, EncodingConfig, EncodingType};
        // 插画无损（平涂色块压得很小），照片有损 88（无损会非常大）
        let cfg = if bg.is_some() {
            EncodingConfig { encoding_type: EncodingType::Lossless, quality: 50.0, method: 4 }
        } else {
            EncodingConfig::new_lossy(88.0)
        };
        let mut enc = Encoder::new_with_options((w as u32, h as u32), EncoderOptions { encoding_config: Some(cfg), ..Default::default() })
            .map_err(|e| format!("无法创建 WebP：{e:?}"))?;
        let mut pcfg = EncodingConfig::new_lossy(80.0);
        pcfg.method = 1;
        let mut penc = Encoder::new_with_options((w as u32, 2 * h as u32), EncoderOptions { encoding_config: Some(pcfg), ..Default::default() })
            .map_err(|e| format!("无法创建 WebP：{e:?}"))?;
        let mut pair = vec![0u8; w * h * 8];
        let gif_path = dir.join(format!("out-{stamp}.gif"));
        let gw = GifWriter::new(&gif_path, n)?;
        let mut ts = 0f64;
        for i in 0..n {
            let (px, rgba) = matte(i, &mut empty)?;
            pair[..w * h * 4].copy_from_slice(&px);
            pair[w * h * 4..].copy_from_slice(&rgba);
            penc.add_frame(&pair, ts.round() as i32).map_err(|e| format!("WebP 写入失败：{e:?}"))?;
            enc.add_frame(&rgba, ts.round() as i32).map_err(|e| format!("WebP 写入失败：{e:?}"))?;
            gw.add(&rgba, w, h, src.delays[i])?;
            ts += src.delays[i] * 1000.0;
        }
        let data = enc.finalize(ts.round() as i32).map_err(|e| format!("WebP 写入失败：{e:?}"))?;
        let out = dir.join(format!("out-{stamp}.webp"));
        fs::write(&out, &*data).map_err(|e| e.to_string())?;
        gw.finish()?;
        let pv = dir.join(format!("preview-{stamp}.webp"));
        let pdata = penc.finalize(ts.round() as i32).map_err(|e| format!("WebP 写入失败：{e:?}"))?;
        fs::write(&pv, &*pdata).map_err(|e| e.to_string())?;
        (out, Some(gif_path), Some(pv.to_string_lossy().into_owned()))
    };

    let size = |p: &Path| fs::metadata(p).map(|m| m.len()).unwrap_or(0);
    Ok(MatteOut {
        name,
        src: input.to_string_lossy().into_owned(),
        bytes: size(&out),
        out: out.to_string_lossy().into_owned(),
        gif_bytes: gif.as_deref().map(size),
        gif: gif.map(|p| p.to_string_lossy().into_owned()),
        preview,
        width: w,
        height: h,
        frames: n,
        method: if bg.is_some() { "solid" } else { "smart" }.into(),
        auto,
        bg: bg.map(|b| b.color),
        empty,
        ms: t0.elapsed().as_millis() as u64,
    })
}

#[cfg(not(target_os = "macos"))]
fn process(paths: &Paths, dir: &Path, input: &Path, method: Option<&str>, name: String, t0: Instant) -> Result<MatteOut, String> {
    use image::imageops::FilterType;
    use image::{DynamicImage, GenericImageView, ImageFormat, RgbaImage};

    let mut img = image::open(input).map_err(|e| format!("无法打开图片：{e}"))?;
    let (ow, oh) = img.dimensions();
    if ow as usize > STILL_MAX || oh as usize > STILL_MAX {
        img = img.resize(STILL_MAX as u32, STILL_MAX as u32, FilterType::Lanczos3);
    }
    let rgba = img.to_rgba8();
    let (w, h) = (rgba.width() as usize, rgba.height() as usize);
    let px = rgba.into_raw();

    let refs: Vec<&[u8]> = vec![px.as_slice()];
    let auto = method.is_none();
    let bg: Option<Bg> = match method {
        Some("smart") => None,
        Some("solid") => Some(core::detect_bg(&refs, w, h, 0.0).ok_or("这张图看不出背景颜色")?),
        _ => core::detect_bg(&refs, w, h, 0.55),
    };

    let mut empty = 0usize;
    let out_rgba = match bg {
        Some(bg) => core::solid(&px, w, h, bg),
        None => match super::ai_engine::rmbg_mask(paths, &px, w, h)? {
            Some(mask) => {
                let mask_f32: Vec<f32> = mask.into_iter().map(|v| v as f32 / 255.0).collect();
                core::apply_mask(&px, &mask_f32)
            }
            None => {
                empty = 1;
                vec![0u8; w * h * 4]
            }
        },
    };

    let stamp = now_ms();
    let out = dir.join(format!("out-{stamp}.png"));
    let out_img = RgbaImage::from_raw(w as u32, h as u32, out_rgba).ok_or("生成结果图失败")?;
    DynamicImage::ImageRgba8(out_img)
        .save_with_format(&out, ImageFormat::Png)
        .map_err(|e| format!("保存 PNG 失败：{e}"))?;

    let bytes = fs::metadata(&out).map(|m| m.len()).unwrap_or(0);
    Ok(MatteOut {
        name,
        src: input.to_string_lossy().into_owned(),
        bytes,
        out: out.to_string_lossy().into_owned(),
        gif: None,
        gif_bytes: None,
        preview: None,
        width: w,
        height: h,
        frames: 1,
        method: if bg.is_some() { "solid" } else { "smart" }.into(),
        auto,
        bg: bg.map(|b| b.color),
        empty,
        ms: t0.elapsed().as_millis() as u64,
    })
}

/// 从剪贴板取图：访达里复制的文件给原路径，截图 / 网页图片写进工作目录。返回路径，再交给 matte_run。
#[tauri::command]
pub async fn matte_paste(app: AppHandle) -> Result<String, String> {
    let dir = work_dir(&app);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let p = super::media_compat::paste_image(&app, dir)?;
    Ok(p.to_string_lossy().into_owned())
}

/// 结果文件必须在工作目录里（防止界面传别的路径进来）
fn result_file(app: &AppHandle, file: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(file);
    if !p.is_file() || !inside(&work_dir(app), &p) {
        return Err("结果已失效，请重新抠图".into());
    }
    Ok(p)
}

/// 保存到「下载」：原名_抠图.扩展名，重名加 (2)、(3)…
#[tauri::command]
pub fn matte_save(app: AppHandle, file: String, name: String) -> Result<String, String> {
    let src = result_file(&app, &file)?;
    let ext = src.extension().map(|e| e.to_string_lossy().into_owned()).unwrap_or_else(|| "png".into());
    let stem: String = name.chars().filter(|c| !matches!(c, '/' | ':' | '\\')).collect();
    let stem = if stem.trim().is_empty() { "图片".to_string() } else { stem };
    let out = downloads_dir(&app);
    let mut dest = out.join(format!("{stem}_抠图.{ext}"));
    let mut k = 2;
    while dest.exists() {
        dest = out.join(format!("{stem}_抠图 ({k}).{ext}"));
        k += 1;
    }
    fs::copy(&src, &dest).map_err(|e| format!("无法写入下载文件夹：{e}"))?;
    Ok(dest.to_string_lossy().into_owned())
}

/// 复制到剪贴板（文件 + 图片数据，能直接粘贴）
#[tauri::command]
pub async fn matte_copy(app: AppHandle, file: String) -> Result<(), String> {
    let p = result_file(&app, &file)?;
    super::media_compat::copy_files(&app, vec![p])
}

/// 关掉结果时清空工作目录
#[tauri::command]
pub fn matte_clear(app: AppHandle) {
    clean(&work_dir(&app), None);
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    /// MATTE_SRC=/path/a.gif cargo test --lib matte::tests -- --ignored --nocapture
    #[test]
    #[ignore]
    fn run_file() {
        let src = std::env::var("MATTE_SRC").unwrap();
        let dir = std::env::temp_dir().join("matte-test");
        let _ = std::fs::remove_dir_all(&dir);
        let paths = super::Paths::new(dir.clone());
        let r = super::run(&paths, &dir, src.as_ref(), std::env::var("MATTE_METHOD").ok().as_deref(), None).unwrap();
        println!(
            "{} {}x{} {}帧 {}ms bg={:?} empty={} out={} ({}B) gif={:?}",
            r.method, r.width, r.height, r.frames, r.ms, r.bg, r.empty, r.out, r.bytes, r.gif_bytes
        );
    }
}
