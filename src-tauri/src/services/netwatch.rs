//! 网络模块（netwatch）：后台持续测「通过 Clash 实际访问各网站」的完整延迟，
//! 并记录本机网络环境（公网 IP + 运营商）、实际入口 IP、出口 IP。
//!
//! 平台相关部分在 netwatch_mac.rs，网络与解析部分在 netwatch_net.rs，这里是调度、存储和命令。
//! 节点名只在内存里用来查 server/port，不写库、不发给前端。

use std::collections::{BTreeSet, HashMap};
use std::net::IpAddr;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{async_runtime::JoinHandle, AppHandle, Emitter, Manager, Runtime, State};
use tokio::sync::Notify;
use tokio::task::JoinSet;

use super::monitor::{self, Level, ModuleStatus, Monitor};
use super::netwatch_net::{self as net, Clash, Conns, Mode, Net, NodeDef};
use super::storage::{self, Db, Paths};

#[cfg(target_os = "macos")]
use super::netwatch_mac as mac;

const MODULE_ID: &str = "netwatch";
const ENTRY_MODULE: &str = "net-entry";
/// 本机网络中断：同一轮里国内外站点全部失败时，只写这一条
const OUTAGE_MODULE: &str = "net-outage";
/// 旧数据里同一轮的时间戳容差
const ROUND_GAP_MS: i64 = 5_000;
const NORMAL_INTERVAL: Duration = Duration::from_secs(60);
const BURST_INTERVAL: Duration = Duration::from_secs(10);
const BURST_DURATION: Duration = Duration::from_secs(120);
const IDENT_INTERVAL: Duration = Duration::from_secs(30 * 60);
/// 入口集合变化时重新识别出口的最短间隔
const IDENT_MIN_GAP: Duration = Duration::from_secs(5 * 60);
const WAKE_WAIT: Duration = Duration::from_secs(20);
const SLOW_FLOOR_MS: f64 = 1500.0;
const HOUR_MS: i64 = 3_600_000;
const NODES_DNS_TTL: Duration = Duration::from_secs(600);
const IPINFO_PER_ROUND: usize = 3;

pub struct Site {
    pub id: &'static str,
    pub name: &'static str,
    pub host: &'static str,
    pub path: &'static str,
    pub domestic: bool,
}

pub const SITES: [Site; 8] = [
    Site { id: "google", name: "Google", host: "www.google.com", path: "/generate_204", domestic: false },
    Site { id: "youtube", name: "YouTube", host: "www.youtube.com", path: "/generate_204", domestic: false },
    Site { id: "github", name: "GitHub", host: "github.com", path: "/", domestic: false },
    Site { id: "x", name: "X", host: "x.com", path: "/", domestic: false },
    Site { id: "telegram", name: "Telegram", host: "web.telegram.org", path: "/", domestic: false },
    Site { id: "wikipedia", name: "维基百科", host: "www.wikipedia.org", path: "/", domestic: false },
    Site { id: "baidu", name: "百度", host: "www.baidu.com", path: "/", domestic: true },
    Site { id: "bilibili", name: "B 站", host: "www.bilibili.com", path: "/", domestic: true },
];

fn site_module(id: &str) -> String {
    format!("net:{id}")
}

// ---------- 配置 ----------

#[derive(Serialize, Deserialize)]
struct Config {
    enabled: bool,
}

fn config_path(paths: &Paths) -> PathBuf {
    paths.config.join("netwatch.json")
}

fn read_enabled(paths: &Paths) -> bool {
    std::fs::read_to_string(config_path(paths))
        .ok()
        .and_then(|s| serde_json::from_str::<Config>(&s).ok())
        .map(|c| c.enabled)
        .unwrap_or(true)
}

fn write_enabled(paths: &Paths, enabled: bool) {
    let _ = std::fs::write(config_path(paths), serde_json::to_string(&Config { enabled }).unwrap_or_default());
}

// ---------- 内存状态 ----------

#[derive(Clone, Default, Serialize)]
struct ClashInfo {
    running: bool,
    mode: Option<String>,
    tun: bool,
}

#[derive(Clone, Default)]
struct Ident {
    local_ip: Option<String>,
    isp: Option<String>,
    region: Option<String>,
    exit_ip: Option<String>,
    exit_org: Option<String>,
    exit_region: Option<String>,
}

#[derive(Clone)]
struct EntryMem {
    ip: String,
    port: u16,
    latency_ms: Option<f64>,
}

#[derive(Default)]
struct Mem {
    clash: ClashInfo,
    burst: bool,
    env_id: Option<i64>,
    ident: Option<Ident>,
    entries: Vec<EntryMem>,
    last_round_ts: i64,
    nodes: Option<(SystemTime, Arc<HashMap<String, NodeDef>>)>,
    dns_cache: HashMap<String, (IpAddr, Instant)>,
}

#[derive(Default)]
pub struct NetWatch {
    task: Mutex<Option<JoinHandle<()>>>,
    notify: Arc<Notify>,
    once_running: Arc<AtomicBool>,
    /// 一轮测试正在进行（立即测试在此期间忽略）
    round_running: Arc<AtomicBool>,
    enabled: AtomicBool,
    mem: Mutex<Mem>,
}

/// 启动后台任务（enabled 才跑）。
pub fn start<R: Runtime>(app: &AppHandle<R>) {
    let paths = app.state::<Paths>();
    let nw = app.state::<NetWatch>();
    let enabled = read_enabled(&paths);
    nw.enabled.store(enabled, Ordering::Relaxed);
    if enabled {
        spawn_task(app);
    }
}

fn spawn_task<R: Runtime>(app: &AppHandle<R>) {
    let nw = app.state::<NetWatch>();
    let mut t = nw.task.lock().unwrap();
    if t.is_some() {
        return;
    }
    let a = app.clone();
    *t = Some(tauri::async_runtime::spawn(async move { run(a, false).await }));
}

/// 停掉任务（清除数据前用）。
pub fn stop_all<R: Runtime>(app: &AppHandle<R>) {
    let nw = app.state::<NetWatch>();
    if let Some(h) = nw.task.lock().unwrap().take() {
        h.abort();
    }
    *nw.mem.lock().unwrap() = Mem::default();
}

// ---------- 调度 ----------

struct Ctx {
    fp: Option<String>,
    last_ident_at: Option<Instant>,
    burst_until: Option<Instant>,
    last_end_wall: Option<i64>,
    last_snap: Option<(SnapKey, i64)>,
}

#[derive(Clone, PartialEq)]
struct SnapKey {
    env_id: Option<i64>,
    iface: String,
    local_ip: Option<String>,
    exit_ip: Option<String>,
    entries: Vec<String>,
}

async fn run<R: Runtime>(app: AppHandle<R>, once: bool) {
    let mut ctx = Ctx { fp: None, last_ident_at: None, burst_until: None, last_end_wall: None, last_snap: None };
    let notify = app.state::<NetWatch>().notify.clone();
    let mut interval = NORMAL_INTERVAL;
    loop {
        round(&app, &mut ctx, interval).await;
        if once {
            return;
        }
        interval = if ctx.burst_until.map(|t| t > Instant::now()).unwrap_or(false) { BURST_INTERVAL } else { NORMAL_INTERVAL };
        tokio::select! {
            _ = tokio::time::sleep(interval) => {}
            _ = notify.notified() => {}
        }
    }
}

fn home_dir() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_default()
}

#[derive(Clone)]
struct EntryRes {
    /// "ip:port" | "direct" | "none"
    key: String,
    ip: Option<IpAddr>,
    port: u16,
    udp: bool,
}

/// 一轮进行中的标记，任务被取消时也会随 future 一起释放
struct RoundGuard(Arc<AtomicBool>);

