import * as React from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { HermesProviderPanel } from './HermesProviderPanel'
import { HermesProviderOAuthSection, safeExternalUrl } from './HermesProviderOAuthSection'
import { HermesMcpOAuthSection } from './HermesMcpOAuthSection'
import { HermesMcpOAuthDialog } from './HermesMcpOAuthDialog'
import { HermesMcpCatalogSection } from './HermesMcpCatalogSection'
import { McpEditor } from './HermesCapabilityEditors'
import { GatewayFormDialog } from './HermesGatewayFormDialog'
import { Dialog } from '@/components/ui/Dialog'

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
  vi.useFakeTimers()
  vi.stubGlobal('React', React)
  hermes = { rpc: vi.fn() }
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it('validates provider env credentials: blocks reachable error, falls back on unreachable, and saves on valid', async () => {
  hermes.rpc.mockImplementation(async ({ op, value }) => {
    if (op === 'listProviderEnv') return { ok: true, data: [{ key: 'OPENAI_API_KEY', label: 'OpenAI', configured: false }] }
    if (op === 'listCredentialPools') return { ok: true, data: [] }
    if (op === 'listCustomEndpoints') return { ok: true, data: [] }
    if (op === 'listProviderOAuth') return { ok: true, data: [] }
    if (op === 'validateProviderCredential') {
      if (value === 'bad-key') return { ok: true, data: { ok: false, reachable: true, message: 'API Key 无效 (401)' } }
      if (value === 'offline-key') return { ok: true, data: { ok: false, reachable: false, message: '无法连接认证服务' } }
      return { ok: true, data: { ok: true, reachable: true, message: 'OK' } }
    }
    if (op === 'setProviderEnv') return { ok: true, data: { ok: true } }
    return { ok: true, data: [] }
  })

  const panel = fixture(() => HermesProviderPanel({ accountId: 'acc-1' }))
  panel.render()
  await flush()

  button(panel.render(), '设置').onClick()
  const credEl = elements(panel.render()).find(el => el.props.entry?.key === 'OPENAI_API_KEY')!
  const modal = mountFormDialog(credEl)

  let tree = modal.render()
  const input = () => control(modal.render(), el => el.type === 'input' && el.props.type === 'password')
  input().props.onChange({ target: { value: 'bad-key' } })
  tree = modal.render()

  // Reachable failure blocks save and preserves user input
  await control(tree, el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()
  tree = modal.render()
  expect(text(tree)).toContain('API Key 无效 (401)')
  expect(input().props.value).toBe('bad-key')
  expect(hermes.rpc).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'setProviderEnv' }))

  // Editing input resets validation error
  input().props.onChange({ target: { value: 'offline-key' } })
  tree = modal.render()
  expect(text(tree)).not.toContain('API Key 无效 (401)')

  // Unreachable warning does not save on first click, shows "仍然保存"
  await control(tree, el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()
  tree = modal.render()
  expect(text(tree)).toContain('无法连接认证服务')
  expect(button(tree, '仍然保存')).toBeTruthy()
  expect(hermes.rpc).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'setProviderEnv' }))

  // Second click bypasses validation and persists
  await control(tree, el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()
  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'setProviderEnv',
    key: 'OPENAI_API_KEY',
    value: 'offline-key'
  })
  expect(elements(panel.render()).some(el => el.props.entry?.key === 'OPENAI_API_KEY')).toBe(false)
  modal.unmount()

  // Valid key saves immediately after validateProviderCredential returns ok: true
  button(panel.render(), '设置').onClick()
  const validEl = elements(panel.render()).find(el => el.props.entry?.key === 'OPENAI_API_KEY')!
  const validModal = mountFormDialog(validEl)
  const validInput = control(validModal.render(), el => el.type === 'input' && el.props.type === 'password')
  validInput.props.onChange({ target: { value: 'good-key' } })
  await control(validModal.render(), el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()
  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'setProviderEnv',
    key: 'OPENAI_API_KEY',
    value: 'good-key'
  })
  validModal.unmount()
  panel.unmount()
})

