import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import {
  attachmentDraftFor, clearSessionDrafts, composerDrafts, composerScope, saveComposerDraft
} from '@/components/chat/composerDrafts'
import { readTimelineSnapshot, saveTimelineSnapshot } from '@/components/chat/timelineReadCache'
import { parseHermesSlash, runHermesSlash } from '@/components/chat/hermesSlash'
import { onHermesSessionsChanged } from '@/services/hermesSessionChanges'
import { useBotStore } from './botStore'
import { invalidateHermesLogin } from './hermesLogin'
import { useHermesSessionActivity } from './hermesSessionActivity'
import { useHermesSessionDetails } from './hermesSessionDetails'
import { useHermesSubagentProgress } from './hermesSubagentProgress'
import { hermesConversationScope, hermesModelTargetKey, usePrefsStore } from './prefsStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'

function makeAccount(id = 'acc-p1', status: BotAccount['status'] = 'online'): BotAccount {
  return {
    id,
    platformId: 'hermes',
    label: 'Hermes',
    displayName: 'Hermes',
    handle: 'http://127.0.0.1:8642',
    status
  }
}

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-p1',
    name: 'Hermes Bot',
    emoji: '🤖',
    description: '',
    platformId: 'hermes',
    groupId: 'grp-1',
    accountIds: ['acc-p1'],
    activeAccountId: 'acc-p1',
    activeSessionId: 'sess-a',
    hermesFace: { group: 'gw-1', profile: 'default', title: 'Hermes', shape: 'blob', color: '#4f46e5', animated: false },
    memory: [],
    notes: '',
    createdAt: 1_700_000_000_000,
    unread: 0,
    ...overrides
  }
}

function makeMsg(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'hermes_10',
    botId: 'bot-p1',
    accountId: 'acc-p1',
    role: 'user',
    text: 'hello',
    createdAt: 1_700_000_000_000,
    delivery: 'sent',
    ...overrides
  }
}

function installBridgeRpc(rpc: ReturnType<typeof vi.fn>, extra?: Record<string, unknown>) {
  const clearAuth = vi.fn().mockResolvedValue(undefined)
  ;(globalThis as unknown as { window: Record<string, unknown> }).window = {
    electron: {
      hermes: {
        rpc,
        clearAuth,
        ...extra
      }
    }
  }
  return { rpc, clearAuth }
}

function seedStore(bot = makeBot(), account = makeAccount(), messages: ChatMessage[] = []) {
  useBotStore.setState({
    bots: [bot],
    accounts: { [account.id]: account },
    selectedBotId: bot.id,
    messages: { [bot.id]: messages },
    typing: {},
    stopping: {},
    forceStopOffers: {},
    forceStopPending: {},
    hermesQueueHeld: {},
    hermesAroundViews: {},
    hermesLatestDescendants: {},
    hermesHistoryOffsets: {},
    hermesHistoryBackfilled: {},
    chatActionErrors: {},
    chatActionNotices: {},
    deletedHermesSessions: new Map()
  })
}

