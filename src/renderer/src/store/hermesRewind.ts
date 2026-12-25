import { parseHermesStoredRowId } from '@shared/hermesChatVisibility'
import { resolveHermesSystemNotice } from '@shared/hermesSystemNotices'
import type { ChatMessage } from '@/types'

export const REWIND_SYNC_REQUIRED = '有消息尚未同步到会话历史，请等同步完成后再试'

// An outgoing relay can accompany our answer. A response to another bot,
// including one displayed as a separate attachment bubble, is not our turn.
export function isHermesRegenerationReply(message: ChatMessage): boolean {
  return message.role === 'bot' && !resolveHermesSystemNotice(message) && !message.botAuthor && !message.botReplyTo && message.relayRound?.direction !== 'received'
}

// A delivered or possibly delivered prompt is a turn boundary even before
// hydration replaces its local ID. Never substitute an earlier stored prompt.
export function hermesRewindRow(message: ChatMessage): number | 'unsynced' | undefined {
  if (message.role !== 'user' || resolveHermesSystemNotice(message) || message.botAuthor || message.hermesSteer) return
  const rowId = parseHermesStoredRowId(message.id)
  if (rowId !== undefined) return rowId
  if (message.delivery === 'sent' || message.delivery === 'accepted' || message.delivery === 'no-reply') return 'unsynced'
}

export function findHermesRewindTurn(messages: readonly ChatMessage[], turns = 1, end = messages.length) {
  let loaded = 0
  for (let i = end - 1; i >= 0; i--) {
    const message = messages[i]!
    const rowId = hermesRewindRow(message)
    if (rowId === undefined) continue
    if (rowId === 'unsynced') return { status: 'unsynced' } as const
    if (++loaded === turns) return { status: 'ready', rowId, message } as const
  }
  return { status: 'missing', loaded } as const
}
