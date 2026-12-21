import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Composer } from '@/components/chat/Composer'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import type { Bot } from '@/types'
import { useBotStore } from './botStore'
import { useHermesSessionActivity } from './hermesSessionActivity'
import { hermesConversationScope, hermesModelTargetKey } from './prefsStore'
import { INTERRUPTED_QUEUE_TEXT } from './delivery'

// Render the real Composer against the current in-memory snapshots, without a DOM.
vi.mock('react', async importOriginal => {
  const react = await importOriginal<typeof import('react')>()
  const useSyncExternalStore: typeof react.useSyncExternalStore = (_, snapshot) => snapshot()
  return { ...react, default: { ...react, useSyncExternalStore }, useSyncExternalStore }
})
vi.mock('./botStore', async importOriginal => {
  const real = await importOriginal<typeof import('./botStore')>()
  const current = real.useBotStore.getState
  // Zustand's server hook otherwise selects its initial (empty) workspace.
  return { ...real, useBotStore: Object.assign(<T,>(select: (s: ReturnType<typeof current>) => T) => select(current()), real.useBotStore) }
})
function stopButton() {
  const html = renderToStaticMarkup(createElement(Composer, { bot, account: store().accounts[accountId],
    typing: Boolean(store().typing[id]), onSend: vi.fn(), onCancel: vi.fn(), onConnect: vi.fn() }))
  return html.match(/<button\b[^>]*aria-busy="(?:true|false)"[^>]*>/g) ?? []
}

const bot: Bot = { id: 'fixture-bot', name: 'Fixture', emoji: '', description: '', platformId: 'hermes', groupId: 'g',
  accountIds: ['fixture-account'], activeAccountId: 'fixture-account', activeSessionId: 'fixture-session',
  memory: [], notes: '', createdAt: 0, unread: 0 }
const { id, activeAccountId: accountId, activeSessionId: sessionId } = bot
const key = hermesModelTargetKey(accountId, sessionId)
const store = useBotStore.getState
const activity = useHermesSessionActivity.getState
const ok = { ok: true, data: { stopped: true } }
const refusal = { ok: false, message: '合成拒绝' }
function deferred() {
  let resolve!: (value: unknown) => void
  const promise = new Promise<unknown>(r => { resolve = r })
  return { resolve, promise }
}
function fixture() {
  const sends: ReturnType<typeof deferred>[] = [], stops: ReturnType<typeof deferred>[] = []
  const rpc = vi.fn((req: { op: string; requestId?: string }) => {
    if (req.op === 'getSessionMessages') return Promise.resolve({ ok: true, data: [] })
    if (!['sendMessage', 'stopRun', 'interruptSession'].includes(req.op)) throw new Error('Unexpected fixture op: ' + req.op)
    const d = deferred(); (req.op === 'sendMessage' ? sends : stops).push(d); return d.promise
  })
  vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => {} } } })
  const start = () => {
    const sent = hermesAdapter.sendMessage({ conversationId: id, accountId, sessionId, text: '合成消息' })
    store().setAccountStatus(accountId, 'busy')
    store().setTyping(id, true)
    return sent
  }
  const settle = async (index: number, sent: ReturnType<typeof start>) => {
    sends[index]!.resolve({ ok: true, data: { silent: true } }); await sent; store().finishReply(id)
  }
  return { start, settle, sends, stops, rpc }
}
function external() {
  useBotStore.setState({ bots: [{ ...bot, hermesFace: { profile: 'default', group: 'g', title: 'test', shape: 'round', color: 'ink', animated: true } }] })
  activity().observeGatewayTurn(key, 'working', 'fixture-observation')
}
beforeEach(() => {
  useBotStore.setState({ bots: [bot], selectedBotId: id, messages: {}, typing: {}, activity: {}, chatActionErrors: {},
    accounts: { [accountId]: { id: accountId, platformId: 'hermes', displayName: 'Fixture', handle: '', status: 'online' } } })
  useHermesSessionActivity.setState({ gatewayTurns: {}, turnCompletions: {} })
})
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

