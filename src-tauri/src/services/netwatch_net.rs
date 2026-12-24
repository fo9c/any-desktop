//! netwatch 的网络部分：绑定网卡的 DNS / TCP / HTTPS、Clash 控制接口、经代理的分段计时。

use std::any::Any;
use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
#[cfg(unix)]
use tokio::net::UnixStream;
use tokio_rustls::rustls::pki_types::ServerName;
use tokio_rustls::rustls::{ClientConfig, RootCertStore};
use tokio_rustls::TlsConnector;

#[cfg(target_os = "macos")]
use super::netwatch_mac as mac;

/// 单个站点一次测量的总超时
pub const SITE_TIMEOUT: Duration = Duration::from_secs(8);
/// 自己发 DNS 查询用的服务器（国内可直达，且不会被 fake-ip 污染）
const DNS_SERVERS: [&str; 2] = ["223.5.5.5:53", "119.29.29.29:53"];
const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

/// 默认路由网卡。idx = 0 表示不绑定。
#[derive(Clone, Debug, Default)]
pub struct Net {
    pub idx: u32,
    pub iface: String,
}

// ---------- TLS ----------

fn tls_config() -> Arc<ClientConfig> {
    static CFG: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    CFG.get_or_init(|| {
        let mut roots = RootCertStore::empty();
        roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let provider = Arc::new(tokio_rustls::rustls::crypto::ring::default_provider());
        let cfg = ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("TLS 版本")
            .with_root_certificates(roots)
            .with_no_client_auth();
        Arc::new(cfg)
    })
    .clone()
}

async fn tls_handshake<S: AsyncRead + AsyncWrite + Unpin>(host: &str, io: S) -> Result<tokio_rustls::client::TlsStream<S>, String> {
    let name = ServerName::try_from(host.to_string()).map_err(|e| e.to_string())?;
    TlsConnector::from(tls_config()).connect(name, io).await.map_err(|e| e.to_string())
}

// ---------- DNS（最小 A 记录查询，绑定网卡） ----------

pub fn build_dns_query(id: u16, host: &str) -> Vec<u8> {
    let mut q = Vec::with_capacity(32 + host.len());
    q.extend_from_slice(&id.to_be_bytes());
    q.extend_from_slice(&[0x01, 0x00, 0, 1, 0, 0, 0, 0, 0, 0]);
    for label in host.trim_end_matches('.').split('.') {
        q.push(label.len().min(63) as u8);
        q.extend_from_slice(&label.as_bytes()[..label.len().min(63)]);
    }
    q.push(0);
    q.extend_from_slice(&[0, 1, 0, 1]);
    q
}

/// 跳过一个域名（标签序列或压缩指针），返回下一个位置。
fn skip_name(buf: &[u8], mut p: usize) -> Option<usize> {
    loop {
        let len = *buf.get(p)? as usize;
        if len == 0 {
            return Some(p + 1);
        }
        if len & 0xC0 == 0xC0 {
            return Some(p + 2);
        }
        p += 1 + len;
    }
}

/// 取出应答里所有 A 记录。
pub fn parse_dns_answers(buf: &[u8], id: u16) -> Vec<Ipv4Addr> {
    let mut out = Vec::new();
    if buf.len() < 12 || buf[0..2] != id.to_be_bytes() {
        return out;
    }
    let qd = u16::from_be_bytes([buf[4], buf[5]]) as usize;
    let an = u16::from_be_bytes([buf[6], buf[7]]) as usize;
    let mut p = 12;
    for _ in 0..qd {
        let Some(n) = skip_name(buf, p) else { return out };
        p = n + 4;
    }
    for _ in 0..an {
        let Some(n) = skip_name(buf, p) else { return out };
        p = n;
        if p + 10 > buf.len() {
            return out;
        }
        let typ = u16::from_be_bytes([buf[p], buf[p + 1]]);
        let rdlen = u16::from_be_bytes([buf[p + 8], buf[p + 9]]) as usize;
        p += 10;
        if p + rdlen > buf.len() {
            return out;
        }
        if typ == 1 && rdlen == 4 {
            out.push(Ipv4Addr::new(buf[p], buf[p + 1], buf[p + 2], buf[p + 3]));
        }
        p += rdlen;
    }
    out
}