impl Drop for RoundGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// 本机断网判定：国内站全部失败且海外站也全部失败。入参为 (是否国内站, 是否成功)。
pub fn round_is_outage(results: &[(bool, bool)]) -> bool {
    let dom: Vec<_> = results.iter().filter(|r| r.0).collect();
    let ovs: Vec<_> = results.iter().filter(|r| !r.0).collect();
    !dom.is_empty() && !ovs.is_empty() && dom.iter().all(|r| !r.1) && ovs.iter().all(|r| !r.1)
}

async fn round<R: Runtime>(app: &AppHandle<R>, ctx: &mut Ctx, expected: Duration) {
    let nw = app.state::<NetWatch>();
    nw.round_running.store(true, Ordering::SeqCst);
    let _guard = RoundGuard(nw.round_running.clone());
    let wall = storage::now_ms();

    // 睡眠/唤醒：两轮间隔的墙钟时间 > 2× 预期，视为刚唤醒，等 20 秒再测，且这一轮不写失败
    let mut just_woke = false;
    if let Some(prev) = ctx.last_end_wall {
        if (wall - prev) as u128 > expected.as_millis() * 2 {
            just_woke = true;
            tokio::time::sleep(WAKE_WAIT).await;
        }
    }
    let burst_active = ctx.burst_until.map(|t| t > Instant::now()).unwrap_or(false);
    if !burst_active {
        ctx.burst_until = None;
    }

    // 1. 网络环境：默认路由 + 网关 MAC
    #[cfg(target_os = "macos")]
    let route = mac::default_route().await;
    #[cfg(not(target_os = "macos"))]
    let route: Option<()> = None;
    #[cfg(target_os = "macos")]
    let (net, fp, gateway) = match &route {
        Some(r) => {
            let m = mac::gateway_mac(&r.gateway).await;
            let fp = match m {
                Some(m) => format!("{m}@{}", r.iface),
                None => format!("gw:{}@{}", r.gateway, r.iface),
            };
            (Net { idx: mac::if_index(&r.iface), iface: r.iface.clone() }, Some(fp), r.gateway.clone())
        }
        None => (Net::default(), None, String::new()),
    };
    #[cfg(not(target_os = "macos"))]
    let (net, fp, gateway): (Net, Option<String>, String) = {
        let _ = route;
        (Net::default(), None, String::new())
    };

    #[cfg(unix)]
    let uid = unsafe { libc::getuid() };
    #[cfg(not(unix))]
    let uid: u32 = 0;
    let clash = net::detect_clash(&home_dir(), uid).await;
    {
        let mut mem = nw.mem.lock().unwrap();
        mem.clash = ClashInfo { running: clash.is_some(), mode: clash.as_ref().map(|c| c.mode.clone()), tun: clash.as_ref().map(|c| c.tun).unwrap_or(false) };
    }

    let fp_changed = fp != ctx.fp;
    let ident_due = ctx.last_ident_at.map(|t| t.elapsed() >= IDENT_INTERVAL).unwrap_or(true);
    if fp_changed || ident_due {
        ctx.fp = fp.clone();
        refresh_ident(app, ctx, &net, fp.as_deref(), &gateway, clash.as_ref()).await;
    }
    let env_id = nw.mem.lock().unwrap().env_id;

    // 2. 站点：每个站测完立刻查入口并推送 netwatch-site
    let mode = match &clash {
        Some(c) if c.proxy_port > 0 => Mode::Proxy(c.proxy_port),
        _ => Mode::Direct,
    };
    let nodes = load_nodes(app).await;
    let round_ts = storage::now_ms();
    let mut set: JoinSet<(usize, net::SiteOut, Option<Box<dyn std::any::Any + Send>>)> = JoinSet::new();
    // 海外站逐个测：XHTTP 等节点会把并发请求合并到同一条连接上，同时测会互相排队、一起返回（数值相同），测不出各站自己的延迟。
    // 国内站直连，照旧并发。
    let overseas_gate = Arc::new(tokio::sync::Semaphore::new(1));
    for (i, s) in SITES.iter().enumerate() {
        let m = match &mode {
            Mode::Proxy(p) => Mode::Proxy(*p),
            Mode::Direct => Mode::Direct,
        };
        let gate = (!s.domestic).then(|| overseas_gate.clone());
        set.spawn(async move {
            let _permit = match &gate {
                Some(g) => g.acquire().await.ok(),
                None => None,
            };
            let (out, keep) = net::test_site(s.host, s.path, &m).await;
            (i, out, keep)
        });
    }
    let mut outs: Vec<Option<net::SiteOut>> = vec![None; SITES.len()];
    let mut entries: Vec<EntryRes> = vec![EntryRes { key: "none".into(), ip: None, port: 0, udp: false }; SITES.len()];
    while let Some(Ok((i, out, keep))) = set.join_next().await {
        let s = &SITES[i];
        // 隧道还开着：查 /connections 取这个站的叶子节点
        let res = match (&mode, &clash) {
            (Mode::Proxy(_), Some(c)) if out.ok => {
                let conns = net::ctl_get(&c.ctl, "/connections").await.ok().map(|b| Conns::parse(&b));
                match conns.as_ref().and_then(|cs| cs.leaf_for(s.host, out.local_port)) {
                    Some(leaf) if leaf.eq_ignore_ascii_case("DIRECT") => EntryRes { key: "direct".into(), ip: None, port: 0, udp: false },
                    Some(leaf) => resolve_entry(app, &nodes, &leaf, &net).await,
                    None => EntryRes { key: "none".into(), ip: None, port: 0, udp: false },
                }
            }
            _ => EntryRes { key: "none".into(), ip: None, port: 0, udp: false },
        };
        drop(keep);
        if !(just_woke && !out.ok) {
            let _ = app.emit(
                "netwatch-site",
                json!({
                    "id": s.id, "ts": round_ts, "ok": out.ok, "total": if out.ok { out.total } else { None }, "tunnel": out.tunnel,
                    "tls": out.tls, "ttfb": out.ttfb, "entry": res.key, "err": out.err,
                }),
            );
        }
        entries[i] = res;
        outs[i] = Some(out);
    }

    // 3. 入口延迟：本轮出现的每个不同入口
    let mut distinct: Vec<EntryRes> = Vec::new();
    for e in &entries {
        if e.ip.is_some() && !distinct.iter().any(|d| d.key == e.key) {
            distinct.push(e.clone());
        }
    }
    let mut lat_set: JoinSet<(usize, Option<f64>)> = JoinSet::new();
    for (i, e) in distinct.iter().enumerate() {
        let (ip, port, udp, n) = (e.ip.unwrap(), e.port, e.udp, net.clone());
        lat_set.spawn(async move { (i, if udp { net::udp_entry_latency(ip, &n).await } else { net::tcp_latency(ip, port, &n).await }) });
    }
    let mut latencies: Vec<Option<f64>> = vec![None; distinct.len()];
    while let Some(Ok((i, l))) = lat_set.join_next().await {
        latencies[i] = l;
    }

    // 4. 写库、更新内存、发事件
    let now = storage::now_ms();
    let outage = !just_woke && round_is_outage(&SITES.iter().zip(&outs).map(|(s, o)| (s.domestic, o.as_ref().map(|o| o.ok).unwrap_or(false))).collect::<Vec<_>>());
    let (status, env_name) = {
        let db = app.state::<Db>();
        let conn = db.0.lock().unwrap();

        // 异常判断要用本轮写入之前的近 1 小时中位数
        let mut anomaly = false;
        let mut overseas_ok: Vec<f64> = Vec::new();
        let mut overseas_fail = 0;
        for (i, s) in SITES.iter().enumerate() {
            if s.domestic {
                continue;
            }
            let out = outs[i].as_ref().unwrap();
            match (out.ok, out.total) {
                (true, Some(t)) => {
                    overseas_ok.push(t);
                    let thr = monitor::median_last_hour(&conn, &site_module(s.id), now).map(|m| (m * 3.0).max(SLOW_FLOOR_MS)).unwrap_or(SLOW_FLOOR_MS);
                    if t > thr {
                        anomaly = true;
                    }
                }
                _ => {
                    overseas_fail += 1;
                    anomaly = true;
                }
            }
        }

        let _ = conn.execute_batch("BEGIN");
        if outage {
            // 本机网络中断：不写 8 条站点失败，只记一条
            let _ = conn.execute(
                "INSERT INTO samples_raw(module_id, ts, value, ok, info) VALUES (?1, ?2, NULL, 0, ?3)",
                params![OUTAGE_MODULE, round_ts, json!({ "env": env_id }).to_string()],
            );
        }
        for (i, s) in SITES.iter().enumerate() {
            let out = outs[i].as_ref().unwrap();
            if outage || (!out.ok && just_woke) {
                continue;
            }
            let info = json!({
                "tunnel": out.tunnel.map(|v| v.round()), "tls": out.tls.map(|v| v.round()), "ttfb": out.ttfb.map(|v| v.round()),
                "entry": entries[i].key, "env": env_id, "err": out.err,
            });
            let _ = conn.execute(
                "INSERT INTO samples_raw(module_id, ts, value, ok, info) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![site_module(s.id), round_ts, if out.ok { out.total } else { None }, out.ok as i64, info.to_string()],
            );
        }
        for (e, lat) in distinct.iter().zip(&latencies) {
            if just_woke && lat.is_none() {
                continue;
            }
            let info = json!({ "ip": e.ip.map(|i| i.to_string()), "port": e.port, "env": env_id });
            let _ = conn.execute(
                "INSERT INTO samples_raw(module_id, ts, value, ok, info) VALUES (?1, ?2, ?3, ?4, ?5)",
                params![ENTRY_MODULE, round_ts, lat, lat.is_some() as i64, info.to_string()],
            );
        }
        let _ = conn.execute_batch("COMMIT");

        // 入口按使用站点数排序，写入内存
        let mut mem_entries: Vec<(usize, EntryMem)> = distinct
            .iter()
            .zip(&latencies)
            .map(|(e, l)| (entries.iter().filter(|x| x.key == e.key).count(), EntryMem { ip: e.ip.unwrap().to_string(), port: e.port, latency_ms: *l }))
            .collect();
        mem_entries.sort_by(|a, b| b.0.cmp(&a.0));
        let entry_list: Vec<EntryMem> = mem_entries.into_iter().map(|x| x.1).collect();

        // 快照：字段有变化或满 30 分钟才写
        let ident = nw.mem.lock().unwrap().ident.clone().unwrap_or_default();
        let mut keys: Vec<String> = entry_list.iter().map(|e| format!("{}:{}", e.ip, e.port)).collect();
        keys.sort();
        let key = SnapKey { env_id, iface: net.iface.clone(), local_ip: ident.local_ip.clone(), exit_ip: ident.exit_ip.clone(), entries: keys };
        let write = match &ctx.last_snap {
            Some((k, ts)) => *k != key || now - *ts >= IDENT_INTERVAL.as_millis() as i64,
            None => true,
        };
        if write {
            let _ = conn.execute(
                "INSERT INTO net_snapshots(ts, env_id, iface, local_ip, isp, region, exit_ip, exit_org, exit_region, entries) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
                params![now, env_id, net.iface, ident.local_ip, ident.isp, ident.region, ident.exit_ip, ident.exit_org, ident.exit_region, serde_json::to_string(&key.entries).unwrap_or_default()],
            );
            ctx.last_snap = Some((key.clone(), now));
        }

        // 异常加密
        if anomaly && !just_woke && ctx.burst_until.is_none() {
            ctx.burst_until = Some(Instant::now() + BURST_DURATION);
        }

        let mut mem = nw.mem.lock().unwrap();
        mem.entries = entry_list;
        mem.last_round_ts = now;
        mem.burst = ctx.burst_until.is_some();
        let dns_old: Vec<String> = mem.dns_cache.iter().filter(|(_, v)| v.1.elapsed() > NODES_DNS_TTL).map(|(k, _)| k.clone()).collect();
        for k in dns_old {
            mem.dns_cache.remove(&k);
        }
        drop(mem);

        let level = if overseas_ok.is_empty() {
            Level::Fail
        } else if anomaly {
            Level::Warn
        } else {
            Level::Ok
        };
        let med = net::median(&mut overseas_ok);
        let _ = overseas_fail;
        let env_name = env_id.and_then(|id| conn.query_row("SELECT name FROM net_envs WHERE id = ?1", [id], |r| r.get::<_, String>(0)).ok());
        ((level, med), env_name)
    };

    // 新入口 IP 首次出现：经代理查归属（失败的一小时后再试）
    if let Some(c) = &clash {
        lookup_ip_info(app, c, &distinct).await;
    }

    // 入口集合变化后重新识别出口（至少间隔 5 分钟）
    let entries_changed = ctx.last_snap.as_ref().map(|(_, ts)| *ts == now).unwrap_or(false) && !fp_changed && !ident_due;
    if entries_changed && ctx.last_ident_at.map(|t| t.elapsed() >= IDENT_MIN_GAP).unwrap_or(true) {
        refresh_ident(app, ctx, &net, fp.as_deref(), &gateway, clash.as_ref()).await;
    }

    if !just_woke {
        let (level, med) = status;
        let detail = format!(
            "{} · {}",
            env_name.unwrap_or_else(|| "未知网络".into()),
            match med {
                Some(m) => format!("中位 {} ms", m.round()),
                None if outage => "本机网络中断".into(),
                None => "无法访问".into(),
            }
        );
        let st = ModuleStatus { module_id: MODULE_ID.into(), status: level, value: med, ts: now, detail };
        app.state::<Monitor>().latest.lock().unwrap().insert(MODULE_ID.into(), st.clone());
        let _ = app.emit("module-status", st);
    }
    ctx.last_end_wall = Some(storage::now_ms());
    let _ = app.emit("netwatch-update", ());
}

