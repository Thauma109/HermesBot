import * as React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HermesMemorySection, HermesProfileSection } from './HermesProfileSections'
import { HermesMemoryProviderConfigDialog } from './HermesMemoryProviderConfigDialog'
import { HermesModelPicker } from './HermesModelPicker'
import { GatewayFormDialog } from './HermesGatewayFormDialog'
import { Select } from '@/components/ui/Select'
import { SwitchPill } from '@/components/ui/Controls'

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
  useEffect: (callback: () => void | (() => void), deps?: readonly unknown[]) => runningFixture.effect(callback, deps),
  useLayoutEffect: (callback: () => void | (() => void), deps?: readonly unknown[]) => runningFixture.effect(callback, deps)
}))

let hermes: { rpc: ReturnType<typeof vi.fn> }
vi.mock('@/lib/bridge', async (original) => ({
  ...await original<typeof import('@/lib/bridge')>(),
  getBridge: () => ({ hermes })
}))

const syncHermesProfilesMock = vi.fn()
vi.mock('@/services/hermesProfiles', () => ({
  syncHermesProfiles: (...args: unknown[]) => syncHermesProfilesMock(...args)
}))

function elements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Props>(node)) return []
  return [
    node,
    ...elements(node.props.children),
    ...elements(node.props.action),
    ...elements(node.props.footer)
  ]
}

function text(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!React.isValidElement<Props>(node)) return ''
  return text(node.props.children) + text(node.props.action) + text(node.props.footer)
}

function control(tree: React.ReactNode, predicate: (el: Element) => boolean): Element {
  const match = elements(tree).find(predicate)
  if (!match) throw new Error(`Control not found in: ${text(tree)}`)
  return match
}

function button(tree: React.ReactNode, label: string): Props {
  return control(tree, el => text(el.props.children).trim() === label && (!!el.props.onClick || el.props.type === 'submit')).props
}

function mountElement(el: Element) {
  return fixture(() => (el.type as (props: Props) => Element)(el.props))
}

function mountFormDialog(el: Element) {
  const outer = mountElement(el)
  const inner = fixture(() => {
    const innerFixture = runningFixture
    const outerResult = outer.render()
    runningFixture = innerFixture
    return (outerResult.type as (props: Props) => Element)(outerResult.props)
  })
  return {
    render: () => inner.render(),
    unmount: () => {
      inner.unmount()
      outer.unmount()
    }
  }
}

const turn = () => new Promise<void>(resolve => queueMicrotask(resolve))
async function flush() {
  for (let i = 0; i < 12; i++) await turn()
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('React', React)
  hermes = { rpc: vi.fn() }
  syncHermesProfilesMock.mockResolvedValue({ added: 0, total: 1, group: 'g1' })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

it('shows model badge in ProfileContents and preserves description/soul when describeProfileAuto returns ok: false', async () => {
  hermes.rpc.mockImplementation(async ({ op }) => {
    if (op === 'getProfileSoul') {
      return {
        ok: true,
        data: {
          profile: 'research',
          content: 'You are a careful researcher.',
          description: '现有角色描述',
          provider: 'anthropic',
          model: 'claude-sonnet-4'
        }
      }
    }
    if (op === 'describeProfileAuto') {
      return {
        ok: true,
        data: {
          ok: false,
          reason: '未配置可用辅助模型',
          description: '',
          descriptionAuto: false
        }
      }
    }
    return { ok: true, data: {} }
  })

  const sectionEntry = HermesProfileSection({ accountId: 'acc-1', botId: 'bot-1', profile: 'research' }).props.children as Element
  const section = mountElement(sectionEntry)
  section.render()
  await flush()

  const sectionTree = section.render()
  expect(text(sectionTree)).toContain('anthropic / claude-sonnet-4')

  control(sectionTree, el => el.props.label === '编辑 Bot 人格').props.onClick()
  const editDialogEl = elements(section.render()).find(el => el.props.action === 'edit')!
  const modal = mountFormDialog(editDialogEl)
  let modalTree = modal.render()

  await button(modalTree, '自动生成描述').onClick()
  await flush()

  modalTree = modal.render()
  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'describeProfileAuto',
    profile: 'research',
    overwrite: true
  })
  expect(text(modalTree)).toContain('未配置可用辅助模型')
  expect(control(modalTree, el => el.type === 'input' && el.props['aria-label'] === '角色描述').props.value).toBe('现有角色描述')
  expect(control(modalTree, el => el.type === 'textarea').props.value).toBe('You are a careful researcher.')

  // Subsequent ok: true updates description while preserving soul
  hermes.rpc.mockImplementationOnce(async () => ({
    ok: true,
    data: {
      ok: true,
      description: '自动生成的科研助手描述',
      descriptionAuto: true
    }
  }))
  await button(modalTree, '自动生成描述').onClick()
  await flush()

  modalTree = modal.render()
  expect(text(modalTree)).not.toContain('未配置可用辅助模型')
  expect(control(modalTree, el => el.type === 'input' && el.props['aria-label'] === '角色描述').props.value).toBe('自动生成的科研助手描述')
  expect(control(modalTree, el => el.type === 'textarea').props.value).toBe('You are a careful researcher.')

  modal.unmount()
  section.unmount()
})

