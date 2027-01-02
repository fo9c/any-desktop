//! 手机扫码免装 App 局域网双向快传：
//! 复用 lan.rs 的 45822 端口（通过首字节探测区分 Any-to-Any JSON 与手机浏览器 HTTP），
//! 零额外端口、零外网依赖、按需开启 + 一次性随机口令鉴权。

use std::collections::HashMap;
#[cfg(target_os = "macos")]
use std::net::Ipv4Addr;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::time::Instant;

use qrcode::render::svg;
use qrcode::QrCode;
use serde::Serialize;
use tokio::fs::File;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tauri::{AppHandle, Manager, Runtime, State};

use super::lan::{
    emit_peers, is_image_name, is_lan_ipv4, primary_local_ip, random_hex, sanitize_filename,
    save_preview_from_file, unique_dest, upsert_transfer, LanState, TransferView,
};
use super::storage::{now_ms, Paths};

pub const MOBILE_PEER_ID: &str = "__mobile_web__";
pub const MOBILE_CONNECTED_TTL_MS: i64 = 12_000;
const HTTP_CHUNK: usize = 512 * 1024;
const MAX_HTTP_HEADER_BYTES: usize = 32 * 1024;
const MAX_TEXT_BODY_BYTES: usize = 1024 * 1024;
const MAX_OUTBOUND_CACHE_FILES: usize = 30;

#[derive(Clone, Debug, Default)]
pub struct MobileSession {
    pub active: bool,
    pub token: String,
    pub selected_ip: Option<String>,
    pub client_label: Option<String>,
    pub last_seen_ts: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct MobileSessionView {
    pub active: bool,
    pub token: String,
    pub ip: String,
    pub ips: Vec<String>,
    pub port: u16,
    pub url: String,
    pub qr_svg: String,
    pub connected: bool,
    pub client_label: Option<String>,
    pub last_seen_ts: i64,
}

#[derive(Clone, Debug, Serialize)]
struct MobileFeedItem {
    id: String,
    direction: String,
    kind: String,
    name: String,
    text: Option<String>,
    is_image: bool,
    size: u64,
    transferred: u64,
    speed_bps: Option<u64>,
    status: String,
    ts: i64,
}

/// 枚举本机所有真实局域网 IPv4（过滤 Clash FakeIP 198.18.x.x、环回与链路本地地址）。
pub fn all_local_ips() -> Vec<String> {
    let mut out = Vec::new();
    if let Some(primary) = primary_local_ip() {
        out.push(primary);
    }
    #[cfg(target_os = "macos")]
    for iface in ["en0", "en1", "en2", "en3", "en4", "en5", "en6", "bridge0"] {
        if let Ok(res) = std::process::Command::new("/usr/sbin/ipconfig")
            .args(["getifaddr", iface])
            .output()
        {
            if res.status.success() {
                let s = String::from_utf8_lossy(&res.stdout).trim().to_string();
                if let Ok(ip) = s.parse::<Ipv4Addr>() {
                    if is_lan_ipv4(ip) && !out.contains(&s) {
                        out.push(s);
                    }
                }
            }
        }
    }
    for target in ["192.168.0.1:80", "192.168.1.1:80", "10.0.0.1:80", "172.16.0.1:80"] {
        if let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") {
            if sock.connect(target).is_ok() {
                if let Ok(SocketAddr::V4(v4)) = sock.local_addr() {
                    if is_lan_ipv4(*v4.ip()) {
                        let s = v4.ip().to_string();
                        if !out.contains(&s) {
                            out.push(s);
                        }
                    }
                }
            }
        }
    }
    out
}

pub fn render_qr_svg(content: &str) -> String {
    if content.is_empty() {
        return String::new();
    }
    match QrCode::new(content.as_bytes()) {
        Ok(code) => code
            .render::<svg::Color>()
            .min_dimensions(180, 180)
            .quiet_zone(true)
            .dark_color(svg::Color("#111827"))
            .light_color(svg::Color("#ffffff"))
            .build(),
        Err(_) => String::new(),
    }
}

pub fn build_mobile_view(session: &MobileSession, port: u16) -> MobileSessionView {
    let ips = all_local_ips();
    let ip = session
        .selected_ip
        .as_ref()
        .filter(|chosen| ips.contains(chosen))
        .cloned()
        .or_else(|| ips.first().cloned())
        .unwrap_or_else(|| "127.0.0.1".into());
    let url = if session.active && !session.token.is_empty() && port > 0 {
        format!("http://{ip}:{port}/m?t={}", session.token)
    } else {
        String::new()
    };
    let qr_svg = render_qr_svg(&url);
    let connected = session.active
        && session.last_seen_ts > 0
        && now_ms() - session.last_seen_ts <= MOBILE_CONNECTED_TTL_MS;
    MobileSessionView {
        active: session.active,
        token: if session.active { session.token.clone() } else { String::new() },
        ip,
        ips,
        port,
        url,
        qr_svg,
        connected,
        client_label: if connected { session.client_label.clone() } else { None },
        last_seen_ts: session.last_seen_ts,
    }
}

pub fn prune_outbound_cache(dir: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<(std::time::SystemTime, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let m = e.metadata().ok()?;
            m.is_file()
                .then(|| (m.modified().unwrap_or(std::time::UNIX_EPOCH), p))
        })
        .collect();
    if entries.len() <= MAX_OUTBOUND_CACHE_FILES {
        return;
    }
    let drop_n = entries.len().saturating_sub(MAX_OUTBOUND_CACHE_FILES);
    entries.sort_by_key(|(t, _)| *t);
    for (_, p) in entries.into_iter().take(drop_n) {
        let _ = std::fs::remove_file(p);
    }
}

// ---------- Tauri 命令 ----------

#[tauri::command]
pub fn lan_mobile_status(lan: State<'_, LanState>) -> MobileSessionView {
    lan.mobile_view()
}

#[tauri::command]
pub fn lan_mobile_start(
    app: AppHandle,
    lan: State<'_, LanState>,
    ip: Option<String>,
) -> MobileSessionView {
    let view = lan.mobile_start(ip);
    emit_peers(&app);
    view
}

#[tauri::command]
pub fn lan_mobile_refresh(app: AppHandle, lan: State<'_, LanState>) -> MobileSessionView {
    let view = lan.mobile_refresh();
    emit_peers(&app);
    view
}

