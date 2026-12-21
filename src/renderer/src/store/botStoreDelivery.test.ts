import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import type { Bot, BotAccount } from '@/types'
import { useBotStore } from './botStore'

const originalState = useBotStore.getState()

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-preview-stop',
    name: 'Hermes',
    emoji: '🤖',
    description: '',
    platformId: 'hermes',
    groupId: 'g-work',
    accountIds: ['acc-preview'],
    activeAccountId: 'acc-preview',
    memory: [],
    notes: '',
    createdAt: 0,
    unread: 0,
    hermesFace: {
      accountId: 'acc-preview',
      group: 'gw-1',
      profile: 'default',
      title: 'Hermes',
      shape: 'blob',
      color: '#22c55e',
      animated: false
    },
    ...overrides
  }
}

function makeAccount(id: string): BotAccount {
  return {
    id,
    platformId: 'hermes',
    displayName: 'Hermes',
    handle: '@default',
    status: 'online'
  }
}

describe('botStoreDelivery activeRequestFor preview session fallback', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    useBotStore.setState(originalState)
  })

  it('cancels an active generation via hermesPreview.sessionId fallback when activeSessionId is unset', async () => {
    const rpc = vi.fn(async () => ({ ok: true as const, data: { stopped: true } }))
    vi.stubGlobal('window', {
      electron: { hermes: { rpc, onEvent: () => () => {} } }
    })

    const bot = makeBot({
      activeSessionId: undefined,
      hermesSessionKey: undefined,
      hermesPreview: { sessionId: 'sess-preview-1', text: 'older', createdAt: 1 }
    })
    useBotStore.setState({
      bots: [bot],
      accounts: { 'acc-preview': makeAccount('acc-preview') },
      selectedBotId: bot.id,
      messages: { [bot.id]: [] },
      typing: { [bot.id]: true },
      stopping: {},
      chatActionErrors: {},
      forceStopOffers: {}
    })

    const activeSpy = vi.spyOn(hermesAdapter, 'activeRequestFor').mockImplementation((accountId, conversationId, sessionId) => {
      if (accountId === 'acc-preview' && conversationId === bot.id && sessionId === 'sess-preview-1') {
        return 'req-preview-1'
      }
      return undefined
    })

    const stopped = await useBotStore.getState().cancelGeneration(bot.id)
    expect(stopped).toBe(true)
    expect(activeSpy).toHaveBeenCalledWith('acc-preview', bot.id, undefined)
    expect(activeSpy).toHaveBeenCalledWith('acc-preview', bot.id, 'sess-preview-1')
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'acc-preview',
      op: 'stopRun',
      requestId: 'req-preview-1'
    }))
    expect(useBotStore.getState().chatActionErrors[bot.id]).toBeUndefined()
  })

  it('does not fall back to hermesPreview.sessionId when activeSessionId is explicitly set', async () => {
    const rpc = vi.fn(async () => ({ ok: true as const, data: { stopped: true } }))
    vi.stubGlobal('window', {
      electron: { hermes: { rpc, onEvent: () => () => {} } }
    })

    const bot = makeBot({
      activeSessionId: 'sess-current',
      hermesPreview: { sessionId: 'sess-preview-1', text: 'older', createdAt: 1 }
    })
    useBotStore.setState({
      bots: [bot],
      accounts: { 'acc-preview': makeAccount('acc-preview') },
      selectedBotId: bot.id,
      messages: { [bot.id]: [] },
      typing: { [bot.id]: true },
      stopping: {},
      chatActionErrors: {},
      forceStopOffers: {}
    })

    const activeSpy = vi.spyOn(hermesAdapter, 'activeRequestFor').mockImplementation((_accountId, _conversationId, sessionId) => {
      return sessionId === 'sess-preview-1' ? 'req-preview-1' : undefined
    })

    const stopped = await useBotStore.getState().cancelGeneration(bot.id)
    expect(stopped).toBe(false)
    expect(activeSpy).toHaveBeenCalledWith('acc-preview', bot.id, 'sess-current')
    expect(activeSpy).not.toHaveBeenCalledWith('acc-preview', bot.id, 'sess-preview-1')
  })
})
