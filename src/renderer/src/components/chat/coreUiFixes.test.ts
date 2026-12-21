import * as React from 'react'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import { hermesConversationScope } from '@/store/prefsStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { InfoPanel } from '@/components/info/InfoPanel'
import { HermesToolProgress } from '@/components/info/HermesToolProgress'
import { ChatHeader } from './ChatHeader'
import { MessageBubble } from './MessageBubble'
import { NativeDocumentDialog, type NativeDocumentTarget } from './NativeDocumentDialog'
import { ShareConversationDialog } from './ShareConversationDialog'

const hookRuntime = vi.hoisted(() => ({
  active: null as null | {
    useState?: typeof React.useState
    useRef?: typeof React.useRef
    useMemo?: typeof React.useMemo
    useCallback?: typeof React.useCallback
    useContext?: typeof React.useContext
    useId?: typeof React.useId
    useEffect?: typeof React.useEffect
    useLayoutEffect?: typeof React.useLayoutEffect
  }
}))

vi.mock('react', async (importOriginal) => {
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
    useMemo: wrap('useMemo'),
    useCallback: wrap('useCallback'),
    useContext: wrap('useContext'),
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

vi.mock('@/store/hermesLogin', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/hermesLogin')>()
  return {
    ...real,
    useHermesLoginVersion: (accountId: string) => real.hermesLoginVersion(accountId)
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

function collect(node: ReactNode): ReactElement<Record<string, any>>[] {
  if (Array.isArray(node)) return node.flatMap(collect)
  return isValidElement<Record<string, any>>(node)
    ? [node, ...collect(node.props.children), ...collect(node.props.footer)]
    : []
}

function createHooks() {
  const states: unknown[] = []
  const refs: Array<{ current: unknown }> = []
  const callbacks: Array<{ deps?: readonly unknown[]; fn: unknown }> = []
  const effects: Array<{ deps?: readonly unknown[]; cleanup?: () => void }> = []
  const layoutEffects: Array<{ deps?: readonly unknown[]; cleanup?: () => void }> = []
  let sIdx = 0
  let rIdx = 0
  let cIdx = 0
  let eIdx = 0
  let lIdx = 0
  let idIdx = 0

  hookRuntime.active = {
    useState: ((init: unknown) => {
      const i = sIdx++
      if (!(i in states)) states[i] = typeof init === 'function' ? (init as () => unknown)() : init
      return [states[i], (next: unknown) => {
        states[i] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[i]) : next
      }]
    }) as typeof React.useState,
    useRef: ((init: unknown) => {
      const i = rIdx++
      if (!(i in refs)) refs[i] = { current: init }
      return refs[i]!
    }) as typeof React.useRef,
    useMemo: ((fn: () => unknown) => fn()) as typeof React.useMemo,
    useCallback: ((cb: unknown, deps?: readonly unknown[]) => {
      const i = cIdx++
      const prev = callbacks[i]
      if (prev && deps && prev.deps?.every((d, idx) => Object.is(d, deps[idx]))) return prev.fn
      callbacks[i] = { deps, fn: cb }
      return cb
    }) as typeof React.useCallback,
    useContext: ((ctx: React.Context<unknown>) => (ctx as unknown as { _currentValue?: unknown })._currentValue) as typeof React.useContext,
    useId: (() => `id-${idIdx++}`) as typeof React.useId,
    useEffect: ((effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const i = eIdx++
      const prev = effects[i]
      if (prev && deps && prev.deps?.every((d, idx) => Object.is(d, deps[idx]))) return
      prev?.cleanup?.()
      effects[i] = { deps, cleanup: effect() || undefined }
    }) as typeof React.useEffect,
    useLayoutEffect: ((effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const i = lIdx++
      const prev = layoutEffects[i]
      if (prev && deps && prev.deps?.every((d, idx) => Object.is(d, deps[idx]))) return
      prev?.cleanup?.()
      layoutEffects[i] = { deps, cleanup: effect() || undefined }
    }) as typeof React.useLayoutEffect
  }

  return {
    reset() {
      sIdx = 0
      rIdx = 0
      cIdx = 0
      eIdx = 0
      lIdx = 0
      idIdx = 0
    },
    cleanup() {
      effects.forEach(e => e.cleanup?.())
      layoutEffects.forEach(e => e.cleanup?.())
      hookRuntime.active = null
    }
  }
}

const baseBot: Bot = {
  id: 'bot-core',
  name: 'Hermes Bot',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g1',
  accountIds: ['acc-core'],
  activeAccountId: 'acc-core',
  activeSessionId: 'sess-core',
  hermesFace: { profile: 'default', group: 'g1', title: 'Hermes Bot', shape: 'round', color: 'ink', animated: true },
  memory: [],
  notes: '',
  createdAt: 0,
  unread: 0
}

const baseAccount: BotAccount = {
  id: 'acc-core',
  platformId: 'hermes',
  displayName: 'Core',
  handle: 'core',
  status: 'online'
}

describe('Core UI bug fixes (R2-P1-6, R2-P1-9, R2-P1-10, R2-P2-3, R4-Build-2, R4-Build-6)', () => {
  const initialState = useBotStore.getState()

  afterEach(() => {
    hookRuntime.active = null
    useBotStore.setState(initialState)
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('R2-P1-6: gates ShareConversationDialog olderOffset and sets error when loadEarlier resolves with offset still pending', async () => {
    const listeners = new Map<string, (e: Event) => void>()
    vi.stubGlobal('window', {
      addEventListener: (type: string, fn: (e: Event) => void) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type)
    })

    const apiKeyBot: Bot = { ...baseBot, hermesFace: undefined }
    const apiScope = hermesConversationScope(apiKeyBot)
    const dashScope = hermesConversationScope(baseBot)
    const loadEarlierHermesChat = vi.fn(async () => 0)
    useBotStore.setState({
      bots: [apiKeyBot],
      hermesHistoryOffsets: { [apiScope]: 10, [dashScope]: 10 },
      hermesHistoryBackfilled: {},
      loadEarlierHermesChat
    })

    const msg: ChatMessage = { id: 'm1', botId: baseBot.id, accountId: baseBot.activeAccountId, role: 'bot', text: 'hello', createdAt: 1 }

    const hooks1 = createHooks()
    const renderApi = () => {
      hooks1.reset()
      return ShareConversationDialog({ bot: apiKeyBot, messages: [msg] })
    }
    renderApi()
    listeners.get('hermes-bot:open-share')?.({ detail: { botId: apiKeyBot.id } } as unknown as Event)
    const apiNodes = collect(renderApi())
    expect(loadEarlierHermesChat).not.toHaveBeenCalled()
    expect(apiNodes.find(el => String(el.props.children).includes('正在加载完整会话'))).toBeUndefined()
    hooks1.cleanup()

    useBotStore.setState({
      bots: [baseBot],
      hermesHistoryOffsets: { [dashScope]: 10 },
      hermesHistoryBackfilled: {},
      loadEarlierHermesChat
    })
    const hooks2 = createHooks()
    const renderDash = () => {
      hooks2.reset()
      return ShareConversationDialog({ bot: baseBot, messages: [msg] })
    }
    renderDash()
    listeners.get('hermes-bot:open-share')?.({ detail: { botId: baseBot.id } } as unknown as Event)
    renderDash()
    expect(loadEarlierHermesChat).toHaveBeenCalledWith(baseBot.id, true)
    await new Promise(resolve => setTimeout(resolve, 0))
    const afterResolve = collect(renderDash())
    expect(afterResolve.find(el => el.props.children === '重新加载完整会话')).toBeDefined()
    hooks2.cleanup()
  })

  it('R2-P1-9: InfoPanel keys HermesToolProgress by loginVersion and ToolDetailDialog discards stale login responses', async () => {
    const rpcResolvers: Array<(v: unknown) => void> = []
    vi.stubGlobal('window', {
      electron: {
        hermes: {
          rpc: vi.fn(() => new Promise(resolve => { rpcResolvers.push(resolve) }))
        }
      }
    })
    useBotStore.setState({
      bots: [baseBot],
      accounts: { [baseAccount.id]: baseAccount },
      selectedBotId: baseBot.id,
      infoPanelOpen: true,
      messages: {
        [baseBot.id]: [{
          id: 'm1', botId: baseBot.id, accountId: baseBot.activeAccountId, role: 'bot', text: '', createdAt: 1,
          tools: [{ id: 'tool-1', name: 'run', status: 'completed', summary: 'old' }]
        }]
      }
    })

    const infoHooks = createHooks()
    const renderProgressKey = () => {
      infoHooks.reset()
      const panelEl = InfoPanel() as ReactElement<Record<string, any>>
      const openEl = (panelEl.type as (p: Record<string, any>) => ReactNode)(panelEl.props)
      const nodes = collect(openEl)
      const tabsEl = nodes.find(el => typeof el.type === 'function' && 'tabs' in el.props && 'onChange' in el.props)
      if (tabsEl && tabsEl.props.tab !== 'progress') {
        tabsEl.props.onChange('progress')
        infoHooks.reset()
        const panelEl2 = InfoPanel() as ReactElement<Record<string, any>>
        const openEl2 = (panelEl2.type as (p: Record<string, any>) => ReactNode)(panelEl2.props)
        return collect(openEl2).find(el => el.props.bot === baseBot && typeof el.key === 'string' && el.key.startsWith('['))?.key
      }
      return nodes.find(el => el.props.bot === baseBot && typeof el.key === 'string' && el.key.startsWith('['))?.key
    }
    const keyBefore = renderProgressKey()
    invalidateHermesLogin([baseBot.activeAccountId])
    const keyAfter = renderProgressKey()
    expect(keyBefore).toBeTruthy()
    expect(keyAfter).toBeTruthy()
    expect(keyAfter).not.toBe(keyBefore)
    infoHooks.cleanup()

    const hooks = createHooks()
    const renderProgress = () => {
      hooks.reset()
      return HermesToolProgress({ bot: baseBot })
    }
    const progressNodes = collect(renderProgress())
    const triggerBtn = progressNodes.find(el => el.props['aria-haspopup'] === 'dialog')!
    triggerBtn.props.onClick({ currentTarget: {} })
    const withDialog = collect(renderProgress())
    const detailEl = withDialog.find(el => typeof el.type === 'function' && 'row' in el.props)!
    hooks.cleanup()

    const detailHooks = createHooks()
    const renderDetail = () => {
      detailHooks.reset()
      return (detailEl.type as (p: Record<string, any>) => ReactNode)(detailEl.props)
    }
    renderDetail()
    expect(rpcResolvers).toHaveLength(1)
    invalidateHermesLogin([baseBot.activeAccountId])
    rpcResolvers[0]!({ ok: true, data: { name: 'run', output: 'STALE_SECRET_OUTPUT', status: 'completed' } })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(JSON.stringify(renderDetail())).not.toContain('STALE_SECRET_OUTPUT')
    detailHooks.cleanup()
  })

  it('R2-P1-10 + R2-P2-3: NativeDocumentDialog reloads/discards on login change and hides collapse button on modal targets', async () => {
    const rpcResolvers: Array<(v: unknown) => void> = []
    vi.stubGlobal('window', {
      electron: {
        hermes: {
          rpc: vi.fn(() => new Promise(resolve => { rpcResolvers.push(resolve) }))
        }
      }
    })

    const modalTarget: NativeDocumentTarget = {
      accountId: 'acc-doc',
      platformId: 'hermes',
      workspaceMode: 'fs',
      title: 'notes.md',
      path: 'workspace/notes.md'
    }
    const hooks = createHooks()
    const renderModal = (target: NativeDocumentTarget) => {
      hooks.reset()
      const wrapper = NativeDocumentDialog({ target, onClose: vi.fn() }) as ReactElement<Record<string, any>>
      const fetching = (wrapper.type as (p: Record<string, any>) => ReactElement<Record<string, any>>)(wrapper.props)
      return (fetching.type as (p: Record<string, any>) => ReactElement<Record<string, any>>)(fetching.props)
    }

    const first = collect(renderModal(modalTarget))
    expect(first.find(el => el.props.title === '收起至侧栏')).toBeUndefined()
    expect(rpcResolvers).toHaveLength(1)

    invalidateHermesLogin(['acc-doc'])
    rpcResolvers[0]!({ ok: true, data: { path: 'workspace/notes.md', text: 'OLD_GATEWAY_TEXT', binary: false, byteSize: 16, language: 'markdown', mimeType: 'text/markdown', truncated: false } })
    await new Promise(resolve => setTimeout(resolve, 0))
    const afterLogin = collect(renderModal(modalTarget))
    expect(JSON.stringify(afterLogin)).not.toContain('OLD_GATEWAY_TEXT')
    expect(rpcResolvers).toHaveLength(2)

    const paneTarget: NativeDocumentTarget = {
      accountId: 'acc-doc',
      title: '回复正文',
      markdown: '# Hello',
      presentation: 'pane'
    }
    const paneNodes = collect(renderModal(paneTarget))
    expect(paneNodes.find(el => el.props.title === '收起至侧栏')).toBeDefined()
    hooks.cleanup()
  })

  it('R2-P2-3 + R4-Build-2: MessageBubble sets presentation: pane for API-key 右侧阅读 and gates onContextMenu properly', () => {
    const setActiveDocument = vi.fn()
    useBotStore.setState({ setActiveDocument })

    const hooks1 = createHooks()
    const BubbleFn = (MessageBubble as unknown as { type: (p: Record<string, any>) => ReactElement<Record<string, any>> }).type
    const botMsg: ChatMessage = { id: 'm-api', botId: 'b1', accountId: 'acc-api', role: 'bot', text: '# API Reply', createdAt: 1 }
    const apiTree = BubbleFn({
      message: botMsg,
      botPlatform: 'hermes',
      hasHermesFace: false,
      botActiveSessionId: 'sess-1',
      botProfileMissing: false,
      canWriteGateway: true,
      isFirstInRun: true,
      isLastInRun: true
    })
    const readerItem = collect(apiTree).find(el => Array.isArray(el.props.children) && el.props.children.includes('右侧阅读'))
    expect(readerItem).toBeDefined()
    readerItem!.props.onSelect()
    expect(setActiveDocument).toHaveBeenCalledWith(expect.objectContaining({
      title: 'API Reply',
      replyId: undefined,
      presentation: 'pane'
    }))

    class FakeElement {
      constructor(private editable: boolean) {}
      closest(selector: string) {
        return this.editable && selector.includes('textarea') ? this : null
      }
    }
    vi.stubGlobal('Element', FakeElement)
    const preventDefaultEditable = vi.fn()
    apiTree.props.onContextMenu({
      target: new FakeElement(true),
      clientX: 10,
      clientY: 20,
      preventDefault: preventDefaultEditable
    })
    expect(preventDefaultEditable).not.toHaveBeenCalled()
    hooks1.cleanup()

    const hooks2 = createHooks()
    const emptyMsg: ChatMessage = { id: 'm-empty', botId: 'b1', accountId: 'acc-api', role: 'user', text: '', createdAt: 1, delivery: 'sending' }
    const emptyTree = BubbleFn({
      message: emptyMsg,
      botPlatform: 'hermes',
      hasHermesFace: false,
      botActiveSessionId: undefined,
      botProfileMissing: false,
      canWriteGateway: false,
      isFirstInRun: true,
      isLastInRun: true
    })
    expect(emptyTree.props.onContextMenu).toBeUndefined()
    hooks2.cleanup()
  })

  it('R4-Build-6: ChatHeader deduplicates synchronous workspace submits and ignores repeated Enter keydown', async () => {
    let resolveRpc!: (v: unknown) => void
    const rpc = vi.fn(() => new Promise(resolve => { resolveRpc = resolve }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    useBotStore.setState({
      bots: [baseBot],
      accounts: { [baseAccount.id]: baseAccount }
    })

    const hooks = createHooks()
    const HeaderFn = (ChatHeader as unknown as { type: (p: { bot: Bot }) => ReactNode }).type
    const render = () => {
      hooks.reset()
      return HeaderFn({ bot: baseBot })
    }

    const openBtn = collect(render()).find(el => 'data-session-workspace-btn' in el.props)!
    openBtn.props.onClick()
    const input = collect(render()).find(el => el.type === 'input' && el.props['aria-label'] === '会话工作目录路径')!
    input.props.onChange({ target: { value: '/tmp/project' } })

    const updatedNodes = collect(render())
    const updatedInput = updatedNodes.find(el => el.type === 'input' && el.props['aria-label'] === '会话工作目录路径')!
    const submitBtn = updatedNodes.find(el => el.props.children === '切换目录')!

    const preventRepeat = vi.fn()
    updatedInput.props.onKeyDown({ key: 'Enter', repeat: true, nativeEvent: { isComposing: false }, preventDefault: preventRepeat })
    expect(rpc).not.toHaveBeenCalled()
    expect(preventRepeat).not.toHaveBeenCalled()

    submitBtn.props.onClick()
    submitBtn.props.onClick()
    expect(rpc).toHaveBeenCalledTimes(1)

    resolveRpc({ ok: true, data: { cwd: '/tmp/project' } })
    await new Promise(resolve => setTimeout(resolve, 0))
    hooks.cleanup()
  })
})
