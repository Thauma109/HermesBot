import * as React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HermesSkillItem, HermesToolsetItem } from '@shared/ipc'
import { t } from '@/lib/i18n'
import { HermesSkillsSection, HermesToolsetsSection } from './HermesInfoSections'
import { ProfileCapabilities } from './HermesGatewaySettingsPanel'
import { HermesMessagingPanel } from './HermesMessagingPanel'
import { useGatewayData } from './useGatewayData'
import {
  clearGatewaySettingsCache,
  readGatewaySettingsCache,
  saveGatewaySettingsCache
} from './gatewaySettingsCache'
import { invalidateHermesLogin } from '@/store/hermesLogin'

type Props = Record<string, any>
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
  useMemo: (factory: () => unknown, deps: readonly unknown[]) => runningFixture.useMemoValue(factory, deps),
  useEffect: (callback: () => void | (() => void), deps?: readonly unknown[]) => runningFixture.effect(callback, deps)
}))

let hermes: { rpc: ReturnType<typeof vi.fn> }
vi.mock('@/store/hermesLogin', async original => {
  const actual = await original<typeof import('@/store/hermesLogin')>()
  return { ...actual, useHermesLoginVersion: actual.hermesLoginVersion }
})
vi.mock('@/lib/bridge', async (original) => ({
  ...await original<typeof import('@/lib/bridge')>(),
  getBridge: () => ({ hermes })
}))

function text(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!React.isValidElement<Props>(node)) return ''
  return text(node.props.children) + text(node.props.action) + text(node.props.footer)
}

const turn = () => new Promise<void>(resolve => queueMicrotask(resolve))
async function flush() { for (let i = 0; i < 12; i++) await turn() }

const skill = (name: string): HermesSkillItem => ({ name, category: 'test', description: `${name} 描述` })
const toolset = (name: string, enabled = true): HermesToolsetItem => ({ name, label: name, enabled, configured: true, tools: [`${name}-tool`] })

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-12-09T00:00:00Z'))
  vi.stubGlobal('React', React)
  hermes = { rpc: vi.fn() }
  clearGatewaySettingsCache()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  clearGatewaySettingsCache()
})

it('paints the cached skills list on the first frame and issues no RPC inside the revalidation window', async () => {
  saveGatewaySettingsCache('acc-warm-skills', 'skills', [skill('skill-cached')])
  const ui = fixture(() => HermesSkillsSection({ accountId: 'acc-warm-skills' }))
  let tree = ui.render()
  // Manage tab remount: the previous read is on screen before any gateway reply.
  expect(text(tree)).toContain('skill-cached')
  expect(text(tree)).not.toContain(t('Loading…'))
  await flush()
  expect(hermes.rpc).not.toHaveBeenCalled()
  tree = ui.render()
  expect(text(tree)).toContain('skill-cached')
})

it('loads skills once when nothing is cached and paints the loading line first', async () => {
  hermes.rpc.mockResolvedValue({ ok: true, data: [skill('skill-fetched')] })
  const ui = fixture(() => HermesSkillsSection({ accountId: 'acc-cold-skills' }))
  let tree = ui.render()
  expect(text(tree)).toContain(t('Loading…'))
  await flush()
  expect(hermes.rpc).toHaveBeenCalledExactlyOnceWith({ accountId: 'acc-cold-skills', op: 'skills' })
  tree = ui.render()
  expect(text(tree)).toContain('skill-fetched')
  expect(text(tree)).not.toContain(t('Loading…'))
  expect(readGatewaySettingsCache<HermesSkillItem[]>('acc-cold-skills', 'skills')?.value).toEqual([skill('skill-fetched')])
})

