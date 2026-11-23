<#
  正式构建（release）专项体检 —— 和 tools/smoke.ps1 的区别：

  · smoke.ps1 打的是 dev/debug 实例，库在临时目录（靠只有 debug 构建才认的
    LOCALOTP_VAULT_DIR 旁路），可以反复清空重建。
  · release 构建没有那条旁路，而且 Windows 上 Tauri 用 SHGetKnownFolderPath 取
    %APPDATA%，只改 APPDATA 环境变量不会生效。脚本在真实 app-data 路径建一个临时
    junction 指向 %TEMP% 沙箱；真实目录已存在就拒绝，跑完只删 junction 与沙箱。

  它验的是只有 release 才有的三件事：
    1. 界面是从二进制里读出来的（不连 localhost:5173 也能起来）；
    2. KDF 用的是满档 scrypt N=2^17，不是 debug 的便宜档；
    3. 正式产物出码仍然与 scripts/selftest.mjs 这套独立实现一致。

  用法：先关掉所有 localotp 进程，然后
    pwsh -NoProfile -File tools/release-check.ps1
#>
param(
  [int]$Port = 9225,
  [string]$Master = 'release-check-1234',
  [string]$DemoSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
  [string]$SandboxRoot = (Join-Path $env:TEMP 'localotp-release-check-appdata')
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot\..").Path
$exe = Join-Path $root 'src-tauri\target\release\localotp.exe'
$realDir = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'dev.localotp.desktop'
$dir = Join-Path $SandboxRoot 'dev.localotp.desktop'
$vault = Join-Path $dir 'vault.lotp'
$fail = 0
$ws = $null
$id = 0
$junctionCreated = $false

function Check([string]$name, $ok, [string]$detail = '') {
  if ($ok) { Write-Output "  ok    $name" }
  else { $script:fail++; Write-Output "  FAIL  $name   $detail" }
}

# ---------------------------------------------------------------- 前置安全检查
if (-not (Test-Path $exe)) { throw "先跑 pnpm tauri build 产出 $exe" }
if (Get-Process localotp -ErrorAction SilentlyContinue) {
  throw '还有 localotp 实例在跑。它会占着同一个 WebView2 用户数据目录，第二个实例传不同的调试端口起不来 —— 先全部关掉。'
}
if ([string]::IsNullOrWhiteSpace([Environment]::GetFolderPath('ApplicationData'))) {
  throw '无法解析真实 APPDATA；拒绝在路径不确定时建测试 junction。'
}
# 真实目录一律不覆盖。只允许回收上一次本脚本留下的、指向同一个沙箱的 junction。
if (Test-Path -LiteralPath $realDir) {
  $realItem = Get-Item -LiteralPath $realDir -Force
  if ($realItem.LinkType -ne 'Junction') {
    throw "真实应用数据目录已存在（$realDir）。release-check 拒绝覆盖；请先人工确认并移走。"
  }
  $targets = @($realItem.Target | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  if ($targets.Count -ne 1 -or [IO.Path]::GetFullPath([string]$targets[0]) -ine [IO.Path]::GetFullPath($dir)) {
    throw "真实应用数据目录已有 junction，但目标不是本脚本沙箱（$realDir）；拒绝删除。"
  }
  [IO.Directory]::Delete($realDir, $false) # 只删 junction 本身，不递归进目标
}
if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
New-Item -ItemType Directory -Path $dir -Force | Out-Null
New-Item -ItemType Junction -Path $realDir -Target $dir | Out-Null
$junctionCreated = $true
Write-Output '已用临时 junction 隔离 release app-data（真实目录未放置测试库）'

# ---------------------------------------------------------------- CDP 通路
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$Port"
try {
  $p = Start-Process -FilePath $exe -PassThru
  Write-Output "已拉起正式构建 (pid $($p.Id))"

  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list" -TimeoutSec 2
      $page = $targets | Where-Object { $_.type -eq 'page' } | Select-Object -First 1
      if ($page) { break }
    } catch { }
  }
  if (-not $page) { throw '连不上正式构建的调试端口' }
  Write-Output "页面：$($page.url)"
  Check '1.1 界面来自二进制内嵌资源（不是 localhost:5173）' ($page.url -match 'tauri\.localhost') $page.url

  $ws = New-Object System.Net.WebSockets.ClientWebSocket
  $ws.ConnectAsync([Uri]$page.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait()

  function Eval([string]$expr) {
    $script:id++
    $mine = $script:id
    $bytes = [Text.Encoding]::UTF8.GetBytes((([ordered]@{ id = $mine; method = 'Runtime.evaluate'; params = @{ expression = $expr; returnByValue = $true } }) | ConvertTo-Json -Compress -Depth 8))
    $seg = New-Object 'System.ArraySegment[byte]' -ArgumentList @(,$bytes)
    $ws.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).Wait()
    $buf = New-Object byte[] 8MB
    for ($k = 0; $k -lt 400; $k++) {
      $sb = New-Object Text.StringBuilder
      do {
        $s2 = New-Object 'System.ArraySegment[byte]' -ArgumentList @(,$buf)
        $res = $ws.ReceiveAsync($s2, [Threading.CancellationToken]::None).Result
        [void]$sb.Append([Text.Encoding]::UTF8.GetString($buf, 0, $res.Count))
      } while (-not $res.EndOfMessage)
      $msg = $sb.ToString() | ConvertFrom-Json
      if ($msg.id -eq $mine) {
        if ($msg.result.exceptionDetails) { throw "页面求值抛错：$($msg.result.exceptionDetails.text)" }
        return $msg.result.result.value
      }
    }
    throw '等不到响应'
  }
  function Click([string]$pattern) {
    $j = $pattern | ConvertTo-Json
    [string](Eval "(()=>{const b=[...document.querySelectorAll('button')].find(x=>new RegExp($j).test(x.textContent.trim())); if(!b) return 'NOBUTTON'; b.click(); return b.textContent.trim()})()")
  }
  function TypeNth([string]$sel, [int]$i, [string]$value) {
    $j = $sel | ConvertTo-Json
    $ok = Eval "(()=>{const ns=[...document.querySelectorAll($j)]; if(!ns[$i]) return 'NOFIELD'; ns[$i].value=''; ns[$i].focus(); return document.activeElement===ns[$i]?'ok':'NOFOCUS'})()"
    if ($ok -ne 'ok') { Write-Host "   字段不可用：$ok"; return $false }
    $script:id++
    $bytes = [Text.Encoding]::UTF8.GetBytes((([ordered]@{ id = $script:id; method = 'Input.insertText'; params = @{ text = $value } }) | ConvertTo-Json -Compress))
    $seg = New-Object 'System.ArraySegment[byte]' -ArgumentList @(,$bytes)
    $ws.SendAsync($seg, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, [Threading.CancellationToken]::None).Wait()
    # 读掉回执，别让它堆到下一次的接收循环里
    $buf = New-Object byte[] 1MB
    try {
      $s2 = New-Object 'System.ArraySegment[byte]' -ArgumentList @(,$buf)
      $ws.ReceiveAsync($s2, [Threading.CancellationToken]::None).Wait()
    } catch { }
    $got = [bool][int](Eval "(()=>{const ns=[...document.querySelectorAll($j)]; return ns[$i] && ns[$i].value.length === $($value.Length) ? 1 : 0})()")
    if (-not $got) {
      # 兜底：insertText 没落进字段时直接赋值 + input 事件（原生 input 等价于真实输入）
      $v = $value | ConvertTo-Json
      [void](Eval "(()=>{const ns=[...document.querySelectorAll($j)]; const n=ns[$i]; if(!n) return 0; n.value=$v; n.dispatchEvent(new Event('input',{bubbles:true})); return 1})()")
      $got = [bool][int](Eval "(()=>{const ns=[...document.querySelectorAll($j)]; return ns[$i] && ns[$i].value.length === $($value.Length) ? 1 : 0})()")
    }
    return $got
  }
  function Text { [string](Eval 'document.body.innerText') }

  # ── 2. 首启：未设防会话 ──────────────────────────────
  $t = ''
  for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; $t = Text; if ($t -match '未设防') { break } }
  Check '2.1 首屏直接是主列表（未设防会话）' ($t -match '未设防') ($t.Substring(0, [Math]::Min(120, $t.Length)))
  Check '2.2 明说条目只存在内存' ($t -match '条目只存在内存') ''
  Check '2.3 没有残留占位' ($t -notmatch '正在初始化') ''
  Check '2.4 横幅给出设定主口令的入口' ($t -match '现在就设定主口令') ''

  # ── 3. 设置里启用加密保管：正式产物必须用满档 scrypt ──
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; if ((Text) -match '加密保管未启用') { break } }
  Check '3.0 设置里给出加密保管入口' ((Text) -match '加密保管未启用') ''
  Write-Output ("   点击：" + (Click '设定主口令'))
  for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; if ((Text) -match '启用加密保管') { break } }
  $t = Text
  Check '3.1 KDF 写的是满档 N=2^17（不是 debug 的 2^14）' ($t -match 'N=2\^17') ''
  Check '3.2 明说没有忘记密码这条路' ($t -match '忘记') ''
  # 必须带 .dialog / .gate 作用域：解锁屏的字段 boot 时就常驻 DOM（hidden），裸选择器的
  # ns[0] 会命中隐藏框，focus() 恒 NOFOCUS（smoke.ps1 的同类调用早就是作用域写法）
  $a = TypeNth '.dialog input[type=password]' 0 $Master
  $b = TypeNth '.dialog input[type=password]' 1 $Master
  Check '3.3 两个口令框都收到了完整字符' ($a -and $b) ''
  $sw = [Diagnostics.Stopwatch]::StartNew()
  Write-Output ("   点击：" + (Click '启用加密保管'))
  # 完成信号 = 对话框关闭 + 未设防横幅消失。「库里还没有条目」是对话框背后条目页的空态
  # 文案，派生期间就可见 —— 等它会在派生中途 break，把中间态当完成态（3.4/4.1 连锁假失败）。
  for ($i = 0; $i -lt 120; $i++) {
    Start-Sleep -Milliseconds 500
    $done = [bool](Eval "(!document.querySelector('.dialog')) && (document.getElementById('unseated-banner')?.hidden === true)")
    if ($done) { break }
  }
  $sw.Stop()
  Write-Output ("   派生 + 落盘耗时 {0:N1}s" -f $sw.Elapsed.TotalSeconds)
  Check '3.4 启用后落到空列表（横幅消失）' (((Text) -match '库里还没有条目') -and ((Text) -notmatch '未设防')) ''
  Check '3.5 库文件真的落在 %APPDATA% 里' (Test-Path $vault) $vault

  # PowerShell 7 的 Get-Content 已经没有 -Encoding Byte，直接读字节再取前一段
  $head = [Text.Encoding]::UTF8.GetString([IO.File]::ReadAllBytes($vault), 0, 400)
  Check '3.6 文件头是 LOTP1' ($head.StartsWith('LOTP1')) ''
  Check '3.7 文件头里的 KDF 是 log_n:17 / key_len:32' ($head -match '"log_n":17' -and $head -match '"key_len":32') ($head -replace '\s+', ' ')
  $flat = ($head -replace '\s+', ' ') -replace '[^\x20-\x7e]', '·'
  Write-Output ("   header = " + $flat.Substring(0, [Math]::Min(200, $flat.Length)))

  # ── 4. 出码仍然与独立实现一致 ───────────────────────────
  Write-Output ("   点击：" + (Click '^\s*[+＋]\s*$|^加入|^新增|^添加'))
  Start-Sleep -Milliseconds 800
  [void](TypeNth '.dialog input' 0 'RFC6238 演示')
  [void](TypeNth '.dialog input' 1 'vector@example.com')
  [void](TypeNth '.dialog textarea' 0 $DemoSecret)
  Start-Sleep -Milliseconds 800
  Write-Output ("   点击：" + (Click '加入保管库'))
  for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; if ((Text) -match '验证码 1 条') { break } }
  $shown = [string](Eval "(()=>{const n=document.querySelector('[data-code]'); return n?n.textContent.replace(/\s/g,''):''})()")
  $node = (& node (Join-Path $root 'scripts\selftest.mjs') $DemoSecret 2>$null) -join "`n"
  $steps = @([regex]::Matches($node, '^\s+T\S*\s+(\d{6})', 'Multiline') | ForEach-Object { $_.Groups[1].Value })
  Check "4.1 正式构建出的码 $shown 命中独立实现的 T−1/T/T+1" ($steps -contains $shown) "selftest: $($steps -join ', ')"
  Check '4.2 磁盘上仍然搜不到种子明文' (([Text.Encoding]::GetEncoding(28591).GetString([IO.File]::ReadAllBytes($vault))) -notmatch 'GEZDGNBVGY') ''

  # ── 4b. 二维码识别：正式 CSP 下 wasm 解码可用 ────────────
  # dev 页面同样吃 CSP（来自 index.html 的 meta，io-check [5] 已实证 meta 下 wasm 可用）；
  # 这段的独有价值是验 release 的组合形态：CSP 由 tauri 以响应头下发 + custom-protocol +
  # 压缩内嵌资源（识别失败 = 头下发的那份 CSP 拦了 wasm，或 wasm 资源没打进产物）。
  Write-Output ('   shim：' + [string](Eval @'
(() => {
  window.__rc = { fileInput: null };
  const origClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    if (this.type === 'file') { window.__rc.fileInput = this; return; }
    return origClick.call(this);
  };
  window.__rc.injectBytes = (name, b64) => {
    const input = window.__rc.fileInput;
    if (!input) return 'NOINPUT';
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], name, { type: 'image/png' }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return 'INJECTED';
  };
  return 'shimmed';
})()
'@))
  $cspMeta = [string](Eval "(()=>{const m=document.querySelector('meta[http-equiv=""Content-Security-Policy""], meta[http-equiv=""content-security-policy""]'); return m? m.content : ''})()")
  Write-Output ("   CSP = " + $(if ($cspMeta) { $cspMeta } else { '（页面无 CSP meta —— 由响应头下发或未启用）' }))
  Check '4b.0 CSP（如以 meta 下发）带 wasm-unsafe-eval' (($cspMeta -eq '') -or ($cspMeta -match 'wasm-unsafe-eval')) $cspMeta
  # 后台窗口会冻结 IPC 回调，等条件时必须泵真实事件（与 smoke/io-check 同一手法）
  [void](Eval "document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); 1")
  [void](Eval "(()=>{const b=document.querySelector('button.tab[data-view=backup]'); if(b) b.click(); return 1})()")
  for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; [void](Eval "document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); 1"); if ((Text) -match '进出库的所有通道') { break } }
  [void](Eval "(()=>{const b=[...document.querySelectorAll('button.opt-go')].find(x=>/\u5bfc\u5165/.test(x.textContent)); if(b) b.click(); return 1})()")
  for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; [void](Eval "document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); 1"); if ([bool](Eval "!!document.querySelector('.dialog .opt')")) { break } }
  [void](Eval "(()=>{const o=[...document.querySelectorAll('.dialog .opt')].find(x=>/\u4e8c\u7ef4\u7801\u56fe\u7247/.test(x.textContent)); if(o) o.click(); return 1})()")
  Start-Sleep -Milliseconds 700
  # fixture PNG = RFC 6238 附录 B 官方演示种子编成的 otpauth:// 链接（tests/qrimport.test.ts 文件头注明生成口径），非真实凭据
  $fixtureB64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes((Join-Path $root 'tests\fixtures\otpauth-rfc-demo.public.png')))
  Check '4b.1 fixture PNG 送进识别管线' (([string](Eval "window.__rc.injectBytes('otpauth-rfc-demo.public.png', '$fixtureB64')")) -eq 'INJECTED') ''
  for ($i = 0; $i -lt 60; $i++) { Start-Sleep -Milliseconds 500; [void](Eval "document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); 1"); if ([bool](Eval "!!document.querySelector('.dialog input[type=checkbox]')")) { break } }
  $qcaps = [string](Eval "(()=>{const p=[...document.querySelectorAll('.dialog p.caps')][0]; return p? p.textContent : ''})()")
  Write-Output "    预览：$qcaps"
  Check '4b.2 正式 CSP 下识别成功并给出 1 条可导入' (($qcaps -match '\u53ef\u5bfc\u5165 1 \u6761') -and ($qcaps -match '\u62d2\u6536 0 \u6761')) $qcaps
  Write-Output ("   点击：" + (Click '^\u5e76\u5165( [0-9]+ \u6761)?$'))
  for ($i = 0; $i -lt 40; $i++) { Start-Sleep -Milliseconds 500; [void](Eval "document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); 1"); if (-not [bool](Eval "!!document.querySelector('.dialog')")) { break } }
  $entriesNow = [int](Eval "document.querySelectorAll('article.entry').length")
  Check '4b.3 识别 → 预览 → 并入全链路落库（2 条）' ($entriesNow -eq 2) "entries=$entriesNow"
  # 回到条目页：后面 5.x 的解锁断言看的是条目卡文案，4b 把应用留在了备份中心会匹配不到
  [void](Eval "(()=>{const b=document.querySelector('button.tab[data-view=entries]'); if(b) b.click(); return 1})()")

  # ── 5. 上锁 / 解锁（满档 scrypt 的真实等待时间） ────────
  [void](Eval "window.dispatchEvent(new Event('blur')); 1")
  Start-Sleep -Seconds 2
  Check '5.1 失焦回到解锁屏' ((Text) -match '解锁') ''
  [void](TypeNth '.gate input[type=password]' 0 $Master)
  $sw = [Diagnostics.Stopwatch]::StartNew()
  Write-Output ("   点击：" + (Click '解锁'))
  for ($i = 0; $i -lt 60; $i++) { Start-Sleep -Milliseconds 500; if ((Text) -match 'RFC6238 演示') { break } }
  $sw.Stop()
  Check '5.2 满档 scrypt 也能正常解锁' ((Text) -match 'RFC6238 演示') ''
  Write-Output ("   解锁耗时 {0:N1}s（N=2^17 ≈ 128 MiB，这是设计上的成本，不是卡）" -f $sw.Elapsed.TotalSeconds)
  Write-Output '   界面全文：'
  (Text) -split "`n" | Select-Object -First 14 | ForEach-Object { "     | $_" }
} finally {
  if ($ws) { $ws.Dispose() }
  Get-Process localotp -ErrorAction SilentlyContinue | Stop-Process -Force
  Remove-Item 'env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS' -ErrorAction SilentlyContinue
  # 把测试库清掉，首启留给真正的用户
  foreach ($f in @($vault, "$vault.bak", (Join-Path $dir 'clock.json'))) {
    if (Test-Path $f) { Remove-Item $f -Force; Write-Output "   （已清掉 $(Split-Path $f -Leaf)）" }
  }
  # junction 必须先于目标删除；Directory.Delete(false) 只删重解析点，不递归删沙箱内容。
  if ($junctionCreated -and (Test-Path -LiteralPath $realDir)) {
    $realItem = Get-Item -LiteralPath $realDir -Force
    $targets = @($realItem.Target | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    if ($realItem.LinkType -eq 'Junction' -and $targets.Count -eq 1 -and
        [IO.Path]::GetFullPath([string]$targets[0]) -ieq [IO.Path]::GetFullPath($dir)) {
      [IO.Directory]::Delete($realDir, $false)
      Write-Output '   （已移除临时 app-data junction）'
    } else {
      Write-Output '   ！真实应用数据路径已不是本脚本的 junction，拒绝删除；沙箱保留待人工检查。'
      $script:fail++
    }
  }
  if (-not (Test-Path -LiteralPath $realDir)) {
    if (Test-Path -LiteralPath $dir) { Remove-Item -LiteralPath $dir -Recurse -Force }
    if ((Test-Path -LiteralPath $SandboxRoot) -and @(Get-ChildItem -LiteralPath $SandboxRoot -Force).Count -eq 0) {
      [IO.Directory]::Delete($SandboxRoot)
    }
  }
}

Write-Output ''
if ($fail -eq 0) { Write-Output '═══ 正式构建体检通过 ═══' } else { Write-Output "═══ 正式构建体检失败 $fail 项 ═══" }
exit $fail
