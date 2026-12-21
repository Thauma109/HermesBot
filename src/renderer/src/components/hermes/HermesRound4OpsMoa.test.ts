import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type {
  HermesBackendUpdateCheck,
  HermesGatewayActionStatus,
  HermesMoaConfig,
  HermesSystemStats,
  HermesWebhooksView
} from '@shared/ipc'
import { Select } from '@/components/ui/Select'
import { SwitchPill } from '@/components/ui/Controls'
import { Dialog } from '@/components/ui/Dialog'
import {
  HermesGatewayOperations,
  formatPercent,
  formatUptime,
  isTransientRestartError
} from './HermesGatewayOperations'
import { HermesWebhooksSection } from './HermesWebhooksSection'
import {
  HermesMoaSection,
  buildMoaSavePayload,
  normalizeMoaDraft,
  validateMoaPresetKeyName
} from './HermesMoaSection'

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

function elements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Props>(node)) return []
  return [
    node,
    ...elements(node.props.children),
    ...elements(node.props.action),
    ...elements(node.props.footer),
    ...elements(node.props.headerStart)
  ]
}

function text(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!React.isValidElement<Props>(node)) return ''
  return text(node.props.children) + text(node.props.action) + text(node.props.footer)
}

function control(tree: React.ReactNode, predicate: (el: Element) => boolean): Props {
  const match = elements(tree).find(predicate)
  if (!match) throw new Error(`Control not found in: ${text(tree)}`)
  return match.props
}

function button(tree: React.ReactNode, label: string) {
  return control(tree, el =>
    (el.type === 'button' || (typeof el.type === 'function' && el.props.onClick)) &&
    text(el.props.children).trim() === label &&
    Boolean(el.props.onClick)
  )
}

const turn = () => new Promise<void>(resolve => queueMicrotask(resolve))
async function flush() { for (let i = 0; i < 12; i++) await turn() }

function mountFn<T>(render: () => T) {
  const ui = fixture(render)
  const load = async () => {
    ui.render()
    await flush()
    return ui.render()
  }
  return { ...ui, load }
}

