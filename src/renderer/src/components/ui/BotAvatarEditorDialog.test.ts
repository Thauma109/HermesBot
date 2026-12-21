import * as React from 'react'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Bot } from '@/types'
import { BotAvatarEditorDialog } from './BotAvatarEditorDialog'

const hookRuntime = vi.hoisted(() => ({
  active: null as null | {
    useState?: typeof React.useState
    useRef?: typeof React.useRef
    useCallback?: typeof React.useCallback
    useLayoutEffect?: typeof React.useLayoutEffect
  }
}))

vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof React>()
  const wrap = <K extends keyof NonNullable<typeof hookRuntime.active>>(name: K) =>
    ((...args: unknown[]) => {
      const fn = hookRuntime.active?.[name] ?? react[name]
      return (fn as (...a: unknown[]) => unknown)(...args)
    }) as (typeof react)[K]
  const patched = {
    ...react,
    useState: wrap('useState'),
    useRef: wrap('useRef'),
    useCallback: wrap('useCallback'),
    useLayoutEffect: wrap('useLayoutEffect')
  }
  return { ...patched, default: patched }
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

function collect(node: ReactNode): ReactElement<Record<string, any>>[] {
  if (Array.isArray(node)) return node.flatMap(collect)
  return isValidElement<Record<string, any>>(node) ? [node, ...collect(node.props.children)] : []
}

describe('BotAvatarEditorDialog tab sync & hermesFace highlight', () => {
  afterEach(() => {
    hookRuntime.active = null
    vi.restoreAllMocks()
  })

  it('syncs tab on reopen and highlights active shape/color when hermesFace is present even with legacy avatar', () => {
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
      useCallback: ((cb: unknown) => cb) as typeof React.useCallback,
      useLayoutEffect: ((effect: () => void | (() => void), deps?: readonly unknown[]) => {
        const i = eIdx++
        const prev = effects[i]
        if (prev && deps && prev.deps?.every((d, idx) => Object.is(d, deps[idx]))) return
        prev?.cleanup?.()
        effects[i] = { deps, cleanup: effect() || undefined }
      }) as typeof React.useLayoutEffect
    }

    const baseBot: Bot = {
      id: 'b-avatar',
      name: 'Bot',
      emoji: '',
      description: '',
      platformId: 'hermes',
      groupId: 'g',
      accountIds: ['acc-1'],
      activeAccountId: 'acc-1',
      memory: [],
      notes: '',
      createdAt: 0,
      unread: 0
    }

    const render = (bot: Bot, open: boolean) => {
      sIdx = 0
      rIdx = 0
      eIdx = 0
      return BotAvatarEditorDialog({ bot, open, onOpenChange: vi.fn() })
    }

    const first = collect(render(baseBot, true))
    const photoTab = first.find(el => el.props.role === 'tab' && el.props['aria-selected'] === false)!
    photoTab.props.onClick()
    expect(collect(render(baseBot, true)).find(el => el.props.role === 'tab' && el.props.children !== 'Bot')?.props['aria-selected']).toBe(true)

    render(baseBot, false)
    render(baseBot, true)
    const reopened = collect(render(baseBot, true))
    expect(reopened.find(el => el.props.role === 'tab' && el.props.children === 'Bot')?.props['aria-selected']).toBe(true)

    const faceBot: Bot = {
      ...baseBot,
      avatar: 'data:image/png;base64,AAA=',
      avatarShape: 'blob',
      avatarColor: 'amber',
      hermesFace: { profile: 'default', group: 'g', title: 'Face Bot', shape: 'round', color: 'ink', animated: true }
    }
    const faceNodes = collect(render(faceBot, true))
    const pressedShape = faceNodes.find(el => el.type === 'button' && el.props.title === 'blob')
    const pressedColor = faceNodes.find(el => el.type === 'button' && el.props['aria-pressed'] === true && el.props.title !== 'blob')
    expect(pressedShape?.props['aria-pressed']).toBe(true)
    expect(pressedColor).toBeDefined()
  })
})
