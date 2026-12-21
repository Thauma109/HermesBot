import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import { AdapterError } from '@adapters/types'
import type { HermesMainEvent, HermesSessionModel } from '@shared/ipc'
import { startAdapterBridge } from '@/services/adapterBridge'
import type { Bot, BotAccount } from '@/types'
import { useBotStore } from './botStore'
import { hermesLoginVersion, invalidateHermesLogin, isHermesAuthExpired } from './hermesLogin'
import { useHermesSessionActivity } from './hermesSessionActivity'
import { onHermesSessionModelChange, readHermesSessionModel } from './hermesSessionModel'
import { hermesConversationScope, hermesModelTargetKey, usePrefsStore } from './prefsStore'

const accountId = 'primary'
const sibling = 'other-profile'
const sessionId = 'chat'
const bot = {
  id: 'test-bot', name: 'Test', platformId: 'hermes',
  activeAccountId: accountId, accountIds: [accountId], activeSessionId: sessionId,
  hermesFace: { group: 'gateway', profile: 'default' }
} as Bot
const account = (id: string): BotAccount => ({
  id, platformId: 'hermes', displayName: id, handle: 'test', status: 'online'
})
const state = useBotStore.getState
const messages = () => state().messages[bot.id]!
const listeners = new Set<(event: HermesMainEvent) => void>()
const emit = (event: HermesMainEvent) => listeners.forEach(listener => listener(event))
const login = (id: string, recovery = false) => emit({
  type: 'login', signedIn: true, accountId: id, recovery, authMode: 'dashboard',
  affectedAccountIds: [accountId, sibling]
})
const response = { ok: true, data: { text: 'answer', sessionId, messageId: 'reply' } }
const rpc = vi.fn<(request: { op: string }) => Promise<unknown>>()
let stop: () => void

beforeEach(async () => {
  vi.useFakeTimers()
  rpc.mockReset().mockResolvedValue(response)
  vi.stubGlobal('window', { electron: { hermes: {
    rpc, authStatus: async () => ({ signedIn: true, authMode: 'dashboard' }),
    onEvent: (listener: (event: HermesMainEvent) => void) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
  } } })
  useBotStore.setState({
    bots: [bot], selectedBotId: bot.id, typing: {}, activity: {}, messages: { [bot.id]: [] },
    accounts: { [accountId]: account(accountId), [sibling]: account(sibling) },
    inactiveFailedMessages: {}, deletedHermesSessions: new Map()
  })
  await hermesAdapter.connect(accountId)
  stop = startAdapterBridge()
})

afterEach(() => {
  stop()
  invalidateHermesLogin(['*'])
  useHermesSessionActivity.getState().reset()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const primaryKey = hermesModelTargetKey(accountId, sessionId)
const siblingKey = hermesModelTargetKey(sibling, sessionId)
const unrelatedKey = hermesModelTargetKey('unrelated', sessionId)
const preset = { id: 'chosen', provider: 'south', preferenceKey: 'south/chosen' }

function selectSessionPresets() {
  const prefs = usePrefsStore.getState()
  for (const key of [primaryKey, siblingKey, unrelatedKey]) {
    prefs.setPendingHermesModel(key, preset)
    prefs.setPendingHermesReasoning(key, 'high')
  }
}

function expectPending(keys: string[]) {
  const prefs = usePrefsStore.getState()
  expect(prefs.pendingHermesModels).toEqual(Object.fromEntries(keys.map(key => [key, preset])))
  expect(prefs.pendingHermesReasoning).toEqual(Object.fromEntries(keys.map(key => [key, 'high'])))
}

it.each([accountId, sibling])('sends both pending session settings exactly once after recovery from %s', async id => {
  selectSessionPresets()
  emit({ type: 'authExpired', accountId, accountIds: [accountId, sibling], message: 'expired' })
  login(id, true)
  expectPending([primaryKey, siblingKey, unrelatedKey])
  expect(rpc).not.toHaveBeenCalled()
  await state().sendMessage(bot.id, 'after recovery')
  expect(rpc).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    op: 'sendMessage', accountId, sessionId, dashboardModel: { id: 'chosen', provider: 'south' },
    dashboardReasoningEffort: 'high'
  }))
  expectPending([siblingKey, unrelatedKey])
})