// ---------- 节点 / 入口解析 ----------

async fn load_nodes<R: Runtime>(app: &AppHandle<R>) -> Arc<HashMap<String, NodeDef>> {
    // 节点来自主配置的 proxies 和各 proxy-providers 的本地文件（如订阅里的 HY2 节点）
    let path = net::clash_verge_yaml(&home_dir());
    let base = path.parent().map(|p| p.to_path_buf()).unwrap_or_default();
    let mtime_of = |p: &std::path::Path| std::fs::metadata(p).and_then(|m| m.modified()).ok();
    let Some(main_mt) = mtime_of(&path) else { return Arc::new(HashMap::new()) };
    let providers = std::fs::read_to_string(&path).map(|t| net::provider_paths(&t, &base)).unwrap_or_default();
    let mtime = providers.iter().filter_map(|p| mtime_of(p)).fold(main_mt, |a, b| a.max(b));
    let nw = app.state::<NetWatch>();
    if let Some((cached, map)) = &nw.mem.lock().unwrap().nodes {
        if *cached == mtime {
            return map.clone();
        }
    }
    let parsed = tokio::task::spawn_blocking(move || {
        let mut all = HashMap::new();
        for p in providers.iter().chain(std::iter::once(&path)) {
            if let Ok(t) = std::fs::read_to_string(p) {
                all.extend(net::parse_nodes(&t));
            }
        }
        all
    })
    .await
    .unwrap_or_default();
    let map = Arc::new(parsed);
    nw.mem.lock().unwrap().nodes = Some((mtime, map.clone()));
    map
}

