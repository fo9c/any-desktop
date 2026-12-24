//! 跨平台媒体、图像与 Windows 剪贴板适配层。
//!
//! - macOS 仍优先使用系统原生框架（AVFoundation / Vision / ImageIO / NSPasteboard）；
//! - Windows / Linux 通过本模块提供对等能力：Annie 图片附件、图片格式转换、封面 3×3 取色、
//!   剪贴板读图与复制文件。

use std::io::Cursor;
use std::path::{Path, PathBuf};

use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView, ImageFormat};

#[derive(Debug)]
pub struct ConvertInfo {
    pub src_format: String,
    pub src_w: usize,
    pub src_h: usize,
    pub frames: usize,
    pub w: usize,
    pub h: usize,
    pub had_gps: bool,
}

fn format_label(path: &Path, fmt: Option<ImageFormat>) -> String {
    match fmt {
        Some(ImageFormat::Jpeg) => "JPEG".into(),
        Some(ImageFormat::Png) => "PNG".into(),
        Some(ImageFormat::WebP) => "WebP".into(),
        Some(ImageFormat::Gif) => "GIF".into(),
        Some(ImageFormat::Bmp) => "BMP".into(),
        _ => path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_uppercase())
            .unwrap_or_else(|| "IMG".into()),
    }
}

fn resize_if_needed(img: DynamicImage, max_side: u32) -> DynamicImage {
    if max_side == 0 {
        return img;
    }
    let (w, h) = img.dimensions();
    if w <= max_side && h <= max_side {
        return img;
    }
    img.resize(max_side, max_side, FilterType::Lanczos3)
}

/// Annie 附件：把图片缩放到最大边并编成 JPEG（跨平台）。
pub fn image_to_jpeg(path: &Path, max_side: usize, quality: u8) -> Result<(Vec<u8>, usize, usize), String> {
    let img = image::open(path).map_err(|_| "读不出这张图片".to_string())?;
    let resized = resize_if_needed(img, max_side as u32);
    let (w, h) = resized.dimensions();
    let rgb = resized.to_rgb8();
    let mut out = Cursor::new(Vec::new());
    let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality.clamp(1, 100));
    enc.encode_image(&rgb).map_err(|e| format!("图片压缩失败：{e}"))?;
    Ok((out.into_inner(), w as usize, h as usize))
}

/// 图片格式转换（跨平台支持 jpg / png / webp）。
pub fn convert_image(input: &Path, out: &Path, format: &str, quality: u8, max_side: usize) -> Result<ConvertInfo, String> {
    let guessed = image::ImageReader::open(input)
        .ok()
        .and_then(|r| r.with_guessed_format().ok())
        .and_then(|r| r.format());
    let img = image::open(input).map_err(|e| format!("无法打开图片：{e}"))?;
    let (src_w, src_h) = img.dimensions();
    let resized = resize_if_needed(img, max_side as u32);
    let (w, h) = resized.dimensions();

    match format {
        "jpg" => {
            let rgb = resized.to_rgb8();
            let mut f = std::fs::File::create(out).map_err(|e| format!("无法写入输出文件：{e}"))?;
            let mut enc = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut f, quality.clamp(1, 100));
            enc.encode_image(&rgb).map_err(|e| format!("JPEG 编码失败：{e}"))?;
        }
        "png" => {
            resized.save_with_format(out, ImageFormat::Png).map_err(|e| format!("PNG 保存失败：{e}"))?;
        }
        "webp" => {
            resized.save_with_format(out, ImageFormat::WebP).map_err(|e| format!("WebP 保存失败：{e}"))?;
        }
        "heic" | "avif" => {
            return Err(format!("Windows 暂不支持导出 {} 格式，请选择 jpg / png / webp", format.to_uppercase()));
        }
        _ => return Err("不支持的输出格式".into()),
    }

    Ok(ConvertInfo {
        src_format: format_label(input, guessed),
        src_w: src_w as usize,
        src_h: src_h as usize,
        frames: 1,
        w: w as usize,
        h: h as usize,
        had_gps: false,
    })
}

/// 封面 3×3 区域平均色（行优先），与 collector_mac::palette 同结构，用于氛围光。
pub fn palette_rgb(path: &Path) -> Option<Vec<[u8; 3]>> {
    const N: u32 = 12;
    let img = image::open(path).ok()?.resize_exact(N, N, FilterType::Triangle).to_rgb8();
    let mut colors = Vec::with_capacity(9);
    for gy in 0..3 {
        for gx in 0..3 {
            let mut sum = [0u32; 3];
            for y in (gy * 4)..((gy + 1) * 4) {
                for x in (gx * 4)..((gx + 1) * 4) {
                    let p = img.get_pixel(x, y).0;
                    sum[0] += p[0] as u32;
                    sum[1] += p[1] as u32;
                    sum[2] += p[2] as u32;
                }
            }
            colors.push([(sum[0] / 16) as u8, (sum[1] / 16) as u8, (sum[2] / 16) as u8]);
        }
    }
    Some(colors)
}

