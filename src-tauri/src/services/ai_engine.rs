//! 跨平台按需本地 AI 视觉引擎（主要用于 Windows 端补齐「智能抠图」与「文字识别」）：
//! - macOS 仍优先使用系统原生 Apple Vision（零下载）；
//! - Windows 首次使用时按需下载 Microsoft 官方 ONNX Runtime + RMBG-1.4（抠图）+ PP-OCRv4（识字）
//!   到数据目录 `models/`，下载完成后纯离线推理、应用升级永久复用、不增大安装包。

use std::collections::VecDeque;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use image::imageops::FilterType;
use image::{DynamicImage, GrayImage, RgbImage};
use ort::session::builder::GraphOptimizationLevel;
use ort::session::Session;
use ort::value::Tensor;
use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

use super::imgtool::OcrLine;
use super::storage::Paths;

const ORT_VERSION: &str = "1.22.0";
const ORT_DLL_NAME: &str = "onnxruntime.dll";
const RMBG_MODEL_FILE: &str = "rmbg-1.4-quantized.onnx";
const OCR_DET_FILE: &str = "ch_PP-OCRv4_det_infer.onnx";
const OCR_REC_FILE: &str = "ch_PP-OCRv4_rec_infer.onnx";
const OCR_KEYS_FILE: &str = "ppocr_keys_v1.txt";

struct SessionCache {
    rmbg: Option<Session>,
    ocr_det: Option<Session>,
    ocr_rec: Option<Session>,
    ocr_keys: Option<Vec<String>>,
}

static ORT_INIT: OnceLock<Result<(), String>> = OnceLock::new();
static SESSIONS: OnceLock<Mutex<SessionCache>> = OnceLock::new();

fn sessions() -> &'static Mutex<SessionCache> {
    SESSIONS.get_or_init(|| {
        Mutex::new(SessionCache {
            rmbg: None,
            ocr_det: None,
            ocr_rec: None,
            ocr_keys: None,
        })
    })
}

pub fn models_dir(paths: &Paths) -> PathBuf {
    paths.root.join("models")
}

fn runtime_lib_path(paths: &Paths) -> PathBuf {
    #[cfg(target_os = "windows")]
    {
        models_dir(paths).join(ORT_DLL_NAME)
    }
    #[cfg(target_os = "macos")]
    {
        models_dir(paths).join("libonnxruntime.dylib")
    }
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    {
        models_dir(paths).join("libonnxruntime.so")
    }
}

fn file_ready(p: &Path, min_bytes: u64) -> bool {
    fs::metadata(p).map(|m| m.is_file() && m.len() >= min_bytes).unwrap_or(false)
}

#[derive(Clone, Debug, Serialize)]
pub struct AiEngineStatus {
    pub native_apple: bool,
    pub runtime_ready: bool,
    pub matte_ready: bool,
    pub ocr_ready: bool,
    pub models_dir: String,
    pub total_bytes: u64,
}

#[derive(Clone, Debug, Serialize)]
pub struct AiDownloadProgress {
    pub kind: String,
    pub label: String,
    pub step: usize,
    pub total_steps: usize,
    pub downloaded: u64,
    pub total: Option<u64>,
    pub percent: u8,
}

pub fn compute_status(paths: &Paths) -> AiEngineStatus {
    let dir = models_dir(paths);
    let native_apple = cfg!(target_os = "macos");
    let runtime_ready = native_apple || file_ready(&runtime_lib_path(paths), 1_000_000);
    let matte_ready = native_apple || (runtime_ready && file_ready(&dir.join(RMBG_MODEL_FILE), 10_000_000));
    let ocr_ready = native_apple
        || (runtime_ready
            && file_ready(&dir.join(OCR_DET_FILE), 1_000_000)
            && file_ready(&dir.join(OCR_REC_FILE), 2_000_000)
            && file_ready(&dir.join(OCR_KEYS_FILE), 5_000));
    let mut total_bytes = 0u64;
    if let Ok(rd) = fs::read_dir(&dir) {
        for e in rd.flatten() {
            if let Ok(m) = e.metadata() {
                if m.is_file() {
                    total_bytes += m.len();
                }
            }
        }
    }
    AiEngineStatus {
        native_apple,
        runtime_ready,
        matte_ready,
        ocr_ready,
        models_dir: dir.to_string_lossy().into_owned(),
        total_bytes,
    }
}

