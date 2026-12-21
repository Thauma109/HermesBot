import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import type { HermesChatRpcRequest, HermesRpcResponse } from '@shared/ipc'
import type { Bot, BotAccount } from '@/types'
import { pollBackgroundSidebarSessions } from '@/services/hermesProfiles'
import { useBotStore } from './botStore'
import { findHermesRewindTurn, hermesRewindRow } from './hermesRewind'
import { invalidateHermesLogin } from './hermesLogin'
import { useHermesSessionActivity } from './hermesSessionActivity'
import { hermesHistory } from './historyNormalizers'
import { hermesConversationScope, hermesModelTargetKey } from './prefsStore'

const account: BotAccount = { id: 'acc', platformId: 'hermes', displayName: 'Test', handle: '', status: 'online' }
const rows = Array.from({ length: 32 }, (_, i) => ({
  id: 'hermes_' + (i + 1), role: i % 2 === 0 ? 'user' : 'assistant', text: 'row ' + (i + 1),
  createdAt: 1_700_000_000_000 + i * 2000
}))
const kept = rows.slice(0, 30)
const other = [{ ...rows[0]!, id: 'hermes_100', text: 'other session' }]
const bot: Bot = {
  id: 'bot', name: 'Test', emoji: '', description: '', platformId: 'hermes', groupId: 'g',
  accountIds: [account.id], activeAccountId: account.id, activeSessionId: 'a',
  hermesFace: { group: 'g', profile: 'default', title: 'Test', shape: 'blob', color: '#4f46e5', animated: false },
  hermesPreview: { sessionId: 'a', text: 'row 32', createdAt: rows[31]!.createdAt },
  memory: [], notes: '', createdAt: 1_700_000_000_000, unread: 0
}
const scope = hermesConversationScope(bot)
const state = useBotStore.getState
const rewind = () => state().rewindHermesSession!(bot.id, 31)
const older = (all = true) => state().loadEarlierHermesChat(bot.id, all)
const success: HermesRpcResponse = { ok: true, data: { sessionId: 'a', targetMessageId: 31, rewoundCount: 2 } }
const page = (messages = rows, nextOffset: number | null = null, nextCursor: string | null = null): HermesRpcResponse =>
  ({ ok: true, data: { messages, nextOffset, nextCursor, unread: false } })
const rpc = vi.fn(async (req: HermesChatRpcRequest): Promise<HermesRpcResponse> => {
  if (req.op === 'rewindSession') return success
  if (req.op === 'getSessionMessages') return page(req.sessionId === 'b' ? other : kept)
  throw new Error('Unexpected RPC ' + req.op)
})

function holdNext() {
  let resolve!: (value: HermesRpcResponse) => void
  let reject!: (reason: Error) => void
  rpc.mockReturnValueOnce(new Promise<HermesRpcResponse>((yes, no) => { resolve = yes; reject = no }))
  return { resolve, reject }
}

function checkHistory(expected = kept) {
  const copy = ({ id, text }: { id: string; text: string }) => ({ id, text })
  expect(state().messages[bot.id]?.map(copy)).toEqual(expected.map(copy))
  expect(state().getCachedHermesTranscripts().get(scope)?.map(copy)).toEqual(expected.map(copy))
}

