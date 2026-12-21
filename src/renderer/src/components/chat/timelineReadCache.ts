import type { HermesSessionTimelineEntry, HermesSessionTimelineResult } from '@shared/ipc'
import { getBridge } from '@/lib/bridge'
import { hermesLoginVersion, onHermesLoginChange } from '@/store/hermesLogin'

export const TIMELINE_CACHE_TTL_MS = 30_000
const TIMELINE_CACHE_LIMIT = 16
const EVICTION_EPOCH_KEY_LIMIT = 256

export interface TimelineSnapshot {
  entries: HermesSessionTimelineEntry[]
  hasMore: boolean
  nextCursor: number | null
  total: number
  savedAt: number
  version: number
}

export type TimelineEvictionListener = (accountId?: string, sessionId?: string) => void

const timelineCache = new Map<string, TimelineSnapshot>()
// Accounts whose current gateway login returned 405/501 or supported: false.
// Keyed by accountId and bound to hermesLoginVersion(accountId).
const unsupportedAccounts = new Map<string, number>()
// In-flight deduplication keyed by accountId + sessionId and bound to login version + eviction epoch.
const timelineInFlight = new Map<string, { version: number; epoch: number; promise: Promise<TimelineSnapshot | undefined> }>()
const evictionListeners = new Set<TimelineEvictionListener>()

let evictionSeq = 0
let globalEvictionEpoch = 0
let keyEvictionFloor = 0
const accountEvictionEpoch = new Map<string, number>()
const keyEvictionEpoch = new Map<string, number>()

function timelineCacheKey(accountId: string, sessionId: string) {
  return `${accountId}\u0000${sessionId}`
}

function currentTimelineEpoch(accountId: string, sessionId: string): number {
  const key = timelineCacheKey(accountId, sessionId)
  return Math.max(
    globalEvictionEpoch,
    keyEvictionFloor,
    accountEvictionEpoch.get(accountId) ?? 0,
    keyEvictionEpoch.get(key) ?? 0
  )
}

function bumpKeyEvictionEpoch(key: string): void {
  evictionSeq += 1
  keyEvictionEpoch.delete(key)
  keyEvictionEpoch.set(key, evictionSeq)
  while (keyEvictionEpoch.size > EVICTION_EPOCH_KEY_LIMIT) {
    const oldestKey = keyEvictionEpoch.keys().next().value
    if (oldestKey === undefined) break
    const oldestVal = keyEvictionEpoch.get(oldestKey) ?? 0
    keyEvictionFloor = Math.max(keyEvictionFloor, oldestVal)
    keyEvictionEpoch.delete(oldestKey)
  }
}

function notifyTimelineEvicted(accountId?: string, sessionId?: string): void {
  for (const listener of [...evictionListeners]) {
    try {
      listener(accountId, sessionId)
    } catch {
      // Isolate listener errors so cache eviction always completes.
    }
  }
}

export function onTimelineEvicted(listener: TimelineEvictionListener): () => void {
  evictionListeners.add(listener)
  return () => {
    evictionListeners.delete(listener)
  }
}

export function isTimelineUnsupported(accountId: string): boolean {
  if (!accountId) return false
  const version = unsupportedAccounts.get(accountId)
  if (version === undefined) return false
  if (version !== hermesLoginVersion(accountId)) {
    unsupportedAccounts.delete(accountId)
    return false
  }
  return true
}

export function markTimelineUnsupported(accountId: string, version = hermesLoginVersion(accountId)): void {
  if (!accountId || version !== hermesLoginVersion(accountId)) return
  unsupportedAccounts.set(accountId, version)
}

export function readTimelineSnapshot(
  accountId: string,
  sessionId: string,
  now = Date.now(),
  touch = true
): TimelineSnapshot | undefined {
  const key = timelineCacheKey(accountId, sessionId)
  const snap = timelineCache.get(key)
  if (!snap) return undefined
  if (snap.version !== hermesLoginVersion(accountId) || now - snap.savedAt >= TIMELINE_CACHE_TTL_MS) {
    timelineCache.delete(key)
    return undefined
  }
  if (touch) {
    timelineCache.delete(key)
    timelineCache.set(key, snap)
  }
  return snap
}

export function saveTimelineSnapshot(
  accountId: string,
  sessionId: string,
  snapshot: Omit<TimelineSnapshot, 'savedAt' | 'version'>,
  version = hermesLoginVersion(accountId),
  now = Date.now()
): void {
  if (version !== hermesLoginVersion(accountId)) return
  const key = timelineCacheKey(accountId, sessionId)
  timelineCache.delete(key)
  timelineCache.set(key, { ...snapshot, savedAt: now, version })
  while (timelineCache.size > TIMELINE_CACHE_LIMIT) {
    const oldest = timelineCache.keys().next().value
    if (oldest === undefined) break
    timelineCache.delete(oldest)
  }
}

