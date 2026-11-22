/**
 * 界面层。零框架、零依赖，只做四件事：
 *   1) 摆出解锁/设口令的门槛；2) 列出条目与当前码；3) 把用户改动写回保管层；4) 显示时基状态。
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
import { parseCredentialInput } from './core/otpauth.js'
import {
  DEFAULT_SETTINGS,
  createEmptyPayload,
  makeEntry,
  matchEntry,
  sortEntries,
  type TotpEntry,
  type VaultPayload,
  type VaultSettings,
} from './core/schema.js'
import { groupCode, periodProgress, secondsRemaining, timeStep, totp } from './core/totp.js'
import { decodeTotpSecret } from './core/base32.js'
import { detectPlatform, type Platform, type ProbeResult } from './platform.js'

const platform: Platform = detectPlatform()

/** 「主口令只用于派生密钥（…）」的括号内容，boot() 里向后端取；前端不许写死参数。 */
let kdfText = 'scrypt'

type View = 'boot' | 'setup' | 'locked' | 'list'

type Sheet =
  | { kind: 'add' }
  | { kind: 'edit'; id: string }
  | { kind: 'settings' }
  | { kind: 'master' }
  | { kind: 'delete'; id: string }

interface Model {
  view: View
  clock: ClockState
  payload: VaultPayload | null
  query: string
  mask: boolean
  calib: 'idle' | 'running' | 'done' | 'failed'
  calibError: string | null
  sheet: Sheet | null
  /** 每条当前显示的码与它属于哪一格。 */
  codes: Map<string, { code: string; step: string }>
  /** 一次性提示（复制成功 / 写入失败）。 */
  notice: { text: string; kind: 'ok' | 'err' | 'warn' } | null
  lastActivity: number
  unlockError: string | null
}