/// 绑定网卡 + 自己查 DNS。host 已是 IP 字面量时直接返回。
pub async fn resolve_bound(host: &str, net: &Net) -> Result<Vec<IpAddr>, String> {
    if let Ok(ip) = host.parse::<IpAddr>() {
        return Ok(vec![ip]);
    }
    let id = (std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(7) & 0xFFFF) as u16;
    let query = build_dns_query(id, host);
    for server in DNS_SERVERS {
        #[cfg(target_os = "macos")]
        let sock = mac::udp_bound(false, net.idx);
        #[cfg(not(target_os = "macos"))]
        let sock = tokio::net::UdpSocket::bind("0.0.0.0:0").await;
        let Ok(sock) = sock else { continue };
        if sock.send_to(&query, server).await.is_err() {
            continue;
        }
        let mut buf = [0u8; 1500];
        if let Ok(Ok((n, _))) = tokio::time::timeout(Duration::from_secs(2), sock.recv_from(&mut buf)).await {
            let ips = parse_dns_answers(&buf[..n], id);
            if !ips.is_empty() {
                return Ok(ips.into_iter().map(IpAddr::V4).collect());
            }
        }
    }
    Err("DNS 解析失败".into())
}

pub async fn tcp_connect(addr: SocketAddr, net: &Net) -> std::io::Result<TcpStream> {
    #[cfg(target_os = "macos")]
    {
        mac::tcp_connect_bound(addr, net.idx).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = net;
        TcpStream::connect(addr).await
    }
}

/// 绑定网卡的 TCP 握手耗时（3 次取中位）。
pub async fn tcp_latency(ip: IpAddr, port: u16, net: &Net) -> Option<f64> {
    let mut v = Vec::new();
    for _ in 0..3 {
        let t = Instant::now();
        if let Ok(Ok(_)) = tokio::time::timeout(Duration::from_secs(3), tcp_connect(SocketAddr::new(ip, port), net)).await {
            v.push(t.elapsed().as_secs_f64() * 1000.0);
        }
    }
    median(&mut v)
}

pub async fn udp_entry_latency(ip: IpAddr, net: &Net) -> Option<f64> {
    #[cfg(target_os = "macos")]
    {
        mac::ping_median(&net.iface, &ip.to_string()).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (ip, net);
        None
    }
}

