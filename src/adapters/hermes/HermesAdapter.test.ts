import { afterEach, expect, it, vi } from 'vitest'
import type { HermesMainEvent, HermesRpcRequest } from '@shared/ipc'
import { HermesAdapter } from './HermesAdapter'
import type { HermesTurnEvent } from './events'

const message = { accountId: 'fixture', conversationId: 'bot', text: 'Hello' }
afterEach(() => vi.unstubAllGlobals())

it('does not mark an IPC or gateway rejection as accepted', async () => {
  vi.stubGlobal('window', { electron: { hermes: {
    onEvent: () => () => undefined,
    rpc: async () => ({ ok: false, status: 401, message: 'Fixture credentials rejected' })
  } } })
  const accepted = vi.fn()
  await expect(new HermesAdapter().sendMessage({ ...message, onAccepted: accepted })).rejects.toMatchObject({
    code: 'not-connected'
  })
  expect(accepted).not.toHaveBeenCalled()
})

it.each([
  'model-config-rejected',
  'model-config-unconfirmed',
  'reasoning-config-rejected',
  'reasoning-config-unconfirmed'
])('preserves %s and sessionId before accepting a message', async code => {
  vi.stubGlobal('window', { electron: { hermes: {
    onEvent: () => () => undefined,
    rpc: async () => ({ ok: false, status: 409, code, message: 'Setting has not switched', sessionId: 'created-sess' })
  } } })
  const accepted = vi.fn()
  await expect(new HermesAdapter().sendMessage({ ...message, onAccepted: accepted })).rejects.toMatchObject({
    code, message: 'Setting has not switched', sessionId: 'created-sess'
  })
  expect(accepted).not.toHaveBeenCalled()
})

it('passes sessionId through on sendMessage failures only, not on non-sendMessage RPC errors', async () => {
  vi.stubGlobal('window', { electron: { hermes: {
    onEvent: () => () => undefined,
    rpc: async (req: HermesRpcRequest) => ({
      ok: false,
      status: 502,
      message: `${req.op} failed`,
      sessionId: 'sess-from-main'
    })
  } } })
  const adapter = new HermesAdapter()
  const sendErr = await adapter.sendMessage(message).catch((e: unknown) => e)
  expect(sendErr).toMatchObject({ code: 'network', message: 'sendMessage failed', sessionId: 'sess-from-main' })

  const stopErr = await adapter.disconnect(message.accountId).catch((e: unknown) => e)
  expect(stopErr).toMatchObject({ code: 'network', message: 'stopRun failed' })
  expect((stopErr as { sessionId?: string }).sessionId).toBeUndefined()
})

it('correlates gateway acceptance by request ID before a stream failure', async () => {
  let emit!: (event: HermesMainEvent) => void
  vi.stubGlobal('window', { electron: { hermes: {
    onEvent: (listener: typeof emit) => { emit = listener; return () => undefined },
    rpc: async (request: Extract<HermesRpcRequest, { op: 'sendMessage' }>) => {
      emit({ type: 'accepted', accountId: request.accountId, requestId: 'different-request' })
      expect(accepted).not.toHaveBeenCalled()
      const event = { type: 'accepted', accountId: request.accountId, requestId: request.requestId! } as const
      emit(event)
      emit(event)
      return { ok: false, status: 502, message: 'Fixture stream disconnected' }
    }
  } } })
  const accepted = vi.fn()
  await expect(new HermesAdapter().sendMessage({ ...message, onAccepted: accepted })).rejects.toThrow('Fixture stream disconnected')
  expect(accepted).toHaveBeenCalledTimes(1)
})