it('keeps the cached toolsets visible when the background revalidation fails', async () => {
  vi.setSystemTime(new Date('2026-12-09T00:00:00Z'))
  saveGatewaySettingsCache('acc-stale-toolsets', 'toolsets', [toolset('toolset-cached')])
  vi.setSystemTime(new Date('2026-12-09T00:00:11Z'))
  hermes.rpc.mockResolvedValue({ ok: false, message: '网关超时' })
  const ui = fixture(() => HermesToolsetsSection({ accountId: 'acc-stale-toolsets' }))
  let tree = ui.render()
  expect(text(tree)).toContain('toolset-cached')
  expect(text(tree)).not.toContain(t('Loading…'))
  await flush()
  expect(hermes.rpc).toHaveBeenCalledExactlyOnceWith({ accountId: 'acc-stale-toolsets', op: 'toolsets' })
  tree = ui.render()
  // Rows stay usable; the failure is an advisory line, not an empty panel.
  expect(text(tree)).toContain('toolset-cached')
  expect(text(tree)).toContain('网关超时')
  expect(text(tree)).toContain('当前显示上次读取的结果')
  expect(text(tree)).not.toContain(t('Loading…'))
})

it('drops a skills reply that lands after the account was re-logged in', async () => {
  let release!: (value: unknown) => void
  hermes.rpc.mockReturnValueOnce(new Promise(done => { release = done }))
  const ui = fixture(() => HermesSkillsSection({ accountId: 'acc-inflight-skills' }))
  expect(text(ui.render())).toContain(t('Loading…'))
  await flush()
  expect(hermes.rpc).toHaveBeenCalledExactlyOnceWith({ accountId: 'acc-inflight-skills', op: 'skills' })

  invalidateHermesLogin(['acc-inflight-skills'])
  release({ ok: true, data: [skill('old-gateway-skill')] })
  await flush()

  expect(text(ui.render())).not.toContain('old-gateway-skill')
  expect(readGatewaySettingsCache('acc-inflight-skills', 'skills')).toBeUndefined()
})

it('treats a cached empty list as a hit instead of refetching', async () => {
  saveGatewaySettingsCache('acc-empty-skills', 'skills', [])
  const ui = fixture(() => HermesSkillsSection({ accountId: 'acc-empty-skills' }))
  const tree = ui.render()
  expect(text(tree)).toContain(t('No installed skills'))
  expect(text(tree)).not.toContain(t('Loading…'))
  await flush()
  expect(hermes.rpc).not.toHaveBeenCalled()
})

it('does not let another instance’s in-flight reply undo a newer optimistic write', async () => {
  // The Manage tab section and the settings overlay tab are alive at the same time and share one
  // account+op cache entry. The overlay writes optimistically while the section's silent
  // revalidation is still in flight; that reply predates the write.
  saveGatewaySettingsCache('acc-dual-toolsets', 'toolsets', [toolset('toolset-a', true)])
  const settingsTab = fixture(() => useGatewayData<HermesToolsetItem[]>('acc-dual-toolsets', 'toolsets'))
  const settingsApi = settingsTab.render()
  await flush()
  expect(hermes.rpc).not.toHaveBeenCalled()

  vi.setSystemTime(new Date('2026-12-09T00:00:15Z'))
  let release!: (value: unknown) => void
  hermes.rpc.mockReturnValueOnce(new Promise(done => { release = done }))
  const manageTab = fixture(() => HermesToolsetsSection({ accountId: 'acc-dual-toolsets' }))
  manageTab.render()
  await flush()
  expect(hermes.rpc).toHaveBeenCalledExactlyOnceWith({ accountId: 'acc-dual-toolsets', op: 'toolsets' })

  settingsApi.setData([toolset('toolset-a', false)])
  expect(readGatewaySettingsCache<HermesToolsetItem[]>('acc-dual-toolsets', 'toolsets')?.value)
    .toEqual([toolset('toolset-a', false)])

  release({ ok: true, data: [toolset('toolset-a', true)] })
  await flush()

  expect(readGatewaySettingsCache<HermesToolsetItem[]>('acc-dual-toolsets', 'toolsets')?.value)
    .toEqual([toolset('toolset-a', false)])
})

