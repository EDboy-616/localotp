//! 桌面壳：只做三件事 —— 找到库文件的位置、把保管层与校时暴露成几个 IPC 命令、管窗口。
//!
//! 这里**没有**任何 TOTP 语义（算法在前端 `src/core/`），也**没有**任何库结构语义
//! （schema 也在前端）。后端只见到一个 JSON 字符串。这样两边各自的正确性可以分开论证。

use std::path::PathBuf;

use tauri::{Manager, State};

use lotp_store::{IpcError, KdfParams, Status, Store};

/// 库与 clock.json 的所在目录。Windows 上是
/// `%APPDATA%\dev.localotp.desktop\`，另一台机器上路径不同但由系统给出，不写死。
///
/// 只有 **debug 构建**才认 `LOCALOTP_VAULT_DIR` 环境变量：自动冒烟脚本要用一个临时目录
/// 跑「建库 → 加条目 → 上锁 → 重开」整条路，同时绝不碰开发者自己的真库。
/// release 构建里这段代码根本不存在，正式用户没有任何旁路。
fn vault_dir(app: &tauri::App) -> Result<PathBuf, String> {
    #[cfg(debug_assertions)]
    if let Ok(p) = std::env::var("LOCALOTP_VAULT_DIR") {
        if !p.trim().is_empty() {
            let dir = PathBuf::from(p);
            std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建 {}：{e}", dir.display()))?;
            return Ok(dir);
        }
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法确定应用数据目录：{e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建 {}：{e}", dir.display()))?;
    Ok(dir)
}

#[tauri::command]
fn vault_status(store: State<'_, Store>) -> Result<Status, IpcError> {
    store.status().map_err(IpcError::from)
}

#[tauri::command]
fn vault_init(store: State<'_, Store>, master: String, payload: String) -> Result<(), IpcError> {
    store.init(&master, &payload).map_err(IpcError::from)
}

#[tauri::command]
fn vault_unlock(store: State<'_, Store>, master: String) -> Result<String, IpcError> {
    store.unlock(&master).map_err(IpcError::from)
}

#[tauri::command]
fn vault_lock(store: State<'_, Store>) -> Result<(), IpcError> {
    store.lock().map_err(IpcError::from)
}

#[tauri::command]
fn vault_read(store: State<'_, Store>) -> Result<String, IpcError> {
    store.read().map_err(IpcError::from)
}

#[tauri::command]
fn vault_write(store: State<'_, Store>, payload: String) -> Result<(), IpcError> {
    store.write(&payload).map_err(IpcError::from)
}

#[tauri::command]
fn vault_change_master(store: State<'_, Store>, old: String, new: String) -> Result<(), IpcError> {
    store.change_master(&old, &new).map_err(IpcError::from)
}

#[tauri::command]
fn clock_load(store: State<'_, Store>) -> Result<Option<String>, IpcError> {
    store.clock_load().map_err(IpcError::from)
}

#[tauri::command]
fn clock_save(store: State<'_, Store>, raw: String) -> Result<(), IpcError> {
    store.clock_save(&raw).map_err(IpcError::from)
}

/// 供 UI 显示「库到底在哪个文件里」——用户有权知道自己数据的位置。
#[tauri::command]
fn vault_path(store: State<'_, Store>) -> String {
    store.vault_path().display().to_string()
}

/// SNTP 校时。同步命令跑在 IPC 的工作线程上，不阻塞 UI 线程；
/// 它是本程序唯一的出网调用，参数只有服务器名单与超时。
#[tauri::command]
fn clock_probe(servers: Vec<String>, timeout_ms: u64) -> Result<clock::Probe, IpcError> {
    clock::probe_any(&servers, timeout_ms).map_err(|e| IpcError {
        kind: "clock",
        message: e.to_string(),
    })
}

/// 界面显示 KDF 口径用（「主口令只用于派生密钥（scrypt N=2^17…）」）。
/// 这句话必须来自后端，否则 debug 构建就在对用户撒谎。
#[tauri::command]
fn vault_kdf(store: State<'_, Store>) -> String {
    store.kdf_label()
}

pub fn run() {
    tauri::Builder::default()
        .setup(|app| {
            let dir = vault_dir(app)?;
            // debug 构建用便宜一档的 KDF，只为了让冒烟脚本不用等半分钟；
            // release 构建（也就是发给用户的那份）走 default() 的 N=2^17。
            #[cfg(debug_assertions)]
            let store = Store::with_kdf(dir, KdfParams::dev_default());
            #[cfg(not(debug_assertions))]
            let store = Store::new(dir);
            app.manage(store);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            vault_status,
            vault_init,
            vault_unlock,
            vault_lock,
            vault_read,
            vault_write,
            vault_change_master,
            clock_load,
            clock_save,
            clock_probe,
            vault_path,
            vault_kdf
        ])
        .run(tauri::generate_context!())
        .expect("LocalOTP 启动失败");
}

mod clock;