it('validates EndpointDialog with OPENAI_BASE_URL, uses resolvedBaseUrl on success, and supports unreachable bypass', async () => {
  hermes.rpc.mockImplementation(async ({ op, value }) => {
    if (op === 'listProviderEnv') return { ok: true, data: [] }
    if (op === 'listCredentialPools') return { ok: true, data: [] }
    if (op === 'listCustomEndpoints') return { ok: true, data: [] }
    if (op === 'listProviderOAuth') return { ok: true, data: [] }
    if (op === 'validateProviderCredential') {
      if (value === 'https://bad.test') return { ok: true, data: { ok: false, reachable: true, message: '鉴权失败' } }
      return {
        ok: true,
        data: {
          ok: true,
          reachable: true,
          message: 'OK',
          resolvedBaseUrl: 'https://good.test/v1',
          models: ['gpt-4o']
        }
      }
    }
    if (op === 'saveCustomEndpoint') return { ok: true, data: { ok: true } }
    return { ok: true, data: [] }
  })

  const panel = fixture(() => HermesProviderPanel({ accountId: 'acc-1' }))
  panel.render()
  await flush()

  button(panel.render(), '新增端点').onClick()
  const endpointEl = elements(panel.render()).find(el => typeof el.type === 'function' && el.type.name === 'EndpointDialog')!
  const modal = mountFormDialog(endpointEl)
  const inputs = (tree: Element) => elements(tree).filter(el => el.type === 'input')

  let tree = modal.render()
  const [nameInput, urlInput, modelInput, keyInput] = inputs(tree)
  nameInput!.props.onChange({ target: { value: 'MyProxy' } })
  urlInput!.props.onChange({ target: { value: 'https://bad.test' } })
  modelInput!.props.onChange({ target: { value: 'gpt-4o' } })
  keyInput!.props.onChange({ target: { value: 'secret-tok' } })
  tree = modal.render()

  await control(tree, el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()
  tree = modal.render()
  expect(text(tree)).toContain('鉴权失败')
  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'validateProviderCredential',
    key: 'OPENAI_BASE_URL',
    value: 'https://bad.test',
    apiKey: 'secret-tok'
  })
  expect(hermes.rpc).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'saveCustomEndpoint' }))

  // Edit URL and clear apiKey (should omit apiKey from validate call)
  inputs(tree)[1]!.props.onChange({ target: { value: 'https://good.test' } })
  inputs(tree)[3]!.props.onChange({ target: { value: '' } })
  tree = modal.render()
  await control(tree, el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()

  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'validateProviderCredential',
    key: 'OPENAI_BASE_URL',
    value: 'https://good.test'
  })
  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'saveCustomEndpoint',
    endpoint: expect.objectContaining({
      name: 'MyProxy',
      baseUrl: 'https://good.test/v1',
      model: 'gpt-4o'
    })
  })
  modal.unmount()
  panel.unmount()
})

it('deletes pool entries with 1-based index after confirmation and shows cleaned/hints notice', async () => {
  hermes.rpc.mockImplementation(async ({ op }) => {
    if (op === 'listProviderEnv') return { ok: true, data: [] }
    if (op === 'listCredentialPools') {
      return {
        ok: true,
        data: [{
          provider: 'openai',
          entries: [
            { index: 1, id: 'pool-1', label: '主 Key', authType: 'api_key', requestCount: 4 },
            { index: 2, id: 'pool-2', label: '备用 Key', authType: 'api_key' }
          ]
        }]
      }
    }
    if (op === 'listCustomEndpoints') return { ok: true, data: [] }
    if (op === 'listProviderOAuth') return { ok: true, data: [] }
    if (op === 'deletePoolCredential') {
      return {
        ok: true,
        data: {
          ok: true,
          provider: 'openai',
          count: 1,
          cleaned: ['~/.hermes/auth.json'],
          hints: ['已保留主凭据']
        }
      }
    }
    return { ok: true, data: [] }
  })

  const panel = fixture(() => HermesProviderPanel({ accountId: 'acc-1' }))
  panel.render()
  await flush()

  const deleteButtons = elements(panel.render()).filter(el => text(el.props.children).trim() === '删除' && el.props.variant === 'danger')
  expect(deleteButtons).toHaveLength(2)
  deleteButtons[1]!.props.onClick()

  const confirmDialog = elements(panel.render()).find(el => el.type === GatewayFormDialog && el.props.title === '删除池凭据')!
  expect(confirmDialog.props.danger).toBe(true)

  const mountedConfirm = mountElement(confirmDialog)
  const confirmTree = mountedConfirm.render()
  const confirmButtons = elements(confirmTree).filter(el => el.props.size === 'sm')
  expect(text(confirmButtons[0]!.props.children).trim()).toBe('取消')
  await control(confirmTree, el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()

  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'deletePoolCredential',
    provider: 'openai',
    index: 2
  })
  const updatedText = text(panel.render())
  expect(updatedText).toContain('~/.hermes/auth.json')
  expect(updatedText).toContain('已保留主凭据')
  mountedConfirm.unmount()
  panel.unmount()
})

