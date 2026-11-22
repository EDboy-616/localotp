/**
 * 二维码识别 —— zxing-wasm 解码通道（UI 层，与 src/qr.ts 同位：不在 core/，不进 Rust 依赖图）。
 *
 * 「识别永不联网」的硬保障（本文件存在的理由）：
 * - zxing-wasm 默认经 Emscripten 的 locateFile 从 jsDelivr CDN 拉 wasm（官方 README
 *   「Serving via Web or CDN」口径）。这里改用 README 同节的方案 2 `Module.wasmBinary`：
 *   wasm 资源由 vite 的 `?url` 导入打进本地产物（build → dist/assets/，dev → vite 同源服务），
 *   fetch 是同源请求；tauri.conf.json 的 CSP connect-src 只有 'self' ipc: http://ipc.localhost，
 *   就算误配了远程地址也发不出去。
 * - 喂给 wasm 之前对资源做 SHA-256 校验（对比包导出的 ZXING_WASM_SHA256 常量）：npm 安装
 *   是信任根，这一步防的是资源损坏 / 版本错配（比如包与 wasm 被分开升级），不防 npm
 *   供应链本身 —— 与 esbuild 的 allowBuilds 同一信任层级。
 * - 全部识别在本地 WebAssembly 里跑，不出网、不回传 —— 与出码路径同一立场。
 *
 * 边界纪律：
 * - 本文件允许用 Web 平台 API（fetch / crypto.subtle），但不 import @tauri-apps/*；
 *   core 纯净铁律不破（识别的路由逻辑在 src/core/qrimport.ts，这里只是「字节 → 文本」的
 *   wasm 装配与调用）。
 * - wasm 字节来源经 QrDecodeDeps 注入：生产 = 同源 fetch；vitest = node:fs 读包内资源，
 *   不走 fetch（node 的 fetch 不吃 file:// ）。
 * - 单张图片失败不拖垮整批：每张独立 try，错误以单文件 outcome 诚实带出。
 */

import { prepareZXingModule, readBarcodes, ZXING_WASM_SHA256, type ReaderOptions } from 'zxing-wasm/reader'
// vite 专属：把包内 .wasm 变成本地资源 URL（build 进 dist/assets/，dev 由 vite 服务）。
import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url'

/** 一次解码的 ReaderOptions：只收 QR 码（其它码制不在导入语义里），tryHarder 开着换识别率。 */
const READER_OPTIONS: ReaderOptions = { formats: ['QRCode'], tryHarder: true }

/** 每张图片的识别结果：texts 按图中出现顺序；error 非空表示该图读不出来（不是「没有 QR」）。 */
export interface QrImageOutcome {
  name: string
  texts: string[]
  error: string | null
}

/** wasm 字节来源（注入点：vitest 用 node:fs 读包内资源；生产用同源 fetch）。 */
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

/**
 * 装配解码器（幂等）：载入 wasm → SHA-256 校验 → 以 wasmBinary 注入。
 * 失败不缓存（下次调用重试），错误原样上抛给调用方做通道级报错。
 */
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

/**
 * 多图解码：每张图独立解，返回顺序与输入一致。
 * - 图片字节直接喂 wasm（内置图像解码走 stb_image 一族：PNG / JPEG / BMP / GIF 等；
 *   **WebP 不在其列** —— 选择器只放行 .png/.jpg/.jpeg，不假装支持）。
 * - 「读不出图」readBarcodes 不抛异常，而是返回 isValid:false 的结果 —— 在这里转成
 *   单文件 error 并翻译成人话；「图读出来了但没有 QR」是 error:null + texts:[]。
 */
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
