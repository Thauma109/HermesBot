import * as React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HermesUsagePanel } from './HermesUsagePanel'
import { clearUsageCache } from './usageReadCache'
import { invalidateHermesLogin } from '@/store/hermesLogin'

type Props = Record<string, any>
type Element = React.ReactElement<Props>
type Effect = { deps?: readonly unknown[]; cleanup?: () => void }
let runningFixture: ReturnType<typeof fixture>

// Node-only fixture: exercise the panel's real callbacks, state and effects without DOM/Electron.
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
      if (changed(latest?.deps, deps)) effects.push(() => {
        latest?.cleanup?.()
        slots[i] = { deps, cleanup: callback() }
      })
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
  useEffect: (callback: () => void | (() => void), deps: readonly unknown[]) => runningFixture.effect(callback, deps),
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot()
}))

let hermes: Record<string, ReturnType<typeof vi.fn>>
vi.mock('@/lib/bridge', async (original) => ({ ...await original<typeof import('@/lib/bridge')>(), getBridge: () => ({ hermes }) }))

function elements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Props>(node)) return []
  return [node, ...elements(node.props.children), ...elements(node.props.action), ...elements(node.props.footer)]
}
function text(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!React.isValidElement<Props>(node)) return ''
  return text(node.props.children) + text(node.props.action) + text(node.props.footer)
}
function control(tree: React.ReactNode, predicate: (el: Element) => boolean): Props {
  const match = elements(tree).find(predicate)
  if (!match) throw new Error(`Control not found: ${text(tree)}`)
  return match.props
}
const turn = () => new Promise<void>(resolve => queueMicrotask(resolve))
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0))

function report(days: number) {
  const inputTokens = days === 30 ? 3000 : 700
  return {
    periodDays: days,
    totals: { inputTokens, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0, costUsd: 0.5,
      apiCalls: 1, toolCalls: 0, sessions: 1 },
    models: [{ model: 'fixture-model', inputTokens, outputTokens: 0, costUsd: 0.5, apiCalls: 1, sessions: 1 }]
  }
}

function usage(gatewayAccountIds: string | null = '["fixture","second"]') {
  const render = fixture(() => (HermesUsagePanel as (props: Props) => Element)({
    accountId: 'fixture',
    gatewayAccountIds: gatewayAccountIds ?? undefined
  }))
  const load = async () => {
    render.render()
    await flush()
    return render.render()
  }
  const period = (tree: React.ReactNode) =>
    control(tree, el => el.props['aria-label'] === '用量统计时段').onValueChange
  return { ...render, load, period }
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('React', React)
  clearUsageCache()
  hermes = { rpc: vi.fn(async ({ days }: { days: number }) => ({ ok: true, data: report(days) })) }
})
afterEach(() => {
  vi.unstubAllGlobals()
})

it('keeps the previous period on screen and skips the gateway when flipping back', async () => {
  const ui = usage()
  let tree = await ui.load()
  expect(hermes.rpc).toHaveBeenCalledTimes(2)
  expect(text(tree)).toContain('6,000')

  // 第一次看 7 天没有缓存，仍然要真的请求网关。
  ui.period(tree)('7')
  tree = await ui.load()
  expect(hermes.rpc).toHaveBeenCalledTimes(4)
  expect(text(tree)).toContain('1,400')

  // 切回 30 天：首帧就显示原有数字，不再出现「正在读取用量…」，也不再打网关。
  ui.period(tree)('30')
  const immediate = ui.render()
  expect(text(immediate)).toContain('6,000')
  expect(text(immediate)).not.toContain('正在读取用量')
  await flush()
  tree = ui.render()
  expect(hermes.rpc).toHaveBeenCalledTimes(4)
  expect(text(tree)).toContain('6,000')

  // 用户显式点「刷新用量」必须穿透缓存，拿到最新数字。
  control(tree, el => text(el.props.children).trim() === '刷新用量' && !!el.props.onClick).onClick()
  tree = await ui.load()
  expect(hermes.rpc).toHaveBeenCalledTimes(6)
  expect(text(tree)).toContain('6,000')
  ui.unmount()
})

it('reuses the snapshot when the panel is reopened inside the cache window', async () => {
  const first = usage()
  expect(text(await first.load())).toContain('6,000')
  first.unmount()
  expect(hermes.rpc).toHaveBeenCalledTimes(2)

  // 切到别的管理页签再回来会重新挂载面板；缓存期内应当直接出数字，不再请求。
  const second = usage()
  const tree = second.render()
  expect(text(tree)).toContain('6,000')
  expect(text(tree)).not.toContain('正在读取用量')
  await flush()
  expect(hermes.rpc).toHaveBeenCalledTimes(2)
  second.unmount()
})

