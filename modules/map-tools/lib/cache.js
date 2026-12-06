export class TTLCache {
    ttlMs;
    maxEntries;
    store = new Map();
    constructor(ttlMs, maxEntries = 500) {
        this.ttlMs = ttlMs;
        this.maxEntries = maxEntries;
    }
    get(key) {
        const hit = this.store.get(key);
        if (!hit)
            return undefined;
        if (Date.now() > hit.expiresAt) {
            this.store.delete(key);
            return undefined;
        }
        return hit.value;
    }
    set(key, value) {
        if (this.store.size >= this.maxEntries) {
            const keys = [...this.store.keys()].slice(0, Math.floor(this.maxEntries / 2));
            for (const k of keys)
                this.store.delete(k);
        }
        this.store.set(key, { value, expiresAt: Date.now() + this.ttlMs });
    }
    get size() {
        return this.store.size;
    }
}
export class DailyCounter {
    day = '';
    counts = new Map();
    alerted = new Set();
    incr(day, api) {
        if (day !== this.day) {
            this.day = day;
            this.counts.clear();
            this.alerted.clear();
        }
        const next = (this.counts.get(api) ?? 0) + 1;
        this.counts.set(api, next);
        return next;
    }
    countOf(api) {
        return this.day === '' ? 0 : (this.counts.get(api) ?? 0);
    }
    snapshot() {
        return Object.fromEntries(this.counts);
    }
    markAlerted(api) {
        this.alerted.add(api);
    }
    hasAlerted(api) {
        return this.alerted.has(api);
    }
}
export function todayKey(now = new Date()) {
    const y = now.getFullYear();
    const m = String(now.getMonth() + 1).padStart(2, '0');
    const d = String(now.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}