#[tauri::command]
pub fn ai_engine_status(paths: State<'_, Paths>) -> AiEngineStatus {
    compute_status(&paths)
}

#[tauri::command]
pub fn ai_engine_clear(paths: State<'_, Paths>) -> Result<AiEngineStatus, String> {
    {
        let mut cache = sessions().lock().unwrap();
        cache.rmbg = None;
        cache.ocr_det = None;
        cache.ocr_rec = None;
        cache.ocr_keys = None;
    }
    let dir = models_dir(&paths);
    if dir.exists() {
        let _ = fs::remove_dir_all(&dir);
    }
    Ok(compute_status(&paths))
}

struct DownloadSpec {
    label: &'static str,
    dest_name: &'static str,
    min_bytes: u64,
    extract_zip_suffix: Option<&'static str>,
    urls: Vec<String>,
}

async fn download_with_mirrors(
    app: &AppHandle,
    kind: &str,
    step: usize,
    total_steps: usize,
    dir: &Path,
    spec: &DownloadSpec,
) -> Result<(), String> {
    let dest = dir.join(spec.dest_name);
    if file_ready(&dest, spec.min_bytes) {
        return Ok(());
    }
    fs::create_dir_all(dir).map_err(|e| format!("无法创建模型目录：{e}"))?;

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .timeout(Duration::from_secs(600))
        .user_agent("Any-Desktop/1.0")
        .build()
        .map_err(|e| format!("网络客户端初始化失败：{e}"))?;

    let mut last_err = String::new();
    for url in &spec.urls {
        let part = dir.join(format!("{}.part", spec.dest_name));
        let _ = fs::remove_file(&part);
        match stream_to_file(&client, app, kind, spec.label, step, total_steps, url, &part).await {
            Ok(bytes) if bytes >= spec.min_bytes => {
                if let Some(suffix) = spec.extract_zip_suffix {
                    extract_from_zip(&part, suffix, &dest)?;
                    let _ = fs::remove_file(&part);
                } else {
                    fs::rename(&part, &dest).map_err(|e| format!("保存模型文件失败：{e}"))?;
                }
                if file_ready(&dest, spec.min_bytes) {
                    return Ok(());
                }
                last_err = format!("{} 校验未通过，文件不完整", spec.label);
                let _ = fs::remove_file(&dest);
            }
            Ok(_) => {
                let _ = fs::remove_file(&part);
                last_err = format!("{} 下载体积异常，尝试下一个源", spec.label);
            }
            Err(e) => {
                let _ = fs::remove_file(&part);
                last_err = e;
            }
        }
    }
    Err(format!("下载 {} 失败（已自动尝试全部镜像）：{last_err}", spec.label))
}

async fn stream_to_file(
    client: &reqwest::Client,
    app: &AppHandle,
    kind: &str,
    label: &str,
    step: usize,
    total_steps: usize,
    url: &str,
    dest: &Path,
) -> Result<u64, String> {
    let mut resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("连接失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("服务器返回状态 {}", resp.status().as_u16()));
    }
    let total = resp.content_length();
    let mut file = fs::File::create(dest).map_err(|e| format!("无法写入文件：{e}"))?;
    let mut downloaded = 0u64;
    let mut last_emit = std::time::Instant::now() - Duration::from_secs(1);

    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("下载中断：{e}"))? {
        file.write_all(&chunk).map_err(|e| format!("写入失败：{e}"))?;
        downloaded += chunk.len() as u64;
        if last_emit.elapsed() >= Duration::from_millis(120) {
            last_emit = std::time::Instant::now();
            let pct = total
                .filter(|&t| t > 0)
                .map(|t| ((downloaded.saturating_mul(100)) / t).min(100) as u8)
                .unwrap_or(0);
            let _ = app.emit(
                "ai-engine-progress",
                AiDownloadProgress {
                    kind: kind.to_string(),
                    label: label.to_string(),
                    step,
                    total_steps,
                    downloaded,
                    total,
                    percent: pct,
                },
            );
        }
    }
    file.flush().map_err(|e| format!("落盘失败：{e}"))?;
    let _ = app.emit(
        "ai-engine-progress",
        AiDownloadProgress {
            kind: kind.to_string(),
            label: label.to_string(),
            step,
            total_steps,
            downloaded,
            total: Some(downloaded),
            percent: 100,
        },
    );
    Ok(downloaded)
}

