// Tauri 壳：IPC 命令、托盘/热键/自启、退出握手。
use std::path::PathBuf;
use std::sync::Mutex;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

use lotp_aegis::AegisError;
use lotp_store::{IpcError, LocalRecoveryPreview, Status, Store};
#[cfg(debug_assertions)]
use lotp_store::KdfParams;

fn vault_dir(app: &tauri::App) -> Result<(PathBuf, bool), String> {
    #[cfg(debug_assertions)]
    if let Ok(p) = std::env::var("LOCALOTP_VAULT_DIR") {
        if !p.trim().is_empty() {
            let dir = PathBuf::from(p);
            std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建 {}：{e}", dir.display()))?;
            let temp = std::fs::canonicalize(std::env::temp_dir()).ok();
            let canonical = std::fs::canonicalize(&dir).map_err(|e| format!("无法定位测试库目录：{e}"))?;
            let scratch = temp.is_some_and(|temp| canonical != temp && canonical.starts_with(temp));
            return Ok((dir, scratch));
        }
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法确定应用数据目录：{e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建 {}：{e}", dir.display()))?;
    Ok((dir, false))
}

#[tauri::command(async)]
fn vault_status(store: State<'_, Store>) -> Result<Status, IpcError> {
    store.status().map_err(IpcError::from)
}

#[tauri::command(async)]
fn vault_init(store: State<'_, Store>, master: String, payload: String) -> Result<(), IpcError> {
    store.init(&master, &payload).map_err(IpcError::from)
}

#[tauri::command(async)]
fn vault_init_device(store: State<'_, Store>, payload: String) -> Result<(), IpcError> {
    store.init_device(&payload).map_err(IpcError::from)
}

#[tauri::command(async)]
fn vault_unlock_device(store: State<'_, Store>) -> Result<String, IpcError> {
    store.unlock_device().map_err(IpcError::from)
}

#[tauri::command(async)]
fn vault_enable_app_lock(store: State<'_, Store>, master: String) -> Result<(), IpcError> {
    store.enable_app_lock(&master).map_err(IpcError::from)
}

#[tauri::command(async)]
fn vault_disable_app_lock(store: State<'_, Store>, master: String) -> Result<(), IpcError> {
    store.disable_app_lock(&master).map_err(IpcError::from)
}

#[tauri::command(async)]
fn vault_unlock(store: State<'_, Store>, master: String) -> Result<String, IpcError> {
    store.unlock(&master).map_err(IpcError::from)
}

#[tauri::command(async)]
fn vault_lock(store: State<'_, Store>) -> Result<(), IpcError> {
    store.lock().map_err(IpcError::from)
}

#[tauri::command(async)]
fn vault_read(store: State<'_, Store>) -> Result<String, IpcError> {
    store.read().map_err(IpcError::from)
}

#[tauri::command(async)]
fn vault_write(store: State<'_, Store>, payload: String) -> Result<(), IpcError> {
    store.write(&payload).map_err(IpcError::from)
}

#[tauri::command(async)]
fn vault_reconcile_local_backup(store: State<'_, Store>) -> Result<(), IpcError> {
    store.reconcile_local_backup().map_err(IpcError::from)
}

#[tauri::command(async)]
fn vault_preview_local_recovery(
    store: State<'_, Store>,
    master: Option<String>,
) -> Result<LocalRecoveryPreview, IpcError> {
    store.preview_local_recovery(master.as_deref()).map_err(IpcError::from)
}

#[tauri::command(async)]
fn vault_restore_local_recovery(
    store: State<'_, Store>,
    revision: String,
    master: Option<String>,
) -> Result<String, IpcError> {
    store.restore_local_recovery(&revision, master.as_deref()).map_err(IpcError::from)
}

#[tauri::command(async)]
fn vault_change_master(store: State<'_, Store>, old: String, new: String) -> Result<(), IpcError> {
    store.change_master(&old, &new).map_err(IpcError::from)
}

#[tauri::command(async)]
fn clock_load(store: State<'_, Store>) -> Result<Option<String>, IpcError> {
    store.clock_load().map_err(IpcError::from)
}

#[tauri::command(async)]
fn clock_save(store: State<'_, Store>, raw: String) -> Result<(), IpcError> {
    store.clock_save(&raw).map_err(IpcError::from)
}

#[tauri::command]
fn vault_path(store: State<'_, Store>) -> String {
    store.vault_path().display().to_string()
}

#[tauri::command(async)]
fn vault_snapshot(store: State<'_, Store>, master: Option<String>) -> Result<Vec<u8>, IpcError> {
    store.snapshot(master.as_deref()).map_err(IpcError::from)
}

#[tauri::command(async)]
fn vault_restore_snapshot(bytes: Vec<u8>, master: String) -> Result<String, IpcError> {
    Store::open_snapshot(&bytes, &master).map_err(IpcError::from)
}

fn aegis_error(e: AegisError) -> IpcError {
    IpcError {
        kind: e.kind(),
        message: e.to_string(),
    }
}

#[tauri::command(async)]
fn aegis_decrypt(file_text: String, passphrase: String) -> Result<String, IpcError> {
    lotp_aegis::decrypt_db(&file_text, &passphrase).map_err(aegis_error)
}

#[tauri::command(async)]
fn aegis_encrypt(db_text: String, passphrase: String) -> Result<String, IpcError> {
    lotp_aegis::encrypt_db(&db_text, &passphrase).map_err(aegis_error)
}

#[tauri::command(async)]
fn clock_probe(servers: Vec<String>, timeout_ms: u64) -> Result<clock::Probe, IpcError> {
    clock::probe_any(&servers, timeout_ms).map_err(|e| IpcError {
        kind: "clock",
        message: e.to_string(),
    })
}

#[tauri::command]
fn vault_kdf(store: State<'_, Store>) -> String {
    store.kdf_label()
}

#[derive(Default)]
struct ShellPrefs(Mutex<ShellPrefsInner>);

#[derive(Default, Clone, Copy, PartialEq)]
enum ExitPhase { #[default] Off, Ready, Waiting }

#[derive(Default)]
struct ExitGuard(Mutex<ExitPhase>);

#[tauri::command]
fn shell_set_exit_guard(guard: State<'_, ExitGuard>, ready: bool) {
    *guard.0.lock().unwrap_or_else(|e| e.into_inner()) =
        if ready { ExitPhase::Ready } else { ExitPhase::Off };
}

#[tauri::command(async)]
fn shell_cancel_exit(app: AppHandle, guard: State<'_, ExitGuard>) {
    let mut phase = guard.0.lock().unwrap_or_else(|e| e.into_inner());
    if *phase != ExitPhase::Waiting {
        return;
    }
    *phase = ExitPhase::Ready;
    drop(phase);

    if app.get_webview_window("main").is_some_and(|w| matches!(w.is_visible(), Ok(false))) {
        show_main_window(&app);
    }
}

#[tauri::command(async)]
fn shell_finish_exit(app: AppHandle, guard: State<'_, ExitGuard>) {
    let mut phase = guard.0.lock().unwrap_or_else(|e| e.into_inner());
    if *phase == ExitPhase::Waiting {
        *phase = ExitPhase::Off;
        drop(phase);
        app.exit(0)
    }
}

fn defer_exit(app: &AppHandle) -> bool {
    let guard = app.state::<ExitGuard>();
    let mut phase = guard.0.lock().unwrap_or_else(|e| e.into_inner());
    match *phase {
        ExitPhase::Off => false,
        ExitPhase::Waiting => true,
        ExitPhase::Ready => {

            *phase = ExitPhase::Waiting;
            drop(phase);
            let app = app.clone();
            tauri::async_runtime::spawn_blocking(move || {
                if app.get_webview_window("main").is_none()
                    || app.emit_to("main", "localotp://before-exit", ()).is_err()
                {
                    let guard = app.state::<ExitGuard>();
                    let mut phase = guard.0.lock().unwrap_or_else(|e| e.into_inner());
                    if *phase == ExitPhase::Waiting {
                        *phase = ExitPhase::Off;
                        drop(phase);
                        app.exit(0);
                    }
                }
            });
            true
        }
    }
}

#[derive(Default)]
struct ShellPrefsInner {

    close_to_tray: bool,

    hotkey: Option<String>,
}

const TRAY_ID: &str = "main-tray";

fn show_main_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

fn tray_available(app: &AppHandle) -> bool {
    app.tray_by_id(TRAY_ID).is_some()
}

fn effective_close_to_tray(tray_available: bool, tray_enabled: bool, requested: bool) -> bool {
    tray_available && tray_enabled && requested
}

fn build_tray(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    #[cfg(debug_assertions)]
    if std::env::var("LOCALOTP_TEST_FAIL_TRAY").is_ok_and(|v| v == "1") {
        return Err("LOCALOTP_TEST_FAIL_TRAY=1：按测试要求模拟托盘构建失败".into());
    }
    let show = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
    let lock = MenuItem::with_id(app, "lock", "立即上锁", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &lock, &quit])?;
    let icon = app
        .default_window_icon()
        .cloned()
        .ok_or("没有应用图标，无法构建托盘")?;
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip("LocalOTP · 本机保管库")
        .menu(&menu)

        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "lock" => {
                let _ = app.emit("localotp://lock", ());
            }
            "quit" if !defer_exit(app) => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

#[tauri::command(async)]
fn shell_apply_settings(
    app: AppHandle,
    prefs: State<'_, ShellPrefs>,
    tray_enabled: bool,
    close_to_tray: bool,
    hotkey_enabled: bool,
    hotkey_accelerator: String,
) -> Result<(), String> {

    let tray = app.tray_by_id(TRAY_ID);
    let tray_available = tray.is_some();
    if !tray_available && tray_enabled {
        return Err("系统托盘图标不可用（构建失败或通知区拒绝接入），无法开启「系统托盘图标」。".to_string());
    }
    if let Some(tray) = tray {
        tray.set_visible(tray_enabled)
            .map_err(|e| format!("托盘可见性更新失败：{e}"))?;
    }

    let close_to_tray = effective_close_to_tray(tray_available, tray_enabled, close_to_tray);

    if let Ok(mut p) = prefs.0.lock() {
        p.close_to_tray = close_to_tray;
    }

    let acc = hotkey_accelerator.trim().to_string();
    let next_hotkey = if hotkey_enabled && !acc.is_empty() {
        Some(acc)
    } else {
        None
    };
    let current = prefs.0.lock().ok().and_then(|p| p.hotkey.clone());
    if next_hotkey != current {
        let mut equivalent_variant = false;
        if let Some(new_acc) = next_hotkey.as_deref() {

            if current.is_some() && app.global_shortcut().is_registered(new_acc) {
                equivalent_variant = true;
            } else {

                app.global_shortcut()
                    .register(new_acc)
                    .map_err(|e| format!("热键「{new_acc}」注册失败：{e}（组合串写错，或已被别的程序占用）"))?;
            }
        }
        if let Some(old_acc) = current.as_deref() {

            if !equivalent_variant {
                let _ = app.global_shortcut().unregister(old_acc);
            }
        }
    }

    if let Ok(mut p) = prefs.0.lock() {
        p.hotkey = next_hotkey;
    }
    Ok(())
}

#[tauri::command(async)]
fn shell_set_autostart(app: AppHandle, enabled: bool) -> Result<(), String> {
    use tauri_plugin_autostart::ManagerExt;
    let auto = app.autolaunch();
    if enabled {
        auto.enable().map_err(|e| format!("开机自启写入失败：{e}"))
    } else {
        auto.disable().map_err(|e| format!("开机自启移除失败：{e}"))
    }
}

pub fn run() {
    tauri::Builder::default()

        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| {

                    if event.state() == ShortcutState::Pressed {
                        show_main_window(app);
                    }
                })
                .build(),
        )
        .manage(ExitGuard::default())
        .on_page_load(|webview, payload| {
            if webview.label() == "main" && matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                let guard = webview.state::<ExitGuard>();
                *guard.0.lock().unwrap_or_else(|e| e.into_inner()) = ExitPhase::Off;
            }
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {

                let close_to_tray = window
                    .app_handle()
                    .state::<ShellPrefs>()
                    .0
                    .lock()
                    .map(|p| p.close_to_tray)
                    .unwrap_or(false);

                let hide = effective_close_to_tray(tray_available(window.app_handle()), true, close_to_tray);
                if hide {
                    api.prevent_close();

                    if window.hide().is_ok() {
                        let _ = window.app_handle().emit("localotp://hidden", ());
                    }
                } else if defer_exit(window.app_handle()) {
                    api.prevent_close();
                }
            }
        })
        .setup(|app| {
            let (dir, scratch) = vault_dir(app)?;

            #[cfg(debug_assertions)]
            let store = if scratch {
                Store::with_kdf(dir, KdfParams::dev_default())
            } else {
                Store::new(dir)
            };
            #[cfg(not(debug_assertions))]
            let store = {
                let _ = scratch;
                Store::new(dir)
            };
            app.manage(store);
            app.manage(ShellPrefs::default());

            #[cfg(debug_assertions)]
            let tray_build: Result<(), Box<dyn std::error::Error>> =
                if std::env::var("LOCALOTP_TEST_FAIL_TRAY").as_deref() == Ok("1") {
                    Err("LOCALOTP_TEST_FAIL_TRAY=1：按测试要求模拟 build_tray 失败".into())
                } else {
                    build_tray(app)
                };
            #[cfg(not(debug_assertions))]
            let tray_build = build_tray(app);

            if let Err(e) = tray_build {
                let _ = e;
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            vault_status,
            vault_init,
            vault_unlock,
            vault_lock,
            vault_read,
            vault_write,
            vault_reconcile_local_backup,
            vault_preview_local_recovery,
            vault_restore_local_recovery,
            vault_change_master,
            vault_init_device,
            vault_unlock_device,
            vault_enable_app_lock,
            vault_disable_app_lock,
            clock_load,
            clock_save,
            clock_probe,
            vault_path,
            vault_kdf,
            vault_snapshot,
            vault_restore_snapshot,
            aegis_decrypt,
            aegis_encrypt,
            shell_apply_settings,
            shell_set_exit_guard,
            shell_finish_exit,
            shell_cancel_exit,
            shell_set_autostart
        ])
        .run(tauri::generate_context!())
        .expect("LocalOTP 启动失败");
}

mod clock;

#[cfg(test)]
#[path = "../unit-tests/shell_rules_tests.rs"]
mod shell_rules_tests;
