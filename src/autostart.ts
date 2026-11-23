/**
 * 「开机自启」的期望值 / 已应用值分离判定（纯函数，给 vitest 留缝）。
 *
 * 原来的写法是 `if (next.autostartEnabled !== s.autostartEnabled)`：拿**库里的旧值**当
 * 「OS 现在是什么」。可 `s` 正是上一次保存刚写进库的期望值 —— 于是有这条说谎链：
 *
 *   1. 用户勾上开机自启 → `persist()` 先把新期望写进库；
 *   2. `shell.setAutostart(true)` 的 IPC 失败（注册表被安全策略拦、组策略只读……）→
 *      面板当场报错，库里却已经是 true 了；
 *   3. 用户重开设置、什么也没改再点保存 → `next === s === true` → 判「没变化」静默跳过，
 *      面板报「已保存。」，而注册表从头到尾没被碰过。
 *
 * 修法是把两件事拆开记：**库里写的期望值**（payload.settings，权威）与**本会话确认写到
 * OS 的值**（`pending`：上一次尝试的目标，成功即清空）。只要还挂着一次没成功的尝试，
 * 下一次保存就必须重试补写；没有待补的尝试时仍旧不无故碰注册表（与「注册表只在用户明确
 * 保存设置时落笔」的原口径一致，也避免每次无关保存都去 enable/disable 用户机器的启动项）。
 */

/** 本次保存要不要动注册表。 */
export type AutostartIntent = 'write' | 'skip'

export type AutostartDecision = {
  /** 面板打开时库里存的期望值 */
  stored: boolean
  /** 本次保存要落到的期望值 */
  desired: boolean
  /** 本会话上一次尝试的目标；null = 没有待补的尝试（含「已成功应用过」） */
  pending: boolean | null
}

export function decideAutostartPush(d: AutostartDecision): AutostartIntent {
  // 用户在面板里改了开关：照办
  if (d.desired !== d.stored) return 'write'
  // 没改开关，但上一次朝这个目标写 OS 失败过：重试补写，绝不静默跳过
  if (d.pending === d.desired) return 'write'
  return 'skip'
}

/**
 * 尝试之后的记账。成功 → 清空待补（期望与 OS 已一致，之后的保存不再碰注册表）；
 * 失败 → 记下这次的目标，让下一次保存知道「这个值还没落到 OS 上，得再试」。
 * 失败原因由调用方（app.ts）如实展示，这里不吞错、也不假装恢复。
 */
export function autostartPendingAfter(d: AutostartDecision, ok: boolean): boolean | null {
  return ok ? null : d.desired
}
