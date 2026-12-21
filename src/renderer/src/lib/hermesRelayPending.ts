import type { ChatMessage } from '@/types'

/** How long an unanswered bot-to-bot round still counts as "waiting on the other bot". */
export const RELAY_WAIT_TTL_MS = 10 * 60_000

/** True when a sent relay round is still expecting a reply (not notify-only, answered, or settled). */
export function isRelayRoundAwaitingReply(
  round: ChatMessage['relayRound'] | undefined
): round is NonNullable<ChatMessage['relayRound']> {
  return Boolean(
    round &&
    round.direction === 'sent' &&
    !round.answer &&
    round.expectsReply !== false &&
    !round.settled
  )
}

/** The bot-to-bot round this session is still waiting on, if any. */
export function pendingRelayRound(messages: readonly ChatMessage[] | undefined, now = Date.now()) {
  const list = messages ?? []
  const index = list.findLastIndex(message => message.relayRound)
  const round = index < 0 ? undefined : list[index]!.relayRound
  if (!isRelayRoundAwaitingReply(round)) return undefined
  // Anything said after the round card means the bot moved on, even if the gateway never answered.
  if (list.slice(index + 1).some(message =>
    message.text.trim() || message.media?.length || message.attachments?.length
  )) return undefined
  return now - round.at <= RELAY_WAIT_TTL_MS ? round : undefined
}