const model: Model = {
  view: 'boot',
  clock: EMPTY_CLOCK,
  payload: null,
  query: '',
  mask: false,
  calib: 'idle',
  calibError: null,
  sheet: null,
  codes: new Map(),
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

// ---------------------------------------------------------------- 骨架

// 挂到 index.html 里的 #app 上。以前这里是「另造一个 div 追加到 body」，
// 结果 #app 的首屏占位文案「正在初始化…」永远留在最上面，而且 .screen 的
// flex 链在中间断掉（body 的 flex 子项是那个未命名的 div，不是 #app）。
const root = document.getElementById('app') ?? document.createElement('div')
if (!root.isConnected) document.body.appendChild(root)
root.classList.remove('boot')
root.classList.add('screen')

const overlayHost = document.createElement('div')
document.body.appendChild(overlayHost)

function render(): void {
  applyTheme()
  clear(root)
  if (model.view === 'boot') root.appendChild(screenBoot())
  else if (model.view === 'setup') root.appendChild(screenSetup())
  else if (model.view === 'locked') root.appendChild(screenLocked())
  else root.appendChild(screenList())
  renderOverlay()
}

function applyTheme(): void {
  const theme = model.payload?.settings.theme ?? 'system'
  if (theme === 'system') document.documentElement.removeAttribute('data-theme')
  else document.documentElement.setAttribute('data-theme', theme)
}

function screenBoot(): HTMLElement {
  return el(
    'div',
    { class: 'overlay' },
    el('div', { class: 'card', style: 'text-align:center;border:none;box-shadow:none' }, el('p', { class: 'hint' }, '正在打开本地保管库…')),
  )
}

// ---------------------------------------------------------------- 首启：设主口令

function screenSetup(): HTMLElement {
  const p1 = el('input', { type: 'password', placeholder: '至少 8 位，建议一句只有你记得住的话', autocomplete: 'new-password' }) as HTMLInputElement
  const p2 = el('input', { type: 'password', placeholder: '再输一遍', autocomplete: 'new-password' }) as HTMLInputElement
  const msg = el('p', { class: 'msg' })
  const btn = el('button', { class: 'btn primary', type: 'submit' }, '建立保管库') as HTMLButtonElement

  const form = el(
    'form',
    {
      class: 'card',
      onsubmit: (ev: Event) => {
        ev.preventDefault()
        const a = p1.value
        const b = p2.value
        if (a.length < 8) return show(msg, 'err', '太短了。主口令至少 8 位；它只存在你脑子里，没有任何地方能帮你找回。')
        if (a !== b) return show(msg, 'err', '两次不一致。')
        btn.disabled = true
        btn.textContent = '正在派生密钥（约 0.5 秒）…'
        void (async () => {
          try {
            await platform.vault.init(a, createEmptyPayload())
            model.payload = await platform.vault.unlock(a)
            model.view = 'list'
            model.unlockError = null
            render()
            void calibrate('auto')
          } catch (err) {
            btn.disabled = false
            btn.textContent = '建立保管库'
            show(msg, 'err', describeUnlockError(err))
          }
        })()
      },
    },
    el('h2', {}, '设置主口令'),
    el('p', { class: 'hint' }, '这是全新且空的保管库：里面还没有任何条目，也没有从别处导入任何东西。'),
    el('label', { class: 'field' }, el('span', {}, '主口令'), p1),
    el('label', { class: 'field' }, el('span', {}, '确认主口令'), p2),
    msg,
    el('p', { class: 'hint', style: 'margin-top:10px' }, `主口令不会被写进任何文件；它只用于派生密钥（${kdfText}）。忘了就只能重开一个库 —— 没有「忘记密码」，因为程序这边也没有。`),
    el('div', { class: 'actions' }, btn),
  )
  setTimeout(() => p1.focus(), 30)
  return el('div', { class: 'overlay' }, form)
}

// ---------------------------------------------------------------- 解锁

function screenLocked(): HTMLElement {
  const master = el('input', { type: 'password', placeholder: '主口令', autocomplete: 'current-password' }) as HTMLInputElement
  const msg = el('p', { class: 'msg' })
  if (model.unlockError) show(msg, 'err', model.unlockError)
  const btn = el('button', { class: 'btn primary', type: 'submit' }, '解锁') as HTMLButtonElement

  const status = el('p', { class: 'hint' })
  addKids(status, clockParts('locked'))

  const form = el(
    'form',
    {
      class: 'card',
      onsubmit: (ev: Event) => {
        ev.preventDefault()
        btn.disabled = true
        btn.textContent = '正在派生密钥…'
        void (async () => {
          try {
            model.payload = await platform.vault.unlock(master.value)
            master.value = ''
            model.view = 'list'
            model.unlockError = null
            model.lastActivity = Date.now()
            render()
            void calibrate('auto')
          } catch (err) {
            model.unlockError = describeUnlockError(err)
            render()
          }
        })()
      },
    },
    el('h2', {}, 'LocalOTP'),
    status,
    el('label', { class: 'field' }, el('span', {}, '主口令'), master),
    msg,
    el('div', { class: 'actions' }, btn),
    platform.kind === 'browser'
      ? el('p', { class: 'footnote' }, '浏览器模式：数据只在内存里，刷新即失，不是加密存储。')
      : null,
  )
  setTimeout(() => master.focus(), 30)
  return el('div', { class: 'overlay' }, form)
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

// ---------------------------------------------------------------- 主列表

function screenList(): HTMLElement {
  const wrap = el('div', { style: 'display:flex;flex-direction:column;height:100%' })

  // 顶栏
  wrap.appendChild(
    el(
      'header',
      {},
      el('h1', {}, `${model.payload?.entries.length ?? 0} 枚验证码`),
      el(
        'button',
        {
          class: `icon-btn${model.mask ? ' on' : ''}`,
          title: model.mask ? '显示验证码' : '遮住验证码',
          onclick: () => {
            model.mask = !model.mask
            render()
          },
        },
        model.mask ? '🙈' : '👁',
      ),
      el(
        'button',
        {
          class: 'icon-btn',
          title: '设置',
          onclick: () => {
            model.sheet = { kind: 'settings' }
            renderOverlay()
          },
        },
        '⚙',
      ),
      el(
        'button',
        {
          class: 'icon-btn',
          title: '立即上锁（Ctrl+L）',
          onclick: () => void doLock(),
        },
        '⏾',
      ),
    ),
  )

  // 时钟状态条
  const bar = el('div', { class: 'clock-bar', dataset: { level: 'ok' } })
  addKids(bar, clockParts('list'))
  wrap.appendChild(bar)

  // 搜索
  const search = el('input', {
    type: 'search',
    placeholder: '搜索名称或账号（按 / 聚焦）',
    value: model.query,
    oninput: (ev: Event) => {
      model.query = (ev.target as HTMLInputElement).value
      renderEntries()
    },
  }) as HTMLInputElement
  wrap.appendChild(el('div', { class: 'search' }, search))

  const main = el('main', { id: 'entries' })
  wrap.appendChild(main)

  wrap.appendChild(
    el(
      'button',
      {
        class: 'fab',
        title: '添加验证码',
        onclick: () => {
          model.sheet = { kind: 'add' }
          renderOverlay()
        },
      },
      '+',
    ),
  )

  if (model.notice) {
    wrap.appendChild(
      el(
        'div',
        {
          class: 'clock-bar',
          style: 'position:fixed;left:0;right:0;bottom:0;border-top:1px solid var(--line);border-bottom:none',
          dataset: { level: model.notice.kind === 'ok' ? 'ok' : model.notice.kind },
        },
        model.notice.text,
      ),
    )
  }

  setTimeout(() => renderEntries(), 0)
  return wrap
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
    const empty = model.payload && model.payload.entries.length === 0
    host.appendChild(
      el(
        'div',
        { class: 'empty' },
        el('b', {}, empty ? '库里还没有条目' : '没有匹配的条目'),
        empty
          ? el('div', {}, '点右下角 + 录入第一枚。密钥来源由你决定：手工输入 Base32，或粘贴 otpauth:// 链接。')
          : el('div', {}, `关键词「${model.query}」没命中任何条目。`),
      ),
    )
    return
  }
  for (const e of list) host.appendChild(entryCard(e))
  void refreshCodes(true)
}

function entryCard(e: TotpEntry): HTMLElement {
  const label = e.issuer || e.accountName || '未命名'
  const initials = label.slice(0, 1).toUpperCase()
  const codeNode = el('div', { class: `code mono${model.mask ? ' masked' : ''}`, dataset: { code: e.id } }, model.mask ? '••• •••' : '······')
  const ring = el('div', { class: 'ring', dataset: { ring: e.id } }, el('span', { dataset: { left: e.id } }, String(e.period)))
  const fill = el('div', { class: 'fill', dataset: { fill: e.id } })
  const card = el(
    'div',
    {
      class: `entry${e.pinned ? ' pinned' : ''}`,
      dataset: { id: e.id },
      title: '单击复制到剪贴板；右键/长按可置顶、编辑、删除',
      onclick: () => void copyEntry(e),
      oncontextmenu: (ev: Event) => {
        ev.preventDefault()
        model.sheet = { kind: 'edit', id: e.id }
        renderOverlay()
      },
    },
    fill,
    el('div', { class: 'avatar' }, e.pinned ? '★' : initials),
    el(
      'div',
      { class: 'who' },
      el('div', { class: 'name' }, e.accountName ? `${label} · ${e.accountName}` : label),
      el('div', { class: 'name', style: 'font-size:11px' }, `${e.algo} · ${e.digits} 位 · ${e.period}s${e.note ? ` · ${e.note}` : ''}`),
    ),
    codeNode,
    ring,
  )
  return card
}

// ---------------------------------------------------------------- 出码

/** 只在「格子变了」时重算；每格每条约一次 HMAC。 */
async function refreshCodes(force = false): Promise<void> {
  if (model.view !== 'list' || !model.payload) return
  const wall = Date.now()
  const now = trustedNowMs(model.clock, wall)
  const list = visibleEntries()

  for (const e of list) {
    const step = String(timeStep(now, e.period, e.epoch))
    const cached = model.codes.get(e.id)
    if (!force && cached && cached.step === step) continue
    const decoded = decodeTotpSecret(e.secretBase32)
    if (!decoded.ok) {
      model.codes.set(e.id, { code: '无效密钥', step })
      continue
    }
    try {
      const code = await totp(decoded.bytes, now, { digits: e.digits, algo: e.algo, period: e.period, epoch: e.epoch })
      model.codes.set(e.id, { code, step })
    } catch (err) {
      model.codes.set(e.id, { code: '—', step: `${step}:${err instanceof Error ? err.message : ''}` })
    }
  }

  // 写 DOM
  for (const e of list) {
    const codeNode = document.querySelector<HTMLElement>(`[data-code="${CSS.escape(e.id)}"]`)
    if (!codeNode) continue
    const entry = model.codes.get(e.id)
    const text = model.mask ? '••• •••' : entry ? groupCode(entry.code) : '······'
    if (codeNode.textContent !== text) codeNode.textContent = text
    if (!model.mask && entry && entry.code.length !== e.digits) {
      codeNode.classList.add('masked') // 出错时（如「无效密钥」）用小字号，避免撑破卡片
    } else {
      codeNode.classList.remove('masked')
    }

    const ring = document.querySelector<HTMLElement>(`[data-ring="${CSS.escape(e.id)}"]`)
    const leftNode = document.querySelector<HTMLElement>(`[data-left="${CSS.escape(e.id)}"]`)
    const fill = document.querySelector<HTMLElement>(`[data-fill="${CSS.escape(e.id)}"]`)
    const left = secondsRemaining(now, e.period, e.epoch)
    const p = periodProgress(now, e.period, e.epoch)
    if (ring) {
      ring.style.setProperty('--p', String(p))
      ring.classList.toggle('urgent', left <= 5)
    }
    if (leftNode && leftNode.textContent !== String(left)) leftNode.textContent = String(left)
    if (fill) fill.style.width = `${(p * 100).toFixed(1)}%`
  }
}

async function copyEntry(e: TotpEntry): Promise<void> {
  const now = trustedNowMs(model.clock, Date.now())
  const step = String(timeStep(now, e.period, e.epoch))
  let entry = model.codes.get(e.id)
  if (!entry || entry.step !== step) {
    await refreshCodes(true)
    entry = model.codes.get(e.id)
  }
  const code = entry?.code
  if (!code || code === '无效密钥' || code === '—') {
    flash('warn', '这条现在算不出码，先看密钥与时钟状态')
    return
  }
  const res = await copyOneTimeCode(code, { clearAfterMs: model.payload?.settings.clipboardClearMs ?? 15_000 })
  if (!res.ok) {
    flash('err', `复制失败：${res.error ?? '未知原因'}`)
    return
  }
  flash(
    'ok',
    res.cleared
      ? `已复制 ${e.issuer || e.accountName || '条目'}；${((model.payload?.settings.clipboardClearMs ?? 15_000) / 1000).toFixed(0)} 秒后自动清除`
      : `已复制 ${e.issuer || e.accountName || '条目'}（本机剪贴板不支持自动清除，用完整界面按 Ctrl+V 覆盖即可）`,
  )
  const card = document.querySelector<HTMLElement>(`.entry[data-id="${CSS.escape(e.id)}"]`)
  if (card) {
    card.classList.add('copied')
    setTimeout(() => card.classList.remove('copied'), 700)
  }
  // 记一次「最近使用」，排序会把常用的顶上来
  if (model.payload) {
    const next = {
      ...model.payload,
      entries: model.payload.entries.map((x) => (x.id === e.id ? { ...x, lastUsedAt: Date.now() } : x)),
    }
    await persist(next, { silent: true, rerender: false })
  }
}

function flash(kind: 'ok' | 'err' | 'warn', text: string): void {
  model.notice = { kind, text }
  render()
  setTimeout(() => {
    if (model.notice?.text === text) {
      model.notice = null
      render()
    }
  }, 4000)
}

// ---------------------------------------------------------------- 保管层写入

async function persist(next: VaultPayload, opts: { silent?: boolean; rerender?: boolean } = {}): Promise<boolean> {
  if (!model.payload) return false
  const withStamp: VaultPayload = { ...next, updatedAt: Date.now() }
  try {
    await platform.vault.write(withStamp)
    model.payload = withStamp
    if (opts.rerender !== false) render()
    return true
  } catch (err) {
    if (!opts.silent) flash('err', `没能写入：${err instanceof Error ? err.message : String(err)}`)
    return false
  }
}

// ---------------------------------------------------------------- 遮罩表单

function renderOverlay(): void {
  clear(overlayHost)
  const sheet = model.sheet
  if (!sheet) return
  const node =
    sheet.kind === 'add'
      ? sheetAdd(null)
      : sheet.kind === 'edit'
        ? sheetEdit(sheet.id)
        : sheet.kind === 'delete'
          ? sheetDelete(sheet.id)
          : sheet.kind === 'settings'
            ? sheetSettings()
            : sheetMaster()
  overlayHost.appendChild(el('div', { class: 'overlay scrim', onclick: (ev: MouseEvent) => { if (ev.target === ev.currentTarget) closeSheet() } }, node))
}

function closeSheet(): void {
  model.sheet = null
  renderOverlay()
}

function fields(entry: TotpEntry | null) {
  return {
    issuer: field('名称（如 GitHub）', entry?.issuer ?? '', { placeholder: 'GitHub' }),
    account: field('账号（可空）', entry?.accountName ?? '', { placeholder: 'you@example.com' }),
    secret: area(entry ? '密钥（Base32，留空=不改）' : '密钥或 otpauth:// 链接', entry ? entry.secretBase32 : '', {
      placeholder: 'otpauth://totp/GitHub:you@example.com?secret=...&issuer=GitHub\n或只填 GEZDGNBVGY3TQOJQ...',
      rows: entry ? '2' : '3',
    }),
    algo: select('算法', HOTP_ALGOS.map((a) => [a, a] as [string, string]), entry?.algo ?? 'SHA1'),
    digits: numberField('位数', entry?.digits ?? 6, MIN_DIGITS, MAX_DIGITS),
    period: numberField('周期（秒）', entry?.period ?? 30, 1, 3600),
    epoch: numberField('起点 T0（Unix 秒）', entry?.epoch ?? 0, -2_147_483_648, 2_147_483_647),
    note: field('备注（可空）', entry?.note ?? '', { placeholder: '什么时候换的、恢复码放在哪' }),
  }
}

type Field = { node: HTMLElement; input: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement; label: string }

function field(label: string, value: string, attrs: Record<string, unknown> = {}): Field {
  const input = el('input', { type: 'text', value, ...attrs }) as HTMLInputElement
  return { node: el('label', { class: 'field' }, el('span', {}, label), input), input, label }
}

function area(label: string, value: string, attrs: Record<string, unknown> = {}): Field {
  const input = el('textarea', { value, ...attrs }) as HTMLTextAreaElement
  return { node: el('label', { class: 'field' }, el('span', {}, label), input), input, label }
}

function numberField(label: string, value: number, min: number, max: number): Field {
  const input = el('input', { type: 'number', value: String(value), min: String(min), max: String(max), step: '1' }) as HTMLInputElement
  return { node: el('label', { class: 'field' }, el('span', {}, label), input), input, label }
}

function select(label: string, options: [string, string][], value: string): Field {
  const input = el(
    'select',
    {},
    ...options.map(([v, t]) => el('option', { value: v, selected: v === value }, t)),
  ) as HTMLSelectElement
  return { node: el('label', { class: 'field' }, el('span', {}, label), input), input, label }
}

function num(f: Field, fallback: number): number {
  const raw = (f.input as HTMLInputElement).value.trim()
  if (raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) ? Math.trunc(n) : NaN
}

function sheetAdd(entry: TotpEntry | null): HTMLElement {
  const f = fields(entry)
  const msg = el('p', { class: 'msg' })
  const preview = el('div', { class: 'preview', style: 'display:none' }, el('div', { class: 'code mono' }, ''), el('div', { class: 'cap' }, ''))
  const previewCode = preview.querySelector('.code') as HTMLElement
  const previewCap = preview.querySelector('.cap') as HTMLElement

  let timer: number | null = null
  const stopPreview = () => {
    if (timer !== null) window.clearInterval(timer)
    timer = null
  }

  const updatePreview = () => {
    const parsed = parseCredentialInput(f.secret.input.value, {
      issuer: f.issuer.input.value,
      accountName: f.account.input.value,
    })
    if (!parsed.ok) {
      preview.style.display = 'none'
      show(msg, 'err', parsed.error + (parsed.hint ? `\n${parsed.hint}` : ''))
      stopPreview()
      return
    }
    const useUri = /^otpauth:\/\//i.test(f.secret.input.value.trim())
    const algo = (useUri ? parsed.uri.algo : ((f.algo.input as HTMLSelectElement).value as HotpAlgo)) ?? 'SHA1'
    const digits = useUri ? parsed.uri.digits : num(f.digits, 6)
    const period = useUri ? parsed.uri.period : num(f.period, 30)
    const epoch = useUri ? parsed.uri.epoch : num(f.epoch, 0)
    void (async () => {
      const now = trustedNowMs(model.clock, Date.now())
      try {
        const code = await totp(parsed.uri.secret, now, { digits, algo, period, epoch })
        previewCode.textContent = groupCode(code)
        previewCap.textContent = `${algo} · ${digits} 位 · ${period}s · 剩 ${secondsRemaining(now, period, epoch)}s${useUri ? '（参数取自链接）' : ''}`
        preview.style.display = ''
        show(msg, parsed.uri.warnings.length ? 'warn' : 'ok', parsed.uri.warnings.join('\n') || '解析成功，上面就是当前这一格的码。')
      } catch (err) {
        preview.style.display = 'none'
        show(msg, 'err', err instanceof Error ? err.message : String(err))
      }
    })()
    if (timer === null) timer = window.setInterval(() => void updatePreview(), 1000)
  }

  f.secret.input.addEventListener('input', updatePreview)

  const submit = el('button', { class: 'btn primary', type: 'submit' }, entry ? '保存修改' : '加入保管库')

  const form = el(
    'form',
    {
      class: 'card',
      onsubmit: (ev: Event) => {
        ev.preventDefault()
        const parsed = parseCredentialInput(f.secret.input.value, {
          issuer: f.issuer.input.value,
          accountName: f.account.input.value,
        })
        if (!parsed.ok) return show(msg, 'err', parsed.error + (parsed.hint ? `\n${parsed.hint}` : ''))
        const useUri = /^otpauth:\/\//i.test(f.secret.input.value.trim())
        const algo = useUri ? parsed.uri.algo : ((f.algo.input as HTMLSelectElement).value as HotpAlgo)
        const digits = useUri ? parsed.uri.digits : num(f.digits, 6)
        const period = useUri ? parsed.uri.period : num(f.period, 30)
        const epoch = useUri ? parsed.uri.epoch : num(f.epoch, 0)
        if (!Number.isFinite(digits) || !Number.isFinite(period) || period <= 0) {
          return show(msg, 'err', '位数与周期都必须是有效数字。')
        }
        void (async () => {
          try {
            if (!model.payload) return
            const now = Date.now()
            if (entry) {
              // 编辑：密钥留空表示沿用原来的
              const secret = f.secret.input.value.trim() ? parsed.uri.secretBase32 : entry.secretBase32
              const updated: TotpEntry = {
                ...entry,
                issuer: f.issuer.input.value.trim(),
                accountName: f.account.input.value.trim(),
                secretBase32: secret,
                algo,
                digits,
                period,
                epoch,
                note: f.note.input.value.trim(),
                updatedAt: now,
              }
              const ok = await persist({ ...model.payload, entries: model.payload.entries.map((x) => (x.id === entry.id ? updated : x)) })
              if (ok) {
                stopPreview()
                closeSheet()
              }
            } else {
              const made = makeEntry({
                issuer: f.issuer.input.value.trim() || parsed.uri.issuer || '',
                accountName: f.account.input.value.trim() || parsed.uri.accountName,
                secretBase32: parsed.uri.secretBase32,
                algo,
                digits,
                period,
                epoch,
                note: f.note.input.value.trim(),
              }, now)
              const ok = await persist({ ...model.payload, entries: [...model.payload.entries, made] })
              if (ok) {
                stopPreview()
                closeSheet()
              }
            }
          } catch (err) {
            show(msg, 'err', err instanceof Error ? err.message : String(err))
          }
        })()
      },
      onreset: () => {
        stopPreview()
        closeSheet()
      },
    },
    el('h2', {}, entry ? '编辑条目' : '添加验证码'),
    preview,
    f.issuer.node,
    f.account.node,
    f.secret.node,
    el(
      'details',
      { class: 'adv' },
      el('summary', {}, '高级（算法 / 位数 / 周期 / 起点）'),
      f.algo.node,
      el('div', { class: 'row' }, f.digits.node, f.period.node),
      f.epoch.node,
      el('p', { class: 'hint' }, '粘贴 otpauth:// 链接时这些参数以链接为准。绝大多数站点是 SHA1 / 6 位 / 30 秒。'),
    ),
    f.note.node,
    msg,
    el('div', { class: 'actions' }, el('button', { class: 'btn', type: 'reset' }, '取消'), submit),
  )
  setTimeout(() => (entry ? f.issuer.input : f.secret.input).focus(), 40)
  return form
}

function sheetEdit(id: string): HTMLElement {
  const entry = model.payload?.entries.find((e) => e.id === id) ?? null
  if (!entry) return el('div', { class: 'card' }, el('p', {}, '这条已经不在了。'))
  const form = sheetAdd(entry)
  const row = el(
    'div',
    { class: 'actions' },
    el(
      'button',
      {
        class: 'btn',
        type: 'button',
        onclick: () => {
          void (async () => {
            if (!model.payload) return
            const next = {
              ...model.payload,
              entries: model.payload.entries.map((x) => (x.id === id ? { ...x, pinned: !x.pinned, updatedAt: Date.now() } : x)),
            }
            const ok = await persist(next)
            if (ok) {
              closeSheet()
              model.sheet = { kind: 'edit', id }
              renderOverlay()
            }
          })()
        },
      },
      entry.pinned ? '取消置顶' : '★ 置顶',
    ),
    el(
      'button',
      {
        class: 'btn danger',
        type: 'button',
        onclick: () => {
          closeSheet()
          model.sheet = { kind: 'delete', id }
          renderOverlay()
        },
      },
      '删除…',
    ),
  )
  form.appendChild(row)
  return form
}

function sheetDelete(id: string): HTMLElement {
  const entry = model.payload?.entries.find((e) => e.id === id)
  const name = entry ? entry.issuer || entry.accountName || '未命名' : '这条'
  return el(
    'div',
    { class: 'card' },
    el('h2', {}, `删除「${name}」？`),
    el('p', { class: 'hint' }, '删除只影响本地库。若那个站点还开着双重认证，你得在它那边关掉或重新绑定，否则下次登录会要一个你已经没有的码。'),
    el(
      'div',
      { class: 'actions' },
      el('button', { class: 'btn', type: 'button', onclick: () => closeSheet() }, '留着'),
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
              if (ok) closeSheet()
            })(),
        },
        '删除',
      ),
    ),
  )
}

