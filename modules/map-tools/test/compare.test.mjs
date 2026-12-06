// 对比层单测：品牌归一化、重复门头合并、对比表字段齐全且不含编造价格。

import test from 'node:test'
import assert from 'node:assert/strict'
import { normalizeTitle, dedupeRows, fmtCompareTable } from '../lib/compare.js'

const place = (id, title, extra = {}) => ({
  id,
  title,
  address: '北京市东城区某街1号',
  location: { lat: 39.9, lng: 116.4 },
  ...extra,
})

test('normalizeTitle：去括号、去空格、去门店后缀', () => {
  assert.equal(normalizeTitle('故宫角楼咖啡(景山前街店)'), normalizeTitle('故宫角楼咖啡（故宫店）'))
  assert.equal(normalizeTitle('三里屯太古里 店'), '三里屯太古里')
  assert.equal(normalizeTitle('星巴克'), '星巴克')
})

test('dedupeRows：同品牌多个门头只留一条并计数', () => {
  const rows = [
    { item: place('1', '故宫角楼咖啡(景山前街店)'), distanceMeters: 900, durationMinutes: 4 },
    { item: place('2', '故宫角楼咖啡(故宫店)'), distanceMeters: 1200, durationMinutes: 6 },
    { item: place('3', '星巴克(西单店)'), distanceMeters: 2100, durationMinutes: 8 },
  ]
  const { rows: kept, merged } = dedupeRows(rows)
  assert.equal(kept.length, 2)
  assert.equal(merged, 1)
  // 保留第一条（调用方已按距离升序，即最近的那家）
  assert.equal(kept[0].item.id, '1')
})

test('dedupeRows：不同品牌不合并', () => {
  const rows = [{ item: place('1', '星巴克') }, { item: place('2', '瑞幸咖啡') }]
  const { rows: kept, merged } = dedupeRows(rows)
  assert.equal(kept.length, 2)
  assert.equal(merged, 0)
})

test('fmtCompareTable：带起点时每行都有距离、电话、分类、地址', () => {
  const text = fmtCompareTable({
    keyword: '咖啡',
    total: 1499,
    originTitle: '天安门',
    merged: 1,
    rows: [
      { item: place('1', '三里屯太古里', { tel: '010-12345678', category: '美食:咖啡厅' }), distanceMeters: 1100, durationMinutes: 4 },
      { item: place('2', '星巴克(西单店)', { tel: '010-87654321', category: '美食:咖啡厅' }), distanceMeters: 2100, durationMinutes: 8 },
    ],
  })
  assert.match(text, /【对比：咖啡】共1499家，取2家/)
  assert.match(text, /起点：天安门/)
  assert.match(text, /已合并1个重复门头/)
  assert.match(text, /1\. 三里屯太古里 ｜ 1\.1公里\/4分钟 ｜ 010-12345678 ｜ 美食:咖啡厅 ｜ /)
  assert.match(text, /2\. 星巴克\(西单店\) ｜ 2\.1公里\/8分钟 ｜ 010-87654321/)
  // 不能出现价格/评分字样，避免模型照抄编造
  assert.doesNotMatch(text, /人均|¥|评分\d/)
  assert.match(text, /没有价格、评分/)
})

test('fmtCompareTable：没有起点时距离列给 —，且提示没有距离', () => {
  const text = fmtCompareTable({
    keyword: '咖啡',
    total: 3,
    merged: 0,
    rows: [{ item: place('1', '星巴克') }],
  })
  assert.match(text, /没给起点/)
  assert.match(text, /1\. 星巴克 ｜ — ｜ 无电话/)
})
