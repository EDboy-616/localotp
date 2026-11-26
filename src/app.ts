/**
 * 界面层 —— 方向C「大码双栏」。
 *   纸白底、透明分隔双栏、大码与秒数同排、更多菜单收纳次要操作；
 *   条目详情独立模态，备份入口收进设置。
 *
 * 所有算码逻辑都在 `src/core/`，所有落盘与加密都在 `src-tauri/`。这个文件里出现 `secret`
 * 变量的地方只有「解析用户刚输入的内容」与「算码」两处，不做任何持久化。
 *
 * 自动锁的三条触发路径（少一条就是假安全）：空闲超时、窗口失焦、页面被切到后台。
 */

import brandMark from '../src-tauri/icons/128x128.png'
import { copyOneTimeCode, type CopyResult } from './core/clipboard.js'
import {
  EMPTY_CLOCK,
  adjustManual,
  applyProbe,
  describeClock,
  formatCalibratedAgo,
  formatSkew,
  hoursSinceCalibration,
  trustedNowMs,
  type ClockState,
} from './core/clock.js'
import { HOTP_ALGOS, MAX_DIGITS, MIN_DIGITS, type HotpAlgo } from './core/hotp.js'
import { buildOtpauthUri, parseCredentialInput } from './core/otpauth.js'
import {
  DEFAULT_SETTINGS,
  DEFAULT_HOTKEY_ACCELERATOR,
  createEmptyPayload,
  makeEntry,
  matchEntry,
  normalizeRecoveryCodes,
  recoveryCodeCount,
  sortEntries,
  validatePayload,
  type AccountDraft,
  type TotpEntry,
  type VaultPayload,
  type VaultSettings,
} from './core/schema.js'
import { groupCode, periodProgress, secondsRemaining, timeStep, totpAtStep } from './core/totp.js'
import type { VaultStatus } from './core/vault.js'
import { decodeTotpSecret } from './core/base32.js'
import {
  buildAegisDbJson,
  buildAegisPlainFile,
  classifyAegis,
  parseAegisEntries,
  type AegisDbBuild,
  type ImportCandidate,
} from './core/aegis.js'
import {
  decodeMigrationData,
  decodeMigrationUri,
  encodeMigrationUri,
  type MigrationRawEntry,
} from './core/migration.js'
import { migrationCandidates, planImport, type ImportRow } from './core/import.js'
import { needsRecoveryHint, RECOVERY_HINT_TEXT } from './core/recoveryhint.js'
import { candidatesFromQrTexts } from './core/qrimport.js'
import { decodeQrImages, type QrImageOutcome } from './qrdecode.js'
import { claimFirstUseGuide, detectPlatform, type Platform, type ProbeResult, type ShellPrefsView } from './platform.js'
import { qrToDataUrl } from './qr.js'
import { autostartPendingAfter, decideAutostartPush } from './autostart.js'
import { createModalLockGate } from './system-modal.js'
import { pickFilesNative } from './filepick.js'
import { prepareSnapshotRestore } from './restore.js'
import { createDraftWriter } from './draft-writer.js'
import { draftWriteOutcome, persistBlockReason, persistBlockResult, type PersistResult } from './persist-busy.js'
import { MASKED_CODE_TEXT, scrubCodeCells } from './lock-scrub.js'
import { takeLoadNotices } from './load-notices.js'
import {
  deviceGateMessage,
  deviceGateOutcome,
  needsDeviceVaultGate,
  validatePassphrase,
  type DeviceGateInput,
  type DeviceGateOutcome,
} from './device-init-gate.js'
import {
  saveBinaryFile as saveBinaryFileCore,
  saveOutcomeText,
  saveTextFile as saveTextFileCore,
  type SaveFileHandle,
  type SaveResult,
  type SavePayload,
  type SavePickerOptions,
  type SavePorts,
  type SaveWritable,
} from './save.js'

const platform: Platform = detectPlatform()

/** 「主口令只用于派生密钥（…）」的括号内容，boot() 里向后端取；前端不许写死参数。 */
let kdfText = 'scrypt'

// ------------------------------------------------ issuer 显示归一化（仅显示层）

/**
 * 常见 issuer 变体 → 统一显示名（取材自真实站点 QR 抓包口径：Google LLC / github.com /
 * 自托管 GitLab 域名 / 中文云品牌名等）。只作用于「条目卡显示名 + 徽章着色键」，
 * 不写回库、不参与排序与搜索 —— 存储与排序口径仍在 src/core/schema.ts，.lotp 格式不动。
 */
const ISSUER_ALIASES: Record<string, string> = {
  'google llc': 'Google',
  'google inc': 'Google',
  'google.com': 'Google',
  'accounts.google.com': 'Google',
  'github.com': 'GitHub',
  'github inc': 'GitHub',
  'gitlab.com': 'GitLab',
  'microsoft corporation': 'Microsoft',
  'login.microsoftonline.com': 'Microsoft',
  'entra id': 'Microsoft',
  'discord inc': 'Discord',
  'discordapp.com': 'Discord',
  'amazon.com': 'Amazon',
  'amazon web services': 'AWS',
  aws: 'AWS',
  'binance.com': 'Binance',
  'coinbase.com': 'Coinbase',
  'kraken.com': 'Kraken',
  'dropbox.com': 'Dropbox',
  'x corp': 'X',
  twitter: 'X',
  'reddit.com': 'Reddit',
  'cloudflare.com': 'Cloudflare',
  'cloud.tencent.com': '腾讯云',
  '阿里云计算有限公司': '阿里云',
}

function normalizeIssuer(issuer: string): string {
  const key = issuer.trim().toLowerCase()
  if (key === '') return ''
  return ISSUER_ALIASES[key] ?? issuer.trim()
}

type View = 'boot' | 'locked' | 'app'
type Tab = 'entries' | 'backup'

type Sheet =
  | { kind: 'add' }
  | { kind: 'edit'; id: string; openRecovery?: boolean }
  | { kind: 'settings' }
  | { kind: 'detail'; id: string }
  | { kind: 'master' }
  | { kind: 'appLock'; enable: boolean }
  | { kind: 'snapshotPassword' }
  | { kind: 'firstMaster' }
  | { kind: 'resumeDraft'; draft: PendingDraft }
  | { kind: 'delete'; id: string }
  | { kind: 'import' }
  | { kind: 'exportAegis' }
  | { kind: 'exportMigration' }
  | { kind: 'exportPlain' }
  | { kind: 'restoreSnapshot'; bytes: Uint8Array; name: string; busy: boolean }

interface PendingDraft {
  payload: VaultPayload
  title: string
  sub: string
  body: Node[]
  returnTab: Tab
  resumePreview?: () => void
}

let pendingDraft: PendingDraft | null = null
let firstMasterBusy = false
let changingProtection: 'device' | 'password' | 'rekey' | null = null
let changedMasterWhileLocked = false
let lockAfterEnable = false
let exportingSnapshot = false
// 快照替换要等已经发出的普通保存完成；恢复期间也不能再提交旧条目。
let writesInFlight = 0

interface CodeCache {
  code: string
  next: string
  step: string
  remain: number
}

interface Model {
  view: View
  tab: Tab
  /** 加密保管是否已启用（vault.lotp 存在）。未启用 = 未设防会话：条目只存在内存。 */
  vaultExists: boolean
  protection: 'device' | 'password'
  deviceAvailable: boolean
  escapeAvailable: boolean | null
  orphanDeviceKey: boolean
  clock: ClockState
  payload: VaultPayload | null
  query: string
  mask: boolean
  /** 已点开「显示」的密钥槽（条目 id 集合）。 */
  revealed: Set<string>
  calib: 'idle' | 'running' | 'done' | 'failed'
  calibError: string | null
  sheet: Sheet | null
  codes: Map<string, CodeCache>
  lastActivity: number
  unlockError: string | null
}

const model: Model = {
  view: 'boot',
  tab: 'entries',
  vaultExists: false,
  protection: 'password',
  deviceAvailable: false,
  escapeAvailable: null,
  orphanDeviceKey: false,
  clock: EMPTY_CLOCK,
  payload: null,
  query: '',
  mask: false,
  revealed: new Set<string>(),
  calib: 'idle',
  calibError: null,
  sheet: null,
  codes: new Map<string, CodeCache>(),
  lastActivity: Date.now(),
  unlockError: null,
}

/** 单调会话代次：锁定立即使所有在途异步结果失效。 */
let sessionEpoch = 0
function sessionIsCurrent(epoch: number): boolean {
  return epoch === sessionEpoch && model.view === 'app'
}

// ---------------------------------------------------------------- DOM 小工具

function el(tag: string, attrs: Record<string, unknown> = {}, ...kids: unknown[]): HTMLElement {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') node.className = String(v)
    else if (k === 'style') node.setAttribute('style', String(v))
    else if (k === 'dataset') Object.assign(node.dataset, v as Record<string, string>)
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2), v as EventListener)
    else if (v === true) node.setAttribute(k, '')
    else node.setAttribute(k, String(v))
  }
  addKids(node, kids)
  return node
}

function icon(name: string, cls = ''): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('class', ('ic ' + cls).trim())
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use')
  use.setAttribute('href', '#' + name)
  svg.appendChild(use)
  return svg
}

function addKids(node: Node, kids: unknown[]): void {
  for (const kid of kids) {
    if (kid === null || kid === undefined || kid === false) continue
    if (Array.isArray(kid)) addKids(node, kid)
    else if (kid instanceof Node) node.appendChild(kid)
    else node.appendChild(document.createTextNode(String(kid)))
  }
}

function clear(node: HTMLElement): void {
  while (node.firstChild) node.removeChild(node.firstChild)
}

const $ = (id: string): HTMLElement | null => document.getElementById(id)

// ---------------------------------------------------------------- 静态壳

/**
 * 顶栏 + 舞台 + 锁定 gate。结构只搭一次，
 * 之后 renderAll() 填动态内容，refreshCodes() 只碰会随秒变的字。
 */
function buildShell(): void {
  const root = document.getElementById('app') ?? document.createElement('div')
  clear(root)

  const header = el(
    'header',
    { class: 'top', id: 'top' },
    el(
      'div',
      { class: 'brand' },
      el('img', { class: 'brand-mark', src: brandMark, alt: 'LocalOTP', width: 32, height: 32 }),
      el('div', { class: 'brand-name', 'aria-hidden': 'true' }, 'LocalOTP'),
    ),
    el('label', { class: 'top-search' }, el('input', {
      id: 'search', type: 'search', placeholder: '搜索', 'aria-label': '搜索名称或账号',
      oninput: (ev: Event) => { model.query = (ev.target as HTMLInputElement).value; renderEntries() },
    })),
    el(
      'div',
      { class: 'top-actions' },
      el('button', { class: 'iconbtn', id: 'btn-lock', title: '立即上锁（Ctrl+L）', 'aria-label': '立即上锁', onclick: requestAppLock }, icon('i-lock')),
      el('button', { class: 'iconbtn', id: 'btn-settings', title: '设置', 'aria-label': '设置', onclick: () => openSheet({ kind: 'settings' }) }, icon('i-settings')),
      el('button', { class: 'add-btn', id: 'btn-add', title: '添加账号', 'aria-label': '添加账号', onclick: () => openSheet({ kind: 'add' }) }, icon('i-plus')),
    ),
  )

  const stage = el(
    'main',
    { class: 'stage', id: 'stage' },
    // —— 主列表 ——
    el(
      'div',
      { class: 'col animate', id: 'view-main', role: 'region', 'aria-labelledby': 'main-title' },
      el(
        'div',
        { class: 'pagehead' },
        el('div', { class: 'intro' },
          el('div', { class: 'intro-title' },
            el('h1', { id: 'main-title', tabindex: -1 }, '验证码'),
          ),
        ),
      ),
      el('button', { class: 'clock-alert', id: 'clock-alert', hidden: true, title: '校时会向 NTP 服务器发一次时间查询；出码永远不依赖网络', onclick: () => openSettingsClock() }, icon('i-clock'), el('span', { id: 'clock-alert-text' }, '时间还没校准，点此校时')),
      el('div', { class: 'entries', id: 'entries', 'aria-label': '条目列表' }),
    ),
    // —— 备份中心（只从设置进入）——
    el('div', { class: 'col', id: 'view-backup', role: 'region', 'aria-labelledby': 'backup-title', hidden: true }),
    // 页脚只留遮罩与设置；时基异常在主界面单独提示，操作收进设置。
    el('footer', { class: 'foot', id: 'foot' },
      el('div', { class: 'foot-actions' },
        el('button', { class: 'link-btn', id: 'btn-mask', title: '遮住验证码', 'aria-label': '遮住验证码', 'aria-pressed': String(model.mask), onclick: () => toggleMask() }, icon('i-eye'), el('span', { id: 'btn-mask-label' }, '遮住')),
        el('button', { class: 'link-btn', id: 'btn-foot-settings', onclick: () => openSheet({ kind: 'settings' }) }, '设置'),
      ),
    ),
  )

  // —— 锁定 gate ——
  const lockedGate = el(
    'section',
    { class: 'gate', id: 'view-locked', hidden: true, 'aria-label': '锁定屏' },
    el(
      'div',
      { class: 'lockcard' },
      el(
        'div',
        { class: 'gate-brand' },
        el('img', { class: 'brand-mark', src: brandMark, alt: 'LocalOTP', width: 32, height: 32 }),
        el('div', {}, el('div', { class: 'brand-name', 'aria-hidden': 'true' }, 'LocalOTP'), el('div', { class: 'brand-sub', id: 'lock-status' }, '保管库已上锁')),
      ),
      el('h2', { id: 'lock-title' }, '输入主口令解锁'),
      el('p', { class: 'lead', id: 'lock-lead' }, ''),
      el(
        'form',
        {
          id: 'unlock-form',
          onsubmit: (ev: Event) => {
            ev.preventDefault()
            const pw = $('lk-pw') as HTMLInputElement
            const btn = $('lk-btn') as HTMLButtonElement
            if (btn.disabled || changingProtection) return
            btn.disabled = true
            btn.textContent = '正在打开…'
            void (async () => {
              try {
                model.escapeAvailable = null
                const status = await platform.vault.status()
                applyVaultProtectionStatus(status)
                model.payload = model.protection === 'device'
                  ? await platform.vault.unlockDevice()
                  : await platform.vault.unlock(pw.value)
                // 解锁成功本身就是「库存在」的证据：boot 兜底路径（vault.status 等任一 IPC 抛错）
                // 落到锁定屏时 vaultExists 还是 false，不在这里补设会把整个会话按「未设防」运转
                // —— 编辑只进内存、关窗即丢，连手动上锁都不可用。
                model.vaultExists = true
                pw.value = ''
                model.unlockError = null
                model.lastActivity = Date.now()
                showView('app')
                renderAll()
                resumeAccountDraft()
                void calibrate('auto')
                // 库里的壳层设置此刻才可读：锁定态启动时托盘/热键先按出厂默认跑，解锁后补推
                pushShellSettingsLoud()
                // 读库时的便利字段降级必须让用户看见 —— 解锁是这条 notice 的第一个出口
                reportLoadNotices()
              } catch (err) {
                model.unlockError = model.protection === 'device'
                  ? '当前 Windows 账户无法打开这份保管库。'
                  : describeUnlockError(err)
                renderLocked()
              }
            })()
          },
        },
        passwordField('主口令', '主口令', { autocomplete: 'current-password', id: 'lk-pw' }).node,
        el('div', { class: 'field-error', id: 'lk-err', role: 'alert' }),
        el('div', { class: 'actions' }, el('button', { class: 'btn primary', type: 'submit', id: 'lk-btn' }, '解锁')),
      ),
      el(
        'div',
        { class: 'gate-foot' },
        el('div', { id: 'lock-recovery', hidden: true }),
        // 库文件绝对路径收进可折叠诊断行：锁屏是给别人也看得见的屏，默认不铺路径
        //（截图/演示不露用户名，vault.lotp 也不会在这里断行）；要排查时一键展开。
        el(
          'details',
          { class: 'diag' },
          el('summary', {}, '库文件位置（诊断）'),
          el('span', { class: 'mono foot-path', id: 'lock-path' }, ''),
        ),
      ),
    ),
  )

  // —— boot gate ——
  const bootGate = el(
    'section',
    { class: 'gate', id: 'view-boot', 'aria-label': '启动中' },
    el('div', { class: 'lockcard', style: 'text-align:center' }, el('p', { class: 'lead', style: 'margin:0' }, '正在打开本地保管库…')),
  )

  root.appendChild(header)
  root.appendChild(stage)
  root.appendChild(lockedGate)
  root.appendChild(bootGate)
}

function describeUnlockError(err: unknown): string {
  const kind = (err as { unlockKind?: string })?.unlockKind ?? 'failed'
  const message = err instanceof Error ? err.message : String(err)
  switch (kind) {
    case 'bad-key':
      return '主口令不对。'
    case 'corrupt':
      return `库文件可能损坏或被改过：${message}\n同目录下若有 vault.lotp.bak，可以先把它复制回去再试。`
    case 'missing':
      return '还没建立保管库。'
    case 'version':
      return `这个库的格式版本比当前程序新：${message}`
    default:
      return message
  }
}

function applyVaultProtectionStatus(status: VaultStatus): void {
  model.protection = status.protection ?? 'password'
  model.deviceAvailable = status.deviceAvailable === true
  model.escapeAvailable = status.escapeAvailable
  model.orphanDeviceKey = status.orphanDeviceKey
}

// ---------------------------------------------------------------- 视图与标签

function showView(v: View): void {
  model.view = v
  const inApp = v === 'app'
  const top = $('top')
  const stage = $('stage')
  if (top) top.hidden = !inApp
  if (stage) stage.hidden = !inApp
  const foot = $('foot')
  if (foot) foot.hidden = !inApp
  const toggle = (id: string, show: boolean): void => {
    const n = $(id)
    if (n) n.hidden = !show
  }
  toggle('view-locked', v === 'locked')
  toggle('view-boot', v === 'boot')
  if (v === 'locked') renderLocked()
  if (v === 'locked') setTimeout(() => $(model.protection === 'device' ? 'lk-btn' : 'lk-pw')?.focus(), 30)
}

function showPage(tab: Tab): void {
  if (model.view !== 'app' || model.sheet) return
  closeEntryMenus()
  model.tab = tab
  const main = $('view-main')
  const backup = $('view-backup')
  if (main) main.hidden = tab !== 'entries'
  if (backup) backup.hidden = tab !== 'backup'
  const search = $('search')
  if (search) search.hidden = tab !== 'entries' || model.payload?.entries.length === 0
  // 先让标题可见再聚焦：隐藏的触发按钮不会把焦点丢到 body。
  $(tab === 'backup' ? 'backup-title' : 'main-title')?.focus()
}

function renderAll(): void {
  applyTheme()
  renderVaultState()
  renderClockState()
  renderEntries()
  renderBackup()
  applyMaskButton()
}

/** 未设防 / 已加密两种状态的可见差异：顶栏上锁按钮与搜索。 */
function renderVaultState(): void {
  const lockBtn = $('btn-lock')
  if (lockBtn) {
    lockBtn.hidden = !model.vaultExists
    const label = model.protection === 'device' ? '设置应用锁' : '立即上锁'
    lockBtn.title = `${label}（Ctrl+L）`
    lockBtn.setAttribute('aria-label', label)
  }
  const search = $('search')
  if (search) search.hidden = model.tab !== 'entries' || (model.payload?.entries.length ?? 0) === 0
}

// ---------------------------------------------------------------- 时基（主界面只报异常，操作在设置）

function renderClockState(): void {
  renderTimebase()
}

function updateClockAlert(): void {
  const alert = $('clock-alert')
  const text = $('clock-alert-text')
  if (!alert || !text) return
  const st = describeClock(model.clock, Date.now())
  const abnormal = st.level !== 'ok' || st.stale || model.calib === 'failed'
  alert.hidden = model.tab !== 'entries' || !model.payload?.entries.length || !abnormal
  text.textContent = model.calib === 'running'
    ? '正在校时…'
    : model.calib === 'failed' && model.calibError
      ? '校时失败，点此重试（不影响出码）'
      : st.stale
        ? '时间还没校准，点此校时（不影响出码）'
        : '时间未校准，点此校时（不影响出码）'
}

function openSettingsClock(): void {
  openSheet({ kind: 'settings' })
  window.requestAnimationFrame(() => {
    const host = $('settings-clock-controls')
    if (!host) return
    host.scrollIntoView({ block: 'center' })
    host.querySelector<HTMLElement>('button, input')?.focus({ preventScroll: true })
  })
}

/** 时基状态条永远说实话：从未校时就说未校时，偏差多少、多久之前校的，一样不编。 */
function renderTimebase(): void {
  const host = $('settings-clock-controls') ?? $('timebase')
  if (!host) {
    updateClockAlert()
    return
  }
  const wall = Date.now()
  const st = describeClock(model.clock, wall)
  const ago = hoursSinceCalibration(model.clock, wall)
  const calibrated = ago === null ? '' : ` · ${formatCalibratedAgo(model.clock, wall)}`
  host.className = 'timebase' + (st.level === 'warn' ? ' warn' : st.level === 'bad' ? ' bad' : '')

  let text: string
  if (model.calib === 'running') text = '正在对表…'
  else if (model.calib === 'failed' && model.calibError) text = `对表失败：${model.calibError}（${st.message}）`
  else if (!platform.clock.available) text = '浏览器模式：无校时通道，使用本机时钟'
  else if (model.clock.source === 'none') text = st.message
  else if (st.level === 'ok') text = `时基正常 · 偏差 ${formatSkew(st.skewMs)}${calibrated}`
  else text = st.message

  clear(host)
  addKids(host, [icon('i-clock'), el('span', {}, text)])
  if (platform.clock.available && model.calib !== 'running') {
    addKids(host, [
      el('button', { class: 'linklike', title: '手动触发一次 SNTP 对表', onclick: () => void calibrate('manual') }, icon('i-refresh'), '重新对表'),
    ])
  }
  // 只有降级或陈旧才给手动微调，不给平时添乱；从未校时（source=none）时用户还不知道
  // 为什么要微调，先收起来，等对表失败/陈旧再出现
  if ((st.level !== 'ok' || st.stale) && model.clock.source !== 'none') {
    addKids(host, [
      el('button', { class: 'linklike', title: '没有网络时把时基往回拨 1 秒', onclick: () => void nudge(-1000) }, '−1s'),
      el('button', { class: 'linklike', title: '没有网络时把时基往前拨 1 秒', onclick: () => void nudge(1000) }, '+1s'),
    ])
  }
  updateClockAlert()
}

async function nudge(deltaMs: number): Promise<void> {
  model.clock = adjustManual(model.clock, deltaMs)
  await platform.clock.save(model.clock)
  model.codes.clear()
  renderTimebase()
  renderEntries()
}

let calibrating = false

async function calibrate(reason: 'auto' | 'manual'): Promise<void> {
  if (calibrating) return
  if (!platform.clock.available) {
    if (reason === 'manual') toast('当前环境没有校时通道：请用桌面版，或用 −1s/+1s 手动微调。', 'warn')
    return
  }
  const s = model.payload?.settings ?? DEFAULT_SETTINGS
  if (!s.sntpEnabled) {
    if (reason === 'manual') toast('你在设置里关掉了 SNTP 校时。', 'warn')
    return
  }
  calibrating = true
  renderTimebase()
  try {
    const p: ProbeResult = await platform.clock.probe(s.sntpServers, 3000)
    model.clock = applyProbe(model.clock, p)
    await platform.clock.save(model.clock)
    model.calib = 'done'
    model.codes.clear()
    const st = describeClock(model.clock, Date.now())
    toast(`已对表：偏差 ${formatSkew(st.skewMs)} · RTT ${p.rttMs}ms · ${p.server}`, st.level === 'ok' ? 'ok' : 'warn')
    renderTimebase()
    renderEntries()
  } catch (err) {
    model.calib = 'failed'
    model.calibError = err instanceof Error ? err.message : String(err)
    renderTimebase()
  } finally {
    calibrating = false
  }
}

// ---------------------------------------------------------------- 条目列表

let firstUseGuideVisible = false

