import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesAuxiliaryModel, HermesModelAliasItem } from '@shared/hermesSettings'
import type { HermesModelCatalog, HermesSkillHubSourcesView } from '@shared/ipc'
import { clearGatewaySettingsCache, saveGatewaySettingsCache } from './gatewaySettingsCache'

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
  useSyncExternalStore: (_sub: unknown, getSnapshot: () => unknown) => getSnapshot()
}))

let hermes: { rpc: ReturnType<typeof vi.fn>; listAccounts?: ReturnType<typeof vi.fn>; onEvent?: ReturnType<typeof vi.fn> }
vi.mock('@/lib/bridge', async (original) => ({
  ...await original<typeof import('@/lib/bridge')>(),
  getBridge: () => ({ hermes })
}))

vi.mock('@/store/botStore', async (original) => {
  const real = await original<typeof import('@/store/botStore')>()
  return {
    ...real,
    useBotStore: Object.assign(
      <T,>(select: (s: ReturnType<typeof real.useBotStore.getState>) => T) => select(real.useBotStore.getState()),
      real.useBotStore
    )
  }
})

vi.mock('@/store/hermesLogin', async (original) => {
  const real = await original<typeof import('@/store/hermesLogin')>()
  return { ...real, useHermesLoginVersion: real.hermesLoginVersion }
})

vi.mock('@/store/prefsStore', async (original) => {
  const real = await original<typeof import('@/store/prefsStore')>()
  return {
    ...real,
    usePrefsStore: Object.assign(
      <T,>(select: (s: ReturnType<typeof real.usePrefsStore.getState>) => T) => select(real.usePrefsStore.getState()),
      real.usePrefsStore
    )
  }
})

import { HermesGatewaySettingsPanel, ProfileCapabilities } from './HermesGatewaySettingsPanel'
import { HermesFallbackProvidersSection } from './HermesFallbackProvidersSection'
import { hermesLoginVersion, invalidateHermesLogin } from '@/store/hermesLogin'
import { primeProfileSettings } from './hermesProfileSettings'
import { HermesModelAliasSection } from './HermesModelAliasSection'
import { HermesSkillsHubSection } from './HermesSkillsHubSection'

function elements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Props>(node)) return []
  return [node, ...elements(node.props.children), ...elements(node.props.action), ...elements(node.props.footer)]
}

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise<void>(r => queueMicrotask(r)) }

