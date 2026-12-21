import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import type { HermesTurnEvent } from '@adapters/hermes/events'
import type { AdapterEvent, SendReceipt } from '@adapters/types'
import { downloadHermesSession } from '@/services/hermesSessionExport'
import { syncHermesProfiles } from '@/services/hermesProfiles'
import { startAdapterBridge } from '@/services/adapterBridge'
import { clearHermesChatImageCache } from '@/hooks/useHermesChatImage'
import { selectBotLastMessageMeta, sidebarBotOrder } from '@/lib/selectors'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { flushWorkspacePersistence, useBotStore } from './botStore'
import { hermesConversationScope, usePrefsStore } from './prefsStore'
import { mergeHydratedMessages, mergeReplyDelta } from './historyNormalizers'
import { REPLY_BUSY_LIMIT_MS } from './replyWatchdog'
import { flushAuxStorage } from './safeAuxStorage'
import { useHermesSessionDetails } from './hermesSessionDetails'
import { useHermesSubagentProgress } from './hermesSubagentProgress'
import { useHermesSessionActivity } from './hermesSessionActivity'
import { useHermesApprovalNotices } from './hermesApprovalNotices'
import { invalidateHermesLogin } from './hermesLogin'

const acc = (id: string, status: BotAccount['status'] = 'online'): BotAccount => ({
  id,
  platformId: 'hermes',
  displayName: id,
  handle: 'http://127.0.0.1:8642',
  status
})

const makeBot = (id: string, accountId: string, sessionId = 's1', extra: Partial<Bot> = {}): Bot => ({
  id,
  name: id,
  emoji: '🤖',
  description: '',
  platformId: 'hermes',
  groupId: 'g1',
  accountIds: [accountId],
  activeAccountId: accountId,
  activeSessionId: sessionId,
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0,
  hermesFace: {
    profile: 'default',
    group: 'grp',
    title: id,
    shape: 'round',
    color: 'ink',
    animated: false
  },
  ...extra
})

const msg = (id: string, over: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  botId: 'b1',
  accountId: 'acc1',
  role: 'user',
  text: id,
  createdAt: 1000,
  delivery: 'sent',
  ...over
})

