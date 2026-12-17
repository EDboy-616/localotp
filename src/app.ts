// UI 编排：只持视图状态，不存明文密钥；落盘/加解密一律经 platform.ts。
import brandMark from '../src-tauri/icons/128x128.png'
import { copyOneTimeCode, type CopyResult } from './core/clipboard.js'
import { EMPTY_CLOCK, STALE_AFTER_HOURS, adjustManual, applyProbe, describeClock, formatCalibratedAgo, formatSkew, trustedNowMs, type ClockState, } from './core/clock.js'
import { HOTP_ALGOS, MAX_DIGITS, MIN_DIGITS, type HotpAlgo } from './core/hotp.js'
import { buildOtpauthUri, parseCredentialInput } from './core/otpauth.js'
import { DEFAULT_SETTINGS, DEFAULT_HOTKEY_ACCELERATOR, createEmptyPayload, hasMultipleUnnamed, makeEntry, matchEntry, normalizeRecoveryCodes, numberUnnamedEntries, recoveryCodeCount, sortEntries, validatePayload, type AccountDraft, type TotpEntry, type VaultPayload, type VaultSettings, } from './core/schema.js'
import { groupCode, periodProgress, secondsRemaining, timeStep, totpAtStep } from './core/totp.js'
import type { VaultStatus } from './core/vault.js'
import { decodeTotpSecret } from './core/base32.js'
import { buildAegisDbJson, buildAegisPlainFile, classifyAegis, parseAegisEntries, type AegisDbBuild, type ImportCandidate, } from './core/aegis.js'
import { decodeMigrationData, decodeMigrationUri, encodeMigrationUri, type MigrationRawEntry, } from './core/migration.js'
import { migrationCandidates, planImport, type ImportRow } from './core/import.js'
import { needsRecoveryHint, RECOVERY_HINT_TEXT } from './core/recoveryhint.js'
import { candidatesFromQrTexts } from './core/qrimport.js'
import { decodeQrImages, type QrImageOutcome } from './qrdecode.js'
import { detectPlatform, type Platform, type ProbeResult, type ShellPrefsView } from './platform.js'
import { qrToDataUrl } from './qr.js'
import { autostartPendingAfter, decideAutostartPush } from './autostart.js'
import { createModalLockGate } from './system-modal.js'
import { detectImportFile, pickFilesNative } from './filepick.js'
import { prepareSnapshotRestore } from './restore.js'
import { createDraftWriter, type DraftWriteResult } from './draft-writer.js'
import { persistBlockReason, persistBlockResult } from './persist-busy.js'
import { MASKED_CODE_TEXT, scrubCodeCells } from './lock-scrub.js'
import { takeLoadNotices } from './load-notices.js'
import { saveBinaryFile as saveBinaryFileCore, saveOutcomeText, saveTextFile as saveTextFileCore, type SaveFileHandle, type SaveResult, type SavePayload, type SavePickerOptions, type SavePorts, type SaveWritable, } from './save.js'

const platform: Platform = detectPlatform()

let kdfText = 'scrypt'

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
  const name = issuer.trim()
  const key = name.toLowerCase()
  return Object.hasOwn(ISSUER_ALIASES, key) ? ISSUER_ALIASES[key]! : name
}

type View = 'boot' | 'locked' | 'app'
type Tab = 'entries' | 'backup'

type Sheet =
  | { kind: 'add' }
  | { kind: 'edit'; id: string }
  | { kind: 'settings' }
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
let restoringLocal = false

let writesInFlight = 0

interface CodeCache {
  entry: TotpEntry
  code: string
  next: string
  step: string
  remain: number
}

interface Model {
  view: View
  tab: Tab

  vaultExists: boolean
  protection: 'device' | 'password'
  deviceAvailable: boolean
  escapeAvailable: boolean | null
  orphanDeviceKey: boolean
  recoveryProtection: 'device' | 'password' | null
  localRecoveryRequired: boolean
  clock: ClockState
  payload: VaultPayload | null
  query: string
  mask: boolean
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
  recoveryProtection: null,
  localRecoveryRequired: false,
  clock: EMPTY_CLOCK,
  payload: null,
  query: '',
  mask: false,
  calib: 'idle',
  calibError: null,
  sheet: null,
  codes: new Map<string, CodeCache>(),
  lastActivity: Date.now(),
  unlockError: null,
}

let sessionEpoch = 0
function sessionIsCurrent(epoch: number): boolean {
  return epoch === sessionEpoch && model.view === 'app'
}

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
    el('label', { class: 'top-search', id: 'top-search' }, el('input', {
      id: 'search', type: 'search', placeholder: '搜索', 'aria-label': '搜索名称或账号',
      oninput: (ev: Event) => { model.query = (ev.target as HTMLInputElement).value; renderEntries() },
    })),
    el(
      'div',
      { class: 'top-actions' },
      el('button', { class: 'iconbtn', id: 'btn-settings', title: '设置', 'aria-label': '设置', onclick: () => openSheet({ kind: 'settings' }) }, icon('i-settings')),
      el('button', { class: 'add-btn', id: 'btn-add', title: '添加账号', 'aria-label': '添加账号', onclick: () => openSheet({ kind: 'add' }) }, icon('i-plus')),
    ),
  )

  const stage = el(
    'main',
    { class: 'stage', id: 'stage' },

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
      el('button', { class: 'clock-alert', id: 'clock-alert', hidden: true, onclick: () => openSettingsClock() }, icon('i-clock'), el('span', { id: 'clock-alert-text' }, '时间校准')),
      el('div', { class: 'entries', id: 'entries', 'aria-label': '条目列表' }),
      el('div', { class: 'copy-announcement', id: 'copy-announcement', role: 'status' }),
    ),

    el('div', { class: 'col', id: 'view-backup', role: 'region', 'aria-labelledby': 'backup-title', hidden: true }),
  )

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
            if (btn.disabled || changingProtection || restoringLocal) return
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

                model.vaultExists = true
                pw.value = ''
                model.unlockError = null
                model.lastActivity = Date.now()
                showView('app')
                renderAll()
                resumeAccountDraft()
                requestAutomaticCalibration()

                pushShellSettingsLoud()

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

        el(
          'details',
          { class: 'diag' },
          el('summary', {}, '库文件位置（诊断）'),
          el('span', { class: 'mono foot-path', id: 'lock-path' }, ''),
        ),
      ),
    ),
  )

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
  model.recoveryProtection = status.recoveryProtection ?? null
  model.localRecoveryRequired = status.state === 'recovery'
}

function showView(v: View): void {
  model.view = v
  const inApp = v === 'app'
  const top = $('top')
  const stage = $('stage')
  if (top) top.hidden = !inApp
  if (stage) stage.hidden = !inApp
  const toggle = (id: string, show: boolean): void => {
    const n = $(id)
    if (n) n.hidden = !show
  }
  toggle('view-locked', v === 'locked')
  toggle('view-boot', v === 'boot')
  if (v === 'locked') renderLocked()
  if (v === 'locked') setTimeout(() => {
    const target = model.localRecoveryRequired ? $('lock-recovery-password') ?? $('btn-recover-local')
      : $(model.protection === 'device' ? 'lk-btn' : 'lk-pw')
    target?.focus()
  }, 30)
}

