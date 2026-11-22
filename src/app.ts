/**
 * 界面层 —— 方向A「晨光纸白」。
 *   纸白底、单列卡流、卡底时间轨、点击条目卡内联展开详情抽屉；
 *   深青是唯一强调色，只落在选中卡 / 当前格 / 主按钮 / 焦点环。
 *
 * 所有算码逻辑都在 `src/core/`，所有落盘与加密都在 `src-tauri/`。这个文件里出现 `secret`
 * 变量的地方只有「解析用户刚输入的内容」与「算码」两处，不做任何持久化。
 *
 * 自动锁的三条触发路径（少一条就是假安全）：空闲超时、窗口失焦、页面被切到后台。
 */

import { copyOneTimeCode } from './core/clipboard.js'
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
  createEmptyPayload,
  makeEntry,
  matchEntry,
  sortEntries,
  validatePayload,
  type TotpEntry,
  type VaultPayload,
  type VaultSettings,
} from './core/schema.js'
import { groupCode, periodProgress, secondsRemaining, timeStep, totpAtStep } from './core/totp.js'
import { decodeTotpSecret } from './core/base32.js'
import { detectPlatform, type Platform, type ProbeResult } from './platform.js'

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

/** issuer 哈希 → 12 档色相（CSS --bh）；同一 issuer 稳定同色，纯本地计算零网络。 */
function badgeHue(key: string): number {
  let h = 5381
  for (let i = 0; i < key.length; i++) h = ((h << 5) + h + key.charCodeAt(i)) >>> 0
  return (h % 12) * 30
}

type View = 'boot' | 'locked' | 'app'
type Tab = 'entries' | 'backup'

type Sheet =
  | { kind: 'add' }
  | { kind: 'edit'; id: string }
  | { kind: 'settings' }
  | { kind: 'master' }
  | { kind: 'setMaster' }
  | { kind: 'delete'; id: string }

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
  clock: ClockState
  payload: VaultPayload | null
  query: string
  mask: boolean
  /** 当前展开详情抽屉的条目 id；null = 全部收起。 */
  openId: string | null
  /** 已点开「显示」的密钥槽（条目 id 集合）。 */
  revealed: Set<string>
  calib: 'idle' | 'running' | 'done' | 'failed'
  calibError: string | null
  sheet: Sheet | null
  codes: Map<string, CodeCache>
  notice: { text: string; kind: 'ok' | 'err' | 'warn' } | null
  lastActivity: number
  unlockError: string | null
}

const model: Model = {
  view: 'boot',
  tab: 'entries',
  vaultExists: false,
  clock: EMPTY_CLOCK,
  payload: null,
  query: '',
  mask: false,
  openId: null,
  revealed: new Set<string>(),
  calib: 'idle',
  calibError: null,
  sheet: null,
  codes: new Map<string, CodeCache>(),
  notice: null,
  lastActivity: Date.now(),
  unlockError: null,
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

function fmtClock(ms: number): string {
  const d = new Date(ms)
  const p = (n: number): string => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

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
      icon('i-brand', 'brand-mark'),
      el('div', {}, el('div', { class: 'brand-name' }, 'LocalOTP'), el('div', { class: 'brand-sub' }, '本地保管库 · 数据不出这台电脑')),
    ),
    el(
      'nav',
      { class: 'tabs', 'aria-label': '界面切换' },
      el('button', { class: 'tab on', 'data-view': 'entries', onclick: () => switchTab('entries') }, icon('i-list'), '条目'),
      el('button', { class: 'tab', 'data-view': 'backup', onclick: () => switchTab('backup') }, icon('i-archive'), '备份中心'),
    ),
    el(
      'div',
      { class: 'top-actions' },
      el('button', { class: 'btn primary', id: 'btn-add', title: '添加验证码', onclick: () => openSheet({ kind: 'add' }) }, icon('i-plus'), el('span', { class: 'act-label' }, '添加')),
      el('button', { class: 'iconbtn', id: 'btn-mask', title: '遮住验证码', onclick: () => toggleMask() }, icon('i-eye')),
      // 滑杆图标（i-tune）不再像齿轮/太阳那样歧义；窄窗只露图标，宽窗带「设置」文字。
      el('button', { class: 'btn ghost', id: 'btn-settings', title: '设置', onclick: () => openSheet({ kind: 'settings' }) }, icon('i-tune'), el('span', { class: 'act-label' }, '设置')),
      el('button', { class: 'btn ghost', id: 'btn-lock', title: '立即上锁（Ctrl+L）', onclick: () => void doLock() }, icon('i-lock'), el('span', { class: 'act-label' }, '上锁'), el('kbd', {}, 'Ctrl+L')),
    ),
  )

  const stage = el(
    'main',
    { class: 'stage', id: 'stage' },
    // —— 主列表 ——
    el(
      'div',
      { class: 'col animate', id: 'view-main' },
      el(
        'div',
        { class: 'pagehead' },
        el('span', { class: 'caps', id: 'head-caps' }, '本机保管库 · 除 SNTP 对表外不联网'),
        el('div', { class: 'title-row' }, el('h1', {}, '验证码 ', el('span', { class: 'count', id: 'entry-count' }, '0 条'))),
        el('div', { class: 'timebase', id: 'timebase' }),
        el(
          'div',
          { class: 'warn-note', id: 'unseated-banner', hidden: true },
          icon('i-alert'),
          el(
            'span',
            {},
            '条目还没加密落盘。',
            el('button', { class: 'linklike', onclick: () => openSheet({ kind: 'setMaster' }) }, '现在就设定主口令 →'),
          ),
        ),
      ),
      el(
        'div',
        { class: 'searchline' },
        icon('i-search'),
        el('input', {
          id: 'search',
          type: 'search',
          placeholder: '搜索名称或账号',
          'aria-label': '搜索条目',
          oninput: (ev: Event) => {
            model.query = (ev.target as HTMLInputElement).value
            renderEntries()
          },
        }),
        el('kbd', {}, '/'),
      ),
      el('div', { class: 'entries', id: 'entries', 'aria-label': '条目列表' }),
      el(
        'footer',
        { class: 'colfoot' },
        el('span', { id: 'foot-path' }, '正在查询库文件位置…'),
      ),
    ),
    // —— 备份中心 ——
    el('div', { class: 'col', id: 'view-backup', hidden: true }),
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
        icon('i-brand', 'brand-mark'),
        el('div', {}, el('div', { class: 'brand-name' }, 'LocalOTP'), el('div', { class: 'brand-sub' }, '本地保管库 · 已上锁')),
      ),
      el('h2', {}, '输入主口令解锁'),
      el('p', { class: 'lead', id: 'lock-lead' }, ''),
      el(
        'form',
        {
          id: 'unlock-form',
          onsubmit: (ev: Event) => {
            ev.preventDefault()
            const pw = $('lk-pw') as HTMLInputElement
            const btn = $('lk-btn') as HTMLButtonElement
            btn.disabled = true
            btn.textContent = '正在派生密钥…'
            void (async () => {
              try {
                model.payload = await platform.vault.unlock(pw.value)
                pw.value = ''
                model.unlockError = null
                model.lastActivity = Date.now()
                showView('app')
                renderAll()
                void calibrate('auto')
              } catch (err) {
                model.unlockError = describeUnlockError(err)
                renderLocked()
              }
            })()
          },
        },
        el(
          'div',
          { class: 'field-block' },
          el('label', { for: 'lk-pw' }, '主口令'),
          el('input', { id: 'lk-pw', type: 'password', autocomplete: 'current-password', placeholder: '主口令' }),
          el('div', { class: 'field-error', id: 'lk-err', role: 'alert' }),
        ),
        el('div', { class: 'actions' }, el('button', { class: 'btn primary', type: 'submit', id: 'lk-btn' }, '解锁')),
      ),
      el(
        'div',
        { class: 'gate-foot' },
        '连续输错会先被限速再验证。',
        el('br'),
        el('span', { class: 'mono foot-path', id: 'lock-path' }, ''),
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

// ---------------------------------------------------------------- 视图与标签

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
  if (v === 'locked') setTimeout(() => ($('lk-pw') as HTMLInputElement | null)?.focus(), 30)
}

