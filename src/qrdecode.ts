import { prepareZXingModule, readBarcodes, ZXING_WASM_SHA256, type ReaderOptions } from 'zxing-wasm/reader'

import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url'

const READER_OPTIONS: ReaderOptions = { formats: ['QRCode'], tryHarder: true }

export interface QrImageOutcome {
  name: string
  texts: string[]
  error: string | null
}

export interface QrDecodeDeps {
  loadWasmBinary(): Promise<ArrayBuffer>
}

const defaultDeps: QrDecodeDeps = {
  async loadWasmBinary() {
    const res = await fetch(wasmUrl)
    if (!res.ok) throw new Error(`二维码识别资源加载失败：HTTP ${res.status}`)
    return res.arrayBuffer()
  },
}

let preparePromise: Promise<void> | null = null

export async function ensureQrDecoder(deps: QrDecodeDeps = defaultDeps): Promise<void> {
  preparePromise ??= (async () => {
    const binary = await deps.loadWasmBinary()
    const digest = await crypto.subtle.digest('SHA-256', binary)
    const got = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
    if (got !== ZXING_WASM_SHA256) {
      throw new Error('二维码识别资源校验失败（SHA-256 与包声明不一致），识别通道拒绝工作')
    }
    prepareZXingModule({ overrides: { wasmBinary: binary } })
  })()
  try {
    await preparePromise
  } catch (err) {
    preparePromise = null
    throw err
  }
}

export async function decodeQrImages(
  images: readonly { name: string; bytes: ArrayBuffer }[],
  deps: QrDecodeDeps = defaultDeps,
): Promise<QrImageOutcome[]> {
  await ensureQrDecoder(deps)
  return Promise.all(
    images.map(async (img): Promise<QrImageOutcome> => {
      try {
        const results = await readBarcodes(img.bytes, READER_OPTIONS)
        const texts = results.filter((r) => r.isValid && r.text !== '').map((r) => r.text)
        if (texts.length === 0 && results.some((r) => !r.isValid)) {
          const raw = results.find((r) => !r.isValid)?.error ?? ''
          const why = /failed to load image/i.test(raw) ? '不是可识别的图片（PNG / JPG），或文件已损坏' : raw
          return { name: img.name, texts, error: why === '' ? '读不出图片内容' : `读不出图片内容：${why}` }
        }
        return { name: img.name, texts, error: null }
      } catch (err) {
        return { name: img.name, texts: [], error: err instanceof Error ? err.message : String(err) }
      }
    }),
  )
}