it('handles Provider OAuth device_code login, copy, safe URLs, Nous handoff, and cancel-on-close', async () => {
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })

  const providers = [{
    id: 'nous',
    name: 'Nous Research',
    flow: 'device_code',
    cliCommand: 'hermes auth nous',
    docsUrl: 'https://docs.nous.test/oauth',
    disconnectHint: null,
    disconnectCommand: null,
    disconnectable: true,
    status: { loggedIn: false }
  }]

  let pollCount = 0
  hermes.rpc.mockImplementation(async ({ op }) => {
    if (op === 'listProviderOAuth') return { ok: true, data: providers }
    if (op === 'startProviderOAuth') {
      return {
        ok: true,
        data: {
          sessionId: 'sess-nous-1',
          flow: 'device_code',
          userCode: 'ABCD-1234',
          verificationUrl: 'https://auth.nous.test/device',
          expiresIn: 300,
          pollInterval: 1
        }
      }
    }
    if (op === 'pollProviderOAuth') {
      pollCount++
      if (pollCount === 1) {
        return { ok: true, data: { sessionId: 'sess-nous-1', status: 'pending', retryAfter: 2 } }
      }
      return { ok: true, data: { sessionId: 'sess-nous-1', status: 'approved', accountEmail: 'tao@nous.test' } }
    }
    if (op === 'pollNousOAuthHandoff') return { ok: true, data: { status: 'synced' } }
    if (op === 'cancelProviderOAuthSession') return { ok: true, data: { ok: true } }
    return { ok: true, data: {} }
  })

  const onChanged = vi.fn()
  const section = fixture(() => HermesProviderOAuthSection({ accountId: 'acc-1', onChanged }))
  section.render()
  await flush()

  button(section.render(), '登录').onClick()
  const dialogEl = elements(section.render()).find(el => typeof el.type === 'function' && el.type.name === 'ProviderOAuthDialog')!
  const dialog = mountElement(dialogEl)
  dialog.render()
  await flush()

  let dialogTree = dialog.render()
  expect(text(dialogTree)).toContain('ABCD-1234')
  const links = elements(dialogTree).filter(el => el.type === 'a')
  expect(links.map(l => l.props.href)).toEqual(['https://auth.nous.test/device'])

  await button(dialogTree, '复制授权码').onClick()
  expect(writeText).toHaveBeenCalledWith('ABCD-1234')
  expect(text(dialog.render())).toContain('已复制')

  // First poll at 1000ms returns pending with retryAfter=2
  await vi.advanceTimersByTimeAsync(1000)
  await flush()
  expect(pollCount).toBe(1)

  // Second poll waits retryAfter (2000ms) and approves
  await vi.advanceTimersByTimeAsync(2000)
  await flush()
  dialogTree = dialog.render()
  expect(pollCount).toBe(2)
  expect(text(dialogTree)).toContain('tao@nous.test')
  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'pollProviderOAuth',
    providerId: 'nous',
    sessionId: 'sess-nous-1',
    waitSeconds: 25
  })
  expect(hermes.rpc).toHaveBeenCalledWith({ accountId: 'acc-1', op: 'pollNousOAuthHandoff', waitSeconds: 0 })
  expect(onChanged).toHaveBeenCalledTimes(1)
  dialog.unmount()

  // Re-open and close while pending -> cancels session and stops polling
  pollCount = 0
  hermes.rpc.mockImplementation(async ({ op }) => {
    if (op === 'listProviderOAuth') return { ok: true, data: providers }
    if (op === 'startProviderOAuth') {
      return {
        ok: true,
        data: {
          sessionId: 'sess-cancel-1',
          flow: 'device_code',
          userCode: 'WXYZ-9999',
          verificationUrl: 'javascript:alert(1)',
          expiresIn: 300,
          pollInterval: 2
        }
      }
    }
    if (op === 'cancelProviderOAuthSession') return { ok: true, data: { ok: true } }
    return { ok: true, data: {} }
  })

  const pendingDialog = mountElement(dialogEl)
  pendingDialog.render()
  await flush()
  // Unsafe javascript: URL must NOT be rendered as an anchor
  expect(elements(pendingDialog.render()).some(el => el.type === 'a')).toBe(false)
  control(pendingDialog.render(), el => el.type === Dialog).props.onOpenChange(false)
  await flush()
  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'cancelProviderOAuthSession',
    sessionId: 'sess-cancel-1'
  })
  await vi.advanceTimersByTimeAsync(5000)
  expect(hermes.rpc).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'pollProviderOAuth', sessionId: 'sess-cancel-1' }))
  pendingDialog.unmount()
  section.unmount()
})

