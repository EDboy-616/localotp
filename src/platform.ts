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
 * - 主口令以 `String` 过界属 Tauri 已知边界（无法在 JS 侧清零）；**明文条目与密钥不过界**，
 *   过界的是已加密的密文或不带密钥的 JSON —— 加密/解密只在 Rust 内完成。
 */

import { invoke } from '@tauri-apps/api/core'
import { type AegisVaultPort } from './core/aegis.js'
import { parseClock, serializeClock, EMPTY_CLOCK, type ClockState, type SnipProbe } from './core/clock.js'
import { createEmptyPayload, validatePayload, type VaultPayload } from './core/schema.js'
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

export interface Platform {
  readonly kind: 'tauri' | 'browser'
  readonly vault: VaultBackend
  readonly clock: ClockNative
  /** Aegis 备份容器的加解密端口（桌面 = Rust lotp-aegis；浏览器 = 显式不可用）。 */
  readonly aegis: AegisVaultPort
  /** 库文件在哪；只有桌面壳答得出。 */
  vaultPath(): Promise<string | null>
  /** 「主口令只用于派生密钥（…）」这句文案的括号内容。必须由后端给，前端不许猜参数。 */
  kdfLabel(): Promise<string>
}

interface RustStatus {
  exists: boolean
  state: 'absent' | 'locked' | 'unlocked'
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
function toPayload(raw: string): VaultPayload {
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
  return checked.payload
}

function tauriVault(): VaultBackend {
  return {
    async status(): Promise<VaultStatus> {
      const s = await ipc(() => invoke<RustStatus>('vault_status'))
      return { exists: s.exists, state: s.state, formatVersion: s.format_version }
    },
    async init(master: string, payload?: VaultPayload): Promise<void> {
      const body = payload ?? createEmptyPayload()
      const checked = validatePayload(body)
      if (!checked.ok) throw new Error(`建库负载不合法：${checked.errors.join('；')}`)
      await ipc(() => invoke('vault_init', { master, payload: JSON.stringify(checked.payload) }))
    },
    async unlock(master: string): Promise<VaultPayload> {
      const raw = await ipc(() => invoke<string>('vault_unlock', { master }))
      return toPayload(raw)
    },
    async lock(): Promise<void> {
      await ipc(() => invoke('vault_lock'))
    },
    async read(): Promise<VaultPayload> {
      const raw = await ipc(() => invoke<string>('vault_read'))
      return toPayload(raw)
    },
    async write(payload: VaultPayload): Promise<void> {
      const checked = validatePayload(payload)
      if (!checked.ok) throw new Error(`写回被拒：${checked.errors.join('；')}`)
      await ipc(() => invoke('vault_write', { payload: JSON.stringify(checked.payload) }))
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
    status: () => backend.status(),
    init: (m, p) => backend.init(m, p),
    unlock: (m) => backend.unlock(m),
    lock: () => backend.lock(),
    read: () => backend.read(),
    write: (p) => backend.write(p),
    changeMaster: (o, n) => backend.changeMaster(o, n),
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
      async vaultPath() {
        return ipc(() => invoke<string>('vault_path'))
      },
      async kdfLabel() {
        return ipc(() => invoke<string>('vault_kdf'))
      },
    }
  }
  return {
    kind: 'browser',
    vault: browserVault(),
    clock: browserClock(createMemorySidecar()),
    aegis: browserAegis(),
    async vaultPath() {
      return null
    },
    async kdfLabel() {
      return '浏览器模式只存内存，不落盘也不派生密钥'
    },
  }
}
