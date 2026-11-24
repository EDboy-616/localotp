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
  /** Rust 后端会给三态；内存后端也给。缺省时按 exists 推。 */
  state?: 'locked' | 'unlocked' | 'absent'
  formatVersion: number | null
}

export interface VaultBackend {
  status(): Promise<VaultStatus>
  /** 用主口令新建空库；已存在则失败（绝不静默覆盖）。 */
  init(master: string, payload?: VaultPayload): Promise<void>
  unlock(master: string): Promise<VaultPayload>
  lock(): Promise<void>
  read(): Promise<VaultPayload>
  write(payload: VaultPayload): Promise<void>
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

  const requireUnlocked = () => {
    if (!unlocked || data === null) {
      throw Object.assign(new Error('vault locked'), { unlockKind: 'missing' as const })
    }
  }

  return {
    async status() {
      // 与 Rust 后端的 Status 同形：exists 说明盘上有没有库，state 说明会话状态。
      return {
        exists: data !== null,
        state: (data === null ? 'absent' : unlocked ? 'unlocked' : 'locked') as VaultStatus['state'],
        formatVersion: data?.version ?? null,
      }
    },
    async init(master, payload) {
      if (data !== null) throw Object.assign(new Error('vault already exists'), { unlockKind: 'failed' as const })
      if (master.length === 0) throw Object.assign(new Error('empty master'), { unlockKind: 'failed' as const })
      const candidate = payload ?? createEmptyPayload()
      const checked = validatePayload(candidate)
      if (!checked.ok) throw Object.assign(new Error(checked.errors.join('；')), { unlockKind: 'corrupt' as const })
      // 与 Tauri init 一致：先校验、再序列化式克隆采用，外部修改候选对象不能别名进库。
      data = structuredClone(checked.payload)
      key = master
      unlocked = true
    },
    async unlock(master) {
      if (data === null) throw Object.assign(new Error('no vault'), { unlockKind: 'missing' as const })
      if (master !== key) throw Object.assign(new Error('bad key'), { unlockKind: 'bad-key' as const })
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