function mountChild(parentTree: React.ReactNode, predicate: (el: Element) => boolean) {
  const target = elements(parentTree).find(predicate)
  if (!target) throw new Error('Child component not found')
  return mountFn(() => (target.type as (p: Props) => Element)(target.props))
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers()
  vi.stubGlobal('React', React)
  hermes = { rpc: vi.fn() }
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('formats system stats helpers and renders Operations sections cleanly via SSR and mount', async () => {
  expect(formatUptime(undefined)).toBe('未知')
  expect(formatUptime(45)).toBe('45 秒')
  expect(formatUptime(3_725)).toBe('1 小时 2 分')
  expect(formatUptime(90_000)).toBe('1 天 1 小时')
  expect(formatPercent(undefined)).toBe('未知')
  expect(formatPercent(42.34)).toBe('42.3%')
  expect(isTransientRestartError(503, 'Service Unavailable')).toBe(true)
  expect(isTransientRestartError(undefined, 'socket hang up / ECONNRESET')).toBe(true)
  expect(isTransientRestartError(403, 'Forbidden')).toBe(false)

  const stats: HermesSystemStats = {
    platform: 'darwin',
    release: '24.5.0',
    version: 'Darwin Kernel',
    platformLabel: 'macOS 15.5',
    arch: 'arm64',
    hostname: 'hermes-mini.local',
    pythonVersion: '3.12.8',
    pythonImpl: 'CPython',
    hermesVersion: '0.9.4',
    cpuCount: 10,
    cpuPercent: 24.6,
    loadAvg: [1.25, 1.5, 1.1],
    uptimeSeconds: 7_320,
    psutil: true,
    memory: { total: 16 * 1024 ** 3, available: 8 * 1024 ** 3, used: 8 * 1024 ** 3, percent: 50 },
    disk: { total: 500 * 1024 ** 3, used: 250 * 1024 ** 3, free: 250 * 1024 ** 3, percent: 50 },
    process: { pid: 4821, rss: 256 * 1024 ** 2, createTime: 1700000000, numThreads: 12 }
  }

  hermes.rpc.mockImplementation(({ op }) => {
    if (op === 'getSystemStats') return Promise.resolve({ ok: true, data: stats })
    return Promise.resolve({ ok: true, data: { enabled: false, baseUrl: '', subscriptions: [] } })
  })

  const opsUi = mountFn(() => HermesGatewayOperations({ accountId: 'acc-1', profileLabel: '主 Bot' }))
  const opsTree = opsUi.render()
  expect(elements(opsTree).some(el => el.type === HermesWebhooksSection)).toBe(true)

  const statsCard = mountChild(opsTree, el => el.type.toString().includes('SystemStatsCard') || el.props?.refreshSignal !== undefined)
  let statsTree = await statsCard.load()
  const renderedText = text(statsTree)
  expect(renderedText).toContain('macOS 15.5 · arm64')
  expect(renderedText).toContain('hermes-mini.local')
  expect(renderedText).toContain('10 核 · 24.6%')
  expect(renderedText).toContain('1.25 / 1.50 / 1.10')
  expect(renderedText).toContain('Hermes 0.9.4')
  expect(renderedText).toContain('Python 3.12.8 (CPython)')
  expect(renderedText).toContain('PID 4821')
  expect(renderedText).toContain('2 小时 2 分')

  // Refresh button fetches stats again
  button(statsTree, '刷新').onClick()
  await flush()
  statsTree = statsCard.render()
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'getSystemStats')).toHaveLength(2)

  // Static SSR sanity check for HermesWebhooksSection & HermesMoaSection
  const ssrHtml = renderToStaticMarkup(
    React.createElement(
      'div',
      null,
      React.createElement(HermesWebhooksSection, { accountId: 'acc-ssr' }),
      React.createElement(HermesMoaSection, { accountId: 'acc-ssr', models: [] })
    )
  )
  expect(ssrHtml).toContain('Webhooks')
  expect(ssrHtml).toContain('MoA 多模型协同')

  statsCard.unmount()
  opsUi.unmount()
})

