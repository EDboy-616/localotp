import { beforeEach, describe, expect, it } from 'vitest'

import { createEmptyPayload, makeEntry, validatePayload } from '../src/core/schema.js'
import { pushLoadNotices, takeLoadNotices } from '../src/load-notices.js'

const LONG = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' // RFC 6238 附录 B 公开常量

/** 盒子是模块级状态：每条用例自己清空，免得顺序决定成败。 */
beforeEach(() => { takeLoadNotices() })

/** 复刻 src/platform.ts 的 toPayload 采集动作（那边要真 IPC，node 环境碰不到，所以在这里钉语义）。 */
const collectFrom = (payload: unknown): void => {
  const checked = validatePayload(payload)
  if (!checked.ok) throw new Error('这条用例只该喂得进 ok 支')
  pushLoadNotices(checked.notices ?? [])
}

describe('load-notices —— schema 与 UI 之间唯一的降级通知接缝', () => {
  it('push 空数组什么都不留（干净读不占位、也不会产出一条空提示）', () => {
    pushLoadNotices([])
    expect(takeLoadNotices()).toEqual([])
  })

  it('append 语义：多次 push 按顺序攒着，take 一次全给并清空', () => {
    pushLoadNotices(['甲'])
    pushLoadNotices(['乙', '丙'])
    expect(takeLoadNotices()).toEqual(['甲', '乙', '丙'])
    expect(takeLoadNotices()).toEqual([]) // 取走即清：同一条不重复送达
  })

  it('取走即清之后又能收新的（不是一次性盒子）', () => {
    pushLoadNotices(['第一条'])
    expect(takeLoadNotices()).toEqual(['第一条'])
    pushLoadNotices(['第二条'])
    expect(takeLoadNotices()).toEqual(['第二条'])
  })

  it('真链路闭合：坏草稿经 validatePayload 丢弃后，notice 真的能被取走', () => {
    collectFrom({ ...createEmptyPayload(), accountDraft: { issuer: 1 } })
    const n = takeLoadNotices()
    expect(n).toHaveLength(1)
    expect(n[0]).toContain('已丢弃')
  })

  it('送达端也不回显凭据（铁律②）：盒子搬的是 schema 给的固定串，不掺值也不掺长度', () => {
    collectFrom({
      ...createEmptyPayload(),
      entries: [makeEntry({ secretBase32: LONG })],
      accountDraft: { issuer: 'GitHub', accountName: 'EDboy-616', secret: LONG, recoveryCodes: ['AbC-0001'] },
    })
    const text = takeLoadNotices().join('；')
    expect(text).toContain('已丢弃')
    expect(text).not.toContain(LONG)
    expect(text).not.toContain('GEZDGNBV')
    expect(text).not.toContain('AbC-0001')
    expect(text).not.toMatch(/[0-9]/)
  })

  it('专防覆盖式实现：脏读之后紧跟一次干净读，前一条仍然必须送达', () => {
    collectFrom({ ...createEmptyPayload(), accountDraft: 'x' })
    collectFrom(createEmptyPayload()) // 干净负载：notices 缺席
    collectFrom({ ...createEmptyPayload(), accountDraft: { issuer: 'ok', accountName: '', secret: '', recoveryCodes: '' } }) // 好草稿：也不记
    const n = takeLoadNotices()
    expect(n).toHaveLength(1)
    expect(n[0]).toContain('已丢弃')
  })

  it('干净库全程不留痕（既不静默丢也不谎报）', () => {
    collectFrom(createEmptyPayload())
    expect(takeLoadNotices()).toEqual([])
  })
})
