//! 文字识别、图片转换用到的 macOS 系统能力：
//! - 读图：ImageIO 缩略图接口（按 EXIF 方向摆正、限制最长边），PNG / JPEG / HEIC / GIF / WebP / TIFF 都认。
//! - 认字：Vision 的 VNRecognizeTextRequest（「实况文本」同款，系统自带模型，不联网），中文简繁、英文、日文、韩文。
//! - 写图：ImageIO 写 JPG / PNG / HEIC / AVIF；WebP 用已经打包的 libwebp（webp-animation 单帧）。

use std::path::Path;

use objc2::AllocAnyThread;
use objc2_core_foundation::{CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType, CFURL, CGPoint, CGRect, CGSize};
use objc2_core_graphics::{CGBitmapContextCreate, CGColorSpace, CGContext, CGImage, CGImageAlphaInfo};
use objc2_foundation::{NSArray, NSDictionary, NSString};
use objc2_image_io::{
    kCGImageDestinationLossyCompressionQuality, kCGImagePropertyExifDictionary, kCGImagePropertyGPSDictionary,
    kCGImagePropertyIPTCDictionary, kCGImagePropertyOrientation, kCGImagePropertyPixelHeight, kCGImagePropertyPixelWidth,
    kCGImageSourceCreateThumbnailFromImageAlways, kCGImageSourceCreateThumbnailWithTransform, kCGImageSourceThumbnailMaxPixelSize,
    CGImageDestination, CGImageSource,
};
use objc2_vision::{VNImageRequestHandler, VNRecognizeTextRequest, VNRequest, VNRequestTextRecognitionLevel};

use super::imgtool::OcrLine;

const BAD: &str = "读不出这个文件，换一张图片试试";

fn dict(keys: &[&CFString], values: &[&CFType]) -> CFRetained<CFDictionary<CFString, CFType>> {
    CFDictionary::from_slices(keys, values)
}

fn open(path: &Path) -> Result<CFRetained<CGImageSource>, String> {
    unsafe {
        let url = CFURL::from_file_path(path).ok_or("文件路径无效")?;
        let src = CGImageSource::with_url(&url, None).ok_or(BAD)?;
        if src.count() == 0 {
            return Err(BAD.into());
        }
        Ok(src)
    }
}

/// 第一帧，摆正方向、最长边不超过 max
fn first_image(src: &CGImageSource, max: usize) -> Result<CFRetained<CGImage>, String> {
    unsafe {
        let size = CFNumber::new_i64(max.max(1) as i64);
        let yes = CFBoolean::new(true);
        let opts = dict(
            &[kCGImageSourceCreateThumbnailFromImageAlways, kCGImageSourceCreateThumbnailWithTransform, kCGImageSourceThumbnailMaxPixelSize],
            &[yes.as_ref(), yes.as_ref(), size.as_ref()],
        );
        src.thumbnail_at_index(0, Some(opts.as_opaque())).ok_or_else(|| BAD.into())
    }
}

fn dims(img: &CGImage) -> (usize, usize) {
    (CGImage::width(Some(img)), CGImage::height(Some(img)))
}

