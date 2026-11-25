import { describe, expect, it } from 'vitest'

import {
  deviceGateMessage,
  deviceGateModelPatch,
  deviceGateOutcome,
  needsDeviceVaultGate,
  validatePassphrase,
  type DeviceGateInput,
  type DeviceGateOutcome,
  type DeviceGateSave,
} from '../src/device-init-gate.js'

const ALL_SAVES: DeviceGateSave[] = ['saved', 'cancelled', 'requested', 'error', 'skipped']
const row = (over: Partial<DeviceGateInput>): DeviceGateInput => ({
  initOk: true,
  saveOutcome: 'saved',
  switchOk: true,
  sessionLocked: false,
  ...over,
})

describe('needsDeviceVaultGate —— 只拦「桌面壳 + 还没有库 + 默认免口令」', () => {
  it('唯一必须拦的组合', () => {
    expect(needsDeviceVaultGate({ kind: 'tauri', vaultExists: false, protection: 'device' })).toBe(true)
  })

  it('已建库的老设备库不追溯 / 浏览器模式根本没有落盘库 / 口令模式不拦', () => {
    expect(needsDeviceVaultGate({ kind: 'tauri', vaultExists: true, protection: 'device' })).toBe(false)
    expect(needsDeviceVaultGate({ kind: 'browser', vaultExists: false, protection: 'device' })).toBe(false)
    expect(needsDeviceVaultGate({ kind: 'tauri', vaultExists: false, protection: 'password' })).toBe(false)
    expect(needsDeviceVaultGate({ kind: 'browser', vaultExists: true, protection: 'device' })).toBe(false)
  })
})

describe('deviceGateOutcome —— 免口令必须有落盘证据', () => {
  it('initOk && saved && switchOk && 未被上锁 ⇒ device-ready（全部输入里只有这一行）', () => {
    expect(deviceGateOutcome(row({}))).toBe('device-ready')
  })

  it.each(ALL_SAVES.filter((s) => s !== 'saved'))('saveOutcome=%s 时哪怕 ④ 成功也绝不是 device-ready', (saveOutcome) => {
    expect(deviceGateOutcome(row({ saveOutcome }))).toBe('password-mode')
  })

  it("'requested' 只是下载兜底、确认不了落盘 ⇒ 不算拿到备份", () => {
    expect(deviceGateOutcome(row({ saveOutcome: 'requested' }))).not.toBe('device-ready')
  })

  it('④ 失败（switchOk=false）⇒ 停在口令模式，哪怕快照已落盘', () => {
    expect(deviceGateOutcome(row({ switchOk: false }))).toBe('password-mode')
    expect(deviceGateOutcome(row({ switchOk: false, saveOutcome: 'saved' }))).toBe('password-mode')
  })

  it('在途被上锁 ⇒ 停在口令模式（Rust 侧 switch 要求活跃会话，闸门不许假装成功）', () => {
    expect(deviceGateOutcome(row({ sessionLocked: true }))).toBe('password-mode')
  })

  it('连库都没建起来 ⇒ nothing-written，且后面任何字段都翻不回来', () => {
    for (const saveOutcome of ALL_SAVES) {
      for (const switchOk of [true, false]) {
        for (const sessionLocked of [true, false]) {
          expect(deviceGateOutcome({ initOk: false, saveOutcome, switchOk, sessionLocked })).toBe('nothing-written')
        }
      }
    }
  })

  it('用户主动选主口令（skipped）落在口令模式而不是「什么都没写」', () => {
    expect(deviceGateOutcome(row({ saveOutcome: 'skipped', switchOk: false }))).toBe('password-mode')
  })

  it('枚举闭合：任意输入只会得到三种结果之一', () => {
    const legal: DeviceGateOutcome[] = ['device-ready', 'password-mode', 'nothing-written']
    for (const initOk of [true, false]) {
      for (const saveOutcome of ALL_SAVES) {
        for (const switchOk of [true, false]) {
          for (const sessionLocked of [true, false]) {
            expect(legal).toContain(deviceGateOutcome({ initOk, saveOutcome, switchOk, sessionLocked }))
          }
        }
      }
    }
  })
})