function switchTab(tab: Tab): void {
  if (model.view !== 'app') return
  model.tab = tab
  const main = $('view-main')
  const backup = $('view-backup')
  if (main) {
    main.hidden = tab !== 'entries'
    main.classList.remove('animate')
    void main.offsetWidth // 重启进场动画
    if (tab === 'entries') main.classList.add('animate')
  }
  if (backup) {
    backup.hidden = tab !== 'backup'
    backup.classList.remove('animate')
    void backup.offsetWidth
    if (tab === 'backup') backup.classList.add('animate')
  }
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('on', (t as HTMLElement).dataset.view === tab))
}

function renderAll(): void {
  applyTheme()
  renderVaultState()
  renderPagehead()
  renderEntries()
  renderBackup()
  applyMaskButton()
}

/** 未设防 / 已加密两种状态的可见差异：顶栏上锁按钮、页头说明、横幅。 */
function renderVaultState(): void {
  const lockBtn = $('btn-lock')
  if (lockBtn) lockBtn.hidden = !model.vaultExists
  const caps = $('head-caps')
  if (caps) caps.textContent = model.vaultExists ? '本机保管库' : '未设防 · 条目只存在内存'
  const banner = $('unseated-banner')
  if (banner) banner.hidden = model.vaultExists
}

// ---------------------------------------------------------------- 页头（计数 + 时基）

function renderPagehead(): void {
  const count = $('entry-count')
  if (count) count.textContent = `${model.payload?.entries.length ?? 0} 条`
  renderTimebase()
}

/** 时基状态条永远说实话：从未校时就说未校时，偏差多少、多久之前校的，一样不编。 */
function renderTimebase(): void {
  const host = $('timebase')
  if (!host) return
  const wall = Date.now()
  const st = describeClock(model.clock, wall)
  const ago = hoursSinceCalibration(model.clock, wall)
  const calibrated = ago === null ? '' : ` · ${formatCalibratedAgo(model.clock, wall)}`
  host.className = 'timebase' + (st.level === 'warn' ? ' warn' : st.level === 'bad' ? ' bad' : '')

  let text: string
  if (model.calib === 'running') text = '正在对表…'
  else if (model.calib === 'failed' && model.calibError) text = `对表失败：${model.calibError}（${st.message}）`
  else if (model.clock.source === 'none') text = st.message
  else if (st.level === 'ok') text = `时基正常 · 偏差 ${formatSkew(st.skewMs)}${calibrated}`
  else text = st.message

  clear(host)
  addKids(host, [icon('i-clock'), el('span', {}, text)])
  if (model.calib !== 'running') {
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
    host.appendChild(
      el(
        'div',
        { class: 'empty' },
        el('b', {}, empty ? '库里还没有条目' : '没有匹配的条目'),
        empty
          ? el('div', {}, '点右上角「添加」录入第一枚。')
          : el('div', {}, `关键词「${model.query}」没命中任何条目。`, el('br'), el('button', { onclick: () => { model.query = ''; const s = $('search') as HTMLInputElement | null; if (s) s.value = ''; renderEntries() } }, '清除搜索')),
      ),
    )
    return
  }
  if (model.openId !== null && !list.some((e) => e.id === model.openId)) model.openId = null
  for (const e of list) host.appendChild(entryCard(e))
  void refreshCodes(true)
}

