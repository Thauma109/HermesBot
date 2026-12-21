import type { PersistStorage, StorageValue } from 'zustand/middleware'

export function isQuotaExceededError(error: unknown): boolean {
  return error instanceof Error && (
    error.name === 'QuotaExceededError' ||
    error.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    error.message.includes('QuotaExceededError')
  )
}

export function safeParseKey(raw: string): string[] | undefined {
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) && parsed.every((item): item is string => typeof item === 'string')
      ? parsed
      : undefined
  } catch {
    return undefined
  }
}

type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function defaultBacking(): StorageLike | undefined {
  try {
    if (typeof window !== 'undefined' && window.localStorage) return window.localStorage
    if (typeof localStorage !== 'undefined') return localStorage
  } catch {
    /* Storage access may be blocked by environment policy. */
  }
  return undefined
}

const flushers = new Set<() => void>()
let lifecycleBound = false

function bindFlushLifecycle(): void {
  if (lifecycleBound) return
  lifecycleBound = true
  if (typeof window !== 'undefined') {
    window.addEventListener?.('beforeunload', flushAuxStorage)
    window.addEventListener?.('pagehide', flushAuxStorage)
  }
  if (typeof document !== 'undefined') {
    document.addEventListener?.('visibilitychange', flushAuxStorage)
  }
}

export function flushAuxStorage(): void {
  for (const flush of flushers) flush()
}

export function trimRecordOldest<V>(record: Record<string, V>, maxKeep: number): Record<string, V> {
  if (maxKeep <= 0) return {}
  const entries = Object.entries(record)
  if (entries.length <= maxKeep) return record
  return Object.fromEntries(entries.slice(-maxKeep))
}

export function createAuxPersistStorage<T>({
  debounceMs = 300,
  evict,
  onError,
  legacyNames = []
}: {
  debounceMs?: number
  evict?: (state: T) => Iterable<T>
  onError?: (error: unknown) => void
  legacyNames?: readonly string[]
} = {}): PersistStorage<T> & { flush: () => void } {
  bindFlushLifecycle()
  const pending = new Map<string, StorageValue<T>>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let warned = false

  const reportError = (error: unknown) => {
    if (onError) {
      onError(error)
      return
    }
    if (warned) return
    warned = true
    console.warn('[hermes-bot] auxiliary storage error:', error instanceof Error ? error.name : 'error')
  }

  const writeNow = (name: string, value: StorageValue<T>) => {
    try {
      const disk = defaultBacking()
      if (!disk) return
      const serialized = JSON.stringify(value)
      try {
        disk.setItem(name, serialized)
        return
      } catch (error) {
        if (!isQuotaExceededError(error) || !evict) throw error
        for (const candidate of evict(value.state)) {
          try {
            const compacted = JSON.stringify({ ...value, state: candidate })
            if (compacted === serialized) continue
            disk.setItem(name, compacted)
            return
          } catch (retryError) {
            if (!isQuotaExceededError(retryError)) throw retryError
          }
        }
        throw error
      }
    } catch (error) {
      reportError(error)
    }
  }

  const flush = () => {
    clearTimeout(timer)
    timer = undefined
    for (const [name, value] of pending) {
      pending.delete(name)
      writeNow(name, value)
    }
  }

  flushers.add(flush)

  return {
    flush,
    getItem(name) {
      const queued = pending.get(name)
      if (queued !== undefined) {
        pending.delete(name)
        if (pending.size === 0) {
          clearTimeout(timer)
          timer = undefined
        }
        writeNow(name, queued)
      }
      try {
        const disk = defaultBacking()
        if (!disk) return null
        let raw = disk.getItem(name)
        if (!raw) {
          for (const legacyName of legacyNames) {
            const candidate = disk.getItem(legacyName)
            if (!candidate) continue
            raw = candidate
            try {
              disk.setItem(name, candidate)
              disk.removeItem(legacyName)
            } catch {
              /* Read still succeeds even if forward write fails under quota. */
            }
            break
          }
        }
        if (!raw) return null
        return JSON.parse(raw) as StorageValue<T>
      } catch (error) {
        reportError(error)
        return null
      }
    },
    setItem(name, value) {
      if (debounceMs <= 0) {
        writeNow(name, value)
        return
      }
      pending.set(name, value)
      clearTimeout(timer)
      timer = setTimeout(flush, debounceMs)
    },
    removeItem(name) {
      pending.delete(name)
      if (pending.size === 0) {
        clearTimeout(timer)
        timer = undefined
      }
      try {
        defaultBacking()?.removeItem(name)
      } catch (error) {
        reportError(error)
      }
    }
  }
}
