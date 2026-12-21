import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import {
  isBotTranscriptBehindPreview,
  isBotTranscriptMissingUnreadReply
} from '@/store/botStoreHermesSessions'
import { mergeHydratedMessages } from '@/store/historyNormalizers'
import { SYNC_FAILED_TEXT } from '@/store/botStoreTypes'
import { hermesConversationScope, usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { MessageBubble } from './MessageBubble'
import { RelayRoundCard } from './RelayRoundCard'
import { buildTranscriptRows, computeHiddenCount, MessageList } from './MessageList'

vi.mock('@/components/layout/AppShell', () => ({ PANE_RESIZE_EVENT: 'test-pane-resize' }))

const reactHookOverrides = vi.hoisted(() => ({
  active: null as null | {
    useState: typeof React.useState
    useRef: typeof React.useRef
    useCallback: typeof React.useCallback
    useMemo: typeof React.useMemo
    useId: typeof React.useId
    useEffect: typeof React.useEffect
    useLayoutEffect: typeof React.useLayoutEffect
  }
}))

vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof React>()
  const useSyncExternalStore: typeof react.useSyncExternalStore = (_, snapshot) => snapshot()
  const wrap = <K extends keyof NonNullable<typeof reactHookOverrides.active>>(name: K) =>
    ((...args: unknown[]) => {
      const fn = reactHookOverrides.active?.[name] ?? react[name]
      return (fn as (...a: unknown[]) => unknown)(...args)
    }) as (typeof react)[K]

  const patched = {
    ...react,
    useSyncExternalStore,
    useState: wrap('useState'),
    useRef: wrap('useRef'),
    useCallback: wrap('useCallback'),
    useMemo: wrap('useMemo'),
    useId: wrap('useId'),
    useEffect: wrap('useEffect'),
    useLayoutEffect: wrap('useLayoutEffect')
  }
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

vi.mock('@/store/hermesSessionActivity', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/hermesSessionActivity')>()
  const current = real.useHermesSessionActivity.getState
  return {
    ...real,
    useHermesSessionActivity: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.useHermesSessionActivity
    )
  }
})

vi.mock('@/store/hermesApprovalNotices', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/hermesApprovalNotices')>()
  const current = real.useHermesApprovalNotices.getState
  return {
    ...real,
    useHermesApprovalNotices: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.useHermesApprovalNotices
    )
  }
})

vi.mock('@/store/prefsStore', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/prefsStore')>()
  const current = real.usePrefsStore.getState
  return {
    ...real,
    usePrefsStore: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.usePrefsStore
    )
  }
})

vi.mock('@/store/hermesClarifyRecords', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/hermesClarifyRecords')>()
  const current = real.useHermesClarifyRecords.getState
  return {
    ...real,
    useHermesClarifyRecords: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.useHermesClarifyRecords
    )
  }
})

