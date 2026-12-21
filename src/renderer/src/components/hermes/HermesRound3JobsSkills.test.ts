import * as React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type {
  HermesCronBlueprint,
  HermesCronJob,
  HermesGatewayActionStatus,
  HermesOfficialSkillInfo,
  HermesSkillHubPreview,
  HermesSkillHubScanResult,
  HermesSkillHubSourcesView
} from '@shared/ipc'
import { Dialog } from '@/components/ui/Dialog'
import { Select } from '@/components/ui/Select'
import { hermesLoginVersion, invalidateHermesLogin } from '@/store/hermesLogin'
import { HermesJobsSection } from './HermesJobsSection'
import { clearCronReadCache, readCronRows } from './cronReadCache'
import { HermesCronBlueprintsDialog } from './HermesCronBlueprintsDialog'
import { HermesSkillsHubSection } from './HermesSkillsHubSection'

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

const compositionKeys = [
  { isComposing: true, keyCode: 13 },
  { isComposing: false, keyCode: 229 }
]
const normalEnter = { isComposing: false, keyCode: 13 }

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers()
  vi.stubGlobal('React', React)
  hermes = { rpc: vi.fn() }
  clearCronReadCache()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('shows 运行中 for gateway-running jobs with truncation and allows cancelling while runJob is in flight', async () => {
  const jobsList: HermesCronJob[] = [
    { id: 'job-1', name: 'Very Long Cron Job Name For Narrow Sidebar', schedule: '*/5 * * * *', enabled: true, running: true },
    { id: 'job-2', name: 'State Running Job', schedule: '0 9 * * *', enabled: true, state: 'running' },
    { id: 'job-3', name: 'Idle Job', schedule: '0 10 * * *', enabled: true }
  ]
  let resolveRunJob!: (val: unknown) => void
  hermes.rpc.mockImplementation(({ op, jobId }) => {
    if (op === 'listJobs') return Promise.resolve({ ok: true, data: jobsList })
    if (op === 'runJob') return new Promise(resolve => { resolveRunJob = resolve })
    if (op === 'cancelJob') {
      return Promise.resolve({
        ok: true,
        data: jobId === 'job-3'
          ? { cancelled: true, jobId }
          : { cancelled: false, detail: '当前没有正在运行的任务实例', jobId }
      })
    }
    return Promise.resolve({ ok: true, data: [] })
  })

  const ui = mountFn(() => HermesJobsSection({ accountId: 'acc-1', dashboard: true }))
  let tree = await ui.load()

  const rows = elements(tree).filter(el => el.type === 'li')
  expect(rows).toHaveLength(3)
  expect(text(rows[0])).toContain('运行中')
  expect(text(rows[1])).toContain('运行中')
  const statusP = control(rows[0], el => el.type === 'p' && text(el).includes('运行中'))
  expect(statusP.className).toContain('min-w-0')
  expect(statusP.className).toContain('truncate')

  // Trigger runJob on job-3 (long-running, up to 600s)
  const menuRun = elements(rows[2]).find(el => el.props.onSelect && text(el).includes('立即运行'))!
  menuRun.props.onSelect()
  tree = ui.render()

  const row3 = elements(tree).filter(el => el.type === 'li')[2]!
  expect(text(row3)).toContain('运行中')
  // Other actions on row3 are disabled while runJob is in-flight
  const editItem = elements(row3).find(el => el.props.onSelect && text(el).includes('编辑'))!
  expect(editItem.props.disabled).toBe(true)
  // But cancelJob (both quick IconButton and MenuItem) is NOT blocked by actionsDisabled
  const stopQuickBtn = control(row3, el => el.props.label === '停止本次运行')
  expect(stopQuickBtn.disabled).toBe(false)
  const stopMenuItem = elements(row3).find(el => el.props.onSelect && text(el).includes('停止本次运行'))!
  expect(stopMenuItem.props.disabled).toBe(false)

  stopMenuItem.props.onSelect()
  await flush()
  tree = ui.render()

  expect(hermes.rpc).toHaveBeenCalledWith({ accountId: 'acc-1', op: 'cancelJob', jobId: 'job-3' })
  expect(text(tree)).toContain('已请求停止本次运行，排期保持不变')

  // Cancel when gateway reports not running
  const row1 = elements(tree).filter(el => el.type === 'li')[0]!
  control(row1, el => el.props.label === '停止本次运行').onClick()
  await flush()
  tree = ui.render()
  expect(text(tree)).toContain('当前没有正在运行的任务实例')

  // Finish runJob cleanly
  resolveRunJob({ ok: true, data: { ok: true } })
  await flush()
  ui.unmount()
})

