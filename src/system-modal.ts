/**
 * 「系统模态框期间抑制失焦锁」的判定内核（纯状态机，无 DOM —— 给 vitest 留缝）。
 *
 * 问题现场：导出走 `showSaveFilePicker`、导入走 `<input type=file>`，两者都是**操作系统**
 * 的前台对话框。窗口被它抢走焦点 → `window` 收到 `blur` → 旧的失焦锁条件
 * （`src/app.ts` 的 lockOnBlur）照着「用户切走了」把库锁了。用户在系统对话框里挑文件
 * 根本不是切走，锁屏却把 `model.payload` 清空：轻则导出中途断掉，重则用户挑完文件名
 * 迎面撞解锁屏，误以为程序把他踢出来。
 *
 * 口径（本轮收口的两点）：
 *  · 对话框在前台期间，blur / visibilitychange 都不触发失焦锁；
 *  · 闸门必须成对撤销（app.ts 侧用 try/finally），**绝不把用户真的开着的 lockOnBlur
 *    顺手关掉** —— 这里只抑制「这一次」的失焦，不改设置、不写库。
 *
 * 为什么不补锁：对话框关闭时焦点通常已回到本窗口（随后是 focus 事件），此时补一次
 * doLock 会在用户刚导完备份的瞬间把他踢到解锁屏；真的切走则由下一次真实 blur 正常锁。
 * 空闲锁（autoLockSeconds）不受这里影响，闸门撤销时只做一次活动记账（app.ts 侧）。
 */
export type ModalLockGate = {
  /** 系统对话框打开（可重入计数） */
  enter(): void
  /** 系统对话框关闭 / 取消 / 抛异常：必须调用，通常在 finally 里 */
  exit(): void
  /** 当前是否有系统对话框在前台 */
  isOpen(): boolean
  /**
   * 收到 blur / visibilitychange=hidden：该不该执行失焦锁。
   * 期间失焦属于系统对话框 → 返回 false 并记一笔（抑制不静默，计数可用于诊断）。
   */
  shouldLockOnBlur(): boolean
  /** 被抑制掉的失焦次数（只增不减，诊断/测试用） */
  suppressedCount(): number
}

export function createModalLockGate(): ModalLockGate {
  let depth = 0
  let suppressed = 0
  return {
    enter(): void {
      depth += 1
    },
    exit(): void {
      // 钳到 0：重复 exit（change 与 cancel 都兑现过一次）不该把闸门变成「负数 = 永远打开」
      depth = depth > 0 ? depth - 1 : 0
    },
    isOpen(): boolean {
      return depth > 0
    },
    shouldLockOnBlur(): boolean {
      if (depth > 0) {
        suppressed += 1
        return false
      }
      return true
    },
    suppressedCount(): number {
      return suppressed
    },
  }
}
