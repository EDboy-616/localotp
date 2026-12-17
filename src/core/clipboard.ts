export interface CopyResult {
  ok: boolean
  cleared: boolean
  error?: string

  fellBack: boolean
}

interface ClipboardLike {
  writeText?: (text: string) => Promise<void>
  readText?: () => Promise<string>
}

function clipboardOf(): ClipboardLike | undefined {
  return (globalThis.navigator as { clipboard?: ClipboardLike } | undefined)?.clipboard
}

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

  const revision = ++clipboardRevision
  if (clearAfterMs <= 0) return { ok: true, cleared: false, fellBack }

  const timer = wait(clearAfterMs).then(async () => {
    if (revision !== clipboardRevision) return false
    try {

      let stillOurs = true
      if (clip?.readText) {
        try {
          stillOurs = (await clip.readText()) === code
        } catch {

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
