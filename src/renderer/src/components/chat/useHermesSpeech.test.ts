import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import type { Bot, ChatMessage } from '@/types'
import { MessageList } from './MessageList'
import { useHermesSpeech } from './useHermesSpeech'

const hookRuntime = vi.hoisted(() => ({
  active: null as null | {
    useState?: typeof React.useState
    useRef?: typeof React.useRef
    useCallback?: typeof React.useCallback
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
    useCallback: wrap('useCallback'),
    useEffect: wrap('useEffect')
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

function createHookHarness<T>(fn: () => T) {
  const states: unknown[] = []
  const refs: Array<{ current: unknown }> = []
  const callbacks: Array<{ deps?: readonly unknown[]; fn: unknown }> = []
  const effects: Array<{ deps?: readonly unknown[]; cleanup?: () => void }> = []
  let sIdx = 0
  let rIdx = 0
  let cIdx = 0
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
    useCallback: ((cb: unknown, deps?: readonly unknown[]) => {
      const i = cIdx++
      const prev = callbacks[i]
      if (prev && deps && prev.deps?.every((d, idx) => Object.is(d, deps[idx]))) return prev.fn
      callbacks[i] = { deps, fn: cb }
      return cb
    }) as typeof React.useCallback,
    useEffect: ((effect: () => void | (() => void), deps?: readonly unknown[]) => {
      const i = eIdx++
      const prev = effects[i]
      if (prev && deps && prev.deps?.every((d, idx) => Object.is(d, deps[idx]))) return
      prev?.cleanup?.()
      effects[i] = { deps, cleanup: effect() || undefined }
    }) as typeof React.useEffect
  }
  return {
    render() {
      sIdx = 0
      rIdx = 0
      cIdx = 0
      eIdx = 0
      return fn()
    },
    unmount() {
      effects.forEach(e => e.cleanup?.())
      hookRuntime.active = null
    }
  }
}

describe('useHermesSpeech & MessageList loginVersion isolation', () => {
  afterEach(() => {
    hookRuntime.active = null
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('stops playing audio and discards in-flight speakText responses when gateway login changes', async () => {
    const pause = vi.fn()
    const load = vi.fn()
    const removeAttribute = vi.fn()
    const play = vi.fn(async () => undefined)
    class FakeAudio {
      onended: (() => void) | null = null
      onerror: (() => void) | null = null
      pause = pause
      load = load
      removeAttribute = removeAttribute
      play = play
      constructor(public src: string) {}
    }
    vi.stubGlobal('Audio', FakeAudio)

    let resolveRpc!: (value: unknown) => void
    const rpc = vi.fn(() => new Promise(resolve => { resolveRpc = resolve }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    const harness = createHookHarness(() => useHermesSpeech())
    const message: ChatMessage = {
      id: 'msg-tts-1',
      botId: 'b1',
      accountId: 'acc-tts',
      role: 'bot',
      text: '你好，这是语音测试。',
      createdAt: 1
    }

    // 1. In-flight RPC resolved AFTER login change must be ignored (no Audio created)
    harness.render().toggleSpeech(message)
    expect(harness.render().speech).toEqual({ messageId: 'msg-tts-1', phase: 'loading' })
    invalidateHermesLogin(['acc-tts'])
    expect(harness.render().speech).toBeUndefined()
    resolveRpc({ ok: true, data: { dataUrl: 'data:audio/mpeg;base64,AAA=' } })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(play).not.toHaveBeenCalled()
    expect(harness.render().speech).toBeUndefined()

    // 2. Active playback stops immediately on login change
    rpc.mockResolvedValueOnce({ ok: true, data: { dataUrl: 'data:audio/mpeg;base64,BBB=' } })
    harness.render().toggleSpeech(message)
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(play).toHaveBeenCalledTimes(1)
    expect(harness.render().speech).toEqual({ messageId: 'msg-tts-1', phase: 'playing' })

    invalidateHermesLogin(['acc-tts'])
    expect(pause).toHaveBeenCalledOnce()
    expect(harness.render().speech).toBeUndefined()
    harness.unmount()
  })

  it('includes loginVersion in MessageList ChatDownloadsProvider sessionKey', () => {
    const bot = {
      id: 'b1',
      name: 'Bot',
      emoji: '',
      description: '',
      platformId: 'hermes',
      groupId: 'g',
      accountIds: ['acc-ml'],
      activeAccountId: 'acc-ml',
      activeSessionId: 'sess-1',
      memory: [],
      notes: '',
      createdAt: 0,
      unread: 0
    } as Bot
    const ListMemo = MessageList as unknown as { type: (p: Record<string, unknown>) => React.ReactElement }
    const before = ListMemo.type({ bot, accounts: [], messages: [], typing: false, restoreWaiting: false })
    invalidateHermesLogin(['acc-ml'])
    const after = ListMemo.type({ bot, accounts: [], messages: [], typing: false, restoreWaiting: false })
    expect(before.key).not.toBe(after.key)
  })
})
