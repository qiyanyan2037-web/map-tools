/**
 * 多商家横向对比：去重 + 表格化。
 *
 * 为什么单独一层：腾讯 POI 检索会把同一家店的多个门头当成多条结果
 * （实测「咖啡」在北京返回 7 条里有 3 条是「故宫角楼咖啡」的不同门头），
 * 模型直接把 7 条念出来就是在念同一家店的三遍。而且腾讯的检索结果里
 * 只有名称/地址/电话/分类/坐标，没有价格和评分，模型很容易自己"补"价格。
 * 所以这里做两件事：把同品牌门头合并成一条（保留最近的那个），
 * 并把可比较的字段一次排成表，模型只要照抄就不会漏项、也不会编。
 */
import type { PlaceItem } from './tencent.js'
import { fmtDistance, fmtDuration } from './format.js'

/** 品牌名归一化：去括号注释、去门店后缀，用于把同名门头认成一家 */
export function normalizeTitle(title: string): string {
  return String(title ?? '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .replace(/\s+/g, '')
    .replace(/(门店|分店|旗舰店|店)$/u, '')
    .toLowerCase()
}

export interface CompareRow {
  item: PlaceItem
  distanceMeters?: number
  durationMinutes?: number
}

/**
 * 同一个品牌名只留第一条（调用方已按距离升序），其余丢弃并计数。
 * 注意：门店名带不同地标时（「XX咖啡(国贸店)」「XX咖啡(西单店)」）归一化后会相同，
 * 这是想要的效果——对用户来说"哪家近"比"这家开了几家店"更重要。
 */
export function dedupeRows(rows: CompareRow[]): { rows: CompareRow[]; merged: number } {
  const seen = new Map<string, CompareRow>()
  let merged = 0
  for (const row of rows) {
    const key = normalizeTitle(row.item.title)
    if (seen.has(key)) {
      merged++
      continue
    }
    seen.set(key, row)
  }
  return { rows: [...seen.values()], merged }
}

export interface CompareInput {
  keyword: string
  total: number
  originTitle?: string
  rows: CompareRow[]
  merged: number
}

/** 一行一家店：名称 ｜ 距离 ｜ 电话 ｜ 分类 ｜ 地址 */
export function fmtCompareTable(input: CompareInput): string {
  const { keyword, total, originTitle, rows, merged } = input
  const scope = originTitle ? `按驾车距离从近到远（起点：${originTitle}）` : '按相关度排序（没给起点，所以没有距离）'
  const dedupe = merged > 0 ? `，已合并${merged}个重复门头` : ''
  const head = `【对比：${keyword}】共${total}家，取${rows.length}家，${scope}${dedupe}`
  const lines: string[] = []
  rows.forEach((row, index) => {
    const item = row.item
    const distance =
      row.distanceMeters !== undefined && row.durationMinutes !== undefined
        ? `${fmtDistance(row.distanceMeters)}/${fmtDuration(row.durationMinutes)}`
        : '—'
    const tel = item.tel ? String(item.tel) : '无电话'
    const category = item.category ? String(item.category) : '—'
    const address = item.address ? String(item.address) : '—'
    lines.push(`${index + 1}. ${item.title} ｜ ${distance} ｜ ${tel} ｜ ${category} ｜ ${address}`)
  })
  const tail =
    '说明：腾讯只给名称/地址/电话/分类/距离，没有价格、评分、营业时间和排队情况；' +
    '「距离/时间」是驾车沿道路的实际里程与耗时，不是两点直线。价格和评价只能让用户自己点店名查。'
  return [head, ...lines, '', tail].join('\n')
}
