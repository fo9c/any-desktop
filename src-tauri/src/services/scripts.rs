//! 脚本运行：按 module_id 运行 / 停止，超时杀进程，每次运行写入 script_runs。

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tokio::io::{AsyncBufReadExt, BufReader};
use tokio::process::Command;
use tokio::sync::{mpsc, Notify};

use super::modules::{Registry, Source};
use super::monitor::{Level, ModuleStatus};
use super::retention::RetentionPolicy;
use super::storage::{self, Db};

pub const DEFAULT_TIMEOUT_SEC: u64 = 600;
/// 内置模块用这个前缀引用打进包里的资源（开发版则指向项目里的同名文件）。
pub const RESOURCE_PREFIX: &str = "resource:";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OutputLine {
    pub stream: String,
    pub line: String,
    pub ts: i64,
}

#[derive(Clone, Serialize)]
struct OutputEvent {
    module_id: String,
    stream: String,
    line: String,
    ts: i64,
}

#[derive(Clone, Serialize)]
pub struct ExitEvent {
    pub module_id: String,
    pub code: Option<i32>,
    pub duration_ms: i64,
    pub timed_out: bool,
    pub stopped: bool,
}

#[derive(Default)]
pub struct Scripts(Mutex<HashMap<String, Arc<Notify>>>);

/// 解析脚本路径：`resource:scripts/demo.sh` → 开发版项目文件 / 正式版包内资源。
pub fn resolve_path<R: Runtime>(app: &AppHandle<R>, raw: &str) -> Result<PathBuf, String> {
    let Some(rel) = raw.strip_prefix(RESOURCE_PREFIX) else { return Ok(PathBuf::from(raw)) };
    if cfg!(debug_assertions) {
        let p = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join(rel);
        return std::fs::canonicalize(&p).map_err(|e| format!("{}：{e}", p.display()));
    }
    app.path()
        .resolve(rel, tauri::path::BaseDirectory::Resource)
        .map_err(|e| e.to_string())
}

fn shell_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

/// 只保留最后 N 行，且序列化后不超过 64KB（从最旧的开始丢）。
pub fn trim_output(lines: VecDeque<OutputLine>) -> String {
    let mut lines: Vec<OutputLine> = lines.into_iter().collect();
    let skip = lines.len().saturating_sub(RetentionPolicy::SCRIPT_OUTPUT_MAX_LINES);
    lines.drain(..skip);
    loop {
        let s = serde_json::to_string(&lines).unwrap_or_else(|_| "[]".into());
        if s.len() <= RetentionPolicy::SCRIPT_OUTPUT_MAX_BYTES {
            return s;
        }
        if lines.len() <= 1 {
            // 单行就超过上限：截掉这一行的头部
            if let Some(l) = lines.first_mut() {
                let keep = RetentionPolicy::SCRIPT_OUTPUT_MAX_BYTES / 2;
                let mut cut = l.line.len().saturating_sub(keep);
                while !l.line.is_char_boundary(cut) {
                    cut += 1;
                }
                l.line = format!("…{}", &l.line[cut..]);
                if l.line.len() <= keep + 4 {
                    return serde_json::to_string(&lines).unwrap_or_else(|_| "[]".into());
                }
            } else {
                return "[]".into();
            }
        } else {
            lines.remove(0);
        }
    }
}

fn insert_run(conn: &Connection, module_id: &str, started: i64, exit: &ExitEvent, output: &str) -> rusqlite::Result<()> {
    conn.execute(
        "INSERT INTO script_runs(module_id, started_ts, duration_ms, exit_code, timed_out, stopped, output)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![module_id, started, exit.duration_ms, exit.code, exit.timed_out, exit.stopped, output],
    )?;
    // 运行记录上限：插入后立即裁剪，不必等每小时的清理
    conn.execute(
        "DELETE FROM script_runs WHERE module_id = ?1 AND id NOT IN (
            SELECT id FROM script_runs WHERE module_id = ?1 ORDER BY started_ts DESC, id DESC LIMIT ?2)",
        params![module_id, RetentionPolicy::SCRIPT_RUNS_PER_MODULE],
    )?;
    Ok(())
}

async fn kill_group(pid: Option<u32>) {
    if let Some(pid) = pid {
        // 脚本在独立进程组里，整组杀掉，避免留下子进程
        let _ = Command::new("/bin/kill").arg("-KILL").arg(format!("-{pid}")).status().await;
    }
}

#[tauri::command]
pub async fn run_script<R: Runtime>(app: AppHandle<R>, module_id: String) -> Result<ExitEvent, String> {
    let (raw, timeout) = {
        let reg = app.state::<Registry>();
        let r = reg.0.lock().unwrap();
        match r.find(&module_id).and_then(|m| m.source) {
            Some(Source::Script { path, timeout_sec }) => (path, timeout_sec.unwrap_or(DEFAULT_TIMEOUT_SEC)),
            _ => return Err("不是脚本模块".into()),
        }
    };
    let path = resolve_path(&app, &raw)?;
    let stop = Arc::new(Notify::new());
    {
        let scripts = app.state::<Scripts>();
        let mut map = scripts.0.lock().unwrap();
        if map.contains_key(&module_id) {
            return Err("这个脚本已经在运行".into());
        }
        map.insert(module_id.clone(), stop.clone());
    }
    let result = run_inner(&app, &module_id, &path, timeout, stop).await;
    app.state::<Scripts>().0.lock().unwrap().remove(&module_id);
    result
}

