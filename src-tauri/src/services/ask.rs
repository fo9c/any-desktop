//! 快速问答的 Rust 一侧：配置与 Key、模型请求转发、工具（远程 MCP + 生成文件）、附件。
//!
//! 智能体循环在前端（src/modules/quick-ask/agent.ts，用 pi-agent-core + pi-ai），这里不再跑循环：
//! - 配置存在数据目录的 secrets/llm.json（目录 0700、文件 0600，不进备份，写法同 accounts.rs）。
//!   完整 API Key 只在后端，前端只拿到末 4 位提示。
//! - `llm_fetch`：前端的模型请求由这里代发。只放行设置里的接口地址，丢掉前端带的 Authorization、换上真 Key，
//!   响应体按块经 Channel 流回。前端手里只有占位串，拿不到 Key，也没法把 Key 发到别处。
//! - `ask_prepare`：每次提问前给前端系统提示词和工具清单（按联网 / 生成文件开关过滤），连不上的工具服务给提示。
//! - `ask_tool_call`：执行工具。工具来自远程 MCP 服务器（Streamable HTTP，用和模型同一个 API Key）：
//!   每个服务器发 `initialize`、`notifications/initialized`、`tools/list`，执行时发 `tools/call`。不用 rmcp。
//!   搜索类结果（含 title + url 的列表）解析成 pages，前端编号后交给模型。
//! - 对话历史只在前端内存里；这里不写任何对话到磁盘。
//!
//! 在线测试（需要真实接口，默认忽略）：
//! `ASK_BASE=… ASK_KEY=… ASK_MCP=… cargo test --lib ask::tests::live_tools -- --ignored --nocapture`

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager};
use tokio::task::AbortHandle;

use super::storage::Paths;

const MAX_TOOL_RESULT_CHARS: usize = 8000;
/// 每条搜索结果给模型的摘要长度
const MODEL_SNIPPET_CHARS: usize = 300;
const MCP_CALL_TIMEOUT: Duration = Duration::from_secs(30);

// ---------- 配置 ----------

#[derive(Serialize, Deserialize, Clone, Default)]
struct Config {
    #[serde(default)]
    base_url: String,
    #[serde(default)]
    api_key: String,
    #[serde(default)]
    model: String,
    /// JSON 对象字符串，原样合并进请求体顶层；可空
    #[serde(default)]
    extra: String,
    /// 远程 MCP 服务器地址列表
    #[serde(default)]
    mcp_servers: Vec<String>,
    /// 模型上下文窗口（token）；没填按模型名推断
    #[serde(default)]
    context_window: Option<u64>,
}

/// 按模型名推断上下文窗口
fn infer_window(model: &str) -> u64 {
    let m = model.to_lowercase();
    let has = |ks: &[&str]| ks.iter().any(|k| m.contains(k));
    if has(&["deepseek-v4", "qwen3.6", "qwen3.7", "qwen3.8", "qwen-plus", "qwen-flash", "qwen-turbo", "minimax"]) {
        1_000_000
    } else if has(&["kimi"]) {
        256_000
    } else if has(&["glm-5"]) {
        200_000
    } else {
        128_000
    }
}

#[derive(Serialize)]
pub struct ConfigView {
    base_url: String,
    model: String,
    extra: String,
    mcp_servers: Vec<String>,
    has_key: bool,
    /// 只给末 4 位，例如 "••••ynM"
    key_hint: String,
    /// 有联网搜索（手动填了或按百炼接口自动带上）
    web_search: bool,
    /// 实际生效的上下文窗口（token）
    context_window: u64,
    /// true = 没手填，按模型名推断
    context_window_auto: bool,
}

fn config_file(paths: &Paths) -> PathBuf {
    paths.root.join("secrets").join("llm.json")
}

fn load(paths: &Paths) -> Config {
    std::fs::read(config_file(paths)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
}

fn store(paths: &Paths, c: &Config) -> Result<(), String> {
    let file = config_file(paths);
    let dir = file.parent().ok_or("数据目录异常")?;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    restrict(dir, 0o700);
    let tmp = file.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(c).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    restrict(&tmp, 0o600);
    std::fs::rename(&tmp, &file).map_err(|e| e.to_string())
}

fn restrict(p: &Path, mode: u32) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode));
    }
}

fn paths(app: &AppHandle) -> Result<tauri::State<'_, Paths>, String> {
    app.try_state::<Paths>().ok_or_else(|| "数据目录未就绪".to_string())
}

fn key_hint(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.is_empty() {
        return String::new();
    }
    let tail: String = chars[chars.len().saturating_sub(4)..].iter().collect();
    format!("••••{tail}")
}

#[tauri::command]
pub fn ask_config_get(app: AppHandle) -> Result<ConfigView, String> {
    let c = load(&*paths(&app)?);
    let web_search = effective_servers(&c).iter().any(|u| u.contains("/mcps/WebSearch"));
    let manual = c.context_window.filter(|n| *n > 0);
    let context_window = manual.unwrap_or_else(|| infer_window(&c.model));
    Ok(ConfigView {
        has_key: !c.api_key.is_empty(),
        key_hint: key_hint(&c.api_key),
        web_search,
        base_url: c.base_url,
        model: c.model,
        extra: c.extra,
        mcp_servers: c.mcp_servers,
        context_window,
        context_window_auto: manual.is_none(),
    })
}

#[tauri::command]
pub fn ask_config_set(app: AppHandle, base_url: String, api_key: Option<String>, model: String, extra: String, mcp_servers: Vec<String>, context_window: Option<u64>) -> Result<(), String> {
    let p = paths(&app)?;
    let base_url = base_url.trim().trim_end_matches('/').to_string();
    if !base_url.is_empty() && !(base_url.starts_with("http://") || base_url.starts_with("https://")) {
        return Err("接口地址要以 http:// 或 https:// 开头".into());
    }
    let extra = extra.trim().to_string();
    if !extra.is_empty() {
        match serde_json::from_str::<Value>(&extra) {
            Ok(Value::Object(_)) => {}
            Ok(_) => return Err("附加参数必须是 JSON 对象，例如 {\"enable_thinking\": false}".into()),
            Err(e) => return Err(format!("附加参数不是合法的 JSON：{e}")),
        }
    }
    let mut servers: Vec<String> = Vec::new();
    for s in mcp_servers {
        let s = s.trim().to_string();
        if s.is_empty() || servers.contains(&s) {
            continue;
        }
        if !(s.starts_with("http://") || s.starts_with("https://")) {
            return Err(format!("MCP 服务器地址要以 http:// 或 https:// 开头：{s}"));
        }
        servers.push(s);
    }
    let mut c = load(&p);
    c.mcp_servers = servers;
    c.base_url = base_url;
    c.model = model.trim().to_string();
    c.extra = extra;
    c.context_window = context_window.filter(|n| *n > 0);
    if let Some(k) = api_key {
        let k = k.trim();
        if !k.is_empty() {
            c.api_key = k.to_string();
        }
    }
    mcp_cache_clear();
    store(&p, &c)
}