describe('deviceGateModelPatch —— 状态迁移表钉成可执行断言', () => {
  it('password-mode 必须是 {vaultExists:true, protection:"password"}（否则 creatingDeviceVault 谓词恒真、闸门重弹）', () => {
    expect(deviceGateModelPatch('password-mode')).toEqual({ vaultExists: true, protection: 'password' })
  })

  it('device-ready 才是免口令', () => {
    expect(deviceGateModelPatch('device-ready')).toEqual({ vaultExists: true, protection: 'device' })
  })

  it('nothing-written 返回 null ⇒ 两个字段都不动（不谎报建库成功）', () => {
    expect(deviceGateModelPatch('nothing-written')).toBeNull()
  })

  it('除 nothing-written 之外，patch 一定把 vaultExists 写成 true', () => {
    for (const o of ['device-ready', 'password-mode'] as const) {
      expect(deviceGateModelPatch(o)?.vaultExists).toBe(true)
    }
  })
})

describe('deviceGateMessage —— 按「快照是否真落盘」分叉，不许假警报也不许含糊', () => {
  it('④ 成功：说清库已建立 + 第一份备份的文件名', () => {
    const text = deviceGateMessage({ ...row({}), fileName: 'localotp-first-backup-2026-11-26.lotp' })
    expect(text).toContain('第一份备份')
    expect(text).toContain('localotp-first-backup-2026-11-26.lotp')
    // 能走到 device-ready 就说明 ③ 已 saved：这句绝不能同时说「未能确认备份」
    expect(text).not.toContain('未能')
  })

  it('快照已落盘但 ④ 失败：明说「已落盘」+ 下一步在哪（删掉旧的「未能确认备份」假警报）', () => {
    const text = deviceGateMessage(row({ switchOk: false }))
    expect(text).toContain('快照已落盘')
    expect(text).toContain('免口令保护未能开启')
    expect(text).not.toContain('未能确认备份')
  })

  it("快照没落盘（cancelled / requested / error 三种都算）：明说没拿到备份 + 继续要输口令", () => {
    for (const saveOutcome of ['cancelled', 'requested', 'error'] as const) {
      const text = deviceGateMessage(row({ saveOutcome }))
      expect(text).toContain('没拿到落盘的备份')
      expect(text).toContain('主口令')
    }
  })

  it('用户主动改用主口令：说成选择，不说成失败', () => {
    const text = deviceGateMessage(row({ saveOutcome: 'skipped', switchOk: false }))
    expect(text).toContain('改用主口令保护')
    expect(text).not.toContain('没拿到')
  })

  it('建库失败：一句「什么都没改」，带 reason 时只附后端诊断（不含口令）', () => {
    expect(deviceGateMessage(row({ initOk: false }))).toBe('保管库没建起来，什么都没改。')
    expect(deviceGateMessage({ ...row({ initOk: false }), reason: '负载不是合法 JSON' })).toBe(
      '保管库没建起来，什么都没改。（负载不是合法 JSON）',
    )
  })

  it('所有分支的文案都互不相同（把「说不清发生了什么」变成会红的断言）', () => {
    const texts = [
      deviceGateMessage(row({})),
      deviceGateMessage(row({ switchOk: false })),
      deviceGateMessage(row({ saveOutcome: 'cancelled' })),
      deviceGateMessage(row({ saveOutcome: 'skipped', switchOk: false })),
      deviceGateMessage(row({ initOk: false })),
    ]
    expect(new Set(texts).size).toBe(texts.length)
  })
})

describe('validatePassphrase —— 口令规则唯一出处（铁律②：不回显）', () => {
  it('长度门槛落在 8（与后端 check_new_password 的 UTF-16 ≥8 同口径）', () => {
    expect(validatePassphrase('1234567', '1234567')).toBe('主口令至少 8 位。')
    expect(validatePassphrase('', '')).toBe('主口令至少 8 位。')
    expect(validatePassphrase('12345678', '12345678')).toBeNull()
  })

  it('两次不一致点名，但报错串里绝不出现口令本身', () => {
    const bad = validatePassphrase('Abcd1234', 'Abcd1235')
    expect(bad).toBe('两次主口令不一致。')
    expect(bad ?? '').not.toContain('Abcd1234')
    expect(bad ?? '').not.toContain('Abcd1235')
  })

  it('超长口令不另设上限（本仓对文本字段没有长度闸门，草稿那条同理）', () => {
    const long = 'x'.repeat(4096)
    expect(validatePassphrase(long, long)).toBeNull()
  })
})
