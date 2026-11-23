<#
  UI 截图套件（v0.4.0 UI 现代化批）：用 CDP + 临时库把关键界面拍成 PNG，
  供人工视觉评审与像素断言（empty-light.png 的 (10,10) 应为 250,249,247 = --bg #faf9f7；
  系统深色模式下未解锁仍必须是浅色 —— 首帧主题由 index.html 的 data-theme="light" 钉住）。

  覆盖面（≥5 张，全部落在 .zcode/artifacts/ui/）：
    empty-light.png        未设防空库首屏（三步引导 + 添加/导入按钮，无搜索/无路径）
    add-recovery-hint.png  添加表单：issuer=GitHub + RFC 演示密钥 → 恢复码缺口提醒 + 出码预览
    entries-light.png      一条 RFC 演示条目（详情抽屉展开，产品默认 720×760）
    entries-1040x820.png   发版目标窗口尺寸（计划 1040×820）：≥900px 双列卡流 + 展开卡跨双列
    settings-light.png     设置面板（托盘与自启分区）
    settings-720x560.png   minHeight=560 下设置面板：主行动「保存设置」必须固定在首屏底栏
    backup-light.png       备份中心（设主口令后：常驻库文件路径行 + 复制按钮）
    locked-light.png       锁定屏（诊断行默认折叠，不露绝对路径）
    locked-error.png       锁定屏错误态（role=alert 错误行）
    import-light.png       导入选择器（三张原生 button 来源卡）
    stress-360x460.png     360×460 窄视口压力图 —— 刻意低于产品 minWidth=720（真窗口
                           到不了这个宽度），只看顶栏会不会重叠，不代表任何真实窗口

  主口令是一次性字符串（仅存在于临时目录的临时库里），跑完连临时目录一起删。

  ⚠ 运行纪律：外部统一串行跑（同一时刻只许一个 localotp 实例，多个 CDP 实例会互相
  抢 dev server 与临时目录）。2026-11-24 开发期已留有一轮产物（11 张全出，empty-light.png
  像素 (10,10)=250,249,247）。它会：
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
  Remove-Item "$VaultDir\*" -Recurse -Force -ErrorAction SilentlyContinue
  $env:LOCALOTP_VAULT_DIR = $VaultDir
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
  if ($msg.result.exceptionDetails) { throw "页面求值抛错：$($msg.result.exceptionDetails.text) — $expr" }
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
Connect