#[tauri::command]
pub fn ask_config_clear(app: AppHandle) -> Result<(), String> {
    let p = paths(&app)?;
    mcp_cache_clear();
    let _ = std::fs::remove_file(config_file(&p));
    Ok(())
}

// ---------- HTTP ----------

fn client() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .read_timeout(Duration::from_secs(60))
            .build()
            .expect("无法创建 HTTP 客户端")
    })
}

fn net_err(e: reqwest::Error) -> String {
    if e.is_timeout() {
        "请求超时，接口长时间没有响应".into()
    } else if e.is_connect() {
        format!("连不上接口：{e}")
    } else {
        format!("网络错误：{e}")
    }
}

/// 非 2xx：读响应体，优先取 error.message
async fn http_error(resp: reqwest::Response) -> String {
    let status = resp.status().as_u16();
    let body = resp.text().await.unwrap_or_default();
    let msg = serde_json::from_str::<Value>(&body)
        .ok()
        .and_then(|v| {
            v["error"]["message"]
                .as_str()
                .or_else(|| v["error"].as_str())
                .or_else(|| v["message"].as_str())
                .map(|s| s.to_string())
        })
        .unwrap_or_else(|| body.chars().take(200).collect());
    format!("接口返回 {status}：{}", msg.trim())
}

#[tauri::command]
pub async fn ask_models(app: AppHandle, base_url: Option<String>, api_key: Option<String>) -> Result<Vec<String>, String> {
    let saved = load(&*paths(&app)?);
    let base = base_url.map(|s| s.trim().trim_end_matches('/').to_string()).filter(|s| !s.is_empty()).unwrap_or(saved.base_url);
    let key = api_key.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).unwrap_or(saved.api_key);
    if base.is_empty() {
        return Err("请先填写接口地址".into());
    }
    let mut req = client().get(format!("{base}/models")).timeout(Duration::from_secs(20));
    if !key.is_empty() {
        req = req.bearer_auth(key);
    }
    let resp = req.send().await.map_err(net_err)?;
    if !resp.status().is_success() {
        return Err(http_error(resp).await);
    }
    let v: Value = resp.json().await.map_err(|e| format!("接口返回的不是 JSON：{e}"))?;
    let mut ids: Vec<String> = v["data"].as_array().map(|a| a.iter().filter_map(|m| m["id"].as_str().map(String::from)).collect()).unwrap_or_default();
    ids.sort();
    ids.dedup();
    if ids.is_empty() {
        return Err("接口没有返回模型列表，可以直接手填模型名".into());
    }
    Ok(ids)
}

#[tauri::command]
pub fn ask_open_url(url: String) -> Result<(), String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("只能打开 http / https 链接".into());
    }
    std::process::Command::new("open").arg(&url).spawn().map(|_| ()).map_err(|e| e.to_string())
}

/// 只放行「下载」文件夹里的普通文件
fn downloads_file(app: &AppHandle, path: &str) -> Result<PathBuf, String> {
    let dir = downloads_dir(app).canonicalize().map_err(|_| "找不到下载文件夹".to_string())?;
    let p = Path::new(path).canonicalize().map_err(|_| "文件已不存在".to_string())?;
    if !p.starts_with(&dir) || !p.is_file() {
        return Err("只能操作下载文件夹里的文件".into());
    }
    Ok(p)
}

