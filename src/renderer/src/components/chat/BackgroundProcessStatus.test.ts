import * as React from 'react'
import { createElement, isValidElement, type ReactElement, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import { Dialog } from '@/components/ui/Dialog'
import type { Bot } from '@/types'
import { BackgroundProcessStatus } from './BackgroundProcessStatus'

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
    useEffect: wrap('useEffect')
  }
  return { ...patched, default: patched }
})

const fixture = vi.hoisted(() => ({ count: vi.fn(() => 0) }))
vi.mock('@/store/hermesBackgroundProcesses', () => ({
  useHermesBackgroundProcessCount: fixture.count,
  beginBackgroundDetailRead: () => () => true
}))
vi.mock('@/store/hermesLogin', () => ({ useHermesLoginVersion: () => 0, onHermesLoginChange: () => () => {} }))
vi.mock('@/lib/i18n', () => ({ t: (text: string) => text, useT: () => (text: string, values?: { count: number }) =>
  text.replace('{count}', String(values?.count)) }))

const bot = { id: 'b', platformId: 'hermes', activeSessionId: 's', activeAccountId: 'a' } as Bot
const render = () => renderToStaticMarkup(createElement(BackgroundProcessStatus, { bot, composerRef: { current: null } }))

function collect(node: ReactNode): ReactElement<Record<string, any>>[] {
  if (Array.isArray(node)) return node.flatMap(collect)
  return isValidElement<Record<string, any>>(node) ? [node, ...collect(node.props.children)] : []
}

afterEach(() => {
  hookRuntime.active = null
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('shows the sidebar running count without requiring a command or launch receipt in the current turn', () => {
  fixture.count.mockReturnValue(1)
  const html = render()
  expect(fixture.count).toHaveBeenCalledWith(bot)
  expect(html).toContain('data-background-processes')
  expect(html).toContain('Background scripts running · 1')
  expect(html).not.toContain('tabindex="-1"')
  expect(html).toContain('focus-visible:outline-2')
})

it('hides the entry when the current session has no running background processes', () => {
  fixture.count.mockReturnValue(0)
  expect(render()).toBe('')
})

it('keeps the dialog mounted with an empty state when count drops to 0 while open and restores composer focus on close', async () => {
  const rpc = vi.fn()
    .mockResolvedValueOnce({ ok: true, data: [{ id: 'old', status: 'running' }] })
    .mockResolvedValueOnce({ ok: false, message: 'temporarily unavailable' })
    .mockResolvedValueOnce({ ok: true, data: [] })
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })

  const states: unknown[] = []
  const refs: Array<{ current: unknown }> = []
  const effects: Array<{ deps?: readonly unknown[]; cleanup?: () => void }> = []
  const callbacks: Array<{ deps?: readonly unknown[]; fn: unknown }> = []
  let sIdx = 0
  let rIdx = 0
  let eIdx = 0
  let cIdx = 0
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
    useCallback: ((fn: unknown, deps?: readonly unknown[]) => {
      const i = cIdx++
      const prev = callbacks[i]
      if (prev && deps && prev.deps?.every((d, idx) => Object.is(d, deps[idx]))) return prev.fn
      callbacks[i] = { deps, fn }
      return fn
    }) as typeof React.useCallback,
    useEffect: ((fn: () => void | (() => void), deps?: readonly unknown[]) => {
      const i = eIdx++
      const prev = effects[i]
      if (prev && deps && prev.deps?.every((d, idx) => Object.is(d, deps[idx]))) return
      prev?.cleanup?.()
      effects[i] = { deps, cleanup: fn() || undefined }
    }) as typeof React.useEffect
  }

  const focus = vi.fn()
  const composerRef = { current: { disabled: false, focus } as unknown as HTMLTextAreaElement }
  const renderDetails = () => {
    const wrapper = BackgroundProcessStatus({ bot, composerRef }) as ReactElement<Record<string, any>>
    sIdx = 0
    rIdx = 0
    eIdx = 0
    cIdx = 0
    return (wrapper.type as (p: Record<string, any>) => ReactNode)(wrapper.props)
  }

  fixture.count.mockReturnValue(1)
  const initialTree = renderDetails()
  const pill = collect(initialTree).find(el => 'data-background-processes' in el.props)
  expect(pill).toBeDefined()
  pill!.props.onClick()

  renderDetails()
  await new Promise(resolve => setTimeout(resolve, 0))

  const group = () => collect(renderDetails()).find(el => el.props.processes?.[0]?.id === 'old')
  expect(group()?.props.onStop).toBeTypeOf('function')
  fixture.count.mockReturnValue(0)
  expect(group()?.props.onStop).toBeUndefined()
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(group()?.props.label).toBe('上次检查的脚本')
  expect(group()?.props.onStop).toBeUndefined()
  const failedDialog = collect(renderDetails()).find(el => el.type === Dialog)
  const retry = collect(failedDialog!.props.footer).find(el => el.type === 'button')
  retry!.props.onClick()
  await new Promise(resolve => setTimeout(resolve, 0))
  expect(rpc).toHaveBeenCalledTimes(3)
  const zeroTree = renderDetails()
  const nodes = collect(zeroTree)
  expect(nodes.find(el => 'data-background-processes' in el.props)).toBeUndefined()
  const dialog = nodes.find(el => el.type === Dialog)
  expect(dialog?.props.open).toBe(true)
  expect(nodes.find(el => 'data-background-processes-empty' in el.props)).toBeDefined()

  dialog!.props.onOpenChange(false)
  const closingNodes = collect(renderDetails())
  const closingDialog = closingNodes.find(el => el.type === Dialog)
  expect(closingDialog?.props.open).toBe(false)
  const preventDefault = vi.fn()
  closingDialog!.props.onCloseAutoFocus({ preventDefault })
  expect(preventDefault).toHaveBeenCalledOnce()
  expect(focus).toHaveBeenCalledWith({ preventScroll: true })
})