function entryCard(e: TotpEntry): HTMLElement {
  const cached = model.codes.get(e.id)
  const open = model.openId === e.id
  const codeText = model.mask ? '••• •••' : cached ? groupCode(cached.code) : '······'
  const remain = cached ? cached.remain : e.period
  const urgent = remain <= 5

  const decoded = decodeTotpSecret(e.secretBase32)
  const keyBits = decoded.ok ? decoded.bytes.length * 8 : 0

  const code = el('div', { class: `entry-code mono${model.mask ? ' masked' : ''}`, 'data-code': e.id, 'data-entry': e.id }, codeText)
  const remainEl = el('span', { class: `remain${urgent ? ' urgent' : ''}`, 'data-left': e.id, 'data-entry': e.id }, String(remain))

  const issuerShown = normalizeIssuer(e.issuer)
  const badgeKey = issuerShown || e.accountName || '？'

  const card = el(
    'article',
    { class: `entry${open ? ' open' : ''}`, 'data-id': e.id },
    el(
      'div',
      { class: 'entry-top' },
      el(
        'button',
        {
          class: 'entry-hit',
          title: '展开/收起详情',
          onclick: () => {
            model.openId = open ? null : e.id
            renderEntries()
          },
        },
        el('span', { class: 'mono-badge', style: `--bh:${badgeHue(badgeKey)}` }, badgeKey.slice(0, 1).toUpperCase()),
        el(
          'div',
          { class: 'entry-id' },
          el('div', { class: 'issuer' }, issuerShown || e.accountName || '未命名', e.pinned ? icon('i-pin') : null),
          el('div', { class: 'account' }, e.accountName),
        ),
        remainEl,
        code,
      ),
      el('button', {
        class: 'iconbtn copy-mini',
        title: '复制验证码',
        onclick: (ev: Event) => {
          ev.stopPropagation()
          void copyEntry(e)
        },
      }, icon('i-copy')),
    ),
    el('div', { class: `rail${urgent ? ' urgent' : ''}`, 'data-rail': e.id }, el('i', {})),
    drawerBody(e, open),
  )
  return card

  function drawerBody(entry: TotpEntry, isOpen: boolean): HTMLElement {
    const revealed = model.revealed.has(entry.id)
    const secretText = revealed ? entry.secretBase32.replace(/(.{4})/g, '$1 ').trim() : '•••• •••• •••• •••• ••••'
    return el(
      'div',
      { class: 'drawer' },
      el(
        'div',
        { class: 'drawer-in' },
        isOpen
          ? el(
              'div',
              { class: 'drawer-body' },
              el(
                'div',
                { class: 'd-top' },
                el(
                  'div',
                  { class: 'chips' },
                  el('span', { class: 'chip' }, entry.algo),
                  el('span', { class: 'chip' }, `${entry.digits} 位`),
                  el('span', { class: 'chip' }, `${entry.period} 秒一格`),
                  el('span', { class: 'chip' }, keyBits > 0 ? `${keyBits} 位密钥` : '密钥无效'),
                  keyBits > 0 && keyBits < 160 ? el('span', { class: 'chip warn' }, '短于推荐 160 位') : null,
                ),
                el(
                  'div',
                  { class: 'd-tools' },
                  el('button', { class: 'iconbtn', title: entry.pinned ? '取消置顶' : '置顶', onclick: () => void togglePin(entry) }, icon('i-pin')),
                  el('button', { class: 'iconbtn', title: '编辑', onclick: () => openSheet({ kind: 'edit', id: entry.id }) }, icon('i-edit')),
                  el('button', { class: 'iconbtn', title: '删除', onclick: () => openSheet({ kind: 'delete', id: entry.id }) }, icon('i-trash')),
                ),
              ),
              el(
                'div',
                { class: 'd-meta' },
                el('span', {}, '本格剩余 ', el('b', { class: 'mono' }, String(remain)), ' 秒'),
                el('span', { class: 'dot' }, '·'),
                el('span', {}, '下一格 ', el('span', { class: 'mono', 'data-nextat': entry.id }, fmtClock(Date.now() + remain * 1000))),
              ),
              el(
                'div',
                { class: 'd-actions' },
                el('button', { class: 'btn primary', onclick: () => void copyEntry(entry) }, icon('i-copy'), '复制验证码'),
                el('button', { class: 'btn', onclick: () => void copyOtpauth(entry) }, icon('i-export'), '复制 otpauth:// 链接'),
                el('span', { class: 'd-hint' }, `${((model.payload?.settings.clipboardClearMs ?? 15_000) / 1000).toFixed(0)} 秒后自动清除剪贴板`),
              ),
              el(
                'div',
                { class: 'd-grid' },
                el(
                  'div',
                  { class: 'd-card' },
                  el('span', { class: 'caps' }, '密钥（Base32）'),
                  el(
                    'div',
                    { class: 'secret-row' },
                    el('span', { class: 'secret-slot mono' }, secretText),
                    el(
                      'button',
                      {
                        class: 'btn small',
                        onclick: () => {
                          if (model.revealed.has(entry.id)) model.revealed.delete(entry.id)
                          else model.revealed.add(entry.id)
                          renderEntries()
                        },
                      },
                      revealed ? '遮住' : '显示',
                    ),
                  ),
                  el('p', { class: 'd-hint2' }, '复制时注意周围环境。'),
                ),
                el(
                  'div',
                  { class: 'd-card' },
                  el('span', { class: 'caps' }, '备注'),
                  el('p', {}, entry.note ? entry.note : el('span', { class: 'mut' }, '（无备注）')),
                ),
              ),
              keyBits > 0 && keyBits < 128
                ? el(
                    'div',
                    { class: 'warn-note' },
                    icon('i-alert'),
                    el(
                      'span',
                      {},
                      `这枚密钥解码后只有 ${keyBits} 位，低于 RFC 4231 的 MUST 线（128 位）。多数是站点自身限制，照用即可；但如果你是从别处手抄的，先核对一遍是否抄漏。`,
                    ),
                  )
                : null,
            )
          : null,
      ),
    )
  }
}

