// 平台适配：Tauri IPC 与浏览器内存两实现；Rust 错误归一为带 unlockKind 的 JS Error。
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { type AegisVaultPort } from './core/aegis.js'
import { parseClock, serializeClock, EMPTY_CLOCK, type ClockState, type SnipProbe } from './core/clock.js'
import { createEmptyPayload, validatePayload, type VaultPayload } from './core/schema.js'
import { pushLoadNotices } from './load-notices.js'
import { createMemoryBackend, createMemorySidecar, type SidecarBackend, type VaultBackend, type VaultStatus, } from './core/vault.js'

export interface ProbeResult extends SnipProbe {
  rttMs: number
  server: string
}

export interface ClockNative {

  readonly available: boolean
  readonly label: string
  probe(servers: readonly string[], timeoutMs: number): Promise<ProbeResult>
  load(): Promise<ClockState>
  save(state: ClockState): Promise<void>
}

export interface ShellPrefsView {
  trayEnabled: boolean
  closeToTray: boolean
  hotkeyEnabled: boolean
  hotkeyAccelerator: string
}

export interface ShellPort {

  apply(prefs: ShellPrefsView): Promise<void>

  setAutostart(enabled: boolean): Promise<void>

  onLock(handler: () => void): Promise<void>

  onHidden(handler: () => void): Promise<void>
  onExitRequested(flush: () => Promise<boolean>): Promise<void>
}

export interface Platform {
  readonly kind: 'tauri' | 'browser'
  readonly vault: VaultBackend
  readonly clock: ClockNative

  readonly aegis: AegisVaultPort

  readonly shell: ShellPort

  vaultPath(): Promise<string | null>

  kdfLabel(): Promise<string>

  vaultSnapshot(master?: string): Promise<Uint8Array | null>

  restoreSnapshot(bytes: Uint8Array, master: string): Promise<VaultPayload>

  backupStamp(): string | null
  markBackup(): void
}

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

interface IpcErrorShape {
  kind?: string
  message?: string
}

function toJsError(err: unknown): Error {
  const shape = (err ?? {}) as IpcErrorShape
  const message = typeof shape.message === 'string' ? shape.message : String(err)
  const map: Record<string, 'bad-key' | 'corrupt' | 'missing' | 'version' | 'failed'> = {
    'bad-key': 'bad-key',

    'bad-passphrase': 'bad-key',
    corrupt: 'corrupt',
    missing: 'missing',
    version: 'version',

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

  if (reportNotices) pushLoadNotices(checked.notices ?? [])
  return checked.payload
}

let failNextInitForTest = false
const vaultTestCalls = { init: 0, unlock: 0 }

export function __failNextVaultInitForTest(): void {
  if (import.meta.env.DEV) failNextInitForTest = true
}

export function __vaultCallsForTest(): { init: number; unlock: number } {
  return import.meta.env.DEV ? { ...vaultTestCalls } : { init: 0, unlock: 0 }
}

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
        try { primary = toPayload(copy.primary_payload, false) } catch {   }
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

    },
    async setAutostart(): Promise<void> {

    },
    async onLock(): Promise<void> {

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

    },
  }
}
