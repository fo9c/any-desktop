//! YouTube 解析组件：开源的 yt-dlp（轻量版，约 3MB）+ 一份精简的 Python 3.13（约 28MB），第一次用到 YouTube 时自动下载。
//!
//! - 放在 cache/tools/yt-dlp/（可重新下载：不进备份，「清除所有数据」「一键卸载」随数据目录一起删）。
//! - 系统自带的 Python 是 3.9，yt-dlp 要 3.11 以上，所以自带一份 python-build-standalone（固定版本 + 校验 SHA256），
//!   删掉 Tk、pip、头文件等用不到的部分。
//! - YouTube 的地址解密要跑它的播放器脚本：用本机已有的 Node（mise / Homebrew），不另外下载。
//! - 时效性交给 yt-dlp 自己：解析失败先自更新（yt-dlp -U）再重试一次；另外每 7 天后台检查一次更新。
//! - 登录：从用户自己的浏览器里只导出 youtube.com 的 Cookie，存 secrets/youtube.txt（0600，不进备份）。
//!   只在不登录拿不到时才带上（减少账号被风控的可能）。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

use serde::Serialize;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};

use super::storage::{dir_size, Paths};

const PY_TAG: &str = "20261201";
const PY_VER: &str = "3.13.18";
#[cfg(target_arch = "aarch64")]
const PY_ARCH: (&str, &str) = ("aarch64-apple-darwin", "268742d897c489ab565f7d6d00079ddf27cf5960abae4901dfb9abe51a774474");
#[cfg(not(target_arch = "aarch64"))]
const PY_ARCH: (&str, &str) = ("x86_64-apple-darwin", "da5273ffab2c8ea9dcade58c3f9fbf9df8cc43c7838b7d1e65b0a00b8c2e4e06");
const YTDLP_URL: &str = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp";
const UPDATE_EVERY_MS: i64 = 7 * 24 * 3600 * 1000;

/// 精简时删掉的部分（相对 python/）
const PRUNE: &[&str] = &[
    "lib/libpython3.13.dylib",
    "lib/python3.13/site-packages",
    "lib/python3.13/idlelib",
    "lib/python3.13/ensurepip",
    "lib/python3.13/tkinter",
    "lib/python3.13/turtledemo",
    "lib/python3.13/test",
    "lib/python3.13/pydoc_data",
    "include",
    "share",
    "lib/pkgconfig",
];

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub fn tool_dir(paths: &Paths) -> PathBuf {
    paths.cache.join("tools").join("yt-dlp")
}
fn python(paths: &Paths) -> PathBuf {
    tool_dir(paths).join("python/bin/python3")
}
fn script(paths: &Paths) -> PathBuf {
    tool_dir(paths).join("yt-dlp")
}
fn checked_file(paths: &Paths) -> PathBuf {
    tool_dir(paths).join("checked-at")
}
pub fn cookie_file(paths: &Paths) -> PathBuf {
    super::accounts::secrets_dir(paths).join("youtube.txt")
}

/// 本机的 Node：mise 装的取最新一个，其次 Homebrew / 官方安装包
pub fn node() -> Option<PathBuf> {
    let home = std::env::var("HOME").unwrap_or_default();
    let mise = PathBuf::from(&home).join(".local/share/mise/installs/node");
    let mut found: Vec<(Vec<u32>, PathBuf)> = fs::read_dir(&mise)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let ver: Vec<u32> = name.split('.').map(|s| s.parse().ok()).collect::<Option<_>>()?;
            let bin = e.path().join("bin/node");
            bin.is_file().then_some((ver, bin))
        })
        .collect();
    found.sort();
    if let Some((_, p)) = found.pop() {
        return Some(p);
    }
    ["/opt/homebrew/bin/node", "/usr/local/bin/node"].iter().map(PathBuf::from).find(|p| p.is_file())
}

fn client() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(60))
            .build()
            .expect("无法创建 HTTP 客户端")
    })
}

#[derive(Serialize, Clone)]
struct Setup {
    received: u64,
    total: u64,
}

fn installed(paths: &Paths) -> bool {
    python(paths).is_file() && script(paths).is_file()
}

async fn fetch(app: &AppHandle, url: &str, dest: &Path, base: u64, total: u64) -> Result<Vec<u8>, String> {
    let mut resp = client().get(url).send().await.map_err(|e| format!("下载 YouTube 解析组件失败：{e}"))?;
    if !resp.status().is_success() {
        return Err(format!("下载 YouTube 解析组件失败：HTTP {}", resp.status().as_u16()));
    }
    let mut buf = Vec::new();
    let mut last = 0u64;
    while let Some(chunk) = resp.chunk().await.map_err(|e| format!("下载 YouTube 解析组件中断：{e}"))? {
        buf.extend_from_slice(&chunk);
        let n = buf.len() as u64;
        if n - last > 512 * 1024 {
            last = n;
            let _ = app.emit("youtube-setup", Setup { received: base + n, total });
        }
    }
    let part = dest.with_extension("part");
    fs::File::create(&part).and_then(|mut f| f.write_all(&buf)).map_err(|e| e.to_string())?;
    Ok(buf)
}

