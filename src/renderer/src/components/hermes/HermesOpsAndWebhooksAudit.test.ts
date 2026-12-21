import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invalidateHermesLogin } from '@/store/hermesLogin'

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
    useMemoValue(factory: () => any, deps: readonly unknown[]) {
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

import { HermesFallbackProvidersSection } from './HermesFallbackProvidersSection'
import { HermesToolsetConfigDialog, HermesTerminalAndComputerUseSection } from './HermesToolsetConfigDialog'
import { HermesGatewayOperations } from './HermesGatewayOperations'
import { HermesWebhooksSection } from './HermesWebhooksSection'
import { HermesMcpOAuthDialog, MCP_OAUTH_LOOPBACK_TTL_MS } from './HermesMcpOAuthDialog'
import { HermesMcpOAuthSection } from './HermesMcpOAuthSection'
import { HermesCronBlueprintsDialog } from './HermesCronBlueprintsDialog'

function elements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Props>(node)) return []
  return [
    node,
    ...elements(node.props.children),
    ...elements(node.props.footer),
    ...elements(node.props.headerStart)
  ]
}

function text(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!React.isValidElement<Props>(node)) return ''
  return text(node.props.children) + text(node.props.footer)
}

const flush = async () => { for (let i = 0; i < 12; i++) await new Promise<void>(r => queueMicrotask(r)) }

describe('HermesFallbackProvidersSection loading/error edit lock & layout (R2-P0-1, R2-P2-4)', () => {
  beforeEach(() => {
    hermes = { rpc: vi.fn() }
  })

  it('blocks edits/saves while loading or errored, renders loading state, and applies min-w-[200px] flex-1 basis-52 to rows', async () => {
    let resolveLoad!: (v: any) => void
    hermes.rpc.mockImplementation((req: any) => {
      if (req.op === 'getFallbackProviders') return new Promise(r => { resolveLoad = r })
      return Promise.resolve({ ok: true, data: {} })
    })

    const ui = fixture(() => HermesFallbackProvidersSection({ accountId: 'acc-fb-1' }))
    let tree = ui.render()
    expect(text(tree)).toContain('正在读取回退模型链')
    expect(text(tree)).not.toContain('当前未配置回退模型链')

    const providerInput = elements(tree).find(el => el.type === 'input' && el.props['aria-label'] === '回退供应商')
    const modelInput = elements(tree).find(el => el.type === 'input' && el.props['aria-label'] === '回退模型 ID')
    const addBtn = elements(tree).find(el => text(el).includes('添加条目') && el.props.onClick)
    const saveBtn = elements(tree).find(el => text(el).includes('保存回退链') && el.props.onClick)
    expect(providerInput?.props.disabled).toBe(true)
    expect(modelInput?.props.disabled).toBe(true)
    expect(addBtn?.props.disabled).toBe(true)
    expect(saveBtn?.props.disabled).toBe(true)

    // Even if addEntry handler is invoked before ready, it must not mutate draft or save
    addBtn!.props.onClick()
    tree = ui.render()
    expect(elements(tree).find(el => text(el).includes('保存回退链') && el.props.onClick)?.props.disabled).toBe(true)

    // Resolve with existing entries -> now editable and row uses anti-squish classes
    resolveLoad({ ok: true, data: [{ provider: 'openrouter', model: 'deepseek/deepseek-chat' }] })
    await flush()
    tree = ui.render()
    const row = elements(tree).find(el => el.type === 'li')
    const labelSpan = elements(row).find(el => el.type === 'span' && typeof el.props.className === 'string')
    expect(labelSpan?.props.className).toContain('min-w-[200px]')
    expect(labelSpan?.props.className).toContain('flex-1')
    expect(labelSpan?.props.className).toContain('basis-52')
    expect(elements(tree).find(el => el.type === 'input' && el.props['aria-label'] === '回退供应商')?.props.disabled).toBe(false)

    // Error state must also lock edits/saves
    hermes.rpc.mockResolvedValueOnce({ ok: false, status: 500, message: '网关不可用' })
    const refreshBtn = elements(tree).find(el => typeof el.type === 'function' && el.type.name === 'RefreshButton')
    refreshBtn!.props.onClick()
    ui.render()
    await flush()
    tree = ui.render()
    expect(text(tree)).toContain('网关不可用')
    expect(elements(tree).find(el => el.type === 'input' && el.props['aria-label'] === '回退供应商')?.props.disabled).toBe(true)
    ui.unmount()
  })
})

