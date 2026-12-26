//! 数据管理：占用统计、在访达中显示、导出备份、清除所有数据、卸载。

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use rusqlite::Connection;
use serde::Serialize;
use tauri::{AppHandle, Manager, Runtime, State};

use super::storage::{self, Db, Paths};
use super::{monitor, netwatch};

#[derive(Serialize)]
pub struct StorageUsage {
    pub root: String,
    pub total: u64,
    pub db: u64,
    pub logs: u64,
    pub config: u64,
    pub tmp: u64,
    pub cache: u64,
}

#[tauri::command]
pub fn storage_usage(paths: State<'_, Paths>) -> StorageUsage {
    StorageUsage {
        root: paths.root.to_string_lossy().into_owned(),
        total: storage::dir_size(&paths.root),
        db: storage::dir_size(&paths.db_dir),
        logs: storage::dir_size(&paths.logs),
        config: storage::dir_size(&paths.config),
        tmp: storage::dir_size(&paths.tmp),
        cache: storage::dir_size(&paths.cache),
    }
}

#[tauri::command]
pub fn reveal_data_root(paths: State<'_, Paths>) -> Result<(), String> {
    storage::open_path(&paths.root)
}

#[tauri::command]
pub fn backup_file_name() -> String {
    format!("Any备份-{}.zip", storage::local_time("%Y%m%d-%H%M"))
}

fn add_dir<W: Write + std::io::Seek>(zip: &mut zip::ZipWriter<W>, root: &Path, dir: &Path) -> Result<(), String> {
    // 缓存都能重新下载，不进备份；登录凭证（secrets/）也不进备份
    if dir == root.join("cache") || dir == root.join("secrets") {
        return Ok(());
    }
    let opts = zip::write::SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
    for entry in fs::read_dir(dir).map_err(|e| e.to_string())?.flatten() {
        let p = entry.path();
        let rel = p.strip_prefix(root).map_err(|e| e.to_string())?.to_string_lossy().replace('\\', "/");
        let meta = fs::symlink_metadata(&p).map_err(|e| e.to_string())?;
        if meta.is_dir() {
            zip.add_directory(format!("{rel}/"), opts).map_err(|e| e.to_string())?;
            add_dir(zip, root, &p)?;
        } else if meta.is_file() {
            zip.start_file(rel, opts).map_err(|e| e.to_string())?;
            let bytes = fs::read(&p).map_err(|e| e.to_string())?;
            zip.write_all(&bytes).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// 把数据根目录打包到用户用 dialog 选好的位置（唯一允许写到数据根目录之外的操作）。
#[tauri::command]
pub fn export_backup(paths: State<'_, Paths>, db: State<'_, Db>, dest: String) -> Result<u64, String> {
    let dest = PathBuf::from(dest);
    if dest.starts_with(&paths.root) {
        return Err("备份不能放在数据目录里".into());
    }
    // 先把 WAL 合并回主库，并在打包期间持有锁，保证数据库文件一致
    let conn = db.0.lock().unwrap();
    let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
    let file = fs::File::create(&dest).map_err(|e| format!("无法创建备份文件：{e}"))?;
    let mut zip = zip::ZipWriter::new(file);
    add_dir(&mut zip, &paths.root, &paths.root)?;
    zip.finish().map_err(|e| e.to_string())?;
    drop(conn);
    Ok(fs::metadata(&dest).map(|m| m.len()).unwrap_or(0))
}

/// 从备份 zip 导入并恢复数据（保留本机 secrets/ 设备身份与信任列表），完成后重启 App。
#[tauri::command]
pub fn import_backup<R: Runtime>(app: AppHandle<R>, src: String) -> Result<(), String> {
    let src_path = PathBuf::from(&src);
    if !src_path.is_file() {
        return Err("找不到所选备份文件".into());
    }
    let file = fs::File::open(&src_path).map_err(|e| format!("无法打开备份文件：{e}"))?;
    let mut archive = zip::ZipArchive::new(file).map_err(|_| "不是有效的 Any 备份压缩包".to_string())?;

    // 1. 先校验压缩包里确有 db/data.sqlite 且没有越界路径
    let mut has_db = false;
    for i in 0..archive.len() {
        let entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let Some(enclosed) = entry.enclosed_name() else {
            return Err("备份包内存在非法路径，已中止导入".into());
        };
        if enclosed == Path::new("db/data.sqlite") {
            has_db = true;
        }
    }
    if !has_db {
        return Err("备份包里缺少数据库（db/data.sqlite），无法导入".into());
    }

    // 2. 停后台任务并释放数据库文件句柄
    monitor::stop_all(&app);
    netwatch::stop_all(&app);
    let paths = app.state::<Paths>().inner().clone();
    {
        let db = app.state::<Db>();
        let mut conn = db.0.lock().unwrap();
        *conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
    }

    // 3. 清理旧的 db / ledger_files（保留 secrets/ 不丢失本机互联配对）
    for sub in ["db", "ledger_files"] {
        let dir = paths.root.join(sub);
        if dir.exists() {
            let _ = fs::remove_dir_all(&dir);
        }
    }

    // 4. 安全解压到数据根目录（跳过 secrets/、cache/、tmp/）
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).map_err(|e| e.to_string())?;
        let Some(rel) = entry.enclosed_name() else { continue };
        let first = rel.components().next().and_then(|c| c.as_os_str().to_str()).unwrap_or("");
        if matches!(first, "secrets" | "cache" | "tmp") {
            continue;
        }
        let target = paths.root.join(&rel);
        if entry.is_dir() {
            fs::create_dir_all(&target).map_err(|e| e.to_string())?;
        } else {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).map_err(|e| e.to_string())?;
            }
            let mut out = fs::File::create(&target).map_err(|e| e.to_string())?;
            std::io::copy(&mut entry, &mut out).map_err(|e| e.to_string())?;
        }
    }
    paths.ensure_layout().map_err(|e| e.to_string())?;
    let _ = app.remove_tray_by_id("main-tray");
    super::single_instance::release();
    app.restart();
}