/// 第一次用到 YouTube 时下载组件；之后直接返回
pub async fn ensure(app: &AppHandle) -> Result<(), String> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    let _g = LOCK.get_or_init(Default::default).lock().await;
    let paths = app.state::<Paths>();
    if installed(&paths) {
        return Ok(());
    }
    let dir = tool_dir(&paths);
    fs::create_dir_all(&dir).map_err(|e| format!("无法创建组件目录：{e}"))?;
    const PY_SIZE: u64 = 25_600_000;
    const YT_SIZE: u64 = 3_100_000;
    let total = PY_SIZE + YT_SIZE;
    let _ = app.emit("youtube-setup", Setup { received: 0, total });

    if !python(&paths).is_file() {
        let (arch, sha) = PY_ARCH;
        let url = format!(
            "https://github.com/astral-sh/python-build-standalone/releases/download/{PY_TAG}/cpython-{PY_VER}%2B{PY_TAG}-{arch}-install_only_stripped.tar.gz"
        );
        let tar = dir.join("python.tar.gz");
        let bytes = fetch(app, &url, &tar, 0, total).await?;
        let got = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect::<String>();
        let part = tar.with_extension("part");
        if got != sha {
            let _ = fs::remove_file(&part);
            return Err("YouTube 解析组件校验失败，请稍后重试".into());
        }
        let _ = fs::remove_dir_all(dir.join("python"));
        let st = tokio::process::Command::new("/usr/bin/tar")
            .arg("-xzf")
            .arg(&part)
            .arg("-C")
            .arg(&dir)
            .status()
            .await
            .map_err(|e| e.to_string())?;
        let _ = fs::remove_file(&part);
        if !st.success() {
            return Err("解压 YouTube 解析组件失败".into());
        }
        let root = dir.join("python");
        for p in PRUNE {
            let t = root.join(p);
            let _ = if t.is_dir() { fs::remove_dir_all(&t) } else { fs::remove_file(&t) };
        }
        for e in fs::read_dir(root.join("lib")).into_iter().flatten().flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            if ["libtcl", "libtk", "tcl", "tk", "itcl", "thread"].iter().any(|k| n.starts_with(k)) {
                let p = e.path();
                let _ = if p.is_dir() { fs::remove_dir_all(&p) } else { fs::remove_file(&p) };
            }
        }
    }
    if !script(&paths).is_file() {
        let dest = script(&paths);
        fetch(app, YTDLP_URL, &dest, PY_SIZE, total).await?;
        fs::rename(dest.with_extension("part"), &dest).map_err(|e| e.to_string())?;
        let _ = fs::write(checked_file(&paths), now_ms().to_string());
    }
    let _ = app.emit("youtube-setup", Setup { received: total, total });
    Ok(())
}

pub struct Output {
    pub ok: bool,
    pub stdout: String,
    pub stderr: String,
}

/// 组装 yt-dlp 命令（不读用户的 yt-dlp 配置，缓存放组件目录里）
pub fn command(paths: &Paths, args: &[&str], with_cookies: bool) -> Result<tokio::process::Command, String> {
    let node = node().ok_or("YouTube 解析需要 Node.js，本机没有找到（mise 或 Homebrew 安装的 node）")?;
    let mut c = tokio::process::Command::new(python(paths));
    c.arg("-I")
        .arg(script(paths))
        .arg("--ignore-config")
        .arg("--no-warnings")
        .arg("--cache-dir")
        .arg(tool_dir(paths).join("cache"))
        .arg("--js-runtimes")
        .arg(format!("node:{}", node.display()));
    if let Some(ff) = super::collector::ffmpeg() {
        c.arg("--ffmpeg-location").arg(ff);
    }
    let ck = cookie_file(paths);
    if with_cookies && ck.is_file() {
        c.arg("--cookies").arg(ck);
    }
    c.args(args).env_remove("PYTHONPATH").env_remove("PYTHONHOME").kill_on_drop(true);
    Ok(c)
}