describe('HermesToolsetConfigDialog & HermesTerminalAndComputerUseSection (R2-P1-13, R2-P2-4)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    hermes = { rpc: vi.fn() }
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('clears post-setup running state on polling timeout, unlocks busy on account/login switch, handles res.skipped, and fixes flex-wrap layout', async () => {
    const configPayload = {
      name: 'web',
      hasCategory: true,
      activeProvider: 'firecrawl',
      providers: [
        {
          name: 'firecrawl',
          isActive: true,
          status: 'needs_keys',
          badge: 'API',
          postSetup: 'install-firecrawl',
          envVars: [
            { key: 'FIRECRAWL_API_KEY', prompt: 'key', isSet: false },
            { key: 'FIRECRAWL_EXTRA', prompt: 'extra', isSet: false }
          ]
        }
      ]
    }
    let resolveProviderChange!: (v: any) => void
    hermes.rpc.mockImplementation((req: any) => {
      if (req.op === 'getToolsetConfig') return Promise.resolve({ ok: true, data: configPayload })
      if (req.op === 'getToolsetModels') return Promise.resolve({ ok: true, data: { hasModels: false, models: [] } })
      if (req.op === 'setToolsetEnv') {
        return Promise.resolve({
          ok: true,
          data: { ok: true, name: 'web', saved: ['FIRECRAWL_API_KEY'], skipped: ['FIRECRAWL_EXTRA'], isSet: {} }
        })
      }
      if (req.op === 'runToolsetPostSetup') {
        return Promise.resolve({ ok: true, data: { ok: true, name: 'tools-post-setup', pid: 42, actionId: 'act-1', key: 'install-firecrawl' } })
      }
      if (req.op === 'getGatewayActionStatus') {
        return Promise.resolve({ ok: true, data: { name: 'tools-post-setup', running: true, exitCode: null, lines: ['still working...'] } })
      }
      if (req.op === 'setToolsetProvider') {
        return new Promise(r => { resolveProviderChange = r })
      }
      return Promise.resolve({ ok: true, data: {} })
    })

    let accountId = 'acc-ts-1'
    const ui = fixture(() => HermesToolsetConfigDialog({ accountId, toolsetName: 'web', onClose: vi.fn() }))
    ui.render()
    await flush()
    let tree = ui.render()

    // Check layout anti-squish class on provider row button
    const providerRowBtn = elements(tree).find(el => el.type === 'button' && typeof el.props.className === 'string' && el.props.className.includes('basis-52'))
    expect(providerRowBtn?.props.className).toContain('min-w-[200px]')

    // 1. saveEnv: only clear saved keys, keep skipped keys in drafts, and surface skipped warning
    const envInputs = elements(tree).filter(el => el.type === 'input' && el.props.type === 'password')
    envInputs[0]!.props.onChange({ target: { value: 'sk-ok' } })
    envInputs[1]!.props.onChange({ target: { value: 'sk-skip' } })
    tree = ui.render()
    const saveEnvBtn = elements(tree).find(el => text(el).trim() === '保存环境变量' && el.props.onClick)!
    await saveEnvBtn.props.onClick()
    await flush()
    tree = ui.render()

    const refreshedInputs = elements(tree).filter(el => el.type === 'input' && el.props.type === 'password')
    expect(refreshedInputs[0]?.props.value).toBe('')
    expect(refreshedInputs[1]?.props.value).toBe('sk-skip')
    expect(text(tree)).toContain('已保存环境变量：FIRECRAWL_API_KEY')
    expect(text(tree)).toContain('FIRECRAWL_EXTRA')

    // 2. Post-setup polling timeout must clear running state (no permanent disabled button)
    const postSetupBtn = elements(tree).find(el => text(el).trim() === '后置安装' && el.props.onClick)!
    await postSetupBtn.props.onClick()
    await flush()
    tree = ui.render()
    expect(text(tree)).toContain('安装中…')

    for (let i = 0; i < 105; i++) {
      await vi.advanceTimersByTimeAsync(1_200)
    }
    tree = ui.render()
    expect(text(tree)).toContain('轮询超时')
    const postSetupAfterTimeout = elements(tree).find(el => text(el).trim() === '后置安装' && el.props.onClick)
    expect(postSetupAfterTimeout?.props.disabled).toBe(false)

    // 3. In-flight busy must reset cleanly when accountId switches (and stale resolve ignored)
    const setCurrentBtn = elements(tree).find(el => text(el).trim() === '设为当前' && el.props.onClick)!
    setCurrentBtn.props.onClick()
    tree = ui.render()
    expect(elements(tree).find(el => text(el).trim() === '关闭')?.props.disabled).toBe(true)

    accountId = 'acc-ts-2'
    ui.render()
    await flush()
    tree = ui.render()
    expect(elements(tree).find(el => text(el).trim() === '关闭')?.props.disabled).toBe(false)

    resolveProviderChange({ ok: true, data: { needsNousAuth: false } })
    await flush()
    tree = ui.render()
    expect(text(tree)).not.toContain('已将供应商切换为 firecrawl')

    ui.unmount()

    // 4. HermesTerminalAndComputerUseSection row layout anti-squish check
    hermes.rpc.mockImplementation(async (req: any) => {
      if (req.op === 'listTerminalBackends') {
        return {
          ok: true,
          data: {
            backends: [{ name: 'docker', label: 'Docker', status: 'ready', active: false, description: 'Container' }]
          }
        }
      }
      if (req.op === 'getComputerUseStatus') {
        return { ok: true, data: { ready: true, installed: true, checks: [] } }
      }
      return { ok: true, data: {} }
    })
    const termUi = fixture(() => HermesTerminalAndComputerUseSection({ accountId: 'acc-term' }))
    termUi.render()
    await flush()
    const termTree = termUi.render()
    const termContainer = elements(termTree).find(el => el.type === 'div' && typeof el.props.className === 'string' && el.props.className.includes('basis-52'))
    expect(termContainer?.props.className).toContain('min-w-[200px]')
    termUi.unmount()
  })
})

