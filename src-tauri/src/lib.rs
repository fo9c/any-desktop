mod services;

use std::sync::Mutex;

use services::storage::{self, Db, Paths};
use services::{accounts, ask, bili, cache_protocol, collector, data_admin, douyin, lan, lan_web, license, modules, monitor, netwatch, retention, scripts, subs, ledger, youtube, ytdlp};
use tauri::{
    image::Image,
    menu::{MenuBuilder, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, RunEvent, WindowEvent,
};

fn show_main(app: &AppHandle) {
    hide_tray(app);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

#[tauri::command]
fn show_main_window(app: AppHandle) {
    show_main(&app);
}

#[cfg(target_os = "windows")]
fn apply_windows_rounded_corners(window: &tauri::WebviewWindow) {
    // DWMWA_WINDOW_CORNER_PREFERENCE = 33, DWMWCP_ROUND = 2（Windows 11 原生 8px 圆角 + 原生阴影）
    // Windows 10 不支持该属性时会安全忽略，不影响运行。
    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWCP_ROUND: u32 = 2;

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: *mut core::ffi::c_void,
            dw_attribute: u32,
            pv_attribute: *const core::ffi::c_void,
            cb_attribute: u32,
        ) -> i32;
    }

    if let Ok(hwnd) = window.hwnd() {
        let preference = DWMWCP_ROUND;
        unsafe {
            let _ = DwmSetWindowAttribute(
                hwnd.0,
                DWMWA_WINDOW_CORNER_PREFERENCE,
                &preference as *const u32 as *const core::ffi::c_void,
                std::mem::size_of::<u32>() as u32,
            );
        }
    }
}

/// 退出、重启或开始自动更新安装前，先移除系统托盘图标并释放 Windows 单实例锁，
/// 防止 Windows 托盘区残留僵尸图标或新旧进程并存导致双图标。
fn cleanup_before_exit(app: &AppHandle) {
    hide_tray(app);
    let _ = app.remove_tray_by_id("main-tray");
    services::single_instance::release();
}

#[tauri::command]
fn prepare_for_update(app: AppHandle) {
    cleanup_before_exit(&app);
}

#[tauri::command]
fn resize_tray_panel(app: AppHandle, width: f64, height: f64) {
    #[cfg(target_os = "macos")]
    services::tray_panel::resize(&app, width, height);
    #[cfg(not(target_os = "macos"))]
    if let Some(w) = app.get_webview_window("tray") {
        let _ = w.set_size(tauri::LogicalSize::new(width, height));
    }
}

/// 菜单栏小窗口：macOS 用原生面板（tray_panel.rs）；Windows/Linux 用 Tauri 定位弹窗
fn toggle_tray_window(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    if services::tray_panel::is_open() {
        services::tray_panel::hide(app);
    } else {
        services::tray_panel::show(app);
    }
    #[cfg(not(target_os = "macos"))]
    if let Some(w) = app.get_webview_window("tray") {
        if w.is_visible().unwrap_or(false) {
            let _ = w.hide();
        } else {
            use tauri_plugin_positioner::{Position, WindowExt};
            let _ = w.move_window(Position::TrayCenter);
            let _ = w.show();
            let _ = w.set_focus();
        }
    }
}

fn hide_tray(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    services::tray_panel::hide(app);
    #[cfg(not(target_os = "macos"))]
    if let Some(w) = app.get_webview_window("tray") {
        let _ = w.hide();
    }
}

