//! 抠图用到的 macOS 系统能力，全走系统框架：
//! - 读图：ImageIO（PNG / JPEG / HEIC / GIF / 动态 WebP / APNG），单张图按 EXIF 方向摆正，每帧垫白底画成 RGBA。
//! - 智能识别：Vision 的 VNGenerateForegroundInstanceMaskRequest（「拷贝主体」同款），系统自带模型，不联网。
//! - 写图：ImageIO 写 PNG、循环 GIF。
//! - 剪贴板：读文件地址或图片数据。

use std::path::{Path, PathBuf};

use objc2::rc::Retained;
use objc2::AllocAnyThread;
use objc2_app_kit::{NSPasteboard, NSPasteboardTypeFileURL, NSPasteboardTypePNG, NSPasteboardTypeTIFF};
use objc2_core_foundation::{CFDictionary, CFNumber, CFRetained, CFString, CFType, CFURL, CGPoint, CGRect, CGSize};
use objc2_core_graphics::{CGBitmapContextCreate, CGBitmapContextCreateImage, CGColorSpace, CGContext, CGImage, CGImageAlphaInfo};
use objc2_core_video::{
    CVPixelBufferGetBaseAddress, CVPixelBufferGetBytesPerRow, CVPixelBufferGetHeight, CVPixelBufferGetPixelFormatType,
    CVPixelBufferGetWidth, CVPixelBufferLockBaseAddress, CVPixelBufferLockFlags, CVPixelBufferUnlockBaseAddress,
};
use objc2_foundation::{NSArray, NSDictionary, NSURL};
use objc2_image_io::{
    kCGImagePropertyAPNGDelayTime, kCGImagePropertyAPNGUnclampedDelayTime, kCGImagePropertyGIFDelayTime,
    kCGImagePropertyGIFDictionary, kCGImagePropertyGIFLoopCount, kCGImagePropertyGIFUnclampedDelayTime, kCGImagePropertyPNGDictionary,
    kCGImagePropertyWebPDelayTime, kCGImagePropertyWebPDictionary, kCGImagePropertyWebPUnclampedDelayTime,
    kCGImageSourceCreateThumbnailFromImageAlways, kCGImageSourceCreateThumbnailWithTransform, kCGImageSourceThumbnailMaxPixelSize,
    CGImageDestination, CGImageSource,
};
use objc2_vision::{VNGenerateForegroundInstanceMaskRequest, VNImageRequestHandler, VNRequest};

const BAD: &str = "读不出这个文件，换一张图片或 GIF 试试";

/// 打开的源文件：帧数、每帧时长、输出尺寸
pub struct Source {
    src: CFRetained<CGImageSource>,
    pub w: usize,
    pub h: usize,
    pub delays: Vec<f64>,
    /// 单张图走缩略图接口（按 EXIF 方向摆正、限制最长边）
    still_max: Option<usize>,
}

fn dict(keys: &[&CFString], values: &[&CFType]) -> CFRetained<CFDictionary<CFString, CFType>> {
    CFDictionary::from_slices(keys, values)
}

impl Source {
    pub fn open(path: &Path, still_max_side: usize, anim_max_side: usize, max_frames: usize) -> Result<Source, String> {
        unsafe {
            let url = CFURL::from_file_path(path).ok_or("文件路径无效")?;
            let src = CGImageSource::with_url(&url, None).ok_or(BAD)?;
            let n = src.count().min(max_frames);
            if n == 0 {
                return Err(BAD.into());
            }
            let mut delays = Vec::with_capacity(n);
            if n > 1 {
                for i in 0..n {
                    delays.push(frame_delay(&src, i));
                }
            }
            let mut s = Source { src, w: 0, h: 0, delays, still_max: (n == 1).then_some(still_max_side) };
            let first = s.image(0)?;
            let (iw, ih) = (CGImage::width(Some(&first)), CGImage::height(Some(&first)));
            if iw == 0 || ih == 0 {
                return Err(BAD.into());
            }
            let max = if n == 1 { still_max_side } else { anim_max_side };
            let k = (max as f64 / iw.max(ih) as f64).min(1.0);
            s.w = ((iw as f64 * k).round() as usize).max(1);
            s.h = ((ih as f64 * k).round() as usize).max(1);
            Ok(s)
        }
    }

    pub fn frames(&self) -> usize {
        self.delays.len().max(1)
    }

