// 收藏服务（T7）：本地数据库 map_favorite 表，仅主人可用，每主人上限 20 条。
// 所有数据仅存本机（需求文档 4.0 隐私层）。
// 表结构在入口 apply() 里通过 db.model.extend('map_favorite', {...}) 声明，
// 本文件只依赖下面的最小接口（FavoriteDb），不直接引用 minato 类型。

export interface FavoriteRecord {
  id?: number
  owner: string
  name: string
  address: string
  latitude: number
  longitude: number
}

/** 收藏上限：每主人 20 条 */
export const FAVORITE_LIMIT = 20

/** 数据库操作的最小接口（便于单测与解耦 minato 具体实现） */
export interface FavoriteStore {
  list(owner: string): Promise<FavoriteRecord[]>
  add(record: FavoriteRecord): Promise<'ok' | 'limit'>
  remove(owner: string, name: string): Promise<boolean>
}

export function createFavoriteService(
  db: {
    get: (table: string, query: Record<string, unknown>) => Promise<FavoriteRecord[]>
    create: (table: string, row: FavoriteRecord) => Promise<FavoriteRecord>
    remove: (table: string, query: Record<string, unknown>) => Promise<unknown>
  },
): FavoriteStore {
  return {
    async list(owner) {
      return db.get('map_favorite', { owner })
    },

    async add(record) {
      const existing = await db.get('map_favorite', { owner: record.owner })
      if (existing.length >= FAVORITE_LIMIT) return 'limit'
      // 同名覆盖：删旧再存新，避免重复
      await db.remove('map_favorite', { owner: record.owner, name: record.name })
      await db.create('map_favorite', record)
      return 'ok'
    },

    async remove(owner, name) {
      const before = await db.get('map_favorite', { owner, name })
      if (before.length === 0) return false
      await db.remove('map_favorite', { owner, name })
      return true
    },
  }
}

/** 收藏列表 → 文本（含坐标，由 maskPrivateText 决定是否脱敏） */
export function fmtFavorites(records: FavoriteRecord[]): string {
  if (records.length === 0) return '还没有收藏的地址。用"收藏 家"加一个吧。'
  return records
    .map(
      (r, i) =>
        `${i + 1}. ${r.name}：${r.address}（${r.latitude},${r.longitude}）`,
    )
    .join('\n')
}
