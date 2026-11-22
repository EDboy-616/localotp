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
