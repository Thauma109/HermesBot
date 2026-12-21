import { expect, it, vi } from 'vitest'
import type { HermesBotState } from '@/store/botStore'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import { useHermesSessionActivity } from '@/store/hermesSessionActivity'
import { hermesModelTargetKey } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import {
  clearHermesHistoryPush,
  consumeDeferredHermesSessionRefresh,
  createHermesSessionChanges,
  decideForegroundAutoRefresh,
  HERMES_FOREGROUND_ERROR_RETRY_MS,
  HERMES_FOREGROUND_RECENT_SYNC_MS,
  HERMES_FOREGROUND_URGENT_FOCUS_COOLDOWN_MS,
  hermesHistoryPollInterval,
  onHermesSessionsChanged,
  shouldSkipForegroundAutoRefresh
} from './hermesSessionChanges'

function bot(id: string, owner: string, activeSessionId: string): Bot {
  return {
    id, name: id, activeAccountId: id, accountIds: [id], groupId: owner, activeSessionId,
    platformId: 'hermes', emoji: '', description: '', memory: [], notes: '', createdAt: 0, unread: 0,
    hermesFace: { profile: id, group: owner, title: id, shape: 'circle', color: 'blue', animated: true }
  }
}

function fixture() {
  const bots = [bot('a', 'owner-a', 'one'), bot('b', 'owner-a', 'two'), bot('c', 'owner-a', 'three'),
    bot('x', 'owner-b', 'one'), bot('draft', 'owner-a', 'draft_one')]
  const accounts = Object.fromEntries(bots.map(({ id }): [string, BotAccount] => [id, {
    id, handle: id, displayName: id, platformId: 'hermes', status: 'online'
  }]))
  const refresh = vi.fn<HermesBotState['refreshHermesChat']>().mockResolvedValue(undefined)
  const state = { bots, accounts, selectedBotId: 'b', typing: {} as HermesBotState['typing'],
    settingsOpen: false, refreshHermesChat: refresh }
  const changes = createHermesSessionChanges(() => state)
  return { state, changes, refresh }
}

it('refreshes only the notified gateway and skips drafts, local sends, and mismatched accounts', async () => {
  const { state, changes, refresh } = fixture()
  state.typing.a = true
  changes.observe({ type: 'sessionsChanged', accountId: 'owner-a', accountIds: ['a', 'b', 'c', 'x', 'draft'] })
  expect(refresh.mock.calls).toEqual([['b', false, true], ['c', true, true]])
  changes.observe({ type: 'sessionsChanged', accountId: 'owner-b', accountIds: ['x'], sessionIds: ['one'] })
  expect(refresh.mock.calls.at(-1)).toEqual(['x', true, true])
  changes.dispose()
})

it('limits concurrent reads and coalesces pulses while the active batch is in flight', async () => {
  const { state, changes, refresh } = fixture()
  let release: () => void = () => undefined
  const inFlight = new Promise<void>(resolve => { release = resolve })
  refresh.mockImplementationOnce(() => inFlight).mockImplementationOnce(() => inFlight)
  const change = { type: 'sessionsChanged' as const, accountId: 'owner-a', accountIds: ['a', 'b', 'c'] }
  changes.observe(change)
  expect(refresh.mock.calls).toEqual([['b', false, true], ['a', true, true]])
  changes.observe({ ...change, sessionIds: ['three'] })
  changes.observe({ ...change, sessionIds: ['two', 'three'] })
  changes.observe({ ...change, sessionIds: ['two'] })
  state.selectedBotId = 'c'
  state.typing.b = true
  expect(refresh).toHaveBeenCalledTimes(2)
  release()
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(4))
  expect(refresh.mock.calls.slice(2)).toEqual([['c', false, true], ['c', false, true]])
  changes.dispose()
})