async function togglePin(entry: TotpEntry): Promise<void> {
  if (!model.payload) return
  const next: VaultPayload = {
    ...model.payload,
    entries: model.payload.entries.map((x) => (x.id === entry.id ? { ...x, pinned: !x.pinned, updatedAt: Date.now() } : x)),
  }
  await persist(next)
}

// ---------------------------------------------------------------- 出码循环

/** 只在「格子变了」时重算；每格每条两次 HMAC（当前格 + 下一格）。 */
async function refreshCodes(force = false): Promise<void> {
  if (model.view !== 'app' || model.tab !== 'entries' || !model.payload) return
  const wall = Date.now()
  const now = trustedNowMs(model.clock, wall)
  const list = visibleEntries()

  for (const e of list) {
    const step = String(timeStep(now, e.period, e.epoch))
    const cached = model.codes.get(e.id)
    if (!force && cached && cached.step === step) {
      cached.remain = secondsRemaining(now, e.period, e.epoch)
      continue
    }
    const decoded = decodeTotpSecret(e.secretBase32)
    if (!decoded.ok) {
      model.codes.set(e.id, { code: '无效密钥', next: '——', step, remain: secondsRemaining(now, e.period, e.epoch) })
      continue
    }
    try {
      const code = await totpAtStep(decoded.bytes, BigInt(step), e.digits, e.algo)
      const next = await totpAtStep(decoded.bytes, BigInt(step) + 1n, e.digits, e.algo)
      model.codes.set(e.id, { code, next, step, remain: secondsRemaining(now, e.period, e.epoch) })
    } catch (err) {
      model.codes.set(e.id, {
        code: '—',
        next: '—',
        step: `${step}:${err instanceof Error ? err.message : ''}`,
        remain: secondsRemaining(now, e.period, e.epoch),
      })
    }
  }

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
      const text = model.mask ? '••• •••' : groupCode(cached.code)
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
    const meta = document.querySelector<HTMLElement>(`[data-entry="${CSS.escape(e.id)}"] .d-meta`)
    if (meta && meta.offsetParent !== null) {
      const remainB = meta.querySelector('b.mono')
      if (remainB && remainB.textContent !== String(remain)) remainB.textContent = String(remain)
      const timeNode = meta.querySelector<HTMLElement>('[data-nextat]')
      if (timeNode) timeNode.textContent = fmtClock(trustedNowMs(model.clock, wall) + remain * 1000)
    }
  }
}

// ---------------------------------------------------------------- 复制

async function copyEntry(e: TotpEntry): Promise<void> {
  const now = trustedNowMs(model.clock, Date.now())
  const step = String(timeStep(now, e.period, e.epoch))
  let cached = model.codes.get(e.id)
  if (!cached || cached.step !== step) {
    await refreshCodes(true)
    cached = model.codes.get(e.id)
  }
  const code = cached?.code
  if (!code || code === '无效密钥' || code === '—') {
    toast('这条现在算不出码，先看密钥与时钟状态', 'warn')
    return
  }
  const res = await copyOneTimeCode(code, { clearAfterMs: model.payload?.settings.clipboardClearMs ?? 15_000 })
  if (!res.ok) {
    toast(`复制失败：${res.error ?? '未知原因'}`, 'err')
    return
  }
  toast(
    res.cleared
      ? `已复制 ${normalizeIssuer(e.issuer) || e.accountName || '条目'}；${((model.payload?.settings.clipboardClearMs ?? 15_000) / 1000).toFixed(0)} 秒后自动清除剪贴板`
      : `已复制 ${normalizeIssuer(e.issuer) || e.accountName || '条目'}（剪贴板不会自动清除）`,
    'ok',
  )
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
  const res = await copyOneTimeCode(uri, { clearAfterMs: 0 })
  toast(res.ok ? '已复制 otpauth:// 链接 —— 粘到任何验证器都能导入' : `复制失败：${res.error ?? '未知原因'}`, res.ok ? 'ok' : 'err')
}

// ---------------------------------------------------------------- 保管层写入

