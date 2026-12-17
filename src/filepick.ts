export type NativePick =
  | { ok: true; files: File[] }
  | { ok: false; error: string | null }

type ImportFileContent =
  | { kind: 'image' | 'backup' | 'unknown' }
  | { kind: 'aegis' | 'migration'; text: string }

const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const JPEG_MAGIC = [0xff, 0xd8, 0xff]
const BACKUP_MAGIC = [0x4c, 0x4f, 0x54, 0x50, 0x31]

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

    input.addEventListener('cancel', () => finish({ ok: false, error: null }))
    document.body.appendChild(input)
    try {
      input.click()
    } catch (err) {
      finish({ ok: false, error: err instanceof Error ? err.message : String(err) })
    }
  })
}
