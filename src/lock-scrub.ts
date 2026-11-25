/**
 * 上锁时的「擦码」内核 —— 无 DOM 依赖，给 vitest 留缝（同 `src/system-modal.ts`、`src/restore.ts` 一族）。
 *
 * 病根：`showView('locked')` 只把 `#stage` 置 hidden，**不重绘**；`refreshCodes()` 在非 app 视图
 * 直接早退。于是 `#entries` 里上一帧渲染出来的 `[data-code]` 文本节点会带着一个**仍然有效的验证码**
 * 留在隐藏 DOM 里 —— 锁屏挡住了肉眼，没挡住 devtools / 渲染进程内存读取。doLock 因此在落锁屏之前
 * 就地把它擦掉（调用点：`src/app.ts` 的 doLock，紧邻 teardownDialogImmediately）。
 */

/**
 * 遮码态与上锁擦除必须是**同一串**：擦完之后界面看起来就是「已遮住」，不是一种新状态。
 * 提取前这个字面量在 src/app.ts 里内联五处（列表卡、详情、秒级刷新、详情刷新、录入预览）。
 * 注意 `src/app.ts` 里另有 `'•••• •••• …'`（Base32 密钥分组占位）与迁移链接的 `••••（共 N 字符…）`，
 * 那是另一族文案，**不属于本常量**。
 */
export const MASKED_CODE_TEXT = '••• •••'

/**
 * 就地擦除一组码字节点。已经等于遮码串的**不写** —— 与本仓库刷新路径「只在变了时写 DOM」
 * （src/app.ts 的 refreshCodes 就是这么写的）保持同一口径，不制造无谓的 mutation。
 *
 * 形参写成 `{ textContent: string | null }` 而不是 `Pick<HTMLElement,'textContent'>`：
 * TS 5.9 的 lib.dom 把它声明成 accessor（`get textContent(): string` / `set textContent(v: string|null)`），
 * Pick 取到的是 getter 的 `string`，等于偷偷要求「读出来必非 null」，既不准也不给假节点留缝。
 * 真实的 `NodeListOf<HTMLElement>` 照样能传进来（协变）。
 */
export function scrubCodeCells(cells: ArrayLike<{ textContent: string | null }>): void {
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i]
    if (cell && cell.textContent !== MASKED_CODE_TEXT) cell.textContent = MASKED_CODE_TEXT
  }
}

/**
 * 「这一格擦干净了吗」的判据：不含任何数字。写成导出的纯函数，是为了让实现、单测与将来补的
 * 真窗口断言共用同一份 `[0-9]` 口径，不至于一边改成正则、另一边还在比字符串。
 * 节点不存在（null）也算干净。
 */
export function codeCellTextScrubbed(text: string | null): boolean {
  return text === null || !/[0-9]/.test(text)
}
