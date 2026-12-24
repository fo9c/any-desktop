//! 保留上限与自动清理。所有阈值都集中在 `RetentionPolicy` 里。

use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime};

use rusqlite::Connection;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime};

use super::storage::{self, Db, Paths};

const MINUTE_MS: i64 = 60 * 1000;
const HOUR_MS: i64 = 60 * MINUTE_MS;
const DAY_MS: i64 = 24 * HOUR_MS;

/// 全部保留阈值。改上限只改这里。
pub struct RetentionPolicy;

impl RetentionPolicy {
    /// 监控原始数据保留时长；更早的先合并成每分钟一条再删除
    pub const RAW_KEEP_MS: i64 = 24 * HOUR_MS;
    /// 每分钟数据保留时长；更早的先合并成每小时一条再删除
    pub const MINUTE_KEEP_MS: i64 = 7 * DAY_MS;
    /// 每小时数据保留时长
    pub const HOUR_KEEP_MS: i64 = 90 * DAY_MS;
    /// 每个模块保留的脚本运行记录条数
    pub const SCRIPT_RUNS_PER_MODULE: i64 = 100;
    /// 每次脚本运行保存的输出行数上限
    pub const SCRIPT_OUTPUT_MAX_LINES: usize = 200;
    /// 每次脚本运行保存的输出字节上限
    pub const SCRIPT_OUTPUT_MAX_BYTES: usize = 64 * 1024;
    /// 事件日志表保留时长
    pub const EVENTS_KEEP_MS: i64 = 7 * DAY_MS;
    /// logs/ 下日志文件保留天数
    pub const LOG_FILES_KEEP: Duration = Duration::from_secs(7 * 24 * 3600);
    /// logs/ 总大小上限，超过时从最旧的文件开始删
    pub const LOG_DIR_MAX_BYTES: u64 = 20 * 1024 * 1024;
    /// incremental_vacuum 的执行间隔
    pub const VACUUM_INTERVAL_MS: i64 = 7 * DAY_MS;
    /// 数据根目录超过该大小时向前端发 "storage-warning"
    pub const STORAGE_WARN_BYTES: u64 = 500 * 1024 * 1024;
    /// 网络快照保留时长与行数上限
    pub const NET_SNAPSHOTS_KEEP_MS: i64 = 90 * DAY_MS;
    pub const NET_SNAPSHOTS_MAX: i64 = 5000;
    /// 入口 IP 归属缓存行数上限
    pub const NET_IP_INFO_MAX: i64 = 500;
    /// 网络环境条数上限（超出删最久未见的）
    pub const NET_ENVS_MAX: i64 = 200;
    /// 自动清理的执行间隔
    pub const RUN_INTERVAL: Duration = Duration::from_secs(3600);
}

#[derive(Debug, Default, Serialize, Clone)]
pub struct RetentionReport {
    pub raw_rolled: usize,
    pub minute_rolled: usize,
    pub hour_deleted: usize,
    pub runs_deleted: usize,
    pub events_deleted: usize,
    pub net_deleted: usize,
    pub vacuumed: bool,
}

/// 把 `from` 表里早于 cutoff 的行按 bucket 合并进 `to` 表（与已存在的桶加权合并）。
fn rollup(conn: &Connection, select: &str, to: &str, cutoff: i64) -> rusqlite::Result<()> {
    let sql = format!(
        "INSERT INTO {to}(module_id, ts, v_avg, v_max, ok_rate, n, n_val)
         {select}
         ON CONFLICT(module_id, ts) DO UPDATE SET
           v_avg = CASE WHEN n_val + excluded.n_val = 0 THEN NULL
                        ELSE (COALESCE(v_avg, 0) * n_val + COALESCE(excluded.v_avg, 0) * excluded.n_val)
                             / (n_val + excluded.n_val) END,
           v_max = MAX(COALESCE(v_max, excluded.v_max), COALESCE(excluded.v_max, v_max)),
           ok_rate = (ok_rate * n + excluded.ok_rate * excluded.n) / (n + excluded.n),
           n = n + excluded.n,
           n_val = n_val + excluded.n_val"
    );
    conn.execute(&sql, [cutoff])?;
    Ok(())
}