describe('Flex-wrap card layout classes (MCP, Model Aliases, Skills Hub)', () => {
  beforeEach(() => {
    clearGatewaySettingsCache()
    hermes = { rpc: vi.fn() }
  })

  afterEach(() => {
    clearGatewaySettingsCache()
  })

  it('uses min-w-[200px] flex-1 basis-52 and whitespace-nowrap status labels in MCP rows', async () => {
    saveGatewaySettingsCache('acc-mcp', 'mcpServers', [
      { name: 'filesystem', label: 'Filesystem', enabled: true, description: 'Local FS' }
    ])
    hermes.rpc.mockResolvedValue({ ok: true, data: [{ name: 'filesystem', label: 'Filesystem', enabled: true }] })

    const ui = fixture(() => ProfileCapabilities({ accountId: 'acc-mcp', kind: 'mcp' }))
    const tree = ui.render()
    const li = elements(tree).find(el => el.type === 'li')
    expect(li).toBeDefined()
    const textContainer = elements(li).find(el => el.type === 'div' && typeof el.props.className === 'string' && el.props.className.includes('basis-52'))
    expect(textContainer?.props.className).toContain('min-w-[200px]')
    expect(textContainer?.props.className).toContain('flex-1')
    const statusLabel = elements(li).find(el => el.type === 'label')
    expect(statusLabel?.props.className).toContain('whitespace-nowrap')
    ui.unmount()
  })

  it('uses min-w-[200px] flex-1 basis-52 and whitespace-nowrap badges in Model Alias rows', async () => {
    const alias: HermesModelAliasItem = {
      alias: 'fast',
      source: 'model_aliases',
      provider: 'openai',
      model: 'gpt-4o-mini',
      hasApiKey: true
    }
    hermes.rpc.mockResolvedValue({ ok: true, data: [alias] })

    const ui = fixture(() => HermesModelAliasSection({ accountId: 'acc-alias' }))
    ui.render()
    await flush()
    const tree = ui.render()
    const li = elements(tree).find(el => el.type === 'li')
    expect(li).toBeDefined()
    const textContainer = elements(li).find(el => el.type === 'div' && typeof el.props.className === 'string' && el.props.className.includes('basis-52'))
    expect(textContainer?.props.className).toContain('min-w-[200px]')
    expect(textContainer?.props.className).toContain('flex-1')
    const sourceBadge = elements(li).find(el => el.type === 'span' && el.props.children === 'model_aliases')
    expect(sourceBadge?.props.className).toContain('whitespace-nowrap')
    ui.unmount()
  })

  it('uses min-w-[200px] flex-1 basis-52 and whitespace-nowrap badges in Skills Hub rows', async () => {
    const sourcesView: HermesSkillHubSourcesView = {
      indexAvailable: true,
      sources: [{ id: 'official', label: 'Official', available: true }],
      installed: {},
      featured: [
        {
          name: 'code-review',
          identifier: 'official/code-review',
          source: 'official',
          trustLevel: 'trusted',
          description: 'Review PRs',
          repo: 'official/skills',
          tags: ['review']
        }
      ]
    }
    hermes.rpc.mockResolvedValue({ ok: true, data: sourcesView })

    const ui = fixture(() => HermesSkillsHubSection({ accountId: 'acc-hub', onChanged: vi.fn() }))
    ui.render()
    await flush()
    const tree = ui.render()
    const li = elements(tree).find(el => el.type === 'li')
    expect(li).toBeDefined()
    const textContainer = elements(li).find(el => el.type === 'div' && typeof el.props.className === 'string' && el.props.className.includes('basis-52'))
    expect(textContainer?.props.className).toContain('min-w-[200px]')
    expect(textContainer?.props.className).toContain('flex-1')
    const trustBadge = elements(li).find(el => el.type === 'span' && el.props.children === 'trusted')
    expect(trustBadge?.props.className).toContain('whitespace-nowrap')
    ui.unmount()
  })
})