function guideSteps(): HTMLElement {
  return el('ol', { class: 'onboarding-steps' },
    el('li', {}, el('strong', {}, '获取密钥'), el('span', {}, '在网站开启双重验证，复制设置密钥。')),
    el('li', {}, el('strong', {}, '添加账号'), el('span', {}, '填写名称，粘贴密钥。')),
    el('li', {}, el('strong', {}, '登录时取码'), el('span', {}, '点验证码复制，粘贴到网站。')),
  )
}

function visibleEntries(): TotpEntry[] {
  const entries = model.payload?.entries ?? []
  const q = model.query.trim()
  const filtered = q ? entries.filter((e) => matchEntry(e, q)) : entries
  return sortEntries(filtered)
}

function renderEntries(): void {
  const host = $('entries')
  if (!host) return
  clear(host)
  const list = visibleEntries()
  if (list.length === 0) {
    const empty = model.payload !== null && model.payload.entries.length === 0
    if (empty) {
      const guided = firstUseGuideVisible && !model.vaultExists && model.view === 'app'
      host.appendChild(
        el(
          'div', { class: guided ? 'empty onboarding-empty' : 'empty', id: 'empty-state' },
          guided
            ? el('section', { id: 'onboarding-intro', 'aria-labelledby': 'onboarding-title' },
                el('h2', { id: 'onboarding-title' }, '添加账号，获取登录验证码'), guideSteps())
            : el('b', {}, '添加账号，获取登录验证码'),
          !model.vaultExists && model.orphanDeviceKey
            ? el('div', { class: 'warn-note', id: 'orphan-device-note', role: 'status' }, icon('i-alert'),
                el('span', {}, '未找到本机保管库，但发现当前 Windows 账户无法打开的旧设备密钥。继续新建或从备份恢复时，旧密钥会另存为 vault.device.orphan-*.lotp。恢复账号请选用加密保管库快照。'))
            : null,
          el('div', { class: 'empty-actions' },
            el('button', { class: 'btn primary', id: 'btn-add-empty', onclick: () => openSheet({ kind: 'add' }) }, icon('i-plus'), '添加账号'),
            platform.kind === 'tauri' ? restoreButton('btn-restore-empty', '从备份恢复') : null,
            guided ? el('button', { class: 'link-btn', id: 'btn-skip-onboarding', type: 'button', onclick: () => {
              firstUseGuideVisible = false
              renderEntries()
              $('btn-add-empty')?.focus()
            } }, '跳过引导') : null,
          ),
        ),
      )
    } else {
      host.appendChild(
        el(
          'div',
          { class: 'empty' },
          el('b', {}, '没有匹配的条目'),
          el('div', {}, `关键词「${model.query}」没命中任何条目。`, el('br'), el('button', { onclick: () => { model.query = ''; const s = $('search') as HTMLInputElement | null; if (s) s.value = ''; renderEntries() } }, '清除搜索')),
        ),
      )
    }
    syncEmptyChrome(empty)
    return
  }
  syncEmptyChrome(false)
  for (const e of list) host.appendChild(entryCard(e))
  void refreshCodes(true)
}

/** 空库只收起无意义的搜索。 */
function syncEmptyChrome(emptyVault: boolean): void {
  const search = $('search')
  if (search) search.hidden = emptyVault
}

function entryAccountLabel(e: TotpEntry): string {
  return [normalizeIssuer(e.issuer), e.accountName].filter(Boolean).join(' · ') || '未命名'
}

function entryCard(e: TotpEntry): HTMLElement {
  const cached = model.codes.get(e.id)
  const codeText = model.mask ? MASKED_CODE_TEXT : cached ? groupCode(cached.code) : '······'
  const remain = cached ? cached.remain : e.period
  const issuerShown = normalizeIssuer(e.issuer)
  const accountLabel = entryAccountLabel(e)
  const menuId = `entry-menu-${e.id}`
  const trigger = el('button', {
    class: 'more-btn iconbtn', title: '更多操作', 'aria-label': `${accountLabel} 更多操作`,
    'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': menuId,
    onclick: (ev: MouseEvent) => { ev.stopPropagation(); toggleEntryMenu(trigger, menuId) },
  }, icon('i-more'))
  const copyLink = menuItem('复制登录配置链接（含密钥）', () => void copyOtpauth(e), false, 'entry-copy-link')
  const menu = el('div', { class: 'entry-menu', id: menuId, role: 'menu', hidden: true },
    menuItem('详情', () => openDetail(e.id, trigger), false, 'entry-detail'),
    menuItem('编辑', () => openSheet({ kind: 'edit', id: e.id }), false, 'entry-edit'),
    copyLink, configLinkNote(e, copyLink),
    menuItem('删除', () => openSheet({ kind: 'delete', id: e.id }), true, 'entry-delete'),
  )
  trigger.addEventListener('keydown', (ev) => {
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault()
      if (menu.hidden) toggleEntryMenu(trigger, menuId)
      focusMenuItem(menu, ev.key === 'ArrowUp' ? -1 : 0)
    } else if (ev.key === 'Escape' && !menu.hidden) {
      ev.preventDefault()
      ev.stopPropagation()
      closeEntryMenus()
      trigger.focus()
    }
  })
  menu.addEventListener('keydown', (ev) => {
    const items = menuItems(menu)
    const index = items.indexOf(document.activeElement as HTMLElement)
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault()
      focusMenuItem(menu, ev.key === 'ArrowDown' ? index + 1 : index - 1)
    } else if (ev.key === 'Home' || ev.key === 'End') {
      ev.preventDefault()
      focusMenuItem(menu, ev.key === 'Home' ? 0 : -1)
    } else if (ev.key === 'Escape') {
      ev.preventDefault()
      ev.stopPropagation()
      closeEntryMenus()
      trigger.focus()
    } else if (ev.key === 'Tab') {
      closeEntryMenus(trigger)
      if (ev.shiftKey) {
        ev.preventDefault()
        trigger.focus()
      }
    }
  })
  return el('article', { class: 'entry', 'data-id': e.id },
    el('div', { class: 'cell-head' },
      el('div', { class: 'entry-id' },
        el('div', { class: 'issuer', title: issuerShown || e.accountName || '未命名' }, issuerShown || e.accountName || '未命名', e.pinned ? icon('i-pin') : null),
        el('div', { class: 'account', title: e.accountName }, e.accountName),
      ),
      el('div', { class: 'more' }, trigger, menu),
    ),
    el('button', {
      class: 'cell-code mono', 'data-entry': e.id,
      title: `复制 ${accountLabel} 验证码`,
      'aria-label': `复制 ${accountLabel} 验证码`,
      onclick: () => void copyEntry(e),
    },
      el('span', { class: `entry-code${model.mask ? ' masked' : ''}`, 'data-code': e.id }, codeText),
      el('span', { class: 'timer' },
        el('span', { class: `rail${remain <= 5 ? ' urgent' : ''}`, 'data-rail': e.id }, el('i', {})),
        el('span', { class: `remain${remain <= 5 ? ' urgent' : ''}`, 'data-left': e.id, 'data-entry': e.id }, String(remain)),
      ),
    ),
  )
}

function menuItem(label: string, go: () => void, danger = false, action?: string): HTMLElement {
  const item = el('button', { class: danger ? 'danger' : '', role: 'menuitem', type: 'button', 'data-action': action }, label)
  item.addEventListener('click', () => {
    const trigger = item.closest('.more')?.querySelector<HTMLElement>('.more-btn')
    closeEntryMenus(trigger ?? null)
    go()
  })
  return item
}

function menuItems(menu: HTMLElement): HTMLElement[] {
  return focusablesWithin(menu)
}

function configLinkNote(entry: TotpEntry, button: HTMLElement): HTMLElement | null {
  if (recoveryCodeCount(entry) === 0) return null
  const id = fieldId('link-note')
  button.setAttribute('aria-describedby', id)
  return el('p', { id, class: 'config-link-note' }, '此链接不含恢复码；完整 .lotp 快照可保留。')
}

function focusMenuItem(menu: HTMLElement, index: number): void {
  const items = menuItems(menu)
  if (items.length === 0) return
  const i = index < 0 ? items.length + index : index
  ;(items[Math.max(0, Math.min(i, items.length - 1))] as HTMLElement).focus()
}

function toggleEntryMenu(trigger: HTMLElement, id: string): void {
  const menu = $(id)
  if (!menu) return
  const opening = menu.hidden
  closeEntryMenus()
  if (opening) {
    menu.hidden = false
    trigger.setAttribute('aria-expanded', 'true')
    focusMenuItem(menu, 0)
  }
}

function closeEntryMenus(restore: HTMLElement | null = null): void {
  document.querySelectorAll<HTMLElement>('.entry-menu:not([hidden])').forEach((menu) => {
    menu.hidden = true
    menu.closest('.more')?.querySelector('.more-btn')?.setAttribute('aria-expanded', 'false')
  })
  if (restore?.isConnected) restore.focus()
}

function openDetail(id: string, trigger: HTMLElement | null): void {
  closeEntryMenus()
  openSheet({ kind: 'detail', id }, trigger ?? $('main-title'))
}

function sheetDetail(id: string): HTMLElement {
  const entry = model.payload?.entries.find((e) => e.id === id)
  if (!entry) return dialogShell('条目详情', '', el('p', { class: 'msg' }, '这条已经不在了。'))
  const decoded = decodeTotpSecret(entry.secretBase32)
  const keyBits = decoded.ok ? decoded.bytes.length * 8 : 0
  const revealed = model.revealed.has(entry.id)
  const secretText = revealed ? entry.secretBase32.replace(/(.{4})/g, '$1 ').trim() : '•••• •••• •••• •••• ••••'
  const remain = model.codes.get(id)?.remain ?? entry.period
  const pin = el('button', {
    class: `iconbtn${entry.pinned ? ' on' : ''}`, title: entry.pinned ? '取消置顶' : '置顶',
    'aria-label': entry.pinned ? '取消置顶' : '置顶', 'aria-pressed': String(entry.pinned),
    'data-action': 'toggle-pin', onclick: () => void togglePin(entry),
  }, icon('i-pin'))
  const secret = el('span', { class: 'secret-slot mono' }, secretText)
  const reveal = el('button', { class: 'btn small', type: 'button' }, revealed ? '遮住' : '显示')
  reveal.addEventListener('click', () => {
    if (model.revealed.has(id)) model.revealed.delete(id)
    else model.revealed.add(id)
    const show = model.revealed.has(id)
    secret.textContent = show ? entry.secretBase32.replace(/(.{4})/g, '$1 ').trim() : '•••• •••• •••• •••• ••••'
    reveal.textContent = show ? '遮住' : '显示'
    reveal.setAttribute('aria-pressed', String(show))
  })
  reveal.setAttribute('aria-pressed', String(revealed))
  const copyLink = el('button', { class: 'btn', type: 'button', onclick: () => void copyOtpauth(entry) }, icon('i-export'), '复制登录配置链接（含密钥）')
  return dialogShell(entry.issuer || entry.accountName || '条目详情', entry.accountName,
    el('div', { class: 'detail-body' },
      el('div', { class: 'detail-code-row' },
        el('span', { class: 'detail-code mono', 'data-detail-code': id }, model.mask ? MASKED_CODE_TEXT : groupCode(model.codes.get(id)?.code ?? '------')),
        el('span', { class: 'detail-remain' }, '剩 ', el('b', { class: 'mono', 'data-detail-left': id }, String(remain)), ' 秒'),
        el('button', { class: 'btn primary', type: 'button', onclick: () => void copyEntry(entry) }, icon('i-copy'), '复制验证码'),
      ),
      el('div', { class: 'd-top' },
        el('div', { class: 'chips' },
          el('span', { class: 'chip' }, entry.algo),
          el('span', { class: 'chip' }, `${entry.digits} 位`),
          el('span', { class: 'chip' }, `${entry.period} 秒一格`),
          el('span', { class: 'chip' }, keyBits > 0 ? `${keyBits} 位密钥` : '密钥无效'),
          keyBits > 0 && keyBits < 160 ? el('span', { class: 'chip warn' }, '短于推荐 160 位') : null,
        ),
        el('div', { class: 'd-tools' }, pin,
          el('button', { class: 'iconbtn', title: '编辑', 'aria-label': '编辑', onclick: () => openSheet({ kind: 'edit', id }) }, icon('i-edit')),
          el('button', { class: 'iconbtn', title: '删除', 'aria-label': '删除', onclick: () => openSheet({ kind: 'delete', id }) }, icon('i-trash')),
        ),
      ),
      el('div', { class: 'd-actions' },
        copyLink, configLinkNote(entry, copyLink),
      ),
      el('div', { class: 'd-grid' },
        el('div', { class: 'd-card' }, el('span', { class: 'caps' }, '密钥（Base32）'),
          el('div', { class: 'secret-row' }, secret, reveal), el('p', { class: 'd-hint2' }, '复制时注意周围环境。')),
        el('div', { class: 'd-card' }, el('span', { class: 'caps' }, '备注'),
          el('p', {}, entry.note ? entry.note : el('span', { class: 'mut' }, '（无备注）'))),
        el('div', { class: 'd-card' }, el('span', { class: 'caps' }, '恢复码'),
          el('p', {}, recoveryCodeCount(entry) > 0 ? `已记录 ${recoveryCodeCount(entry)} 个` : el('span', { class: 'mut' }, '未记录')),
          el('button', { class: 'btn small', type: 'button', onclick: () => openRecoveryEditor(id) }, icon('i-edit'), '查看 / 编辑恢复码')),
      ),
      sheetAdvanced(entry),
      keyBits > 0 && keyBits < 128
        ? el('div', { class: 'warn-note' }, icon('i-alert'), el('span', {}, `这枚密钥解码后只有 ${keyBits} 位，低于 RFC 4231 的 MUST 线（128 位）。多数是站点自身限制，照用即可；但如果你是从别处手抄的，先核对一遍是否抄漏。`))
        : null,
    ),
  )
}

function openRecoveryEditor(id: string): void {
  openSheet({ kind: 'edit', id, openRecovery: true })
  document.querySelector<HTMLTextAreaElement>('.dialog [data-protected-field="recovery"] textarea')?.focus()
}

function sheetAdvanced(entry: TotpEntry): HTMLElement {
  const algo = selectField('算法', HOTP_ALGOS.map((a) => [a, a] as [string, string]), entry.algo)
  const digits = numberField('位数', entry.digits, MIN_DIGITS, MAX_DIGITS)
  const period = numberField('周期（秒）', entry.period, 1, 3600)
  const epoch = numberField('起点 T0（Unix 秒）', entry.epoch, -2_147_483_648, 2_147_483_647)
  const note = field('备注', entry.note)
  const msg = msgSlot()
  const save = el('button', { class: 'btn small', type: 'button' }, '保存参数') as HTMLButtonElement
  save.addEventListener('click', () => void (async () => {
    const d = num(digits, entry.digits)
    const p = num(period, entry.period)
    const t = num(epoch, entry.epoch)
    if (!Number.isInteger(d) || d < MIN_DIGITS || d > MAX_DIGITS || !Number.isInteger(p) || p <= 0 || !Number.isFinite(t)) {
      msg.className = 'msg err'
      msg.textContent = '位数、周期与起点必须是有效数字。'
      return
    }
    save.disabled = true
    const updated: TotpEntry = {
      ...entry,
      algo: (algo.input as HTMLSelectElement).value as HotpAlgo,
      digits: d,
      period: p,
      epoch: t,
      note: note.input.value.trim(),
      updatedAt: Date.now(),
    }
    const ok = await persist({ ...model.payload!, entries: model.payload!.entries.map((x) => x.id === entry.id ? updated : x) })
    save.disabled = false
    if (!ok) return
    const body = sheetDetail(entry.id)
    body.dataset.detailId = entry.id
    replaceDialogContent(body)
    toast('已保存参数', 'ok')
  })())
  return el('details', { class: 'adv detail-adv' },
    el('summary', {}, '高级参数'),
    algo.node,
    el('div', { class: 'adv-row' }, digits.node, period.node),
    epoch.node,
    note.node,
    msg,
    save,
  )
}

function renderDetailPinState(id: string): void {
  const entry = model.payload?.entries.find((e) => e.id === id)
  const button = document.querySelector<HTMLButtonElement>(`.dialog[data-detail-id="${CSS.escape(id)}"] [data-action="toggle-pin"]`)
  if (!entry || !button) return
  const label = entry.pinned ? '取消置顶' : '置顶'
  button.title = label
  button.setAttribute('aria-label', label)
  button.setAttribute('aria-pressed', String(entry.pinned))
  button.classList.toggle('on', entry.pinned)
  clear(button)
  button.appendChild(icon('i-pin'))
}

async function togglePin(entry: TotpEntry): Promise<void> {
  if (!model.payload) return
  const next: VaultPayload = {
    ...model.payload,
    entries: model.payload.entries.map((x) => (x.id === entry.id ? { ...x, pinned: !x.pinned, updatedAt: Date.now() } : x)),
  }
  const ok = await persist(next)
  if (ok) renderDetailPinState(entry.id)
}

// ---------------------------------------------------------------- 出码循环

/** 只在「格子变了」时重算；每格每条两次 HMAC（当前格 + 下一格）。 */
async function refreshCodes(force = false): Promise<void> {
  if (model.view !== 'app' || model.tab !== 'entries' || !model.payload) return
  const epoch = sessionEpoch
  const wall = Date.now()
  const now = trustedNowMs(model.clock, wall)
  const list = visibleEntries()

  for (const e of list) {
    const step = String(timeStep(now, e.period, e.epoch))
    // remain 在本帧内对每条目只算一次：三个分支都要它，原实现每分支各算一遍
    const remain = secondsRemaining(now, e.period, e.epoch)
    const cached = model.codes.get(e.id)
    if (!force && cached && cached.step === step) {
      cached.remain = remain
      continue
    }
    const decoded = decodeTotpSecret(e.secretBase32)
    if (!decoded.ok) {
      model.codes.set(e.id, { code: '无效密钥', next: '——', step, remain })
      continue
    }
    try {
      const stepBig = BigInt(step)
      const code = await totpAtStep(decoded.bytes, stepBig, e.digits, e.algo)
      if (!sessionIsCurrent(epoch)) return
      const next = await totpAtStep(decoded.bytes, stepBig + 1n, e.digits, e.algo)
      if (!sessionIsCurrent(epoch)) return
      model.codes.set(e.id, { code, next, step, remain })
    } catch (err) {
      if (!sessionIsCurrent(epoch)) return
      model.codes.set(e.id, {
        code: '—',
        next: '—',
        step: `${step}:${err instanceof Error ? err.message : ''}`,
        remain,
      })
    }
  }

  if (!sessionIsCurrent(epoch)) return
  // 只碰会随秒变的字，不重建卡片
  for (const e of list) {
    const cached = model.codes.get(e.id)
    if (!cached) continue
    const remain = secondsRemaining(now, e.period, e.epoch)
    cached.remain = remain
    const urgent = remain <= 5
    const p = periodProgress(now, e.period, e.epoch)

    const codeNode = document.querySelector<HTMLElement>(`[data-code="${CSS.escape(e.id)}"]`)
    if (codeNode) {
      const text = model.mask ? MASKED_CODE_TEXT : groupCode(cached.code)
      if (codeNode.textContent !== text) codeNode.textContent = text
      codeNode.classList.toggle('masked', model.mask || cached.code.length !== e.digits || cached.code === '无效密钥')
    }
    const leftNode = document.querySelector<HTMLElement>(`[data-left="${CSS.escape(e.id)}"]`)
    if (leftNode) {
      if (leftNode.textContent !== String(remain)) leftNode.textContent = String(remain)
      leftNode.classList.toggle('urgent', urgent)
    }
    const rail = document.querySelector<HTMLElement>(`[data-rail="${CSS.escape(e.id)}"]`)
    if (rail) {
      const bar = rail.firstElementChild as HTMLElement | null
      if (bar) bar.style.width = `${((1 - p) * 100).toFixed(1)}%`
      rail.classList.toggle('urgent', urgent)
      rail.style.setProperty('--rail-fill', urgent ? 'var(--bad)' : '')
    }
    // 详情里的码与秒数：与列表同一刷新源，不让用户为了看码关掉详情。
    const detailCode = document.querySelector<HTMLElement>(`.dialog[data-detail-id="${CSS.escape(e.id)}"] [data-detail-code]`)
    if (detailCode) {
      const t = model.mask ? MASKED_CODE_TEXT : groupCode(cached.code)
      if (detailCode.textContent !== t) detailCode.textContent = t
    }
    const detailLeft = document.querySelector<HTMLElement>(`.dialog[data-detail-id="${CSS.escape(e.id)}"] [data-detail-left]`)
    if (detailLeft && detailLeft.textContent !== String(remain)) detailLeft.textContent = String(remain)
  }
}

// ---------------------------------------------------------------- 复制

/** 剪贴板自动清除设置（毫秒）；未设防会话 / 字段缺失时按全局默认 15 秒。 */
function clipboardClearMs(): number {
  return model.payload?.settings.clipboardClearMs ?? 15_000
}

/**
 * 出码与导出链接共用复制反馈，验证码临期时先报有效时间，再报剪贴板清理。
 */
function copiedToast(subject: string, res: CopyResult, timing = ''): void {
  if (!res.ok) {
    toast(`复制失败：${res.error ?? '未知原因'}`, 'err')
    return
  }
  const clipboard = res.cleared
    ? `${(clipboardClearMs() / 1000).toFixed(0)} 秒后自动清除剪贴板。`
    : '剪贴板不会自动清除。'
  toast(`已复制 ${subject}。${timing}${clipboard}`, 'ok')
}

async function copyEntry(e: TotpEntry): Promise<void> {
  const epoch = sessionEpoch
  const now = trustedNowMs(model.clock, Date.now())
  const step = String(timeStep(now, e.period, e.epoch))
  let cached = model.codes.get(e.id)
  if (!cached || cached.step !== step) {
    await refreshCodes(true)
    cached = model.codes.get(e.id)
  }
  if (!sessionIsCurrent(epoch)) return
  if (!cached || !cached.code || cached.code === '无效密钥' || cached.code === '—') {
    toast('这条现在算不出码，先看密钥与时钟状态', 'warn')
    return
  }
  const res = await copyOneTimeCode(cached.code, { clearAfterMs: clipboardClearMs() })
  if (!sessionIsCurrent(epoch)) return
  const afterCopy = trustedNowMs(model.clock, Date.now())
  const remain = secondsRemaining(afterCopy, e.period, e.epoch)
  const timing = String(timeStep(afterCopy, e.period, e.epoch)) !== cached.step
    ? '刚复制的验证码已过期，请重新复制。'
    : remain <= 5 ? `验证码约 ${remain} 秒后刷新。` : ''
  copiedToast(entryAccountLabel(e), res, timing)
  if (!res.ok) return
  const codeNode = document.querySelector<HTMLElement>(`[data-code="${CSS.escape(e.id)}"]`)
  if (codeNode) {
    codeNode.classList.add('flash')
    setTimeout(() => codeNode.classList.remove('flash'), 600)
  }
  if (model.payload) {
    const next: VaultPayload = {
      ...model.payload,
      entries: model.payload.entries.map((x) => (x.id === e.id ? { ...x, lastUsedAt: Date.now() } : x)),
    }
    await persist(next, { silent: true, rerender: false })
  }
}

async function copyOtpauth(e: TotpEntry): Promise<void> {
  const uri = buildOtpauthUri({
    issuer: e.issuer,
    accountName: e.accountName,
    secretBase32: e.secretBase32,
    algo: e.algo,
    digits: e.digits,
    period: e.period,
    epoch: e.epoch,
  })
  // 清除策略与出码复制对齐（不再永不清除）：链接里就是种子本体，遵守全局剪贴板清除设置
  const res = await copyOneTimeCode(uri, { clearAfterMs: clipboardClearMs() })
  copiedToast('otpauth:// 链接 —— 粘到任何验证器都能导入', res)
}

// ---------------------------------------------------------------- 保管层写入

/**
 * 把候选负载交给保管层。桌面端无库时的两条路都不再是「一键就落盘」：
 * 免口令要先过强制备份闸门（本文件下方的 requestDeviceVaultInit），
 * 口令模式要先设主口令（pendingDraft + firstMaster，取消则保留草稿且不建库）。
 */
