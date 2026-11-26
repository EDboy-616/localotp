/**
 * 导出落盘的三态判定测试（src/save.ts —— v1.1 桌面风险收口新增的纯 helper）。
 *
 * 为什么值得单独测：`saveTextFile` 原先长在 app.ts 里直接摸 window/Blob/URL，vitest 的
 * node 环境（vite.config.ts:34）进不去，真窗口脚本 tools/io-check.ps1 的桩又只覆盖
 * 「picker 成功写入」一条路 —— 于是「picker 抛非 AbortError 之后界面报什么」这条最容易
 * 说谎的路径一直没有测试缝。现在依赖全注入，三种失败形态逐条钉死。
 *
 * 铁律②口径：本文件不含任何凭据，写的都是文件名与自造文本。
 */
import { describe, expect, it, vi } from 'vitest'

import { isUserCancel, saveBinaryFile, saveOutcomeText, saveTextFile, type SavePorts, type SaveResult } from '../src/save.js'

/** 一个自造的假载荷：内容不是任何种子，只是用来验分支走向。 */
const TEXT = '{"header":{"slots":[]},"db":"placeholder"}'
const MIME = 'application/json'
const NAME = 'aegis-backup-2026-11-24.json'

type Recorder = { downloads: string[]; ports: SavePorts }

function recorder(opts: { picker?: SavePorts['picker'] }): Recorder {
  const downloads: string[] = []
  return {
    downloads,
    ports: {
      picker: opts.picker,
      download: (name) => {
        downloads.push(name)
      },
    },
  }
}

/** 真 showSaveFilePicker 取消时抛的东西：name='AbortError' 的 DOMException（跨 realm 时 instanceof 会失效） */
const abortError = (): Error & { name: string } => Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' })

describe('saveTextFile —— 三态判定', () => {
  it('picker 成功后返回用户选定的文件名，且不碰下载兜底', async () => {
    const write = vi.fn()
    const close = vi.fn()
    const renamed = 'migration-ux.json'
    const r = recorder({
      picker: async () => ({ name: renamed, createWritable: async () => ({ write, close }) }),
    })
    const result = await saveTextFile(NAME, MIME, TEXT, r.ports)
    expect(result).toEqual({ outcome: 'saved', fileName: renamed })
    expect(saveOutcomeText(result)).toBe(`已保存 ${renamed}`)
    expect(write).toHaveBeenCalledWith({ text: TEXT, mime: MIME })
    expect(close).toHaveBeenCalledTimes(1)
    expect(r.downloads).toEqual([])
  })

  it('picker 抛 AbortError → cancelled：既不写文件也不触发下载（用户取消不是失败）', async () => {
    const r = recorder({ picker: async () => { throw abortError() } })
    await expect(saveTextFile(NAME, MIME, TEXT, r.ports)).resolves.toEqual({ outcome: 'cancelled' })
    expect(r.downloads).toEqual([])
  })

  it('AbortError 按 name 判定，不依赖 instanceof（WebView2 的异常可能来自另一个 realm）', async () => {
    const crossRealm = { name: 'AbortError', message: 'cancelled' } // 连 Error 都不是
    const r = recorder({
      picker: (async () => {
        throw crossRealm
      }) as unknown as SavePorts['picker'],
    })
    await expect(saveTextFile(NAME, MIME, TEXT, r.ports)).resolves.toEqual({ outcome: 'cancelled' })
    expect(r.downloads).toEqual([])
    expect(isUserCancel(crossRealm)).toBe(true)
    expect(isUserCancel(new Error('NotAllowedError'))).toBe(false)
    expect(isUserCancel('AbortError')).toBe(false)
    expect(isUserCancel(null)).toBe(false)
  })

  it('picker 抛非 AbortError（权限/实现差异）→ 落下载兜底并只报 requested', async () => {
    const r = recorder({
      picker: (async () => {
        throw Object.assign(new Error('The request is not allowed'), { name: 'NotAllowedError' })
      }) as unknown as SavePorts['picker'],
    })
    await expect(saveTextFile(NAME, MIME, TEXT, r.ports)).resolves.toEqual({ outcome: 'requested', fileName: NAME })
    expect(r.downloads).toEqual([NAME])
  })

  it('没有 picker（浏览器模式 / 老内核）→ requested，绝不说 saved', async () => {
    for (const picker of [undefined, null, 'not-a-function' as unknown as SavePorts['picker']]) {
      const r = recorder({ picker })
      await expect(saveTextFile(NAME, MIME, TEXT, r.ports)).resolves.toEqual({ outcome: 'requested', fileName: NAME })
      expect(r.downloads).toEqual([NAME])
    }
  })

  it('createWritable / write / close 任一失败 → 不冒充 saved，改走下载并报 requested', async () => {
    const boom = (): Promise<never> =>
      Promise.reject(Object.assign(new Error('disk full'), { name: 'QuotaExceededError' }))
    const cases = [
      { createWritable: () => boom() },
      { createWritable: async () => ({ write: () => boom(), close: async () => {} }) },
      { createWritable: async () => ({ write: async () => {}, close: () => boom() }) },
    ]
    for (const handle of cases) {
      const r = recorder({ picker: async () => handle as never })
      await expect(saveTextFile(NAME, MIME, TEXT, r.ports)).resolves.toEqual({ outcome: 'requested', fileName: NAME })
      expect(r.downloads).toEqual([NAME])
    }
  })

  it('写入阶段才取消（拔盘/Esc 落在 write 之后）→ cancelled，且不发第二条下载', async () => {
    const r = recorder({
      picker: async () => ({
        createWritable: async () => ({
          write: async () => {},
          close: (async () => {
            throw abortError()
          }) as () => Promise<void>,
        }),
      }),
    })
    await expect(saveTextFile(NAME, MIME, TEXT, r.ports)).resolves.toEqual({ outcome: 'cancelled' })
    expect(r.downloads).toEqual([])
  })

  it('下载兜底自己抛错（无 document 等）→ 异常原样上抛，不吞成任何"成功"态', async () => {
    const ports: SavePorts = {
      download: () => {
        throw new Error('没有 document')
      },
    }
    await expect(saveTextFile(NAME, MIME, TEXT, ports)).rejects.toThrow('没有 document')
  })
})