it('shows 自动化蓝图 button only in dashboard mode and opens HermesCronBlueprintsDialog', async () => {
  hermes.rpc.mockResolvedValue({ ok: true, data: [] })

  const nonDash = mountFn(() => HermesJobsSection({ accountId: 'acc-1', dashboard: false }))
  const nonDashTree = await nonDash.load()
  expect(text(nonDashTree)).not.toContain('自动化蓝图')
  nonDash.unmount()

  const dash = mountFn(() => HermesJobsSection({ accountId: 'acc-1', dashboard: true }))
  let tree = await dash.load()
  button(tree, '自动化蓝图').onClick()
  tree = dash.render()
  const bpDialog = control(tree, el => el.type === HermesCronBlueprintsDialog)
  expect(bpDialog.accountId).toBe('acc-1')
  bpDialog.onCreated()
  await flush()
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'listJobs').length).toBeGreaterThanOrEqual(2)
  dash.unmount()
})

it('loads blueprints with retry/empty states, filters with IME guard, validates fields/urls, and keeps inputs on 422 error', async () => {
  const blueprints: HermesCronBlueprint[] = [
    {
      key: 'daily-digest',
      title: '每日简报',
      description: '定时生成每日工作摘要',
      category: '汇报',
      tags: ['digest', 'daily'],
      command: 'hermes cron run daily-digest --time {time}',
      appUrl: 'https://example.com/apps/digest',
      fields: [
        { name: 'channel', type: 'enum', label: '投递频道', default: 'slack', options: ['slack', 'telegram'], optional: false, help: '选择频道' },
        { name: 'time', type: 'time', label: '发送时间', default: '09:00', options: [], optional: false, help: '24小时制' },
        { name: 'days', type: 'weekdays', label: '工作日', default: 'mon,wed', options: ['mon', 'tue', 'wed', 'thu', 'fri'], optional: false, strict: false, help: '选择触发日' },
        { name: 'note', type: 'text', label: '备注', default: null, options: [], optional: true, help: '可选补充说明' }
      ]
    },
    {
      key: 'unsafe-url-bp',
      title: '外部联动',
      description: '带不安全链接的测试蓝图',
      category: '工具',
      tags: ['sync'],
      command: 'hermes sync',
      appUrl: 'javascript:alert(1)',
      fields: []
    }
  ]

  hermes.rpc
    .mockResolvedValueOnce({ ok: false, status: 503, message: '蓝图服务不可用' })
    .mockResolvedValueOnce({ ok: true, data: [] })
    .mockResolvedValueOnce({ ok: true, data: blueprints })
    .mockResolvedValueOnce({ ok: false, status: 422, message: '参数校验失败', body: JSON.stringify({ detail: '时间格式无效' }) })
    .mockResolvedValueOnce({ ok: true, data: { id: 'created-1' } })

  const onClose = vi.fn()
  const onCreated = vi.fn()
  const ui = mountFn(() => HermesCronBlueprintsDialog({ accountId: 'acc-1', onClose, onCreated }))

  // 1) Initial load error + retry -> empty state
  let tree = await ui.load()
  expect(text(tree)).toContain('蓝图服务不可用')
  button(tree, '重试').onClick()
  tree = await ui.load()
  expect(text(tree)).toContain('暂无可用自动化蓝图')
  ui.unmount()

  const ui2 = mountFn(() => HermesCronBlueprintsDialog({ accountId: 'acc-1', onClose, onCreated }))
  tree = await ui2.load()
  expect(text(tree)).toContain('每日简报')
  expect(text(tree)).toContain('外部联动')

  // Search with IME guard
  const searchInput = control(tree, el => el.props.type === 'search')
  for (const nativeEvent of compositionKeys) {
    const preventDefault = vi.fn()
    searchInput.onKeyDown({ key: 'Enter', keyCode: nativeEvent.keyCode, nativeEvent, preventDefault })
    expect(preventDefault).not.toHaveBeenCalled()
  }
  const preventDefaultNormal = vi.fn()
  searchInput.onKeyDown({ key: 'Enter', keyCode: 13, nativeEvent: normalEnter, preventDefault: preventDefaultNormal })
  expect(preventDefaultNormal).toHaveBeenCalledOnce()

  // Category filter
  button(tree, '工具').onClick()
  tree = ui2.render()
  expect(text(tree)).toContain('外部联动')
  expect(text(tree)).not.toContain('每日简报')

  // Pick unsafe-url blueprint and ensure javascript: link is NOT rendered
  control(tree, el => el.type === 'button' && text(el).includes('外部联动')).onClick()
  tree = ui2.render()
  expect(elements(tree).some(el => el.type === 'a')).toBe(false)

  // Back to list and pick 每日简报
  control(tree, el => el.props.label === '返回蓝图列表').onClick()
  tree = ui2.render()
  button(tree, '全部').onClick()
  tree = ui2.render()
  control(tree, el => el.type === 'button' && text(el).includes('每日简报')).onClick()
  tree = ui2.render()

  // Verify safe appUrl link, command preview, and dynamic fields
  const link = control(tree, el => el.type === 'a')
  expect(link.href).toBe('https://example.com/apps/digest')
  expect(link.target).toBe('_blank')
  expect(link.rel).toBe('noopener noreferrer')
  expect(text(tree)).toContain('hermes cron run daily-digest --time {time}')
  expect(text(tree)).toContain('可选')
  expect(text(tree)).toContain('默认：09:00')

  // Change enum via Select, toggle weekday pill, change time
  control(tree, el => el.type === Select).onValueChange('telegram')
  button(ui2.render(), '周五').onClick()
  control(ui2.render(), el => el.props['aria-label'] === '发送时间').onChange({ target: { value: '99:99' } })
  tree = ui2.render()

  // Submit -> 422 inline error without losing form input
  const form = control(tree, el => el.type === 'form')
  form.onSubmit({ preventDefault: vi.fn() })
  await flush()
  tree = ui2.render()
  expect(text(tree)).toContain('参数校验失败: 时间格式无效')
  expect(control(tree, el => el.props['aria-label'] === '发送时间').value).toBe('99:99')
  expect(onCreated).not.toHaveBeenCalled()

  // Fix time and submit -> success
  control(tree, el => el.props['aria-label'] === '发送时间').onChange({ target: { value: '08:30' } })
  control(ui2.render(), el => el.type === 'form').onSubmit({ preventDefault: vi.fn() })
  await flush()
  expect(hermes.rpc).toHaveBeenLastCalledWith({
    accountId: 'acc-1',
    op: 'instantiateJobBlueprint',
    blueprint: 'daily-digest',
    values: { channel: 'telegram', time: '08:30', days: 'mon,wed,fri' }
  })
  expect(onCreated).toHaveBeenCalledOnce()
  ui2.unmount()
})

