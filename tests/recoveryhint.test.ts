/**
 * 恢复码缺口提醒判定内核测试（src/core/recoveryhint.ts，v1.1 第 4 项）。
 *
 * 铁律②口径说明：本文件不含任何凭据 —— issuer 一律是公开站点的公开名称与自造字符串；
 * 判定只看 issuer 文本，种子不参与。清单是**启发式**（子串匹配、非站点数据库），
 * 取材口径与维护规则见 recoveryhint.ts 文件头；误报漏报改一行常量即修。
 *
 * 覆盖：大小写/空白/子串命中口径、空 issuer 永不命中、负向控制名（smoke 的 'RFC6238 演示'
 * 与 io-check 的 'IOCHECK' 不命中 —— 它们是端到端脚本里「不提示」断言的依据）、
 * 常量卫生（全小写、无首尾空白、无重复）、文案常量非空。
 */
import { describe, expect, it } from 'vitest'

import { needsRecoveryHint, RECOVERY_HINT_ISSUERS, RECOVERY_HINT_TEXT } from '../src/core/recoveryhint.js'

describe('needsRecoveryHint —— 判定口径', () => {
  it('大小写与首尾空白变体命中：GitHub / github.com / 「 GitLab 」/ Google LLC / MICROSOFT', () => {
    expect(needsRecoveryHint('GitHub')).toBe(true)
    expect(needsRecoveryHint('github.com')).toBe(true)
    expect(needsRecoveryHint(' GitLab ')).toBe(true)
    expect(needsRecoveryHint('Google LLC')).toBe(true)
    expect(needsRecoveryHint('MICROSOFT')).toBe(true)
  })

  it('子串口径：key 包含清单词即命中（issuer 带修饰语 / 域名形态也算）', () => {
    expect(needsRecoveryHint('My GitHub Work')).toBe(true)
    expect(needsRecoveryHint('npmjs')).toBe(true)
    expect(needsRecoveryHint('AWS China')).toBe(true)
  })

  it('key 更短不命中：清单词必须是 key 的子串，方向不能反', () => {
    expect(needsRecoveryHint('git')).toBe(false)
    expect(needsRecoveryHint('Git')).toBe(false)
    expect(needsRecoveryHint('aw')).toBe(false)
  })

  it('空串与纯空白永不命中（未命名条目不轰炸）', () => {
    expect(needsRecoveryHint('')).toBe(false)
    expect(needsRecoveryHint('   ')).toBe(false)
  })

  it('未知名与端到端脚本的负向控制名不命中', () => {
    expect(needsRecoveryHint('IOCHECK')).toBe(false) // tools/io-check.ps1 [2] 段的 issuer
    expect(needsRecoveryHint('RFC6238 演示')).toBe(false) // tools/smoke.ps1 第 2 段的 issuer
    expect(needsRecoveryHint('LocalOTP Demo')).toBe(false) // tests/qrimport.test.ts 的 issuer
    expect(needsRecoveryHint('example.com')).toBe(false)
    expect(needsRecoveryHint('内部系统')).toBe(false)
  })
})

describe('RECOVERY_HINT_ISSUERS —— 常量卫生（钉住维护规则）', () => {
  it('全部小写、无首尾空白、非空串（判定依赖小写子串口径）', () => {
    for (const k of RECOVERY_HINT_ISSUERS) {
      expect(k).toBe(k.toLowerCase())
      expect(k).toBe(k.trim())
      expect(k.length).toBeGreaterThan(0)
    }
  })

  it('无重复条目', () => {
    expect(new Set(RECOVERY_HINT_ISSUERS).size).toBe(RECOVERY_HINT_ISSUERS.length)
  })

  it('清单非空（空清单 = 整条功能静默失效）', () => {
    expect(RECOVERY_HINT_ISSUERS.length).toBeGreaterThan(0)
  })
})

describe('RECOVERY_HINT_TEXT —— 文案口径', () => {
  it('非空、点名「恢复码」、不带感叹号（讲事实不吓人）', () => {
    expect(RECOVERY_HINT_TEXT.length).toBeGreaterThan(0)
    expect(RECOVERY_HINT_TEXT).toContain('恢复码')
    expect(RECOVERY_HINT_TEXT).not.toContain('！')
  })
})
