export const FAVORITE_LIMIT = 20;
export function createFavoriteService(db) {
    return {
        async list(owner) {
            return db.get('map_favorite', { owner });
        },
        async add(record) {
            const existing = await db.get('map_favorite', { owner: record.owner });
            if (existing.length >= FAVORITE_LIMIT)
                return 'limit';
            await db.remove('map_favorite', { owner: record.owner, name: record.name });
            await db.create('map_favorite', record);
            return 'ok';
        },
        async remove(owner, name) {
            const before = await db.get('map_favorite', { owner, name });
            if (before.length === 0)
                return false;
            await db.remove('map_favorite', { owner, name });
            return true;
        },
    };
}
export function fmtFavorites(records) {
    if (records.length === 0)
        return '还没有收藏的地址。用"收藏 家"加一个吧。';
    return records
        .map((r, i) => `${i + 1}. ${r.name}：${r.address}（${r.latitude},${r.longitude}）`)
        .join('\n');
}