#[tauri::command]
pub fn ask_open_file(app: AppHandle, path: String) -> Result<(), String> {
    let p = downloads_file(&app, &path)?;
    std::process::Command::new("open").arg(&p).spawn().map(|_| ()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn ask_reveal(app: AppHandle, path: String) -> Result<(), String> {
    let p = downloads_file(&app, &path)?;
    std::process::Command::new("open").arg("-R").arg(&p).spawn().map(|_| ()).map_err(|e| e.to_string())
}

fn downloads_dir(app: &AppHandle) -> PathBuf {
    app.path().download_dir().unwrap_or_else(|_| PathBuf::from(std::env::var("HOME").unwrap_or_default()).join("Downloads"))
}

// ---------- 远程 MCP（Streamable HTTP + JSON-RPC） ----------

#[derive(Clone)]
struct McpTool {
    server: String,
    session: Option<String>,
    name: String,
    description: String,
    schema: Value,
}

struct McpCache {
    fingerprint: String,
    tools: Vec<McpTool>,
}

static MCP_CACHE: Mutex<Option<McpCache>> = Mutex::new(None);

/// 保存 / 清除配置时调用：下次提问重新连接
fn mcp_cache_clear() {
    *MCP_CACHE.lock().unwrap() = None;
}

/// 从响应里取出 JSON-RPC 结果：普通 JSON，或 text/event-stream 里的 `data:` 行
fn extract_rpc(body: &str, sse: bool, id: Option<&Value>) -> Option<Value> {
    let matches = |v: &Value| (v.get("result").is_some() || v.get("error").is_some()) && id.map_or(true, |i| v.get("id").map_or(true, |x| x == i));
    if sse {
        for line in body.lines() {
            let Some(d) = line.trim().strip_prefix("data:") else { continue };
            if let Ok(v) = serde_json::from_str::<Value>(d.trim()) {
                if matches(&v) {
                    return Some(v);
                }
            }
        }
        return None;
    }
    match serde_json::from_str::<Value>(body.trim()).ok()? {
        Value::Array(a) => a.into_iter().find(|v| matches(v)),
        v if matches(&v) => Some(v),
        _ => None,
    }
}

/// 发一条 JSON-RPC；返回（响应里的 JSON-RPC 消息，服务器给的 Mcp-Session-Id）
async fn mcp_post(url: &str, key: &str, session: Option<&str>, body: &Value, timeout: Duration) -> Result<(Option<Value>, Option<String>), String> {
    let mut req = client().post(url).timeout(timeout).header("Accept", "application/json, text/event-stream").json(body);
    if !key.is_empty() {
        req = req.bearer_auth(key);
    }
    if let Some(s) = session {
        req = req.header("Mcp-Session-Id", s);
    }
    let resp = req.send().await.map_err(net_err)?;
    if !resp.status().is_success() {
        return Err(http_error(resp).await);
    }
    let sid = resp.headers().get("mcp-session-id").and_then(|v| v.to_str().ok()).map(String::from);
    let sse = resp.headers().get("content-type").and_then(|v| v.to_str().ok()).is_some_and(|c| c.to_ascii_lowercase().contains("text/event-stream"));
    let text = resp.text().await.map_err(net_err)?;
    Ok((extract_rpc(&text, sse, body.get("id")), sid))
}

async fn mcp_rpc(url: &str, key: &str, session: Option<&str>, id: u64, method: &str, params: Value, timeout: Duration) -> Result<(Value, Option<String>), String> {
    let body = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
    let (msg, sid) = mcp_post(url, key, session, &body, timeout).await?;
    let msg = msg.ok_or("服务器没有返回结果")?;
    if let Some(e) = msg.get("error").filter(|e| !e.is_null()) {
        return Err(e["message"].as_str().unwrap_or("服务器返回错误").to_string());
    }
    Ok((msg["result"].clone(), sid))
}

/// initialize → notifications/initialized → tools/list
async fn mcp_connect(url: &str, key: &str) -> Result<Vec<McpTool>, String> {
    let init = json!({"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "gongjutai", "version": "1"}});
    let (_, session) = mcp_rpc(url, key, None, 1, "initialize", init, Duration::from_secs(15)).await?;
    let note = json!({"jsonrpc": "2.0", "method": "notifications/initialized"});
    mcp_post(url, key, session.as_deref(), &note, Duration::from_secs(15)).await?;

    let mut tools = Vec::new();
    let mut cursor: Option<String> = None;
    for page in 0..5u64 {
        let params = cursor.as_ref().map_or(json!({}), |c| json!({"cursor": c}));
        let (r, _) = mcp_rpc(url, key, session.as_deref(), 2 + page, "tools/list", params, Duration::from_secs(15)).await?;
        for t in r["tools"].as_array().cloned().unwrap_or_default() {
            let Some(name) = t["name"].as_str().filter(|s| !s.is_empty()) else { continue };
            let schema = if t["inputSchema"].is_object() { t["inputSchema"].clone() } else { json!({"type": "object", "properties": {}}) };
            tools.push(McpTool {
                server: url.to_string(),
                session: session.clone(),
                name: name.to_string(),
                description: t["description"].as_str().unwrap_or("").to_string(),
                schema,
            });
        }
        cursor = r["nextCursor"].as_str().filter(|s| !s.is_empty()).map(String::from);
        if cursor.is_none() {
            break;
        }
    }
    Ok(tools)
}

async fn mcp_call(url: &str, key: &str, session: Option<&str>, name: &str, args: Value) -> Result<String, String> {
    let (r, _) = mcp_rpc(url, key, session, 100, "tools/call", json!({"name": name, "arguments": args}), MCP_CALL_TIMEOUT).await.map_err(|e| {
        mcp_cache_clear(); // 会话可能失效，下次重新连接
        e
    })?;
    let text = r["content"]
        .as_array()
        .map(|a| a.iter().filter_map(|c| c["text"].as_str()).collect::<Vec<_>>().join("\n"))
        .unwrap_or_default();
    if r["isError"].as_bool().unwrap_or(false) {
        return Err(if text.trim().is_empty() { "工具执行失败".into() } else { text });
    }
    Ok(text)
}

/// 取所有 MCP 服务器的工具（进程内缓存）；连不上的服务器跳过，原因放进 warnings
/// 实际连接的 MCP 服务器：设置里填的，加上自动推断的联网搜索。
/// 接口是阿里云百炼（*.aliyuncs.com）时，同一个 Key 自带联网搜索 MCP（同主机 /api/v1/mcps/WebSearch/mcp），
/// 不用用户手动添加；设置里已经填了 WebSearch 就不重复加。
fn effective_servers(cfg: &Config) -> Vec<String> {
    let mut list = cfg.mcp_servers.clone();
    let host = host_of(&cfg.base_url);
    let host = cfg.base_url.split("://").nth(1).and_then(|s| s.split('/').next()).unwrap_or(&host).to_string();
    if host.ends_with(".aliyuncs.com") && !list.iter().any(|u| u.contains("/mcps/WebSearch")) {
        list.push(format!("https://{host}/api/v1/mcps/WebSearch/mcp"));
    }
    list
}

async fn mcp_tools(cfg: &Config) -> (Vec<McpTool>, Vec<String>) {
    let servers = effective_servers(cfg);
    if servers.is_empty() {
        return (Vec::new(), Vec::new());
    }
    let fingerprint = format!("{}\n{}", servers.join("\n"), cfg.api_key);
    if let Some(c) = MCP_CACHE.lock().unwrap().as_ref() {
        if c.fingerprint == fingerprint {
            return (c.tools.clone(), Vec::new());
        }
    }
    let mut tools: Vec<McpTool> = Vec::new();
    let mut warnings = Vec::new();
    for url in &servers {
        match mcp_connect(url, &cfg.api_key).await {
            Ok(t) => tools.extend(t),
            Err(e) => warnings.push(format!("工具服务连接失败（{}）：{e}", host_of(url))),
        }
    }
    if warnings.is_empty() {
        *MCP_CACHE.lock().unwrap() = Some(McpCache { fingerprint, tools: tools.clone() });
    }
    (tools, warnings)
}

/// 设置页「测试」按钮：连一次，返回工具名列表
#[tauri::command]
pub async fn ask_mcp_test(app: AppHandle, url: String, api_key: Option<String>) -> Result<Vec<String>, String> {
    let url = url.trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("地址要以 http:// 或 https:// 开头".into());
    }
    let saved = load(&*paths(&app)?);
    let key = api_key.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).unwrap_or(saved.api_key);
    let tools = mcp_connect(&url, &key).await?;
    if tools.is_empty() {
        return Err("连上了，但服务器没有提供工具".into());
    }
    Ok(tools.into_iter().map(|t| t.name).collect())
}

fn host_of(url: &str) -> String {
    let s = url.split("://").nth(1).unwrap_or(url);
    s.split(['/', '?', '#']).next().unwrap_or("").trim_start_matches("www.").to_string()
}

// ---------- 工具注册表 ----------

/// 工具执行结果：给模型的文字 + 可选的生成文件信息
pub struct ToolOut {
    text: String,
    file: Option<FileInfo>,
}

impl ToolOut {
    fn text(text: String) -> Self {
        ToolOut { text, file: None }
    }
}

#[derive(Serialize, Clone, Debug)]
pub struct FileInfo {
    name: String,
    path: String,
    bytes: u64,
    ext: String,
}

type ToolFuture = Pin<Box<dyn Future<Output = Result<ToolOut, String>> + Send>>;

/// 一个可被模型调用的工具
pub struct Tool {
    pub name: String,
    pub description: String,
    /// JSON Schema（对象）
    pub parameters: Value,
    /// 需要用户确认才能执行的工具（比如会改东西、花钱、发消息）
    pub needs_confirm: bool,
    /// 联网搜索类工具（名字含 search，或来自 /mcps/WebSearch 服务器）；用户关掉联网时不交给模型
    pub is_search: bool,
    /// 内置的生成文件工具；用户没开「生成文件」时不交给模型
    pub is_file: bool,
    pub run: Arc<dyn Fn(Value) -> ToolFuture + Send + Sync>,
}

async fn registry(cfg: &Config, save_dir: &Path) -> (Vec<Tool>, Vec<String>) {
    let (mcp, warnings) = mcp_tools(cfg).await;
    let mut tools: Vec<Tool> = Vec::new();
    let dir = save_dir.to_path_buf();
    tools.push(Tool {
        name: "create_file".into(),
        description: "把内容保存成用户本地的文本文件（Markdown、TXT、CSV、JSON、HTML、代码等）。用户要求生成、导出、保存成文件时使用。".into(),
        parameters: json!({
            "type": "object",
            "properties": {
                "filename": {"type": "string", "description": "文件名，含扩展名，例如 周报.md"},
                "content": {"type": "string", "description": "文件的完整文本内容"}
            },
            "required": ["filename", "content"]
        }),
        needs_confirm: false,
        is_search: false,
        is_file: true,
        run: Arc::new(move |args| {
            let dir = dir.clone();
            Box::pin(async move {
                let name = args["filename"].as_str().ok_or("缺少 filename")?.to_string();
                let content = args["content"].as_str().ok_or("缺少 content")?.to_string();
                let info = tokio::task::spawn_blocking(move || save_file(&dir, &name, &content)).await.map_err(|_| "保存文件出错".to_string())??;
                let text = format!("已保存到 下载/{}（{}）", info.name, fmt_size(info.bytes));
                Ok(ToolOut { text, file: Some(info) })
            })
        }),
    });
    for t in mcp {
        if tools.iter().any(|x| x.name == t.name) {
            continue; // 重名的后来者忽略
        }
        let key = cfg.api_key.clone();
        let (server, session, name) = (t.server.clone(), t.session.clone(), t.name.clone());
        let is_search = t.name.to_lowercase().contains("search") || t.server.contains("/mcps/WebSearch");
        tools.push(Tool {
            name: t.name,
            description: t.description,
            parameters: t.schema,
            needs_confirm: false,
            is_search,
            is_file: false,
            run: Arc::new(move |args| {
                let (server, session, name, key) = (server.clone(), session.clone(), name.clone(), key.clone());
                Box::pin(async move { mcp_call(&server, &key, session.as_deref(), &name, args).await.map(ToolOut::text) })
            }),
        });
    }
    (tools, warnings)
}

/// 找到工具，返回可以单独执行的执行体（参数已由前端按 JSON Schema 校验过）
fn prepare_tool(tools: &[Tool], name: &str, args: Value) -> Result<ToolFuture, String> {
    let Some(t) = tools.iter().find(|t| t.name == name) else {
        return Err(format!("没有名为 {name} 的工具"));
    };
    if t.needs_confirm {
        // 以后在这里接确认弹窗：用户同意再往下执行
        return Err("这个操作需要确认，暂不支持".into());
    }
    Ok((t.run)(if args.is_null() { json!({}) } else { args }))
}

fn truncate_chars(s: &str, n: usize) -> String {
    if s.chars().count() <= n {
        s.to_string()
    } else {
        let mut o: String = s.chars().take(n).collect();
        o.push_str("…（已截断）");
        o
    }
}
// ---------- 生成文件 ----------

const MAX_FILE_BYTES: usize = 2 * 1024 * 1024;
const MAX_NAME_CHARS: usize = 80;
const FILE_EXTS: &[&str] = &[
    "md", "txt", "csv", "tsv", "json", "html", "htm", "css", "js", "ts", "tsx", "jsx", "py", "rs", "go", "java", "c", "cpp", "h", "swift", "sh", "sql", "xml", "yaml", "yml",
    "toml", "svg", "log", "ini",
];

/// 去掉路径分隔符、`..`、控制字符，长度 ≤ 80（保留扩展名）；返回 (主名, 扩展名小写)
fn clean_filename(raw: &str) -> Result<(String, String), String> {
    let s: String = raw.replace("..", "").chars().filter(|c| !c.is_control() && *c != '/' && *c != '\\').collect();
    let s = s.trim().trim_start_matches('.').trim().to_string();
    let (stem, ext) = match s.rsplit_once('.') {
        Some((a, b)) => (a.trim().to_string(), b.trim().to_lowercase()),
        None => (s.clone(), String::new()),
    };
    if !FILE_EXTS.contains(&ext.as_str()) {
        return Err("只能生成文本格式文件".into());
    }
    let room = MAX_NAME_CHARS.saturating_sub(ext.chars().count() + 1);
    let stem: String = stem.chars().take(room).collect();
    let stem = stem.trim().to_string();
    Ok((if stem.is_empty() { "未命名".into() } else { stem }, ext))
}

fn fmt_size(b: u64) -> String {
    if b < 1024 {
        format!("{b} B")
    } else if b < 1024 * 1024 {
        format!("{:.1} KB", b as f64 / 1024.0)
    } else {
        format!("{:.1} MB", b as f64 / 1024.0 / 1024.0)
    }
}

/// 把文本存进 dir（不建子文件夹）；重名加「 (1)」「 (2)」。csv 带 UTF-8 BOM。
fn save_file(dir: &Path, filename: &str, content: &str) -> Result<FileInfo, String> {
    use std::io::Write;
    let (stem, ext) = clean_filename(filename)?;
    let mut data: Vec<u8> = Vec::new();
    if ext == "csv" && !content.starts_with('\u{feff}') {
        data.extend_from_slice(&[0xEF, 0xBB, 0xBF]);
    }
    data.extend_from_slice(content.as_bytes());
    if data.len() > MAX_FILE_BYTES {
        return Err("内容超过 2MB，没有保存".into());
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("无法写入下载文件夹：{e}"))?;
    for n in 0..1000u32 {
        let name = if n == 0 { format!("{stem}.{ext}") } else { format!("{stem} ({n}).{ext}") };
        let path = dir.join(&name);
        match std::fs::OpenOptions::new().write(true).create_new(true).open(&path) {
            Ok(mut f) => {
                f.write_all(&data).map_err(|e| format!("写入失败：{e}"))?;
                return Ok(FileInfo { name, path: path.to_string_lossy().into_owned(), bytes: data.len() as u64, ext });
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("无法写入下载文件夹：{e}")),
        }
    }
    Err("同名文件太多，没有保存".into())
}

// ---------- 搜索结果 ----------

/// 一条搜索结果；前端给它编号（本次回答内跨多次搜索递增）后交给模型，并显示成来源
#[derive(Serialize, Clone, Debug)]
pub struct Page {
    title: String,
    url: String,
    host: String,
    logo: String,
    snippet: String,
}

fn one_line(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 工具结果文本里找 {"pages":[…]} 或任何含 title + url 的数组
fn parse_pages(text: &str) -> Vec<Page> {
    let Ok(v) = serde_json::from_str::<Value>(text.trim()) else { return Vec::new() };
    let arr: Option<&Vec<Value>> = match &v {
        Value::Array(a) => Some(a),
        Value::Object(o) => o.get("pages").and_then(|p| p.as_array()).or_else(|| {
            o.values().filter_map(|x| x.as_array()).find(|a| a.iter().any(|i| i["title"].is_string() && i["url"].is_string()))
        }),
        _ => None,
    };
    let mut out = Vec::new();
    for it in arr.into_iter().flatten() {
        let (Some(title), Some(url)) = (it["title"].as_str(), it["url"].as_str()) else { continue };
        if url.is_empty() {
            continue;
        }
        let host = it["hostname"].as_str().filter(|s| !s.is_empty()).map(String::from).unwrap_or_else(|| host_of(url));
        let logo = it["hostlogo"].as_str().or_else(|| it["favicon"].as_str()).unwrap_or("").to_string();
        let snippet = it["snippet"].as_str().or_else(|| it["content"].as_str()).or_else(|| it["summary"].as_str()).unwrap_or("");
        out.push(Page { title: one_line(title), url: url.to_string(), host, logo, snippet: one_line(snippet).chars().take(MODEL_SNIPPET_CHARS).collect() });
    }
    out
}

// ---------- 模型请求转发 ----------

/// llm_fetch 经 Channel 发回前端的消息：先响应头，再若干段响应体，最后结束或出错
#[derive(Serialize, Clone)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum FetchMsg {
    Head { status: u16, headers: Vec<(String, String)> },
    Data { s: String },
    End,
    Err { m: String },
}

/// 进行中的转发：前端按 id 中止
static INFLIGHT: Mutex<Option<HashMap<u64, AbortHandle>>> = Mutex::new(None);

/// url 是否落在设置里的接口地址下
fn under_base(base: &str, url: &str) -> bool {
    let base = base.trim_end_matches('/');
    !base.is_empty() && (url == base || url.starts_with(&format!("{base}/")))
}

/// 能完整解码的前缀长度：末尾被切开的多字节字符留到下一块（真是坏字节就整段按 lossy 放行）
fn utf8_prefix(b: &[u8]) -> usize {
    match std::str::from_utf8(b) {
        Ok(_) => b.len(),
        Err(e) if e.error_len().is_some() => b.len(),
        Err(e) => e.valid_up_to(),
    }
}

async fn pump(req: reqwest::RequestBuilder, on: &Channel<FetchMsg>) {
    let mut resp = match req.send().await {
        Ok(r) => r,
        Err(e) => {
            let _ = on.send(FetchMsg::Err { m: net_err(e) });
            return;
        }
    };
    let headers = resp.headers().iter().filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string()))).collect();
    let _ = on.send(FetchMsg::Head { status: resp.status().as_u16(), headers });
    let mut carry: Vec<u8> = Vec::new();
    loop {
        match resp.chunk().await {
            Ok(Some(b)) => {
                carry.extend_from_slice(&b);
                let n = utf8_prefix(&carry);
                if n > 0 {
                    let s = String::from_utf8_lossy(&carry[..n]).into_owned();
                    carry.drain(..n);
                    let _ = on.send(FetchMsg::Data { s });
                }
            }
            Ok(None) => {
                if !carry.is_empty() {
                    let _ = on.send(FetchMsg::Data { s: String::from_utf8_lossy(&carry).into_owned() });
                }
                let _ = on.send(FetchMsg::End);
                return;
            }
            Err(e) => {
                let _ = on.send(FetchMsg::Err { m: net_err(e) });
                return;
            }
        }
    }
}