function sheetSettings(): HTMLElement {
  const s = model.payload?.settings ?? DEFAULT_SETTINGS
  const autoLock = select(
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
  const clip = select(
    '剪贴板自动清除',
    [
      ['0', '不清除'],
      ['15000', '15 秒'],
      ['30000', '30 秒'],
      ['60000', '60 秒'],
    ],
    String(s.clipboardClearMs),
  )
  const theme = select(
    '外观',
    [
      ['system', '跟随系统'],
      ['light', '浅色'],
      ['dark', '深色'],
    ],
    s.theme,
  )
  const blur = checkbox('窗口失焦立即上锁', s.lockOnBlur)
  const sntp = checkbox('启用 SNTP 校时（本程序唯一的外联）', s.sntpEnabled)
  const servers = field('NTP 服务器（逗号分隔，按顺序试）', s.sntpServers.join(', '))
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
          if (sntp.input.checked && list.length === 0) return show(msg, 'err', '勾了 SNTP 校时就得至少给一台服务器。')
          const next: VaultSettings = {
            autoLockSeconds: Number((autoLock.input as HTMLSelectElement).value),
            lockOnBlur: !!blur.input.checked,
            sntpEnabled: !!sntp.input.checked,
            sntpServers: list,
            theme: (theme.input as HTMLSelectElement).value as VaultSettings['theme'],
            clipboardClearMs: Number((clip.input as HTMLSelectElement).value),
          }
          const ok = await persist({ ...model.payload, settings: next })
          if (ok) show(msg, 'ok', '已保存。')
        })(),
    },
    '保存设置',
  )

  const pathNode = el('p', { class: 'footnote' }, '正在查询库文件位置…')
  void platform.vaultPath().then((p) => {
    pathNode.textContent = p ? `库文件：${p}` : '浏览器模式：没有落盘文件'
  })

  return el(
    'div',
    { class: 'card' },
    el('h2', {}, '设置'),
    autoLock.node,
    blur.node,
    clip.node,
    theme.node,
    sntp.node,
    servers.node,
    msg,
    el('div', { class: 'actions' }, save, el('button', { class: 'btn', type: 'button', onclick: () => { closeSheet(); model.sheet = { kind: 'master' }; renderOverlay() } }, '改主口令…')),
    el('p', { class: 'hint', style: 'margin-top:12px' }, `时基：${platform.clock.label}`),
    pathNode,
    el('p', { class: 'hint' }, 'v1 有意没有导入导出与云同步：条目只能一条条录进来。'),
    el('div', { class: 'actions' }, el('button', { class: 'btn', type: 'button', onclick: () => closeSheet() }, '关闭')),
  )
}