it.each(['relogin', 'disconnect', 'switch-user', 'delete'] as const)(
  'clears session settings only for the affected login on %s', action => {
    selectSessionPresets()
    if (action === 'relogin') login(sibling)
    else emit({ type: 'login', accountId, signedIn: false, reason: action, affectedAccountIds: [accountId, sibling] })
    expectPending([unrelatedKey])
    login(sibling, true)
    expectPending([unrelatedKey])
  }
)

it('clears all pending settings on a full reset even with a recovery flag', () => {
  selectSessionPresets()
  invalidateHermesLogin(['*'], true)
  expectPending([])
})

it.each([accountId, sibling])('keeps accepted streams and pending receipts during recovery from %s', async id => {
  let resolve!: (value: unknown) => void
  rpc.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  const sending = state().sendMessage(bot.id, 'question')
  const requestId = hermesAdapter.activeRequestFor(accountId, bot.id, sessionId)!
  expect(requestId).toBeTruthy()
  const accepted = { type: 'accepted', accountId, requestId, sessionId } as const
  if (id === sibling) emit(accepted)
  const prior = hermesLoginVersion(accountId)
  emit({ type: 'authExpired', accountId, accountIds: [accountId, sibling], message: 'expired' })
  login(id, true)
  expect(hermesLoginVersion(accountId)).toBeGreaterThan(prior)
  expect(isHermesAuthExpired(accountId)).toBe(false)
  expect(hermesAdapter.activeRequestFor(accountId, bot.id, sessionId)).toBe(requestId)
  if (id === accountId) emit(accepted)
  expect(messages()[0]?.delivery).toBe('accepted')
  emit({ type: 'stream', accountId, sessionId, requestId, messageId: 'reply', text: 'answer', done: true })
  resolve(response)
  await sending
  expect(messages().map(row => row.text)).toEqual(['question', 'answer'])
  expect(messages()[0]?.delivery).toBe('sent')
  expect(state().typing[bot.id]).toBeFalsy()
  expect(rpc).toHaveBeenCalledTimes(1)
})

it.each([false, true])('keeps a manual disconnect during sibling recovery (stop pending=%s)', async pending => {
  let resolve!: (value: unknown) => void
  rpc.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  const stopping = state().disconnectAccount(accountId)
  if (!pending) {
    resolve(response)
    await stopping
  }
  emit({ type: 'authExpired', accountId, accountIds: [accountId, sibling], message: 'expired' })
  login(sibling, true)
  if (pending) resolve(response)
  await stopping
  expect(state().accounts[accountId]).toMatchObject({ status: 'offline', connectionGate: 'manual', pending: false })
  expect(state().accounts[sibling]?.status).toBe('online')
  await state().connectAccount(accountId)
  expect(state().accounts[accountId]?.status).toBe('online')
})

it('ignores a late stop result after an explicit login replaces the account', async () => {
  let resolve!: (value: unknown) => void
  rpc.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  const stopping = state().disconnectAccount(accountId)
  login(accountId)
  resolve(response)
  await stopping
  expect(state().accounts[accountId]).toMatchObject({ status: 'online', pending: false })
  expect(state().accounts[accountId]?.connectionGate).toBeUndefined()
})

it('preserves a completed stream if the login changes before its RPC resolves', async () => {
  let resolve!: (value: unknown) => void
  rpc.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  const sending = state().sendMessage(bot.id, 'question')
  const requestId = hermesAdapter.activeRequestFor(accountId, bot.id, sessionId)!
  emit({ type: 'accepted', accountId, requestId, sessionId })
  emit({ type: 'stream', accountId, sessionId, requestId, messageId: 'reply', text: 'answer', done: true })
  expect(messages()[0]?.delivery).toBe('sent')
  login(accountId)
  resolve(response)
  await sending
  expect(messages()[0]?.delivery).toBe('sent')
  expect(messages().map(row => row.text)).toEqual(['question', 'answer'])
})

