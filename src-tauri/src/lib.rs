//! 桌面壳：找到库文件的位置、把保管层与校时暴露成几个 IPC 命令、管窗口，
//! 以及托盘 / 开机自启 / 全局热键这三件壳层事。
//!
//! 这里**没有**任何 TOTP 语义（算法在前端 `src/core/`），也**没有**任何库结构语义
//! （schema 也在前端）。后端只见到一个 JSON 字符串。托盘与热键同样只收「前端的决策
//! 结果」（schema.ts 里的几个布尔与一个快捷键串）照单执行，Rust 不校验条目语义；
//! 决策在前端（vault payload 是权威），执行在 Rust。壳层加密库里读不到的部分
//! （库处于锁定态时）按出厂默认跑，解锁后由前端补推。

use std::path::PathBuf;
use std::sync::Mutex;

use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, State, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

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

// ———————— 壳层：托盘 / 关窗到托盘 / 全局热键 / 自启 ————————
//
// 决策与执行分开：开关与热键串住 vault payload（前端 schema.ts 是权威），经
// shell_apply_settings / shell_set_autostart 推过来，Rust 只照办。这里没有条目语义，
// 也不持久化壳层状态 —— 库锁定时读不到 payload，就按出厂默认跑（托盘可见、X=退出、
// 无热键、不写注册表），解锁后前端补推。

/// 壳层「最近一次被推到的状态」。默认值与 schema.ts 的 DEFAULT_SETTINGS 对齐：
/// 托盘可见、X=退出、无热键。托盘图标本身在启动时构建（出厂默认可见）。
#[derive(Default)]
struct ShellPrefs(Mutex<ShellPrefsInner>);

#[derive(Default)]
struct ShellPrefsInner {
    /// true = 主窗口关闭按钮改走「隐藏到托盘」而不是退出。
    close_to_tray: bool,
    /// 当前已注册的唤起热键（accelerator 串）。None = 未注册。
    hotkey: Option<String>,
}

/// 唤出主窗口（托盘左键 / 全局热键 / 第二个启动实例都走这里）：显示、从最小化恢复、给焦点。
fn show_main_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

/// 托盘图标 + 菜单。条目语义是前端的事，托盘只做壳层三件事：唤出、上锁请求（emit 给前端，
/// 上不上锁由 doLock 按会话状态决定）、退出。托盘 UI 是真机自动化的盲区，菜单两条留人验。
fn build_tray(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let show = MenuItem::with_id(app, "show", "显示主窗口", true, None::<&str>)?;
    let lock = MenuItem::with_id(app, "lock", "立即上锁", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &lock, &quit])?;
    let icon = app
        .default_window_icon()
        .cloned()
        .ok_or("没有应用图标，无法构建托盘")?;
    TrayIconBuilder::with_id("main-tray")
        .icon(icon)
        .tooltip("LocalOTP · 本机保管库")
        .menu(&menu)
        // 左键单击 = 唤出窗口，菜单只在右键弹
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "lock" => {
                let _ = app.emit("localotp://lock", ());
            }
            "quit" => app.exit(0),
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

