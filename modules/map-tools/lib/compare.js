import { fmtDistance, fmtDuration } from './format.js';
export function normalizeTitle(title) {
    return String(title ?? '')
        .replace(/[（(][^）)]*[）)]/g, '')
        .replace(/\s+/g, '')
        .replace(/(门店|分店|旗舰店|店)$/u, '')
        .toLowerCase();
}
export function dedupeRows(rows) {
    const seen = new Map();
    let merged = 0;
    for (const row of rows) {
        const key = normalizeTitle(row.item.title);
        if (seen.has(key)) {
            merged++;
            continue;
        }
        seen.set(key, row);
    }
    return { rows: [...seen.values()], merged };
}
export function fmtCompareTable(input) {
    const { keyword, total, originTitle, rows, merged } = input;
    const scope = originTitle ? `按驾车距离从近到远（起点：${originTitle}）` : '按相关度排序（没给起点，所以没有距离）';
    const dedupe = merged > 0 ? `，已合并${merged}个重复门头` : '';
    const head = `【对比：${keyword}】共${total}家，取${rows.length}家，${scope}${dedupe}`;
    const lines = [];
    rows.forEach((row, index) => {
        const item = row.item;
        const distance = row.distanceMeters !== undefined && row.durationMinutes !== undefined
            ? `${fmtDistance(row.distanceMeters)}/${fmtDuration(row.durationMinutes)}`
            : '—';
        const tel = item.tel ? String(item.tel) : '无电话';
        const category = item.category ? String(item.category) : '—';
        const address = item.address ? String(item.address) : '—';
        lines.push(`${index + 1}. ${item.title} ｜ ${distance} ｜ ${tel} ｜ ${category} ｜ ${address}`);
    });
    const tail = '说明：腾讯只给名称/地址/电话/分类/距离，没有价格、评分、营业时间和排队情况；' +
        '「距离/时间」是驾车沿道路的实际里程与耗时，不是两点直线。价格和评价只能让用户自己点店名查。';
    return [head, ...lines, '', tail].join('\n');
}