async function commitCandidate(next: VaultPayload, resumePreview?: () => void): Promise<'saved' | 'initialized' | false> {
  if (!model.vaultExists && platform.kind === 'tauri') {
    if (model.protection === 'device') {
      const r = await persistDetailed(next, { createDevice: true })
      if (r !== 'needs-backup') return r === 'saved' ? 'saved' : false
      const epoch = sessionEpoch
      const gate = await requestDeviceVaultInit(next)
      return gate !== 'nothing-written' && sessionIsCurrent(epoch) ? 'initialized' : false
    }
    if (pendingDraft) return false
    const dialog = document.querySelector<HTMLElement>('.dialog')
    const body = dialog?.querySelector<HTMLElement>('.dialog-body')
    if (!dialog || !body) return false
    const checked = validatePayload(next)
    if (!checked.ok) {
      toast(`候选负载不合法：${checked.errors.join('；')}`, 'err')
      return false
    }
    pendingDraft = {
      payload: checked.payload,
      title: dialog.getAttribute('aria-label') ?? '保存条目',
      sub: dialog.querySelector('.sub')?.textContent ?? '',
      body: Array.from(body.childNodes),
      returnTab: model.tab,
      resumePreview,
    }
    openSheet({ kind: 'firstMaster' })
    return false
  }
  return await persist(next) ? 'saved' : false
}

function resumeFirstDraft(): void {
  const draft = pendingDraft
  if (!draft) return
  pendingDraft = null
  firstMasterBusy = false
  teardownDialogImmediately()
  model.tab = draft.returnTab
  showPage(draft.returnTab)
  openSheet({ kind: 'resumeDraft', draft })
  window.requestAnimationFrame(() => draft.resumePreview?.())
}

// ---------------------------------------------------------------- 设备库强制备份闸门（D）

/**
 * 口径：**启用免口令的本机库之前，必须先拿到一份带口令的 .lotp 快照**；用户拒绝就留在主口令模式。
 * 判据与文案的分叉都在 `src/device-init-gate.ts`（纯函数、有单测），这里只弹一张硬确认模态 +
 * 按顺序发 IPC。它走的是 body-append `<dialog>`（与 `#draft-lock-pending` 同一形状），**不进**
 * dialog-host / model.sheet：闸门只读候选、不清调用方的表单，`openSheet` 的 `clear(host)` 会把
 * 添加账号或设置面板吃掉半张。
 *
 * 顺序本身就是安全保证：① 先建成**口令库** → ② 读它的完整字节 → ③ 落盘，只有 `'saved'` 才算拿到
 * 逃生凭证 → ④ 才把这台设备切成免口令。任何一步取消、失败、被中途上锁，库都停在**口令模式**，
 * 盘上不存在「未备份的免口令库」这个时刻 —— 所以不需要回滚，也不需要任何新 IPC。
 */
const DEVICE_GATE_ID = 'device-init-gate'
let cancelDeviceVaultGate: (() => void) | null = null

// 先提交口令库，再等待一次新的用户点击打开系统保存框。
async function runDeviceVaultInit(
  candidate: VaultPayload,
  pass: string,
  wantDevice: boolean,
  chooseBackup: (name: string, bytes: Uint8Array) => Promise<SaveResult | null>,
  wasCancelled: () => boolean,
): Promise<DeviceGateOutcome> {
  const epoch = sessionEpoch
  const input: DeviceGateInput = { initOk: false, saveOutcome: 'skipped', switchOk: false, sessionLocked: false }
  let fileName: string | undefined
  const current = () => sessionIsCurrent(epoch) && !wasCancelled()
  changingProtection = 'device'
  const settle = (reason?: string): DeviceGateOutcome => {
    const outcome = deviceGateOutcome(input)
    if (current()) {
      renderAll()
      toast(deviceGateMessage({ ...input, fileName, reason }),
        outcome !== 'nothing-written' && (input.saveOutcome === 'skipped' || outcome === 'device-ready') ? 'ok' : 'warn')
    }
    return outcome
  }
  try {
    const checked = validatePayload({ ...candidate, updatedAt: Date.now() })
    if (!checked.ok) return settle('录入内容未通过检查')
    try {
      await platform.vault.init(pass, checked.payload)
    } catch (err) {
      // 设备密钥可能已隔离，主库随后才遇到写入故障。
      const status = await platform.vault.status().catch(() => null)
      if (current() && status && !status.exists) applyVaultProtectionStatus(status)
      return settle(err instanceof Error ? err.message : String(err))
    }
    input.initOk = true
    model.vaultExists = true
    model.protection = 'password'
    model.escapeAvailable = false
    model.orphanDeviceKey = false
    if (sessionIsCurrent(epoch)) model.payload = checked.payload
    if (!wantDevice || !current()) return settle()

    input.saveOutcome = 'error'
    const bytes = await platform.vaultSnapshot().catch(() => null)
    if (!current() || !bytes?.length) return settle()

    const suggestedName = `localotp-first-backup-${todayStamp()}.lotp`
    const saved = await chooseBackup(suggestedName, bytes).catch(() => undefined)
    input.saveOutcome = saved === null ? 'skipped' : saved?.outcome ?? 'error'
    if (saved?.outcome !== 'saved') return settle()
    fileName = saved.fileName
    platform.markBackup()
    input.sessionLocked = !current()
    if (input.sessionLocked) return settle()

    // Rust 与上锁共用锁。请求若抛错，再读实际保护方式确认结果。
    try {
      await platform.vault.disableAppLock(pass)
      input.switchOk = true
      model.protection = 'device'
      model.escapeAvailable = true
    } catch {
      const status = await platform.vault.status().catch(() => null)
      if (status?.exists) {
        applyVaultProtectionStatus(status)
        input.switchOk = status.protection === 'device'
      }
    }
    return settle()
  } finally {
    changingProtection = null
    if (model.view === 'locked') renderLocked()
  }
}

function openDeviceGate(candidate: VaultPayload, done: (outcome: DeviceGateOutcome) => void): void {
  const dialog = el('dialog', {
    class: 'device-gate-cover', id: DEVICE_GATE_ID, 'aria-label': '选择如何保护保管库',
    oncancel: (ev: Event) => ev.preventDefault(),
  }) as HTMLDialogElement
  document.body.appendChild(dialog)
  let started = false
  let cancelled = false
  let stopWaiting: (() => void) | null = null
  const dismiss = (): void => {
    dialog.close()
    dialog.remove()
  }
  const finish = (outcome: DeviceGateOutcome): void => {
    dismiss()
    cancelDeviceVaultGate = null
    done(outcome)
  }
  cancelDeviceVaultGate = () => {
    cancelled = true
    dismiss()
    stopWaiting?.()
    if (!started) finish('nothing-written')
  }
  const paint = (nodes: Node[]): void => {
    clear(dialog)
    for (const n of nodes) dialog.appendChild(n)
  }
  const chooseBackup = (name: string, bytes: Uint8Array): Promise<SaveResult | null> => new Promise((resolve, reject) => {
    const select = (result: SaveResult | null): void => {
      stopWaiting = null
      resolve(result)
    }
    stopWaiting = () => select(null)
    const save = el('button', { id: 'first-backup-save', class: 'btn primary', type: 'button' },
      '选择位置并保存备份') as HTMLButtonElement
    const keep = el('button', { id: 'first-backup-keep-password', class: 'btn', type: 'button', onclick: () => select(null) },
      '保留主口令模式') as HTMLButtonElement
    save.onclick = () => {
      save.disabled = keep.disabled = true
      void saveBinaryFileUI(name, 'application/octet-stream', bytes).then(select, reject)
    }
    paint([
      el('h2', {}, '备份已准备好'),
      el('p', {}, '首次保存的内容已由主口令保护。请选一个能在换机时找到的位置，保存加密备份。'),
      el('p', {}, '保存成功后，这台电脑可以免口令打开。以后恢复备份时仍需要刚才设置的口令。'),
      el('div', { class: 'actions' }, keep, save),
    ])
    save.focus()
  })
  const paintPass = (wantDevice: boolean): void => {
    const master = passwordField(wantDevice ? '主口令（也用于打开这份备份）' : '主口令', '至少 8 位',
      { autocomplete: AUTOCOMPLETE_NEW })
    const confirm = passwordField('确认主口令', '再输一遍', { autocomplete: AUTOCOMPLETE_NEW })
    const msg = msgSlot()
    const back = el('button', { class: 'btn', type: 'button' }, '返回') as HTMLButtonElement
    const go = el('button', { id: 'device-gate-prepare', class: 'btn primary', type: 'submit' },
      wantDevice ? '准备备份' : '用主口令建库') as HTMLButtonElement
    back.onclick = () => {
      master.input.value = ''
      confirm.input.value = ''
      paintExplain()
    }
    const submit = (event: Event): void => {
      event.preventDefault()
      if (started) return
      const bad = validatePassphrase(master.input.value, confirm.input.value)
      if (bad) {
        msg.className = 'msg err'
        msg.textContent = bad
        return
      }
      const pass = master.input.value
      master.input.value = ''
      confirm.input.value = ''
      started = true
      back.disabled = true
      go.disabled = true
      go.textContent = '正在加密…'
      void runDeviceVaultInit(candidate, pass, wantDevice, chooseBackup, () => cancelled).then(finish, () => {
        if (!cancelled) toast('未能完成保管库设置，请重新打开应用核对。', 'err')
        finish('nothing-written')
      })
    }
    paint([
      el('h2', {}, wantDevice ? '设置备份口令' : '设置主口令'),
      el('p', {}, wantDevice
        ? '先用这个口令保护本机保管库，然后选择备份位置。'
        : '以后打开保管库时需要输入主口令。请记好，忘记后无法找回。'),
      el('form', { onsubmit: submit }, master.node, confirm.node, msg, el('div', { class: 'actions' }, back, go)),
    ])
    master.input.focus()
  }
  const paintExplain = (): void => {
    paint([
      el('h2', {}, '选择如何保护保管库'),
      el('p', {}, '免口令只能在当前 Windows 账户使用。先保存一份带口令的加密备份，换机或重装后可以用它恢复。'),
      el('p', {}, '也可以使用主口令，每次打开应用时输入。'),
      el('div', { class: 'actions' },
        el('button', { id: 'device-gate-later', class: 'btn', type: 'button', onclick: () => {
          toast('保管库尚未建立，输入仍在当前表单。', 'warn')
          finish('nothing-written')
        } }, '先不建库'),
        el('button', { id: 'device-gate-password', class: 'btn', type: 'button', onclick: () => paintPass(false) }, '使用主口令'),
        el('button', { id: 'device-gate-backup', class: 'btn primary', type: 'button', onclick: () => paintPass(true) }, '备份后启用免口令'),
      ),
    ])
  }
  paintExplain()
  dialog.showModal()
}

function requestDeviceVaultInit(candidate: VaultPayload): Promise<DeviceGateOutcome> {
  if (!needsDeviceVaultGate({ kind: platform.kind, vaultExists: model.vaultExists, protection: model.protection })) {
    return Promise.resolve('nothing-written')
  }
  if (cancelDeviceVaultGate) return Promise.resolve('nothing-written')
  return new Promise<DeviceGateOutcome>((resolve) => openDeviceGate(candidate, resolve))
}

type PersistOpts = { silent?: boolean; rerender?: boolean; createDevice?: boolean }

/**
 * 把一份负载交给保管层，并区分「忙」与「失败」。
 *
 * 旧的 `persist` 把三件事一起返回 false：没有会话负载（真失败）、已有一次写在跑（忙）、
 * 在改密/在恢复（忙）。忙被说成失败之后，`src/draft-writer.ts` 只会 notify('failed') 并留一个
 * 手动重试按钮，而 `#draft-lock-pending` 模态因此能把三条上锁路长期卡住。分类判定外提到
 * `src/persist-busy.ts`（纯函数、可在 node 环境单测），两条早退的**顺序与提示口径逐字保留**。
 */
async function persistDetailed(next: VaultPayload, opts: PersistOpts = {}): Promise<PersistResult> {
  const restoring = model.sheet?.kind === 'restoreSnapshot' && model.sheet.busy
  const blocked = persistBlockReason({
    hasPayload: !!model.payload,
    // 与 sessionIsCurrent 同一判据：不在列表视图就没有该写的会话
    viewApp: model.view === 'app',
    changingProtection: !!changingProtection,
    restoring,
    writesInFlight: writesInFlight > 0,
  })
  if (blocked) {
    // 只有「已有一次保存在途」才提醒；改密 / 恢复 / 无负载在旧实现里是静默早退，保持不打扰
    if (blocked === 'in-flight' && !opts.silent) toast('正在保存，请稍后重试。', 'warn')
    return persistBlockResult(blocked)
  }
  const epoch = sessionEpoch
  const before = model.payload
  // D：这台机器的第一个**免口令**库不再由任何一条普通写入静默建成 —— 必须先过强制备份闸门。
  // 这里只交回 'needs-backup'：不动 model、不写盘、不弹框（弹框是调用方的事，openSheet 里的
  // clear(host) 会吃掉调用方半张面板）。闸门建好库之后 model.vaultExists 为真，这条路不再来。
  if (!model.vaultExists && opts.createDevice && platform.kind === 'tauri' && model.protection === 'device') return 'needs-backup'
  const withStamp: VaultPayload = { ...next, updatedAt: Date.now() }
  writesInFlight++
  try {
    if (model.vaultExists) {
      await platform.vault.write(withStamp)
    } else {
      // 未设防会话（含浏览器模式）：只写内存，但仍走一遍与真库相同的校验，坏数据进不了会话
      const checked = validatePayload(withStamp)
      if (!checked.ok) throw new Error(checked.errors.join('；'))
    }
    // 会话已换 / 负载已被更新的保存取代：这条结果作废。报 'failed' 而不是 'saved' ——
    // 盘上确实写了一次，但内存里不是这一份，草稿仍须留在待存状态（旧实现同义：返回 false）。
    if (!sessionIsCurrent(epoch) || model.payload !== before) return 'failed'
    model.payload = withStamp
    if (opts.rerender !== false) renderAll()
    return 'saved'
  } catch (err) {
    if (!opts.silent) toast(`没能写入：${err instanceof Error ? err.message : String(err)}`, 'err')
    return 'failed'
  } finally {
    writesInFlight--
  }
}

/** 布尔壳：只需「成/没成」的调用点用它（'busy'、'failed'、'needs-backup' 都算没成）。 */
async function persist(next: VaultPayload, opts: PersistOpts = {}): Promise<boolean> {
  return (await persistDetailed(next, opts)) === 'saved'
}

// ---------------------------------------------------------------- 壳层设置（托盘 / 关窗到托盘 / 全局热键）

/**
 * 最近一次成功推给桌面壳的壳层设置。payload 会随上锁清空（doLock 置 null），但壳层此刻
 * 仍按这份缓存执行 —— 缓存不清，解锁/回到列表时靠它判断要不要重推。autostart 不在这条
 * 通道里：注册表只在用户明确保存设置时写一次，不随解锁反复落笔。
 */
let shellPrefsApplied: ShellPrefsView | null = null
let shellApplyQueue: Promise<void> = Promise.resolve()
let savingSettings = false

/**
 * 「开机自启」上一次朝哪个目标写过 OS 且**没成功**（null = 没有待补的尝试）。
 *
 * 与库里的 `settings.autostartEnabled` 是两件事：后者是**期望值**（权威、进 .lotp），
 * 前者是本会话对「注册表真写成什么样」的记账。混用就会说谎：`persist()` 先把新期望写进
 * 库，紧跟其后的 `setAutostart` IPC 失败，用户重开面板再保存时 `next === 库内旧值` →
 * 按库值判「没变化」→ 静默跳过注册表 → 面板照样报「已保存。」，而启动项从未落地。
 * 分开记账之后，只要还挂着一次失败的尝试，下一次保存就必须重试补写。
 * 判定内核与回归用例：`src/autostart.ts` / `tests/autostart.test.ts`。
 */
let autostartPending: boolean | null = null
// 只记本会话成功落到 OS 的值。初次恢复不能根据快照或未成功的自启请求修改注册表。
let autostartApplied: boolean | null = null

async function setLocalAutostart(stored: boolean, desired: boolean): Promise<string> {
  const decision = { stored, desired, pending: autostartPending }
  if (decideAutostartPush(decision) === 'skip') return ''
  try {
    await platform.shell.setAutostart(desired)
    autostartApplied = desired
    autostartPending = autostartPendingAfter(decision, true)
    return desired ? '开机自启项已写入并确认。' : '开机自启项已移除并确认。'
  } catch (err) {
    autostartPending = autostartPendingAfter(decision, false)
    throw new Error(`开机自启项未能${desired ? '写入' : '移除'}：${err instanceof Error ? err.message : String(err)}`)
  }
}

function currentShellPrefs(): ShellPrefsView | null {
  const s = model.payload?.settings
  if (!s) return null
  return {
    trayEnabled: s.trayEnabled,
    closeToTray: s.closeToTray,
    hotkeyEnabled: s.hotkeyEnabled,
    hotkeyAccelerator: s.hotkeyAccelerator,
  }
}

type ShellPushResult = { status: 'applied' | 'same' | 'no-payload' } | { status: 'failed'; error: string }

/**
 * 把库设置里的壳层部分推给桌面壳。与缓存一致就不重复推；失败（热键串非法或被占用、
 * 托盘不可用等）如实返回错误 —— 壳层只让失败的那个子项保持原状态，绝不假装注册成功。
 * 调用方负责把错误展示给人看：设置保存路径用面板内联文案，启动/解锁路径一律
 * pushShellSettingsLoud()（toast）—— 面板与壳层的现实不许长期失语。
 *
 * prefsOverride：设置保存路径必须传刚构造的 next。保存是 async，await persist 期间
 * 失焦锁可能触发（doLock 置 payload=null）——不传 override 就会走 'no-payload' 静默
 * 短路，壳层停在旧状态而面板报「已保存」，伪装成功（tray-check I 段实证过这条链）。
 * 启动/解锁路径不传：那时没有 payload 是正常场景（锁定态启动），返回 'no-payload' 即可。
 */
async function pushShellSettings(prefsOverride?: ShellPrefsView): Promise<ShellPushResult> {
  const prefs = prefsOverride ?? currentShellPrefs()
  if (!prefs) return { status: 'no-payload' }
  // 启动、保存、恢复和解锁可能紧邻；按请求顺序比较缓存并应用最后一次偏好。
  const result = shellApplyQueue.then(() => applyShellPrefs(prefs))
  shellApplyQueue = result.then(() => {})
  return result
}

async function applyShellPrefs(prefs: ShellPrefsView): Promise<ShellPushResult> {
  if (
    shellPrefsApplied &&
    shellPrefsApplied.trayEnabled === prefs.trayEnabled &&
    shellPrefsApplied.closeToTray === prefs.closeToTray &&
    shellPrefsApplied.hotkeyEnabled === prefs.hotkeyEnabled &&
    shellPrefsApplied.hotkeyAccelerator === prefs.hotkeyAccelerator
  ) {
    return { status: 'same' }
  }
  try {
    await platform.shell.apply(prefs)
    shellPrefsApplied = prefs
    return { status: 'applied' }
  } catch (err) {
    // 托盘可能已切换，热键才失败；此时旧缓存也不能再证明 OS 仍用原配置。
    shellPrefsApplied = null
    return { status: 'failed', error: err instanceof Error ? err.message : String(err) }
  }
}

/** 只在首次快照建库成功后执行。本机未成功改过自启时，重置期望即可。 */
async function applyNewVaultDefaults(settings: VaultSettings): Promise<string[]> {
  savingSettings = true
  try {
    autostartPending = null
    const previous = autostartApplied
    const autoFault = previous !== null && previous !== settings.autostartEnabled
      ? setLocalAutostart(previous, settings.autostartEnabled).then(() => '', (e: Error) => e.message)
      : ''
    const pushed = await pushShellSettings(settings)
    const faults = pushed.status === 'failed' ? [`托盘或热键：${pushed.error}`] : []
    const error = await autoFault
    if (error) faults.push(error)
    return faults
  } finally {
    savingSettings = false
  }
}

/**
 * 启动/解锁路径的重推：失败用 toast 说出来。没有这一层，设置面板保存时报过一次错、
 * 之后每次重启/解锁的重试都静默失败，面板会长期显示「热键已开」而壳层从未注册
 * —— 面板与现实失语，违背「不许假装注册成功」。toast-host 常驻，锁定屏外这些
 * 调用点都在 showView('app') 之后，必然可见。
 */
function pushShellSettingsLoud(): void {
  void pushShellSettings().then((r) => {
    if (r.status === 'failed') toast(`壳层设置未能生效：${r.error}`, 'err')
  })
}

// ---------------------------------------------------------------- 遮码

function toggleMask(): void {
  model.mask = !model.mask
  applyMaskButton()
  renderEntries()
}

function applyMaskButton(): void {
  const btn = $('btn-mask')
  if (!btn) return
  btn.hidden = (model.payload?.entries.length ?? 0) === 0
  btn.title = model.mask ? '显示验证码' : '遮住验证码'
  btn.setAttribute('aria-label', model.mask ? '显示验证码' : '遮住验证码')
  btn.setAttribute('aria-pressed', String(model.mask))
  btn.classList.toggle('on', model.mask)
  clear(btn)
  btn.appendChild(icon(model.mask ? 'i-eye-off' : 'i-eye'))
  btn.appendChild(el('span', { id: 'btn-mask-label' }, model.mask ? '显示' : '遮住'))
}

// ---------------------------------------------------------------- 通知

let toastTimer: number | null = null

function toast(text: string, kind: 'ok' | 'err' | 'warn' = 'ok'): void {
  const host = $('toast-host')
  if (!host) return
  clear(host)
  host.appendChild(el('div', { class: `toast${kind === 'ok' ? '' : ' warn'}` }, icon(kind === 'ok' ? 'i-check' : 'i-alert'), text))
  if (toastTimer !== null) clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => clear(host), 4000)
}

/**
 * 读库时被降级的便利字段（目前唯一来源是没填完的录入草稿，见 src/core/schema.ts 的两级口径）
 * —— 取走攒下的提示。文案不含值/长度/字段名（铁律②），只说实话：东西被丢了，其余照常打开。
 */
function loadNoticesText(): string | null {
  const n = takeLoadNotices()
  return n.length > 0 ? n.join('；') : null
}

/**
 * 把降级提示送到用户眼前。**只走非阻塞 toast**（`#toast-host` 是 role=status aria-live=polite）：
 * 铁律③ 不许在出码路径上弹阻塞框，一条「上次那段草稿没保住」更不值得挡路。
 * 注意 toast 是单条替换式的（上面 clear），所以调用点放在 renderAll 之后、
 * 且同一时刻只让一条消息占位。
 */
function reportLoadNotices(): void {
  const text = loadNoticesText()
  if (text) toast(text, 'warn')
}

// ---------------------------------------------------------------- 上锁

function requestAppLock(): void {
  if (model.view !== 'app') return
  if (changingProtection === 'password') { lockAfterEnable = true; return }
  if (changingProtection || firstMasterBusy || (model.sheet?.kind === 'restoreSnapshot' && model.sheet.busy)) {
    if (model.protection === 'password' && model.vaultExists) doLock()
    return
  }
  if (model.protection === 'device') {
    if (model.sheet) toast('应用锁未开启。可在设置中开启应用锁。', 'warn')
    else {
      openSheet({ kind: 'settings' })
      $('btn-enable-app-lock')?.focus()
    }
    return
  }
  doLock()
}