fn extract_from_zip(zip_path: &Path, suffix: &str, dest: &Path) -> Result<(), String> {
    let f = fs::File::open(zip_path).map_err(|e| format!("无法打开压缩包：{e}"))?;
    let mut archive = zip::ZipArchive::new(f).map_err(|e| format!("压缩包损坏：{e}"))?;
    let suffix_lower = suffix.to_ascii_lowercase();
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let name = entry.name().replace('\\', "/").to_ascii_lowercase();
        if name.ends_with(&suffix_lower) {
            let tmp = dest.with_extension("tmp");
            let mut out = fs::File::create(&tmp).map_err(|e| format!("无法解压写入：{e}"))?;
            let mut buf = [0u8; 64 * 1024];
            loop {
                let n = entry.read(&mut buf).map_err(|e| format!("解压失败：{e}"))?;
                if n == 0 {
                    break;
                }
                out.write_all(&buf[..n]).map_err(|e| format!("写入失败：{e}"))?;
            }
            out.flush().map_err(|e| e.to_string())?;
            drop(out);
            fs::rename(&tmp, dest).map_err(|e| format!("替换文件失败：{e}"))?;
            return Ok(());
        }
    }
    Err(format!("压缩包中未找到 {suffix}"))
}

#[tauri::command]
pub async fn ai_engine_download(app: AppHandle, paths: State<'_, Paths>, kind: String) -> Result<AiEngineStatus, String> {
    if cfg!(target_os = "macos") {
        return Ok(compute_status(&paths));
    }
    let dir = models_dir(&paths);
    let need_matte = kind == "matte" || kind == "all";
    let need_ocr = kind == "ocr" || kind == "all";
    if !need_matte && !need_ocr {
        return Err("未知引擎类型".into());
    }

    let mut specs: Vec<DownloadSpec> = Vec::new();
    // 1. Microsoft 官方签名的 ONNX Runtime 1.22.0 动态库（NuGet 优先，GitHub 官方包兜底）
    if !file_ready(&runtime_lib_path(&paths), 1_000_000) {
        specs.push(DownloadSpec {
            label: "ONNX Runtime 推理引擎",
            dest_name: ORT_DLL_NAME,
            min_bytes: 1_000_000,
            extract_zip_suffix: Some("/win-x64/native/onnxruntime.dll"),
            urls: vec![
                format!("https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/{ORT_VERSION}/microsoft.ml.onnxruntime.{ORT_VERSION}.nupkg"),
                format!("https://github.com/microsoft/onnxruntime/releases/download/v{ORT_VERSION}/onnxruntime-win-x64-{ORT_VERSION}.zip"),
            ],
        });
    }
    // 2. RMBG-1.4 高精度背景去除模型（量化版 ~44 MB）
    if need_matte && !file_ready(&dir.join(RMBG_MODEL_FILE), 10_000_000) {
        specs.push(DownloadSpec {
            label: "RMBG-1.4 智能抠图模型",
            dest_name: RMBG_MODEL_FILE,
            min_bytes: 10_000_000,
            extract_zip_suffix: None,
            urls: vec![
                "https://hf-mirror.com/briaai/RMBG-1.4/resolve/main/onnx/model_quantized.onnx".into(),
                "https://huggingface.co/briaai/RMBG-1.4/resolve/main/onnx/model_quantized.onnx".into(),
            ],
        });
    }
    // 3. PP-OCRv4 中英文高精度检测 + 识别模型 + 字典（合计 ~16 MB）
    if need_ocr {
        if !file_ready(&dir.join(OCR_DET_FILE), 1_000_000) {
            specs.push(DownloadSpec {
                label: "PP-OCRv4 文字检测模型",
                dest_name: OCR_DET_FILE,
                min_bytes: 1_000_000,
                extract_zip_suffix: None,
                urls: vec![
                    "https://hf-mirror.com/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx".into(),
                    "https://huggingface.co/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_det_infer.onnx".into(),
                ],
            });
        }
        if !file_ready(&dir.join(OCR_REC_FILE), 2_000_000) {
            specs.push(DownloadSpec {
                label: "PP-OCRv4 中英识别模型",
                dest_name: OCR_REC_FILE,
                min_bytes: 2_000_000,
                extract_zip_suffix: None,
                urls: vec![
                    "https://hf-mirror.com/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_rec_infer.onnx".into(),
                    "https://huggingface.co/SWHL/RapidOCR/resolve/main/PP-OCRv4/ch_PP-OCRv4_rec_infer.onnx".into(),
                ],
            });
        }
        if !file_ready(&dir.join(OCR_KEYS_FILE), 5_000) {
            specs.push(DownloadSpec {
                label: "PP-OCRv4 字符字典",
                dest_name: OCR_KEYS_FILE,
                min_bytes: 5_000,
                extract_zip_suffix: None,
                urls: vec![
                    "https://hf-mirror.com/tolgacangoz/anytext/resolve/main/ocr/ppocr_keys_v1.txt".into(),
                    "https://huggingface.co/tolgacangoz/anytext/resolve/main/ocr/ppocr_keys_v1.txt".into(),
                    "https://raw.githubusercontent.com/PaddlePaddle/PaddleOCR/main/ppocr/utils/ppocr_keys_v1.txt".into(),
                ],
            });
        }
    }

    let total_steps = specs.len().max(1);
    for (idx, spec) in specs.iter().enumerate() {
        // GitHub release zip 内 onnxruntime.dll 路径是 lib/onnxruntime.dll，先按尾缀名兜底匹配
        let mut adjusted = DownloadSpec {
            label: spec.label,
            dest_name: spec.dest_name,
            min_bytes: spec.min_bytes,
            extract_zip_suffix: if spec.extract_zip_suffix.is_some() { Some("onnxruntime.dll") } else { None },
            urls: spec.urls.clone(),
        };
        download_with_mirrors(&app, &kind, idx + 1, total_steps, &dir, &adjusted).await?;
        let _ = &mut adjusted;
    }

    Ok(compute_status(&paths))
}