describe('HermesGatewayOperations fixes (R2-P1-14, R2-P1-16, R2-P2-5, R2-P2-9, R4-Sec-8)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    hermes = { rpc: vi.fn() }
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('surfaces soft restartGateway refusal, stops polling & shows 已取消 on cancel, guards in-flight update ops, disables 立即更新 while actionBusy, and guards clipboard after unmount', async () => {
    let resolveCopy!: () => void
    const writeText = vi.fn(() => new Promise<void>(r => { resolveCopy = r }))
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true
    })

    let actionStatusCalls = 0
    let resolveReceipt!: (v: any) => void
    hermes.rpc.mockImplementation((req: any) => {
      if (req.op === 'restartGateway') {
        return Promise.resolve({ ok: true, data: { ok: false, error: '当前有审批任务未结束，拒绝重启' } })
      }
      if (req.op === 'checkHermesUpdate') {
        return Promise.resolve({
          ok: true,
          data: {
            currentVersion: '1.0.0',
            installMethod: 'git',
            updateAvailable: true,
            canApply: true,
            updateCommand: 'hermes update'
          }
        })
      }
      if (req.op === 'startHermesUpdate') {
        return Promise.resolve({ ok: true, data: { ok: true, name: 'hermes-update', pid: 101, actionId: 'upd-1' } })
      }
      if (req.op === 'getGatewayActionStatus') {
        actionStatusCalls += 1
        return Promise.resolve({
          ok: true,
          data: { name: 'hermes-update', running: true, exitCode: null, lines: ['waiting'], canCancel: true }
        })
      }
      if (req.op === 'cancelHermesUpdate') {
        return Promise.resolve({ ok: true, data: { ok: true, cancelled: true, pendingExit: false } })
      }
      if (req.op === 'getHermesUpdateReceipt') {
        return new Promise(r => { resolveReceipt = r })
      }
      if (req.op === 'runDoctor') {
        return Promise.resolve({ ok: true, data: { ok: true, name: 'doctor', pid: 202 } })
      }
      return Promise.resolve({ ok: true, data: {} })
    })

    const opsTree = HermesGatewayOperations({ accountId: 'acc-ops', profileLabel: 'default' })
    const diagEl = elements(opsTree).find(el => typeof el.type === 'function' && el.type.name === 'DiagnosticsBackupUpdateCard')!
    const diag = fixture(() => (diagEl.type as any)(diagEl.props))
    let tree = diag.render()

    // 1. Soft refusal from restartGateway must surface in restartDialogError and NOT close dialog
    elements(tree).find(el => text(el).trim() === '重启网关' && el.props.onClick)!.props.onClick()
    tree = diag.render()
    await elements(tree).find(el => text(el).trim() === '确认重启' && el.props.onClick)!.props.onClick()
    await flush()
    tree = diag.render()
    expect(text(tree)).toContain('当前有审批任务未结束，拒绝重启')
    expect(text(tree)).not.toContain('网关正在重启并排空连接')
    // Close restart dialog
    elements(tree).find(el => text(el).trim() === '取消' && el.props.onClick)!.props.onClick()
    tree = diag.render()

    // 2. Check update -> start update -> cancel update stops 1s polling & shows 已取消 badge
    await elements(tree).find(el => text(el).trim() === '检查更新' && el.props.onClick)!.props.onClick()
    await flush()
    tree = diag.render()

    // Double-click loadLatestReceipt synchronously -> only 1 RPC call
    const receiptBtn = elements(tree).find(el => text(el).trim() === '查看最近更新回执' && el.props.onClick)!
    receiptBtn.props.onClick()
    receiptBtn.props.onClick()
    expect(hermes.rpc.mock.calls.filter(([r]) => r.op === 'getHermesUpdateReceipt')).toHaveLength(1)
    resolveReceipt({ ok: true, data: { summary: null } })
    await flush()
    tree = diag.render()

    // Start doctor action -> actionBusy becomes true -> 立即更新 must be disabled
    await elements(tree).find(el => text(el).trim() === '环境诊断' && el.props.onClick)!.props.onClick()
    await flush()
    tree = diag.render()
    const applyBtnDuringDoctor = elements(tree).find(el => text(el).trim() === '立即更新' && el.props.onClick)
    expect(applyBtnDuringDoctor?.props.disabled).toBe(true)

    // Finish doctor action
    hermes.rpc.mockImplementationOnce(async () => ({
      ok: true,
      data: { name: 'doctor', running: false, exitCode: 0, lines: ['ok'] }
    }))
    await vi.advanceTimersByTimeAsync(1_000)
    await flush()
    tree = diag.render()

    // Now start update & cancel with pendingExit: false
    await elements(tree).find(el => text(el).trim() === '立即更新' && el.props.onClick)!.props.onClick()
    await flush()
    // Render once to trigger pollTarget effect, flush first status poll, then render updated canCancel UI
    diag.render()
    await flush()
    tree = diag.render()
    const callsBeforeCancel = actionStatusCalls

    const cancelBtn = elements(tree).find(el => text(el).trim() === '取消更新' && el.props.onClick)!
    // Double-click cancel synchronously -> guarded by updateCancellingRef
    const p1 = cancelBtn.props.onClick()
    const p2 = cancelBtn.props.onClick()
    await Promise.all([p1, p2])
    await flush()
    expect(hermes.rpc.mock.calls.filter(([r]) => r.op === 'cancelHermesUpdate')).toHaveLength(1)

    tree = diag.render()
    expect(text(tree)).toContain('已取消')
    expect(text(tree)).not.toContain('退出码 未知')

    // Advance 5s -> polling must have stopped completely!
    await vi.advanceTimersByTimeAsync(5_000)
    expect(actionStatusCalls).toBe(callsBeforeCancel)

    // 2b. When cancelHermesUpdate returns { ok: true, cancelled: false, pendingExit: false }, keep polling & running: true
    hermes.rpc.mockImplementation((req: any) => {
      if (req.op === 'startHermesUpdate') {
        return Promise.resolve({ ok: true, data: { ok: true, name: 'hermes-update', pid: 404, actionId: 'upd-2' } })
      }
      if (req.op === 'getGatewayActionStatus') {
        actionStatusCalls += 1
        return Promise.resolve({
          ok: true,
          data: { name: 'hermes-update', running: true, canCancel: true, actionId: 'upd-2', lines: ['running...'] }
        })
      }
      if (req.op === 'cancelHermesUpdate') {
        return Promise.resolve({ ok: true, data: { ok: true, cancelled: false, pendingExit: false } })
      }
      return Promise.resolve({ ok: true, data: {} })
    })
    await elements(tree).find(el => text(el).trim() === '立即更新' && el.props.onClick)!.props.onClick()
    await flush()
    diag.render()
    await flush()
    tree = diag.render()
    const callsBeforeNoopCancel = actionStatusCalls
    await elements(tree).find(el => text(el).trim() === '取消更新' && el.props.onClick)!.props.onClick()
    await flush()
    tree = diag.render()
    expect(text(tree)).not.toContain('退出码 未知')
    expect(text(tree)).not.toContain('已取消')
    await vi.advanceTimersByTimeAsync(1_100)
    await flush()
    expect(actionStatusCalls).toBeGreaterThan(callsBeforeNoopCancel)

    // 3. Post-unmount clipboard write must not schedule timer
    const copyBtn = elements(tree).find(el => text(el).trim() === '复制命令' && el.props.onClick)!
    const copyPromise = copyBtn.props.onClick()
    diag.unmount()
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    resolveCopy()
    await copyPromise
    await flush()
    expect(setTimeoutSpy).not.toHaveBeenCalled()
  })

  it('drops stale SystemStatsCard and Checkpoints responses when hermesLoginVersion changes (R2-P2-9)', async () => {
    let resolveStats!: (v: any) => void
    let resolveCheckpoints!: (v: any) => void
    hermes.rpc.mockImplementation((req: any) => {
      if (req.op === 'getSystemStats') return new Promise(r => { resolveStats = r })
      if (req.op === 'listCheckpoints') return new Promise(r => { resolveCheckpoints = r })
      return Promise.resolve({ ok: true, data: {} })
    })

    const opsTree = HermesGatewayOperations({ accountId: 'acc-ops-ver', profileLabel: 'default' })
    const statsEl = elements(opsTree).find(el => typeof el.type === 'function' && el.type.name === 'SystemStatsCard')!
    const cpEl = elements(opsTree).find(el => typeof el.type === 'function' && el.type.name === 'Checkpoints')!

    const statsUi = fixture(() => (statsEl.type as any)(statsEl.props))
    const cpUi = fixture(() => (cpEl.type as any)(cpEl.props))
    statsUi.render()
    cpUi.render()

    invalidateHermesLogin(['acc-ops-ver'])
    resolveStats({ ok: true, data: { hostname: 'stale-host', cpuCount: 4 } })
    resolveCheckpoints({ ok: true, data: { totalBytes: 999, sessions: [{ session: 'stale-sess', files: 1, bytes: 999 }] } })
    await flush()

    expect(text(statsUi.render())).not.toContain('stale-host')
    expect(text(cpUi.render())).not.toContain('stale-sess')

    statsUi.unmount()
    cpUi.unmount()
  })
})

