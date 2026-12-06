// M3 纯逻辑单测：会话白名单、owner 判定、群聊脱敏、收藏上限/同名覆盖/删除。

import test from 'node:test'
import assert from 'node:assert/strict'
import { sessionAllowed, isOwnerSession, maskPrivateText } from '../src-transform/session.js'
import { createFavoriteService, fmtFavorites, FAVORITE_LIMIT } from '../src-transform/favorite.js'

// 说明：M3 模块为纯 TS 无依赖，测试直接用其编译产物路径映射——
// 本环境无 tsc，故以 src-transform 目录存放与 src 等价的手写 JS（正式构建时删除）。

test('sessionAllowed：空白名单=全部可用', () => {
  assert.equal(sessionAllowed({ platform: 'qq' }, []), true)
})

test('sessionAllowed：群号与私聊号均命中', () => {
  const list = ['qq:12345', 'qq:888']
  assert.equal(sessionAllowed({ platform: 'qq', channelId: '12345' }, list), true)
  assert.equal(sessionAllowed({ platform: 'qq', userId: '888' }, list), true)
  assert.equal(sessionAllowed({ platform: 'qq', channelId: '99999' }, list), false)
})

test('isOwnerSession：ownerIds 命中判定', () => {
  assert.equal(isOwnerSession({ userId: '10001' }, ['10001', '10002']), true)
  assert.equal(isOwnerSession({ userId: '20000' }, ['10001']), false)
  assert.equal(isOwnerSession({}, ['10001']), false)
})

test('maskPrivateText：群聊剔除地址/坐标/链接行', () => {
  const text = '海底捞（北京市朝阳区）\n地址：北京市朝阳区望京SOHO\n坐标：39.9,116.4\nhttps://apis.map.qq.com/uri/v1/x'
  const masked = maskPrivateText(text, false)
  assert.equal(masked, '海底捞（北京市朝阳区）')
  assert.equal(maskPrivateText(text, true), text) // 私聊原样
})

test('maskPrivateText：全行敏感时兜底文案', () => {
  const masked = maskPrivateText('地址：某某小区3栋\n坐标：1.0,2.0', false)
  assert.ok(masked.includes('仅可私下查看'))
})

test('createFavoriteService：上限 20 条', async () => {
  const rows = []
  const db = {
    get: async (t, q) => rows.filter((r) => Object.entries(q).every(([k, v]) => r[k] === v)),
    create: async (t, row) => (rows.push({ ...row }), row),
    remove: async (t, q) => {
      for (let i = rows.length - 1; i >= 0; i--) {
        if (Object.entries(q).every(([k, v]) => rows[i][k] === v)) rows.splice(i, 1)
      }
    },
  }
  const svc = createFavoriteService(db)
  assert.equal(FAVORITE_LIMIT, 20)
  for (let i = 0; i < 20; i++) {
    assert.equal(await svc.add({ owner: 'u1', name: `n${i}`, address: 'a', latitude: 1, longitude: 2 }), 'ok')
  }
  assert.equal(await svc.add({ owner: 'u1', name: 'n20', address: 'a', latitude: 1, longitude: 2 }), 'limit')
  // 其他主人不受影响
  assert.equal(await svc.add({ owner: 'u2', name: 'home', address: 'a', latitude: 1, longitude: 2 }), 'ok')
})

test('createFavoriteService：同名覆盖与删除', async () => {
  const rows = []
  const db = {
    get: async (t, q) => rows.filter((r) => Object.entries(q).every(([k, v]) => r[k] === v)),
    create: async (t, row) => (rows.push({ ...row }), row),
    remove: async (t, q) => {
      for (let i = rows.length - 1; i >= 0; i--) {
        if (Object.entries(q).every(([k, v]) => rows[i][k] === v)) rows.splice(i, 1)
      }
    },
  }
  const svc = createFavoriteService(db)
  await svc.add({ owner: 'u1', name: '家', address: '旧地址', latitude: 1, longitude: 2 })
  await svc.add({ owner: 'u1', name: '家', address: '新地址', latitude: 3, longitude: 4 })
  const list = await svc.list('u1')
  assert.equal(list.length, 1)
  assert.equal(list[0].address, '新地址')
  assert.equal(await svc.remove('u1', '不存在'), false)
  assert.equal(await svc.remove('u1', '家'), true)
  assert.equal((await svc.list('u1')).length, 0)
})

test('fmtFavorites：空列表与条目格式', () => {
  assert.ok(fmtFavorites([]).includes('还没有收藏'))
  const text = fmtFavorites([{ owner: 'u', name: '公司', address: '望京SOHO', latitude: 39.9, longitude: 116.4 }])
  assert.ok(text.includes('1. 公司：望京SOHO（39.9,116.4）'))
})