function checkbox(label: string, checked: boolean): { node: HTMLElement; input: HTMLInputElement } {
  const input = el('input', { type: 'checkbox', ...(checked ? { checked: true } : {}) }) as HTMLInputElement
  return { node: el('label', { class: 'field', style: 'display:flex;gap:8px;align-items:center' }, input, el('span', {}, label)), input }
}

function sheetMaster(): HTMLElement {
  const oldF = el('input', { type: 'password', autocomplete: 'current-password' }) as HTMLInputElement
  const newF = el('input', { type: 'password', autocomplete: 'new-password' }) as HTMLInputElement
  const confirmF = el('input', { type: 'password', autocomplete: 'new-password' }) as HTMLInputElement
  const msg = el('p', { class: 'msg' })
  const btn = el('button', { class: 'btn primary', type: 'button' }, '换口令并重新加密')
  btn.addEventListener('click', () =>
    void (async () => {
      if (newF.value.length < 8) return show(msg, 'err', '新口令太短。')
      if (newF.value !== confirmF.value) return show(msg, 'err', '两次新口令不一致。')
      btn.textContent = '正在重新派生…'
      try {
        await platform.vault.changeMaster(oldF.value, newF.value)
        oldF.value = newF.value = confirmF.value = ''
        show(msg, 'ok', '已换。旧库文件被就地覆盖（上一版留在 vault.lotp.bak）。')
        btn.textContent = '换口令并重新加密'
      } catch (err) {
        btn.textContent = '换口令并重新加密'
        show(msg, 'err', describeUnlockError(err))
      }
    })(),
  )
  return el(
    'div',
    { class: 'card' },
    el('h2', {}, '更换主口令'),
    el('p', { class: 'hint' }, '换口令会用新 salt 重新派生并整体重加密；中途断电也不会留下半个库。'),
    el('label', { class: 'field' }, el('span', {}, '当前口令'), oldF),
    el('label', { class: 'field' }, el('span', {}, '新口令'), newF),
    el('label', { class: 'field' }, el('span', {}, '确认新口令'), confirmF),
    msg,
    el('div', { class: 'actions' }, el('button', { class: 'btn', type: 'button', onclick: () => closeSheet() }, '取消'), btn),
  )
}

