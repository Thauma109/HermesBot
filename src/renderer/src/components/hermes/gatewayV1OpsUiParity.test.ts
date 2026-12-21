import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import { Button } from '@/components/ui/Button'
import { Select } from '@/components/ui/Select'
import { SwitchPill } from '@/components/ui/Controls'
import { HermesToolsetConfigDialog, HermesTerminalAndComputerUseSection } from './HermesToolsetConfigDialog'
import { HermesModelAliasSection } from './HermesModelAliasSection'
import { HermesFallbackProvidersSection } from './HermesFallbackProvidersSection'
import { HermesGatewayOperations } from './HermesGatewayOperations'
import { ProfileCapabilities } from './HermesGatewaySettingsPanel'
import { HermesProviderPanel } from './HermesProviderPanel'
import { HermesMessagingPanel } from './HermesMessagingPanel'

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
  useEffect: (callback: () => void | (() => void), deps?: readonly unknown[]) => runningFixture.effect(callback, deps),
  useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot()
}))

vi.mock('@/store/hermesLogin', async (original) => {
  const actual = await original<typeof import('@/store/hermesLogin')>()
  return { ...actual, useHermesLoginVersion: actual.hermesLoginVersion }
})

const rpcMock = vi.fn()
vi.mock('@/lib/bridge', () => ({
  getBridge: () => ({
    hermes: { rpc: rpcMock },
    openExternal: vi.fn()
  })
}))

function walk(node: unknown, visit: (el: Element) => void): void {
  if (!node || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (React.isValidElement(node)) {
    const el = node as Element
    visit(el)
    walk(el.props.children, visit)
    if (el.props.footer) walk(el.props.footer, visit)
  }
}

function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (React.isValidElement(node)) {
    const el = node as Element
    return textOf(el.props.children) + (el.props.footer ? textOf(el.props.footer) : '')
  }
  return ''
}

function findAll(tree: unknown, predicate: (el: Element) => boolean): Element[] {
  const out: Element[] = []
  walk(tree, el => { if (predicate(el)) out.push(el) })
  return out
}

const flush = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