/// 数据库部分的清理。`now` 由调用方传入，便于测试。
pub fn prune_db(conn: &mut Connection, now: i64) -> rusqlite::Result<RetentionReport> {
    let mut rep = RetentionReport::default();
    let tx = conn.transaction()?;

    // 1. 原始数据 → 每分钟
    let raw_cut = now - RetentionPolicy::RAW_KEEP_MS;
    rollup(
        &tx,
        &format!(
            "SELECT module_id, (ts / {MINUTE_MS}) * {MINUTE_MS}, AVG(value), MAX(value), AVG(ok), COUNT(*), COUNT(value)
             FROM samples_raw WHERE ts < ?1 GROUP BY module_id, ts / {MINUTE_MS}"
        ),
        "samples_min",
        raw_cut,
    )?;
    rep.raw_rolled = tx.execute("DELETE FROM samples_raw WHERE ts < ?1", [raw_cut])?;

    // 2. 每分钟 → 每小时
    let min_cut = now - RetentionPolicy::MINUTE_KEEP_MS;
    rollup(
        &tx,
        &format!(
            "SELECT module_id, (ts / {HOUR_MS}) * {HOUR_MS},
                    CASE WHEN SUM(n_val) = 0 THEN NULL ELSE SUM(COALESCE(v_avg, 0) * n_val) / SUM(n_val) END,
                    MAX(v_max), SUM(ok_rate * n) / SUM(n), SUM(n), SUM(n_val)
             FROM samples_min WHERE ts < ?1 GROUP BY module_id, ts / {HOUR_MS}"
        ),
        "samples_hour",
        min_cut,
    )?;
    rep.minute_rolled = tx.execute("DELETE FROM samples_min WHERE ts < ?1", [min_cut])?;

    // 3. 每小时数据只留 90 天
    rep.hour_deleted = tx.execute(
        "DELETE FROM samples_hour WHERE ts < ?1",
        [now - RetentionPolicy::HOUR_KEEP_MS],
    )?;

    // 4. 脚本记录每个模块只留最近 N 条
    rep.runs_deleted = tx.execute(
        "DELETE FROM script_runs WHERE id IN (
            SELECT id FROM (
                SELECT id, ROW_NUMBER() OVER (PARTITION BY module_id ORDER BY started_ts DESC, id DESC) AS rn
                FROM script_runs
            ) WHERE rn > ?1
        )",
        [RetentionPolicy::SCRIPT_RUNS_PER_MODULE],
    )?;

    // 5. 事件日志
    rep.events_deleted = tx.execute(
        "DELETE FROM events WHERE ts < ?1",
        [now - RetentionPolicy::EVENTS_KEEP_MS],
    )?;

    // 5b. 网络模块的三张表：快照 90 天且最多 5000 行；IP 归属最多 500 行；环境最多 200 条
    rep.net_deleted += tx.execute("DELETE FROM net_snapshots WHERE ts < ?1", [now - RetentionPolicy::NET_SNAPSHOTS_KEEP_MS])?;
    rep.net_deleted += tx.execute(
        "DELETE FROM net_snapshots WHERE rowid IN (SELECT rowid FROM net_snapshots ORDER BY ts DESC LIMIT -1 OFFSET ?1)",
        [RetentionPolicy::NET_SNAPSHOTS_MAX],
    )?;
    rep.net_deleted += tx.execute(
        "DELETE FROM net_ip_info WHERE ip IN (SELECT ip FROM net_ip_info ORDER BY ts DESC LIMIT -1 OFFSET ?1)",
        [RetentionPolicy::NET_IP_INFO_MAX],
    )?;
    rep.net_deleted += tx.execute(
        "DELETE FROM net_envs WHERE id IN (SELECT id FROM net_envs ORDER BY last_seen_ts DESC, id DESC LIMIT -1 OFFSET ?1)",
        [RetentionPolicy::NET_ENVS_MAX],
    )?;
    tx.commit()?;

    // 6. 每周一次 incremental_vacuum
    let last: i64 = storage::meta_get(conn, "last_vacuum_ms")?
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    if now - last >= RetentionPolicy::VACUUM_INTERVAL_MS {
        conn.execute_batch("PRAGMA incremental_vacuum;")?;
        storage::meta_set(conn, "last_vacuum_ms", &now.to_string())?;
        rep.vacuumed = true;
    }
    Ok(rep)
}

