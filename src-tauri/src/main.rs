// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
mod api;
mod config;
mod notification;
mod translation;
mod utils;

use crate::translation::translate_text;

use crate::api::clipboard::{
    get_history_all, get_history_id, get_history_part, get_history_search, ClipboardWatcher,
};
use crate::api::explorer::{
    add_custom_app_index, create_app_index_to_sql, create_file_index_to_sql,
    delete_custom_app_index, get_custom_app_indexes, open_explorer, read_app_info,
    read_file_to_base64, read_icns_to_base64,
};
use crate::api::hosts::{
    flush_dns, read_hosts, read_hosts_all, read_hosts_raw, write_hosts, write_hosts_all,
    write_hosts_raw,
};
use crate::api::screenshot::{
    capture_screen, capture_screen_binary, delete_screenshot, save_screenshot,
};
use crate::api::shell::{
    append_txt, clipboard_control, get_file_icon, open_app, open_environment_variables, open_file,
    open_url, probe_python_interpreter, read_txt, resolve_search_path, run_python_plugin,
    run_python_script, write_txt,
};
use crate::config::plugins::{
    create_jsx_plugin, create_plugin, load_plugin_editor, load_plugins, update_plugin,
    valid_plugin_id,
};
use crate::config::{
    app_settings, clear_plugin_settings_data, hotkey_settings, index_initialization_flags_present,
    index_settings, plugin_settings, plugin_settings_map, save_index_initialization_flags,
    save_index_settings_data, save_last_file_index_rebuild_at, save_onboarding_completed,
    save_plugin_settings_data, save_setting_data, save_snippet_settings_data, snippet_settings,
};
use crate::notification::{NotificationInput, NotificationLevel, NotificationManager};
use crate::utils::database::{FileIndex, IndexSQL, RecordSQL};
use crate::utils::dirs::get_app_dir;
use crate::utils::window::set_window_show;
use auto_launch::AutoLaunchBuilder;
use serde::{Deserialize, Serialize};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, TrayIconEvent},
    App, AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder,
};
use tauri_plugin_global_shortcut::{
    GlobalShortcutExt, Modifiers, Shortcut, ShortcutEvent, ShortcutState,
};
use utils::ocr::ocr_image;

#[derive(Deserialize)]
struct FrontendLogEntry {
    level: String,
    message: String,
}

#[tauri::command]
fn write_frontend_logs(window: tauri::WebviewWindow, entries: Vec<FrontendLogEntry>) {
    for entry in entries.into_iter().take(100) {
        utils::diagnostics::write_frontend_log(window.label(), &entry.level, &entry.message);
    }
}

static HOTKEY_CAPTURE_ACTIVE: AtomicBool = AtomicBool::new(false);
static HOTKEY_CAPTURE_BINDINGS: OnceLock<Mutex<Option<HotkeyBindings>>> = OnceLock::new();
static HOTKEY_REGISTRATION_LOCK: Mutex<()> = Mutex::new(());
static INDEX_SETTINGS_LOCK: Mutex<()> = Mutex::new(());
static FILE_INDEX_RUNNING: AtomicBool = AtomicBool::new(false);
static FIRST_RUN_ONBOARDING_ACTIVE: AtomicBool = AtomicBool::new(false);
const FILE_INDEX_REFRESH_INTERVAL_SECS: i64 = 10 * 60 * 60;
const FILE_INDEX_STARTUP_DELAY: Duration = Duration::from_secs(15);
const ONBOARDING_WINDOW_LABEL: &str = "onboarding-guide";
const ONBOARDING_WINDOW_WIDTH: f64 = 860.0;
const ONBOARDING_WINDOW_HEIGHT: f64 = 620.0;

fn current_unix_timestamp() -> Result<i64, String> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .map_err(|error| format!("读取系统时间失败: {error}"))
}

fn file_index_refresh_due(last_rebuild_at: Option<i64>, now: i64) -> bool {
    match last_rebuild_at {
        Some(timestamp) if timestamp <= now => now - timestamp >= FILE_INDEX_REFRESH_INTERVAL_SECS,
        Some(_) => true,
        None => true,
    }
}

#[cfg(test)]
mod file_index_refresh_tests {
    use super::*;

    #[test]
    fn refresh_is_due_at_ten_hours_and_for_missing_or_future_timestamps() {
        let now = 100_000;
        assert!(file_index_refresh_due(None, now));
        assert!(!file_index_refresh_due(
            Some(now - FILE_INDEX_REFRESH_INTERVAL_SECS + 1),
            now
        ));
        assert!(file_index_refresh_due(
            Some(now - FILE_INDEX_REFRESH_INTERVAL_SECS),
            now
        ));
        assert!(file_index_refresh_due(Some(now + 1), now));
    }
}

// Report persisted results through the same notification manager as plugins and UI actions.
fn index_scan_notification(label: &str, result: Result<i64, String>) -> NotificationInput {
    let (level, title, message) = match result {
        Ok(count) => (
            NotificationLevel::Success,
            format!("{label}扫描完成"),
            format!("当前{label}索引共 {count} 条。"),
        ),
        Err(error) => (NotificationLevel::Error, format!("{label}扫描失败"), error),
    };
    NotificationInput {
        level,
        title,
        source_icon: None,
        message: Some(message.chars().take(4_000).collect()),
        actions: Vec::new(),
        duration_ms: None,
    }
}

fn notify_index_scan_result(app: &AppHandle, label: &str, result: Result<i64, String>) {
    if let Err(error) = notify(app.clone(), index_scan_notification(label, result)) {
        eprintln!("发送{label}扫描结果通知失败: {error}");
    }
}

fn rebuild_app_index_blocking(app: AppHandle) -> Result<(), String> {
    let result = create_app_index_to_sql(app.clone());
    let summary = match &result {
        Ok(()) => IndexSQL::new()
            .app_index_count()
            .map_err(|error| format!("扫描已完成，但读取应用索引数量失败: {error}")),
        Err(error) => Err(error.clone()),
    };
    notify_index_scan_result(&app, "应用", summary);
    result
}

#[cfg(test)]
mod index_scan_notification_tests {
    use super::*;

    #[test]
    fn success_reports_persisted_count_including_empty_indexes() {
        for count in [0, 1234] {
            let input = index_scan_notification("文件", Ok(count));
            assert_eq!(input.level, NotificationLevel::Success);
            assert_eq!(input.title, "文件扫描完成");
            assert_eq!(input.message, Some(format!("当前文件索引共 {count} 条。")));
            assert!(input.validate().is_ok());
        }
    }

    #[test]
    fn failure_preserves_reason_and_requires_manual_dismissal() {
        let input = index_scan_notification("应用", Err("读取应用目录失败".into()));
        assert_eq!(input.level, NotificationLevel::Error);
        assert_eq!(input.title, "应用扫描失败");
        assert_eq!(input.message.as_deref(), Some("读取应用目录失败"));
        assert_eq!(input.duration_ms, None);
        assert!(input.validate().is_ok());
    }

    #[test]
    fn long_error_stays_within_notification_limit() {
        let input = index_scan_notification("文件", Err("错".repeat(5000)));
        assert_eq!(input.message.as_ref().unwrap().chars().count(), 4000);
        assert!(input.validate().is_ok());
    }
}

fn rebuild_file_index_blocking(app: AppHandle) -> Result<(), String> {
    if FILE_INDEX_RUNNING.swap(true, Ordering::AcqRel) {
        let error = "文件索引任务已在运行".to_string();
        notify_index_scan_result(&app, "文件", Err(error.clone()));
        return Err(error);
    }

    let result = (|| {
        let service = app.state::<Mutex<api::file_watcher::FileIndexUpdateService>>();
        service.lock().unwrap().begin_rebuild()?;

        let scan_result = create_file_index_to_sql(app.clone());
        let finish_result = service.lock().unwrap().finish_rebuild_and_wait();

        scan_result?;
        finish_result?;
        if service.lock().unwrap().status() == api::file_watcher::IndexStatus::Stale {
            return Err("文件索引重建后的增量补写失败".to_string());
        }

        save_last_file_index_rebuild_at(current_unix_timestamp()?)
            .map_err(|error| format!("保存文件索引重建时间失败: {error}"))
    })();

    let summary = match &result {
        Ok(()) => IndexSQL::new()
            .file_index_count()
            .map_err(|error| format!("扫描已完成，但读取文件索引数量失败: {error}")),
        Err(error) => Err(error.clone()),
    };
    FILE_INDEX_RUNNING.store(false, Ordering::Release);
    notify_index_scan_result(&app, "文件", summary);
    result
}

fn emit_notification_state(app: &AppHandle, manager: &Mutex<NotificationManager>) {
    let snapshot = manager.lock().unwrap();
    let payload = serde_json::json!({
        "notifications": snapshot.notifications(),
        "enabled": snapshot.is_enabled(),
        "paused": snapshot.is_paused(),
    });
    drop(snapshot);
    let _ = app.emit("notification-state", payload);
}