describe('HermesWebhooksSection fixes (R2-P1-15, R2-P2-4, R2-P2-9, R4-Sec-8)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    hermes = { rpc: vi.fn() }
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('reads reply.name in CreateWebhookDialog, applies anti-squish row layout, respects loginVersion, and avoids post-unmount clipboard timers', async () => {
    let resolveCopy!: () => void
    const writeText = vi.fn(() => new Promise<void>(r => { resolveCopy = r }))
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true
    })

    hermes.rpc.mockImplementation(async (req: any) => {
      if (req.op === 'listWebhooks') {
        return {
          ok: true,
          data: {
            enabled: true,
            baseUrl: 'https://gw.example.com/webhooks',
            subscriptions: [{
              name: 'gh-push',
              url: 'https://gw.example.com/webhooks/gh-push',
              signature: 'github',
              secretSet: true,
              enabled: true,
              events: ['push'],
              deliver: 'log',
              deliverOnly: false,
              skills: []
            }]
          }
        }
      }
      if (req.op === 'createWebhook') {
        return { ok: true, data: { ok: true, name: 'server-canonical-name', secret: 'whsec_123' } }
      }
      return { ok: true, data: {} }
    })

    const ui = fixture(() => HermesWebhooksSection({ accountId: 'acc-wh' }))
    ui.render()
    await flush()
    let tree = ui.render()

    // Anti-squish class on subscription row
    const subRow = elements(tree).find(el => el.type === 'li')
    const textBox = elements(subRow).find(el => el.type === 'div' && typeof el.props.className === 'string' && el.props.className.includes('basis-52'))
    expect(textBox?.props.className).toContain('min-w-[200px]')

    // Open CreateWebhookDialog and submit -> uses reply.name ('server-canonical-name')
    elements(tree).find(el => text(el).includes('新增订阅') && el.props.onClick)!.props.onClick()
    tree = ui.render()
    const dlgEl = elements(tree).find(el => typeof el.type === 'function' && el.type.name === 'CreateWebhookDialog')!
    const dlg = fixture(() => (dlgEl.type as any)(dlgEl.props))
    let dlgTree = dlg.render()
    const nameInput = elements(dlgTree).find(el => el.type === 'input' && el.props['aria-label'] === '订阅名称')!
    nameInput.props.onChange({ target: { value: 'local-name' } })
    dlgTree = dlg.render()
    await elements(dlgTree).find(el => el.type === 'form')!.props.onSubmit({ preventDefault: vi.fn() })
    await flush()
    dlg.unmount()

    tree = ui.render()
    expect(text(tree)).toContain('server-canonical-name')
    expect(text(tree)).toContain('whsec_123')

    // Copy secret then unmount before clipboard resolves -> must NOT schedule setTimeout
    const copyBtn = elements(tree).find(el => text(el).trim() === '复制密钥' && el.props.onClick)!
    const copyPromise = copyBtn.props.onClick()
    ui.unmount()
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    resolveCopy()
    await copyPromise
    await flush()
    expect(setTimeoutSpy).not.toHaveBeenCalled()
  })
})