it.each([false, true])('delivers one final reply when the prior IPC event is present: %s', async (sendEvent) => {
  let listener: ((event: HermesTurnEvent) => void) | undefined
  const accountId = 'acct'
  const conversationId = 'bot'
  const sessionId = 'old-session'
  const messageId = 'reply'
  const text = 'Text in the old session'
  vi.stubGlobal('window', { electron: { hermes: {
    onEvent: (next: typeof listener) => { listener = next; return () => {} },
    rpc: async (req: HermesRpcRequest) => {
      if (req.op === 'sendMessage') listener?.({ type: 'accepted', accountId, sessionId, requestId: req.requestId! })
      if (sendEvent && req.op === 'sendMessage') {
        listener?.({ type: 'stream', accountId, conversationId, sessionId, messageId, text, done: true, requestId: req.requestId })
      }
      return { ok: true, data: { messageId, sessionId, text } }
    }
  } } })
  const adapter = new HermesAdapter()
  const receive = vi.fn()
  const stop = adapter.onMessage(receive)
  const events = vi.fn()
  const unsubscribe = adapter.subscribe(events)
  try {
    await adapter.sendMessage({ accountId, conversationId, sessionId: 'draft_initial', text: 'Plain message' })
    expect(receive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: messageId, sessionId, text }))
    expect(events.mock.calls.filter(([event]) => event.completedTurn)).toEqual([[
      expect.objectContaining({ type: 'typing', isTyping: false, accountId, sessionId, completedTurn: true })
    ]])
  } finally {
    unsubscribe()
    stop()
  }
})

it.each([
  [{ text: '', silent: true }, true, undefined],
  [{ text: '', queued: true }, false, true],
  [{ text: '' }, false, undefined]
])('only settles the observed gateway turn for a confirmed completion and flags queued turns for history refresh: %j', async (data, completed, expectedRefreshHistory) => {
  vi.stubGlobal('window', { electron: { hermes: {
    onEvent: () => () => undefined,
    rpc: async () => ({ ok: true, data: { ...data, sessionId: 'stored' } })
  } } })
  const adapter = new HermesAdapter()
  const listener = vi.fn()
  adapter.subscribe(listener)
  const receipt = await adapter.sendMessage(message)
  expect(listener.mock.calls.filter(([event]) => event.completedTurn)).toHaveLength(completed ? 1 : 0)
  expect(receipt.refreshHistory).toBe(expectedRefreshHistory)
})

it('keeps the active Dashboard reply when a second send arrives from another selection', async () => {
  let emit!: (event: HermesTurnEvent) => void
  let finish!: () => void
  const rpc = vi.fn((req: Extract<HermesRpcRequest, { op: 'sendMessage' }>) => new Promise(resolve => {
    finish = () => {
      emit({ type: 'stream', accountId: req.accountId, conversationId: req.botId,
        sessionId: 'old', requestId: req.requestId, text: 'original reply', done: true, messageId: 'answer' })
      resolve({ ok: true, data: { text: 'original reply', sessionId: 'old', messageId: 'answer' } })
    }
  }))
  vi.stubGlobal('window', { electron: { hermes: {
    onEvent: (listener: typeof emit) => { emit = listener; return () => undefined },
    authStatus: async () => ({ signedIn: true, authMode: 'dashboard' }),
    rpc
  } } })
  const adapter = new HermesAdapter()
  await adapter.connect(message.accountId)
  const receive = vi.fn()
  const stop = adapter.onMessage(receive)
  const first = adapter.sendMessage({ ...message, sessionId: 'old' })
  try {
    await expect(adapter.sendMessage({ ...message, sessionId: 'another' })).rejects.toThrow('仍在回复')
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(adapter.getStatus(message.accountId)).toBe('busy')
    finish()
    await first
    expect(receive).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'original reply', sessionId: 'old' }))
  } finally {
    stop()
  }
})

