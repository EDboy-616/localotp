/**
 * src/core/clipboard.ts 的清除分支测试（此前整个模块零直接测试）。
 *
 * 铁律②口径说明：剪贴板里的只是自造合成验证码「123456」，不含任何真实凭据；
 * navigator 一律用 vi.stubGlobal 注入测试桩，不碰真实平台 API。
 *
 * 覆盖：readText 被拒（WebView2 读授权失败）→ 仍无条件覆盖（审查修复钉死，注释承诺
 * 「读不了就无条件覆盖——安全性优先于体贴」必须兑现）；readText 返回别人的内容 → 不覆盖；
 * 无 readText（兜底路径）→ 无条件覆盖；clearAfterMs=0 → 不安排清除。
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { copyOneTimeCode } from '../src/core/clipboard.js'

const CODE = '123456'

/** 清除链是后台 promise：wait 注入为立即 resolve，再用一个宏任务把微任务链冲干净。 */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => {
  vi.unstubAllGlobals()
})

/** 注入带 writeText/readText 桩的 navigator；readText 可换成抛错或返回别人内容的桩。 */
function stubClipboard(readText: () => Promise<string> = vi.fn(async () => CODE)) {
  const write = vi.fn(async () => {})
  vi.stubGlobal('navigator', { clipboard: { writeText: write, readText } })
  return { write, read: readText }
}

describe('copyOneTimeCode —— 清除分支', () => {
  it('readText 在场但被拒（抛错）：按「读不了」处理，仍无条件覆盖', async () => {
    const read = vi.fn(async () => {
      throw new Error('denied')
    })
    const { write } = stubClipboard(read)
    const res = await copyOneTimeCode(CODE, { clearAfterMs: 15_000, wait: () => Promise.resolve() })
    expect(res.ok).toBe(true)
    await tick()
    expect(read).toHaveBeenCalledTimes(1)
    expect(write.mock.calls).toEqual([[CODE], ['']])
  })

  it('readText 返回别人的内容：不覆盖', async () => {
    const read = vi.fn(async () => 'user copied something else')
    const { write } = stubClipboard(read)
    await copyOneTimeCode(CODE, { clearAfterMs: 15_000, wait: () => Promise.resolve() })
    await tick()
    expect(read).toHaveBeenCalledTimes(1)
    expect(write.mock.calls).toEqual([[CODE]])
  })

  it('readText 返回的仍是我们的码：覆盖为空', async () => {
    const { write } = stubClipboard()
    await copyOneTimeCode(CODE, { clearAfterMs: 15_000, wait: () => Promise.resolve() })
    await tick()
    expect(write.mock.calls).toEqual([[CODE], ['']])
  })

  it('没有 readText（兜底路径）：无条件覆盖', async () => {
    const write = vi.fn(async () => {})
    vi.stubGlobal('navigator', { clipboard: { writeText: write } })
    await copyOneTimeCode(CODE, { clearAfterMs: 15_000, wait: () => Promise.resolve() })
    await tick()
    expect(write.mock.calls).toEqual([[CODE], ['']])
  })

  it('clearAfterMs=0：不安排清除', async () => {
    const { write, read } = stubClipboard()
    const res = await copyOneTimeCode(CODE, { clearAfterMs: 0, wait: () => Promise.resolve() })
    expect(res.cleared).toBe(false)
    await tick()
    expect(read).not.toHaveBeenCalled()
    expect(write.mock.calls).toEqual([[CODE]])
  })

  it('再次复制相同验证码后，旧计时器不会提前清除', async () => {
    const { write } = stubClipboard()
    const timers: (() => void)[] = []
    const wait = () => new Promise<void>((resolve) => timers.push(resolve))
    await copyOneTimeCode(CODE, { wait })
    await copyOneTimeCode(CODE, { wait })
    timers[0]!()
    await tick()
    expect(write.mock.calls).toEqual([[CODE], [CODE]])
    timers[1]!()
    await tick()
    expect(write.mock.calls).toEqual([[CODE], [CODE], ['']])
  })

  it('读取旧剪贴板状态期间成功复制时，旧计时器不会覆盖新内容', async () => {
    let finishRead!: (value: string) => void
    const read = vi.fn(() => new Promise<string>((resolve) => { finishRead = resolve }))
    const { write } = stubClipboard(read)
    await copyOneTimeCode(CODE, { wait: () => Promise.resolve() })
    expect(read).toHaveBeenCalledOnce()
    await copyOneTimeCode('654321', { clearAfterMs: 0 })
    finishRead(CODE)
    await tick()
    expect(write.mock.calls).toEqual([[CODE], ['654321']])
  })
})
