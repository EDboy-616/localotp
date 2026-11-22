/**
 * 启动入口。P4 之前这里只是一个自检页：确认 core 已正确加载、能出码、时钟状态可用。
 * 真正的列表 / 编辑器 / 锁屏在 P4 落地（src/ui/*），届时本文件只做装配。
 */

import { describeClock, EMPTY_CLOCK, trustedNowMs } from './core/clock.js'
import { decodeBase32 } from './core/base32.js'
import { totp } from './core/totp.js'

const RFC_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' // ASCII "12345678901234567890"

async function boot(): Promise<void> {
  const host = document.getElementById('app')
  if (!host) return

  const decoded = decodeBase32(RFC_SECRET)
  if (!decoded.ok) {
    host.textContent = `自检失败：${decoded.error}`
    return
  }

  const now = trustedNowMs(EMPTY_CLOCK)
  const code = await totp(decoded.bytes, now, { digits: 6, period: 30 })
  const status = describeClock(EMPTY_CLOCK, now)

  host.innerHTML = [
    '<h1>LocalOTP</h1>',
    '<p class="muted">P1 骨架自检（UI 将在 P4 落地，出厂为空库）</p>',
    `<p>RFC 6238 官方向量密钥自检：<code>${code}</code>（6 位，30 秒）</p>`,
    `<p>时钟：${status.message}</p>`,
    '<p class="muted">此刻没有任何用户数据。</p>',
  ].join('\n')
}

void boot()