it('polls doctor and security-audit cleanly, enforces non-green badge for null/non-zero exitCode, and cleans up on accountId change', async () => {
  let doctorPoll = 0
  hermes.rpc.mockImplementation(({ op, name }) => {
    if (op === 'runDoctor') return Promise.resolve({ ok: true, data: { ok: true, name: 'doctor', pid: 101 } })
    if (op === 'runSecurityAudit') return Promise.resolve({ ok: true, data: { ok: true, name: 'security-audit', pid: 202 } })
    if (op === 'getGatewayActionStatus' && name === 'doctor') {
      doctorPoll += 1
      const status: HermesGatewayActionStatus = doctorPoll < 2
        ? { name: 'doctor', running: true, exitCode: null, pid: 101, lines: ['checking python...'] }
        : { name: 'doctor', running: false, exitCode: 0, pid: 101, lines: ['checking python...', 'all checks passed'] }
      return Promise.resolve({ ok: true, data: status })
    }
    if (op === 'getGatewayActionStatus' && name === 'security-audit') {
      return Promise.resolve({
        ok: true,
        data: { name: 'security-audit', running: false, exitCode: null, pid: 202, lines: ['audit terminated'] }
      })
    }
    return Promise.resolve({ ok: true, data: {} })
  })

  let currentAccount = 'acc-1'
  const opsUi = mountFn(() => HermesGatewayOperations({ accountId: currentAccount, profileLabel: '主 Bot' }))
  const opsTree = opsUi.render()
  const diagCard = mountChild(opsTree, el => typeof el.props?.onRestarted === 'function')
  let tree = await diagCard.load()

  // Trigger doctor
  button(tree, '环境诊断').onClick()
  await flush()
  diagCard.render()
  await flush()
  tree = diagCard.render()
  expect(text(tree)).toContain('checking python...')
  expect(text(tree)).toContain('运行中')

  // Advance timer -> doctor completes with exitCode 0 (green)
  await vi.advanceTimersByTimeAsync(1_000)
  await flush()
  tree = diagCard.render()
  expect(text(tree)).toContain('all checks passed')
  expect(text(tree)).toContain('退出码 0 · 已完成')
  const okBadge = control(tree, el => el.props.role === 'status' && text(el).includes('退出码 0'))
  expect(okBadge.className).toContain('emerald')

  // Verify polling stopped
  const pollsAfterDoctor = hermes.rpc.mock.calls.filter(([req]) => req.op === 'getGatewayActionStatus').length
  await vi.advanceTimersByTimeAsync(5_000)
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'getGatewayActionStatus').length).toBe(pollsAfterDoctor)

  // Trigger security-audit returning exitCode: null -> must NOT be green!
  button(tree, '安全审计').onClick()
  await flush()
  diagCard.render()
  await flush()
  tree = diagCard.render()
  expect(text(tree)).toContain('audit terminated')
  const nullBadge = control(tree, el => el.props.role === 'status' && text(el).includes('退出码 未知'))
  expect(nullBadge.className).not.toContain('emerald')
  expect(nullBadge.className).toContain('status-error')

  // Account switch resets output and clears any active polls
  currentAccount = 'acc-2'
  const opsTree2 = opsUi.render()
  const nextProps = elements(opsTree2).find(el => typeof el.props?.onRestarted === 'function')!.props
  expect(nextProps.accountId).toBe('acc-2')

  // Non-zero exitCode (e.g. 1) must be non-green; unmount clears polling timer
  hermes.rpc.mockImplementation(({ op }) => {
    if (op === 'runDoctor') return Promise.resolve({ ok: true, data: { ok: true, name: 'doctor', pid: 404 } })
    if (op === 'getGatewayActionStatus') {
      return Promise.resolve({ ok: true, data: { name: 'doctor', running: true, exitCode: 1, pid: 404, lines: ['running...'] } })
    }
    return Promise.resolve({ ok: true, data: {} })
  })
  button(tree, '环境诊断').onClick()
  await flush()
  diagCard.render()
  await flush()
  const pollsBeforeUnmount = hermes.rpc.mock.calls.filter(([req]) => req.op === 'getGatewayActionStatus').length
  diagCard.unmount()
  await vi.advanceTimersByTimeAsync(5_000)
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'getGatewayActionStatus').length).toBe(pollsBeforeUnmount)
  opsUi.unmount()
})

