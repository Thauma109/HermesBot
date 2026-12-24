import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import { AdapterError, type PlatformAdapter, type PlatformId, type SendReceipt } from '@adapters/types'
import type { Bot, BotAccount, ChatMediaPart, ChatMessage } from '@/types'
import { materializeAccounts, uniqueGroupName } from './botNaming'
import { cancelPlatformTurn, flushWorkspacePersistence, uniqueBotName, useBotStore } from './botStore'
import { invalidateHermesLogin } from './hermesLogin'
import { HERMES_REDIRECT_LIMIT_TEXT, HERMES_STEER_QUEUED_TEXT, HERMES_STEER_UNCONFIRMED_TEXT, HERMES_STREAM_OVERFLOW_TEXT, isNonRetryableHermesNotice, SEND_HARD_TIMEOUT_MS, SEND_STILL_PENDING_TEXT, SEND_TIMEOUT_TEXT } from './delivery'
import { hermesConversationScope, hermesModelTargetKey, usePrefsStore } from './prefsStore'
import { useHermesSessionActivity } from './hermesSessionActivity'
import { useHermesClarifyRecords } from './hermesClarifyRecords'
import { useHermesSubagentProgress } from './hermesSubagentProgress'
import { useClarifySubmissions } from './hermesClarifySubmissions'
import { mergePersistedWorkspace } from './botStorePersistence'
import { deriveBotLastMessageMeta } from '@/lib/selectors'
import { pollBackgroundSidebarSessions } from '@/services/hermesProfiles'
import { chatQuoteSnippet } from '@/components/chat/chatQuoteSnippet'
import { composerDrafts, composerScope, attachmentDraftFor, clearAllDrafts, saveComposerDraft } from '@/components/chat/composerDrafts'
import {
  hermesHistory, mergeHydratedMessages,
  mergeIncomingReply, mergeReplyDelta, sameChatMessage
} from './historyNormalizers'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const bot: Bot = {
  id: 'bot',
  name: 'Test Bot',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g-work',
  accountIds: ['account-a', 'account-b'],
  activeAccountId: 'account-a',
  activeSessionId: 'initial',
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

const row = (id: string) => ({ id, role: 'user', text: id, createdAt: 1 })
const hermesHistoryResponse = (id: string) => ({ ok: true, data: [row(id)] })
const store = useBotStore.getState

function mockHermesSend(sendMessage: PlatformAdapter['sendMessage']) {
  return vi.spyOn(hermesAdapter, 'sendMessage').mockImplementation(sendMessage)
}

const chatMessage = (id: string, patch: Partial<ChatMessage> = {}): ChatMessage => ({
  ...row(id), role: 'user', botId: bot.id, accountId: bot.activeAccountId, ...patch
})
const connected = (platformId: PlatformId, id = bot.activeAccountId): BotAccount => ({
  id, platformId, displayName: id, handle: '', status: 'online'
})

describe('bot naming', () => {
  it('uses case-insensitive suffixes and keeps the group and bot whitespace rules', () => {
    const groups = [{ id: 'group-a', name: 'NEW SECTION' }, { id: 'group-b', name: ' New section 2 ' }]
    expect(uniqueGroupName(groups)).toBe('New section 2')
    expect(uniqueBotName([{ name: ' BOT ' }, { name: 'bot 2' }], '   ')).toBe('Bot 3')
  })

  it('reuses account partitions and assigns a platform name to unnamed drafts with a partition', () => {
    const existing = connected('hermes', 'existing')
    const draft = { displayName: ' ', handle: ' ', accountId: existing.id }
    const result = materializeAccounts('hermes', [
      { ...draft, key: 'first' },
      { ...draft, key: 'duplicate' },
      { ...draft, key: 'blank', accountId: undefined },
      { ...draft, key: 'new', accountId: 'partition', importKey: 'fingerprint' }
    ], { [existing.id]: existing })
    expect(result).toEqual({
      ids: ['existing', 'partition'],
      created: { partition: { id: 'partition', platformId: 'hermes', displayName: 'Hermes', handle: '', status: 'offline', importKey: 'fingerprint' } }
    })
  })
})

describe('history normalizers', () => {
  const { id: botId, activeAccountId: accountId } = bot
  const media: ChatMediaPart[] = [{ kind: 'image', path: 'image' }]
  const tools: NonNullable<ChatMessage['tools']> = [{ id: 'tool', name: 'Search', status: 'completed' }]

  it('keeps Hermes attachment and tool fields', () => {
    const message = { id: 'reply', text: ' reply ', createdAt: 0, media, tools }
    const rows = [{ ...message, role: 'assistant' }]
    expect(hermesHistory(rows, botId, accountId)).toMatchObject([{ ...message, role: 'bot' }])
  })

  it('keeps an in-flight send ID and hydrates a placeholder with stored history', () => {
    const pending = chatMessage('msg_pending', { text: ' question ', delivery: 'no-reply', error: SEND_STILL_PENDING_TEXT })
    const live = chatMessage('hermes_reply', { role: 'bot', text: '[消息内容较大…]', createdAt: 10, media })
    const otherAccount = chatMessage('other', { accountId: 'another-account' })
    const existing = [pending, live, otherAccount]
    const hydrated = [
      chatMessage('stored', { text: 'question', createdAt: 2, delivery: 'sent' }),
      chatMessage('hermes_reply', { role: 'bot', text: 'hydrated reply', createdAt: 11 })
    ]
    expect(mergeHydratedMessages(existing, [])).toBe(existing)
    expect(mergeHydratedMessages(existing, hydrated, [pending, otherAccount])).toMatchObject([
      { id: 'msg_pending', text: 'question', createdAt: 2, delivery: 'no-reply', error: SEND_STILL_PENDING_TEXT },
      { id: 'hermes_reply', text: 'hydrated reply', createdAt: 10, media }
    ])
  })

  it('matches a file-only optimistic send to its own restored attachment, even when timestamps overlap', () => {
    const local = chatMessage('msg_zip', { role: 'user', text: '', delivery: 'sent',
      attachments: [{ id: 'local', name: 'report.zip', size: 42, mimeType: 'application/zip' }] })
    const remote = (name: string) => chatMessage('hermes_' + name, { role: 'user', text: '', delivery: 'sent',
      media: [{ kind: 'file', name, path: 'uploads/' + name }] })
    const hydrated = [remote('other.zip'), remote('report.zip')]
    const result = mergeHydratedMessages([local], hydrated, [], true)
    expect(result).toHaveLength(2)
    expect(result[0]?.attachments).toBeUndefined()
    expect(result[1]).toMatchObject({ attachments: local.attachments, media: hydrated[1]!.media })
  })

  it('merges media by path and detects a shallowly identical final reply', () => {
    const previous = chatMessage('reply', { role: 'bot', text: 'streamed', media: [{ kind: 'file', path: 'image', name: 'Original' }] })
    const incoming = { id: 'reply', conversationId: botId, accountId, text: '[Message body omitted]', createdAt: 2,
      media: [{ kind: 'image' as const, path: 'image', name: 'Replacement', mimeType: 'image/png' }] }
    const reply = mergeIncomingReply(previous, incoming, bot, false)
    expect(reply).toMatchObject({ text: 'streamed', createdAt: 1, media: [
      { kind: 'image', path: 'image', name: 'Original', mimeType: 'image/png' }
    ] })
    const repeated = mergeIncomingReply(reply, incoming, bot, false)
    expect(repeated.media).toBe(reply.media)
    expect(sameChatMessage(reply, repeated)).toBe(true)
    const final = mergeIncomingReply(reply, { ...incoming, text: '' }, bot, true)
    expect(final.text).toBe('')
    expect(mergeReplyDelta(final, { text: 'late snapshot', media: incoming.media }, true)).toBe(final)
  })

  it('reuses Hermes row keys under the matching user prompt when stored history replaces a streamed reply', () => {
    const prompt = chatMessage('msg_prompt', { role: 'user', text: 'Explain the second example', createdAt: 1_000 })
    const reply = chatMessage('live-id', { role: 'bot', text: 'Same answer', createdAt: 8_000, media })
    const older = chatMessage('hermes_earlier', { role: 'user', text: 'Explain the first example', createdAt: 750 })
    const repeated = chatMessage('hermes_earlier_reply', { role: 'bot', text: reply.text, createdAt: 3_000 })
    const savedPrompt = { ...prompt, id: 'hermes_prompt' }
    const savedReply = chatMessage('hermes_saved_reply', { role: 'bot', text: reply.text, createdAt: 5_000 })
    const result = mergeHydratedMessages([prompt, reply], [older, repeated, savedPrompt, savedReply], [prompt, reply], true)
    expect(result).toMatchObject([
      older, repeated, { ...savedPrompt, renderKey: prompt.id }, { ...savedReply, renderKey: reply.id, media }
    ])
    expect(mergeHydratedMessages(result, [older, repeated, savedPrompt, savedReply], result, true)).toMatchObject(result)
  })

  it('keeps an acknowledged redirected turn in one bubble after history stores the checkpoints separately', () => {
    const oldCorrection = chatMessage('history_old', { text: 'Refocus', createdAt: 1_000 })
    const prompt = chatMessage('msg_question', { text: 'Original', createdAt: 8_000 })
    const first = chatMessage('msg_redirect1', { text: 'Refocus', createdAt: 9_000, delivery: 'sent',
      hermesSteer: true, hermesRedirect: true })
    const second = { ...first, id: 'msg_redirect2', createdAt: 10_000 }
    const reply = chatMessage('live-answer', { role: 'bot', createdAt: 15_000, text: 'Prior text\n\nRevised text\n\nFinal response' })
    const savedPrompt = { ...prompt, id: 'history_question', createdAt: 2_000 }
    const savedFirst = chatMessage('history_redirect1', { text: first.text, createdAt: 3_000 })
    const savedSecond = { ...savedFirst, id: 'history_redirect2', createdAt: 4_000 }
    const checkpoints = ['Prior text', 'Revised text'].map((text, index) =>
      chatMessage(`history_checkpoint${index}`, { role: 'bot', text, createdAt: 2_500 + 1_000 * index }))
    const savedReply = chatMessage('history_reply', { role: 'bot', text: 'Final response', createdAt: 6_000 })
    const local = [prompt, first, second, reply]
    const remote = [oldCorrection, savedPrompt, checkpoints[0]!, savedFirst, checkpoints[1]!, savedSecond, savedReply]
    const merged = mergeHydratedMessages(local, remote, local, true)
    expect(merged.map(message => message.id)).toEqual([oldCorrection.id, savedPrompt.id, savedFirst.id, savedSecond.id, savedReply.id])
    expect(merged.at(-1)).toMatchObject({ renderKey: reply.id, text: reply.text })
    expect(mergeHydratedMessages(merged, remote, merged, true)).toEqual(merged)
  })
})

describe('platform cancellation', () => {
  afterEach(() => vi.unstubAllGlobals())

  it.each([
    ['Gateway refused to stop', 'Gateway refused to stop'],
    ['', '未能确认停止 Hermes 运行']
  ])('rejects an unconfirmed Hermes stop with %j', async (message, expected) => {
    const rpc = vi.fn().mockResolvedValue({ ok: false, message })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    await expect(cancelPlatformTurn(bot)).rejects.toThrow(expected)
    expect(rpc).toHaveBeenCalledExactlyOnceWith({ accountId: bot.activeAccountId, op: 'stopRun' })
  })

  it('interrupts an active external Hermes turn when typing is false', async () => {
    const dashboardBot: Bot = {
      ...bot,
      hermesFace: {
        profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: true
      }
    }
    const target = hermesModelTargetKey(dashboardBot.activeAccountId, dashboardBot.activeSessionId)
    useHermesSessionActivity.getState().observeGatewayTurn(target, 'working', 'observed-turn')
    useBotStore.setState({ bots: [dashboardBot], typing: {} })
    const rpc = vi.fn(async ({ op }: { op: string }) => op === 'interruptSession'
      ? { ok: true, data: { stopped: true } }
      : { ok: true, data: [] })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    await store().cancelGeneration(dashboardBot.id)

    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({
      accountId: dashboardBot.activeAccountId,
      op: 'interruptSession',
      botId: dashboardBot.id,
      sessionId: dashboardBot.activeSessionId,
      externalTurn: true
    }))
    expect(useHermesSessionActivity.getState().gatewayTurns[target]).toBeUndefined()
  })
})