function show(node: HTMLElement, kind: 'ok' | 'err' | 'warn', text: string): void {
  node.className = `msg ${kind}`
  node.textContent = text
}

// ---------------------------------------------------------------- 时钟 UI

function clockParts(where: 'list' | 'locked'): Node[] {
  const wall = Date.now()
  const st = describeClock(model.clock, wall)
  const parts: Node[] = []
  const ago = hoursSinceCalibration(model.clock, wall)

  if (where === 'locked') {
    parts.push(el('div', { class: 'hint' }, st.level === 'ok' ? '时基正常' : st.message))
    return parts
  }

  const text =
    model.calib === 'running'
      ? '正在对表…'
      : model.calib === 'failed' && model.calibError
        ? `对表失败：${model.calibError}（${st.message}）`
        : st.level === 'ok'
          ? `时基正常 · 偏差 ${formatSkew(st.skewMs)}${ago === null ? '' : ` · ${formatCalibratedAgo(model.clock, wall)}`}`
          : st.message

  const bar = el(
    'span',
    { style: 'min-width:0;flex:1' },
    text,
  )
  parts.push(bar)

  const btn = el(
    'button',
    {
      type: 'button',
      onclick: () => void calibrate('manual'),
    },
    model.calib === 'running' ? '对表中…' : st.stale || st.level !== 'ok' ? '立即对表' : '重新对表',
  )
  parts.push(btn)

  if (st.level !== 'ok' || st.stale) {
    parts.push(
      el(
        'button',
        {
          type: 'button',
          title: '没有网络时手动把时基往回拨 1 秒',
          onclick: () => void nudge(-1000),
        },
        '−1s',
      ),
      el(
        'button',
        {
          type: 'button',
          title: '没有网络时手动把时基往前拨 1 秒',
          onclick: () => void nudge(1000),
        },
        '+1s',
      ),
    )
  }
  return parts
}