describe('HermesMcpOAuthDialog & HermesMcpOAuthSection fixes (R2-P1-22, R2-P2-4, R2-P2-9)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    hermes = { rpc: vi.fn() }
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('caps MCP OAuth polling at 5 minutes with timeout message and skips cancelMcpOAuth if loginVersion changed', async () => {
    hermes.rpc.mockImplementation(async (req: any) => {
      if (req.op === 'startMcpOAuth') {
        return { ok: true, data: { ok: true, sessionId: 'mcp-sess-1', authUrl: 'https://oauth.example.com', flow: 'loopback', status: 'pending' } }
      }
      if (req.op === 'pollMcpOAuth') {
        return { ok: true, data: { ok: true, sessionId: 'mcp-sess-1', status: 'pending' } }
      }
      return { ok: true, data: { ok: true } }
    })

    const dlg = fixture(() => HermesMcpOAuthDialog({ accountId: 'acc-mcp-ttl', serverName: 'srv-a', onClose: vi.fn() }))
    dlg.render()
    await flush()
    let tree = dlg.render()
    expect(text(tree)).toContain('正在等待浏览器授权完成')

    // Advance beyond 5-minute TTL
    await vi.advanceTimersByTimeAsync(MCP_OAUTH_LOOPBACK_TTL_MS + 2_000)
    await flush()
    tree = dlg.render()
    expect(text(tree)).toContain('超时')
    dlg.unmount()

    // Now test skipping cancelMcpOAuth when loginVersion changes before unmount
    hermes.rpc.mockClear()
    const dlg2 = fixture(() => HermesMcpOAuthDialog({ accountId: 'acc-mcp-ver', serverName: 'srv-b', onClose: vi.fn() }))
    dlg2.render()
    await flush()
    dlg2.render()

    invalidateHermesLogin(['acc-mcp-ver'])
    dlg2.unmount()
    await flush()
    expect(hermes.rpc.mock.calls.filter(([r]) => r.op === 'cancelMcpOAuth')).toHaveLength(0)
  })

  it('HermesMcpOAuthSection uses anti-squish row layout and drops stale responses on loginVersion change', async () => {
    let resolveList!: (v: any) => void
    hermes.rpc.mockImplementation((req: any) => {
      if (req.op === 'mcpServers') return new Promise(r => { resolveList = r })
      return Promise.resolve({ ok: true, data: {} })
    })

    const ui = fixture(() => HermesMcpOAuthSection({ accountId: 'acc-mcp-sec' }))
    ui.render()
    resolveList({
      ok: true,
      data: [{ name: 'remote-http', auth: 'oauth', url: 'https://mcp.example.com', enabled: true }]
    })
    await flush()
    let tree = ui.render()
    const row = elements(tree).find(el => el.type === 'li')
    const box = elements(row).find(el => el.type === 'div' && typeof el.props.className === 'string' && el.props.className.includes('basis-52'))
    expect(box?.props.className).toContain('min-w-[200px]')

    // Bump loginVersion -> stale data cleared until new fetch completes
    invalidateHermesLogin(['acc-mcp-sec'])
    tree = ui.render()
    expect(text(tree)).not.toContain('remote-http')
    ui.unmount()
  })
})

