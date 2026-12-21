import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesCronJob } from '@shared/ipc'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import { clearCronReadCache } from './cronReadCache'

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

import { HermesJobsSection } from './HermesJobsSection'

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

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise<void>(r => queueMicrotask(r)) }

describe('HermesJobsSection', () => {
  beforeEach(() => {
    clearCronReadCache()
    hermes = { rpc: vi.fn() }
  })

  afterEach(() => {
    clearCronReadCache()
  })

  it('drops stale cancelJob replies and skips finally cleanup after hermesLoginVersion changes', async () => {
    let resolveCancel!: (v: any) => void
    const runningJob: HermesCronJob = {
      id: 'job-1',
      name: 'Nightly Sync',
      schedule: '0 2 * * *',
      enabled: true,
      paused: false,
      running: true,
      state: 'running'
    }

    hermes.rpc.mockImplementation((req: any) => {
      if (req.op === 'listJobs') return Promise.resolve({ ok: true, data: [runningJob] })
      if (req.op === 'cancelJob') return new Promise(resolve => { resolveCancel = resolve })
      return Promise.resolve({ ok: true, data: {} })
    })

    const ui = fixture(() => HermesJobsSection({ accountId: 'acc-cron', dashboard: true }))
    ui.render()
    await flush()
    let tree = ui.render()

    // Trigger cancelJob via the MenuItem ("停止本次运行") or stop button
    const stopControl = elements(tree).find(el =>
      text(el.props.children).includes('停止本次运行') && (typeof el.props.onSelect === 'function' || typeof el.props.onClick === 'function')
    )
    expect(stopControl).toBeDefined()
    const trigger = stopControl!.props.onSelect ?? stopControl!.props.onClick
    trigger()
    tree = ui.render()
    expect(text(tree)).toContain('正在停止')

    // Re-login / switch gateway on the same accountId while cancelJob is still in flight
    const listCallsBefore = hermes.rpc.mock.calls.filter(([r]) => r.op === 'listJobs').length
    invalidateHermesLogin(['acc-cron'])
    tree = ui.render()
    await flush()
    const listCallsAfterRelogin = hermes.rpc.mock.calls.filter(([r]) => r.op === 'listJobs').length
    expect(listCallsAfterRelogin).toBeGreaterThanOrEqual(listCallsBefore)

    // Stale cancelJob resolves now -> must NOT show notice or trigger extra jobs.refresh()
    resolveCancel({ ok: true, data: { cancelled: true } })
    await flush()
    tree = ui.render()
    expect(text(tree)).not.toContain('已请求停止本次运行')
    expect(hermes.rpc.mock.calls.filter(([r]) => r.op === 'listJobs').length).toBe(listCallsAfterRelogin)

    ui.unmount()
  })

  const job = { id: 'one', name: '晨报', schedule: 'every 1h', enabled: true, paused: false }
  const mount = (dashboard = true) => fixture(() => HermesJobsSection({ accountId: 'acc', dashboard }))
  const select = (tree: React.ReactNode, label: string) => {
    const item = elements(tree).find(el => el.props.onSelect && text(el).trim() === label)!
    expect(item.props.disabled).toBeFalsy()
    item.props.onSelect()
  }

  it('keeps the confirmed pause and run confirmation when an unmounted list returns late', async () => {
    let resolveOld!: (reply: unknown) => void
    hermes.rpc.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
      .mockResolvedValueOnce({ ok: true, data: [job] })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true, data: [{ ...job, paused: true, enabled: false }] })
      .mockImplementation(() => new Promise(() => {}))
    const old = mount()
    old.render()
    old.unmount()
    const current = mount()
    current.render()
    await flush()
    select(current.render(), '暂停')
    await flush()
    current.render()
    await flush()
    expect(text(current.render())).toContain('已暂停')
    resolveOld({ ok: true, data: [job] })
    await flush()
    current.unmount()

    const reopened = mount()
    const first = reopened.render()
    expect(text(first)).toContain('已暂停')
    select(first, '立即运行')
    expect(text(reopened.render())).toContain('恢复并运行')
    expect(hermes.rpc).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'runJob' }))
    elements(reopened.render()).find(el => el.props.onClick && text(el) === '恢复并运行')!.props.onClick()
    expect(hermes.rpc).toHaveBeenCalledWith({ op: 'runJob', accountId: 'acc', jobId: job.id })
    reopened.unmount()
  })

  it.each(['暂停', '立即运行'])('keeps %s locked across remount until its RPC settles', async label => {
    let resolveAction!: (reply: unknown) => void
    hermes.rpc.mockResolvedValueOnce({ ok: true, data: [job] })
      .mockImplementationOnce(() => new Promise(resolve => { resolveAction = resolve }))
      .mockImplementation(() => new Promise(() => {}))
    const first = mount()
    first.render()
    await flush()
    select(first.render(), label)
    first.unmount()
    const next = mount()
    const tree = next.render()
    const run = elements(tree).find(el => el.props.onSelect && text(el).trim() === '立即运行')!
    expect(run.props.disabled).toBe(true)
    run.props.onSelect()
    expect(hermes.rpc.mock.calls.map(([req]) => req.op)).toEqual([
      'listJobs', label === '暂停' ? 'toggleJob' : 'runJob', 'listJobs'
    ])
    if (label === '立即运行') {
      const stop = elements(tree).find(el => el.props.label === '停止本次运行')!
      expect(stop.props.disabled).toBe(false)
      hermes.rpc.mockResolvedValueOnce({ ok: true, data: { cancelled: true } })
      stop.props.onClick()
      expect(hermes.rpc).toHaveBeenCalledWith({ op: 'cancelJob', accountId: 'acc', jobId: job.id })
      await flush()
      expect(text(next.render())).toContain('已请求停止本次运行')
    }
    resolveAction({ ok: false, message: '操作失败' })
    await flush()
    expect(text(next.render())).toContain('操作失败')
    select(next.render(), '立即运行')
    expect(hermes.rpc.mock.calls.at(-1)![0].op).toBe('runJob')
    next.unmount()
  })

  it('isolates pending API runs by job and login, even if the previous run finishes late', async () => {
    let finishOld!: (reply: unknown) => void
    const list = { ok: true, data: [job, { ...job, id: 'two' }] }
    hermes.rpc.mockResolvedValueOnce(list)
      .mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve }))
      .mockImplementation(req => req.op === 'listJobs' ? Promise.resolve(list) : new Promise(() => {}))
    const runs = (tree: React.ReactNode) => elements(tree).filter(el => el.type === 'li')
      .map(row => elements(row).find(el => el.props.onClick && !el.props.label)!)
    const first = mount(false)
    first.render()
    await flush()
    runs(first.render())[0]!.props.onClick()
    first.unmount()
    const next = mount(false)
    expect(runs(next.render()).map(el => el.props.disabled)).toEqual([true, false])
    invalidateHermesLogin(['acc'])
    next.render()
    await flush()
    const fresh = runs(next.render())
    expect(fresh.map(el => el.props.disabled)).toEqual([false, false])
    fresh[0]!.props.onClick()
    finishOld({ ok: false, message: '旧网关错误' })
    await flush()
    expect(runs(next.render()).map(el => el.props.disabled)).toEqual([true, false])
    expect(text(next.render())).not.toContain('旧网关错误')
    next.unmount()
  })

  it('applies a pending pause to a reopened tab and ignores its earlier background read', async () => {
    let resolvePause!: (reply: unknown) => void
    let resolveRead!: (reply: unknown) => void
    hermes.rpc.mockResolvedValueOnce({ ok: true, data: [job] })
      .mockImplementationOnce(() => new Promise(resolve => { resolvePause = resolve }))
      .mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve }))
    const first = mount()
    first.render()
    await flush()
    select(first.render(), '暂停')
    first.unmount()
    const next = mount()
    expect(text(next.render())).toContain('正在暂停…')
    resolvePause({ ok: true })
    await flush()
    expect(text(next.render())).toContain('已暂停')
    resolveRead({ ok: true, data: [job] })
    await flush()
    select(next.render(), '立即运行')
    expect(text(next.render())).toContain('恢复并运行')
    expect(hermes.rpc).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'runJob' }))
    next.unmount()
  })

  it('allows independent stops but coalesces the button and menu on the same running job', async () => {
    const releases = new Map<string, (reply: unknown) => void>()
    const running = { ...job, running: true }
    hermes.rpc.mockImplementation(req => req.op === 'listJobs'
      ? Promise.resolve({ ok: true, data: [running, { ...running, id: 'two', name: '晚报' }] })
      : new Promise(resolve => { releases.set(req.jobId, resolve) }))
    const ui = mount()
    ui.render()
    await flush()
    const stops = () => elements(ui.render()).filter(el => el.props.label === '停止本次运行')
    const menus = () => elements(ui.render()).filter(el => el.props.onSelect && text(el).trim() === '停止本次运行')
    const firstMenu = menus()[0]!
    stops()[0]!.props.onClick()
    firstMenu.props.onSelect()
    expect(stops().map(el => el.props.disabled)).toEqual([true, false])
    menus()[1]!.props.onSelect()
    expect(hermes.rpc.mock.calls.filter(([q]) => q.op === 'cancelJob').map(([q]) => q.jobId)).toEqual(['one', 'two'])
    expect(stops().map(el => el.props.disabled)).toEqual([true, true])
    releases.get('two')!({ ok: true, data: { cancelled: true } })
    await flush()
    expect(menus().map(el => el.props.disabled)).toEqual([true, false])
    releases.get('one')!({ ok: false, message: '停止失败' })
    await flush()
    expect(stops().map(el => el.props.disabled)).toEqual([false, false])
    const rows = elements(ui.render()).filter(el => el.type === 'li')
    expect(text(rows[0])).toContain('停止失败')
    expect(text(rows[1])).toContain('已请求停止本次运行')
    ui.unmount()
  })

  it.each([
    { clicked: 'A', receipt: 'A', current: 'B', show: false },
    { clicked: 'A', receipt: null, current: 'B', show: false },
    { clicked: 'A', receipt: 'A', current: 'A', show: true },
    { clicked: null, receipt: null, current: null, show: true }
  ])('scopes a pending stop across remounts ($clicked / $receipt / $current)', async ({ clicked, receipt, current, show }) => {
    let finish!: (reply: unknown) => void
    const running = { ...job, running: true }
    hermes.rpc.mockResolvedValueOnce({ ok: true, data: [{ ...running, runningExecutionId: clicked }] })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValue({ ok: true, data: [{ ...running, runningExecutionId: current }] })
    const first = mount()
    first.render()
    await flush()
    select(first.render(), '停止本次运行')
    first.unmount()
    const next = mount()
    next.render()
    await flush()
    finish({ ok: true, data: { cancelled: true, executionId: receipt } })
    await flush()
    next.render()
    await flush()
    const row = text(next.render())
    expect(row).toContain('运行中')
    expect(row.includes('已请求停止本次运行')).toBe(show)
    next.unmount()
  })

  it.each([false, true])('only sends the trimmed prompt when edited (edited=%s)', async edited => {
    const src = { ...job, prompt: '   已保存的指令\n' }
    hermes.rpc.mockImplementation(async req => ({ ok: true, data: req.op === 'listJobs' ? [src] : [] }))
    const ui = mount()
    ui.render()
    await flush()
    select(ui.render(), '编辑')
    const editor = elements(ui.render()).find(el => el.props.job && el.props.onSaved)!
    const form = fixture(() => (editor.type as (props: Props) => Element)(editor.props))
    form.render()
    await flush()
    const fields = elements(form.render())
    fields.find(el => el.type === 'input' && el.props.value === job.name)!.props.onChange({ target: { value: '新名称' } })
    if (edited) fields.find(el => el.type === 'textarea')!.props.onChange({ target: { value: '  新指令  ' } })
    elements(form.render()).find(el => el.type === 'form')!.props.onSubmit({ preventDefault: vi.fn() })
    await flush()
    expect(hermes.rpc).toHaveBeenCalledWith({
      op: 'updateJob', accountId: 'acc', jobId: job.id,
      updates: edited ? { name: '新名称', prompt: '新指令' } : { name: '新名称' }
    })
    form.unmount()
    ui.unmount()
  })

  it.each([true, false])('sends script-only mode when clearing a prompt (initial noAgent=%s)', async wasScript => {
    const src = { ...job, noAgent: wasScript, script: 'report', prompt: 'old content' }
    hermes.rpc.mockImplementation(async req => ({ ok: true, data: req.op === 'listJobs' ? [src] : [] }))
    const ui = mount()
    ui.render()
    await flush()
    select(ui.render(), '编辑')
    const editor = elements(ui.render()).find(el => el.props.job && el.props.onSaved)!
    const form = fixture(() => (editor.type as (props: Props) => Element)(editor.props))
    form.render()
    await flush()
    if (!wasScript) elements(form.render()).find(el => el.props.type === 'checkbox')!.props.onChange({ target: { checked: true } })
    const input = elements(form.render()).find(el => el.type === 'textarea')!
    expect(input.props.required).toBe(false)
    input.props.onChange({ target: { value: '' } })
    elements(form.render()).find(el => el.type === 'form')!.props.onSubmit({ preventDefault: vi.fn() })
    await flush()
    expect(hermes.rpc).toHaveBeenCalledWith({
      op: 'updateJob', accountId: 'acc', jobId: job.id, updates: { prompt: '', noAgent: true }
    })
    form.unmount()
    ui.unmount()
  })

  it('disables API run during execution and keeps it available for idle jobs', async () => {
    hermes.rpc.mockResolvedValue({ ok: true, data: [{ ...job, running: true }, { ...job, id: 'two' }] })
    const ui = mount(false)
    ui.render()
    await flush()
    const rows = elements(ui.render()).filter(el => el.type === 'li')
    const runs = rows.map(row => elements(row).find(el => el.props.onClick && !el.props.label)!)
    expect(runs.map(el => el.props.disabled)).toEqual([true, false])
    runs[0]!.props.onClick()
    expect(hermes.rpc).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'runJob' }))
    runs[1]!.props.onClick()
    expect(hermes.rpc).toHaveBeenCalledWith({ op: 'runJob', accountId: 'acc', jobId: 'two' })
    ui.unmount()
  })
})