describe('Auxiliary model reasoningEffort reload sequencing', () => {
  beforeEach(() => {
    clearGatewaySettingsCache()
    hermes = { rpc: vi.fn() }
  })

  afterEach(() => {
    clearGatewaySettingsCache()
  })

  it('awaits listAuxiliaryModels refresh inside reload() before clearing effortDraft', async () => {
    const catalog: HermesModelCatalog = {
      profileModel: 'claude-sonnet-4',
      profileProvider: 'anthropic',
      options: [{ id: 'claude-sonnet-4', provider: 'anthropic' }]
    }
    const baseAux: HermesAuxiliaryModel[] = [
      { task: 'compression', provider: 'anthropic', model: 'claude-sonnet-4' }
    ]
    let currentEffort: 'low' | 'high' = 'low'
    let resolveRichReload!: (v: any) => void
    let richCallCount = 0

    saveGatewaySettingsCache('acc-aux', 'models', catalog)
    saveGatewaySettingsCache('acc-aux', 'auxiliaryModels', baseAux)

    hermes.rpc.mockImplementation((req: any) => {
      if (req.op === 'models') return Promise.resolve({ ok: true, data: catalog })
      if (req.op === 'auxiliaryModels') return Promise.resolve({ ok: true, data: baseAux })
      if (req.op === 'listAuxiliaryModels') {
        richCallCount++
        if (richCallCount === 1) {
          return Promise.resolve({ ok: true, data: [{ ...baseAux[0], reasoningEffort: currentEffort }] })
        }
        return new Promise(resolve => { resolveRichReload = resolve })
      }
      if (req.op === 'setAuxiliaryModel') {
        currentEffort = req.reasoningEffort
        return Promise.resolve({ ok: true, data: { applied: true, provider: 'anthropic', model: 'claude-sonnet-4' } })
      }
      return Promise.resolve({ ok: true, data: [] })
    })

    hermes.listAccounts = vi.fn().mockResolvedValue([
      {
        accountId: 'acc-aux',
        signedIn: true,
        authMode: 'dashboard',
        baseUrl: 'http://127.0.0.1:8080',
        dashboardProfile: 'default',
        displayName: 'Hermes'
      }
    ])
    hermes.onEvent = vi.fn(() => () => {})

    // Render ProfileModels via HermesGatewaySettingsPanel's default 'models' tab
    const panel = fixture(() => HermesGatewaySettingsPanel())
    panel.render()
    await flush()
    const panelTree = panel.render()
    const profileModelsEl = elements(panelTree).find(el => typeof el.type === 'function' && el.type.name === 'ProfileModels')
    expect(profileModelsEl).toBeDefined()

    const pm = fixture(() => (profileModelsEl!.type as any)(profileModelsEl!.props))
    pm.render()
    await flush()
    let pmTree = pm.render()

    const auxSlotEl = elements(pmTree).find(el => typeof el.type === 'function' && el.props.slot?.task === 'compression')
    expect(auxSlotEl).toBeDefined()
    expect(auxSlotEl!.props.slot.reasoningEffort).toBe('low')

    // Invoke reload() on the auxiliary slot and verify it stays pending until listAuxiliaryModels resolves
    let reloadResolved = false
    const reloadPromise = auxSlotEl!.props.reload().then((res: any) => {
      reloadResolved = true
      return res
    })
    await flush()
    expect(richCallCount).toBe(2)
    expect(reloadResolved).toBe(false)

    // Now resolve listAuxiliaryModels with updated reasoningEffort: 'high'
    resolveRichReload({ ok: true, data: [{ ...baseAux[0], reasoningEffort: 'high' }] })
    const reloadedSlot = await reloadPromise
    expect(reloadResolved).toBe(true)
    expect(reloadedSlot?.reasoningEffort).toBe('high')

    pmTree = pm.render()
    const updatedAuxSlotEl = elements(pmTree).find(el => typeof el.type === 'function' && el.props.slot?.task === 'compression')
    expect(updatedAuxSlotEl!.props.slot.reasoningEffort).toBe('high')

    pm.unmount()
    panel.unmount()
  })
})