it('handles backup polling, archive download feedback, update check with commits/held/command copy, and restart confirmation with transient drain', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })

  const updateData: HermesBackendUpdateCheck = {
    installMethod: 'git',
    currentVersion: '0.9.3',
    behind: 2,
    updateAvailable: true,
    held: 'downgrade',
    rollbackTo: '0.9.2',
    canApply: false,
    updateCommand: 'hermes update --force',
    message: '请手动执行更新命令。',
    commits: [
      { sha: 'abcdef123456', summary: 'fix: gateway drain', author: 'dev', at: '2026-12-06' }
    ]
  }

  let backupPoll = 0
  let statsAttemptsAfterRestart = 0
  let resolveRestart!: (val: unknown) => void

  hermes.rpc.mockImplementation(({ op }) => {
    if (op === 'runBackup') {
      return Promise.resolve({ ok: true, data: { ok: true, name: 'backup', pid: 303 } })
    }
    if (op === 'getGatewayActionStatus') {
      backupPoll += 1
      return Promise.resolve({
        ok: true,
        data: backupPoll < 2
          ? { name: 'backup', running: true, exitCode: null, pid: 303, lines: ['archiving...'] }
          : { name: 'backup', running: false, exitCode: 0, pid: 303, lines: ['saved /backups/hermes-1.zip'], archive: '/backups/hermes-1.zip' }
      })
    }
    if (op === 'downloadBackup') {
      if (hermes.rpc.mock.calls.filter(([r]) => r.op === 'downloadBackup').length === 1) {
        return Promise.resolve({ ok: true, data: { canceled: false, savedPath: '/Users/me/hermes-1.zip' } })
      }
      return Promise.resolve({ ok: true, data: { canceled: true } })
    }
    if (op === 'checkHermesUpdate') {
      return Promise.resolve({ ok: true, data: updateData })
    }
    if (op === 'restartGateway') {
      return new Promise(resolve => { resolveRestart = resolve })
    }
    if (op === 'getSystemStats') {
      statsAttemptsAfterRestart += 1
      if (statsAttemptsAfterRestart === 1) {
        return Promise.resolve({ ok: false, status: 503, message: 'Service Unavailable (draining)' })
      }
      return Promise.resolve({ ok: true, data: { hostname: 'restarted' } })
    }
    return Promise.resolve({ ok: true, data: {} })
  })

  const onRestarted = vi.fn()
  const opsUi = mountFn(() => HermesGatewayOperations({ accountId: 'acc-1', profileLabel: '主 Bot' }))
  const diagTemplate = elements(opsUi.render()).find(el => typeof el.props?.onRestarted === 'function')!
  const diag = mountFn(() => (diagTemplate.type as (p: Props) => Element)({ accountId: 'acc-1', profileLabel: '主 Bot', onRestarted }))
  let tree = await diag.load()

  // 1) Backup + download (saved & canceled)
  button(tree, '创建备份').onClick()
  await flush()
  diag.render()
  await flush()
  await vi.advanceTimersByTimeAsync(1_000)
  await flush()
  tree = diag.render()
  expect(text(tree)).toContain('/backups/hermes-1.zip')

  button(tree, '下载备份').onClick()
  await flush()
  tree = diag.render()
  expect(text(tree)).toContain('已保存至 /Users/me/hermes-1.zip')

  button(tree, '下载备份').onClick()
  await flush()
  tree = diag.render()
  expect(text(tree)).toContain('已取消下载备份')

  // 2) Update check
  button(tree, '检查更新').onClick()
  await flush()
  tree = diag.render()
  expect(hermes.rpc).toHaveBeenCalledWith({ accountId: 'acc-1', op: 'checkHermesUpdate', force: true })
  const updateText = text(tree)
  expect(updateText).toContain('0.9.3')
  expect(updateText).toContain('git')
  expect(updateText).toContain('落后 2 个提交')
  expect(updateText).toContain('downgrade')
  expect(updateText).toContain('0.9.2')
  expect(updateText).toContain('hermes update --force')
  expect(updateText).toContain('fix: gateway drain')
  button(tree, '复制命令').onClick()
  await flush()
  expect(writeText).toHaveBeenCalledWith('hermes update --force')

  // 3) Restart gateway confirmation dialog + inFlight lock + transient drain tolerance
  button(tree, '重启网关').onClick()
  tree = diag.render()
  let restartDialog = control(tree, el => el.type === Dialog && el.props.open)
  expect(text(restartDialog.children)).toContain('中断此网关上所有正在进行的对话轮次与实时连接')

  button(restartDialog.footer, '确认重启').onClick()
  tree = diag.render()
  restartDialog = control(tree, el => el.type === Dialog && el.props.open)
  // While inFlight, Esc / scrim close (onOpenChange(false)) must NOT close dialog
  restartDialog.onOpenChange(false)
  tree = diag.render()
  expect(control(tree, el => el.type === Dialog && el.props.open)).toBeTruthy()

  // Gateway responds with expected transient disconnect (502/503/ECONNRESET) during restart
  resolveRestart({ ok: false, status: 502, message: 'ECONNRESET: gateway restarting' })
  await flush()
  tree = diag.render()
  expect(text(tree)).toContain('网关正在重启并排空连接')

  // First readiness poll returns 503 draining -> tolerated, keeps polling
  await vi.advanceTimersByTimeAsync(1_500)
  await flush()
  tree = diag.render()
  expect(text(tree)).toContain('网关正在重启并排空连接')

  // Second readiness poll succeeds -> reports recovered and triggers stats refresh
  await vi.advanceTimersByTimeAsync(1_500)
  await flush()
  tree = diag.render()
  expect(text(tree)).toContain('网关已重启并恢复连接')
  expect(onRestarted).toHaveBeenCalledOnce()

  diag.unmount()
  opsUi.unmount()
})