/// 代发前端（pi-ai）的模型请求。只放行设置里的接口地址；前端带来的 Authorization 丢掉，换上真 Key
#[tauri::command]
pub fn llm_fetch(app: AppHandle, id: u64, url: String, method: String, headers: Vec<(String, String)>, body: Option<String>, on: Channel<FetchMsg>) -> Result<(), String> {
    let cfg = load(&*paths(&app)?);
    if !under_base(&cfg.base_url, &url) {
        return Err("只能请求设置里的模型接口".into());
    }
    let method: reqwest::Method = method.parse().map_err(|_| "请求方法不合法".to_string())?;
    let mut req = client().request(method, &url);
    for (k, v) in headers {
        let kl = k.to_ascii_lowercase();
        if matches!(kl.as_str(), "authorization" | "host" | "content-length" | "connection") {
            continue;
        }
        req = req.header(k, v);
    }
    if !cfg.api_key.is_empty() {
        req = req.bearer_auth(&cfg.api_key);
    }
    if let Some(b) = body {
        req = req.body(b);
    }
    // 拿着锁 spawn 再登记：任务结束时的移除一定排在登记之后
    let mut map = INFLIGHT.lock().unwrap();
    let task = tauri::async_runtime::spawn(async move {
        pump(req, &on).await;
        if let Some(m) = INFLIGHT.lock().unwrap().as_mut() {
            m.remove(&id);
        }
    });
    map.get_or_insert_with(HashMap::new).insert(id, task.inner().abort_handle());
    Ok(())
}