    unsafe fn image(&self, i: usize) -> Result<CFRetained<CGImage>, String> {
        if let Some(max) = self.still_max {
            let size = CFNumber::new_i64(max as i64);
            let yes = objc2_core_foundation::CFBoolean::new(true);
            let opts = dict(
                &[kCGImageSourceCreateThumbnailFromImageAlways, kCGImageSourceCreateThumbnailWithTransform, kCGImageSourceThumbnailMaxPixelSize],
                &[yes.as_ref(), yes.as_ref(), size.as_ref()],
            );
            return self.src.thumbnail_at_index(i, Some(opts.as_opaque())).ok_or_else(|| BAD.into());
        }
        self.src.image_at_index(i, None).ok_or_else(|| BAD.into())
    }

    /// 第 i 帧：垫白底画成 w×h 的 RGBA（不透明，所以预乘与否一样），同时返回这张图给 Vision 用
    pub fn frame(&self, i: usize) -> Result<(Vec<u8>, CFRetained<CGImage>), String> {
        unsafe {
            let img = self.image(i)?;
            let (w, h) = (self.w, self.h);
            let mut buf = vec![0u8; w * h * 4];
            let space = CGColorSpace::new_device_rgb().ok_or(BAD)?;
            let ctx = CGBitmapContextCreate(buf.as_mut_ptr().cast(), w, h, 8, w * 4, Some(&space), CGImageAlphaInfo::PremultipliedLast.0).ok_or(BAD)?;
            let rect = CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(w as f64, h as f64));
            CGContext::set_rgb_fill_color(Some(&ctx), 1.0, 1.0, 1.0, 1.0);
            CGContext::fill_rect(Some(&ctx), rect);
            CGContext::draw_image(Some(&ctx), rect, Some(&img));
            let flat = CGBitmapContextCreateImage(Some(&ctx)).ok_or(BAD)?;
            drop(ctx);
            Ok((buf, flat))
        }
    }
}

/// 每帧时长（秒）。不超过 10 毫秒的按浏览器惯例当 0.1（Safari、Chrome 都这样播）。
unsafe fn frame_delay(src: &CGImageSource, i: usize) -> f64 {
    let Some(props) = src.properties_at_index(i, None) else { return 0.1 };
    let props: &CFDictionary<CFString, CFDictionary> = props.cast_unchecked();
    let pick = |dk: &CFString, unclamped: &CFString, clamped: &CFString| -> Option<f64> {
        let d = props.get(dk)?;
        let d: &CFDictionary<CFString, CFNumber> = d.cast_unchecked();
        d.get(unclamped).and_then(|n| n.as_f64()).filter(|v| *v > 0.0).or_else(|| d.get(clamped).and_then(|n| n.as_f64()))
    };
    let v = pick(kCGImagePropertyGIFDictionary, kCGImagePropertyGIFUnclampedDelayTime, kCGImagePropertyGIFDelayTime)
        .or_else(|| pick(kCGImagePropertyWebPDictionary, kCGImagePropertyWebPUnclampedDelayTime, kCGImagePropertyWebPDelayTime))
        .or_else(|| pick(kCGImagePropertyPNGDictionary, kCGImagePropertyAPNGUnclampedDelayTime, kCGImagePropertyAPNGDelayTime))
        .unwrap_or(0.1);
    if v < 0.011 {
        0.1
    } else {
        v
    }
}

/// Vision 前景遮罩（0–1，和图同尺寸）；认不出主体返回 None
pub fn vision_mask(img: &CGImage, w: usize, h: usize) -> Result<Option<Vec<f32>>, String> {
    unsafe {
        let handler = VNImageRequestHandler::initWithCGImage_options(VNImageRequestHandler::alloc(), img, &NSDictionary::new());
        let req = VNGenerateForegroundInstanceMaskRequest::new();
        let as_req: &VNRequest = &req;
        handler.performRequests_error(&NSArray::from_slice(&[as_req])).map_err(|e| format!("系统识别失败：{}", e.localizedDescription()))?;
        let Some(obs) = req.results().and_then(|r| r.firstObject()) else { return Ok(None) };
        let set = obs.allInstances();
        if set.count() == 0 {
            return Ok(None);
        }
        let buf = obs
            .generateScaledMaskForImageForInstances_fromRequestHandler_error(&set, &handler)
            .map_err(|e| format!("系统识别失败：{}", e.localizedDescription()))?;
        // kCVPixelFormatType_OneComponent32Float = 'L00f'
        if CVPixelBufferGetPixelFormatType(&buf) != u32::from_be_bytes(*b"L00f") {
            return Err("系统返回的遮罩格式不认识".into());
        }
        let (bw, bh) = (CVPixelBufferGetWidth(&buf), CVPixelBufferGetHeight(&buf));
        if bw != w || bh != h {
            return Err("系统返回的遮罩尺寸不对".into());
        }
        CVPixelBufferLockBaseAddress(&buf, CVPixelBufferLockFlags::ReadOnly);
        let base = CVPixelBufferGetBaseAddress(&buf) as *const u8;
        let bpr = CVPixelBufferGetBytesPerRow(&buf);
        let mut mask = vec![0f32; w * h];
        for y in 0..h {
            let row = std::slice::from_raw_parts(base.add(y * bpr) as *const f32, w);
            mask[y * w..(y + 1) * w].copy_from_slice(row);
        }
        CVPixelBufferUnlockBaseAddress(&buf, CVPixelBufferLockFlags::ReadOnly);
        Ok(Some(mask))
    }
}