it('supports Profile model switch, exportProfile copy flow, and importProfile with syncHermesProfiles', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })

  let soulData = {
    profile: 'research',
    content: 'soul',
    description: 'desc',
    provider: 'openai',
    model: 'gpt-4.1'
  }
  hermes.rpc.mockImplementation(async ({ op }) => {
    if (op === 'getProfileSoul') return { ok: true, data: soulData }
    if (op === 'models') {
      return {
        ok: true,
        data: {
          options: [
            { id: 'gpt-4.1', provider: 'openai' },
            { id: 'claude-sonnet-4', provider: 'anthropic' }
          ],
          profileProvider: 'openai',
          profileModel: 'gpt-4.1'
        }
      }
    }
    if (op === 'updateProfileModel') {
      soulData = { ...soulData, provider: 'anthropic', model: 'claude-sonnet-4' }
      return { ok: true, data: { ok: true } }
    }
    if (op === 'exportProfile') {
      return { ok: true, data: { ok: true, archive: '/tmp/hermes/exports/research.tar.gz' } }
    }
    if (op === 'importProfile') {
      return {
        ok: true,
        data: {
          ok: true,
          name: 'research-copy',
          path: '/home/user/.hermes/profiles/research-copy',
          desktop: { shape: 'star', color: '#f59e0b' }
        }
      }
    }
    return { ok: true, data: {} }
  })

  const sectionEntry = HermesProfileSection({ accountId: 'acc-1', botId: 'bot-1', profile: 'research' }).props.children as Element
  const section = mountElement(sectionEntry)
  section.render()
  await flush()

  // 1. Update Profile Model via HermesModelPicker
  button(section.render(), '修改模型').onClick()
  const modelDialogEl = elements(section.render()).find(el => typeof el.type === 'function' && el.type.name === 'ProfileModelDialog')!
  const modelModal = mountFormDialog(modelDialogEl)
  modelModal.render()
  await flush()

  const picker = control(modelModal.render(), el => el.type === HermesModelPicker)
  picker.props.onPick({ id: 'claude-sonnet-4', provider: 'anthropic' })
  await control(modelModal.render(), el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()

  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'updateProfileModel',
    profile: 'research',
    provider: 'anthropic',
    model: 'claude-sonnet-4'
  })
  modelModal.unmount()
  section.render()
  await flush()
  expect(text(section.render())).toContain('anthropic / claude-sonnet-4')

  // 2. Export Profile and copy archive path
  button(section.render(), '导出').onClick()
  const exportDialogEl = elements(section.render()).find(el => typeof el.type === 'function' && el.type.name === 'ProfileExportDialog')!
  const exportModal = mountElement(exportDialogEl)
  let exportTree = exportModal.render()
  control(exportTree, el => el.type === 'input' && el.props['aria-label'] === '导出路径（可选）').props.onChange({ target: { value: 'exports/custom.tar.gz' } })
  exportTree = exportModal.render()
  await control(exportTree, el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()

  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'exportProfile',
    profile: 'research',
    output: 'exports/custom.tar.gz'
  })
  exportTree = exportModal.render()
  expect(text(exportTree)).toContain('/tmp/hermes/exports/research.tar.gz')
  await button(exportTree, '复制路径').onClick()
  expect(writeText).toHaveBeenCalledWith('/tmp/hermes/exports/research.tar.gz')
  expect(text(exportModal.render())).toContain('已复制')
  exportModal.unmount()

  // 3. Import Profile, trigger syncHermesProfiles, and display path & desktop overlay hint
  button(section.render(), '导入').onClick()
  const importDialogEl = elements(section.render()).find(el => typeof el.type === 'function' && el.type.name === 'ProfileImportDialog')!
  const importModal = mountElement(importDialogEl)
  let importTree = importModal.render()
  control(importTree, el => el.type === 'input' && el.props['aria-label'] === '网关归档路径').props.onChange({ target: { value: 'exports/research.tar.gz' } })
  control(importTree, el => el.type === 'input' && el.props['aria-label'] === '新 Profile 名称').props.onChange({ target: { value: 'research-copy' } })
  importTree = importModal.render()
  await control(importTree, el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()

  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'importProfile',
    archive: 'exports/research.tar.gz',
    name: 'research-copy'
  })
  expect(syncHermesProfilesMock).toHaveBeenCalledWith('acc-1')
  importTree = importModal.render()
  expect(text(importTree)).toContain('/home/user/.hermes/profiles/research-copy')
  expect(text(importTree)).toContain('desktop')
  expect(text(importTree)).toContain('#f59e0b')

  importModal.unmount()
  section.unmount()
})