async function persist(next: VaultPayload, opts: { silent?: boolean; rerender?: boolean } = {}): Promise<boolean> {
  if (!model.payload) return false
  const withStamp: VaultPayload = { ...next, updatedAt: Date.now() }
  try {
    if (model.vaultExists) {
      await platform.vault.write(withStamp)
    } else {
      // 未设防会话：只写内存，但仍走一遍与真库相同的校验，坏数据进不了会话
      const checked = validatePayload(withStamp)
      if (!checked.ok) throw new Error(checked.errors.join('；'))
    }
    model.payload = withStamp
    if (opts.rerender !== false) renderAll()
    return true
  } catch (err) {
    if (!opts.silent) toast(`没能写入：${err instanceof Error ? err.message : String(err)}`, 'err')
    return false
  }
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
  btn.title = model.mask ? '显示验证码' : '遮住验证码'
  btn.classList.toggle('on', model.mask)
  clear(btn)
  btn.appendChild(icon(model.mask ? 'i-eye-off' : 'i-eye'))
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

// ---------------------------------------------------------------- 上锁

async function doLock(): Promise<void> {
  if (model.view !== 'app' || !model.vaultExists) return
  try {
    await platform.vault.lock()
  } catch {
    /* 已经锁了或后端不可用：前端状态照清 */
  }
  model.payload = null
  model.codes.clear()
  model.sheet = null
  closeDialog()
  model.notice = null
  model.query = ''
  model.openId = null
  model.revealed.clear()
  model.unlockError = null
  showView('locked')
}

// ---------------------------------------------------------------- 对话框

let previewTimer: number | null = null

function stopPreviewTimer(): void {
  if (previewTimer !== null) {
    window.clearInterval(previewTimer)
    previewTimer = null
  }
}

function openSheet(sheet: Sheet): void {
  model.sheet = sheet
  const host = $('dialog-host')
  if (!host) return
  clear(host)
  const body =
    sheet.kind === 'add'
      ? sheetAdd(null)
      : sheet.kind === 'edit'
        ? sheetEdit(sheet.id)
        : sheet.kind === 'settings'
          ? sheetSettings()
          : sheet.kind === 'master'
            ? sheetMaster()
            : sheet.kind === 'setMaster'
              ? sheetSetMaster()
              : sheetDelete(sheet.id)
  const scrim = el(
    'div',
    { class: 'scrim', onclick: (ev: MouseEvent) => { if (ev.target === ev.currentTarget) closeDialog() } },
    body,
  )
  host.appendChild(scrim)
}

function closeDialog(): void {
  stopPreviewTimer()
  const host = $('dialog-host')
  if (!host) return
  const scrim = host.firstElementChild as HTMLElement | null
  if (!scrim) {
    model.sheet = null
    return
  }
  scrim.classList.add('closing')
  const closing = scrim
  window.setTimeout(() => {
    // 只清理「正在收起」的这一层：若 150ms 内已开新对话框（如 设置→换主口令），别把它误删
    if ($('dialog-host')?.firstElementChild === closing) {
      clear(host)
      model.sheet = null
    }
  }, 150)
}

function dialogShell(title: string, sub: string, ...content: unknown[]): HTMLElement {
  return el(
    'div',
    { class: 'dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
    el(
      'div',
      { class: 'dialog-head' },
      el('div', {}, el('h2', {}, title), sub ? el('p', { class: 'sub' }, sub) : null),
      el('button', { class: 'iconbtn', title: '关闭', onclick: () => closeDialog() }, icon('i-x')),
    ),
    ...content,
  )
}

type Field = { node: HTMLElement; input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement }

function field(label: string, value: string, attrs: Record<string, unknown> = {}): Field {
  const input = el('input', { type: 'text', value, ...attrs }) as HTMLInputElement
  return { node: el('div', { class: 'field-block' }, el('label', {}, label), input), input }
}

function area(label: string, value: string, attrs: Record<string, unknown> = {}): Field {
  const input = el('textarea', { value, ...attrs }) as HTMLTextAreaElement
  return { node: el('div', { class: 'field-block' }, el('label', {}, label), input), input }
}

function numberField(label: string, value: number, min: number, max: number): Field {
  const input = el('input', { type: 'number', value: String(value), min: String(min), max: String(max), step: '1' }) as HTMLInputElement
  return { node: el('div', { class: 'field-block' }, el('label', {}, label), input), input }
}

function selectField(label: string, options: [string, string][], value: string, id?: string): Field {
  const input = el(
    'select',
    id ? { id } : {},
    ...options.map(([v, t]) => el('option', { value: v, selected: v === value }, t)),
  ) as HTMLSelectElement
  return { node: el('div', { class: 'field-block' }, el('label', {}, label), input), input }
}

function num(f: Field, fallback: number): number {
  const raw = (f.input as HTMLInputElement).value.trim()
  if (raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? Math.trunc(n) : NaN
}

// —— 添加 / 编辑 ——
function sheetAdd(entry: TotpEntry | null): HTMLElement {
  const f = {
    issuer: field('名称（如 GitHub）', entry?.issuer ?? '', { placeholder: 'GitHub' }),
    account: field('账号（可空）', entry?.accountName ?? '', { placeholder: 'you@example.com' }),
    secret: area(entry ? '密钥（Base32，留空=不改）' : '密钥或 otpauth:// 链接', entry ? entry.secretBase32 : '', {
      placeholder: 'otpauth://totp/GitHub:you@example.com?secret=...&issuer=GitHub\n或只填 GEZDGNBVGY3TQOJQ...',
      rows: entry ? '2' : '3',
    }),
    algo: selectField('算法', HOTP_ALGOS.map((a) => [a, a] as [string, string]), entry?.algo ?? 'SHA1'),
    digits: numberField('位数', entry?.digits ?? 6, MIN_DIGITS, MAX_DIGITS),
    period: numberField('周期（秒）', entry?.period ?? 30, 1, 3600),
    epoch: numberField('起点 T0（Unix 秒）', entry?.epoch ?? 0, -2_147_483_648, 2_147_483_647),
    note: field('备注（可空）', entry?.note ?? '', { placeholder: '什么时候换的、恢复码放在哪' }),
  }
  const msg = el('p', { class: 'msg' })
  const preview = el('div', { class: 'pv', hidden: true }, el('div', { class: 'pv-code mono', id: 'pv-code' }, '······'), el('div', { class: 'pv-cap', id: 'pv-cap' }, ''))

  const updatePreview = (): void => {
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
        ;($('pv-code') as HTMLElement).textContent = groupCode(code)
        ;($('pv-cap') as HTMLElement).textContent = `${algo} · ${digits} 位 · ${period}s · 剩 ${secondsRemaining(now, period, epoch)}s${useUri ? '（参数取自链接）' : editingKeep ? '（使用已存密钥）' : ''}`
        preview.hidden = false
        msg.classList.add(parsed.uri.warnings.length ? 'warn' : 'ok')
        msg.textContent = parsed.uri.warnings.join('\n') || '解析成功'
      } catch (err) {
        preview.hidden = true
        msg.classList.add('err')
        msg.textContent = err instanceof Error ? err.message : String(err)
      }
    })()
    if (previewTimer === null) previewTimer = window.setInterval(updatePreview, 1000)
  }

  f.secret.input.addEventListener('input', updatePreview)
  if (entry) updatePreview()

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
          if (!model.payload) return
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
              updatedAt: now,
            }
            const ok = await persist({ ...model.payload, entries: model.payload.entries.map((x) => (x.id === entry.id ? updated : x)) })
            if (ok) {
              closeDialog()
              toast(model.vaultExists ? '已保存（写回加密库）' : '已保存（仅内存，关闭程序即丢失）')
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
                note: f.note.input.value.trim(),
              },
              now,
            )
            // openId 要在 persist 之前赋值：persist 里的 renderAll 才会把新卡渲染成展开态
            model.openId = made.id
            const ok = await persist({ ...model.payload, entries: [...model.payload.entries, made] })
            if (ok) {
              closeDialog()
              toast(model.vaultExists ? '已加入保管库（写回加密库）' : '已加入（仅内存，关闭程序即丢失）')
            }
          }
        })()
      },
    },
    // 最常见路径「粘贴链接」放第一位；实时预览跟在密钥框正下方，反馈与输入同位
    f.secret.node,
    preview,
    msg,
    f.issuer.node,
    f.account.node,
    el(
      'details',
      { class: 'adv' },
      el('summary', {}, '高级参数'),
      f.algo.node,
      el('div', { class: 'adv-row' }, f.digits.node, f.period.node),
      f.epoch.node,
      el('p', { class: 'field-hint' }, '粘贴 otpauth:// 链接时以链接参数为准。'),
    ),
    f.note.node,
    el(
      'div',
      { class: 'actions' },
      el('button', { class: 'btn', type: 'button', onclick: () => closeDialog() }, '取消'),
      el('button', { class: 'btn primary', type: 'submit' }, entry ? '保存修改' : '加入保管库'),
    ),
  )
  return dialogShell(entry ? '编辑条目' : '添加验证码', entry ? '不想动密钥就把它留空。' : '粘贴 otpauth:// 链接或 Base32 密钥。', form)

  function useUri(parsed: ReturnType<typeof parseCredentialInput> & { ok: true }): boolean {
    return /^otpauth:\/\//i.test(f.secret.input.value.trim()) && parsed.ok
  }
}

