import { afterEach, expect, it, vi } from 'vitest'
import { claimFirstUseGuide } from '../src/platform.js'

afterEach(() => vi.unstubAllGlobals())

it('首次空库展示一次引导，只写单个非敏感标记', () => {
  const records = new Map<string, string>()
  const setItem = vi.fn((key: string, value: string) => records.set(key, value))
  vi.stubGlobal('localStorage', { getItem: (key: string) => records.get(key) ?? null, setItem })
  expect(claimFirstUseGuide()).toBe(true)
  expect(claimFirstUseGuide()).toBe(false)
  expect([...records]).toEqual([['localotp.guide.v1', '1']])
  expect(setItem).toHaveBeenCalledTimes(1)
})

it('站点存储不可用时仍可进入首次引导', () => {
  vi.stubGlobal('localStorage', { getItem() { throw new Error('storage disabled') } })
  expect(claimFirstUseGuide()).toBe(true)
})