it('shows provider health/status in MemoryContents, opens config for non-ready providers, and runs resetMemory all confirmation', async () => {
  hermes.rpc.mockImplementation(async ({ op }) => {
    if (op === 'getMemoryOverview') {
      return {
        ok: true,
        data: {
          active: 'mem0',
          filesEditable: true,
          builtinFiles: { memoryBytes: 120, userBytes: 80 },
          memoryContent: 'mem',
          userContent: 'usr',
          providers: [
            {
              name: 'mem0',
              label: 'Mem0 Cloud',
              status: 'ready',
              configured: true,
              available: true,
              health: '正常',
              description: '云端向量记忆服务'
            },
            {
              name: 'qdrant',
              label: 'Qdrant',
              status: 'needs_setup',
              configured: false,
              available: false,
              supportsSetup: true,
              description: '本地向量数据库',
              error: '缺少 qdrant-client 依赖'
            }
          ],
          learningNodes: []
        }
      }
    }
    if (op === 'resetMemory') return { ok: true, data: { ok: true } }
    return { ok: true, data: {} }
  })

  const entry = HermesMemorySection({ accountId: 'acc-1', profile: 'default' }).props.children as Element
  const section = mountElement(entry)
  section.render()
  await flush()

  const sectionTree = section.render()
  expect(text(sectionTree)).toContain('Mem0 Cloud')
  expect(text(sectionTree)).toContain('正常')
  expect(text(sectionTree)).toContain('云端向量记忆服务')

  // Trigger resetMemory('all') danger confirmation dialog
  button(sectionTree, '全部重置记忆').onClick()
  const resetDialogEl = elements(section.render()).find(el => el.props.action?.type === 'reset-all')!
  const resetOuter = mountElement(resetDialogEl)
  expect(control(resetOuter.render(), el => el.type === GatewayFormDialog).props.danger).toBe(true)
  resetOuter.unmount()
  const resetModal = mountFormDialog(resetDialogEl)
  const resetTree = resetModal.render()
  expect(text(resetTree)).toContain('MEMORY.md')
  expect(text(resetTree)).toContain('USER.md')
  expect(text(resetTree)).toContain('无法撤销')

  await control(resetTree, el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()
  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'resetMemory',
    target: 'all'
  })
  resetModal.unmount()

  // Open MemoryProviderDialog and verify non-ready/supportsSetup provider shows error & config button
  control(section.render(), el => el.props.label === '更改记忆供应商').props.onClick()
  const providerDialogEl = elements(section.render()).find(el => typeof el.type === 'function' && el.type.name === 'MemoryProviderDialog')!
  const providerModal = mountFormDialog(providerDialogEl)
  let providerTree = providerModal.render()
  expect(text(providerTree)).toContain('缺少 qdrant-client 依赖')
  expect(text(providerTree)).toContain('支持初始化')

  const qdrantRow = elements(providerTree).find(el => el.type === 'li' && text(el).includes('Qdrant'))!
  button(qdrantRow, '配置').onClick()
  // Clicking 配置 switches MemoryProviderDialog directly into HermesMemoryProviderConfigDialog
  const outerProvider = mountElement(providerDialogEl)
  outerProvider.render()
  const outerTree = outerProvider.render()
  const qdrantOuterRow = elements(outerTree).find(el => el.type === 'li' && text(el).includes('Qdrant'))!
  button(qdrantOuterRow, '配置').onClick()
  const configDialogEl = outerProvider.render()
  expect(configDialogEl.type).toBe(HermesMemoryProviderConfigDialog)
  expect(configDialogEl.props.providerName).toBe('qdrant')

  outerProvider.unmount()
  providerModal.unmount()
  section.unmount()
})

