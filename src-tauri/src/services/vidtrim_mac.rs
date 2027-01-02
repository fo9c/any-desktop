//! macOS 原生视频剪辑引擎：完全基于系统内置 AVFoundation + ImageIO，零外部依赖、硬件加速。
//! - probe_and_thumbs：读取视频时长/帧率/音轨，并快速抽出 10 张缩略图给时间轴胶片条；
//! - trim_mp4：支持无损快剪（AVAssetExportPresetPassthrough）与精准重编（AVAssetExportPresetHighestQuality），可选静音；
//! - trim_gif：按指定区间抽取帧并导出循环 GIF（自动控制帧率与尺寸）。
#![cfg(target_os = "macos")]

use std::fs;
use std::path::Path;

use objc2::AllocAnyThread;
use objc2_av_foundation::{
    AVAsset, AVAssetExportPresetHighestQuality, AVAssetExportPresetPassthrough, AVAssetExportSession,
    AVAssetExportSessionStatus, AVAssetImageGenerator, AVFileTypeMPEG4, AVMediaTypeAudio, AVMediaTypeVideo,
    AVMutableComposition,
};
use objc2_core_foundation::{CFDictionary, CFNumber, CFRetained, CFString, CFType, CFURL, CGSize};
use objc2_core_graphics::CGImage;
use objc2_core_media::{kCMTimeZero, CMTime, CMTimeRange};
use objc2_foundation::{NSString, NSURL};
use objc2_image_io::{
    kCGImageDestinationLossyCompressionQuality, kCGImagePropertyGIFDelayTime, kCGImagePropertyGIFDictionary,
    kCGImagePropertyGIFLoopCount, kCGImagePropertyGIFUnclampedDelayTime, CGImageDestination,
};

pub struct ProbeResult {
    pub duration: f64,
    pub width: usize,
    pub height: usize,
    pub fps: f64,
    pub has_audio: bool,
    pub thumbs: Vec<String>,
}

fn dict(keys: &[&CFString], values: &[&CFType]) -> CFRetained<CFDictionary<CFString, CFType>> {
    CFDictionary::from_slices(keys, values)
}

#[allow(deprecated)]
pub fn probe_and_thumbs(src: &Path, thumbs_dir: &Path) -> Result<ProbeResult, String> {
    fs::create_dir_all(thumbs_dir).map_err(|e| e.to_string())?;
    unsafe {
        let url = NSURL::fileURLWithPath(&NSString::from_str(&src.to_string_lossy()));
        let asset = AVAsset::assetWithURL(&url);
        let duration = asset.duration().seconds();
        if !duration.is_finite() || duration <= 0.0 {
            return Err("无法读取视频时长，请确认文件未损坏".into());
        }

        let video_track = AVMediaTypeVideo
            .map(|t| asset.tracksWithMediaType(t))
            .and_then(|tracks| tracks.firstObject());
        let has_audio = AVMediaTypeAudio
            .map(|t| asset.tracksWithMediaType(t))
            .and_then(|tracks| tracks.firstObject())
            .is_some();

        let fps = video_track
            .as_ref()
            .map(|t| t.nominalFrameRate() as f64)
            .filter(|f| f.is_finite() && *f > 0.0)
            .unwrap_or(30.0);

        let mut width = 0usize;
        let mut height = 0usize;

        // 先用原尺寸（不缩放）取 1 帧确定旋转修正后的真实显示宽高，再抽缩略图
        let size_gen = AVAssetImageGenerator::assetImageGeneratorWithAsset(&asset);
        size_gen.setAppliesPreferredTrackTransform(true);
        if let Ok(first_img) = size_gen.copyCGImageAtTime_actualTime_error(CMTime::with_seconds(0.0, 600), std::ptr::null_mut()) {
            width = CGImage::width(Some(&first_img));
            height = CGImage::height(Some(&first_img));
        }

        // 抽取 10 张小缩略图给底部时间轴胶片条（宽容度放宽，~120ms 即可完成）
        let gen = AVAssetImageGenerator::assetImageGeneratorWithAsset(&asset);
        gen.setAppliesPreferredTrackTransform(true);
        gen.setMaximumSize(CGSize::new(240.0, 140.0));
        let tol = CMTime::with_seconds((duration / 20.0).clamp(0.05, 1.0), 600);
        gen.setRequestedTimeToleranceBefore(tol);
        gen.setRequestedTimeToleranceAfter(tol);

        let count = 10usize;
        let q = CFNumber::new_f64(0.68);
        let jpg_props = dict(&[kCGImageDestinationLossyCompressionQuality], &[&q]);
        let mut thumbs = Vec::with_capacity(count);
        for i in 0..count {
            let frac = (i as f64 + 0.5) / count as f64;
            let t = CMTime::with_seconds((duration * frac).min((duration - 0.02).max(0.0)), 600);
            if let Ok(img) = gen.copyCGImageAtTime_actualTime_error(t, std::ptr::null_mut()) {
                let out_path = thumbs_dir.join(format!("t{i}.jpg"));
                if let Some(cf_url) = CFURL::from_file_path(&out_path) {
                    if let Some(dst) = CGImageDestination::with_url(&cf_url, &CFString::from_static_str("public.jpeg"), 1, None) {
                        dst.add_image(&img, Some(jpg_props.as_opaque()));
                        if dst.finalize() {
                            thumbs.push(out_path.to_string_lossy().into_owned());
                        }
                    }
                }
            }
        }

        Ok(ProbeResult {
            duration,
            width,
            height,
            fps,
            has_audio,
            thumbs,
        })
    }
}