it('keeps a concurrent cold reply for the second consumer on the same cache key', async () => {
  // A cold cache (first read after launch, or an expired TTL) makes both live consumers issue
  // their own request for the same account+op key. The second reply is just as valid as the first.
  let releaseSection!: (value: unknown) => void
  let releaseOverlay!: (value: unknown) => void
  hermes.rpc
    .mockReturnValueOnce(new Promise(done => { releaseSection = done }))
    .mockReturnValueOnce(new Promise(done => { releaseOverlay = done }))
  const section = fixture(() => HermesToolsetsSection({ accountId: 'acc-cold-dual-toolsets' }))
  const overlay = fixture(() => useGatewayData<HermesToolsetItem[]>('acc-cold-dual-toolsets', 'toolsets'))
  expect(text(section.render())).toContain(t('Loading…'))
  expect(overlay.render().data).toBeUndefined()
  await flush()
  expect(hermes.rpc).toHaveBeenCalledTimes(2)

  releaseSection({ ok: true, data: [toolset('toolset-shared')] })
  await flush()
  releaseOverlay({ ok: true, data: [toolset('toolset-shared')] })
  await flush()

  expect(overlay.render().data).toEqual([toolset('toolset-shared')])
  expect(text(section.render())).toContain('toolset-shared')
})

it('shows the cached local write to the instance whose in-flight reply gets dropped', async () => {
  // A is still loading when B's reply lands and the user writes through B. A's reply predates that
  // write, so it must not be applied — but A still has no data of its own and no pending request.
  let releaseFirst!: (value: unknown) => void
  let releaseSecond!: (value: unknown) => void
  hermes.rpc
    .mockReturnValueOnce(new Promise(done => { releaseFirst = done }))
    .mockReturnValueOnce(new Promise(done => { releaseSecond = done }))
  const first = fixture(() => useGatewayData<HermesToolsetItem[]>('acc-cold-write-toolsets', 'toolsets'))
  const second = fixture(() => useGatewayData<HermesToolsetItem[]>('acc-cold-write-toolsets', 'toolsets'))
  expect(first.render().data).toBeUndefined()
  expect(second.render().data).toBeUndefined()
  await flush()
  expect(hermes.rpc).toHaveBeenCalledTimes(2)

  releaseSecond({ ok: true, data: [toolset('toolset-w', true)] })
  await flush()
  expect(second.render().data).toEqual([toolset('toolset-w', true)])

  second.render().setData([toolset('toolset-w', false)])
  expect(readGatewaySettingsCache<HermesToolsetItem[]>('acc-cold-write-toolsets', 'toolsets')?.value)
    .toEqual([toolset('toolset-w', false)])

  releaseFirst({ ok: true, data: [toolset('toolset-w', true)] })
  await flush()

  expect(first.render().data).toEqual([toolset('toolset-w', false)])
  expect(readGatewaySettingsCache<HermesToolsetItem[]>('acc-cold-write-toolsets', 'toolsets')?.value)
    .toEqual([toolset('toolset-w', false)])
})

it('refetches and resets writeRevisions when hermesLoginVersion changes', async () => {
  hermes.rpc
    .mockResolvedValueOnce({ ok: true, data: [skill('old-gw-skill')] })
    .mockResolvedValueOnce({ ok: true, data: [skill('new-gw-skill')] })
  const ui = fixture(() => useGatewayData<HermesSkillItem[]>('acc-relogin-skills', 'skills'))
  ui.render()
  await flush()
  expect(ui.render().data).toEqual([skill('old-gw-skill')])

  // Bump writeRevisions via local optimistic write before re-login
  ui.render().setData([skill('optimistic-old')])
  expect(ui.render().data).toEqual([skill('optimistic-old')])

  invalidateHermesLogin(['acc-relogin-skills'])
  ui.render()
  await flush()

  expect(hermes.rpc).toHaveBeenCalledTimes(2)
  expect(ui.render().data).toEqual([skill('new-gw-skill')])
  ui.unmount()
})

function control(node: React.ReactNode, matches: (props: Props) => boolean): Props {
  function visit(child: React.ReactNode): Props | undefined {
    if (Array.isArray(child)) {
      for (const item of child) {
        const found = visit(item)
        if (found) return found
      }
    }
    if (!React.isValidElement<Props>(child)) return
    return matches(child.props) ? child.props : visit(child.props.children)
  }
  const found = visit(node)
  if (!found) throw new Error('Missing control: ' + text(node))
  return found
}

function deferredRpc() {
  let release!: (result: unknown) => void
  const pending = new Promise(resolve => { release = resolve })
  return { pending, release }
}