it('supports PKCE code submission, external CLI display, and disconnect rules', async () => {
  const providers = [
    {
      id: 'anthropic-pkce',
      name: 'PKCE Provider',
      flow: 'pkce',
      cliCommand: '',
      docsUrl: 'https://docs.pkce.test',
      disconnectHint: null,
      disconnectCommand: null,
      disconnectable: true,
      splitSignOut: true,
      signOutLabel: '退出账号',
      status: { loggedIn: true, sourceLabel: 'Profile', tokenPreview: 'tok_***123', accountTier: 'Pro' }
    },
    {
      id: 'cli-only',
      name: 'CLI Provider',
      flow: 'external',
      cliCommand: 'hermes auth cli-only',
      docsUrl: 'javascript:evil()',
      disconnectHint: '继承自环境变量，请在终端断开',
      disconnectCommand: 'hermes auth cli-only --logout',
      disconnectable: false,
      status: { loggedIn: true, inherited: true, freeTier: true }
    }
  ]

  hermes.rpc.mockImplementation(async ({ op }) => {
    if (op === 'listProviderOAuth') return { ok: true, data: providers }
    if (op === 'startProviderOAuth') {
      return {
        ok: true,
        data: {
          sessionId: 'pkce-1',
          flow: 'pkce',
          authUrl: 'https://auth.pkce.test/authorize',
          expiresIn: 300,
          pollInterval: 5
        }
      }
    }
    if (op === 'submitProviderOAuth') return { ok: true, data: { ok: true, status: 'approved', accountEmail: 'pkce@test' } }
    if (op === 'disconnectProviderOAuth') return { ok: true, data: { ok: true, provider: 'anthropic-pkce', mode: 'sign_out' } }
    return { ok: true, data: {} }
  })

  const onChanged = vi.fn()
  const section = fixture(() => HermesProviderOAuthSection({ accountId: 'acc-1', onChanged }))
  section.render()
  await flush()

  const tree = section.render()
  expect(text(tree)).toContain('tok_***123')
  expect(text(tree)).toContain('hermes auth cli-only')
  expect(text(tree)).toContain('继承自全局配置')
  expect(text(tree)).toContain('继承自环境变量，请在终端断开')
  // Unsafe docsUrl for cli-only is filtered out
  const anchors = elements(tree).filter(el => el.type === 'a')
  expect(anchors.map(a => a.props.href)).toEqual(['https://docs.pkce.test/'])

  // Sign out via splitSignOut
  button(tree, '退出账号').onClick()
  const disconnectModal = elements(section.render()).find(el => el.type === GatewayFormDialog)!
  const mountedDisconnect = mountElement(disconnectModal)
  await control(mountedDisconnect.render(), el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()
  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'disconnectProviderOAuth',
    providerId: 'anthropic-pkce',
    mode: 'sign_out'
  })
  mountedDisconnect.unmount()

  // PKCE login + submit code
  button(section.render(), '重新登录').onClick()
  const pkceDialogEl = elements(section.render()).find(el => typeof el.type === 'function' && el.type.name === 'ProviderOAuthDialog')!
  const pkceDialog = mountElement(pkceDialogEl)
  pkceDialog.render()
  await flush()

  let pkceTree = pkceDialog.render()
  expect(control(pkceTree, el => el.type === 'a').props.href).toBe('https://auth.pkce.test/authorize')
  control(pkceTree, el => el.type === 'input').props.onChange({ target: { value: 'http://localhost/cb?code=xyz' } })
  pkceTree = pkceDialog.render()
  await control(pkceTree, el => el.type === 'form').props.onSubmit({ preventDefault: vi.fn() })
  await flush()
  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'submitProviderOAuth',
    providerId: 'anthropic-pkce',
    sessionId: 'pkce-1',
    code: 'http://localhost/cb?code=xyz'
  })
  expect(text(pkceDialog.render())).toContain('pkce@test')
  pkceDialog.unmount()
  section.unmount()
})