it('keeps a local turn busy until confirmation, deduplicates stops and retries a refusal against the same request', async () => {
  const f = fixture(), sent = f.start(); const requestId = f.rpc.mock.calls[0]![0].requestId
  const first = store().cancelGeneration(id), duplicate = store().cancelGeneration(id)
  expect(store().typing[id]).toBe(true)
  expect(store().accounts[accountId]?.status).toBe('busy')
  expect(store().stopping[id]).toBeTruthy()
  expect(stopButton()).toEqual([expect.stringMatching(/disabled=""[^>]*aria-label="正在等待停止确认"/)])
  expect(f.stops).toHaveLength(1)
  expect(f.rpc.mock.calls[1]?.[0]).toEqual({ op: 'stopRun', accountId, requestId })
  f.stops[0]!.resolve(refusal); await Promise.all([first, duplicate])
  expect(store().typing[id]).toBe(true); expect(store().stopping[id]).toBeUndefined()
  expect(store().chatActionErrors[id]).toBe('合成拒绝')
  expect(stopButton()).toEqual([expect.stringContaining('aria-busy="false"')]); expect(stopButton()[0]).not.toContain('disabled')
  const retry = store().cancelGeneration(id)
  expect(f.stops).toHaveLength(2); expect(store().chatActionErrors[id]).toBeUndefined()
  f.stops[1]!.resolve(ok); await retry
  expect(store().typing[id]).toBeUndefined(); expect(store().accounts[accountId]?.status).toBe('online')
  await f.settle(0, sent)
})

it.each([ok, refusal])('discards an old local receipt during a new stop in the same session: %j', async receipt => {
  const f = fixture(), original = f.start(), first = store().cancelGeneration(id)
  await f.settle(0, original)
  const next = f.start(), second = store().cancelGeneration(id), token = store().stopping[id]
  expect(f.stops).toHaveLength(2); expect(token).toBeTruthy()
  const calls = f.rpc.mock.calls.map(([req]) => req)
  expect(calls[0]?.requestId).not.toBe(calls[2]?.requestId)
  expect(calls[1]?.requestId).toBe(calls[0]?.requestId); expect(calls[3]?.requestId).toBe(calls[2]?.requestId)
  f.stops[0]!.resolve(receipt); await first
  expect(store().typing[id]).toBe(true); expect(store().stopping[id]).toBe(token); expect(store().chatActionErrors[id]).toBeUndefined()
  f.stops[1]!.resolve(ok); await second; await f.settle(1, next)
})

it('keeps an external turn on unconfirmed stop; retries once, refreshes only after a positive receipt', async () => {
  const f = fixture(); external()
  const first = store().cancelGeneration(id), duplicate = store().cancelGeneration(id)
  expect(f.stops).toHaveLength(1); expect(activity().gatewayTurns[key]).toBe('working')
  f.stops[0]!.resolve({ ok: true, data: { stopped: false } }); await Promise.all([first, duplicate])
  expect(activity().gatewayTurns[key]).toBe('working'); expect(store().chatActionErrors[id]).toMatch(/停止/)
  const retry = store().cancelGeneration(id); f.stops[1]!.resolve(ok); await retry
  expect(activity().gatewayTurns[key]).toBeUndefined(); expect(f.rpc.mock.calls.map(([req]) => req.op)).toEqual(['interruptSession', 'interruptSession', 'getSessionMessages'])
})

it.each([ok, refusal])('ignores an external stop across an observed idle → working in the same session: %j', async receipt => {
  const f = fixture(); external(); const first = store().cancelGeneration(id)
  activity().observeGatewayTurn(key, 'idle'); activity().observeGatewayTurn(key, 'working')
  f.stops[0]!.resolve(receipt); await first
  expect(activity().gatewayTurns[key]).toBe('working'); expect(store().chatActionErrors[id]).toBeUndefined(); expect(f.rpc).toHaveBeenCalledTimes(1)
})

it.each([ok, refusal])('does not refresh or report errors in the newly selected session: %j', async receipt => {
  const f = fixture(); external(); const first = store().cancelGeneration(id)
  await store().switchHermesSession(id, 'elsewhere'); const calls = f.rpc.mock.calls.length
  f.stops[0]!.resolve(receipt); await first
  expect(store().bots[0]?.activeSessionId).toBe('elsewhere'); expect(store().chatActionErrors[id]).toBeUndefined(); expect(f.rpc).toHaveBeenCalledTimes(calls)
})

