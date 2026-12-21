import * as React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Bot } from '@/types'

const spies = vi.hoisted(() => ({
  gazeHandlerRef: null as React.MutableRefObject<((next: [number, number] | null) => void) | null> | null,
  stateUpdates: 0
}))

vi.mock('@/lib/i18n', () => ({
  useT: () => (text: string) => text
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

vi.mock('@/components/ui/Avatar', () => ({
  BotAvatar: ({ gazeHandlerRef }: { gazeHandlerRef?: React.MutableRefObject<((next: [number, number] | null) => void) | null> }) => {
    spies.gazeHandlerRef = gazeHandlerRef ?? null
    return React.createElement('canvas', { className: 'hermes-face' })
  }
}))

vi.mock('@/components/ui/Menu', () => ({
  Menu: ({ children }: { children?: React.ReactNode }) => React.createElement('div', null, children),
  MenuTrigger: ({ children }: { children?: React.ReactNode }) => React.createElement('button', { type: 'button' }, children),
  MenuContent: () => null,
  MenuItem: () => null,
  MenuLabel: () => null,
  MenuSeparator: () => null
}))

vi.mock('@/components/ui/Dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children?: React.ReactNode }) =>
    React.createElement('div', { 'data-dialog-open': String(open) }, open ? children : null)
}))

const hookOverrides = vi.hoisted(() => ({
  active: null as null | {
    useState: typeof React.useState
    useRef: typeof React.useRef
    useCallback: typeof React.useCallback
    useMemo: typeof React.useMemo
    useEffect: typeof React.useEffect
    useLayoutEffect: typeof React.useLayoutEffect
  }
}))

vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof React>()
  const wrap = <K extends keyof NonNullable<typeof hookOverrides.active>>(name: K) =>
    ((...args: unknown[]) => {
      const fn = hookOverrides.active?.[name] ?? react[name]
      return (fn as (...a: unknown[]) => unknown)(...args)
    }) as (typeof react)[K]
  const patched = {
    ...react,
    useState: wrap('useState'),
    useRef: wrap('useRef'),
    useCallback: wrap('useCallback'),
    useMemo: wrap('useMemo'),
    useEffect: wrap('useEffect'),
    useLayoutEffect: wrap('useLayoutEffect')
  }
  return { ...patched, default: patched }
})

import { BotListItem } from './BotListItem'

const sampleBot: Bot = {
  id: 'bot-hover',
  name: '助手C',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g-1',
  accountIds: ['acc-1'],
  activeAccountId: 'acc-1',
  activeSessionId: 'sess-1',
  hermesFace: { profile: 'english', title: '助手C', group: 'gw', shape: 'blob', color: 'green', animated: false },
  memory: [],
  notes: '',
  createdAt: 1,
  unread: 0
}

