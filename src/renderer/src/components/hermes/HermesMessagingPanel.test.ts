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

vi.mock('./useMessagingChannels', () => ({
  useMessagingChannels: () => ({
    data: [{ id: 'whatsapp', name: 'WhatsApp', state: 'not_configured', enabled: false }],
    loading: false,
    error: '',
    refresh: vi.fn(),
    toggle: vi.fn(),
    saving: new Map(),
    notices: new Map()
  })
}))

import { HermesMessagingPanel } from './HermesMessagingPanel'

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

describe('ChannelQrOnboardingDialog cancel lock and unmount cleanup', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    hermes = { rpc: vi.fn() }
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function openQrDialog() {
    const panel = fixture(() => HermesMessagingPanel({ accountId: 'acc-msg' }))
    panel.render()
    let tree = panel.render()
    const qrBtn = elements(tree).find(el => text(el.props.children).includes('扫码引导') && el.props.onClick)
    expect(qrBtn).toBeDefined()
    qrBtn!.props.onClick()
    tree = panel.render()
    const dialogEl = elements(tree).find(el => typeof el.type === 'function' && el.props.platform === 'whatsapp')
    expect(dialogEl).toBeDefined()
    return { panel, dialogEl: dialogEl! }
  }

  it('locks dialog actions while cancelling and prevents duplicate cancel RPCs', async () => {
    let resolveCancel!: (v: any) => void
    hermes.rpc.mockImplementation((req: any) => {
      if (req.op === 'listPairings') return Promise.resolve({ ok: true, data: [] })
      if (req.op === 'startChannelQrOnboarding') {
        return Promise.resolve({ ok: true, data: { pairingId: 'pair-1', status: 'connected' } })
      }
      if (req.op === 'cancelChannelQrOnboarding') {
        return new Promise(resolve => { resolveCancel = resolve })
      }
      return Promise.resolve({ ok: true, data: {} })
    })

    const { panel, dialogEl } = openQrDialog()
    const onClose = vi.fn()
    const dialog = fixture(() => (dialogEl.type as any)({ ...dialogEl.props, onClose }))
    let dTree = dialog.render()

    // Start onboarding
    elements(dTree).find(el => text(el.props.children).includes('开始扫码引导') && el.props.onClick)!.props.onClick()
    await flush()
    dTree = dialog.render()

    // Click cancel -> locks both cancel and apply buttons while in flight
    const cancelBtn = elements(dTree).find(el => text(el.props.children).includes('取消引导') && el.props.onClick)!
    cancelBtn.props.onClick()
    dTree = dialog.render()

    const cancellingBtn = elements(dTree).find(el => text(el.props.children).includes('正在取消') && typeof el.props.onClick === 'function')
    const applyBtn = elements(dTree).find(el => text(el.props.children).includes('保存并启用') && typeof el.props.onClick === 'function')
    expect(cancellingBtn?.props.disabled).toBe(true)
    expect(applyBtn?.props.disabled).toBe(true)

    // Second click while cancelling must be ignored
    cancellingBtn?.props.onClick?.()
    expect(hermes.rpc.mock.calls.filter(([r]) => r.op === 'cancelChannelQrOnboarding')).toHaveLength(1)

    resolveCancel({ ok: true, data: {} })
    await flush()
    expect(onClose).toHaveBeenCalledTimes(1)

    // Unmounting after explicit cancel must NOT send a second cancel RPC
    dialog.unmount()
    expect(hermes.rpc.mock.calls.filter(([r]) => r.op === 'cancelChannelQrOnboarding')).toHaveLength(1)
    panel.unmount()
  })

  it('cancels active unapplied pairing on unmount, but does not cancel after apply succeeds', async () => {
    hermes.rpc.mockImplementation((req: any) => {
      if (req.op === 'listPairings') return Promise.resolve({ ok: true, data: [] })
      if (req.op === 'startChannelQrOnboarding') {
        return Promise.resolve({ ok: true, data: { pairingId: 'pair-unmount', status: 'connected' } })
      }
      return Promise.resolve({ ok: true, data: { applied: true } })
    })

    // Case 1: unmount while unapplied -> sends cancelChannelQrOnboarding
    const first = openQrDialog()
    const d1 = fixture(() => (first.dialogEl.type as any)({ ...first.dialogEl.props, onClose: vi.fn() }))
    let t1 = d1.render()
    elements(t1).find(el => text(el.props.children).includes('开始扫码引导') && el.props.onClick)!.props.onClick()
    await flush()
    d1.render()
    d1.unmount()
    expect(hermes.rpc).toHaveBeenCalledWith({
      accountId: 'acc-msg',
      op: 'cancelChannelQrOnboarding',
      platform: 'whatsapp',
      pairingId: 'pair-unmount'
    })
    first.panel.unmount()

    // Case 2: apply succeeds then unmount -> does NOT send cancelChannelQrOnboarding
    hermes.rpc.mockClear()
    const second = openQrDialog()
    const d2 = fixture(() => (second.dialogEl.type as any)({ ...second.dialogEl.props, onClose: vi.fn(), onApplied: vi.fn() }))
    let t2 = d2.render()
    elements(t2).find(el => text(el.props.children).includes('开始扫码引导') && el.props.onClick)!.props.onClick()
    await flush()
    t2 = d2.render()
    elements(t2).find(el => text(el.props.children).includes('保存并启用') && el.props.onClick)!.props.onClick()
    await flush()
    d2.unmount()
    expect(hermes.rpc.mock.calls.filter(([r]) => r.op === 'cancelChannelQrOnboarding')).toHaveLength(0)
    second.panel.unmount()
  })
})
