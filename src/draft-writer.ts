import type { AccountDraft } from './core/schema.js'

/**
 * 一次草稿落库的结果。**「忙」与「失败」必须分开**（这是本模块存在的主要理由）：
 * - `'saved'` —— 已经交给存储；
 * - `'busy'` —— 本机此刻另有一条写在跑 / 在改主口令 / 在恢复快照（分类见 `src/persist-busy.ts`）。
 *   这是**会自己过去**的状态：把它报成失败，用户看到的就是「保存失败，请重试」，而 `src/app.ts` 的
 *   `#draft-lock-pending` 模态还会因此把空闲/失焦/托盘三条上锁路全变成 no-op；
 * - `'failed'` —— 真失败（写盘抛错、会话已被替换、没有可写的负载），保留待写内容，让用户重试或丢弃。
 */
export type DraftWriteResult = 'saved' | 'busy' | 'failed'

/** 草稿状态行能显示的四种口径（`'retrying'` 只属于忙，不谎报失败）。 */
export type DraftWriterState = 'saving' | 'saved' | 'retrying' | 'failed'

export interface DraftWriterOptions {
  /** `'busy'` 之后自动重试的间隔，毫秒。默认 300ms：打满 3 次也只多花 0.9s，落在真窗口脚本现有的
   * 12s / 15s / 60s 等待之内（tools/smoke.ps1:357/:368/:359，本轮实读），不会把哪一段等穿。 */
  retryDelayMs?: number
  /** `'busy'` 的自动重试次数上限；打满才降级成 `'failed'`（保留 pending 与手动重试入口）。 */
  maxRetries?: number
}

/**
 * 快速输入只写最新一版。忙自动短延迟重试；失败保留待写内容，可在下一次输入、确认或退出时重试。
 *
 * **两条 timer 必须分家**（回归用例在 `tests/draft-writer.test.ts` 的「timer 分家」那条）：
 * `timer` 是 180ms 输入防抖，`update`/`flush` 都会清它；`retryTimer` 是忙状态的等待，只有
 * `awaitRetry` 与 `discard()` 能碰。若共用一条，忙等期间来一次按键（录入表单每个 input 事件都调
 * `update`）或点「重试保存并上锁」（先 `flush`）就会把睡眠吞掉 —— 睡眠的 Promise 永不 settle ⇒
 * `running` 永不落定 ⇒ 之后每次 `flush` 命中 `if (running) return running` 拿到同一具死 Promise，
 * 上锁模态重新挂住；而退出流程正是 `await flushAccountDraft()`，Rust 侧的退出闸门没有超时
 * （只在 JS 显式调 finish/cancel 时才推进）⇒ 应用退不出去。
 */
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
  /**
   * 代数：`discard()` 递增它，让在途的旧循环认出自己已经作废 —— 不 notify（晚到的成功会把状态行
   * 从「草稿已丢弃」改回「已保存」），也不清 `running`（那时它可能已经是新一轮的 Promise）。
   */
  let generation = 0

  /** 忙状态的短延迟；可被 `discard()` 立即放行，不让上锁等满一轮预算。 */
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
        // 被 discard() 打断 ⇒ 这份输入已被用户放弃、pending 也清了。对上锁/退出流程来说
        // 「没有待存内容」就是可以放行 —— 与 flush 的不变量一致：true ⇔ dirty() 为假。
        // 成败都不再 notify：状态行归新一轮（或丢弃后的界面）说了算。
        if (myGen !== generation) return true
        const current = pending
        const outcome = await write(current.value)
        if (myGen !== generation) return true
        if (outcome === 'saved') {
          busyLeft = maxRetries // 预算按「这一版草稿」计，写成功过的值不再占用重试额度
          if (pending === current) pending = undefined
          continue
        }
        if (outcome === 'busy' && busyLeft > 0) {
          busyLeft -= 1
          notify('retrying')
          await awaitRetry()
          continue // 回到循环顶取**最新**的 pending，不拿睡眠前的旧值再写一遍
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
    clearTimeout(timer) // 只清输入防抖；retryTimer 有它自己的主人
    if (running) return running
    if (!pending) return Promise.resolve(true)
    const myGen = generation
    running = Promise.resolve().then(() => loop(myGen))
    return running
  }

  return {
    flush,
    /** 红线判据：`#draft-lock-pending` 的进入条件读的就是它 —— 没有待存草稿时三条上锁路一字不变。 */
    dirty: () => !!pending,
    update(value: AccountDraft | null) {
      pending = { value }
      notify('saving')
      clearTimeout(timer)
      timer = setTimeout(() => { void flush() }, 180)
    },
    /**
     * 放弃待存草稿（`#draft-lock-pending` 的逃生口）。语义是一整套，少一条都留雷：
     * 递增代数让在途循环作废 → 清 pending（`dirty()` 落假，模态的进入条件随之解除）→ 清输入防抖 →
     * 清掉忙等待并用 `retryResolve?.()` 当场放行正在睡眠的循环 → 清 `running`。
     * 最后一条最要紧：若只清 pending 不清 running，丢弃后的 `flush` 会拿到那具旧 Promise（它被代数守卫
     * 直接放行），于是之后的草稿静默永不落盘。
     */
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