#[tauri::command(rename_all = "camelCase")]
fn notify(app: AppHandle, notification: NotificationInput) -> Result<Option<String>, String> {
    println!("[notification] notify command entered");
    notification::validate_input(&notification)?;
    let state = app.state::<Mutex<NotificationManager>>();
    let added = state.lock().unwrap().enqueue(notification);
    println!("[notification] enqueue completed: {}", added.is_some());
    emit_notification_state(&app, &state);
    println!("[notification] state emitted");
    if added.is_some() && !state.lock().unwrap().is_paused() && state.lock().unwrap().is_enabled() {
        let ui_app = app.clone();
        let _ = app.run_on_main_thread(move || {
            println!("[notification] ui dispatch started");
            if let Some(window) = ui_app.get_webview_window("notification") {
                if let Err(error) = window.show() {
                    eprintln!("[notification] show window failed: {error}");
                }
            } else {
                eprintln!("[notification] window was not pre-created; notification queued");
            }
        });
        println!("[notification] ui dispatch queued");
    }
    println!("[notification] notify command returning");
    Ok(added.map(|item| item.id))
}

#[tauri::command]
fn get_notifications(state: tauri::State<'_, Mutex<NotificationManager>>) -> serde_json::Value {
    let manager = state.lock().unwrap();
    serde_json::json!({
        "notifications": manager.notifications(),
        "enabled": manager.is_enabled(),
        "paused": manager.is_paused(),
    })
}

