export function sessionAllowed(session, enabledSessions) {
    if (!session || !session.platform)
        return true;
    if (enabledSessions.length === 0)
        return true;
    const candidates = [
        `${session.platform}:${session.channelId ?? ''}`,
        `${session.platform}:${session.userId ?? ''}`,
    ];
    return enabledSessions.some((entry) => candidates.includes(entry));
}
export function isOwnerSession(session, ownerIds) {
    return Boolean(session && session.userId !== undefined && ownerIds.includes(session.userId));
}
export function maskPrivateText(text, isDirect) {
    if (isDirect)
        return text;
    const safeLines = text
        .split('\n')
        .filter((line) => !/^地址：/.test(line) && !/^坐标：/.test(line) && !/https?:\/\//.test(line));
    return safeLines.join('\n') || '（该结果含私人位置信息，群聊中仅可私下查看）';
}
