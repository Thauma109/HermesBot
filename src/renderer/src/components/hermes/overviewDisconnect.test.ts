import { afterEach, expect, it, vi } from 'vitest'
import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { HermesServerSection } from './HermesInfoSections'
import { clearOverviewSnapshots, readOverviewSnapshot } from './overviewReadCache'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import { useBotStore } from '@/store/botStore'
import type { Bot, BotAccount } from '@/types'

// Run only the overview's mount effects, with controlled cleanup and no DOM or network.
const hooks = vi.hoisted(() => ({ effects: [] as Array<() => void | (() => void)>, writes: [] as unknown[] }))
vi.mock('react', async original => {
  const react = await original<typeof import('react')>()
  return { ...react, useEffect: (effect: () => void | (() => void)) => hooks.effects.push(effect),
    useState: (initial: unknown) => {
      const [value] = react.useState(initial)
      return [value, (next: unknown) => hooks.writes.push(next)]
    } }
})
const account = (id: string): BotAccount => ({ id, platformId: 'hermes', handle: id, displayName: id, status: 'online' })
const mount = (id: string) => {
  const bot = { id, activeAccountId: id } as Bot
  function Probe() { HermesServerSection({ bot }); return null }
  renderToStaticMarkup(React.createElement(Probe))
  const cleanups = hooks.effects.splice(0).map(effect => effect())
  return () => cleanups.forEach(cleanup => cleanup?.())
}
afterEach(() => { hooks.effects.length = hooks.writes.length = 0; vi.unstubAllGlobals(); clearOverviewSnapshots() })
it('skips both overview reads for held A; B reads normally and confirmed reconnect restores A reads', async () => {
  const calls: string[] = []
  const hermes = { authStatus: async (id: string) => { calls.push('status:' + id); return { accountId: id } },
    rpc: async ({ op, accountId }: { op: string; accountId: string }) => { calls.push(`${op}:${accountId}`); return { ok: true, data: [] } } }
  vi.stubGlobal('React', React); vi.stubGlobal('window', { electron: { hermes } })
  const setGate = (gate?: BotAccount['connectionGate']) => useBotStore.setState({ accounts: { A: { ...account('A'), connectionGate: gate }, B: account('B') } })
  setGate('manual'); mount('B')(); mount('A')()
  expect(calls).toEqual(['status:B', 'models:B'])
  setGate('unverified'); mount('A')(); expect(calls).toHaveLength(2)
  setGate(); mount('A')(); expect(calls).toEqual(['status:B', 'models:B', 'status:A', 'models:A'])
})
it('ignores A’s delayed overview after switching to B and confirming a new A connection', async () => {
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  vi.stubGlobal('React', React); vi.stubGlobal('window', { electron: { hermes: {
    authStatus: async (id: string) => { if (id === 'A') await pending; return { accountId: id } },
    rpc: async () => ({ ok: true, data: [] })
  } } })
  useBotStore.setState({ accounts: { A: account('A'), B: account('B') } })
  const cleanupA = mount('A')
  useBotStore.setState({ accounts: { A: { ...account('A'), connectionGate: 'manual' }, B: account('B') } })
  cleanupA(); const cleanupB = mount('B'); await new Promise(resolve => setTimeout(resolve, 0))
  expect(hooks.writes).toContainEqual({ accountId: 'B' })
  useBotStore.setState({ accounts: { A: account('A'), B: account('B') } }); hooks.writes.length = 0
  release(); await new Promise(resolve => setTimeout(resolve, 0)); expect(hooks.writes).toEqual([]); cleanupB()
})
it.each(['success', 'error'])('ignores late %s from an overview read after disconnect, including before cleanup', async outcome => {
  let resolve!: (value: unknown) => void, reject!: (error: Error) => void
  const pending = new Promise((yes, no) => { resolve = yes; reject = no })
  vi.stubGlobal('React', React); vi.stubGlobal('window', { electron: { hermes: { authStatus: () => pending,
    rpc: async () => ({ ok: true, data: [] }) } } })
  useBotStore.setState({ accounts: { A: account('A') } }); const cleanup = mount('A')
  useBotStore.setState({ accounts: { A: { ...account('A'), connectionGate: 'manual' } } }); hooks.writes.length = 0
  if (outcome === 'success') resolve({ accountId: 'A', signedIn: true }); else reject(new Error('late failure'))
  await new Promise(resolve => setTimeout(resolve, 0)); expect(hooks.writes).toEqual([]); cleanup()
})
it('reuses the last overview read when the tab is reopened inside the freshness window', async () => {
  const calls: string[] = []
  const hermes = {
    authStatus: async (id: string) => { calls.push('status:' + id); return { accountId: id, signedIn: true } },
    rpc: async ({ op, accountId }: { op: string; accountId: string }) => { calls.push(`${op}:${accountId}`); return { ok: true, data: [] } }
  }
  vi.stubGlobal('React', React); vi.stubGlobal('window', { electron: { hermes } })
  useBotStore.setState({ accounts: { A: account('A') } })
  const settle = () => new Promise(resolve => setTimeout(resolve, 0))

  let unmount = mount('A'); await settle()
  expect(calls).toEqual(['status:A', 'models:A'])

  unmount(); unmount = mount('A'); await settle()
  expect(calls).toEqual(['status:A', 'models:A'])

  clearOverviewSnapshots()
  unmount(); unmount = mount('A'); await settle()
  expect(calls).toEqual(['status:A', 'models:A', 'status:A', 'models:A'])
})
it('drops an overview read that lands after the account logged in again', async () => {
  let release!: (value: unknown) => void
  const pending = new Promise(resolve => { release = resolve })
  const calls: string[] = []
  const hermes = {
    authStatus: async (id: string) => { calls.push('status:' + id); return pending },
    rpc: async ({ op, accountId }: { op: string; accountId: string }) => { calls.push(`${op}:${accountId}`); return { ok: true, data: [{ id: 'm1' }] } }
  }
  vi.stubGlobal('React', React); vi.stubGlobal('window', { electron: { hermes } })
  useBotStore.setState({ accounts: { A: account('A') } })

  const unmount = mount('A')
  await Promise.resolve()
  invalidateHermesLogin(['A'])
  release({ accountId: 'A', signedIn: true })
  await new Promise(resolve => setTimeout(resolve, 0))
  unmount()

  expect(calls).toEqual(['status:A', 'models:A'])
  expect(readOverviewSnapshot('A')).toBeUndefined()
})
