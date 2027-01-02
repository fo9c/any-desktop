//! 局域网互联（第 1 期）：同 Wi-Fi 自动发现 + 设备配对信任 + LocalSend 式文字/文件互传。
//!
//! 跨平台纯 Rust 实现（无 macOS 专属 API），零外部服务依赖：
//! - 发现：UDP 组播（239.255.42.99:45821）+ 广播兜底 + 手动 IP 探测（兼容 AP 隔离 / Tailscale）。
//! - 身份：每台设备首次启动生成 Ed25519 密钥对（secrets/lan_identity.json，不进备份）。
//! - 配对：基于双方公钥与随机挑战计算 6 位配对码，用户确认后存入 secrets/lan_peers.json。
//! - 传输：异步 TCP（首行 JSON 信令 + 64KB 分块流式文件传输 + SHA-256 校验）。

use std::collections::{HashMap, HashSet};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::fs::File;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream, UdpSocket};
use tokio::sync::oneshot;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

use super::accounts::restrict;
use super::lan_sync::{self, SyncScopes, SyncSummary};
use super::storage::{self, now_ms, Db, Paths};
use super::universal_clip;

const DISCOVERY_PORT: u16 = 45821;
const DISCOVERY_GROUP: Ipv4Addr = Ipv4Addr::new(239, 255, 42, 99);
const PREFERRED_TCP_PORT: u16 = 45822;
const BEACON_INTERVAL: Duration = Duration::from_secs(3);
const PEER_STALE_MS: i64 = 15_000;
const PAIR_TIMEOUT: Duration = Duration::from_secs(60);
const OFFER_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_HEADER_BYTES: usize = 64 * 1024;
const CHUNK_SIZE: usize = 512 * 1024;
const MAX_TRANSFERS: usize = 100;
const MAX_PREVIEW_BYTES: u64 = 15 * 1024 * 1024;
const MAX_PREVIEWS: usize = 30;
/// 跨端通用剪贴板后开软件补齐有效期（15 分钟内的新剪贴板会在对方上线时自动同步过去）
const CLIP_CATCHUP_TTL_MS: i64 = 15 * 60 * 1000;
/// 加密后的剪贴板包体上限（12MB PNG Base64 + JSON + 加密头）
const MAX_CLIP_WIRE_BYTES: usize = 20 * 1024 * 1024;

pub(crate) fn is_image_name(name: &str) -> bool {
    matches!(
        Path::new(name)
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .as_deref(),
        Some("png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp")
    )
}

fn preview_ext(name: &str) -> &str {
    match Path::new(name)
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .as_deref()
    {
        Some("jpg" | "jpeg") => "jpg",
        Some("webp") => "webp",
        Some("gif") => "gif",
        Some("bmp") => "bmp",
        _ => "png",
    }
}

fn prune_previews(dir: &Path) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut entries: Vec<(std::time::SystemTime, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let p = e.path();
            let m = e.metadata().ok()?;
            m.is_file().then(|| (m.modified().unwrap_or(std::time::UNIX_EPOCH), p))
        })
        .collect();
    if entries.len() <= MAX_PREVIEWS {
        return;
    }
    let drop_n = entries.len().saturating_sub(MAX_PREVIEWS);
    entries.sort_by_key(|(t, _)| *t);
    for (_, p) in entries.into_iter().take(drop_n) {
        let _ = std::fs::remove_file(p);
    }
}

fn save_preview_from_bytes(paths: &Paths, tid: &str, name: &str, bytes: &[u8]) -> Option<String> {
    if !is_image_name(name) || bytes.len() as u64 > MAX_PREVIEW_BYTES {
        return None;
    }
    let dir = paths.cache.join("lan_preview");
    std::fs::create_dir_all(&dir).ok()?;
    let dest = dir.join(format!("{tid}.{}", preview_ext(name)));
    std::fs::write(&dest, bytes).ok()?;
    prune_previews(&dir);
    Some(dest.to_string_lossy().into_owned())
}

pub(crate) fn save_preview_from_file(paths: &Paths, tid: &str, name: &str, src: &Path) -> Option<String> {
    if !is_image_name(name) {
        return None;
    }
    let len = std::fs::metadata(src).ok()?.len();
    if len == 0 || len > MAX_PREVIEW_BYTES {
        return None;
    }
    let dir = paths.cache.join("lan_preview");
    std::fs::create_dir_all(&dir).ok()?;
    let dest = dir.join(format!("{tid}.{}", preview_ext(name)));
    std::fs::copy(src, &dest).ok()?;
    prune_previews(&dir);
    Some(dest.to_string_lossy().into_owned())
}

fn current_os() -> &'static str {
    if cfg!(target_os = "macos") {
        "macos"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        "linux"
    }
}

fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hex_decode(s: &str) -> Result<Vec<u8>, String> {
    if s.len() % 2 != 0 {
        return Err("无效的十六进制字符串".into());
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&s[i..i + 2], 16).map_err(|_| "无效的十六进制字节".to_string()))
        .collect()
}

pub(crate) fn random_hex(len: usize) -> String {
    let mut buf = vec![0u8; len];
    let _ = getrandom::fill(&mut buf);
    hex_encode(&buf)
}

fn pubkey_fingerprint(pubkey_hex: &str) -> String {
    let hash = Sha256::digest(pubkey_hex.as_bytes());
    hex_encode(&hash[..6]).to_uppercase()
}

fn pairing_code(pk_a: &str, pk_b: &str, challenge: &str) -> String {
    let (first, second) = if pk_a <= pk_b { (pk_a, pk_b) } else { (pk_b, pk_a) };
    let mut hasher = Sha256::new();
    hasher.update(first.as_bytes());
    hasher.update(b":");
    hasher.update(second.as_bytes());
    hasher.update(b":");
    hasher.update(challenge.as_bytes());
    let digest = hasher.finalize();
    let n = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]) % 1_000_000;
    format!("{n:06}")
}

pub(crate) fn is_lan_ipv4(ip: Ipv4Addr) -> bool {
    let [a, b, _, _] = ip.octets();
    a == 10 || (a == 172 && (16..=31).contains(&b)) || (a == 192 && b == 168)
}

/// 过滤明显无效、回环或虚拟代理网段（如 127.x / 198.18.x Clash TUN / 169.254.x）以及本机自身局域网 IP，防止发给离线设备时误连回本机
fn is_self_or_invalid_peer_ip(ip: &str, self_ip: Option<&str>) -> bool {
    let trimmed = ip.trim();
    if trimmed.is_empty() || trimmed == "localhost" || trimmed == "::1" || trimmed == "0.0.0.0" {
        return true;
    }
    if self_ip.is_some_and(|s| s == trimmed) {
        return true;
    }
    if let Ok(v4) = trimmed.parse::<Ipv4Addr>() {
        let [a, b, _, _] = v4.octets();
        if a == 127 || a == 0 || (a == 169 && b == 254) || (a == 198 && (b == 18 || b == 19)) {
            return true;
        }
    }
    false
}

pub(crate) fn primary_local_ip() -> Option<String> {
    // macOS：直接读物理网卡（en0/en1…），完全避开 Clash TUN 的 198.18.x.x 虚拟地址
    #[cfg(target_os = "macos")]
    for iface in ["en0", "en1", "en2", "en3", "en4", "en5"] {
        if let Ok(out) = std::process::Command::new("/usr/sbin/ipconfig").args(["getifaddr", iface]).output() {
            if out.status.success() {
                let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
                if let Ok(ip) = s.parse::<Ipv4Addr>() {
                    if is_lan_ipv4(ip) {
                        return Some(ip.to_string());
                    }
                }
            }
        }
    }
    // Windows 与兜底：先探测常见私有网段路由，再试公网，过滤掉 198.18.x.x 等虚拟地址
    for target in ["192.168.0.1:80", "192.168.1.1:80", "10.0.0.1:80", "172.16.0.1:80", "8.8.8.8:80"] {
        let Ok(sock) = std::net::UdpSocket::bind("0.0.0.0:0") else { continue };
        if sock.connect(target).is_err() {
            continue;
        }
        if let Ok(SocketAddr::V4(v4)) = sock.local_addr() {
            if is_lan_ipv4(*v4.ip()) {
                return Some(v4.ip().to_string());
            }
        }
    }
    None
}

fn default_device_name() -> String {
    for var in ["HOSTNAME", "COMPUTERNAME"] {
        if let Ok(v) = std::env::var(var) {
            let trimmed = v.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
    }
    if let Ok(out) = std::process::Command::new("hostname").output() {
        let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !name.is_empty() {
            return name.trim_end_matches(".local").to_string();
        }
    }
    format!("Any-{}", current_os())
}

pub(crate) fn sanitize_filename(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("file").trim();
    let cleaned: String = base
        .chars()
        .map(|c| {
            if matches!(c, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || c.is_control() {
                '_'
            } else {
                c
            }
        })
        .collect();
    let cleaned = cleaned.trim_matches([' ', '.']).to_string();
    if cleaned.is_empty() {
        "received_file".into()
    } else if cleaned.chars().count() > 180 {
        cleaned.chars().take(180).collect()
    } else {
        cleaned
    }
}

pub(crate) fn unique_dest(dir: &Path, filename: &str) -> PathBuf {
    let clean = sanitize_filename(filename);
    let candidate = dir.join(&clean);
    if !candidate.exists() {
        return candidate;
    }
    let p = Path::new(&clean);
    let stem = p.file_stem().and_then(|s| s.to_str()).unwrap_or(&clean);
    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("");
    for i in 1..10_000 {
        let next = if ext.is_empty() {
            format!("{stem} ({i})")
        } else {
            format!("{stem} ({i}).{ext}")
        };
        let path = dir.join(next);
        if !path.exists() {
            return path;
        }
    }
    dir.join(format!("{}_{}", now_ms(), clean))
}

fn default_downloads_dir<R: Runtime>(app: &AppHandle<R>) -> PathBuf {
    app.path().download_dir().unwrap_or_else(|_| {
        let home = std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .unwrap_or_default();
        PathBuf::from(home).join("Downloads")
    })
}

fn sign_message(key: &SigningKey, msg: &str) -> String {
    hex_encode(&key.sign(msg.as_bytes()).to_bytes())
}

fn verify_signature(pubkey_hex: &str, msg: &str, sig_hex: &str) -> bool {
    let Ok(pk_bytes) = hex_decode(pubkey_hex) else { return false };
    let Ok(pk_arr): Result<[u8; 32], _> = pk_bytes.try_into() else { return false };
    let Ok(vk) = VerifyingKey::from_bytes(&pk_arr) else { return false };
    let Ok(sig_bytes) = hex_decode(sig_hex) else { return false };
    let Ok(sig_arr): Result<[u8; 64], _> = sig_bytes.try_into() else { return false };
    vk.verify(msg.as_bytes(), &Signature::from_bytes(&sig_arr)).is_ok()
}

// ---------- 持久化结构 ----------

#[derive(Clone, Serialize, Deserialize)]
struct Identity {
    device_id: String,
    signing_key_hex: String,
    pubkey_hex: String,
}

impl Identity {
    fn signing_key(&self) -> Result<SigningKey, String> {
        let bytes = hex_decode(&self.signing_key_hex)?;
        let arr: [u8; 32] = bytes.try_into().map_err(|_| "设备密钥长度无效".to_string())?;
        Ok(SigningKey::from_bytes(&arr))
    }

    fn fingerprint(&self) -> String {
        pubkey_fingerprint(&self.pubkey_hex)
    }
}

fn default_true() -> bool {
    true
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct LanConfig {
    pub enabled: bool,
    pub device_name: String,
    pub auto_accept_trusted: bool,
    pub save_dir: Option<String>,
    #[serde(default = "default_true")]
    pub auto_sync_trusted: bool,
    #[serde(default = "default_true")]
    pub sync_ledger: bool,
    #[serde(default = "default_true")]
    pub sync_subs: bool,
    #[serde(default = "default_true")]
    pub sync_config: bool,
    #[serde(default = "default_true")]
    pub sync_clipboard: bool,
}

impl Default for LanConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            device_name: default_device_name(),
            auto_accept_trusted: true,
            save_dir: None,
            auto_sync_trusted: true,
            sync_ledger: true,
            sync_subs: true,
            sync_config: true,
            sync_clipboard: true,
        }
    }
}

