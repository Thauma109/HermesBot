import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseHermesStoredRowId } from '@shared/hermesChatVisibility'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { useGlobalShortcuts } from '@/lib/shortcuts'
import { useBotStore } from '@/store/botStore'
import { useHermesSessionActivity } from '@/store/hermesSessionActivity'
import { hermesModelTargetKey, usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { ChatArea } from './ChatArea'
import { ChatHeader } from './ChatHeader'
import { Composer } from './Composer'
import { attachmentDraftFor, composerDrafts, composerScope, saveComposerDraft } from './composerDrafts'
import { Sidebar } from '@/components/sidebar/Sidebar'
import { HermesSessionCommands } from '@/components/hermes/HermesSessionCommands'
import { HermesSessionsSection } from '@/components/hermes/HermesSessionsSection'
import { KEEP_COMMAND_DRAFT, runHermesSlash } from './hermesSlash'
import {
  HermesTimelineRail,
  jumpToTimelineEntry,
  nextTimelineActiveIndex
} from './HermesTimelineRail'
import { MenuContent, MenuItem } from '@/components/ui/Menu'
import { MessageBubble } from './MessageBubble'
import { MessageList, sameRun } from './MessageList'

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

vi.mock('zustand/react/shallow', () => ({
  useShallow: <T,>(fn: T) => fn
}))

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

vi.mock('@/store/hermesLogin', async original => {
  const actual = await original<typeof import('@/store/hermesLogin')>()
  return { ...actual, useHermesLoginVersion: actual.hermesLoginVersion }
})

vi.mock('@/store/hermesSubagentProgress', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/hermesSubagentProgress')>()
  const current = real.useHermesSubagentProgress.getState
  return {
    ...real,
    useHermesSubagentProgress: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.useHermesSubagentProgress
    )
  }
})

vi.mock('@/store/hermesGroupChats', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/hermesGroupChats')>()
  const current = real.useHermesGroupChats.getState
  return {
    ...real,
    useHermesGroupChats: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.useHermesGroupChats
    )
  }
})

function findElements(
  node: unknown,
  predicate: (el: React.ReactElement<Record<string, unknown>>) => boolean,
  out: Array<React.ReactElement<Record<string, unknown>>> = []
): Array<React.ReactElement<Record<string, unknown>>> {
  if (!node) return out
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out)
    return out
  }
  if (React.isValidElement(node)) {
    const el = node as React.ReactElement<Record<string, unknown>>
    if (typeof el.type === 'function' && !(el.type as { $$typeof?: unknown }).$$typeof && el.type.name === 'Transcript') {
      findElements((el.type as (props: unknown) => unknown)(el.props), predicate, out)
    }
    if (predicate(el)) out.push(el)
    findElements(el.props?.children, predicate, out)
  }
  return out
}

function textContent(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textContent).join('')
  if (React.isValidElement<{ children?: unknown }>(node)) return textContent(node.props.children)
  return ''
}

const sampleBot: Bot = {
  id: 'hermes-r2-bot',
  name: 'Hermes Main',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g-1',
  accountIds: ['acc-1'],
  activeAccountId: 'acc-1',
  activeSessionId: 'sess-1',
  hermesFace: {
    profile: 'default',
    title: 'Hermes',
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
  id: 'acc-1',
  platformId: 'hermes',
  displayName: 'Local Gateway',
  handle: 'hermes',
  status: 'online'
}

function makeMessage(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'hermes_10',
    botId: sampleBot.id,
    accountId: 'acc-1',
    role: 'user',
    text: 'hello',
    createdAt: 1_700_000_000_000,
    ...overrides
  }
}

function mockHooks() {
  const states: unknown[] = []
  const refs: Array<{ current: unknown }> = []
  let stateIdx = 0
  let refIdx = 0
  let idIdx = 0
  const effects: Array<() => void | (() => void)> = []

  reactHookOverrides.active = {
    useState: ((init: unknown) => {
      const idx = stateIdx++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? (init as () => unknown)() : init
      const setter = (next: unknown) => {
        states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[idx]) : next
      }
      return [states[idx], setter]
    }) as typeof React.useState,
    useRef: ((init: unknown) => {
      const idx = refIdx++
      if (!(idx in refs)) refs[idx] = { current: init }
      return refs[idx]!
    }) as typeof React.useRef,
    useCallback: ((fn: unknown) => fn) as typeof React.useCallback,
    useMemo: ((fn: () => unknown) => fn()) as typeof React.useMemo,
    useId: (() => `test-id-${idIdx++}`) as typeof React.useId,
    useEffect: ((fn: () => void | (() => void)) => { effects.push(fn) }) as typeof React.useEffect,
    useLayoutEffect: ((fn: () => void | (() => void)) => { effects.push(fn) }) as typeof React.useLayoutEffect
  }

  return {
    resetRender: () => {
      stateIdx = 0
      refIdx = 0
      idIdx = 0
      effects.length = 0
    },
    flushEffects: () => {
      const cleanups: Array<() => void> = []
      while (effects.length) {
        const fn = effects.shift()!
        const cleanup = fn()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      }
      return cleanups
    },
    refs
  }
}

