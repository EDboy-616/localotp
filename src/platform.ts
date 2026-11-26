/**
 * 运行环境适配层 —— 全项目唯一允许出现 `@tauri-apps/*` 与 `localStorage` 的文件。
 *
 * 为什么要这层：`src/core/` 里的算法与时钟数学必须能在浏览器和 node 里直接跑测试；
 * 一旦 core 里出现 invoke/localStorage，单测就要 mock 平台，测试和被测物纠缠不清。
 * 所以这里只导出「能力」（VaultBackend / ClockNative），不导出「平台判断」。
 *
 * IPC 边界上的约定（与 `src-tauri/src/lib.rs`、`crates/lotp-store` 对齐）：
 * - 后端只认 JSON 字符串；条目的语义与校验在前端 `schema.ts`，Rust 一侧不懂。
 * - 错误统一是 `{kind, message, wait_ms}`；kind 的取值与 `UnlockError['kind']` 对齐。
 * - 解锁后的账号 JSON 和用户输入的口令会通过本地 IPC。设备保护凭据和派生密钥只在 Rust 内使用。
 */

import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { type AegisVaultPort } from './core/aegis.js'
import { parseClock, serializeClock, EMPTY_CLOCK, type ClockState, type SnipProbe } from './core/clock.js'
import { createEmptyPayload, validatePayload, type VaultPayload } from './core/schema.js'
import { pushLoadNotices } from './load-notices.js'
import {
  createMemoryBackend,
  createMemorySidecar,
  type SidecarBackend,
  type VaultBackend,
  type VaultStatus,
} from './core/vault.js'

/** 一次成功校时测量的展示 + 计算所需字段。 */
export interface ProbeResult extends SnipProbe {
  rttMs: number
  server: string
}

export interface ClockNative {
  /** 后端能否真的校时。浏览器模式为 false：跨源页面读不到 Date 头，只能手动微调。 */
  readonly available: boolean
  readonly label: string
  probe(servers: readonly string[], timeoutMs: number): Promise<ProbeResult>
  load(): Promise<ClockState>
  save(state: ClockState): Promise<void>
}

/** 推给桌面壳立即执行的壳层设置。权威值住 vault payload（前端是决策方），壳只负责执行。 */
export interface ShellPrefsView {
  trayEnabled: boolean
  closeToTray: boolean
  hotkeyEnabled: boolean
  hotkeyAccelerator: string
}

/** 桌面壳能力：托盘可见性 / 关闭语义 / 全局热键 / 自启注册表 / 锁定请求事件。 */
export interface ShellPort {
/**
 * 推送托盘可见性、关闭到托盘标志与热键注册。失败（热键串非法或被占用等）会 reject，
 * 调用方必须把错误显性展示 —— 注册失败绝不允许假装成功。失败只限于失败的那个子项：
 * 托盘与关窗标志先于热键生效并落记账（Rust 侧顺序如此），热键失败时它们已生效且账实一致。
 */
  apply(prefs: ShellPrefsView): Promise<void>
  /** 开机自启的写/删。失败同样 reject 并由调用方展示。 */
  setAutostart(enabled: boolean): Promise<void>
  /** 订阅壳层发来的「立即上锁」请求（托盘菜单）。页面生命周期内常驻。 */
  onLock(handler: () => void): Promise<void>
  /** 主窗口已由桌面壳隐藏到托盘。WebView2 此时可能不会发出 blur。 */
  onHidden(handler: () => void): Promise<void>
  onExitRequested(flush: () => Promise<boolean>): Promise<void>
}

