import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Menu, MenuContent } from '@/components/ui/Menu'
import { useGlobalShortcuts } from '@/lib/shortcuts'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { MessageBubble } from './MessageBubble'
import { MessageList } from './MessageList'
import {
  HermesTimelineRail,
  resolveTimelineVisibleMessageId,
  selectStableLocalTimelineEntries,
  type HermesTimelineRailProps,
  type TimelineRailEntry
} from './HermesTimelineRail'

vi.mock('@/components/layout/AppShell', () => ({ PANE_RESIZE_EVENT: 'test-pane-resize' }))
vi.mock('@/store/hermesBackgroundProcesses', () => ({
  useHermesBackgroundProcessCount: vi.fn(() => 0),
  beginBackgroundDetailRead: vi.fn(() => () => true)
}))

type Props = Record<string, any>
type Element = React.ReactElement<Props>
type Effect = { deps?: readonly unknown[]; cleanup?: () => void }

const hookRuntime = vi.hoisted(() => ({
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

vi.mock('react', async importOriginal => {
  const react = await importOriginal<typeof React>()
  const useSyncExternalStore: typeof react.useSyncExternalStore = (_, snapshot) => snapshot()
  const wrap = <K extends keyof NonNullable<typeof hookRuntime.active>>(name: K) =>
    ((...args: unknown[]) => {
      const fn = hookRuntime.active?.[name] ?? react[name]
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

vi.mock('@/store/botStore', async importOriginal => {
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

vi.mock('@/store/hermesSessionDetails', async importOriginal => {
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

vi.mock('@/store/hermesSessionActivity', async importOriginal => {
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

vi.mock('@/store/hermesApprovalNotices', async importOriginal => {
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

vi.mock('@/store/prefsStore', async importOriginal => {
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

vi.mock('@/store/hermesLogin', async importOriginal => {
  const real = await importOriginal<typeof import('@/store/hermesLogin')>()
  return {
    ...real,
    useHermesLoginVersion: (accountId: string) => real.hermesLoginVersion(accountId)
  }
})

vi.mock('@/store/hermesClarifyRecords', async importOriginal => {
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

function createHarness<T>(renderFn: () => T) {
  let cursor = 0
  let idSeq = 0
  const slots: any[] = []
  const pendingEffects: Array<() => void> = []
  const effectSlots = new Set<number>()
  const depsChanged = (prev: readonly unknown[] | undefined, next?: readonly unknown[]) =>
    !prev || !next || prev.length !== next.length || prev.some((v, i) => !Object.is(v, next[i]))

  const hooks: NonNullable<typeof hookRuntime.active> = {
    useState: (<S,>(initial: S | (() => S)) => {
      const i = cursor++
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? (initial as () => S)() : initial
      return [
        slots[i],
        (next: S | ((prev: S) => S)) => {
          slots[i] = typeof next === 'function' ? (next as (prev: S) => S)(slots[i]) : next
        }
      ]
    }) as typeof React.useState,
    useRef: (<V,>(initial: V) => {
      const i = cursor++
      return (slots[i] ??= { current: initial })
    }) as typeof React.useRef,
    useCallback: (<F extends (...args: any[]) => any>(cb: F, deps: readonly unknown[]) => {
      const i = cursor++
      if (depsChanged(slots[i]?.deps, deps)) slots[i] = { deps, value: cb }
      return slots[i].value
    }) as typeof React.useCallback,
    useMemo: (<V,>(factory: () => V, deps: readonly unknown[]) => {
      const i = cursor++
      if (depsChanged(slots[i]?.deps, deps)) slots[i] = { deps, value: factory() }
      return slots[i].value
    }) as typeof React.useMemo,
    useId: () => {
      const i = cursor++
      return (slots[i] ??= `:test-id-${++idSeq}:`)
    },
    useEffect: (cb, deps) => {
      const i = cursor++
      effectSlots.add(i)
      const prev: Effect | undefined = slots[i]
      if (depsChanged(prev?.deps, deps)) {
        pendingEffects.push(() => {
          prev?.cleanup?.()
          const cleanup = cb()
          slots[i] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
        })
      }
    },
    useLayoutEffect: (cb, deps) => {
      const i = cursor++
      effectSlots.add(i)
      const prev: Effect | undefined = slots[i]
      if (depsChanged(prev?.deps, deps)) {
        pendingEffects.push(() => {
          prev?.cleanup?.()
          const cleanup = cb()
          slots[i] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
        })
      }
    }
  }

  return {
    render(options?: { deferEffects?: boolean }): T {
      cursor = 0
      hookRuntime.active = hooks
      try {
        const tree = renderFn()
        if (!options?.deferEffects) {
          const runNow = pendingEffects.splice(0)
          for (const fn of runNow) fn()
        }
        return tree
      } finally {
        hookRuntime.active = null
      }
    },
    flushEffects() {
      hookRuntime.active = hooks
      try {
        const runNow = pendingEffects.splice(0)
        for (const fn of runNow) fn()
      } finally {
        hookRuntime.active = null
      }
    },
    unmount() {
      for (const i of effectSlots) {
        ;(slots[i] as Effect | undefined)?.cleanup?.()
      }
    }
  }
}

function collectElements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(collectElements)
  if (!React.isValidElement<Props>(node)) return []
  return [
    node,
    ...collectElements(node.props.children),
    ...collectElements(node.props.action),
    ...collectElements(node.props.footer)
  ]
}

function extractText(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(extractText).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!React.isValidElement<Props>(node)) return ''
  return extractText(node.props.children) + extractText(node.props.action) + extractText(node.props.footer)
}

function shallowEqualProps(prev: Record<string, unknown>, next: Record<string, unknown>): boolean {
  const prevKeys = Object.keys(prev)
  const nextKeys = Object.keys(next)
  if (prevKeys.length !== nextKeys.length) return false
  for (const key of prevKeys) {
    if (!Object.is(prev[key], next[key])) return false
  }
  return true
}

const sampleAccount: BotAccount = {
  id: 'acc-chat',
  platformId: 'hermes',
  displayName: 'Hermes Chat',
  handle: 'http://127.0.0.1:8642',
  status: 'online'
}

const sampleBot: Bot = {
  id: 'bot-chat',
  name: 'Hermes Chat',
  emoji: '🤖',
  description: '',
  platformId: 'hermes',
  groupId: 'grp-1',
  accountIds: ['acc-chat'],
  activeAccountId: 'acc-chat',
  activeSessionId: 'sess-chat',
  hermesFace: { group: 'gw-1', profile: 'default', title: 'Hermes Chat', shape: 'blob', color: '#4f46e5', animated: false },
  memory: [],
  notes: '',
  createdAt: 1_700_000_000_000,
  unread: 0
}

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'hermes_10',
    botId: sampleBot.id,
    accountId: sampleAccount.id,
    role: 'user',
    text: 'hello',
    createdAt: 1_700_000_000_000,
    delivery: 'sent',
    ...overrides
  }
}

describe('UI-3: inline message edit focus, IME Escape guard, and attachment/media parity', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    hookRuntime.active = null
    usePrefsStore.setState({ hermesTimelineColor: 'neutral' })
    useBotStore.setState({
      bots: [sampleBot],
      accounts: { [sampleAccount.id]: sampleAccount },
      selectedBotId: sampleBot.id,
      messages: { [sampleBot.id]: [] },
      typing: {},
      creatingHermesSessions: {},
      deletedHermesSessions: new Map(),
      hermesAroundViews: {}
    })
  })

  afterEach(() => {
    hookRuntime.active = null
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    delete (globalThis as unknown as { window?: unknown }).window
  })

  it.each(['user', 'bot'] as const)('keeps a %s relay expanded after search focus clears and lets the reader collapse it', role => {
    const Bubble = MessageBubble as unknown as { type: (p: Props) => Element }
    const message = makeMessage({ role, text: '首行摘要\n命中正文', botAuthor: { name: 'Alice', isBot: true } })
    let searchMatch: string | undefined
    const harness = createHarness(() => Bubble.type({ message, searchMatch, isFirstInRun: true, isLastInRun: true }))
    const render = (match?: string) => {
      searchMatch = match
      return collectElements(harness.render())
    }
    const collapsed = (nodes: Element[]) => nodes.some(el => el.props['data-bot-relay-collapsed'] !== undefined)
    expect(collapsed(render())).toBe(true)
    for (let i = 0; i < 2; i++) {
      expect(collapsed(render('命中正文'))).toBe(false)
      // The transcript drops the match immediately after measuring the highlighted range.
      const afterFocus = render()
      expect(collapsed(afterFocus)).toBe(false)
      afterFocus.find(el => el.type === 'button' && extractText(el) === '收起')!.props.onClick()
      expect(collapsed(render())).toBe(true)
    }
    harness.unmount()
  })

  it.each(['rewind', 'queued'])('retains the %s row only while editing and releases it on login change', mode => {
    const Bubble = MessageBubble as unknown as { type: (p: Props) => Element }
    const queued = mode === 'queued'
    const release = vi.fn()
    const retainEditingRow = vi.fn(() => release)
    const begin = vi.fn(() => '旧正文')
    const message = makeMessage({ id: 'hermes_10', renderKey: 'stable', role: 'user',
      text: '旧正文', delivery: queued ? 'queued' : 'sent' })
    const onEditQueued = vi.fn()
    const harness = createHarness(() => Bubble.type({
      message, retainEditingRow, botPlatform: 'hermes', hasHermesFace: true, botActiveSessionId: 'sess-chat',
      canWriteGateway: true, isFirstInRun: true, isLastInRun: true,
      onQueueAction: vi.fn(), onBeginEditQueued: begin, onEditQueued
    }))
    const entry = () => {
      const nodes = collectElements(harness.render())
      return queued ? nodes.find(el => el.props['data-edit-queued-message'])?.props.onClick
        : nodes.find(el => el.props.onSelect && extractText(el).includes('编辑并重发'))?.props.onSelect
    }
    const input = () => collectElements(harness.render()).find(el => el.type === 'textarea')!
    const open = entry()
    open()
    const original = input()
    expect(retainEditingRow).toHaveBeenCalledExactlyOnceWith('stable')
    original.props.onChange({ target: { value: '新正文' } })
    open() // a second event from the same control before React commits
    expect(input().props.value).toBe('新正文')
    expect(entry()).toBeUndefined()
    expect(begin).toHaveBeenCalledTimes(queued ? 1 : 0)
    expect(release).not.toHaveBeenCalled()
    input().props.onKeyDown({ key: 'Escape', nativeEvent: {}, preventDefault: vi.fn() })
    harness.render()
    expect(release).toHaveBeenCalledOnce()
    entry()()
    expect(input().props.value).toBe('旧正文')
    invalidateHermesLogin([message.accountId])
    expect(collectElements(harness.render()).some(el => el.type === 'textarea')).toBe(false)
    expect(release).toHaveBeenCalledTimes(2)
    expect(onEditQueued).not.toHaveBeenCalled()
    harness.unmount()
  })

  it('guards IME composition Escape without discarding edit draft, and exits on normal Escape', () => {
    const Bubble = MessageBubble as unknown as { type: (p: Props) => Element }
    const harness = createHarness(() =>
      Bubble.type({
        message: makeMessage({ id: 'hermes_10', role: 'user', text: '初始文本' }),
        botPlatform: 'hermes',
        hasHermesFace: true,
        botActiveSessionId: 'sess-chat',
        canWriteGateway: true,
        isFirstInRun: true,
        isLastInRun: true
      })
    )

    let tree = harness.render()
    const editItem = collectElements(tree).find(el => typeof el.props.onSelect === 'function' && extractText(el).includes('编辑并重发'))!
    editItem.props.onSelect()
    tree = harness.render()

    const textarea = () => collectElements(tree).find(el => el.type === 'textarea')!
    textarea().props.onChange({ target: { value: '正在拼音输入草稿' } })
    tree = harness.render()

    // IME Escape via nativeEvent.isComposing = true must keep editor and draft
    const composingPrevent = vi.fn()
    textarea().props.onKeyDown({ key: 'Escape', keyCode: 27, nativeEvent: { isComposing: true }, preventDefault: composingPrevent })
    tree = harness.render()
    expect(composingPrevent).not.toHaveBeenCalled()
    expect(textarea().props.value).toBe('正在拼音输入草稿')

    // IME Escape via keyCode 229 must also keep editor and draft
    const key229Prevent = vi.fn()
    textarea().props.onKeyDown({ key: 'Escape', keyCode: 229, nativeEvent: { isComposing: false }, preventDefault: key229Prevent })
    tree = harness.render()
    expect(key229Prevent).not.toHaveBeenCalled()
    expect(textarea().props.value).toBe('正在拼音输入草稿')

    // Normal Escape exits inline editing cleanly
    const normalPrevent = vi.fn()
    textarea().props.onKeyDown({ key: 'Escape', keyCode: 27, nativeEvent: { isComposing: false }, preventDefault: normalPrevent })
    tree = harness.render()
    expect(normalPrevent).toHaveBeenCalledOnce()
    expect(collectElements(tree).some(el => el.props['data-inline-message-editor'] !== undefined)).toBe(false)
    harness.unmount()
  })

  it('hides edit-and-resend and regenerate for user turns containing attachments or media, while keeping them for plain text turns', () => {
    vi.stubGlobal('window', {
      electron: { hermes: { rpc: vi.fn() } },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    })
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())

    const plainUser = makeMessage({ id: 'hermes_10', role: 'user', text: '纯文本问题' })
    const plainReply = makeMessage({ id: 'hermes_11', role: 'bot', text: '纯文本回复' })
    const attachUser = makeMessage({
      id: 'hermes_20',
      role: 'user',
      text: '带附件的问题',
      attachments: [{ id: 'a1', name: 'spec.pdf', mimeType: 'application/pdf', size: 1024 }]
    })
    const attachReply = makeMessage({ id: 'hermes_21', role: 'bot', text: '附件回复' })
    const mediaUser = makeMessage({
      id: 'hermes_30',
      role: 'user',
      text: '带图片的问题',
      media: [{ kind: 'image', path: '/tmp/chart.png', name: 'chart.png' }]
    })
    const mediaReply = makeMessage({ id: 'hermes_31', role: 'bot', text: '图片回复' })

    const ListMemo = MessageList as unknown as { type: (p: Props) => Element }
    const providerEl = ListMemo.type({
      bot: sampleBot,
      accounts: [sampleAccount],
      messages: [plainUser, plainReply, attachUser, attachReply, mediaUser, mediaReply],
      typing: false,
      restoreWaiting: false
    })
    const TranscriptEl = providerEl.props.children as Element
    const listHarness = createHarness(() => (TranscriptEl.type as (p: Props) => Element)(TranscriptEl.props))
    const listTree = listHarness.render()

    const bubbles = collectElements(listTree).filter(el => el.type === MessageBubble)
    expect(bubbles.find(b => b.props.message.id === 'hermes_11')?.props.canRegenerate).toBe(true)
    expect(bubbles.find(b => b.props.message.id === 'hermes_21')?.props.canRegenerate).toBe(false)
    expect(bubbles.find(b => b.props.message.id === 'hermes_31')?.props.canRegenerate).toBe(false)
    listHarness.unmount()

    const Bubble = MessageBubble as unknown as { type: (p: Props) => Element }
    const menuLabelsFor = (msg: ChatMessage, canRegenerate = false) => {
      const h = createHarness(() =>
        Bubble.type({
          message: msg,
          botPlatform: 'hermes',
          hasHermesFace: true,
          botActiveSessionId: 'sess-chat',
          canWriteGateway: true,
          canRegenerate,
          isFirstInRun: true,
          isLastInRun: true
        })
      )
      const tree = h.render()
      h.unmount()
      return collectElements(tree)
        .filter(el => typeof el.props.onSelect === 'function')
        .map(extractText)
    }

    expect(menuLabelsFor(plainUser)).toContain('编辑并重发')
    expect(menuLabelsFor(plainReply, true)).toContain('重新生成')

    expect(menuLabelsFor(attachUser)).not.toContain('编辑并重发')
    expect(menuLabelsFor(attachUser)).toContain('回退到此处')
    expect(menuLabelsFor(attachReply, false)).not.toContain('重新生成')

    expect(menuLabelsFor(mediaUser)).not.toContain('编辑并重发')
    expect(menuLabelsFor(mediaUser)).toContain('回退到此处')
    expect(menuLabelsFor(mediaReply, false)).not.toContain('重新生成')
  })

  it('releases the active menu before focusing the composer for each quoted reply', () => {
    const Bubble = MessageBubble as unknown as { type: (p: Props) => Element }
    const message = makeMessage({ role: 'bot', text: '引用内容' })
    const harness = createHarness(() => Bubble.type({ message, isFirstInRun: true, isLastInRun: true }))
    const render = () => collectElements(harness.render())
    const focus = vi.fn((event: Event) => {
      expect(event.type).toBe('hermes-bot:focus-composer')
      const nodes = render()
      expect(nodes.find(el => el.type === Menu)!.props.open).toBe(false)
      return nodes.find(el => el.type === MenuContent)!.key
    })
    vi.stubGlobal('window', { dispatchEvent: focus })
    try {
      for (const entry of ['trigger', 'context']) {
        const tree = harness.render()
        if (entry === 'context') tree.props.onContextMenu({ preventDefault: vi.fn(), clientX: 30, clientY: 20 })
        else collectElements(tree).find(el => el.type === Menu)!.props.onOpenChange(true)
        const opened = render()
        const menu = opened.find(el => el.type === MenuContent)!
        expect(opened.find(el => el.type === Menu)!.props.open).toBe(true)
        opened.find(el => el.props.onSelect && extractText(el) === '引用回复')!.props.onSelect()
        expect(focus.mock.results.at(-1)?.value).not.toBe(menu.key)
        expect(Object.values(useBotStore.getState().replyingTo)).toContainEqual(expect.objectContaining({
          messageId: message.id, quote: message.text
        }))
        const preventDefault = vi.fn()
        menu.props.onCloseAutoFocus({ preventDefault })
        expect(preventDefault).toHaveBeenCalledOnce()
      }
      // No late refocus when the old menu finishes closing.
      expect(focus).toHaveBeenCalledTimes(2)
    } finally {
      harness.unmount()
      useBotStore.getState().setReplyTarget(sampleBot.id, null)
    }
  })

  it.each(['user', 'bot'] as const)('never branches the entire session for an unsynced %s message', role => {
    const Bubble = MessageBubble as unknown as { type: (p: Props) => Element }
    let message = makeMessage({ role, id: role === 'user' ? 'msg_local' : 'unconfirmed-reply' })
    const harness = createHarness(() => Bubble.type({
      message, isFirstInRun: true, isLastInRun: true, canRegenerate: true
    }))
    const branch = vi.fn(async () => null)
    const original = useBotStore.getState().branchHermesSession
    useBotStore.setState({ branchHermesSession: branch })
    try {
      const items = () => collectElements(harness.render()).filter(el => el.props.onSelect)
      const findBranch = () => items().find(el => extractText(el) === '从此处分支')!
      const pending = findBranch()
      expect(pending.props.disabled).toBe(true)
      expect(pending.props.hint).toMatch(/同步/)
      if (role === 'bot') expect(items().map(extractText)).toContain('重新生成')
      message = { ...message, id: 'hermes_42' }
      const synced = findBranch()
      expect(synced.props.disabled).toBe(false)
      pending.props.onSelect()
      expect(branch).not.toHaveBeenCalled()
      synced.props.onSelect()
      expect(branch).toHaveBeenCalledExactlyOnceWith(sampleBot.id, { throughMessageId: 42 })
    } finally {
      harness.unmount()
      useBotStore.setState({ branchHermesSession: original })
    }
  })

  it('prevents MenuContent onCloseAutoFocus from stealing focus, focuses inline textarea at end, and exempts inline editor in keepChatFocus', () => {
    const Bubble = MessageBubble as unknown as { type: (p: Props) => Element }
    const harness = createHarness(() =>
      Bubble.type({
        message: makeMessage({ id: 'hermes_10', role: 'user', text: 'hello world' }),
        botPlatform: 'hermes',
        hasHermesFace: true,
        botActiveSessionId: 'sess-chat',
        canWriteGateway: true,
        isFirstInRun: true,
        isLastInRun: true
      })
    )

    let tree = harness.render()
    collectElements(tree).find(el => el.type === Menu)!.props.onOpenChange(true)
    tree = harness.render()
    const editItem = collectElements(tree).find(el => typeof el.props.onSelect === 'function' && extractText(el).includes('编辑并重发'))!
    editItem.props.onSelect()

    const openingMenu = collectElements(tree).find(el => el.type === MenuContent)!
    // Render with deferred effects so we can attach the mock textarea DOM element to ref before useEffect runs
    const rafQueue: Array<() => void> = []
    const cancelRaf = vi.fn()
    const timeoutQueue: Array<() => void> = []
    const clearTimeoutSpy = vi.fn()
    vi.stubGlobal('requestAnimationFrame', vi.fn((cb: () => void) => {
      rafQueue.push(cb)
      return rafQueue.length
    }))
    vi.stubGlobal('cancelAnimationFrame', cancelRaf)
    vi.stubGlobal('setTimeout', vi.fn((cb: () => void) => {
      timeoutQueue.push(cb)
      return timeoutQueue.length as unknown as ReturnType<typeof setTimeout>
    }))
    vi.stubGlobal('clearTimeout', clearTimeoutSpy)

    const fakeDoc: { activeElement: unknown } = { activeElement: null }
    vi.stubGlobal('document', fakeDoc)

    try {
      tree = harness.render({ deferEffects: true })
      const textareaEl = collectElements(tree).find(el => el.type === 'textarea')!
      const focusSpy = vi.fn()
      const setSelectionRangeSpy = vi.fn()
      const textareaRef = textareaEl.props.ref as { current: unknown }
      expect(textareaRef).toBeDefined()
      const fakeTextarea = {
        value: 'hello world',
        focus: focusSpy,
        setSelectionRange: setSelectionRangeSpy
      }
      textareaRef.current = fakeTextarea
      harness.flushEffects()

      expect(focusSpy).toHaveBeenCalledExactlyOnceWith({ preventScroll: true })
      expect(setSelectionRangeSpy).toHaveBeenCalledExactlyOnceWith(11, 11)

      // Radix can temporarily return focus to the page while its menu closes.
      // Restore focus but never replace the selection that the user has since made.
      expect(timeoutQueue).toHaveLength(1)
      timeoutQueue[0]!()
      expect(focusSpy).toHaveBeenCalledTimes(2)
      expect(setSelectionRangeSpy).toHaveBeenCalledOnce()
      expect(rafQueue).toHaveLength(1)
      rafQueue[0]!()
      expect(focusSpy).toHaveBeenCalledTimes(3)
      expect(setSelectionRangeSpy).toHaveBeenCalledOnce()

      // Neither deferred callbacks nor closing the original menu can override a
      // later click in the composer or in a second message editor.
      fakeDoc.activeElement = { tagName: 'TEXTAREA' }
      const menuContent = collectElements(tree).find(el => el.type === MenuContent)!
      // A fading Radix menu can still focus itself on pointer leave and consume the first letter.
      expect(collectElements(tree).find(el => el.type === Menu)!.props.open).toBe(false)
      expect(menuContent.key).not.toBe(openingMenu.key)
      const closeEvt1 = { preventDefault: vi.fn() }
      openingMenu.props.onCloseAutoFocus(closeEvt1)
      expect(closeEvt1.preventDefault).toHaveBeenCalledOnce()
      rafQueue[0]!()
      timeoutQueue[0]!()
      expect(focusSpy).toHaveBeenCalledTimes(3)
      expect(setSelectionRangeSpy).toHaveBeenCalledOnce()

      fakeDoc.activeElement = fakeTextarea
      rafQueue[0]!()
      timeoutQueue[0]!()
      expect(focusSpy).toHaveBeenCalledTimes(3)
      expect(setSelectionRangeSpy).toHaveBeenCalledOnce()

      // Subsequent unrelated menu close does NOT prevent default or refocus.
      fakeDoc.activeElement = null
      const closeEvt2 = { preventDefault: vi.fn() }
      menuContent.props.onCloseAutoFocus(closeEvt2)
      expect(closeEvt2.preventDefault).not.toHaveBeenCalled()
      expect(focusSpy).toHaveBeenCalledTimes(3)
    } finally {
      harness.unmount()
    }
    expect(clearTimeoutSpy).toHaveBeenCalledWith(1)
    expect(cancelRaf).toHaveBeenCalledWith(1)

    // Verify keepChatFocus in shortcuts.ts allows interactions inside [data-inline-message-editor]
    const winTarget = new EventTarget()
    const composerFocus = vi.fn()
    class FakeElement {
      private selectors: Set<string>
      constructor(selectors: string[]) {
        this.selectors = new Set(selectors)
      }
      closest(selector: string) {
        for (const part of selector.split(',').map(s => s.trim())) {
          if (this.selectors.has(part)) return this
        }
        return null
      }
    }
    vi.stubGlobal('Element', FakeElement)
    vi.stubGlobal('window', winTarget)
    vi.stubGlobal('document', {
      querySelector: (selector: string) => {
        if (selector.includes('textarea[data-chat-composer]')) {
          return { getClientRects: () => [{}], focus: composerFocus }
        }
        return null
      },
      querySelectorAll: () => []
    })

    const shortcutHarness = createHarness(() => {
      useGlobalShortcuts()
      return null
    })
    shortcutHarness.render()

    // Clicking button inside [data-inline-message-editor] must NOT focus bottom composer
    const editorBtn = new FakeElement(['button', '[data-inline-message-editor]'])
    const editorMouseDown = Object.assign(new Event('mousedown', { cancelable: true }), { button: 0 })
    Object.defineProperty(editorMouseDown, 'target', { value: editorBtn })
    winTarget.dispatchEvent(editorMouseDown)
    expect(editorMouseDown.defaultPrevented).toBe(false)
    expect(composerFocus).not.toHaveBeenCalled()

    // Clicking an ordinary button in chat area still keeps focus on composer
    const normalBtn = new FakeElement(['button'])
    const normalMouseDown = Object.assign(new Event('mousedown', { cancelable: true }), { button: 0 })
    Object.defineProperty(normalMouseDown, 'target', { value: normalBtn })
    winTarget.dispatchEvent(normalMouseDown)
    expect(normalMouseDown.defaultPrevented).toBe(true)
    expect(composerFocus).toHaveBeenCalledOnce()

    shortcutHarness.unmount()
  })
})

describe('UI-5: HermesTimelineRail streaming hot-path stability & anchor accuracy', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    hookRuntime.active = null
    usePrefsStore.setState({ hermesTimelineColor: 'neutral' })
    useBotStore.setState({
      bots: [sampleBot],
      accounts: { [sampleAccount.id]: sampleAccount },
      selectedBotId: sampleBot.id,
      messages: { [sampleBot.id]: [] },
      typing: {},
      creatingHermesSessions: {},
      deletedHermesSessions: new Map(),
      hermesAroundViews: {}
    })
  })

  afterEach(() => {
    hookRuntime.active = null
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    delete (globalThis as unknown as { window?: unknown }).window
  })

  it('keeps localEntries reference Object.is-identical across 50 bot streaming deltas and updates immediately when user messages change', () => {
    const user1 = makeMessage({ id: 'hermes_10', role: 'user', text: '第一个问题', createdAt: 1000 })
    const bot1 = makeMessage({ id: 'hermes_11', role: 'bot', text: '第一段回答', createdAt: 1100 })
    const user2 = makeMessage({ id: 'hermes_20', role: 'user', text: '第二个问题', createdAt: 2000 })
    const bot2 = makeMessage({ id: 'msg_stream_2', role: 'bot', text: '开始输出', createdAt: 2100 })

    let stable = selectStableLocalTimelineEntries([user1, bot1, user2, bot2])
    expect(stable).toHaveLength(2)

    // 50 streaming delta updates on bot2 (new array + new bot message object each frame)
    for (let i = 1; i <= 50; i += 1) {
      const nextMsgs = [user1, bot1, user2, { ...bot2, text: `开始输出 chunk-${i}` }]
      const next = selectStableLocalTimelineEntries(nextMsgs, stable)
      expect(Object.is(next, stable)).toBe(true)
    }

    // Adding a new user message produces a fresh array reference immediately
    const user3 = makeMessage({ id: 'hermes_30', role: 'user', text: '第三个问题', createdAt: 3000 })
    const afterAdd = selectStableLocalTimelineEntries([user1, bot1, user2, bot2, user3], stable)
    expect(Object.is(afterAdd, stable)).toBe(false)
    expect(afterAdd.map(e => e.messageId)).toEqual(['hermes_10', 'hermes_20', 'hermes_30'])

    // Editing an existing user message text produces a fresh array reference immediately
    const afterEdit = selectStableLocalTimelineEntries([user1, bot1, { ...user2, text: '修改后的问题' }, bot2, user3], afterAdd)
    expect(Object.is(afterEdit, afterAdd)).toBe(false)
    expect(afterEdit[1]?.preview).toBe('修改后的问题')

    // Deleting a user message produces a fresh array reference immediately
    const afterDelete = selectStableLocalTimelineEntries([user1, bot1, bot2, user3], afterEdit)
    expect(Object.is(afterDelete, afterEdit)).toBe(false)
    expect(afterDelete.map(e => e.messageId)).toEqual(['hermes_10', 'hermes_30'])
  })

  it('prevents HermesTimelineRail re-renders during 50 streaming deltas in MessageList and preserves scrolled-up bot-message anchor highlighting', () => {
    vi.stubGlobal('window', {
      electron: { hermes: { rpc: vi.fn() } },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
      matchMedia: () => ({ matches: false })
    })
    vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
    vi.stubGlobal('cancelAnimationFrame', vi.fn())

    const user1 = makeMessage({ id: 'hermes_10', role: 'user', text: '问题 1', createdAt: 1000 })
    const bot1 = makeMessage({ id: 'hermes_11', role: 'bot', text: '回答 1', createdAt: 1100 })
    const user2 = makeMessage({ id: 'hermes_20', role: 'user', text: '问题 2', createdAt: 2000 })
    let streamBot = makeMessage({ id: 'msg_stream_2', role: 'bot', text: '流式开始', createdAt: 2100 })
    let currentMessages: ChatMessage[] = [user1, bot1, user2, streamBot]

    const ListMemo = MessageList as unknown as { type: (p: Props) => Element }
    const providerEl = ListMemo.type({
      bot: sampleBot,
      accounts: [sampleAccount],
      messages: currentMessages,
      typing: true,
      restoreWaiting: false
    })
    const TranscriptFn = (providerEl.props.children as Element).type as (p: Props) => Element

    const harness = createHarness(() =>
      TranscriptFn({
        bot: sampleBot,
        accounts: [sampleAccount],
        messages: currentMessages,
        typing: true,
        restoreWaiting: false
      })
    )

    const initialTree = harness.render()
    const initialRail = collectElements(initialTree).find(el => el.type === HermesTimelineRail)!
    const initialRailProps = initialRail.props as HermesTimelineRailProps
    expect(initialRailProps.messages).toBeUndefined()
    expect(initialRailProps.localEntries).toHaveLength(2)

    let memoRenders = 1
    let prevProps = initialRailProps as unknown as Record<string, unknown>

    // Simulate 50 streaming bot delta frames: every prop passed to memo(HermesTimelineRail) stays Object.is equal
    for (let i = 1; i <= 50; i += 1) {
      streamBot = { ...streamBot, text: `流式开始 token-${i}` }
      currentMessages = [user1, bot1, user2, streamBot]
      const tree = harness.render()
      const rail = collectElements(tree).find(el => el.type === HermesTimelineRail)!
      const nextProps = rail.props as unknown as Record<string, unknown>
      expect(Object.is(nextProps.localEntries, initialRailProps.localEntries)).toBe(true)
      if (!shallowEqualProps(prevProps, nextProps)) {
        memoRenders += 1
      }
      prevProps = nextProps
    }
    expect(memoRenders).toBe(1)

    // Adding a new user message updates localEntries and triggers a rail render
    currentMessages = [
      ...currentMessages,
      makeMessage({ id: 'hermes_30', role: 'user', text: '问题 3', createdAt: 3000 })
    ]
    const afterUserTree = harness.render()
    const afterUserRail = collectElements(afterUserTree).find(el => el.type === HermesTimelineRail)!
    expect(Object.is(afterUserRail.props.localEntries, initialRailProps.localEntries)).toBe(false)
    expect((afterUserRail.props.localEntries as readonly TimelineRailEntry[]).map(e => e.messageId))
      .toEqual(['hermes_10', 'hermes_20', 'hermes_30'])
    harness.unmount()

    // Scrolled-up anchor on a bot reply maps accurately to its preceding user message (both stored & optimistic IDs)
    const mixedMessages = [
      user1,
      bot1,
      makeMessage({ id: 'msg_user_2', role: 'user', text: '本地乐观问题', createdAt: 2000 }),
      makeMessage({ id: 'msg_bot_2', role: 'bot', text: '本地乐观回答', createdAt: 2100 })
    ]
    const localEntries = selectStableLocalTimelineEntries(mixedMessages)
    expect(resolveTimelineVisibleMessageId(mixedMessages, localEntries, 'hermes_11')).toBe('hermes_10')
    expect(resolveTimelineVisibleMessageId(mixedMessages, localEntries, 'msg_bot_2')).toBe('msg_user_2')

    // Render HermesTimelineRail directly with localEntries + resolved visibleMessageId -> highlights correct dot
    const RailFn = (HermesTimelineRail as unknown as { type: (p: HermesTimelineRailProps) => React.ReactNode }).type
    const railHarness = createHarness(() =>
      RailFn({
        bot: sampleBot,
        localEntries,
        visibleRowId: 11,
        visibleMessageId: resolveTimelineVisibleMessageId(mixedMessages, localEntries, 'hermes_11'),
        atBottom: false
      })
    )
    const railTree = railHarness.render()
    const dots = collectElements(railTree).filter(el => el.props['data-timeline-dot'] !== undefined)
    expect(dots).toHaveLength(2)
    expect(dots[0]?.key).toBe('hermes_10')
    expect(dots[0]?.props['data-current']).toBe('true')
    expect(dots[1]?.props['data-current']).toBeUndefined()
    railHarness.unmount()
  })
})
