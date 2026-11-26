/**
 * vault 门面：把「存储 + 加密」这件事收敛成一个与平台无关的接口。
 *
 * 加密（scrypt → AES-256-GCM 信封）**只在 Rust 侧做**（P3 落地），密钥永不过 IPC 边界；
 * 前端只负责：解锁前问口令、解锁后拿明文负载、改动时把明文负载交回去。
 *
 * 这样同一套 core 既能跑在 Tauri 桌面壳里（VaultBackend = TauriBackend），
 * 也能在 `pnpm dev` 的纯浏览器里跑（VaultBackend = MemoryBackend，只在内存/RAM 中保存），
 * 还能在 vitest 里跑（同一套接口造假）。
 */

import { createEmptyPayload, validatePayload, type VaultPayload } from './schema.js'

export type UnlockError =
  | { kind: 'bad-key' }
  | { kind: 'corrupt'; detail: string }
  | { kind: 'missing' }
  | { kind: 'version'; detail: string }
  | { kind: 'failed'; detail: string }

export interface VaultStatus {
  exists: boolean
  /** 旧后端缺少此字段时按主口令库处理。 */
  protection?: 'device' | 'password'
  deviceAvailable?: boolean
  /** 设备库的本机口令副本通过结构检查。解开副本仍需要关闭应用锁时的主口令。 */
  escapeAvailable: boolean
  /** 无主库时检测到当前账户无法打开的设备密钥。此时还未隔离。 */
  orphanDeviceKey: boolean
  localBackupState?: 'none' | 'current' | 'retry'
  localBackupSavedAt?: number
  /** 副本的头部通过检查，恢复时仍须验证凭据和数据。 */
  recoveryProtection?: 'device' | 'password'
  /** 缺省时按 exists 推。 */
  state?: 'locked' | 'unlocked' | 'absent' | 'recovery'
  formatVersion: number | null
}

export interface VaultBackend {
  status(): Promise<VaultStatus>
  /** 用主口令新建空库；已存在则失败（绝不静默覆盖）。 */
  init(master: string, payload?: VaultPayload): Promise<void>
  initDevice(payload: VaultPayload): Promise<void>
  unlockDevice(): Promise<VaultPayload>
  enableAppLock(master: string): Promise<void>
  disableAppLock(master: string): Promise<void>
  unlock(master: string): Promise<VaultPayload>
  lock(): Promise<void>
  read(): Promise<VaultPayload>
  write(payload: VaultPayload): Promise<void>
  previewLocalRecovery(master?: string): Promise<{ payload: VaultPayload; revision: string }>
  restoreLocalRecovery(revision: string, master?: string): Promise<VaultPayload>
  /** 改主口令：需要旧口令，且必须在已解锁状态下调用。 */
  changeMaster(oldMaster: string, newMaster: string): Promise<void>
}

export interface ClockFileState {
  raw: string | null
}

export interface SidecarBackend {
  /** 明文偏移缓存（不含任何密钥），支撑断网冷启动。 */
  loadClock(): Promise<ClockFileState>
  saveClock(raw: string): Promise<void>
}

/** 浏览器 dev / 测试用的内存后端：不落盘，刷新即失。 */
export function createMemoryBackend(seed?: VaultPayload): VaultBackend & { dump(): VaultPayload | null } {
  let data: VaultPayload | null = seed ? validatePayload(seed).ok ? (seed as VaultPayload) : createEmptyPayload() : null
  let key: string | null = null
  let unlocked = false
  let protection: 'device' | 'password' = seed ? 'password' : 'device'

  const requireUnlocked = () => {
    if (!unlocked || data === null) {
      throw Object.assign(new Error('vault locked'), { unlockKind: 'missing' as const })
    }
  }

  const initialize = (candidate: VaultPayload, master: string | null) => {
    if (data !== null) throw Object.assign(new Error('vault already exists'), { unlockKind: 'failed' as const })
    if (master === '') throw Object.assign(new Error('empty master'), { unlockKind: 'failed' as const })
    const checked = validatePayload(candidate)
    if (!checked.ok) throw Object.assign(new Error(checked.errors.join('；')), { unlockKind: 'corrupt' as const })
    data = structuredClone(checked.payload)
    key = master
    protection = master === null ? 'device' : 'password'
    unlocked = true
  }

  return {
    async status() {
      // 与 Rust 后端的 Status 同形：exists 说明盘上有没有库，state 说明会话状态。
      return {
        exists: data !== null,
        protection,
        deviceAvailable: true,
        escapeAvailable: false,
        orphanDeviceKey: false,
        localBackupState: 'none' as const,
        state: (data === null ? 'absent' : unlocked ? 'unlocked' : 'locked') as VaultStatus['state'],
        formatVersion: data?.version ?? null,
      }
    },
    async init(master, payload) {
      initialize(payload ?? createEmptyPayload(), master)
    },
    async initDevice(payload) {
      initialize(payload, null)
    },
    async unlockDevice() {
      if (data === null || protection !== 'device') throw new Error('没有可自动打开的设备库')
      unlocked = true
      return structuredClone(data)
    },
    async enableAppLock(master) {
      requireUnlocked()
      if (protection !== 'device' || master.length < 8) throw new Error('无法启用应用锁')
      key = master
      protection = 'password'
    },
    async disableAppLock(master) {
      requireUnlocked()
      if (protection !== 'password' || master !== key) throw Object.assign(new Error('主口令不对'), { unlockKind: 'bad-key' })
      key = null
      protection = 'device'
    },
    async unlock(master) {
      if (data === null) throw Object.assign(new Error('no vault'), { unlockKind: 'missing' as const })
      if (protection !== 'password' || master !== key) throw Object.assign(new Error('bad key'), { unlockKind: 'bad-key' as const })
      unlocked = true
      return structuredClone(data)
    },
    async lock() {
      unlocked = false
    },
    async read() {
      requireUnlocked()
      return structuredClone(data as VaultPayload)
    },
    async write(payload) {
      requireUnlocked()
      const checked = validatePayload(payload)
      if (!checked.ok) throw Object.assign(new Error(checked.errors.join('；')), { unlockKind: 'corrupt' as const })
      data = checked.payload
    },
    async previewLocalRecovery() {
      throw new Error('当前环境没有本机备份。')
    },
    async restoreLocalRecovery() {
      throw new Error('当前环境没有本机备份。')
    },
    async changeMaster(oldMaster, newMaster) {
      requireUnlocked()
      if (oldMaster !== key) throw Object.assign(new Error('bad key'), { unlockKind: 'bad-key' as const })
      key = newMaster
    },
    dump() {
      return data === null ? null : structuredClone(data)
    },
  }
}

export function createMemorySidecar(): SidecarBackend & { peek(): string | null } {
  let raw: string | null = null
  return {
    async loadClock() {
      return { raw }
    },
    async saveClock(next: string) {
      raw = next
    },
    peek() {
      return raw
    },
  }
}

/** 从后端错误里取出可判别种类，UI 据此选文案。 */
export function unlockErrorKind(err: unknown): UnlockError['kind'] {
  const kind = (err as { unlockKind?: unknown })?.unlockKind
  switch (kind) {
    case 'bad-key':
    case 'corrupt':
    case 'missing':
    case 'version':
    case 'failed':
      return kind
    default:
      return 'failed'
  }
}