async fn run_inner<R: Runtime>(
    app: &AppHandle<R>,
    module_id: &str,
    path: &Path,
    timeout: u64,
    stop: Arc<Notify>,
) -> Result<ExitEvent, String> {
    let started_ms = storage::now_ms();
    let started = Instant::now();
    let _ = app.emit("module-status", running_status(module_id));

    #[cfg(unix)]
    let mut cmd = {
        let mut c = Command::new("/bin/zsh");
        c.arg("-lc").arg(shell_quote(&path.to_string_lossy())).process_group(0);
        c
    };
    #[cfg(not(unix))]
    let mut cmd = {
        let mut c = Command::new("cmd");
        c.arg("/C").arg(path);
        c
    };
    let mut child = cmd
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("无法启动脚本：{e}"))?;
    let pid = child.id();

    let (tx, mut rx) = mpsc::unbounded_channel::<OutputLine>();
    for (stream, reader) in [
        ("stdout", child.stdout.take().map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>)),
        ("stderr", child.stderr.take().map(|s| Box::new(s) as Box<dyn tokio::io::AsyncRead + Unpin + Send>)),
    ] {
        let Some(reader) = reader else { continue };
        let tx = tx.clone();
        let app = app.clone();
        let mid = module_id.to_string();
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(reader).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                let ts = storage::now_ms();
                let _ = app.emit("script-output", OutputEvent { module_id: mid.clone(), stream: stream.into(), line: line.clone(), ts });
                let _ = tx.send(OutputLine { stream: stream.into(), line, ts });
            }
        });
    }
    drop(tx);

    // 收集输出（只保留最后 N 行，避免长时间运行的脚本吃内存）
    let collector = tauri::async_runtime::spawn(async move {
        let mut buf = VecDeque::new();
        while let Some(l) = rx.recv().await {
            if buf.len() == RetentionPolicy::SCRIPT_OUTPUT_MAX_LINES {
                buf.pop_front();
            }
            buf.push_back(l);
        }
        buf
    });

    let (code, timed_out, stopped) = tokio::select! {
        st = child.wait() => (st.map_err(|e| e.to_string())?.code(), false, false),
        _ = tokio::time::sleep(Duration::from_secs(timeout)) => {
            kill_group(pid).await;
            let _ = child.kill().await;
            (None, true, false)
        }
        _ = stop.notified() => {
            kill_group(pid).await;
            let _ = child.kill().await;
            (None, false, true)
        }
    };
    let mut lines = collector.await.unwrap_or_default();
    let note = if timed_out {
        Some(format!("超过 {timeout} 秒，已终止"))
    } else if stopped {
        Some("已手动停止".to_string())
    } else {
        None
    };
    if let Some(n) = &note {
        let l = OutputLine { stream: "stderr".into(), line: n.clone(), ts: storage::now_ms() };
        let _ = app.emit("script-output", OutputEvent { module_id: module_id.into(), stream: l.stream.clone(), line: l.line.clone(), ts: l.ts });
        lines.push_back(l);
    }

    let exit = ExitEvent {
        module_id: module_id.to_string(),
        code,
        duration_ms: started.elapsed().as_millis() as i64,
        timed_out,
        stopped,
    };
    {
        let db = app.state::<Db>();
        let conn = db.0.lock().unwrap();
        if let Err(e) = insert_run(&conn, module_id, started_ms, &exit, &trim_output(lines)) {
            storage::append_log(&app.state(), &format!("[script] 写入运行记录失败：{e}"));
        }
    }
    storage::log_event(
        app,
        Some(module_id),
        "script-exit",
        &format!("退出码 {:?}，耗时 {} ms{}", code, exit.duration_ms, note.map(|n| format!("，{n}")).unwrap_or_default()),
    );
    let _ = app.emit("script-exit", exit.clone());
    if let Some(st) = last_status(app, module_id) {
        let _ = app.emit("module-status", st);
    }
    Ok(exit)
}

#[tauri::command]
pub fn stop_script(scripts: State<'_, Scripts>, module_id: String) -> bool {
    match scripts.0.lock().unwrap().get(&module_id) {
        Some(n) => {
            n.notify_one();
            true
        }
        None => false,
    }
}

fn running_status(module_id: &str) -> ModuleStatus {
    ModuleStatus { module_id: module_id.into(), status: Level::Running, value: None, ts: storage::now_ms(), detail: "运行中".into() }
}

