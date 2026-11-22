//! 桌面壳：只做三件事 —— 找到库文件的位置、把保管层与校时暴露成几个 IPC 命令、管窗口。
//!
//! 这里**没有**任何 TOTP 语义（算法在前端 `src/core/`），也**没有**任何库结构语义
//! （schema 也在前端）。后端只见到一个 JSON 字符串。这样两边各自的正确性可以分开论证。

use std::path::PathBuf;

use tauri::{Manager, State};

use lotp_aegis::AegisError;
use lotp_store::{IpcError, Status, Store};
#[cfg(debug_assertions)]
use lotp_store::KdfParams;

/// 库与 clock.json 的所在目录，以及「这是不是自动化用的临时目录」。Windows 上真库在
/// `%APPDATA%\dev.localotp.desktop\`，另一台机器上路径不同但由系统给出，不写死。
///
/// 只有 **debug 构建**才认 `LOCALOTP_VAULT_DIR` 环境变量：自动冒烟脚本要用一个临时目录
/// 跑「建库 → 加条目 → 上锁 → 重开」整条路，同时绝不碰开发者自己的真库。
/// release 构建里这段代码根本不存在，正式用户没有任何旁路。
///
/// 返回第二个值是因为：debug 构建会给**临时目录**用便宜一档的 scrypt（免得每次解锁等半分钟），
/// 但如果有人不带旁路跑 `tauri dev`，那它写的就是真库目录 —— 这时必须用满档 N=2^17，
/// 否则会在用户不知道的情况下把真库的 KDF 弱化。
fn vault_dir(app: &tauri::App) -> Result<(PathBuf, bool), String> {
    #[cfg(debug_assertions)]
    if let Ok(p) = std::env::var("LOCALOTP_VAULT_DIR") {
        if !p.trim().is_empty() {
            let dir = PathBuf::from(p);
            std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建 {}：{e}", dir.display()))?;
            return Ok((dir, true));
        }
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法确定应用数据目录：{e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("无法创建 {}：{e}", dir.display()))?;
    Ok((dir, false))
}

// ———————— 线程模型（别想当然）————————
//
// Tauri 2 的同步 `#[tauri::command]` **不是**「跑在 IPC 工作线程上」：wrapper 生成的是
// Blocking 档，函数体在处理 WebView2 事件的 UI 线程上内联执行（tauri-macros 2.7.6
// wrapper.rs:50/425），scrypt、错口令罚站 sleep、SNTP 全额预算都会把窗口冻住。
// 带 `async` 参数的命令走 sync_threadpool 档（wrapper.rs:116/258），同步函数体被丢进
// 异步运行时的工作线程 —— 所有做磁盘 I/O、scrypt、网络或可能 sleep 的命令一律要标。
// 只做内存操作或纯字符串返回的（vault_lock / vault_path / vault_kdf）保持同步即可。

#[tauri::command(async)]
fn vault_status(store: State<'_, Store>) -> Result<Status, IpcError> {
    store.status().map_err(IpcError::from)
}

#[tauri::command(async)]
fn vault_init(store: State<'_, Store>, master: String, payload: String) -> Result<(), IpcError> {
    store.init(&master, &payload).map_err(IpcError::from)
}

#[tauri::command(async)]
fn vault_unlock(store: State<'_, Store>, master: String) -> Result<String, IpcError> {
    store.unlock(&master).map_err(IpcError::from)
}

#[tauri::command]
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

/// 供 UI 显示「库到底在哪个文件里」——用户有权知道自己数据的位置。
#[tauri::command]
fn vault_path(store: State<'_, Store>) -> String {
    store.vault_path().display().to_string()
}

// ———————— Aegis 备份容器的加解密（lotp-aegis）————————
//
// 这两个命令只收「整份容器文本 + 口令」、吐「内层 db JSON 字符串」：条目语义仍在前端
// src/core/aegis.ts，Rust 一侧不懂 type/info/digits —— 与 vault_* 命令同一条不变量。
// 密文与口令不以任何形式落日志（整个后端没有日志通道，这是设计）。

fn aegis_error(e: AegisError) -> IpcError {
    IpcError {
        kind: e.kind(),
        message: e.to_string(),
    }
}

/// 整份 Aegis 加密容器文本 + 口令 → 内层 db JSON 文本。明文备份不走这里（前端 classifyAegis 分流）。
/// scrypt 派生在同步命令里会冻 UI 线程，必须走 async 档。
#[tauri::command(async)]
fn aegis_decrypt(file_text: String, passphrase: String) -> Result<String, IpcError> {
    lotp_aegis::decrypt_db(&file_text, &passphrase).map_err(aegis_error)
}

/// 内层 db JSON 文本 + 口令 → 整份 Aegis 加密容器文本（单 PasswordSlot，N=2^15/r=8/p=1）。
#[tauri::command(async)]
fn aegis_encrypt(db_text: String, passphrase: String) -> Result<String, IpcError> {
    lotp_aegis::encrypt_db(&db_text, &passphrase).map_err(aegis_error)
}

/// SNTP 校时。标 `async` 让同步函数体跑到异步运行时的工作线程上（Blocking 档会内联冻住
/// UI 线程，网络预算最坏能冻结十几秒）；它是本程序唯一的出网调用，参数只有服务器名单与超时。
#[tauri::command(async)]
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
            let (dir, scratch) = vault_dir(app)?;
            // 只有「明确指定的临时目录」才降级 KDF；真库目录永远用满档 N=2^17。
            // release 构建（发给用户的那份）里 dev_default() 这条路压根不参与编译。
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
            vault_kdf,
            aegis_decrypt,
            aegis_encrypt
        ])
        .run(tauri::generate_context!())
        .expect("LocalOTP 启动失败");
}

mod clock;