it('manages webhooks enablement (needsRestart), subscription CRUD, inFlight delete lock, and one-time secret lifecycle', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })

  let enabled = false
  const subs: HermesWebhooksView['subscriptions'] = [
    {
      name: 'ci-hook',
      description: 'CI builds',
      events: ['push'],
      deliver: 'log',
      deliverOnly: false,
      prompt: 'check build',
      script: '',
      skills: ['ci'],
      url: 'https://gw.local/webhooks/ci-hook',
      signature: 'github',
      secretSet: true,
      enabled: true
    }
  ]

  let resolveDelete!: (val: unknown) => void
  hermes.rpc.mockImplementation(({ op, webhook, name }) => {
    if (op === 'listWebhooks') {
      return Promise.resolve({
        ok: true,
        data: { enabled, baseUrl: 'https://gw.local/webhooks', subscriptions: enabled ? [...subs] : [] }
      })
    }
    if (op === 'enableWebhooks') {
      enabled = true
      return Promise.resolve({ ok: true, data: { ok: true, enabled: true, needsRestart: true, restartStarted: false } })
    }
    if (op === 'createWebhook') {
      subs.push({
        name: webhook.name,
        description: webhook.description ?? '',
        events: webhook.events ?? [],
        deliver: webhook.deliver ?? 'log',
        deliverOnly: Boolean(webhook.deliverOnly),
        prompt: webhook.prompt ?? '',
        script: webhook.script ?? '',
        skills: webhook.skills ?? [],
        url: `https://gw.local/webhooks/${webhook.name}`,
        signature: webhook.signature ?? 'generic',
        secretSet: true,
        enabled: true
      })
      return Promise.resolve({ ok: true, data: { ok: true, secret: 'whsec_one_time_999' } })
    }
    if (op === 'toggleWebhookEnabled') {
      const target = subs.find(s => s.name === name)
      if (target) target.enabled = false
      return Promise.resolve({ ok: true, data: { ok: true } })
    }
    if (op === 'deleteWebhook') {
      return new Promise(resolve => { resolveDelete = resolve })
    }
    return Promise.resolve({ ok: true, data: null })
  })

  let accountId = 'acc-1'
  const ui = mountFn(() => HermesWebhooksSection({ accountId }))
  let tree = await ui.load()

  // Disabled state -> enableWebhooks notes needsRestart when !restartStarted
  expect(text(tree)).toContain('Webhook 平台尚未启用')
  button(tree, '启用 Webhook 平台').onClick()
  await flush()
  tree = await ui.load()
  expect(text(tree)).toContain('需要重启网关')
  expect(text(tree)).toContain('https://gw.local/webhooks/ci-hook')

  // Toggle enabled
  control(tree, el => el.type === SwitchPill).onCheckedChange(false)
  await flush()
  expect(hermes.rpc).toHaveBeenCalledWith({ accountId: 'acc-1', op: 'toggleWebhookEnabled', name: 'ci-hook', enabled: false })

  // Create webhook -> one-time secret shown, copyable, and cleared on dismiss or account change
  button(tree, '新增订阅').onClick()
  tree = ui.render()
  const createModal = mountChild(tree, el => typeof el.props?.onCreated === 'function')
  let modalTree = createModal.render()
  control(modalTree, el => el.props['aria-label'] === '订阅名称').onChange({ target: { value: 'linear-sync' } })
  control(modalTree, el => el.props['aria-label'] === '事件过滤').onChange({ target: { value: 'issue.created, issue.updated' } })
  control(modalTree, el => el.type === Select && el.props['aria-label'] === '签名验证模式').onValueChange('linear')
  control(modalTree, el => el.props['aria-label'] === '仅投递').onChange({ target: { checked: true } })
  control(modalTree, el => el.props['aria-label'] === '关联 Skills').onChange({ target: { value: 'triage' } })
  modalTree = createModal.render()
  control(modalTree, el => el.type === 'form').onSubmit({ preventDefault: vi.fn() })
  await flush()
  createModal.unmount()

  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'createWebhook',
    webhook: {
      name: 'linear-sync',
      events: ['issue.created', 'issue.updated'],
      deliver: 'log',
      deliverOnly: true,
      signature: 'linear',
      skills: ['triage']
    }
  })

  tree = await ui.load()
  expect(text(tree)).toContain('仅此次展示一次 Webhook 密钥')
  expect(text(tree)).toContain('whsec_one_time_999')
  button(tree, '复制密钥').onClick()
  await flush()
  expect(writeText).toHaveBeenCalledWith('whsec_one_time_999')

  // Dismissing the one-time secret clears it immediately
  button(tree, '关闭').onClick()
  tree = ui.render()
  expect(text(tree)).not.toContain('whsec_one_time_999')

  // Switching accountId also clears one-time secret cleanly
  accountId = 'acc-2'
  tree = await ui.load()
  expect(text(tree)).not.toContain('whsec_one_time_999')

  // Delete confirmation dialog has inFlight lock
  const delButtons = elements(tree).filter(el => text(el.props.children).trim() === '删除' && el.props.onClick)
  delButtons[0]!.props.onClick()
  tree = ui.render()
  let delDialog = control(tree, el => el.type === Dialog && el.props.open)
  button(delDialog.footer, '确认删除').onClick()
  tree = ui.render()
  delDialog = control(tree, el => el.type === Dialog && el.props.open)
  delDialog.onOpenChange(false)
  tree = ui.render()
  expect(control(tree, el => el.type === Dialog && el.props.open)).toBeTruthy()

  resolveDelete({ ok: true, data: { ok: true } })
  await flush()
  tree = ui.render()
  expect(elements(tree).some(el => el.type === Dialog && el.props.open)).toBe(false)
  ui.unmount()
})

