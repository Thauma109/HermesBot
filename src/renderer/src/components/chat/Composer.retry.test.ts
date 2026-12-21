import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import type { HermesChatRpcRequest, HermesRpcResponse } from '@shared/ipc'
import { useBotStore } from '@/store/botStore'
import { useHermesSessionActivity } from '@/store/hermesSessionActivity'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { Composer } from './Composer'
import { LocalMessageRecovery } from './LocalMessageRecovery'
import type { useVoiceInput } from './useVoiceInput'
import { composerDrafts, composerScope, saveComposerDraft } from './composerDrafts'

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

vi.mock('@/store/hermesLogin', async (original) => {
  const actual = await original<typeof import('@/store/hermesLogin')>()
  return { ...actual, useHermesLoginVersion: actual.hermesLoginVersion }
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

function mockHooks() {
  const states: unknown[] = []
  const refs: Array<{ current: unknown }> = []
  let stateIdx = 0
  let refIdx = 0
  let idIdx = 0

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
    useId: (() => `retry-test-id-${idIdx++}`) as typeof React.useId,
    useEffect: (() => undefined) as typeof React.useEffect,
    useLayoutEffect: (() => undefined) as typeof React.useLayoutEffect
  }

  return {
    resetRender: () => {
      stateIdx = 0
      refIdx = 0
      idIdx = 0
    }
  }
}

const sampleAccount: BotAccount = {
  id: 'acc-retry',
  platformId: 'hermes',
  displayName: 'Local Gateway',
  handle: 'hermes',
  status: 'online'
}

const sampleBot: Bot = {
  id: 'bot-retry',
  name: 'Hermes Retry',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g-1',
  accountIds: [sampleAccount.id],
  activeAccountId: sampleAccount.id,
  activeSessionId: 'sess-retry',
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
  createdAt: 1_700_000_000_000,
  unread: 0
}

const scope = composerScope(sampleBot)

function seedHistory() {
  const messages: ChatMessage[] = [
    { id: 'hermes_1', botId: sampleBot.id, accountId: sampleAccount.id, role: 'user', text: 'first prompt', createdAt: 1, delivery: 'sent' },
    { id: 'hermes_2', botId: sampleBot.id, accountId: sampleAccount.id, role: 'bot', text: 'first reply', createdAt: 2 },
    { id: 'hermes_3', botId: sampleBot.id, accountId: sampleAccount.id, role: 'user', text: 'retry me', createdAt: 3, delivery: 'sent' },
    { id: 'hermes_4', botId: sampleBot.id, accountId: sampleAccount.id, role: 'bot', text: 'old reply', createdAt: 4 }
  ]
  useBotStore.setState({
    bots: [sampleBot],
    accounts: { [sampleAccount.id]: sampleAccount },
    selectedBotId: sampleBot.id,
    messages: { [sampleBot.id]: messages },
    typing: {},
    activity: {},
    chatActionErrors: {},
    chatActionNotices: {},
    hermesAroundViews: {},
    deletedHermesSessions: new Map(),
    hermesReplies: {},
    hermesQueueHeld: {},
    replyingTo: {}
  })
}

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))

