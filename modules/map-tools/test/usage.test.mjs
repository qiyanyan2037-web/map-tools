// usage.ts 单测：map用量 文本格式化。

import test from 'node:test'
import assert from 'node:assert/strict'
import { formatUsage } from '../src-transform/usage.js'

test('formatUsage：用量、百分比封顶与总计', () => {
  const state = { counter: { snapshot: () => ({ search: 150, weather: 1 }) } }
  const out = formatUsage(state, '2026-12-05')
  assert.match(out, /地图接口用量（2026-12-05）/)
  assert.match(out, /地点搜索（含详情）：150\/200（75%）/)
  assert.match(out, /关键词提示：0\/6000（0%）/)
  assert.match(out, /天气：1\/6000（0%）/)
  assert.match(out, /今日总调用：151 次/)
})

test('formatUsage：超 100% 时封顶显示', () => {
  const state = { counter: { snapshot: () => ({ search: 250 }) } }
  const out = formatUsage(state, '2026-12-05')
  assert.match(out, /地点搜索（含详情）：250\/200（100%）/)
})

test('formatUsage：空计数也能渲染全部行', () => {
  const out = formatUsage({ counter: { snapshot: () => ({}) } }, '2026-12-06')
  assert.equal((out.match(/\//g) ?? []).length >= 10, true)
  assert.match(out, /今日总调用：0 次/)
})
