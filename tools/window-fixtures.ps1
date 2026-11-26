# 真窗口脚本共用的临时库隔离与备份导出夹具。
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

function Save-WindowFixtureBackup([string]$SnapshotPath) {
  if (Test-Path -LiteralPath $SnapshotPath) { throw '备份夹具文件已存在，拒绝覆盖。' }
  $snapshotName = (Split-Path -Leaf $SnapshotPath) | ConvertTo-Json -Compress
  $shim = @'
(() => {
  const before = window.showSaveFilePicker;
  const fixture = { calls: 0, pending: false, data: null, finish: null };
  window.__fixtureBackup = fixture;
  window.showSaveFilePicker = async function (opts) {
    if (!opts?.suggestedName?.startsWith('localotp-backup-')) return before?.call(window, opts);
    fixture.calls++;
    return {
      name: __SNAPSHOT_NAME__,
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
    delete window.__fixtureBackup;
  };
  return true;
})()
'@
  [void](Eval ($shim.Replace('__SNAPSHOT_NAME__', $snapshotName)))
  try {
    Invoke-WindowFixtureButton '#btn-export-snapshot'
    if (-not (Wait-WindowFixture "window.__fixtureBackup?.pending" 30)) { throw '没有写入测试备份保存句柄。' }
    $bytes = [Convert]::FromBase64String([string](Eval 'window.__fixtureBackup.data'))
    if ($bytes.Length -lt 5 -or [Text.Encoding]::ASCII.GetString($bytes, 0, 5) -ne 'LOTP1') { throw '没有导出 LOTP1 密文。' }
    $file = [IO.File]::Open($SnapshotPath, [IO.FileMode]::CreateNew)
    try { $file.Write($bytes); $file.Flush($true) } finally { $file.Dispose() }
    [void](Eval 'window.__fixtureBackup.finish(); true')
    if (-not (Wait-WindowFixture "document.getElementById('backup-status')?.textContent.includes('上次手动导出')" 30)) {
      throw '应用没有报告备份已保存。'
    }
    if (-not [bool](Eval 'window.__fixtureBackup.calls === 1')) { throw '备份没有恰好调用一次保存句柄。' }
  } finally {
    [void](Eval 'window.__fixtureBackup?.restore(); true')
  }
}
