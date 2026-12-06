// 腾讯位置服务 WebService API 封装。
// 文档：https://lbs.qq.com/service/webService/webServiceGuide/webServiceOverview
// 注意：个人 Key 日配额有限（搜索 200/日，其余多为 6,000/日），调用前先查缓存（cache.ts）。

export interface MapConfig {
  apiKey: string
  defaultCity: string
  cacheTTL: number
  enabledSessions?: string[]
  ownerIds?: string[]
  enabledTools?: string[]
  /** 额度告警开关（旧版是 adminSession 文本，现已改为布尔） */
  quotaAlert?: boolean
  adminSession?: string
  /** 额度告警回调（由入口接线到「私聊主人」，测试可注入） */
  notifyAdmin?: (message: string) => Promise<void>
}

/** 腾讯接口基础地址 */
export const TENCENT_BASE = 'https://apis.map.qq.com'

/** 腾讯 WebService 统一响应：status===0 为成功；载荷字段按接口不同叫 data 或 result */
export interface TencentResponse<T = unknown> {
  status: number
  message: string
  /** 地点搜索/输入提示：结果总数 */
  count?: number
  /** 地点类接口（place/*）的载荷 */
  data?: T
  /** geocoder / direction / distance / weather 的载荷 */
  result?: T
}

/**
 * 腾讯的额度/并发状态码，统一按 QuotaError 处理：
 * - 121 此key每日调用量已达到上限
 * - 120 此key每秒请求量已达到上限
 */
const QUOTA_STATUS = new Set([120, 121, 122, 123, 199])

/**
 * 调用腾讯 WebService API，返回完整响应体（status/message/count/data/result）。
 * - status!==0 时抛出带含义的错误；额度类状态码（120/121…）与 HTTP 503 抛 QuotaError。
 * - 日志只记录接口路径与状态码，不打印坐标与 key（隐私纪律）。
 */
export async function callTencentBody<CtxHttp>(
  http: { fetch: (url: URL, init?: unknown) => Promise<Response> },
  apiKey: string,
  path: string,
  params: Record<string, string | number | undefined>,
): Promise<TencentResponse> {
  const url = new URL(path, TENCENT_BASE)
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') url.searchParams.set(k, String(v))
  }
  url.searchParams.set('key', apiKey)

  // 个人 key 的并发额度是 1 次/秒，而对比模式会在同一秒里先后打「检索 + 距离矩阵」，
  // 于是必然撞上 status 120。它只是"太快了"，等一秒再来就好，不该把额度用光的锅扣给用户。
  for (let attempt = 0; ; attempt++) {
    await rateLimit()
    let response: Response
    try {
      response = await http.fetch(url)
    } catch (cause) {
      throw new Error(`地图服务网络请求失败：${String(cause)}`)
    }
    if (response.status === 503) {
      if (attempt < CONCURRENCY_RETRY) {
        await sleep(RETRY_DELAY_MS)
        continue
      }
      throw new QuotaError(503)
    }
    if (!response.ok) throw new Error(`地图服务响应异常：HTTP ${response.status}`)

    const body = (await response.json()) as TencentResponse
    if (body.status !== 0) {
      // 腾讯把「额度/并发超限」也返回成 HTTP 200 + status 121/120，必须看状态码
      if (body.status === 120 && attempt < CONCURRENCY_RETRY) {
        await sleep(RETRY_DELAY_MS)
        continue
      }
      if (QUOTA_STATUS.has(body.status)) throw new QuotaError(body.status, body.message)
      throw new Error(`地图服务返回错误（${body.status}）：${body.message}`)
    }
    return body
  }
}

/** 并发超限（120）最多再试几次 */
const CONCURRENCY_RETRY = 2
/** 个人 key 1 次/秒，留一点余量 */
const RETRY_DELAY_MS = 1100
/** 全局最小调用间隔：一次工具调用内部可能连打 3-4 个接口，必须排队 */
const MIN_INTERVAL_MS = 1100
let lastCallAt = 0

/**
 * 全局节流：所有接口共用一条时间线，保证相邻两次请求间隔 ≥ MIN_INTERVAL_MS。
 * 不做这个的话，resolvePoint(2 次) + 检索(1 次) + 距离矩阵(1 次) 会在 1 秒内并发打出去，
 * 个人 key 直接被判 120（每秒请求量超限），用户看到的就是「额度用完了」。
 */