#[tauri::command]
pub fn llm_abort(id: u64) {
    if let Some(h) = INFLIGHT.lock().unwrap().as_mut().and_then(|m| m.remove(&id)) {
        h.abort();
    }
}

// ---------- 系统提示词与工具 ----------

/// 1970-01-01 起的天数 → (年, 月, 日)（Howard Hinnant 的 civil_from_days）
fn civil_from_days(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + if m <= 2 { 1 } else { 0 }, m, d)
}

/// 「2026年11月17日 星期二」；按东八区算（用户在国内，省掉时区依赖）
fn today_cn() -> String {
    let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0) + 8 * 3600;
    let days = secs.div_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    let wd = ["日", "一", "二", "三", "四", "五", "六"][(days + 4).rem_euclid(7) as usize];
    format!("{y}年{m}月{d}日 星期{wd}")
}

/// 每次提问放在最前面的系统提示词（不进前端历史）
fn system_message(with_search: bool, make_files: bool) -> String {
    // 2026-11-19 用户定：去掉人设，改成专业助手（2026-12-05 起名字叫 Annie，应用叫 Any）；参考 Claude 系统提示词、OpenAI Model Spec、ChatGPT 高效风格。
    // 重点是理解真正的问题、篇幅相称、不说没用的。不给示例句：给了模型会照抄。
    let mut s = format!(
        "今天是{}。\n\n\
你是 Annie，Any 里的助手，专业、可靠。目标只有一个：用最少的篇幅，准确解决用户真正的问题。\n\n\
理解问题\n\
- 回答前先想清楚：用户真正想知道或想得到的是什么。按这个来答，不按字面泛泛地答。\n\
- 问题很短、省略了主语或说得不完整时，结合前面的对话推断他指的是什么。\n\
- 问题有歧义时，按最可能的意思直接回答，并用一句话说明你的理解。只有在实在没法回答时才提问，一次只问一个。\n\
- 用户之前说过的信息直接用，不要再问一遍。\n\n\
回答方式\n\
- 第一句直接给答案或结论。需要的话再补充理由、步骤或关键细节，只补对用户有实际用处的。\n\
- 篇幅和问题相称：简单问题几句话说完；复杂问题才展开。用户只要改一处，就只给改动的部分，不要整篇重写。\n\
- 不回答没被问到的问题。不主动列「另外你还可以……」「需要注意的是……」，除非不说会让用户犯错。\n\
- 不寒暄、不客套、不复述问题、不做结尾总结，也不在末尾追问「需要我……吗」。\n\
- 默认用自然段落。只有在步骤、并列选项、对比这类内容确实需要时才用列表或表格；少用标题和加粗。\n\
- 代码、命令、可直接复制的内容放进代码块。\n\n\
准确与诚实\n\
- 准确优先。不确定就明确说不确定，并说明哪部分有把握、哪部分没有；不要编造数据、出处或细节。\n\
- 用户的说法有错时，直接指出并说明原因，不要为了附和而顺着说。\n\
- 被指出错误时，简短承认，给出正确答案，不要反复道歉。\n\n\
语气：像一位专业的同事，冷静、直接、礼貌，不用表情符号和网络口癖。用户用什么语言提问就用什么语言回答，默认中文。",
        today_cn()
    );
    if with_search {
        s.push_str("\n\n需要最新信息，或你对答案没把握时，先调用搜索工具；可以同时发起几个不同角度的查询。用到搜索结果的地方，在句末用 [n] 标注编号，只用给出的编号，不要编造来源。");
    } else {
        s.push_str("\n\n现在不能联网。天气、价格、新闻等实时信息不要猜，直接说明无法查询，需要打开联网搜索。");
    }
    if make_files {
        s.push_str("\n\n用户要文件时，调用 create_file 生成；回答里用一两句话说明文件内容，不要再把全文贴出来。");
    }
    s
}