describe('Gateway settings edits and readback', () => {
  const accountId = 'settings-profile'
  const component = (tree: React.ReactNode, name: string) =>
    elements(tree).find(el => typeof el.type === 'function' && el.type.name === name)!
  const label = (tree: React.ReactNode, name: string) => elements(tree).find(el => el.props['aria-label'] === name)!
  const button = (tree: React.ReactNode, text: string) => elements(tree).find(el => el.props.children === text)!
  const mount = (el: Element) => fixture(() => (el.type as (props: Props) => Element)(el.props))

  beforeEach(() => {
    clearGatewaySettingsCache()
    hermes = {
      rpc: vi.fn(),
      listAccounts: vi.fn().mockResolvedValue([{
        accountId, signedIn: true, authMode: 'dashboard', baseUrl: 'https://example.org',
        dashboardProfile: 'default', displayName: 'Hermes'
      }]),
      onEvent: vi.fn(() => () => {})
    }
  })

  afterEach(() => {
    invalidateHermesLogin([accountId])
    clearGatewaySettingsCache()
  })

  it.each(['high', 'low', undefined])('submits the fresh route and checks reasoning effort readback %s', async readback => {
    const route = { task: 'compression', provider: 'abc', model: 'm2' }
    saveGatewaySettingsCache(accountId, 'auxiliaryModels', [{ ...route, model: 'm1' }])
    let saved = false
    hermes.rpc.mockImplementation(async req => {
      if (req.op === 'models') return { ok: true, data: {
        profileModel: 'm1', profileProvider: 'abc', options: ['m1', 'm2'].map(id => ({ id, provider: 'abc' }))
      } }
      if (req.op === 'listAuxiliaryModels') return { ok: true, data: [{ ...route, reasoningEffort: saved ? readback : 'low' }] }
      if (req.op === 'setAuxiliaryModel') {
        saved = true
        return { ok: true, data: { applied: true, ...route } }
      }
      throw new Error(req.op)
    })
    const panel = fixture(() => HermesGatewaySettingsPanel())
    panel.render()
    await flush()
    const models = mount(component(panel.render(), 'ProfileModels'))
    models.render()
    await flush()
    const slot = () => elements(models.render()).find(el => el.props.slot?.task === route.task)!
    let el = slot()
    const editor = fixture(() => (el.type as (props: Props) => Element)(el.props))
    label(editor.render(), '上下文压缩 推理强度').props.onValueChange('high')
    button(editor.render(), '应用').props.onClick()
    await flush()
    expect(hermes.rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'setAuxiliaryModel', ...route, reasoningEffort: 'high' }))
    el = slot()
    const tree = editor.render()
    expect(label(tree, '上下文压缩 推理强度').props.value).toBe('high')
    expect(elements(tree).some(e => e.props.children === '已从网关重新读取')).toBe(readback === 'high')
    expect(button(tree, '应用').props.disabled).toBe(readback === 'high')
    editor.unmount()
    models.unmount()
    panel.unmount()
  })

  it('keeps the original edit baseline while reflecting approval changes from the menu', async () => {
    const key = 'agent.max_turns'
    const initial = { [key]: 10, 'approvals.mode': 'manual' }
    saveGatewaySettingsCache(accountId, 'profileSettings', initial, Date.now() - 15_000)
    let finish!: () => void
    hermes.rpc.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ ok: true, data: { ...initial, [key]: 20 } })
    })).mockResolvedValueOnce({ ok: false, error: '此设置已在另一处更新' })
    const panel = fixture(() => HermesGatewaySettingsPanel())
    panel.render()
    await flush()
    button(panel.render(), '运行与偏好').props.onClick()
    const config = mount(component(panel.render(), 'ProfileConfig'))
    const form = mount(config.render())
    const number = () => elements(form.render()).find(e => e.props.id === 'hermes-setting-agent.max_turns')!
    expect(number().props.value).toBe(10)
    number().props.onChange({ target: { value: '30', valueAsNumber: 30 } })
    finish()
    await flush()
    expect(number().props.value).toBe(30)
    expect(label(form.render(), '危险命令审批').props.value).toBe('manual')
    primeProfileSettings(accountId, hermesLoginVersion(accountId), { [key]: 20, 'approvals.mode': 'smart' })
    expect(label(form.render(), '危险命令审批').props.value).toBe('smart')
    form.render().props.onSubmit({ preventDefault() {} })
    await flush()
    expect(hermes.rpc).toHaveBeenLastCalledWith(expect.objectContaining({
      op: 'saveProfileSettings', before: { [key]: 10 }, changes: { [key]: 30 }
    }))
    expect(number().props.value).toBe(30)
    form.unmount()
    config.unmount()
    panel.unmount()
  })

  it('finishes a refresh superseded by a filter save and accepts subsequent external MCP rules', async () => {
    const rows = (tool: string) => ({ ok: true, data: [{ name: 'test-mcp', tools: { include: [tool] }, enabled: true }] })
    let release!: () => void
    hermes.rpc.mockResolvedValueOnce(rows('initial'))
      .mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(rows('obsolete')) }))
      .mockResolvedValueOnce(rows('mine')).mockResolvedValueOnce(rows('external'))
    const ui = fixture(() => ProfileCapabilities({ accountId, kind: 'mcp' }))
    ui.render()
    await flush()
    const refresh = () => component(ui.render(), 'Refresh')
    const open = () => {
      button(ui.render(), '工具过滤').props.onClick()
      return component(ui.render(), 'McpToolsFilterDialog').props
    }
    refresh().props.onClick()
    expect(refresh().props.loading).toBe(true)
    const dialog = open()
    dialog.onSaved({ include: ['mine'] })
    dialog.onClose()
    await flush()
    expect(refresh().props.loading).toBe(false)
    release()
    await flush()
    const saved = open()
    expect(saved.initialFilter).toEqual({ include: ['mine'] })
    saved.onClose()
    refresh().props.onClick()
    await flush()
    expect(open().initialFilter).toEqual({ include: ['external'] })
    ui.unmount()
  })

  it('retains the reordered fallback draft when readback returns the previous order', async () => {
    const entries = [{ provider: 'abc', model: 'm1' }, { provider: 'abc', model: 'm2' }]
    hermes.rpc.mockResolvedValueOnce({ ok: true, data: entries })
      .mockResolvedValueOnce({ ok: true, data: { ok: true, entries } })
    const ui = fixture(() => HermesFallbackProvidersSection({ accountId }))
    ui.render()
    await flush()
    label(ui.render(), '上移 m2').props.onClick()
    button(ui.render(), '保存回退链').props.onClick()
    await flush()
    expect(hermes.rpc).toHaveBeenLastCalledWith(expect.objectContaining({ entries: [...entries].reverse() }))
    expect(button(ui.render(), '保存回退链').props.disabled).toBe(false)
    expect(elements(ui.render()).find(e => e.props.role === 'alert')?.props.children).toContain('未确认')
    ui.unmount()
  })

  it('keeps a late model change when editing effort in a reopened panel', async () => {
    let release!: () => void
    const pending = new Promise<void>(resolve => { release = resolve })
    let current = 'm1'
    let effort = 'low'
    const route = { task: 'compression', provider: 'abc' }
    hermes.rpc.mockImplementation(async req => {
      if (req.op === 'models') return { ok: true, data: {
        profileModel: 'm1', profileProvider: 'abc', options: ['m1', 'm2'].map(id => ({ id, provider: 'abc' }))
      } }
      if (req.op === 'listAuxiliaryModels') return { ok: true, data: [{ ...route, model: current, reasoningEffort: effort }] }
      if (req.op === 'saveProfileModel') {
        await pending
        current = req.selection.model
      } else if (req.op === 'setAuxiliaryModel') {
        current = req.model
        effort = req.reasoningEffort
      } else throw new Error(req.op)
      return { ok: true, data: { applied: true, ...route, model: current } }
    })
    const panel = fixture(() => HermesGatewaySettingsPanel())
    panel.render()
    await flush()
    const open = async () => {
      const models = mount(component(panel.render(), 'ProfileModels'))
      models.render()
      await flush()
      const slot = () => elements(models.render()).find(el => el.props.slot?.task === route.task)!
      let el = slot()
      const editor = fixture(() => (el.type as (props: Props) => Element)(el.props))
      return {
        render() { el = slot(); return editor.render() },
        unmount() { editor.unmount(); models.unmount() }
      }
    }
    const first = await open()
    component(first.render(), 'HermesModelPicker').props.onPick({ id: 'm2', provider: 'abc' })
    button(first.render(), '应用').props.onClick()
    expect(hermes.rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'saveProfileModel' }))
    first.unmount()

    const next = await open()
    label(next.render(), '上下文压缩 推理强度').props.onValueChange('high')
    expect(button(next.render(), '正在保存…').props.disabled).toBe(true)
    release()
    await flush()
    expect(current).toBe('m2')
    expect(button(next.render(), '应用').props.disabled).toBe(false)
    button(next.render(), '应用').props.onClick()
    await flush()
    expect(hermes.rpc).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'setAuxiliaryModel' }))
    expect(component(next.render(), 'HermesModelPicker').props.selected.id).toBe('m2')
    expect(label(next.render(), '上下文压缩 推理强度').props.value).toBe('high')
    expect(component(next.render(), 'ErrorLine').props.children).toContain('请核对模型')
    button(next.render(), '应用').props.onClick()
    await flush()
    expect(hermes.rpc).toHaveBeenCalledWith(expect.objectContaining({ op: 'setAuxiliaryModel', model: 'm2', reasoningEffort: 'high' }))
    expect(button(next.render(), '应用').props.disabled).toBe(true)
    next.unmount()
    panel.unmount()
  })
})
