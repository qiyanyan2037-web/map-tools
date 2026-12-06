export function formatUsage(state, today) {
    const snap = state.counter.snapshot();
    const line = (api, label, quota) => {
        const n = snap[api] ?? 0;
        const pct = Math.min(100, Math.round((n / quota) * 100));
        return `${label}：${n}/${quota}（${pct}%）`;
    };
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
    ];
    const total = Object.values(snap).reduce((a, b) => a + b, 0);
    return `📊 地图接口用量（${today}）\n${rows.join('\n')}\n——\n今日总调用：${total} 次`;
}