#[tauri::command(rename_all = "camelCase")]
fn set_notification_hovered(app: AppHandle, id: String, hovered: bool) -> Result<(), String> {
    let state = app.state::<Mutex<NotificationManager>>();
    state.lock().unwrap().set_notification_hovered(&id, hovered);
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
fn set_notification_collapsed(app: AppHandle, id: String, collapsed: bool) -> Result<(), String> {
    let state = app.state::<Mutex<NotificationManager>>();
    state
        .lock()
        .unwrap()
        .set_notification_collapsed(&id, collapsed);
    emit_notification_state(&app, &state);
    Ok(())
}
#[tauri::command(rename_all = "camelCase")]
fn dismiss_notification(app: AppHandle, id: String) -> Result<(), String> {
    let state = app.state::<Mutex<NotificationManager>>();
    state.lock().unwrap().dismiss(&id);
    emit_notification_state(&app, &state);
    hide_notification_window_if_empty(&app, &state);
    Ok(())
}

fn hide_notification_window_if_empty(app: &AppHandle, state: &Mutex<NotificationManager>) {
    let manager = state.lock().unwrap();
    if manager.notifications().is_empty() || manager.is_paused() || !manager.is_enabled() {
        if let Some(window) = app.get_webview_window("notification") {
            let _ = window.hide();
        }
    }
}

#[tauri::command(rename_all = "camelCase")]
fn set_notifications_enabled(app: AppHandle, enabled: bool) -> Result<(), String> {
    let state = app.state::<Mutex<NotificationManager>>();
    state.lock().unwrap().set_enabled(enabled);
    emit_notification_state(&app, &state);
    if !enabled {
        if let Some(window) = app.get_webview_window("notification") {
            window.hide().map_err(|error| error.to_string())?;
        }
    } else if !state.lock().unwrap().is_paused()
        && !state.lock().unwrap().notifications().is_empty()
    {
        ensure_notification_window(&app)?;
        if let Some(window) = app.get_webview_window("notification") {
            window.show().map_err(|error| error.to_string())?;
        }
    } else if let Some(window) = app.get_webview_window("notification") {
        window.hide().map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
fn set_notifications_paused(app: AppHandle, paused: bool) -> Result<(), String> {
    let state = app.state::<Mutex<NotificationManager>>();
    {
        let mut manager = state.lock().unwrap();
        let was_paused = manager.is_paused();
        manager.set_paused(paused);
        if was_paused && !paused {
            manager.reset_warning_durations();
        }
    }
    emit_notification_state(&app, &state);
    if paused {
        if let Some(window) = app.get_webview_window("notification") {
            window.hide().map_err(|error| error.to_string())?;
        }
    } else if !state.lock().unwrap().notifications().is_empty()
        && state.lock().unwrap().is_enabled()
    {
        ensure_notification_window(&app)?;
        if let Some(window) = app.get_webview_window("notification") {
            window.show().map_err(|error| error.to_string())?;
        }
    } else if let Some(window) = app.get_webview_window("notification") {
        window.hide().map_err(|error| error.to_string())?;
    }
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
fn invoke_notification_action(
    app: AppHandle,
    id: String,
    action_index: usize,
) -> Result<(), String> {
    let state = app.state::<Mutex<NotificationManager>>();
    let action = {
        let manager = state.lock().unwrap();
        let notification = manager
            .notifications()
            .into_iter()
            .find(|item| item.id == id)
            .ok_or_else(|| "通知不存在".to_string())?;
        notification
            .actions
            .get(action_index)
            .cloned()
            .ok_or_else(|| "通知操作不存在".to_string())?
    };
    notification::action::execute_action(&action)?;
    state.lock().unwrap().dismiss(&id);
    emit_notification_state(&app, &state);
    hide_notification_window_if_empty(&app, &state);
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
fn notification_window_resize(app: AppHandle, width: f64, height: f64) -> Result<(), String> {
    if !width.is_finite() || !height.is_finite() || width <= 0.0 || height <= 0.0 {
        return Err("通知窗口尺寸无效".into());
    }
    if let Some(window) = app.get_webview_window("notification") {
        window
            .set_size(tauri::LogicalSize::new(width.min(480.0), height.min(800.0)))
            .map_err(|error| error.to_string())?;
        position_notification_window(&app, &window)?;
    }
    Ok(())
}

fn ensure_notification_window(app: &AppHandle) -> Result<(), String> {
    if app.get_webview_window("notification").is_none() {
        println!("[notification] building notification window");
        let url = WebviewUrl::App("index.html?window=notification".into());
        WebviewWindowBuilder::new(app, "notification", url)
            .data_directory(
                crate::utils::dirs::app_data_dir()
                    .map_err(|e| e.to_string())?
                    .join("webview"),
            )
            .title("Lark Notification")
            .inner_size(380.0, 120.0)
            .min_inner_size(320.0, 60.0)
            .max_inner_size(480.0, 800.0)
            .decorations(false)
            // Keep the window surface transparent so only the rounded notification cards are visible.
            .transparent(true)
            .shadow(false)
            .resizable(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .focused(false)
            .visible(false)
            .build()
            .map_err(|error| format!("创建通知窗口失败：{error}"))?;
        println!("[notification] notification window built");
        // 新 WebView 尚未完成加载时读取 inner_size/current_monitor 可能阻塞。
        // 先让窗口进入消息循环，尺寸同步后由 notification_window_resize 定位。
        return Ok(());
    }
    if let Some(window) = app.get_webview_window("notification") {
        println!("[notification] positioning existing notification window");
        position_notification_window(app, &window)?;
        println!("[notification] existing notification window positioned");
    }
    Ok(())
}

fn onboarding_window_size(app: &AppHandle) -> (f64, f64) {
    let monitor = app
        .get_webview_window("skylark")
        .and_then(|main| main.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(monitor) = monitor else {
        return (ONBOARDING_WINDOW_WIDTH, ONBOARDING_WINDOW_HEIGHT);
    };

    let scale = monitor.scale_factor();
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let work = monitor.work_area();
    let available_width = work.size.width as f64 / scale - 32.0;
    let available_height = work.size.height as f64 / scale - 32.0;
    (
        ONBOARDING_WINDOW_WIDTH.min(available_width.max(360.0)),
        ONBOARDING_WINDOW_HEIGHT.min(available_height.max(320.0)),
    )
}

fn show_main_window(app: &AppHandle, focus: bool) -> Result<(), String> {
    let window = app
        .get_webview_window("skylark")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    window.show().map_err(|error| error.to_string())?;
    if focus {
        window.set_focus().map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn ensure_onboarding_window(app: &AppHandle, focus: bool) -> Result<(), String> {
    if let Some(window) = app.get_webview_window(ONBOARDING_WINDOW_LABEL) {
        window.show().map_err(|error| error.to_string())?;
        window.center().map_err(|error| error.to_string())?;
        if focus {
            window.set_focus().map_err(|error| error.to_string())?;
        }
        return Ok(());
    }

    let (width, height) = onboarding_window_size(app);
    WebviewWindowBuilder::new(
        app,
        ONBOARDING_WINDOW_LABEL,
        WebviewUrl::App("onboarding.html".into()),
    )
    .title("Lark 新手向导")
    .data_directory(
        crate::utils::dirs::app_data_dir()
            .map_err(|e| e.to_string())?
            .join("webview"),
    )
    .inner_size(width, height)
    .center()
    .decorations(false)
    .transparent(false)
    .shadow(true)
    .closable(false)
    .resizable(false)
    .always_on_top(false)
    .skip_taskbar(false)
    .focused(focus)
    .visible(true)
    .build()
    .map(|_| ())
    .map_err(|error| format!("创建新手向导窗口失败：{error}"))
}

#[tauri::command]
fn open_onboarding(app: AppHandle) -> Result<(), String> {
    // 同步 IPC 在主线程执行；此时直接调用 run_on_main_thread 仍会立即执行闭包。
    // 先切到异步运行时，再把 WebView 创建投递回主事件循环，保证当前 invoke 先返回。
    let scheduler = app.clone();
    tauri::async_runtime::spawn(async move {
        let window_app = scheduler.clone();
        if let Err(error) = scheduler.run_on_main_thread(move || {
            if let Err(error) = ensure_onboarding_window(&window_app, true) {
                eprintln!("[onboarding] settings window creation failed: {error}");
            } else if let Err(error) = window_app.emit("onboarding-main-reset-request", ()) {
                eprintln!("[onboarding] main window reset dispatch failed: {error}");
            }
        }) {
            eprintln!("[onboarding] settings window dispatch failed: {error}");
        }
    });
    Ok(())
}

#[tauri::command]
fn complete_onboarding(app: AppHandle) -> Result<(), String> {
    save_onboarding_completed(true).map_err(|error| format!("保存新手向导状态失败：{error}"))?;
    if let Some(window) = app.get_webview_window(ONBOARDING_WINDOW_LABEL) {
        window.close().map_err(|error| error.to_string())?;
    }
    let was_first_run = FIRST_RUN_ONBOARDING_ACTIVE.swap(false, Ordering::AcqRel);
    if was_first_run {
        if let Err(error) = show_main_window(&app, true) {
            eprintln!("首次向导完成后显示主窗口失败：{error}");
        }
    }
    Ok(())
}

fn position_notification_window<R: tauri::Runtime>(
    app: &AppHandle<R>,
    window: &tauri::WebviewWindow<R>,
) -> Result<(), String> {
    let monitor = app
        .get_webview_window("skylark")
        .and_then(|main| main.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten())
        .ok_or_else(|| "无法获取通知窗口显示器".to_string())?;
    let scale = monitor.scale_factor();
    let work = monitor.work_area();
    let logical_size = window
        .inner_size()
        .map_err(|error| error.to_string())?
        .to_logical::<f64>(scale);
    let (x, y) = notification_position(
        work.position.x,
        work.position.y,
        work.size.width,
        work.size.height,
        logical_size.width,
        logical_size.height,
        scale,
        16.0,
    );
    window
        .set_position(tauri::PhysicalPosition::new(x, y))
        .map_err(|error| error.to_string())
}

fn notification_position(
    work_x: i32,
    work_y: i32,
    work_width: u32,
    work_height: u32,
    window_width_logical: f64,
    window_height_logical: f64,
    scale: f64,
    margin_logical: f64,
) -> (i32, i32) {
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let margin = (margin_logical.max(0.0) * scale).round() as i32;
    let width = (window_width_logical.max(0.0) * scale).round() as u32;
    let height = (window_height_logical.max(0.0) * scale).round() as u32;
    let available_width = work_width.saturating_sub(margin as u32);
    let available_height = work_height.saturating_sub(margin as u32);
    let width = width.min(available_width);
    let _height = height.min(available_height);
    let right = work_x.saturating_add(work_width.min(i32::MAX as u32) as i32);
    let x = right
        .saturating_sub(width.min(i32::MAX as u32) as i32)
        .saturating_sub(margin);
    let y = work_y.saturating_add(margin);
    (x, y)
}

fn hotkey_capture_bindings() -> &'static Mutex<Option<HotkeyBindings>> {
    HOTKEY_CAPTURE_BINDINGS.get_or_init(|| Mutex::new(None))
}

#[derive(Clone)]
struct AppState {
    pub app_handle: AppHandle,
}
#[derive(Serialize, Deserialize)]
enum SearchResult {
    Map(HashMap<String, String>),
    File(FileIndex),
}

#[tauri::command(rename_all = "camelCase")]
async fn search_keyword(
    component_name: String,
    input_value: String,
    offset: i32,
) -> Result<Vec<SearchResult>, String>
// where
//     T: From<HashMap<String, String>> + From<FileIndex>,
{
    let search_started = std::time::Instant::now();
    let search_kind = if component_name == "文件搜索" { "file" } else if component_name.is_empty() { "app" } else { "other" };
    let results = tauri::async_runtime::spawn_blocking(move || {
        if component_name.is_empty() {
            return api::explorer::search_app_index(&input_value, offset)
                .into_iter()
                .map(SearchResult::File)
                .collect();
        }
        if component_name == "文件搜索" {
            let result = api::explorer::search_file_index(&input_value, offset);
            return result.into_iter().map(SearchResult::File).collect();
        }
        Vec::new()
    })
    .await
    .map_err(|error| error.to_string())?;
    let elapsed = search_started.elapsed();
    if elapsed >= std::time::Duration::from_millis(20) {
        eprintln!("[IndexDiag] slow_search kind={} elapsed_ms={} result_count={}", search_kind, elapsed.as_millis(), results.len());
    }
    Ok(results)
}

#[tauri::command]
fn create_file_index(app: AppHandle) {
    let app_handle = app.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(error) = rebuild_file_index_blocking(app_handle) {
            eprintln!("文件索引重建失败: {error}");
        }
    });
}

#[tauri::command]
fn create_app_index(app: AppHandle) {
    println!("创建应用索引");
    #[cfg(target_os = "windows")]
    {
        let submitted = {
            let watcher_state =
                app.state::<Mutex<Option<api::windows_app_watcher::WindowsAppWatcher>>>();
            let watcher = watcher_state.lock().unwrap();
            if let Some(watcher) = watcher.as_ref() {
                watcher.request_refresh();
                true
            } else {
                false
            }
        };
        if !submitted {
            let app_handle = app.app_handle().clone();
            tauri::async_runtime::spawn_blocking(move || {
                if let Err(error) = rebuild_app_index_blocking(app_handle) {
                    eprintln!("应用索引重建失败: {error}");
                }
            });
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let app_handle = app.app_handle().clone();
        tauri::async_runtime::spawn_blocking(move || {
            if let Err(error) = rebuild_app_index_blocking(app_handle) {
                eprintln!("应用索引重建失败: {error}");
            }
        });
    }
}

#[tauri::command]
fn rebuild_index(app: AppHandle) {
    println!("rebuild index");
    create_file_index(app);
}

fn shortcut(
    app: &mut App,
    awaken: &str,
    clipboard: &str,
    selection: &str,
    file_jump: &str,
    screenshot: &str,
) -> Vec<(Shortcut, String)> {
    let bindings = parse_shortcut_bindings(awaken, clipboard, selection, file_jump, screenshot)
        .expect("invalid configured shortcuts");
    app.handle()
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .unwrap();
    register_shortcuts_best_effort(app.handle(), bindings)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct HotkeyBindings {
    awaken: Option<Shortcut>,
    clipboard: Option<Shortcut>,
    selection: Option<Shortcut>,
    file_jump: Option<Shortcut>,
    screenshot: Option<Shortcut>,
}

impl HotkeyBindings {
    fn parse(
        awaken: &str,
        clipboard: &str,
        selection: &str,
        file_jump: &str,
        screenshot: &str,
    ) -> Result<Self, String> {
        let parse = |value: &str, label: &str| -> Result<Option<Shortcut>, String> {
            if value.trim().is_empty() {
                return Ok(None);
            }
            value
                .trim()
                .parse::<Shortcut>()
                .map(Some)
                .map_err(|error| format!("{label}快捷键无效：{error}"))
        };
        let bindings = Self {
            awaken: parse(awaken, "唤醒")?,
            clipboard: parse(clipboard, "剪贴板")?,
            selection: parse(selection, "划词翻译")?,
            file_jump: parse(file_jump, "文件跳转")?,
            screenshot: parse(screenshot, "截图翻译")?,
        };
        let shortcuts = bindings.all();
        if shortcuts
            .iter()
            .any(|shortcut| shortcut.mods == Modifiers::empty())
        {
            return Err("快捷键必须至少包含一个修饰键（Ctrl、Alt、Shift 或 Win）".to_string());
        }
        if shortcuts
            .iter()
            .enumerate()
            .any(|(index, shortcut)| shortcuts[..index].contains(shortcut))
        {
            return Err("各快捷键不能相同".to_string());
        }
        Ok(bindings)
    }

    fn all(self) -> Vec<Shortcut> {
        [
            self.awaken,
            self.clipboard,
            self.selection,
            self.file_jump,
            self.screenshot,
        ]
        .into_iter()
        .flatten()
        .collect()
    }

    fn global(self) -> Vec<Shortcut> {
        [self.awaken, self.clipboard, self.selection, self.screenshot]
            .into_iter()
            .flatten()
            .collect()
    }

    // 只容忍同一功能未改动的已有冲突；新绑定或跨功能移动仍须真正注册成功。
    fn unchanged_shortcuts(self, previous: Self) -> Vec<Shortcut> {
        [
            (self.awaken, previous.awaken),
            (self.clipboard, previous.clipboard),
            (self.selection, previous.selection),
            (self.file_jump, previous.file_jump),
            (self.screenshot, previous.screenshot),
        ]
        .into_iter()
        .filter_map(|(next, old)| if next == old { next } else { None })
        .collect()
    }
}

fn parse_shortcut_bindings(
    awaken: &str,
    clipboard: &str,
    selection: &str,
    file_jump: &str,
    screenshot: &str,
) -> Result<HotkeyBindings, String> {
    HotkeyBindings::parse(awaken, clipboard, selection, file_jump, screenshot)
}

fn handle_shortcut(
    _app: &AppHandle,
    window: &tauri::WebviewWindow,
    bindings: HotkeyBindings,
    pressed: &Shortcut,
    event: ShortcutEvent,
) {
    if event.state != ShortcutState::Pressed {
        return;
    }

    if Some(*pressed) == bindings.awaken {
        let visible = window.is_visible().unwrap_or(false);
        log::info!("[wake] shortcut pressed: visible={visible}");
        if visible {
            let _ = window.hide();
        } else {
            let _ = window.emit("window-show-request", ());
        }
    } else if Some(*pressed) == bindings.clipboard {
        let _ = window.emit("clipboard-show-request", ());
    } else if Some(*pressed) == bindings.selection {
        let window = window.clone();
        tauri::async_runtime::spawn_blocking(move || {
            match api::selection::read_selected_text() {
                Ok(Some(text)) => {
                    let _ = window.emit("translation-selection-request", text);
                }
                Ok(None) => {
                    // 空选区仍然是有效入口：打开空白翻译面板。
                    let _ = window.emit("translation-selection-request", "");
                }
                Err(error) => {
                    eprintln!("[Translation] 读取文本选区失败: {error}");
                    let _ = window.emit("translation-selection-request", "");
                }
            }
        });
    } else if Some(*pressed) == bindings.screenshot {
        let _ = window.emit("translation-screenshot-request", ());
    }
}

fn shortcut_registration_error_is_tolerated(
    shortcut: Shortcut,
    error: &str,
    tolerated: &[Shortcut],
) -> bool {
    tolerated.contains(&shortcut) && error.contains("HotKey already registered")
}

fn register_shortcuts_with_tolerance(
    app: &AppHandle,
    bindings: HotkeyBindings,
    tolerated: &[Shortcut],
) -> Result<(), String> {
    let window = app
        .get_webview_window("skylark")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    let global_shortcut = app.global_shortcut();
    for shortcut in bindings.global() {
        let window = window.clone();
        if let Err(error) = global_shortcut.on_shortcuts([shortcut], move |app, pressed, event| {
            handle_shortcut(app, &window, bindings, pressed, event);
        }) {
            if shortcut_registration_error_is_tolerated(shortcut, &error.to_string(), tolerated) {
                eprintln!("[hotkey] 暂时无法恢复已有快捷键 {shortcut}：{error}");
                continue;
            }
            let _ = global_shortcut.unregister_all();
            return Err(error.to_string());
        }
    }
    Ok(())
}

fn register_shortcuts_best_effort(
    app: &AppHandle,
    bindings: HotkeyBindings,
) -> Vec<(Shortcut, String)> {
    let Some(window) = app.get_webview_window("skylark") else {
        return bindings
            .global()
            .into_iter()
            .map(|shortcut| (shortcut, "主窗口不存在".to_string()))
            .collect();
    };
    let global_shortcut = app.global_shortcut();
    bindings
        .global()
        .into_iter()
        .filter_map(|shortcut| {
            let window = window.clone();
            global_shortcut
                .on_shortcuts([shortcut], move |app, pressed, event| {
                    handle_shortcut(app, &window, bindings, pressed, event);
                })
                .err()
                .map(|error| (shortcut, error.to_string()))
        })
        .collect()
}

fn start_hotkey_retry_worker(app: &AppHandle, failed: Vec<(Shortcut, String)>) {
    if failed.is_empty() {
        return;
    }
    let pending = failed
        .into_iter()
        .map(|(shortcut, _)| shortcut)
        .collect::<Vec<_>>();
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let mut pending = pending;
        loop {
            std::thread::sleep(Duration::from_secs(2));
            if pending.is_empty() {
                break;
            }
            if HOTKEY_CAPTURE_ACTIVE.load(Ordering::Acquire) {
                continue;
            }
            let Ok(_guard) = HOTKEY_REGISTRATION_LOCK.lock() else {
                continue;
            };
            let Ok((awaken, clipboard, selection, file_jump, screenshot)) = hotkey_settings()
            else {
                continue;
            };
            let Ok(bindings) =
                parse_shortcut_bindings(&awaken, &clipboard, &selection, &file_jump, &screenshot)
            else {
                continue;
            };
            let configured = bindings.global();
            pending.retain(|shortcut| configured.contains(shortcut));
            let Some(window) = app.get_webview_window("skylark") else {
                continue;
            };
            let global_shortcut = app.global_shortcut();
            pending.retain(|shortcut| {
                let window = window.clone();
                match global_shortcut.on_shortcuts([*shortcut], move |app, pressed, event| {
                    handle_shortcut(app, &window, bindings, pressed, event);
                }) {
                    Ok(()) => {
                        eprintln!("[hotkey] 后台重试注册成功：{shortcut}");
                        false
                    }
                    Err(error) => {
                        eprintln!("[hotkey] 后台重试仍失败 {shortcut}：{error}");
                        true
                    }
                }
            });
        }
    });
}

fn capture_shortcut_set(bindings: HotkeyBindings) -> Vec<Shortcut> {
    let mut shortcuts = bindings.global();
    shortcuts.push("Alt+Space".parse().unwrap());
    shortcuts.sort_by_key(|shortcut| shortcut.id());
    shortcuts.dedup();
    shortcuts
}

#[test]
fn file_jump_is_validated_but_never_registered_globally() {
    let bindings = HotkeyBindings::parse(
        "Alt+Space",
        "Ctrl+Alt+V",
        "Ctrl+Alt+X",
        "Ctrl+G",
        "Ctrl+Alt+D",
    )
    .unwrap();
    let file_jump = bindings.file_jump.unwrap();
    assert!(bindings.all().contains(&file_jump));
    assert!(!bindings.global().contains(&file_jump));
    assert!(!capture_shortcut_set(bindings).contains(&file_jump));
    assert!(HotkeyBindings::parse("Alt+Space", "", "", "G", "").is_err());
}

fn capture_shortcut_error_is_tolerated(
    shortcut: Shortcut,
    error: &str,
    tolerated: &[Shortcut],
) -> bool {
    shortcut != "Alt+Space".parse().unwrap()
        && shortcut_registration_error_is_tolerated(shortcut, error, tolerated)
}

fn register_capture_shortcuts(
    app: &AppHandle,
    bindings: HotkeyBindings,
    tolerated: &[Shortcut],
) -> Result<(), String> {
    let window = app
        .get_webview_window("skylark")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    let global_shortcut = app.global_shortcut();
    for shortcut in capture_shortcut_set(bindings) {
        let window = window.clone();
        if let Err(error) = global_shortcut.on_shortcuts([shortcut], move |_app, pressed, event| {
            if event.state == ShortcutState::Pressed {
                let _ = window.emit("hotkey-capture", pressed.to_string());
            }
        }) {
            if capture_shortcut_error_is_tolerated(shortcut, &error.to_string(), tolerated) {
                eprintln!("[hotkey] 暂时无法预留已有快捷键 {shortcut}：{error}");
                continue;
            }
            let _ = global_shortcut.unregister_all();
            return Err(error.to_string());
        }
    }
    Ok(())
}

fn replace_shortcuts<F>(app: &AppHandle, register: F) -> Result<(), String>
where
    F: FnOnce() -> Result<(), String>,
{
    let global_shortcut = app.global_shortcut();
    let (awaken, clipboard, selection, file_jump, screenshot) =
        hotkey_settings().map_err(|error| error.to_string())?;
    let mut known =
        parse_shortcut_bindings(&awaken, &clipboard, &selection, &file_jump, &screenshot)?.all();
    if let Some(capture) = *hotkey_capture_bindings().lock().unwrap() {
        known.extend(capture.all());
    }
    known.push("Alt+Space".parse().unwrap());
    known.sort_by_key(|shortcut| shortcut.id());
    known.dedup();
    // 插件批量注销中途失败会丢失跟踪表；逐项注销还可清掉本进程遗留的已知绑定。
    // unregister 只操作本进程的 manager，不会注销其他应用的快捷键。
    let mut errors = Vec::new();
    for shortcut in known {
        let tracked = global_shortcut.is_registered(shortcut);
        if let Err(error) = global_shortcut.unregister(shortcut) {
            if tracked {
                errors.push(error.to_string());
            }
        }
    }
    if !errors.is_empty() {
        return Err(format!("清理现有快捷键失败：{}", errors.join("；")));
    }
    global_shortcut
        .unregister_all()
        .map_err(|error| format!("清理现有快捷键失败：{error}"))?;
    register()
}

fn restore_shortcuts(app: &AppHandle, bindings: HotkeyBindings) -> Result<(), String> {
    let tolerated = bindings.all();
    replace_shortcuts(app, || {
        register_shortcuts_with_tolerance(app, bindings, &tolerated)
    })
}

fn restore_capture_shortcuts(app: &AppHandle, bindings: HotkeyBindings) -> Result<(), String> {
    let tolerated = bindings.all();
    replace_shortcuts(app, || {
        register_capture_shortcuts(app, bindings, &tolerated)
    })
}

fn clear_hotkey_capture_state() {
    HOTKEY_CAPTURE_ACTIVE.store(false, Ordering::Release);
    *hotkey_capture_bindings().lock().unwrap() = None;
}

#[tauri::command(rename_all = "camelCase")]
fn save_setting(app: AppHandle, setting_info: serde_json::Value) -> Result<(), String> {
    let _registration_guard = HOTKEY_REGISTRATION_LOCK.lock().unwrap();
    let (old_awaken, old_clipboard, old_selection, old_file_jump, old_screenshot) =
        hotkey_settings().map_err(|error| error.to_string())?;
    let awaken = setting_info
        .get("hotkeyAwaken")
        .and_then(serde_json::Value::as_str)
        .unwrap_or(&old_awaken);
    let clipboard = setting_info
        .get("hotkeyClipboard")
        .and_then(serde_json::Value::as_str)
        .unwrap_or(&old_clipboard);
    let selection = setting_info
        .get("hotkeySelection")
        .and_then(serde_json::Value::as_str)
        .unwrap_or(&old_selection);
    let file_jump = setting_info
        .get("hotkeyFileJump")
        .and_then(serde_json::Value::as_str)
        .unwrap_or(&old_file_jump);
    let screenshot = setting_info
        .get("hotkeyScreenshot")
        .and_then(serde_json::Value::as_str)
        .unwrap_or(&old_screenshot);
    let bindings = parse_shortcut_bindings(awaken, clipboard, selection, file_jump, screenshot)?;
    let old_bindings = parse_shortcut_bindings(
        &old_awaken,
        &old_clipboard,
        &old_selection,
        &old_file_jump,
        &old_screenshot,
    )?;
    if bindings.awaken == old_bindings.awaken
        && bindings.clipboard == old_bindings.clipboard
        && bindings.selection == old_bindings.selection
        && bindings.file_jump == old_bindings.file_jump
        && bindings.screenshot == old_bindings.screenshot
        && !HOTKEY_CAPTURE_ACTIVE.load(Ordering::Acquire)
    {
        save_setting_data(setting_info).map_err(|error| error.to_string())?;
        return Ok(());
    }
    let tolerated = bindings.unchanged_shortcuts(old_bindings);
    if let Err(error) = replace_shortcuts(&app, || {
        register_shortcuts_with_tolerance(&app, bindings, &tolerated)
    }) {
        let rollback = restore_shortcuts(&app, old_bindings);
        return Err(match rollback {
            Ok(()) => format!("新快捷键注册失败，已恢复原快捷键：{error}"),
            Err(e) => format!("新快捷键注册失败，恢复原快捷键也失败：{error}；{e}"),
        });
    }
    if let Err(error) = save_setting_data(setting_info) {
        let rollback = restore_shortcuts(&app, old_bindings);
        return Err(match rollback {
            Ok(()) => format!("设置写入失败，已恢复原快捷键：{error}"),
            Err(e) => format!("设置写入失败，恢复原快捷键也失败：{error}；{e}"),
        });
    }
    api::file_jump_hotkey::update_binding(bindings.file_jump);
    clear_hotkey_capture_state();
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
fn set_hotkey_capture_active(app: AppHandle, active: bool) -> Result<(), String> {
    let _registration_guard = HOTKEY_REGISTRATION_LOCK.lock().unwrap();
    if active == HOTKEY_CAPTURE_ACTIVE.load(Ordering::Acquire) {
        return Ok(());
    }
    let (awaken, clipboard, selection, file_jump, screenshot) =
        hotkey_settings().map_err(|error| error.to_string())?;
    let bindings =
        parse_shortcut_bindings(&awaken, &clipboard, &selection, &file_jump, &screenshot)?;
    let previous = *hotkey_capture_bindings().lock().unwrap();
    let registration = if active {
        let tolerated = bindings.all();
        replace_shortcuts(&app, || {
            register_capture_shortcuts(&app, bindings, &tolerated)
        })
    } else {
        restore_shortcuts(&app, bindings)
    };
    if let Err(error) = registration {
        let rollback = if active {
            restore_shortcuts(&app, bindings)
        } else if let Some(previous) = previous {
            restore_capture_shortcuts(&app, previous)
        } else {
            restore_shortcuts(&app, bindings)
        };
        return Err(match rollback {
            Ok(()) => format!("快捷键录入模式切换失败，已恢复原快捷键：{error}"),
            Err(e) => format!("快捷键录入模式切换失败，恢复原快捷键也失败：{error}；{e}"),
        });
    }
    HOTKEY_CAPTURE_ACTIVE.store(active, Ordering::Release);
    *hotkey_capture_bindings().lock().unwrap() = active.then_some(bindings);
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
fn reserve_hotkey_capture(
    app: AppHandle,
    awaken: String,
    clipboard: String,
    selection: String,
    file_jump: String,
    screenshot: String,
) -> Result<(), String> {
    let _registration_guard = HOTKEY_REGISTRATION_LOCK.lock().unwrap();
    if !HOTKEY_CAPTURE_ACTIVE.load(Ordering::Acquire) {
        return Err("快捷键录入模式未开启".to_string());
    }
    let bindings =
        parse_shortcut_bindings(&awaken, &clipboard, &selection, &file_jump, &screenshot)?;
    let previous = hotkey_capture_bindings()
        .lock()
        .unwrap()
        .ok_or_else(|| "快捷键录入状态已失效".to_string())?;
    if bindings == previous {
        return Ok(());
    }
    let tolerated = bindings.unchanged_shortcuts(previous);
    if let Err(error) = replace_shortcuts(&app, || {
        register_capture_shortcuts(&app, bindings, &tolerated)
    }) {
        let rollback = restore_capture_shortcuts(&app, previous);
        return Err(match rollback {
            Ok(()) => format!("快捷键暂时无法占用，已恢复原录入快捷键：{error}"),
            Err(e) => format!("快捷键暂时无法占用，恢复原录入快捷键也失败：{error}；{e}"),
        });
    }
    *hotkey_capture_bindings().lock().unwrap() = Some(bindings);
    Ok(())
}

#[tauri::command]
fn get_hotkey_settings() -> Result<serde_json::Value, String> {
    let (awaken, clipboard, selection, file_jump, screenshot) =
        hotkey_settings().map_err(|error| error.to_string())?;
    Ok(serde_json::json!({
        "hotkeyAwaken": awaken,
        "hotkeyClipboard": clipboard,
        "hotkeySelection": selection,
        "hotkeyFileJump": file_jump,
        "hotkeyScreenshot": screenshot,
    }))
}

#[tauri::command]
fn get_app_settings() -> Result<serde_json::Value, String> {
    app_settings().map_err(|error| error.to_string())
}

fn auto_launch_instance() -> Result<auto_launch::AutoLaunch, String> {
    let path = std::env::current_exe().map_err(|e| e.to_string())?;
    let mut builder = AutoLaunchBuilder::new();
    builder
        .set_app_name("Lark")
        .set_app_path(path.to_string_lossy().as_ref());
    builder.build().map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_auto_launch_enabled() -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(|| {
        auto_launch_instance()?
            .is_enabled()
            .map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| format!("读取开机启动状态失败：{e}"))?
}

#[tauri::command]
fn set_auto_launch_enabled(enabled: bool) -> Result<(), String> {
    let auto = auto_launch_instance()?;
    if enabled {
        auto.enable()
    } else {
        auto.disable()
    }
    .map_err(|e| e.to_string())
}

#[tauri::command]
fn trigger_listary_jump(
    state: tauri::State<'_, api::listary_jump::ListaryJumpHandle>,
) -> Result<String, String> {
    state.trigger_ctrl_g().map(|method| format!("{method:?}"))
}

#[tauri::command]
fn get_index_settings() -> Result<serde_json::Value, String> {
    index_settings().map_err(|error| error.to_string())
}

#[tauri::command]
fn get_snippet_settings() -> Result<serde_json::Value, String> {
    snippet_settings().map_err(|error| error.to_string())
}

#[tauri::command(rename_all = "camelCase")]
fn save_snippet_settings(setting_info: serde_json::Value) -> Result<(), String> {
    let (enabled, trigger, snippets) =
        save_snippet_settings_data(setting_info).map_err(|error| error.to_string())?;
    api::snippets::update_settings(enabled, trigger, snippets);
    Ok(())
}

#[tauri::command(rename_all = "camelCase")]
fn save_index_settings(app: AppHandle, setting_info: serde_json::Value) -> Result<(), String> {
    let _settings_guard = INDEX_SETTINGS_LOCK
        .lock()
        .map_err(|_| "索引设置锁异常".to_string())?;
    let before = config::Config::read_local_config().unwrap_or_default();
    save_index_settings_data(setting_info).map_err(|error| error.to_string())?;
    let after = config::Config::read_local_config().unwrap_or_default();
    // 配置差异和 watcher 事件必须串行化：先暂停旧 watcher，再提交局部索引批次。
    stop_file_watcher(&app);
    apply_local_index_settings_delta(&app, &before.base, &after.base);
    start_file_watcher(&app);
    Ok(())
}

#[tauri::command]
async fn get_index_counts() -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let index_db = IndexSQL::new();
        Ok(serde_json::json!({
            "app": index_db.app_index_count().map_err(|error| error.to_string())?,
            "file": index_db.file_index_count().map_err(|error| error.to_string())?,
        }))
    })
    .await
    .map_err(|e| format!("读取索引数量失败：{e}"))?
}

#[tauri::command]
fn get_file_index_status(app: AppHandle) -> String {
    app.state::<Mutex<api::file_watcher::FileIndexUpdateService>>()
        .lock()
        .unwrap()
        .status()
        .to_string()
}

fn apply_local_index_settings_delta(
    app: &AppHandle,
    before: &config::BaseConfig,
    after: &config::BaseConfig,
) {
    let old_roots = before.local_file_search_paths.clone().unwrap_or_default();
    let new_roots = after.local_file_search_paths.clone().unwrap_or_default();
    let old_excludes = &before.local_file_search_exclude_paths;
    let new_excludes = &after.local_file_search_exclude_paths;
    let mut changes = Vec::new();
    for root in new_roots
        .iter()
        .filter(|root| !old_roots.iter().any(|old| same_config_path(old, root)))
    {
        collect_local_index_changes(PathBuf::from(root).as_path(), after, &mut changes);
    }
    for root in old_roots.iter().filter(|root| {
        !new_roots
            .iter()
            .any(|new_root| same_config_path(new_root, root))
            && !new_roots.iter().any(|remaining| {
                api::file_watcher::path_is_under(
                    PathBuf::from(root).as_path(),
                    PathBuf::from(remaining).as_path(),
                )
            })
    }) {
        changes.push(api::file_watcher::IndexMessage::Batch(vec![
            crate::utils::database::FileIndexChange::Remove {
                path: root.clone(),
                recursive: true,
            },
        ]));
    }
    for path in new_excludes
        .iter()
        .filter(|path| !old_excludes.iter().any(|old| same_config_path(old, path)))
    {
        if !new_roots.iter().any(|root| {
            api::file_watcher::path_is_under(
                PathBuf::from(path).as_path(),
                PathBuf::from(root).as_path(),
            )
        }) {
            continue;
        }
        changes.push(api::file_watcher::IndexMessage::Batch(vec![
            crate::utils::database::FileIndexChange::Remove {
                path: path.clone(),
                recursive: true,
            },
        ]));
    }
    for extension in after
        .local_file_search_exclude_types
        .iter()
        .filter(|ext| !before.local_file_search_exclude_types.contains(ext))
    {
        changes.push(api::file_watcher::IndexMessage::Batch(vec![
            crate::utils::database::FileIndexChange::RemoveByType {
                file_type: extension
                    .trim()
                    .trim_start_matches('.')
                    .to_ascii_lowercase(),
                roots: new_roots.clone(),
            },
        ]));
    }
    // 取消排除目录或扩展名时，只补扫受影响的路径；扫描仍应用最终的全部规则。
    for path in old_excludes
        .iter()
        .filter(|path| !new_excludes.iter().any(|new| same_config_path(new, path)))
    {
        let target = PathBuf::from(path);
        if new_roots
            .iter()
            .any(|root| api::file_watcher::path_is_under(&target, PathBuf::from(root).as_path()))
        {
            collect_local_index_changes(&target, after, &mut changes);
        }
    }
    for extension in before
        .local_file_search_exclude_types
        .iter()
        .filter(|ext| !after.local_file_search_exclude_types.contains(ext))
    {
        let normalized = extension
            .trim()
            .trim_start_matches('.')
            .to_ascii_lowercase();
        let indexes = new_roots
            .iter()
            .flat_map(|root| {
                let watch_config = api::file_watcher::WatchConfig {
                    roots: vec![],
                    excluded_paths: after
                        .local_file_search_exclude_paths
                        .iter()
                        .map(PathBuf::from)
                        .collect(),
                    excluded_extensions: after.local_file_search_exclude_types.clone(),
                    ..Default::default()
                };
                walkdir::WalkDir::new(root)
                    .follow_links(false)
                    .into_iter()
                    .filter_map(Result::ok)
                    .filter(|entry| !api::file_watcher::is_excluded(entry.path(), &watch_config))
                    .filter(|entry| {
                        entry
                            .path()
                            .extension()
                            .and_then(|e| e.to_str())
                            .is_some_and(|e| e.eq_ignore_ascii_case(&normalized))
                    })
                    .filter_map(|entry| api::explorer::file_path_to_index(entry.path()))
                    .map(crate::utils::database::FileIndexChange::Upsert)
                    .collect::<Vec<_>>()
            })
            .collect::<Vec<_>>();
        if !indexes.is_empty() {
            changes.push(api::file_watcher::IndexMessage::Batch(indexes));
        }
    }
    if let Some(state) = app.try_state::<Mutex<api::file_watcher::FileIndexUpdateService>>() {
        let service = state.lock().unwrap();
        if let Err(error) = service.apply_batches_sync(
            changes
                .into_iter()
                .filter_map(|message| match message {
                    api::file_watcher::IndexMessage::Batch(batch) => Some(batch),
                    _ => None,
                })
                .collect(),
        ) {
            eprintln!("[FileWatcher] 配置差异索引写入失败: {error}");
        }
    }
}

fn collect_local_index_changes(
    root: &std::path::Path,
    config: &config::BaseConfig,
    changes: &mut Vec<api::file_watcher::IndexMessage>,
) {
    if !root.is_dir() {
        return;
    }
    let watch_config = api::file_watcher::WatchConfig {
        roots: vec![],
        excluded_paths: config
            .local_file_search_exclude_paths
            .iter()
            .map(PathBuf::from)
            .collect(),
        excluded_extensions: config.local_file_search_exclude_types.clone(),
        ..Default::default()
    };
    let indexes = walkdir::WalkDir::new(root)
        .follow_links(false)
        .into_iter()
        .filter_map(Result::ok)
        .filter(|entry| !api::file_watcher::is_excluded(entry.path(), &watch_config))
        .filter_map(|entry| api::explorer::file_path_to_index(entry.path()))
        .map(crate::utils::database::FileIndexChange::Upsert)
        .collect::<Vec<_>>();
    if !indexes.is_empty() {
        changes.push(api::file_watcher::IndexMessage::Batch(indexes));
    }
}

fn same_config_path(left: &str, right: &str) -> bool {
    let normalize = |value: &str| {
        let mut value = value.trim().replace('/', "\\");
        while value.ends_with('\\') && value.len() > 3 {
            value.pop();
        }
        value
            .strip_prefix(r"\\?\")
            .unwrap_or(&value)
            .to_ascii_lowercase()
    };
    normalize(left) == normalize(right)
}

/// 单个插件的配置序列化上限，避免 config.json 被当作任意数据仓库。
const PLUGIN_SETTINGS_MAX_BYTES: usize = 64 * 1024;

/// 读取插件声明过的配置项名称，并要求插件 id 合法且确实已被发现。
fn plugin_config_keys(app: &AppHandle, plugin_id: &str) -> Result<Vec<String>, String> {
    if !valid_plugin_id(plugin_id) {
        return Err("插件 ID 无效或为系统保留名称".into());
    }
    let record = load_plugins(app.clone())
        .into_iter()
        .find(|plugin| plugin.id.as_str() == plugin_id)
        .ok_or_else(|| format!("未找到插件：{plugin_id}"))?;
    if let Some(error) = record.error {
        return Err(format!("插件配置异常：{error}"));
    }
    Ok(record.manifest["config"]["fields"]
        .as_array()
        .map(|fields| {
            fields
                .iter()
                .filter_map(|field| field["key"].as_str())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default())
}

#[tauri::command]
fn protect_secret(value: String) -> Result<String, String> {
    crate::utils::dpapi::protect(&value)
}

#[tauri::command]
fn unprotect_secret(value: String) -> Result<String, String> {
    crate::utils::dpapi::unprotect(&value)
}

/// 只保留插件声明过的配置项，防止 config.json 被写入任意键。
fn select_plugin_settings(values: serde_json::Value, keys: &[String]) -> serde_json::Value {
    let mut selected = serde_json::Map::new();
    if let Some(object) = values.as_object() {
        for key in keys {
            if let Some(value) = object.get(key) {
                selected.insert(key.clone(), value.clone());
            }
        }
    }
    serde_json::Value::Object(selected)
}

#[tauri::command(rename_all = "camelCase")]
fn get_plugin_settings(app: AppHandle, plugin_id: String) -> Result<serde_json::Value, String> {
    let keys = plugin_config_keys(&app, &plugin_id)?;
    let stored = plugin_settings(&plugin_id).map_err(|error| error.to_string())?;
    Ok(select_plugin_settings(stored, &keys))
}

#[tauri::command(rename_all = "camelCase")]
fn save_plugin_settings(
    app: AppHandle,
    plugin_id: String,
    values: serde_json::Value,
) -> Result<(), String> {
    let keys = plugin_config_keys(&app, &plugin_id)?;
    let filtered = select_plugin_settings(values, &keys);
    if filtered
        .as_object()
        .map_or(true, |object| object.is_empty())
    {
        return Err("没有可保存的配置项，请确认配置项名称与插件声明一致".into());
    }
    let encoded = serde_json::to_string(&filtered).map_err(|error| error.to_string())?;
    if encoded.len() > PLUGIN_SETTINGS_MAX_BYTES {
        return Err("配置内容过大，请精简后重试".into());
    }
    save_plugin_settings_data(&plugin_id, filtered).map_err(|error| error.to_string())
}

#[tauri::command(rename_all = "camelCase")]
fn clear_plugin_settings(app: AppHandle, plugin_id: String) -> Result<(), String> {
    plugin_config_keys(&app, &plugin_id)?;
    clear_plugin_settings_data(&plugin_id).map_err(|error| error.to_string())
}

/// 空值判定与前端保持一致：false 和 0 是有意义的取值，只有 null 与空字符串算未填写。
fn is_empty_config_value(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::Null => true,
        serde_json::Value::String(text) => text.trim().is_empty(),
        _ => false,
    }
}

/// 只返回「必填项是否齐全」的摘要，不回传任何配置值，避免把插件密钥读进前端内存。
#[tauri::command]
fn get_plugin_settings_status(app: AppHandle) -> Result<serde_json::Value, String> {
    let stored = plugin_settings_map().map_err(|error| error.to_string())?;
    let mut status = serde_json::Map::new();
    for record in load_plugins(app) {
        if record.error.is_some() {
            continue;
        }
        let Some(fields) = record.manifest["config"]["fields"].as_array() else {
            continue;
        };
        let values = stored.get(&record.id);
        let mut missing = Vec::new();
        for field in fields {
            if field.get("required").and_then(serde_json::Value::as_bool) != Some(true) {
                continue;
            }
            let Some(key) = field.get("key").and_then(serde_json::Value::as_str) else {
                continue;
            };
            let filled = values
                .and_then(|value| value.get(key))
                .is_some_and(|value| !is_empty_config_value(value));
            if !filled {
                missing.push(serde_json::Value::String(key.to_string()));
            }
        }
        status.insert(
            record.id.clone(),
            serde_json::json!({"configured": missing.is_empty(), "missing": missing}),
        );
    }
    Ok(serde_json::Value::Object(status))
}

fn main() {
    #[cfg(windows)]
    if utils::crash_dump::run_reporter_if_requested() {
        return;
    }
    if let Err(error) = utils::diagnostics::initialize() {
        eprintln!("Failed to initialize local diagnostics: {error}");
    }
    let mut context = tauri::generate_context!();
    #[cfg(windows)]
    {
        let legacy_webview = std::env::var_os("LOCALAPPDATA")
            .map(std::path::PathBuf::from)
            .map(|root| root.join(&context.config().identifier));
        let webview_data = utils::dirs::webview_data_dir(legacy_webview.as_deref())
            .expect("无法初始化 resources/data/webview，请确认安装目录可写且旧版 Lark 已退出");
        for window in &mut context.config_mut().app.windows {
            window.data_directory = Some(webview_data.clone());
        }
    }
    ClipboardWatcher::start();
    let index_db = IndexSQL::new();
    RecordSQL::new();
    let index_flag_presence = index_initialization_flags_present().unwrap_or((false, false));
    let mut config = config::Config::read_local_config().unwrap();
    if config.base.local_file_search_paths.is_none() {
        if let Err(error) =
            config::ensure_file_search_paths_initialized(default_file_search_paths())
        {
            eprintln!("初始化文件包含路径失败: {error}");
        }
        config = config::Config::read_local_config().unwrap();
    }
    let mut migrated_app_flag = None;
    let mut migrated_file_flag = None;
    if !index_flag_presence.0 {
        match index_db.has_app_indexes() {
            Ok(initialized) => {
                config.base.app_index_initialized = initialized;
                migrated_app_flag = Some(initialized);
            }
            Err(error) => {
                eprintln!("读取应用索引状态失败，本次启动跳过自动扫描: {error}");
                config.base.app_index_initialized = true;
            }
        }
    }
    if !index_flag_presence.1 {
        match index_db.has_file_indexes() {
            Ok(initialized) => {
                config.base.file_index_initialized = initialized;
                migrated_file_flag = Some(initialized);
            }
            Err(error) => {
                eprintln!("读取文件索引状态失败，本次启动跳过自动扫描: {error}");
                config.base.file_index_initialized = true;
            }
        }
    }
    if config
        .base
        .local_file_search_paths
        .as_ref()
        .is_some_and(Vec::is_empty)
        && !config.base.file_index_initialized
    {
        config.base.file_index_initialized = true;
        migrated_file_flag = Some(true);
    }
    if migrated_app_flag.is_some() || migrated_file_flag.is_some() {
        if let Err(error) = save_index_initialization_flags(migrated_app_flag, migrated_file_flag) {
            eprintln!("保存索引初始化状态失败: {error}");
        }
    }
    let hotkey_awaken = config.base.hotkey_awaken.clone();
    let hotkey_clipboard = config.base.hotkey_clipboard.clone();
    let hotkey_selection = config.base.hotkey_selection.clone();
    let hotkey_file_jump = config.base.hotkey_file_jump.clone();
    let hotkey_screenshot = config.base.hotkey_screenshot.clone();
    let show_onboarding = !config.base.onboarding_completed;
    FIRST_RUN_ONBOARDING_ACTIVE.store(show_onboarding, Ordering::Release);
    api::snippets::update_settings(
        config.base.snippets_enabled,
        config.base.snippet_trigger.clone(),
        config.base.text_snippets.clone(),
    );

    tauri::Builder::default()
        .plugin(win_file_drop::init())
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            api::tray_icons::start_worker();
            app.manage(Mutex::new(NotificationManager::default()));
            notification::manager::start_expiration_worker(app.handle().clone());
            let index_service = api::file_watcher::FileIndexUpdateService::start();
            app.manage(Mutex::new(index_service));
            app.manage(Mutex::new(None::<api::file_watcher::FileWatcher>));
            restart_file_watcher(app.handle());
            #[cfg(target_os = "windows")]
            {
                let watcher = match api::windows_app_watcher::WindowsAppWatcher::start(
                    app.handle().clone(),
                ) {
                    Ok(watcher) => Some(watcher),
                    Err(error) => {
                        eprintln!(
                            "[AppIndexWatcher] AppsFolder 监听启动失败，应用继续运行: {error}"
                        );
                        None
                    }
                };
                app.manage(Mutex::new(watcher));
            }
            app.manage(api::listary_jump::ListaryJumpHandle::start());
            api::file_jump_hotkey::update_binding(if hotkey_file_jump.trim().is_empty() {
                None
            } else {
                Some(
                    hotkey_file_jump
                        .parse()
                        .expect("invalid file jump shortcut"),
                )
            });
            api::snippets::start(app.handle().clone());
            let bootstrap_app = app.handle().clone();
            let bootstrap_config = config.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if !bootstrap_config.base.app_index_initialized {
                    match rebuild_app_index_blocking(bootstrap_app.clone()) {
                        Ok(()) => {}
                        Err(error) => eprintln!("首次应用索引扫描失败: {error}"),
                    }
                }

                let paths = bootstrap_config
                    .base
                    .local_file_search_paths
                    .as_ref()
                    .cloned()
                    .unwrap_or_default();
                if paths.is_empty() {
                    return;
                }

                if !bootstrap_config.base.file_index_initialized {
                    if let Err(error) = rebuild_file_index_blocking(bootstrap_app.clone()) {
                        eprintln!("首次文件索引扫描失败: {error}");
                    }
                    return;
                }

                std::thread::sleep(FILE_INDEX_STARTUP_DELAY);
                let now = match current_unix_timestamp() {
                    Ok(now) => now,
                    Err(error) => {
                        eprintln!("跳过启动文件索引校准: {error}");
                        return;
                    }
                };
                let latest_config = match config::Config::read_local_config() {
                    Ok(config) => config,
                    Err(error) => {
                        eprintln!("跳过启动文件索引校准，读取配置失败: {error}");
                        return;
                    }
                };
                let status = bootstrap_app
                    .state::<Mutex<api::file_watcher::FileIndexUpdateService>>()
                    .lock()
                    .unwrap()
                    .status();
                let last_rebuild_at = latest_config.base.last_file_index_rebuild_at;
                let refresh_due = file_index_refresh_due(last_rebuild_at, now);
                if status == api::file_watcher::IndexStatus::Stale || refresh_due {
                    println!(
                        "启动文件索引校准: status={status}, last_rebuild_at={last_rebuild_at:?}"
                    );
                    if let Err(error) = rebuild_file_index_blocking(bootstrap_app) {
                        eprintln!("启动文件索引校准失败: {error}");
                    }
                }
            });
            let plugins_dir = crate::utils::dirs::app_plugins_dir()?;
            app.asset_protocol_scope()
                .allow_directory(plugins_dir, true)?;
            app.asset_protocol_scope()
                .allow_directory(crate::utils::dirs::app_data_dir()?, true)?;
            let failed_hotkeys = shortcut(
                app,
                &hotkey_awaken,
                &hotkey_clipboard,
                &hotkey_selection,
                &hotkey_file_jump,
                &hotkey_screenshot,
            );
            start_hotkey_retry_worker(app.handle(), failed_hotkeys.clone());
            utils::window::disable_system_menu(app)?;
            utils::window::set_window_shadow(app);
            println!("{:?}", &hotkey_awaken);
            let main_window = app.get_window("skylark").unwrap();
            if show_onboarding {
                if let Err(error) = main_window.hide() {
                    eprintln!("首次向导期间隐藏主窗口失败：{error}");
                }
            } else if let Err(error) = show_main_window(app.handle(), true) {
                eprintln!("显示主窗口失败：{error}");
            }
            // Notification WebView is created during app startup, never on the
            // notification command path. This keeps plugin/business calls
            // independent from WebView construction.
            if let Err(error) = ensure_notification_window(app.handle()) {
                eprintln!("[notification] startup window creation failed: {error}");
            }
            if show_onboarding {
                let scheduler = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let window_app = scheduler.clone();
                    if let Err(error) = scheduler.run_on_main_thread(move || {
                        if let Err(error) = ensure_onboarding_window(&window_app, true) {
                            eprintln!("[onboarding] startup window creation failed: {error}");
                            FIRST_RUN_ONBOARDING_ACTIVE.store(false, Ordering::Release);
                            if let Err(show_error) = show_main_window(&window_app, true) {
                                eprintln!(
                                    "[onboarding] startup fallback main window failed: {show_error}"
                                );
                            }
                        }
                    }) {
                        eprintln!("[onboarding] startup window dispatch failed: {error}");
                        FIRST_RUN_ONBOARDING_ACTIVE.store(false, Ordering::Release);
                        if let Err(show_error) = show_main_window(&scheduler, true) {
                            eprintln!(
                                "[onboarding] startup dispatch fallback failed: {show_error}"
                            );
                        }
                    }
                });
            }
            for (shortcut, error) in failed_hotkeys {
                let input = NotificationInput {
                    level: NotificationLevel::Warning,
                    title: "快捷键注册失败".to_string(),
                    source_icon: None,
                    message: Some(format!(
                        "快捷键 {shortcut} 无法注册，可能已被其他程序占用。错误：{error}"
                    )),
                    actions: Vec::new(),
                    duration_ms: Some(8_000),
                };
                if let Err(error) = notify(app.handle().clone(), input) {
                    eprintln!("[notification] hotkey warning failed: {error}");
                }
            }
            let position = main_window.outer_position().unwrap();
            println!("{:?}", position);

            let open_item = MenuItem::with_id(app, "tray-open", "打开应用", true, None::<&str>)?;
            let clipboard_item =
                MenuItem::with_id(app, "tray-clipboard", "剪贴板", true, None::<&str>)?;
            let settings_item =
                MenuItem::with_id(app, "tray-settings", "设置", true, None::<&str>)?;
            let components_item =
                MenuItem::with_id(app, "tray-components", "组件库", true, None::<&str>)?;
            let separator = tauri::menu::PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出应用", true, None::<&str>)?;
            let tray_menu = Menu::with_items(
                app,
                &[
                    &open_item,
                    &clipboard_item,
                    &settings_item,
                    &components_item,
                    &separator,
                    &quit_item,
                ],
            )?;
            if let Some(tray) = app.tray_by_id("main") {
                tray.set_menu(Some(tray_menu))?;
            }
            #[cfg(windows)]
            utils::crash_dump::install_handler();
            log::info!(
                "application setup complete: version={}",
                app.package_info().version
            );
            Ok(())
        })
        .on_tray_icon_event(|app, event| {
            if let TrayIconEvent::DoubleClick { id, button, .. } = event {
                if id.as_ref() == "main" && button == MouseButton::Left {
                    let _ = app.emit("window-show-request", ());
                }
            }
        })
        .on_menu_event(|app, event| {
            let event_name = match event.id().as_ref() {
                "tray-open" => Some("window-show-request"),
                "tray-clipboard" => Some("clipboard-show-request"),
                "tray-settings" => Some("settings-show-request"),
                "tray-components" => Some("components-show-request"),
                "quit" => {
                    log::info!("application exit requested from tray");
                    app.exit(0);
                    None
                }
                _ => None,
            };
            if let Some(event_name) = event_name {
                let _ = app.emit(event_name, ());
            }
        })
        .on_window_event(|window, event| {
            if window.label() == "skylark" {
                match event {
                    tauri::WindowEvent::Focused(focused) => {
                        log::info!("[wake] native focus changed: {focused}")
                    }
                    tauri::WindowEvent::CloseRequested { .. } => {
                        log::info!("main window close requested")
                    }
                    tauri::WindowEvent::Destroyed => log::info!("main window destroyed"),
                    _ => {}
                }
            }
            if window.label() != "skylark"
                || !matches!(
                    event,
                    tauri::WindowEvent::Moved(_)
                        | tauri::WindowEvent::Resized(_)
                        | tauri::WindowEvent::ScaleFactorChanged { .. }
                )
            {
                return;
            }
            let app = window.app_handle();
            if let Some(notification) = app.get_webview_window("notification") {
                if let Err(error) = position_notification_window(&app, &notification) {
                    log::warn!("重新定位通知窗口失败：{error}");
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            write_frontend_logs,
            api::tray_icons::list_tray_icons,
            api::tray_icons::replace_tray_icon,
            api::tray_icons::get_tray_icon_rules,
            api::tray_icons::remove_tray_icon_rule,
            notify,
            get_notifications,
            dismiss_notification,
            set_notification_hovered,
            set_notification_collapsed,
            invoke_notification_action,
            set_notifications_enabled,
            set_notifications_paused,
            notification_window_resize,
            translate_text,
            ocr_image,
            capture_screen,
            capture_screen_binary,
            save_screenshot,
            delete_screenshot,
            protect_secret,
            unprotect_secret,
            open_onboarding,
            complete_onboarding,
            search_keyword,
            create_file_index,
            create_app_index,
            rebuild_index,
            get_file_index_status,
            get_index_counts,
            open_app,
            api::admin_launch::open_app_as_admin,
            open_environment_variables,
            open_url,
            get_file_icon,
            run_python_script,
            run_python_plugin,
            probe_python_interpreter,
            clipboard_control,
            read_hosts,
            read_hosts_all,
            write_hosts_all,
            read_hosts_raw,
            write_hosts_raw,
            write_hosts,
            flush_dns,
            write_txt,
            read_txt,
            append_txt,
            open_file,
            resolve_search_path,
            read_app_info,
            open_explorer,
            read_file_to_base64,
            read_icns_to_base64,
            set_window_show,
            get_history_all,
            get_history_id,
            get_history_part,
            get_history_search,
            load_plugins,
            create_plugin,
            create_jsx_plugin,
            load_plugin_editor,
            update_plugin,
            get_app_dir,
            save_setting,
            config::appearance::get_appearance,
            config::appearance::save_appearance,
            config::appearance::import_wallpaper,
            config::appearance::set_frosted_effect,
            set_hotkey_capture_active,
            reserve_hotkey_capture,
            get_hotkey_settings,
            trigger_listary_jump,
            get_app_settings,
            get_auto_launch_enabled,
            set_auto_launch_enabled,
            get_index_settings,
            save_index_settings,
            get_snippet_settings,
            save_snippet_settings,
            get_plugin_settings,
            save_plugin_settings,
            clear_plugin_settings,
            get_plugin_settings_status,
            add_custom_app_index,
            get_custom_app_indexes,
            delete_custom_app_index,
        ])
        .run(context)
        .expect("error while running tauri application");
}

fn build_file_watch_config() -> api::file_watcher::WatchConfig {
    let config = config::Config::read_local_config().unwrap_or_default();
    build_file_watch_config_from(&config.base)
}

fn build_file_watch_config_from(config: &config::BaseConfig) -> api::file_watcher::WatchConfig {
    let roots = config
        .local_file_search_paths
        .clone()
        .unwrap_or_default()
        .into_iter()
        .map(PathBuf::from)
        .filter(|path| path.is_dir())
        .collect();
    api::file_watcher::WatchConfig {
        roots,
        excluded_paths: config
            .local_file_search_exclude_paths
            .clone()
            .into_iter()
            .map(PathBuf::from)
            .collect(),
        excluded_extensions: config.local_file_search_exclude_types.clone(),
        ..Default::default()
    }
}

fn restart_file_watcher(app: &AppHandle) {
    if let Some(state) = app.try_state::<Mutex<Option<api::file_watcher::FileWatcher>>>() {
        let mut guard = state.lock().unwrap();
        if let Some(watcher) = guard.as_mut() {
            watcher.stop_in_place();
        }
        *guard = None;
        let config = build_file_watch_config();
        if config.roots.is_empty() {
            println!("[FileWatcher] 文件包含路径为空，未启动监听");
            return;
        }
        let sender = app
            .state::<Mutex<api::file_watcher::FileIndexUpdateService>>()
            .lock()
            .unwrap()
            .sender();
        println!("[FileWatcher] 监听配置目录: {:?}", config.roots);
        match api::file_watcher::FileWatcher::start(config, move |events| {
            let changes = api::file_watcher::events_to_index_changes(
                &events,
                api::explorer::file_path_to_index,
            );
            println!(
                "[FileWatcher] 收到 {} 个事件，转换为 {} 个索引变更",
                events.len(),
                changes.len()
            );
            if !changes.is_empty() {
                if let Err(error) = sender.send(api::file_watcher::IndexMessage::Batch(changes)) {
                    eprintln!("[FileWatcher] 无法提交增量索引任务: {error}");
                }
            }
        }) {
            Ok(watcher) => {
                *guard = Some(watcher);
                println!("[FileWatcher] 文件监听已启动");
            }
            Err(error) => eprintln!("[FileWatcher] 文件监听启动失败，应用继续运行: {error}"),
        }
    }
}

fn stop_file_watcher(app: &AppHandle) {
    if let Some(state) = app.try_state::<Mutex<Option<api::file_watcher::FileWatcher>>>() {
        let mut guard = state.lock().unwrap();
        if let Some(watcher) = guard.as_mut() {
            watcher.stop_in_place();
        }
        *guard = None;
    }
}

// 启动前会再次确认旧句柄已清理，供配置变更的串行流程调用。
fn start_file_watcher(app: &AppHandle) {
    restart_file_watcher(app);
}

fn default_file_search_paths() -> Vec<String> {
    let mut paths = Vec::<PathBuf>::new();

    if let Some(user_profile) = std::env::var_os("USERPROFILE").map(PathBuf::from) {
        for directory in [
            "Desktop",
            "Documents",
            "Downloads",
            "Pictures",
            "Music",
            "Videos",
        ] {
            let path = user_profile.join(directory);
            if path.is_dir() {
                paths.push(path);
            }
        }
    }
    if let Some(one_drive) = std::env::var_os("OneDrive").map(PathBuf::from) {
        if one_drive.is_dir() {
            paths.push(one_drive);
        }
    }

    #[cfg(target_os = "windows")]
    {
        let system_drive = std::env::var("SystemDrive")
            .unwrap_or_else(|_| "C:".to_string())
            .trim_end_matches('\\')
            .to_ascii_lowercase();
        paths.extend(
            api::explorer::get_drives()
                .into_iter()
                .filter(|(_, drive_type)| drive_type == "Fixed Drive")
                .map(|(path, _)| PathBuf::from(path))
                .filter(|path| {
                    path.to_string_lossy()
                        .trim_end_matches('\\')
                        .to_ascii_lowercase()
                        != system_drive
                }),
        );
    }

    paths.sort_by_key(|path| path.to_string_lossy().to_ascii_lowercase());
    paths.dedup_by(|left, right| {
        left.to_string_lossy()
            .eq_ignore_ascii_case(&right.to_string_lossy())
    });
    paths
        .into_iter()
        .map(|path| path.to_string_lossy().into_owned())
        .collect()
}
