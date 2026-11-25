import { afterEach, expect, it, vi } from 'vitest'
import type { AccountDraft } from '../src/core/schema.js'
import { createDraftWriter, type DraftWriteResult } from '../src/draft-writer.js'

const draft = (issuer: string): AccountDraft => ({ issuer, accountName: '', secret: '', recoveryCodes: '' })

afterEach(() => vi.useRealTimers())

it('快速连续输入只保存最新值，退出可立即写盘', async () => {
  vi.useFakeTimers()
  const write = vi.fn(async (): Promise<DraftWriteResult> => 'saved')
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
  let finish!: (result: DraftWriteResult) => void
  const write = vi.fn<(_value: AccountDraft | null) => Promise<DraftWriteResult>>()
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    .mockResolvedValue('saved')
  const writer = createDraftWriter(write, vi.fn())
  writer.update(draft('草稿'))
  const pending = writer.flush()
  await Promise.resolve()
  writer.update(draft('修改'))
  writer.update(null)
  expect(writer.flush()).toBe(pending)
  finish('saved')
  expect(await pending).toBe(true)
  expect(write.mock.calls).toEqual([[draft('草稿')], [null]])
  expect(writer.dirty()).toBe(false)
})

it('失败时保留最新草稿，不报告已保存；再次退出会重试', async () => {
  vi.useFakeTimers()
  const write = vi.fn<(_value: AccountDraft | null) => Promise<DraftWriteResult>>()
    .mockImplementationOnce(() => { throw new Error('write failed') })
    .mockResolvedValueOnce('failed')
    .mockResolvedValueOnce('saved')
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

// ————————————————————————————————————————————————————————————
// B：'busy' 与 'failed' 分开。忙是「本机另有一条写在跑 / 在改密 / 在恢复」，
// 把它报成失败会让上锁模态只剩一个手动重试按钮，进而卡死空闲/失焦/托盘三条锁路。
// ————————————————————————————————————————————————————————————

it('忙：自动短延迟重试，全程不出现失败，成功后才算保存完成', async () => {
  vi.useFakeTimers()
  const write = vi.fn<(_value: AccountDraft | null) => Promise<DraftWriteResult>>()
    .mockResolvedValueOnce('busy')
    .mockResolvedValueOnce('busy')
    .mockResolvedValue('saved')
  const notify = vi.fn()
  const writer = createDraftWriter(write, notify)
  writer.update(draft('待存'))
  await vi.advanceTimersByTimeAsync(200) // 防抖到点 → 第一次写 → busy → 睡 300ms
  await vi.advanceTimersByTimeAsync(300) // 第二次写 → busy → 再睡 300ms
  await vi.advanceTimersByTimeAsync(300) // 第三次写 → saved
  expect(write).toHaveBeenCalledTimes(3)
  expect(notify.mock.calls.map((c) => c[0])).toEqual(['saving', 'retrying', 'retrying', 'saved'])
  expect(notify).not.toHaveBeenCalledWith('failed')
  expect(writer.dirty()).toBe(false)
})

it('忙打满重试预算才降级成失败，待存草稿留着（手动重试与丢弃都还在）', async () => {
  vi.useFakeTimers()
  const write = vi.fn(async (): Promise<DraftWriteResult> => 'busy')
  const notify = vi.fn()
  const writer = createDraftWriter(write, notify) // 默认 retryDelayMs=300 / maxRetries=3
  writer.update(draft('待存'))
  await vi.runAllTimersAsync()
  expect(write).toHaveBeenCalledTimes(4) // 首次 + 3 次自动重试；总预算 0.9s，吃不穿真窗口脚本的 15s 等待
  expect(notify).toHaveBeenLastCalledWith('failed')
  expect(notify).not.toHaveBeenCalledWith('saved')
  expect(writer.dirty()).toBe(true)
})

it('timer 分家：忙睡眠途中来一次新输入，睡眠不被防抖的 clearTimeout 吞掉', async () => {
  vi.useFakeTimers()
  let finish!: (result: DraftWriteResult) => void
  const write = vi.fn<(_value: AccountDraft | null) => Promise<DraftWriteResult>>()
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    .mockResolvedValue('saved')
  const notify = vi.fn()
  const writer = createDraftWriter(write, notify, { retryDelayMs: 300, maxRetries: 3 })
  writer.update(draft('旧值'))
  await vi.advanceTimersByTimeAsync(200) // 防抖到点 → 开始写
  finish('busy')                        // 忙 → notify('retrying') + 进入 300ms 睡眠
  await vi.advanceTimersByTimeAsync(100) // 睡眠未满
  writer.update(draft('新值'))          // 每个 input 事件都会调；它只准清防抖 timer
  await vi.advanceTimersByTimeAsync(300) // 睡眠照常到点（两条 timer 共用的话这里永不 settle ⇒ 测试超时）
  expect(notify).toHaveBeenCalledWith('retrying')
  expect(notify).toHaveBeenLastCalledWith('saved')
  expect(write).toHaveBeenLastCalledWith(draft('新值')) // 带最新值再写，不是睡眠前的旧值
  expect(writer.dirty()).toBe(false)
  expect(await writer.flush()).toBe(true)
})

it('忙睡眠期间再 flush：返回同一条 Promise，不另起一轮写', async () => {
  vi.useFakeTimers()
  let finish!: (result: DraftWriteResult) => void
  const write = vi.fn<(_value: AccountDraft | null) => Promise<DraftWriteResult>>()
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    .mockResolvedValue('saved')
  const writer = createDraftWriter(write, vi.fn(), { retryDelayMs: 300, maxRetries: 3 })
  writer.update(draft('x'))
  const pending = writer.flush()
  await Promise.resolve()
  finish('busy')
  await vi.advanceTimersByTimeAsync(10) // 已进入自动重试睡眠
  expect(writer.flush()).toBe(pending)
  await vi.runAllTimersAsync()
  expect(await pending).toBe(true)
  expect(write).toHaveBeenCalledTimes(2)
})

it('discard()：dirty 落假、flush 立即放行，之后的草稿真的会再写；晚到的成功不改口', async () => {
  vi.useFakeTimers()
  let finish!: (result: DraftWriteResult) => void
  const write = vi.fn<(_value: AccountDraft | null) => Promise<DraftWriteResult>>()
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    .mockResolvedValue('saved')
  const notify = vi.fn()
  const writer = createDraftWriter(write, notify)
  writer.update(draft('旧值'))
  const pending = writer.flush()
  await Promise.resolve()
  writer.discard() // 模态上的〔丢弃草稿并立即上锁〕
  expect(writer.dirty()).toBe(false)
  expect(await writer.flush()).toBe(true) // 没有待存 ⇒ 立即放行，doLock 的同步序列走得下去
  finish('saved')
  expect(await pending).toBe(true) // 被打断的旧循环放行（没有待存内容了），但既不报成功也不报失败
  expect(notify.mock.calls.map((c) => c[0])).toEqual(['saving'])
  writer.update(draft('新值'))
  await vi.runAllTimersAsync()
  expect(write).toHaveBeenCalledTimes(2) // 专治「清了 pending 却没清 running ⇒ 之后静默永不落盘」
  expect(write).toHaveBeenLastCalledWith(draft('新值'))
  expect(notify).toHaveBeenLastCalledWith('saved')
})

it('discard() 打断忙等待：不等满重试预算就落定（退出流程不该被一次睡眠拖住）', async () => {
  vi.useFakeTimers()
  let finish!: (result: DraftWriteResult) => void
  const write = vi.fn<(_value: AccountDraft | null) => Promise<DraftWriteResult>>()
    .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    .mockResolvedValue('saved')
  const writer = createDraftWriter(write, vi.fn(), { retryDelayMs: 5_000 })
  writer.update(draft('x'))
  const pending = writer.flush()
  await Promise.resolve()
  finish('busy')
  await vi.advanceTimersByTimeAsync(10) // 5 秒睡眠刚开始
  writer.discard()
  // 若 discard 没放行睡眠，这条 await 会一直挂着直到 vitest 超时 —— 它就是「睡眠被打断」的证据
  expect(await pending).toBe(true)
  expect(writer.dirty()).toBe(false)
})