describe('architecture bugfixes and 10x performance optimizations', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    useBotStore.setState({
      groups: [{ id: 'g1', name: 'Workspace' }],
      bots: [],
      accounts: {},
      messages: {},
      botLastMessageMeta: {},
      inactiveFailedMessages: {},
      inactiveInterrupted: {},
      hermesReplies: {},
      typing: {},
      activity: {},
      deletedHermesSessions: new Map(),
      selectedBotId: null
    })
  })

  afterEach(() => {
    flushWorkspacePersistence()
    flushAuxStorage()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('cancels old-account bursts/queues on setActiveAccount and unblocks sibling bots', async () => {
    let resolveFirst!: (r: SendReceipt) => void
    const firstSend = new Promise<SendReceipt>((r) => { resolveFirst = r })
    const sentTexts: string[] = []
    vi.spyOn(hermesAdapter, 'sendMessage').mockImplementation((req) => {
      sentTexts.push(req.text)
      if (req.text === 'sibling-first') return firstSend
      return Promise.resolve({ messageId: 'ok-' + req.text, acceptedAt: 1, sessionId: req.sessionId })
    })

    const b1 = makeBot('b1', 'acc1', 's1', { accountIds: ['acc1', 'acc2'] })
    const sibling = makeBot('b2', 'acc1', 's2')
    useBotStore.setState({
      bots: [b1, sibling],
      accounts: { acc1: acc('acc1'), acc2: acc('acc2') },
      selectedBotId: 'b1'
    })

    const p1 = useBotStore.getState().sendMessage('b2', 'sibling-first')
    const p2 = useBotStore.getState().sendMessage('b1', 'b1-queued')
    const p3 = useBotStore.getState().sendMessage('b2', 'sibling-queued')

    // Switch b1 from acc1 to acc2 while b1-queued is still queued on acc1
    useBotStore.getState().setActiveAccount('b1', 'acc2')

    // Archived failed message for b1's old (acc1, s1) scope
    const oldScope = hermesConversationScope(b1)
    expect(useBotStore.getState().inactiveFailedMessages[oldScope]?.map(m => m.text)).toEqual(['b1-queued'])

    // Settle sibling-first; sibling-queued must proceed without sending b1-queued
    resolveFirst({ messageId: 'ok-1', acceptedAt: 1, sessionId: 's2' })
    await Promise.all([p1, p2, p3])
    expect(sentTexts).toEqual(['sibling-first', 'sibling-queued'])
  })

  it('rejects deleted session events in adapterBridge, receiveMessage, and applyMessageDelta, and unblocks sibling queue on delete', async () => {
    let listener: ((event: AdapterEvent) => void) | undefined
    vi.spyOn(hermesAdapter, 'subscribe').mockImplementation((cb) => {
      listener = cb
      return () => {}
    })
    let rejectDeleted!: (err: Error) => void
    const deletedSendPromise = new Promise<SendReceipt>((_, rej) => { rejectDeleted = rej })
    const sent: string[] = []
    vi.spyOn(hermesAdapter, 'sendMessage').mockImplementation((req) => {
      sent.push(req.text)
      if (req.text === 'deleted-session-msg') return deletedSendPromise
      return Promise.resolve({ messageId: 'ok', acceptedAt: 1, sessionId: req.sessionId })
    })

    const b1 = makeBot('b1', 'acc1', 's-del')
    const b2 = makeBot('b2', 'acc1', 's-keep')
    useBotStore.setState({
      bots: [b1, b2],
      accounts: { acc1: acc('acc1') },
      selectedBotId: 'b2'
    })

    const stop = startAdapterBridge()
    try {
      const pDel = useBotStore.getState().sendMessage('b1', 'deleted-session-msg')
      const pKeep = useBotStore.getState().sendMessage('b2', 'sibling-after-delete')

      // Delete s-del while its send is in-flight; sibling b2 must immediately wake & send without 30s block
      useBotStore.getState().clearHermesSessionCache('acc1', 's-del')
      await pKeep
      expect(sent).toEqual(['deleted-session-msg', 'sibling-after-delete'])

      // Late stream delta and message for deleted session must be rejected cleanly
      listener?.({
        type: 'message_delta',
        messageId: 'ghost-delta',
        conversationId: 'b1',
        accountId: 'acc1',
        sessionId: 's-del',
        text: 'ghost stream'
      })
      listener?.({
        type: 'message',
        message: {
          id: 'ghost-msg',
          conversationId: 'b1',
          accountId: 'acc1',
          sessionId: 's-del',
          text: 'ghost reply',
          createdAt: Date.now()
        }
      })
      useBotStore.getState().applyMessageDelta('direct-ghost', 'b1', 'acc1', 'direct', undefined, undefined, 's-del')
      expect(useBotStore.getState().messages.b1).toBeUndefined()
      expect(useBotStore.getState().hermesReplies[hermesConversationScope(b1)]).toBeUndefined()

      rejectDeleted(new Error('late error'))
      await pDel
      expect(useBotStore.getState().inactiveFailedMessages[hermesConversationScope(b1)]).toBeUndefined()
    } finally {
      stop()
    }
  })

  it('does not trigger replyWatchdog false no-reply on an idle bot sharing an account with a busy bot', async () => {
    vi.useFakeTimers()
    let listener: ((event: AdapterEvent) => void) | undefined
    vi.spyOn(hermesAdapter, 'subscribe').mockImplementation((cb) => {
      listener = cb
      return () => {}
    })
    const busyBot = makeBot('busy-bot', 'shared-acc', 's-busy')
    const idleBot = makeBot('idle-bot', 'shared-acc', 's-idle')
    useBotStore.setState({
      bots: [busyBot, idleBot],
      accounts: { 'shared-acc': acc('shared-acc', 'busy') },
      typing: { 'busy-bot': true },
      activity: { 'shared-acc': { code: 'working', text: 'Working', emoji: null, busy: true } },
      messages: {
        'idle-bot': [msg('old-user', { botId: 'idle-bot', accountId: 'shared-acc', role: 'user', delivery: 'sent' })],
        'busy-bot': [msg('busy-user', { botId: 'busy-bot', accountId: 'shared-acc', role: 'user', delivery: 'accepted' })]
      }
    })
    const stop = startAdapterBridge()
    try {
      listener?.({
        type: 'activity',
        accountId: 'shared-acc',
        sessionId: 's-busy',
        activity: { code: 'working', text: 'Tools', emoji: null, agentId: null, subagents: 0, busy: true }
      })
      await vi.advanceTimersByTimeAsync(REPLY_BUSY_LIMIT_MS + 15_000)
      const idleMsg = useBotStore.getState().messages['idle-bot']?.[0]
      expect(idleMsg?.delivery).toBe('sent')
      expect(idleMsg?.error).toBeUndefined()
    } finally {
      stop()
    }
  })

  it('protects onEvent from exceptions and evicts auxiliary store entries on QuotaExceededError', () => {
    const listeners = new Set<(event: HermesTurnEvent) => void>()
    const disk = new Map<string, string>()
    let quotaLimit = Infinity
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => disk.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (v.length > quotaLimit) throw new DOMException('QuotaExceededError', 'QuotaExceededError')
        disk.set(k, v)
      },
      removeItem: (k: string) => disk.delete(k)
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const observeSpy = vi.spyOn(useHermesSessionDetails.getState(), 'observe').mockImplementationOnce(() => {
      throw new Error('boom')
    })
    vi.stubGlobal('window', {
      localStorage,
      electron: {
        hermes: {
          onEvent: (cb: (e: HermesTurnEvent) => void) => {
            listeners.add(cb)
            return () => listeners.delete(cb)
          }
        }
      }
    })
    useBotStore.setState({ accounts: { acc1: acc('acc1') } })
    const stop = startAdapterBridge()
    try {
      expect(() => {
        for (const fn of listeners) fn({ type: 'sessionDetails', accountId: 'acc1', sessionId: 's1', details: {} })
      }).not.toThrow()
      expect(errorSpy).toHaveBeenCalled()
      observeSpy.mockRestore()

      // Populate details and subagent progress, then trigger tight QuotaExceededError on flush
      for (let i = 0; i < 20; i++) {
        useHermesSessionDetails.getState().observe('acc1', `sess-${i}`, { usage: { used: i, limit: 100, estimated: false } })
        useHermesSubagentProgress.getState().observe({
          type: 'activity',
          accountId: 'acc1',
          sessionId: `sess-${i}`,
          requestId: `req-${i}`,
          busy: i === 19,
          activityCode: i === 19 ? 'working' : 'idle',
          subagentList: [{ id: `sub-${i}`, goal: 'goal-' + 'x'.repeat(30), status: i === 19 ? 'running' : 'completed' }]
        })
      }
      useHermesSessionActivity.getState().beginCompression('["acc1","s1"]')
      usePrefsStore.getState().setHermesMessageHidden('scope-1', 'm1')
      quotaLimit = 600
      expect(() => flushAuxStorage()).not.toThrow()
      const savedSubagents = JSON.parse(disk.get('hermes-subagent-progress-v1') ?? '{}')
      expect(savedSubagents.state?.bySession?.['["acc1","sess-19"]']).toBeDefined()
    } finally {
      stop()
    }
  })

  it('archives failed provisional sends across sessions and cleans up hermesQueuedAt on no-adapter', async () => {
    const b1 = makeBot('b1', 'acc1', 's1')
    const b2 = makeBot('b2', 'acc2', 's2')
    useBotStore.setState({
      bots: [b1, b2],
      accounts: { acc1: acc('acc1'), acc2: acc('acc2') },
      selectedBotId: 'b1'
    })

    let rejectInterrupt!: (e: Error) => void
    vi.stubGlobal('window', {
      electron: {
        hermes: {
          rpc: (req: { op: string }) => {
            if (req.op === 'interruptSession') {
              return new Promise((_, rej) => { rejectInterrupt = rej })
            }
            return Promise.resolve({ ok: true, data: [] })
          }
        }
      }
    })
    useHermesSessionActivity.setState({
      gatewayTurns: { [JSON.stringify(['acc1', 's1'])]: 'working' },
      gatewayStopTargets: { [JSON.stringify(['acc1', 's1'])]: 'target-1' }
    })

    const sendPromise = useBotStore.getState().sendMessage('b1', 'cross-session-fail', undefined, true, 'stop-and-send')
    // Switch b1 to another session while stop-and-send interrupt RPC is in-flight
    await useBotStore.getState().switchHermesSession('b1', 's-other').catch(() => undefined)
    rejectInterrupt(new Error('interrupt failed'))
    await sendPromise

    const scope = hermesConversationScope(b1)
    expect(useBotStore.getState().inactiveFailedMessages[scope]?.map(m => m.text)).toEqual(['cross-session-fail'])

    // No-adapter early return cleans up without throwing
    const nonHermes = makeBot('other-plat', 'acc1', 's1', { platformId: 'grok' as Bot['platformId'] })
    useBotStore.setState({ bots: [nonHermes] })
    await useBotStore.getState().sendMessage('other-plat', 'hi')
    expect(useBotStore.getState().messages['other-plat']?.[0]).toMatchObject({ delivery: 'failed' })
  })

  it('normalizes history: empty clears remote hermes_* rows, inserts failed rows by createdAt, matches basename, prevents delta regression, and short-circuits unchanged', () => {
    const remoteOld = msg('hermes_1', { createdAt: 100 })
    const remoteNew = msg('hermes_2', { createdAt: 300 })
    const failedMid = msg('msg_fail', { createdAt: 200, delivery: 'failed', error: 'err' })
    const queued = msg('msg_q', { createdAt: 400, delivery: 'queued' })

    // 1. Empty history clears hermes_* while keeping failed & queued
    const afterEmpty = mergeHydratedMessages([remoteOld, failedMid, queued], [], [remoteOld, failedMid, queued], true)
    expect(afterEmpty.map(m => m.id)).toEqual(['msg_fail', 'msg_q'])

    // 2. Unanchored failed message appended at tail inserts at chronological createdAt slot
    const restoredAtTail = [remoteOld, remoteNew, failedMid]
    const ordered = mergeHermesOrderTestHelper(restoredAtTail, [remoteOld, remoteNew])
    expect(ordered.map(m => m.id)).toEqual(['hermes_1', 'msg_fail', 'hermes_2'])

    // 3. Basename matching for local attachments vs remote media path
    const localAttach = msg('msg_upload', {
      text: '',
      createdAt: 1000,
      attachments: [{ id: 'a1', name: 'spec.pdf', size: 10, mimeType: 'application/pdf' }]
    })
    const remoteMedia = msg('hermes_upload', {
      text: '',
      createdAt: 1500,
      media: [{ kind: 'file', path: 'uploads/spec.pdf' }]
    })
    const matched = mergeHydratedMessages([localAttach], [remoteMedia], [localAttach], true)
    expect(matched).toHaveLength(1)
    expect(matched[0]?.id).toBe('hermes_upload')
    expect(matched[0]?.media).toEqual(remoteMedia.media)

    // 4. Non-regression in mergeReplyDelta and hermesFace applyMessageDelta
    const prevLong = msg('reply', { role: 'bot', text: 'A much longer streamed message' })
    expect(mergeReplyDelta(prevLong, { text: 'A much' }, false, false)).toBe(prevLong)
    expect(mergeReplyDelta(msg('r', { role: 'bot', text: 'Partial reply' }), { text: 'Updated reply' }, false, false).text).toBe('Updated reply')

    const faceBot = makeBot('b1', 'acc1', 's1')
    useBotStore.setState({ bots: [faceBot], accounts: { acc1: acc('acc1') } })
    useBotStore.getState().applyMessageDelta('r1', 'b1', 'acc1', 'Complete long answer')
    useBotStore.getState().applyMessageDelta('r1', 'b1', 'acc1', 'Complete')
    expect(useBotStore.getState().messages.b1?.[0]?.text).toBe('Complete long answer')

    // 5. O(1) short-circuit returns exact existing reference when unchanged
    const same = [remoteOld, remoteNew]
    expect(mergeHydratedMessages(same, [
      { ...remoteOld },
      { ...remoteNew }
    ], same, true)).toBe(same)
    const olderPrefix = [msg('hermes_0', { createdAt: 50 }), remoteOld, remoteNew]
    expect(mergeHydratedMessages(olderPrefix, [{ ...remoteOld }, { ...remoteNew }], olderPrefix, true, true)).toBe(olderPrefix)
  })

  it('cleans hermesReplies on removeBot, safely parses approval keys, extends export revoke to 60s, and batches profile imports', async () => {
    const b1 = makeBot('b1', 'acc1', 's1')
    const b2 = makeBot('b2', 'acc2', 's2')
    useBotStore.setState({
      bots: [b1, b2],
      accounts: { acc1: acc('acc1'), acc2: acc('acc2') },
      hermesReplies: {
        [hermesConversationScope(b1)]: { id: 'r1', unread: true },
        [hermesConversationScope(b2)]: { id: 'r2', unread: true }
      }
    })
    vi.stubGlobal('window', { electron: { hermes: { clearAuth: vi.fn().mockResolvedValue(undefined) } } })
    await useBotStore.getState().removeBot('b1')
    expect(useBotStore.getState().hermesReplies[hermesConversationScope(b1)]).toBeUndefined()
    expect(useBotStore.getState().hermesReplies[hermesConversationScope(b2)]).toEqual({ id: 'r2', unread: true })

    // Safe JSON.parse in hermesApprovalNotices
    useHermesApprovalNotices.setState({
      submissions: { 'not-json': { requestId: 'r', approvalId: 'a', decision: 'allow_once', state: 'confirmed' } }
    })
    expect(() => useHermesApprovalNotices.getState().invalidateAccounts(new Set(['acc1']))).not.toThrow()

    // Export blob revoke >= 60s
    const timeouts: number[] = []
    vi.stubGlobal('setTimeout', ((_fn: () => void, ms?: number) => {
      timeouts.push(ms ?? 0)
      return 1 as unknown as ReturnType<typeof setTimeout>
    }) as unknown as typeof setTimeout)
    vi.stubGlobal('URL', { createObjectURL: () => 'blob:1', revokeObjectURL: vi.fn() })
    vi.stubGlobal('document', { createElement: () => ({ click: vi.fn(), href: '', download: '' }) })
    vi.stubGlobal('window', { electron: { hermes: { rpc: async () => ({ ok: true, data: { content: '{}' } }) } } })
    await downloadHermesSession('acc1', 's1')
    expect(timeouts[0]).toBeGreaterThanOrEqual(60_000)

    // Batch profile imports in a single store update
    const accounts = [
      { accountId: 'a1', dashboardGroup: 'g', signedIn: true, authMode: 'dashboard' as const, dashboardProfile: 'default' },
      { accountId: 'a2', dashboardGroup: 'g', signedIn: true, authMode: 'dashboard' as const }
    ]
    const profiles = accounts.map(a => ({
      group: 'g', accountId: a.accountId, profile: a.accountId, title: a.accountId,
      shape: 'round', color: 'ink', animated: false
    }))
    useBotStore.setState({ bots: [], accounts: {}, messages: {}, connectAccount: vi.fn() })
    vi.stubGlobal('window', {
      electron: {
        hermes: {
          listAccounts: async () => accounts,
          syncProfiles: async () => profiles,
          onEvent: () => () => {}
        }
      }
    })
    let storeUpdates = 0
    const unsub = useBotStore.subscribe(() => { storeUpdates++ })
    await syncHermesProfiles('a1')
    unsub()
    expect(useBotStore.getState().bots).toHaveLength(2)
    expect(storeUpdates).toBe(1)

    // Smoke-check clearHermesChatImageCache & invalidateHermesLogin & selectors
    clearHermesChatImageCache('a1', 's1')
    clearHermesChatImageCache()
    invalidateHermesLogin(['a1'])
    expect(sidebarBotOrder(useBotStore.getState())).toHaveLength(2)
  })

  it('skips workspace serialization during streaming deltas while keeping synchronous messages and botLastMessageMeta', () => {
    vi.useFakeTimers()
    const writes = vi.fn()
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: writes, removeItem: () => {} })
    const b1 = makeBot('b1', 'acc1', 's1')
    const initial = Array.from({ length: 400 }, (_, i) => msg(`m-${i}`, { createdAt: i }))
    useBotStore.setState({
      bots: [b1],
      accounts: { acc1: acc('acc1') },
      messages: { b1: initial }
    })
    flushWorkspacePersistence()
    writes.mockClear()

    for (let i = 0; i < 20; i++) {
      useBotStore.getState().applyMessageDelta('stream-1', 'b1', 'acc1', 'chunk '.repeat(i + 1))
      vi.advanceTimersByTime(400)
    }
    expect(writes).not.toHaveBeenCalled()
    expect(useBotStore.getState().messages.b1?.at(-1)?.text).toBe('chunk '.repeat(20))
    expect(selectBotLastMessageMeta(useBotStore.getState(), 'b1')).toMatchObject({
      lastId: 'stream-1',
      count: 401
    })

    useBotStore.getState().finishReply('b1')
    vi.advanceTimersByTime(350)
    expect(writes).toHaveBeenCalledTimes(2)
  })
})

function mergeHermesOrderTestHelper(existing: ChatMessage[], remote: ChatMessage[]) {
  return mergeHydratedMessages(existing, remote, existing, true)
}
