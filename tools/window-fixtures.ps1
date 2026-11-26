# 真窗口脚本共用的临时库隔离与首次备份夹具。
function New-WindowFixtureVault([string]$Path) {
  $tempPath = [IO.Path]::TrimEndingDirectorySeparator((Resolve-Path -LiteralPath $env:TEMP).ProviderPath)
  $absolute = [IO.Path]::GetFullPath($Path)
  $parent = Get-Item -LiteralPath (Split-Path -Parent $absolute) -Force
  if ($parent.FullName -ine $tempPath -or (Get-Item -LiteralPath $absolute -Force -ErrorAction SilentlyContinue)) {
    throw '测试库必须是 TEMP 下尚不存在的直接子目录。'
  }
  for (; $null -ne $parent; $parent = $parent.Parent) {
    if ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw '测试 TEMP 路径包含重解析点。' }
  }
  $directory = New-Item -ItemType Directory -Path $absolute
  $marker = Join-Path $directory.FullName ('.window-fixture-' + [guid]::NewGuid().ToString('N'))
  [IO.File]::WriteAllText($marker, '')
  return @{ Path = $directory.FullName; TempPath = $tempPath; Marker = $marker }
}

function Remove-WindowFixtureVault($Fixture) {
  if (-not $Fixture) { return }
  $owned = Get-Item -LiteralPath $Fixture.Path -Force -ErrorAction SilentlyContinue
  if (-not $owned) { return }
  if ($owned.FullName -ine $Fixture.Path -or $owned.Parent.FullName -ine $Fixture.TempPath -or
      ($owned.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      -not (Test-Path -LiteralPath $Fixture.Marker -PathType Leaf)) {
    throw '测试库目录所有权无法核对，目录保留。'
  }
  for ($attempt = 0; $attempt -lt 20; $attempt++) {
    try {
      Remove-Item -LiteralPath $owned.FullName -Recurse -Force -ErrorAction Stop
      return
    } catch {
      if ($attempt -eq 19) { throw }
      Start-Sleep -Milliseconds 250
    }
  }
}

function Assert-WindowFixtureVault([string]$ExpectedDirectory) {
  $actual = [string](Eval "window.__TAURI_INTERNALS__.invoke('vault_path')")
  if ([IO.Path]::GetFullPath($actual) -ine (Join-Path $ExpectedDirectory 'vault.lotp')) {
    throw '产品实际库路径不在已验证的隔离目录。'
  }
}

function Wait-WindowFixture([string]$Condition, [int]$Seconds = 45) {
  $timer = [Diagnostics.Stopwatch]::StartNew()
  do {
    if ([bool](Eval "(()=>{document.body?.dispatchEvent(new MouseEvent('pointerdown',{bubbles:true}));return Boolean($Condition)})()")) { return $true }
    Start-Sleep -Milliseconds 250
  } while ($timer.Elapsed.TotalSeconds -lt $Seconds)
  return $false
}

function Invoke-WindowFixtureButton([string]$Selector) {
  $selectorLiteral = $Selector | ConvertTo-Json -Compress
  if (-not [bool](Eval "(()=>{const button=document.querySelector($selectorLiteral);if(!button || button.disabled || !button.getClientRects().length)return false;button.click();return true})()")) {
    throw "测试按钮不可用：$Selector"
  }
}

function Initialize-WindowFixtureGate([string]$Passphrase, [switch]$PasswordOnly) {
  if (-not (Wait-WindowFixture "document.querySelector('#device-init-gate[open]')" 15)) { throw '首次备份闸门没有打开。' }
  $route = if ($PasswordOnly) { '#device-gate-password' } else { '#device-gate-backup' }
  Invoke-WindowFixtureButton $route
  $value = $Passphrase | ConvertTo-Json -Compress
  if (-not [bool](Eval "(()=>{const fields=document.querySelectorAll('#device-init-gate input[type=password]');if(fields.length!==2)return false;for(const input of fields){input.value=$value;input.dispatchEvent(new Event('input',{bubbles:true}));}return true})()")) {
    throw '首次备份闸门没有显示两份口令输入。'
  }
  Invoke-WindowFixtureButton '#device-gate-prepare'
  if ($PasswordOnly) {
    if (-not (Wait-WindowFixture "!document.querySelector('#device-init-gate')" 90)) { throw '使用主口令的分支没有完成。' }
  } elseif (-not (Wait-WindowFixture "document.querySelector('#first-backup-save:not([disabled])')" 90)) {
    throw '首次备份没有进入独立的保存步骤。'
  }
}

function Save-WindowFixtureBackup([string]$SnapshotPath, [switch]$Cancel) {
  if (-not $Cancel -and (Test-Path -LiteralPath $SnapshotPath)) { throw '首次备份夹具文件已存在，拒绝覆盖。' }
  $cancelLiteral = ([bool]$Cancel).ToString().ToLowerInvariant()
  $shim = @'
(() => {
  const before = window.showSaveFilePicker;
  const fixture = { calls: 0, pending: false, data: null, finish: null };
  window.__fixtureFirstBackup = fixture;
  window.showSaveFilePicker = async function (opts) {
    if (!opts?.suggestedName?.startsWith('localotp-first-backup-')) return before.call(window, opts);
    fixture.calls++;
    if (__CANCEL__) throw new DOMException('cancelled in test', 'AbortError');
    return {
      name: 'first-backup-fixture.lotp',
      createWritable: async () => ({
        write: async (blob) => { fixture.data = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result.split(',')[1]);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob);
        }); },
        close: async () => new Promise(resolve => {
          fixture.finish = () => { fixture.data = null; resolve(); };
          fixture.pending = true;
        }),
      }),
    };
  };
  fixture.restore = () => {
    if (before === undefined) delete window.showSaveFilePicker;
    else window.showSaveFilePicker = before;
    delete window.__fixtureFirstBackup;
  };
  return true;
})()
'@
  [void](Eval ($shim.Replace('__CANCEL__', $cancelLiteral)))
  try {
    Invoke-WindowFixtureButton '#first-backup-save'
    if (-not $Cancel) {
      if (-not (Wait-WindowFixture "window.__fixtureFirstBackup?.pending" 30)) { throw '首次备份没有写入测试保存句柄。' }
      $stillPassword = [bool](Eval "window.__TAURI_INTERNALS__.invoke('vault_status').then(s=>s.exists && s.protection==='password')")
      if (-not $stillPassword) { throw '首份快照确认写入前已经切换了库保护。' }
      $bytes = [Convert]::FromBase64String([string](Eval 'window.__fixtureFirstBackup.data'))
      if ($bytes.Length -lt 5 -or [Text.Encoding]::ASCII.GetString($bytes, 0, 5) -ne 'LOTP1') { throw '首次备份没有产生 LOTP1 密文。' }
      $file = [IO.File]::Open($SnapshotPath, [IO.FileMode]::CreateNew)
      try { $file.Write($bytes); $file.Flush($true) } finally { $file.Dispose() }
      [void](Eval 'window.__fixtureFirstBackup.finish(); true')
    }
    if ($Cancel -and (Wait-WindowFixture "document.querySelector('#first-backup-keep-password:not([disabled])')" 4)) {
      Invoke-WindowFixtureButton '#first-backup-keep-password'
    }
    if (-not (Wait-WindowFixture "!document.querySelector('#device-init-gate')" 90)) { throw '首次备份闸门没有结束。' }
    if (-not [bool](Eval 'window.__fixtureFirstBackup.calls === 1')) { throw '首次备份没有恰好调用一次保存句柄。' }
  } finally {
    [void](Eval 'window.__fixtureFirstBackup?.restore(); true')
  }
}
