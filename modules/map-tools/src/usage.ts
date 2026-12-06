// map用量 指令的用量汇总（独立模块：不依赖 SDK，可单测）。

export interface UsageState {
  counter: { snapshot(): Record<string, number> }
}

/**
 * 各接口当日用量 → 主人可读文本。
 * 标注每日额度：search 200/日（与 detail 同池），其余 6,000/日。
 */
export function formatUsage(state: UsageState, today: string): string {
  const snap = state.counter.snapshot()
  const line = (api: string, label: string, quota: number): string => {
    const n = snap[api] ?? 0
    const pct = Math.min(100, Math.round((n / quota) * 100))
    return `${label}：${n}/${quota}（${pct}%）`
  }
  const rows = [
    line('search', '地点搜索（含详情）', 200),
    line('suggestion', '关键词提示', 6000),
    line('geocoder', '地理编码/逆编码', 6000),
    line('direction_driving', '路线-驾车', 6000),
    line('direction_transit', '路线-公交', 6000),
    line('direction_walking', '路线-步行', 6000),
    line('direction_bicycling', '路线-骑行', 6000),
    line('distance', '距离计算', 6000),
    line('weather', '天气', 6000),
  ]
  const total = Object.values(snap).reduce((a, b) => a + b, 0)
  return `📊 地图接口用量（${today}）\n${rows.join('\n')}\n——\n今日总调用：${total} 次`
}