const success = { ok: true, data: { ok: true } }
const failure = { ok: false, message: 'offline' }
const tools = (enabled: boolean) => [toolset('web', enabled)]
const payload = (enabled: boolean) => ({ ok: true, data: tools(enabled) })
const checkbox = (tree: React.ReactNode) => control(tree, props => props.type === 'checkbox')
const toggle = (tree: React.ReactNode, checked: boolean) => checkbox(tree).onChange({ target: { checked } })

function settingsFor(accountId: string) {
  const settings = fixture(() => ProfileCapabilities({ accountId, kind: 'toolsets' }))
  const check = (expected: boolean) => {
    expect(checkbox(settings.render()).checked).toBe(expected)
    expect(readGatewaySettingsCache(accountId, 'toolsets')?.value).toEqual(tools(expected))
    const panel = fixture(() => HermesToolsetsSection({ accountId }))
    expect(text(panel.render())).toContain(t(expected ? 'Enabled' : 'Off'))
    panel.unmount()
  }
  return { settings, check }
}

it.each(['before write', 'during write', 'after confirmation', 'readback failed'])(
  'keeps the confirmed toolset in settings, shared cache and inspector on refresh %s', async timing => {
    const accountId = 'fixture-' + timing
    saveGatewaySettingsCache(accountId, 'toolsets', tools(false))
    const { settings, check } = settingsFor(accountId)
    const inspector = fixture(() => HermesToolsetsSection({ accountId }))
    const pendingWrite = deferredRpc()
    const oldRead = deferredRpc()
    let reads = 0
    hermes.rpc.mockImplementation(async request => {
      if (request.op === 'setProfileCapability') return pendingWrite.pending
      if (request.op === 'toolsets') {
        if (timing === 'readback failed') return ++reads === 1 ? failure : payload(true)
        if (timing === 'after confirmation') return payload(true)
        return ++reads === 1 ? oldRead.pending : payload(true)
      }
      throw new Error(request.op)
    })
    check(false)
    const refresh = () => (inspector.render().props as Props).action.props.onClick()
    inspector.render()
    if (timing === 'before write') refresh()
    toggle(settings.render(), true)
    expect(checkbox(settings.render()).checked).toBe(true)
    if (timing === 'during write') refresh()
    pendingWrite.release(success)
    await flush()
    if (timing === 'after confirmation') refresh()
    oldRead.release(payload(false))
    await flush()
    check(true)
    expect(text(inspector.render())).toContain(t('Enabled'))
    if (timing === 'readback failed') {
      expect(text(settings.render())).toMatch(/已保存.*核对/)
      control(settings.render(), props => 'loading' in props && props.onClick).onClick()
      await flush()
      expect(text(settings.render())).not.toContain('核对')
      check(true)
    }
    expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'setProfileCapability')).toHaveLength(1)
    inspector.unmount()
    settings.unmount()
  }
)

it('rolls back a failed reverse toggle to the first confirmed state across a tab remount', async () => {
  const accountId = 'reverse'
  saveGatewaySettingsCache(accountId, 'toolsets', tools(false))
  const first = settingsFor(accountId)
  const write = deferredRpc()
  hermes.rpc.mockImplementation(async req => req.op === 'toolsets' ? payload(true) : req.enabled ? write.pending : failure)
  toggle(first.settings.render(), true)
  first.settings.unmount()
  const second = settingsFor(accountId)
  toggle(second.settings.render(), false)
  expect(checkbox(second.settings.render()).checked).toBe(false)
  write.release(success)
  await flush()
  second.check(true)
  expect(text(second.settings.render())).toContain('offline')
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'setProfileCapability').map(([req]) => req.enabled))
    .toEqual([true, false])
  second.settings.unmount()
})

it('keeps a rejected write with its own Bot when settings switches away and back', async () => {
  saveGatewaySettingsCache('bot-a', 'toolsets', tools(false))
  saveGatewaySettingsCache('bot-b', 'toolsets', tools(true))
  const first = settingsFor('bot-a')
  const write = deferredRpc()
  hermes.rpc.mockReturnValueOnce(write.pending)
  toggle(first.settings.render(), true)
  first.settings.unmount()
  const second = settingsFor('bot-b')
  second.check(true)
  const back = settingsFor('bot-a')
  back.check(true)
  write.release(failure)
  await flush()
  back.check(false)
  second.check(true)
  expect(text(second.settings.render())).not.toContain('offline')
  expect(hermes.rpc).toHaveBeenCalledTimes(1)
  second.settings.unmount()
  back.settings.unmount()
})

