import type { Bot, ChatMessage } from '@/types'
import { HERMES_PARTIAL_REPLY_TEXT, PERSISTED_MESSAGES_PER_BOT } from './delivery'
import { hermesConversationScope } from './prefsStore'

export type InterruptedTurns = Record<string, ChatMessage[]>
// As for the in-memory transcript cache, never retain more than 32 inactive scopes.
// A separate text budget prevents large replies from filling the workspace by themselves.
const MAX_SCOPES = 32
const MAX_CHARS = 512 * 1024

// Only the most recent prompt may drive recovery. An older saved pair is
// useful for rendering, but must not follow a new turn or another session.
export function interruptedRequest(bot: Bot, rows: readonly ChatMessage[] | undefined) {
  const prompt = rows?.findLast(m => m.role === 'user' && !m.botAuthor && !m.hermesSteer && m.delivery !== 'queued')
  const mark = prompt?.hermesInterrupted
  if (mark && prompt.botId === bot.id && prompt.accountId === bot.activeAccountId &&
      mark.sessionId === bot.activeSessionId && prompt.delivery === 'no-reply' && prompt.error === HERMES_PARTIAL_REPLY_TEXT) {
    return mark.requestId
  }
}

export function dropInterrupted(saved: InterruptedTurns, scope: string): InterruptedTurns {
  if (!Object.hasOwn(saved, scope)) return saved
  const { [scope]: _old, ...rest } = saved
  return rest
}

/** Store only a verified prompt/reply pair. A neighbouring bubble is not proof of a turn. */
export function archiveInterrupted(saved: InterruptedTurns, bot: Bot, transcript: ChatMessage[]): InterruptedTurns {
  if (bot.platformId !== 'hermes' || !bot.activeSessionId || bot.activeSessionId.startsWith('draft_')) return saved
  const scope = hermesConversationScope(bot)
  const prior = dropInterrupted(saved, scope)
  const rows = transcript.filter(m => m.botId === bot.id && m.accountId === bot.activeAccountId)
  const byId = new Map(rows.map(m => [m.id, m]))
  for (const row of rows) {
    if (row.role === 'bot' && row.renderKey && !byId.has(row.renderKey)) byId.set(row.renderKey, row)
  }
  const kept: ChatMessage[] = []
  let chars = 0
  for (const prompt of rows.slice(-PERSISTED_MESSAGES_PER_BOT).reverse()) {
    const mark = prompt.hermesInterrupted
    if (prompt.role !== 'user' || prompt.delivery !== 'no-reply' || prompt.error !== HERMES_PARTIAL_REPLY_TEXT ||
        !mark?.requestId || mark.sessionId !== bot.activeSessionId) continue
    const reply = byId.get(mark.replyId)
    if (reply?.role !== 'bot' || !reply.text.trim()) continue
    const pair = [prompt, reply].map(({ id, renderKey, role, text, createdAt }) => ({
      id, ...(renderKey ? { renderKey } : {}), botId: bot.id, accountId: bot.activeAccountId, role, text, createdAt,
      ...(role === 'user' ? { delivery: 'no-reply' as const, error: HERMES_PARTIAL_REPLY_TEXT, hermesInterrupted: mark } : {})
    }))
    let cost = JSON.stringify(pair).length
    if (cost > MAX_CHARS) {
      for (const row of pair) if (row.text.length > 32 * 1024) {
        row.text = `[Message body omitted from local history]\n${row.text.slice(0, 32 * 1024)}`
      }
      cost = JSON.stringify(pair).length
    }
    if (cost > MAX_CHARS || chars + cost > MAX_CHARS || kept.length + 2 > PERSISTED_MESSAGES_PER_BOT) continue
    kept.unshift(...pair)
    chars += cost
  }
  if (!kept.length) return prior
  const result: InterruptedTurns = { [scope]: kept }
  let count = 1
  for (const [key, value] of Object.entries(prior)) {
    if (count === MAX_SCOPES) break
    const cost = JSON.stringify(value).length
    if (chars + cost > MAX_CHARS) continue
    result[key] = value
    count++
    chars += cost
  }
  return result
}
export function restoreInterrupted(bot: Bot, initial: ChatMessage[], saved: InterruptedTurns): ChatMessage[] {
  const archived = saved[hermesConversationScope(bot)]
  if (!archived?.length) return initial
  const result = [...initial]
  for (let i = 0; i + 1 < archived.length; i += 2) {
    const prompt = archived[i]!, reply = archived[i + 1]!
    const mark = prompt.hermesInterrupted
    if (!mark?.requestId || mark.sessionId !== bot.activeSessionId || (mark.replyId !== reply.id && mark.replyId !== reply.renderKey) ||
        prompt.botId !== bot.id || reply.botId !== bot.id || prompt.accountId !== bot.activeAccountId ||
        reply.accountId !== bot.activeAccountId || prompt.role !== 'user' || reply.role !== 'bot') continue
    const existing = result.find(m => m.id === prompt.id)
    if (existing && !existing.hermesInterrupted) continue // a newer live completion wins
    if (!existing) result.push(prompt)
    if (!result.some(m => m.id === reply.id)) result.push(reply)
  }
  return result
}