it.each([false, true])('settles replaced requests without inviting a duplicate send (accepted=%s)', async accepted => {
  let resolve!: (value: unknown) => void
  rpc.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  const sending = state().sendMessage(bot.id, 'question')
  const requestId = hermesAdapter.activeRequestFor(accountId, bot.id, sessionId)!
  if (accepted) emit({ type: 'accepted', accountId, requestId, sessionId })
  login(accountId)
  expect(messages()[0]?.delivery).toBe('no-reply')
  emit({ type: 'stream', accountId, sessionId, requestId, messageId: 'reply', text: 'old', done: true })
  resolve(response)
  await sending
  expect(state().typing[bot.id]).toBeFalsy()
  expect(messages().map(row => row.text)).toEqual(['question'])
  expect(messages()[0]?.delivery).toBe('no-reply')
  await state().retryMessage(bot.id, messages()[0]!.id)
  expect(rpc).toHaveBeenCalledTimes(1)
})

it.each(['relogin', 'manual', 'disconnect', 'switch-user', 'burst'] as const)(
  'keeps a cancelled local message retryable across %s', async mode => {
    if (mode !== 'burst') {
      useHermesSessionActivity.getState().observeGatewayTurn(hermesModelTargetKey(accountId, sessionId), 'working')
      rpc.mockImplementationOnce(() => new Promise(() => {}))
    }
    const waiting = state().sendMessage(bot.id, 'held', [], true, 'queue')
    await vi.advanceTimersByTimeAsync(50)
    expect(messages()[0]?.delivery).toBe(mode === 'burst' ? 'sending' : 'queued')
    if (mode === 'manual') {
      await state().disconnectAccount(accountId)
    } else if (mode === 'disconnect' || mode === 'switch-user') {
      emit({ type: 'login', accountId, signedIn: false, reason: mode })
    }
    login(accountId)
    await waiting
    expect(messages()[0]).toMatchObject({ delivery: 'failed', text: 'held', error: expect.stringContaining('未发送') })
    const submissions = () => rpc.mock.calls.filter(([req]) => req.op === 'sendMessage')
    expect(submissions()).toHaveLength(0)
    await state().retryMessage(bot.id, messages()[0]!.id)
    expect(messages()[0]?.delivery).toBe('sent')
    expect(submissions()).toHaveLength(1)
  }
)

it('archives an unsent message only under its original inactive session', async () => {
  const waiting = state().sendMessage(bot.id, 'held', [], true, 'queue')
  useBotStore.setState({ bots: [{ ...bot, activeSessionId: 'next' }], messages: { [bot.id]: [] } })
  emit({ type: 'login', accountId, signedIn: false, reason: 'disconnect' })
  await waiting
  expect(messages()).toEqual([])
  expect(state().inactiveFailedMessages).toMatchObject({
    [hermesConversationScope(bot)]: [{ delivery: 'failed', text: 'held' }]
  })
  expect(rpc).not.toHaveBeenCalled()
})

it('cancels a local prompt waiting for an interrupt receipt before another login', async () => {
  const key = hermesModelTargetKey(accountId, sessionId)
  useHermesSessionActivity.getState().observeGatewayTurn(key, 'working', 'target')
  let resolve!: (value: unknown) => void
  rpc.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  const waiting = state().sendMessage(bot.id, 'after stop', [], true, 'stop-and-send')
  expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'interruptSession' }))
  login(accountId)
  resolve({ ok: true, data: { stopped: true } })
  await waiting
  expect(messages()[0]).toMatchObject({ delivery: 'failed', text: 'after stop' })
  expect(rpc).toHaveBeenCalledTimes(1)
})

it('preserves the current account’s burst if another login on the same Bot changes', async () => {
  useBotStore.setState({ bots: [{ ...bot, accountIds: [accountId, sibling] }] })
  const waiting = state().sendMessage(bot.id, 'keep', [], true, 'queue')
  emit({ type: 'login', accountId: sibling, signedIn: true })
  await vi.advanceTimersByTimeAsync(500)
  await waiting
  expect(messages()[0]).toMatchObject({ delivery: 'sent', text: 'keep' })
  expect(rpc).toHaveBeenCalledTimes(1)
})