it('enforces scan policy gate (block/ask/allow), safe links, uninstall dialog focus, and bounded action polling cleanup', async () => {
  const sourcesView: HermesSkillHubSourcesView = {
    sources: [{ id: 'official', label: 'Official', available: true }, { id: 'community', label: 'Community', available: true }],
    indexAvailable: true,
    featured: [
      {
        name: 'blocked-skill',
        description: 'Blocked skill',
        source: 'community',
        identifier: 'community/blocked-skill',
        trustLevel: 'untrusted',
        repo: 'javascript:alert(1)',
        tags: ['test']
      },
      {
        name: 'ask-skill',
        description: 'Ask skill',
        source: 'community',
        identifier: 'community/ask-skill',
        trustLevel: 'community',
        repo: 'https://github.com/hermes/ask-skill',
        tags: []
      },
      {
        name: 'installed-skill',
        description: 'Installed skill',
        source: 'official',
        identifier: 'official/installed-skill',
        trustLevel: 'official',
        repo: 'https://github.com/hermes/installed-skill',
        tags: []
      }
    ],
    installed: {
      'official/installed-skill': { name: 'installed-skill', trustLevel: 'official', scanVerdict: 'clean' }
    }
  }

  const officialSkills: HermesOfficialSkillInfo[] = [
    {
      name: 'official-new',
      description: 'Official new skill',
      source: 'official',
      identifier: 'official/official-new',
      trustLevel: 'official',
      repo: 'https://github.com/hermes/official-new',
      tags: [],
      category: 'automation',
      installed: false
    }
  ]

  const previewData: HermesSkillHubPreview = {
    name: 'ask-skill',
    description: 'Ask skill',
    source: 'community',
    identifier: 'community/ask-skill',
    trustLevel: 'community',
    repo: 'https://github.com/hermes/ask-skill',
    tags: [],
    skillMd: '# Ask Skill\n<script>alert(1)</script>',
    files: ['SKILL.md', 'run.sh']
  }

  const scanById: Record<string, HermesSkillHubScanResult> = {
    'community/blocked-skill': {
      name: 'blocked-skill',
      identifier: 'community/blocked-skill',
      source: 'community',
      trustLevel: 'untrusted',
      verdict: 'malicious',
      summary: 'Contains dangerous shell pipe',
      policy: 'block',
      policyReason: '包含高危命令执行',
      findings: [{ severity: 'critical', category: 'rce', file: 'run.sh', line: 3, description: 'curl | sh' }],
      severityCounts: { critical: 1 }
    },
    'community/ask-skill': {
      name: 'ask-skill',
      identifier: 'community/ask-skill',
      source: 'community',
      trustLevel: 'community',
      verdict: 'caution',
      summary: 'Requires network access',
      policy: 'ask',
      policyReason: '脚本会访问外部网络，请核对后安装',
      findings: [{ severity: 'medium', category: 'network', file: 'run.sh', line: 1, description: 'fetch remote endpoint' }],
      severityCounts: { medium: 1 }
    },
    'official/official-new': {
      name: 'official-new',
      identifier: 'official/official-new',
      source: 'official',
      trustLevel: 'official',
      verdict: 'clean',
      summary: 'No issues',
      policy: 'allow',
      policyReason: null,
      findings: [],
      severityCounts: {}
    }
  }

  let pollCount = 0
  hermes.rpc.mockImplementation(({ op, identifier }) => {
    if (op === 'listSkillHubSources') return Promise.resolve({ ok: true, data: sourcesView })
    if (op === 'listOfficialSkills') return Promise.resolve({ ok: true, data: officialSkills })
    if (op === 'listSkillHubUpdates') return Promise.resolve({ ok: true, data: [{ name: 'installed-skill', identifier: 'official/installed-skill', source: 'official' }] })
    if (op === 'searchSkillHub') return Promise.resolve({ ok: true, data: { results: [sourcesView.featured[1]], sourceCounts: { community: 1 }, timedOut: [], installed: sourcesView.installed } })
    if (op === 'previewSkillHub') return Promise.resolve({ ok: true, data: previewData })
    if (op === 'scanSkillHub') return Promise.resolve({ ok: true, data: scanById[identifier] })
    if (op === 'installSkillHub') return Promise.resolve({ ok: true, data: { ok: true, name: 'install-ask-skill', pid: 4321 } })
    if (op === 'uninstallSkillHub') return Promise.resolve({ ok: true, data: { ok: true, name: 'uninstall-skill', pid: 9999 } })
    if (op === 'updateSkillHub') return Promise.resolve({ ok: true, data: { ok: true, name: 'update-all', pid: 5555 } })
    if (op === 'getGatewayActionStatus') {
      pollCount += 1
      const status: HermesGatewayActionStatus = pollCount < 2
        ? { name: 'install-ask-skill', running: true, exitCode: null, pid: 4321, lines: ['downloading...'] }
        : { name: 'install-ask-skill', running: false, exitCode: 0, pid: 4321, lines: ['downloading...', 'installed ok'] }
      return Promise.resolve({ ok: true, data: status })
    }
    return Promise.resolve({ ok: true, data: null })
  })

  const onChanged = vi.fn()
  const ui = mountFn(() => HermesSkillsHubSection({ accountId: 'acc-1', onChanged }))
  let tree = await ui.load()

  // Safe external repo links: javascript: suppressed, https: rendered safely
  const links = elements(tree).filter(el => el.type === 'a')
  expect(links.every(el => String(el.props.href).startsWith('https://'))).toBe(true)
  expect(links[0]!.props.rel).toBe('noopener noreferrer')

  // Search IME guard
  const searchInput = control(tree, el => el.props.type === 'search')
  searchInput.onChange({ target: { value: 'ask' } })
  tree = ui.render()
  for (const nativeEvent of compositionKeys) {
    control(tree, el => el.props.type === 'search').onKeyDown({ key: 'Enter', keyCode: nativeEvent.keyCode, nativeEvent, preventDefault: vi.fn() })
  }
  expect(hermes.rpc).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'searchSkillHub' }))
  control(tree, el => el.props.type === 'search').onKeyDown({ key: 'Enter', keyCode: 13, nativeEvent: normalEnter, preventDefault: vi.fn() })
  await flush()
  expect(hermes.rpc).toHaveBeenCalledWith({ accountId: 'acc-1', op: 'searchSkillHub', query: 'ask', limit: 30 })
  button(ui.render(), '清除搜索').onClick()
  tree = ui.render()

  // Helper to mount the SkillHubDetailDialog child modal rendered by HermesSkillsHubSection
  const mountDetailModal = () => {
    const modalEl = elements(ui.render()).find(el => typeof el.type === 'function' && el.props.item && el.props.onStartAction)!
    return mountFn(() => (modalEl.type as (p: Props) => Element)(modalEl.props))
  }

  // 1) Block policy gate
  const rows = elements(tree).filter(el => el.type === 'li')
  button(rows[0]!, '检查并安装').onClick()
  ui.render()
  const blockModal = mountDetailModal()
  const blockTree = await blockModal.load()
  const blockDialog = control(blockTree, el => el.type === Dialog && el.props.open)
  expect(text(blockDialog.children)).toContain('包含高危命令执行')
  expect(text(blockDialog.children)).toContain('curl | sh')
  expect(button(blockDialog.footer, '确认安装').disabled).toBe(true)
  button(blockDialog.footer, '关闭').onClick()
  blockModal.unmount()
  tree = ui.render()

  // 2) Ask policy gate -> requires checkbox confirmation
  button(elements(tree).filter(el => el.type === 'li')[1]!, '检查并安装').onClick()
  ui.render()
  const askModal = mountDetailModal()
  let askTree = await askModal.load()
  let askDialog = control(askTree, el => el.type === Dialog && el.props.open)
  expect(text(askDialog.children)).toContain('<script>alert(1)</script>')
  expect(elements(askDialog.children).some(el => Boolean(el.props.dangerouslySetInnerHTML))).toBe(false)
  expect(button(askDialog.footer, '确认安装').disabled).toBe(true)

  const askCheckbox = control(askDialog.children, el => el.type === 'input' && el.props.type === 'checkbox')
  askCheckbox.onChange({ target: { checked: true } })
  askTree = askModal.render()
  askDialog = control(askTree, el => el.type === Dialog && el.props.open)
  expect(button(askDialog.footer, '确认安装').disabled).toBe(false)

  // Confirm install -> starts polling getGatewayActionStatus
  button(askDialog.footer, '确认安装').onClick()
  await flush()
  askModal.unmount()
  tree = await ui.load()
  expect(hermes.rpc).toHaveBeenCalledWith({ accountId: 'acc-1', op: 'installSkillHub', identifier: 'community/ask-skill' })
  expect(text(tree)).toContain('downloading...')
  expect(text(tree)).toContain('运行中')
  expect(onChanged).not.toHaveBeenCalled()

  // Advance timer 1000ms -> running becomes false, invokes onChanged & refreshes sources
  await vi.advanceTimersByTimeAsync(1_000)
  await flush()
  tree = ui.render()
  expect(text(tree)).toContain('installed ok')
  expect(text(tree)).toContain('已完成')
  expect(onChanged).toHaveBeenCalledOnce()

  // Verify polling stopped after running === false
  const callsAfterDone = hermes.rpc.mock.calls.filter(([req]) => req.op === 'getGatewayActionStatus').length
  await vi.advanceTimersByTimeAsync(5_000)
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'getGatewayActionStatus').length).toBe(callsAfterDone)

  // 3) Uninstall confirmation dialog: Cancel button NOT danger, safe focus
  const installedRow = elements(tree).filter(el => el.type === 'li')[2]!
  button(installedRow, '卸载').onClick()
  tree = ui.render()
  const uninstallDialog = control(tree, el => el.type === Dialog && el.props.open)
  const cancelBtn = button(uninstallDialog.footer, '取消')
  const confirmBtn = button(uninstallDialog.footer, '确认卸载')
  expect(cancelBtn.variant).not.toBe('danger')
  expect(cancelBtn.variant).not.toBe('danger-confirm')
  expect(confirmBtn.variant).toBe('danger')
  expect(typeof uninstallDialog.onOpenAutoFocus).toBe('function')
  cancelBtn.onClick()
  tree = ui.render()

  // 4) Switch to Official & Updates tabs
  control(tree, el => el.props.role === 'tab' && text(el) === '官方目录').onClick()
  tree = await ui.load()
  expect(text(tree)).toContain('official-new')

  control(tree, el => el.props.role === 'tab' && text(el) === '检查更新').onClick()
  tree = await ui.load()
  expect(text(tree)).toContain('installed-skill')
  expect(text(tree)).toContain('有可用更新')

  // Start updateSkillHub polling, then unmount strictly clears timer
  pollCount = 0
  hermes.rpc.mockImplementation(({ op }) => {
    if (op === 'updateSkillHub') return Promise.resolve({ ok: true, data: { ok: true, name: 'update-all', pid: 5555 } })
    if (op === 'getGatewayActionStatus') return Promise.resolve({ ok: true, data: { name: 'update-all', running: true, exitCode: null, pid: 5555, lines: ['updating...'] } })
    return Promise.resolve({ ok: true, data: [] })
  })
  button(tree, '更新全部').onClick()
  await flush()
  ui.render()
  await flush()
  const statusCallsBeforeUnmount = hermes.rpc.mock.calls.filter(([req]) => req.op === 'getGatewayActionStatus' && req.name === 'update-all').length
  expect(statusCallsBeforeUnmount).toBe(1)

  ui.unmount()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'getGatewayActionStatus' && req.name === 'update-all').length).toBe(statusCallsBeforeUnmount)
})

