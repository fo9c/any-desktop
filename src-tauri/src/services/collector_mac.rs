//! X 采集用到的 macOS 系统能力，全部走系统自带框架，不额外打包任何二进制：
//! - mp4 → GIF：AVFoundation 逐帧取图，ImageIO 写动图（循环播放）。
//! - 取色：ImageIO 读缩略图，CoreGraphics 缩到 12×12，再按 3×3 区域求平均色，给界面做氛围光。
//! - 剪贴板：NSPasteboard，每个文件一项，带文件地址；图片和 GIF 同时放原始数据，能直接粘贴成图。

use std::path::Path;

use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_app_kit::{NSPasteboard, NSPasteboardItem, NSPasteboardTypeFileURL, NSPasteboardWriting};
use objc2_av_foundation::{AVAsset, AVAssetImageGenerator, AVMediaTypeVideo};
use objc2_core_foundation::{CFDictionary, CFNumber, CFRetained, CFString, CFType, CFURL};
use objc2_core_media::{kCMTimeZero, CMTime};
use objc2_foundation::{NSArray, NSData, NSString, NSURL};
use objc2_image_io::{
    kCGImagePropertyGIFDelayTime, kCGImagePropertyGIFDictionary, kCGImagePropertyGIFLoopCount,
    kCGImagePropertyGIFUnclampedDelayTime, CGImageDestination,
};

/// GIF 帧率跟随原视频，但不超过 25fps（GIF 延迟精度是 1/100 秒，更高帧率只会变大）
const MAX_FPS: f64 = 25.0;
/// 最多帧数，防止超长视频转出巨大文件
const MAX_FRAMES: usize = 750;

fn dict(keys: &[&CFString], values: &[&CFType]) -> CFRetained<CFDictionary<CFString, CFType>> {
    CFDictionary::from_slices(keys, values)
}

/// 把 mp4 转成循环播放的 GIF，保持原分辨率。
#[allow(deprecated)]
pub fn mp4_to_gif(src: &Path, dest: &Path) -> Result<(), String> {
    unsafe {
        let url = NSURL::fileURLWithPath(&NSString::from_str(&src.to_string_lossy()));
        let asset = AVAsset::assetWithURL(&url);
        let secs = asset.duration().seconds();
        if !secs.is_finite() || secs <= 0.0 {
            return Err("读不出视频时长".into());
        }
        let src_fps = AVMediaTypeVideo
            .map(|t| asset.tracksWithMediaType(t))
            .and_then(|tracks| tracks.firstObject())
            .map(|t| t.nominalFrameRate() as f64)
            .filter(|f| f.is_finite() && *f > 0.0)
            .unwrap_or(20.0);
        let fps = src_fps.min(MAX_FPS);
        let gen = AVAssetImageGenerator::assetImageGeneratorWithAsset(&asset);
        gen.setAppliesPreferredTrackTransform(true);
        gen.setRequestedTimeToleranceBefore(kCMTimeZero);
        gen.setRequestedTimeToleranceAfter(kCMTimeZero);

        let n = ((secs * fps).round() as usize).clamp(1, MAX_FRAMES);
        let part = dest.with_extension("part.gif");
        let out = CFURL::from_file_path(&part).ok_or("保存路径无效")?;
        let dst = CGImageDestination::with_url(&out, &CFString::from_static_str("com.compuserve.gif"), n, None)
            .ok_or("无法创建 GIF 文件")?;

        let loop0 = CFNumber::new_i32(0);
        let file_gif = dict(&[kCGImagePropertyGIFLoopCount], &[&loop0]);
        let file_props = dict(&[kCGImagePropertyGIFDictionary], &[&file_gif]);
        dst.set_properties(Some(file_props.as_opaque()));

        let delay = CFNumber::new_f64(1.0 / fps);
        let frame_gif = dict(&[kCGImagePropertyGIFDelayTime, kCGImagePropertyGIFUnclampedDelayTime], &[&delay, &delay]);
        let frame_props = dict(&[kCGImagePropertyGIFDictionary], &[&frame_gif]);

        let mut added = 0;
        for i in 0..n {
            let t: CMTime = CMTime::with_seconds(i as f64 / fps, 600);
            if let Ok(img) = gen.copyCGImageAtTime_actualTime_error(t, std::ptr::null_mut()) {
                dst.add_image(&img, Some(frame_props.as_opaque()));
                added += 1;
            }
        }
        if added == 0 || !dst.finalize() {
            let _ = std::fs::remove_file(&part);
            return Err("GIF 转换失败".into());
        }
        std::fs::rename(&part, dest).map_err(|e| e.to_string())
    }
}