it.each([ok, refusal])('does not apply an external receipt to a new local reply in the same session: %j', async receipt => {
  const f = fixture(); external(); const pending = store().cancelGeneration(id)
  const next = f.start(); f.stops[0]!.resolve(receipt); await pending
  expect(store().typing[id]).toBe(true); expect(store().chatActionErrors[id]).toBeUndefined()
  expect(f.rpc.mock.calls.map(([req]) => req.op)).toEqual(['interruptSession', 'sendMessage'])
  await f.settle(0, next)
})

it('never sends account-wide stop for an idle or unowned local turn', async () => {
  const f = fixture(); await store().cancelGeneration(id); store().setTyping(id, true); await store().cancelGeneration(id)
  expect(f.stops).toHaveLength(0); expect(store().typing[id]).toBe(true); expect(store().chatActionErrors[id]).toMatch(/停止/)
})

it('refuses to stop a legacy external turn without a target, without an IPC or a refresh', async () => {
  const f = fixture(); external(); activity().observeGatewayTurn(key, 'working')
  await store().cancelGeneration(id)
  expect(f.rpc).not.toHaveBeenCalled(); expect(activity().gatewayTurns[key]).toBe('working'); expect(store().chatActionErrors[id]).toMatch(/未发送/)
})
it('ignores a late success after a new generation is observed even with no intermediate idle', async () => {
  const f = fixture(); external(); const stop = store().cancelGeneration(id)
  expect(f.rpc.mock.calls[0]?.[0]).toMatchObject({ op: 'interruptSession', stopTarget: 'fixture-observation' })
  activity().observeGatewayTurn(key, 'working', 'next-generation')
  f.stops[0]!.resolve(ok); await stop
  expect(f.rpc).toHaveBeenCalledTimes(1); expect(activity().gatewayTurns[key]).toBe('working'); expect(store().stopping[id]).toBeUndefined()
})


function queueFixture() {
  const f = fixture()
  const first = store().sendMessage(id, 'running', undefined, false, 'queue')
  const older = store().sendMessage(id, 'older', undefined, false, 'queue')
  const file = { id: 'file', name: 'priority.txt', size: 1, mimeType: 'text/plain', dataBase64: 'YQ==' }
  const chosen = store().sendMessage(id, 'chosen', [file], false, 'queue')
  const messageId = store().messages[id]!.find(row => row.text === 'chosen')!.id
  const finish = async (index: number) => {
    await vi.waitFor(() => expect(f.sends.length).toBeGreaterThan(index))
    f.sends[index]!.resolve({ ok: true, data: { silent: true, sessionId } })
  }
  const submitted = () => f.rpc.mock.calls.map(([req]) => req as { op: string; text: string }).filter(req => req.op === 'sendMessage').map(req => req.text)
  return { ...f, first, older, chosen, messageId, finish, submitted }
}

it.each([false, true])('stops a thinking request once and sends the chosen queued attachment next (send settled before stop receipt: %s)', async early => {
  const q = queueFixture()
  expect(store().typing[id]).toBeFalsy()
  const prioritizing = store().prioritizeQueuedMessage(id, q.messageId)
  await store().prioritizeQueuedMessage(id, q.messageId)
  expect(q.stops).toHaveLength(1)
  expect(q.rpc.mock.calls[1]![0]).toEqual({ op: 'stopRun', accountId, requestId: q.rpc.mock.calls[0]![0].requestId })
  if (early) {
    await q.finish(0); await q.first
    expect(q.submitted()).toEqual(['running'])
  }
  q.stops[0]!.resolve(ok)
  await prioritizing
  if (!early) await q.finish(0)
  await q.finish(1); await q.finish(2)
  await Promise.all([q.first, q.older, q.chosen])
  expect(q.submitted()).toEqual(['running', 'chosen', 'older'])
  expect(q.rpc.mock.calls[2]![0]).toMatchObject({ text: 'chosen', attachments: [{ name: 'priority.txt', dataBase64: 'YQ==' }] })
  expect(store().messages[id]!.filter(row => row.id === q.messageId)).toHaveLength(1)
})