it('clears Skills Hub polling timer strictly on accountId change', async () => {
  hermes.rpc.mockImplementation(({ op }) => {
    if (op === 'listSkillHubSources') {
      return Promise.resolve({
        ok: true,
        data: {
          sources: [],
          indexAvailable: true,
          featured: [{ name: 's1', description: 'd', source: 'official', identifier: 'official/s1', trustLevel: 'official', repo: null, tags: [] }],
          installed: { 'official/s1': { name: 's1', trustLevel: 'official', scanVerdict: 'clean' } }
        }
      })
    }
    if (op === 'uninstallSkillHub') return Promise.resolve({ ok: true, data: { ok: true, name: 'uninstall-s1', pid: 101 } })
    if (op === 'getGatewayActionStatus') {
      return Promise.resolve({ ok: true, data: { name: 'uninstall-s1', running: true, exitCode: null, pid: 101, lines: ['removing...'] } })
    }
    return Promise.resolve({ ok: true, data: [] })
  })

  let currentAccount = 'acc-1'
  const onChanged = vi.fn()
  const ui = mountFn(() => HermesSkillsHubSection({ accountId: currentAccount, onChanged }))
  let tree = await ui.load()

  button(tree, '卸载').onClick()
  tree = ui.render()
  const uninstallDialog = control(tree, el => el.type === Dialog && el.props.open)
  button(uninstallDialog.footer, '确认卸载').onClick()
  await flush()
  ui.render()
  await flush()

  expect(hermes.rpc).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'acc-1', op: 'getGatewayActionStatus', name: 'uninstall-s1' }))
  const callsForAcc1 = hermes.rpc.mock.calls.filter(([req]) => req.accountId === 'acc-1' && req.op === 'getGatewayActionStatus').length
  expect(callsForAcc1).toBe(1)

  // Switch accountId -> timer for acc-1 must be cleared
  currentAccount = 'acc-2'
  await ui.load()
  await vi.advanceTimersByTimeAsync(5_000)

  const callsForAcc1After = hermes.rpc.mock.calls.filter(([req]) => req.accountId === 'acc-1' && req.op === 'getGatewayActionStatus').length
  expect(callsForAcc1After).toBe(1)
  ui.unmount()
})

