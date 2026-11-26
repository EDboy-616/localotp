/**
 * 在调用方已隔离的 Tauri debug 真窗口上回归快照恢复。
 * node tools/ux-check.mjs <prepare|empty|existing|reopen-empty|reopen-existing> <CDP port> <本轮临时根>
 * 临时根用 %TEMP%/localotp-ux-check-<随机值>。依次开三个空实例，库目录为根下同名 phase，
 * WebView2 也用各自的临时 profile；每阶段退出自己的实例后再启动下一阶段。
 * 仅通过该窗口的 CDP 操作；文件选择注入公开测试快照，保管库使用真实 Rust 后端。
 * 种子出处：RFC 6238 附录 B（SHA-1）。所有口令、账号和恢复码仅作一次性测试。
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { isDeepStrictEqual } from 'node:util'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'

const [stage, port, rootArg] = process.argv.slice(2)
if (!['prepare', 'empty', 'existing', 'reopen-empty', 'reopen-existing'].includes(stage) || !/^\d{1,5}$/.test(port) || !rootArg) {
  throw Error('用法：node tools/ux-check.mjs <prepare|empty|existing|reopen-empty|reopen-existing> <CDP port> <本轮临时根>')
}
const reopen = stage.startsWith('reopen-')
const phase = stage.replace(/^reopen-/, '')
const root = realpathSync(rootArg)
if (dirname(root) !== realpathSync(tmpdir()) || !/^localotp-ux-check-[\w-]+$/.test(basename(root))) {
  throw Error('需要本轮专属临时根')
}
const vaultDir = join(root, phase)
const vault = join(vaultDir, 'vault.lotp')
const bak = vault + '.bak'
const localRecovery = join(vaultDir, 'vault.recovery.lotp')
if (realpathSync(vaultDir) !== vaultDir || (reopen
  ? !existsSync(vault) || realpathSync(vault) !== vault
  : existsSync(vault) || existsSync(bak) || existsSync(localRecovery))) throw Error('本阶段的专属库目录状态不符')
const snapshotPass = 'UX-public-snapshot-pass'
const localPass = 'UX-public-local-pass'
const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const recovery = 'demo-a\ndemo-b'
const portable = join(root, 'prepare', 'public-portable.lotp')
const json = JSON.stringify
const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) })).json()
const pages = targets.filter(t => t.type === 'page' && /^http:\/\/(localhost|127\.0\.0\.1):5173\/$/.test(t.url))
if (pages.length !== 1) throw Error('需要一个已就绪的本地开发窗口')
const ws = new WebSocket(pages[0].webSocketDebuggerUrl)
await once(ws, 'open', { signal: AbortSignal.timeout(5000) })
let nextId = 0
async function cdp(method, params = {}) {
  const id = ++nextId
  const reply = new Promise((accept, reject) => {
    const timer = setTimeout(() => { ws.removeEventListener('message', onMessage); reject(Error(`${method} 超时`)) }, 30_000)
    function onMessage(event) {
      const message = JSON.parse(event.data)
      if (message.id !== id) return
      clearTimeout(timer)
      ws.removeEventListener('message', onMessage)
      if (message.error) reject(Error(`${method} 未成功`))
      else accept(message.result)
    }
    ws.addEventListener('message', onMessage)
  })
  ws.send(json({ id, method, params }))
  return reply
}
async function evaluate(expression) {
  const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  if (result.exceptionDetails) throw Error('页面操作失败；未输出表达式或字段内容')
  return result.result.value
}
function check(label, success) {
  if (!success) throw Error(label)
  console.log('✓', label)
}
async function wait(condition, label) {
  const until = Date.now() + 18_000
  while (Date.now() < until) {
    if (await evaluate(condition)) return
    await delay(100)
  }
  throw Error(label)
}
const query = selector => `document.querySelector(${json(selector)})`
const click = selector => evaluate(`${query(selector)}.click()`)
const show = (selector, label) => wait(`${query(selector)}?.getClientRects().length > 0`, label)
const command = (name, args = {}) => evaluate(`window.__TAURI_INTERNALS__.invoke(${json(name)}, ${json(args)})`)
async function fill(selector, value, index = 0) {
  await evaluate(`(() => {const field = document.querySelectorAll(${json(selector)})[${index}]; field.value = ${json(value)}; field.dispatchEvent(new Event('input', {bubbles:true}))})()`)
}
async function prepare() {
  await click('#btn-add-empty')
  await show('.dialog textarea', '录入未打开')
  check('录入只展开基本字段并提供直接导入入口', await evaluate(`(() => {
    const dialog = document.querySelector('.dialog')
    const extras = dialog.querySelector('#account-optional')
    const submit = dialog.querySelector('button[type=submit]')
    return dialog.querySelectorAll('details').length === 1 && extras?.open === false
      && dialog.querySelector('#btn-account-import')?.getClientRects().length > 0
      && submit?.textContent.trim() === '保存账号'
  })()`))
  await click('#btn-account-import')
  await wait("document.querySelectorAll('.dialog .opt').length === 2 && !!document.getElementById('btn-import-file') && !!document.getElementById('btn-import-paste')", '直接导入入口未打开选择器')
  await dismiss()
  await click('#btn-add-empty')
  await show('.dialog textarea', '重新打开录入失败')
  await fill('.dialog input[type=text]', 'UX public snapshot')
  await fill('.dialog textarea', seed)
  await click('#account-optional summary')
  await fill('.dialog textarea', recovery, 1)
  await evaluate("document.querySelector('.dialog form').requestSubmit()")
  await show('article.entry', '首次保存未完成')
  await wait("!document.querySelector('.dialog')", '录入未关闭')
  check('首次保存使用设备保护', (await command('vault_status')).protection === 'device')
  check('首次保存自动生成当前库的加密副本', existsSync(localRecovery) && readFileSync(localRecovery).equals(readFileSync(vault)))
  const payload = JSON.parse(await command('vault_read'))
  check('来源库含一个公开示例条目和恢复码', payload.entries.length === 1 && payload.entries[0].recoveryCodes === recovery)
  // 专门设置与两种目标均不同的值，才能检出整份 settings 被意外导入。
  payload.settings.theme = 'dark'
  payload.settings.clipboardClearMs = 22_000
  payload.accountDraft = { issuer: 'UX source draft', accountName: '', secret: '', recoveryCodes: '' }
  await command('vault_write', { payload: json(payload) })
  check('来源库已真实加密落盘', existsSync(vault))
  await openBackup()
  // 仅把系统保存框的输出定向到本轮临时目录，快照仍由 UI 指定口令并经 Rust 加密。
  await evaluate(`window.showSaveFilePicker = async () => ({createWritable: async () => ({
    write: async blob => { window.__uxPortable = Array.from(new Uint8Array(await blob.arrayBuffer())) },
    close: async () => {}
  })}); true`)
  await click('#btn-export-snapshot')
  await show('#snapshot-password-form', '设备模式未要求单独备份口令')
  await fill('#snapshot-password-form input[type=password]', snapshotPass)
  await fill('#snapshot-password-form input[type=password]', snapshotPass, 1)
  await evaluate("document.querySelector('#snapshot-password-form').requestSubmit()")
  await wait("window.__uxPortable?.length && !document.querySelector('#snapshot-password-form')", '快照导出未完成')
  const bytes = Buffer.from(await evaluate('window.__uxPortable'))
  writeFileSync(portable, bytes, { flag: 'wx' })
  check('导出得到独立于本机库的便携密文', !bytes.equals(readFileSync(vault)))
}
async function openBackup() {
  await click('#btn-settings')
  await show('#btn-settings-backup', '未显示备份入口')
  check('设置无全局保存按钮，备份可以直接打开', await evaluate("![...document.querySelectorAll('.dialog button')].some(button => button.textContent.trim() === '保存设置')"))
  await click('#btn-settings-backup')
  await show('#btn-restore-snapshot', '备份中心未显示恢复入口')
  check('备份页默认折叠低频选项', await evaluate("document.getElementById('backup-more-options')?.open === false"))
}
async function choose(selector, bytes) {
  // 代替 OS 选框选中 fixture，产品的 change、校验、确认与 IPC 写入仍执行。
  await evaluate(`(() => {
    const original = HTMLInputElement.prototype.click
    HTMLInputElement.prototype.click = function () {
      if (this.type !== 'file') return original.call(this)
      const dt = new DataTransfer()
      dt.items.add(new File([Uint8Array.from(atob(${json(bytes.toString('base64'))}), c => c.charCodeAt(0))], 'public-snapshot.lotp'))
      this.files = dt.files
      this.dispatchEvent(new Event('change', {bubbles:true}))
    }
    try { ${query(selector)}.click() } finally { HTMLInputElement.prototype.click = original }
  })()`)
  await show('#restore-snapshot-form', '未显示恢复确认')
}
async function submit(pass) {
  await fill('#restore-snapshot-form input[type=password]', pass)
  await evaluate("document.querySelector('#restore-snapshot-form').requestSubmit()")
}
async function dismiss() {
  await click('.dialog button[aria-label="关闭"]')
  await wait("!document.querySelector('#restore-snapshot-form')", '取消未关闭')
}
async function unlock(pass) {
  await show('#lk-pw', '未显示锁屏')
  await fill('#lk-pw', pass)
  await evaluate("document.querySelector('#lk-pw').form.requestSubmit()")
  await show('article.entry', '口令未能解锁')
}
async function checkMore() {
  try {
    for (const [width, height] of [[1040, 820], [720, 560]]) {
      await cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
      check(`宽 ${width} 时更多按钮及图形可见`, await evaluate(`(() => {
        const button = document.querySelector('.more-btn')
        const use = button?.querySelector('svg use')
        const b = button?.getBoundingClientRect()
        const graphic = use?.getBBox()
        return !!(b && b.width > 0 && b.height > 0 && b.left >= 0 && b.right <= innerWidth
          && use.getAttribute('href') === '#i-more' && graphic?.width > 0 && graphic.height > 0
          && button.checkVisibility({opacityProperty:true, visibilityProperty:true}))
      })()`))
      await evaluate("document.querySelector('.more-btn').focus()")
      for (const key of ['ArrowDown', 'Escape']) {
        await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key })
        await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code: key })
        const expected = key === 'ArrowDown'
          ? "document.activeElement.matches('[role=menuitem][data-action=entry-edit]') && [...document.querySelectorAll('.entry-menu:not([hidden]) [role=menuitem]')].map(node=>node.dataset.action).join(',')==='entry-edit,entry-delete'"
          : "document.activeElement.matches('.more-btn') && document.querySelector('[role=menu]').hidden"
        check(`宽 ${width} 时更多菜单响应 ${key}`, await evaluate(expected))
      }
    }
  } finally {
    await cdp('Emulation.clearDeviceMetricsOverride')
  }
}
async function verifyReopen() {
  const existing = phase === 'existing'
  if (existing) await unlock(localPass)
  await show('article.entry', '重启后没有打开保管库')
  await show('.dialog[aria-label="添加账号"]', '重启后没有打开未完成的草稿')
  check('重启恢复正确的未提交草稿', await evaluate(`${query('.dialog input[type=text]')}.value === ${json(existing ? 'UX local draft' : 'UX source draft')}`))
  check('重启后仍使用目标库的保护方式', (await command('vault_status')).protection === (existing ? 'password' : 'device'))
  const restored = JSON.parse(await command('vault_read'))
  check('重新启动后条目与恢复码正确', restored.entries.length === 1 && restored.entries[0].issuer === 'UX public snapshot' && restored.entries[0].recoveryCodes === recovery)
  const expected = await evaluate("(async () => (await import('/src/core/schema.ts')).DEFAULT_SETTINGS)()")
  if (existing) Object.assign(expected, { theme: 'system', lockOnBlur: false, sntpEnabled: false })
  check('重新启动后保留正确设置和备份状态', isDeepStrictEqual(restored.settings, expected) && existsSync(bak) === existing)
  check('重新启动后可用本机备份', (await command('vault_status')).local_backup_state === 'current')
}
async function restore() {
  if (realpathSync(portable) !== portable) throw Error('来源必须是本轮导出的便携快照')
  const bytes = readFileSync(portable)
  const existing = phase === 'existing'
  let before, localSettings
  if (existing) {
    const fixture = await evaluate(`(async () => {
      const {createEmptyPayload, makeEntry} = await import('/src/core/schema.ts')
      const p = createEmptyPayload()
      p.settings.theme = 'system'
      p.settings.lockOnBlur = false
      p.settings.sntpEnabled = false
      p.accountDraft = { issuer: 'UX local draft', accountName: '', secret: '', recoveryCodes: '' }
      p.entries = ['1','2'].map(n => makeEntry({issuer:'UX local '+n, secretBase32:${json(seed)}}))
      return p
    })()`)
    localSettings = fixture.settings
    await command('vault_init', { master: localPass, payload: json(fixture) })
    await command('vault_lock')
    await cdp('Page.reload')
    await unlock(localPass)
    await show('.dialog[aria-label="添加账号"]', '未载入已有库草稿')
    await click('.dialog-head button[aria-label="关闭"]')
    await wait("!document.querySelector('.dialog')", '未关闭草稿')
    before = readFileSync(vault)
    await openBackup()
  } else {
    await show('#btn-restore-empty', '空库首屏缺少恢复入口')
    await openBackup()
    await click('#btn-back-entries')
    await show('#btn-restore-empty', '返回后首屏缺少恢复入口')
  }
  const selector = existing ? '#btn-restore-snapshot' : '#btn-restore-empty'
  const unchanged = () => existing ? readFileSync(vault).equals(before) && !existsSync(bak) : !existsSync(vault) && !existsSync(bak)
  await choose(selector, bytes)
  const warning = await evaluate("document.querySelector('.dialog').innerText")
  check('确认说明与目标库匹配', existing ? /2\s*[条枚个]/.test(warning) && warning.includes('.bak') && warning.includes('当前主口令')
    : warning.includes('加密保存在本机') && !warning.includes('.bak'))
  await dismiss()
  check('取消未改变目标库', unchanged())
  for (const [label, file, pass] of [['错口令', bytes, 'deliberately-wrong'], ['损坏快照', bytes.subarray(0, 12), snapshotPass]]) {
    await choose(selector, file)
    await submit(pass)
    await show('#restore-snapshot-form .msg.err', label + '没有给出错误')
    check(label + '未改变目标库', unchanged())
    await dismiss()
  }
  await choose(selector, bytes)
  await submit(snapshotPass)
  await wait("document.getElementById('view-main')?.hidden === false && !document.querySelector('#restore-snapshot-form') && document.querySelectorAll('article.entry').length === 1", '未完成恢复并返回列表')
  const successText = await evaluate("document.querySelector('.toast')?.innerText ?? ''")
  if (!existing) check('新库成功提示未声称产生 .bak', successText.includes('恢复') && !successText.includes('.bak'))
  check('备份文件行为符合目标库', existing ? existsSync(bak) && readFileSync(bak).equals(before) : !existsSync(bak))
  check('还原后自动备份更新', existsSync(localRecovery) && readFileSync(localRecovery).equals(readFileSync(vault)))
  if (existing) {
    await click('#btn-settings')
    await click('#settings-lock-options summary')
    await click('#btn-lock')
    await show('#lk-pw', '未显示锁屏')
    await fill('#lk-pw', snapshotPass)
    await evaluate("document.querySelector('#lk-pw').form.requestSubmit()")
    await wait("document.querySelector('#lk-err')?.textContent.length > 0", '快照口令不应解开已有库')
    await unlock(localPass)
    await show('.dialog[aria-label="添加账号"]', '重新解锁后未载入本地草稿')
    await click('.dialog-head button[aria-label="关闭"]')
    await wait("!document.querySelector('.dialog')", '未关闭已有库草稿')
  }
  const restored = JSON.parse(await command('vault_read'))
  check('目标库保留正确的未提交草稿', restored.accountDraft?.issuer === (existing ? 'UX local draft' : 'UX source draft'))
  check('条目与恢复码持久化', restored.entries.length === 1 && restored.entries[0].issuer === 'UX public snapshot' && restored.entries[0].recoveryCodes === recovery)
  const expected = existing ? localSettings : await evaluate("(async () => (await import('/src/core/schema.ts')).DEFAULT_SETTINGS)()")
  check('恢复后的全部本机设置符合预期', isDeepStrictEqual(restored.settings, expected))
  await checkMore()
}
try {
  const actual = resolve(await command('vault_path'))
  if (actual.toLowerCase() !== vault.toLowerCase()) throw Error('CDP 实例与专属临时库不匹配')
  if (reopen) await verifyReopen()
  else {
    await show('#btn-add-empty', '需要全新空库窗口')
    if (phase === 'prepare') await prepare()
    else await restore()
  }
  console.log(stage + ' 通过')
} finally {
  ws.close()
}