try {
  # 必须在 try 内：dev server/exe 没起来时这里会 throw，finally 才能收掉自己拉起的实例
  Wait-DevPage
  [void](Cdp 'Page.enable' @{})
  [void](Eval "window.localStorage.clear(); 'ok'")
  [void](Cdp 'Page.navigate' @{ url = 'http://localhost:5173/' })
  Start-Sleep -Seconds 2
  Set-Viewport $Width $Height

  # 1. 未设防空库首屏（系统深色下也必须是浅色：首帧主题由 index.html 钉住）
  $t = [string](Eval 'document.body.innerText')
  if ($t -notmatch '未设防') { throw "首屏不是未设防态：$($t.Substring(0, [Math]::Min(120, $t.Length)))" }
  Shot 'empty-light.png'

  # 2. 添加表单：GitHub + RFC 6238 附录 B 演示种子 → 恢复码缺口提醒 + 出码预览
  [void](Eval "document.getElementById('btn-add').click(); 1")
  if (-not (Wait-Dom "!!document.querySelector('.dialog input[type=text]')" 10)) { throw '添加对话框没打开' }
  [void](TypeNth '.dialog input[type=text]' 0 'GitHub')
  [void](TypeNth '.dialog textarea' 0 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')
  if (-not (Wait-Dom "!!document.querySelector('.dialog .pv:not([hidden])')" 15)) { throw '出码预览没出现' }
  Poke
  Shot 'add-recovery-hint.png'

  # 3. 收起提醒、把名称改成非站点名，存入 → 一条 RFC 演示条目。产品自身在 persist
  #    前就把新卡置为展开态（app.ts 的 openId 赋值在 persist 之前）—— 这里**不要再点**
  #    .entry-hit，否则等于把刚展开的抽屉收起来（上一轮截图就是这么拍成收起态的）。
  [void](ClickText '知道了，不再提醒')
  [void](TypeNth '.dialog input[type=text]' 0 'RFC6238 演示')
  [void](ClickText '加入保管库')
  if (-not (Wait-Dom "!document.querySelector('.dialog') && document.querySelectorAll('article.entry').length === 1" 20)) { throw '条目没存进去' }
  if (-not (Wait-Dom "!!document.querySelector('article.entry.open')" 10)) { throw '新条目没有按产品口径落成展开态' }
  Start-Sleep -Milliseconds 600
  Poke
  Shot 'entries-light.png'

  # 3b. 发版目标尺寸 1040×820：≥900px 才会走双列卡流 + .entry.open 跨双列承载抽屉
  #     （styles.css 的 @media (min-width:900px)），默认 720 宽下这条路径永远拍不到。
  Set-Viewport 1040 820
  Start-Sleep -Milliseconds 400
  Poke
  Shot 'entries-1040x820.png'
  Set-Viewport $Width $Height
  Start-Sleep -Milliseconds 300

  # 4. 设置面板
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  if (-not (Wait-Dom "!!document.querySelector('.scrim')" 10)) { throw '设置面板没打开' }
  Poke
  Shot 'settings-light.png'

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

  # 5. 设主口令（临时目录里的一次性口令，跑完连库一起删）→ 备份中心出现常驻路径行
  [void](ClickText '设定主口令')
  if (-not (Wait-Dom "!!document.querySelector('.dialog input[type=password]')" 10)) { throw '设定主口令对话框没打开' }
  [void](TypeNth '.dialog input[type=password]' 0 'ui-shots 一次性口令')
  [void](TypeNth '.dialog input[type=password]' 1 'ui-shots 一次性口令')
  [void](ClickText '启用加密保管')
  if (-not (Wait-Dom "!document.querySelector('.dialog') && document.getElementById('unseated-banner')?.hidden" 60)) { throw '加密保管没启用' }
  [void](ClickText '^备份中心$')
  if (-not (Wait-Dom "(()=>{const n=document.getElementById('backup-path'); return !!n && n.textContent.length > 0 && !n.textContent.startsWith('正在查询')})()" 15)) { throw '备份中心路径行没就绪' }
  Poke
  Shot 'backup-light.png'

  # 6. 上锁 → 锁定屏（诊断行默认折叠）
  [void](Eval "document.getElementById('btn-lock').click(); 1")
  if (-not (Wait-Dom "document.getElementById('view-locked')?.hidden === false" 10)) { throw '没进锁定屏' }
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
  [void](ClickText '^备份中心$')
  [void](ClickText '^导入…$')
  if (-not (Wait-Dom "document.querySelectorAll('.dialog .opt').length === 3" 10)) { throw '导入选择器没打开' }
  Poke
  Shot 'import-light.png'

  # 9. 360×460 窄视口压力图：刻意低于产品 minWidth=720（真窗口到不了这个宽），
  #    只验顶栏换行不重叠；上一版把这图叫「最小窗口回归」是命名说谎，已改口。
  #    关闭对话框走 scrim 空隙点击（真实 onclick 通路）—— 对话框右上角的关闭钮
  #    只有 SVG 没有文字，ClickText 匹配不到它。
  [void](Eval "(()=>{const s=document.querySelector('.scrim'); if(s) s.click(); return 1})()")
  Start-Sleep -Milliseconds 400
  [void](ClickText '^条目$')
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
  Remove-Item $VaultDir -Recurse -Force -ErrorAction SilentlyContinue
}