function showPage(tab: Tab): void {
  if (model.view !== 'app' || model.sheet) return
  closeEntryMenus()
  model.tab = tab
  const main = $('view-main')
  const backup = $('view-backup')
  if (main) main.hidden = tab !== 'entries'
  if (backup) backup.hidden = tab !== 'backup'
  renderVaultState()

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

function renderVaultState(): void {
  const onEntries = model.tab === 'entries'
  const search = $('top-search')
  const add = $('btn-add')
  if (search) search.hidden = !onEntries || (model.payload?.entries.length ?? 0) === 0
  if (add) add.hidden = !onEntries
}

function renderClockState(): void {
  renderTimebase()
}

function updateClockAlert(): void {
  const alert = $('clock-alert')
  const text = $('clock-alert-text')
  if (!alert || !text) return
  const st = describeClock(model.clock, Date.now())
  const needsAttention = model.clock.source === 'none'
    ? model.payload?.settings.sntpEnabled && model.calib !== 'running'
    : st.stale || st.level !== 'ok'
  alert.hidden = !platform.clock.available || model.tab !== 'entries' || !model.payload?.entries.length || !needsAttention
  text.textContent = model.clock.source === 'none' ? '时间未校准，正在使用电脑时间' : st.message
}

function openSettingsClock(): void {
  openSheet({ kind: 'settings' })
  const section = $('settings-clock') as HTMLDetailsElement | null
  if (section) section.open = true
  window.requestAnimationFrame(() => {
    const control = $('btn-calibrate') as HTMLButtonElement | null
    if (!control) return
    control.scrollIntoView({ block: 'center' })
    const focus = control.disabled ? section?.querySelector('summary') : control
    focus?.focus({ preventScroll: true })
  })
}

function renderTimebase(): void {
  updateClockAlert()
  const host = $('settings-clock-controls')
  if (!host) return
  const clock = model.clock
  const wall = Date.now()
  const st = describeClock(clock, wall)
  const running = model.calib === 'running'
  const failed = model.calib === 'failed'
  const previous = clock.source === 'sntp' || clock.source === 'cache'
  const showNudge = !running && clock.source !== 'none'
    && (clock.source === 'manual' || st.level !== 'ok' || st.stale)
  const source = clock.source === 'none' ? '使用电脑时间'
    : clock.source === 'manual' ? '手动偏移'
      : failed || st.stale ? '沿用上次校准'
        : st.level !== 'ok' ? '误差较大' : '已校准'
  const notice = failed ? '对表失败，仍可使用验证码。'
    : model.calibError ? '校时状态未能保存到电脑。' : ''
  const history = previous ? `上次对表 ${formatCalibratedAgo(clock, wall)}` : ''
  const offset = clock.source === 'none' ? '' : `时间修正 ${formatSkew(clock.offsetMs)}`
  const detail = [history, offset].filter(Boolean).join(' · ')
  const fingerprint = JSON.stringify([source, notice, detail, model.calibError, running, showNudge])
  if (host.dataset.text === fingerprint) return
  host.dataset.text = fingerprint
  const status = $('settings-clock-status')
  const summary = $('settings-clock-notice')
  const diagnostics = $('settings-clock-diagnostics')
  const error = $('settings-clock-error')
  const nudgeActions = $('settings-clock-nudge')
  const button = $('btn-calibrate') as HTMLButtonElement | null
  if (status && status.textContent !== source) status.textContent = source
  if (summary && summary.textContent !== notice) summary.textContent = notice
  if (diagnostics) diagnostics.textContent = detail
  if (error) error.textContent = model.calibError ?? ''
  if (nudgeActions) nudgeActions.hidden = !showNudge
  if (button && button.disabled !== running) {
    button.disabled = running
    const label = button.querySelector('span')
    if (label) label.textContent = running ? '正在对表…' : '立即对表'
  }
}

async function nudge(deltaMs: number): Promise<void> {
  calibrationRevision++
  model.clock = adjustManual(model.clock, deltaMs)
  model.codes.clear()
  renderTimebase()
  renderEntries()
  try {
    await saveClockState(model.clock)
  } catch {
    toast('本次时间微调无法保存到电脑。', 'warn')
  }
}

const RECALIBRATE_MS = STALE_AFTER_HOURS * 3_600_000
const CALIBRATE_RETRY_MS = 5 * 60_000
let nextCalibrationAt = performance.now() + RECALIBRATE_MS
let calibrationRetryAt = 0
let calibrationRevision = 0
let calibrationNeedsRetry = false
let lastClockWrite = Promise.resolve()

function saveClockState(state: ClockState): Promise<void> {
  const write = lastClockWrite.then(() => platform.clock.save(state))
  lastClockWrite = write.catch(() => {})
  return write
}

function onSystemClockStep(): void {
  calibrationRevision++
  calibrationRetryAt = 0
  if (model.clock.source === 'sntp' || model.clock.source === 'cache') {
    model.clock = EMPTY_CLOCK
    model.codes.clear()
    void refreshCodes()
    void saveClockState(EMPTY_CLOCK).catch(() => {
      if (model.clock !== EMPTY_CLOCK) return
      model.calibError = '时间变化无法保存到电脑'
      renderTimebase()
    })
  }
  if (model.calib === 'running') calibrationNeedsRetry = true
  else requestAutomaticCalibration()
}

function requestAutomaticCalibration(networkRestored = false): void {
  if (model.view !== 'app' || !model.payload?.entries.length || !model.payload.settings.sntpEnabled) return
  if (!networkRestored && performance.now() < calibrationRetryAt) return
  void calibrate('auto')
}

async function calibrate(reason: 'auto' | 'manual'): Promise<void> {
  if (model.calib === 'running' || !platform.clock.available) return
  model.calib = 'running'
  model.calibError = null
  renderTimebase()
  const revision = calibrationRevision
  let settingsMatch = () => true
  try {
    if (reason === 'auto') {
      await refreshCodes()
      if (model.view !== 'app' || !model.payload?.entries.length || !model.payload.settings.sntpEnabled) {
        model.calib = 'idle'
        return
      }
    }
    const s = model.payload?.settings ?? DEFAULT_SETTINGS
    const servers = JSON.stringify(s.sntpServers)
    settingsMatch = () => {
      const current = model.payload?.settings
      return !!current && JSON.stringify(current.sntpServers) === servers && (reason === 'manual' || current.sntpEnabled)
    }
    const p: ProbeResult = await platform.clock.probe(s.sntpServers, 3000)
    if (revision !== calibrationRevision || !settingsMatch()) return
    model.clock = applyProbe(model.clock, p)
    model.codes.clear()
    void refreshCodes()
    try {
      await saveClockState(model.clock)
    } catch {
      if (revision === calibrationRevision) model.calibError = '本次校准无法保存到电脑'
    }
    if (revision !== calibrationRevision) return
    model.calib = 'done'
    calibrationRetryAt = 0
    nextCalibrationAt = performance.now() + RECALIBRATE_MS
  } catch (err) {
    if (revision !== calibrationRevision || !settingsMatch()) return
    model.calib = 'failed'
    model.calibError = err instanceof Error ? err.message : String(err)
    calibrationRetryAt = performance.now() + CALIBRATE_RETRY_MS
    nextCalibrationAt = calibrationRetryAt
  } finally {
    const retry = calibrationNeedsRetry || !settingsMatch()
    calibrationNeedsRetry = false
    if (model.calib === 'running') model.calib = 'idle'
    renderTimebase()
    if (retry) requestAutomaticCalibration()
  }
}

function visibleEntries(
  entries: readonly TotpEntry[] = model.payload?.entries ?? [],
  showNumber = Boolean(model.query.trim()) && hasMultipleUnnamed(entries),
): TotpEntry[] {
  const q = model.query.trim()
  const ordinal = showNumber ? /^未命名账号\s+([1-9]\d*)$/.exec(q) : null
  const filtered = q ? entries.filter((entry) => {
    const label = entryAccountLabel(entry, showNumber)
    if (ordinal) return label === `未命名账号 ${ordinal[1]}` || matchEntry(entry, q)
    return matchEntry(entry, q, label)
  }) : entries
  return sortEntries(filtered, (entry) => normalizeIssuer(entry.issuer) || entry.accountName.trim())
}

function renderEntries(): void {
  const host = $('entries')
  if (!host) return
  clearCodeCopyFeedback()
  clear(host)
  const entries = model.payload?.entries ?? []
  const showNumber = hasMultipleUnnamed(entries)
  const list = visibleEntries(entries, showNumber)
  if (list.length === 0) {
    const empty = model.payload !== null && model.payload.entries.length === 0
    if (empty) {
      host.appendChild(
        el(
          'div', { class: 'empty', id: 'empty-state' },
          el('h2', {}, '添加第一个账号'),
          el('p', { class: 'empty-lede' }, '粘贴网站提供的设置密钥，即可在这里复制登录验证码。'),
          !model.vaultExists && model.orphanDeviceKey
            ? el('div', { class: 'warn-note', id: 'orphan-device-note', role: 'status' }, icon('i-alert'),
                el('span', {}, '未找到本机保管库，但发现当前 Windows 账户无法打开的旧设备密钥。继续新建或从备份恢复时，旧密钥会另存为 vault.device.orphan-*.lotp。恢复账号请选用加密保管库快照。'))
            : null,
          el('div', { class: 'empty-actions' },
            el('button', { class: 'btn primary', id: 'btn-add-empty', onclick: () => openSheet({ kind: 'add' }) }, icon('i-plus'), '添加账号'),
            platform.kind === 'tauri' ? restoreButton('btn-restore-empty', '从备份恢复') : null,
          ),
        ),
      )
    } else {
      host.appendChild(
        el(
          'div',
          { class: 'empty' },
          el('h2', {}, '没有匹配的账号'),
          el('button', { class: 'linklike', type: 'button', onclick: () => {
            model.query = ''
            const search = $('search') as HTMLInputElement | null
            if (search) search.value = ''
            renderEntries()
            search?.focus()
          } }, '清除搜索'),
        ),
      )
    }
    renderVaultState()
    return
  }
  renderVaultState()
  for (const e of list) host.appendChild(entryCard(e, showNumber))
  void refreshCodes(true)
}

function entryAccountLabel(e: TotpEntry, showNumber: boolean): string {
  const name = [normalizeIssuer(e.issuer), e.accountName.trim()].filter(Boolean).join(' · ')
  return name || (showNumber && e.unnamedNumber !== undefined ? `未命名账号 ${e.unnamedNumber}` : '未命名账号')
}

function entryCard(e: TotpEntry, showNumber: boolean): HTMLElement {
  const cached = cachedEntryCode(e)
  const codeText = model.mask ? MASKED_CODE_TEXT : cached ? groupCode(cached.code) : '······'
  const remain = cached ? cached.remain : e.period
  const issuerShown = normalizeIssuer(e.issuer)
  const accountLabel = entryAccountLabel(e, showNumber)
  const primaryName = issuerShown || accountLabel
  const menuId = `entry-menu-${e.id}`
  const trigger = el('button', {
    class: 'more-btn iconbtn', title: '更多操作', 'aria-label': `${accountLabel} 更多操作`,
    'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-controls': menuId,
    onclick: (ev: MouseEvent) => { ev.stopPropagation(); toggleEntryMenu(trigger, menuId) },
  }, icon('i-more'))
  const menu = el('div', { class: 'entry-menu', id: menuId, role: 'menu', hidden: true },
    menuItem('编辑', () => openSheet({ kind: 'edit', id: e.id }), false, 'entry-edit'),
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
    el('div', { class: 'entry-id' },
      el('div', { class: 'issuer' },
        el('span', { title: primaryName }, primaryName),
        e.pinned ? icon('i-pin') : null,
      ),
      issuerShown && e.accountName ? el('div', { class: 'account', title: e.accountName }, e.accountName) : null,
    ),
    el('button', {
      class: 'cell-code mono', 'data-entry': e.id,
      title: `复制 ${accountLabel} 验证码`,
      'aria-label': `复制 ${accountLabel} 验证码`,
      onclick: () => void copyEntry(e, accountLabel),
    },
      el('span', { class: `entry-code${model.mask ? ' masked' : ''}`, 'data-code': e.id }, codeText),
      el('span', { class: 'timer' },
        el('span', { class: `rail${remain <= 5 ? ' urgent' : ''}`, 'data-rail': e.id }, el('i', {})),
        el('span', { class: `remain${remain <= 5 ? ' urgent' : ''}`, 'data-left': e.id, 'data-entry': e.id }, String(remain)),
      ),
      el('span', { class: 'copy-status', 'aria-hidden': 'true' }),
    ),
    el('div', { class: 'more' }, trigger, menu),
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

function cachedEntryCode(entry: TotpEntry): CodeCache | undefined {
  const cached = model.codes.get(entry.id)
  return cached?.entry === entry ? cached : undefined
}

async function refreshCodes(force = false): Promise<void> {
  if (model.view !== 'app' || model.tab !== 'entries' || !model.payload) return
  const epoch = sessionEpoch
  const clock = model.clock
  const entries = model.payload.entries
  const stillCurrent = () => sessionIsCurrent(epoch) && model.clock === clock && model.payload?.entries === entries
  const now = trustedNowMs(clock)
  const list = visibleEntries()

  for (const e of list) {
    const step = String(timeStep(now, e.period, e.epoch))

    const remain = secondsRemaining(now, e.period, e.epoch)
    const cached = cachedEntryCode(e)
    if (!force && cached && cached.step === step) {
      cached.remain = remain
      continue
    }
    const decoded = decodeTotpSecret(e.secretBase32)
    if (!decoded.ok) {
      model.codes.set(e.id, { entry: e, code: '无效密钥', next: '——', step, remain })
      continue
    }
    try {
      const stepBig = BigInt(step)
      const code = await totpAtStep(decoded.bytes, stepBig, e.digits, e.algo)
      if (!stillCurrent()) return
      const next = await totpAtStep(decoded.bytes, stepBig + 1n, e.digits, e.algo)
      if (!stillCurrent()) return
      model.codes.set(e.id, { entry: e, code, next, step, remain })
    } catch (err) {
      if (!stillCurrent()) return
      model.codes.set(e.id, {
        entry: e,
        code: '—',
        next: '—',
        step: `${step}:${err instanceof Error ? err.message : ''}`,
        remain,
      })
    }
  }

  if (!stillCurrent()) return

  for (const e of list) {
    const cached = cachedEntryCode(e)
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
  }
}

function clipboardClearMs(): number {
  return model.payload?.settings.clipboardClearMs ?? DEFAULT_SETTINGS.clipboardClearMs
}

const SENSITIVE_CLIPBOARD_CLEAR_MS = 15_000

function copiedToast(subject: string, res: CopyResult, clearAfterMs: number): void {
  if (!res.ok) {
    toast(`复制失败：${res.error ?? '未知原因'}`, 'err')
    return
  }
  const clipboard = res.cleared
    ? `${(clearAfterMs / 1000).toFixed(0)} 秒后自动清除剪贴板。`
    : ''
  toast(`已复制 ${subject}。${clipboard}`, 'ok')
}

let copyFeedbackTimer: number | undefined
let visibleCopyStatus: HTMLElement | null = null
let codeCopyRequest = 0
let codeClipboardWrite: Promise<CopyResult> | null = null

function clearCodeCopyFeedback(): void {
  window.clearTimeout(copyFeedbackTimer)
  copyFeedbackTimer = undefined
  if (visibleCopyStatus) visibleCopyStatus.textContent = ''
  visibleCopyStatus = null
  const announcement = $('copy-announcement')
  if (announcement) announcement.textContent = ''
}

async function copyEntry(e: TotpEntry, accountLabel: string): Promise<void> {
  clearCodeCopyFeedback()
  const request = ++codeCopyRequest
  const epoch = sessionEpoch
  const stillCurrent = () => request === codeCopyRequest && sessionIsCurrent(epoch) && model.payload?.entries.includes(e)
  if (codeClipboardWrite) {
    await codeClipboardWrite
    if (!stillCurrent()) return
  }
  const currentStep = () => timeStep(trustedNowMs(model.clock), e.period, e.epoch)
  const decoded = decodeTotpSecret(e.secretBase32)
  if (!decoded.ok) {
    toast('这条现在算不出码，先看密钥与时钟状态', 'warn')
    return
  }
  let step = currentStep()
  let code = ''
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const cached = cachedEntryCode(e)
      code = cached?.step === String(step) && cached.code.length === e.digits
        ? cached.code
        : await totpAtStep(decoded.bytes, step, e.digits, e.algo)
      if (!stillCurrent()) return
      const beforeCopy = currentStep()
      if (beforeCopy === step) break
      step = beforeCopy
      code = ''
    }
  } catch {
    if (!stillCurrent()) return
    toast('这条现在算不出码，先看密钥与时钟状态', 'warn')
    return
  }
  if (!code) {
    toast('验证码正在刷新，请重新复制。', 'warn')
    return
  }
  const clearAfterMs = clipboardClearMs()
  const write = copyOneTimeCode(code, { clearAfterMs })
  codeClipboardWrite = write
  const res = await write
  if (codeClipboardWrite === write) codeClipboardWrite = null
  if (!stillCurrent()) return
  if (!res.ok) {
    toast(`复制失败：${res.error ?? '剪贴板不可用'}`, 'err')
    return
  }
  const afterCopy = trustedNowMs(model.clock)
  if (timeStep(afterCopy, e.period, e.epoch) !== step) {
    toast(`刚复制的 ${accountLabel} 验证码已过期，请重新复制。`, 'warn')
    return
  }
  const remain = secondsRemaining(afterCopy, e.period, e.epoch)
  clearCodeCopyFeedback()
  visibleCopyStatus = document.querySelector<HTMLElement>(`.cell-code[data-entry="${CSS.escape(e.id)}"] .copy-status`)
  if (visibleCopyStatus) visibleCopyStatus.textContent = '已复制'
  if (remain <= 5) {
    toast(`已复制 ${accountLabel}，验证码约 ${remain} 秒后刷新。`, 'warn')
  } else {
    const announcement = $('copy-announcement')
    if (announcement) announcement.textContent = `已复制 ${accountLabel} 的验证码。`
  }
  copyFeedbackTimer = window.setTimeout(clearCodeCopyFeedback, 1600)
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
  const res = await copyOneTimeCode(uri, { clearAfterMs: SENSITIVE_CLIPBOARD_CLEAR_MS })
  copiedToast('otpauth:// 链接', res, SENSITIVE_CLIPBOARD_CLEAR_MS)
}

async function commitCandidate(next: VaultPayload, resumePreview?: () => void): Promise<boolean> {
  if (!model.vaultExists && platform.kind === 'tauri' && model.protection === 'password') {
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
  return persist(next, { createDevice: true })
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

type PersistOpts = { silent?: boolean; rerender?: boolean; createDevice?: boolean }

async function persistDetailed(next: VaultPayload, opts: PersistOpts = {}): Promise<DraftWriteResult> {
  const restoring = model.sheet?.kind === 'restoreSnapshot' && model.sheet.busy
  const blocked = persistBlockReason({
    hasPayload: !!model.payload,

    viewApp: model.view === 'app',
    changingProtection: !!changingProtection,
    restoring,
    writesInFlight: writesInFlight > 0,
  })
  if (blocked) {

    if (blocked === 'in-flight' && !opts.silent) toast('正在保存，请稍后重试。', 'warn')
    return persistBlockResult(blocked)
  }
  const epoch = sessionEpoch
  const before = model.payload
  const withStamp: VaultPayload = { ...next, entries: numberUnnamedEntries(next.entries), updatedAt: Date.now() }
  const createDevice = !model.vaultExists && model.protection === 'device' && platform.kind === 'tauri' && opts.createDevice
  writesInFlight++
  try {
    if (model.vaultExists) {
      await platform.vault.write(withStamp)
    } else if (createDevice) {
      await platform.vault.initDevice(withStamp)
      model.vaultExists = true
      model.escapeAvailable = false
      model.orphanDeviceKey = false
    } else {

      const checked = validatePayload(withStamp)
      if (!checked.ok) throw new Error(checked.errors.join('；'))
    }

    if (!sessionIsCurrent(epoch) || model.payload !== before) return 'failed'
    model.payload = withStamp
    if (opts.rerender !== false) renderAll()
    if (createDevice) pushShellSettingsLoud()
    if (!before?.entries.length && withStamp.entries.length) requestAutomaticCalibration()
    return 'saved'
  } catch (err) {
    if (!opts.silent) toast(`没能写入：${err instanceof Error ? err.message : String(err)}`, 'err')
    return 'failed'
  } finally {
    writesInFlight--
  }
}

async function persist(next: VaultPayload, opts: PersistOpts = {}): Promise<boolean> {
  return (await persistDetailed(next, opts)) === 'saved'
}

let shellPrefsApplied: ShellPrefsView | null = null
let shellApplyQueue: Promise<void> = Promise.resolve()
let savingSettings = false

let autostartPending: boolean | null = null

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

async function pushShellSettings(prefsOverride?: ShellPrefsView): Promise<ShellPushResult> {
  const prefs = prefsOverride ?? currentShellPrefs()
  if (!prefs) return { status: 'no-payload' }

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

    shellPrefsApplied = null
    return { status: 'failed', error: err instanceof Error ? err.message : String(err) }
  }
}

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

function pushShellSettingsLoud(): void {
  void pushShellSettings().then((r) => {
    if (r.status === 'failed') toast(`壳层设置未能生效：${r.error}`, 'err')
  })
}

function toggleMask(): void {
  model.mask = !model.mask
  applyMaskButton()
  renderEntries()
}

function applyMaskButton(): void {
  const btn = $('btn-mask')
  if (!btn) return
  btn.hidden = (model.payload?.entries.length ?? 0) === 0
  btn.setAttribute('aria-pressed', String(model.mask))
  btn.classList.toggle('on', model.mask)
  clear(btn)
  btn.appendChild(icon(model.mask ? 'i-eye-off' : 'i-eye'))
  btn.appendChild(el('span', { id: 'btn-mask-label' }, model.mask ? '显示验证码' : '遮住验证码'))
}

let toastTimer: number | null = null

function toast(text: string, kind: 'ok' | 'err' | 'warn' = 'ok'): void {
  const host = $('toast-host')
  if (!host) return
  clear(host)
  host.appendChild(el('div', { class: `toast${kind === 'ok' ? '' : ' warn'}` }, icon(kind === 'ok' ? 'i-check' : 'i-alert'), text))
  if (toastTimer !== null) clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => clear(host), 4000)
}

function loadNoticesText(): string | null {
  const n = takeLoadNotices()
  return n.length > 0 ? n.join('；') : null
}

function reportLoadNotices(): void {
  const text = loadNoticesText()
  if (text) toast(text, 'warn')
}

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
  if (accountDraftWriter.dirty()) {
    if ($('draft-lock-pending')) return
    const status = el('p', { role: 'status' }, '正在保存草稿并上锁…')
    const retry = el('button', { class: 'btn primary', type: 'button', hidden: true }, '重试保存并上锁')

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

  sessionEpoch += 1
  pendingDraft = null
  firstMasterBusy = false
  model.payload = null
  model.codes.clear()
  model.query = ''
  const search = $('search') as HTMLInputElement | null
  if (search) search.value = ''
  teardownDialogImmediately()

  scrubCodeCells(document.querySelectorAll<HTMLElement>('#entries [data-code]'))
  clearCodeCopyFeedback()
  model.unlockError = null
  changedMasterWhileLocked = false
  const password = $('lk-pw') as HTMLInputElement | null
  if (password) {
    password.value = ''
    if (password.type === 'text') password.closest('.pw-wrap')?.querySelector<HTMLButtonElement>('.pw-eye')?.click()
  }
  showView('locked')

  if (changingProtection === 'rekey') return
  void platform.vault.lock().catch(() => {

  })
}

let previewTimer: number | null = null

function stopPreviewTimer(): void {
  if (previewTimer !== null) {
    window.clearInterval(previewTimer)
    previewTimer = null
  }
}

function teardownDialogImmediately(): void {
  stopPreviewTimer()
  const host = $('dialog-host')
  if (host) clear(host)
  model.sheet = null
  dialogFocusStack.length = 0
  setModalInert(false)
  closeEntryMenus()
}

type DialogFocusRecord = { trigger: HTMLElement | null }
const dialogFocusStack: DialogFocusRecord[] = []

function focusablesWithin(root: ParentNode): HTMLElement[] {
  const nodes = Array.from(
    root.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])'),
  )
  return nodes.filter((n) => !n.matches(':disabled') && !n.closest('details:not([open]) > :not(summary)') && n.getClientRects().length > 0)
}