export function evictTimelineSnapshot(accountId?: string, sessionId?: string): void {
  if (!accountId) {
    evictionSeq += 1
    globalEvictionEpoch = evictionSeq
    accountEvictionEpoch.clear()
    keyEvictionEpoch.clear()
    timelineCache.clear()
    unsupportedAccounts.clear()
    timelineInFlight.clear()
    notifyTimelineEvicted(undefined, undefined)
    return
  }
  if (sessionId) {
    const key = timelineCacheKey(accountId, sessionId)
    bumpKeyEvictionEpoch(key)
    timelineCache.delete(key)
    timelineInFlight.delete(key)
    notifyTimelineEvicted(accountId, sessionId)
    return
  }
  evictionSeq += 1
  accountEvictionEpoch.set(accountId, evictionSeq)
  unsupportedAccounts.delete(accountId)
  const prefix = `${accountId}\u0000`
  for (const key of [...timelineCache.keys()]) {
    if (key.startsWith(prefix)) timelineCache.delete(key)
  }
  for (const key of [...timelineInFlight.keys()]) {
    if (key.startsWith(prefix)) timelineInFlight.delete(key)
  }
  for (const key of [...keyEvictionEpoch.keys()]) {
    if (key.startsWith(prefix)) keyEvictionEpoch.delete(key)
  }
  notifyTimelineEvicted(accountId, undefined)
}

export function clearTimelineCache(): void {
  evictTimelineSnapshot()
}

export async function fetchSessionTimelineSnapshot(
  accountId: string,
  sessionId: string,
  limit = 500
): Promise<TimelineSnapshot | undefined> {
  if (!accountId || !sessionId || sessionId.startsWith('draft_')) return undefined
  if (isTimelineUnsupported(accountId)) return undefined
  const cached = readTimelineSnapshot(accountId, sessionId)
  if (cached) return cached
  const rpc = getBridge()?.hermes?.rpc
  if (!rpc) return undefined
  const key = timelineCacheKey(accountId, sessionId)
  const version = hermesLoginVersion(accountId)
  const epoch = currentTimelineEpoch(accountId, sessionId)
  const existing = timelineInFlight.get(key)
  if (existing && existing.version === version && existing.epoch === epoch) return existing.promise

  const promise = (async (): Promise<TimelineSnapshot | undefined> => {
    try {
      const res = await rpc({ accountId, op: 'getSessionTimeline', sessionId, limit })
      if (hermesLoginVersion(accountId) !== version || currentTimelineEpoch(accountId, sessionId) !== epoch) {
        return undefined
      }
      if (!res?.ok) {
        if (res && (res.status === 405 || res.status === 501)) {
          markTimelineUnsupported(accountId, version)
        }
        return undefined
      }
      const data = res.data as Partial<HermesSessionTimelineResult> | undefined
      if (!data || data.supported === false) {
        markTimelineUnsupported(accountId, version)
        return undefined
      }
      const entries = Array.isArray(data.entries) ? data.entries : []
      const snapshot: Omit<TimelineSnapshot, 'savedAt' | 'version'> = {
        entries,
        hasMore: Boolean(data.pagination?.hasMore),
        nextCursor: typeof data.pagination?.nextCursor === 'number' ? data.pagination.nextCursor : null,
        total: typeof data.pagination?.total === 'number' ? data.pagination.total : entries.length
      }
      if (hermesLoginVersion(accountId) !== version || currentTimelineEpoch(accountId, sessionId) !== epoch) {
        return undefined
      }
      saveTimelineSnapshot(accountId, sessionId, snapshot, version)
      return readTimelineSnapshot(accountId, sessionId)
    } catch {
      return undefined
    }
  })().finally(() => {
    if (timelineInFlight.get(key)?.promise === promise) {
      timelineInFlight.delete(key)
    }
  })

  timelineInFlight.set(key, { version, epoch, promise })
  return promise
}

// Re-login, logout, or pointing an existing account at another gateway invalidates cached timelines immediately.
onHermesLoginChange(changed => {
  for (const key of [...timelineCache.keys()]) {
    const accountId = key.slice(0, key.indexOf('\u0000'))
    if (changed(accountId)) timelineCache.delete(key)
  }
  for (const key of [...timelineInFlight.keys()]) {
    const accountId = key.slice(0, key.indexOf('\u0000'))
    if (changed(accountId)) timelineInFlight.delete(key)
  }
  for (const accountId of [...unsupportedAccounts.keys()]) {
    if (changed(accountId)) unsupportedAccounts.delete(accountId)
  }
})