/// logs/：删 7 天前的文件；总大小超限时从最旧开始删。返回删除的文件数。
pub fn prune_logs(dir: &Path, now: SystemTime) -> usize {
    let Ok(rd) = fs::read_dir(dir) else { return 0 };
    let mut files: Vec<(std::path::PathBuf, SystemTime, u64)> = rd
        .flatten()
        .filter_map(|e| {
            let m = e.metadata().ok()?;
            m.is_file().then(|| (e.path(), m.modified().unwrap_or(now), m.len()))
        })
        .collect();
    files.sort_by_key(|f| f.1);

    let mut deleted = 0;
    let mut kept = Vec::new();
    for f in files {
        let age = now.duration_since(f.1).unwrap_or_default();
        if age > RetentionPolicy::LOG_FILES_KEEP {
            if fs::remove_file(&f.0).is_ok() {
                deleted += 1;
            }
        } else {
            kept.push(f);
        }
    }
    let mut total: u64 = kept.iter().map(|f| f.2).sum();
    for f in kept {
        if total <= RetentionPolicy::LOG_DIR_MAX_BYTES {
            break;
        }
        if fs::remove_file(&f.0).is_ok() {
            total -= f.2;
            deleted += 1;
        }
    }
    deleted
}

/// 完整跑一轮：数据库 + logs/ + 体积检查。
pub fn run_once<R: Runtime>(app: &AppHandle<R>) {
    let paths = app.state::<Paths>().inner().clone();
    let report = {
        let db = app.state::<Db>();
        let mut conn = db.0.lock().unwrap();
        prune_db(&mut conn, storage::now_ms())
    };
    let logs_deleted = prune_logs(&paths.logs, SystemTime::now());
    match report {
        Ok(r) => storage::append_log(
            &paths,
            &format!(
                "[retention] raw→min {} 行, min→hour {} 行, hour 删 {} 行, 脚本记录删 {} 条, 事件删 {} 条, 网络表删 {} 行, vacuum={}, 日志文件删 {} 个",
                r.raw_rolled, r.minute_rolled, r.hour_deleted, r.runs_deleted, r.events_deleted, r.net_deleted, r.vacuumed, logs_deleted
            ),
        ),
        Err(e) => storage::append_log(&paths, &format!("[retention] 失败：{e}")),
    }
    let size = storage::dir_size(&paths.root);
    if size > RetentionPolicy::STORAGE_WARN_BYTES {
        let _ = app.emit("storage-warning", serde_json::json!({ "bytes": size, "limit": RetentionPolicy::STORAGE_WARN_BYTES }));
    }
}

