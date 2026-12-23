import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import type { HermesClarifyView, HermesMainEvent } from '@shared/ipc'
import { startAdapterBridge } from '@/services/adapterBridge'
import type { Bot, BotAccount } from '@/types'
import { flushWorkspacePersistence, useBotStore } from './botStore'
import { useHermesApprovalNotices } from './hermesApprovalNotices'
import { hermesLoginVersion, invalidateHermesLogin } from './hermesLogin'
import { useHermesSessionActivity } from './hermesSessionActivity'
import { hermesConversationScope, hermesModelTargetKey } from './prefsStore'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const state = useBotStore.getState

const makeBot = (id: string, accountId: string, sessionId = 'sess-1'): Bot => ({
  id,
  name: id,
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g-1',
  accountIds: [accountId],
  activeAccountId: accountId,
  activeSessionId: sessionId,
  hermesFace: {
    profile: 'default',
    group: 'gateway',
    title: id,
    shape: 'round',
    color: 'ink',
    animated: false
  },
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
})

const makeAccount = (id: string, patch: Partial<BotAccount> = {}): BotAccount => ({
  id,
  platformId: 'hermes',
  displayName: id,
  handle: 'fixture',
  status: 'online',
  ...patch
})

describe('GW-2: disconnectAccount defers login invalidation and send cancellation until remote stop confirms', () => {
  const accountId = 'acc-gw2'
  const sessionId = 'sess-gw2'
  const bot = makeBot('bot-gw2', accountId, sessionId)
  const listeners = new Set<(event: HermesMainEvent) => void>()
  const emit = (event: HermesMainEvent) => listeners.forEach(listener => listener(event))
  const rpc = vi.fn<(req: Record<string, unknown>) => Promise<unknown>>()
  let stopBridge: () => void

  beforeEach(async () => {
    vi.useFakeTimers()
    listeners.clear()
    rpc.mockReset()
    vi.stubGlobal('window', {
      electron: {
        hermes: {
          rpc,
          authStatus: async () => ({ signedIn: true, authMode: 'dashboard', baseUrl: 'http://127.0.0.1:8642' }),
          onEvent: (listener: (event: HermesMainEvent) => void) => {
            listeners.add(listener)
            return () => listeners.delete(listener)
          }
        }
      }
    })
    useBotStore.setState({
      groups: [{ id: 'g-1', name: 'group' }],
      bots: [bot],
      selectedBotId: bot.id,
      typing: {},
      activity: {},
      messages: { [bot.id]: [] },
      accounts: { [accountId]: makeAccount(accountId) },
      inactiveFailedMessages: {},
      deletedHermesSessions: new Map(),
      chatActionErrors: {}
    })
    useHermesApprovalNotices.getState().invalidateAccounts()
    await hermesAdapter.connect(accountId)
    stopBridge = startAdapterBridge()
  })

  afterEach(() => {
    stopBridge()
    invalidateHermesLogin(['*'])
    useHermesApprovalNotices.getState().invalidateAccounts()
    useHermesSessionActivity.getState().reset()
    flushWorkspacePersistence()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('preserves in-flight send, queued follow-up, approvals, and login version when stopRun fails', async () => {
    const activeSendGate = deferred<unknown>()
    const stopGate = deferred<unknown>()
    rpc.mockImplementation(req => {
      if (req.op === 'sendMessage') return activeSendGate.promise
      if (req.op === 'stopRun') return stopGate.promise
      return Promise.resolve({ ok: true, data: {} })
    })

    // Start an active send and accept it on the gateway.
    const sending = state().sendMessage(bot.id, 'first question')
    const requestId = hermesAdapter.activeRequestFor(accountId, bot.id, sessionId)!
    expect(requestId).toBeTruthy()
    emit({ type: 'accepted', accountId, requestId, sessionId })
    expect(state().messages[bot.id]?.[0]?.delivery).toBe('accepted')

    // Enqueue a follow-up prompt waiting for the active turn slot.
    const queued = state().sendMessage(bot.id, 'follow-up', [], true, 'queue')
    await vi.advanceTimersByTimeAsync(50)
    expect(state().messages[bot.id]?.[1]?.delivery).toBe('queued')

    // Record an active approval notice for this account.
    useHermesApprovalNotices.getState().observe({
      type: 'approvals',
      accountId,
      scope: { botId: bot.id, sessionId },
      requestId,
      pending: [{ id: 'apr-1', status: 'pending', title: 'echo ok', decisionOptions: ['allow_once', 'deny'] }]
    })
    expect(useHermesApprovalNotices.getState().byAccount[accountId]?.pending).toHaveLength(1)

    const versionBefore = hermesLoginVersion(accountId)

    // Attempt disconnect, then fail stopRun remotely.
    const disconnecting = state().disconnectAccount(accountId)
    expect(state().accounts[accountId]).toMatchObject({ pending: true, connectionGate: 'manual' })
    stopGate.reject(new Error('gateway refused stop'))
    await disconnecting

    // Account rolls back (remains busy with the active turn); login version, active send, queued message, and approvals remain intact.
    expect(state().accounts[accountId]).toMatchObject({
      status: 'busy',
      connectionGate: undefined,
      pending: false,
      statusDetail: 'gateway refused stop'
    })
    expect(hermesLoginVersion(accountId)).toBe(versionBefore)
    expect(state().messages[bot.id]?.[0]?.delivery).toBe('accepted')
    expect(state().messages[bot.id]?.[1]?.delivery).toBe('queued')
    expect(useHermesApprovalNotices.getState().byAccount[accountId]?.pending).toHaveLength(1)

    // Subsequent stream + RPC receipt for the in-flight send still lands normally.
    useHermesApprovalNotices.getState().clear(accountId)
    emit({ type: 'stream', accountId, sessionId, requestId, messageId: 'reply-1', text: 'full answer', done: true })
    activeSendGate.resolve({ ok: true, data: { text: 'full answer', sessionId, messageId: 'reply-1' } })
    await sending

    expect(state().messages[bot.id]?.[0]?.delivery).toBe('sent')
    expect(state().messages[bot.id]?.some(m => m.text === 'full answer')).toBe(true)

    // Clean up follow-up turn.
    invalidateHermesLogin([accountId])
    await queued
  })

  it('cancels sends, clears approvals, and bumps login version once stopRun succeeds', async () => {
    const activeSendGate = deferred<unknown>()
    rpc.mockImplementation(req => {
      if (req.op === 'sendMessage') return activeSendGate.promise
      if (req.op === 'stopRun') return Promise.resolve({ ok: true, data: { stopped: true } })
      return Promise.resolve({ ok: true, data: {} })
    })

    const sending = state().sendMessage(bot.id, 'running turn')
    const requestId = hermesAdapter.activeRequestFor(accountId, bot.id, sessionId)!
    emit({ type: 'accepted', accountId, requestId, sessionId })

    const queued = state().sendMessage(bot.id, 'queued turn', [], true, 'queue')
    await vi.advanceTimersByTimeAsync(50)

    useHermesApprovalNotices.getState().observe({
      type: 'approvals',
      accountId,
      scope: { botId: bot.id, sessionId },
      requestId,
      pending: [{ id: 'apr-2', status: 'pending', title: 'ls', decisionOptions: ['allow_once', 'deny'] }]
    })
    const versionBefore = hermesLoginVersion(accountId)

    await state().disconnectAccount(accountId)

    expect(state().accounts[accountId]).toMatchObject({
      status: 'offline',
      connectionGate: 'manual',
      pending: false
    })
    expect(hermesLoginVersion(accountId)).toBeGreaterThan(versionBefore)
    expect(useHermesApprovalNotices.getState().byAccount[accountId]).toBeUndefined()
    expect(state().messages[bot.id]?.find(m => m.text === 'running turn')?.delivery).toBe('no-reply')
    expect(state().messages[bot.id]?.find(m => m.text === 'queued turn')).toMatchObject({
      delivery: 'failed',
      error: expect.stringContaining('未发送')
    })

    activeSendGate.resolve({ ok: true, data: {} })
    await Promise.all([sending, queued])
  })

  it('does not tear down a replacement login if stopRun resolves after concurrent reconnect', async () => {
    const stopGate = deferred<unknown>()
    rpc.mockImplementation(req => {
      if (req.op === 'stopRun') return stopGate.promise
      return Promise.resolve({ ok: true, data: { text: 'new reply', sessionId, messageId: 'new-msg' } })
    })

    const stopping = state().disconnectAccount(accountId)
    // Concurrent explicit login replaces the account generation while stopRun is pending.
    emit({ type: 'login', signedIn: true, accountId, authMode: 'dashboard' })
    const versionAfterRelogin = hermesLoginVersion(accountId)

    stopGate.resolve({ ok: true, data: { stopped: true } })
    await stopping

    expect(state().accounts[accountId]).toMatchObject({ status: 'online', pending: false })
    expect(state().accounts[accountId]?.connectionGate).toBeUndefined()
    expect(hermesLoginVersion(accountId)).toBe(versionAfterRelogin)
  })

  it('pauses queued message without failing while stopRun is pending and delivers it automatically after stopRun rejects', async () => {
    const turn1Gate = deferred<unknown>()
    const turn2Gate = deferred<unknown>()
    const stopGate = deferred<unknown>()
    const sentTexts: string[] = []
    rpc.mockImplementation(req => {
      if (req.op === 'sendMessage') {
        sentTexts.push(String(req.text ?? ''))
        return sentTexts.length === 1 ? turn1Gate.promise : turn2Gate.promise
      }
      if (req.op === 'stopRun') return stopGate.promise
      if (req.op === 'sessionLiveStatus') return Promise.resolve({ ok: true, data: 'idle' })
      return Promise.resolve({ ok: true, data: {} })
    })

    // Start Turn 1 and queue Message 2.
    const turn1 = state().sendMessage(bot.id, 'turn 1')
    const requestId1 = hermesAdapter.activeRequestFor(accountId, bot.id, sessionId)!
    emit({ type: 'accepted', accountId, requestId: requestId1, sessionId })

    const turn2 = state().sendMessage(bot.id, 'turn 2', [], true, 'queue')
    await vi.advanceTimersByTimeAsync(50)
    expect(state().messages[bot.id]?.find(m => m.text === 'turn 2')?.delivery).toBe('queued')

    // Start disconnectAccount (stopRun pending -> connectionGate: 'manual', pending: true).
    const disconnecting = state().disconnectAccount(accountId)
    expect(state().accounts[accountId]).toMatchObject({ pending: true, connectionGate: 'manual' })

    // While stopRun is still in flight, Turn 1 finishes (waking the queue) and 5s timers advance.
    emit({ type: 'stream', accountId, sessionId, requestId: requestId1, messageId: 'reply-1', text: 'answer 1', done: true })
    turn1Gate.resolve({ ok: true, data: { text: 'answer 1', sessionId, messageId: 'reply-1' } })
    await turn1
    await vi.advanceTimersByTimeAsync(5_100)

    // Message 2 must stay alive in the queue (neither failed nor dispatched while stopRun is pending).
    expect(state().messages[bot.id]?.find(m => m.text === 'turn 2')?.delivery).toBe('queued')
    expect(sentTexts).toEqual(['turn 1'])

    // Now stopRun fails and rolls back -> wakeQueue resumes Message 2 and delivers it automatically.
    stopGate.reject(new Error('stop refused'))
    await disconnecting

    await vi.waitFor(() => {
      expect(sentTexts).toEqual(['turn 1', 'turn 2'])
    })
    const requestId2 = hermesAdapter.activeRequestFor(accountId, bot.id, sessionId)!
    emit({ type: 'stream', accountId, sessionId, requestId: requestId2, messageId: 'reply-2', text: 'answer 2', done: true })
    turn2Gate.resolve({ ok: true, data: { text: 'answer 2', sessionId, messageId: 'reply-2' } })
    await turn2

    expect(state().messages[bot.id]?.find(m => m.text === 'turn 2')).toMatchObject({
      delivery: 'sent',
      error: undefined
    })
    expect(state().accounts[accountId]).toMatchObject({
      connectionGate: undefined,
      pending: false
    })
  })
})

describe('GW-3: hermesSendScheduler keeps queued messages waiting while clarifies remain pending', () => {
  const accountId = 'acc-gw3'
  const sessionId = 'sess-gw3'
  const bot = makeBot('bot-gw3', accountId, sessionId)
  const clarifyItem: HermesClarifyView = {
    id: 'clarify-1',
    sessionId,
    questions: [{ qid: 'q1', question: 'Choose target environment?' }]
  }

  beforeEach(async () => {
    vi.useFakeTimers()
    useHermesApprovalNotices.getState().invalidateAccounts()
    useHermesSessionActivity.getState().reset()
    useBotStore.setState({
      groups: [{ id: 'g-1', name: 'group' }],
      bots: [bot],
      selectedBotId: bot.id,
      typing: {},
      activity: {},
      messages: { [bot.id]: [] },
      accounts: { [accountId]: makeAccount(accountId) },
      inactiveFailedMessages: {},
      deletedHermesSessions: new Map(),
      chatActionErrors: {}
    })
  })

  afterEach(() => {
    invalidateHermesLogin(['*'])
    useHermesApprovalNotices.getState().invalidateAccounts()
    useHermesSessionActivity.getState().reset()
    flushWorkspacePersistence()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('does not clear notice or release queued message when listApprovals has empty pending but active clarifies, then releases once clarifies clear', async () => {
    let clarifies: HermesClarifyView[] = [clarifyItem]
    const rpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.op === 'sessionLiveStatus') return { ok: true, data: 'idle' }
      if (req.op === 'listApprovals') return { ok: true, data: { pending: [], clarifies } }
      if (req.op === 'sendMessage') return { ok: true, data: { text: 'sent after clarify', sessionId, messageId: 'reply-c' } }
      return { ok: true, data: {} }
    })
    vi.stubGlobal('window', {
      electron: {
        hermes: {
          rpc,
          authStatus: async () => ({ signedIn: true, authMode: 'dashboard' }),
          onEvent: () => () => {}
        }
      }
    })
    await hermesAdapter.connect(accountId)

    useHermesApprovalNotices.getState().observe({
      type: 'approvals',
      accountId,
      scope: { botId: bot.id, sessionId },
      pending: [],
      clarifies: [clarifyItem]
    })

    const queued = state().sendMessage(bot.id, 'wait for clarify', [], false, 'queue')
    // Run the first idle + listApprovals check.
    await vi.advanceTimersByTimeAsync(100)

    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ accountId, op: 'listApprovals', restore: true }))
    expect(useHermesApprovalNotices.getState().byAccount[accountId]?.clarifies).toEqual([clarifyItem])
    expect(state().messages[bot.id]?.[0]?.delivery).toBe('queued')
    expect(rpc.mock.calls.some(([req]) => req.op === 'sendMessage')).toBe(false)

    // Now the clarify is resolved on the gateway -> next poll (HERMES_QUEUE_STATUS_INTERVAL = 5000ms)
    // should clear notice and release send.
    clarifies = []
    await vi.advanceTimersByTimeAsync(5_100)
    await queued

    expect(useHermesApprovalNotices.getState().byAccount[accountId]).toBeUndefined()
    expect(rpc.mock.calls.filter(([req]) => req.op === 'sendMessage')).toHaveLength(1)
    expect(state().messages[bot.id]?.[0]?.delivery).toBe('sent')
  })
})

