import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import { useBotStore } from '@/store/botStore'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import { useHermesSessionDetails } from '@/store/hermesSessionDetails'
import { hermesModelTargetKey } from '@/store/prefsStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { ChatHeader } from './ChatHeader'
import { Composer } from './Composer'
import { jumpToTimelineEntry, mergeTimelineEntries } from './HermesTimelineRail'
import { parseHermesSlash, runHermesSlash } from './hermesSlash'
import { MessageBubble } from './MessageBubble'
import { MessageList } from './MessageList'
import {
  clearTimelineCache,
  evictTimelineSnapshot,
  fetchSessionTimelineSnapshot,
  isTimelineUnsupported,
  onTimelineEvicted,
  readTimelineSnapshot,
  saveTimelineSnapshot
} from './timelineReadCache'

vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof React>()
  const useSyncExternalStore: typeof react.useSyncExternalStore = (_, snapshot) => snapshot()
  const patched = { ...react, useSyncExternalStore }
  return { ...patched, default: patched }
})

vi.mock('@/store/botStore', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/botStore')>()
  const current = real.useBotStore.getState
  return {
    ...real,
    useBotStore: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.useBotStore
    )
  }
})

vi.mock('@/store/hermesSessionDetails', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/hermesSessionDetails')>()
  const current = real.useHermesSessionDetails.getState
  return {
    ...real,
    useHermesSessionDetails: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.useHermesSessionDetails
    )
  }
})

const sampleBot: Bot = {
  id: 'bot-v1-ui',
  name: 'Hermes Math',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g-1',
  accountIds: ['acc-ui'],
  activeAccountId: 'acc-ui',
  activeSessionId: 'sess-ui',
  hermesFace: {
    profile: 'math',
    title: 'Math',
    group: '',
    shape: 'blob',
    color: 'blue',
    animated: false
  },
  memory: [],
  notes: '',
  createdAt: 0,
  unread: 0
}

const sampleAccount: BotAccount = {
  id: 'acc-ui',
  platformId: 'hermes',
  displayName: 'Local Gateway',
  handle: 'hermes',
  status: 'online'
}

function makeMsg(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'hermes_10',
    botId: sampleBot.id,
    accountId: 'acc-ui',
    role: 'user',
    text: 'hello',
    createdAt: 1_700_000_000_000,
    ...overrides
  }
}

function installBridgeRpc(rpc: ReturnType<typeof vi.fn>) {
  ;(globalThis as unknown as { window?: Record<string, unknown> }).window = {
    ...(globalThis as unknown as { window?: Record<string, unknown> }).window,
    dispatchEvent: vi.fn(),
    electron: {
      hermes: { rpc }
    }
  }
}

