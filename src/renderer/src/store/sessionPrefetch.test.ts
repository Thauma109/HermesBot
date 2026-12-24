import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useBotStore } from './botStore'
import { invalidateHermesLogin } from './hermesLogin'
import { isBotTranscriptBehindPreview } from './botStoreHermesSessions'
import { useHermesSessionActivity } from './hermesSessionActivity'
import { hermesModelTargetKey } from './prefsStore'
import { createHermesSessionChanges } from '@/services/hermesSessionChanges'
import type { Bot, BotAccount, ChatMessage } from '@/types'

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 'bot-b',
    name: 'Coder',
    emoji: '🤖',
    platformId: 'hermes',
    accountIds: ['acc-b'],
    activeAccountId: 'acc-b',
    activeSessionId: 'sess-b',
    unread: 0,
    createdAt: 1000,
    hermesFace: { profile: 'coder', group: 'g1' },
    ...overrides
  } as Bot
}

function makeAccount(id: string): BotAccount {
  return {
    id,
    platformId: 'hermes',
    displayName: id,
    status: 'online',
    unread: 0
  } as BotAccount
}

function makeMsg(id: string, text: string, createdAt: number, extra: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id,
    botId: 'bot-b',
    accountId: 'acc-b',
    role: 'bot',
    text,
    createdAt,
    delivery: 'sent',
    ...extra
  }
}