const sampleBot: Bot = {
  id: 'bot-relay',
  name: '助手C',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g-study',
  accountIds: ['acc-1'],
  activeAccountId: 'acc-1',
  activeSessionId: 'sess-1',
  hermesFace: {
    profile: 'english',
    title: '助手C',
    group: 'gw',
    shape: 'blob',
    color: 'green',
    animated: false
  },
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

const sampleAccount: BotAccount = {
  id: 'acc-1',
  platformId: 'hermes',
  displayName: '助手C',
  handle: 'english',
  status: 'online'
}

function makeRelayMsg(id: string, createdAt: number, other = '助手B', direction: 'received' | 'sent' = 'received'): ChatMessage {
  return {
    id,
    botId: sampleBot.id,
    accountId: sampleBot.activeAccountId,
    role: 'bot',
    text: `Reply ${id}`,
    createdAt,
    relayRound: {
      direction,
      other,
      question: `Ask ${id}`,
      answer: `Reply ${id}`,
      at: createdAt
    }
  }
}

function renderTranscriptWithMarkRead(
  bot: Bot,
  messages: ChatMessage[],
  opts: {
    viewportRect?: { top: number; bottom: number }
    rowRects?: Record<string, { top: number; bottom: number }>
    documentHidden?: boolean
    documentHasFocus?: boolean
  } = {}
) {
  const layoutEffects: Array<() => void | (() => void)> = []
  const refs: Array<{ current: unknown }> = []
  let refCursor = 0
  let stateCursor = 0
  const stateValues: unknown[] = []
  const rafQueue: Array<() => void> = []

  reactHookOverrides.active = {
    useState: (<T,>(initial: T | (() => T)) => {
      const idx = stateCursor++
      if (!(idx in stateValues)) {
        stateValues[idx] = typeof initial === 'function' ? (initial as () => T)() : initial
      }
      return [stateValues[idx] as T, () => {}] as [T, React.Dispatch<React.SetStateAction<T>>]
    }) as typeof React.useState,
    useRef: (<T,>(initial: T) => {
      const idx = refCursor++
      if (!refs[idx]) refs[idx] = { current: initial }
      return refs[idx] as React.MutableRefObject<T>
    }) as typeof React.useRef,
    useCallback: (<T extends Function>(fn: T) => fn) as typeof React.useCallback,
    useMemo: (<T,>(fn: () => T) => fn()) as typeof React.useMemo,
    useId: () => 'test-id',
    useEffect: () => {},
    useLayoutEffect: (fn) => { layoutEffects.push(fn) }
  }

  const viewportRect = opts.viewportRect ?? { top: 0, bottom: 600 }
  const rowRects = opts.rowRects ?? {}

  vi.stubGlobal('CSS', { escape: (value: string) => value })
  vi.stubGlobal('document', {
    hidden: opts.documentHidden ?? false,
    hasFocus: () => opts.documentHasFocus ?? true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  })
  vi.stubGlobal('window', {
    ...(globalThis.window ?? {}),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
    electron: (globalThis.window as { electron?: unknown } | undefined)?.electron
  })
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
    rafQueue.push(cb)
    return rafQueue.length
  })
  vi.stubGlobal('cancelAnimationFrame', vi.fn())

  const listEl = (MessageList as unknown as { type: (p: unknown) => React.ReactElement<{ children?: unknown }> }).type({
    bot,
    messages,
    accounts: [sampleAccount],
    typing: false,
    restoreWaiting: false
  })
  const transcriptEl = listEl.props.children as React.ReactElement<{ children?: unknown }>
  const rendered = (transcriptEl.type as (p: unknown) => React.ReactElement)(transcriptEl.props)

  // Collect rendered <li data-message-id="..."> ids from the React tree
  const renderedLiIds: string[] = []
  const bubbles: ChatMessage[] = []
  const cards: React.ComponentProps<typeof RelayRoundCard>['rounds'][] = []
  const walk = (node: unknown) => {
    if (!node) return
    if (Array.isArray(node)) {
      for (const child of node) walk(child)
      return
    }
    if (React.isValidElement<Record<string, unknown>>(node)) {
      if (node.type === 'li' && typeof node.props['data-message-id'] === 'string') {
        renderedLiIds.push(node.props['data-message-id'])
      }
      if (node.type === MessageBubble) bubbles.push(node.props.message as ChatMessage)
      if (node.type === RelayRoundCard) cards.push(node.props.rounds as React.ComponentProps<typeof RelayRoundCard>['rounds'])
      walk(node.props.children)
    }
  }
  walk(rendered)

  // Attach mock DOM elements to scrollRef and transcriptRef (the first two null refs in Transcript)
  const mockScrollView = {
    scrollHeight: 600,
    scrollTop: 0,
    clientHeight: 600,
    clientWidth: 800,
    getBoundingClientRect: () => ({ ...viewportRect, left: 0, right: 800, width: 800, height: viewportRect.bottom - viewportRect.top })
  }
  const mockTranscript = {
    querySelector: (selector: string) => {
      const match = /^\[data-message-id="(.+)"\]$/.exec(selector)
      const id = match?.[1]
      if (!id || !renderedLiIds.includes(id)) return null
      const rect = rowRects[id] ?? { top: 200, bottom: 260 }
      return {
        getBoundingClientRect: () => ({ ...rect, left: 0, right: 800, width: 800, height: rect.bottom - rect.top })
      }
    },
    querySelectorAll: () => []
  }

  // Assign scrollRef (refs[0]) and transcriptRef (refs[1])
  const scrollRefObj = refs.find((r) => r.current === null)
  if (scrollRefObj) scrollRefObj.current = mockScrollView
  const transcriptRefObj = refs.find((r) => r.current === null)
  if (transcriptRefObj) transcriptRefObj.current = mockTranscript

  // Run layout effects and flush two nested requestAnimationFrame waves
  for (const effect of layoutEffects) effect()
  while (rafQueue.length) {
    const fn = rafQueue.shift()!
    fn()
  }

  return { renderedLiIds, bubbles, cards }
}

