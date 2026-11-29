<#
  正式构建（release）专项体检 —— 和 tools/smoke.ps1 的区别：

  · smoke.ps1 打的是 dev/debug 实例，库在临时目录（靠只有 debug 构建才认的
    LOCALOTP_VAULT_DIR 旁路），可以反复清空重建。
  · release 使用 Windows 的 RoamingAppData Known Folder。默认仅在产品目录完全缺席时
    创建临时 junction；已有目录直接退出。要使用 Windows Sandbox 或专用测试账户的
    独立 APPDATA，可传 -IsolatedProfile -SandboxRoot <该账户实际的 RoamingAppData>。

  它验的是只有 release 才有的三件事：
    1. 界面是从二进制里读出来的（不连 localhost:5173 也能起来）；
    2. KDF 用的是满档 scrypt N=2^17，不是 debug 的便宜档；
    3. 正式产物出码仍然与 scripts/selftest.mjs 这套独立实现一致。

  用法：先关掉所有 localotp 进程，然后
    pwsh -NoProfile -File tools/release-check.ps1
  -ExePath 可指定免安装或从安装包提取的程序。
  要实际使用 Windows 保存框，指定 AppData 外的测试根目录，以 junction 模式运行：
    pwsh -NoProfile -File tools/release-check.ps1 -NativeBackup -SandboxRoot <测试目录>
  本机 Windows 11 26300 实测：junction 下 MoveFile 会把 rename 报成 path not found
  （vault.recovery.lotp 与切锁 rename）；此时在**没有现有 LocalOTP 库**的账户上改用
  -IsolatedProfile -SandboxRoot $env:APPDATA 跑真实 AppData，脚本仍按 marker 校验所有权并在 finally 清理。
