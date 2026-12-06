// map-tools：腾讯地图 AI 工具集（查地点 / 路线 / 天气 / 收藏）。
//
// 隐私声明：本插件的所有位置数据（收藏、缓存、用量记录）仅保存在本机，
// 不上传任何第三方；调用腾讯接口时仅传输当次查询必需的坐标或关键字参数。

import { Schema, type Ctx } from '@aurabot/plugin-api'
import type { MapConfig } from './tencent.js'
import { createState, registerTools } from './tools.js'
import { formatUsage } from './usage.js'
import { createFavoriteService } from './favorite.js'
import { todayKey } from './cache.js'

export const name = 'map-tools'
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
].join('\n')

// 兼容层：旧宿主（如 v2.0.0-beta.29）没有 Schema.dynamic，退化成普通字符串数组，
// 配置页失去「拉取会话候选」的下拉；此时用 /map会话 指令在目标群里直接加入白名单。
const sessionOptions = () => {
  const factory = (
    Schema as unknown as {
      dynamic?: (name: string, options: Record<string, unknown>) => ReturnType<typeof Schema.string>
    }
  ).dynamic
  if (typeof factory === 'function') {
    return factory('map-tools.sessions', { refresh: '刷新会话列表', allowCustom: true })
  }
  return Schema.string()
}

export const config = Schema.object({
  apiKey: Schema.string().role('secret').required().title('腾讯位置服务 API Key'),
  enabledSessions: Schema.array(sessionOptions())
    .default([])
    .description(
      '会话白名单，留空 = 全部会话可用。最省事的填法：在要开放的群里发「/map会话 加入」，会自动写进来；也可手动输入"平台:ID"（如 onebot:123456，私聊填用户号）',
    )
    .title('会话白名单（空=全部可用）'),
  ownerIds: Schema.array(Schema.string()).default([]).title('主人QQ号列表（收藏功能）'),
  enabledTools: Schema.array(
    Schema.union([
      Schema.const('search').description('地点搜索（提示+检索）'),
      Schema.const('location').description('地址⇄坐标互转'),
      Schema.const('route').description('路线规划'),
      Schema.const('distance').description('距离计算'),
      Schema.const('weather').description('天气'),
      Schema.const('favorite').description('收藏（仅主人）'),
    ]),
  )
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
})

/** 会话在白名单里的写法：群用 channelId，私聊用 userId */
function sessionKeyOf(session: {
  platform: string
  channelId?: string
  userId?: string
  isDirect?: boolean
}): string {
  return `${session.platform}:${session.isDirect ? (session.userId ?? '') : (session.channelId ?? '')}`
}

