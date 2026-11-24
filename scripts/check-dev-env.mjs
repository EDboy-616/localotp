#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'

const root = process.cwd()
if (process.platform === 'win32') {
  const cargoBin = join(process.env.USERPROFILE ?? '', '.cargo', 'bin')
  if (existsSync(cargoBin)) process.env.PATH = `${cargoBin}${delimiter}${process.env.PATH ?? ''}`
}

const expected = { node: 24, pnpm: 11, rust: [1, 85] }
const pnpmCommand = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
const failures = []
const warnings = []

function run(command, args = []) {
  const isWindowsCmd = process.platform === 'win32' && command.toLowerCase().endsWith('.cmd')
  const result = isWindowsCmd
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', `${command} ${args.join(' ')}`], { cwd: root, encoding: 'utf8', windowsHide: true })
    : spawnSync(command, args, { cwd: root, encoding: 'utf8', windowsHide: true })
  if (result.error) return { ok: false, text: result.error.message }
  return { ok: result.status === 0, text: `${result.stdout ?? ''}${result.stderr ?? ''}`.trim() }
}

function major(version) {
  const match = /(\d+)/.exec(version)
  return match ? Number(match[1]) : 0
}

function rustAtLeast(version, [minMajor, minMinor]) {
  const match = /rustc\s+(\d+)\.(\d+)/.exec(version)
  if (!match) return false
  const currentMajor = Number(match[1])
  const currentMinor = Number(match[2])
  return currentMajor > minMajor || (currentMajor === minMajor && currentMinor >= minMinor)
}

function checkVersion(name, command, args, wanted) {
  const result = run(command, args)
  if (!result.ok) {
    failures.push(`${name}: 未安装或无法执行（${result.text || command}）`)
    return
  }
  console.log(`${name.padEnd(8)} ${result.text.split(/\r?\n/)[0]}`)
  if (typeof wanted === 'number' && major(result.text) !== wanted) {
    failures.push(`${name}: 需要 ${wanted}.x，当前为 ${result.text.split(/\r?\n/)[0]}`)
  }
}

console.log('LocalOTP 开发环境自检')
checkVersion('Node', 'node', ['--version'], expected.node)
checkVersion('pnpm', pnpmCommand, ['--version'], expected.pnpm)

const rustc = run('rustc', ['--version'])
if (!rustc.ok) {
  failures.push(`Rust: 未安装或无法执行（${rustc.text || 'rustc'}）`)
} else {
  console.log(`Rust     ${rustc.text.split(/\r?\n/)[0]}`)
  if (!rustAtLeast(rustc.text, expected.rust)) failures.push(`Rust: 需要 >= ${expected.rust.join('.')}`)
}
checkVersion('Cargo', 'cargo', ['--version'])
checkVersion('rustfmt', 'rustfmt', ['--version'])
checkVersion('Clippy', 'cargo', ['clippy', '--version'])

const hostTarget = {
  win32: process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc',
  darwin: process.arch === 'arm64' ? 'aarch64-apple-darwin' : 'x86_64-apple-darwin',
  linux: process.arch === 'arm64' ? 'aarch64-unknown-linux-gnu' : 'x86_64-unknown-linux-gnu',
}[process.platform]
if (!hostTarget) {
  warnings.push(`当前平台 ${process.platform}-${process.arch} 尚未纳入自动目标映射，请手动确认 Rust target。`)
} else {
  const targets = run('rustup', ['target', 'list', '--installed'])
  if (!targets.ok) failures.push(`rustup: 无法列出已安装 target（${targets.text}）`)
  else if (!targets.text.split(/\r?\n/).includes(hostTarget)) failures.push(`Rust target 缺失：${hostTarget}（运行 rustup target add ${hostTarget}）`)
  else console.log(`Target   ${hostTarget}`)
}

const tauri = run(pnpmCommand, ['tauri', '--version'])
if (!tauri.ok) warnings.push(`Tauri CLI 不可用：先运行 pnpm install（${tauri.text.split(/\r?\n/)[0] || 'pnpm tauri'}）`)
else console.log(`Tauri    ${tauri.text.split(/\r?\n/)[0]}`)

if (process.platform === 'win32') {
  console.log('Windows  需要 MSVC Build Tools + WebView2 Runtime；正式安装包仍只用 pnpm tauri build。')
} else if (process.platform === 'darwin') {
  const xcode = run('xcrun', ['--show-sdk-path'])
  if (!xcode.ok) failures.push('macOS: 缺少 Xcode Command Line Tools（xcode-select --install）')
  else console.log(`macOS    SDK ${xcode.text}`)
} else {
  const webkit = run('pkg-config', ['--exists', 'webkit2gtk-4.1'])
  if (!webkit.ok) warnings.push('Linux: 未检测到 webkit2gtk-4.1 开发包；Tauri 桌面构建前需安装。')
}

console.log('\n移动端内核目标（按需安装，不阻塞当前桌面开发）：')
console.log('  Android: aarch64-linux-android, armv7-linux-androideabi, x86_64-linux-android')
console.log('  iOS:     aarch64-apple-ios, aarch64-apple-ios-sim, x86_64-apple-ios')
console.log('  iOS 真机/模拟器构建必须在 macOS + Xcode 环境完成。')

if (warnings.length) {
  console.log('\n提醒：')
  for (const warning of warnings) console.log(`  - ${warning}`)
}
if (failures.length) {
  console.error('\n环境自检失败：')
  for (const failure of failures) console.error(`  - ${failure}`)
  process.exitCode = 1
} else {
  console.log('\n环境自检通过。')
}
