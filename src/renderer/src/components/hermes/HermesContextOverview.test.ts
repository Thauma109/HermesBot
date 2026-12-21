import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'

type Props = Record<string, any>
type Effect = { deps?: readonly unknown[]; cleanup?: () => void }
let runningFixture: ReturnType<typeof fixture>

function fixture<T>(render: () => T) {
  let cursor = 0
  const slots: any[] = []
  const effects: (() => void)[] = []
  const effectSlots = new Set<number>()
  const changed = (old: readonly unknown[] | undefined, deps?: readonly unknown[]) =>
    !old || !deps || deps.length !== old.length || deps.some((value, i) => !Object.is(value, old[i]))
  const result = {
    state(initial: any) {
      const i = cursor++
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial
      return [slots[i], (next: any) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next }]
    },
    ref(initial: any) {
      const i = cursor++
      return slots[i] ??= { current: initial }
    },
    effect(callback: () => void | (() => void), deps?: readonly unknown[]) {
      const i = cursor++
      effectSlots.add(i)
      const latest: Effect | undefined = slots[i]
      if (changed(latest?.deps, deps)) {
        effects.push(() => {
          latest?.cleanup?.()
          slots[i] = { deps, cleanup: callback() }
        })
      }
    },
    render() {
      cursor = 0
      runningFixture = result
      const element = render()
      effects.splice(0).forEach(run => run())
      return element
    },
    unmount() {
      for (const i of effectSlots) (slots[i] as Effect | undefined)?.cleanup?.()
    }
  }
  return result
}

const refreshMock = vi.fn()

vi.mock('react', async (original) => ({
  ...await original<typeof React>(),
  useState: (value: unknown) => runningFixture.state(value),
  useRef: (value: unknown) => runningFixture.ref(value),
  useEffect: (callback: () => void | (() => void), deps?: readonly unknown[]) => runningFixture.effect(callback, deps)
}))

vi.mock('@/store/botStore', async (original) => {
  const real = await original<typeof import('@/store/botStore')>()
  return {
    ...real,
    useBotStore: Object.assign(
      <T,>(select: (s: ReturnType<typeof real.useBotStore.getState>) => T) => select(real.useBotStore.getState()),
      real.useBotStore
    )
  }
})

vi.mock('@/store/hermesLogin', async (original) => {
  const real = await original<typeof import('@/store/hermesLogin')>()
  return { ...real, useHermesLoginVersion: real.hermesLoginVersion }
})

vi.mock('@/store/hermesSessionDetails', async (original) => {
  const real = await original<typeof import('@/store/hermesSessionDetails')>()
  return {
    ...real,
    useHermesSessionDetails: <T,>(select: (s: { sessions: Record<string, undefined> }) => T) => select({ sessions: {} }),
    refreshHermesSessionDetails: (...args: unknown[]) => refreshMock(...args)
  }
})

vi.mock('./HermesProviderQuota', () => ({
  HermesProviderQuota: () => null
}))

import { HermesContextOverview } from './HermesContextOverview'

function elements(node: React.ReactNode): React.ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Props>(node)) return []
  return [node, ...elements(node.props.children)]
}

function text(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!React.isValidElement<Props>(node)) return ''
  return text(node.props.children)
}

const flush = async () => { for (let i = 0; i < 6; i++) await new Promise<void>(r => queueMicrotask(r)) }

describe('HermesContextOverview', () => {
  const initialState = useBotStore.getState()

  beforeEach(() => {
    refreshMock.mockReset()
  })

  afterEach(() => {
    useBotStore.setState(initialState, true)
  })

  it('clears error/reading state when becoming unreadable (disconnected or draft session) and never renders a retry button while !canRead', async () => {
    refreshMock.mockRejectedValueOnce(new Error('network error'))
    useBotStore.setState({
      accounts: {
        'acc-1': {
          id: 'acc-1',
          platformId: 'hermes',
          label: 'acc-1',
          displayName: 'acc-1',
          handle: '@default',
          status: 'online'
        }
      }
    })

    let sessionId = 'sess-live'
    const ui = fixture(() => HermesContextOverview({ accountId: 'acc-1', sessionId }))
    ui.render()
    await flush()

    // Error state shows clickable retry button while connected & live session
    let tree = ui.render()
    expect(text(tree)).toContain('上下文读取失败，点击重试')
    expect(elements(tree).some(el => el.type === 'button')).toBe(true)

    // Switching to a draft session (!canRead) resets readState to 'ready' and hides retry button
    sessionId = 'draft_new'
    tree = ui.render()
    // First render frame when !canRead must already hide the retry button
    expect(elements(tree).some(el => el.type === 'button')).toBe(false)
    // After effect ran, readState is 'ready' (not stuck in 'reading' or 'error')
    tree = ui.render()
    expect(text(tree)).toContain('网关暂未提供上下文读数')
    expect(text(tree)).not.toContain('正在读取上下文')

    // Disconnecting also resets cleanly and shows offline hint without a button
    sessionId = 'sess-live'
    refreshMock.mockRejectedValueOnce(new Error('boom'))
    ui.render()
    await flush()
    tree = ui.render()
    expect(elements(tree).some(el => el.type === 'button')).toBe(true)

    useBotStore.setState({
      accounts: {
        'acc-1': {
          id: 'acc-1',
          platformId: 'hermes',
          label: 'acc-1',
          displayName: 'acc-1',
          handle: '@default',
          status: 'offline'
        }
      }
    })
    tree = ui.render()
    expect(elements(tree).some(el => el.type === 'button')).toBe(false)
    expect(text(tree)).toContain('连接 Hermes 后可读取上下文')
    ui.unmount()
  })
})