it('keeps FIFO and surfaces the refusal when a pinned stop is unconfirmed', async () => {
  const q = queueFixture()
  const pending = store().prioritizeQueuedMessage(id, q.messageId)
  await q.finish(0); await q.first
  expect(q.submitted()).toEqual(['running'])
  q.stops[0]!.resolve({ ok: true, data: { stopped: false } })
  await pending
  expect(store().chatActionErrors[id]).toMatch(/停止/)
  await q.finish(1); await q.finish(2); await Promise.all([q.older, q.chosen])
  expect(q.submitted()).toEqual(['running', 'older', 'chosen'])
})

it('moves only this conversation’s queue positions without stopping the active turn', async () => {
  const other = { ...bot, id: 'other-bot', activeSessionId: 'elsewhere' }
  useBotStore.setState({ bots: [bot, other] })
  const f = fixture()
  const texts = ['active', 'one', 'other', 'two', 'three']
  const pending = texts.map(text => store().sendMessage(text === 'other' || text === 'active' ? other.id : id, text, undefined, false, 'queue'))
  const selected = store().messages[id]!.find(row => row.text === 'three')!.id
  await store().prioritizeQueuedMessage(id, selected)
  expect(store().chatActionErrors[id]).toMatch(/其他会话/)
  store().moveQueuedMessageNext(id, selected)
  expect(store().chatActionErrors[id]).toBeUndefined()
  expect(store().messages[id]!.map(row => row.text)).toEqual(['three', 'one', 'two'])
  for (let i = 0; i < pending.length; i++) {
    await vi.waitFor(() => expect(f.sends.length).toBeGreaterThan(i))
    f.sends[i]!.resolve({ ok: true, data: { silent: true } })
  }
  await Promise.all(pending)
  expect(f.stops).toHaveLength(0)
  expect(f.rpc.mock.calls.map(([req]) => (req as { text?: string }).text)).toEqual(['active', 'three', 'other', 'one', 'two'])
})


it('keeps the original order after leaving and returning to the bot during a pending stop', async () => {
  const q = queueFixture()
  const stop = store().prioritizeQueuedMessage(id, q.messageId)
  useBotStore.setState({ selectedBotId: 'other' })
  useBotStore.setState({ selectedBotId: id })
  q.stops[0]!.resolve(ok)
  await stop
  await q.finish(0); await q.finish(1); await q.finish(2)
  await Promise.all([q.first, q.older, q.chosen])
  expect(q.submitted()).toEqual(['running', 'older', 'chosen'])
})

it('keeps a polling queue head from dispatching after another queued message moves ahead', async () => {
  external()
  const statuses: ReturnType<typeof deferred>[] = []
  const submitted: string[] = []
  const rpc = vi.fn(async (req: { op: string; text?: string }) => {
    if (req.op === 'sessionLiveStatus') { const reading = deferred(); statuses.push(reading); return reading.promise }
    if (req.op === 'sendMessage') { submitted.push(req.text!); return { ok: true, data: { silent: true, sessionId } } }
    throw new Error('Unexpected call: ' + req.op)
  })
  vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => {} } } })
  const original = store().sendMessage(id, 'first queued', undefined, false, 'queue')
  const chosen = store().sendMessage(id, 'new head', undefined, false, 'queue')
  const chosenId = store().messages[id]!.find(row => row.text === 'new head')!.id
  store().moveQueuedMessageNext(id, chosenId)
  await vi.waitFor(() => expect(statuses).toHaveLength(2))
  // The old head's read finishes first. Only the promoted row may use its own idle result to submit.
  statuses[0]!.resolve({ ok: true, data: 'idle' })
  await Promise.resolve()
  expect(submitted).toEqual([])
  activity().observeGatewayTurn(key, 'idle')
  statuses[1]!.resolve({ ok: true, data: 'idle' })
  await Promise.all([original, chosen])
  expect(submitted).toEqual(['new head', 'first queued'])
})


