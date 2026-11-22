/**
 * src/qr.ts 渲染层测试。
 *
 * 铁律②口径：本文件不含任何真实凭据。样例内容只有两类 ——
 *  - tests/migration.test.ts 同款的公开演示向量（scito/extract_otp_secrets 的
 *    example_export.txt 向量一，raspberrypi 演示条目），作为「GA 迁移链接」的真实形态；
 *  - 自造普通字符串。
 *
 * 覆盖：确定性（同输入同输出）、非法输入显式抛错（非字符串 / 空串 / 超 QR 容量，
 * 且报错不回显输入内容）、SVG 基本结构（xmlns / 尺寸 / viewBox / 背景与前景 / 几何即内容）、
 * dataURL 与 SVG 同源（decode 后逐字符一致）。
 */
import { describe, expect, it } from 'vitest'

import { qrToDataUrl, qrToSvg } from '../src/qr.js'

/** 公开向量一（出处同 tests/migration.test.ts：scito example_export.txt，TOTP demo）。 */
const PUBLIC_VECTOR_URI =
  'otpauth-migration://offline?data=CjUKEPqlBekzoNEukL7qlsjBCDYSDnBpQHJhc3BiZXJyeXBpGgtyYXNwYmVycnlwaSABKAEwAhABGAEgACjr4JKK%2B%2F%2F%2F%2F%2F8B'

const DATAURL_PREFIX = 'data:image/svg+xml;charset=utf-8,'

describe('qrToSvg 确定性', () => {
  it('同输入恒同输出（SVG 与 dataURL 各自两次调用逐字符相等）', () => {
    expect(qrToSvg(PUBLIC_VECTOR_URI)).toBe(qrToSvg(PUBLIC_VECTOR_URI))
    expect(qrToDataUrl(PUBLIC_VECTOR_URI)).toBe(qrToDataUrl(PUBLIC_VECTOR_URI))
  })

  it('不同输入输出不同（内容变化必须反映在几何上）', () => {
    expect(qrToSvg('hello')).not.toBe(qrToSvg('hello!'))
    expect(qrToDataUrl('hello')).not.toBe(qrToDataUrl('hello!'))
  })
})

describe('qrToSvg 非法输入显式抛错', () => {
  it('空字符串抛错，不静默出图', () => {
    expect(() => qrToSvg('')).toThrow('二维码内容为空字符串')
    expect(() => qrToDataUrl('')).toThrow('二维码内容为空字符串')
  })

  it('非字符串抛 TypeError（JS 调用方的运行时防线）', () => {
    expect(() => qrToSvg(123 as unknown as string)).toThrow(TypeError)
    expect(() => qrToSvg(null as unknown as string)).toThrow(TypeError)
    expect(() => qrToSvg(undefined as unknown as string)).toThrow(TypeError)
  })

  it('超出 QR 容量抛错并带「二维码编码失败」前缀，报错不回显输入内容', () => {
    // 自造长串：远超 QR 版本 40 / 纠错 M 的字节容量（约 2.3 KB），必然抛错。
    const marker = 'CAPACITYPROBE7391'
    const huge = `${marker}-`.repeat(300)
    let message = ''
    try {
      qrToSvg(huge)
      expect.unreachable('超容量输入必须抛错')
    } catch (err) {
      message = err instanceof Error ? err.message : String(err)
    }
    expect(message).toContain('二维码编码失败')
    expect(message).not.toContain(marker) // 报错只说原因，不回显内容
  })
})

describe('qrToSvg SVG 基本结构', () => {
  const svg = qrToSvg(PUBLIC_VECTOR_URI)

  it('是独立完整的 SVG 文档：根元素带 xmlns，闭合标签收尾', () => {
    expect(svg.startsWith('<svg ')).toBe(true)
    expect(svg.endsWith('</svg>')).toBe(true)
    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"')
  })

  it('width / height / viewBox 三者一致（模块数 + 两侧静区 4）', () => {
    const m = svg.match(/<svg [^>]*width="(\d+)" height="(\d+)" viewBox="0 0 (\d+) (\d+)"/)
    expect(m).not.toBeNull()
    const w = Number(m![1])
    const h = Number(m![2])
    const vx = Number(m![3])
    const vy = Number(m![4])
    expect(h).toBe(w)
    expect(vx).toBe(w)
    expect(vy).toBe(w)
  })

  it('像素级 crispEdges、纯白底 + 墨色前景（浅色主题扫描对比度不随 app 主题漂移）', () => {
    expect(svg).toContain('shape-rendering="crispEdges"')
    expect(svg).toContain('<rect width="')
    expect(svg).toContain('fill="#ffffff"')
    expect(svg).toContain('fill="#2b2822"')
  })

  it('几何即内容：暗模块画在 path 里，输入文本不出现在 SVG 标记中（不额外泄种子）', () => {
    const d = svg.match(/<path fill="#2b2822" d="([^"]+)"/)?.[1]
    expect(d).toBeDefined()
    expect(d!.length).toBeGreaterThan(0)
    // path 只含 M/h/v/z 与数字、空格、负号；一律不携带原始 URI 文本。
    expect(d!).toMatch(/^[Mhvz0-9 \-]+$/)
    expect(svg).not.toContain('otpauth')
    expect(svg).not.toContain(PUBLIC_VECTOR_URI.slice(0, 40))
  })
})

describe('qrToDataUrl 与 qrToSvg 同源', () => {
  it('dataURL 前缀 + percent 编码，decode 后逐字符等于 qrToSvg 输出', () => {
    const url = qrToDataUrl(PUBLIC_VECTOR_URI)
    expect(url.startsWith(DATAURL_PREFIX)).toBe(true)
    expect(decodeURIComponent(url.slice(DATAURL_PREFIX.length))).toBe(qrToSvg(PUBLIC_VECTOR_URI))
  })
})