it('drops old writes on a replacement login before re-reading or rolling back the same account', async () => {
  const accountId = 'same-id'
  saveGatewaySettingsCache(accountId, 'toolsets', tools(false))
  const { settings } = settingsFor(accountId)
  const write = deferredRpc()
  hermes.rpc.mockReturnValueOnce(write.pending)
  toggle(settings.render(), true)
  settings.unmount()
  invalidateHermesLogin([accountId])
  saveGatewaySettingsCache(accountId, 'toolsets', tools(true))
  write.release(success)
  await flush()
  expect(hermes.rpc).toHaveBeenCalledTimes(1)
  const replacement = settingsFor(accountId)
  replacement.check(true)
  replacement.settings.unmount()
})

it('keeps confirmed channel data without a redundant read that could erase it', async () => {
  const accountId = 'channels'
  const channel = { id: 'telegram', enabled: false, configured: true, canEdit: true }
  let reads = 0
  hermes.rpc.mockImplementation(async req => {
    if (req.op === 'listPairings') return { ok: true, data: [] }
    if (req.op === 'listMessagingChannels') return ++reads === 1 ? { ok: true, data: [channel] } : failure
    if (req.op === 'setMessagingChannel') return { ok: true, data: { ...channel, enabled: true } }
    throw new Error(req.op)
  })
  const ui = fixture(() => HermesMessagingPanel({ accountId }))
  ui.render()
  await flush()
  control(ui.render(), props => props.children === '启用渠道').onClick()
  await flush()
  ui.render()
  await flush()
  expect(text(ui.render())).toContain('关闭渠道')
  expect(reads).toBe(1)
  ui.unmount()
})

it.each(['skills', 'mcp', 'lock'] as const)('does not roll back a confirmed %s write when verification fails', async kind => {
  const op = kind === 'mcp' ? 'mcpServers' : 'skills'
  const accountId = 'kind-' + kind
  const row = { ...skill('notes'), enabled: false, locked: false }
  saveGatewaySettingsCache(accountId, op, [row])
  hermes.rpc.mockResolvedValueOnce(success).mockResolvedValueOnce(failure)
  const ui = fixture(() => ProfileCapabilities({ accountId, kind: kind === 'lock' ? 'skills' : kind }))
  if (kind === 'lock') control(ui.render(), props => props.children === '锁定').onClick()
  else toggle(ui.render(), true)
  await flush()
  expect(readGatewaySettingsCache(accountId, op)?.value)
    .toEqual([{ ...row, [kind === 'lock' ? 'locked' : 'enabled']: true }])
  expect(text(ui.render())).toMatch(/已保存.*核对/)
  expect(hermes.rpc.mock.calls.map(([req]) => req.op)).toEqual([kind === 'lock' ? 'lockSkill' : 'setProfileCapability', op])
  ui.unmount()
})

it('does not lose the last confirmation when the next toggle fails during verification', async () => {
  const accountId = 'reverse-pending-readback'
  saveGatewaySettingsCache(accountId, 'toolsets', tools(false))
  const { settings, check } = settingsFor(accountId)
  const readback = deferredRpc()
  hermes.rpc.mockResolvedValueOnce(success).mockReturnValueOnce(readback.pending).mockResolvedValueOnce(failure)
  toggle(settings.render(), true)
  await flush()
  toggle(settings.render(), false)
  await flush()
  check(true)
  expect(text(settings.render())).toContain('offline')
  readback.release(payload(false))
  await flush()
  check(true)
  settings.unmount()
})

it('ignores a late verification failure after switching back to the first choice', async () => {
  const accountId = 'rapid-reverse'
  saveGatewaySettingsCache(accountId, 'toolsets', tools(false))
  const { settings, check } = settingsFor(accountId)
  const old = deferredRpc()
  const current = deferredRpc()
  hermes.rpc.mockResolvedValueOnce(success).mockReturnValueOnce(old.pending)
    .mockResolvedValueOnce(success).mockResolvedValueOnce(payload(false))
    .mockResolvedValueOnce(success).mockReturnValueOnce(current.pending)
  toggle(settings.render(), true)
  await flush()
  toggle(settings.render(), false)
  await flush()
  toggle(settings.render(), true)
  await flush()
  old.release(failure)
  await flush()
  check(true)
  expect(text(settings.render())).not.toContain('offline')
  current.release(payload(true))
  await flush()
  check(true)
  settings.unmount()
})