export interface Platform {
  readonly kind: 'tauri' | 'browser'
  readonly vault: VaultBackend
  readonly clock: ClockNative
  /** Aegis 备份容器的加解密端口（桌面 = Rust lotp-aegis；浏览器 = 显式不可用）。 */
  readonly aegis: AegisVaultPort
  /** 托盘 / 自启 / 全局热键（桌面 = Rust 壳层命令；浏览器 = 无壳，全部空转）。 */
  readonly shell: ShellPort
  /** 库文件在哪；只有桌面壳答得出。 */
  vaultPath(): Promise<string | null>
  /** 「主口令只用于派生密钥（…）」这句文案的括号内容。必须由后端给，前端不许猜参数。 */
  kdfLabel(): Promise<string>
  /** 完整 .lotp 密文快照（桌面真库）；浏览器没有落盘文件，返回 null。 */
  vaultSnapshot(master?: string): Promise<Uint8Array | null>
  /** 验证一份快照并用它自己的主口令解出校验过的 payload；不碰当前库。 */
  restoreSnapshot(bytes: Uint8Array, master: string): Promise<VaultPayload>
  /** 本机「上次备份」提示。只是提醒，不随库迁移，不参与加密与校验。 */
  backupStamp(): string | null
  markBackup(): void
}

/** 备份提醒只住本机；清掉浏览器数据会丢，所以它永远只用于提示，不冒充权威状态。 */
const BACKUP_LS_KEY = 'localotp.backup.v1'

interface RustStatus {
  exists: boolean
  protection?: 'device' | 'password'
  device_available?: boolean
  escape_available?: boolean
  orphan_device_key?: boolean
  local_backup_state?: VaultStatus['localBackupState']
  local_backup_saved_at?: number | null
  recovery_protection?: VaultStatus['recoveryProtection'] | null
  state: VaultStatus['state']
  format_version: number | null
}

interface RustProbe {
  unix_ms: number
  wall_ms: number
  offset_ms: number
  rtt_ms: number
  confidence_ms: number
  server: string
}

/** Rust 的 IpcError：`{kind, message}`。错口令的惩罚在后端以「慢」交付，不是一种错误种类。 */
interface IpcErrorShape {
  kind?: string
  message?: string
}

/** 把 Rust 的 kind 翻成前端 `UnlockError['kind']`，并把信息挂在 Error 上。 */
function toJsError(err: unknown): Error {
  const shape = (err ?? {}) as IpcErrorShape
  const message = typeof shape.message === 'string' ? shape.message : String(err)
  const map: Record<string, 'bad-key' | 'corrupt' | 'missing' | 'version' | 'failed'> = {
    'bad-key': 'bad-key',
    // Aegis 备份口令（lotp-aegis）：与主口令同一语义族，但 UI 层展示走 err.message 原文
    'bad-passphrase': 'bad-key',
    corrupt: 'corrupt',
    missing: 'missing',
    version: 'version',
    // lotp-aegis 的「版本比本程序新」
    unsupported: 'version',
    invalid: 'failed',
    io: 'failed',
    clock: 'failed',
  }
  return Object.assign(new Error(message), {
    unlockKind: map[shape.kind ?? ''] ?? 'failed',
    ipcKind: shape.kind ?? 'failed',
  })
}

async function ipc<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    throw toJsError(err)
  }
}

/** 后端读回来的 JSON → 校验过的 payload；不合法就当损坏（绝不将就用半个库）。 */
function toPayload(raw: string, reportNotices = true): VaultPayload {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw Object.assign(new Error(`库内容不是合法 JSON：${err instanceof Error ? err.message : String(err)}`), {
      unlockKind: 'corrupt' as const,
    })
  }
  const checked = validatePayload(parsed)
  if (!checked.ok) {
    throw Object.assign(new Error(checked.errors.join('；')), { unlockKind: 'corrupt' as const })
  }
  // 便利字段坏了会被就地丢弃（src/core/schema.ts 的两级口径）—— 这里把那句 notice 接住，
  // 由 src/app.ts 在「刚从盘上拿到负载」的地方 toast 给用户。只有这条**读路径**采集：
  // initialPayload 与 write 收到的候选都是应用自己构造的。若将来给文本字段加任何限制，
  // 必须同时把 src/app.ts 里 `model.payload = withStamp` 改成采用 checked.payload，
  // 否则就会出现「界面里还在、盘上已被丢」的新不一致。
  if (reportNotices) pushLoadNotices(checked.notices ?? [])
  return checked.payload
}

let failNextInitForTest = false
const vaultTestCalls = { init: 0, unlock: 0 }