async function rateLimit(): Promise<void> {
  const now = Date.now()
  const earliest = lastCallAt + MIN_INTERVAL_MS
  lastCallAt = Math.max(now, earliest)
  const wait = lastCallAt - now
  if (wait > 0) await sleep(wait)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * 取载荷：地点类接口（place/*）在 data，geocoder/direction/distance/weather 在 result。
 * 两者都有的接口以 data 优先。
 */
export function payloadOf<T = unknown>(body: TencentResponse<unknown>): T | undefined {
  return (body.data ?? body.result) as T | undefined
}

/** 只取载荷字段的便捷封装（自动兼容 data / result 两种信封） */
export async function callTencent(
  http: { fetch: (url: URL, init?: unknown) => Promise<Response> },
  apiKey: string,
  path: string,
  params: Record<string, string | number | undefined>,
): Promise<unknown> {
  return payloadOf(await callTencentBody(http, apiKey, path, params))
}

/** 额度/并发超限：腾讯以 HTTP 200 + status 120/121 返回，HTTP 503 也算 */
export class QuotaError extends Error {
  /** 腾讯原始状态码（503 = 网关层限流） */
  readonly code: number

  constructor(code = 503, detail = '') {
    const reason =
      code === 120
        ? '请求太频繁（每秒只能 1 次），隔一下再试'
        : code === 121
          ? '今日调用量已达上限，明天再试，或去腾讯位置服务控制台加配额'
          : '额度或并发受限，请稍后再试，或去腾讯位置服务控制台检查配额'
    super(`地图接口${reason}${detail ? `（腾讯状态 ${code}：${detail}）` : `（腾讯状态 ${code}）`}`)
    this.name = 'QuotaError'
    this.code = code
  }
}

/**
 * 地址解析（地址 → 坐标）：/ws/geocoder/v1/?address=
 * - 必填 address；**本 key 传 region 会直接 348 参数错误**（实测），所以把城市拼进 address 里
 *   （"北京天安门" / "杭州西湖" 都能解析），不用 region 参数。
 * - 响应在 result：{ title, location{lat,lng}, address_components{...}, ad_info{adcode}, reliability, level }
 */
export async function geocode(
  http: { fetch: (url: URL, init?: unknown) => Promise<Response> },
  apiKey: string,
  address: string,
  city?: string,
): Promise<{ lat: number; lng: number; title?: string; address?: string; adcode?: string; level?: number }> {
  const fullAddress = city && !address.includes(city) ? `${city}${address}` : address
  const body = await callTencentBody(http, apiKey, '/ws/geocoder/v1/', { address: fullAddress })
  const data = payloadOf<{
    location?: { lat: number; lng: number }
    title?: string
    level?: number
    address_components?: {
      province?: string
      city?: string
      district?: string
      street?: string
      street_number?: string
    }
    ad_info?: { adcode?: string }
  }>(body)
  if (!data?.location) throw new Error('没有找到这个地址，试试写得更具体一些（带上城市或区名）。')
  const parts = data.address_components
  // 腾讯的 address_components 会把直辖市同时填进 province 和 city，去重避免"北京市北京市东城区"
  const detail = parts
    ? [parts.province, parts.city === parts.province ? undefined : parts.city, parts.district, parts.street, parts.street_number]
        .filter(Boolean)
        .join('')
    : ''
  return {
    lat: data.location.lat,
    lng: data.location.lng,
    title: data.title ?? (parts?.street ? `${parts.street}${parts.street_number ?? ''}` : undefined),
    address: detail || undefined,
    // 腾讯返回的 adcode 是数字，统一成字符串（可直接喂给 map_weather）
    adcode: data.ad_info?.adcode !== undefined ? String(data.ad_info.adcode) : undefined,
    // level 是精度档位：1=省市、4=村庄/乡镇、11=POI。瞎编的地址会被"降级"成 city 级坐标，
    // 调用方据此判断这次解析到底有没有落到具体地点。
    level: data.level !== undefined ? Number(data.level) : undefined,
  }
}

/**
 * 天气查询：/ws/weather/v1
 * - 必填 **adcode**（6 位行政区划码，如北京 110000）或 **location**（lat,lng），腾讯不接受 city 名
 * - 响应在 result：{ realtime:{...}, future:[{...}] }
 */
export interface WeatherResult {
  realtime?: Record<string, unknown>
  future?: Record<string, unknown>[]
}

/** 天气查询条件：adcode 与 location 至少给一个 */
export interface WeatherQuery {
  adcode?: string
  location?: string
  type?: 'now' | 'future'
}

/** 是否为 6 位行政区划码 */
export function isAdcode(value: string): boolean {
  return /^\d{6}$/.test(value)
}

/** 是否为 "lat,lng" 坐标串 */
export function isCoord(value: string): boolean {
  return /^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/.test(value)
}

/**
 * 兼容旧调用：传 "lat,lng" 视为 location，传 6 位数字视为 adcode，
 * 传城市名时腾讯会报 348（调用方应先用 geocode 换坐标/adcode）。
 */
export async function weather(
  http: { fetch: (url: URL, init?: unknown) => Promise<Response> },
  apiKey: string,
  query: WeatherQuery | string,
): Promise<WeatherResult> {
  const q: WeatherQuery = typeof query === 'string'
    ? isCoord(query)
      ? { location: query }
      : { adcode: query }
    : query
  if (!q.adcode && !q.location) {
    throw new Error('查天气需要行政区划码（如北京 110000）或坐标（lat,lng），城市名腾讯不认。')
  }
  const body = await callTencentBody(http, apiKey, '/ws/weather/v1/', {
    adcode: q.adcode,
    location: q.location,
    type: q.type ?? 'now',
  })
  const data = payloadOf<WeatherResult>(body)
  if (!data?.realtime && !data?.future?.length) throw new Error('没有查到该位置的天气。')
  return data
}

/**
 * 路线 polyline 差分解压（官方公式：coors[i] = coors[i-2] + coors[i]/1000000，i≥2）。
 * 输入为逗号分隔的压缩坐标串，输出 [lat,lng] 数组。M2 路线规划使用，先按规范保留。
 */
export function decompressPolyline(compressed: string): Array<[number, number]> {
  const nums = compressed.split(',').map(Number)
  for (let i = 2; i < nums.length; i++) nums[i] = nums[i - 2] + nums[i] / 1_000_000
  const points: Array<[number, number]> = []
  for (let i = 0; i + 1 < nums.length; i += 2) points.push([nums[i], nums[i + 1]])
  return points
}

/** 腾讯地图 URI 跳转链接的调用来源标识（官方 referer 参数，必填） */
const URI_REFERER = 'map-tools'

/** 出行方式 → URI API 的 type 取值（drive/walk/bike/bus） */
const URI_ROUTE_TYPE: Record<RouteMode, string> = {
  driving: 'drive',
  walking: 'walk',
  bicycling: 'bike',
  transit: 'bus',
}

/** 坐标保留 6 位小数，避免输出一长串浮点尾巴 */
function coordText(lat: number, lng: number): string {
  return `${Number(lat.toFixed(6))},${Number(lng.toFixed(6))}`
}

/**
 * 单个地点链接：打开地图后定位到该点（标注 + 名称）。
 * 官方参数：marker=coord:lat,lng;title:名称;addr:地址，referer 必填。
 */
export function placeLink(lat: number, lng: number, name?: string, address?: string): string {
  const parts = [`coord:${coordText(lat, lng)}`]
  if (name) parts.push(`title:${name}`)
  if (address) parts.push(`addr:${address}`)
  return `https://apis.map.qq.com/uri/v1/marker?marker=${encodeURIComponent(parts.join(';'))}&referer=${URI_REFERER}`
}

export interface LinkEnd {
  lat: number
  lng: number
  name?: string
}

/**
 * 起终点导航链接：打开地图直接出「从 A 到 B」的路线页。
 * 旧实现只给终点坐标 + title=位置，打开后只是一颗无名图钉，用户没法照着走。
 * 官方参数：type=drive|walk|bike|bus、from/fromcoord、to/tocoord、referer（必填）。
 */
export function routeLink(mode: RouteMode, from: LinkEnd, to: LinkEnd): string {
  const query = [
    `type=${URI_ROUTE_TYPE[mode]}`,
    from.name ? `from=${encodeURIComponent(from.name)}` : '',
    `fromcoord=${coordText(from.lat, from.lng)}`,
    to.name ? `to=${encodeURIComponent(to.name)}` : '',
    `tocoord=${coordText(to.lat, to.lng)}`,
    `referer=${URI_REFERER}`,
  ].filter(Boolean)
  return `https://apis.map.qq.com/uri/v1/routeplan?${query.join('&')}`
}

// ================= M2：其余 WebService 接口封装 =================

export interface PlaceItem {
  id: string
  title: string
  address: string
  province?: string
  city?: string
  district?: string
  /** 电话（POI 检索与详情都会返回，能横向对比时很有用） */
  tel?: string
  /** 分类，如「美食:咖啡厅」 */
  category?: string
  location: { lat: number; lng: number }
}

/** 输入提示（T1）：keyword 必填，region 限定城市；region_fix=1 固定城市不外扩；额度 6,000/日 */
export async function suggest(
  http: { fetch: (url: URL, init?: unknown) => Promise<Response> },
  apiKey: string,
  keyword: string,
  region?: string,
): Promise<PlaceItem[]> {
  const body = await callTencentBody(http, apiKey, '/ws/place/v1/suggestion', {
    keyword,
    region,
    region_fix: region ? 1 : undefined,
    page_size: 10,
    output: 'json',
  })
  return (body.data as PlaceItem[]) ?? []
}

/** POI 搜索（T2，200/日 瓶颈接口）：boundary 为 "nearby(lat,lng,radius[,auto_extend])" 或 "region(city[,auto_extend])" */
export async function searchPlace(
  http: { fetch: (url: URL, init?: unknown) => Promise<Response> },
  apiKey: string,
  keyword: string,
  boundary: string,
  pageSize = 5,
  pageIndex = 1,
): Promise<{ count: number; list: PlaceItem[] }> {
  const body = await callTencentBody(http, apiKey, '/ws/place/v1/search', {
    keyword,
    boundary,
    page_size: pageSize,
    page_index: pageIndex,
  })
  return { count: body.count ?? 0, list: (body.data as PlaceItem[]) ?? [] }
}

/** POI 详情（T8，与 search 同池 200/日） */
export interface PlaceDetail extends PlaceItem {
  tel?: string
  category?: string
  rating?: number
}

export async function placeDetail(
  http: { fetch: (url: URL, init?: unknown) => Promise<Response> },
  apiKey: string,
  id: string,
): Promise<PlaceDetail> {
  const body = await callTencentBody(http, apiKey, '/ws/place/v1/detail', { id })
  // 该接口的 data 是**数组**（旧实现当对象读，恒报「没有找到这个地点的详情」）
  const raw = body.data as PlaceDetail | PlaceDetail[] | undefined
  const data = Array.isArray(raw) ? raw[0] : raw
  if (!data?.location) throw new Error('没有找到这个地点的详情。')
  return data
}

/** 逆地理编码（T9）：坐标→地址文字，与 geocode 同接口共享 6,000/日 */
export async function reverseGeocode(
  http: { fetch: (url: URL, init?: unknown) => Promise<Response> },
  apiKey: string,
  lat: number,
  lng: number,
): Promise<{ address: string; recommend?: string; title?: string }> {
  const body = await callTencentBody(http, apiKey, '/ws/geocoder/v1', {
    location: `${lat},${lng}`,
    get_poi: 0,
  })
  const data = payloadOf<{
    address?: string
    formatted_addresses?: { recommend?: string; title?: string }
  }>(body)
  if (!data?.address) throw new Error('没能解析这个坐标。')
  return {
    address: data.address,
    recommend: data.formatted_addresses?.recommend,
    title: data.formatted_addresses?.title,
  }
}

export interface RouteStep {
  instruction: string
  distance?: number
}

export type RouteMode = 'driving' | 'walking' | 'bicycling' | 'transit'

export interface RouteResult {
  mode: RouteMode
  distanceMeters: number
  durationMinutes: number
  steps: RouteStep[]
  from: LinkEnd
  to: LinkEnd
}

/** 公交分段：文档里 steps[] 是 mode 为 WALKING|TRANSIT 的对象，不是字符串数组 */
export interface TransitSegment {
  mode?: string
  distance?: number
  duration?: number
  /** WALKING 段：细分步行指引 */
  steps?: Array<{ instruction?: string }>
  /** TRANSIT 段：乘车线路 */
  lines?: Array<{
    title?: string
    station_count?: number
    geton?: { title?: string }
    getoff?: { title?: string }
  }>
}

/** 把公交分段展平成人类可读的换乘摘要 */
export function transitSteps(segments: TransitSegment[]): string[] {
  const out: string[] = []
  for (const seg of segments) {
    if (seg.mode === 'TRANSIT' && seg.lines?.length) {
      for (const line of seg.lines) {
        const from = line.geton?.title ?? '起点'
        const to = line.getoff?.title ?? '终点'
        const count = line.station_count ? `，坐 ${line.station_count} 站` : ''
        out.push(`${line.title ?? '公交/地铁'}：${from} 上车 → ${to} 下车${count}`)
      }
      continue
    }
    const walk = (seg.steps ?? [])
      .map((s) => s.instruction)
      .filter((text): text is string => Boolean(text))
    if (walk.length > 0) out.push(walk.join('；'))
  }
  return out
}

/**
 * 路线规划（T4）：mode ∈ driving|walking|bicycling|transit。
 * driving/walking/bicycling 共用 routes[0].{distance,duration,steps}；公交走 segments 聚合为换乘摘要。
 */
export async function route(
  http: { fetch: (url: URL, init?: unknown) => Promise<Response> },
  apiKey: string,
  mode: RouteMode,
  fromLat: number,
  fromLng: number,
  toLat: number,
  toLng: number,
  city?: string,
  cityd?: string,
  fromName?: string,
  toName?: string,
): Promise<RouteResult> {
  if (mode === 'transit') {
    const body = await callTencentBody(http, apiKey, '/ws/direction/v1/transit/', {
      from: `${fromLat},${fromLng}`,
      to: `${toLat},${toLng}`,
      city: city ?? '',
      cityd: cityd ?? city ?? '',
    })
    const data = payloadOf<{
      routes?: Array<{ distance?: number; duration?: number; steps?: TransitSegment[] }>
    }>(body)
    const r = data?.routes?.[0]
    if (!r) throw new Error('没有找到可用的公交方案，试试其他出行方式或确认城市。')
    return {
      mode,
      distanceMeters: Math.round(r.distance ?? 0),
      durationMinutes: Math.round(r.duration ?? 0),
      steps: transitSteps(r.steps ?? [])
        .slice(0, 8)
        .map((instruction) => ({ instruction })),
      from: { lat: fromLat, lng: fromLng, name: fromName },
      to: { lat: toLat, lng: toLng, name: toName },
    }
  }

  const body = await callTencentBody(http, apiKey, `/ws/direction/v1/${mode}/`, {
    from: `${fromLat},${fromLng}`,
    to: `${toLat},${toLng}`,
  })
  const data = payloadOf<{
    routes?: Array<{
      distance?: number
      duration?: number
      steps?: Array<{ instruction: string; distance?: number }>
    }>
  }>(body)
  const r = data?.routes?.[0]
  if (!r) throw new Error('没有找到可行路线，请确认起终点都在陆地且彼此可达。')
  return {
    mode,
    distanceMeters: Math.round(r.distance ?? 0),
    durationMinutes: Math.round(r.duration ?? 0),
    steps: (r.steps ?? []).slice(0, 8).map((s) => ({ instruction: s.instruction, distance: s.distance })),
    from: { lat: fromLat, lng: fromLng, name: fromName },
    to: { lat: toLat, lng: toLng, name: toName },
  }
}

/** 距离矩阵（T5）：from/to 均为 "lat,lng" 分号串，mode 限 driving|walking；duration 单位是**秒** */
export interface DistanceRow {
  distanceMeters: number
  durationMinutes: number
}

export async function distanceMatrix(
  http: { fetch: (url: URL, init?: unknown) => Promise<Response> },
  apiKey: string,
  mode: 'driving' | 'walking',
  from: string[],
  to: string[],
): Promise<DistanceRow[]> {
  const body = await callTencentBody(http, apiKey, '/ws/distance/v1/matrix', {
    mode,
    from: from.join(';'),
    to: to.join(';'),
  })
  const data = payloadOf<{
    rows?: Array<{ elements?: Array<{ distance?: number; duration?: number }> }>
  }>(body)
  const elements = data?.rows?.[0]?.elements ?? []
  if (elements.length === 0) throw new Error('距离计算失败，请检查起终点坐标。')
  return elements.map((e) => ({
    distanceMeters: Math.round(e.distance ?? 0),
    // 距离矩阵的 duration 是秒，路线规划的是分钟，这里统一换算成分钟
    durationMinutes: Math.round((e.duration ?? 0) / 60),
  }))
}

/** 静态地图 URL（T4 可选配图）：markers/center 由调用方拼，key 单独传 */
export function staticMapUrl(
  apiKey: string,
  center: { lat: number; lng: number },
  marker: { lat: number; lng: number },
  zoom = 13,
): string {
  const params = new URLSearchParams({
    center: `${center.lat},${center.lng}`,
    zoom: String(zoom),
    size: '600*300',
    markers: `${marker.lat},${marker.lng}`,
    key: apiKey,
  })
  return `https://apis.map.qq.com/ws/staticmap/v2/?${params.toString()}`
}

// ================= 说明 =================
// 腾讯 WebService 没有「实时路况」接口（旧版目录里只有搜索/提示/地理编码/路线/距离/坐标转换/IP定位），
// 原先的 /ws/traffic/v1/circle 必然返回 404，已移除 map_traffic 工具，避免模型调到一个不存在的接口。

