//! 快速问答附件用到的 macOS 系统能力（全在内存里做，不写盘）：
//! - 图片：ImageIO 读（含 HEIC，按 EXIF 方向摆正）→ 长边缩到 ≤2048 → 白底 → JPEG 0.85。
//! - PDF：PDFKit 抽文字。

use std::path::Path;

use objc2::AllocAnyThread;
use objc2_core_foundation::{CFData, CFDictionary, CFMutableData, CFNumber, CFString, CFType, CFURL};
use objc2_foundation::{NSString, NSURL};
use objc2_image_io::{
    kCGImageDestinationLossyCompressionQuality, kCGImagePropertyPixelHeight, kCGImagePropertyPixelWidth,
    kCGImageSourceCreateThumbnailFromImageAlways, kCGImageSourceCreateThumbnailWithTransform, kCGImageSourceThumbnailMaxPixelSize,
    CGImageDestination, CGImageSource,
};
use objc2_pdf_kit::PDFDocument;

/// 返回 (JPEG 字节, 宽, 高)
pub fn image_to_jpeg(path: &Path, max_side: usize, quality: f64) -> Result<(Vec<u8>, usize, usize), String> {
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};
    use objc2_core_graphics::{CGBitmapContextCreate, CGBitmapContextCreateImage, CGColorSpace, CGContext, CGImageAlphaInfo};
    const BAD: &str = "读不出这张图片";
    unsafe {
        let url = CFURL::from_file_path(path).ok_or("文件路径无效")?;
        let src = CGImageSource::with_url(&url, None).ok_or(BAD)?;
        if src.count() == 0 {
            return Err(BAD.into());
        }
        // 原图像素尺寸：小图不放大
        let props = src.properties_at_index(0, None).ok_or(BAD)?;
        let props: &CFDictionary<CFString, CFNumber> = props.cast_unchecked();
        let dim = |k: &CFString| props.get(k).and_then(|n| n.as_i64()).unwrap_or(0).max(0) as usize;
        let longest = dim(kCGImagePropertyPixelWidth).max(dim(kCGImagePropertyPixelHeight));
        let target = if longest == 0 { max_side } else { longest.min(max_side) };

        let size = CFNumber::new_i64(target as i64);
        let yes = objc2_core_foundation::CFBoolean::new(true);
        let opts: objc2_core_foundation::CFRetained<CFDictionary<CFString, CFType>> = CFDictionary::from_slices(
            &[kCGImageSourceCreateThumbnailFromImageAlways, kCGImageSourceCreateThumbnailWithTransform, kCGImageSourceThumbnailMaxPixelSize],
            &[yes.as_ref(), yes.as_ref(), size.as_ref()],
        );
        let thumb = src.thumbnail_at_index(0, Some(opts.as_opaque())).ok_or(BAD)?;
        let (w, h) = (objc2_core_graphics::CGImage::width(Some(&thumb)), objc2_core_graphics::CGImage::height(Some(&thumb)));
        if w == 0 || h == 0 {
            return Err(BAD.into());
        }

        // 画到白底 RGB 上，透明 PNG 才不会变黑
        let space = CGColorSpace::new_device_rgb().ok_or(BAD)?;
        let ctx = CGBitmapContextCreate(std::ptr::null_mut(), w, h, 8, 0, Some(&space), CGImageAlphaInfo::NoneSkipLast.0).ok_or(BAD)?;
        let rect = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(w as f64, h as f64));
        CGContext::set_rgb_fill_color(Some(&ctx), 1.0, 1.0, 1.0, 1.0);
        CGContext::fill_rect(Some(&ctx), rect);
        CGContext::draw_image(Some(&ctx), rect, Some(&thumb));
        let flat = CGBitmapContextCreateImage(Some(&ctx)).ok_or(BAD)?;

        let data = CFMutableData::new(None, 0).ok_or(BAD)?;
        let dst = CGImageDestination::with_data(&data, &CFString::from_static_str("public.jpeg"), 1, None).ok_or("无法编码图片")?;
        let q = CFNumber::new_f64(quality);
        let o: objc2_core_foundation::CFRetained<CFDictionary<CFString, CFType>> =
            CFDictionary::from_slices(&[kCGImageDestinationLossyCompressionQuality], &[q.as_ref()]);
        dst.add_image(&flat, Some(o.as_opaque()));
        if !dst.finalize() {
            return Err("无法编码图片".into());
        }
        let bytes = CFData::to_vec(&data);
        Ok((bytes, w, h))
    }
}

/// PDF 全文（没有文字层，比如扫描件，返回空串）
pub fn pdf_text(path: &Path) -> Result<String, String> {
    unsafe {
        let url = NSURL::fileURLWithPath(&NSString::from_str(&path.to_string_lossy()));
        let doc = PDFDocument::initWithURL(PDFDocument::alloc(), &url).ok_or("暂不支持这个 PDF")?;
        if doc.isLocked() {
            return Err("这个 PDF 有密码，读不了".into());
        }
        Ok(doc.string().map(|s| s.to_string()).unwrap_or_default())
    }
}