it('renders HermesMemoryProviderConfigDialog dynamic fields, skips blank secrets, enforces safe docsUrl, and runs setupMemoryProvider', async () => {
  let configLoadCount = 0
  hermes.rpc.mockImplementation(async ({ op }) => {
    if (op === 'getMemoryProviderConfig') {
      configLoadCount++
      return {
        ok: true,
        data: {
          name: 'mem0',
          label: 'Mem0',
          docsUrl: configLoadCount === 1 ? 'javascript:alert(1)' : 'https://docs.mem0.ai/guide',
          setup: {
            supported: true,
            installed: configLoadCount > 1,
            packageName: 'mem0ai',
            command: 'pip install mem0ai',
            detail: '安装 Python SDK'
          },
          fields: [
            { key: 'enabled', label: '启用同步', kind: 'bool', value: 'true', isSet: true, options: [] },
            {
              key: 'mode',
              label: '存储模式',
              kind: 'select',
              value: 'cloud',
              isSet: true,
              options: [
                { value: 'cloud', label: '云端', description: '托管服务' },
                { value: 'local', label: '本地', description: '本地索引' }
              ]
            },
            { key: 'top_k', label: '召回条数', kind: 'number', value: '5', isSet: true, options: [] },
            { key: 'extra', label: '高级 JSON', kind: 'json', value: '{"a":1}', isSet: true, options: [] },
            { key: 'api_key', label: 'API 密钥', kind: 'secret', value: '', isSet: true, options: [] },
            { key: 'endpoint', label: '服务地址', kind: 'text', value: 'https://api.mem0.ai', isSet: true, options: [] }
          ]
        }
      }
    }
    if (op === 'setupMemoryProvider') {
      return { ok: true, data: { ok: true, message: '依赖已就绪', output: 'Successfully installed mem0ai' } }
    }
    if (op === 'saveMemoryProviderConfig') {
      return { ok: true, data: { ok: true } }
    }
    return { ok: true, data: {} }
  })

  const onClose = vi.fn()
  const onSaved = vi.fn()
  const dialog = fixture(() => HermesMemoryProviderConfigDialog({
    accountId: 'acc-1',
    providerName: 'mem0',
    profile: 'default',
    onClose,
    onSaved
  }))
  dialog.render()
  await flush()

  let tree = dialog.render()
  // Unsafe javascript: docsUrl must NOT be rendered
  expect(elements(tree).some(el => el.type === 'a')).toBe(false)

  // Verify secret field uses password input, new-password, and placeholder without value
  const secretInput = control(tree, el => el.type === 'input' && el.props.type === 'password')
  expect(secretInput.props.autoComplete).toBe('new-password')
  expect(secretInput.props.placeholder).toBe('已设置（留空保留原值）')
  expect(secretInput.props.value).toBe('')

  // Setup flow refreshes config (bringing safe https docsUrl) and calls onSaved
  await button(tree, '安装/初始化依赖').onClick()
  await flush()

  expect(hermes.rpc).toHaveBeenCalledWith(expect.objectContaining({
    accountId: 'acc-1',
    op: 'setupMemoryProvider',
    provider: 'mem0'
  }))
  expect(configLoadCount).toBe(2)
  expect(onSaved).toHaveBeenCalledTimes(1)

  tree = dialog.render()
  expect(text(tree)).toContain('依赖已就绪')
  expect(text(tree)).toContain('已就绪')
  const links = elements(tree).filter(el => el.type === 'a')
  expect(links.map(l => l.props.href)).toEqual(['https://docs.mem0.ai/guide'])

  // Update bool, select, json, and text fields while leaving secret blank -> secret MUST NOT be sent
  control(tree, el => el.type === SwitchPill).props.onCheckedChange(false)
  control(tree, el => el.type === Select).props.onValueChange('local')
  control(tree, el => el.type === 'textarea').props.onChange({ target: { value: '{"a":2}' } })
  control(tree, el => el.type === 'input' && el.props['aria-label'] === '召回条数').props.onChange({ target: { value: '8' } })

  tree = dialog.render()
  await control(tree, el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()

  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'getMemoryProviderConfig',
    provider: 'mem0'
  })
  expect(hermes.rpc).toHaveBeenLastCalledWith({
    accountId: 'acc-1',
    op: 'saveMemoryProviderConfig',
    provider: 'mem0',
    values: {
      enabled: 'false',
      mode: 'local',
      top_k: '8',
      extra: '{"a":2}',
      endpoint: 'https://api.mem0.ai'
    }
  })
  expect(onSaved).toHaveBeenCalledTimes(2)
  expect(onClose).toHaveBeenCalledTimes(1)
  dialog.unmount()
})