it('backs off only for accounts with a recent push and restores the fallback after expiry or login change', () => {
  const { changes } = fixture()
  const listener = vi.fn()
  const unsubscribe = onHermesSessionsChanged(listener)
  try {
    expect(hermesHistoryPollInterval('b', false)).toBe(15_000)
    changes.observe({ type: 'sessionsChanged', accountId: 'owner-a', accountIds: ['b'], sessionIds: ['two'] })
    expect(listener).toHaveBeenCalledWith(['b'], ['two'])
    const now = Date.now()
    expect(hermesHistoryPollInterval('b', false, now)).toBe(60_000)
    expect(hermesHistoryPollInterval('b', true, now)).toBe(120_000)
    expect(hermesHistoryPollInterval('x', true, now)).toBe(30_000)
    // Quiet sessions keep push-backed 60s cadence past 2 minutes and only fall back after 10 minutes.
    expect(hermesHistoryPollInterval('b', false, now + 3 * 60_000)).toBe(60_000)
    expect(hermesHistoryPollInterval('b', false, now + 10 * 60_000)).toBe(15_000)
    clearHermesHistoryPush(['b'])
    expect(hermesHistoryPollInterval('b', true, now)).toBe(30_000)

    // Login invalidation (disconnect / relogin / baseUrl change) clears push backoff too.
    changes.observe({ type: 'sessionsChanged', accountId: 'owner-a', accountIds: ['b'], sessionIds: ['two'] })
    const afterSecondPush = Date.now()
    expect(hermesHistoryPollInterval('b', false, afterSecondPush)).toBe(60_000)
    invalidateHermesLogin(['b'])
    expect(hermesHistoryPollInterval('b', false, afterSecondPush)).toBe(15_000)
  } finally {
    unsubscribe()
    changes.dispose()
  }
})

it('clears historyReads when login changes or cache is cleared for a session/account', () => {
  const keyA = hermesModelTargetKey('acc-read-a', 'sess-1')
  const keyB = hermesModelTargetKey('acc-read-b', 'sess-2')
  useHermesSessionActivity.getState().recordHistoryRead(keyA, 0, 50_000)
  useHermesSessionActivity.getState().recordHistoryRead(keyB, 0, 50_000)
  expect(useHermesSessionActivity.getState().historyReads[keyA]?.at).toBe(50_000)

  invalidateHermesLogin(['acc-read-a'])
  expect(useHermesSessionActivity.getState().historyReads[keyA]).toBeUndefined()
  expect(useHermesSessionActivity.getState().historyReads[keyB]?.at).toBe(50_000)

  useHermesSessionActivity.getState().clearHistoryReads('acc-read-b', 'sess-2')
  expect(useHermesSessionActivity.getState().historyReads[keyB]).toBeUndefined()
})

it('isolates foreground auto-refresh cooldown per session and never suppresses behindPreview focus sync', () => {
  const s1Key = hermesModelTargetKey('acc-1', 'sess-1')
  const s2Key = hermesModelTargetKey('acc-1', 'sess-2')

  // Switching sessions on the same bot (s1 -> s2) must not inherit s1's focus or poll cooldown.
  const s2Focus = decideForegroundAutoRefresh({
    reason: 'focus',
    accountId: 'acc-1',
    targetKey: s2Key,
    hasSessionId: true,
    hasMessages: true,
    behindPreview: false,
    lastHistoryReadAt: undefined,
    lastAutoRefresh: { key: s1Key, at: 100_000 },
    now: 105_000
  })
  expect(s2Focus.shouldRefresh).toBe(true)

  const s2Poll = decideForegroundAutoRefresh({
    reason: 'poll',
    accountId: 'acc-1',
    targetKey: s2Key,
    hasSessionId: true,
    hasMessages: true,
    behindPreview: false,
    lastHistoryReadAt: undefined,
    lastAutoRefresh: { key: s1Key, at: 100_000 },
    now: 105_000
  })
  expect(s2Poll.shouldRefresh).toBe(true)

  // Regular focus within 15s on same caught-up session is suppressed.
  const sameFocus = decideForegroundAutoRefresh({
    reason: 'focus',
    accountId: 'acc-1',
    targetKey: s1Key,
    hasSessionId: true,
    hasMessages: true,
    behindPreview: false,
    lastHistoryReadAt: undefined,
    lastAutoRefresh: { key: s1Key, at: 100_000 },
    now: 105_000
  })
  expect(sameFocus.shouldRefresh).toBe(false)

  // Focus when transcript is known to lag behind preview must bypass the 15s focus cooldown.
  const behindFocus = decideForegroundAutoRefresh({
    reason: 'focus',
    accountId: 'acc-1',
    targetKey: s1Key,
    hasSessionId: true,
    hasMessages: true,
    behindPreview: true,
    lastHistoryReadAt: 100_000,
    lastAutoRefresh: { key: s1Key, at: 100_000 },
    now: 105_000
  })
  expect(behindFocus.shouldRefresh).toBe(true)
})