async fn resolve_entry<R: Runtime>(app: &AppHandle<R>, nodes: &HashMap<String, NodeDef>, leaf: &str, net: &Net) -> EntryRes {
    let none = EntryRes { key: "none".into(), ip: None, port: 0, udp: false };
    let Some(def) = nodes.get(leaf) else { return none };
    let nw = app.state::<NetWatch>();
    let cached = nw.mem.lock().unwrap().dns_cache.get(&def.server).filter(|v| v.1.elapsed() < NODES_DNS_TTL).map(|v| v.0);
    let ip = match cached {
        Some(ip) => ip,
        None => match net::resolve_bound(&def.server, net).await.ok().and_then(|v| v.into_iter().next()) {
            Some(ip) => {
                nw.mem.lock().unwrap().dns_cache.insert(def.server.clone(), (ip, Instant::now()));
                ip
            }
            None => return none,
        },
    };
    EntryRes { key: std::net::SocketAddr::new(ip, def.port).to_string(), ip: Some(ip), port: def.port, udp: def.is_udp() }
}

// ---------- 环境识别 ----------

fn proxy_client(clash: Option<&Clash>) -> reqwest::Client {
    let mut b = reqwest::Client::builder().timeout(Duration::from_secs(8)).user_agent(concat!("gongjutai/", env!("CARGO_PKG_VERSION")));
    if let Some(c) = clash.filter(|c| c.proxy_port > 0) {
        if let Ok(p) = reqwest::Proxy::all(format!("http://127.0.0.1:{}", c.proxy_port)) {
            b = b.proxy(p);
        }
    }
    b.build().unwrap_or_else(|_| reqwest::Client::new())
}

/// 默认名 = 「中国电信 · 金华」：运营商全称 + 城市。接入方式（Wi-Fi/有线/热点）由界面单独显示，不放进名字。
pub fn default_env_name(city: &str, isp: &str, _kind: &str) -> String {
    let carrier = match isp {
        "电信" => "中国电信".to_string(),
        "移动" => "中国移动".to_string(),
        "联通" => "中国联通".to_string(),
        "广电" => "中国广电".to_string(),
        "" => String::new(),
        other => other.to_string(),
    };
    match (carrier.is_empty(), city.is_empty()) {
        (false, false) => format!("{carrier} · {city}"),
        (false, true) => carrier,
        (true, false) => city.to_string(),
        (true, true) => "未知网络".to_string(),
    }
}

/// 旧版默认名（「金华电信 Wi-Fi」），用来识别用户没改过名的环境并升级成新默认名
fn legacy_env_name(city: &str, isp: &str, kind: &str) -> String {
    let label = match kind {
        "wifi" => "Wi-Fi",
        "ethernet" => "有线",
        "hotspot" => "iPhone 热点",
        _ => "网络",
    };
    let prefix = format!("{city}{isp}");
    if prefix.is_empty() { label.to_string() } else { format!("{prefix} {label}") }
}

/// ipip 的 location：[国家, 省, 市, 区, 运营商]
fn parse_ipip(body: &str) -> Option<(String, String, String, String)> {
    let v: Value = serde_json::from_str(body).ok()?;
    if v.get("ret").and_then(|x| x.as_str()) != Some("ok") {
        return None;
    }
    let ip = v.pointer("/data/ip")?.as_str()?.to_string();
    let loc: Vec<String> = v.pointer("/data/location")?.as_array()?.iter().map(|x| x.as_str().unwrap_or("").to_string()).collect();
    let g = |i: usize| loc.get(i).cloned().unwrap_or_default();
    let city = if !g(2).is_empty() { g(2) } else if !g(1).is_empty() { g(1) } else { g(0) };
    let region = [g(0), g(1), g(2)].into_iter().filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
    Some((ip, g(4), region, city))
}

async fn refresh_ident<R: Runtime>(app: &AppHandle<R>, ctx: &mut Ctx, net: &Net, fp: Option<&str>, gateway: &str, clash: Option<&Clash>) {
    ctx.last_ident_at = Some(Instant::now());
    let nw = app.state::<NetWatch>();

    // 本机公网 IP + 运营商：绑定网卡 + 自查 DNS，绕开 TUN
    let local = net::https_get_bound("myip.ipip.net", "/json", net).await.ok().and_then(|b| parse_ipip(&b));
    // 出口 IP：经代理
    let exit: Option<Value> = async {
        let r = proxy_client(clash).get("https://ipinfo.io/json").send().await.ok()?;
        r.json::<Value>().await.ok()
    }
    .await;

    let mut ident = nw.mem.lock().unwrap().ident.clone().unwrap_or_default();
    let mut city = String::new();
    if let Some((ip, isp, region, c)) = &local {
        ident.local_ip = Some(ip.clone());
        ident.isp = Some(isp.clone()).filter(|s| !s.is_empty());
        ident.region = Some(region.clone()).filter(|s| !s.is_empty());
        city = c.clone();
    }
    if let Some(v) = &exit {
        let s = |k: &str| v.get(k).and_then(|x| x.as_str()).map(String::from).filter(|s| !s.is_empty());
        ident.exit_ip = s("ip");
        ident.exit_org = s("org");
        ident.exit_region = Some([s("city"), s("country")].into_iter().flatten().collect::<Vec<_>>().join(", ")).filter(|s| !s.is_empty());
    }

    // 环境：按指纹找或新建
    let mut env_id = None;
    if let Some(fp) = fp {
        let kind = env_kind(net, gateway).await;
        let now = storage::now_ms();
        let db = app.state::<Db>();
        let conn = db.0.lock().unwrap();
        env_id = upsert_env(&conn, fp, &kind, ident.isp.as_deref(), ident.region.as_deref(), &city, now);
    }
    let mut mem = nw.mem.lock().unwrap();
    mem.ident = Some(ident);
    mem.env_id = env_id;
}

async fn env_kind(net: &Net, gateway: &str) -> String {
    if gateway == "172.20.10.1" {
        return "hotspot".into();
    }
    #[cfg(target_os = "macos")]
    {
        for (port, dev) in mac::hardware_ports().await {
            if dev == net.iface {
                let p = port.to_lowercase();
                return if p.contains("wi-fi") || p.contains("wifi") || p.contains("airport") {
                    "wifi"
                } else if p.contains("ethernet") || p.contains("lan") || p.contains("thunderbolt") {
                    "ethernet"
                } else {
                    "other"
                }
                .into();
            }
        }
    }
    let _ = net;
    "other".into()
}