#>
param(
  [int]$Port = 9225,
  [string]$Master = 'release-check-1234',
  [string]$DemoSecret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
  [string]$ExePath,
  [string]$SandboxRoot,
  [switch]$UseJunction,
  [switch]$IsolatedProfile,
  [Alias('NativeFirstBackup')][switch]$NativeBackup
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot\..").Path
$exe = if ($ExePath) { $ExePath } else { Join-Path $root 'src-tauri\target\release\localotp.exe' }
$fail = 0
$ws = $null
$id = 0
$p = $null
$junctionCreated = $false
. (Join-Path $PSScriptRoot 'owned-window.ps1')
. (Join-Path $PSScriptRoot 'window-fixtures.ps1')

if ($NativeBackup) {
  if (-not ('Native.ReleasePicker' -as [type])) {
    Add-Type -Namespace Native -Name ReleasePicker -UsingNamespace System.Collections.Generic,System.Text -MemberDefinition @'
[DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindow callback, IntPtr parameter);
[DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, EnumWindow callback, IntPtr parameter);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder result, int length);
[DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
[DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
[DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr window);
[DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
[DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr window);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr SendMessageTimeout(IntPtr window, uint msg, IntPtr wParam, StringBuilder lParam, uint flags, uint timeout, out IntPtr result);
[DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr SendMessageTimeout(IntPtr window, uint msg, IntPtr wParam, string lParam, uint flags, uint timeout, out IntPtr result);
[DllImport("user32.dll")] private static extern bool PostMessage(IntPtr window, uint msg, IntPtr wParam, IntPtr lParam);
private delegate bool EnumWindow(IntPtr window, IntPtr parameter);
private static string WindowClass(IntPtr window) {
  var name = new StringBuilder(128);
  return GetClassName(window, name, name.Capacity) > 0 ? name.ToString() : "";
}
public static IntPtr[] VisibleDialogs() {
  var result = new List<IntPtr>();
  EnumWindows((window, parameter) => {
    if (IsWindowVisible(window) && WindowClass(window) == "#32770") {
      result.Add(window);
    }
    return true;
  }, IntPtr.Zero);
  return result.ToArray();
}
public static uint ProcessId(IntPtr window) {
  uint process;
  GetWindowThreadProcessId(window, out process);
  return process;
}
public static bool IsOwnedBy(IntPtr candidate, IntPtr main) {
  for (var owner = GetWindow(candidate, 4); owner != IntPtr.Zero; owner = GetWindow(owner, 4)) {
    if (owner == main) return true;
  }
  return false;
}
private static string EditText(IntPtr edit) {
  var text = new StringBuilder(1024);
  IntPtr ignored;
  return SendMessageTimeout(edit, 0x000D, (IntPtr)text.Capacity, text, 2, 500, out ignored) == IntPtr.Zero ? "" : text.ToString();
}
public static IntPtr FixtureNameEdit(IntPtr dialog) {
  var match = IntPtr.Zero;
  EnumChildWindows(dialog, (child, parameter) => {
    if (!IsWindowVisible(child) || !IsWindowEnabled(child) || WindowClass(child) != "Edit") return true;
    var name = EditText(child);
    if (!name.StartsWith("localotp-backup-", StringComparison.Ordinal)) return true;
    match = child;
    return false;
  }, IntPtr.Zero);
  return match;
}
public static bool Rename(IntPtr edit, string name) {
  IntPtr result;
  return SendMessageTimeout(edit, 0x000C, IntPtr.Zero, name, 2, 1000, out result) != IntPtr.Zero &&
    result != IntPtr.Zero && EditText(edit) == name;
}
public static bool ClickAction(IntPtr dialog, int id) {
  var button = IntPtr.Zero;
  EnumChildWindows(dialog, (child, parameter) => {
    if (!IsWindowVisible(child) || !IsWindowEnabled(child) || WindowClass(child) != "Button" || GetDlgCtrlID(child) != id) return true;
    button = child;
    return false;
  }, IntPtr.Zero);
  return button != IntPtr.Zero && PostMessage(button, 0x00F5, IntPtr.Zero, IntPtr.Zero);
}
'@
  }
}

function Check([string]$name, $ok, [string]$detail = '') {
  if ($ok) { Write-Output "  ok    $name" }
  else { $script:fail++; Write-Output "  FAIL  $name   $detail" }
}

# ---------------------------------------------------------------- 前置安全检查
if (-not (Test-Path -LiteralPath $exe -PathType Leaf) -or [IO.Path]::GetExtension($exe) -ine '.exe') {
  throw '请先跑 pnpm tauri build，或显式传入候选程序的 -ExePath。'
}
$exe = (Resolve-Path -LiteralPath $exe).ProviderPath
if (Get-Process -Name @('localotp', [IO.Path]::GetFileNameWithoutExtension($exe)) -ErrorAction SilentlyContinue) {
  throw '还有 localotp 实例在跑。它会占着同一个 WebView2 用户数据目录，第二个实例传不同的调试端口起不来 —— 先全部关掉。'
}
$listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $Port)
try { $listener.Start() } finally { $listener.Stop() }
if ($IsolatedProfile -and $UseJunction) { throw '请选择一种隔离方式。' }
$UseJunction = -not $IsolatedProfile
if ($IsolatedProfile -and [string]::IsNullOrWhiteSpace($SandboxRoot)) { throw '独立账户模式需要显式传入该账户的 RoamingAppData。' }
$known = [Environment]::GetFolderPath('ApplicationData')
if ([string]::IsNullOrWhiteSpace($known)) { throw '隔离账户的 RoamingAppData 不可用。' }
$known = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($known))
if (-not $UseJunction -and $SandboxRoot -and [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($SandboxRoot)) -ine $known) {
  throw '-SandboxRoot 必须与隔离账户的 RoamingAppData 一致。只修改 APPDATA 环境变量无效。'
}
for ($parent = Get-Item -LiteralPath $known -Force; $null -ne $parent; $parent = $parent.Parent) {
  if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '隔离 APPDATA 指向重解析点，无法确认存放位置。' }
}
$appDir = Join-Path $known 'dev.localotp.desktop'
$dir = $appDir
if ($NativeBackup) {
  if (-not $UseJunction -or [string]::IsNullOrWhiteSpace($SandboxRoot)) {
    throw '-NativeBackup 需要 junction 模式，并通过 -SandboxRoot 指向 AppData 外的测试目录。'
  }
  $saveRoot = [IO.Path]::GetFullPath($SandboxRoot)
  foreach ($directoryType in 'ApplicationData', 'LocalApplicationData') {
    $systemDir = [Environment]::GetFolderPath($directoryType)
    $relativePath = [IO.Path]::GetRelativePath($systemDir, $saveRoot)
    if (-not [IO.Path]::IsPathRooted($relativePath) -and $relativePath -ne '..' -and -not $relativePath.StartsWith('..\')) {
      throw 'WebView2 原生保存测试的目标目录必须在 AppData 外。'
    }
  }
}
if ($UseJunction) {
  if (Test-Path -LiteralPath $appDir) { throw '应用目录已存在，不能挂载临时目录。' }
  $base = if ($SandboxRoot) { [IO.Directory]::CreateDirectory([IO.Path]::GetFullPath($SandboxRoot)).FullName } else { $env:TEMP }
  for ($parent = Get-Item -LiteralPath $base -Force; $null -ne $parent; $parent = $parent.Parent) {
    if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'junction 的测试目标路径包含重解析点。' }
  }
  $dir = Join-Path $base ('localotp-release-' + [guid]::NewGuid().ToString('N'))
}
$vault = Join-Path $dir 'vault.lotp'
# 不带 Force，已存在的应用目录（包括空目录或重解析点）均不接管。
New-Item -ItemType Directory -Path $dir -ErrorAction Stop | Out-Null
$marker = Join-Path $dir ('.release-check-' + [guid]::NewGuid().ToString('N'))
[IO.File]::WriteAllText($marker, '')
$priorProfile = $env:WEBVIEW2_USER_DATA_FOLDER
$priorArgs = $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
$viewDir = Join-Path $env:TEMP ('localotp-release-view-' + [guid]::NewGuid().ToString('N'))
$env:WEBVIEW2_USER_DATA_FOLDER = $viewDir

# ---------------------------------------------------------------- CDP 通路
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$Port"
function Connect-EmbeddedPage {
  $page = $null
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 500
    try {
      $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list" -TimeoutSec 2
      # WebView2 可能先暴露 about:blank；必须等真正的内嵌资源页，不能把首个 page 当就绪。
      $page = $targets | Where-Object { $_.type -eq 'page' -and ([uri]$_.url).Host -eq 'tauri.localhost' } | Select-Object -First 1
      if ($page) { break }
    } catch { }
  }
  if (-not $page) { throw '连不上正式构建的内嵌资源调试页' }
  $socket = [Net.WebSockets.ClientWebSocket]::new()
  $socket.ConnectAsync([Uri]$page.webSocketDebuggerUrl, [Threading.CancellationToken]::None).Wait()
  return $socket
}
try {
  if ($UseJunction) {
    New-Item -ItemType Junction -Path $appDir -Target $dir -ErrorAction Stop | Out-Null
    $junctionCreated = $true
  }
  $p = Start-Process -FilePath $exe -PassThru
  $ws = Connect-EmbeddedPage
  Check '1.1 界面来自正式二进制内嵌资源' ($ws.State -eq [Net.WebSockets.WebSocketState]::Open) ''

  function Invoke-ReleaseCdp([string]$method, [hashtable]$params) {
    $script:id++
    $mine = $script:id
    $bytes = [Text.Encoding]::UTF8.GetBytes((([ordered]@{ id = $mine; method = $method; params = $params }) | ConvertTo-Json -Compress -Depth 8))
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
        if ($msg.error -or $msg.result.exceptionDetails) { throw "CDP 调用失败：$method" }
        return $msg.result
      }
    }
    throw '等不到响应'
  }
  function Eval([string]$expr) {
    $answer = Invoke-ReleaseCdp 'Runtime.evaluate' @{ expression = $expr; returnByValue = $true; awaitPromise = $true }
    return $answer.result.value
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

  function Install-ReleaseFilePickerFixture {
    [void](Eval @'
(() => {
  window.__rc = { fileInput: null };
  const origClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    if (this.type === 'file') { window.__rc.fileInput = this; return; }
    return origClick.call(this);
  };
  window.__rc.injectBytes = (name, b64, mime) => {
    const input = window.__rc.fileInput;
    if (!input) return 'NOINPUT';
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const dt = new DataTransfer();
    dt.items.add(new File([bytes], name, { type: mime }));
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return 'INJECTED';
  };
  return true;
})()
'@)
  }

  function Invoke-NativeBackupPicker([string]$selector, [string]$filePath, [switch]$Cancel) {
    if (-not $Cancel -and (Test-Path -LiteralPath $filePath)) { throw '原生另存测试文件已存在，拒绝覆盖。' }
    $mainWindow = [Native.OwnedWindow]::FindMain($p.Id)
    if ($mainWindow -eq [IntPtr]::Zero) { throw '找不到本轮正式构建的主窗口。' }
    $knownWindows = [Native.ReleasePicker]::VisibleDialogs()
    $ownedPids = [Collections.Generic.HashSet[uint32]]::new()
    $parentPids = @([uint32]$p.Id)
    while ($parentPids.Count -gt 0) {
      foreach ($parentId in $parentPids) { [void]$ownedPids.Add($parentId) }
      $filter = ($parentPids | ForEach-Object { 'ParentProcessId = ' + $_ }) -join ' OR '
      $parentPids = @(Get-CimInstance Win32_Process -Filter $filter | ForEach-Object { [uint32]$_.ProcessId } | Where-Object { -not $ownedPids.Contains($_) })
    }
    # 只记原生句柄阶段，不替换原生文件操作；阻止兜底下载写到当前账户的下载目录。
    [void](Eval @'
(() => {
  if (window.__releaseNativePicker) {
    window.__releaseNativePicker.phase = 'waiting';
    return true;
  }
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (!this.download.startsWith('localotp-backup-')) return click.call(this);
  };
  window.__releaseNativePicker = { phase: 'waiting' };
  const state = window.__releaseNativePicker;
  const picker = window.showSaveFilePicker.bind(window);
  window.showSaveFilePicker = async options => {
    state.phase = 'choosing';
    try {
      const handle = await picker(options);
      state.phase = 'selected';
      return {
        name: handle.name,
        createWritable: async () => {
          state.phase = 'opening-writer';
          const stream = await handle.createWritable();
          state.phase = 'writer-open';
          return {
            write: data => stream.write(data),
            close: async () => { await stream.close(); state.phase = 'saved'; },
          };
        },
      };
    } catch (error) {
      state.phase = error?.name === 'AbortError' ? 'cancelled' : 'error';
      throw error;
    }
  };
  return true;
})()
'@)
    $selectorLiteral = $selector | ConvertTo-Json -Compress
    $positionJs = @'
(() => {
  const button = document.querySelector(__SELECTOR__);
  if (!button || button.disabled) return null;
  button.scrollIntoView({block:'nearest'});
  const r = button.getBoundingClientRect();
  return {x: r.left + r.width / 2, y: r.top + r.height / 2};
})()
'@
    $position = Eval ($positionJs.Replace('__SELECTOR__', $selectorLiteral))
    if (-not $position) { throw '备份保存按钮不可用。' }
    $point = @{ x = $position.x; y = $position.y; button = 'left'; clickCount = 1 }
    [void](Invoke-ReleaseCdp 'Input.dispatchMouseEvent' ($point + @{ type = 'mousePressed' }))
    [void](Invoke-ReleaseCdp 'Input.dispatchMouseEvent' ($point + @{ type = 'mouseReleased' }))

    $buttonId = if ($Cancel) { 2 } else { 1 }
    $ownedDialogCount = 0
    for ($attempt = 0; $attempt -lt 60; $attempt++) {
      foreach ($window in [Native.ReleasePicker]::VisibleDialogs()) {
        if ($window -in $knownWindows -or
          (-not [Native.ReleasePicker]::IsOwnedBy($window, $mainWindow) -and -not $ownedPids.Contains([Native.ReleasePicker]::ProcessId($window)))) { continue }
        $ownedDialogCount++
        $nameEdit = [Native.ReleasePicker]::FixtureNameEdit($window)
        if ($nameEdit -eq [IntPtr]::Zero) { continue }
        if (-not $Cancel -and -not [Native.ReleasePicker]::Rename($nameEdit, $filePath)) { throw '无法改写本轮原生另存的文件名。' }
        if (-not [Native.ReleasePicker]::ClickAction($window, $buttonId)) { throw '未找到本轮原生另存的确认或取消按钮。' }
        return
      }
      Start-Sleep -Milliseconds 250
    }
    throw "未找到本轮原生另存的文件名控件。归属窗口探测次数=$ownedDialogCount"
  }

  function Stop-ReleaseWindow {
    $window = [Native.OwnedWindow]::FindMain($script:p.Id)
    if ($window -eq [IntPtr]::Zero -or -not [Native.OwnedWindow]::PostMessage($window, 0x0010, [IntPtr]::Zero, [IntPtr]::Zero)) {
      throw '找不到本轮正式构建的主窗口，或未送出 WM_CLOSE。'
    }
    if (-not $script:p.WaitForExit(20000)) { throw '本轮正式构建未在预期时间内退出。' }
    $script:ws.Dispose()
    $script:ws = $null
    $deadline = [Diagnostics.Stopwatch]::StartNew()
    do {
      try { $oldPages = @(Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/list" -TimeoutSec 1) }
      catch { return }
      if (-not ($oldPages | Where-Object { $_.type -eq 'page' -and ([uri]$_.url).Host -eq 'tauri.localhost' })) { return }
      Start-Sleep -Milliseconds 250
    } while ($deadline.Elapsed.TotalSeconds -lt 15)
    throw '旧正式构建的 WebView2 页面仍在调试端口上。'
  }

  function Start-ReleaseWindow {
    $script:p = Start-Process -FilePath $exe -PassThru
    $script:ws = Connect-EmbeddedPage
    if (-not (Wait-WindowFixture "typeof window.__TAURI_INTERNALS__?.invoke==='function' && document.querySelector('#view-locked, article.entry')" 30)) {
      throw '正式构建重新启动后未加载应用界面。'
    }
    Assert-WindowFixtureVault $appDir
  }

  # ── 2. 首启：空会话、零预置、无小字 ──────────────────────────────
  $t = ''
  for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; $t = Text; if ($t -match '添加第一个账号') { break } }
  Check '2.1 首屏直接是空列表' ($t -match '添加第一个账号') ($t.Substring(0, [Math]::Min(120, $t.Length)))
  Check '2.2 不显示未设防/内存小字' ($t -notmatch '未设防|条目只存在内存') ''
  Check '2.3 没有残留占位' ($t -notmatch '正在初始化') ''
  Check '2.4 空态提供添加与恢复' ([bool](Eval "document.querySelector('#empty-state #btn-add-empty')?.getClientRects().length > 0 && document.querySelector('#empty-state #btn-restore-empty')?.getClientRects().length > 0")) ''
  $emptyChrome = [bool](Eval "document.getElementById('empty-state')?.getClientRects().length > 0 && !document.getElementById('foot') && !document.getElementById('entry-count')")
  Check '2.5 空库首屏无需页脚操作区' $emptyChrome ''
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  for ($i = 0; $i -lt 20; $i++) { Start-Sleep -Milliseconds 500; if ([bool](Eval "!!document.getElementById('btn-settings-backup')")) { break } }
  Check '2.6 空库时设置备份入口可达且仍未建库' (([bool](Eval "!!document.getElementById('btn-settings-backup')")) -and (-not (Test-Path $vault))) ''
  [void](Eval "document.querySelector('.dialog .dialog-head button').click(); 1")
  Start-Sleep -Milliseconds 400

  # 首次保存直接使用设备保护，确认本机恢复副本已同步生成。
  Assert-WindowFixtureVault $appDir
  [void](Eval "document.getElementById('btn-add-empty').click(); 1")
  Start-Sleep -Milliseconds 800
  [void](TypeNth '.dialog input[type=text]' 0 'RFC6238 演示')
  Invoke-WindowFixtureButton '#account-optional > summary'
  [void](TypeNth '#account-optional input[type=text]' 0 'vector@example.com')
  [void](TypeNth '.dialog textarea' 0 $DemoSecret)
  Start-Sleep -Milliseconds 800
  Write-Output ("   点击：" + (Click '^保存账号$'))
  if (-not (Wait-WindowFixture "document.querySelectorAll('article.entry').length===1 && !document.querySelector('.dialog')" 90)) {
    throw '首次保存没有直接返回有账号的列表。'
  }
  Check '3.1 直接保存账号后返回列表，库由本机保护' ([bool](Eval "window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.exists && s.protection==='device' && s.state==='unlocked')")) ''
  Check '3.2 隔离 APPDATA 中有加密库和设备保护文件' ((Test-Path -LiteralPath $vault) -and (Test-Path -LiteralPath (Join-Path $dir 'vault.device'))) ''
  $recoveryFile = Join-Path $dir 'vault.recovery.lotp'
  $vaultHash = if (Test-Path -LiteralPath $vault -PathType Leaf) { (Get-FileHash -LiteralPath $vault).Hash } else { 'MISSING' }
  $recoveryHash = if (Test-Path -LiteralPath $recoveryFile -PathType Leaf) { (Get-FileHash -LiteralPath $recoveryFile).Hash } else { 'MISSING' }
  $backupJson = [string](Eval "window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>JSON.stringify(s))")
  $ok32a = ($recoveryHash -ne 'MISSING') -and ($vaultHash -eq $recoveryHash) -and
    [bool](Eval "window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.local_backup_state==='current')")
  Check '3.2a 首次保存自动生成与主库一致的本机恢复副本' $ok32a ''
  if (-not $ok32a) { Write-Host "   3.2a 诊断：vault=$vaultHash recovery=$recoveryHash status=$backupJson files=$((Get-ChildItem -LiteralPath $dir -Name) -join ',')" }
  Stop-ReleaseWindow
  Start-ReleaseWindow
  for ($i = 0; $i -lt 60; $i++) {
    if ([bool](Eval "document.querySelectorAll('article.entry').length===1 && !!document.querySelector('article [data-code]')")) { break }
    Start-Sleep -Milliseconds 500
  }
  Check '3.2b 正常退出并重新启动正式二进制，设备库自动打开原条目' ([bool](Eval "document.querySelectorAll('article.entry').length===1 && document.querySelector('article .issuer')?.textContent.includes('RFC6238') && document.querySelector('#view-locked')?.hidden===true && !document.querySelector('#onboarding-intro')")) ''
  [void](Eval "document.getElementById('btn-settings').click(); 1")
  [void](Eval "document.getElementById('btn-enable-app-lock').click(); 1")
  $a = TypeNth '#app-lock-form input[type=password]' 0 $Master
  $b = TypeNth '#app-lock-form input[type=password]' 1 $Master
  Check '3.3 开启应用锁时输入并确认主口令' ($a -and $b) ''
  [void](Eval "document.getElementById('app-lock-form').requestSubmit(); 1")
  for ($i = 0; $i -lt 120; $i++) {
    Start-Sleep -Milliseconds 500
    if ([bool](Eval "!document.getElementById('app-lock-form') && window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.protection==='password')")) { break }
  }
  $ok34 = [bool](Eval "window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.protection==='password' && document.querySelectorAll('article.entry').length===1)")
  Check '3.4 开启应用锁后仍保留账号并已切到口令保护' $ok34 ''
  if (-not $ok34) {
    $formMsg = [string](Eval "(document.getElementById('app-lock-form')?.querySelector('.msg')?.textContent??'no-form')")
    $statusJson = [string](Eval "window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>JSON.stringify(s))")
    $draftText = [string](Eval "document.getElementById('account-draft-status')?.textContent??'none'")
    Write-Host "   3.4 诊断：form=$formMsg status=$statusJson draft=$draftText"
  }
  [void](Eval "document.querySelector('.dialog .dialog-head button')?.click(); 1")
  if (-not (Wait-WindowFixture "!document.querySelector('.scrim') && document.getElementById('view-locked')?.hidden===true" 30)) { throw '开启应用锁后设置层没有关闭。' }
  $bytes = [IO.File]::ReadAllBytes($vault)
  $head = [Text.Encoding]::ASCII.GetString($bytes, 0, [Math]::Min($bytes.Length, 400))
  Check '3.5 口令模式保管库保留 LOTP1 格式' ($head.StartsWith('LOTP1')) ''
  Check '3.6 正式口令库使用满档 scrypt' ($head -match '"log_n":17' -and $head -match '"key_len":32') ''

  Invoke-WindowFixtureButton '#btn-settings'
  if (-not (Wait-WindowFixture "document.getElementById('btn-settings-backup')" 15)) { throw '找不到备份与恢复入口。' }
  Invoke-WindowFixtureButton '#btn-settings-backup'
  if (-not (Wait-WindowFixture "!document.querySelector('.scrim') && document.getElementById('view-backup')?.hidden===false && document.querySelector('#btn-export-snapshot')?.getClientRects().length>0" 15)) { throw '找不到加密备份导出入口。' }
  $backupDom = [string](Eval "JSON.stringify({status:document.querySelector('#local-backup-status')?.textContent??null,statusVisible:!!document.querySelector('#local-backup-status')?.getClientRects().length,exportText:document.querySelector('#btn-export-snapshot')?.textContent?.trim()??null,exportVisible:!!document.querySelector('#btn-export-snapshot')?.getClientRects().length,restoreText:document.querySelector('#btn-restore-snapshot')?.textContent?.trim()??null,moreOpen:document.querySelector('#backup-more-options')?.open??null,scrim:!!document.querySelector('.scrim'),locked:document.getElementById('view-locked')?.hidden===false,stageHidden:document.getElementById('stage')?.hidden===true,bodyTail:document.body.innerText.slice(-300)})")
  $ok37b = [bool](Eval "document.querySelector('#local-backup-status')?.getClientRects().length>0 && document.querySelector('#btn-export-snapshot')?.textContent.trim()==='导出换机备份' && document.querySelector('#btn-restore-snapshot')?.textContent.trim()==='从备份恢复' && document.querySelector('#backup-more-options')?.open===false")
  Check '3.7b 备份首屏只显示本机状态及两个常用动作' $ok37b ''
  if (-not $ok37b) { Write-Host "   3.7b 诊断：$backupDom" }
  $snapshotFile = Join-Path $dir 'portable-backup-fixture.lotp'
  if ($NativeBackup) {
    Invoke-NativeBackupPicker '#btn-export-snapshot' $snapshotFile
    if (-not (Wait-WindowFixture "window.__releaseNativePicker?.phase==='saved' && document.getElementById('backup-status')?.textContent.includes('上次手动导出')" 45)) {
      $phase = [string](Eval 'window.__releaseNativePicker.phase')
      throw "原生另存操作没有结束。原生句柄阶段=$phase"
    }
    if (-not (Test-Path -LiteralPath $snapshotFile -PathType Leaf)) { throw '原生另存没有写到测试指定的目标文件。' }
    Check '3.7a 原生保存框改名落盘，并以实际文件名报告成功' ([bool](Eval "document.body.innerText.includes('portable-backup-fixture.lotp')")) ''
  } else {
    Save-WindowFixtureBackup $snapshotFile
  }
  $snapshotHeader = [Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($snapshotFile))
  Check '3.7 手动导出的便携备份使用满档 scrypt，库仍由应用锁保护' ($snapshotHeader.StartsWith('LOTP1') -and
    $snapshotHeader -match '"log_n":17' -and [bool](Eval "window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.protection==='password')")) ''
  Invoke-WindowFixtureButton '#btn-back-entries'

  # ── 4. 出码仍然与独立实现一致 ───────────────────────────
  $shown = [string](Eval "(()=>{const n=document.querySelector('[data-code]'); return n?n.textContent.replace(/\s/g,''):''})()")
  $node = (& node (Join-Path $root 'scripts\selftest.mjs') $DemoSecret 2>$null) -join "`n"
  $steps = @([regex]::Matches($node, '^\s+T\S*\s+(\d{6})', 'Multiline') | ForEach-Object { $_.Groups[1].Value })
  Check '4.1 正式构建出的码命中独立实现的 T−1/T/T+1' ($steps -contains $shown) ''
  Check '4.2 磁盘上仍然搜不到种子明文' (([Text.Encoding]::GetEncoding(28591).GetString([IO.File]::ReadAllBytes($vault))) -notmatch 'GEZDGNBVGY') ''

  # ── 4b. 二维码识别：正式 CSP 下 wasm 解码可用 ────────────
  # dev 页面同样吃 CSP（来自 index.html 的 meta，io-check [5] 已实证 meta 下 wasm 可用）；
  # 这段的独有价值是验 release 的组合形态：CSP 由 tauri 以响应头下发 + custom-protocol +
  # 压缩内嵌资源（识别失败 = 头下发的那份 CSP 拦了 wasm，或 wasm 资源没打进产物）。
  Install-ReleaseFilePickerFixture
  $cspMeta = [string](Eval "(()=>{const m=document.querySelector('meta[http-equiv=""Content-Security-Policy""], meta[http-equiv=""content-security-policy""]'); return m? m.content : ''})()")
  Write-Output ("   CSP = " + $(if ($cspMeta) { $cspMeta } else { '（页面无 CSP meta —— 由响应头下发或未启用）' }))
  Check '4b.0 CSP（如以 meta 下发）带 wasm-unsafe-eval' (($cspMeta -eq '') -or ($cspMeta -match 'wasm-unsafe-eval')) $cspMeta
  # 后台窗口会冻结 IPC 回调，等条件时必须泵真实事件（与 smoke/io-check 同一手法）
  Invoke-WindowFixtureButton '#btn-settings'
  if (-not (Wait-WindowFixture "document.getElementById('btn-settings-backup')" 20)) { throw '二维码测试前未打开设置。' }
  Invoke-WindowFixtureButton '#btn-settings-backup'
  if (-not (Wait-WindowFixture "document.getElementById('view-backup')?.hidden===false && document.getElementById('btn-import')" 20)) { throw '二维码测试前未打开备份中心。' }
  Invoke-WindowFixtureButton '#backup-more-options > summary'
  Invoke-WindowFixtureButton '#btn-import'
  if (-not (Wait-WindowFixture "document.getElementById('btn-import-file')" 20)) { throw '二维码测试前未打开导入方式。' }
  Invoke-WindowFixtureButton '#btn-import-file'
  if (-not (Wait-WindowFixture "window.__rc.fileInput" 20)) { throw '二维码测试未进入文件选择步骤。' }
  # fixture PNG = RFC 6238 附录 B 官方演示种子编成的 otpauth:// 链接（tests/qrimport.test.ts 文件头注明生成口径），非真实凭据
  $fixtureB64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes((Join-Path $root 'tests\fixtures\otpauth-rfc-demo.public.png')))
  Check '4b.1 fixture PNG 送进识别管线' (([string](Eval "window.__rc.injectBytes('otpauth-rfc-demo.public.png', '$fixtureB64', 'image/png')")) -eq 'INJECTED') ''
  for ($i = 0; $i -lt 60; $i++) { Start-Sleep -Milliseconds 500; [void](Eval "document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); 1"); if ([bool](Eval "!!document.querySelector('.dialog input[type=checkbox]')")) { break } }
  $qcaps = [string](Eval "(()=>{const p=[...document.querySelectorAll('.dialog p.caps')][0]; return p? p.textContent : ''})()")
  Write-Output "    预览：$qcaps"
  Check '4b.2 正式 CSP 下识别成功并给出 1 条可导入' (($qcaps -match '\u53ef\u5bfc\u5165 1 \u6761') -and ($qcaps -match '\u62d2\u6536 0 \u6761')) $qcaps
  Write-Output ("   点击：" + (Click '^\u5e76\u5165( [0-9]+ \u6761)?$'))
  for ($i = 0; $i -lt 40; $i++) { Start-Sleep -Milliseconds 500; [void](Eval "document.body.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true})); 1"); if (-not [bool](Eval "!!document.querySelector('.dialog')")) { break } }
  $entriesNow = [int](Eval "document.querySelectorAll('article.entry').length")
  Check '4b.3 识别 → 预览 → 并入全链路落库（2 条）' ($entriesNow -eq 2) "entries=$entriesNow"
  # 回到条目页：后面 5.x 的解锁断言看的是条目卡文案，4b 把应用留在了备份中心会匹配不到
  [void](Eval "document.getElementById('btn-back-entries').click(); 1")

  # ── 5. 上锁 / 解锁（满档 scrypt 的真实等待时间） ────────
  Invoke-WindowFixtureButton '#btn-settings'
  if (-not (Wait-WindowFixture "document.getElementById('btn-lock')" 15)) { throw '找不到立即上锁入口。' }
  Invoke-WindowFixtureButton '#settings-lock-options > summary'
  Invoke-WindowFixtureButton '#btn-lock'
  Check '5.1 主动上锁后显示解锁屏' (Wait-WindowFixture "document.getElementById('view-locked')?.hidden===false" 20) ''
  [void](TypeNth '.gate input[type=password]' 0 $Master)
  $sw = [Diagnostics.Stopwatch]::StartNew()
  Write-Output ("   点击：" + (Click '解锁'))
  $unlocked = Wait-WindowFixture "document.getElementById('view-locked')?.hidden===true && [...document.querySelectorAll('article .issuer')].some(n=>n.textContent.includes('RFC6238'))" 60
  $sw.Stop()
  Check '5.2 满档 scrypt 也能正常解锁' $unlocked ''
  Write-Output ("   解锁耗时 {0:N1}s（N=2^17 ≈ 128 MiB，这是设计上的成本，不是卡）" -f $sw.Elapsed.TotalSeconds)

  if ($NativeBackup) {
    Invoke-WindowFixtureButton '#btn-settings'
    if (-not (Wait-WindowFixture "document.getElementById('btn-settings-backup')" 15)) { throw '找不到备份中心入口。' }
    Invoke-WindowFixtureButton '#btn-settings-backup'
    if (-not (Wait-WindowFixture "document.querySelector('#btn-export-snapshot')" 15)) { throw '找不到普通快照导出入口。' }
    $stamp = [string](Eval "localStorage.getItem('localotp.backup.v1')")
    Invoke-NativeBackupPicker '#btn-export-snapshot' -Cancel
    if (-not (Wait-WindowFixture "window.__releaseNativePicker?.phase==='cancelled'" 15)) { throw '原生另存没有报告取消。' }
    Check '5.3 取消原生另存保留上次备份时间及当前解锁状态' ([bool]($stamp -and $stamp -eq [string](Eval "localStorage.getItem('localotp.backup.v1')") -and (Eval "document.getElementById('view-locked')?.hidden===true"))) ''
    Invoke-WindowFixtureButton '#btn-back-entries'
  }

  # 用本轮专属目录模拟设备凭据失效，保留源文件并分别打开两份解锁凭证。
  $previousPasswordHash = (Get-FileHash -LiteralPath $vault).Hash
  $escapeFile = Join-Path $dir 'vault.escape.lotp'
  Invoke-WindowFixtureButton '#btn-settings'
  if (-not (Wait-WindowFixture "document.getElementById('btn-disable-app-lock')" 15)) { throw '关闭应用锁的入口未出现。' }
  Invoke-WindowFixtureButton '#btn-disable-app-lock'
  [void](TypeNth '#app-lock-form input[type=password]' 0 $Master)
  [void](Eval "document.getElementById('app-lock-form').requestSubmit(); true")
  if (-not (Wait-WindowFixture "!document.querySelector('#app-lock-form') && !document.querySelector('.dialog')" 60)) { throw '关闭应用锁的操作未完成。' }
  $escapeHash = if (Test-Path -LiteralPath $escapeFile -PathType Leaf) { (Get-FileHash -LiteralPath $escapeFile).Hash } else { 'MISSING' }
  $escapeNoticed = [bool](Eval "document.body.innerText.includes('vault.escape.lotp')")
  $ok61 = ($escapeHash -ne 'MISSING') -and ($escapeHash -eq $previousPasswordHash) -and $escapeNoticed
  Check '6.1 关闭应用锁保存最新口令版本，应用明确提示已保留' $ok61 ''
  if (-not $ok61) {
    $tail61 = [string](Eval "document.body.innerText.slice(-500)")
    Write-Host "   6.1 诊断：escape=$escapeHash previous=$previousPasswordHash noticed=$escapeNoticed tail=$tail61"
  }
  Stop-ReleaseWindow
  $sidecar = Join-Path $dir 'vault.device'
  $preservedSidecar = Join-Path $dir 'recovery-test-device.lotp'
  $preservedVault = Join-Path $dir 'recovery-test-vault.lotp'
  $preservedRecovery = Join-Path $dir 'recovery-test-auto-backup.lotp'
  $sidecarHash = (Get-FileHash -LiteralPath $sidecar).Hash
  $deviceVaultHash = (Get-FileHash -LiteralPath $vault).Hash
  Move-Item -LiteralPath $sidecar -Destination $preservedSidecar
  Start-ReleaseWindow
  Check '6.2 设备凭据缺失后无法打开设备库，界面提供本机恢复副本提示' (Wait-WindowFixture "document.querySelector('#lock-recovery:not([hidden])')?.textContent.includes('vault.escape.lotp')" 45) ''
  Check '6.3 设备库打开失败没有改动原主库或留存的设备凭据' (((Get-FileHash -LiteralPath $vault).Hash -eq $deviceVaultHash) -and (Get-FileHash -LiteralPath $preservedSidecar).Hash -eq $sidecarHash) ''
  Stop-ReleaseWindow
  Move-Item -LiteralPath $vault -Destination $preservedVault
  Move-Item -LiteralPath $recoveryFile -Destination $preservedRecovery
  Copy-Item -LiteralPath $escapeFile -Destination $vault
  Start-ReleaseWindow
  if (-not (Wait-WindowFixture "document.getElementById('view-locked')?.hidden===false" 30)) { throw '本机恢复副本未显示口令锁屏。' }
  [void](TypeNth '.gate input[type=password]' 0 $Master)
  Invoke-WindowFixtureButton '#lk-btn'
  Check '6.4 本机恢复副本可以用关闭应用锁时的口令解锁，保留当时的两条账号' (Wait-WindowFixture "document.getElementById('view-locked')?.hidden===true && document.querySelectorAll('article.entry').length===2" 45) ''
  Stop-ReleaseWindow
  Move-Item -LiteralPath $vault -Destination (Join-Path $dir 'recovery-test-opened-escape.lotp')
  if (Test-Path -LiteralPath $recoveryFile -PathType Leaf) {
    Move-Item -LiteralPath $recoveryFile -Destination (Join-Path $dir 'recovery-test-escape-auto-backup.lotp')
  }
  Start-ReleaseWindow
  if (-not (Wait-WindowFixture "document.getElementById('btn-restore-empty')" 30)) { throw '待恢复快照的测试库没有显示空列表。' }
  Install-ReleaseFilePickerFixture
  $initialSnapshotHash = (Get-FileHash -LiteralPath $snapshotFile).Hash
  $snapshotBase64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($snapshotFile))
  Invoke-WindowFixtureButton '#btn-restore-empty'
  if (-not (Wait-WindowFixture "window.__rc.fileInput" 15)) { throw '从空列表恢复未进入选文件步骤。' }
  if ((Eval "window.__rc.injectBytes('portable-backup-fixture.lotp', '$snapshotBase64', 'application/octet-stream')") -ne 'INJECTED') { throw '手动导出的快照未进入恢复流程。' }
  if (-not (Wait-WindowFixture "document.querySelector('#restore-snapshot-form input[type=password]')" 20)) { throw '快照恢复没有要求输入口令。' }
  [void](TypeNth '#restore-snapshot-form input[type=password]' 0 $Master)
  [void](Eval "document.getElementById('restore-snapshot-form').requestSubmit(); true")
  $snapshotRestored = Wait-WindowFixture "!document.querySelector('#restore-snapshot-form') && document.querySelectorAll('article.entry').length===1" 60
  Check '6.5 空列表能用手动导出的加密快照和原口令恢复一条账号，快照原文件未改动' ($snapshotRestored -and (Get-FileHash -LiteralPath $snapshotFile).Hash -eq $initialSnapshotHash) ''
  Check '6.6 恢复副本与首份快照验收后仍保留原设备库与设备凭据' (((Get-FileHash -LiteralPath $preservedVault).Hash -eq $deviceVaultHash) -and (Get-FileHash -LiteralPath $preservedSidecar).Hash -eq $sidecarHash) ''
} finally {
  if ($ws) { $ws.Dispose() }
  if ($p -and -not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
  $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $priorArgs
  $env:WEBVIEW2_USER_DATA_FOLDER = $priorProfile
  $view = Get-Item -LiteralPath $viewDir -Force -ErrorAction SilentlyContinue
  if ($view -and $view.Parent.FullName -ieq [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($env:TEMP)) -and
      $view.Name -match '^localotp-release-view-[0-9a-f]{32}$' -and -not ($view.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    for ($i = 0; $i -lt 20; $i++) {
      try { Remove-Item -LiteralPath $view.FullName -Recurse -Force -ErrorAction Stop; break } catch { Start-Sleep -Milliseconds 250 }
    }
    if (Test-Path -LiteralPath $viewDir) { Write-Output '本轮临时 WebView2 软件缓存尚未释放。' }
  }
  if ($junctionCreated) {
    $link = Get-Item -LiteralPath $appDir -Force -ErrorAction SilentlyContinue
    if ($link -and $link.LinkType -eq 'Junction' -and [IO.Path]::GetFullPath($link.LinkTarget) -ieq $dir) {
      [IO.Directory]::Delete($appDir, $false)
    } else {
      throw '本轮临时链接的目标无法确认，目录保留。'
    }
  }
  $owned = Get-Item -LiteralPath $dir -Force -ErrorAction SilentlyContinue
  if ($owned -and -not ($owned.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
      $owned.FullName -ieq [IO.Path]::GetFullPath($dir) -and (Test-Path -LiteralPath $marker -PathType Leaf)) {
    foreach ($name in 'vault.lotp', 'vault.lotp.bak', 'vault.device', 'vault.escape.lotp', 'vault.recovery.lotp',
        'portable-backup-fixture.lotp', 'recovery-test-device.lotp', 'recovery-test-vault.lotp', 'recovery-test-auto-backup.lotp',
        'recovery-test-opened-escape.lotp', 'recovery-test-escape-auto-backup.lotp', 'clock.json') {
      $file = Join-Path $owned.FullName $name
      if (Test-Path -LiteralPath $file -PathType Leaf) { Remove-Item -LiteralPath $file -Force }
    }
    Remove-Item -LiteralPath $marker
    [IO.Directory]::Delete($owned.FullName, $false)
  } else {
    Write-Output '测试目录所有权无法核对，已保留。'
    $fail++
  }
}

Write-Output ''
if ($fail -eq 0) { Write-Output '═══ 正式构建体检通过 ═══' } else { Write-Output "═══ 正式构建体检失败 $fail 项 ═══" }
exit $fail
