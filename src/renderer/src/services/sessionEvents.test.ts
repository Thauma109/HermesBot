import { describe, expect, it } from 'vitest'
import type { Bot } from '@/types'
import { getEventBot, matchesEventSession } from './sessionEvents'

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-1',
    name: 'Hermes',
    emoji: '🤖',
    description: '',
    platformId: 'hermes',
    groupId: 'g-work',
    accountIds: ['acc-1'],
    activeAccountId: 'acc-1',
    memory: [],
    notes: '',
    createdAt: 0,
    unread: 0,
    ...overrides
  }
}

describe('matchesEventSession', () => {
  it('matches hermesPreview.sessionId before activeSessionId discovery when hermesSessionKey is unset', () => {
    const bot = makeBot({
      activeSessionId: undefined,
      hermesSessionKey: undefined,
      hermesPreview: { sessionId: 'sess-preview', text: 'prev', createdAt: 1 }
    })

    expect(matchesEventSession(bot, 'sess-preview')).toBe(true)
    expect(matchesEventSession(bot, 'sess-other')).toBe(false)
    expect(getEventBot([bot], 'acc-1', 'bot-1', 'sess-preview')).toBe(bot)
    expect(getEventBot([bot], 'acc-1', 'bot-1', 'sess-other')).toBeUndefined()
  })

  it('does not match hermesPreview.sessionId when activeSessionId or hermesSessionKey is already set', () => {
    const withActive = makeBot({
      activeSessionId: 'sess-active',
      hermesPreview: { sessionId: 'sess-preview', text: 'prev', createdAt: 1 }
    })
    expect(matchesEventSession(withActive, 'sess-preview')).toBe(false)
    expect(matchesEventSession(withActive, 'sess-active')).toBe(true)

    const withLocalKey = makeBot({
      activeSessionId: undefined,
      hermesSessionKey: 'local-new-session',
      hermesPreview: { sessionId: 'sess-preview', text: 'prev', createdAt: 1 }
    })
    expect(matchesEventSession(withLocalKey, 'sess-preview')).toBe(false)
    expect(matchesEventSession(withLocalKey, 'sess-preview', 'local-new-session')).toBe(true)
  })
})