/// 认字：返回图的宽高和每一行（坐标归一化、左上角为原点），按系统给的阅读顺序
pub fn recognize(path: &Path) -> Result<(usize, usize, Vec<OcrLine>), String> {
    let src = open(path)?;
    let img = first_image(&src, 4096)?;
    let (w, h) = dims(&img);
    unsafe {
        let handler = VNImageRequestHandler::initWithCGImage_options(VNImageRequestHandler::alloc(), &img, &NSDictionary::new());
        let req = VNRecognizeTextRequest::new();
        req.setRecognitionLevel(VNRequestTextRecognitionLevel::Accurate);
        req.setUsesLanguageCorrection(true);
        let langs: Vec<_> = ["zh-Hans", "zh-Hant", "en-US", "ja-JP", "ko-KR"].iter().map(|s| NSString::from_str(s)).collect();
        let refs: Vec<&NSString> = langs.iter().map(|s| &**s).collect();
        req.setRecognitionLanguages(&NSArray::from_slice(&refs));
        let as_req: &VNRequest = &req;
        handler.performRequests_error(&NSArray::from_slice(&[as_req])).map_err(|e| format!("系统识别失败：{}", e.localizedDescription()))?;
        let mut lines = Vec::new();
        if let Some(results) = req.results() {
            for obs in results.iter() {
                let Some(top) = obs.topCandidates(1).firstObject() else { continue };
                let text = top.string().to_string();
                if text.trim().is_empty() {
                    continue;
                }
                let b = obs.boundingBox();
                lines.push(OcrLine {
                    text,
                    x: b.origin.x,
                    y: 1.0 - b.origin.y - b.size.height,
                    w: b.size.width,
                    h: b.size.height,
                    conf: top.confidence(),
                });
            }
        }
        Ok((w, h, lines))
    }
}

pub struct ConvInfo {
    pub src_format: String,
    pub src_w: usize,
    pub src_h: usize,
    pub frames: usize,
    pub w: usize,
    pub h: usize,
    pub had_gps: bool,
}

fn short_format(uti: &str) -> String {
    match uti {
        "public.jpeg" => "JPG".into(),
        "public.png" => "PNG".into(),
        "public.heic" | "public.heif" => "HEIC".into(),
        "public.avif" => "AVIF".into(),
        "org.webmproject.webp" => "WebP".into(),
        "com.compuserve.gif" => "GIF".into(),
        "public.tiff" => "TIFF".into(),
        "com.microsoft.bmp" => "BMP".into(),
        _ => uti.rsplit('.').next().unwrap_or("图片").to_uppercase(),
    }
}

/// 画成 RGBA 像素：jpg 垫白底（JPEG 没有透明），其他保留透明（直通 alpha）
fn pixels(img: &CGImage, w: usize, h: usize, on_white: bool) -> Result<Vec<u8>, String> {
    let mut buf = vec![0u8; w * h * 4];
    unsafe {
        let space = CGColorSpace::new_device_rgb().ok_or(BAD)?;
        let ctx = CGBitmapContextCreate(buf.as_mut_ptr().cast(), w, h, 8, w * 4, Some(&space), CGImageAlphaInfo::PremultipliedLast.0).ok_or(BAD)?;
        let rect = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(w as f64, h as f64));
        if on_white {
            CGContext::set_rgb_fill_color(Some(&ctx), 1.0, 1.0, 1.0, 1.0);
            CGContext::fill_rect(Some(&ctx), rect);
        }
        CGContext::draw_image(Some(&ctx), rect, Some(img));
    }
    // 预乘 → 直通
    for p in buf.chunks_exact_mut(4) {
        let a = p[3] as u32;
        if a != 0 && a != 255 {
            for c in &mut p[..3] {
                *c = ((*c as u32 * 255 + a / 2) / a).min(255) as u8;
            }
        }
    }
    Ok(buf)
}