/// 初始化数据根目录、数据库、注册表，并启动清理任务。
fn init_data(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let paths = Paths::new(storage::data_root(app));
    paths.ensure_layout()?;
    let conn = storage::open_db(&paths.db_file())?;
    app.manage(modules::Registry(Mutex::new(modules::load(&paths))));
    app.manage(Db(Mutex::new(conn)));
    storage::append_log(&paths, &format!("[start] 版本 {}，数据目录 {}", app.package_info().version, paths.root.display()));
    app.manage(paths);
    retention::start(app.clone());
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if !services::single_instance::acquire_or_focus_existing() {
        return;
    }

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_positioner::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(monitor::Monitor::default())
        .manage(netwatch::NetWatch::default())
        .manage(scripts::Scripts::default())
        .manage(collector::Locks::default())
        .manage(bili::Locks::default())
        .manage(douyin::Locks::default())
        .manage(youtube::Locks::default())
        .manage(lan::LanState::default())
        // 界面读本地缓存文件（只放行 cache/），回包在主线程，见 cache_protocol.rs
        .register_asynchronous_uri_scheme_protocol(cache_protocol::SCHEME, cache_protocol::handle)
        .invoke_handler(tauri::generate_handler![
            show_main_window,
            prepare_for_update,
            resize_tray_panel,
            modules::list_modules,
            modules::sync_builtins,
            monitor::get_statuses,
            monitor::get_series,
            netwatch::netwatch_overview,
            netwatch::netwatch_timeline,
            netwatch::netwatch_rename_env,
            netwatch::netwatch_set_enabled,
            netwatch::netwatch_probe_now,
            scripts::run_script,
            scripts::stop_script,
            scripts::list_script_runs,
            data_admin::storage_usage,
            data_admin::reveal_data_root,
            data_admin::backup_file_name,
            data_admin::export_backup,
            data_admin::import_backup,
            data_admin::clear_all_data,
            data_admin::get_uninstall_plan,
            data_admin::uninstall,
            license::license_sign,
            license::license_verify,
            license::license_local_device_id,
            collector::collector_resolve,
            collector::collector_save,
            collector::collector_history,
            collector::collector_forget,
            collector::collector_copy,
            collector::collector_local,
            collector::collector_reveal,
            services::matte::matte_run,
            services::matte::matte_paste,
            services::matte::matte_save,
            services::matte::matte_copy,
            services::matte::matte_clear,
            services::ai_engine::ai_engine_status,
            services::ai_engine::ai_engine_download,
            services::ai_engine::ai_engine_clear,
            services::imgtool::ocr_run,
            services::imgtool::ocr_detect_silent,
            services::imgtool::imgconv_run,
            services::imgtool::imgtool_paste,
            services::imgtool::imgtool_save,
            services::imgtool::imgtool_copy,
            services::imgtool::imgtool_clear,
            services::vidtrim::vidtrim_engine_status,
            services::vidtrim::vidtrim_download_engine,
            services::vidtrim::vidtrim_open,
            services::vidtrim::vidtrim_export,
            services::vidtrim::vidtrim_save,
            services::vidtrim::vidtrim_copy,
            services::vidtrim::vidtrim_clear,
            services::vidtrim::media_paste,
            services::fx::fx_cache_get,
            services::fx::fx_table_refresh,
            services::fx::fx_rate,
            services::fx::fx_history,
            services::fx::fx_prefs_get,
            services::fx::fx_prefs_set,
            bili::bili_resolve,
            bili::bili_local,
            bili::bili_save,
            bili::bili_copy,
            bili::bili_history,
            youtube::youtube_resolve,
            youtube::youtube_save,
            youtube::youtube_copy,
            youtube::youtube_history,
            ytdlp::yt_status,
            ytdlp::yt_import,
            ytdlp::yt_forget,
            douyin::douyin_resolve,
            douyin::douyin_local,
            douyin::douyin_save,
            douyin::douyin_copy,
            douyin::douyin_save_music,
            douyin::douyin_copy_music,
            douyin::douyin_history,
            accounts::bili_status,
            accounts::bili_qr_start,
            accounts::bili_qr_poll,
            accounts::bili_logout,
            ask::ask_config_get,
            ask::ask_config_set,
            ask::ask_config_clear,
            ask::ask_models,
            ask::ask_mcp_test,
            ask::ask_prepare,
            ask::ask_tool_call,
            ask::llm_fetch,
            ask::llm_abort,
            ask::ask_attach,
            ask::ask_open_url,
            ask::ask_open_file,
            ask::ask_reveal,
            subs::subs_list,
            subs::subs_group_save,
            subs::subs_group_delete,
            subs::subs_save,
            subs::subs_delete,
            subs::subs_restore,
            subs::subs_set_voided,
            subs::subs_mark_paid,
            subs::subs_group_reorder,
            subs::subs_payments,
            subs::subs_step_back,
            subs::subs_rates,
            subs::subs_fetch_logo,
            ledger::ledger_list,
            ledger::ledger_account_save,
            ledger::ledger_account_order,
            ledger::ledger_ident_order,
            ledger::ledger_account_delete,
            ledger::ledger_ident_save,
            ledger::ledger_ident_delete,
            ledger::ledger_file_add,
            ledger::ledger_file_add_text,
            ledger::ledger_file_open,
            ledger::ledger_file_delete,
            lan::lan_state,
            lan::lan_update_config,
            lan::lan_probe_addr,
            lan::lan_reconnect_all,
            lan::lan_reconnect_peer,
            lan::lan_pair_request,
            lan::lan_pair_respond,
            lan::lan_unpair,
            lan::lan_send_text,
            lan::lan_send_files,
            lan::lan_send_bytes,
            lan::lan_send_clipboard,
            lan::lan_sync_now,
            lan::lan_respond_transfer,
            lan::lan_copy_transfer_file,
            lan::lan_open_transfer_file,
            lan::lan_reveal_transfer_file,
            lan::lan_clear_transfers,
            lan::lan_retry_transfer,
            lan::lan_cancel_queued_transfer,
            lan_web::lan_mobile_status,
            lan_web::lan_mobile_start,
            lan_web::lan_mobile_refresh,
            lan_web::lan_mobile_stop,
        ])
        .setup(|app| {
            init_data(app.handle())?;
            monitor::reconcile(app.handle());
            netwatch::start(app.handle());
            lan::start(app.handle());

            // 主窗口底层材质：改用干净的 UnderWindowBackground（避免旧 Sidebar 材质把左侧露出的留白染成生硬灰色块）
            #[cfg(target_os = "macos")]
            if let Some(main) = app.get_webview_window("main") {
                use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial};
                apply_vibrancy(&main, NSVisualEffectMaterial::UnderWindowBackground, None, None)
                    .expect("apply_vibrancy 仅支持 macOS");
            }
            #[cfg(target_os = "windows")]
            if let Some(main) = app.get_webview_window("main") {
                // 移除生硬的原生 Win32 白标题栏，改用无边框 + Windows 11 原生 8px DWM 圆角与系统阴影
                let _ = main.set_decorations(false);
                let _ = main.set_shadow(true);
                apply_windows_rounded_corners(&main);
            }
            // 菜单栏小窗口：macOS 用原生面板 + 系统弹窗毛玻璃；Windows 同样启用原生 8px DWM 圆角
            #[cfg(target_os = "macos")]
            if let Some(tray) = app.get_webview_window("tray") {
                use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial, NSVisualEffectState};
                services::tray_panel::install(&tray);
                let _ = apply_vibrancy(&tray, NSVisualEffectMaterial::Popover, Some(NSVisualEffectState::Active), Some(18.0));
            }
            #[cfg(target_os = "windows")]
            if let Some(tray) = app.get_webview_window("tray") {
                apply_windows_rounded_corners(&tray);
            }

            // 托盘菜单
            let open = MenuItemBuilder::with_id("open", "打开主窗口").build(app)?;
            let quit = MenuItemBuilder::with_id("quit", "退出").build(app)?;
            let menu = MenuBuilder::new(app).items(&[&open]).separator().items(&[&quit]).build()?;

            TrayIconBuilder::with_id("main-tray")
                .icon(Image::from_bytes(include_bytes!("../icons/tray.png"))?)
                .icon_as_template(true)
                .tooltip("Any")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => show_main(app),
                    "quit" => {
                        cleanup_before_exit(app);
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    let app = tray.app_handle();
                    tauri_plugin_positioner::on_tray_event(app, &event);
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        toggle_tray_window(app);
                    }
                })
                .build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| match (window.label(), event) {
            // 关闭主窗口只隐藏
            ("main", WindowEvent::CloseRequested { api, .. }) => {
                api.prevent_close();
                let _ = window.hide();
            }
            // 托盘小窗口失焦自动收起；macOS 鼠标正在菜单栏图标上时交给图标点击处理，避免「先收起又被点开」
            ("tray", WindowEvent::Focused(false)) => {
                #[cfg(target_os = "macos")]
                if !services::tray_panel::cursor_on_tray(window.app_handle()) {
                    hide_tray(window.app_handle());
                }
                #[cfg(not(target_os = "macos"))]
                hide_tray(window.app_handle());
            }
            _ => {}
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            cleanup_before_exit(app);
        }
        // 点击 Dock 图标时重新显示主窗口
        #[cfg(target_os = "macos")]
        if let RunEvent::Reopen { has_visible_windows: false, .. } = event {
            show_main(app);
        }
        let _ = (app, event);
    });
}
