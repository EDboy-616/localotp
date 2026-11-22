/// <reference types="vitest/config" />
import { defineConfig } from 'vite'

// Tauri 前端要求：不要清屏（会盖掉 Rust 编译错误），产物用相对路径便于 file/自定义协议加载。
export default defineConfig({
  clearScreen: false,
  base: './',
  envPrefix: ['VITE_', 'TAURI_'],
  server: {
    port: 5173,
    strictPort: true,
    // 不忽略 src-tauri/ 的话，chokidar 会去 watch target/ 里正在被链接器占用的 .exe，
    // 直接 EBUSY 把 vite 打崩、连带 tauri dev 退出（Tauri 官方模板也这么写）。
    // 另外编辑器是「先写同目录临时文件再 rename」的原子保存，那些 .tmp 被 watch 到同样
    // 会 EBUSY 崩掉 dev server —— 这两类必须都排除。
    watch: {
      ignored: [
        '**/src-tauri/**',
        '**/dist/**',
        '**/*.lotp',
        '**/clock.json',
        '**/*.tmp',
        '**/*.tmpdir/**',
        '**/.*/**',
      ],
    },
    host: '127.0.0.1',
  },
  build: {
    target: 'es2022',
    sourcemap: false,
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
})
