export const TENCENT_BASE = 'https://apis.map.qq.com';
const QUOTA_STATUS = new Set([120, 121, 122, 123, 199]);
export async function callTencentBody(http, apiKey, path, params) {
    const url = new URL(path, TENCENT_BASE);
    for (const [k, v] of Object.entries(params)) {
        if (v !== undefined && v !== '')
            url.searchParams.set(k, String(v));
    }
    url.searchParams.set('key', apiKey);
    for (let attempt = 0;; attempt++) {
        await rateLimit();
        let response;
        try {
            response = await http.fetch(url);
        }
        catch (cause) {
            throw new Error(`地图服务网络请求失败：${String(cause)}`);
        }
        if (response.status === 503) {
            if (attempt < CONCURRENCY_RETRY) {
                await sleep(RETRY_DELAY_MS);
                continue;
            }
            throw new QuotaError(503);
        }
        if (!response.ok)
            throw new Error(`地图服务响应异常：HTTP ${response.status}`);
        const body = (await response.json());
        if (body.status !== 0) {
            if (body.status === 120 && attempt < CONCURRENCY_RETRY) {
                await sleep(RETRY_DELAY_MS);
                continue;
            }
            if (QUOTA_STATUS.has(body.status))
                throw new QuotaError(body.status, body.message);
            throw new Error(`地图服务返回错误（${body.status}）：${body.message}`);
        }
        return body;
    }
}
const CONCURRENCY_RETRY = 2;
const RETRY_DELAY_MS = 1100;
const MIN_INTERVAL_MS = 1100;
let lastCallAt = 0;
async function rateLimit() {
    const now = Date.now();
    const earliest = lastCallAt + MIN_INTERVAL_MS;
    lastCallAt = Math.max(now, earliest);
    const wait = lastCallAt - now;
    if (wait > 0)
        await sleep(wait);
}
function sleep(ms) {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}
export function payloadOf(body) {
    return (body.data ?? body.result);
}
export async function callTencent(http, apiKey, path, params) {
    return payloadOf(await callTencentBody(http, apiKey, path, params));
}
export class QuotaError extends Error {
    code;
    constructor(code = 503, detail = '') {
        const reason = code === 120
            ? '请求太频繁（每秒只能 1 次），隔一下再试'
            : code === 121
                ? '今日调用量已达上限，明天再试，或去腾讯位置服务控制台加配额'
                : '额度或并发受限，请稍后再试，或去腾讯位置服务控制台检查配额';
        super(`地图接口${reason}${detail ? `（腾讯状态 ${code}：${detail}）` : `（腾讯状态 ${code}）`}`);
        this.name = 'QuotaError';
        this.code = code;
    }
}
export async function geocode(http, apiKey, address, city) {
    const fullAddress = city && !address.includes(city) ? `${city}${address}` : address;
    const body = await callTencentBody(http, apiKey, '/ws/geocoder/v1/', { address: fullAddress });
    const data = payloadOf(body);
    if (!data?.location)
        throw new Error('没有找到这个地址，试试写得更具体一些（带上城市或区名）。');
    const parts = data.address_components;
    const detail = parts
        ? [parts.province, parts.city === parts.province ? undefined : parts.city, parts.district, parts.street, parts.street_number]
            .filter(Boolean)
            .join('')
        : '';
    return {
        lat: data.location.lat,
        lng: data.location.lng,
        title: data.title ?? (parts?.street ? `${parts.street}${parts.street_number ?? ''}` : undefined),
        address: detail || undefined,
        adcode: data.ad_info?.adcode !== undefined ? String(data.ad_info.adcode) : undefined,
        level: data.level !== undefined ? Number(data.level) : undefined,
    };
}
export function isAdcode(value) {
    return /^\d{6}$/.test(value);
}
export function isCoord(value) {
    return /^-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?$/.test(value);
}
export async function weather(http, apiKey, query) {
    const q = typeof query === 'string'
        ? isCoord(query)
            ? { location: query }
            : { adcode: query }
        : query;
    if (!q.adcode && !q.location) {
        throw new Error('查天气需要行政区划码（如北京 110000）或坐标（lat,lng），城市名腾讯不认。');
    }
    const body = await callTencentBody(http, apiKey, '/ws/weather/v1/', {
        adcode: q.adcode,
        location: q.location,
        type: q.type ?? 'now',
    });
    const data = payloadOf(body);
    if (!data?.realtime && !data?.future?.length)
        throw new Error('没有查到该位置的天气。');
    return data;
}
export function decompressPolyline(compressed) {
    const nums = compressed.split(',').map(Number);
    for (let i = 2; i < nums.length; i++)
        nums[i] = nums[i - 2] + nums[i] / 1_000_000;
    const points = [];
    for (let i = 0; i + 1 < nums.length; i += 2)
        points.push([nums[i], nums[i + 1]]);
    return points;
}
const URI_REFERER = 'map-tools';
const URI_ROUTE_TYPE = {
    driving: 'drive',
    walking: 'walk',
    bicycling: 'bike',
    transit: 'bus',
};
function coordText(lat, lng) {
    return `${Number(lat.toFixed(6))},${Number(lng.toFixed(6))}`;
}
export function placeLink(lat, lng, name, address) {
    const parts = [`coord:${coordText(lat, lng)}`];
    if (name)
        parts.push(`title:${name}`);
    if (address)
        parts.push(`addr:${address}`);
    return `https://apis.map.qq.com/uri/v1/marker?marker=${encodeURIComponent(parts.join(';'))}&referer=${URI_REFERER}`;
}
export function routeLink(mode, from, to) {
    const query = [
        `type=${URI_ROUTE_TYPE[mode]}`,
        from.name ? `from=${encodeURIComponent(from.name)}` : '',
        `fromcoord=${coordText(from.lat, from.lng)}`,
        to.name ? `to=${encodeURIComponent(to.name)}` : '',
        `tocoord=${coordText(to.lat, to.lng)}`,
        `referer=${URI_REFERER}`,
    ].filter(Boolean);
    return `https://apis.map.qq.com/uri/v1/routeplan?${query.join('&')}`;
}
export async function suggest(http, apiKey, keyword, region) {
    const body = await callTencentBody(http, apiKey, '/ws/place/v1/suggestion', {
        keyword,
        region,
        region_fix: region ? 1 : undefined,
        page_size: 10,
        output: 'json',
    });
    return body.data ?? [];
}
export async function searchPlace(http, apiKey, keyword, boundary, pageSize = 5, pageIndex = 1) {
    const body = await callTencentBody(http, apiKey, '/ws/place/v1/search', {
        keyword,
        boundary,
        page_size: pageSize,
        page_index: pageIndex,
    });
    return { count: body.count ?? 0, list: body.data ?? [] };
}
export async function placeDetail(http, apiKey, id) {
    const body = await callTencentBody(http, apiKey, '/ws/place/v1/detail', { id });
    const raw = body.data;
    const data = Array.isArray(raw) ? raw[0] : raw;
    if (!data?.location)
        throw new Error('没有找到这个地点的详情。');
    return data;
}
export async function reverseGeocode(http, apiKey, lat, lng) {
    const body = await callTencentBody(http, apiKey, '/ws/geocoder/v1', {
        location: `${lat},${lng}`,
        get_poi: 0,
    });
    const data = payloadOf(body);
    if (!data?.address)
        throw new Error('没能解析这个坐标。');
    return {
        address: data.address,
        recommend: data.formatted_addresses?.recommend,
        title: data.formatted_addresses?.title,
    };
}
export function transitSteps(segments) {
    const out = [];
    for (const seg of segments) {
        if (seg.mode === 'TRANSIT' && seg.lines?.length) {
            for (const line of seg.lines) {
                const from = line.geton?.title ?? '起点';
                const to = line.getoff?.title ?? '终点';
                const count = line.station_count ? `，坐 ${line.station_count} 站` : '';
                out.push(`${line.title ?? '公交/地铁'}：${from} 上车 → ${to} 下车${count}`);
            }
            continue;
        }
        const walk = (seg.steps ?? [])
            .map((s) => s.instruction)
            .filter((text) => Boolean(text));
        if (walk.length > 0)
            out.push(walk.join('；'));
    }
    return out;
}
export async function route(http, apiKey, mode, fromLat, fromLng, toLat, toLng, city, cityd, fromName, toName) {
    if (mode === 'transit') {
        const body = await callTencentBody(http, apiKey, '/ws/direction/v1/transit/', {
            from: `${fromLat},${fromLng}`,
            to: `${toLat},${toLng}`,
            city: city ?? '',
            cityd: cityd ?? city ?? '',
        });
        const data = payloadOf(body);
        const r = data?.routes?.[0];
        if (!r)
            throw new Error('没有找到可用的公交方案，试试其他出行方式或确认城市。');
        return {
            mode,
            distanceMeters: Math.round(r.distance ?? 0),
            durationMinutes: Math.round(r.duration ?? 0),
            steps: transitSteps(r.steps ?? [])
                .slice(0, 8)
                .map((instruction) => ({ instruction })),
            from: { lat: fromLat, lng: fromLng, name: fromName },
            to: { lat: toLat, lng: toLng, name: toName },
        };
    }
    const body = await callTencentBody(http, apiKey, `/ws/direction/v1/${mode}/`, {
        from: `${fromLat},${fromLng}`,
        to: `${toLat},${toLng}`,
    });
    const data = payloadOf(body);
    const r = data?.routes?.[0];
    if (!r)
        throw new Error('没有找到可行路线，请确认起终点都在陆地且彼此可达。');
    return {
        mode,
        distanceMeters: Math.round(r.distance ?? 0),
        durationMinutes: Math.round(r.duration ?? 0),
        steps: (r.steps ?? []).slice(0, 8).map((s) => ({ instruction: s.instruction, distance: s.distance })),
        from: { lat: fromLat, lng: fromLng, name: fromName },
        to: { lat: toLat, lng: toLng, name: toName },
    };
}
export async function distanceMatrix(http, apiKey, mode, from, to) {
    const body = await callTencentBody(http, apiKey, '/ws/distance/v1/matrix', {
        mode,
        from: from.join(';'),
        to: to.join(';'),
    });
    const data = payloadOf(body);
    const elements = data?.rows?.[0]?.elements ?? [];
    if (elements.length === 0)
        throw new Error('距离计算失败，请检查起终点坐标。');
    return elements.map((e) => ({
        distanceMeters: Math.round(e.distance ?? 0),
        durationMinutes: Math.round((e.duration ?? 0) / 60),
    }));
}
export function staticMapUrl(apiKey, center, marker, zoom = 13) {
    const params = new URLSearchParams({
        center: `${center.lat},${center.lng}`,
        zoom: String(zoom),
        size: '600*300',
        markers: `${marker.lat},${marker.lng}`,
        key: apiKey,
    });
    return `https://apis.map.qq.com/ws/staticmap/v2/?${params.toString()}`;
}