/** 仅 dev 真窗口脚本使用：让下一次 vault.init 在 IPC 前失败，验证草稿与错误路径。 */
export function __failNextVaultInitForTest(): void {
  if (import.meta.env.DEV) failNextInitForTest = true
}

/** 仅 dev 脚本读取后端方法调用计数，避免靠同进程 UI 状态猜 init 后是否又 unlock。 */
export function __vaultCallsForTest(): { init: number; unlock: number } {
  return import.meta.env.DEV ? { ...vaultTestCalls } : { init: 0, unlock: 0 }
}

/** 仅 dev 脚本在最终成功尝试前清零计数。 */
export function __resetVaultCallsForTest(): void {
  if (import.meta.env.DEV) {
    vaultTestCalls.init = 0
    vaultTestCalls.unlock = 0
  }
}

function initialPayload(payload: VaultPayload): string {
  const checked = validatePayload(payload)
  if (!checked.ok) throw new Error(`建库负载不合法：${checked.errors.join('；')}`)
  if (import.meta.env.DEV) {
    vaultTestCalls.init++
    if (failNextInitForTest) {
      failNextInitForTest = false
      throw new Error('synthetic init failure')
    }
  }
  return JSON.stringify(checked.payload)
}

function tauriVault(): VaultBackend {
  const load = async (raw: string): Promise<VaultPayload> => {
    const payload = toPayload(raw)
    // 仅在主库通过条目校验后补齐副本；副本不可写不影响主库的打开。
    await invoke('vault_reconcile_local_backup').catch(() => undefined)
    return payload
  }
  return {
    async status(): Promise<VaultStatus> {
      const s = await ipc(() => invoke<RustStatus>('vault_status'))
      return { exists: s.exists, state: s.state, formatVersion: s.format_version,
        protection: s.protection ?? 'password', deviceAvailable: s.device_available === true,
        escapeAvailable: s.escape_available === true, orphanDeviceKey: s.orphan_device_key === true,
        localBackupState: s.local_backup_state, localBackupSavedAt: s.local_backup_saved_at ?? undefined,
        recoveryProtection: s.recovery_protection ?? undefined }
    },
    async init(master: string, payload?: VaultPayload): Promise<void> {
      const body = initialPayload(payload ?? createEmptyPayload())
      await ipc(() => invoke('vault_init', { master, payload: body }))
    },
    async initDevice(payload) {
      const body = initialPayload(payload)
      await ipc(() => invoke('vault_init_device', { payload: body }))
    },
    async unlockDevice() {
      if (import.meta.env.DEV) vaultTestCalls.unlock++
      return load(await ipc(() => invoke<string>('vault_unlock_device')))
    },
    async enableAppLock(master) {
      await ipc(() => invoke('vault_enable_app_lock', { master }))
    },
    async disableAppLock(master) {
      await ipc(() => invoke('vault_disable_app_lock', { master }))
    },
    async unlock(master: string): Promise<VaultPayload> {
      if (import.meta.env.DEV) vaultTestCalls.unlock++
      const raw = await ipc(() => invoke<string>('vault_unlock', { master }))
      return load(raw)
    },
    async lock(): Promise<void> {
      await ipc(() => invoke('vault_lock'))
    },
    async read(): Promise<VaultPayload> {
      const raw = await ipc(() => invoke<string>('vault_read'))
      return load(raw)
    },
    async write(payload: VaultPayload): Promise<void> {
      const checked = validatePayload(payload)
      if (!checked.ok) throw new Error(`写回被拒：${checked.errors.join('；')}`)
      await ipc(() => invoke('vault_write', { payload: JSON.stringify(checked.payload) }))
    },
    async previewLocalRecovery(master) {
      const copy = await ipc(() => invoke<{ payload: string; revision: string; primary_payload: string | null }>(
        'vault_preview_local_recovery', { master },
      ))
      const payload = toPayload(copy.payload, false)
      let primary: VaultPayload | null = null
      if (copy.primary_payload !== null) {
        try { primary = toPayload(copy.primary_payload, false) } catch { /* 主库负载损坏，仍可恢复。 */ }
      }
      if (primary !== null) throw new Error('主库仍可打开，请返回重新打开保管库。')
      return { payload, revision: copy.revision }
    },
    async restoreLocalRecovery(revision, master) {
      return toPayload(await ipc(() => invoke<string>('vault_restore_local_recovery', { revision, master })))
    },
    async changeMaster(oldMaster: string, newMaster: string): Promise<void> {
      await ipc(() => invoke('vault_change_master', { old: oldMaster, new: newMaster }))
    },
  }
}

