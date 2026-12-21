import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SendReceipt } from '@adapters/types'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import type { Bot, BotAccount } from '@/types'
import { flushWorkspacePersistence, useBotStore } from './botStore'
import { invalidateHermesLogin } from './hermesLogin'
import { useHermesSessionActivity } from './hermesSessionActivity'
import { hermesModelTargetKey } from './prefsStore'
import { KEEP_COMMAND_DRAFT, parseHermesSlash, runHermesSlash } from '@/components/chat/hermesSlash'

// 侧栏、聊天顶栏、右栏管理页、输入框菜单与 /new 共享同一个创建动作。
// 连点两次时，基线会向网关发两次 createSession，只采纳后一个回执，
// 前一个空会话留在网关历史里等人清理。这里锁住「每个 Bot 同时只有一次创建」。

const bot: Bot = {
  id: 'bot',
  name: 'Test Bot',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g-work',
  accountIds: ['account-a'],
  activeAccountId: 'account-a',
  activeSessionId: 'initial',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

const account: BotAccount = {
  id: 'account-a', platformId: 'hermes', displayName: 'account-a', handle: '', status: 'online'
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

const store = useBotStore.getState

beforeEach(() => {
  store().clearHermesSessionCache()
  useHermesSessionActivity.getState().reset()
  useBotStore.setState({
    bots: [bot],
    accounts: { [account.id]: account },
    messages: {},
    replyingTo: {},
    typing: {},
    activity: {},
    chatActionErrors: {},
    hermesSessionErrors: {},
    creatingHermesSessions: {},
    hermesQueueHeld: {},
    deletedHermesSessions: new Map(),
    selectedBotId: bot.id,
    settingsOpen: false
  })
})

afterEach(() => {
  flushWorkspacePersistence()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('starting a new Hermes session', () => {
  it('creates only one gateway session when the click repeats while the first is in flight', async () => {
    const pending = deferred<{ ok: boolean; data: { id: string } }>()
    const rpc = vi.fn().mockReturnValue(pending.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const first = store().startNewHermesSession(bot.id)
    const second = store().startNewHermesSession(bot.id, '临时对话')
    pending.resolve({ ok: true, data: { id: 'created' } })

    await expect(first).resolves.toBe(true)
    await expect(second).resolves.toBe(false)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(store().bots[0]?.activeSessionId).toBe('created')
    expect(store().creatingHermesSessions[bot.id]).toBeUndefined()
  })

  it('discards a creation receipt from an earlier login', async () => {
    const pending = deferred<{ ok: boolean; data: { id: string } }>()
    const rpc = vi.fn().mockReturnValue(pending.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const creation = store().startNewHermesSession(bot.id)
    invalidateHermesLogin([account.id])
    pending.resolve({ ok: true, data: { id: 'previous-login' } })

    await expect(creation).resolves.toBe(false)
    expect(store().bots[0]?.activeSessionId).toBe('initial')
    expect(store().creatingHermesSessions[bot.id]).toBeUndefined()
  })

  it('unlocks creation after a request fails', async () => {
    const rpc = vi.fn()
      .mockRejectedValueOnce(new Error('temporary outage'))
      .mockResolvedValueOnce({ ok: true, data: { id: 'created' } })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    await expect(store().startNewHermesSession(bot.id)).resolves.toBe(false)
    await expect(store().startNewHermesSession(bot.id)).resolves.toBe(true)
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('starts another new session once the first one settled', async () => {
    const rpc = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { id: 'first' } })
      .mockResolvedValueOnce({ ok: true, data: { id: 'second' } })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    await expect(store().startNewHermesSession(bot.id)).resolves.toBe(true)
    await expect(store().startNewHermesSession(bot.id)).resolves.toBe(true)

    expect(rpc).toHaveBeenCalledTimes(2)
    expect(store().bots[0]?.activeSessionId).toBe('second')
  })
})

const dashboard: Bot = {
  ...bot,
  hermesFace: { profile: 'default', title: 'Fixture', group: 'g', shape: 'blob', color: '#4f46e5', animated: false }
}
const target = hermesModelTargetKey(account.id, dashboard.activeSessionId)
const createByCommand = (source: Bot, typing = false) =>
  runHermesSlash(parseHermesSlash('/new')!, { bot: source, typing })

describe('CREATE-1: all creation requests', () => {
  it.each(['working', 'waiting'] as const)('blocks both menu and command on a locally idle %s gateway', async turn => {
    const rpc = vi.fn().mockResolvedValue({ ok: true, data: { id: 'created' } })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({ bots: [dashboard] })
    useHermesSessionActivity.getState().observeGatewayTurn(target, turn)
    await expect(createByCommand(dashboard, true)).rejects.toThrow(/等待|处理/)
    expect(await store().startNewHermesSession(bot.id, '临时对话')).toBe(false)
    expect(rpc).not.toHaveBeenCalled()
    expect(store().bots[0]?.activeSessionId).toBe('initial')
    useHermesSessionActivity.getState().observeGatewayTurn(target, 'idle')
    await expect(createByCommand(dashboard)).resolves.toBeUndefined()
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(store().bots[0]?.activeSessionId).toBe('created')
  })

  it.each(['typing', 'sending', 'offline', 'restricted'] as const)('refuses %s before any RPC', async mode => {
    const rpc = vi.fn().mockResolvedValue({ ok: true, data: { id: 'created' } })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    if (mode === 'typing') useBotStore.setState({ typing: { [bot.id]: true } })
    if (mode === 'sending') useBotStore.setState({ messages: { [bot.id]: [{
      id: 'm', text: 'outgoing', accountId: account.id, role: 'user', botId: bot.id, createdAt: 1, delivery: 'sending'
    }] } })
    if (mode === 'offline') useBotStore.setState({ accounts: { [account.id]: { ...account, status: 'offline' } } })
    if (mode === 'restricted') useBotStore.setState({ accounts: { [account.id]: { ...account, connectionGate: 'manual' } } })
    expect(await store().startNewHermesSession(bot.id)).toBe(false)
    await expect(createByCommand(bot)).rejects.toThrow(/等待|送达|连接/)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('holds only while compression is in progress and ignores obsolete menu targets', async () => {
    const rpc = vi.fn().mockResolvedValue({ ok: true, data: { id: 'fresh' } })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({ bots: [dashboard] })
    const activity = useHermesSessionActivity.getState()
    activity.beginCompression(target)
    expect(await store().startNewHermesSession(dashboard)).toBe(false)
    await expect(createByCommand(dashboard)).rejects.toThrow(/压缩/)
    activity.finishCompression(target)
    expect(await store().startNewHermesSession({ ...dashboard, activeSessionId: 'other' })).toBe(false)
    expect(rpc).not.toHaveBeenCalled()
    expect(await store().startNewHermesSession(dashboard)).toBe(true)
    expect(rpc).toHaveBeenCalledTimes(1)
  })

  it('keeps /new on explicit failure and opens only one draft on retry', async () => {
    const rpc = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 503, message: 'temporary outage' })
      .mockResolvedValueOnce({ ok: true, data: { id: 'draft_new' } })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({ bots: [dashboard] })
    await expect(createByCommand(dashboard)).resolves.toBe(KEEP_COMMAND_DRAFT)
    expect(store().hermesSessionErrors[bot.id]).toBe('temporary outage')
    expect(store().bots[0]?.activeSessionId).toBe('initial')
    await expect(createByCommand(dashboard)).resolves.toBeUndefined()
    expect(store().hermesSessionErrors[bot.id]).toBeUndefined()
    expect(store().bots[0]?.activeSessionId).toBe('draft_new')
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('does not block a new login or release its slot when the old request settles', async () => {
    const old = deferred<unknown>()
    const fresh = deferred<unknown>()
    const rpc = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const previous = createByCommand(bot)
    invalidateHermesLogin([account.id])
    const current = store().startNewHermesSession(bot)
    expect(rpc).toHaveBeenCalledTimes(2)
    old.resolve({ ok: false, status: 503, message: 'previous login' })
    expect(await previous).toBe(KEEP_COMMAND_DRAFT)
    expect(store().hermesSessionErrors[bot.id]).toBeUndefined()
    expect(store().creatingHermesSessions[bot.id]).toBeDefined()
    expect(store().pendingSessionNavigation(bot.id)).toBe('create')
    expect(await store().startNewHermesSession(bot.id)).toBe(false)
    fresh.resolve({ ok: true, data: { id: 'new login' } })
    expect(await current).toBe(true)
    expect(store().bots[0]?.activeSessionId).toBe('new login')
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('ignores an old creation receipt across a Bot round trip', async () => {
    const pending = deferred<{ ok: boolean; data: { id: string } }>()
    const rpc = vi.fn().mockReturnValue(pending.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const first = store().startNewHermesSession(bot.id)
    useBotStore.setState({ selectedBotId: 'other' })
    useBotStore.setState({ selectedBotId: bot.id })
    pending.resolve({ ok: true, data: { id: 'late' } })
    expect(await first).toBe(false)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(store().bots[0]?.activeSessionId).toBe('initial')
    expect(store().hermesSessionErrors[bot.id]).toBeUndefined()
  })
})

describe('sending during session creation', () => {
  function pendingCreation() {
    const pending = deferred<unknown>()
    const rpc = vi.fn(({ op }: { op: string }) => op === 'createSession'
      ? pending.promise : Promise.resolve({ ok: true, data: [] }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const send = vi.spyOn(hermesAdapter, 'sendMessage').mockImplementation(async req => ({
      messageId: 'sent', sessionId: req.sessionId, acceptedAt: 1
    }))
    const creation = store().startNewHermesSession(bot.id)
    return { rpc, send, creation, resolve: pending.resolve }
  }

  it.each(['success', 'failure'] as const)('keeps sends and quotes off the old chat until %s', async outcome => {
    useBotStore.setState({ bots: [dashboard], hermesQueueHeld: { [bot.id]: true } })
    store().setReplyTarget(bot.id, { messageId: 'm1', entryId: 'm1', quote: 'Keep this quote', role: 'bot' })
    const before = store().replyingTo
    const { rpc, send, creation, resolve } = pendingCreation()
    await store().sendMessage(bot.id, 'hello')
    await store().sendMessage(bot.id, 'queued', [{ id: 'f', name: 'file', mimeType: 'text/plain', size: 1 }], true, 'queue')
    await store().sendMessage(bot.id, 'append', undefined, true, 'steer-only')
    expect(send).not.toHaveBeenCalled()
    expect(rpc.mock.calls.map(([req]) => req.op)).toEqual(['createSession'])
    expect(store().messages[bot.id] ?? []).toEqual([])
    expect(store().replyingTo).toBe(before)
    expect(store().hermesQueueHeld[bot.id]).toBe(true)
    expect(store().pendingSessionNavigation(bot.id)).toBe('create')
    resolve(outcome === 'success' ? { ok: true, data: { id: 'created' } } : { ok: false, status: 503, message: 'unavailable' })
    expect(await creation).toBe(outcome === 'success')
    expect(store().pendingSessionNavigation(bot.id)).toBeUndefined()
    await store().sendMessage(bot.id, 'after')
    expect(send.mock.calls.map(([req]) => [req.text, req.sessionId, req.replyToId])).toEqual(outcome === 'success'
      ? [['after', 'created', undefined]]
      : [['> Keep this quote\n\nafter', 'initial', 'm1']])
  })

  it('does not steer an existing queue with empty Enter while creating a session', async () => {
    useBotStore.setState({ bots: [dashboard] })
    const pending = deferred<unknown>()
    const first = deferred<SendReceipt>()
    const rpc = vi.fn(({ op }: { op: string }) => op === 'createSession'
      ? pending.promise : Promise.resolve({ ok: true }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const send = vi.spyOn(hermesAdapter, 'sendMessage').mockReturnValueOnce(first.promise)
    const original = store().sendMessage(bot.id, 'first')
    send.mock.calls[0]![0].onAccepted?.()
    const queued = store().sendMessage(bot.id, 'next', undefined, false, 'queue')
    const creating = store().startNewHermesSession(bot.id)
    store().guideQueuedMessage(bot.id)
    expect(rpc.mock.calls.map(([req]) => req.op)).toEqual(['createSession'])
    pending.resolve({ ok: false, status: 503, message: 'try later' })
    await creating
    store().guideQueuedMessage(bot.id)
    expect(rpc.mock.calls.map(([req]) => req.op)).toEqual(['createSession', 'steerMessage'])
    first.resolve({ messageId: 'done', sessionId: 'initial', acceptedAt: 1 })
    await Promise.all([original, queued])
    expect(send).toHaveBeenCalledTimes(1)
  })

  it.each(['other session', 'bot round trip', 'relogin'] as const)(
    'immediately allows sending when a pending creation loses its view through %s', async reason => {
      const sibling = { ...bot, id: 'other', activeSessionId: 'sibling' }
      useBotStore.setState({ bots: [bot, sibling] })
      const { send, creation, resolve } = pendingCreation()
      if (reason === 'other session') {
        await store().switchHermesSession(bot.id, 'B')
      } else if (reason === 'bot round trip') {
        store().selectBot(sibling.id)
        await store().sendMessage(sibling.id, 'other bot')
        expect(send.mock.calls[0]![0].sessionId).toBe('sibling')
        store().selectBot(bot.id)
      } else {
        invalidateHermesLogin([account.id])
      }
      expect(store().pendingSessionNavigation(bot.id)).toBeUndefined()
      if (reason !== 'relogin') expect(await store().startNewHermesSession(bot.id)).toBe(false)
      await store().sendMessage(bot.id, 'new selection')
      const target = reason === 'other session' ? 'B' : 'initial'
      expect(send.mock.calls.at(-1)?.[0]).toMatchObject({ text: 'new selection', sessionId: target })
      resolve({ ok: true, data: { id: 'stale' } })
      expect(await creation).toBe(false)
      expect(store().bots[0]?.activeSessionId).toBe(target)
    }
  )
})

describe('sending while returning to the main conversation', () => {
  function returning(afterDeletion = false) {
    useBotStore.setState({ bots: [dashboard] })
    const list = deferred<unknown>()
    const rpc = vi.fn(({ op }: { op: string }) => op === 'listSessions'
      ? list.promise : Promise.resolve({ ok: true, data: [] }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const send = vi.spyOn(hermesAdapter, 'sendMessage').mockImplementation(async req => ({
      messageId: 'sent', sessionId: req.sessionId, acceptedAt: 1
    }))
    const opening = afterDeletion
      ? store().finishHermesSessionDeletion(bot.id, account.id, 'initial')
      : store().openMainHermesChat(bot.id)
    return { opening, send, list, rpc }
  }

  it.each(['success', 'failure'] as const)('protects the old target until main lookup ends in %s', async outcome => {
    const { opening, send, list } = returning()
    await store().sendMessage(bot.id, 'too early')
    expect(send).not.toHaveBeenCalled()
    expect(store().pendingSessionNavigation(bot.id)).toBe('main')
    list.resolve(outcome === 'success'
      ? { ok: true, data: [{ id: 'main', title: 'Bot Chat' }] }
      : { ok: false, status: 503, message: 'unavailable' })
    await opening
    expect(store().pendingSessionNavigation(bot.id)).toBeUndefined()
    await store().sendMessage(bot.id, 'after')
    expect(send.mock.calls.map(([req]) => [req.text, req.sessionId]))
      .toEqual([['after', outcome === 'success' ? 'main' : 'initial']])
  })

  it('does not reopen the old target while typing and connection status fluctuate', async () => {
    const { opening, send, list } = returning()
    store().setTyping(bot.id, true)
    await store().sendMessage(bot.id, 'while typing')
    expect(send).not.toHaveBeenCalled()
    expect(store().pendingSessionNavigation(bot.id)).toBe('main')
    store().setTyping(bot.id, false)
    useBotStore.setState({ accounts: { [account.id]: { ...account, status: 'offline' } } })
    expect(store().pendingSessionNavigation(bot.id)).toBe('main')
    useBotStore.setState({ accounts: { [account.id]: account } })
    list.resolve({ ok: true, data: [{ id: 'main', title: 'Bot Chat' }] })
    await opening
    expect(store().bots[0]?.activeSessionId).toBe('main')
    expect(store().pendingSessionNavigation(bot.id)).toBeUndefined()
  })

  it('still checks typing at receipt time and releases the original chat when lookup is discarded', async () => {
    const { opening, list } = returning()
    store().setTyping(bot.id, true)
    list.resolve({ ok: true, data: [{ id: 'main', title: 'Bot Chat' }] })
    await opening
    expect(store().bots[0]?.activeSessionId).toBe('initial')
    expect(store().pendingSessionNavigation(bot.id)).toBeUndefined()
  })

  it('releases main lookup on login replacement even while the previous RPC is pending', async () => {
    const { opening, list, send } = returning()
    invalidateHermesLogin([account.id])
    expect(store().pendingSessionNavigation(bot.id)).toBeUndefined()
    await store().sendMessage(bot.id, 'after login')
    list.resolve({ ok: true, data: [{ id: 'late', title: 'Bot Chat' }] })
    await opening
    expect(send.mock.calls.map(([req]) => req.sessionId)).toEqual(['initial'])
    expect(store().bots[0]?.activeSessionId).toBe('initial')
  })

  it('releases the original chat immediately on switching and ignores a late main lookup', async () => {
    const { opening, send, list } = returning()
    await store().switchHermesSession(bot.id, 'B')
    expect(store().pendingSessionNavigation(bot.id)).toBeUndefined()
    await store().sendMessage(bot.id, 'on B')
    list.resolve({ ok: true, data: [{ id: 'late', title: 'Bot Chat' }] })
    await opening
    expect(send.mock.calls.map(([req]) => req.sessionId)).toEqual(['B'])
    expect(store().bots[0]?.activeSessionId).toBe('B')
  })

  it('allows sending on the newly selected main session while its history loads', async () => {
    const { opening, send, list, rpc } = returning()
    const history = deferred<unknown>()
    rpc.mockReturnValueOnce(history.promise)
    list.resolve({ ok: true, data: [{ id: 'main', title: 'Bot Chat' }] })
    await Promise.resolve()
    expect(store().bots[0]?.activeSessionId).toBe('main')
    expect(store().pendingSessionNavigation(bot.id)).toBeUndefined()
    await store().sendMessage(bot.id, 'new target')
    history.resolve({ ok: true, data: [] })
    await opening
    expect(send.mock.calls.map(([req]) => req.sessionId)).toEqual(['main'])
  })

  it('releases sending after deletion recovery falls back to creating a replacement', async () => {
    const { opening, send, list, rpc } = returning(true)
    const created = deferred<unknown>()
    rpc.mockReturnValueOnce(created.promise)
    expect(store().pendingSessionNavigation(bot.id)).toBe('main')
    await store().sendMessage(bot.id, 'during main lookup')
    list.resolve({ ok: true, data: [] })
    await vi.waitFor(() => expect(store().pendingSessionNavigation(bot.id)).toBe('create'))
    store().setTyping(bot.id, true)
    await store().sendMessage(bot.id, 'during replacement')
    expect(send).not.toHaveBeenCalled()
    store().setTyping(bot.id, false)
    created.resolve({ ok: true, data: { id: 'replacement' } })
    await opening
    expect(store().pendingSessionNavigation(bot.id)).toBeUndefined()
    await store().sendMessage(bot.id, 'after recovery')
    expect(send.mock.calls.map(([req]) => req.sessionId)).toEqual(['replacement'])
  })

  it.each(['main', 'create'] as const)('notifies subscribers on login refresh while awaiting %s', async action => {
    const pending = deferred<unknown>()
    const rpc = vi.fn().mockReturnValueOnce(pending.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({ bots: [dashboard] })
    const observed: Array<string | undefined> = []
    const unsubscribe = useBotStore.subscribe(state => observed.push(state.pendingSessionNavigation(bot.id)))
    try {
      const loading = action === 'main' ? store().openMainHermesChat(bot.id) : store().startNewHermesSession(bot.id)
      expect(observed.at(-1)).toBe(action)
      invalidateHermesLogin(['unrelated'], true)
      expect(store().pendingSessionNavigation(bot.id)).toBe(action)
      invalidateHermesLogin([account.id], true)
      expect(store().pendingSessionNavigation(bot.id)).toBeUndefined()
      expect(observed.at(-1)).toBeUndefined()
      pending.resolve({ ok: false, status: 503, message: 'stale' })
      await loading
      expect(store().bots[0]?.activeSessionId).toBe('initial')
    } finally {
      unsubscribe()
    }
  })

  it('does not release a newer navigation when the earlier main lookup ends', async () => {
    const { opening, send, list, rpc } = returning()
    const created = deferred<unknown>()
    rpc.mockReturnValueOnce(created.promise)
    const creating = store().startNewHermesSession(bot.id)
    list.resolve({ ok: true, data: [{ id: 'late', title: 'Bot Chat' }] })
    await opening
    expect(store().pendingSessionNavigation(bot.id)).toBe('create')
    await store().sendMessage(bot.id, 'early')
    expect(send).not.toHaveBeenCalled()
    created.resolve({ ok: true, data: { id: 'fresh' } })
    expect(await creating).toBe(true)
    expect(store().pendingSessionNavigation(bot.id)).toBeUndefined()
  })
})
