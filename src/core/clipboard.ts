/**
 * 剪贴板 —— 复制码之后自动覆盖清除。
 *
 * 两条现实约束：
 * 1. WebView2 在自定义协议下 `navigator.clipboard` 可能不可用或被拒，故保留 execCommand 兜底；
 * 2. 「清除」无法撤回用户此前的剪贴板内容，只能覆盖。故默认 15 秒覆盖为空串，
 *    并允许设置里关掉（clipboardClearMs = 0）。
 */

export interface CopyResult {
  ok: boolean
  cleared: boolean
  error?: string
  /** 是否走了 execCommand 兜底路径。 */
  fellBack: boolean
}

interface ClipboardLike {
  writeText?: (text: string) => Promise<void>
  readText?: () => Promise<string>
}

function clipboardOf(): ClipboardLike | undefined {
  return (globalThis.navigator as { clipboard?: ClipboardLike } | undefined)?.clipboard
}

/** 兜底：临时 textarea + execCommand('copy')。deprecated，但在非安全上下文的 WebView2 里仍有效。 */
function legacyCopy(text: string): boolean {
  const doc = (globalThis as { document?: Document }).document
  if (!doc) return false
  const el = doc.createElement('textarea')
  el.value = text
  el.setAttribute('readonly', '')
  el.style.position = 'fixed'
  el.style.opacity = '0'
  el.style.left = '-9999px'
  doc.body.appendChild(el)
  el.select()
  el.setSelectionRange(0, text.length)
  let ok = false
  try {
    ok = doc.execCommand('copy')
  } catch {
    ok = false
  }
  el.remove()
  return ok
}

let clipboardRevision = 0

export async function copyOneTimeCode(
  code: string,
  opts: { clearAfterMs?: number; wait?: (ms: number) => Promise<void> } = {},
): Promise<CopyResult> {
  const clearAfterMs = opts.clearAfterMs ?? 15_000
  const wait =
    opts.wait ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms)
      }))

  const clip = clipboardOf()
  let fellBack = false
  try {
    if (clip?.writeText) {
      await clip.writeText(code)
    } else {
      fellBack = true
      if (!legacyCopy(code)) return { ok: false, cleared: false, error: '剪贴板不可用', fellBack }
    }
  } catch (err) {
    fellBack = true
    if (!legacyCopy(code)) {
      return { ok: false, cleared: false, error: err instanceof Error ? err.message : String(err), fellBack }
    }
  }

  // 同一内容也可能是用户刚复制的新一份，旧计时器不应缩短它的保留时间。
  const revision = ++clipboardRevision
  if (clearAfterMs <= 0) return { ok: true, cleared: false, fellBack }

  const timer = wait(clearAfterMs).then(async () => {
    if (revision !== clipboardRevision) return false
    try {
      // 能读就只覆盖「仍是我们写入的那串」，避免抹掉用户中途复制的别的东西；
      // 读不了（无权限 / 兜底路径）就无条件覆盖 —— 安全性优先于体贴。
      let stillOurs = true
      if (clip?.readText) {
        try {
          stillOurs = (await clip.readText()) === code
        } catch {
          // readText 在场但被拒（WebView2 的读授权场景）：按「读不了」处理，走无条件覆盖。
          // 不能因为读失败就不覆盖 —— 那会把一次性码留在剪贴板里。
          stillOurs = true
        }
      }
      if (!stillOurs || revision !== clipboardRevision) return false
      if (clip?.writeText) await clip.writeText('')
      else legacyCopy('')
      return true
    } catch {
      return false
    }
  })
  void timer
  return { ok: true, cleared: true, fellBack }
}