it('stops the unsent combined text before dispatch, preserving its single retryable row', async () => {
  vi.useFakeTimers()
  try {
    external()
    activity().observeGatewayTurn(key, 'idle')
    const f = fixture()
    const first = store().sendMessage(id, 'first part', undefined, true, 'queue')
    const second = store().sendMessage(id, 'second part', undefined, true, 'queue')
    const rowId = store().messages[id]![0]!.id
    expect(await store().cancelGeneration(id)).toBe(true)
    await Promise.all([first, second])
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.rpc).not.toHaveBeenCalled()
    expect(store().messages[id]).toMatchObject([{ id: rowId, text: 'first part\n\nsecond part', delivery: 'failed', error: '已在发送前停止，可重试' }])
    const next = store().sendMessage(id, 'afterwards', undefined, true, 'queue')
    await vi.advanceTimersByTimeAsync(5000)
    expect(f.sends).toHaveLength(1)
    expect(f.rpc.mock.calls[0]![0]).toMatchObject({ op: 'sendMessage', text: 'afterwards' })
    f.sends[0]!.resolve({ ok: true, data: { silent: true, sessionId } })
    await next
    const retry = store().retryMessage(id, rowId)
    expect(f.sends).toHaveLength(2)
    expect(f.rpc.mock.calls[1]![0]).toMatchObject({ op: 'sendMessage', text: 'first part\n\nsecond part' })
    f.sends[1]!.resolve({ ok: true, data: { silent: true, sessionId } })
    await retry
    expect(store().messages[id]!.filter(row => row.id === rowId)).toMatchObject([{ delivery: 'sent' }])
  } finally { vi.useRealTimers() }
})


it('cancels waiting text and attachment by ID, leaving submitted messages and survivor order intact', async () => {
  const q = queueFixture()
  const survivor = store().sendMessage(id, 'keep', undefined, false, 'queue')
  const [running, older] = store().messages[id]!
  store().cancelQueuedMessage(id, running!.id)
  store().cancelQueuedMessage(id, q.messageId)
  store().cancelQueuedMessage(id, q.messageId)
  store().cancelQueuedMessage(id, older!.id)
  await Promise.all([q.chosen, q.older])
  expect(store().messages[id]!.map(row => row.text)).toEqual(['running', 'keep'])
  await q.finish(0); await q.finish(1); await Promise.all([q.first, survivor])
  expect(q.submitted()).toEqual(['running', 'keep'])
  expect(q.stops).toHaveLength(0)
})

it('cancels a previously cached queued row without restoring it on a later session switch', async () => {
  const q = queueFixture()
  await store().switchHermesSession(id, 'temporary-session')
  store().cancelQueuedMessage(id, q.messageId)
  await store().switchHermesSession(id, sessionId!)
  expect(store().messages[id]!.find(row => row.id === q.messageId)).toBeDefined()
  store().cancelQueuedMessage(id, q.messageId)
  await q.chosen
  await store().switchHermesSession(id, 'temporary-session')
  await store().switchHermesSession(id, sessionId!)
  expect(store().messages[id]!.find(row => row.id === q.messageId)).toBeUndefined()
  await q.finish(0); await q.finish(1); await Promise.all([q.first, q.older])
  expect(q.submitted()).toEqual(['running', 'older'])
})

it('releases a cancelled queue head before its status read returns and ignores its late idle result', async () => {
  external()
  const status = deferred()
  const rpc = vi.fn(async ({ op }: { op: string }) => {
    if (op === 'sessionLiveStatus') return status.promise
    throw new Error('Unexpected call: ' + op)
  })
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  const wait = store().sendMessage(id, 'cancel the polling head', undefined, false, 'queue')
  store().cancelQueuedMessage(id, store().messages[id]![0]!.id)
  await wait
  expect(store().messages[id]).toEqual([])
  status.resolve({ ok: true, data: 'idle' })
  await Promise.resolve()
  expect(rpc.mock.calls.map(([request]) => request.op)).toEqual(['sessionLiveStatus'])
  expect(store().messages[id]).toEqual([])
})

