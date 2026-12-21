import { beforeEach, describe, expect, it } from 'vitest'
import { buildApprovalReceiptScope } from './HermesChatApprovals'
import {
  clearTimelineCache,
  evictTimelineSnapshot,
  isTimelineUnsupported,
  markTimelineUnsupported,
  readTimelineSnapshot,
  saveTimelineSnapshot,
  TIMELINE_CACHE_TTL_MS
} from './timelineReadCache'
import { useBotStore } from '@/store/botStore'
import { clarifyRecordScope } from '@/store/hermesClarifyRecords'
import { hermesLoginVersion, invalidateHermesLogin } from '@/store/hermesLogin'

describe('C1: approval/clarify receipt scope isolation', () => {
  it('files receipts under the originating session scope instead of a newly switched session on the same bot', () => {
    const originScope = buildApprovalReceiptScope('bot-1', 'acc-1', 'sess-old', undefined)
    const switchedScope = clarifyRecordScope({
      id: 'bot-1',
      activeAccountId: 'acc-1',
      activeSessionId: 'sess-new',
      hermesSessionKey: undefined
    })
    expect(originScope).not.toBe(switchedScope)
    expect(originScope).toBe(
      clarifyRecordScope({
        id: 'bot-1',
        activeAccountId: 'acc-1',
        activeSessionId: 'sess-old',
        hermesSessionKey: undefined
      })
    )
  })
})

describe('Timeline SWR cache', () => {
  beforeEach(() => {
    clearTimelineCache()
  })

  it('returns fresh snapshots within TTL, expires after TTL, and invalidates immediately on login change', () => {
    const version = hermesLoginVersion('acc-tl')
    saveTimelineSnapshot(
      'acc-tl',
      'sess-1',
      {
        entries: [{ rowId: 10, preview: 'hello', timestamp: 1000 }],
        hasMore: false,
        nextCursor: null,
        total: 1
      },
      version,
      10_000
    )

    expect(readTimelineSnapshot('acc-tl', 'sess-1', 15_000)?.entries).toHaveLength(1)
    expect(readTimelineSnapshot('acc-tl', 'sess-1', 10_000 + TIMELINE_CACHE_TTL_MS)).toBeUndefined()

    // Re-populate and verify login invalidation drops cache immediately
    saveTimelineSnapshot(
      'acc-tl',
      'sess-1',
      {
        entries: [{ rowId: 11, preview: 'before relogin', timestamp: 2000 }],
        hasMore: false,
        nextCursor: null,
        total: 1
      },
      hermesLoginVersion('acc-tl'),
      20_000
    )
    expect(readTimelineSnapshot('acc-tl', 'sess-1', 21_000)?.entries[0]?.preview).toBe('before relogin')

    invalidateHermesLogin(['acc-tl'])
    expect(readTimelineSnapshot('acc-tl', 'sess-1', 21_000)).toBeUndefined()

    // Stale in-flight write from old login version must be ignored
    saveTimelineSnapshot(
      'acc-tl',
      'sess-1',
      {
        entries: [{ rowId: 12, preview: 'stale', timestamp: 3000 }],
        hasMore: false,
        nextCursor: null,
        total: 1
      },
      version,
      22_000
    )
    expect(readTimelineSnapshot('acc-tl', 'sess-1', 22_000)).toBeUndefined()
  })

  it('evicts cached timeline entries when clearHermesSessionCache runs on session deletion', () => {
    const version = hermesLoginVersion('acc-del')
    saveTimelineSnapshot(
      'acc-del',
      'sess-a',
      { entries: [{ rowId: 1, preview: 'keep-me', timestamp: 1000 }], hasMore: false, nextCursor: null, total: 1 },
      version,
      10_000
    )
    saveTimelineSnapshot(
      'acc-del',
      'sess-b',
      { entries: [{ rowId: 2, preview: 'delete-me', timestamp: 1000 }], hasMore: false, nextCursor: null, total: 1 },
      version,
      10_000
    )

    useBotStore.getState().clearHermesSessionCache('acc-del', 'sess-b')
    expect(readTimelineSnapshot('acc-del', 'sess-b', 11_000)).toBeUndefined()
    expect(readTimelineSnapshot('acc-del', 'sess-a', 11_000)?.entries[0]?.preview).toBe('keep-me')
  })

  it('binds unsupported-gateway cache to login version and clears on relogin/switch/evict/clear', () => {
    const oldVersion = hermesLoginVersion('acc-unsup')
    expect(isTimelineUnsupported('acc-unsup')).toBe(false)

    markTimelineUnsupported('acc-unsup', oldVersion)
    expect(isTimelineUnsupported('acc-unsup')).toBe(true)

    // Session-level eviction does not touch account-level unsupported flag
    evictTimelineSnapshot('acc-unsup', 'sess-1')
    expect(isTimelineUnsupported('acc-unsup')).toBe(true)

    // Account-level eviction clears unsupported flag
    evictTimelineSnapshot('acc-unsup')
    expect(isTimelineUnsupported('acc-unsup')).toBe(false)

    // Re-mark and invalidate via login change (logout / relogin / switch gateway)
    markTimelineUnsupported('acc-unsup', hermesLoginVersion('acc-unsup'))
    expect(isTimelineUnsupported('acc-unsup')).toBe(true)
    invalidateHermesLogin(['acc-unsup'])
    expect(isTimelineUnsupported('acc-unsup')).toBe(false)

    // Stale in-flight 501 response from old login version must be ignored
    markTimelineUnsupported('acc-unsup', oldVersion)
    expect(isTimelineUnsupported('acc-unsup')).toBe(false)

    // clearTimelineCache clears unsupported accounts too
    markTimelineUnsupported('acc-unsup', hermesLoginVersion('acc-unsup'))
    expect(isTimelineUnsupported('acc-unsup')).toBe(true)
    clearTimelineCache()
    expect(isTimelineUnsupported('acc-unsup')).toBe(false)
  })
})