#[tauri::command]
pub fn lan_mobile_stop(app: AppHandle, lan: State<'_, LanState>) -> MobileSessionView {
    let view = lan.mobile_stop();
    emit_peers(&app);
    view
}

// ---------- HTTP 工具函数 ----------

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                    out.push((h << 4) | l);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_encode_filename(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 2);
    for b in s.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(*b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn parse_query(raw: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in raw.split('&') {
        if pair.is_empty() {
            continue;
        }
        let mut it = pair.splitn(2, '=');
        let k = percent_decode(it.next().unwrap_or(""));
        let v = percent_decode(it.next().unwrap_or(""));
        if !k.is_empty() {
            map.insert(k, v);
        }
    }
    map
}

fn parse_client_label(ua: &str) -> String {
    let lower = ua.to_ascii_lowercase();
    if lower.contains("iphone") {
        "iPhone".into()
    } else if lower.contains("ipad") {
        "iPad".into()
    } else if lower.contains("harmonyos") || lower.contains("openharmony") {
        "鸿蒙手机".into()
    } else if lower.contains("android") {
        if lower.contains("micromessenger") {
            "安卓微信".into()
        } else {
            "安卓手机".into()
        }
    } else if lower.contains("macintosh") {
        "Mac 浏览器".into()
    } else if lower.contains("windows") {
        "Windows 浏览器".into()
    } else {
        "手机浏览器".into()
    }
}

fn mime_for_name(name: &str) -> &'static str {
    match Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("bmp") => "image/bmp",
        Some("heic" | "heif") => "image/heic",
        Some("mp4") => "video/mp4",
        Some("mov") => "video/quicktime",
        Some("pdf") => "application/pdf",
        Some("txt" | "log" | "md") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

async fn write_http_response(
    stream: &mut TcpStream,
    status: &str,
    content_type: &str,
    body: &[u8],
) -> Result<(), String> {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream
        .write_all(head.as_bytes())
        .await
        .map_err(|e| format!("写入 HTTP 响应头失败：{e}"))?;
    stream
        .write_all(body)
        .await
        .map_err(|e| format!("写入 HTTP 响应体失败：{e}"))?;
    let _ = stream.flush().await;
    Ok(())
}

async fn read_http_head(
    reader: &mut BufReader<TcpStream>,
) -> Result<(String, String, HashMap<String, String>), String> {
    let mut req_line = String::new();
    let n = reader
        .read_line(&mut req_line)
        .await
        .map_err(|e| format!("读取 HTTP 请求行失败：{e}"))?;
    if n == 0 {
        return Err("连接已关闭".into());
    }
    let mut parts = req_line.trim().split_whitespace();
    let method = parts.next().unwrap_or("").to_string();
    let target = parts.next().unwrap_or("/").to_string();

    let mut headers = HashMap::new();
    let mut total = req_line.len();
    loop {
        let mut line = String::new();
        let bytes = reader
            .read_line(&mut line)
            .await
            .map_err(|e| format!("读取 HTTP 头失败：{e}"))?;
        if bytes == 0 {
            break;
        }
        total += bytes;
        if total > MAX_HTTP_HEADER_BYTES {
            return Err("HTTP 请求头过大".into());
        }
        let trimmed = line.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }
    Ok((method, target, headers))
}

// ---------- 核心 HTTP 处理入口 ----------

pub async fn handle_http<R: Runtime>(
    app: AppHandle<R>,
    lan: LanState,
    stream: TcpStream,
    _addr: SocketAddr,
) -> Result<(), String> {
    let _ = stream.set_nodelay(true);
    let mut reader = BufReader::with_capacity(HTTP_CHUNK, stream);
    let (method, target, headers) = read_http_head(&mut reader).await?;

    let (path, raw_query) = target.split_once('?').unwrap_or((target.as_str(), ""));
    let query = parse_query(raw_query);
    let token = query
        .get("t")
        .cloned()
        .or_else(|| headers.get("x-any-token").cloned())
        .unwrap_or_default();

    if method == "OPTIONS" {
        return write_http_response(reader.get_mut(), "204 No Content", "text/plain", b"").await;
    }

    let authorized = lan.verify_mobile_token(&token);
    if !authorized {
        if path == "/" || path == "/m" {
            return write_http_response(
                reader.get_mut(),
                "403 Forbidden",
                "text/html; charset=utf-8",
                EXPIRED_HTML.as_bytes(),
            )
            .await;
        }
        return write_http_response(
            reader.get_mut(),
            "403 Forbidden",
            "application/json; charset=utf-8",
            r#"{"ok":false,"error":"会话已关闭或口令无效，请在电脑端重新扫码"}"#.as_bytes(),
        )
        .await;
    }

    let ua = headers.get("user-agent").map(String::as_str).unwrap_or("");
    let client_label = parse_client_label(ua);
    if lan.touch_mobile_client(&client_label) {
        emit_peers(&app);
    }

    match (method.as_str(), path) {
        ("GET", "/" | "/m") => {
            write_http_response(
                reader.get_mut(),
                "200 OK",
                "text/html; charset=utf-8",
                MOBILE_HTML.as_bytes(),
            )
            .await
        }
        ("GET", "/m/api/items") => {
            let (device_name, items) = lan.mobile_feed_snapshot();
            let feed: Vec<MobileFeedItem> = items
                .into_iter()
                .map(|t| MobileFeedItem {
                    id: t.id,
                    direction: t.direction,
                    kind: t.kind,
                    name: t.name,
                    text: t.text,
                    is_image: t.is_image,
                    size: t.size,
                    transferred: t.transferred,
                    speed_bps: t.speed_bps,
                    status: t.status,
                    ts: t.ts,
                })
                .collect();
            let payload = serde_json::json!({
                "ok": true,
                "device_name": device_name,
                "client_label": client_label,
                "items": feed,
            });
            let bytes = serde_json::to_vec(&payload).unwrap_or_else(|_| b"{}".to_vec());
            write_http_response(
                reader.get_mut(),
                "200 OK",
                "application/json; charset=utf-8",
                &bytes,
            )
            .await
        }
        ("POST", "/m/api/text") => {
            let len: usize = headers
                .get("content-length")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            if len == 0 || len > MAX_TEXT_BODY_BYTES {
                return write_http_response(
                    reader.get_mut(),
                    "400 Bad Request",
                    "application/json; charset=utf-8",
                    r#"{"ok":false,"error":"文本为空或超过 1 MB 限制"}"#.as_bytes(),
                )
                .await;
            }
            let mut body = vec![0u8; len];
            reader
                .read_exact(&mut body)
                .await
                .map_err(|e| format!("读取文本失败：{e}"))?;
            #[derive(serde::Deserialize)]
            struct TextReq {
                text: String,
            }
            let text = serde_json::from_slice::<TextReq>(&body)
                .map(|r| r.text)
                .unwrap_or_else(|_| String::from_utf8_lossy(&body).into_owned());
            if text.trim().is_empty() {
                return write_http_response(
                    reader.get_mut(),
                    "400 Bad Request",
                    "application/json; charset=utf-8",
                    r#"{"ok":false,"error":"不能发送空内容"}"#.as_bytes(),
                )
                .await;
            }
            let tid = random_hex(8);
            let preview: String = text.chars().take(48).collect();
            let size = text.len() as u64;
            let item = TransferView {
                id: tid.clone(),
                direction: "receive".into(),
                kind: "text".into(),
                peer_id: MOBILE_PEER_ID.into(),
                peer_name: client_label,
                name: preview,
                text: Some(text),
                path: None,
                preview_path: None,
                is_image: false,
                size,
                transferred: size,
                speed_bps: None,
                status: "done".into(),
                error: None,
                ts: now_ms(),
            };
            upsert_transfer(&app, &lan, item, true);
            let resp = serde_json::json!({ "ok": true, "id": tid });
            let bytes = serde_json::to_vec(&resp).unwrap_or_else(|_| b"{}".to_vec());
            write_http_response(
                reader.get_mut(),
                "200 OK",
                "application/json; charset=utf-8",
                &bytes,
            )
            .await
        }
        ("POST", "/m/api/upload") => {
            let content_len: u64 = headers
                .get("content-length")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            if content_len == 0 {
                return write_http_response(
                    reader.get_mut(),
                    "400 Bad Request",
                    "application/json; charset=utf-8",
                    r#"{"ok":false,"error":"文件大小为空或缺少 Content-Length"}"#.as_bytes(),
                )
                .await;
            }
            let raw_name = query
                .get("name")
                .cloned()
                .or_else(|| headers.get("x-file-name").map(|v| percent_decode(v)))
                .unwrap_or_else(|| format!("手机文件-{}.bin", now_ms()));
            let clean_name = sanitize_filename(&raw_name);
            let save_dir = lan.effective_save_dir_copy();
            if let Err(e) = tokio::fs::create_dir_all(&save_dir).await {
                let err_json = serde_json::json!({ "ok": false, "error": format!("无法创建下载目录：{e}") });
                let bytes = serde_json::to_vec(&err_json).unwrap_or_else(|_| b"{}".to_vec());
                return write_http_response(
                    reader.get_mut(),
                    "500 Internal Server Error",
                    "application/json; charset=utf-8",
                    &bytes,
                )
                .await;
            }

            let tid = random_hex(8);
            let is_img = is_image_name(&clean_name);
            let mut item = TransferView {
                id: tid.clone(),
                direction: "receive".into(),
                kind: "file".into(),
                peer_id: MOBILE_PEER_ID.into(),
                peer_name: client_label,
                name: clean_name.clone(),
                text: None,
                path: None,
                preview_path: None,
                is_image: is_img,
                size: content_len,
                transferred: 0,
                speed_bps: None,
                status: "transferring".into(),
                error: None,
                ts: now_ms(),
            };
            upsert_transfer(&app, &lan, item.clone(), true);

            let tmp_path = save_dir.join(format!(".any-mobile-{tid}.part"));
            let mut file = match File::create(&tmp_path).await {
                Ok(f) => f,
                Err(e) => {
                    item.status = "failed".into();
                    item.error = Some(format!("创建文件失败：{e}"));
                    upsert_transfer(&app, &lan, item, true);
                    return write_http_response(
                        reader.get_mut(),
                        "500 Internal Server Error",
                        "application/json; charset=utf-8",
                        r#"{"ok":false,"error":"写入本地文件失败"}"#.as_bytes(),
                    )
                    .await;
                }
            };

            let mut buf = vec![0u8; HTTP_CHUNK];
            let mut remaining = content_len;
            let mut received = 0u64;
            let started = Instant::now();
            let recv_res: Result<(), String> = async {
                while remaining > 0 {
                    let want = (remaining as usize).min(buf.len());
                    let n = reader
                        .read(&mut buf[..want])
                        .await
                        .map_err(|e| format!("接收中断：{e}"))?;
                    if n == 0 {
                        return Err("手机端提前断开连接".into());
                    }
                    file.write_all(&buf[..n])
                        .await
                        .map_err(|e| format!("写入磁盘失败：{e}"))?;
                    remaining -= n as u64;
                    received += n as u64;
                    item.transferred = received;
                    let elapsed = started.elapsed().as_secs_f64();
                    if elapsed > 0.01 {
                        item.speed_bps = Some((received as f64 / elapsed) as u64);
                    }
                    upsert_transfer(&app, &lan, item.clone(), false);
                }
                file.flush()
                    .await
                    .map_err(|e| format!("刷新文件失败：{e}"))?;
                Ok(())
            }
            .await;

            drop(file);
            if let Err(e) = recv_res {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                item.status = "failed".into();
                item.error = Some(e.clone());
                upsert_transfer(&app, &lan, item, true);
                let resp = serde_json::json!({ "ok": false, "error": e });
                let bytes = serde_json::to_vec(&resp).unwrap_or_else(|_| b"{}".to_vec());
                return write_http_response(
                    reader.get_mut(),
                    "500 Internal Server Error",
                    "application/json; charset=utf-8",
                    &bytes,
                )
                .await;
            }

            let dest = unique_dest(&save_dir, &clean_name);
            if let Err(e) = tokio::fs::rename(&tmp_path, &dest).await {
                let _ = tokio::fs::remove_file(&tmp_path).await;
                item.status = "failed".into();
                item.error = Some(format!("保存文件失败：{e}"));
                upsert_transfer(&app, &lan, item, true);
                return write_http_response(
                    reader.get_mut(),
                    "500 Internal Server Error",
                    "application/json; charset=utf-8",
                    r#"{"ok":false,"error":"保存文件失败"}"#.as_bytes(),
                )
                .await;
            }

            let preview_path = if is_img {
                let paths = app.state::<Paths>();
                save_preview_from_file(&paths, &tid, &clean_name, &dest)
            } else {
                None
            };
            let secs = started.elapsed().as_secs_f64();
            item.status = "done".into();
            item.transferred = content_len;
            item.path = Some(dest.to_string_lossy().into_owned());
            item.preview_path = preview_path;
            if secs > 0.001 {
                item.speed_bps = Some((content_len as f64 / secs) as u64);
            }
            upsert_transfer(&app, &lan, item, true);

            let resp = serde_json::json!({
                "ok": true,
                "id": tid,
                "name": clean_name,
                "size": content_len,
            });
            let bytes = serde_json::to_vec(&resp).unwrap_or_else(|_| b"{}".to_vec());
            write_http_response(
                reader.get_mut(),
                "200 OK",
                "application/json; charset=utf-8",
                &bytes,
            )
            .await
        }
        ("GET", p) if p.starts_with("/m/api/file/") => {
            let id = p.trim_start_matches("/m/api/file/");
            let inline = query.get("inline").map(|v| v == "1").unwrap_or(false);
            let Some((file_path, file_name)) = lan.mobile_file_path(id) else {
                return write_http_response(
                    reader.get_mut(),
                    "404 Not Found",
                    "application/json; charset=utf-8",
                    r#"{"ok":false,"error":"文件不存在或已过期"}"#.as_bytes(),
                )
                .await;
            };
            let meta = match tokio::fs::metadata(&file_path).await {
                Ok(m) if m.is_file() => m,
                _ => {
                    return write_http_response(
                        reader.get_mut(),
                        "404 Not Found",
                        "application/json; charset=utf-8",
                        r#"{"ok":false,"error":"原文件已被移动或删除"}"#.as_bytes(),
                    )
                    .await;
                }
            };
            let mut file = match File::open(&file_path).await {
                Ok(f) => f,
                Err(_) => {
                    return write_http_response(
                        reader.get_mut(),
                        "500 Internal Server Error",
                        "application/json; charset=utf-8",
                        r#"{"ok":false,"error":"无法读取文件"}"#.as_bytes(),
                    )
                    .await;
                }
            };
            let mime = mime_for_name(&file_name);
            let disp = if inline {
                "inline".to_string()
            } else {
                format!(
                    "attachment; filename=\"download\"; filename*=UTF-8''{}",
                    percent_encode_filename(&file_name)
                )
            };
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nContent-Disposition: {disp}\r\nCache-Control: private, max-age=300\r\nConnection: close\r\n\r\n",
                meta.len()
            );
            let sock = reader.get_mut();
            sock.write_all(head.as_bytes())
                .await
                .map_err(|e| format!("写入文件响应头失败：{e}"))?;
            let mut buf = vec![0u8; HTTP_CHUNK];
            loop {
                let n = file
                    .read(&mut buf)
                    .await
                    .map_err(|e| format!("读取本地文件失败：{e}"))?;
                if n == 0 {
                    break;
                }
                sock.write_all(&buf[..n])
                    .await
                    .map_err(|e| format!("发送文件失败：{e}"))?;
            }
            let _ = sock.flush().await;
            Ok(())
        }
        _ => {
            write_http_response(
                reader.get_mut(),
                "404 Not Found",
                "text/plain; charset=utf-8",
                b"Not Found",
            )
            .await
        }
    }
}

