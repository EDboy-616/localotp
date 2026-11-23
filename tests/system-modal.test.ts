/**
 * 系统模态框期间抑制失焦锁的判定测试（src/system-modal.ts）。
 *
 * 现场：导出开 `showSaveFilePicker`、导入开 `input[type=file]`，两者都是操作系统的前台
 * 对话框 —— 窗口被它抢走焦点就发 `blur`，旧的失焦锁条件照着「用户切走了」把库锁掉，
 * 于是 `model.payload` 清空、导出半途断掉，用户挑完文件迎面撞解锁屏。
 * 这里钉死四点：期间不锁、闸门撤销后立刻恢复、成对 enter/exit（重复 exit 不能把闸门
 * 变成"永远打开"）、以及**这条路径从不修改 lockOnBlur 设置**（app.ts 侧只读它）。
 *
 * 铁律②口径：本文件不含任何凭据。
 */
import { describe, expect, it } from 'vitest'

import { createModalLockGate } from '../src/system-modal.js'

describe('createModalLockGate —— 失焦锁的抑制闸门', () => {
  it('闸门关着时失焦照锁（用户真实的 lockOnBlur 语义一点没动）', () => {
    const gate = createModalLockGate()
    expect(gate.isOpen()).toBe(false)
    expect(gate.shouldLockOnBlur()).toBe(true)
    expect(gate.suppressedCount()).toBe(0)
  })

  it('对话框在前台：blur 不锁，并记一笔（抑制不静默）', () => {
    const gate = createModalLockGate()
    gate.enter()
    expect(gate.isOpen()).toBe(true)
    expect(gate.shouldLockOnBlur()).toBe(false)
    expect(gate.shouldLockOnBlur()).toBe(false)
    expect(gate.suppressedCount()).toBe(2)
  })

  it('对话框关闭/取消/异常后（app.ts 在 finally 里 exit）：失焦锁恢复', () => {
    const gate = createModalLockGate()
    gate.enter()
    gate.shouldLockOnBlur()
    gate.exit()
    expect(gate.isOpen()).toBe(false)
    expect(gate.shouldLockOnBlur()).toBe(true)
  })

  it('重入：两层对话框只关掉一层时仍在抑制，全部关掉才恢复', () => {
    const gate = createModalLockGate()
    gate.enter()
    gate.enter()
    gate.exit()
    expect(gate.isOpen()).toBe(true)
    expect(gate.shouldLockOnBlur()).toBe(false)
    gate.exit()
    expect(gate.isOpen()).toBe(false)
    expect(gate.shouldLockOnBlur()).toBe(true)
  })

  it('重复 exit 不会把计数打成负数（负数 = 下一层 enter 后仍然"没开"，等于悄悄放宽锁屏）', () => {
    const gate = createModalLockGate()
    gate.exit()
    gate.exit()
    gate.enter()
    expect(gate.isOpen()).toBe(true)
    expect(gate.shouldLockOnBlur()).toBe(false)
    gate.exit()
    expect(gate.isOpen()).toBe(false)
  })

  it('抑制计数只增不减：诊断读到的数不会因 exit 被抹平', () => {
    const gate = createModalLockGate()
    gate.enter()
    gate.shouldLockOnBlur()
    gate.exit()
    gate.enter()
    gate.shouldLockOnBlur()
    gate.exit()
    expect(gate.suppressedCount()).toBe(2)
  })
})