// ───────────────────────── ONNX Runtime 加载与会话管理 ─────────────────────────

fn ensure_runtime(paths: &Paths) -> Result<(), String> {
    let lib = runtime_lib_path(paths);
    if !file_ready(&lib, 1_000_000) {
        return Err("尚未下载本地 AI 推理引擎，请先点击下载按钮".into());
    }
    ORT_INIT
        .get_or_init(|| {
            ort::init_from(lib.to_string_lossy())
                .with_name("any-vision")
                .commit()
                .map_err(|e| format!("无法加载 ONNX Runtime：{e}"))?;
            Ok(())
        })
        .clone()
}

fn build_session(model_path: &Path) -> Result<Session, String> {
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(2, 6);
    Session::builder()
        .map_err(|e| format!("创建推理会话失败：{e}"))?
        .with_optimization_level(GraphOptimizationLevel::Level3)
        .map_err(|e| format!("设置优化级别失败：{e}"))?
        .with_intra_threads(threads)
        .map_err(|e| format!("设置线程数失败：{e}"))?
        .commit_from_file(model_path)
        .map_err(|e| format!("加载模型失败：{e}"))
}

// ───────────────────────── 1. RMBG-1.4 智能抠图 ─────────────────────────

fn preprocess_rmbg(rgba: &[u8], w: usize, h: usize) -> Vec<f32> {
    const S: usize = 1024;
    let mut rgb = RgbImage::new(w as u32, h as u32);
    for (i, p) in rgb.pixels_mut().enumerate() {
        let base = i * 4;
        p.0 = [rgba[base], rgba[base + 1], rgba[base + 2]];
    }
    let resized = DynamicImage::ImageRgb8(rgb).resize_exact(S as u32, S as u32, FilterType::Triangle).to_rgb8();
    let plane = S * S;
    let mut out = vec![0f32; 3 * plane];
    for y in 0..S {
        for x in 0..S {
            let px = resized.get_pixel(x as u32, y as u32).0;
            let idx = y * S + x;
            out[idx] = px[0] as f32 / 255.0 - 0.5;
            out[plane + idx] = px[1] as f32 / 255.0 - 0.5;
            out[2 * plane + idx] = px[2] as f32 / 255.0 - 0.5;
        }
    }
    out
}

