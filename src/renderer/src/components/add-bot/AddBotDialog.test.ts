import * as React from 'react'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SwitchPill } from '@/components/ui/Controls'
import { useBotStore } from '@/store/botStore'
import { AddBotDialog } from './AddBotDialog'

const hookRuntime = vi.hoisted(() => ({
  active: null as null | {
    useState?: typeof React.useState
    useRef?: typeof React.useRef
    useCallback?: typeof React.useCallback
    useEffect?: typeof React.useEffect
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

function collect(node: ReactNode): ReactElement<Record<string, any>>[] {
  if (Array.isArray(node)) return node.flatMap(collect)
  return isValidElement<Record<string, any>>(node) ? [node, ...collect(node.props.children)] : []
}

describe('AddBotDialog busy field disabling', () => {
  const prevOpen = useBotStore.getState().addBotOpen
  const prevKey = useBotStore.getState().addBotKey

  afterEach(() => {
    hookRuntime.active = null
    useBotStore.setState({ addBotOpen: prevOpen, addBotKey: prevKey })
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('disables API key input, useLocalKey SwitchPill, and model input while connecting', async () => {
    let resolveConfigure!: (v: unknown) => void
    const detectLocal = vi.fn(async () => ({
      reachable: true,
      baseUrl: 'http://127.0.0.1:8642',
      hasLocalEnvKey: true,
      version: '1.0.0'
    }))
    const configure = vi.fn(() => new Promise(resolve => { resolveConfigure = resolve }))
    vi.stubGlobal('window', {
      electron: {
        hermes: { detectLocal, configure }
      }
    })
    useBotStore.setState({ addBotOpen: true, addBotKey: 1 })

    const states: unknown[] = []
    const refs: Array<{ current: unknown }> = []
    let sIdx = 0
    let rIdx = 0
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
      useEffect: (() => {}) as typeof React.useEffect,
      useLayoutEffect: (() => {}) as typeof React.useLayoutEffect
    }

    const renderStep = () => {
      sIdx = 0
      rIdx = 0
      const dialog = AddBotDialog() as ReactElement<Record<string, any>>
      const conn = (dialog.type as (p: Record<string, any>) => ReactElement<Record<string, any>>)(dialog.props)
      const stepEl = conn.props.children as ReactElement<Record<string, any>>
      return (stepEl.type as (p: Record<string, any>) => ReactElement<Record<string, any>>)(stepEl.props)
    }

    const initialNodes = collect(renderStep())
    const signInMethod = initialNodes.find(el => typeof el.type === 'function' && 'mode' in el.props && 'onChange' in el.props)
    expect(signInMethod).toBeDefined()
    signInMethod!.props.onChange('api-key')

    const apiModeNodes = collect(renderStep())
    const detectBtn = apiModeNodes.find(el =>
      typeof el.props.onClick === 'function' &&
      Array.isArray(el.props.children) &&
      el.props.children.some((c: unknown) => String(c).includes('检测') || String(c).includes('Detect'))
    )
    expect(detectBtn).toBeDefined()
    await detectBtn!.props.onClick()

    const beforeSubmit = renderStep()
    expect(beforeSubmit.type).toBe('form')
    void beforeSubmit.props.onSubmit({ preventDefault: vi.fn() })

    const busyNodes = collect(renderStep())
    const apiKeyInput = busyNodes.find(el => el.type === 'input' && el.props.type === 'password')
    const modelInput = busyNodes.find(el => el.type === 'input' && el.props.placeholder === 'hermes-agent')
    const switchPill = busyNodes.find(el => el.type === SwitchPill)

    expect(apiKeyInput?.props.disabled).toBe(true)
    expect(modelInput?.props.disabled).toBe(true)
    expect(switchPill?.props.disabled).toBe(true)

    resolveConfigure({ signedIn: false, error: 'done' })
    await new Promise(resolve => setTimeout(resolve, 0))
  })
})
