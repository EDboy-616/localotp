import { create } from 'qrcode'

const EC_LEVEL = 'M' as const

const MARGIN = 4

const INK = '#2b2822'

const PAPER = '#ffffff'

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

export function qrToDataUrl(text: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(qrToSvg(text))}`
}
