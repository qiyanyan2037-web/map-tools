import { placeLink, routeLink } from './tencent.js';
export function fmtDistance(meters) {
    if (meters >= 1000)
        return `${(meters / 1000).toFixed(1)}公里`;
    return `${meters}米`;
}
export function fmtDuration(minutes) {
    if (minutes >= 60) {
        const h = Math.floor(minutes / 60);
        const m = minutes % 60;
        return m > 0 ? `${h}小时${m}分` : `${h}小时`;
    }
    return `${minutes}分钟`;
}
export function fmtPlace(item, index, extra) {
    const prefix = index !== undefined ? `${index}. ` : '';
    const region = [item.province, item.city === item.province ? '' : item.city, item.district]
        .filter(Boolean)
        .join('');
    const address = item.address ?? '';
    const place = address && address !== item.title
        ? address.startsWith(region.slice(0, 6)) || address.includes(region)
            ? address
            : `${region}${address}`
        : region;
    const addr = place ? `（${place}）` : '';
    const tags = [item.category, item.tel].filter(Boolean).join(' · ');
    const tagText = tags ? `〔${tags}〕` : '';
    const near = extra?.distanceText ? `｜距起点 ${extra.distanceText}` : '';
    const loc = item.location;
    const coord = loc ? `（坐标 ${loc.lat},${loc.lng}）` : '';
    return `${prefix}${item.title}${addr}${tagText}${near}${coord}`;
}
export function fmtDetail(detail) {
    const lines = [`【${detail.title}】`, `地址：${detail.address}`];
    if (detail.tel)
        lines.push(`电话：${detail.tel}`);
    if (detail.category)
        lines.push(`类型：${detail.category}`);
    if (detail.rating)
        lines.push(`评分：${detail.rating}`);
    lines.push(`坐标：${detail.location.lat},${detail.location.lng}`);
    lines.push(`地图链接：${placeLink(detail.location.lat, detail.location.lng, detail.title, detail.address)}`);
    return lines.join('\n');
}
export function fmtRoute(route) {
    const modeName = { driving: '驾车', walking: '步行', bicycling: '骑行', transit: '公交' }[route.mode] ?? route.mode;
    const endText = (end) => `${end.name ? `${end.name} ` : ''}(${end.lat.toFixed(6)},${end.lng.toFixed(6)})`;
    const lines = [
        `【${modeName}方案】全程约 ${fmtDistance(route.distanceMeters)}，耗时约 ${fmtDuration(route.durationMinutes)}`,
        `起点：${endText(route.from)}`,
        `终点：${endText(route.to)}`,
    ];
    if (route.steps.length > 0) {
        lines.push('主要路线：');
        for (const [i, step] of route.steps.entries()) {
            const dist = step.distance ? `（${fmtDistance(step.distance)}）` : '';
            lines.push(`${i + 1}. ${step.instruction}${dist}`);
        }
    }
    lines.push(`导航链接（起终点已带好，点开即可出发）：${routeLink(route.mode, route.from, route.to)}`);
    lines.push('注意：以上距离来自腾讯路线规划（沿道路实际里程，不是两点直线距离）。');
    return lines.join('\n');
}
export function fmtDistanceRows(rows) {
    return rows
        .map((r, i) => `${i + 1}. ${fmtDistance(r.distanceMeters)}，约 ${fmtDuration(r.durationMinutes)}`)
        .join('\n');
}
