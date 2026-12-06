import { Schema } from '@aurabot/plugin-api';
import { createState, registerTools } from './tools.js';
import { formatUsage } from './usage.js';
import { createFavoriteService } from './favorite.js';
import { todayKey } from './cache.js';
export const name = 'map-tools';
export const usage = [
    '## 地图工具',
    '',
    '提供查地点（5 个核心工具：搜索 / 地址坐标互转 / 路线 / 距离 / 天气）、常用地址收藏等 AI 工具（模型自动调用）。',
    '',
    '「哪家近 / 哪家好 / 帮我比一下」这类问题会自动出**多商家对比表**（同一品牌的多家门店先合并，',
    '再按驾车距离排序，逐家给出电话、分类、距离），不再只挑一家。',
    '',
    '> **隐私说明**：所有位置数据（收藏地址、缓存、用量记录）仅保存在你的电脑本机，',
    '> 不上传任何第三方；调用腾讯地图接口时只传输当次查询必需的坐标或关键字参数。',
    '> 收藏仅主人账号可用，可随时删除。',
    '> 额度来自腾讯位置服务免费配额（个人 Key：地点搜索 200 次/日，其余接口多为 6,000 次/日），',
    '> 插件内置缓存与用量计数以节约额度。',
].join('\n');
const sessionOptions = () => {
    const factory = Schema.dynamic;
    if (typeof factory === 'function') {
        return factory('map-tools.sessions', { refresh: '刷新会话列表', allowCustom: true });
    }
    return Schema.string();
};
export const config = Schema.object({
    apiKey: Schema.string().role('secret').required().title('腾讯位置服务 API Key'),
    enabledSessions: Schema.array(sessionOptions())
        .default([])
        .description('会话白名单，留空 = 全部会话可用。最省事的填法：在要开放的群里发「/map会话 加入」，会自动写进来；也可手动输入"平台:ID"（如 onebot:123456，私聊填用户号）')
        .title('会话白名单（空=全部可用）'),
    ownerIds: Schema.array(Schema.string()).default([]).title('主人QQ号列表（收藏功能）'),
    enabledTools: Schema.array(Schema.union([
        Schema.const('search').description('地点搜索（提示+检索）'),
        Schema.const('location').description('地址⇄坐标互转'),
        Schema.const('route').description('路线规划'),
        Schema.const('distance').description('距离计算'),
        Schema.const('weather').description('天气'),
        Schema.const('favorite').description('收藏（仅主人）'),
    ]))
        .role('checkbox')
        .default([])
        .description('勾选要启用的工具；一个都不勾 = 全部启用。地点详情已并入 map_search 的 detail 模式，不用单独勾')
        .title('启用的工具（不勾=全开）'),
    defaultCity: Schema.string().default('北京').title('默认城市'),
    quotaAlert: Schema.boolean()
        .default(true)
        .description('地点搜索当日用量达到 150 次时，私聊主人提醒一次')
        .title('额度告警（私聊主人）'),
    cacheTTL: Schema.number().default(600).title('缓存基准秒数'),
});
function sessionKeyOf(session) {
    return `${session.platform}:${session.isDirect ? (session.userId ?? '') : (session.channelId ?? '')}`;
}
export function apply(ctx, config) {
    config.notifyAdmin = async (message) => {
        if (config.quotaAlert === false)
            return;
        const owners = (config.ownerIds ?? []).map(String).filter(Boolean);
        if (owners.length === 0)
            return;
        const bots = ctx.bots;
        for (const bot of bots?.list?.() ?? []) {
            const b = bot;
            if (typeof b.sendPrivateMessage !== 'function')
                continue;
            for (const owner of owners) {
                try {
                    await b.sendPrivateMessage(owner, message);
                    return;
                }
                catch {
                }
            }
        }
        ctx.logger.warn('map-tools：额度告警发送失败（没有可用的机器人或主人未加好友）');
    };
    const state = createState(config);
    const schemaService = ctx.schema;
    if (typeof schemaService?.set === 'function') {
        schemaService.set('map-tools.sessions', async () => {
            const options = [];
            const bots = ctx.bots;
            for (const bot of bots?.list?.() ?? []) {
                const b = bot;
                const platform = b.platform ?? '';
                if (!platform)
                    continue;
                try {
                    const unwrap = (r) => Array.isArray(r) ? r : (r?.data ?? []);
                    for (const guild of unwrap(await b.getGuildList?.())) {
                        const g = guild;
                        if (!g.id)
                            continue;
                        let channels = [];
                        try {
                            channels = unwrap(await b.getChannelList?.(g.id));
                        }
                        catch {
                        }
                        if (channels.length === 0) {
                            options.push(Schema.const(`${platform}:${g.id}`).description(`${g.name ?? g.id}（${platform}）`));
                        }
                        for (const ch of channels) {
                            const c = ch;
                            if (!c.id)
                                continue;
                            options.push(Schema.const(`${platform}:${c.id}`).description(`${g.name ?? g.id} · ${c.name ?? c.id}`));
                        }
                    }
                }
                catch (e) {
                    ctx.logger.debug('map-tools：拉取会话列表失败（%s）', e);
                }
            }
            if (options.length === 0) {
                options.push(Schema.const('').description('暂未拉到会话，可手动输入 平台:ID'));
            }
            return Schema.union(options);
        });
    }
    ctx.effect(() => {
        const db = ctx.database;
        if (db) {
            db.model?.extend('map_favorite', {
                primary: 'id',
                autoInc: true,
                fields: {
                    owner: 'string(64)',
                    name: 'string(64)',
                    address: 'string(255)',
                    latitude: 'double',
                    longitude: 'double',
                },
            });
            state.favorites = createFavoriteService(db);
        }
        else {
            ctx.logger.warn('map-tools：数据库未启用，收藏功能不可用');
        }
        registerTools(ctx, config, state);
        ctx.command('map用量')
            .description('查看地图接口当日用量（仅主人）')
            .action(({ session }) => {
            if (!session)
                return;
            const userId = String(session.userId ?? '');
            if (!(config.ownerIds ?? []).includes(userId)) {
                return session.send('该指令仅主人账号可用。');
            }
            return session.send(formatUsage(state, todayKey(new Date())));
        });
        ctx.command('map会话')
            .description('把当前会话加入/移出地图工具白名单（仅主人）')
            .usage('map会话 加入 | 移除 | 列表')
            .action(async ({ session, rawArgs }) => {
            if (!session)
                return;
            const userId = String(session.userId ?? '');
            if (!(config.ownerIds ?? []).includes(userId)) {
                return session.send('该指令仅主人账号可用。');
            }
            const key = sessionKeyOf({
                platform: session.platform,
                channelId: session.channelId,
                userId: session.userId,
                isDirect: session.isDirect || session.isPrivate,
            });
            const current = (config.enabledSessions ?? []).map(String);
            const action = String(rawArgs ?? '').trim();
            const label = session.isDirect ? '私聊' : `群 ${session.channelName ?? session.channelId}`;
            if (action === '' || action === '列表') {
                const lines = current.length === 0
                    ? '当前白名单为空：所有会话都能用地图工具。'
                    : `当前白名单（${current.length} 条）：\n${current.map((s) => `· ${s}`).join('\n')}`;
                return session.send(`${lines}\n本会话标识：${key}`);
            }
            if (action === '加入') {
                if (current.includes(key))
                    return session.send(`${label} 已经在白名单里了。`);
                await session.send(`已把 ${label}（${key}）加入白名单，地图工具在这个会话里可用。`);
                ctx.updateConfig({ enabledSessions: [...current, key] });
                return;
            }
            if (action === '移除') {
                if (!current.includes(key))
                    return session.send(`${label} 不在白名单里。`);
                await session.send(`已把 ${label}（${key}）移出白名单。`);
                ctx.updateConfig({ enabledSessions: current.filter((s) => s !== key) });
                return;
            }
            return session.send('用法：/map会话 加入、/map会话 移除、/map会话 列表');
        });
        return () => {
            ctx.logger.info('map-tools：已停用，内存缓存与用量记录已清空');
        };
    });
}