it('preserves AbortError semantics before acceptance and clears dashboardAccounts on disconnect or logout', async () => {
  let emit!: (event: HermesTurnEvent) => void
  let isDashboard = true
  const rpc = vi.fn(async (req: HermesRpcRequest) => {
    if (req.op === 'stopRun') return { ok: true, data: {} }
    return { ok: false, status: 0, code: 'aborted', message: 'User cancelled' }
  })
  vi.stubGlobal('window', { electron: { hermes: {
    onEvent: (listener: typeof emit) => { emit = listener; return () => undefined },
    authStatus: async () => ({ signedIn: true, authMode: isDashboard ? 'dashboard' : 'api-key' }),
    rpc
  } } })
  const adapter = new HermesAdapter()
  const err = await adapter.sendMessage({ ...message }).catch((e: unknown) => e)
  expect(err).toMatchObject({ name: 'AbortError', message: 'User cancelled' })

  await adapter.connect('dash-1')
  emit({ type: 'login', accountId: 'dash-1', signedIn: false })
  isDashboard = false
  // After signedIn: false clears dashboardAccounts, concurrent send is not blocked as a Dashboard double-send
  await adapter.connect('dash-1')
  await adapter.disconnect('dash-1')
  expect(adapter.getStatus('dash-1')).toBe('offline')
})

it('handles affectedAccountIds, wildcard logout, reason passthrough, and clears stuck activeSends on login events', async () => {
  let emit!: (event: HermesTurnEvent) => void
  let callCount = 0
  const rpc = vi.fn((_req: HermesRpcRequest) => {
    callCount++
    if (callCount === 1) return new Promise(() => {}) // never settles to simulate stuck send
    return Promise.resolve({ ok: true, data: { text: 'fresh reply', sessionId: 's2', messageId: 'm2' } })
  })
  vi.stubGlobal('window', { electron: { hermes: {
    onEvent: (listener: typeof emit) => { emit = listener; return () => undefined },
    authStatus: async () => ({ signedIn: true, authMode: 'dashboard' }),
    rpc
  } } })
  const adapter = new HermesAdapter()
  const events: Array<{ type: string; accountId?: string; signedIn?: boolean; reason?: string }> = []
  adapter.subscribe((e) => {
    if (e.type === 'login') events.push({ type: e.type, accountId: e.accountId, signedIn: e.signedIn, reason: e.reason })
  })

  await adapter.connect('dash-a')
  await adapter.connect('dash-b')
  void adapter.sendMessage({ accountId: 'dash-a', conversationId: 'bot-a', text: 'stuck' }).catch(() => undefined)
  expect(adapter.activeRequestFor('dash-a', 'bot-a')).toBeDefined()

  // Logout with affectedAccountIds & reason clears stuck send and forwards reason
  emit({ type: 'login', accountId: 'dash-a', signedIn: false, affectedAccountIds: ['dash-a', 'dash-b'], reason: 'disconnect' })
  expect(adapter.activeRequestFor('dash-a', 'bot-a')).toBeUndefined()
  expect(adapter.getStatus('dash-a')).toBe('offline')
  expect(adapter.getStatus('dash-b')).toBe('offline')
  expect(events).toEqual([
    { type: 'login', accountId: 'dash-a', signedIn: false, reason: 'disconnect' },
    { type: 'login', accountId: 'dash-b', signedIn: false, reason: 'disconnect' }
  ])

  // Relogin + wildcard clear
  emit({ type: 'login', accountId: 'dash-a', signedIn: true, authMode: 'dashboard', affectedAccountIds: ['dash-a', 'dash-b'] })
  await expect(adapter.sendMessage({ accountId: 'dash-a', conversationId: 'bot-a', text: 'after relogin' }))
    .resolves.toMatchObject({ sessionId: 's2' })

  events.length = 0
  emit({ type: 'login', accountId: '*', signedIn: false, reason: 'clear' })
  expect(adapter.getStatus('dash-a')).toBe('offline')
  expect(adapter.getStatus('dash-b')).toBe('offline')
  expect(events.map(e => [e.accountId, e.reason]).sort()).toEqual([['dash-a', 'clear'], ['dash-b', 'clear']])
})