/// 按指纹找环境并刷新最后出现时间；没有就新建。已有环境此前没拿到运营商，这次拿到了就补上名字。
pub fn upsert_env(conn: &Connection, fp: &str, kind: &str, isp: Option<&str>, region: Option<&str>, city: &str, now: i64) -> Option<i64> {
    let row: Option<(i64, String, String, Option<String>)> = conn
        .query_row("SELECT id, name, kind, isp FROM net_envs WHERE fingerprint = ?1", [fp], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .optional()
        .ok()?;
    match row {
        Some((id, name, old_kind, old_isp)) => {
            let _ = conn.execute("UPDATE net_envs SET last_seen_ts = ?1 WHERE id = ?2", params![now, id]);
            // 没改过名的旧默认名升级为新格式
            if let Some(i) = isp {
                if name == legacy_env_name(city, i, &old_kind) {
                    let _ = conn.execute("UPDATE net_envs SET name = ?1 WHERE id = ?2", params![default_env_name(city, i, &old_kind), id]);
                }
            }
            if old_isp.is_none() && isp.is_some() && (name == default_env_name("", "", &old_kind) || name == legacy_env_name("", "", &old_kind)) {
                let _ = conn.execute(
                    "UPDATE net_envs SET isp = ?1, region = ?2, name = ?3 WHERE id = ?4",
                    params![isp, region, default_env_name(city, isp.unwrap_or(""), &old_kind), id],
                );
            }
            Some(id)
        }
        None => {
            let name = default_env_name(city, isp.unwrap_or(""), kind);
            conn.execute(
                "INSERT INTO net_envs(fingerprint, name, kind, isp, region, created_ts, last_seen_ts) VALUES (?1,?2,?3,?4,?5,?6,?6)",
                params![fp, name, kind, isp, region, now],
            )
            .ok()?;
            Some(conn.last_insert_rowid())
        }
    }
}

async fn lookup_ip_info<R: Runtime>(app: &AppHandle<R>, clash: &Clash, distinct: &[EntryRes]) {
    let now = storage::now_ms();
    let todo: Vec<String> = {
        let db = app.state::<Db>();
        let conn = db.0.lock().unwrap();
        distinct
            .iter()
            .filter_map(|e| e.ip.map(|i| i.to_string()))
            .filter(|ip| {
                let row: Option<(Option<String>, i64)> =
                    conn.query_row("SELECT org, ts FROM net_ip_info WHERE ip = ?1", [ip], |r| Ok((r.get(0)?, r.get(1)?))).optional().ok().flatten();
                match row {
                    None => true,
                    Some((org, ts)) => org.is_none() && now - ts > HOUR_MS,
                }
            })
            .take(IPINFO_PER_ROUND)
            .collect()
    };
    for ip in todo {
        let v: Option<Value> = async {
            let r = proxy_client(Some(clash)).get(format!("https://ipinfo.io/{ip}/json")).send().await.ok()?;
            r.json::<Value>().await.ok()
        }
        .await;
        let org = v.as_ref().and_then(|v| v.get("org")).and_then(|x| x.as_str()).map(String::from);
        let region = v.as_ref().map(|v| {
            ["city", "country"].iter().filter_map(|k| v.get(*k).and_then(|x| x.as_str())).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(", ")
        });
        let db = app.state::<Db>();
        let conn = db.0.lock().unwrap();
        let _ = conn.execute(
            "INSERT INTO net_ip_info(ip, org, region, ts) VALUES (?1,?2,?3,?4)
             ON CONFLICT(ip) DO UPDATE SET org = excluded.org, region = excluded.region, ts = excluded.ts",
            params![ip, org, region, now],
        );
    }
}

// ---------- 查询（命令用，纯同步，便于测试） ----------

fn series_1h(conn: &Connection, module: &str, now: i64) -> Vec<(i64, Option<f64>, bool)> {
    let Ok(mut st) = conn.prepare_cached("SELECT ts, value, ok FROM samples_raw WHERE module_id = ?1 AND ts >= ?2 ORDER BY ts") else { return vec![] };
    st.query_map(params![module, now - HOUR_MS], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<f64>>(1)?, r.get::<_, i64>(2)? == 1)))
        .map(|it| it.flatten().collect())
        .unwrap_or_default()
}

fn ip_info(conn: &Connection, ip: &str) -> (Option<String>, Option<String>) {
    conn.query_row("SELECT org, region FROM net_ip_info WHERE ip = ?1", [ip], |r| Ok((r.get(0)?, r.get(1)?))).unwrap_or((None, None))
}

fn overview(conn: &Connection, mem: &Mem, enabled: bool, now: i64) -> Value {
    let snap: Option<(i64, Option<i64>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>, Option<String>)> = conn
        .query_row(
            "SELECT ts, env_id, local_ip, isp, region, exit_ip, exit_org, exit_region, entries FROM net_snapshots ORDER BY ts DESC LIMIT 1",
            [],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?, r.get(8)?)),
        )
        .optional()
        .ok()
        .flatten();

    let env_id = mem.env_id.or_else(|| snap.as_ref().and_then(|s| s.1));
    let env = env_id.and_then(|id| {
        let (name, kind): (String, String) = conn.query_row("SELECT name, kind FROM net_envs WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).ok()?;
        // 当前环境的起点：最近一次「别的环境」之后的第一条快照
        let since: Option<i64> = conn
            .query_row(
                "SELECT MIN(ts) FROM net_snapshots WHERE env_id = ?1 AND ts > COALESCE((SELECT MAX(ts) FROM net_snapshots WHERE env_id != ?1), 0)",
                [id],
                |r| r.get(0),
            )
            .ok()
            .flatten();
        Some(json!({ "id": id, "name": name, "kind": kind, "since_ts": since.unwrap_or(now) }))
    });

    let local = match (&mem.ident, &snap) {
        (Some(i), _) if i.local_ip.is_some() => Some(json!({ "ip": i.local_ip, "isp": i.isp, "region": i.region })),
        (_, Some(s)) if s.2.is_some() => Some(json!({ "ip": s.2, "isp": s.3, "region": s.4 })),
        _ => None,
    };
    let exit = match (&mem.ident, &snap) {
        (Some(i), _) if i.exit_ip.is_some() => Some(json!({ "ip": i.exit_ip, "org": i.exit_org, "region": i.exit_region })),
        (_, Some(s)) if s.5.is_some() => Some(json!({ "ip": s.5, "org": s.6, "region": s.7 })),
        _ => None,
    };

    let entry_json = |ip: &str, port: u16, lat: Option<f64>| {
        let (org, region) = ip_info(conn, ip);
        json!({ "ip": ip, "port": port, "org": org, "region": region, "latency_ms": lat })
    };
    let entries: Vec<Value> = if !mem.entries.is_empty() {
        mem.entries.iter().map(|e| entry_json(&e.ip, e.port, e.latency_ms)).collect()
    } else if let Some(Some(list)) = snap.as_ref().map(|s| s.8.as_ref().and_then(|t| serde_json::from_str::<Vec<String>>(t).ok())) {
        list.iter()
            .filter_map(|k| k.rsplit_once(':').map(|(ip, port)| (ip.trim_matches(|c| c == '[' || c == ']').to_string(), port.parse().unwrap_or(0))))
            .map(|(ip, port)| entry_json(&ip, port, None))
            .collect()
    } else {
        vec![]
    };

    // 中断轮（含旧数据里 8 站同时失败的轮）：不计失败，最近一次显示为「本机网络中断」
    let outage = outage_ts(conn, now - HOUR_MS);
    let last_outage: Option<i64> = conn.query_row("SELECT MAX(ts) FROM samples_raw WHERE module_id = ?1", [OUTAGE_MODULE], |r| r.get(0)).ok().flatten();
    let sites: Vec<Value> = SITES
        .iter()
        .map(|s| {
            let module = site_module(s.id);
            let series: Vec<_> = series_1h(conn, &module, now).into_iter().filter(|p| !outage.contains(&p.0)).collect();
            let mut vals: Vec<f64> = series.iter().filter(|p| p.2).filter_map(|p| p.1).collect();
            let min = vals.iter().cloned().fold(None, |a: Option<f64>, v| Some(a.map_or(v, |x| x.min(v))));
            let max = vals.iter().cloned().fold(None, |a: Option<f64>, v| Some(a.map_or(v, |x| x.max(v))));
            let median = net::median(&mut vals);
            let fails = series.iter().filter(|p| !p.2).count();
            let last = conn
                .query_row("SELECT ts, value, ok, info FROM samples_raw WHERE module_id = ?1 ORDER BY ts DESC LIMIT 1", [&module], |r| {
                    Ok((r.get::<_, i64>(0)?, r.get::<_, Option<f64>>(1)?, r.get::<_, i64>(2)?, r.get::<_, Option<String>>(3)?))
                })
                .optional()
                .ok()
                .flatten()
                .map(|(ts, value, ok, info)| {
                    let i: Value = info.and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
                    json!({ "ts": ts, "ok": ok == 1, "total": value, "tunnel": i["tunnel"], "tls": i["tls"], "ttfb": i["ttfb"], "entry": i["entry"], "err": i["err"] })
                });
            let last = match (last, last_outage) {
                (Some(l), Some(o)) if o > l["ts"].as_i64().unwrap_or(0) => Some(json!({ "ts": o, "ok": false, "total": null, "tunnel": null, "tls": null, "ttfb": null, "entry": null, "err": "本机网络中断" })),
                (None, Some(o)) => Some(json!({ "ts": o, "ok": false, "total": null, "tunnel": null, "tls": null, "ttfb": null, "entry": null, "err": "本机网络中断" })),
                (Some(l), _) if !l["ok"].as_bool().unwrap_or(true) && outage.contains(&l["ts"].as_i64().unwrap_or(0)) => {
                    let mut l = l;
                    l["err"] = json!("本机网络中断");
                    Some(l)
                }
                (l, _) => l,
            };
            json!({
                "id": s.id, "name": s.name, "domestic": s.domestic, "last": last, "median_1h": median, "min_1h": min, "max_1h": max, "fails_1h": fails,
                "series_1h": series.iter().map(|p| json!({ "ts": p.0, "value": p.1 })).collect::<Vec<_>>(),
            })
        })
        .collect();

    json!({
        "enabled": enabled, "clash": mem.clash, "burst": mem.burst, "env": env, "local": local, "entries": entries, "exit": exit,
        "sites": sites, "last_round_ts": mem.last_round_ts,
    })
}