async function nudge(deltaMs: number): Promise<void> {
  model.clock = adjustManual(model.clock, deltaMs)
  await platform.clock.save(model.clock)
  model.codes.clear()
  render()
}

let calibrating = false

async function calibrate(reason: 'auto' | 'manual'): Promise<void> {
  if (calibrating) return
  if (!platform.clock.available) {
    if (reason === 'manual') flash('warn', '当前环境没有校时通道：请用桌面版，或用 −1s/+1s 手动微调。')
    return
  }
  const s = model.payload?.settings ?? DEFAULT_SETTINGS
  if (!s.sntpEnabled) {
    if (reason === 'manual') flash('warn', '你在设置里关掉了 SNTP 校时。')
    return
  }
  calibrating = true
  model.calib = 'running'
  model.calibError = null
  render()
  try {
    const p: ProbeResult = await platform.clock.probe(s.sntpServers, 3000)
    model.clock = applyProbe(model.clock, p)
    await platform.clock.save(model.clock)
    model.calib = 'done'
    model.codes.clear()
    const st = describeClock(model.clock, Date.now())
    flash(st.level === 'ok' ? 'ok' : 'warn', `已对表：偏差 ${formatSkew(st.skewMs)} · RTT ${p.rttMs}ms · ${p.server}`)
  } catch (err) {
    model.calib = 'failed'
    model.calibError = err instanceof Error ? err.message : String(err)
    render()
  } finally {
    calibrating = false
  }
}