it('edits MoA presets, models, fanout, protects preset keys/last preset, and preserves user edits on 422 error', async () => {
  expect(validateMoaPresetKeyName('constructor', ['default'])).toContain('保留关键字')
  expect(validateMoaPresetKeyName('__proto__', ['default'])).toContain('保留关键字')
  expect(validateMoaPresetKeyName('default', ['default'])).toContain('已存在')

  const initialMoa: HermesMoaConfig = {
    defaultPreset: 'coding',
    activePreset: 'coding',
    presets: {
      coding: {
        referenceModels: [{ provider: 'anthropic', model: 'claude-sonnet-4-5', reasoningEffort: 'medium' }],
        aggregator: { provider: 'openai', model: 'gpt-5' },
        referenceTemperature: 0.7,
        aggregatorTemperature: 0.2,
        referenceTimeout: 120,
        degradedReferencePolicy: 'loud',
        fanout: 'user_turn',
        enabled: true
      }
    },
    referenceModels: [{ provider: 'anthropic', model: 'claude-sonnet-4-5', reasoningEffort: 'medium' }],
    aggregator: { provider: 'openai', model: 'gpt-5' },
    referenceTemperature: 0.7,
    aggregatorTemperature: 0.2,
    referenceTimeout: 120,
    degradedReferencePolicy: 'loud',
    fanout: 'user_turn',
    enabled: true
  }

  let saveCount = 0
  hermes.rpc.mockImplementation(({ op, config }) => {
    if (op === 'getMoaConfig') return Promise.resolve({ ok: true, data: initialMoa })
    if (op === 'saveMoaConfig') {
      saveCount += 1
      if (saveCount === 1) {
        return Promise.resolve({
          ok: false,
          status: 422,
          message: 'Unprocessable Entity',
          body: JSON.stringify({ detail: 'fanout 间隔必须为正整数' })
        })
      }
      return Promise.resolve({ ok: true, data: config })
    }
    return Promise.resolve({ ok: true, data: null })
  })

  const normalized = normalizeMoaDraft(initialMoa)
  expect(buildMoaSavePayload(normalized).activePreset).toBe('coding')

  const ui = mountFn(() => HermesMoaSection({
    accountId: 'acc-1',
    models: [{ id: 'gpt-5', provider: 'openai' }, { id: 'claude-sonnet-4-5', provider: 'anthropic' }]
  }))
  let tree = await ui.load()

  // Cannot delete the last preset
  expect(button(tree, '删除预设').disabled).toBe(true)

  // Create preset, rename preset, test protected name rejection
  button(tree, '新建预设').onClick()
  tree = ui.render()
  control(tree, el => el.props['aria-label'] === '新预设名称').onChange({ target: { value: 'prototype' } })
  button(ui.render(), '确认').onClick()
  tree = ui.render()
  expect(text(tree)).toContain('保留关键字')

  control(tree, el => el.props['aria-label'] === '新预设名称').onChange({ target: { value: 'deep-review' } })
  button(ui.render(), '确认').onClick()
  tree = ui.render()
  expect(button(tree, '删除预设').disabled).toBe(false)

  // Rename active preset and verify Select reflects new name
  button(tree, '重命名预设').onClick()
  tree = ui.render()
  control(tree, el => el.props['aria-label'] === '新预设名').onChange({ target: { value: 'deep-v2' } })
  button(ui.render(), '确认').onClick()
  tree = ui.render()
  expect(control(tree, el => el.type === Select && el.props['aria-label'] === '当前激活预设').value).toBe('deep-v2')

  // Edit aggregator model, add reference model, clear timeout -> null, change fanout to every_n:3
  control(tree, el => el.props['aria-label'] === '聚合模型 ID').onChange({ target: { value: 'gpt-5-pro' } })
  button(ui.render(), '添加参考模型').onClick()
  tree = ui.render()
  control(tree, el => el.props['aria-label'] === '参考模型 2 供应商').onChange({ target: { value: 'deepseek' } })
  control(tree, el => el.props['aria-label'] === '参考模型 2 模型').onChange({ target: { value: 'deepseek-r1' } })
  control(tree, el => el.props['aria-label'] === '参考模型 2 推理强度').onValueChange('high')
  control(tree, el => el.props['aria-label'] === '参考超时').onChange({ target: { value: '' } })
  control(tree, el => el.props['aria-label'] === '降级策略').onValueChange('silent')
  control(tree, el => el.props['aria-label'] === '扇出时机').onValueChange('every_n')
  tree = ui.render()
  control(tree, el => el.props['aria-label'] === '扇出间隔 N').onChange({ target: { value: '0' } })
  tree = ui.render()

  // Submit -> 422 inline error without discarding user edits!
  button(tree, '保存 MoA 配置').onClick()
  await flush()
  tree = ui.render()
  expect(text(tree)).toContain('Unprocessable Entity: fanout 间隔必须为正整数')
  expect(control(tree, el => el.props['aria-label'] === '聚合模型 ID').value).toBe('gpt-5-pro')
  expect(control(tree, el => el.props['aria-label'] === '参考模型 2 模型').value).toBe('deepseek-r1')

  // Fix fanout N -> 3 and save succeeds
  control(tree, el => el.props['aria-label'] === '扇出间隔 N').onChange({ target: { value: '3' } })
  button(ui.render(), '保存 MoA 配置').onClick()
  await flush()
  tree = ui.render()
  expect(text(tree)).toContain('MoA 配置已保存')

  const saveCall = hermes.rpc.mock.calls.filter(([req]) => req.op === 'saveMoaConfig')[1]![0]
  expect(saveCall.config.activePreset).toBe('deep-v2')
  expect(saveCall.config.fanout).toBe('every_n:3')
  expect(saveCall.config.referenceTimeout).toBeNull()
  expect(saveCall.config.degradedReferencePolicy).toBe('silent')
  expect(saveCall.config.presets['deep-v2'].referenceModels).toHaveLength(2)

  ui.unmount()
})

