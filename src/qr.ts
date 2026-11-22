/**
 * 二维码渲染 —— 「Google 迁移链接」导出通道的屏上出码（v1.1 尾账⑤）。
 *
 * 分层：
 *   文本 → qrcode 库做编码数学（分段 / Reed-Solomon 纠错 / 掩码评分）→ 模块位矩阵
 *        → 本文件手绘 SVG 字符串 → percent 编码 → dataURL。
 *   只借库的 `create`（同步、无时钟无随机数）；库的 toDataURL / toCanvas 走 canvas
 *   （平台 API），不碰 —— dataURL 由 SVG 字符串 percent 编码而来
 *   （`data:image/svg+xml,…`，CSP img-src data: 已放行）。
 *
 * 边界纪律（与 src/core 同口径，本文件虽不在 core/ 也照守）：
 * - 纯 TS：不 import 任何平台 API（无 window / document / @tauri-apps/* / localStorage），
 *   绝不发起网络请求，不用时钟与随机数 —— 同输入恒同输出（确定性）。
 * - 非法输入显式抛错（非字符串 / 空串 / 超出 QR 容量），绝不静默返回空图；
 *   报错只说原因，不回显输入内容（内容里就是未加密种子）。
 * - 「该不该显示」的判断不在这里 —— 知悉闸门在 UI 层（src/app.ts）。
 */

import { create } from 'qrcode'

/**
 * 纠错级别 M（约 15% 冗余）：屏上扫码的常规选择；显式写死，不依赖库默认值。
 * 出码内容最大形态受 QR 版本 40 容量约束（约 2.3 KB @ M）—— 超出由 create 抛错，
 * UI 把错误如实亮出来，不静默截断。
 */
const EC_LEVEL = 'M' as const

/** 静区（模块数）：规范建议 ≥ 4，固定 4。 */
const MARGIN = 4

/** 墨色：晨光纸白主题的正文墨 --text。 */
const INK = '#2b2822'
/** 纸色：固定纯白 —— 深色主题下也保扫描对比度。 */
const PAPER = '#ffffff'

/**
 * 文本 → SVG 字符串。确定性：同输入恒同输出（模块矩阵与绘制都不含随机因素）。
 * 同步函数：编码在 create 里一次完成，绘制只是查表拼 path。
 */
export function qrToSvg(text: string): string {
  let qr: ReturnType<typeof create>
  if (typeof text !== 'string') {
    throw new TypeError('二维码内容必须是字符串')
  }
  if (text.length === 0) {
    throw new Error('二维码内容为空字符串')
  }
  try {
    qr = create(text, { errorCorrectionLevel: EC_LEVEL })
  } catch (err) {
    throw new Error(`二维码编码失败：${err instanceof Error ? err.message : String(err)}`)
  }
  const size = qr.modules.size
  const total = size + MARGIN * 2
  // 每个暗模块一段 1×1 的 path 子路径；几何即内容，输入文本不出现在 SVG 里。
  const parts: string[] = []
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      if (qr.modules.get(row, col) !== 0) parts.push(`M${col + MARGIN} ${row + MARGIN}h1v1h-1z`)
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="${total}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges">` +
    `<rect width="${total}" height="${total}" fill="${PAPER}"/>` +
    `<path fill="${INK}" d="${parts.join('')}"/></svg>`
  )
}

/**
 * 文本 → dataURL（image/svg+xml）。与 qrToSvg 同源：decodeURIComponent 后逐字符等于
 * qrToSvg(text) 的输出。encodeURIComponent 是 ECMAScript 内建，非平台 API。
 */
export function qrToDataUrl(text: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrToSvg(text))}`
}
