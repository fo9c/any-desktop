//! 界面读取本地缓存文件（X 采集的缩略图、头像、视频、GIF 预览）用的协议：`xcache://localhost/<编码后的绝对路径>`。
//!
//! 替代 Tauri 自带的 asset 协议。asset 协议在 tokio 线程里直接回包给 WebKit，
//! 和 WebKit 在主线程取消请求（窗口退到后台、视频暂停时常见）互相竞争，0.9.1 因此闲置时崩溃。
//! 这里文件在后台线程读，回包统一交给主线程，和取消请求排队执行，不再竞争。
//! 只放行数据目录下的 cache/，其它路径一律 403。

use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use tauri::http::{header, Request, Response, StatusCode};
use tauri::{AppHandle, Manager, Runtime, UriSchemeContext, UriSchemeResponder};

use super::storage::Paths;

pub const SCHEME: &str = "xcache";

/// 单次范围请求最多回 1MB，视频按需分段加载，不整片读进内存
const MAX_CHUNK: u64 = 1024 * 1024;

pub fn handle<R: Runtime>(ctx: UriSchemeContext<'_, R>, request: Request<Vec<u8>>, responder: UriSchemeResponder) {
    let app = ctx.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let response = respond(&app, &request).unwrap_or_else(|status| empty(status));
        // 回包放到主线程：与 WebKit 的取消请求串行，避免给已停止的请求回数据
        let _ = app.clone().run_on_main_thread(move || responder.respond(response));
    });
}

fn empty(status: StatusCode) -> Response<Vec<u8>> {
    let mut r = Response::new(Vec::new());
    *r.status_mut() = status;
    r
}

fn respond<R: Runtime>(app: &AppHandle<R>, request: &Request<Vec<u8>>) -> Result<Response<Vec<u8>>, StatusCode> {
    let paths = app.try_state::<Paths>().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let path = allowed_path(&paths.cache, request.uri().path()).ok_or(StatusCode::FORBIDDEN)?;
    let mut file = std::fs::File::open(&path).map_err(|_| StatusCode::NOT_FOUND)?;
    let len = file.metadata().map_err(|_| StatusCode::NOT_FOUND)?.len();
    let mime = mime_of(&path);

    let range = request.headers().get(header::RANGE).and_then(|v| v.to_str().ok());
    let builder = Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, "no-cache");

    let Some(range) = range else {
        let mut body = Vec::with_capacity(len as usize);
        file.read_to_end(&mut body).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        return builder.status(StatusCode::OK).body(body).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR);
    };

    let Some((start, end)) = parse_range(range, len) else {
        return Response::builder()
            .status(StatusCode::RANGE_NOT_SATISFIABLE)
            .header(header::CONTENT_RANGE, format!("bytes */{len}"))
            .body(Vec::new())
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR);
    };
    let end = end.min(start.saturating_add(MAX_CHUNK - 1));
    let n = end - start + 1;
    let mut body = Vec::with_capacity(n as usize);
    file.seek(SeekFrom::Start(start)).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    file.take(n).read_to_end(&mut body).map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    // 文件在读的过程中被换掉/截短时按实际读到的长度回
    let end = start + (body.len() as u64).max(1) - 1;
    builder
        .status(StatusCode::PARTIAL_CONTENT)
        .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{len}"))
        .body(body)
        .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)
}

/// 解码 URL 路径，规范化后必须仍在 cache 目录里
fn allowed_path(cache: &Path, uri_path: &str) -> Option<PathBuf> {
    let raw = percent_decode(uri_path.strip_prefix('/').unwrap_or(uri_path))?;
    let p = std::fs::canonicalize(PathBuf::from(raw)).ok()?;
    let root = std::fs::canonicalize(cache).ok()?;
    (p.starts_with(&root) && p.is_file()).then_some(p)
}

fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let hex = std::str::from_utf8(b.get(i + 1..i + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// 只支持单段范围：bytes=a-b / bytes=a- / bytes=-n（多段时取第一段）
fn parse_range(h: &str, len: u64) -> Option<(u64, u64)> {
    if len == 0 {
        return None;
    }
    let spec = h.trim().strip_prefix("bytes=")?.split(',').next()?.trim();
    let (a, b) = spec.split_once('-')?;
    let (start, end) = if a.is_empty() {
        let n: u64 = b.parse().ok()?;
        if n == 0 {
            return None;
        }
        (len.saturating_sub(n), len - 1)
    } else {
        let start: u64 = a.parse().ok()?;
        let end = if b.is_empty() { len - 1 } else { b.parse::<u64>().ok()?.min(len - 1) };
        (start, end)
    };
    (start <= end && start < len).then_some((start, end))
}

fn mime_of(p: &Path) -> &'static str {
    match p.extension().and_then(|e| e.to_str()).map(|e| e.to_ascii_lowercase()).as_deref() {
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("mp4" | "m4v") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("webm") => "video/webm",
        Some("mkv") => "video/x-matroska",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges() {
        assert_eq!(parse_range("bytes=0-1", 10), Some((0, 1)));
        assert_eq!(parse_range("bytes=5-", 10), Some((5, 9)));
        assert_eq!(parse_range("bytes=-3", 10), Some((7, 9)));
        assert_eq!(parse_range("bytes=0-99", 10), Some((0, 9)));
        assert_eq!(parse_range("bytes=10-", 10), None);
        assert_eq!(parse_range("bytes=4-2", 10), None);
        assert_eq!(parse_range("bytes=-0", 10), None);
        assert_eq!(parse_range("bytes=0-", 0), None);
        assert_eq!(parse_range("items=0-1", 10), None);
    }

    #[test]
    fn decode_and_scope() {
        assert_eq!(percent_decode("%2FUsers%2Fa%20b.jpg").as_deref(), Some("/Users/a b.jpg"));
        assert_eq!(percent_decode("%E5%B7%A5").as_deref(), Some("工"));
        assert_eq!(percent_decode("%2"), None);
        let dir = std::env::temp_dir().join("xcache-test");
        let cache = dir.join("cache");
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(cache.join("a.jpg"), b"x").unwrap();
        std::fs::write(dir.join("secret.txt"), b"x").unwrap();
        let enc = |p: &Path| p.to_string_lossy().replace('/', "%2F");
        assert!(allowed_path(&cache, &format!("/{}", enc(&cache.join("a.jpg")))).is_some());
        assert!(allowed_path(&cache, &format!("/{}", enc(&dir.join("secret.txt")))).is_none());
        assert!(allowed_path(&cache, &format!("/{}", enc(&cache.join("../secret.txt")))).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
