import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import type { AdapterEvent } from '@adapters/types'
import { startAdapterBridge } from '@/services/adapterBridge'
import { flushWorkspacePersistence, useBotStore } from '@/store/botStore'
import { REPLY_BUSY_LIMIT_MS } from '@/store/replyWatchdog'
import type { Bot } from '@/types'

describe('Hermes account status sync, watchdog & workspace persistence', () => {
  beforeEach(() => {
    useBotStore.setState({
      bots: [
        {
          id: 'bot_hermes_1',
          name: 'Hermes 1',
          emoji: '🤖',
          description: '',
          platformId: 'hermes',
          groupId: 'g1',
          accountIds: ['acc_hermes_1'],
          activeAccountId: 'acc_hermes_1',
          activeSessionId: 'sess_1',
          memory: [],
          notes: '',
          createdAt: 1,
          unread: 0
        } as Bot,
        {
          id: 'bot_hermes_2',
          name: 'Hermes 2',
          emoji: '🔬',
          description: '',
          platformId: 'hermes',
          groupId: 'g1',
          accountIds: ['acc_hermes_2'],
          activeAccountId: 'acc_hermes_2',
          activeSessionId: 'sess_2',
          memory: [],
          notes: '',
          createdAt: 2,
          unread: 0
        } as Bot
      ],
      accounts: {
        acc_hermes_1: {
          id: 'acc_hermes_1',
          platformId: 'hermes',
          displayName: 'Hermes 1',
          handle: 'http://127.0.0.1:8642',
          status: 'offline',
          statusDetail: '未连接'
        },
        acc_hermes_2: {
          id: 'acc_hermes_2',
          platformId: 'hermes',
          displayName: 'Hermes 2',
          handle: 'http://127.0.0.1:8643',
          status: 'offline'
        }
      },
      messages: {},
      typing: {},
      activity: {},
      selectedBotId: 'bot_hermes_1'
    })
  })

  afterEach(() => {
    flushWorkspacePersistence()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('promotes stale offline Hermes accounts to online on receiveMessage', () => {
    const store = useBotStore.getState()

    store.receiveMessage({
      id: 'm_hermes_1',
      conversationId: 'bot_hermes_1',
      accountId: 'acc_hermes_1',
      text: '已恢复连接并处理完毕。',
      createdAt: Date.now()
    })
    expect(useBotStore.getState().accounts.acc_hermes_1?.status).toBe('online')
    expect(useBotStore.getState().accounts.acc_hermes_1?.statusDetail).toBeUndefined()
  })

  it('ignores sessionless messages and typing for a bot whose active account changed', () => {
    let listener: ((event: AdapterEvent) => void) | undefined
    vi.spyOn(hermesAdapter, 'subscribe').mockImplementation((cb) => {
      listener = cb
      return () => {}
    })
    const [target, other] = useBotStore.getState().bots as [Bot, Bot]
    useBotStore.setState({ bots: [{ ...target, accountIds: [target.activeAccountId, other.activeAccountId] }, other] })
    const stop = startAdapterBridge()
    try {
      listener?.({ type: 'typing', conversationId: target.id, accountId: other.activeAccountId, isTyping: true })
      listener?.({
        type: 'message',
        message: {
          id: 'stale',
          conversationId: target.id,
          accountId: other.activeAccountId,
          text: 'Wrong account',
          createdAt: 1
        }
      })
      expect(useBotStore.getState().typing[target.id]).toBeUndefined()
      expect(useBotStore.getState().messages).toEqual({})
    } finally {
      stop()
    }
  })

  it('clears stale typing and busy status when the watchdog expires', async () => {
    vi.useFakeTimers()
    let listener: ((event: AdapterEvent) => void) | undefined
    vi.spyOn(hermesAdapter, 'subscribe').mockImplementation((cb) => {
      listener = cb
      return () => {}
    })
    const bot = useBotStore.getState().bots[0]!
    const accountId = bot.activeAccountId
    useBotStore.setState({
      messages: {
        [bot.id]: [
          { id: 'accepted', botId: bot.id, accountId, role: 'user', text: 'request', createdAt: 1, delivery: 'accepted' }
        ]
      }
    })
    const stop = startAdapterBridge()
    try {
      listener?.({ type: 'typing', conversationId: bot.id, accountId, isTyping: true })
      listener?.({
        type: 'activity',
        accountId,
        activity: {
          code: 'busy',
          text: 'Running',
          busy: true,
          emoji: null,
          agentId: null,
          subagents: 0
        }
      })
      await vi.advanceTimersByTimeAsync(REPLY_BUSY_LIMIT_MS)
      const state = useBotStore.getState()
      expect(state.typing[bot.id]).toBeUndefined()
      expect(state.activity[accountId]).toBeUndefined()
      expect(state.accounts[accountId]?.status).toBe('online')
      expect(state.messages[bot.id]?.[0]?.delivery).toBe('no-reply')
    } finally {
      stop()
    }
  })

  it('skips transient writes and coalesces message deltas before serializing the workspace', () => {
    vi.useFakeTimers()
    const saved = vi.fn()
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: saved, removeItem: () => {} })
    const bot = useBotStore.getState().bots[0]!
    const accountId = bot.activeAccountId
    useBotStore.getState().setAccountStatus(accountId, 'online')
    flushWorkspacePersistence()
    saved.mockClear()

    const markup = { toJSON: vi.fn(() => 'fixture') }
    useBotStore.getState().setTyping(bot.id, true)
    useBotStore.getState().setActivity(accountId, { busy: true, text: 'Transient', code: 'working', emoji: null })
    useBotStore.setState((s) => ({ accounts: { ...s.accounts, [accountId]: { ...s.accounts[accountId]!, pending: true } } }))
    vi.advanceTimersByTime(500)
    expect(saved).not.toHaveBeenCalled()

    const media = [{ kind: 'file' as const, path: 'report.txt', name: markup as unknown as string }]
    useBotStore.getState().applyMessageDelta('streamed', bot.id, accountId, 'Draft', undefined, media)
    vi.advanceTimersByTime(500)
    useBotStore.getState().applyMessageDelta('streamed', bot.id, accountId, 'Final text')
    vi.advanceTimersByTime(500)
    expect(saved).not.toHaveBeenCalled()
    expect(markup.toJSON).not.toHaveBeenCalled()

    useBotStore.getState().finishReply(bot.id)
    vi.advanceTimersByTime(349)
    expect(saved).not.toHaveBeenCalled()
    expect(markup.toJSON).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)

    expect(saved).toHaveBeenCalledTimes(2)
    expect(markup.toJSON).toHaveBeenCalledOnce()
    const [[historyKey, history], [, manifest]] = saved.mock.calls
    const snapshot = JSON.parse(manifest!)
    expect(snapshot.history[bot.id]).toBe(historyKey)
    expect(JSON.parse(history!)[0].text).toBe('Final text')
    expect(snapshot.state.accounts[accountId].pending).toBeUndefined()
  })

  it('auto-connects offline accounts when switching between bots', async () => {
    const connectSpy = vi.spyOn(hermesAdapter, 'connect').mockResolvedValue('online')
    const store = useBotStore.getState()

    store.selectBot('bot_hermes_2')
    expect(useBotStore.getState().selectedBotId).toBe('bot_hermes_2')
    expect(connectSpy).toHaveBeenCalledWith('acc_hermes_2', expect.any(Function), undefined)
  })
})