export function apply(ctx: Ctx, config: MapConfig) {
  // 额度告警：默认私聊主人（quotaAlert 关掉就静默）；逐个机器人试，失败换下一个。
  config.notifyAdmin = async (message: string) => {
    if (config.quotaAlert === false) return
    const owners = ((config.ownerIds as string[]) ?? []).map(String).filter(Boolean)
    if (owners.length === 0) return
    const bots = (ctx as unknown as { bots?: { list?: () => unknown[] } }).bots
    for (const bot of bots?.list?.() ?? []) {
      const b = bot as { sendPrivateMessage?: (userId: string, content: unknown) => Promise<unknown> }
      if (typeof b.sendPrivateMessage !== 'function') continue
      for (const owner of owners) {
        try {
          await b.sendPrivateMessage(owner, message)
          return
        } catch {
          /* 这个号发不出去（未加好友等），换下一个 */
        }
      }
    }
    ctx.logger.warn('map-tools：额度告警发送失败（没有可用的机器人或主人未加好友）')
  }

  const state = createState(config)

  // 动态会话候选：新版宿主才有 Schema.dynamic；旧宿主走 /map会话 指令兜底。
  // allowCustom 兜底：私聊用户号、平台未适配列表接口时可手动输入。
  const schemaService = (
    ctx as unknown as {
      schema?: { set?: (name: string, provider: () => Promise<unknown>) => unknown }
    }
  ).schema
  if (typeof schemaService?.set === 'function') {
    schemaService.set('map-tools.sessions', async () => {
      const options: unknown[] = []
      const bots = (ctx as unknown as { bots?: { list?: () => unknown[] } }).bots
      for (const bot of bots?.list?.() ?? []) {
        const b = bot as {
          platform?: string
          getGuildList?: () => Promise<unknown>
          getChannelList?: (guildId: string) => Promise<unknown>
        }
        const platform = b.platform ?? ''
        if (!platform) continue
        try {
          const unwrap = (r: unknown): unknown[] =>
            Array.isArray(r) ? r : ((r as { data?: unknown[] })?.data ?? [])
          for (const guild of unwrap(await b.getGuildList?.())) {
            const g = guild as { id?: string; name?: string }
            if (!g.id) continue
            let channels: unknown[] = []
            try {
              channels = unwrap(await b.getChannelList?.(g.id))
            } catch {
              /* 部分平台不支持频道列表，跳过 */
            }
            if (channels.length === 0) {
              options.push(
                Schema.const(`${platform}:${g.id}`).description(`${g.name ?? g.id}（${platform}）`),
              )
            }
            for (const ch of channels) {
              const c = ch as { id?: string; name?: string }
              if (!c.id) continue
              options.push(
                Schema.const(`${platform}:${c.id}`).description(`${g.name ?? g.id} · ${c.name ?? c.id}`),
              )
            }
          }
        } catch (e) {
          ctx.logger.debug('map-tools：拉取会话列表失败（%s）', e)
        }
      }
      if (options.length === 0) {
        options.push(Schema.const('').description('暂未拉到会话，可手动输入 平台:ID'))
      }
      return Schema.union(options as never[])
    })
  }

  // 数据库（收藏）：不可用时 favorite 工具自动不注册，其余工具不受影响
  ctx.effect(() => {
    const db = (ctx as unknown as { database?: unknown }).database as
      | {
          get: (table: string, query: Record<string, unknown>) => Promise<never[]>
          create: (table: string, row: never) => Promise<never>
          remove: (table: string, query: Record<string, unknown>) => Promise<unknown>
          model?: {
            extend: (table: string, config: Record<string, unknown>) => void
          }
        }
      | undefined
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
      })
      state.favorites = createFavoriteService(
        db as unknown as Parameters<typeof createFavoriteService>[0],
      )
    } else {
      ctx.logger.warn('map-tools：数据库未启用，收藏功能不可用')
    }

    registerTools(ctx, config, state)

    // map用量 指令：主人专用，查看各接口当日用量与额度水位（需求文档 3.2）
    ctx.command('map用量')
      .description('查看地图接口当日用量（仅主人）')
      .action(({ session }) => {
        if (!session) return
        const userId = String(session.userId ?? '')
        if (!((config.ownerIds as string[]) ?? []).includes(userId)) {
          return session.send('该指令仅主人账号可用。')
        }
        return session.send(formatUsage(state, todayKey(new Date())))
      })

    // map会话 指令：在目标群里发「/map会话 加入」把该会话写进白名单。
    // 旧宿主的配置页拉不到会话列表，这是最省事的添加方式。
    ctx.command('map会话')
      .description('把当前会话加入/移出地图工具白名单（仅主人）')
      .usage('map会话 加入 | 移除 | 列表')
      .action(async ({ session, rawArgs }) => {
        if (!session) return
        const userId = String(session.userId ?? '')
        if (!((config.ownerIds as string[]) ?? []).includes(userId)) {
          return session.send('该指令仅主人账号可用。')
        }
        const key = sessionKeyOf({
          platform: session.platform,
          channelId: session.channelId,
          userId: session.userId,
          isDirect: session.isDirect || session.isPrivate,
        })
        const current = ((config.enabledSessions as string[]) ?? []).map(String)
        const action = String(rawArgs ?? '').trim()
        const label = session.isDirect ? '私聊' : `群 ${session.channelName ?? session.channelId}`

        if (action === '' || action === '列表') {
          const lines =
            current.length === 0
              ? '当前白名单为空：所有会话都能用地图工具。'
              : `当前白名单（${current.length} 条）：\n${current.map((s) => `· ${s}`).join('\n')}`
          return session.send(`${lines}\n本会话标识：${key}`)
        }
        if (action === '加入') {
          if (current.includes(key)) return session.send(`${label} 已经在白名单里了。`)
          // 先回复再写配置：写配置会触发模块重载，回复放后面可能发不出去
          await session.send(`已把 ${label}（${key}）加入白名单，地图工具在这个会话里可用。`)
          ctx.updateConfig({ enabledSessions: [...current, key] })
          return
        }
        if (action === '移除') {
          if (!current.includes(key)) return session.send(`${label} 不在白名单里。`)
          await session.send(`已把 ${label}（${key}）移出白名单。`)
          ctx.updateConfig({ enabledSessions: current.filter((s) => s !== key) })
          return
        }
        return session.send('用法：/map会话 加入、/map会话 移除、/map会话 列表')
      })

    return () => {
      // 工具随插件停用自动撤销；缓存与计数随实例销毁
      ctx.logger.info('map-tools：已停用，内存缓存与用量记录已清空')
    }
  })
}

