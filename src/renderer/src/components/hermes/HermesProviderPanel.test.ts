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

vi.mock('./HermesProviderOAuthSection', () => ({
  HermesProviderOAuthSection: () => null,
  safeExternalUrl: (u?: string) => u
}))

import { HermesProviderPanel } from './HermesProviderPanel'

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

describe('HermesProviderPanel trimming and EndpointDialog test-connection race', () => {
  beforeEach(() => {
    hermes = { rpc: vi.fn() }
    hermes.rpc.mockImplementation(async (req: any) => {
      if (req.op === 'listProviderEnv') return { ok: true, data: [] }
      if (req.op === 'listCredentialPools') return { ok: true, data: [] }
      if (req.op === 'listCustomEndpoints') return { ok: true, data: [] }
      if (req.op === 'validateProviderCredential') return { ok: true, data: { ok: true, reachable: true } }
      return { ok: true, data: {} }
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('trims values sent to setProviderEnv, saveCustomEndpoint, and addPoolCredential', async () => {
    const panel = fixture(() => HermesProviderPanel({ accountId: 'acc-1' }))
    panel.render()
    await flush()
    let tree = panel.render()

    // 1. CredentialDialog -> setProviderEnv
    elements(tree).find(el => text(el.props.children).includes('添加凭据') && el.props.onClick)!.props.onClick()
    tree = panel.render()
    const credDialogEl = elements(tree).find(el => typeof el.type === 'function' && el.type.name === 'CredentialDialog')
    expect(credDialogEl).toBeDefined()
    const credDialog = fixture(() => (credDialogEl!.type as any)(credDialogEl!.props))
    let cdTree = credDialog.render()
    const cdInputs = elements(cdTree).filter(el => el.type === 'input')
    cdInputs[0]!.props.onChange({ target: { value: '  OPENAI_API_KEY  ' } })
    cdInputs[1]!.props.onChange({ target: { value: '  sk-secret-123  ' } })
    cdTree = credDialog.render()
    const cdSubmit = elements(cdTree).find(el => typeof el.props.submit === 'function')!.props.submit
    await cdSubmit()
    expect(hermes.rpc).toHaveBeenCalledWith({
      accountId: 'acc-1',
      op: 'setProviderEnv',
      key: 'OPENAI_API_KEY',
      value: 'sk-secret-123'
    })
    credDialog.unmount()

    // 2. EndpointDialog -> saveCustomEndpoint
    elements(tree).find(el => text(el.props.children).includes('新增端点') && el.props.onClick)!.props.onClick()
    tree = panel.render()
    const epDialogEl = elements(tree).find(el => typeof el.type === 'function' && el.type.name === 'EndpointDialog')
    expect(epDialogEl).toBeDefined()
    const epDialog = fixture(() => (epDialogEl!.type as any)(epDialogEl!.props))
    let epTree = epDialog.render()
    const epInputs = elements(epTree).filter(el => el.type === 'input' && el.props.type !== 'checkbox')
    epInputs[0]!.props.onChange({ target: { value: '  My Proxy  ' } })
    epInputs[1]!.props.onChange({ target: { value: '  https://api.example.com/v1  ' } })
    epInputs[2]!.props.onChange({ target: { value: '  gpt-4o-mini  ' } })
    epInputs[3]!.props.onChange({ target: { value: '  sk-ep-key  ' } })
    epTree = epDialog.render()
    await elements(epTree).find(el => typeof el.props.submit === 'function')!.props.submit()
    expect(hermes.rpc).toHaveBeenCalledWith(expect.objectContaining({
      accountId: 'acc-1',
      op: 'saveCustomEndpoint',
      endpoint: expect.objectContaining({
        name: 'My Proxy',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'sk-ep-key'
      })
    }))
    epDialog.unmount()

    // 3. CredentialPoolDialog -> addPoolCredential
    elements(tree).find(el => text(el.props.children).includes('添加池凭据') && el.props.onClick)!.props.onClick()
    tree = panel.render()
    const poolDialogEl = elements(tree).find(el => typeof el.type === 'function' && el.type.name === 'CredentialPoolDialog')
    expect(poolDialogEl).toBeDefined()
    const poolDialog = fixture(() => (poolDialogEl!.type as any)(poolDialogEl!.props))
    let pdTree = poolDialog.render()
    const pdInputs = elements(pdTree).filter(el => el.type === 'input')
    pdInputs[0]!.props.onChange({ target: { value: '  openrouter  ' } })
    pdInputs[1]!.props.onChange({ target: { value: '  backup key  ' } })
    pdInputs[2]!.props.onChange({ target: { value: '  sk-pool-999  ' } })
    pdTree = poolDialog.render()
    await elements(pdTree).find(el => typeof el.props.submit === 'function')!.props.submit()
    expect(hermes.rpc).toHaveBeenCalledWith({
      accountId: 'acc-1',
      op: 'addPoolCredential',
      provider: 'openrouter',
      label: 'backup key',
      apiKey: 'sk-pool-999'
    })
    poolDialog.unmount()
    panel.unmount()
  })

  it('ignores stale validateCustomEndpoint replies after editing fields or starting a newer test', async () => {
    let resolveFirst!: (v: any) => void
    let resolveSecond!: (v: any) => void
    let validateCalls = 0
    hermes.rpc.mockImplementation((req: any) => {
      if (req.op === 'listProviderEnv') return Promise.resolve({ ok: true, data: [] })
      if (req.op === 'listCredentialPools') return Promise.resolve({ ok: true, data: [] })
      if (req.op === 'listCustomEndpoints') return Promise.resolve({ ok: true, data: [] })
      if (req.op === 'validateCustomEndpoint') {
        validateCalls++
        if (validateCalls === 1) return new Promise(resolve => { resolveFirst = resolve })
        return new Promise(resolve => { resolveSecond = resolve })
      }
      return Promise.resolve({ ok: true, data: {} })
    })

    const panel = fixture(() => HermesProviderPanel({ accountId: 'acc-1' }))
    panel.render()
    await flush()
    let tree = panel.render()
    elements(tree).find(el => text(el.props.children).includes('新增端点') && el.props.onClick)!.props.onClick()
    tree = panel.render()
    const epDialogEl = elements(tree).find(el => typeof el.type === 'function' && el.type.name === 'EndpointDialog')
    const epDialog = fixture(() => (epDialogEl!.type as any)(epDialogEl!.props))
    let epTree = epDialog.render()
    const getInputs = (t: React.ReactNode) => elements(t).filter(el => el.type === 'input' && el.props.type !== 'checkbox')
    const getTestBtn = (t: React.ReactNode) => elements(t).find(el => text(el.props.children).includes('测试连接') && el.props.onClick)

    // Enter first URL and start test #1
    getInputs(epTree)[1]!.props.onChange({ target: { value: 'https://stale.example.com/v1' } })
    epTree = epDialog.render()
    getTestBtn(epTree)!.props.onClick()
    epTree = epDialog.render()

    // Edit Base URL while test #1 is in flight -> invalidates test #1 and unlocks button
    getInputs(epTree)[1]!.props.onChange({ target: { value: 'https://fresh.example.com/v1' } })
    epTree = epDialog.render()

    // Start test #2
    getTestBtn(epTree)!.props.onClick()
    epTree = epDialog.render()

    // Test #1 resolves late with failure -> must be ignored
    resolveFirst({ ok: true, data: { ok: false, reachable: false, models: [], message: '旧端点不可达' } })
    await flush()
    epTree = epDialog.render()
    expect(text(epTree)).not.toContain('旧端点不可达')

    // Test #2 resolves with success -> applied cleanly
    resolveSecond({ ok: true, data: { ok: true, reachable: true, models: ['m1', 'm2'] } })
    await flush()
    epTree = epDialog.render()
    expect(text(epTree)).toContain('连接成功 · 发现 2 个模型')

    epDialog.unmount()
    panel.unmount()
  })

  it('surfaces soft { ok: false } from deletePoolCredential as an error instead of success (R4-Contract-4)', async () => {
    hermes.rpc.mockImplementation(async (req: any) => {
      if (req.op === 'listProviderEnv') return { ok: true, data: [] }
      if (req.op === 'listCredentialPools') {
        return {
          ok: true,
          data: [{
            provider: 'openai',
            entries: [{ id: 'e1', index: 1, label: 'Key 1', authType: 'api_key' }]
          }]
        }
      }
      if (req.op === 'listCustomEndpoints') return { ok: true, data: [] }
      if (req.op === 'deletePoolCredential') {
        return { ok: true, data: { ok: false, error: '凭据正被占用，无法删除', provider: 'openai', count: 1, cleaned: [], hints: [] } }
      }
      return { ok: true, data: {} }
    })

    const panel = fixture(() => HermesProviderPanel({ accountId: 'acc-1' }))
    panel.render()
    await flush()
    let tree = panel.render()

    const deleteBtn = elements(tree).find(el => text(el.props.children).trim() === '删除' && el.props.onClick)
    expect(deleteBtn).toBeDefined()
    deleteBtn!.props.onClick()
    tree = panel.render()

    const confirmDialog = elements(tree).find(el => el.props.title === '删除池凭据' && typeof el.props.submit === 'function')
    expect(confirmDialog).toBeDefined()
    await expect(confirmDialog!.props.submit()).rejects.toThrow('凭据正被占用，无法删除')

    tree = panel.render()
    expect(text(tree)).not.toContain('已删除')
    panel.unmount()
  })
})
