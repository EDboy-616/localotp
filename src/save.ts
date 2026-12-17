export type SaveOutcome = 'saved' | 'cancelled' | 'requested'

export type SaveResult =
  | { outcome: 'saved'; fileName?: string }
  | { outcome: 'cancelled' }
  | { outcome: 'requested'; fileName: string }

export type SavePayload = {

  readonly text?: string
  readonly bytes?: Uint8Array
  readonly mime: string
}

export type SaveWritable = {
  write(payload: SavePayload): Promise<void>
  close(): Promise<void>
}

export type SaveFileHandle = {
  readonly name?: string
  createWritable(): Promise<SaveWritable>
}

export type SavePickerOptions = {
  suggestedName: string
  types: { description: string; accept: Record<string, string[]> }[]
}

export type SavePorts = {

  picker?: ((options: SavePickerOptions) => Promise<SaveFileHandle>) | null

  download: (name: string, mime: string, data: string | Uint8Array) => void
}

export function isUserCancel(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  return (err as { name?: unknown }).name === 'AbortError'
}

async function saveAny(name: string, mime: string, payload: SavePayload, ports: SavePorts): Promise<SaveResult> {
  const picker = typeof ports.picker === 'function' ? ports.picker : null
  if (picker) {
    const ext = name.slice(name.lastIndexOf('.') + 1)
    let handle: SaveFileHandle | null = null
    try {
      handle = await picker({
        suggestedName: name,
        types: [{ description: ext.toUpperCase(), accept: { [mime]: [`.${ext}`] } }],
      })
    } catch (err) {

      if (isUserCancel(err)) return { outcome: 'cancelled' }
    }
    if (handle) {
      try {
        const stream = await handle.createWritable()
        await stream.write(payload)
        await stream.close()
        return handle.name ? { outcome: 'saved', fileName: handle.name } : { outcome: 'saved' }
      } catch (err) {

        if (isUserCancel(err)) return { outcome: 'cancelled' }

      }
    }
  }
  ports.download(name, mime, payload.bytes ?? payload.text ?? '')
  return { outcome: 'requested', fileName: name }
}

export async function saveTextFile(name: string, mime: string, text: string, ports: SavePorts): Promise<SaveResult> {
  return saveAny(name, mime, { text, mime }, ports)
}

export async function saveBinaryFile(name: string, mime: string, bytes: Uint8Array, ports: SavePorts): Promise<SaveResult> {
  return saveAny(name, mime, { bytes, mime }, ports)
}

export function saveOutcomeText(result: SaveResult): string | null {
  switch (result.outcome) {
    case 'saved':
      return result.fileName ? `已保存 ${result.fileName}` : '已保存文件'
    case 'cancelled':
      return null
    case 'requested':
      return `已触发下载，请在浏览器下载列表确认保存位置：${result.fileName}（这条通道确认不了是否落盘，请用「导入」或目标目录再验一次）`
  }
}