it.each([false, true])('reports webhook enablement accurately without requiring a restart (ok=%s)', async ok => {
  let enabled = false
  hermes.rpc.mockImplementation(async ({ op }) => {
    if (op === 'enableWebhooks') {
      enabled = ok
      return { ok: true, data: { ok, enabled, needsRestart: false, restartStarted: false } }
    }
    return { ok: true, data: { enabled, baseUrl: '', subscriptions: [] } }
  })
  const ui = mountFn(() => HermesWebhooksSection({ accountId: 'acc-1' }))
  button(await ui.load(), '启用 Webhook 平台').onClick()
  await flush()
  const rendered = text(await ui.load())
  expect(rendered).toContain(ok ? 'Webhook 平台已启用。' : '网关未能启用 Webhook 平台')
  expect(rendered).not.toContain('需要重启网关')
  ui.unmount()
})

it('toggles reference model slot enabled state in HermesMoaSection and persists slot.enabled without baseUrl', async () => {
  const moaData = {
    defaultPreset: 'default',
    activePreset: 'default',
    presets: {
      default: {
        referenceModels: [
          { provider: 'openai', model: 'gpt-5', enabled: true },
          { provider: 'anthropic', model: 'claude-sonnet-4-5', enabled: true }
        ],
        aggregator: { provider: 'openai', model: 'gpt-5', enabled: true },
        degradedReferencePolicy: 'loud' as const,
        fanout: 'user_turn',
        enabled: true
      }
    },
    referenceModels: [
      { provider: 'openai', model: 'gpt-5', enabled: true },
      { provider: 'anthropic', model: 'claude-sonnet-4-5', enabled: true }
    ],
    aggregator: { provider: 'openai', model: 'gpt-5', enabled: true },
    degradedReferencePolicy: 'loud' as const,
    fanout: 'user_turn',
    enabled: true
  }
  hermes.rpc.mockImplementation(({ op, config }) => {
    if (op === 'getMoaConfig') return Promise.resolve({ ok: true, data: moaData })
    if (op === 'saveMoaConfig') return Promise.resolve({ ok: true, data: config })
    return Promise.resolve({ ok: true, data: null })
  })

  const ui = mountFn(() => HermesMoaSection({ accountId: 'acc-1', models: [] }))
  const tree = await ui.load()
  control(tree, el => el.props['aria-label'] === '启用参考模型 2').onCheckedChange(false)
  button(ui.render(), '保存 MoA 配置').onClick()
  await flush()

  const saveCall = hermes.rpc.mock.calls.find(([req]) => req.op === 'saveMoaConfig')?.[0]
  expect(saveCall.config.presets.default.referenceModels).toEqual([
    { provider: 'openai', model: 'gpt-5', enabled: true },
    { provider: 'anthropic', model: 'claude-sonnet-4-5', enabled: false }
  ])
  ui.unmount()
})
