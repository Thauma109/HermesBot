import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HermesTurnEvent } from '@adapters/hermes/events'
import type { HermesRpcRequest, HermesRpcResponse } from '@shared/ipc'
import { startAdapterBridge } from '@/services/adapterBridge'
import type { Bot } from '@/types'
import { flushWorkspacePersistence, useBotStore } from './botStore'
import { SYNC_FAILED_TEXT } from './botStoreTypes'
import { HERMES_SUBMIT_UNCONFIRMED_TEXT, isNonRetryableHermesNotice } from './delivery'
import { invalidateHermesLogin } from './hermesLogin'
import { useHermesSessionActivity } from './hermesSessionActivity'

const bot: Bot = {
  id: 'b', name: 'Bot', emoji: '', description: '', platformId: 'hermes', groupId: 'g',
  accountIds: ['a'], activeAccountId: 'a', activeSessionId: 's', memory: [], notes: '', createdAt: 1, unread: 0,
  hermesFace: { group: 'owner', profile: 'default', title: 'Bot', shape: 'blob', color: '#444', animated: false }
}
const state = useBotStore.getState
const listeners = new Set<(event: HermesTurnEvent) => void>()
const emit = (event: HermesTurnEvent) => { for (const listener of listeners) listener(event) }
const unavailable: HermesRpcResponse = { ok: false, status: 503, message: 'Offline' }
const page = (text?: string): HermesRpcResponse => ({ ok: true, data: {
  messages: [{ id: 'hermes_1', role: 'user', text: 'Question', createdAt: 1 },
    ...(text ? [{ id: 'hermes_2', role: 'assistant', text, createdAt: 2 }] : [])], unread: false
} })
const history = vi.fn(async (_req?: HermesRpcRequest): Promise<HermesRpcResponse> => unavailable)
let pushDuringSend = false
const rpc = vi.fn((q: HermesRpcRequest): Promise<HermesRpcResponse> => {
  if (q.op === 'getSessionMessages') return q.sessionId === 's' ? history(q) : Promise.resolve({ ok: true, data: [] })
  if (q.op === 'sessionLiveStatus') return Promise.resolve({ ok: true, data: 'idle' })
  if (q.op === 'rewindSession') {
    return Promise.resolve({ ok: true, data: { sessionId: q.sessionId, targetMessageId: q.targetMessageId, rewoundCount: 4 } })
  }
  if (q.op !== 'sendMessage') throw new Error('Unexpected ' + q.op)
  const target = { accountId: q.accountId, requestId: q.requestId!, sessionId: q.sessionId }
  emit({ type: 'accepted', ...target })
  if (q.text === 'Next') {
    return Promise.resolve({ ok: true, data: { sessionId: q.sessionId, messageId: 'new', text: 'NEW-TURN' } })
  }
  if (q.text === 'Third') {
    return Promise.resolve({ ok: true, data: { sessionId: q.sessionId, messageId: 'third', text: 'THIRD-TURN' } })
  }
  const text = q.text === 'First' ? 'Early' : q.text === 'Split' ? 'First part\n\nHalf' : 'Half'
  emit({ type: 'stream', ...target, conversationId: q.botId, messageId: 'stream', text, done: false })
  if (pushDuringSend) emit({ type: 'sessionsChanged', accountId: 'owner', accountIds: ['a'], sessionIds: ['s'] })
  return Promise.resolve({ ok: false, status: 502, message: 'Lost stream' })
})
let stop: () => void
beforeEach(() => {
  vi.useFakeTimers()
  pushDuringSend = false
  rpc.mockClear()
  history.mockReset()
  vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: (listener: (event: HermesTurnEvent) => void) => {
    listeners.add(listener); return () => listeners.delete(listener)
  } } } })
  state().clearHermesSessionCache()
  useHermesSessionActivity.getState().reset()
  useBotStore.setState({
    bots: [bot], accounts: { a: { id: 'a', platformId: 'hermes', displayName: 'Test', handle: '', status: 'online' } },
    selectedBotId: 'b', settingsOpen: false, typing: {}, messages: {}, chatActionErrors: {}, hermesReplies: {},
    deletedHermesSessions: new Map()
  })
  stop = startAdapterBridge()
})