/// 中断轮的时间戳集合：net-outage 记录，加上旧数据里「同一轮 8 站全部失败」（时间戳相差 <5 秒视为同一轮）。
pub fn outage_ts(conn: &Connection, since: i64) -> BTreeSet<i64> {
    let mut set = BTreeSet::new();
    if let Ok(mut st) = conn.prepare_cached("SELECT ts FROM samples_raw WHERE module_id = ?1 AND ts >= ?2") {
        if let Ok(rows) = st.query_map(params![OUTAGE_MODULE, since], |r| r.get::<_, i64>(0)) {
            set.extend(rows.flatten());
        }
    }
    // 旧数据：按时间聚成「轮」，一轮里站点都失败且覆盖全部站点
    let mut rows: Vec<(i64, String, bool)> = Vec::new();
    if let Ok(mut st) = conn.prepare_cached("SELECT ts, module_id, ok FROM samples_raw WHERE module_id LIKE 'net:%' AND ts >= ?1 ORDER BY ts") {
        if let Ok(it) = st.query_map([since], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)? == 1))) {
            rows.extend(it.flatten());
        }
    }
    let mut i = 0;
    while i < rows.len() {
        let mut j = i + 1;
        while j < rows.len() && rows[j].0 - rows[j - 1].0 < ROUND_GAP_MS {
            j += 1;
        }
        let round = &rows[i..j];
        let all_fail = round.iter().all(|r| !r.2);
        let sites: BTreeSet<&str> = round.iter().map(|r| r.1.as_str()).collect();
        if all_fail && sites.len() >= SITES.len() {
            set.extend(round.iter().map(|r| r.0));
        }
        i = j;
    }
    set
}

/// 时间轴一条线上某个桶的累加器
#[derive(Default, Clone)]
struct Bucket {
    vals: Vec<f64>,
    fail: bool,
    has: bool,
}

impl Bucket {
    fn add(&mut self, value: Option<f64>, ok: bool) {
        self.has = true;
        if !ok {
            self.fail = true;
        }
        if let Some(v) = value {
            self.vals.push(v);
        }
    }
}

/// 状态码：0 无数据 1 正常 2 失败 3 本机中断
pub const ST_NONE: u8 = 0;
pub const ST_OK: u8 = 1;
pub const ST_FAIL: u8 = 2;
pub const ST_OUTAGE: u8 = 3;

/// 把一条线的桶转成 (数值, 状态)。entry=true 取均值，否则取中位。
fn finish_line(buckets: Vec<Bucket>, outage: &[bool], entry: bool) -> (Vec<Option<f64>>, Vec<u8>) {
    let mut lines = Vec::with_capacity(buckets.len());
    let mut states = Vec::with_capacity(buckets.len());
    for (mut b, out) in buckets.into_iter().zip(outage) {
        if *out {
            lines.push(None);
            states.push(ST_OUTAGE);
            continue;
        }
        let v = if entry && !b.vals.is_empty() { Some(b.vals.iter().sum::<f64>() / b.vals.len() as f64) } else { net::median(&mut b.vals) };
        lines.push(v);
        states.push(if b.fail { ST_FAIL } else if b.has { ST_OK } else { ST_NONE });
    }
    (lines, states)
}

fn line_summary(values: &[Option<f64>], states: &[u8]) -> Value {
    let counted = states.iter().filter(|s| **s == ST_OK || **s == ST_FAIL).count();
    let failed = states.iter().filter(|s| **s == ST_FAIL).count();
    let vs: Vec<f64> = values.iter().flatten().cloned().collect();
    json!({
        "fail_rate": if counted > 0 { failed as f64 / counted as f64 } else { 0.0 },
        "avg": if vs.is_empty() { None } else { Some(vs.iter().sum::<f64>() / vs.len() as f64) },
    })
}

enum Line {
    Entry,
    Overseas,
    Domestic,
}

fn line_of(module: &str) -> Option<Line> {
    if module == ENTRY_MODULE {
        return Some(Line::Entry);
    }
    SITES.iter().find(|s| module == site_module(s.id)).map(|s| if s.domestic { Line::Domestic } else { Line::Overseas })
}

fn timeline(conn: &Connection, range: &str, now: i64) -> Value {
    let day = 24 * HOUR_MS;
    // 24h：每分钟一点（原始）；7d：10 分钟桶
    let (span, step) = if range == "7d" { (7 * day, 600_000i64) } else { (day, 60_000i64) };
    let end = (now / step + 1) * step;
    let start = end - span;
    let n = (span / step) as usize;
    let idx = |ts: i64| -> Option<usize> {
        let i = (ts - start).div_euclid(step);
        (ts >= start && (i as usize) < n).then_some(i as usize)
    };

    let outage_set = outage_ts(conn, start);
    let mut outage = vec![false; n];
    for ts in &outage_set {
        if let Some(i) = idx(*ts) {
            outage[i] = true;
        }
    }
    let mut entry = vec![Bucket::default(); n];
    let mut overseas = vec![Bucket::default(); n];
    let mut domestic = vec![Bucket::default(); n];
    const WHERE: &str = "(module_id LIKE 'net:%' OR module_id = 'net-entry' OR module_id = 'net-outage')";
    // 原始样本
    if let Ok(mut st) = conn.prepare(&format!("SELECT module_id, ts, value, ok FROM samples_raw WHERE ts >= ?1 AND {WHERE}")) {
        if let Ok(rows) = st.query_map([start], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, Option<f64>>(2)?, r.get::<_, i64>(3)? == 1))) {
            for (module, ts, value, ok) in rows.flatten() {
                let Some(i) = idx(ts) else { continue };
                if module == OUTAGE_MODULE || outage_set.contains(&ts) {
                    continue;
                }
                match line_of(&module) {
                    Some(Line::Entry) => entry[i].add(value, ok),
                    Some(Line::Domestic) => domestic[i].add(value, ok),
                    Some(Line::Overseas) => overseas[i].add(value, ok),
                    None => {}
                }
            }
        }
    }
    // 每分钟聚合（24 小时以前的数据）
    if let Ok(mut st) = conn.prepare(&format!("SELECT module_id, ts, v_avg, ok_rate, n, n_val FROM samples_min WHERE ts >= ?1 AND {WHERE}")) {
        if let Ok(rows) = st.query_map([start], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?, r.get::<_, Option<f64>>(2)?, r.get::<_, f64>(3)?, r.get::<_, i64>(4)?, r.get::<_, i64>(5)?))
        }) {
            for (module, ts, avg, ok_rate, cnt, n_val) in rows.flatten() {
                let Some(i) = idx(ts) else { continue };
                if module == OUTAGE_MODULE {
                    if cnt > 0 {
                        outage[i] = true;
                    }
                    continue;
                }
                let value = if n_val > 0 { avg } else { None };
                let ok = ok_rate >= 0.999;
                match line_of(&module) {
                    Some(Line::Entry) => entry[i].add(value, ok),
                    Some(Line::Domestic) => domestic[i].add(value, ok),
                    Some(Line::Overseas) => overseas[i].add(value, ok),
                    None => {}
                }
            }
        }
    }
    let (e_v, e_s) = finish_line(entry, &outage, true);
    let (o_v, o_s) = finish_line(overseas, &outage, false);
    let (d_v, d_s) = finish_line(domestic, &outage, false);

    // 环境色带：把快照按环境连续段合并，起点取范围开头前的最后一条
    let mut snaps: Vec<(i64, Option<i64>)> = Vec::new();
    if let Ok(mut st) = conn.prepare("SELECT ts, env_id FROM net_snapshots WHERE ts < ?1 ORDER BY ts DESC LIMIT 1") {
        if let Ok(row) = st.query_row([start], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<i64>>(1)?))) {
            snaps.push((start, row.1));
        }
    }
    if let Ok(mut st) = conn.prepare("SELECT ts, env_id FROM net_snapshots WHERE ts >= ?1 ORDER BY ts") {
        if let Ok(rows) = st.query_map([start], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<i64>>(1)?))) {
            snaps.extend(rows.flatten());
        }
    }
    let envs: Vec<Value> = env_segments(&snaps, now)
        .into_iter()
        .filter_map(|(s, e, id)| {
            let id = id?;
            let (name, kind): (String, String) =
                conn.query_row("SELECT name, kind FROM net_envs WHERE id = ?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap_or(("未知环境".into(), "other".into()));
            Some(json!({ "start": s, "end": e, "env_id": id, "name": name, "kind": kind }))
        })
        .collect();

    json!({
        "start": start, "end": end, "step": step,
        "lines": { "entry": e_v, "overseas": o_v, "domestic": d_v },
        "state": { "entry": e_s, "overseas": o_s, "domestic": d_s },
        "envs": envs,
        "summary": { "entry": line_summary(&e_v, &e_s), "overseas": line_summary(&o_v, &o_s), "domestic": line_summary(&d_v, &d_s) },
    })
}