fn postprocess_rmbg(raw: &[f32], out_w: usize, out_h: usize) -> Option<Vec<u8>> {
    const S: usize = 1024;
    if raw.len() < S * S {
        return None;
    }
    let slice = &raw[..S * S];
    let mut min_v = f32::INFINITY;
    let mut max_v = f32::NEG_INFINITY;
    for &v in slice {
        if v.is_finite() {
            if v < min_v { min_v = v; }
            if v > max_v { max_v = v; }
        }
    }
    let span = max_v - min_v;
    if !span.is_finite() || span < 1e-4 {
        return None;
    }
    let mut mask_u8 = vec![0u8; S * S];
    let mut fg_count = 0usize;
    for (i, &v) in slice.iter().enumerate() {
        let norm = ((v - min_v) / span).clamp(0.0, 1.0);
        let a = (norm * 255.0).round() as u8;
        if a > 32 {
            fg_count += 1;
        }
        mask_u8[i] = a;
    }
    if fg_count * 2000 < S * S {
        return None;
    }
    let gray = GrayImage::from_raw(S as u32, S as u32, mask_u8)?;
    let full = image::imageops::resize(&gray, out_w as u32, out_h as u32, FilterType::Triangle);
    Some(full.into_raw())
}

/// 运行本地 RMBG-1.4 生成与原图同尺寸的 0..255 Alpha 蒙版。
pub fn rmbg_mask(paths: &Paths, rgba: &[u8], w: usize, h: usize) -> Result<Option<Vec<u8>>, String> {
    ensure_runtime(paths)?;
    let model = models_dir(paths).join(RMBG_MODEL_FILE);
    if !file_ready(&model, 10_000_000) {
        return Err("尚未下载 RMBG-1.4 抠图模型，请先点击「一键下载并启用」".into());
    }
    let input_data = preprocess_rmbg(rgba, w, h);
    let tensor = Tensor::from_array(([1usize, 3, 1024, 1024], input_data))
        .map_err(|e| format!("构造输入张量失败：{e}"))?;

    let mut cache = sessions().lock().unwrap();
    if cache.rmbg.is_none() {
        cache.rmbg = Some(build_session(&model)?);
    }
    let session = cache.rmbg.as_mut().unwrap();
    let outputs = session
        .run(ort::inputs![tensor])
        .map_err(|e| format!("智能抠图推理失败：{e}"))?;
    let (_, data) = outputs[0]
        .try_extract_tensor::<f32>()
        .map_err(|e| format!("读取抠图输出失败：{e}"))?;
    Ok(postprocess_rmbg(data, w, h))
}

// ───────────────────────── 2. PP-OCRv4 中英文高精度识字 ─────────────────────────

#[derive(Clone, Debug)]
struct BoxRect {
    x1: usize,
    y1: usize,
    x2: usize,
    y2: usize,
}

fn preprocess_ocr_det(img: &RgbImage) -> (Vec<f32>, usize, usize, f64) {
    let (ow, oh) = (img.width() as usize, img.height() as usize);
    let max_side = ow.max(oh).max(1) as f64;
    let scale = if max_side > 960.0 { 960.0 / max_side } else { 1.0 };
    let sw = ((ow as f64 * scale).round() as usize).max(1);
    let sh = ((oh as f64 * scale).round() as usize).max(1);
    let dw = sw.div_ceil(32) * 32;
    let dh = sh.div_ceil(32) * 32;

    let resized = DynamicImage::ImageRgb8(img.clone())
        .resize_exact(sw as u32, sh as u32, FilterType::Triangle)
        .to_rgb8();

    let mean = [0.485f32, 0.456, 0.406];
    let std = [0.229f32, 0.224, 0.225];
    let plane = dw * dh;
    let mut out = vec![0f32; 3 * plane];
    for y in 0..sh {
        for x in 0..sw {
            let px = resized.get_pixel(x as u32, y as u32).0;
            let idx = y * dw + x;
            out[idx] = (px[0] as f32 / 255.0 - mean[0]) / std[0];
            out[plane + idx] = (px[1] as f32 / 255.0 - mean[1]) / std[1];
            out[2 * plane + idx] = (px[2] as f32 / 255.0 - mean[2]) / std[2];
        }
    }
    (out, dw, dh, scale)
}