describe('Round 5 renderer hot-path optimizations', () => {
  afterEach(() => {
    hookOverrides.active = null
    spies.gazeHandlerRef = null
    spies.stateUpdates = 0
  })

  it('drives sidebar row hover gaze imperatively with zero React state updates and cached layout rect', () => {
    const refs: Array<{ current: unknown }> = []
    let refCursor = 0
    hookOverrides.active = {
      useState: ((initial?: unknown) => [
        typeof initial === 'function' ? (initial as () => unknown)() : initial,
        () => { spies.stateUpdates += 1 }
      ]) as unknown as typeof React.useState,
      useRef: (<T,>(initial: T) => {
        const idx = refCursor++
        if (!refs[idx]) refs[idx] = { current: initial }
        return refs[idx] as React.MutableRefObject<T>
      }) as typeof React.useRef,
      useCallback: (<T extends Function>(fn: T) => fn) as typeof React.useCallback,
      useMemo: (<T,>(fn: () => T) => fn()) as typeof React.useMemo,
      useEffect: () => {},
      useLayoutEffect: () => {}
    }

    const rowEl = (BotListItem as unknown as { type: (p: unknown) => React.ReactElement<Record<string, unknown>> }).type({
      bot: sampleBot,
      status: 'online',
      motion: 'idle',
      last: undefined,
      typing: false,
      selected: true,
      onSelect: () => {}
    })

    // Walk element tree to attach gazeHandlerRef from the mocked BotAvatar props
    const walk = (node: unknown) => {
      if (!node) return
      if (Array.isArray(node)) { node.forEach(walk); return }
      if (React.isValidElement<Record<string, unknown>>(node)) {
        if (node.props.gazeHandlerRef) {
          spies.gazeHandlerRef = node.props.gazeHandlerRef as typeof spies.gazeHandlerRef
        }
        walk(node.props.children)
      }
    }
    walk(rowEl)

    expect(spies.gazeHandlerRef).not.toBeNull()
    const receivedGaze: Array<[number, number] | null> = []
    spies.gazeHandlerRef!.current = (next) => receivedGaze.push(next)

    const getBoundingClientRect = vi.fn(() => ({
      left: 10, top: 10, right: 46, bottom: 46, width: 36, height: 36, x: 10, y: 10, toJSON: () => ({})
    }))
    const mockTarget = {
      querySelector: (selector: string) => selector === '.hermes-face'
        ? { parentElement: { getBoundingClientRect }, getBoundingClientRect: () => { throw new Error('moving canvas') } }
        : null
    }

    const onEnter = rowEl.props.onPointerEnter as (e: unknown) => void
    const onMove = rowEl.props.onPointerMove as (e: unknown) => void
    const onLeave = rowEl.props.onPointerLeave as () => void
    const onCancel = rowEl.props.onPointerCancel as () => void

    const listeners = new Map<string, Set<() => void>>()
    const origWindow = globalThis.window
    vi.stubGlobal('window', {
      addEventListener: (event: string, fn: () => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set())
        listeners.get(event)!.add(fn)
      },
      removeEventListener: (event: string, fn: () => void) => {
        listeners.get(event)?.delete(fn)
      }
    })
    try {
      onEnter({ pointerType: 'mouse', currentTarget: mockTarget })
      for (let x = 20; x < 120; x += 2) {
        onMove({ pointerType: 'mouse', clientX: x, clientY: 28, currentTarget: mockTarget })
      }
      // 50 pointermove events MUST cause 0 React setState calls and only 1 getBoundingClientRect read (cached on enter).
      expect(spies.stateUpdates).toBe(0)
      expect(getBoundingClientRect).toHaveBeenCalledTimes(1)
      expect(receivedGaze.length).toBeGreaterThan(5)

      // Scrolling while hovered invalidates the cached rect so the next move re-measures cleanly.
      listeners.get('scroll')?.forEach(fn => fn())
      onMove({ pointerType: 'mouse', clientX: 60, clientY: 28, currentTarget: mockTarget })
      expect(getBoundingClientRect).toHaveBeenCalledTimes(2)

      // pointercancel (e.g. starting a drag) resets gaze and detaches scroll/resize listeners.
      onCancel()
      expect(receivedGaze.at(-1)).toBeNull()
      expect(listeners.get('scroll')?.size ?? 0).toBe(0)
      expect(listeners.get('resize')?.size ?? 0).toBe(0)

      // Regular leave after re-entering also clears gaze and listeners.
      onEnter({ pointerType: 'mouse', currentTarget: mockTarget })
      onMove({ pointerType: 'mouse', clientX: 40, clientY: 28, currentTarget: mockTarget })
      onLeave()
      expect(receivedGaze.at(-1)).toBeNull()
      expect(listeners.get('scroll')?.size ?? 0).toBe(0)
    } finally {
      if (origWindow === undefined) {
        vi.unstubAllGlobals()
      } else {
        vi.stubGlobal('window', origWindow)
      }
    }
  })
})