it('keeps the numbers and shows progress while a manual refresh is in flight', async () => {
  const ui = usage()
  let tree = await ui.load()
  expect(text(tree)).toContain('6,000')
  const release: ((reply: unknown) => void)[] = []
  hermes.rpc.mockImplementation(() => new Promise(resolve => { release.push(resolve) }))
  control(tree, el => text(el.props.children).trim() === '刷新用量' && !!el.props.onClick).onClick()
  tree = ui.render()
  // 显式刷新时旧数字还在，但用户需要知道正在读：进度行和数字要同时出现。
  expect(text(tree)).toContain('正在读取用量…')
  expect(text(tree)).toContain('6,000')
  await turn()
  release.forEach(resolve => resolve({ ok: true, data: report(30) }))
  await flush()
  tree = ui.render()
  expect(text(tree)).not.toContain('正在读取用量…')
  expect(text(tree)).toContain('6,000')
  ui.unmount()
})

it('shows progress when retrying a manual refresh that failed before', async () => {
  const ui = usage()
  let tree = await ui.load()
  expect(text(tree)).toContain('6,000')

  // 第一次刷新失败：错误条和缓存里的旧数字同时在。
  hermes.rpc.mockImplementation(async () => ({ ok: false, status: 503, message: '用量服务不可用' }))
  control(tree, el => text(el.props.children).trim() === '刷新用量' && !!el.props.onClick).onClick()
  tree = await ui.load()
  expect(text(tree)).toContain('用量服务不可用')
  expect(text(tree)).toContain('6,000')

  // 30 秒 TTL 内再点刷新：旧数字和上一次的错误都还在，但用户仍需要看到「正在读取」。
  const release: ((reply: unknown) => void)[] = []
  hermes.rpc.mockImplementation(() => new Promise(resolve => { release.push(resolve) }))
  control(tree, el => text(el.props.children).trim() === '刷新用量' && !!el.props.onClick).onClick()
  tree = ui.render()
  expect(text(tree)).toContain('正在读取用量…')
  expect(text(tree)).toContain('6,000')
  await turn()
  release.forEach(resolve => resolve({ ok: true, data: report(30) }))
  await flush()
  tree = ui.render()
  expect(text(tree)).not.toContain('正在读取用量…')
  ui.unmount()
})

it('shows the gateway failure instead of stale numbers for a period with no readable snapshot', async () => {
  hermes.rpc.mockResolvedValue({ ok: false, status: 503, message: '用量服务不可用' })
  const ui = usage()
  const tree = await ui.load()
  expect(text(tree)).toContain('用量服务不可用')
  expect(text(tree)).not.toContain('正在读取用量…')
  expect(text(tree)).not.toContain('6,000')
  ui.unmount()
})

it('shares one read between model and date views and combines the same date across profiles', async () => {
  hermes.rpc.mockImplementation(async ({ days, accountId }) => ({ ok: true, data: { ...report(days), daily: [
    { date: '2026-12-08', inputTokens: 100, outputTokens: 2, apiCalls: 1 },
    { date: '2026-12-09', inputTokens: accountId === 'fixture' ? 123 : 456, outputTokens: 3, apiCalls: 0 }
  ] } }))
  const ui = usage()
  const models = await ui.load()
  expect(text(models)).toContain('fixture-model')
  control(models, el => el.props['aria-label'] === '用量明细分组').onValueChange('date')
  const dates = text(ui.render())
  expect(dates).toContain('按网关记录的会话开始日期汇总')
  expect(dates).toContain('2026-12-0957960')
  expect(dates.indexOf('2026-12-09')).toBeLessThan(dates.indexOf('2026-12-08'))
  expect(hermes.rpc).toHaveBeenCalledTimes(2)
  ui.unmount()
})

it('loads only the current Bot from the conversation and labels a missing daily breakdown', async () => {
  const ui = usage(null)
  const tree = await ui.load()
  expect(hermes.rpc.mock.calls).toEqual([[{ accountId: 'fixture', op: 'getAnalytics', days: 30 }]])
  control(tree, el => el.props['aria-label'] === '用量明细分组').onValueChange('date')
  expect(text(ui.render())).toContain('网关暂未提供按日期的用量明细')
  ui.unmount()
})

it('drops a retired login’s history and ignores its late reply', async () => {
  const ui = usage(null)
  let completeOld!: (reply: unknown) => void
  hermes.rpc.mockImplementationOnce(() => new Promise(resolve => { completeOld = resolve }))
  ui.render()
  await turn()
  invalidateHermesLogin(['fixture'])
  hermes.rpc.mockResolvedValueOnce({ ok: true, data: report(7) })
  expect(text(await ui.load())).toContain('700')
  completeOld({ ok: true, data: report(30) })
  await flush()
  const result = text(ui.render())
  expect(result).toContain('700')
  expect(result).not.toContain('3,000')
  ui.unmount()
})

it('reuses the same in-flight history read when returning to a period before its reply', async () => {
  const ui = usage(null)
  let complete!: (reply: unknown) => void
  hermes.rpc.mockImplementationOnce(() => new Promise(resolve => { complete = resolve }))
  let tree = ui.render()
  await turn()
  ui.period(tree)('7')
  tree = await ui.load()
  expect(text(tree)).toContain('700')
  ui.period(tree)('30')
  ui.render()
  await turn()
  expect(hermes.rpc.mock.calls.map(([request]) => request.days)).toEqual([30, 7])
  complete({ ok: true, data: report(30) })
  expect(text(await ui.load())).toContain('3,000')
  ui.unmount()
})
