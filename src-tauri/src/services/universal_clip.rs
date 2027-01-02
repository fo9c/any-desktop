//! 跨端无感通用剪贴板（Mac ↔ Windows）：
//! - 严格只同步「文字（含网址/链接）」与「图片（截图/复制的位图）」，绝不同步文件；
//! - 空闲时仅读取系统 O(1) 剪贴板序列号（macOS NSPasteboard.changeCount / Windows GetClipboardSequenceNumber），
//!   不加锁、不抢占系统剪贴板、几乎零 CPU 开销；
//! - 收到对端同步内容后直接替换本机系统剪贴板，并通过 SHA-256 哈希 + 序列号双保险彻底防止回环。

use std::borrow::Cow;
use std::io::Cursor;

use image::{DynamicImage, ImageFormat, RgbaImage};
use sha2::{Digest, Sha256};

/// 通用剪贴板文本上限（512 KB）
pub const MAX_CLIP_TEXT_BYTES: usize = 512 * 1024;
/// 通用剪贴板图片 PNG 编码上限（12 MB，足够覆盖 4K 高清截图）
pub const MAX_CLIP_IMAGE_PNG_BYTES: usize = 12 * 1024 * 1024;
/// 剪贴板原始 RGBA 内存上限（防止超大位图占满内存）
const MAX_CLIP_RAW_RGBA_BYTES: usize = 48 * 1024 * 1024;

#[derive(Clone, Debug)]
pub struct LocalClipPayload {
    /// "text" | "image"
    pub kind: String,
    /// UTF-8 字节（text）或 PNG 字节（image）
    pub data: Vec<u8>,
    /// 去重与防回环 SHA-256（hex）
    pub hash: String,
    /// 用于界面轻提示的短摘要
    pub preview: String,
}

pub fn clip_hash(kind: &str, data: &[u8]) -> String {
    let mut h = Sha256::new();
    h.update(kind.as_bytes());
    h.update(b":");
    h.update(data);
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

pub fn text_preview(text: &str) -> String {
    let one_line: String = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let mut out: String = one_line.chars().take(40).collect();
    if one_line.chars().count() > 40 {
        out.push('…');
    }
    if out.is_empty() {
        "文本".into()
    } else {
        out
    }
}

/// 读取操作系统剪贴板变更序号（O(1)，不打开剪贴板、不阻塞其他软件）。
pub fn os_clipboard_seq() -> u64 {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::NSPasteboard;
        let pb = NSPasteboard::generalPasteboard();
        pb.changeCount() as u64
    }
    #[cfg(target_os = "windows")]
    {
        #[link(name = "user32")]
        extern "system" {
            fn GetClipboardSequenceNumber() -> u32;
        }
        unsafe { GetClipboardSequenceNumber() as u64 }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        0
    }
}

/// 检测剪贴板当前是否包含文件（访达 / 资源管理器复制的文件）。
/// 通用剪贴板严格忽略文件，防止误把文件名文本或文件图标同步过去。
pub fn clipboard_has_files() -> bool {
    #[cfg(target_os = "macos")]
    {
        use objc2_app_kit::{NSPasteboard, NSPasteboardTypeFileURL};
        let pb = NSPasteboard::generalPasteboard();
        unsafe { pb.stringForType(NSPasteboardTypeFileURL).is_some() }
    }
    #[cfg(target_os = "windows")]
    {
        const CF_HDROP: u32 = 15;
        #[link(name = "user32")]
        extern "system" {
            fn IsClipboardFormatAvailable(format: u32) -> i32;
        }
        unsafe { IsClipboardFormatAvailable(CF_HDROP) != 0 }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        false
    }
}

/// 读取当前本机剪贴板中的文本（含网址）或图片；若是文件、空内容或超大内容则返回 None。
pub fn read_local_clipboard() -> Option<LocalClipPayload> {
    if clipboard_has_files() {
        return None;
    }
    let mut cb = arboard::Clipboard::new().ok()?;

    // 1. 优先文本（网址、验证码、文字片段）
    if let Ok(text) = cb.get_text() {
        if !text.is_empty() && !text.trim().is_empty() && text.len() <= MAX_CLIP_TEXT_BYTES {
            let data = text.as_bytes().to_vec();
            let hash = clip_hash("text", &data);
            let preview = text_preview(&text);
            return Some(LocalClipPayload {
                kind: "text".into(),
                data,
                hash,
                preview,
            });
        }
    }

    // 2. 图片（截图或浏览器/应用内复制的位图）
    if let Ok(img) = cb.get_image() {
        let w = img.width;
        let h = img.height;
        if w > 0 && h > 0 && img.bytes.len() <= MAX_CLIP_RAW_RGBA_BYTES {
            if let Some(rgba) = RgbaImage::from_raw(w as u32, h as u32, img.bytes.into_owned()) {
                let mut png_bytes = Vec::new();
                if DynamicImage::ImageRgba8(rgba)
                    .write_to(&mut Cursor::new(&mut png_bytes), ImageFormat::Png)
                    .is_ok()
                    && !png_bytes.is_empty()
                    && png_bytes.len() <= MAX_CLIP_IMAGE_PNG_BYTES
                {
                    let hash = clip_hash("image", &png_bytes);
                    return Some(LocalClipPayload {
                        kind: "image".into(),
                        data: png_bytes,
                        hash,
                        preview: format!("图片 {w}×{h}"),
                    });
                }
            }
        }
    }

    None
}

/// 将远端同步过来的文字或图片直接写入本机系统剪贴板（替换当前内容）。
pub fn apply_remote_clipboard(kind: &str, data: &[u8]) -> Result<(), String> {
    let mut cb = arboard::Clipboard::new().map_err(|e| format!("无法访问系统剪贴板：{e}"))?;
    match kind {
        "text" => {
            if data.len() > MAX_CLIP_TEXT_BYTES {
                return Err("剪贴板文本过大".into());
            }
            let text = std::str::from_utf8(data).map_err(|_| "剪贴板文本编码无效".to_string())?;
            cb.set_text(text.to_string())
                .map_err(|e| format!("写入系统剪贴板文本失败：{e}"))?;
            Ok(())
        }
        "image" => {
            if data.is_empty() || data.len() > MAX_CLIP_IMAGE_PNG_BYTES {
                return Err("剪贴板图片大小超限".into());
            }
            let img = image::load_from_memory_with_format(data, ImageFormat::Png)
                .or_else(|_| image::load_from_memory(data))
                .map_err(|e| format!("解码同步图片失败：{e}"))?
                .to_rgba8();
            let (w, h) = img.dimensions();
            cb.set_image(arboard::ImageData {
                width: w as usize,
                height: h as usize,
                bytes: Cow::Owned(img.into_raw()),
            })
            .map_err(|e| format!("写入系统剪贴板图片失败：{e}"))?;
            Ok(())
        }
        _ => Err("不支持的通用剪贴板类型".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clip_hash_distinguishes_kind_and_content() {
        let h1 = clip_hash("text", b"https://example.com");
        let h2 = clip_hash("image", b"https://example.com");
        let h3 = clip_hash("text", b"https://example.com");
        assert_ne!(h1, h2);
        assert_eq!(h1, h3);
    }

    #[test]
    fn text_preview_normalizes_whitespace_and_truncates() {
        assert_eq!(text_preview("  https://github.com/fo9c/any-desktop \n "), "https://github.com/fo9c/any-desktop");
        let long = "a".repeat(60);
        let p = text_preview(&long);
        assert_eq!(p.chars().count(), 41);
        assert!(p.ends_with('…'));
    }
}