it('invalidates in-flight readHermesSessionModel across both skipCatalog flags when fresh is requested', async () => {
  const staleRes: { resolve?: (v: unknown) => void } = {}
  const freshRes: { resolve?: (v: unknown) => void } = {}
  rpc
    .mockImplementationOnce(() => new Promise(resolve => { staleRes.resolve = resolve }))
    .mockImplementationOnce(() => new Promise(resolve => { freshRes.resolve = resolve }))

  const staleSkip = readHermesSessionModel(accountId, sessionId, { skipCatalog: true })
  await Promise.resolve()
  const freshFull = readHermesSessionModel(accountId, sessionId, { skipCatalog: false, fresh: true })
  await Promise.resolve()
  // Subsequent skipCatalog read must coalesce onto the fresh full read, not the superseded stale read.
  const coalesced = readHermesSessionModel(accountId, sessionId, { skipCatalog: true })
  expect(coalesced).toBe(freshFull)

  const staleModel: HermesSessionModel = { id: 'old', provider: 'old-provider' }
  const freshModel: HermesSessionModel = { id: 'new', provider: 'new-provider' }
  staleRes.resolve!({ ok: true, data: staleModel })
  freshRes.resolve!({ ok: true, data: freshModel })

  await expect(staleSkip).resolves.toBeUndefined()
  await expect(freshFull).resolves.toEqual(freshModel)

  // Reverse direction: slow full read invalidated by fresh skipCatalog read.
  const slowFullRes: { resolve?: (v: unknown) => void } = {}
  const freshSkipRes: { resolve?: (v: unknown) => void } = {}
  rpc
    .mockImplementationOnce(() => new Promise(resolve => { slowFullRes.resolve = resolve }))
    .mockImplementationOnce(() => new Promise(resolve => { freshSkipRes.resolve = resolve }))

  const slowFull = readHermesSessionModel(accountId, sessionId, { skipCatalog: false })
  await Promise.resolve()
  const freshSkip = readHermesSessionModel(accountId, sessionId, { skipCatalog: true, fresh: true })
  await Promise.resolve()
  slowFullRes.resolve!({ ok: true, data: staleModel })
  freshSkipRes.resolve!({ ok: true, data: freshModel })

  await expect(slowFull).resolves.toBeUndefined()
  await expect(freshSkip).resolves.toEqual(freshModel)
})

it('invalidates session model cache on preview session accept/error and submit-unconfirmed adoption', async () => {
  const invalidated: Array<[string, string]> = []
  const off = onHermesSessionModelChange((acc, sess) => invalidated.push([acc, sess]))
  try {
    // 1. Preview-only session (activeSessionId undefined, hermesPreview.sessionId = 'preview-sess'): onAccepted invalidates it.
    const previewBot: Bot = {
      ...bot,
      activeSessionId: undefined,
      hermesPreview: { sessionId: 'preview-sess', text: 'hi', createdAt: 1 }
    }
    useBotStore.setState({ bots: [previewBot], messages: { [bot.id]: [] } })
    const previewKey = hermesModelTargetKey(accountId, undefined)
    usePrefsStore.getState().setPendingHermesModel(previewKey, preset)
    const sendSpy = vi.spyOn(hermesAdapter, 'sendMessage')
    sendSpy.mockImplementationOnce(async req => {
      req.onAccepted?.()
      return { messageId: 'r1', acceptedAt: 1 }
    })
    await state().sendMessage(bot.id, 'use preview model')
    expect(invalidated).toContainEqual([accountId, 'preview-sess'])

    // 2. Preview-only session rejected before acceptance: applyError invalidates preview session.
    invalidated.length = 0
    usePrefsStore.getState().setPendingHermesModel(previewKey, preset)
    sendSpy.mockRejectedValueOnce(new AdapterError('model-config-rejected', 'rejected'))
    await state().sendMessage(bot.id, 'preview rejected')
    expect(invalidated).toContainEqual([accountId, 'preview-sess'])

    // 3. Draft session failing with submit-unconfirmed carrying adopted sessionId: invalidates adopted sessionId.
    invalidated.length = 0
    useBotStore.setState({ bots: [{ ...bot, activeSessionId: 'draft_1' }], messages: { [bot.id]: [] } })
    const draftKey = hermesModelTargetKey(accountId, 'draft_1')
    usePrefsStore.getState().setPendingHermesModel(draftKey, preset)
    sendSpy.mockRejectedValueOnce(new AdapterError('submit-unconfirmed', 'unconfirmed', 'adopted-sess'))
    await state().sendMessage(bot.id, 'draft unconfirmed')
    expect(invalidated).toContainEqual([accountId, 'adopted-sess'])
    sendSpy.mockRestore()
  } finally {
    off()
  }
})
