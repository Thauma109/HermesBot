import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesProviderOAuthItem } from '@shared/ipc'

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

import { HermesProviderOAuthSection } from './HermesProviderOAuthSection'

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

const pkceProvider: HermesProviderOAuthItem = {
  id: 'openai-codex',
  name: 'OpenAI Codex',
  flow: 'pkce',
  cliCommand: 'hermes auth login openai-codex',
  docsUrl: 'https://example.com/docs',
  disconnectable: true,
  disconnectHint: '',
  disconnectCommand: '',
  status: { loggedIn: false }
}

describe('HermesProviderOAuthSection PKCE submit status handling', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    hermes = { rpc: vi.fn() }
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('treats non-pending non-approved PKCE submit statuses (e.g. denied/expired) as error instead of approved', async () => {
    const onChanged = vi.fn()
    hermes.rpc.mockImplementation(async (req: any) => {
      if (req.op === 'listProviderOAuth') return { ok: true, data: [pkceProvider] }
      if (req.op === 'startProviderOAuth') {
        return { ok: true, data: { sessionId: 'oauth-1', flow: 'pkce', authUrl: 'https://example.com/auth', pollInterval: 60 } }
      }
      if (req.op === 'submitProviderOAuth') {
        return { ok: true, data: { ok: true, status: 'denied', message: '用户拒绝了授权' } }
      }
      return { ok: true, data: {} }
    })

    const section = fixture(() => HermesProviderOAuthSection({ accountId: 'acc-1', onChanged }))
    section.render()
    await flush()
    let sectionTree = section.render()

    // Click login button to open OAuthLoginDialog
    const loginBtn = elements(sectionTree).find(el => text(el.props.children).trim() === '登录' && el.props.onClick)
    expect(loginBtn).toBeDefined()
    loginBtn!.props.onClick()
    sectionTree = section.render()

    // Render the child OAuthLoginDialog via its own fixture
    const dialogEl = elements(sectionTree).find(el => typeof el.type === 'function' && el.props.provider?.id === 'openai-codex')
    expect(dialogEl).toBeDefined()
    const onAuthorized = vi.fn()
    const dialog = fixture(() => (dialogEl!.type as any)({ ...dialogEl!.props, onAuthorized }))
    dialog.render()
    await flush()
    let dialogTree = dialog.render()

    // Enter code and submit form
    const input = elements(dialogTree).find(el => el.type === 'input')
    expect(input).toBeDefined()
    input!.props.onChange({ target: { value: 'code-123' } })
    dialogTree = dialog.render()

    const form = elements(dialogTree).find(el => el.type === 'form')
    expect(form).toBeDefined()
    await form!.props.onSubmit({ preventDefault: vi.fn() })
    await flush()
    dialogTree = dialog.render()

    expect(onAuthorized).not.toHaveBeenCalled()
    expect(onChanged).not.toHaveBeenCalled()
    expect(text(dialogTree)).toContain('用户拒绝了授权')
    expect(text(dialogTree)).not.toContain('已完成授权')

    dialog.unmount()
    section.unmount()
  })

  it('transitions to approved and calls onAuthorized only when submit status === approved', async () => {
    hermes.rpc.mockImplementation(async (req: any) => {
      if (req.op === 'listProviderOAuth') return { ok: true, data: [pkceProvider] }
      if (req.op === 'startProviderOAuth') {
        return { ok: true, data: { sessionId: 'oauth-2', flow: 'pkce', authUrl: 'https://example.com/auth', pollInterval: 60 } }
      }
      if (req.op === 'submitProviderOAuth') {
        return { ok: true, data: { ok: true, status: 'approved', accountEmail: 'user@example.com' } }
      }
      return { ok: true, data: {} }
    })

    const section = fixture(() => HermesProviderOAuthSection({ accountId: 'acc-1', onChanged: vi.fn() }))
    section.render()
    await flush()
    let sectionTree = section.render()
    const loginBtn = elements(sectionTree).find(el => text(el.props.children).trim() === '登录' && el.props.onClick)
    loginBtn!.props.onClick()
    sectionTree = section.render()

    const dialogEl = elements(sectionTree).find(el => typeof el.type === 'function' && el.props.provider?.id === 'openai-codex')
    const onAuthorized = vi.fn()
    const dialog = fixture(() => (dialogEl!.type as any)({ ...dialogEl!.props, onAuthorized }))
    dialog.render()
    await flush()
    let dialogTree = dialog.render()

    elements(dialogTree).find(el => el.type === 'input')!.props.onChange({ target: { value: 'code-ok' } })
    dialogTree = dialog.render()
    await elements(dialogTree).find(el => el.type === 'form')!.props.onSubmit({ preventDefault: vi.fn() })
    await flush()
    dialogTree = dialog.render()

    expect(onAuthorized).toHaveBeenCalledTimes(1)
    expect(text(dialogTree)).toContain('user@example.com')

    dialog.unmount()
    section.unmount()
  })

  it('surfaces soft { ok: false } from disconnectProviderOAuth as an error instead of success (R4-Contract-4)', async () => {
    const loggedInProvider: HermesProviderOAuthItem = {
      ...pkceProvider,
      status: { loggedIn: true }
    }
    const onChanged = vi.fn()
    hermes.rpc.mockImplementation(async (req: any) => {
      if (req.op === 'listProviderOAuth') return { ok: true, data: [loggedInProvider] }
      if (req.op === 'disconnectProviderOAuth') {
        return { ok: true, data: { ok: false, provider: 'openai-codex', message: '远端吊销失败，未断开' } }
      }
      return { ok: true, data: {} }
    })

    const section = fixture(() => HermesProviderOAuthSection({ accountId: 'acc-1', onChanged }))
    section.render()
    await flush()
    let tree = section.render()

    const disconnectBtn = elements(tree).find(el => text(el.props.children).trim() === '断开' && el.props.onClick)
    expect(disconnectBtn).toBeDefined()
    disconnectBtn!.props.onClick()
    tree = section.render()

    const confirmDialog = elements(tree).find(el => typeof el.props.submit === 'function')
    expect(confirmDialog).toBeDefined()
    await expect(confirmDialog!.props.submit()).rejects.toThrow('远端吊销失败，未断开')
    expect(onChanged).not.toHaveBeenCalled()

    section.unmount()
  })

  it('does not schedule a clipboard timer after unmount when clipboard write resolves late (R4-Sec-8)', async () => {
    let resolveWrite!: () => void
    const writeText = vi.fn(() => new Promise<void>(r => { resolveWrite = r }))
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText } },
      configurable: true
    })

    hermes.rpc.mockImplementation(async (req: any) => {
      if (req.op === 'listProviderOAuth') return { ok: true, data: [pkceProvider] }
      if (req.op === 'startProviderOAuth') {
        return {
          ok: true,
          data: {
            sessionId: 'oauth-copy',
            flow: 'device_code',
            verificationUri: 'https://example.com/device',
            userCode: 'ABCD-1234',
            pollInterval: 60
          }
        }
      }
      return { ok: true, data: {} }
    })

    const section = fixture(() => HermesProviderOAuthSection({ accountId: 'acc-1', onChanged: vi.fn() }))
    section.render()
    await flush()
    let sectionTree = section.render()
    elements(sectionTree).find(el => text(el.props.children).trim() === '登录' && el.props.onClick)!.props.onClick()
    sectionTree = section.render()

    const dialogEl = elements(sectionTree).find(el => typeof el.type === 'function' && el.props.provider?.id === 'openai-codex')
    const dialog = fixture(() => (dialogEl!.type as any)(dialogEl!.props))
    dialog.render()
    await flush()
    const dialogTree = dialog.render()

    const copyBtn = elements(dialogTree).find(el => text(el.props.children).includes('复制授权码') && el.props.onClick)
    expect(copyBtn).toBeDefined()
    const copyPromise = copyBtn!.props.onClick()
    dialog.unmount()

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    resolveWrite()
    await copyPromise
    await flush()

    expect(setTimeoutSpy).not.toHaveBeenCalled()
    section.unmount()
  })
})