/// 推送前端决策好的壳层设置：托盘可见性、关闭到托盘标志、热键注册/注销。
/// 归一化（无托盘 ⇒ 无「关闭即隐藏」）前端 schema.ts 已做一次，这里再拦一道防线。
/// 任何失败（热键串非法、被占用、托盘不可用）都原样 Err —— 前端必须显性展示，
/// 绝不允许假装注册成功；失败路径下热键保持「注册新键成功才释放旧键」，状态不变。
#[tauri::command(async)]
fn shell_apply_settings(
    app: AppHandle,
    prefs: State<'_, ShellPrefs>,
    tray_enabled: bool,
    close_to_tray: bool,
    hotkey_enabled: bool,
    hotkey_accelerator: String,
) -> Result<(), String> {
    // 托盘可见性（托盘在启动时已构建，前端可随时开/关）
    if let Some(tray) = app.tray_by_id("main-tray") {
        tray.set_visible(tray_enabled)
            .map_err(|e| format!("托盘可见性更新失败：{e}"))?;
    }

    // 双保险：没有托盘图标就没有「藏进托盘」这个语义
    let close_to_tray = tray_enabled && close_to_tray;

    // 托盘可见性已生效，关窗标志与它同属一个子项，先落状态：热键段若失败提前 Err，
    // 已生效的托盘与关窗标志仍是记账一致的事实，前端报错只关乎热键。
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
            // 等价变体（如 Ctrl+Alt+O 改成 ctrl+alt+o）解析为同一 Shortcut，直接 register
            // 会撞 AlreadyRegistered —— 那是自己占的，不是别的程序。is_registered 查的是
            // 本插件自己的注册表（他程序注册返回 false），命中即等价于已注册：
            // 不碰系统（也不释放旧键——它就是同一个物理热键），只更新记账串。
            if current.is_some() && app.global_shortcut().is_registered(new_acc) {
                equivalent_variant = true;
            } else {
                // 新键注册失败直接 Err，旧键原封不动 —— 不做静默降级
                app.global_shortcut()
                    .register(new_acc)
                    .map_err(|e| format!("热键「{new_acc}」注册失败：{e}（组合串写错，或已被别的程序占用）"))?;
            }
        }
        if let Some(old_acc) = current.as_deref() {
            // 等价变体不释放旧键（同一物理热键）；其余路径释放失败只当它仍在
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

/// 写/删开机自启项。Windows 落在**当前用户**的
/// HKCU\Software\Microsoft\Windows\CurrentVersion\Run（无需管理员），值内容是当前 exe 路径。
/// 失败（比如注册表写不进）原样返回，由前端展示。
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
        // single-instance 必须第一个注册（官方要求）：第二次启动从此是确定的
        // 「聚焦既有实例」，不再是两个实例抢 WebView2 用户数据目录的未定义行为。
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
                    // 本程序只会注册「唤起主窗口」这一个用途的热键，全局处理不必区分按下的是哪枚
                    if event.state() == ShortcutState::Pressed {
                        show_main_window(app);
                    }
                })
                .build(),
        )
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // 默认（false）维持既有语义：X = 退出。开了「关闭到托盘」才拦截成隐藏。
                // 隐藏后锁屏走的是前端 blur 路径（app.ts window.addEventListener('blur')）：
                // 实测 visibilityState 保持 'visible' —— tao-0.37.3 的 hide 只 ShowWindow(SW_HIDE)，
                // 不动 WebView2 controller 的 IsVisible（wry-0.57.3 只有 webview.set_visible 才调），
                // 所以 Chromium 不认为页面进了后台，visibilitychange 永不触发；但真实 blur 照发。
                // 若未来 WebView2 改掉 hide 时的 blur 行为，tray-check 的加密会话段会红。
                let close_to_tray = window
                    .app_handle()
                    .state::<ShellPrefs>()
                    .0
                    .lock()
                    .map(|p| p.close_to_tray)
                    .unwrap_or(false);
                if close_to_tray {
                    api.prevent_close();
                    let _ = window.hide();
                }
            }
        })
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
            app.manage(ShellPrefs::default());
            // 托盘失败不拦启动：托盘是默认可见性增强，不是出码能力的组成部分，
            // 让出码器因图标问题整体不可用与失败比例不相称。失败没有日志通道，
            // 结果是托盘静默缺失（窗口功能不受影响）——这是选定的降级，不是疏忽。
            if let Err(e) = build_tray(app) {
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
            vault_change_master,
            clock_load,
            clock_save,
            clock_probe,
            vault_path,
            vault_kdf,
            aegis_decrypt,
            aegis_encrypt,
            shell_apply_settings,
            shell_set_autostart
        ])
        .run(tauri::generate_context!())
        .expect("LocalOTP 启动失败");
}

mod clock;