describe('session navigation', () => {
  beforeEach(() => {
    store().clearHermesSessionCache()
    useBotStore.setState({
      bots: [bot], messages: {}, accounts: Object.fromEntries(bot.accountIds.map(id => [id, connected('hermes', id)])),
      replyingTo: {}, typing: {}, activity: {},
      chatActionErrors: {}, hermesSessionErrors: {}, creatingHermesSessions: {}, deletedHermesSessions: new Map(), selectedBotId: bot.id, settingsOpen: false
    })
  })

  afterEach(() => {
    flushWorkspacePersistence()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  const dashboard = { ...bot, hermesFace: {
    profile: 'fixture', group: 'gateway', shape: 'circle', color: '', animated: false, title: bot.name
  } }

  it.each(['fileBefore', 'fileAfter'])('keeps draft contents together when rediscovering the main chat (%s)', async which => {
    clearAllDrafts()
    try {
      const assigned = composerScope(bot)
      if (which === 'fileBefore') await attachmentDraftFor(assigned).add([new File(['old'], 'old.txt')])
      else saveComposerDraft(assigned, 'old text')
      store().setActiveAccount(bot.id, 'account-b')
      store().setActiveAccount(bot.id, 'account-a')
      const provisional = composerScope(store().bots[0]!)
      const late = deferred<unknown>()
      const rpc = vi.fn().mockReturnValueOnce(late.promise).mockResolvedValueOnce(hermesHistoryResponse('old'))
      vi.stubGlobal('window', { electron: { hermes: { rpc } } })
      const refreshing = store().refreshHermesChat(bot.id)
      if (which === 'fileAfter') await attachmentDraftFor(provisional).add([new File(['new'], 'new.txt')])
      saveComposerDraft(provisional, 'new text')
      late.resolve({ ok: true, data: [{ id: bot.activeSessionId, title: 'Bot Chat' }] })
      await refreshing
      const active = composerScope(store().bots[0]!)
      expect(active).toBe(assigned)
      expect(composerDrafts.get(active)).toBe(which === 'fileBefore' ? undefined : 'old text')
      expect(attachmentDraftFor(active).forSend()?.map(item => item.name)).toEqual(which === 'fileBefore' ? ['old.txt'] : [])
      expect(composerDrafts.get(provisional)).toBe('new text')
      expect(attachmentDraftFor(provisional).forSend()?.map(item => item.name)).toEqual(which === 'fileBefore' ? [] : ['new.txt'])
      // Manual recovery is explicit and rechecks the target even for a stale button.
      expect(store().restoreUnassignedDraft(bot.id, active)).toBe(false)
      saveComposerDraft(active, '')
      attachmentDraftFor(active).clear()
      await store().switchHermesSession(bot.id, 'elsewhere')
      expect(store().restoreUnassignedDraft(bot.id, active)).toBe(false)
      await store().switchHermesSession(bot.id, bot.activeSessionId!)
      expect(store().restoreUnassignedDraft(bot.id, active)).toBe(true)
      expect(composerDrafts.get(active)).toBe('new text')
      expect(attachmentDraftFor(active).forSend()?.map(item => item.name)).toEqual(which === 'fileBefore' ? [] : ['new.txt'])
      expect(composerDrafts.has(provisional)).toBe(false)
      expect(attachmentDraftFor(provisional).forSend()).toEqual([])
    } finally {
      clearAllDrafts()
    }
  })

  it.each([null, undefined])('prepends a cursor page despite an older reply timestamp (next cursor %s)', async nextCursor => {
    const rpc = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { messages: [{ ...row('hermes_2'), role: 'assistant', createdAt: 10_000 }],
        nextOffset: 30, nextCursor: 'before-2' } })
      .mockResolvedValueOnce({ ok: true, data: { messages: [{ ...row('hermes_1'), createdAt: 10_200 }],
        nextOffset: null, nextCursor } })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({ bots: [dashboard] })
    await store().switchHermesSession(bot.id, 'skew')
    expect(await store().loadEarlierHermesChat(bot.id)).toBe(1)
    expect(rpc.mock.calls[1]![0].beforeCursor).toBe('before-2')
    expect(store().messages[bot.id]?.map(m => m.id)).toEqual(['hermes_1', 'hermes_2'])
    expect(await store().loadEarlierHermesChat(bot.id)).toBe(0)
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('keeps the time boundary when a legacy server rejects the cursor and returns an offset page', async () => {
    const rpc = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { messages: [{ ...row('hermes_2'), createdAt: 10_000 }],
        nextOffset: 30, nextCursor: 'before-2' } })
      .mockResolvedValueOnce({ ok: true, data: { messages: [{ ...row('hermes_3'), createdAt: 10_200 }],
        nextOffset: null, cursorFallback: true } })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({ bots: [dashboard] })
    await store().switchHermesSession(bot.id, 'fallback')
    expect(await store().loadEarlierHermesChat(bot.id)).toBe(0)
    expect(store().messages[bot.id]?.map(m => m.id)).toEqual(['hermes_2'])
  })

  it('retains visible messages and the older cursor when a search window is entirely filtered', async () => {
    const rpc = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { messages: [row('hermes_2')], nextOffset: 30, nextCursor: 'before-2' } })
      .mockResolvedValueOnce({ ok: true, data: { messages: [], nextOffset: 500, nextCursor: 'before-500' } })
      .mockResolvedValueOnce({ ok: true, data: { messages: [row('hermes_1')], nextOffset: null, nextCursor: null } })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({ bots: [dashboard] })
    await store().switchHermesSession(bot.id, 'filtered')
    expect(await store().loadEarlierHermesChat(bot.id, true)).toBe(0)
    expect(store().messages[bot.id]?.map(m => m.id)).toEqual(['hermes_2'])
    expect(await store().loadEarlierHermesChat(bot.id)).toBe(1)
    expect(rpc.mock.calls[2]![0].beforeCursor).toBe('before-2')
    expect(store().messages[bot.id]?.map(m => m.id)).toEqual(['hermes_1', 'hermes_2'])
  })

  it('opens retained history locally without reconnecting or changing conversations', async () => {
    const rpc = vi.fn()
    const connect = vi.spyOn(hermesAdapter, 'connect')
    const messages = [chatMessage('retained')]
    useBotStore.setState({ bots: [{ ...dashboard, accountIds: [bot.activeAccountId], hermesProfileMissing: true }],
      messages: { [bot.id]: messages }, infoPanelOpen: false })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    store().selectBot(bot.id)
    store().toggleInfoPanel()
    await store().connectAccount(bot.activeAccountId)
    await store().openMainHermesChat(bot.id)
    await store().switchHermesSession(bot.id, 'other')
    await expect(store().startNewHermesSession(bot.id)).resolves.toBe(false)
    expect(rpc).not.toHaveBeenCalled()
    expect(connect).not.toHaveBeenCalled()
    expect(store().infoPanelOpen).toBe(false)
    expect(store().bots[0]?.activeSessionId).toBe('initial')
    expect(store().messages[bot.id]).toBe(messages)
  })

  it.each(['main', 'new', 'switch'] as const)('ignores a late %s response when the Profile is no longer listed', async action => {
    const reply = deferred<unknown>()
    const rpc = vi.fn().mockReturnValue(reply.promise)
    useBotStore.setState({ bots: [dashboard], messages: { [bot.id]: [chatMessage('retained')] } })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const pending = action === 'main' ? store().openMainHermesChat(bot.id)
      : action === 'new' ? store().startNewHermesSession(bot.id) : store().switchHermesSession(bot.id, 'other')
    const session = store().bots[0]!
    const history = store().messages[bot.id]
    expect(rpc).toHaveBeenCalledOnce()
    useBotStore.setState({ bots: [{ ...session, hermesProfileMissing: true }] })
    reply.resolve(action === 'main' ? { ok: true, data: [{ id: 'late', title: 'Bot Chat' }] }
      : action === 'new' ? { ok: true, data: { id: 'late' } } : hermesHistoryResponse('late'))
    await pending

    expect(rpc).toHaveBeenCalledOnce()
    expect(store().bots[0]?.activeSessionId).toBe(session.activeSessionId)
    expect(store().messages[bot.id]).toBe(history)
  })

  it('does not archive a failed send when leaving a just-deleted session', async () => {
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value)
    })
    mockHermesSend(async () => { throw new Error('Offline fixture') })
    vi.stubGlobal('window', { electron: { hermes: { rpc: async () => hermesHistoryResponse('main') } } })
    await store().sendMessage(bot.id, 'deleted text')
    expect(store().messages[bot.id]?.[0]?.delivery).toBe('failed')
    store().clearHermesSessionCache(bot.activeAccountId, bot.activeSessionId!)
    await store().switchHermesSession(bot.id, 'main')
    flushWorkspacePersistence()
    expect(values.get('hermes-bot-workspace-v1')).not.toContain('deleted text')
    await useBotStore.persist.rehydrate()
    expect(store().messages[bot.id]?.map(row => row.text)).toEqual(['main'])
  })

  it('ignores a send failure returned after its session was deleted', async () => {
    const receipt = deferred<SendReceipt>()
    const send = mockHermesSend(() => receipt.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc: async () => hermesHistoryResponse('main') } } })
    const pending = store().sendMessage(bot.id, 'late failure')
    expect(send).toHaveBeenCalledTimes(1)
    store().clearHermesSessionCache(bot.activeAccountId, bot.activeSessionId!)
    await store().switchHermesSession(bot.id, 'main')
    receipt.reject(new Error('Offline fixture'))
    await pending
    expect(store().inactiveFailedMessages).toEqual({})
    expect(store().messages[bot.id]?.map(row => row.text)).toEqual(['main'])
  })

  it('clears only the deleted background account/session after a slow success without creating a replacement', async () => {
    const deleting = deferred<void>()
    const account = connected('hermes')
    const other = { ...bot, id: 'other', activeAccountId: 'account-b' }
    const deletedScope = composerScope(bot)
    const otherScope = composerScope(other)
    useBotStore.setState({ bots: [{ ...bot, hermesPreview: { sessionId: 'initial', text: 'removed', createdAt: 1 } }, other],
      accounts: { [account.id]: account, 'account-b': connected('hermes', 'account-b') },
      messages: { [bot.id]: [chatMessage('deleted transcript')], other: [chatMessage('current transcript', { botId: other.id, accountId: 'account-b' })] } })
    composerDrafts.set(deletedScope, 'deleted draft')
    composerDrafts.set(otherScope, 'unrelated draft')
    const rpc = vi.fn().mockResolvedValue(hermesHistoryResponse('unexpected'))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    try {
      const finishing = deleting.promise.then(() => store().finishHermesSessionDeletion(bot.id, account.id, 'initial'))
      store().selectBot(other.id)
      deleting.resolve(undefined)
      await finishing
      expect(store().selectedBotId).toBe(other.id)
      expect(store().bots[1]?.activeSessionId).toBe('initial')
      expect(store().messages[other.id]?.[0]?.text).toBe('current transcript')
      expect(composerDrafts.get(otherScope)).toBe('unrelated draft')
      store().selectBot(bot.id)
      expect(store().bots[0]?.activeSessionId).toBeUndefined()
      expect(store().bots[0]?.hermesPreview).toBeUndefined()
      expect(store().messages[bot.id]).toBeUndefined()
      expect(composerDrafts.get(deletedScope)).toBeUndefined()
      expect(rpc).not.toHaveBeenCalled()
    } finally { composerDrafts.delete(otherScope); composerDrafts.delete(deletedScope) }
  })

  it('rejects a stale selection after a slow delete even after switching away and back, but keeps the same ID on another account', async () => {
    const other = { ...bot, id: 'other', activeAccountId: 'account-b', activeSessionId: undefined }
    useBotStore.setState({ bots: [bot, other], messages: { [bot.id]: [chatMessage('visible-initial')] }, accounts: {
      [bot.activeAccountId]: connected('hermes'), 'account-b': connected('hermes', 'account-b')
    } })
    const deleting = deferred<{ ok: boolean }>()
    const rpc = vi.fn(({ op, sessionId }: { accountId: string; op: string; sessionId: string }) => op === 'deleteSession'
      ? deleting.promise : Promise.resolve(hermesHistoryResponse(sessionId)))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const finishing = rpc({ accountId: 'account-a', op: 'deleteSession', sessionId: 'initial' }).then(reply => {
      if (reply.ok) return store().finishHermesSessionDeletion(bot.id, bot.activeAccountId, 'initial')
    })
    store().selectBot(other.id)
    store().selectBot(bot.id)
    await store().switchHermesSession(bot.id, 'kept')
    deleting.resolve({ ok: true })
    await finishing

    await store().switchHermesSession(bot.id, 'initial')
    expect(store().selectedBotId).toBe(bot.id)
    expect(store().bots[0]?.activeSessionId).toBe('kept')
    expect(store().messages[bot.id]?.[0]?.id).toBe('kept')
    store().selectBot(other.id)
    await store().switchHermesSession(other.id, 'initial')
    expect(store().bots[1]?.activeSessionId).toBe('initial')
    expect(rpc.mock.calls.map(([request]) => request)).toEqual([
      { accountId: 'account-a', op: 'deleteSession', sessionId: 'initial' },
      { accountId: 'account-a', op: 'getSessionMessages', sessionId: 'kept' },
      { accountId: 'account-b', op: 'getSessionMessages', sessionId: 'initial' }
    ])
  })

  it.each(['list', 'history'] as const)('does not adopt a deleted main session from an in-flight %s response', async phase => {
    useBotStore.setState({ bots: [{ ...bot, activeSessionId: undefined }] })
    const list = deferred<unknown>()
    const history = deferred<unknown>()
    const rpc = vi.fn(({ op }: { op: string }) => op === 'listSessions' ? list.promise : history.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const discovering = store().refreshHermesChat(bot.id)
    const stale = { ok: true, data: [{ id: 'initial', title: 'Bot Chat' }] }
    if (phase === 'history') {
      list.resolve(stale)
      await Promise.resolve()
      expect(rpc).toHaveBeenCalledTimes(2)
      expect(store().bots[0]?.hermesPreview?.sessionId).toBe('initial')
    }
    await store().finishHermesSessionDeletion(bot.id, bot.activeAccountId, 'initial')
    list.resolve(stale)
    history.resolve(hermesHistoryResponse('removed-history'))
    await discovering
    expect(store().bots[0]?.activeSessionId).toBeUndefined()
    expect(store().bots[0]?.hermesPreview).toBeUndefined()
    expect(store().messages[bot.id]).toBeUndefined()
    expect(rpc.mock.calls.map(([request]) => request.op)).toEqual(phase === 'list' ? ['listSessions'] : ['listSessions', 'getSessionMessages'])
  })

  it.each(['main', 'only-deleted-main', 'switched', 'returned-before-receipt'] as const)('keeps foreground deletion recovery scoped (%s)', async outcome => {
    useBotStore.setState({ bots: [{ ...bot, hermesFace: { profile: 'default', group: 'group', title: 'fixture', shape: 'round', color: 'ink', animated: false } }] })
    const discovery = deferred<unknown>()
    const rpc = vi.fn(({ op }: { op: string }) => op === 'listSessions' ? discovery.promise
      : Promise.resolve(op === 'createSession' ? { ok: true, data: { id: 'draft_replacement' } } : hermesHistoryResponse('main-history')))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const receipt = deferred<void>()
    const recovery = receipt.promise.then(() => store().finishHermesSessionDeletion(bot.id, bot.activeAccountId, 'initial'))
    if (outcome === 'returned-before-receipt') {
      store().selectBot('elsewhere'); store().selectBot(bot.id)
      // The combined online fixture reads the selected session BEFORE its deletion receipt.
      expect(rpc.mock.calls.map(([req]) => req)).toEqual([expect.objectContaining({ accountId: bot.activeAccountId, op: 'getSessionMessages', sessionId: 'initial' })])
    } else expect(rpc).not.toHaveBeenCalled()
    const readsBeforeReceipt = rpc.mock.calls.length
    receipt.resolve(undefined)
    await Promise.resolve()
    if (outcome === 'switched') store().selectBot('elsewhere')
    const create = outcome === 'only-deleted-main'
    discovery.resolve({ ok: true, data: [{ id: 'initial', title: 'Bot Chat' },
      ...(create ? [] : [{ id: 'main', title: 'Bot Chat' }])] })
    await recovery
    expect(rpc.mock.calls.slice(readsBeforeReceipt).map(([request]) => request.op)).toEqual(outcome === 'switched' ? ['listSessions']
      : ['listSessions', create ? 'createSession' : 'getSessionMessages'])
    expect(store().bots[0]?.activeSessionId).toBe(outcome === 'switched' ? undefined : create ? 'draft_replacement' : 'main')
    if (outcome === 'switched') expect(store().selectedBotId).toBe('elsewhere')
  })

  it.each([true, false])('discards main chat discovery from the deleted session’s old login (ok=%s)', async ok => {
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'group', title: 'fixture', shape: 'round', color: 'ink', animated: false
    } }] })
    const discovery = deferred<unknown>()
    const rpc = vi.fn(({ op }: { op: string }) => op === 'listSessions' ? discovery.promise
      : Promise.resolve(hermesHistoryResponse('old login history')))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const recovery = store().finishHermesSessionDeletion(bot.id, bot.activeAccountId, 'initial')
    expect(rpc.mock.calls.map(([request]) => request.op)).toEqual(['listSessions'])
    invalidateHermesLogin([bot.activeAccountId])
    discovery.resolve({ ok, data: [{ id: 'old-main', title: 'Bot Chat' }] })
    await recovery
    expect(rpc.mock.calls.map(([request]) => request.op)).toEqual(['listSessions'])
    expect(store().bots[0]?.activeSessionId).toBeUndefined()
    expect(store().chatActionErrors[bot.id]).toBeUndefined()
  })

  it('discovers the existing Bot Chat on open and reads new messages from that session', async () => {
    useBotStore.setState({ bots: [{ ...bot, activeSessionId: undefined }] })
    const rpc = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: [{ id: 'job', title: 'Cron' }, { id: 'old', title: 'Bot Chat' }] })
      .mockResolvedValueOnce(hermesHistoryResponse('previous'))
      .mockResolvedValueOnce({ ok: true, data: [row('previous'), row('external')] })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    await store().refreshHermesChat(bot.id)
    await store().refreshHermesChat(bot.id)
    expect(store().bots[0]?.activeSessionId).toBe('old')
    expect(store().messages[bot.id]?.map(m => m.id)).toEqual(['previous', 'external'])
    expect(rpc.mock.calls.map(([r]) => r.op)).toEqual(['listSessions', 'getSessionMessages', 'getSessionMessages'])
  })

  it('rejects late poll results after a manual switch and leaves new drafts alone', async () => {
    const pending = deferred<unknown>()
    const rpc = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(hermesHistoryResponse('chosen'))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const polling = store().refreshHermesChat(bot.id)
    await store().switchHermesSession(bot.id, 'manual')
    pending.resolve(hermesHistoryResponse('stale'))
    await polling
    expect(store().messages[bot.id]?.map(m => m.id)).toEqual(['chosen'])
    useBotStore.setState({ bots: [{ ...bot, activeSessionId: 'draft_test' }] })
    await store().refreshHermesChat(bot.id)
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('reads a lightweight sidebar preview without selecting that bot or replacing its messages', async () => {
    const rpc = vi.fn().mockResolvedValueOnce(hermesHistoryResponse('latest'))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    await store().refreshHermesChat(bot.id, true)
    expect(store().bots[0]?.hermesPreview).toMatchObject({ sessionId: 'initial', text: 'latest' })
    expect(store().messages[bot.id]).toBeUndefined()
    expect(rpc).toHaveBeenCalledWith({ accountId: 'account-a', op: 'getSessionMessages', sessionId: 'initial', previewOnly: true })
  })

  it('rediscovers the main sidebar preview when the previous session is archived', async () => {
    let now = 10_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    useBotStore.setState({ bots: [{ ...bot, activeSessionId: undefined }], selectedBotId: 'another-bot' })
    const rpc = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: [{ id: 'old', title: 'Bot Chat' }] })
      .mockResolvedValueOnce(hermesHistoryResponse('old preview'))
      .mockResolvedValueOnce(hermesHistoryResponse('updated old preview'))
      .mockResolvedValueOnce({ ok: true, data: [
        { id: 'old', title: 'Bot Chat', archived: true },
        { id: 'new', title: 'Bot Chat' }
      ] })
      .mockResolvedValueOnce(hermesHistoryResponse('new preview'))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    await store().refreshHermesChat(bot.id, true)
    now += 5_000
    await store().refreshHermesChat(bot.id, true)
    expect(store().bots[0]?.hermesPreview).toMatchObject({ sessionId: 'old', text: 'updated old preview' })
    now += 5 * 60_000
    await store().refreshHermesChat(bot.id, true)
    expect(store().bots[0]?.hermesPreview).toMatchObject({ sessionId: 'new', text: 'new preview' })
    expect(store().bots[0]?.activeSessionId).toBeUndefined()
    expect(rpc.mock.calls.map(([request]) => request.op)).toEqual([
      'listSessions', 'getSessionMessages', 'getSessionMessages', 'listSessions', 'getSessionMessages'
    ])
  })

  it.each([false, true])('refreshes a remote turn change after an older history read finishes (previewOnly=%s)', async previewOnly => {
    if (previewOnly) useBotStore.setState({ selectedBotId: 'another-bot' })
    const pending = deferred<ReturnType<typeof hermesHistoryResponse>>()
    const rpc = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(hermesHistoryResponse('new reply'))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const olderRead = store().refreshHermesChat(bot.id, previewOnly)
    await store().refreshHermesChat(bot.id, previewOnly, true)
    await store().refreshHermesChat(bot.id, previewOnly, true)
    expect(rpc).toHaveBeenCalledTimes(1)
    pending.resolve(hermesHistoryResponse('old reply'))
    await olderRead

    await vi.waitFor(() => {
      const latest = previewOnly ? store().bots[0]?.hermesPreview?.text : store().messages[bot.id]?.at(-1)?.text
      expect(latest).toBe('new reply')
    })
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('clears the previous transcript before reading a different Hermes session and retries a failed or invalid read', async () => {
    const pending = deferred<unknown>()
    const rpc = vi.fn().mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ok: true, data: { invalid: true } })
      .mockResolvedValueOnce(hermesHistoryResponse('recovered'))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({ messages: { [bot.id]: [chatMessage('different conversation')] } })

    const switching = store().switchHermesSession(bot.id, 'other-session')
    expect(store().messages[bot.id]).toEqual([])
    await store().refreshHermesChat(bot.id)
    expect(rpc).toHaveBeenCalledTimes(1)
    pending.resolve({ ok: false, status: 503, message: 'Unavailable' })
    await switching
    expect(store().bots[0]?.activeSessionId).toBe('other-session')
    expect(store().chatActionErrors[bot.id]).toContain('对话同步失败')

    await store().refreshHermesChat(bot.id)
    expect(store().messages[bot.id]).toEqual([])
    expect(store().chatActionErrors[bot.id]).toContain('对话同步失败')
    await store().refreshHermesChat(bot.id)
    expect(store().messages[bot.id]?.map(m => m.id)).toEqual(['recovered'])
    expect(store().chatActionErrors[bot.id]).toBeUndefined()
  })

  it('waits for remote work to finish before marking a synced response unread', async () => {
    const tracked = { ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }
    useBotStore.setState({ bots: [tracked], hermesReplies: {} })
    const scope = JSON.stringify([bot.id, bot.activeAccountId, bot.activeSessionId])
    let live = 'idle'
    const assistant = (id: string, createdAt: number) => ({ id, createdAt, text: id, role: 'assistant' })
    const history = [assistant('prior-reply', 100)]
    const rpc = vi.fn(async request => ({ ok: true, data: request.op === 'sessionLiveStatus' ? live : [...history] }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    await store().refreshHermesChat(bot.id)
    expect(store().hermesReplies[scope]).toMatchObject({ id: 'prior-reply', unread: false })
    live = 'working'
    history.push(assistant('new-reply', 200))
    await store().refreshHermesChat(bot.id)
    expect(store().hermesReplies[scope]).toMatchObject({ id: 'prior-reply', unread: false })
    live = 'idle'
    await store().refreshHermesChat(bot.id)
    expect(store().hermesReplies[scope]).toMatchObject({ id: 'new-reply', unread: true })
    store().readHermesReply(scope, 'prior-reply')
    expect(store().hermesReplies[scope]?.unread).toBe(true)
    store().readHermesReply(scope, 'new-reply')
    await store().refreshHermesChat(bot.id)
    expect(store().hermesReplies[scope]?.unread).toBe(false)
  })

  it('writes the stored history ID after the visible live reply was read', async () => {
    const tracked = { ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }
    useBotStore.setState({ bots: [tracked], selectedBotId: bot.id, hermesReplies: {} })
    const scope = JSON.stringify([bot.id, bot.activeAccountId, bot.activeSessionId])
    const createdAt = Date.now()
    const rpc = vi.fn(async request => ({ ok: true, data: request.op === 'getSessionMessages'
      ? { messages: [{ id: 'stored', text: 'New reply', role: 'assistant', createdAt }], lastReadAt: 0 } : 'idle' }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    store().receiveMessage({ id: 'live', accountId: bot.activeAccountId, conversationId: bot.id,
      sessionId: bot.activeSessionId, text: 'New reply', createdAt })
    store().readHermesReply(scope, 'live')
    await store().refreshHermesChat(bot.id)
    expect(rpc).toHaveBeenCalledWith({ accountId: bot.activeAccountId, op: 'markSessionRead',
      sessionId: bot.activeSessionId, replyId: 'stored' })
    expect(store().hermesReplies[scope]).toMatchObject({ id: 'stored', unread: false })
  })

  it('uses the gateway unread flag on startup and clears only the visible, confirmed reply', async () => {
    const tracked = { ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }
    useBotStore.setState({ bots: [tracked], selectedBotId: bot.id, hermesReplies: {} })
    const scope = JSON.stringify([bot.id, bot.activeAccountId, bot.activeSessionId])
    let lastReadAt = 0
    let live = 'working'
    const times = 1_780_000_000_000
    const history = [{ id: 'gateway-reply', text: 'Completed reply', createdAt: times, role: 'assistant' }]
    const write = deferred<{ ok: true }>()
    const rpc = vi.fn(async request => {
      if (request.op === 'markSessionRead') return write.promise
      if (request.op === 'sessionLiveStatus') return { ok: true, data: live }
      return { ok: true, data: { messages: [...history], lastReadAt } }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    await store().refreshHermesChat(bot.id)
    expect(store().hermesReplies[scope]?.unread).not.toBe(true)
    live = 'idle'
    await store().refreshHermesChat(bot.id)
    await vi.waitFor(() => expect(store().hermesReplies[scope]).toMatchObject({ id: 'gateway-reply', unread: true }))
    lastReadAt = (times + 500) / 1000
    await store().refreshHermesChat(bot.id, true)
    expect(store().hermesReplies[scope]?.unread).toBe(false)
    history.push({ id: 'next-reply', role: 'assistant', text: 'New reply', createdAt: times + 1000 })
    await store().refreshHermesChat(bot.id)
    await vi.waitFor(() => expect(store().hermesReplies[scope]).toMatchObject({ id: 'next-reply', unread: true }))
    store().readHermesReply(scope, 'gateway-reply')
    expect(rpc.mock.calls.some(([req]) => req.op === 'markSessionRead')).toBe(false)
    store().readHermesReply(scope, 'next-reply')
    expect(rpc).toHaveBeenCalledWith({
      accountId: bot.activeAccountId, op: 'markSessionRead', sessionId: bot.activeSessionId, replyId: 'next-reply'
    })
    await store().refreshHermesChat(bot.id)
    expect(store().hermesReplies[scope]?.unread).toBe(false)
    write.resolve({ ok: true })
    lastReadAt = (times + 1500) / 1000
    await store().refreshHermesChat(bot.id)
    expect(store().hermesReplies[scope]?.unread).toBe(false)
  })

  it('keeps a remote read acknowledgement when an older sidebar preview arrives late', async () => {
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }], hermesReplies: {} })
    const scope = JSON.stringify([bot.id, bot.activeAccountId, bot.activeSessionId])
    const response = (id: string, unread: boolean) => ({
      ok: true, data: { unread, messages: [{ ...row(id), role: 'assistant' }] }
    })
    const stale = deferred<ReturnType<typeof response>>()
    const history = vi.fn().mockResolvedValueOnce(response('seen-elsewhere', true)).mockReturnValueOnce(stale.promise)
      .mockResolvedValueOnce(response('seen-elsewhere', false)).mockResolvedValueOnce(response('new-reply', true))
    const rpc = vi.fn(request => request.op === 'sessionLiveStatus' ? Promise.resolve({ ok: true, data: 'idle' }) : history())
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    await store().refreshHermesChat(bot.id, true)
    await vi.waitFor(() => expect(store().hermesReplies[scope]?.unread).toBe(true))
    const preview = store().refreshHermesChat(bot.id, true)
    await store().refreshHermesChat(bot.id)
    expect(store().hermesReplies[scope]).toMatchObject({ id: 'seen-elsewhere', unread: false })
    stale.resolve(response('seen-elsewhere', true))
    await preview
    expect(store().hermesReplies[scope]).toMatchObject({ id: 'seen-elsewhere', unread: false })

    await store().refreshHermesChat(bot.id, true)
    await vi.waitFor(() => expect(store().hermesReplies[scope]).toMatchObject({ id: 'new-reply', unread: true }))
    expect(rpc.mock.calls.some(([request]) => request.op === 'markSessionRead')).toBe(false)
  })

  it('still merges a slow full history without replacing the newer reply tracked by the preview', async () => {
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }], hermesReplies: {} })
    const scope = JSON.stringify([bot.id, bot.activeAccountId, bot.activeSessionId])
    const response = (ids: string[], unread: boolean) => ({
      ok: true, data: { unread, messages: ids.map(id => ({ ...row(id), role: 'assistant' })) }
    })
    const olderHistory = deferred<ReturnType<typeof response>>()
    const rpc = vi.fn(request => request.op === 'sessionLiveStatus' ? Promise.resolve({ ok: true, data: 'idle' })
      : request.previewOnly ? Promise.resolve(response(['new-reply'], true)) : olderHistory.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const full = store().refreshHermesChat(bot.id)
    await store().refreshHermesChat(bot.id, true)
    await vi.waitFor(() => expect(store().hermesReplies[scope]).toMatchObject({ id: 'new-reply', unread: true }))
    olderHistory.resolve(response(['earlier-reply', 'previous-reply'], false))
    await full
    expect(store().messages[bot.id]?.map(message => message.id)).toEqual(['earlier-reply', 'previous-reply'])
    expect(store().hermesReplies[scope]).toMatchObject({ id: 'new-reply', unread: true })
    expect(store().bots[0]?.hermesPreview?.text).toBe('new-reply')
  })

  it('does not publish an old idle confirmation after a newer response preserved the read state', async () => {
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }], hermesReplies: {} })
    const scope = JSON.stringify([bot.id, bot.activeAccountId, bot.activeSessionId])
    const message = { ...row('already-read'), role: 'assistant' }
    const idle = deferred<{ ok: true; data: 'idle' }>()
    let unread = false
    const rpc = vi.fn(request => request.op === 'sessionLiveStatus'
      ? idle.promise : Promise.resolve({ ok: true, data: { unread, messages: [message] } }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    await store().refreshHermesChat(bot.id, true)
    const known = store().hermesReplies[scope]
    unread = true
    await store().refreshHermesChat(bot.id, true)
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'sessionLiveStatus' }))
    unread = false
    await store().refreshHermesChat(bot.id)
    expect(store().hermesReplies[scope]).toBe(known)
    idle.resolve({ ok: true, data: 'idle' })
    await idle.promise
    expect(store().hermesReplies[scope]).toBe(known)
  })

  it('polls only recent Dashboard messages and falls back to a full page when the cached history does not overlap', async () => {
    const times = 1_780_000_000_000
    const message = (index: number) => ({ ...row(`history-${index}`), createdAt: times + index * 2000 })
    const rpc = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: Array.from({ length: 35 }, (_, i) => message(i)) })
      .mockResolvedValueOnce({ ok: true, data: [message(34), message(35)] })
      .mockResolvedValueOnce({ ok: true, data: [message(38), message(39)] })
      .mockResolvedValueOnce({ ok: true, data: [message(35), message(36), message(37), message(38), message(39)] })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })

    await store().refreshHermesChat(bot.id)
    await store().refreshHermesChat(bot.id)
    expect(store().messages[bot.id]?.map(m => m.id)).toEqual(Array.from({ length: 36 }, (_, i) => `history-${i}`))
    await store().refreshHermesChat(bot.id)
    expect(store().messages[bot.id]?.map(m => m.id)).toEqual(Array.from({ length: 40 }, (_, i) => `history-${i}`))
    expect(rpc.mock.calls.map(([args]) => args.offset)).toEqual([0, 0, 0, undefined])
  })

  it('opens the recent page, then prepends only older rows from an overlapping page', async () => {
    const recent = Array.from({ length: 30 }, (_, index) => ({ ...row(`hermes_${index + 22}`), createdAt: (index + 22) * 2_000 }))
    const earlier = Array.from({ length: 30 }, (_, index) => ({ ...row(`hermes_${index}`), createdAt: index * 2_000 }))
    const rpc = vi.fn().mockResolvedValueOnce({ ok: true, data: { messages: recent, nextOffset: 30 } })
      .mockResolvedValueOnce({ ok: true, data: { messages: earlier, nextOffset: 52 } })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })

    await store().refreshHermesChat(bot.id)
    expect(store().messages[bot.id]).toHaveLength(30)
    expect(await store().loadEarlierHermesChat(bot.id)).toBe(22)
    expect(store().messages[bot.id]?.map(message => message.id)).toEqual(
      Array.from({ length: 52 }, (_, index) => `hermes_${index}`))
    expect(rpc.mock.calls.map(([args]) => args.offset)).toEqual([0, 22])
  })

  it('keeps paging past the 500 messages fetched for search or sharing', async () => {
    const messages = Array.from({ length: 560 }, (_, index) => ({ ...row(`hermes_${index}`), createdAt: index * 2_000 }))
    const rpc = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { messages: messages.slice(-30), nextOffset: 30 } })
      .mockResolvedValueOnce({ ok: true, data: { messages: messages.slice(-500), nextOffset: 500 } })
      .mockResolvedValueOnce({ ok: true, data: { messages: messages.slice(38, 68), nextOffset: 522 } })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })

    await store().refreshHermesChat(bot.id)
    expect(await store().loadEarlierHermesChat(bot.id, true)).toBe(470)
    expect(await store().loadEarlierHermesChat(bot.id, true)).toBe(0)
    expect(await store().loadEarlierHermesChat(bot.id)).toBe(22)
    expect(store().messages[bot.id]?.map(message => message.id)).toEqual(messages.slice(38).map(message => message.id))
    expect(rpc.mock.calls.map(([args]) => [args.offset, args.archiveWindow])).toEqual([
      [0, undefined], [undefined, true], [492, undefined]
    ])
  })

  it('keeps already loaded older messages when search or sharing backfills the last 500 gateway rows', async () => {
    const history = Array.from({ length: 650 }, (_, index) => ({
      ...row('hermes_' + index), createdAt: 1_780_000_000_000 + index
    }))
    const dashboardBot = { ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } } satisfies Bot
    const scope = hermesConversationScope(dashboardBot)
    const loaded = history.slice(-558)
    const rpc = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { messages: history.slice(-500), nextOffset: 500 } })
      .mockResolvedValueOnce({ ok: true, data: { messages: history.slice(70, 100), nextOffset: 580 } })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({
      bots: [dashboardBot],
      messages: { [bot.id]: hermesHistory(loaded, bot.id, bot.activeAccountId)! },
      hermesHistoryOffsets: { [scope]: 558 }
    })

    expect(await store().loadEarlierHermesChat(bot.id, true)).toBe(0)
    expect(store().messages[bot.id]?.map(message => message.id)).toEqual(loaded.map(message => message.id))
    expect(await store().loadEarlierHermesChat(bot.id)).toBe(22)
    expect(store().messages[bot.id]?.map(message => message.id)).toEqual(history.slice(70).map(message => message.id))
    expect(rpc.mock.calls.map(([request]) => request.offset)).toEqual([undefined, 550])
  })

  it('keeps the gateway turn order when the reply timestamp predates its prompt', async () => {
    const user = { ...row('prompt'), createdAt: 10_200, text: 'Which file?' }
    const reply = { id: 'answer', role: 'assistant', createdAt: 10_000, text: 'This is the file.' }
    const next = { ...row('next'), createdAt: 9_999 }
    const history = [user, reply, next]
    const rpc = vi.fn().mockResolvedValue({ ok: true, data: history })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    await store().switchHermesSession(bot.id, 'remote-order')
    expect(store().messages[bot.id]?.map(message => message.id)).toEqual(['prompt', 'answer', 'next'])
    await store().refreshHermesChat(bot.id)
    expect(store().messages[bot.id]?.map(message => message.id)).toEqual(['prompt', 'answer', 'next'])
  })

  it('keeps the most recently selected Hermes history when requests finish out of order', async () => {
    const first = deferred<ReturnType<typeof hermesHistoryResponse>>()
    const second = deferred<ReturnType<typeof hermesHistoryResponse>>()
    const rpc = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const firstLoad = store().switchHermesSession(bot.id, 'session-a')
    const secondLoad = store().switchHermesSession(bot.id, 'session-b')
    second.resolve(hermesHistoryResponse('message-b'))
    await secondLoad
    first.resolve(hermesHistoryResponse('message-a'))
    await firstLoad

    expect(store().bots[0]?.activeSessionId).toBe('session-b')
    expect(store().messages[bot.id]?.map((m) => m.id)).toEqual(['message-b'])
  })

  it('restores each session quote and sends the complete indented follow-up to its owner', async () => {
    const rpc = vi.fn(async () => ({ ok: true, data: [] }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const send = mockHermesSend(async () => ({ messageId: 'sent', acceptedAt: Date.now() }))
    const quote = { messageId: 'one', entryId: 'one', quote: 'first quote', role: 'bot' as const }
    store().setReplyTarget(bot.id, quote)
    await store().switchHermesSession(bot.id, 'other')
    const otherScope = composerScope(store().bots[0]!)
    expect(store().replyingTo[otherScope]).toBeUndefined()
    store().setReplyTarget(bot.id, { ...quote, quote: 'other quote' })
    await store().switchHermesSession(bot.id, 'initial')
    expect(store().replyingTo[composerScope(bot)]).toEqual(quote)
    const source = '    first()\n    second()\n'
    await store().sendMessage(bot.id, source)
    expect(send.mock.calls[0]?.[0]).toMatchObject({ sessionId: 'initial', text: '> first quote\n\n' + source })
    expect(store().replyingTo[composerScope(bot)]).toBeUndefined()
    expect(store().replyingTo[otherScope]?.quote).toBe('other quote')
  })

  it('retries a failed older prompt as a single new turn directly before its answer', async () => {
    const failed = chatMessage('first', { delivery: 'failed' })
    const second = chatMessage('second', { delivery: 'sent' })
    const previousReply = chatMessage('answered second', { role: 'bot' })
    useBotStore.setState({ messages: { [bot.id]: [failed, second, previousReply] } })
    const send = mockHermesSend(async message => {
      store().receiveMessage({ accountId: message.accountId, conversationId: bot.id, sessionId: bot.activeSessionId,
        id: 'reply', text: 'answered first', createdAt: Date.now() })
      return { messageId: 'sent', acceptedAt: Date.now() }
    })
    await store().retryMessage(bot.id, failed.id)
    expect(send).toHaveBeenCalledOnce()
    expect(store().messages[bot.id]?.map(row => row.text)).toEqual(['second', 'answered second', 'first', 'answered first'])
  })

  it('clears a pending quote, active typing and busy activity when switching sessions within one bot', async () => {
    const account = { ...connected('hermes'), status: 'busy' as const }
    useBotStore.setState({ messages: { [bot.id]: [chatMessage('kept')] } })
    store().setReplyTarget(bot.id, { messageId: 'kept', entryId: 'kept', quote: 'old quote', role: 'user' })
    const response = deferred<unknown>()
    vi.stubGlobal('window', { electron: { hermes: { rpc: () => response.promise } } })
    const opening = store().startNewHermesSession(bot.id)
    // An old reply can begin after the idle check but before the creation receipt.
    useBotStore.setState({
      accounts: { [account.id]: account },
      typing: { [bot.id]: true },
      activity: { [account.id]: { code: 'work', text: 'Working', busy: true, emoji: null } }
    })
    response.resolve({ ok: true, data: { id: 'new' } })
    expect(await opening).toBe(true)

    expect(store().bots[0]?.activeSessionId).toBe('new')
    expect(store().messages[bot.id]).toEqual([])
    expect(store().replyingTo[composerScope(store().bots[0]!)]).toBeUndefined()
    expect(store().typing[bot.id]).toBeUndefined()
    expect(store().activity[account.id]).toBeUndefined()
    expect(store().accounts[account.id]?.status).toBe('online')
  })

  it('merges hermes history with messages sent and streamed during a history load', async () => {
    const history = deferred<unknown>()
    const account = connected('hermes')
    useBotStore.setState({
      bots: [{ ...bot, platformId: 'hermes' }], accounts: { [account.id]: account },
      messages: { [bot.id]: [chatMessage('old transcript')] }
    })
    mockHermesSend(async () => ({ acceptedAt: 10, messageId: 'sent', sessionId: 'selected' }))
    vi.stubGlobal('window', { electron: { hermes: { rpc: () => history.promise } } })
    const loading = store().switchHermesSession(bot.id, 'selected')
    const now = Date.now()
    await store().sendMessage(bot.id, 'repeat')
    await store().sendMessage(bot.id, 'repeat')
    store().applyMessageDelta('streaming', bot.id, account.id, 'current streaming text')
    store().applyMessageDelta('local-answer', bot.id, account.id, 'final snapshot with a different ID')
    const rows = [
      { ...row('history'), createdAt: now - 1000 },
      { ...row('stored-user'), text: 'repeat', createdAt: now },
      { ...row('streaming'), role: 'assistant', text: 'stale', createdAt: now },
      { ...row('remote-answer'), role: 'assistant', text: 'final snapshot with a different ID', createdAt: now },
      { ...row('later-history'), createdAt: now + 20_000 }
    ]
    history.resolve({ ok: true, data: rows })
    await loading
    const messages = store().messages[bot.id] ?? []
    expect(messages.map((message) => message.text)).toEqual([
      'history', 'repeat', 'repeat', 'current streaming text', 'final snapshot with a different ID', 'later-history'
    ])
    expect(messages.filter((message) => message.id === 'streaming')).toHaveLength(1)
    expect(messages.filter((message) => message.id === 'local-answer')).toHaveLength(1)
    expect(messages.filter((message) => message.text === 'repeat').map((message) => message.delivery)).toEqual(['sent', 'sent'])
  })

  it('does not let a pending Hermes creation undo a subsequent history selection', async () => {
    const pending = deferred<{ ok: boolean; data: { id: string } }>()
    const rpc = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(hermesHistoryResponse('kept'))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const creating = store().startNewHermesSession(bot.id)
    await store().switchHermesSession(bot.id, 'existing')
    pending.resolve({ ok: true, data: { id: 'new' } })
    await creating

    expect(store().bots[0]?.activeSessionId).toBe('existing')
    expect(store().messages[bot.id]?.map((m) => m.id)).toEqual(['kept'])
  })

  it('places a streaming Hermes reply after the steer as soon as a new frame arrives', () => {
    useBotStore.setState({ messages: { [bot.id]: [chatMessage('prompt')] } })
    const ids = () => store().messages[bot.id]!.map(row => row.id)
    const delta = (text: string) => store().applyMessageDelta('reply', bot.id, bot.activeAccountId, text)
    delta('Started')
    useBotStore.setState({ messages: { [bot.id]: [...store().messages[bot.id]!, chatMessage('steer', {
      hermesSteer: true, delivery: 'sent', createdAt: Date.now()
    })] } })
    delta('Started while streaming')
    expect(ids()).toEqual(['prompt', 'steer', 'reply'])
    store().receiveMessage({ id: 'reply', conversationId: bot.id, accountId: bot.activeAccountId,
      sessionId: bot.activeSessionId, text: 'Finished', createdAt: Date.now() })
    expect(ids()).toEqual(['prompt', 'steer', 'reply'])
  })

  it('ignores history from before an account switch, even after switching back', async () => {
    const pending = deferred<ReturnType<typeof hermesHistoryResponse>>()
    vi.stubGlobal('window', { electron: { hermes: { rpc: () => pending.promise } } })

    const loading = store().switchHermesSession(bot.id, 'session-a')
    store().setActiveAccount(bot.id, 'account-b')
    store().setActiveAccount(bot.id, 'account-a')
    pending.resolve(hermesHistoryResponse('stale'))
    await loading

    expect(store().messages[bot.id] ?? []).toEqual([])
  })

  it.each([true, false])('opens the current account independently of its obsolete discovery (old reply first: %s)', async oldFirst => {
    useBotStore.setState({ bots: [{ ...bot, activeSessionId: undefined }] })
    const old = deferred<unknown>()
    const current = deferred<unknown>()
    let discoveries = 0
    const rpc = vi.fn((request: { op: string; sessionId?: string }) => {
      if (request.op === 'listSessions') return ++discoveries === 1 ? old.promise : current.promise
      return Promise.resolve(hermesHistoryResponse(request.sessionId === 'current' ? 'current-history' : 'stale-history'))
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const oldLoad = store().refreshHermesChat(bot.id)
    store().setActiveAccount(bot.id, 'account-b')
    store().setActiveAccount(bot.id, 'account-a')
    const currentLoad = store().refreshHermesChat(bot.id, false, true)
    const oldResult = { ok: true, data: [{ id: 'obsolete', title: 'Bot Chat' }] }
    const currentResult = { ok: true, data: [{ id: 'current', title: 'Bot Chat' }] }
    try {
      expect(discoveries).toBe(2)
      if (oldFirst) {
        old.resolve(oldResult)
        await oldLoad
        await store().refreshHermesChat(bot.id)
        expect(discoveries).toBe(2)
      }
      current.resolve(currentResult)
      await currentLoad
      old.resolve(oldResult)
      await oldLoad
      expect(rpc.mock.calls.map(([request]) => request)).toEqual([
        expect.objectContaining({ op: 'listSessions' }), expect.objectContaining({ op: 'listSessions' }),
        expect.objectContaining({ op: 'getSessionMessages', sessionId: 'current' })
      ])
      expect(store().bots[0]?.activeSessionId).toBe('current')
      expect(store().messages[bot.id]?.map(message => message.text)).toEqual(['current-history'])
    } finally {
      old.resolve(oldResult)
      current.resolve(currentResult)
      await Promise.all([oldLoad, currentLoad])
    }
  })

  it('keeps a late send receipt and its message out of the newly selected session', async () => {
    const receipt = deferred<SendReceipt>()
    mockHermesSend(() => receipt.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc: async () => hermesHistoryResponse('selected-history') } } })

    const sending = store().sendMessage(bot.id, 'Hi')
    await store().switchHermesSession(bot.id, 'selected')
    receipt.resolve({ messageId: 'remote', acceptedAt: 1, sessionId: 'old-send-session' })
    await sending

    expect(store().bots[0]?.activeSessionId).toBe('selected')
    expect(store().messages[bot.id]?.map(message => message.id)).toEqual(['selected-history'])
  })

  it('adopts a session assigned by the current send', async () => {
    mockHermesSend(async () => ({ messageId: 'remote', acceptedAt: 1, sessionId: 'assigned-by-platform' }))

    await store().sendMessage(bot.id, 'Hi')

    expect(store().bots[0]?.activeSessionId).toBe('assigned-by-platform')
    expect(store().messages[bot.id]?.[0]?.delivery).toBe('sent')
  })

  it.each([false, true])('refreshes the forwarded transcript after an older read (background=%s)', async background => {
    const sending = deferred<{ ok: true; data: object }>()
    const reading = deferred<{ ok: true; data: object[] }>()
    const now = Date.now()
    const previousUser = { id: 'previous-prompt', role: 'user', text: 'Previous question', createdAt: now - 3000 }
    const previous = { id: 'previous-assistant', role: 'assistant', text: 'Repeated reply', createdAt: now - 2000 }
    const prompt = { id: 'forwarded-prompt', role: 'user', text: 'Forwarded question', createdAt: now }
    const delivered = { id: 'forwarded-assistant', role: 'assistant', text: 'Repeated reply', createdAt: now + 1 }
    let reads = 0
    const rpc = vi.fn(({ op }: { op: string }) => {
      if (op === 'sendMessage') return sending.promise
      if (op === 'getSessionMessages') {
        return ++reads === 1 ? reading.promise
          : Promise.resolve({ ok: true, data: [previousUser, previous, prompt, delivered] })
      }
      return Promise.resolve({ ok: true, data: 'idle' })
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => undefined } } })
    const unsub = hermesAdapter.subscribe(event => {
      if (event.type === 'message') store().receiveMessage(event.message)
    })
    useBotStore.setState({ selectedBotId: bot.id, bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }], messages: { [bot.id]: hermesHistory([previousUser, previous], bot.id, bot.activeAccountId)! } })

    const pending = store().refreshHermesChat(bot.id, background)
    const userSend = store().sendMessage(bot.id, 'Forwarded question')
    if (background) useBotStore.setState({ selectedBotId: 'another-bot' })
    const text = background ? '' : 'Repeated reply'
    sending.resolve({ ok: true, data: { messageId: 'forwarded', sessionId: 'initial', text, forwarded: true } })
    await userSend
    unsub()
    expect(store().messages[bot.id]?.find(message => message.text === prompt.text)?.delivery).toBe('sent')
    expect(reads).toBe(1)
    reading.resolve({ ok: true, data: [previousUser, previous] })
    await pending
    await vi.waitFor(() => expect(reads).toBe(2))
    if (background) {
      expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'initial', previewOnly: true }))
      expect(store().bots[0]?.hermesPreview?.createdAt).toBe(delivered.createdAt)
    } else {
      expect(store().messages[bot.id]?.map(message => message.id)).toEqual([previousUser.id, previous.id, prompt.id, delivered.id])
    }
  })

  it('sends queued prompts in order and keeps accepted turns open to text Steer', async () => {
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })
    const first = deferred<SendReceipt>()
    const second = deferred<SendReceipt>()
    const send = mockHermesSend(() => Promise.resolve({ messageId: 'done', acceptedAt: 1 }))
    send.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const rpc = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const original = store().sendMessage(bot.id, 'first')
    store().setTyping(bot.id, true)
    const queuedText = store().sendMessage(bot.id, 'second')
    expect(send).toHaveBeenCalledTimes(1)
    expect(store().messages[bot.id]?.map(message => message.delivery)).toEqual(['sending', 'queued'])

    send.mock.calls[0]![0].onAccepted?.()
    store().applyMessageDelta('reply', bot.id, bot.activeAccountId, 'Partial reply')
    const file = { id: 'file', name: 'note.txt', size: 2, mimeType: 'text/plain', dataBase64: 'SGk=' }
    const queuedFile = store().sendMessage(bot.id, '', [file])
    await store().sendMessage(bot.id, 'immediate steer')
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'steerMessage', sessionId: 'initial', text: 'immediate steer' }))
    store().applyMessageDelta('reply', bot.id, bot.activeAccountId, 'Updated reply')
    expect(store().messages[bot.id]?.map(message => message.text)).toEqual([
      'first', 'immediate steer', 'Updated reply', 'second', ''
    ])

    store().finishReply(bot.id)
    first.resolve({ messageId: 'first', acceptedAt: 1, sessionId: 'initial' })
    await original
    expect(send.mock.calls.map(([message]) => message.text)).toEqual(['first', 'second'])
    second.resolve({ messageId: 'second', acceptedAt: 1, sessionId: 'initial' })
    await Promise.all([queuedText, queuedFile])
    expect(send.mock.calls[2]![0]).toMatchObject({ text: '', attachments: [file], sessionId: 'initial' })
    expect(store().messages[bot.id]?.filter(message => message.role === 'user').map(message => message.delivery))
      .toEqual(['sent', 'sent', 'sent', 'sent'])
  })

  it('immediately rechecks a refused prompt and preserves the order of newer queued input', async () => {
    vi.useFakeTimers()
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })
    const status = deferred<{ ok: true; data: 'idle' }>()
    const send = mockHermesSend(async () => ({ messageId: 'done', acceptedAt: 1 }))
      .mockRejectedValueOnce(new AdapterError('session-busy', 'Previous turn active'))
    const rpc = vi.fn().mockReturnValue(status.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const first = store().sendMessage(bot.id, 'First')
    const second = store().sendMessage(bot.id, 'Second')
    await vi.advanceTimersByTimeAsync(0)
    expect(rpc).toHaveBeenCalledExactlyOnceWith({
      accountId: bot.activeAccountId, op: 'sessionLiveStatus', sessionId: 'initial'
    })
    expect(send.mock.calls.map(([message]) => message.text)).toEqual(['First'])

    status.resolve({ ok: true, data: 'idle' })
    await vi.advanceTimersByTimeAsync(0)
    await Promise.all([first, second])
    expect(send.mock.calls.map(([message]) => message.text)).toEqual(['First', 'First', 'Second'])
    expect(store().messages[bot.id]?.map(message => [message.text, message.delivery]))
      .toEqual([['First', 'sent'], ['Second', 'sent']])
  })

  it('waits and sends once when a live gateway turn rejected the prompt before submission', async () => {
    vi.useFakeTimers()
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })
    const send = mockHermesSend(async () => ({ messageId: 'done', acceptedAt: 1 }))
      .mockRejectedValueOnce(new AdapterError('session-busy', 'Previous turn active'))
    const rpc = vi.fn().mockResolvedValueOnce({ ok: true, data: 'waiting' })
      .mockRejectedValueOnce(new Error('Fixture network disconnected'))
      .mockResolvedValueOnce({ ok: true, data: 'idle' })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const queued = store().sendMessage(bot.id, 'Follow-up')
    await vi.advanceTimersByTimeAsync(0)
    expect(store().messages[bot.id]?.[0]).toMatchObject({ delivery: 'queued', error: '上一轮正在等待操作，完成后自动发送' })
    expect(send).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(4_999)
    expect(rpc).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(store().messages[bot.id]?.[0]).toMatchObject({ delivery: 'queued', error: expect.stringContaining('网关状态') })
    expect(send).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(9_999)
    expect(rpc).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    await queued
    expect(send.mock.calls.map(([message]) => [message.text, message.sessionId])).toEqual([
      ['Follow-up', 'initial'], ['Follow-up', 'initial']
    ])
    expect(store().messages[bot.id]?.[0]).toMatchObject({ delivery: 'sent' })
  })

  it('backs off when an idle snapshot is followed by another pre-submission refusal', async () => {
    vi.useFakeTimers()
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })
    const send = mockHermesSend(async () => ({ messageId: 'done', acceptedAt: 1 }))
      .mockRejectedValueOnce(new AdapterError('session-busy', 'Previous turn active'))
      .mockRejectedValueOnce(new AdapterError('session-busy', 'Resume still sees the previous turn'))
    const rpc = vi.fn().mockResolvedValue({ ok: true, data: 'idle' })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const queued = store().sendMessage(bot.id, 'Follow-up')
    await vi.advanceTimersByTimeAsync(0)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(2)
    expect(store().messages[bot.id]?.[0]?.delivery).toBe('queued')
    await vi.advanceTimersByTimeAsync(4_999)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(1)
    await queued
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(send).toHaveBeenCalledTimes(3)
    expect(store().messages[bot.id]?.[0]?.delivery).toBe('sent')
  })

  it('combines rapid desktop sends and appends the next text to the original pending turn', async () => {
    vi.useFakeTimers()
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: true
    } }] })
    const first = deferred<SendReceipt>()
    const send = mockHermesSend(async message => ({ messageId: 'next', acceptedAt: 1, sessionId: message.sessionId }))
      .mockReturnValueOnce(first.promise)
    const rpc = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const original = store().sendMessage(bot.id, 'First', undefined, true)
    await vi.advanceTimersByTimeAsync(300)
    store().keepHermesSendWindow(bot.id)
    await vi.advanceTimersByTimeAsync(300)
    const second = store().sendMessage(bot.id, 'Second', undefined, true)
    const third = store().sendMessage(bot.id, 'Third', undefined, true)
    expect(store().messages[bot.id]).toMatchObject([{ text: 'First\n\nSecond\n\nThird', delivery: 'sending' }])
    expect(store().messages[bot.id]?.[0]?.error).toBeUndefined()
    await vi.advanceTimersByTimeAsync(349)
    expect(send).toHaveBeenCalledTimes(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![0].text).toBe('First\n\nSecond\n\nThird')

    store().setTyping(bot.id, true)
    const more = store().sendMessage(bot.id, 'After submit', undefined, true)
    await more
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'steerMessage', text: 'After submit', sessionId: 'initial' }))
    expect(send).toHaveBeenCalledTimes(1)
    first.resolve({ messageId: 'first', acceptedAt: 1, sessionId: 'initial' })
    await Promise.all([original, second, third])
    expect(store().messages[bot.id]?.map(message => message.delivery)).toEqual(['sent', 'sent'])
  })

  it.each(['text', 'file', 'quote'] as const)('keeps later input behind a promoted %s without changing the selected message', async kind => {
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: true
    } }] })
    const active = deferred<SendReceipt>()
    const send = mockHermesSend(async message => ({ messageId: 'next', acceptedAt: 1, sessionId: message.sessionId }))
      .mockReturnValueOnce(active.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc: async () => ({ ok: true, data: [] }) } } })
    const original = store().sendMessage(bot.id, 'active', undefined, false, 'queue')
    const waiting = store().sendMessage(bot.id, 'waiting', undefined, false, 'queue')
    const file = { id: 'file', name: 'fixture.txt', size: 1, mimeType: 'text/plain', dataBase64: 'YQ==' }
    if (kind === 'quote') store().setReplyTarget(bot.id, { messageId: 'row', entryId: 'quoted', quote: 'original', role: 'bot' })
    const promoted = store().sendMessage(bot.id, 'promoted', kind === 'file' ? [file] : undefined, false, 'queue')
    store().moveQueuedMessageNext(bot.id, store().messages[bot.id]!.find(row => row.text === 'promoted')!.id)
    await store().switchHermesSession(bot.id, 'another-session')
    await store().switchHermesSession(bot.id, bot.activeSessionId!)
    const later = store().sendMessage(bot.id, 'new input', undefined, true, 'queue')
    const initialQueue = store().messages[bot.id]?.filter(row => row.delivery === 'queued').map(row => row.text)
    active.resolve({ messageId: 'first', acceptedAt: 1, sessionId: bot.activeSessionId })
    await Promise.all([original, waiting, promoted, later])
    expect(initialQueue).toEqual(['promoted', 'waiting', 'new input'])
    const outbound = kind === 'quote' ? '> original\n\npromoted' : 'promoted'
    expect(send.mock.calls.map(([message]) => message.text)).toEqual(['active', outbound, 'waiting', 'new input'])
    expect(send.mock.calls[1]?.[0].attachments).toEqual(kind === 'file' ? [file] : undefined)
    expect(send.mock.calls[1]?.[0].replyToId).toBe(kind === 'quote' ? 'quoted' : undefined)
    expect(send.mock.calls.every(([message]) => message.sessionId === bot.activeSessionId)).toBe(true)
  })

  it.each(['edit', 'cancel'] as const)('updates only the draft quote after %s, leaving queued replies and other conversations intact', async action => {
    useBotStore.setState({ bots: [dashboard] })
    const active = deferred<SendReceipt>()
    const send = mockHermesSend(async req => ({ messageId: 'next', acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(active.promise)
    const running = store().sendMessage(bot.id, 'active')
    const original = store().sendMessage(bot.id, 'old', undefined, true, 'queue')
    const id = store().messages[bot.id]!.at(-1)!.id
    const target = { messageId: id, entryId: id, role: 'user' as const, quote: 'old' }
    store().setReplyTarget(bot.id, target)
    const committed = store().sendMessage(bot.id, 'already queued', undefined, true, 'queue')
    const scope = composerScope(bot)
    const others = [composerScope({ ...bot, activeSessionId: 'other' }), composerScope({ ...bot, activeAccountId: 'account-b' })]
    useBotStore.setState({ replyingTo: Object.fromEntries([scope, ...others].map(key => [key, target])) })
    const edited = '   new\n\t' + '中'.repeat(135) + '🚀尾巴'
    const snippet = 'new ' + '中'.repeat(135) + '…'
    let followUp: Promise<void> | undefined
    try {
      saveComposerDraft(scope, 'my draft')
      await attachmentDraftFor(scope).add([new File(['keep'], 'keep.txt')])
      expect(store().beginQueuedMessageEdit(bot.id, id)).toBe('old')
      expect(await store().editQueuedMessage(bot.id, id, '   ')).toBe(false)
      expect(store().replyingTo[scope]).toBe(target)
      if (action === 'edit') expect(await store().editQueuedMessage(bot.id, id, edited)).toBe(true)
      else store().cancelQueuedMessage(bot.id, id)
      expect(store().replyingTo[scope]).toEqual(action === 'edit' ? { ...target, quote: snippet } : undefined)
      expect(composerDrafts.get(scope)).toBe('my draft')
      expect(attachmentDraftFor(scope).forSend()?.map(file => file.name)).toEqual(['keep.txt'])
      for (const key of others) expect(store().replyingTo[key]).toBe(target)
      followUp = store().sendMessage(bot.id, 'follow up', undefined, true, 'queue')
    } finally {
      active.resolve({ messageId: 'first', acceptedAt: 1, sessionId: bot.activeSessionId })
      await Promise.all([running, original, committed, followUp])
      clearAllDrafts()
    }
    const sent = send.mock.calls.map(([request]) => [request.text, request.replyToId])
    expect(sent.slice(-2)).toEqual([
      ['> old\n\nalready queued', id],
      action === 'edit' ? ['> ' + snippet + '\n\nfollow up', id] : ['follow up', undefined]
    ])
  })

  it.each([
    ['中'.repeat(139) + '🚀尾巴', '中'.repeat(139) + '…'],
    ['中'.repeat(138) + '🚀尾巴', '中'.repeat(138) + '🚀…'],
    ['中'.repeat(138) + '🚀', '中'.repeat(138) + '🚀']
  ])('sends a quote without splitting a UTF-16 pair at the snippet limit (%#)', async (text, expected) => {
    const send = mockHermesSend(async () => ({ messageId: 'sent', acceptedAt: Date.now() }))
    store().setReplyTarget(bot.id, { messageId: 'one', entryId: 'one', role: 'user', quote: chatQuoteSnippet(text) })
    await store().sendMessage(bot.id, 'follow up')
    expect(send.mock.calls[0]?.[0].text).toBe('> ' + expected + '\n\nfollow up')
  })

  it('drops a composer quote only when the matching local row is removed, including its live ID', () => {
    const scope = composerScope(bot)
    const quote = { messageId: 'live', entryId: 'live', role: 'user' as const, quote: 'same' }
    useBotStore.setState({ messages: { [bot.id]: [
      chatMessage('stored', { renderKey: 'live', text: 'same' }), chatMessage('different', { text: 'same' })
    ] } })
    store().setReplyTarget(bot.id, quote)
    store().deleteMessages(bot.id, ['different', 'live'])
    expect(store().replyingTo[scope]).toBe(quote)
    store().deleteMessages(bot.id, ['stored'])
    expect(store().replyingTo[scope]).toBeUndefined()
  })

  it.each(['sent', 'cancelled'] as const)('does not save or reopen a queued edit after the row is %s', async outcome => {
    useBotStore.setState({ bots: [dashboard] })
    const active = deferred<SendReceipt>()
    const send = mockHermesSend(async req => ({ messageId: 'next', acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(active.promise)
    const first = store().sendMessage(bot.id, 'active')
    const second = store().sendMessage(bot.id, 'original', undefined, true, 'queue')
    const id = store().messages[bot.id]!.at(-1)!.id
    expect(store().beginQueuedMessageEdit(bot.id, id)).toBe('original')
    if (outcome === 'cancelled') store().cancelQueuedMessage(bot.id, id)
    active.resolve({ messageId: 'first', acceptedAt: 1, sessionId: bot.activeSessionId })
    await Promise.all([first, second])
    expect(store().beginQueuedMessageEdit(bot.id, id)).toBeUndefined()
    expect(await store().editQueuedMessage(bot.id, id, 'too late')).toBe(false)
    const expected = outcome === 'sent' ? ['active', 'original'] : ['active']
    expect(send.mock.calls.map(([message]) => message.text)).toEqual(expected)
    expect(store().messages[bot.id]?.map(message => message.text)).toEqual(expected)
  })

  it.each(['bot', 'session', 'account'] as const)('a stale %s edit leaves the real queue tail mergeable', async stale => {
    useBotStore.setState({ bots: [dashboard] })
    const active = deferred<SendReceipt>()
    const send = mockHermesSend(async req => ({ messageId: 'next', acceptedAt: 1, sessionId: req.sessionId }))
      .mockReturnValueOnce(active.promise)
    const first = store().sendMessage(bot.id, 'active')
    const second = store().sendMessage(bot.id, 'original', undefined, true, 'queue')
    const id = store().messages[bot.id]!.at(-1)!.id
    // Simulate a stale click while the previous transcript is still rendered.
    if (stale === 'bot') useBotStore.setState({ selectedBotId: 'other' })
    if (stale === 'session') useBotStore.setState({ bots: [{ ...dashboard, activeSessionId: 'other' }] })
    if (stale === 'account') useBotStore.setState({ bots: [{ ...dashboard, activeAccountId: 'account-b' }] })
    expect(store().beginQueuedMessageEdit(bot.id, id)).toBeUndefined()
    expect(await store().editQueuedMessage(bot.id, id, 'wrong target')).toBe(false)
    useBotStore.setState({ bots: [dashboard], selectedBotId: bot.id })
    const third = store().sendMessage(bot.id, 'extra', undefined, true, 'queue')
    active.resolve({ messageId: 'first', acceptedAt: 1, sessionId: bot.activeSessionId })
    await Promise.all([first, second, third])
    expect(send.mock.calls.map(([message]) => [message.sessionId, message.text])).toEqual([
      ['initial', 'active'], ['initial', 'original\n\nextra']
    ])
  })

  it('still combines adjacent eligible text at the real tail after the next message is promoted', async () => {
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: true
    } }] })
    const active = deferred<SendReceipt>()
    const send = mockHermesSend(async message => ({ messageId: 'next', acceptedAt: 1, sessionId: message.sessionId }))
      .mockReturnValueOnce(active.promise)
    const original = store().sendMessage(bot.id, 'active', undefined, false, 'queue')
    const waiting = store().sendMessage(bot.id, 'adjacent', undefined, true, 'queue')
    const promoted = store().sendMessage(bot.id, 'promoted', undefined, false, 'queue')
    store().moveQueuedMessageNext(bot.id, store().messages[bot.id]!.find(row => row.text === 'promoted')!.id)
    const later = store().sendMessage(bot.id, 'new input', undefined, true, 'queue')
    active.resolve({ messageId: 'first', acceptedAt: 1, sessionId: bot.activeSessionId })
    await Promise.all([original, waiting, promoted, later])
    expect(send.mock.calls.map(([message]) => message.text)).toEqual(['active', 'promoted', 'adjacent\n\nnew input'])
  })

  describe('next-turn Dashboard settings', () => {
    const target = hermesModelTargetKey(bot.activeAccountId, bot.activeSessionId)
    const model = { id: 'beta', provider: 'south' }
    const choice = { ...model, preferenceKey: 'south/beta' }
    beforeEach(() => {
      vi.useFakeTimers()
      useBotStore.setState({ bots: [dashboard] })
    })
    afterEach(() => {
      useHermesSessionActivity.getState().observeGatewayTurn(target)
      usePrefsStore.setState({ pendingHermesModels: {}, pendingHermesReasoning: {}, disabledHermesModels: {} })
    })

    it.each([true, false])('keeps a draft burst isolated when another session opens (draft preset=%s)', async configured => {
      useBotStore.setState({ bots: [{ ...dashboard, activeSessionId: 'draft_test' }] })
      const prefs = usePrefsStore.getState()
      const draft = hermesModelTargetKey(bot.activeAccountId, 'draft_test')
      const other = hermesModelTargetKey(bot.activeAccountId, 'other')
      const otherChoice = { id: 'another', provider: 'north', preferenceKey: 'north/another' }
      if (configured) {
        prefs.setPendingHermesModel(draft, choice)
        prefs.setPendingHermesReasoning(draft, 'low')
      }
      prefs.setPendingHermesModel(other, otherChoice)
      prefs.setPendingHermesReasoning(other, 'high')
      const rpc = vi.fn(async () => ({ ok: true, data: [] }))
      vi.stubGlobal('window', { electron: { hermes: { rpc } } })
      const send = mockHermesSend(async req => {
        req.onAccepted?.('created')
        return { messageId: 'next', acceptedAt: 1, sessionId: 'created' }
      })

      const delivery = store().sendMessage(bot.id, 'Hello', undefined, true)
      await store().switchHermesSession(bot.id, 'other')
      expect(send).not.toHaveBeenCalled()
      expect(store().bots[0]?.activeSessionId).toBe('other')
      await vi.advanceTimersByTimeAsync(400)
      await delivery
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        sessionId: 'draft_test', text: 'Hello', dashboardModel: configured ? model : null,
        dashboardReasoningEffort: configured ? 'low' : undefined
      }))
      expect(store().bots[0]?.activeSessionId).toBe('other')
      expect(usePrefsStore.getState().pendingHermesModels).toEqual({ [other]: otherChoice })
      expect(usePrefsStore.getState().pendingHermesReasoning).toEqual({ [other]: 'high' })
    })

    it.each(['observed', 'refused', 'late setting'] as const)('waits for idle instead of steering (%s)', async source => {
      const prefs = usePrefsStore.getState()
      if (source === 'observed') {
        useHermesSessionActivity.getState().observeGatewayTurn(target, 'working')
        prefs.setPendingHermesReasoning(target, 'none')
      } else if (source === 'refused') prefs.setPendingHermesModel(target, choice)
      let status = 'working'
      const rpc = vi.fn(async ({ op }: { op: string }) => {
        if (source === 'late setting' && status === 'working') prefs.setPendingHermesModel(target, choice)
        return { ok: true, data: op === 'sessionLiveStatus' ? status : { redirected: true } }
      })
      vi.stubGlobal('window', { electron: { hermes: { rpc } } })
      const send = mockHermesSend(async req => {
        if (status === 'working') throw new AdapterError('session-busy', 'Previous turn active')
        req.onAccepted?.(req.sessionId)
        return { messageId: 'next', acceptedAt: 1, sessionId: bot.activeSessionId }
      })

      const delivery = store().sendMessage(bot.id, 'Next turn', undefined, true)
      await vi.advanceTimersByTimeAsync(400)
      expect.soft(store().messages[bot.id]).toMatchObject([{ delivery: 'queued' }])
      expect.soft(send).toHaveBeenCalledTimes(source === 'observed' ? 0 : 1)
      status = 'idle'
      await vi.advanceTimersByTimeAsync(5000)
      await delivery
      expect(rpc.mock.calls.map(([req]) => req.op)).toEqual(['sessionLiveStatus', 'sessionLiveStatus'])
      expect(send).toHaveBeenCalledTimes(source === 'observed' ? 1 : 2)
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({
        sessionId: bot.activeSessionId, text: 'Next turn', dashboardSteerOnBusy: true,
        ...(source === 'observed' ? { dashboardReasoningEffort: 'none' } : { dashboardModel: model })
      }))
      expect(store().messages[bot.id]).toMatchObject([{ delivery: 'sent' }])
      expect(usePrefsStore.getState().pendingHermesModels[target]).toBeUndefined()
      expect(usePrefsStore.getState().pendingHermesReasoning[target]).toBeUndefined()
    })

    it('uses the same preview session for the gateway check and the configured send', async () => {
      const initial = { ...dashboard, activeSessionId: undefined, hermesSessionKey: undefined,
        hermesPreview: { sessionId: 'preview-id', text: 'previous', createdAt: 100 } }
      useBotStore.setState({ bots: [initial] })
      const key = hermesModelTargetKey(initial.activeAccountId, 'preview-id')
      useHermesSessionActivity.getState().observeGatewayTurn(key, 'working')
      usePrefsStore.getState().setPendingHermesModel(hermesModelTargetKey(initial.activeAccountId), choice)
      const rpc = vi.fn(async () => ({ ok: true, data: 'idle' }))
      vi.stubGlobal('window', { electron: { hermes: { rpc } } })
      const send = mockHermesSend(async () => ({ messageId: 'sent', acceptedAt: 1, sessionId: 'preview-id' }))
      const delivery = store().sendMessage(bot.id, 'First message', undefined, true)
      await vi.advanceTimersByTimeAsync(5000)
      await delivery
      expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'sessionLiveStatus', sessionId: 'preview-id' }))
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'preview-id', dashboardModel: model }))
    })

    it.each(['consume', 'disable', 'guide'])('rechecks a rejected retry after waiting for a new turn (%s)', async scenario => {
      const failed: ChatMessage = {
        id: 'msg_failed', accountId: bot.activeAccountId, botId: bot.id, role: 'user', text: 'Retry',
        createdAt: Date.now(), delivery: 'failed', hermesRejectedSetting: 'model'
      }
      useBotStore.setState({ messages: { [bot.id]: [failed] } })
      usePrefsStore.getState().setPendingHermesModel(target, choice)
      useHermesSessionActivity.getState().observeGatewayTurn(target, 'working')
      let status = 'working'
      const rpc = vi.fn(async ({ op }: { op: string }) =>
        ({ ok: true, data: op === 'sessionLiveStatus' ? status : { redirected: true } }))
      vi.stubGlobal('window', { electron: { hermes: { rpc } } })
      const send = mockHermesSend(async req => {
        req.onAccepted?.(req.sessionId)
        return { messageId: 'done', acceptedAt: 1, sessionId: bot.activeSessionId }
      })
      const earlier = scenario === 'consume' ? store().sendMessage(bot.id, 'First', undefined, false, 'queue') : undefined
      const retry = store().retryMessage(bot.id, failed.id)
      await vi.advanceTimersByTimeAsync(450)
      if (scenario === 'disable') usePrefsStore.getState().setHermesModelEnabled(choice.preferenceKey, false)
      if (scenario === 'guide') {
        store().guideQueuedMessage(bot.id)
        await vi.advanceTimersByTimeAsync(10)
      }
      status = 'idle'
      await vi.advanceTimersByTimeAsync(5000)
      await Promise.all([earlier, retry])
      expect(rpc.mock.calls.some(([req]) => req.op === 'steerMessage')).toBe(false)
      expect(send.mock.calls.map(([req]) => [req.text, req.dashboardModel])).toEqual(
        scenario === 'disable' ? [] : [[scenario === 'guide' ? 'Retry' : 'First', model]])
      if (scenario !== 'guide') {
        expect(store().messages[bot.id]?.find(row => row.id === failed.id)).toMatchObject({
          delivery: 'failed', hermesRejectedSetting: 'model'
        })
      }
    })

    it.each(['burst', 'direct', 'draft'])('keeps a preset for a new turn behind a local reply (%s)', async mode => {
      const draft = mode === 'draft'
      const sessionId = draft ? 'draft_new' : bot.activeSessionId
      const initialTarget = hermesModelTargetKey(bot.activeAccountId, sessionId)
      useBotStore.setState({ bots: [{ ...dashboard, activeSessionId: sessionId }] })
      const first = deferred<SendReceipt>()
      const send = mockHermesSend(async req => {
        req.onAccepted?.(req.sessionId)
        return { messageId: 'next', acceptedAt: 1, sessionId: bot.activeSessionId }
      }).mockReturnValueOnce(first.promise)
      const rpc = vi.fn(async ({ op }: { op: string }) => ({ ok: true, data: op === 'sessionLiveStatus' ? 'idle' : {} }))
      vi.stubGlobal('window', { electron: { hermes: { rpc } } })
      const original = store().sendMessage(bot.id, 'Active')
      store().setTyping(bot.id, true)
      if (!draft) send.mock.calls[0]![0].onAccepted?.()
      usePrefsStore.getState().setPendingHermesModel(initialTarget, choice)
      const next = store().sendMessage(bot.id, 'Next turn', undefined, mode !== 'direct')
      await vi.advanceTimersByTimeAsync(400)
      expect.soft(store().messages[bot.id]?.at(-1)?.delivery).toBe('queued')
      if (draft) {
        send.mock.calls[0]![0].onAccepted?.(bot.activeSessionId)
        expect.soft(usePrefsStore.getState().pendingHermesModels[initialTarget]).toBeUndefined()
        expect.soft(usePrefsStore.getState().pendingHermesModels[target]).toEqual(choice)
      }
      first.resolve({ messageId: 'active', acceptedAt: 1, sessionId: bot.activeSessionId })
      await vi.advanceTimersByTimeAsync(400)
      await Promise.all([original, next])
      expect(rpc.mock.calls.some(([req]) => req.op === 'steerMessage')).toBe(false)
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ sessionId: bot.activeSessionId, text: 'Next turn', dashboardModel: model }))
      expect(usePrefsStore.getState().pendingHermesModels[target]).toBeUndefined()
    })

    it.each(['manual', 'explicit', 'other account', 'other session', 'disabled'] as const)('still steers (%s)', async mode => {
      useHermesSessionActivity.getState().observeGatewayTurn(target, 'working')
      const key = hermesModelTargetKey(mode === 'other account' ? 'account-b' : bot.activeAccountId,
        mode === 'other session' ? 'another' : bot.activeSessionId)
      usePrefsStore.getState().setPendingHermesModel(key, choice)
      if (mode === 'disabled') usePrefsStore.setState({ disabledHermesModels: { [choice.preferenceKey]: true } })
      const rpc = vi.fn(async ({ op }: { op: string }) => ({ ok: true, data: op === 'sessionLiveStatus' ? 'working' : {} }))
      vi.stubGlobal('window', { electron: { hermes: { rpc } } })
      const delivery = store().sendMessage(bot.id, 'Guide', undefined, true, mode === 'explicit' ? 'steer-only' : 'steer')
      await vi.advanceTimersByTimeAsync(400)
      if (mode === 'manual') store().guideQueuedMessage(bot.id)
      await delivery
      expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'steerMessage', text: 'Guide' }))
      expect(usePrefsStore.getState().pendingHermesModels[key]).toEqual(choice)
    })
  })

  it('redirects a pre-submit busy response to Steer when background status has not caught up', async () => {
    vi.useFakeTimers()
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })
    const send = mockHermesSend(async () => { throw new AdapterError('session-busy', 'Previous turn active') })
    const rpc = vi.fn(async ({ op }: { op: string }) => op === 'sessionLiveStatus'
      ? { ok: true, data: 'working' } : { ok: true, data: { redirected: true } })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const delivery = store().sendMessage(bot.id, 'Attach to the live turn', undefined, true)
    await vi.advanceTimersByTimeAsync(350)
    await delivery
    expect(send).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ dashboardSteerOnBusy: true, sessionId: 'initial' }))
    expect(rpc).toHaveBeenNthCalledWith(1, expect.objectContaining({ op: 'sessionLiveStatus', sessionId: 'initial' }))
    expect(rpc).toHaveBeenNthCalledWith(2, expect.objectContaining({ op: 'steerMessage',
      externalTurn: true, sessionId: 'initial', text: 'Attach to the live turn' }))
    expect(store().messages[bot.id]).toMatchObject([{ delivery: 'sent', hermesSteer: true }])
  })

  it('sends once as a new turn when cached gateway activity has already ended', async () => {
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })
    const key = hermesModelTargetKey(bot.activeAccountId, bot.activeSessionId)
    const activity = useHermesSessionActivity.getState()
    activity.observeGatewayTurn(key, 'working')
    const send = mockHermesSend(async () => ({ messageId: 'next', acceptedAt: 1, sessionId: bot.activeSessionId }))
    const rpc = vi.fn(async ({ op }: { op: string }) => op === 'sessionLiveStatus'
      ? { ok: true, data: 'idle' } : { ok: false, code: 'steer-not-applied' })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    try {
      await store().sendMessage(bot.id, 'Start a new turn', undefined, true)
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: 'initial',
        text: 'Start a new turn', dashboardSteerOnBusy: true }))
      expect(rpc).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'sessionLiveStatus', sessionId: 'initial' }))
      expect(store().messages[bot.id]).toMatchObject([{ delivery: 'sent', hermesSteer: undefined }])
    } finally {
      activity.observeGatewayTurn(key)
    }
  })

  it('reuses the same message when the verified busy turn ends before steering', async () => {
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })
    const resolution = deferred<{ ok: false; code: string }>()
    const send = mockHermesSend(async () => ({ messageId: 'next', acceptedAt: 1, sessionId: bot.activeSessionId }))
      .mockRejectedValueOnce(new AdapterError('session-busy', 'Previous turn active'))
    const rpc = vi.fn(({ op }: { op: string }) => op === 'sessionLiveStatus'
      ? Promise.resolve({ ok: true, data: 'working' }) : resolution.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const delivery = store().sendMessage(bot.id, 'Send after the turn ends', undefined, true)
    await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(2))
    const id = store().messages[bot.id]?.[0]?.id
    expect(id).toBeDefined()
    resolution.resolve({ ok: false, code: 'steer-turn-idle' })
    await delivery
    expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'steerMessage', sessionId: 'initial' }))
    expect(send.mock.calls.map(([request]) => [request.text, request.sessionId])).toEqual([
      ['Send after the turn ends', 'initial'], ['Send after the turn ends', 'initial']
    ])
    expect(store().messages[bot.id]).toMatchObject([{ id, delivery: 'sent', hermesSteer: undefined, error: undefined }])
  })

  it.each(['gateway', 'ipc'] as const)('reconciles a delivered append with an uncertain %s receipt from history without resending', async source => {
    vi.useFakeTimers()
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })
    const first = deferred<SendReceipt>()
    const text = 'Apply this once'
    const delivered: string[] = []
    const send = mockHermesSend(async message => {
      delivered.push(message.text)
      return { messageId: 'duplicate', acceptedAt: 1, sessionId: message.sessionId }
    }).mockReturnValueOnce(first.promise)
    const rpc = vi.fn(async (request: { op: string; text?: string }) => {
      if (request.op === 'sessionLiveStatus') return { ok: true, data: 'idle' }
      if (request.op === 'getSessionMessages') {
        return {
          ok: true,
          data: [
            { id: 'hermes_1', role: 'user', text: 'Previous turn', createdAt: 1 },
            { id: 'hermes_2', role: 'user', text, createdAt: 2 }
          ]
        }
      }
      expect(request.op).toBe('steerMessage')
      delivered.push(request.text!)
      if (source === 'ipc') throw new Error('Lost acknowledgement')
      return { ok: false, code: 'steer-unconfirmed' }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const original = store().sendMessage(bot.id, 'Previous turn')
    store().setTyping(bot.id, true)
    send.mock.calls[0]![0].onAccepted?.()
    const next = store().sendMessage(bot.id, text, undefined, true)
    try {
      await vi.advanceTimersByTimeAsync(400)
    } finally {
      first.resolve({ messageId: 'first', acceptedAt: 1, sessionId: bot.activeSessionId })
    }
    await vi.advanceTimersByTimeAsync(400)
    await Promise.all([original, next])

    expect(delivered).toEqual([text])
    expect(send.mock.calls.map(([request]) => request.text)).toEqual(['Previous turn'])
    expect(rpc.mock.calls.some(([request]) => request.op === 'steerMessage')).toBe(true)
    expect(rpc.mock.calls.some(([request]) => request.op === 'getSessionMessages')).toBe(true)
    const rows = store().messages[bot.id]?.filter(row => row.text === text)
    expect(rows).toEqual([expect.objectContaining({ delivery: 'sent', error: undefined })])
    expect(store().messages[bot.id]?.some(row => row.error === HERMES_STEER_UNCONFIRMED_TEXT)).toBe(false)
  })

  it('keeps a confirmed new message in the queue if another turn starts before submission', async () => {
    vi.useFakeTimers()
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })
    const key = hermesModelTargetKey(bot.activeAccountId, bot.activeSessionId)
    const activity = useHermesSessionActivity.getState()
    activity.observeGatewayTurn(key, 'working')
    const send = mockHermesSend(async () => ({ messageId: 'next', acceptedAt: 1, sessionId: bot.activeSessionId }))
      .mockRejectedValueOnce(new AdapterError('session-busy', 'Another turn started'))
    const rpc = vi.fn().mockResolvedValueOnce({ ok: true, data: 'idle' })
      .mockResolvedValueOnce({ ok: true, data: 'working' }).mockResolvedValue({ ok: true, data: 'idle' })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    try {
      const delivery = store().sendMessage(bot.id, 'Keep as a new turn', undefined, true)
      const id = store().messages[bot.id]?.[0]?.id
      await vi.advanceTimersByTimeAsync(0)
      expect(store().messages[bot.id]).toMatchObject([{ id, delivery: 'queued' }])
      expect(send).toHaveBeenCalledOnce()
      await vi.advanceTimersByTimeAsync(5_000)
      await delivery
      expect(send).toHaveBeenCalledTimes(2)
      expect(rpc.mock.calls.map(([request]) => request.op)).toEqual(['sessionLiveStatus', 'sessionLiveStatus', 'sessionLiveStatus'])
      expect(store().messages[bot.id]).toMatchObject([{ id, delivery: 'sent', hermesSteer: undefined }])
    } finally {
      activity.observeGatewayTurn(key)
    }
  })

  it('sends a new turn after local streaming ends while its old send is still settling', async () => {
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })
    const receipt = { messageId: 'next', acceptedAt: 1, sessionId: bot.activeSessionId }
    const settled = deferred<SendReceipt>()
    const send = mockHermesSend(async () => receipt).mockReturnValueOnce(settled.promise)
    const rpc = vi.fn().mockResolvedValue({ ok: false, code: 'steer-not-applied' })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const original = store().sendMessage(bot.id, 'Previous turn')
    store().setTyping(bot.id, true)
    send.mock.calls[0]![0].onAccepted?.()
    store().finishReply(bot.id)
    const next = store().sendMessage(bot.id, 'New turn', undefined, true)
    settled.resolve(receipt)
    await Promise.all([original, next])
    expect(rpc).not.toHaveBeenCalled()
    expect(send.mock.calls.map(([request]) => request.text)).toEqual(['Previous turn', 'New turn'])
    expect(store().messages[bot.id]).toMatchObject([{ delivery: 'sent' }, { delivery: 'sent', hermesSteer: undefined }])
  })

  it.each(['working', 'idle'] as const)('checks the gateway right after a reply completes instead of superseding it (%s)', async status => {
    vi.useFakeTimers()
    usePrefsStore.setState({ hermesBusySendMode: 'steer' })
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })
    const key = hermesModelTargetKey(bot.activeAccountId, bot.activeSessionId)
    const activity = useHermesSessionActivity.getState()
    activity.completeGatewayTurn(key)
    const send = mockHermesSend(async message => ({ messageId: 'next', acceptedAt: 1, sessionId: message.sessionId }))
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'sessionLiveStatus') return { ok: true, data: status }
      return { ok: true, data: { redirected: true } }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    try {
      const delivery = store().sendMessage(bot.id, 'Right after the reply', undefined, true)
      await vi.advanceTimersByTimeAsync(400)
      await delivery
      if (status === 'working') {
        expect(rpc.mock.calls.some(([request]) => request.op === 'steerMessage')).toBe(true)
        expect(send).not.toHaveBeenCalled()
        expect(store().messages[bot.id]).toMatchObject([{ delivery: 'sent', hermesSteer: true }])
      } else {
        expect(rpc.mock.calls.every(([request]) => request.op === 'sessionLiveStatus')).toBe(true)
        expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: 'Right after the reply' }))
        expect(store().messages[bot.id]).toMatchObject([{ delivery: 'sent', hermesSteer: undefined }])
      }
    } finally {
      useHermesSessionActivity.setState({ gatewayTurns: {}, turnCompletions: {} })
    }
  })

  it.each([true, false])('queues an ordinary local append once when the gateway confirms the old turn ended (combine: %s)', async combine => {
    vi.useFakeTimers()
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })
    const receipt = { messageId: 'next', acceptedAt: 1, sessionId: bot.activeSessionId }
    const settled = deferred<SendReceipt>()
    const send = mockHermesSend(async () => receipt).mockReturnValueOnce(settled.promise)
    const rpc = vi.fn().mockResolvedValue({ ok: false, code: 'steer-turn-idle' })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const original = store().sendMessage(bot.id, 'Previous turn')
    store().setTyping(bot.id, true)
    send.mock.calls[0]![0].onAccepted?.()
    const next = store().sendMessage(bot.id, 'Continue as a new turn', undefined, combine)
    const id = store().messages[bot.id]?.find(row => row.text === 'Continue as a new turn')?.id
    await vi.advanceTimersByTimeAsync(0)
    expect(rpc).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'steerMessage', sessionId: 'initial' }))
    expect(send).toHaveBeenCalledOnce()
    expect(store().messages[bot.id]?.find(row => row.id === id)).toMatchObject({ delivery: 'queued', hermesSteer: undefined })
    store().finishReply(bot.id)
    settled.resolve(receipt)
    await Promise.all([original, next])
    expect(send.mock.calls.map(([request]) => [request.text, request.sessionId])).toEqual([
      ['Previous turn', 'initial'], ['Continue as a new turn', 'initial']
    ])
    expect(store().messages[bot.id]?.filter(row => row.text === 'Continue as a new turn'))
      .toMatchObject([{ id, delivery: 'sent', hermesSteer: undefined }])
  })

  it('does not create a new turn for an explicit steer after its external turn ends', async () => {
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })
    const send = mockHermesSend(async () => ({ messageId: 'unexpected', acceptedAt: 1 }))
    const rpc = vi.fn().mockResolvedValue({ ok: false, code: 'steer-turn-idle', message: '会话已空闲，追加尚未发送' })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    await store().sendMessage(bot.id, 'Only correct the current turn', undefined, true, 'steer-only')
    expect(rpc).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'steerMessage', externalTurn: true, sessionId: 'initial' }))
    expect(send).not.toHaveBeenCalled()
    expect(store().messages[bot.id]).toMatchObject([{ delivery: 'failed', hermesSteer: true }])
  })

  it('steers a running gateway conversation found in the preview before history loads', async () => {
    useBotStore.setState({ bots: [{ ...bot, activeSessionId: undefined, hermesPreview: {
      sessionId: 'preview-runtime', text: 'Previous', createdAt: 1
    }, hermesFace: { profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: true } }] })
    const send = mockHermesSend(async () => ({ messageId: 'unexpected', acceptedAt: 1 }))
    const rpc = vi.fn(async ({ op }: { op: string }) => op === 'sessionLiveStatus'
      ? { ok: true, data: 'working' } : { ok: true, data: { redirected: true } })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const activity = useHermesSessionActivity.getState()
    const key = JSON.stringify([bot.activeAccountId, 'preview-runtime'])
    activity.observeGatewayTurn(key, 'working')
    try {
      await store().sendMessage(bot.id, 'Use the current turn', undefined, true)
      expect(rpc).toHaveBeenNthCalledWith(1, expect.objectContaining({ op: 'sessionLiveStatus', sessionId: 'preview-runtime' }))
      expect(rpc).toHaveBeenNthCalledWith(2, expect.objectContaining({ op: 'steerMessage', externalTurn: true,
        sessionId: 'preview-runtime', text: 'Use the current turn' }))
      expect(send).not.toHaveBeenCalled()
    } finally {
      activity.observeGatewayTurn(key)
    }
  })

  it('guides the first queued message in the accepted local turn without resending it', async () => {
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })
    const receipt = { messageId: 'done', acceptedAt: 1, sessionId: 'initial' }
    const first = deferred<SendReceipt>()
    const steer = deferred<{ ok: boolean }>()
    const send = mockHermesSend(async () => receipt).mockReturnValueOnce(first.promise)
    const rpc = vi.fn(() => steer.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const original = store().sendMessage(bot.id, 'original')
    const queued = store().sendMessage(bot.id, 'guide this', undefined, false, 'queue')
    const later = store().sendMessage(bot.id, 'wait for the next turn', undefined, false, 'queue')
    const queuedId = store().messages[bot.id]?.find(message => message.text === 'guide this')?.id
    store().guideQueuedMessage(bot.id)
    expect(rpc).not.toHaveBeenCalled()

    send.mock.calls[0]![0].onAccepted?.()
    store().guideQueuedMessage(bot.id)
    store().guideQueuedMessage(bot.id)
    expect(rpc).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'steerMessage', sessionId: 'initial', text: 'guide this' }))
    steer.resolve({ ok: true })
    await vi.waitFor(() => expect(store().messages[bot.id]?.find(message => message.id === queuedId))
      .toMatchObject({ delivery: 'sent', hermesSteer: true }))
    expect(send).toHaveBeenCalledTimes(1)
    first.resolve(receipt)
    await Promise.all([original, queued, later])
    expect(send.mock.calls.map(([message]) => message.text)).toEqual(['original', 'wait for the next turn'])
  })

  it('guides a queued message into an external turn, only after a fresh running status', async () => {
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false
    } }] })
    const activity = useHermesSessionActivity.getState()
    const key = hermesModelTargetKey(bot.activeAccountId, bot.activeSessionId)
    activity.observeGatewayTurn(key, 'working')
    const send = mockHermesSend(async () => ({ messageId: 'unexpected', acceptedAt: 1 }))
    const status = deferred<{ ok: true; data: 'working' }>()
    const rpc = vi.fn(({ op }: { op: string }) => op === 'sessionLiveStatus' ? status.promise : Promise.resolve({ ok: true }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    try {
      const queued = store().sendMessage(bot.id, 'guide elsewhere', undefined, false, 'queue')
      store().guideQueuedMessage(bot.id)
      expect(rpc).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'sessionLiveStatus', sessionId: 'initial' }))
      status.resolve({ ok: true, data: 'working' })
      await queued
      expect(rpc).toHaveBeenCalledTimes(2)
      expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'steerMessage', externalTurn: true,
        sessionId: 'initial', text: 'guide elsewhere' }))
      expect(send).not.toHaveBeenCalled()
    } finally {
      activity.observeGatewayTurn(key)
    }
  })

  it.each(['waiting', 'working'] as const)('queues input sent as approval starts (%s) and wakes the FIFO once', async phase => {
    vi.useFakeTimers()
    const face = { profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: false }
    useBotStore.setState({ bots: [{ ...bot, hermesFace: face }] })
    const key = hermesModelTargetKey(bot.activeAccountId, bot.activeSessionId)
    const activity = useHermesSessionActivity.getState()
    activity.observeGatewayTurn(key, phase)
    const send = mockHermesSend(async () => ({ messageId: 'next', acceptedAt: 1 }))
    let status: string = phase
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'sessionLiveStatus') return { ok: true, data: status }
      status = 'waiting'
      return { ok: false, code: 'steer-awaiting-approval' }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    try {
      const first = store().sendMessage(bot.id, 'after approval', undefined, true, 'steer')
      await vi.advanceTimersByTimeAsync(0)
      const second = store().sendMessage(bot.id, 'next in order', undefined, false, 'queue')
      expect(store().messages[bot.id]?.map(m => m.delivery)).toEqual(['queued', 'queued'])
      store().guideQueuedMessage(bot.id)
      await vi.advanceTimersByTimeAsync(0)
      expect(send).not.toHaveBeenCalled()
      expect(rpc.mock.calls.filter(([req]) => req.op === 'steerMessage')).toHaveLength(phase === 'waiting' ? 0 : 1)
      status = 'idle'
      store().guideQueuedMessage(bot.id)
      store().guideQueuedMessage(bot.id)
      await Promise.all([first, second])
      expect(send.mock.calls.map(([req]) => req.text)).toEqual(['after approval', 'next in order'])
    } finally {
      activity.observeGatewayTurn(key)
    }
  })

  it.each(['gateway', 'ipc'])('automatically queues unapplied/unconfirmed normal appends and still retries legacy snapshots and explicit steer-only failures once (%s)', async uncertainSource => {
    vi.useFakeTimers()
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: true
    } }] })
    const first = deferred<SendReceipt>()
    const send = mockHermesSend(async message => ({ messageId: 'next', acceptedAt: 1, sessionId: message.sessionId }))
      .mockReturnValueOnce(first.promise)
    let turnDone = false
    let steerCalls = 0
    const rpc = vi.fn(async ({ op }: { op: string }) => {
      if (op === 'sessionLiveStatus') return { ok: true, data: turnDone ? 'idle' : 'working' }
      if (op === 'getSessionMessages') {
        return { ok: true, data: [{ id: 'hermes_1', role: 'user', text: 'Initial', createdAt: 1 }] }
      }
      steerCalls += 1
      if (steerCalls === 1) {
        if (uncertainSource === 'gateway') return { ok: false, code: 'steer-unconfirmed' }
        throw new Error('Connection lost before the receipt')
      }
      return { ok: false, code: 'steer-not-applied' }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const original = store().sendMessage(bot.id, 'Initial')
    store().setTyping(bot.id, true)
    const uncertain = store().sendMessage(bot.id, 'Unconfirmed', undefined, true)
    await vi.advanceTimersByTimeAsync(900)
    const refused = store().sendMessage(bot.id, 'Definite', undefined, true)
    await vi.advanceTimersByTimeAsync(1_600)
    const steerOnlyRefused = store().sendMessage(bot.id, 'ExplicitSteerOnly', undefined, true, 'steer-only')
    await vi.advanceTimersByTimeAsync(100)
    await steerOnlyRefused
    expect(send).toHaveBeenCalledTimes(1)
    turnDone = true
    store().setTyping(bot.id, false)
    first.resolve({ messageId: 'first', acceptedAt: 1, sessionId: 'initial' })
    await original
    await vi.advanceTimersByTimeAsync(2_000)
    await Promise.all([uncertain, refused])

    // Both normal follow-ups automatically fell back to the normal queue and sent once after Initial finished.
    expect(store().messages[bot.id]?.some(message => message.error === HERMES_STEER_UNCONFIRMED_TEXT)).toBe(false)
    expect(store().messages[bot.id]?.find(message => message.text === 'Unconfirmed'))
      .toMatchObject({ delivery: 'sent', hermesSteer: undefined, error: undefined })
    expect(store().messages[bot.id]?.find(message => message.text === 'Definite'))
      .toMatchObject({ delivery: 'sent', hermesSteer: undefined, error: undefined })
    expect(send.mock.calls.map(([message]) => message.text)).toEqual(['Initial', 'Definite', 'Unconfirmed'])

    // Explicit steer-only refusal stays failed until manually retried once.
    const steerOnlyMsg = store().messages[bot.id]?.find(message => message.text === 'ExplicitSteerOnly')
    expect(steerOnlyMsg).toMatchObject({ delivery: 'failed', hermesSteer: true, error: '本轮未接收这条追加消息' })
    await store().retryMessage(bot.id, steerOnlyMsg!.id)
    expect(store().messages[bot.id]?.find(message => message.id === steerOnlyMsg!.id))
      .toMatchObject({ delivery: 'sent', hermesSteer: undefined })

    // Legacy persisted bubbles carrying HERMES_STEER_UNCONFIRMED_TEXT without hermesSteer still retry once cleanly.
    const legacy = chatMessage('legacy-unconfirmed', {
      text: 'LegacySnapshot',
      delivery: 'no-reply',
      error: HERMES_STEER_UNCONFIRMED_TEXT,
      hermesSteer: undefined
    })
    useBotStore.setState(state => ({ messages: { ...state.messages, [bot.id]: [...(state.messages[bot.id] ?? []), legacy] } }))
    await Promise.all([store().retryMessage(bot.id, legacy.id), store().retryMessage(bot.id, legacy.id)])
    expect(send.mock.calls.map(([message]) => message.text)).toEqual([
      'Initial', 'Definite', 'Unconfirmed', 'ExplicitSteerOnly', 'LegacySnapshot'
    ])
    expect(store().messages[bot.id]?.filter(message => message.id === legacy.id))
      .toEqual([expect.objectContaining({ id: legacy.id, delivery: 'sent', hermesSteer: undefined })])
  })

  it('cannot retry an append the gateway already queued', async () => {
    const message = chatMessage('queued-append', { delivery: 'no-reply', error: HERMES_STEER_QUEUED_TEXT, hermesSteer: true })
    useBotStore.setState({ messages: { [bot.id]: [message] } })
    const send = mockHermesSend(async () => ({ messageId: 'duplicate', acceptedAt: 1 }))
    await store().retryMessage(bot.id, message.id)
    expect(send).not.toHaveBeenCalled()
    expect(store().messages[bot.id]).toEqual([message])
  })

  it('cannot retry a stale bubble into a newly discovered session', async () => {
    const message = chatMessage('previous-append', { delivery: 'no-reply', error: HERMES_STEER_UNCONFIRMED_TEXT })
    useBotStore.setState({ bots: [{ ...bot, activeSessionId: undefined }], messages: { [bot.id]: [message] } })
    const send = mockHermesSend(async () => ({ messageId: 'misdirected', acceptedAt: 1 }))
    const rpc = vi.fn().mockResolvedValueOnce({ ok: true, data: [{ id: 'discovered', title: 'Bot Chat' }] })
      .mockResolvedValue(hermesHistoryResponse('current'))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    let retry: Promise<void> | undefined
    const stop = useBotStore.subscribe(state => {
      if (!retry && state.bots[0]?.activeSessionId === 'discovered' && state.messages[bot.id]?.includes(message)) {
        retry = state.retryMessage(bot.id, message.id)
      }
    })
    try {
      await store().refreshHermesChat(bot.id)
      expect(retry).toBeDefined()
      await retry
      expect(send).not.toHaveBeenCalled()
      expect(store().messages[bot.id]?.map(row => row.text)).toEqual(['current'])
    } finally {
      stop()
    }
  })

  it('recovers a stream overflow through history without offering a second delivery', async () => {
    const rpc = vi.fn(async ({ op }: { op: string }) => op === 'sendMessage'
      ? { ok: false, code: 'stream-overflow', message: 'Fixture accepted the input' }
      : { ok: true, data: [] })
    vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => undefined } } })

    await store().sendMessage(bot.id, 'One delivery')
    const message = store().messages[bot.id]?.[0]
    expect(message).toMatchObject({ delivery: 'no-reply', error: HERMES_STREAM_OVERFLOW_TEXT })
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'getSessionMessages', sessionId: 'initial' }))
    await store().retryMessage(bot.id, message!.id)
    expect(rpc.mock.calls.filter(([request]) => request.op === 'sendMessage')).toHaveLength(1)
  })

  it('honors the global queue mode and can stop the current turn before a one-off send', async () => {
    vi.useFakeTimers()
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: true
    } }] })
    const first = deferred<SendReceipt>()
    const second = deferred<SendReceipt>()
    const receipt = { messageId: 'done', acceptedAt: 1, sessionId: bot.activeSessionId }
    const send = mockHermesSend(async () => receipt).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const rpc = vi.fn().mockResolvedValue({ ok: true, data: { stopped: true } })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const prefs = usePrefsStore.getState()
    prefs.setHermesBusySendMode('queue')
    try {
      const original = store().sendMessage(bot.id, 'First')
      const queued = store().sendMessage(bot.id, 'Wait for first', undefined, true)
      expect(store().messages[bot.id]?.at(-1)).toMatchObject({ delivery: 'queued' })
      expect(rpc).not.toHaveBeenCalled()
      expect(send).toHaveBeenCalledTimes(1)
      first.resolve(receipt)
      await original
      expect(send.mock.calls.map(([input]) => input.text)).toEqual(['First', 'Wait for first'])

      vi.spyOn(hermesAdapter, 'activeRequestFor').mockReturnValue('second-request')
      const following = store().sendMessage(bot.id, 'Send after stopping second', undefined, true, 'stop-and-send')
      expect(rpc).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'interruptSession', botId: bot.id, requestId: 'second-request',
        accountId: bot.activeAccountId, sessionId: bot.activeSessionId }))
      expect(send).toHaveBeenCalledTimes(2)
      second.resolve(receipt)
      await Promise.all([queued, following])
      expect(send.mock.calls.map(([input]) => input.text)).toEqual(['First', 'Wait for first', 'Send after stopping second'])
      expect(usePrefsStore.getState().hermesBusySendMode).toBe('queue')
    } finally {
      prefs.setHermesBusySendMode(prefs.hermesBusySendMode)
    }
  })

  it('keeps queued destinations across session switches and lets a different account send immediately', async () => {
    const first = deferred<SendReceipt>()
    const other = { ...bot, id: 'other-bot', activeSessionId: 'other-session' }
    const separate = { ...bot, id: 'separate-bot', activeSessionId: 'separate', activeAccountId: 'account-b' }
    useBotStore.setState({ bots: [bot, other, separate] })
    const send = mockHermesSend(async (message) => ({ messageId: 'done', acceptedAt: 1, sessionId: message.sessionId }))
    send.mockReturnValueOnce(first.promise)
    const rpc = vi.fn().mockResolvedValue({ ok: true, data: [] })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const original = store().sendMessage(bot.id, 'first')
    await store().switchHermesSession(bot.id, 'second-session')
    const sameBot = store().sendMessage(bot.id, 'second')
    const sameAccount = store().sendMessage(other.id, 'third')
    await store().switchHermesSession(bot.id, 'elsewhere')
    await store().switchHermesSession(bot.id, 'second-session')
    expect(store().messages[bot.id]).toMatchObject([{ text: 'second', delivery: 'queued' }])
    await store().switchHermesSession(bot.id, 'elsewhere')
    await store().sendMessage(separate.id, 'independent')
    expect(send.mock.calls.map(([message]) => message.text)).toEqual(['first', 'independent'])

    first.resolve({ messageId: 'first', acceptedAt: 1, sessionId: 'initial' })
    await Promise.all([original, sameBot, sameAccount])
    expect(send.mock.calls.map(([message]) => [message.text, message.sessionId])).toEqual([
      ['first', 'initial'], ['independent', 'separate'], ['second', 'second-session'], ['third', 'other-session']
    ])
    expect(store().bots[0]?.activeSessionId).toBe('elsewhere')
    expect(store().messages[bot.id]).toEqual([])
  })

  it('keeps the queue and global bubble setting when Hermes assigns a session ID', async () => {
    const draft = { ...bot, activeSessionId: 'draft_fixture' }
    const resolved = { ...draft, activeSessionId: 'saved-fixture-session' }
    useBotStore.setState({ bots: [draft] })
    const prefs = usePrefsStore.getState()
    prefs.setHermesBubblePalette('mint')
    const first = deferred<SendReceipt>()
    const receipt = { messageId: 'done', acceptedAt: 1, sessionId: resolved.activeSessionId }
    const send = mockHermesSend(async () => receipt).mockReturnValueOnce(first.promise)
    try {
      const original = store().sendMessage(bot.id, 'start draft')
      const followup = store().sendMessage(bot.id, 'follow up')
      first.resolve(receipt)
      await Promise.all([original, followup])
      expect(send.mock.calls.map(([message]) => message.sessionId)).toEqual(['draft_fixture', 'saved-fixture-session'])
      expect(usePrefsStore.getState().hermesBubblePalette).toBe('mint')
    } finally {
      prefs.setHermesBubblePalette(prefs.hermesBubblePalette)
    }
  })

  it.each(['receipt', 'error'] as const)('holds delivery through timeout until a late %s settles', async (outcome) => {
    vi.useFakeTimers()
    const first = deferred<SendReceipt>()
    const retry = deferred<SendReceipt>()
    let oldAcceptance: (() => void) | undefined
    const sent = mockHermesSend((message) => {
      if (!oldAcceptance) {
        oldAcceptance = message.onAccepted
        return first.promise
      }
      return retry.promise
    })
    const sending = store().sendMessage(bot.id, 'Keep one transport open')
    const id = store().messages[bot.id]![0]!.id
    await vi.advanceTimersByTimeAsync(SEND_HARD_TIMEOUT_MS)
    await sending
    expect(store().messages[bot.id]?.[0]).toMatchObject({ delivery: 'no-reply', error: SEND_STILL_PENDING_TEXT })

    await store().retryMessage(bot.id, id)
    expect(sent).toHaveBeenCalledTimes(1)
    expect(store().messages[bot.id]?.[0]).toMatchObject({ delivery: 'no-reply', error: SEND_STILL_PENDING_TEXT })
    if (outcome === 'receipt') {
      first.resolve({ messageId: 'first', acceptedAt: 2, sessionId: 'initial' })
      await first.promise
      expect(store().messages[bot.id]?.[0]?.delivery).toBe('sent')
      await store().retryMessage(bot.id, id)
      expect(sent).toHaveBeenCalledTimes(1)
    } else {
      first.reject(new Error('transport went away'))
      await first.promise.catch(() => undefined)
      expect(store().messages[bot.id]?.[0]).toMatchObject({ delivery: 'no-reply', error: SEND_TIMEOUT_TEXT })
      const retrying = store().retryMessage(bot.id, id)
      oldAcceptance?.()
      expect(store().messages[bot.id]?.[0]?.delivery).toBe('sending')
      expect(sent).toHaveBeenCalledTimes(2)
      retry.resolve({ messageId: 'retry', acceptedAt: 3 })
      await retrying
      expect(store().messages[bot.id]?.[0]?.delivery).toBe('sent')
    }
  })

  it.each([
    { ok: false, status: 503, message: 'Gateway temporarily unavailable' },
    { ok: true, data: {} }
  ])('keeps the Hermes session and history when creation fails with %j', async (response) => {
    vi.stubGlobal('window', { electron: { hermes: { rpc: async () => response } } })
    const previous = { ...row('existing-message'), role: 'user' as const, botId: bot.id, accountId: bot.activeAccountId }
    useBotStore.setState({ messages: { [bot.id]: [previous] } })

    expect(await store().startNewHermesSession(bot.id)).toBe(false)
    expect(store().bots[0]?.activeSessionId).toBe('initial')
    expect(store().messages[bot.id]).toEqual([previous])
    expect(store().hermesSessionErrors[bot.id]).toBeTruthy()
  })

  it('gives each new legacy Hermes chat its own key without reusing a cached native session', async () => {
    const rpc = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { sessionId: 'old-native-session', text: 'old reply' } })
      .mockResolvedValueOnce({ ok: false, status: 404, message: 'Not supported' })
      .mockResolvedValueOnce({ ok: true, data: { text: 'new reply' } })
      .mockResolvedValueOnce({ ok: false, status: 405, message: 'Not supported' })
      .mockResolvedValueOnce({ ok: true, data: { text: 'another reply' } })
    vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: () => () => undefined } } })

    await store().sendMessage(bot.id, 'Old conversation')
    expect(store().bots[0]?.activeSessionId).toBe('old-native-session')
    expect(await store().startNewHermesSession(bot.id)).toBe(true)
    const firstKey = store().bots[0]?.hermesSessionKey
    expect(firstKey).toBeTruthy()
    expect(store().messages[bot.id]).toEqual([])
    await store().sendMessage(bot.id, 'First legacy chat')
    expect(rpc).toHaveBeenNthCalledWith(3, expect.objectContaining({
      sessionId: undefined, sessionKey: firstKey
    }))

    expect(await store().startNewHermesSession(bot.id)).toBe(true)
    const secondKey = store().bots[0]?.hermesSessionKey
    expect(secondKey).toBeTruthy()
    expect(secondKey).not.toBe(firstKey)
    await store().sendMessage(bot.id, 'Second legacy chat')
    expect(rpc).toHaveBeenNthCalledWith(5, expect.objectContaining({
      sessionId: undefined, sessionKey: secondKey
    }))
  })

  it('clears stale hermesSessionKey and restores cached Hermes messages immediately on switch', async () => {
    const cachedLoad = deferred<unknown>()
    const rpc = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { id: 'temp-session' } })
      .mockResolvedValueOnce(hermesHistoryResponse('saved-msg'))
      .mockResolvedValueOnce(hermesHistoryResponse('temp-msg'))
      .mockReturnValueOnce(cachedLoad.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const failed = chatMessage('msg_unsent_original', { delivery: 'failed' })
    useBotStore.setState({ messages: { [bot.id]: [failed] } })
    expect(await store().startNewHermesSession(bot.id, 'Temporary')).toBe(true)
    expect(store().bots[0]?.hermesSessionKey).toBeUndefined()

    await store().switchHermesSession(bot.id, 'saved-1')
    expect(store().bots[0]?.hermesSessionKey).toBeUndefined()
    expect(store().messages[bot.id]?.map(m => m.id)).toEqual(['saved-msg'])

    await store().switchHermesSession(bot.id, 'temp-session')
    const back = store().switchHermesSession(bot.id, 'saved-1')
    expect(store().messages[bot.id]?.map(m => m.id)).toEqual(['saved-msg'])
    cachedLoad.resolve(hermesHistoryResponse('saved-msg'))
    await back
    rpc.mockResolvedValueOnce(hermesHistoryResponse('server-msg'))
    await store().switchHermesSession(bot.id, 'initial')
    expect(store().messages[bot.id]).toContainEqual(failed)
  })

  it('adopts sessionId immediately on onAccepted and records localWaitMs for burst sends', async () => {
    vi.useFakeTimers()
    const draft = {
      ...bot,
      activeSessionId: 'draft_wait',
      hermesFace: {
        profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round' as const, color: 'ink' as const, animated: false
      }
    }
    useBotStore.setState({ bots: [draft], accounts: { [bot.activeAccountId]: connected('hermes') } })
    const finishSend = deferred<SendReceipt>()
    let acceptedCallback: ((sessionId?: string) => void) | undefined
    const send = mockHermesSend(async message => {
      acceptedCallback = message.onAccepted
      return finishSend.promise
    })

    const sending = store().sendMessage(bot.id, 'part 1', [], true)
    await vi.advanceTimersByTimeAsync(400)
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(send.mock.calls[0]?.[0].localWaitMs).toBeGreaterThanOrEqual(350)

    acceptedCallback?.('adopted-real-id')
    expect(store().bots[0]?.activeSessionId).toBe('adopted-real-id')
    finishSend.resolve({ messageId: 'done', acceptedAt: 1, sessionId: 'adopted-real-id' })
    await sending
  })

  it('tracks discovery and history load state to prevent ChatArea flashes and marks new sessions read', async () => {
    const undiscovered = { ...bot, activeSessionId: undefined, hermesPreview: undefined }
    const listPending = deferred<unknown>()
    const historyPending = deferred<unknown>()
    const rpc = vi.fn((req: { op: string }) => {
      if (req.op === 'listSessions') return listPending.promise
      if (req.op === 'getSessionMessages') return historyPending.promise
      if (req.op === 'createSession') return Promise.resolve({ ok: true, data: { id: 'fresh-server-id' } })
      return Promise.resolve({ ok: true, data: {} })
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({ bots: [undiscovered], messages: { [bot.id]: [chatMessage('visible-before-discovery')] } })

    const refreshing = store().refreshHermesChat(bot.id)
    expect(useHermesSessionActivity.getState().discoveringBots[bot.id]).toBe(1)
    listPending.resolve({ ok: true, data: [{ id: 'discovered-main', title: 'Bot Chat', archived: false }] })
    await vi.waitFor(() => expect(useHermesSessionActivity.getState().discoveringBots[bot.id]).toBeUndefined())
    const loadKey = JSON.stringify([bot.activeAccountId, 'discovered-main'])
    expect(useHermesSessionActivity.getState().loadingHistory[loadKey]).toBe(1)

    const failed = chatMessage('msg_failed_during_discovery', { delivery: 'failed' })
    useBotStore.setState({ messages: { [bot.id]: [...store().messages[bot.id]!, failed] } })
    store().setReplyTarget(bot.id, { messageId: failed.id, entryId: failed.id, quote: 'new quote', role: 'user' })
    historyPending.resolve(hermesHistoryResponse('discovered-msg'))
    await refreshing
    expect(useHermesSessionActivity.getState().loadingHistory[loadKey]).toBeUndefined()
    expect(store().bots[0]?.activeSessionId).toBe('discovered-main')
    expect(store().messages[bot.id]).toContainEqual(failed)
    expect(store().replyingTo[composerScope(store().bots[0]!)]?.quote).toBe('new quote')
    expect(store().hermesSessionViews[bot.id]).toEqual({
      accountId: bot.activeAccountId,
      sessionId: 'discovered-main',
      viewId: undefined
    })

    expect(await store().startNewHermesSession(bot.id, 'Fresh')).toBe(true)
    expect(useHermesSessionActivity.getState().historyReads[JSON.stringify([bot.activeAccountId, 'fresh-server-id'])]).toBeDefined()

    const emptyBot = { ...bot, id: 'empty-bot', activeSessionId: undefined, hermesPreview: undefined }
    const emptyRpc = vi.fn().mockResolvedValueOnce({ ok: true, data: [] })
    vi.stubGlobal('window', { electron: { hermes: { rpc: emptyRpc } } })
    useBotStore.setState({ bots: [emptyBot], messages: {} })
    await store().refreshHermesChat(emptyBot.id)
    expect(useHermesSessionActivity.getState().discoveredEmpty[emptyBot.id]).toBe(true)
  })
})

