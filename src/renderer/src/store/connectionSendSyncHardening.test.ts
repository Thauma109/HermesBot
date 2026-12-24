import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import type { HermesMainEvent } from '@shared/ipc'
import { useBotStore } from './botStore'
import { SEND_HARD_TIMEOUT_MS } from './delivery'
import { readHermesSessionModel } from './hermesSessionModel'
import { mergeHydratedMessages } from './historyNormalizers'
import { hermesModelTargetKey, usePrefsStore } from './prefsStore'
import { isHermesAuthExpired, clearHermesAuthExpired, invalidateHermesLogin } from './hermesLogin'
import type { Bot, BotAccount, ChatMessage } from '@/types'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-bot-a',
    name: '助手A',
    emoji: '🌸',
    description: '',
    platformId: 'hermes',
    groupId: 'g1',
    accountIds: ['acc-bot-a'],
    activeAccountId: 'acc-bot-a',
    activeSessionId: 'sess-bot-a',
    memory: [],
    notes: '',
    createdAt: 1000,
    unread: 0,
    hermesFace: { profile: 'bot-a', group: 'g1' },
    ...overrides
  } as Bot
}

function makeAccount(id: string, overrides: Partial<BotAccount> = {}): BotAccount {
  return {
    id,
    platformId: 'hermes',
    displayName: id,
    handle: 'http://127.0.0.1:8642',
    status: 'online',
    unread: 0,
    ...overrides
  } as BotAccount
}

