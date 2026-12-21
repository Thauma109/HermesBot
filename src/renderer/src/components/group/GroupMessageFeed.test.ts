import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesGroupChat, HermesGroupChatEvent } from '@shared/ipc'

type Props = Record<string, any>
type Element = React.ReactElement<Props>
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
    memo(callback: any, deps: readonly unknown[]) {
      const i = cursor++
      if (changed(slots[i]?.deps, deps)) slots[i] = { deps, callback }
      return slots[i].callback
    },
    useMemoValue(factory: () => unknown, deps: readonly unknown[]) {
      const i = cursor++
      if (changed(slots[i]?.deps, deps)) slots[i] = { deps, value: factory() }
      return slots[i].value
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

vi.mock('react', async (original) => ({
  ...await original<typeof React>(),
  useState: (value: unknown) => runningFixture.state(value),
  useRef: (value: unknown) => runningFixture.ref(value),
  useCallback: (callback: unknown, deps: readonly unknown[]) => runningFixture.memo(callback, deps),
  useMemo: (factory: () => unknown, deps: readonly unknown[]) => runningFixture.useMemoValue(factory, deps),
  useEffect: (callback: () => void | (() => void), deps?: readonly unknown[]) => runningFixture.effect(callback, deps),
  useLayoutEffect: (callback: () => void | (() => void), deps?: readonly unknown[]) => runningFixture.effect(callback, deps)
}))

import { GroupMessageFeed } from './GroupMessageFeed'

function elements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Props>(node)) return []
  return [node, ...elements(node.props.children)]
}

const room: HermesGroupChat = {
  roomId: 'room-1',
  profile: 'default',
  name: 'Test Room',
  members: [{ id: 'm1', name: 'Bot 1', profile: 'default' }]
}

describe('GroupMessageFeed auto-scroll on user send and ResizeObserver', () => {
  let resizeCallback: (() => void) | undefined
  let observedEl: unknown
  const disconnect = vi.fn()

  beforeEach(() => {
    resizeCallback = undefined
    observedEl = undefined
    disconnect.mockReset()
    class MockResizeObserver {
      constructor(cb: () => void) {
        resizeCallback = cb
      }
      observe(el: unknown) {
        observedEl = el
      }
      disconnect() {
        disconnect()
      }
    }
    vi.stubGlobal('ResizeObserver', MockResizeObserver)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('scrolls back to bottom when scrollToBottomSignal increments and keeps bottom locked on inner list resize', () => {
    const scroller = { scrollTop: 1000, scrollHeight: 1500, clientHeight: 500 }
    const innerList = {}
    let events: HermesGroupChatEvent[] = [
      { seq: 1, eventId: 'e1', kind: 'message.member', author: 'Bot 1', text: 'hello' }
    ]
    let scrollToBottomSignal = 0

    const attachRefs = (tree: React.ReactNode) => {
      const els = elements(tree)
      const feedDiv = els.find(el => el.type === 'div' && 'data-group-message-feed' in el.props)
      const feedRef = (feedDiv as any)?.ref ?? feedDiv?.props?.ref
      if (feedRef && typeof feedRef === 'object') {
        feedRef.current = scroller
      }
      const listDiv = feedDiv
        ? elements(feedDiv.props.children).find(el => el.type === 'div' && ((el as any).ref || el.props?.ref))
        : undefined
      const listRef = (listDiv as any)?.ref ?? listDiv?.props?.ref
      if (listRef && typeof listRef === 'object') {
        listRef.current = innerList
      }
      return feedDiv
    }

    const renderFeed = (GroupMessageFeed as any).type as (props: React.ComponentProps<typeof GroupMessageFeed>) => React.ReactElement
    const ui = fixture(() => renderFeed({
      room,
      events,
      bots: [],
      scrollToBottomSignal
    }))

    // First render creates refs; attach DOM stubs and re-render so effects observe them
    let tree = ui.render()
    const feedDiv = attachRefs(tree)
    expect(feedDiv).toBeDefined()

    // Simulate scrolling up away from bottom (stickToBottom = false)
    scroller.scrollTop = 100
    feedDiv!.props.onScroll()

    // Sending a message increments scrollToBottomSignal -> forces stickToBottom = true and scrolls to bottom
    scrollToBottomSignal = 1
    events = [
      ...events,
      { seq: 2, eventId: 'e2', kind: 'message.user', author: 'me', text: 'new question' }
    ]
    scroller.scrollHeight = 1800
    tree = ui.render()
    attachRefs(tree)
    expect(scroller.scrollTop).toBe(1800)

    // Also verify ResizeObserver keeps scrollTop pinned to growing scrollHeight while sticky
    const ui2 = fixture(() => {
      const t = renderFeed({ room, events, bots: [], scrollToBottomSignal })
      attachRefs(t)
      return t
    })
    ui2.render()
    expect(observedEl).toBe(innerList)
    expect(resizeCallback).toBeTypeOf('function')

    scroller.scrollHeight = 2200
    resizeCallback!()
    expect(scroller.scrollTop).toBe(2200)

    ui2.unmount()
    expect(disconnect).toHaveBeenCalledTimes(1)
    ui.unmount()
  })
})
