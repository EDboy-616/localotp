import { describe, expect, it } from 'vitest'

import {
  draftWriteOutcome,
  persistBlockReason,
  persistBlockResult,
  type PersistBlockInput,
  type PersistBlockReason,
  type PersistResult,
} from '../src/persist-busy.js'

/** 五项全干净 = 没有任何东西挡着这次交写。 */
const clear: PersistBlockInput = {
  hasPayload: true,
  viewApp: true,
  changingProtection: false,
  restoring: false,
  writesInFlight: false,
}
const withOver = (over: Partial<PersistBlockInput>): PersistBlockInput => ({ ...clear, ...over })

describe('persistBlockReason —— 挡住的原因（顺序照 src/app.ts 旧 persist 的两条早退）', () => {
  it('没有负载 / 不在列表视图 / 在改密 / 在恢复 / 已有一条写在跑，各自点名', () => {
    expect(persistBlockReason(withOver({ hasPayload: false }))).toBe('no-session')
    expect(persistBlockReason(withOver({ viewApp: false }))).toBe('no-session')
    expect(persistBlockReason(withOver({ changingProtection: true }))).toBe('changing-protection')
    expect(persistBlockReason(withOver({ restoring: true }))).toBe('restoring')
    expect(persistBlockReason(withOver({ writesInFlight: true }))).toBe('in-flight')
    expect(persistBlockReason(clear)).toBeNull()
  })

  // 顺序是承重的，不是风格：旧实现把「没有负载」放在第一条**静默**早退里，
  // 只有「已有一次保存在途」才提示「正在保存，请稍后重试」。颠倒优先级会让锁定屏
  // （doLock 已清空 model.payload、而那条写盘 IPC 还在跑）凭空多冒一条提示。
  it('没有负载优先于在途写（锁定屏期间不许提示「正在保存」）', () => {
    expect(persistBlockReason(withOver({ hasPayload: false, writesInFlight: true }))).toBe('no-session')
    expect(persistBlockReason(withOver({ viewApp: false, writesInFlight: true }))).toBe('no-session')
  })

  it('改密 / 恢复优先于在途写（与旧实现第一条早退的覆盖面一致）', () => {
    expect(persistBlockReason(withOver({ changingProtection: true, writesInFlight: true }))).toBe('changing-protection')
    expect(persistBlockReason(withOver({ restoring: true, writesInFlight: true }))).toBe('restoring')
    expect(persistBlockReason(withOver({ changingProtection: true, restoring: true }))).toBe('changing-protection')
  })
})

describe('persistBlockResult —— 原因 → 忙还是失败（草稿侧据此决定自动重试还是交给用户）', () => {
  const busy: PersistBlockReason[] = ['in-flight', 'changing-protection', 'restoring']

  it.each(busy)('%s 是「忙」：会自己过去，草稿要短延迟自动重试', (reason) => {
    expect(persistBlockResult(reason)).toBe('busy')
  })

  it('no-session 是「失败」：重试也没用，只能留给用户重试或丢弃', () => {
    expect(persistBlockResult('no-session')).toBe('failed')
  })
})

describe('draftWriteOutcome —— persistDetailed 的四态收进草稿侧的三态', () => {
  it.each([
    ['saved', 'saved'],
    ['busy', 'busy'],
    ['failed', 'failed'],
  ] as const)('%s 原样交回', (input, want) => {
    expect(draftWriteOutcome(input)).toBe(want)
  })

  // 'needs-backup' 是第四态（强制备份闸门专用，本段还没有产出方）。它必须当「失败」而不是「忙」：
  // 当忙 ⇒ 每 300ms 撞一次闸门 ⇒ 用户看到一条永不结束的假忙，而强制备份本来就不靠重试解决。
  it('needs-backup 显式塌成 failed，绝不进 busy 的重试通道', () => {
    const r: PersistResult = 'needs-backup'
    expect(draftWriteOutcome(r)).toBe('failed')
    expect(draftWriteOutcome(r)).not.toBe('busy')
  })
})