const EXPIRED_HTML: &str = r##"<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover" />
<title>Any 快传 · 会话已结束</title>
<style>
:root{--bg:#f5f5f7;--card:#fff;--text:#1d1d1f;--sub:#6e6e73;--line:rgba(0,0,0,.08);--accent:#0a84ff;}
@media(prefers-color-scheme:dark){:root{--bg:#141416;--card:#1f1f23;--text:#f5f5f7;--sub:#98989d;--line:rgba(255,255,255,.1);}}
*{box-sizing:border-box}
body{margin:0;min-height:100svh;display:grid;place-items:center;padding:24px;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC",sans-serif;}
.box{width:100%;max-width:340px;padding:28px 24px;border-radius:22px;background:var(--card);box-shadow:0 8px 32px rgba(0,0,0,.08),inset 0 0 0 .5px var(--line);text-align:center;}
.logo{width:48px;height:48px;margin:0 auto 14px;border-radius:14px;display:grid;place-items:center;background:linear-gradient(145deg,#2596ff,#0066e6);color:#fff;font-size:24px;font-weight:800;}
h1{margin:0 0 8px;font-size:17px;font-weight:600;}
p{margin:0;font-size:13px;line-height:1.6;color:var(--sub);}
</style>
</head>
<body>
<div class="box">
  <div class="logo">a</div>
  <h1>本次快传会话已关闭</h1>
  <p>一次性口令已失效。请在电脑端 Any 的「数据传输 → 手机扫码传」重新开启后扫码连接。</p>
</div>
</body>
</html>"##;

const MOBILE_HTML: &str = r##"<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover" />
<title>Any · 手机局域网快传</title>
<style>
:root{
  --bg:#f4f5f8;--card:#ffffff;--glass:rgba(255,255,255,.82);--sub-bg:#eceef2;
  --text:#1c1c1e;--text2:#636366;--text3:#8e8e93;
  --line:rgba(0,0,0,.075);--accent:#0a84ff;--ok:#22c55e;--fail:#ff3b30;
  --shadow:0 4px 18px rgba(0,0,0,.05);
  --ease:cubic-bezier(.22,1,.36,1);
}
@media(prefers-color-scheme:dark){
  :root{
    --bg:#111114;--card:#1c1c21;--glass:rgba(28,28,33,.84);--sub-bg:#28282f;
    --text:#f5f5f7;--text2:#a1a1aa;--text3:#71717a;
    --line:rgba(255,255,255,.1);--accent:#0a84ff;--ok:#30d158;--fail:#ff453a;
    --shadow:0 6px 24px rgba(0,0,0,.28);
  }
}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent;}
html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Helvetica Neue",sans-serif;}
.app{position:fixed;top:0;left:0;right:0;height:100%;max-width:640px;margin:0 auto;display:flex;flex-direction:column;background:var(--bg);overflow:hidden;transition:height .18s var(--ease);}

/* 顶部光感毛玻璃栏 */
.head{
  padding:calc(10px + env(safe-area-inset-top)) 16px 12px;
  display:flex;align-items:center;justify-content:space-between;gap:12px;
  background:radial-gradient(120% 180% at 0% 0%, rgba(10,132,255,.11) 0%, transparent 60%), var(--glass);
  backdrop-filter:blur(20px) saturate(160%);-webkit-backdrop-filter:blur(20px) saturate(160%);
  border-bottom:.5px solid var(--line);flex:none;z-index:10;
}
.brand{display:flex;align-items:center;gap:11px;min-width:0;}
.logo{
  width:36px;height:36px;border-radius:11px;flex:none;display:grid;place-items:center;
  background:linear-gradient(145deg,#2b9bff 0%,#0066eb 100%);
  box-shadow:0 4px 12px rgba(10,132,255,.28),inset 0 1px 0 rgba(255,255,255,.35);
  color:#fff;font-size:19px;font-weight:800;letter-spacing:-.04em;
}
.title{font-size:15.5px;font-weight:650;letter-spacing:-.01em;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.sub{font-size:12px;color:var(--ok);display:flex;align-items:center;gap:6px;margin-top:2px;font-weight:500;}
.dot-wrap{position:relative;width:8px;height:8px;flex:none;display:grid;place-items:center;}
.dot{width:7px;height:7px;border-radius:50%;background:var(--ok);}
.dot-ring{position:absolute;inset:-2px;border-radius:50%;background:var(--ok);opacity:.32;animation:pulse 2.2s ease-out infinite;}
.dot.err{background:var(--fail);}
.dot.err + .dot-ring{display:none;}
@keyframes pulse{0%{transform:scale(.8);opacity:.45}70%{transform:scale(2.1);opacity:0}100%{transform:scale(2.1);opacity:0}}
.pill-tag{font-size:11px;font-weight:500;padding:4px 9px;border-radius:999px;background:var(--sub-bg);color:var(--text2);flex:none;}

/* 顶部上传大卡片（3 格轻卡片：拍照直传 / 相册视频 / 任意文件，键盘弹出时平滑折叠） */
.actions-wrap{overflow:hidden;flex:none;transition:max-height .26s var(--ease),opacity .22s var(--ease),padding .26s var(--ease);max-height:118px;opacity:1;padding:12px 16px 6px;}
.app.kb .actions-wrap{max-height:0;opacity:0;padding-top:0;padding-bottom:0;}
.actions{display:grid;grid-template-columns:repeat(3,1fr);gap:9px;}
.pick{
  position:relative;overflow:hidden;border:0;border-radius:16px;padding:11px 8px 10px;
  background:var(--card);box-shadow:var(--shadow),inset 0 0 0 .5px var(--line);
  display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;text-align:center;cursor:pointer;color:var(--text);
  transition:transform .2s var(--ease),box-shadow .2s var(--ease);
}
.pick:active{transform:scale(.96);}
.pick-ic{width:34px;height:34px;border-radius:11px;flex:none;display:grid;place-items:center;}
.pick-ic.amber{background:rgba(255,159,10,.15);color:#f59e0b;}
.pick-ic.blue{background:rgba(10,132,255,.13);color:#0a84ff;}
.pick-ic.green{background:rgba(34,197,94,.13);color:#16a34a;}
.pick-tx{min-width:0;display:flex;flex-direction:column;gap:1px;}
.pick strong{font-size:12.5px;font-weight:600;color:var(--text);white-space:nowrap;}
.pick span{font-size:10.5px;color:var(--text2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.pick input{position:absolute;inset:0;opacity:0;cursor:pointer;font-size:0;}

/* 上传进度条（带平滑展开动画） */
.upload-bar{margin:0 16px;padding:0 13px;max-height:0;opacity:0;overflow:hidden;border-radius:14px;background:var(--card);box-shadow:var(--shadow),inset 0 0 0 .5px var(--line);display:flex;flex-direction:column;gap:7px;flex:none;transition:max-height .24s var(--ease),opacity .2s var(--ease),padding .24s var(--ease),margin .24s var(--ease);}
.upload-bar.show{margin:4px 16px 8px;padding:11px 13px;max-height:76px;opacity:1;}
.upload-meta{display:flex;justify-content:space-between;font-size:12px;color:var(--text2);gap:8px;}
.upload-meta b{color:var(--text);font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.track{height:6px;border-radius:999px;background:var(--sub-bg);overflow:hidden;}
.fill{height:100%;width:0%;border-radius:999px;background:linear-gradient(90deg,#0a84ff,#38bdf8);transition:width .14s linear;}

/* 消息流 */
.feed{flex:1;min-height:0;overflow-y:auto;padding:10px 16px 14px;display:flex;flex-direction:column;gap:12px;-webkit-overflow-scrolling:touch;overscroll-behavior:contain;}
.empty{margin:auto;text-align:center;color:var(--text3);font-size:13px;line-height:1.75;padding:28px 18px;display:flex;flex-direction:column;align-items:center;gap:10px;}
.empty-badge{width:46px;height:46px;border-radius:15px;background:var(--card);box-shadow:var(--shadow),inset 0 0 0 .5px var(--line);display:grid;place-items:center;color:var(--accent);}
.row{display:flex;flex-direction:column;gap:4px;}
.row.anim{animation:msgIn .28s var(--ease) both;}
@keyframes msgIn{from{opacity:0;transform:translateY(10px) scale(.97)}to{opacity:1;transform:translateY(0) scale(1)}}
.row.mine{align-items:flex-end;}
.row.peer{align-items:flex-start;}
.bubble{max-width:82%;padding:10px 14px;border-radius:18px;font-size:14.5px;line-height:1.5;word-break:break-word;white-space:pre-wrap;}
.row.mine .bubble{background:linear-gradient(145deg,#1d92ff,#0073f0);color:#fff;border-bottom-right-radius:6px;box-shadow:0 3px 12px rgba(10,132,255,.22);}
.row.peer .bubble{background:var(--card);color:var(--text);box-shadow:var(--shadow),inset 0 0 0 .5px var(--line);border-bottom-left-radius:6px;}
.card{max-width:84%;min-width:220px;border-radius:18px;overflow:hidden;background:var(--card);box-shadow:var(--shadow),inset 0 0 0 .5px var(--line);}
.card-img{display:block;width:100%;max-height:240px;object-fit:cover;background:var(--sub-bg);cursor:pointer;transition:transform .25s var(--ease);}
.card-img:active{transform:scale(.985);}
.card-body{padding:11px 13px;display:flex;align-items:center;justify-content:space-between;gap:10px;}
.fname{font-size:13px;font-weight:600;word-break:break-all;}
.fmeta{font-size:11.5px;color:var(--text2);margin-top:2px;font-variant-numeric:tabular-nums;}
.link-btn{flex:none;text-decoration:none;border:0;border-radius:10px;padding:7px 12px;font-size:12px;font-weight:600;background:rgba(10,132,255,.13);color:var(--accent);cursor:pointer;transition:transform .16s var(--ease),background .16s;}
.link-btn:active{transform:scale(.94);background:rgba(10,132,255,.22);}
.meta-row{display:flex;align-items:center;gap:10px;font-size:11.5px;color:var(--text3);padding:0 4px;}
.mini-btn{border:0;background:none;padding:2px 4px;font-size:12px;font-weight:500;color:var(--accent);cursor:pointer;}
.mini-btn:active{opacity:.55;}

/* 底部悬浮胶囊输入区（为 iOS Home Bar 和微信工具栏留足呼吸安全距） */
.composer-dock{
  padding:8px 12px calc(14px + env(safe-area-inset-bottom));
  background:var(--glass);
  backdrop-filter:blur(22px) saturate(160%);-webkit-backdrop-filter:blur(22px) saturate(160%);
  border-top:.5px solid var(--line);flex:none;z-index:10;
}
.app.kb .composer-dock{padding-bottom:10px;}
.composer{
  display:flex;align-items:flex-end;gap:8px;padding:5px 6px 5px 10px;
  border-radius:22px;background:var(--sub-bg);box-shadow:inset 0 0 0 .5px var(--line);
  transition:box-shadow .2s var(--ease),background .2s var(--ease);
}
.composer:focus-within{background:var(--card);box-shadow:inset 0 0 0 1.5px rgba(10,132,255,.45),0 4px 16px rgba(10,132,255,.08);}
.quick-add{position:relative;width:32px;height:32px;border-radius:50%;display:grid;place-items:center;color:var(--text2);flex:none;cursor:pointer;transition:background .15s,transform .15s;}
.quick-add:active{transform:scale(.9);background:var(--sub-bg);}
.quick-add input{position:absolute;inset:0;opacity:0;font-size:0;cursor:pointer;}
.composer textarea{
  flex:1;min-height:32px;max-height:108px;border:0;padding:6px 2px;
  background:transparent;color:var(--text);font:inherit;font-size:15px;line-height:20px;resize:none;outline:none;
}
.composer textarea::placeholder{color:var(--text3);}
.send-btn{
  width:32px;height:32px;border:0;border-radius:50%;flex:none;display:grid;place-items:center;
  background:var(--accent);color:#fff;cursor:pointer;
  box-shadow:0 2px 8px rgba(10,132,255,.32);
  transition:transform .18s var(--ease),opacity .18s var(--ease);
}
.send-btn:active{transform:scale(.88);}
.send-btn:disabled{opacity:.35;box-shadow:none;}

/* 移动端全屏图片灯箱 */
.lb{position:fixed;inset:0;z-index:60;background:rgba(0,0,0,.86);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);display:flex;flex-direction:column;align-items:center;justify-content:center;padding:24px 16px calc(24px + env(safe-area-inset-bottom));opacity:0;pointer-events:none;transition:opacity .22s var(--ease);}
.lb.on{opacity:1;pointer-events:auto;}
.lb img{max-width:100%;max-height:74%;border-radius:14px;box-shadow:0 16px 48px rgba(0,0,0,.5);transform:scale(.94);transition:transform .26s var(--ease);}
.lb.on img{transform:scale(1);}
.lb-bar{margin-top:18px;display:flex;align-items:center;gap:12px;}
.lb-btn{border:0;text-decoration:none;height:38px;padding:0 18px;border-radius:999px;font-size:13.5px;font-weight:600;display:inline-flex;align-items:center;cursor:pointer;}
.lb-btn.pri{background:#0a84ff;color:#fff;}
.lb-btn.sec{background:rgba(255,255,255,.16);color:#fff;}

/* 悬浮轻提示 */
.toast{
  position:fixed;left:50%;top:calc(64px + env(safe-area-inset-top));transform:translate(-50%,-8px);
  padding:8px 15px;border-radius:999px;background:rgba(28,28,30,.88);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);
  color:#fff;font-size:12.5px;font-weight:500;opacity:0;pointer-events:none;z-index:70;white-space:nowrap;
  transition:opacity .2s var(--ease),transform .24s var(--ease);
}
.toast.on{opacity:1;transform:translate(-50%,0);}
</style>
</head>
<body>
<div id="app" class="app">
  <header class="head">
    <div class="brand">
      <div class="logo">a</div>
      <div style="min-width:0">
        <div id="pc-name" class="title">Any 局域网快传</div>
        <div id="status-line" class="sub">
          <span class="dot-wrap"><span id="status-dot" class="dot"></span><span class="dot-ring"></span></span>
          <span id="status-text">正在连接电脑…</span>
        </div>
      </div>
    </div>
    <span class="pill-tag">无压缩直连</span>
  </header>

  <div class="actions-wrap">
    <div class="actions">
      <label class="pick">
        <span class="pick-ic amber">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z"/><circle cx="12" cy="13" r="3"/></svg>
        </span>
        <span class="pick-tx">
          <strong>拍照直传</strong>
          <span>原图即拍即发</span>
        </span>
        <input id="pick-camera" type="file" accept="image/*" capture="environment" />
      </label>
      <label class="pick">
        <span class="pick-ic blue">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></svg>
        </span>
        <span class="pick-tx">
          <strong>相册 / 视频</strong>
          <span>原画质不压缩</span>
        </span>
        <input id="pick-media" type="file" accept="image/*,video/*" multiple />
      </label>
      <label class="pick">
        <span class="pick-ic green">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="12" y1="18" x2="12" y2="12"/><line x1="9" y1="15" x2="15" y2="15"/></svg>
        </span>
        <span class="pick-tx">
          <strong>任意文件</strong>
          <span>不限大小高速传</span>
        </span>
        <input id="pick-file" type="file" multiple />
      </label>
    </div>
  </div>

  <div id="upload-bar" class="upload-bar">
    <div class="upload-meta">
      <b id="upload-name">上传中…</b>
      <span id="upload-stat">0%</span>
    </div>
    <div class="track"><div id="upload-fill" class="fill"></div></div>
  </div>

  <main id="feed" class="feed">
    <div class="empty">
      <div class="empty-badge">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
      </div>
      <div>选照片、视频或输入文字发送<br/>电脑端发来的内容也会实时出现在这里</div>
    </div>
  </main>

  <div class="composer-dock">
    <form id="text-form" class="composer">
      <label class="quick-add" title="快速选图或文件">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/></svg>
        <input id="pick-quick" type="file" multiple />
      </label>
      <textarea id="text-in" rows="1" placeholder="发文字或链接给电脑…"></textarea>
      <button id="send-btn" type="submit" class="send-btn" aria-label="发送" disabled>
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>
      </button>
    </form>
  </div>
</div>

<div id="lb" class="lb">
  <img id="lb-img" src="" alt="" />
  <div class="lb-bar">
    <a id="lb-dl" class="lb-btn pri" href="#" download="">保存原图</a>
    <button id="lb-close" type="button" class="lb-btn sec">关闭</button>
  </div>
</div>
<div id="toast" class="toast"></div>

<script>
const params = new URLSearchParams(location.search);
const TOKEN = params.get("t") || "";
const $ = (id) => document.getElementById(id);
const seenIds = new Set();
let lastDigest = "";
let uploading = false;
let toastTimer = null;

// iOS / 微信浏览器键盘弹起适配：动态跟随 visualViewport 高度并锁住视口不顶飞
function syncViewport() {
  const vv = window.visualViewport;
  const app = $("app");
  if (!vv) return;
  const h = Math.round(vv.height);
  app.style.height = h + "px";
  app.style.top = Math.round(vv.offsetTop) + "px";
  const kbOpen = window.innerHeight - vv.height > 110;
  app.classList.toggle("kb", kbOpen);
  if (kbOpen) {
    window.scrollTo(0, 0);
    setTimeout(() => { const f = $("feed"); f.scrollTop = f.scrollHeight; }, 60);
  }
}
if (window.visualViewport) {
  window.visualViewport.addEventListener("resize", syncViewport);
  window.visualViewport.addEventListener("scroll", syncViewport);
  syncViewport();
}

function toast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("on");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("on"), 1800);
}

function fmtSize(n) {
  if (!n || n <= 0) return "0 B";
  const u = ["B", "KB", "MB", "GB"];
  let v = n, i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (v >= 100 ? Math.round(v) : v.toFixed(1)) + " " + u[i];
}

function fmtTime(ts) {
  const d = new Date(ts);
  return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}

function esc(s) {
  return String(s).replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
}

function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    navigator.clipboard.writeText(text).then(() => toast("已复制到剪贴板")).catch(() => fallbackCopy(text));
  } else {
    fallbackCopy(text);
  }
}

function fallbackCopy(text) {
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  try {
    document.execCommand("copy");
    toast("已复制到剪贴板");
  } catch (_) {
    toast("请长按文字手动复制");
  }
  ta.remove();
}

function buildRowHtml(it, animate) {
  const mine = it.direction === "receive";
  const cls = (mine ? "mine" : "peer") + (animate ? " anim" : "");
  const time = fmtTime(it.ts);
  if (it.kind === "text") {
    const txt = it.text || it.name || "";
    return `<div class="row ${cls}" data-id="${esc(it.id)}">
      <div class="bubble">${esc(txt)}</div>
      <div class="meta-row">
        <span>${mine ? "已发给电脑" : "来自电脑"} · ${time}</span>
        <button type="button" class="mini-btn" data-copy="${esc(txt)}">复制</button>
      </div>
    </div>`;
  }
  const fileUrl = `/m/api/file/${encodeURIComponent(it.id)}?t=${encodeURIComponent(TOKEN)}`;
  const imgHtml = it.is_image && it.status === "done"
    ? `<img class="card-img" src="${fileUrl}&inline=1" data-preview="${fileUrl}&inline=1" data-dl="${fileUrl}" data-name="${esc(it.name)}" loading="lazy" alt="" />`
    : "";
  const speed = it.speed_bps ? ` · ${fmtSize(it.speed_bps)}/s` : "";
  const stat = it.status === "done" ? `${fmtSize(it.size)}${speed}` : (it.status === "transferring" ? `传输中 ${fmtSize(it.transferred)} / ${fmtSize(it.size)}` : "传输失败");
  const dl = it.status === "done" ? `<a class="link-btn" href="${fileUrl}" download="${esc(it.name)}">${it.is_image ? "保存原图" : "下载"}</a>` : "";
  return `<div class="row ${cls}" data-id="${esc(it.id)}">
    <div class="card">
      ${imgHtml}
      <div class="card-body">
        <div style="min-width:0">
          <div class="fname">${esc(it.name)}</div>
          <div class="fmeta">${esc(stat)}</div>
        </div>
        ${dl}
      </div>
    </div>
    <div class="meta-row"><span>${mine ? "已存至电脑下载目录" : "电脑发来"} · ${time}</span></div>
  </div>`;
}

function renderFeed(items) {
  const feed = $("feed");
  if (!items || items.length === 0) {
    seenIds.clear();
    feed.innerHTML = `<div class="empty">
      <div class="empty-badge">
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
      </div>
      <div>选照片、视频或输入文字发送<br/>电脑端发来的内容也会实时出现在这里</div>
    </div>`;
    return;
  }
  const atBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 80;
  const sorted = [...items].sort((a, b) => a.ts - b.ts);
  const firstBatch = seenIds.size === 0;
  feed.innerHTML = sorted.map((it) => {
    const isNew = !seenIds.has(it.id);
    seenIds.add(it.id);
    return buildRowHtml(it, !firstBatch && isNew);
  }).join("");
  if (atBottom || firstBatch) {
    feed.scrollTo({ top: feed.scrollHeight, behavior: firstBatch ? "auto" : "smooth" });
  }
}

async function poll() {
  try {
    const res = await fetch(`/m/api/items?t=${encodeURIComponent(TOKEN)}`, { cache: "no-store" });
    if (res.status === 403) {
      $("status-dot").classList.add("err");
      $("status-text").textContent = "电脑已关闭共享，请重新扫码";
      $("status-line").style.color = "var(--fail)";
      return;
    }
    const data = await res.json();
    if (!data.ok) return;
    $("pc-name").textContent = data.device_name || "Any 电脑端";
    $("status-dot").classList.remove("err");
    $("status-text").textContent = "局域网高速直连中";
    $("status-line").style.color = "var(--ok)";
    const digest = JSON.stringify(data.items);
    if (digest !== lastDigest) {
      lastDigest = digest;
      renderFeed(data.items);
    }
  } catch (_) {
    $("status-dot").classList.add("err");
    $("status-text").textContent = "等待重连…";
    $("status-line").style.color = "var(--text2)";
  }
}

function uploadOne(file) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    const url = `/m/api/upload?t=${encodeURIComponent(TOKEN)}&name=${encodeURIComponent(file.name)}`;
    const started = Date.now();
    $("upload-bar").classList.add("show");
    $("upload-name").textContent = file.name;
    $("upload-fill").style.width = "3%";
    $("upload-stat").textContent = "准备中…";
    xhr.open("POST", url, true);
    xhr.setRequestHeader("Content-Type", "application/octet-stream");
    xhr.upload.onprogress = (ev) => {
      if (!ev.lengthComputable) return;
      const pct = Math.min(99, Math.round((ev.loaded / ev.total) * 100));
      const sec = Math.max(0.05, (Date.now() - started) / 1000);
      const spd = fmtSize(ev.loaded / sec) + "/s";
      $("upload-fill").style.width = pct + "%";
      $("upload-stat").textContent = `${pct}% · ${spd}`;
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        $("upload-fill").style.width = "100%";
        $("upload-stat").textContent = "100%";
        resolve();
      } else {
        reject(new Error("上传失败（HTTP " + xhr.status + "）"));
      }
    };
    xhr.onerror = () => reject(new Error("网络连接中断"));
    xhr.send(file);
  });
}

async function handleFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length || uploading) return;
  uploading = true;
  let okCount = 0;
  try {
    for (const f of files) {
      await uploadOne(f);
      okCount++;
      await poll();
    }
    toast(`已无损发送 ${okCount} 个文件到电脑`);
  } catch (e) {
    toast(e.message || "发送失败");
  } finally {
    uploading = false;
    setTimeout(() => $("upload-bar").classList.remove("show"), 450);
    $("pick-camera").value = "";
    $("pick-media").value = "";
    $("pick-file").value = "";
    $("pick-quick").value = "";
  }
}

$("pick-camera").addEventListener("change", (e) => handleFiles(e.target.files));
$("pick-media").addEventListener("change", (e) => handleFiles(e.target.files));
$("pick-file").addEventListener("change", (e) => handleFiles(e.target.files));
$("pick-quick").addEventListener("change", (e) => handleFiles(e.target.files));

function updateInputUi() {
  const el = $("text-in");
  el.style.height = "auto";
  el.style.height = Math.min(108, Math.max(32, el.scrollHeight)) + "px";
  $("send-btn").disabled = !el.value.trim();
}
$("text-in").addEventListener("input", updateInputUi);
$("text-in").addEventListener("focus", () => setTimeout(syncViewport, 120));
$("text-in").addEventListener("blur", () => setTimeout(syncViewport, 120));

$("text-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const el = $("text-in");
  const text = el.value.trim();
  if (!text) return;
  el.value = "";
  updateInputUi();
  try {
    const res = await fetch(`/m/api/text?t=${encodeURIComponent(TOKEN)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) throw new Error("发送失败");
    await poll();
  } catch (err) {
    el.value = text;
    updateInputUi();
    toast(err.message || "发送失败");
  }
});

$("feed").addEventListener("click", (e) => {
  const copyBtn = e.target.closest("[data-copy]");
  if (copyBtn) {
    copyText(copyBtn.getAttribute("data-copy") || "");
    return;
  }
  const img = e.target.closest("[data-preview]");
  if (img) {
    $("lb-img").src = img.getAttribute("data-preview") || "";
    $("lb-dl").href = img.getAttribute("data-dl") || "#";
    $("lb-dl").download = img.getAttribute("data-name") || "image";
    $("lb").classList.add("on");
  }
});

$("lb-close").addEventListener("click", () => $("lb").classList.remove("on"));
$("lb").addEventListener("click", (e) => {
  if (e.target === $("lb")) $("lb").classList.remove("on");
});

poll();
setInterval(poll, 1200);
</script>
</body>
</html>"##;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn percent_decode_handles_chinese_and_spaces() {
        assert_eq!(percent_decode("%E6%B5%8B%E8%AF%95%20%E7%85%A7%E7%89%87+1.png"), "测试 照片 1.png");
        assert_eq!(percent_decode("IMG_4928.HEIC"), "IMG_4928.HEIC");
    }

    #[test]
    fn parse_client_label_identifies_mobile_browsers() {
        assert_eq!(parse_client_label("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)"), "iPhone");
        assert_eq!(parse_client_label("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit"), "安卓手机");
        assert_eq!(parse_client_label("Mozilla/5.0 (Linux; Android 14) MicroMessenger/8.0"), "安卓微信");
        assert_eq!(parse_client_label("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X)"), "iPad");
    }

    #[test]
    fn qr_svg_renders_valid_svg_markup() {
        let svg = render_qr_svg("http://192.168.0.102:45822/m?t=abcdef123456");
        assert!(svg.starts_with("<?xml") || svg.starts_with("<svg"));
        assert!(svg.contains("</svg>"));
        assert!(render_qr_svg("").is_empty());
    }
}