describe('unread relay row clearing and behind-unread refresh', () => {
  beforeEach(() => {
    usePrefsStore.setState({ hiddenHermesMessages: {} })
  })

  afterEach(() => {
    reactHookOverrides.active = null
    vi.unstubAllGlobals()
  })

  it('groups consecutive same-peer relay rounds into a single transcript row and keeps distinct runs separate', () => {
    const msgs: ChatMessage[] = [
      { id: 'u1', botId: sampleBot.id, accountId: 'acc-1', role: 'user', text: 'hi', createdAt: 100 },
      makeRelayMsg('r1', 200, '助手B', 'received'),
      makeRelayMsg('r2', 300, '助手B', 'received'),
      makeRelayMsg('r3', 400, '助手B', 'received'),
      makeRelayMsg('r4', 500, '助手D', 'received'),
      makeRelayMsg('r5', 600, '助手D', 'sent'),
      { id: 'b1', botId: sampleBot.id, accountId: 'acc-1', role: 'bot', text: 'normal', createdAt: 700 }
    ]
    const rows = buildTranscriptRows(msgs)
    expect(rows).toHaveLength(5)
    expect(rows[0]).toMatchObject({ message: msgs[0], tailMessage: msgs[0] })
    expect(rows[1]!.message.id).toBe('r1')
    expect(rows[1]!.tailMessage.id).toBe('r3')
    expect(rows[1]!.messages.map(m => m.id)).toEqual(['r1', 'r2', 'r3'])
    expect(rows[1]!.relayRounds).toHaveLength(3)
    expect(rows[2]!.message.id).toBe('r4')
    expect(rows[2]!.relayRounds).toHaveLength(1)
    expect(rows[3]!.message.id).toBe('r5')
    expect(rows[3]!.relayRounds).toHaveLength(1)
    expect(rows[4]!.message.id).toBe('b1')
    expect(rows[4]!.relayRounds).toBeUndefined()
  })

  it('keeps three user-facing replies in order when history adds a single three-round sent relay card', () => {
    const replies = [1, 2, 3].map(i => ({
      ...makeRelayMsg(`hermes_${i}`, i * 1000, 'peer', 'sent'), text: `Report ${i}`
    }))
    const live = replies.map(message => ({ ...message, relayRound: undefined }))
    const merged = mergeHydratedMessages(live, replies, live, true, true)
    const { renderedLiIds, bubbles, cards } = renderTranscriptWithMarkRead(sampleBot, merged)
    expect(cards).toEqual([replies.map(message => message.relayRound)])
    expect(bubbles.map(message => message.text)).toEqual(['Report 1', 'Report 2', 'Report 3'])
    expect(renderedLiIds).toEqual(replies.map(message => message.id))
    expect(bubbles.every((message, i) => message === merged[i])).toBe(true)
  })

  it('does not mark a separate reply read when only its relay summary is visible', () => {
    const scope = hermesConversationScope(sampleBot)
    const msgs = [
      { ...makeRelayMsg('hermes_61', 1000, 'peer', 'sent'), text: 'First report' },
      { ...makeRelayMsg('hermes_62', 2000, 'peer', 'sent'), text: 'Last report', renderKey: 'live_62' }
    ]
    useBotStore.setState({
      bots: [sampleBot], accounts: { 'acc-1': sampleAccount }, selectedBotId: sampleBot.id, settingsOpen: false,
      messages: { [sampleBot.id]: msgs }, hermesReplies: { [scope]: { id: 'live_62', unread: true } }
    })
    renderTranscriptWithMarkRead(sampleBot, msgs, { rowRects: { hermes_62: { top: 700, bottom: 760 } } })
    expect(useBotStore.getState().hermesReplies[scope]?.unread).toBe(true)
    renderTranscriptWithMarkRead(sampleBot, msgs)
    expect(useBotStore.getState().hermesReplies[scope]?.unread).toBe(false)
  })

  it('preserves media and local attachments without expanding the received bot-only answer', () => {
    const media: ChatMessage['media'] = [{ kind: 'image', path: 'chart.png' }]
    const attachments = [{ id: 'f1', name: 'notes.txt', mimeType: 'text/plain', size: 12 }]
    const sent = { ...makeRelayMsg('hermes_71', 1000, 'peer', 'sent'), text: '', media }
    const file = { ...makeRelayMsg('hermes_72', 2000, 'peer', 'sent'), text: '', attachments }
    const received = [makeRelayMsg('hermes_73', 3000), { ...makeRelayMsg('hermes_74', 4000), media }]
    const { cards, bubbles, renderedLiIds } = renderTranscriptWithMarkRead(sampleBot, [sent, file, ...received])
    expect(cards).toEqual([[sent.relayRound, file.relayRound], received.map(message => message.relayRound)])
    expect(bubbles).toEqual([sent, file, { ...received[1], text: '' }])
    expect(renderedLiIds).toEqual(['hermes_71', 'hermes_72', 'hermes_73', 'hermes_74'])
    expect(received[1]?.text).toBe('Reply hermes_74')
  })

  it('collapses 18 consecutive relay rounds into one row and marks the tail reply read end-to-end through useChatWindow', () => {
    const scope = hermesConversationScope(sampleBot)
    const rpc = vi.fn(async () => ({ ok: true }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const msgs = Array.from({ length: 18 }, (_, i) => makeRelayMsg(`hermes_${100 + i}`, 1000 + i * 1000))
    const rows = buildTranscriptRows(msgs)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.message.id).toBe('hermes_100')
    expect(rows[0]!.tailMessage.id).toBe('hermes_117')
    expect(rows[0]!.relayRounds).toHaveLength(18)

    useBotStore.setState({
      bots: [sampleBot],
      accounts: { 'acc-1': sampleAccount },
      selectedBotId: sampleBot.id,
      settingsOpen: false,
      messages: { [sampleBot.id]: msgs },
      hermesReplies: {
        [scope]: { id: 'hermes_117', historyId: 'hermes_117', historyAt: 18_000, unread: true, gateway: true }
      }
    })
    const { renderedLiIds } = renderTranscriptWithMarkRead(sampleBot, msgs)
    expect(renderedLiIds).toEqual(['hermes_100'])
    expect(useBotStore.getState().hermesReplies[scope]?.unread).toBe(false)
    expect(rpc).toHaveBeenCalledWith({
      accountId: sampleBot.activeAccountId,
      op: 'markSessionRead',
      sessionId: sampleBot.activeSessionId,
      replyId: 'hermes_117'
    })
  })

  it('marks an unread reply read when it is collapsed into a multi-round RelayRoundCard row', () => {
    const scope = hermesConversationScope(sampleBot)
    const rpc = vi.fn(async () => ({ ok: true }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const msgs = [
      makeRelayMsg('hermes_101', 1000),
      makeRelayMsg('hermes_102', 2000),
      makeRelayMsg('hermes_103', 3000)
    ]
    useBotStore.setState({
      bots: [sampleBot],
      accounts: { 'acc-1': sampleAccount },
      selectedBotId: sampleBot.id,
      settingsOpen: false,
      messages: { [sampleBot.id]: msgs },
      hermesReplies: {
        [scope]: { id: 'hermes_103', historyId: 'hermes_103', historyAt: 3000, unread: true, gateway: true }
      }
    })

    const { renderedLiIds } = renderTranscriptWithMarkRead(sampleBot, msgs)
    expect(renderedLiIds).toEqual(['hermes_101'])
    expect(useBotStore.getState().hermesReplies[scope]?.unread).toBe(false)
    expect(rpc).toHaveBeenCalledWith({
      accountId: sampleBot.activeAccountId,
      op: 'markSessionRead',
      sessionId: sampleBot.activeSessionId,
      replyId: 'hermes_103'
    })
  })

  it('does not mark a collapsed relay unread reply read while its RelayRoundCard row is scrolled off-screen', () => {
    const scope = hermesConversationScope(sampleBot)
    const msgs = [
      makeRelayMsg('hermes_101', 1000),
      makeRelayMsg('hermes_102', 2000)
    ]
    useBotStore.setState({
      bots: [sampleBot],
      accounts: { 'acc-1': sampleAccount },
      selectedBotId: sampleBot.id,
      settingsOpen: false,
      messages: { [sampleBot.id]: msgs },
      hermesReplies: {
        [scope]: { id: 'hermes_102', historyId: 'hermes_102', historyAt: 2000, unread: true, gateway: true }
      }
    })

    renderTranscriptWithMarkRead(sampleBot, msgs, {
      viewportRect: { top: 0, bottom: 500 },
      rowRects: { hermes_101: { top: 700, bottom: 760 } }
    })
    expect(useBotStore.getState().hermesReplies[scope]?.unread).toBe(true)
  })

  it('marks an unread reply read when its message adopted a gateway id and kept the unread id in renderKey', () => {
    const scope = hermesConversationScope(sampleBot)
    const msgs: ChatMessage[] = [{
      id: 'hermes_500',
      renderKey: 'live_abc',
      botId: sampleBot.id,
      accountId: 'acc-1',
      role: 'bot',
      text: 'Adopted reply',
      createdAt: 5000
    }]
    useBotStore.setState({
      bots: [sampleBot],
      accounts: { 'acc-1': sampleAccount },
      selectedBotId: sampleBot.id,
      settingsOpen: false,
      messages: { [sampleBot.id]: msgs },
      hermesReplies: {
        [scope]: { id: 'live_abc', unread: true }
      }
    })

    renderTranscriptWithMarkRead(sampleBot, msgs)
    expect(useBotStore.getState().hermesReplies[scope]?.unread).toBe(false)
  })

  it('clears an unread reply that the user has locally hidden in the active conversation', () => {
    const scope = hermesConversationScope(sampleBot)
    const msgs: ChatMessage[] = [{
      id: 'hermes_600',
      botId: sampleBot.id,
      accountId: 'acc-1',
      role: 'bot',
      text: 'Hidden reply',
      createdAt: 6000
    }]
    usePrefsStore.setState({ hiddenHermesMessages: { [scope]: ['hermes_600'] } })
    useBotStore.setState({
      bots: [sampleBot],
      accounts: { 'acc-1': sampleAccount },
      selectedBotId: sampleBot.id,
      settingsOpen: false,
      messages: { [sampleBot.id]: msgs },
      hermesReplies: {
        [scope]: { id: 'hermes_600', historyId: 'hermes_600', historyAt: 6000, unread: true, gateway: true }
      }
    })

    renderTranscriptWithMarkRead(sampleBot, msgs)
    expect(useBotStore.getState().hermesReplies[scope]?.unread).toBe(false)
  })

  it('treats transcript as behind when an unread reply id is missing even when preview has not updated yet', () => {
    const scope = hermesConversationScope(sampleBot)
    const botWithUnchangedPreview: Bot = {
      ...sampleBot,
      hermesPreview: { sessionId: 'sess-1', text: 'Old reply', createdAt: 10_000 }
    }
    const botWithSameSecNewPreview: Bot = {
      ...sampleBot,
      hermesPreview: { sessionId: 'sess-1', text: 'New reply', createdAt: 10_500 }
    }
    const staleMessages: ChatMessage[] = [
      { id: 'hermes_10', botId: sampleBot.id, accountId: 'acc-1', role: 'bot', text: 'Old reply', createdAt: 10_000 }
    ]
    const replies = { [scope]: { id: 'hermes_11', unread: true } }

    // Without hermesReplies and with matching preview, transcript is not considered behind.
    expect(isBotTranscriptBehindPreview(botWithUnchangedPreview, staleMessages)).toBe(false)
    // A fresher preview within 1s is now detected directly without waiting for hermesReplies.
    expect(isBotTranscriptBehindPreview(botWithSameSecNewPreview, staleMessages)).toBe(true)
    // With hermesReplies containing missing unread id, transcript MUST refresh even if preview has not changed.
    expect(isBotTranscriptMissingUnreadReply(botWithUnchangedPreview, staleMessages, replies)).toBe(true)
    expect(isBotTranscriptBehindPreview(botWithUnchangedPreview, staleMessages, replies)).toBe(true)

    // Once the unread reply is in the transcript, no redundant refresh is needed.
    const upToDate: ChatMessage[] = [
      ...staleMessages,
      { id: 'hermes_11', botId: sampleBot.id, accountId: 'acc-1', role: 'bot', text: 'New reply', createdAt: 10_500 }
    ]
    expect(isBotTranscriptMissingUnreadReply(botWithSameSecNewPreview, upToDate, replies)).toBe(false)
    expect(isBotTranscriptBehindPreview(botWithSameSecNewPreview, upToDate, replies)).toBe(false)
  })

  it('snaps hiddenCount back across a split relay run so long consecutive rounds stay intact', () => {
    const prefix: ChatMessage[] = Array.from({ length: 5 }, (_, i) => ({
      id: `u_${i}`,
      botId: sampleBot.id,
      accountId: 'acc-1',
      role: 'user',
      text: `msg ${i}`,
      createdAt: 100 + i
    }))
    const relayRun = Array.from({ length: 30 }, (_, i) => makeRelayMsg(`hermes_${i}`, 1000 + i * 10))
    const all = [...prefix, ...relayRun]
    // Raw cutoff would be 35 - 24 = 11 (splitting the 30-round run); must snap back to 5.
    expect(computeHiddenCount(all, 24, 0, false)).toBe(5)
    expect(buildTranscriptRows(all.slice(computeHiddenCount(all, 24, 0, false)))).toHaveLength(1)
    expect(buildTranscriptRows(all.slice(computeHiddenCount(all, 24, 0, false)))[0]!.relayRounds).toHaveLength(30)
    // In around mode, hiddenCount is always 0.
    expect(computeHiddenCount(all, 24, 0, true)).toBe(0)
    // When cutoff lands on a normal message boundary, do not pull earlier messages in.
    const normalTail: ChatMessage[] = Array.from({ length: 24 }, (_, i) => ({
      id: `b_${i}`,
      botId: sampleBot.id,
      accountId: 'acc-1',
      role: 'bot',
      text: `tail ${i}`,
      createdAt: 5000 + i
    }))
    expect(computeHiddenCount([...prefix, ...normalTail], 24, 0, false)).toBe(5)
  })

  it('reveals earlier messages immediately after computeHiddenCount snaps across a 150-round relay run', () => {
    const earlier: ChatMessage[] = Array.from({ length: 50 }, (_, i) => ({
      id: `old_${i}`,
      botId: sampleBot.id,
      accountId: 'acc-1',
      role: 'user',
      text: `old ${i}`,
      createdAt: 100 + i
    }))
    const longRelay = Array.from({ length: 150 }, (_, i) => makeRelayMsg(`hermes_${i}`, 2000 + i * 10))
    const all = [...earlier, ...longRelay]
    const initialHidden = computeHiddenCount(all, 24, 0, false)
    expect(initialHidden).toBe(50)
    const snappedVisible = all.length - initialHidden
    expect(snappedVisible).toBe(150)
    // Next paging step anchored to snappedVisible reveals all 50 earlier messages on first click (WINDOW_SIZE = 80).
    const nextVisibleCount = Math.max(24, snappedVisible) + 80
    expect(computeHiddenCount(all, nextVisibleCount, 0, false)).toBe(0)
  })

  it('keeps the 30 fresh messages and avoids SYNC_FAILED_TEXT when non-overlapping archiveWindow times out', async () => {
    const staleBefore: ChatMessage[] = Array.from({ length: 30 }, (_, i) => ({
      id: `hermes_${i + 1}`,
      botId: sampleBot.id,
      accountId: 'acc-1',
      role: 'bot',
      text: `old ${i}`,
      createdAt: 1000 + i * 1000
    }))
    const freshRecent = Array.from({ length: 30 }, (_, i) => ({
      id: `hermes_${100 + i}`,
      role: 'assistant' as const,
      text: `fresh ${i}`,
      createdAt: 500_000 + i * 1000
    }))
    const rpc = vi.fn(async (req: { op: string; archiveWindow?: boolean }) => {
      if (req.op === 'getSessionMessages' && req.archiveWindow) {
        return { ok: false, status: 408, message: '等待 Hermes Dashboard 响应超时，请重试' }
      }
      if (req.op === 'getSessionMessages') {
        return { ok: true, data: { messages: freshRecent, nextOffset: 30, lastReadAt: 999_999 } }
      }
      return { ok: true, data: 'idle' }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({
      bots: [sampleBot],
      accounts: { 'acc-1': sampleAccount },
      selectedBotId: sampleBot.id,
      messages: { [sampleBot.id]: staleBefore },
      chatActionErrors: { [sampleBot.id]: SYNC_FAILED_TEXT },
      hermesReplies: {}
    })

    await useBotStore.getState().refreshHermesChat(sampleBot.id, false, false, { userInitiated: true })
    const state = useBotStore.getState()
    expect(state.messages[sampleBot.id]?.some(m => m.id === 'hermes_129')).toBe(true)
    expect(state.chatActionErrors[sampleBot.id]).toBeUndefined()
  })

  it('clears stale SYNC_FAILED_TEXT immediately when user clicks retry so error and sync pill never overlap', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const rpc = vi.fn(async () => {
      await gate
      return { ok: true, data: { messages: [{ id: 'hermes_1', role: 'assistant', text: 'ok', createdAt: 1000 }], nextOffset: null } }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({
      bots: [sampleBot],
      accounts: { 'acc-1': sampleAccount },
      selectedBotId: sampleBot.id,
      messages: { [sampleBot.id]: [] },
      chatActionErrors: { [sampleBot.id]: SYNC_FAILED_TEXT }
    })

    const inflight = useBotStore.getState().refreshHermesChat(sampleBot.id, false, false, { userInitiated: true })
    expect(useBotStore.getState().chatActionErrors[sampleBot.id]).toBeUndefined()
    release()
    await inflight
  })

  it('triggers refreshHermesChat on selectBot when an unread reply is missing from local messages', async () => {
    const scope = hermesConversationScope(sampleBot)
    const botWithSameSecPreview: Bot = {
      ...sampleBot,
      hermesPreview: { sessionId: 'sess-1', text: 'New reply', createdAt: 10_200 }
    }
    const staleMessages: ChatMessage[] = [
      { id: 'hermes_10', botId: sampleBot.id, accountId: 'acc-1', role: 'bot', text: 'Old reply', createdAt: 10_000 }
    ]
    const rpc = vi.fn(async (req: { op: string }) => {
      if (req.op === 'getSessionMessages') {
        return {
          ok: true,
          data: {
            messages: [
              { id: 'hermes_10', role: 'assistant', text: 'Old reply', createdAt: 10_000 },
              { id: 'hermes_11', role: 'assistant', text: 'New reply', createdAt: 10_200 }
            ],
            lastReadAt: 0
          }
        }
      }
      return { ok: true, data: 'idle' }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({
      bots: [botWithSameSecPreview],
      accounts: { 'acc-1': sampleAccount },
      selectedBotId: null,
      messages: { [sampleBot.id]: staleMessages },
      hermesReplies: { [scope]: { id: 'hermes_11', historyId: 'hermes_11', historyAt: 10_200, unread: true, gateway: true } }
    })

    useBotStore.getState().selectBot(sampleBot.id)
    await vi.waitFor(() => {
      expect(rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'getSessionMessages', sessionId: 'sess-1' }))
    })
    await vi.waitFor(() => {
      expect(useBotStore.getState().messages[sampleBot.id]?.some(m => m.id === 'hermes_11')).toBe(true)
    })
  })
})
