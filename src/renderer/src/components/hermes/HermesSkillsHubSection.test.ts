import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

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
  useEffect: (callback: () => void | (() => void), deps?: readonly unknown[]) => runningFixture.effect(callback, deps)
}))

let hermes: { rpc: ReturnType<typeof vi.fn> }
vi.mock('@/lib/bridge', async (original) => ({
  ...await original<typeof import('@/lib/bridge')>(),
  getBridge: () => ({ hermes })
}))

import { RefreshButton } from '@/components/ui/RefreshButton'
import { HermesSkillsHubSection } from './HermesSkillsHubSection'

function elements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Props>(node)) return []
  return [node, ...elements(node.props.children), ...elements(node.props.footer)]
}

function text(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!React.isValidElement<Props>(node)) return ''
  return text(node.props.children) + text(node.props.footer)
}

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise<void>(r => queueMicrotask(r)) }

describe('HermesSkillsHubSection tab visit fetching', () => {
  beforeEach(() => {
    hermes = {
      rpc: vi.fn().mockImplementation(async (req: any) => {
        if (req.op === 'listSkillHubSources') return { ok: true, data: { indexAvailable: true, sources: [], installed: [], featured: [] } }
        if (req.op === 'listOfficialSkills') return { ok: true, data: [] }
        if (req.op === 'listSkillHubUpdates') return { ok: true, data: [] }
        return { ok: true, data: {} }
      })
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('fetches official and updates only on first visit or explicit refresh, never when switching away or back', async () => {
    const ui = fixture(() => HermesSkillsHubSection({ accountId: 'acc-hub', onChanged: vi.fn() }))
    let tree = ui.render()
    await flush()
    tree = ui.render()

    const countOp = (op: string) => hermes.rpc.mock.calls.filter(([req]) => req.op === op).length
    const clickTab = (label: string) => {
      const tab = elements(tree).find(el => el.props.role === 'tab' && text(el.props.children).trim() === label)
      expect(tab).toBeDefined()
      tab!.props.onClick()
      tree = ui.render()
    }

    expect(countOp('listOfficialSkills')).toBe(0)
    expect(countOp('listSkillHubUpdates')).toBe(0)

    // First visit to Official -> fetches once
    clickTab('官方目录')
    await flush()
    tree = ui.render()
    expect(countOp('listOfficialSkills')).toBe(1)

    // Switch away to Explore -> must NOT re-fetch Official
    clickTab('探索与搜索')
    await flush()
    tree = ui.render()
    expect(countOp('listOfficialSkills')).toBe(1)

    // Switch to Updates -> fetches Updates once, does NOT re-fetch Official
    clickTab('检查更新')
    await flush()
    tree = ui.render()
    expect(countOp('listOfficialSkills')).toBe(1)
    expect(countOp('listSkillHubUpdates')).toBe(1)

    // Switch back to Official -> does NOT re-fetch Official or Updates
    clickTab('官方目录')
    await flush()
    tree = ui.render()
    expect(countOp('listOfficialSkills')).toBe(1)
    expect(countOp('listSkillHubUpdates')).toBe(1)

    // Explicit Refresh on Official increments officialRev -> re-fetches Official only
    const refreshBtn = elements(tree).find(el => el.type === RefreshButton)
    expect(refreshBtn).toBeDefined()
    refreshBtn!.props.onClick()
    tree = ui.render()
    await flush()
    expect(countOp('listOfficialSkills')).toBe(2)
    expect(countOp('listSkillHubUpdates')).toBe(1)

    ui.unmount()
  })
})
