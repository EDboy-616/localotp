import { afterEach, expect, it, vi } from 'vitest'
import type { AccountDraft } from '../src/core/schema.js'
import { createDraftWriter } from '../src/draft-writer.js'

const draft = (issuer: string): AccountDraft => ({ issuer, accountName: '', secret: '', recoveryCodes: '' })

afterEach(() => vi.useRealTimers())

it('快速连续输入只保存最新值，退出可立即写盘', async () => {
  vi.useFakeTimers()
  const write = vi.fn(async () => true)
  const notify = vi.fn()
  const writer = createDraftWriter(write, notify)
  writer.update(draft('一'))
  writer.update(draft('二'))
  expect(write).not.toHaveBeenCalled()
  expect(await writer.flush()).toBe(true)
  await vi.runAllTimersAsync()
  expect(write.mock.calls).toEqual([[draft('二')]])
  expect(notify).toHaveBeenLastCalledWith('saved')
  expect(writer.dirty()).toBe(false)
})

it('写盘期间更新或放弃草稿，退出等待最后一次写入', async () => {
  let finish!: (ok: boolean) => void
  const write = vi.fn<(_value: AccountDraft | null) => Promise<boolean>>()
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    .mockResolvedValue(true)
  const writer = createDraftWriter(write, vi.fn())
  writer.update(draft('草稿'))
  const pending = writer.flush()
  await Promise.resolve()
  writer.update(draft('修改'))
  writer.update(null)
  expect(writer.flush()).toBe(pending)
  finish(true)
  expect(await pending).toBe(true)
  expect(write.mock.calls).toEqual([[draft('草稿')], [null]])
  expect(writer.dirty()).toBe(false)
})

it('失败时保留最新草稿，不报告已保存；再次退出会重试', async () => {
  vi.useFakeTimers()
  const write = vi.fn<(_value: AccountDraft | null) => Promise<boolean>>()
    .mockImplementationOnce(() => { throw new Error('write failed') })
    .mockResolvedValueOnce(false)
    .mockResolvedValueOnce(true)
  const notify = vi.fn()
  const writer = createDraftWriter(write, notify)
  writer.update(draft('待保存'))
  await vi.advanceTimersByTimeAsync(200)
  expect(notify).toHaveBeenLastCalledWith('failed')
  expect(writer.dirty()).toBe(true)
  writer.update(draft('继续填写'))
  expect(await writer.flush()).toBe(false)
  expect(notify).not.toHaveBeenCalledWith('saved')
  expect(await writer.flush()).toBe(true)
  expect(write).toHaveBeenLastCalledWith(draft('继续填写'))
  expect(notify).toHaveBeenLastCalledWith('saved')
})
