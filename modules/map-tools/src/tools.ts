// AI 工具注册（M3：ctx.tool 工厂形式，按会话白名单 + owner 分流 + 工具开关）。
//
// 分流规则（需求文档 3.1/4.0）：
// - 白名单 enabledSessions 之外的会话不注册任何地图工具（模型不可见，零额度）；
// - T7 收藏仅在 owner 会话注册（ownerIds 命中），群成员从源头不可见；
// - enabledTools 可单独关某工具，detail（T8）默认关；
// - search 当日用量 ≥150 触发一次额度告警（默认私聊主人）。
//
// 面板「已提供工具」超过 5 个会折叠成「其余 N 个工具」，故对外只暴露 5 个核心工具：
// map_search（提示+检索）、map_location（地址⇄坐标）、map_route_plan、map_distance、map_weather；
// 收藏（map_favorite，仅主人）按条件追加；地点详情走 map_search 的 mode=detail，不再单独成工具。
//
// 工具描述中写死分流与脱敏规则：查地方先 map_search 的 suggest 模式；收藏类私人地址群聊只可模糊表述。

import { defineTool, Schema, type Ctx } from '@aurabot/plugin-api'
import type { MapConfig } from './tencent.js'
import {
  geocode,
  weather,
  suggest,
  searchPlace,
  placeDetail,
  reverseGeocode,
  route,
  distanceMatrix,
  QuotaError,
} from './tencent.js'
import { fmtPlace, fmtDetail, fmtRoute, fmtDistanceRows, fmtDistance, fmtDuration } from './format.js'
import { dedupeRows, fmtCompareTable } from './compare.js'
import { TTLCache, DailyCounter, todayKey } from './cache.js'
import { sessionAllowed, isOwnerSession, maskPrivateText } from './session.js'
import { createFavoriteService, fmtFavorites, type FavoriteStore } from './favorite.js'

/**
 * 缓存 TTL 按需求文档 3.3：以 config.cacheTTL（默认 600s）为基准按倍率换算——
 * 天气 ×3、搜索/地理编码 ×1、路线 ×0.5。数据越易变 TTL 越短。
 */
const WEATHER_MULTIPLIER = 3
const GEOCODE_MULTIPLIER = 1
const ROUTE_MULTIPLIER = 0.5

/** search 当日用量告警阈值 */
export const SEARCH_ALERT_THRESHOLD = 150
/** 距离矩阵一次最多几个终点（实测 20 个会被判 status 120，4 个稳定） */
const MATRIX_CHUNK = 4

export interface ToolState {
  weatherCache: TTLCache
  geocodeCache: TTLCache
  routeCache: TTLCache
  counter: DailyCounter
  favorites?: FavoriteStore
}

export function createState(config: Pick<MapConfig, 'cacheTTL'>): ToolState {
  const base = (config.cacheTTL > 0 ? config.cacheTTL : 600) * 1000
  return {
    weatherCache: new TTLCache(base * WEATHER_MULTIPLIER),
    geocodeCache: new TTLCache(base * GEOCODE_MULTIPLIER),
    routeCache: new TTLCache(base * ROUTE_MULTIPLIER),
    counter: new DailyCounter(),
  }
}

function friendlyError(error: unknown): string {
  if (error instanceof QuotaError) return error.message
  return `地图查询失败：${error instanceof Error ? error.message : String(error)}`
}

/**
 * 坐标到底有没有给。宿主会把「模型没填的数值参数」补成 0（不是 undefined），
 * 旧实现用 `!== undefined` 判断「给了坐标」，于是「只给地址」的调用被当成 (0,0)：
 * 逆地址解析返回几内亚湾的 Ocean、POI 检索报 348（boundary 不合法）、天气查到大西洋。
 * (0,0) 在陆地上不存在，按「没给」处理是安全的。
 */
function hasCoords(lat: unknown, lng: unknown): lat is number {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    !(lat === 0 && lng === 0)
  )
}