/// 从系统剪贴板读取图片（截图/网页复制的位图），写入 dir 并返回文件路径。
pub fn read_clipboard_image(dir: &Path) -> Result<PathBuf, String> {
    let mut cb = arboard::Clipboard::new().map_err(|e| format!("无法访问剪贴板：{e}"))?;
    let img = cb.get_image().map_err(|_| "剪贴板里没有图片".to_string())?;
    let rgba = image::RgbaImage::from_raw(img.width as u32, img.height as u32, img.bytes.into_owned())
        .ok_or_else(|| "剪贴板图片格式无效".to_string())?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let dest = dir.join(format!("clip-{}.png", super::storage::now_ms()));
    DynamicImage::ImageRgba8(rgba)
        .save_with_format(&dest, ImageFormat::Png)
        .map_err(|e| format!("保存剪贴板图片失败：{e}"))?;
    Ok(dest)
}

/// 跨平台把文件（及单个图片）复制到系统剪贴板。
#[cfg(target_os = "windows")]
pub fn copy_files_win(paths: &[PathBuf]) -> Result<(), String> {
    if paths.is_empty() {
        return Ok(());
    }
    let quoted: Vec<String> = paths
        .iter()
        .map(|p| format!("'{}'", p.to_string_lossy().replace('\'', "''")))
        .collect();
    let script = format!("Set-Clipboard -Path @({})", quoted.join(", "));
    let status = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", &script])
        .status()
        .map_err(|e| format!("复制文件失败：{e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err("复制文件到剪贴板失败".into())
    }
}

/// 读取 Windows 剪贴板中复制的文件列表（CF_HDROP）。
#[cfg(target_os = "windows")]
pub fn read_clipboard_files_win() -> Vec<PathBuf> {
    let out = std::process::Command::new("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-WindowStyle",
            "Hidden",
            "-Command",
            "Get-Clipboard -Format FileDropList | ForEach-Object { $_.FullName }",
        ])
        .output();
    let Ok(out) = out else { return Vec::new() };
    if !out.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .map(|l| PathBuf::from(l.trim()))
        .filter(|p| p.is_file())
        .collect()
}

/// 跨平台封面 3×3 取色（macOS 用系统 CoreGraphics，其他平台用纯 Rust image）。
pub fn palette(path: &Path) -> Option<Vec<[u8; 3]>> {
    #[cfg(target_os = "macos")]
    {
        super::collector_mac::palette(path)
    }
    #[cfg(not(target_os = "macos"))]
    {
        palette_rgb(path)
    }
}

/// 跨平台复制文件到系统剪贴板。
pub fn copy_files(app: &tauri::AppHandle, paths: Vec<PathBuf>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(super::collector_mac::copy_files(&paths));
        })
        .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }
    #[cfg(target_os = "windows")]
    {
        let _ = app;
        copy_files_win(&paths)
    }
    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        let _ = (app, paths);
        Ok(())
    }
}

/// 跨平台把图片复制到系统剪贴板（微信/QQ/浏览器可直接粘贴出图）。
pub fn copy_image(app: &tauri::AppHandle, path: PathBuf) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        copy_files(app, vec![path])
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        if let Ok(img) = image::open(&path) {
            let rgba = img.to_rgba8();
            let (w, h) = rgba.dimensions();
            if let Ok(mut cb) = arboard::Clipboard::new() {
                let data = arboard::ImageData {
                    width: w as usize,
                    height: h as usize,
                    bytes: std::borrow::Cow::Owned(rgba.into_raw()),
                };
                if cb.set_image(data).is_ok() {
                    return Ok(());
                }
            }
        }
        #[cfg(target_os = "windows")]
        {
            return copy_files_win(&[path]);
        }
        #[cfg(not(target_os = "windows"))]
        {
            Err("无法复制图片到剪贴板".into())
        }
    }
}

/// 跨平台从系统剪贴板读图（支持文件复制与截图位图）。
pub fn paste_image(app: &tauri::AppHandle, dir: PathBuf) -> Result<PathBuf, String> {
    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = std::sync::mpsc::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(super::matte_mac::read_pasteboard(&dir));
        })
        .map_err(|e| e.to_string())?;
        rx.recv().map_err(|e| e.to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
        #[cfg(target_os = "windows")]
        {
            let files = read_clipboard_files_win();
            if let Some(first) = files.into_iter().next() {
                return Ok(first);
            }
        }
        read_clipboard_image(&dir)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn image_convert_jpeg_and_palette_work() {
        let dir = std::env::temp_dir().join(format!("any-media-compat-{}", super::super::storage::now_ms()));
        std::fs::create_dir_all(&dir).unwrap();
        let src = dir.join("sample.png");
        let mut rgba = image::RgbaImage::new(24, 12);
        for p in rgba.pixels_mut() {
            *p = image::Rgba([40, 130, 220, 255]);
        }
        rgba.save(&src).unwrap();

        let (jpeg, w, h) = image_to_jpeg(&src, 12, 85).unwrap();
        assert!(!jpeg.is_empty());
        assert_eq!((w, h), (12, 6));

        let out_webp = dir.join("out.webp");
        let info = convert_image(&src, &out_webp, "webp", 85, 0).unwrap();
        assert_eq!(info.src_format, "PNG");
        assert_eq!((info.w, info.h), (24, 12));
        assert!(out_webp.exists());

        let pal = palette_rgb(&src).unwrap();
        assert_eq!(pal.len(), 9);
        assert_eq!(pal[0], [40, 130, 220]);

        let _ = std::fs::remove_dir_all(&dir);
    }
}