/// 快照序列 → 连续环境段 (start, end, env_id)。
pub fn env_segments(snaps: &[(i64, Option<i64>)], now: i64) -> Vec<(i64, i64, Option<i64>)> {
    let mut out: Vec<(i64, i64, Option<i64>)> = Vec::new();
    for (ts, id) in snaps {
        match out.last_mut() {
            Some(last) if last.2 == *id => last.1 = *ts,
            _ => {
                if let Some(last) = out.last_mut() {
                    last.1 = *ts;
                }
                out.push((*ts, *ts, *id));
            }
        }
    }
    if let Some(last) = out.last_mut() {
        last.1 = now;
    }
    out
}

// ---------- 命令 ----------

#[tauri::command]
pub fn netwatch_overview(db: State<'_, Db>, nw: State<'_, NetWatch>) -> Value {
    let conn = db.0.lock().unwrap();
    let mem = nw.mem.lock().unwrap();
    overview(&conn, &mem, nw.enabled.load(Ordering::Relaxed), storage::now_ms())
}

#[tauri::command]
pub fn netwatch_timeline(db: State<'_, Db>, range: String) -> Value {
    let conn = db.0.lock().unwrap();
    timeline(&conn, &range, storage::now_ms())
}

#[tauri::command]
pub fn netwatch_rename_env<R: Runtime>(app: AppHandle<R>, db: State<'_, Db>, id: i64, name: String) -> Result<(), String> {
    let name: String = name.trim().chars().take(40).collect();
    if name.is_empty() {
        return Err("名称不能为空".into());
    }
    db.0.lock().unwrap().execute("UPDATE net_envs SET name = ?1 WHERE id = ?2", params![name, id]).map_err(|e| e.to_string())?;
    let _ = app.emit("netwatch-update", ());
    Ok(())
}

#[tauri::command]
pub fn netwatch_set_enabled<R: Runtime>(app: AppHandle<R>, paths: State<'_, Paths>, nw: State<'_, NetWatch>, enabled: bool) {
    write_enabled(&paths, enabled);
    nw.enabled.store(enabled, Ordering::Relaxed);
    if enabled {
        spawn_task(&app);
    } else {
        if let Some(h) = nw.task.lock().unwrap().take() {
            h.abort();
        }
        nw.mem.lock().unwrap().burst = false;
    }
    let _ = app.emit("netwatch-update", ());
}