it('strictly filters MCP OAuth servers and runs MCP OAuth dialog poll/cancel/retry lifecycle', async () => {
  hermes.rpc.mockImplementation(async ({ op }) => {
    if (op === 'mcpServers') {
      return {
        ok: true,
        data: [
          { name: 'linear-oauth', auth: 'oauth', url: 'https://mcp.linear.app/sse', enabled: true },
          { name: 'stdio-oauth', auth: 'oauth', command: 'npx', enabled: true },
          { name: 'bearer-http', auth: 'header', url: 'https://api.example.com/mcp', enabled: true },
          { name: 'public-http', auth: 'none', url: 'https://pub.example.com/mcp', enabled: true },
          { name: 'plugin-oauth', auth: 'oauth', url: 'https://plug.example.com/mcp', plugin: 'my-plugin', enabled: true }
        ]
      }
    }
    return { ok: true, data: {} }
  })

  const section = fixture(() => HermesMcpOAuthSection({ accountId: 'acc-1' }))
  section.render()
  await flush()

  const sectionText = text(section.render())
  expect(sectionText).toContain('linear-oauth')
  expect(sectionText).not.toContain('stdio-oauth')
  expect(sectionText).not.toContain('bearer-http')
  expect(sectionText).not.toContain('public-http')
  expect(sectionText).not.toContain('plugin-oauth')
  section.unmount()

  // Dialog lifecycle: start -> error -> retry -> pending -> poll approved
  let startCount = 0
  let pollCount = 0
  hermes.rpc.mockImplementation(async ({ op }) => {
    if (op === 'startMcpOAuth') {
      startCount++
      return {
        ok: true,
        data: {
          ok: true,
          sessionId: `mcp-sess-${startCount}`,
          authUrl: startCount === 1 ? 'javascript:bad()' : 'https://oauth.linear.app/authorize',
          flow: 'pkce',
          status: 'pending'
        }
      }
    }
    if (op === 'pollMcpOAuth') {
      pollCount++
      if (startCount === 1) {
        return { ok: true, data: { ok: false, sessionId: 'mcp-sess-1', status: 'error', errorMessage: '授权拒绝' } }
      }
      return {
        ok: true,
        data: {
          ok: true,
          sessionId: 'mcp-sess-2',
          status: 'approved',
          tools: [{ name: 'linear_search', description: 'Search issues' }]
        }
      }
    }
    if (op === 'cancelMcpOAuth') return { ok: true, data: { ok: true } }
    return { ok: true, data: {} }
  })

  const onAuthorized = vi.fn()
  const onClose = vi.fn()
  const dialog = fixture(() => HermesMcpOAuthDialog({
    accountId: 'acc-1',
    serverName: 'linear-oauth',
    onClose,
    onAuthorized
  }))
  dialog.render()
  await flush()
  // Unsafe authUrl not rendered
  expect(elements(dialog.render()).some(el => el.type === 'a')).toBe(false)

  await vi.advanceTimersByTimeAsync(1500)
  await flush()
  expect(pollCount).toBe(1)
  expect(text(dialog.render())).toContain('授权拒绝')

  // Retry starts a new session
  button(dialog.render(), '重试').onClick()
  dialog.render()
  await flush()
  expect(startCount).toBe(2)
  expect(control(dialog.render(), el => el.type === 'a').props.href).toBe('https://oauth.linear.app/authorize')

  await vi.advanceTimersByTimeAsync(1500)
  await flush()
  expect(text(dialog.render())).toContain('linear_search')
  expect(onAuthorized).toHaveBeenCalledTimes(1)
  dialog.unmount()

  // Closing while pending sends cancelMcpOAuth and stops polling
  hermes.rpc.mockImplementation(async ({ op }) => {
    if (op === 'startMcpOAuth') {
      return { ok: true, data: { ok: true, sessionId: 'mcp-cancel', authUrl: 'https://oauth.linear.app/a', flow: 'pkce', status: 'pending' } }
    }
    if (op === 'cancelMcpOAuth') return { ok: true, data: { ok: true } }
    return { ok: true, data: {} }
  })
  const cancelDialog = fixture(() => HermesMcpOAuthDialog({ accountId: 'acc-1', serverName: 'linear-oauth', onClose }))
  cancelDialog.render()
  await flush()
  control(cancelDialog.render(), el => el.type === Dialog).props.onOpenChange(false)
  await flush()
  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'cancelMcpOAuth',
    name: 'linear-oauth',
    sessionId: 'mcp-cancel'
  })
  await vi.advanceTimersByTimeAsync(3000)
  expect(hermes.rpc).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'pollMcpOAuth', sessionId: 'mcp-cancel' }))
  cancelDialog.unmount()
})