it('reloads a promoted attachment and subsequent queued text as separate unsent messages', async () => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value)
  })
  const active = deferred<unknown>()
  const rpc = vi.fn((request: { op: string }) => request.op === 'sendMessage'
    ? active.promise : Promise.resolve({ ok: true, data: [] }))
  vi.stubGlobal('window', { localStorage, addEventListener() {}, electron: { hermes: { rpc, onEvent: () => () => {} } } })
  vi.stubGlobal('document', { addEventListener() {} })
  vi.resetModules()
  const running = await import('./botStore')
  const state = running.useBotStore.getState
  const dashboard = { ...bot, hermesFace: { profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round' as const,
    color: 'ink' as const, animated: false } }
  running.useBotStore.setState({ bots: [dashboard], selectedBotId: bot.id, accounts: { [bot.activeAccountId]: connected('hermes') } })
  const original = state().sendMessage(bot.id, 'active', undefined, false, 'queue')
  const waiting = state().sendMessage(bot.id, 'waiting', undefined, false, 'queue')
  const attachment = state().sendMessage(bot.id, 'archive', [{ id: 'file', name: 'fixture.zip', size: 1,
    mimeType: 'application/zip', dataBase64: 'YQ==' }], false, 'queue')
  state().moveQueuedMessageNext(bot.id, state().messages[bot.id]!.find(row => row.text === 'archive')!.id)
  const later = state().sendMessage(bot.id, 'later', undefined, true, 'queue')
  try {
    running.flushWorkspacePersistence()
    vi.resetModules()
    const reopened = await import('./botStore')
    await reopened.useBotStore.getState().refreshHermesChat(bot.id)
    const rows = reopened.useBotStore.getState().messages[bot.id]?.slice(1) ?? []
    expect(rows.map(row => row.text)).toEqual(['archive', 'waiting', 'later'])
    expect(rows.every(row => row.delivery === 'failed')).toBe(true)
    expect(rows[0]?.attachments?.[0]).toMatchObject({ name: 'fixture.zip' })
    expect(rows[0]?.attachments?.[0]?.dataBase64).toBeUndefined()
    expect(rpc.mock.calls.filter(([request]) => request.op === 'sendMessage')).toHaveLength(1)
  } finally {
    for (const row of state().messages[bot.id] ?? []) {
      if (row.delivery === 'queued') state().cancelQueuedMessage(bot.id, row.id)
    }
    active.resolve({ ok: true, data: { silent: true, sessionId: bot.activeSessionId } })
    await Promise.all([original, waiting, attachment, later])
    vi.unstubAllGlobals()
    vi.resetModules()
  }
})