impl LanConfig {
    fn sync_scopes(&self) -> SyncScopes {
        SyncScopes {
            ledger: self.sync_ledger,
            subs: self.sync_subs,
            config: self.sync_config,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct TrustedPeer {
    device_id: String,
    name: String,
    os: String,
    pubkey_hex: String,
    fingerprint: String,
    last_ip: String,
    last_port: u16,
    #[serde(default)]
    known_ips: Vec<String>,
    last_seen_ts: i64,
    paired_ts: i64,
}

fn push_known_ip(list: &mut Vec<String>, ip: &str) -> bool {
    let trimmed = ip.trim();
    if is_self_or_invalid_peer_ip(trimmed, None) {
        return false;
    }
    if list.first().map(|s| s.as_str()) == Some(trimmed) {
        return false;
    }
    list.retain(|s| s != trimmed);
    list.insert(0, trimmed.to_string());
    if list.len() > 8 {
        list.truncate(8);
    }
    true
}

// ---------- 对外 DTO ----------

#[derive(Clone, Debug, Serialize)]
pub struct SelfInfo {
    pub device_id: String,
    pub name: String,
    pub os: String,
    pub fingerprint: String,
    pub port: u16,
    pub local_ips: Vec<String>,
    pub discovery_ok: bool,
    pub save_dir: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct PeerView {
    pub device_id: String,
    pub name: String,
    pub os: String,
    pub ip: String,
    pub port: u16,
    pub known_ips: Vec<String>,
    pub fingerprint: String,
    pub trusted: bool,
    pub online: bool,
    pub last_seen_ts: i64,
    pub paired_ts: Option<i64>,
}

#[derive(Clone, Debug, Serialize)]
pub struct PairRequestView {
    pub request_id: String,
    pub device_id: String,
    pub name: String,
    pub os: String,
    pub ip: String,
    pub fingerprint: String,
    pub code: String,
    pub created_ts: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct TransferView {
    pub id: String,
    pub direction: String, // "send" | "receive"
    pub kind: String,      // "file" | "text"
    pub peer_id: String,
    pub peer_name: String,
    pub name: String,      // 文件名，或文本标题
    pub text: Option<String>,
    pub path: Option<String>,
    pub preview_path: Option<String>,
    pub is_image: bool,
    pub size: u64,
    pub transferred: u64,
    pub speed_bps: Option<u64>,
    pub status: String,    // "pending" | "transferring" | "done" | "rejected" | "failed"
    pub error: Option<String>,
    pub ts: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ClipSyncInfo {
    pub direction: String, // "send" | "receive"
    pub kind: String,      // "text" | "image"
    pub preview: String,
    pub peer_name: String,
    pub ts: i64,
}

#[derive(Clone, Debug, Serialize)]
pub struct LanStateView {
    pub self_info: SelfInfo,
    pub config: LanConfig,
    pub peers: Vec<PeerView>,
    pub pending_pairs: Vec<PairRequestView>,
    pub transfers: Vec<TransferView>,
    pub last_sync: Option<SyncSummary>,
    pub last_clip: Option<ClipSyncInfo>,
    pub mobile: super::lan_web::MobileSessionView,
}

// ---------- 协议消息 ----------

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Beacon {
    v: u8,
    app: String,
    device_id: String,
    name: String,
    os: String,
    port: u16,
    pubkey: String,
    ts: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct WireHeader {
    op: String,
    #[serde(default)]
    device_id: String,
    /// 可选目标设备 ID：接收方校验不匹配时直接拒绝（防止 DHCP 换 IP 或回环误投递）
    #[serde(default)]
    target_device_id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    os: String,
    #[serde(default)]
    port: u16,
    #[serde(default)]
    pubkey: String,
    #[serde(default)]
    challenge: String,
    #[serde(default)]
    sig: String,
    #[serde(default)]
    transfer_id: String,
    #[serde(default)]
    file_name: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    sha256: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    eph_pub: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct WireReply {
    ok: bool,
    #[serde(default)]
    accepted: bool,
    #[serde(default)]
    message: String,
    #[serde(default)]
    device_id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    os: String,
    #[serde(default)]
    port: u16,
    #[serde(default)]
    pubkey: String,
    #[serde(default)]
    sig: String,
    #[serde(default)]
    eph_pub: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct PullItemHeader {
    id: String,
    kind: String, // "text" | "file"
    name: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    sha256: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct QueuedTransfer {
    id: String,
    peer_id: String,
    peer_name: String,
    kind: String, // "text" | "file"
    name: String,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    file_path: Option<String>,
    #[serde(default)]
    is_temp_copy: bool,
    #[serde(default)]
    preview_path: Option<String>,
    #[serde(default)]
    is_image: bool,
    size: u64,
    ts: i64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct ClipWirePayload {
    kind: String, // "text" | "image"
    hash: String,
    ts: i64,
    preview: String,
    data_b64: String,
}

#[derive(Clone, Debug)]
struct StoredClip {
    kind: String,
    hash: String,
    ts: i64,
    preview: String,
    data: Vec<u8>,
}

// ---------- 内部运行时状态 ----------

struct SeenPeer {
    device_id: String,
    name: String,
    os: String,
    pubkey_hex: String,
    ip: String,
    port: u16,
    last_seen_ts: i64,
}

struct Inner {
    identity: Option<Identity>,
    config: LanConfig,
    trusted: HashMap<String, TrustedPeer>,
    seen: HashMap<String, SeenPeer>,
    transfers: Vec<TransferView>,
    pending_pairs: HashMap<String, (PairRequestView, oneshot::Sender<bool>)>,
    pending_transfers: HashMap<String, oneshot::Sender<bool>>,
    port: u16,
    discovery_ok: bool,
    default_save_dir: PathBuf,
    last_emit_ms: HashMap<String, i64>,
    last_sync: Option<SyncSummary>,
    last_auto_sync_ms: HashMap<String, i64>,
    data_change_seq: u64,
    mobile: super::lan_web::MobileSession,
    outbox: Vec<QueuedTransfer>,
    outbox_inflight: HashSet<String>,
    /// 按目标设备串行化队列发送，保证严格 FIFO 顺序且不并发乱序
    outbox_peer_busy: HashSet<String>,
    /// 通用剪贴板：本机最新待同步/可补齐的文字或图片（仅内存，绝不落盘、不同步文件）
    latest_local_clip: Option<StoredClip>,
    /// 已把哪个 hash 发给过哪个对端，避免重复推送
    clip_sent_to: HashMap<String, String>,
    /// 最近一次写入本机系统剪贴板的远端 hash（防回环）
    last_applied_clip_hash: String,
    last_applied_clip_ts: i64,
    /// 最近一次由 Any 写入本机剪贴板后的系统序列号（监视器直接跳过该次变更）
    last_applied_clip_seq: u64,
    /// 最近一次从各对端拉取到的远端 hash，避免重复拉取
    clip_pulled_from: HashMap<String, String>,
    last_clip: Option<ClipSyncInfo>,
}

impl Default for Inner {
    fn default() -> Self {
        Self {
            identity: None,
            config: LanConfig::default(),
            trusted: HashMap::new(),
            seen: HashMap::new(),
            transfers: Vec::new(),
            pending_pairs: HashMap::new(),
            pending_transfers: HashMap::new(),
            port: 0,
            discovery_ok: false,
            default_save_dir: PathBuf::new(),
            last_emit_ms: HashMap::new(),
            last_sync: None,
            last_auto_sync_ms: HashMap::new(),
            data_change_seq: 0,
            mobile: super::lan_web::MobileSession::default(),
            outbox: Vec::new(),
            outbox_inflight: HashSet::new(),
            outbox_peer_busy: HashSet::new(),
            latest_local_clip: None,
            clip_sent_to: HashMap::new(),
            last_applied_clip_hash: String::new(),
            last_applied_clip_ts: 0,
            last_applied_clip_seq: 0,
            clip_pulled_from: HashMap::new(),
            last_clip: None,
        }
    }
}

#[derive(Clone, Default)]
pub struct LanState(Arc<Mutex<Inner>>);

impl LanState {
    pub(crate) fn mobile_view(&self) -> super::lan_web::MobileSessionView {
        let inner = self.0.lock().unwrap();
        super::lan_web::build_mobile_view(&inner.mobile, inner.port)
    }

    pub(crate) fn mobile_start(&self, selected_ip: Option<String>) -> super::lan_web::MobileSessionView {
        let mut inner = self.0.lock().unwrap();
        if let Some(ip) = selected_ip.filter(|s| !s.trim().is_empty()) {
            inner.mobile.selected_ip = Some(ip);
        }
        if !inner.mobile.active || inner.mobile.token.is_empty() {
            inner.mobile.active = true;
            inner.mobile.token = random_hex(6);
            inner.mobile.client_label = None;
            inner.mobile.last_seen_ts = 0;
        }
        super::lan_web::build_mobile_view(&inner.mobile, inner.port)
    }

    pub(crate) fn mobile_refresh(&self) -> super::lan_web::MobileSessionView {
        let mut inner = self.0.lock().unwrap();
        inner.mobile.active = true;
        inner.mobile.token = random_hex(6);
        inner.mobile.client_label = None;
        inner.mobile.last_seen_ts = 0;
        super::lan_web::build_mobile_view(&inner.mobile, inner.port)
    }

    pub(crate) fn mobile_stop(&self) -> super::lan_web::MobileSessionView {
        let mut inner = self.0.lock().unwrap();
        inner.mobile.active = false;
        inner.mobile.token.clear();
        inner.mobile.client_label = None;
        inner.mobile.last_seen_ts = 0;
        super::lan_web::build_mobile_view(&inner.mobile, inner.port)
    }

    pub(crate) fn verify_mobile_token(&self, token: &str) -> bool {
        let inner = self.0.lock().unwrap();
        inner.mobile.active && !inner.mobile.token.is_empty() && inner.mobile.token == token
    }

    /// 更新手机最近活跃时间；若连接状态或设备标识发生变化返回 true 以触发前端刷新。
    pub(crate) fn touch_mobile_client(&self, label: &str) -> bool {
        let mut inner = self.0.lock().unwrap();
        let now = now_ms();
        let was_connected = inner.mobile.last_seen_ts > 0
            && now - inner.mobile.last_seen_ts <= super::lan_web::MOBILE_CONNECTED_TTL_MS;
        let label_changed = inner.mobile.client_label.as_deref() != Some(label);
        inner.mobile.last_seen_ts = now;
        inner.mobile.client_label = Some(label.to_string());
        !was_connected || label_changed
    }

    pub(crate) fn mobile_feed_snapshot(&self) -> (String, Vec<TransferView>) {
        let inner = self.0.lock().unwrap();
        let items = inner
            .transfers
            .iter()
            .filter(|t| t.peer_id == super::lan_web::MOBILE_PEER_ID)
            .cloned()
            .collect();
        (inner.config.device_name.clone(), items)
    }

    pub(crate) fn effective_save_dir_copy(&self) -> PathBuf {
        let inner = self.0.lock().unwrap();
        effective_save_dir(&inner)
    }

    pub(crate) fn mobile_file_path(&self, transfer_id: &str) -> Option<(PathBuf, String)> {
        let inner = self.0.lock().unwrap();
        let item = inner
            .transfers
            .iter()
            .find(|t| t.id == transfer_id && t.peer_id == super::lan_web::MOBILE_PEER_ID)?;
        let path = item.path.as_ref().or(item.preview_path.as_ref())?;
        Some((PathBuf::from(path), item.name.clone()))
    }
}

// ---------- 文件读写 ----------

fn identity_file(paths: &Paths) -> PathBuf {
    paths.root.join("secrets").join("lan_identity.json")
}

fn peers_file(paths: &Paths) -> PathBuf {
    paths.root.join("secrets").join("lan_peers.json")
}

fn config_file(paths: &Paths) -> PathBuf {
    paths.config.join("lan.json")
}

fn outbox_file(paths: &Paths) -> PathBuf {
    paths.cache.join("lan_outbox.json")
}

fn outbox_dir(paths: &Paths) -> PathBuf {
    paths.cache.join("lan_outbox")
}

fn load_outbox(paths: &Paths) -> Vec<QueuedTransfer> {
    let Ok(bytes) = std::fs::read(outbox_file(paths)) else { return Vec::new() };
    let Ok(list) = serde_json::from_slice::<Vec<QueuedTransfer>>(&bytes) else { return Vec::new() };
    list.into_iter()
        .filter(|q| {
            if q.kind == "file" {
                q.file_path.as_deref().map(|p| Path::new(p).exists()).unwrap_or(false)
            } else {
                q.text.as_deref().map(|t| !t.trim().is_empty()).unwrap_or(false)
            }
        })
        .collect()
}

fn save_outbox(paths: &Paths, list: &[QueuedTransfer]) {
    let file = outbox_file(paths);
    if let Some(parent) = file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_vec(list) {
        let tmp = file.with_extension("json.tmp");
        if std::fs::write(&tmp, json).is_ok() {
            let _ = std::fs::rename(&tmp, &file);
        }
    }
}

fn queued_to_transfer_view(q: &QueuedTransfer) -> TransferView {
    TransferView {
        id: q.id.clone(),
        direction: "send".into(),
        kind: q.kind.clone(),
        peer_id: q.peer_id.clone(),
        peer_name: q.peer_name.clone(),
        name: q.name.clone(),
        text: q.text.clone(),
        path: q.file_path.clone(),
        preview_path: q.preview_path.clone(),
        is_image: q.is_image,
        size: q.size,
        transferred: 0,
        speed_bps: None,
        status: "queued".into(),
        error: None,
        ts: q.ts,
    }
}

fn enqueue_outbox<R: Runtime>(app: &AppHandle<R>, lan: &LanState, entry: QueuedTransfer) -> TransferView {
    let view = queued_to_transfer_view(&entry);
    let snapshot = {
        let mut inner = lan.0.lock().unwrap();
        if !inner.outbox.iter().any(|q| q.id == entry.id) {
            inner.outbox.push(entry);
            if inner.outbox.len() > 60 {
                let excess = inner.outbox.len() - 60;
                for dropped in inner.outbox.drain(..excess) {
                    if dropped.is_temp_copy {
                        if let Some(p) = dropped.file_path {
                            let _ = std::fs::remove_file(p);
                        }
                    }
                }
            }
        }
        inner.outbox.clone()
    };
    let paths = app.state::<Paths>().inner().clone();
    save_outbox(&paths, &snapshot);
    upsert_transfer(app, lan, view.clone(), true);
    view
}

fn remove_outbox_item<R: Runtime>(app: &AppHandle<R>, lan: &LanState, id: &str) -> Option<QueuedTransfer> {
    let (removed, snapshot) = {
        let mut inner = lan.0.lock().unwrap();
        inner.outbox_inflight.remove(id);
        let pos = inner.outbox.iter().position(|q| q.id == id);
        let removed = pos.map(|i| inner.outbox.remove(i));
        (removed, inner.outbox.clone())
    };
    if let Some(ref q) = removed {
        if q.is_temp_copy {
            if let Some(ref p) = q.file_path {
                let _ = std::fs::remove_file(p);
            }
        }
        let paths = app.state::<Paths>().inner().clone();
        save_outbox(&paths, &snapshot);
    }
    removed
}

fn load_or_create_identity(paths: &Paths) -> Identity {
    let file = identity_file(paths);
    if let Ok(bytes) = std::fs::read(&file) {
        if let Ok(id) = serde_json::from_slice::<Identity>(&bytes) {
            if id.signing_key().is_ok() && !id.device_id.is_empty() {
                return id;
            }
        }
    }
    let mut secret = [0u8; 32];
    let _ = getrandom::fill(&mut secret);
    let key = SigningKey::from_bytes(&secret);
    let id = Identity {
        device_id: format!("any-{}", random_hex(8)),
        signing_key_hex: hex_encode(&secret),
        pubkey_hex: hex_encode(&key.verifying_key().to_bytes()),
    };
    if let Some(parent) = file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(json) = serde_json::to_vec_pretty(&id) {
        let tmp = file.with_extension("json.tmp");
        if std::fs::write(&tmp, json).is_ok() {
            restrict(&tmp, 0o600);
            let _ = std::fs::rename(&tmp, &file);
        }
    }
    id
}

fn load_trusted(paths: &Paths) -> HashMap<String, TrustedPeer> {
    let Ok(bytes) = std::fs::read(peers_file(paths)) else { return HashMap::new() };
    let Ok(list) = serde_json::from_slice::<Vec<TrustedPeer>>(&bytes) else { return HashMap::new() };
    list.into_iter().map(|p| (p.device_id.clone(), p)).collect()
}

fn save_trusted(paths: &Paths, map: &HashMap<String, TrustedPeer>) {
    let file = peers_file(paths);
    if let Some(parent) = file.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let list: Vec<&TrustedPeer> = map.values().collect();
    if let Ok(json) = serde_json::to_vec_pretty(&list) {
        let tmp = file.with_extension("json.tmp");
        if std::fs::write(&tmp, json).is_ok() {
            restrict(&tmp, 0o600);
            let _ = std::fs::rename(&tmp, &file);
        }
    }
}

fn load_config(paths: &Paths) -> LanConfig {
    let Ok(bytes) = std::fs::read(config_file(paths)) else { return LanConfig::default() };
    serde_json::from_slice::<LanConfig>(&bytes).unwrap_or_default()
}

fn save_config(paths: &Paths, cfg: &LanConfig) {
    let file = config_file(paths);
    if let Ok(json) = serde_json::to_vec_pretty(cfg) {
        let _ = std::fs::write(file, json);
    }
}

fn effective_save_dir(inner: &Inner) -> PathBuf {
    if let Some(custom) = &inner.config.save_dir {
        let p = PathBuf::from(custom.trim());
        if !custom.trim().is_empty() {
            return p;
        }
    }
    inner.default_save_dir.clone()
}

fn build_state_view(inner: &Inner) -> LanStateView {
    let now = now_ms();
    let id = inner.identity.as_ref();
    let self_info = SelfInfo {
        device_id: id.map(|x| x.device_id.clone()).unwrap_or_default(),
        name: inner.config.device_name.clone(),
        os: current_os().into(),
        fingerprint: id.map(|x| x.fingerprint()).unwrap_or_default(),
        port: inner.port,
        local_ips: primary_local_ip().into_iter().collect(),
        discovery_ok: inner.discovery_ok,
        save_dir: effective_save_dir(inner).to_string_lossy().into_owned(),
    };

    let mut peers_map: HashMap<String, PeerView> = HashMap::new();
    for t in inner.trusted.values() {
        let online = now - t.last_seen_ts <= PEER_STALE_MS;
        let mut ips = t.known_ips.clone();
        push_known_ip(&mut ips, &t.last_ip);
        peers_map.insert(
            t.device_id.clone(),
            PeerView {
                device_id: t.device_id.clone(),
                name: t.name.clone(),
                os: t.os.clone(),
                ip: t.last_ip.clone(),
                port: t.last_port,
                known_ips: ips,
                fingerprint: t.fingerprint.clone(),
                trusted: true,
                online,
                last_seen_ts: t.last_seen_ts,
                paired_ts: Some(t.paired_ts),
            },
        );
    }
    for s in inner.seen.values() {
        if now - s.last_seen_ts > PEER_STALE_MS {
            continue;
        }
        let trusted_entry = inner.trusted.get(&s.device_id);
        let fp = pubkey_fingerprint(&s.pubkey_hex);
        // 公钥指纹不一致时不覆盖已信任设备的信息
        if let Some(t) = trusted_entry {
            if t.pubkey_hex != s.pubkey_hex {
                continue;
            }
        }
        let mut ips = trusted_entry.map(|t| t.known_ips.clone()).unwrap_or_default();
        push_known_ip(&mut ips, &s.ip);
        peers_map.insert(
            s.device_id.clone(),
            PeerView {
                device_id: s.device_id.clone(),
                name: s.name.clone(),
                os: s.os.clone(),
                ip: s.ip.clone(),
                port: s.port,
                known_ips: ips,
                fingerprint: fp,
                trusted: trusted_entry.is_some(),
                online: true,
                last_seen_ts: s.last_seen_ts,
                paired_ts: trusted_entry.map(|t| t.paired_ts),
            },
        );
    }

    let mut peers: Vec<PeerView> = peers_map.into_values().collect();
    peers.sort_by(|a, b| {
        b.online
            .cmp(&a.online)
            .then_with(|| b.trusted.cmp(&a.trusted))
            .then_with(|| a.name.cmp(&b.name))
    });

    let mut pending_pairs: Vec<PairRequestView> = inner.pending_pairs.values().map(|(v, _)| v.clone()).collect();
    pending_pairs.sort_by(|a, b| b.created_ts.cmp(&a.created_ts));

    let mobile = super::lan_web::build_mobile_view(&inner.mobile, inner.port);

    LanStateView {
        self_info,
        config: inner.config.clone(),
        peers,
        pending_pairs,
        transfers: inner.transfers.clone(),
        last_sync: inner.last_sync.clone(),
        last_clip: inner.last_clip.clone(),
        mobile,
    }
}

pub(crate) fn emit_peers<R: Runtime>(app: &AppHandle<R>) {
    let _ = app.emit("lan-peers-changed", ());
}

pub(crate) fn upsert_transfer<R: Runtime>(app: &AppHandle<R>, lan: &LanState, item: TransferView, force_emit: bool) {
    let should_emit = {
        let mut inner = lan.0.lock().unwrap();
        if let Some(existing) = inner.transfers.iter_mut().find(|t| t.id == item.id) {
            *existing = item.clone();
        } else {
            inner.transfers.insert(0, item.clone());
            if inner.transfers.len() > MAX_TRANSFERS {
                inner.transfers.truncate(MAX_TRANSFERS);
            }
        }
        let now = now_ms();
        let last = inner.last_emit_ms.get(&item.id).copied().unwrap_or(0);
        if force_emit || now - last >= 120 {
            inner.last_emit_ms.insert(item.id.clone(), now);
            if item.status != "transferring" {
                inner.last_emit_ms.remove(&item.id);
            }
            true
        } else {
            false
        }
    };
    if should_emit {
        let _ = app.emit("lan-transfer-updated", &item);
    }
}

fn record_peer_seen<R: Runtime>(app: &AppHandle<R>, lan: &LanState, peer_id: String, name: String, os: String, pubkey_hex: String, ip: String, port: u16) {
    if peer_id.is_empty() || port == 0 || pubkey_hex.len() != 64 {
        return;
    }
    let (changed, should_auto_sync, persist_trusted) = {
        let mut inner = lan.0.lock().unwrap();
        if inner.identity.as_ref().map(|x| x.device_id.as_str()) == Some(peer_id.as_str()) {
            return;
        }
        let now = now_ms();
        let prev = inner.seen.get(&peer_id);
        let came_online = prev.map(|p| now - p.last_seen_ts > PEER_STALE_MS).unwrap_or(true);
        let changed = match prev {
            None => true,
            Some(p) => p.name != name || p.ip != ip || p.port != port || came_online,
        };
        inner.seen.insert(
            peer_id.clone(),
            SeenPeer {
                device_id: peer_id.clone(),
                name: name.clone(),
                os: os.clone(),
                pubkey_hex: pubkey_hex.clone(),
                ip: ip.clone(),
                port,
                last_seen_ts: now,
            },
        );
        let mut trigger_sync = false;
        let mut trusted_dirty = false;
        if let Some(t) = inner.trusted.get_mut(&peer_id) {
            if t.pubkey_hex == pubkey_hex {
                if t.name != name || t.last_ip != ip || t.last_port != port {
                    trusted_dirty = true;
                }
                t.name = name;
                t.os = os;
                t.last_ip = ip.clone();
                t.last_port = port;
                if push_known_ip(&mut t.known_ips, &ip) {
                    trusted_dirty = true;
                }
                t.last_seen_ts = now;
                if came_online && inner.config.auto_sync_trusted {
                    let last = inner.last_auto_sync_ms.get(&peer_id).copied().unwrap_or(0);
                    if now - last >= 30_000 {
                        inner.last_auto_sync_ms.insert(peer_id.clone(), now);
                        trigger_sync = true;
                    }
                }
            }
        }
        let snapshot = if trusted_dirty { Some(inner.trusted.clone()) } else { None };
        (changed, trigger_sync, snapshot)
    };
    if let Some(map) = persist_trusted {
        let paths = app.state::<Paths>().inner().clone();
        save_trusted(&paths, &map);
    }
    if changed {
        emit_peers(app);
    }
    // 发现受信任设备在线或更新 IP 后：立即触发待发队列顺向推送
    let has_queued = {
        let inner = lan.0.lock().unwrap();
        inner.outbox.iter().any(|q| q.peer_id == peer_id)
    };
    if has_queued {
        let app_f = app.clone();
        let lan_f = lan.clone();
        let pid_f = peer_id.clone();
        tauri::async_runtime::spawn(async move {
            flush_outbox_for_peer(&app_f, &lan_f, &pid_f).await;
        });
    }
    if should_auto_sync {
        let app_s = app.clone();
        let lan_s = lan.clone();
        let pid = peer_id;
        tauri::async_runtime::spawn(async move {
            let _ = sync_with_peer(&app_s, &lan_s, &pid).await;
        });
    }
}

fn peer_endpoint(lan: &LanState, peer_id: &str) -> Result<(String, u16, String, String, bool), String> {
    let inner = lan.0.lock().unwrap();
    if let Some(s) = inner.seen.get(peer_id) {
        let trusted = inner.trusted.get(peer_id).map(|t| t.pubkey_hex == s.pubkey_hex).unwrap_or(false);
        return Ok((s.ip.clone(), s.port, s.name.clone(), s.pubkey_hex.clone(), trusted));
    }
    if let Some(t) = inner.trusted.get(peer_id) {
        return Ok((t.last_ip.clone(), t.last_port, t.name.clone(), t.pubkey_hex.clone(), true));
    }
    Err("未找到该设备，请确认两边在同一个 Wi-Fi 下".into())
}

fn has_queued_for_peer(lan: &LanState, peer_id: &str) -> bool {
    let inner = lan.0.lock().unwrap();
    inner.outbox.iter().any(|q| q.peer_id == peer_id)
}

fn spawn_flush_for_peer<R: Runtime>(app: &AppHandle<R>, lan: &LanState, peer_id: &str) {
    let app_f = app.clone();
    let lan_f = lan.clone();
    let pid_f = peer_id.to_string();
    tauri::async_runtime::spawn(async move {
        flush_outbox_for_peer(&app_f, &lan_f, &pid_f).await;
    });
}

fn is_mismatch_or_self_reply(reply: &WireReply, expected_peer_id: &str) -> bool {
    reply.message == "SELF_LOOPBACK"
        || reply.message == "WRONG_TARGET"
        || (!reply.device_id.is_empty() && reply.device_id != expected_peer_id)
}

fn peer_candidate_endpoints(lan: &LanState, peer_id: &str) -> Result<(Vec<(String, u16)>, String, String, bool), String> {
    let self_ip = primary_local_ip();
    let inner = lan.0.lock().unwrap();
    if inner.identity.as_ref().map(|x| x.device_id.as_str()) == Some(peer_id) {
        return Err("不能发送给本机设备".into());
    }
    let mut eps: Vec<(String, u16)> = Vec::new();
    let mut push_ep = |ip: &str, port: u16| {
        let trimmed = ip.trim();
        let p = if port == 0 { PREFERRED_TCP_PORT } else { port };
        if !is_self_or_invalid_peer_ip(trimmed, self_ip.as_deref())
            && !eps.iter().any(|(x, xp)| x == trimmed && *xp == p)
        {
            eps.push((trimmed.to_string(), p));
        }
    };
    let (name, pk, trusted) = if let Some(s) = inner.seen.get(peer_id) {
        push_ep(&s.ip, s.port);
        if let Some(t) = inner.trusted.get(peer_id) {
            if t.pubkey_hex == s.pubkey_hex {
                push_ep(&t.last_ip, t.last_port);
                for k in &t.known_ips {
                    push_ep(k, t.last_port);
                }
                (s.name.clone(), s.pubkey_hex.clone(), true)
            } else {
                (s.name.clone(), s.pubkey_hex.clone(), false)
            }
        } else {
            (s.name.clone(), s.pubkey_hex.clone(), false)
        }
    } else if let Some(t) = inner.trusted.get(peer_id) {
        push_ep(&t.last_ip, t.last_port);
        for k in &t.known_ips {
            push_ep(k, t.last_port);
        }
        (t.name.clone(), t.pubkey_hex.clone(), true)
    } else {
        return Err("未找到该设备，请确认两边在同一个 Wi-Fi 下".into());
    };
    Ok((eps, name, pk, trusted))
}

async fn connect_peer_stream(eps: &[(String, u16)]) -> Result<(TcpStream, String, u16), String> {
    let mut last_err = "无法连接对方设备".to_string();
    for (idx, (ip, port)) in eps.iter().enumerate() {
        let wait = if idx == 0 { Duration::from_millis(1800) } else { Duration::from_millis(1200) };
        match tokio::time::timeout(wait, TcpStream::connect(format!("{ip}:{port}"))).await {
            Ok(Ok(stream)) => return Ok((stream, ip.clone(), *port)),
            Ok(Err(e)) => last_err = format!("连接失败：{e}"),
            Err(_) => last_err = "连接超时".into(),
        }
    }
    Err(last_err)
}

// ---------- 网络收发基础 ----------

async fn write_json_line<W: AsyncWriteExt + Unpin>(w: &mut W, value: &impl Serialize) -> Result<(), String> {
    let mut line = serde_json::to_vec(value).map_err(|e| e.to_string())?;
    line.push(b'\n');
    w.write_all(&line).await.map_err(|e| e.to_string())?;
    w.flush().await.map_err(|e| e.to_string())
}

async fn read_json_line<R: AsyncBufReadExt + Unpin, T: for<'de> Deserialize<'de>>(reader: &mut R) -> Result<T, String> {
    let mut buf = Vec::new();
    let mut limited = reader.take(MAX_HEADER_BYTES as u64);
    let n = limited.read_until(b'\n', &mut buf).await.map_err(|e| e.to_string())?;
    if n == 0 {
        return Err("连接已关闭".into());
    }
    serde_json::from_slice(&buf).map_err(|e| format!("协议解析失败：{e}"))
}

// ---------- 启动监听与发现 ----------

pub fn start<R: Runtime>(app: &AppHandle<R>) {
    let paths = app.state::<Paths>().inner().clone();
    let lan = app.state::<LanState>().inner().clone();
    let identity = load_or_create_identity(&paths);
    let trusted = load_trusted(&paths);
    let config = load_config(&paths);
    let default_save = default_downloads_dir(app);
    let saved_outbox = load_outbox(&paths);
    {
        let mut inner = lan.0.lock().unwrap();
        inner.identity = Some(identity);
        inner.trusted = trusted;
        inner.config = config;
        inner.default_save_dir = default_save;
        for q in &saved_outbox {
            inner.transfers.push(queued_to_transfer_view(q));
        }
        inner.outbox = saved_outbox;
    }

    let app_tcp = app.clone();
    let lan_tcp = lan.clone();
    tauri::async_runtime::spawn(async move {
        let listener = match TcpListener::bind(("0.0.0.0", PREFERRED_TCP_PORT)).await {
            Ok(l) => l,
            Err(_) => match TcpListener::bind(("0.0.0.0", 0)).await {
                Ok(l) => l,
                Err(_) => return,
            },
        };
        let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
        {
            let mut inner = lan_tcp.0.lock().unwrap();
            inner.port = port;
        }
        emit_peers(&app_tcp);

        // 启动 UDP 自动发现任务
        let app_disc = app_tcp.clone();
        let lan_disc = lan_tcp.clone();
        tauri::async_runtime::spawn(async move {
            run_discovery(app_disc, lan_disc, port).await;
        });

        // 启动已信任设备主动寻址与自动重连任务（离开局域网回来后免手动输 IP）
        let app_reconn = app_tcp.clone();
        let lan_reconn = lan_tcp.clone();
        tauri::async_runtime::spawn(async move {
            run_auto_reconnect(app_reconn, lan_reconn).await;
        });

        // 启动双向待发队列刷新 & 反向拉取任务（解决单向防火墙/对方后开软件导致的发不出）
        let app_pull = app_tcp.clone();
        let lan_pull = lan_tcp.clone();
        tauri::async_runtime::spawn(async move {
            run_outbox_and_reverse_pull(app_pull, lan_pull).await;
        });

        // 启动无感通用剪贴板监听任务（仅文字/网址与截图，O(1) 序号检测零负担）
        let app_clip = app_tcp.clone();
        let lan_clip = lan_tcp.clone();
        tauri::async_runtime::spawn(async move {
            run_universal_clipboard_watcher(app_clip, lan_clip).await;
        });

        loop {
            let Ok((stream, addr)) = listener.accept().await else {
                tokio::time::sleep(Duration::from_millis(100)).await;
                continue;
            };
            let app_c = app_tcp.clone();
            let lan_c = lan_tcp.clone();
            tauri::async_runtime::spawn(async move {
                let _ = handle_connection(app_c, lan_c, stream, addr).await;
            });
        }
    });
}

async fn run_discovery<R: Runtime>(app: AppHandle<R>, lan: LanState, tcp_port: u16) {
    let bind_addr = SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, DISCOVERY_PORT);
    let std_sock = match std::net::UdpSocket::bind(bind_addr) {
        Ok(s) => s,
        Err(_) => match std::net::UdpSocket::bind("0.0.0.0:0") {
            Ok(s) => s,
            Err(_) => return,
        },
    };
    let _ = std_sock.set_broadcast(true);
    let _ = std_sock.set_multicast_loop_v4(false);
    let joined = std_sock.join_multicast_v4(&DISCOVERY_GROUP, &Ipv4Addr::UNSPECIFIED).is_ok();
    let _ = std_sock.set_nonblocking(true);
    let Ok(sock) = UdpSocket::from_std(std_sock) else { return };

    {
        let mut inner = lan.0.lock().unwrap();
        inner.discovery_ok = joined;
    }
    emit_peers(&app);

    let sock = Arc::new(sock);
    let sock_tx = sock.clone();
    let lan_tx = lan.clone();
    let app_tx = app.clone();
    tauri::async_runtime::spawn(async move {
        let mut last_prune = now_ms();
        loop {
            let (enabled, beacon) = {
                let inner = lan_tx.0.lock().unwrap();
                let b = inner.identity.as_ref().map(|id| Beacon {
                    v: 1,
                    app: "any-lan".into(),
                    device_id: id.device_id.clone(),
                    name: inner.config.device_name.clone(),
                    os: current_os().into(),
                    port: tcp_port,
                    pubkey: id.pubkey_hex.clone(),
                    ts: now_ms(),
                });
                (inner.config.enabled, b)
            };
            if enabled {
                if let Some(b) = beacon {
                    if let Ok(bytes) = serde_json::to_vec(&b) {
                        let _ = sock_tx.send_to(&bytes, (DISCOVERY_GROUP, DISCOVERY_PORT)).await;
                        let _ = sock_tx.send_to(&bytes, (Ipv4Addr::BROADCAST, DISCOVERY_PORT)).await;
                    }
                }
            }
            if now_ms() - last_prune >= 5_000 {
                last_prune = now_ms();
                let changed = {
                    let mut inner = lan_tx.0.lock().unwrap();
                    let before = inner.seen.len();
                    let now = now_ms();
                    inner.seen.retain(|_, s| now - s.last_seen_ts <= PEER_STALE_MS * 2);
                    before != inner.seen.len()
                };
                if changed {
                    emit_peers(&app_tx);
                }
            }
            tokio::time::sleep(BEACON_INTERVAL).await;
        }
    });

    let mut buf = [0u8; 2048];
    loop {
        match sock.recv_from(&mut buf).await {
            Ok((n, src)) => {
                let Ok(beacon) = serde_json::from_slice::<Beacon>(&buf[..n]) else { continue };
                if beacon.app != "any-lan" || beacon.v != 1 {
                    continue;
                }
                let enabled = lan.0.lock().unwrap().config.enabled;
                if !enabled {
                    continue;
                }
                record_peer_seen(
                    &app,
                    &lan,
                    beacon.device_id,
                    beacon.name,
                    beacon.os,
                    beacon.pubkey,
                    src.ip().to_string(),
                    beacon.port,
                );
            }
            Err(_) => {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
        }
    }
}

// ---------- 服务端连接处理 ----------

async fn handle_connection<R: Runtime>(app: AppHandle<R>, lan: LanState, stream: TcpStream, addr: SocketAddr) -> Result<(), String> {
    // 同端口分流：首字节为 '{' 走 Any-to-Any JSON 协议，其余 HTTP 请求走手机扫码快传服务
    let mut peek = [0u8; 1];
    if let Ok(1) = tokio::time::timeout(Duration::from_secs(5), stream.peek(&mut peek)).await.unwrap_or(Ok(0)) {
        if peek[0] != b'{' {
            return super::lan_web::handle_http(app, lan, stream, addr).await;
        }
    }
    let _ = stream.set_nodelay(true);
    let mut reader = BufReader::with_capacity(CHUNK_SIZE, stream);
    let hdr: WireHeader = read_json_line(&mut reader).await?;
    let peer_ip = addr.ip().to_string();

    let (enabled, identity, self_name, self_port) = {
        let inner = lan.0.lock().unwrap();
        (inner.config.enabled, inner.identity.clone(), inner.config.device_name.clone(), inner.port)
    };
    let Some(id) = identity else {
        let reply = WireReply { ok: false, accepted: false, message: "本机身份未就绪".into(), ..empty_reply() };
        return write_json_line(reader.get_mut(), &reply).await;
    };
    if !enabled {
        let reply = WireReply { ok: false, accepted: false, message: "对方已关闭局域网互联".into(), ..empty_reply() };
        return write_json_line(reader.get_mut(), &reply).await;
    }
    // 绝对防自发：任何携带本机 device_id 的请求一律拒绝（杜绝 DHCP 换 IP / 虚拟网卡 198.18.x / 回环误发给自己）
    if !hdr.device_id.is_empty() && hdr.device_id == id.device_id {
        let reply = WireReply {
            ok: false,
            accepted: false,
            device_id: id.device_id,
            message: "SELF_LOOPBACK".into(),
            ..empty_reply()
        };
        return write_json_line(reader.get_mut(), &reply).await;
    }
    // 绝对防错发：若发件人指定了目标设备 ID 且与本机不符，立刻拒收并告知发送方转入离线队列
    if !hdr.target_device_id.is_empty() && hdr.target_device_id != id.device_id {
        let reply = WireReply {
            ok: false,
            accepted: false,
            device_id: id.device_id,
            message: "WRONG_TARGET".into(),
            ..empty_reply()
        };
        return write_json_line(reader.get_mut(), &reply).await;
    }

    match hdr.op.as_str() {
        "hello" => {
            let key = id.signing_key()?;
            let sig = sign_message(&key, &format!("hello:{}:{}", id.device_id, hdr.challenge));
            let reply = WireReply {
                ok: true,
                accepted: true,
                device_id: id.device_id,
                name: self_name,
                os: current_os().into(),
                port: self_port,
                pubkey: id.pubkey_hex,
                sig,
                message: String::new(),
                ..empty_reply()
            };
            write_json_line(reader.get_mut(), &reply).await
        }
        "pair_request" => {
            let expected_msg = format!("pair:{}:{}", hdr.device_id, hdr.challenge);
            if hdr.device_id.is_empty() || !verify_signature(&hdr.pubkey, &expected_msg, &hdr.sig) {
                let reply = WireReply { ok: false, accepted: false, message: "配对签名校验失败".into(), ..empty_reply() };
                return write_json_line(reader.get_mut(), &reply).await;
            }
            record_peer_seen(&app, &lan, hdr.device_id.clone(), hdr.name.clone(), hdr.os.clone(), hdr.pubkey.clone(), peer_ip.clone(), hdr.port);
            let request_id = random_hex(8);
            let code = pairing_code(&id.pubkey_hex, &hdr.pubkey, &hdr.challenge);
            let view = PairRequestView {
                request_id: request_id.clone(),
                device_id: hdr.device_id.clone(),
                name: hdr.name.clone(),
                os: hdr.os.clone(),
                ip: peer_ip.clone(),
                fingerprint: pubkey_fingerprint(&hdr.pubkey),
                code,
                created_ts: now_ms(),
            };
            let (tx, rx) = oneshot::channel();
            {
                let mut inner = lan.0.lock().unwrap();
                inner.pending_pairs.insert(request_id.clone(), (view.clone(), tx));
            }
            let _ = app.emit("lan-pair-request", &view);
            emit_peers(&app);

            let accepted = tokio::time::timeout(PAIR_TIMEOUT, rx).await.ok().and_then(|r| r.ok()).unwrap_or(false);
            {
                let mut inner = lan.0.lock().unwrap();
                inner.pending_pairs.remove(&request_id);
            }
            if accepted {
                let paths = app.state::<Paths>().inner().clone();
                let mut inner = lan.0.lock().unwrap();
                let now = now_ms();
                let mut known_ips = inner
                    .trusted
                    .get(&hdr.device_id)
                    .map(|t| t.known_ips.clone())
                    .unwrap_or_default();
                push_known_ip(&mut known_ips, &peer_ip);
                inner.trusted.insert(
                    hdr.device_id.clone(),
                    TrustedPeer {
                        device_id: hdr.device_id,
                        name: hdr.name,
                        os: hdr.os,
                        pubkey_hex: hdr.pubkey,
                        fingerprint: view.fingerprint,
                        last_ip: peer_ip,
                        last_port: hdr.port,
                        known_ips,
                        last_seen_ts: now,
                        paired_ts: now,
                    },
                );
                save_trusted(&paths, &inner.trusted);
            }
            emit_peers(&app);

            let key = id.signing_key()?;
            let sig = sign_message(&key, &format!("pair-reply:{}:{}:{}", id.device_id, hdr.challenge, accepted));
            let reply = WireReply {
                ok: true,
                accepted,
                device_id: id.device_id,
                name: self_name,
                os: current_os().into(),
                port: self_port,
                pubkey: id.pubkey_hex,
                sig,
                message: if accepted { "已配对".into() } else { "对方拒绝或超时".into() },
                ..empty_reply()
            };
            write_json_line(reader.get_mut(), &reply).await
        }
        "text" => {
            let sig_msg = format!("text:{}:{}:{}", hdr.device_id, hdr.transfer_id, sha256_hex(hdr.text.as_bytes()));
            if !verify_signature(&hdr.pubkey, &sig_msg, &hdr.sig) {
                let reply = WireReply { ok: false, accepted: false, message: "签名校验失败".into(), ..empty_reply() };
                return write_json_line(reader.get_mut(), &reply).await;
            }
            record_peer_seen(&app, &lan, hdr.device_id.clone(), hdr.name.clone(), hdr.os.clone(), hdr.pubkey.clone(), peer_ip.clone(), hdr.port);
            let (is_trusted, auto_accept, already_done) = {
                let inner = lan.0.lock().unwrap();
                let t = inner.trusted.get(&hdr.device_id).map(|p| p.pubkey_hex == hdr.pubkey).unwrap_or(false);
                let dup = !hdr.transfer_id.is_empty()
                    && inner.transfers.iter().any(|x| x.id == hdr.transfer_id && x.direction == "receive" && x.status == "done");
                (t, inner.config.auto_accept_trusted, dup)
            };
            if already_done {
                let reply = WireReply { ok: true, accepted: true, device_id: id.device_id, message: "已接收".into(), ..empty_reply() };
                return write_json_line(reader.get_mut(), &reply).await;
            }
            let tid = if hdr.transfer_id.is_empty() { random_hex(8) } else { hdr.transfer_id };
            let preview: String = hdr.text.chars().take(48).collect();
            let mut item = TransferView {
                id: tid.clone(),
                direction: "receive".into(),
                kind: "text".into(),
                peer_id: hdr.device_id,
                peer_name: hdr.name,
                name: preview,
                text: Some(hdr.text.clone()),
                path: None,
                preview_path: None,
                is_image: false,
                size: hdr.text.len() as u64,
                transferred: 0,
                speed_bps: None,
                status: if is_trusted && auto_accept { "done".into() } else { "pending".into() },
                error: None,
                ts: now_ms(),
            };
            if is_trusted && auto_accept {
                item.transferred = item.size;
                upsert_transfer(&app, &lan, item, true);
                let reply = WireReply { ok: true, accepted: true, device_id: id.device_id, message: "已接收".into(), ..empty_reply() };
                return write_json_line(reader.get_mut(), &reply).await;
            }
            let (tx, rx) = oneshot::channel();
            {
                let mut inner = lan.0.lock().unwrap();
                inner.pending_transfers.insert(tid.clone(), tx);
            }
            upsert_transfer(&app, &lan, item.clone(), true);
            let accepted = tokio::time::timeout(OFFER_TIMEOUT, rx).await.ok().and_then(|r| r.ok()).unwrap_or(false);
            {
                let mut inner = lan.0.lock().unwrap();
                inner.pending_transfers.remove(&tid);
            }
            item.status = if accepted { "done".into() } else { "rejected".into() };
            if accepted {
                item.transferred = item.size;
            }
            upsert_transfer(&app, &lan, item, true);
            let reply = WireReply { ok: true, accepted, device_id: id.device_id, message: if accepted { "已接收".into() } else { "已拒绝".into() }, ..empty_reply() };
            write_json_line(reader.get_mut(), &reply).await
        }
        "file_offer" => {
            let sig_msg = format!("file:{}:{}:{}:{}:{}", hdr.device_id, hdr.transfer_id, hdr.file_name, hdr.size, hdr.sha256);
            if !verify_signature(&hdr.pubkey, &sig_msg, &hdr.sig) {
                let reply = WireReply { ok: false, accepted: false, message: "文件签名校验失败".into(), ..empty_reply() };
                return write_json_line(reader.get_mut(), &reply).await;
            }
            record_peer_seen(&app, &lan, hdr.device_id.clone(), hdr.name.clone(), hdr.os.clone(), hdr.pubkey.clone(), peer_ip.clone(), hdr.port);
            let (is_trusted, auto_accept, save_dir) = {
                let inner = lan.0.lock().unwrap();
                let t = inner.trusted.get(&hdr.device_id).map(|p| p.pubkey_hex == hdr.pubkey).unwrap_or(false);
                (t, inner.config.auto_accept_trusted, effective_save_dir(&inner))
            };
            let tid = if hdr.transfer_id.is_empty() { random_hex(8) } else { hdr.transfer_id };
            let clean_name = sanitize_filename(&hdr.file_name);
            let is_img = is_image_name(&clean_name);
            let mut item = TransferView {
                id: tid.clone(),
                direction: "receive".into(),
                kind: "file".into(),
                peer_id: hdr.device_id,
                peer_name: hdr.name,
                name: clean_name.clone(),
                text: None,
                path: None,
                preview_path: None,
                is_image: is_img,
                size: hdr.size,
                transferred: 0,
                speed_bps: None,
                status: if is_trusted && auto_accept { "transferring".into() } else { "pending".into() },
                error: None,
                ts: now_ms(),
            };
            let accepted = if is_trusted && auto_accept {
                upsert_transfer(&app, &lan, item.clone(), true);
                true
            } else {
                let (tx, rx) = oneshot::channel();
                {
                    let mut inner = lan.0.lock().unwrap();
                    inner.pending_transfers.insert(tid.clone(), tx);
                }
                upsert_transfer(&app, &lan, item.clone(), true);
                let ok = tokio::time::timeout(OFFER_TIMEOUT, rx).await.ok().and_then(|r| r.ok()).unwrap_or(false);
                {
                    let mut inner = lan.0.lock().unwrap();
                    inner.pending_transfers.remove(&tid);
                }
                ok
            };

            let reply = WireReply { ok: true, accepted, device_id: id.device_id.clone(), message: if accepted { "开始接收".into() } else { "已拒绝".into() }, ..empty_reply() };
            write_json_line(reader.get_mut(), &reply).await?;
            if !accepted {
                item.status = "rejected".into();
                upsert_transfer(&app, &lan, item, true);
                return Ok(());
            }

            item.status = "transferring".into();
            upsert_transfer(&app, &lan, item.clone(), true);

            if let Err(e) = std::fs::create_dir_all(&save_dir) {
                item.status = "failed".into();
                item.error = Some(format!("无法创建保存目录：{e}"));
                upsert_transfer(&app, &lan, item, true);
                return Ok(());
            }
            let dest = unique_dest(&save_dir, &clean_name);
            let part = dest.with_extension(format!("{}.anypart", dest.extension().and_then(|e| e.to_str()).unwrap_or("bin")));
            let mut out = match File::create(&part).await {
                Ok(f) => f,
                Err(e) => {
                    item.status = "failed".into();
                    item.error = Some(format!("无法写入文件：{e}"));
                    upsert_transfer(&app, &lan, item, true);
                    return Ok(());
                }
            };

            let mut remaining = hdr.size;
            let mut received = 0u64;
            let started = std::time::Instant::now();
            let mut hasher = Sha256::new();
            let mut buf = vec![0u8; CHUNK_SIZE];
            let stream_res: Result<(), String> = async {
                while remaining > 0 {
                    let want = (remaining as usize).min(CHUNK_SIZE);
                    let n = tokio::time::timeout(Duration::from_secs(30), reader.read(&mut buf[..want]))
                        .await
                        .map_err(|_| "接收超时".to_string())?
                        .map_err(|e| format!("读取失败：{e}"))?;
                    if n == 0 {
                        return Err("对方提前断开连接".into());
                    }
                    out.write_all(&buf[..n]).await.map_err(|e| format!("写入失败：{e}"))?;
                    hasher.update(&buf[..n]);
                    remaining -= n as u64;
                    received += n as u64;
                    let elapsed = started.elapsed().as_secs_f64();
                    item.transferred = received;
                    if elapsed > 0.01 {
                        item.speed_bps = Some((received as f64 / elapsed) as u64);
                    }
                    upsert_transfer(&app, &lan, item.clone(), false);
                }
                out.flush().await.map_err(|e| format!("刷盘失败：{e}"))?;
                Ok(())
            }
            .await;
            drop(out);

            if let Err(e) = stream_res {
                let _ = tokio::fs::remove_file(&part).await;
                item.status = "failed".into();
                item.error = Some(e);
                upsert_transfer(&app, &lan, item, true);
                let _ = write_json_line(reader.get_mut(), &WireReply { ok: false, accepted: false, message: "接收失败".into(), ..empty_reply() }).await;
                return Ok(());
            }

            let actual_hash = hex_encode(&hasher.finalize());
            if !hdr.sha256.is_empty() && actual_hash != hdr.sha256 {
                let _ = tokio::fs::remove_file(&part).await;
                item.status = "failed".into();
                item.error = Some("文件校验失败（SHA-256 不一致）".into());
                upsert_transfer(&app, &lan, item, true);
                let _ = write_json_line(reader.get_mut(), &WireReply { ok: false, accepted: false, message: "校验失败".into(), ..empty_reply() }).await;
                return Ok(());
            }

            if let Err(e) = tokio::fs::rename(&part, &dest).await {
                let _ = tokio::fs::remove_file(&part).await;
                item.status = "failed".into();
                item.error = Some(format!("保存文件失败：{e}"));
                upsert_transfer(&app, &lan, item, true);
                return Ok(());
            }

            let total_secs = started.elapsed().as_secs_f64();
            item.status = "done".into();
            item.transferred = hdr.size;
            if total_secs > 0.001 && hdr.size > 0 {
                item.speed_bps = Some((hdr.size as f64 / total_secs) as u64);
            }
            item.path = Some(dest.to_string_lossy().into_owned());
            item.name = dest.file_name().and_then(|s| s.to_str()).unwrap_or(&clean_name).to_string();
            if is_img {
                let paths = app.state::<Paths>();
                item.preview_path = save_preview_from_file(&paths, &tid, &item.name, &dest);
            }
            upsert_transfer(&app, &lan, item, true);
            let _ = write_json_line(reader.get_mut(), &WireReply { ok: true, accepted: true, message: "已保存".into(), ..empty_reply() }).await;
            Ok(())
        }
        "sync_exchange" => {
            // 仅允许已信任设备同步，且必须通过 Ed25519 签名认证
            let trusted_info = {
                let inner = lan.0.lock().unwrap();
                inner
                    .trusted
                    .get(&hdr.device_id)
                    .map(|tp| (tp.pubkey_hex.clone(), tp.name.clone(), inner.config.sync_scopes()))
            };
            let Some((trusted_pk, peer_name, scopes)) = trusted_info else {
                let reply = WireReply { ok: false, accepted: false, message: "仅支持已信任设备同步，请先配对".into(), ..empty_reply() };
                return write_json_line(reader.get_mut(), &reply).await;
            };
            let sig_msg = format!("sync:{}:{}", hdr.device_id, hdr.eph_pub);
            if hdr.pubkey != trusted_pk || !verify_signature(&trusted_pk, &sig_msg, &hdr.sig) {
                let reply = WireReply { ok: false, accepted: false, message: "同步身份校验失败".into(), ..empty_reply() };
                return write_json_line(reader.get_mut(), &reply).await;
            }
            let Ok(peer_eph_vec) = hex_decode(&hdr.eph_pub) else {
                let reply = WireReply { ok: false, accepted: false, message: "无效的会话公钥".into(), ..empty_reply() };
                return write_json_line(reader.get_mut(), &reply).await;
            };
            let Ok(peer_eph_arr): Result<[u8; 32], _> = peer_eph_vec.try_into() else {
                let reply = WireReply { ok: false, accepted: false, message: "会话公钥长度无效".into(), ..empty_reply() };
                return write_json_line(reader.get_mut(), &reply).await;
            };

            let (my_eph_sec, my_eph_pub) = lan_sync::new_ephemeral_keypair();
            let my_eph_hex = hex_encode(&my_eph_pub);
            let key = id.signing_key()?;
            let reply_sig = sign_message(&key, &format!("sync-reply:{}:{my_eph_hex}:{}", id.device_id, hdr.eph_pub));
            let session_key = lan_sync::derive_session_key(&my_eph_sec, peer_eph_arr, &id.pubkey_hex, &trusted_pk);

            let reply = WireReply {
                ok: true,
                accepted: true,
                device_id: id.device_id,
                name: self_name,
                os: current_os().into(),
                port: self_port,
                pubkey: id.pubkey_hex,
                sig: reply_sig,
                eph_pub: my_eph_hex,
                message: "ready".into(),
            };
            write_json_line(reader.get_mut(), &reply).await?;

            // 1. 读对方的加密包（4 字节大端长度 + 密文，上限 64MB）
            let remote_ct = read_framed_bytes(&mut reader, 64 * 1024 * 1024).await?;
            let remote_bundle = lan_sync::decrypt_bundle(&session_key, &remote_ct)?;

            // 2. 导出本机快照，再把对方快照合并进本机
            let paths = app.state::<Paths>().inner().clone();
            let db = app.state::<Db>();
            let (local_bundle, summary) = {
                let mut conn = db.0.lock().unwrap();
                let local_b = lan_sync::export_bundle(&conn, &paths, &scopes)?;
                let sum = lan_sync::merge_bundle(&mut conn, &paths, &remote_bundle, &scopes, &hdr.device_id, &peer_name)?;
                (local_b, sum)
            };

            // 3. 加密发回本机快照给对方合并
            let local_ct = lan_sync::encrypt_bundle(&session_key, &local_bundle)?;
            write_framed_bytes(reader.get_mut(), &local_ct).await?;

            {
                let mut inner = lan.0.lock().unwrap();
                inner.last_sync = Some(summary.clone());
            }
            let _ = app.emit("lan-sync-completed", &summary);
            emit_peers(&app);
            Ok(())
        }
        "pull_outbox" => {
            let sig_msg = format!("pull:{}:{}", hdr.device_id, hdr.challenge);
            let trusted_ok = {
                let inner = lan.0.lock().unwrap();
                inner
                    .trusted
                    .get(&hdr.device_id)
                    .map(|p| p.pubkey_hex == hdr.pubkey)
                    .unwrap_or(false)
            };
            if !trusted_ok || !verify_signature(&hdr.pubkey, &sig_msg, &hdr.sig) {
                let reply = WireReply { ok: false, accepted: false, message: "仅已配对设备可拉取待发队列".into(), ..empty_reply() };
                return write_json_line(reader.get_mut(), &reply).await;
            }
            record_peer_seen(&app, &lan, hdr.device_id.clone(), hdr.name.clone(), hdr.os.clone(), hdr.pubkey.clone(), peer_ip.clone(), hdr.port);

            let (claimed, acquired) = {
                let mut inner = lan.0.lock().unwrap();
                if inner.outbox_peer_busy.contains(&hdr.device_id) {
                    (Vec::new(), false)
                } else {
                    let mut out = Vec::new();
                    for q in &inner.outbox {
                        if q.peer_id == hdr.device_id && !inner.outbox_inflight.contains(&q.id) {
                            out.push(q.clone());
                        }
                    }
                    out.sort_by_key(|q| q.ts);
                    if !out.is_empty() {
                        inner.outbox_peer_busy.insert(hdr.device_id.clone());
                        for q in &out {
                            inner.outbox_inflight.insert(q.id.clone());
                        }
                    }
                    (out, true)
                }
            };

            let reply = WireReply {
                ok: true,
                accepted: true,
                device_id: id.device_id,
                name: self_name,
                os: current_os().into(),
                port: self_port,
                pubkey: id.pubkey_hex,
                message: claimed.len().to_string(),
                ..empty_reply()
            };
            if let Err(e) = write_json_line(reader.get_mut(), &reply).await {
                let mut inner = lan.0.lock().unwrap();
                for q in &claimed {
                    inner.outbox_inflight.remove(&q.id);
                }
                if acquired && !claimed.is_empty() {
                    inner.outbox_peer_busy.remove(&hdr.device_id);
                }
                return Err(e);
            }

            for q in &claimed {
                let delivered = deliver_queued_over_pull(&app, &lan, &mut reader, q).await;
                if delivered {
                    remove_outbox_item(&app, &lan, &q.id);
                } else {
                    {
                        let mut inner = lan.0.lock().unwrap();
                        inner.outbox_inflight.remove(&q.id);
                    }
                    upsert_transfer(&app, &lan, queued_to_transfer_view(q), true);
                    break;
                }
            }
            {
                let mut inner = lan.0.lock().unwrap();
                for q in &claimed {
                    inner.outbox_inflight.remove(&q.id);
                }
                if acquired && !claimed.is_empty() {
                    inner.outbox_peer_busy.remove(&hdr.device_id);
                }
            }
            Ok(())
        }
        "clip_push" => {
            let trusted_info = {
                let inner = lan.0.lock().unwrap();
                inner.trusted.get(&hdr.device_id).map(|p| {
                    (
                        p.pubkey_hex.clone(),
                        p.name.clone(),
                        inner.config.enabled && inner.config.sync_clipboard,
                    )
                })
            };
            let Some((trusted_pk, peer_name, clip_enabled)) = trusted_info else {
                let reply = WireReply { ok: false, accepted: false, message: "仅已配对设备支持通用剪贴板".into(), ..empty_reply() };
                return write_json_line(reader.get_mut(), &reply).await;
            };
            let sig_msg = format!("clip_push:{}:{}", hdr.device_id, hdr.eph_pub);
            if hdr.pubkey != trusted_pk || !verify_signature(&trusted_pk, &sig_msg, &hdr.sig) {
                let reply = WireReply { ok: false, accepted: false, message: "剪贴板同步签名校验失败".into(), ..empty_reply() };
                return write_json_line(reader.get_mut(), &reply).await;
            }
            record_peer_seen(&app, &lan, hdr.device_id.clone(), hdr.name.clone(), hdr.os.clone(), hdr.pubkey.clone(), peer_ip.clone(), hdr.port);
            if !clip_enabled {
                let reply = WireReply { ok: true, accepted: false, message: "disabled".into(), ..empty_reply() };
                return write_json_line(reader.get_mut(), &reply).await;
            }
            let Ok(peer_eph_arr): Result<[u8; 32], _> = hex_decode(&hdr.eph_pub).and_then(|v| v.try_into().map_err(|_| String::new())) else {
                let reply = WireReply { ok: false, accepted: false, message: "会话公钥无效".into(), ..empty_reply() };
                return write_json_line(reader.get_mut(), &reply).await;
            };

            let (my_eph_sec, my_eph_pub) = lan_sync::new_ephemeral_keypair();
            let my_eph_hex = hex_encode(&my_eph_pub);
            let key = id.signing_key()?;
            let reply_sig = sign_message(&key, &format!("clip_push_reply:{}:{my_eph_hex}:{}", id.device_id, hdr.eph_pub));
            let session_key = lan_sync::derive_session_key(&my_eph_sec, peer_eph_arr, &id.pubkey_hex, &trusted_pk);

            let reply = WireReply {
                ok: true,
                accepted: true,
                device_id: id.device_id,
                name: self_name,
                os: current_os().into(),
                port: self_port,
                pubkey: id.pubkey_hex,
                sig: reply_sig,
                eph_pub: my_eph_hex,
                message: "ready".into(),
            };
            write_json_line(reader.get_mut(), &reply).await?;

            let ct = read_framed_bytes(&mut reader, MAX_CLIP_WIRE_BYTES).await?;
            let plain = lan_sync::decrypt_raw(&session_key, &ct)?;
            let payload: ClipWirePayload = serde_json::from_slice(&plain).map_err(|e| format!("剪贴板载荷解析失败：{e}"))?;
            let _ = apply_incoming_clip(&app, &lan, &hdr.device_id, &peer_name, payload).await;
            let ack = WireReply { ok: true, accepted: true, message: "ok".into(), ..empty_reply() };
            write_json_line(reader.get_mut(), &ack).await
        }
        "clip_pull" => {
            let pull_info = {
                let inner = lan.0.lock().unwrap();
                inner.trusted.get(&hdr.device_id).map(|p| {
                    let now = now_ms();
                    let cand = inner.latest_local_clip.as_ref().and_then(|c| {
                        let fresh = now - c.ts <= CLIP_CATCHUP_TTL_MS;
                        let unseen = hdr.sha256 != c.hash
                            && inner.clip_sent_to.get(&hdr.device_id).map(|h| h != &c.hash).unwrap_or(true);
                        if fresh && unseen {
                            Some(c.clone())
                        } else {
                            None
                        }
                    });
                    (p.pubkey_hex.clone(), inner.config.enabled && inner.config.sync_clipboard, cand)
                })
            };
            let Some((trusted_pk, clip_enabled, candidate)) = pull_info else {
                let reply = WireReply { ok: false, accepted: false, message: "仅已配对设备可拉取剪贴板".into(), ..empty_reply() };
                return write_json_line(reader.get_mut(), &reply).await;
            };
            let sig_msg = format!("clip_pull:{}:{}", hdr.device_id, hdr.eph_pub);
            if hdr.pubkey != trusted_pk || !verify_signature(&trusted_pk, &sig_msg, &hdr.sig) {
                let reply = WireReply { ok: false, accepted: false, message: "剪贴板拉取签名校验失败".into(), ..empty_reply() };
                return write_json_line(reader.get_mut(), &reply).await;
            }
            record_peer_seen(&app, &lan, hdr.device_id.clone(), hdr.name.clone(), hdr.os.clone(), hdr.pubkey.clone(), peer_ip.clone(), hdr.port);

            let Some(clip) = (if clip_enabled { candidate } else { None }) else {
                let reply = WireReply {
                    ok: true,
                    accepted: true,
                    device_id: id.device_id,
                    name: self_name,
                    os: current_os().into(),
                    port: self_port,
                    pubkey: id.pubkey_hex,
                    message: "none".into(),
                    ..empty_reply()
                };
                return write_json_line(reader.get_mut(), &reply).await;
            };
            let Ok(peer_eph_arr): Result<[u8; 32], _> = hex_decode(&hdr.eph_pub).and_then(|v| v.try_into().map_err(|_| String::new())) else {
                let reply = WireReply { ok: false, accepted: false, message: "会话公钥无效".into(), ..empty_reply() };
                return write_json_line(reader.get_mut(), &reply).await;
            };

            let (my_eph_sec, my_eph_pub) = lan_sync::new_ephemeral_keypair();
            let my_eph_hex = hex_encode(&my_eph_pub);
            let key = id.signing_key()?;
            let reply_sig = sign_message(&key, &format!("clip_pull_reply:{}:{my_eph_hex}:{}", id.device_id, hdr.eph_pub));
            let session_key = lan_sync::derive_session_key(&my_eph_sec, peer_eph_arr, &id.pubkey_hex, &trusted_pk);

            let wire = ClipWirePayload {
                kind: clip.kind.clone(),
                hash: clip.hash.clone(),
                ts: clip.ts,
                preview: clip.preview.clone(),
                data_b64: B64.encode(&clip.data),
            };
            let plain = serde_json::to_vec(&wire).map_err(|e| e.to_string())?;
            let ct = lan_sync::encrypt_raw(&session_key, &plain)?;

            let reply = WireReply {
                ok: true,
                accepted: true,
                device_id: id.device_id,
                name: self_name,
                os: current_os().into(),
                port: self_port,
                pubkey: id.pubkey_hex,
                sig: reply_sig,
                eph_pub: my_eph_hex,
                message: "clip".into(),
            };
            write_json_line(reader.get_mut(), &reply).await?;
            write_framed_bytes(reader.get_mut(), &ct).await?;
            let _ = tokio::time::timeout(Duration::from_secs(5), read_json_line::<_, WireReply>(&mut reader)).await;
            {
                let mut inner = lan.0.lock().unwrap();
                inner.clip_sent_to.insert(hdr.device_id.clone(), clip.hash);
                inner.last_clip = Some(ClipSyncInfo {
                    direction: "send".into(),
                    kind: clip.kind,
                    preview: clip.preview,
                    peer_name: hdr.name,
                    ts: now_ms(),
                });
            }
            emit_peers(&app);
            Ok(())
        }
        _ => {
            let reply = WireReply { ok: false, accepted: false, message: "未知操作".into(), ..empty_reply() };
            write_json_line(reader.get_mut(), &reply).await
        }
    }
}

fn empty_reply() -> WireReply {
    WireReply {
        ok: false,
        accepted: false,
        message: String::new(),
        device_id: String::new(),
        name: String::new(),
        os: String::new(),
        port: 0,
        pubkey: String::new(),
        sig: String::new(),
        eph_pub: String::new(),
    }
}

async fn write_framed_bytes<W: AsyncWriteExt + Unpin>(w: &mut W, data: &[u8]) -> Result<(), String> {
    let len = u32::try_from(data.len()).map_err(|_| "同步数据包过大".to_string())?;
    w.write_all(&len.to_be_bytes()).await.map_err(|e| e.to_string())?;
    w.write_all(data).await.map_err(|e| e.to_string())?;
    w.flush().await.map_err(|e| e.to_string())
}

async fn read_framed_bytes<R: AsyncReadExt + Unpin>(r: &mut R, max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut len_buf = [0u8; 4];
    tokio::time::timeout(Duration::from_secs(30), r.read_exact(&mut len_buf))
        .await
        .map_err(|_| "同步读取超时".to_string())?
        .map_err(|e| format!("同步读取失败：{e}"))?;
    let len = u32::from_be_bytes(len_buf) as usize;
    if len == 0 || len > max_bytes {
        return Err("同步数据包长度异常".into());
    }
    let mut buf = vec![0u8; len];
    tokio::time::timeout(Duration::from_secs(60), r.read_exact(&mut buf))
        .await
        .map_err(|_| "同步接收超时".to_string())?
        .map_err(|e| format!("同步接收失败：{e}"))?;
    Ok(buf)
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex_encode(&Sha256::digest(bytes))
}

async fn file_sha256(path: &Path) -> Result<(u64, String), String> {
    let mut f = File::open(path).await.map_err(|e| format!("无法打开文件：{e}"))?;
    let meta = f.metadata().await.map_err(|e| format!("无法读取文件信息：{e}"))?;
    if !meta.is_file() {
        return Err("暂不支持直接发送文件夹".into());
    }
    let mut hasher = Sha256::new();
    let mut buf = vec![0u8; CHUNK_SIZE];
    loop {
        let n = f.read(&mut buf).await.map_err(|e| format!("读取文件失败：{e}"))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok((meta.len(), hex_encode(&hasher.finalize())))
}

fn parse_probe_addr(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请输入 IP 地址".into());
    }
    if trimmed.contains(':') {
        Ok(trimmed.to_string())
    } else {
        Ok(format!("{trimmed}:{PREFERRED_TCP_PORT}"))
    }
}

// ---------- Tauri 命令 ----------

#[tauri::command]
pub fn lan_state(lan: State<'_, LanState>) -> LanStateView {
    build_state_view(&lan.0.lock().unwrap())
}

#[tauri::command]
pub fn lan_update_config(
    app: AppHandle,
    paths: State<'_, Paths>,
    lan: State<'_, LanState>,
    enabled: bool,
    device_name: String,
    auto_accept_trusted: bool,
    save_dir: Option<String>,
    auto_sync_trusted: Option<bool>,
    sync_ledger: Option<bool>,
    sync_subs: Option<bool>,
    sync_config: Option<bool>,
    sync_clipboard: Option<bool>,
) -> LanStateView {
    let view = {
        let mut inner = lan.0.lock().unwrap();
        let name = device_name.trim();
        let prev = inner.config.clone();
        inner.config = LanConfig {
            enabled,
            device_name: if name.is_empty() { default_device_name() } else { name.to_string() },
            auto_accept_trusted,
            save_dir: save_dir.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()),
            auto_sync_trusted: auto_sync_trusted.unwrap_or(prev.auto_sync_trusted),
            sync_ledger: sync_ledger.unwrap_or(prev.sync_ledger),
            sync_subs: sync_subs.unwrap_or(prev.sync_subs),
            sync_config: sync_config.unwrap_or(prev.sync_config),
            sync_clipboard: sync_clipboard.unwrap_or(prev.sync_clipboard),
        };
        save_config(&paths, &inner.config);
        build_state_view(&inner)
    };
    emit_peers(&app);
    view
}

async fn sync_with_peer<R: Runtime>(app: &AppHandle<R>, lan: &LanState, peer_id: &str) -> Result<SyncSummary, String> {
    let (ip, port, peer_name, peer_pk, trusted) = peer_endpoint(lan, peer_id)?;
    if !trusted {
        return Err("请先与该设备配对信任后再同步数据".into());
    }
    let (id, self_name, self_port, scopes) = {
        let inner = lan.0.lock().unwrap();
        (
            inner.identity.clone().ok_or("本机身份未就绪")?,
            inner.config.device_name.clone(),
            inner.port,
            inner.config.sync_scopes(),
        )
    };

    let (my_eph_sec, my_eph_pub) = lan_sync::new_ephemeral_keypair();
    let my_eph_hex = hex_encode(&my_eph_pub);
    let key = id.signing_key()?;
    let sig = sign_message(&key, &format!("sync:{}:{my_eph_hex}", id.device_id));

    let stream = tokio::time::timeout(Duration::from_secs(5), TcpStream::connect(format!("{ip}:{port}")))
        .await
        .map_err(|_| "连接超时，请确认对方已打开 Any".to_string())?
        .map_err(|e| format!("无法连接对方：{e}"))?;
    let _ = stream.set_nodelay(true);
    let mut reader = BufReader::with_capacity(CHUNK_SIZE, stream);

    let hdr = WireHeader {
        op: "sync_exchange".into(),
        device_id: id.device_id.clone(),
        name: self_name,
        os: current_os().into(),
        port: self_port,
        pubkey: id.pubkey_hex.clone(),
        sig,
        eph_pub: my_eph_hex.clone(),
        ..empty_header()
    };
    write_json_line(reader.get_mut(), &hdr).await?;
    let reply: WireReply = read_json_line(&mut reader).await?;
    if !reply.ok || !reply.accepted {
        return Err(if reply.message.is_empty() { "对方拒绝了同步".into() } else { reply.message });
    }
    let expected_sig_msg = format!("sync-reply:{}:{}:{my_eph_hex}", reply.device_id, reply.eph_pub);
    if reply.pubkey != peer_pk || !verify_signature(&peer_pk, &expected_sig_msg, &reply.sig) {
        return Err("对方同步身份验证失败".into());
    }
    let peer_eph_arr: [u8; 32] = hex_decode(&reply.eph_pub)?
        .try_into()
        .map_err(|_| "对方会话公钥无效".to_string())?;
    let session_key = lan_sync::derive_session_key(&my_eph_sec, peer_eph_arr, &id.pubkey_hex, &peer_pk);

    // 1. 导出本机加密包发送给对方
    let paths = app.state::<Paths>().inner().clone();
    let db = app.state::<Db>();
    let local_bundle = {
        let conn = db.0.lock().unwrap();
        lan_sync::export_bundle(&conn, &paths, &scopes)?
    };
    let local_ct = lan_sync::encrypt_bundle(&session_key, &local_bundle)?;
    write_framed_bytes(reader.get_mut(), &local_ct).await?;

    // 2. 接收对方加密包并合并到本机
    let remote_ct = read_framed_bytes(&mut reader, 64 * 1024 * 1024).await?;
    let remote_bundle = lan_sync::decrypt_bundle(&session_key, &remote_ct)?;
    let summary = {
        let mut conn = db.0.lock().unwrap();
        lan_sync::merge_bundle(&mut conn, &paths, &remote_bundle, &scopes, peer_id, &peer_name)?
    };

    {
        let mut inner = lan.0.lock().unwrap();
        inner.last_sync = Some(summary.clone());
    }
    let _ = app.emit("lan-sync-completed", &summary);
    emit_peers(app);
    Ok(summary)
}

/// 本地数据（账号、订阅、配置）发生修改时调用：1.5 秒防抖后自动向所有在线受信任设备做端到端双向同步。
pub fn notify_local_data_changed<R: Runtime>(app: &AppHandle<R>, scope: &'static str) {
    let Some(lan_state) = app.try_state::<LanState>() else { return };
    let lan = lan_state.inner().clone();
    let seq = {
        let mut inner = lan.0.lock().unwrap();
        if !inner.config.enabled || !inner.config.auto_sync_trusted {
            return;
        }
        let scope_on = match scope {
            "ledger" => inner.config.sync_ledger,
            "subs" => inner.config.sync_subs,
            "config" => inner.config.sync_config,
            _ => true,
        };
        if !scope_on || inner.trusted.is_empty() {
            return;
        }
        inner.data_change_seq = inner.data_change_seq.wrapping_add(1);
        inner.data_change_seq
    };
    let app_c = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(1500)).await;
        let online_ids: Vec<String> = {
            let inner = lan.0.lock().unwrap();
            if inner.data_change_seq != seq || !inner.config.enabled || !inner.config.auto_sync_trusted {
                return;
            }
            let now = now_ms();
            inner
                .trusted
                .values()
                .filter(|t| now - t.last_seen_ts <= PEER_STALE_MS)
                .map(|t| t.device_id.clone())
                .collect()
        };
        for pid in online_ids {
            let _ = sync_with_peer(&app_c, &lan, &pid).await;
        }
    });
}

#[tauri::command]
pub async fn lan_sync_now(app: AppHandle, lan: State<'_, LanState>, peer_id: String) -> Result<SyncSummary, String> {
    sync_with_peer(&app, &lan, &peer_id).await
}

async fn probe_endpoint_hello<R: Runtime>(
    app: &AppHandle<R>,
    lan: &LanState,
    target: &str,
    timeout: Duration,
) -> Result<String, String> {
    let (id, name, port) = {
        let inner = lan.0.lock().unwrap();
        (inner.identity.clone().ok_or("本机身份未就绪")?, inner.config.device_name.clone(), inner.port)
    };
    let challenge = random_hex(12);
    let stream = tokio::time::timeout(timeout, TcpStream::connect(target))
        .await
        .map_err(|_| "连接超时，请检查 IP、端口或防火墙".to_string())?
        .map_err(|e| format!("无法连接：{e}"))?;
    let peer_ip = stream
        .peer_addr()
        .map(|a| a.ip().to_string())
        .unwrap_or_else(|_| target.split(':').next().unwrap_or("").to_string());
    let mut reader = BufReader::new(stream);
    let hdr = WireHeader {
        op: "hello".into(),
        device_id: id.device_id,
        name,
        os: current_os().into(),
        port,
        pubkey: id.pubkey_hex,
        challenge: challenge.clone(),
        ..empty_header()
    };
    write_json_line(reader.get_mut(), &hdr).await?;
    let reply: WireReply = tokio::time::timeout(timeout, read_json_line(&mut reader))
        .await
        .map_err(|_| "握手超时".to_string())??;
    if !reply.ok {
        return Err(if reply.message.is_empty() { "握手失败".into() } else { reply.message });
    }
    let expected = format!("hello:{}:{challenge}", reply.device_id);
    if !verify_signature(&reply.pubkey, &expected, &reply.sig) {
        return Err("对方设备签名无效".into());
    }
    let peer_id = reply.device_id.clone();
    record_peer_seen(app, lan, reply.device_id, reply.name, reply.os, reply.pubkey, peer_ip, reply.port);
    Ok(peer_id)
}

/// 仅向已记住的受信任设备历史 IP 发起定向握手，不扫描局域网其他主机（低开销且避免安全软件误报）。
async fn probe_trusted_devices<R: Runtime>(app: &AppHandle<R>, lan: &LanState, only_peer_id: Option<&str>) -> usize {
    let targets: Vec<(String, Vec<String>, u16)> = {
        let inner = lan.0.lock().unwrap();
        if !inner.config.enabled {
            return 0;
        }
        let now = now_ms();
        inner
            .trusted
            .values()
            .filter(|t| only_peer_id.map(|id| id == t.device_id).unwrap_or(true))
            .filter(|t| only_peer_id.is_some() || now - t.last_seen_ts > PEER_STALE_MS / 2)
            .map(|t| {
                let mut ips = t.known_ips.clone();
                push_known_ip(&mut ips, &t.last_ip);
                let port = if t.last_port == 0 { PREFERRED_TCP_PORT } else { t.last_port };
                (t.device_id.clone(), ips, port)
            })
            .collect()
    };

    if targets.is_empty() {
        return 0;
    }

    let mut handles = Vec::new();
    for (_peer_id, ips, port) in &targets {
        for ip in ips {
            let target = format!("{ip}:{port}");
            let app_c = app.clone();
            let lan_c = lan.clone();
            handles.push(tauri::async_runtime::spawn(async move {
                probe_endpoint_hello(&app_c, &lan_c, &target, Duration::from_millis(1200)).await.ok()
            }));
        }
    }
    for h in handles {
        let _ = h.await;
    }

    let now = now_ms();
    let inner = lan.0.lock().unwrap();
    targets
        .iter()
        .filter(|(pid, _, _)| {
            inner
                .trusted
                .get(pid)
                .map(|t| now - t.last_seen_ts <= PEER_STALE_MS)
                .unwrap_or(false)
        })
        .count()
}

/// 后台轻量化自动重连：仅当存在离线已记住设备时，每 15 秒定向探测其历史 IP；全员在线时零额外探测。
async fn run_auto_reconnect<R: Runtime>(app: AppHandle<R>, lan: LanState) {
    tokio::time::sleep(Duration::from_millis(1500)).await;
    loop {
        let now = now_ms();
        let has_offline_trusted = {
            let inner = lan.0.lock().unwrap();
            inner.config.enabled
                && inner.trusted.values().any(|t| now - t.last_seen_ts > PEER_STALE_MS / 2)
        };
        if has_offline_trusted {
            let _ = probe_trusted_devices(&app, &lan, None).await;
        }
        tokio::time::sleep(Duration::from_secs(15)).await;
    }
}

#[tauri::command]
pub async fn lan_reconnect_all(app: AppHandle, lan: State<'_, LanState>) -> Result<usize, String> {
    let count = probe_trusted_devices(&app, &lan, None).await;
    emit_peers(&app);
    Ok(count)
}

#[tauri::command]
pub async fn lan_reconnect_peer(app: AppHandle, lan: State<'_, LanState>, device_id: String) -> Result<bool, String> {
    let count = probe_trusted_devices(&app, &lan, Some(&device_id)).await;
    emit_peers(&app);
    Ok(count > 0)
}

#[tauri::command]
pub async fn lan_probe_addr(app: AppHandle, lan: State<'_, LanState>, addr: String) -> Result<PeerView, String> {
    let target = parse_probe_addr(&addr)?;
    let peer_id = probe_endpoint_hello(&app, &lan, &target, Duration::from_secs(4)).await?;
    let view = build_state_view(&lan.0.lock().unwrap());
    view.peers.into_iter().find(|p| p.device_id == peer_id).ok_or_else(|| "未能登记该设备".into())
}

#[tauri::command]
pub async fn lan_pair_request(app: AppHandle, paths: State<'_, Paths>, lan: State<'_, LanState>, peer_id: String) -> Result<String, String> {
    let (ip, port, _peer_name, _peer_pk, _trusted) = peer_endpoint(&lan, &peer_id)?;
    let (id, self_name, self_port) = {
        let inner = lan.0.lock().unwrap();
        (inner.identity.clone().ok_or("本机身份未就绪")?, inner.config.device_name.clone(), inner.port)
    };
    let challenge = random_hex(12);
    let key = id.signing_key()?;
    let sig = sign_message(&key, &format!("pair:{}:{challenge}", id.device_id));
    let stream = tokio::time::timeout(Duration::from_secs(5), TcpStream::connect(format!("{ip}:{port}")))
        .await
        .map_err(|_| "连接超时".to_string())?
        .map_err(|e| format!("无法连接对方设备：{e}"))?;
    let mut reader = BufReader::new(stream);
    let hdr = WireHeader {
        op: "pair_request".into(),
        device_id: id.device_id.clone(),
        name: self_name,
        os: current_os().into(),
        port: self_port,
        pubkey: id.pubkey_hex.clone(),
        challenge: challenge.clone(),
        sig,
        ..empty_header()
    };
    write_json_line(reader.get_mut(), &hdr).await?;
    let reply: WireReply = tokio::time::timeout(PAIR_TIMEOUT + Duration::from_secs(5), read_json_line(&mut reader))
        .await
        .map_err(|_| "等待对方确认超时".to_string())??;
    if !reply.ok {
        return Err(reply.message);
    }
    if !reply.accepted {
        return Err(if reply.message.is_empty() { "对方拒绝了配对".into() } else { reply.message });
    }
    let expected = format!("pair-reply:{}:{challenge}:true", reply.device_id);
    if !verify_signature(&reply.pubkey, &expected, &reply.sig) {
        return Err("配对回执签名无效".into());
    }
    let code = pairing_code(&id.pubkey_hex, &reply.pubkey, &challenge);
    {
        let mut inner = lan.0.lock().unwrap();
        let now = now_ms();
        let mut known_ips = inner
            .trusted
            .get(&reply.device_id)
            .map(|t| t.known_ips.clone())
            .unwrap_or_default();
        push_known_ip(&mut known_ips, &ip);
        inner.trusted.insert(
            reply.device_id.clone(),
            TrustedPeer {
                device_id: reply.device_id,
                name: reply.name,
                os: reply.os,
                fingerprint: pubkey_fingerprint(&reply.pubkey),
                pubkey_hex: reply.pubkey,
                last_ip: ip,
                last_port: reply.port,
                known_ips,
                last_seen_ts: now,
                paired_ts: now,
            },
        );
        save_trusted(&paths, &inner.trusted);
    }
    emit_peers(&app);
    Ok(code)
}

#[tauri::command]
pub fn lan_pair_respond(lan: State<'_, LanState>, request_id: String, accept: bool) -> Result<(), String> {
    let tx = lan.0.lock().unwrap().pending_pairs.remove(&request_id).map(|(_, tx)| tx).ok_or("配对请求已过期")?;
    let _ = tx.send(accept);
    Ok(())
}

#[tauri::command]
pub fn lan_unpair(app: AppHandle, paths: State<'_, Paths>, lan: State<'_, LanState>, device_id: String) {
    {
        let mut inner = lan.0.lock().unwrap();
        inner.trusted.remove(&device_id);
        save_trusted(&paths, &inner.trusted);
    }
    emit_peers(&app);
}

#[tauri::command]
pub async fn lan_send_text(app: AppHandle, lan: State<'_, LanState>, peer_id: String, text: String) -> Result<TransferView, String> {
    if text.trim().is_empty() {
        return Err("不能发送空文本".into());
    }
    if peer_id == super::lan_web::MOBILE_PEER_ID {
        let peer_name = {
            let inner = lan.0.lock().unwrap();
            if !inner.mobile.active {
                return Err("请先开启手机扫码快传".into());
            }
            inner.mobile.client_label.clone().unwrap_or_else(|| "手机浏览器".into())
        };
        let tid = random_hex(8);
        let preview: String = text.chars().take(48).collect();
        let size = text.len() as u64;
        let item = TransferView {
            id: tid,
            direction: "send".into(),
            kind: "text".into(),
            peer_id,
            peer_name,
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
        upsert_transfer(&app, &lan, item.clone(), true);
        return Ok(item);
    }
    let (eps, peer_name, _pk, _trusted) = peer_candidate_endpoints(&lan, &peer_id)?;
    let (id, self_name, self_port) = {
        let inner = lan.0.lock().unwrap();
        (inner.identity.clone().ok_or("本机身份未就绪")?, inner.config.device_name.clone(), inner.port)
    };
    let tid = random_hex(8);
    let key = id.signing_key()?;
    let sig = sign_message(&key, &format!("text:{}:{tid}:{}", id.device_id, sha256_hex(text.as_bytes())));
    let preview: String = text.chars().take(48).collect();
    let ts_now = now_ms();
    let mut item = TransferView {
        id: tid.clone(),
        direction: "send".into(),
        kind: "text".into(),
        peer_id: peer_id.clone(),
        peer_name: peer_name.clone(),
        name: preview.clone(),
        text: Some(text.clone()),
        path: None,
        preview_path: None,
        is_image: false,
        size: text.len() as u64,
        transferred: 0,
        speed_bps: None,
        status: "transferring".into(),
        error: None,
        ts: ts_now,
    };
    let make_queued = || QueuedTransfer {
        id: tid.clone(),
        peer_id: peer_id.clone(),
        peer_name: peer_name.clone(),
        kind: "text".into(),
        name: preview.clone(),
        text: Some(text.clone()),
        file_path: None,
        is_temp_copy: false,
        preview_path: None,
        is_image: false,
        size: item.size,
        ts: ts_now,
    };

    // 若该设备已有排队中的消息/文件，新发送严格追加到队尾保持 FIFO 顺序，再立即尝试后台顺序刷新
    if has_queued_for_peer(&lan, &peer_id) || eps.is_empty() {
        let view = enqueue_outbox(&app, &lan, make_queued());
        spawn_flush_for_peer(&app, &lan, &peer_id);
        return Ok(view);
    }

    upsert_transfer(&app, &lan, item.clone(), true);

    let stream = match connect_peer_stream(&eps).await {
        Ok((s, _, _)) => s,
        Err(_) => {
            // 直连不通（对方未打开软件或入站被防火墙拦截）：转入持久化待发队列，等待上线按序送达
            return Ok(enqueue_outbox(&app, &lan, make_queued()));
        }
    };
    let mut reader = BufReader::new(stream);
    let hdr = WireHeader {
        op: "text".into(),
        device_id: id.device_id,
        target_device_id: peer_id.clone(),
        name: self_name,
        os: current_os().into(),
        port: self_port,
        pubkey: id.pubkey_hex,
        transfer_id: tid.clone(),
        text: text.clone(),
        sig,
        ..empty_header()
    };
    if write_json_line(reader.get_mut(), &hdr).await.is_err() {
        return Ok(enqueue_outbox(&app, &lan, make_queued()));
    }
    let reply: WireReply = match tokio::time::timeout(OFFER_TIMEOUT + Duration::from_secs(5), read_json_line(&mut reader)).await {
        Ok(Ok(r)) => r,
        _ => {
            return Ok(enqueue_outbox(&app, &lan, make_queued()));
        }
    };
    if is_mismatch_or_self_reply(&reply, &peer_id) {
        return Ok(enqueue_outbox(&app, &lan, make_queued()));
    }
    if reply.ok && reply.accepted {
        item.status = "done".into();
        item.transferred = item.size;
    } else {
        item.status = "rejected".into();
        item.error = Some(if reply.message.is_empty() { "对方拒绝接收".into() } else { reply.message });
    }
    upsert_transfer(&app, &lan, item.clone(), true);
    Ok(item)
}

#[tauri::command]
pub async fn lan_send_files(app: AppHandle, lan: State<'_, LanState>, peer_id: String, paths: Vec<String>) -> Result<Vec<TransferView>, String> {
    if paths.is_empty() {
        return Err("请选择要发送的文件".into());
    }
    let mut results = Vec::with_capacity(paths.len());
    for raw in paths {
        let p = PathBuf::from(&raw);
        let item = send_one_file(&app, &lan, &peer_id, &p).await?;
        results.push(item);
    }
    Ok(results)
}

#[tauri::command]
pub async fn lan_send_bytes(
    app: AppHandle,
    lan: State<'_, LanState>,
    peer_id: String,
    file_name: String,
    data_b64: String,
) -> Result<TransferView, String> {
    let bytes = B64.decode(data_b64.trim()).map_err(|_| "粘贴内容解码失败".to_string())?;
    if bytes.is_empty() {
        return Err("粘贴内容为空".into());
    }
    send_one_bytes(&app, &lan, &peer_id, &file_name, bytes).await
}

async fn send_one_bytes<R: Runtime>(
    app: &AppHandle<R>,
    lan: &LanState,
    peer_id: &str,
    raw_name: &str,
    bytes: Vec<u8>,
) -> Result<TransferView, String> {
    if peer_id == super::lan_web::MOBILE_PEER_ID {
        let peer_name = {
            let inner = lan.0.lock().unwrap();
            if !inner.mobile.active {
                return Err("请先开启手机扫码快传".into());
            }
            inner.mobile.client_label.clone().unwrap_or_else(|| "手机浏览器".into())
        };
        let file_name = sanitize_filename(raw_name);
        let size = bytes.len() as u64;
        let tid = random_hex(8);
        let paths = app.state::<Paths>();
        let out_dir = paths.cache.join("lan_mobile_out");
        std::fs::create_dir_all(&out_dir).map_err(|e| format!("无法准备缓存目录：{e}"))?;
        let saved_path = out_dir.join(format!("{tid}_{file_name}"));
        std::fs::write(&saved_path, &bytes).map_err(|e| format!("写入发送缓存失败：{e}"))?;
        super::lan_web::prune_outbound_cache(&out_dir);
        let is_img = is_image_name(&file_name);
        let preview_path = if is_img {
            save_preview_from_bytes(&paths, &tid, &file_name, &bytes)
        } else {
            None
        };
        let item = TransferView {
            id: tid,
            direction: "send".into(),
            kind: "file".into(),
            peer_id: peer_id.to_string(),
            peer_name,
            name: file_name,
            text: None,
            path: Some(saved_path.to_string_lossy().into_owned()),
            preview_path,
            is_image: is_img,
            size,
            transferred: size,
            speed_bps: None,
            status: "done".into(),
            error: None,
            ts: now_ms(),
        };
        upsert_transfer(app, lan, item.clone(), true);
        return Ok(item);
    }
    let (eps, peer_name, _pk, _trusted) = peer_candidate_endpoints(lan, peer_id)?;
    let (id, self_name, self_port) = {
        let inner = lan.0.lock().unwrap();
        (inner.identity.clone().ok_or("本机身份未就绪")?, inner.config.device_name.clone(), inner.port)
    };
    let file_name = sanitize_filename(raw_name);
    let size = bytes.len() as u64;
    let sha256 = sha256_hex(&bytes);
    let tid = random_hex(8);
    let is_img = is_image_name(&file_name);
    let preview_path = if is_img {
        let paths = app.state::<Paths>();
        save_preview_from_bytes(&paths, &tid, &file_name, &bytes)
    } else {
        None
    };
    let key = id.signing_key()?;
    let sig = sign_message(&key, &format!("file:{}:{tid}:{file_name}:{size}:{sha256}", id.device_id));
    let ts_now = now_ms();
    let mut item = TransferView {
        id: tid.clone(),
        direction: "send".into(),
        kind: "file".into(),
        peer_id: peer_id.to_string(),
        peer_name: peer_name.clone(),
        name: file_name.clone(),
        text: None,
        path: None,
        preview_path: preview_path.clone(),
        is_image: is_img,
        size,
        transferred: 0,
        speed_bps: None,
        status: "pending".into(),
        error: None,
        ts: ts_now,
    };
    let enqueue_bytes = |bytes_ref: &[u8]| -> Result<TransferView, String> {
        let paths = app.state::<Paths>();
        let dir = outbox_dir(&paths);
        let _ = std::fs::create_dir_all(&dir);
        let saved = dir.join(format!("{tid}_{file_name}"));
        std::fs::write(&saved, bytes_ref).map_err(|e| format!("暂存待发图片失败：{e}"))?;
        Ok(enqueue_outbox(
            app,
            lan,
            QueuedTransfer {
                id: tid.clone(),
                peer_id: peer_id.to_string(),
                peer_name: peer_name.clone(),
                kind: "file".into(),
                name: file_name.clone(),
                text: None,
                file_path: Some(saved.to_string_lossy().into_owned()),
                is_temp_copy: true,
                preview_path: preview_path.clone(),
                is_image: is_img,
                size,
                ts: ts_now,
            },
        ))
    };

    if has_queued_for_peer(lan, peer_id) || eps.is_empty() {
        let view = enqueue_bytes(&bytes)?;
        spawn_flush_for_peer(app, lan, peer_id);
        return Ok(view);
    }

    upsert_transfer(app, lan, item.clone(), true);

    let stream = match connect_peer_stream(&eps).await {
        Ok((s, _, _)) => s,
        Err(_) => return enqueue_bytes(&bytes),
    };
    let _ = stream.set_nodelay(true);
    let mut reader = BufReader::with_capacity(CHUNK_SIZE, stream);
    let hdr = WireHeader {
        op: "file_offer".into(),
        device_id: id.device_id,
        target_device_id: peer_id.to_string(),
        name: self_name,
        os: current_os().into(),
        port: self_port,
        pubkey: id.pubkey_hex,
        transfer_id: tid.clone(),
        file_name: file_name.clone(),
        size,
        sha256,
        sig,
        ..empty_header()
    };
    if write_json_line(reader.get_mut(), &hdr).await.is_err() {
        return enqueue_bytes(&bytes);
    }
    let reply: WireReply = match tokio::time::timeout(OFFER_TIMEOUT + Duration::from_secs(5), read_json_line(&mut reader)).await {
        Ok(Ok(r)) => r,
        _ => return enqueue_bytes(&bytes),
    };
    if is_mismatch_or_self_reply(&reply, peer_id) {
        return enqueue_bytes(&bytes);
    }
    if !reply.ok || !reply.accepted {
        item.status = "rejected".into();
        item.error = Some(if reply.message.is_empty() { "对方拒绝接收".into() } else { reply.message });
        upsert_transfer(app, lan, item.clone(), true);
        return Ok(item);
    }

    item.status = "transferring".into();
    upsert_transfer(app, lan, item.clone(), true);
    let started = std::time::Instant::now();
    let mut sent = 0u64;
    for chunk in bytes.chunks(CHUNK_SIZE) {
        if let Err(e) = reader.get_mut().write_all(chunk).await {
            item.status = "failed".into();
            item.error = Some(format!("发送失败：{e}"));
            upsert_transfer(app, lan, item.clone(), true);
            return Err(item.error.unwrap());
        }
        sent += chunk.len() as u64;
        let elapsed = started.elapsed().as_secs_f64();
        item.transferred = sent;
        if elapsed > 0.01 {
            item.speed_bps = Some((sent as f64 / elapsed) as u64);
        }
        upsert_transfer(app, lan, item.clone(), false);
    }
    if let Err(e) = reader.get_mut().flush().await {
        item.status = "failed".into();
        item.error = Some(format!("刷新缓冲失败：{e}"));
        upsert_transfer(app, lan, item.clone(), true);
        return Err(item.error.unwrap());
    }

    let ack: WireReply = match tokio::time::timeout(Duration::from_secs(30), read_json_line(&mut reader)).await {
        Ok(Ok(r)) => r,
        _ => {
            item.status = "failed".into();
            item.error = Some("未收到对方完成确认".into());
            upsert_transfer(app, lan, item.clone(), true);
            return Err(item.error.unwrap());
        }
    };
    let total_secs = started.elapsed().as_secs_f64();
    if ack.ok {
        item.status = "done".into();
        item.transferred = size;
        if total_secs > 0.001 && size > 0 {
            item.speed_bps = Some((size as f64 / total_secs) as u64);
        }
    } else {
        item.status = "failed".into();
        item.error = Some(if ack.message.is_empty() { "对方保存失败".into() } else { ack.message });
    }
    upsert_transfer(app, lan, item.clone(), true);
    Ok(item)
}

async fn send_one_file<R: Runtime>(app: &AppHandle<R>, lan: &LanState, peer_id: &str, path: &Path) -> Result<TransferView, String> {
    if peer_id == super::lan_web::MOBILE_PEER_ID {
        let peer_name = {
            let inner = lan.0.lock().unwrap();
            if !inner.mobile.active {
                return Err("请先开启手机扫码快传".into());
            }
            inner.mobile.client_label.clone().unwrap_or_else(|| "手机浏览器".into())
        };
        let meta = tokio::fs::metadata(path).await.map_err(|e| format!("无法读取文件：{e}"))?;
        if !meta.is_file() {
            return Err("只能发送单个文件".into());
        }
        let file_name = path.file_name().and_then(|s| s.to_str()).unwrap_or("file").to_string();
        let size = meta.len();
        let tid = random_hex(8);
        let is_img = is_image_name(&file_name);
        let preview_path = if is_img {
            let paths = app.state::<Paths>();
            save_preview_from_file(&paths, &tid, &file_name, path)
        } else {
            None
        };
        let item = TransferView {
            id: tid,
            direction: "send".into(),
            kind: "file".into(),
            peer_id: peer_id.to_string(),
            peer_name,
            name: file_name,
            text: None,
            path: Some(path.to_string_lossy().into_owned()),
            preview_path,
            is_image: is_img,
            size,
            transferred: size,
            speed_bps: None,
            status: "done".into(),
            error: None,
            ts: now_ms(),
        };
        upsert_transfer(app, lan, item.clone(), true);
        return Ok(item);
    }
    let (eps, peer_name, _pk, _trusted) = peer_candidate_endpoints(lan, peer_id)?;
    let (id, self_name, self_port) = {
        let inner = lan.0.lock().unwrap();
        (inner.identity.clone().ok_or("本机身份未就绪")?, inner.config.device_name.clone(), inner.port)
    };
    let file_name = path.file_name().and_then(|s| s.to_str()).unwrap_or("file").to_string();
    let (size, sha256) = file_sha256(path).await?;
    let tid = random_hex(8);
    let is_img = is_image_name(&file_name);
    let preview_path = if is_img {
        let paths = app.state::<Paths>();
        save_preview_from_file(&paths, &tid, &file_name, path)
    } else {
        None
    };
    let key = id.signing_key()?;
    let sig = sign_message(&key, &format!("file:{}:{tid}:{file_name}:{size}:{sha256}", id.device_id));
    let ts_now = now_ms();
    let mut item = TransferView {
        id: tid.clone(),
        direction: "send".into(),
        kind: "file".into(),
        peer_id: peer_id.to_string(),
        peer_name: peer_name.clone(),
        name: file_name.clone(),
        text: None,
        path: Some(path.to_string_lossy().into_owned()),
        preview_path: preview_path.clone(),
        is_image: is_img,
        size,
        transferred: 0,
        speed_bps: None,
        status: "pending".into(),
        error: None,
        ts: ts_now,
    };
    let make_queued = || QueuedTransfer {
        id: tid.clone(),
        peer_id: peer_id.to_string(),
        peer_name: peer_name.clone(),
        kind: "file".into(),
        name: file_name.clone(),
        text: None,
        file_path: Some(path.to_string_lossy().into_owned()),
        is_temp_copy: false,
        preview_path: preview_path.clone(),
        is_image: is_img,
        size,
        ts: ts_now,
    };

    if has_queued_for_peer(lan, peer_id) || eps.is_empty() {
        let view = enqueue_outbox(app, lan, make_queued());
        spawn_flush_for_peer(app, lan, peer_id);
        return Ok(view);
    }

    upsert_transfer(app, lan, item.clone(), true);

    let stream = match connect_peer_stream(&eps).await {
        Ok((s, _, _)) => s,
        Err(_) => return Ok(enqueue_outbox(app, lan, make_queued())),
    };
    let _ = stream.set_nodelay(true);
    let mut reader = BufReader::with_capacity(CHUNK_SIZE, stream);
    let hdr = WireHeader {
        op: "file_offer".into(),
        device_id: id.device_id,
        target_device_id: peer_id.to_string(),
        name: self_name,
        os: current_os().into(),
        port: self_port,
        pubkey: id.pubkey_hex,
        transfer_id: tid.clone(),
        file_name: file_name.clone(),
        size,
        sha256,
        sig,
        ..empty_header()
    };
    if write_json_line(reader.get_mut(), &hdr).await.is_err() {
        return Ok(enqueue_outbox(app, lan, make_queued()));
    }
    let reply: WireReply = match tokio::time::timeout(OFFER_TIMEOUT + Duration::from_secs(5), read_json_line(&mut reader)).await {
        Ok(Ok(r)) => r,
        _ => return Ok(enqueue_outbox(app, lan, make_queued())),
    };
    if is_mismatch_or_self_reply(&reply, peer_id) {
        return Ok(enqueue_outbox(app, lan, make_queued()));
    }
    if !reply.ok || !reply.accepted {
        item.status = "rejected".into();
        item.error = Some(if reply.message.is_empty() { "对方拒绝接收".into() } else { reply.message });
        upsert_transfer(app, lan, item.clone(), true);
        return Ok(item);
    }

    item.status = "transferring".into();
    upsert_transfer(app, lan, item.clone(), true);

    let mut file = File::open(path).await.map_err(|e| format!("无法打开文件：{e}"))?;
    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut sent = 0u64;
    let started = std::time::Instant::now();
    let send_res: Result<(), String> = async {
        loop {
            let n = file.read(&mut buf).await.map_err(|e| format!("读取失败：{e}"))?;
            if n == 0 {
                break;
            }
            reader.get_mut().write_all(&buf[..n]).await.map_err(|e| format!("发送失败：{e}"))?;
            sent += n as u64;
            let elapsed = started.elapsed().as_secs_f64();
            item.transferred = sent;
            if elapsed > 0.01 {
                item.speed_bps = Some((sent as f64 / elapsed) as u64);
            }
            upsert_transfer(app, lan, item.clone(), false);
        }
        reader.get_mut().flush().await.map_err(|e| format!("刷新发送缓冲失败：{e}"))?;
        Ok(())
    }
    .await;

    if let Err(e) = send_res {
        item.status = "failed".into();
        item.error = Some(e.clone());
        upsert_transfer(app, lan, item, true);
        return Err(e);
    }

    let ack: WireReply = match tokio::time::timeout(Duration::from_secs(30), read_json_line(&mut reader)).await {
        Ok(Ok(r)) => r,
        _ => {
            item.status = "failed".into();
            item.error = Some("未收到对方完成确认".into());
            upsert_transfer(app, lan, item.clone(), true);
            return Err(item.error.unwrap());
        }
    };
    let total_secs = started.elapsed().as_secs_f64();
    if ack.ok {
        item.status = "done".into();
        item.transferred = size;
        if total_secs > 0.001 && size > 0 {
            item.speed_bps = Some((size as f64 / total_secs) as u64);
        }
    } else {
        item.status = "failed".into();
        item.error = Some(if ack.message.is_empty() { "对方保存失败".into() } else { ack.message });
    }
    upsert_transfer(app, lan, item.clone(), true);
    Ok(item)
}

#[tauri::command]
pub async fn lan_send_clipboard(app: AppHandle, paths: State<'_, Paths>, lan: State<'_, LanState>, peer_id: String) -> Result<Vec<TransferView>, String> {
    // 1. 优先检查系统剪贴板里的文件列表（Windows 资源管理器复制的文件）
    #[cfg(target_os = "windows")]
    {
        let files = super::media_compat::read_clipboard_files_win();
        if !files.is_empty() {
            let mut out = Vec::with_capacity(files.len());
            for p in files {
                out.push(send_one_file(&app, &lan, &peer_id, &p).await?);
            }
            return Ok(out);
        }
    }

    // 2. 检查系统剪贴板里的图片（截图 / 网页图片 / macOS 访达复制的图片文件）
    let tmp_dir = paths.tmp.join("lan_clip");
    if let Ok(img_path) = super::media_compat::paste_image(&app, tmp_dir.clone()) {
        let is_tmp = img_path.starts_with(&tmp_dir);
        let res = if is_tmp {
            let bytes = std::fs::read(&img_path).map_err(|e| format!("读取剪贴板图片失败：{e}"))?;
            let _ = std::fs::remove_file(&img_path);
            let name = format!("截图-{}.png", storage::local_time("%H%M%S"));
            send_one_bytes(&app, &lan, &peer_id, &name, bytes).await
        } else {
            send_one_file(&app, &lan, &peer_id, &img_path).await
        }?;
        return Ok(vec![res]);
    }

    // 3. 回退到纯文本
    let text = arboard::Clipboard::new()
        .ok()
        .and_then(|mut cb| cb.get_text().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "剪贴板里没有图片、文件或文字".to_string())?;
    let item = lan_send_text(app, lan, peer_id, text).await?;
    Ok(vec![item])
}

#[tauri::command]
pub fn lan_respond_transfer(lan: State<'_, LanState>, transfer_id: String, accept: bool) -> Result<(), String> {
    let tx = lan
        .0
        .lock()
        .unwrap()
        .pending_transfers
        .remove(&transfer_id)
        .ok_or("该传输请求已过期或已处理")?;
    let _ = tx.send(accept);
    Ok(())
}

#[tauri::command]
pub async fn lan_copy_transfer_file(app: AppHandle, lan: State<'_, LanState>, transfer_id: String) -> Result<(), String> {
    let (path, is_image) = {
        let inner = lan.0.lock().unwrap();
        let item = inner
            .transfers
            .iter()
            .find(|t| t.id == transfer_id)
            .ok_or("未找到该传输记录")?;
        let candidate = item
            .path
            .clone()
            .filter(|p| Path::new(p).exists())
            .or_else(|| item.preview_path.clone().filter(|p| Path::new(p).exists()))
            .ok_or("文件已被移动或删除")?;
        (PathBuf::from(candidate), item.is_image)
    };
    let app_c = app.clone();
    tokio::task::spawn_blocking(move || {
        if is_image {
            super::media_compat::copy_image(&app_c, path)
        } else {
            super::media_compat::copy_files(&app_c, vec![path])
        }
    })
    .await
    .map_err(|e| format!("复制失败：{e}"))?
}

#[tauri::command]
pub fn lan_open_transfer_file(lan: State<'_, LanState>, transfer_id: String) -> Result<(), String> {
    let path = lan
        .0
        .lock()
        .unwrap()
        .transfers
        .iter()
        .find(|t| t.id == transfer_id)
        .and_then(|t| t.path.clone())
        .ok_or("未找到文件路径")?;
    let p = Path::new(&path);
    if !p.exists() {
        return Err("文件已被移动或删除".into());
    }
    storage::open_path(p)
}

#[tauri::command]
pub fn lan_reveal_transfer_file(lan: State<'_, LanState>, transfer_id: String) -> Result<(), String> {
    let path = lan
        .0
        .lock()
        .unwrap()
        .transfers
        .iter()
        .find(|t| t.id == transfer_id)
        .and_then(|t| t.path.clone())
        .ok_or("未找到文件路径")?;
    let p = Path::new(&path);
    if !p.exists() {
        return Err("文件已被移动或删除".into());
    }
    storage::reveal_path(p)
}

#[tauri::command]
pub fn lan_clear_transfers(app: AppHandle, lan: State<'_, LanState>) {
    {
        let mut inner = lan.0.lock().unwrap();
        inner
            .transfers
            .retain(|t| t.status == "pending" || t.status == "transferring" || t.status == "queued");
    }
    let _ = app.emit("lan-transfers-cleared", ());
}

#[tauri::command]
pub async fn lan_retry_transfer(app: AppHandle, lan: State<'_, LanState>, transfer_id: String) -> Result<bool, String> {
    let peer_id = {
        let inner = lan.0.lock().unwrap();
        inner
            .outbox
            .iter()
            .find(|q| q.id == transfer_id)
            .map(|q| q.peer_id.clone())
            .ok_or("该记录不在待发队列中")?
    };
    flush_outbox_for_peer(&app, &lan, &peer_id).await;
    let still_queued = lan.0.lock().unwrap().outbox.iter().any(|q| q.id == transfer_id);
    Ok(!still_queued)
}

#[tauri::command]
pub fn lan_cancel_queued_transfer(app: AppHandle, lan: State<'_, LanState>, transfer_id: String) {
    remove_outbox_item(&app, &lan, &transfer_id);
    {
        let mut inner = lan.0.lock().unwrap();
        inner.transfers.retain(|t| t.id != transfer_id);
    }
    let _ = app.emit("lan-transfers-cleared", ());
}

// ---------- 待发队列顺向推送 & 反向拉取通道 ----------

async fn deliver_queued_over_pull<R: Runtime>(
    app: &AppHandle<R>,
    lan: &LanState,
    reader: &mut BufReader<TcpStream>,
    q: &QueuedTransfer,
) -> bool {
    let mut view = queued_to_transfer_view(q);
    view.status = "transferring".into();
    upsert_transfer(app, lan, view.clone(), true);

    if q.kind == "text" {
        let text = q.text.clone().unwrap_or_default();
        let hdr = PullItemHeader {
            id: q.id.clone(),
            kind: "text".into(),
            name: q.name.clone(),
            text,
            size: q.size,
            sha256: String::new(),
        };
        if write_json_line(reader.get_mut(), &hdr).await.is_err() {
            return false;
        }
        let Ok(Ok(ack)) = tokio::time::timeout(Duration::from_secs(15), read_json_line::<_, WireReply>(reader)).await else {
            return false;
        };
        if ack.ok && ack.accepted {
            view.status = "done".into();
            view.transferred = view.size;
            upsert_transfer(app, lan, view, true);
            return true;
        }
        return false;
    }

    let Some(ref path_str) = q.file_path else { return true };
    let path = Path::new(path_str);
    let Ok((size, sha256)) = file_sha256(path).await else { return true };
    let hdr = PullItemHeader {
        id: q.id.clone(),
        kind: "file".into(),
        name: q.name.clone(),
        text: String::new(),
        size,
        sha256,
    };
    if write_json_line(reader.get_mut(), &hdr).await.is_err() {
        return false;
    }
    let Ok(mut file) = File::open(path).await else { return false };
    let mut buf = vec![0u8; CHUNK_SIZE];
    let mut sent = 0u64;
    let started = std::time::Instant::now();
    loop {
        let Ok(n) = file.read(&mut buf).await else { return false };
        if n == 0 {
            break;
        }
        if reader.get_mut().write_all(&buf[..n]).await.is_err() {
            return false;
        }
        sent += n as u64;
        view.transferred = sent;
        let elapsed = started.elapsed().as_secs_f64();
        if elapsed > 0.01 {
            view.speed_bps = Some((sent as f64 / elapsed) as u64);
        }
        upsert_transfer(app, lan, view.clone(), false);
    }
    if reader.get_mut().flush().await.is_err() {
        return false;
    }
    let Ok(Ok(ack)) = tokio::time::timeout(Duration::from_secs(30), read_json_line::<_, WireReply>(reader)).await else {
        return false;
    };
    if ack.ok && ack.accepted {
        view.status = "done".into();
        view.transferred = size;
        let secs = started.elapsed().as_secs_f64();
        if secs > 0.001 && size > 0 {
            view.speed_bps = Some((size as f64 / secs) as u64);
        }
        upsert_transfer(app, lan, view, true);
        return true;
    }
    false
}

/// 主动顺向推送本机待发队列中发给指定设备的条目（按设备串行加锁，严格 FIFO 顺序逐条送达）
async fn flush_outbox_for_peer<R: Runtime>(app: &AppHandle<R>, lan: &LanState, peer_id: &str) {
    let acquired = {
        let mut inner = lan.0.lock().unwrap();
        if inner.outbox_peer_busy.contains(peer_id) || !inner.outbox.iter().any(|q| q.peer_id == peer_id) {
            false
        } else {
            inner.outbox_peer_busy.insert(peer_id.to_string());
            true
        }
    };
    if !acquired {
        return;
    }

    let (id, self_name, self_port) = {
        let inner = lan.0.lock().unwrap();
        let Some(id) = inner.identity.clone() else {
            drop(inner);
            lan.0.lock().unwrap().outbox_peer_busy.remove(peer_id);
            return;
        };
        (id, inner.config.device_name.clone(), inner.port)
    };
    let Ok(key) = id.signing_key() else {
        lan.0.lock().unwrap().outbox_peer_busy.remove(peer_id);
        return;
    };

    loop {
        let Ok((eps, _peer_name, _pk, _trusted)) = peer_candidate_endpoints(lan, peer_id) else { break };
        if eps.is_empty() {
            break;
        }
        // 严格取该设备队列里最早的一条（FIFO）
        let next_item = {
            let mut inner = lan.0.lock().unwrap();
            let mut candidates: Vec<&QueuedTransfer> = inner
                .outbox
                .iter()
                .filter(|q| q.peer_id == peer_id && !inner.outbox_inflight.contains(&q.id))
                .collect();
            candidates.sort_by_key(|q| q.ts);
            let chosen = candidates.first().map(|q| (*q).clone());
            if let Some(ref c) = chosen {
                inner.outbox_inflight.insert(c.id.clone());
            }
            chosen
        };
        let Some(q) = next_item else { break };

        let ok = if q.kind == "text" {
            let text = q.text.clone().unwrap_or_default();
            let sig = sign_message(&key, &format!("text:{}:{}:{}", id.device_id, q.id, sha256_hex(text.as_bytes())));
            match connect_peer_stream(&eps).await {
                Ok((stream, _, _)) => {
                    let mut reader = BufReader::new(stream);
                    let hdr = WireHeader {
                        op: "text".into(),
                        device_id: id.device_id.clone(),
                        target_device_id: peer_id.to_string(),
                        name: self_name.clone(),
                        os: current_os().into(),
                        port: self_port,
                        pubkey: id.pubkey_hex.clone(),
                        transfer_id: q.id.clone(),
                        text,
                        sig,
                        ..empty_header()
                    };
                    if write_json_line(reader.get_mut(), &hdr).await.is_ok() {
                        matches!(
                            tokio::time::timeout(Duration::from_secs(15), read_json_line::<_, WireReply>(&mut reader)).await,
                            Ok(Ok(r)) if r.ok && r.accepted && !is_mismatch_or_self_reply(&r, peer_id)
                        )
                    } else {
                        false
                    }
                }
                Err(_) => false,
            }
        } else if let Some(ref p_str) = q.file_path {
            let path = Path::new(p_str);
            if !path.exists() {
                true // 源文件已删，清理队列
            } else if let Ok((size, sha256)) = file_sha256(path).await {
                let sig = sign_message(&key, &format!("file:{}:{}:{}:{size}:{sha256}", id.device_id, q.id, q.name));
                match connect_peer_stream(&eps).await {
                    Ok((stream, _, _)) => {
                        let _ = stream.set_nodelay(true);
                        let mut reader = BufReader::with_capacity(CHUNK_SIZE, stream);
                        let hdr = WireHeader {
                            op: "file_offer".into(),
                            device_id: id.device_id.clone(),
                            target_device_id: peer_id.to_string(),
                            name: self_name.clone(),
                            os: current_os().into(),
                            port: self_port,
                            pubkey: id.pubkey_hex.clone(),
                            transfer_id: q.id.clone(),
                            file_name: q.name.clone(),
                            size,
                            sha256,
                            sig,
                            ..empty_header()
                        };
                        let accepted = write_json_line(reader.get_mut(), &hdr).await.is_ok()
                            && matches!(
                                tokio::time::timeout(Duration::from_secs(15), read_json_line::<_, WireReply>(&mut reader)).await,
                                Ok(Ok(r)) if r.ok && r.accepted && !is_mismatch_or_self_reply(&r, peer_id)
                            );
                        if accepted {
                            let mut view = queued_to_transfer_view(&q);
                            view.status = "transferring".into();
                            upsert_transfer(app, lan, view.clone(), true);
                            let mut sent = 0u64;
                            let started = std::time::Instant::now();
                            let sent_ok = if let Ok(mut file) = File::open(path).await {
                                let mut buf = vec![0u8; CHUNK_SIZE];
                                let mut res = true;
                                loop {
                                    match file.read(&mut buf).await {
                                        Ok(0) => break,
                                        Ok(n) => {
                                            if reader.get_mut().write_all(&buf[..n]).await.is_err() {
                                                res = false;
                                                break;
                                            }
                                            sent += n as u64;
                                            view.transferred = sent;
                                            let el = started.elapsed().as_secs_f64();
                                            if el > 0.01 {
                                                view.speed_bps = Some((sent as f64 / el) as u64);
                                            }
                                            upsert_transfer(app, lan, view.clone(), false);
                                        }
                                        Err(_) => {
                                            res = false;
                                            break;
                                        }
                                    }
                                }
                                res && reader.get_mut().flush().await.is_ok()
                            } else {
                                false
                            };
                            sent_ok
                                && matches!(
                                    tokio::time::timeout(Duration::from_secs(30), read_json_line::<_, WireReply>(&mut reader)).await,
                                    Ok(Ok(r)) if r.ok
                                )
                        } else {
                            false
                        }
                    }
                    Err(_) => false,
                }
            } else {
                false
            }
        } else {
            true
        };

        if ok {
            let mut done_view = queued_to_transfer_view(&q);
            done_view.status = "done".into();
            done_view.transferred = done_view.size;
            remove_outbox_item(app, lan, &q.id);
            upsert_transfer(app, lan, done_view, true);
        } else {
            lan.0.lock().unwrap().outbox_inflight.remove(&q.id);
            upsert_transfer(app, lan, queued_to_transfer_view(&q), true);
            break; // 当前不可达，严格保序，留待下次重试或对方上线后按序发出
        }
    }

    lan.0.lock().unwrap().outbox_peer_busy.remove(peer_id);
}

/// 反向拉取：本机主动连向已信任对方，拉回对方队列里积压的发给本机的文字/截图/文件（彻底穿透单向防火墙！）
async fn pull_outbox_from_peer<R: Runtime>(app: &AppHandle<R>, lan: &LanState, peer_id: &str) {
    let Ok((eps, peer_name, _pk, trusted)) = peer_candidate_endpoints(lan, peer_id) else { return };
    if !trusted || eps.is_empty() {
        return;
    }
    let (id, self_name, self_port, save_dir) = {
        let inner = lan.0.lock().unwrap();
        if !inner.config.enabled {
            return;
        }
        let Some(id) = inner.identity.clone() else { return };
        (id, inner.config.device_name.clone(), inner.port, effective_save_dir(&inner))
    };
    let Ok(key) = id.signing_key() else { return };
    let challenge = random_hex(8);
    let sig = sign_message(&key, &format!("pull:{}:{challenge}", id.device_id));

    let Ok((stream, connected_ip, connected_port)) = connect_peer_stream(&eps).await else { return };
    let _ = stream.set_nodelay(true);
    let mut reader = BufReader::with_capacity(CHUNK_SIZE, stream);
    let hdr = WireHeader {
        op: "pull_outbox".into(),
        device_id: id.device_id,
        target_device_id: peer_id.to_string(),
        name: self_name,
        os: current_os().into(),
        port: self_port,
        pubkey: id.pubkey_hex,
        challenge,
        sig,
        ..empty_header()
    };
    if write_json_line(reader.get_mut(), &hdr).await.is_err() {
        return;
    }
    let Ok(Ok(reply)) = tokio::time::timeout(Duration::from_secs(5), read_json_line::<_, WireReply>(&mut reader)).await else {
        return;
    };
    if !reply.ok || !reply.accepted {
        return;
    }
    if !reply.device_id.is_empty() && !reply.pubkey.is_empty() {
        record_peer_seen(
            app,
            lan,
            reply.device_id.clone(),
            if reply.name.is_empty() { peer_name.clone() } else { reply.name.clone() },
            reply.os.clone(),
            reply.pubkey.clone(),
            connected_ip,
            if reply.port > 0 { reply.port } else { connected_port },
        );
    }
    let count: usize = reply.message.trim().parse().unwrap_or(0);
    if count == 0 {
        return;
    }

    for _ in 0..count {
        let Ok(Ok(item_hdr)) = tokio::time::timeout(Duration::from_secs(15), read_json_line::<_, PullItemHeader>(&mut reader)).await else {
            break;
        };
        let dup = {
            let inner = lan.0.lock().unwrap();
            inner.transfers.iter().any(|x| x.id == item_hdr.id && x.direction == "receive" && x.status == "done")
        };
        if item_hdr.kind == "text" {
            if !dup {
                let preview: String = item_hdr.text.chars().take(48).collect();
                let size = item_hdr.text.len() as u64;
                let tv = TransferView {
                    id: item_hdr.id.clone(),
                    direction: "receive".into(),
                    kind: "text".into(),
                    peer_id: peer_id.to_string(),
                    peer_name: peer_name.clone(),
                    name: preview,
                    text: Some(item_hdr.text),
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
                upsert_transfer(app, lan, tv, true);
            }
            let ack = WireReply { ok: true, accepted: true, message: "ok".into(), ..empty_reply() };
            if write_json_line(reader.get_mut(), &ack).await.is_err() {
                break;
            }
            continue;
        }

        // 文件反向拉取
        let clean_name = sanitize_filename(&item_hdr.name);
        let is_img = is_image_name(&clean_name);
        let mut tv = TransferView {
            id: item_hdr.id.clone(),
            direction: "receive".into(),
            kind: "file".into(),
            peer_id: peer_id.to_string(),
            peer_name: peer_name.clone(),
            name: clean_name.clone(),
            text: None,
            path: None,
            preview_path: None,
            is_image: is_img,
            size: item_hdr.size,
            transferred: 0,
            speed_bps: None,
            status: "transferring".into(),
            error: None,
            ts: now_ms(),
        };
        if !dup {
            upsert_transfer(app, lan, tv.clone(), true);
        }

        let _ = tokio::fs::create_dir_all(&save_dir).await;
        let tmp_path = save_dir.join(format!(".any-pull-{}.part", item_hdr.id));
        let Ok(mut file) = File::create(&tmp_path).await else {
            let ack = WireReply { ok: false, accepted: false, message: "创建文件失败".into(), ..empty_reply() };
            let _ = write_json_line(reader.get_mut(), &ack).await;
            break;
        };

        let mut remaining = item_hdr.size;
        let mut received = 0u64;
        let mut hasher = Sha256::new();
        let mut buf = vec![0u8; CHUNK_SIZE];
        let started = std::time::Instant::now();
        let mut recv_ok = true;
        while remaining > 0 {
            let want = (remaining as usize).min(buf.len());
            match tokio::time::timeout(Duration::from_secs(30), reader.read(&mut buf[..want])).await {
                Ok(Ok(0)) | Ok(Err(_)) | Err(_) => {
                    recv_ok = false;
                    break;
                }
                Ok(Ok(n)) => {
                    if file.write_all(&buf[..n]).await.is_err() {
                        recv_ok = false;
                        break;
                    }
                    hasher.update(&buf[..n]);
                    remaining -= n as u64;
                    received += n as u64;
                    if !dup {
                        tv.transferred = received;
                        let el = started.elapsed().as_secs_f64();
                        if el > 0.01 {
                            tv.speed_bps = Some((received as f64 / el) as u64);
                        }
                        upsert_transfer(app, lan, tv.clone(), false);
                    }
                }
            }
        }
        let _ = file.flush().await;
        drop(file);

        let actual_sha = hex_encode(&hasher.finalize());
        if !recv_ok || (!item_hdr.sha256.is_empty() && actual_sha != item_hdr.sha256) {
            let _ = tokio::fs::remove_file(&tmp_path).await;
            if !dup {
                tv.status = "failed".into();
                tv.error = Some("校验失败或中断".into());
                upsert_transfer(app, lan, tv, true);
            }
            let ack = WireReply { ok: false, accepted: false, message: "校验失败".into(), ..empty_reply() };
            let _ = write_json_line(reader.get_mut(), &ack).await;
            break;
        }

        if dup {
            let _ = tokio::fs::remove_file(&tmp_path).await;
        } else {
            let dest = unique_dest(&save_dir, &clean_name);
            if tokio::fs::rename(&tmp_path, &dest).await.is_ok() {
                let preview_path = if is_img {
                    let paths = app.state::<Paths>();
                    save_preview_from_file(&paths, &item_hdr.id, &clean_name, &dest)
                } else {
                    None
                };
                tv.status = "done".into();
                tv.transferred = item_hdr.size;
                tv.path = Some(dest.to_string_lossy().into_owned());
                tv.preview_path = preview_path;
                let secs = started.elapsed().as_secs_f64();
                if secs > 0.001 && item_hdr.size > 0 {
                    tv.speed_bps = Some((item_hdr.size as f64 / secs) as u64);
                }
                upsert_transfer(app, lan, tv, true);
            }
        }

        let ack = WireReply { ok: true, accepted: true, message: "ok".into(), ..empty_reply() };
        if write_json_line(reader.get_mut(), &ack).await.is_err() {
            break;
        }
    }
}

/// 后台轻量化循环：每 3 秒从已信任设备反向拉取待发队列与通用剪贴板补齐，并顺向重试待发队列与未送达剪贴板
async fn run_outbox_and_reverse_pull<R: Runtime>(app: AppHandle<R>, lan: LanState) {
    tokio::time::sleep(Duration::from_millis(800)).await;
    let mut tick: u64 = 0;
    loop {
        tick = tick.wrapping_add(1);
        let (enabled, clip_enabled, pull_targets, flush_targets, clip_catchup) = {
            let inner = lan.0.lock().unwrap();
            let now = now_ms();
            let mut pulls = Vec::new();
            for t in inner.trusted.values() {
                let recently_seen = now - t.last_seen_ts <= 300_000;
                // 启动首轮立刻拉取一次（对方先复制、本机刚打开软件时秒级补齐），之后活跃设备每 3 秒、其余每 12 秒
                if tick == 1 || recently_seen || tick % 4 == 0 {
                    pulls.push(t.device_id.clone());
                }
            }
            let mut flushes = Vec::new();
            for q in &inner.outbox {
                if !flushes.contains(&q.peer_id) {
                    flushes.push(q.peer_id.clone());
                }
            }
            let mut clip_pending: Vec<(String, StoredClip)> = Vec::new();
            if inner.config.enabled && inner.config.sync_clipboard {
                if let Some(ref c) = inner.latest_local_clip {
                    if now - c.ts <= CLIP_CATCHUP_TTL_MS {
                        for pid in &pulls {
                            if inner.clip_sent_to.get(pid).map(|h| h != &c.hash).unwrap_or(true) {
                                clip_pending.push((pid.clone(), c.clone()));
                            }
                        }
                    }
                }
            }
            (inner.config.enabled, inner.config.sync_clipboard, pulls, flushes, clip_pending)
        };
        if enabled {
            for pid in &pull_targets {
                pull_outbox_from_peer(&app, &lan, pid).await;
                if clip_enabled {
                    pull_clip_from_peer(&app, &lan, pid).await;
                }
            }
            for (pid, clip) in clip_catchup {
                push_clip_to_peer(&app, &lan, &pid, &clip).await;
            }
            for pid in flush_targets {
                flush_outbox_for_peer(&app, &lan, &pid).await;
            }
        }
        tokio::time::sleep(Duration::from_secs(3)).await;
    }
}

/// 将远端同步过来的文字/图片直接写入本机剪贴板，带防回环去重
async fn apply_incoming_clip<R: Runtime>(
    app: &AppHandle<R>,
    lan: &LanState,
    peer_id: &str,
    peer_name: &str,
    payload: ClipWirePayload,
) -> bool {
    if payload.kind != "text" && payload.kind != "image" {
        return false;
    }
    let Ok(bytes) = B64.decode(&payload.data_b64) else {
        return false;
    };
    let actual_hash = universal_clip::clip_hash(&payload.kind, &bytes);
    if !payload.hash.is_empty() && actual_hash != payload.hash {
        return false;
    }
    {
        let inner = lan.0.lock().unwrap();
        if !inner.config.enabled || !inner.config.sync_clipboard {
            return false;
        }
        if inner.last_applied_clip_hash == actual_hash {
            return false;
        }
        if inner
            .latest_local_clip
            .as_ref()
            .is_some_and(|c| c.hash == actual_hash)
        {
            return false;
        }
        // 避免更早的旧剪贴板覆盖本机更新的复制内容
        if inner.last_applied_clip_ts > 0 && payload.ts + 2_000 < inner.last_applied_clip_ts {
            return false;
        }
    }

    let kind_clone = payload.kind.clone();
    let bytes_clone = bytes.clone();
    let apply_res = tauri::async_runtime::spawn_blocking(move || {
        universal_clip::apply_remote_clipboard(&kind_clone, &bytes_clone)?;
        Ok::<u64, String>(universal_clip::os_clipboard_seq())
    })
    .await;

    let Ok(Ok(new_seq)) = apply_res else {
        return false;
    };

    let info = ClipSyncInfo {
        direction: "receive".into(),
        kind: payload.kind,
        preview: payload.preview,
        peer_name: peer_name.to_string(),
        ts: now_ms(),
    };
    {
        let mut inner = lan.0.lock().unwrap();
        inner.last_applied_clip_hash = actual_hash.clone();
        inner.last_applied_clip_ts = payload.ts.max(now_ms());
        inner.last_applied_clip_seq = new_seq;
        inner.clip_pulled_from.insert(peer_id.to_string(), actual_hash);
        inner.last_clip = Some(info.clone());
    }
    let _ = app.emit("lan-clip-synced", &info);
    emit_peers(app);
    true
}

/// 主动加密推送本机最新剪贴板到单个已信任对端
async fn push_clip_to_peer<R: Runtime>(app: &AppHandle<R>, lan: &LanState, peer_id: &str, clip: &StoredClip) {
    let Ok((eps, peer_name, trusted_pk, trusted)) = peer_candidate_endpoints(lan, peer_id) else {
        return;
    };
    if !trusted || eps.is_empty() {
        return;
    }
    let (id, self_name, self_port) = {
        let inner = lan.0.lock().unwrap();
        if !inner.config.enabled || !inner.config.sync_clipboard {
            return;
        }
        let Some(id) = inner.identity.clone() else { return };
        (id, inner.config.device_name.clone(), inner.port)
    };
    let (my_eph_sec, my_eph_pub) = lan_sync::new_ephemeral_keypair();
    let my_eph_hex = hex_encode(&my_eph_pub);
    let Ok(key) = id.signing_key() else { return };
    let sig = sign_message(&key, &format!("clip_push:{}:{my_eph_hex}", id.device_id));

    let Ok((stream, connected_ip, connected_port)) = connect_peer_stream(&eps).await else {
        return;
    };
    let _ = stream.set_nodelay(true);
    let mut reader = BufReader::with_capacity(CHUNK_SIZE, stream);
    let hdr = WireHeader {
        op: "clip_push".into(),
        device_id: id.device_id.clone(),
        target_device_id: peer_id.to_string(),
        name: self_name,
        os: current_os().into(),
        port: self_port,
        pubkey: id.pubkey_hex.clone(),
        sig,
        eph_pub: my_eph_hex.clone(),
        ..empty_header()
    };
    if write_json_line(reader.get_mut(), &hdr).await.is_err() {
        return;
    }
    let Ok(Ok(reply)) = tokio::time::timeout(Duration::from_secs(4), read_json_line::<_, WireReply>(&mut reader)).await else {
        return;
    };
    if !reply.ok || !reply.accepted {
        return;
    }
    if reply.pubkey != trusted_pk
        || !verify_signature(
            &trusted_pk,
            &format!("clip_push_reply:{}:{}:{my_eph_hex}", reply.device_id, reply.eph_pub),
            &reply.sig,
        )
    {
        return;
    }
    let Ok(peer_eph_arr): Result<[u8; 32], _> = hex_decode(&reply.eph_pub).and_then(|v| v.try_into().map_err(|_| String::new())) else {
        return;
    };
    let session_key = lan_sync::derive_session_key(&my_eph_sec, peer_eph_arr, &id.pubkey_hex, &trusted_pk);
    let wire = ClipWirePayload {
        kind: clip.kind.clone(),
        hash: clip.hash.clone(),
        ts: clip.ts,
        preview: clip.preview.clone(),
        data_b64: B64.encode(&clip.data),
    };
    let Ok(plain) = serde_json::to_vec(&wire) else { return };
    let Ok(ct) = lan_sync::encrypt_raw(&session_key, &plain) else { return };
    if write_framed_bytes(reader.get_mut(), &ct).await.is_err() {
        return;
    }
    let Ok(Ok(ack)) = tokio::time::timeout(Duration::from_secs(5), read_json_line::<_, WireReply>(&mut reader)).await else {
        return;
    };
    if ack.ok {
        record_peer_seen(
            app,
            lan,
            reply.device_id,
            if reply.name.is_empty() { peer_name.clone() } else { reply.name },
            reply.os,
            reply.pubkey,
            connected_ip,
            if reply.port > 0 { reply.port } else { connected_port },
        );
        let info = ClipSyncInfo {
            direction: "send".into(),
            kind: clip.kind.clone(),
            preview: clip.preview.clone(),
            peer_name,
            ts: now_ms(),
        };
        {
            let mut inner = lan.0.lock().unwrap();
            inner.clip_sent_to.insert(peer_id.to_string(), clip.hash.clone());
            inner.last_clip = Some(info.clone());
        }
        let _ = app.emit("lan-clip-synced", &info);
        emit_peers(app);
    }
}

/// 反向拉取：刚打开软件或单向防火墙下主动向对端拉取最新剪贴板，自动替换本机剪贴板
async fn pull_clip_from_peer<R: Runtime>(app: &AppHandle<R>, lan: &LanState, peer_id: &str) {
    let Ok((eps, peer_name, trusted_pk, trusted)) = peer_candidate_endpoints(lan, peer_id) else {
        return;
    };
    if !trusted || eps.is_empty() {
        return;
    }
    let (id, self_name, self_port, last_pulled_hash) = {
        let inner = lan.0.lock().unwrap();
        if !inner.config.enabled || !inner.config.sync_clipboard {
            return;
        }
        let Some(id) = inner.identity.clone() else { return };
        let seen = inner
            .clip_pulled_from
            .get(peer_id)
            .cloned()
            .unwrap_or_else(|| inner.last_applied_clip_hash.clone());
        (id, inner.config.device_name.clone(), inner.port, seen)
    };
    let (my_eph_sec, my_eph_pub) = lan_sync::new_ephemeral_keypair();
    let my_eph_hex = hex_encode(&my_eph_pub);
    let Ok(key) = id.signing_key() else { return };
    let sig = sign_message(&key, &format!("clip_pull:{}:{my_eph_hex}", id.device_id));

    let Ok((stream, connected_ip, connected_port)) = connect_peer_stream(&eps).await else {
        return;
    };
    let _ = stream.set_nodelay(true);
    let mut reader = BufReader::with_capacity(CHUNK_SIZE, stream);
    let hdr = WireHeader {
        op: "clip_pull".into(),
        device_id: id.device_id.clone(),
        target_device_id: peer_id.to_string(),
        name: self_name,
        os: current_os().into(),
        port: self_port,
        pubkey: id.pubkey_hex.clone(),
        sig,
        sha256: last_pulled_hash,
        eph_pub: my_eph_hex.clone(),
        ..empty_header()
    };
    if write_json_line(reader.get_mut(), &hdr).await.is_err() {
        return;
    }
    let Ok(Ok(reply)) = tokio::time::timeout(Duration::from_secs(4), read_json_line::<_, WireReply>(&mut reader)).await else {
        return;
    };
    if !reply.ok || !reply.accepted || reply.message != "clip" {
        return;
    }
    if reply.pubkey != trusted_pk
        || !verify_signature(
            &trusted_pk,
            &format!("clip_pull_reply:{}:{}:{my_eph_hex}", reply.device_id, reply.eph_pub),
            &reply.sig,
        )
    {
        return;
    }
    let Ok(peer_eph_arr): Result<[u8; 32], _> = hex_decode(&reply.eph_pub).and_then(|v| v.try_into().map_err(|_| String::new())) else {
        return;
    };
    let session_key = lan_sync::derive_session_key(&my_eph_sec, peer_eph_arr, &id.pubkey_hex, &trusted_pk);
    let Ok(ct) = tokio::time::timeout(Duration::from_secs(8), read_framed_bytes(&mut reader, MAX_CLIP_WIRE_BYTES)).await.unwrap_or(Err(String::new())) else {
        return;
    };
    let Ok(plain) = lan_sync::decrypt_raw(&session_key, &ct) else { return };
    let Ok(payload) = serde_json::from_slice::<ClipWirePayload>(&plain) else { return };
    let ack = WireReply { ok: true, accepted: true, message: "ok".into(), ..empty_reply() };
    let _ = write_json_line(reader.get_mut(), &ack).await;

    let display_name = if reply.name.is_empty() { peer_name } else { reply.name.clone() };
    record_peer_seen(
        app,
        lan,
        reply.device_id,
        display_name.clone(),
        reply.os,
        reply.pubkey,
        connected_ip,
        if reply.port > 0 { reply.port } else { connected_port },
    );
    let _ = apply_incoming_clip(app, lan, peer_id, &display_name, payload).await;
}

/// 后台无感通用剪贴板监视器：
/// - 启动时先记录当前系统序号（不会把旧剪贴板误发给对方）；
/// - 每 450ms 做一次 O(1) 序号比对，未变化时完全不触碰剪贴板；
/// - 变化后仅读取文字/网址或截图（严格忽略文件），立刻加密推送给所有已配对设备，离线设备保留在内存待其上线自动补齐。
async fn run_universal_clipboard_watcher<R: Runtime>(app: AppHandle<R>, lan: LanState) {
    tokio::time::sleep(Duration::from_millis(900)).await;
    let mut last_seq = tauri::async_runtime::spawn_blocking(universal_clip::os_clipboard_seq)
        .await
        .unwrap_or(0);
    let mut last_local_hash = String::new();

    loop {
        tokio::time::sleep(Duration::from_millis(450)).await;

        let (active, applied_seq) = {
            let inner = lan.0.lock().unwrap();
            (
                inner.config.enabled && inner.config.sync_clipboard && !inner.trusted.is_empty(),
                inner.last_applied_clip_seq,
            )
        };
        if !active {
            // 暂停期间同步更新基线序号，恢复开关时不会把暂停前复制的内容误发出去
            if let Ok(seq) = tauri::async_runtime::spawn_blocking(universal_clip::os_clipboard_seq).await {
                last_seq = seq;
            }
            continue;
        }

        let Ok(cur_seq) = tauri::async_runtime::spawn_blocking(universal_clip::os_clipboard_seq).await else {
            continue;
        };
        if cur_seq == last_seq {
            continue;
        }
        last_seq = cur_seq;
        // 刚刚由远端写入引起的序号变化：跳过不回传
        if applied_seq != 0 && cur_seq == applied_seq {
            continue;
        }

        let Ok(Some(payload)) = tauri::async_runtime::spawn_blocking(universal_clip::read_local_clipboard).await else {
            continue;
        };
        if payload.hash == last_local_hash {
            continue;
        }

        let targets: Vec<String> = {
            let mut inner = lan.0.lock().unwrap();
            if !inner.config.enabled || !inner.config.sync_clipboard {
                continue;
            }
            if inner.last_applied_clip_hash == payload.hash {
                last_local_hash = payload.hash;
                continue;
            }
            let stored = StoredClip {
                kind: payload.kind.clone(),
                hash: payload.hash.clone(),
                ts: now_ms(),
                preview: payload.preview.clone(),
                data: payload.data.clone(),
            };
            inner.latest_local_clip = Some(stored);
            inner.clip_sent_to.clear();
            inner.trusted.keys().cloned().collect()
        };
        last_local_hash = payload.hash.clone();

        let stored_for_push = {
            let inner = lan.0.lock().unwrap();
            inner.latest_local_clip.clone()
        };
        if let Some(clip) = stored_for_push {
            for pid in targets {
                let app_c = app.clone();
                let lan_c = lan.clone();
                let clip_c = clip.clone();
                tauri::async_runtime::spawn(async move {
                    push_clip_to_peer(&app_c, &lan_c, &pid, &clip_c).await;
                });
            }
        }
    }
}

fn empty_header() -> WireHeader {
    WireHeader {
        op: String::new(),
        device_id: String::new(),
        target_device_id: String::new(),
        name: String::new(),
        os: String::new(),
        port: 0,
        pubkey: String::new(),
        challenge: String::new(),
        sig: String::new(),
        transfer_id: String::new(),
        file_name: String::new(),
        size: 0,
        sha256: String::new(),
        text: String::new(),
        eph_pub: String::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_code_is_symmetric_and_6_digits() {
        let a = pairing_code("aa", "bb", "c1");
        let b = pairing_code("bb", "aa", "c1");
        assert_eq!(a, b);
        assert_eq!(a.len(), 6);
        assert!(a.bytes().all(|x| x.is_ascii_digit()));
        assert_ne!(a, pairing_code("aa", "bb", "c2"));
    }

    #[test]
    fn filename_sanitization_blocks_traversal_and_bad_chars() {
        assert_eq!(sanitize_filename("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_filename("C:\\Users\\a\\b:c*d?.png"), "b_c_d_.png");
        assert_eq!(sanitize_filename("   ...  "), "received_file");
    }

    #[test]
    fn ed25519_sign_and_verify_roundtrip() {
        let key = SigningKey::from_bytes(&[9u8; 32]);
        let pk = hex_encode(&key.verifying_key().to_bytes());
        let sig = sign_message(&key, "hello:peer-1:nonce");
        assert!(verify_signature(&pk, "hello:peer-1:nonce", &sig));
        assert!(!verify_signature(&pk, "hello:peer-1:tampered", &sig));
    }

    #[test]
    fn probe_addr_defaults_to_lan_port() {
        assert_eq!(parse_probe_addr("192.168.1.10").unwrap(), format!("192.168.1.10:{PREFERRED_TCP_PORT}"));
        assert_eq!(parse_probe_addr("100.64.0.2:49000").unwrap(), "100.64.0.2:49000");
        assert!(parse_probe_addr("   ").is_err());
    }

    #[test]
    fn lan_ipv4_filters_fake_ip_and_loopback() {
        assert!(is_lan_ipv4(Ipv4Addr::new(192, 168, 0, 102)));
        assert!(is_lan_ipv4(Ipv4Addr::new(10, 0, 0, 8)));
        assert!(is_lan_ipv4(Ipv4Addr::new(172, 16, 1, 5)));
        assert!(!is_lan_ipv4(Ipv4Addr::new(198, 18, 0, 1)));
        assert!(!is_lan_ipv4(Ipv4Addr::new(127, 0, 0, 1)));
        assert!(!is_lan_ipv4(Ipv4Addr::new(169, 254, 1, 1)));
        assert!(is_self_or_invalid_peer_ip("127.0.0.1", Some("192.168.0.102")));
        assert!(is_self_or_invalid_peer_ip("198.18.0.1", Some("192.168.0.102")));
        assert!(is_self_or_invalid_peer_ip("192.168.0.102", Some("192.168.0.102")));
        assert!(!is_self_or_invalid_peer_ip("192.168.0.101", Some("192.168.0.102")));
    }

    #[tokio::test]
    async fn loopback_stream_throughput_512k_chunks() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let total_bytes: usize = 32 * 1024 * 1024;
        let payload = vec![0x5Au8; CHUNK_SIZE];
        let expected_hash = {
            let mut h = Sha256::new();
            for _ in 0..(total_bytes / CHUNK_SIZE) {
                h.update(&payload);
            }
            hex_encode(&h.finalize())
        };

        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let _ = stream.set_nodelay(true);
            let mut reader = BufReader::with_capacity(CHUNK_SIZE, stream);
            let mut buf = vec![0u8; CHUNK_SIZE];
            let mut rem = total_bytes;
            let mut h = Sha256::new();
            while rem > 0 {
                let n = reader.read(&mut buf[..rem.min(CHUNK_SIZE)]).await.unwrap();
                assert!(n > 0);
                h.update(&buf[..n]);
                rem -= n;
            }
            hex_encode(&h.finalize())
        });

        let started = std::time::Instant::now();
        let mut client = TcpStream::connect(addr).await.unwrap();
        let _ = client.set_nodelay(true);
        for _ in 0..(total_bytes / CHUNK_SIZE) {
            client.write_all(&payload).await.unwrap();
        }
        client.flush().await.unwrap();
        let actual_hash = server.await.unwrap();
        let secs = started.elapsed().as_secs_f64();
        let mb_s = (total_bytes as f64 / (1024.0 * 1024.0)) / secs;
        assert_eq!(actual_hash, expected_hash);
        println!("LAN_LOOPBACK_THROUGHPUT={mb_s:.1} MB/s ({total_bytes} bytes in {:.3}s)", secs);
    }
}
