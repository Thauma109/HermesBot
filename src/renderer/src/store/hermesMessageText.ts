import type { ChatMessage } from '@/types'

type OutboundText = Pick<ChatMessage, 'text' | 'replyQuote'>

// Match Dashboard sendMessage and steerMessage, including UTF-16 length,
// whitespace and the Markdown prefix on every quoted line.
const DASHBOARD_TEXT_LIMIT = 200_000
export const DASHBOARD_TEXT_TOO_LONG = `消息正文和引用合计最多 ${DASHBOARD_TEXT_LIMIT} 个字符，请缩短后再发送`

export function messageOutboundText(message: OutboundText): string {
  return message.replyQuote
    ? `> ${message.replyQuote.replace(/\n/g, '\n> ')}\n\n${message.text}`
    : message.text
}

// Older transcript snapshots can already include the entire quote in text.
// Only reconstruct a confirmed split, even when the user typed an identical blockquote.
export function hermesReplayText(message: ChatMessage): string {
  return message.hermesQuoteSeparated ? messageOutboundText(message) : message.text
}

export function dashboardTextError(message: OutboundText): string | undefined {
  return messageOutboundText(message).length > DASHBOARD_TEXT_LIMIT ? DASHBOARD_TEXT_TOO_LONG : undefined
}
