// cache.ts 单测：TTL 缓存、每日计数器、日期键。

import test from 'node:test'
import assert from 'node:assert/strict'
import { TTLCache, DailyCounter, todayKey } from '../lib/cache.js'

test('TTLCache：存取与命中', () => {
  const cache = new TTLCache(1000)
  assert.equal(cache.get('a'), undefined)
  cache.set('a', { x: 1 })
  assert.deepEqual(cache.get('a'), { x: 1 })
})

test('TTLCache：TTL 过期后返回 undefined', async () => {
  const cache = new TTLCache(30)
  cache.set('k', 'v')
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(cache.get('k'), undefined)
})

test('TTLCache：超容量时淘汰最早写入的一半', () => {
  const cache = new TTLCache(60_000, 4)
  for (let i = 0; i < 4; i++) cache.set(`k${i}`, i)
  // 第 5 次写入触发淘汰：最早的 k0、k1 被清掉
  cache.set('k4', 4)
  assert.equal(cache.get('k0'), undefined)
  assert.equal(cache.get('k1'), undefined)
  assert.equal(cache.get('k2'), 2)
  assert.equal(cache.get('k4'), 4)
})

test('DailyCounter：按日累计', () => {
  const c = new DailyCounter()
  assert.equal(c.incr('2026-12-05', 'search'), 1)
  assert.equal(c.incr('2026-12-05', 'search'), 2)
  assert.equal(c.incr('2026-12-05', 'weather'), 1)
  assert.deepEqual(c.snapshot(), { search: 2, weather: 1 })
})

test('DailyCounter：跨日自动清零', () => {
  const c = new DailyCounter()
  c.incr('2026-12-05', 'search')
  c.incr('2026-12-05', 'search')
  assert.equal(c.incr('2026-12-06', 'search'), 1)
  assert.deepEqual(c.snapshot(), { search: 1 })
})

test('DailyCounter：告警标记随日滚动重置', () => {
  const c = new DailyCounter()
  c.incr('2026-12-05', 'search')
  c.markAlerted('search')
  assert.equal(c.hasAlerted('search'), true)
  c.incr('2026-12-06', 'search')
  assert.equal(c.hasAlerted('search'), false)
})

test('todayKey：YYYY-MM-DD 本地时区格式', () => {
  assert.match(todayKey(new Date(2026, 11, 5)), /^2026-12-05$/)
})
