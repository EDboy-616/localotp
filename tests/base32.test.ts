import { describe, expect, it } from 'vitest'

import { B32_ALPHABET, decodeBase32, decodeTotpSecret, encodeBase32, normalizeBase32 } from '../src/core/base32.js'

const fromHex = (hex: string) => Uint8Array.from(hex.match(/../g)!.map((h) => parseInt(h, 16)))
const ascii = (s: string) => new TextEncoder().encode(s)
const equalsBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i])

describe('decodeBase32 —— RFC 4648 官方向量', () => {
  const cases: Array<[string, string]> = [
    ['MY======', 'f'],
    ['MZXQ====', 'fo'],
    ['MZXW6===', 'foo'],
    ['MZXW6YQ=', 'foob'],
    ['MZXW6YTB', 'fooba'],
    ['MZXW6YTBOI======', 'foobar'],
  ]

  it('逐个解码正确（忽略填充）', () => {
    for (const [b32, text] of cases) {
      const r = decodeBase32(b32)
      expect(r.ok, b32).toBe(true)
      if (r.ok) expect(new TextDecoder().decode(r.bytes)).toBe(text)
    }
  })

  it('编解码往返一致', () => {
    for (const [, text] of cases) {
      expect(encodeBase32(ascii(text))).toBe(normalizeBase32(cases.find((c) => c[1] === text)![0]))
    }
  })

  it('RFC 6238 SHA-1 种子的 Base32 形式 = ASCII "12345678901234567890"', () => {
    const r = decodeBase32('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
    expect(r.ok).toBe(true)
    if (r.ok) expect(equalsBytes(r.bytes, ascii('12345678901234567890'))).toBe(true)
  })
})

describe('decodeBase32 —— 宽容面（与 Aegis / Google Authenticator 一致）', () => {
  it('大小写、空格、连字符、下划线、尾部 = 都不影响结果', () => {
    const expect_ = ascii('foobar')
    for (const variant of ['mzxw6ytboi', 'MZXW 6YTB OI', 'MZXW-6YTB-OI', 'MZXW_6YTB_OI', 'MZXW6YTBOI======', '\n mzxw6ytboi \t']) {
      const r = decodeBase32(variant)
      expect(r.ok, variant).toBe(true)
      if (r.ok) expect(equalsBytes(r.bytes, expect_)).toBe(true)
    }
  })
})

describe('decodeBase32 —— 严格面与人工抄录纠错', () => {
  it('字母表绝不含 0/1/8/9；出现即报定向纠错提示', () => {
    expect(B32_ALPHABET).not.toMatch(/[0189]/)
    const r = decodeBase32('JBSWY3DPEHPK3XP0')
    expect(r.ok).toBe(false)
    if (!r.ok) {
      expect(r.error).toContain('非法字符')
      expect(r.hint).toContain('0→O')
    }
  })

  it('1→I/L、8→B 同样给提示', () => {
    const a = decodeBase32('JBSWY3DPEHPK3XP1')
    expect(!a.ok && a.hint).toBeTruthy()
    if (!a.ok) expect(a.hint).toContain('1→')
    const b = decodeBase32('JBSWY3DPEHPK3XP8')
    if (!b.ok) expect(b.hint).toContain('8→B')
  })

  it('中文、标点、其他字母表字符一律拒绝且不带误导提示', () => {
    const r = decodeBase32('JBSWY3DPEHPK3XP！')
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.hint).toBe('Base32 只含 A–Z 与 2–7')
  })

  it('纯解码器不限长度；长度策略在 decodeTotpSecret', () => {
    expect(decodeBase32('   ').ok).toBe(false)
    const five = decodeBase32('MZXW6YTB') // 8 字符 → 5 字节：RFC 4648 合法，只是不够做密钥
    expect(five.ok).toBe(true)
    if (five.ok) expect(five.bytes.length).toBe(5)
    const weird = decodeBase32('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGE') // 34 字符 → 170 位 → 21 字节
    expect(weird.ok).toBe(true)
    if (weird.ok) expect(weird.bytes.length).toBe(21)
  })

  it('decodeTotpSecret：80 位以下拒绝，80–160 位受理但带 160 位警告', () => {
    expect(decodeTotpSecret('MZXW6YTB').ok).toBe(false)
    const short = decodeTotpSecret('MZXW6YTB')
    if (!short.ok) expect(short.error).toContain('太短')

    const ten = decodeTotpSecret('GEZDGNBVGY3TQOJQ') // 16 字符 → 10 字节 = 80 位
    expect(ten.ok).toBe(true)
    if (ten.ok) {
      expect(ten.bytes.length).toBe(10)
      expect(ten.warnings[0]).toContain('160')
    }

    const twenty = decodeTotpSecret('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ') // 20 字节 = 160 位
    expect(twenty.ok).toBe(true)
    if (twenty.ok) expect(twenty.warnings).toEqual([])
  })
})

describe('encodeBase32', () => {
  it('pad=true 时补齐到 8 的倍数', () => {
    expect(encodeBase32(ascii('f'), true)).toBe('MY======')
    expect(encodeBase32(ascii('f'), false)).toBe('MY')
    expect(encodeBase32(fromHex('00'), true)).toBe('AA======')
    expect(encodeBase32(new Uint8Array(0))).toBe('')
  })

  it('随机字节往返一致（256 次）', () => {
    for (let i = 0; i < 256; i++) {
      const bytes = new Uint8Array(10 + Math.floor(Math.random() * 55))
      globalThis.crypto.getRandomValues(bytes)
      const r = decodeBase32(encodeBase32(bytes))
      expect(r.ok).toBe(true)
      if (r.ok) expect(equalsBytes(r.bytes, bytes)).toBe(true)
    }
  })
})