it('skips redundant foreground mount/focus auto-refresh only when local transcript is fresh and caught up', () => {
  const now = 100_000
  expect(shouldSkipForegroundAutoRefresh({
    hasSessionId: true,
    hasMessages: true,
    behindPreview: false,
    lastHistoryReadAt: now - 5_000,
    now
  })).toBe(true)
  expect(shouldSkipForegroundAutoRefresh({
    hasSessionId: true,
    hasMessages: true,
    behindPreview: true,
    lastHistoryReadAt: now - 1_000,
    now
  })).toBe(false)
  expect(shouldSkipForegroundAutoRefresh({
    hasSessionId: true,
    hasMessages: false,
    behindPreview: false,
    lastHistoryReadAt: now - 1_000,
    now
  })).toBe(false)
  expect(shouldSkipForegroundAutoRefresh({
    hasSessionId: true,
    hasMessages: true,
    behindPreview: false,
    lastHistoryReadAt: now - HERMES_FOREGROUND_RECENT_SYNC_MS,
    now
  })).toBe(false)
})

it('retries foreground sync within 8s when hasSyncError is active instead of waiting 60s', () => {
  const now = 200_000
  const decisionEarly = decideForegroundAutoRefresh({
    reason: 'poll',
    accountId: 'acc-1',
    targetKey: '["acc-1","sess-1"]',
    hasSessionId: true,
    hasMessages: true,
    behindPreview: false,
    hasSyncError: true,
    lastHistoryReadAt: now - 2_000,
    lastAutoRefresh: { key: '["acc-1","sess-1"]', at: now - 3_000 },
    now
  })
  expect(decisionEarly.shouldRefresh).toBe(false)

  const decisionRetry = decideForegroundAutoRefresh({
    reason: 'poll',
    accountId: 'acc-1',
    targetKey: '["acc-1","sess-1"]',
    hasSessionId: true,
    hasMessages: true,
    behindPreview: false,
    hasSyncError: true,
    lastHistoryReadAt: now - 2_000,
    lastAutoRefresh: { key: '["acc-1","sess-1"]', at: now - HERMES_FOREGROUND_ERROR_RETRY_MS },
    now
  })
  expect(decisionRetry.shouldRefresh).toBe(true)

  const decisionMount = decideForegroundAutoRefresh({
    reason: 'mount',
    accountId: 'acc-1',
    targetKey: '["acc-1","sess-1"]',
    hasSessionId: true,
    hasMessages: true,
    behindPreview: false,
    hasSyncError: true,
    lastHistoryReadAt: now - 1_000,
    now
  })
  expect(decisionMount.shouldRefresh).toBe(true)
})

it('defers sessionsChanged received while typing without extending lastPush, and replays once consumed', () => {
  const { state, changes, refresh } = fixture()
  state.typing.a = true
  try {
    expect(hermesHistoryPollInterval('a', false)).toBe(15_000)
    changes.observe({ type: 'sessionsChanged', accountId: 'owner-a', accountIds: ['a', 'b'], sessionIds: ['one', 'two'] })
    // Bot b refreshes immediately and gets push backoff; bot a was typing so it is deferred and does NOT extend lastPush.
    expect(refresh.mock.calls).toEqual([['b', false, true]])
    expect(hermesHistoryPollInterval('b', false)).toBe(60_000)
    expect(hermesHistoryPollInterval('a', false)).toBe(15_000)
    expect(consumeDeferredHermesSessionRefresh('a', 'a', 'other-session')).toBe(false)
    expect(consumeDeferredHermesSessionRefresh('a', 'a', 'one')).toBe(true)
    expect(consumeDeferredHermesSessionRefresh('a', 'a', 'one')).toBe(false)
  } finally {
    changes.dispose()
  }
})