it('does not expose 停止本次运行 in non-dashboard (API-Key) mode even while running', async () => {
  hermes.rpc.mockImplementation(({ op }) => {
    if (op === 'listJobs') {
      return Promise.resolve({
        ok: true,
        data: [{ id: 'j-api', name: 'API Key Job', schedule: '0 * * * *', enabled: true, state: 'running', running: true }]
      })
    }
    return Promise.resolve({ ok: true, data: [] })
  })

  const ui = mountFn(() => HermesJobsSection({ accountId: 'api-acc', dashboard: false }))
  const tree = await ui.load()
  expect(text(tree)).toContain('API Key Job')
  expect(text(tree)).toContain('运行中')
  expect(elements(tree).filter(el => el.props?.label === '停止本次运行')).toHaveLength(0)
  ui.unmount()
})

it('paints the last job list on remount instead of flashing the empty loading state', async () => {
  hermes.rpc.mockResolvedValue({
    ok: true,
    data: [{ id: 'job-warm', name: '每日简报', schedule: '0 9 * * *', enabled: true }]
  })
  const first = mountFn(() => HermesJobsSection({ accountId: 'acc-warm', dashboard: true }))
  expect(text(await first.load())).toContain('每日简报')
  first.unmount()

  // 切走管理页签再回来：网关还没回包时，首帧就应该还是上一次的列表。
  let resolveRead!: (value: unknown) => void
  hermes.rpc.mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve }))
  const second = mountFn(() => HermesJobsSection({ accountId: 'acc-warm', dashboard: true }))
  const warm = second.render()
  expect(text(warm)).toContain('每日简报')
  expect(text(warm)).not.toContain('正在读取定时任务…')

  // 首帧是缓存，随后仍要向网关核对：排期或状态变了要顶上去。
  resolveRead({ ok: true, data: [{ id: 'job-warm', name: '每日简报', schedule: '0 10 * * *', enabled: true }] })
  await flush()
  expect(text(second.render())).toContain('0 10 * * *')
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'listJobs')).toHaveLength(2)
  second.unmount()
})