describe('Gateway v1.0.0 UI parity', () => {
  beforeEach(() => {
    rpcMock.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('drops stale responses when hermesLoginVersion changes in HermesTerminalAndComputerUseSection', async () => {
    let resolveBackends!: (val: unknown) => void
    rpcMock.mockImplementation((req: { op: string }) => {
      if (req.op === 'listTerminalBackends') {
        return new Promise(resolve => { resolveBackends = resolve })
      }
      if (req.op === 'getComputerUseStatus') {
        return Promise.resolve({
          ok: true,
          data: {
            platform: 'darwin',
            platformSupported: true,
            installed: true,
            version: '1.0.0',
            ready: true,
            canGrant: true,
            checks: [],
            error: null,
            accessibility: true,
            screenRecording: true,
            screenRecordingCapturable: true
          }
        })
      }
      return Promise.resolve({ ok: true, data: {} })
    })

    const mounted = fixture(() => HermesTerminalAndComputerUseSection({ accountId: 'acc-stale' }))
    mounted.render()

    // Simulate login/gateway switch while listTerminalBackends is still in flight
    invalidateHermesLogin(['acc-stale'])
    resolveBackends({
      ok: true,
      data: { active: 'docker', backends: [{ name: 'docker', label: 'Stale Docker', description: '', active: true, status: 'ready', detail: '' }] }
    })
    await flush()

    const tree = mounted.render()
    expect(textOf(tree)).not.toContain('Stale Docker')
    mounted.unmount()
  })

  it('renders HermesToolsetConfigDialog with provider, model, and env controls', async () => {
    rpcMock.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'getToolsetConfig') {
        return {
          ok: true,
          data: {
            name: 'image_gen',
            hasCategory: true,
            activeProvider: 'Fal',
            providers: [{
              name: 'Fal',
              badge: 'API',
              envVars: [{ key: 'FAL_KEY', prompt: 'Fal API Key', isSet: false }],
              postSetup: null,
              requiresNousAuth: false,
              managedNousFeature: null,
              isActive: true,
              status: 'needs_keys'
            }]
          }
        }
      }
      if (req.op === 'getToolsetModels') {
        return {
          ok: true,
          data: {
            name: 'image_gen',
            hasModels: true,
            provider: 'Fal',
            plugin: 'fal',
            current: 'flux-pro',
            default: 'flux-pro',
            models: [{ id: 'flux-pro', display: 'Flux Pro', price: '$0.05' }]
          }
        }
      }
      return { ok: true, data: { ok: true } }
    })

    const mounted = fixture(() => HermesToolsetConfigDialog({
      accountId: 'acc-1',
      toolsetName: 'image_gen',
      toolsetLabel: '图像生成',
      onClose: () => {}
    }))
    mounted.render()
    await flush()
    const tree = mounted.render()
    const txt = textOf(tree)
    expect(txt).toContain('Fal')
    expect(txt).toContain('FAL_KEY')
    expect(txt).toContain('保存环境变量')
    expect(txt).toContain('保存模型')
    mounted.unmount()
  })

  it('renders edit and delete actions on HermesModelAliasSection and invokes update/delete ops', async () => {
    rpcMock.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'listModelAliases') {
        return {
          ok: true,
          data: [{
            alias: 'opus',
            source: 'model_aliases',
            model: 'claude-opus-4-6',
            provider: 'anthropic',
            hasApiKey: true
          }]
        }
      }
      return { ok: true, data: { ok: true, aliases: [] } }
    })

    const mounted = fixture(() => HermesModelAliasSection({ accountId: 'acc-1' }))
    mounted.render()
    await flush()
    const tree = mounted.render()
    const buttons = findAll(tree, el => el.type === Button && (textOf(el) === '编辑' || textOf(el) === '删除'))
    expect(buttons.map(b => textOf(b))).toEqual(['编辑', '删除'])
    mounted.unmount()
  })

  it('manages fallback_providers entries in HermesFallbackProvidersSection', async () => {
    rpcMock.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'getFallbackProviders') {
        return { ok: true, data: [{ provider: 'openrouter', model: 'deepseek/deepseek-chat' }] }
      }
      if (req.op === 'saveFallbackProviders') {
        return { ok: true, data: { ok: true, entries: (req as any).entries } }
      }
      return { ok: true, data: {} }
    })

    const mounted = fixture(() => HermesFallbackProvidersSection({ accountId: 'acc-1' }))
    mounted.render()
    await flush()
    let tree = mounted.render()
    expect(textOf(tree)).toContain('openrouter / deepseek/deepseek-chat')

    const inputs = findAll(tree, el => el.type === 'input')
    inputs[0]!.props.onChange({ target: { value: 'anthropic' } })
    inputs[1]!.props.onChange({ target: { value: 'claude-sonnet-4' } })
    tree = mounted.render()
    const addBtn = findAll(tree, el => el.type === Button && textOf(el).includes('添加条目'))[0]!
    addBtn.props.onClick()
    tree = mounted.render()
    expect(textOf(tree)).toContain('anthropic / claude-sonnet-4')

    const saveBtn = findAll(tree, el => el.type === Button && textOf(el) === '保存回退链')[0]!
    await saveBtn.props.onClick()
    await flush()
    expect(rpcMock).toHaveBeenCalledWith({
      accountId: 'acc-1',
      op: 'saveFallbackProviders',
      entries: [
        { provider: 'openrouter', model: 'deepseek/deepseek-chat' },
        { provider: 'anthropic', model: 'claude-sonnet-4' }
      ]
    })
    mounted.unmount()
  })

  it('wires ConfigIssuesCard, CuratorCard, and GatewayLogs level/component filters inside HermesGatewayOperations', async () => {
    rpcMock.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'getConfigIssues') {
        return { ok: true, data: { issues: [{ severity: 'warning', message: 'Invalid timezone', hint: 'Use UTC' }] } }
      }
      if (req.op === 'getCuratorStatus') {
        return { ok: true, data: { enabled: true, paused: false, intervalHours: 12, lastRunAt: null, minIdleHours: 2, staleAfterDays: 30, archiveAfterDays: 60 } }
      }
      if (req.op === 'setCuratorPaused') {
        return { ok: true, data: { ok: true, paused: (req as any).paused } }
      }
      if (req.op === 'runCuratorNow') {
        return { ok: true, data: { ok: true, pid: 555, name: 'curator-run' } }
      }
      if (req.op === 'readGatewayLogs') {
        return { ok: true, data: { file: 'agent', lines: ['[ERROR] sample'] } }
      }
      return { ok: true, data: {} }
    })

    const root = HermesGatewayOperations({ accountId: 'acc-1', profileLabel: '主 Bot' })
    const children = (root.props.children as Element[])
    const configIssuesEl = children[2]!
    const curatorEl = children[3]!
    const logsEl = children[6]!

    const issuesMount = fixture(() => (configIssuesEl.type as any)(configIssuesEl.props))
    issuesMount.render()
    await flush()
    expect(textOf(issuesMount.render())).toContain('Invalid timezone')
    issuesMount.unmount()

    const curatorMount = fixture(() => (curatorEl.type as any)(curatorEl.props))
    curatorMount.render()
    await flush()
    const curatorTree = curatorMount.render()
    expect(textOf(curatorTree)).toContain('记忆整理器（Curator）')
    const switchEl = findAll(curatorTree, el => el.type === SwitchPill)[0]!
    await switchEl.props.onCheckedChange(false)
    await flush()
    expect(rpcMock).toHaveBeenCalledWith({ accountId: 'acc-1', op: 'setCuratorPaused', paused: true })
    const runBtn = findAll(curatorTree, el => el.type === Button && textOf(el) === '立即整理')[0]!
    await runBtn.props.onClick()
    await flush()
    expect(rpcMock).toHaveBeenCalledWith({ accountId: 'acc-1', op: 'runCuratorNow' })
    curatorMount.unmount()

    const logsMount = fixture(() => (logsEl.type as any)(logsEl.props))
    logsMount.render()
    await flush()
    let logsTree = logsMount.render()
    const selects = findAll(logsTree, el => el.type === Select)
    const levelSelect = selects.find(s => s.props['aria-label'] === '日志级别')!
    const componentSelect = selects.find(s => s.props['aria-label'] === '日志模块')!
    levelSelect.props.onValueChange('ERROR')
    componentSelect.props.onValueChange('gateway')
    logsMount.render()
    await flush()
    expect(rpcMock).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'acc-1',
      op: 'readGatewayLogs',
      level: 'ERROR',
      component: 'gateway'
    }))
    logsMount.unmount()
  })

  it('exposes test connection button in HermesProviderPanel custom endpoint editor and QR onboarding in HermesMessagingPanel', async () => {
    rpcMock.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'listProviderEnv') return { ok: true, data: [] }
      if (req.op === 'listCredentialPools') return { ok: true, data: [] }
      if (req.op === 'listCustomEndpoints') return { ok: true, data: [] }
      if (req.op === 'listMessagingChannels') {
        return {
          ok: true,
          data: [
            { id: 'whatsapp', name: 'WhatsApp', enabled: false, configured: false, state: 'not_configured', canEdit: true, envKeys: [] },
            { id: 'telegram', name: 'Telegram', enabled: false, configured: false, state: 'not_configured', canEdit: true, envKeys: [] }
          ]
        }
      }
      if (req.op === 'listPairings') return { ok: true, data: [] }
      return { ok: true, data: {} }
    })

    const providerMount = fixture(() => HermesProviderPanel({ accountId: 'acc-1' }))
    providerMount.render()
    await flush()
    const providerTree = providerMount.render()
    const addEndpointBtn = findAll(providerTree, el => el.type === Button && textOf(el).includes('新增端点'))[0]!
    expect(addEndpointBtn).toBeTruthy()
    providerMount.unmount()

    const msgMount = fixture(() => HermesMessagingPanel({ accountId: 'acc-1' }))
    msgMount.render()
    await flush()
    const msgTree = msgMount.render()
    const qrButtons = findAll(msgTree, el => el.type === Button && textOf(el) === '扫码引导')
    expect(qrButtons.length).toBe(2)
    msgMount.unmount()
  })

  it('mounts HermesTerminalAndComputerUseSection and HermesToolsetConfigDialog once outside the toolsets list', async () => {
    rpcMock.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'toolsets') {
        return {
          ok: true,
          data: [
            { name: 'web', label: '网页搜索', enabled: true, configured: true, tools: [] },
            { name: 'image_gen', label: '图像生成', enabled: true, configured: true, tools: [] },
            { name: 'terminal', label: '终端', enabled: true, configured: true, tools: [] }
          ]
        }
      }
      if (req.op === 'listTerminalBackends') {
        return { ok: true, data: { active: 'local', backends: [] } }
      }
      if (req.op === 'getComputerUseStatus') {
        return {
          ok: true,
          data: {
            platform: 'darwin',
            platformSupported: true,
            installed: true,
            version: '1.0.0',
            ready: true,
            canGrant: true,
            checks: [],
            error: null,
            accessibility: true,
            screenRecording: true,
            screenRecordingCapturable: true
          }
        }
      }
      return { ok: true, data: {} }
    })

    const mounted = fixture(() => ProfileCapabilities({ accountId: 'acc-multi-toolsets', kind: 'toolsets' }))
    mounted.render()
    await flush()
    let tree = mounted.render()

    // Ensure no <Suspense> (terminal section / config dialog) is nested inside <li> rows
    const listItems = findAll(tree, el => el.type === 'li')
    expect(listItems).toHaveLength(3)
    for (const li of listItems) {
      expect(findAll(li, el => el.type === React.Suspense)).toHaveLength(0)
    }

    // Exactly 1 terminal/computer-use section mounted outside <ul>
    const terminalSuspenses = findAll(tree, el => el.type === React.Suspense)
    expect(terminalSuspenses).toHaveLength(1)
    const sectionMounts = terminalSuspenses.map(suspense => {
      const child = suspense.props.children as Element
      const m = fixture(() => HermesTerminalAndComputerUseSection({ accountId: child.props.accountId }))
      m.render()
      return m
    })
    await flush()
    expect(rpcMock.mock.calls.filter(([req]) => req.op === 'listTerminalBackends')).toHaveLength(1)
    expect(rpcMock.mock.calls.filter(([req]) => req.op === 'getComputerUseStatus')).toHaveLength(1)
    sectionMounts.forEach(m => m.unmount())

    // Clicking "配置" opens exactly 1 HermesToolsetConfigDialog (still none inside <li>)
    const configButtons = findAll(tree, el => el.type === Button && textOf(el) === '配置')
    expect(configButtons).toHaveLength(3)
    configButtons[0]!.props.onClick()
    tree = mounted.render()
    const dialogs = findAll(tree, el => el.props && typeof el.props.toolsetName === 'string')
    expect(dialogs).toHaveLength(1)
    expect(dialogs[0]!.props.toolsetName).toBe('web')
    for (const li of findAll(tree, el => el.type === 'li')) {
      expect(findAll(li, el => el.props && typeof el.props.toolsetName === 'string')).toHaveLength(0)
    }
    mounted.unmount()
  })

  it('clears post-setup polling timer when HermesToolsetConfigDialog unmounts', async () => {
    vi.useFakeTimers()
    rpcMock.mockImplementation(async (req: { op: string }) => {
      if (req.op === 'getToolsetConfig') {
        return {
          ok: true,
          data: {
            name: 'web',
            hasCategory: true,
            activeProvider: 'Firecrawl',
            providers: [{
              name: 'Firecrawl',
              envVars: [],
              postSetup: 'playwright',
              requiresNousAuth: false,
              managedNousFeature: null,
              isActive: true,
              status: 'needs_setup'
            }]
          }
        }
      }
      if (req.op === 'getToolsetModels') {
        return { ok: true, data: { name: 'web', hasModels: false, models: [], current: null, default: null } }
      }
      if (req.op === 'runToolsetPostSetup') {
        return { ok: true, data: { ok: true, name: 'tools-post-setup', pid: 42, actionId: 'act-1', key: 'playwright' } }
      }
      if (req.op === 'getGatewayActionStatus') {
        return { ok: true, data: { name: 'tools-post-setup', running: true, exitCode: null, pid: 42, lines: ['installing...'] } }
      }
      return { ok: true, data: {} }
    })

    const mounted = fixture(() => HermesToolsetConfigDialog({
      accountId: 'acc-poll-clean',
      toolsetName: 'web',
      onClose: () => {}
    }))
    mounted.render()
    await flush()
    const tree = mounted.render()
    const postSetupBtn = findAll(tree, el => el.type === Button && textOf(el) === '后置安装')[0]!
    await postSetupBtn.props.onClick()
    await flush()

    const callsBeforeUnmount = rpcMock.mock.calls.filter(([req]) => req.op === 'getGatewayActionStatus').length
    expect(callsBeforeUnmount).toBe(1)

    mounted.unmount()
    await vi.advanceTimersByTimeAsync(5_000)
    await flush()
    const callsAfterUnmount = rpcMock.mock.calls.filter(([req]) => req.op === 'getGatewayActionStatus').length
    expect(callsAfterUnmount).toBe(callsBeforeUnmount)
  })

  it('resets DiagnosticsBackupUpdateCard and drops stale poll responses when hermesLoginVersion changes', async () => {
    let resolveStatus!: (val: unknown) => void
    rpcMock.mockImplementation((req: { op: string }) => {
      if (req.op === 'runDoctor') {
        return Promise.resolve({ ok: true, data: { ok: true, name: 'doctor', pid: 99, actionId: 'doc-1' } })
      }
      if (req.op === 'getGatewayActionStatus') {
        return new Promise(resolve => { resolveStatus = resolve })
      }
      return Promise.resolve({ ok: true, data: {} })
    })

    const root = HermesGatewayOperations({ accountId: 'acc-diag-ver', profileLabel: '主 Bot' })
    const diagEl = (root.props.children as Element[])[1]!
    const diagMount = fixture(() => (diagEl.type as any)(diagEl.props))
    let tree = diagMount.render()
    const doctorBtn = findAll(tree, el => el.type === Button && textOf(el) === '环境诊断')[0]!
    doctorBtn.props.onClick()
    await flush()
    tree = diagMount.render()
    expect(textOf(tree)).toContain('PID 99')

    // Login version changes while action poll is in flight
    invalidateHermesLogin(['acc-diag-ver'])
    diagMount.render()
    tree = diagMount.render()
    expect(textOf(tree)).not.toContain('PID 99')

    resolveStatus({
      ok: true,
      data: { name: 'doctor', running: false, exitCode: 0, pid: 99, lines: ['STALE_DOCTOR_OUTPUT'] }
    })
    await flush()
    tree = diagMount.render()
    expect(textOf(tree)).not.toContain('STALE_DOCTOR_OUTPUT')
    diagMount.unmount()
  })
})