it('preserves a newer manual refresh when an older verification reports a mismatch', async () => {
  const accountId = 'verified-by-refresh'
  saveGatewaySettingsCache(accountId, 'toolsets', tools(false))
  const { settings, check } = settingsFor(accountId)
  const old = deferredRpc()
  hermes.rpc.mockResolvedValueOnce(success).mockReturnValueOnce(old.pending).mockResolvedValueOnce(payload(true))
  toggle(settings.render(), true)
  await flush()
  control(settings.render(), props => 'loading' in props && props.onClick).onClick()
  await flush()
  old.release(payload(false))
  await flush()
  check(true)
  expect(text(settings.render())).not.toContain('状态不同')
  settings.unmount()
})

it('keeps channel controls and asks to refresh if a legacy acknowledgement cannot be verified', async () => {
  const accountId = 'legacy-channel'
  const channel = { id: 'telegram', enabled: false, configured: true, canEdit: true }
  let reads = 0
  hermes.rpc.mockImplementation(async req => {
    if (req.op === 'listMessagingChannels') return ++reads === 1 ? { ok: true, data: [channel] } : failure
    return { ok: true, data: [] }
  })
  const ui = fixture(() => HermesMessagingPanel({ accountId }))
  ui.render()
  await flush()
  control(ui.render(), props => props.children === '启用渠道').onClick()
  await flush()
  expect(text(ui.render())).toContain('刷新核对')
  expect(control(ui.render(), props => props.children === '启用渠道').disabled).toBe(false)
  expect(reads).toBe(2)
  ui.unmount()
})

it('shows a verified disagreement and lets the user retry the affected switch', async () => {
  const accountId = 'readback-disagreement'
  saveGatewaySettingsCache(accountId, 'toolsets', tools(false))
  const { settings, check } = settingsFor(accountId)
  hermes.rpc.mockResolvedValueOnce(success).mockResolvedValueOnce(payload(false))
    .mockResolvedValueOnce(success).mockResolvedValueOnce(payload(true))
  toggle(settings.render(), true)
  await flush()
  check(false)
  expect(text(settings.render())).toContain('状态与所选状态不同')
  expect(checkbox(settings.render()).disabled).toBe(false)
  toggle(settings.render(), true)
  await flush()
  check(true)
  expect(text(settings.render())).not.toContain('状态与所选状态不同')
  settings.unmount()
})

it('isolates concurrent rows when refreshing during save and rolling back only the failed item', async () => {
  const accountId = 'distinct-rows'
  const start = [toolset('web', false), toolset('files', false)]
  saveGatewaySettingsCache(accountId, 'toolsets', start)
  const { settings } = settingsFor(accountId)
  const write = deferredRpc()
  hermes.rpc.mockReturnValueOnce(write.pending)
    .mockResolvedValueOnce({ ok: true, data: start })
    .mockResolvedValueOnce(success)
    .mockResolvedValueOnce({ ok: true, data: [toolset('web', false), toolset('files')] })
  const input = (name: string) => control(settings.render(), props => props['aria-label'] === name)
  input('web').onChange({ target: { checked: true } })
  control(settings.render(), props => 'loading' in props && props.onClick).onClick()
  await flush()
  expect(input('web').checked).toBe(true)
  expect(input('files').disabled).toBe(false)
  input('files').onChange({ target: { checked: true } })
  await flush()
  write.release(failure)
  await flush()
  expect(input('web').checked).toBe(false)
  expect(input('files').checked).toBe(true)
  expect(readGatewaySettingsCache(accountId, 'toolsets')?.value).toEqual([toolset('web', false), toolset('files')])
  expect(text(settings.render())).toContain('web 保存失败')
  settings.unmount()
})