describe('Post-v1 Store correctness fixes', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    useHermesSessionDetails.setState({ sessions: {} })
    useHermesSessionActivity.getState().reset()
    useHermesSubagentProgress.getState().reset()
    seedStore()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    delete (globalThis as unknown as { window?: unknown }).window
  })

  describe('1. Rewind / edit-resend / regenerate / /retry safety & cross-session guard', () => {
    it('blocks attachment-bearing and empty-text turns BEFORE calling rewindSession RPC', async () => {
      const rpc = vi.fn(async () => ({ ok: true, data: {} }))
      installBridgeRpc(rpc)
      const bot = makeBot()
      const pureAttachmentUser = makeMsg({
        id: 'hermes_10',
        role: 'user',
        text: '   ',
        attachments: [{ id: 'a1', name: 'spec.pdf', mimeType: 'application/pdf', size: 120 }]
      })
      const reply1 = makeMsg({ id: 'hermes_11', role: 'bot', text: 'Reviewed PDF' })
      const textWithMediaUser = makeMsg({
        id: 'hermes_20',
        role: 'user',
        text: 'Check this screenshot',
        media: [{ kind: 'image', path: '/tmp/shot.png', name: 'shot.png', mimeType: 'image/png' }]
      })
      const reply2 = makeMsg({ id: 'hermes_21', role: 'bot', text: 'Looks good' })
      const blankNoAttachmentUser = makeMsg({ id: 'hermes_30', role: 'user', text: '   ' })
      const reply3 = makeMsg({ id: 'hermes_31', role: 'bot', text: 'Empty prompt reply' })

      seedStore(bot, makeAccount(), [
        pureAttachmentUser,
        reply1,
        textWithMediaUser,
        reply2,
        blankNoAttachmentUser,
        reply3
      ])

      // 1) regenerateHermesMessage on pure-attachment turn
      expect(await useBotStore.getState().regenerateHermesMessage?.(bot.id, 'hermes_11')).toBe(false)
      expect(useBotStore.getState().chatActionErrors[bot.id]).toContain('包含附件的消息暂不支持直接重新生成/编辑重发')
      expect(rpc).not.toHaveBeenCalled()

      // 2) regenerateHermesMessage on text+media turn
      expect(await useBotStore.getState().regenerateHermesMessage?.(bot.id, 'hermes_21')).toBe(false)
      expect(useBotStore.getState().chatActionErrors[bot.id]).toContain('包含附件的消息暂不支持直接重新生成/编辑重发')
      expect(rpc).not.toHaveBeenCalled()

      // 3) editAndResendHermesMessage on attachment-bearing user turn
      expect(await useBotStore.getState().editAndResendHermesMessage?.(bot.id, 20, 'Edited text')).toBe(false)
      expect(useBotStore.getState().chatActionErrors[bot.id]).toContain('包含附件的消息暂不支持直接重新生成/编辑重发')
      expect(rpc).not.toHaveBeenCalled()

      // 4) regenerateHermesMessage on empty-text non-attachment turn
      expect(await useBotStore.getState().regenerateHermesMessage?.(bot.id, 'hermes_31')).toBe(false)
      expect(useBotStore.getState().chatActionErrors[bot.id]).toContain('没有可重新发送的文本内容')
      expect(rpc).not.toHaveBeenCalled()

      // 5) /retry on empty-text last user turn -> rejects without calling rewind
      await expect(runHermesSlash(parseHermesSlash('/retry')!, { bot, typing: false }))
        .rejects.toThrow(/没有可重新发送的文本内容/)
      expect(rpc).not.toHaveBeenCalled()

      // 6) /retry on text+attachment last user turn -> rejects without calling rewind
      seedStore(bot, makeAccount(), [textWithMediaUser, reply2])
      await expect(runHermesSlash(parseHermesSlash('/retry')!, { bot, typing: false }))
        .rejects.toThrow(/包含附件的消息暂不支持直接重新生成\/编辑重发/)
      expect(rpc).not.toHaveBeenCalled()
    })

    describe('REPLAY-2: local failed sends are independent of the stored turn', () => {
      const bot = makeBot()
      const scope = composerScope(bot)
      const state = useBotStore.getState
      const rows = () => state().messages[bot.id]!
      const file = { id: 'file-1', name: 'note.txt', mimeType: 'text/plain', size: 3, dataBase64: 'QUJD' }
      const draftFile = { ...file, id: 'file-2', name: 'draft.txt', dataBase64: 'REVG' }
      const actions = ['rewind', '/undo', '/retry', 'regenerate', 'edit'] as const
      type Action = typeof actions[number]

      afterEach(() => {
        clearSessionDrafts(bot.activeAccountId, bot.activeSessionId!)
        usePrefsStore.getState().restoreHermesMessages(hermesConversationScope(bot))
      })

      function requestedPrompts(action: Action) {
        if (action === 'edit') return ['edited']
        if (action === '/retry' || action === 'regenerate') return ['original']
        return []
      }

      function run(action: Action) {
        switch (action) {
          case 'rewind': return state().rewindHermesSession!(bot.id, 10)
          case 'edit': return state().editAndResendHermesMessage!(bot.id, 10, 'edited')
          case 'regenerate': return state().regenerateHermesMessage!(bot.id, 'hermes_11')
          default: return runHermesSlash(parseHermesSlash(action)!, { bot, typing: false })
        }
      }

      function prepare(waitForRewind?: Promise<void>) {
        seedStore(bot, makeAccount(), [
          makeMsg({ text: 'original' }),
          makeMsg({ id: 'hermes_11', role: 'bot', text: 'answer' })
        ])
        const rewind = vi.fn(async () => {
          await waitForRewind
          return { ok: true, data: { sessionId: 'sess-a', targetMessageId: 10, rewoundCount: 2 } }
        })
        installBridgeRpc(vi.fn(async (req: Record<string, unknown>) => {
          if (req.op === 'rewindSession') return rewind()
          if (req.op === 'getSessionMessages') return { ok: true, data: { messages: [], nextOffset: null } }
          throw new Error('Unexpected RPC: ' + req.op)
        }))
        const send = vi.spyOn(hermesAdapter, 'sendMessage')
          .mockResolvedValue({ messageId: 'ok', sessionId: 'sess-a', acceptedAt: Date.now() })

        async function failSend() {
          send.mockRejectedValueOnce(new Error('fixture rejected'))
          await state().sendMessage(bot.id, 'not sent', [{ ...file }], false)
          const failed = rows().at(-1)!
          expect(failed).toMatchObject({ delivery: 'failed', text: 'not sent', attachments: [file] })
          state().setAccountStatus(bot.activeAccountId, 'online')
          saveComposerDraft(scope, 'another draft')
          attachmentDraftFor(scope).replace([{ file: { ...draftFile }, status: 'ready' }])
          return failed.id
        }

        async function checkRecovery(id: string) {
          expect(rows().filter(row => row.id === id)).toMatchObject([
            { text: 'not sent', delivery: 'failed', error: 'fixture rejected', attachments: [file] }
          ])
          expect(composerDrafts.get(scope)).toBe('another draft')
          expect(attachmentDraftFor(scope).forSend()).toEqual([draftFile])
          const calls = send.mock.calls.length
          await state().retryMessage(bot.id, id)
          expect(send).toHaveBeenCalledTimes(calls + 1)
          expect(send.mock.lastCall![0]).toMatchObject({
            accountId: bot.activeAccountId, sessionId: 'sess-a', text: 'not sent', attachments: [file]
          })
          expect(rows().find(row => row.id === id)?.delivery).toBe('sent')
        }
        return { rewind, send, failSend, checkRecovery }
      }

      it.each(actions)('%s stops before RPC when truncation would remove a failed send', async action => {
        const { rewind, send, failSend, checkRecovery } = prepare()
        const id = await failSend()
        const result = run(action)
        const guidance = /在本机隐藏/
        if (action === '/undo' || action === '/retry') {
          await expect(result).rejects.toThrow(guidance)
          expect(state().chatActionErrors[bot.id]).toBeUndefined()
        } else {
          expect(await result).toBe(action === 'rewind' ? null : false)
          expect(state().chatActionErrors[bot.id]).toMatch(guidance)
        }
        expect(rewind).not.toHaveBeenCalled()
        expect(send).toHaveBeenCalledTimes(1)
        expect(rows().map(row => row.id)).toEqual(['hermes_10', 'hermes_11', id])
        await checkRecovery(id)
      })

      it.each(actions)('%s keeps a send that failed while rewind was pending', async action => {
        let release!: () => void
        const { rewind, send, failSend, checkRecovery } = prepare(new Promise(resolve => { release = resolve }))
        const pending = run(action)
        expect(rewind).toHaveBeenCalledTimes(1)
        const id = await failSend()
        release()
        expect(await pending).toBeTruthy()
        const expected = ['not sent', ...requestedPrompts(action)]
        expect(send.mock.calls.map(([request]) => request.text)).toEqual(expected)
        expect(rows().map(row => row.text)).toEqual(expected)
        await checkRecovery(id)
      })

      it.each(actions)('%s preserves history, quote and draft when a rewind receipt is refused or mismatched', async action => {
        const { send } = prepare()
        const before = rows()
        const quote = { messageId: 'hermes_11', entryId: 'hermes_11', role: 'bot' as const, quote: 'answer' }
        state().setReplyTarget(bot.id, quote)
        saveComposerDraft(scope, 'unsent draft')
        attachmentDraftFor(scope).replace([{ file: { ...draftFile }, status: 'ready' }])
        const rpc = vi.fn()
        installBridgeRpc(rpc)
        for (const receipt of [{ ok: false }, { success: false }, { sessionId: 'other' }, { targetMessageId: 12 }]) {
          rpc.mockReset().mockResolvedValueOnce({ ok: true, data: {
            sessionId: 'sess-a', targetMessageId: 10, targetText: 'wrong prompt', rewoundCount: 2, ...receipt
          } })
          const pending = run(action)
          if (action === '/undo' || action === '/retry') await expect(pending).rejects.toThrow('未确认回退')
          else expect(await pending).toBe(action === 'rewind' ? null : false)
          expect(rpc).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'rewindSession', targetMessageId: 10 }))
          expect(send).not.toHaveBeenCalled()
          expect(rows()).toEqual(before)
          expect(state().replyingTo[scope]).toEqual(quote)
          expect(composerDrafts.get(scope)).toBe('unsent draft')
          expect(attachmentDraftFor(scope).forSend()).toEqual([draftFile])
          expect(state().chatActionNotices[bot.id]).toBeUndefined()
          expect(state().pendingSessionRewind(bot.id)).toBe(false)
        }
        state().setReplyTarget(bot.id, null)
      })

      it('accepts the zero placeholder for a missing gateway count in a confirmed IPC receipt', async () => {
        const { rewind, send } = prepare()
        rewind.mockResolvedValueOnce({ ok: true, data: { sessionId: 'sess-a', targetMessageId: 10, rewoundCount: 0 } })
        expect(await run('edit')).toBe(true)
        expect(send.mock.calls.map(([request]) => request.text)).toEqual(['edited'])
      })

      it.each(actions)('%s still rewinds normal history and only sends the requested prompt', async action => {
        const { rewind, send } = prepare()
        expect(await run(action)).toBeTruthy()
        expect(rewind).toHaveBeenCalledTimes(1)
        const expected = requestedPrompts(action)
        expect(send.mock.calls.map(([request]) => request.text)).toEqual(expected)
        expect(rows().map(row => row.text)).toEqual(expected)
      })

      it('reports the block once at the initiating control, with a usable path for missing attachments', async () => {
        const { rewind, send } = prepare()
        const failed = makeMsg({
          id: 'msg_restored', text: 'restored', delivery: 'failed',
          attachments: [{ ...file, dataBase64: undefined }]
        })
        useBotStore.setState({ messages: { [bot.id]: [...rows(), failed] } })
        const feedback = vi.fn()
        expect(await run('regenerate')).toBe(false)
        const reason = state().chatActionErrors[bot.id]
        expect(reason).toContain('在本机隐藏')
        expect(reason).not.toContain('重试')
        expect(await state().rewindHermesSession!(bot.id, 10, feedback)).toBeNull()
        expect(feedback.mock.calls).toEqual([[reason]])
        expect(state().chatActionErrors[bot.id]).toBeUndefined()
        const otherError = '另一个操作失败'
        useBotStore.setState({ chatActionErrors: { [bot.id]: otherError } })
        expect(await state().editAndResendHermesMessage!(bot.id, 10, 'edited', feedback)).toBe(false)
        expect(feedback.mock.calls).toEqual([[reason], [reason]])
        expect(state().chatActionErrors[bot.id]).toBe(otherError)
        expect(rewind).not.toHaveBeenCalled()
        expect(send).not.toHaveBeenCalled()
        expect(rows().at(-1)).toEqual(failed)
      })

      it('allows rewind after hiding the failed row but keeps it retryable on restore', async () => {
        const { rewind, send, failSend, checkRecovery } = prepare()
        const id = await failSend()
        const conversation = hermesConversationScope(bot)
        usePrefsStore.getState().setHermesMessageHidden(conversation, id)
        expect(await run('rewind')).not.toBeNull()
        expect(rewind).toHaveBeenCalledTimes(1)
        expect(send).toHaveBeenCalledTimes(1)
        expect(usePrefsStore.getState().hiddenHermesMessages[conversation]).toEqual([id])
        usePrefsStore.getState().restoreHermesMessages(conversation)
        expect(rows().map(row => row.id)).toEqual([id])
        await checkRecovery(id)
      })

      it('blocks on a visible text-only failure even if another failed row is hidden', async () => {
        const { rewind, failSend } = prepare()
        const id = await failSend()
        usePrefsStore.getState().setHermesMessageHidden(hermesConversationScope(bot), id)
        const visible = makeMsg({ id: 'msg_text', text: 'unsent text', delivery: 'failed' })
        useBotStore.setState({ messages: { [bot.id]: [...rows(), visible] } })
        expect(await run('rewind')).toBeNull()
        expect(rewind).not.toHaveBeenCalled()
        expect(rows().map(row => row.id)).toEqual(['hermes_10', 'hermes_11', id, visible.id])
      })

      it('allows a rewind that starts after the failed row', async () => {
        const { rewind } = prepare()
        const earlier = makeMsg({ id: 'msg_before', text: 'previous failure', delivery: 'failed' })
        useBotStore.setState({ messages: { [bot.id]: [earlier, ...rows()] } })
        expect(await run('rewind')).not.toBeNull()
        expect(rewind).toHaveBeenCalledTimes(1)
        expect(rows()).toEqual([earlier])
      })
    })

    it('serializes concurrent rewindHermesSession calls with an in-flight mutex per (botId, accountId, loginVersion)', async () => {
      let releaseRewind!: (v: unknown) => void
      const rpc = vi.fn((req: Record<string, unknown>) => {
        if (req.op === 'rewindSession') {
          return new Promise(resolve => { releaseRewind = resolve })
        }
        if (req.op === 'getSessionMessages') {
          return Promise.resolve({ ok: true, data: { messages: [], nextOffset: null } })
        }
        return Promise.resolve({ ok: true, data: {} })
      })
      installBridgeRpc(rpc)
      const bot = makeBot()
      seedStore(bot, makeAccount(), [makeMsg({ id: 'hermes_10', text: 'first' })])

      const first = useBotStore.getState().rewindHermesSession!(bot.id, 10)
      const second = await useBotStore.getState().rewindHermesSession!(bot.id, 10)

      expect(second).toBeNull()
      expect(rpc.mock.calls.filter(([req]) => req.op === 'rewindSession')).toHaveLength(1)

      releaseRewind({ ok: true, data: { sessionId: 'sess-a', targetMessageId: 10, rewoundCount: 1 } })
      const firstResult = await first
      expect(firstResult?.rewoundCount).toBe(1)
    })

    it('unconditionally purges all caches & derived state when rewindSession succeeds even after switching sessions, and blocks follow-up sendMessage', async () => {
      let releaseRewind!: (v: unknown) => void
      const rpc = vi.fn((req: Record<string, unknown>) => {
        if (req.op === 'rewindSession') {
          return new Promise(resolve => { releaseRewind = resolve })
        }
        if (req.op === 'getSessionMessages') {
          return Promise.resolve({ ok: true, data: { messages: [], nextOffset: null } })
        }
        return Promise.resolve({ ok: true, data: {} })
      })
      installBridgeRpc(rpc)
      const sendSpy = vi.spyOn(hermesAdapter, 'sendMessage').mockResolvedValue({
        messageId: 'r-1',
        acceptedAt: Date.now(),
        sessionId: 'sess-b'
      })

      const bot = makeBot({ activeSessionId: 'sess-a' })
      seedStore(bot, makeAccount(), [
        makeMsg({ id: 'hermes_10', role: 'user', text: 'original prompt' }),
        makeMsg({ id: 'hermes_11', role: 'bot', text: 'original reply' })
      ])
      saveTimelineSnapshot('acc-p1', 'sess-a', {
        entries: [{ rowId: 10, preview: 'original prompt', timestamp: 1 }],
        hasMore: false,
        nextCursor: null,
        total: 1
      })
      useHermesSessionDetails.getState().observe('acc-p1', 'sess-a', {
        todos: [{ id: 't1', content: 'pending', status: 'in_progress' }],
        queueHeld: true
      })
      useHermesSessionActivity.getState().recordHistoryRead(hermesModelTargetKey('acc-p1', 'sess-a'), 100)
      useHermesSubagentProgress.getState().observe({
        type: 'activity',
        accountId: 'acc-p1',
        sessionId: 'sess-a',
        requestId: 'req-1',
        activityCode: 'running',
        busy: true,
        subagents: 1,
        subagentList: [{ id: 'sub-1', goal: 'run', status: 'running' }]
      })
      const mutated: Array<{ accounts: readonly string[]; sessions?: readonly string[] }> = []
      const stopMut = onHermesSessionsChanged((accounts, sessions) => {
        mutated.push({ accounts, sessions })
      })

      // Start editAndResend on sess-a, then switch to sess-b while rewindSession is in flight
      const editPromise = useBotStore.getState().editAndResendHermesMessage!(bot.id, 10, 'edited prompt')
      await useBotStore.getState().switchHermesSession(bot.id, 'sess-b')
      // Place a distinct message in sess-b to ensure rewind does not truncate or send into sess-b
      useBotStore.setState(s => ({
        messages: { ...s.messages, [bot.id]: [makeMsg({ id: 'hermes_99', text: 'sess-b message' })] }
      }))

      releaseRewind({
        ok: true,
        data: { sessionId: 'sess-a', targetMessageId: 10, rewoundCount: 2, targetText: 'original prompt' }
      })
      const edited = await editPromise
      stopMut()

      expect(edited).toBe(false)
      // Must NOT send edited prompt into sess-b!
      expect(sendSpy).not.toHaveBeenCalled()
      expect(useBotStore.getState().messages[bot.id]?.map(m => m.id)).toEqual(['hermes_99'])

      // Yet all sess-a caches & derived stores MUST have been purged unconditionally
      expect(readTimelineSnapshot('acc-p1', 'sess-a')).toBeUndefined()
      const sessADetails = useHermesSessionDetails.getState().sessions[hermesModelTargetKey('acc-p1', 'sess-a')]
      expect(sessADetails?.todos).toEqual([])
      expect(sessADetails?.queueHeld).toBe(false)
      expect(useHermesSessionActivity.getState().historyReads[hermesModelTargetKey('acc-p1', 'sess-a')]).toBeUndefined()
      expect(useHermesSubagentProgress.getState().bySession[hermesModelTargetKey('acc-p1', 'sess-a')]).toBeUndefined()
      expect(mutated.some(m => m.accounts.includes('acc-p1') && m.sessions?.includes('sess-a'))).toBe(true)
    })

    it('returns null from rewindHermesSession and skips sendMessage in /retry & regenerate if session switches during refreshHermesChat', async () => {
      let releaseRefresh!: (v: unknown) => void
      const rpc = vi.fn((req: Record<string, unknown>) => {
        if (req.op === 'rewindSession') {
          return Promise.resolve({
            ok: true,
            data: { sessionId: 'sess-a', targetMessageId: 10, rewoundCount: 2, targetText: 'retry prompt' }
          })
        }
        if (req.op === 'getSessionMessages' && req.sessionId === 'sess-a') {
          return new Promise(resolve => { releaseRefresh = resolve })
        }
        return Promise.resolve({ ok: true, data: { messages: [], nextOffset: null } })
      })
      installBridgeRpc(rpc)
      const sendSpy = vi.spyOn(hermesAdapter, 'sendMessage').mockResolvedValue({
        messageId: 'r-2',
        acceptedAt: Date.now(),
        sessionId: 'sess-b'
      })

      const bot = makeBot({ activeSessionId: 'sess-a' })
      seedStore(bot, makeAccount(), [
        makeMsg({ id: 'hermes_10', role: 'user', text: 'retry prompt' }),
        makeMsg({ id: 'hermes_11', role: 'bot', text: 'old answer' })
      ])

      const retryPromise = runHermesSlash(parseHermesSlash('/retry')!, { bot, typing: false })
      // Wait for rewindSession to finish and enter refreshHermesChat
      await vi.waitFor(() => expect(releaseRefresh).toBeTypeOf('function'))
      // Switch to sess-b while refreshHermesChat is still in flight
      await useBotStore.getState().switchHermesSession(bot.id, 'sess-b')
      releaseRefresh({ ok: true, data: { messages: [], nextOffset: null } })

      const outcome = await retryPromise
      expect(outcome).toBeUndefined()
      expect(sendSpy).not.toHaveBeenCalled()
    })

    it('does not overwrite new-login sessionDetails or evict new-login caches when rewindSession settles after invalidateHermesLogin', async () => {
      let releaseRewind!: (v: unknown) => void
      const rpc = vi.fn((req: Record<string, unknown>) => {
        if (req.op === 'rewindSession') {
          return new Promise(resolve => { releaseRewind = resolve })
        }
        return Promise.resolve({ ok: true, data: { messages: [], nextOffset: null } })
      })
      installBridgeRpc(rpc)

      const bot = makeBot({ activeSessionId: 'sess-a' })
      seedStore(bot, makeAccount(), [
        makeMsg({ id: 'hermes_10', role: 'user', text: 'old login prompt' }),
        makeMsg({ id: 'hermes_11', role: 'bot', text: 'old login reply' })
      ])

      const rewindPromise = useBotStore.getState().rewindHermesSession!(bot.id, 10)
      await vi.waitFor(() => expect(releaseRewind).toBeTypeOf('function'))

      // Logout/relogin or gateway switch bumps loginVersion while rewindSession is still in flight
      invalidateHermesLogin(['acc-p1'])

      // Seed fresh caches & derived state belonging to the new login for the same (accountId, sessionId)
      saveTimelineSnapshot('acc-p1', 'sess-a', {
        entries: [{ rowId: 1, preview: 'new login prompt', timestamp: 999 }],
        hasMore: false,
        nextCursor: null,
        total: 1
      })
      useHermesSessionDetails.getState().observe('acc-p1', 'sess-a', {
        todos: [{ id: 't-new', content: 'new login task', status: 'in_progress' }],
        queueHeld: true
      })
      useHermesSessionActivity.getState().recordHistoryRead(hermesModelTargetKey('acc-p1', 'sess-a'), 250)
      useHermesSubagentProgress.getState().observe({
        type: 'activity',
        accountId: 'acc-p1',
        sessionId: 'sess-a',
        requestId: 'req-new',
        activityCode: 'running',
        busy: true,
        subagents: 1,
        subagentList: [{ id: 'sub-new', goal: 'fresh', status: 'running' }]
      })
      const mutated: Array<{ accounts: readonly string[]; sessions?: readonly string[] }> = []
      const stopMut = onHermesSessionsChanged((accounts, sessions) => {
        mutated.push({ accounts, sessions })
      })

      releaseRewind({
        ok: true,
        data: { sessionId: 'sess-a', targetMessageId: 10, rewoundCount: 2 }
      })
      const result = await rewindPromise
      stopMut()

      expect(result).toBeNull()
      // New login caches & derived state must remain completely untouched
      expect(readTimelineSnapshot('acc-p1', 'sess-a')?.entries).toHaveLength(1)
      const details = useHermesSessionDetails.getState().sessions[hermesModelTargetKey('acc-p1', 'sess-a')]
      expect(details?.todos).toEqual([{ id: 't-new', content: 'new login task', status: 'in_progress' }])
      expect(details?.queueHeld).toBe(true)
      expect(useHermesSessionActivity.getState().historyReads[hermesModelTargetKey('acc-p1', 'sess-a')]).toBeDefined()
      expect(useHermesSubagentProgress.getState().bySession[hermesModelTargetKey('acc-p1', 'sess-a')]).toBeDefined()
      expect(mutated).toHaveLength(0)
    })
  })

  describe('2. Queue hold dual-source alignment & session isolation', () => {
    it('clears hermesQueueHeld on switchHermesSession, startNewHermesSession, clearHermesSessionCache, login change, resetWorkspace, and final cancelQueuedMessage', async () => {
      const rpc = vi.fn(async (req: Record<string, unknown>): Promise<{ ok: boolean; data: unknown }> => {
        if (req.op === 'createSession') return { ok: true, data: { id: 'sess-new' } }
        if (req.op === 'getSessionMessages') return { ok: true, data: { messages: [], nextOffset: null } }
        return { ok: true, data: {} }
      })
      installBridgeRpc(rpc)
      const bot = makeBot()
      seedStore(bot, makeAccount())

      // switchHermesSession
      useBotStore.setState({ hermesQueueHeld: { [bot.id]: true } })
      await useBotStore.getState().switchHermesSession(bot.id, 'sess-b')
      expect(useBotStore.getState().hermesQueueHeld[bot.id]).toBeUndefined()

      // startNewHermesSession
      useBotStore.setState({ hermesQueueHeld: { [bot.id]: true } })
      expect(await useBotStore.getState().startNewHermesSession(bot.id)).toBe(true)
      expect(useBotStore.getState().hermesQueueHeld[bot.id]).toBeUndefined()

      // clearHermesSessionCache (account-wide)
      useBotStore.setState({ hermesQueueHeld: { [bot.id]: true } })
      useBotStore.getState().clearHermesSessionCache('acc-p1')
      expect(useBotStore.getState().hermesQueueHeld[bot.id]).toBeUndefined()

      // onHermesLoginChange
      useBotStore.setState({ hermesQueueHeld: { [bot.id]: true } })
      invalidateHermesLogin(['acc-p1'])
      expect(useBotStore.getState().hermesQueueHeld[bot.id]).toBeUndefined()

      // cancelQueuedMessage: keeps hold while another queued message remains, clears when last queued is cancelled
      let releaseFirst!: () => void
      const firstDone = new Promise<void>(resolve => { releaseFirst = resolve })
      vi.spyOn(hermesAdapter, 'sendMessage').mockImplementation(async (outgoing) => {
        await firstDone
        return { messageId: 'reply-1', acceptedAt: Date.now(), sessionId: outgoing.sessionId }
      })
      const send1 = useBotStore.getState().sendMessage(bot.id, 'turn 1')
      await Promise.resolve()
      void useBotStore.getState().sendMessage(bot.id, 'queued 1')
      void useBotStore.getState().sendMessage(bot.id, 'queued 2')
      const queued = useBotStore.getState().messages[bot.id]!.filter(m => m.delivery === 'queued')
      expect(queued).toHaveLength(2)

      useBotStore.setState({ hermesQueueHeld: { [bot.id]: true } })
      useBotStore.getState().cancelQueuedMessage(bot.id, queued[0]!.id)
      expect(useBotStore.getState().hermesQueueHeld[bot.id]).toBe(true)

      useBotStore.getState().cancelQueuedMessage(bot.id, queued[1]!.id)
      expect(useBotStore.getState().hermesQueueHeld[bot.id]).toBeUndefined()
      releaseFirst()
      await send1

      // resetWorkspace
      useBotStore.setState({ hermesQueueHeld: { [bot.id]: true } })
      await useBotStore.getState().resetWorkspace()
      expect(useBotStore.getState().hermesQueueHeld).toEqual({})
    })

    it.each(['before', 'after', 'adopted', 'cancel'])('keeps A paused across a switch (%s) and lets B send', async timing => {
      const bot = makeBot(timing === 'adopted' ? { hermesSessionKey: 'original-draft' } : {})
      seedStore(bot, makeAccount())
      const store = useBotStore.getState
      let rejectResume = timing === 'cancel'
      const rpc = vi.fn(async ({ op }: { op: string }) => {
        if (op === 'resumeSessionQueue' && rejectResume) return { ok: false, status: 503, message: 'unavailable' }
        if (op === 'stopRun') return { ok: true, data: { stopped: true } }
        if (op === 'sessionLiveStatus') return { ok: true, data: 'idle' }
        return { ok: true, data: { messages: [], nextOffset: null } }
      })
      installBridgeRpc(rpc)
      const active = vi.spyOn(hermesAdapter, 'activeRequestFor').mockReturnValue('request')
      let release!: () => void
      const firstDone = new Promise<void>(resolve => { release = resolve })
      let finishThird!: () => void
      const thirdDone = new Promise<void>(resolve => { finishThird = resolve })
      const send = vi.spyOn(hermesAdapter, 'sendMessage').mockImplementation(async req => {
        if (req.text === 'first') await firstDone
        if (req.text === 'third') await thirdDone
        return { messageId: 'reply-' + req.text, acceptedAt: Date.now(), sessionId: req.sessionId }
      })
      const first = store().sendMessage(bot.id, 'first')
      send.mock.calls[0]![0].onAccepted?.()
      const held = store().sendMessage(bot.id, 'held', [], true, 'queue')
      expect(await store().cancelGeneration(bot.id, { holdQueue: true })).toBe(true)
      expect(store().hermesQueueHeld[bot.id]).toBe(true)
      if (timing === 'before' || timing === 'cancel') await store().switchHermesSession(bot.id, 'sess-b')
      if (timing === 'cancel') {
        useHermesSessionDetails.getState().observe(bot.activeAccountId, 'sess-a', { queueHeld: true })
        const cancelled = store().sendMessage(bot.id, 'cancel me')
        const row = store().messages[bot.id]!.find(row => row.text === 'cancel me')!
        expect(row.delivery).toBe('queued')
        store().cancelQueuedMessage(bot.id, row.id)
        await cancelled
        expect(store().messages[bot.id]!.some(msg => msg.id === row.id)).toBe(false)
      }
      active.mockReturnValue(undefined)
      release()
      await first
      if (timing !== 'before' && timing !== 'cancel') await store().switchHermesSession(bot.id, 'sess-b')
      expect(store().hermesQueueHeld[bot.id]).toBeUndefined()
      const third = store().sendMessage(bot.id, 'third', [], true, 'steer')
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2), { timeout: 2000 })
      const sent = () => send.mock.calls.map(([req]) => [req.sessionId, req.text])
      expect(sent()).toEqual([['sess-a', 'first'], ['sess-b', 'third']])
      await store().switchHermesSession(bot.id, 'sess-a')
      expect(store().hermesQueueHeld[bot.id]).toBe(true)
      expect(store().messages[bot.id]).toContainEqual(expect.objectContaining({ text: 'held', delivery: 'queued' }))
      if (rejectResume) {
        expect(await store().resumeHermesQueue(bot.id)).toBe(false)
        expect(store().hermesQueueHeld[bot.id]).toBe(true)
        expect(store().chatActionErrors[bot.id]).toBe('unavailable')
        rejectResume = false
      }
      expect(await store().resumeHermesQueue(bot.id)).toBe(true)
      expect(send).toHaveBeenCalledTimes(2)
      finishThird()
      await Promise.all([third, held])
      expect(sent()).toEqual([['sess-a', 'first'], ['sess-b', 'third'], ['sess-a', 'held']])
      expect(store().hermesQueueHeld[bot.id]).toBeUndefined()
    })

    it('synchronizes gateway queueHeld in resumeHermesQueue, retains hold & reports error on real RPC failure, and clears on sendMessage/retryMessage', async () => {
      const bot = makeBot({ activeSessionId: 'sess-a' })
      seedStore(bot, makeAccount())
      const detailsKey = hermesModelTargetKey('acc-p1', 'sess-a')

      // 1) Real RPC failure: keep local + gateway queueHeld and surface error
      const rpc = vi.fn()
        .mockResolvedValueOnce({ ok: false, status: 500, message: '网关队列恢复超时' })
        .mockResolvedValueOnce({ ok: true, data: { supported: false } })
      installBridgeRpc(rpc)

      useBotStore.setState({ hermesQueueHeld: { [bot.id]: true } })
      useHermesSessionDetails.getState().observe('acc-p1', 'sess-a', { queueHeld: true })

      const failed = await useBotStore.getState().resumeHermesQueue(bot.id)
      expect(failed).toBe(false)
      expect(useBotStore.getState().hermesQueueHeld[bot.id]).toBe(true)
      expect(useHermesSessionDetails.getState().sessions[detailsKey]?.queueHeld).toBe(true)
      expect(useBotStore.getState().chatActionErrors[bot.id]).toContain('网关队列恢复超时')

      // 2) supported: false -> clears both sources and returns true
      const unsupportedOk = await useBotStore.getState().resumeHermesQueue(bot.id)
      expect(unsupportedOk).toBe(true)
      expect(useBotStore.getState().hermesQueueHeld[bot.id]).toBeUndefined()
      expect(useHermesSessionDetails.getState().sessions[detailsKey]?.queueHeld).toBe(false)

      // 3) sendMessage clears gateway queueHeld
      vi.spyOn(hermesAdapter, 'sendMessage').mockResolvedValue({
        messageId: 'reply-s',
        acceptedAt: Date.now(),
        sessionId: 'sess-a'
      })
      useHermesSessionDetails.getState().observe('acc-p1', 'sess-a', { queueHeld: true })
      await useBotStore.getState().sendMessage(bot.id, 'unblock me')
      expect(useHermesSessionDetails.getState().sessions[detailsKey]?.queueHeld).toBe(false)

      // 4) retryMessage clears local & gateway queueHeld
      const failedMsg = makeMsg({ id: 'msg-fail', delivery: 'failed', text: 'retry me', error: 'net err' })
      useBotStore.setState(s => ({
        messages: { ...s.messages, [bot.id]: [failedMsg] },
        hermesQueueHeld: { [bot.id]: true }
      }))
      useHermesSessionDetails.getState().observe('acc-p1', 'sess-a', { queueHeld: true })
      await useBotStore.getState().retryMessage(bot.id, 'msg-fail')
      expect(useBotStore.getState().hermesQueueHeld[bot.id]).toBeUndefined()
      expect(useHermesSessionDetails.getState().sessions[detailsKey]?.queueHeld).toBe(false)
    })

    it('rolls back hermesQueueHeld and wakes queue when forceInterruptGeneration fails or loses currency', async () => {
      let releaseFirst!: () => void
      const firstDone = new Promise<void>(resolve => { releaseFirst = resolve })
      const sentTexts: string[] = []
      vi.spyOn(hermesAdapter, 'sendMessage').mockImplementation(async (outgoing) => {
        sentTexts.push(outgoing.text)
        if (outgoing.text === 'first') await firstDone
        return { messageId: `r-${sentTexts.length}`, acceptedAt: Date.now(), sessionId: outgoing.sessionId }
      })
      const rpc = vi.fn(async (req: Record<string, unknown>): Promise<Record<string, unknown>> => {
        if (req.op === 'forceInterruptSession') {
          return { ok: false, status: 500, message: 'force stop failed' }
        }
        return { ok: true, data: {} }
      })
      installBridgeRpc(rpc)
      const bot = makeBot()
      seedStore(bot, makeAccount())

      const first = useBotStore.getState().sendMessage(bot.id, 'first')
      await Promise.resolve()
      const second = useBotStore.getState().sendMessage(bot.id, 'second')

      useBotStore.setState({
        forceStopOffers: {
          [bot.id]: { accountId: 'acc-p1', botId: bot.id, sessionId: 'sess-a', reason: 'unpinned' }
        }
      })

      const forced = await useBotStore.getState().forceInterruptGeneration(bot.id, { holdQueue: true })
      expect(forced).toBe(false)
      expect(useBotStore.getState().hermesQueueHeld[bot.id]).toBeUndefined()

      // Because queue hold was rolled back and woken, finishing first lets second proceed
      releaseFirst()
      await Promise.all([first, second])
      expect(sentTexts).toEqual(['first', 'second'])
    })

    it('rolls back hermesQueueHeld when cancelGeneration loses currency mid-flight', async () => {
      let releaseFirst!: () => void
      let releaseInterrupt!: (v: unknown) => void
      const firstDone = new Promise<void>(resolve => { releaseFirst = resolve })
      vi.spyOn(hermesAdapter, 'sendMessage').mockImplementation(async (outgoing) => {
        await firstDone
        return { messageId: 'r-1', acceptedAt: Date.now(), sessionId: outgoing.sessionId }
      })
      vi.spyOn(hermesAdapter, 'activeRequestFor').mockReturnValue(undefined)
      const rpc = vi.fn((req: Record<string, unknown>) => {
        if (req.op === 'interruptSession') {
          return new Promise(resolve => { releaseInterrupt = resolve })
        }
        if (req.op === 'getSessionMessages') {
          return Promise.resolve({ ok: true, data: { messages: [], nextOffset: null } })
        }
        return Promise.resolve({ ok: true, data: {} })
      })
      installBridgeRpc(rpc)

      const bot = makeBot()
      seedStore(bot, makeAccount())
      const first = useBotStore.getState().sendMessage(bot.id, 'first')
      await Promise.resolve()
      void useBotStore.getState().sendMessage(bot.id, 'queued-msg')

      const targetKey = hermesModelTargetKey('acc-p1', 'sess-a')
      useHermesSessionActivity.getState().observeGatewayTurn(targetKey, 'working', 'turn-1')

      const cancelPromise = useBotStore.getState().cancelGeneration(bot.id, { holdQueue: true })
      expect(useBotStore.getState().hermesQueueHeld[bot.id]).toBe(true)

      // Gateway turn ends externally -> invalidates cancelGeneration currency before RPC resolves
      useHermesSessionActivity.getState().observeGatewayTurn(targetKey, 'idle')
      releaseInterrupt({ ok: true, data: { stopped: true } })

      expect(await cancelPromise).toBe(false)
      expect(useBotStore.getState().hermesQueueHeld[bot.id]).toBeUndefined()

      releaseFirst()
      await first
    })

    it('does not clear session B hermesQueueHeld when session A cancelGeneration or forceInterruptGeneration fails/invalidates after switching sessions', async () => {
      let releaseFirst!: () => void
      let releaseCancelInterrupt!: (v: unknown) => void
      let releaseForceInterrupt!: (v: unknown) => void
      const firstDone = new Promise<void>(resolve => { releaseFirst = resolve })
      vi.spyOn(hermesAdapter, 'sendMessage').mockImplementation(async (outgoing) => {
        await firstDone
        return { messageId: 'r-1', acceptedAt: Date.now(), sessionId: outgoing.sessionId }
      })
      vi.spyOn(hermesAdapter, 'activeRequestFor').mockReturnValue(undefined)
      const rpc = vi.fn((req: Record<string, unknown>) => {
        if (req.op === 'interruptSession') {
          return new Promise(resolve => { releaseCancelInterrupt = resolve })
        }
        if (req.op === 'forceInterruptSession') {
          return new Promise(resolve => { releaseForceInterrupt = resolve })
        }
        if (req.op === 'getSessionMessages') {
          return Promise.resolve({ ok: true, data: { messages: [], nextOffset: null } })
        }
        return Promise.resolve({ ok: true, data: {} })
      })
      installBridgeRpc(rpc)

      // 1) cancelGeneration path
      const bot = makeBot({ activeSessionId: 'sess-a' })
      seedStore(bot, makeAccount())
      const first = useBotStore.getState().sendMessage(bot.id, 'first')
      await Promise.resolve()
      void useBotStore.getState().sendMessage(bot.id, 'queued-a')

      const targetKeyA = hermesModelTargetKey('acc-p1', 'sess-a')
      useHermesSessionActivity.getState().observeGatewayTurn(targetKeyA, 'working', 'turn-a')

      const cancelA = useBotStore.getState().cancelGeneration(bot.id, { holdQueue: true })
      expect(useBotStore.getState().hermesQueueHeld[bot.id]).toBe(true)

      // Switch to sess-b and hold sess-b's queue
      await useBotStore.getState().switchHermesSession(bot.id, 'sess-b')
      useBotStore.setState({ hermesQueueHeld: { [bot.id]: true } })

      // Session A's interrupt fails after switching to sess-b -> must NOT clear sess-b's hold
      releaseCancelInterrupt({ ok: false, status: 500, message: 'stop failed' })
      expect(await cancelA).toBe(false)
      expect(useBotStore.getState().hermesQueueHeld[bot.id]).toBe(true)

      // 2) forceInterruptGeneration path
      await useBotStore.getState().switchHermesSession(bot.id, 'sess-a')
      useBotStore.setState({
        forceStopOffers: {
          [bot.id]: { accountId: 'acc-p1', botId: bot.id, sessionId: 'sess-a', reason: 'unpinned' }
        }
      })
      const forceA = useBotStore.getState().forceInterruptGeneration(bot.id, { holdQueue: true })
      expect(useBotStore.getState().hermesQueueHeld[bot.id]).toBe(true)

      // Switch to sess-b and hold sess-b's queue again
      await useBotStore.getState().switchHermesSession(bot.id, 'sess-b')
      useBotStore.setState({ hermesQueueHeld: { [bot.id]: true } })

      // Session A's forceInterrupt settles with failure -> must NOT clear sess-b's hold
      releaseForceInterrupt({ ok: false, status: 500, message: 'force failed' })
      expect(await forceA).toBe(false)
      expect(useBotStore.getState().hermesQueueHeld[bot.id]).toBe(true)

      releaseFirst()
      await first
    })
  })

  describe('3. hermesHistoryCursors eviction & archiveWindow regression guard', () => {
    it('evicts stale cursor on switchHermesSession (!switchedCached) and when LRU cache exceeds 32 sessions', async () => {
      const seenBeforeCursors: Array<{ sessionId: string; beforeCursor?: string }> = []
      const rpc = vi.fn(async (req: Record<string, unknown>): Promise<{ ok: boolean; data: unknown }> => {
        if (req.op === 'getSessionMessages') {
          const sid = String(req.sessionId)
          if (req.beforeCursor || (typeof req.offset === 'number' && req.offset > 0)) {
            seenBeforeCursors.push({
              sessionId: sid,
              beforeCursor: typeof req.beforeCursor === 'string' ? req.beforeCursor : undefined
            })
            return {
              ok: true,
              data: {
                messages: [{ id: `hermes_1`, role: 'user', text: `${sid}-older`, createdAt: 100 }],
                nextOffset: null,
                nextCursor: null
              }
            }
          }
          return {
            ok: true,
            data: {
              messages: [{ id: `hermes_50`, role: 'user', text: `${sid}-recent`, createdAt: 500 }],
              nextOffset: 40,
              nextCursor: `cursor_${sid}`
            }
          }
        }
        return { ok: true, data: {} }
      })
      installBridgeRpc(rpc)

      const bot = makeBot({ activeSessionId: 'sess-0' })
      seedStore(bot, makeAccount())

      // Populate sess-0 cursor and cache
      await useBotStore.getState().refreshHermesChat(bot.id)
      // Fill 33 distinct other sessions so sess-0 is evicted from the 32-entry hermesSessionCache LRU
      for (let i = 1; i <= 33; i += 1) {
        await useBotStore.getState().switchHermesSession(bot.id, `sess-${i}`)
      }

      // Now switch back to sess-0: since sess-0 was evicted (!switchedCached),
      // its old cursor must NOT be reused if the new initial response returns no cursor!
      rpc.mockImplementation(async (req: Record<string, unknown>) => {
        if (req.op === 'getSessionMessages') {
          if (req.offset === 0 && !req.beforeCursor) {
            return {
              ok: true,
              data: {
                messages: [{ id: 'hermes_50', role: 'user', text: 'sess-0-fresh', createdAt: 500 }],
                nextOffset: 30
                // deliberately omit nextCursor to verify old cursor_sess-0 was evicted
              }
            }
          }
          seenBeforeCursors.push({
            sessionId: String(req.sessionId),
            beforeCursor: typeof req.beforeCursor === 'string' ? req.beforeCursor : undefined
          })
          return {
            ok: true,
            data: {
              messages: [{ id: 'hermes_10', role: 'user', text: 'sess-0-old', createdAt: 200 }],
              nextOffset: null,
              nextCursor: null
            }
          }
        }
        return { ok: true, data: {} }
      })

      await useBotStore.getState().switchHermesSession(bot.id, 'sess-0')
      await useBotStore.getState().loadEarlierHermesChat(bot.id)

      const sess0PageCall = seenBeforeCursors.find(c => c.sessionId === 'sess-0')
      expect(sess0PageCall).toBeDefined()
      expect(sess0PageCall?.beforeCursor).toBeUndefined()
    })

    it('does not regress hermesHistoryCursors when archiveWindow overlaps with a shallower nextOffset', async () => {
      const bot = makeBot({ activeSessionId: 'sess-arch' })
      seedStore(bot, makeAccount(), [
        makeMsg({ id: 'hermes_200', role: 'user', text: 'msg 200', createdAt: 2000 }),
        makeMsg({ id: 'hermes_100', role: 'user', text: 'msg 100', createdAt: 1000 })
      ])

      const rpc = vi.fn()
        // 1) Initial page load: deep offset 120 + deep cursor
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [
              { id: 'hermes_100', role: 'user', text: 'msg 100', createdAt: 1000 },
              { id: 'hermes_200', role: 'user', text: 'msg 200', createdAt: 2000 }
            ],
            nextOffset: 120,
            nextCursor: 'deep_cursor_120'
          }
        })
        // 2) archiveWindow load (all = true) overlapping with local messages, returning shallower nextOffset: 40 + shallow cursor
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [
              { id: 'hermes_100', role: 'user', text: 'msg 100', createdAt: 1000 },
              { id: 'hermes_200', role: 'user', text: 'msg 200', createdAt: 2000 }
            ],
            nextOffset: 40,
            nextCursor: 'shallow_cursor_40'
          }
        })
        // 3) Next page load: must still pass deep_cursor_120, NOT shallow_cursor_40!
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_50', role: 'user', text: 'msg 50', createdAt: 500 }],
            nextOffset: null,
            nextCursor: null
          }
        })
      installBridgeRpc(rpc)

      await useBotStore.getState().refreshHermesChat(bot.id)
      await useBotStore.getState().loadEarlierHermesChat(bot.id, true)
      await useBotStore.getState().loadEarlierHermesChat(bot.id, false)

      const pageCall = rpc.mock.calls[2]?.[0] as Record<string, unknown>
      expect(pageCall.op).toBe('getSessionMessages')
      expect(pageCall.beforeCursor).toBe('deep_cursor_120')
    })

    it('clears hermesHistoryCursors on resetWorkspace (resetRuntimeRegistries)', async () => {
      const bot = makeBot({ activeSessionId: 'sess-reset' })
      seedStore(bot, makeAccount())
      const rpc = vi.fn()
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_50', role: 'user', text: 'm', createdAt: 500 }],
            nextOffset: 30,
            nextCursor: 'stale_before_reset'
          }
        })
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_50', role: 'user', text: 'm', createdAt: 500 }],
            nextOffset: 30
          }
        })
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_10', role: 'user', text: 'old', createdAt: 100 }],
            nextOffset: null,
            nextCursor: null
          }
        })
      installBridgeRpc(rpc)

      await useBotStore.getState().refreshHermesChat(bot.id)
      await useBotStore.getState().resetWorkspace()

      // Re-seed identical bot/account/session after reset
      seedStore(bot, makeAccount())
      await useBotStore.getState().refreshHermesChat(bot.id)
      await useBotStore.getState().loadEarlierHermesChat(bot.id)

      const pageCall = rpc.mock.calls.at(-1)?.[0] as Record<string, unknown>
      expect(pageCall.beforeCursor).toBeUndefined()
    })

    it('does not resurrect hermesHistoryCursors on overlapping initial refresh when currentOffset is null', async () => {
      const bot = makeBot({ activeSessionId: 'sess-null-init' })
      seedStore(bot, makeAccount())
      const key = JSON.stringify([bot.id, 'acc-p1', 'sess-null-init'])

      const rpc = vi.fn(async (req: Record<string, unknown>): Promise<{ ok: boolean; data: unknown }> => {
        if (req.op !== 'getSessionMessages') return { ok: true, data: {} }
        if (req.sessionId === 'sess-other') {
          return { ok: true, data: { messages: [{ id: 'hermes_1', role: 'user', text: 'other', createdAt: 100 }], nextOffset: null, nextCursor: null } }
        }
        return { ok: true, data: { messages: [], nextOffset: null, nextCursor: null } }
      })
      rpc
        // 1) Exhausted initial load: currentOffset becomes null
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_100', role: 'user', text: 'msg 100', createdAt: 1000 }],
            nextOffset: null,
            nextCursor: null
          }
        })
        // 2) Switch away to sess-other
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_1', role: 'user', text: 'other', createdAt: 100 }],
            nextOffset: null,
            nextCursor: null
          }
        })
        // 3) Switch back to cached sess-null-init: overlapping initial refresh carries a stale cursor
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_100', role: 'user', text: 'msg 100', createdAt: 1000 }],
            nextOffset: 40,
            nextCursor: 'resurrected_initial_cursor'
          }
        })
        // 4) Subsequent page load probe
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_50', role: 'user', text: 'msg 50', createdAt: 500 }],
            nextOffset: null,
            nextCursor: null
          }
        })
      installBridgeRpc(rpc)

      await useBotStore.getState().refreshHermesChat(bot.id)
      expect(useBotStore.getState().hermesHistoryOffsets[key]).toBeNull()

      await useBotStore.getState().switchHermesSession(bot.id, 'sess-other')
      await useBotStore.getState().switchHermesSession(bot.id, 'sess-null-init')
      expect(useBotStore.getState().hermesHistoryOffsets[key]).toBeNull()

      // Probe cursor map via loadEarlierHermesChat: cursor must NOT have been resurrected
      useBotStore.setState(s => ({ hermesHistoryOffsets: { ...s.hermesHistoryOffsets, [key]: 40 } }))
      await useBotStore.getState().loadEarlierHermesChat(bot.id)
      const pageCall = rpc.mock.calls.at(-1)?.[0] as Record<string, unknown>
      expect(pageCall.beforeCursor).toBeUndefined()
    })

    it('clears stale hermesHistoryCursors on non-overlapping initial replacement that omits nextCursor', async () => {
      const bot = makeBot({ activeSessionId: 'sess-non-overlap' })
      seedStore(bot, makeAccount())

      const rpc = vi.fn()
        // 1) Initial load populates cursor
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_50', role: 'user', text: 'old-msg', createdAt: 500 }],
            nextOffset: 40,
            nextCursor: 'stale_old_cursor'
          }
        })
        // 2) Refresh returns non-overlapping newer tail without nextCursor
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_900', role: 'user', text: 'new-msg', createdAt: 9000 }],
            nextOffset: 30
          }
        })
        // 3) Archive repair fails so refresh commits the non-overlapping initial replacement (keepOlderOffset = false)
        .mockResolvedValueOnce({
          ok: false,
          status: 500,
          message: 'archive unavailable'
        })
        // 4) Next page load must NOT pass stale_old_cursor
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_850', role: 'user', text: 'earlier', createdAt: 8500 }],
            nextOffset: null,
            nextCursor: null
          }
        })
      installBridgeRpc(rpc)

      await useBotStore.getState().refreshHermesChat(bot.id)
      await useBotStore.getState().refreshHermesChat(bot.id)
      await useBotStore.getState().loadEarlierHermesChat(bot.id)

      const pageCall = rpc.mock.calls.at(-1)?.[0] as Record<string, unknown>
      expect(pageCall.op).toBe('getSessionMessages')
      expect(pageCall.beforeCursor).toBeUndefined()
    })

    it('does not write back hermesHistoryCursors on overlapping archive refresh when currentOffset is null', async () => {
      const bot = makeBot({ activeSessionId: 'sess-null-archive' })
      seedStore(bot, makeAccount())
      const key = JSON.stringify([bot.id, 'acc-p1', 'sess-null-archive'])

      const rpc = vi.fn()
        // 1) Exhausted initial load: currentOffset becomes null
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_100', role: 'user', text: 'msg 100', createdAt: 1000 }],
            nextOffset: null,
            nextCursor: null
          }
        })
        // 2) Subsequent refresh returns non-overlapping recent tail with serverHasMoreRows -> triggers archiveWindow
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_500', role: 'user', text: 'msg 500', createdAt: 5000 }],
            nextOffset: 100
          }
        })
        // 3) archiveWindow overlaps with hermes_100 (keepOlderOffset = true) and returns a cursor
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [
              { id: 'hermes_100', role: 'user', text: 'msg 100', createdAt: 1000 },
              { id: 'hermes_500', role: 'user', text: 'msg 500', createdAt: 5000 }
            ],
            nextOffset: 50,
            nextCursor: 'resurrected_archive_cursor'
          }
        })
        // 4) Next page load must NOT pass resurrected_archive_cursor
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_50', role: 'user', text: 'msg 50', createdAt: 500 }],
            nextOffset: null,
            nextCursor: null
          }
        })
      installBridgeRpc(rpc)

      await useBotStore.getState().refreshHermesChat(bot.id)
      expect(useBotStore.getState().hermesHistoryOffsets[key]).toBeNull()

      await useBotStore.getState().refreshHermesChat(bot.id)
      await useBotStore.getState().loadEarlierHermesChat(bot.id)

      const pageCall = rpc.mock.calls.at(-1)?.[0] as Record<string, unknown>
      expect(pageCall.op).toBe('getSessionMessages')
      expect(pageCall.beforeCursor).toBeUndefined()
    })

    it('clears stale cursor on non-overlapping archive replace without cursor and guards deep cursor when archive omits nextOffset', async () => {
      const bot = makeBot({ activeSessionId: 'sess-archive-edges' })
      seedStore(bot, makeAccount())

      const rpc = vi.fn()
        // 1) Initial load with cursor
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_200', role: 'user', text: 'msg 200', createdAt: 2000 }],
            nextOffset: 200,
            nextCursor: 'deep_cur_200'
          }
        })
        // 2) Refresh returns non-overlapping recent tail -> triggers archiveWindow
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_500', role: 'user', text: 'msg 500', createdAt: 5000 }],
            nextOffset: 100
          }
        })
        // 3) Overlapping archiveWindow returns cursor WITHOUT nextOffset -> must keep deep_cur_200
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [
              { id: 'hermes_200', role: 'user', text: 'msg 200', createdAt: 2000 },
              { id: 'hermes_500', role: 'user', text: 'msg 500', createdAt: 5000 }
            ],
            nextCursor: 'shallow_archive_no_offset'
          }
        })
        // 4) loadEarlier uses deep_cur_200 (not overwritten)
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_150', role: 'user', text: 'msg 150', createdAt: 1500 }],
            nextOffset: 250,
            nextCursor: 'deep_cur_250'
          }
        })
        // 5) Subsequent refresh non-overlapping -> triggers archiveWindow
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_900', role: 'user', text: 'msg 900', createdAt: 9000 }],
            nextOffset: 100
          }
        })
        // 6) Non-overlapping archiveWindow (keepOlderOffset = false) WITHOUT nextCursor -> must clear deep_cur_250
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_850', role: 'user', text: 'msg 850', createdAt: 8500 }],
            nextOffset: 100
          }
        })
        // 7) loadEarlier must NOT send stale deep_cur_250
        .mockResolvedValueOnce({
          ok: true,
          data: {
            messages: [{ id: 'hermes_800', role: 'user', text: 'msg 800', createdAt: 8000 }],
            nextOffset: 200
          }
        })
      installBridgeRpc(rpc)

      await useBotStore.getState().refreshHermesChat(bot.id)
      await useBotStore.getState().refreshHermesChat(bot.id)
      await useBotStore.getState().loadEarlierHermesChat(bot.id)
      const firstPageCall = rpc.mock.calls[3]?.[0] as Record<string, unknown>
      expect(firstPageCall.beforeCursor).toBe('deep_cur_200')

      await useBotStore.getState().refreshHermesChat(bot.id)
      await useBotStore.getState().loadEarlierHermesChat(bot.id)
      const secondPageCall = rpc.mock.calls.at(-1)?.[0] as Record<string, unknown>
      expect(secondPageCall.op).toBe('getSessionMessages')
      expect(secondPageCall.beforeCursor).toBeUndefined()
    })
  })
})