/**
 * 判断输入提示返回的名字和用户要的地方是不是同一个。
 * 输入提示是模糊补全：随便一句瞎编的话也能返回"差不多的"结果（30 公里外的村），
 * 直接取第一条会把路线规划到莫名其妙的坐标上，所以先做一次字面相近校验。
 */
function looseMatch(title: string, query: string): boolean {
  const clean = (text: string) => text.replace(/[（(].*?[)）]/g, '').replace(/\s/g, '')
  const a = clean(title)
  const b = clean(query)
  if (!a || !b) return false
  if (a.includes(b) || b.includes(a)) return true
  const chars = new Set(b)
  let shared = 0
  for (const ch of new Set(a)) if (chars.has(ch)) shared += 1
  return shared / chars.size >= 0.6
}

/** 用量告警：达到阈值且当日未告警过时回调一次 */
function alertIfNeeded(state: ToolState, notifyAdmin?: (message: string) => Promise<void>): void {
  const count = state.counter.countOf('search')
  if (count >= SEARCH_ALERT_THRESHOLD && !state.counter.hasAlerted('search')) {
    state.counter.markAlerted('search')
    const msg = `[map-tools] 今日地点搜索用量已达 ${count}/200，请留意额度。`
    void Promise.resolve()
      .then(() => notifyAdmin?.(msg))
      .catch(() => {})
  }
}

/**
 * 宿主传给工具工厂的上下文。字段全部可选：工具目录（toolCatalog）与启动校验
 * 传的是 `{ session?: { authority } }` 这类残缺形状，真实调用才给完整字段。
 */
interface Where {
  session?: {
    authority?: number
    platform?: string
    channelId?: string
    userId?: string
    isDirect?: boolean
    isPrivate?: boolean
  }
  sessionId?: string
  level?: string
  target?: unknown
}

/** 工具开关 key → 工具名（对外只有 5 个核心工具 + 收藏；地点详情并进 map_search 的 detail 模式） */
const TOOL_NAMES = ['search', 'location', 'route', 'distance', 'weather', 'favorite'] as const
type ToolKey = (typeof TOOL_NAMES)[number]

function toolEnabled(config: MapConfig, key: ToolKey): boolean {
  const list = config.enabledTools
  if (!list || list.length === 0) return true // 默认全开；勾选后只开勾选项
  return list.includes(key)
}

