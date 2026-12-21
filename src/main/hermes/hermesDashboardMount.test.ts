import { beforeEach, expect, it, vi } from 'vitest'
import { DashboardError, type DashboardSocket } from './hermesDashboard'
import { active, openFreshSendSocket, takeSendSocketWithInfo } from './hermesDashboardCore'
import { sendDashboardMessage } from './hermesDashboardSend'

vi.mock('./hermesStore', () => ({
  credentialOwner: () => 'owner',
  getHermesAccountRevision: () => 'revision',
  getHermesAccountMetadata: () => ({ authMode: 'dashboard', baseUrl: 'fixture' })
}))
vi.mock('./hermesDashboardCore', async importOriginal => ({
  ...await importOriginal<typeof import('./hermesDashboardCore')>(),
  takeSendSocketWithInfo: vi.fn(),
  openFreshSendSocket: vi.fn()
}))

const prepared = { isOpen: true, call: vi.fn(), close: vi.fn() }
const fresh = { isOpen: true, call: vi.fn(), close: vi.fn() }
const send = (sessionId?: string) => sendDashboardMessage({
  op: 'sendMessage', accountId: 'bot', sessionId, text: 'hello', requestId: 'req'
}, { onDelta: vi.fn() })

beforeEach(() => {
  vi.resetAllMocks()
  prepared.isOpen = true
  vi.mocked(takeSendSocketWithInfo).mockResolvedValue({ link: prepared as unknown as DashboardSocket, reused: true })
  vi.mocked(openFreshSendSocket).mockResolvedValue(fresh as unknown as DashboardSocket)
  fresh.call.mockResolvedValue({ running: true })
})

it.each([new DashboardError('Hermes Dashboard 连接中断'), new DashboardError('请求超时', 408, 'ws-timeout')])(
  'does not replay session.create when its acknowledgement is lost (%s)', async error => {
    prepared.call.mockRejectedValueOnce(error)
    await expect(send('draft_1')).rejects.toMatchObject({ code: 'session-create-unconfirmed' })
    expect(prepared.call).toHaveBeenCalledExactlyOnceWith('session.create', expect.objectContaining({ source: 'gui', follow_profile_config: true }))
    expect(prepared.call.mock.calls[0]?.[1]).not.toHaveProperty('title')
    expect(openFreshSendSocket).not.toHaveBeenCalled()
    expect(active.has('bot')).toBe(false)
  }
)

it('can retry a resume on a fresh socket without creating a conversation', async () => {
  prepared.call.mockRejectedValueOnce(new DashboardError('请求超时', 408, 'ws-timeout'))
  await expect(send('stored')).rejects.toMatchObject({ code: 'session-busy' })
  expect(prepared.call).toHaveBeenCalledExactlyOnceWith('session.resume', expect.objectContaining({ session_id: 'stored' }))
  expect(fresh.call.mock.calls).toEqual(prepared.call.mock.calls)
})

it('can replace a socket that was already closed before dispatching session.create', async () => {
  prepared.isOpen = false
  await expect(send('draft_1')).rejects.toMatchObject({ code: 'session-busy' })
  expect(prepared.call).not.toHaveBeenCalled()
  expect(fresh.call).toHaveBeenCalledExactlyOnceWith('session.create', expect.objectContaining({ source: 'gui', follow_profile_config: true }))
  expect(fresh.call.mock.calls[0]?.[1]).not.toHaveProperty('title')
})

it('keeps the discovered Bot Chat target when resuming on a replacement socket', async () => {
  prepared.call
    .mockResolvedValueOnce({ sessions: [{ id: 'original', title: 'Bot Chat' }] })
    .mockRejectedValueOnce(new DashboardError('Hermes Dashboard 连接中断'))
  await expect(send()).rejects.toMatchObject({ code: 'session-busy' })
  expect(prepared.call.mock.calls.map(([method]) => method)).toEqual(['session.list', 'session.resume'])
  expect(fresh.call).toHaveBeenCalledExactlyOnceWith('session.resume', expect.objectContaining({ session_id: 'original' }))
})

it('also reports a lost create receipt on the replacement socket', async () => {
  prepared.isOpen = false
  fresh.call.mockRejectedValueOnce(new DashboardError('请求超时', 408, 'ws-timeout'))
  await expect(send('draft_1')).rejects.toMatchObject({ code: 'session-create-unconfirmed' })
  expect(prepared.call).not.toHaveBeenCalled()
  expect(fresh.call).toHaveBeenCalledExactlyOnceWith('session.create', expect.objectContaining({ source: 'gui', follow_profile_config: true }))
  expect(fresh.call.mock.calls[0]?.[1]).not.toHaveProperty('title')
})