pub async fn run(paths: &Paths, args: &[&str], with_cookies: bool) -> Result<Output, String> {
    let out = command(paths, args, with_cookies)?.output().await.map_err(|e| format!("无法运行 YouTube 解析组件：{e}"))?;
    Ok(Output {
        ok: out.status.success(),
        stdout: String::from_utf8_lossy(&out.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&out.stderr).into_owned(),
    })
}

/// 让 yt-dlp 自更新；返回是否换了新版本
pub async fn update(paths: &Paths) -> bool {
    let _ = fs::write(checked_file(paths), now_ms().to_string());
    match run(paths, &["-U"], false).await {
        Ok(o) => o.stdout.contains("Updated yt-dlp to"),
        Err(_) => false,
    }
}

/// 距上次检查超过 7 天就在后台更新一次
pub fn update_if_due(app: &AppHandle) {
    let paths = app.state::<Paths>();
    let last: i64 = fs::read_to_string(checked_file(&paths)).ok().and_then(|s| s.trim().parse().ok()).unwrap_or(0);
    if now_ms() - last < UPDATE_EVERY_MS {
        return;
    }
    let p = paths.inner().clone();
    tauri::async_runtime::spawn(async move {
        update(&p).await;
    });
}

/// 直接从 yt-dlp 压缩包里的 version.py 读版本号，不启动 Python（设置页打开就能显示）
fn version(paths: &Paths) -> Option<String> {
    use std::io::Read;
    if !installed(paths) {
        return None;
    }
    let mut z = zip::ZipArchive::new(fs::File::open(script(paths)).ok()?).ok()?;
    let mut s = String::new();
    z.by_name("yt_dlp/version.py").ok()?.read_to_string(&mut s).ok()?;
    s.lines().find_map(|l| l.strip_prefix("__version__ = ")).map(|v| v.trim().trim_matches(['\'', '"']).to_string())
}

/// 不登录拿不到（机器人验证、年龄限制、会员、私享）时才需要带登录
pub fn needs_login(stderr: &str) -> bool {
    let s = stderr.to_lowercase();
    ["sign in", "login", "log in", "members-only", "join this channel", "private video", "cookies"].iter().any(|k| s.contains(k))
}

/// 把 yt-dlp 的英文报错翻成一句能看懂的话
pub fn friendly(stderr: &str, has_cookies: bool) -> String {
    let s = stderr.to_lowercase();
    let line = stderr.lines().rev().find(|l| l.contains("ERROR")).unwrap_or(stderr.trim()).trim();
    if s.contains("not a bot") || s.contains("sign in to confirm") && !s.contains("age") {
        if has_cookies {
            "YouTube 要求验证身份，导入的登录可能已失效：请在 设置 → 账号授权 重新导入".into()
        } else {
            "YouTube 要求登录才能获取：请在 设置 → 账号授权 导入 YouTube 登录".into()
        }
    } else if s.contains("confirm your age") || s.contains("age-restricted") {
        "这个视频有年龄限制，需要在 设置 → 账号授权 导入已登录的 YouTube".into()
    } else if s.contains("members-only") || s.contains("join this channel") {
        "这是频道会员专属视频，需要登录有会员资格的账号".into()
    } else if s.contains("private video") {
        "这是私享视频，拿不到".into()
    } else if s.contains("video unavailable") || s.contains("has been removed") || s.contains("not available") {
        "视频不存在、已下架或在当前地区不可用".into()
    } else if s.contains("live event will begin") || s.contains("premieres in") {
        "直播或首映还没开始".into()
    } else if s.contains("timed out") || s.contains("unable to download") && s.contains("connection") {
        "连不上 YouTube，请检查网络或代理".into()
    } else {
        format!("YouTube 解析失败：{}", line.trim_start_matches("ERROR:").trim())
    }
}

// ---------- 账号授权：从浏览器导入登录 ----------

/// 只读 Cookie，写成 Netscape 格式，只留 youtube.com 的
const EXPORT_PY: &str = r#"
import sys, json, os
sys.path.insert(0, sys.argv[1])
from yt_dlp.cookies import extract_cookies_from_browser
jar = extract_cookies_from_browser(sys.argv[2])
keep = [c for c in jar if c.domain.lstrip('.').endswith('youtube.com')]
names = {c.name for c in keep}
login = 'LOGIN_INFO' in names and bool(names & {'SAPISID', '__Secure-3PAPISID'})
if login:
    tmp = sys.argv[3] + '.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w') as f:
        f.write('# Netscape HTTP Cookie File\n')
        for c in keep:
            f.write('\t'.join([c.domain, 'TRUE' if c.domain.startswith('.') else 'FALSE', c.path or '/',
                               'TRUE' if c.secure else 'FALSE', str(int(c.expires or 0)), c.name, c.value or '']) + '\n')
    os.replace(tmp, sys.argv[3])
