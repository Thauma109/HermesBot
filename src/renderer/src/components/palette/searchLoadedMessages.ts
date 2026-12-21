import { hermesConversationScope } from '@/store/prefsStore'
import type { Bot, ChatMessage } from '@/types'

export interface LoadedMessageHit {
  bot: Bot
  scope: string
  sessionId?: string
  message: ChatMessage
}

export function searchLoadedMessages(
  bots: readonly Bot[], messages: Record<string, ChatMessage[]>,
  cached: ReadonlyMap<string, readonly ChatMessage[]>, hidden: Record<string, string[]>, query: string, limit: number
): { hits: LoadedMessageHit[]; total: number } {
  const hits: LoadedMessageHit[] = []
  const owners = new Map(bots.map(bot => [bot.id, bot]))
  function search(bot: Bot, scope: string, sessionId: string | undefined, rows: readonly ChatMessage[]) {
    const excluded = new Set(hidden[scope])
    for (const message of rows) {
      if (!excluded.has(message.id) && message.text.toLowerCase().includes(query)) {
        hits.push({ bot, scope, sessionId, message })
      }
    }
  }
  for (const bot of bots) search(bot, hermesConversationScope(bot), bot.activeSessionId, messages[bot.id] ?? [])
  for (const [scope, rows] of cached) {
    // Cache keys are created exclusively by hermesCacheKey from these three fields.
    const [botId, accountId, sessionId] = JSON.parse(scope) as [string, string, string]
    const bot = owners.get(botId)
    if (!bot || bot.hermesProfileMissing || bot.activeAccountId !== accountId || scope === hermesConversationScope(bot)) continue
    search(bot, scope, sessionId, rows)
  }
  const sorted = hits.sort((a, b) => b.message.createdAt - a.message.createdAt)
  return { hits: sorted.slice(0, limit), total: sorted.length }
}
