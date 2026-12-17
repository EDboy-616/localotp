// 把 src/styles.css 压缩为单行（esbuild，经 vite 自带的 transformWithEsbuild）。
// 用法：pnpm minify:css。修改样式前可先格式化展开，改完跑本脚本恢复紧凑形态，再 pnpm build。
import fs from 'node:fs'
import { transformWithEsbuild } from 'vite'

const target = new URL('../src/styles.css', import.meta.url)
const src = fs.readFileSync(target, 'utf8')
const { code } = await transformWithEsbuild(src, 'styles.css', { loader: 'css', minify: true })
const out = code.trimEnd()
fs.writeFileSync(target, out, 'utf8')
console.log(`styles.css ${Buffer.byteLength(src)} -> ${Buffer.byteLength(out)} bytes`)