/// 缩略图的 3×3 区域平均色（行优先），给界面的氛围光用。
pub fn palette(path: &Path) -> Option<Vec<[u8; 3]>> {
    use objc2_core_graphics::{CGBitmapContextCreate, CGColorSpace, CGContext, CGImageAlphaInfo};
    use objc2_core_foundation::{CGPoint, CGRect, CGSize};
    use objc2_image_io::CGImageSource;
    const N: usize = 12;
    unsafe {
        let url = CFURL::from_file_path(path)?;
        let src = CGImageSource::with_url(&url, None)?;
        let img = src.image_at_index(0, None)?;
        let space = CGColorSpace::new_device_rgb()?;
        let mut buf = vec![0u8; N * N * 4];
        let ctx = CGBitmapContextCreate(buf.as_mut_ptr().cast(), N, N, 8, N * 4, Some(&space), CGImageAlphaInfo::PremultipliedLast.0)?;
        CGContext::draw_image(Some(&ctx), CGRect::new(CGPoint::new(0.0, 0.0), CGSize::new(N as f64, N as f64)), Some(&img));
        drop(ctx);
        let cell = N / 3;
        let mut out = Vec::with_capacity(9);
        for gy in 0..3 {
            for gx in 0..3 {
                let (mut r, mut g, mut b) = (0u32, 0u32, 0u32);
                for y in gy * cell..(gy + 1) * cell {
                    for x in gx * cell..(gx + 1) * cell {
                        let o = (y * N + x) * 4;
                        r += buf[o] as u32;
                        g += buf[o + 1] as u32;
                        b += buf[o + 2] as u32;
                    }
                }
                let c = (cell * cell) as u32;
                out.push([(r / c) as u8, (g / c) as u8, (b / c) as u8]);
            }
        }
        Some(out)
    }
}

fn image_type(path: &Path) -> Option<&'static str> {
    match path.extension()?.to_str()?.to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => Some("public.jpeg"),
        "png" => Some("public.png"),
        "webp" => Some("org.webmproject.webp"),
        "gif" => Some("com.compuserve.gif"),
        _ => None,
    }
}

/// 把文件放进系统剪贴板。必须在主线程调用。
pub fn copy_files(paths: &[std::path::PathBuf]) -> Result<(), String> {
    let items: Vec<Retained<ProtocolObject<dyn NSPasteboardWriting>>> = paths
        .iter()
        .map(|p| {
            let item = NSPasteboardItem::new();
            let url = NSURL::fileURLWithPath(&NSString::from_str(&p.to_string_lossy()));
            if let Some(s) = url.absoluteString() {
                unsafe { item.setString_forType(&s, NSPasteboardTypeFileURL) };
            }
            if let (Some(t), Ok(bytes)) = (image_type(p), std::fs::read(p)) {
                let data = NSData::with_bytes(&bytes);
                item.setData_forType(&data, &NSString::from_str(t));
            }
            ProtocolObject::from_retained(item)
        })
        .collect();
    let pb = NSPasteboard::generalPasteboard();
    pb.clearContents();
    if pb.writeObjects(&NSArray::from_retained_slice(&items)) {
        Ok(())
    } else {
        Err("写入剪贴板失败".into())
    }
}

#[cfg(test)]
mod tests {
    /// GIF_SRC=/path/a.mp4 GIF_DEST=/path/a.gif cargo test --lib collector_mac -- --ignored --nocapture
    #[test]
    #[ignore]
    fn convert() {
        let src = std::env::var("GIF_SRC").unwrap();
        let dest = std::env::var("GIF_DEST").unwrap();
        let t = std::time::Instant::now();
        super::mp4_to_gif(src.as_ref(), dest.as_ref()).unwrap();
        println!("{} ms, {} bytes", t.elapsed().as_millis(), std::fs::metadata(&dest).unwrap().len());
    }
}

#[cfg(test)]
mod palette_tests {
    /// PALETTE_SRC=/path/a.jpg cargo test --lib palette_tests -- --ignored --nocapture
    #[test]
    #[ignore]
    fn palette() {
        let p = std::env::var("PALETTE_SRC").unwrap();
        println!("{:?}", super::palette(p.as_ref()));
    }
}

/// B 站音视频分离：把视频轨和音频轨原样拼进一个 MP4（AVFoundation 直通导出，不重新编码，画质无损）。
/// HEVC 若带 `hev1` 标记，苹果播放器不认，导出后改成 `hvc1`（参数集在 hvcC 里，改标记即可播放）。
#[allow(deprecated)]
pub fn mux_av(video: &Path, audio: &Path, dest: &Path) -> Result<(), String> {
    mux_av_limited(video, audio, dest, None)
}

