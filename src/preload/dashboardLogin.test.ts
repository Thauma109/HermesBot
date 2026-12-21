import { EventEmitter } from 'node:events'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import type { HermesBotBridge } from '@shared/bridge'
import { HERMES_CHANNELS } from '@shared/ipc'

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), expose: vi.fn() }))
const events = new EventEmitter()
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: ipc.expose },
  ipcRenderer: { invoke: ipc.invoke, on: events.on.bind(events), removeListener: events.removeListener.bind(events) }
}))
let hermes: HermesBotBridge['hermes']
beforeAll(async () => {
  await import('./index')
  hermes = ipc.expose.mock.calls[0][1].hermes
})
afterEach(() => { events.removeAllListeners(); vi.useRealTimers(); ipc.invoke.mockReset() })

const request = { accountId: 'test-account', baseUrl: 'http://127.0.0.1', dashboardLogin: { username: 'fixture', password: 'fixture' } }
const result = { accountId: request.accountId, authMode: 'dashboard', signedIn: true, loginReceipt: 'this-configure' }
function emit(receipt: string, id = request.accountId) {
  events.emit(HERMES_CHANNELS.event, {}, { type: 'login', accountId: id, signedIn: true, loginReceipt: receipt })
}

it('starts foreground profile sync only after the matching configure notification has reached existing listeners', async () => {
  const order: string[] = []
  const stop = hermes.onEvent(() => order.push('login'))
  ipc.invoke.mockResolvedValue(result)
  const done = hermes.configure(request).then(() => order.push('sync'))
  emit('another-configure')
  emit(result.loginReceipt, 'another-account')
  await nextTurn()
  expect(order).toEqual(['login', 'login'])
  emit(result.loginReceipt)
  await done
  expect(order).toEqual(['login', 'login', 'login', 'sync'])
  expect(events.listenerCount(HERMES_CHANNELS.event)).toBe(1)
  stop()
})

it('accepts an early matching notification and preserves failure and legacy replies', async () => {
  ipc.invoke.mockImplementationOnce(async () => { emit(result.loginReceipt); return result })
  await expect(hermes.configure(request)).resolves.toEqual(result)
  for (const status of [{ signedIn: false }, { signedIn: true }]) {
    ipc.invoke.mockResolvedValueOnce(status)
    await expect(hermes.configure(request)).resolves.toEqual(status)
  }
  ipc.invoke.mockRejectedValueOnce(new Error('IPC rejected'))
  await expect(hermes.configure(request)).rejects.toThrow('IPC rejected')
  expect(events.listenerCount(HERMES_CHANNELS.event)).toBe(0)
})

it('rejects a stale configure reply if its own notification was followed by a genuine new login', async () => {
  ipc.invoke.mockImplementationOnce(async () => {
    emit(result.loginReceipt)
    emit('actual-relogin')
    return result
  })
  await expect(hermes.configure(request)).rejects.toThrow('Hermes 连接已更改')
  expect(events.listenerCount(HERMES_CHANNELS.event)).toBe(0)
})

it('returns a bounded failure and releases the listener if its own login notification is absent', async () => {
  vi.useFakeTimers()
  ipc.invoke.mockResolvedValue(result)
  const failed = expect(hermes.configure(request)).rejects.toThrow('登录通知')
  await vi.advanceTimersByTimeAsync(10_000)
  await failed
  expect(events.listenerCount(HERMES_CHANNELS.event)).toBe(0)
})