afterEach(() => {
  stop()
  flushWorkspacePersistence()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const sendOnce = async () => {
  await state().sendMessage('b', 'Question')
  expect(state().messages.b?.map(m => m.text)).toEqual(['Question', 'Half'])
  expect(history).toHaveBeenCalledTimes(1)
  expect(state().chatActionErrors.b).toBeUndefined()
}

it('recovers into the same bubble through a temporary failure, a prompt-only page and lagging text', async () => {
  history.mockResolvedValueOnce(unavailable).mockResolvedValueOnce(page()).mockResolvedValueOnce(page('Half more'))
    .mockResolvedValueOnce(page('Ha')).mockResolvedValueOnce(page('Half more done'))
  await sendOnce()
  for (const [delay, expected] of [[1500, 'Half'], [4000, 'Half more'], [10000, 'Half more'], [25000, 'Half more done']] as const) {
    await vi.advanceTimersByTimeAsync(delay)
    const rows = state().messages.b!
    expect(rows.map(row => row.text)).toEqual(['Question', expected])
    expect(rows[1]?.renderKey ?? rows[1]?.id).toBe('stream')
    expect(state().bots[0]?.hermesPreview?.text).toBe(expected)
  }
  expect(state().messages.b?.map(row => row.id)).toEqual(['hermes_1', 'hermes_2'])
  await vi.advanceTimersByTimeAsync(120_000)
  expect(history).toHaveBeenCalledTimes(5)
  expect(rpc.mock.calls.filter(([q]) => q.op === 'sendMessage')).toHaveLength(1)
  expect(state().chatActionErrors.b).toBeUndefined()
})

it('keeps an overlapping history push quiet, but reports a manual refresh failure', async () => {
  pushDuringSend = true
  let release!: (value: HermesRpcResponse) => void
  history.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
  await sendOnce()
  release(unavailable)
  await vi.advanceTimersByTimeAsync(0)
  expect(history).toHaveBeenCalledTimes(2)
  expect(state().chatActionErrors.b).toBeUndefined()
  await state().refreshHermesChat('b', false, false, { userInitiated: true })
  expect(state().chatActionErrors.b).toBe(SYNC_FAILED_TEXT)
})

it.each(['relogin', 'delete', 'switch', 'final'])('discards a held response and scheduled reads after %s', async change => {
  let release!: (value: HermesRpcResponse) => void
  history.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
  await sendOnce()
  if (change === 'relogin') invalidateHermesLogin(['a'])
  if (change === 'delete') state().clearHermesSessionCache('a', 's')
  if (change === 'switch') await state().switchHermesSession('b', 'other')
  if (change === 'final') state().receiveMessage({
    id: 'stream', conversationId: 'b', accountId: 'a', sessionId: 's', createdAt: 3, text: 'Final',
    completedRequestId: state().messages.b![0]!.hermesInterrupted!.requestId
  })
  const before = state().messages.b
  release(page('Half stale'))
  await vi.advanceTimersByTimeAsync(120_000)
  expect(state().messages.b).toEqual(before)
  expect(state().bots[0]?.hermesPreview?.text).not.toBe('Half stale')
  expect(history).toHaveBeenCalledTimes(1)
  expect(rpc.mock.calls.filter(([q]) => q.op === 'sendMessage')).toHaveLength(1)
})

it('does not extend a different login’s reply with old text when gateway row IDs are reused', async () => {
  history.mockResolvedValueOnce(unavailable).mockResolvedValueOnce(page('Half from old login'))
  await sendOnce()
  await vi.advanceTimersByTimeAsync(1500)
  expect(state().messages.b![1]?.text).toBe('Half from old login')
  emit({ type: 'login', accountId: 'a', signedIn: true })
  history.mockResolvedValueOnce({ ok: true, data: { messages: [
    { id: 'hermes_1', role: 'user', text: 'Another question', createdAt: 3 },
    { id: 'hermes_2', role: 'assistant', text: 'Half', createdAt: 4 }
  ], unread: false } })
  await state().refreshHermesChat('b')
  await vi.advanceTimersByTimeAsync(120_000)
  expect(state().messages.b?.map(row => row.text)).toEqual(['Another question', 'Half'])
  expect(state().messages.b![0]?.hermesInterrupted).toBeUndefined()
  expect(history).toHaveBeenCalledTimes(3)
})

it('also stays quiet if the pushed read fails immediately before the interruption is recorded', async () => {
  pushDuringSend = true
  await state().sendMessage('b', 'Question')
  expect(history).toHaveBeenCalledTimes(2)
  expect(state().chatActionErrors.b).toBeUndefined()
  expect(state().messages.b?.map(m => m.text)).toEqual(['Question', 'Half'])
})

it('uses a fresh status-driven history read instead of another scheduled lookup', async () => {
  await sendOnce()
  await vi.advanceTimersByTimeAsync(1400)
  history.mockResolvedValueOnce(page('Half updated'))
  await state().refreshHermesChat('b', false, true)
  await vi.advanceTimersByTimeAsync(100)
  expect(history).toHaveBeenCalledTimes(2)
  expect(state().messages.b![1]?.text).toBe('Half updated')
})

it.each([
  { push: true, timestamp: true }, { push: true, timestamp: false }, { push: false, timestamp: true },
  { push: true, timestamp: true, background: true }
])('rejects history held across a whole new turn ($push, $timestamp, $background)', async ({ push, timestamp, background }) => {
  if (background) useBotStore.setState({ settingsOpen: true })
  pushDuringSend = push
  let release!: (value: HermesRpcResponse) => void
  history.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
  const at = timestamp ? Date.now() : 1
  await state().sendMessage('b', 'First')
  const reads = rpc.mock.calls.flatMap(([q]) => q.op === 'getSessionMessages' ? [q.previewOnly] : [])
  expect(reads).toEqual(background ? [true, false] : [false])
  expect(state().messages.b?.map(row => row.text)).toEqual(['First', 'Early'])
  await state().sendMessage('b', 'Next')
  const expected = ['First', 'Early', 'Next', 'NEW-TURN']
  expect(state().messages.b?.map(row => row.text)).toEqual(expected)
  const before = state()
  const frames: string[][] = []
  const stopWatching = useBotStore.subscribe((current, previous) => {
    if (current.messages.b !== previous.messages.b) frames.push(current.messages.b!.map(row => row.text))
  })
  try {
    release({ ok: true, data: { messages: [
      { id: 'hermes_1', role: 'user', text: 'First', createdAt: at },
      { id: 'hermes_2', role: 'assistant', text: 'Ear', createdAt: at + 1 }
    ], unread: false } })
    await vi.advanceTimersByTimeAsync(60_000)
  } finally { stopWatching() }
  for (const frame of frames) expect(frame).toEqual(expected)
  expect(state().messages.b?.map(row => row.text)).toEqual(expected)
  expect(state().bots[0]?.hermesPreview).toEqual(before.bots[0]?.hermesPreview)
  expect(state().hermesReplies).toEqual(before.hermesReplies)
  expect(state().chatActionErrors.b).toBeUndefined()
  expect(rpc.mock.calls.filter(([q]) => q.op === 'sendMessage')).toHaveLength(2)
})

it('does not report an API Key session as missing when only the history endpoint returns 404', async () => {
  useBotStore.setState({ bots: [{ ...bot, hermesFace: undefined }] })
  history.mockResolvedValue({ ok: false, status: 404, message: 'Not Found' })
  await sendOnce()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(state().messages.b?.map(row => row.text)).toEqual(['Question', 'Half'])
  expect(state().chatActionErrors.b).toBeUndefined()
  await state().sendMessage('b', 'Next')
  expect(state().messages.b?.map(row => row.text)).toEqual(['Question', 'Half', 'Next', 'NEW-TURN'])
  expect(state().chatActionErrors.b).toBeUndefined()
  expect(rpc.mock.calls.flatMap(([q]) => q.op === 'sendMessage' ? [q.sessionId] : [])).toEqual(['s', 's'])
  await state().refreshHermesChat('b', false, false, { userInitiated: true })
  expect(state().chatActionErrors.b).toBe(SYNC_FAILED_TEXT)
})

it.each([
  { dashboard: true, status: 404 }, { dashboard: false, status: 404, code: 'session_not_found' },
  { dashboard: false, status: 410 }
])('keeps a confirmed missing session visible ($dashboard, $status, $code)', async ({ dashboard, status, code }) => {
  if (!dashboard) useBotStore.setState({ bots: [{ ...bot, hermesFace: undefined }] })
  history.mockResolvedValue({ ok: false, status, code, message: 'Not Found' })
  await state().sendMessage('b', 'Question')
  expect(state().chatActionErrors.b).toContain('会话在网关端已不存在')
  expect(state().messages.b?.map(row => row.text)).toEqual(['Question', 'Half'])
})

it.each([404, 410])('clears the missing conversation notice when the same history recovers from %i', async status => {
  history.mockResolvedValueOnce({ ok: false, status, message: 'Missing' }).mockResolvedValue(page('Recovered'))
  await state().refreshHermesChat('b')
  expect(state().chatActionErrors.b).toContain('会话在网关端已不存在')
  await state().refreshHermesChat('b')
  expect(state().messages.b?.at(-1)?.text).toBe('Recovered')
  expect(state().chatActionErrors.b).toBeUndefined()
  useBotStore.setState({ chatActionErrors: { b: 'Other issue' } })
  await state().refreshHermesChat('b')
  expect(state().chatActionErrors.b).toBe('Other issue')
})

it.each(['s', 'draft_test'])('checks history without replaying an unconfirmed submission in %s', async sessionId => {
  useBotStore.setState({ bots: [{ ...bot, activeSessionId: sessionId }] })
  rpc.mockResolvedValueOnce({ ok: false, code: 'submit-unconfirmed', sessionId: 's', submissionId: 'new', status: 0, message: 'Socket closed' })
  history.mockResolvedValueOnce(unavailable)
  await state().sendMessage('b', 'Question')
  const pending = state().messages.b![0]!
  expect(pending).toMatchObject({ delivery: 'no-reply', error: HERMES_SUBMIT_UNCONFIRMED_TEXT })
  expect(isNonRetryableHermesNotice(pending.error)).toBe(true)
  expect(state().bots[0]?.activeSessionId).toBe('s')
  expect(history).toHaveBeenCalledTimes(1)
  await state().retryMessage('b', pending.id)
  const snapshot = (submissionId: string | undefined, createdAt: number): HermesRpcResponse => ({
    ok: true, data: { messages: [
      { id: 'hermes_1', role: 'user', text: 'Question', createdAt, submissionId },
      { id: 'hermes_2', role: 'assistant', text: 'Recovered', createdAt: createdAt + 1 }
    ], unread: false }
  })
  history.mockResolvedValue(snapshot('new', Date.now()))
  await state().refreshHermesChat('b', false, false, { userInitiated: true })
  expect(state().messages.b?.map(m => m.text)).toEqual(['Question', 'Recovered'])
  expect(state().messages.b?.[0]).toMatchObject({ delivery: 'sent', error: undefined })
  expect(rpc.mock.calls.filter(([q]) => q.op === 'sendMessage')).toHaveLength(1)
})

it.each(['different-id', 'older-legacy', 'earlier-in-second'])('does not confirm a lost receipt against an unrelated same-text row (%s)', async mode => {
  vi.setSystemTime(new Date('2026-12-15T18:30:20.837Z'))
  rpc.mockResolvedValueOnce({ ok: false, code: 'submit-unconfirmed', sessionId: 's', submissionId: 'new', status: 0, message: 'Socket closed' })
  history.mockResolvedValue({ ok: true, data: { messages: [{
    id: 'hermes_1', role: 'user', text: 'Question',
    ...(mode === 'different-id' ? { submissionId: 'other', createdAt: Date.now() } : { createdAt: Date.now() - (mode === 'earlier-in-second' ? 370 : 600_000) })
  }], unread: false } })
  await state().sendMessage('b', 'Question')
  await vi.advanceTimersByTimeAsync(1)
  const rows = state().messages.b!
  expect(rows).toHaveLength(2)
  expect(rows).toContainEqual(expect.objectContaining({ delivery: 'no-reply', hermesSubmissionId: 'new' }))
})

it('keeps the sidebar and both tool-separated segments stable when history first returns a short tail', async () => {
  const split = (tail: string): HermesRpcResponse => ({ ok: true, data: { unread: false, messages: [
    { id: 'hermes_1', role: 'user', text: 'Split', createdAt: Date.now() },
    { id: 'hermes_2', role: 'assistant', text: 'First part', createdAt: Date.now() + 1,
      tools: [{ id: 'tool', name: 'read', status: 'completed' }] },
    { id: 'hermes_3', role: 'assistant', text: tail, createdAt: Date.now() + 2 }
  ] } })
  history.mockResolvedValueOnce(split('Ha')).mockResolvedValueOnce(split('Half more done'))
  await state().sendMessage('b', 'Split')
  for (const [delay, expected] of [[0, 'Half'], [1500, 'Half more done']] as const) {
    await vi.advanceTimersByTimeAsync(delay)
    const rows = state().messages.b!
    expect(rows.map(row => row.text)).toEqual(['Split', 'First part', expected])
    expect(rows[2]?.renderKey).toBe('stream')
    expect(state().bots[0]?.hermesPreview?.text).toBe(expected)
  }
  expect(rpc.mock.calls.filter(([q]) => q.op === 'sendMessage')).toHaveLength(1)
})

it.each(['Half', 'Half more done now', 'Corrected'])('applies only the tail of a combined final after split recovery (%s)', async tail => {
  const tools = [{ id: 'first-tool', name: 'read', status: 'completed' as const }]
  const media = [{ kind: 'file' as const, path: '/first.txt' }]
  history.mockResolvedValueOnce({ ok: true, data: { unread: false, messages: [
    { id: 'hermes_1', role: 'user', text: 'Split', createdAt: 1 },
    { id: 'hermes_2', role: 'assistant', text: 'First part', createdAt: 2, tools, media },
    { id: 'hermes_3', role: 'assistant', text: 'Half more done', createdAt: 3 }
  ] } })
  await state().sendMessage('b', 'Split')
  const rows = state().messages.b!
  expect(rows.map(row => row.text)).toEqual(['Split', 'First part', 'Half more done'])
  state().receiveMessage({
    id: 'stream', accountId: 'a', conversationId: 'b', sessionId: 's',
    completedRequestId: rows[0]!.hermesInterrupted!.requestId,
    text: 'First part\n\n' + tail, createdAt: 4, tools, media
  })
  const result = state().messages.b!
  expect(result.map(row => row.text)).toEqual(['Split', 'First part', tail === 'Half' ? 'Half more done' : tail])
  expect(result.flatMap(row => row.tools ?? [])).toEqual(tools)
  expect(result.flatMap(row => row.media ?? [])).toEqual(media)
  expect(result[0]?.hermesInterrupted).toBeUndefined()
  expect(result[2]?.renderKey).toBe('stream')
})

// --- Settled partial turn full regression matrix (Cases 1–22) ---

const twoTurnPage = (firstReply: string, timestamp: boolean, ids: [string, string, string, string] = ['hermes_1', 'hermes_2', 'hermes_3', 'hermes_4']): HermesRpcResponse => {
  const base = timestamp ? Date.now() : 1
  return {
    ok: true,
    data: {
      unread: false,
      messages: [
        { id: ids[0], role: 'user', text: 'First', createdAt: base },
        { id: ids[1], role: 'assistant', text: firstReply, createdAt: base + 1 },
        { id: ids[2], role: 'user', text: 'Next', createdAt: base + 2 },
        { id: ids[3], role: 'assistant', text: 'NEW-TURN', createdAt: base + 3 }
      ]
    }
  }
}

const settleTwoTurnsWithHeldRead = async ({ push = false, timestamp = true, firstPrompt = 'First' }: { push?: boolean; timestamp?: boolean; firstPrompt?: string } = {}) => {
  pushDuringSend = push
  let release!: (value: HermesRpcResponse) => void
  history.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
  const at = timestamp ? Date.now() : 1
  await state().sendMessage('b', firstPrompt)
  await state().sendMessage('b', 'Next')
  // Release the held read from turn 1 and verify it is discarded cleanly.
  release({
    ok: true,
    data: {
      unread: false,
      messages: [
        { id: 'hermes_1', role: 'user', text: firstPrompt, createdAt: at },
        { id: 'hermes_2', role: 'assistant', text: firstPrompt === 'Split' ? 'First part' : 'Ear', createdAt: at + 1 }
      ]
    }
  })
  await vi.advanceTimersByTimeAsync(0)
  return { at }
}

const assertSettledInvariants = async (expectedTexts: string[], replyIndex: number, expectedSends: number, expectedPreview = 'NEW-TURN', allowRewind = false) => {
  const rows = state().messages.b!
  expect(rows.map(row => row.text)).toEqual(expectedTexts)
  expect(rows[replyIndex]?.renderKey ?? rows[replyIndex]?.id).toBe('stream')
  expect(rows.every(row => row.hermesInterrupted === undefined)).toBe(true)
  expect(rows.every(row => row.error === undefined && row.delivery !== 'no-reply')).toBe(true)
  expect(state().chatActionErrors.b).toBeUndefined()
  expect(state().bots[0]?.hermesPreview?.text).toBe(expectedPreview)
  expect(rpc.mock.calls.filter(([q]) => q.op === 'sendMessage')).toHaveLength(expectedSends)
  if (!allowRewind) {
    expect(rpc.mock.calls.some(([q]) => q.op === 'rewindSession' || q.op === 'interruptSession')).toBe(false)
  }
  const readsBefore = history.mock.calls.length
  await vi.advanceTimersByTimeAsync(120_000)
  expect(history).toHaveBeenCalledTimes(readsBefore)
}

// Cases 1, 2, 3, 4 (4-row), 5, 6: timestamp × (longer | shorter | exact), after held old read releases
it.each([
  { label: 'timestamp-less + longer (Problem A)', timestamp: false, remote: 'Early stored', expected: 'Early stored' },
  { label: 'timestamp-less + shorter', timestamp: false, remote: 'Ear', expected: 'Early' },
  { label: 'timestamped + longer', timestamp: true, remote: 'Early stored', expected: 'Early stored' },
  { label: 'timestamped + shorter (Problem B)', timestamp: true, remote: 'Ear', expected: 'Early' },
  { label: 'timestamped + exact same text', timestamp: true, remote: 'Early', expected: 'Early' },
  { label: 'timestamp-less + exact same text', timestamp: false, remote: 'Early', expected: 'Early' }
])('reconciles a settled partial turn cleanly on independent sync: $label', async ({ timestamp, remote, expected }) => {
  await settleTwoTurnsWithHeldRead({ push: false, timestamp })
  history.mockResolvedValue(twoTurnPage(remote, timestamp))
  const frames: string[][] = []
  const stopWatching = useBotStore.subscribe((current, previous) => {
    if (current.messages.b !== previous.messages.b) frames.push(current.messages.b!.map(row => row.text))
  })
  try {
    await state().refreshHermesChat('b')
  } finally { stopWatching() }
  expect(frames.length).toBeGreaterThan(0)
  for (const frame of frames) {
    expect(frame).toEqual(['First', expected, 'Next', 'NEW-TURN'])
  }
  await assertSettledInvariants(['First', expected, 'Next', 'NEW-TURN'], 1, 2)
})

// Cases 4 + 12: 4-row non-overlapping recent page triggers 500-row archiveWindow backfill without truncating Early
it('preserves a settled partial turn against truncation across a 4-row recent page and 500-row archive backfill (Problem B / archiveWindow)', async () => {
  const at = Date.now()
  useBotStore.setState({
    messages: {
      b: [
        { id: 'hermes_0', botId: 'b', accountId: 'a', role: 'user', text: 'Earlier', createdAt: at - 3000, delivery: 'sent' },
        { id: 'hermes_1', botId: 'b', accountId: 'a', role: 'bot', text: 'Earlier reply', createdAt: at - 2000 }
      ]
    }
  })
  await settleTwoTurnsWithHeldRead({ push: false, timestamp: true })
  const recentShortPage: HermesRpcResponse = { ok: true, data: { messages: [
    { id: 'hermes_2', role: 'user', text: 'First', createdAt: at },
    { id: 'hermes_3', role: 'assistant', text: 'Ear', createdAt: at + 1 },
    { id: 'hermes_4', role: 'user', text: 'Next', createdAt: at + 2 },
    { id: 'hermes_5', role: 'assistant', text: 'NEW-TURN', createdAt: at + 3 }
  ], unread: false } }
  const archiveShortPage: HermesRpcResponse = { ok: true, data: { messages: [
    { id: 'hermes_0', role: 'user', text: 'Earlier', createdAt: at - 3000 },
    { id: 'hermes_1', role: 'assistant', text: 'Earlier reply', createdAt: at - 2000 },
    { id: 'hermes_2', role: 'user', text: 'First', createdAt: at },
    { id: 'hermes_3', role: 'assistant', text: 'Ear', createdAt: at + 1 },
    { id: 'hermes_4', role: 'user', text: 'Next', createdAt: at + 2 },
    { id: 'hermes_5', role: 'assistant', text: 'NEW-TURN', createdAt: at + 3 }
  ], unread: false } }
  history.mockResolvedValueOnce(recentShortPage).mockResolvedValueOnce(archiveShortPage)
  const frames: string[][] = []
  const stopWatching = useBotStore.subscribe((current, previous) => {
    if (current.messages.b !== previous.messages.b) frames.push(current.messages.b!.map(row => row.text))
  })
  try {
    await state().refreshHermesChat('b')
  } finally { stopWatching() }
  expect(rpc.mock.calls.some(([q]) => q.op === 'getSessionMessages' && q.archiveWindow === true)).toBe(true)
  expect(frames.length).toBeGreaterThan(0)
  for (const frame of frames) {
    expect(frame).toEqual(['Earlier', 'Earlier reply', 'First', 'Early', 'Next', 'NEW-TURN'])
  }
  await assertSettledInvariants(['Earlier', 'Earlier reply', 'First', 'Early', 'Next', 'NEW-TURN'], 3, 2)
})

// Cases 7, 8, 9: 3x identical idempotent syncs, short->long, long->short, extended->short
it('stays idempotent across repeated identical syncs and preserves monotonic prefix across short/long oscillations', async () => {
  await settleTwoTurnsWithHeldRead({ push: false, timestamp: true })
  const base = Date.now()
  const makePage = (text: string): HermesRpcResponse => ({ ok: true, data: { unread: false, messages: [
    { id: 'hermes_1', role: 'user', text: 'First', createdAt: base },
    { id: 'hermes_2', role: 'assistant', text, createdAt: base + 1 },
    { id: 'hermes_3', role: 'user', text: 'Next', createdAt: base + 2 },
    { id: 'hermes_4', role: 'assistant', text: 'NEW-TURN', createdAt: base + 3 }
  ] } })
  // Short -> Long -> Short -> Longer -> Short -> Identical x3
  const sequence: Array<[string, string]> = [
    ['Ea', 'Early'],
    ['Early stored', 'Early stored'],
    ['Ear', 'Early stored'],
    ['Early stored final', 'Early stored final'],
    ['Early stored', 'Early stored final'],
    ['Early stored final', 'Early stored final'],
    ['Early stored final', 'Early stored final'],
    ['Early stored final', 'Early stored final']
  ]
  let stableRef: unknown
  for (const [stepIndex, [remote, expected]] of sequence.entries()) {
    history.mockResolvedValueOnce(makePage(remote))
    await state().refreshHermesChat('b')
    const rows = state().messages.b!
    expect(rows.map(row => row.text)).toEqual(['First', expected, 'Next', 'NEW-TURN'])
    expect(rows[1]?.renderKey).toBe('stream')
    if (stepIndex === 5) stableRef = rows
    if (stepIndex > 5) expect(rows).toBe(stableRef)
  }
  await assertSettledInvariants(['First', 'Early stored final', 'Next', 'NEW-TURN'], 1, 2)
})

// Cases 10 & 13: with/without sessions.changed push + manual refresh (userInitiated: true)
it.each([true, false])('reconciles via sessions.changed push (%s) and manual userInitiated refresh', async usePush => {
  await settleTwoTurnsWithHeldRead({ push: usePush, timestamp: false })
  history.mockResolvedValue(twoTurnPage('Early stored', false))
  if (usePush) {
    emit({ type: 'sessionsChanged', accountId: 'owner', accountIds: ['a'], sessionIds: ['s'] })
    await vi.advanceTimersByTimeAsync(1_000)
  } else {
    await state().refreshHermesChat('b', false, false, { userInitiated: true })
  }
  await assertSettledInvariants(['First', 'Early stored', 'Next', 'NEW-TURN'], 1, 2)
  // Subsequent manual refresh with shorter text must still keep Early stored
  history.mockResolvedValue(twoTurnPage('Ear', false))
  await state().refreshHermesChat('b', false, false, { userInitiated: true })
  await assertSettledInvariants(['First', 'Early stored', 'Next', 'NEW-TURN'], 1, 2)
})

// Case 11: Foreground chat + background preview (settingsOpen: true with held preview + body reads)
it('handles background preview (settingsOpen=true) with held preview and body reads across a new turn', async () => {
  useBotStore.setState({ settingsOpen: true })
  pushDuringSend = true
  let releasePreview!: (v: HermesRpcResponse) => void
  let releaseBody!: (v: HermesRpcResponse) => void
  history
    .mockReturnValueOnce(new Promise(r => { releasePreview = r }))
    .mockReturnValueOnce(new Promise(r => { releaseBody = r }))
  const at = Date.now()
  await state().sendMessage('b', 'First')
  expect(rpc.mock.calls.flatMap(([q]) => q.op === 'getSessionMessages' ? [q.previewOnly] : [])).toEqual([true, false])
  await state().sendMessage('b', 'Next')
  // Release both stale reads from turn 1
  const stale: HermesRpcResponse = { ok: true, data: { unread: false, messages: [
    { id: 'hermes_1', role: 'user', text: 'First', createdAt: at },
    { id: 'hermes_2', role: 'assistant', text: 'Ear', createdAt: at + 1 }
  ] } }
  releasePreview(stale)
  releaseBody(stale)
  await vi.advanceTimersByTimeAsync(0)
  expect(state().messages.b?.map(row => row.text)).toEqual(['First', 'Early', 'Next', 'NEW-TURN'])

  // Independent background preview sync + foreground body sync
  history.mockResolvedValue(twoTurnPage('Ear', true))
  await state().refreshHermesChat('b', true)
  expect(state().bots[0]?.hermesPreview?.text).toBe('NEW-TURN')
  useBotStore.setState({ settingsOpen: false })
  await state().refreshHermesChat('b', false)
  await assertSettledInvariants(['First', 'Early', 'Next', 'NEW-TURN'], 1, 2)
})

// Case 14: Stored ID replacement and swap-back (hermes_18 -> hermes_24 -> hermes_18) with short pages
it('preserves settled text and renderKey across stored reply ID replacement and swap-back', async () => {
  await settleTwoTurnsWithHeldRead({ push: false, timestamp: true })
  history.mockResolvedValueOnce(twoTurnPage('Early stored', true, ['hermes_17', 'hermes_18', 'hermes_19', 'hermes_20']))
  await state().refreshHermesChat('b')
  expect(state().messages.b?.map(r => [r.id, r.text])).toEqual([
    ['hermes_17', 'First'], ['hermes_18', 'Early stored'], ['hermes_19', 'Next'], ['hermes_20', 'NEW-TURN']
  ])
  history.mockResolvedValueOnce(twoTurnPage('Ear', true, ['hermes_17', 'hermes_24', 'hermes_19', 'hermes_20']))
  await state().refreshHermesChat('b')
  expect(state().messages.b?.map(r => [r.id, r.text])).toEqual([
    ['hermes_17', 'First'], ['hermes_24', 'Early stored'], ['hermes_19', 'Next'], ['hermes_20', 'NEW-TURN']
  ])
  history.mockResolvedValueOnce(twoTurnPage('Early', true, ['hermes_17', 'hermes_18', 'hermes_19', 'hermes_20']))
  await state().refreshHermesChat('b')
  expect(state().messages.b?.map(r => [r.id, r.text])).toEqual([
    ['hermes_17', 'First'], ['hermes_18', 'Early stored'], ['hermes_19', 'Next'], ['hermes_20', 'NEW-TURN']
  ])
  await assertSettledInvariants(['First', 'Early stored', 'Next', 'NEW-TURN'], 1, 2)
})

// Case 15: Multi-turn conversation (3+ turns)
it('reconciles a settled partial turn accurately across three consecutive turns', async () => {
  await settleTwoTurnsWithHeldRead({ push: false, timestamp: false })
  await state().sendMessage('b', 'Third')
  expect(state().messages.b?.map(r => r.text)).toEqual(['First', 'Early', 'Next', 'NEW-TURN', 'Third', 'THIRD-TURN'])
  history.mockResolvedValueOnce({ ok: true, data: { unread: false, messages: [
    { id: 'hermes_1', role: 'user', text: 'First', createdAt: 1 },
    { id: 'hermes_2', role: 'assistant', text: 'Ear', createdAt: 2 },
    { id: 'hermes_3', role: 'user', text: 'Next', createdAt: 3 },
    { id: 'hermes_4', role: 'assistant', text: 'NEW-TURN', createdAt: 4 },
    { id: 'hermes_5', role: 'user', text: 'Third', createdAt: 5 },
    { id: 'hermes_6', role: 'assistant', text: 'THIRD-TURN', createdAt: 6 }
  ] } })
  await state().refreshHermesChat('b')
  await assertSettledInvariants(['First', 'Early', 'Next', 'NEW-TURN', 'Third', 'THIRD-TURN'], 1, 3, 'THIRD-TURN')
  history.mockResolvedValueOnce({ ok: true, data: { unread: false, messages: [
    { id: 'hermes_1', role: 'user', text: 'First', createdAt: 1 },
    { id: 'hermes_2', role: 'assistant', text: 'Early stored', createdAt: 2 },
    { id: 'hermes_3', role: 'user', text: 'Next', createdAt: 3 },
    { id: 'hermes_4', role: 'assistant', text: 'NEW-TURN', createdAt: 4 },
    { id: 'hermes_5', role: 'user', text: 'Third', createdAt: 5 },
    { id: 'hermes_6', role: 'assistant', text: 'THIRD-TURN', createdAt: 6 }
  ] } })
  await state().refreshHermesChat('b')
  await assertSettledInvariants(['First', 'Early stored', 'Next', 'NEW-TURN', 'Third', 'THIRD-TURN'], 1, 3, 'THIRD-TURN')
})

// Cases 16 & 17: Repeated same-text prompt + two replies with the exact same prefix
it.each([
  { label: 'old turn has different reply', oldReply: 'Previous answer', newReply: 'Early stored', expected: 'Early stored' },
  { label: 'old turn shares same prefix (longer new)', oldReply: 'Early old', newReply: 'Early stored', expected: 'Early stored' },
  { label: 'old turn shares same prefix (shorter new)', oldReply: 'Early old', newReply: 'Ear', expected: 'Early' }
])('disambiguates repeated same-text prompts without touching the older turn ($label)', async ({ oldReply, newReply, expected }) => {
  await settleTwoTurnsWithHeldRead({ push: false, timestamp: false })
  history.mockResolvedValueOnce({ ok: true, data: { unread: false, messages: [
    { id: 'hermes_1', role: 'user', text: 'First', createdAt: 1 },
    { id: 'hermes_2', role: 'assistant', text: oldReply, createdAt: 2 },
    { id: 'hermes_3', role: 'user', text: 'First', createdAt: 3 },
    { id: 'hermes_4', role: 'assistant', text: newReply, createdAt: 4 },
    { id: 'hermes_5', role: 'user', text: 'Next', createdAt: 5 },
    { id: 'hermes_6', role: 'assistant', text: 'NEW-TURN', createdAt: 6 }
  ] } })
  await state().refreshHermesChat('b')
  const rows = state().messages.b!
  expect(rows[1]?.renderKey).toBeUndefined()
  await assertSettledInvariants(['First', oldReply, 'First', expected, 'Next', 'NEW-TURN'], 3, 2)
})

// Case 18: Legitimate non-prefix text correction (with timestamps, without timestamps, and after ID binding)
it.each([true, false])('accepts a legitimate non-prefix correction in place without duplicating (timestamp=%s)', async timestamp => {
  await settleTwoTurnsWithHeldRead({ push: false, timestamp })
  history.mockResolvedValueOnce(twoTurnPage('Corrected answer', timestamp))
  await state().refreshHermesChat('b')
  await assertSettledInvariants(['First', 'Corrected answer', 'Next', 'NEW-TURN'], 1, 2)
  // After ID binding, another non-prefix edit is also accepted in place
  history.mockResolvedValueOnce(twoTurnPage('Second edit', timestamp))
  await state().refreshHermesChat('b')
  await assertSettledInvariants(['First', 'Second edit', 'Next', 'NEW-TURN'], 1, 2)
})

// Case 19: Multi-segment reply with tool calls settled by a second turn, then synced with short tail and full tail
it('reconciles a multi-segment tool reply settled by a later turn through short and full tails', async () => {
  const tools = [{ id: 'tool', name: 'read', status: 'completed' as const }]
  await settleTwoTurnsWithHeldRead({ push: false, timestamp: true, firstPrompt: 'Split' })
  const base = Date.now()
  const splitPage = (tail: string): HermesRpcResponse => ({ ok: true, data: { unread: false, messages: [
    { id: 'hermes_1', role: 'user', text: 'Split', createdAt: base },
    { id: 'hermes_2', role: 'assistant', text: 'First part', createdAt: base + 1, tools },
    { id: 'hermes_3', role: 'assistant', text: tail, createdAt: base + 2 },
    { id: 'hermes_4', role: 'user', text: 'Next', createdAt: base + 3 },
    { id: 'hermes_5', role: 'assistant', text: 'NEW-TURN', createdAt: base + 4 }
  ] } })
  history.mockResolvedValueOnce(splitPage('Ha')).mockResolvedValueOnce(splitPage('Half more done')).mockResolvedValueOnce(splitPage('H'))
  await state().refreshHermesChat('b')
  expect(state().messages.b?.map(r => r.text)).toEqual(['Split', 'First part', 'Half', 'Next', 'NEW-TURN'])
  expect(state().messages.b?.[1]?.tools).toEqual(tools)
  expect(state().messages.b?.[2]?.renderKey).toBe('stream')
  await state().refreshHermesChat('b')
  expect(state().messages.b?.map(r => r.text)).toEqual(['Split', 'First part', 'Half more done', 'Next', 'NEW-TURN'])
  await state().refreshHermesChat('b')
  await assertSettledInvariants(['Split', 'First part', 'Half more done', 'Next', 'NEW-TURN'], 2, 2)
})

// Case 20: Another bot reusing the same session ID 's' stays completely isolated
it('isolates hermesSettledPartial across another bot reusing the same sessionId', async () => {
  const bot2: Bot = {
    ...bot, id: 'b2', name: 'Bot 2', accountIds: ['a2'], activeAccountId: 'a2', activeSessionId: 's'
  }
  useBotStore.setState({
    bots: [bot, bot2],
    accounts: {
      a: { id: 'a', platformId: 'hermes', displayName: 'Test', handle: '', status: 'online' },
      a2: { id: 'a2', platformId: 'hermes', displayName: 'Test 2', handle: '', status: 'online' }
    }
  })
  await settleTwoTurnsWithHeldRead({ push: false, timestamp: true })
  history.mockImplementation(async (req) => {
    if (req?.accountId === 'a2') {
      return { ok: true, data: { unread: false, messages: [
        { id: 'hermes_1', role: 'user', text: 'First', createdAt: Date.now() },
        { id: 'hermes_2', role: 'assistant', text: 'Ear', createdAt: Date.now() + 1 }
      ] } }
    }
    return twoTurnPage('Ear', true)
  })
  await state().refreshHermesChat('b2')
  expect(state().messages.b2?.map(r => r.text)).toEqual(['First', 'Ear'])
  expect(state().messages.b2?.[0]?.hermesSettledPartial).toBeUndefined()
  await state().refreshHermesChat('b')
  await assertSettledInvariants(['First', 'Early', 'Next', 'NEW-TURN'], 1, 2)
})

// Case 21: Same account ID relogin clears hermesSettledPartial so new login history is not protected by old turn
it('clears hermesSettledPartial on relogin so a new login reusing row IDs is not extended by old text', async () => {
  await settleTwoTurnsWithHeldRead({ push: false, timestamp: true })
  history.mockResolvedValueOnce(twoTurnPage('Early from old login', true))
  await state().refreshHermesChat('b')
  expect(state().messages.b?.map(r => r.text)).toEqual(['First', 'Early from old login', 'Next', 'NEW-TURN'])
  expect(state().messages.b?.[0]?.hermesSettledPartial).toEqual({ sessionId: 's', replyId: 'stream' })

  invalidateHermesLogin(['a'])
  expect(state().messages.b?.[0]?.hermesSettledPartial).toBeUndefined()

  // New login reuses hermes_1..hermes_4 with shorter prefix 'Early' -> must adopt new login's 'Early'!
  history.mockResolvedValueOnce(twoTurnPage('Early', true))
  await state().refreshHermesChat('b')
  expect(state().messages.b?.map(r => r.text)).toEqual(['First', 'Early', 'Next', 'NEW-TURN'])
  expect(state().messages.b?.[0]?.hermesSettledPartial).toBeUndefined()
})

// Case 22: Rewind, delete session, and late responses never resurrect removed messages
it('never resurrects a settled partial turn after rewind or session deletion with a late held response', async () => {
  await settleTwoTurnsWithHeldRead({ push: false, timestamp: true })
  const base = Date.now()
  history.mockResolvedValueOnce({ ok: true, data: { unread: false, messages: [
    { id: 'hermes_10', role: 'user', text: 'First', createdAt: base },
    { id: 'hermes_11', role: 'assistant', text: 'Early stored', createdAt: base + 1 },
    { id: 'hermes_12', role: 'user', text: 'Next', createdAt: base + 2 },
    { id: 'hermes_13', role: 'assistant', text: 'NEW-TURN', createdAt: base + 3 }
  ] } })
  await state().refreshHermesChat('b')
  expect(state().messages.b?.map(r => r.id)).toEqual(['hermes_10', 'hermes_11', 'hermes_12', 'hermes_13'])

  // Hold an older history read, then rewind from hermes_10 (removing all 4 messages)
  let releaseLate!: (v: HermesRpcResponse) => void
  history.mockReturnValueOnce(new Promise(r => { releaseLate = r }))
  const staleRead = state().refreshHermesChat('b')
  history.mockResolvedValueOnce({ ok: true, data: { unread: false, messages: [] } })
  await state().rewindHermesSession!('b', 10)
  releaseLate({ ok: true, data: { unread: false, messages: [
    { id: 'hermes_10', role: 'user', text: 'First', createdAt: base },
    { id: 'hermes_11', role: 'assistant', text: 'Early stored', createdAt: base + 1 }
  ] } })
  await staleRead
  expect(state().messages.b).toEqual([])

  // Now create another settled turn, hold a read, delete the session, and release the late read
  await settleTwoTurnsWithHeldRead({ push: false, timestamp: true })
  let releaseDeleted!: (v: HermesRpcResponse) => void
  history.mockReturnValueOnce(new Promise(r => { releaseDeleted = r }))
  const deletedRead = state().refreshHermesChat('b')
  state().clearHermesSessionCache('a', 's')
  releaseDeleted(twoTurnPage('Early zombie', true))
  await deletedRead
  await vi.advanceTimersByTimeAsync(120_000)
  expect(state().messages.b).toBeUndefined()
})

// Rework Item 1: prefetchHermesSession + switchHermesSession (8s freshPrefetchHit) + selectBot (including LRU eviction & no forced refresh)
it('preserves settled partial text and renderKey across prefetchHermesSession short pages and 8s freshPrefetchHit switch-back', async () => {
  await settleTwoTurnsWithHeldRead({ push: false, timestamp: true })
  // Session 's' has unsynced local IDs [msg_1 (settled), stream ('Early'), msg_2, new]
  expect(state().messages.b?.[0]?.hermesSettledPartial).toEqual({ sessionId: 's', replyId: 'stream' })

  // Switch away to 'other', then prefetch 's' which returns a non-overlapping short page ('Ear')
  await state().switchHermesSession('b', 'other')
  const readsBeforePrefetch = history.mock.calls.length
  const shortPage = twoTurnPage('Ear', true)
  history.mockResolvedValueOnce(shortPage)
  await state().prefetchHermesSession!('b', 's')
  expect(history).toHaveBeenCalledTimes(readsBeforePrefetch + 1)

  // Switch back within 8s -> hits freshPrefetchHit without issuing another RPC, and preserves 'Early' + renderKey
  await vi.advanceTimersByTimeAsync(1_000)
  await state().switchHermesSession('b', 's')
  expect(history).toHaveBeenCalledTimes(readsBeforePrefetch + 1)
  const rows = state().messages.b!
  expect(rows.map(r => r.text)).toEqual(['First', 'Early', 'Next', 'NEW-TURN'])
  expect(rows[0]?.hermesSettledPartial).toEqual({ sessionId: 's', replyId: 'stream' })
  expect(rows[1]?.renderKey).toBe('stream')
  expect(rows[0]?.hermesInterrupted).toBeUndefined()

  // Subsequent sync with longer text upgrades cleanly in place
  history.mockResolvedValueOnce(twoTurnPage('Early stored', true))
  await state().refreshHermesChat('b')
  await assertSettledInvariants(['First', 'Early stored', 'Next', 'NEW-TURN'], 1, 2)
})

it('preserves settled partial text across LRU cache eviction, prefetchHermesSession, and selectBot without forcing refresh once synced', async () => {
  const bot2: Bot = {
    ...bot, id: 'b2', name: 'Bot 2', accountIds: ['a2'], activeAccountId: 'a2', activeSessionId: 's2'
  }
  useBotStore.setState({
    bots: [bot, bot2],
    accounts: {
      a: { id: 'a', platformId: 'hermes', displayName: 'Test', handle: '', status: 'online' },
      a2: { id: 'a2', platformId: 'hermes', displayName: 'Test 2', handle: '', status: 'online' }
    },
    messages: {
      b2: [{ id: 'hermes_b2', botId: 'b2', accountId: 'a2', role: 'user', text: 'hi', createdAt: 1, delivery: 'sent' }]
    }
  })
  await settleTwoTurnsWithHeldRead({ push: false, timestamp: true })
  const cacheKey = JSON.stringify(['b', 'a', 's'])
  expect(state().getCachedHermesTranscripts().has(cacheKey)).toBe(true)
  state().selectBot('b2')

  // Evict bot 'b' session 's' from the 32-entry LRU transcript cache while live messages.b still holds it
  for (let i = 0; i < 35; i++) {
    await state().switchHermesSession('b2', `evict_${i}`)
  }
  expect(state().getCachedHermesTranscripts().has(cacheKey)).toBe(false)
  expect(state().messages.b?.[0]?.hermesSettledPartial).toEqual({ sessionId: 's', replyId: 'stream' })

  // Prefetch 'b'/'s' with a short page ('Ear') whose timestamps are newer than live messages.b
  await vi.advanceTimersByTimeAsync(500)
  history.mockResolvedValueOnce(twoTurnPage('Ear', true))
  await state().prefetchHermesSession!('b', 's')

  // Switch back to 'b' via selectBot: must keep 'Early' (never truncated to 'Ear') and keep renderKey
  const readsBeforeSelect = history.mock.calls.length
  state().selectBot('b')
  expect(state().messages.b?.map(r => r.text)).toEqual(['First', 'Early', 'Next', 'NEW-TURN'])
  expect(state().messages.b?.[1]?.renderKey).toBe('stream')
  expect(state().messages.b?.[0]?.hermesSettledPartial).toEqual({ sessionId: 's', replyId: 'stream' })

  // After syncing once to hermes_* IDs, switching to b2 and back via selectBot must NOT force a refresh
  history.mockResolvedValueOnce(twoTurnPage('Early stored', true))
  await state().refreshHermesChat('b')
  const readsAfterSync = history.mock.calls.length
  state().selectBot('b2')
  state().selectBot('b')
  await vi.advanceTimersByTimeAsync(0)
  expect(history).toHaveBeenCalledTimes(readsAfterSync)
  expect(readsBeforeSelect).toBeGreaterThan(0)
  await assertSettledInvariants(['First', 'Early stored', 'Next', 'NEW-TURN'], 1, 2)
})