function doLock(): void {
  if (model.view !== 'app') return
  if (changingProtection === 'password' && model.protection === 'device') lockAfterEnable = true
  if (!model.vaultExists || model.protection === 'device') return
  cancelDeviceVaultGate?.()
  if (accountDraftWriter.dirty()) {
    if ($('draft-lock-pending')) return
    const status = el('p', { role: 'status' }, '正在保存草稿并上锁…')
    const retry = el('button', { class: 'btn primary', type: 'button', hidden: true }, '重试保存并上锁')
    // 常驻逃生口。没有它，写盘持续失败时这张模态会把空闲锁、失焦/后台锁、托盘与 Ctrl+L 三条路
    // 全变成上面那个 `if ($('draft-lock-pending')) return` 的 no-op —— 想锁都锁不上。
    // 它只做**本地放弃**（清待存 + 打断在等的重试），随后走的还是下面同一条 doLock 同步清理序列，
    // 锁语义一点不放松：丢的是这份没填完的输入，不是锁。
    const discardLock = el('button', { class: 'btn', type: 'button' }, '丢弃草稿并立即上锁')
    const cover = el('dialog', { class: 'draft-lock-cover', id: 'draft-lock-pending', 'aria-label': '保存草稿并上锁',
      oncancel: (ev: Event) => ev.preventDefault() }, status, el('div', { class: 'actions' }, retry, discardLock)) as HTMLDialogElement
    document.body.appendChild(cover)
    cover.showModal()
    const dismiss = () => {
      cover.close()
      cover.remove()
    }
    const saveAndLock = async () => {
      retry.hidden = true
      status.textContent = '正在保存草稿并上锁…'
      if (await flushAccountDraft()) {
        dismiss()
        doLock()
      } else {
        // 状态行只说实话：这次没能写入，两条出口（重试 / 丢弃并立即上锁）都在这里
        status.textContent = '草稿没能写入。可以重试，或直接丢弃这份还没落盘的输入立即上锁。'
        retry.hidden = false
        retry.focus()
      }
    }
    retry.addEventListener('click', () => void saveAndLock())
    discardLock.addEventListener('click', () => {
      accountDraftWriter.discard()
      dismiss()
      doLock()
    })
    void saveAndLock()
    return
  }
  // 先废掉在途异步结果并同步清空前端敏感状态；后端锁 IPC 允许 pending 或失败。
  sessionEpoch += 1
  pendingDraft = null
  firstMasterBusy = false
  model.payload = null
  model.codes.clear()
  model.revealed.clear()
  model.query = ''
  const search = $('search') as HTMLInputElement | null
  if (search) search.value = ''
  teardownDialogImmediately()
  // 隐藏的 #entries 里还留着上一帧渲染出去的验证码文字：showView 只把 #stage 置 hidden、不重绘，
  // refreshCodes 在非 app 视图又直接早退（src/app.ts 的函数头），所以不就地擦掉就有一个**仍然有效**
  // 的码留在隐藏 DOM 里 —— 肉眼看不见不等于拿不到。详情码与表单预览都在 dialog-host 内，
  // 上面那行已经清掉，不重复处理；解锁走 renderAll → renderEntries 重建，擦除对后续显示零副作用。
  scrubCodeCells(document.querySelectorAll<HTMLElement>('#entries [data-code]'))
  model.unlockError = null
  changedMasterWhileLocked = false
  const password = $('lk-pw') as HTMLInputElement | null
  if (password) {
    password.value = ''
    if (password.type === 'text') password.closest('.pw-wrap')?.querySelector<HTMLButtonElement>('.pw-eye')?.click()
  }
  showView('locked')
  // 已经遮住并清空前端；改密结束后再释放后端密钥，避免晚完成的改密重新打开会话。
  if (changingProtection === 'rekey') return
  void platform.vault.lock().catch(() => {
    /* 已经锁了或后端不可用：前端保持已锁，不回填 payload */
  })
}

// ---------------------------------------------------------------- 对话框

let previewTimer: number | null = null

function stopPreviewTimer(): void {
  if (previewTimer !== null) {
    window.clearInterval(previewTimer)
    previewTimer = null
  }
}

/** 锁定前的同步清理；顺序是承重约束，不能改成延迟回收。 */
function teardownDialogImmediately(): void {
  stopPreviewTimer()
  const host = $('dialog-host')
  if (host) clear(host)
  model.sheet = null
  dialogFocusStack.length = 0
  setModalInert(false)
  closeEntryMenus()
}

// —— 对话框焦点管理 ——
// 打开：把触发元素记进栈、背景 inert、焦点移入对话框（优先表单控件）；
// Tab/Shift+Tab 在对话框内循环；关闭：焦点归还触发元素（触发元素已被移除时
// 沿栈回退到仍连着文档的那一个 —— 设置→换主口令 的嵌套链不丢焦）。
type DialogFocusRecord = { trigger: HTMLElement | null }
const dialogFocusStack: DialogFocusRecord[] = []

function focusablesWithin(root: ParentNode): HTMLElement[] {
  const nodes = Array.from(
    root.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'),
  )
  return nodes.filter((n) => !n.hasAttribute('disabled') && n.getClientRects().length > 0)
}

function setModalInert(on: boolean): void {
  for (const id of ['top', 'stage', 'foot', 'view-locked', 'view-boot']) {
    const n = $(id)
    if (n) n.inert = on
  }
}

function focusDialog(scrim: HTMLElement): void {
  const dialog = scrim.querySelector<HTMLElement>('.dialog')
  if (!dialog) return
  const all = focusablesWithin(dialog)
  // 首选表单控件（口令/名称框），其次内容区第一个可聚焦元素；都没有就让对话框本体接住焦点
  const target = all.find((n) => n.matches('input, textarea, select')) ?? all.find((n) => n.closest('.dialog-head') === null)
  ;(target ?? dialog).focus()
}

function installFocusTrap(scrim: HTMLElement): void {
  scrim.addEventListener('keydown', (ev: KeyboardEvent) => {
    if (ev.key !== 'Tab') return
    const dialog = scrim.querySelector('.dialog')
    if (!dialog) return
    const items = focusablesWithin(dialog)
    if (items.length === 0) return
    const first = items[0] as HTMLElement
    const last = items[items.length - 1] as HTMLElement
    const active = document.activeElement
    const inside = active instanceof HTMLElement && dialog.contains(active)
    if (ev.shiftKey) {
      if (!inside || active === first) {
        ev.preventDefault()
        last.focus()
      }
    } else if (!inside || active === last) {
      ev.preventDefault()
      first.focus()
    }
  })
}

function openSheet(sheet: Sheet, trigger?: HTMLElement | null): void {
  stopPreviewTimer()
  model.sheet = sheet
  const host = $('dialog-host')
  if (!host) return
  dialogFocusStack.push({ trigger: trigger ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null) })
  clear(host)
  const body =
    sheet.kind === 'add'
      ? sheetAdd(null)
      : sheet.kind === 'edit'
        ? sheetEdit(sheet.id, sheet.openRecovery)
        : sheet.kind === 'settings'
          ? sheetSettings()
          : sheet.kind === 'detail'
            ? sheetDetail(sheet.id)
            : sheet.kind === 'appLock'
              ? sheetAppLock(sheet.enable)
              : sheet.kind === 'snapshotPassword'
                ? sheetSnapshotPassword()
            : sheet.kind === 'master'
              ? sheetMaster()
              : sheet.kind === 'firstMaster'
                ? sheetFirstMaster()
                : sheet.kind === 'resumeDraft'
                  ? dialogShell(sheet.draft.title, sheet.draft.sub, ...sheet.draft.body)
                  : sheet.kind === 'import'
                ? sheetImport()
                : sheet.kind === 'exportAegis'
                  ? sheetExportAegis()
                  : sheet.kind === 'exportMigration'
                    ? sheetExportMigration()
                      : sheet.kind === 'exportPlain'
                        ? sheetExportPlain()
                        : sheet.kind === 'restoreSnapshot'
                          ? sheetRestoreSnapshot(sheet)
                          : sheetDelete(sheet.id)
  if (sheet.kind === 'detail' && body instanceof HTMLElement) body.dataset.detailId = sheet.id
  const scrim = el(
    'div',
    { class: 'scrim', onclick: (ev: MouseEvent) => { if (ev.target === ev.currentTarget) requestCloseDialog() } },
    body,
  )
  installFocusTrap(scrim)
  host.appendChild(scrim)
  setModalInert(true)
  focusDialog(scrim)
  if (sheet.kind === 'settings') renderTimebase()
}

function replaceDialogContent(body: HTMLElement): void {
  const scrim = $('dialog-host')?.firstElementChild
  if (!scrim) return
  clear(scrim as HTMLElement)
  ;(scrim as HTMLElement).appendChild(body)
  focusDialog(scrim as HTMLElement)
}

function requestCloseDialog(): void {
  if (savingAccount) return
  if (changingProtection || exportingSnapshot || firstMasterBusy || (model.sheet?.kind === 'restoreSnapshot' && model.sheet.busy)) return
  if (model.sheet?.kind === 'add' && accountDraftWriter.dirty()) {
    const sheet = model.sheet
    void flushAccountDraft().then((ok) => { if (ok && model.sheet === sheet) closeDialog() })
    return
  }
  if (model.sheet?.kind === 'firstMaster') resumeFirstDraft()
  else closeDialog()
}

function closeDialog(): void {
  if (changingProtection || exportingSnapshot) return
  stopPreviewTimer()
  const host = $('dialog-host')
  if (!host) return
  const scrim = host.firstElementChild as HTMLElement | null
  if (!scrim) {
    model.sheet = null
    setModalInert(false)
    return
  }
  scrim.classList.add('closing')
  const closing = scrim
  const focusRecord = dialogFocusStack.pop() ?? null
  window.setTimeout(() => {
    // 只清理「正在收起」的这一层：若 150ms 内已开新对话框（如 设置→换主口令），别把它误删
    if ($('dialog-host')?.firstElementChild === closing) {
      clear(host)
      model.sheet = null
      setModalInert(false)
      // 焦点归还触发元素；触发元素已随旧对话框移除时沿栈回退（嵌套链不丢焦）
      let rec = focusRecord
      let restored = false
      while (rec) {
        const t = rec.trigger
        if (t && t.isConnected) {
          t.focus()
          restored = true
          break
        }
        rec = dialogFocusStack.pop() ?? null
      }
      // 详情置顶会重绘背景列表，原触发器已断开；回退到当前页面标题而不是 body。
      if (!restored) $(model.tab === 'backup' ? 'backup-title' : 'main-title')?.focus()
    }
  }, 150)
}

/**
 * 对话框骨架：head 与底栏固定，内容进 .dialog-body 内滚。
 *
 * 为什么把顶层 .actions 抽出来当 footer：720×760 下设置面板的「保存设置」连同错误槽
 * 全被顶出首屏（视觉评审实锤：截图 y=760 正切在「开机自启」行），minHeight=560 更甚。
 * 主行动按钮不该是"先滚一段才能看见"的东西 —— 底栏固定后，标题、表单区、保存区各就各位。
 * 只认**内容最末一个顶层** .actions；嵌在 form/field-block 里的动作行留在原处。
 */
function dialogShell(title: string, sub: string, ...content: unknown[]): HTMLElement {
  const items = content.filter((c) => c instanceof Node) as Node[]
  let foot: HTMLElement | null = null
  for (let i = items.length - 1; i >= 0; i--) {
    const n = items[i] as HTMLElement
    if (n.nodeType === Node.ELEMENT_NODE && n.classList.contains('actions')) {
      foot = n
      items.splice(i, 1)
      break
    }
  }
  return el(
    'div',
    { class: `dialog${title === '设置主口令' ? ' first-master' : ''}`, role: 'dialog', 'aria-modal': 'true', 'aria-label': title, tabindex: -1 },
    el(
      'div',
      { class: 'dialog-head' },
      el('div', {}, el('h2', {}, title), sub ? el('p', { class: 'sub' }, sub) : null),
      el('button', { class: 'iconbtn', title: '关闭', 'aria-label': '关闭', onclick: () => requestCloseDialog() }, icon('i-x')),
    ),
    el('div', { class: 'dialog-body' }, ...items),
    foot ? el('div', { class: 'dialog-foot' }, foot) : null,
  )
}

type Field = { node: HTMLElement; input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement }

/** 表单控件唯一 id 的发号器：label[for] 与控件程序化关联（可访问名称）用。 */
let fieldSeq = 0
function fieldId(prefix: string): string {
  fieldSeq += 1
  return `${prefix}-${fieldSeq}`
}

/** 对话框/表单的消息槽位：常驻一行高，role=alert 让错误被读屏立刻播报。 */
function msgSlot(): HTMLElement {
  return el('p', { class: 'msg', role: 'alert' })
}

function field(label: string, value: string, attrs: Record<string, unknown> = {}): Field {
  const input = el('input', { type: 'text', id: fieldId('f'), value, ...attrs }) as HTMLInputElement
  return { node: el('div', { class: 'field-block' }, el('label', { for: input.id }, label), input), input }
}

function area(label: string, value: string, attrs: Record<string, unknown> = {}): Field {
  // textarea 的初值必须走 value/defaultValue；setAttribute('value', …) 不会填充编辑框。
  const input = el('textarea', { id: fieldId('f'), ...attrs }) as HTMLTextAreaElement
  input.value = value
  input.defaultValue = value
  return { node: el('div', { class: 'field-block' }, el('label', { for: input.id }, label), input), input }
}

function numberField(label: string, value: number, min: number, max: number): Field {
  const input = el('input', { type: 'number', id: fieldId('f'), value: String(value), min: String(min), max: String(max), step: '1' }) as HTMLInputElement
  return { node: el('div', { class: 'field-block' }, el('label', { for: input.id }, label), input), input }
}

function selectField(label: string, options: [string, string][], value: string, id?: string): Field {
  const input = el(
    'select',
    { id: id ?? fieldId('f') },
    ...options.map(([v, t]) => el('option', { value: v, selected: v === value }, t)),
  ) as HTMLSelectElement
  return { node: el('div', { class: 'field-block' }, el('label', { for: input.id }, label), input), input }
}

