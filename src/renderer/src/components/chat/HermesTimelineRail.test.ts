import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getHermesTimelineColor } from '@/components/settings/HermesBubblePreferences'
import { SettingsView } from '@/components/settings/SettingsView'
import { useBotStore } from '@/store/botStore'
import { HERMES_TIMELINE_COLORS, usePrefsStore } from '@/store/prefsStore'
import type { Bot, ChatMessage } from '@/types'
import {
  buildLocalTimelineEntries,
  clampTimelineWindowSize,
  computeTimelineWindow,
  formatTimelineTimeZh,
  HermesTimelineRail,
  jumpToTimelineEntry,
  nextTimelineActiveIndex,
  normalizeTimelineTimestamp,
  resolveCurrentTimelineIndex,
  resolveTimelineIndexFromRatio,
  type HermesTimelineRailProps
} from './HermesTimelineRail'
import { pickVisibleTimelineMessageId } from './MessageList'
import { animateTimelineJump, transcriptTargetTop } from './timelineScroll'
import { clearTimelineCache, evictTimelineSnapshot } from './timelineReadCache'

const reactHookOverrides = vi.hoisted(() => ({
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

function depsChanged(prev: readonly unknown[] | undefined, next: readonly unknown[] | undefined): boolean {
  if (!prev || !next) return true
  if (prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}

/** Dependency-aware React hook harness for deterministic unit testing. */
function createHookHarness() {
  const states: unknown[] = []
  const refs: Array<{ current: unknown }> = []
  const memos: Array<{ deps: readonly unknown[] | undefined; value: unknown }> = []
  const callbacks: Array<{ deps: readonly unknown[] | undefined; fn: unknown }> = []
  const effectSlots: Array<{
    deps: readonly unknown[] | undefined
    cleanup?: () => void
  }> = []
  const pendingEffects: Array<{ slot: number; fn: () => void | (() => void) }> = []

  let stateIdx = 0
  let refIdx = 0
  let memoIdx = 0
  let callbackIdx = 0
  let effectIdx = 0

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
    useCallback: ((fn: unknown, deps?: readonly unknown[]) => {
      const idx = callbackIdx++
      const existing = callbacks[idx]
      if (!existing || depsChanged(existing.deps, deps)) {
        callbacks[idx] = { deps, fn }
        return fn
      }
      return existing.fn
    }) as typeof React.useCallback,
    useMemo: ((fn: () => unknown, deps?: readonly unknown[]) => {
      const idx = memoIdx++
      const existing = memos[idx]
      if (!existing || depsChanged(existing.deps, deps)) {
        const value = fn()
        memos[idx] = { deps, value }
        return value
      }
      return existing.value
    }) as typeof React.useMemo,
    useEffect: ((fn: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = effectIdx++
      const existing = effectSlots[idx]
      if (!existing || depsChanged(existing.deps, deps)) {
        effectSlots[idx] = { deps, cleanup: existing?.cleanup }
        pendingEffects.push({ slot: idx, fn })
      }
    }) as typeof React.useEffect,
    useLayoutEffect: ((fn: () => void | (() => void), deps?: readonly unknown[]) => {
      const idx = effectIdx++
      const existing = effectSlots[idx]
      if (!existing || depsChanged(existing.deps, deps)) {
        effectSlots[idx] = { deps, cleanup: existing?.cleanup }
        pendingEffects.push({ slot: idx, fn })
      }
    }) as typeof React.useLayoutEffect
  }

  const RailFn = (HermesTimelineRail as unknown as { type: (props: HermesTimelineRailProps) => React.ReactNode }).type

  const render = (props: HermesTimelineRailProps) => {
    stateIdx = 0
    refIdx = 0
    memoIdx = 0
    callbackIdx = 0
    effectIdx = 0
    return RailFn(props)
  }

  const flushEffects = () => {
    while (pendingEffects.length > 0) {
      const item = pendingEffects.shift()!
      const slot = effectSlots[item.slot]!
      if (slot.cleanup) {
        slot.cleanup()
        slot.cleanup = undefined
      }
      const cleanup = item.fn()
      if (typeof cleanup === 'function') {
        slot.cleanup = cleanup
      }
    }
  }

  const unmount = () => {
    for (const slot of effectSlots) {
      if (slot?.cleanup) {
        slot.cleanup()
        slot.cleanup = undefined
      }
    }
  }

  return { render, flushEffects, unmount, refs }
}

const sampleBot: Bot = {
  id: 'bot-rail',
  name: 'Hermes Rail',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g-1',
  accountIds: ['acc-rail'],
  activeAccountId: 'acc-rail',
  activeSessionId: 'sess-rail',
  avatarColor: 'green',
  hermesFace: {
    profile: 'default',
    title: 'Hermes',
    group: '',
    shape: 'blob',
    color: 'green',
    animated: false
  },
  memory: [],
  notes: '',
  createdAt: 0,
  unread: 0
}

function makeMessage(overrides: Partial<ChatMessage>): ChatMessage {
  return {
    id: 'hermes_10',
    botId: sampleBot.id,
    accountId: sampleBot.activeAccountId,
    role: 'user',
    text: 'hello',
    createdAt: new Date(2026, 11, 11, 14, 1, 0).getTime(),
    ...overrides
  }
}

function makeUserMessages(count: number, startId = 1): ChatMessage[] {
  return Array.from({ length: count }, (_, idx) =>
    makeMessage({
      id: `hermes_${startId + idx}`,
      role: 'user',
      text: `问题 #${startId + idx}`,
      createdAt: new Date(2026, 11, 11, 10, idx % 60, 0).getTime()
    })
  )
}

function mockRailRefs(harness: ReturnType<typeof createHookHarness>, trackHeight = 200) {
  // Ref order in HermesTimelineRail: outerRef (0), navRef (1), trackRef (2), previewRef (3), upBtnRef (4), downBtnRef (5)
  const outerRect = { top: 0, bottom: 500, left: 0, right: 28, width: 28, height: 500 }
  const navRect = { top: 150, bottom: 150 + trackHeight, left: 0, right: 28, width: 28, height: trackHeight }
  const trackRect = { top: 150, bottom: 150 + trackHeight, left: 0, right: 28, width: 28, height: trackHeight }
  const upRect = { top: 136, bottom: 150, left: 0, right: 28, width: 28, height: 14 }
  const downRect = { top: 150 + trackHeight, bottom: 164 + trackHeight, left: 0, right: 28, width: 28, height: 14 }
  const setPointerCapture = vi.fn()
  const releasePointerCapture = vi.fn()
  const previewStyle = { transform: '' }
  const outerGetRect = vi.fn(() => outerRect)
  const navGetRect = vi.fn(() => navRect)
  const trackGetRect = vi.fn(() => trackRect)
  harness.refs[0]!.current = { getBoundingClientRect: outerGetRect }
  harness.refs[1]!.current = { getBoundingClientRect: navGetRect }
  harness.refs[2]!.current = {
    getBoundingClientRect: trackGetRect,
    setPointerCapture,
    releasePointerCapture,
    querySelector: () => null
  }
  harness.refs[3]!.current = { offsetHeight: 68, style: previewStyle }
  harness.refs[4]!.current = { getBoundingClientRect: () => upRect }
  harness.refs[5]!.current = { getBoundingClientRect: () => downRect }
  return { outerGetRect, navGetRect, trackGetRect, setPointerCapture, releasePointerCapture, previewStyle }
}

describe('HermesTimelineRail pure utilities (Option A 1:1 sliding window)', () => {
  it('computes strictly consecutive 1:1 windows without sampling or skipping', () => {
    expect(computeTimelineWindow(0, 24, 0)).toEqual({ start: 0, end: 0 })
    expect(computeTimelineWindow(10, 24, 5)).toEqual({ start: 0, end: 10 })

    // 206 items at bottom with windowSize 24 -> [182, 206) (latest 24 consecutive items)
    expect(computeTimelineWindow(206, 24, 205, undefined, true)).toEqual({ start: 182, end: 206 })
    expect(computeTimelineWindow(206, 24, 100, undefined, true)).toEqual({ start: 182, end: 206 })

    // Centering when scrolling up
    expect(computeTimelineWindow(206, 24, 100)).toEqual({ start: 88, end: 112 })
    // Staying inside comfort zone [start + 2, end - 3] = [90, 109] keeps window steady
    expect(computeTimelineWindow(206, 24, 95, 88)).toEqual({ start: 88, end: 112 })
    // Leaving comfort zone (< 90) smoothly re-centers
    expect(computeTimelineWindow(206, 24, 89, 88)).toEqual({ start: 77, end: 101 })
    // Clamping at top boundary
    expect(computeTimelineWindow(206, 24, 2, 0)).toEqual({ start: 0, end: 24 })

    // 12px slot budget + 36px arrow/padding overhead
    expect(clampTimelineWindowSize(400)).toBe(28)
    expect(clampTimelineWindowSize(120)).toBe(7)
    expect(clampTimelineWindowSize(60)).toBe(4)
  })

  it('builds 1:1 user entries directly from loaded messages with attachment & empty fallbacks', () => {
    const entries = buildLocalTimelineEntries([
      makeMessage({ id: 'hermes_10', role: 'user', text: '  第一个问题  ', createdAt: 1000 }),
      makeMessage({ id: 'hermes_11', role: 'bot', text: 'bot 回复', createdAt: 1100 }),
      makeMessage({
        id: 'hermes_12',
        role: 'user',
        text: 'relay',
        createdAt: 1200,
        botAuthor: { name: 'Alpha', isBot: true }
      }),
      makeMessage({
        id: 'hermes_20',
        role: 'user',
        text: '   ',
        media: [{ kind: 'image', path: '/tmp/a.png', name: 'a.png' }],
        createdAt: 2000
      }),
      makeMessage({
        id: 'msg_opt_1',
        role: 'user',
        text: '',
        attachments: [{ id: 'att-1', name: 'doc.pdf', mimeType: 'application/pdf', size: 128 }],
        createdAt: 2500
      }),
      makeMessage({ id: 'hermes_30', role: 'user', text: '', createdAt: 3000 })
    ])

    expect(entries).toEqual([
      { rowId: 10, messageId: 'hermes_10', preview: '第一个问题', timestamp: 1000 },
      { rowId: 20, messageId: 'hermes_20', preview: '（图片或附件）', timestamp: 2000 },
      { rowId: 21, messageId: 'msg_opt_1', preview: '（图片或附件）', timestamp: 2500 },
      { rowId: 30, messageId: 'hermes_30', preview: '（空消息）', timestamp: 3000 }
    ])
  })

  it('clamps the last short turn to the transcript bottom and keeps an earlier turn centered', () => {
    const view = {
      scrollTop: 0,
      scrollHeight: 2945,
      clientHeight: 648,
      getBoundingClientRect: () => ({ top: 40 } as DOMRect)
    }
    view.scrollTop = transcriptTargetTop(view, { top: 2834, height: 74 })
    expect(view.scrollTop).toBe(2297)
    view.scrollTop = transcriptTargetTop(view, { top: 537, height: 74 })
    expect(view.scrollTop).toBe(2297)
    view.scrollTop = transcriptTargetTop(view, { top: -1600, height: 74 })
    expect(view.scrollTop).toBe(370)
    view.scrollTop = transcriptTargetTop(view, { top: -262, height: 74 })
    expect(view.scrollTop).toBe(0)
  })

  it('centers the target above a long reply and keeps a short transcript stationary', () => {
    const view = {
      scrollTop: 400,
      scrollHeight: 2600,
      clientHeight: 600,
      getBoundingClientRect: () => ({ top: 20 } as DOMRect)
    }
    view.scrollTop = transcriptTargetTop(view, { top: 720, height: 60 })
    expect(view.scrollTop).toBe(830)
    view.scrollHeight = 600
    view.scrollTop = 0
    view.scrollTop = transcriptTargetTop(view, { top: 500, height: 60 })
    expect(view.scrollTop).toBe(0)
  })

  it('formats Chinese timestamps compactly and supports ratio, binary search, keyboard & 50% viewport baseline', () => {
    const now = new Date(2026, 11, 11, 16, 30, 0)
    const todayTs = new Date(2026, 11, 11, 14, 1, 0).getTime()
    expect(formatTimelineTimeZh(todayTs, now)).toBe('14:01')
    expect(formatTimelineTimeZh(new Date(2026, 11, 10, 21, 39, 0).getTime(), now)).toBe('昨天 21:39')
    expect(formatTimelineTimeZh(new Date(2026, 11, 9, 9, 5, 0).getTime(), now)).toBe('12月9日 09:05')
    expect(formatTimelineTimeZh(new Date(2025, 11, 9, 21, 39, 0).getTime(), now)).toBe('2025/12/9 21:39')
    expect(normalizeTimelineTimestamp(Math.floor(todayTs / 1000))).toBe(todayTs)

    expect(resolveTimelineIndexFromRatio(0, 5)).toBe(0)
    expect(resolveTimelineIndexFromRatio(0.5, 5)).toBe(2)
    expect(resolveTimelineIndexFromRatio(1, 5)).toBe(4)

    const entries = [{ rowId: 10 }, { rowId: 20 }, { rowId: 30 }]
    expect(resolveCurrentTimelineIndex(entries, 10, true)).toBe(2)
    expect(resolveCurrentTimelineIndex(entries, 20, false)).toBe(1)

    expect(nextTimelineActiveIndex('ArrowDown', 0, 10)).toBe(1)
    expect(nextTimelineActiveIndex('ArrowUp', 3, 10)).toBe(2)
    expect(nextTimelineActiveIndex('PageDown', 1, 10)).toBe(6)
    expect(nextTimelineActiveIndex('PageUp', 6, 10)).toBe(1)
    expect(nextTimelineActiveIndex('Home', 7, 10)).toBe(0)
    expect(nextTimelineActiveIndex('End', 2, 10)).toBe(9)

    const rows = [
      { id: 'hermes_10', top: 60, bottom: 260 },
      { id: 'hermes_20', top: 280, bottom: 320 },
      { id: 'hermes_30', top: 340, bottom: 520 }
    ]
    expect(pickVisibleTimelineMessageId(rows, 0, 600)).toBe('hermes_20')
  })
})

describe('timeline scroll motion', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function start() {
    let next: FrameRequestCallback | undefined
    vi.spyOn(performance, 'now').mockReturnValue(0)
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { next = callback; return 1 })
    vi.stubGlobal('cancelAnimationFrame', () => { next = undefined })
    const view = {
      scrollTop: 1500, scrollHeight: 2100, clientHeight: 600,
      contains: vi.fn(() => true),
      getBoundingClientRect: () => ({ top: 0 })
    }
    const row = { getBoundingClientRect: vi.fn(() => ({ top: 900 - view.scrollTop, height: 60 })) }
    const callbacks = { isCurrent: vi.fn(() => true), finish: vi.fn(), invalidate: vi.fn() }
    const stop = animateTimelineJump(view as unknown as HTMLElement, row as unknown as HTMLElement, 600, callbacks)
    const tick = (now: number) => {
      const callback = next
      next = undefined
      callback?.(now)
      return view.scrollTop
    }
    return { view, row, callbacks, tick, stop }
  }

  it('passes through intermediate frames before centering the row, with no rebound', () => {
    const { view, callbacks, tick } = start()
    expect(view.scrollTop).toBe(1500)
    const frames = [40, 100, 150, 230, 400].map(tick)
    expect(frames[0]).toBeLessThan(1500)
    expect(frames.every((top, i) => !i || top < frames[i - 1]!)).toBe(true)
    expect(frames.at(-1)).toBe(630)
    expect(callbacks.finish).toHaveBeenCalledOnce()
  })

  it('stops at the current position on manual interruption or a second click', () => {
    const { callbacks, tick, stop } = start()
    const position = tick(80)
    stop?.()
    expect(tick(500)).toBe(position)
    expect(callbacks.finish).not.toHaveBeenCalled()
  })

  it.each(['detached', 'remapped'])('discards a %s target before reading its new bounds', condition => {
    const { view, row, callbacks, tick } = start()
    const position = tick(80)
    row.getBoundingClientRect.mockClear()
    if (condition === 'detached') view.contains.mockReturnValue(false)
    else callbacks.isCurrent.mockReturnValue(false)
    expect(tick(400)).toBe(position)
    expect(row.getBoundingClientRect).not.toHaveBeenCalled()
    expect(callbacks.invalidate).toHaveBeenCalledOnce()
    expect(callbacks.finish).not.toHaveBeenCalled()
  })
})

describe('HermesTimelineRail Option A rendering, paging, wheel & horizontal stretch', () => {
  const prevTimelineColor = usePrefsStore.getState().hermesTimelineColor

  beforeEach(() => {
    usePrefsStore.setState({ hermesTimelineColor: 'neutral' })
    useBotStore.setState({
      bots: [sampleBot],
      selectedBotId: sampleBot.id,
      messages: { [sampleBot.id]: [] },
      hermesAroundViews: {},
      loadHermesAroundMessage: undefined,
      clearHermesAroundView: undefined
    })
  })

  afterEach(() => {
    reactHookOverrides.active = null
    clearTimelineCache()
    usePrefsStore.setState({ hermesTimelineColor: prevTimelineColor })
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('renders 206 messages as a strictly consecutive 1:1 bottom window [182..205] with zero sampling and zero RPC', () => {
    const rpc = vi.fn()
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      electron: { hermes: { rpc } }
    })

    const messages = makeUserMessages(206)
    const harness = createHookHarness()
    const tree = harness.render({ bot: sampleBot, messages, atBottom: true })
    harness.flushEffects()

    expect(rpc).not.toHaveBeenCalled()
    const dots = findElements(tree, (el) => el.props['data-timeline-dot'] !== undefined)
    expect(dots).toHaveLength(24)
    const indices = dots.map((dot) => Number(dot.props['data-timeline-dot']))
    expect(indices[0]).toBe(182)
    expect(indices[indices.length - 1]).toBe(205)
    for (let i = 1; i < indices.length; i += 1) {
      expect(indices[i]! - indices[i - 1]!).toBe(1)
    }
    expect(dots[dots.length - 1]!.props['data-current']).toBe('true')
    // Top up-arrow is visible (182 items above), bottom down-arrow is hidden (at bottom)
    expect(findElements(tree, (el) => el.props['data-timeline-window-up'] !== undefined)).toHaveLength(1)
    expect(findElements(tree, (el) => el.props['data-timeline-window-down'] !== undefined)).toHaveLength(0)
    harness.unmount()
  })

  it('pages memory window first with ↑/↓ arrows and wheel, then calls onLoadEarlier once windowStart reaches 0', () => {
    const onLoadEarlier = vi.fn()
    const messages = makeUserMessages(40, 100)
    const harness = createHookHarness()
    let props: HermesTimelineRailProps = {
      bot: sampleBot,
      messages,
      atBottom: true,
      hasEarlierHistory: true,
      loadingEarlier: false,
      onLoadEarlier
    }

    let tree = harness.render(props)
    mockRailRefs(harness, 288)
    // Match outer height 324px -> clampTimelineWindowSize(324) === 24
    harness.refs[0]!.current = { getBoundingClientRect: () => ({ top: 0, bottom: 324, left: 0, right: 28, width: 28, height: 324 }) }
    harness.flushEffects()
    tree = harness.render(props)
    // Default windowSize = 24, 40 items -> [16, 40)
    expect(findElements(tree, (el) => el.props['data-timeline-dot'] !== undefined).map((d) => d.props['data-timeline-dot'])[0]).toBe(16)

    // Hover ↑ -> preview shows "查看更早消息" & "上方还有 16 条"
    const upBtn1 = findElements(tree, (el) => el.props['data-timeline-window-up'] !== undefined)[0]!
    ;(upBtn1.props.onPointerEnter as () => void)()
    tree = harness.render(props)
    const upPreview = textContent(findElements(tree, (el) => el.props['data-timeline-preview'] !== undefined)[0])
    expect(upPreview).toContain('查看更早消息')
    expect(upPreview).toContain('上方还有 16 条')

    // Click ↑ -> shifts window up by half-window (12): 16 -> 4, does NOT call server onLoadEarlier yet
    ;(upBtn1.props.onClick as () => void)()
    tree = harness.render(props)
    expect(onLoadEarlier).not.toHaveBeenCalled()
    expect(findElements(tree, (el) => el.props['data-timeline-dot'] !== undefined).map((d) => d.props['data-timeline-dot'])[0]).toBe(4)

    // ↓ button now appears because effectiveEnd = 28 < 40 (12 items below)
    const downBtn = findElements(tree, (el) => el.props['data-timeline-window-down'] !== undefined)[0]!
    ;(downBtn.props.onPointerEnter as () => void)()
    tree = harness.render(props)
    const downPreview = textContent(findElements(tree, (el) => el.props['data-timeline-preview'] !== undefined)[0])
    expect(downPreview).toContain('查看更新消息')
    expect(downPreview).toContain('下方还有 12 条')

    // Wheel up shifts windowStart by -2 (4 -> 2) and syncs hovered preview index
    const dot6 = findElements(tree, (el) => el.props['data-timeline-dot'] === 6)[0]!
    ;(dot6.props.onPointerEnter as () => void)()
    tree = harness.render(props)
    const nav = findElements(tree, (el) => el.props['data-timeline-rail'] !== undefined)[0]!
    const wheelPrevent = vi.fn()
    ;(nav.props.onWheel as (e: unknown) => void)({ deltaY: -40, defaultPrevented: false, preventDefault: wheelPrevent })
    expect(wheelPrevent).toHaveBeenCalledTimes(1)
    tree = harness.render(props)
    expect(findElements(tree, (el) => el.props['data-timeline-dot'] !== undefined).map((d) => d.props['data-timeline-dot'])[0]).toBe(2)
    expect(textContent(findElements(tree, (el) => el.props['data-timeline-preview'] !== undefined)[0])).toContain('5 / 40')

    // Click ↑ again -> reaches windowStart = 0 (still in-memory)
    ;(findElements(tree, (el) => el.props['data-timeline-window-up'] !== undefined)[0]!.props.onClick as () => void)()
    tree = harness.render(props)
    expect(findElements(tree, (el) => el.props['data-timeline-dot'] !== undefined).map((d) => d.props['data-timeline-dot'])[0]).toBe(0)
    expect(onLoadEarlier).not.toHaveBeenCalled()

    // Now at windowStart === 0: hovering ↑ shows "加载更早消息" and clicking ↑ calls onLoadEarlier
    const topLoadBtn = findElements(tree, (el) => el.props['data-timeline-window-up'] !== undefined)[0]!
    ;(topLoadBtn.props.onPointerEnter as () => void)()
    tree = harness.render(props)
    expect(textContent(findElements(tree, (el) => el.props['data-timeline-preview'] !== undefined)[0])).toContain('加载更早消息')
    ;(topLoadBtn.props.onClick as () => void)()
    expect(onLoadEarlier).toHaveBeenCalledTimes(1)

    // Prepending 10 older items keeps windowStart = 0 so newly loaded dots appear right away
    props = { ...props, messages: [...makeUserMessages(10, 80), ...messages] }
    tree = harness.render(props)
    harness.flushEffects()
    tree = harness.render(props)
    const dotsAfterLoad = findElements(tree, (el) => el.props['data-timeline-dot'] !== undefined)
    expect(dotsAfterLoad[0]!.props['data-timeline-dot']).toBe(0)
    expect(dotsAfterLoad[0]!.key).toBe('hermes_80')

    // Click ↓ pages window down
    ;(findElements(tree, (el) => el.props['data-timeline-window-down'] !== undefined)[0]!.props.onClick as () => void)()
    tree = harness.render(props)
    expect(findElements(tree, (el) => el.props['data-timeline-dot'] !== undefined).map((d) => d.props['data-timeline-dot'])[0]).toBe(12)
    harness.unmount()
  })

  it('applies horizontal stretch effect (w-[18px] active, w-[9px] neighbors, w-[5px] normal) inside fixed h-[12px] slots', () => {
    const messages = makeUserMessages(5)
    const harness = createHookHarness()
    const props: HermesTimelineRailProps = { bot: sampleBot, messages, atBottom: true }
    let tree = harness.render(props)
    mockRailRefs(harness, 100)
    harness.flushEffects()

    const barClasses = (node: React.ReactNode) =>
      findElements(node, (el) => el.props['data-timeline-dot'] !== undefined).map((dot) => {
        expect(String(dot.props.className)).toContain('h-[12px]')
        const bar = findElements(dot, (el) => el.type === 'span')[0]!
        const cls = String(bar.props.className)
        expect(cls).toContain('h-[5px]')
        return cls
      })

    // Resting: all 5 dots are pure 5x5 circles, current dot is bg-ink, zero accent-600/400
    const resting = barClasses(tree)
    for (const cls of resting) {
      expect(cls).toContain('w-[5px]')
      expect(cls).not.toContain('accent-600')
      expect(cls).not.toContain('accent-400')
    }
    expect(resting[4]).toContain('bg-ink')
    expect(resting[0]).toContain('bg-ink/22')

    // Hover middle dot (index 2): dot 2 stretches to w-[18px], dots 1 & 3 echo w-[9px], dots 0 & 4 stay w-[5px]
    ;(findElements(tree, (el) => el.props['data-timeline-dot'] === 2)[0]!.props.onPointerEnter as () => void)()
    tree = harness.render(props)
    harness.flushEffects()

    const hovered = barClasses(tree)
    expect(hovered[0]).toContain('w-[5px]')
    expect(hovered[1]).toContain('w-[9px]')
    expect(hovered[1]).toContain('bg-ink/42')
    expect(hovered[2]).toContain('w-[18px]')
    expect(hovered[2]).toContain('bg-ink/80')
    expect(hovered[3]).toContain('w-[9px]')
    expect(hovered[3]).toContain('bg-ink/42')
    expect(hovered[4]).toContain('w-[5px]')
    expect(hovered[4]).toContain('bg-ink')

    // Single Antigravity preview card shows body + "3 / 5"
    const previews = findElements(tree, (el) => el.props['data-timeline-preview'] !== undefined)
    expect(previews).toHaveLength(1)
    expect(textContent(previews[0])).toContain('问题 #3')
    expect(textContent(previews[0])).toContain('3 / 5')
    harness.unmount()
  })

  it('supports bot theme color mode via --timeline-tone with neutral fallback for gray/black bots', () => {
    const messages = makeUserMessages(3)
    const greenTone = getHermesTimelineColor(sampleBot)
    expect(greenTone).toBe('light-dark(#0d9655, #0e9f5a)')

    usePrefsStore.setState({ hermesTimelineColor: 'bot' })
    const botHtml = renderToStaticMarkup(
      React.createElement(HermesTimelineRail, { bot: sampleBot, messages, atBottom: true })
    )
    expect(botHtml).toContain(`--timeline-tone:${greenTone}`)
    expect(botHtml).toContain('var(--timeline-tone)')
    expect(botHtml).toContain('26%')
    expect(botHtml).not.toContain('accent-600')
    expect(botHtml).not.toContain('accent-400')

    const grayBot: Bot = { ...sampleBot, avatarColor: 'gray', hermesFace: undefined }
    const fallbackHtml = renderToStaticMarkup(
      React.createElement(HermesTimelineRail, { bot: grayBot, messages, atBottom: true })
    )
    expect(fallbackHtml).not.toContain('--timeline-tone')
    expect(fallbackHtml).toContain('bg-ink')
  })

  it('performs zero resting layout reads, handles click/drag/Escape, guards IME 229 & cross-window keyboard nav, and avoids pseudo-rowId collision', () => {
    vi.useFakeTimers()
    const dispatchSpy = vi.fn()
    const windowListeners = new Map<string, Set<(e: unknown) => void>>()
    vi.stubGlobal('window', {
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        if (!windowListeners.has(type)) windowListeners.set(type, new Set())
        windowListeners.get(type)!.add(fn)
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        windowListeners.get(type)?.delete(fn)
      },
      dispatchEvent: dispatchSpy
    })
    vi.stubGlobal('Event', class FakeEvent { type: string; constructor(type: string) { this.type = type } })

    const messages = [
      makeMessage({ id: 'hermes_10', role: 'user', text: 'first prompt' }),
      makeMessage({ id: 'hermes_11', role: 'bot', text: 'bot answer' }),
      makeMessage({ id: 'msg_opt_1', role: 'user', text: 'optimistic prompt' })
    ]

    const harness = createHookHarness()
    let props: HermesTimelineRailProps = {
      bot: sampleBot,
      messages,
      visibleRowId: 11,
      visibleMessageId: 'hermes_11',
      atBottom: false
    }
    let tree = harness.render(props)
    const { outerGetRect, navGetRect, trackGetRect, setPointerCapture, releasePointerCapture } = mockRailRefs(harness, 120)
    harness.flushEffects()

    // Outer container owns @container + inset-x-0
    const container = findElements(tree, (el) => el.props['data-timeline-container'] !== undefined)[0]!
    expect(String(container.props.className)).toContain('@container')
    expect(String(container.props.className)).toContain('inset-x-0')

    // Local pseudo-rowId collision check: bot hermes_11 highlights dot 0 (hermes_10)
    const dots = findElements(tree, (el) => el.props['data-timeline-dot'] !== undefined)
    expect(dots[0]!.props['data-current']).toBe('true')
    expect(dots[1]!.props['data-current']).toBeUndefined()

    // Zero resting layout reads across 5 streaming re-renders
    const outerCallsAfterMount = outerGetRect.mock.calls.length
    expect(navGetRect).toHaveBeenCalledTimes(0)
    expect(trackGetRect).toHaveBeenCalledTimes(0)
    for (let i = 1; i <= 5; i += 1) {
      props = {
        ...props,
        messages: [...messages, makeMessage({ id: 'stream_2', role: 'bot', text: 'delta '.repeat(i) })]
      }
      tree = harness.render(props)
      harness.flushEffects()
    }
    expect(outerGetRect).toHaveBeenCalledTimes(outerCallsAfterMount)
    expect(navGetRect).toHaveBeenCalledTimes(0)
    expect(trackGetRect).toHaveBeenCalledTimes(0)

    const getTrack = (node: React.ReactNode) =>
      findElements(node, (el) => el.props['data-timeline-track'] !== undefined)[0]!

    // Click jumps once
    ;(getTrack(tree).props.onPointerDown as (e: unknown) => void)({
      button: 0, isPrimary: true, pointerId: 1, clientY: 160, clientX: 10,
      preventDefault: vi.fn(), currentTarget: { setPointerCapture }, target: null
    })
    ;(getTrack(tree).props.onPointerUp as (e: unknown) => void)({
      button: 0, pointerId: 1, clientY: 161, clientX: 10,
      currentTarget: { releasePointerCapture }, target: null
    })
    expect(dispatchSpy).toHaveBeenCalledTimes(1)

    // Drag + Escape cancels without jumping
    tree = harness.render(props)
    ;(getTrack(tree).props.onPointerDown as (e: unknown) => void)({
      button: 0, isPrimary: true, pointerId: 2, clientY: 160, clientX: 10,
      preventDefault: vi.fn(), currentTarget: { setPointerCapture }, target: null
    })
    tree = harness.render(props)
    harness.flushEffects()
    for (const listener of windowListeners.get('keydown') ?? []) {
      listener({ key: 'Escape', preventDefault: vi.fn(), stopPropagation: vi.fn() })
    }
    ;(getTrack(tree).props.onPointerUp as (e: unknown) => void)({
      button: 0, pointerId: 2, clientY: 250, clientX: 10,
      currentTarget: { releasePointerCapture }, target: null
    })
    expect(dispatchSpy).toHaveBeenCalledTimes(1)

    // IME 229 Enter ignored; normal End + Enter jumps
    ;(getTrack(tree).props.onKeyDown as (e: unknown) => void)({
      key: 'Enter', keyCode: 229, isComposing: true, nativeEvent: { isComposing: true },
      preventDefault: vi.fn(), stopPropagation: vi.fn()
    })
    expect(dispatchSpy).toHaveBeenCalledTimes(1)

    ;(getTrack(tree).props.onKeyDown as (e: unknown) => void)({
      key: 'End', keyCode: 35, isComposing: false, nativeEvent: { isComposing: false },
      preventDefault: vi.fn(), stopPropagation: vi.fn()
    })
    tree = harness.render(props)
    ;(getTrack(tree).props.onKeyDown as (e: unknown) => void)({
      key: 'Enter', keyCode: 13, isComposing: false, nativeEvent: { isComposing: false },
      preventDefault: vi.fn(), stopPropagation: vi.fn()
    })
    expect(dispatchSpy).toHaveBeenCalledTimes(2)
    harness.unmount()
  })

  it('does not focus an absent target when the around result only contains neighbors', async () => {
    const dispatchEvent = vi.fn()
    vi.stubGlobal('window', { dispatchEvent })
    useBotStore.setState({
      loadHermesAroundMessage: vi.fn(async () => {}),
      hermesAroundViews: {
        [sampleBot.id]: {
          accountId: sampleBot.activeAccountId, sessionId: sampleBot.activeSessionId!,
          anchorRowId: 10, loading: false, hasOlder: false, hasNewer: false, total: 1, offset: 0,
          messages: [makeMessage({ id: 'hermes_9' })]
        }
      }
    })
    expect(await jumpToTimelineEntry(sampleBot.id, 10)).toBe(false)
    expect(dispatchEvent).not.toHaveBeenCalled()
  })

  it('prevents stale concurrent jumpToTimelineEntry calls and persists hermesTimelineColor in SettingsView & prefsStore', async () => {
    const dispatchSpy = vi.fn()
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: dispatchSpy
    })
    vi.stubGlobal('Event', class FakeEvent { type: string; constructor(type: string) { this.type = type } })

    let resolveSlow!: () => void
    const loadAroundSpy = vi.fn((botId: string, rowId: number) => {
      if (rowId === 100) {
        return new Promise<void>((resolve) => { resolveSlow = resolve })
      }
      useBotStore.setState({
        hermesAroundViews: {
          [botId]: {
            accountId: 'acc-rail',
            sessionId: 'sess-rail',
            anchorRowId: rowId,
            hasOlder: false,
            hasNewer: false,
            total: 1,
            offset: 0,
            loading: false,
            messages: [makeMessage({ id: `hermes_${rowId}`, text: `row ${rowId}` })]
          }
        }
      })
      return Promise.resolve()
    })
    useBotStore.setState({ messages: { [sampleBot.id]: [] }, loadHermesAroundMessage: loadAroundSpy })

    let seq = 1
    const slow = jumpToTimelineEntry(sampleBot.id, 100, () => seq === 1)
    seq = 2
    const fast = jumpToTimelineEntry(sampleBot.id, 200, () => seq === 2)
    expect(await fast).toBe(true)
    resolveSlow()
    expect(await slow).toBe(false)
    expect(dispatchSpy).toHaveBeenCalledTimes(1)

    // SettingsView & prefsStore persistence
    expect(HERMES_TIMELINE_COLORS).toEqual([
      { value: 'neutral', label: '黑白灰' },
      { value: 'bot', label: '跟随 Bot' }
    ])
    useBotStore.setState({ settingsOpen: true, settingsTab: 'general' })
    createHookHarness()
    const appearance = findElements(
      SettingsView(),
      (el) => typeof el.type === 'function' && el.type.name === 'AppearanceSettings'
    )[0]!
    const controls = (appearance.type as () => React.ReactNode)()
    const timelineControl = findElements(controls, (el) => el.props['aria-label'] === '聊天时间线颜色')[0]!
    expect(timelineControl.props.value).toBe('neutral')
    ;(timelineControl.props.onValueChange as (val: 'neutral' | 'bot') => void)('bot')
    expect(usePrefsStore.getState().hermesTimelineColor).toBe('bot')
    expect(usePrefsStore.persist.getOptions().partialize?.(usePrefsStore.getState())?.hermesTimelineColor).toBe('bot')
  })

  it('aligns top and bottom window chevrons on the exact same right-aligned 5px dot axis', () => {
    const items = Array.from({ length: 60 }, (_, idx) => makeMessage({
      id: `hermes_${idx + 1}`,
      text: `msg ${idx}`
    }))
    const harness = createHookHarness()
    const props: HermesTimelineRailProps = {
      bot: sampleBot,
      messages: items,
      atBottom: true,
      hasEarlierHistory: true,
      loadingEarlier: false
    }
    let tree = harness.render(props)
    const initialUp = findElements(tree, (el) => el.type === 'button' && 'data-timeline-window-up' in el.props)[0]!
    ;(initialUp.props.onClick as () => void)()
    tree = harness.render(props)

    const upBtn = findElements(tree, (el) => el.type === 'button' && 'data-timeline-window-up' in el.props)[0]
    const downBtn = findElements(tree, (el) => el.type === 'button' && 'data-timeline-window-down' in el.props)[0]
    const firstDotRow = findElements(tree, (el) => el.type === 'div' && 'data-timeline-dot' in el.props)[0]

    expect(upBtn).toBeDefined()
    expect(downBtn).toBeDefined()
    expect(firstDotRow).toBeDefined()

    const upClass = String(upBtn!.props.className)
    const downClass = String(downBtn!.props.className)
    const dotClass = String(firstDotRow!.props.className)

    expect(dotClass).toContain('pr-1')
    expect(upClass).toContain('pr-1')
    expect(downClass).toContain('pr-1')
    expect(upClass).not.toContain('pr-0.5')
    expect(downClass).not.toContain('pr-0.5')

    const upAnchor = findElements(upBtn!, (el) => el.type === 'span' && String(el.props.className).includes('w-[5px]'))[0]
    const downAnchor = findElements(downBtn!, (el) => el.type === 'span' && String(el.props.className).includes('w-[5px]'))[0]
    expect(upAnchor).toBeDefined()
    expect(downAnchor).toBeDefined()
    expect(String(upAnchor!.props.className)).toContain('justify-center')
    expect(String(downAnchor!.props.className)).toContain('justify-center')
    harness.unmount()
  })

  it('clears stale remote timeline entries when evicted or when hasEarlierHistory becomes false after rewind', async () => {
    const rpc = vi.fn(async () => ({
      ok: true,
      data: {
        supported: true,
        entries: [
          { rowId: 1, preview: 'old turn 1', timestamp: 1_700_000_001_000 },
          { rowId: 5, preview: 'old turn 5', timestamp: 1_700_000_005_000 },
          { rowId: 10, preview: 'rewound turn 10', timestamp: 1_700_000_010_000 }
        ],
        pagination: { hasMore: false, nextCursor: null, total: 3 }
      }
    }))
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
      electron: { hermes: { rpc } }
    })

    const initialMessages = [
      makeMessage({ id: 'hermes_10', role: 'user', text: 'rewound turn 10' })
    ]
    const harness = createHookHarness()
    let props: HermesTimelineRailProps = {
      bot: sampleBot,
      messages: initialMessages,
      atBottom: true,
      hasEarlierHistory: true
    }

    let tree = harness.render(props)
    harness.flushEffects()
    await new Promise((resolve) => setTimeout(resolve, 0))

    tree = harness.render(props)
    expect(findElements(tree, (el) => el.props['data-timeline-dot'] !== undefined)).toHaveLength(3)

    // 1) Cache eviction clears remoteState immediately even before props change
    evictTimelineSnapshot(sampleBot.activeAccountId, sampleBot.activeSessionId)
    tree = harness.render(props)
    expect(findElements(tree, (el) => el.props['data-timeline-dot'] !== undefined)).toHaveLength(1)

    // Re-populate remoteState via fresh fetch while hasEarlierHistory is true
    harness.flushEffects()
    await new Promise((resolve) => setTimeout(resolve, 0))
    tree = harness.render(props)
    expect(findElements(tree, (el) => el.props['data-timeline-dot'] !== undefined)).toHaveLength(3)

    // 2) Rewind transitions hasEarlierHistory to false -> clears remoteState without leaving stale entries
    props = {
      bot: sampleBot,
      messages: [makeMessage({ id: 'hermes_1', role: 'user', text: 'old turn 1' })],
      atBottom: true,
      hasEarlierHistory: false
    }
    tree = harness.render(props)
    harness.flushEffects()
    tree = harness.render(props)

    const dotsAfterRewind = findElements(tree, (el) => el.props['data-timeline-dot'] !== undefined)
    expect(dotsAfterRewind).toHaveLength(1)
    expect(dotsAfterRewind[0]!.key).toBe('hermes_1')
    harness.unmount()
  })

  it('exits aroundView via clearHermesAroundView before focusing when clicking a loaded item in HermesTimelineRail', () => {
    const callOrder: string[] = []
    const clearAroundSpy = vi.fn(() => { callOrder.push('clearAround') })
    const dispatchSpy = vi.fn(() => { callOrder.push('focusMessage') })
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: dispatchSpy
    })
    vi.stubGlobal('Event', class FakeEvent { type: string; constructor(type: string) { this.type = type } })

    const loadedMessages = [
      makeMessage({ id: 'hermes_50', role: 'user', text: 'loaded recent prompt' })
    ]
    useBotStore.setState({
      messages: { [sampleBot.id]: loadedMessages },
      hermesAroundViews: {
        [sampleBot.id]: {
          accountId: sampleBot.activeAccountId,
          sessionId: sampleBot.activeSessionId!,
          anchorRowId: 2,
          loading: false,
          hasOlder: false,
          hasNewer: true,
          total: 50,
          offset: 0,
          messages: [makeMessage({ id: 'hermes_2', role: 'user', text: 'ancient prompt' })]
        }
      },
      clearHermesAroundView: clearAroundSpy as unknown as ReturnType<typeof useBotStore.getState>['clearHermesAroundView']
    })

    const harness = createHookHarness()
    const props: HermesTimelineRailProps = {
      bot: sampleBot,
      messages: loadedMessages,
      atBottom: false,
      hasEarlierHistory: false
    }
    const tree = harness.render(props)
    const { setPointerCapture, releasePointerCapture } = mockRailRefs(harness, 100)
    harness.flushEffects()

    const track = findElements(tree, (el) => el.props['data-timeline-track'] !== undefined)[0]!
    ;(track.props.onPointerDown as (e: unknown) => void)({
      button: 0, isPrimary: true, pointerId: 1, clientY: 160, clientX: 10,
      preventDefault: vi.fn(), currentTarget: { setPointerCapture }, target: null
    })
    ;(track.props.onPointerUp as (e: unknown) => void)({
      button: 0, pointerId: 1, clientY: 160, clientX: 10,
      currentTarget: { releasePointerCapture }, target: null
    })

    expect(clearAroundSpy).toHaveBeenCalledWith(sampleBot.id)
    expect(dispatchSpy).toHaveBeenCalledTimes(1)
    expect(callOrder).toEqual(['clearAround', 'focusMessage'])
    harness.unmount()
  })

  it.each([false, true])('uses the clicked around row and supersedes any pending request (loading=%s)', loading => {
    const loadAroundSpy = vi.fn(async () => {})
    const clearAroundSpy = vi.fn()
    const dispatchSpy = vi.fn()
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: dispatchSpy
    })
    vi.stubGlobal('Event', class FakeEvent { type: string; constructor(type: string) { this.type = type } })

    const mainMessages = [
      makeMessage({ id: 'hermes_500', role: 'user', text: 'latest main prompt' })
    ]
    const aroundMessages = [
      makeMessage({ id: 'hermes_10', role: 'user', text: 'around anchor prompt' }),
      makeMessage({ id: 'hermes_25', role: 'user', text: 'around sibling prompt' })
    ]
    useBotStore.setState({
      messages: { [sampleBot.id]: mainMessages },
      hermesAroundViews: {
        [sampleBot.id]: {
          accountId: sampleBot.activeAccountId,
          sessionId: sampleBot.activeSessionId!,
          anchorRowId: 10,
          loading,
          hasOlder: false,
          hasNewer: true,
          total: 500,
          offset: 0,
          messages: aroundMessages
        }
      },
      loadHermesAroundMessage: loadAroundSpy,
      clearHermesAroundView: clearAroundSpy as unknown as ReturnType<typeof useBotStore.getState>['clearHermesAroundView']
    })

    const harness = createHookHarness()
    const props: HermesTimelineRailProps = {
      bot: sampleBot,
      messages: aroundMessages,
      atBottom: false,
      hasEarlierHistory: true
    }
    const tree = harness.render(props)
    const { setPointerCapture, releasePointerCapture } = mockRailRefs(harness, 100)
    harness.flushEffects()

    const track = findElements(tree, (el) => el.props['data-timeline-track'] !== undefined)[0]!
    ;(track.props.onPointerDown as (e: unknown) => void)({
      button: 0, isPrimary: true, pointerId: 1, clientY: 160, clientX: 10,
      preventDefault: vi.fn(), currentTarget: { setPointerCapture }, target: null
    })
    ;(track.props.onPointerUp as (e: unknown) => void)({
      button: 0, pointerId: 1, clientY: 160, clientX: 10,
      currentTarget: { releasePointerCapture }, target: null
    })

    expect(clearAroundSpy).not.toHaveBeenCalled()
    if (loading) {
      expect(loadAroundSpy).toHaveBeenCalledWith(sampleBot.id, expect.any(Number))
      expect(dispatchSpy).not.toHaveBeenCalled()
    } else {
      expect(loadAroundSpy).not.toHaveBeenCalled()
      expect(dispatchSpy).toHaveBeenCalledTimes(1)
    }
    harness.unmount()
  })
})
