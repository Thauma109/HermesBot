import * as React from 'react'
import { isValidElement, type ReactElement, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { useBotStore } from '@/store/botStore'
import { ConfigureSectionsDialog } from './ConfigureSectionsDialog'

const hookRuntime = vi.hoisted(() => ({
  active: null as null | {
    useState?: typeof React.useState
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

function collect(node: ReactNode): ReactElement<Record<string, any>>[] {
  if (Array.isArray(node)) return node.flatMap(collect)
  return isValidElement<Record<string, any>>(node) ? [node, ...collect(node.props.children)] : []
}

describe('ConfigureSectionsDialog draft synchronization', () => {
  const prevGroups = useBotStore.getState().groups

  afterEach(() => {
    hookRuntime.active = null
    useBotStore.setState({ groups: prevGroups })
    vi.restoreAllMocks()
  })

  it('clears drafts on reopen and after blur rename so external store names are never shadowed', () => {
    useBotStore.setState({
      groups: [{ id: 'g1', name: 'Work' }]
    })

    const states: unknown[] = []
    const effects: Array<{ deps?: readonly unknown[]; cleanup?: () => void }> = []
    let sIdx = 0
    let eIdx = 0
    hookRuntime.active = {
      useState: ((init: unknown) => {
        const i = sIdx++
        if (!(i in states)) states[i] = typeof init === 'function' ? (init as () => unknown)() : init
        return [states[i], (next: unknown) => {
          states[i] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[i]) : next
        }]
      }) as typeof React.useState,
      useEffect: ((effect: () => void | (() => void), deps?: readonly unknown[]) => {
        const i = eIdx++
        const prev = effects[i]
        if (prev && deps && prev.deps?.every((d, idx) => Object.is(d, deps[idx]))) return
        prev?.cleanup?.()
        effects[i] = { deps, cleanup: effect() || undefined }
      }) as typeof React.useEffect
    }

    const render = (open: boolean) => {
      sIdx = 0
      eIdx = 0
      return ConfigureSectionsDialog({ open, onOpenChange: vi.fn() })
    }

    const firstInput = collect(render(true)).find(el => el.type === 'input')!
    expect(firstInput.props.value).toBe('Work')
    firstInput.props.onChange({ target: { value: 'Stale Draft' } })
    expect(collect(render(true)).find(el => el.type === 'input')!.props.value).toBe('Stale Draft')

    render(false)
    useBotStore.getState().renameGroup('g1', 'Renamed Externally')
    const reopenedInput = collect(render(true)).find(el => el.type === 'input')!
    expect(reopenedInput.props.value).toBe('Renamed Externally')

    reopenedInput.props.onChange({ target: { value: 'New Name' } })
    collect(render(true)).find(el => el.type === 'input')!.props.onBlur()
    expect(useBotStore.getState().groups.find(g => g.id === 'g1')?.name).toBe('New Name')

    useBotStore.getState().renameGroup('g1', 'Updated Again')
    expect(collect(render(true)).find(el => el.type === 'input')!.props.value).toBe('Updated Again')
  })
})