function num(f: Field, fallback: number): number {
  const raw = (f.input as HTMLInputElement).value.trim()
  if (raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? Math.trunc(n) : NaN
}

/**
 * 口令输入行（本轮可访问性收口）：
 *  · label[for] 程序化关联 —— 点标签能聚焦、读屏有名字，不再靠 placeholder 充当可访问名称；
 *  · 「显示/遮住」切换按钮补 aria-pressed —— 全 App 六处口令框从此同一口径（原先只有
 *    Aegis 导出一处有，等于对「口令该不该让人看一眼」给了两种答案）；
 *  · Caps Lock 提示：这个 App 没有忘记密码找回，caps lock 开着静默输错是最疼的坑。
 * id 可由调用方钉死（锁定屏要 #lk-pw，脚本与 showView 都认它）。
 */
/** HTML 标准的 autocomplete 取值（WHATWG 定义的字面量，给密码管理器看的提示，不是任何凭据）。 */
const AUTOCOMPLETE_NEW = 'new-password'
const AUTOCOMPLETE_CURRENT = 'current-password'

function passwordField(
  label: string,
  placeholder: string,
  opts: { autocomplete?: string; id?: string } = {},
): { node: HTMLElement; input: HTMLInputElement } {
  const id = opts.id ?? fieldId('pw')
  const input = el('input', {
    id,
    type: 'password',
    autocomplete: opts.autocomplete ?? AUTOCOMPLETE_NEW,
    placeholder,
    'aria-describedby': `${id}-caps`,
  }) as HTMLInputElement
  const eye = el(
    'button',
    { class: 'iconbtn pw-eye', type: 'button', title: '显示口令', 'aria-label': '显示口令', 'aria-pressed': 'false' },
    icon('i-eye'),
  )
  eye.addEventListener('click', () => {
    const reveal = input.type === 'password'
    input.type = reveal ? 'text' : 'password'
    clear(eye)
    eye.appendChild(icon(reveal ? 'i-eye-off' : 'i-eye'))
    const text = reveal ? '遮住口令' : '显示口令'
    eye.title = text
    eye.setAttribute('aria-label', text)
    eye.setAttribute('aria-pressed', String(reveal))
    input.focus()
  })
  const caps = el('span', { class: 'field-hint caps-hint', id: `${id}-caps`, hidden: true }, '⇪ Caps Lock 开着')
  const readCaps = (ev: KeyboardEvent): void => {
    caps.hidden = !ev.getModifierState('CapsLock')
  }
  input.addEventListener('keydown', readCaps)
  input.addEventListener('keyup', readCaps)
  input.addEventListener('blur', () => {
    caps.hidden = true
  })
  const node = el('div', { class: 'field-block' }, el('label', { for: id }, label), el('div', { class: 'pw-wrap' }, input, eye), caps)
  return { node, input }
}

// —— 添加 / 编辑 ——
/** 已存值仅在查看时放入只读框；替换框只接收本次输入，留空会沿用原值。 */
function storedField(
  replacement: Field, kind: 'secret' | 'recovery', label: string, saved: string, status: string,
  open = false, clearOnSave?: HTMLInputElement,
): HTMLElement {
  const content = el('div', { id: fieldId('protected') })
  const view = el('button', { class: 'btn small', type: 'button', 'aria-controls': content.id })
  const replace = el('button', { class: 'btn small', type: 'button', 'aria-controls': content.id })
  const group = el('div', { class: 'protected-field', role: 'group', 'aria-label': label, 'data-protected-field': kind },
    el('div', { class: 'protected-controls' }, el('strong', {}, label), el('span', {}, status), view, replace), content)
  let mode: 'hidden' | 'view' | 'replace' = 'hidden'
  function render(next: typeof mode, focus = true): void {
    const hadReplacement = replacement.input.value !== ''
    replacement.input.value = ''
    content.replaceChildren()
    mode = next
    view.hidden = !saved || mode === 'replace'
    view.textContent = mode === 'view' ? `收起${label}` : `查看${label}`
    view.setAttribute('aria-expanded', String(mode === 'view'))
    replace.textContent = mode === 'replace' ? '取消替换' : `${saved ? '替换' : '填写'}${label}`
    replace.setAttribute('aria-label', mode === 'replace' ? `取消替换${label}` : replace.textContent)
    replace.setAttribute('aria-expanded', String(mode === 'replace'))
    if (mode === 'view') {
      const shown = area(`已存${label}`, '', { readonly: true, rows: '2', spellcheck: 'false', autocomplete: 'off' })
      shown.input.value = saved
      content.append(shown.node)
      if (focus) shown.input.focus()
    } else if (mode === 'replace') {
      content.append(replacement.node)
      if (focus) replacement.input.focus()
    }
    if (hadReplacement) replacement.input.dispatchEvent(new Event('input'))
  }
  view.addEventListener('click', () => render(mode === 'view' ? 'hidden' : 'view'))
  replace.addEventListener('click', () => render(mode === 'replace' ? 'hidden' : 'replace'))
  clearOnSave?.addEventListener('change', () => {
    render('hidden')
    group.hidden = clearOnSave.checked
  })
  render(open ? (saved ? 'view' : 'replace') : 'hidden', false)
  return group
}

function withoutAccountDraft(payload: VaultPayload): VaultPayload {
  const next = { ...payload }
  delete next.accountDraft
  return next
}

const accountDraftWriter = createDraftWriter(async (draft) => {
  if (!model.payload || model.view !== 'app') return 'failed'
  if (!draft && !model.payload.accountDraft) return 'saved'
  const next = draft ? { ...model.payload, accountDraft: draft } : withoutAccountDraft(model.payload)
  const r = await persistDetailed(next, { silent: true, rerender: false, createDevice: true })
  if (import.meta.env.DEV && r === 'needs-backup') {
    // 不可达分支（钉住的是红线，不是防御性摆设）：草稿写入只在 canSaveDraft 为真时才可能发生，
    // 而它要求 model.vaultExists；'needs-backup' 只属于「还没建库」那条路。真拿到就说明有人给
    // persist 新增了早退 —— 它必须按 'failed' 处理（见 draftWriteOutcome），绝不允许被当 'busy' 无限重试。
    console.assert(false, '草稿写入拿到了当前不会产生的 needs-backup')
  }
  return draftWriteOutcome(r)
}, (state) => {
  const status = $('account-draft-status')
  if (status) {
    // 'retrying' 是**忙**的口径：本机另有一条写在跑 / 在改密 / 在恢复，稍后会自动重试，
    // 不许再把它写成「保存失败」并只留一个手动重试按钮。
    status.textContent = state === 'saved' ? '草稿已保存在本机'
      : state === 'saving' ? '正在保存草稿…'
      : state === 'retrying' ? '这台机器正忙（有保存在跑），草稿会自动重试…'
      : '草稿保存失败，请重试。'
  }
  const retry = $('retry-account-draft')
  if (retry) retry.hidden = state !== 'failed'
})

let savingAccount = false

function resumeAccountDraft(): void {
  if (model.view === 'app' && !model.sheet && model.payload?.accountDraft) openSheet({ kind: 'add' })
}

function flushAccountDraft(): Promise<boolean> {
  return accountDraftWriter.flush()
}

async function finishPendingWork(): Promise<boolean> {
  cancelDeviceVaultGate?.()
  while (writesInFlight || savingAccount || changingProtection || savingSettings || firstMasterBusy ||
    (model.sheet?.kind === 'restoreSnapshot' && model.sheet.busy)) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  const saved = await flushAccountDraft()
  if (!saved) toast('草稿未能写入，窗口已保留。请重试或放弃草稿。', 'err')
  return saved
}

function sheetAdd(entry: TotpEntry | null, openRecovery = false): HTMLElement {
  // D：草稿只在**已经有库**的时候自动存。少了 `|| model.protection === 'device'` 这一路，
  // 「敲第一个字」就再也不会顺着 writer → persistDetailed 把这台机器的第一个免口令库静默建起来；
  // 建库必须走显式交候选（〔加入保管库〕/〔保存设置〕/导入并入），那里才有强制备份闸门。
  const canSaveDraft = !entry && platform.kind === 'tauri' && model.vaultExists
  const draft = canSaveDraft ? model.payload?.accountDraft : undefined
  const f = {
    issuer: field('名称（如 GitHub）', entry?.issuer ?? draft?.issuer ?? '', { placeholder: 'GitHub' }),
    account: field('账号（可空）', entry?.accountName ?? draft?.accountName ?? '', { placeholder: 'you@example.com' }),
    secret: area(entry ? '新密钥（留空保留原值）' : '密钥或 otpauth:// 链接', draft?.secret ?? '', {
      placeholder: '粘贴设置密钥或 otpauth:// 链接',
      rows: entry ? '2' : '3',
    }),
    algo: selectField('算法', HOTP_ALGOS.map((a) => [a, a] as [string, string]), entry?.algo ?? 'SHA1'),
    digits: numberField('位数', entry?.digits ?? 6, MIN_DIGITS, MAX_DIGITS),
    period: numberField('周期（秒）', entry?.period ?? 30, 1, 3600),
    epoch: numberField('起点 T0（Unix 秒）', entry?.epoch ?? 0, -2_147_483_648, 2_147_483_647),
    recovery: area(entry ? '新恢复码（一行一个，留空保留原值）' : '恢复码（可空，一行一个）', draft?.recoveryCodes ?? '', {
      rows: '2',
      placeholder: '一行一个，按原样保存',
      autocomplete: 'off',
      spellcheck: 'false',
    }),
  }
  const clearRecovery = el('input', { type: 'checkbox', id: 'clear-recovery' }) as HTMLInputElement
  const clearRecoveryRow = el('label', { class: 'check-row', for: 'clear-recovery', hidden: !entry?.recoveryCodes }, clearRecovery, el('span', {}, '清除已存恢复码'))
  const msg = msgSlot()
  const previewCode = el('div', { class: 'pv-code mono', id: 'pv-code' }, '······')
  const previewCaption = el('div', { class: 'pv-cap', id: 'pv-cap' })
  const preview = el('div', { class: 'pv', hidden: true }, previewCode, previewCaption)
  let previewRevision = 0

  // 恢复码缺口提醒（v1.1 第 4 项）：非阻塞一行提示，渲染在 issuer 字段正下方，
  // 可点「知道了，不再提醒」关闭 —— 不挡表单、不禁用保存、不进 toast/横幅/抽屉。
  // 匹配源 = issuer 输入框值 ∪ otpauth 链接解析出的 issuer（判定内核 src/core/recoveryhint.ts）。
  // 已 ack 的条目不再显示；保存时点过「知道了」才写 recoveryHintAckedAt，未点保持 null ——
  // 提示只会在用户主动打开的编辑表单里复现，轰炸面被结构性限定。
  let hintAcked = (entry?.recoveryHintAckedAt ?? null) !== null
  let hintClicked = false
  const hintRow = el(
    'p',
    { class: 'field-hint', hidden: true },
    el('span', {}, RECOVERY_HINT_TEXT),
    el(
      'button',
      {
        class: 'linklike',
        type: 'button',
        onclick: () => {
          hintClicked = true
          hintAcked = true
          hintRow.hidden = true
        },
      },
      '知道了，不再提醒',
    ),
  )
  const refreshHint = (): void => {
    if (hintAcked) {
      hintRow.hidden = true
      return
    }
    // 与 updatePreview 同款 editingKeep 口径：编辑态密钥留空 = 用库内密钥解析（issuer 走 fallback）
    const raw = f.secret.input.value
    const editingKeep = entry !== null && raw.trim() === ''
    const parsed = parseCredentialInput(editingKeep ? (entry?.secretBase32 ?? '') : raw, {
      issuer: f.issuer.input.value,
      accountName: f.account.input.value,
    })
    const uriIssuer = parsed.ok ? parsed.uri.issuer : undefined
    hintRow.hidden = !(needsRecoveryHint(f.issuer.input.value) || (uriIssuer !== undefined && needsRecoveryHint(uriIssuer)))
  }

  const updatePreview = (): void => {
    if (!preview.isConnected) return
    const revision = ++previewRevision
    refreshHint()
    // 编辑态密钥留空 = 沿用库里已有密钥：预览照常出码并标注来源，改名称也能核对码
    const raw = f.secret.input.value
    const editingKeep = entry !== null && raw.trim() === ''
    const parsed = parseCredentialInput(editingKeep ? (entry?.secretBase32 ?? '') : raw, {
      issuer: f.issuer.input.value,
      accountName: f.account.input.value,
    })
    const block = f.secret.node as HTMLElement
    block.classList.remove('invalid')
    preview.hidden = true
    msg.className = 'msg'
    msg.textContent = ''
    if (!parsed.ok) {
      if (raw.trim() !== '') {
        block.classList.add('invalid')
        msg.classList.add('err')
        msg.textContent = parsed.error + (parsed.hint ? `\n${parsed.hint}` : '')
      }
      stopPreviewTimer()
      return
    }
    const useUri = /^otpauth:\/\//i.test(raw.trim())
    const algo = (useUri ? parsed.uri.algo : ((f.algo.input as HTMLSelectElement).value as HotpAlgo)) ?? 'SHA1'
    const digits = useUri ? parsed.uri.digits : num(f.digits, 6)
    const period = useUri ? parsed.uri.period : num(f.period, 30)
    const epoch = useUri ? parsed.uri.epoch : num(f.epoch, 0)
    void (async () => {
      const now = trustedNowMs(model.clock, Date.now())
      try {
        const code = await totpAtStep(parsed.uri.secret, timeStep(now, period, epoch), digits, algo)
        if (revision !== previewRevision || !preview.isConnected) return
        previewCode.textContent = model.mask ? MASKED_CODE_TEXT : groupCode(code)
        previewCaption.textContent = `${algo} · ${digits} 位 · ${period}s · 剩 ${secondsRemaining(now, period, epoch)}s${useUri ? '（参数取自链接）' : editingKeep ? '（使用已存密钥）' : ''}`
        preview.hidden = false
        msg.classList.add(parsed.uri.warnings.length ? 'warn' : 'ok')
        msg.textContent = parsed.uri.warnings.join('\n') || '解析成功'
      } catch (err) {
        if (revision !== previewRevision || !preview.isConnected) return
        preview.hidden = true
        msg.classList.add('err')
        msg.textContent = err instanceof Error ? err.message : String(err)
      }
    })()
    if (previewTimer === null) previewTimer = window.setInterval(updatePreview, 1000)
  }

  f.secret.input.addEventListener('input', updatePreview)
  f.issuer.input.addEventListener('input', refreshHint)
  if (entry || draft?.secret) queueMicrotask(updatePreview)

  const discard = el('button', { class: 'btn', type: 'button', onclick: () => {
    if (!canSaveDraft) { closeDialog(); return }
    form.inert = true
    accountDraftWriter.update(null)
    void accountDraftWriter.flush().then((ok) => { form.inert = false; if (ok) closeDialog() })
  } }, draft ? '放弃草稿' : '取消')

  const form = el(
    'form',
    {
      onsubmit: (ev: Event) => {
        ev.preventDefault()
        const secretRaw = f.secret.input.value.trim()
        if (!entry && !secretRaw) {
          msg.className = 'msg err'
          msg.textContent = '请填写密钥或 otpauth:// 链接'
          return
        }
        let algo: HotpAlgo
        let digits: number
        let period: number
        let epoch: number
        let base32: string
        if (entry && !secretRaw) {
          // 编辑：密钥留空 = 不改
          algo = (f.algo.input as HTMLSelectElement).value as HotpAlgo
          digits = num(f.digits, entry.digits)
          period = num(f.period, entry.period)
          epoch = num(f.epoch, entry.epoch)
          base32 = entry.secretBase32
        } else {
          const parsed = parseCredentialInput(f.secret.input.value, {
            issuer: f.issuer.input.value,
            accountName: f.account.input.value,
          })
          if (!parsed.ok) {
            msg.className = 'msg err'
            msg.textContent = parsed.error + (parsed.hint ? `\n${parsed.hint}` : '')
            return
          }
          algo = useUri(parsed) ? parsed.uri.algo : ((f.algo.input as HTMLSelectElement).value as HotpAlgo)
          digits = useUri(parsed) ? parsed.uri.digits : num(f.digits, 6)
          period = useUri(parsed) ? parsed.uri.period : num(f.period, 30)
          epoch = useUri(parsed) ? parsed.uri.epoch : num(f.epoch, 0)
          base32 = parsed.uri.secretBase32
        }
        if (!Number.isFinite(digits) || !Number.isFinite(period) || period <= 0) {
          msg.className = 'msg err'
          msg.textContent = '位数与周期都必须是有效数字。'
          return
        }
        void (async () => {
          if (form.inert || !model.payload) return
          form.inert = true
          savingAccount = true
          const epochAtSubmit = sessionEpoch
          try {
            if (canSaveDraft && !await accountDraftWriter.flush()) return
            if (!model.payload || !sessionIsCurrent(epochAtSubmit) || !form.isConnected) return
            const now = Date.now()
            if (entry) {
              const updated: TotpEntry = {
                ...entry,
                issuer: f.issuer.input.value.trim(),
                accountName: f.account.input.value.trim(),
                secretBase32: base32,
                algo,
                digits,
                period,
                epoch,
                note: entry.note,
                // 恢复码提醒 ack：本次点了「知道了」写当前时刻；没点则保留原值（含 null）
                recoveryHintAckedAt: hintClicked ? now : entry.recoveryHintAckedAt,
                recoveryCodes: clearRecovery.checked ? '' : f.recovery.input.value.trim() === '' ? entry.recoveryCodes : normalizeRecoveryCodes(f.recovery.input.value),
                updatedAt: now,
              }
              const ok = await commitCandidate({ ...model.payload, entries: model.payload.entries.map((x) => (x.id === entry.id ? updated : x)) }, updatePreview)
              if (ok) {
                closeDialog()
                toast(model.vaultExists ? '修改已保存' : '修改已暂存，刷新后清除')
              }
            } else {
              // otpauth 链接里的 issuer/账号补在名称框留空处
              const parsed = parseCredentialInput(f.secret.input.value, { issuer: f.issuer.input.value, accountName: f.account.input.value })
              const uriIssuer = parsed.ok ? parsed.uri.issuer : undefined
              const uriAccount = parsed.ok ? parsed.uri.accountName : undefined
              const made = makeEntry(
                {
                  issuer: f.issuer.input.value.trim() || uriIssuer || '',
                  accountName: f.account.input.value.trim() || uriAccount || '',
                  secretBase32: base32,
                  algo,
                  digits,
                  period,
                  epoch,
                  note: '',
                  // 录入路径：只有点过「知道了」才视为已送达；否则 null，重开编辑表单时复现
                  recoveryHintAckedAt: hintClicked ? now : null,
                  recoveryCodes: normalizeRecoveryCodes(f.recovery.input.value),
                },
                now,
              )
              const ok = await commitCandidate({ ...withoutAccountDraft(model.payload), entries: [...model.payload.entries, made] }, updatePreview)
              if (ok) {
                closeDialog()
                if (ok === 'saved') toast(model.vaultExists ? '账号已添加' : '账号已暂存，刷新后清除')
              }
            }
          } finally { savingAccount = false; form.inert = false }
        })()
      },
    },
    // 最常见路径「粘贴链接」放第一位；实时预览跟在密钥框正下方，反馈与输入同位
    f.issuer.node,
    f.account.node,
    entry ? storedField(f.secret, 'secret', '密钥', entry.secretBase32, '已设置') : f.secret.node,
    preview,
    msg,
    hintRow,
    entry
      ? storedField(f.recovery, 'recovery', '恢复码', entry.recoveryCodes ?? '',
          entry.recoveryCodes ? `已保存 ${recoveryCodeCount(entry)} 行` : '未保存', openRecovery, clearRecovery)
      : f.recovery.node,
    clearRecoveryRow,
    // 外层按平台分叉，不能整行挂在 canSaveDraft 里：恰好是「还没建库、最需要说实话」的时候
    // canSaveDraft 为假，整行不渲染就等于什么也没告诉用户。浏览器模式不渲染这行 —— 它根本没有
    // 落盘库，给它一个备份/建库入口是骗人（页面底部另有「浏览器内存演示」说明）。
    platform.kind === 'tauri'
      ? canSaveDraft
        ? el('div', { class: 'draft-status' },
            el('span', { id: 'account-draft-status', role: 'status' }, draft ? '已恢复上次录入的草稿' : ''),
            el('button', { class: 'linklike', id: 'retry-account-draft', type: 'button', hidden: true, onclick: () => void accountDraftWriter.flush() }, '重试'),
          )
        // 还没建库：直说草稿不会自动存，并把入口指到真正会触发强制备份闸门的那个按钮上。
        // 这里不放「现在备份」——建库必然由下一次显式交候选触发同一个闸门；在这个已经填了一半的
        // 表单里另开一条只建库的口子，草稿监听器（构建期绑定）会变成陈旧状态，白多一份丢输入的风险。
        // 只想先建库不交账号的用户走 设置 →「开启应用锁」（那条路建的是口令库，本来就有逃生凭证）。
        : el('div', { class: 'draft-status' },
            el('span', { id: 'account-draft-status', role: 'status' },
              '这台机器还没建立保管库：点「加入保管库」会先要求导出一份带口令的备份，之后草稿才会自动保存。'),
          )
      : null,
    el(
      'div',
      { class: 'actions' },
      discard,
      el('button', { class: 'btn primary', type: 'submit' }, entry ? '保存修改' : '加入保管库'),
    ),
  )
  if (canSaveDraft) form.addEventListener('input', () => {
    const value: AccountDraft = { issuer: f.issuer.input.value, accountName: f.account.input.value,
      secret: f.secret.input.value, recoveryCodes: f.recovery.input.value }
    const filled = Object.values(value).some((field) => field.length > 0)
    discard.textContent = filled ? '放弃草稿' : '取消'
    accountDraftWriter.update(filled ? value : null)
  })
  const sub = entry
    ? ''
    : canSaveDraft ? '草稿自动保存，确认后加入列表。'
      : platform.kind !== 'tauri' ? '浏览器内存演示：不加密、不落盘，刷新或关闭即丢失。'
      // 还没建库时两种保护方式长得不一样，不能再共用一句「需设置主口令」：
      // 免口令这条路第一次保存必然先被强制导出一份带口令的快照。
      : model.protection === 'device'
        ? '第一次保存要先建立保管库：这台设备默认免口令，换机没有任何找回通道 —— 所以会先让你导出一份带口令的备份；也可以改用主口令。'
        : '第一次保存需设置主口令，以后用它解锁。'
  return dialogShell(entry ? '编辑条目' : '添加账号', sub, form)

  function useUri(parsed: ReturnType<typeof parseCredentialInput> & { ok: true }): boolean {
    return /^otpauth:\/\//i.test(f.secret.input.value.trim()) && parsed.ok
  }
}

function sheetEdit(id: string, openRecovery = false): HTMLElement {
  const entry = model.payload?.entries.find((e) => e.id === id) ?? null
  if (!entry) return dialogShell('编辑条目', '', el('p', { class: 'msg' }, '这条已经不在了。'))
  return sheetAdd(entry, openRecovery)
}

// —— 删除 ——
function sheetDelete(id: string): HTMLElement {
  const entry = model.payload?.entries.find((e) => e.id === id)
  const name = entry ? entry.issuer || entry.accountName || '未命名' : '这条'
  return dialogShell(
    `删除「${name}」？`,
    '删除不可恢复。站点那边的双重认证需另行解除绑定。',
    el(
      'div',
      { class: 'actions' },
      el('button', { class: 'btn', type: 'button', onclick: () => closeDialog() }, '留着'),
      el(
        'button',
        {
          class: 'btn danger',
          type: 'button',
          onclick: () =>
            void (async () => {
              if (!model.payload) return
              model.codes.delete(id)
              const ok = await persist({ ...model.payload, entries: model.payload.entries.filter((x) => x.id !== id) })
              if (ok) {
                closeDialog()
                toast(model.vaultExists ? '已删除（写回加密库）' : '已删除（仅内存，关闭程序即丢失）')
              }
            })(),
        },
        icon('i-trash'),
        '删除',
      ),
    ),
  )
}

// —— 设置 ——
function sheetSettings(): HTMLElement {
  const s = model.payload?.settings ?? DEFAULT_SETTINGS
  const autoLock = selectField(
    '空闲自动上锁',
    [
      ['30', '30 秒'],
      ['60', '60 秒'],
      ['120', '2 分钟'],
      ['300', '5 分钟'],
      ['0', '不自动锁（不安全）'],
    ],
    String(s.autoLockSeconds),
  )
  const clip = selectField(
    '剪贴板自动清除',
    [
      ['0', '不清除'],
      ['15000', '15 秒'],
      ['30000', '30 秒'],
      ['60000', '60 秒'],
    ],
    String(s.clipboardClearMs),
  )
  const theme = selectField(
    '外观',
    [
      ['system', '跟随系统'],
      ['light', '晨光纸白（浅色）'],
      ['dark', '夜色纸（深色）'],
    ],
    s.theme,
  )
  const blur = checkboxRow('窗口失焦立即上锁', '', s.lockOnBlur)
  const passwordProtected = model.vaultExists && model.protection === 'password'
  autoLock.node.hidden = blur.node.hidden = !passwordProtected
  const lockSetting = platform.kind === 'tauri'
    ? el('div', { class: 'opt' },
        el('div', { class: 'opt-body' },
          el('div', { class: 'opt-t' }, passwordProtected ? '应用锁已开启' : '应用锁未开启'),
          el('div', { class: 'opt-d' }, passwordProtected
            ? '使用主口令解锁保管库。'
            : model.protection === 'device' ? '使用本机保护，打开即可取码。' : '首次保存时需设置主口令。')),
        passwordProtected && !model.deviceAvailable ? null
          : el('button', { class: 'btn small', type: 'button', id: passwordProtected ? 'btn-disable-app-lock' : 'btn-enable-app-lock',
              onclick: () => openSheet({ kind: 'appLock', enable: !passwordProtected }) }, passwordProtected ? '关闭应用锁' : '开启应用锁'))
    : null
  const sntp = checkboxRow('启用 SNTP 校时', '仅向时间服务器查询时间。', s.sntpEnabled)
  const servers = field('NTP 服务器（逗号分隔，按顺序试）', s.sntpServers.join(', '), { placeholder: 'pool.ntp.org, ntp.aliyun.com, cn.pool.ntp.org' })

  // 壳层一族的控件只能追加在 servers 之后：自动化脚本按「首个 input[type=text]」定位
  // servers（tools/smoke.ps1 SetSettings），顺序错位会让冒烟断言打到热键框上。
  const tray = checkboxRow('系统托盘图标', '', s.trayEnabled)
  const closeTray = checkboxRow('关闭按钮隐藏到托盘', '可从托盘菜单退出。', s.closeToTray)
  const autostart = checkboxRow('开机自启', '', s.autostartEnabled)
  const hotkey = checkboxRow('全局热键唤起主窗口', '', s.hotkeyEnabled)
  const hotkeyAcc = field('热键组合（如 Ctrl+Alt+O）', s.hotkeyAccelerator, { placeholder: DEFAULT_HOTKEY_ACCELERATOR })
  tray.node.addEventListener('change', () => {
    // 没有托盘就没有「藏进托盘」：UI 侧先行强制，落库时 normalizeSettings 再拦一道
    if (!tray.checked()) {
      const cb = closeTray.node.querySelector('input') as HTMLInputElement | null
      if (cb) cb.checked = false
    }
  })
  const msg = msgSlot()

  const save = el(
    'button',
    {
      class: 'btn primary',
      type: 'button',
      onclick: () => {
        if (savingSettings) {
          msg.textContent = '正在应用本机设置，请稍后再保存。'
          return
        }
        savingSettings = true
        void (async () => {
          if (!model.payload) return
          const list = servers.input.value
            .split(/[,，\s]+/)
            .map((x) => x.trim())
            .filter((x) => x !== '')
          if (sntp.checked() && list.length === 0) {
            msg.className = 'msg err'
            msg.textContent = '勾了 SNTP 校时就得至少给一台服务器。'
            return
          }
          const next: VaultSettings = {
            autoLockSeconds: Number((autoLock.input as HTMLSelectElement).value),
            lockOnBlur: blur.checked(),
            sntpEnabled: sntp.checked(),
            sntpServers: list,
            theme: (theme.input as HTMLSelectElement).value as VaultSettings['theme'],
            clipboardClearMs: Number((clip.input as HTMLSelectElement).value),
            trayEnabled: tray.checked(),
            closeToTray: tray.checked() && closeTray.checked(),
            autostartEnabled: autostart.checked(),
            hotkeyEnabled: hotkey.checked(),
            hotkeyAccelerator: hotkeyAcc.input.value.trim() || DEFAULT_HOTKEY_ACCELERATOR,
          }
          const candidate = { ...model.payload, settings: next }
          let r = await persistDetailed(candidate, { createDevice: true })
          if (r === 'needs-backup') {
            const gate = await requestDeviceVaultInit(candidate)
            r = gate === 'nothing-written' ? 'failed' : 'saved'
          }
          if (r !== 'saved') return
          const showErr = (text: string): void => {
            msg.className = 'msg err'
            msg.textContent = text
            // 报错时停在面板里不自动收起 —— 失败必须被看见，不能一条「已保存」糊弄过去。
            // 对话框现在是内滚结构（.dialog-body），msg 在长表单里可能正好在 fold 之下：
            // 滚到看得见的位置再说，否则「必须被看见」只是一句注释。
            msg.scrollIntoView({ block: 'center' })
          }
          // 两条 OS 副作用（壳层托盘/热键、注册表自启项）各自独立尝试、失败一起报：
          // 早退会让"热键串写错"连带把用户刚勾的自启项静默丢掉，而库里两项都已经是新值了
          const faults: string[] = []
          const pushed = await pushShellSettings({
            trayEnabled: next.trayEnabled,
            closeToTray: next.closeToTray,
            hotkeyEnabled: next.hotkeyEnabled,
            hotkeyAccelerator: next.hotkeyAccelerator,
          })
          if (pushed.status === 'failed') {
            faults.push(`壳层未能生效：${pushed.error}（热键串写错或被别的程序占用？改回再存一次。）`)
          }
          // 开机自启：判据是「期望值 vs 本会话确认写到 OS 的值」，不是「新值 vs 库里旧值」。
          // 库里那份在上一步 persist 里已经变成 next 了，拿它当基准会让第一次失败变成永久失败：
          // 重开面板什么也没改再保存 → next === 库值 → 判「没变化」→ 静默跳过 → 报「已保存。」
          // 而注册表从头到尾没被碰过。判定内核见 src/autostart.ts（有纯单测）。
          let autostartNote = ''
          try {
            autostartNote = await setLocalAutostart(s.autostartEnabled, next.autostartEnabled)
          } catch (err) {
            faults.push(err instanceof Error ? err.message : String(err))
          }
          // （desired !== stored 时 decideAutostartPush 必然回 'write'，不存在"要求改了却被
          //  跳过"的分支；待补记账只在尝试失败时留下 —— 两条路径都有纯单测兜着）
          if (!save.isConnected) {
            if (faults.length > 0) toast(`设置已保存，${faults.join('。')}。解锁后可重新保存设置以重试。`, 'err')
            return
          }
          if (faults.length > 0) {
            showErr(
              `设置已写入保管库，但${faults.join('；')}。` +
                `（库里的期望值已记住：重新点「保存设置」会再试一次，在它成功之前这里不报「已保存」。）`,
            )
            return
          }
          msg.className = 'msg ok'
          msg.textContent = autostartNote === '' ? '已保存。' : `已保存。${autostartNote}`
          applyTheme()
          renderTimebase()
          // 存一次不必再点关闭：600ms 后自动收起（若用户已转去别的对话框则不抢）
          window.setTimeout(() => {
            if (save.isConnected && model.sheet?.kind === 'settings') closeDialog()
          }, 600)
        })().finally(() => { savingSettings = false })
      },
    },
    '保存设置',
  )

  // 设置面板保留完整路径（它是三个路径出口之一），并给一个复制小按钮 ——
  // 与备份中心共用路径诊断；设备保护的文件跨设备迁移需导出带口令的快照。
  const pathNode = el('p', { class: 'field-hint' }, '正在查询库文件位置…')
  const pathCopy = el('button', { class: 'copy-mini iconbtn', title: '复制库文件路径', 'aria-label': '复制库文件路径', hidden: true }, icon('i-copy'))
  pathCopy.addEventListener('click', () => {
    const text = pathNode.textContent ?? ''
    const p = text.startsWith('库文件：') ? text.slice('库文件：'.length) : ''
    if (p === '') return
    void copyOneTimeCode(p, { clearAfterMs: 0 }).then((r) => {
      if (r.ok) toast('库文件路径已复制', 'ok')
      else toast(`复制失败：${r.error ?? '未知原因'}`, 'err')
    })
  })
  void platform.vaultPath().then((p) => {
    pathNode.textContent = p ? `库文件：${p}` : '浏览器模式：没有落盘文件'
    pathCopy.hidden = !p
  })
  const pathLine = el('div', { class: 'path-line' }, pathNode, pathCopy)

  // 加密保管区：只有桌面真库显示 KDF/路径；浏览器永远按内存演示说明。
  const vaultSection = model.vaultExists && platform.kind === 'tauri'
    ? [
        el('details', { class: 'more-options' }, el('summary', {}, '加密参数（诊断）'),
          el('div', { class: 'more-options-body' }, el('div', { class: 'chips-row' }, el('span', { class: 'chip' }, kdfText)))),
        pathLine,
      ]
    : [
        el(
          'div',
          { class: 'opt' },
          el('span', { class: 'opt-icon' }, icon('i-key')),
          el(
            'div',
            { class: 'opt-body' },
            el('div', { class: 'opt-t' }, platform.kind === 'tauri' ? '尚未建立保管库' : '浏览器内存演示'),
            el('div', { class: 'opt-d' }, platform.kind !== 'tauri' ? '刷新或关闭页面后，条目即清空。'
              : model.protection === 'device' ? '这台设备的库默认免口令，换机没有找回通道：第一次保存会先强制导出一份带口令的备份。' : '首次保存需设置主口令。'),
          ),
        ),
      ]

  // 壳层区只在桌面壳里渲染：浏览器模式没有托盘/注册表/全局热键，摆出来就是说谎
  const shellSection =
    platform.kind === 'tauri'
      ? [
          el('hr', { class: 'divider' }),
          el('div', { class: 'section-caps caps', style: 'margin-top:0' }, '托盘与自启'),
          tray.node,
          closeTray.node,
          autostart.node,
          hotkey.node,
          hotkeyAcc.node,
        ]
      : []

  return dialogShell(
    '设置',
    '',
    el('div', { class: 'section-caps caps', style: 'margin-top:0' }, '安全'),
    lockSetting,
    autoLock.node,
    blur.node,
    el('div', { class: 'section-caps caps' }, '外观'),
    theme.node,
    el('div', { class: 'section-caps caps' }, '剪贴板'),
    clip.node,
    el('div', { class: 'section-caps caps' }, '校时'),
    sntp.node,
    servers.node,
    el('div', { class: 'timebase', id: 'settings-clock-controls' }),
    ...shellSection,
    msg,
    el('div', { class: 'section-caps caps' }, platform.kind === 'tauri' ? '加密保管' : '内存演示'),
    ...vaultSection,
    el('details', { class: 'onboarding-review' },
      el('summary', { id: 'btn-settings-onboarding' }, '新手引导'), guideSteps()),
    el(
      'div',
      { class: 'actions secondary-actions' },
      el('button', { class: 'btn', type: 'button', id: 'btn-settings-backup', onclick: () => { closeDialog(); window.setTimeout(() => showPage('backup'), 160) } }, icon('i-archive'), '备份与迁移'),
      passwordProtected && platform.kind === 'tauri'
        ? el('button', { class: 'btn', type: 'button', onclick: () => { closeDialog(); openSheet({ kind: 'master' }) } }, icon('i-key'), '换主口令…')
        : null,
      el('button', { class: 'btn', type: 'button', onclick: () => closeDialog() }, '关闭'),
      save,
    ),
  )
}

function checkboxRow(label: string, desc: string, checked: boolean): { node: HTMLElement; checked: () => boolean } {
  const input = el('input', { type: 'checkbox' }) as HTMLInputElement
  input.checked = checked
  const node = el(
    'label',
    { class: 'check-row' },
    input,
    el('span', {}, label, desc ? el('br') : null, desc ? el('span', { class: 'desc' }, desc) : null),
  )
  return { node, checked: () => input.checked }
}

function sheetAppLock(enable: boolean): HTMLElement {
  const title = enable ? '开启应用锁' : '关闭应用锁'
  const master = passwordField(enable ? '设置主口令' : '当前主口令', enable ? '至少 8 位' : '输入当前主口令',
    { autocomplete: enable ? AUTOCOMPLETE_NEW : AUTOCOMPLETE_CURRENT })
  const confirm = enable ? passwordField('确认主口令', '再输一遍') : null
  const msg = msgSlot()
  const submit = el('button', { class: 'btn primary', type: 'submit', form: 'app-lock-form' }, title) as HTMLButtonElement
  const cancel = el('button', { class: 'btn', type: 'button', onclick: () => requestCloseDialog() }, '取消') as HTMLButtonElement
  const form = el('form', { id: 'app-lock-form', onsubmit: (ev: Event) => {
    ev.preventDefault()
    if (!model.payload || submit.disabled || changingProtection || submit.closest('.closing')) return
    msg.className = 'msg err'
    if (enable && master.input.value.length < 8) { msg.textContent = '主口令至少 8 位。'; return }
    if (confirm && confirm.input.value !== master.input.value) { msg.textContent = '两次主口令不一致。'; return }
    if (!master.input.value) { msg.textContent = '请输入当前主口令。'; return }
    const epoch = sessionEpoch
    const activeSheet = model.sheet
    const current = () => sessionIsCurrent(epoch) && model.sheet === activeSheet
    submit.disabled = cancel.disabled = true
    msg.textContent = ''
    const passphrase = master.input.value
    master.input.value = ''
    if (confirm) confirm.input.value = ''
    void (async () => {
      try {
        if (accountDraftWriter.dirty() && !await flushAccountDraft()) throw new Error('草稿仍在保存，请重试。')
        if (!current() || !model.payload) return
        if (writesInFlight || savingSettings || changingProtection || exportingSnapshot) throw new Error('请在当前保存结束后重试。')
        changingProtection = enable ? 'password' : 'device'
        lockAfterEnable = false
        if (!model.vaultExists) {
          if (!enable) throw new Error('请先建立保管库。')
          await platform.vault.init(passphrase, model.payload)
        } else if (enable) {
          await platform.vault.enableAppLock(passphrase)
        } else {
          await platform.vault.disableAppLock(passphrase)
        }
        model.protection = enable ? 'password' : 'device'
        model.vaultExists = true
        model.escapeAvailable = !enable
        model.orphanDeviceKey = false
        if (!current()) {
          if (model.view === 'locked') renderLocked()
          return
        }
        if (enable && lockAfterEnable) { doLock(); return }
        teardownDialogImmediately()
        renderAll()
        toast(enable ? '应用锁已开启' : '应用锁已关闭。已保留本机恢复副本 vault.escape.lotp，请保留刚才所用的主口令。', 'ok')
      } catch (err) {
        if (current()) { msg.textContent = describeUnlockError(err); master.input.focus() }
      } finally {
        changingProtection = null
        lockAfterEnable = false
        submit.disabled = cancel.disabled = false
      }
    })()
  } }, master.node, confirm?.node, msg)
  return dialogShell(title, enable ? '以后打开或解锁保管库需要主口令。主口令无法找回。'
    : '关闭后可直接取码。应用会保存关闭时的口令版保管库，以后可用当前主口令打开这份副本。已有备份仍使用各自的口令。',
    form, el('div', { class: 'actions' }, cancel, submit))
}

// —— 换主口令 ——
function sheetMaster(): HTMLElement {
  const oldF = passwordField('当前口令', '当前口令', { autocomplete: 'current-password' })
  const newF = passwordField('新口令', '至少 8 位')
  const confirmF = passwordField('确认新口令', '再输一遍')
  const msg = msgSlot()
  const btn = el('button', { class: 'btn primary', type: 'button' }, '换口令并重新加密') as HTMLButtonElement
  const cancel = el('button', { class: 'btn', type: 'button', onclick: () => closeDialog() }, '取消') as HTMLButtonElement
  btn.addEventListener('click', () =>
    void (async () => {
      if (changingProtection || btn.disabled || !btn.isConnected || btn.closest('.closing')) return
      if (newF.input.value.length < 8) {
        msg.className = 'msg err'
        msg.textContent = '新口令太短。'
        return
      }
      if (newF.input.value !== confirmF.input.value) {
        msg.className = 'msg err'
        msg.textContent = '两次新口令不一致。'
        return
      }
      if (writesInFlight || savingSettings || exportingSnapshot) {
        msg.className = 'msg err'
        msg.textContent = '请在当前保存结束后重试。'
        return
      }
      changingProtection = 'rekey'
      btn.disabled = cancel.disabled = true
      btn.textContent = '正在重新加密…'
      msg.textContent = ''
      try {
        await platform.vault.changeMaster(oldF.input.value, newF.input.value)
        oldF.input.value = ''
        newF.input.value = ''
        confirmF.input.value = ''
        if (model.view === 'locked') changedMasterWhileLocked = true
        else {
          msg.className = 'msg ok'
          msg.textContent = '已换，旧库留在 vault.lotp.bak。'
        }
      } catch (err) {
        if (model.view === 'locked') model.unlockError = `未能更换主口令：${describeUnlockError(err)}`
        else {
          msg.className = 'msg err'
          msg.textContent = describeUnlockError(err)
        }
      } finally {
        if (model.view === 'locked') {
          try { await platform.vault.lock() }
          catch { model.unlockError = '本机保管库未能完成上锁，请退出并重新打开。' }
        }
        changingProtection = null
        btn.disabled = cancel.disabled = false
        btn.textContent = '换口令并重新加密'
        if (model.view === 'locked') renderLocked()
      }
    })(),
  )
  return dialogShell(
    '更换主口令',
    '换口令会整体重加密。',
    oldF.node,
    newF.node,
    confirmF.node,
    msg,
    el(
      'div',
      { class: 'actions' },
      cancel,
      btn,
    ),
  )
}

// —— 桌面首次保存：候选负载 + 极简主口令对话框 ——
function sheetFirstMaster(): HTMLElement {
  const master = passwordField('主口令', '至少 8 位')
  const confirm = passwordField('确认主口令', '再输一遍')
  const msg = msgSlot()
  const submit = el('button', { class: 'btn primary', type: 'submit', form: 'first-master-form' }, '加密保存') as HTMLButtonElement
  const cancel = el('button', { class: 'btn', type: 'button', onclick: () => requestCloseDialog() }, '取消') as HTMLButtonElement
  const form = el('form', {
    id: 'first-master-form',
    onsubmit: (ev: Event) => {
      ev.preventDefault()
      if (firstMasterBusy) return
      msg.className = 'msg'
      msg.textContent = ''
      // 口令规则的唯一出处：与设备库闸门的 pass 阶段共用同一句判定与同一份文案
      // （后端 check_new_password 按 UTF-16 ≥ 8 再兜一道，见 src-tauri/crates/lotp-store/src/store.rs）
      const bad = validatePassphrase(master.input.value, confirm.input.value)
      if (bad) {
        msg.className = 'msg err'
        msg.textContent = bad
        return
      }
      const draft = pendingDraft
      if (!draft) return
      const epoch = sessionEpoch
      firstMasterBusy = true
      submit.disabled = true
      cancel.disabled = true
      submit.textContent = '正在加密…'
      void (async () => {
        let failure: unknown = null
        try {
          // status 只决定能否重试，不是防覆盖保证；真正的保证在后端 init。
          const status = await platform.vault.status()
          if (!sessionIsCurrent(epoch) || pendingDraft !== draft) return
          if (!status.exists && status.state === 'absent') {
            await platform.vault.init(master.input.value, draft.payload)
          } else {
            throw new Error('保管库已存在或状态不确定。请重启程序并解锁，不会自动重试覆盖。')
          }
        } catch (err) {
          failure = err
        }
        master.input.value = ''
        confirm.input.value = ''
        if (!sessionIsCurrent(epoch) || pendingDraft !== draft) return
        if (failure) {
          firstMasterBusy = false
          submit.disabled = false
          cancel.disabled = false
          submit.textContent = '加密保存'
          msg.className = 'msg err'
          msg.textContent = `${failure instanceof Error ? failure.message : String(failure)}；表单草稿已保留。`
          return
        }
        // 后端建库即已解锁；直接采用候选 payload，不额外 unlock、不落内存终态。
        model.payload = draft.payload
        model.vaultExists = true
        pendingDraft = null
        firstMasterBusy = false
        teardownDialogImmediately()
        renderAll()
        pushShellSettingsLoud()
        toast('已加密保存', 'ok')
      })()
    },
  }, master.node, confirm.node, msg)
  return dialogShell('设置主口令', '',
    el('p', { class: 'master-notice' }, el('strong', {}, '主口令无法找回。'), '恢复备份时，仍需输入创建那份快照时使用的主口令。'),
    form,
    el('div', { class: 'actions' }, cancel, submit),
  )
}

// ---------------------------------------------------------------- 备份中心

/**
 * 备份中心：导出/导入两区对**未设防会话同样可见可用**（条目在内存，persist 已支持内存写）。
 * 「库文件快照」与设主口令提醒按 vaultExists 条件渲染。导出排除的条目逐条点名，
 * 保存/复制必须勾选知悉才放行 —— 绝不静默丢参数。
 */

/** app 层注入点：core 内核零随机（铁律④），batch_id 与 uuid 都在这层生成。 */
function newBatchId(): number {
  const buf = new Int32Array(1)
  crypto.getRandomValues(buf)
  return buf[0] as number
}

function newUuid(): string {
  return crypto.randomUUID()
}

function todayStamp(): string {
  const d = new Date()
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

type PickedFile = { ok: true; text: string; name: string } | { ok: false; error: string | null }

/** 选一个本地文件读成文本（WebView2 原生 input[type=file]）。error 为 null = 用户取消。 */
async function pickFileText(accept: string): Promise<PickedFile> {
  const picked = await pickFilesNative(modalGate, accept, false)
  // 在系统对话框里翻文件夹是真实活动：空闲锁从关框这一刻重新计时（与 withModalGate 同口径）
  model.lastActivity = Date.now()
  if (!picked.ok) return { ok: false, error: picked.error }
  const file = picked.files[0] as File
  try {
    return { ok: true, text: await file.text(), name: file.name }
  } catch {
    return { ok: false, error: `读不出「${file.name}」的内容` }
  }
}

type PickedImage = { name: string; bytes: ArrayBuffer | null }
type PickedBytes = { ok: true; images: PickedImage[] } | { ok: false; error: string | null }

/**
 * 选本地图片读成字节（可多选，给二维码识别用）。error 为 null = 用户取消。
 * 单张读不出来按缺一计（bytes = null），不整批失败 —— 下游逐张点名。
 */
async function pickFileBytes(accept: string): Promise<PickedBytes> {
  const picked = await pickFilesNative(modalGate, accept, true)
  model.lastActivity = Date.now()
  if (!picked.ok) return { ok: false, error: picked.error }
  const images: PickedImage[] = []
  for (const f of picked.files) {
    try {
      images.push({ name: f.name, bytes: await f.arrayBuffer() })
    } catch {
      images.push({ name: f.name, bytes: null })
    }
  }
  return { ok: true, images }
}

/**
 * 系统级模态框（原生保存框 / 文件选择框）期间的失焦锁闸门。判定内核在
 * `src/system-modal.ts`（纯函数、有单测），这里只持有那一枚实例。
 */
const modalGate = createModalLockGate()

/**
 * 在闸门里跑一段会打开系统对话框的流程：期间窗口被 OS 对话框抢走焦点不算「用户切走」，
 * 不触发失焦锁；无论正常结束、取消还是抛异常都必然撤销抑制（finally），所以用户真的
 * 开着 lockOnBlur 时它一直有效 —— 这条路径绝不顺手改设置。
 */
async function withModalGate<T>(run: () => Promise<T>): Promise<T> {
  modalGate.enter()
  try {
    return await run()
  } finally {
    modalGate.exit()
    // 在对话框里翻文件夹是真实活动：空闲锁从这一刻重新计时，不把对话框耗掉的时间
    // 算成「用户发呆」而立刻锁屏（那等于用另一种方式踢用户出去）
    model.lastActivity = Date.now()
  }
}

/** 原生保存框的真实签名（lib.dom 没有这段类型，按用到的一层声明）。 */
type FsWritableLike = { write: (data: Blob) => Promise<void>; close: () => Promise<void> }
type FsHandleLike = { readonly name?: string; createWritable: () => Promise<FsWritableLike> }
type FsPickerLike = (options: SavePickerOptions) => Promise<FsHandleLike>

function nativeSavePicker(): FsPickerLike | null {
  const w = window as unknown as { showSaveFilePicker?: FsPickerLike }
  if (typeof w.showSaveFilePicker !== 'function') return null
  // bind(window)：Web API 绑定在 Window 上，裸调用（旧实现就是裸调）可能直接
  // "Illegal invocation" —— 那会被上层 catch 当成"picker 坏了"悄悄落到下载兜底，
  // 真机可用性（HANDOFF 遗留 1）就永远验不出来。绑上 this 才给它公平的运行机会。
  return w.showSaveFilePicker.bind(w)
}

/** 兜底下载通道：Blob + a[download]。指定不了目录，也感知不到取消 —— 所以只算「已触发」。 */
function downloadViaAnchor(name: string, mime: string, data: string | Uint8Array): void {
  // Uint8Array 先复制成独立 ArrayBuffer 再交给 Blob，避免 byteOffset 把密文错位。
  const body: BlobPart = typeof data === 'string' ? data : (Uint8Array.from(data).buffer as ArrayBuffer)
  const url = URL.createObjectURL(new Blob([body], { type: mime }))
  const a = el('a', { href: url, download: name })
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/** 文本与二进制共用同一份 picker 适配：三态判定在 src/save.ts，这里只接真实 DOM。 */
function savePorts(): SavePorts {
  const picker = nativeSavePicker()
  return {
    picker: picker
      ? async (options: SavePickerOptions): Promise<SaveFileHandle> => {
          const handle = await picker(options)
          return {
            name: handle.name,
            createWritable: async (): Promise<SaveWritable> => {
              const stream = await handle.createWritable()
              return {
                write: async (payload: SavePayload): Promise<void> => {
                  const body: BlobPart = payload.bytes
                    ? (Uint8Array.from(payload.bytes).buffer as ArrayBuffer)
                    : (payload.text ?? '')
                  await stream.write(new Blob([body], { type: payload.mime }))
                },
                close: async (): Promise<void> => {
                  await stream.close()
                },
              }
            },
          }
        }
      : null,
    download: downloadViaAnchor,
  }
}

/**
 * 文本落盘（三态判定在 `src/save.ts`，这里是平台适配层）：showSaveFilePicker 优先
 * （WebView2 = Chromium 内核 + 安全上下文，支持 File System Access API），Blob + a[download]
 * 兜底。返回值只在 picker 走完 close() 时才是 'saved'；兜底路径是 'requested'，
 * 调用方必须按 `saveOutcomeText` 的文案说人话，不许把「已触发下载」讲成「已保存」。
 */
async function saveTextFile(name: string, mime: string, text: string): Promise<SaveResult> {
  return await withModalGate(() => saveTextFileCore(name, mime, text, savePorts()))
}

/** 完整 .lotp 密文快照落盘：与文本同一套三态，只有 'saved' 才算真的备份成功。 */
async function saveBinaryFileUI(name: string, mime: string, bytes: Uint8Array): Promise<SaveResult> {
  return await withModalGate(() => saveBinaryFileCore(name, mime, bytes, savePorts()))
}

// —— 导入并排 ——（查重键 / planImport / migrationCandidates 的实现在 src/core/import.ts；
// 本文件只留 UI 调用层：把候选清单并排渲染、勾选、并库。）
// —— 备份中心页面 ——

// —— 完整 .lotp 快照：一键导出 / 从快照恢复 / 备份状态 ——

/** 备份状态只住本机（经 platform 层），清掉浏览器数据会丢；文案不冒充权威状态。 */
function backupStatusText(): string {
  const never = '从未备份 —— 建议现在导出一份完整加密快照。'
  const raw = platform.backupStamp()
  if (!raw) return never
  const d = new Date(raw)
  if (Number.isNaN(d.getTime())) return never
  const p = (n: number): string => String(n).padStart(2, '0')
  return `上次备份：${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}（仅本机提示，不随库迁移）`
}

function sheetSnapshotPassword(): HTMLElement {
  const pass = passwordField('备份口令', '至少 8 位')
  const confirm = passwordField('确认备份口令', '再输一遍')
  const msg = msgSlot()
  const submit = el('button', { class: 'btn primary', type: 'submit', form: 'snapshot-password-form' }, '导出加密快照') as HTMLButtonElement
  const form = el('form', { id: 'snapshot-password-form', onsubmit: (ev: Event) => {
    ev.preventDefault()
    if (exportingSnapshot || submit.disabled || submit.closest('.closing')) return
    msg.className = 'msg err'
    if (pass.input.value.length < 8) { msg.textContent = '备份口令至少 8 位。'; return }
    if (pass.input.value !== confirm.input.value) { msg.textContent = '两次备份口令不一致。'; return }
    const master = pass.input.value
    pass.input.value = confirm.input.value = ''
    msg.textContent = ''
    submit.disabled = true
    void exportSnapshot(master).finally(() => { submit.disabled = false })
  } }, pass.node, confirm.node, msg)
  return dialogShell('设置备份口令', '这份加密快照可在其他设备恢复。请记住备份口令，遗忘后无法找回。',
    form, el('div', { class: 'actions' },
      el('button', { class: 'btn', type: 'button', onclick: () => requestCloseDialog() }, '取消'), submit))
}

async function exportSnapshot(master?: string): Promise<void> {
  if (!model.vaultExists || !model.payload || exportingSnapshot || changingProtection) return
  if (model.protection === 'device' && master === undefined) {
    openSheet({ kind: 'snapshotPassword' })
    return
  }
  const epoch = sessionEpoch
  const sheet = model.sheet
  let finished = false
  exportingSnapshot = true
  try {
    const bytes = await platform.vaultSnapshot(master)
    if (!sessionIsCurrent(epoch) || model.sheet !== sheet) return
    if (!bytes || bytes.length === 0) {
      toast('当前没有可导出的加密库', 'warn')
      return
    }
    const name = `localotp-backup-${todayStamp()}.lotp`
    const result = await saveBinaryFileUI(name, 'application/octet-stream', bytes)
    if (!sessionIsCurrent(epoch)) return
    const copy = saveOutcomeText(result)
    if (copy) toast(copy, result.outcome === 'saved' ? 'ok' : 'warn')
    // 只有 picker 真正 close() 成功才记时间戳；下载兜底确认不了落盘，绝不谎报「已备份」。
    if (result.outcome === 'saved') {
      platform.markBackup()
      const line = $('backup-status')
      if (line) line.textContent = backupStatusText()
    }
    finished = result.outcome !== 'cancelled'
  } catch (err) {
    if (sessionIsCurrent(epoch)) toast(`导出失败：${err instanceof Error ? err.message : String(err)}`, 'err')
  } finally {
    exportingSnapshot = false
    if (sheet?.kind === 'snapshotPassword' && model.sheet === sheet && finished) closeDialog()
  }
}

function restoreButton(id: string, label = '从快照恢复…'): HTMLElement {
  return el('button', { class: 'btn small', id, onclick: () => void openRestoreSnapshot() },
    icon('i-import'), label)
}

async function openRestoreSnapshot(): Promise<void> {
  const epoch = sessionEpoch
  const tab = model.tab
  const canOpen = (): boolean => sessionIsCurrent(epoch) && !model.sheet && model.tab === tab
  if (accountDraftWriter.dirty() && !await flushAccountDraft()) {
    if (canOpen()) toast('未能保存当前草稿，请重新打开录入表单后重试。', 'warn')
    return
  }
  if (!canOpen() || changingProtection || exportingSnapshot) return
  const picked = await pickFilesNative(modalGate, '.lotp,application/octet-stream', false)
  if (!canOpen()) return
  model.lastActivity = Date.now()
  if (!picked.ok) {
    if (picked.error) toast(`选不了快照：${picked.error}`, 'err')
    return
  }
  const file = picked.files[0] as File
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(await file.arrayBuffer())
  } catch {
    if (canOpen()) toast(`读不出「${file.name}」的内容`, 'err')
    return
  }
  if (canOpen()) openSheet({ kind: 'restoreSnapshot', bytes, name: file.name, busy: false })
}

function sheetRestoreSnapshot(sheet: Extract<Sheet, { kind: 'restoreSnapshot' }>): HTMLElement {
  const existing = model.vaultExists
  const confirmedDestination = model.payload
  const protection = model.protection
  const master = passwordField('快照口令', '这份快照的备份口令或主口令', { autocomplete: 'current-password' })
  const msg = msgSlot()
  const action = existing ? '替换并恢复' : '恢复到本机'
  const submit = el('button', { class: 'btn primary', type: 'submit', form: 'restore-snapshot-form' }, action) as HTMLButtonElement
  const cancel = el('button', { class: 'btn', type: 'button', onclick: () => requestCloseDialog() }, '取消') as HTMLButtonElement
  const form = el('form', {
    id: 'restore-snapshot-form',
    onsubmit: (ev: Event) => {
      ev.preventDefault()
      if (sheet.busy || model.sheet !== sheet || !model.payload || submit.closest('.closing')) return
      if (model.payload !== confirmedDestination || model.vaultExists !== existing) {
        msg.className = 'msg err'
        msg.textContent = '本机条目或设置已改变，请取消后重新打开快照，确认当前库再恢复。'
        return
      }
      if (master.input.value.length === 0) {
        msg.className = 'msg err'
        msg.textContent = '请输入创建这份快照时所用的口令。'
        return
      }
      if (writesInFlight > 0 || savingSettings || changingProtection || exportingSnapshot || accountDraftWriter.dirty()) {
        msg.className = 'msg err'
        msg.textContent = '正在保存本机更改，请稍后再点恢复。'
        return
      }
      const epoch = sessionEpoch
      const current = (): boolean => sessionIsCurrent(epoch) && model.sheet === sheet
      const destination = existing ? model.payload : null
      const passphrase = master.input.value
      master.input.value = ''
      sheet.busy = true
      master.input.disabled = cancel.disabled = submit.disabled = true
      submit.textContent = '正在校验快照…'
      msg.className = 'msg'
      msg.textContent = ''
      void (async () => {
        try {
          const snapshot = await platform.restoreSnapshot(sheet.bytes, passphrase)
          if (!current()) return
          const status = await platform.vault.status()
          if (!current()) return
          if ((status.protection ?? 'password') !== protection) throw new Error('本机应用锁状态已改变，请重新打开程序后再恢复。')
          const payload = prepareSnapshotRestore(snapshot, destination, status)
          // 以用户确认时的目标决定写入方式；init 原子拒绝并发建库，不能改走覆盖。
          if (existing) await platform.vault.write(payload)
          else if (protection === 'device') await platform.vault.initDevice(payload)
          else await platform.vault.init(passphrase, payload)
          if (!current()) return
          // 同 id 的条目也可能换了种子。在途算码、旧缓存与显示状态到此失效。
          sessionEpoch++
          model.codes.clear()
          model.revealed.clear()
          model.query = ''
          const search = $('search') as HTMLInputElement | null
          if (search) search.value = ''
          model.payload = payload
          model.vaultExists = true
          if (!existing) {
            model.escapeAvailable = false
            model.orphanDeviceKey = false
          }
          model.lastActivity = Date.now()
          const restoredEpoch = sessionEpoch
          let shellFaults: string[] = []
          if (!existing) {
            submit.textContent = '正在应用本机默认设置…'
            shellFaults = await applyNewVaultDefaults(payload.settings).catch((err: unknown) => [String(err)])
          }
          if (!sessionIsCurrent(restoredEpoch) || model.sheet !== sheet) {
            // 同步期间用户已上锁，保留锁屏；通知中只需说明如何重试。
            if (shellFaults.length && model.view === 'locked') {
              toast('快照已恢复。本机设置待重试，请解锁后打开设置并点「保存设置」。', 'warn')
            }
            return
          }
          teardownDialogImmediately()
          showPage('entries')
          renderAll()
          // 快照里那段格式不对的草稿同样会被就地丢弃并留下一条 notice。toast 是单条替换式的
          // （上面 clear(host)），所以把它并进同一句 —— 另起一条会把「已恢复」顶掉，反过来也一样。
          const loadNotice = loadNoticesText()
          const tail = loadNotice ? `（${loadNotice}）` : ''
          if (shellFaults.length) {
            toast(`快照已恢复并建立本机保管库。本机设置待重试：${shellFaults.join('；')}。请打开设置并点「保存设置」。${tail}`, 'warn')
          } else {
            toast(existing
              ? `已从快照恢复；原库已备份为 vault.lotp.bak。${tail}`
              : `已从快照恢复并建立本机保管库。${tail}`, loadNotice ? 'warn' : 'ok')
          }
        } catch (err) {
          if (!current()) return
          sheet.busy = false
          master.input.disabled = cancel.disabled = submit.disabled = false
          submit.textContent = action
          msg.className = 'msg err'
          msg.textContent = `恢复失败：${err instanceof Error ? err.message : String(err)}`
          master.input.focus()
        }
      })()
    },
  }, master.node, msg)
  return dialogShell('从快照恢复', `文件：${sheet.name}。请输入创建这份快照时使用的口令。`,
    el('div', { class: 'warn-note' }, icon('i-alert'),
      el('span', {}, existing
        ? `快照中的验证码条目及恢复码将替换本机现有的 ${model.payload?.entries.length ?? 0} 条记录。本机设置与${protection === 'device' ? '当前应用锁状态' : '当前主口令'}会保留，替换前的库将保存在 vault.lotp.bak。`
        : protection === 'device' ? '账号与恢复码将加密保存在本机，新库使用默认设置。'
          : '将在本机恢复验证码条目及恢复码。新库使用快照口令作为主口令，并使用本机默认设置。')),
    form,
    el('div', { class: 'actions' },
      cancel,
      submit,
    ),
  )
}

function renderBackup(): void {
  const host = $('view-backup')
  if (!host) return
  const persistentVault = model.vaultExists && platform.kind === 'tauri'
  clear(host)
  host.appendChild(
    el(
      'div',
      { class: 'pagehead' },
      el('div', { class: 'backup-heading' },
        el('h1', { id: 'backup-title', tabindex: -1 }, '备份中心'),
        el('button', { class: 'btn small', id: 'btn-back-entries', onclick: () => showPage('entries') }, icon('i-arrow-left'), '返回验证码'),
      ),
      el(
        'p',
        { class: 'lede' },
        persistentVault
          ? '要保留账号和恢复码，请导出完整 .lotp 快照。'
          : platform.kind === 'tauri' ? '恢复 LocalOTP 快照，或从其他验证器导入账号。' : '浏览器仅供演示，刷新后清除。',
      ),
    ),
  )
  if (persistentVault) {
    host.appendChild(el('div', { class: 'section-caps caps' }, '库文件'))
    const pathText = el('span', { class: 'path-text mono', id: 'backup-path' }, '正在查询库文件位置…')
    const copyBtn = el('button', { class: 'btn small', id: 'btn-copy-path', title: '复制库文件完整路径' }, icon('i-copy'), '复制路径')
    copyBtn.addEventListener('click', () => {
      const p = pathText.textContent ?? ''
      if (p === '' || p.startsWith('正在查询') || p.startsWith('浏览器模式')) {
        toast('还没有可复制的库文件路径', 'warn')
        return
      }
      // 路径不是机密：clearAfterMs=0 = 不安排自动覆盖（复用既有剪贴板通路，不新增 Rust 面）
      void copyOneTimeCode(p, { clearAfterMs: 0 }).then((r) => {
        if (r.ok) toast('库文件路径已复制', 'ok')
        else toast(`复制失败：${r.error ?? '未知原因'}`, 'err')
      })
    })
    const statusLine = el('div', { class: 'backup-status', id: 'backup-status' }, backupStatusText())
    const exportBtn = el('button', { class: 'btn small', id: 'btn-export-snapshot', title: '把整份加密库另存为 .lotp 文件' }, icon('i-export'), '导出加密快照…')
    exportBtn.addEventListener('click', () => void exportSnapshot())
    const restoreBtn = restoreButton('btn-restore-snapshot')
    const markBtn = el('button', { class: 'link-btn', id: 'btn-mark-backup', title: '走下载兜底时，确认文件已保存后再手动标记' }, '标记为已备份')
    markBtn.addEventListener('click', () => {
      platform.markBackup()
      statusLine.textContent = backupStatusText()
      toast('已标记为已备份', 'ok')
    })
    host.appendChild(
      el(
        'div',
        { class: 'opt' },
        el('span', { class: 'opt-icon' }, icon('i-archive')),
        el(
          'div',
          { class: 'opt-body' },
          el('div', { class: 'opt-t' }, '库文件快照（.lotp）'),
          el('div', { class: 'opt-d' }, model.protection === 'device'
            ? '免口令的库只能在当前这个 Windows 账户里打开；换设备必须靠 .lotp 快照和它的口令，旧快照不含之后新增的账号。'
            : '恢复时使用导出这份快照时的主口令。'),
          el('div', { class: 'backup-actions' }, exportBtn, restoreBtn),
          statusLine,
          el('div', { class: 'path-row' }, pathText, copyBtn, markBtn),
        ),
      ),
    )
    void platform.vaultPath().then((p) => {
      pathText.textContent = p ?? '浏览器模式：没有落盘文件'
    })
  } else if (platform.kind === 'tauri') {
    host.appendChild(restoreButton('btn-restore-snapshot', '从备份恢复'))
  } else {
    host.appendChild(
      el(
        'div',
        { class: 'warn-note' },
        icon('i-alert'),
        el(
          'span',
          {},
          '浏览器内存演示：没有 .lotp 快照，刷新或关闭页面即丢失。',
        ),
      ),
    )
  }
  host.appendChild(el('div', { class: 'section-caps caps' }, '其他验证器'))
  host.appendChild(
    exportOpt(
      'i-export', 'Aegis 加密 JSON',
      '导出带口令的文件，供 Aegis 导入。',
      () => openSheet({ kind: 'exportAegis' }), platform.aegis.available ? null : '当前环境不可用', 'btn-export-aegis',
    ),
  )
  host.appendChild(
    el('div', { class: 'opt' },
      el('span', { class: 'opt-icon' }, icon('i-import')),
      el('div', { class: 'opt-body' },
        el('div', { class: 'opt-t' }, '从备份 / 其它验证器导入'),
        el('div', { class: 'opt-d' }, '支持 Aegis 文件、Google 迁移链接和二维码图片。')),
      el('button', { class: 'btn small opt-go', id: 'btn-import', onclick: () => openSheet({ kind: 'import' }) }, '导入…'),
    ),
  )
  host.appendChild(el('details', { class: 'more-options' }, el('summary', {}, '更多导出格式'),
    el('div', { class: 'more-options-body' },
      exportOpt('i-qr', 'Google 迁移链接', '可导出文本或二维码，均含未加密密钥。', () => openSheet({ kind: 'exportMigration' }), null, 'btn-export-migration'),
      exportOpt('i-file', 'Aegis 明文 JSON', '文件含未加密密钥。', () => openSheet({ kind: 'exportPlain' }), null, 'btn-export-plain'),
    ),
  ))
  const recoveryCount = model.payload?.entries.filter((e) => recoveryCodeCount(e) > 0).length ?? 0
  host.appendChild(
    el(
      'div',
      { class: 'warn-note' },
      icon('i-alert'),
      el(
        'span',
        {},
        recoveryCount > 0 ? `这 ${recoveryCount} 个账号的恢复码仅随完整 .lotp 快照导出。` : '迁移链接和明文文件可直接生成验证码，请妥善保管。',
      ),
    ),
  )
}

function exportOpt(iconName: string, title: string, desc: string, go: () => void, chip: string | null = null, id?: string): HTMLElement {
  return el(
    'div',
    { class: 'opt' },
    el('span', { class: 'opt-icon' }, icon(iconName)),
    el(
      'div',
      { class: 'opt-body' },
      el('div', { class: 'opt-t' }, title, chip ? el('span', { class: 'plan' }, chip) : null),
      el('div', { class: 'opt-d' }, desc),
    ),
    el('button', { class: 'btn small opt-go', id, onclick: go }, '导出…'),
  )
}

// —— 导入对话框：选路 → Aegis（文件 / 口令）或迁移（粘贴 / .txt）→ 同一预览 → 确认并入 ——

function sheetImport(): HTMLElement {
  const stage = el('div', {})
  const dialog = dialogShell(
    '导入条目',
    '先选择来源，再勾选账号。',
    stage,
  )
  showImportChooser(stage)
  return dialog
}

const importSources = {
  qr: { title: '二维码图片', icon: 'i-qr', format: '请选择含验证码二维码的 PNG 或 JPG 图片。', open: runQrImport },
  aegis: { title: 'Aegis 备份文件', icon: 'i-file', format: '请选择 Aegis 导出的 JSON 备份文件。', open: runAegisImport },
  migration: { title: 'Google 验证器迁移链接', icon: 'i-import', format: '可粘贴迁移链接，也可选择存有链接的 TXT 文件。', open: showMigrationInput },
}
type ImportSource = keyof typeof importSources

function showImportChooser(stage: HTMLElement, focusSource?: ImportSource): void {
  clear(stage)
  for (const source of Object.values(importSources)) {
    const button = el('button', { class: 'opt opt-btn', type: 'button', onclick: () => void source.open(stage) },
      el('span', { class: 'opt-icon', 'aria-hidden': 'true' }, icon(source.icon)),
      el('span', { class: 'opt-t' }, source.title))
    stage.appendChild(button)
    if (focusSource && source === importSources[focusSource]) button.focus()
  }
}

function showImportError(stage: HTMLElement, source: ImportSource, message: string): void {
  const choice = importSources[source]
  clear(stage)
  const retry = el('button', { class: 'btn primary', type: 'button', onclick: () => void choice.open(stage) }, '重试')
  stage.append(
    el('h3', {}, choice.title),
    el('p', {}, choice.format),
    el('p', { class: 'msg err', role: 'alert' }, message),
    el('div', { class: 'actions' },
      el('button', { class: 'btn', type: 'button', onclick: () => showImportChooser(stage, source) }, '返回'), retry),
  )
  retry.focus()
}

/**
 * 二维码图片识别路径：选图 → 本地 wasm 解码（src/qrdecode.ts）→ 文本路由（src/core/qrimport.ts）
 * → 与 Aegis / 迁移路径同一个 finishImportParse（查重、逐条拒绝、知悉语义全复用）。
 * 识别出的链接原文不回显 —— 预览只出现 label 与计数，与迁移粘贴路径同一纪律。
 */
async function runQrImport(stage: HTMLElement): Promise<void> {
  const picked = await pickFileBytes('.png,.jpg,.jpeg,image/png,image/jpeg')
  if (!picked.ok) {
    if (picked.error) showImportError(stage, 'qr', picked.error)
    return
  }
  const readable = picked.images.filter((f): f is { name: string; bytes: ArrayBuffer } => f.bytes !== null)
  const readNotes = picked.images.filter((f) => f.bytes === null).map((f) => `${f.name}：读不出图片内容`)
  if (readable.length === 0) {
    showImportError(stage, 'qr', readNotes.length > 0 ? readNotes.join('\n') : '没有选入图片')
    return
  }
  let outcomes: QrImageOutcome[]
  try {
    outcomes = await decodeQrImages(readable)
  } catch (err) {
    // 通道级失败（wasm 资源加载 / 校验不过）：整批报错，不假装成功
    showImportError(stage, 'qr', err instanceof Error ? err.message : String(err))
    return
  }
  const imageNotes = outcomes.map((o) =>
    o.error !== null
      ? `${o.name}：${o.error}`
      : o.texts.length > 0
        ? `${o.name}：识别出 ${o.texts.length} 枚二维码`
        : `${o.name}：没有识别到二维码`,
  )
  const texts = outcomes.flatMap((o) => o.texts)
  if (texts.length === 0) {
    showImportError(stage, 'qr', ['没有识别到二维码', ...readNotes, ...imageNotes].join('\n'))
    return
  }
  const parsed = candidatesFromQrTexts(texts)
  parsed.notes.unshift(...readNotes, ...imageNotes)
  finishImportParse(stage, 'qr', parsed)
}

async function runAegisImport(stage: HTMLElement): Promise<void> {
  const picked = await pickFileText('.json,application/json')
  if (!picked.ok) {
    if (picked.error) showImportError(stage, 'aegis', picked.error)
    return
  }
  const cls = classifyAegis(picked.text)
  if (!cls.ok) {
    showImportError(stage, 'aegis', `${picked.name}：${cls.error}`)
    return
  }
  if (cls.kind === 'plain') {
    // 明文备份：内层 db 就是 JSON 对象，重新序列化成文本喂给与加密路径相同的解析器
    let dbText: string
    try {
      const root = JSON.parse(picked.text) as { db: unknown }
      dbText = JSON.stringify(root.db)
    } catch {
      showImportError(stage, 'aegis', `${picked.name}：无法读取备份中的账号列表`)
      return
    }
    finishImportParse(stage, 'aegis', parseAegisEntries(dbText, { newUuid }))
    return
  }
  showAegisPassStage(stage, picked.text)
}

function showAegisPassStage(stage: HTMLElement, fileText: string): void {
  clear(stage)
  // 收编进 passwordField：label[for]、显示/遮住、Caps Lock 与其余口令框同口径
  const passF = passwordField('备份口令', '这份备份文件的口令', { autocomplete: 'off' })
  const pass = passF.input
  const msg = msgSlot()
  const btn = el('button', { class: 'btn primary', type: 'submit' }, '解密并读取') as HTMLButtonElement
  const form = el(
    'form',
    {
      onsubmit: (ev: Event) => {
        ev.preventDefault()
        btn.disabled = true
        btn.textContent = '正在派生密钥…'
        void (async () => {
          try {
            const dbText = await platform.aegis.decryptVault(fileText, pass.value)
            finishImportParse(stage, 'aegis', parseAegisEntries(dbText, { newUuid }))
          } catch (err) {
            msg.className = 'msg err'
            msg.textContent = err instanceof Error ? err.message : String(err)
            btn.disabled = false
            btn.textContent = '解密并读取'
          }
        })()
      },
    },
    passF.node,
    msg,
    el(
      'div',
      { class: 'actions' },
      el('button', { class: 'btn', type: 'button', onclick: () => showImportChooser(stage, 'aegis') }, '换文件'),
      btn,
    ),
  )
  stage.appendChild(el('p', { class: 'd-hint2', style: 'margin:0 0 10px' }, '口令只在解密这一下使用，不落任何文件或日志。'))
  stage.appendChild(form)
  void stage.offsetWidth
  pass.focus()
}

function showMigrationInput(stage: HTMLElement): void {
  clear(stage)
  const taId = fieldId('mig')
  const ta = el('textarea', {
    id: taId,
    rows: '6',
    placeholder: 'otpauth-migration://offline?data=…\n也可以每行一段裸 data Base64（兼容裸 + 与 %2B 两种 percent 形态）',
  }) as HTMLTextAreaElement
  const msg = msgSlot()

  const runParse = (): void => {
    const lines = ta.value
      .split(/[\r\n]+/)
      .map((l) => l.trim())
      .filter((l) => l !== '')
    if (lines.length === 0) {
      msg.className = 'msg err'
      msg.textContent = '请先粘贴迁移链接或 Base64，或选 .txt 文件。'
      return
    }
    const raws: MigrationRawEntry[] = []
    const notes: string[] = []
    const failures: string[] = []
    lines.forEach((line, i) => {
      const dec = /^otpauth-migration:\/\//i.test(line)
        ? decodeMigrationUri(line)
        : decodeMigrationData(line.replace(/^data=/i, ''))
      if (dec.ok) {
        raws.push(...dec.entries)
        notes.push(...dec.warnings)
        if (dec.batch.size > 1) {
          notes.push(`第 ${i + 1} 行声明本批共 ${dec.batch.size} 张（这是第 ${dec.batch.index + 1} 张）：一次只解析了粘贴进来的内容`)
        }
      } else {
        failures.push(`第 ${i + 1} 行：${dec.error}`)
      }
    })
    if (raws.length === 0) {
      msg.className = 'msg err'
      msg.textContent = failures.length > 0 ? failures.join('\n') : '没有可解析的内容。'
      return
    }
    const built = migrationCandidates(raws)
    built.notes.unshift(...failures, ...notes)
    finishImportParse(stage, 'migration', built)
  }

  const parseBtn = el('button', { class: 'btn primary', type: 'button', onclick: runParse }, '解析')

  stage.appendChild(
    el(
      'div',
      { class: 'field-block' },
      el('label', { for: taId }, '迁移内容（多行 = 多张 QR / 批次）'),
      ta,
      el(
        'div',
        { class: 'actions', style: 'margin-top:8px' },
        el(
          'button',
          {
            class: 'btn small',
            type: 'button',
            onclick: () =>
              void (async () => {
                const picked = await pickFileText('.txt,text/plain')
                if (!picked.ok) {
                  if (picked.error) toast(picked.error, 'err')
                  return
                }
                ta.value = picked.text
              })(),
          },
          '选 .txt 文件…',
        ),
      ),
    ),
  )
  stage.appendChild(msg)
  stage.appendChild(
    el(
      'div',
      { class: 'actions' },
      el('button', { class: 'btn', type: 'button', onclick: () => showImportChooser(stage, 'migration') }, '返回'),
      parseBtn,
    ),
  )
  void stage.offsetWidth
  ta.focus()
}

function finishImportParse(stage: HTMLElement, source: ImportSource, parsed: { candidates: ImportCandidate[]; notes: string[] }): void {
  if (parsed.candidates.length === 0) {
    // 文件级失败：core 的签名把这类失败放进 notes（「【无法导入】…」前缀），当错误展示
    showImportError(stage, source, parsed.notes.length > 0 ? parsed.notes.join('\n') : '没有可导入的条目')
    return
  }
  showImportPreview(stage, parsed)
}

function showImportPreview(stage: HTMLElement, parsed: { candidates: ImportCandidate[]; notes: string[] }): void {
  clear(stage)
  if (!model.payload) return
  const rows = planImport(parsed.candidates, model.payload.entries)
  const rejected = rows.filter((r) => r.entry === null)
  const pairs: { row: ImportRow; cb: HTMLInputElement }[] = []
  for (const row of rows) if (row.entry !== null) pairs.push({ row, cb: null as unknown as HTMLInputElement })

  const caps = el(
    'p',
    { class: 'caps', style: 'margin:0 0 8px' },
    `可导入 ${pairs.length - pairs.filter((p) => p.row.duplicateOf !== null).length} 条 · 疑似重复 ${pairs.filter((p) => p.row.duplicateOf !== null).length} 条 · 拒收 ${rejected.length} 条`,
  )
  const list = el('div', { style: 'max-height:38vh;overflow-y:auto;border:1px solid var(--line);border-radius:12px;padding:2px 12px 8px' })
  const confirmBtn = el('button', { class: 'btn primary', type: 'button' }, '并入') as HTMLButtonElement

  const syncConfirm = (): void => {
    const n = pairs.filter((p) => p.cb.checked).length
    confirmBtn.textContent = n > 0 ? `并入 ${n} 条` : '并入'
    confirmBtn.disabled = n === 0
  }

  let firstAccepted = true
  for (const row of rows) {
    if (row.entry === null) {
      list.appendChild(
        el(
          'div',
          { class: 'chip warn', style: 'display:flex;gap:6px;align-items:flex-start;margin:8px 0;line-height:1.55;white-space:normal;text-align:left' },
          icon('i-alert'),
          el('span', {}, el('b', {}, row.label), '：', row.reason ?? '不可导入'),
        ),
      )
      continue
    }
    const cb = el('input', { type: 'checkbox' }) as HTMLInputElement
    cb.checked = row.duplicateOf === null
    cb.addEventListener('change', syncConfirm)
    const pair = pairs.find((p) => p.row === row)
    if (pair) pair.cb = cb
    list.appendChild(
      el(
        'label',
        { class: 'check-row', style: firstAccepted ? '' : 'border-top:1px dashed var(--line)' },
        cb,
        el(
          'span',
          {},
          row.label,
          el('br'),
          el(
            'span',
            { class: 'desc' },
            `${row.entry.algo} · ${row.entry.digits} 位 · ${row.entry.period} 秒`,
            row.duplicateOf !== null ? ` · 疑似与「${row.duplicateOf}」重复（默认不勾）` : '',
            // 恢复码提醒（v1.1 第 4 项）：命中行尾追加一句，非阻塞、无新勾选项 ——
            // ack 已由 planImport 预写（预览即送达，并入后录入表单不再重复）
            needsRecoveryHint(row.entry.issuer) ? ` · ${RECOVERY_HINT_TEXT}` : '',
          ),
        ),
      ),
    )
    firstAccepted = false
  }

  const notesBox = el('div', { class: 'd-card', style: 'margin-top:10px' }, el('span', { class: 'caps' }, '注记'))
  if (parsed.notes.length > 0) notesBox.appendChild(el('p', {}, parsed.notes.join('；')))
  // 恢复码提醒汇总（v1.1 第 4 项）：命中行逐行已带提示，这里再给一句总量口径。
  // 讲事实不吓人、无新勾选项、无闸门；不命中（如未知 issuer）时此行整个不出现。
  const hintCount = rows.filter((r) => r.entry !== null && needsRecoveryHint(r.entry.issuer)).length
  if (hintCount > 0) {
    notesBox.appendChild(
      el(
        'p',
        { class: 'd-hint2' },
        `${hintCount} 条来自通常随 2FA 发放恢复码（备份码）的站点——把各自的恢复码存好；丢了种子又没存恢复码，可能被锁在门外。`,
      ),
    )
  }
  if (!model.vaultExists) {
    notesBox.appendChild(el('p', { class: 'd-hint2' }, platform.kind === 'tauri'
      ? model.protection === 'device' ? '所选账号将加密保存在本机。' : '确认后设置主口令，即可加密保存。'
      : '浏览器内存演示：并入不会持久化，关闭页面即丢失。'))
  }
  notesBox.appendChild(el('p', { class: 'd-hint2' }, '图标、群组/分组信息一律不迁移。'))

  confirmBtn.addEventListener(
    'click',
    () =>
      void (async () => {
        if (!model.payload) return
        const chosen = pairs.filter((p) => p.cb.checked && p.row.entry !== null).map((p) => p.row.entry as TotpEntry)
        if (chosen.length === 0) return
        const skipped = rejected.length + pairs.filter((p) => p.row.duplicateOf !== null && !p.cb.checked).length
        const ok = await commitCandidate({ ...model.payload, entries: [...model.payload.entries, ...chosen] })
        if (ok) {
          closeDialog()
          if (ok === 'saved') toast(
            `已并入 ${chosen.length} 条${skipped > 0 ? `（另有 ${skipped} 条未勾选/被拒收，未并入）` : ''}${model.vaultExists ? '（写回加密库）' : '（仅内存演示，不会落盘）'}`,
            'ok',
          )
        }
      })(),
  )

  stage.appendChild(caps)
  stage.appendChild(list)
  stage.appendChild(notesBox)
  stage.appendChild(
    el(
      'div',
      { class: 'actions' },
      el('button', { class: 'btn', type: 'button', onclick: () => showImportChooser(stage) }, '返回'),
      confirmBtn,
    ),
  )
  syncConfirm()
}

// —— 导出对话框 ——（排除清单 + 显式知悉勾选共用一套；绝不静默丢参数）

type Exclusion = { label: string; reason: string }

function exportSummary(entries: readonly TotpEntry[], excludedCount: number): HTMLElement {
  const withRecovery = entries.filter((entry) => recoveryCodeCount(entry) > 0).length
  return el('div', { class: 'export-summary' },
    el('p', {}, `本次导出 ${entries.length - excludedCount} 个账号。`),
    withRecovery > 0
      ? el('p', { class: 'export-recovery' }, `本机有 ${withRecovery} 个账号保存了恢复码。此次导出不包含恢复码，完整 .lotp 快照可以保留它们。`)
      : null,
  )
}

function exclusionBlock(excluded: readonly Exclusion[]): HTMLElement {
  const box = el(
    'div',
    { class: 'd-card', style: 'margin:4px 0 0;max-height:26vh;overflow-y:auto' },
    el('span', { class: 'caps' }, `未包含的条目（${excluded.length} 条）`),
  )
  for (const x of excluded) {
    box.appendChild(el('p', { style: 'margin:7px 0 0' }, el('b', {}, x.label), '：', x.reason))
  }
  return box
}

function sheetExportAegis(): HTMLElement {
  const stage = el('div', {})
  const dialog = dialogShell(
    '导出 Aegis 加密备份',
    'Aegis 可以导入这份加密文件。请为导出文件单独设置备份口令。',
    stage,
  )
  showAegisPassForm(stage)
  return dialog
}

function showAegisPassForm(stage: HTMLElement): void {
  clear(stage)
  const entries = model.payload?.entries ?? []
  if (entries.length === 0) {
    stage.appendChild(el('p', { class: 'msg err', role: 'alert' }, '库里还没有条目可导出。'))
    return
  }
  if (!platform.aegis.available) {
    stage.appendChild(
      el(
        'p',
        { class: 'msg err', role: 'alert', style: 'white-space:normal' },
        '当前环境无法导出 Aegis 加密文件。请在 LocalOTP 应用中导出。',
      ),
    )
    return
  }
  const passF = passwordField('备份口令', '给这份备份文件设口令（至少 8 位）')
  const confirmF = passwordField('确认口令', '再输一遍')
  const pass = passF.input
  const confirm = confirmF.input
  const msg = msgSlot()
  const form = el(
    'form',
    {
      onsubmit: (ev: Event) => {
        ev.preventDefault()
        if (pass.value.length < 8) {
          msg.className = 'msg err'
          msg.textContent = '口令至少 8 位。忘了它，这份备份谁也解不开（包括本应用）。'
          return
        }
        if (pass.value !== confirm.value) {
          msg.className = 'msg err'
          msg.textContent = '两次不一致。'
          return
        }
        const build = buildAegisDbJson(entries, { newUuid })
        if (!build.ok) {
          msg.className = 'msg err'
          msg.textContent = build.error
          return
        }
        showAegisConfirm(stage, build, entries, pass.value)
      },
    },
    passF.node,
    confirmF.node,
    msg,
    el(
      'div',
      { class: 'actions' },
      el('button', { class: 'btn', type: 'button', onclick: () => closeDialog() }, '取消'),
      el('button', { class: 'btn primary', type: 'submit' }, '下一步'),
    ),
  )
  stage.appendChild(el('p', { class: 'd-hint2', style: 'margin:0 0 10px' }, '口令只保护这份文件；建议与主口令不同，并与备份文件分开存放。'))
  stage.appendChild(form)
  void stage.offsetWidth
  pass.focus()
}

function showAegisConfirm(stage: HTMLElement, build: Extract<AegisDbBuild, { ok: true }>, entries: readonly TotpEntry[], passphrase: string): void {
  clear(stage)
  const { dbJson, excluded } = build
  const msg = msgSlot()
  const btn = el('button', { class: 'btn primary', type: 'button' }, '加密并保存…') as HTMLButtonElement
  const know =
    excluded.length > 0
      ? checkboxRow(`我已知悉以下 ${excluded.length} 条未包含`, '被排除的条目在本应用里仍正常出码，但不在这份备份里', false)
      : null
  const gate = (): boolean => excluded.length > 0 && know !== null && !know.checked()
  btn.disabled = gate()
  if (know) {
    know.node.addEventListener('change', () => {
      btn.disabled = gate()
    })
  }

  if (know) stage.appendChild(know.node)
  if (excluded.length > 0) stage.appendChild(exclusionBlock(excluded))
  stage.appendChild(msg)
  stage.appendChild(exportSummary(entries, excluded.length))
  stage.appendChild(
    el(
      'div',
      { class: 'actions' },
      el('button', { class: 'btn', type: 'button', onclick: () => showAegisPassForm(stage) }, '上一步'),
      btn,
    ),
  )
  btn.addEventListener(
    'click',
    () =>
      void (async () => {
        btn.disabled = true
        btn.textContent = '正在加密…'
        try {
          const container = await platform.aegis.encryptVault(JSON.stringify(dbJson), passphrase)
          const name = `aegis-backup-${todayStamp()}.json`
          const result = await saveTextFile(name, 'application/json', container)
          const copy = saveOutcomeText(result)
          const retry = (): void => {
            btn.disabled = gate()
            btn.textContent = '加密并保存…'
          }
          // 取消 = 静默回到可重试；兜底下载 = 只说「已触发」，两者都不算备份完成、
          // 都不关对话框（关了就等于告诉用户"事情办完了"）
          if (copy === null) {
            retry()
            return
          }
          if (result.outcome !== 'saved') {
            msg.className = 'msg warn'
            msg.textContent = copy
            retry()
            return
          }
          closeDialog()
          toast(`${copy} —— 建议立刻用「导入」回读这份文件验证一次`, 'ok')
        } catch (err) {
          msg.className = 'msg err'
          msg.textContent = err instanceof Error ? err.message : String(err)
          btn.disabled = gate()
          btn.textContent = '加密并保存…'
        }
      })(),
  )
}

function sheetExportMigration(): HTMLElement {
  const stage = el('div', {})
  const dialog = dialogShell(
    '导出 Google 迁移链接',
    '生成 otpauth-migration:// 链接与 .txt，可显示二维码供 GA 手机端扫码导入；二维码内容就是未加密种子，默认不渲染。',
    stage,
  )
  const entries = model.payload?.entries ?? []
  if (entries.length === 0) {
    stage.appendChild(el('p', { class: 'msg err', role: 'alert' }, '库里还没有条目可导出。'))
    return dialog
  }
  const res = encodeMigrationUri(entries, { batchId: newBatchId() })
  if (!res.ok) {
    stage.appendChild(el('p', { class: 'msg err', role: 'alert' }, res.error))
    return dialog
  }
  const masked = `otpauth-migration://offline?data=••••（共 ${res.uri.length} 字符，内容是未加密种子）`
  const taId2 = fieldId('miguri')
  const ta = el('textarea', { id: taId2, rows: '5', readonly: true, style: 'color:var(--text-2)' }) as HTMLTextAreaElement
  ta.value = masked
  let revealed = false
  const toggle = el(
    'button',
    {
      class: 'btn small',
      type: 'button',
      onclick: () => {
        revealed = !revealed
        ta.value = revealed ? res.uri : masked
        toggle.textContent = revealed ? '遮住' : '显示完整链接'
      },
    },
    '显示完整链接',
  )
  const seedKnow = checkboxRow('我知道链接内容就是未加密的种子本体', '复制或保存之后，任何拿到它的人都能直接算码', false)
  const know = checkboxRow(`我已知悉以下 ${res.excluded.length} 条未包含`, '被排除的条目在本应用里仍正常出码，但不在导出物里', false)
  const copyBtn = el('button', { class: 'btn primary', type: 'button' }, '复制链接') as HTMLButtonElement
  const saveBtn = el('button', { class: 'btn', type: 'button' }, '保存 .txt…') as HTMLButtonElement

  // 屏上出码：内容就是未加密种子本体 —— 知悉项勾选前按钮锁死，绝不静默渲染；
  // 遮住时把 dataURL 从 DOM 里撤掉，与链接文本的「显示/遮住」同一套交互。
  const qrBtn = el('button', {
    class: 'btn small',
    type: 'button',
    title: '二维码内容是未加密种子，默认不渲染',
  }, '显示二维码') as HTMLButtonElement
  const qrImg = el('img', {
    alt: '迁移链接二维码（内容即未加密种子本体）',
    width: '232',
    height: '232',
    style: 'display:block;margin:0 auto;background:#fff;border:1px solid var(--line);border-radius:8px',
  }) as HTMLImageElement
  const qrBox = el(
    'div',
    { class: 'pv', hidden: true },
    qrImg,
    el('p', { class: 'pv-cap', style: 'color:var(--warn);font-weight:600' }, '二维码内容即未加密种子本体 —— 注意周围环境（旁观者 / 屏摄 / 投屏）'),
  )
  const qrMsg = el('p', { class: 'msg err', role: 'alert', hidden: true })
  let qrShown = false
  const hideQr = (): void => {
    qrImg.removeAttribute('src') // 从 DOM 撤掉 dataURL：里面就是种子本体
    qrBox.hidden = true
    qrMsg.hidden = true
    qrBtn.textContent = '显示二维码'
    qrShown = false
  }
  const showQr = (): void => {
    try {
      qrImg.src = qrToDataUrl(res.uri)
    } catch (err) {
      qrMsg.textContent = err instanceof Error ? err.message : String(err)
      qrMsg.hidden = false
      return
    }
    qrMsg.hidden = true
    qrBox.hidden = false
    qrBtn.textContent = '遮住二维码'
    qrShown = true
  }
  qrBtn.addEventListener('click', () => {
    if (qrShown) hideQr()
    else showQr()
  })

  const gate = (): boolean => !seedKnow.checked() || (res.excluded.length > 0 && !know.checked())
  copyBtn.disabled = gate()
  saveBtn.disabled = gate()
  qrBtn.disabled = gate()
  for (const cb of [seedKnow, know]) {
    cb.node.addEventListener('change', () => {
      copyBtn.disabled = gate()
      saveBtn.disabled = gate()
      qrBtn.disabled = gate()
      if (qrShown && gate()) hideQr() // 撤销知悉 → 立即收回二维码
    })
  }

  stage.appendChild(el('div', { class: 'field-block' }, el('label', { for: taId2 }, '迁移链接'), ta))
  stage.appendChild(el('div', { style: 'display:flex;gap:8px;margin-top:-6px' }, toggle))
  if (res.excluded.length > 0) {
    stage.appendChild(exclusionBlock(res.excluded))
    stage.appendChild(know.node)
  }
  stage.appendChild(seedKnow.node)
  stage.appendChild(qrBox)
  stage.appendChild(qrMsg)
  stage.appendChild(
    el(
      'p',
      { class: 'd-hint2' },
      '迁移格式不含备注与置顶信息（格式固有限制，不是逐条排除）。GA 手机端只认二维码，链接可喂给 extract_otp_secrets 等互认工具。',
    ),
  )
  stage.appendChild(exportSummary(entries, res.excluded.length))
  stage.appendChild(
    el(
      'div',
      { class: 'actions' },
      qrBtn,
      saveBtn,
      copyBtn,
    ),
  )

  copyBtn.addEventListener(
    'click',
    () =>
      void (async () => {
        const r = await copyOneTimeCode(res.uri, { clearAfterMs: clipboardClearMs() })
        copiedToast('迁移链接', r)
      })(),
  )
  saveBtn.addEventListener(
    'click',
    () =>
      void (async () => {
        const name = `otpauth-migration-${todayStamp()}.txt`
        const result = await saveTextFile(name, 'text/plain', `${res.uri}\n`)
        const copy = saveOutcomeText(result)
        // 取消就静默留在对话框里；兜底下载只报「已触发」，措辞跟着判定走，不冒充落盘确认
        if (copy === null) return
        toast(`${copy} —— 内容是未加密种子，按口令同等级对待`, result.outcome === 'saved' ? 'ok' : 'warn')
      })(),
  )
  return dialog
}

function sheetExportPlain(): HTMLElement {
  const stage = el('div', {})
  const dialog = dialogShell(
    '导出 Aegis 明文 JSON',
    '这是唯一的明文文件出口：文件里就是未加密的种子本体，与 Aegis 加密 vault 是同一容器的两种形态。',
    stage,
  )
  const entries = model.payload?.entries ?? []
  if (entries.length === 0) {
    stage.appendChild(el('p', { class: 'msg err', role: 'alert' }, '库里还没有条目可导出。'))
    return dialog
  }
  const build = buildAegisDbJson(entries, { newUuid })
  if (!build.ok) {
    stage.appendChild(el('p', { class: 'msg err', role: 'alert' }, build.error))
    return dialog
  }
  const msg = msgSlot()
  const btn = el('button', { class: 'btn primary', type: 'button' }, '保存明文文件…') as HTMLButtonElement
  const plainKnow = checkboxRow('我明确需要明文文件并知晓其中是未加密种子', '拿到这份文件的任何人（包括同步盘、回收站）都能直接算码', false)
  const know =
    build.excluded.length > 0
      ? checkboxRow(`我已知悉以下 ${build.excluded.length} 条未包含`, '被排除的条目在本应用里仍正常出码，但不在这份文件里', false)
      : null
  const gate = (): boolean => !plainKnow.checked() || (build.excluded.length > 0 && know !== null && !know.checked())
  btn.disabled = gate()
  const cbs: { node: HTMLElement; checked: () => boolean }[] = know ? [plainKnow, know] : [plainKnow]
  for (const cb of cbs) {
    cb.node.addEventListener('change', () => {
      btn.disabled = gate()
    })
  }

  if (know) stage.appendChild(know.node)
  if (build.excluded.length > 0) stage.appendChild(exclusionBlock(build.excluded))
  stage.appendChild(plainKnow.node)
  stage.appendChild(msg)
  stage.appendChild(exportSummary(entries, build.excluded.length))
  stage.appendChild(
    el(
      'div',
      { class: 'actions' },
      el('button', { class: 'btn', type: 'button', onclick: () => closeDialog() }, '取消'),
      btn,
    ),
  )
  btn.addEventListener(
    'click',
    () =>
      void (async () => {
        const name = `aegis-plain-backup-${todayStamp()}.json`
        const result = await saveTextFile(name, 'application/json', buildAegisPlainFile(build.dbJson))
        const copy = saveOutcomeText(result)
        const retry = (): void => {
          btn.disabled = gate()
          btn.textContent = '保存明文文件…'
        }
        if (copy === null) {
          retry()
          return
        }
        if (result.outcome !== 'saved') {
          msg.className = 'msg warn'
          msg.textContent = copy
          retry()
          return
        }
        closeDialog()
        toast(`${copy} —— 这是未加密种子本体，别放同步盘；建议用完即删`, 'ok')
      })(),
  )
  return dialog
}

// ---------------------------------------------------------------- 锁定 / 首启屏的动态字

function renderLocked(): void {
  const device = model.protection === 'device'
  const heading = $('lock-title')
  if (heading) heading.textContent = device ? '打开本机保管库' : '输入主口令解锁'
  const status = $('lock-status')
  if (status) status.textContent = device ? '本机保护' : '保管库已上锁'
  const pwField = $('lk-pw')?.closest<HTMLElement>('.field-block')
  if (pwField) pwField.hidden = device
  const lead = $('lock-lead')
  if (lead) lead.textContent = device ? '请使用建立保管库时的 Windows 账户重试。'
    : changedMasterWhileLocked ? '主口令已更换，请使用新主口令解锁。' : '主口令只在本机用于解开保管库，不会上传，也不会保存到任何文件。'
  const err = $('lk-err')
  // 错误槽位常驻占位（CSS min-height）：报错不把「解锁」按钮顶下去；空文本不进 innerText
  if (err) err.textContent = model.unlockError ?? ''
  const btn = $('lk-btn') as HTMLButtonElement | null
  if (btn) {
    btn.disabled = changingProtection === 'rekey'
    btn.textContent = btn.disabled ? '正在完成改密…' : device ? '重新打开' : '解锁'
  }
  const recovery = $('lock-recovery')
  if (recovery) {
    const visible = device && model.unlockError !== null
    recovery.hidden = !visible
    clear(recovery)
    if (visible) {
      const hasCopy = model.escapeAvailable === true
      const note = hasCopy
        ? '找到了本机恢复副本 vault.escape.lotp。副本只包含关闭应用锁时的数据，打开需要当时的主口令。'
        : model.escapeAvailable === false
          ? '未检测到结构完整的本机恢复副本。可以用另存的加密快照和对应口令恢复。'
          : '暂时无法检查本机恢复副本。可以用另存的加密快照和对应口令恢复。'
      recovery.append(
        el('p', {}, note),
        el('details', { class: 'diag' }, el('summary', {}, '查看恢复步骤'),
          el('ol', {},
            el('li', {}, '在下方查看库文件位置，再完全退出应用。如果应用还在托盘里，从托盘菜单选择「退出」。'),
            el('li', {}, '将包含库文件的整个目录移到安全位置保留。'),
            el('li', {}, hasCopy
              ? '在原路径重新建一个空目录，将保留的 vault.escape.lotp 复制进去并命名为 vault.lotp。重开应用，用关闭应用锁时的主口令解锁。'
              : '重开应用，在空列表点「从备份恢复」，选择加密快照并输入这份快照的口令。'),
          ),
          hasCopy ? el('p', {}, '有更新的加密快照时，移走原目录后直接重开应用，从空列表点「从备份恢复」。') : null,
        ),
      )
    }
  }
  void platform.vaultPath().then((p) => {
    const node = $('lock-path')
    if (node && p) node.textContent = p
  })
}

function applyTheme(): void {
  // 主题三态：light（出厂/兜底）、dark、system（跟系统）。首帧由 index.html 的
  // data-theme="light" 钉住 —— 库没解锁读不到设置时一律浅色兜底，解锁后按库值应用；
  // 显式选了 system/dark 的用户解锁前会短暂浅色，这是「不新增 localStorage 偏好层」
  // 的既定取舍（那层会跟加密库状态分叉）。system 不再删属性而是显式标记，
  // CSS 只在 data-theme=system|dark 下走深色 —— 首帧预绘制不可能再是暗底。
  const theme = model.payload?.settings.theme ?? 'light'
  document.documentElement.setAttribute('data-theme', theme)
}

// ---------------------------------------------------------------- 循环与事件

function lockWhenBackgrounded(): void {
  if (model.payload?.settings.lockOnBlur && modalGate.shouldLockOnBlur()) doLock()
}

function startLoops(): void {
  // iOS 键盘会缩小 visualViewport，布局视口可能保持原高。让表单操作栏跟随可见区域。
  const viewport = window.visualViewport
  if (viewport) {
    const syncViewport = () => {
      const style = document.documentElement.style
      if (viewport.scale !== 1) {
        style.removeProperty('--visible-height')
        style.removeProperty('--visible-top')
        return
      }
      style.setProperty('--visible-height', `${viewport.height}px`)
      style.setProperty('--visible-top', `${viewport.offsetTop}px`)
    }
    viewport.addEventListener('resize', syncViewport)
    viewport.addEventListener('scroll', syncViewport)
    syncViewport()
  }
  // 出码与时间轨：200ms 一次，够平滑也不空转
  window.setInterval(() => void tick(), 200)
  // 自动上锁检查（未设防会话没有可锁的东西，跳过）
  window.setInterval(() => {
    if (model.view !== 'app' || !model.vaultExists || !model.payload) return
    const secs = model.payload.settings.autoLockSeconds
    if (secs > 0 && Date.now() - model.lastActivity > secs * 1000) void doLock()
  }, 1000)

  const mark = () => {
    model.lastActivity = Date.now()
  }
  for (const ev of ['pointerdown', 'keydown', 'wheel', 'touchstart']) {
    window.addEventListener(ev, mark, { passive: true })
  }
  document.addEventListener('pointerdown', (ev) => {
    if (!(ev.target instanceof Element) || !ev.target.closest('.more')) closeEntryMenus()
  })
  document.addEventListener('focusin', (ev) => {
    if (!(ev.target instanceof Element) || !ev.target.closest('.more')) closeEntryMenus()
  })

  // 系统对话框（原生保存框 / 文件选择框）抢焦点不是「用户切走」：modalGate 期间抑制失焦锁，
  // 对话框一关（含取消与异常）就撤销 —— 用户真开着的 lockOnBlur 一点没被动过。
  window.addEventListener('blur', lockWhenBackgrounded)

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      lockWhenBackgrounded()
    } else {
      // 从睡眠/切回来：墙钟可能已经飘了一个量级，立刻重新对表
      mark()
      if (model.payload) void calibrate('auto')
    }
  })

  window.addEventListener('keydown', (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && model.sheet) {
      requestCloseDialog()
      return
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'l') {
      ev.preventDefault()
      requestAppLock()
      return
    }
    if (ev.key === '/' && model.view === 'app' && model.tab === 'entries' && !(ev.target instanceof HTMLInputElement) && !(ev.target instanceof HTMLTextAreaElement)) {
      ev.preventDefault()
      ;($('search') as HTMLInputElement | null)?.focus()
    }
  })

  // 睡眠恢复的另一条路：浏览器会节流定时器，回来后差值巨大就重对表
  let lastTick = Date.now()
  window.setInterval(() => {
    const now = Date.now()
    if (now - lastTick > 120_000 && model.payload) void calibrate('auto')
    lastTick = now
  }, 5000)
}

