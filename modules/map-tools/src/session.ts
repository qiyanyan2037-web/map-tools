// 会话判定与群聊脱敏（需求文档 4.0 隐私层）。

/** 判断会话是否在白名单内。空白名单 = 全部可用。条目格式 "platform:channelId" 或 "platform:userId"。 */
export function sessionAllowed(
  session:
    | { platform?: string; channelId?: string; userId?: string; isDirect?: boolean; isPrivate?: boolean }
    | undefined,
  enabledSessions: string[],
): boolean {
  // 工具目录 / 启动校验时宿主可能不给 session，此时不按会话过滤
  if (!session || !session.platform) return true
  if (enabledSessions.length === 0) return true
  const candidates = [
    `${session.platform}:${session.channelId ?? ''}`,
    `${session.platform}:${session.userId ?? ''}`,
  ]
  return enabledSessions.some((entry) => candidates.includes(entry))
}

/** 判断会话用户是否为主人（ownerIds 命中即算）。 */
export function isOwnerSession(
  session: { userId?: string } | undefined,
  ownerIds: string[],
): boolean {
  return Boolean(session && session.userId !== undefined && ownerIds.includes(session.userId))
}

/**
 * 群聊脱敏：把结果中的完整地址/精确坐标降级为模糊表述。
 * isDirect（私聊）原样返回；群聊只保留第一行（通常是名称/概述），地址与坐标行全部剔除。
 */
export function maskPrivateText(text: string, isDirect: boolean): string {
  if (isDirect) return text
  const safeLines = text
    .split('\n')
    .filter((line) => !/^地址：/.test(line) && !/^坐标：/.test(line) && !/https?:\/\//.test(line))
  return safeLines.join('\n') || '（该结果含私人位置信息，群聊中仅可私下查看）'
}
