import { useCallback, useEffect, useRef, useState } from 'react'
import { hermesLoginVersion, onHermesLoginChange, useHermesLoginVersion } from '@/store/hermesLogin'
import {
  GATEWAY_SETTINGS_REVALIDATE_AFTER_MS,
  gatewaySettingsCacheKey,
  readGatewaySettingsCache,
  saveGatewaySettingsCache
} from './gatewaySettingsCache'
import { acceptCapabilityRead, onCapabilityChange } from './gatewayCapabilityWrites'
import { gatewayError as message, gatewayRpc } from './hermesGatewayData'

// One account+op cache key can have two live consumers at once (a settings tab and the Manage tab
// section it overlays). An optimistic write is the user's newest intent, so it must also invalidate
// replies that another instance had already sent, or the cache is rolled back to the pre-write value.
// Only local writes bump this: a server payload is not a write, and bumping on one would throw away
// a concurrent reply from the other live instance (it would sit at `data=undefined` for good).
const writeRevisions = new Map<string, number>()
const revisionOf = (key: string) => writeRevisions.get(key) ?? 0
const bumpRevision = (key: string) => writeRevisions.set(key, revisionOf(key) + 1)

onCapabilityChange(({ key, source }) => {
  if (source === 'write') bumpRevision(key)
})

onHermesLoginChange(changed => {
  for (const key of [...writeRevisions.keys()]) {
    if (changed(key.slice(0, key.indexOf('\u0000')))) writeRevisions.delete(key)
  }
})

export type GatewayDataOp = 'models' | 'listAuxiliaryModels' | 'skills' | 'toolsets' | 'mcpServers'

/**
 * Reads one gateway list, painting the last payload for this account+op immediately and revalidating
 * in the background. Shared by the settings tabs and the Manage Bot inspector so both read the same
 * snapshot instead of each refetching on every remount.
 */
export function useGatewayData<T>(accountId: string, op: GatewayDataOp) {
  const loginVersion = useHermesLoginVersion(accountId)
  // Effort-only writes also submit the route. Never enable this editor from
  // a prior visit's model while a newer auxiliary snapshot is still arriving.
  const cached = op === 'listAuxiliaryModels' ? undefined : readGatewaySettingsCache<T>(accountId, op)
  const [data, setDataState] = useState<T | undefined>(cached?.value)
  const [error, setError] = useState('')
  // A failed background revalidation must never disable controls that still show good data:
  // keep it separate from `error`, which callers treat as "nothing usable to show".
  const [staleError, setStaleError] = useState('')
  const [writeNotice, setWriteNotice] = useState('')
  const [loading, setLoading] = useState(cached === undefined)
  const dataRef = useRef<T | undefined>(cached?.value)
  const generation = useRef(0)
  const lastLoginVersion = useRef(loginVersion)
  useEffect(() => {
    setWriteNotice('')
    return onCapabilityChange(({ key, rows, notice }) => {
      if (key !== gatewaySettingsCacheKey(accountId, op) || hermesLoginVersion(accountId) !== loginVersion) return
      dataRef.current = rows as T
      setDataState(dataRef.current)
      setError('')
      setStaleError('')
      if (notice !== undefined) setWriteNotice(notice)
    })
  }, [accountId, op, loginVersion])
  const setData = useCallback((next: T | undefined | ((current: T | undefined) => T | undefined)) => {
    bumpRevision(gatewaySettingsCacheKey(accountId, op))
    setDataState(current => {
      const value = typeof next === 'function' ? (next as (current: T | undefined) => T | undefined)(current) : next
      dataRef.current = value
      if (value !== undefined && op !== 'listAuxiliaryModels') saveGatewaySettingsCache(accountId, op, value)
      return value
    })
  }, [accountId, op])
  const reload = useCallback(async (silent = false) => {
    const request = ++generation.current
    const key = gatewaySettingsCacheKey(accountId, op)
    const writesAtStart = revisionOf(key)
    const loginAtStart = hermesLoginVersion(accountId)
    if (!silent) setLoading(true)
    setError('')
    setStaleError('')
    try {
      const next = await gatewayRpc<T>({ accountId, op })
      if (generation.current !== request) return
      // Pointing the account at another gateway bumps the login version mid-flight; that response
      // describes the previous gateway, so neither show it nor cache it.
      if (hermesLoginVersion(accountId) !== loginAtStart) return
      // Anything written locally while this request was in flight is newer than `next`.
      if (revisionOf(key) !== writesAtStart || !acceptCapabilityRead(key, next)) {
        // A local write already describes this key: adopt the cached value so this panel is not
        // left with no data and no pending request.
        const entry = readGatewaySettingsCache<T>(accountId, op)
        if (entry) {
          setDataState(entry.value)
          dataRef.current = entry.value
        }
        return
      }
      // The gateway payload is not a local write: apply it without bumping the revision, so a
      // concurrent reply from another live instance is not thrown away.
      setWriteNotice('')
      setDataState(next)
      dataRef.current = next
      if (op !== 'listAuxiliaryModels') saveGatewaySettingsCache(accountId, op, next)
      return next
    } catch (err) {
      if (generation.current === request && hermesLoginVersion(accountId) === loginAtStart && revisionOf(key) === writesAtStart) {
        // Keep the cached payload on screen; only report it as blocking when there is nothing to show.
        if (dataRef.current !== undefined) setStaleError(message(err))
        else setError(message(err))
      }
    } finally {
      // A silent refresh can supersede a user-initiated one and inherits its loading state.
      if (generation.current === request) setLoading(false)
    }
  }, [accountId, op])
  useEffect(() => {
    if (lastLoginVersion.current !== loginVersion) {
      lastLoginVersion.current = loginVersion
      setDataState(undefined)
      dataRef.current = undefined
      setError('')
      setStaleError('')
    }
    const entry = readGatewaySettingsCache<T>(accountId, op)
    if (!entry || op === 'listAuxiliaryModels') void reload()
    else if (entry.ageMs >= GATEWAY_SETTINGS_REVALIDATE_AFTER_MS) void reload(true)
    return () => { generation.current++ }
  }, [accountId, op, loginVersion, reload])
  return { data, error, staleError, loading, reload, setData, writeNotice, loginVersion }
}