describe('Composer /retry early unlock on prompt acceptance', () => {
  beforeEach(() => {
    useBotStore.getState().clearHermesSessionCache()
    useHermesSessionActivity.getState().reset()
    seedHistory()
    saveComposerDraft(scope, '')
  })

  afterEach(() => {
    reactHookOverrides.active = null
    saveComposerDraft(scope, '')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it.each([
    ['/undo', 'bot', true], ['/retry', 'bot', true], ['/undo', 'session', true], ['/retry', 'session', true],
    ['/undo', 'retyped', true], ['/retry', 'retyped', true],
    ['/undo', 'bot', false], ['/retry', 'bot', false], ['/undo', 'session', false], ['/retry', 'session', false],
    ['/undo', 'retyped', false], ['/retry', 'retyped', false]
  ] as const)('only consumes committed %s after returning (%s, committed=%s)', async (command, path, committed) => {
    let confirm!: (result: HermesRpcResponse) => void
    const targets: number[] = []
    const rpc = vi.fn(async (req: HermesChatRpcRequest): Promise<HermesRpcResponse> => {
      if (req.op === 'rewindSession') {
        targets.push(req.targetMessageId)
        return new Promise(resolve => { confirm = resolve })
      }
      return { ok: true, data: { messages: [
        { id: 'hermes_1', role: 'user', text: 'first prompt', createdAt: 1 },
        { id: 'hermes_2', role: 'assistant', text: 'first reply', createdAt: 2 }
      ], nextOffset: null } }
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const send = vi.spyOn(hermesAdapter, 'sendMessage').mockRejectedValue(new Error('Unexpected send'))
    useBotStore.setState({ bots: [sampleBot, { ...sampleBot, id: 'other', activeSessionId: 'other-session' }] })
    saveComposerDraft(scope, command)
    let hooks = mockHooks()
    const input = () => {
      hooks.resetRender()
      const tree = Composer({ bot: sampleBot, account: sampleAccount, onSend: vi.fn(), onConnect: vi.fn(),
        pendingRewind: useBotStore.getState().pendingSessionRewind(sampleBot.id) })
      return findElements(tree, el => el.type === 'textarea')[0]!.props
    }
    const enter = () => (input().onKeyDown as (event: object) => void)({ key: 'Enter', nativeEvent: {}, preventDefault: vi.fn() })
    enter()
    expect(targets).toEqual([3])
    if (path === 'session') {
      await useBotStore.getState().switchHermesSession(sampleBot.id, 'other-session')
      await useBotStore.getState().switchHermesSession(sampleBot.id, sampleBot.activeSessionId!)
    } else {
      useBotStore.getState().selectBot('other')
      useBotStore.getState().selectBot(sampleBot.id)
    }
    hooks = mockHooks()
    expect(input().value).toBe(command)
    if (path === 'retyped') {
      const change = (value: string) => (input().onChange as (event: object) => void)({ target: { value } })
      change('')
      change(command)
    }
    confirm(committed
      ? { ok: true, data: { sessionId: sampleBot.activeSessionId, targetMessageId: 3, rewoundCount: 2, targetText: 'retry me' } }
      : { ok: false, status: 409, message: 'session busy' })
    await flush()
    const keep = !committed || path === 'retyped'
    expect(input().value).toBe(keep ? command : '')
    expect(composerDrafts.get(scope)).toBe(keep ? command : undefined)
    if (!keep) enter()
    expect(targets).toEqual([3])
    expect(send).not.toHaveBeenCalled()
  })

  it('unlocks Composer and clears "/retry" as soon as onAccepted fires while streaming is still pending, allowing steer and /stop', async () => {
    const rpc = vi.fn(async (req: HermesChatRpcRequest): Promise<HermesRpcResponse> => {
      if (req.op === 'rewindSession') {
        return { ok: true, data: { sessionId: sampleBot.activeSessionId, targetMessageId: 3, rewoundCount: 2, targetText: 'retry me' } }
      }
      if (req.op === 'getSessionMessages') {
        return { ok: false, status: 503, message: 'unavailable' }
      }
      throw new Error(`Unexpected RPC ${req.op}`)
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    let fireAccepted!: () => void
    let finishStream!: () => void
    const sendSpy = vi.spyOn(hermesAdapter, 'sendMessage').mockImplementation(
      (req) =>
        new Promise((resolve) => {
          fireAccepted = () => req.onAccepted?.(sampleBot.activeSessionId)
          finishStream = () => resolve({ messageId: 'ok', acceptedAt: Date.now(), sessionId: sampleBot.activeSessionId })
        })
    )

    saveComposerDraft(scope, '/retry')
    const onSend = vi.fn()
    const onCancel = vi.fn()
    const hooks = mockHooks()
    let typing = false
    const render = () => {
      hooks.resetRender()
      return Composer({ bot: sampleBot, account: sampleAccount, typing, onSend, onCancel, onConnect: vi.fn() })
    }
    const textarea = (tree: React.ReactNode) => findElements(tree, el => el.type === 'textarea')[0]!.props
    const pressEnter = (tree: React.ReactNode) =>
      (textarea(tree).onKeyDown as (event: object) => void)({ key: 'Enter', nativeEvent: {}, preventDefault: vi.fn() })
    const setDraft = (tree: React.ReactNode, value: string) =>
      (textarea(tree).onChange as (event: object) => void)({ target: { value } })

    pressEnter(render())
    // Immediately locked with command banner while rewind/send starts
    expect(textContent(render())).toContain('正在执行 Hermes 命令')
    await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1))

    // Still locked before gateway accepts
    expect(textContent(render())).toContain('正在执行 Hermes 命令')
    expect(composerDrafts.get(scope)).toBe('/retry')

    // Gateway accepts the regenerated prompt while the reply is still streaming
    fireAccepted()
    typing = true
    const afterAccept = render()
    expect(textContent(afterAccept)).not.toContain('正在执行 Hermes 命令')
    expect(textarea(afterAccept).value).toBe('')
    expect(composerDrafts.has(scope)).toBe(false)

    // User can immediately steer / queue while streaming is still pending
    setDraft(render(), '补充一个要求')
    pressEnter(render())
    expect(onSend).toHaveBeenCalledWith('补充一个要求', [], expect.any(String))

    // User can also immediately run /stop while streaming is still pending
    setDraft(render(), '/stop')
    pressEnter(render())
    expect(onCancel).toHaveBeenCalledTimes(1)

    // Finish the regenerated reply stream
    finishStream()
    await flush()
  })

  it('preserves a newer draft and newer command started while the regenerated reply streams', async () => {
    let resolveModel!: (res: HermesRpcResponse) => void
    const modelPromise = new Promise<HermesRpcResponse>(resolve => { resolveModel = resolve })
    const rpc = vi.fn(async (req: HermesChatRpcRequest): Promise<HermesRpcResponse> => {
      if (req.op === 'rewindSession') {
        return { ok: true, data: { sessionId: sampleBot.activeSessionId, targetMessageId: 3, rewoundCount: 2, targetText: 'retry me' } }
      }
      if (req.op === 'getSessionMessages') {
        return { ok: false, status: 503, message: 'unavailable' }
      }
      if (req.op === 'sessionModel') {
        return modelPromise
      }
      throw new Error(`Unexpected RPC ${req.op}`)
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    let fireAccepted!: () => void
    let finishStream!: () => void
    const sendSpy = vi.spyOn(hermesAdapter, 'sendMessage').mockImplementation(
      (req) =>
        new Promise((resolve) => {
          fireAccepted = () => req.onAccepted?.(sampleBot.activeSessionId)
          finishStream = () => resolve({ messageId: 'ok', acceptedAt: Date.now(), sessionId: sampleBot.activeSessionId })
        })
    )

    saveComposerDraft(scope, '/retry')
    const hooks = mockHooks()
    const render = () => {
      hooks.resetRender()
      return Composer({ bot: sampleBot, account: sampleAccount, typing: false, onSend: vi.fn(), onConnect: vi.fn() })
    }
    const textarea = (tree: React.ReactNode) => findElements(tree, el => el.type === 'textarea')[0]!.props
    const pressEnter = (tree: React.ReactNode) =>
      (textarea(tree).onKeyDown as (event: object) => void)({ key: 'Enter', nativeEvent: {}, preventDefault: vi.fn() })
    const setDraft = (tree: React.ReactNode, value: string) =>
      (textarea(tree).onChange as (event: object) => void)({ target: { value } })

    pressEnter(render())
    await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1))

    // Accept /retry -> unlocks Composer and clears "/retry"
    fireAccepted()
    expect(composerDrafts.has(scope)).toBe(false)

    // User starts a new /model command (stays in flight) AND types a newer draft while /retry stream is still running
    setDraft(render(), '/model')
    pressEnter(render())
    expect(textContent(render())).toContain('正在执行 Hermes 命令')
    setDraft(render(), '下一轮要问的问题')
    expect(composerDrafts.get(scope)).toBe('下一轮要问的问题')

    // Now the earlier /retry streaming reply completes -> MUST NOT wipe the newer draft or unlock the in-flight /model command!
    finishStream()
    await flush()

    const afterStreamDone = render()
    expect(textarea(afterStreamDone).value).toBe('下一轮要问的问题')
    expect(composerDrafts.get(scope)).toBe('下一轮要问的问题')
    expect(textContent(afterStreamDone)).toContain('正在执行 Hermes 命令')

    // Complete /model cleanly
    resolveModel({ ok: true, data: { id: 'gpt-5', provider: 'openai' } })
    await flush()
    expect(textContent(render())).not.toContain('正在执行 Hermes 命令')
    expect(composerDrafts.get(scope)).toBe('下一轮要问的问题')
  })

  it('preserves user edits made before onAccepted fires while still unlocking Composer on acceptance', async () => {
    const rpc = vi.fn(async (req: HermesChatRpcRequest): Promise<HermesRpcResponse> => {
      if (req.op === 'rewindSession') {
        return { ok: true, data: { sessionId: sampleBot.activeSessionId, targetMessageId: 3, rewoundCount: 2, targetText: 'retry me' } }
      }
      if (req.op === 'getSessionMessages') {
        return { ok: false, status: 503, message: 'unavailable' }
      }
      throw new Error(`Unexpected RPC ${req.op}`)
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    let fireAccepted!: () => void
    let finishStream!: () => void
    const sendSpy = vi.spyOn(hermesAdapter, 'sendMessage').mockImplementation(
      (req) =>
        new Promise((resolve) => {
          fireAccepted = () => req.onAccepted?.(sampleBot.activeSessionId)
          finishStream = () => resolve({ messageId: 'ok', acceptedAt: Date.now(), sessionId: sampleBot.activeSessionId })
        })
    )

    saveComposerDraft(scope, '/retry')
    const hooks = mockHooks()
    const render = () => {
      hooks.resetRender()
      return Composer({ bot: sampleBot, account: sampleAccount, typing: false, onSend: vi.fn(), onConnect: vi.fn() })
    }
    const textarea = (tree: React.ReactNode) => findElements(tree, el => el.type === 'textarea')[0]!.props
    const pressEnter = (tree: React.ReactNode) =>
      (textarea(tree).onKeyDown as (event: object) => void)({ key: 'Enter', nativeEvent: {}, preventDefault: vi.fn() })
    const setDraft = (tree: React.ReactNode, value: string) =>
      (textarea(tree).onChange as (event: object) => void)({ target: { value } })

    pressEnter(render())
    await vi.waitFor(() => expect(sendSpy).toHaveBeenCalledTimes(1))

    // User edits draft before gateway accepts
    setDraft(render(), '先写好下一句')
    fireAccepted()
    const afterAccept = render()
    expect(textContent(afterAccept)).not.toContain('正在执行 Hermes 命令')
    expect(textarea(afterAccept).value).toBe('先写好下一句')
    expect(composerDrafts.get(scope)).toBe('先写好下一句')

    finishStream()
    await flush()
    expect(textarea(render()).value).toBe('先写好下一句')
    expect(composerDrafts.get(scope)).toBe('先写好下一句')
  })

  it('still surfaces pre-acceptance failure and preserves "/retry" draft', async () => {
    const rpc = vi.fn(async (req: HermesChatRpcRequest): Promise<HermesRpcResponse> => {
      if (req.op === 'rewindSession') {
        return { ok: false, status: 409, message: 'session busy right now' }
      }
      throw new Error(`Unexpected RPC ${req.op}`)
    })
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    const sendSpy = vi.spyOn(hermesAdapter, 'sendMessage')

    saveComposerDraft(scope, '/retry')
    const hooks = mockHooks()
    const render = () => {
      hooks.resetRender()
      return Composer({ bot: sampleBot, account: sampleAccount, typing: false, onSend: vi.fn(), onConnect: vi.fn() })
    }
    const textarea = (tree: React.ReactNode) => findElements(tree, el => el.type === 'textarea')[0]!.props
    const pressEnter = (tree: React.ReactNode) =>
      (textarea(tree).onKeyDown as (event: object) => void)({ key: 'Enter', nativeEvent: {}, preventDefault: vi.fn() })

    pressEnter(render())
    await flush()

    expect(sendSpy).not.toHaveBeenCalled()
    const afterFailure = render()
    expect(textContent(afterFailure)).toContain('session busy right now')
    expect(textContent(afterFailure)).not.toContain('正在执行 Hermes 命令')
    expect(textarea(afterFailure).value).toBe('/retry')
    expect(composerDrafts.get(scope)).toBe('/retry')
  })
})

describe('Composer dictation and temporary draft recovery', () => {
  const temporary = composerScope({ id: sampleBot.id, activeAccountId: sampleAccount.id })

  afterEach(() => {
    reactHookOverrides.active = null
    saveComposerDraft(scope, '')
    saveComposerDraft(temporary, '')
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('keeps the unsent draft separate through microphone permission, recording, transcribing and retry', async () => {
    seedHistory()
    saveComposerDraft(temporary, '单独保留的草稿')
    vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } })
    vi.stubGlobal('window', { electron: { hermes: { rpc: async () => ({ ok: false, message: '请重试' }) } } })
    vi.stubGlobal('MediaRecorder', class {
      state = 'inactive'
      ondataavailable?: (event: { data: Blob }) => void
      onstop?: () => void
      start() { this.state = 'recording' }
      stop() {
        this.state = 'inactive'
        this.ondataavailable?.({ data: new Blob(['fixture']) })
        this.onstop?.()
      }
    })
    vi.stubGlobal('FileReader', class {
      result = 'data:audio/webm;base64,AQID'
      onload?: () => void
      readAsDataURL() { this.onload?.() }
    })
    const hooks = mockHooks()
    const render = () => {
      hooks.resetRender()
      const tree = Composer({ bot: sampleBot, account: sampleAccount, onSend: vi.fn(), onConnect: vi.fn() })
      const voice = findElements(tree, el => !!el.props.voice)[0]!.props.voice as ReturnType<typeof useVoiceInput>
      const recovery = findElements(tree, el => el.type === LocalMessageRecovery)[0]!.props
      const controls = LocalMessageRecovery(recovery as React.ComponentProps<typeof LocalMessageRecovery>)
      const restore = findElements(controls, el => el.props.children === '恢复到当前对话')[0]!.props
      return { voice, restore }
    }
    expect(render().restore.disabled).toBe(false)
    const opening = render().voice.toggleVoiceInput()
    expect(render().restore.disabled).toBe(true)
    await opening
    expect(render().voice.recording).toBe(true)
    expect(render().restore.disabled).toBe(true)
    await render().voice.toggleVoiceInput()
    expect(render().restore.disabled).toBe(true)
    await flush()
    expect(render().voice.retryAudio).toBeInstanceOf(Blob)
    expect(render().restore.disabled).toBe(true)
    expect(composerDrafts.get(temporary)).toBe('单独保留的草稿')
    render().voice.cancelVoice()
    const { restore } = render()
    expect(restore.disabled).toBe(false)
    ;(restore.onClick as () => void)()
    expect(composerDrafts.get(scope)).toBe('单独保留的草稿')
    expect(composerDrafts.has(temporary)).toBe(false)
  })
})