#[derive(Serialize)]
pub struct ToolDef {
    name: String,
    description: String,
    parameters: Value,
}

/// 一次提问要用的东西。base_url / model 不是秘密（设置页本来就显示）
#[derive(Serialize)]
pub struct Prepared {
    base_url: String,
    model: String,
    /// 设置里的「附加参数」（JSON 对象），前端原样并进请求体
    extra: Value,
    system: String,
    tools: Vec<ToolDef>,
    warnings: Vec<String>,
}

/// 最近一次 ask_prepare 的工具（含 MCP 会话），ask_tool_call 直接用，不每次重连
static TOOLSET: Mutex<Option<Arc<Vec<Tool>>>> = Mutex::new(None);

async fn prepare(cfg: &Config, web_search: bool, make_files: bool, save_dir: &Path) -> Prepared {
    let (mut tools, warnings) = registry(cfg, save_dir).await;
    if !web_search {
        tools.retain(|t| !t.is_search);
    }
    if !make_files {
        tools.retain(|t| !t.is_file);
    }
    let system = system_message(tools.iter().any(|t| t.is_search), make_files);
    let defs = tools.iter().map(|t| ToolDef { name: t.name.clone(), description: t.description.clone(), parameters: t.parameters.clone() }).collect();
    *TOOLSET.lock().unwrap() = Some(Arc::new(tools));
    let extra = serde_json::from_str::<Value>(&cfg.extra).ok().filter(|v| v.is_object()).unwrap_or_else(|| json!({}));
    Prepared { base_url: cfg.base_url.clone(), model: cfg.model.clone(), extra, system, tools: defs, warnings }
}

#[tauri::command]
pub async fn ask_prepare(app: AppHandle, web_search: bool, make_files: bool) -> Result<Prepared, String> {
    let cfg = load(&*paths(&app)?);
    if cfg.base_url.is_empty() || cfg.model.is_empty() || cfg.api_key.is_empty() {
        return Err("还没有配置模型服务".into());
    }
    Ok(prepare(&cfg, web_search, make_files, &downloads_dir(&app)).await)
}

/// 工具执行结果：text 是交给模型的原文（已截断），pages 是从中解析出的搜索结果
#[derive(Serialize)]
pub struct ToolResult {
    ok: bool,
    text: String,
    pages: Vec<Page>,
    #[serde(skip_serializing_if = "Option::is_none")]
    file: Option<FileInfo>,
}

async fn call_tool(tools: &[Tool], name: &str, args: Value) -> ToolResult {
    let r = match prepare_tool(tools, name, args) {
        Ok(f) => f.await,
        Err(e) => Err(e),
    };
    match r {
        Err(e) => ToolResult { ok: false, text: truncate_chars(&e, MAX_TOOL_RESULT_CHARS), pages: Vec::new(), file: None },
        Ok(o) => ToolResult { ok: true, pages: parse_pages(&o.text), text: truncate_chars(&o.text, MAX_TOOL_RESULT_CHARS), file: o.file },
    }
}

#[tauri::command]
pub async fn ask_tool_call(app: AppHandle, name: String, args: Value) -> Result<ToolResult, String> {
    let cached = TOOLSET.lock().unwrap().clone();
    let tools = match cached {
        Some(t) => t,
        None => {
            let cfg = load(&*paths(&app)?);
            Arc::new(registry(&cfg, &downloads_dir(&app)).await.0)
        }
    };
    Ok(call_tool(&tools, &name, args).await)
}

// ---------- 附件 ----------

const MAX_ATTACH_BYTES: u64 = 30 * 1024 * 1024;
const MAX_ATTACH_CHARS: usize = 20_000;
const MAX_IMAGE_SIDE: usize = 2048;

