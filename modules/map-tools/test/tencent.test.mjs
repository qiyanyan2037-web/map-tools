// tencent.ts 单测：polyline 差分解压、地图链接、统一请求封装（含 503 配额降级）。

import test from 'node:test'
import assert from 'node:assert/strict'
import { decompressPolyline, placeLink, routeLink, callTencent, QuotaError } from '../lib/tencent.js'

test('decompressPolyline：官方差分公式 coors[i] = coors[i-2] + coors[i]/1000000', () => {
  // 手算：i=2: 116.37+50000/1e6=116.42；i=3: 39.96+30000/1e6=39.99；
  //       i=4: 116.42+20000/1e6=116.44；i=5: 39.99+10000/1e6=40.00
  const points = decompressPolyline('116.37,39.96,50000,30000,20000,10000')
  assert.deepEqual(points, [
    [116.37, 39.96],
    [116.42, 39.99],
    [116.44, 40.0],
  ])
})

test('decompressPolyline：单点串与空串', () => {
  assert.deepEqual(decompressPolyline('116.37,39.96'), [[116.37, 39.96]])
  assert.deepEqual(decompressPolyline(''), [])
})

test('placeLink：定位单个地点的 marker 链接', () => {
  const link = placeLink(39.9, 116.4, '北京南站', '北京市东城区永定门外大街')
  assert.ok(link.startsWith('https://apis.map.qq.com/uri/v1/marker?marker='))
  assert.ok(decodeURIComponent(link).includes('coord:39.9,116.4'))
  assert.ok(decodeURIComponent(link).includes('title:北京南站'))
  assert.ok(decodeURIComponent(link).includes('addr:北京市东城区永定门外大街'))
  assert.ok(link.includes('referer=map-tools'))
})

test('routeLink：起终点 + 出行方式都写进导航链接', () => {
  const link = routeLink(
    'walking',
    { lat: 40.087084, lng: 116.455473, name: '天安门' },
    { lat: 40.065433, lng: 116.409517, name: '三里屯太古里' },
  )
  assert.ok(link.startsWith('https://apis.map.qq.com/uri/v1/routeplan?'))
  assert.ok(link.includes('type=walk'))
  assert.ok(link.includes('fromcoord=40.087084,116.455473'))
  assert.ok(link.includes('tocoord=40.065433,116.409517'))
  assert.ok(link.includes(encodeURIComponent('天安门')))
  assert.ok(link.includes(encodeURIComponent('三里屯太古里')))
})

test('routeLink：没有名称时仍带坐标，不留 title=位置', () => {
  const link = routeLink('transit', { lat: 39.9, lng: 116.4 }, { lat: 39.95, lng: 116.45 })
  assert.ok(link.includes('type=bus'))
  assert.ok(!link.includes('from='))
  assert.ok(link.includes('fromcoord=39.9,116.4'))
})

/** 构造伪 http 服务，模拟腾讯响应 */
function fakeHttp(body, status = 200) {
  return {
    fetch: async (url) =>
      new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
  }
}

test('callTencent：成功返回 data 字段且带 key 参数', async () => {
  const seen = []
  const http = {
    fetch: async (url) => {
      seen.push(String(url))
      return new Response(JSON.stringify({ status: 0, message: 'query ok', data: { ok: 1 } }), { status: 200 })
    },
  }
  const data = await callTencent(http, 'TESTKEY', '/ws/geocoder/v1', { address: '北京' })
  assert.deepEqual(data, { ok: 1 })
  assert.ok(seen[0].startsWith('https://apis.map.qq.com/ws/geocoder/v1?'))
  assert.ok(seen[0].includes('address=%E5%8C%97%E4%BA%AC'))
  assert.ok(seen[0].includes('key=TESTKEY'))
})

test('callTencent：HTTP 503 抛 QuotaError（额度用尽）', async () => {
  await assert.rejects(callTencent(fakeHttp({}, 503), 'K', '/ws/place/v1/search', {}), QuotaError)
})

test('callTencent：业务 status 121/120 抛 QuotaError（腾讯用 200 伪装额度超限）', async () => {
  const err = await callTencent(fakeHttp({ status: 121, message: '此key每日调用量已达到上限' }), 'K', '/x', {}).then(
    () => null,
    (e) => e,
  )
  assert.ok(err instanceof QuotaError)
  assert.equal(err.code, 121)
  assert.match(err.message, /121.*此key每日调用量已达到上限/)
})

test('callTencent：业务 status 非额度错误抛带状态码的错误', async () => {
  await assert.rejects(
    callTencent(fakeHttp({ status: 347, message: '未知的错误' }), 200, '/x', {}),
    /347.*未知的错误/,
  )
})

test('callTencent：result 信封也能取到载荷（geocoder/route/weather 都用 result）', async () => {
  const data = await callTencent(
    fakeHttp({ status: 0, message: 'Success', result: { location: { lat: 39.9, lng: 116.4 } } }),
    'K',
    '/ws/geocoder/v1/',
    {},
  )
  assert.deepEqual(data, { location: { lat: 39.9, lng: 116.4 } })
})

test('callTencent：非 2xx 非 503 抛 HTTP 错误', async () => {
  await assert.rejects(callTencent(fakeHttp('oops', 500), 'K', '/x', {}), /HTTP 500/)
})