function sheetEdit(id: string): HTMLElement {
  const entry = model.payload?.entries.find((e) => e.id === id) ?? null
  if (!entry) return dialogShell('编辑条目', '', el('p', { class: 'msg' }, '这条已经不在了。'))
  return sheetAdd(entry)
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
              if (model.openId === id) model.openId = null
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
  const blur = checkboxRow('窗口失焦立即上锁', '切到别的窗口就锁', s.lockOnBlur)
  const sntp = checkboxRow('启用 SNTP 校时', '唯一外联：发时间查询包，读不到保管库', s.sntpEnabled)
  const servers = field('NTP 服务器（逗号分隔，按顺序试）', s.sntpServers.join(', '), { placeholder: 'pool.ntp.org, ntp.aliyun.com, cn.pool.ntp.org' })
  const msg = el('p', { class: 'msg' })

  const save = el(
    'button',
    {
      class: 'btn primary',
      type: 'button',
      onclick: () =>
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
          }
          const ok = await persist({ ...model.payload, settings: next })
          if (ok) {
            msg.className = 'msg ok'
            msg.textContent = '已保存。'
            applyTheme()
            renderTimebase()
            // 存一次不必再点关闭：600ms 后自动收起（若用户已转去别的对话框则不抢）
            window.setTimeout(() => {
              if (model.sheet?.kind === 'settings') closeDialog()
            }, 600)
          }
        })(),
    },
    '保存设置',
  )

  const pathNode = el('p', { class: 'field-hint' }, '正在查询库文件位置…')
  void platform.vaultPath().then((p) => {
    pathNode.textContent = p ? `库文件：${p}` : '浏览器模式：没有落盘文件'
  })

  // 加密保管区：未启用给「设定主口令」入口；已启用给 KDF/路径/换主口令
  const vaultSection = model.vaultExists
    ? [
        el('div', { class: 'chips-row' }, el('span', { class: 'chip' }, kdfText)),
        pathNode,
      ]
    : [
        el(
          'div',
          { class: 'opt' },
          el('span', { class: 'opt-icon' }, icon('i-key')),
          el(
            'div',
            { class: 'opt-body' },
            el('div', { class: 'opt-t' }, '加密保管未启用'),
            el('div', { class: 'opt-d' }, '条目目前只存在内存；设定主口令后整座库用 AES-256-GCM 加密落盘。'),
          ),
        ),
      ]

  return dialogShell(
    '设置',
    '',
    autoLock.node,
    blur.node,
    clip.node,
    theme.node,
    el('hr', { class: 'divider' }),
    sntp.node,
    servers.node,
    el('p', { class: 'field-hint' }, '对表失败不影响出码。'),
    msg,
    el('hr', { class: 'divider' }),
    el('div', { class: 'section-caps caps', style: 'margin-top:0' }, '加密保管'),
    ...vaultSection,
    el(
      'div',
      { class: 'actions' },
      model.vaultExists
        ? el('button', { class: 'btn', type: 'button', onclick: () => { closeDialog(); openSheet({ kind: 'master' }) } }, icon('i-key'), '换主口令…')
        : el('button', { class: 'btn', type: 'button', onclick: () => { closeDialog(); openSheet({ kind: 'setMaster' }) } }, icon('i-key'), '设定主口令…'),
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
    el('span', {}, label, el('br'), el('span', { class: 'desc' }, desc)),
  )
  return { node, checked: () => input.checked }
}

