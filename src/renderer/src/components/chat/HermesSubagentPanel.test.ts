import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import type { Bot, ChatMessage } from '@/types'
import { HermesSubagentPanel } from './HermesSubagentPanel'

const hookRuntime = vi.hoisted(() => ({
  active: null as null | {
    useState?: typeof React.useState
    useRef?: typeof React.useRef
    useMemo?: typeof React.useMemo
    useEffect?: typeof React.useEffect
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
    useEffect: wrap('useEffect')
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

describe('HermesSubagentPanel loginVersion isolation', () => {
  const initialMessages = useBotStore.getState().messages

  afterEach(() => {
    hookRuntime.active = null
    useBotStore.setState({ messages: initialMessages })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('discards stale getSessionToolDetail recovery results when gateway login changes', async () => {
    const bot: Bot = {
      id: 'bot-sub',
      name: 'Sub Bot',
      emoji: '',
      description: '',
      platformId: 'hermes',
      groupId: 'g',
      accountIds: ['acc-sub'],
      activeAccountId: 'acc-sub',
      activeSessionId: 'sess-sub',
      hermesFace: { profile: 'default', group: 'g', title: 'Sub Bot', shape: 'round', color: 'ink', animated: true },
      memory: [],
      notes: '',
      createdAt: 0,
      unread: 0
    }
    const msg: ChatMessage = {
      id: 'm1',
      botId: bot.id,
      accountId: bot.activeAccountId,
      role: 'bot',
      text: '',
      createdAt: 1,
      tools: [{ id: 'tool-del-1', name: 'delegate_task', status: 'running' }]
    }
    useBotStore.setState({ messages: { [bot.id]: [msg] } })

    const resolvers: Array<(v: unknown) => void> = []
    const rpc = vi.fn(() => new Promise(resolve => { resolvers.push(resolve) }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })
    vi.stubGlobal('document', {
      hidden: true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    })

    const states: unknown[] = []
    const refs: Array<{ current: unknown }> = []
    const effects: Array<{ deps?: readonly unknown[]; cleanup?: () => void }> = []
    let sIdx = 0
    let rIdx = 0
    let eIdx = 0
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
      useEffect: ((effect: () => void | (() => void), deps?: readonly unknown[]) => {
        const i = eIdx++
        const prev = effects[i]
        if (prev && deps && prev.deps?.every((d, idx) => Object.is(d, deps[idx]))) return
        prev?.cleanup?.()
        effects[i] = { deps, cleanup: effect() || undefined }
      }) as typeof React.useEffect
    }

    const PanelMemo = HermesSubagentPanel as unknown as { type: (p: { bot: Bot }) => React.ReactNode }
    const render = () => {
      sIdx = 0
      rIdx = 0
      eIdx = 0
      return PanelMemo.type({ bot })
    }

    render()
    expect(rpc).toHaveBeenCalledTimes(1)

    invalidateHermesLogin(['acc-sub'])
    resolvers[0]!({
      ok: true,
      data: {
        arguments: JSON.stringify({ goal: 'Old Gateway Subagent Task' }),
        output: ''
      }
    })
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(render()).toBeNull()
    expect(rpc).toHaveBeenCalledTimes(2)
    effects.forEach(e => e.cleanup?.())
  })
})
