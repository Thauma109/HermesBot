// Gateway settings panels remount on every tab switch. Keep their last payload briefly so a
// returning tab paints immediately instead of flashing an empty loading state.
//
// The account id is not enough to identify a gateway: editing an existing gateway points the same
// account id at a new base URL, so a response from the old login must never be reused.
import { hermesLoginVersion, onHermesLoginChange } from '@/store/hermesLogin'

export const GATEWAY_SETTINGS_CACHE_TTL_MS = 30_000
export const GATEWAY_SETTINGS_REVALIDATE_AFTER_MS = 10_000
const CACHE_LIMIT = 32

type CacheEntry = { value: unknown; savedAt: number; version: number }

const entries = new Map<string, CacheEntry>()

export function gatewaySettingsCacheKey(accountId: string, op: string) {
  return `${accountId}\u0000${op}`
}

export function readGatewaySettingsCache<T>(
  accountId: string,
  op: string,
  now = Date.now()
): { value: T; ageMs: number } | undefined {
  const entry = entries.get(gatewaySettingsCacheKey(accountId, op))
  if (!entry) return undefined
  if (entry.version !== hermesLoginVersion(accountId)) {
    entries.delete(gatewaySettingsCacheKey(accountId, op))
    return undefined
  }
  const ageMs = Math.max(0, now - entry.savedAt)
  if (ageMs > GATEWAY_SETTINGS_CACHE_TTL_MS) return undefined
  return { value: entry.value as T, ageMs }
}

export function saveGatewaySettingsCache(
  accountId: string,
  op: string,
  value: unknown,
  now = Date.now()
) {
  const key = gatewaySettingsCacheKey(accountId, op)
  entries.delete(key)
  entries.set(key, { value, savedAt: now, version: hermesLoginVersion(accountId) })
  while (entries.size > CACHE_LIMIT) {
    const oldest = entries.keys().next().value
    if (oldest === undefined) break
    entries.delete(oldest)
  }
}

export function clearGatewaySettingsCache(accountId?: string) {
  if (accountId === undefined) {
    entries.clear()
    return
  }
  const prefix = `${accountId}\u0000`
  for (const key of entries.keys()) if (key.startsWith(prefix)) entries.delete(key)
}

// A re-login, or pointing an existing account at another gateway, bumps the version; drop the old
// payloads right away instead of waiting for the next read to notice.
onHermesLoginChange(changed => {
  for (const key of [...entries.keys()]) {
    if (changed(key.slice(0, key.indexOf('\u0000')))) entries.delete(key)
  }
})