async function tick(): Promise<void> {
  if (model.view !== 'app') return
  await refreshCodes()
  // 时基文字每秒变化，只在文字真的变了时重建
  const wall = Date.now()
  const st = describeClock(model.clock, wall)
  const ago = hoursSinceCalibration(model.clock, wall)
  const text = model.clock.source === 'none' ? st.message : st.level === 'ok' ? `时基正常 · 偏差 ${formatSkew(st.skewMs)}${ago === null ? '' : ` · ${formatCalibratedAgo(model.clock, wall)}`}` : st.message
  const host = $('settings-clock-controls') ?? $('timebase')
  if (!host) {
    updateClockAlert()
  } else if (!calibrating && host.dataset.text !== text && !host.contains(document.activeElement)) {
    host.dataset.text = text
    renderTimebase()
  }
}

// ---------------------------------------------------------------- 启动

async function boot(): Promise<void> {
  buildShell()
  showView('boot')
  void platform.shell.onLock(requestAppLock)
  try {
    await platform.shell.onHidden(lockWhenBackgrounded)
    await platform.shell.onExitRequested(finishPendingWork)
    const [status, label] = await Promise.all([platform.vault.status(), platform.kdfLabel()])
    applyVaultProtectionStatus(status)
    kdfText = label
    model.clock = await platform.clock.load()
    model.unlockError = null
    const state = status.state ?? (status.exists ? 'locked' : 'absent')
    if (state === 'absent' && !status.exists) {
      firstUseGuideVisible = claimFirstUseGuide()
      // 空会话：不强制启动设口令、不放预置。桌面端首次实际保存才建库；
      // 浏览器模式可内存演示，但不会冒充持久化。
      model.vaultExists = false
      model.payload = createEmptyPayload()
      showView('app')
      renderAll()
      pushShellSettingsLoud()
    } else if (state === 'unlocked' || (status.exists && model.protection === 'device')) {
      model.vaultExists = true
      model.payload = state === 'unlocked' ? await platform.vault.read() : await platform.vault.unlockDevice()
      showView('app')
      renderAll()
      resumeAccountDraft()
      pushShellSettingsLoud()
      reportLoadNotices()
    } else {
      // 锁定态启动：库里的壳层设置还读不到，托盘/热键按出厂默认跑，
      // 解锁成功后再补推（pushShellSettings 在解锁路径上）。这是如实降级，不是静默。
      model.vaultExists = true
      showView('locked')
    }
  } catch (err) {
    model.unlockError = model.protection === 'device' && model.vaultExists
      ? '当前 Windows 账户无法打开这份保管库。'
      : `打不开保管库：${err instanceof Error ? err.message : String(err)}`
    showView('locked')
  }
  startLoops()
}

void boot()