/// max_secs：真实时长上限。YouTube 的分段 MP4 会被系统读成两倍时长，不限定的话结尾会定格。
#[allow(deprecated)]
pub fn mux_av_limited(video: &Path, audio: &Path, dest: &Path, max_secs: Option<f64>) -> Result<(), String> {
    use objc2::AllocAnyThread;
    use objc2_av_foundation::{
        AVAssetExportPresetPassthrough, AVAssetExportSession, AVAssetExportSessionStatus, AVFileTypeMPEG4, AVMediaTypeAudio,
        AVMutableComposition,
    };
    use objc2_core_media::CMTimeRange;

    let part = dest.with_extension("part.mp4");
    let _ = std::fs::remove_file(&part);
    unsafe {
        let load = |p: &Path| AVAsset::assetWithURL(&NSURL::fileURLWithPath(&NSString::from_str(&p.to_string_lossy())));
        let (va, aa) = (load(video), load(audio));
        let comp = AVMutableComposition::composition();
        for (asset, kind) in [(&va, AVMediaTypeVideo), (&aa, AVMediaTypeAudio)] {
            let kind = kind.ok_or("系统不支持该媒体类型")?;
            let src = asset.tracksWithMediaType(kind).firstObject().ok_or("下载的文件里没有对应的音视频轨")?;
            let dst = comp.addMutableTrackWithMediaType_preferredTrackID(kind, 0).ok_or("无法创建合成轨道")?;
            let mut duration = asset.duration();
            if let Some(max) = max_secs {
                let cap = (max * duration.timescale as f64) as i64;
                duration.value = duration.value.min(cap);
            }
            let range = CMTimeRange { start: kCMTimeZero, duration };
            dst.insertTimeRange_ofTrack_atTime_error(range, &src, kCMTimeZero).map_err(|e| e.localizedDescription().to_string())?;
        }
        let ex = AVAssetExportSession::initWithAsset_presetName(AVAssetExportSession::alloc(), &comp, AVAssetExportPresetPassthrough)
            .ok_or("无法创建导出任务")?;
        ex.setOutputURL(Some(&NSURL::fileURLWithPath(&NSString::from_str(&part.to_string_lossy()))));
        ex.setOutputFileType(AVFileTypeMPEG4);
        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let block = block2::RcBlock::new(move || {
            let _ = tx.send(());
        });
        ex.exportAsynchronouslyWithCompletionHandler(&block);
        rx.recv().map_err(|e| e.to_string())?;
        if ex.status() != AVAssetExportSessionStatus::Completed {
            let _ = std::fs::remove_file(&part);
            return Err(ex.error().map(|e| e.localizedDescription().to_string()).unwrap_or_else(|| "音视频合成失败".into()));
        }
    }
    retag_hevc(&part)?;
    std::fs::rename(&part, dest).map_err(|e| e.to_string())
}

/// 把 stsd 里的 `hev1` 样本描述改成 `hvc1`（只在 moov 范围内找，避免误改媒体数据）。
pub fn retag_hevc(path: &Path) -> Result<(), String> {
    use std::io::{Read, Seek, SeekFrom, Write};
    let mut f = std::fs::OpenOptions::new().read(true).write(true).open(path).map_err(|e| e.to_string())?;
    let len = f.metadata().map_err(|e| e.to_string())?.len();
    // 顶层 box 遍历，找到 moov
    let mut pos = 0u64;
    while pos + 8 <= len {
        let mut h = [0u8; 8];
        f.seek(SeekFrom::Start(pos)).map_err(|e| e.to_string())?;
        f.read_exact(&mut h).map_err(|e| e.to_string())?;
        let mut size = u32::from_be_bytes([h[0], h[1], h[2], h[3]]) as u64;
        if size == 1 {
            let mut big = [0u8; 8];
            f.read_exact(&mut big).map_err(|e| e.to_string())?;
            size = u64::from_be_bytes(big);
        } else if size == 0 {
            size = len - pos;
        }
        if size < 8 {
            break;
        }
        if &h[4..8] == b"moov" {
            let mut buf = vec![0u8; size as usize];
            f.seek(SeekFrom::Start(pos)).map_err(|e| e.to_string())?;
            f.read_exact(&mut buf).map_err(|e| e.to_string())?;
            let mut changed = false;
            let mut i = 0;
            while i + 4 <= buf.len() {
                if &buf[i..i + 4] == b"hev1" {
                    buf[i..i + 4].copy_from_slice(b"hvc1");
                    changed = true;
                }
                i += 1;
            }
            if changed {
                f.seek(SeekFrom::Start(pos)).map_err(|e| e.to_string())?;
                f.write_all(&buf).map_err(|e| e.to_string())?;
            }
            return Ok(());
        }
        pos += size;
    }
    Ok(())
}
