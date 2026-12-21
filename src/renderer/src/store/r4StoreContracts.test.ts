import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesRpcRequest } from '@shared/ipc'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import {
  clearAllDrafts,
  composerDrafts,
  composerScope,
  saveComposerDraft
} from '@/components/chat/composerDrafts'
import { useBotStore } from './botStore'
import { SYNC_FAILED_TEXT } from './botStoreTypes'
import { useHermesApprovalNotices } from './hermesApprovalNotices'
import { clarifyRecordScope, useHermesClarifyRecords } from './hermesClarifyRecords'
import { clarifySubmissionScope } from './hermesClarifySubmissions'
import { hermesLoginVersion, invalidateHermesLogin } from './hermesLogin'
import { refreshHermesQuota, useHermesQuotaCatalogs } from './hermesProviderQuota'
import { useHermesSessionActivity } from './hermesSessionActivity'
import { mergeHydratedMessages } from './historyNormalizers'
import { hermesConversationScope, usePrefsStore } from './prefsStore'
import { replyWatchdog } from './replyWatchdog'

const { storage, rpcMock } = vi.hoisted(() => {
  const storage = new Map<string, string>()
  const rpcMock = vi.fn<(req: HermesRpcRequest) => Promise<unknown>>()
  const clearAuthMock = vi.fn(async () => undefined)
  const localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key)
  }
  vi.stubGlobal('localStorage', localStorage)
  vi.stubGlobal('document', { addEventListener() {} })
  vi.stubGlobal('window', {
    localStorage,
    addEventListener() {},
    removeEventListener() {},
    electron: {
      hermes: {
        rpc: rpcMock,
        clearAuth: clearAuthMock,
        authStatus: async () => ({ signedIn: true, authMode: 'dashboard' }),
        onEvent: () => () => {}
      }
    }
  })
  return { storage, rpcMock, clearAuthMock }
})

const makeAccount = (id: string, status: BotAccount['status'] = 'online'): BotAccount => ({
  id,
  platformId: 'hermes',
  displayName: id,
  handle: id,
  status
})

const makeBot = (id: string, accountIds: string[], activeSessionId?: string): Bot => ({
  id,
  name: id,
  emoji: '🤖',
  description: '',
  platformId: 'hermes',
  groupId: 'g-1',
  accountIds,
  activeAccountId: accountIds[0]!,
  activeSessionId,
  hermesFace: { group: 'gw-1', profile: id, shape: 'blob', color: '#888', title: id, animated: false },
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
})

const makeMsg = (id: string, botId: string, accountId: string, role: 'user' | 'bot', text: string, createdAt: number, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  botId,
  accountId,
  role,
  text,
  createdAt,
  ...(role === 'user' ? { delivery: 'sent' } : {}),
  ...extra
})

const initialStoreSnapshot = useBotStore.getState()

beforeEach(() => {
  vi.clearAllMocks()
  storage.clear()
  clearAllDrafts()
  useHermesApprovalNotices.getState().invalidateAccounts()
  useHermesClarifyRecords.getState().clearAll()
  useHermesSessionActivity.getState().reset()
  useHermesQuotaCatalogs.setState({}, true)
  usePrefsStore.setState({
    hiddenHermesMessages: {},
    pendingHermesModels: {},
    pendingHermesReasoning: {}
  })
  useBotStore.setState({
    ...initialStoreSnapshot,
    groups: [{ id: 'g-1', name: 'Workspace' }],
    bots: [],
    accounts: {},
    messages: {},
    hermesReplies: {},
    hermesHistoryOffsets: {},
    hermesHistoryBackfilled: {},
    inactiveFailedMessages: {},
    inactiveInterrupted: {},
    deletedHermesSessions: new Map(),
    typing: {},
    stopping: {},
    rewindInFlight: new Map(),
    activeDocument: null,
    selectedBotId: null,
    chatActionErrors: {},
    chatActionNotices: {}
  })
})

