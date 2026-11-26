/**
 * 导出落盘的判定内核（纯函数、依赖全注入 —— v1.1 桌面风险收口）。
 *
 * 为什么单独立一个文件：`src/app.ts` 里的 `saveTextFile` 直接摸 `window` / `Blob` /
 * `URL.createObjectURL` / `<a download>`，而 vitest 跑在 node 环境（vite.config.ts:33-35
 * 的 environment:'node'，测试也不许 import app.ts），于是「picker 抛错时到底报什么」这条
 * 最该有测试的路径一直只能靠真窗口脚本 `tools/io-check.ps1` 的桩去间接证明 —— 而那个桩
 * 只覆盖成功写入一条分支。抽到这里之后 AbortError / write-close 失败 / 无 picker 三种
 * 形态都有纯单测（tests/save.test.ts）。app.ts 只做平台适配：把这里的端口接到真实 DOM。
 *
 * 诚实性口径（本轮实锤的 high 风险项）：**只有原生保存框写成功才说「已保存」**。
 * `a.click()` 走的浏览器下载通道既指定不了目录、也感知不到取消或被拦截，所以它只能报
 * 「已触发下载」，绝不冒充落盘确认；三个导出调用方据此决定是否收起对话框。
 */

/** 三态：落盘已确认 / 用户取消 / 请求已发出但无从确认。 */
export type SaveOutcome = 'saved' | 'cancelled' | 'requested'

export type SaveResult =
  | { outcome: 'saved'; fileName?: string }
  | { outcome: 'cancelled' }
  | { outcome: 'requested'; fileName: string }

/** 交给可写流的内容载体。真实实现由平台层包成 Blob，本模块不碰任何 DOM 构造器。 */
export type SavePayload = {
  /** 文本导出走 text；二进制导出（完整 .lotp 密文快照）走 bytes。二者必居其一。 */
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
  /** 原生保存框（window.showSaveFilePicker）。缺失 / 非函数 = 该环境没有这条通道。 */
  picker?: ((options: SavePickerOptions) => Promise<SaveFileHandle>) | null
  /** 兜底下载通道（Blob + a[download]）：由平台层实现，本模块只负责调用它 */
  download: (name: string, mime: string, data: string | Uint8Array) => void
}

/**
 * 用户取消的判据。规范里 showSaveFilePicker 取消时抛的是 `AbortError`；这里按 `name`
 * 鸭子类型判定，不用 `instanceof DOMException` —— WebView2 的对话框错误可能来自另一个
 * realm，instanceof 会漏判，而漏判的代价是把「用户按了取消」报成「已保存」。
 */
export function isUserCancel(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false
  return (err as { name?: unknown }).name === 'AbortError'
}

/**
 * 把文本交给用户选定的文件；没有原生保存框时退到下载通道。
 *
 * @returns `'saved'` 只在 picker 走到 close() 成功之后给出；`'cancelled'` = 用户取消；
 *          `'requested'` = 走的是下载兜底（没有 picker，或 picker 抛了非取消异常），
 *          这条通道确认不了落盘，调用方**不许**说「已保存」。
 */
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
      // 用户取消 → 什么都不写、也不谎报；其余失败（权限、实现差异）落到下载兜底
      if (isUserCancel(err)) return { outcome: 'cancelled' }
    }
    if (handle) {
      try {
        const stream = await handle.createWritable()
        await stream.write(payload)
        await stream.close()
        return handle.name ? { outcome: 'saved', fileName: handle.name } : { outcome: 'saved' }
      } catch (err) {
        // 取消可能落在 createWritable/write/close 任一段（比如目标盘弹出）
        if (isUserCancel(err)) return { outcome: 'cancelled' }
        // 写入中途失败：目标文件可能不完整，再给一条下载兜底，并如实停在「已触发下载」
      }
    }
  }
  ports.download(name, mime, payload.bytes ?? payload.text ?? '')
  return { outcome: 'requested', fileName: name }
}

/** 文本导出（Aegis JSON / 迁移链接 / 明文 JSON）。 */
export async function saveTextFile(name: string, mime: string, text: string, ports: SavePorts): Promise<SaveResult> {
  return saveAny(name, mime, { text, mime }, ports)
}

/** 二进制导出（完整 .lotp 密文快照）：三态与文本完全一致，不许另行谎报「已保存」。 */
export async function saveBinaryFile(name: string, mime: string, bytes: Uint8Array, ports: SavePorts): Promise<SaveResult> {
  return saveAny(name, mime, { bytes, mime }, ports)
}

/**
 * 三态对应的用户文案。`null` = 用户自己取消的，静默（不能把「你按了取消」说成一句话，
 * 更不能说成成功）。文案里绝不允许出现「已保存」字样，除非 outcome 真是 saved。
 */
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
