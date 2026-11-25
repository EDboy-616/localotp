/**
 * 读库时「可观测降级」的盒子 —— 纯函数，给 vitest 留缝（同 `src/persist-busy.ts`、
 * `src/autostart.ts`、`src/system-modal.ts` 的做法）。
 *
 * 为什么需要这么一小块：`src/core/schema.ts` 的 validatePayload 在**便利字段**坏掉时按两级口径
 * 就地丢弃（条目坏了仍整库拒绝，绝不静默丢种子），并在 `ok` 支带出一条固定 notice。但 core 不许碰
 * 平台与 UI，而 notice 只在「读盘」这条路上才有意义 —— 写侧的候选都是应用自己构造的。
 * 于是 core 与 UI 之间需要唯一的接缝：`src/platform.ts` 的读路径往里 push，`src/app.ts` 在每次
 * 「刚从盘上拿到负载」时 take 走并只走非阻塞 toast（铁律③：出码路径不弹阻塞框）。
 *
 * 语义是 **append + 取走即清**，不是「记住最后一次」：脏读之后紧接一次干净读，前一条丢弃仍然必须
 * 送达用户 —— 用覆盖式赋值会让「你的一段输入被清掉了」这件事悄悄消失。
 *
 * notice 文案由 schema.ts 保证不含字段名、值与长度（铁律②：草稿里的 secret / recoveryCodes
 * 可能就是凭据本体）。本模块只搬运字符串，不做任何拼接或解释。
 */
let pending: string[] = []

/** 收下一次读库产生的降级提示；空数组什么都不做（不会留下可被误读的空位）。 */
export function pushLoadNotices(items: readonly string[]): void {
  if (items.length > 0) pending.push(...items)
}

/** 取走并清空 —— 同一条提示不会因为在它之后又读了库而重复轰炸。 */
export function takeLoadNotices(): string[] {
  const out = pending
  pending = []
  return out
}