it('restores only the failed sends for the reopened bot, account and session', async () => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value)
  })
  let rejectSend = true
  const rpc = vi.fn(async (request: { op: string; sessionId?: string }) => {
    if (request.op === 'sendMessage') return rejectSend
      ? { ok: false, status: 503, message: 'Offline fixture' }
      : { ok: true, data: { sessionId: request.sessionId, silent: true } }
    return { ok: true, data: [] }
  })
  vi.stubGlobal('window', { localStorage, addEventListener() {}, electron: { hermes: {
    rpc, authStatus: async () => ({ signedIn: true, authMode: 'api-key' }), onEvent: () => () => {}
  } } })
  vi.stubGlobal('document', { addEventListener() {} })
  const load = async () => {
    vi.resetModules()
    return import('./botStore')
  }
  try {
    let app = await load()
    const state = () => app.useBotStore.getState()
    const b = { ...bot, activeSessionId: 'A' }
    const other = { ...b, id: 'other', activeSessionId: 'B' }
    app.useBotStore.setState({ bots: [b, other], accounts: { 'account-a': connected('hermes') }, messages: {} })
    await state().sendMessage(b.id, 'keep this', [], true)
    await state().sendMessage(b.id, 'file', [{ id: 'f', name: 'data.txt', size: 6,
      mimeType: 'text/plain', dataBase64: 'c2VjcmV0' }], true)
    const [failed, file] = state().messages[b.id]!
    expect(failed?.delivery).toBe('failed')
    await state().switchHermesSession(b.id, 'B')
    app.flushWorkspacePersistence()
    expect(values.get('hermes-bot-workspace-v1')).not.toContain('c2VjcmV0')
    app = await load()
    await state().connectAccount(b.activeAccountId, 'auto')
    expect(state().bots[0]?.activeSessionId).toBe('B')
    expect(state().messages[b.id]).toEqual([])
    await state().switchHermesSession(other.id, 'A')
    expect(state().messages[other.id]).toEqual([])
    state().setActiveAccount(b.id, 'account-b')
    await state().switchHermesSession(b.id, 'A')
    expect(state().messages[b.id]).toEqual([])
    state().setActiveAccount(b.id, 'account-a')
    await state().switchHermesSession(b.id, 'A')
    await state().switchHermesSession(b.id, 'A')
    expect(state().messages[b.id]?.map(row => row.id)).toEqual([failed!.id, file!.id])
    expect(state().messages[b.id]?.every(row => row.delivery === 'failed')).toBe(true)
    await state().retryMessage(b.id, file!.id)
    const sends = () => rpc.mock.calls.filter(([req]) => req.op === 'sendMessage')
    expect(sends()).toHaveLength(2)
    rejectSend = false
    await state().retryMessage(b.id, failed!.id)
    expect(sends()).toHaveLength(3)
    expect(sends().at(-1)?.[0].sessionId).toBe('A')
    state().deleteMessages(b.id, [file!.id])
    await state().switchHermesSession(b.id, 'B')
    app.flushWorkspacePersistence()
    app = await load()
    await state().switchHermesSession(b.id, 'A')
    expect(state().messages[b.id]).toEqual([])
    app.flushWorkspacePersistence()
  } finally {
    vi.unstubAllGlobals()
    vi.resetModules()
  }
})

