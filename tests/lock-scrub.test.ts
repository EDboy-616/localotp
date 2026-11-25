import { describe, expect, it } from 'vitest'

import { groupCode } from '../src/core/totp.js'
import { codeCellTextScrubbed, MASKED_CODE_TEXT, scrubCodeCells } from '../src/lock-scrub.js'

/**
 * 假节点就够：vitest 跑在 node 环境（vite.config.ts 的 `test.environment: 'node'`，无 jsdom），
 * 而擦码这件事的全部风险都在「写什么」与「什么时候不写」，不在 DOM 本身。
 */
type FakeCell = { textContent: string | null }
const writable = (text: string | null) => {
  const cell: FakeCell & { writes: number } = { textContent: text, writes: 0 }
  let value: string | null = text
  Object.defineProperty(cell, 'textContent', {
    get: () => value,
    set: (v: string | null) => {
      value = v
      cell.writes += 1
    },
    configurable: true,
  })
  return cell
}

describe('MASKED_CODE_TEXT —— 遮码态与上锁擦除同一串', () => {
  it('钉死字面量（改了就是换 UI 口径，必须连带改真窗口断言）', () => {
    expect(MASKED_CODE_TEXT).toBe('••• •••')
  })

  it('与 Base32 密钥分组占位不是同一族（那一串是五个四字组，不许并进本常量）', () => {
    expect(MASKED_CODE_TEXT).not.toBe('•••• •••• •••• •••• ••••')
  })
})

describe('codeCellTextScrubbed —— 「这一格还有码吗」', () => {
  it('遮码串干净；分组后的六位与八位码都不干净', () => {
    expect(codeCellTextScrubbed(MASKED_CODE_TEXT)).toBe(true)
    expect(codeCellTextScrubbed(groupCode('123456'))).toBe(false)
    expect(codeCellTextScrubbed(groupCode('12345678'))).toBe(false)
    expect(codeCellTextScrubbed('123456')).toBe(false)
  })

  it('节点不存在（null）与「还没出码」的占位都算干净，不误报成残留', () => {
    expect(codeCellTextScrubbed(null)).toBe(true)
    expect(codeCellTextScrubbed('')).toBe(true)
    expect(codeCellTextScrubbed('······')).toBe(true)
  })

  it('与真窗口判据同源：擦完之后按同一函数判必为真', () => {
    const cell: FakeCell = { textContent: groupCode('654321') }
    expect(codeCellTextScrubbed(cell.textContent)).toBe(false)
    scrubCodeCells([cell])
    expect(codeCellTextScrubbed(cell.textContent)).toBe(true)
  })
})

describe('scrubCodeCells —— 落锁屏前就地擦掉隐藏 DOM 里的最后一帧码', () => {
  it('六种残留形态一律变成遮码串（含未遮码的码、无效密钥文案、已擦过的格子）', () => {
    const cells: FakeCell[] = [
      { textContent: groupCode('123456') },
      { textContent: groupCode('12345678') },
      { textContent: MASKED_CODE_TEXT },
      { textContent: '无效密钥' },
      { textContent: null },
      { textContent: '——' },
    ]
    scrubCodeCells(cells)
    expect(cells.map((c) => c.textContent)).toEqual(cells.map(() => MASKED_CODE_TEXT))
  })

  it('已经是遮码串的格子不再写一次（与刷新路径「只在变了时写 DOM」同口径）', () => {
    const dirty = writable(groupCode('123456'))
    const clean = writable(MASKED_CODE_TEXT)
    scrubCodeCells([dirty, clean])
    expect(dirty.writes).toBe(1)
    expect(clean.writes).toBe(0)
  })

  it('空集合与长度不一致的 ArrayLike 都不炸（querySelectorAll 为空是正常路径）', () => {
    expect(() => scrubCodeCells([])).not.toThrow()
    // 手工构造 length 大于实际元素的 ArrayLike：越界项当不存在，不许抛
    const sparse = { 0: { textContent: '123 456' } as FakeCell, length: 2 }
    expect(() => scrubCodeCells(sparse)).not.toThrow()
    expect(sparse[0].textContent).toBe(MASKED_CODE_TEXT)
  })

  it('只碰交给它的节点，不动别的节点（列表格子擦除与详情无关）', () => {
    const target: FakeCell = { textContent: groupCode('999888') }
    const untouched: FakeCell = { textContent: groupCode('111222') }
    scrubCodeCells([target])
    expect(target.textContent).toBe(MASKED_CODE_TEXT)
    expect(untouched.textContent).toBe('111 222')
  })
})