it('allows visibilitychange (visible) refresh to bypass 15s recent-sync cooldown while keeping 1s dedupe', () => {
  const now = 300_000
  const key = hermesModelTargetKey('acc-1', 'sess-1')
  // Even though history was read 4s ago (< 15s), returning from hidden must refresh immediately.
  const visibleReturn = decideForegroundAutoRefresh({
    reason: 'visible',
    accountId: 'acc-1',
    targetKey: key,
    hasSessionId: true,
    hasMessages: true,
    behindPreview: false,
    lastHistoryReadAt: now - 4_000,
    lastAutoRefresh: { key, at: now - 4_000 },
    now
  })
  expect(visibleReturn.shouldRefresh).toBe(true)

  // Duplicate visible/focus bursts within 1s are still coalesced.
  const rapidRepeat = decideForegroundAutoRefresh({
    reason: 'visible',
    accountId: 'acc-1',
    targetKey: key,
    hasSessionId: true,
    hasMessages: true,
    behindPreview: false,
    lastHistoryReadAt: now,
    lastAutoRefresh: visibleReturn.nextLastAutoRefresh,
    now: now + HERMES_FOREGROUND_URGENT_FOCUS_COOLDOWN_MS - 100
  })
  expect(rapidRepeat.shouldRefresh).toBe(false)

  // Mount still skips redundant refresh when local history is fresh (< 15s).
  const freshMount = decideForegroundAutoRefresh({
    reason: 'mount',
    accountId: 'acc-1',
    targetKey: key,
    hasSessionId: true,
    hasMessages: true,
    behindPreview: false,
    lastHistoryReadAt: now - 4_000,
    now
  })
  expect(freshMount.shouldRefresh).toBe(false)
})

it('unions queued accountIds across back-to-back sessionsChanged events and drops pending on login change', async () => {
  const { changes, refresh } = fixture()
  let releaseFirst!: () => void
  const firstPending = new Promise<void>(resolve => { releaseFirst = resolve })
  refresh.mockImplementationOnce(() => firstPending).mockResolvedValue(undefined)
  try {
    changes.observe({ type: 'sessionsChanged', accountId: 'owner-a', accountIds: ['a'], sessionIds: ['one'] })
    expect(refresh).toHaveBeenCalledTimes(1)
    // While owner-a is refreshing, two separate profile events arrive before the next loop iteration.
    changes.observe({ type: 'sessionsChanged', accountId: 'owner-a', accountIds: ['a'], sessionIds: ['one'] })
    changes.observe({ type: 'sessionsChanged', accountId: 'owner-a', accountIds: ['b'], sessionIds: ['two'] })
    releaseFirst()
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(3))
    expect(refresh.mock.calls.slice(1).map(([id]) => id).sort()).toEqual(['a', 'b'])

    // Login invalidation cancels queued refreshes for that gateway.
    let releaseBlocked!: () => void
    const blocked = new Promise<void>(resolve => { releaseBlocked = resolve })
    refresh.mockClear()
    refresh.mockImplementationOnce(() => blocked).mockResolvedValue(undefined)
    changes.observe({ type: 'sessionsChanged', accountId: 'owner-a', accountIds: ['a'], sessionIds: ['one'] })
    changes.observe({ type: 'sessionsChanged', accountId: 'owner-a', accountIds: ['b'], sessionIds: ['two'] })
    invalidateHermesLogin(['owner-a', 'a', 'b'])
    releaseBlocked()
    await Promise.resolve()
    await Promise.resolve()
    expect(refresh).toHaveBeenCalledTimes(1)
  } finally {
    changes.dispose()
  }
})