it('removes only drafts for the deleted account and session, including persisted and reading drafts', async () => {
  const values = new Map<string, string>()
  vi.stubGlobal('localStorage', { getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value) })
  vi.resetModules()
  try {
    const drafts = await import('@/components/chat/composerDrafts')
    const app = await import('./botStore')
    const scope = (id: string, account: string, session: string, key?: string) =>
      drafts.composerScope({ id, activeAccountId: account, activeSessionId: session, hermesSessionKey: key })
    const removed = [scope('one', 'x', 'A'), scope('two', 'x', 'A', 'legacy')]
    const kept = [scope('one', 'x', 'B'), scope('one', 'y', 'A')]
    for (const key of [...removed, ...kept]) drafts.saveComposerDraft(key, key)
    drafts.saveComposerDraft('flush', '')
    const files = drafts.attachmentDraftFor(removed[1]!)
    const pending = files.add([new File(['bytes'], 'a.txt')])
    app.useBotStore.getState().clearHermesSessionCache('x', 'A')
    await pending
    expect(files.snapshot()).toEqual([])
    expect([...drafts.composerDrafts.keys()]).toEqual(kept)
    vi.resetModules()
    expect([...(await import('@/components/chat/composerDrafts')).composerDrafts.keys()]).toEqual(kept)
  } finally {
    vi.unstubAllGlobals()
    vi.resetModules()
  }
})

