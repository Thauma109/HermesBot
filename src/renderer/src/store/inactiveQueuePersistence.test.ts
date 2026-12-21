import { afterEach, expect, it, vi } from 'vitest'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import { AdapterError, type SendReceipt } from '@adapters/types'
import type { Bot, BotAccount } from '@/types'
import { flushWorkspacePersistence, useBotStore } from './botStore'
import { mergePersistedWorkspace, workspaceStorage, type WorkspaceSnapshot } from './botStorePersistence'
import {
  HERMES_SUBMIT_UNCONFIRMED_TEXT, INTERRUPTED_QUEUE_TEXT, INTERRUPTED_SEND_TEXT,
  SEND_HARD_TIMEOUT_MS, SEND_TIMEOUT_TEXT
} from './delivery'
import { invalidateHermesLogin } from './hermesLogin'
import { hermesConversationScope } from './prefsStore'
import { createWorkspacePersistence } from './workspacePersistence'

const account: BotAccount = {
  id: 'account', platformId: 'hermes', displayName: 'Bot', handle: '', status: 'online'
}
const bot: Bot = {
  id: 'bot', platformId: 'hermes', name: 'Bot', emoji: '', description: '', groupId: 'group',
  accountIds: [account.id], activeAccountId: account.id, activeSessionId: 'A',
  hermesFace: { profile: 'default', group: 'g', title: 'Bot', shape: 'round', color: 'ink', animated: false },
  memory: [], notes: '', createdAt: 1, unread: 0
}
const scope = hermesConversationScope(bot)
const store = useBotStore.getState

function pendingReceipt() {
  let resolve!: (receipt: SendReceipt) => void
  let reject!: (err: Error) => void
  const promise = new Promise<SendReceipt>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

async function queueAndSwitch(interrupt?: Promise<unknown>, withAttachment = true) {
  const disk = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => disk.get(key) ?? null,
    setItem: (key: string, value: string) => disk.set(key, value),
    removeItem: (key: string) => disk.delete(key)
  })
  const rpc = async ({ op }: { op: string }) => op === 'interruptSession' ? interrupt : { ok: true, data: [] }
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  if (interrupt) vi.spyOn(hermesAdapter, 'activeRequestFor').mockReturnValue('request')
  workspaceStorage.removeItem('hermes-bot-workspace-v1')
  store().clearHermesSessionCache()
  useBotStore.setState({
    bots: [bot], accounts: { [account.id]: account }, selectedBotId: bot.id,
    messages: {}, inactiveFailedMessages: {}, deletedHermesSessions: new Map()
  })
  const first = pendingReceipt()
  const second = pendingReceipt()
  const send = vi.spyOn(hermesAdapter, 'sendMessage').mockRejectedValue(new Error('unexpected submission'))
    .mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  const one = store().sendMessage(bot.id, 'First')
  send.mock.calls[0]![0].onAccepted?.()
  const two = store().sendMessage(bot.id, 'Second', withAttachment ? [
    { id: 'file', name: 'file.txt', mimeType: 'text/plain', size: 3, dataBase64: 'YWJj' }
  ] : undefined, true, interrupt ? 'stop-and-send' : 'queue')
  const row = store().messages[bot.id]!.at(-1)!
  expect(row).toMatchObject({ text: 'Second', delivery: 'queued' })
  await store().switchHermesSession(bot.id, 'B')
  expect(store().messages[bot.id]).toEqual([])
  const snapshot = () => {
    flushWorkspacePersistence()
    return createWorkspacePersistence<WorkspaceSnapshot>(error => { throw error })
      .getItem('hermes-bot-workspace-v1')!.state
  }
  const advance = async () => {
    first.resolve({ messageId: 'one', acceptedAt: 1, sessionId: 'A' })
    await one
  }
  return { send, row, snapshot, advance, second, two }
}