it('wakes a cancelled queue head during the timed wait between status polls', async () => {
  vi.useFakeTimers()
  try {
    external()
    const rpc = vi.fn(async () => ({ ok: true, data: 'working' }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const wait = store().sendMessage(id, 'cancel the sleeping head', undefined, false, 'queue')
    await vi.advanceTimersByTimeAsync(0)
    store().cancelQueuedMessage(id, store().messages[id]![0]!.id)
    await wait
    await vi.advanceTimersByTimeAsync(30_000)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(store().messages[id]).toEqual([])
  } finally { vi.useRealTimers() }
})

it('discards an unsent merged burst without an RPC or a retry row', async () => {
  vi.useFakeTimers()
  try {
    external(); activity().observeGatewayTurn(key, 'idle')
    const f = fixture()
    const first = store().sendMessage(id, 'a', undefined, true)
    const second = store().sendMessage(id, 'b', undefined, true)
    store().cancelQueuedMessage(id, store().messages[id]![0]!.id)
    await Promise.all([first, second])
    await vi.advanceTimersByTimeAsync(3000)
    expect(f.rpc).not.toHaveBeenCalled()
    expect(store().messages[id]).toEqual([])
  } finally { vi.useRealTimers() }
})

it('cancels the prioritized attachment while its stop is pending without issuing any additional control', async () => {
  const q = queueFixture()
  const priority = store().prioritizeQueuedMessage(id, q.messageId)
  store().cancelQueuedMessage(id, q.messageId)
  await q.chosen
  await q.finish(0); await q.first
  expect(q.submitted()).toEqual(['running'])
  q.stops[0]!.resolve(ok)
  await priority
  await q.finish(1); await q.older
  expect(q.submitted()).toEqual(['running', 'older'])
  expect(q.stops).toHaveLength(1)
  expect(store().messages[id]!.some(row => row.id === q.messageId)).toBe(false)
})

it('forgets the rehydrated unsent copy in both active and archived storage but preserves ambiguous sends', async () => {
  const rows = ['unsent', 'possibly sent'].map((text, index) => ({ id: text, text, role: 'user' as const, botId: id,
    accountId, createdAt: index, delivery: 'failed' as const, error: index === 0 ? INTERRUPTED_QUEUE_TEXT : '送达未确认' }))
  const scope = hermesConversationScope(bot)
  const saved = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (k: string) => saved.get(k) ?? null, setItem: (k: string, v: string) => saved.set(k, v) })
  useBotStore.setState({ messages: { [id]: rows }, inactiveFailedMessages: { [scope]: rows } })
  store().cancelQueuedMessage(id, 'possibly sent')
  store().cancelQueuedMessage(id, 'unsent')
  expect(store().messages[id]!.map(row => row.text)).toEqual(['possibly sent'])
  expect(store().inactiveFailedMessages[scope]?.map(row => row.text)).toEqual(['possibly sent'])
  expect([...saved.values()].join('')).toContain('possibly sent')
  expect([...saved.values()].join('')).not.toContain('unsent')
})

it('accepts a pinned local stop receipt after the send settles if there is no successor', async () => {
  const f = fixture(), original = f.start()
  const stop = store().cancelGeneration(id)
  await f.settle(0, original)
  f.stops[0]!.resolve(ok)
  expect(await stop).toBe(true)
  expect(store().typing[id]).toBeUndefined()
  expect(f.rpc.mock.calls.map(([request]) => request.op)).toEqual(['sendMessage', 'stopRun'])
})


it('refuses a stale recovered row while a discovered session takes ownership of the transcript', async () => {
  const original = { ...bot, activeSessionId: undefined }
  const row = { id: 'old-unsent', role: 'user' as const, botId: id, accountId, text: 'old', createdAt: 1,
    delivery: 'failed' as const, error: INTERRUPTED_QUEUE_TEXT }
  useBotStore.setState({ bots: [original], messages: { [id]: [row] } })
  const read = deferred()
  const rpc = vi.fn(async ({ op }: { op: string }) => op === 'listSessions'
    ? { ok: true, data: [{ id: 'discovered', title: 'Bot Chat', archived: false }] } : read.promise)
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  let remainedVisible = false
  let attempted = false
  const unsub = useBotStore.subscribe(state => {
    if (attempted || state.bots[0]?.activeSessionId !== 'discovered' || !state.messages[id]?.includes(row)) return
    attempted = true
    state.cancelQueuedMessage(id, row.id)
    remainedVisible = store().messages[id]?.includes(row) === true
  })
  try {
    const refreshing = store().refreshHermesChat(id)
    read.resolve({ ok: true, data: [{ id: 'first', role: 'user', text: 'discovered row', createdAt: 2 }] })
    await refreshing
    expect(attempted).toBe(true)
    expect(remainedVisible).toBe(true)
    expect(store().messages[id]!.some(entry => entry.id === row.id)).toBe(false)
  } finally { unsub() }
})
