<#
  UI 截图套件（方向 C 大码双栏批）：用 CDP + 临时库把关键界面拍成 PNG，
  供人工视觉评审与像素断言（empty-light.png 的 (10,10) 应为 251,250,247 = --bg #fbfaf7；
  系统深色模式下未解锁仍必须是浅色 —— 首帧主题由 index.html 的 data-theme="light" 钉住）。

  覆盖面（≥5 张，全部落在 .zcode/artifacts/ui/）：
    empty-light.png        空库首屏（可添加首条、从快照恢复）
    add-recovery-hint.png  填写服务名称后的恢复码提醒（密钥与恢复码栏均为空）
    onboarding-1040x820.png 首次引导在宽屏下的三步与操作
    onboarding-390x844.png 首次引导在窄屏下的三步与操作
    enable-app-lock.png    在设置中主动开启应用锁的口令表单（未输入口令）
    entries-light.png      一条 RFC 演示条目（无详情遮挡，产品默认 720×760）
    entries-1040x820.png   1040×820 双列主界面（43px 码字、无卡片背景/阴影）
    detail-light.png       独立详情模态（持续倒计时 + 置顶原位更新）
    entries-wide-light.png 关闭详情后的宽窗双列主界面
    entries-390x844.png   390px 移动几何（22px 边距、40/44px 控件、145px 单条）
    settings-light.png     设置面板（托盘与自启分区）
    settings-720x560.png   minHeight=560 下设置面板：主行动「保存设置」必须固定在首屏底栏
    backup-light.png       备份中心（设备保护库：常驻库文件路径行 + 复制按钮）
    locked-light.png       锁定屏（诊断行默认折叠，不露绝对路径）
    locked-error.png       锁定屏错误态（role=alert 错误行）
    import-light.png       导入选择器（三张原生 button 来源卡）
    stress-360x460.png     360×460 窄视口压力图 —— 刻意低于产品 minWidth=720（真窗口
                           到不了这个宽度），只看顶栏会不会重叠，不代表任何真实窗口

  主口令是一次性字符串（仅存在于临时目录的临时库里），跑完连临时目录一起删。

  ⚠ 运行纪律：外部统一串行跑（同一时刻只许一个 localotp 实例，多个 CDP 实例会互相
  抢 dev server 与临时目录）。脚本内含空库页脚、43/39px、双列/单列、无卡片、详情倒计时、
  置顶原位更新与页面焦点断言。它会：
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
  if ($t -notmatch '添加账号，获取登录验证码') { throw '空库首屏缺少添加账号引导' }
  $emptyChrome = [bool](Eval "document.getElementById('empty-state')?.getClientRects().length > 0 && document.querySelectorAll('article.entry').length === 0 && document.getElementById('foot')?.getClientRects().length > 0 && !document.getElementById('btn-open-backup') && !document.getElementById('btn-empty-import') && !document.getElementById('entry-count') && !document.querySelector('.live') && !document.getElementById('foot-path') && document.querySelector('#empty-state #btn-add-empty')?.getClientRects().length > 0 && document.querySelector('#empty-state #btn-restore-empty')?.getClientRects().length > 0")
  if (-not $emptyChrome) { throw '空库添加与恢复入口或页面布局断言失败' }
  if (-not [bool](Eval "document.querySelector('#btn-add-empty').textContent.trim() === '添加账号' && document.querySelector('#btn-restore-empty').textContent.trim() === '从备份恢复'")) { throw '空库的两个入口文案不匹配' }
  Write-Output '  ok  空库可添加首条或从备份恢复，主界面无 count/live/footer 小字'
  if (-not (Wait-Dom "document.querySelectorAll('#onboarding-intro li').length===3 && !!document.querySelector('#btn-skip-onboarding')" 10)) { throw '首次三步引导未显示' }
  Set-Viewport 1040 820
  if (-not (Wait-Dom "getComputedStyle(document.querySelector('#onboarding-intro ol')).gridTemplateColumns.split(' ').length===3" 10)) { throw '宽屏引导未正常分三列' }
  Shot 'onboarding-1040x820.png'
  Set-Viewport 390 844
  if (-not (Wait-Dom "(()=>{const g=document.querySelector('#onboarding-intro ol');return !!g && getComputedStyle(g).gridTemplateColumns.split(' ').length===1 && g.scrollWidth<=g.clientWidth+1 && document.getElementById('btn-skip-onboarding').getBoundingClientRect().bottom<=innerHeight})()" 10)) { throw '窄屏引导未正常单列或跳过不可见' }
  Shot 'onboarding-390x844.png'
  [void](Eval "document.getElementById('btn-skip-onboarding').focus(); 1")
  Press-Enter
  if (-not (Wait-Dom "!document.getElementById('onboarding-intro') && document.activeElement?.id==='btn-add-empty'" 10)) { throw '键盘跳过引导后未聚焦添加账号' }
  [void](Eval "window.__onboardingBeforeReload=true; 1")
  [void](Cdp 'Page.reload' @{ignoreCache=$true})
  if (-not (Wait-Dom "!window.__onboardingBeforeReload && !!document.getElementById('btn-add-empty') && !document.getElementById('onboarding-intro')" 10)) { throw '重复打开仍自动展示新手引导' }
  Set-Viewport $Width $Height
  Write-Output '  ok  首次引导、390px 单列、键盘跳过与重复启动'
  Shot 'empty-light.png'

  # 2. 添加表单：GitHub + RFC 6238 附录 B 演示种子 → 恢复码缺口提醒 + 出码预览
  [void](Eval "document.getElementById('btn-add').click(); 1")
  if (-not (Wait-Dom "!!document.querySelector('.dialog input[type=text]')" 10)) { throw '添加对话框没打开' }
  [void](TypeNth '.dialog input[type=text]' 0 'GitHub')
  Poke
  Shot 'add-recovery-hint.png'
  [void](TypeNth '.dialog input[type=text]' 1 'demo@example.com')
  [void](TypeNth '.dialog textarea' 0 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
  [void](TypeNth '.dialog textarea' 1 "Demo-AbC-0001`nDemo-XyZ-0002")
  if (-not (Wait-Dom "!!document.querySelector('.dialog .pv:not([hidden])')" 15)) { throw '出码预览没出现' }

  # 3. 首次保存需先写出口令快照，再切到设备保护。
  [void](ClickText '知道了，不再提醒')
  [void](TypeNth '.dialog input[type=text]' 0 'RFC6238 演示')
  [void](ClickText '加入保管库')
  Set-Viewport 390 640
  $gateFits = "(()=>{const d=document.querySelector('#device-init-gate[open]'),b=document.querySelector('#device-gate-backup');if(!d||!b)return false;b.scrollIntoView({block:'nearest'});const r=d.getBoundingClientRect(), t=b.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&t.top>=0&&t.bottom<=innerHeight})()"
  if (-not (Wait-WindowFixture $gateFits 10)) { throw '390px 首次备份闸门的主要按钮不可达' }
  Shot 'device-gate-390x640.png'
  Initialize-WindowFixtureGate 'ui-shots-first-backup-7001'
  $backupFits = "(()=>{const d=document.querySelector('#device-init-gate[open]'),b=document.querySelector('#first-backup-save');if(!d||!b)return false;b.scrollIntoView({block:'nearest'});const t=b.getBoundingClientRect();return t.left>=0&&t.right<=innerWidth&&t.top>=0&&t.bottom<=innerHeight})()"
  if (-not (Wait-WindowFixture $backupFits 10)) { throw '390px 首份快照的保存按钮不可达' }
  Shot 'device-gate-save-390x640.png'
  Save-WindowFixtureBackup (Join-Path $VaultDir 'first-backup-fixture.lotp')
  Set-Viewport $Width $Height
  if (-not (Wait-Dom "!document.querySelector('.dialog') && document.querySelectorAll('article.entry').length === 1" 60)) { throw '首次加密保存没完成' }
  if (-not [bool](Eval "window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.protection==='device' && s.exists)")) { throw '首次库未持久化为设备保护模式' }
  # 模拟从旧版本升级：已有库而尚无引导标记。刷新后自动进列表，也不能强行弹出引导。
  [void](Eval "localStorage.removeItem('localotp.guide.v1'); window.__onboardingBeforeReload=true; 1")
  [void](Cdp 'Page.reload' @{ignoreCache=$true})
  if (-not (Wait-Dom "!window.__onboardingBeforeReload && document.querySelectorAll('article.entry').length===1 && !document.getElementById('onboarding-intro') && !localStorage.getItem('localotp.guide.v1')" 20)) { throw '已有库重新打开后自动引导或没进列表' }
  Start-Sleep -Milliseconds 600
  Poke
  Shot 'entries-light.png'

  # 3b. 宽窗主列表：码字 43px、单元无卡片背景/阴影；单条目收敛为单列（不留半屏空白）。
  Set-Viewport 1040 820
  Start-Sleep -Milliseconds 400
  $wide = [string](Eval "(()=>{const e=document.querySelector('article.entry'), c=e&&e.querySelector('.entry-code'), s=c&&getComputedStyle(c); const cols=s?getComputedStyle(e.parentElement).gridTemplateColumns.split(' ').length:0; const cs=e&&getComputedStyle(e); return JSON.stringify({code:s&&s.fontSize,cols,bg:cs&&cs.backgroundColor,shadow:cs&&cs.boxShadow})})()")
  $wm = $wide | ConvertFrom-Json
  if (-not [bool](Eval "getComputedStyle(document.querySelector('article .account')).fontSize==='14px' && !document.getElementById('empty-state')")) { throw '账号字号或已有条目后的空态不正确' }
  if ($wm.code -ne '43px' -or $wm.bg -ne 'rgba(0, 0, 0, 0)' -or $wm.shadow -ne 'none') { throw "宽窗 43px/无卡片断言失败：$wide" }
  if ($wm.cols -ne 1) { throw "单条目应收敛为单列，实际 $($wm.cols) 列：$wide" }
  Write-Output "  ok  1040px 单条目单列、码字 $($wm.code)、无卡片背景阴影"
  [void](Eval "document.getElementById('stage').scrollTop=0; 1")
  $introWide = [string](Eval "(()=>{const i=document.querySelector('.intro').getBoundingClientRect(), g=document.getElementById('entries').getBoundingClientRect(); return JSON.stringify({h:i.height,y:g.top})})()")
  $iw = $introWide | ConvertFrom-Json
  if ([Math]::Abs([double]$iw.h - 37.4) -gt 1 -or [Math]::Abs([double]$iw.y - 185.4) -gt 1) { throw "宽窗页头节奏偏离精简后的 C 原型：$introWide" }
  Write-Output "  ok  宽窗页头高 $($iw.h)px、列表 y=$($iw.y)，与 C 原型一致"
  Poke
  Shot 'entries-1040x820.png'

  # 3c. 独立详情模态：倒计时与置顶原位更新；关闭后再拍宽窗主列表。
  [void](Eval "document.querySelector('[data-action=entry-detail]').click(); 1")
  if (-not (Wait-Dom "!!document.querySelector('.dialog[data-detail-id]')" 10)) { throw '详情模态没打开' }
  if ((Eval 'document.body.innerText') -notmatch '已记录 2 个') { throw '详情未显示恢复码数量' }
  if (-not [bool](Eval "!!document.querySelector('.dialog .detail-adv')")) { throw '高级参数未收进详情' }
  $before = [string](Eval "document.querySelector('.dialog [data-detail-left]').textContent")
  Start-Sleep -Milliseconds 1200
  $after = [string](Eval "document.querySelector('.dialog [data-detail-left]').textContent")
  if ($before -eq $after) { throw '详情倒计时没有持续更新' }
  [void](Eval "document.querySelector('.dialog [data-action=toggle-pin]').click(); 1")
  if (-not (Wait-Dom "document.querySelector('.dialog [data-action=toggle-pin]')?.getAttribute('aria-pressed') === 'true'" 10)) { throw '详情置顶状态未原位更新' }
  Poke
  Shot 'detail-light.png'
  [void](Eval "document.querySelector('.dialog .dialog-head button').click(); 1")
  if (-not (Wait-Dom "!document.querySelector('.dialog') && document.activeElement?.id === 'main-title'" 10)) { throw '详情关闭后未把焦点回退到页面标题' }
  Poke
  Shot 'entries-wide-light.png'
  # 临界宽度需要实际有右列及滚动条。临时渲染六个布局样本，退出即移除，不写库或截图。
  foreach ($boundary in 760, 761) {
    Set-Viewport $boundary 560
    $layoutOk = [bool](Eval @'
(() => {
  const grid = document.getElementById('entries')
  const original = grid.querySelector('article.entry')
  const samples = ['000 000', '0000000', '0000 0000', '••• •••', '••• •••'].map(text => {
    const card = original.cloneNode(true)
    const code = card.querySelector('.entry-code')
    code.textContent = text
    code.classList.toggle('masked', text.includes('•'))
    card.querySelector('.remain').textContent = '300'
    return card
  })
  try {
    grid.append(...samples)
    const columns = getComputedStyle(grid).gridTemplateColumns.split(' ').length
    return columns === (innerWidth <= 760 ? 1 : 2) && grid.scrollWidth <= grid.clientWidth + 1 &&
      samples.every(card => {
        const rect = s => card.querySelector(s).getBoundingClientRect()
        const bounds = rect('.cell-code'), code = rect('.entry-code'), seconds = rect('.remain')
        return rect('.rail').width >= 8 && seconds.right <= bounds.right + 1 &&
          (seconds.top >= code.bottom - 1 || rect('.rail').left >= code.right - 1)
      })
  } finally { samples.forEach(card => card.remove()) }
})()
'@)
    if (-not $layoutOk) { throw "${boundary}px 断点下验证码、时间轨或三位倒计时越界" }
  }
  Set-Viewport $Width $Height
  Start-Sleep -Milliseconds 300
  $narrow = [string](Eval "(()=>{const e=document.querySelector('article.entry'), c=e&&e.querySelector('.entry-code'); return JSON.stringify({code:c&&getComputedStyle(c).fontSize,cols:e?getComputedStyle(e.parentElement).gridTemplateColumns.split(' ').length:0})})()")
  $nm = $narrow | ConvertFrom-Json
  if ($nm.code -ne '39px' -or $nm.cols -ne 1) { throw "720px 应单列且码字为 39px，实际 $narrow" }
  Write-Output "  ok  720px 单列、码字 $($nm.code)"

  # 4. 设置面板
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  if (-not (Wait-Dom "!!document.querySelector('.scrim')" 10)) { throw '设置面板没打开' }
  Poke
  Shot 'settings-light.png'
  [void](Eval "document.getElementById('btn-settings-onboarding').focus(); 1")
  Press-Enter
  if (-not (Wait-Dom "document.querySelectorAll('details.onboarding-review[open] ol li').length===3" 6)) { throw '设置内无法用键盘重看三步引导' }
  Press-Enter
  if (-not (Wait-Dom "!document.querySelector('details.onboarding-review[open]') && document.activeElement?.id==='btn-settings-onboarding'" 6)) { throw '重看的引导无法用键盘收起' }

  # 4b. minHeight=560 下的设置面板：主行动「保存设置」必须钉在对话框底栏、落在首屏
  #     视口内（视觉评审 medium：原先它在 fold 之下，短窗口里连按钮都看不见）。
  #     断言不过就直接 throw —— 截图套件同时是这条收口的回归闸门。
  Set-Viewport 720 560
  Start-Sleep -Milliseconds 400
  Poke
  $saveVisible = [bool](Eval "(()=>{const b=[...document.querySelectorAll('.dialog .dialog-foot .actions button')].find(x=>x.textContent.trim()==='保存设置'); if(!b) return false; const r=b.getBoundingClientRect(); return r.top>=0 && r.bottom<=innerHeight && r.width>0})()")
  if (-not $saveVisible) { throw '720×560 下「保存设置」没落在首屏视口内（底栏固定失效？）' }
  Write-Output '  ok  720×560 下「保存设置」在首屏视口内（.dialog-foot 固定生效）'
  Shot 'settings-720x560.png'
  Set-Viewport $Width $Height
  Start-Sleep -Milliseconds 300

  # 5. 从设置进入备份中心，出现常驻路径行
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  if (-not (Wait-Dom "!!document.getElementById('btn-settings-backup')" 10)) { throw '设置备份入口没出现' }
  [void](Eval "document.getElementById('btn-settings-backup').click(); 1")
  if (-not (Wait-Dom "document.getElementById('view-backup')?.hidden === false && document.activeElement?.id === 'backup-title'" 10)) { throw '备份页未主动聚焦标题' }
  if (-not (Wait-Dom "(()=>{const n=document.getElementById('backup-path'); return !!n && n.textContent.length > 0 && !n.textContent.startsWith('正在查询')})()" 15)) { throw '备份中心路径行没就绪' }
  $regions = [bool](Eval "document.getElementById('view-main')?.getAttribute('role') === 'region' && document.getElementById('view-backup')?.getAttribute('role') === 'region' && !document.querySelector('[role=tablist],[role=tab],[aria-selected]')")
  if (-not $regions) { throw '页面仍是 tab 语义，未迁移为 region' }
  Write-Output '  ok  备份页标题获得焦点，两个页面为普通 region'
  Poke
  Shot 'backup-light.png'

  # 6. 设备库先明确开启应用锁，再测试锁定界面。
  [void](Eval "document.getElementById('btn-settings').click(); document.getElementById('btn-enable-app-lock').click(); 1")
  if (-not (Wait-Dom "document.querySelectorAll('#app-lock-form input[type=password]').length===2" 10)) { throw '开启应用锁表单未出现' }
  Shot 'enable-app-lock.png'
  [void](TypeNth '#app-lock-form input[type=password]' 0 'ui-shots 一次性口令')
  [void](TypeNth '#app-lock-form input[type=password]' 1 'ui-shots 一次性口令')
  [void](Eval "document.getElementById('app-lock-form').requestSubmit(); 1")
  if (-not (Wait-Dom "!document.getElementById('app-lock-form') && window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.protection==='password')" 60)) { throw '应用锁未开启' }
  [void](Eval "document.querySelector('.dialog-head button')?.click(); 1")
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
  if ([bool](Eval "!!document.querySelector('#onboarding-intro,.onboarding-review')")) { throw '锁定后仍残留新手引导' }
  if (-not [bool](Eval "(()=>{const d=document.querySelector('#view-locked details'); return !!d && !d.open})()")) { throw '锁定屏诊断行默认未折叠' }
  Shot 'locked-light.png'

  # 7. 错误态：错误口令 → role=alert 错误行
  [void](TypeNth '.gate input[type=password]' 0 'ui-shots 错误口令')
  [void](ClickText '^解锁$')
  if (-not (Wait-Dom "(()=>{const n=document.getElementById('lk-err'); return !!n && n.textContent.length > 0})()" 20)) { throw '锁定屏错误行没出现' }
  Shot 'locked-error.png'

  # 8. 正确口令解锁 → 导入选择器（三张原生 button 来源卡）
  [void](TypeNth '.gate input[type=password]' 0 'ui-shots 一次性口令')
  [void](ClickText '^解锁$')
  if (-not (Wait-Dom "document.getElementById('stage')?.hidden === false" 30)) { throw '解锁失败' }
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  [void](Wait-Dom "!!document.getElementById('btn-settings-backup')" 10)
  [void](Eval "document.getElementById('btn-settings-backup').click(); 1")
  [void](Wait-Dom "document.getElementById('view-backup')?.hidden === false" 10)
  [void](Eval "document.getElementById('btn-import').click(); 1")
  if (-not (Wait-Dom "document.querySelectorAll('.dialog .opt').length === 3" 10)) { throw '导入选择器没打开' }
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
(()=>{const intro=document.querySelector('.intro').getBoundingClientRect(), grid=document.getElementById('entries').getBoundingClientRect(), e=document.querySelector('article.entry'), code=e&&e.querySelector('.entry-code').getBoundingClientRect(), er=e&&e.getBoundingClientRect(), icon=document.querySelector('.top-actions .iconbtn').getBoundingClientRect(), add=document.getElementById('btn-add').getBoundingClientRect(), foot=document.getElementById('foot'), fr=foot.getBoundingClientRect(), more=document.querySelector('.more-btn'); return JSON.stringify({introH:intro.height,listY:grid.top,listX:grid.x,listW:grid.width,codeX:code&&code.x,entryH:er&&er.height,icon:icon.width,add:add.width,footFlow:document.getElementById('stage').contains(foot),footY:fr.top,listBottom:grid.bottom,placeholder:document.getElementById('search').placeholder,footActionH:document.querySelector('.foot-actions').getBoundingClientRect().height,moreHit:getComputedStyle(more,'::after').width})})()
'@)
  $mm = $mobile | ConvertFrom-Json
  if ([Math]::Abs([double]$mm.introH - 31.89) -gt 1 -or [Math]::Abs([double]$mm.listY - 169.89) -gt 1 -or $mm.listX -ne 22 -or $mm.listW -ne 346 -or $mm.codeX -ne 30 -or $mm.icon -ne 40 -or $mm.add -ne 44 -or -not $mm.footFlow -or $mm.placeholder -ne '搜索') { throw "390px 几何/页头/页脚偏离 C 原型：$mobile" }
  if ([Math]::Abs([double]$mm.entryH - 145) -gt 1) { throw "390px 单条高度应为 145px：$mobile" }
  if ([double]$mm.footActionH -lt 44 -or $mm.moreHit -ne '44px') { throw "390px 次级控件命中区不足 44px：$mobile" }
  Write-Output "  ok  390px 页头/22px 边距/40+44px 控件/145px 单条/内容流页脚均符合 C"
  Write-Output "  ok  390px 页脚动作与更多按钮命中区至少 44px"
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
