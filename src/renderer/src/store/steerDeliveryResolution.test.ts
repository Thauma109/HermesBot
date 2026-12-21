import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import type { PlatformAdapter, SendReceipt } from '@adapters/types'
import { MessageBubble } from '@/components/chat/MessageBubble'
import { t } from '@/lib/i18n'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { flushWorkspacePersistence, useBotStore } from './botStore'
import { deliveryForDisplay, HERMES_STEER_UNCONFIRMED_TEXT, HERMES_SUBMIT_UNCONFIRMED_TEXT, sanitizePersisted } from './delivery'
import { mergeHydratedMessages } from './historyNormalizers'
import { invalidateHermesLogin } from './hermesLogin'
import { useHermesSessionActivity } from './hermesSessionActivity'
import { hermesModelTargetKey, usePrefsStore } from './prefsStore'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const baseBot: Bot = {
  id: 'bot-steer',
  name: 'Steer Bot',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g-work',
  accountIds: ['acc-steer'],
  activeAccountId: 'acc-steer',
  activeSessionId: 'sess-1',
  hermesFace: {
    profile: 'default',
    group: 'fixture',
    title: 'Fixture',
    shape: 'round',
    color: 'ink',
    animated: false
  },
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

const onlineAccount: BotAccount = {
  id: 'acc-steer',
  platformId: 'hermes',
  displayName: 'Steer Account',
  handle: '',
  status: 'online'
}

const store = useBotStore.getState

function mockHermesSend(sendMessage: PlatformAdapter['sendMessage']) {
  return vi.spyOn(hermesAdapter, 'sendMessage').mockImplementation(sendMessage)
}

describe('steer delivery resolution (no uncertain dead-end)', () => {
  beforeEach(() => {
    store().clearHermesSessionCache()
    usePrefsStore.setState({ hermesBusySendMode: 'steer' })
    useHermesSessionActivity.setState({ gatewayTurns: {}, turnCompletions: {} })
    useBotStore.setState({
      bots: [baseBot],
      messages: {},
      accounts: { [onlineAccount.id]: onlineAccount },
      replyingTo: {},
      typing: {},
      activity: {},
      chatActionErrors: {},
      chatActionNotices: {},
      hermesSessionErrors: {},
      creatingHermesSessions: {},
      deletedHermesSessions: new Map(),
      selectedBotId: baseBot.id,
      settingsOpen: false
    })
  })

  afterEach(() => {
    flushWorkspacePersistence()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('1. normal follow-up receiving steer-not-applied seamlessly falls back to queue and delivers after the current turn', async () => {
    vi.useFakeTimers()
    const first = deferred<SendReceipt>()
    const send = mockHermesSend(async req => ({ messageId: `sent-${req.text}`, acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(first.promise)
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'steerMessage') return { ok: false, code: 'steer-not-applied', message: '本轮未接收这条追加消息' }
      if (op === 'sessionLiveStatus') return { ok: true, data: 'idle' }
      return { ok: true, data: [] }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const original = store().sendMessage(baseBot.id, 'First turn')
    store().setTyping(baseBot.id, true)
    send.mock.calls[0]![0].onAccepted?.()

    const followup = store().sendMessage(baseBot.id, 'Follow up smoothly', undefined, true)
    await vi.advanceTimersByTimeAsync(100)

    // Seamlessly queued while first turn is still running; no failed state, no uncertain banner.
    const mid = store().messages[baseBot.id]?.find(m => m.text === 'Follow up smoothly')
    expect(mid).toMatchObject({ delivery: 'queued', hermesSteer: undefined, error: undefined })
    expect(send).toHaveBeenCalledTimes(1)

    store().setTyping(baseBot.id, false)
    first.resolve({ messageId: 'first-done', acceptedAt: 1, sessionId: 'sess-1' })
    await Promise.all([original, followup])

    expect(send.mock.calls.map(([req]) => req.text)).toEqual(['First turn', 'Follow up smoothly'])
    expect(store().messages[baseBot.id]?.find(m => m.text === 'Follow up smoothly'))
      .toMatchObject({ delivery: 'sent', hermesSteer: undefined, error: undefined })
    expect(store().messages[baseBot.id]?.some(m => m.error === HERMES_STEER_UNCONFIRMED_TEXT)).toBe(false)
  })

  it('2. explicit steer-only receiving steer-not-applied fails explicitly without starting a new turn', async () => {
    vi.useFakeTimers()
    const first = deferred<SendReceipt>()
    const send = mockHermesSend(async req => ({ messageId: `sent-${req.text}`, acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(first.promise)
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'steerMessage') return { ok: false, code: 'steer-not-applied', message: '本轮未接收这条追加消息' }
      return { ok: true, data: 'idle' }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const original = store().sendMessage(baseBot.id, 'Running turn')
    store().setTyping(baseBot.id, true)
    send.mock.calls[0]![0].onAccepted?.()

    const explicitSteer = store().sendMessage(baseBot.id, 'Only append current turn', undefined, true, 'steer-only')
    await vi.advanceTimersByTimeAsync(100)
    await explicitSteer

    store().setTyping(baseBot.id, false)
    first.resolve({ messageId: 'first-done', acceptedAt: 1, sessionId: 'sess-1' })
    await original

    expect(send.mock.calls.map(([req]) => req.text)).toEqual(['Running turn'])
    expect(store().messages[baseBot.id]?.find(m => m.text === 'Only append current turn'))
      .toMatchObject({ delivery: 'failed', hermesSteer: true, error: '本轮未接收这条追加消息' })
  })

  it.each(['gateway', 'ipc'] as const)('3. %s uncertain receipt confirmed in server history marks sent without resending', async source => {
    vi.useFakeTimers()
    const first = deferred<SendReceipt>()
    const send = mockHermesSend(async req => ({ messageId: `sent-${req.text}`, acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(first.promise)
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'steerMessage') {
        if (source === 'ipc') throw new Error('IPC channel dropped')
        return { ok: false, code: 'steer-unconfirmed' }
      }
      if (op === 'getSessionMessages') {
        return {
          ok: true,
          data: [
            { id: 'hermes_1', role: 'user', text: 'First turn', createdAt: 1 },
            { id: 'hermes_2', role: 'user', text: 'Confirmed append', createdAt: 2 }
          ]
        }
      }
      return { ok: true, data: 'working' }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const original = store().sendMessage(baseBot.id, 'First turn')
    store().setTyping(baseBot.id, true)
    send.mock.calls[0]![0].onAccepted?.()

    const followup = store().sendMessage(baseBot.id, 'Confirmed append', undefined, true)
    await vi.advanceTimersByTimeAsync(100)
    await followup

    store().setTyping(baseBot.id, false)
    first.resolve({ messageId: 'first-done', acceptedAt: 1, sessionId: 'sess-1' })
    await original

    expect(send.mock.calls.map(([req]) => req.text)).toEqual(['First turn'])
    expect(store().messages[baseBot.id]?.find(m => m.text === 'Confirmed append'))
      .toMatchObject({ delivery: 'sent', error: undefined })
    expect(store().messages[baseBot.id]?.some(m => m.error === HERMES_STEER_UNCONFIRMED_TEXT)).toBe(false)
  })

  it.each(['gateway', 'ipc'] as const)('4. %s uncertain receipt absent after turn finishes automatically queues and delivers once', async source => {
    vi.useFakeTimers()
    const first = deferred<SendReceipt>()
    const send = mockHermesSend(async req => ({ messageId: `sent-${req.text}`, acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(first.promise)
    let turnFinished = false
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'steerMessage') {
        if (source === 'ipc') throw new Error('Lost IPC reply')
        return { ok: false, code: 'steer-unconfirmed' }
      }
      if (op === 'getSessionMessages') {
        return { ok: true, data: { messages: [{ id: 'hermes_1', role: 'user', text: 'First turn', createdAt: 1 }] } }
      }
      if (op === 'sessionLiveStatus') return { ok: true, data: turnFinished ? 'idle' : 'working' }
      return { ok: true, data: [] }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const original = store().sendMessage(baseBot.id, 'First turn')
    store().setTyping(baseBot.id, true)
    send.mock.calls[0]![0].onAccepted?.()

    const followup = store().sendMessage(baseBot.id, 'Dropped steer resend', undefined, true)
    await vi.advanceTimersByTimeAsync(400)

    // Still reconciling while original turn runs: bubble stays sending, never uncertain.
    expect(store().messages[baseBot.id]?.find(m => m.text === 'Dropped steer resend'))
      .toMatchObject({ delivery: 'sending', error: undefined })
    expect(send).toHaveBeenCalledTimes(1)

    turnFinished = true
    store().setTyping(baseBot.id, false)
    first.resolve({ messageId: 'first-done', acceptedAt: 1, sessionId: 'sess-1' })
    await original
    await vi.advanceTimersByTimeAsync(1_200)
    await followup

    expect(send.mock.calls.map(([req]) => req.text)).toEqual(['First turn', 'Dropped steer resend'])
    expect(store().messages[baseBot.id]?.find(m => m.text === 'Dropped steer resend'))
      .toMatchObject({ delivery: 'sent', hermesSteer: undefined, error: undefined })
    expect(store().messages[baseBot.id]?.some(m => m.error === HERMES_STEER_UNCONFIRMED_TEXT)).toBe(false)
  })

  it('5. duplicate text ("继续") uses baseline count & remote anchor to distinguish absent vs delivered', async () => {
    vi.useFakeTimers()
    // Pre-existing remote history already contains one "继续".
    useBotStore.setState({
      messages: {
        [baseBot.id]: [
          { id: 'hermes_1', botId: baseBot.id, accountId: onlineAccount.id, role: 'user', text: '继续', createdAt: 1, delivery: 'sent' },
          { id: 'hermes_2', botId: baseBot.id, accountId: onlineAccount.id, role: 'bot', text: '好的', createdAt: 2 }
        ]
      }
    })

    // Case 5A: server history still has only the old "继续" -> must NOT misjudge as delivered; falls back to queue after turn ends.
    const firstA = deferred<SendReceipt>()
    const sendA = mockHermesSend(async req => ({ messageId: `sent-${req.text}`, acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(firstA.promise)
    let turnDoneA = false
    const rpcA = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'steerMessage') return { ok: false, code: 'steer-unconfirmed' }
      if (op === 'getSessionMessages') {
        return {
          ok: true,
          data: [
            { id: 'hermes_1', role: 'user', text: '继续', createdAt: 1 },
            { id: 'hermes_2', role: 'bot', text: '好的', createdAt: 2 },
            { id: 'hermes_3', role: 'user', text: '主任务', createdAt: 3 }
          ]
        }
      }
      if (op === 'sessionLiveStatus') return { ok: true, data: turnDoneA ? 'idle' : 'working' }
      return { ok: true, data: [] }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc: rpcA } } })

    const origA = store().sendMessage(baseBot.id, '主任务')
    store().setTyping(baseBot.id, true)
    sendA.mock.calls[0]![0].onAccepted?.()

    const dupA = store().sendMessage(baseBot.id, '继续', undefined, true)
    await vi.advanceTimersByTimeAsync(400)
    expect(sendA).toHaveBeenCalledTimes(1)

    turnDoneA = true
    store().setTyping(baseBot.id, false)
    firstA.resolve({ messageId: 'done-a', acceptedAt: 1, sessionId: 'sess-1' })
    await origA
    await vi.advanceTimersByTimeAsync(1_200)
    await dupA

    expect(sendA.mock.calls.map(([req]) => req.text)).toEqual(['主任务', '继续'])

    // Case 5B: server history contains a NEW "继续" after anchor -> marks sent without resending!
    sendA.mockRestore()
    useBotStore.setState({
      messages: {
        [baseBot.id]: [
          { id: 'hermes_1', botId: baseBot.id, accountId: onlineAccount.id, role: 'user', text: '继续', createdAt: 1, delivery: 'sent' },
          { id: 'hermes_2', botId: baseBot.id, accountId: onlineAccount.id, role: 'bot', text: '好的', createdAt: 2 }
        ]
      }
    })
    const firstB = deferred<SendReceipt>()
    const sendB = mockHermesSend(async req => ({ messageId: `sent-${req.text}`, acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(firstB.promise)
    const rpcB = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'steerMessage') return { ok: false, code: 'steer-unconfirmed' }
      if (op === 'getSessionMessages') {
        return {
          ok: true,
          data: [
            { id: 'hermes_1', role: 'user', text: '继续', createdAt: 1 },
            { id: 'hermes_2', role: 'bot', text: '好的', createdAt: 2 },
            { id: 'hermes_3', role: 'user', text: '主任务2', createdAt: 3 },
            { id: 'hermes_4', role: 'user', text: '继续', createdAt: 4 }
          ]
        }
      }
      return { ok: true, data: 'working' }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc: rpcB } } })

    const origB = store().sendMessage(baseBot.id, '主任务2')
    store().setTyping(baseBot.id, true)
    sendB.mock.calls[0]![0].onAccepted?.()

    const dupB = store().sendMessage(baseBot.id, '继续', undefined, true)
    await vi.advanceTimersByTimeAsync(100)
    await dupB

    store().setTyping(baseBot.id, false)
    firstB.resolve({ messageId: 'done-b', acceptedAt: 1, sessionId: 'sess-1' })
    await origB

    expect(sendB.mock.calls.map(([req]) => req.text)).toEqual(['主任务2'])
    expect(store().messages[baseBot.id]?.filter(m => m.text === '继续').at(-1))
      .toMatchObject({ delivery: 'sent', error: undefined })
  })

  it.each(['relogin', 'switch-session'] as const)('6. aborts reconciliation immediately on %s without polluting new login/session', async event => {
    vi.useFakeTimers()
    const first = deferred<SendReceipt>()
    const send = mockHermesSend(async req => ({ messageId: `sent-${req.text}`, acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(first.promise)
    let historyCalls = 0
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'steerMessage') return { ok: false, code: 'steer-unconfirmed' }
      if (op === 'getSessionMessages') {
        historyCalls += 1
        return { ok: true, data: [{ id: 'hermes_1', role: 'user', text: 'First turn', createdAt: 1 }] }
      }
      return { ok: true, data: 'working' }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const original = store().sendMessage(baseBot.id, 'First turn')
    store().setTyping(baseBot.id, true)
    send.mock.calls[0]![0].onAccepted?.()

    const followup = store().sendMessage(baseBot.id, 'Will be aborted', undefined, true)
    await vi.advanceTimersByTimeAsync(100)
    const callsBeforeAbort = historyCalls
    expect(callsBeforeAbort).toBeGreaterThanOrEqual(1)

    if (event === 'relogin') {
      invalidateHermesLogin([onlineAccount.id])
    } else {
      useBotStore.setState(state => ({
        bots: state.bots.map(b => b.id === baseBot.id ? { ...b, activeSessionId: 'sess-other' } : b),
        messages: { ...state.messages, [baseBot.id]: [] }
      }))
    }

    await vi.advanceTimersByTimeAsync(2_000)
    await followup

    // No further polling after abort, and no fallback send into the new login/session.
    expect(historyCalls).toBe(callsBeforeAbort)
    expect(send).toHaveBeenCalledTimes(1)
    if (event === 'switch-session') {
      expect(store().messages[baseBot.id]).toEqual([])
    } else {
      const abortedMsg = store().messages[baseBot.id]?.find(m => m.text === 'Will be aborted')
      expect(abortedMsg).toMatchObject({ delivery: 'failed', error: '连接已变更，消息未发送，请重试' })
      expect(abortedMsg?.delivery).not.toBe('sending')
      expect(abortedMsg?.error).not.toBe(HERMES_STEER_UNCONFIRMED_TEXT)
    }

    store().setTyping(baseBot.id, false)
    first.resolve({ messageId: 'first-done', acceptedAt: 1, sessionId: 'sess-1' })
    await original
  })

  it.each([
    { combine: true, event: 'away' },
    { combine: false, event: 'away' },
    { combine: true, event: 'return' },
    { combine: false, event: 'return' },
    { combine: true, event: 'confirmed' },
    { combine: true, event: 'older' },
    { combine: true, event: 'another-turn' },
    { combine: true, event: 'missing-prompt' },
    { combine: true, event: 'return-confirmed' },
    { combine: true, event: 'deleted' },
    { combine: true, event: 'relogin' }
  ])('settles only the original steer when leaving during verification ($event, combine=$combine)', async ({ combine, event }) => {
    vi.useFakeTimers()
    const first = deferred<SendReceipt>()
    const verification = deferred<unknown>()
    const send = mockHermesSend(async () => { throw new Error('Unexpected replay') }).mockReturnValueOnce(first.promise)
    const prompt = { id: 'hermes_1', role: 'user', text: 'First turn', createdAt: Date.now() - 2_000 }
    const append = { id: 'hermes_2', role: 'user', text: 'Follow up', hermesSteer: true, createdAt: Date.now() }
    const confirmed = event === 'confirmed' || event === 'deleted' || event === 'relogin'
    let showHistory = false
    const rpc = vi.fn(async ({ op, sessionId, recentOnly }: { op: string; sessionId?: string; recentOnly?: boolean }) => {
      if (op === 'steerMessage') return { ok: false, code: 'steer-unconfirmed' }
      if (op === 'getSessionMessages' && sessionId === 'sess-1') {
        if (recentOnly) return verification.promise
        return { ok: true, data: showHistory ? [prompt, append] : [prompt] }
      }
      return { ok: true, data: [] }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const original = store().sendMessage(baseBot.id, prompt.text)
    store().setTyping(baseBot.id, true)
    send.mock.calls[0]![0].onAccepted?.()
    const followup = store().sendMessage(baseBot.id, append.text, undefined, combine)
    await vi.advanceTimersByTimeAsync(0)
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'getSessionMessages', sessionId: 'sess-1', recentOnly: true }))
    const promptId = store().messages[baseBot.id]![0]!.id
    const steerId = store().messages[baseBot.id]!.at(-1)!.id
    await store().switchHermesSession(baseBot.id, 'other')
    expect(store().messages[baseBot.id]).toEqual([])
    const returned = event === 'return' || event === 'return-confirmed'
    showHistory = event === 'return-confirmed'
    if (returned) await store().switchHermesSession(baseBot.id, 'sess-1')
    if (event === 'relogin') invalidateHermesLogin([onlineAccount.id])
    if (event === 'deleted') store().clearHermesSessionCache(onlineAccount.id, 'sess-1')
    const nextPrompt = { ...prompt, id: 'hermes_3', text: 'Another turn', createdAt: Date.now() }
    const rows = confirmed ? [prompt, append]
      : event === 'older' ? [{ ...append, createdAt: Date.now() - 60_000 }, prompt]
      : event === 'another-turn' ? [prompt, nextPrompt, append]
      : event === 'missing-prompt' ? [nextPrompt, append] : [prompt]
    verification.resolve({ ok: true, data: rows })
    await followup
    store().setTyping(baseBot.id, false)
    first.resolve({ messageId: 'done', acceptedAt: 1, sessionId: 'sess-1' })
    await original
    if (!returned) {
      expect(store().messages[baseBot.id]).toEqual([])
      if (event === 'confirmed') {
        expect([...store().getCachedHermesTranscripts().values()].flat().find(row => row.id === steerId)?.delivery).toBe('sent')
      }
      showHistory = event === 'confirmed'
      await store().switchHermesSession(baseBot.id, 'sess-1')
    }
    const steers = () => store().messages[baseBot.id]?.filter(row => row.text === append.text)
    if (event === 'relogin' || event === 'deleted') {
      expect(steers()).toEqual([])
    } else if (showHistory) {
      expect(steers()).toMatchObject([{ delivery: 'sent', error: undefined }])
    } else {
      expect(steers()).toMatchObject([{ id: steerId, hermesSteerPromptId: promptId,
        delivery: 'no-reply', error: HERMES_SUBMIT_UNCONFIRMED_TEXT }])
      await store().retryMessage(baseBot.id, steerId)
      await store().switchHermesSession(baseBot.id, 'other')
      showHistory = true
      await store().switchHermesSession(baseBot.id, 'sess-1')
      expect(steers()).toMatchObject([{ delivery: 'sent', error: undefined }])
    }
    expect(rpc.mock.calls.filter(([req]) => req.op === 'steerMessage')).toHaveLength(1)
    expect(rpc.mock.calls.filter(([req]) => req.recentOnly)).toHaveLength(1)
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('pairs unconfirmed steers one-to-one only with a fresh append to the same prompt', () => {
    const now = Date.now()
    const prompt: ChatMessage = { id: 'hermes_1', role: 'user', botId: baseBot.id, accountId: onlineAccount.id,
      text: 'First turn', createdAt: now - 2_000, delivery: 'sent' }
    const local: ChatMessage = { ...prompt, id: 'msg_pending', text: 'More', createdAt: now, hermesSteer: true,
      delivery: 'no-reply', error: HERMES_SUBMIT_UNCONFIRMED_TEXT }
    const remote: ChatMessage = { ...prompt, id: 'hermes_2', text: 'More', createdAt: now, hermesSteer: true }
    const merge = (history: ChatMessage[]) => mergeHydratedMessages(
      [prompt, local, { ...local, id: 'msg_next' }], history, undefined, true)
      .filter(row => row.delivery === 'no-reply').map(row => row.id)
    expect(merge([prompt, remote])).toEqual(['msg_next'])
    // A restarted background session can contain only the interrupted steer.
    const restored = (history: ChatMessage[]) => mergeHydratedMessages([local], history, undefined, true)
    expect(restored([prompt, remote])).toMatchObject([{ id: prompt.id }, { id: remote.id, delivery: 'sent' }])
    expect(restored([prompt, { ...remote, createdAt: now - 2_000 }])).toContainEqual(local)
    const other = { ...prompt, id: 'hermes_3', text: 'Another turn', createdAt: now }
    expect(restored([prompt, other, remote])).toContainEqual(local)
    const first = restored([prompt, other])
    expect(mergeHydratedMessages(first, [prompt, other, remote], undefined, true)).toContainEqual(local)
    expect(restored([remote])).toContainEqual(local)
    const delayed = { ...remote, createdAt: now + 200_000 }
    const future = { ...other, createdAt: now + 180_000 }
    expect(restored([future, delayed])).toContainEqual(local)
    expect(restored([{ ...prompt, createdAt: now - 3_600_000 }, future, delayed])).toContainEqual(local)
    expect(restored([{ ...prompt, createdAt: now - 3_600_000 }, other, remote]))
      .not.toContainEqual(local)
    const withId = (submissionId: string) => mergeHydratedMessages(
      [{ ...local, hermesSubmissionId: 'mine' }], [prompt, other, { ...remote, hermesSubmissionId: submissionId }], undefined, true)
    expect(withId('mine').map(row => row.id)).toEqual([prompt.id, other.id, remote.id])
    expect(withId('not-mine')).toContainEqual({ ...local, hermesSubmissionId: 'mine' })
    expect(merge([prompt, { ...remote, hermesSteer: undefined }])).toEqual(['msg_pending', 'msg_next'])
    expect(merge([prompt, { ...remote, createdAt: now - 1_500 }])).toEqual(['msg_pending', 'msg_next'])
    expect(merge([prompt, { ...prompt, id: 'hermes_3' }, remote])).toEqual(['msg_pending', 'msg_next'])
    expect(merge([{ ...prompt, id: 'hermes_3', text: 'Different' }, remote])).toEqual(['msg_pending', 'msg_next'])
  })

  it('uses original prompt identity for steers even after a reload changes transcript order', () => {
    const now = Date.now()
    const prompt: ChatMessage = { id: 'hermes_1', role: 'user', botId: baseBot.id, accountId: onlineAccount.id,
      text: 'First turn', createdAt: now - 2_000, delivery: 'sent' }
    const another = { ...prompt, id: 'hermes_3', text: 'Next turn', createdAt: now }
    const remote = { ...prompt, id: 'hermes_2', text: 'More', createdAt: now, hermesSteer: true }
    const pending = { ...remote, id: 'msg_pending', delivery: 'no-reply' as const, error: HERMES_SUBMIT_UNCONFIRMED_TEXT,
      hermesSteerPromptId: prompt.id }
    const read = (snapshot: ChatMessage[], history: ChatMessage[]) => mergeHydratedMessages(snapshot, history, undefined, true)
    const first = read([pending], [prompt, another])
    expect(read(first, [prompt, another, remote])).toContainEqual(pending)
    expect(read(first, [prompt, remote, another]).map(row => row.id)).toEqual([prompt.id, remote.id, another.id])
    const localPrompt = { ...prompt, id: 'msg_first' }
    const linked = { ...pending, hermesSteerPromptId: localPrompt.id }
    const paired = read([localPrompt, linked], [prompt])
    expect(read(paired, [prompt, remote]).map(row => row.id)).toEqual([prompt.id, remote.id])
    expect(read([linked], [prompt, remote])).toContainEqual(linked)
    const future = { ...prompt, createdAt: now + 180_000 }
    const delayed = { ...remote, createdAt: now + 200_000 }
    expect(read([localPrompt, linked], [future, delayed])).toContainEqual(linked)
    expect(read(read([localPrompt, linked], [future]), [future, delayed])).toContainEqual(linked)
  })

  it('keeps immediate steers in steer mode while the gateway is starting the original turn', async () => {
    vi.useFakeTimers()
    const first = deferred<SendReceipt>()
    const send = mockHermesSend(async () => { throw new Error('Unexpected new turn') }).mockReturnValueOnce(first.promise)
    const key = hermesModelTargetKey(onlineAccount.id, 'sess-1')
    let steers = 0
    let checks = 0
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'steerMessage') return ++steers === 1
        ? { ok: false, status: 409, code: 'steer-starting-wait' } : { ok: true, data: { applied: true } }
      if (op === 'sessionLiveStatus') return { ok: true, data: ++checks < 4 ? 'working' : 'idle' }
      return { ok: true, data: [] }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const original = store().sendMessage(baseBot.id, 'First turn')
    store().setTyping(baseBot.id, true)
    send.mock.calls[0]![0].onAccepted?.()
    const followup = store().sendMessage(baseBot.id, 'Immediate', undefined, false, 'steer')
    await vi.advanceTimersByTimeAsync(500)
    expect(steers).toBe(1)
    useHermesSessionActivity.getState().observeGatewayTurn(key, 'working', 'runtime')
    first.resolve({ messageId: 'first', acceptedAt: 1, sessionId: 'sess-1' })
    await original
    await vi.advanceTimersByTimeAsync(20_000)
    await followup
    expect(steers).toBe(2)
    expect(send).toHaveBeenCalledTimes(1)
    expect(store().messages[baseBot.id]?.at(-1)).toMatchObject({ text: 'Immediate', delivery: 'sent', hermesSteer: true })
  })

  it.each([
    'same-turn', 'legacy', 'other-turn', 'older', 'older-legacy', 'before-prompt', 'missing-parent', 'bot-relay',
    'repeated', 'legacy-other-turn', 'orphan-repeat', 'same-prompt'
  ])(
    'checks active steer history against the original turn without replaying uncertain matches (%s)', async mode => {
      vi.useFakeTimers()
      const first = deferred<SendReceipt>()
      const send = mockHermesSend(async () => { throw new Error('Unexpected replay') }).mockReturnValueOnce(first.promise)
      const now = Date.now()
      const samePrompt = mode === 'orphan-repeat' || mode === 'same-prompt'
      const prompt = { id: 'hermes_1', role: 'user', text: samePrompt ? 'Continue' : 'First turn', createdAt: now - 1_000 }
      const other = { ...prompt, id: 'hermes_2', text: 'Another turn', createdAt: now }
      const append = { id: 'hermes_3', role: 'user', text: 'Continue', createdAt: now, hermesSteer: true }
      const legacy = { ...append, hermesSteer: undefined }
      const rows = mode === 'other-turn' ? [prompt, other, append]
        : mode === 'older' ? [prompt, { ...append, createdAt: now - 1_500 }]
        : mode === 'older-legacy' ? [{ ...legacy, createdAt: now - 4_000 }, prompt]
        : mode === 'before-prompt' ? [legacy, { ...prompt, createdAt: now }]
        : mode === 'repeated' ? [prompt, { ...append, id: 'hermes_2' }, append]
        : mode === 'legacy-other-turn' ? [prompt, other, legacy]
        : mode === 'missing-parent' || mode === 'orphan-repeat' ? [append]
        : mode === 'bot-relay' ? [prompt, { ...legacy, botAuthor: { name: 'Other bot', handle: 'other' } }]
        : [prompt, mode === 'legacy' ? legacy : append]
      const rpc = vi.fn(async ({ op, recentOnly }: { op: string; recentOnly?: boolean }) => {
        if (op === 'steerMessage') return { ok: false, code: 'steer-unconfirmed' }
        if (op === 'getSessionMessages') return { ok: true, data: recentOnly ? rows : [prompt] }
        if (op === 'sessionLiveStatus') return { ok: true, data: 'idle' }
        return { ok: true, data: [] }
      })
      vi.stubGlobal('window', { electron: { hermes: { rpc } } })
      const original = store().sendMessage(baseBot.id, prompt.text)
      store().setTyping(baseBot.id, true)
      send.mock.calls[0]![0].onAccepted?.()
      if (mode === 'repeated') {
        const previous: ChatMessage = { ...append, id: 'msg_previous', botId: baseBot.id,
          accountId: onlineAccount.id, role: 'user', delivery: 'sent' }
        useBotStore.setState({ messages: { [baseBot.id]: [...store().messages[baseBot.id]!, previous] } })
      }
      const follow = store().sendMessage(baseBot.id, append.text, undefined, true)
      const steerId = store().messages[baseBot.id]!.at(-1)!.id
      await vi.advanceTimersByTimeAsync(100)
      store().setTyping(baseBot.id, false)
      first.resolve({ messageId: 'first', acceptedAt: 1, sessionId: 'sess-1' })
      await original
      await vi.advanceTimersByTimeAsync(2_000)
      await follow
      const confirmed = ['same-turn', 'legacy', 'repeated', 'same-prompt'].includes(mode)
      expect(store().messages[baseBot.id]!.find(row => row.id === steerId)).toMatchObject(confirmed
        ? { delivery: 'sent', error: undefined }
        : { delivery: 'no-reply', error: HERMES_SUBMIT_UNCONFIRMED_TEXT })
      expect(send).toHaveBeenCalledTimes(1)
      expect(rpc.mock.calls.filter(([req]) => req.op === 'steerMessage')).toHaveLength(1)
    }
  )

  it('7. network disconnect or history read failure during reconciliation ends with explicit failed delivery, never uncertain text', async () => {
    vi.useFakeTimers()
    const first = deferred<SendReceipt>()
    const send = mockHermesSend(async req => ({ messageId: `sent-${req.text}`, acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(first.promise)
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'steerMessage') return { ok: false, code: 'steer-unconfirmed' }
      if (op === 'getSessionMessages') return { ok: false, status: 503, message: 'Gateway unreachable' }
      return { ok: false, status: 503, message: 'Gateway unreachable' }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const original = store().sendMessage(baseBot.id, 'First turn')
    store().setTyping(baseBot.id, true)
    send.mock.calls[0]![0].onAccepted?.()

    const followup = store().sendMessage(baseBot.id, 'History failed', undefined, true)
    await vi.advanceTimersByTimeAsync(1_000)
    await followup

    const msg = store().messages[baseBot.id]?.find(m => m.text === 'History failed')
    expect(msg).toMatchObject({ delivery: 'failed', error: '追加发送失败，请重试' })
    expect(msg?.error).not.toBe(HERMES_STEER_UNCONFIRMED_TEXT)

    store().setTyping(baseBot.id, false)
    first.resolve({ messageId: 'first-done', acceptedAt: 1, sessionId: 'sess-1' })
    await original
  })

  it.each(['unsupported', 'rejected'])('stops polling after consecutive %s status checks for an external steer', async failure => {
    vi.useFakeTimers()
    const send = vi.spyOn(hermesAdapter, 'sendMessage').mockRejectedValue(new Error('unexpected new turn'))
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'steerMessage') return { ok: false, code: 'steer-unconfirmed' }
      if (op === 'getSessionMessages') return { ok: true, data: [] }
      if (failure === 'rejected') throw new Error('gateway unavailable')
      return { ok: true, data: 'unsupported' }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const pending = store().sendMessage(baseBot.id, 'External follow-up', undefined, true, 'steer-only')
    await vi.advanceTimersByTimeAsync(100)
    expect(store().messages[baseBot.id]?.[0]?.delivery).toBe('sending')
    await vi.advanceTimersByTimeAsync(10_000)
    expect(store().messages[baseBot.id]).toMatchObject([
      { text: 'External follow-up', delivery: 'failed', hermesSteer: true, error: '追加发送失败，请重试' }
    ])
    await pending
    expect(rpc.mock.calls[0]?.[0]).toMatchObject({ op: 'steerMessage', externalTurn: true, sessionId: 'sess-1' })
    expect(rpc.mock.calls.map(([req]) => req.op)).toEqual([
      'steerMessage', 'getSessionMessages', 'sessionLiveStatus', 'getSessionMessages', 'sessionLiveStatus'
    ])
    expect(send).not.toHaveBeenCalled()
  })

  it.each(['working', 'waiting', 'idle'])('a valid %s check resets status failures and later history can confirm the steer', async status => {
    vi.useFakeTimers()
    const send = vi.spyOn(hermesAdapter, 'sendMessage').mockRejectedValue(new Error('unexpected new turn'))
    const text = 'Confirmed after recovery'
    let statusReads = 0
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'steerMessage') return { ok: false, code: 'steer-unconfirmed' }
      if (op === 'sessionLiveStatus') {
        statusReads++
        return statusReads === 2 ? { ok: true, data: status } : { ok: false, status: 503 }
      }
      return { ok: true, data: statusReads < 3 ? [] : [{ id: 'hermes_1', role: 'user', text, createdAt: Date.now() }] }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const pending = store().sendMessage(baseBot.id, text, undefined, true, 'steer-only')
    await vi.advanceTimersByTimeAsync(2_000)
    expect(store().messages[baseBot.id]).toMatchObject([{ text, delivery: 'sent' }])
    await pending
    expect(statusReads).toBe(3)
    expect(rpc.mock.calls.filter(([req]) => req.op === 'steerMessage')).toHaveLength(1)
    expect(send).not.toHaveBeenCalled()
  })

  it('8. legacy persisted bubbles with HERMES_STEER_UNCONFIRMED_TEXT never render uncertain/duplicate-retry warnings', () => {
    const legacyBubble: ChatMessage = {
      id: 'legacy-1',
      botId: baseBot.id,
      accountId: onlineAccount.id,
      role: 'user',
      text: 'Old steer bubble',
      createdAt: 100,
      delivery: 'no-reply',
      error: HERMES_STEER_UNCONFIRMED_TEXT
    }

    expect(deliveryForDisplay(legacyBubble)).toBe('failed')

    const html = renderToStaticMarkup(createElement(MessageBubble, {
      message: legacyBubble,
      isFirstInRun: true,
      isLastInRun: true,
      onRetry: vi.fn()
    }))
    expect(html).not.toContain(HERMES_STEER_UNCONFIRMED_TEXT)
    expect(html).not.toContain('网关未确认这条追加消息是否送达')
    expect(html).not.toContain('重试可能重复发送')
    expect(html).not.toContain(t('Retry may send a duplicate'))
    expect(html).toContain('消息未送达')
    expect(html).toContain(`> ${t('Retry')}</button>`)

    const sanitized = sanitizePersisted({ messages: { [baseBot.id]: [legacyBubble] } })
    expect(sanitized.messages?.[baseBot.id]?.[0]).toMatchObject({
      delivery: 'failed',
      error: '消息未送达'
    })
  })

  it('9. does not misjudge substring suffix ("请不要继续" vs "继续") as delivered and resends once after turn becomes idle', async () => {
    vi.useFakeTimers()
    const first = deferred<SendReceipt>()
    const send = mockHermesSend(async req => ({ messageId: `sent-${req.text}`, acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(first.promise)
    let turnDone = false
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'steerMessage') return { ok: false, code: 'steer-unconfirmed' }
      if (op === 'getSessionMessages') {
        return {
          ok: true,
          data: [{ id: 'hermes_1', role: 'user', text: '请不要继续', createdAt: 1_000 }]
        }
      }
      if (op === 'sessionLiveStatus') return { ok: true, data: turnDone ? 'idle' : 'working' }
      return { ok: true, data: [] }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const original = store().sendMessage(baseBot.id, '请不要继续')
    store().setTyping(baseBot.id, true)
    send.mock.calls[0]![0].onAccepted?.()

    const followup = store().sendMessage(baseBot.id, '继续', undefined, true)
    await vi.advanceTimersByTimeAsync(400)

    // Must still be reconciling (not misjudged as delivered against "请不要继续").
    expect(store().messages[baseBot.id]?.find(m => m.text === '继续')).toMatchObject({
      delivery: 'sending',
      error: undefined
    })
    expect(send).toHaveBeenCalledTimes(1)

    turnDone = true
    store().setTyping(baseBot.id, false)
    first.resolve({ messageId: 'first-done', acceptedAt: 1, sessionId: 'sess-1' })
    await original
    await vi.advanceTimersByTimeAsync(1_200)
    await followup

    expect(send.mock.calls.map(([req]) => req.text)).toEqual(['请不要继续', '继续'])
    expect(store().messages[baseBot.id]?.find(m => m.text === '继续'))
      .toMatchObject({ delivery: 'sent', hermesSteer: undefined, error: undefined })
  })

  it('10. excludes unconfirmed sending steers from baseline so concurrent same-text steers do not pollute each other', async () => {
    vi.useFakeTimers()
    const first = deferred<SendReceipt>()
    const send = mockHermesSend(async req => ({ messageId: `sent-${req.text}`, acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(first.promise)
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'steerMessage') return { ok: false, code: 'steer-unconfirmed' }
      if (op === 'getSessionMessages') {
        return {
          ok: true,
          data: [
            { id: 'hermes_1', role: 'user', text: '主任务', createdAt: 1_000 },
            { id: 'hermes_2', role: 'user', text: '继续', createdAt: 2_000 }
          ]
        }
      }
      return { ok: true, data: 'working' }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    // Pre-seed remote history + an earlier still-sending unconfirmed steer with identical text "继续".
    useBotStore.setState({
      messages: {
        [baseBot.id]: [
          { id: 'hermes_1', botId: baseBot.id, accountId: onlineAccount.id, role: 'user', text: '主任务', createdAt: 1_000, delivery: 'sent' },
          { id: 'local-sending-steer', botId: baseBot.id, accountId: onlineAccount.id, role: 'user', text: '继续', createdAt: 1_500, delivery: 'sending', hermesSteer: true }
        ]
      }
    })

    const original = store().sendMessage(baseBot.id, '当前任务')
    store().setTyping(baseBot.id, true)
    send.mock.calls[0]![0].onAccepted?.()

    const secondSteer = store().sendMessage(baseBot.id, '继续', undefined, false)
    await vi.advanceTimersByTimeAsync(100)
    await secondSteer

    store().setTyping(baseBot.id, false)
    first.resolve({ messageId: 'first-done', acceptedAt: 1, sessionId: 'sess-1' })
    await original

    // Because local-sending-steer was excluded from baseline, hermes_2 ("继续") after hermes_1 is recognized as delivered.
    expect(send.mock.calls.map(([req]) => req.text)).toEqual(['当前任务'])
    const latestSteer = store().messages[baseBot.id]?.filter(m => m.text === '继续').at(-1)
    expect(latestSteer).toMatchObject({ delivery: 'sent', error: undefined })
  })

  it('11. aligns long-session baseline to recentOnly window so truncated history recognizes delivered follow-up without resending', async () => {
    vi.useFakeTimers()
    // Build 40 local confirmed messages containing 4 older "继续" prompts (indices 5, 15, 25, 35).
    const longHistory: ChatMessage[] = Array.from({ length: 40 }, (_, idx) => {
      const n = idx + 1
      const isUser = n % 2 === 1
      const text = isUser && [5, 15, 25, 35].includes(n) ? '继续' : `msg-${n}`
      return {
        id: `local_hist_${n}`,
        botId: baseBot.id,
        accountId: onlineAccount.id,
        role: isUser ? 'user' : 'bot',
        text,
        createdAt: n * 10_000,
        ...(isUser ? { delivery: 'sent' as const } : {})
      }
    })
    useBotStore.setState({ messages: { [baseBot.id]: longHistory } })

    const first = deferred<SendReceipt>()
    const send = mockHermesSend(async req => ({ messageId: `sent-${req.text}`, acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(first.promise)
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'steerMessage') return { ok: false, code: 'steer-unconfirmed' }
      if (op === 'getSessionMessages') {
        // recentOnly returns only the last 10 messages (timestamps 330_000..420_000):
        // 1 older "继续" at 350_000 + 1 newly delivered "继续" at 420_000.
        return {
          ok: true,
          data: [
            { id: 'hermes_33', role: 'user', text: 'msg-33', createdAt: 330_000 },
            { id: 'hermes_34', role: 'assistant', text: 'msg-34', createdAt: 340_000 },
            { id: 'hermes_35', role: 'user', text: '继续', createdAt: 350_000 },
            { id: 'hermes_36', role: 'assistant', text: 'msg-36', createdAt: 360_000 },
            { id: 'hermes_37', role: 'user', text: 'msg-37', createdAt: 370_000 },
            { id: 'hermes_38', role: 'assistant', text: 'msg-38', createdAt: 380_000 },
            { id: 'hermes_39', role: 'user', text: 'msg-39', createdAt: 390_000 },
            { id: 'hermes_40', role: 'assistant', text: 'msg-40', createdAt: 400_000 },
            { id: 'hermes_41', role: 'user', text: '长会话主任务', createdAt: 410_000 },
            { id: 'hermes_42', role: 'user', text: '继续', createdAt: 420_000 }
          ]
        }
      }
      return { ok: true, data: 'working' }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const original = store().sendMessage(baseBot.id, '长会话主任务')
    store().setTyping(baseBot.id, true)
    send.mock.calls[0]![0].onAccepted?.()

    const followup = store().sendMessage(baseBot.id, '继续', undefined, true)
    await vi.advanceTimersByTimeAsync(100)
    await followup

    store().setTyping(baseBot.id, false)
    first.resolve({ messageId: 'first-done', acceptedAt: 1, sessionId: 'sess-1' })
    await original

    // Recognized as delivered within the 10-message recentOnly window; never resent.
    expect(send.mock.calls.map(([req]) => req.text)).toEqual(['长会话主任务'])
    expect(store().messages[baseBot.id]?.filter(m => m.text === '继续').at(-1))
      .toMatchObject({ delivery: 'sent', error: undefined })
  })

  it('12. fails explicitly without blind resend when verifySessionId is unavailable (draft session)', async () => {
    vi.useFakeTimers()
    useBotStore.setState(state => ({
      bots: state.bots.map(b => b.id === baseBot.id ? { ...b, activeSessionId: 'draft_unsaved' } : b)
    }))
    const first = deferred<SendReceipt>()
    const send = mockHermesSend(async req => ({ messageId: `sent-${req.text}`, acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(first.promise)
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'steerMessage') return { ok: false, code: 'steer-unconfirmed' }
      return { ok: true, data: 'idle' }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const original = store().sendMessage(baseBot.id, 'Draft first')
    store().setTyping(baseBot.id, true)
    send.mock.calls[0]![0].onAccepted?.()

    const followup = store().sendMessage(baseBot.id, 'Draft steer', undefined, true)
    await vi.advanceTimersByTimeAsync(100)
    await followup

    store().setTyping(baseBot.id, false)
    first.resolve({ messageId: 'first-done', acceptedAt: 1, sessionId: 'sess-1' })
    await original

    expect(send.mock.calls.map(([req]) => req.text)).toEqual(['Draft first'])
    const msg = store().messages[baseBot.id]?.find(m => m.text === 'Draft steer')
    expect(msg).toMatchObject({ delivery: 'failed', error: '追加发送失败，请重试' })
    expect(msg?.error).not.toBe(HERMES_STEER_UNCONFIRMED_TEXT)
  })

  it('13. waitForGateway immediately re-checks sessionLiveStatus on steer-fallback-queue without a 5s delay', async () => {
    vi.useFakeTimers()
    useHermesSessionActivity.getState().observeGatewayTurn(
      hermesModelTargetKey(onlineAccount.id, baseBot.activeSessionId),
      'working'
    )
    const send = mockHermesSend(async req => ({ messageId: `sent-${req.text}`, acceptedAt: 1, sessionId: req.sessionId }))
    let statusReads = 0
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'sessionLiveStatus') {
        statusReads += 1
        // First read reports working (triggers external steer); immediate re-check reports idle.
        return { ok: true, data: statusReads === 1 ? 'working' : 'idle' }
      }
      if (op === 'steerMessage') return { ok: false, code: 'steer-not-applied', message: '本轮未接收' }
      return { ok: true, data: [] }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const followup = store().sendMessage(baseBot.id, 'Quick fallback', undefined, true)
    // Advance far less than HERMES_QUEUE_STATUS_INTERVAL (5000ms).
    await vi.advanceTimersByTimeAsync(100)
    await followup

    expect(statusReads).toBe(2)
    expect(send.mock.calls.map(([req]) => req.text)).toEqual(['Quick fallback'])
    expect(store().messages[baseBot.id]?.find(m => m.text === 'Quick fallback'))
      .toMatchObject({ delivery: 'sent', error: undefined })
  })

  it.each(['empty-local', 'stale-local-turn'] as const)(
    '14. externalSteer confirms modern hermesSteer rows (%s) without binding stale local turn prompt',
    async localKind => {
      vi.useFakeTimers()
      const now = Date.now()
      if (localKind === 'stale-local-turn') {
        useBotStore.setState({
          messages: {
            [baseBot.id]: [
              { id: 'hermes_1', botId: baseBot.id, accountId: onlineAccount.id, role: 'user', text: 'Old turn', createdAt: now - 60_000, delivery: 'sent' },
              { id: 'hermes_2', botId: baseBot.id, accountId: onlineAccount.id, role: 'bot', text: 'Old reply', createdAt: now - 55_000 }
            ]
          }
        })
      }
      const send = vi.spyOn(hermesAdapter, 'sendMessage').mockRejectedValue(new Error('unexpected new turn'))
      const rpc = vi.fn(async ({ op }: { op: string }) => {
        if (op === 'steerMessage') return { ok: false, code: 'steer-unconfirmed' }
        if (op === 'getSessionMessages') {
          return {
            ok: true,
            data: [
              ...(localKind === 'stale-local-turn'
                ? [
                  { id: 'hermes_1', role: 'user', text: 'Old turn', createdAt: now - 60_000 },
                  { id: 'hermes_2', role: 'assistant', text: 'Old reply', createdAt: now - 55_000 }
                ]
                : []),
              { id: 'hermes_3', role: 'user', text: 'External prompt', createdAt: now - 2_000 },
              { id: 'hermes_4', role: 'user', text: 'External follow-up', hermesSteer: true, createdAt: now }
            ]
          }
        }
        return { ok: true, data: 'working' }
      })
      vi.stubGlobal('window', { electron: { hermes: { rpc } } })

      const pending = store().sendMessage(baseBot.id, 'External follow-up', undefined, true, 'steer-only')
      await vi.advanceTimersByTimeAsync(100)
      await pending

      expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'steerMessage', externalTurn: true }))
      expect(send).not.toHaveBeenCalled()
      expect(store().messages[baseBot.id]?.find(m => m.text === 'External follow-up'))
        .toMatchObject({ delivery: 'sent', error: undefined })
    }
  )

  it('15. externalSteer never binds an old local prompt as hermesSteerPromptId and rejects stale/relayed matches', async () => {
    vi.useFakeTimers()
    const now = Date.now()
    useBotStore.setState({
      messages: {
        [baseBot.id]: [
          { id: 'hermes_1', botId: baseBot.id, accountId: onlineAccount.id, role: 'user', text: 'Old turn', createdAt: now - 60_000, delivery: 'sent' },
          { id: 'hermes_2', botId: baseBot.id, accountId: onlineAccount.id, role: 'bot', text: 'Old reply', createdAt: now - 55_000 }
        ]
      }
    })
    const send = vi.spyOn(hermesAdapter, 'sendMessage').mockRejectedValue(new Error('unexpected new turn'))
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'steerMessage') return { ok: false, code: 'steer-unconfirmed' }
      if (op === 'getSessionMessages') {
        return {
          ok: true,
          data: [
            { id: 'hermes_1', role: 'user', text: 'Old turn', createdAt: now - 60_000 },
            { id: 'hermes_2', role: 'assistant', text: 'Old reply', createdAt: now - 55_000 },
            { id: 'hermes_3', role: 'user', text: 'External prompt', createdAt: now - 15_000 },
            // Stale timestamp older than sentSecond -> must not confirm as delivered.
            { id: 'hermes_4', role: 'user', text: 'External follow-up', hermesSteer: true, createdAt: now - 10_000 }
          ]
        }
      }
      return { ok: true, data: 'working' }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const pending = store().sendMessage(baseBot.id, 'External follow-up', undefined, true, 'steer-only')
    await vi.advanceTimersByTimeAsync(100)
    await pending

    expect(send).not.toHaveBeenCalled()
    const row = store().messages[baseBot.id]?.find(m => m.text === 'External follow-up')
    expect(row).toMatchObject({ delivery: 'no-reply', error: HERMES_SUBMIT_UNCONFIRMED_TEXT })
    expect(row?.hermesSteerPromptId).toBeUndefined()
  })

  it.each([
    { anchored: true, outcome: 'delivered' as const },
    { anchored: false, outcome: 'delivered' as const },
    { anchored: true, outcome: 'fallback-queue' as const },
    { anchored: false, outcome: 'fallback-queue' as const }
  ])('16. consecutive same-text steer with unhydrated prior steer waits instead of false ambiguous (anchored=$anchored, outcome=$outcome)', async ({ anchored, outcome }) => {
    vi.useFakeTimers()
    const now = Date.now()
    if (anchored) {
      useBotStore.setState({
        messages: {
          [baseBot.id]: [
            { id: 'hermes_0', botId: baseBot.id, accountId: onlineAccount.id, role: 'user', text: 'Earlier', createdAt: now - 10_000, delivery: 'sent' }
          ]
        }
      })
    }
    const first = deferred<SendReceipt>()
    const send = mockHermesSend(async req => ({ messageId: `sent-${req.text}`, acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(first.promise)
    let polls = 0
    let turnDone = false
    const rpc = vi.fn(async ({ op, recentOnly }: { op: string; recentOnly?: boolean }) => {
      if (op === 'steerMessage') return { ok: false, code: 'steer-unconfirmed' }
      if (op === 'getSessionMessages') {
        if (recentOnly) polls += 1
        const baseRows = [
          ...(anchored ? [{ id: 'hermes_0', role: 'user', text: 'Earlier', createdAt: now - 10_000 }] : []),
          { id: 'hermes_1', role: 'user', text: 'Main task', createdAt: now - 1_000 },
          { id: 'hermes_2', role: 'user', text: '继续', hermesSteer: true, createdAt: now }
        ]
        if (outcome === 'delivered' && polls >= 2) {
          baseRows.push({ id: 'hermes_3', role: 'user', text: '继续', hermesSteer: true, createdAt: now + 200 })
        }
        return { ok: true, data: baseRows }
      }
      if (op === 'sessionLiveStatus') return { ok: true, data: turnDone ? 'idle' : 'working' }
      return { ok: true, data: [] }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const original = store().sendMessage(baseBot.id, 'Main task')
    store().setTyping(baseBot.id, true)
    send.mock.calls[0]![0].onAccepted?.()

    // First same-text steer is already sent locally, still holding a local msg_* ID.
    const priorSteer: ChatMessage = {
      id: 'msg_prior_steer',
      botId: baseBot.id,
      accountId: onlineAccount.id,
      role: 'user',
      text: '继续',
      createdAt: now,
      delivery: 'sent',
      hermesSteer: true
    }
    useBotStore.setState({ messages: { [baseBot.id]: [...store().messages[baseBot.id]!, priorSteer] } })

    const secondSteer = store().sendMessage(baseBot.id, '继续', undefined, true)
    const secondId = store().messages[baseBot.id]!.at(-1)!.id
    // After first poll, server only has hermes_2 (the first steer). Must stay 'sending', NOT abort as 'no-reply'.
    await vi.advanceTimersByTimeAsync(100)
    expect(polls).toBe(1)
    expect(store().messages[baseBot.id]?.find(m => m.id === secondId))
      .toMatchObject({ delivery: 'sending', error: undefined })

    if (outcome === 'delivered') {
      await vi.advanceTimersByTimeAsync(500)
      await secondSteer
      store().setTyping(baseBot.id, false)
      first.resolve({ messageId: 'first-done', acceptedAt: 1, sessionId: 'sess-1' })
      await original
      expect(send.mock.calls.map(([req]) => req.text)).toEqual(['Main task'])
      expect(store().messages[baseBot.id]?.find(m => m.id === secondId || m.renderKey === secondId))
        .toMatchObject({ delivery: 'sent', error: undefined })
    } else {
      turnDone = true
      store().setTyping(baseBot.id, false)
      first.resolve({ messageId: 'first-done', acceptedAt: 1, sessionId: 'sess-1' })
      await original
      await vi.advanceTimersByTimeAsync(1_500)
      await secondSteer
      expect(send.mock.calls.map(([req]) => req.text)).toEqual(['Main task', '继续'])
      expect(store().messages[baseBot.id]?.find(m => m.id === secondId))
        .toMatchObject({ delivery: 'sent', hermesSteer: undefined, error: undefined })
    }
  })

  it('17. legacy steer prefers exact prompt ID and otherwise matches the nearest preceding prompt text', async () => {
    vi.useFakeTimers()
    const now = Date.now()
    // Case A: local prompt has msg_* ID and text matches an earlier turn too; nearest preceding prompt wins.
    const firstA = deferred<SendReceipt>()
    const sendA = mockHermesSend(async req => ({ messageId: `sent-${req.text}`, acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(firstA.promise)
    const rpcA = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'steerMessage') return { ok: false, code: 'steer-unconfirmed' }
      if (op === 'getSessionMessages') {
        return {
          ok: true,
          data: [
            { id: 'hermes_1', role: 'user', text: 'Same prompt', createdAt: now - 30_000 },
            { id: 'hermes_2', role: 'user', text: 'Intervening turn', createdAt: now - 20_000 },
            { id: 'hermes_3', role: 'user', text: 'Same prompt', createdAt: now - 1_000 },
            { id: 'hermes_4', role: 'user', text: 'Legacy append', createdAt: now }
          ]
        }
      }
      return { ok: true, data: 'working' }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc: rpcA } } })

    const origA = store().sendMessage(baseBot.id, 'Same prompt')
    store().setTyping(baseBot.id, true)
    sendA.mock.calls[0]![0].onAccepted?.()
    const steerA = store().sendMessage(baseBot.id, 'Legacy append', undefined, true)
    await vi.advanceTimersByTimeAsync(100)
    await steerA
    store().setTyping(baseBot.id, false)
    firstA.resolve({ messageId: 'done-a', acceptedAt: 1, sessionId: 'sess-1' })
    await origA
    expect(store().messages[baseBot.id]?.find(m => m.text === 'Legacy append'))
      .toMatchObject({ delivery: 'sent', error: undefined })

    // Case B: local prompt already has exact hermes_1 ID; must not falsely match a later same-text hermes_3.
    sendA.mockRestore()
    useBotStore.setState({
      messages: {
        [baseBot.id]: [
          { id: 'hermes_1', botId: baseBot.id, accountId: onlineAccount.id, role: 'user', text: 'Same prompt', createdAt: now - 30_000, delivery: 'sent' }
        ]
      }
    })
    const firstB = deferred<SendReceipt>()
    const sendB = mockHermesSend(async req => ({ messageId: `sent-${req.text}`, acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(firstB.promise)
    const rpcB = vi.fn(async ({ op, recentOnly }: { op: string; recentOnly?: boolean }) => {
      if (op === 'steerMessage') return { ok: false, code: 'steer-unconfirmed' }
      if (op === 'getSessionMessages') {
        return {
          ok: true,
          data: recentOnly
            ? [
              { id: 'hermes_1', role: 'user', text: 'Same prompt', createdAt: now - 30_000 },
              { id: 'hermes_2', role: 'user', text: 'Intervening turn', createdAt: now - 20_000 },
              { id: 'hermes_3', role: 'user', text: 'Same prompt', createdAt: now - 1_000 },
              { id: 'hermes_4', role: 'user', text: 'Legacy append B', createdAt: now }
            ]
            : [{ id: 'hermes_1', role: 'user', text: 'Same prompt', createdAt: now - 30_000 }]
        }
      }
      return { ok: true, data: 'working' }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc: rpcB } } })

    const origB = store().sendMessage(baseBot.id, 'Same prompt')
    store().setTyping(baseBot.id, true)
    sendB.mock.calls[0]![0].onAccepted?.()
    // Hydrate the active prompt so steerBaseline.turn[0].id is exact 'hermes_1'.
    useBotStore.setState({
      messages: {
        [baseBot.id]: [
          { id: 'hermes_1', botId: baseBot.id, accountId: onlineAccount.id, role: 'user', text: 'Same prompt', createdAt: now - 30_000, delivery: 'accepted' }
        ]
      }
    })
    const steerB = store().sendMessage(baseBot.id, 'Legacy append B', undefined, false)
    await vi.advanceTimersByTimeAsync(100)
    await steerB
    store().setTyping(baseBot.id, false)
    firstB.resolve({ messageId: 'done-b', acceptedAt: 1, sessionId: 'sess-1' })
    await origB
    expect(store().messages[baseBot.id]?.find(m => m.text === 'Legacy append B'))
      .toMatchObject({ delivery: 'no-reply', error: HERMES_SUBMIT_UNCONFIRMED_TEXT })
  })

  it('18. tolerates small server-ahead clock skew when pairing an unconfirmed steer with its paired local prompt', () => {
    const now = Date.now()
    const localPrompt: ChatMessage = {
      id: 'msg_first',
      role: 'user',
      botId: baseBot.id,
      accountId: onlineAccount.id,
      text: 'First turn',
      createdAt: now - 500,
      delivery: 'sent'
    }
    const pendingSteer: ChatMessage = {
      id: 'msg_steer',
      role: 'user',
      botId: baseBot.id,
      accountId: onlineAccount.id,
      text: 'More',
      createdAt: now,
      hermesSteer: true,
      hermesSteerPromptId: localPrompt.id,
      delivery: 'no-reply',
      error: HERMES_SUBMIT_UNCONFIRMED_TEXT
    }
    // Server clock is 2s ahead of local clock.
    const remotePrompt: ChatMessage = { ...localPrompt, id: 'hermes_1', createdAt: now + 2_000 }
    const remoteSteer: ChatMessage = {
      id: 'hermes_2',
      role: 'user',
      botId: baseBot.id,
      accountId: onlineAccount.id,
      text: 'More',
      createdAt: now + 2_500,
      hermesSteer: true,
      delivery: 'sent'
    }
    const merged = mergeHydratedMessages([localPrompt, pendingSteer], [remotePrompt, remoteSteer], undefined, true)
    expect(merged.map(row => row.id)).toEqual(['hermes_1', 'hermes_2'])
    expect(merged[1]).toMatchObject({ renderKey: 'msg_steer', delivery: 'sent', error: undefined })

    // Also works when prompt was hydrated in a previous merge (renderKey === localPrompt.id).
    const hydratedFirst = mergeHydratedMessages([localPrompt, pendingSteer], [remotePrompt], undefined, true)
    const mergedSecond = mergeHydratedMessages(hydratedFirst, [remotePrompt, remoteSteer], undefined, true)
    expect(mergedSecond.map(row => row.id)).toEqual(['hermes_1', 'hermes_2'])
    expect(mergedSecond[1]).toMatchObject({ renderKey: 'msg_steer', delivery: 'sent', error: undefined })
  })
})
