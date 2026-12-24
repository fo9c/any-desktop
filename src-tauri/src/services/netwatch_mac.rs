//! netwatch 的 macOS 部分：默认路由、网关 MAC、硬件端口、绑定网卡的 socket、ping。
//!
//! TUN 开着时系统路由会把所有流量截走（连 CF 入口 2ms 是假的），所以「直连」测量必须把 socket
//! 绑定到默认路由的物理网卡（IP_BOUND_IF / IPV6_BOUND_IF）。

use std::io;
use std::net::SocketAddr;
use std::os::fd::AsRawFd;
use std::time::Duration;

use tokio::net::{TcpSocket, TcpStream, UdpSocket};
use tokio::process::Command;

#[derive(Clone, Debug, Default, PartialEq)]
pub struct Route {
    /// 默认网关（点对点链路上可能为空）
    pub gateway: String,
    pub iface: String,
}

/// 解析 `route -n get default` 的输出。
pub fn parse_route(out: &str) -> Option<Route> {
    let mut gateway = String::new();
    let mut iface = String::new();
    for line in out.lines() {
        let line = line.trim();
        if let Some(v) = line.strip_prefix("gateway:") {
            gateway = v.trim().to_string();
        } else if let Some(v) = line.strip_prefix("interface:") {
            iface = v.trim().to_string();
        }
    }
    (!iface.is_empty()).then_some(Route { gateway, iface })
}

/// 解析 `arp -n <gw>`：`? (172.20.10.1) at aa:bb:cc:dd:ee:ff on en0 ifscope [ethernet]`。
pub fn parse_arp(out: &str) -> Option<String> {
    let rest = out.split(" at ").nth(1)?;
    let mac = rest.split_whitespace().next()?;
    (mac.matches(':').count() == 5).then(|| mac.to_lowercase())
}

/// 解析 `networksetup -listallhardwareports`，返回 (端口名, 设备名)。
pub fn parse_hardware_ports(out: &str) -> Vec<(String, String)> {
    let mut res = Vec::new();
    let mut port = String::new();
    for line in out.lines() {
        if let Some(v) = line.strip_prefix("Hardware Port:") {
            port = v.trim().to_string();
        } else if let Some(v) = line.strip_prefix("Device:") {
            res.push((port.clone(), v.trim().to_string()));
        }
    }
    res
}

/// 解析 ping 输出里每个 `time=xx ms`，取中位数。
pub fn parse_ping_median(out: &str) -> Option<f64> {
    let mut v: Vec<f64> = out
        .lines()
        .filter_map(|l| {
            let rest = l.split("time=").nth(1)?;
            rest.split_whitespace().next()?.trim_end_matches("ms").parse::<f64>().ok()
        })
        .collect();
    if v.is_empty() {
        return None;
    }
    v.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let n = v.len();
    Some(if n % 2 == 1 { v[n / 2] } else { (v[n / 2 - 1] + v[n / 2]) / 2.0 })
}

async fn run(cmd: &str, args: &[&str]) -> Option<String> {
    let fut = Command::new(cmd).args(args).kill_on_drop(true).output();
    let out = tokio::time::timeout(Duration::from_secs(5), fut).await.ok()?.ok()?;
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

pub async fn default_route() -> Option<Route> {
    parse_route(&run("/sbin/route", &["-n", "get", "default"]).await?)
}

pub async fn gateway_mac(gateway: &str) -> Option<String> {
    if gateway.is_empty() {
        return None;
    }
    parse_arp(&run("/usr/sbin/arp", &["-n", gateway]).await?)
}

pub async fn hardware_ports() -> Vec<(String, String)> {
    match run("/usr/sbin/networksetup", &["-listallhardwareports"]).await {
        Some(o) => parse_hardware_ports(&o),
        None => Vec::new(),
    }
}

pub fn if_index(name: &str) -> u32 {
    std::ffi::CString::new(name).map(|c| unsafe { libc::if_nametoindex(c.as_ptr()) }).unwrap_or(0)
}

/// 把 socket 绑定到网卡；idx = 0 表示不绑定。
#[cfg(target_os = "macos")]
fn bind_if(fd: i32, v6: bool, idx: u32) -> io::Result<()> {
    if idx == 0 {
        return Ok(());
    }
    // 取自 <netinet/in.h> / <netinet6/in6.h>：IP_BOUND_IF = 25，IPV6_BOUND_IF = 125
    let (level, opt) = if v6 { (libc::IPPROTO_IPV6, 125) } else { (libc::IPPROTO_IP, 25) };
    let r = unsafe { libc::setsockopt(fd, level, opt, &idx as *const u32 as *const libc::c_void, std::mem::size_of::<u32>() as libc::socklen_t) };
    if r == 0 { Ok(()) } else { Err(io::Error::last_os_error()) }
}

#[cfg(not(target_os = "macos"))]
fn bind_if(_fd: i32, _v6: bool, _idx: u32) -> io::Result<()> {
    Ok(())
}

pub async fn tcp_connect_bound(addr: SocketAddr, idx: u32) -> io::Result<TcpStream> {
    let sock = if addr.is_ipv6() { TcpSocket::new_v6()? } else { TcpSocket::new_v4()? };
    bind_if(sock.as_raw_fd(), addr.is_ipv6(), idx)?;
    sock.connect(addr).await
}

pub fn udp_bound(v6: bool, idx: u32) -> io::Result<UdpSocket> {
    let std_sock = std::net::UdpSocket::bind(if v6 { "[::]:0" } else { "0.0.0.0:0" })?;
    bind_if(std_sock.as_raw_fd(), v6, idx)?;
    std_sock.set_nonblocking(true)?;
    UdpSocket::from_std(std_sock)
}

/// 用 /sbin/ping 测 UDP 类入口（hysteria/tuic/wireguard 没有 TCP 握手可测）。
pub async fn ping_median(iface: &str, ip: &str) -> Option<f64> {
    let mut args = vec!["-c", "3", "-i", "0.2", "-t", "3"];
    if !iface.is_empty() {
        args.extend(["-b", iface]);
    }
    args.push(ip);
    parse_ping_median(&run("/sbin/ping", &args).await?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_route_and_arp() {
        let r = parse_route("   route to: default\n    gateway: 172.20.10.1\n  interface: en0\n").unwrap();
        assert_eq!(r, Route { gateway: "172.20.10.1".into(), iface: "en0".into() });
        assert_eq!(parse_route("nothing"), None);
        assert_eq!(parse_arp("? (172.20.10.1) at AA:bb:cc:dd:ee:0f on en0 ifscope [ethernet]\n").as_deref(), Some("aa:bb:cc:dd:ee:0f"));
        assert_eq!(parse_arp("? (1.2.3.4) at (incomplete) on en0"), None);
    }

    #[test]
    fn parses_ports_and_ping() {
        let p = parse_hardware_ports("Hardware Port: Wi-Fi\nDevice: en0\nEthernet Address: x\n\nHardware Port: USB LAN\nDevice: en5\n");
        assert_eq!(p, vec![("Wi-Fi".to_string(), "en0".to_string()), ("USB LAN".to_string(), "en5".to_string())]);
        let out = "64 bytes from 1.1.1.1: icmp_seq=0 ttl=57 time=12.5 ms\n64 bytes from 1.1.1.1: icmp_seq=1 ttl=57 time=30.0 ms\n64 bytes from 1.1.1.1: icmp_seq=2 ttl=57 time=14.0 ms\n";
        assert_eq!(parse_ping_median(out), Some(14.0));
        assert_eq!(parse_ping_median("timeout"), None);
    }
}
