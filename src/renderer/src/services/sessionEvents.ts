import type { Bot } from '@/types'

export function matchesEventSession(bot: Bot, sessionId?: string, requestSessionKey?: string | null): boolean {
  if (sessionId && bot.activeSessionId) return sessionId === bot.activeSessionId
  if (sessionId && !bot.activeSessionId && !bot.hermesSessionKey && bot.hermesPreview?.sessionId === sessionId) return true
  if (requestSessionKey !== undefined) {
    return requestSessionKey === null
      ? !bot.activeSessionId && !bot.hermesSessionKey
      : requestSessionKey === bot.hermesSessionKey
  }
  return !sessionId
}

export function getEventBot(
  bots: readonly Bot[],
  accountId: string,
  conversationId?: string,
  sessionId?: string,
  requestSessionKey?: string | null
): Bot | undefined {
  const matches = (bot: Bot) => bot.activeAccountId === accountId &&
    matchesEventSession(bot, sessionId, requestSessionKey)
  // Adapters use accountId only when there is no explicit bot ID.
  return conversationId && conversationId !== accountId
    ? bots.find((bot) => bot.id === conversationId && matches(bot))
    : bots.find(matches)
}