const CLOCK_LS_KEY = 'localotp.clock.v1'

function browserVault(): VaultBackend {
  const backend = createMemoryBackend()
  return {
    ...backend,
    async status() {
      return { ...await backend.status(), protection: 'password', deviceAvailable: false }
    },
  }
}

function browserClock(sidecar: SidecarBackend): ClockNative {
  return {
    available: false,
    label: '浏览器模式：无校时通道（只能手动微调）',
    async probe(): Promise<ProbeResult> {
      throw new Error('浏览器模式没有校时通道：跨源页面读不到时间，UDP 也拿不到。请用桌面版，或手动微调。')
    },
    async load(): Promise<ClockState> {
      const fromLs = localStorage.getItem(CLOCK_LS_KEY)
      if (fromLs) {
        const parsed = parseClock(fromLs)
        if (parsed) return parsed
      }
      const { raw } = await sidecar.loadClock()
      return raw ? (parseClock(raw) ?? EMPTY_CLOCK) : EMPTY_CLOCK
    },
    async save(state: ClockState): Promise<void> {
      const raw = serializeClock(state)
      localStorage.setItem(CLOCK_LS_KEY, raw)
      await sidecar.saveClock(raw)
    },
  }
}

/**
 * Aegis 备份容器的加解密（Rust lotp-aegis 的两个 IPC 命令）。文件级操作，不依赖库解锁、
 * 不读库文件；密钥只在 Rust 内派生与使用，过界的只有容器文本与口令（口令以 String 过 IPC
 * 是与 vault_unlock 同款的 Tauri 已知边界，platform.ts 头注释）。
 */
function tauriAegis(): AegisVaultPort {
  return {
    available: true,
    async decryptVault(fileText: string, passphrase: string): Promise<string> {
      return ipc(() => invoke<string>('aegis_decrypt', { fileText, passphrase }))
    },
    async encryptVault(dbText: string, passphrase: string): Promise<string> {
      return ipc(() => invoke<string>('aegis_encrypt', { dbText, passphrase }))
    },
  }
}

function browserAegis(): AegisVaultPort {
  return {
    available: false,
    async decryptVault(): Promise<string> {
      throw new Error(
        '浏览器模式没有 Aegis 加解密通道（scrypt + 双层 AES-256-GCM 在桌面壳的 Rust 侧）。请用桌面版做加密备份。',
      )
    },
    async encryptVault(): Promise<string> {
      throw new Error(
        '浏览器模式没有 Aegis 加解密通道（scrypt + 双层 AES-256-GCM 在桌面壳的 Rust 侧）。请用桌面版做加密备份。',
      )
    },
  }
}

/**
 * 壳层通道（Rust shell_* 命令 + 托盘锁定事件）。只收决策结果，不收条目语义 —— 与 vault_*
 * 同一条不变量：热键串的合法性由注册时的壳层当场判定，失败原样抛回给 UI 展示。
 */
function tauriShell(): ShellPort {
  return {
    async apply(prefs: ShellPrefsView): Promise<void> {
      await ipc(() =>
        invoke('shell_apply_settings', {
          trayEnabled: prefs.trayEnabled,
          closeToTray: prefs.closeToTray,
          hotkeyEnabled: prefs.hotkeyEnabled,
          hotkeyAccelerator: prefs.hotkeyAccelerator,
        }),
      )
    },
    async setAutostart(enabled: boolean): Promise<void> {
      await ipc(() => invoke('shell_set_autostart', { enabled }))
    },
    async onLock(handler: () => void): Promise<void> {
      // 页面生命周期内常驻；doLock 对锁定态/未设防会话本就安全无操作
      await listen('localotp://lock', () => handler())
    },
    async onHidden(handler) {
      await listen('localotp://hidden', handler)
    },
    async onExitRequested(flush) {
      const unlisten = await listen('localotp://before-exit', async () => {
        let ready = false
        try { ready = await flush() } finally {
          await ipc(() => invoke(ready ? 'shell_finish_exit' : 'shell_cancel_exit'))
        }
      })
      try { await ipc(() => invoke('shell_set_exit_guard', { ready: true })) }
      catch (err) { unlisten(); throw err }
    },
  }
}