/// 从 DBNet 概率图提取文本行外接框（连通域 + 置信度过滤 + unclip 膨胀 + 阅读顺序排序）。
fn extract_det_boxes(prob: &[f32], dw: usize, dh: usize, scale: f64, orig_w: usize, orig_h: usize) -> Vec<BoxRect> {
    if prob.len() < dw * dh || dw == 0 || dh == 0 {
        return Vec::new();
    }
    let thresh = 0.30f32;
    let mut visited = vec![false; dw * dh];
    let mut queue = VecDeque::new();
    let mut boxes = Vec::new();

    for sy in 0..dh {
        for sx in 0..dw {
            let start = sy * dw + sx;
            if visited[start] || prob[start] <= thresh {
                continue;
            }
            visited[start] = true;
            queue.push_back((sx, sy));
            let (mut min_x, mut max_x, mut min_y, mut max_y) = (sx, sx, sy, sy);
            let mut sum = 0f32;
            let mut cnt = 0usize;

            while let Some((cx, cy)) = queue.pop_front() {
                let p = prob[cy * dw + cx];
                sum += p;
                cnt += 1;
                if cx < min_x { min_x = cx; }
                if cx > max_x { max_x = cx; }
                if cy < min_y { min_y = cy; }
                if cy > max_y { max_y = cy; }

                let neighbors = [
                    (cx.wrapping_sub(1), cy),
                    (cx + 1, cy),
                    (cx, cy.wrapping_sub(1)),
                    (cx, cy + 1),
                ];
                for (nx, ny) in neighbors {
                    if nx < dw && ny < dh {
                        let ni = ny * dw + nx;
                        if !visited[ni] && prob[ni] > thresh {
                            visited[ni] = true;
                            queue.push_back((nx, ny));
                        }
                    }
                }
            }

            let bw = max_x - min_x + 1;
            let bh = max_y - min_y + 1;
            let mean_score = sum / cnt.max(1) as f32;
            if bw < 5 || bh < 4 || mean_score < 0.45 {
                continue;
            }

            // DBNet unclip 扩展：文字热区比真实字形略收缩，向外扩回完整字框
            let pad_y = (bh as f64 * 0.45).max(2.0);
            let pad_x = (bh as f64 * 0.65).max(3.0);
            let ox1 = (((min_x as f64 - pad_x) / scale).floor().max(0.0) as usize).min(orig_w.saturating_sub(1));
            let oy1 = (((min_y as f64 - pad_y) / scale).floor().max(0.0) as usize).min(orig_h.saturating_sub(1));
            let ox2 = (((max_x as f64 + 1.0 + pad_x) / scale).ceil() as usize).min(orig_w);
            let oy2 = (((max_y as f64 + 1.0 + pad_y) / scale).ceil() as usize).min(orig_h);
            if ox2 > ox1 + 4 && oy2 > oy1 + 4 {
                boxes.push(BoxRect { x1: ox1, y1: oy1, x2: ox2, y2: oy2 });
            }
        }
    }

    // 按从上到下（同行按从左到右）阅读顺序排序
    boxes.sort_by_key(|b| (b.y1, b.x1));
    let mut i = 0;
    while i + 1 < boxes.len() {
        let mut j = i + 1;
        let line_h = (boxes[i].y2 - boxes[i].y1).max(10);
        while j < boxes.len() && boxes[j].y1.abs_diff(boxes[i].y1) <= line_h / 2 {
            j += 1;
        }
        boxes[i..j].sort_by_key(|b| b.x1);
        i = j;
    }
    boxes
}

