import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DashboardSocket, type JsonRecord } from './hermesDashboard'
import { active, expiredAuthOwners, openFreshSendSocket, takeSendSocketWithInfo } from './hermesDashboardCore'
import { sendDashboardMessage } from './hermesDashboardSend'
import { getHermesAccountRevision } from './hermesStore'

vi.mock('./hermesStore', () => ({
  credentialOwner: () => 'owner',
  getHermesAccountRevision: vi.fn(),
  getHermesAccountMetadata: () => ({ authMode: 'dashboard', baseUrl: 'https://fixture.example' })
}))
vi.mock('./hermesDashboardCore', async importOriginal => ({
  ...await importOriginal<typeof import('./hermesDashboardCore')>(),
  takeSendSocketWithInfo: vi.fn(),
  openFreshSendSocket: vi.fn()
}))

// Keep the real DashboardSocket error mapping and RPC/event demultiplexing.
const dispatch = vi.fn()
let push: (type: string, payload: JsonRecord, session?: string, admission?: string) => void
vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events')
  return { default: class extends EventEmitter {
    static OPEN = 1
    readyState = 1
    send(data: string) {
      const { id, method, params } = JSON.parse(data)
      push = (type, payload, session = 'rt', admission = 'adm') => {
        this.emit('message', JSON.stringify({ jsonrpc: '2.0', method: 'event',
          params: { session_id: session, admission_id: admission, type, payload } }))
      }
      const payload = dispatch(method, params)
      this.emit('message', JSON.stringify({ jsonrpc: '2.0', id, ...payload }))
    }
    terminate() { this.emit('close') }
  } }
})

const open = () => DashboardSocket.connect('https://fixture.example', 'test', async () => Response.json({ ticket: 'ticket' }))
const mounted = { result: { session_id: 'rt', stored_session_id: 's', subscription_id: 'sub' } }
const expired = { error: { code: 4001, data: { reason: 'token_expired' } } }
const accepted = vi.fn()
const delta = vi.fn()
const send = (sessionId = 's') => sendDashboardMessage({
  op: 'sendMessage', accountId: 'a', sessionId, text: 'question', requestId: 'request', dashboardModel: null
}, { onDelta: delta, onAccepted: accepted })
const methods = () => dispatch.mock.calls.map(([method]) => method)
let link: DashboardSocket

beforeEach(async () => {
  vi.resetAllMocks()
  vi.mocked(getHermesAccountRevision).mockReturnValue(Symbol())
  link = await open()
  vi.mocked(takeSendSocketWithInfo).mockResolvedValue({ link, reused: true })
  vi.mocked(openFreshSendSocket).mockImplementation(open)
  dispatch.mockReturnValue({ result: { status: 'terminal', admission_id: 'adm' } })
})
afterEach(() => {
  expiredAuthOwners.clear()
  link.close()
  vi.useRealTimers()
})

it.each([
  { stored_session_id: 'other' }, { session_key: 'other' }, { stored_session_id: 'other', session_key: 's' }
])('rejects a mismatched restored session before any writes (%j)', async fields => {
  dispatch.mockReturnValueOnce({ result: { session_id: 'rt-other', ...fields } })
  await expect(send()).rejects.toMatchObject({ code: 'session-mismatch' })
  expect(methods()).toEqual(['session.resume'])
  expect(accepted).not.toHaveBeenCalled()
})

it('accepts a legacy session key with a distinct runtime ID', async () => {
  dispatch.mockReturnValueOnce({ result: { session_id: 'rt', session_key: 's' } })
  await expect(send()).resolves.toMatchObject({ sessionId: 's' })
  expect(dispatch).toHaveBeenCalledWith('prompt.submit', expect.objectContaining({ session_id: 'rt' }))
})

it('adopts a newly created ID for a draft', async () => {
  dispatch.mockReturnValueOnce(mounted)
  await expect(send('draft_1')).resolves.toMatchObject({ sessionId: 's' })
  expect(methods()).toEqual(['session.create', 'prompt.submit'])
})

