import type { AccountDraft } from './core/schema.js'

export type DraftWriteResult = 'saved' | 'busy' | 'failed'

export type DraftWriterState = 'saving' | 'saved' | 'retrying' | 'failed'

export interface DraftWriterOptions {

  retryDelayMs?: number

  maxRetries?: number
}

export function createDraftWriter(
  write: (draft: AccountDraft | null) => Promise<DraftWriteResult>,
  notify: (state: DraftWriterState) => void,
  opts: DraftWriterOptions = {},
) {
  const retryDelayMs = opts.retryDelayMs ?? 300
  const maxRetries = opts.maxRetries ?? 3

  let pending: { value: AccountDraft | null } | undefined
  let running: Promise<boolean> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryResolve: (() => void) | undefined

  let generation = 0

  function awaitRetry(): Promise<void> {
    return new Promise((resolve) => {
      retryResolve = () => {
        retryResolve = undefined
        resolve()
      }
      retryTimer = setTimeout(() => {
        retryTimer = undefined
        retryResolve = undefined
        resolve()
      }, retryDelayMs)
    })
  }

  async function loop(myGen: number): Promise<boolean> {
    let busyLeft = maxRetries
    try {
      while (pending) {

        if (myGen !== generation) return true
        const current = pending
        const outcome = await write(current.value)
        if (myGen !== generation) return true
        if (outcome === 'saved') {
          busyLeft = maxRetries
          if (pending === current) pending = undefined
          continue
        }
        if (outcome === 'busy' && busyLeft > 0) {
          busyLeft -= 1
          notify('retrying')
          await awaitRetry()
          continue
        }
        notify('failed')
        return false
      }
      if (myGen === generation) notify('saved')
      return true
    } catch {
      if (myGen === generation) notify('failed')
      return false
    } finally {
      if (myGen === generation) running = undefined
    }
  }

  function flush(): Promise<boolean> {
    clearTimeout(timer)
    if (running) return running
    if (!pending) return Promise.resolve(true)
    const myGen = generation
    running = Promise.resolve().then(() => loop(myGen))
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

    discard() {
      generation += 1
      pending = undefined
      clearTimeout(timer)
      timer = undefined
      clearTimeout(retryTimer)
      retryTimer = undefined
      retryResolve?.()
      running = undefined
    },
  }
}
