// 工具返回值格式化：全部输出模型可读、可直接转述给用户的紧凑中文文本。

import type { PlaceItem, PlaceDetail, RouteResult, DistanceRow } from './tencent.js'
import { placeLink, routeLink } from './tencent.js'

/** 米 → "1.2公里"/"350米" */
export function fmtDistance(meters: number): string {
  if (meters >= 1000) return `${(meters / 1000).toFixed(1)}公里`
  return `${meters}米`
}

/** 分钟 → "1小时25分"/"35分钟" */
export function fmtDuration(minutes: number): string {
  if (minutes >= 60) {
    const h = Math.floor(minutes / 60)
    const m = minutes % 60
    return m > 0 ? `${h}小时${m}分` : `${h}小时`
  }
  return `${minutes}分钟`
}

/**
 * PlaceItem → 单行文本（省 token）。
 * 必须带坐标：搜索结果里没有坐标，模型就会自己估一个经纬度去算路线，
 * 于是出现「明明搜到了店，算出来的距离却是别的朝向」这种错。
 * 顺带把分类和电话带上：腾讯的检索结果里本来就有，只是旧实现丢掉了，
 * 于是模型拿不到任何可横向对比的字段，只能回一句"你自己点进去看"。
 */
export function fmtPlace(item: PlaceItem, index?: number, extra?: { distanceText?: string }): string {
  const prefix = index !== undefined ? `${index}. ` : ''
  // 直辖市的 province 与 city 相同，去掉重复的「北京市北京市」
  const region = [item.province, item.city === item.province ? '' : item.city, item.district]
    .filter(Boolean)
    .join('')
  const address = item.address ?? ''
  // 腾讯的 address 往往已经带上了省市，再前缀一次会变成「北京市北京市西城区…」
  const place =
    address && address !== item.title
      ? address.startsWith(region.slice(0, 6)) || address.includes(region)
        ? address
        : `${region}${address}`
      : region
  const addr = place ? `（${place}）` : ''
  const tags = [item.category, item.tel].filter(Boolean).join(' · ')
  const tagText = tags ? `〔${tags}〕` : ''
  const near = extra?.distanceText ? `｜距起点 ${extra.distanceText}` : ''
  const loc = item.location
  const coord = loc ? `（坐标 ${loc.lat},${loc.lng}）` : ''
  return `${prefix}${item.title}${addr}${tagText}${near}${coord}`
}

/** POI 详情 → 多行文本 */
export function fmtDetail(detail: PlaceDetail): string {
  const lines = [`【${detail.title}】`, `地址：${detail.address}`]
  if (detail.tel) lines.push(`电话：${detail.tel}`)
  if (detail.category) lines.push(`类型：${detail.category}`)
  if (detail.rating) lines.push(`评分：${detail.rating}`)
  lines.push(`坐标：${detail.location.lat},${detail.location.lng}`)
  lines.push(`地图链接：${placeLink(detail.location.lat, detail.location.lng, detail.title, detail.address)}`)
  return lines.join('\n')
}

/** 路线结果 → 多行文本：起终点 + 距离/时长 + 前 N 步摘要 + 起终点导航链接 */
export function fmtRoute(route: RouteResult): string {
  const modeName = { driving: '驾车', walking: '步行', bicycling: '骑行', transit: '公交' }[route.mode] ?? route.mode
  const endText = (end: { lat: number; lng: number; name?: string }) =>
    `${end.name ? `${end.name} ` : ''}(${end.lat.toFixed(6)},${end.lng.toFixed(6)})`
  const lines = [
    `【${modeName}方案】全程约 ${fmtDistance(route.distanceMeters)}，耗时约 ${fmtDuration(route.durationMinutes)}`,
    `起点：${endText(route.from)}`,
    `终点：${endText(route.to)}`,
  ]
  if (route.steps.length > 0) {
    lines.push('主要路线：')
    for (const [i, step] of route.steps.entries()) {
      const dist = step.distance ? `（${fmtDistance(step.distance)}）` : ''
      lines.push(`${i + 1}. ${step.instruction}${dist}`)
    }
  }
  lines.push(`导航链接（起终点已带好，点开即可出发）：${routeLink(route.mode, route.from, route.to)}`)
  lines.push('注意：以上距离来自腾讯路线规划（沿道路实际里程，不是两点直线距离）。')
  return lines.join('\n')
}

/** 距离矩阵 → 多行文本 */
export function fmtDistanceRows(rows: DistanceRow[]): string {
  return rows
    .map((r, i) => `${i + 1}. ${fmtDistance(r.distanceMeters)}，约 ${fmtDuration(r.durationMinutes)}`)
    .join('\n')
}
