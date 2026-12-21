import { expect, it } from 'vitest'
import { searchLoadedMessages } from './searchLoadedMessages'
import { hermesConversationScope } from '@/store/prefsStore'
import type { Bot, ChatMessage } from '@/types'

it('finds earlier chats without leaking other accounts, hidden messages or stale copies', () => {
  const bot = { id: 'b', activeAccountId: 'acc', activeSessionId: 'B' } as Bot
  const scopeA = hermesConversationScope({ ...bot, activeSessionId: 'A' })
  const scopeB = hermesConversationScope(bot)
  const row = (id: string, text: string, createdAt: number) => ({ id, text, createdAt } as ChatMessage)
  const cached = new Map([
    [scopeA, [row('shared-id', 'Needle old conversation', 5), row('hidden', 'needle hidden', 6)]],
    [scopeB, [row('shared-id', 'stale needle', 7)]],
    [hermesConversationScope({ ...bot, activeAccountId: 'other' }), [row('private', 'needle private', 8)]]
  ])
  const selected = { b: [row('shared-id', 'Needle current', 10)] }
  const { hits: results, total } = searchLoadedMessages([bot], selected, cached, { [scopeA]: ['hidden'] }, 'needle', 20)
  expect(total).toBe(2)
  expect(results.map(({ scope, sessionId, message }) => [scope, sessionId, message.text])).toEqual([
    [scopeB, 'B', 'Needle current'], [scopeA, 'A', 'Needle old conversation']
  ])
})

it('reports the full hit total when results are truncated to the limit', () => {
  const bot = { id: 'b', activeAccountId: 'acc', activeSessionId: 'B' } as Bot
  const rows = Array.from({ length: 25 }, (_, i) => ({ id: `m${i}`, text: `needle ${i}`, createdAt: i + 1 } as ChatMessage))
  const { hits, total } = searchLoadedMessages([bot], { b: rows }, new Map(), {}, 'needle', 20)
  expect(total).toBe(25)
  expect(hits).toHaveLength(20)
  expect(hits[0]!.message.createdAt).toBe(25)
  expect(hits.at(-1)!.message.createdAt).toBe(6)
})