it('remounts only an explicitly expired warm connection and submits once', async () => {
  dispatch.mockReturnValueOnce(expired).mockReturnValueOnce(mounted)
  await expect(send()).resolves.toMatchObject({ sessionId: 's' })
  expect(methods()).toEqual(['session.resume', 'session.resume', 'prompt.submit'])
  expect(dispatch.mock.calls[0]).toEqual(dispatch.mock.calls[1])
  expect(openFreshSendSocket).toHaveBeenCalledOnce()
  expect(link.isOpen).toBe(false)
})

it('also verifies the session returned by the replacement socket', async () => {
  dispatch.mockReturnValueOnce(expired).mockReturnValueOnce({ result: { session_id: 'rt', stored_session_id: 'other' } })
  await expect(send()).rejects.toMatchObject({ code: 'session-mismatch' })
  expect(methods()).toEqual(['session.resume', 'session.resume'])
})

it.each(['cold', 'denied', 'repeat', 'create', 'submit', 'relogin', 'latched'])(
  'does not replay a mutation or retry an ineligible mount (%s)', async mode => {
    if (mode === 'cold') vi.mocked(takeSendSocketWithInfo).mockResolvedValue({ link, reused: false })
    if (mode === 'submit') dispatch.mockReturnValueOnce(mounted)
    dispatch.mockImplementation(() => {
      if (mode === 'relogin') vi.mocked(getHermesAccountRevision).mockReturnValue(Symbol())
      if (mode === 'latched') expiredAuthOwners.set('owner', { revision: getHermesAccountRevision('owner'), message: 'expired' })
      return mode === 'denied' ? { error: { code: 4001, data: { reason: 'unauthorized' } } } : expired
    })
    await expect(send(mode === 'create' ? 'draft_1' : 's')).rejects.toMatchObject({ status: 401 })
    expect(openFreshSendSocket).toHaveBeenCalledTimes(mode === 'repeat' ? 1 : 0)
    expect(methods()).toEqual(mode === 'create' ? ['session.create'] : mode === 'submit'
      ? ['session.resume', 'prompt.submit'] : mode === 'repeat' ? ['session.resume', 'session.resume'] : ['session.resume'])
  }
)

it.each(['close', 'complete', 'cancel', 'relogin', 'replaced'])(
  'preserves the last buffered text only for the current live reply (%s)', async mode => {
    vi.useFakeTimers({ toFake: ['performance'] })
    dispatch.mockReturnValueOnce(mounted).mockReturnValueOnce({ result: { status: 'started', admission_id: 'adm' } })
    const work = send()
    await vi.waitFor(() => expect(accepted).toHaveBeenCalledOnce())
    push('message.delta', { text: 'Hello', offset: 0 })
    push('message.delta', { text: ' world', offset: 5 })
    push('message.delta', { text: 'foreign' }, 'other')
    push('message.delta', { text: 'stale' }, 'rt', 'old')
    expect(delta).toHaveBeenCalledOnce()
    if (mode === 'complete') {
      push('message.complete', { text: 'Hello world!' })
      await expect(work).resolves.toMatchObject({ text: 'Hello world!' })
    } else {
      if (mode === 'cancel') active.get('a')!.cancelled = true
      if (mode === 'relogin') vi.mocked(getHermesAccountRevision).mockReturnValue(Symbol())
      if (mode === 'replaced') active.delete('a')
      link.close()
      await expect(work).rejects.toThrow(mode === 'cancel' ? /取消/ : /连接中断/)
    }
    const expected = mode === 'close' ? [['Hello world', false]] : mode === 'complete' ? [['Hello world!', true]] : []
    expect(delta.mock.calls.map(([row]) => [row.text, row.done])).toEqual([['Hello', false], ...expected])
    expect(methods()).toEqual(['session.resume', 'prompt.submit'])
  }
)