fn preprocess_ocr_rec(crop: &RgbImage) -> (Vec<f32>, usize) {
    const H: usize = 48;
    let (cw, ch) = (crop.width().max(1) as f64, crop.height().max(1) as f64);
    let rw = ((cw * (H as f64 / ch)).ceil() as usize).clamp(16, 1280);
    let resized = DynamicImage::ImageRgb8(crop.clone())
        .resize_exact(rw as u32, H as u32, FilterType::Triangle)
        .to_rgb8();
    let plane = H * rw;
    let mut out = vec![0f32; 3 * plane];
    for y in 0..H {
        for x in 0..rw {
            let px = resized.get_pixel(x as u32, y as u32).0;
            let idx = y * rw + x;
            out[idx] = (px[0] as f32 / 255.0 - 0.5) / 0.5;
            out[plane + idx] = (px[1] as f32 / 255.0 - 0.5) / 0.5;
            out[2 * plane + idx] = (px[2] as f32 / 255.0 - 0.5) / 0.5;
        }
    }
    (out, rw)
}

fn ctc_decode(probs: &[f32], steps: usize, classes: usize, keys: &[String]) -> (String, f32) {
    if steps == 0 || classes == 0 || probs.len() < steps * classes {
        return (String::new(), 0.0);
    }
    let mut text = String::new();
    let mut prev = 0usize;
    let mut conf_sum = 0f32;
    let mut conf_cnt = 0usize;

    for t in 0..steps {
        let row = &probs[t * classes..(t + 1) * classes];
        let mut best_idx = 0usize;
        let mut best_val = f32::NEG_INFINITY;
        for (c, &v) in row.iter().enumerate() {
            if v > best_val {
                best_val = v;
                best_idx = c;
            }
        }
        if best_idx != 0 && best_idx != prev {
            let k = best_idx - 1;
            if let Some(ch) = keys.get(k) {
                text.push_str(ch);
            } else if k == keys.len() {
                text.push(' ');
            }
            conf_sum += best_val.clamp(0.0, 1.0);
            conf_cnt += 1;
        }
        prev = best_idx;
    }
    let avg_conf = if conf_cnt > 0 { conf_sum / conf_cnt as f32 } else { 0.0 };
    (text.trim().to_string(), avg_conf)
}