it.each(['settings', 'inspector'])('shares a conflicting %s refresh that overtakes verification with both mounted consumers', async source => {
  const accountId = 'refresh-from-' + source
  saveGatewaySettingsCache(accountId, 'toolsets', tools(false))
  const { settings, check } = settingsFor(accountId)
  const inspector = fixture(() => HermesToolsetsSection({ accountId }))
  const old = deferredRpc()
  hermes.rpc.mockResolvedValueOnce(success).mockReturnValueOnce(old.pending).mockResolvedValueOnce(payload(false))
  inspector.render()
  toggle(settings.render(), true)
  await flush()
  check(true)
  expect(text(inspector.render())).toContain(t('Enabled'))
  if (source === 'settings') control(settings.render(), props => 'loading' in props && props.onClick).onClick()
  else (inspector.render().props as Props).action.props.onClick()
  await flush()
  check(false)
  expect(text(inspector.render())).toContain(t('Off'))
  old.release(payload(true))
  await flush()
  check(false)
  expect(text(inspector.render())).toContain(t('Off'))
  settings.unmount()
  inspector.unmount()
})

it.each(['expired', 'evicted'])('keeps other confirmed changes while a pending save outlives an %s cache entry', async loss => {
  const accountId = 'cache-' + loss
  const initial = [toolset('web', false), toolset('files', false)]
  const expected = [toolset('web', false), toolset('files')]
  saveGatewaySettingsCache(accountId, 'toolsets', initial)
  const { settings } = settingsFor(accountId)
  const write = deferredRpc()
  hermes.rpc.mockReturnValueOnce(write.pending)
    .mockResolvedValueOnce(success)
    .mockResolvedValueOnce({ ok: true, data: expected })
  const input = (name: string) => control(settings.render(), props => props['aria-label'] === name)
  input('web').onChange({ target: { checked: true } })
  input('files').onChange({ target: { checked: true } })
  await flush()
  expect(input('files').checked).toBe(true)
  if (loss === 'expired') vi.advanceTimersByTime(31_000)
  else for (let i = 0; i < 32; i++) saveGatewaySettingsCache('other-' + i, 'toolsets', [])
  expect(readGatewaySettingsCache(accountId, 'toolsets')).toBeUndefined()
  write.release(failure)
  await flush()
  expect(input('web').checked).toBe(false)
  expect(input('files').checked).toBe(true)
  expect(readGatewaySettingsCache(accountId, 'toolsets')?.value).toEqual(expected)
  settings.unmount()
})

const channelRow = (enabled: boolean) => ({
  id: 'discord', name: 'Demo', configured: true, canEdit: true, enabled,
  state: enabled ? 'connected' : 'disabled'
})
const channelList = (enabled: boolean) => ({ ok: true, data: [channelRow(enabled)] })
const channelPanel = (accountId: string) => fixture(() => HermesMessagingPanel({ accountId }))
const channelSwitch = (tree: React.ReactNode, enabled: boolean) =>
  control(tree, props => props.children === (enabled ? '关闭渠道' : '启用渠道'))
const refreshChannels = (tree: React.ReactNode) =>
  control(tree, props => 'loading' in props && props.onClick).onClick()

it.each([true, false])('preserves a saved channel (%s) after a failed verification until refresh succeeds', async enabled => {
  let reads = 0
  hermes.rpc.mockImplementation(async req => {
    if (req.op === 'listPairings') return { ok: true, data: [] }
    if (req.op === 'listMessagingChannels') {
      if (++reads === 1) return channelList(!enabled)
      return reads === 2 ? { ok: false, message: 'HTTP 503' } : channelList(enabled)
    }
    return { ok: true, data: { ...channelRow(enabled), state: '', verificationPending: true } }
  })
  const ui = channelPanel('channel-verification-' + enabled)
  ui.render()
  await flush()
  channelSwitch(ui.render(), !enabled).onClick()
  await flush()
  const saved = ui.render()
  expect(text(saved)).toContain(enabled ? '已开启' : '已关闭')
  expect(channelSwitch(saved, enabled).disabled).toBe(false)
  expect(text(saved)).toContain('已保存，暂时无法核对')
  expect(reads).toBe(1)
  refreshChannels(saved)
  ui.render()
  await flush()
  expect(text(ui.render())).toContain('HTTP 503')
  expect(channelSwitch(ui.render(), enabled).disabled).toBe(false)
  refreshChannels(ui.render())
  ui.render()
  await flush()
  expect(text(ui.render())).not.toMatch(/HTTP 503|暂时无法核对/)
  expect(text(ui.render())).toContain(enabled ? '在线' : '已关闭')
  expect(channelSwitch(ui.render(), enabled).disabled).toBe(false)
  ui.unmount()
})