#[tauri::command]
pub fn netwatch_probe_now<R: Runtime>(app: AppHandle<R>, nw: State<'_, NetWatch>) {
    if nw.task.lock().unwrap().is_some() {
        nw.notify.notify_one();
    } else if !nw.once_running.swap(true, Ordering::SeqCst) {
        // 已暂停：只跑一轮
        let flag = nw.once_running.clone();
        tauri::async_runtime::spawn(async move {
            run(app, true).await;
            flag.store(false, Ordering::SeqCst);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::storage::init_schema;

    #[test]
    fn env_names_and_upsert() {
        assert_eq!(default_env_name("金华", "移动", "wifi"), "中国移动 · 金华");
        assert_eq!(default_env_name("", "", "hotspot"), "未知网络");
        let c = Connection::open_in_memory().unwrap();
        init_schema(&c).unwrap();
        let a = upsert_env(&c, "aa@en0", "wifi", None, None, "", 100).unwrap();
        // 再次出现：同一个环境；之后拿到运营商，默认名补全
        assert_eq!(upsert_env(&c, "aa@en0", "wifi", Some("移动"), Some("中国 浙江 金华"), "金华", 200), Some(a));
        let name: String = c.query_row("SELECT name FROM net_envs WHERE id = ?1", [a], |r| r.get(0)).unwrap();
        assert_eq!(name, "中国移动 · 金华");
        // 旧版默认名会升级成新格式
        c.execute("UPDATE net_envs SET name = '金华移动 Wi-Fi' WHERE id = ?1", [a]).unwrap();
        upsert_env(&c, "aa@en0", "wifi", Some("移动"), Some("中国 浙江 金华"), "金华", 250);
        let name: String = c.query_row("SELECT name FROM net_envs WHERE id = ?1", [a], |r| r.get(0)).unwrap();
        assert_eq!(name, "中国移动 · 金华");
        // 用户改过名就不再覆盖
        c.execute("UPDATE net_envs SET name = '家', isp = NULL WHERE id = ?1", [a]).unwrap();
        upsert_env(&c, "aa@en0", "wifi", Some("移动"), None, "金华", 300);
        let name: String = c.query_row("SELECT name FROM net_envs WHERE id = ?1", [a], |r| r.get(0)).unwrap();
        assert_eq!(name, "家");
        assert_ne!(upsert_env(&c, "bb@en0", "ethernet", Some("电信"), None, "杭州", 400), Some(a));
    }

    #[test]
    fn ipip_parse() {
        let b = r#"{"ret":"ok","data":{"ip":"39.183.129.8","location":["中国","浙江","金华","","移动"]}}"#;
        let (ip, isp, region, city) = parse_ipip(b).unwrap();
        assert_eq!((ip.as_str(), isp.as_str(), region.as_str(), city.as_str()), ("39.183.129.8", "移动", "中国 浙江 金华", "金华"));
        assert!(parse_ipip(r#"{"ret":"err"}"#).is_none());
    }

    #[test]
    fn segments() {
        let s = env_segments(&[(100, Some(1)), (200, Some(1)), (300, Some(2)), (400, Some(2)), (500, Some(1))], 600);
        assert_eq!(s, vec![(100, 300, Some(1)), (300, 500, Some(2)), (500, 600, Some(1))]);
        assert!(env_segments(&[], 1).is_empty());
    }

    #[test]
    fn overview_and_timeline_from_db() {
        let c = Connection::open_in_memory().unwrap();
        init_schema(&c).unwrap();
        let now = 1_800_000_000_000i64;
        let env = upsert_env(&c, "aa@en0", "wifi", Some("移动"), None, "金华", now - 7200_000).unwrap();
        c.execute("INSERT INTO net_snapshots(ts, env_id, local_ip, entries) VALUES (?1, ?2, '1.2.3.4', '[\"5.6.7.8:443\"]')", params![now - 7200_000, env]).unwrap();
        for i in 0..6 {
            let ok = i != 5;
            c.execute(
                "INSERT INTO samples_raw VALUES ('net:google', ?1, ?2, ?3, ?4)",
                params![now - 60_000 * (6 - i), if ok { Some(100.0 + i as f64) } else { None }, ok as i64, r#"{"tunnel":10,"tls":50,"ttfb":90,"entry":"5.6.7.8:443","err":null}"#],
            )
            .unwrap();
        }
        let ov = overview(&c, &Mem::default(), true, now);
        assert_eq!(ov["env"]["name"], "中国移动 · 金华");
        assert_eq!(ov["env"]["since_ts"], now - 7200_000);
        assert_eq!(ov["local"]["ip"], "1.2.3.4");
        assert_eq!(ov["entries"][0]["ip"], "5.6.7.8");
        let g = &ov["sites"][0];
        assert_eq!(g["id"], "google");
        assert_eq!(g["fails_1h"], 1);
        assert_eq!(g["median_1h"], 102.0);
        assert_eq!(g["last"]["ok"], false);
        assert_eq!(g["min_1h"], 100.0);
        assert_eq!(g["max_1h"], 104.0);
        assert_eq!(g["series_1h"].as_array().unwrap().len(), 6);
        let tl = timeline(&c, "24h", now);
        assert_eq!(tl["step"], 60_000);
        assert_eq!(tl["lines"]["overseas"].as_array().unwrap().len(), 1440);
        assert_eq!(tl["envs"][0]["env_id"], env);
        assert_eq!(tl["envs"][0]["end"], now);
        // 最后一个失败样本：海外线路该桶为失败
        let st = tl["state"]["overseas"].as_array().unwrap();
        let end = tl["end"].as_i64().unwrap();
        let i = ((now - 60_000 - (end - 24 * HOUR_MS)) / 60_000) as usize;
        assert_eq!(st[i], ST_FAIL);
        assert_eq!(st[i - 1], ST_OK);
    }

    #[test]
    fn outage_rule() {
        // 国内、海外都全失败 = 中断
        assert!(round_is_outage(&[(true, false), (true, false), (false, false), (false, false)]));
        // 只有海外失败（国内通）= 不是中断
        assert!(!round_is_outage(&[(true, true), (false, false), (false, false)]));
        // 国内失败但海外有通 = 不是中断
        assert!(!round_is_outage(&[(true, false), (false, true), (false, false)]));
    }

    fn insert_round(c: &Connection, ts: i64, ok: bool) {
        for s in SITES.iter() {
            c.execute("INSERT INTO samples_raw VALUES (?1, ?2, ?3, ?4, '{}')", params![site_module(s.id), ts, if ok { Some(100.0) } else { None }, ok as i64]).unwrap();
        }
    }

    #[test]
    fn legacy_and_new_outage_in_queries() {
        let c = Connection::open_in_memory().unwrap();
        init_schema(&c).unwrap();
        let now = 1_800_000_000_000i64;
        insert_round(&c, now - 300_000, true);
        // 旧数据：同一分钟内 8 站全失败（时间戳差 2 秒以内）
        for (i, s) in SITES.iter().enumerate() {
            c.execute("INSERT INTO samples_raw VALUES (?1, ?2, NULL, 0, '{}')", params![site_module(s.id), now - 240_000 + i as i64 * 200]).unwrap();
        }
        // 新数据：一条 net-outage
        c.execute("INSERT INTO samples_raw VALUES ('net-outage', ?1, NULL, 0, '{}')", [now - 180_000]).unwrap();
        // 只有海外站失败：普通失败，不算中断
        for s in SITES.iter() {
            let bad = !s.domestic;
            c.execute("INSERT INTO samples_raw VALUES (?1, ?2, ?3, ?4, '{}')", params![site_module(s.id), now - 120_000, if bad { None } else { Some(50.0) }, (!bad) as i64]).unwrap();
        }
        let set = outage_ts(&c, now - HOUR_MS);
        assert!(set.contains(&(now - 180_000)));
        assert!(set.contains(&(now - 240_000)));
        assert!(!set.contains(&(now - 120_000)));
        assert!(!set.contains(&(now - 300_000)));

        let ov = overview(&c, &Mem::default(), true, now);
        // 失败次数不含中断轮：只剩 120 秒前那一次（海外站）
        assert_eq!(ov["sites"][0]["fails_1h"], 1);
        assert_eq!(ov["sites"][6]["fails_1h"], 0);

        let tl = timeline(&c, "24h", now);
        let end = tl["end"].as_i64().unwrap();
        let b = |t: i64| ((t - (end - 24 * HOUR_MS)) / 60_000) as usize;
        for line in ["entry", "overseas", "domestic"] {
            let st = tl["state"][line].as_array().unwrap();
            assert_eq!(st[b(now - 240_000)], ST_OUTAGE);
            assert_eq!(st[b(now - 180_000)], ST_OUTAGE);
        }
        assert_eq!(tl["state"]["overseas"][b(now - 120_000)], ST_FAIL);
        assert_eq!(tl["state"]["domestic"][b(now - 120_000)], ST_OK);
        assert_eq!(tl["state"]["overseas"][b(now - 300_000)], ST_OK);
        assert_eq!(tl["state"]["overseas"][b(now - 360_000)], ST_NONE);
        // 摘要：失败桶 1 个，正常桶 1 个（中断不计）
        assert_eq!(tl["summary"]["overseas"]["fail_rate"], 0.5);
        assert_eq!(tl["summary"]["domestic"]["fail_rate"], 0.0);
    }

    #[test]
    fn timeline_7d_buckets_from_min_table() {
        let c = Connection::open_in_memory().unwrap();
        init_schema(&c).unwrap();
        let now = 1_800_000_000_000i64;
        let t = now - 3 * 24 * HOUR_MS;
        // 同一个 10 分钟桶里的两分钟：google 全成功 200ms，youtube 有失败
        c.execute("INSERT INTO samples_min VALUES ('net:google', ?1, 200, 200, 1.0, 1, 1)", [t]).unwrap();
        c.execute("INSERT INTO samples_min VALUES ('net:youtube', ?1, 100, 100, 0.5, 2, 1)", [t + 60_000]).unwrap();
        c.execute("INSERT INTO samples_min VALUES ('net-entry', ?1, 30, 30, 1.0, 1, 1)", [t]).unwrap();
        let tl = timeline(&c, "7d", now);
        assert_eq!(tl["step"], 600_000);
        assert_eq!(tl["lines"]["overseas"].as_array().unwrap().len(), 1008);
        let end = tl["end"].as_i64().unwrap();
        let i = ((t - (end - 7 * 24 * HOUR_MS)) / 600_000) as usize;
        assert_eq!(tl["lines"]["overseas"][i], 150.0);
        assert_eq!(tl["state"]["overseas"][i], ST_FAIL);
        assert_eq!(tl["lines"]["entry"][i], 30.0);
        assert_eq!(tl["state"]["entry"][i], ST_OK);
        assert_eq!(tl["state"]["domestic"][i], ST_NONE);
    }
}