/// 运行本地 PP-OCRv4 对图片做中英文文字识别，返回归一化坐标行列表。
pub fn ocr_recognize(paths: &Paths, img_path: &Path) -> Result<(usize, usize, Vec<OcrLine>), String> {
    ensure_runtime(paths)?;
    let dir = models_dir(paths);
    let det_path = dir.join(OCR_DET_FILE);
    let rec_path = dir.join(OCR_REC_FILE);
    let keys_path = dir.join(OCR_KEYS_FILE);
    if !file_ready(&det_path, 1_000_000) || !file_ready(&rec_path, 2_000_000) || !file_ready(&keys_path, 5_000) {
        return Err("尚未下载 PP-OCRv4 文字识别模型，请先点击「一键下载并启用」".into());
    }

    let dyn_img = image::open(img_path).map_err(|e| format!("无法打开图片：{e}"))?;
    let rgb = dyn_img.to_rgb8();
    let (orig_w, orig_h) = (rgb.width() as usize, rgb.height() as usize);
    if orig_w == 0 || orig_h == 0 {
        return Err("图片尺寸无效".into());
    }

    let (det_input, dw, dh, scale) = preprocess_ocr_det(&rgb);
    let det_tensor = Tensor::from_array(([1usize, 3, dh, dw], det_input))
        .map_err(|e| format!("构造检测输入失败：{e}"))?;

    let mut cache = sessions().lock().unwrap();
    if cache.ocr_det.is_none() {
        cache.ocr_det = Some(build_session(&det_path)?);
    }
    if cache.ocr_rec.is_none() {
        cache.ocr_rec = Some(build_session(&rec_path)?);
    }
    if cache.ocr_keys.is_none() {
        let raw = fs::read_to_string(&keys_path).map_err(|e| format!("读取字典失败：{e}"))?;
        let keys: Vec<String> = raw
            .lines()
            .map(|l| l.trim_end_matches('\r').to_string())
            .collect();
        cache.ocr_keys = Some(keys);
    }

    let boxes = {
        let det = cache.ocr_det.as_mut().unwrap();
        let outputs = det
            .run(ort::inputs![det_tensor])
            .map_err(|e| format!("文字区域检测失败：{e}"))?;
        let (_, prob) = outputs[0]
            .try_extract_tensor::<f32>()
            .map_err(|e| format!("读取检测输出失败：{e}"))?;
        extract_det_boxes(prob, dw, dh, scale, orig_w, orig_h)
    };

    let keys = cache.ocr_keys.as_ref().unwrap().clone();
    let rec = cache.ocr_rec.as_mut().unwrap();
    let mut lines = Vec::new();

    for b in boxes {
        let bw = b.x2 - b.x1;
        let bh = b.y2 - b.y1;
        let crop = image::imageops::crop_imm(&rgb, b.x1 as u32, b.y1 as u32, bw as u32, bh as u32).to_image();
        let (rec_input, rw) = preprocess_ocr_rec(&crop);
        let Ok(rec_tensor) = Tensor::from_array(([1usize, 3, 48, rw], rec_input)) else { continue };
        let Ok(outputs) = rec.run(ort::inputs![rec_tensor]) else { continue };
        let Ok((shape, data)) = outputs[0].try_extract_tensor::<f32>() else { continue };
        if shape.len() < 3 {
            continue;
        }
        let steps = shape[1] as usize;
        let classes = shape[2] as usize;
        let (text, conf) = ctc_decode(data, steps, classes, &keys);
        if text.is_empty() || conf < 0.25 {
            continue;
        }
        lines.push(OcrLine {
            text,
            x: b.x1 as f64 / orig_w as f64,
            y: b.y1 as f64 / orig_h as f64,
            w: bw as f64 / orig_w as f64,
            h: bh as f64 / orig_h as f64,
            conf,
        });
    }

    Ok((orig_w, orig_h, lines))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ctc_decode_collapses_blanks_and_duplicates() {
        let keys = vec!["你".into(), "好".into(), "A".into()];
        // 5 timesteps, 5 classes: 0=blank, 1=你, 2=好, 3=A, 4=space
        let classes = 5;
        let mut probs = vec![0.01f32; 6 * classes];
        let picks = [(0, 1, 0.95), (1, 1, 0.92), (2, 0, 0.99), (3, 2, 0.90), (4, 4, 0.85), (5, 3, 0.94)];
        for (t, c, v) in picks {
            probs[t * classes + c] = v;
        }
        let (txt, conf) = ctc_decode(&probs, 6, classes, &keys);
        assert_eq!(txt, "你好 A");
        assert!(conf > 0.88);
    }

    #[test]
    fn det_box_extraction_orders_reading_lines() {
        let (dw, dh) = (64usize, 64usize);
        let mut prob = vec![0.0f32; dw * dh];
        // Line 1 right box (x=36..52, y=8..16) & left box (x=6..24, y=9..17)
        for y in 8..16 {
            for x in 36..52 { prob[y * dw + x] = 0.85; }
        }
        for y in 9..17 {
            for x in 6..24 { prob[y * dw + x] = 0.9; }
        }
        // Line 2 box (x=10..40, y=40..48)
        for y in 40..48 {
            for x in 10..40 { prob[y * dw + x] = 0.88; }
        }
        let boxes = extract_det_boxes(&prob, dw, dh, 1.0, 64, 64);
        assert_eq!(boxes.len(), 3);
        assert!(boxes[0].x1 < boxes[1].x1);
        assert!(boxes[2].y1 > boxes[0].y1);
    }

    #[test]
    fn rmbg_postprocess_normalizes_and_resizes_alpha() {
        let mut raw = vec![0.1f32; 1024 * 1024];
        for y in 200..800 {
            for x in 200..800 {
                raw[y * 1024 + x] = 0.9;
            }
        }
        let mask = postprocess_rmbg(&raw, 64, 32).unwrap();
        assert_eq!(mask.len(), 64 * 32);
        assert!(mask[16 * 64 + 32] > 200);
        assert!(mask[0] < 30);
    }
}