/// 剪辑视频为 MP4（fast = 无损直通秒出；accurate = 精准重编）
#[allow(deprecated)]
pub fn trim_mp4(src: &Path, dest: &Path, start_sec: f64, end_sec: f64, accurate: bool, mute: bool) -> Result<(), String> {
    let part = dest.with_extension("part.mp4");
    let _ = fs::remove_file(&part);
    let clip_len = (end_sec - start_sec).max(0.1);

    unsafe {
        let url = NSURL::fileURLWithPath(&NSString::from_str(&src.to_string_lossy()));
        let asset = AVAsset::assetWithURL(&url);
        let comp = AVMutableComposition::composition();
        let range = CMTimeRange {
            start: CMTime::with_seconds(start_sec.max(0.0), 600),
            duration: CMTime::with_seconds(clip_len, 600),
        };

        let mut added_any = false;
        if let Some(v_kind) = AVMediaTypeVideo {
            if let Some(v_src) = asset.tracksWithMediaType(v_kind).firstObject() {
                if let Some(v_dst) = comp.addMutableTrackWithMediaType_preferredTrackID(v_kind, 0) {
                    v_dst
                        .insertTimeRange_ofTrack_atTime_error(range, &v_src, kCMTimeZero)
                        .map_err(|e| e.localizedDescription().to_string())?;
                    // 保留竖屏旋转矩阵，防止手机竖屏/抖音视频剪完躺倒
                    v_dst.setPreferredTransform(v_src.preferredTransform());
                    added_any = true;
                }
            }
        }
        if !mute {
            if let Some(a_kind) = AVMediaTypeAudio {
                if let Some(a_src) = asset.tracksWithMediaType(a_kind).firstObject() {
                    if let Some(a_dst) = comp.addMutableTrackWithMediaType_preferredTrackID(a_kind, 0) {
                        let _ = a_dst.insertTimeRange_ofTrack_atTime_error(range, &a_src, kCMTimeZero);
                    }
                }
            }
        }
        if !added_any {
            return Err("未在文件中找到可剪辑的视频轨道".into());
        }

        let preset = if accurate {
            AVAssetExportPresetHighestQuality
        } else {
            AVAssetExportPresetPassthrough
        };
        let ex = AVAssetExportSession::initWithAsset_presetName(AVAssetExportSession::alloc(), &comp, preset)
            .or_else(|| AVAssetExportSession::initWithAsset_presetName(AVAssetExportSession::alloc(), &comp, AVAssetExportPresetHighestQuality))
            .ok_or("无法创建视频导出会话")?;

        ex.setOutputURL(Some(&NSURL::fileURLWithPath(&NSString::from_str(&part.to_string_lossy()))));
        ex.setOutputFileType(AVFileTypeMPEG4);
        ex.setShouldOptimizeForNetworkUse(true);

        let (tx, rx) = std::sync::mpsc::channel::<()>();
        let block = block2::RcBlock::new(move || {
            let _ = tx.send(());
        });
        ex.exportAsynchronouslyWithCompletionHandler(&block);
        rx.recv().map_err(|e| e.to_string())?;

        if ex.status() != AVAssetExportSessionStatus::Completed {
            let _ = fs::remove_file(&part);
            return Err(ex
                .error()
                .map(|e| e.localizedDescription().to_string())
                .unwrap_or_else(|| "视频剪辑导出失败".into()));
        }
    }

    let _ = super::collector_mac::retag_hevc(&part);
    fs::rename(&part, dest).map_err(|e| e.to_string())
}