export function registerTools(ctx: Ctx, config: MapConfig, state: ToolState): void {
  if (!ctx.http) {
    ctx.logger.warn('map-tools 需要 HTTP 服务，未启用时地图工具不可用')
    return
  }
  const http = ctx.http
  const notifyAdmin = config.notifyAdmin as ((message: string) => Promise<void>) | undefined

  // 每轮注入系统规则：强制模型用工具，禁止自编地图链接（实测模型会自己编百度链接）。
  const ruleFn = (ctx as unknown as {
    rule?: (fn: () => string) => void
  }).rule
  if (typeof ruleFn === 'function') {
    ruleFn.call(ctx, () =>
      [
        '【地图工具强制规则】当用户提到查地点/找店铺/搜地址/规划路线/怎么去/多远/天气时，',
        '必须先调用对应的 map_* 工具（map_search、map_location、map_route_plan、map_distance、map_weather），',
        '严禁凭记忆回答或自行拼造任何地图链接（map.baidu.com、amap.com、map.qq.com 等一律禁止自己生成）——',
        '只允许使用工具返回的链接。',
        '【坐标规则】map_route_plan / map_distance 的起终点**直接传地名或地址**（如"北京市东城区天安门"），',
        '插件会自己查坐标；不要传经纬度，更不要自己估算或凭记忆写坐标——编出来的坐标算出的距离看起来就像直线距离。',
        '距离和时长只能用工具算出来的数字，不要自己按"两点差多远"估。',
        '【对比规则】用户问"哪家好/哪家近/帮我比一下/推荐一家/哪个划算"时，用 map_search 的 mode="compare"，',
        '并把出发地填进 from 参数；工具会返回已去重的对比表。回答必须覆盖表里各家（至少 3 家）的距离、电话、分类差异，',
        '再给一句结论，不要只挑一家说完就算。腾讯没有价格和评分，不要编，直接说"价格得你自己看"。',
        '查天气必须用坐标或 adcode（城市名腾讯不认）。未调用工具就回答地点/路线类问题属于错误行为。',
      ].join(''),
    )
  } else {
    ctx.logger.warn('map-tools：宿主不支持 ctx.rule，工具调用强制规则未注入')
  }

  ctx.tool((where: Where) => {
    const session = where.session
    if (!sessionAllowed(session, (config.enabledSessions as string[]) ?? [])) return []

    const isOwner = isOwnerSession(session, (config.ownerIds as string[]) ?? [])
    const isDirect = session?.isDirect === true || session?.isPrivate === true

    const wrap = (run: (args: Record<string, unknown>) => Promise<string>) =>
      async (args: Record<string, unknown>) => {
        try {
          return await run(args)
        } catch (error) {
          return friendlyError(error)
        }
      }

    /**
     * 地名/地址 → 坐标。**为什么不让模型传经纬度**：实测模型会把上一轮自己瞎猜的坐标
     * 跨轮复用（21:23 编的 40.081,116.442 → 21:49 又拿来算，于是"步行 2.7 公里"其实是
     * 两个假点之间的距离，用户看着就像直线距离）。所以路线/距离工具改成只收地名，
     * 坐标一律由插件现查：完整地址先过 geocode，再退到 suggest（POI 名靠它最准）。
     */
    const resolvePoint = async (
      text: string,
      city: string | undefined,
      what: string,
    ): Promise<{ lat: number; lng: number; title: string }> => {
      const query = text.trim()
      if (!query) {
        throw new Error(`${what}不能为空，请传地名或地址（如"北京市东城区天安门"）。`)
      }
      const pair = /^(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)$/.exec(query)
      if (pair) {
        // 模型手里的经纬度多半是它自己编的（实测会跨轮复用假坐标），"2.7 公里"其实是
        // 两个假点之间的距离。这里直接拒收，逼它传地名，坐标由插件现查。
        throw new Error(
          `${what}不要传经纬度（收到 ${query}），请传地名或地址（如"北京市东城区天安门"），坐标由插件自己查。`,
        )
      }
      const cacheKey = `resolve:${query}|${city ?? ''}`
      const cached = state.geocodeCache.get(cacheKey) as
        | { lat: number; lng: number; title: string }
        | undefined
      if (cached !== undefined) return cached

      let point: { lat: number; lng: number; title: string } | undefined
      try {
        state.counter.incr(todayKey(), 'geocoder')
        const hit = await geocode(http, config.apiKey, query, city)
        // 瞎编的地址 geocode 不会报错，而是"降级"成 city 级坐标（level=1，title=北京市），
        // 用它算出来的就是"市中心到目的地"的距离。要求落到具体地点才认。
        const level = Number(hit.level ?? 0)
        const precise = level >= 3 || query.includes(hit.title ?? '') || (hit.title ?? '') === query
        if (precise) point = { lat: hit.lat, lng: hit.lng, title: hit.title || query }
      } catch {
        point = undefined
      }
      if (point === undefined) {
        try {
          state.counter.incr(todayKey(), 'suggestion')
          const list = await suggest(http, config.apiKey, query, city)
          // suggest 是模糊补全，喂它一句瞎编的名字也会返回"差不多的"结果
          // （实测"这是哪个星球上的村子"被补成 40 公里外的某个村），所以要求字面相近。
          const hit = list.find((item) => item?.location && looseMatch(item.title, query))
          if (hit) {
            point = { lat: hit.location.lat, lng: hit.location.lng, title: hit.title || query }
          }
        } catch {
          point = undefined
        }
      }
      if (point === undefined) {
        throw new Error(
          `${what}「${query}」没查到坐标，换成更完整的地址再试（如"${city ?? '北京市'}" + 区县 + 门牌）。`,
        )
      }
      state.geocodeCache.set(cacheKey, point)
      return point
    }

    /** 注册非 owner 工具的公共参数 */
    const specs: ReturnType<typeof defineTool>[] = []

    if (toolEnabled(config, 'search')) {
      specs.push(
        defineTool({
          name: 'map_search',
          description:
            '地点搜索，两种模式：默认 suggest（关键词补全，返回候选名称+区划+坐标，额度宽裕，先试它）；' +
            '要"附近的XX"周边搜索、需要地点 id、或要多家横向对比时传 mode="place"（POI 检索，仅 200 次/日，谨慎用）；' +
            '用户明确要电话/营业信息时传 mode="detail" + id（id 来自 mode=place 结果里的 [id=…]）。' +
            '【多商家对比】用户问"哪家近/哪家好/帮我比一下/哪个划算/推荐一家"时，直接传 mode="compare" + keyword + from=出发地 + pageSize=8：' +
            '插件会一次返回已经去重、按驾车距离排序、带电话和分类的对比表，照着表逐项说，不要只挑一家、不要漏掉其它候选。' +
            '腾讯数据里没有价格和评分，涉及价格必须说明"得你自己看"，严禁编造价格或评分。' +
            '用户问"附近有什么""帮我找XX"时必须调用本工具，回答必须基于工具结果，禁止凭记忆回答地点信息或自行生成地图链接。',
          args: Schema.object({
            keyword: Schema.string().description('关键词，如"海底捞""咖啡""天安门"（mode=detail 时不用填）'),
            mode: Schema.union(['suggest', 'place', 'detail', 'compare']).description(
              'suggest=关键词补全（默认，轻量）；place=POI 检索（额度稀缺，支持周边搜索）；compare=多商家对比表（去重+按距离排序，推荐场景用它）；detail=按 id 查单点详情（电话/评分，与 place 共用额度）',
            ),
            city: Schema.string().description('限定城市，如"北京"，不填用默认城市'),
            latitude: Schema.number().description('周边搜索中心纬度（仅 mode=place，须与 longitude 同时给，坐标只能来自 map_location 的返回）'),
            longitude: Schema.number().description('周边搜索中心经度（仅 mode=place，同上，不要自己估算）'),
            radius: Schema.number().description('周边搜索半径（米），默认 1000'),
            pageSize: Schema.number().description('place 模式返回几家（1-20，默认 5）。用户要比价/对比时给 8-20'),
            from: Schema.string().description('起点地名（可选，仅 mode=place）：给了就按驾车距离排序，并给每家标上「距起点 X公里/Y分钟」，适合做多商家横向对比'),
            id: Schema.string().description('地点 id（仅 mode=detail），来自 mode=place 结果的 [id=…]'),
          }),
          outputSchema: { type: 'string', description: '候选地点列表（最多5条）' },
          run: wrap(async ({ keyword, mode, city, latitude, longitude, radius, pageSize, from, id }) => {
            const kw = keyword ? String(keyword) : ''
            const cityName = city ? String(city) : config.defaultCity
            const nearby = hasCoords(latitude, longitude)
            const modeText = String(mode ?? '')
            // 地点详情并进搜索工具（单独成工具会让面板「已提供工具」变成 6 个而被折叠）
            if (modeText === 'detail' || id) {
              if (!id) throw new Error('mode=detail 需要 id（来自 mode=place 结果里的 [id=…]）')
              state.counter.incr(todayKey(), 'search') // 与 POI 检索同池 200/日
              alertIfNeeded(state, notifyAdmin)
              return fmtDetail(await placeDetail(http, config.apiKey, String(id)))
            }
            if (!kw) throw new Error('需要参数：keyword（关键词）。')
            // compare 走的是 POI 检索 + 去重 + 距离排序，所以也属于「要真检索」的路径
            const compareMode = modeText === 'compare'
            const asPlace = modeText === 'place' || compareMode || nearby
            if (!asPlace) {
              const key = `suggest:${kw}|${cityName}`
              const cached = state.geocodeCache.get(key)
              if (cached !== undefined) return cached as string
              state.counter.incr(todayKey(), 'suggestion')
              const list = await suggest(http, config.apiKey, kw, cityName)
              if (list.length === 0) return '没有找到匹配的地点，试试更完整的关键词，或用 mode="place" 检索。'
              const text = list.slice(0, 5).map((p, i) => fmtPlace(p, i + 1)).join('\n')
              state.geocodeCache.set(key, text)
              return text
            }
            const boundary = nearby
              ? `nearby(${Number(latitude)},${Number(longitude)},${radius ?? 1000},1)`
              : `region(${cityName},0)`
            const compareFallback = compareMode ? 8 : 5
            const wanted = Number(pageSize)
            const fallback = compareFallback
            const size = Number.isFinite(wanted) && wanted > 0 ? Math.min(Math.trunc(wanted), 20) : fallback
            const originText = from ? String(from) : ''
            const key = `search:${kw}|${boundary}|${size}|${originText}|${compareMode ? 'compare' : 'list'}`
            const cached = state.geocodeCache.get(key)
            if (cached !== undefined) return cached as string
            state.counter.incr(todayKey(), 'search')
            // 对比模式要先把整批结果（含重复门头）都拿来算距离，再去重、再截断
            const fetchSize = compareMode ? 20 : Math.min(size, 20)
            const { count, list } = await searchPlace(http, config.apiKey, kw, boundary, fetchSize)
            alertIfNeeded(state, notifyAdmin)
            if (list.length === 0) return '没有搜到相关地点，试试更换关键词或扩大范围。'
            let origin: { lat: number; lng: number; title: string } | undefined
            if (originText.trim()) origin = await resolvePoint(originText, cityName, '起点')

            if (compareMode) {
              let rows = list.map((item) => ({ item } as { item: typeof item; distanceMeters?: number; durationMinutes?: number }))
              if (origin !== undefined) {
                // 距离矩阵的「并发额度」是按终点条数算的：一次塞 20 个终点会被判 status 120
                // （实测 3 个终点没事、20 个一律 120），所以按 4 个一批分批算，接口层已限速 1 次/秒。
                const rows2: { distanceMeters: number; durationMinutes: number }[] = []
                for (let i = 0; i < rows.length; i += MATRIX_CHUNK) {
                  const slice = rows.slice(i, i + MATRIX_CHUNK)
                  const part = await distanceMatrix(
                    http,
                    config.apiKey,
                    'driving',
                    [`${origin.lat},${origin.lng}`],
                    slice.map((row) => `${row.item.location.lat},${row.item.location.lng}`),
                  )
                  rows2.push(...part)
                }
                rows = rows
                  .map((row, index) => ({
                    ...row,
                    distanceMeters: rows2[index]?.distanceMeters,
                    durationMinutes: rows2[index]?.durationMinutes,
                  }))
                  .sort((a, b) => (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity))
              }
              const deduped = dedupeRows(rows)
              const text = fmtCompareTable({
                keyword: kw,
                total: count,
                originTitle: origin?.title,
                rows: deduped.rows.slice(0, size),
                merged: deduped.merged,
              })
              state.geocodeCache.set(key, text)
              return text
            }

            let picked = list.slice(0, size)
            let distances: { distanceMeters: number; durationMinutes: number }[] | undefined
            // 多商家横向对比：模型拿不到"谁更近"就只能夸夸其谈，这里顺手把距离算好并排序，
            // 一次调用（1 次 POI 额度 + 1 次距离额度）就能给出可比较的清单。
            if (origin !== undefined) {
              const rows = await distanceMatrix(
                http,
                config.apiKey,
                'driving',
                [`${origin.lat},${origin.lng}`],
                picked.map((p) => `${p.location.lat},${p.location.lng}`),
              )
              const order = rows
                .map((row, index) => ({ row, index }))
                .sort((a, b) => a.row.distanceMeters - b.row.distanceMeters)
              picked = order.map((entry) => picked[entry.index])
              distances = order.map((entry) => entry.row)
            }
            const lines = picked.map((p, i) => {
              const extra =
                distances !== undefined
                  ? {
                      distanceText: `${fmtDistance(distances[i].distanceMeters)}/${fmtDuration(distances[i].durationMinutes)}`,
                    }
                  : undefined
              return `${fmtPlace(p, i + 1, extra)} [id=${p.id}]`
            })
            const header =
              origin !== undefined
                ? `共${count}个结果，按驾车距离从近到远取${lines.length}个（起点：${origin.title}）：\n`
                : `共${count}个结果，返回前${lines.length}个：\n`
            const note =
              origin !== undefined
                ? '\n（腾讯只提供名称/地址/电话/分类/距离，没有价格和评分，价格得让用户自己看）'
                : ''
            const text = `${header}${lines.join('\n')}${note}`
            state.geocodeCache.set(key, text)
            return text
          }),
        }),
      )
    }

    if (toolEnabled(config, 'location')) {
      specs.push(
        defineTool({
          name: 'map_location',
          description:
            '地址与坐标互转：只给 address（可带 city）→ 返回经纬度；只给 latitude+longitude → 返回地址文字。' +
            '用户发来位置问"这是哪儿"、或已知具体地址要坐标时用它；找店/找地点请优先用 map_search。',
          args: Schema.object({
            address: Schema.string().description('地址文字（地址转坐标时必填），如"北京市朝阳区望京SOHO"'),
            city: Schema.string().description('地址所在城市，可提高准确度，不填用默认城市'),
            latitude: Schema.number().description('纬度（坐标转地址时必填，须与 longitude 同时给）'),
            longitude: Schema.number().description('经度（坐标转地址时必填）'),
          }),
          outputSchema: { type: 'string', description: '坐标（含标准地址）或地址文字' },
          run: wrap(async ({ address, city, latitude, longitude }) => {
            const hasCoord = hasCoords(latitude, longitude)
            if (hasCoord) {
              const key = `reverse:${latitude},${longitude}`
              const cached = state.geocodeCache.get(key)
              if (cached !== undefined) return cached as string
              state.counter.incr(todayKey(), 'geocoder')
              const result = await reverseGeocode(http, config.apiKey, Number(latitude), Number(longitude))
              const text = `${result.recommend ?? ''}${result.recommend ? '\n' : ''}地址：${result.address}${
                result.title ? `\n地标：${result.title}` : ''
              }`
              state.geocodeCache.set(key, text)
              return text
            }
            if (address === undefined) {
              return '需要参数：address（地址转坐标）或 latitude+longitude（坐标转地址）。'
            }
            const key = `geocode:${address}|${city ?? ''}`
            const cached = state.geocodeCache.get(key)
            if (cached !== undefined) return cached as string
            state.counter.incr(todayKey(), 'geocoder')
            const result = await geocode(
              http,
              config.apiKey,
              String(address),
              city ? String(city) : config.defaultCity,
            )
            const text = `坐标：${result.lat},${result.lng}${result.title ? `\n名称：${result.title}` : ''}${
              result.address ? `\n地址：${result.address}` : ''
            }`
            state.geocodeCache.set(key, text)
            return text
          }),
        }),
      )
    }

    if (toolEnabled(config, 'route')) {
      specs.push(
        defineTool({
          name: 'map_route_plan',
          description:
            '路线规划：驾车/步行/骑行/公交，返回沿道路的实际里程、预计时长、主要路线步骤，并附「起终点已带好」的腾讯地图导航链接。' +
            '起终点都传**地名或地址**（如"北京市东城区天安门""北京市朝阳区三里屯太古里"），插件自己查坐标；不要传经纬度，更不要自己估算坐标（编出来的坐标会让距离看起来像直线距离）。',
          args: Schema.object({
            mode: Schema.union(['driving', 'walking', 'bicycling', 'transit']).required().description('出行方式'),
            from: Schema.string().required().description('起点：地名或地址，如"北京市东城区天安门"'),
            to: Schema.string().required().description('终点：地名或地址，如"北京市朝阳区三里屯太古里"'),
            city: Schema.string().description('公交模式必填：出发城市；其它模式也建议给，能提高查坐标的命中率'),
            toCity: Schema.string().description('公交跨城时的到达城市'),
          }),
          outputSchema: { type: 'string', description: '起终点 + 距离/时长 + 步骤摘要 + 起终点导航链接' },
          run: wrap(async (args) => {
            const mode = args.mode as 'driving' | 'walking' | 'bicycling' | 'transit'
            const city = args.city ? String(args.city) : undefined
            const toCity = args.toCity ? String(args.toCity) : undefined
            const cacheKey = `route:${mode}:${String(args.from)}|${String(args.to)}|${city ?? ''}`
            const cached = state.routeCache.get(cacheKey)
            if (cached !== undefined) return cached as string
            const from = await resolvePoint(String(args.from ?? ''), city, '起点')
            const to = await resolvePoint(String(args.to ?? ''), toCity ?? city, '终点')
            state.counter.incr(todayKey(), `direction_${mode}`)
            const result = await route(
              http,
              config.apiKey,
              mode,
              from.lat,
              from.lng,
              to.lat,
              to.lng,
              city,
              toCity,
              from.title,
              to.title,
            )
            // 设计裁定（M4）：defineTool 的 run(args) 不携带 session，工具执行侧无法
            // 定位当前会话发静态图；且静态图 URL 含 apiKey，放工具输出会泄露。
            // 故路线工具只输出 fmtRoute 文本 + 无 key 的地图 URI 跳转链接。
            const text = fmtRoute(result)
            state.routeCache.set(cacheKey, text)
            return text
          }),
        }),
      )
    }

    if (toolEnabled(config, 'distance')) {
      specs.push(
        defineTool({
          name: 'map_distance',
          description:
            '计算多个起点到多个终点的距离与预计耗时（驾车或步行），返回的是沿道路的实际里程，不是两点直线距离。比路线规划轻量，只关心"多远、多久"时用它。' +
            '起点/终点都传**地名或地址**（多个用分号分隔），插件自己查坐标；不要传经纬度，也不要自己估算。',
          args: Schema.object({
            mode: Schema.union(['driving', 'walking']).required().description('计算方式'),
            from: Schema.string().required().description('起点列表：地名或地址，分号分隔："北京市东城区天安门;西单地铁站"'),
            to: Schema.string().required().description('终点列表：地名或地址，分号分隔，格式同 from'),
            city: Schema.string().description('所属城市（可选，能提高查坐标的命中率）'),
          }),
          outputSchema: { type: 'string', description: '每个起终点的距离与耗时' },
          run: wrap(async ({ mode, from, to, city }) => {
            const cityText = city ? String(city) : undefined
            const splitList = (raw: unknown): string[] =>
              String(raw)
                .split(';')
                .map((item) => item.trim())
                .filter(Boolean)
            const fromTexts = splitList(from)
            const toTexts = splitList(to)
            if (fromTexts.length === 0) throw new Error('起点不能为空，请传地名或地址。')
            if (toTexts.length === 0) throw new Error('终点不能为空，请传地名或地址。')
            const fromList: string[] = []
            for (const item of fromTexts) {
              const point = await resolvePoint(item, cityText, '起点')
              fromList.push(`${point.lat},${point.lng}`)
            }
            const toList: string[] = []
            for (const item of toTexts) {
              const point = await resolvePoint(item, cityText, '终点')
              toList.push(`${point.lat},${point.lng}`)
            }
            state.counter.incr(todayKey(), 'distance')
            const rows = await distanceMatrix(http, config.apiKey, mode as 'driving' | 'walking', fromList, toList)
            return fmtDistanceRows(rows)
          }),
        }),
      )
    }

    if (toolEnabled(config, 'weather')) {
      specs.push(
        defineTool({
          name: 'map_weather',
          description:
            '查询指定位置的实时天气。腾讯天气接口只认坐标或 6 位行政区划码（不认城市名）：优先传 latitude+longitude（可用 map_location 得到）；只知道城市时传 adcode（北京 110000、上海 310000、广州 440100、深圳 440300）。',
          args: Schema.object({
            adcode: Schema.string().description('6 位行政区划码，如北京 110000'),
            latitude: Schema.number().description('纬度（GCJ-02），须与 longitude 同时给'),
            longitude: Schema.number().description('经度（GCJ-02），须与 latitude 同时给'),
          }),
          outputSchema: { type: 'string', description: '实时天气的 JSON 摘要' },
          run: wrap(async ({ adcode, latitude, longitude }) => {
            const location = hasCoords(latitude, longitude)
              ? `${Number(latitude)},${Number(longitude)}`
              : undefined
            const key = `weather:${adcode ? String(adcode) : (location ?? 'none')}`
            const cached = state.weatherCache.get(key)
            if (cached !== undefined) return cached as string
            state.counter.incr(todayKey(), 'weather')
            const result = await weather(http, config.apiKey, {
              adcode: adcode ? String(adcode) : undefined,
              location,
            })
            const text = JSON.stringify(result)
            state.weatherCache.set(key, text)
            return text
          }),
        }),
      )
    }

    // T7 收藏：仅 owner 会话注册；群聊中即使主人使用，输出也脱敏（§4.0）
    if (isOwner && toolEnabled(config, 'favorite') && state.favorites) {
      const favorites = state.favorites
      const ownerId = String(session?.userId ?? '')
      specs.push(
        defineTool({
          name: 'map_favorite',
          description:
            '常用地址收藏（家/公司等），仅主人可用。action：list=列出全部；add=新增（需 name/address/坐标）；remove=按名称删除。每主人最多 20 条。',
          args: Schema.object({
            action: Schema.union(['list', 'add', 'remove']).required().description('操作'),
            name: Schema.string().description('收藏名称，如"家""公司"'),
            address: Schema.string().description('完整地址（add 必填）'),
            latitude: Schema.number().description('纬度（add 必填，可用 map_location 获得）'),
            longitude: Schema.number().description('经度（add 必填）'),
          }),
          outputSchema: { type: 'string', description: '收藏列表或操作结果' },
          run: wrap(async ({ action, name, address, latitude, longitude }) => {
            const act = String(action)
            if (act === 'list') {
              const records = await favorites.list(ownerId)
              return maskPrivateText(fmtFavorites(records), isDirect)
            }
            if (act === 'add') {
              if (!name || address === undefined || latitude === undefined || longitude === undefined) {
                return '新增收藏需要 name、address、latitude、longitude 四个参数，坐标可先用 map_location 获取。'
              }
              const result = await favorites.add({
                owner: ownerId,
                name: String(name),
                address: String(address),
                latitude: Number(latitude),
                longitude: Number(longitude),
              })
              if (result === 'limit') return '收藏已满 20 条，请先删除不用的再收藏。'
              return `已收藏「${String(name)}」。`
            }
            if (act === 'remove') {
              if (!name) return '删除需要 name 参数。'
              const ok = await favorites.remove(ownerId, String(name))
              return ok ? `已删除「${String(name)}」。` : '没有找到这个名称的收藏。'
            }
            return '不支持的 action，可用：list/add/remove。'
          }),
        }),
      )
    }


    return specs
  })

  ctx.logger.info('map-tools：已注册工具工厂（按会话白名单与 owner 分流）')
}






