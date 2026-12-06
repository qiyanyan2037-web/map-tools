// src/*.ts → lib/（后台），client/*.ts → dist/（面板）。
// 沿用官方模板的构建脚本；本插件无面板，只编译 src。

import { execFileSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const TSC = join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc')
if (!existsSync(TSC)) throw new Error('没装依赖：先在模块目录跑 pnpm install')

rmSync(join(ROOT, 'lib'), { recursive: true, force: true })
rmSync(join(ROOT, 'dist'), { recursive: true, force: true })

execFileSync(process.execPath, [TSC, '-p', join(ROOT, 'tsconfig.json')], { stdio: 'inherit' })

console.log('[build] src → lib 完成')