afterEach(() => {
  clearAllDrafts()
  useHermesApprovalNotices.getState().invalidateAccounts()
  useHermesClarifyRecords.getState().clearAll()
  useHermesSessionActivity.getState().reset()
  useHermesQuotaCatalogs.setState({}, true)
})

describe('R4 store & contract regression suite', () => {
  it('R4-Contract-1: cleans hermesHistoryRequests & hermesHistoryRefreshes on login change even with undefined sessionId and boolean previewOnly', async () => {
    const bot = makeBot('bot-h', ['acc-h'], undefined)
    useBotStore.setState({
      bots: [bot],
      accounts: { 'acc-h': makeAccount('acc-h') },
      messages: { 'bot-h': [] },
      selectedBotId: bot.id
    })

    let resolveFirst!: (val: unknown) => void
    rpcMock
      .mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve }))
      .mockResolvedValue({ ok: true, data: [{ id: 's-new', title: 'Bot Chat' }] })

    // First refresh has activeSessionId === undefined & previewOnly === true
    const first = useBotStore.getState().refreshHermesChat('bot-h', true, false)
    // Queue a follow-up refresh onto the same in-flight request
    const queued = useBotStore.getState().refreshHermesChat('bot-h', true, true)
    await queued
    expect(rpcMock).toHaveBeenCalledTimes(1)

    // Login change must parse the all-string key and drop both request and queued refresh
    invalidateHermesLogin(['acc-h'])

    // A fresh refresh after login change must start a new RPC instead of coalescing into the stale request
    const fresh = useBotStore.getState().refreshHermesChat('bot-h', true, false)
    await fresh
    const callsAfterFresh = rpcMock.mock.calls.length
    expect(callsAfterFresh).toBeGreaterThan(1)

    // Resolving the stale first request must not trigger any follow-up refresh
    resolveFirst({ ok: true, data: [] })
    await first
    expect(rpcMock).toHaveBeenCalledTimes(callsAfterFresh)
  })

  it('R2-P1-1: replaceNonOverlappingRemote defeats fastUnchangedHydrated and firstShared in two-stage backfill', () => {
    const staleOld = makeMsg('hermes_1', 'b', 'a', 'user', 'old stale', 1000)
    const fresh1 = makeMsg('hermes_50', 'b', 'a', 'user', 'new prompt', 5000)
    const fresh2 = makeMsg('hermes_51', 'b', 'a', 'bot', 'new reply', 5001)

    // After stage 1 committed [fresh1, fresh2] onto [staleOld], existing is [staleOld, fresh1, fresh2].
    // Stage 2 arrives with archiveHistory = [fresh1, fresh2] and replaceNonOverlappingRemote = true.
    const existing = [staleOld, fresh1, fresh2]
    const merged = mergeHydratedMessages(existing, [fresh1, fresh2], existing, true, true, {
      sessionId: 's1',
      replaceNonOverlappingRemote: true
    })
    expect(merged.map(m => m.id)).toEqual(['hermes_50', 'hermes_51'])
  })

  it('R2-P1-2: refreshHermesChat preserves deeper offset on overlap, updates to null when server has no more rows, and never resurrects null offset on archive repair', async () => {
    const bot = makeBot('bot-off', ['acc-off'], 's-off')
    const key = JSON.stringify(['bot-off', 'acc-off', 's-off'])
    const m1 = makeMsg('hermes_10', 'bot-off', 'acc-off', 'user', 'hi', 1000)
    const m2 = makeMsg('hermes_11', 'bot-off', 'acc-off', 'bot', 'hello', 1001)

    useBotStore.setState({
      bots: [bot],
      accounts: { 'acc-off': makeAccount('acc-off') },
      messages: { 'bot-off': [m1, m2] },
      hermesHistoryOffsets: { [key]: 90 },
      selectedBotId: bot.id
    })

    // Normal overlapping initial refresh returns nextOffset=30 -> deeper offset 90 must be preserved
    rpcMock.mockResolvedValueOnce({
      ok: true,
      data: {
        messages: [
          { id: 'hermes_10', role: 'user', text: 'hi', createdAt: 1000 },
          { id: 'hermes_11', role: 'assistant', text: 'hello', createdAt: 1001 }
        ],
        nextOffset: 30
      }
    })
    await useBotStore.getState().refreshHermesChat('bot-off', false)
    expect(useBotStore.getState().hermesHistoryOffsets[key]).toBe(90)

    // Normal overlapping initial refresh returns nextOffset=null -> offset must update to null
    rpcMock.mockResolvedValueOnce({
      ok: true,
      data: {
        messages: [
          { id: 'hermes_10', role: 'user', text: 'hi', createdAt: 1000 },
          { id: 'hermes_11', role: 'assistant', text: 'hello', createdAt: 1001 }
        ],
        nextOffset: null
      }
    })
    await useBotStore.getState().refreshHermesChat('bot-off', false)
    expect(useBotStore.getState().hermesHistoryOffsets[key]).toBeNull()

    // Archive repair with overlapping history must NOT resurrect null offset back to a number
    rpcMock
      .mockResolvedValueOnce({
        ok: true,
        data: {
          messages: [{ id: 'hermes_99', role: 'assistant', text: 'latest', createdAt: 2000 }],
          nextOffset: 30,
          hasMore: true
        }
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          messages: [
            { id: 'hermes_10', role: 'user', text: 'hi', createdAt: 1000 },
            { id: 'hermes_11', role: 'assistant', text: 'hello', createdAt: 1001 },
            { id: 'hermes_99', role: 'assistant', text: 'latest', createdAt: 2000 }
          ],
          nextOffset: 500
        }
      })
    await useBotStore.getState().refreshHermesChat('bot-off', false)
    expect(useBotStore.getState().hermesHistoryOffsets[key]).toBeNull()
  })

  it('R2-P1-3: switchHermesSession preserves local messages on empty archive with more rows, and surfaces SYNC_FAILED_TEXT on archive failure instead of committing []', async () => {
    const bot = makeBot('bot-sw', ['acc-sw'], 's-1')
    const m1 = makeMsg('hermes_1', 'bot-sw', 'acc-sw', 'user', 'keep me', 1000)
    useBotStore.setState({
      bots: [bot],
      accounts: { 'acc-sw': makeAccount('acc-sw') },
      messages: { 'bot-sw': [m1] },
      selectedBotId: bot.id
    })

    // Case 1: recent is [] with hasMore, archive is also [] with hasMore -> preserve before intact
    rpcMock
      .mockResolvedValueOnce({ ok: true, data: { messages: [], nextOffset: 30, hasMore: true } })
      .mockResolvedValueOnce({ ok: true, data: { messages: [], nextOffset: 500, hasMore: true } })
    await useBotStore.getState().switchHermesSession('bot-sw', 's-1')
    expect(useBotStore.getState().messages['bot-sw']?.map(m => m.id)).toEqual(['hermes_1'])
    expect(useBotStore.getState().chatActionErrors['bot-sw']).toBeUndefined()

    // Case 2: recent is [] with hasMore, archive RPC fails -> throw SYNC_FAILED_TEXT instead of wiping before
    rpcMock
      .mockResolvedValueOnce({ ok: true, data: { messages: [], nextOffset: 30, hasMore: true } })
      .mockResolvedValueOnce({ ok: false, status: 503, message: 'unavailable' })
    await useBotStore.getState().switchHermesSession('bot-sw', 's-1')
    expect(useBotStore.getState().messages['bot-sw']?.map(m => m.id)).toEqual(['hermes_1'])
    expect(useBotStore.getState().chatActionErrors['bot-sw']).toBe(SYNC_FAILED_TEXT)
  })

  it('R2-P2-11: switchHermesSession does not skip network fetch on warm prefetch hit when restored before has pending local messages', async () => {
    const bot = makeBot('bot-pf', ['acc-pf'], 's-1')
    const targetBot = { ...bot, activeSessionId: 's-2' }
    const failedLocal = makeMsg('msg_fail', 'bot-pf', 'acc-pf', 'user', 'failed send', 2000, {
      delivery: 'failed',
      error: 'network error'
    })
    useBotStore.setState({
      bots: [bot],
      accounts: { 'acc-pf': makeAccount('acc-pf') },
      messages: { 'bot-pf': [] },
      inactiveFailedMessages: { [hermesConversationScope(targetBot)]: [failedLocal] },
      selectedBotId: bot.id
    })

    // Warm prefetch s-2 with clean server history (no pending local messages in switchedCached)
    rpcMock.mockResolvedValueOnce({
      ok: true,
      data: { messages: [{ id: 'hermes_1', role: 'user', text: 'old', createdAt: 1000 }], nextOffset: null }
    })
    await useBotStore.getState().prefetchHermesSession!('bot-pf', 's-2')
    expect(rpcMock).toHaveBeenCalledTimes(1)

    // Switching to s-2 restores failedLocal into `before`, so warm prefetch hit MUST NOT skip network refresh
    rpcMock.mockResolvedValueOnce({
      ok: true,
      data: { messages: [{ id: 'hermes_1', role: 'user', text: 'old', createdAt: 1000 }], nextOffset: null }
    })
    await useBotStore.getState().switchHermesSession('bot-pf', 's-2')
    expect(rpcMock).toHaveBeenCalledTimes(2)
    expect(useBotStore.getState().messages['bot-pf']?.some(m => m.id === 'msg_fail')).toBe(true)
  })

  it('R2-P1-5 (integration): rewindHermesSession prunes clarify records after targetMessageId and clearHermesSessionCache clears session clarify records', async () => {
    const bot = makeBot('bot-cl', ['acc-cl'], 's-1')
    const m1 = makeMsg('hermes_5', 'bot-cl', 'acc-cl', 'user', 'q1', 1000)
    const m2 = makeMsg('hermes_10', 'bot-cl', 'acc-cl', 'user', 'q2', 2000)
    useBotStore.setState({
      bots: [bot],
      accounts: { 'acc-cl': makeAccount('acc-cl') },
      messages: { 'bot-cl': [m1, m2] },
      selectedBotId: bot.id
    })

    const s1Scope = clarifyRecordScope(bot)
    const s2Scope = clarifyRecordScope({ ...bot, activeSessionId: 's-2' })
    const q = [{ qid: 'q1', question: 'Confirm?' }]
    useHermesClarifyRecords.getState().record(s1Scope, {
      id: 'rec-before', outcome: 'submitted', questions: q, answers: {}, afterMessageId: 'hermes_5', createdAt: 1
    })
    useHermesClarifyRecords.getState().record(s1Scope, {
      id: 'rec-at-cut', outcome: 'submitted', questions: q, answers: {}, afterMessageId: 'hermes_10', createdAt: 2
    })
    useHermesClarifyRecords.getState().record(s1Scope, {
      id: 'rec-unanchored', outcome: 'submitted', questions: q, answers: {}, createdAt: 3
    })
    useHermesClarifyRecords.getState().record(s2Scope, {
      id: 'rec-other-session', outcome: 'submitted', questions: q, answers: {}, afterMessageId: 'hermes_20', createdAt: 4
    })

    rpcMock
      .mockResolvedValueOnce({ ok: true, data: { sessionId: 's-1', rewoundCount: 1, targetMessageId: 10 } })
      .mockResolvedValueOnce({ ok: true, data: { messages: [{ id: 'hermes_5', role: 'user', text: 'q1', createdAt: 1000 }], nextOffset: null } })

    await useBotStore.getState().rewindHermesSession!('bot-cl', 10)
    expect(useHermesClarifyRecords.getState().byScope[s1Scope]?.map(r => r.id)).toEqual(['rec-before'])
    expect(useHermesClarifyRecords.getState().byScope[s2Scope]?.map(r => r.id)).toEqual(['rec-other-session'])

    useBotStore.getState().clearHermesSessionCache('acc-cl', 's-1')
    expect(useHermesClarifyRecords.getState().byScope[s1Scope]).toBeUndefined()
    expect(useHermesClarifyRecords.getState().byScope[s2Scope]?.map(r => r.id)).toEqual(['rec-other-session'])
  })

  it('R3-P1-2: setTyping and finishReply keep replyWatchdog touched on start and forgotten on stop', () => {
    const bot = makeBot('bot-wd', ['acc-wd'], 's-1')
    useBotStore.setState({
      bots: [bot],
      accounts: { 'acc-wd': makeAccount('acc-wd') },
      messages: { 'bot-wd': [] }
    })

    const touchSpy = vi.spyOn(replyWatchdog, 'touch')
    const forgetSpy = vi.spyOn(replyWatchdog, 'forget')
    try {
      useBotStore.getState().setTyping('bot-wd', true)
      expect(touchSpy).toHaveBeenCalledTimes(1)
      expect(touchSpy).toHaveBeenCalledWith('bot-wd')

      // Repeated true does not re-touch
      useBotStore.getState().setTyping('bot-wd', true)
      expect(touchSpy).toHaveBeenCalledTimes(1)

      useBotStore.getState().setTyping('bot-wd', false)
      expect(forgetSpy).toHaveBeenCalledWith('bot-wd')

      forgetSpy.mockClear()
      useBotStore.getState().finishReply('non-existent-bot')
      expect(forgetSpy).toHaveBeenCalledWith('non-existent-bot')
    } finally {
      touchSpy.mockRestore()
      forgetSpy.mockRestore()
    }
  })

  it('R3-P1-3: hermesProviderQuota clears or restores nextAt when !canReadQuota aborts before RPC', async () => {
    useBotStore.setState({
      accounts: {
        'acc-q1': makeAccount('acc-q1', 'online'),
        'acc-q2': makeAccount('acc-q2', 'online')
      }
    })

    // Case 1: no prior overview -> account goes offline before microtask runs -> entry is deleted (not stuck for 5 min)
    const p1 = refreshHermesQuota('acc-q1', true)
    useBotStore.setState(s => ({
      accounts: { ...s.accounts, 'acc-q1': { ...s.accounts['acc-q1']!, status: 'offline' } }
    }))
    await p1
    expect(useHermesQuotaCatalogs.getState()['acc-q1']).toBeUndefined()
    expect(rpcMock).not.toHaveBeenCalled()

    // Case 2: prior overview exists with due nextAt -> account goes offline before microtask -> restores previous.nextAt
    const dueAt = Date.now() - 10_000
    useHermesQuotaCatalogs.setState({
      'acc-q2': {
        nextAt: dueAt,
        overview: { providers: [], providersFailed: false },
        loading: false,
        failed: false
      }
    })
    const p2 = refreshHermesQuota('acc-q2', true)
    useBotStore.setState(s => ({
      accounts: { ...s.accounts, 'acc-q2': { ...s.accounts['acc-q2']!, status: 'offline' } }
    }))
    await p2
    expect(useHermesQuotaCatalogs.getState()['acc-q2']).toMatchObject({
      nextAt: dueAt,
      loading: false,
      failed: false
    })
  })

  it('R3-P1-4 + R4-Contract-6: prefsStore clears hiddenHermesMessages on non-recovery login change and clearBotHiddenMessages, flushing storage immediately', () => {
    const bot1 = makeBot('bot-p1', ['acc-p1'], 's-1')
    const bot2 = makeBot('bot-p2', ['acc-p2'], 's-2')
    const k1 = hermesConversationScope(bot1)
    const k2 = hermesConversationScope(bot2)

    usePrefsStore.getState().setHermesMessageHidden(k1, 'm-1')
    usePrefsStore.getState().setHermesMessageHidden(k2, 'm-2')

    // Recovery login change must keep hiddenHermesMessages
    invalidateHermesLogin(['acc-p1'], true)
    expect(usePrefsStore.getState().hiddenHermesMessages[k1]).toEqual(['m-1'])

    // Non-recovery login change clears acc-p1's hiddenHermesMessages and flushes to localStorage
    invalidateHermesLogin(['acc-p1'], false)
    expect(usePrefsStore.getState().hiddenHermesMessages[k1]).toBeUndefined()
    expect(usePrefsStore.getState().hiddenHermesMessages[k2]).toEqual(['m-2'])
    const flushedAfterLogin = JSON.parse(storage.get('hermes-bot-prefs-v1')!)
    expect(flushedAfterLogin.state.hiddenHermesMessages).toEqual({ [k2]: ['m-2'] })

    // clearBotHiddenMessages clears bot-p2 and flushes immediately
    usePrefsStore.getState().clearBotHiddenMessages('bot-p2')
    expect(usePrefsStore.getState().hiddenHermesMessages[k2]).toBeUndefined()
    const flushedAfterBot = JSON.parse(storage.get('hermes-bot-prefs-v1')!)
    expect(flushedAfterBot.state.hiddenHermesMessages).toEqual({})
  })

  it('R4-Contract-7 (removeAccountFromBot): clears bot+account drafts and strips hermesReplies for that bot+account', () => {
    const bot = makeBot('bot-multi', ['acc-1', 'acc-2'], 's-1')
    const otherBot = makeBot('bot-other', ['acc-1'], 's-1')
    useBotStore.setState({
      bots: [bot, otherBot],
      accounts: { 'acc-1': makeAccount('acc-1'), 'acc-2': makeAccount('acc-2') },
      messages: { 'bot-multi': [], 'bot-other': [] },
      hermesReplies: {
        [hermesConversationScope(bot)]: { id: 'r-1', unread: true },
        [hermesConversationScope({ ...bot, activeAccountId: 'acc-2' })]: { id: 'r-2', unread: true },
        [hermesConversationScope(otherBot)]: { id: 'r-3', unread: true }
      }
    })

    const dropDraftScope = composerScope(bot)
    const keepOtherBotDraft = composerScope(otherBot)
    saveComposerDraft(dropDraftScope, 'draft to clear')
    saveComposerDraft(keepOtherBotDraft, 'draft to keep')

    useBotStore.getState().removeAccountFromBot('bot-multi', 'acc-1', { passive: true })

    expect(composerDrafts.get(dropDraftScope)).toBeUndefined()
    expect(composerDrafts.get(keepOtherBotDraft)).toBe('draft to keep')
    expect(useBotStore.getState().hermesReplies[hermesConversationScope(bot)]).toBeUndefined()
    expect(useBotStore.getState().hermesReplies[hermesConversationScope({ ...bot, activeAccountId: 'acc-2' })]).toEqual({ id: 'r-2', unread: true })
    expect(useBotStore.getState().hermesReplies[hermesConversationScope(otherBot)]).toEqual({ id: 'r-3', unread: true })
  })

  it('R4-Contract-8 + R2-P1-10: clears activeDocument on login change, completeAccountLogin(false), clearedSession, removeBot, removeGateway, and resets workspace completely', async () => {
    const botA = makeBot('bot-a', ['acc-a'], 's-a')
    const botB = makeBot('bot-b', ['acc-b'], 's-b')
    useBotStore.setState({
      bots: [botA, botB],
      accounts: { 'acc-a': makeAccount('acc-a'), 'acc-b': makeAccount('acc-b') },
      messages: { 'bot-a': [], 'bot-b': [] },
      selectedBotId: 'bot-a',
      activeDocument: { accountId: 'acc-a', title: 'Doc A', path: 'a.md', sessionId: 's-a' }
    })

    // 1. Recovery login preserves activeDocument; non-recovery clears it
    invalidateHermesLogin(['acc-a'], true)
    expect(useBotStore.getState().activeDocument?.title).toBe('Doc A')
    invalidateHermesLogin(['acc-a'], false)
    expect(useBotStore.getState().activeDocument).toBeNull()

    // 2. completeAccountLogin(false) clears activeDocument for signed-out account
    useBotStore.setState({ activeDocument: { accountId: 'acc-a', title: 'Doc A2', path: 'a.md' } })
    useBotStore.getState().completeAccountLogin('acc-a', false, 'disconnect')
    expect(useBotStore.getState().activeDocument).toBeNull()

    // 3. clearedSession clears activeDocument (even without replyId) when selected bot clears OR background bot's matching account+session clears
    useBotStore.setState({
      selectedBotId: 'bot-a',
      activeDocument: { accountId: 'acc-b', title: 'Bg Session Doc', path: 'b.md', sessionId: 's-b' }
    })
    useBotStore.getState().clearHermesSessionCache('acc-b', 's-b')
    expect(useBotStore.getState().activeDocument).toBeNull()

    // 4. removeBot clears activeDocument belonging to removed unreferenced account even if another bot is selected
    useBotStore.setState({
      selectedBotId: 'bot-a',
      activeDocument: { accountId: 'acc-b', title: 'Doc B', path: 'b.md' }
    })
    await useBotStore.getState().removeBot('bot-b')
    expect(useBotStore.getState().activeDocument).toBeNull()

    // 5. removeGateway clears activeDocument belonging to removed gateway account
    useBotStore.setState({
      bots: [botA, botB],
      accounts: { 'acc-a': makeAccount('acc-a'), 'acc-b': makeAccount('acc-b') },
      selectedBotId: 'bot-a',
      activeDocument: { accountId: 'acc-b', title: 'Gateway B Doc', path: 'b.md' }
    })
    useBotStore.getState().removeGateway(['acc-b'])
    expect(useBotStore.getState().activeDocument).toBeNull()

    // 6. resetWorkspace calls invalidateHermesLogin(['*']) and resets activeDocument, stopping, rewindInFlight
    const versionBefore = hermesLoginVersion('acc-a')
    useBotStore.setState({
      activeDocument: { accountId: 'acc-a', title: 'Doc', path: 'doc.md' },
      stopping: { 'bot-a': Symbol('stop') },
      rewindInFlight: new Map([['k', { accountId: 'acc-a', sessionId: 's-a' }]])
    })
    await useBotStore.getState().resetWorkspace()
    expect(hermesLoginVersion('acc-a')).toBeGreaterThan(versionBefore)
    expect(useBotStore.getState().activeDocument).toBeNull()
    expect(useBotStore.getState().stopping).toEqual({})
    expect(useBotStore.getState().rewindInFlight.size).toBe(0)
  })

  it('R4-Contract-9: removeBot clears bot activity, clarify records, and hidden messages even when account is shared with another bot', async () => {
    const sharedBot1 = makeBot('bot-s1', ['acc-shared'], 's-1')
    const sharedBot2 = makeBot('bot-s2', ['acc-shared'], 's-2')
    useBotStore.setState({
      bots: [sharedBot1, sharedBot2],
      accounts: { 'acc-shared': makeAccount('acc-shared') },
      messages: { 'bot-s1': [], 'bot-s2': [] },
      selectedBotId: sharedBot1.id
    })

    useHermesSessionActivity.getState().markDiscoveredEmpty('bot-s1', true)
    useHermesSessionActivity.getState().markDiscoveredEmpty('bot-s2', true)
    const c1 = clarifyRecordScope(sharedBot1)
    const c2 = clarifyRecordScope(sharedBot2)
    useHermesClarifyRecords.getState().record(c1, { id: 'r1', outcome: 'submitted', questions: [], answers: {}, createdAt: 1 })
    useHermesClarifyRecords.getState().record(c2, { id: 'r2', outcome: 'submitted', questions: [], answers: {}, createdAt: 2 })
    const h1 = hermesConversationScope(sharedBot1)
    const h2 = hermesConversationScope(sharedBot2)
    usePrefsStore.getState().setHermesMessageHidden(h1, 'm1')
    usePrefsStore.getState().setHermesMessageHidden(h2, 'm2')

    await useBotStore.getState().removeBot('bot-s1')

    expect(useHermesSessionActivity.getState().discoveredEmpty['bot-s1']).toBeUndefined()
    expect(useHermesSessionActivity.getState().discoveredEmpty['bot-s2']).toBe(true)
    expect(useHermesClarifyRecords.getState().byScope[c1]).toBeUndefined()
    expect(useHermesClarifyRecords.getState().byScope[c2]).toHaveLength(1)
    expect(usePrefsStore.getState().hiddenHermesMessages[h1]).toBeUndefined()
    expect(usePrefsStore.getState().hiddenHermesMessages[h2]).toEqual(['m2'])
  })

  it('R4-Contract-10: removeGateway calls invalidateAccounts(idSet) and invalidateHermesLogin([...idSet])', () => {
    const botA = makeBot('bot-gw-a', ['acc-gw-a'], 's-a')
    const botB = makeBot('bot-gw-b', ['acc-gw-b'], 's-b')
    useBotStore.setState({
      bots: [botA, botB],
      accounts: { 'acc-gw-a': makeAccount('acc-gw-a'), 'acc-gw-b': makeAccount('acc-gw-b') },
      messages: { 'bot-gw-a': [], 'bot-gw-b': [] }
    })

    const subA = clarifySubmissionScope('acc-gw-a', { botId: 'bot-gw-a', sessionId: 's-a' })
    const subB = clarifySubmissionScope('acc-gw-b', { botId: 'bot-gw-b', sessionId: 's-b' })
    useHermesApprovalNotices.getState().submit(subA, { requestId: 'r1', approvalId: 'a1', decision: 'allow_once', state: 'confirmed' })
    useHermesApprovalNotices.getState().submit(subB, { requestId: 'r2', approvalId: 'a2', decision: 'allow_once', state: 'confirmed' })

    const vABefore = hermesLoginVersion('acc-gw-a')
    const vBBefore = hermesLoginVersion('acc-gw-b')

    useBotStore.getState().removeGateway(['acc-gw-a'])

    expect(useHermesApprovalNotices.getState().submissions[subA]).toBeUndefined()
    expect(useHermesApprovalNotices.getState().submissions[subB]).toBeDefined()
    expect(hermesLoginVersion('acc-gw-a')).toBeGreaterThan(vABefore)
    expect(hermesLoginVersion('acc-gw-b')).toBe(vBBefore)
  })

  it('Review-B1: toggleInfoPanel and selectBot handle presentation: "pane" documents without replyId', () => {
    const bot1 = makeBot('bot-pane-1', ['acc-pane'], 's-1')
    const bot2 = makeBot('bot-pane-2', ['acc-pane'], 's-2')
    const paneDoc = {
      accountId: 'acc-pane',
      platformId: 'hermes' as const,
      title: 'API-key reply',
      content: 'hello',
      presentation: 'pane' as const
    }
    useBotStore.setState({
      bots: [bot1, bot2],
      selectedBotId: bot1.id,
      accounts: { 'acc-pane': makeAccount('acc-pane') },
      messages: { [bot1.id]: [], [bot2.id]: [] },
      infoPanelOpen: false,
      activeDocument: paneDoc
    })

    // toggleInfoPanel closes pane document and opens infoPanel
    useBotStore.getState().toggleInfoPanel()
    expect(useBotStore.getState().activeDocument).toBeNull()
    expect(useBotStore.getState().infoPanelOpen).toBe(true)

    // selectBot clears pane document without replyId when switching to another bot on same account
    useBotStore.setState({ activeDocument: paneDoc })
    useBotStore.getState().selectBot(bot2.id)
    expect(useBotStore.getState().activeDocument).toBeNull()
  })
})
