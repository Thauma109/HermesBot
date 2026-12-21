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

let muse: { getProxy: ReturnType<typeof vi.fn>; setProxy: ReturnType<typeof vi.fn> }
const connectAccount = vi.fn().mockResolvedValue(undefined)

vi.mock('@/lib/bridge', () => ({
  getBridge: () => ({ muse })
}))

vi.mock('@/store/botStore', () => ({
  useBotStore: {
    getState: () => ({ connectAccount })
  }
}))

import { ProxySection, parseInlineProxyInput } from './ProxySection'

function elements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Props>(node)) return []
  return [node, ...elements(node.props.children), ...elements(node.props.action)]
}

function text(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!React.isValidElement<Props>(node)) return ''
  return text(node.props.children)
}

const flush = async () => { for (let i = 0; i < 10; i++) await new Promise<void>(r => queueMicrotask(r)) }

describe('parseInlineProxyInput', () => {
  it('recognizes https:// proxy URLs as mode https instead of http', () => {
    expect(parseInlineProxyInput('https://user:pass@proxy.example.com:8443', 'http')).toEqual({
      mode: 'https',
      host: 'proxy.example.com',
      port: '8443',
      username: 'user',
      password: 'pass'
    })
    expect(parseInlineProxyInput('https://proxy.example.com', 'http')).toEqual({
      mode: 'https',
      host: 'proxy.example.com',
      port: '443',
      username: undefined,
      password: undefined
    })
  })

  it('parses socks5, socks5h, http, and vendor host:port:user:pass inputs', () => {
    expect(parseInlineProxyInput('socks5h://u:p@127.0.0.1:1080', 'http')).toEqual({
      mode: 'socks5h',
      host: '127.0.0.1',
      port: '1080',
      username: 'u',
      password: 'p'
    })
    expect(parseInlineProxyInput('192.168.1.5:7890:alice:sec:ret', 'socks5')).toEqual({
      mode: 'socks5',
      host: '192.168.1.5',
      port: '7890',
      username: 'alice',
      password: 'sec:ret'
    })
    expect(parseInlineProxyInput('proxy.example.com:8080:alice:p::ss', 'http')).toEqual({
      mode: 'http',
      host: 'proxy.example.com',
      port: '8080',
      username: 'alice',
      password: 'p::ss'
    })
  })

  it('rejects bare unbracketed IPv6 hosts while still supporting bracketed IPv6', () => {
    expect(parseInlineProxyInput('2001:db8::1', 'http')).toBeNull()
    expect(parseInlineProxyInput('2001:8080::1', 'http')).toBeNull()
    expect(parseInlineProxyInput('::1', 'http')).toBeNull()
    expect(parseInlineProxyInput('user:pass@2001:db8::1', 'http')).toBeNull()
    expect(parseInlineProxyInput('http://2001:db8::1', 'http')).toBeNull()
    expect(parseInlineProxyInput('2001:0db8:85a3:0000:0000:8a2e:0370:7334', 'http')).toBeNull()
    expect(parseInlineProxyInput('http://[2001:db8::1]:8080', 'http')).toEqual({
      mode: 'http',
      host: '[2001:db8::1]',
      port: '8080',
      username: undefined,
      password: undefined
    })
    expect(parseInlineProxyInput('user:pass@[2001:db8::1]:8080', 'socks5')).toEqual({
      mode: 'socks5',
      host: '[2001:db8::1]',
      port: '8080',
      username: 'user',
      password: 'pass'
    })
  })
})

describe('ProxySection concurrency and account switch guards (R2-P1-21)', () => {
  beforeEach(() => {
    connectAccount.mockClear()
    muse = {
      getProxy: vi.fn(),
      setProxy: vi.fn()
    }
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('disables Save while loading, disables Refresh while saving, and drops stale responses across account switch', async () => {
    let resolveLoad1!: (v: any) => void
    let resolveLoad2!: (v: any) => void
    let resolveSave!: (v: any) => void
    let loadCount = 0
    muse.getProxy.mockImplementation(() => {
      loadCount += 1
      if (loadCount === 1) return new Promise(r => { resolveLoad1 = r })
      return new Promise(r => { resolveLoad2 = r })
    })
    muse.setProxy.mockImplementation(() => new Promise(r => { resolveSave = r }))

    let accountId = 'acc-1'
    const ui = fixture(() => ProxySection({ accountId }))
    ui.render()
    let tree = ui.render()

    // Save button must be disabled while initial getProxy is loading
    const isSaveBtn = (el: Element) => (text(el).includes('Save proxy') || text(el).includes('保存代理')) && Boolean(el.props.onClick)
    const saveBtnLoading = elements(tree).find(isSaveBtn)
    expect(saveBtnLoading?.props.disabled).toBe(true)

    // Switch account while acc-1 load is still in flight
    accountId = 'acc-2'
    ui.render()
    resolveLoad1({ mode: 'http', host: 'stale.host', port: 9999 })
    await flush()
    tree = ui.render()
    expect(elements(tree).some(el => el.props.value === 'stale.host')).toBe(false)

    // Resolve acc-2 load
    resolveLoad2({ mode: 'http', host: 'fresh.host', port: 8080 })
    await flush()
    tree = ui.render()
    expect(elements(tree).some(el => el.props.value === 'fresh.host')).toBe(true)

    // Start saving -> RefreshButton must be disabled (loading=true) and double-save blocked
    const saveBtn = elements(tree).find(isSaveBtn)!
    expect(saveBtn.props.disabled).toBe(false)
    saveBtn.props.onClick()
    saveBtn.props.onClick()
    expect(muse.setProxy).toHaveBeenCalledTimes(1)

    tree = ui.render()
    const refreshBtn = elements(tree).find(el => typeof el.type === 'function' && el.type.name === 'RefreshButton')
    expect(refreshBtn?.props.loading).toBe(true)

    resolveSave({ mode: 'http', host: 'saved.host', port: 8080 })
    await flush()
    expect(connectAccount).toHaveBeenCalledWith('acc-2', 'user')
    ui.unmount()
  })
})