pub fn median(v: &mut [f64]) -> Option<f64> {
    if v.is_empty() {
        return None;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let n = v.len();
    Some(if n % 2 == 1 { v[n / 2] } else { (v[n / 2 - 1] + v[n / 2]) / 2.0 })
}

// ---------- 最小 HTTP 解析 ----------

fn find(buf: &[u8], pat: &[u8]) -> Option<usize> {
    buf.windows(pat.len()).position(|w| w == pat)
}

pub fn dechunk(body: &[u8]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut p = 0;
    while let Some(i) = find(&body[p..], b"\r\n") {
        let size = std::str::from_utf8(&body[p..p + i]).ok().and_then(|s| usize::from_str_radix(s.split(';').next().unwrap_or("").trim(), 16).ok());
        let Some(size) = size else { break };
        p += i + 2;
        if size == 0 || p + size > body.len() {
            if size != 0 {
                out.extend_from_slice(&body[p..]);
            }
            break;
        }
        out.extend_from_slice(&body[p..p + size]);
        p += size + 2;
    }
    out
}

/// 拆分完整响应：(状态码, 正文)。自动处理 chunked。
pub fn split_response(raw: &[u8]) -> Option<(u16, Vec<u8>)> {
    let end = find(raw, b"\r\n\r\n")?;
    let head = String::from_utf8_lossy(&raw[..end]).to_string();
    let code = head.lines().next()?.split_whitespace().nth(1)?.parse().ok()?;
    let body = &raw[end + 4..];
    let chunked = head.to_lowercase().contains("transfer-encoding: chunked");
    Some((code, if chunked { dechunk(body) } else { body.to_vec() }))
}

async fn read_limited<S: AsyncRead + Unpin>(s: &mut S, limit: usize) -> std::io::Result<Vec<u8>> {
    let mut buf = Vec::new();
    s.take(limit as u64).read_to_end(&mut buf).await?;
    Ok(buf)
}

/// 绑定网卡 + 自查 DNS 的 HTTPS GET，返回 JSON/文本正文。
pub async fn https_get_bound(host: &str, path: &str, net: &Net) -> Result<String, String> {
    let fut = async {
        let ips = resolve_bound(host, net).await?;
        let tcp = tcp_connect(SocketAddr::new(ips[0], 443), net).await.map_err(|e| format!("连接失败：{e}"))?;
        let mut tls = tls_handshake(host, tcp).await?;
        let req = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nUser-Agent: {UA}\r\nAccept: application/json\r\nConnection: close\r\n\r\n");
        tls.write_all(req.as_bytes()).await.map_err(|e| e.to_string())?;
        let raw = read_limited(&mut tls, 256 * 1024).await.map_err(|e| e.to_string())?;
        let (code, body) = split_response(&raw).ok_or("响应无效")?;
        if code >= 400 {
            return Err(format!("HTTP {code}"));
        }
        Ok(String::from_utf8_lossy(&body).into_owned())
    };
    tokio::time::timeout(Duration::from_secs(10), fut).await.map_err(|_| "超时".to_string())?
}

// ---------- Clash 控制接口 ----------

#[derive(Clone, Debug)]
pub enum Ctl {
    Unix(PathBuf),
    Tcp { addr: String, secret: Option<String> },
}

#[derive(Clone, Debug)]
pub struct Clash {
    pub ctl: Ctl,
    /// 本机代理端口（mixed-port，没有则取 port）
    pub proxy_port: u16,
    pub mode: String,
    pub tun: bool,
}

const CLASH_VERGE_DIR: &str = "Library/Application Support/io.github.clash-verge-rev.clash-verge-rev";

pub fn clash_verge_yaml(home: &Path) -> PathBuf {
    home.join(CLASH_VERGE_DIR).join("clash-verge.yaml")
}

pub async fn ctl_get(ctl: &Ctl, path: &str) -> Result<Vec<u8>, String> {
    let fut = async {
        let (req, mut stream): (String, Box<dyn AsyncReadWrite>) = match ctl {
            Ctl::Unix(p) => {
                #[cfg(unix)]
                {
                    (
                        format!("GET {path} HTTP/1.0\r\nHost: clash\r\n\r\n"),
                        Box::new(UnixStream::connect(p).await.map_err(|e| e.to_string())?),
                    )
                }
                #[cfg(not(unix))]
                {
                    let _ = p;
                    return Err("当前系统不支持 Unix Socket".into());
                }
            }
            Ctl::Tcp { addr, secret } => {
                let auth = secret.as_ref().filter(|s| !s.is_empty()).map(|s| format!("Authorization: Bearer {s}\r\n")).unwrap_or_default();
                (
                    format!("GET {path} HTTP/1.0\r\nHost: clash\r\n{auth}\r\n"),
                    Box::new(TcpStream::connect(addr).await.map_err(|e| e.to_string())?),
                )
            }
        };
        stream.write_all(req.as_bytes()).await.map_err(|e| e.to_string())?;
        let raw = read_limited(&mut stream, 8 * 1024 * 1024).await.map_err(|e| e.to_string())?;
        let (code, body) = split_response(&raw).ok_or("响应无效")?;
        if code != 200 {
            return Err(format!("HTTP {code}"));
        }
        Ok(body)
    };
    tokio::time::timeout(Duration::from_secs(3), fut).await.map_err(|_| "超时".to_string())?
}

trait AsyncReadWrite: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> AsyncReadWrite for T {}

/// 先找 unix socket，不行再读 clash-verge.yaml 里的 external-controller；都不行 = Clash 未运行。
pub async fn detect_clash(home: &Path, uid: u32) -> Option<Clash> {
    let sock = PathBuf::from(format!("/var/run/clash-verge-service/users/{uid}/verge-mihomo.sock"));
    let mut candidates = Vec::new();
    if sock.exists() {
        candidates.push(Ctl::Unix(sock));
    }
    if let Ok(text) = std::fs::read_to_string(clash_verge_yaml(home)) {
        if let Ok(v) = serde_yaml::from_str::<Value>(&text) {
            if let Some(addr) = v.get("external-controller").and_then(|x| x.as_str()).filter(|s| !s.is_empty() && !s.starts_with('/')) {
                let addr = addr.replace("0.0.0.0", "127.0.0.1");
                let secret = v.get("secret").and_then(|x| x.as_str()).map(String::from);
                candidates.push(Ctl::Tcp { addr, secret });
            }
        }
    }
    for ctl in candidates {
        let Ok(body) = ctl_get(&ctl, "/configs").await else { continue };
        let Ok(cfg) = serde_json::from_slice::<Value>(&body) else { continue };
        let port = ["mixed-port", "port"].iter().filter_map(|k| cfg.get(*k).and_then(|x| x.as_u64())).find(|p| *p > 0).unwrap_or(0) as u16;
        return Some(Clash {
            ctl,
            proxy_port: port,
            mode: cfg.get("mode").and_then(|x| x.as_str()).unwrap_or("").to_string(),
            tun: cfg.pointer("/tun/enable").and_then(|x| x.as_bool()).unwrap_or(false),
        });
    }
    None
}

// ---------- 节点定义（只在内存里用，不写库、不发给前端） ----------

#[derive(Clone, Debug, PartialEq)]
pub struct NodeDef {
    pub kind: String,
    pub server: String,
    pub port: u16,
}

impl NodeDef {
    pub fn is_udp(&self) -> bool {
        matches!(self.kind.to_lowercase().as_str(), "hysteria" | "hysteria2" | "tuic" | "wireguard")
    }
}

/// 主配置里 proxy-providers 的本地文件路径（相对路径按 Clash Verge 目录解析）。
pub fn provider_paths(yaml: &str, base: &Path) -> Vec<PathBuf> {
    let Ok(v) = serde_yaml::from_str::<Value>(yaml) else { return Vec::new() };
    let Some(map) = v.get("proxy-providers").and_then(|p| p.as_object()) else { return Vec::new() };
    map.values()
        .filter_map(|p| p.get("path").and_then(|x| x.as_str()))
        .map(|s| {
            let s = s.strip_prefix("./").unwrap_or(s);
            if Path::new(s).is_absolute() { PathBuf::from(s) } else { base.join(s) }
        })
        .collect()
}

pub fn parse_nodes(yaml: &str) -> HashMap<String, NodeDef> {
    let mut map = HashMap::new();
    let Ok(v) = serde_yaml::from_str::<Value>(yaml) else { return map };
    let Some(list) = v.get("proxies").and_then(|p| p.as_array()) else { return map };
    for p in list {
        let (Some(name), Some(server)) = (p.get("name").and_then(|x| x.as_str()), p.get("server").and_then(|x| x.as_str())) else { continue };
        let port = match p.get("port") {
            Some(Value::Number(n)) => n.as_u64().unwrap_or(0),
            Some(Value::String(s)) => s.parse().unwrap_or(0),
            _ => 0,
        } as u16;
        let kind = p.get("type").and_then(|x| x.as_str()).unwrap_or("").to_string();
        map.insert(name.to_string(), NodeDef { kind, server: server.to_string(), port });
    }
    map
}

// ---------- /connections 匹配 ----------

#[derive(Deserialize, Default)]
struct ConnMeta {
    #[serde(default)]
    host: String,
    #[serde(default, rename = "sourcePort")]
    source_port: Value,
}

#[derive(Deserialize)]
struct Conn {
    #[serde(default)]
    metadata: ConnMeta,
    #[serde(default)]
    chains: Vec<String>,
}

#[derive(Deserialize, Default)]
pub struct Conns {
    #[serde(default)]
    connections: Vec<Conn>,
}

impl Conns {
    pub fn parse(body: &[u8]) -> Conns {
        serde_json::from_slice(body).unwrap_or_default()
    }
    /// 按本地源端口匹配本次连接（匹配不到再按 host），返回叶子（chains[0]）。
    pub fn leaf_for(&self, host: &str, local_port: Option<u16>) -> Option<String> {
        let by_port = local_port.and_then(|lp| {
            self.connections.iter().find(|c| match &c.metadata.source_port {
                Value::String(s) => s.parse::<u16>().ok() == Some(lp),
                Value::Number(n) => n.as_u64() == Some(lp as u64),
                _ => false,
            })
        });
        let c = by_port.or_else(|| self.connections.iter().rev().find(|c| c.metadata.host == host))?;
        c.chains.first().cloned()
    }
}

// ---------- 站点测量 ----------

pub enum Mode {
    /// 经 Clash 本机代理端口
    Proxy(u16),
    /// Clash 未运行：直接访问（系统 DNS）
    Direct,
}

#[derive(Clone, Debug, Default)]
pub struct SiteOut {
    pub tunnel: Option<f64>,
    pub tls: Option<f64>,
    pub ttfb: Option<f64>,
    pub total: Option<f64>,
    pub ok: bool,
    pub err: Option<String>,
    pub local_port: Option<u16>,
}

const PH_TUNNEL: u8 = 0;
const PH_TLS: u8 = 1;
const PH_HTTP: u8 = 2;

fn ms(t0: Instant) -> f64 {
    t0.elapsed().as_secs_f64() * 1000.0
}

/// 测一次站点。成功时第二个返回值是仍然打开的连接，调用方在查完 /connections 前不要丢掉它。
pub async fn test_site(host: &str, path: &str, mode: &Mode) -> (SiteOut, Option<Box<dyn Any + Send>>) {
    let t0 = Instant::now();
    let phase = AtomicU8::new(PH_TUNNEL);
    let mut out = SiteOut::default();
    let res = tokio::time::timeout(SITE_TIMEOUT, run_site(host, path, mode, t0, &phase, &mut out)).await;
    match res {
        Ok(Ok(keep)) => {
            out.ok = true;
            (out, Some(keep))
        }
        Ok(Err(e)) => {
            out.err = Some(e);
            (out, None)
        }
        Err(_) => {
            out.err = Some("超时".into());
            (out, None)
        }
    }
}

async fn run_site(host: &str, path: &str, mode: &Mode, t0: Instant, phase: &AtomicU8, out: &mut SiteOut) -> Result<Box<dyn Any + Send>, String> {
    let mut tcp = match mode {
        Mode::Proxy(port) => {
            let mut s = TcpStream::connect(("127.0.0.1", *port)).await.map_err(|_| "隧道失败".to_string())?;
            out.local_port = s.local_addr().ok().map(|a| a.port());
            let req = format!("CONNECT {host}:443 HTTP/1.1\r\nHost: {host}:443\r\n\r\n");
            s.write_all(req.as_bytes()).await.map_err(|_| "隧道失败".to_string())?;
            let mut buf = Vec::new();
            let mut tmp = [0u8; 512];
            loop {
                let n = s.read(&mut tmp).await.map_err(|_| "隧道失败".to_string())?;
                if n == 0 {
                    return Err("隧道失败".into());
                }
                buf.extend_from_slice(&tmp[..n]);
                if find(&buf, b"\r\n\r\n").is_some() {
                    break;
                }
                if buf.len() > 8192 {
                    return Err("隧道失败".into());
                }
            }
            let line = String::from_utf8_lossy(&buf);
            let code: u16 = line.lines().next().and_then(|l| l.split_whitespace().nth(1)).and_then(|c| c.parse().ok()).unwrap_or(0);
            if code != 200 {
                return Err("隧道失败".into());
            }
            s
        }
        Mode::Direct => {
            let addr = tokio::net::lookup_host((host, 443)).await.map_err(|_| "隧道失败".to_string())?.next().ok_or("隧道失败")?;
            let s = TcpStream::connect(addr).await.map_err(|_| "隧道失败".to_string())?;
            out.local_port = s.local_addr().ok().map(|a| a.port());
            s
        }
    };
    out.tunnel = Some(ms(t0));
    phase.store(PH_TLS, Ordering::Relaxed);
    let _ = &mut tcp;
    let mut tls = tls_handshake(host, tcp).await.map_err(|_| "TLS 失败".to_string())?;
    out.tls = Some(ms(t0));
    phase.store(PH_HTTP, Ordering::Relaxed);
    // 用 keep-alive：Connection: close 会让服务器马上断开，Clash 随即从 /connections 里删掉这条，查不到入口
    let req = format!("HEAD {path} HTTP/1.1\r\nHost: {host}\r\nUser-Agent: {UA}\r\nAccept: */*\r\nConnection: keep-alive\r\n\r\n");
    tls.write_all(req.as_bytes()).await.map_err(|_| "HTTP 失败".to_string())?;
    let mut buf = Vec::new();
    let mut tmp = [0u8; 1024];
    let mut code = 0u16;
    loop {
        let n = tls.read(&mut tmp).await.map_err(|_| "HTTP 失败".to_string())?;
        if n == 0 {
            if out.ttfb.is_some() {
                break;
            }
            return Err("HTTP 失败".into());
        }
        buf.extend_from_slice(&tmp[..n]);
        if out.ttfb.is_none() && find(&buf, b"\r\n").is_some() {
            out.ttfb = Some(ms(t0));
            code = String::from_utf8_lossy(&buf).lines().next().and_then(|l| l.split_whitespace().nth(1)).and_then(|c| c.parse().ok()).unwrap_or(0);
        }
        if find(&buf, b"\r\n\r\n").is_some() {
            break;
        }
        if buf.len() > 64 * 1024 {
            break;
        }
    }
    out.total = Some(ms(t0));
    if code >= 500 || code == 0 {
        return Err(if code == 0 { "HTTP 失败".into() } else { format!("HTTP {code}") });
    }
    Ok(Box::new(tls))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dns_roundtrip() {
        let q = build_dns_query(0x1234, "www.a.com");
        assert_eq!(&q[..2], &[0x12, 0x34]);
        assert_eq!(&q[12..], &[3, b'w', b'w', b'w', 1, b'a', 3, b'c', b'o', b'm', 0, 0, 1, 0, 1]);
        // 应答：问题段 + CNAME（压缩指针）+ 两条 A
        let mut r = vec![0x12, 0x34, 0x81, 0x80, 0, 1, 0, 3, 0, 0, 0, 0];
        r.extend_from_slice(&q[12..]);
        r.extend_from_slice(&[0xC0, 12, 0, 5, 0, 1, 0, 0, 0, 60, 0, 2, 0xC0, 12]);
        r.extend_from_slice(&[0xC0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 1, 2, 3, 4]);
        r.extend_from_slice(&[0xC0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 5, 6, 7, 8]);
        assert_eq!(parse_dns_answers(&r, 0x1234), vec![Ipv4Addr::new(1, 2, 3, 4), Ipv4Addr::new(5, 6, 7, 8)]);
        assert!(parse_dns_answers(&r, 0x9999).is_empty());
        assert!(parse_dns_answers(&r[..20], 0x1234).is_empty());
    }

    #[test]
    fn http_parsing() {
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n";
        let (code, body) = split_response(raw).unwrap();
        assert_eq!((code, body.as_slice()), (200, &b"hello world"[..]));
        let (code, body) = split_response(b"HTTP/1.0 404 Not Found\r\nContent-Length: 2\r\n\r\nno").unwrap();
        assert_eq!((code, body.as_slice()), (404, &b"no"[..]));
    }

    #[test]
    fn nodes_and_connections() {
        let y = "proxies:\n  - {name: A, type: vless, server: a.example.com, port: 443}\n  - {name: B, type: hysteria2, server: 1.2.3.4, port: '8443'}\nother: 1\n";
        let n = parse_nodes(y);
        assert_eq!(n["A"], NodeDef { kind: "vless".into(), server: "a.example.com".into(), port: 443 });
        assert!(n["B"].is_udp());
        assert_eq!(n["B"].port, 8443);
        let body = br#"{"connections":[{"metadata":{"host":"x.com","sourcePort":"5000"},"chains":["A","grp"]},{"metadata":{"host":"y.com","sourcePort":"5001"},"chains":["DIRECT"]}]}"#;
        let c = Conns::parse(body);
        assert_eq!(c.leaf_for("whatever", Some(5001)).as_deref(), Some("DIRECT"));
        assert_eq!(c.leaf_for("x.com", None).as_deref(), Some("A"));
        assert_eq!(c.leaf_for("z.com", Some(1)), None);
    }

    #[test]
    fn median_works() {
        assert_eq!(median(&mut [3.0, 1.0, 2.0]), Some(2.0));
        assert_eq!(median(&mut [1.0, 3.0]), Some(2.0));
        assert_eq!(median(&mut []), None);
    }
}
