<#
  UI 截图套件：用 CDP + 临时库把关键界面拍成 PNG，
  供人工视觉评审与像素断言（empty-light.png 的 (10,10) 应为 251,250,247 = --bg #fbfaf7；
  系统深色模式下未解锁仍必须是浅色 —— 首帧主题由 index.html 的 data-theme="light" 钉住）。

  覆盖面（≥5 张，全部落在 .zcode/artifacts/ui/）：
    empty-light.png        空库首屏（可添加首条、从快照恢复）
    add-recovery-hint.png  填写服务名称后的恢复码提醒（密钥与恢复码栏均为空）
    empty-390x844.png      窄屏下的首次添加与恢复入口
    add-390x640.png        窄屏默认只展开名称和设置密钥
    enable-app-lock.png    在设置中主动开启应用锁的口令表单（未输入口令）
    entries-light.png      一条 RFC 演示条目（无详情遮挡，产品默认 720×760）
    entries-1040x820.png   1040×820 单个账号时占满列表宽度（43px 码字）
    entries-demo-1440x900.png  四个公开演示账号的宽屏双列
    entries-demo-390x844.png   四个公开演示账号的窄屏单列
    edit-light.png         统一编辑界面（名称和已有账号标识）
    edit-options-light.png 编辑界面的更多选项
    entries-wide-light.png 保存编辑后的单账号宽窗界面
    entries-390x844.png    390px 单列条目和顶部操作
    settings-light.png     设置面板（高级设置默认收起）
    settings-720x560.png   短窗口下常用设置与关闭入口
    backup-light.png       备份页（本机备份状态、导出和恢复入口）
    locked-light.png       锁定屏（诊断行默认折叠，不露绝对路径）
    locked-error.png       锁定屏错误态（role=alert 错误行）
    import-light.png       导入选择器（文件和粘贴两个入口）
    stress-360x460.png     360×460 窄视口压力图 —— 刻意低于产品 minWidth=720（真窗口
                           到不了这个宽度），只看顶栏会不会重叠，不代表任何真实窗口

  主口令是一次性字符串（仅存在于临时目录的临时库里），跑完连临时目录一起删。

  ⚠ 运行纪律：外部统一串行跑（同一时刻只许一个 localotp 实例，多个 CDP 实例会互相
  抢 dev server 与临时目录）。脚本检查空库入口、录入和设置折叠、响应式账号布局与倒计时、
  置顶原位更新与页面焦点。它会：
    · 预检：已有 localotp 进程或 CDP 端口被占 → 立刻非零退出，不动任何状态；
    · dev server 已在听就复用（reused，只收自己拉起的 devOwned 进程树）；
    · 自拉 debug exe 带 LOCALOTP_VAULT_DIR=<临时目录>（只有 debug 构建认），跑完全收。

  用法： pwsh -NoProfile -File tools/ui-shots.ps1 [-Port 9224] [-OutDir <dir>] [-Width 720] [-Height 760]
#>
param(
  [int]$Port = 9224,
  [string]$VaultDir = (Join-Path $env:TEMP 'lotp-ui-shots'),
  [string]$OutDir = (Join-Path $PSScriptRoot '..\.zcode\artifacts\ui'),
  [int]$Width = 720,
  [int]$Height = 760
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'window-fixtures.ps1')
$script:ws = $null
$script:id = 0
$script:launched = $null
$root = (Resolve-Path "$PSScriptRoot\..").Path

# ---------------------------------------------------------------- 启动预检（本轮脚本安全收口的同款纪律）

# ① 已有 localotp 进程：截图必须跑在自己的实例上（自己的临时库 + 自己的 CDP 端口），
#    复用别人的实例会拍到别人的库状态、还可能在收尾时误杀别人的窗口。
$existing = Get-Process localotp -ErrorAction SilentlyContinue
if ($existing) {
  Write-Output "✗ 已有 localotp 进程在跑（pid $($existing.Id -join ',')）——截图要独占实例，先关掉再跑。"
  exit 2
}
# ② CDP 端口必须空闲：端口被占说明另一个调试实例在听，连上去拍到的是别人的页面。
$portBusy = $false
try {
  $null = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2
  $portBusy = $true
} catch { }
if ($portBusy) {
  Write-Output "✗ CDP 端口 $Port 已被占用 —— 换 -Port 或先停掉占用者。"
  exit 2
}

# ---------------------------------------------------------------- CDP 通路（与 smoke/tray-check 同款）

