import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesTurnEvent } from '@adapters/hermes/events'
import type { Bot, BotAccount } from '@/types'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import { useBotStore } from '@/store/botStore'
import { useHermesApprovalNotices } from '@/store/hermesApprovalNotices'
import { replyWatchdog } from '@/store/replyWatchdog'
import { startAdapterBridge } from './adapterBridge'

const { listeners } = vi.hoisted(() => {
  const listeners = new Set<(event: HermesTurnEvent) => void>()
  vi.stubGlobal('document', { addEventListener() {} })
  vi.stubGlobal('window', {
    addEventListener() {},
    removeEventListener() {},
    electron: {
      hermes: {
        authStatus: async () => ({ signedIn: true, authMode: 'dashboard' }),
        rpc: async () => ({ ok: true, data: {} }),
        onEvent(listener: (event: HermesTurnEvent) => void) {
          listeners.add(listener)
          return () => listeners.delete(listener)
        }
      }
    }
  })
  return { listeners }
})

const emit = (event: HermesTurnEvent) => {
  for (const listener of [...listeners]) listener(event)
}

const original = useBotStore.getState()
let stop: () => void

const makeAccount = (id: string, status: BotAccount['status'] = 'online'): BotAccount => ({
  id,
  platformId: 'hermes',
  displayName: id,
  handle: id,
  status
})

const makeBot = (id: string, accountId: string, sessionId: string): Bot => ({
  id,
  name: id,
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g',
  accountIds: [accountId],
  activeAccountId: accountId,
  activeSessionId: sessionId,
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
})

describe('adapterBridge approvals filtering and watchdog cleanup', () => {
  beforeEach(async () => {
    useHermesApprovalNotices.getState().invalidateAccounts()
    const bot = makeBot('bot-1', 'acc-1', 'sess-live')
    useBotStore.setState({
      bots: [bot],
      groups: [{ id: 'g', name: 'test' }],
      selectedBotId: bot.id,
      accounts: { 'acc-1': makeAccount('acc-1', 'online') },
      messages: { 'bot-1': [] },
      typing: {},
      deletedHermesSessions: new Map([['acc-1', new Set(['sess-deleted'])]])
    })
    await hermesAdapter.connect('acc-1')
    stop = startAdapterBridge()
  })

  afterEach(() => {
    stop()
    useHermesApprovalNotices.getState().invalidateAccounts()
    useBotStore.setState(original)
  })

  it('drops approvals for deleted sessions without promoting account status to attention', () => {
    emit({
      type: 'approvals',
      accountId: 'acc-1',
      sessionId: 'sess-deleted',
      scope: { botId: 'bot-1', sessionId: 'sess-deleted' },
      pending: [{ id: 'ap-del', status: 'pending', title: 'rm -rf' }]
    })

    expect(useBotStore.getState().accounts['acc-1']?.status).toBe('online')
    expect(useHermesApprovalNotices.getState().byAccount['acc-1']).toBeUndefined()
  })

  it('still clears attention -> online when clearing approvals arrive for a deleted session', () => {
    emit({
      type: 'approvals',
      accountId: 'acc-1',
      sessionId: 'sess-live',
      scope: { botId: 'bot-1', sessionId: 'sess-live' },
      pending: [{ id: 'ap-live', status: 'pending', title: 'confirm' }]
    })
    expect(useBotStore.getState().accounts['acc-1']?.status).toBe('attention')

    useBotStore.setState({
      deletedHermesSessions: new Map([['acc-1', new Set(['sess-live'])]])
    })

    emit({
      type: 'approvals',
      accountId: 'acc-1',
      sessionId: 'sess-live',
      scope: { botId: 'bot-1', sessionId: 'sess-live' },
      pending: []
    })

    expect(useBotStore.getState().accounts['acc-1']?.status).toBe('online')
  })

  it('drops approvals when account cannot send (offline/gated) without promoting to attention', () => {
    useBotStore.setState(s => ({
      accounts: {
        ...s.accounts,
        'acc-1': { ...s.accounts['acc-1']!, status: 'offline', connectionGate: 'manual' }
      }
    }))

    emit({
      type: 'approvals',
      accountId: 'acc-1',
      sessionId: 'sess-live',
      scope: { botId: 'bot-1', sessionId: 'sess-live' },
      pending: [{ id: 'ap-off', status: 'pending', title: 'ls' }]
    })

    expect(useBotStore.getState().accounts['acc-1']?.status).toBe('offline')
    expect(useHermesApprovalNotices.getState().byAccount['acc-1']).toBeUndefined()
  })

  it('calls replyWatchdog.forget(botId) when typing: false arrives through adapterBridge', () => {
    const forgetSpy = vi.spyOn(replyWatchdog, 'forget')
    try {
      // Trigger typing: false via adapter login clear or direct adapter event via disconnect
      useBotStore.getState().setTyping('bot-1', true)
      forgetSpy.mockClear()
      // Send a stream/typing false by disconnecting or via hermesAdapter listener
      emit({ type: 'login', accountId: 'acc-1', signedIn: false, reason: 'disconnect' })
      // Directly emit typing: false from adapter through a mock active send
      void hermesAdapter.sendMessage({ accountId: 'acc-1', conversationId: 'bot-1', sessionId: 'sess-live', text: 'hi' }).catch(() => undefined)
      forgetSpy.mockClear()
      emit({ type: 'login', accountId: 'acc-1', signedIn: false, reason: 'disconnect' })
      expect(forgetSpy).toHaveBeenCalledWith('bot-1')
    } finally {
      forgetSpy.mockRestore()
    }
  })
})