// —— 换主口令 ——
function sheetMaster(): HTMLElement {
  const oldF = el('input', { type: 'password', autocomplete: 'current-password', placeholder: '当前口令' }) as HTMLInputElement
  const newF = el('input', { type: 'password', autocomplete: 'new-password', placeholder: '至少 8 位' }) as HTMLInputElement
  const confirmF = el('input', { type: 'password', autocomplete: 'new-password', placeholder: '再输一遍' }) as HTMLInputElement
  const msg = el('p', { class: 'msg' })
  const btn = el('button', { class: 'btn primary', type: 'button' }, '换口令并重新加密')
  btn.addEventListener('click', () =>
    void (async () => {
      if (newF.value.length < 8) {
        msg.className = 'msg err'
        msg.textContent = '新口令太短。'
        return
      }
      if (newF.value !== confirmF.value) {
        msg.className = 'msg err'
        msg.textContent = '两次新口令不一致。'
        return
      }
      btn.textContent = '正在重新派生…'
      try {
        await platform.vault.changeMaster(oldF.value, newF.value)
        oldF.value = newF.value = confirmF.value = ''
        msg.className = 'msg ok'
        msg.textContent = '已换，旧库留在 vault.lotp.bak。'
        btn.textContent = '换口令并重新加密'
      } catch (err) {
        btn.textContent = '换口令并重新加密'
        msg.className = 'msg err'
        msg.textContent = describeUnlockError(err)
      }
    })(),
  )
  return dialogShell(
    '更换主口令',
    '换口令会整体重加密。',
    el('div', { class: 'field-block' }, el('label', {}, '当前口令'), oldF),
    el('div', { class: 'field-block' }, el('label', {}, '新口令'), newF),
    el('div', { class: 'field-block' }, el('label', {}, '确认新口令'), confirmF),
    msg,
    el(
      'div',
      { class: 'actions' },
      el('button', { class: 'btn', type: 'button', onclick: () => closeDialog() }, '取消'),
      btn,
    ),
  )
}

// —— 设定主口令（未设防会话 → 启用加密保管） ——
function sheetSetMaster(): HTMLElement {
  const newF = el('input', { type: 'password', autocomplete: 'new-password', placeholder: '至少 8 位，建议一句只有你记得住的话' }) as HTMLInputElement
  const confirmF = el('input', { type: 'password', autocomplete: 'new-password', placeholder: '再输一遍' }) as HTMLInputElement
  const msg = el('p', { class: 'msg' })
  const btn = el('button', { class: 'btn primary', type: 'submit' }, '启用加密保管') as HTMLButtonElement
  const form = el(
    'form',
    {
      onsubmit: (ev: Event) => {
        ev.preventDefault()
        msg.className = 'msg'
        msg.textContent = ''
        if (newF.value.length < 8) {
          msg.className = 'msg err'
          msg.textContent = '太短了。主口令至少 8 位；它只存在你脑子里，没有任何地方能帮你找回。'
          return
        }
        if (newF.value !== confirmF.value) {
          msg.className = 'msg err'
          msg.textContent = '两次不一致。'
          return
        }
        btn.disabled = true
        btn.textContent = '正在派生密钥…'
        void (async () => {
          try {
            if (!model.payload) return
            await platform.vault.init(newF.value, model.payload)
            model.vaultExists = true
            model.payload = await platform.vault.unlock(newF.value)
            closeDialog()
            renderAll()
            toast(`已启用加密保管：${model.payload.entries.length} 条条目已加密落盘`, 'ok')
          } catch (err) {
            msg.className = 'msg err'
            msg.textContent = describeUnlockError(err)
          }
          btn.disabled = false
          btn.textContent = '启用加密保管'
        })()
      },
    },
    el('div', { class: 'field-block' }, el('label', {}, '主口令'), newF),
    el('div', { class: 'field-block' }, el('label', {}, '确认主口令'), confirmF),
    msg,
    el(
      'div',
      { class: 'actions' },
      el('button', { class: 'btn', type: 'button', onclick: () => closeDialog() }, '取消'),
      btn,
    ),
  )
  return dialogShell(
    '启用加密保管',
    '设定主口令后整座库立即加密落盘。',
    el(
      'ul',
      { class: 'pledges' },
      el('li', {}, icon('i-check'), el('span', {}, '主口令只用来在本机派生密钥（', el('span', { class: 'mono' }, kdfText), '），不写进任何文件；没有「忘记密码」这条路，忘了就打不开。')),
    ),
    form,
  )
}

// ---------------------------------------------------------------- 备份中心