it('keeps the cached job list on screen when the background check fails', async () => {
  hermes.rpc.mockResolvedValue({
    ok: true,
    data: [{ id: 'job-offline', name: '周报', schedule: '0 18 * * 5', enabled: true }]
  })
  const first = mountFn(() => HermesJobsSection({ accountId: 'acc-offline', dashboard: true }))
  expect(text(await first.load())).toContain('周报')
  first.unmount()

  hermes.rpc.mockResolvedValue({ ok: false, status: 500, message: '网关暂时不可用' })
  const second = mountFn(() => HermesJobsSection({ accountId: 'acc-offline', dashboard: true }))
  const tree = await second.load()
  expect(text(tree)).toContain('周报')
  expect(text(tree)).not.toContain('正在读取定时任务…')
  // 列表还在，错误行与「重试」一起出现，不把已有内容换成空白。
  const readError = elements(tree).find(el => typeof el.props?.error === 'string')
  expect(readError?.props.error).toContain('网关暂时不可用')
  expect(readError?.props.onRetry).toBeTypeOf('function')
  second.unmount()
})

it('does not reuse the cached job list for another account', async () => {
  hermes.rpc.mockResolvedValue({
    ok: true,
    data: [{ id: 'job-acc-a', name: 'A 账号任务', schedule: '0 8 * * *', enabled: true }]
  })
  const first = mountFn(() => HermesJobsSection({ accountId: 'acc-a', dashboard: true }))
  expect(text(await first.load())).toContain('A 账号任务')
  first.unmount()

  let resolveRead!: (value: unknown) => void
  hermes.rpc.mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve }))
  const second = mountFn(() => HermesJobsSection({ accountId: 'acc-b', dashboard: true }))
  const tree = second.render()
  expect(text(tree)).not.toContain('A 账号任务')
  expect(text(tree)).toContain('正在读取定时任务…')
  resolveRead({ ok: true, data: [] })
  await flush()
  second.unmount()
})

