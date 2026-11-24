import { describe, expect, it } from 'vitest'

import { buildOtpauthUri, parseCredentialInput, parseOtpauthUri } from '../src/core/otpauth.js'

const SECRET = 'JBSWY3DPEHPK3PXP' // ASCII "Hello!\xde\xad\xbe\xef"，10 字节 → 带 160 位警告
const LONG = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' // RFC 6238 SHA-1 种子，20 字节

describe('parseOtpauthUri —— 完整形式', () => {
  it('解析 issuer / account / 全部参数', () => {
    const r = parseOtpauthUri(`otpauth://totp/ACME%20Co:john.doe@example.com?secret=${LONG}&issuer=ACME%20Co&algorithm=SHA256&digits=8&period=60`)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.uri.issuer).toBe('ACME Co')
    expect(r.uri.accountName).toBe('john.doe@example.com')
    expect(r.uri.algo).toBe('SHA256')
    expect(r.uri.digits).toBe(8)
    expect(r.uri.period).toBe(60)
    expect(r.uri.epoch).toBe(0)
    expect(r.uri.secretBase32).toBe(LONG)
    expect(r.uri.displayName).toBe('ACME Co (john.doe@example.com)')
  })

  it('缺省即 RFC 标准值：SHA1 / 6 位 / 30 秒', () => {
    const r = parseOtpauthUri(`otpauth://totp/${LONG}?secret=${LONG}`)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.uri.algo).toBe('SHA1')
    expect(r.uri.digits).toBe(6)
    expect(r.uri.period).toBe(30)
  })

  it('大小写与 URL 编码宽容（TOTP / 中文 issuer）', () => {
    const r = parseOtpauthUri(`otpauth://TOTP/%E9%93%B6%E8%A1%8C%20App:user%40x.com?secret=${LONG}&Algorithm=sha1&Digits=6&PERIOD=30`)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.uri.issuer).toBe('银行 App')
    expect(r.uri.accountName).toBe('user@x.com')
  })
})

describe('parseOtpauthUri —— issuer 优先级与冲突提示', () => {
  it('查询参数 issuer 覆盖 label 前缀，并记一条 warning', () => {
    const r = parseOtpauthUri(`otpauth://totp/OldName:bob@example.com?secret=${LONG}&issuer=NewName`)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.uri.issuer).toBe('NewName')
    expect(r.uri.warnings.some((w) => w.includes('不一致'))).toBe(true)
  })

  it('只有 label 前缀时也够用', () => {
    const r = parseOtpauthUri(`otpauth://totp/OnlyLabel:bob@example.com?secret=${LONG}`)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.uri.issuer).toBe('OnlyLabel')
    expect(r.uri.warnings).toHaveLength(0)
  })

  it('label 里没有冒号 → 整串当账号名', () => {
    const r = parseOtpauthUri(`otpauth://totp/just-an-account?secret=${LONG}`)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.uri.issuer).toBeUndefined()
    expect(r.uri.accountName).toBe('just-an-account')
  })
})

describe('parseOtpauthUri —— 拒绝面（不猜语义）', () => {
  const bad: Array<[string, RegExp]> = [
    ['https://example.com', /otpauth/],
    ['otpauth://hotp/x?secret=' + LONG, /HOTP/],
    ['otpauth://steam/x?secret=' + LONG, /Steam/],
    ['otpauth://totp/x?secret=', /secret/],
    ['otpauth://totp/x?secret=!!!not-base32!!!', /非法字符/],
    ['otpauth://totp/x?secret=MY', /太短/],
    [`otpauth://totp/x?secret=${LONG}&period=0`, /period/],
    [`otpauth://totp/x?secret=${LONG}&period=-30`, /period/],
    [`otpauth://totp/x?secret=${LONG}&digits=9`, /位数/],
    [`otpauth://totp/x?secret=${LONG}&algorithm=SHA320`, /算法/],
    ['otpauth://totp/x?secret=JBSWY3DPEHPK3XP0', /0→O/],
  ]

  for (const [input, pattern] of bad) {
    it(`拒绝 ${input.slice(0, 46)}`, () => {
      const r = parseOtpauthUri(input)
      expect(r.ok).toBe(false)
      if (!r.ok) expect(r.error + (r.hint ?? '')).toMatch(pattern)
    })
  }
})

describe('parseCredentialInput —— 输入框智能识别', () => {
  it('裸密钥 + 表单里已填的 issuer/账号', () => {
    const r = parseCredentialInput(LONG, { issuer: 'GitHub', accountName: 'EDboy' })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.uri.issuer).toBe('GitHub')
    expect(r.uri.accountName).toBe('EDboy')
    expect(r.uri.digits).toBe(6)
  })

  it('URI 里没 issuer 时补上表单值', () => {
    const r = parseCredentialInput(`otpauth://totp/noname?secret=${LONG}`, { issuer: 'Fallback' })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    expect(r.uri.issuer).toBe('Fallback')
  })

  it('一次粘贴多行密钥 → 拒绝而不是合并', () => {
    const r = parseCredentialInput(`${LONG}\n${SECRET}`)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toContain('2 行')
  })

  it('空输入给出可行动的提示', () => {
    const r = parseCredentialInput('   ')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error).toMatch(/密钥/)
  })

  it('小写带空格的密钥能录进来（10 字节 → 有 160 位警告但不阻塞）', () => {
    const r = parseCredentialInput('jbsw y3dp ehpk 3pxp')
    expect(r.ok).toBe(true)
    if (r.ok) expect(r.uri.secretBase32).toBe(SECRET)
  })
})

describe('buildOtpauthUri 往返', () => {
  it('标准参数（全缺省）不写多余字段', () => {
    const uri = buildOtpauthUri({ issuer: 'ACME', accountName: 'bob@x.com', secretBase32: LONG })
    expect(uri).toBe(`otpauth://totp/ACME%3Abob%40x.com?secret=${LONG}&issuer=ACME`)
  })

  it('非缺省参数写出来，再解析回去等价', () => {
    const entry = { issuer: 'ACME Co', accountName: 'bob@x.com', secretBase32: LONG, algo: 'SHA512' as const, digits: 8, period: 60, epoch: 1_700_000_000, note: '主卡', recoveryCodes: 'AbC-0001\nXyZ-0002' }
    const uri = buildOtpauthUri(entry)
    expect(uri).not.toContain('recoveryCodes')
    expect(uri).not.toContain('AbC-0001')
    expect(uri).not.toContain('XyZ-0002')
    const parsed = parseOtpauthUri(uri)
    expect(parsed.ok).toBe(true)
    if (!parsed.ok) return
    expect(parsed.uri.algo).toBe('SHA512')
    expect(parsed.uri.digits).toBe(8)
    expect(parsed.uri.period).toBe(60)
    expect(parsed.uri.epoch).toBe(1_700_000_000)
    expect(parsed.uri.secretBase32).toBe(LONG)
  })
})