describe('saveOutcomeText —— 文案不许越过判定', () => {
  it('saved 才说「已保存」', () => {
    expect(saveOutcomeText({ outcome: 'saved', fileName: NAME })).toBe(`已保存 ${NAME}`)
    expect(saveOutcomeText({ outcome: 'saved' })).toBe('已保存文件')
  })

  it('cancelled 静默（null）：用户自己按的取消不需要一句话，更不算成功', () => {
    expect(saveOutcomeText({ outcome: 'cancelled' })).toBeNull()
  })

  it('requested 只报「已触发下载，请在浏览器下载列表确认保存位置」，整条文案不出现「已保存」', () => {
    const text = saveOutcomeText({ outcome: 'requested', fileName: NAME }) ?? ''
    expect(text).toContain('已触发下载，请在浏览器下载列表确认保存位置')
    expect(text).toContain(NAME)
    expect(text).toContain('确认')
    expect(text).not.toContain('已保存')
  })

  it('三态文案互不重叠：只有 saved 那条含「已保存」（导出调用方据此决定是否关对话框）', () => {
    const outcomes: SaveResult[] = [{ outcome: 'saved', fileName: NAME }, { outcome: 'cancelled' }, { outcome: 'requested', fileName: NAME }]
    const claiming = outcomes.filter((result) => (saveOutcomeText(result) ?? '').includes('已保存'))
    expect(claiming).toEqual([{ outcome: 'saved', fileName: NAME }])
  })
})

describe('saveBinaryFile —— 完整 .lotp 密文快照', () => {
  // 自造字节：前五个是 LOTP1 魔数，其余随意。不是任何真实库、也不含任何凭据。
  const BYTES = new Uint8Array([76, 79, 84, 80, 49, 0, 1, 2, 255])
  const MIME = 'application/octet-stream'
  const NAME = 'localotp-backup-2026-11-25.lotp'

  it('picker 成功 → saved，写的是 bytes 而不是文本，且不碰下载兜底', async () => {
    const write = vi.fn()
    const close = vi.fn()
    const r = recorder({
      picker: async () => ({ name: NAME, createWritable: async () => ({ write, close }) }),
    })
    await expect(saveBinaryFile(NAME, MIME, BYTES, r.ports)).resolves.toEqual({ outcome: 'saved', fileName: NAME })
    expect(write).toHaveBeenCalledWith({ bytes: BYTES, mime: MIME })
    expect(close).toHaveBeenCalledTimes(1)
    expect(r.downloads).toEqual([])
  })

  it('没有 picker（下载兜底）→ requested，且兜底收到的是同一份字节', async () => {
    const seen: unknown[] = []
    const ports: SavePorts = { download: (_n, _m, data) => { seen.push(data) } }
    await expect(saveBinaryFile(NAME, MIME, BYTES, ports)).resolves.toEqual({ outcome: 'requested', fileName: NAME })
    expect(seen[0]).toBe(BYTES)
  })

  it('用户取消 → cancelled：既不写文件也不触发下载，绝不谎报已备份', async () => {
    const r = recorder({ picker: async () => { throw abortError() } })
    await expect(saveBinaryFile(NAME, MIME, BYTES, r.ports)).resolves.toEqual({ outcome: 'cancelled' })
    expect(r.downloads).toEqual([])
    expect(saveOutcomeText({ outcome: 'cancelled' })).toBeNull()
  })
})