it('drops a job list that landed after the login changed instead of caching it under the new version', async () => {
  expect(hermesLoginVersion('acc-login')).toBe(0)
  let resolveRead!: (value: unknown) => void
  hermes.rpc.mockImplementationOnce(() => new Promise(resolve => { resolveRead = resolve }))
  const inflight = mountFn(() => HermesJobsSection({ accountId: 'acc-login', dashboard: true }))
  inflight.render()
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'listJobs')).toHaveLength(1)

  // 请求还在途中时重新登录／把账号改指别的网关。
  invalidateHermesLogin(['acc-login'])
  resolveRead({ ok: true, data: [{ id: 'old-gw', name: '旧网关任务', schedule: '0 9 * * *', enabled: true }] })
  await flush()
  // 旧网关的列表既不能进缓存，也不能上屏。
  expect(readCronRows('acc-login', 'listJobs')).toBeUndefined()
  expect(text(inflight.render())).not.toContain('旧网关任务')
  inflight.unmount()

  // 下一次挂载的首帧必须是空列表，而不是带可点菜单的旧网关任务。
  let resolveSecond!: (value: unknown) => void
  hermes.rpc.mockImplementationOnce(() => new Promise(resolve => { resolveSecond = resolve }))
  const second = mountFn(() => HermesJobsSection({ accountId: 'acc-login', dashboard: true }))
  expect(text(second.render())).not.toContain('旧网关任务')
  resolveSecond({ ok: true, data: [] })
  await flush()
  second.unmount()
})
