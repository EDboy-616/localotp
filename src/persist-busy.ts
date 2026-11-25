import type { DraftWriteResult } from './draft-writer.js'

/**
 * 「把一份负载交给保管层」的分类结果。纯函数，给 vitest 留缝（同 `src/autostart.ts`、
 * `src/system-modal.ts`、`src/restore.ts` 的做法）—— 这段判断住在 `src/app.ts` 的 `persist` 里时
 * 单测碰不到，而它恰好是「把忙说成失败」这个 bug 的源头。
 *
 * 第四态 `'needs-backup'` 属于强制备份闸门（启用免口令的本机库之前必须先拿到一份带口令的 .lotp 快照）：
 * `src/app.ts` 的 `persistDetailed` 在「无库 + 桌面壳 + 免口令 + 这次要建库」时返回它，
 * 且**不许动 model、不许写盘、也不许自己弹框**（`openSheet` 会 `clear(host)`，吃掉调用方半张面板），
 * 只把这个结果交回调用方去开闸门（`requestDeviceVaultInit`）。
 * 草稿写入那条路永远拿不到它 —— 自动存草稿要求库里已有 `vaultExists`；所以草稿侧把它当不可达分支
 * 收进 `'failed'`，见 `draftWriteOutcome`。
 */
export type PersistResult = DraftWriteResult | 'needs-backup'

/** 这次交不出去的原因。`null` 没出现在这里：判定返回 `PersistBlockReason | null`。 */
export type PersistBlockReason = 'no-session' | 'changing-protection' | 'restoring' | 'in-flight'

export interface PersistBlockInput {
  hasPayload: boolean
  viewApp: boolean
  changingProtection: boolean
  restoring: boolean
  writesInFlight: boolean
}

/**
 * 挡住的原因 —— **判定顺序照 `src/app.ts` 原来那两条早退逐字搬过来**（顺序是承重的，不是风格）：
 * 旧实现先查「没有负载 / 在改密 / 在恢复」并**静默**返回，再单独查「已有一次保存在途」并在非静默时
 * 提示「正在保存，请稍后重试。」。把优先级颠倒成「忙」在前，锁定屏（doLock 已把 model.payload 置 null、
 * 而那条写盘 IPC 还在跑）就会凭空多冒一条提示。
 */
export function persistBlockReason(i: PersistBlockInput): PersistBlockReason | null {
  if (!i.hasPayload || !i.viewApp) return 'no-session'
  if (i.changingProtection) return 'changing-protection'
  if (i.restoring) return 'restoring'
  if (i.writesInFlight) return 'in-flight'
  return null
}

/**
 * 原因 → 该报「忙」还是该报「失败」。
 * 改密 / 恢复 / 另一条写在跑都是**会自己过去**的状态（草稿侧要短延迟自动重试，别只留手动按钮）；
 * 没有会话负载、不在列表视图是终态，重试也没用，只能留给用户自己重试或丢弃。
 */
export function persistBlockResult(reason: PersistBlockReason): 'busy' | 'failed' {
  return reason === 'no-session' ? 'failed' : 'busy'
}

/**
 * persistDetailed 的结果 → 草稿写入回调的三态。`'needs-backup'` 显式塌成 `'failed'`，
 * **不许当 `'busy'`**：那样 writer 会每 300ms 撞一次闸门，用户看到的是一条永不结束的假忙，
 * 而强制备份这件事本来就不靠重试解决。
 */
export function draftWriteOutcome(r: PersistResult): DraftWriteResult {
  return r === 'needs-backup' ? 'failed' : r
}