beforeEach(() => {
  rpc.mockReset()
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  state().clearHermesSessionCache()
  useHermesSessionActivity.getState().reset()
  useBotStore.setState({
    bots: [bot], accounts: { [account.id]: account }, selectedBotId: bot.id, typing: {},
    messages: { [bot.id]: hermesHistory(rows.slice(2), bot.id, account.id)! },
    hermesHistoryOffsets: { [scope]: 30 }, hermesHistoryBackfilled: {}, hermesAroundViews: {},
    deletedHermesSessions: new Map(), chatActionErrors: {}, chatActionNotices: {}, hermesReplies: {}
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('HISTORY-1: a successful rewind invalidates older reads', () => {
  it('only rejects the stale profile in a pending group sidebar snapshot', async () => {
    const sibling: Bot = {
      ...bot, id: 'sibling', activeAccountId: 'other', accountIds: ['other'], activeSessionId: 'b',
      hermesFace: { ...bot.hermesFace!, profile: 'coder' }, hermesPreview: undefined
    }
    useBotStore.setState({ bots: [bot, sibling], accounts: { ...state().accounts, other: { ...account, id: 'other' } } })
    const old = holdNext()
    const polling = pollBackgroundSidebarSessions({
      ids: [sibling.id], lastRead: new Map(), wake: true, isDisposed: () => false
    })
    expect(rpc.mock.calls[0]?.[0]).toMatchObject({ op: 'getSidebarSessions' })
    await rewind()
    old.resolve({ ok: true, data: {
      supported: true, recents: { sessions: [
        { id: 'a', profile: 'default', preview: 'row 32', lastActive: rows[31]!.createdAt },
        { id: 'b', profile: 'coder', preview: 'sibling preview', lastActive: rows[31]!.createdAt }
      ] }
    } })
    await polling
    expect(state().bots[0]!.hermesPreview?.text).toBe('row 30')
    expect(state().bots[1]!.hermesPreview?.text).toBe('sibling preview')
  })

  it('finishing discovery from an old login cannot hide discovery for a new login', async () => {
    useBotStore.setState({ bots: [{ ...bot, activeSessionId: undefined }] })
    const old = holdNext()
    const pending = state().refreshHermesChat(bot.id)
    expect(rpc.mock.calls[0]?.[0]).toMatchObject({ op: 'listSessions' })
    invalidateHermesLogin([account.id])
    const fresh = holdNext()
    const active = state().refreshHermesChat(bot.id)
    expect(rpc.mock.calls[1]?.[0]).toMatchObject({ op: 'listSessions' })
    old.resolve({ ok: true, data: [] })
    await pending
    const whileLoading = useHermesSessionActivity.getState().discoveringBots[bot.id]
    fresh.resolve({ ok: true, data: [] })
    await active
    expect(whileLoading).toBe(1)
    expect(useHermesSessionActivity.getState().discoveringBots[bot.id]).toBeUndefined()
  })

  it('does not restore truncated rows or their preview if the post-rewind refresh fails', async () => {
    const old = holdNext()
    const pending = older()
    rpc.mockResolvedValueOnce(success).mockResolvedValueOnce({ ok: false, status: 503, message: 'unavailable' })
    expect(await rewind()).toEqual(success.data)
    old.resolve(page())
    await pending
    expect(state().bots[0]!.hermesPreview?.text).toBe('row 30')
    expect(state().messages[bot.id]!.map(m => m.id)).toEqual(kept.slice(2).map(row => row.id))
    expect(state().getCachedHermesTranscripts().get(scope)?.some(row => row.id === 'hermes_32')).not.toBe(true)
    await state().refreshHermesChat(bot.id, false, false, { userInitiated: true })
    checkHistory()
    expect(state().bots[0]!.hermesPreview?.text).toBe('row 30')
  })

  it('replaces unread state for a removed reply even when the previous turn was much earlier', async () => {
    const previous = { id: 'hermes_32', historyId: 'hermes_32', unread: true, gateway: true,
      historyAt: rows[31]!.createdAt + 180_000 }
    const otherScope = hermesConversationScope({ ...bot, activeSessionId: 'b' })
    useBotStore.setState({ hermesReplies: { [scope]: previous, [otherScope]: previous } })
    await rewind()
    expect(state().hermesReplies[scope]).toMatchObject({ historyId: 'hermes_30', unread: false })
    expect(state().hermesReplies[otherScope]).toEqual(previous)
  })

  it.each(['unchanged', 'rewound'] as const)('accepts a late live status only for the same history (%s)', async mode => {
    rpc.mockResolvedValueOnce({ ok: true, data: { messages: rows, unread: true } })
    const status = holdNext()
    await state().refreshHermesChat(bot.id)
    expect(rpc.mock.calls[1]?.[0]).toMatchObject({ op: 'sessionLiveStatus', sessionId: 'a' })
    if (mode === 'rewound') {
      // Leave the new read pending so the old status cannot rely on a newer read having committed.
      rpc.mockResolvedValueOnce(success)
      const refresh = holdNext()
      const pending = rewind()
      await vi.waitFor(() => expect(rpc.mock.calls[3]?.[0]).toMatchObject({ op: 'getSessionMessages' }))
      status.resolve({ ok: true, data: 'working' })
      await Promise.resolve()
      refresh.resolve(page(kept))
      await pending
      checkHistory()
    } else {
      status.resolve({ ok: true, data: 'working' })
      await Promise.resolve()
    }
    const key = hermesModelTargetKey(account.id, bot.activeSessionId)
    expect(useHermesSessionActivity.getState().gatewayTurns[key]).toBe(mode === 'unchanged' ? 'working' : undefined)
  })

  it.each(['before', 'after'])('search archive arrives %s rewind', async order => {
    const old = holdNext()
    const archive = older()
    expect(rpc.mock.calls[0]![0]).toMatchObject({ op: 'getSessionMessages', archiveWindow: true })
    if (order === 'before') {
      old.resolve(page())
      await archive
      checkHistory(rows)
    }
    expect(await rewind()).toEqual(success.data)
    checkHistory()
    if (order === 'after') {
      old.resolve(page())
      await archive
    }
    checkHistory()
    expect(state().bots[0]?.hermesPreview?.text).toBe('row 30')
    expect(state().hermesHistoryBackfilled[scope]).toBeUndefined()
  })

  it('does not invalidate a valid archive when the gateway refuses the rewind', async () => {
    const old = holdNext()
    const archive = older()
    rpc.mockResolvedValueOnce({ ok: false, status: 409, message: 'Session busy, retry later' })
    expect(await rewind()).toBeNull()
    old.resolve(page())
    await archive
    checkHistory(rows)
    expect(state().chatActionErrors[bot.id]).toBe('Session busy, retry later')
  })

  it.each(['page', 'archive'])('old %s cannot replace the new paging cursor or offset', async mode => {
    const old = holdNext()
    const pending = older(mode === 'archive')
    rpc.mockResolvedValueOnce(success).mockResolvedValueOnce(page(kept.slice(2), 28, 'fresh'))
    await rewind()
    old.resolve(page(rows.slice(0, 5), 32, 'stale'))
    await pending
    await Promise.resolve()
    checkHistory(kept.slice(2))
    expect(state().hermesHistoryOffsets[scope]).toBe(28)
    await older(false)
    expect(rpc.mock.calls.at(-1)?.[0]).toMatchObject({ op: 'getSessionMessages', beforeCursor: 'fresh', offset: 20 })
    checkHistory()
  })

  it.each(['page', 'archive'])('releases a pending %s before the stale RPC settles', async mode => {
    const old = holdNext()
    const settled = vi.fn()
    const pending = older(mode === 'archive').then(settled)
    rpc.mockResolvedValueOnce(success).mockResolvedValueOnce(page(kept.slice(2), 28, 'fresh'))
    await rewind()
    // Let promise continuations drain, without ever unblocking the old gateway request.
    await new Promise(resolve => setTimeout(resolve, 0))
    const callsWhileBlocked = settled.mock.calls.slice()
    old.resolve(page())
    await pending
    expect(callsWhileBlocked).toEqual([[0]])
    expect(settled).toHaveBeenCalledTimes(1)
    checkHistory(kept.slice(2))
  })

  it('starts a fresh archive immediately and does not release its slot on stale completion', async () => {
    const old = holdNext()
    const pending = older()
    rpc.mockResolvedValueOnce(success).mockResolvedValueOnce(page(kept.slice(2), 28, 'fresh'))
    await rewind()
    const fresh = holdNext()
    const active = older()
    const callsBeforeOldSettles = rpc.mock.calls.length
    old.resolve(page())
    await pending
    const joined = older()
    fresh.resolve(page(kept))
    await Promise.all([active, joined])
    expect(callsBeforeOldSettles).toBe(4)
    expect(rpc).toHaveBeenCalledTimes(4)
    checkHistory()
  })

  it.each(['refresh', 'preview', 'around', 'prefetch', 'switch'])('rejects a stale %s response', async mode => {
    const old = holdNext()
    const pending = mode === 'around' ? state().loadHermesAroundMessage!(bot.id, 31)
      : mode === 'prefetch' ? state().prefetchHermesSession!(bot.id)
      : mode === 'switch' ? state().switchHermesSession(bot.id, 'a')
      : state().refreshHermesChat(bot.id, mode === 'preview')
    expect(rpc).toHaveBeenCalledTimes(1)
    await rewind()
    const requests = rpc.mock.calls.map(([req]) => req.op)
    old.resolve(page())
    await pending
    expect(requests).toEqual([
      mode === 'around' ? 'getSessionMessagesAround' : 'getSessionMessages', 'rewindSession', 'getSessionMessages'
    ])
    checkHistory()
    expect(state().hermesAroundViews?.[bot.id]).toBeUndefined()
    expect(state().bots[0]?.hermesPreview?.text).toBe('row 30')
  })

  it('finishing an obsolete refresh does not clear a new foreground load', async () => {
    const key = hermesModelTargetKey(account.id, 'a')
    const refresh = () => state().refreshHermesChat(bot.id, false, false, { userInitiated: true })
    const old = holdNext()
    const previous = refresh()
    await rewind()
    const fresh = holdNext()
    const current = refresh()
    const started = rpc.mock.calls.length
    old.resolve(page())
    await previous
    const whileLoading = useHermesSessionActivity.getState()
    fresh.resolve(page(kept))
    await current
    expect(started).toBe(4)
    expect(whileLoading.loadingHistory[key]).toBe(1)
    expect(whileLoading.foregroundSyncing[key]).toBe(1)
    expect(useHermesSessionActivity.getState().loadingHistory[key]).toBeUndefined()
    expect(useHermesSessionActivity.getState().foregroundSyncing[key]).toBeUndefined()
    checkHistory()
  })

  it('keeps the message sent immediately after rewind without reviving the old tail', async () => {
    const old = holdNext()
    const pending = older()
    await rewind()
    const send = vi.spyOn(hermesAdapter, 'sendMessage').mockResolvedValue({ messageId: 'sent', acceptedAt: Date.now(), sessionId: 'a' })
    await state().sendMessage(bot.id, 'new prompt', [], false)
    const sent = state().messages[bot.id]!.at(-1)!
    expect(sent).toMatchObject({ text: 'new prompt', delivery: 'sent' })
    old.resolve(page())
    await pending
    expect(send).toHaveBeenCalledTimes(1)
    expect(state().messages[bot.id]!.map(row => row.id)).toEqual([...kept.map(row => row.id), sent.id])
  })

  it('resyncs a reselected session without resending the edited message', async () => {
    const send = vi.spyOn(hermesAdapter, 'sendMessage').mockResolvedValue({ messageId: 'unexpected', acceptedAt: Date.now() })
    const old = holdNext()
    const pending = state().editAndResendHermesMessage!(bot.id, 31, 'edited')
    await state().switchHermesSession(bot.id, 'b')
    expect(state().messages[bot.id]?.map(m => m.id)).toEqual(['hermes_100'])
    rpc.mockResolvedValueOnce(page())
    await state().switchHermesSession(bot.id, 'a')
    checkHistory(rows)
    old.resolve(success)
    expect(await pending).toBe(false)
    expect(send).not.toHaveBeenCalled()
    const copy = ({ id, text }: { id: string; text: string }) => ({ id, text })
    const restored = state().messages[bot.id]!
    expect(restored.slice(0, kept.length).map(copy)).toEqual(kept.map(copy))
    expect(restored.slice(kept.length)).toMatchObject([{ text: 'edited', delivery: 'failed' }])
    expect(state().getCachedHermesTranscripts().get(scope)?.map(copy)).toEqual(kept.map(copy))
    const bScope = hermesConversationScope({ ...bot, activeSessionId: 'b' })
    expect(state().getCachedHermesTranscripts().get(bScope)?.map(m => m.id)).toEqual(['hermes_100'])
  })

  it.each(['a', 'b'])('when staying on B, clears only the removed preview (showing %s)', async showing => {
    const old = holdNext()
    const pending = rewind()
    await state().switchHermesSession(bot.id, 'b')
    if (showing === 'b') await state().refreshHermesChat(bot.id, true)
    const preview = state().bots[0]!.hermesPreview
    expect(preview?.sessionId).toBe(showing)
    old.resolve(success)
    expect(await pending).toBeNull()
    expect(state().bots[0]!.activeSessionId).toBe('b')
    expect(state().bots[0]!.hermesPreview).toEqual(showing === 'b' ? preview : undefined)
    expect(state().messages[bot.id]?.map(m => m.id)).toEqual(['hermes_100'])
    expect(state().getCachedHermesTranscripts().has(scope)).toBe(false)
  })

  it('still reports a real page failure in the current session', async () => {
    const current = holdNext()
    const pending = older(false)
    current.reject(new Error('current page failed'))
    await expect(pending).rejects.toThrow()
    expect(state().hermesHistoryOffsets[scope]).toBe(30)
  })

  it.each(['rewind', 'switch', 'relogin', 'delete'])('ignores a rejected previous page after %s', async change => {
    const old = holdNext()
    const pending = older(false)
    if (change === 'rewind') await rewind()
    if (change === 'switch') await state().switchHermesSession(bot.id, 'b')
    if (change === 'relogin') invalidateHermesLogin([account.id])
    if (change === 'delete') state().clearHermesSessionCache(account.id, 'a')
    const before = state().messages[bot.id]
    old.reject(new Error('stale page'))
    await expect(pending).resolves.toBe(0)
    expect(state().messages[bot.id]).toBe(before)
    expect(state().chatActionErrors[bot.id]).toBeUndefined()
  })

  it('excludes hermesSteer user rows from hermesRewindRow and findHermesRewindTurn', () => {
    const prompt = {
      id: 'hermes_10', botId: bot.id, accountId: account.id, role: 'user' as const, text: 'root prompt', createdAt: 10, delivery: 'sent' as const
    }
    const storedSteer = {
      id: 'hermes_11', botId: bot.id, accountId: account.id, role: 'user' as const, text: 'steer append', createdAt: 11, delivery: 'sent' as const, hermesSteer: true as const
    }
    const unsyncedSteer = {
      id: 'msg_steer_1', botId: bot.id, accountId: account.id, role: 'user' as const, text: 'local steer', createdAt: 12, delivery: 'sent' as const, hermesSteer: true as const
    }
    const reply = {
      id: 'hermes_12', botId: bot.id, accountId: account.id, role: 'bot' as const, text: 'answer', createdAt: 13
    }
    expect(hermesRewindRow(storedSteer)).toBeUndefined()
    expect(hermesRewindRow(unsyncedSteer)).toBeUndefined()
    expect(hermesRewindRow(prompt)).toBe(10)
    expect(findHermesRewindTurn([prompt, storedSteer, unsyncedSteer, reply], 1)).toEqual({
      status: 'ready',
      rowId: 10,
      message: prompt
    })
  })
})
