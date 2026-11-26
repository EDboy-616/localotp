/**
 * 原生 <input type=file> 选择器的公共脚手架（WebView2 = Chromium 内核）。
 *
 * 导入文件与恢复备份共用同一段生命周期：
 * 隐形 input → gate.enter → change/cancel 兑现 → 必然 exit（settled 防重入，反复 exit
 * 会把别的对话框的抑制一起撤掉）→ input.remove()。click() 若同步抛错，change/cancel
 * 永远不会来，闸门会悬在半开、失焦锁被永久抑制 —— 比「选不了文件」糟得多 ——
 * 所以这里兜底兑现一次把 enter/exit 收平。
 *
 * 闸门实例由调用方注入（app.ts 持有全局唯一一枚，与保存对话框 / withModalGate 共用
 * 同一个计数器），本模块不自建 gate，避免两处计数交错。
 */

export type NativePick =
  | { ok: true; files: File[] }
  | { ok: false; error: string | null }

type ImportFileContent =
  | { kind: 'image' | 'backup' | 'unknown' }
  | { kind: 'aegis' | 'migration'; text: string }

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const JPEG_MAGIC = [0xff, 0xd8, 0xff]
const BACKUP_MAGIC = [0x4c, 0x4f, 0x54, 0x50, 0x31] // LOTP1

/** 二进制按文件签名分流。文本后缀只在内容无法识别时帮助选解析器，是否有效仍由解析器校验。 */
export function detectImportFile(name: string, bytes: Uint8Array): ImportFileContent {
  const hasMagic = (magic: number[]) => magic.every((byte, index) => bytes[index] === byte)
  if (hasMagic(PNG_MAGIC) || hasMagic(JPEG_MAGIC)) return { kind: 'image' }
  if (hasMagic(BACKUP_MAGIC) || /\.lotp$/i.test(name)) return { kind: 'backup' }

  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return { kind: 'unknown' }
  }

  if (text.trimStart().startsWith('{')) return { kind: 'aegis', text }
  if (/^\s*otpauth-migration:\/\//im.test(text)) return { kind: 'migration', text }
  if (/\.json$/i.test(name)) return { kind: 'aegis', text }
  if (/\.txt$/i.test(name)) return { kind: 'migration', text }
  return { kind: 'unknown' }
}

/**
 * 弹原生文件选择框。error 为 null = 用户取消（Esc / 直接关框 / 没选到文件）；
 * 非 null 只可能来自 click() 同步抛错（几乎不发生，发生时 gates 已收平）。
 */
export function pickFilesNative(
  gate: { enter(): void; exit(): void },
  accept: string,
  multiple: boolean,
): Promise<NativePick> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = accept
    if (multiple) input.multiple = true
    input.style.display = 'none'
    let settled = false
    gate.enter()
    const finish = (r: NativePick): void => {
      if (settled) return
      settled = true
      gate.exit()
      input.remove()
      resolve(r)
    }
    input.addEventListener('change', () => {
      const files = [...(input.files ?? [])]
      if (files.length === 0) return finish({ ok: false, error: null })
      finish({ ok: true, files: multiple ? files : files.slice(0, 1) })
    })
    // Chromium 113+ 支持 cancel 事件；用户按 Esc 取消时兑现 Promise
    input.addEventListener('cancel', () => finish({ ok: false, error: null }))
    document.body.appendChild(input)
    try {
      input.click()
    } catch (err) {
      finish({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })
}
