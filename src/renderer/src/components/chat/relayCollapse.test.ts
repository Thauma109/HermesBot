import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it } from 'vitest'
import type { ChatMessage } from '@/types'
import { MessageBubble, relayPreview } from './MessageBubble'

const relayMessage: ChatMessage = {
  id: 'relay_1',
  botId: 'hermes-bot',
  accountId: 'acc-1',
  role: 'user',
  text: '先说一句给对方 bot 的客套话，这一段不该默认铺满聊天。\n第二行才是真正的正文内容。',
  createdAt: 1_700_000_000_000,
  botAuthor: { name: 'Alice', handle: 'alice', isBot: true }
}

it('folds a bot-to-bot handoff into a one-line summary that still names the sender', () => {
  const html = renderToStaticMarkup(createElement(MessageBubble, {
    message: relayMessage,
    botPlatform: 'hermes',
    hasHermesFace: true,
    botActiveSessionId: 'sess-1',
    isFirstInRun: true,
    isLastInRun: true
  }))
  expect(html).toContain('data-bot-relay-collapsed')
  expect(html).toContain('Alice')
  expect(html).toContain('展开')
  // The folded card keeps the gist but not the full handoff text.
  expect(html).toContain('先说一句给对方 bot 的客套话')
  expect(html).not.toContain('第二行才是真正的正文内容')
  expect(html).not.toContain('data-bot-relay="true"')
})

it('keeps an ordinary bot message expanded', () => {
  const html = renderToStaticMarkup(createElement(MessageBubble, {
    message: { ...relayMessage, botAuthor: undefined, text: '普通回复正文' },
    botPlatform: 'hermes',
    hasHermesFace: true,
    botActiveSessionId: 'sess-1',
    isFirstInRun: true,
    isLastInRun: true
  }))
  expect(html).not.toContain('data-bot-relay-collapsed')
  expect(html).toContain('普通回复正文')
})

it('summarises the first non-empty line and caps it at a single line', () => {
  expect(relayPreview('\n\n  第一行正文  \n第二行')).toBe('第一行正文')
  expect(relayPreview('x'.repeat(120))).toHaveLength(97)
  expect(relayPreview('x'.repeat(120)).endsWith('…')).toBe(true)
})

it('folds a cross-bot reply that arrives as an assistant row', () => {
  const html = renderToStaticMarkup(createElement(MessageBubble, {
    message: { ...relayMessage, role: 'bot', text: '助手E给出的长结论，第一行\n第二行细节' },
    botPlatform: 'hermes',
    hasHermesFace: true,
    botActiveSessionId: 'sess-1',
    isFirstInRun: true,
    isLastInRun: true
  }))
  expect(html).toContain('data-bot-relay-collapsed')
  expect(html).toContain('Alice')
  expect(html).not.toContain('第二行细节')
})

it('marks a reply that answers a relayed bot question', () => {
  const html = renderToStaticMarkup(createElement(MessageBubble, {
    message: { ...relayMessage, botAuthor: undefined, role: 'bot', text: '结论先说：最近五套 48–51%',
      botReplyTo: { name: '助手A', isBot: true } },
    botPlatform: 'hermes',
    hasHermesFace: true,
    botActiveSessionId: 'sess-1',
    isFirstInRun: true,
    isLastInRun: true
  }))
  expect(html).toContain('data-bot-reply-to')
  expect(html).toContain('助手A')
  expect(html).toContain('结论先说')
})