fn last_status<R: Runtime>(app: &AppHandle<R>, module_id: &str) -> Option<ModuleStatus> {
    let db = app.state::<Db>();
    let conn = db.0.lock().unwrap();
    conn.query_row(
        "SELECT started_ts + duration_ms, exit_code, timed_out, stopped, duration_ms FROM script_runs
         WHERE module_id = ?1 ORDER BY started_ts DESC, id DESC LIMIT 1",
        [module_id],
        |r| {
            let ts: i64 = r.get(0)?;
            let code: Option<i32> = r.get(1)?;
            let timed_out: bool = r.get(2)?;
            let stopped: bool = r.get(3)?;
            let dur: i64 = r.get(4)?;
            let (status, detail) = if code == Some(0) {
                (Level::Ok, "成功".to_string())
            } else if stopped {
                (Level::Warn, "已停止".to_string())
            } else if timed_out {
                (Level::Fail, "超时".to_string())
            } else {
                (Level::Fail, format!("失败，退出码 {}", code.map(|c| c.to_string()).unwrap_or("—".into())))
            };
            Ok(ModuleStatus { module_id: module_id.into(), status, value: Some(dur as f64), ts, detail })
        },
    )
    .ok()
}

/// 所有脚本模块的状态：运行中 > 最近一次运行结果。
pub fn script_statuses<R: Runtime>(app: &AppHandle<R>) -> Vec<ModuleStatus> {
    let ids: Vec<String> = {
        let reg = app.state::<Registry>();
        let r = reg.0.lock().unwrap();
        r.effective()
            .into_iter()
            .filter(|m| matches!(m.source, Some(Source::Script { .. })))
            .map(|m| m.id)
            .collect()
    };
    let running: Vec<String> = app.state::<Scripts>().0.lock().unwrap().keys().cloned().collect();
    ids.iter()
        .filter_map(|id| if running.contains(id) { Some(running_status(id)) } else { last_status(app, id) })
        .collect()
}

#[derive(Serialize)]
pub struct ScriptRun {
    pub id: i64,
    pub started_ts: i64,
    pub duration_ms: i64,
    pub exit_code: Option<i32>,
    pub timed_out: bool,
    pub stopped: bool,
    pub output: Vec<OutputLine>,
}

/// 最近的运行记录（最新在前）。只有最新一条带输出，其余输出为空以减小传输量。
#[tauri::command]
pub fn list_script_runs(app: AppHandle, module_id: String, limit: Option<i64>) -> Result<(Vec<ScriptRun>, bool), String> {
    let running = app.state::<Scripts>().0.lock().unwrap().contains_key(&module_id);
    let db = app.state::<Db>();
    let conn = db.0.lock().unwrap();
    let mut s = conn
        .prepare("SELECT id, started_ts, duration_ms, exit_code, timed_out, stopped, output FROM script_runs
                  WHERE module_id = ?1 ORDER BY started_ts DESC, id DESC LIMIT ?2")
        .map_err(|e| e.to_string())?;
    let rows = s
        .query_map(params![module_id, limit.unwrap_or(20)], |r| {
            Ok(ScriptRun {
                id: r.get(0)?,
                started_ts: r.get(1)?,
                duration_ms: r.get(2)?,
                exit_code: r.get(3)?,
                timed_out: r.get(4)?,
                stopped: r.get(5)?,
                output: serde_json::from_str::<Vec<OutputLine>>(&r.get::<_, String>(6)?).unwrap_or_default(),
            })
        })
        .map_err(|e| e.to_string())?;
    let mut out: Vec<ScriptRun> = rows.flatten().collect();
    for r in out.iter_mut().skip(1) {
        r.output.clear();
    }
    Ok((out, running))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(s: &str) -> OutputLine {
        OutputLine { stream: "stdout".into(), line: s.into(), ts: 0 }
    }

    #[test]
    fn output_is_capped() {
        let many: VecDeque<_> = (0..500).map(|i| line(&format!("line {i}"))).collect();
        let v: Vec<OutputLine> = serde_json::from_str(&trim_output(many)).unwrap();
        assert_eq!(v.len(), RetentionPolicy::SCRIPT_OUTPUT_MAX_LINES);
        assert_eq!(v.last().unwrap().line, "line 499");

        let big: VecDeque<_> = (0..200).map(|_| line(&"x".repeat(1000))).collect();
        let s = trim_output(big);
        assert!(s.len() <= RetentionPolicy::SCRIPT_OUTPUT_MAX_BYTES);

        let huge: VecDeque<_> = std::iter::once(line(&"y".repeat(200_000))).collect();
        assert!(trim_output(huge).len() <= RetentionPolicy::SCRIPT_OUTPUT_MAX_BYTES);
    }

    #[test]
    fn insert_run_keeps_last_100() {
        let c = Connection::open_in_memory().unwrap();
        storage::init_schema(&c).unwrap();
        for i in 0..101 {
            let e = ExitEvent { module_id: "a".into(), code: Some(0), duration_ms: 1, timed_out: false, stopped: false };
            insert_run(&c, "a", i, &e, "[]").unwrap();
        }
        let n: i64 = c.query_row("SELECT COUNT(*) FROM script_runs WHERE module_id='a'", [], |r| r.get(0)).unwrap();
        let min: i64 = c.query_row("SELECT MIN(started_ts) FROM script_runs", [], |r| r.get(0)).unwrap();
        assert_eq!((n, min), (100, 1));
    }
}