/// 删除整个数据根目录 → 重建空结构 → 重启 App。
#[tauri::command]
pub fn clear_all_data<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    monitor::stop_all(&app);
    netwatch::stop_all(&app);
    let paths = app.state::<Paths>().inner().clone();
    {
        // 关掉数据库文件句柄（换成内存连接），再删目录
        let db = app.state::<Db>();
        let mut conn = db.0.lock().unwrap();
        *conn = Connection::open_in_memory().map_err(|e| e.to_string())?;
    }
    fs::remove_dir_all(&paths.root).map_err(|e| format!("删除失败：{e}"))?;
    paths.ensure_layout().map_err(|e| e.to_string())?;
    let _ = app.remove_tray_by_id("main-tray");
    super::single_instance::release();
    app.restart();
}

#[derive(Serialize)]
pub struct UninstallPlan {
    pub paths: Vec<String>,
    pub launch_agent: String,
    pub app_bundle: Option<String>,
    pub dev: bool,
}

fn uninstall_plan<R: Runtime>(app: &AppHandle<R>) -> Result<UninstallPlan, String> {
    let paths = app.state::<Paths>();
    let id = &app.config().identifier;
    #[cfg(target_os = "macos")]
    let (list, agent, bundle) = {
        let home = app.path().home_dir().map_err(|e| e.to_string())?;
        let lib = home.join("Library");
        let list = vec![
            paths.root.clone(),
            lib.join("Caches").join(id),
            lib.join("WebKit").join(id),
            lib.join("HTTPStorages").join(id),
            lib.join("Saved Application State").join(format!("{id}.savedState")),
        ];
        // tauri-plugin-autostart 默认用 package_info().name 作为 LaunchAgent 名
        let agent = lib.join("LaunchAgents").join(format!("{}.plist", app.package_info().name));
        let bundle = std::env::current_exe().ok().and_then(|exe| {
            exe.ancestors().find(|p| p.extension().map(|e| e == "app").unwrap_or(false)).map(Path::to_path_buf)
        });
        (list, agent, bundle)
    };
    #[cfg(not(target_os = "macos"))]
    let (list, agent, bundle) = {
        let _ = id;
        let bundle = std::env::current_exe().ok();
        (vec![paths.root.clone()], PathBuf::new(), bundle)
    };
    Ok(UninstallPlan {
        paths: list.iter().map(|p| p.to_string_lossy().into_owned()).collect(),
        launch_agent: agent.to_string_lossy().into_owned(),
        app_bundle: bundle.map(|b| b.to_string_lossy().into_owned()),
        dev: cfg!(debug_assertions),
    })
}

#[tauri::command]
pub fn get_uninstall_plan<R: Runtime>(app: AppHandle<R>) -> Result<UninstallPlan, String> {
    uninstall_plan(&app)
}

/// 卸载：开发版只打印路径；正式版逐个删除，再让访达把 .app 移到废纸篓，然后退出。
#[tauri::command]
pub fn uninstall<R: Runtime>(app: AppHandle<R>) -> Result<Vec<String>, String> {
    let plan = uninstall_plan(&app)?;
    if plan.dev {
        println!("[uninstall] 开发版，只打印不删除：");
        for p in plan.paths.iter().chain([&plan.launch_agent]) {
            println!("  {p}");
        }
        println!("  .app: {}", plan.app_bundle.as_deref().unwrap_or("（开发版没有 .app）"));
        return Ok(plan.paths);
    }

    monitor::stop_all(&app);
    netwatch::stop_all(&app);
    {
        use tauri_plugin_autostart::ManagerExt;
        let _ = app.autolaunch().disable();
    }
    let _ = fs::remove_file(&plan.launch_agent);
    {
        let db = app.state::<Db>();
        let mut conn = db.0.lock().unwrap();
        if let Ok(mem) = Connection::open_in_memory() {
            *conn = mem;
        }
    }
    let mut failed = Vec::new();
    for p in &plan.paths {
        let p = Path::new(p);
        if p.exists() && fs::remove_dir_all(p).is_err() {
            failed.push(p.to_string_lossy().into_owned());
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(bundle) = &plan.app_bundle {
        let script = format!(
            "tell application \"Finder\" to delete (POSIX file \"{}\" as alias)",
            bundle.replace('\\', "\\\\").replace('"', "\\\"")
        );
        let _ = std::process::Command::new("/usr/bin/osascript").arg("-e").arg(script).status();
    }
    let _ = app.remove_tray_by_id("main-tray");
    super::single_instance::release();
    app.exit(0);
    Ok(failed)
}
