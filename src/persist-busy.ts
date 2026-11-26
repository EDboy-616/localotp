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
