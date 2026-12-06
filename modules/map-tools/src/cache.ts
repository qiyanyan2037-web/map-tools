// 内存 TTL 缓存 + 每日用量计数。均为纯内存实现：坐标类数据不落盘（隐私纪律），重启即清零。

interface CacheEntry {
  value: unknown
  expiresAt: number
}

/** 带 TTL 的内存缓存，同参数请求在 TTL 内复用结果，不重复消耗 API 额度。 */
export class TTLCache {
  private store = new Map<string, CacheEntry>()

  constructor(private ttlMs: number, private maxEntries = 500) {}

  get(key: string): unknown | undefined {
    const hit = this.store.get(key)
    if (!hit) return undefined
    if (Date.now() > hit.expiresAt) {
      this.store.delete(key)
      return undefined
    }
    return hit.value
  }

  set(key: string, value: unknown): void {
    // 简单容量控制：超限时清掉最早写入的一半
    if (this.store.size >= this.maxEntries) {
      const keys = [...this.store.keys()].slice(0, Math.floor(this.maxEntries / 2))
      for (const k of keys) this.store.delete(k)
    }
    this.store.set(key, { value, expiresAt: Date.now() + this.ttlMs })
  }

  get size(): number {
    return this.store.size
  }
}

/** 每日用量计数器，按自然日（Asia/Shanghai 语义由调用方传 YYYY-MM-DD）滚动清零。 */
export class DailyCounter {
  private day = ''
  private counts = new Map<string, number>()
  /** 已触发过告警的接口，避免重复提醒 */
  private alerted = new Set<string>()

  /** 记一次调用，返回当日累计次数 */
  incr(day: string, api: string): number {
    if (day !== this.day) {
      this.day = day
      this.counts.clear()
      this.alerted.clear()
    }
    const next = (this.counts.get(api) ?? 0) + 1
    this.counts.set(api, next)
    return next
  }

  countOf(api: string): number {
    return this.day === '' ? 0 : (this.counts.get(api) ?? 0)
  }

  /** 各接口当日用量快照，供 map用量 指令展示 */
  snapshot(): Record<string, number> {
    return Object.fromEntries(this.counts)
  }

  markAlerted(api: string): void {
    this.alerted.add(api)
  }

  hasAlerted(api: string): boolean {
    return this.alerted.has(api)
  }
}

/** 当天日期（YYYY-MM-DD），以本地时区计。 */
export function todayKey(now = new Date()): string {
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}