function setModalInert(on: boolean): void {
  for (const id of ['top', 'stage', 'view-locked', 'view-boot']) {
    const n = $(id)
    if (n) n.inert = on
  }
}

function focusDialog(scrim: HTMLElement): void {
  const dialog = scrim.querySelector<HTMLElement>('.dialog')
  if (!dialog) return
  const all = focusablesWithin(dialog)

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
    const inside = active instanceof HTMLElement && active !== dialog && dialog.contains(active)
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
        ? sheetEdit(sheet.id)
        : sheet.kind === 'settings'
          ? sheetSettings()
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
  const scrim = el(
    'div',
    { class: 'scrim', onclick: (ev: MouseEvent) => { if (ev.target === ev.currentTarget) requestCloseDialog() } },
    body,
  )
  installFocusTrap(scrim)
  host.appendChild(scrim)
  setModalInert(true)
  if (sheet.kind === 'settings') {
    body.focus()
    applyMaskButton()
    renderTimebase()
  } else focusDialog(scrim)
}

function requestCloseDialog(): void {
  if (savingAccount || (savingImport !== null && model.sheet === savingImport)) return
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

    if ($('dialog-host')?.firstElementChild === closing) {
      clear(host)
      model.sheet = null
      setModalInert(false)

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

      if (!restored) $(model.tab === 'backup' ? 'backup-title' : 'main-title')?.focus()
    }
  }, 150)
}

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

let fieldSeq = 0
function fieldId(prefix: string): string {
  fieldSeq += 1
  return `${prefix}-${fieldSeq}`
}

function setMsg(msg: HTMLElement, kind: 'err' | 'warn' | 'ok' | '', text: string): void {
  msg.className = kind ? 'msg ' + kind : 'msg'
  msg.textContent = text
}

function msgSlot(): HTMLElement {
  return el('p', { class: 'msg', role: 'alert' })
}

function field(label: string, value: string, attrs: Record<string, unknown> = {}): Field {
  const input = el('input', { type: 'text', id: fieldId('f'), value, ...attrs }) as HTMLInputElement
  return { node: el('div', { class: 'field-block' }, el('label', { for: input.id }, label), input), input }
}

