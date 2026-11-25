/**
 * 设备库强制逃生凭证 —— 判定内核。纯函数，给 vitest 留缝（同 `src/persist-busy.ts`、
 * `src/autostart.ts`、`src/system-modal.ts` 的做法）：闸门本身住在 `src/app.ts`（要弹模态、要走 IPC），
 * 但「什么时候必须拦、拿到什么才算数、该把 model 写成什么、该对用户说什么」必须是可数出来的表。
 *
 * 口径（发起人定死，不再讨论）：**启用免口令的本机库之前，必须先拿到一份带口令的 .lotp 快照**。
 * 用户拒绝 → 留在主口令模式；任何一步取消/失败/被上锁，盘上都不该出现「未备份的免口令库」。
 */

import type { SaveOutcome } from './save.js'

/** 闸门的三种收场。不是 persist 的结果，所以与 `PersistResult` 故意不同名。 */
export type DeviceGateOutcome = 'device-ready' | 'password-mode' | 'nothing-written'

/**
 * 快照落盘的结果。前三个与 `src/save.ts:17` 的 `SaveOutcome` 同形（那里确认不了落盘就只报
 * `'requested'`，这里因此**不把它算成拿到**）；后两个是闸门自己的状态：
 * `'skipped'` = 用户主动选了主口令（口令本身就是逃生凭证，不需要快照），`'error'` = 连字节都没读到。
 */
export type DeviceGateSave = SaveOutcome | 'skipped' | 'error'

export interface DeviceGateContext {
  kind: 'tauri' | 'browser'
  vaultExists: boolean
  protection: 'device' | 'password'
}

/**
 * 只有「桌面壳 + 这台机器还没有库 + 默认走免口令」才拦。
 * 已经建好库的老设备库**不追溯**（不逼用户为既成事实重做一次）；浏览器模式根本没有落盘库；
 * 口令模式的每次打开都要输口令，逃生凭证就是口令本身。
 */
export function needsDeviceVaultGate(c: DeviceGateContext): boolean {
  return c.kind === 'tauri' && !c.vaultExists && c.protection === 'device'
}

export interface DeviceGateInput {
  /** ① 口令库是否建成（建不成 ⇒ 什么都没写）。 */
  initOk: boolean
  /** ②③ 快照落盘到什么程度。 */
  saveOutcome: DeviceGateSave
  /** ④ 是否成功切成免口令（disableAppLock）。 */
  switchOk: boolean
  /** 在途被上锁 / 会话已换代。 */
  sessionLocked: boolean
}

/**
 * 唯一的出口判据：**只有 `initOk && saveOutcome==='saved' && switchOk && !sessionLocked` 才是
 * 'device-ready'**。免口令必须有落盘证据；其余一切（取消、下载兜底未确认、报错、被抢锁、
 * ④ 失败）都落在口令模式，'nothing-written' 只留给「连库都没建起来」。
 */
export function deviceGateOutcome(i: DeviceGateInput): DeviceGateOutcome {
  if (!i.initOk) return 'nothing-written'
  if (i.saveOutcome === 'saved' && i.switchOk && !i.sessionLocked) return 'device-ready'
  return 'password-mode'
}

/**
 * outcome → 该往 model 上写哪两个字段。`'nothing-written'` 返回 null ⇒ 两个都不动
 * （绝不能在建库失败后把 vaultExists 谎报成真，那会让 `creatingDeviceVault` 谓词永久变假）。
 *
 * 注意调用方还要在 ① 成功那一刻就把 `vaultExists=true / protection='password'` 写上 ——
 * 那是防「闸门重弹」的真机制，不靠这个收尾补丁。
 */
export function deviceGateModelPatch(o: DeviceGateOutcome): { vaultExists: boolean; protection: 'device' | 'password' } | null {
  if (o === 'nothing-written') return null
  return { vaultExists: true, protection: o === 'device-ready' ? 'device' : 'password' }
}

/**
 * 对用户说实话的那一句 —— **按「快照是否真的落盘」分叉**，不许笼统说「不确定」，
 * 也不许在已经落盘时说「未能确认备份」这种假警报。口令与种子一律不回显（只提文件名与对错）。
 */
export function deviceGateMessage(i: DeviceGateInput & { fileName?: string; reason?: string }): string {
  const outcome = deviceGateOutcome(i)
  if (outcome === 'device-ready') {
    return `本机库已建立；第一份备份 ${i.fileName ?? '.lotp'} 已导出。换设备时用它 + 刚才的口令恢复。`
  }
  if (outcome === 'nothing-written') {
    return i.reason ? `保管库没建起来，什么都没改。（${i.reason}）` : '保管库没建起来，什么都没改。'
  }
  // password-mode 的三个来源必须分开说，它们的下一步动作不一样
  if (i.saveOutcome === 'skipped') return '这台机器改用主口令保护：每次打开都要输，钥匙一直在你自己手里。'
  if (i.saveOutcome === 'saved') return '快照已落盘，但免口令保护未能开启；解锁后可在设置里再关一次应用锁。'
  return '没拿到落盘的备份，所以这台机器继续用主口令保护，每次打开都要输。'
}

/**
 * 主口令/备份口令的规则 —— 全仓唯一出处（`sheetFirstMaster`、设置里的开关锁与本闸门共用）。
 * 后端 `check_new_password` 按 UTF-16 ≥ 8 再兜一道（src-tauri/crates/lotp-store/src/store.rs:795-800）。
 * 返回错误文案或 null；文案只报长度门槛与对错，绝不带入口令内容。
 */
export function validatePassphrase(master: string, confirm: string): string | null {
  if (master.length < 8) return '主口令至少 8 位。'
  if (master !== confirm) return '两次主口令不一致。'
  return null
}
