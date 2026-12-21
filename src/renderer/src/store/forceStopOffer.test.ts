import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import type { Bot } from '@/types'
import { useBotStore } from './botStore'
import { useHermesSessionActivity } from './hermesSessionActivity'
import { hermesModelTargetKey } from './prefsStore'

const bot: Bot = {
  id: 'force-bot',
  name: 'Force Bot',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g',
  accountIds: ['acc-1'],
  activeAccountId: 'acc-1',
  activeSessionId: 'sess-1',
  hermesFace: {
    profile: 'default',
    group: 'g',
    title: 'Force Bot',
    shape: 'round',
    color: 'ink',
    animated: true
  },
  memory: [],
  notes: '',
  createdAt: 0,
  unread: 0
}

const otherBot: Bot = {
  ...bot,
  id: 'other-bot',
  name: 'Other Bot',
  activeSessionId: 'sess-other'
}

const key = hermesModelTargetKey('acc-1', 'sess-1')
const store = useBotStore.getState
const activity = useHermesSessionActivity.getState

describe('forceStopOffer & forceInterruptGeneration', () => {
  beforeEach(() => {
    useBotStore.setState({
      bots: [bot, otherBot],
      selectedBotId: bot.id,
      messages: {},
      typing: {},
      stopping: {},
      activity: {},
      chatActionErrors: {},
      chatActionNotices: {},
      forceStopOffers: {},
      forceStopPending: {},
      accounts: {
        'acc-1': { id: 'acc-1', platformId: 'hermes', displayName: 'Acc', handle: '', status: 'online' }
      }
    })
    useHermesSessionActivity.setState({ gatewayTurns: {}, gatewayStopTargets: {}, turnCompletions: {} })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('writes forceStopOffer on unpinned external turn stop refusal and clears on stopped: true', async () => {
    const rpc = vi.fn(async (req: { op: string }) => {
      if (req.op === 'forceInterruptSession') return { ok: true, data: { stopped: true } }
      if (req.op === 'getSessionMessages') return { ok: true, data: [] }
      return { ok: true, data: {} }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => {} } } })

    activity().observeGatewayTurn(key, 'working')
    expect(await store().cancelGeneration(bot.id)).toBe(false)
    expect(store().chatActionErrors[bot.id]).toContain('未发送停止请求')
    expect(store().forceStopOffers[bot.id]).toMatchObject({
      accountId: 'acc-1',
      botId: bot.id,
      sessionId: 'sess-1'
    })

    const stopped = await store().forceInterruptGeneration(bot.id)
    expect(stopped).toBe(true)
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'acc-1',
      op: 'forceInterruptSession',
      botId: bot.id,
      sessionId: 'sess-1',
      confirmed: true
    }))
    expect(store().forceStopOffers[bot.id]).toBeUndefined()
    expect(store().forceStopPending[bot.id]).toBeUndefined()
    expect(store().chatActionErrors[bot.id]).toBeUndefined()
    expect(store().typing[bot.id]).toBeUndefined()
    expect(activity().gatewayTurns[key]).toBeUndefined()
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'getSessionMessages', sessionId: 'sess-1' }))
  })

  it('handles alreadyIdle: true with gentle notice and clears forceStopOffer', async () => {
    const rpc = vi.fn(async (req: { op: string }) => {
      if (req.op === 'forceInterruptSession') return { ok: true, data: { stopped: false, alreadyIdle: true } }
      if (req.op === 'getSessionMessages') return { ok: true, data: [] }
      return { ok: true, data: {} }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => {} } } })

    store().setTyping(bot.id, true)
    expect(await store().cancelGeneration(bot.id)).toBe(false)
    expect(store().forceStopOffers[bot.id]).toBeDefined()

    expect(await store().forceInterruptGeneration(bot.id)).toBe(true)
    expect(store().forceStopOffers[bot.id]).toBeUndefined()
    expect(store().chatActionErrors[bot.id]).toBeUndefined()
    expect(store().chatActionNotices[bot.id]).toBe('当前回合已结束')
    expect(store().typing[bot.id]).toBeUndefined()
  })

  it('keeps forceStopOffer for retry when forceInterruptSession RPC fails', async () => {
    const rpc = vi.fn(async (req: { op: string }) => {
      if (req.op === 'forceInterruptSession') return { ok: false, status: 502, message: '网关超时，请重试' }
      return { ok: true, data: {} }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => {} } } })

    activity().observeGatewayTurn(key, 'waiting')
    expect(await store().cancelGeneration(bot.id)).toBe(false)
    expect(store().forceStopOffers[bot.id]).toBeDefined()

    expect(await store().forceInterruptGeneration(bot.id)).toBe(false)
    expect(store().forceStopOffers[bot.id]).toBeDefined()
    expect(store().forceStopPending[bot.id]).toBeUndefined()
    expect(store().chatActionErrors[bot.id]).toBe('网关超时，请重试')
  })

  it('escalates an unpinned stop to a force interrupt when the queued message jumps ahead', async () => {
    const sends: Array<(v: unknown) => void> = []
    const rpc = vi.fn((req: { op: string }) => {
      if (req.op === 'sendMessage') return new Promise(resolve => { sends.push(resolve) })
      if (req.op === 'stopRun') return Promise.resolve({ ok: false, status: 409, code: 'turn-stop-unpinned', message: '无法确认能只停止本轮，未发送停止请求' })
      if (req.op === 'forceInterruptSession') return Promise.resolve({ ok: true, data: { stopped: true } })
      return Promise.resolve({ ok: true, data: [] })
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => {} } } })

    const first = store().sendMessage(bot.id, 'running', undefined, false, 'queue')
    const second = store().sendMessage(bot.id, 'queued', undefined, false, 'queue')
    const queuedId = store().messages[bot.id]!.find(m => m.text === 'queued')!.id
    store().setTyping(bot.id, true)

    await store().prioritizeQueuedMessage(bot.id, queuedId)
    // Choosing 「停止当前回复并优先发送」 already confirmed the stop: the app must not strand the
    // user on 未发送停止请求 with the message still queued.
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({
      op: 'forceInterruptSession', botId: bot.id, confirmed: true
    }))
    expect(store().chatActionErrors[bot.id]).toBeUndefined()

    await vi.waitFor(() => expect(sends.length).toBeGreaterThanOrEqual(1))
    sends[0]!({ ok: true, data: { silent: true, sessionId: 'sess-1' } })
    await vi.waitFor(() => expect(sends.length).toBeGreaterThanOrEqual(2))
    sends[1]!({ ok: true, data: { silent: true, sessionId: 'sess-1' } })
    await Promise.all([first, second])
  })

  it('writes forceStopOffer on local stopRun unpinned 409 when normal stop is clicked', async () => {
    let resolveSend!: (v: unknown) => void
    const rpc = vi.fn((req: { op: string }) => {
      if (req.op === 'sendMessage') return new Promise(resolve => { resolveSend = resolve })
      if (req.op === 'stopRun') return Promise.resolve({ ok: false, status: 409, message: '无法确认能只停止本轮，未发送停止请求' })
      return Promise.resolve({ ok: true, data: [] })
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => {} } } })

    const sent = hermesAdapter.sendMessage({ conversationId: bot.id, accountId: 'acc-1', sessionId: 'sess-1', text: 'hi' })
    store().setTyping(bot.id, true)
    expect(await store().cancelGeneration(bot.id)).toBe(false)
    expect(store().forceStopOffers[bot.id]).toBeDefined()

    resolveSend({ ok: true, data: { silent: true, sessionId: 'sess-1' } })
    await sent
  })

  it('auto-clears forceStopOffer on bot switch, session switch, finishReply, connection change, and gateway idle', async () => {
    vi.stubGlobal('window', { electron: { hermes: { rpc: vi.fn(async () => ({ ok: true, data: [] })), onEvent: () => () => {} } } })

    // 1. Bot switch
    activity().observeGatewayTurn(key, 'working')
    await store().cancelGeneration(bot.id)
    expect(store().forceStopOffers[bot.id]).toBeDefined()
    store().selectBot(otherBot.id)
    expect(store().forceStopOffers[bot.id]).toBeUndefined()
    store().selectBot(bot.id)

    // 2. Session switch
    await store().cancelGeneration(bot.id)
    expect(store().forceStopOffers[bot.id]).toBeDefined()
    await store().switchHermesSession(bot.id, 'sess-2')
    expect(store().forceStopOffers[bot.id]).toBeUndefined()

    // Restore sess-1 for remaining checks
    useBotStore.setState({ bots: [bot, otherBot] })

    // 3. finishReply
    store().setTyping(bot.id, true)
    await store().cancelGeneration(bot.id)
    expect(store().forceStopOffers[bot.id]).toBeDefined()
    store().finishReply(bot.id)
    expect(store().forceStopOffers[bot.id]).toBeUndefined()

    // 4. Connection change (offline)
    activity().observeGatewayTurn(key, 'working')
    await store().cancelGeneration(bot.id)
    expect(store().forceStopOffers[bot.id]).toBeDefined()
    store().setAccountStatus('acc-1', 'offline')
    expect(store().forceStopOffers[bot.id]).toBeUndefined()

    // Restore online
    store().setAccountStatus('acc-1', 'online')

    // 5. observeGatewayTurn('idle')
    activity().observeGatewayTurn(key, 'working')
    await store().cancelGeneration(bot.id)
    expect(store().forceStopOffers[bot.id]).toBeDefined()
    activity().observeGatewayTurn(key, 'idle')
    expect(store().forceStopOffers[bot.id]).toBeUndefined()
  })
})