function Try-Connect {
  try {
    $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list" -TimeoutSec 3
    $page = $targets | Where-Object { $_.type -eq 'page' -and $_.url -like '*5173*' } | Select-Object -First 1
    if (-not $page) { return $false }
    $script:ws = New-Object System.Net.WebSockets.ClientWebSocket
    $script:ws.ConnectAsync([Uri]$page.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait()
    return $true
  } catch { return $false }
}

function Launch-DevExe {
  $exe = Join-Path $root 'src-tauri\target\debug\localotp.exe'
  if (-not (Test-Path $exe)) { throw "找不到 $exe（先跑一次 pnpm tauri dev 让 debug 产物存在）" }
  $env:LOCALOTP_VAULT_DIR = $VaultDir
  $env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $VaultDir 'webview-test'
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$Port"
  $script:launched = Start-Process -FilePath $exe -PassThru
  Write-Output "自己拉起 localotp.exe (pid $($script:launched.Id))，库目录 $VaultDir"
}

# dev server 自举：与 tools/io-check.ps1 / tools/smoke.ps1 / tools/tray-check.ps1 同款——
# 已在听复用（不动不收），没在听自己拉 pnpm dev（devOwned，跑完收进程树）。
$script:devProc = $null
$script:devOwned = $false

function Test-DevUrlUp {
  param([int]$DevPort)
  try {
    $r = Invoke-WebRequest -Uri "http://127.0.0.1:$DevPort/" -UseBasicParsing -TimeoutSec 2
    return ($r.StatusCode -ge 200 -and $r.StatusCode -lt 500)
  } catch { return $false }
}

function Ensure-DevServer {
  $conf = Get-Content (Join-Path $root 'src-tauri\tauri.conf.json') -Raw | ConvertFrom-Json
  $devPort = if ($conf.build.devUrl -match ':(\d+)') { [int]$Matches[1] }
             else { throw "tauri.conf.json 的 build.devUrl（$($conf.build.devUrl)）不含端口号，无法探测 dev server" }
  if (Test-DevUrlUp $devPort) {
    Write-Output "dev server 已在 http://127.0.0.1:$devPort/ 就绪（reused，不另起）"
    return
  }
  $devLog = Join-Path $env:TEMP 'lotp-ui-shots-dev.log'
  $script:devProc = Start-Process -FilePath 'cmd.exe' -ArgumentList '/c', 'pnpm dev' `
    -WorkingDirectory $root -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput $devLog -RedirectStandardError "$devLog.err"
  $script:devOwned = $true
  Write-Output "自己拉起 dev server (pid $($script:devProc.Id))，日志 $devLog"
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Seconds 1
    if (Test-DevUrlUp $devPort) { Write-Output "dev server 就绪（http://127.0.0.1:$devPort/）"; return }
    if ($script:devProc.HasExited) {
      throw "pnpm dev 启动即退出（日志 $devLog.err：$([string](Get-Content "$devLog.err" -Raw -ErrorAction SilentlyContinue))）"
    }
  }
  if (-not $script:devProc.HasExited) { & taskkill /T /F /PID $script:devProc.Id 2>&1 | Out-Null }
  throw "devUrl 端口 $devPort 等 60s 仍未就绪（自己拉的 dev server 已收掉）"
}

function Connect {
  Ensure-DevServer
  for ($i = 0; $i -lt 4; $i++) { if (Try-Connect) { return }; Start-Sleep -Milliseconds 400 }
  Launch-DevExe
  for ($i = 0; $i -lt 60; $i++) { Start-Sleep -Seconds 1; if (Try-Connect) { return } }
  throw "拉起来之后仍然连不上 CDP（端口 $Port）"
}

function Wait-DevPage {
  $url = ''
  for ($i = 0; $i -lt 30; $i++) {
    try { $url = [string](Eval 'location.href') } catch { $url = '' }
    if ($url -like '*localhost:5173*' -or $url -like '*127.0.0.1:5173*') {
      try {
        if ((Eval "(()=>{try{window.localStorage.length; return 'ok'}catch(e){return 'no'}})()") -eq 'ok') { return }
      } catch { }
    }
    [void](Cdp 'Page.navigate' @{ url = 'http://localhost:5173/' })
    Start-Sleep -Seconds 1
  }
  throw "页面 30s 内没在 http://localhost:5173/ 就绪（停在 '$url'）"
}

function Cdp([string]$method, [hashtable]$params = @{}) {
  $script:id++
  $mine = $script:id
  $obj = [ordered]@{ id = $mine; method = $method; params = $params }
  $bytes = [Text.Encoding]::UTF8.GetBytes(($obj | ConvertTo-Json -Compress -Depth 10))
  $seg = New-Object 'System.ArraySegment[byte]' -ArgumentList @(,$bytes)
  $script:ws.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).Wait()
  $buf = New-Object byte[] 8MB
  for ($i = 0; $i -lt 800; $i++) {
    $sb = New-Object Text.StringBuilder
    do {
      $s2 = New-Object 'System.ArraySegment[byte]' -ArgumentList @(,$buf)
      # WebSocket.ReceiveAsync 只有 (ArraySegment[byte], CancellationToken) 两参重载 ——
      # 上一版多传了 WebSocketMessageType 直接崩（找不到 3 参重载）；与 tray-check 同款两参。
      $res = $script:ws.ReceiveAsync($s2, [Threading.CancellationToken]::None).Result
      [void]$sb.Append([Text.Encoding]::UTF8.GetString($buf, 0, $res.Count))
    } while (-not $res.EndOfMessage)
    $msg = $sb.ToString() | ConvertFrom-Json
    if ($msg.id -eq $mine) { return $msg }
  }
  throw "等不到 $method 的响应"
}

function Eval([string]$expr) {
  $msg = Cdp 'Runtime.evaluate' @{ expression = $expr; returnByValue = $true; awaitPromise = $true }
  if ($msg.result.exceptionDetails) { throw 'CDP 页面求值失败。' }
  return $msg.result.result.value
}

function ClickText([string]$pattern) {
  $js = $pattern | ConvertTo-Json
  [string](Eval "(()=>{const b=[...document.querySelectorAll('button')].find(x=>new RegExp($js).test(x.textContent.trim())); if(!b) return 'NOBUTTON'; b.click(); return b.textContent.trim()})()")
}

function TypeNth([string]$selector, [int]$i, [string]$value) {
  $j = $selector | ConvertTo-Json
  $ok = Eval "(()=>{const ns=[...document.querySelectorAll($j)]; const n=ns[$i]; if(!n) return 'NOFIELD'; n.value=''; n.focus(); return document.activeElement===n?'ok':'NOFOCUS'})()"
  if ($ok -eq 'ok') { [void](Cdp 'Input.insertText' @{ text = $value }) }
  $got = [int](Eval "(()=>{const ns=[...document.querySelectorAll($j)]; return ns[$i]? ns[$i].value.length : -1})()")
  if ($got -ne $value.Length) {
    $v = $value | ConvertTo-Json
    [void](Eval "(()=>{const ns=[...document.querySelectorAll($j)]; const n=ns[$i]; if(!n) return 'NOFIELD'; n.value=$v; n.dispatchEvent(new Event('input',{bubbles:true})); return 1})()")
    $got = [int](Eval "(()=>{const ns=[...document.querySelectorAll($j)]; return ns[$i]? ns[$i].value.length : -1})()")
  }
  return ($got -eq $value.Length)
}

function Wait-Dom([string]$condExpr, [int]$seconds = 30) {
  for ($i = 0; $i -lt ($seconds * 2); $i++) {
    [void](Eval "(()=>{document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); return 1})()")
    Start-Sleep -Milliseconds 500
    if ([bool](Eval $condExpr)) { return $true }
  }
  return $false
}

# 合成 click 不触发产品监听的 pointerdown（空闲锁的 lastActivity 口径），
# 长流程之间喂一口真实活动，免得 60s 空闲锁在截图途中把库锁了。
function Poke {
  [void](Eval "(()=>{document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); return 1})()")
}

# ---------------------------------------------------------------- 截图

function Set-Viewport([int]$w, [int]$h) {
  [void](Cdp 'Emulation.setDeviceMetricsOverride' @{ width = $w; height = $h; deviceScaleFactor = 1; mobile = $false })
}

function Press-Enter {
  [void](Cdp 'Input.dispatchKeyEvent' @{type='keyDown';key='Enter';code='Enter';windowsVirtualKeyCode=13;text="`r"})
  [void](Cdp 'Input.dispatchKeyEvent' @{type='keyUp';key='Enter';code='Enter';windowsVirtualKeyCode=13})
}

function Shot([string]$Name) {
  # 截图前把 4 秒 toast 摘掉：toast 是流程反馈，不是被拍对象（挂着会盖住底部内容）
  [void](Eval "(()=>{const h=document.getElementById('toast-host'); if(h) h.textContent=''; return 1})()")
  $r = Cdp 'Page.captureScreenshot' @{ format = 'png' }
  $bytes = [Convert]::FromBase64String([string]$r.result.data)
  $out = Join-Path $OutDir $Name
  [IO.File]::WriteAllBytes($out, $bytes)
  Write-Output "  saved $out"
}

# ---------------------------------------------------------------- 跑

Write-Output ''
Write-Output '═══ LocalOTP UI 截图套件 ═══'
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$fixtureVault = New-WindowFixtureVault $VaultDir
$VaultDir = $fixtureVault.Path

try {
  # 必须在 try 内：dev server/exe 没起来时这里会 throw，finally 才能收掉自己拉起的实例
  Connect
  Wait-DevPage
  Assert-WindowFixtureVault $VaultDir
  [void](Cdp 'Page.enable' @{})
  [void](Eval "window.localStorage.clear(); 'ok'")
  # 截图夹具使用正常时基，避免「未校时」异常提示占据主列表上方。
  $healthyClock = @{ format = 'localotp-clock'; version = 1; offsetMs = 0; driftPpm = 0; measuredAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); source = 'sntp'; confidenceMs = 100; calibratedTrueMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText((Join-Path $VaultDir 'clock.json'), $healthyClock)
  [void](Cdp 'Page.navigate' @{ url = 'http://localhost:5173/' })
  Start-Sleep -Seconds 2
  Set-Viewport $Width $Height

  # 1. 空库首屏：添加与恢复入口、零预置（系统深色下仍由 index.html 钉住浅色）
  $t = [string](Eval 'document.body.innerText')
  if ($t -notmatch '添加第一个账号') { throw '空库首屏缺少添加账号入口' }
  $emptyChrome = [bool](Eval "document.getElementById('empty-state')?.getClientRects().length > 0 && document.querySelectorAll('article.entry').length === 0 && !document.getElementById('foot') && !document.getElementById('btn-mask') && !document.getElementById('btn-lock') && document.querySelector('#empty-state #btn-add-empty')?.getClientRects().length > 0 && document.querySelector('#empty-state #btn-restore-empty')?.getClientRects().length > 0")
  if (-not $emptyChrome) { throw '空库添加与恢复入口或页面布局断言失败' }
  if (-not [bool](Eval "document.querySelector('#btn-add-empty').textContent.trim() === '添加账号' && document.querySelector('#btn-restore-empty').textContent.trim() === '从备份恢复'")) { throw '空库的两个入口文案不匹配' }
  Set-Viewport 1040 820
  if (-not (Wait-Dom "innerWidth===1040 && Math.abs(document.querySelector('#empty-state').getBoundingClientRect().width-document.getElementById('entries').getBoundingClientRect().width)<1" 10)) { throw '宽屏空库没有跨满列表' }
  Write-Output '  ok  空库可添加首条或从备份恢复，主界面无 count/live/footer 小字'
  Set-Viewport 390 844
  if (-not (Wait-Dom "['btn-add-empty','btn-restore-empty'].every(id=>{const r=document.getElementById(id).getBoundingClientRect();return r.width>0&&r.left>=0&&r.right<=innerWidth&&r.bottom<=innerHeight})" 10)) { throw '窄屏空库操作不在首屏内' }
  Shot 'empty-390x844.png'
  Set-Viewport $Width $Height
  Shot 'empty-light.png'

  # 2. 添加表单：GitHub + RFC 6238 附录 B 演示种子 → 恢复码缺口提醒 + 出码预览
  [void](Eval "document.getElementById('btn-add').click(); 1")
  if (-not (Wait-Dom "!!document.querySelector('.dialog input[type=text]')" 10)) { throw '添加对话框没打开' }
  Set-Viewport 390 640
  if (-not (Wait-Dom "document.querySelectorAll('.dialog details').length===1 && document.getElementById('account-optional')?.open===false && document.getElementById('btn-account-import')?.getClientRects().length>0 && [...document.querySelectorAll('.dialog input[type=text], .dialog textarea')].filter(n=>!n.closest('details:not([open])')).length===2" 10)) { throw '录入首屏未只展开名称和密钥，或导入入口不可见' }
  if (-not [bool](Eval "document.activeElement===document.querySelector('.dialog textarea')")) { throw '添加账号后应直接聚焦设置密钥' }
  Shot 'add-390x640.png'
  Set-Viewport $Width $Height
  [void](TypeNth '.dialog input[type=text]' 0 'GitHub')
  [void](Eval "document.querySelector('#account-optional summary').click(); 1")
  Poke
  Shot 'add-recovery-hint.png'
  [void](TypeNth '.dialog input[type=text]' 1 'demo@example.com')
  [void](TypeNth '.dialog textarea' 0 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
  [void](TypeNth '.dialog textarea' 1 "Demo-AbC-0001`nDemo-XyZ-0002")
  if (-not (Wait-Dom "!!document.querySelector('.dialog .pv:not([hidden])')" 15)) { throw '出码预览没出现' }

  # 3. 首次保存直接使用设备保护，并保留本机恢复副本。
  [void](ClickText '知道了，不再提醒')
  [void](TypeNth '.dialog input[type=text]' 0 'RFC6238 演示')
  [void](ClickText '^保存账号$')
  if (-not (Wait-Dom "!document.querySelector('.dialog') && document.querySelectorAll('article.entry').length === 1" 60)) { throw '首次加密保存没完成' }
  if (-not [bool](Eval "window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.protection==='device' && s.exists && s.local_backup_state==='current')")) { throw '首次库或自动恢复副本未持久化' }
  [void](Eval "window.__beforeReload=true; 1")
  [void](Cdp 'Page.reload' @{ignoreCache=$true})
  if (-not (Wait-Dom "!window.__beforeReload && document.querySelectorAll('article.entry').length===1 && !document.querySelector('.dialog')" 20)) { throw '设备保护库重新打开后没直接进入列表' }
  Start-Sleep -Milliseconds 600
  Poke
  Shot 'entries-light.png'

  # 3b. 宽窗中，上层显示账号和菜单，下层突出验证码和青色倒计时。
  Set-Viewport 1040 820
  Start-Sleep -Milliseconds 400
  if (-not [bool](Eval "getComputedStyle(document.querySelector('article .entry-code')).fontSize==='43px' && getComputedStyle(document.querySelector('article .account')).fontSize==='14px' && !document.getElementById('empty-state')")) { throw '宽窗账号和大码字号不正确' }
  Poke
  Shot 'entries-1040x820.png'
  if (-not [bool](Eval @'
(() => {
  const search = document.getElementById('search')
  const grid = document.getElementById('entries')
  const apply = value => {
    search.value = value
    search.dispatchEvent(new Event('input', { bubbles: true }))
  }
  const fillsGrid = selector => {
    const child = grid.querySelector(selector)
    return !!child && Math.abs(child.getBoundingClientRect().width - grid.getBoundingClientRect().width) < 1
  }
  try {
    apply('RFC6238')
    const oneResultFills = fillsGrid('.entry') && grid.querySelectorAll('.entry').length === 1
    apply('不存在的演示账号')
    return oneResultFills && fillsGrid('.empty') && !grid.querySelector('.entry')
  } finally { apply('') }
})()
'@)) { throw '宽屏的单个搜索结果或无结果提示没有跨满列表' }

  # 3c. 菜单保留编辑和删除。编辑默认收起预览，改动出码参数时才显示。
  [void](Eval "document.querySelector('.entry .more-btn').click(); 1")
  if (-not [bool](Eval "Array.from(document.querySelectorAll('.entry-menu:not([hidden]) [role=menuitem]')).map(node=>node.dataset.action).join(',')==='entry-edit,entry-delete'")) { throw '账号菜单未收为编辑与删除' }
  [void](Eval "document.querySelector('[data-action=entry-edit]').click(); 1")
  if (-not (Wait-Dom "document.querySelector('.dialog[aria-label=""编辑账号""] .pv')?.hidden===true && document.getElementById('account-optional')?.open===false && [...document.querySelectorAll('.dialog input[type=text]')].some(input=>input.value==='demo@example.com' && input.getClientRects().length)" 10)) { throw '编辑默认应显示账号标识，并收起预览及更多选项' }
  Poke
  Shot 'edit-light.png'
  [void](Eval "document.querySelector('#account-optional summary').click(); 1")
  if (-not (Wait-Dom "document.querySelector('#account-optional[open] #account-code-parameters select')?.getClientRects().length>0 && document.querySelector('#account-optional [data-protected-field=recovery]')?.textContent.includes('已保存 2 行')" 10)) { throw '编辑更多选项未显示出码参数与恢复码' }
  [void](Eval "(()=>{const period=document.querySelectorAll('#account-code-parameters .adv-row input[type=number]')[1];period.stepUp();period.dispatchEvent(new Event('input',{bubbles:true}));return true})()")
  if (-not (Wait-Dom "document.querySelector('.dialog .pv:not([hidden]) #pv-code')?.textContent.trim().length>0" 10)) { throw '修改周期没有显示预览' }
  $before = [string](Eval "document.querySelector('.dialog .pv-cap').textContent")
  if (-not (Wait-Dom "document.querySelector('.dialog .pv-cap')?.textContent !== '$before'" 4)) { throw '编辑预览的倒计时没有持续更新' }
  [void](Eval "(()=>{const period=document.querySelectorAll('#account-code-parameters .adv-row input[type=number]')[1];period.stepDown();period.dispatchEvent(new Event('input',{bubbles:true}));return true})()")
  if (-not (Wait-Dom "document.querySelector('.dialog .pv')?.hidden===true" 4)) { throw '还原周期后预览没有收起' }
  [void](Eval "(()=>{const pin=[...document.querySelectorAll('#account-optional .check-row')].find(n=>n.textContent.trim()==='置顶')?.querySelector('input'); if(!pin)throw Error('没有置顶开关'); pin.click(); return 1})()")
  Shot 'edit-options-light.png'
  [void](ClickText '^保存修改$')
  if (-not (Wait-Dom "!document.querySelector('.dialog') && !!document.querySelector('.entry .issuer use[href=""#i-pin""]') && document.activeElement?.id === 'main-title'" 10)) { throw '编辑保存后未置顶或焦点未回到列表' }
  Poke
  Shot 'entries-wide-light.png'
  # 界面内克隆公开测试条目，仅供几何断言或截图。不给副本绑定真实数据或交互。
  $cloneSamples = @'
(original, fixtures) => fixtures.map((fixture, index) => {
  const card = original.cloneNode(true)
  card.removeAttribute('data-id')
  card.setAttribute('data-ui-shot-sample', String(index))
  card.querySelectorAll('[id]').forEach(node => node.removeAttribute('id'))
  card.querySelectorAll('[data-entry], [data-code], [data-left], [data-rail]').forEach(node => {
    for (const name of ['data-entry', 'data-code', 'data-left', 'data-rail']) node.removeAttribute(name)
  })
  const menu = card.querySelector('.more-btn')
  menu.removeAttribute('aria-controls')
  const title = card.querySelector('.issuer span')
  const account = card.querySelector('.account')
  if (fixture.title) {
    title.textContent = title.title = fixture.title
    account.textContent = account.title = fixture.account
    card.querySelector('.issuer .ic')?.remove()
    menu.setAttribute('aria-label', fixture.title + ' 更多操作')
    card.querySelector('.cell-code').setAttribute('aria-label', '复制 ' + fixture.title + ' 验证码')
  }
  const code = card.querySelector('.entry-code')
  if (fixture.code) {
    code.textContent = fixture.code
    code.classList.toggle('masked', fixture.code.includes('•'))
  }
  const seconds = card.querySelector('.remain')
  seconds.textContent = String(fixture.seconds)
  seconds.classList.toggle('urgent', fixture.seconds <= 5)
  const rail = card.querySelector('.rail')
  rail.classList.toggle('urgent', fixture.seconds <= 5)
  rail.querySelector('i').style.width = Math.min(fixture.seconds / 30, 1) * 100 + '%'
  return card
})
'@
  # 检查不同码长、极窄视口、双列断点两侧及 3600 秒倒计时。
  foreach ($boundary in 360, 390, 720, 840, 900, 1040, 1440) {
    Set-Viewport $boundary 560
    $layoutProbe = @'
(() => {
  const grid = document.getElementById('entries')
  const original = grid.querySelector('article.entry')
  const clone = __CLONE_SAMPLES__
  const samples = clone(original, ['000 000', '0000000', '0000 0000', '••• •••'].map(code => ({ code, seconds: 3600 })))
  try {
    grid.append(...samples)
    const tracks = getComputedStyle(grid).gridTemplateColumns.split(' ').map(parseFloat).filter(width => width > 1)
    const gap = parseFloat(getComputedStyle(grid).columnGap)
    const cards = [original, ...samples]
    const bounds = cards.map(card => card.getBoundingClientRect())
    const gridRect = grid.getBoundingClientRect()
    const rows = cards.map((card, index) => {
      const rect = s => card.querySelector(s).getBoundingClientRect()
      const row = bounds[index]
      const beside = index % tracks.length !== 0 ? bounds[index - 1] : undefined
      const above = bounds[index - tracks.length]
      const identity = rect('.entry-id'), codeButton = rect('.cell-code')
      const code = rect('.entry-code'), seconds = rect('.remain'), rail = rect('.rail'), more = rect('.more-btn')
      return {
        placed: Math.abs(row.width - tracks[index % tracks.length]) < 1 &&
          (beside ? Math.abs(row.left - beside.right - gap) < 1 && Math.abs(row.top - beside.top) < 1
            : Math.abs(row.left - gridRect.left) < 1) && (!above || row.top >= above.bottom - 1),
        upper: Math.abs(identity.top - more.top) < 1 && identity.right <= more.left + 1 &&
          Math.max(identity.bottom, more.bottom) <= codeButton.top + 1 && more.right <= row.right + 1,
        lower: Math.abs(identity.left - code.left) < 1 && code.right <= rail.left + 1 &&
          rail.right <= seconds.left + 1 && seconds.right <= row.right + 1 &&
          seconds.top < code.bottom && code.top < seconds.bottom,
        rail: rail.width >= 8 && rail.height >= 1,
      }
    })
    // 移动版更多按钮的透明命中区可进入列表侧边距，实际页面仍不应横向溢出。
    const stage = document.getElementById('stage')
    const font = getComputedStyle(original.querySelector('.entry-code')).fontSize
    return JSON.stringify({ fit: stage.scrollWidth <= stage.clientWidth + 1, font, tracks, gap, rows })
  } finally { samples.forEach(card => card.remove()) }
})()
'@
    $layout = [string](Eval ($layoutProbe.Replace('__CLONE_SAMPLES__', $cloneSamples)))
    $layoutResult = $layout | ConvertFrom-Json
    $expectedFont = if ($boundary -le 360) { '34px' } elseif ($boundary -le 760) { '39px' } else { '43px' }
    $expectedColumns = if ($boundary -ge 900) { 2 } else { 1 }
    $tooNarrow = $expectedColumns -eq 2 -and ($layoutResult.tracks | Where-Object { $_ -lt 359.5 })
    if (-not $layoutResult.fit -or $layoutResult.font -ne $expectedFont -or $layoutResult.tracks.Count -ne $expectedColumns -or
        $layoutResult.gap -ne 44 -or $tooNarrow -or ($layoutResult.rows | Where-Object { -not ($_.placed -and $_.upper -and $_.lower -and $_.rail) })) {
      throw "${boundary}px 下账号分栏或大码布局异常：$layout"
    }
  }
  Write-Output '  ok  窄窗单列、宽窗双列，最长验证码、遮码和倒计时均完整'
  $demoSetup = @'
(() => {
  const grid = document.getElementById('entries')
  const original = grid.querySelector('article.entry')
  const clone = __CLONE_SAMPLES__
  grid.append(...clone(original, [
    { title: 'GitHub 演示', account: 'github@example.com', seconds: 24 },
    { title: 'Google 演示', account: 'google@example.com', seconds: 17 },
    { title: 'Microsoft 演示', account: 'microsoft@example.com', seconds: 8 },
  ]))
  document.getElementById('stage').scrollTop = 0
  return true
})()
'@
  try {
    [void](Eval ($demoSetup.Replace('__CLONE_SAMPLES__', $cloneSamples)))
    Set-Viewport 1440 900
    Shot 'entries-demo-1440x900.png'
    Set-Viewport 390 844
    Shot 'entries-demo-390x844.png'
  } finally {
    [void](Eval "document.querySelectorAll('[data-ui-shot-sample]').forEach(card=>card.remove()); true")
  }
  Set-Viewport $Width $Height
  Start-Sleep -Milliseconds 300

  # 4. 设置面板
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  if (-not (Wait-Dom "!!document.querySelector('.scrim')" 10)) { throw '设置面板没打开' }
  Poke
  Shot 'settings-light.png'
  if (-not [bool](Eval "document.getElementById('settings-advanced')?.open===false && document.getElementById('settings-clock')?.open===false && !!document.querySelector('#settings-advanced #btn-mask') && ![...document.querySelectorAll('.dialog button')].some(button=>button.textContent.trim()==='保存设置')")) { throw '设置首屏未折叠低频项，或仍显示统一保存按钮' }
  [void](Eval "document.querySelector('#settings-advanced summary').focus(); 1")
  Press-Enter
  if (-not (Wait-Dom "document.querySelector('#settings-advanced[open] #btn-mask')?.getClientRects().length>0" 6)) { throw '无法用键盘展开高级设置并找到遮码入口' }
  Press-Enter
  if (-not (Wait-Dom "document.getElementById('settings-advanced')?.open===false && document.activeElement?.matches('#settings-advanced summary')" 6)) { throw '无法用键盘收起高级设置' }
  [void](Eval "document.querySelector('#settings-clock summary').click(); 1")
  if (-not (Wait-Dom "document.querySelector('#settings-clock[open] #settings-auto-calibration')?.getClientRects().length>0 && document.getElementById('btn-calibrate')?.getClientRects().length>0 && document.getElementById('settings-clock-status')?.textContent.length>0 && document.getElementById('settings-clock-advanced')?.open===false && document.getElementById('settings-time-servers')?.getClientRects().length===0" 6)) { throw '时间校准状态或首层操作不完整，或高级时间服务器设置没有折叠' }
  [void](Eval "document.querySelector('#settings-clock summary').click(); 1")

  # 4b. 短窗口中，确认常用设置和对话框关闭操作都可直接触达。
  Set-Viewport 720 560
  Start-Sleep -Milliseconds 400
  Poke
  $essentialsVisible = [bool](Eval @'
['#btn-enable-app-lock', '#btn-settings-backup', '.dialog-head button[aria-label="关闭"]'].every(selector => {
  const node = document.querySelector(selector)
  if (!node) return false
  const bounds = node.getBoundingClientRect()
  return bounds.top >= 0 && bounds.bottom <= innerHeight && bounds.width > 0
})
'@)
  if (-not $essentialsVisible) { throw '720×560 下应用锁、备份或关闭操作不在首屏' }
  Write-Output '  ok  720×560 下常用设置与关闭操作可见'
  Shot 'settings-720x560.png'
  Set-Viewport $Width $Height
  Start-Sleep -Milliseconds 300

  # 5. 从设置进入备份页。路径与迁移入口默认折叠，强调本机备份状态和换机操作。
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  if (-not (Wait-Dom "!!document.getElementById('btn-settings-backup')" 10)) { throw '设置备份入口没出现' }
  [void](Eval "document.getElementById('btn-settings-backup').click(); 1")
  if (-not (Wait-Dom "document.getElementById('view-backup')?.hidden === false && document.activeElement?.id === 'backup-title'" 10)) { throw '备份页未主动聚焦标题' }
  if (-not (Wait-Dom "document.getElementById('local-backup-status')?.textContent.startsWith('本机自动备份 · ') && document.getElementById('portable-backup-hint')?.textContent.includes('换电脑或重装前') && document.getElementById('btn-add')?.hidden===true && ['btn-export-snapshot','btn-restore-snapshot'].every(id=>document.getElementById(id)?.getClientRects().length>0) && document.getElementById('backup-more-options')?.open===false && !!document.querySelector('#backup-more-options #backup-path')" 15)) { throw '备份页未区分本机和换机备份，或仍显示添加账号及折叠内的路径' }
  [void](Eval "document.querySelector('#backup-more-options summary').click(); 1")
  if (-not (Wait-Dom "(()=>{const n=document.querySelector('#backup-more-options[open] #backup-path'); return !!n && n.textContent.length > 0 && !n.textContent.startsWith('正在查询')})()" 15)) { throw '展开备份更多选项后路径未就绪' }
  [void](Eval "document.querySelector('#backup-more-options summary').click(); 1")
  $regions = [bool](Eval "document.getElementById('view-main')?.getAttribute('role') === 'region' && document.getElementById('view-backup')?.getAttribute('role') === 'region' && !document.querySelector('[role=tablist],[role=tab],[aria-selected]')")
  if (-not $regions) { throw '页面仍是 tab 语义，未迁移为 region' }
  Write-Output '  ok  备份页标题获得焦点，两个页面为普通 region'
  Poke
  Shot 'backup-light.png'
  [void](Eval "document.getElementById('btn-back-entries').click(); 1")
  if (-not (Wait-Dom "document.getElementById('view-main')?.hidden===false && document.getElementById('btn-add')?.hidden===false" 10)) { throw '返回验证码页后未恢复添加入口' }

  # 6. 设备库先明确开启应用锁，再测试锁定界面。
  [void](Eval "document.getElementById('btn-settings').click(); document.getElementById('btn-enable-app-lock').click(); 1")
  if (-not (Wait-Dom "document.querySelectorAll('#app-lock-form input[type=password]').length===2" 10)) { throw '开启应用锁表单未出现' }
  Shot 'enable-app-lock.png'
  [void](TypeNth '#app-lock-form input[type=password]' 0 'ui-shots 一次性口令')
  [void](TypeNth '#app-lock-form input[type=password]' 1 'ui-shots 一次性口令')
  [void](Eval "document.getElementById('app-lock-form').requestSubmit(); 1")
  if (-not (Wait-Dom "!document.getElementById('app-lock-form') && window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.protection==='password')" 60)) { throw '应用锁未开启' }
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  if (-not (Wait-Dom "document.getElementById('settings-lock-options')?.open===false" 5)) { throw '应用锁选项未默认折叠' }
  [void](Eval "document.querySelector('#settings-lock-options summary').click(); 1")
  if (-not (Wait-Dom "document.querySelector('#settings-lock-options[open] #settings-auto-lock')?.value==='0' && document.querySelector('#settings-lock-options[open] #settings-lock-on-blur')?.checked===false" 5)) { throw '新应用锁的空闲或失焦选项默认值不正确' }
  [void](Eval "document.querySelector('.dialog-head button[aria-label=""关闭""]').click(); 1")
  if (-not (Wait-Dom "!document.querySelector('.dialog')" 5)) { throw '应用锁设置未收起' }
  [void](Eval "document.getElementById('btn-add').click(); 1")
  if (-not (Wait-Dom "!!document.querySelector('.dialog input[type=text]')" 10)) { throw '锁定草稿的添加窗未出现' }
  $vaultFile = Join-Path $VaultDir 'vault.lotp'
  $lockedFile = [IO.File]::Open($vaultFile, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
  try {
    [void](TypeNth '.dialog input[type=text]' 0 '锁屏存稿截图')
    [void](Eval "window.dispatchEvent(new KeyboardEvent('keydown',{key:'l',ctrlKey:true,bubbles:true})); true")
    Set-Viewport 390 640
    $draftFits = "(()=>{const d=document.querySelector('#draft-lock-pending[open]'), b=Array.from(d?.querySelectorAll('button:not([hidden])')??[]);return b.length===2&&b.every(button=>{button.scrollIntoView({block:'nearest'});const r=button.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=0&&r.bottom<=innerHeight;});})()"
    if (-not (Wait-WindowFixture $draftFits 15)) { throw '390px 存稿重试和丢弃上锁按钮不可达' }
    Shot 'draft-lock-390x640.png'
    Invoke-WindowFixtureButton '#draft-lock-pending button:not(.primary)'
  } finally { $lockedFile.Dispose() }
  Set-Viewport $Width $Height
  if (-not (Wait-Dom "document.getElementById('view-locked')?.hidden === false" 10)) { throw '没进锁定屏' }
  if (-not [bool](Eval "(()=>{const d=document.querySelector('#view-locked details'); return !!d && !d.open})()")) { throw '锁定屏诊断行默认未折叠' }
  Shot 'locked-light.png'

  # 7. 错误态：错误口令 → role=alert 错误行
  [void](TypeNth '.gate input[type=password]' 0 'ui-shots 错误口令')
  [void](ClickText '^解锁$')
  if (-not (Wait-Dom "(()=>{const n=document.getElementById('lk-err'); return !!n && n.textContent.length > 0})()" 20)) { throw '锁定屏错误行没出现' }
  Shot 'locked-error.png'

  # 8. 正确口令解锁 → 导入选择器（文件或粘贴）
  [void](TypeNth '.gate input[type=password]' 0 'ui-shots 一次性口令')
  [void](ClickText '^解锁$')
  if (-not (Wait-Dom "document.getElementById('stage')?.hidden === false" 30)) { throw '解锁失败' }
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  [void](Wait-Dom "!!document.getElementById('btn-settings-backup')" 10)
  [void](Eval "document.getElementById('btn-settings-backup').click(); 1")
  [void](Wait-Dom "document.getElementById('view-backup')?.hidden === false" 10)
  [void](Eval "document.querySelector('#backup-more-options summary').click(); 1")
  [void](Eval "document.getElementById('btn-import').click(); 1")
  if (-not (Wait-Dom "document.querySelectorAll('.dialog .opt').length===2 && !!document.getElementById('btn-import-file') && !!document.getElementById('btn-import-paste')" 10)) { throw '导入选择器没打开' }
  Poke
  Shot 'import-light.png'

  # 9. 360×460 窄视口压力图：刻意低于产品 minWidth=720（真窗口到不了这个宽），
  #    只验顶栏换行不重叠；上一版把这图叫「最小窗口回归」是命名说谎，已改口。
  #    关闭对话框走 scrim 空隙点击（真实 onclick 通路）—— 对话框右上角的关闭钮
  #    只有 SVG 没有文字，ClickText 匹配不到它。
  [void](Eval "(()=>{const s=document.querySelector('.scrim'); if(s) s.click(); return 1})()")
  Start-Sleep -Milliseconds 400
  [void](Eval "document.getElementById('btn-back-entries').click(); 1")
  if (-not (Wait-Dom "document.getElementById('view-main')?.hidden === false && document.activeElement?.id === 'main-title'" 10)) { throw '返回列表后未聚焦主标题' }
  Write-Output '  ok  返回列表主动聚焦主标题'
  Set-Viewport 390 844
  [void](Eval "document.getElementById('stage').scrollTop=0; 1")
  Start-Sleep -Milliseconds 400
  $mobile = [string](Eval @'
(() => {
  const rect = s => document.querySelector(s).getBoundingClientRect()
  const grid = rect('#entries'), add = rect('#btn-add'), search = rect('#search'), settings = rect('#btn-settings')
  const entry = document.querySelector('.entry')
  const addStyle = getComputedStyle(document.getElementById('btn-add'))
  return JSON.stringify({ listX: grid.left, listW: grid.width, entryH: rect('.entry').height, rowMin: getComputedStyle(entry).minHeight,
    codeH: rect('.cell-code').height, font: getComputedStyle(entry.querySelector('.entry-code')).fontSize,
    addH: add.height, addW: add.width, addRound: addStyle.borderRadius === '50%',
    moreHit: getComputedStyle(document.querySelector('.more-btn'),'::after').width,
    topFits: search.width > 0 && search.right <= settings.left && settings.right <= add.left && add.right <= innerWidth,
    menuOnly: !document.getElementById('foot') && !document.getElementById('btn-mask') && !document.getElementById('btn-lock') })
})()
'@)
  $mm = $mobile | ConvertFrom-Json
  if ([Math]::Abs($mm.listX - 22) -gt 1 -or [Math]::Abs($mm.listW - 346) -gt 1 -or [Math]::Abs($mm.entryH - 136) -gt 2 -or $mm.rowMin -ne '136px' -or $mm.font -ne '39px' -or -not $mm.topFits -or -not $mm.menuOnly) { throw "390px 顶栏或单列布局异常：$mobile" }
  if ($mm.codeH -lt 43.5 -or [Math]::Abs($mm.addH - 44) -gt 0.5 -or [Math]::Abs($mm.addW - 44) -gt 0.5 -or -not $mm.addRound -or $mm.moreHit -ne '44px') { throw "390px 圆形添加按钮或触控命中区异常：$mobile" }
  Write-Output '  ok  390px 下 39px 大码、136px 单列、44px 圆形加号，控件无重叠'
  Poke
  Shot 'entries-390x844.png'
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  if (-not (Wait-Dom "!!document.querySelector('.dialog')" 10)) { throw '390px 设置对话框未打开' }
  $closeHit = [string](Eval "getComputedStyle(document.querySelector('.dialog-head > .iconbtn'),'::after').width")
  if ($closeHit -ne '44px') { throw "390px 弹窗关闭按钮命中区不足 44px：$closeHit" }
  Write-Output '  ok  390px 弹窗关闭按钮命中区至少 44px'
  [void](Eval "document.querySelector('.dialog .dialog-head button').click(); 1")
  Set-Viewport 360 460
  Start-Sleep -Milliseconds 400
  Poke
  Shot 'stress-360x460.png'
  Set-Viewport $Width $Height

  Write-Output ''
  Write-Output "═══ 截图完成：$OutDir ═══"
} finally {
  if ($script:ws) { $script:ws.Dispose() }
  if ($script:launched) {
    Stop-Process -Id $script:launched.Id -Force -ErrorAction SilentlyContinue
    Write-Output '（已收掉自己拉起的实例）'
  }
  # 只收自己拉的 dev server（devOwned）；复用别人的不碰 —— 下一轮脚本还要用
  if ($script:devOwned -and $script:devProc -and -not $script:devProc.HasExited) {
    & taskkill /T /F /PID $script:devProc.Id 2>&1 | Out-Null
    Write-Output '（已收掉自己拉起的 dev server）'
  }
  Remove-WindowFixtureVault $fixtureVault
}