describe('Round 2 Slice D — Chat UI', () => {
  beforeEach(() => {
    useBotStore.setState({
      bots: [sampleBot],
      accounts: { 'acc-1': sampleAccount },
      selectedBotId: sampleBot.id,
      messages: { [sampleBot.id]: [] },
      typing: {},
      activity: {},
      hermesSessionErrors: {},
      chatActionErrors: {},
      chatActionNotices: {},
      forceStopOffers: {},
      forceStopPending: {},
      hermesHistoryOffsets: {},
      hermesSessionViews: {},
      hermesReplies: {},
      hermesAroundViews: {},
      hermesLatestDescendants: {},
      branchHermesSession: undefined,
      checkHermesLatestDescendant: undefined,
      loadHermesAroundMessage: undefined,
      pageHermesAroundMessages: undefined,
      clearHermesAroundView: undefined
    })
  })

  afterEach(() => {
    reactHookOverrides.active = null
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each(['draft_1', undefined])('preserves the composer instance when %s gets its assigned session ID', async viewId => {
    const { composerScope } = await import('./composerDrafts')
    const hooks = mockHooks()
    const composer = (bot: Bot, adopted?: { accountId: string; sessionId: string; viewId?: string }) => {
      useBotStore.setState({
        bots: [bot], selectedBotId: bot.id,
        hermesSessionViews: adopted ? { [bot.id]: adopted } : {}
      })
      hooks.resetRender()
      const tree = (ChatArea as unknown as { type: () => React.ReactNode }).type()
      const fields = findElements(tree, el => typeof el.props.onSend === 'function' && Boolean(el.props.bot))
      expect(fields).toHaveLength(1)
      return fields[0]!
    }
    const temporary = { ...sampleBot, activeSessionId: viewId }
    const saved = { ...temporary, activeSessionId: 'saved' }
    const adopted = { accountId: saved.activeAccountId, sessionId: 'saved', viewId }
    const original = composer(temporary)
    const assigned = composer(saved, adopted)
    expect(assigned.key).toBe(original.key)
    expect(composerScope(assigned.props.bot as Bot)).toBe(composerScope(saved))
    expect(composerScope(saved)).not.toBe(composerScope(temporary))

    // Clearing a saved session can return to the exact same provisional scope.
    const reset = composer(temporary)
    expect(reset.key).not.toBe(assigned.key)
    expect(composer(saved, adopted).key).toBe(reset.key)

    // Stale view metadata and real navigation never carry over the previous textarea.
    expect(composer(saved).key).not.toBe(original.key)
    expect(composer(saved, { ...adopted, accountId: 'different' }).key).not.toBe(original.key)
    expect(composer({ ...saved, activeSessionId: 'other' }, adopted).key).not.toBe(original.key)
    expect(composer({ ...saved, id: 'other' }, adopted).key).not.toBe(original.key)
    expect(composer({ ...saved, activeAccountId: 'other' }, { ...adopted, accountId: 'other' }).key).not.toBe(original.key)
  })

  it('does not let a stale retry control dispatch while rewinding this conversation', async () => {
    const original = useBotStore.getState().retryMessage
    const retryMessage = vi.fn()
    const message = makeMessage({ delivery: 'no-reply' })
    useBotStore.setState({ messages: { [sampleBot.id]: [message] }, retryMessage })
    const retry = () => {
      mockHooks()
      const area = (ChatArea as unknown as { type: () => React.ReactNode }).type()
      return findElements(area, el => el.type === MessageList)[0]!.props.onRetry as ((id: string) => void) | undefined
    }
    let fail!: (value: unknown) => void
    const rpc = () => new Promise(resolve => { fail = resolve })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const stale = retry()!
    const request = useBotStore.getState().rewindHermesSession!(sampleBot.id, 10)
    try {
      stale(message.id)
      expect(retryMessage).not.toHaveBeenCalled()
      expect(retry()).toBeUndefined()
    } finally {
      fail({ ok: false, status: 503, message: 'rewind failed' })
      await request
      useBotStore.setState({ retryMessage: original })
    }
    expect(retry()).toBeTypeOf('function')
  })

  describe('CREATE-1: five new-conversation entries', () => {
    const command = (bot: Bot) => runHermesSlash({ name: 'new', argument: '' }, { bot, typing: false })
    function controls(bot: Bot) {
      const sidebar = (Sidebar as unknown as { type: (p: { collapsed: boolean }) => React.ReactNode })
      const header = (ChatHeader as unknown as { type: (p: { bot: Bot }) => React.ReactNode })
      const menu = (tree: unknown, label: RegExp) => {
        const [item] = findElements(tree, el => el.type === MenuItem && label.test(textContent(el.props.children).trim()))
        if (!item) throw new Error('Missing creation action ' + String(label))
        return item.props
      }
      mockHooks()
      const temporary = menu(sidebar.type({ collapsed: true }), /^临时对话$/)
      mockHooks()
      const top = menu(header.type({ bot }), /^(开启新对话|New conversation)$/)
      mockHooks()
      const section = HermesSessionsSection({ botId: bot.id, accountId: bot.activeAccountId, dashboard: !!bot.hermesFace })
      const list = (section.type as (props: unknown) => React.ReactElement<{ action: React.ReactNode }>)(section.props)
      const [manage] = findElements(list.props.action, el => el.props.label === '新建会话')
      if (!manage) throw new Error('Missing session management action')
      mockHooks()
      const plus = menu(HermesSessionCommands({
        bot, sending: false, connected: true, onCommand: () => void command(bot), onUpload: vi.fn()
      }), /^新会话$/)
      return [temporary, top, manage.props, plus] as const
    }

    it.each(['working', 'waiting'] as const)('explains the same %s guard and restores all entries on idle', async turn => {
      const activity = useHermesSessionActivity.getState()
      const key = hermesModelTargetKey(sampleBot.activeAccountId, sampleBot.activeSessionId)
      const rpc = vi.fn()
      vi.stubGlobal('window', { electron: { hermes: { rpc } } })
      activity.observeGatewayTurn(key, turn)
      try {
        const entries = controls(sampleBot)
        expect(entries.map(item => item.disabled)).toEqual([true, true, true, true])
        const reason = turn === 'working' ? '请先等待或停止当前回复' : '请先处理当前会话的待办事项'
        expect(entries.map(item => item.hint ?? item['aria-description'])).toEqual(Array(4).fill(reason))
        await expect(command(sampleBot)).rejects.toThrow(reason)
        expect(rpc).not.toHaveBeenCalled()
      } finally {
        activity.observeGatewayTurn(key, 'idle')
      }
      expect(controls(sampleBot).map(item => item.disabled)).toEqual([false, false, false, false])
    })

    it.each([
      ['ordinary', 'create'], ['steer', 'create'], ['ordinary', 'main'], ['steer', 'main'],
      ['ordinary', 'rewind'], ['steer', 'rewind']
    ])('guards the %s composer, starters and stale actions during %s', async (kind, navigation) => {
      const bot = navigation === 'rewind' ? sampleBot : { ...sampleBot, activeSessionId: 'draft_existing' }
      const scope = composerScope(bot)
      if (navigation === 'rewind') {
        useHermesSessionActivity.getState().recordHistoryRead(hermesModelTargetKey(bot.activeAccountId, bot.activeSessionId), performance.now())
      }
      const draft = attachmentDraftFor(scope)
      const text = kind === 'steer' ? '/steer hold' : 'stay in A'
      const original = useBotStore.getState().sendMessage
      const sendMessage = vi.fn()
      useBotStore.setState({ bots: [bot], sendMessage })
      const reply = { messageId: 'm', entryId: 'e', quote: 'quoted text', role: 'bot' as const }
      if (kind === 'ordinary') {
        await draft.add([new File(['abc'], 'fixture.txt')])
        useBotStore.getState().setReplyTarget(bot.id, reply)
      }
      saveComposerDraft(scope, text)
      const render = () => {
        mockHooks()
        const area = (ChatArea as unknown as { type: () => React.ReactNode }).type()
        const intro = findElements(area, el => typeof el.props.onPick === 'function')[0]
        const starters = intro ? findElements((intro.type as unknown as { type: (props: unknown) => React.ReactNode }).type(intro.props),
          el => el.type === Button) : []
        const props = findElements(area, el => typeof el.props.onSend === 'function')[0]!.props as unknown as Parameters<typeof Composer>[0]
        mockHooks()
        const tree = Composer({ ...props, typing: true })
        const send = findElements(tree, el => el.key === 'send')[0]!
        const input = findElements(tree, el => el.type === 'textarea')[0]!
        const actions = findElements(tree, el => el.type === HermesSessionCommands)[0]!.props.sendActions
        const press = input.props.onKeyDown as (event: object) => void
        const enter = () => press({ key: 'Enter', nativeEvent: {}, preventDefault: vi.fn() })
        return { starters, send, actions, enter, tree }
      }
      let fail!: (value: unknown) => void
      const rpc = vi.fn(() => new Promise(resolve => { fail = resolve }))
      vi.stubGlobal('window', { electron: { hermes: { rpc } } })
      try {
        const before = render()
        expect(before.starters).toHaveLength(3)
        const pendingRequest = navigation === 'create' ? useBotStore.getState().startNewHermesSession(bot)
          : navigation === 'rewind' ? useBotStore.getState().rewindHermesSession!(bot.id, 10)
            : useBotStore.getState().openMainHermesChat(bot.id)
        try {
          const pending = render()
          expect(textContent(pending.tree)).toContain(navigation === 'create' ? '正在新建会话…'
            : navigation === 'rewind' ? '正在回退' : '正在返回主对话…')
          expect(pending.send.props.disabled).toBe(true)
          expect(pending.starters.map(el => el.props.disabled)).toEqual([true, true, true])
          expect(pending.actions).toBeUndefined()
          pending.enter()
          before.enter()
          ;(before.send.props.onClick as () => void)()
          for (const starter of before.starters) (starter.props.onClick as () => void)()
          for (const action of findElements(before.actions, el => el.type === MenuItem)) (action.props.onSelect as () => void)()
          await Promise.resolve()
          expect(sendMessage).not.toHaveBeenCalled()
          expect(composerDrafts.get(scope)).toBe(text)
          if (kind === 'ordinary') {
            expect(draft.forSend()?.[0]?.name).toBe('fixture.txt')
            expect(useBotStore.getState().replyingTo[scope]).toEqual(reply)
          }
        } finally {
          fail({ ok: false, status: 503, message: 'could not create' })
          await pendingRequest
        }
        // An old shortcut or click after a manual switch cannot target the new chat.
        useBotStore.setState({ bots: [{ ...bot, activeSessionId: 'B' }] })
        ;(before.starters[0]!.props.onClick as () => void)()
        expect(sendMessage).not.toHaveBeenCalled()
        useBotStore.setState({ bots: [bot] })
        const retry = render()
        expect(retry.send.props.disabled).toBe(false)
        retry.enter()
        await Promise.resolve()
        expect(sendMessage).toHaveBeenCalledOnce()
        expect(composerDrafts.has(scope)).toBe(false)
      } finally {
        saveComposerDraft(scope, '')
        draft.clear()
        if (navigation === 'rewind') useHermesSessionActivity.getState().clearHistoryReads(bot.activeAccountId, bot.activeSessionId)
        useBotStore.setState({ sendMessage: original, replyingTo: {} })
      }
    })

    it.each(['/undo', '/retry'])('ignores %s completion and unlocks the composer after re-login', async command => {
      const { invalidateHermesLogin } = await import('@/store/hermesLogin')
      const scope = composerScope(sampleBot)
      saveComposerDraft(scope, command)
      useBotStore.setState({ messages: { [sampleBot.id]: [makeMessage({ delivery: 'sent' })] } })
      const releases: Array<() => void> = []
      const rpc = vi.fn(() => new Promise(resolve => {
        releases.push(() => resolve({ ok: false, status: 503, message: 'old command' }))
      }))
      vi.stubGlobal('window', { electron: { hermes: { rpc } } })
      const onSend = vi.fn()
      const hooks = mockHooks()
      const render = () => {
        hooks.resetRender()
        return Composer({ bot: sampleBot, account: sampleAccount, onSend, onConnect: vi.fn() })
      }
      const enter = () => {
        const input = findElements(render(), el => el.type === 'textarea')[0]!.props
        ;(input.onKeyDown as (event: object) => void)({ key: 'Enter', nativeEvent: {}, preventDefault: vi.fn() })
      }
      try {
        enter()
        expect(rpc).toHaveBeenCalledTimes(1)
        invalidateHermesLogin([sampleAccount.id])
        expect(textContent(render())).not.toContain('正在执行')
        enter()
        expect(rpc).toHaveBeenCalledTimes(2)
        releases[0]!()
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(composerDrafts.get(scope)).toBe(command)
        expect(textContent(render())).toContain('正在执行')
        invalidateHermesLogin([sampleAccount.id])
        releases[1]!()
        await new Promise(resolve => setTimeout(resolve, 0))
        expect(textContent(render())).not.toMatch(/正在执行|失败|old command/)
        expect(composerDrafts.get(scope)).toBe(command)
      } finally {
        releases.forEach(release => release())
        saveComposerDraft(scope, '')
      }
    })

    it.each(['slash', 'menu'])('releases the %s creation lock on re-login even before the old request finishes', async entry => {
      const { invalidateHermesLogin } = await import('@/store/hermesLogin')
      const scope = composerScope(sampleBot)
      saveComposerDraft(scope, entry === 'slash' ? '/new' : 'before')
      let finish!: (value: unknown) => void
      const pending = new Promise(resolve => { finish = resolve })
      vi.stubGlobal('window', { electron: { hermes: { rpc: () => pending } } })
      const onSend = vi.fn()
      const hooks = mockHooks()
      const render = () => {
        hooks.resetRender()
        return Composer({ bot: sampleBot, account: sampleAccount, onSend, onConnect: vi.fn(),
          pendingNavigation: useBotStore.getState().pendingSessionNavigation(sampleBot.id) })
      }
      const input = (tree: React.ReactNode) => findElements(tree, el => el.type === 'textarea')[0]!.props
      const enter = (tree: React.ReactNode) => (input(tree).onKeyDown as (event: object) => void)({
        key: 'Enter', nativeEvent: {}, preventDefault: vi.fn()
      })
      try {
        const initial = render()
        if (entry === 'slash') enter(initial)
        else {
          const menu = findElements(initial, el => el.type === HermesSessionCommands)[0]!
          ;(menu.props.onCommand as (name: string, busy: boolean) => void)('new', false)
        }
        expect(textContent(render())).toContain('正在新建会话…')
        const edit = input(render()).onChange as (event: object) => void
        edit({ target: { value: 'new draft' } })
        expect(composerDrafts.get(scope)).toBe('new draft')
        invalidateHermesLogin([sampleAccount.id])
        enter(render())
        expect(onSend).toHaveBeenCalledWith('new draft', [], expect.any(String))
      } finally {
        finish({ ok: true, data: { id: 'late' } })
        await pending
        saveComposerDraft(scope, '')
      }
    })

    it.each([true, false])('allows only the first click, including from stale controls (dashboard=%s)', async dashboard => {
      const bot = dashboard ? sampleBot : { ...sampleBot, hermesFace: undefined }
      useBotStore.setState({ bots: [bot] })
      const rpc = vi.fn().mockResolvedValue({ ok: true, data: { id: 'created-once' } })
      vi.stubGlobal('window', { electron: { hermes: { rpc } } })
      vi.stubGlobal('requestAnimationFrame', vi.fn())
      const [temporary, top, manage, plus] = controls(bot)
      for (const select of [temporary.onSelect, top.onSelect, manage.onClick, plus.onSelect]) {
        expect(select).toBeTypeOf('function')
        ;(select as () => void)()
      }
      expect(controls(bot).map(item => item.disabled)).toEqual([true, true, true, true])
      await expect(command(bot)).resolves.toBe(KEEP_COMMAND_DRAFT)
      expect(rpc).toHaveBeenCalledTimes(1)
      expect(rpc).toHaveBeenCalledWith({ op: 'createSession', title: '临时对话', accountId: bot.activeAccountId })
      expect(useBotStore.getState().bots[0]?.activeSessionId).toBe('created-once')
      expect(useBotStore.getState().hermesSessionErrors[bot.id]).toBeUndefined()
    })
  })

  it('checks for pending approvals in a bound waiting session before its history arrives', () => {
    const activity = useHermesSessionActivity.getState()
    const key = hermesModelTargetKey(sampleBot.activeAccountId, sampleBot.activeSessionId)
    activity.observeGatewayTurn(key, 'waiting')
    try {
      const waiting = renderToStaticMarkup(React.createElement(ChatArea))
      expect(waiting).toContain('正在检查待处理的审批或问题')
      expect(waiting).not.toContain('正在同步会话记录')

      activity.observeGatewayTurn(key, 'idle')
      const idle = renderToStaticMarkup(React.createElement(ChatArea))
      expect(idle).toContain('正在同步会话记录')
      expect(idle).not.toContain('正在检查待处理的审批或问题')
    } finally {
      activity.observeGatewayTurn(key, 'idle')
    }
  })

  it('shares the historical exchange from a timeline jump and keeps the full-transcript source separate', async () => {
    const { ShareConversationDialog } = await import('./ShareConversationDialog')
    const old = makeMessage({ id: 'hermes_20', role: 'bot', text: 'Old answer' })
    const question = makeMessage({ id: 'hermes_19', role: 'user', text: 'Old question' })
    const latest = makeMessage({ id: 'hermes_99', role: 'bot', text: 'Latest' })
    useBotStore.setState({
      messages: { [sampleBot.id]: [latest] },
      hermesAroundViews: { [sampleBot.id]: {
        sessionId: 'sess-1', accountId: 'acc-1', messages: [question, old], anchorRowId: 20,
        total: 100, offset: 15, hasOlder: true, hasNewer: true
      } }
    })
    vi.stubGlobal('window', new EventTarget())
    const event = new CustomEvent('hermes-bot:open-share', { detail: { botId: sampleBot.id, messageId: old.id } })
    const areaHooks = mockHooks()
    const renderArea = () => (ChatArea as unknown as { type: () => React.ReactNode }).type()
    renderArea()
    areaHooks.flushEffects()
    window.dispatchEvent(event)
    areaHooks.resetRender()
    const host = findElements(renderArea(), el => typeof el.type === 'function' && el.type.name === 'ShareDialogHost')[0]!
    const hostProps = host.props as unknown as Parameters<typeof ShareConversationDialog>[0]
    expect(hostProps.messages.map(m => m.id)).toEqual([latest.id])
    const hooks = mockHooks()
    ShareConversationDialog(hostProps)
    hooks.flushEffects()
    window.dispatchEvent(event)
    hooks.resetRender()
    const tree = ShareConversationDialog(hostProps)
    expect(tree.props.open).toBe(true)
    expect(findElements(tree, el => el.props.text === old.text)).toHaveLength(1)
    expect(textContent(tree)).toContain(question.text)
    expect(findElements(tree, el => el.type === Button && el.props.disabled === true)).toHaveLength(0)
  })

  it('changes language from settings with the same pending attachment draft', async () => {
    const { SettingsView } = await import('@/components/settings/SettingsView')
    const { attachmentDraftFor } = await import('./composerDrafts')
    const { getStatusLabel } = await import('@/components/ui/Status')
    useBotStore.setState({ settingsOpen: true, settingsTab: 'general' })
    const scope = 'locale-regression'
    const draft = attachmentDraftFor(scope)
    const previous = usePrefsStore.getState().locale
    const reload = vi.fn()
    vi.stubGlobal('window', { location: { reload } })
    try {
      await draft.add([new File(['payload'], 'unsent.txt')])
      const locale = previous === 'en' ? 'zh' : 'en'
      mockHooks()
      const appearance = findElements(SettingsView(), el => typeof el.type === 'function' && el.type.name === 'AppearanceSettings')[0]!
      const controls = (appearance.type as () => React.ReactNode)()
      const language = findElements(controls, el => Array.isArray(el.props.options) && el.props.options.some(o => o.value === 'en'))[0]!
      const changeLanguage = language.props.onValueChange as (value: string) => void
      changeLanguage(locale)
      expect(usePrefsStore.getState().locale).toBe(locale)
      expect(getStatusLabel('offline')).toBe(locale === 'en' ? 'Offline' : '离线')
      expect(reload).not.toHaveBeenCalled()
      expect(attachmentDraftFor(scope).forSend()).toMatchObject([{ name: 'unsent.txt', dataBase64: 'cGF5bG9hZA==' }])
    } finally {
      draft.clear()
      usePrefsStore.getState().setLocale(previous)
    }
  })

  describe('MessageBubble Bot-relay & branch from message', () => {
    it('parses hermes_<id> stored row IDs safely', () => {
      expect(parseHermesStoredRowId('hermes_42')).toBe(42)
      expect(parseHermesStoredRowId('hermes_1')).toBe(1)
      expect(parseHermesStoredRowId('hermes_0')).toBeUndefined()
      expect(parseHermesStoredRowId('hermes_-3')).toBeUndefined()
      expect(parseHermesStoredRowId('hermes_abc')).toBeUndefined()
      expect(parseHermesStoredRowId('msg_42')).toBeUndefined()
    })

    it('renders Bot-relay bubble left-aligned with distinct style, author tag, Markdown body, no Sent/speech, and branch action', () => {
      const branchSpy = vi.fn(async () => ({ sessionId: 'branch-1' }))
      useBotStore.setState({ branchHermesSession: branchSpy })
      const onToggleSpeech = vi.fn()
      const onHide = vi.fn()

      const relayMessage = makeMessage({
        id: 'hermes_88',
        role: 'user',
        delivery: 'sent',
        text: '协同完成 **测试任务**，详情：<script>alert(1)</script>',
        botAuthor: {
          id: 'bot-alpha',
          name: 'Alpha <Bot>',
          handle: 'alpha',
          connection: 'discord',
          isBot: true
        }
      })

      const html = renderToStaticMarkup(
        React.createElement(MessageBubble, {
          message: relayMessage,
          botPlatform: 'hermes',
          hasHermesFace: true,
          botActiveSessionId: 'sess-1',
          isFirstInRun: true,
          isLastInRun: true,
          onToggleSpeech,
          onHide,
          // A search hit opens the folded handoff, which is the only way to see the matched text.
          searchMatch: '测试任务'
        })
      )

      expect(html).toContain('items-start')
      expect(html).not.toContain('items-end')
      expect(html).not.toContain('bg-bubble-user')
      expect(html).toContain('data-bot-relay="true"')
      expect(html).toContain('border-l-accent-600/70 bg-sunken/70')
      expect(html).toContain('data-bot-relay-author')
      expect(html).toContain('来自')
      expect(html).toContain('🤖')
      expect(html).toContain('Alpha &lt;Bot&gt;')
      expect(html).toContain('@alpha@discord')
      expect(html).toContain('<strong class="font-semibold">测试任务</strong>')
      expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;')
      // Hover keeps only the ⋯ trigger; actions live in its menu.
      expect(html).toContain('aria-label="消息菜单"')
      expect(html).not.toContain('从此处分支')
      expect(html).not.toContain('aria-label="已发送"')
      expect(html).not.toContain('aria-label="Sent"')
      expect(html).not.toContain('朗读')

      // Select "从此处分支" from the menu tree -> calls branchHermesSession(botId, { throughMessageId: 88 })
      const hooks = mockHooks()
      const element = (MessageBubble as unknown as { type: (p: unknown) => React.ReactNode }).type({
        message: relayMessage,
        botPlatform: 'hermes',
        hasHermesFace: true,
        botActiveSessionId: 'sess-1',
        isFirstInRun: true,
        isLastInRun: true,
        onToggleSpeech,
        onHide
      })
      hooks.resetRender()
      const branchItems = findElements(
        element,
        (el) => typeof el.props.onSelect === 'function' && textContent(el).includes('从此处分支')
      )
      expect(branchItems.length).toBeGreaterThanOrEqual(1)
      ;(branchItems[0]!.props.onSelect as () => void)()
      expect(branchSpy).toHaveBeenCalledWith(sampleBot.id, { throughMessageId: 88 })
      reactHookOverrides.active = null
    })

    it('shows 从此处分支 on normal stored user messages and hides it on queued/failed local messages', () => {
      // memo() wraps the renderer; unit tests reach `.type` directly.
      const Bubble = MessageBubble as unknown as { type: (p: unknown) => React.ReactNode }
      const menuLabels = (props: Record<string, unknown>) => {
        const hooks = mockHooks()
        hooks.resetRender()
        return findElements(Bubble.type(props), el => typeof el.props.onSelect === 'function').map(textContent)
      }
      const base = {
        botPlatform: 'hermes' as const,
        hasHermesFace: true,
        botActiveSessionId: 'sess-1',
        isFirstInRun: true,
        isLastInRun: true
      }

      const storedUserHtml = renderToStaticMarkup(
        React.createElement(MessageBubble, {
          ...base,
          message: makeMessage({ id: 'hermes_15', role: 'user', delivery: 'sent', text: 'normal prompt' })
        })
      )
      expect(storedUserHtml).toContain('items-end')
      expect(menuLabels({
        ...base,
        message: makeMessage({ id: 'hermes_15', role: 'user', delivery: 'sent', text: 'normal prompt' })
      })).toContain('从此处分支')

      expect(menuLabels({
        ...base,
        message: makeMessage({ id: 'msg_1', role: 'user', delivery: 'failed', text: 'failed prompt' })
      })).not.toContain('从此处分支')

      // API-Key mode (hasHermesFace: false) must NEVER show 从此处分支 even with hermes_<id>
      expect(menuLabels({
        ...base,
        hasHermesFace: false,
        message: makeMessage({ id: 'hermes_15', role: 'user', delivery: 'sent', text: 'api key prompt' })
      })).not.toContain('从此处分支')

      // Missing profile or draft session must NOT show 从此处分支
      expect(menuLabels({
        ...base,
        message: makeMessage({ id: 'hermes_15', role: 'user', delivery: 'sent', text: 'missing profile' }),
        botProfileMissing: true
      })).not.toContain('从此处分支')

      expect(menuLabels({
        ...base,
        botActiveSessionId: 'draft_1',
        message: makeMessage({ id: 'hermes_15', role: 'user', delivery: 'sent', text: 'draft session' })
      })).not.toContain('从此处分支')
      reactHookOverrides.active = null
    })
    it('aligns the hover message menu naturally on the same side: end for mine and start for bot messages', () => {
      const Bubble = MessageBubble as unknown as { type: (p: unknown) => React.ReactNode }
      const menuAlign = (message: ChatMessage) => {
        const hooks = mockHooks()
        hooks.resetRender()
        const tree = Bubble.type({
          message,
          botPlatform: 'hermes',
          hasHermesFace: true,
          botActiveSessionId: 'sess-1',
          isFirstInRun: true,
          isLastInRun: true
        })
        const menus = findElements(tree, el => el.type === MenuContent)
        expect(menus).toHaveLength(1)
        return menus[0]!.props.align
      }

      expect.soft(menuAlign(makeMessage({ id: 'hermes_21', role: 'user', delivery: 'sent', text: 'my prompt' }))).toBe('end')
      expect.soft(menuAlign(makeMessage({ id: 'hermes_22', role: 'bot', delivery: 'sent', text: 'bot reply' }))).toBe('start')
      reactHookOverrides.active = null
    })
    it('places the hover trigger inline at the message footer tail without opposite-edge left-0/right-0 positioning', () => {
      const Bubble = MessageBubble as unknown as { type: (p: unknown) => React.ReactNode }
      const inspectMenu = (message: ChatMessage, extra: Record<string, unknown> = {}) => {
        const hooks = mockHooks()
        hooks.resetRender()
        const tree = Bubble.type({
          message,
          botPlatform: 'hermes',
          hasHermesFace: true,
          botActiveSessionId: 'sess-1',
          isFirstInRun: true,
          isLastInRun: true,
          ...extra
        })
        const triggers = findElements(tree, el => el.props?.['aria-label'] === '消息菜单')
        expect(triggers).toHaveLength(1)
        const footers = findElements(tree, el => el.props?.['data-message-footer'] !== undefined)
        const footerTriggers = footers.flatMap(footer => findElements(footer, el => el.props?.['aria-label'] === '消息菜单'))
        return {
          className: String(triggers[0]!.props.className),
          inFooter: footerTriggers.length === 1,
          hasFooter: footers.length > 0
        }
      }

      const mineText = inspectMenu(makeMessage({ id: 'hermes_31', role: 'user', delivery: 'sent', text: 'my prompt' }))
      expect.soft(mineText.inFooter).toBe(true)
      expect.soft(mineText.className).not.toContain('left-0')
      expect.soft(mineText.className).not.toContain('right-0')
      expect.soft(mineText.className).not.toContain('absolute')

      const botText = inspectMenu(makeMessage({ id: 'hermes_32', role: 'bot', delivery: 'sent', text: 'bot reply' }))
      expect.soft(botText.inFooter).toBe(true)
      expect.soft(botText.className).not.toContain('left-0')
      expect.soft(botText.className).not.toContain('right-0')
      expect.soft(botText.className).not.toContain('absolute')

      // Bot media-only message (no text bubble): rendered once inline in the footer tail.
      const botMedia = inspectMenu(
        makeMessage({ id: 'hermes_33', role: 'bot', delivery: 'sent', text: '', media: [{ kind: 'file', path: '/tmp/report.txt', name: 'report.txt' }] }),
        { onHide: () => {} }
      )
      expect.soft(botMedia.inFooter).toBe(true)
      expect.soft(botMedia.className).not.toContain('left-0')
      expect.soft(botMedia.className).not.toContain('right-0')
      expect.soft(botMedia.className).not.toContain('absolute')

      // Intermediate user bubble (!isLastInRun, no footer): single trigger hugs the bubble edge instead of left-0/right-0.
      const midRunMine = inspectMenu(
        makeMessage({ id: 'hermes_34', role: 'user', delivery: 'sent', text: 'first of two' }),
        { isLastInRun: false }
      )
      expect.soft(midRunMine.hasFooter).toBe(false)
      expect.soft(midRunMine.className).not.toContain('left-0')
      expect.soft(midRunMine.className).not.toContain('right-0')
      expect.soft(midRunMine.className).toContain('right-full')
      reactHookOverrides.active = null
    })

    it.each(['编辑并重发', '回退到此处', '重新生成'])('discards stale %s controls and errors on re-login', async action => {
      const { invalidateHermesLogin } = await import('@/store/hermesLogin')
      const message = makeMessage({ role: action === '重新生成' ? 'bot' : 'user', id: 'hermes_11', delivery: 'sent' })
      useBotStore.setState({ messages: { [sampleBot.id]: [makeMessage({ delivery: 'sent' }), message] } })
      let finish!: () => void
      const rpc = vi.fn(() => new Promise(resolve => {
        finish = () => resolve({ ok: false, status: 503, message: 'old action' })
      }))
      vi.stubGlobal('window', { electron: { hermes: { rpc } } })
      const hooks = mockHooks()
      const Bubble = MessageBubble as unknown as { type: (p: unknown) => React.ReactNode }
      const render = () => {
        hooks.resetRender()
        const tree = Bubble.type({ message, canRegenerate: true, isFirstInRun: true, isLastInRun: true })
        const dialog = findElements(tree, el => el.props.title === '回退到此消息？')[0]!.props
        return { tree, dialog, text: textContent(tree) + textContent(dialog.footer) }
      }
      const menu = findElements(render().tree, el => typeof el.props.onSelect === 'function' && textContent(el) === action)[0]!
      ;(menu.props.onSelect as () => void)()
      if (action !== '重新生成') {
        const { tree, dialog } = render()
        const submit = findElements(dialog.open ? dialog.footer : tree,
          el => el.type === Button && ['保存并重发', '确认回退'].includes(textContent(el)))[0]!
        ;(submit.props.onClick as () => void)()
      }
      try {
        expect(rpc).toHaveBeenCalledTimes(1)
        expect(render().text).toMatch(/正在回退|正在重新生成/)
        const cleanups = hooks.flushEffects()
        invalidateHermesLogin([sampleAccount.id])
        cleanups.forEach(cleanup => cleanup())
        expect(render().dialog.open).toBe(false)
        expect(render().text).not.toMatch(/正在回退|正在重新生成|保存并重发/)
      } finally {
        finish?.()
        await new Promise(resolve => setTimeout(resolve, 0))
      }
      expect(render().text).not.toMatch(/失败|old action/)
    })

    it('guards against double-click / in-flight branching in MessageBubble', async () => {
      let resolveBranch!: (val: { sessionId: string } | null) => void
      const branchSpy = vi.fn(
        () => new Promise<{ sessionId: string } | null>((resolve) => { resolveBranch = resolve })
      )
      useBotStore.setState({ branchHermesSession: branchSpy })

      const hooks = mockHooks()
      const msg = makeMessage({ id: 'hermes_91', role: 'user', delivery: 'sent', text: 'branch once' })
      // memo() wraps the renderer; unit tests reach `.type` directly.
      const Bubble = MessageBubble as unknown as { type: (p: unknown) => React.ReactNode }
      const renderBubble = () => {
        hooks.resetRender()
        return Bubble.type({
          message: msg,
          botPlatform: 'hermes',
          hasHermesFace: true,
          botActiveSessionId: 'sess-1',
          botProfileMissing: false,
          isFirstInRun: true,
          isLastInRun: true
        })
      }

      const element = renderBubble()
      const item = findElements(element, (el) => typeof el.props.onSelect === 'function' && textContent(el).includes('从此处分支'))[0]!
      ;(item.props.onSelect as () => void)()
      ;(item.props.onSelect as () => void)()
      expect(branchSpy).toHaveBeenCalledTimes(1)

      resolveBranch({ sessionId: 'branch-91' })
      await new Promise((r) => setTimeout(r, 0))
    })
    it('keeps a persistent Sending… indicator on hermes bubbles until accepted, and on legacy bubbles', () => {
      const base = {
        botPlatform: 'hermes' as const,
        hasHermesFace: true,
        botActiveSessionId: 'sess-1',
        isFirstInRun: true
      }
      const htmlFor = (message: ChatMessage, isLastInRun: boolean, extra: Record<string, unknown> = {}) =>
        renderToStaticMarkup(React.createElement(MessageBubble, { ...base, ...extra, isLastInRun, message }))

      for (const isLastInRun of [true, false]) {
        const sendingHtml = htmlFor(makeMessage({ id: 'msg_sending', delivery: 'sending', text: '在途消息' }), isLastInRun)
        expect(sendingHtml).toContain('发送中…')
        expect(sendingHtml).not.toContain('aria-label="已发送"')
      }

      // The meta row carrying 发送中… must be forced visible, not hover-only:
      // the nearest opacity class before that text belongs to the meta row.
      const sendingHtml = htmlFor(makeMessage({ id: 'msg_sending', delivery: 'sending', text: '在途消息' }), false)
      const sendingIdx = sendingHtml.indexOf('发送中…')
      expect(sendingIdx).toBeGreaterThan(-1)
      const nearestOpacity = sendingHtml.slice(sendingHtml.lastIndexOf('opacity-', sendingIdx))
      expect(nearestOpacity.startsWith('opacity-100')).toBe(true)

      const acceptedHtml = htmlFor(makeMessage({ id: 'msg_accepted', delivery: 'accepted', text: '在途消息' }), true)
      expect(acceptedHtml).not.toContain('发送中…')
      expect(acceptedHtml).toContain('aria-label="已发送"')

      const sentHtml = htmlFor(makeMessage({ id: 'msg_sent', delivery: 'sent', text: '在途消息' }), true)
      expect(sentHtml).not.toContain('发送中…')
      expect(sentHtml).toContain('aria-label="已发送"')

      // Legacy (no hermes platform resolved for this bot) keeps its sending indicator.
      const legacyHtml = renderToStaticMarkup(React.createElement(MessageBubble, {
        message: makeMessage({ botId: 'legacy-bot', id: 'msg_legacy', delivery: 'sending', text: 'legacy sending' }),
        isFirstInRun: true,
        isLastInRun: false
      }))
      expect(legacyHtml).toContain('发送中…')
    })
  })

  describe('MessageList run isolation & aroundView switching', () => {
    it('isolates human, bot-relay, and distinct botAuthor messages in sameRun()', () => {
      const base = { botId: sampleBot.id, accountId: 'acc-1', role: 'user' as const, text: 'hi', createdAt: 1000 }
      const human = makeMessage({ ...base, id: 'hermes_1' })
      const alpha1 = makeMessage({ ...base, id: 'hermes_2', botAuthor: { id: 'b1', name: 'Alpha', isBot: true } })
      const alpha2 = makeMessage({ ...base, id: 'hermes_3', createdAt: 2000, botAuthor: { id: 'b1', name: 'Alpha', isBot: true } })
      const beta = makeMessage({ ...base, id: 'hermes_4', createdAt: 2500, botAuthor: { id: 'b2', name: 'Beta', isBot: true } })
      const alphaOtherId = makeMessage({ ...base, id: 'hermes_5', createdAt: 2600, botAuthor: { id: 'b3', name: 'Alpha', isBot: true } })

      expect(sameRun(human, alpha1)).toBe(false)
      expect(sameRun(alpha1, beta)).toBe(false)
      expect(sameRun(alpha1, alphaOtherId)).toBe(false)
      expect(sameRun(alpha1, alpha2)).toBe(true)
    })

    it('excludes botAuthor messages from data-face-bubble and queued reorder controls', () => {
      const prevPalette = usePrefsStore.getState().hermesBubblePalette
      usePrefsStore.setState({ hermesBubblePalette: 'face' })
      try {
        const html = renderToStaticMarkup(
          React.createElement(MessageList, {
            bot: sampleBot,
            accounts: [sampleAccount],
            typing: false,
            restoreWaiting: false,
            messages: [
              makeMessage({ id: 'hermes_1', role: 'user', delivery: 'sent', text: 'human prompt' }),
              makeMessage({
                id: 'hermes_2',
                role: 'user',
                delivery: 'queued',
                text: 'relay queued',
                botAuthor: { name: 'RelayBot', isBot: true }
              }),
              makeMessage({ id: 'msg_q', role: 'user', delivery: 'queued', text: 'human queued' })
            ]
          })
        )

        const faceRows = html.match(/<li\b[^>]*data-face-bubble[^>]*>/g) ?? []
        expect(faceRows.some((row) => row.includes('data-message-id="hermes_1"'))).toBe(true)
        expect(faceRows.some((row) => row.includes('data-message-id="hermes_2"'))).toBe(false)
        // Human queued row has 取消发送, while bot-relay queued row must not have 插队/取消发送
        const cancelMatches = html.match(/取消发送/g) ?? []
        expect(cancelMatches).toHaveLength(1)
      } finally {
        usePrefsStore.setState({ hermesBubblePalette: prevPalette })
      }
    })

    it('switches to aroundView when matching sessionId/accountId and wires older/newer/clear buttons', () => {
      const pageSpy = vi.fn(async () => {})
      const clearSpy = vi.fn()
      useBotStore.setState({
        pageHermesAroundMessages: pageSpy,
        clearHermesAroundView: clearSpy,
        hermesAroundViews: {
          [sampleBot.id]: {
            accountId: 'acc-1',
            sessionId: 'sess-1',
            anchorRowId: 20,
            hasOlder: true,
            hasNewer: true,
            total: 120,
            offset: 10,
            messages: [
              makeMessage({ id: 'hermes_20', role: 'bot', text: 'historical anchor message' })
            ]
          }
        }
      })

      const liveMessages = [makeMessage({ id: 'hermes_99', role: 'bot', text: 'latest live message' })]
      const html = renderToStaticMarkup(
        React.createElement(MessageList, {
          bot: sampleBot,
          accounts: [sampleAccount],
          typing: false,
          restoreWaiting: false,
          messages: liveMessages
        })
      )

      expect(html).toContain('data-hermes-around-view="true"')
      // MessageList outer container must NOT carry @container (container-type: inline-size), which would offset position:fixed context menus.
      expect(html.match(/<div\b[^>]*data-hermes-around-view="true"[^>]*>/)?.[0]).not.toContain('@container')
      expect(html).toContain('historical anchor message')
      expect(html).not.toContain('latest live message')
      expect(html).toContain('加载更早消息')
      expect(html).toContain('加载更新消息')
      expect(html).toContain('回到最新消息')

      // Verify button callbacks on rendered Transcript tree
      const hooks = mockHooks()
      const listEl = (MessageList as unknown as { type: (p: unknown) => React.ReactNode }).type({
        bot: sampleBot,
        accounts: [sampleAccount],
        typing: false,
        restoreWaiting: false,
        messages: liveMessages
      })
      hooks.resetRender()
      const buttons = findElements(listEl, (el) => el.type === 'button')
      const olderBtn = buttons.find((b) => textContent(b).includes('加载更早消息'))
      const newerBtn = buttons.find((b) => textContent(b).includes('加载更新消息'))
      const backBtn = buttons.find((b) => textContent(b).includes('回到最新消息'))
      expect(olderBtn).toBeDefined()
      expect(newerBtn).toBeDefined()
      expect(backBtn).toBeDefined()
      ;(olderBtn!.props.onClick as () => void)()
      ;(newerBtn!.props.onClick as () => void)()
      ;(backBtn!.props.onClick as () => void)()
      expect(pageSpy).toHaveBeenNthCalledWith(1, sampleBot.id, 'older')
      expect(pageSpy).toHaveBeenNthCalledWith(2, sampleBot.id, 'newer')
      expect(clearSpy).toHaveBeenCalledWith(sampleBot.id)

      // Mismatched sessionId, mismatched accountId, or hermesProfileMissing falls back to live messages
      const otherSessionHtml = renderToStaticMarkup(
        React.createElement(MessageList, {
          bot: { ...sampleBot, activeSessionId: 'sess-other' },
          accounts: [sampleAccount],
          typing: false,
          restoreWaiting: false,
          messages: liveMessages
        })
      )
      expect(otherSessionHtml).not.toContain('data-hermes-around-view="true"')
      expect(otherSessionHtml).toContain('latest live message')

      const otherAccountHtml = renderToStaticMarkup(
        React.createElement(MessageList, {
          bot: { ...sampleBot, activeAccountId: 'acc-2' },
          accounts: [{ ...sampleAccount, id: 'acc-2' }],
          typing: false,
          restoreWaiting: false,
          messages: liveMessages
        })
      )
      expect(otherAccountHtml).not.toContain('data-hermes-around-view="true"')
      expect(otherAccountHtml).toContain('latest live message')

      const missingProfileAroundHtml = renderToStaticMarkup(
        React.createElement(MessageList, {
          bot: { ...sampleBot, hermesProfileMissing: true },
          accounts: [sampleAccount],
          typing: false,
          restoreWaiting: false,
          messages: liveMessages
        })
      )
      expect(missingProfileAroundHtml).not.toContain('data-hermes-around-view="true"')
      expect(missingProfileAroundHtml).toContain('latest live message')
    })
  })

  describe('HermesTimelineRail & ChatHeader', () => {
    it('does not render a 时间线 trigger button in ChatHeader (timeline lives on the side rail)', () => {
      const connectedHtml = renderToStaticMarkup(React.createElement(ChatHeader, { bot: sampleBot }))
      expect(connectedHtml).not.toContain('aria-label="时间线"')
      expect(connectedHtml).toContain('aria-label="会话操作"')

      const noSessionHtml = renderToStaticMarkup(
        React.createElement(ChatHeader, { bot: { ...sampleBot, activeSessionId: undefined } })
      )
      expect(noSessionHtml).not.toContain('aria-label="时间线"')

      useBotStore.setState({ accounts: { 'acc-1': { ...sampleAccount, status: 'offline' } } })
      const offlineHtml = renderToStaticMarkup(React.createElement(ChatHeader, { bot: sampleBot }))
      expect(offlineHtml).not.toContain('aria-label="时间线"')
    })

    it('shows ChatHeader sync pill only after 450ms for foregroundSyncing, enforces 350ms min visibility, and hides immediately on switch/typing/compacting', () => {
      vi.useFakeTimers()
      const hooks = mockHooks()
      const loadKey = hermesModelTargetKey('acc-1', 'sess-1')
      const cleanups: Array<() => void> = []
      const flush = () => {
        cleanups.push(...hooks.flushEffects())
      }
      try {
        const renderHeader = (bot: Bot = sampleBot) => {
          hooks.resetRender()
          return renderToStaticMarkup(React.createElement(ChatHeader, { bot }))
        }

        // Seed a message so ChatHeader considers the conversation populated (hasMessages = true).
        useBotStore.setState({
          messages: {
            [sampleBot.id]: [{
              id: 'hermes_1',
              botId: sampleBot.id,
              accountId: 'acc-1',
              role: 'bot',
              text: 'existing message',
              createdAt: 1000,
              delivery: 'sent'
            }]
          }
        })

        // Silent background loadingHistory must NEVER show the sync pill even after 1s.
        useHermesSessionActivity.setState({ loadingHistory: { [loadKey]: 1 }, foregroundSyncing: {} })
        renderHeader()
        flush()
        vi.advanceTimersByTime(1_000)
        expect(renderHeader()).not.toContain('data-hermes-history-syncing')

        // User-initiated foregroundSyncing stays hidden before 450ms and appears at 450ms.
        useHermesSessionActivity.setState({ loadingHistory: { [loadKey]: 1 }, foregroundSyncing: { [loadKey]: 1 } })
        renderHeader()
        flush()
        vi.advanceTimersByTime(440)
        expect(renderHeader()).not.toContain('data-hermes-history-syncing')
        vi.advanceTimersByTime(10)
        expect(renderHeader()).toContain('data-hermes-history-syncing')

        // Finishing at 500ms (50ms visible) keeps the pill for the remaining 300ms to prevent flicker.
        vi.advanceTimersByTime(50)
        useHermesSessionActivity.setState({ loadingHistory: {}, foregroundSyncing: {} })
        renderHeader()
        flush()
        expect(renderHeader()).toContain('data-hermes-history-syncing')
        vi.advanceTimersByTime(290)
        expect(renderHeader()).toContain('data-hermes-history-syncing')
        vi.advanceTimersByTime(15)
        expect(renderHeader()).not.toContain('data-hermes-history-syncing')

        // Switching sessions hides the pill on frame 0 without waiting for effects.
        useHermesSessionActivity.setState({ foregroundSyncing: { [loadKey]: 1 } })
        renderHeader()
        flush()
        vi.advanceTimersByTime(450)
        expect(renderHeader()).toContain('data-hermes-history-syncing')
        expect(renderHeader({ ...sampleBot, activeSessionId: 'sess-2' })).not.toContain('data-hermes-history-syncing')
        flush()

        // Typing or compacting hides the pill immediately.
        renderHeader(sampleBot)
        flush()
        vi.advanceTimersByTime(450)
        expect(renderHeader(sampleBot)).toContain('data-hermes-history-syncing')
        useBotStore.setState({ typing: { [sampleBot.id]: true } })
        expect(renderHeader(sampleBot)).not.toContain('data-hermes-history-syncing')
        flush()
        useBotStore.setState({ typing: {} })
        renderHeader(sampleBot)
        flush()
        vi.advanceTimersByTime(450)
        expect(renderHeader(sampleBot)).toContain('data-hermes-history-syncing')
        useHermesSessionActivity.setState({ manualCompressions: { [loadKey]: true } })
        expect(renderHeader(sampleBot)).not.toContain('data-hermes-history-syncing')
        flush()
        // Active chatActionError suppresses the floating sync pill so they never overlap.
        useHermesSessionActivity.setState({ manualCompressions: {} })
        renderHeader(sampleBot)
        flush()
        vi.advanceTimersByTime(450)
        expect(renderHeader(sampleBot)).toContain('data-hermes-history-syncing')
        useBotStore.setState({ chatActionErrors: { [sampleBot.id]: '对话同步失败，正在等待下次重试。' } })
        expect(renderHeader(sampleBot)).not.toContain('data-hermes-history-syncing')
        useBotStore.setState({ chatActionErrors: {} })
      } finally {
        for (const fn of cleanups) fn()
        useHermesSessionActivity.setState({ loadingHistory: {}, foregroundSyncing: {}, manualCompressions: {} })
        useBotStore.setState({ typing: {} })
        vi.useRealTimers()
      }
    })

    it('supports keyboard navigation (ArrowDown/Up/PageDown/PageUp/Home/End), jumpToTimelineEntry, and keepChatFocus nav exclusion', async () => {
      expect(nextTimelineActiveIndex('ArrowDown', 0, 3)).toBe(1)
      expect(nextTimelineActiveIndex('ArrowDown', 2, 3)).toBe(2)
      expect(nextTimelineActiveIndex('ArrowUp', 1, 3)).toBe(0)
      expect(nextTimelineActiveIndex('PageDown', 0, 10)).toBe(5)
      expect(nextTimelineActiveIndex('PageUp', 6, 10)).toBe(1)
      expect(nextTimelineActiveIndex('Home', 2, 3)).toBe(0)
      expect(nextTimelineActiveIndex('End', 0, 3)).toBe(2)

      const loadAroundSpy = vi.fn(async (botId: string, rowId: number) => {
        useBotStore.setState({
          hermesAroundViews: {
            [botId]: {
              accountId: 'acc-1',
              sessionId: 'sess-1',
              anchorRowId: rowId,
              hasOlder: false,
              hasNewer: false,
              total: 1,
              offset: 0,
              loading: false,
              messages: [makeMessage({ id: `hermes_${rowId}`, role: 'bot', text: 'loaded around row' })]
            }
          }
        })
      })
      const clearAroundSpy = vi.fn()
      useBotStore.setState({
        messages: { [sampleBot.id]: [makeMessage({ id: 'hermes_10', text: 'in memory' })] },
        loadHermesAroundMessage: loadAroundSpy,
        clearHermesAroundView: clearAroundSpy
      })
      const dispatchSpy = vi.fn()
      vi.stubGlobal('window', {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: dispatchSpy
      })
      vi.stubGlobal('Event', class FakeEvent { type: string; constructor(type: string) { this.type = type } })

      // 1. Entry already in state.messages -> clears aroundView and focuses directly
      expect(await jumpToTimelineEntry(sampleBot.id, 10)).toBe(true)
      expect(clearAroundSpy).toHaveBeenCalledWith(sampleBot.id)
      expect(loadAroundSpy).not.toHaveBeenCalled()
      expect(dispatchSpy).toHaveBeenCalledTimes(1)

      // 2. Entry NOT in state.messages -> awaits loadHermesAroundMessage and verifies success before focusing
      expect(await jumpToTimelineEntry(sampleBot.id, 250)).toBe(true)
      expect(loadAroundSpy).toHaveBeenCalledWith(sampleBot.id, 250)
      expect(dispatchSpy).toHaveBeenCalledTimes(2)

      // 2b. If loadHermesAroundMessage fails (error or empty), jumpToTimelineEntry returns false and does NOT focus
      loadAroundSpy.mockImplementationOnce(async (botId: string, rowId: number) => {
        useBotStore.setState({
          hermesAroundViews: {
            [botId]: {
              accountId: 'acc-1',
              sessionId: 'sess-1',
              anchorRowId: rowId,
              hasOlder: false,
              hasNewer: false,
              total: 0,
              offset: 0,
              loading: false,
              error: '网关错误',
              messages: []
            }
          }
        })
      })
      expect(await jumpToTimelineEntry(sampleBot.id, 251)).toBe(false)
      expect(dispatchSpy).toHaveBeenCalledTimes(2)

      // 3. HermesTimelineRail renders semantic <nav data-timeline-rail> with a vertical slider
      const railHtml = renderToStaticMarkup(
        React.createElement(HermesTimelineRail, {
          bot: sampleBot,
          messages: [
            makeMessage({ id: 'hermes_10', text: 'First item', createdAt: 1_700_000_000_000 }),
            makeMessage({ id: 'hermes_250', text: 'Second item', createdAt: 1_700_000_100_000 })
          ],
          atBottom: true
        })
      )
      expect(railHtml).toContain('<nav ')
      expect(railHtml).toContain('aria-label="会话时间线"')
      expect(railHtml).toContain('data-timeline-rail=""')
      expect(railHtml).toContain('role="slider"')

      // 4. keepChatFocus from shortcuts.ts must NOT steal focus when clicking inside <nav data-timeline-rail>
      class FakeElement {
        private selectors: Set<string>
        constructor(selectors: string[]) { this.selectors = new Set(selectors) }
        closest(selector: string) {
          return selector.split(',').some((part) => this.selectors.has(part.trim())) ? this : null
        }
        getClientRects() { return [{}] }
      }
      vi.stubGlobal('Element', FakeElement)
      const composer = Object.assign(new FakeElement(['textarea[data-chat-composer]:enabled']), { focus: vi.fn() })
      const railControlEl = new FakeElement(['nav', '[role="button"]'])
      let mouseHandler: ((e: unknown) => void) | undefined
      vi.stubGlobal('window', {
        addEventListener: (type: string, fn: (e: unknown) => void) => { if (type === 'mousedown') mouseHandler = fn },
        removeEventListener: vi.fn()
      })
      vi.stubGlobal('document', {
        querySelector: (selector: string) => {
          if (selector.includes('textarea[data-chat-composer]:enabled')) return composer
          return null
        }
      })
      const hooks = mockHooks()
      hooks.resetRender()
      renderToStaticMarkup(React.createElement(() => { useGlobalShortcuts(); return null }))
      hooks.flushEffects()
      mouseHandler!({ button: 0, defaultPrevented: false, target: railControlEl, preventDefault: vi.fn() })
      expect(composer.focus).not.toHaveBeenCalled()
    })
  })

  describe('ChatArea compaction descendant banner', () => {
    it('triggers checkHermesLatestDescendant, renders banner when changed, switches session, and dismisses', () => {
      vi.stubGlobal('window', {
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      })
      const checkSpy = vi.fn(async () => null)
      const switchSpy = vi.fn(async () => {})
      useBotStore.setState({
        checkHermesLatestDescendant: checkSpy,
        switchHermesSession: switchSpy,
        hermesLatestDescendants: {
          [sampleBot.id]: {
            accountId: 'acc-1',
            requestedSessionId: 'sess-1',
            sessionId: 'sess-2',
            path: ['sess-1', 'sess-2'],
            changed: true,
            checkedAt: 1_700_000_000_000
          }
        }
      })

      const hooks = mockHooks()
      const renderChatArea = () => {
        hooks.resetRender()
        return (ChatArea as unknown as { type: () => React.ReactNode }).type()
      }

      const tree = renderChatArea()
      hooks.flushEffects()
      expect(checkSpy).toHaveBeenCalledWith(sampleBot.id, 'sess-1')

      reactHookOverrides.active = null
      const html = renderToStaticMarkup(React.createElement(ChatArea))
      expect(html).toContain('data-descendant-banner')
      expect(html).toContain('此会话已压缩并续写到新会话')
      expect(html).toContain('前往最新会话')

      const buttons = findElements(tree, (el) => el.type === 'button' || el.type === Button || el.type === IconButton)
      const goBtn = buttons.find((b) => textContent(b).includes('前往最新会话'))
      const closeBtn = buttons.find((b) => b.props.label === '关闭提示' || b.props['aria-label'] === '关闭提示')
      expect(goBtn).toBeDefined()
      expect(closeBtn).toBeDefined()

      ;(goBtn!.props.onClick as () => void)()
      expect(switchSpy).toHaveBeenCalledWith(sampleBot.id, 'sess-2')

      // Dismiss hides banner (re-activate hook mocks so state persists across renderChatArea)
      const hooks2 = mockHooks()
      const treeBeforeDismiss = (ChatArea as unknown as { type: () => React.ReactNode }).type()
      hooks2.resetRender()
      const closeBtn2 = findElements(treeBeforeDismiss, (el) => el.type === 'button' || el.type === Button || el.type === IconButton)
        .find((b) => b.props.label === '关闭提示' || b.props['aria-label'] === '关闭提示')!
      ;(closeBtn2.props.onClick as () => void)()
      const dismissedTree = (ChatArea as unknown as { type: () => React.ReactNode }).type()
      const dismissedBanner = findElements(dismissedTree, (el) => el.props['data-descendant-banner'] !== undefined)
      expect(dismissedBanner).toHaveLength(0)

      reactHookOverrides.active = null

      // No banner when changed === false, accountId mismatches, or hermesProfileMissing === true
      useBotStore.setState({
        hermesLatestDescendants: {
          [sampleBot.id]: {
            accountId: 'acc-1',
            requestedSessionId: 'sess-1',
            sessionId: 'sess-2',
            path: ['sess-1'],
            changed: false,
            checkedAt: 1_700_000_000_000
          }
        }
      })
      expect(renderToStaticMarkup(React.createElement(ChatArea))).not.toContain('data-descendant-banner')

      useBotStore.setState({
        hermesLatestDescendants: {
          [sampleBot.id]: {
            accountId: 'acc-other',
            requestedSessionId: 'sess-1',
            sessionId: 'sess-2',
            path: ['sess-1', 'sess-2'],
            changed: true,
            checkedAt: 1_700_000_000_000
          }
        }
      })
      expect(renderToStaticMarkup(React.createElement(ChatArea))).not.toContain('data-descendant-banner')

      useBotStore.setState({
        bots: [{ ...sampleBot, hermesProfileMissing: true }],
        hermesLatestDescendants: {
          [sampleBot.id]: {
            accountId: 'acc-1',
            requestedSessionId: 'sess-1',
            sessionId: 'sess-2',
            path: ['sess-1', 'sess-2'],
            changed: true,
            checkedAt: 1_700_000_000_000
          }
        }
      })
      expect(renderToStaticMarkup(React.createElement(ChatArea))).not.toContain('data-descendant-banner')
    })

    it('disables ChatHeader new conversation and return-to-main actions when session creation is blocked or account is offline (P-5)', () => {
      const renderMenuItems = () => {
        reactHookOverrides.active = {
          useState: ((initial?: unknown) => [typeof initial === 'function' ? (initial as () => unknown)() : initial, () => {}]) as unknown as typeof React.useState,
          useRef: (<T,>(initial: T) => ({ current: initial })) as typeof React.useRef,
          useCallback: (<T extends Function>(fn: T) => fn) as typeof React.useCallback,
          useMemo: (<T,>(fn: () => T) => fn()) as typeof React.useMemo,
          useId: () => 'hdr',
          useEffect: () => {},
          useLayoutEffect: () => {}
        }
        try {
          const tree = (ChatHeader as unknown as { type: (p: { bot: Bot }) => React.ReactNode }).type({ bot: sampleBot })
          return findElements(tree, (el) => {
            if (el.type !== MenuItem) return false
            const label = textContent(el.props.children).trim()
            return label === '开启新对话' || label === 'New conversation' || label === '返回主对话'
          })
        } finally {
          reactHookOverrides.active = null
        }
      }

      useBotStore.setState({
        bots: [sampleBot],
        accounts: { 'acc-1': { id: 'acc-1', platformId: 'hermes', handle: 'h', displayName: 'H', status: 'online' } },
        typing: {},
        creatingHermesSessions: {},
        messages: {}
      })
      const enabledItems = renderMenuItems()
      expect(enabledItems).toHaveLength(2)
      expect(enabledItems.every((item) => item.props.disabled === false)).toBe(true)

      useBotStore.setState({ creatingHermesSessions: { [sampleBot.id]: Symbol() } })
      expect(renderMenuItems().every((item) => item.props.disabled === true)).toBe(true)

      useBotStore.setState({
        creatingHermesSessions: {},
        accounts: { 'acc-1': { id: 'acc-1', platformId: 'hermes', handle: 'h', displayName: 'H', status: 'offline' } }
      })
      expect(renderMenuItems().every((item) => item.props.disabled === true)).toBe(true)
    })
  })
})