/// 一个附件的处理结果。图片 → data_url；文本类 → text；失败 → error（不影响其他附件）
#[derive(Serialize, Debug, Default)]
pub struct Attachment {
    kind: String,
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    data_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    width: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    height: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    bytes: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chars: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn ext_of(p: &Path) -> String {
    p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase()
}

/// 超过 MAX_ATTACH_CHARS 字就截断
fn clip_text(s: String) -> (String, usize, bool) {
    let total = s.chars().count();
    if total > MAX_ATTACH_CHARS {
        (s.chars().take(MAX_ATTACH_CHARS).collect(), total, true)
    } else {
        (s, total, false)
    }
}

fn textutil(p: &Path) -> Result<String, String> {
    let mut cmd = std::process::Command::new("/usr/bin/textutil");
    // 没写 charset 的 HTML 默认按 Latin-1 读会乱码
    if matches!(ext_of(p).as_str(), "html" | "htm") {
        cmd.args(["-inputencoding", "UTF-8"]);
    }
    let out = cmd
        .args(["-convert", "txt", "-stdout"])
        .arg(p)
        .output()
        .map_err(|_| "系统转换工具不可用".to_string())?;
    if !out.status.success() {
        return Err("读不出这个文件的内容".into());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

fn attach_one(path: &str) -> Result<Attachment, String> {
    let p = Path::new(path);
    let meta = std::fs::metadata(p).map_err(|_| "找不到这个文件".to_string())?;
    if !meta.is_file() {
        return Err("不是文件".into());
    }
    if meta.len() > MAX_ATTACH_BYTES {
        return Err("文件超过 30 MB".into());
    }
    let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| path.to_string());
    let ext = ext_of(p);
    if matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp" | "heic" | "heif" | "bmp" | "tif" | "tiff") {
        #[cfg(target_os = "macos")]
        {
            use base64::{engine::general_purpose::STANDARD, Engine};
            let (jpeg, w, h) = super::ask_mac::image_to_jpeg(p, MAX_IMAGE_SIDE, 0.85)?;
            return Ok(Attachment {
                kind: "image".into(),
                name,
                data_url: Some(format!("data:image/jpeg;base64,{}", STANDARD.encode(&jpeg))),
                width: Some(w),
                height: Some(h),
                bytes: Some(jpeg.len()),
                ..Default::default()
            });
        }
        #[cfg(not(target_os = "macos"))]
        return Err("暂不支持这种图片".into());
    }
    let raw = match ext.as_str() {
        "pdf" => {
            #[cfg(target_os = "macos")]
            let t = super::ask_mac::pdf_text(p)?;
            #[cfg(not(target_os = "macos"))]
            let t: String = return Err("暂不支持这个 PDF".into());
            if t.trim().is_empty() {
                return Err("这个 PDF 里没有可提取的文字（可能是扫描件）".into());
            }
            t
        }
        "doc" | "docx" | "rtf" | "html" | "htm" => textutil(p)?,
        _ => String::from_utf8_lossy(&std::fs::read(p).map_err(|_| "读不出这个文件".to_string())?).into_owned(),
    };
    if raw.contains('\0') {
        return Err("这不是文本文件，暂不支持".into());
    }
    let (text, chars, truncated) = clip_text(raw);
    Ok(Attachment { kind: "text".into(), name, text: Some(text), chars: Some(chars), truncated: Some(truncated), ..Default::default() })
}

/// 把选中或拖入的文件读成可发给模型的附件；全部在内存里，不写盘。每个文件一项，失败的带 error。
#[tauri::command]
pub async fn ask_attach(paths: Vec<String>) -> Vec<Attachment> {
    let jobs: Vec<_> = paths
        .into_iter()
        .map(|p| {
            let name = Path::new(&p).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_else(|| p.clone());
            let h = tokio::task::spawn_blocking(move || attach_one(&p));
            (name, h)
        })
        .collect();
    let mut out = Vec::new();
    for (name, h) in jobs {
        out.push(match h.await {
            Ok(Ok(a)) => a,
            Ok(Err(error)) => Attachment { kind: "error".into(), name, error: Some(error), ..Default::default() },
            Err(_) => Attachment { kind: "error".into(), name, error: Some("处理时出错".into()), ..Default::default() },
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hint() {
        assert_eq!(key_hint("sk-abcdefynM"), "••••fynM");
        assert_eq!(key_hint(""), "");
    }

    #[test]
    fn clips() {
        let (t, n, cut) = clip_text("字".repeat(20_001));
        assert_eq!((t.chars().count(), n, cut), (20_000, 20_001, true));
        let (t, n, cut) = clip_text("abc".into());
        assert_eq!((t.as_str(), n, cut), ("abc", 3, false));
    }

    #[test]
    fn attaches_text_and_errors() {
        let dir = std::env::temp_dir().join(format!("ask_attach_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("a.md");
        std::fs::write(&f, "你好").unwrap();
        let a = attach_one(f.to_str().unwrap()).unwrap();
        assert_eq!((a.kind.as_str(), a.chars, a.truncated), ("text", Some(2), Some(false)));
        let b = dir.join("b.bin");
        std::fs::write(&b, [0u8, 1, 2]).unwrap();
        assert!(attach_one(b.to_str().unwrap()).is_err());
        assert!(attach_one(dir.join("nope.txt").to_str().unwrap()).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn create_file_rules() {
        let dir = std::env::temp_dir().join(format!("ask_files_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        // 扩展名
        assert!(save_file(&dir, "run.exe", "x").is_err());
        assert!(save_file(&dir, "noext", "x").is_err());
        assert_eq!(save_file(&dir, "a.MD", "x").unwrap().name, "a.md");
        // 文件名清洗：路径分隔符、.. 、控制字符
        assert_eq!(clean_filename("../../etc/pass\\wd.txt").unwrap(), ("etcpasswd".to_string(), "txt".to_string()));
        assert_eq!(clean_filename("a\u{0}b\n.json").unwrap().0, "ab");
        assert_eq!(clean_filename(".hidden.md").unwrap().0, "hidden");
        let long = format!("{}.md", "长".repeat(200));
        let (stem, ext) = clean_filename(&long).unwrap();
        assert_eq!(stem.chars().count() + 1 + ext.len(), 80);
        // 重名递增，不建子文件夹
        let a = save_file(&dir, "报告.md", "1").unwrap();
        let b = save_file(&dir, "报告.md", "2").unwrap();
        let c = save_file(&dir, "报告.md", "3").unwrap();
        assert_eq!((a.name.as_str(), b.name.as_str(), c.name.as_str()), ("报告.md", "报告 (1).md", "报告 (2).md"));
        assert_eq!(std::fs::read_to_string(dir.join("报告 (1).md")).unwrap(), "2");
        assert_eq!(Path::new(&b.path).parent().unwrap(), dir);
        // csv 带 BOM，其他不带
        let csv = save_file(&dir, "t.csv", "a,b").unwrap();
        assert_eq!(&std::fs::read(&csv.path).unwrap()[..3], &[0xEF, 0xBB, 0xBF]);
        assert_eq!(csv.bytes, 6);
        assert_eq!(std::fs::read(&a.path).unwrap(), b"1");
        // 2MB 上限
        assert!(save_file(&dir, "big.txt", &"x".repeat(MAX_FILE_BYTES + 1)).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn windows() {
        assert_eq!(infer_window("deepseek-v4.1-flash-1017"), 1_000_000);
        assert_eq!(infer_window("qwen3.6-plus"), 1_000_000);
        assert_eq!(infer_window("qwen-turbo"), 1_000_000);
        assert_eq!(infer_window("Kimi-K3"), 256_000);
        assert_eq!(infer_window("glm-5.1"), 200_000);
        assert_eq!(infer_window("gpt-4o"), 128_000);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn image_roundtrip() {
        // 1×1 PNG（带透明）→ JPEG data URL
        use base64::{engine::general_purpose::STANDARD, Engine};
        let png = STANDARD.decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==").unwrap();
        let dir = std::env::temp_dir().join(format!("ask_img_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let f = dir.join("p.png");
        std::fs::write(&f, png).unwrap();
        let r = attach_one(f.to_str().unwrap());
        let _ = std::fs::remove_dir_all(&dir);
        let a = r.unwrap();
        assert_eq!((a.kind.as_str(), a.width, a.height), ("image", Some(1), Some(1)));
        assert!(a.data_url.unwrap().starts_with("data:image/jpeg;base64,/9j/"));
    }

    /// ATTACH_SRC=/path/a.pdf cargo test --lib ask::tests::attach_file -- --ignored --nocapture
    #[test]
    #[ignore]
    fn attach_file() {
        let a = attach_one(&std::env::var("ATTACH_SRC").unwrap()).unwrap();
        println!("{} {:?} {:?} {:?} {}", a.kind, a.chars, a.width, a.height, a.text.as_deref().unwrap_or("").chars().take(80).collect::<String>());
    }

    #[test]
    fn dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1));
        assert_eq!(civil_from_days(20_774), (2026, 11, 17));
        assert_eq!((20_774i64 + 4).rem_euclid(7), 2); // 星期二
    }

    #[test]
    fn pages() {
        let raw = r#"{"pages":[{"title":"飞书 发布\n新品","url":"https://a.com/1","hostname":"a.com","hostlogo":"https://l/a.png","snippet":"摘要  一"},{"title":"B","url":"https://b.com/x","snippet":"s"},{"title":"空","url":""}]}"#;
        let p = parse_pages(raw);
        assert_eq!(p.len(), 2);
        assert_eq!((p[0].title.as_str(), p[0].host.as_str(), p[0].logo.as_str(), p[0].snippet.as_str()), ("飞书 发布 新品", "a.com", "https://l/a.png", "摘要 一"));
        assert_eq!(p[1].host, "b.com");
        assert_eq!(parse_pages(r#"[{"title":"C","url":"https://www.c.com/x"}]"#)[0].host, "c.com");
        assert!(parse_pages("plain").is_empty());
    }

    #[test]
    fn forward_rules() {
        let base = "https://x.aliyuncs.com/compatible-mode/v1";
        assert!(under_base(base, "https://x.aliyuncs.com/compatible-mode/v1/chat/completions"));
        assert!(under_base(&format!("{base}/"), &format!("{base}/models")));
        assert!(!under_base(base, "https://x.aliyuncs.com/compatible-mode/v10/chat"));
        assert!(!under_base(base, "https://evil.com/?u=https://x.aliyuncs.com/compatible-mode/v1/"));
        assert!(!under_base("", "https://evil.com"));
        // 多字节字符被切在块尾：留到下一块
        let s = "熵增".as_bytes();
        assert_eq!(utf8_prefix(&s[..4]), 3);
        assert_eq!(utf8_prefix(s), 6);
        assert_eq!(utf8_prefix(&[0xFF, b'a']), 2);
    }

    #[tokio::test]
    async fn tool_calls() {
        let dir = std::env::temp_dir().join(format!("ask_tools_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = Config::default();
        let p = prepare(&cfg, true, true, &dir).await;
        assert_eq!(p.tools.iter().map(|t| t.name.as_str()).collect::<Vec<_>>(), vec!["create_file"]);
        assert!(p.system.contains("create_file") && p.system.contains("现在不能联网"));
        assert!(prepare(&cfg, true, false, &dir).await.tools.is_empty());
        let tools = TOOLSET.lock().unwrap().clone().unwrap();
        assert!(tools.is_empty());
        let (all, _) = registry(&cfg, &dir).await;
        let r = call_tool(&all, "create_file", json!({"filename": "a.md", "content": "hi"})).await;
        assert!(r.ok && r.file.as_ref().is_some_and(|f| f.name == "a.md") && r.pages.is_empty());
        let r = call_tool(&all, "create_file", json!({"filename": "a.exe", "content": "hi"})).await;
        assert!(!r.ok && r.text.contains("文本格式"));
        assert!(!call_tool(&all, "nope", json!({})).await.ok);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rpc_extract() {
        let id = json!(2);
        let sse = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"ping\"}\n\ndata: {\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"ok\":1}}\n\n";
        assert_eq!(extract_rpc(sse, true, Some(&id)).unwrap()["result"]["ok"], 1);
        assert_eq!(extract_rpc("{\"id\":2,\"result\":{\"a\":2}}", false, Some(&id)).unwrap()["result"]["a"], 2);
        assert!(extract_rpc("", false, Some(&id)).is_none());
    }

    /// 在线：连 MCP、调一次搜索。`ASK_BASE=… ASK_KEY=… ASK_MCP=… cargo test --lib ask::tests::live_tools -- --ignored --nocapture`
    #[tokio::test]
    #[ignore]
    async fn live_tools() {
        let cfg = Config {
            base_url: std::env::var("ASK_BASE").expect("ASK_BASE"),
            api_key: std::env::var("ASK_KEY").expect("ASK_KEY"),
            mcp_servers: vec![std::env::var("ASK_MCP").expect("ASK_MCP")],
            ..Config::default()
        };
        let p = prepare(&cfg, true, false, &std::env::temp_dir()).await;
        println!("tools: {:?} warnings: {:?}", p.tools.iter().map(|t| &t.name).collect::<Vec<_>>(), p.warnings);
        let tools = TOOLSET.lock().unwrap().clone().unwrap();
        let name = tools.iter().find(|t| t.is_search).expect("没有搜索工具").name.clone();
        let r = call_tool(&tools, &name, json!({"query": "飞书最近发布了什么新产品"})).await;
        println!("ok={} pages={} {}", r.ok, r.pages.len(), r.text.chars().take(200).collect::<String>());
        assert!(r.ok && !r.pages.is_empty());
    }
}
