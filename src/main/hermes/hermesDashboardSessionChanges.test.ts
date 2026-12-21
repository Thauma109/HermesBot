import { afterEach, expect, it, vi } from 'vitest'
import type { JsonRecord } from './hermesDashboard'
import { setDashboardSessionsChangedListener, watchDashboardSessionChanges } from './hermesDashboardSessionChanges'

function gateway() {
  let notify: (packet: JsonRecord) => void
  let onClose: () => void
  const link = {
    onFrame(listener: typeof notify) { notify = listener; return () => true },
    onClose(listener: typeof onClose) { onClose = listener; return () => true }
  }
  return {
    link,
    close: () => onClose(),
    change: (sessionId = '', profile?: string) => notify({ jsonrpc: '2.0', method: 'event',
      params: { type: 'sessions.changed', session_id: sessionId, ...(profile !== undefined ? { profile } : {}), payload: {} } })
  }
}

afterEach(() => {
  vi.useRealTimers()
  setDashboardSessionsChangedListener()
})

it('merges notifications per authenticated gateway using the official empty global session id', () => {
  vi.useFakeTimers()
  const first = gateway()
  const second = gateway()
  const emit = vi.fn()
  setDashboardSessionsChangedListener(emit)
  const scope = vi.fn(() => ['profile-a', 'profile-b'])
  watchDashboardSessionChanges(first.link, 'owner-a', scope)
  watchDashboardSessionChanges(second.link, 'owner-b', () => ['profile-c'])
  first.change('one')
  first.change('one')
  first.change()
  second.change('three')
  second.change('/unsupported!')
  expect(emit).not.toHaveBeenCalled()
  vi.runAllTimers()
  expect(scope).toHaveBeenCalledTimes(1)
  expect(emit.mock.calls).toEqual([
    [{ type: 'sessionsChanged', accountId: 'owner-a', accountIds: ['profile-a', 'profile-b'] }],
    [{ type: 'sessionsChanged', accountId: 'owner-b', accountIds: ['profile-c'], sessionIds: ['three'] }]
  ])
})

it('drops queued events across a credential change or transport close', () => {
  vi.useFakeTimers()
  const first = gateway()
  const second = gateway()
  const emit = vi.fn()
  setDashboardSessionsChangedListener(emit)
  let accountIds = ['profile-a']
  watchDashboardSessionChanges(first.link, 'owner-a', () => accountIds)
  watchDashboardSessionChanges(second.link, 'owner-b', () => ['profile-b'])
  first.change()
  second.change()
  accountIds = []
  second.close()
  vi.runAllTimers()
  expect(emit).not.toHaveBeenCalled()
})

it('emits sessionsPushClosed when a socket that previously delivered sessionsChanged closes', () => {
  vi.useFakeTimers()
  const conn = gateway()
  const emit = vi.fn()
  setDashboardSessionsChangedListener(emit)
  watchDashboardSessionChanges(conn.link, 'owner-a', () => ['profile-a', 'profile-b'])
  conn.change('sess-1')
  vi.runAllTimers()
  expect(emit).toHaveBeenCalledTimes(1)
  expect(emit).toHaveBeenLastCalledWith({
    type: 'sessionsChanged',
    accountId: 'owner-a',
    accountIds: ['profile-a', 'profile-b'],
    sessionIds: ['sess-1']
  })

  conn.close()
  expect(emit).toHaveBeenCalledTimes(2)
  expect(emit).toHaveBeenLastCalledWith({
    type: 'sessionsPushClosed',
    accountId: 'owner-a',
    accountIds: ['profile-a', 'profile-b']
  })
})

it('scopes sessions.changed notifications to the matching profile when params.profile is non-empty', () => {
  vi.useFakeTimers()
  const conn = gateway()
  const emit = vi.fn()
  setDashboardSessionsChangedListener(emit)
  const scope = vi.fn((profile?: string) => {
    if (profile === 'math') return ['acc-math']
    if (profile === 'ops') return ['acc-ops']
    return ['acc-default', 'acc-math', 'acc-ops']
  })
  watchDashboardSessionChanges(conn.link, 'owner-a', scope)

  conn.change('sess-m', 'math')
  conn.change('sess-o', 'ops')
  conn.change('', undefined)
  vi.runAllTimers()

  expect(emit.mock.calls).toEqual([
    [{ type: 'sessionsChanged', accountId: 'owner-a', accountIds: ['acc-math'], sessionIds: ['sess-m'] }],
    [{ type: 'sessionsChanged', accountId: 'owner-a', accountIds: ['acc-ops'], sessionIds: ['sess-o'] }],
    [{ type: 'sessionsChanged', accountId: 'owner-a', accountIds: ['acc-default', 'acc-math', 'acc-ops'] }]
  ])
})

it('does not emit stale sessionsPushClosed when isCurrent returns false on socket close', () => {
  vi.useFakeTimers()
  const conn = gateway()
  const emit = vi.fn()
  setDashboardSessionsChangedListener(emit)
  let current = true
  watchDashboardSessionChanges(conn.link, 'owner-a', () => ['profile-a'], () => current)

  conn.change('sess-1')
  vi.runAllTimers()
  expect(emit).toHaveBeenCalledTimes(1)

  // Simulate logout / user-switch / gateway delete invalidating the owner before socket closes.
  current = false
  conn.close()
  expect(emit).toHaveBeenCalledTimes(1)
})