it('notifies onAddedOAuth in McpEditor and offers immediate OAuth after synchronous catalog OAuth install', async () => {
  hermes.rpc.mockResolvedValue({ ok: true, data: { ok: true } })
  const onSaved = vi.fn()
  const onAddedOAuth = vi.fn()
  const onClose = vi.fn()

  const editor = fixture(() => McpEditor({ accountId: 'acc-1', onClose, onSaved, onAddedOAuth }))
  let tree = editor.render()
  control(tree, el => el.type === 'input' && el.props.required && !el.props.type).props.onChange({ target: { value: 'linear' } })
  control(tree, el => el.type === 'input' && el.props.type === 'url').props.onChange({ target: { value: 'https://mcp.linear.app/sse' } })
  control(tree, el => el.props['aria-label'] === '认证方式').props.onValueChange('oauth')
  tree = editor.render()

  const formDialog = control(tree, el => el.type === GatewayFormDialog)
  await formDialog.props.submit()
  expect(hermes.rpc).toHaveBeenCalledWith({
    accountId: 'acc-1',
    op: 'addMcpServer',
    server: { name: 'linear', url: 'https://mcp.linear.app/sse', auth: 'oauth' }
  })
  expect(onSaved).toHaveBeenCalledTimes(1)
  expect(onAddedOAuth).toHaveBeenCalledExactlyOnceWith('linear')
  editor.unmount()

  // HermesMcpCatalogSection no longer polls deprecated 410 /api/mcp/catalog routes; it only mounts MCP OAuth
  hermes.rpc.mockImplementation(async ({ op }) => {
    if (op === 'mcpServers') return { ok: true, data: [] }
    return { ok: true, data: {} }
  })

  const catalog = fixture(() => HermesMcpCatalogSection({ accountId: 'acc-1', onInstalled: vi.fn() }))
  catalog.render()
  await flush()

  expect(hermes.rpc).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'listMcpCatalog' }))
  expect(hermes.rpc).not.toHaveBeenCalledWith(expect.objectContaining({ op: 'installMcpCatalogEntry' }))

  // safeExternalUrl blocks userinfo @ spoofing, whitespace, and >2048 lengths
  expect(safeExternalUrl('https://trusted.com@evil.com/path')).toBeUndefined()
  expect(safeExternalUrl('https://example.com/a\nb')).toBeUndefined()
  catalog.unmount()
})