pub fn convert(input: &Path, out: &Path, format: &str, quality: u8, max_side: usize, keep_meta: bool) -> Result<ConvInfo, String> {
    let src = open(input)?;
    unsafe {
        let uti = src.r#type().map(|s| s.to_string()).unwrap_or_default();
        let frames = src.count();
        let props: Option<CFRetained<CFDictionary<CFString, CFType>>> = src.properties_at_index(0, None).map(|p| CFRetained::cast_unchecked(p));
        let num = |k: &CFString| -> Option<i64> {
            let v = props.as_ref()?.get(k)?;
            v.downcast_ref::<CFNumber>().and_then(|n| n.as_i64())
        };
        let (pw, ph) = (num(kCGImagePropertyPixelWidth).unwrap_or(0) as usize, num(kCGImagePropertyPixelHeight).unwrap_or(0) as usize);
        let turned = matches!(num(kCGImagePropertyOrientation), Some(5..=8));
        let (src_w, src_h) = if turned { (ph, pw) } else { (pw, ph) };
        let had_gps = props.as_ref().map(|p| p.contains_key(kCGImagePropertyGPSDictionary)).unwrap_or(false);

        let full = src_w.max(src_h).max(1);
        let img = first_image(&src, if max_side > 0 { max_side.min(full) } else { full })?;
        let (w, h) = dims(&img);

        if format == "webp" {
            use webp_animation::{Encoder, EncoderOptions, EncodingConfig, EncodingType};
            let rgba = pixels(&img, w, h, false)?;
            let cfg = if quality >= 100 {
                EncodingConfig { encoding_type: EncodingType::Lossless, quality: 75.0, method: 4 }
            } else {
                EncodingConfig::new_lossy(quality as f32)
            };
            let mut enc = Encoder::new_with_options((w as u32, h as u32), EncoderOptions { encoding_config: Some(cfg), ..Default::default() })
                .map_err(|e| format!("无法创建 WebP：{e:?}"))?;
            enc.add_frame(&rgba, 0).map_err(|e| format!("WebP 写入失败：{e:?}"))?;
            let data = enc.finalize(100).map_err(|e| format!("WebP 写入失败：{e:?}"))?;
            std::fs::write(out, &*data).map_err(|e| e.to_string())?;
        } else {
            let out_uti = match format {
                "jpg" => "public.jpeg",
                "png" => "public.png",
                "heic" => "public.heic",
                _ => "public.avif",
            };
            // JPEG 没有透明：垫白底重画一张
            let flat;
            let to_write: &CGImage = if format == "jpg" {
                let mut px = pixels(&img, w, h, true)?;
                let space = CGColorSpace::new_device_rgb().ok_or(BAD)?;
                let ctx = CGBitmapContextCreate(px.as_mut_ptr().cast(), w, h, 8, w * 4, Some(&space), CGImageAlphaInfo::NoneSkipLast.0).ok_or(BAD)?;
                flat = objc2_core_graphics::CGBitmapContextCreateImage(Some(&ctx)).ok_or(BAD)?;
                &flat
            } else {
                &img
            };
            let url = CFURL::from_file_path(out).ok_or("保存路径无效")?;
            let dst = CGImageDestination::with_url(&url, &CFString::from_str(out_uti), 1, None).ok_or("无法创建文件")?;
            let q = CFNumber::new_f64(quality as f64 / 100.0);
            let mut keys: Vec<&CFString> = vec![];
            let mut vals: Vec<CFRetained<CFType>> = vec![];
            if format != "png" {
                keys.push(kCGImageDestinationLossyCompressionQuality);
                vals.push(CFRetained::cast_unchecked(q.clone()));
            }
            // 保留拍摄信息：只带 Exif / GPS / IPTC（不带方向，图已经摆正了）
            if keep_meta {
                if let Some(p) = props.as_ref() {
                    for k in [kCGImagePropertyExifDictionary, kCGImagePropertyGPSDictionary, kCGImagePropertyIPTCDictionary] {
                        if let Some(v) = p.get(k) {
                            keys.push(k);
                            vals.push(v);
                        }
                    }
                }
            }
            let vrefs: Vec<&CFType> = vals.iter().map(|v| &**v).collect();
            let opts = dict(&keys, &vrefs);
            dst.add_image(to_write, Some(opts.as_opaque()));
            if !dst.finalize() {
                return Err("写入失败（这台 Mac 可能不支持这种格式）".into());
            }
        }
        Ok(ConvInfo { src_format: short_format(&uti), src_w: if src_w > 0 { src_w } else { w }, src_h: if src_h > 0 { src_h } else { h }, frames, w, h, had_gps })
    }
}