/// 将指定区间剪辑并导出为循环 GIF（支持自定义帧率与目标宽度，兼顾竖屏与横屏比例）
#[allow(deprecated)]
pub fn trim_gif(src: &Path, dest: &Path, start_sec: f64, end_sec: f64, gif_fps: u32, gif_width: u32) -> Result<(), String> {
    let clip_len = (end_sec - start_sec).clamp(0.1, 20.0);
    let part = dest.with_extension("part.gif");
    let _ = fs::remove_file(&part);

    unsafe {
        let url = NSURL::fileURLWithPath(&NSString::from_str(&src.to_string_lossy()));
        let asset = AVAsset::assetWithURL(&url);
        let src_fps = AVMediaTypeVideo
            .map(|t| asset.tracksWithMediaType(t))
            .and_then(|tracks| tracks.firstObject())
            .map(|t| t.nominalFrameRate() as f64)
            .filter(|f| f.is_finite() && *f > 0.0)
            .unwrap_or(24.0);
        let target_fps = (gif_fps.clamp(6, 24) as f64).min(src_fps.max(6.0));
        let n = ((clip_len * target_fps).round() as usize).clamp(2, 480);
        let step = clip_len / n as f64;

        let gen = AVAssetImageGenerator::assetImageGeneratorWithAsset(&asset);
        gen.setAppliesPreferredTrackTransform(true);
        if gif_width > 0 {
            let max_w = gif_width.clamp(240, 1920) as f64;
            // 按目标宽度等比缩放：竖屏视频也能精确保持目标宽（高度不提前被锁成 720）
            let mut max_h = max_w * 3.0;
            let probe_gen = AVAssetImageGenerator::assetImageGeneratorWithAsset(&asset);
            probe_gen.setAppliesPreferredTrackTransform(true);
            if let Ok(first) = probe_gen.copyCGImageAtTime_actualTime_error(CMTime::with_seconds(start_sec.max(0.0), 600), std::ptr::null_mut()) {
                let iw = CGImage::width(Some(&first)) as f64;
                let ih = CGImage::height(Some(&first)) as f64;
                if iw > 0.0 && ih > 0.0 {
                    let scale = (max_w / iw).min(1.0);
                    max_h = (ih * scale).ceil().max(1.0);
                    gen.setMaximumSize(CGSize::new((iw * scale).ceil().max(1.0), max_h));
                } else {
                    gen.setMaximumSize(CGSize::new(max_w, max_h));
                }
            } else {
                gen.setMaximumSize(CGSize::new(max_w, max_h));
            }
        }
        gen.setRequestedTimeToleranceBefore(kCMTimeZero);
        gen.setRequestedTimeToleranceAfter(kCMTimeZero);

        let out = CFURL::from_file_path(&part).ok_or("保存路径无效")?;
        let dst = CGImageDestination::with_url(&out, &CFString::from_static_str("com.compuserve.gif"), n, None)
            .ok_or("无法创建 GIF 文件")?;

        let loop0 = CFNumber::new_i32(0);
        let file_gif = dict(&[kCGImagePropertyGIFLoopCount], &[&loop0]);
        let file_props = dict(&[kCGImagePropertyGIFDictionary], &[&file_gif]);
        dst.set_properties(Some(file_props.as_opaque()));

        let delay = CFNumber::new_f64(step.max(0.03));
        let frame_gif = dict(&[kCGImagePropertyGIFDelayTime, kCGImagePropertyGIFUnclampedDelayTime], &[&delay, &delay]);
        let frame_props = dict(&[kCGImagePropertyGIFDictionary], &[&frame_gif]);

        let mut added = 0usize;
        for i in 0..n {
            let t = CMTime::with_seconds(start_sec + i as f64 * step, 600);
            if let Ok(img) = gen.copyCGImageAtTime_actualTime_error(t, std::ptr::null_mut()) {
                dst.add_image(&img, Some(frame_props.as_opaque()));
                added += 1;
            }
        }
        if added == 0 || !dst.finalize() {
            let _ = fs::remove_file(&part);
            return Err("GIF 导出失败".into());
        }
    }

    fs::rename(&part, dest).map_err(|e| e.to_string())
}