// ---------------------------------------------------------------- 上锁 / 事件

async function doLock(): Promise<void> {
  if (model.view !== 'list') return
  try {
    await platform.vault.lock()
  } catch {
    /* 已经锁了或后端不可用：前端状态照清 */
  }
  model.payload = null
  model.codes.clear()
  model.sheet = null
  model.notice = null
  model.query = ''
  model.unlockError = null
  model.view = 'locked'
  render()
}

function startLoops(): void {
  // 出码与环：200ms 一次，够平滑也不空转
  window.setInterval(() => void tick(), 200)
  // 自动上锁检查
  window.setInterval(() => {
    if (model.view !== 'list' || !model.payload) return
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
    if (model.payload?.settings.lockOnBlur) void doLock()
  })

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      if (model.payload?.settings.lockOnBlur) void doLock()
    } else {
      // 从睡眠/切回来：墙钟可能已经飘了一个量级，立刻重新对表
      mark()
      if (model.payload) void calibrate('auto')
    }
  })

  window.addEventListener('keydown', (ev: KeyboardEvent) => {
    if (ev.key === 'Escape' && model.sheet) {
      closeSheet()
      return
    }
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'l') {
      ev.preventDefault()
      void doLock()
      return
    }
    if (ev.key === '/' && model.view === 'list' && !(ev.target instanceof HTMLInputElement) && !(ev.target instanceof HTMLTextAreaElement)) {
      ev.preventDefault()
      document.querySelector<HTMLInputElement>('input[type=search]')?.focus()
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

let firstPaint = true

async function tick(): Promise<void> {
  if (model.view !== 'list') {
    if (firstPaint) return
    return
  }
  await refreshCodes()
  // 状态条里的「剩 N 秒」与陈旧度会随时间变，1 秒刷一次条就够了
  const barHost = root.querySelector<HTMLElement>('.clock-bar')
  if (barHost && !calibrating) {
    const st = describeClock(model.clock, Date.now())
    barHost.dataset.level = st.level === 'ok' && !st.stale ? 'ok' : st.stale ? 'warn' : st.level
    clear(barHost)
    addKids(barHost, clockParts('list'))
  }
}

async function boot(): Promise<void> {
  render()
  try {
    const [status, label] = await Promise.all([platform.vault.status(), platform.kdfLabel()])
    kdfText = label
    model.clock = await platform.clock.load()
    // 上一次失败留下的提示必须在这里清掉：否则「打不开保管库」会跟着重新载入
    // 一直挂在已经正常的列表上。
    model.unlockError = null
    model.notice = null
    const state = status.state ?? (status.exists ? 'locked' : 'absent')
    if (state === 'absent') {
      model.view = 'setup'
    } else if (state === 'unlocked') {
      // Rust 进程还活着、密钥还在内存里（例如网页被重新加载）：直接进列表，
      // 不要假装锁上了让用户再输一次口令。
      model.payload = await platform.vault.read()
      model.view = 'list'
    } else {
      model.view = 'locked'
    }
  } catch (err) {
    model.view = 'locked'
    model.unlockError = `打不开保管库：${err instanceof Error ? err.message : String(err)}`
  }
  firstPaint = false
  startLoops()
  render()
}

void boot()