afterEach(() => {
  flushWorkspacePersistence()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('restores a background queue item after restart only in its original chat, without sending it', async () => {
  const { send, row, snapshot, advance, second, two } = await queueAndSwitch()
  const saved = snapshot()
  expect(send).toHaveBeenCalledTimes(1)
  // Drain the old process, then restore the earlier snapshot without any live sends or cached messages.
  await advance()
  second.resolve({ messageId: 'two', acceptedAt: 2, sessionId: 'A' })
  await two
  send.mockClear()
  store().clearHermesSessionCache()
  useBotStore.setState(mergePersistedWorkspace(saved, store()))
  expect(store().bots[0]?.activeSessionId).toBe('B')
  expect(store().messages[bot.id]).toEqual([])
  await store().switchHermesSession(bot.id, 'A')
  expect(store().messages[bot.id]).toMatchObject([{
    id: row.id, text: 'Second', delivery: 'failed', error: INTERRUPTED_QUEUE_TEXT,
    attachments: [{ name: 'file.txt' }]
  }])
  expect(JSON.stringify(saved)).not.toContain('YWJj')
  expect(send).not.toHaveBeenCalled()
  store().cancelQueuedMessage(bot.id, row.id)
  await store().switchHermesSession(bot.id, 'B')
  expect(snapshot().inactiveFailedMessages[scope]).toBeUndefined()
})

it('tracks the background transition from queued to in flight to delivered', async () => {
  const { send, row, snapshot, advance, second, two } = await queueAndSwitch()
  const queued = snapshot()
  await advance()
  const sending = snapshot()
  second.resolve({ messageId: 'two', acceptedAt: 2, sessionId: 'A' })
  await two
  expect(queued.inactiveFailedMessages[scope]).toMatchObject([{ id: row.id, error: INTERRUPTED_QUEUE_TEXT }])
  expect(sending.inactiveFailedMessages[scope]).toMatchObject([{ id: row.id, error: INTERRUPTED_SEND_TEXT }])
  expect(snapshot().inactiveFailedMessages[scope]).toBeUndefined()
  expect(send.mock.calls.map(([req]) => [req.text, req.sessionId])).toEqual([['First', 'A'], ['Second', 'A']])
})

it('keeps one real failure instead of a second interrupted copy', async () => {
  const { row, snapshot, advance, second, two } = await queueAndSwitch()
  snapshot()
  await advance()
  second.reject(new Error('offline'))
  await two
  expect(snapshot().inactiveFailedMessages[scope]).toMatchObject([{ id: row.id, delivery: 'failed', error: 'offline' }])
  await store().switchHermesSession(bot.id, 'A')
  expect(store().messages[bot.id]?.filter(entry => entry.id === row.id)).toMatchObject([{ delivery: 'failed', error: 'offline' }])
})

it('does not restore a queued item after its original session is deleted', async () => {
  const { snapshot, advance, send, two } = await queueAndSwitch()
  snapshot()
  store().clearHermesSessionCache(account.id, 'A')
  await advance()
  await two
  expect(snapshot().inactiveFailedMessages[scope]).toBeUndefined()
  expect(send).toHaveBeenCalledTimes(1)
})

it('keeps live queue ownership across a round trip and forgets an item cancelled before restart', async () => {
  const { send, row, snapshot, advance, two } = await queueAndSwitch()
  expect(snapshot().inactiveFailedMessages[scope]).toHaveLength(1)
  expect(store().inactiveFailedMessages[scope]).toBeUndefined()
  await store().switchHermesSession(bot.id, 'A')
  expect(snapshot().inactiveFailedMessages[scope]).toBeUndefined()
  expect(store().messages[bot.id]?.filter(entry => entry.id === row.id)).toMatchObject([
    { delivery: 'queued', attachments: [{ dataBase64: 'YWJj' }] }
  ])
  store().cancelQueuedMessage(bot.id, row.id)
  await store().switchHermesSession(bot.id, 'B')
  await advance()
  await two
  expect(snapshot().inactiveFailedMessages[scope]).toBeUndefined()
  expect(send).toHaveBeenCalledTimes(1)
})

it('retains only the actual cancellation in the original scope on a login change', async () => {
  const { send, row, snapshot, advance, two } = await queueAndSwitch()
  invalidateHermesLogin(['other-account'])
  expect(snapshot().inactiveFailedMessages[scope]).toMatchObject([{ id: row.id, error: INTERRUPTED_QUEUE_TEXT }])
  invalidateHermesLogin([account.id])
  await advance()
  await two
  expect(snapshot().inactiveFailedMessages).toEqual({
    [scope]: [expect.objectContaining({ id: row.id, delivery: 'failed', error: '网关连接已变更，消息未发送，请重连后重试' })]
  })
  expect(send).toHaveBeenCalledTimes(1)
})

it('persists queue order and edits when returning to the chat, then switching away again', async () => {
  const { snapshot, advance, send, row, second, two } = await queueAndSwitch()
  await store().switchHermesSession(bot.id, 'A')
  const three = store().sendMessage(bot.id, 'Third', undefined, true, 'queue')
  const other = store().messages[bot.id]!.at(-1)!
  await store().editQueuedMessage(bot.id, other.id, 'Edited')
  store().moveQueuedMessageNext(bot.id, other.id)
  await store().switchHermesSession(bot.id, 'B')
  const saved = snapshot()
  await advance()
  const inFlight = snapshot()
  store().clearHermesSessionCache(account.id, 'A')
  second.resolve({ messageId: 'three', acceptedAt: 2, sessionId: 'A' })
  await Promise.all([two, three])
  expect(send).toHaveBeenCalledTimes(2)
  expect(inFlight.inactiveFailedMessages[scope]).toMatchObject([
    { id: other.id, text: 'Edited', error: INTERRUPTED_SEND_TEXT },
    { id: row.id, text: 'Second', error: INTERRUPTED_QUEUE_TEXT }
  ])
  useBotStore.setState(mergePersistedWorkspace(saved, { ...store(), deletedHermesSessions: new Map() }))
  await store().switchHermesSession(bot.id, 'A')
  expect(store().messages[bot.id]).toMatchObject([
    { id: other.id, text: 'Edited', error: INTERRUPTED_QUEUE_TEXT },
    { id: row.id, text: 'Second', error: INTERRUPTED_QUEUE_TEXT }
  ])
  expect(send).toHaveBeenCalledTimes(2)
})

it('keeps the queued row when a background stop receipt arrives before the old request settles', async () => {
  let confirm!: (value: unknown) => void
  const interrupt = new Promise(done => { confirm = done })
  const { snapshot, row, send, advance, second, two } = await queueAndSwitch(interrupt)
  const waiting = snapshot()
  confirm({ ok: true, data: { stopped: true } })
  await new Promise(resolve => setTimeout(resolve, 0))
  const queued = snapshot()
  await advance()
  send.mock.calls[1]![0].onAccepted?.()
  const accepted = snapshot()
  second.resolve({ messageId: 'two', acceptedAt: 2, sessionId: 'A' })
  await two
  expect(waiting.inactiveFailedMessages[scope]).toMatchObject([{ id: row.id, error: INTERRUPTED_QUEUE_TEXT }])
  expect(queued.inactiveFailedMessages[scope]).toMatchObject([{ id: row.id, error: INTERRUPTED_QUEUE_TEXT }])
  expect(accepted.inactiveFailedMessages[scope]).toBeUndefined()
})

it('does not serialize the same hidden queue on unrelated transient updates', async () => {
  const { snapshot, advance, second, two } = await queueAndSwitch()
  snapshot()
  const stringify = vi.spyOn(JSON, 'stringify')
  useBotStore.setState({ typing: { [bot.id]: true } })
  flushWorkspacePersistence()
  const wroteWorkspace = stringify.mock.calls.some(([value]) => value?.state?.inactiveFailedMessages)
  stringify.mockRestore()
  useBotStore.setState({ typing: {} })
  await advance()
  second.resolve({ messageId: 'two', acceptedAt: 2, sessionId: 'A' })
  await two
  expect(wroteWorkspace).toBe(false)
})

it('preserves uncertain sends across timeout and restart but drops them after a late receipt', async () => {
  vi.useFakeTimers()
  const { snapshot, send, row, second, two, advance } = await queueAndSwitch()
  await advance()
  await vi.advanceTimersByTimeAsync(SEND_HARD_TIMEOUT_MS)
  await two
  const timedOut = snapshot()
  second.resolve({ messageId: 'two', acceptedAt: 2, sessionId: 'A' })
  await vi.advanceTimersByTimeAsync(1)
  expect(snapshot().inactiveFailedMessages[scope]).toBeUndefined()
  const expected = [{ id: row.id, text: 'Second', delivery: 'no-reply', error: INTERRUPTED_SEND_TEXT }]
  expect(timedOut.inactiveFailedMessages[scope]).toMatchObject(expected)
  store().clearHermesSessionCache()
  useBotStore.setState(mergePersistedWorkspace(timedOut, store()))
  await store().switchHermesSession(bot.id, 'A')
  expect(store().messages[bot.id]).toMatchObject(expected)
  await store().switchHermesSession(bot.id, 'B')
  expect(snapshot().inactiveFailedMessages[scope]).toMatchObject(expected)
  expect(send).toHaveBeenCalledTimes(2)
})

it.each(['late rejection', 'unconfirmed submission'] as const)(
  'keeps an unresolved %s after restart without resubmitting', async kind => {
    vi.useFakeTimers()
    const { snapshot, send, row, second, two, advance } = await queueAndSwitch(undefined, false)
    await advance()
    const unconfirmed = kind === 'unconfirmed submission'
    if (!unconfirmed) await vi.advanceTimersByTimeAsync(SEND_HARD_TIMEOUT_MS)
    second.reject(unconfirmed
      ? new AdapterError('submit-unconfirmed', 'No receipt', 'A', 'submission')
      : new Error('Connection lost'))
    await two
    await vi.advanceTimersByTimeAsync(1)
    const saved = snapshot()
    // Consume the old in-memory copy, so only the persisted copy can restore this message.
    await store().switchHermesSession(bot.id, 'A')
    store().clearHermesSessionCache()
    useBotStore.setState(mergePersistedWorkspace(saved, store()))
    useBotStore.setState({ accounts: { [account.id]: account } })
    await store().switchHermesSession(bot.id, 'A')
    const expected = [{
      id: row.id, text: 'Second', delivery: 'no-reply',
      error: unconfirmed ? HERMES_SUBMIT_UNCONFIRMED_TEXT : SEND_TIMEOUT_TEXT,
      ...(unconfirmed ? { hermesSubmissionId: 'submission' } : {})
    }]
    expect(store().messages[bot.id]).toMatchObject(expected)
    if (unconfirmed) await store().retryMessage(bot.id, row.id)
    await store().switchHermesSession(bot.id, 'B')
    expect(snapshot().inactiveFailedMessages[scope]).toMatchObject(expected)
    expect(send).toHaveBeenCalledTimes(2)
  }
)

it.each(['in flight', 'unconfirmed'])('preserves one hidden %s prompt through disconnect and sign-in', async phase => {
  const { snapshot, send, row, second, two, advance } = await queueAndSwitch(undefined, false)
  await advance()
  if (phase === 'unconfirmed') {
    second.reject(new AdapterError('submit-unconfirmed', 'No receipt', 'A', 'submission'))
    await two
  }
  expect(snapshot().inactiveFailedMessages[scope]).toMatchObject([{ id: row.id, text: 'Second' }])
  vi.spyOn(hermesAdapter, 'disconnect').mockResolvedValue(undefined)
  await store().disconnectAccount(account.id)
  expect(store().accounts[account.id]?.status).toBe('offline')
  store().completeAccountLogin(account.id, true)
  invalidateHermesLogin([account.id])
  if (phase === 'in flight') {
    // This reply belongs to the replaced login. Only fresh history may resolve the uncertainty.
    second.resolve({ messageId: 'late', acceptedAt: 2, sessionId: 'A' })
    await two
  }
  const expected = [{
    id: row.id, text: 'Second', delivery: 'no-reply', error: HERMES_SUBMIT_UNCONFIRMED_TEXT,
    ...(phase === 'unconfirmed' ? { hermesSubmissionId: 'submission' } : {})
  }]
  expect(snapshot().inactiveFailedMessages).toMatchObject({ [scope]: expected })
  expect(store().messages[bot.id]).toEqual([])
  await store().switchHermesSession(bot.id, 'A')
  expect(store().messages[bot.id]).toMatchObject(expected)
  await store().retryMessage(bot.id, row.id)
  expect(send).toHaveBeenCalledTimes(2)
  expect(snapshot().inactiveFailedMessages[scope]).toBeUndefined()
})

it.each(['delete session', 'change gateway'])('drops a hidden unconfirmed prompt on %s', async action => {
  const { snapshot, row, second, two, advance } = await queueAndSwitch(undefined, false)
  await advance()
  second.reject(new AdapterError('submit-unconfirmed', 'No receipt', 'A', 'submission'))
  await two
  expect(snapshot().inactiveFailedMessages[scope]).toMatchObject([{ id: row.id }])
  if (action === 'delete session') store().clearHermesSessionCache(account.id, 'A')
  else store().resetBotSessionState(bot.id, account.id)
  invalidateHermesLogin([account.id])
  expect(snapshot().inactiveFailedMessages[scope]).toBeUndefined()
  await store().switchHermesSession(bot.id, 'A')
  expect(store().messages[bot.id]).toEqual([])
})

it('ignores an unconfirmed result arriving after the gateway address was reset', async () => {
  const { snapshot, second, two, advance } = await queueAndSwitch(undefined, false)
  await advance()
  store().resetBotSessionState(bot.id, account.id)
  second.reject(new AdapterError('submit-unconfirmed', 'No receipt', 'A', 'old-submission'))
  await two
  expect(snapshot().inactiveFailedMessages[scope]).toBeUndefined()
  await store().switchHermesSession(bot.id, 'A')
  expect(store().messages[bot.id]).toEqual([])
})

it.each(['late rejection', 'interrupted'])('rejects an older identical history prompt after %s', async phase => {
  vi.useFakeTimers()
  const { snapshot, send, row, second, two, advance } = await queueAndSwitch(undefined, false)
  await advance()
  await vi.advanceTimersByTimeAsync(SEND_HARD_TIMEOUT_MS)
  await two
  const interrupted = snapshot()
  second.reject(new Error('Connection lost'))
  await vi.advanceTimersByTimeAsync(1)
  const saved = phase === 'interrupted' ? interrupted : snapshot()
  const pending = saved.inactiveFailedMessages[scope]![0]!
  expect(pending).toMatchObject({ id: row.id, delivery: 'no-reply',
    error: phase === 'interrupted' ? INTERRUPTED_SEND_TEXT : SEND_TIMEOUT_TEXT })
  store().clearHermesSessionCache()
  useBotStore.setState(mergePersistedWorkspace(saved, store()))
  useBotStore.setState({ accounts: { [account.id]: account } })
  const prior = { id: 'hermes_old', role: 'user', text: pending.text, createdAt: pending.createdAt - 120_000 }
  const answer = { id: 'hermes_answer', role: 'assistant', text: 'Earlier answer', createdAt: pending.createdAt - 110_000 }
  const actual = { ...prior, id: 'hermes_new', createdAt: Math.floor(pending.createdAt / 1000) * 1000 }
  const rpc = vi.fn().mockResolvedValueOnce({ ok: true, data: [prior, answer] })
    .mockResolvedValueOnce({ ok: true, data: [prior, answer, actual] })
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  await store().switchHermesSession(bot.id, 'A')
  expect(store().messages[bot.id]).toMatchObject([{ id: prior.id }, { id: answer.id }, pending])
  await store().switchHermesSession(bot.id, 'A')
  expect(store().messages[bot.id]).toMatchObject([
    { id: prior.id }, { id: answer.id }, { id: actual.id, delivery: 'sent', renderKey: row.id }
  ])
  expect(send).toHaveBeenCalledTimes(2)
})

it('can edit and cancel a queued prompt after reopening a legacy chat by its assigned ID', async () => {
  const apiBot = { ...bot, hermesFace: undefined, activeSessionId: 'old' }
  const rpc = vi.fn().mockResolvedValueOnce({ ok: false, status: 404 }).mockResolvedValue({ ok: true, data: [] })
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  store().clearHermesSessionCache()
  useBotStore.setState({
    bots: [apiBot], accounts: { [account.id]: account }, selectedBotId: bot.id,
    messages: {}, inactiveFailedMessages: {}, deletedHermesSessions: new Map(), typing: {}
  })
  expect(await store().startNewHermesSession(bot.id)).toBe(true)
  const first = pendingReceipt()
  const send = vi.spyOn(hermesAdapter, 'sendMessage').mockReturnValueOnce(first.promise)
    .mockResolvedValue({ messageId: 'two', acceptedAt: 2, sessionId: 'A' })
  const one = store().sendMessage(bot.id, 'First')
  send.mock.calls[0]![0].onAccepted?.('A')
  const two = store().sendMessage(bot.id, 'Second', [], true, 'queue')
  const row = store().messages[bot.id]!.at(-1)!
  expect(row.delivery).toBe('queued')
  await store().switchHermesSession(bot.id, 'B')
  store().cancelQueuedMessage(bot.id, row.id)
  await store().switchHermesSession(bot.id, 'A')
  const edited = await store().editQueuedMessage(bot.id, row.id, 'Edited')
  const revised = store().messages[bot.id]!.find(item => item.id === row.id)
  store().cancelQueuedMessage(bot.id, row.id)
  first.resolve({ messageId: 'one', acceptedAt: 1, sessionId: 'A' })
  await Promise.all([one, two])
  expect(send.mock.calls.map(([request]) => request.text)).toEqual(['First'])
  expect(edited).toBe(true)
  expect(revised?.text).toBe('Edited')
  expect(store().messages[bot.id]?.some(item => item.id === row.id)).toBe(false)
})

it.each(['before', 'after', 'unconfirmed'])('retains one unassigned prompt outside any transcript (%s)', async when => {
  const disk = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => disk.get(key) ?? null,
    setItem: (key: string, value: string) => disk.set(key, value),
    removeItem: (key: string) => disk.delete(key)
  })
  const rpc = vi.fn().mockResolvedValue({ ok: true, data: [] })
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  workspaceStorage.removeItem('hermes-bot-workspace-v1')
  store().clearHermesSessionCache()
  const initial = { ...bot, activeSessionId: undefined }
  useBotStore.setState({
    bots: [initial], accounts: { [account.id]: account }, selectedBotId: bot.id,
    messages: {}, inactiveFailedMessages: {}, deletedHermesSessions: new Map(), typing: {}
  })
  const first = pendingReceipt()
  const send = vi.spyOn(hermesAdapter, 'sendMessage').mockReturnValueOnce(first.promise)
  const pending = store().sendMessage(bot.id, 'Unsent original', [
    { id: 'file', name: 'local.txt', mimeType: 'text/plain', size: 3, dataBase64: 'YWJj' }
  ], true, 'queue')
  if (when !== 'before') await store().switchHermesSession(bot.id, 'B')
  first.reject(when === 'unconfirmed' ? new AdapterError('submit-unconfirmed', 'time out') : new Error('Offline'))
  await pending
  if (when === 'before') await store().switchHermesSession(bot.id, 'B')
  flushWorkspacePersistence()
  const saved = createWorkspacePersistence<WorkspaceSnapshot>(error => { throw error })
    .getItem('hermes-bot-workspace-v1')!.state
  const key = JSON.stringify([bot.id, account.id, null])
  expect(saved.inactiveFailedMessages[key]).toMatchObject([{
    text: 'Unsent original', delivery: when === 'unconfirmed' ? 'no-reply' : 'failed', attachments: [{ name: 'local.txt' }]
  }])
  expect(JSON.stringify(saved)).not.toContain('YWJj')
  useBotStore.setState(mergePersistedWorkspace(saved, store()))
  const recovered = store().inactiveFailedMessages[key]!
  expect(recovered).toHaveLength(1)
  expect(store().messages[bot.id]).toEqual([])
  expect(send).toHaveBeenCalledTimes(1)
  const otherAccount = { ...account, id: 'other-account' }
  useBotStore.setState({ bots: [{ ...store().bots[0]!, accountIds: [account.id, otherAccount.id] }],
    accounts: { [account.id]: account, [otherAccount.id]: otherAccount } })
  store().setActiveAccount(bot.id, otherAccount.id)
  store().dismissUnassignedFailure(bot.id, account.id, recovered[0]!.id)
  expect(store().inactiveFailedMessages[key]).toBe(recovered)
  store().setActiveAccount(bot.id, account.id)
  await store().switchHermesSession(bot.id, 'B')
  await store().refreshHermesChat(bot.id)
  expect(store().inactiveFailedMessages[key]).toBe(recovered)
  store().dismissUnassignedFailure(bot.id, account.id, recovered[0]!.id)
  expect(store().inactiveFailedMessages[key]).toBeUndefined()
})