describe('Gateway v1.0.0 chat & UI parity (Part 2A)', () => {
  const originalActions = {
    rewindHermesSession: useBotStore.getState().rewindHermesSession,
    regenerateHermesMessage: useBotStore.getState().regenerateHermesMessage,
    sendRewoundHermesMessage: useBotStore.getState().sendRewoundHermesMessage,
    loadHermesAroundMessage: useBotStore.getState().loadHermesAroundMessage,
    clearHermesAroundView: useBotStore.getState().clearHermesAroundView
  }

  beforeEach(() => {
    clearTimelineCache()
    invalidateHermesLogin(['*'])
    ;(globalThis as unknown as { window?: Record<string, unknown> }).window = {
      ...(globalThis as unknown as { window?: Record<string, unknown> }).window,
      dispatchEvent: vi.fn()
    }
    useHermesSessionDetails.setState({ sessions: {} })
    useBotStore.setState({
      rewindHermesSession: originalActions.rewindHermesSession,
      regenerateHermesMessage: originalActions.regenerateHermesMessage,
      sendRewoundHermesMessage: originalActions.sendRewoundHermesMessage,
      loadHermesAroundMessage: originalActions.loadHermesAroundMessage,
      clearHermesAroundView: originalActions.clearHermesAroundView,
      bots: [sampleBot],
      accounts: { [sampleAccount.id]: sampleAccount },
      messages: { [sampleBot.id]: [] },
      typing: {},
      hermesQueueHeld: {},
      hermesAroundViews: {},
      selectedBotId: sampleBot.id
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    clearTimelineCache()
    useBotStore.setState({
      rewindHermesSession: originalActions.rewindHermesSession,
      regenerateHermesMessage: originalActions.regenerateHermesMessage,
      sendRewoundHermesMessage: originalActions.sendRewoundHermesMessage,
      loadHermesAroundMessage: originalActions.loadHermesAroundMessage,
      clearHermesAroundView: originalActions.clearHermesAroundView
    })
    delete (globalThis as unknown as { window?: Record<string, unknown> }).window?.electron
  })

  describe('1. Timeline /timeline cache, login-version invalidation, merge & far-jump', () => {
    it('deduplicates in-flight fetches, drops stale in-flight replies after login change, and caches unsupported per login version', async () => {
      let resolveFirst!: (val: unknown) => void
      const firstPromise = new Promise(resolve => { resolveFirst = resolve })
      const rpc = vi.fn(() => firstPromise)
      installBridgeRpc(rpc)

      // Deduplicates concurrent fetches for same account+session
      const p1 = fetchSessionTimelineSnapshot('acc-ui', 'sess-ui')
      const p2 = fetchSessionTimelineSnapshot('acc-ui', 'sess-ui')
      expect(rpc).toHaveBeenCalledTimes(1)

      // Invalidate login while request is in-flight -> stale response MUST be discarded
      invalidateHermesLogin(['acc-ui'])
      resolveFirst({
        ok: true,
        data: {
          supported: true,
          entries: [{ rowId: 1, preview: 'stale entry', timestamp: 1700000001 }],
          pagination: { hasMore: false, nextCursor: null, total: 1 }
        }
      })
      expect(await p1).toBeUndefined()
      expect(await p2).toBeUndefined()
      expect(readTimelineSnapshot('acc-ui', 'sess-ui')).toBeUndefined()

      // Fresh login succeeds and populates cache
      rpc.mockResolvedValueOnce({
        ok: true,
        data: {
          supported: true,
          entries: [
            { rowId: 1, preview: 'first question', timestamp: 1700000001 },
            { rowId: 3, preview: 'second question', timestamp: 1700000003 }
          ],
          pagination: { hasMore: false, nextCursor: null, total: 2 }
        }
      })
      const fresh = await fetchSessionTimelineSnapshot('acc-ui', 'sess-ui')
      expect(fresh?.entries).toHaveLength(2)
      expect(readTimelineSnapshot('acc-ui', 'sess-ui')?.entries[0]?.preview).toBe('first question')

      // Cache hit avoids redundant RPC
      const cached = await fetchSessionTimelineSnapshot('acc-ui', 'sess-ui')
      expect(cached).toBe(fresh)
      expect(rpc).toHaveBeenCalledTimes(2)

      // Switch login -> old cache invalidated; 501 marks unsupported for new login version only
      invalidateHermesLogin(['acc-ui'])
      rpc.mockResolvedValueOnce({ ok: false, status: 501 })
      expect(await fetchSessionTimelineSnapshot('acc-ui', 'sess-ui')).toBeUndefined()
      expect(isTimelineUnsupported('acc-ui')).toBe(true)
      expect(await fetchSessionTimelineSnapshot('acc-ui', 'sess-ui')).toBeUndefined()
      expect(rpc).toHaveBeenCalledTimes(3)

      // Re-login resets unsupported flag
      invalidateHermesLogin(['acc-ui'])
      expect(isTimelineUnsupported('acc-ui')).toBe(false)
    })

    it('drops slow in-flight timeline replies after evictTimelineSnapshot and notifies subscribers', async () => {
      let resolveSlow!: (val: unknown) => void
      const slowPromise = new Promise(resolve => { resolveSlow = resolve })
      const rpc = vi.fn(() => slowPromise)
      installBridgeRpc(rpc)

      const evictedEvents: Array<[string | undefined, string | undefined]> = []
      const unsub = onTimelineEvicted((accId, sessId) => {
        evictedEvents.push([accId, sessId])
      })

      const inflight = fetchSessionTimelineSnapshot('acc-ui', 'sess-ui')
      expect(rpc).toHaveBeenCalledTimes(1)

      // Evict while the fetch is still in flight (e.g. due to rewind)
      evictTimelineSnapshot('acc-ui', 'sess-ui')
      expect(evictedEvents).toEqual([['acc-ui', 'sess-ui']])

      // Slow pre-eviction response arrives later -> must be discarded, never cached
      resolveSlow({
        ok: true,
        data: {
          supported: true,
          entries: [{ rowId: 99, preview: 'stale pre-rewind entry', timestamp: 1700000099 }],
          pagination: { hasMore: false, nextCursor: null, total: 1 }
        }
      })
      expect(await inflight).toBeUndefined()
      expect(readTimelineSnapshot('acc-ui', 'sess-ui')).toBeUndefined()
      unsub()
    })

    it('merges remote timeline entries with locally loaded user messages and jumps via loadHermesAroundMessage only for unloaded rows', async () => {
      const localMessages = [
        makeMsg({ id: 'hermes_20', role: 'user', text: 'loaded latest prompt', createdAt: 1_700_000_020_000 }),
        makeMsg({ id: 'hermes_21', role: 'bot', text: 'reply', createdAt: 1_700_000_021_000 })
      ]
      const localEntries = [
        { rowId: 20, messageId: 'hermes_20', preview: 'loaded latest prompt', timestamp: 1_700_000_020_000 }
      ]
      const remoteEntries = [
        { rowId: 2, preview: 'ancient unloaded prompt', timestamp: 1_700_000_002 },
        { rowId: 20, preview: 'remote preview of 20', timestamp: 1_700_000_020 }
      ]

      const merged = mergeTimelineEntries(remoteEntries, localEntries)
      expect(merged).toHaveLength(2)
      expect(merged[0]).toMatchObject({ rowId: 2, messageId: 'hermes_2', preview: 'ancient unloaded prompt' })
      expect(merged[1]).toMatchObject({ rowId: 20, messageId: 'hermes_20', preview: 'remote preview of 20' })

      const clearAround = vi.fn()
      const loadAround = vi.fn(async (botId: string, rowId: number) => {
        useBotStore.setState({
          hermesAroundViews: {
            [botId]: {
              accountId: 'acc-ui',
              sessionId: 'sess-ui',
              anchorRowId: rowId,
              loading: false,
              hasOlder: false,
              hasNewer: true,
              total: 20,
              offset: 0,
              messages: [makeMsg({ id: `hermes_${rowId}`, role: 'user', text: 'ancient unloaded prompt' })]
            }
          }
        })
      })
      useBotStore.setState({
        messages: { [sampleBot.id]: localMessages },
        loadHermesAroundMessage: loadAround as unknown as ReturnType<typeof useBotStore.getState>['loadHermesAroundMessage'],
        clearHermesAroundView: clearAround as unknown as ReturnType<typeof useBotStore.getState>['clearHermesAroundView']
      })

      // Clicking unloaded remote rowId 2 calls loadHermesAroundMessage
      const jumpedRemote = await jumpToTimelineEntry(sampleBot.id, 2)
      expect(jumpedRemote).toBe(true)
      expect(loadAround).toHaveBeenCalledWith(sampleBot.id, 2)

      // Clicking already-loaded rowId 20 clears aroundView and does not call loadHermesAroundMessage
      loadAround.mockClear()
      clearAround.mockClear()
      const jumpedLocal = await jumpToTimelineEntry(sampleBot.id, 20)
      expect(jumpedLocal).toBe(true)
      expect(loadAround).not.toHaveBeenCalled()
      expect(clearAround).toHaveBeenCalledWith(sampleBot.id)
    })
  })

  describe('2. Rewind pipeline, /undo & /retry slash commands, and tool step visibility / todo UI', () => {
    it('executes rewindHermesSession via RPC, evicts stale timeline cache, and clears aroundView', async () => {
      saveTimelineSnapshot('acc-ui', 'sess-ui', {
        entries: [{ rowId: 10, preview: 'turn 1', timestamp: 1 }],
        hasMore: false,
        nextCursor: null,
        total: 1
      })
      useBotStore.setState({
        messages: {
          [sampleBot.id]: [
            makeMsg({ id: 'hermes_10', role: 'user', text: 'turn 1' }),
            makeMsg({ id: 'hermes_11', role: 'bot', text: 'reply 1' })
          ]
        },
        hermesAroundViews: {
          [sampleBot.id]: {
            accountId: 'acc-ui',
            sessionId: 'sess-ui',
            anchorRowId: 10,
            loading: false,
            hasOlder: false,
            hasNewer: false,
            total: 2,
            offset: 0,
            messages: []
          }
        }
      })

      const rpc = vi.fn(async (req: Record<string, unknown>) => {
        if (req.op === 'rewindSession') {
          return {
            ok: true,
            data: { sessionId: 'sess-ui', targetMessageId: 10, rewoundCount: 2, targetText: 'turn 1' }
          }
        }
        if (req.op === 'getSessionMessages') {
          return { ok: true, data: { messages: [], nextOffset: null } }
        }
        return { ok: true, data: {} }
      })
      installBridgeRpc(rpc)

      const res = await useBotStore.getState().rewindHermesSession?.(sampleBot.id, 10)
      expect(res).toMatchObject({ sessionId: 'sess-ui', targetMessageId: 10, rewoundCount: 2, targetText: 'turn 1' })
      expect(rpc).toHaveBeenCalledWith(expect.objectContaining({
        accountId: 'acc-ui',
        op: 'rewindSession',
        sessionId: 'sess-ui',
        targetMessageId: 10
      }))
      expect(readTimelineSnapshot('acc-ui', 'sess-ui')).toBeUndefined()
      expect(useBotStore.getState().hermesAroundViews?.[sampleBot.id]).toBeUndefined()
    })

    it('executes /undo [N] and /retry via store rewind actions and rejects invalid or busy invocations', async () => {
      const messages = [
        makeMsg({ id: 'hermes_10', role: 'user', text: 'turn 1' }),
        makeMsg({ id: 'hermes_11', role: 'bot', text: 'reply 1' }),
        makeMsg({ id: 'hermes_20', role: 'user', text: 'turn 2' }),
        makeMsg({ id: 'hermes_21', role: 'bot', text: 'reply 2' })
      ]
      useBotStore.setState({ messages: { [sampleBot.id]: messages } })

      const rewindSpy = vi.fn(async () => ({ sessionId: 'sess-ui', targetMessageId: 20, rewoundCount: 2, targetText: 'turn 2' }))
      const sendSpy = vi.fn(async () => 'sent' as const)
      useBotStore.setState({
        rewindHermesSession: rewindSpy as unknown as ReturnType<typeof useBotStore.getState>['rewindHermesSession'],
        sendRewoundHermesMessage: sendSpy
      })

      // /undo defaults to 1 turn (rowId 20)
      const undo1 = await runHermesSlash(parseHermesSlash('/undo')!, { bot: sampleBot, typing: false })
      expect(rewindSpy).toHaveBeenCalledWith(sampleBot.id, 20, expect.any(Function), expect.any(Function))
      expect(undo1).toContain('已回退')

      // /undo 2 rewinds 2nd-to-last user turn (rowId 10)
      rewindSpy.mockClear()
      await runHermesSlash(parseHermesSlash('/undo 2')!, { bot: sampleBot, typing: false })
      expect(rewindSpy).toHaveBeenCalledWith(sampleBot.id, 10, expect.any(Function), expect.any(Function))

      // /undo 5 exceeds loaded turns -> rejects
      await expect(runHermesSlash(parseHermesSlash('/undo 5')!, { bot: sampleBot, typing: false }))
        .rejects.toThrow(/仅加载了 2 轮/)

      // /undo abc -> usage error
      await expect(runHermesSlash(parseHermesSlash('/undo abc')!, { bot: sampleBot, typing: false }))
        .rejects.toThrow(/用法：\/undo/)

      // /retry rewinds last user rowId 20 and re-sends prompt
      rewindSpy.mockClear()
      sendSpy.mockClear()
      await expect(runHermesSlash(parseHermesSlash('/retry')!, { bot: sampleBot, typing: false }))
        .resolves.toBe('已回退并重新发送上一轮消息')
      expect(rewindSpy).toHaveBeenCalledWith(sampleBot.id, 20, expect.any(Function), expect.any(Function))
      expect(sendSpy).toHaveBeenCalledWith(sampleBot, 'turn 2')

      // While typing, both /undo and /retry reject cleanly
      await expect(runHermesSlash(parseHermesSlash('/undo')!, { bot: sampleBot, typing: true }))
        .rejects.toThrow(/请等当前回复结束/)
      await expect(runHermesSlash(parseHermesSlash('/retry')!, { bot: sampleBot, typing: true }))
        .rejects.toThrow(/请等当前回复结束/)
    })

    it.each(['running', 'completed', 'errored'] as const)('keeps %s tool steps out of assistant bubbles', (status) => {
      const assistantWithTools = makeMsg({
        id: 'hermes_30',
        role: 'bot',
        text: 'Done analyzing.',
        tools: [
          { id: 't1', name: 'read_file', status: 'completed' },
          { id: 't2', name: 'terminal', status, summary: 'vitest' }
        ]
      })

      const bubbleHtml = renderToStaticMarkup(React.createElement(MessageBubble, {
        message: assistantWithTools,
        botPlatform: 'hermes',
        hasHermesFace: true,
        botActiveSessionId: 'sess-ui',
        isFirstInRun: true,
        isLastInRun: true,
        canRegenerate: true
      }))
      expect(bubbleHtml).toContain('Done analyzing.')
      expect(bubbleHtml).not.toMatch(/data-inline-process|已执行|正在执行|read_file|terminal|vitest/)
    })

    it('keeps the live Todo progress bar in MessageList', () => {
      const targetKey = hermesModelTargetKey(sampleBot.activeAccountId, sampleBot.activeSessionId)
      useHermesSessionDetails.setState({
        sessions: {
          [targetKey]: {
            todos: [
              { id: '1', content: 'Check protocol', status: 'completed' },
              { id: '2', content: 'Run verification', status: 'in_progress' }
            ]
          }
        }
      })

      const listHtml = renderToStaticMarkup(React.createElement(MessageList, {
        bot: sampleBot,
        accounts: [sampleAccount],
        messages: [
          makeMsg({ id: 'hermes_29', role: 'user', text: 'verify' }),
          makeMsg({ id: 'hermes_30', role: 'bot', text: 'Done analyzing.' })
        ],
        typing: true,
        restoreWaiting: false
      }))
      expect(listHtml).toContain('data-live-todo-progress')
      expect(listHtml).toContain('1/2')
      expect(listHtml).toContain('Run verification')

      // Stale all-completed todos from a previous turn must stay hidden even when a new turn starts (typing=true)
      useHermesSessionDetails.setState({
        sessions: {
          [targetKey]: {
            todos: [
              { id: '1', content: 'Check protocol', status: 'completed' },
              { id: '2', content: 'Run verification', status: 'done' }
            ]
          }
        }
      })
      const nextTurnHtml = renderToStaticMarkup(React.createElement(MessageList, {
        bot: sampleBot,
        accounts: [sampleAccount],
        messages: [
          makeMsg({ id: 'hermes_29', role: 'user', text: 'verify' }),
          makeMsg({ id: 'hermes_30', role: 'bot', text: 'Done analyzing.' }),
          makeMsg({ id: 'u_31', role: 'user', text: 'new question' })
        ],
        typing: true,
        restoreWaiting: false
      }))
      expect(nextTurnHtml).not.toContain('data-live-todo-progress')
    })
  })

  describe('3. Queue hold/resume, queued message inline edit, and workspace switcher UI', () => {
    it('edits queued message text in-place while held and lifts queue hold via resumeHermesQueue', async () => {
      let releaseFirst!: () => void
      const firstDone = new Promise<void>(resolve => { releaseFirst = resolve })
      vi.spyOn(hermesAdapter, 'sendMessage').mockImplementation(async (outgoing) => {
        await firstDone
        return { messageId: 'reply-1', acceptedAt: Date.now(), sessionId: outgoing.sessionId }
      })
      const rpc = vi.fn(async () => ({ ok: true, data: { resumed: true, supported: true } }))
      installBridgeRpc(rpc)

      // Send first turn (in-flight) and second turn (queued)
      const firstSend = useBotStore.getState().sendMessage(sampleBot.id, 'first turn')
      await Promise.resolve()
      void useBotStore.getState().sendMessage(sampleBot.id, 'original queued')

      const queuedMsg = useBotStore.getState().messages[sampleBot.id]?.find(m => m.delivery === 'queued')
      expect(queuedMsg?.text).toBe('original queued')

      // Inline edit updates queued message text in-place
      const edited = await useBotStore.getState().editQueuedMessage(sampleBot.id, queuedMsg!.id, 'revised queued')
      expect(edited).toBe(true)
      expect(useBotStore.getState().messages[sampleBot.id]?.find(m => m.id === queuedMsg!.id)?.text).toBe('revised queued')

      // Hold queue and verify Composer renders queue-held bar with resume button
      useBotStore.setState({ hermesQueueHeld: { [sampleBot.id]: true } })
      const composerHtml = renderToStaticMarkup(React.createElement(Composer, {
        bot: sampleBot,
        account: sampleAccount,
        typing: false,
        onSend: () => {},
        onCancel: () => {},
        onConnect: () => {}
      }))
      expect(composerHtml).toContain('data-queue-held-bar')
      expect(composerHtml).toContain('data-resume-queue-btn')
      expect(composerHtml).toContain('继续队列')

      // Resuming queue calls resumeSessionQueue RPC and clears hermesQueueHeld
      await useBotStore.getState().resumeHermesQueue(sampleBot.id)
      expect(rpc).toHaveBeenCalledWith({
        accountId: 'acc-ui',
        op: 'resumeSessionQueue',
        sessionId: 'sess-ui'
      })
      expect(useBotStore.getState().hermesQueueHeld[sampleBot.id]).toBeFalsy()

      releaseFirst()
      await firstSend
    })

    it('renders workspace button in ChatHeader with current session cwd', () => {
      const targetKey = hermesModelTargetKey(sampleBot.activeAccountId, sampleBot.activeSessionId)
      useHermesSessionDetails.setState({
        sessions: {
          [targetKey]: {
            cwd: '/Users/dev/hermes-bot'
          }
        }
      })

      const headerHtml = renderToStaticMarkup(React.createElement(ChatHeader, {
        bot: sampleBot
      }))
      expect(headerHtml).toContain('data-session-workspace-btn')
      expect(headerHtml).toContain('hermes-bot')
    })
  })

  describe('4. History cursor pagination via loadEarlierHermesChat', () => {
    it('passes beforeCursor from previous page response when loading earlier messages', async () => {
      const rpc = vi.fn()
        .mockImplementation(async (req: Record<string, unknown>) => {
          if (req.op === 'getSessionMessages') {
            if (!req.offset && !req.beforeCursor) {
              return {
                ok: true,
                data: {
                  messages: [
                    { id: 'hermes_50', role: 'user', text: 'msg 50', timestamp: 1_700_000_050_000 }
                  ],
                  nextOffset: 42,
                  nextCursor: 'cur_50'
                }
              }
            }
            return {
              ok: true,
              data: {
                messages: [
                  { id: 'hermes_25', role: 'user', text: 'msg 25', timestamp: 1_700_000_025_000 }
                ],
                nextOffset: null,
                nextCursor: null
              }
            }
          }
          return { ok: true, data: {} }
        })
      installBridgeRpc(rpc)

      await useBotStore.getState().refreshHermesChat(sampleBot.id)
      await useBotStore.getState().loadEarlierHermesChat(sampleBot.id)

      const messageCalls = rpc.mock.calls
        .map(c => c[0] as Record<string, unknown>)
        .filter(c => c?.op === 'getSessionMessages')
      expect(messageCalls.length).toBeGreaterThanOrEqual(2)
      expect(messageCalls[1]).toMatchObject({
        op: 'getSessionMessages',
        sessionId: 'sess-ui',
        beforeCursor: 'cur_50'
      })
      expect(typeof messageCalls[1]?.offset).toBe('number')
    })

    it('caps loadHermesAroundMessage and pageHermesAroundMessages limit to 120', async () => {
      const rpc = vi.fn(async (_req: Record<string, unknown>) => ({
        ok: true,
        data: {
          supported: true,
          sessionId: 'sess-ui',
          messages: [{ id: 'hermes_20', role: 'user', text: 'msg 20', timestamp: 1_700_000_020_000 }],
          pagination: { rowId: 20, limit: 120, returned: 1, order: 'oldest', offset: 10, total: 50, hasOlder: true, hasNewer: true }
        }
      }))
      installBridgeRpc(rpc)

      await useBotStore.getState().loadHermesAroundMessage?.(sampleBot.id, 20, 500)
      await useBotStore.getState().pageHermesAroundMessages?.(sampleBot.id, 'older', 300)

      const aroundCalls = rpc.mock.calls
        .map(c => c[0])
        .filter(c => c?.op === 'getSessionMessagesAround')
      expect(aroundCalls).toHaveLength(2)
      expect(aroundCalls[0]?.limit).toBe(120)
      expect(aroundCalls[1]?.limit).toBe(120)
    })
  })
})
