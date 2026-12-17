// 保管库后端接口 + 内存/浏览器实现；密钥与主口令只在闭包内，不落日志。
import { createEmptyPayload, validatePayload, type VaultPayload } from './schema.js'

export type UnlockError =
  | { kind: 'bad-key' }
  | { kind: 'corrupt'; detail: string }
  | { kind: 'missing' }
  | { kind: 'version'; detail: string }
  | { kind: 'failed'; detail: string }

export interface VaultStatus {
  exists: boolean

  protection?: 'device' | 'password'
  deviceAvailable?: boolean

  escapeAvailable: boolean

  orphanDeviceKey: boolean
  localBackupState?: 'none' | 'current' | 'retry'
  localBackupSavedAt?: number

  recoveryProtection?: 'device' | 'password'

  state?: 'locked' | 'unlocked' | 'absent' | 'recovery'
  formatVersion: number | null
}

export interface VaultBackend {
  status(): Promise<VaultStatus>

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

  changeMaster(oldMaster: string, newMaster: string): Promise<void>
}

export interface ClockFileState {
  raw: string | null
}

export interface SidecarBackend {

  loadClock(): Promise<ClockFileState>
  saveClock(raw: string): Promise<void>
}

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