function area(label: string, value: string, attrs: Record<string, unknown> = {}): Field {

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

function storedField(
  replacement: Field, kind: 'secret' | 'recovery', label: string, saved: string, status: string,
  clearOnSave?: HTMLInputElement,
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
  render('hidden', false)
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
  return persistDetailed(next, { silent: true, rerender: false })
}, (state) => {
  const status = $('account-draft-status')
  if (status) {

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
  while (writesInFlight || savingAccount || changingProtection || savingSettings || firstMasterBusy || restoringLocal ||
    (model.sheet?.kind === 'restoreSnapshot' && model.sheet.busy)) {
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  const saved = await flushAccountDraft()
  if (!saved) toast('草稿未能写入，窗口已保留。请重试或放弃草稿。', 'err')
  return saved
}

function sheetAdd(entry: TotpEntry | null): HTMLElement {

  const canSaveDraft = !entry && platform.kind === 'tauri' && model.vaultExists
  const draft = canSaveDraft ? model.payload?.accountDraft : undefined
  const showAccount = Boolean(entry?.accountName.trim())
  const f = {
    issuer: field('名称（可选）', entry?.issuer ?? draft?.issuer ?? '', { placeholder: '如 GitHub' }),
    account: field('账号（可空）', entry?.accountName ?? draft?.accountName ?? '',
      { id: 'account-identifier', placeholder: 'you@example.com' }),
    secret: area(entry ? '新密钥（留空保留原值）' : '设置密钥', draft?.secret ?? '', {
      placeholder: '粘贴设置密钥或验证器链接',
      rows: '2',
    }),
    algo: selectField('算法', HOTP_ALGOS.map((a) => [a, a] as [string, string]), entry?.algo ?? 'SHA1'),
    digits: numberField('位数', entry?.digits ?? 6, MIN_DIGITS, MAX_DIGITS),
    period: numberField('周期（秒）', entry?.period ?? 30, 1, Math.max(3600, entry?.period ?? 0)),
    epoch: numberField('起点 T0（Unix 秒）', entry?.epoch ?? 0,
      Math.min(-2_147_483_648, entry?.epoch ?? 0), Math.max(2_147_483_647, entry?.epoch ?? 0)),
    note: field('备注', entry?.note ?? ''),
    recovery: area(entry ? '新恢复码（一行一个，留空保留原值）' : '恢复码（可空，一行一个）', draft?.recoveryCodes ?? '', {
      rows: '2',
      placeholder: '一行一个，按原样保存',
      autocomplete: 'off',
      spellcheck: 'false',
    }),
  }
  if (entry && !Number.isInteger(entry.epoch)) f.epoch.input.setAttribute('step', 'any')
  const pinned = checkboxRow('置顶', '', entry?.pinned ?? false)
  const manualParameters = el('div', { id: 'account-code-parameters' },
    f.algo.node, el('div', { class: 'adv-row' }, f.digits.node, f.period.node), f.epoch.node)
  const linkParameters = el('p', { class: 'field-hint', hidden: true })
  let suggestedName = ''
  const syncSetupLink = (): void => {
    const value = f.secret.input.value.trim()
    const parsed = /^otpauth:\/\//i.test(value) ? parseCredentialInput(value) : null
    const uri = parsed?.ok ? parsed.uri : null
    if (!entry) {
      if (f.issuer.input.value.trim() === '' || f.issuer.input.value === suggestedName) {
        f.issuer.input.value = uri?.issuer ?? ''
      }
      suggestedName = uri?.issuer ?? ''
      f.issuer.input.setAttribute('placeholder', uri?.accountName || '如 GitHub')
      f.account.input.setAttribute('placeholder', uri?.accountName || 'you@example.com')
    }
    linkParameters.hidden = uri === null
    manualParameters.hidden = uri !== null
    for (const field of [f.algo, f.digits, f.period, f.epoch]) field.input.disabled = uri !== null
    linkParameters.textContent = uri === null ? '' : `来自链接 · ${uri.algo} · ${uri.digits} 位 · 每 ${uri.period} 秒`
  }
  const configAction = entry ? el('details', { class: 'diag', id: 'account-config-link' },
    el('summary', {}, '复制配置链接')) : null
  if (entry && configAction) {
    const copy = el('button', { class: 'btn small', type: 'button', 'data-action': 'entry-copy-link',
      onclick: () => void copyOtpauth(entry) }, '确认复制')
    addKids(configAction, [
      el('p', { class: 'field-hint' }, '链接包含已保存的密钥，可生成验证码。'),
      copy,
      configLinkNote(entry, copy),
    ])
  }
  const clearRecovery = el('input', { type: 'checkbox', id: 'clear-recovery' }) as HTMLInputElement
  const clearRecoveryRow = el('label', { class: 'check-row', for: 'clear-recovery', hidden: !entry?.recoveryCodes }, clearRecovery, el('span', {}, '清除已存恢复码'))
  const msg = msgSlot()
  const previewCode = el('div', { class: 'pv-code mono', id: 'pv-code' }, '······')
  const previewCaption = el('div', { class: 'pv-cap', id: 'pv-cap' })
  const preview = el('div', { class: 'pv', hidden: true }, previewCode, previewCaption)
  let previewRevision = 0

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
    const raw = f.secret.input.value
    const editingKeep = entry !== null && raw.trim() === ''
    const algoValue = f.algo.input.value as HotpAlgo
    const digitsValue = num(f.digits, entry?.digits ?? 6)
    const periodValue = num(f.period, entry?.period ?? 30)
    const epochValue = num(f.epoch, entry?.epoch ?? 0)
    const block = f.secret.node
    block.classList.remove('invalid')
    setMsg(msg, '', '')
    if (entry && editingKeep && algoValue === entry.algo && digitsValue === entry.digits &&
        periodValue === entry.period && epochValue === entry.epoch) {
      preview.hidden = true
      stopPreviewTimer()
      return
    }
    const parsed = parseCredentialInput(editingKeep ? (entry?.secretBase32 ?? '') : raw, {
      issuer: f.issuer.input.value,
      accountName: f.account.input.value,
    })
    if (!parsed.ok) {
      preview.hidden = true
      if (raw.trim() !== '') {
        block.classList.add('invalid')
        msg.classList.add('err')
        msg.textContent = parsed.error + (parsed.hint ? `\n${parsed.hint}` : '')
      }
      stopPreviewTimer()
      return
    }
    const useUri = /^otpauth:\/\//i.test(raw.trim())
    const algo = useUri ? parsed.uri.algo : algoValue
    const digits = useUri ? parsed.uri.digits : digitsValue
    const period = useUri ? parsed.uri.period : periodValue
    const epoch = useUri ? parsed.uri.epoch : epochValue
    void (async () => {
      const now = trustedNowMs(model.clock, Date.now())
      try {
        const code = await totpAtStep(parsed.uri.secret, timeStep(now, period, epoch), digits, algo)
        if (revision !== previewRevision || !preview.isConnected) return
        previewCode.textContent = model.mask ? MASKED_CODE_TEXT : groupCode(code)
        previewCaption.textContent = `${secondsRemaining(now, period, epoch)} 秒后刷新`
        preview.hidden = false
        if (parsed.uri.warnings.length) {
          msg.classList.add('warn')
          msg.textContent = parsed.uri.warnings.join('\n')
        }
      } catch (err) {
        if (revision !== previewRevision || !preview.isConnected) return
        preview.hidden = true
        msg.classList.add('err')
        msg.textContent = err instanceof Error ? err.message : String(err)
      }
    })()
    if (previewTimer === null) previewTimer = window.setInterval(updatePreview, 1000)
  }

  f.secret.input.addEventListener('input', () => { syncSetupLink(); updatePreview() })
  f.issuer.input.addEventListener('input', refreshHint)
  manualParameters.addEventListener('input', updatePreview)
  if (entry || draft?.secret) queueMicrotask(() => { syncSetupLink(); updatePreview() })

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
          setMsg(msg, 'err', '请粘贴设置密钥或验证器链接')
          return
        }

        const parsed = secretRaw ? parseCredentialInput(secretRaw) : null
        if (parsed && !parsed.ok) {
          setMsg(msg, 'err', parsed.error + (parsed.hint ? `\n${parsed.hint}` : ''))
          return
        }
        const uri = parsed?.ok && /^otpauth:\/\//i.test(secretRaw) ? parsed.uri : null
        const algo = uri?.algo ?? (f.algo.input.value as HotpAlgo)
        const digits = uri?.digits ?? num(f.digits, entry?.digits ?? 6)
        const period = uri?.period ?? num(f.period, entry?.period ?? 30)
        const epoch = uri?.epoch ?? num(f.epoch, entry?.epoch ?? 0)
        const base32 = parsed?.ok ? parsed.uri.secretBase32 : entry?.secretBase32
        if (base32 === undefined) return
        if (!Number.isInteger(digits) || digits < MIN_DIGITS || digits > MAX_DIGITS) {
          setMsg(msg, 'err', '位数必须是 6–8 的整数。')
          return
        }
        if (!Number.isInteger(period) || period <= 0) {
          setMsg(msg, 'err', '周期必须是正整数秒。')
          return
        }
        if (!Number.isFinite(epoch)) {
          setMsg(msg, 'err', '起点 T0 必须是有效数字。')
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
                note: f.note.input.value.trim(),
                pinned: pinned.checked(),

                recoveryHintAckedAt: hintClicked ? now : entry.recoveryHintAckedAt,
                recoveryCodes: clearRecovery.checked ? '' : f.recovery.input.value.trim() === '' ? entry.recoveryCodes : normalizeRecoveryCodes(f.recovery.input.value),
                updatedAt: now,
              }
              if (clearRecovery.checked) delete updated.recoveryCodes
              const ok = await commitCandidate({ ...model.payload, entries: model.payload.entries.map((x) => (x.id === entry.id ? updated : x)) }, updatePreview)
              if (ok) {
                closeDialog()
                toast(model.vaultExists ? '修改已保存' : '修改已暂存，刷新后清除')
              }
            } else {
              const made = makeEntry(
                {
                  issuer: f.issuer.input.value.trim() || uri?.issuer || '',
                  accountName: f.account.input.value.trim() || uri?.accountName || '',
                  secretBase32: base32,
                  algo,
                  digits,
                  period,
                  epoch,
                  note: '',

                  recoveryHintAckedAt: hintClicked ? now : null,
                  recoveryCodes: normalizeRecoveryCodes(f.recovery.input.value),
                },
                now,
              )
              const ok = await commitCandidate({ ...withoutAccountDraft(model.payload), entries: [...model.payload.entries, made] }, updatePreview)
              if (ok) {
                closeDialog()
                toast(model.vaultExists ? '账号已添加' : '账号已暂存，刷新后清除')
              }
            }
          } finally { savingAccount = false; form.inert = false }
        })()
      },
    },
    !entry ? f.secret.node : null,
    f.issuer.node,
    showAccount ? f.account.node : null,
    preview,
    msg,
    el('details', { class: 'more-options', id: 'account-optional', open: Boolean(draft?.accountName || draft?.recoveryCodes) },
      el('summary', {}, '更多选项'),
      el('div', { class: 'more-options-body' },
        showAccount ? null : f.account.node,
        entry ? storedField(f.secret, 'secret', '密钥', entry.secretBase32, '已设置') : null,
        hintRow,
        entry
          ? storedField(f.recovery, 'recovery', '恢复码', entry.recoveryCodes ?? '',
              entry.recoveryCodes ? `已保存 ${recoveryCodeCount(entry)} 行` : '未保存', clearRecovery)
          : f.recovery.node,
        clearRecoveryRow,
        linkParameters,
        manualParameters,
        entry ? [f.note.node, pinned.node, configAction] : null,
      )),
    !entry ? el('button', { class: 'link-btn', id: 'btn-account-import', type: 'button', onclick: () => {
      const hasInput = [f.issuer, f.account, f.secret, f.recovery].some((field) => field.input.value !== '')
      const changedParameters = [f.algo, f.digits, f.period, f.epoch].some((field) =>
        field.input instanceof HTMLSelectElement
          ? field.input.value !== 'SHA1'
          : field.input.value !== (field.input as HTMLInputElement).defaultValue)
      if (hasInput || changedParameters) {
        toast('请先保存或取消当前录入，再导入已有账号。', 'warn')
        return
      }
      openSheet({ kind: 'import' })
    } }, icon('i-import'), '导入已有账号') : null,
    canSaveDraft
      ? el('div', { class: 'draft-status' },
          el('span', { id: 'account-draft-status', role: 'status' }, draft ? '已恢复上次录入的草稿' : ''),
          el('button', { class: 'linklike', id: 'retry-account-draft', type: 'button', hidden: true, onclick: () => void accountDraftWriter.flush() }, '重试'),
        )
      : null,
    el(
      'div',
      { class: 'actions' },
      discard,
      el('button', { class: 'btn primary', type: 'submit' }, entry ? '保存修改' : '保存账号'),
    ),
  )
  if (canSaveDraft) form.addEventListener('input', () => {
    const value: AccountDraft = { issuer: f.issuer.input.value, accountName: f.account.input.value,
      secret: f.secret.input.value, recoveryCodes: f.recovery.input.value }
    const filled = Object.values(value).some((field) => field.length > 0)
    discard.textContent = filled ? '放弃草稿' : '取消'
    accountDraftWriter.update(filled ? value : null)
  })
  const sub = !entry && platform.kind !== 'tauri' ? '浏览器内存演示，刷新或关闭后会清空。' : ''
  return dialogShell(entry ? '编辑账号' : '添加账号', sub, form)
}