/// 直通 RGBA → CGImage
fn to_cgimage(rgba: &[u8], w: usize, h: usize) -> Result<CFRetained<CGImage>, String> {
    let mut pre = super::matte_core::premultiply(rgba);
    unsafe {
        let space = CGColorSpace::new_device_rgb().ok_or("无法编码图片")?;
        let ctx = CGBitmapContextCreate(pre.as_mut_ptr().cast(), w, h, 8, w * 4, Some(&space), CGImageAlphaInfo::PremultipliedLast.0)
            .ok_or("无法编码图片")?;
        CGBitmapContextCreateImage(Some(&ctx)).ok_or_else(|| "无法编码图片".into())
    }
}

pub fn write_png(path: &Path, rgba: &[u8], w: usize, h: usize) -> Result<(), String> {
    let img = to_cgimage(rgba, w, h)?;
    unsafe {
        let url = CFURL::from_file_path(path).ok_or("保存路径无效")?;
        let dst = CGImageDestination::with_url(&url, &CFString::from_static_str("public.png"), 1, None).ok_or("无法创建 PNG 文件")?;
        dst.add_image(&img, None);
        if dst.finalize() {
            Ok(())
        } else {
            Err("PNG 写入失败".into())
        }
    }
}

/// 逐帧写循环 GIF（只有全透明 / 不透明两档）
pub struct GifWriter {
    dst: CFRetained<CGImageDestination>,
}

impl GifWriter {
    pub fn new(path: &Path, frames: usize) -> Result<GifWriter, String> {
        unsafe {
            let url = CFURL::from_file_path(path).ok_or("保存路径无效")?;
            let dst = CGImageDestination::with_url(&url, &CFString::from_static_str("com.compuserve.gif"), frames, None).ok_or("无法创建 GIF 文件")?;
            let loop0 = CFNumber::new_i32(0);
            let g = dict(&[kCGImagePropertyGIFLoopCount], &[&loop0]);
            dst.set_properties(Some(dict(&[kCGImagePropertyGIFDictionary], &[&g]).as_opaque()));
            Ok(GifWriter { dst })
        }
    }
    pub fn add(&self, rgba: &[u8], w: usize, h: usize, delay: f64) -> Result<(), String> {
        let img = to_cgimage(&super::matte_core::binarize(rgba), w, h)?;
        unsafe {
            let d = CFNumber::new_f64(delay);
            let g = dict(&[kCGImagePropertyGIFDelayTime, kCGImagePropertyGIFUnclampedDelayTime], &[&d, &d]);
            self.dst.add_image(&img, Some(dict(&[kCGImagePropertyGIFDictionary], &[&g]).as_opaque()));
        }
        Ok(())
    }
    pub fn finish(self) -> Result<(), String> {
        if unsafe { self.dst.finalize() } {
            Ok(())
        } else {
            Err("GIF 写入失败".into())
        }
    }
}

/// 读剪贴板：优先文件地址（访达里复制的文件），其次图片数据（截图、网页里复制的图）写成 PNG / TIFF。必须在主线程调用。
pub fn read_pasteboard(dest_dir: &Path) -> Result<PathBuf, String> {
    let pb = NSPasteboard::generalPasteboard();
    unsafe {
        if let Some(s) = pb.stringForType(NSPasteboardTypeFileURL) {
            if let Some(url) = NSURL::URLWithString(&s) {
                if let Some(p) = url.path() {
                    let p = PathBuf::from(p.to_string());
                    if p.is_file() {
                        return Ok(p);
                    }
                }
            }
        }
        for (t, ext) in [(NSPasteboardTypePNG, "png"), (NSPasteboardTypeTIFF, "tiff")] {
            if let Some(data) = pb.dataForType(t) {
                let bytes: Retained<_> = data;
                let path = dest_dir.join(format!("clipboard-{}.{ext}", super::storage::now_ms()));
                std::fs::write(&path, bytes.to_vec()).map_err(|e| e.to_string())?;
                return Ok(path);
            }
        }
    }
    Err("剪贴板里没有图片".into())
}