describe('HermesCronBlueprintsDialog category filtering & reset (R4-Build-5)', () => {
  beforeEach(() => {
    hermes = { rpc: vi.fn() }
  })

  it('matches trimmed blueprint categories, falls back to all when category disappears, and resets category on accountId change', async () => {
    const bpSet1 = [
      { key: 'bp-1', title: 'Daily Ops', description: 'desc', category: ' ops ', tags: [], fields: [] },
      { key: 'bp-2', title: 'Weekly Digest', description: 'desc', category: 'news', tags: [], fields: [] }
    ]
    const bpSet2 = [
      { key: 'bp-3', title: 'Only News', description: 'desc', category: 'news', tags: [], fields: [] }
    ]
    hermes.rpc.mockImplementation(async (req: any) => {
      if (req.accountId === 'acc-bp-1') return { ok: true, data: bpSet1 }
      return { ok: true, data: bpSet2 }
    })

    let accountId = 'acc-bp-1'
    const ui = fixture(() => HermesCronBlueprintsDialog({ accountId, onClose: vi.fn(), onCreated: vi.fn() }))
    ui.render()
    await flush()
    let tree = ui.render()

    // Click trimmed 'ops' pill -> must match blueprint with category ' ops '
    const opsBtn = elements(tree).find(el => el.type === 'button' && text(el).trim() === 'ops')!
    opsBtn.props.onClick()
    tree = ui.render()
    expect(text(tree)).toContain('Daily Ops')
    expect(text(tree)).not.toContain('Weekly Digest')

    // Switch accountId -> resets category to 'all' and displays acc-bp-2 blueprints
    accountId = 'acc-bp-2'
    ui.render()
    await flush()
    tree = ui.render()
    const allBtn = elements(tree).find(el => el.type === 'button' && text(el).trim() === '全部')
    expect(allBtn?.props['aria-pressed']).toBe(true)
    expect(text(tree)).toContain('Only News')
    ui.unmount()
  })
})