it.each(['confirmed', 'unverified', 'rejected'] as const)(
  'delivers a pending channel write to the remounted settings panel (%s)', async outcome => {
    const accountId = 'remounted-channel-' + outcome
    const write = deferredRpc()
    hermes.rpc.mockImplementation(async req => {
      if (req.op === 'listPairings') return { ok: true, data: [] }
      if (req.op === 'listMessagingChannels') return channelList(true)
      return write.pending
    })
    const first = channelPanel(accountId)
    first.render()
    await flush()
    channelSwitch(first.render(), true).onClick()
    first.unmount()
    const back = channelPanel(accountId)
    back.render()
    await flush()
    write.release(outcome === 'rejected' ? { ok: false, message: 'PUT denied' } : {
      ok: true, data: { ...channelRow(false), verificationPending: outcome === 'unverified' }
    })
    await flush()
    const tree = back.render()
    expect(text(tree)).toContain(outcome === 'rejected' ? '在线' : '已关闭')
    expect(channelSwitch(tree, outcome === 'rejected').disabled).toBe(false)
    if (outcome === 'unverified') expect(text(tree)).toContain('已保存，暂时无法核对')
    if (outcome === 'rejected') expect(text(tree)).toContain('PUT denied')
    expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'setMessagingChannel')).toHaveLength(1)
    back.unmount()
  }
)

it('clears a rejected channel write notice only on a successful list refresh', async () => {
  hermes.rpc.mockImplementation(async req => {
    if (req.op === 'listPairings') return { ok: true, data: [] }
    if (req.op === 'listMessagingChannels') return channelList(false)
    return { ok: false, message: 'PUT rejected' }
  })
  const ui = channelPanel('channel-write-rejected')
  ui.render()
  await flush()
  channelSwitch(ui.render(), false).onClick()
  await flush()
  expect(text(ui.render())).toContain('PUT rejected')
  expect(channelSwitch(ui.render(), false).disabled).toBe(false)
  refreshChannels(ui.render())
  ui.render()
  await flush()
  expect(text(ui.render())).not.toContain('PUT rejected')
  ui.unmount()
})

it('drops old channel writes and unlocks the same ID immediately after login replacement', async () => {
  const accountId = 'channel-relogin'
  const write = deferredRpc()
  hermes.rpc.mockImplementation(async req => {
    if (req.op === 'listPairings') return { ok: true, data: [] }
    if (req.op === 'listMessagingChannels') return channelList(true)
    return write.pending
  })
  const ui = channelPanel(accountId)
  ui.render()
  await flush()
  channelSwitch(ui.render(), true).onClick()
  expect(channelSwitch(ui.render(), false).disabled).toBe(true)
  invalidateHermesLogin([accountId])
  ui.render()
  await flush()
  expect(channelSwitch(ui.render(), true).disabled).toBe(false)
  write.release({ ok: true, data: { ...channelRow(false), verificationPending: true } })
  await flush()
  const tree = ui.render()
  expect(channelSwitch(tree, true).disabled).toBe(false)
  expect(text(tree)).not.toContain('暂时无法核对')
  ui.unmount()
})

it('ignores a detached channel read that returns after the next panel saved', async () => {
  const accountId = 'channel-old-list'
  const slow = deferredRpc()
  let reads = 0
  hermes.rpc.mockImplementation(async req => {
    if (req.op === 'listPairings') return { ok: true, data: [] }
    if (req.op === 'listMessagingChannels') return ++reads === 1 ? slow.pending : channelList(true)
    return { ok: true, data: channelRow(false) }
  })
  const first = channelPanel(accountId)
  first.render()
  first.unmount()
  const back = channelPanel(accountId)
  back.render()
  await flush()
  channelSwitch(back.render(), true).onClick()
  await flush()
  slow.release(channelList(true))
  await flush()
  expect(text(back.render())).toContain('已关闭')
  expect(channelSwitch(back.render(), false).disabled).toBe(false)
  back.unmount()
})
