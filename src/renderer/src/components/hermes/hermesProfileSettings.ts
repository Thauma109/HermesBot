import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { GATEWAY_SETTINGS_REVALIDATE_AFTER_MS, readGatewaySettingsCache, saveGatewaySettingsCache } from './gatewaySettingsCache'
import type { HermesSettingValues } from '@shared/hermesSettings'
import { t } from '@/lib/i18n'
import { hermesLoginVersion, onHermesLoginChange } from '@/store/hermesLogin'
import { gatewayError, gatewayRpc } from './hermesGatewayData'

/**
 * Shared, per-Profile cache for `profileSettings`.
 *
 * The composer warms the active Profile before the "+" menu opens. The menu paints the
 * last values immediately while a stale snapshot is refreshed in the background.
 */
export interface ProfileSettingsSnapshot {
  data?: HermesSettingValues
  error?: string
  revalidating: boolean
}

type Entry = {
  version: number
  revision: number
  snapshot: ProfileSettingsSnapshot
  lastCheckedAt?: number
  request?: Promise<HermesSettingValues>
}

const EMPTY: ProfileSettingsSnapshot = { revalidating: false }
const REVALIDATE_AFTER_MS = 60_000
const entries = new Map<string, Entry>()
const listeners = new Set<() => void>()

function entryFor(accountId: string, version: number): Entry {
  const previous = entries.get(accountId)
  if (previous?.version === version) return previous
  const entry = { version, revision: 0, snapshot: EMPTY }
  entries.set(accountId, entry)
  return entry
}

/** Replaces the snapshot identity so `useSyncExternalStore` re-renders exactly once per change. */
function patch(entry: Entry, update: Partial<ProfileSettingsSnapshot>): void {
  entry.snapshot = { ...entry.snapshot, ...update }
  for (const listener of listeners) listener()
}

onHermesLoginChange(changed => {
  let removed = false
  for (const accountId of entries.keys()) if (changed(accountId)) removed = entries.delete(accountId) || removed
  if (removed) for (const listener of listeners) listener()
})

export function subscribeProfileSettings(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function peekProfileSettings(accountId: string, version: number): ProfileSettingsSnapshot {
  const entry = entries.get(accountId)
  return entry?.version === version ? entry.snapshot : EMPTY
}

/** A local edit or its confirmed result supersedes earlier background reads. */
export function primeProfileSettings(accountId: string, version: number, data: HermesSettingValues): void {
  if (hermesLoginVersion(accountId) !== version) return
  const entry = entryFor(accountId, version)
  entry.revision++
  entry.lastCheckedAt = Date.now()
  saveGatewaySettingsCache(accountId, 'profileSettings', data)
  patch(entry, { data, error: undefined, revalidating: false })
}

/**
 * Reads `profileSettings`, de-duplicating concurrent callers.
 *
 * With cached values a failure keeps the last known data (and exposes the message), so the
 * approval-mode menu keeps working offline instead of going blank.
 */
export function loadProfileSettings(accountId: string, version: number): Promise<HermesSettingValues> {
  if (hermesLoginVersion(accountId) !== version) return Promise.reject(new Error(t('网关连接已更改')))
  const entry = entryFor(accountId, version)
  if (entry.request) return entry.request
  const revision = entry.revision
  const current = () => entries.get(accountId) === entry && entry.revision === revision
  entry.lastCheckedAt = Date.now()
  const request = gatewayRpc<HermesSettingValues>({ accountId, op: 'profileSettings' })
    .then(data => {
      if (current()) {
        saveGatewaySettingsCache(accountId, 'profileSettings', data)
        patch(entry, { data, error: undefined, revalidating: false })
      }
      return data
    })
    .catch(error => {
      if (current()) patch(entry, { error: gatewayError(error), revalidating: false })
      throw error
    })
    .finally(() => {
      if (entry.request === request) entry.request = undefined
    })
  entry.request = request
  if (current()) patch(entry, { revalidating: true, error: undefined })
  return request
}

export async function recheckProfileSettings(accountId: string, version: number) {
  const entry = entries.get(accountId)
  if (!entry || entry.version !== version) return
  const revision = entry.revision
  if (entry.request) await entry.request.catch(() => undefined)
  if (entries.get(accountId) === entry && entry.revision === revision) {
    await loadProfileSettings(accountId, version).catch(() => undefined)
  }
}

/** Warms the active Profile and rate-limits background revalidation on repeat visits. */
export function prefetchProfileSettings(accountId: string, version = hermesLoginVersion(accountId)): void {
  if (hermesLoginVersion(accountId) !== version) return
  const entry = entries.get(accountId)
  if (entry?.version === version && (entry.request ||
    (entry.lastCheckedAt !== undefined && Date.now() - entry.lastCheckedAt < REVALIDATE_AFTER_MS))) return
  void loadProfileSettings(accountId, version).catch(() => undefined)
}

export function useProfileSettings(accountId: string, version: number): ProfileSettingsSnapshot {
  return useSyncExternalStore(
    subscribeProfileSettings,
    () => peekProfileSettings(accountId, version),
    () => peekProfileSettings(accountId, version)
  )
}

/** Settings and the approval menu share request ownership, optimistic edits and rollbacks. */
export function useProfileSettingsForm(accountId: string, version: number) {
  const snapshot = useProfileSettings(accountId, version)
  const [refreshing, setRefreshing] = useState(false)
  const data = readGatewaySettingsCache<HermesSettingValues>(accountId, 'profileSettings')?.value ?? snapshot.data
  const reload = useCallback(async (silent = false) => {
    if (!silent) setRefreshing(true)
    try {
      await loadProfileSettings(accountId, version)
    } catch { /* The shared snapshot owns the error. */ }
    finally { if (!silent) setRefreshing(false) }
  }, [accountId, version])
  useEffect(() => {
    const cached = readGatewaySettingsCache(accountId, 'profileSettings')
    if (!cached || cached.ageMs >= GATEWAY_SETTINGS_REVALIDATE_AFTER_MS) void reload(true)
  }, [accountId, version, reload])
  return {
    data, reload,
    loading: refreshing || (!data && !snapshot.error),
    error: data ? undefined : snapshot.error,
    staleError: data ? snapshot.error : undefined
  }
}