function browserShell(): ShellPort {
  return {
    async apply(): Promise<void> {
      /* 浏览器模式没有桌面壳：没有托盘、没有全局热键，设置面板也不渲染这个区 */
    },
    async setAutostart(): Promise<void> {
      /* 浏览器模式没有桌面壳：没有注册表可写 */
    },
    async onLock(): Promise<void> {
      /* 浏览器模式没有托盘，锁定请求不会来 */
    },
    async onExitRequested() {},
    async onHidden() {},
  }
}

function tauriClock(): ClockNative {
  return {
    available: true,
    label: 'SNTP（UDP/123，由桌面壳发起，唯一出网代码）',
    async probe(servers, timeoutMs): Promise<ProbeResult> {
      const p = await ipc(() =>
        invoke<RustProbe>('clock_probe', { servers: [...servers], timeoutMs }),
      )
      return {
        trueMs: p.unix_ms,
        wallMs: p.wall_ms,
        confidenceMs: p.confidence_ms,
        rttMs: p.rtt_ms,
        server: p.server,
      }
    },
    async load(): Promise<ClockState> {
      const raw = await ipc(() => invoke<string | null>('clock_load'))
      return raw ? (parseClock(raw) ?? EMPTY_CLOCK) : EMPTY_CLOCK
    },
    async save(state: ClockState): Promise<void> {
      await ipc(() => invoke('clock_save', { raw: serializeClock(state) }))
    },
  }
}

/** 顶层调用一次；返回值贯穿整个 UI 生命周期。 */
export function detectPlatform(): Platform {
  const inTauri = typeof window !== 'undefined' && ('__TAURI_INTERNALS__' in window || '__TAURI__' in window)
  if (inTauri) {
    return {
      kind: 'tauri',
      vault: tauriVault(),
      clock: tauriClock(),
      aegis: tauriAegis(),
      shell: tauriShell(),
      async vaultPath() {
        return ipc(() => invoke<string>('vault_path'))
      },
      async kdfLabel() {
        return ipc(() => invoke<string>('vault_kdf'))
      },
      async vaultSnapshot(master) {
        const arr = await ipc(() => invoke<number[]>('vault_snapshot', { master }))
        return Uint8Array.from(arr)
      },
      async restoreSnapshot(bytes: Uint8Array, master: string) {
        // Uint8Array 直接过 IPC 会被序列化成对象而不是数组，必须显式展开成 number[]。
        const raw = await ipc(() =>
          invoke<string>('vault_restore_snapshot', { bytes: Array.from(bytes), master }),
        )
        return toPayload(raw)
      },
      backupStamp() {
        try { return localStorage.getItem(BACKUP_LS_KEY) } catch { return null }
      },
      markBackup() {
        try { localStorage.setItem(BACKUP_LS_KEY, new Date().toISOString()) } catch {
          // 备份已写入。浏览器的本机提醒无法保存时，继续使用真实的落盘结果。
        }
      },
    }
  }
  return {
    kind: 'browser',
    vault: browserVault(),
    clock: browserClock(createMemorySidecar()),
    aegis: browserAegis(),
    shell: browserShell(),
    async vaultPath() {
      return null
    },
    async kdfLabel() {
      return '浏览器模式只存内存，不落盘也不派生密钥'
    },
    async vaultSnapshot() {
      return null
    },
    async restoreSnapshot(): Promise<VaultPayload> {
      throw new Error('浏览器模式没有加密库文件；请在桌面版用「从快照恢复」。')
    },
    backupStamp() {
      return null
    },
    markBackup() {
      /* 浏览器模式没有落盘备份，不记假时间戳 */
    },
  }
}
