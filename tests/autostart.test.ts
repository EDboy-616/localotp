/**
 * 开机自启「期望值 vs 已应用值」判定测试（src/autostart.ts）。
 *
 * 钉死的是这条说谎链（本轮实锤项）：`persist()` 先把新期望写进库，紧随其后的
 * `shell.setAutostart` IPC 失败；用户重开设置、什么也没改再点保存 —— 旧实现拿
 * 「新值 vs 库里旧值」当基准，此时两者已经相等，于是静默跳过注册表并回一句「已保存。」，
 * 启动项从头到尾没落过笔。拆成两份记账之后：只要还挂着一次失败的尝试，下一次保存必须
 * 重试补写；没有待补尝试时仍旧不去碰用户机器的启动项（原口径保持不变 —— 否则
 * `tools/smoke.ps1` 每次存设置都会去删真实 HKCU 值）。
 *
 * 铁律②口径：本文件不含任何凭据。
 */
import { describe, expect, it } from 'vitest'

import { autostartPendingAfter, decideAutostartPush, type AutostartDecision } from '../src/autostart.js'

const d = (over: Partial<AutostartDecision> = {}): AutostartDecision => ({
  stored: false,
  desired: false,
  pending: null,
  ...over,
})

describe('decideAutostartPush —— 什么时候必须真的动注册表', () => {
  it('用户在面板里改了开关：两个方向都写', () => {
    expect(decideAutostartPush(d({ stored: false, desired: true }))).toBe('write')
    expect(decideAutostartPush(d({ stored: true, desired: false }))).toBe('write')
  })

  it('没改开关、也没有待补尝试：不碰注册表（无关保存不该去动用户机器的启动项）', () => {
    expect(decideAutostartPush(d({ stored: false, desired: false, pending: null }))).toBe('skip')
    expect(decideAutostartPush(d({ stored: true, desired: true, pending: null }))).toBe('skip')
  })

  it('核心回归：上一次朝同一目标写 OS 失败过 → 再保存必须重试补写，不许静默跳过', () => {
    // 库里已经是 true（persist 先落笔），面板重开后 next 仍是 true，唯一的线索是 pending
    expect(decideAutostartPush(d({ stored: true, desired: true, pending: true }))).toBe('write')
    expect(decideAutostartPush(d({ stored: false, desired: false, pending: false }))).toBe('write')
  })

  it('待补的是另一个值：本次不动（改开关那条判据已经覆盖，不会把旧目标硬塞给 OS）', () => {
    expect(decideAutostartPush(d({ stored: true, desired: true, pending: false }))).toBe('skip')
    expect(decideAutostartPush(d({ stored: false, desired: false, pending: true }))).toBe('skip')
  })
})

describe('autostartPendingAfter —— 尝试之后的记账', () => {
  it('成功清空待补：之后重复保存不再无谓落笔', () => {
    const decision = d({ stored: false, desired: true })
    const after = autostartPendingAfter(decision, true)
    expect(after).toBeNull()
    expect(decideAutostartPush(d({ stored: true, desired: true, pending: after }))).toBe('skip')
  })

  it('失败留下目标值：下一次保存看得见「这个值还没落到 OS 上」', () => {
    expect(autostartPendingAfter(d({ stored: false, desired: true }), false)).toBe(true)
    expect(autostartPendingAfter(d({ stored: true, desired: false }), false)).toBe(false)
  })
})

describe('整条保存序列（与 app.ts 设置保存里的三步一一对应）', () => {
  /** 跑一次「保存设置」的判定与尝试；wrote = 这一轮是否真的调用过 setAutostart。 */
  const saveOnce = (pending: boolean | null, stored: boolean, desired: boolean, osOk: boolean) => {
    const decision = d({ stored, desired, pending })
    if (decideAutostartPush(decision) === 'skip') return { wrote: false, pending }
    return { wrote: true, pending: autostartPendingAfter(decision, osOk) }
  }

  it('首次开启失败 → 重开面板再保存（什么都没改）→ 第二次真的重试；成功后不再重复写', () => {
    const first = saveOnce(null, false, true, false)
    expect(first).toEqual({ wrote: true, pending: true })

    const second = saveOnce(first.pending, true, true, true)
    expect(second).toEqual({ wrote: true, pending: null })

    const third = saveOnce(second.pending, true, true, true)
    expect(third).toEqual({ wrote: false, pending: null })
  })

  it('连续失败时待补记账一直在（不会第二轮之后被吞掉）', () => {
    // 序列从「用户勾上开关、第一次 IPC 就失败」开始：库里已是 true，pending 挂着 true
    let pending: boolean | null = autostartPendingAfter(d({ stored: false, desired: true }), false)
    expect(pending).toBe(true)
    for (let i = 0; i < 3; i++) {
      const step = saveOnce(pending, true, true, false)
      expect(step.wrote, `第 ${i + 1} 轮必须重试`).toBe(true)
      pending = step.pending
      expect(pending).toBe(true)
    }
  })

  it('自启全程没被用户碰过：任何一轮都不写注册表（保护真机 HKCU）', () => {
    let pending: boolean | null = null
    for (let i = 0; i < 4; i++) {
      const step = saveOnce(pending, false, false, true)
      expect(step.wrote).toBe(false)
      pending = step.pending
    }
    expect(pending).toBeNull()
  })
})