it('does not promote offline/error accounts on approvals, attaches sessionId, clears in-flight on disconnect, preserves busy/attention on recovery login, and drops dashboardAccounts when leaving dashboard mode', async () => {
  let emit!: (event: HermesTurnEvent) => void
  const releaseSends: Array<() => void> = []
  const rpc = vi.fn((req: HermesRpcRequest) => {
    if (req.op === 'stopRun') return Promise.resolve({ ok: true, data: {} })
    return new Promise(resolve => {
      releaseSends.push(() => resolve({ ok: true, data: { text: 'done', sessionId: 's1', messageId: 'm1' } }))
    })
  })
  vi.stubGlobal('window', { electron: { hermes: {
    onEvent: (listener: typeof emit) => { emit = listener; return () => undefined },
    authStatus: async () => ({ signedIn: true, authMode: 'dashboard' }),
    rpc
  } } })

  const adapter = new HermesAdapter()
  const received: Array<Record<string, unknown>> = []
  adapter.subscribe(e => received.push(e as unknown as Record<string, unknown>))

  // Offline account must not be promoted to attention by approvals; sessionId is attached
  emit({
    type: 'approvals',
    accountId: 'acc-1',
    sessionId: 'sess-deleted',
    pending: [{ id: 'ap-1', status: 'pending', title: 'cmd' }]
  })
  expect(adapter.getStatus('acc-1')).toBe('offline')
  expect(received.find(e => e.type === 'approvals')).toMatchObject({
    type: 'approvals',
    accountId: 'acc-1',
    sessionId: 'sess-deleted'
  })

  // Connect in dashboard mode, start a send -> busy, recovery login preserves busy
  await adapter.connect('acc-1')
  const send1 = adapter.sendMessage({ accountId: 'acc-1', conversationId: 'bot-1', sessionId: 's1', text: 'hi' })
  expect(adapter.getStatus('acc-1')).toBe('busy')
  emit({ type: 'login', accountId: 'acc-1', signedIn: true, authMode: 'dashboard', recovery: true })
  expect(adapter.getStatus('acc-1')).toBe('busy')

  // Approval while online/busy promotes to attention, and recovery login preserves attention
  emit({
    type: 'approvals',
    accountId: 'acc-1',
    scope: { botId: 'bot-1', sessionId: 's1' },
    pending: [{ id: 'ap-2', status: 'pending', title: 'rm' }]
  })
  expect(adapter.getStatus('acc-1')).toBe('attention')
  emit({ type: 'login', accountId: 'acc-1', signedIn: true, authMode: 'dashboard', recovery: true })
  expect(adapter.getStatus('acc-1')).toBe('attention')

  // disconnect() calls clearInFlight (emits typing: false and clears activeRequestFor)
  received.length = 0
  await adapter.disconnect('acc-1')
  expect(adapter.activeRequestFor('acc-1', 'bot-1', 's1')).toBeUndefined()
  expect(adapter.getStatus('acc-1')).toBe('offline')
  expect(received.some(e => e.type === 'typing' && e.isTyping === false && e.accountId === 'acc-1')).toBe(true)
  while (releaseSends.length) releaseSends.shift()!()
  await send1

  // Switching away from dashboard via login event removes account from dashboardAccounts
  emit({ type: 'login', accountId: 'acc-1', signedIn: true, authMode: 'dashboard' })
  emit({ type: 'login', accountId: 'acc-1', signedIn: true, authMode: 'api-key' })
  const firstApiSend = adapter.sendMessage({ accountId: 'acc-1', conversationId: 'bot-1', sessionId: 's1', text: 'one' })
  // Not blocked as a Dashboard double-send because dashboardAccounts no longer contains acc-1
  const secondApiSend = adapter.sendMessage({ accountId: 'acc-1', conversationId: 'bot-2', sessionId: 's2', text: 'two' })
  while (releaseSends.length) releaseSends.shift()!()
  await Promise.all([firstApiSend, secondApiSend])
})