it('opens HermesMemoryProviderConfigDialog from MemoryContents and guards account switch / unmount during save', async () => {
  hermes.rpc.mockImplementation(async ({ op }) => {
    if (op === 'getMemoryOverview') {
      return {
        ok: true,
        data: {
          active: 'builtin',
          filesEditable: true,
          builtinFiles: { memoryBytes: 10, userBytes: 10 },
          memoryContent: '',
          userContent: '',
          providers: [{ name: 'mem0', label: 'Mem0', configured: false, available: false }],
          learningNodes: []
        }
      }
    }
    return { ok: true, data: {} }
  })

  const entry = HermesMemorySection({ accountId: 'acc-1', profile: 'default' }).props.children as Element
  const section = mountElement(entry)
  section.render()
  await flush()

  button(section.render(), '配置记忆后端').onClick()
  const configDialogEl = elements(section.render()).find(el => el.type === HermesMemoryProviderConfigDialog)!
  expect(configDialogEl.props.providerName).toBe('mem0')
  section.unmount()

  // Account switch while saveMemoryProviderConfig is in flight suppresses stale onSaved/onClose
  let resolveSave!: (value: unknown) => void
  hermes.rpc.mockImplementation(({ op }) => {
    if (op === 'getMemoryProviderConfig') {
      return Promise.resolve({
        ok: true,
        data: {
          name: 'mem0',
          label: 'Mem0',
          fields: [{ key: 'endpoint', label: '地址', kind: 'text', value: 'https://a.test', isSet: true, options: [] }]
        }
      })
    }
    if (op === 'saveMemoryProviderConfig') {
      return new Promise(resolve => { resolveSave = resolve })
    }
    return Promise.resolve({ ok: true, data: {} })
  })

  let currentAccount = 'acc-1'
  const onClose = vi.fn()
  const onSaved = vi.fn()
  const guarded = fixture(() => HermesMemoryProviderConfigDialog({
    accountId: currentAccount,
    providerName: 'mem0',
    onClose,
    onSaved
  }))
  guarded.render()
  await flush()

  const savePromise = control(guarded.render(), el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  currentAccount = 'acc-2'
  guarded.render()
  resolveSave({ ok: true, data: { ok: true } })
  await savePromise
  await flush()

  expect(onSaved).not.toHaveBeenCalled()
  expect(onClose).not.toHaveBeenCalled()
  guarded.unmount()
})

it('ProfileModelDialog refuses to close on ok:false/confirmRequired and clears pending models & overview cache on success', async () => {
  const { usePrefsStore, hermesModelTargetKey } = await import('@/store/prefsStore')
  const { readOverviewSnapshot, writeOverviewSnapshot } = await import('./overviewReadCache')
  const { useBotStore } = await import('@/store/botStore')

  const target = hermesModelTargetKey('acc-pm', 'sess-pm')
  usePrefsStore.setState({
    pendingHermesModels: {
      [target]: { id: 'old-override', provider: 'openai', preferenceKey: 'pref-old' }
    }
  })
  useBotStore.setState({
    bots: [{
      id: 'bot-pm',
      name: 'PM',
      emoji: '',
      description: '',
      platformId: 'hermes',
      groupId: 'g1',
      accountIds: ['acc-pm'],
      activeAccountId: 'acc-pm',
      activeSessionId: 'sess-pm',
      memory: [],
      notes: '',
      createdAt: 1,
      unread: 0
    }]
  })
  writeOverviewSnapshot('acc-pm', {
    status: { accountId: 'acc-pm', signedIn: true, authMode: 'dashboard' },
    models: []
  })

  let updateResponse: Record<string, unknown> = { ok: false, reason: '模型不在允许列表中' }
  hermes.rpc.mockImplementation(async ({ op }) => {
    if (op === 'getProfileSoul') {
      return { ok: true, data: { profile: 'research', content: '', description: '', provider: 'openai', model: 'gpt-4.1' } }
    }
    if (op === 'models') {
      return { ok: true, data: { options: [{ id: 'claude-sonnet-4', provider: 'anthropic' }] } }
    }
    if (op === 'updateProfileModel') return { ok: true, data: updateResponse }
    return { ok: true, data: {} }
  })

  const sectionEntry = HermesProfileSection({ accountId: 'acc-pm', botId: 'bot-pm', profile: 'research' }).props.children as Element
  const section = mountElement(sectionEntry)
  section.render()
  await flush()

  button(section.render(), '修改模型').onClick()
  const modelDialogEl = elements(section.render()).find(el => typeof el.type === 'function' && el.type.name === 'ProfileModelDialog')!
  const onCloseSpy = vi.fn()
  const onSavedSpy = vi.fn()
  const modal = mountFormDialog(React.cloneElement(modelDialogEl, { onClose: onCloseSpy, onSaved: onSavedSpy }))
  modal.render()
  await flush()

  const picker = control(modal.render(), el => el.type === HermesModelPicker)
  picker.props.onPick({ id: 'claude-sonnet-4', provider: 'anthropic' })

  // 1. ok: false -> stays open, shows reason alert, preserves cache & pending model.
  await control(modal.render(), el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()
  expect(onCloseSpy).not.toHaveBeenCalled()
  expect(onSavedSpy).not.toHaveBeenCalled()
  expect(text(modal.render())).toContain('模型不在允许列表中')
  expect(usePrefsStore.getState().pendingHermesModels[target]).toBeDefined()
  expect(readOverviewSnapshot('acc-pm')).toBeDefined()

  // 2. confirmRequired -> stays open, shows confirmation error.
  updateResponse = { ok: false, confirmRequired: true }
  await control(modal.render(), el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()
  expect(onCloseSpy).not.toHaveBeenCalled()
  expect(text(modal.render())).toContain('确认')

  // 3. ok: true -> clears pendingHermesModels and overviewReadCache, invokes onSaved and closes.
  updateResponse = { ok: true, profile: 'research', provider: 'anthropic', model: 'claude-sonnet-4' }
  await control(modal.render(), el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()
  expect(onSavedSpy).toHaveBeenCalledOnce()
  expect(onCloseSpy).toHaveBeenCalledOnce()
  expect(usePrefsStore.getState().pendingHermesModels[target]).toBeUndefined()
  expect(readOverviewSnapshot('acc-pm')).toBeUndefined()
  modal.unmount()
  section.unmount()
})

it('evaluates memory provider field when conditions and renders setup results stderr', async () => {
  hermes.rpc.mockImplementation(async ({ op }) => {
    if (op === 'getMemoryProviderConfig') {
      return {
        ok: true,
        data: {
          name: 'honcho',
          label: 'Honcho',
          setup: { supported: true, installed: false },
          fields: [
            {
              key: 'mode',
              label: '运行模式',
              kind: 'select',
              value: 'local',
              isSet: true,
              options: [
                { value: 'local', label: '本地' },
                { value: 'cloud', label: '云端' }
              ]
            },
            {
              key: 'cloud_host',
              label: '云端地址',
              kind: 'text',
              value: 'https://cloud.honcho.dev',
              isSet: true,
              when: { mode: 'cloud' },
              options: []
            }
          ]
        }
      }
    }
    if (op === 'setupMemoryProvider') {
      return {
        ok: true,
        data: {
          ok: false,
          provider: 'honcho',
          results: [{ kind: 'pip', name: 'honcho', status: 'failed', command: 'hermes pm install', returncode: 1, stderr: 'pip network timeout' }]
        }
      }
    }
    if (op === 'saveMemoryProviderConfig') return { ok: true, data: { ok: true } }
    return { ok: true, data: {} }
  })

  const dialog = fixture(() => HermesMemoryProviderConfigDialog({
    accountId: 'acc-1',
    providerName: 'honcho',
    onClose: vi.fn(),
    onSaved: vi.fn()
  }))
  dialog.render()
  await flush()

  // `mode` is 'local' -> cloud_host hidden
  let tree = dialog.render()
  expect(text(tree)).not.toContain('云端地址')

  // Running failed sync setup renders stderr from results[]
  await button(tree, '安装/初始化依赖').onClick()
  await flush()
  tree = dialog.render()
  expect(text(tree)).toContain('pip network timeout')

  // Saving in 'local' mode omits hidden cloud_host field
  await control(tree, el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()
  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'getMemoryProviderConfig',
    provider: 'honcho'
  })
  expect(hermes.rpc).toHaveBeenLastCalledWith({
    accountId: 'acc-1',
    op: 'saveMemoryProviderConfig',
    provider: 'honcho',
    values: { mode: 'local' }
  })

  // Switching mode to 'cloud' reveals cloud_host
  control(dialog.render(), el => el.type === Select).props.onValueChange('cloud')
  expect(text(dialog.render())).toContain('云端地址')
  dialog.unmount()
})

it('REST-P1-1: fetches real learning node content before enabling edit/save, blocks blank overwrite on error, retries, and falls back only on 404/405/501 with string content', async () => {
  const { invalidateHermesLogin } = await import('@/store/hermesLogin')

  let resolveNode!: (reply: unknown) => void
  const firstFetch = new Promise<unknown>(resolve => { resolveNode = resolve })
  let fetchCount = 0

  hermes.rpc.mockImplementation(async (req) => {
    if (req.op === 'getMemoryOverview') {
      return {
        ok: true,
        data: {
          active: 'built-in',
          providers: [],
          filesEditable: true,
          memoryContent: '',
          userContent: '',
          learningNodes: [
            { id: 'skill:deploy', title: 'deploy', kind: 'skill', summary: 'Deploy steps', editable: true }
          ]
        }
      }
    }
    if (req.op === 'getLearningNode') {
      fetchCount += 1
      if (fetchCount === 1) return firstFetch
      if (fetchCount === 2) return { ok: false, status: 500, message: 'gateway read error' }
      return { ok: true, data: { id: 'skill:deploy', content: '# Real SKILL.md\nstep 1', editable: true } }
    }
    if (req.op === 'saveLearningNode') {
      return { ok: true, data: { ok: true } }
    }
    return { ok: true, data: {} }
  })

  const sectionEntry = HermesMemorySection({ accountId: 'acc-node', profile: 'default' }).props.children as Element
  const section = mountElement(sectionEntry)
  section.render()
  await flush()

  // Open learning node edit dialog
  const sectionTree = section.render()
  control(sectionTree, el => el.props.label === 'deploy' && typeof el.props.onClick === 'function').props.onClick()
  const dialogEl = elements(section.render()).find(el => el.props.action?.type === 'node')!
  const modal = mountFormDialog(dialogEl)

  // While loading: loading indicator shown, textarea & Save button both disabled
  let modalTree = modal.render()
  expect(hermes.rpc).toHaveBeenCalledWith({ accountId: 'acc-node', op: 'getLearningNode', id: 'skill:deploy' })
  expect(text(modalTree)).toContain('正在读取节点内容')
  expect(control(modalTree, el => el.type === 'textarea').props.disabled).toBe(true)
  expect(button(modalTree, '保存到网关').disabled).toBe(true)

  // Reject first fetch with a 500 error -> error state with Retry, textarea & Save STILL disabled
  resolveNode({ ok: false, status: 500, message: '读取失败 500' })
  await flush()
  modalTree = modal.render()
  const renderReadError = (tree: React.ReactNode) => {
    const el = control(tree, node => typeof node.props.error === 'string' && typeof node.props.refresh === 'function')
    return (el.type as (props: Props) => Element)(el.props)
  }
  let readErrTree = renderReadError(modalTree)
  expect(text(readErrTree)).toContain('读取失败 500')
  expect(control(modalTree, el => el.type === 'textarea').props.disabled).toBe(true)
  expect(button(modalTree, '保存到网关').disabled).toBe(true)

  // First retry also fails (fetchCount === 2)
  button(readErrTree, '重试').onClick()
  modal.render()
  await flush()
  modalTree = modal.render()
  readErrTree = renderReadError(modalTree)
  expect(text(readErrTree)).toContain('gateway read error')
  expect(control(modalTree, el => el.type === 'textarea').props.disabled).toBe(true)
  expect(button(modalTree, '保存到网关').disabled).toBe(true)

  // Second retry succeeds (fetchCount === 3) -> populates real content and enables editing
  button(readErrTree, '重试').onClick()
  modal.render()
  await flush()
  modalTree = modal.render()
  expect(control(modalTree, el => el.type === 'textarea').props.disabled).toBe(false)
  expect(control(modalTree, el => el.type === 'textarea').props.value).toBe('# Real SKILL.md\nstep 1')
  // Unchanged -> Save disabled
  expect(button(modalTree, '保存到网关').disabled).toBe(true)

  // Edit content -> Save enabled -> submits updated content
  control(modalTree, el => el.type === 'textarea').props.onChange({ target: { value: '# Real SKILL.md\nstep 2' } })
  modalTree = modal.render()
  expect(button(modalTree, '保存到网关').disabled).toBe(false)
  await control(modalTree, el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()
  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-node',
    op: 'saveLearningNode',
    id: 'skill:deploy',
    content: '# Real SKILL.md\nstep 2'
  })
  modal.unmount()
  section.unmount()

  // Older gateway returning 404: falls back ONLY when node.content is a string; stays errored when undefined
  hermes.rpc.mockImplementation(async (req) => {
    if (req.op === 'getMemoryOverview') {
      return {
        ok: true,
        data: {
          active: 'built-in',
          providers: [],
          filesEditable: true,
          memoryContent: '',
          userContent: '',
          learningNodes: [
            { id: 'legacy-with-content', title: 'Legacy With Content', content: 'legacy text', editable: true },
            { id: 'legacy-no-content', title: 'Legacy Without Content', editable: true }
          ]
        }
      }
    }
    if (req.op === 'getLearningNode') {
      return { ok: false, status: 404, message: 'Not Found' }
    }
    return { ok: true, data: {} }
  })

  const section2 = mountElement(HermesMemorySection({ accountId: 'acc-old', profile: 'default' }).props.children as Element)
  section2.render()
  await flush()

  // Node with string content falls back cleanly on 404
  control(section2.render(), el => el.props.label === 'Legacy With Content' && typeof el.props.onClick === 'function').props.onClick()
  const fallbackModal = mountFormDialog(elements(section2.render()).find(el => el.props.action?.type === 'node')!)
  fallbackModal.render()
  await flush()
  const fallbackTree = fallbackModal.render()
  expect(control(fallbackTree, el => el.type === 'textarea').props.disabled).toBe(false)
  expect(control(fallbackTree, el => el.type === 'textarea').props.value).toBe('legacy text')
  fallbackModal.unmount()

  // Node without string content stays blocked on 404 (never opens blank for overwrite)
  control(section2.render(), el => el.props.label === 'Legacy Without Content' && typeof el.props.onClick === 'function').props.onClick()
  const blockedModal = mountFormDialog(elements(section2.render()).find(el => el.props.action?.type === 'node')!)
  blockedModal.render()
  await flush()
  const blockedTree = blockedModal.render()
  expect(text(renderReadError(blockedTree))).toContain('Not Found')
  expect(control(blockedTree, el => el.type === 'textarea').props.disabled).toBe(true)
  expect(button(blockedTree, '保存到网关').disabled).toBe(true)
  blockedModal.unmount()
  section2.unmount()

  // Stale getLearningNode response after login version change is ignored
  let resolveStale!: (reply: unknown) => void
  const stalePromise = new Promise<unknown>(resolve => { resolveStale = resolve })
  hermes.rpc.mockImplementation(async (req) => {
    if (req.op === 'getMemoryOverview') {
      return {
        ok: true,
        data: {
          active: 'built-in',
          providers: [],
          filesEditable: true,
          memoryContent: '',
          userContent: '',
          learningNodes: [{ id: 'stale-node', title: 'Stale Node', editable: true }]
        }
      }
    }
    if (req.op === 'getLearningNode') return stalePromise
    return { ok: true, data: {} }
  })

  const section3 = mountElement(HermesMemorySection({ accountId: 'acc-stale', profile: 'default' }).props.children as Element)
  section3.render()
  await flush()
  control(section3.render(), el => el.props.label === 'Stale Node' && typeof el.props.onClick === 'function').props.onClick()
  const staleModal = mountFormDialog(elements(section3.render()).find(el => el.props.action?.type === 'node')!)
  staleModal.render()

  invalidateHermesLogin(['acc-stale'])
  resolveStale({ ok: true, data: { id: 'stale-node', content: 'stale content' } })
  await flush()

  const staleTree = staleModal.render()
  expect(control(staleTree, el => el.type === 'textarea').props.disabled).toBe(true)
  expect(control(staleTree, el => el.type === 'textarea').props.value).toBe('')
  expect(button(staleTree, '保存到网关').disabled).toBe(true)
  staleModal.unmount()
  section3.unmount()
})

it('keeps SOUL edits through auto-description and retries against the last acknowledged content', async () => {
  const writes: Record<string, string>[] = []
  const data = { profile: 'research', content: 'original', description: 'initial' }
  hermes.rpc.mockImplementation(async req => {
    if (req.op === 'getProfileSoul') return { ok: true, data: { ...data } }
    if (req.op === 'describeProfileAuto') return { ok: true, data: { ok: true, description: 'generated' } }
    writes.push(req)
    if (writes.length === 2) return { ok: false, message: 'offline' }
    if (req.content !== undefined) data.content = req.content
    if (req.description !== undefined) data.description = req.description
    return { ok: true, data: {} }
  })
  const section = mountElement(HermesProfileSection({ accountId: 'a', botId: 'b', profile: 'research' }).props.children as Element)
  section.render()
  await flush()
  control(section.render(), el => el.props.label === '编辑 Bot 人格').props.onClick()
  const edit = () => control(section.render(), el => el.props.action === 'edit')
  const modal = mountFormDialog(edit())
  const field = (type: string) => control(modal.render(), el => el.type === type).props
  const submit = async () => {
    expect(button(modal.render(), '保存到网关').disabled).toBeFalsy()
    field('form').onSubmit({ preventDefault: vi.fn() })
    await flush()
  }
  field('textarea').onChange({ target: { value: 'edited' } })
  button(modal.render(), '自动生成描述').onClick()
  await flush()
  expect(edit().props.data.description).toBe('generated')
  expect(field('textarea').value).toBe('edited')
  expect(hermes.rpc.mock.calls.filter(([req]) => req.op === 'getProfileSoul')).toHaveLength(1)
  field('input').onChange({ target: { value: 'new description' } })
  await submit()
  expect(text(modal.render())).toContain('SOUL.md 已保存')
  expect(edit().props.data.content).toBe('edited')
  field('textarea').onChange({ target: { value: 'original' } })
  await submit()
  expect(writes.map(w => w.content ?? w.description)).toEqual(['edited', 'new description', 'original', 'new description'])
  expect(data).toMatchObject({ content: 'original', description: 'new description' })
  modal.unmount()
  section.unmount()
})

it('does not open the personality editor on stale data during a refresh', async () => {
  let finish!: (reply: { ok: false; message: string }) => void
  hermes.rpc.mockResolvedValueOnce({ ok: true, data: { profile: 'research', content: 'old' } })
    .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const section = mountElement(HermesProfileSection({ accountId: 'a', botId: 'b', profile: 'research' }).props.children as Element)
  section.render()
  await flush()
  control(section.render(), el => el.props.loading === false && !!el.props.onClick).props.onClick()
  const loading = section.render()
  expect(elements(loading).some(el => el.props.label === '编辑 Bot 人格' && !el.props.disabled)).toBe(false)
  finish({ ok: false, message: 'refresh failed' })
  await flush()
  expect(elements(section.render()).some(el => el.props.error === 'refresh failed')).toBe(true)
  section.unmount()
})