print(json.dumps({'login': login}))
"#;

/// 支持导入的浏览器（yt-dlp 的名字, 显示名, 应用路径）
const BROWSERS: &[(&str, &str, &str)] = &[
    ("chrome", "Chrome", "/Applications/Google Chrome.app"),
    ("edge", "Edge", "/Applications/Microsoft Edge.app"),
    ("brave", "Brave", "/Applications/Brave Browser.app"),
    ("firefox", "Firefox", "/Applications/Firefox.app"),
    ("vivaldi", "Vivaldi", "/Applications/Vivaldi.app"),
    ("opera", "Opera", "/Applications/Opera.app"),
    ("safari", "Safari", "/Applications/Safari.app"),
];

#[derive(Serialize)]
pub struct Browser {
    id: &'static str,
    name: &'static str,
}

#[derive(Serialize)]
pub struct YtStatus {
    /// none 没导入 / ok 已导入
    state: &'static str,
    browser: Option<String>,
    saved_at: Option<i64>,
    browsers: Vec<Browser>,
    /// 解析组件版本（没装是 None）和占用
    version: Option<String>,
    bytes: u64,
}

fn meta_file(paths: &Paths) -> PathBuf {
    super::accounts::secrets_dir(paths).join("youtube.json")
}

#[tauri::command]
pub async fn yt_status(app: AppHandle) -> Result<YtStatus, String> {
    let paths = app.state::<Paths>().inner().clone();
    let meta: Option<serde_json::Value> = fs::read(meta_file(&paths)).ok().and_then(|b| serde_json::from_slice(&b).ok());
    let ok = cookie_file(&paths).is_file();
    Ok(YtStatus {
        state: if ok { "ok" } else { "none" },
        browser: ok.then(|| meta.as_ref().and_then(|m| m["browser"].as_str().map(String::from))).flatten(),
        saved_at: ok.then(|| meta.as_ref().and_then(|m| m["saved_at"].as_i64())).flatten(),
        browsers: BROWSERS.iter().filter(|b| Path::new(b.2).exists()).map(|b| Browser { id: b.0, name: b.1 }).collect(),
        version: version(&paths),
        bytes: dir_size(&tool_dir(&paths)),
    })
}

#[tauri::command]
pub async fn yt_import(app: AppHandle, browser: String) -> Result<YtStatus, String> {
    let name = BROWSERS.iter().find(|b| b.0 == browser).map(|b| b.1).ok_or("不支持这个浏览器")?;
    ensure(&app).await?;
    let paths = app.state::<Paths>().inner().clone();
    let dir = super::accounts::secrets_dir(&paths);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    super::accounts::restrict(&dir, 0o700);
    let out = tokio::process::Command::new(python(&paths))
        .arg("-I")
        .arg("-c")
        .arg(EXPORT_PY)
        .arg(script(&paths))
        .arg(&browser)
        .arg(cookie_file(&paths))
        .env_remove("PYTHONPATH")
        .env_remove("PYTHONHOME")
        .output()
        .await
        .map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&out.stdout);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if !out.status.success() {
        let s = stderr.to_lowercase();
        return Err(if browser == "safari" && (s.contains("permission") || s.contains("operation not permitted")) {
            "读取 Safari 需要给 Any「完全磁盘访问权限」（系统设置 → 隐私与安全性），或者换一个浏览器".into()
        } else if s.contains("keyring") || s.contains("keychain") || s.contains("safe storage") {
            format!("没能读取 {name} 的登录：请在弹出的钥匙串提示里点「允许」")
        } else if s.contains("could not find") || s.contains("no such file") {
            format!("{name} 里没有找到登录数据")
        } else {
            format!("导入失败：{}", stderr.lines().rev().find(|l| !l.trim().is_empty()).unwrap_or("未知错误").trim())
        });
    }
    if !stdout.contains("\"login\": true") {
        return Err(format!("{name} 里没有登录 YouTube：先在 {name} 打开 youtube.com 登录，再回来导入"));
    }
    let meta = serde_json::json!({ "browser": name, "saved_at": now_ms() });
    let mf = meta_file(&paths);
    fs::write(&mf, serde_json::to_vec(&meta).unwrap_or_default()).map_err(|e| e.to_string())?;
    super::accounts::restrict(&mf, 0o600);
    yt_status(app).await
}

#[tauri::command]
pub async fn yt_forget(app: AppHandle) -> Result<YtStatus, String> {
    let paths = app.state::<Paths>().inner().clone();
    let _ = fs::remove_file(cookie_file(&paths));
    let _ = fs::remove_file(meta_file(&paths));
    yt_status(app).await
}
