import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesMoaConfig } from '@shared/ipc'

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
  useEffect: (callback: () => void | (() => void), deps?: readonly unknown[]) => runningFixture.effect(callback, deps)
}))

let hermes: { rpc: ReturnType<typeof vi.fn> }
vi.mock('@/lib/bridge', async (original) => ({
  ...await original<typeof import('@/lib/bridge')>(),
  getBridge: () => ({ hermes })
}))

import { HermesMoaSection, buildMoaSavePayload, normalizeMoaDraft } from './HermesMoaSection'

function elements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Props>(node)) return []
  return [node, ...elements(node.props.children), ...elements(node.props.footer)]
}

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise<void>(r => queueMicrotask(r)) }

describe('HermesMoaSection fanout every_n clearing and normalization', () => {
  beforeEach(() => {
    hermes = { rpc: vi.fn() }
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('allows clearing fanout N while typing and normalizes to >= 1 on blur', async () => {
    const config: HermesMoaConfig = {
      referenceModels: [],
      aggregator: { provider: 'openai', model: 'gpt-5', enabled: true },
      enabled: true,
      defaultPreset: 'default',
      activePreset: 'default',
      presets: {
        default: {
          referenceModels: [],
          aggregator: { provider: 'openai', model: 'gpt-5', enabled: true },
          referenceTimeout: null,
          degradedReferencePolicy: 'loud',
          fanout: 'every_n:3',
          enabled: true
        }
      }
    }
    hermes.rpc.mockResolvedValue({ ok: true, data: config })

    const ui = fixture(() => HermesMoaSection({ accountId: 'acc-moa', models: [] }))
    ui.render()
    await flush()
    let tree = ui.render()

    const findNInput = (t: React.ReactNode) => elements(t).find(el => el.type === 'input' && el.props['aria-label'] === '扇出间隔 N')
    expect(findNInput(tree)?.props.value).toBe('3')

    // Clearing the input keeps intermediate empty string instead of snapping to '1' immediately
    findNInput(tree)!.props.onChange({ target: { value: '' } })
    tree = ui.render()
    expect(findNInput(tree)?.props.value).toBe('')

    // User can type a new digit cleanly without getting '15'
    findNInput(tree)!.props.onChange({ target: { value: '5' } })
    tree = ui.render()
    expect(findNInput(tree)?.props.value).toBe('5')

    // Clearing and blurring normalizes to '1'
    findNInput(tree)!.props.onChange({ target: { value: '' } })
    tree = ui.render()
    expect(findNInput(tree)?.props.value).toBe('')
    findNInput(tree)!.props.onBlur()
    tree = ui.render()
    expect(findNInput(tree)?.props.value).toBe('1')

    ui.unmount()
  })

  it('buildMoaSavePayload normalizes intermediate every_n: and every_n:0 to every_n:1', () => {
    const draft = normalizeMoaDraft({
      referenceModels: [],
      aggregator: { provider: 'openai', model: 'gpt-5', enabled: true },
      enabled: true,
      defaultPreset: 'default',
      activePreset: 'default',
      presets: {
        default: {
          referenceModels: [],
          aggregator: { provider: 'openai', model: 'gpt-5', enabled: true },
          referenceTimeout: null,
          degradedReferencePolicy: 'loud',
          fanout: 'every_n:',
          enabled: true
        },
        other: {
          referenceModels: [],
          aggregator: { provider: 'openai', model: 'gpt-5', enabled: true },
          referenceTimeout: null,
          degradedReferencePolicy: 'loud',
          fanout: 'every_n:0',
          enabled: true
        }
      }
    })

    const payload = buildMoaSavePayload(draft)
    expect(payload.fanout).toBe('every_n:1')
    expect(payload.presets?.default?.fanout).toBe('every_n:1')
    expect(payload.presets?.other?.fanout).toBe('every_n:1')
  })
})
