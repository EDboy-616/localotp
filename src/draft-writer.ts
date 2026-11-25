import type { AccountDraft } from './core/schema.js'

/** 快速输入只写最新一版。失败保留待写内容，可在下一次输入、确认或退出时重试。 */
export function createDraftWriter(
  write: (draft: AccountDraft | null) => Promise<boolean>,
  notify: (state: 'saving' | 'saved' | 'failed') => void,
) {
  let pending: { value: AccountDraft | null } | undefined
  let running: Promise<boolean> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function flush(): Promise<boolean> {
    clearTimeout(timer)
    if (running) return running
    if (!pending) return Promise.resolve(true)
    running = Promise.resolve().then(async () => {
      try {
        while (pending) {
          const current: { value: AccountDraft | null } = pending
          if (!await write(current.value)) {
            notify('failed')
            return false
          }
          if (pending === current) pending = undefined
        }
        notify('saved')
        return true
      } catch {
        notify('failed')
        return false
      } finally {
        running = undefined
      }
    })
    return running
  }

  return {
    flush,
    dirty: () => !!pending,
    update(value: AccountDraft | null) {
      pending = { value }
      notify('saving')
      clearTimeout(timer)
      timer = setTimeout(() => { void flush() }, 180)
    },
  }
}