describe('Round 2 Slice C parity (botAuthor, aroundView, latestDescendant, branch, sidebar aggregation)', () => {
  beforeEach(() => {
    store().clearHermesSessionCache()
    useBotStore.setState({
      bots: [bot],
      messages: {},
      accounts: Object.fromEntries(bot.accountIds.map((id) => [id, connected('hermes', id)])),
      replyingTo: {},
      typing: {},
      activity: {},
      hermesAroundViews: {},
      hermesLatestDescendants: {},
      chatActionErrors: {},
      chatActionNotices: {},
      hermesSessionErrors: {},
      creatingHermesSessions: {},
      deletedHermesSessions: new Map(),
      selectedBotId: bot.id,
      settingsOpen: false
    })
  })

  afterEach(() => {
    flushWorkspacePersistence()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('passes through botAuthor, detects botAuthor changes in hydration, isolates fallbackKey, and excludes botAuthor from lastUserId', () => {
    const aliceAuthor = { id: 'bot:alice', name: 'Alice', handle: 'alice', isBot: true as const }
    const bobAuthor = { id: 'bot:bob', name: 'Bob', handle: 'bob', isBot: true as const }

    const normalized = hermesHistory(
      [{ id: 'hermes_1', role: 'user', text: 'ping', createdAt: 1000, botAuthor: aliceAuthor }],
      bot.id,
      bot.activeAccountId
    )
    expect(normalized?.[0]?.botAuthor).toEqual(aliceAuthor)

    // fastUnchangedHydrated must not skip update when botAuthor changes
    const updatedHydrated = hermesHistory(
      [{ id: 'hermes_1', role: 'user', text: 'ping', createdAt: 1000, botAuthor: bobAuthor }],
      bot.id,
      bot.activeAccountId
    )!
    const rehydrated = mergeHydratedMessages(normalized!, updatedHydrated, normalized!, true)
    expect(rehydrated).not.toBe(normalized)
    expect(rehydrated[0]?.botAuthor).toEqual(bobAuthor)

    // fallbackKey must never merge a local optimistic user send with a remote botAuthor relay of the same text
    const localSend = chatMessage('msg_local', { role: 'user', text: 'hello relay', createdAt: 2000, delivery: 'sending' })
    const remoteRelay = chatMessage('hermes_2', {
      role: 'user',
      text: 'hello relay',
      createdAt: 2100,
      delivery: 'sent',
      botAuthor: aliceAuthor
    })
    const merged = mergeHydratedMessages([localSend], [remoteRelay], [localSend], true)
    expect(merged.map((m) => m.id)).toEqual(['msg_local', 'hermes_2'])
    expect(merged[0]?.botAuthor).toBeUndefined()
    expect(merged[1]?.botAuthor).toEqual(aliceAuthor)

    // deriveBotLastMessageMeta skips botAuthor when determining lastUserId
    const humanUser = chatMessage('hermes_10', { role: 'user', text: 'real user', createdAt: 1000, delivery: 'sent' })
    const relayMsg = chatMessage('hermes_11', {
      role: 'user',
      text: 'from another bot',
      createdAt: 2000,
      delivery: 'sent',
      botAuthor: aliceAuthor
    })
    const meta = deriveBotLastMessageMeta([humanUser, relayMsg])
    expect(meta.lastUserId).toBe('hermes_10')
    expect(deriveBotLastMessageMeta([relayMsg]).lastUserId).toBeUndefined()
  })

  it('pages both ways across tool-only windows without replacing the opposite raw boundary', async () => {
    const page = (firstRowId: number, lastRowId: number, visibleIds: number[]) => ({
      ok: true,
      data: {
        supported: true, sessionId: 'initial',
        messages: visibleIds.map(id => row('hermes_' + id)),
        pagination: { firstRowId, lastRowId, hasOlder: firstRowId > 1, hasNewer: lastRowId < 180 }
      }
    })
    const rpc = vi.fn()
      .mockResolvedValueOnce(page(61, 120, [90]))
      .mockResolvedValueOnce(page(31, 90, []))
      .mockResolvedValueOnce(page(90, 149, []))
      .mockResolvedValueOnce(page(1, 60, [1]))
      .mockResolvedValueOnce(page(120, 180, [180]))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    await store().loadHermesAroundMessage?.(bot.id, 90)
    for (const direction of ['older', 'newer', 'older', 'newer'] as const) {
      await store().pageHermesAroundMessages?.(bot.id, direction)
    }
    expect(rpc.mock.calls.map(([req]) => req.rowId)).toEqual([90, 61, 120, 31, 149])
    const view = store().hermesAroundViews?.[bot.id]
    expect(view?.messages.map(message => message.id)).toEqual(['hermes_1', 'hermes_90', 'hermes_180'])
    expect(view).toMatchObject({ hasOlder: false, hasNewer: false, loading: false })
  })

  it('loads and pages aroundView independently, enforces race guards, and clears on navigation/send/disconnect', async () => {
    const rpc = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        data: {
          supported: true,
          sessionId: 'initial',
          messages: [
            { id: 'hermes_10', role: 'user', text: 'm10', createdAt: 10_000 },
            { id: 'hermes_11', role: 'assistant', text: 'm11', createdAt: 11_000 }
          ],
          pagination: { rowId: 10, limit: 60, returned: 2, order: 'oldest', offset: 10, total: 50, hasOlder: true, hasNewer: true }
        }
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          supported: true,
          sessionId: 'initial',
          messages: [
            { id: 'hermes_11', role: 'assistant', text: 'm11', createdAt: 11_000 },
            { id: 'hermes_12', role: 'user', text: 'm12', createdAt: 12_000 }
          ],
          pagination: { rowId: 11, limit: 60, returned: 2, order: 'oldest', offset: 11, total: 50, hasOlder: true, hasNewer: false }
        }
      })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const mainHistory = [chatMessage('hermes_49', { text: 'latest' })]
    useBotStore.setState({ messages: { [bot.id]: mainHistory } })

    await store().loadHermesAroundMessage?.(bot.id, 10)
    expect(store().messages[bot.id]).toBe(mainHistory)
    expect(store().hermesAroundViews?.[bot.id]).toMatchObject({
      accountId: 'account-a',
      sessionId: 'initial',
      anchorRowId: 10,
      hasOlder: true,
      hasNewer: true
    })

    await store().pageHermesAroundMessages?.(bot.id, 'newer')
    expect(store().hermesAroundViews?.[bot.id]?.messages.map((m) => m.id)).toEqual([
      'hermes_10', 'hermes_11', 'hermes_12'
    ])
    expect(store().hermesAroundViews?.[bot.id]?.hasOlder).toBe(true)
    expect(store().hermesAroundViews?.[bot.id]?.hasNewer).toBe(false)

    // Race guard: switching session discards in-flight around load
    const lateAround = deferred<unknown>()
    rpc.mockReturnValueOnce(lateAround.promise).mockResolvedValueOnce(hermesHistoryResponse('other-msg'))
    const pendingAround = store().loadHermesAroundMessage?.(bot.id, 5)
    await store().switchHermesSession(bot.id, 'other')
    expect(store().hermesAroundViews?.[bot.id]).toBeUndefined()
    lateAround.resolve({
      ok: true,
      data: {
        supported: true,
        sessionId: 'initial',
        messages: [{ id: 'hermes_5', role: 'user', text: 'late', createdAt: 5000 }],
        pagination: { rowId: 5, limit: 60, returned: 1, order: 'oldest', offset: 5, total: 50, hasOlder: false, hasNewer: true }
      }
    })
    await pendingAround
    expect(store().hermesAroundViews?.[bot.id]).toBeUndefined()

    // Clear on disconnect and sendMessage
    rpc.mockResolvedValueOnce({
      ok: true,
      data: {
        supported: true,
        sessionId: 'other',
        messages: [{ id: 'hermes_1', role: 'user', text: 'x', createdAt: 1000 }],
        pagination: { rowId: 1, limit: 60, returned: 1, order: 'oldest', offset: 0, total: 1, hasOlder: false, hasNewer: false }
      }
    })
    await store().loadHermesAroundMessage?.(bot.id, 1)
    expect(store().hermesAroundViews?.[bot.id]).toBeDefined()
    store().setAccountStatus(bot.activeAccountId, 'offline')
    expect(store().hermesAroundViews?.[bot.id]).toBeUndefined()

    store().setAccountStatus(bot.activeAccountId, 'online')
    useBotStore.setState({
      hermesAroundViews: {
        [bot.id]: { accountId: 'account-a', sessionId: 'other', anchorRowId: 1, messages: [], hasOlder: false, hasNewer: false, total: 0, offset: 0 }
      },
      hermesLatestDescendants: {
        [bot.id]: { accountId: 'account-a', requestedSessionId: 'other', sessionId: 'other-2', path: ['other', 'other-2'], changed: true, checkedAt: 1 }
      }
    })
    mockHermesSend(async () => ({ messageId: 'sent-1', acceptedAt: Date.now(), sessionId: 'other' }))
    await store().sendMessage(bot.id, 'new prompt')
    expect(store().hermesAroundViews?.[bot.id]).toBeUndefined()
    expect(store().hermesLatestDescendants?.[bot.id]).toBeUndefined()
  })

  it('drops stale latest-descendant responses on race and fails silently without setting errors', async () => {
    const late = deferred<unknown>()
    const rpc = vi.fn().mockReturnValueOnce(late.promise).mockResolvedValueOnce(hermesHistoryResponse('next-msg'))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const checking = store().checkHermesLatestDescendant?.(bot.id)
    await store().switchHermesSession(bot.id, 'next')
    late.resolve({
      ok: true,
      data: { supported: true, found: true, requestedSessionId: 'initial', sessionId: 'desc-1', path: ['initial', 'desc-1'], changed: true }
    })
    await expect(checking).resolves.toBeNull()
    expect(store().hermesLatestDescendants?.[bot.id]).toBeUndefined()

    // Valid response writes descendant; error fails silently
    rpc.mockResolvedValueOnce({
      ok: true,
      data: { supported: true, found: true, requestedSessionId: 'next', sessionId: 'desc-2', path: ['next', 'desc-2'], changed: true }
    })
    await store().checkHermesLatestDescendant?.(bot.id)
    expect(store().hermesLatestDescendants?.[bot.id]).toMatchObject({
      accountId: 'account-a',
      requestedSessionId: 'next',
      sessionId: 'desc-2',
      changed: true
    })

    // Deleted descendant sessionId is ignored and clears existing notice
    useBotStore.setState({
      deletedHermesSessions: new Map([['account-a', new Set(['desc-deleted'])]])
    })
    rpc.mockResolvedValueOnce({
      ok: true,
      data: { supported: true, found: true, requestedSessionId: 'next', sessionId: 'desc-deleted', path: ['next', 'desc-deleted'], changed: true }
    })
    await expect(store().checkHermesLatestDescendant?.(bot.id)).resolves.toBeNull()
    expect(store().hermesLatestDescendants?.[bot.id]).toBeUndefined()

    rpc.mockRejectedValueOnce(new Error('network blip'))
    await expect(store().checkHermesLatestDescendant?.(bot.id)).resolves.toBeNull()
    expect(store().chatActionErrors[bot.id]).toBeUndefined()
  })

  it.each(['missing', 'failed', 'foreign', 'inactive'])('refuses the %s branch anchor even when earlier text is available', async kind => {
    const rpc = vi.fn().mockResolvedValue({ ok: false, status: 503 })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const target = chatMessage('hermes_2', {
      accountId: kind === 'foreign' ? 'account-b' : bot.activeAccountId,
      delivery: kind === 'failed' ? 'failed' : 'sent'
    })
    useBotStore.setState({
      messages: { [bot.id]: [chatMessage('hermes_1'), ...(kind === 'missing' ? [] : [target]), chatMessage('hermes_3')] },
      selectedBotId: kind === 'inactive' ? 'other' : bot.id
    })
    expect(await store().branchHermesSession?.(bot.id, { throughMessageId: 2 })).toBeNull()
    expect(rpc).not.toHaveBeenCalled()
    if (kind !== 'inactive') expect(store().chatActionErrors[bot.id]).toContain('消息')
  })

  it('keeps confirmed quotes once per stored branch row and excludes unnumbered copies despite clock skew', async () => {
    const rpc = vi.fn().mockResolvedValue({ ok: false, status: 503 })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const quote = 'one\ntwo'
    const text = '> one\n> two\n\nbody'
    const local = chatMessage('msg_local', { text: 'body', replyQuote: quote, delivery: 'sent', createdAt: 2000 })
    const remote = chatMessage('hermes_2', { text, createdAt: 2000 })
    const merged = mergeHydratedMessages([local], [remote], [local], true)
    expect(merged[0]).toMatchObject({ id: 'hermes_2', text: 'body', hermesQuoteSeparated: true })
    useBotStore.setState({ messages: { [bot.id]: [
      chatMessage('hermes_1', { text, replyQuote: quote, createdAt: 1000 }),
      chatMessage('live-before', { text, createdAt: 4000 }),
      ...merged,
      chatMessage('live-after', { role: 'bot', text: 'later reply', createdAt: 1500 }),
      chatMessage('hermes_3', { text: 'later', createdAt: 3000 })
    ] } })
    await store().branchHermesSession?.(bot.id, { throughMessageId: 2 })
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({
      throughMessageId: 2, messages: [
        { role: 'user', content: text },
        { role: 'user', content: text }
      ]
    }))
  })

  it('branches stored session throughMessageId and shows notice when fallbackUsed is true', async () => {
    const rpc = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        data: { sessionId: 'branch-1', fallbackUsed: true }
      })
      .mockResolvedValueOnce({ ok: true, data: [] })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    useBotStore.setState({
      messages: {
        [bot.id]: [
          chatMessage('hermes_3', { role: 'user', text: 'later', createdAt: 3000, delivery: 'sent' })
        ]
      },
      hermesAroundViews: {
        [bot.id]: {
          accountId: 'account-a',
          sessionId: 'initial',
          anchorRowId: 1,
          messages: [
            chatMessage('hermes_1', { role: 'user', text: 'first\x00', createdAt: 1000, delivery: 'sent' }),
            chatMessage('hermes_2', { role: 'bot', text: 'second', createdAt: 2000 })
          ],
          hasOlder: false,
          hasNewer: true,
          total: 3,
          offset: 0
        }
      }
    })

    const res = await store().branchHermesSession?.(bot.id, { throughMessageId: 2, title: 'Branch Title' })
    expect(res).toMatchObject({ sessionId: 'branch-1', fallbackUsed: true })
    expect(rpc).toHaveBeenNthCalledWith(1, {
      accountId: 'account-a',
      op: 'branchStoredSession',
      parentSessionId: 'initial',
      idempotencyKey: expect.any(String),
      throughMessageId: 2,
      title: 'Branch Title',
      messages: [
        { role: 'user', content: 'first' },
        { role: 'assistant', content: 'second' }
      ]
    })
    expect(store().bots[0]?.activeSessionId).toBe('branch-1')
    expect(store().hermesAroundViews?.[bot.id]).toBeUndefined()
    expect(store().chatActionNotices[bot.id]).toBe('当前网关不支持服务端拷贝历史，已新建空白分支会话')
  })

  it('preserves existing previews for failed profiles in applySidebarSessionsSnapshot and maps default profile', () => {
    const defaultBot: Bot = {
      ...bot,
      id: 'b-default',
      activeAccountId: 'acc-default',
      accountIds: ['acc-default'],
      activeSessionId: undefined,
      hermesPreview: { sessionId: 'old-default', text: 'old default', createdAt: 1000 },
      hermesFace: { profile: 'default', group: 'gw-1', title: 'Default', shape: 'round', color: 'ink', animated: false }
    }
    const coderBot: Bot = {
      ...bot,
      id: 'b-coder',
      activeAccountId: 'acc-coder',
      accountIds: ['acc-coder'],
      activeSessionId: undefined,
      hermesPreview: { sessionId: 'old-coder', text: 'keep me', createdAt: 2000 },
      hermesFace: { profile: 'coder', group: 'gw-1', title: 'Coder', shape: 'round', color: 'ink', animated: false }
    }
    const otherGatewayBot: Bot = {
      ...bot,
      id: 'b-other',
      activeAccountId: 'acc-other',
      accountIds: ['acc-other'],
      activeSessionId: undefined,
      hermesPreview: { sessionId: 'other-gw', text: 'untouched', createdAt: 3000 },
      hermesFace: { profile: 'default', group: 'gw-2', title: 'Other', shape: 'round', color: 'ink', animated: false }
    }
    useBotStore.setState({
      bots: [defaultBot, coderBot, otherGatewayBot],
      accounts: {
        'acc-default': connected('hermes', 'acc-default'),
        'acc-coder': connected('hermes', 'acc-coder'),
        'acc-other': connected('hermes', 'acc-other')
      }
    })

    store().applySidebarSessionsSnapshot?.('acc-default', {
      supported: true,
      recents: {
        sessions: [
          // Omitted profile maps to 'default'
          { id: 'main-default', title: 'Bot Chat', preview: 'updated default', lastActive: 5000 },
          { id: 'main-coder', profile: 'coder', title: 'Bot Chat', preview: 'should not overwrite', lastActive: 9000 }
        ]
      },
      cron: { sessions: [] },
      messaging: { sessions: [] },
      errors: [{ profile: 'coder', message: 'read failed' }],
      profilesFailed: ['coder']
    })

    const nextBots = store().bots
    expect(nextBots.find((b) => b.id === 'b-default')?.hermesPreview).toEqual({
      sessionId: 'main-default',
      text: 'updated default',
      createdAt: 5_000_000
    })
    expect(nextBots.find((b) => b.id === 'b-coder')?.hermesPreview).toEqual({
      sessionId: 'old-coder',
      text: 'keep me',
      createdAt: 2000
    })
    expect(nextBots.find((b) => b.id === 'b-other')?.hermesPreview).toEqual({
      sessionId: 'other-gw',
      text: 'untouched',
      createdAt: 3000
    })
  })

  it('uses getSidebarSessions per gateway group and smoothly falls back to refreshHermesChat when unsupported', async () => {
    const b1: Bot = {
      ...bot,
      id: 'b1',
      activeAccountId: 'acc-1',
      accountIds: ['acc-1'],
      hermesFace: { profile: 'default', group: 'gw-1', title: 'One', shape: 'round', color: 'ink', animated: false }
    }
    const b2: Bot = {
      ...bot,
      id: 'b2',
      activeAccountId: 'acc-2',
      accountIds: ['acc-2'],
      activeSessionId: undefined,
      hermesFace: { profile: 'coder', group: 'gw-1', title: 'Two', shape: 'round', color: 'ink', animated: false }
    }
    const b3: Bot = {
      ...bot,
      id: 'b3',
      activeAccountId: 'acc-3',
      accountIds: ['acc-3'],
      activeSessionId: 's3',
      hermesFace: { profile: 'writer', group: 'gw-1', title: 'Three', shape: 'round', color: 'ink', animated: false }
    }
    useBotStore.setState({
      bots: [b1, b2, b3],
      selectedBotId: b1.id,
      accounts: {
        'acc-1': connected('hermes', 'acc-1'),
        'acc-2': connected('hermes', 'acc-2'),
        'acc-3': connected('hermes', 'acc-3')
      }
    })

    // Case 1: supported === true -> single getSidebarSessions call updates all background bots
    const rpc = vi.fn().mockResolvedValueOnce({
      ok: true,
      data: {
        supported: true,
        recents: {
          sessions: [
            { id: 's2', profile: 'coder', title: 'Bot Chat', preview: 'coder preview', lastActive: 4000 },
            { id: 's3', profile: 'writer', title: 'Bot Chat', preview: 'writer preview', lastActive: 5000 }
          ]
        },
        cron: { sessions: [] },
        messaging: { sessions: [] },
        errors: []
      }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const lastRead = new Map<string, number>()
    await pollBackgroundSidebarSessions({
      ids: ['b1', 'b2', 'b3'],
      lastRead,
      wake: true,
      isDisposed: () => false
    })

    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith({
      accountId: 'acc-1',
      op: 'getSidebarSessions',
      recentsProfile: 'all',
      recentsLimit: 50
    })
    expect(store().bots.find((b) => b.id === 'b2')?.hermesPreview?.text).toBe('coder preview')
    expect(store().bots.find((b) => b.id === 'b3')?.hermesPreview?.text).toBe('writer preview')
    expect(store().chatActionErrors).toEqual({})

    // Case 2: supported === false -> smoothly falls back to per-bot refreshHermesChat(id, true)
    rpc.mockReset()
    rpc.mockImplementation(async ({ op, sessionId }: { op: string; sessionId?: string }) => {
      if (op === 'getSidebarSessions') {
        return {
          ok: true,
          data: {
            supported: false,
            recents: { sessions: [] },
            cron: { sessions: [] },
            messaging: { sessions: [] },
            errors: []
          }
        }
      }
      if (op === 'listSessions') return { ok: true, data: [{ id: 's2-fallback', title: 'Bot Chat' }] }
      if (op === 'getSessionMessages') return hermesHistoryResponse(sessionId === 's3' ? 'fallback-3' : 'fallback-2')
      return { ok: true, data: [] }
    })

    lastRead.clear()
    await pollBackgroundSidebarSessions({
      ids: ['b1', 'b2', 'b3'],
      lastRead,
      wake: true,
      isDisposed: () => false
    })

    expect(rpc.mock.calls.map(([req]) => req.op)).toEqual([
      'getSidebarSessions',
      'listSessions',
      'getSessionMessages',
      'getSessionMessages'
    ])
    expect(store().bots.find((b) => b.id === 'b2')?.hermesPreview?.text).toBe('fallback-2')
    expect(store().bots.find((b) => b.id === 'b3')?.hermesPreview?.text).toBe('fallback-3')
    expect(store().chatActionErrors).toEqual({})
  })

  it('branches the row selected by the user and does not reopen it after navigating away', async () => {
    const pending = deferred<{ ok: true; data: { storedSessionId: string } }>()
    const rpc = vi.fn(({ op }: { op: string }) =>
      op === 'branchStoredSession' ? pending.promise : Promise.resolve(hermesHistoryResponse('new view')))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const source = { accountId: bot.activeAccountId, sessionId: 'parent-B' }
    const creation = store().branchHermesSession?.(bot.id, { source })
    expect(rpc).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      op: 'branchStoredSession', parentSessionId: 'parent-B', accountId: bot.activeAccountId
    }))

    await store().switchHermesSession(bot.id, 'selected-C')
    pending.resolve({ ok: true, data: { storedSessionId: 'new-branch' } })

    expect(await creation).toEqual({ storedSessionId: 'new-branch' })
    expect(store().bots.find(row => row.id === bot.id)?.activeSessionId).toBe('selected-C')
    expect(rpc.mock.calls.map(([request]) => request.op)).toEqual(['branchStoredSession', 'getSessionMessages'])
  })

  it('starts a fresh branch request when the same account logs in again', async () => {
    const old = deferred<{ ok: true; data: { storedSessionId: string } }>()
    const fresh = deferred<{ ok: true; data: { storedSessionId: string } }>()
    const rpc = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise)
      .mockResolvedValue(hermesHistoryResponse('fresh branch'))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const source = { accountId: bot.activeAccountId, sessionId: 'parent-B' }
    const previous = store().branchHermesSession?.(bot.id, { source })
    invalidateHermesLogin([bot.activeAccountId])
    const current = store().branchHermesSession?.(bot.id, { source })
    expect(rpc.mock.calls.map(([request]) => request.parentSessionId)).toEqual(['parent-B', 'parent-B'])

    old.resolve({ ok: true, data: { storedSessionId: 'old-branch' } })
    expect(await previous).toBeNull()
    expect(store().bots.find(row => row.id === bot.id)?.activeSessionId).toBe(bot.activeSessionId)

    fresh.resolve({ ok: true, data: { storedSessionId: 'fresh-branch' } })
    expect(await current).toEqual({ storedSessionId: 'fresh-branch' })
    expect(store().bots.find(row => row.id === bot.id)?.activeSessionId).toBe('fresh-branch')
  })

  it('deduplicates concurrent branchHermesSession clicks, prefers storedSessionId, and rejects empty throughMessageId branches', async () => {
    const pendingBranch = deferred<{ ok: true; data: { sessionId: string; storedSessionId: string } }>()
    const rpc = vi.fn(({ op }: { op: string }) =>
      op === 'branchStoredSession' ? pendingBranch.promise : Promise.resolve(hermesHistoryResponse('branched-msg'))
    )
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    // Empty text before throughMessageId: rejects cleanly without calling RPC
    useBotStore.setState({
      messages: {
        [bot.id]: [
          chatMessage('hermes_1', { role: 'user', text: '   ', createdAt: 1000, delivery: 'sent', media: [{ kind: 'image', path: 'x.png' }] })
        ]
      }
    })
    const emptyRes = await store().branchHermesSession?.(bot.id, { throughMessageId: 1 })
    expect(emptyRes).toBeNull()
    expect(store().chatActionErrors[bot.id]).toBe('当前消息之前没有可分支的文本对话')
    expect(rpc).not.toHaveBeenCalled()

    // Concurrent clicks reuse the same flight & idempotencyKey and switch to storedSessionId
    useBotStore.setState({
      messages: {
        [bot.id]: [
          chatMessage('hermes_1', { role: 'user', text: 'keep me', createdAt: 1000, delivery: 'sent' })
        ]
      }
    })
    const firstClick = store().branchHermesSession?.(bot.id, { throughMessageId: 1 })
    const secondClick = store().branchHermesSession?.(bot.id, { throughMessageId: 1 })
    expect(rpc).toHaveBeenCalledTimes(1)
    pendingBranch.resolve({ ok: true, data: { sessionId: 'ephemeral-id', storedSessionId: 'stored-branch-id' } })
    const [r1, r2] = await Promise.all([firstClick, secondClick])
    expect(r1).toEqual(r2)
    expect(store().bots[0]?.activeSessionId).toBe('stored-branch-id')
  })

  it('preserves hermesPreview.botAuthor in refreshHermesChat and applySidebarSessionsSnapshot, and enforces account authorization', async () => {
    const relayAuthor = { name: 'Alice', handle: 'alice', isBot: true as const }
    const b1: Bot = {
      ...bot,
      id: 'b1',
      activeAccountId: 'acc-1',
      accountIds: ['acc-1'],
      activeSessionId: 's1',
      hermesFace: { profile: 'default', group: 'gw-1', title: 'One', shape: 'round', color: 'ink', animated: false }
    }
    const secondaryOnlyBot: Bot = {
      ...bot,
      id: 'b-secondary',
      activeAccountId: 'acc-other',
      accountIds: ['acc-other', 'acc-1'],
      activeSessionId: undefined,
      hermesPreview: { sessionId: 's-sec', text: 'do not touch', createdAt: 100 },
      hermesFace: undefined
    }
    useBotStore.setState({
      bots: [b1, secondaryOnlyBot],
      selectedBotId: 'elsewhere',
      accounts: {
        'acc-1': connected('hermes', 'acc-1'),
        'acc-other': connected('hermes', 'acc-other')
      }
    })

    const rpc = vi.fn().mockResolvedValueOnce({
      ok: true,
      data: [{ id: 'hermes_9', role: 'user', text: 'ping from alice', createdAt: 9000, botAuthor: relayAuthor }]
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    await store().refreshHermesChat('b1', true)
    expect(store().bots.find((b) => b.id === 'b1')?.hermesPreview).toEqual({
      sessionId: 's1',
      text: 'ping from alice',
      createdAt: 9000,
      botAuthor: relayAuthor
    })

    // applySidebarSessionsSnapshot preserves existing same-session message-backed previews
    // (because gateway `/api/profiles/sessions/sidebar` returns the first user prompt as `preview`,
    // not the latest message), reports advancedBotIds for follow-up tail reads, preserves picked.botAuthor
    // when seeding a brand-new session, never matches secondary accountIds, and skips when offline.
    const snapshotOutcome = store().applySidebarSessionsSnapshot?.('acc-1', {
      supported: true,
      recents: {
        sessions: [
          {
            id: 's1',
            profile: 'default',
            title: 'Bot Chat',
            preview: 'from bob',
            botAuthor: { name: 'Bob', handle: 'bob', isBot: true },
            lastActive: 10_000
          }
        ]
      },
      cron: { sessions: [] },
      messaging: { sessions: [] },
      errors: []
    })
    expect(snapshotOutcome?.advancedBotIds).toContain('b1')
    expect(store().bots.find((b) => b.id === 'b1')?.hermesPreview).toEqual({
      sessionId: 's1',
      text: 'ping from alice',
      createdAt: 9000,
      botAuthor: relayAuthor
    })
    expect(store().bots.find((b) => b.id === 'b-secondary')?.hermesPreview?.text).toBe('do not touch')

    // On a newly discovered session (no existing preview/local transcript), picked.botAuthor is preserved
    useBotStore.setState((state) => ({
      bots: state.bots.map((entry) => entry.id === 'b1' ? { ...entry, activeSessionId: undefined, hermesPreview: undefined } : entry)
    }))
    store().applySidebarSessionsSnapshot?.('acc-1', {
      supported: true,
      recents: {
        sessions: [
          {
            id: 's-new',
            profile: 'default',
            title: 'Bot Chat',
            preview: 'from bob',
            botAuthor: { name: 'Bob', handle: 'bob', isBot: true },
            lastActive: 10_000
          }
        ]
      },
      cron: { sessions: [] },
      messaging: { sessions: [] },
      errors: []
    })
    expect(store().bots.find((b) => b.id === 'b1')?.hermesPreview).toEqual({
      sessionId: 's-new',
      text: 'from bob',
      createdAt: 10_000_000,
      botAuthor: { name: 'Bob', handle: 'bob', isBot: true }
    })

    // Offline account cannot apply snapshot; pollBackgroundSidebarSessions re-checks after RPC resolves
    const slowRpc = deferred<unknown>()
    vi.stubGlobal('window', { electron: { hermes: { rpc: vi.fn().mockReturnValueOnce(slowRpc.promise) } } })
    const polling = pollBackgroundSidebarSessions({
      ids: ['b1'],
      lastRead: new Map(),
      wake: true,
      isDisposed: () => false
    })
    store().setAccountStatus('acc-1', 'offline')
    slowRpc.resolve({
      ok: true,
      data: {
        supported: true,
        recents: { sessions: [{ id: 's-new', profile: 'default', preview: 'stale offline update', lastActive: 20_000 }] },
        cron: { sessions: [] },
        messaging: { sessions: [] },
        errors: []
      }
    })
    await polling
    expect(store().bots.find((b) => b.id === 'b1')?.hermesPreview?.text).toBe('from bob')
  })

  it('never overwrites latest sidebar preview with first-message opener from getSidebarSessions, heals persisted opener, and avoids 30s re-fetch loops', async () => {
    const alBrooks: Bot = {
      ...bot,
      id: 'b-albrooks',
      name: 'AlBrooks',
      activeAccountId: 'acc-ab',
      accountIds: ['acc-ab'],
      activeSessionId: 'sess-ab',
      hermesPreview: { sessionId: 'sess-ab', text: '涛哥，结论先说：有几个贴边的观察位', createdAt: 100_000 },
      hermesFace: { profile: 'albrooks', group: 'gw-trade', title: 'AlBrooks', shape: 'round', color: 'ink', animated: false }
    }
    const otherBot: Bot = {
      ...bot,
      id: 'b-other',
      name: '咚咚',
      activeAccountId: 'acc-dd',
      accountIds: ['acc-dd'],
      activeSessionId: 'sess-dd',
      hermesFace: { profile: 'default', group: 'gw-trade', title: '咚咚', shape: 'round', color: 'ink', animated: false }
    }
    const coldBot: Bot = {
      ...bot,
      id: 'b-cold',
      name: '冷冷',
      activeAccountId: 'acc-ll',
      accountIds: ['acc-ll'],
      activeSessionId: undefined,
      hermesPreview: undefined,
      hermesFace: { profile: 'lengleng', group: 'gw-trade', title: '冷冷', shape: 'round', color: 'ink', animated: false }
    }
    useBotStore.setState({
      bots: [alBrooks, otherBot, coldBot],
      selectedBotId: otherBot.id,
      accounts: {
        'acc-ab': connected('hermes', 'acc-ab'),
        'acc-dd': connected('hermes', 'acc-dd'),
        'acc-ll': connected('hermes', 'acc-ll')
      },
      messages: {
        'b-albrooks': [
          { id: 'hermes_1', botId: 'b-albrooks', accountId: 'acc-ab', role: 'user', text: '帮我将附件中的闪迪看盘工具部署', createdAt: 10_000 },
          { id: 'hermes_42', botId: 'b-albrooks', accountId: 'acc-ab', role: 'bot', text: '涛哥，结论先说：有几个贴边的观察位', createdAt: 100_000 }
        ]
      }
    })

    // Gateway `/api/profiles/sessions/sidebar` returns the FIRST user prompt as `preview`
    // while `lastActive` is slightly newer than `last.createdAt` (102_500ms vs 100_000ms).
    let abLastActive = 102_500
    let abMessageCount = 42
    let abTailText = '涛哥，结论先说：有几个贴边的观察位'
    let abTailCreatedAt = 100_000
    const rpc = vi.fn(async (req: { op: string; sessionId?: string }) => {
      if (req.op === 'getSidebarSessions') {
        return {
          ok: true,
          data: {
            supported: true,
            recents: {
              sessions: [
                {
                  id: 'sess-ab',
                  profile: 'albrooks',
                  title: 'Bot Chat',
                  preview: '帮我将附件中的闪迪看盘工具部署',
                  lastActive: abLastActive,
                  messageCount: abMessageCount
                },
                {
                  id: 'sess-ll',
                  profile: 'lengleng',
                  title: 'Bot Chat',
                  preview: '冷冷的第一条历史开场白',
                  lastActive: 90_000,
                  messageCount: 18
                }
              ]
            },
            cron: { sessions: [] },
            messaging: { sessions: [] },
            errors: []
          }
        }
      }
      if (req.op === 'getSessionMessages' && req.sessionId === 'sess-ab') {
        return {
          ok: true,
          data: {
            messages: [{ id: 'hermes_42', role: 'bot', text: abTailText, createdAt: abTailCreatedAt }]
          }
        }
      }
      if (req.op === 'getSessionMessages' && req.sessionId === 'sess-ll') {
        return {
          ok: true,
          data: {
            messages: [{ id: 'hermes_18', role: 'bot', text: '涛哥，是刚才的讲法的问题', createdAt: 89_000 }]
          }
        }
      }
      return { ok: true, data: [] }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    // 1. First poll: never clobbers AlBrooks with first user prompt, fetches real tail for multi-message cold bot
    await pollBackgroundSidebarSessions({
      ids: ['b-albrooks', 'b-other', 'b-cold'],
      lastRead: new Map(),
      wake: true,
      isDisposed: () => false
    })
    expect(store().bots.find((b) => b.id === 'b-albrooks')?.hermesPreview?.text).toBe('涛哥，结论先说：有几个贴边的观察位')
    expect(store().bots.find((b) => b.id === 'b-cold')?.hermesPreview?.text).toBe('涛哥，是刚才的讲法的问题')

    // 2. Second poll with unchanged lastActive/messageCount: watermark prevents redundant getSessionMessages calls
    rpc.mockClear()
    await pollBackgroundSidebarSessions({
      ids: ['b-albrooks', 'b-other', 'b-cold'],
      lastRead: new Map(),
      wake: true,
      isDisposed: () => false
    })
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'getSidebarSessions' }))
    expect(store().bots.find((b) => b.id === 'b-albrooks')?.hermesPreview?.text).toBe('涛哥，结论先说：有几个贴边的观察位')

    // 3. Real new server reply arrives -> watermark detects advance and fetches actual new reply without flashing opener
    abLastActive = 200_500
    abMessageCount = 44
    abTailText = '行情提醒：PLTR 贴近上沿 207.45'
    abTailCreatedAt = 200_000
    rpc.mockClear()
    await pollBackgroundSidebarSessions({
      ids: ['b-albrooks', 'b-other', 'b-cold'],
      lastRead: new Map(),
      wake: true,
      isDisposed: () => false
    })
    expect(store().bots.find((b) => b.id === 'b-albrooks')?.hermesPreview?.text).toBe('行情提醒：PLTR 贴近上沿 207.45')

    // 4. Persisted poisoned opener from older app versions is healed immediately from local transcript
    useBotStore.setState((state) => ({
      bots: state.bots.map((entry) =>
        entry.id === 'b-albrooks'
          ? {
              ...entry,
              hermesPreview: {
                sessionId: 'sess-ab',
                text: '帮我将附件中的闪迪看盘工具部署',
                createdAt: 102_500
              }
            }
          : entry
      )
    }))
    store().applySidebarSessionsSnapshot?.('acc-ab', {
      supported: true,
      recents: {
        sessions: [
          {
            id: 'sess-ab',
            profile: 'albrooks',
            title: 'Bot Chat',
            preview: '帮我将附件中的闪迪看盘工具部署',
            lastActive: 102_500,
            messageCount: 42
          }
        ]
      },
      cron: { sessions: [] },
      messaging: { sessions: [] },
      errors: []
    })
    expect(store().bots.find((b) => b.id === 'b-albrooks')?.hermesPreview?.text).toBe('涛哥，结论先说：有几个贴边的观察位')
  })

  it('limits mergePersistedWorkspace prefix migration to hermes_ user rows without truncating >2000 chars and preserves preview botAuthor', () => {
    const longBody = 'Z'.repeat(2400)
    const persisted = {
      bots: [
        {
          ...bot,
          hermesPreview: {
            sessionId: 'initial',
            text: 'Message from 🤖 Alice (@alice):  preview body  ',
            createdAt: 1234,
            botAuthor: { id: 'bot:alice', name: 'Alice', isBot: true as const }
          }
        }
      ],
      accounts: { [bot.activeAccountId]: connected('hermes') },
      messages: {
        [bot.id]: [
          {
            id: 'hermes_1',
            botId: bot.id,
            accountId: bot.activeAccountId,
            role: 'user' as const,
            text: `Message from 🤖 Alice (@alice): ${longBody}`,
            createdAt: 1000
          },
          {
            id: 'msg_local',
            botId: bot.id,
            accountId: bot.activeAccountId,
            role: 'user' as const,
            text: 'Message from 🤖 Alice (@alice): typed by human',
            createdAt: 2000
          }
        ]
      }
    }

    const merged = mergePersistedWorkspace(persisted, store())
    expect(merged.messages[bot.id]?.[0]).toMatchObject({
      id: 'hermes_1',
      text: longBody,
      botAuthor: { name: 'Alice', handle: 'alice', isBot: true }
    })
    expect(merged.messages[bot.id]?.[1]).toMatchObject({
      id: 'msg_local',
      text: 'Message from 🤖 Alice (@alice): typed by human'
    })
    expect(merged.messages[bot.id]?.[1]?.botAuthor).toBeUndefined()
    expect(merged.bots[0]?.hermesPreview).toEqual({
      sessionId: 'initial',
      text: 'preview body',
      createdAt: 1234,
      botAuthor: { id: 'bot:alice', name: 'Alice', isBot: true }
    })
  })

  it('dispatches the first busy steer immediately and coalesces subsequent rapid steer follow-ups into one RPC', async () => {
    vi.useFakeTimers()
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: true
    } }] })
    const first = deferred<SendReceipt>()
    mockHermesSend(async () => ({ messageId: 'done', acceptedAt: 1, sessionId: 'initial' }))
      .mockReturnValueOnce(first.promise)
    const rpc = vi.fn().mockResolvedValue({ ok: true, data: { redirected: true } })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const activeSend = store().sendMessage(bot.id, 'Main prompt', undefined, false)
    await vi.waitFor(() => expect(store().messages[bot.id]?.[0]?.delivery).toBe('sending'))
    store().setTyping(bot.id, true)

    // 1st steer dispatches immediately (0ms delay).
    await store().sendMessage(bot.id, 'Steer 1', undefined, true)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'steerMessage', text: 'Steer 1' }))

    // Rapid 2nd/3rd/4th follow-ups within 1.5s coalesce via burst debounce instead of hammering session.redirect.
    await vi.advanceTimersByTimeAsync(150)
    const p2 = store().sendMessage(bot.id, 'Steer 2', undefined, true)
    await vi.advanceTimersByTimeAsync(150)
    const p3 = store().sendMessage(bot.id, 'Steer 3', undefined, true)
    await vi.advanceTimersByTimeAsync(150)
    const p4 = store().sendMessage(bot.id, 'Steer 4', undefined, true)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(store().messages[bot.id]?.filter(m => m.role === 'user').map(m => m.text)).toEqual([
      'Main prompt',
      'Steer 1',
      'Steer 2\n\nSteer 3\n\nSteer 4'
    ])

    await vi.advanceTimersByTimeAsync(349)
    expect(rpc).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await Promise.all([p2, p3, p4])
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'steerMessage', text: 'Steer 2\n\nSteer 3\n\nSteer 4' }))

    // Explicit steer-only remains immediate even inside the cooldown window.
    await store().sendMessage(bot.id, 'Urgent steer-only', undefined, true, 'steer-only')
    expect(rpc).toHaveBeenCalledTimes(3)
    expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ op: 'steerMessage', text: 'Urgent steer-only' }))

    first.resolve({ messageId: 'first', acceptedAt: 1, sessionId: 'initial' })
    await activeSend
  })

  it('coalesces rapid follow-ups during external turns, resets pacing on finishReply/cooldown expiry, and keeps stop-and-send immediate', async () => {
    vi.useFakeTimers()
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: true
    } }] })
    const key = hermesModelTargetKey(bot.activeAccountId, bot.activeSessionId)
    const activity = useHermesSessionActivity.getState()
    activity.observeGatewayTurn(key, 'working', 'ext-run-1')
    let liveStatus: 'working' | 'idle' = 'working'
    const rpc = vi.fn(async ({ op }: { op: string; text?: string }) => {
      if (op === 'sessionLiveStatus') return { ok: true, data: liveStatus }
      if (op === 'interruptSession') {
        liveStatus = 'idle'
        activity.observeGatewayTurn(key)
        return { ok: true, data: { stopped: true } }
      }
      return { ok: true, data: { redirected: true } }
    })
    const send = mockHermesSend(async req => ({ messageId: `m-${req.text}`, acceptedAt: 1, sessionId: 'initial' }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const steerTexts = () => rpc.mock.calls.flatMap(([r]) => r.op === 'steerMessage' ? [r.text] : [])
    try {
      // External turn 1st steer -> immediate (sessionLiveStatus + steerMessage).
      const ext1 = store().sendMessage(bot.id, 'Ext 1', undefined, true)
      await vi.advanceTimersByTimeAsync(0)
      await ext1
      expect(steerTexts()).toEqual(['Ext 1'])

      // External turn 2nd/3rd rapid follow-ups -> debounced & combined into ONE steerMessage.
      await vi.advanceTimersByTimeAsync(100)
      const ext2 = store().sendMessage(bot.id, 'Ext 2', undefined, true)
      await vi.advanceTimersByTimeAsync(100)
      const ext3 = store().sendMessage(bot.id, 'Ext 3', undefined, true)
      expect(steerTexts()).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(350)
      await Promise.all([ext2, ext3])
      expect(steerTexts()).toEqual(['Ext 1', 'Ext 2\n\nExt 3'])

      // Cooldown expiry (> 1500ms) restores 0ms first-steer dispatch.
      await vi.advanceTimersByTimeAsync(1_600)
      const ext4 = store().sendMessage(bot.id, 'Ext after cooldown', undefined, true)
      await vi.advanceTimersByTimeAsync(0)
      await ext4
      expect(steerTexts().at(-1)).toBe('Ext after cooldown')

      // stop-and-send inside the 1500ms window remains immediate without burst delay.
      const interrupted = store().sendMessage(bot.id, 'Interrupt now', undefined, true, 'stop-and-send')
      await vi.advanceTimersByTimeAsync(0)
      await interrupted
      expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'interruptSession', externalTurn: true }))
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Interrupt now' }))

      // finishReply resets pacing immediately for a consecutive local turn within 1500ms.
      const secondTurn = deferred<SendReceipt>()
      send.mockReturnValueOnce(secondTurn.promise)
      const t2 = store().sendMessage(bot.id, 'Turn 2', undefined, false)
      await vi.advanceTimersByTimeAsync(0)
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Turn 2' }))
      store().setTyping(bot.id, true)
      await store().sendMessage(bot.id, 'Turn 2 Steer 1', undefined, true)
      store().finishReply(bot.id)
      secondTurn.resolve({ messageId: 't2', acceptedAt: 1, sessionId: 'initial' })
      await t2

      const thirdTurn = deferred<SendReceipt>()
      send.mockReturnValueOnce(thirdTurn.promise)
      const t3 = store().sendMessage(bot.id, 'Turn 3', undefined, false)
      await vi.advanceTimersByTimeAsync(0)
      expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Turn 3' }))
      store().setTyping(bot.id, true)
      await store().sendMessage(bot.id, 'Turn 3 Immediate Steer', undefined, true)
      expect(steerTexts().at(-1)).toBe('Turn 3 Immediate Steer')
      thirdTurn.resolve({ messageId: 't3', acceptedAt: 1, sessionId: 'initial' })
      await t3
    } finally {
      activity.observeGatewayTurn(key)
    }
  })

  it('marks redirect_restart_limit_exceeded non-retryable no-reply and queues debounced steers if turn ends before burst flush', async () => {
    vi.useFakeTimers()
    useBotStore.setState({ bots: [{ ...bot, hermesFace: {
      profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: true
    } }] })
    const turn1 = deferred<SendReceipt>()
    const send = mockHermesSend(async req => ({ messageId: `m-${req.text}`, acceptedAt: 1, sessionId: 'initial' }))
      .mockReturnValueOnce(turn1.promise)
    const rpc = vi.fn()
      .mockResolvedValueOnce({ ok: true, data: { redirected: true } })
      .mockResolvedValueOnce({ ok: false, code: 'redirect_restart_limit_exceeded', message: HERMES_REDIRECT_LIMIT_TEXT })
      .mockResolvedValue({ ok: true, data: 'idle' })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const t1 = store().sendMessage(bot.id, 'Turn 1', undefined, false)
    await vi.advanceTimersByTimeAsync(0)
    expect(send).toHaveBeenCalledTimes(1)
    store().setTyping(bot.id, true)

    await store().sendMessage(bot.id, 'Steer A', undefined, true)
    // Steer B debounces behind Steer A, then Turn 1 finishes before the 350ms timer fires -> falls back to new turn.
    const steerB = store().sendMessage(bot.id, 'Steer B', undefined, true)
    store().finishReply(bot.id)
    turn1.resolve({ messageId: 't1', acceptedAt: 1, sessionId: 'initial' })
    await t1
    await vi.advanceTimersByTimeAsync(350)
    await steerB
    expect(send.mock.calls.map(([r]) => r.text)).toEqual(['Turn 1', 'Steer B'])

    // Now simulate steerMessage returning redirect_restart_limit_exceeded -> non-retryable 'no-reply' (not 'failed').
    const turn2 = deferred<SendReceipt>()
    send.mockReturnValueOnce(turn2.promise)
    const t2 = store().sendMessage(bot.id, 'Turn 2', undefined, false)
    await vi.advanceTimersByTimeAsync(0)
    expect(send).toHaveBeenLastCalledWith(expect.objectContaining({ text: 'Turn 2' }))
    store().setTyping(bot.id, true)
    await store().sendMessage(bot.id, 'Steer over limit', undefined, true)
    const overLimitRow = store().messages[bot.id]?.find(m => m.text === 'Steer over limit')
    expect(overLimitRow).toMatchObject({ delivery: 'no-reply', error: HERMES_REDIRECT_LIMIT_TEXT })
    expect(isNonRetryableHermesNotice(overLimitRow?.error)).toBe(true)
    turn2.resolve({ messageId: 't2', acceptedAt: 1, sessionId: 'initial' })
    await t2

    // Adapter-side redirect-limit (even after partial text streamed) surfaces HERMES_REDIRECT_LIMIT_TEXT as non-retryable 'no-reply'.
    send.mockImplementationOnce(async req => {
      req.onAccepted?.('initial')
      store().applyMessageDelta('partial-1', bot.id, bot.activeAccountId, 'partial chunk', undefined, undefined, 'initial')
      throw new AdapterError('redirect-limit', HERMES_REDIRECT_LIMIT_TEXT)
    })
    await store().sendMessage(bot.id, 'Turn 3 partial redirect limit', undefined, false)
    const turn3Row = store().messages[bot.id]?.find(m => m.text === 'Turn 3 partial redirect limit')
    expect(turn3Row).toMatchObject({ delivery: 'no-reply', error: HERMES_REDIRECT_LIMIT_TEXT })
    expect(isNonRetryableHermesNotice(turn3Row?.error)).toBe(true)
  })

  it('resetBotSessionState clears leftover outbox no-reply rows and subsidiary stores across all bot accounts when accountId is omitted', async () => {
    const dashBot: Bot = {
      ...bot,
      hermesFace: {
        profile: 'default', group: 'fixture', title: 'Fixture', shape: 'round', color: 'ink', animated: true
      }
    }
    const values = new Map<string, string>()
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value)
    })
    const send = mockHermesSend(async () => {
      throw new AdapterError('submit-unconfirmed', 'unconfirmed', 'initial')
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc: async () => hermesHistoryResponse('other') } } })
    useBotStore.setState({ bots: [dashBot], messages: { [bot.id]: [] } })

    // Create a no-reply outbox entry and move away so it remains in hermesOutbox.
    const pending = store().sendMessage(bot.id, 'old endpoint unconfirmed')
    await pending
    expect(send).toHaveBeenCalledTimes(1)
    await store().switchHermesSession(bot.id, 'other')

    // Seed subsidiary stores for both bot accounts.
    const keyA = hermesModelTargetKey('account-a', 'initial')
    const keyB = hermesModelTargetKey('account-b', 'initial')
    usePrefsStore.getState().setPendingHermesReasoning(keyA, 'high')
    usePrefsStore.getState().setPendingHermesReasoning(keyB, 'low')
    useHermesSessionActivity.getState().observeGatewayTurn(keyA, 'working')
    useHermesSessionActivity.getState().observeGatewayTurn(keyB, 'working')
    useHermesClarifyRecords.getState().record(hermesConversationScope({ ...dashBot, activeAccountId: 'account-a' }), {
      id: 'r-a', outcome: 'submitted', questions: [{ qid: 'q', question: 'Q' }], answers: { q: 'A' }, createdAt: 1
    })
    useHermesClarifyRecords.getState().record(hermesConversationScope({ ...dashBot, activeAccountId: 'account-b' }), {
      id: 'r-b', outcome: 'submitted', questions: [{ qid: 'q', question: 'Q' }], answers: { q: 'B' }, createdAt: 1
    })
    useHermesSubagentProgress.getState().observe({
      type: 'activity', accountId: 'account-a', sessionId: 'initial', requestId: 'req-a', activityCode: 'tool', busy: true,
      subagents: 1, subagentList: [{ id: 't1', status: 'running', goal: 'g' }]
    })
    useHermesSubagentProgress.getState().observe({
      type: 'activity', accountId: 'account-b', sessionId: 'initial', requestId: 'req-b', activityCode: 'tool', busy: true,
      subagents: 1, subagentList: [{ id: 't2', status: 'running', goal: 'g' }]
    })
    expect(useHermesSubagentProgress.getState().bySession[keyA]).toBeDefined()
    expect(useHermesSubagentProgress.getState().bySession[keyB]).toBeDefined()
    useClarifySubmissions.getState().put({
      prompt: 'p-b',
      scope: JSON.stringify(['account-b', bot.id, 'initial', undefined]),
      accountId: 'account-b',
      sessionId: 'initial',
      clarifyId: 'c-b',
      token: Symbol('b'),
      outcome: 'submitted',
      state: 'confirmed',
      drafts: {}
    })

    // Reset without passing accountId: must clear outbox and subsidiary stores for all bot.accountIds.
    store().resetBotSessionState(bot.id)
    flushWorkspacePersistence()

    expect(values.get('hermes-bot-workspace-v1') ?? '').not.toContain('old endpoint unconfirmed')
    expect(usePrefsStore.getState().pendingHermesReasoning[keyA]).toBeUndefined()
    expect(usePrefsStore.getState().pendingHermesReasoning[keyB]).toBeUndefined()
    expect(useHermesSessionActivity.getState().gatewayTurns[keyA]).toBeUndefined()
    expect(useHermesSessionActivity.getState().gatewayTurns[keyB]).toBeUndefined()
    expect(useHermesClarifyRecords.getState().byScope[hermesConversationScope({ ...dashBot, activeAccountId: 'account-a' })]).toBeUndefined()
    expect(useHermesClarifyRecords.getState().byScope[hermesConversationScope({ ...dashBot, activeAccountId: 'account-b' })]).toBeUndefined()
    expect(useHermesSubagentProgress.getState().bySession[keyA]).toBeUndefined()
    expect(useHermesSubagentProgress.getState().bySession[keyB]).toBeUndefined()
    expect(useClarifySubmissions.getState().entries).toEqual([])
  })
})
