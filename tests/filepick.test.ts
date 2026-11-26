import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { detectImportFile } from '../src/filepick.js'

const utf8 = (text: string) => new TextEncoder().encode(text)

describe('检测导入文件内容', () => {
  it('按签名识别 PNG 与 JPEG，不把扩展名或 MIME 当成图片证据', () => {
    // PNG 沿用 qrimport.test.ts 中说明的 RFC 6238 附录 B 公开夹具。
    const png = readFileSync(new URL('./fixtures/otpauth-rfc-demo.public.png', import.meta.url))
    expect(detectImportFile('renamed.txt', png)).toEqual({ kind: 'image' })
    expect(detectImportFile('image.jpg', Uint8Array.of(0xff, 0xd8, 0xff, 0xe0))).toEqual({ kind: 'image' })
    expect(detectImportFile('image.png', utf8('not an image'))).toEqual({ kind: 'unknown' })
  })

  it('按内容识别文本，并兼容带 UTF-8 BOM 的文件', () => {
    const json = '{"version":1}'
    const link = 'otpauth-migration://offline?data=example'
    expect(detectImportFile('renamed.txt', utf8(`\ufeff${json}`))).toEqual({ kind: 'aegis', text: json })
    expect(detectImportFile('renamed.json', utf8(`\ufeff${link}`))).toEqual({ kind: 'migration', text: link })
    expect(detectImportFile('data.TXT', utf8('data=AA=='))).toEqual({ kind: 'migration', text: 'data=AA==' })
  })

  it('换机备份和无效 UTF-8 不会进入账号解析器', () => {
    expect(detectImportFile('renamed.json', utf8('LOTP1'))).toEqual({ kind: 'backup' })
    expect(detectImportFile('file.json', Uint8Array.of(0xff, 0xfe))).toEqual({ kind: 'unknown' })
    expect(detectImportFile('photo.gif', utf8('GIF89a'))).toEqual({ kind: 'unknown' })
  })
})