describe('GW-4: writeRead guards login version/token, drains subsequent replies, and cleans up on session deletion', () => {
  const accountId = 'acc-gw4'
  const sessionId = 'sess-gw4'
  const bot = makeBot('bot-gw4', accountId, sessionId)
  const scope = hermesConversationScope(bot)

  beforeEach(() => {
    useBotStore.setState({
      groups: [{ id: 'g-1', name: 'group' }],
      bots: [bot],
      selectedBotId: bot.id,
      typing: {},
      activity: {},
      messages: { [bot.id]: [] },
      accounts: { [accountId]: makeAccount(accountId) },
      hermesReplies: {},
      inactiveFailedMessages: {},
      deletedHermesSessions: new Map(),
      chatActionErrors: {}
    })
  })

  afterEach(() => {
    invalidateHermesLogin(['*'])
    useHermesSessionActivity.getState().reset()
    flushWorkspacePersistence()
    vi.unstubAllGlobals()
  })

  it('ignores a stale v1 markSessionRead response after relogin v2 without clearing v2 pendingRead or v2 lock', async () => {
    const v1Write = deferred<{ ok: boolean }>()
    const v2Write = deferred<{ ok: boolean }>()
    const calls: Array<Record<string, unknown>> = []
    const rpc = vi.fn((req: Record<string, unknown>) => {
      calls.push(req)
      if (req.op === 'markSessionRead') {
        if (req.replyId === 'hermes_1') return v1Write.promise
        if (req.replyId === 'hermes_v2') return v2Write.promise
      }
      return Promise.resolve({ ok: true, data: {} })
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    // Login v1 starts markSessionRead for hermes_1.
    useBotStore.setState({
      hermesReplies: {
        [scope]: { id: 'hermes_1', historyId: 'hermes_1', historyAt: 1000, unread: true, gateway: true }
      }
    })
    state().readHermesReply(scope, 'hermes_1')
    expect(calls).toEqual([{ accountId, op: 'markSessionRead', sessionId, replyId: 'hermes_1' }])

    // Re-login to v2 and start markSessionRead for hermes_v2.
    invalidateHermesLogin([accountId])
    useBotStore.setState({
      hermesReplies: {
        [scope]: { id: 'hermes_v2', historyId: 'hermes_v2', historyAt: 2000, unread: true, gateway: true }
      }
    })
    state().readHermesReply(scope, 'hermes_v2')
    expect(calls).toEqual([
      { accountId, op: 'markSessionRead', sessionId, replyId: 'hermes_1' },
      { accountId, op: 'markSessionRead', sessionId, replyId: 'hermes_v2' }
    ])
    expect(state().hermesReplies[scope]?.pendingRead).toBe(true)

    // Now the stale v1 response resolves.
    v1Write.resolve({ ok: true })
    await Promise.resolve()
    await Promise.resolve()

    // v2's pendingRead must remain true, and v2's lock must still be held (not deleted by v1's finally).
    expect(state().hermesReplies[scope]).toMatchObject({ id: 'hermes_v2', pendingRead: true })

    // Triggering readHermesReply again while v2 is still in flight must NOT issue a duplicate markSessionRead
    // because v2's write lock was preserved.
    useBotStore.setState({
      hermesReplies: {
        [scope]: { id: 'hermes_v2', historyId: 'hermes_v2', historyAt: 2000, unread: true, gateway: true }
      }
    })
    state().readHermesReply(scope, 'hermes_v2')
    expect(calls.filter(c => c.op === 'markSessionRead')).toHaveLength(2)

    // Completing v2 clears pendingRead cleanly.
    v2Write.resolve({ ok: true })
    await vi.waitFor(() => {
      expect(state().hermesReplies[scope]?.pendingRead).toBe(false)
    })

    // Also verify a stale v1 ack for a reused replyId does NOT write hermesReadAcks into v2:
    const v1Reused = deferred<{ ok: boolean }>()
    const rpc2 = vi.fn(async (req: Record<string, unknown>) => {
      if (req.op === 'markSessionRead') return v1Reused.promise
      if (req.op === 'sessionLiveStatus') return { ok: true, data: 'idle' }
      if (req.op === 'getSessionMessages') {
        return {
          ok: true,
          data: {
            messages: [{ id: 'hermes_reused', role: 'assistant', text: 'v2 unread reply', createdAt: 5_000 }],
            lastReadAt: 0
          }
        }
      }
      return { ok: true, data: {} }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc: rpc2 } } })

    useBotStore.setState({
      hermesReplies: {
        [scope]: { id: 'hermes_reused', historyId: 'hermes_reused', historyAt: 4_000, unread: true, gateway: true }
      }
    })
    state().readHermesReply(scope, 'hermes_reused')
    // Relogin to v3 before v1Reused resolves.
    invalidateHermesLogin([accountId])
    useBotStore.setState({ hermesReplies: {} })

    const refresh = state().refreshHermesChat(bot.id)
    // Release stale pre-relogin markSessionRead while v3 refresh is in flight.
    v1Reused.resolve({ ok: true })
    await refresh

    // Because v1Reused was ignored, hermesReadAcks was not polluted and v3 sees the reply as unread.
    await vi.waitFor(() => {
      expect(state().hermesReplies[scope]).toMatchObject({ id: 'hermes_reused', unread: true })
    })
  })

  it('automatically sends a follow-up markSessionRead for hermes_2 after in-flight hermes_1 finishes in the same login', async () => {
    const firstWrite = deferred<{ ok: boolean }>()
    const secondWrite = deferred<{ ok: boolean }>()
    const rpc = vi.fn((req: Record<string, unknown>) => {
      if (req.op === 'markSessionRead' && req.replyId === 'hermes_1') return firstWrite.promise
      if (req.op === 'markSessionRead' && req.replyId === 'hermes_2') return secondWrite.promise
      return Promise.resolve({ ok: true, data: {} })
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    useBotStore.setState({
      hermesReplies: {
        [scope]: { id: 'hermes_1', historyId: 'hermes_1', historyAt: 1000, unread: true, gateway: true }
      }
    })
    state().readHermesReply(scope, 'hermes_1')
    expect(rpc).toHaveBeenCalledTimes(1)

    // While hermes_1 is in flight, hermes_2 arrives and is marked read.
    useBotStore.setState({
      hermesReplies: {
        [scope]: { id: 'hermes_2', historyId: 'hermes_2', historyAt: 2000, unread: true, gateway: true }
      }
    })
    state().readHermesReply(scope, 'hermes_2')
    expect(state().hermesReplies[scope]).toMatchObject({ id: 'hermes_2', unread: false, pendingRead: true })
    // Lock is held by hermes_1 so no second RPC yet.
    expect(rpc).toHaveBeenCalledTimes(1)

    // Resolve hermes_1 -> finally must detect hermes_2 (pendingRead: true) and issue its markSessionRead.
    firstWrite.resolve({ ok: true })
    await vi.waitFor(() => {
      expect(rpc).toHaveBeenCalledWith({
        accountId,
        op: 'markSessionRead',
        sessionId,
        replyId: 'hermes_2'
      })
    })
    expect(state().hermesReplies[scope]?.pendingRead).toBe(true)

    secondWrite.resolve({ ok: true })
    await vi.waitFor(() => {
      expect(state().hermesReplies[scope]?.pendingRead).toBe(false)
    })
  })

  it('clears read write/ack caches on clearHermesSessionCache and drops late in-flight acks for deleted sessions', async () => {
    const writeGate = deferred<{ ok: boolean }>()
    const rpc = vi.fn((req: Record<string, unknown>) => {
      if (req.op === 'markSessionRead') return writeGate.promise
      return Promise.resolve({ ok: true, data: {} })
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    useBotStore.setState({
      hermesReplies: {
        [scope]: { id: 'hermes_del', historyId: 'hermes_del', historyAt: 1000, unread: true, gateway: true }
      }
    })
    state().readHermesReply(scope, 'hermes_del')
    expect(rpc).toHaveBeenCalledTimes(1)

    // Delete the session while markSessionRead is still in flight.
    state().clearHermesSessionCache(accountId, sessionId)
    expect(state().hermesReplies[scope]).toBeUndefined()
    expect(state().deletedHermesSessions.get(accountId)?.has(sessionId)).toBe(true)

    // Stale ack resolves after deletion: must not restore state or trigger follow-up reads.
    writeGate.resolve({ ok: true })
    await Promise.resolve()
    await Promise.resolve()

    expect(state().hermesReplies[scope]).toBeUndefined()
    expect(rpc).toHaveBeenCalledTimes(1)
  })
})

describe('GW-6: openMainHermesChat guards login version, account generation, selected bot view, and online state', () => {
  const accA = 'acc-gw6-a'
  const accB = 'acc-gw6-b'
  const botA = makeBot('bot-gw6-a', accA, 'sess-a-old')
  const botB = makeBot('bot-gw6-b', accB, 'sess-b-old')

  beforeEach(() => {
    useBotStore.setState({
      groups: [{ id: 'g-1', name: 'group' }],
      bots: [botA, botB],
      selectedBotId: botA.id,
      typing: {},
      activity: {},
      messages: { [botA.id]: [], [botB.id]: [] },
      accounts: { [accA]: makeAccount(accA), [accB]: makeAccount(accB) },
      inactiveFailedMessages: {},
      deletedHermesSessions: new Map(),
      chatActionErrors: {}
    })
  })

  afterEach(() => {
    invalidateHermesLogin(['*'])
    useHermesSessionActivity.getState().reset()
    flushWorkspacePersistence()
    vi.unstubAllGlobals()
  })

  it.each([
    ['relogin', true],
    ['relogin', false],
    ['disconnect', true],
    ['disconnect', false],
    ['switch-away-and-back', true],
    ['switch-away-and-back', false]
  ] as const)('ignores stale listSessions response (%s, ok=%s) without switching or surfacing stale errors', async (scenario, ok) => {
    const listGate = deferred<unknown>()
    const rpc = vi.fn((req: Record<string, unknown>) => {
      if (req.op === 'listSessions') return listGate.promise
      if (req.op === 'stopRun') return Promise.resolve({ ok: true, data: {} })
      return Promise.resolve({ ok: true, data: [{ id: 'm1', role: 'assistant', text: 'main', createdAt: 1 }] })
    })
    vi.stubGlobal('window', {
      electron: {
        hermes: {
          rpc,
          authStatus: async () => ({ signedIn: true, authMode: 'dashboard' }),
          onEvent: () => () => {}
        }
      }
    })

    const opening = state().openMainHermesChat(botA.id)
    expect(rpc).toHaveBeenCalledWith({ accountId: accA, op: 'listSessions', limit: 200, mainOnly: true })

    if (scenario === 'relogin') {
      invalidateHermesLogin([accA])
    } else if (scenario === 'disconnect') {
      await state().disconnectAccount(accA)
    } else {
      state().selectBot(botB.id)
      state().selectBot(botA.id)
    }

    listGate.resolve(ok ? { ok: true, data: [{ id: 'main-chat', title: 'Bot Chat' }] } : { ok: false, message: 'stale err' })
    await opening

    // Must not have switched sessions to main-chat or surfaced a stale chatActionError.
    expect(state().bots.find(b => b.id === botA.id)?.activeSessionId).toBe('sess-a-old')
    expect(state().chatActionErrors[botA.id]).toBeUndefined()
    expect(rpc.mock.calls.some(([req]) => req.op === 'getSessionMessages' && req.sessionId === 'main-chat')).toBe(false)
  })

  it('switches to the main Bot Chat when online and staying on the same bot and login', async () => {
    const rpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.op === 'listSessions') {
        return { ok: true, data: [{ id: 'other', title: 'Side' }, { id: 'main-chat', title: 'Bot Chat' }] }
      }
      if (req.op === 'getSessionMessages') {
        return { ok: true, data: [{ id: 'hermes_10', role: 'assistant', text: 'hello main', createdAt: 10 }] }
      }
      return { ok: true, data: {} }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    await state().openMainHermesChat(botA.id)

    expect(state().bots.find(b => b.id === botA.id)?.activeSessionId).toBe('main-chat')
    expect(state().messages[botA.id]?.map(m => m.text)).toEqual(['hello main'])
    expect(state().chatActionErrors[botA.id]).toBeUndefined()
    expect(hermesModelTargetKey(accA, 'main-chat')).toBeTruthy()
  })

  it('returns to the remembered pre-side-chat conversation when a bot has no Bot Chat titled session', async () => {
    let draftCount = 0
    const rpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.op === 'createSession') return { ok: true, data: { id: `draft_${++draftCount}` } }
      if (req.op === 'listSessions' && req.mainOnly) return { ok: true, data: [] }
      if (req.op === 'listSessions') {
        return {
          ok: true,
          data: [
            { id: 'cron-1', title: 'Scheduled', source: 'cron', archived: false },
            { id: 'sess-side-2', title: 'Side question', archived: false },
            { id: 'sess-a-old', title: 'Price Action Notes', archived: false }
          ]
        }
      }
      if (req.op === 'getSessionMessages' && req.sessionId === 'sess-a-old') {
        return { ok: true, data: [{ id: 'hermes_20', role: 'assistant', text: 'welcome back to main', createdAt: 20 }] }
      }
      return { ok: true, data: [] }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    // Open side chat from sess-a-old, adopt a stored side session, open a second side chat, then return to main
    expect(await state().startNewHermesSession(botA.id, '临时对话')).toBe(true)
    expect(state().bots.find(b => b.id === botA.id)?.activeSessionId).toBe('draft_1')
    useBotStore.setState(s => ({
      bots: s.bots.map(b => b.id === botA.id ? { ...b, activeSessionId: 'sess-side-2' } : b)
    }))
    expect(await state().startNewHermesSession(botA.id, '临时对话')).toBe(true)
    expect(state().bots.find(b => b.id === botA.id)?.activeSessionId).toBe('draft_2')

    await state().openMainHermesChat(botA.id)

    expect(state().bots.find(b => b.id === botA.id)?.activeSessionId).toBe('sess-a-old')
    expect(state().messages[botA.id]?.map(m => m.text)).toEqual(['welcome back to main'])
    expect(state().chatActionErrors[botA.id]).toBeUndefined()
  })

  it('falls back to hermesPreview or another non-archived conversation when no Bot Chat exists after restart', async () => {
    useBotStore.setState(s => ({
      bots: s.bots.map(b => b.id === botA.id
        ? { ...b, activeSessionId: 'sess-side-current', hermesPreview: { sessionId: 'sess-legacy-main', text: 'prev', createdAt: 5 } }
        : b)
    }))
    const rpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.op === 'listSessions' && req.mainOnly) return { ok: true, data: [] }
      if (req.op === 'listSessions') {
        return {
          ok: true,
          data: [
            { id: 'sess-side-current', title: 'Current side', archived: false },
            { id: 'sess-legacy-main', title: 'Legacy main', archived: false }
          ]
        }
      }
      if (req.op === 'getSessionMessages' && req.sessionId === 'sess-legacy-main') {
        return { ok: true, data: [{ id: 'hermes_30', role: 'assistant', text: 'legacy main history', createdAt: 30 }] }
      }
      return { ok: true, data: [] }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    await state().openMainHermesChat(botA.id)

    expect(state().bots.find(b => b.id === botA.id)?.activeSessionId).toBe('sess-legacy-main')
    expect(state().messages[botA.id]?.map(m => m.text)).toEqual(['legacy main history'])
    expect(state().chatActionErrors[botA.id]).toBeUndefined()
  })

  it('still prefers canonical Bot Chat over a remembered pre-side-chat session without extra fallback RPCs', async () => {
    const rpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.op === 'createSession') return { ok: true, data: { id: 'draft_canon' } }
      if (req.op === 'listSessions' && req.mainOnly) {
        return { ok: true, data: [{ id: 'sess-canonical-main', title: 'Bot Chat', archived: false }] }
      }
      if (req.op === 'getSessionMessages') {
        return { ok: true, data: [{ id: 'hermes_40', role: 'assistant', text: 'canonical main', createdAt: 40 }] }
      }
      return { ok: true, data: [] }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    expect(await state().startNewHermesSession(botA.id)).toBe(true)
    await state().openMainHermesChat(botA.id)

    expect(state().bots.find(b => b.id === botA.id)?.activeSessionId).toBe('sess-canonical-main')
    expect(rpc.mock.calls.filter(([req]) => req.op === 'listSessions')).toHaveLength(1)
  })

  it('exits a temporary draft cleanly back to the empty main chat when the bot has no stored sessions yet', async () => {
    useBotStore.setState(s => ({
      bots: s.bots.map(b => b.id === botA.id ? { ...b, activeSessionId: 'draft_empty_1' } : b)
    }))
    const rpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.op === 'listSessions') return { ok: true, data: [] }
      return { ok: true, data: [] }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    await state().openMainHermesChat(botA.id)

    expect(state().bots.find(b => b.id === botA.id)?.activeSessionId).toBeUndefined()
    expect(state().chatActionErrors[botA.id]).toBeUndefined()
    expect(useHermesSessionActivity.getState().discoveredEmpty[botA.id]).toBe(true)
  })

  it('discards stale fallback listSessions response if user switched away while returning to main', async () => {
    const fallbackGate = deferred<unknown>()
    const rpc = vi.fn((req: Record<string, unknown>) => {
      if (req.op === 'listSessions' && req.mainOnly) return Promise.resolve({ ok: true, data: [] })
      if (req.op === 'listSessions') return fallbackGate.promise
      return Promise.resolve({ ok: true, data: [] })
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const opening = state().openMainHermesChat(botA.id)
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(2))
    state().selectBot(botB.id)
    fallbackGate.resolve({ ok: true, data: [{ id: 'sess-fallback', title: 'Other', archived: false }] })
    await opening

    expect(state().bots.find(b => b.id === botA.id)?.activeSessionId).toBe('sess-a-old')
    expect(state().chatActionErrors[botA.id]).toBeUndefined()
  })

  it('creates replacement draft with title Bot Chat during deletion recovery when no canonical Bot Chat remains', async () => {
    const createGate = deferred<unknown>()
    const rpc = vi.fn((req: Record<string, unknown>) => {
      if (req.op === 'listSessions') return Promise.resolve({ ok: true, data: [] })
      if (req.op === 'createSession') return createGate.promise
      return Promise.resolve({ ok: true, data: [] })
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const finishing = state().finishHermesSessionDeletion(botA.id, accA, 'sess-a-old')
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledWith({
      accountId: accA,
      op: 'createSession',
      title: 'Bot Chat'
    }))
    // No transient "这个 Bot 还没有主对话。" banner while replacement draft is being created
    expect(state().chatActionErrors[botA.id]).toBeUndefined()

    createGate.resolve({ ok: true, data: { id: 'draft_recovered_main' } })
    await finishing

    expect(state().bots.find(b => b.id === botA.id)?.activeSessionId).toBe('draft_recovered_main')
    expect(state().chatActionErrors[botA.id]).toBeUndefined()
  })

  it('remembers the original conversation when switching via switchHermesSession (history/side-chat) and does not reverse-remember the side chat on return', async () => {
    const rpc = vi.fn(async (req: Record<string, unknown>): Promise<{ ok: boolean; data: unknown }> => {
      if (req.op === 'createSession') return { ok: true, data: { id: 'draft_after_return' } }
      if (req.op === 'listSessions' && req.mainOnly) return { ok: true, data: [] }
      if (req.op === 'listSessions') {
        return {
          ok: true,
          data: [
            { id: 'sess-side-opened', title: '侧边追问', source: 'gui', archived: false },
            { id: 'sess-other-side', title: '另一个子对话', source: 'gui', archived: false },
            { id: 'sess-a-old', title: 'Original Main', source: 'gui', archived: false }
          ]
        }
      }
      if (req.op === 'getSessionMessages') {
        return { ok: true, data: [{ id: `hermes_${req.sessionId}`, role: 'assistant', text: `history:${req.sessionId}`, createdAt: 50 }] }
      }
      return { ok: true, data: [] }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    // Switch away from sess-a-old via switchHermesSession (e.g. SideChatPane "open in main" or history list), then hop to another side chat
    await state().switchHermesSession(botA.id, 'sess-side-opened')
    useBotStore.setState(s => ({
      bots: s.bots.map(b => b.id === botA.id
        ? { ...b, hermesPreview: { sessionId: 'sess-side-opened', text: 'side preview', createdAt: 55 } }
        : b)
    }))
    await state().switchHermesSession(botA.id, 'sess-other-side')
    useBotStore.setState(s => ({
      bots: s.bots.map(b => b.id === botA.id
        ? { ...b, hermesPreview: { sessionId: 'sess-other-side', text: 'other side preview', createdAt: 60 } }
        : b)
    }))

    await state().openMainHermesChat(botA.id)

    expect(state().bots.find(b => b.id === botA.id)?.activeSessionId).toBe('sess-a-old')
    expect(state().messages[botA.id]?.map(m => m.text)).toEqual(['history:sess-a-old'])
    expect(state().chatActionErrors[botA.id]).toBeUndefined()

    // Now start a new draft from sess-a-old; returning to main must go back to sess-a-old, not the previously left sess-other-side
    expect(await state().startNewHermesSession(botA.id, '临时对话')).toBe(true)
    await state().openMainHermesChat(botA.id)
    expect(state().bots.find(b => b.id === botA.id)?.activeSessionId).toBe('sess-a-old')
  })

  it('exits a legacy sessionKey temporary chat cleanly back to the empty main chat when the bot has no stored sessions', async () => {
    useBotStore.setState(s => ({
      bots: s.bots.map(b => b.id === botA.id ? { ...b, activeSessionId: undefined, hermesSessionKey: 'hermes_legacy_1' } : b)
    }))
    const rpc = vi.fn(async (req: Record<string, unknown>) => {
      if (req.op === 'listSessions') return { ok: true, data: [] }
      return { ok: true, data: [] }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    await state().openMainHermesChat(botA.id)

    const updated = state().bots.find(b => b.id === botA.id)
    expect(updated?.activeSessionId).toBeUndefined()
    expect(updated?.hermesSessionKey).toBeUndefined()
    expect(state().chatActionErrors[botA.id]).toBeUndefined()
    expect(useHermesSessionActivity.getState().discoveredEmpty[botA.id]).toBe(true)
  })
})
