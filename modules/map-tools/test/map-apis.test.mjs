// M2 API 封装与格式化单测：suggest/search 边界串、路线解析（驾车/公交）、距离矩阵、格式化输出。

import test from 'node:test'
import assert from 'node:assert/strict'
import { suggest, searchPlace, route, distanceMatrix, staticMapUrl, geocode, weather } from '../lib/tencent.js'
import { fmtDistance, fmtDuration, fmtPlace, fmtRoute, fmtDistanceRows } from '../lib/format.js'

function captureHttp(body) {
  const seen = []
  return {
    seen,
    fetch: async (url) => {
      seen.push(String(url))
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  }
}

test('suggest：请求 /ws/place/v1/suggestion 且携带 keyword/region', async () => {
  const http = captureHttp({ status: 0, data: [{ id: '1', title: '天安门', address: '东城区', location: { lat: 39.9, lng: 116.4 } }] })
  const list = await suggest(http, 'K', '天安门', '北京')
  assert.equal(list.length, 1)
  assert.ok(http.seen[0].includes('/ws/place/v1/suggestion'))
  assert.ok(http.seen[0].includes('keyword='))
  assert.ok(http.seen[0].includes('region='))
})

test('searchPlace：nearby 边界串格式正确', async () => {
  const http = captureHttp({ status: 0, count: 2, data: [] })
  await searchPlace(http, 'K', '咖啡', 'nearby(39.9,116.4,1000,1)')
  assert.ok(decodeURIComponent(http.seen[0]).includes('boundary=nearby(39.9,116.4,1000,1)'))
})

test('route driving：解析 routes[0] 的距离/时长/步骤', async () => {
  const http = captureHttp({
    status: 0,
    result: {
      routes: [
        {
          distance: 12345,
          duration: 25, // 腾讯接口 duration 单位为分钟
          steps: [{ instruction: '沿长安街行驶' }, { instruction: '右转进入广场西侧' }],
        },
      ],
    },
  })
  const r = await route(http, 'K', 'driving', 39.9, 116.4, 39.95, 116.45)
  assert.equal(r.distanceMeters, 12345)
  assert.equal(r.durationMinutes, 25)
  assert.equal(r.steps.length, 2)
  assert.ok(http.seen[0].includes('/ws/direction/v1/driving/'))
})

test('route transit：按文档读 result.routes[].steps[] 分段并展平换乘', async () => {
  const http = captureHttp({
    status: 0,
    result: {
      routes: [
        {
          distance: 8000,
          duration: 40,
          steps: [
            { mode: 'WALKING', steps: [{ instruction: '步行至地铁站' }] },
            {
              mode: 'TRANSIT',
              lines: [
                { title: '地铁1号线', station_count: 3, geton: { title: '西单' }, getoff: { title: '国贸' } },
              ],
            },
          ],
        },
      ],
    },
  })
  const r = await route(http, 'K', 'transit', 39.9, 116.4, 39.95, 116.45, '北京')
  assert.equal(r.distanceMeters, 8000)
  assert.equal(r.durationMinutes, 40)
  assert.deepEqual(r.steps.map((s) => s.instruction), [
    '步行至地铁站',
    '地铁1号线：西单 上车 → 国贸 下车，坐 3 站',
  ])
  assert.ok(http.seen[0].includes('/ws/direction/v1/transit/'))
  await assert.rejects(route(captureHttp({ status: 0, result: { routes: [] } }), 'K', 'transit', 1, 1, 2, 2, '北京'), /公交方案/)
})

test('geocode：城市拼进 address（本 key 传 region 会 348），读 result 字段', async () => {
  const http = captureHttp({
    status: 0,
    result: {
      location: { lat: 39.91, lng: 116.38 },
      address_components: { province: '北京市', city: '北京市', district: '东城区', street: '长安街', street_number: '1号' },
      ad_info: { adcode: 110101 },
    },
  })
  const g = await geocode(http, 'K', '天安门', '北京')
  assert.equal(g.lat, 39.91)
  assert.equal(g.adcode, '110101')
  assert.equal(g.title, '长安街1号')
  const url = decodeURIComponent(http.seen[0])
  assert.ok(url.includes('/ws/geocoder/v1/'))
  assert.ok(url.includes('address=北京天安门'))
  assert.ok(!url.includes('region='))
})

test('weather：adcode/location 二选一，读 result.realtime；城市名直接拒绝', async () => {
  const http = captureHttp({ status: 0, result: { realtime: { infos: { weather: '晴', temperature: 4 } } } })
  const w = await weather(http, 'K', { adcode: '110000' })
  assert.equal(w.realtime.infos.weather, '晴')
  const url = decodeURIComponent(http.seen[0])
  assert.ok(url.includes('adcode=110000'))
  assert.ok(url.includes('type=now'))
  await assert.rejects(weather(captureHttp({ status: 0 }), 'K', { adcode: '', location: '' }), /行政区划码/)
})

test('distanceMatrix：from/to 分号串，duration 秒→分钟', async () => {
  const http = captureHttp({
    status: 0,
    result: { rows: [{ elements: [{ distance: 5432, duration: 900 }, { distance: 800, duration: 300 }] }] },
  })
  const rows = await distanceMatrix(http, 'K', 'driving', ['39.9,116.4'], ['39.95,116.45', '39.91,116.41'])
  assert.equal(rows.length, 2)
  assert.equal(rows[0].distanceMeters, 5432)
  assert.equal(rows[0].durationMinutes, 15)
  assert.equal(rows[1].durationMinutes, 5)
  assert.ok(decodeURIComponent(http.seen[0]).includes('from=39.9,116.4'))
  assert.ok(decodeURIComponent(http.seen[0]).includes('to=39.95,116.45;39.91,116.41'))
})

test('staticMapUrl：尺寸与标记参数', () => {
  const url = staticMapUrl('K', { lat: 39.9, lng: 116.4 }, { lat: 39.91, lng: 116.41 })
  assert.ok(url.startsWith('https://apis.map.qq.com/ws/staticmap/v2/?'))
  assert.ok(url.includes('size=600%2A300') || url.includes('size=600*300'))
  assert.ok(decodeURIComponent(url).includes('markers=39.91,116.41'))
  assert.ok(url.includes('key=K'))
})

test('格式化：距离/时长中文习惯', () => {
  assert.equal(fmtDistance(350), '350米')
  assert.equal(fmtDistance(12345), '12.3公里')
  assert.equal(fmtDuration(35), '35分钟')
  assert.equal(fmtDuration(85), '1小时25分')
  assert.equal(fmtDuration(120), '2小时')
})

test('格式化：路线输出含距离时长步骤与链接', () => {
  const text = fmtRoute({
    mode: 'driving',
    distanceMeters: 12345,
    durationMinutes: 25,
    steps: [{ instruction: '沿长安街行驶', distance: 500 }],
    from: { lat: 39.9, lng: 116.4 },
    to: { lat: 39.95, lng: 116.45 },
  })
  assert.ok(text.includes('【驾车方案】'))
  assert.ok(text.includes('12.3公里'))
  assert.ok(text.includes('1. 沿长安街行驶（500米）'))
  assert.ok(text.includes('起点：(39.900000,116.400000)'))
  assert.ok(text.includes('终点：(39.950000,116.450000)'))
  assert.ok(text.includes('导航链接（起终点已带好，点开即可出发）：https://apis.map.qq.com/uri/v1/routeplan?type=drive'))
  assert.ok(text.includes('不是两点直线距离'))
})

test('格式化：地点列表与距离矩阵', () => {
  const line = fmtPlace({ id: '1', title: '海底捞', address: '望京SOHO', city: '北京市', district: '朝阳区', location: { lat: 1, lng: 2 } }, 1)
  assert.ok(line.startsWith('1. 海底捞（北京市朝阳区望京SOHO）'))
  assert.ok(line.includes('（坐标 1,2）'))
  const rows = fmtDistanceRows([
    { distanceMeters: 5432, durationMinutes: 15 },
    { distanceMeters: 800, durationMinutes: 5 },
  ])
  assert.ok(rows.includes('1. 5.4公里，约 15分钟'))
  assert.ok(rows.includes('2. 800米，约 5分钟'))
})

