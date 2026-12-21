import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { flushWorkspacePersistence, useBotStore } from './botStore'
import { mergePersistedWorkspace, partializeWorkspace } from './botStorePersistence'
import { PERSISTED_MESSAGES_PER_BOT } from './delivery'

const acc = (id: string): BotAccount => ({
  id,
  platformId: 'hermes',
  displayName: id,
  handle: 'http://127.0.0.1:8642',
  status: 'online'
})

const makeBot = (id: string, accountId: string, sessionId = 's1'): Bot => ({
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
  }
})

const msg = (id: string, createdAt: number): ChatMessage => ({
  id,
  botId: 'b1',
  accountId: 'acc1',
  role: 'user',
  text: id,
  createdAt,
  delivery: 'sent'
})

describe('persistence and storage performance optimizations', () => {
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
      hermesHistoryOffsets: {},
      hermesHistoryBackfilled: {},
      typing: {},
      activity: {},
      deletedHermesSessions: new Map(),
      selectedBotId: null
    })
  })

  afterEach(() => {
    flushWorkspacePersistence()
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('triggers 0 localStorage.setItem or 400-message JSON.stringify rewrites when loadEarlierHermesChat prepends older messages beyond the persisted window', async () => {
    vi.useFakeTimers()
    const disk = new Map<string, string>()
    const setItemSpy = vi.fn((k: string, v: string) => { disk.set(k, v) })
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => disk.get(k) ?? null,
      setItem: setItemSpy,
      removeItem: (k: string) => disk.delete(k)
    })

    const b1 = makeBot('b1', 'acc1', 's1')
    const initial = Array.from({ length: PERSISTED_MESSAGES_PER_BOT }, (_, i) =>
      msg(`hermes_${i + 100}`, (i + 100) * 1000)
    )
    const offsetKey = JSON.stringify(['b1', 'acc1', 's1'])
    useBotStore.setState({
      bots: [b1],
      accounts: { acc1: acc('acc1') },
      messages: { b1: initial },
      hermesHistoryOffsets: { [offsetKey]: 100 }
    })
    flushWorkspacePersistence()
    expect(setItemSpy).toHaveBeenCalled()

    setItemSpy.mockClear()
    const stringifySpy = vi.spyOn(JSON, 'stringify')

    const olderRows = Array.from({ length: 20 }, (_, i) => ({
      id: `hermes_${i + 80}`,
      role: 'user' as const,
      text: `old-${i}`,
      createdAt: (i + 80) * 1000
    }))
    vi.stubGlobal('window', {
      localStorage,
      electron: {
        hermes: {
          rpc: vi.fn().mockResolvedValue({
            ok: true,
            data: {
              messages: [
                ...olderRows,
                { id: 'hermes_100', role: 'user', text: 'hermes_100', createdAt: 100_000 }
              ],
              nextOffset: 80
            }
          })
        }
      }
    })

    const added = await useBotStore.getState().loadEarlierHermesChat('b1')
    expect(added).toBe(20)
    expect(useBotStore.getState().messages.b1).toHaveLength(PERSISTED_MESSAGES_PER_BOT + 20)

    // Clear calls made for JSON.stringify([botId, accountId, sessionId]) during RPC key lookup, then flush persistence
    stringifySpy.mockClear()
    vi.advanceTimersByTime(500)
    flushWorkspacePersistence()

    expect(setItemSpy).not.toHaveBeenCalled()
    const serialized400 = stringifySpy.mock.calls.some(
      ([arg]) => Array.isArray(arg) && arg.length === PERSISTED_MESSAGES_PER_BOT
    )
    expect(serialized400).toBe(false)
  })

  it('still persists newly loaded earlier messages when total count is below PERSISTED_MESSAGES_PER_BOT', async () => {
    vi.useFakeTimers()
    const disk = new Map<string, string>()
    const setItemSpy = vi.fn((k: string, v: string) => { disk.set(k, v) })
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => disk.get(k) ?? null,
      setItem: setItemSpy,
      removeItem: (k: string) => disk.delete(k)
    })

    const b1 = makeBot('b1', 'acc1', 's1')
    const initial = Array.from({ length: 10 }, (_, i) => msg(`hermes_${i + 20}`, (i + 20) * 1000))
    const offsetKey = JSON.stringify(['b1', 'acc1', 's1'])
    useBotStore.setState({
      bots: [b1],
      accounts: { acc1: acc('acc1') },
      messages: { b1: initial },
      hermesHistoryOffsets: { [offsetKey]: 20 }
    })
    flushWorkspacePersistence()
    setItemSpy.mockClear()

    vi.stubGlobal('window', {
      localStorage,
      electron: {
        hermes: {
          rpc: vi.fn().mockResolvedValue({
            ok: true,
            data: {
              messages: [
                { id: 'hermes_15', role: 'user', text: 'old-15', createdAt: 15_000 },
                { id: 'hermes_20', role: 'user', text: 'hermes_20', createdAt: 20_000 }
              ],
              nextOffset: 15
            }
          })
        }
      }
    })

    const added = await useBotStore.getState().loadEarlierHermesChat('b1')
    expect(added).toBe(1)
    vi.advanceTimersByTime(500)
    flushWorkspacePersistence()
    expect(setItemSpy).toHaveBeenCalled()
  })

  it('skips redundant JSON.stringify and localStorage.setItem in composerDrafts when drafts did not change', async () => {
    vi.useFakeTimers()
    const disk = new Map<string, string>()
    const setItemSpy = vi.fn((k: string, v: string) => { disk.set(k, v) })
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => disk.get(k) ?? null,
      setItem: setItemSpy,
      removeItem: (k: string) => disk.delete(k)
    })
    vi.resetModules()
    try {
      const drafts = await import('@/components/chat/composerDrafts')

      // Clearing an empty scope when nothing is pending must not write
      drafts.saveComposerDraft('empty-scope', '')
      expect(setItemSpy).not.toHaveBeenCalled()

      // Save, flush, then edit and revert back to the exact same value before timer fires
      drafts.saveComposerDraft('s1', 'hello')
      vi.advanceTimersByTime(200)
      expect(setItemSpy).toHaveBeenCalledTimes(1)
      setItemSpy.mockClear()

      drafts.saveComposerDraft('s1', 'hello!')
      drafts.saveComposerDraft('s1', 'hello')
      vi.advanceTimersByTime(200)
      expect(setItemSpy).not.toHaveBeenCalled()

      // Flushing via empty scope when pending changes exist still persists
      drafts.saveComposerDraft('s2', 'draft-two')
      drafts.saveComposerDraft('flush', '')
      expect(setItemSpy).toHaveBeenCalledTimes(1)
    } finally {
      vi.resetModules()
    }
  })

  it('caches hermes-bot.info.sections across Section mounts and invalidates on storage event', async () => {
    const disk = new Map<string, string>([
      ['hermes-bot.info.sections', JSON.stringify({ Alpha: false, Beta: true })]
    ])
    const getItemSpy = vi.fn((k: string) => disk.get(k) ?? null)
    const setItemSpy = vi.fn((k: string, v: string) => { disk.set(k, v) })
    const listeners = new Map<string, Set<(e: { key: string | null }) => void>>()
    vi.stubGlobal('localStorage', {
      getItem: getItemSpy,
      setItem: setItemSpy,
      removeItem: (k: string) => disk.delete(k)
    })
    vi.stubGlobal('window', {
      addEventListener: (type: string, fn: (e: { key: string | null }) => void) => {
        let set = listeners.get(type)
        if (!set) { set = new Set(); listeners.set(type, set) }
        set.add(fn)
      }
    })
    vi.resetModules()
    try {
      const { Section } = await import('@/components/info/Section')
      renderToStaticMarkup(createElement('div', null,
        createElement(Section, { title: 'Alpha', children: 'a' }),
        createElement(Section, { title: 'Beta', children: 'b' }),
        createElement(Section, { title: 'Gamma', children: 'c' })
      ))
      expect(getItemSpy).toHaveBeenCalledTimes(1)

      // External storage update invalidates the in-memory cache
      disk.set('hermes-bot.info.sections', JSON.stringify({ Alpha: true }))
      for (const fn of listeners.get('storage') ?? []) fn({ key: 'hermes-bot.info.sections' })
      const html = renderToStaticMarkup(createElement(Section, { title: 'Alpha', children: 'a-open' }))
      expect(getItemSpy).toHaveBeenCalledTimes(2)
      expect(html).toContain('aria-expanded="true"')
    } finally {
      vi.resetModules()
    }
  })

  it('triggers 0 localStorage.setItem or 400-message rewrites when loading or paging aroundView, and never persists aroundView or latestDescendant', async () => {
    vi.useFakeTimers()
    const disk = new Map<string, string>()
    const setItemSpy = vi.fn((k: string, v: string) => { disk.set(k, v) })
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => disk.get(k) ?? null,
      setItem: setItemSpy,
      removeItem: (k: string) => disk.delete(k)
    })

    const b1 = makeBot('b1', 'acc1', 's1')
    const initial = Array.from({ length: PERSISTED_MESSAGES_PER_BOT }, (_, i) =>
      msg(`hermes_${i + 100}`, (i + 100) * 1000)
    )
    useBotStore.setState({
      bots: [b1],
      accounts: { acc1: acc('acc1') },
      messages: { b1: initial }
    })
    flushWorkspacePersistence()
    expect(setItemSpy).toHaveBeenCalled()

    setItemSpy.mockClear()
    const stringifySpy = vi.spyOn(JSON, 'stringify')

    const rpc = vi.fn()
      .mockResolvedValueOnce({
        ok: true,
        data: {
          supported: true,
          sessionId: 's1',
          messages: [
            { id: 'hermes_20', role: 'user', text: 'around-20', createdAt: 20_000 },
            { id: 'hermes_21', role: 'assistant', text: 'around-21', createdAt: 21_000 }
          ],
          pagination: { rowId: 20, limit: 60, returned: 2, order: 'oldest', offset: 10, total: 500, hasOlder: true, hasNewer: true }
        }
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          supported: true,
          sessionId: 's1',
          messages: [
            { id: 'hermes_18', role: 'user', text: 'around-18', createdAt: 18_000 },
            { id: 'hermes_19', role: 'assistant', text: 'around-19', createdAt: 19_000 },
            { id: 'hermes_20', role: 'user', text: 'around-20', createdAt: 20_000 }
          ],
          pagination: { rowId: 20, limit: 60, returned: 3, order: 'oldest', offset: 5, total: 500, hasOlder: false, hasNewer: true }
        }
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          supported: true,
          found: true,
          requestedSessionId: 's1',
          sessionId: 's2',
          path: ['s1', 's2'],
          changed: true
        }
      })
    vi.stubGlobal('window', { localStorage, electron: { hermes: { rpc } } })

    await useBotStore.getState().loadHermesAroundMessage?.('b1', 20)
    await useBotStore.getState().pageHermesAroundMessages?.('b1', 'older')
    await useBotStore.getState().checkHermesLatestDescendant?.('b1')

    expect(useBotStore.getState().messages.b1).toBe(initial)
    expect(useBotStore.getState().hermesAroundViews?.b1?.messages.map(m => m.id)).toEqual([
      'hermes_18', 'hermes_19', 'hermes_20', 'hermes_21'
    ])
    expect(useBotStore.getState().hermesLatestDescendants?.b1?.sessionId).toBe('s2')

    const partialized = partializeWorkspace(useBotStore.getState())
    expect('hermesAroundViews' in partialized).toBe(false)
    expect('hermesLatestDescendants' in partialized).toBe(false)

    stringifySpy.mockClear()
    vi.advanceTimersByTime(500)
    flushWorkspacePersistence()

    expect(setItemSpy).not.toHaveBeenCalled()
    expect(stringifySpy.mock.calls.some(([arg]) => Array.isArray(arg) && arg.length === PERSISTED_MESSAGES_PER_BOT)).toBe(false)
  })

  it('migrates legacy unstripped bot-relay messages and previews in mergePersistedWorkspace while dropping @hermes system prompts', () => {
    const b1: Bot = {
      ...makeBot('b1', 'acc1', 's1'),
      hermesPreview: {
        sessionId: 's1',
        text: 'Message from 🤖 Alice (@alice):  relay preview  ',
        createdAt: 5000
      }
    }
    const b2: Bot = {
      ...makeBot('b2', 'acc1', 's2'),
      hermesPreview: {
        sessionId: 's2',
        text: 'Message from 🤖 System (@hermes): internal prompt',
        createdAt: 6000
      }
    }
    const longNormal = 'A'.repeat(2500)
    const persisted = {
      bots: [b1, b2],
      accounts: { acc1: acc('acc1') },
      messages: {
        b1: [
          { id: 'hermes_1', botId: 'b1', accountId: 'acc1', role: 'user' as const, text: 'Message from 🤖 Alice (@alice):  hello  ', createdAt: 1000 },
          { id: 'hermes_2', botId: 'b1', accountId: 'acc1', role: 'user' as const, text: "Message from agent 'Coder':  task done  ", createdAt: 2000 },
          { id: 'hermes_3', botId: 'b1', accountId: 'acc1', role: 'user' as const, text: 'Message from 🤖 System (@hermes): hidden', createdAt: 3000 },
          { id: 'hermes_4', botId: 'b1', accountId: 'acc1', role: 'bot' as const, text: longNormal, createdAt: 4000 }
        ]
      }
    }

    const merged = mergePersistedWorkspace(persisted, useBotStore.getState())
    expect(merged.bots[0]?.hermesPreview).toEqual({
      sessionId: 's1',
      text: 'relay preview',
      createdAt: 5000,
      botAuthor: { name: 'Alice', handle: 'alice', isBot: true }
    })
    expect(merged.bots[1]?.hermesPreview).toEqual({ sessionId: 's2', text: '', createdAt: 0 })
    expect(merged.messages.b1).toEqual([
      expect.objectContaining({ id: 'hermes_1', text: 'hello  ', botAuthor: { name: 'Alice', handle: 'alice', isBot: true } }),
      expect.objectContaining({ id: 'hermes_2', text: 'task done  ', botAuthor: { name: 'Coder', isBot: true } }),
      expect.objectContaining({ id: 'hermes_4', text: longNormal })
    ])
    expect(merged.botLastMessageMeta.b1?.lastUserId).toBeUndefined()
  })
})