function renderBackup(): void {
  const host = $('view-backup')
  if (!host) return
  clear(host)
  host.appendChild(
    el(
      'div',
      { class: 'pagehead' },
      el('span', { class: 'caps' }, '进出库的所有通道'),
      el('div', { class: 'title-row' }, el('h1', {}, '备份中心')),
      el(
        'p',
        { class: 'lede' },
        model.vaultExists
          ? '复制 vault.lotp 就是备份；覆盖前会自动留一份 vault.lotp.bak。'
          : '还没有库文件可备份。',
      ),
    ),
  )
  if (!model.vaultExists) {
    host.appendChild(
      el(
        'div',
        { class: 'warn-note' },
        icon('i-alert'),
        el(
          'span',
          {},
          '先启用加密保管，才有库可备份。',
          el('button', { class: 'linklike', onclick: () => openSheet({ kind: 'setMaster' }) }, '现在就设定主口令 →'),
        ),
      ),
    )
    return
  }
  host.appendChild(el('div', { class: 'section-caps caps' }, '导出'))
  host.appendChild(
    el(
      'div',
      { class: 'opt' },
      el('span', { class: 'opt-icon' }, icon('i-file')),
      el(
        'div',
        { class: 'opt-body' },
        el('div', { class: 'opt-t' }, '库文件快照（.lotp）'),
        el('div', { class: 'opt-d' }, '在文件管理器里把 vault.lotp 复制到 U 盘或另一块盘 —— 整份是密文。'),
      ),
      el('button', { class: 'btn small opt-go', onclick: () => void platform.vaultPath().then((p) => toast(p ?? '浏览器模式：没有落盘文件', 'ok')) }, '看库文件位置'),
    ),
  )
  host.appendChild(
    el(
      'div',
      { class: 'opt disabled' },
      el('span', { class: 'opt-icon' }, icon('i-export')),
      el('div', { class: 'opt-body' }, el('div', { class: 'opt-t' }, 'Aegis 加密 JSON', el('span', { class: 'plan' }, '计划中'))),
    ),
  )
  host.appendChild(
    el(
      'div',
      { class: 'opt disabled' },
      el('span', { class: 'opt-icon' }, icon('i-qr')),
      el('div', { class: 'opt-body' }, el('div', { class: 'opt-t' }, 'Google 迁移二维码', el('span', { class: 'plan' }, '计划中'))),
    ),
  )
  host.appendChild(el('div', { class: 'section-caps caps' }, '导入'))
  host.appendChild(
    el(
      'div',
      { class: 'opt disabled' },
      el('span', { class: 'opt-icon' }, icon('i-import')),
      el('div', { class: 'opt-body' }, el('div', { class: 'opt-t' }, '从备份 / 其它验证器导入', el('span', { class: 'plan' }, '计划中'))),
    ),
  )
  host.appendChild(
    el(
      'div',
      { class: 'warn-note' },
      icon('i-alert'),
      el('span', {}, '备份是密文，丢了文件不泄密；忘了主口令就谁也解不开。'),
    ),
  )
}

// ---------------------------------------------------------------- 锁定 / 首启屏的动态字

function renderLocked(): void {
  const lead = $('lock-lead')
  if (lead) lead.textContent = `口令只用来在本机派生密钥（${kdfText}），不写进任何文件。`
  const err = $('lk-err')
  // 错误槽位常驻占位（CSS min-height）：报错不把「解锁」按钮顶下去；空文本不进 innerText
  if (err) err.textContent = model.unlockError ?? ''
  const btn = $('lk-btn') as HTMLButtonElement | null
  if (btn) {
    btn.disabled = false
    btn.textContent = '解锁'
  }
  void platform.vaultPath().then((p) => {
    const node = $('lock-path')
    if (node && p) node.textContent = p
  })
}

function applyTheme(): void {
  const theme = model.payload?.settings.theme ?? 'system'
  if (theme === 'system') document.documentElement.removeAttribute('data-theme')
  else document.documentElement.setAttribute('data-theme', theme)
}

// ---------------------------------------------------------------- 循环与事件

function startLoops(): void {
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

  window.addEventListener('blur', () => {
    if (model.vaultExists && model.payload?.settings.lockOnBlur) void doLock()
  })

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (model.vaultExists && model.payload?.settings.lockOnBlur) void doLock()
    } else {
      // 从睡眠/切回来：墙钟可能已经飘了一个量级，立刻重新对表
      mark()
      if (model.payload) void calibrate('auto')
    }
  })

  window.addEventListener('keydown', (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && model.sheet) {
      closeDialog()
      return
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'l') {
      ev.preventDefault()
      void doLock()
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
  const host = $('timebase')
  if (host && !calibrating && host.dataset.text !== text) {
    host.dataset.text = text
    renderTimebase()
  }
}

// ---------------------------------------------------------------- 启动

async function boot(): Promise<void> {
  buildShell()
  showView('boot')
  void platform.vaultPath().then((p) => {
    const node = $('foot-path')
    if (node) {
      node.textContent = p ?? '浏览器模式：没有落盘文件'
      if (p) node.className = 'mono foot-path'
    }
  })
  try {
    const [status, label] = await Promise.all([platform.vault.status(), platform.kdfLabel()])
    kdfText = label
    model.clock = await platform.clock.load()
    model.unlockError = null
    model.notice = null
    const state = status.state ?? (status.exists ? 'locked' : 'absent')
    if (state === 'absent') {
      // 未设防会话：不强制设主口令。条目只存在内存，页头横幅持续说明，
      // 设置面板里随时可以「设定主口令」启用加密落盘。
      model.vaultExists = false
      model.payload = createEmptyPayload()
      showView('app')
      renderAll()
    } else if (state === 'unlocked') {
      // Rust 进程还活着、密钥还在内存里（例如网页被重新加载）：直接进列表，
      // 不要假装锁上了让用户再输一次口令。
      model.vaultExists = true
      model.payload = await platform.vault.read()
      showView('app')
      renderAll()
    } else {
      model.vaultExists = true
      showView('locked')
    }
  } catch (err) {
    model.unlockError = `打不开保管库：${err instanceof Error ? err.message : String(err)}`
    showView('locked')
  }
  startLoops()
}

void boot()