describe('Zero-wait session prefetch and stale-preview sync', () => {
  beforeEach(() => {
    useBotStore.getState().clearHermesSessionCache()
    useBotStore.setState({
      selectedBotId: 'bot-a',
      bots: [
        makeBot({ id: 'bot-a', name: 'Alpha', accountIds: ['acc-a'], activeAccountId: 'acc-a', activeSessionId: 'sess-a' }),
        makeBot()
      ],
      accounts: {
        'acc-a': makeAccount('acc-a'),
        'acc-b': makeAccount('acc-b')
      },
      messages: {
        'bot-a': [makeMsg('hermes_1', 'a-msg', 1000, { botId: 'bot-a', accountId: 'acc-a' })],
        'bot-b': [makeMsg('hermes_10', 'old-b-msg', 1000)]
      },
      typing: {},
      chatActionErrors: {},
      deletedHermesSessions: new Map()
    })
  })

  it('triggers immediate refresh on selectBot when existing messages lag behind hermesPreview', () => {
    const rpc = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        messages: [
          { id: 'hermes_10', role: 'bot', text: 'old-b-msg', createdAt: 1000 },
          { id: 'hermes_11', role: 'bot', text: 'fresh-b-msg', createdAt: 6000 }
        ],
        nextOffset: null
      }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const staleBot = makeBot({
      hermesPreview: { sessionId: 'sess-b', text: 'fresh-b-msg', createdAt: 6000 }
    })
    expect(isBotTranscriptBehindPreview(staleBot, useBotStore.getState().messages['bot-b'])).toBe(true)

    useBotStore.setState((s) => ({
      bots: s.bots.map((b) => (b.id === 'bot-b' ? staleBot : b))
    }))

    useBotStore.getState().selectBot('bot-b')
    expect(rpc).toHaveBeenCalledWith(
      expect.objectContaining({ accountId: 'acc-b', op: 'getSessionMessages', sessionId: 'sess-b' })
    )
  })

  it('adopts fresher prefetched messages synchronously on selectBot', async () => {
    const rpc = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        messages: [
          { id: 'hermes_10', role: 'bot', text: 'old-b-msg', createdAt: 1000 },
          { id: 'hermes_12', role: 'bot', text: 'prefetched-latest', createdAt: 8000 }
        ],
        nextOffset: null
      }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    useBotStore.setState((s) => ({
      bots: s.bots.map((b) =>
        b.id === 'bot-b' ? { ...b, hermesPreview: { sessionId: 'sess-b', text: 'prefetched-latest', createdAt: 8000 } } : b
      )
    }))

    await useBotStore.getState().prefetchHermesSession?.('bot-b')
    expect(rpc).toHaveBeenCalledTimes(1)

    // Clicking bot-b now adopts the prefetched messages synchronously on frame 0 without waiting for another RPC.
    rpc.mockClear()
    useBotStore.getState().selectBot('bot-b')
    const shown = useBotStore.getState().messages['bot-b'] ?? []
    expect(shown.at(-1)?.text).toBe('prefetched-latest')
    expect(rpc).not.toHaveBeenCalled()
  })

  it('coalesces in-flight prefetch when switchHermesSession opens the same session', async () => {
    const gate = deferred<{ ok: true; data: { messages: unknown[]; nextOffset: null } }>()
    const rpc = vi.fn().mockReturnValue(gate.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const prefetching = useBotStore.getState().prefetchHermesSession?.('bot-b', 'sess-other', 9000)
    const switching = useBotStore.getState().switchHermesSession('bot-b', 'sess-other')

    expect(rpc).toHaveBeenCalledTimes(1)
    gate.resolve({
      ok: true,
      data: {
        messages: [{ id: 'hermes_21', role: 'bot', text: 'coalesced-reply', createdAt: 9000 }],
        nextOffset: null
      }
    })
    await Promise.all([prefetching, switching])

    expect(rpc).toHaveBeenCalledTimes(1)
    expect(useBotStore.getState().messages['bot-b']?.at(-1)?.text).toBe('coalesced-reply')
  })

  it('discards in-flight prefetch result if login version changes mid-flight', async () => {
    const gate = deferred<{ ok: true; data: { messages: unknown[]; nextOffset: null } }>()
    const rpc = vi.fn().mockReturnValue(gate.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const prefetching = useBotStore.getState().prefetchHermesSession?.('bot-b', 'sess-b', 9500)
    // Simulate re-login / switching gateway base URL on same accountId.
    invalidateHermesLogin(['acc-b'])

    gate.resolve({
      ok: true,
      data: {
        messages: [{ id: 'hermes_99', role: 'bot', text: 'from-old-gateway', createdAt: 9500 }],
        nextOffset: null
      }
    })
    await prefetching

    useBotStore.getState().selectBot('bot-b')
    const texts = (useBotStore.getState().messages['bot-b'] ?? []).map((m) => m.text)
    expect(texts).not.toContain('from-old-gateway')
  })

  it('drops already-completed prefetch cache entries when login version changes', async () => {
    const rpc = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        messages: [
          { id: 'hermes_10', role: 'bot', text: 'old-b-msg', createdAt: 1000 },
          { id: 'hermes_15', role: 'bot', text: 'gateway-A-secret', createdAt: 8000 }
        ],
        nextOffset: null
      }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    await useBotStore.getState().prefetchHermesSession?.('bot-b', 'sess-b', 8000)
    // Now switch gateway / re-login on acc-b after prefetch already completed.
    invalidateHermesLogin(['acc-b'])

    rpc.mockClear()
    useBotStore.getState().selectBot('bot-b')
    const texts = (useBotStore.getState().messages['bot-b'] ?? []).map((m) => m.text)
    expect(texts).not.toContain('gateway-A-secret')
  })

  it('preserves previously loaded older pages when prefetch overlaps existing multi-page cache', async () => {
    const rpc = vi.fn().mockResolvedValueOnce({
      ok: true,
      data: {
        messages: [
          { id: 'hermes_1', role: 'bot', text: 'older-page-1', createdAt: 100 },
          { id: 'hermes_2', role: 'bot', text: 'older-page-2', createdAt: 200 },
          { id: 'hermes_10', role: 'bot', text: 'old-b-msg', createdAt: 1000 }
        ],
        nextOffset: 150
      }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    // Seed multi-page cache via switchHermesSession (sets cache + offset 150)
    await useBotStore.getState().switchHermesSession('bot-b', 'sess-b')
    const offsetKey = JSON.stringify(['bot-b', 'acc-b', 'sess-b'])
    expect(useBotStore.getState().hermesHistoryOffsets[offsetKey]).toBe(150)

    // Now prefetch latest overlapping page (offset: 0) with 1 new message
    rpc.mockResolvedValueOnce({
      ok: true,
      data: {
        messages: [
          { id: 'hermes_10', role: 'bot', text: 'old-b-msg', createdAt: 1000 },
          { id: 'hermes_11', role: 'bot', text: 'newest-msg', createdAt: 9000 }
        ],
        nextOffset: 50
      }
    })
    await useBotStore.getState().prefetchHermesSession?.('bot-b', 'sess-b', 9000)

    useBotStore.getState().selectBot('bot-b')
    const texts = (useBotStore.getState().messages['bot-b'] ?? []).map((m) => m.text)
    expect(texts).toContain('older-page-1')
    expect(texts).toContain('older-page-2')
    expect(texts).toContain('newest-msg')
    expect(useBotStore.getState().hermesHistoryOffsets[offsetKey]).toBe(150)
  })

  it('still calls refreshHermesChat on selectBot when activeSessionId is undefined', () => {
    const rpc = vi.fn().mockResolvedValue({ ok: true, data: [] })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    useBotStore.setState((s) => ({
      bots: s.bots.map((b) =>
        b.id === 'bot-b'
          ? { ...b, activeSessionId: undefined, hermesPreview: { sessionId: 'sess-unopened', text: 'hi', createdAt: 9000 } }
          : b
      ),
      messages: { ...s.messages, 'bot-b': [] }
    }))

    useBotStore.getState().selectBot('bot-b')
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'acc-b', op: 'listSessions' }))
  })

  it('does not commit coalesced prefetch in switchHermesSession if login version changes mid-flight', async () => {
    const gate = deferred<{ ok: true; data: { messages: unknown[]; nextOffset: null } }>()
    const rpc = vi.fn().mockReturnValue(gate.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const prefetching = useBotStore.getState().prefetchHermesSession?.('bot-b', 'sess-other', 9000)
    const switching = useBotStore.getState().switchHermesSession('bot-b', 'sess-other')

    invalidateHermesLogin(['acc-b'])
    gate.resolve({
      ok: true,
      data: {
        messages: [{ id: 'hermes_88', role: 'bot', text: 'stale-v1-msg', createdAt: 9000 }],
        nextOffset: null
      }
    })
    await Promise.all([prefetching, switching])

    expect(rpc).toHaveBeenCalledTimes(1)
    const texts = (useBotStore.getState().messages['bot-b'] ?? []).map((m) => m.text)
    expect(texts).not.toContain('stale-v1-msg')
  })

  it('reuses a freshly completed prefetch in switchHermesSession without a duplicate RPC, foregroundSyncing, or forged historyRead time', async () => {
    const rpc = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        messages: [{ id: 'hermes_31', role: 'bot', text: 'already-prefetched', createdAt: 9100 }],
        nextOffset: null
      }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const loadKey = hermesModelTargetKey('acc-b', 'sess-fresh')
    await useBotStore.getState().prefetchHermesSession?.('bot-b', 'sess-fresh', 9100)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'acc-b',
      op: 'getSessionMessages',
      sessionId: 'sess-fresh',
      offset: 0,
      includeReadState: true
    }))
    const originalReadAt = useHermesSessionActivity.getState().historyReads[loadKey]?.at
    expect(typeof originalReadAt).toBe('number')
    rpc.mockClear()

    let observedForegroundSync = false
    const unsubscribe = useHermesSessionActivity.subscribe((state) => {
      if ((state.foregroundSyncing[loadKey] ?? 0) > 0) observedForegroundSync = true
    })
    try {
      await useBotStore.getState().switchHermesSession('bot-b', 'sess-fresh')
    } finally {
      unsubscribe()
    }
    expect(rpc).not.toHaveBeenCalled()
    expect(observedForegroundSync).toBe(false)
    expect(useBotStore.getState().messages['bot-b']?.at(-1)?.text).toBe('already-prefetched')
    expect(useHermesSessionActivity.getState().foregroundSyncing[loadKey]).toBeUndefined()
    expect(useHermesSessionActivity.getState().historyReads[loadKey]?.at).toBe(originalReadAt)
  })

  it('invalidates fresh prefetch on sessionsChanged push and refetches on next session switch', async () => {
    const rpc = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        data: {
          messages: [{ id: 'hermes_40', role: 'bot', text: 'before-push', createdAt: 9000 }],
          nextOffset: null
        }
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          messages: [{ id: 'hermes_41', role: 'bot', text: 'after-push', createdAt: 9500 }],
          nextOffset: null
        }
      })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    await useBotStore.getState().prefetchHermesSession?.('bot-b', 'sess-push', 9000)
    const changes = createHermesSessionChanges(() => ({
      accounts: useBotStore.getState().accounts,
      bots: useBotStore.getState().bots,
      selectedBotId: 'bot-a',
      settingsOpen: false,
      typing: {},
      refreshHermesChat: vi.fn(async () => {})
    }))
    try {
      changes.observe({ type: 'sessionsChanged', accountId: 'g1', accountIds: ['acc-b'], sessionIds: ['sess-push'] })
    } finally {
      changes.dispose()
    }

    await useBotStore.getState().switchHermesSession('bot-b', 'sess-push')
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(useBotStore.getState().messages['bot-b']?.at(-1)?.text).toBe('after-push')
  })

  it('does not reuse an in-flight prefetch invalidated mid-flight by sessionsChanged', async () => {
    const gate = deferred<{ ok: true; data: { messages: unknown[]; nextOffset: null } }>()
    const rpc = vi.fn()
      .mockReturnValueOnce(gate.promise)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          messages: [{ id: 'hermes_52', role: 'bot', text: 'post-event-fresh', createdAt: 9800 }],
          nextOffset: null
        }
      })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const prefetching = useBotStore.getState().prefetchHermesSession?.('bot-b', 'sess-race', 9000)
    const changes = createHermesSessionChanges(() => ({
      accounts: useBotStore.getState().accounts,
      bots: useBotStore.getState().bots,
      selectedBotId: 'bot-a',
      settingsOpen: false,
      typing: {},
      refreshHermesChat: vi.fn(async () => {})
    }))
    try {
      changes.observe({ type: 'sessionsChanged', accountId: 'g1', accountIds: ['acc-b'], sessionIds: ['sess-race'] })
    } finally {
      changes.dispose()
    }

    const switching = useBotStore.getState().switchHermesSession('bot-b', 'sess-race')
    gate.resolve({
      ok: true,
      data: {
        messages: [{ id: 'hermes_51', role: 'bot', text: 'stale-before-push', createdAt: 9000 }],
        nextOffset: null
      }
    })
    await Promise.all([prefetching, switching])

    expect(rpc).toHaveBeenCalledTimes(2)
    expect(useBotStore.getState().messages['bot-b']?.at(-1)?.text).toBe('post-event-fresh')
  })

  it('discards an in-flight prefetch invalidated mid-flight without polluting hermesSessionCache', async () => {
    const gate = deferred<{ ok: true; data: { messages: unknown[]; nextOffset: null } }>()
    const rpc = vi.fn().mockReturnValueOnce(gate.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const prefetching = useBotStore.getState().prefetchHermesSession?.('bot-b', 'sess-b', 9000)
    const changes = createHermesSessionChanges(() => ({
      accounts: useBotStore.getState().accounts,
      bots: useBotStore.getState().bots,
      selectedBotId: 'bot-a',
      settingsOpen: false,
      typing: {},
      refreshHermesChat: vi.fn(async () => {})
    }))
    try {
      changes.observe({ type: 'sessionsChanged', accountId: 'g1', accountIds: ['acc-b'], sessionIds: ['sess-b'] })
    } finally {
      changes.dispose()
    }

    gate.resolve({
      ok: true,
      data: {
        messages: [{ id: 'hermes_60', role: 'bot', text: 'stale-cache-pollution', createdAt: 9500 }],
        nextOffset: null
      }
    })
    await prefetching

    useBotStore.getState().selectBot('bot-b')
    const texts = (useBotStore.getState().messages['bot-b'] ?? []).map((m) => m.text)
    expect(texts).not.toContain('stale-cache-pollution')
  })

  it('blocks in-flight prefetch write-back after global clearHermesSessionCache()', async () => {
    const gate = deferred<{ ok: true; data: { messages: unknown[]; nextOffset: null } }>()
    const rpc = vi.fn().mockReturnValueOnce(gate.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const prefetching = useBotStore.getState().prefetchHermesSession?.('bot-b', 'sess-b', 9000)
    useBotStore.getState().clearHermesSessionCache()

    gate.resolve({
      ok: true,
      data: {
        messages: [{ id: 'hermes_61', role: 'bot', text: 'zombie-after-clear', createdAt: 9600 }],
        nextOffset: null
      }
    })
    await prefetching

    useBotStore.getState().selectBot('bot-b')
    const texts = (useBotStore.getState().messages['bot-b'] ?? []).map((m) => m.text)
    expect(texts).not.toContain('zombie-after-clear')
    expect(useHermesSessionActivity.getState().historyReads[hermesModelTargetKey('acc-b', 'sess-b')]).toBeUndefined()
  })

  it('invalidates fresh prefetch when a local reply arrives so switching back refetches', async () => {
    const rpc = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        data: {
          messages: [{ id: 'hermes_70', role: 'bot', text: 'initial-prefetched', createdAt: 9000 }],
          nextOffset: null
        }
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          messages: [
            { id: 'hermes_70', role: 'bot', text: 'initial-prefetched', createdAt: 9000 },
            { id: 'hermes_71', role: 'bot', text: 'server-confirmed', createdAt: 9900 }
          ],
          nextOffset: null
        }
      })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    await useBotStore.getState().prefetchHermesSession?.('bot-b', 'sess-mut', 9000)
    await useBotStore.getState().switchHermesSession('bot-b', 'sess-mut')
    expect(rpc).toHaveBeenCalledTimes(1)

    // Local incoming message mutates sess-mut -> invalidates prefetch freshness.
    useBotStore.getState().receiveMessage({
      id: 'live-reply-1',
      accountId: 'acc-b',
      conversationId: 'bot-b',
      sessionId: 'sess-mut',
      text: 'local-live-reply',
      createdAt: 9800
    })

    // Switch away to sess-b then immediately back to sess-mut: must refetch instead of skipping.
    useBotStore.setState((s) => ({
      bots: s.bots.map((b) => (b.id === 'bot-b' ? { ...b, activeSessionId: 'sess-b' } : b))
    }))
    await useBotStore.getState().switchHermesSession('bot-b', 'sess-mut')
    expect(rpc).toHaveBeenCalledTimes(2)
    expect(useBotStore.getState().messages['bot-b']?.at(-1)?.text).toBe('server-confirmed')
  })

  it('releases foregroundSyncing cleanly when user-initiated refreshHermesChat fails', async () => {
    const rpc = vi.fn().mockRejectedValueOnce(new Error('network down'))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const loadKey = hermesModelTargetKey('acc-b', 'sess-b')
    await useBotStore.getState().refreshHermesChat('bot-b', false, false, { userInitiated: true })
    expect(useHermesSessionActivity.getState().loadingHistory[loadKey]).toBeUndefined()
    expect(useHermesSessionActivity.getState().foregroundSyncing[loadKey]).toBeUndefined()
  })

  it('tracks foregroundSyncing only for user-initiated refreshes, never silent background polls', async () => {
    const silentGate = deferred<{ ok: true; data: { messages: unknown[]; nextOffset: null } }>()
    const userGate = deferred<{ ok: true; data: { messages: unknown[]; nextOffset: null } }>()
    const rpc = vi.fn()
      .mockReturnValueOnce(silentGate.promise)
      .mockReturnValueOnce(userGate.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const loadKey = hermesModelTargetKey('acc-b', 'sess-b')
    const silentRun = useBotStore.getState().refreshHermesChat('bot-b')
    expect(useHermesSessionActivity.getState().loadingHistory[loadKey]).toBe(1)
    expect(useHermesSessionActivity.getState().foregroundSyncing[loadKey]).toBeUndefined()
    silentGate.resolve({ ok: true, data: { messages: [{ id: 'hermes_10', role: 'bot', text: 'old-b-msg', createdAt: 1000 }], nextOffset: null } })
    await silentRun
    expect(useHermesSessionActivity.getState().loadingHistory[loadKey]).toBeUndefined()

    const userRun = useBotStore.getState().refreshHermesChat('bot-b', false, false, { userInitiated: true })
    expect(useHermesSessionActivity.getState().loadingHistory[loadKey]).toBe(1)
    expect(useHermesSessionActivity.getState().foregroundSyncing[loadKey]).toBe(1)
    userGate.resolve({ ok: true, data: { messages: [{ id: 'hermes_10', role: 'bot', text: 'old-b-msg', createdAt: 1000 }], nextOffset: null } })
    await userRun
    expect(useHermesSessionActivity.getState().loadingHistory[loadKey]).toBeUndefined()
    expect(useHermesSessionActivity.getState().foregroundSyncing[loadKey]).toBeUndefined()
  })

  it('coalesces in-flight prefetch inside refreshHermesChat on selectBot and preserves server read state', async () => {
    const gate = deferred<{ ok: true; data: { messages: unknown[]; nextOffset: null; lastReadAt: number } }>()
    const rpc = vi.fn().mockReturnValue(gate.promise)
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    useBotStore.setState((s) => ({
      bots: s.bots.map((b) =>
        b.id === 'bot-b' ? { ...b, hermesPreview: { sessionId: 'sess-b', text: 'newer', createdAt: 7000 } } : b
      )
    }))

    const prefetching = useBotStore.getState().prefetchHermesSession?.('bot-b')
    useBotStore.getState().selectBot('bot-b')
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ includeReadState: true }))

    gate.resolve({
      ok: true,
      data: {
        messages: [
          { id: 'hermes_10', role: 'bot', text: 'old-b-msg', createdAt: 1000 },
          { id: 'hermes_11', role: 'bot', text: 'newer', createdAt: 7000 }
        ],
        nextOffset: null,
        lastReadAt: 10 // 10_000ms >= 7_000ms -> already read on server
      }
    })
    await prefetching
    await vi.waitFor(() => {
      expect(useBotStore.getState().messages['bot-b']?.at(-1)?.text).toBe('newer')
    })
    expect(rpc).toHaveBeenCalledTimes(1)
    const scope = JSON.stringify(['bot-b', 'acc-b', 'sess-b'])
    expect(useBotStore.getState().hermesReplies[scope]).toMatchObject({
      id: 'hermes_11',
      unread: false,
      gateway: true
    })
  })

  it('does not pollute historyReads when prefetch skips cache write due to pending local messages or clock skew, and selectBot syncs pending messages', async () => {
    const loadKey = hermesModelTargetKey('acc-b', 'sess-b')
    useBotStore.setState((s) => ({
      messages: {
        ...s.messages,
        'bot-b': [
          makeMsg('hermes_10', 'old-b-msg', 1000),
          makeMsg('msg_local_1', 'pending prompt', 9000, { role: 'user', delivery: 'accepted' })
        ]
      }
    }))
    const rpc = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        messages: [
          { id: 'hermes_10', role: 'bot', text: 'old-b-msg', createdAt: 1000 },
          { id: 'hermes_11', role: 'user', text: 'pending prompt', createdAt: 8500 },
          { id: 'hermes_12', role: 'bot', text: 'server reply', createdAt: 8800 }
        ],
        nextOffset: null
      }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    // Prefetch sees pending local message in bot-b -> must not record historyReads.
    await useBotStore.getState().prefetchHermesSession?.('bot-b', 'sess-b')
    expect(useHermesSessionActivity.getState().historyReads[loadKey]).toBeUndefined()

    // Clicking selectBot on a bot with local accepted/sending message must actively trigger userInitiated sync.
    rpc.mockClear()
    useBotStore.getState().selectBot('bot-b')
    expect(rpc).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'acc-b',
      op: 'getSessionMessages',
      sessionId: 'sess-b'
    }))
    await vi.waitFor(() => {
      expect(useBotStore.getState().messages['bot-b']?.at(-1)?.text).toBe('server reply')
    })
  })

  it('aligns isBotTranscriptBehindPreview with BotListItem across sub-second timestamps, same-second new text, and truncated previews', () => {
    const baseBot = makeBot()
    const longMsg = '这是一段超过二十个字符的完整回复内容，用来验证服务端侧栏截断预览不会误触发刷新。'
    const longMessages = [makeMsg('hermes_10', longMsg, 10_000)]

    // Same-second new reply with different text -> behind.
    expect(isBotTranscriptBehindPreview(
      { ...baseBot, hermesPreview: { sessionId: 'sess-b', text: '全新的同秒回复', createdAt: 10_000 } },
      longMessages
    )).toBe(true)

    // Sub-second newer timestamp (+200ms) -> behind (no 1000ms blind spot).
    expect(isBotTranscriptBehindPreview(
      { ...baseBot, hermesPreview: { sessionId: 'sess-b', text: longMsg, createdAt: 10_200 } },
      longMessages
    )).toBe(true)

    // Truncated preview with ellipsis of the same long message -> NOT behind.
    expect(isBotTranscriptBehindPreview(
      { ...baseBot, hermesPreview: { sessionId: 'sess-b', text: '这是一段超过二十个字符…', createdAt: 10_000 } },
      longMessages
    )).toBe(false)
    expect(isBotTranscriptBehindPreview(
      { ...baseBot, hermesPreview: { sessionId: 'sess-b', text: '这是一段超过二十个字符...', createdAt: 10_000 } },
      longMessages
    )).toBe(false)

    // Hard-truncated (>=20 chars, no ellipsis) prefix of the same long message -> NOT behind.
    expect(isBotTranscriptBehindPreview(
      { ...baseBot, hermesPreview: { sessionId: 'sess-b', text: longMsg.slice(0, 24), createdAt: 10_000 } },
      longMessages
    )).toBe(false)

    // Short local message "OK" vs same-second longer reply "OK，已处理完毕" -> behind.
    expect(isBotTranscriptBehindPreview(
      { ...baseBot, hermesPreview: { sessionId: 'sess-b', text: 'OK，已处理完毕', createdAt: 10_000 } },
      [makeMsg('hermes_10', 'OK', 10_000, { role: 'user' })]
    )).toBe(true)

    // Merged pre-tool preamble + final reply vs same-second final-reply preview (even truncated) -> NOT behind.
    const mergedReply = '涛哥，我现查一遍全场 29 个品种——哪些贴边、哪些已收盘突破但还没站稳。\n\n涛哥，结论先说：有几个贴边的观察位，但没有已经确认、能直接下的机会。'
    expect(isBotTranscriptBehindPreview(
      { ...baseBot, hermesPreview: { sessionId: 'sess-b', text: '涛哥，结论先说：有几个贴边的观察位，但没有已经确认', createdAt: 10_000 } },
      [makeMsg('hermes_10', mergedReply, 10_000)]
    )).toBe(false)
  })

  it('syncs bot.hermesPreview on full refreshHermesChat commit', async () => {
    const rpc = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        messages: [
          { id: 'hermes_10', role: 'bot', text: 'old-b-msg', createdAt: 1000 },
          { id: 'hermes_11', role: 'bot', text: 'full-sync-latest', createdAt: 9200 }
        ],
        nextOffset: null
      }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    await useBotStore.getState().refreshHermesChat('bot-b', false)
    const updatedBot = useBotStore.getState().bots.find((b) => b.id === 'bot-b')
    expect(updatedBot?.hermesPreview).toEqual({
      sessionId: 'sess-b',
      text: 'full-sync-latest',
      createdAt: 9200
    })
  })

  it('commits non-overlapping recentHistory immediately before slow archiveWindow settles, and never wipes local history when tail rows are all filtered', async () => {
    const archiveGate = deferred<{ ok: true; data: { messages: unknown[]; nextOffset: number | null } }>()
    const initialLocal = Array.from({ length: 30 }, (_, i) =>
      makeMsg(`hermes_${i + 1}`, `old-${i + 1}`, 1000 + i * 2000)
    )
    useBotStore.setState((s) => ({
      messages: { ...s.messages, 'bot-b': initialLocal }
    }))

    const rpc = vi.fn((req: { op: string; archiveWindow?: boolean }) => {
      if (req.op === 'getSessionMessages' && req.archiveWindow) return archiveGate.promise
      if (req.op === 'getSessionMessages') {
        return Promise.resolve({
          ok: true,
          data: {
            messages: [
              { id: 'hermes_90', role: 'bot', text: 'fresh-90', createdAt: 200_000 },
              { id: 'hermes_91', role: 'bot', text: 'fresh-91', createdAt: 202_000 }
            ],
            nextOffset: 30
          }
        })
      }
      return Promise.resolve({ ok: true, data: 'idle' })
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const refreshing = useBotStore.getState().refreshHermesChat('bot-b', false)
    // Before archiveWindow resolves, fresh recent messages MUST already be visible.
    await vi.waitFor(() => {
      expect(useBotStore.getState().messages['bot-b']?.some((m) => m.id === 'hermes_91')).toBe(true)
    })

    archiveGate.resolve({
      ok: true,
      data: {
        messages: [
          { id: 'hermes_30', role: 'bot', text: 'old-30', createdAt: 1000 + 29 * 2000 },
          { id: 'hermes_50', role: 'bot', text: 'middle-50', createdAt: 120_000 },
          { id: 'hermes_90', role: 'bot', text: 'fresh-90', createdAt: 200_000 },
          { id: 'hermes_91', role: 'bot', text: 'fresh-91', createdAt: 202_000 }
        ],
        nextOffset: 100
      }
    })
    await refreshing
    const ids = (useBotStore.getState().messages['bot-b'] ?? []).map((m) => m.id)
    expect(ids).toContain('hermes_1')
    expect(ids).toContain('hermes_50')
    expect(ids).toContain('hermes_91')

    // Case 2: recent 30 rows are all filtered internal/tool rows (messages: [], nextOffset: 30) and archiveWindow times out.
    const emptyTailRpc = vi.fn((req: { op: string; archiveWindow?: boolean }) => {
      if (req.op === 'getSessionMessages' && req.archiveWindow) {
        return Promise.resolve({ ok: false, status: 408, message: 'timeout' })
      }
      if (req.op === 'getSessionMessages') {
        return Promise.resolve({ ok: true, data: { messages: [], nextOffset: 30 } })
      }
      return Promise.resolve({ ok: true, data: 'idle' })
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc: emptyTailRpc } } })

    const beforeEmptyTailCount = useBotStore.getState().messages['bot-b']?.length ?? 0
    expect(beforeEmptyTailCount).toBeGreaterThan(0)
    await useBotStore.getState().refreshHermesChat('bot-b', false)
    // Local transcript must NOT be wiped.
    expect(useBotStore.getState().messages['bot-b']?.length).toBe(beforeEmptyTailCount)
    expect(emptyTailRpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'getSessionMessages', archiveWindow: true }))
  })

  it('queues a follow-up refresh when userInitiated refreshHermesChat hits an in-flight slow request', async () => {
    useBotStore.setState({ selectedBotId: 'bot-b' })
    const slowGate = deferred<{ ok: true; data: { messages: unknown[]; nextOffset: null } }>()
    const rpc = vi.fn()
      .mockReturnValueOnce(slowGate.promise)
      .mockResolvedValueOnce({
        ok: true,
        data: {
          messages: [
            { id: 'hermes_10', role: 'bot', text: 'old-b-msg', createdAt: 1000 },
            { id: 'hermes_20', role: 'bot', text: 'after-user-retry', createdAt: 9500 }
          ],
          nextOffset: null
        }
      })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const slowRead = useBotStore.getState().refreshHermesChat('bot-b', false)
    // User clicks manual sync while slowRead is still in flight.
    await useBotStore.getState().refreshHermesChat('bot-b', false, false, { userInitiated: true })
    expect(rpc).toHaveBeenCalledTimes(1)

    slowGate.resolve({
      ok: true,
      data: {
        messages: [{ id: 'hermes_10', role: 'bot', text: 'old-b-msg', createdAt: 1000 }],
        nextOffset: null
      }
    })
    await slowRead

    await vi.waitFor(() => {
      expect(rpc).toHaveBeenCalledTimes(2)
      expect(useBotStore.getState().messages['bot-b']?.at(-1)?.text).toBe('after-user-retry')
    })
  })

  it('replays a deferred sessionsChanged push automatically when finishReply ends typing', async () => {
    const rpc = vi.fn().mockResolvedValue({
      ok: true,
      data: {
        messages: [
          { id: 'hermes_10', role: 'bot', text: 'old-b-msg', createdAt: 1000 },
          { id: 'hermes_19', role: 'bot', text: 'external-during-typing', createdAt: 9900 }
        ],
        nextOffset: null
      }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({ selectedBotId: 'bot-b', typing: { 'bot-b': true } })

    const changes = createHermesSessionChanges(useBotStore.getState)
    try {
      changes.observe({ type: 'sessionsChanged', accountId: 'g1', accountIds: ['acc-b'], sessionIds: ['sess-b'] })
      expect(rpc).not.toHaveBeenCalled()

      useBotStore.getState().finishReply('bot-b')
      await vi.waitFor(() => {
        expect(rpc).toHaveBeenCalledWith(expect.objectContaining({
          accountId: 'acc-b',
          op: 'getSessionMessages',
          sessionId: 'sess-b'
        }))
        expect(useBotStore.getState().messages['bot-b']?.at(-1)?.text).toBe('external-during-typing')
      })
    } finally {
      changes.dispose()
    }
  })

  it('resets hermesHistoryOffsets when non-overlapping archiveWindow (>500-row gap) does not overlap pre-request messages, and respects empty archive termination', async () => {
    const offsetKey = JSON.stringify(['bot-b', 'acc-b', 'sess-b'])
    const beforeGap = Array.from({ length: 30 }, (_, i) =>
      makeMsg(`hermes_${i + 1}`, `before-${i + 1}`, 1000 + i * 2000)
    )
    useBotStore.setState((s) => ({
      selectedBotId: 'bot-b',
      messages: { ...s.messages, 'bot-b': beforeGap },
      hermesHistoryOffsets: { ...s.hermesHistoryOffsets, [offsetKey]: 650 }
    }))

    // Stage 1 commits recentHistory (hermes_900..901), Stage 2 archiveWindow (hermes_600..901) still has NO overlap with beforeGap (hermes_1..30).
    const rpc = vi.fn((req: { op: string; archiveWindow?: boolean }) => {
      if (req.op === 'getSessionMessages' && req.archiveWindow) {
        return Promise.resolve({
          ok: true,
          data: {
            messages: [
              { id: 'hermes_600', role: 'bot', text: 'archive-600', createdAt: 400_000 },
              { id: 'hermes_900', role: 'bot', text: 'fresh-900', createdAt: 900_000 },
              { id: 'hermes_901', role: 'bot', text: 'fresh-901', createdAt: 902_000 }
            ],
            nextOffset: 500
          }
        })
      }
      if (req.op === 'getSessionMessages') {
        return Promise.resolve({
          ok: true,
          data: {
            messages: [
              { id: 'hermes_900', role: 'bot', text: 'fresh-900', createdAt: 900_000 },
              { id: 'hermes_901', role: 'bot', text: 'fresh-901', createdAt: 902_000 }
            ],
            nextOffset: 30
          }
        })
      }
      return Promise.resolve({ ok: true, data: 'idle' })
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    await useBotStore.getState().refreshHermesChat('bot-b', false)
    // keepOlderOffset MUST be false (computed against `before`, not post-stage-1 messages), so offset resets from 650 to 500.
    expect(useBotStore.getState().hermesHistoryOffsets[offsetKey]).toBe(500)
    expect(useBotStore.getState().messages['bot-b']?.at(-1)?.id).toBe('hermes_901')

    // Now test archiveWindow returning empty visible messages with nextOffset: null & hasMore: false (even with total > 0):
    // server has no older pages left, so it should NOT be treated as having more older rows.
    const emptyDoneRpc = vi.fn((req: { op: string; archiveWindow?: boolean }) => {
      if (req.op === 'getSessionMessages' && req.archiveWindow) {
        return Promise.resolve({ ok: true, data: { messages: [], nextOffset: null, hasMore: false, total: 4 } })
      }
      if (req.op === 'getSessionMessages') {
        return Promise.resolve({ ok: true, data: { messages: [], nextOffset: 30 } })
      }
      return Promise.resolve({ ok: true, data: 'idle' })
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc: emptyDoneRpc } } })

    await useBotStore.getState().refreshHermesChat('bot-b', false)
    expect(useBotStore.getState().hermesHistoryOffsets[offsetKey]).toBeNull()
    expect(useBotStore.getState().messages['bot-b']).toEqual([])
  })

  it('migrates pendingHermesModels across draft adoption and falls back to liveBot.activeSessionId during deliver', async () => {
    const { hermesAdapter } = await import('@adapters/hermes/HermesAdapter')
    const { usePrefsStore } = await import('./prefsStore')
    usePrefsStore.setState({
      hermesModelPickerEnabled: true,
      disabledHermesModels: {},
      pendingHermesModels: {},
      pendingHermesReasoning: {}
    })

    // Scenario A: pending model set on draft_* target -> onAccepted('sess-real') migrates and clears cleanly.
    const draftTarget = hermesModelTargetKey('acc-b', 'draft_1')
    const realTarget = hermesModelTargetKey('acc-b', 'sess-real')
    usePrefsStore.getState().setPendingHermesModel(draftTarget, {
      id: 'claude-sonnet-4',
      provider: 'anthropic',
      preferenceKey: 'pref-claude'
    })
    usePrefsStore.getState().setPendingHermesReasoning(draftTarget, 'high')
    useBotStore.setState((s) => ({
      selectedBotId: 'bot-b',
      bots: s.bots.map((b) => (b.id === 'bot-b' ? { ...b, activeSessionId: 'draft_1' } : b)),
      messages: { ...s.messages, 'bot-b': [] }
    }))

    const sendSpy = vi.spyOn(hermesAdapter, 'sendMessage').mockImplementationOnce(async (msg) => {
      msg.onAccepted?.('sess-real')
      return { messageId: 'm-1', acceptedAt: Date.now(), sessionId: 'sess-real' }
    })
    try {
      await useBotStore.getState().sendMessage('bot-b', 'hello draft')
      expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({
        dashboardModel: { id: 'claude-sonnet-4', provider: 'anthropic' },
        dashboardReasoningEffort: 'high'
      }))
      expect(usePrefsStore.getState().pendingHermesModels[draftTarget]).toBeUndefined()
      expect(usePrefsStore.getState().pendingHermesModels[realTarget]).toBeUndefined()
      expect(usePrefsStore.getState().pendingHermesReasoning[draftTarget]).toBeUndefined()
      expect(usePrefsStore.getState().pendingHermesReasoning[realTarget]).toBeUndefined()

      // Scenario B: queued send was created while activeSessionId was undefined, then main session 'sess-discovered'
      // was adopted and pending model lives under 'sess-discovered' -> deliver must pick it up and clear it onAccepted.
      const firstGate = deferred<{ messageId: string; acceptedAt: number; sessionId?: string }>()
      const discoveredTarget = hermesModelTargetKey('acc-b', 'sess-discovered')
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot-b' ? { ...b, activeSessionId: undefined } : b)),
        messages: { ...s.messages, 'bot-b': [] }
      }))
      sendSpy.mockReset()
      sendSpy
        .mockImplementationOnce(() => firstGate.promise)
        .mockImplementationOnce(async (msg) => {
          msg.onAccepted?.('sess-discovered')
          return { messageId: 'm-3', acceptedAt: Date.now(), sessionId: 'sess-discovered' }
        })

      const firstSend = useBotStore.getState().sendMessage('bot-b', 'first turn')
      const queuedSend = useBotStore.getState().sendMessage('bot-b', 'second turn', undefined, false, 'queue')
      // Simulate concurrent main session discovery updating liveBot.activeSessionId and storing preset on discovered target.
      useBotStore.setState((s) => ({
        bots: s.bots.map((b) => (b.id === 'bot-b' ? { ...b, activeSessionId: 'sess-discovered' } : b))
      }))
      usePrefsStore.getState().setPendingHermesModel(discoveredTarget, {
        id: 'gpt-5',
        provider: 'openai',
        preferenceKey: 'pref-gpt5'
      })
      firstGate.resolve({ messageId: 'm-2', acceptedAt: Date.now(), sessionId: 'sess-discovered' })
      await Promise.all([firstSend, queuedSend])

      expect(sendSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({
        dashboardModel: { id: 'gpt-5', provider: 'openai' }
      }))
      expect(usePrefsStore.getState().pendingHermesModels[discoveredTarget]).toBeUndefined()
    } finally {
      sendSpy.mockRestore()
    }
  })
})