/// 启动时跑一次，之后每小时一次。
pub fn start<R: Runtime>(app: AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        loop {
            let a = app.clone();
            let _ = tauri::async_runtime::spawn_blocking(move || run_once(&a)).await;
            tokio::time::sleep(RetentionPolicy::RUN_INTERVAL).await;
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    use crate::services::storage::init_schema;

    fn db() -> Connection {
        let c = Connection::open_in_memory().unwrap();
        init_schema(&c).unwrap();
        c
    }

    fn count(c: &Connection, sql: &str) -> i64 {
        c.query_row(sql, [], |r| r.get(0)).unwrap()
    }

    const NOW: i64 = 1_800_000_000_000; // 固定“现在”，保证分钟/小时边界确定

    #[test]
    fn retention_limits() {
        let mut c = db();
        // 原始数据：25 小时前 3 条（同一分钟），1 小时前 2 条
        let t25h = NOW - 25 * HOUR_MS;
        let t25h_min = (t25h / MINUTE_MS) * MINUTE_MS;
        for (dt, v, ok) in [(0, 10.0, 1), (1000, 30.0, 1), (2000, 20.0, 0)] {
            c.execute("INSERT INTO samples_raw VALUES ('m', ?1, ?2, ?3, NULL)", params![t25h_min + dt, v, ok]).unwrap();
        }
        for dt in [0, 1000] {
            c.execute("INSERT INTO samples_raw VALUES ('m', ?1, 5.0, 1, NULL)", params![NOW - HOUR_MS + dt]).unwrap();
        }
        // 每分钟数据：8 天前 2 条（同一小时），1 天前 1 条
        let t8d_hour = ((NOW - 8 * DAY_MS) / HOUR_MS) * HOUR_MS;
        c.execute("INSERT INTO samples_min VALUES ('m', ?1, 10.0, 12.0, 1.0, 4, 4)", [t8d_hour]).unwrap();
        c.execute("INSERT INTO samples_min VALUES ('m', ?1, 20.0, 40.0, 0.5, 4, 4)", [t8d_hour + MINUTE_MS]).unwrap();
        c.execute("INSERT INTO samples_min VALUES ('m', ?1, 1.0, 1.0, 1.0, 1, 1)", [NOW - DAY_MS]).unwrap();
        // 每小时数据：91 天前 2 条，89 天前 1 条
        for t in [NOW - 91 * DAY_MS, NOW - 91 * DAY_MS - HOUR_MS, NOW - 89 * DAY_MS] {
            c.execute("INSERT INTO samples_hour VALUES ('m', ?1, 1.0, 1.0, 1.0, 1, 1)", [(t / HOUR_MS) * HOUR_MS]).unwrap();
        }
        // 脚本记录：模块 a 101 条，模块 b 5 条
        for i in 0..101 {
            c.execute("INSERT INTO script_runs(module_id, started_ts, duration_ms, exit_code, output) VALUES ('a', ?1, 1, 0, '')", [NOW - 1000 + i]).unwrap();
        }
        for i in 0..5 {
            c.execute("INSERT INTO script_runs(module_id, started_ts, duration_ms, exit_code, output) VALUES ('b', ?1, 1, 0, '')", [NOW - i]).unwrap();
        }
        // 事件：8 天前 1 条，今天 1 条
        storage::insert_event(&c, NOW - 8 * DAY_MS, Some("m"), "x", "old").unwrap();
        storage::insert_event(&c, NOW, Some("m"), "x", "new").unwrap();

        let rep = prune_db(&mut c, NOW).unwrap();
        println!("{rep:?}");

        // 原始：25h 前的 3 条被合并删除，只剩 1 小时前 2 条
        assert_eq!(count(&c, "SELECT COUNT(*) FROM samples_raw"), 2);
        assert_eq!(rep.raw_rolled, 3);
        let (avg, max, rate, n): (f64, f64, f64, i64) = c
            .query_row("SELECT v_avg, v_max, ok_rate, n FROM samples_min WHERE ts = ?1", [t25h_min], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .unwrap();
        assert_eq!((avg, max, n), (20.0, 30.0, 3));
        assert!((rate - 2.0 / 3.0).abs() < 1e-9);

        // 每分钟：8 天前 2 条被合并成 1 条小时数据；剩 1 天前 1 条 + 刚合并的 25h 前 1 条
        assert_eq!(count(&c, "SELECT COUNT(*) FROM samples_min"), 2);
        let (h_avg, h_max, h_rate, h_n): (f64, f64, f64, i64) = c
            .query_row("SELECT v_avg, v_max, ok_rate, n FROM samples_hour WHERE ts = ?1", [t8d_hour], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .unwrap();
        assert_eq!((h_avg, h_max, h_n), (15.0, 40.0, 8));
        assert!((h_rate - 0.75).abs() < 1e-9);

        // 每小时：91 天前 2 条删掉，剩 89 天前 1 条 + 8 天前合并来的 1 条
        assert_eq!(rep.hour_deleted, 2);
        assert_eq!(count(&c, "SELECT COUNT(*) FROM samples_hour"), 2);

        // 脚本：a 剩 100 条且删掉的是最旧那条，b 不受影响
        assert_eq!(count(&c, "SELECT COUNT(*) FROM script_runs WHERE module_id = 'a'"), 100);
        assert_eq!(count(&c, &format!("SELECT MIN(started_ts) FROM script_runs WHERE module_id = 'a'")), NOW - 999);
        assert_eq!(count(&c, "SELECT COUNT(*) FROM script_runs WHERE module_id = 'b'"), 5);

        // 事件：只剩今天 1 条
        assert_eq!(count(&c, "SELECT COUNT(*) FROM events"), 1);
        assert!(rep.vacuumed);

        // 第二次运行：数量不变，vacuum 一周内不再执行
        let rep2 = prune_db(&mut c, NOW + 1).unwrap();
        assert_eq!(rep2.raw_rolled + rep2.minute_rolled + rep2.hour_deleted + rep2.runs_deleted, 0);
        assert!(!rep2.vacuumed);
    }

    #[test]
    fn net_tables_limits() {
        let mut c = db();
        // 快照：91 天前 1 行 + 近期 5003 行 → 只剩最新 5000 行
        c.execute("INSERT INTO net_snapshots(ts) VALUES (?1)", [NOW - 91 * DAY_MS]).unwrap();
        for i in 0..5003 {
            c.execute("INSERT INTO net_snapshots(ts) VALUES (?1)", [NOW - 1000 - i]).unwrap();
        }
        // IP 归属 502 行；环境 203 条
        for i in 0..502 {
            c.execute("INSERT INTO net_ip_info(ip, ts) VALUES (?1, ?2)", params![format!("10.0.0.{i}"), NOW - i]).unwrap();
        }
        for i in 0..203 {
            c.execute(
                "INSERT INTO net_envs(fingerprint, name, kind, last_seen_ts) VALUES (?1, 'e', 'wifi', ?2)",
                params![format!("fp{i}"), NOW - i],
            )
            .unwrap();
        }
        let rep = prune_db(&mut c, NOW).unwrap();
        assert_eq!(count(&c, "SELECT COUNT(*) FROM net_snapshots"), 5000);
        assert_eq!(count(&c, "SELECT MIN(ts) FROM net_snapshots"), NOW - 1000 - 4999);
        assert_eq!(count(&c, "SELECT COUNT(*) FROM net_ip_info"), 500);
        assert_eq!(count(&c, "SELECT COUNT(*) FROM net_envs"), 200);
        // 删掉的是最久未见的
        assert_eq!(count(&c, "SELECT MIN(last_seen_ts) FROM net_envs"), NOW - 199);
        assert_eq!(rep.net_deleted, 1 + 3 + 2 + 3);
    }

    #[test]
    fn rollup_merges_into_existing_bucket() {
        let mut c = db();
        let t = ((NOW - 25 * HOUR_MS) / MINUTE_MS) * MINUTE_MS;
        c.execute("INSERT INTO samples_min VALUES ('m', ?1, 10.0, 10.0, 1.0, 1, 1)", [t]).unwrap();
        c.execute("INSERT INTO samples_raw VALUES ('m', ?1, 40.0, 0, NULL)", [t + 500]).unwrap();
        prune_db(&mut c, NOW).unwrap();
        let (avg, max, rate, n): (f64, f64, f64, i64) = c
            .query_row("SELECT v_avg, v_max, ok_rate, n FROM samples_min WHERE ts = ?1", [t], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))
            })
            .unwrap();
        assert_eq!((avg, max, rate, n), (25.0, 40.0, 0.5, 2));
    }

    #[test]
    fn log_dir_limits() {
        // 测试文件也只写在项目文件夹内（src-tauri/target/ 下）
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join(format!("target/test-tmp/logs-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let now = SystemTime::now();
        // 3 个新文件各 8MB（共 24MB > 20MB），1 个 8 天前的小文件
        for name in ["2026-11-01.log", "2026-11-02.log", "2026-11-03.log"] {
            fs::write(dir.join(name), vec![b'x'; 8 * 1024 * 1024]).unwrap();
            std::thread::sleep(Duration::from_millis(20));
        }
        let old = dir.join("old.log");
        fs::write(&old, b"old").unwrap();
        let f = fs::File::options().write(true).open(&old).unwrap();
        f.set_modified(now - Duration::from_secs(8 * 24 * 3600)).unwrap();
        drop(f);

        let deleted = prune_logs(&dir, SystemTime::now());
        let mut left: Vec<String> = fs::read_dir(&dir).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into()).collect();
        left.sort();
        let _ = fs::remove_dir_all(&dir);
        assert_eq!(deleted, 2);
        assert_eq!(left, vec!["2026-11-02.log", "2026-11-03.log"]);
    }
}