function sheetEdit(id: string): HTMLElement {
  const entry = model.payload?.entries.find((e) => e.id === id) ?? null
  if (!entry) return dialogShell('编辑账号', '', el('p', { class: 'msg' }, '这条已经不在了。'))
  return sheetAdd(entry)
}

function sheetDelete(id: string): HTMLElement {
  const entries = model.payload?.entries ?? []
  const entry = entries.find((e) => e.id === id)
  const name = entry ? entryAccountLabel(entry, hasMultipleUnnamed(entries)) : '这条'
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

function sheetSettings(): HTMLElement {
  const s = model.payload?.settings ?? DEFAULT_SETTINGS
  const panel = el('fieldset', { class: 'settings-panel', 'aria-label': '设置' }) as HTMLFieldSetElement
  const simpleFeedback = msgSlot()
  const clockFeedback = msgSlot()
  const serverFeedback = msgSlot()
  const shellFeedback = msgSlot()
  shellFeedback.id = 'shell-settings-feedback'
  const report = (feedback: HTMLElement, message: string, kind: 'ok' | 'err'): void => {
    if (!feedback.isConnected) {
      if (kind === 'err') toast(message, 'err')
      return
    }
    feedback.className = 'msg ' + kind
    feedback.textContent = message
    if (kind === 'err') {
      const disclosure = feedback.closest('details')
      if (disclosure) disclosure.open = true
      feedback.scrollIntoView({ block: 'nearest' })
    }
  }

  async function saveSettings(
    patch: Partial<VaultSettings>,
    feedback: HTMLElement,
    apply?: (before: VaultSettings, next: VaultSettings) => Promise<void>,
  ): Promise<boolean> {
    const payload = model.payload
    if (!payload || savingSettings) {
      report(feedback, '正在处理其他操作，请稍后重试。', 'err')
      return false
    }
    const before = payload.settings
    const next = { ...before, ...patch }
    savingSettings = panel.disabled = true
    feedback.textContent = ''
    try {
      const result = await persistDetailed({ ...payload, settings: next }, { createDevice: true, silent: true })
      if (result !== 'saved') {
        report(feedback, result === 'busy' ? '正在保存其他改动，请稍后重试。' : '设置未能保存，请重试。', 'err')
        return false
      }
      if (before.sntpEnabled !== next.sntpEnabled || before.sntpServers !== next.sntpServers) {
        calibrationRevision++
        if (next.sntpEnabled) {
          if (model.calib === 'running') calibrationNeedsRetry = true
          else requestAutomaticCalibration(true)
        }
      }
      if (apply) await apply(before, next)
      return true
    } finally {
      savingSettings = panel.disabled = false
    }
  }

  function saveOnChange<K extends keyof VaultSettings>(
    input: HTMLInputElement | HTMLSelectElement,
    key: K,
    read: () => VaultSettings[K],
    restore: (value: VaultSettings[K]) => void,
    feedback = simpleFeedback,
  ): void {
    input.addEventListener('change', () => {
      const before = model.payload?.settings[key] ?? s[key]
      const next = read()
      if (next === before) return
      void saveSettings({ [key]: next }, feedback).then((saved) => {
        if (!saved) restore(model.payload?.settings[key] ?? before)
      })
    })
  }

  const autoLock = selectField('空闲自动上锁', [
    ['30', '30 秒'], ['60', '60 秒'], ['120', '2 分钟'], ['300', '5 分钟'], ['0', '关闭'],
  ], String(s.autoLockSeconds), 'settings-auto-lock')
  const clip = selectField('复制验证码后清除剪贴板', [
    ['0', '不清除'], ['15000', '15 秒'], ['30000', '30 秒'], ['60000', '60 秒'],
  ], String(s.clipboardClearMs), 'settings-clipboard-clear')
  const theme = selectField('外观', [
    ['system', '跟随系统'], ['light', '晨光纸白（浅色）'], ['dark', '夜色纸黑（深色）'],
  ], s.theme, 'settings-theme')
  const blur = checkboxRow('窗口失焦立即上锁', '', s.lockOnBlur)
  blur.input.id = 'settings-lock-on-blur'
  const sntp = checkboxRow('自动对表', '联网时查询时间服务器。', s.sntpEnabled)
  sntp.input.id = 'settings-auto-calibration'
  saveOnChange(autoLock.input as HTMLSelectElement, 'autoLockSeconds',
    () => Number(autoLock.input.value), (value) => { autoLock.input.value = String(value) })
  saveOnChange(blur.input, 'lockOnBlur', blur.checked, (value) => { blur.input.checked = value })
  saveOnChange(sntp.input, 'sntpEnabled', sntp.checked, (value) => { sntp.input.checked = value }, clockFeedback)
  saveOnChange(theme.input as HTMLSelectElement, 'theme',
    () => theme.input.value as VaultSettings['theme'], (value) => { theme.input.value = value })
  saveOnChange(clip.input as HTMLSelectElement, 'clipboardClearMs',
    () => Number(clip.input.value), (value) => { clip.input.value = String(value) })

  const passwordProtected = model.vaultExists && model.protection === 'password'
  const lock = platform.kind === 'tauri'
    ? el('section', { class: 'settings-group' },
        el('div', { class: 'settings-row' },
          el('div', { class: 'settings-row-name' },
            el('span', { class: 'opt-t' }, '应用锁'),
            el('span', { class: 'settings-value' }, passwordProtected ? '已开启' : '未开启')),
          passwordProtected && !model.deviceAvailable ? null
            : el('button', { class: 'btn small', type: 'button', id: passwordProtected ? 'btn-disable-app-lock' : 'btn-enable-app-lock',
                onclick: () => openSheet({ kind: 'appLock', enable: !passwordProtected }) }, passwordProtected ? '关闭应用锁' : '开启应用锁')),
        passwordProtected ? el('details', { class: 'more-options', id: 'settings-lock-options' },
          el('summary', {}, '应用锁选项'),
          el('div', { class: 'more-options-body' }, autoLock.node, blur.node,
            el('div', { class: 'settings-actions' },
              el('button', { class: 'btn small', type: 'button', id: 'btn-lock', title: '立即上锁（Ctrl+L）', onclick: requestAppLock }, icon('i-lock'), '立即上锁'),
              el('button', { class: 'btn small', type: 'button', onclick: () => openSheet({ kind: 'master' }) }, '换主口令…')))) : null)
    : null

  const backup = el('button', { class: 'settings-group settings-row settings-link', type: 'button', id: 'btn-settings-backup',
    onclick: () => { closeDialog(); window.setTimeout(() => showPage('backup'), 160) } },
    el('span', { class: 'opt-t' }, '备份与恢复'), icon('i-arrow-left', 'settings-next'))

  const servers = field('时间服务器（逗号分隔）', s.sntpServers.join(', '), {
    id: 'settings-time-servers',
    placeholder: DEFAULT_SETTINGS.sntpServers.join(', '),
  })
  const serverSettings = platform.clock.available
    ? el('div', { class: 'settings-advanced-group' },
        servers.node,
        el('button', { class: 'btn small', type: 'button', id: 'btn-save-time-servers', onclick: () => {
          const list = servers.input.value.split(/[,，\s]+/).filter(Boolean)
          if (!list.length) {
            report(serverFeedback, '请至少填写一台时间服务器。', 'err')
            return
          }
          void saveSettings({ sntpServers: list }, serverFeedback).then((saved) => {
            if (saved) {
              servers.input.value = list.join(', ')
              report(serverFeedback, '已保存。', 'ok')
            }
          })
        } }, '保存时间服务器'),
        serverFeedback)
    : null

  const clock = platform.clock.available
    ? el('details', { class: 'settings-group settings-expand', id: 'settings-clock' },
        el('summary', { class: 'settings-row' },
          el('span', { class: 'settings-row-name' }, el('span', { class: 'opt-t' }, '时间校准'),
            el('span', { class: 'settings-value', id: 'settings-clock-status' })),
          icon('i-arrow-left', 'settings-next')),
        el('div', { class: 'settings-expanded' },
          el('div', { class: 'settings-clock-actions', id: 'settings-clock-controls' },
            el('button', { class: 'btn small', type: 'button', id: 'btn-calibrate', onclick: () => { void calibrate('manual') } },
              icon('i-refresh'), el('span', {}, '立即对表')),
            el('span', { class: 'settings-clock-notice', id: 'settings-clock-notice', role: 'status' })),
          sntp.node, clockFeedback,
          el('details', { class: 'more-options', id: 'settings-clock-advanced' },
            el('summary', {}, '高级校时'),
            el('div', { class: 'more-options-body' },
              el('p', { class: 'settings-clock-diagnostic', id: 'settings-clock-diagnostics' }),
              el('p', { class: 'settings-clock-diagnostic error', id: 'settings-clock-error' }),
              el('div', { class: 'settings-actions settings-clock-nudge', id: 'settings-clock-nudge', hidden: true },
                el('button', { class: 'btn small', type: 'button', onclick: () => { void nudge(-1000) } }, '−1s'),
                el('button', { class: 'btn small', type: 'button', onclick: () => { void nudge(1000) } }, '+1s')),
              serverSettings))))
    : null

  const tray = checkboxRow('系统托盘图标', '', s.trayEnabled)
  const closeTray = checkboxRow('关闭按钮隐藏到托盘', '可从托盘菜单退出。', s.closeToTray)
  const autostart = checkboxRow('开机自启', '', s.autostartEnabled)
  const hotkey = checkboxRow('全局热键唤起主窗口', '', s.hotkeyEnabled)
  const hotkeyAcc = field('热键组合（如 Ctrl+Alt+O）', s.hotkeyAccelerator, {
    id: 'settings-hotkey-accelerator',
    placeholder: DEFAULT_HOTKEY_ACCELERATOR,
  })
  tray.input.addEventListener('change', () => {
    if (!tray.checked()) closeTray.input.checked = false
  })
  const shellSettings = platform.kind === 'tauri'
    ? el('div', { class: 'settings-advanced-group' },
        el('div', { class: 'opt-t' }, '托盘、开机与热键'),
        tray.node, closeTray.node, autostart.node, hotkey.node, hotkeyAcc.node,
        el('button', { class: 'btn small', type: 'button', id: 'btn-save-shell-settings', onclick: () => {
          const patch = {
            trayEnabled: tray.checked(),
            closeToTray: tray.checked() && closeTray.checked(),
            autostartEnabled: autostart.checked(),
            hotkeyEnabled: hotkey.checked(),
            hotkeyAccelerator: hotkeyAcc.input.value.trim() || DEFAULT_HOTKEY_ACCELERATOR,
          }
          void saveSettings(patch, shellFeedback, async (before, next) => {
            const faults: string[] = []
            const pushed = await pushShellSettings(next)
            if (pushed.status === 'failed') faults.push('壳层未能生效：' + pushed.error)
            let autostartNote = ''
            try {
              autostartNote = await setLocalAutostart(before.autostartEnabled, next.autostartEnabled)
            } catch (err) {
              faults.push(err instanceof Error ? err.message : String(err))
            }

            if (faults.length) report(shellFeedback, '设置已写入保管库。' + faults.join('。') + '。再次保存可重试。', 'err')
            else report(shellFeedback, '已保存。' + autostartNote, 'ok')
          })
        } }, '保存托盘与热键'),
        shellFeedback)
    : null

  const advanced = el('details', { class: 'settings-group settings-expand', id: 'settings-advanced' },
    el('summary', { class: 'settings-row' }, el('span', { class: 'opt-t' }, '更多设置'), icon('i-arrow-left', 'settings-next')),
    el('div', { class: 'settings-expanded' },
      theme.node, clip.node, el('button', { class: 'btn small', type: 'button', id: 'btn-mask', hidden: true, onclick: toggleMask }),
      shellSettings,
      model.vaultExists && platform.kind === 'tauri' ? el('details', { class: 'diag' },
        el('summary', {}, '保管库加密'), el('p', { class: 'field-hint' }, kdfText)) : null))
  addKids(panel, [lock, backup, clock, advanced, simpleFeedback])
  return dialogShell('设置', platform.kind === 'tauri' ? '' : '浏览器内存演示，刷新或关闭后会清空。', panel)
}

function checkboxRow(label: string, desc: string, checked: boolean): { node: HTMLElement; input: HTMLInputElement; checked: () => boolean } {
  const input = el('input', { type: 'checkbox' }) as HTMLInputElement
  input.checked = checked
  const node = el(
    'label',
    { class: 'check-row' },
    input,
    el('span', {}, label, desc ? el('br') : null, desc ? el('span', { class: 'desc' }, desc) : null),
  )
  return { node, input, checked: () => input.checked }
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
        toast(enable ? '应用锁已开启' : '应用锁已关闭，下次打开可直接取码。已保留 vault.escape.lotp（关闭时点的口令副本，可用原主口令打开）。', 'ok')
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
    : '关闭后由当前 Windows 账户保护，打开应用即可取码。关闭时会另外保留一份可用当前主口令打开的备份。',
    form, el('div', { class: 'actions' }, cancel, submit))
}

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
        setMsg(msg, 'err', '新口令太短。')
        return
      }
      if (newF.input.value !== confirmF.input.value) {
        setMsg(msg, 'err', '两次新口令不一致。')
        return
      }
      if (writesInFlight || savingSettings || exportingSnapshot) {
        setMsg(msg, 'err', '请在当前保存结束后重试。')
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
          setMsg(msg, 'ok', '已换，旧库留在 vault.lotp.bak。')
        }
      } catch (err) {
        if (model.view === 'locked') model.unlockError = `未能更换主口令：${describeUnlockError(err)}`
        else {
          setMsg(msg, 'err', describeUnlockError(err))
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
      setMsg(msg, '', '')
      const bad = master.input.value.length < 8 ? '主口令至少 8 位。'
        : master.input.value !== confirm.input.value ? '两次主口令不一致。' : null
      if (bad) {
        setMsg(msg, 'err', bad)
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
          setMsg(msg, 'err', `${failure instanceof Error ? failure.message : String(failure)}；表单草稿已保留。`)
          return
        }

        model.payload = draft.payload
        model.vaultExists = true
        pendingDraft = null
        firstMasterBusy = false
        teardownDialogImmediately()
        renderAll()
        pushShellSettingsLoud()
        requestAutomaticCalibration()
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

const modalGate = createModalLockGate()

async function withModalGate<T>(run: () => Promise<T>): Promise<T> {
  modalGate.enter()
  try {
    return await run()
  } finally {
    modalGate.exit()

    model.lastActivity = Date.now()
  }
}

type FsWritableLike = { write: (data: Blob) => Promise<void>; close: () => Promise<void> }
type FsHandleLike = { readonly name?: string; createWritable: () => Promise<FsWritableLike> }
type FsPickerLike = (options: SavePickerOptions) => Promise<FsHandleLike>

function nativeSavePicker(): FsPickerLike | null {
  const w = window as unknown as { showSaveFilePicker?: FsPickerLike }
  if (typeof w.showSaveFilePicker !== 'function') return null

  return w.showSaveFilePicker.bind(w)
}

function downloadViaAnchor(name: string, mime: string, data: string | Uint8Array): void {

  const body: BlobPart = typeof data === 'string' ? data : (Uint8Array.from(data).buffer as ArrayBuffer)
  const url = URL.createObjectURL(new Blob([body], { type: mime }))
  const a = el('a', { href: url, download: name })
  document.body.appendChild(a)
  a.click()
  a.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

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

async function saveTextFile(name: string, mime: string, text: string): Promise<SaveResult> {
  return await withModalGate(() => saveTextFileCore(name, mime, text, savePorts()))
}

async function saveBinaryFileUI(name: string, mime: string, bytes: Uint8Array): Promise<SaveResult> {
  return await withModalGate(() => saveBinaryFileCore(name, mime, bytes, savePorts()))
}

function backupStatusText(): string {
  const never = '尚未手动导出备份。'
  const raw = platform.backupStamp()
  if (!raw) return never
  const d = new Date(raw)
  if (Number.isNaN(d.getTime())) return never
  const p = (n: number): string => String(n).padStart(2, '0')
  return `上次手动导出：${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function localBackupStatusText(status: VaultStatus): string {
  const savedAt = status.localBackupSavedAt
  const updated = savedAt === undefined ? '' : new Date(savedAt).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  })
  if (status.localBackupState === 'current') return updated ? `本机自动备份 · ${updated}` : '本机自动备份已更新。'
  if (status.localBackupState === 'retry') {
    return updated ? `本机自动备份 · ${updated}（更新待重试）` : '本机自动备份待重试。下次打开或保存时会自动重试。'
  }
  return '首次保存后会创建本机自动备份。'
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
        setMsg(msg, 'err', '本机条目或设置已改变，请取消后重新打开快照，确认当前库再恢复。')
        return
      }
      if (master.input.value.length === 0) {
        setMsg(msg, 'err', '请输入创建这份快照时所用的口令。')
        return
      }
      if (writesInFlight > 0 || savingSettings || changingProtection || exportingSnapshot || accountDraftWriter.dirty()) {
        setMsg(msg, 'err', '正在保存本机更改，请稍后再点恢复。')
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
      setMsg(msg, '', '')
      void (async () => {
        try {
          const snapshot = await platform.restoreSnapshot(sheet.bytes, passphrase)
          if (!current()) return
          const status = await platform.vault.status()
          if (!current()) return
          if ((status.protection ?? 'password') !== protection) throw new Error('本机应用锁状态已改变，请重新打开程序后再恢复。')
          const payload = prepareSnapshotRestore(snapshot, destination, status)

          if (existing) await platform.vault.write(payload)
          else if (protection === 'device') await platform.vault.initDevice(payload)
          else await platform.vault.init(passphrase, payload)
          if (!current()) return

          sessionEpoch++
          model.codes.clear()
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

            if (shellFaults.length && model.view === 'locked') {
              toast('快照已恢复。本机设置待重试，请解锁后在设置的「更多设置」中重新保存托盘与热键。', 'warn')
            }
            return
          }
          teardownDialogImmediately()
          showPage('entries')
          renderAll()
          requestAutomaticCalibration()

          const loadNotice = loadNoticesText()
          const tail = loadNotice ? `（${loadNotice}）` : ''
          if (shellFaults.length) {
            toast(`快照已恢复。本机设置待重试：${shellFaults.join('。')}。请在「更多设置」中重新保存托盘与热键。${tail}`, 'warn')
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
          setMsg(msg, 'err', `恢复失败：${err instanceof Error ? err.message : String(err)}`)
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
  const desktop = platform.kind === 'tauri'
  const persistentVault = desktop && model.vaultExists
  clear(host)
  host.appendChild(el('div', { class: 'backup-heading' },
    el('h1', { id: 'backup-title', tabindex: -1 }, '备份与恢复'),
    el('button', { class: 'btn small', id: 'btn-back-entries', onclick: () => showPage('entries') }, icon('i-arrow-left'), '返回验证码'),
  ))

  const transfer = el('div', { class: 'more-options-body' })
  const more = el('details', { class: 'more-options', id: 'backup-more-options' },
    el('summary', {}, '更多选项'), transfer,
  ) as HTMLDetailsElement
  const restore = desktop ? restoreButton('btn-restore-snapshot', '从备份恢复') : null

  if (persistentVault) {
    const localStatus = el('p', { class: 'backup-status', id: 'local-backup-status', role: 'status' }, '正在检查本机自动备份…')
    host.append(localStatus,
      el('p', { class: 'backup-guide', id: 'portable-backup-hint' }, '换电脑或重装前，请导出加密备份并另行保存。'),
      el('div', { class: 'backup-actions' },
        el('button', { class: 'btn small primary', id: 'btn-export-snapshot', 'aria-describedby': 'portable-backup-hint',
          onclick: () => void exportSnapshot() }, icon('i-export'), '导出换机备份'),
        restore,
      ))
    void platform.vault.status().then((status) => {
      localStatus.textContent = localBackupStatusText(status)
    }).catch(() => {
      localStatus.textContent = '暂时无法检查本机自动备份。'
    })
  } else if (restore) {
    host.appendChild(el('div', { class: 'backup-actions' }, restore))
  } else {
    host.appendChild(el('p', { class: 'lede' }, '浏览器仅供临时演示，刷新或关闭页面即丢失。'))
  }

  transfer.appendChild(el('div', { class: 'opt' },
    el('span', { class: 'opt-icon' }, icon('i-import')),
    el('div', { class: 'opt-body' },
      el('div', { class: 'opt-t' }, '从其他验证器导入'),
      el('div', { class: 'opt-d' }, '支持 Aegis 文件、Google 迁移链接和二维码图片。'),
    ),
    el('button', { class: 'btn small opt-go', id: 'btn-import', onclick: () => openSheet({ kind: 'import' }) }, '导入…'),
  ))
  const recoveryCount = model.payload?.entries.filter((e) => recoveryCodeCount(e) > 0).length ?? 0
  if (model.payload?.entries.length) {
    transfer.append(
      exportOpt('i-export', 'Aegis 加密 JSON', '导出带口令的文件，供 Aegis 导入。',
        () => openSheet({ kind: 'exportAegis' }), platform.aegis.available ? null : '当前环境不可用', 'btn-export-aegis'),
      exportOpt('i-qr', 'Google 迁移链接', '可导出文本或二维码，均含未加密密钥。', () => openSheet({ kind: 'exportMigration' }), null, 'btn-export-migration'),
      exportOpt('i-file', 'Aegis 明文 JSON', '文件含未加密密钥。', () => openSheet({ kind: 'exportPlain' }), null, 'btn-export-plain'),
    )
    if (recoveryCount > 0) {
      transfer.appendChild(el('div', { class: 'warn-note' }, icon('i-alert'),
        el('span', {}, `这 ${recoveryCount} 个账号的恢复码仅随完整 .lotp 快照导出。`)))
    }
  }

  if (persistentVault) {
    const pathText = el('span', { class: 'path-text mono', id: 'backup-path' }, '正在查询库文件位置…')
    const copyBtn = el('button', { class: 'btn small', id: 'btn-copy-path', title: '复制库文件完整路径', disabled: true },
      icon('i-copy'), '复制路径') as HTMLButtonElement
    copyBtn.addEventListener('click', () => {
      if (copyBtn.disabled) return
      void copyOneTimeCode(pathText.textContent ?? '', { clearAfterMs: 0 }).then((result) => {
        if (result.ok) toast('库文件路径已复制', 'ok')
        else toast(`复制失败：${result.error ?? '未知原因'}`, 'err')
      })
    })
    more.addEventListener('toggle', () => {
      if (!more.open || !copyBtn.disabled) return
      void platform.vaultPath().then((path) => {
        pathText.textContent = path ?? '暂时无法查询库文件位置。'
        copyBtn.disabled = !path
      }).catch(() => {
        pathText.textContent = '暂时无法查询库文件位置。'
      })
    })
    transfer.append(
      el('div', { class: 'backup-status', id: 'backup-status' }, backupStatusText()),
      el('div', { class: 'path-row' }, pathText, copyBtn),
    )
  }
  host.appendChild(more)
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

function sheetImport(): HTMLElement {
  const stage = el('div', {})
  const dialog = dialogShell(
    '导入账号',
    '支持 PNG、JPG、Aegis JSON 和迁移 TXT。图片可以多选。',
    stage,
  )
  showImportChooser(stage)
  return dialog
}

function showImportChooser(stage: HTMLElement, focus?: 'file' | 'paste'): void {
  clear(stage)
  const file = el('button', {
    class: 'opt opt-btn', id: 'btn-import-file', type: 'button',
    onclick: (event: Event) => void runFileImport(stage, event.currentTarget as HTMLButtonElement),
  }, el('span', { class: 'opt-icon', 'aria-hidden': 'true' }, icon('i-file')),
  el('span', { class: 'opt-t' }, '选择图片或文件'))
  const paste = el('button', {
    class: 'opt opt-btn', id: 'btn-import-paste', type: 'button', onclick: () => showMigrationInput(stage),
  }, el('span', { class: 'opt-icon', 'aria-hidden': 'true' }, icon('i-import')),
  el('span', { class: 'opt-t' }, '粘贴迁移链接'))
  stage.append(file, paste)
  if (focus === 'file') file.focus()
  if (focus === 'paste') paste.focus()
}

function showImportFileError(stage: HTMLElement, title: string, message: string): void {
  clear(stage)
  const retry = el('button', {
    class: 'btn primary', type: 'button',
    onclick: (event: Event) => void runFileImport(stage, event.currentTarget as HTMLButtonElement),
  }, '重试')
  stage.append(
    el('h3', {}, title),
    el('p', { class: 'msg err', role: 'alert' }, message),
    el('div', { class: 'actions' },
      el('button', { class: 'btn', type: 'button', onclick: () => showImportChooser(stage, 'file') }, '返回'), retry),
  )
  retry.focus()
}

const IMPORT_FILE_ACCEPT = '.png,.jpg,.jpeg,.json,.txt,image/png,image/jpeg,application/json,text/plain'
let savingImport: Sheet | null = null

function ownsImportStage(control: HTMLElement, sheet: Sheet | null, epoch: number): boolean {
  return sheet !== null && model.sheet === sheet && sessionIsCurrent(epoch) && control.isConnected
    && control.closest('.scrim:not(.closing)') !== null
}

async function runFileImport(stage: HTMLElement, trigger: HTMLButtonElement): Promise<void> {
  const epoch = sessionEpoch
  const sheet = model.sheet
  const current = () => ownsImportStage(trigger, sheet, epoch)
  if (trigger.disabled || !current()) return
  trigger.disabled = true
  try {
    const picked = await pickFilesNative(modalGate, IMPORT_FILE_ACCEPT, true)
    if (!current()) return

    model.lastActivity = Date.now()
    if (!picked.ok) {
      if (picked.error) showImportFileError(stage, '无法选择文件', picked.error)
      return
    }

    const images: { name: string; bytes: ArrayBuffer }[] = []
    const readNotes: string[] = []
    for (const file of picked.files) {
      if (!current()) return
      let bytes: ArrayBuffer
      try {
        bytes = await file.arrayBuffer()
      } catch {
        readNotes.push(`${file.name}：无法读取文件`)
        continue
      }
      if (!current()) return
      const content = detectImportFile(file.name, new Uint8Array(bytes))
      switch (content.kind) {
        case 'image':
          images.push({ name: file.name, bytes })
          break
        case 'backup':
          readNotes.push(`${file.name}：这是换机备份，请在「备份与恢复」里选择「从备份恢复」。`)
          break
        case 'unknown':
          readNotes.push(`${file.name}：请选择 PNG、JPG、Aegis JSON 或迁移 TXT。`)
          break
        case 'aegis':
        case 'migration':
          if (picked.files.length > 1) {
            showImportFileError(stage, '一次导入一份文件', 'Aegis JSON 和迁移 TXT 请单独选择。二维码图片可以多选。')
          } else if (content.kind === 'aegis') {
            runAegisImport(stage, file.name, content.text)
          } else {
            finishImportFileParse(stage, '迁移 TXT', parseMigrationText(content.text))
          }
          return
      }
    }

    if (!current()) return
    if (images.length === 0) {
      showImportFileError(stage, '无法导入文件', readNotes.join('\n'))
      return
    }
    await runQrImport(stage, images, readNotes, current)
  } catch {
    if (current()) showImportFileError(stage, '无法导入文件', '读取文件失败，请检查文件后重试。')
  } finally {
    if (current()) {
      trigger.disabled = false
      if (document.activeElement === document.body) trigger.focus()
    }
  }
}

async function runQrImport(
  stage: HTMLElement,
  images: readonly { name: string; bytes: ArrayBuffer }[],
  readNotes: string[],
  current: () => boolean,
): Promise<void> {
  let outcomes: QrImageOutcome[]
  try {
    outcomes = await decodeQrImages(images)
  } catch (err) {

    if (current()) showImportFileError(stage, '二维码图片', err instanceof Error ? err.message : String(err))
    return
  }
  if (!current()) return
  const imageNotes = outcomes.map((o) =>
    o.error !== null
      ? `${o.name}：${o.error}`
      : o.texts.length > 0
        ? `${o.name}：识别出 ${o.texts.length} 枚二维码`
        : `${o.name}：没有识别到二维码`,
  )
  const texts = outcomes.flatMap((o) => o.texts)
  if (texts.length === 0) {
    showImportFileError(stage, '二维码图片', ['没有识别到二维码', ...readNotes, ...imageNotes].join('\n'))
    return
  }
  const parsed = candidatesFromQrTexts(texts)
  parsed.notes.unshift(...readNotes, ...imageNotes)
  finishImportFileParse(stage, '二维码图片', parsed)
}

function runAegisImport(stage: HTMLElement, name: string, text: string): void {
  const cls = classifyAegis(text)
  if (!cls.ok) {
    showImportFileError(stage, 'Aegis 备份文件', `${name}：${cls.error}`)
    return
  }
  if (cls.kind === 'plain') {

    let dbText: string
    try {
      const root = JSON.parse(text) as { db: unknown }
      dbText = JSON.stringify(root.db)
    } catch {
      showImportFileError(stage, 'Aegis 备份文件', `${name}：无法读取备份中的账号列表`)
      return
    }
    finishImportFileParse(stage, 'Aegis 备份文件', parseAegisEntries(dbText, { newUuid }))
    return
  }
  showAegisPassStage(stage, text)
}

function showAegisPassStage(stage: HTMLElement, fileText: string): void {
  clear(stage)
  const epoch = sessionEpoch
  const sheet = model.sheet

  const passF = passwordField('备份口令', '这份备份文件的口令', { autocomplete: 'off' })
  const pass = passF.input
  const msg = msgSlot()
  const btn = el('button', { class: 'btn primary', type: 'submit' }, '解密并读取') as HTMLButtonElement
  const current = () => ownsImportStage(form, sheet, epoch)
  const form = el(
    'form',
    {
      onsubmit: (ev: Event) => {
        ev.preventDefault()
        if (!current() || btn.disabled) return
        btn.disabled = true
        btn.textContent = '正在派生密钥…'
        void (async () => {
          try {
            const dbText = await platform.aegis.decryptVault(fileText, pass.value)
            if (!current()) return
            pass.value = ''
            finishImportFileParse(stage, 'Aegis 备份文件', parseAegisEntries(dbText, { newUuid }))
          } catch (err) {
            if (!current()) return
            setMsg(msg, 'err', err instanceof Error ? err.message : String(err))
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
      el('button', {
        class: 'btn', type: 'button',
        onclick: () => {
          pass.value = ''
          showImportChooser(stage, 'file')
        },
      }, '返回'),
      btn,
    ),
  )
  stage.appendChild(form)
  pass.focus()
}

type ParsedImport = { candidates: ImportCandidate[]; notes: string[] }

function parseMigrationText(text: string): ParsedImport {
  const lines = text.split(/[\r\n]+/).map((line) => line.trim()).filter((line) => line !== '')
  if (lines.length === 0) return { candidates: [], notes: ['请提供迁移链接或 Base64 数据。'] }

  const raws: MigrationRawEntry[] = []
  const notes: string[] = []
  const failures: string[] = []
  lines.forEach((line, i) => {
    const dec = /^otpauth-migration:\/\//i.test(line)
      ? decodeMigrationUri(line)
      : decodeMigrationData(line.replace(/^data=/i, ''))
    if (!dec.ok) {
      failures.push(`第 ${i + 1} 行：${dec.error}`)
      return
    }
    for (const entry of dec.entries) raws.push(entry)
    notes.push(...dec.warnings)
    if (dec.batch.size > 1) {
      notes.push(`第 ${i + 1} 行是第 ${dec.batch.index + 1} 张，共 ${dec.batch.size} 张。当前只读取了这次提供的内容。`)
    }
  })
  const built = migrationCandidates(raws)
  built.notes.unshift(...failures, ...notes)
  return built
}

function showMigrationInput(stage: HTMLElement): void {
  clear(stage)
  const taId = fieldId('mig')
  const ta = el('textarea', {
    id: taId,
    rows: '6',
    spellcheck: 'false',
    placeholder: '多条链接请每行粘贴一条。',
  }) as HTMLTextAreaElement
  const msg = msgSlot()

  const runParse = (): void => {
    const parsed = parseMigrationText(ta.value)
    if (parsed.candidates.length === 0) {
      setMsg(msg, 'err', parsed.notes.join('\n') || '没有可导入的账号。')
      return
    }
    showImportPreview(stage, parsed)
  }

  const parseBtn = el('button', { class: 'btn primary', type: 'button', onclick: runParse }, '预览账号')

  stage.appendChild(
    el(
      'div',
      { class: 'field-block' },
      el('label', { for: taId }, 'Google 验证器迁移链接'),
      ta,
    ),
  )
  stage.appendChild(msg)
  stage.appendChild(
    el(
      'div',
      { class: 'actions' },
      el('button', { class: 'btn', type: 'button', onclick: () => showImportChooser(stage, 'paste') }, '返回'),
      parseBtn,
    ),
  )
  ta.focus()
}

function finishImportFileParse(stage: HTMLElement, title: string, parsed: ParsedImport): void {
  if (parsed.candidates.length === 0) {

    showImportFileError(stage, title, parsed.notes.join('\n') || '没有可导入的账号。')
    return
  }
  showImportPreview(stage, parsed)
}

function showImportPreview(stage: HTMLElement, parsed: ParsedImport): void {
  clear(stage)
  if (!model.payload) return
  const rows = planImport(parsed.candidates, model.payload.entries)
  const rejected = rows.filter((r) => r.entry === null)
  const pairs: { row: ImportRow; cb: HTMLInputElement }[] = []
  for (const row of rows) if (row.entry !== null) pairs.push({ row, cb: null as unknown as HTMLInputElement })

  const caps = el(
    'p',
    { class: 'caps', tabindex: -1, style: 'margin:0 0 8px' },
    `可导入 ${pairs.length - pairs.filter((p) => p.row.duplicateOf !== null).length} 条 · 疑似重复 ${pairs.filter((p) => p.row.duplicateOf !== null).length} 条 · 拒收 ${rejected.length} 条`,
  )
  const list = el('div', { style: 'max-height:38vh;overflow-y:auto;border:1px solid var(--line);border-radius:12px;padding:2px 12px 8px' })
  const confirmBtn = el('button', { class: 'btn primary', type: 'button' }, '并入') as HTMLButtonElement
  const backBtn = el('button', { class: 'btn', type: 'button', onclick: () => showImportChooser(stage) }, '返回') as HTMLButtonElement
  let saving = false

  const syncConfirm = (): void => {
    const n = pairs.filter((p) => p.cb.checked).length
    confirmBtn.textContent = saving ? '正在保存…' : n > 0 ? `并入 ${n} 条` : '并入'
    confirmBtn.disabled = saving || n === 0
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

            needsRecoveryHint(row.entry.issuer) ? ` · ${RECOVERY_HINT_TEXT}` : '',
          ),
        ),
      ),
    )
    firstAccepted = false
  }

  const notesBox = el('div', { class: 'd-card', style: 'margin-top:10px' }, el('span', { class: 'caps' }, '注记'))
  if (parsed.notes.length > 0) notesBox.appendChild(el('p', {}, parsed.notes.join('；')))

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
        const sheet = model.sheet
        const epoch = sessionEpoch
        const current = () => ownsImportStage(confirmBtn, sheet, epoch)
        if (!sheet || !model.payload || saving || !current()) return
        const chosen = pairs.filter((p) => p.cb.checked && p.row.entry !== null).map((p) => p.row.entry as TotpEntry)
        if (chosen.length === 0) return
        const skipped = rejected.length + pairs.filter((p) => p.row.duplicateOf !== null && !p.cb.checked).length
        const closeBtn = stage.closest('.dialog')?.querySelector<HTMLButtonElement>('.dialog-head .iconbtn')
        const setSaving = (busy: boolean) => {
          saving = busy
          backBtn.disabled = busy
          if (closeBtn) closeBtn.disabled = busy
          for (const { cb } of pairs) cb.disabled = busy
          syncConfirm()
        }
        savingImport = sheet
        setSaving(true)
        try {
          const ok = await commitCandidate({ ...model.payload, entries: [...model.payload.entries, ...chosen] })
          if (ok && current()) {
            closeDialog()
            toast(
              `已并入 ${chosen.length} 条${skipped > 0 ? `（另有 ${skipped} 条未勾选/被拒收，未并入）` : ''}${model.vaultExists ? '（写回加密库）' : '（仅内存演示，不会落盘）'}`,
              'ok',
            )
          }
        } finally {
          if (savingImport === sheet) savingImport = null

          setSaving(false)
          if (current() && document.activeElement === document.body) confirmBtn.focus()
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
      backBtn,
      confirmBtn,
    ),
  )
  syncConfirm()
  caps.focus()
}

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
          setMsg(msg, 'err', '口令至少 8 位。忘了它，这份备份谁也解不开（包括本应用）。')
          return
        }
        if (pass.value !== confirm.value) {
          setMsg(msg, 'err', '两次不一致。')
          return
        }
        const build = buildAegisDbJson(entries, { newUuid })
        if (!build.ok) {
          setMsg(msg, 'err', build.error)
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
  let busy = false
  btn.disabled = gate()
  if (know) {
    know.node.addEventListener('change', () => {
      btn.disabled = busy || gate()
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
        if (busy || gate()) return
        const sheet = model.sheet
        const epoch = sessionEpoch
        const ownsStage = () => sessionIsCurrent(epoch) && model.sheet === sheet &&
          btn.isConnected && !btn.closest('.scrim')?.classList.contains('closing')
        busy = true
        btn.disabled = true
        btn.textContent = '正在加密…'
        try {
          const container = await platform.aegis.encryptVault(JSON.stringify(dbJson), passphrase)
          if (!ownsStage()) return
          const name = `aegis-backup-${todayStamp()}.json`
          const result = await saveTextFile(name, 'application/json', container)
          if (!ownsStage()) return
          const copy = saveOutcomeText(result)

          if (copy === null) return
          if (result.outcome !== 'saved') {
            setMsg(msg, 'warn', copy)
            return
          }
          closeDialog()
          toast(`${copy} —— 建议立刻用「导入」回读这份文件验证一次`, 'ok')
        } catch (err) {
          if (ownsStage()) {
            setMsg(msg, 'err', err instanceof Error ? err.message : String(err))
          }
        } finally {
          busy = false
          if (ownsStage()) {
            btn.disabled = gate()
            btn.textContent = '加密并保存…'
          }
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
    qrImg.removeAttribute('src')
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
      if (qrShown && gate()) hideQr()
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
        const r = await copyOneTimeCode(res.uri, { clearAfterMs: SENSITIVE_CLIPBOARD_CLEAR_MS })
        copiedToast('迁移链接', r, SENSITIVE_CLIPBOARD_CLEAR_MS)
      })(),
  )
  saveBtn.addEventListener(
    'click',
    () =>
      void (async () => {
        const name = `otpauth-migration-${todayStamp()}.txt`
        const result = await saveTextFile(name, 'text/plain', `${res.uri}\n`)
        const copy = saveOutcomeText(result)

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
          setMsg(msg, 'warn', copy)
          retry()
          return
        }
        closeDialog()
        toast(`${copy} —— 这是未加密种子本体，别放同步盘；建议用完即删`, 'ok')
      })(),
  )
  return dialog
}

function localRecoveryForm(protection: 'device' | 'password'): HTMLFormElement {
  const password = protection === 'password' ? passwordField('备份所用的主口令', '主口令',
    { id: 'lock-recovery-password', autocomplete: AUTOCOMPLETE_CURRENT }) : null
  const msg = msgSlot()
  const submit = el('button', { class: 'btn primary', id: 'btn-recover-local', type: 'submit' }, '检查本机备份') as HTMLButtonElement
  const cancel = el('button', { class: 'btn', type: 'button', hidden: true }, '取消') as HTMLButtonElement
  let revision: string | null = null

  const reset = (): void => {
    revision = null
    submit.textContent = '检查本机备份'
    cancel.hidden = true
    msg.textContent = ''
  }
  cancel.onclick = () => {
    if (password) password.input.value = ''
    reset()
  }
  password?.input.addEventListener('input', reset)
  const form = el('form', { id: 'local-recovery-form', onsubmit: (event: Event) => {
    event.preventDefault()
    if (restoringLocal || changingProtection || model.view !== 'locked' || ($('lk-btn') as HTMLButtonElement | null)?.disabled) return
    const master = password?.input.value
    if (password && !master) {
      setMsg(msg, 'err', '请输入备份所用的主口令。')
      password.input.focus()
      return
    }
    restoringLocal = submit.disabled = cancel.disabled = true
    if (password) password.input.disabled = true
    msg.textContent = ''
    const current = (): boolean => form.isConnected && model.view === 'locked'
    void (async () => {
      try {
        if (revision === null) {
          const checked = await platform.vault.previewLocalRecovery(master)
          if (!current()) return
          revision = checked.revision
          setMsg(msg, '', `可恢复 ${checked.payload.entries.length} 个账号。确认后会保留现有库文件。`)
          submit.textContent = '确认恢复'
          cancel.hidden = false
          return
        }
        if (password) password.input.value = ''
        const payload = await platform.vault.restoreLocalRecovery(revision, master)
        if (!current()) return
        sessionEpoch++
        model.payload = payload
        model.protection = protection
        model.localRecoveryRequired = false
        model.recoveryProtection = null
        model.vaultExists = true
        model.orphanDeviceKey = false
        model.unlockError = null
        model.codes.clear()
        model.lastActivity = Date.now()
        showView('app')
        renderAll()
        requestAutomaticCalibration()
        pushShellSettingsLoud()
        resumeAccountDraft()
        toast('账号已从本机备份恢复', 'ok')
        reportLoadNotices()
      } catch (err) {
        if (!current()) return
        if (password) password.input.value = ''
        reset()
        setMsg(msg, 'err', describeUnlockError(err))
      } finally {
        restoringLocal = submit.disabled = cancel.disabled = false
        if (password) password.input.disabled = false
      }
    })()
  } }, password?.node, msg, el('div', { class: 'actions' }, cancel, submit)) as HTMLFormElement
  return form
}

function renderLocked(): void {
  const device = model.protection === 'device'
  const heading = $('lock-title')
  if (heading) heading.textContent = model.localRecoveryRequired ? '恢复本机备份' : device ? '打开本机保管库' : '输入主口令解锁'
  const status = $('lock-status')
  if (status) status.textContent = model.localRecoveryRequired ? '需要恢复' : device ? '本机保护' : '保管库已上锁'
  const unlock = $('unlock-form')
  if (unlock) unlock.hidden = model.localRecoveryRequired
  const pwField = $('lk-pw')?.closest<HTMLElement>('.field-block')
  if (pwField) pwField.hidden = device
  const lead = $('lock-lead')
  if (lead) lead.textContent = model.localRecoveryRequired ? '保管库无法读取。可以检查本机自动备份。'
    : device ? '请使用建立保管库时的 Windows 账户重试。'
    : changedMasterWhileLocked ? '主口令已更换，请使用新主口令解锁。' : '主口令只在本机用于解开保管库，不会上传，也不会保存到任何文件。'
  const err = $('lk-err')

  if (err) err.textContent = model.unlockError ?? ''
  const btn = $('lk-btn') as HTMLButtonElement | null
  if (btn) {
    btn.disabled = changingProtection === 'rekey'
    btn.textContent = btn.disabled ? '正在完成改密…' : device ? '重新打开' : '解锁'
  }
  const recovery = $('lock-recovery')
  if (recovery) {
    const failed = model.unlockError !== null || model.localRecoveryRequired
    const protection = failed ? model.recoveryProtection : null
    recovery.hidden = !protection && !(failed && device)
    clear(recovery)
    if (protection) recovery.append(localRecoveryForm(protection))
    if (failed && device) {
      const hasCopy = model.escapeAvailable === true
      const note = hasCopy
        ? '也可用关闭应用锁时留下的口令备份恢复当时的账号。'
        : '有另存的加密备份时，可以用它和对应口令恢复。'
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

  const theme = model.payload?.settings.theme ?? 'light'
  document.documentElement.setAttribute('data-theme', theme)
}

function lockWhenBackgrounded(): void {
  if (model.payload?.settings.lockOnBlur && modalGate.shouldLockOnBlur()) doLock()
}

function startLoops(): void {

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

  window.setInterval(() => void tick(), 200)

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

  window.addEventListener('blur', lockWhenBackgrounded)

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      lockWhenBackgrounded()
    } else {

      mark()
      requestAutomaticCalibration()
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

  window.addEventListener('online', () => requestAutomaticCalibration(true))

  let previousWall = Date.now()
  let previousTick = performance.now()
  window.setInterval(() => {
    const wall = Date.now()
    const tick = performance.now()
    const elapsed = tick - previousTick
    if (Math.abs(wall - previousWall - elapsed) > 250) {
      onSystemClockStep()
    } else if (tick >= nextCalibrationAt || elapsed > 8_000) {
      requestAutomaticCalibration()
    }
    previousWall = wall
    previousTick = tick
  }, 5000)
}

async function tick(): Promise<void> {
  if (model.view !== 'app') return
  await refreshCodes()
  renderTimebase()
}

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
    model.clock = await platform.clock.load().catch(() => EMPTY_CLOCK)
    model.unlockError = null
    const state = status.state ?? (status.exists ? 'locked' : 'absent')
    if (state === 'absent' && !status.exists) {

      model.vaultExists = false
      model.payload = createEmptyPayload()
      showView('app')
      renderAll()
      pushShellSettingsLoud()
    } else if (state === 'recovery') {
      model.vaultExists = status.exists
      showView('locked')
    } else if (state === 'unlocked' || (status.exists && model.protection === 'device')) {
      model.vaultExists = true
      model.payload = state === 'unlocked' ? await platform.vault.read() : await platform.vault.unlockDevice()
      showView('app')
      renderAll()
      resumeAccountDraft()
      requestAutomaticCalibration()
      pushShellSettingsLoud()
      reportLoadNotices()
    } else {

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