describe('Connection, Send & Sync Hardening (renderer store & adapter)', () => {
  beforeEach(() => {
    useBotStore.getState().clearHermesSessionCache()
    clearHermesAuthExpired(['*'])
    usePrefsStore.setState({
      hermesModelPickerEnabled: true,
      disabledHermesModels: {},
      pendingHermesModels: {},
      pendingHermesReasoning: {}
    })
    useBotStore.setState({
      selectedBotId: 'bot-bot-a',
      bots: [makeBot()],
      accounts: { 'acc-bot-a': makeAccount('acc-bot-a') },
      messages: { 'bot-bot-a': [] },
      typing: {},
      activity: {},
      chatActionErrors: {},
      chatActionNotices: {},
      deletedHermesSessions: new Map(),
      hermesSessionViews: {}
    })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each(['accepted', 'model-config-unconfirmed'] as const)('retires stale model reads after %s and keeps only unconfirmed presets for retry', async outcome => {
    const bot = makeBot()
    const accountId = bot.activeAccountId
    const sessionId = bot.activeSessionId!
    const key = hermesModelTargetKey(accountId, sessionId)
    const preset = { id: 'same', provider: 'new', preferenceKey: 'new/same' }
    usePrefsStore.getState().setPendingHermesModel(key, preset)
    const old = deferred<unknown>()
    const rpc = vi.fn()
      .mockImplementationOnce(() => old.promise)
      .mockResolvedValueOnce(outcome === 'accepted'
        ? { ok: true, data: { sessionId, messageId: 'ok', text: 'reply' } }
        : { ok: false, status: 409, code: outcome, message: 'model not confirmed' })
      .mockResolvedValueOnce({ ok: true, data: { id: 'same', provider: 'new' } })
      .mockResolvedValueOnce({ ok: true, data: { sessionId, messageId: 'retry', text: 'retried' } })
    vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => {} } } })
    const stale = readHermesSessionModel(accountId, sessionId)
    await Promise.resolve()
    expect(rpc).toHaveBeenCalledTimes(1)
    await useBotStore.getState().sendMessage(bot.id, 'one')
    expect(rpc).toHaveBeenCalledTimes(2)
    const fresh = readHermesSessionModel(accountId, sessionId)
    old.resolve({ ok: true, data: { id: 'same', provider: 'old' } })
    expect(await fresh).toEqual({ id: 'same', provider: 'new' })
    expect(await stale).toBeUndefined()
    if (outcome !== 'accepted') {
      expect(usePrefsStore.getState().pendingHermesModels[key]).toEqual(preset)
      const failed = useBotStore.getState().messages[bot.id]![0]!
      expect(failed.delivery).toBe('failed')
      await useBotStore.getState().retryMessage(bot.id, failed.id)
      expect(rpc).toHaveBeenNthCalledWith(4, expect.objectContaining({ op: 'sendMessage',
        dashboardModel: { id: 'same', provider: 'new' } }))
    }
    expect(usePrefsStore.getState().pendingHermesModels[key]).toBeUndefined()
  })

  it.each([
    ['draft_first', 'model-config-rejected', false, true],
    [undefined, 'reasoning-config-rejected', true, false],
    ['draft_first', 'reasoning-config-unconfirmed', true, true],
    ['draft_first', 'model-config-unconfirmed', true, true],
    ['draft_first', 'rate_limited', true, true],
    ['draft_first', 'ws-timeout', true, true]
  ] as const)('reuses a newly created session after %s fails with %s without accepting the message', async (sessionId, code, keepModel, keepEffort) => {
    const bot = makeBot({ activeSessionId: sessionId, hermesSessionKey: 'fresh' })
    useBotStore.setState({ bots: [bot] })
    const original = hermesModelTargetKey(bot.activeAccountId, sessionId)
    const saved = hermesModelTargetKey(bot.activeAccountId, 'created')
    const preset = { id: 'chosen', provider: 'custom', preferenceKey: 'custom/chosen' }
    usePrefsStore.getState().setPendingHermesModel(original, preset)
    usePrefsStore.getState().setPendingHermesReasoning(original, 'high')
    const rpc = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 409, code, sessionId: 'created', message: 'not submitted' })
      .mockResolvedValueOnce({ ok: true, data: { sessionId: 'created', messageId: 'retry', text: 'reply' } })
    vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => {} } } })
    await useBotStore.getState().sendMessage(bot.id, 'first prompt')
    expect(rpc).toHaveBeenCalledTimes(1)
    const state = useBotStore.getState()
    expect(state.bots[0]?.activeSessionId).toBe('created')
    const failed = state.messages[bot.id]![0]!
    expect(failed).toMatchObject({ delivery: 'failed', text: 'first prompt' })
    expect(failed.hermesRejectedSetting).toBe(code === 'model-config-rejected' ? 'model' :
      code === 'reasoning-config-rejected' ? 'reasoning' : undefined)
    expect(usePrefsStore.getState().pendingHermesModels).toEqual(keepModel ? { [saved]: preset } : {})
    expect(usePrefsStore.getState().pendingHermesReasoning).toEqual(keepEffort ? { [saved]: 'high' } : {})
    if (failed.hermesRejectedSetting) {
      await state.retryMessage(bot.id, failed.id)
      expect(rpc).toHaveBeenCalledTimes(1)
      expect(useBotStore.getState().messages[bot.id]![0]).toMatchObject({
        delivery: 'failed', hermesRejectedSetting: failed.hermesRejectedSetting
      })
    }
    await state.retryMessage(bot.id, failed.id, failed.hermesRejectedSetting ? 'current-settings' : undefined)
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(rpc).toHaveBeenNthCalledWith(2, expect.objectContaining({
      op: 'sendMessage', text: 'first prompt', sessionId: 'created',
      dashboardModel: keepModel ? { id: 'chosen', provider: 'custom' } : null
    }))
    expect(usePrefsStore.getState().pendingHermesModels).toEqual({})
    expect(usePrefsStore.getState().pendingHermesReasoning).toEqual({})
  })

  it('sends the next queued message to the created session even when the first prompt is refused', async () => {
    const bot = makeBot({ activeSessionId: 'draft_first', hermesSessionKey: 'fresh' })
    useBotStore.setState({ bots: [bot] })
    const first = deferred<unknown>()
    const rpc = vi.fn()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValueOnce({ ok: true, data: { sessionId: 'created', messageId: 'next', text: 'reply' } })
    vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => {} } } })
    const state = useBotStore.getState()
    const sending = state.sendMessage(bot.id, 'first')
    const queued = state.sendMessage(bot.id, 'next', undefined, false, 'queue')
    expect(rpc).toHaveBeenCalledTimes(1)
    first.resolve({ ok: false, status: 429, code: 'rate_limited', sessionId: 'created', message: 'retry later' })
    await Promise.all([sending, queued])
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(rpc).toHaveBeenNthCalledWith(2, expect.objectContaining({ op: 'sendMessage', text: 'next', sessionId: 'created' }))
    expect(useBotStore.getState().messages[bot.id]).toMatchObject([
      { text: 'first', delivery: 'failed' }, { text: 'next', delivery: 'sent' }
    ])
  })

  it.each(['change session', 'sign in again'])('isolates a late creation receipt after %s', async action => {
    const bot = makeBot({ activeSessionId: 'draft_first', hermesSessionKey: 'fresh' })
    const result = deferred<unknown>()
    const rpc = vi.fn(async (req: { op: string }) =>
      req.op === 'sendMessage' ? result.promise : { ok: true, data: [] })
    vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => {} } } })
    useBotStore.setState({ bots: [bot], inactiveFailedMessages: {} })
    const target = hermesModelTargetKey(bot.activeAccountId, bot.activeSessionId)
    const saved = hermesModelTargetKey(bot.activeAccountId, 'created')
    const preset = { id: 'chosen', provider: 'custom', preferenceKey: 'custom/chosen' }
    usePrefsStore.getState().setPendingHermesModel(target, preset)
    const sending = useBotStore.getState().sendMessage(bot.id, 'not submitted')
    const sends = () => rpc.mock.calls.filter(([req]) => req.op === 'sendMessage')
    await vi.waitFor(() => expect(sends()).toHaveLength(1))
    if (action === 'change session') {
      await useBotStore.getState().switchHermesSession(bot.id, 'B')
    } else {
      invalidateHermesLogin([bot.activeAccountId])
      usePrefsStore.getState().setPendingHermesModel(target, { ...preset, id: 'other' })
      useBotStore.setState({ bots: [{ ...bot }], messages: { [bot.id]: [] } })
    }
    result.resolve({ ok: false, status: 409, sessionId: 'created', code: 'model-config-unconfirmed', message: 'not submitted' })
    await sending
    const state = useBotStore.getState()
    expect(state.messages[bot.id]).toHaveLength(0)
    const prefs = usePrefsStore.getState()
    if (action === 'change session') {
      expect(state.bots[0]?.activeSessionId).toBe('B')
      expect(prefs.pendingHermesModels[saved]).toEqual(preset)
      await state.switchHermesSession(bot.id, 'created')
      expect(useBotStore.getState().messages[bot.id]).toMatchObject([{ text: 'not submitted', delivery: 'failed' }])
    } else {
      expect(state.bots[0]?.activeSessionId).toBe('draft_first')
      expect(prefs.pendingHermesModels[saved]).toBeUndefined()
      expect(prefs.pendingHermesModels[target]?.id).toBe('other')
    }
    expect(sends()).toHaveLength(1)
  })

  it.each(['model', 'reasoning'] as const)('keeps a late, explicit %s rejection on the failed prompt', async setting => {
    vi.useFakeTimers()
    const bot = makeBot()
    const target = hermesModelTargetKey(bot.activeAccountId, bot.activeSessionId)
    if (setting === 'model') usePrefsStore.getState().setPendingHermesModel(target, {
      id: 'chosen', provider: 'custom', preferenceKey: 'custom/chosen'
    })
    else usePrefsStore.getState().setPendingHermesReasoning(target, 'high')
    const reply = deferred<unknown>()
    const rpc = vi.fn(() => reply.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => {} } } })
    const send = useBotStore.getState().sendMessage(bot.id, 'late rejection')
    await vi.advanceTimersByTimeAsync(SEND_HARD_TIMEOUT_MS + 1)
    await send
    expect(useBotStore.getState().messages[bot.id]![0]?.delivery).toBe('no-reply')
    reply.resolve({ ok: false, status: 409, code: setting + '-config-rejected', message: 'not submitted' })
    await vi.advanceTimersByTimeAsync(1)
    expect(useBotStore.getState().messages[bot.id]![0]).toMatchObject({
      delivery: 'failed', hermesRejectedSetting: setting
    })
  })

  it('never replaces a stored conversation with a different ID from a failed configuration', async () => {
    const bot = makeBot()
    const rpc = vi.fn().mockResolvedValue({ ok: false, status: 409, code: 'model-config-rejected',
      sessionId: 'other', message: 'not submitted' })
    vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => {} } } })
    await useBotStore.getState().sendMessage(bot.id, 'first prompt')
    expect(useBotStore.getState().bots[0]?.activeSessionId).toBe(bot.activeSessionId)
    expect(useBotStore.getState().messages[bot.id]![0]?.delivery).toBe('failed')
  })

  it('clears stuck pendingHermesModels and pendingHermesReasoning when gateway rejects config.set (助手A send bug)', async () => {
    const modelTarget = hermesModelTargetKey('acc-bot-a', 'sess-bot-a')
    usePrefsStore.getState().setPendingHermesModel(modelTarget, {
      preferenceKey: 'openai/bad-model',
      id: 'bad-model',
      provider: 'openai'
    })
    usePrefsStore.getState().setPendingHermesReasoning(modelTarget, 'high')

    const rpc = vi.fn()
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        code: 'model-config-rejected',
        message: 'Hermes Dashboard 操作失败（config.set: unknown model）'
      })
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        code: 'reasoning-config-rejected',
        message: 'Hermes 未确认思考深度'
      })
      .mockResolvedValueOnce({
        ok: true,
        data: { messageId: 'hermes_200', sessionId: 'sess-bot-a', text: '收到' }
      })
    vi.stubGlobal('window', {
      electron: {
        hermes: {
          rpc,
          onEvent: () => () => {}
        }
      }
    })

    // First send fails with model-config-rejected -> pending model override must be cleared automatically
    await useBotStore.getState().sendMessage('bot-bot-a', '我还有antigravity')
    expect(usePrefsStore.getState().pendingHermesModels[modelTarget]).toBeUndefined()
    // Reasoning override remained because config.set for model failed first; second send exercises reasoning rejection
    expect(usePrefsStore.getState().pendingHermesReasoning[modelTarget]).toBe('high')

    const secondMsg = await vi.waitFor(() => {
      useBotStore.getState().sendMessage('bot-bot-a', 'second try')
      return useBotStore.getState().messages['bot-bot-a']?.at(-1)
    })
    await vi.waitFor(() => {
      const m = useBotStore.getState().messages['bot-bot-a']?.find(x => x.id === secondMsg?.id)
      expect(m?.delivery).toBe('failed')
    })
    expect(usePrefsStore.getState().pendingHermesReasoning[modelTarget]).toBeUndefined()

    // Third send proceeds cleanly without either stuck override!
    await useBotStore.getState().sendMessage('bot-bot-a', 'third try')
    await vi.waitFor(() => {
      expect(rpc).toHaveBeenCalledTimes(3)
    })
    const thirdCall = rpc.mock.calls[2]![0] as { dashboardModel?: unknown; dashboardReasoningEffort?: unknown }
    expect(thirdCall.dashboardModel ?? null).toBeNull()
    expect(thirdCall.dashboardReasoningEffort).toBeUndefined()
  })

  it.each(['auto', 'user'] as const)('ignores the adapter status of an older %s probe after login', async source => {
    const probe = deferred<{ signedIn: boolean; baseUrl: string; error: string }>()
    const authStatus = vi.fn(() => probe.promise)
    vi.stubGlobal('window', { electron: { hermes: { authStatus, onEvent: () => () => {} } } })
    const status = vi.fn()
    const stop = hermesAdapter.subscribe(event => {
      if (event.type === 'status') status(event.status)
    })
    try {
      const id = 'acc-bot-a'
      const pending = useBotStore.getState().connectAccount(id, source)
      if (source === 'user') expect(authStatus).toHaveBeenCalledWith(id, true)
      else expect(authStatus).toHaveBeenCalledWith(id)
      useBotStore.getState().completeAccountLogin(id, true)
      invalidateHermesLogin([id])
      probe.resolve({ signedIn: false, baseUrl: 'https://old.example', error: '登录已更改' })
      await pending
      expect(status).not.toHaveBeenCalled()
      expect(useBotStore.getState().accounts[id]).toMatchObject({ status: 'online', pending: false })
    } finally {
      stop()
    }
  })

  it('keeps a burst retryable without sending or restoring online status after expiry', async () => {
    vi.useFakeTimers()
    const send = vi.spyOn(hermesAdapter, 'sendMessage')
    const state = useBotStore.getState()
    const pending = state.sendMessage('bot-bot-a', 'hello', undefined, true)
    state.markAccountAuthExpired(['acc-bot-a'], '登录已过期')
    state.setAccountStatus('acc-bot-a', 'online')
    await vi.advanceTimersByTimeAsync(500)
    await pending
    expect(send).not.toHaveBeenCalled()
    expect(useBotStore.getState().messages['bot-bot-a']?.[0]).toMatchObject({
      text: 'hello', delivery: 'failed', error: expect.stringContaining('登录已过期')
    })
    expect(useBotStore.getState().accounts['acc-bot-a']?.status).toBe('error')
  })

  it.each(['working', 'settling'])('releases a %s queue on expiry even when re-login immediately follows', async mode => {
    vi.useFakeTimers()
    const { useHermesSessionActivity } = await import('./hermesSessionActivity')
    const turnKey = hermesModelTargetKey('acc-bot-a', 'sess-bot-a')
    if (mode === 'settling') useHermesSessionActivity.getState().completeGatewayTurn(turnKey)
    else useHermesSessionActivity.getState().observeGatewayTurn(turnKey, 'working', 'rt-1')
    const rpc = vi.fn(() => new Promise(() => {}))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    try {
      const state = useBotStore.getState()
      const pending = state.sendMessage('bot-bot-a', 'queued', undefined, mode !== 'settling', 'queue')
      await vi.advanceTimersByTimeAsync(500)
      expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'sessionLiveStatus' }))
      state.markAccountAuthExpired(['acc-bot-a'], '登录已过期')
      state.completeAccountLogin('acc-bot-a', true)
      invalidateHermesLogin(['acc-bot-a'])
      await pending
      expect(useBotStore.getState().messages['bot-bot-a']?.[0]).toMatchObject({
        text: 'queued', delivery: 'failed', error: expect.stringContaining('登录已过期')
      })
      expect(rpc).toHaveBeenCalledTimes(1)
    } finally {
      useHermesSessionActivity.getState().reset()
    }
  })

  it('disconnectAccount interrupts a pending connect probe and cancels authExpired on manual login', async () => {
    const connectGate = deferred<'online'>()
    vi.spyOn(hermesAdapter, 'connect').mockImplementation(() => connectGate.promise)
    vi.spyOn(hermesAdapter, 'disconnect').mockResolvedValue(undefined)
    useBotStore.setState({
      accounts: { 'acc-bot-a': makeAccount('acc-bot-a', { status: 'offline' }) }
    })

    const connecting = useBotStore.getState().connectAccount('acc-bot-a', 'user')
    await useBotStore.getState().disconnectAccount('acc-bot-a')
    connectGate.resolve('online')
    await connecting

    const accAfterDisconnect = useBotStore.getState().accounts['acc-bot-a']
    expect(accAfterDisconnect?.status).toBe('offline')
    expect(accAfterDisconnect?.connectionGate).toBe('manual')

    useBotStore.getState().markAccountAuthExpired(['acc-bot-a'], '登录已过期')
    expect(isHermesAuthExpired('acc-bot-a')).toBe(true)

    // User reconnect on an authExpired account passes forceRefresh = true through HermesAdapter
    const authStatus = vi.fn().mockResolvedValue({
      accountId: 'acc-bot-a',
      signedIn: true,
      authMode: 'dashboard',
      baseUrl: 'http://127.0.0.1:8642'
    })
    vi.stubGlobal('window', { electron: { hermes: { authStatus, onEvent: () => () => {} } } })
    vi.mocked(hermesAdapter.connect).mockRestore()
    await useBotStore.getState().connectAccount('acc-bot-a', 'user')
    expect(authStatus).toHaveBeenCalledWith('acc-bot-a', true)
    expect(isHermesAuthExpired('acc-bot-a')).toBe(false)
    expect(useBotStore.getState().accounts['acc-bot-a']?.status).toBe('online')

    useBotStore.getState().markAccountAuthExpired(['acc-bot-a'], '登录已过期')
    useBotStore.getState().completeAccountLogin('acc-bot-a', true)
    expect(isHermesAuthExpired('acc-bot-a')).toBe(false)
    expect(useBotStore.getState().accounts['acc-bot-a']?.status).toBe('online')
  })

  it('emits final streamed message BEFORE typing: false in HermesAdapter', async () => {
    let mainListener: ((event: HermesMainEvent) => void) | undefined
    vi.stubGlobal('window', {
      electron: {
        hermes: {
          onEvent: (cb: (event: HermesMainEvent) => void) => {
            mainListener = cb
            return () => {}
          },
          rpc: vi.fn(async (req: { accountId: string; requestId?: string }) => {
            mainListener?.({
              type: 'stream',
              accountId: req.accountId,
              requestId: req.requestId!,
              sessionId: 'sess-bot-a',
              messageId: 'hermes_500',
              text: '你好呀',
              done: true
            })
            return { ok: true, data: { messageId: 'hermes_500', sessionId: 'sess-bot-a', text: '你好呀' } }
          })
        }
      }
    })
    // Re-instantiate fresh HermesAdapter binding against the stubbed bridge
    const { HermesAdapter } = await import('@adapters/hermes/HermesAdapter')
    const adapter = new HermesAdapter()
    const eventOrder: string[] = []
    const unsub = adapter.subscribe((ev) => {
      if (ev.type === 'message') eventOrder.push('message')
      if (ev.type === 'typing' && !ev.isTyping) eventOrder.push('typing:false')
    })
    try {
      await adapter.sendMessage({
        accountId: 'acc-bot-a',
        conversationId: 'bot-bot-a',
        sessionId: 'sess-bot-a',
        text: 'hi'
      })
      expect(eventOrder[0]).toBe('message')
      expect(eventOrder.indexOf('typing:false')).toBeGreaterThan(0)
    } finally {
      unsub()
    }
  })

  it('reconciles Dashboard client-UUID InterruptedHermesReply + replyQuote + >2min turns cleanly without duplicates', () => {
    const promptId = 'msg_local_1'
    const partialReplyId = 'reply_local_1'
    const baseTime = 1_700_000_000_000
    const existing: ChatMessage[] = [
      {
        id: promptId,
        botId: 'bot-bot-a',
        accountId: 'acc-bot-a',
        role: 'user',
        text: '解释一下为什么报错',
        replyToId: 'hermes_10',
        replyQuote: 'some quoted text',
        createdAt: baseTime,
        delivery: 'no-reply',
        error: '流式连接中断',
        hermesInterrupted: { sessionId: 'sess-bot-a', requestId: 'req-1', replyId: partialReplyId }
      },
      {
        id: partialReplyId,
        botId: 'bot-bot-a',
        accountId: 'acc-bot-a',
        role: 'bot',
        text: '正在排查...',
        createdAt: baseTime + 500
      }
    ]

    // Server stores quoted prompt + reply 3 minutes later (180_000ms > old 120_000ms window, within 15min)
    const remote: ChatMessage[] = [
      {
        id: 'hermes_101',
        botId: 'bot-bot-a',
        accountId: 'acc-bot-a',
        role: 'user',
        text: '> some quoted text\n\n解释一下为什么报错',
        createdAt: baseTime + 180_000,
        delivery: 'sent'
      },
      {
        id: 'hermes_102',
        botId: 'bot-bot-a',
        accountId: 'acc-bot-a',
        role: 'bot',
        text: '因为模型配置被拒绝。',
        createdAt: baseTime + 185_000,
        delivery: 'sent'
      }
    ]

    const merged = mergeHydratedMessages(existing, remote, undefined, true)
    expect(merged.map(m => m.id)).toEqual(['hermes_101', 'hermes_102'])
    expect(merged[0]!.delivery).toBe('sent')
    expect(merged[1]!.text).toBe('因为模型配置被拒绝。')
  })

  it('replaces non-overlapping remote islands, skips empty intermediate pages, and preserves previewOnly text', async () => {
    const staleLocal: ChatMessage[] = [
      { id: 'hermes_1', botId: 'bot-bot-a', accountId: 'acc-bot-a', role: 'user', text: 'stale-old', createdAt: 1000, delivery: 'sent' },
      { id: 'hermes_2', botId: 'bot-bot-a', accountId: 'acc-bot-a', role: 'bot', text: 'stale-reply', createdAt: 2000, delivery: 'sent' }
    ]
    const freshRemote: ChatMessage[] = [
      { id: 'hermes_50', botId: 'bot-bot-a', accountId: 'acc-bot-a', role: 'user', text: 'fresh-q', createdAt: 50_000, delivery: 'sent' },
      { id: 'hermes_51', botId: 'bot-bot-a', accountId: 'acc-bot-a', role: 'bot', text: 'fresh-a', createdAt: 51_000, delivery: 'sent' }
    ]

    const replaced = mergeHydratedMessages(staleLocal, freshRemote, undefined, true, false, {
      replaceNonOverlappingRemote: true
    })
    expect(replaced.map(m => m.id)).toEqual(['hermes_50', 'hermes_51'])

    // previewOnly with empty response must NOT wipe an existing preview text
    useBotStore.setState({
      bots: [makeBot({ hermesPreview: { sessionId: 'sess-bot-a', text: '保留的预览', createdAt: 9000 } })]
    })
    const rpc = vi.fn().mockResolvedValueOnce({
      ok: true,
      data: { messages: [], nextOffset: null }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    await useBotStore.getState().refreshHermesChat('bot-bot-a', true)
    expect(useBotStore.getState().bots[0]?.hermesPreview?.text).toBe('保留的预览')

    // applySidebarSessionsSnapshot merges recents + messaging + cron and reports advancedBotIds
    // without overwriting an existing same-session preview with the session opener snippet
    const snapshotResult = useBotStore.getState().applySidebarSessionsSnapshot?.('acc-bot-a', {
      supported: true,
      recents: { sessions: [{ id: 'sess-other', title: 'Other', lastActive: 5000 }] },
      messaging: { sessions: [] },
      cron: { sessions: [{ id: 'sess-bot-a', title: 'Bot Chat', lastActive: 15_000, preview: '定时任务完成', profile: 'bot-a' }] }
    } as never)
    expect(snapshotResult?.advancedBotIds).toContain('bot-bot-a')
    expect(useBotStore.getState().bots[0]?.hermesPreview?.text).toBe('保留的预览')

    // Offline/manual account skips refreshHermesChat without hitting RPC
    useBotStore.setState({
      accounts: { 'acc-bot-a': makeAccount('acc-bot-a', { status: 'offline', connectionGate: 'manual' }) }
    })
    const offlineRpc = vi.fn()
    vi.stubGlobal('window', { electron: { hermes: { rpc: offlineRpc } } })
    await useBotStore.getState().refreshHermesChat('bot-bot-a', false)
    expect(offlineRpc).not.toHaveBeenCalled()
    useBotStore.setState({
      accounts: { 'acc-bot-a': makeAccount('acc-bot-a', { status: 'online' }) }
    })

    // Tool-only empty delta preserves no-reply status until visible text/media arrives
    useBotStore.setState({
      messages: {
        'bot-bot-a': [
          { id: 'u-1', botId: 'bot-bot-a', accountId: 'acc-bot-a', role: 'user', text: 'q', createdAt: 1000, delivery: 'no-reply', error: 'err' }
        ]
      }
    })
    useBotStore.getState().applyMessageDelta(
      'b-1',
      'bot-bot-a',
      'acc-bot-a',
      '',
      [{ id: 't-1', name: 'bash', status: 'running' }]
    )
    expect(useBotStore.getState().messages['bot-bot-a']?.[0]?.delivery).toBe('no-reply')

    // loadEarlierHermesChat skips an empty page and loads the next non-empty page
    useBotStore.setState({ messages: { 'bot-bot-a': [] } })
    const rpcPaging = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        data: { messages: [{ id: 'hermes_30', role: 'bot', text: 'page-0', createdAt: 30_000 }], nextOffset: 10 }
      })
      .mockResolvedValueOnce({ ok: true, data: { messages: [], nextOffset: 20 } })
      .mockResolvedValueOnce({
        ok: true,
        data: { messages: [{ id: 'hermes_10', role: 'bot', text: 'older-row', createdAt: 10_000 }], nextOffset: null }
      })
    vi.stubGlobal('window', { electron: { hermes: { rpc: rpcPaging } } })
    await useBotStore.getState().refreshHermesChat('bot-bot-a', false)
    await useBotStore.getState().loadEarlierHermesChat('bot-bot-a')
    expect(rpcPaging).toHaveBeenCalledTimes(3)
    expect(useBotStore.getState().messages['bot-bot-a']?.map(m => m.id)).toEqual(['hermes_10', 'hermes_30'])
  })

  it('handles steer-starting-wait cleanly without stranding messages in queued', async () => {
    vi.useFakeTimers()
    const { useHermesSessionActivity } = await import('./hermesSessionActivity')
    const turnKey = hermesModelTargetKey('acc-bot-a', 'sess-bot-a')
    useHermesSessionActivity.getState().observeGatewayTurn(turnKey, 'working', 'rt-1')
    useBotStore.setState({ typing: { 'bot-bot-a': true } })

    const sendSpy = vi.spyOn(hermesAdapter, 'sendMessage')
      .mockResolvedValueOnce({ messageId: 'hermes_901', acceptedAt: Date.now() })

    let statusChecks = 0
    const rpc = vi.fn(async (req: { op: string }) => {
      if (req.op === 'steerMessage') {
        return { ok: false, status: 409, code: 'steer-starting-wait', message: '上一轮暂时无法接收此操作' }
      }
      if (req.op === 'sessionLiveStatus') {
        statusChecks += 1
        useHermesSessionActivity.getState().observeGatewayTurn(turnKey, 'idle')
        useBotStore.setState({ typing: {} })
        return { ok: true, data: 'idle' }
      }
      return { ok: true, data: {} }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => {} } } })

    // 1. steer-only hitting steer-starting-wait must fail loudly instead of stranding in queued
    const steerOnlyPromise = useBotStore.getState().sendMessage('bot-bot-a', 'steer only test', undefined, true, 'steer-only')
    await vi.advanceTimersByTimeAsync(200)
    await steerOnlyPromise
    expect(useBotStore.getState().messages['bot-bot-a']?.find(row => row.text === 'steer only test')?.delivery).toBe('failed')

    // 2. Normal combined steer hitting steer-starting-wait must queue & wait for gateway idle, then send
    const queuedPromise = useBotStore.getState().sendMessage('bot-bot-a', 'queued after starting', undefined, true, 'steer')
    await vi.advanceTimersByTimeAsync(10_000)
    await queuedPromise
    expect(useBotStore.getState().messages['bot-bot-a']?.find(row => row.text === 'queued after starting')?.delivery).toBe('sent')
    expect(statusChecks).toBeGreaterThanOrEqual(1)
    expect(sendSpy).toHaveBeenCalledTimes(1)
    useHermesSessionActivity.getState().observeGatewayTurn(turnKey, 'idle')
  })
})
