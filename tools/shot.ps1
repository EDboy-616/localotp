<#
  开发期辅助：把 LocalOTP 的窗口截下来存成 PNG，用来验证「首启是设置主口令、
  建库后是空列表」这类只能靠肉眼确认的事情。不属于产品代码，只在 dev 用。

  用法：  pwsh -File tools/shot.ps1 [-Out path.png] [-Process localotp]
#>
param(
  [string]$Out = "$PSScriptRoot\..\shot.png",
  [string]$Process = 'localotp',
  [int]$Id = 0
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

Add-Type -Language CSharp @'
using System;
using System.Runtime.InteropServices;
public struct RECT { public int Left, Top, Right, Bottom; }
public static class Win32Shot {
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
}
'@

$proc = Get-Process -Name $Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero } | Select-Object -First 1
if (-not $proc) { Write-Error "找不到进程 $Process 的窗口（应用没起来，或者 exe 名字不对）"; exit 2 }

$h = $proc.MainWindowHandle
if ([Win32Shot]::IsIconic($h)) { [void][Win32Shot]::ShowWindow($h, 9) }  # 最小化时 PrintWindow 拿不到内容

$rect = New-Object RECT
[void][Win32Shot]::GetWindowRect($h, [ref]$rect)
$w = $rect.Right - $rect.Left
$hh = $rect.Bottom - $rect.Top
if ($w -le 0 -or $hh -le 0) { Write-Error "窗口尺寸异常：$w x $hh"; exit 3 }

# PrintWindow 而不是 CopyFromScreen：后者会把压在上面的别的窗口一起拍进来，
# 也会把本机其它文档的内容误当成界面；PW_RENDERFULLCONTENT(2) 才拍得到 WebView2 自己。
$bmp = New-Object System.Drawing.Bitmap($w, $hh, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
$ok = [Win32Shot]::PrintWindow($h, $hdc, 2)
$g.ReleaseHdc($hdc)
$g.Dispose()
if (-not $ok) { Write-Error 'PrintWindow 返回 false' ; exit 4 }

$full = (Resolve-Path $Out -ErrorAction SilentlyContinue)
$outPath = if ($full) { $full.Path } else { [System.IO.Path]::GetFullPath($Out) }
$bmp.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()

$dpi = [Win32Shot]::GetDpiForWindow($h)
Write-Output ("title  = " + $proc.MainWindowTitle)
Write-Output ("rect   = " + "$($rect.Left),$($rect.Top) ${w}x${hh} dpi=$dpi")
Write-Output ("saved  = $outPath")
