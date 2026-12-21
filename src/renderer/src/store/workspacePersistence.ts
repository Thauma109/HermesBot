import type { StorageValue } from 'zustand/middleware'
import type { ChatMessage } from '@/types'
import { createSafeStorage, rowsForPersistence, toPersistedMessageList, toPersistedMessages } from './delivery'
import { isQuotaExceededError } from './safeAuxStorage'

type MessageSlices = {
  messages: Record<string, ChatMessage[]>
  inactiveFailedMessages: Record<string, ChatMessage[]>
}

function samePersistedRows(prev: ChatMessage[] | undefined, next: ChatMessage[]): boolean {
  if (prev === next) return true
  if (!prev || prev.at(-1) !== next.at(-1)) return false
  // An edit or cancellation can change a local prompt outside the recent history window.
  const before = rowsForPersistence(prev)
  const after = rowsForPersistence(next)
  return before.length === after.length && before.every((row, i) => row === after[i])
}

export interface WorkspacePersistenceOptions {
  onReadError?: (error: unknown) => void
  throwOnReadError?: boolean
}

// Commit the manifest only after all changed histories are on disk. Its previous
// references remain valid if a write fails before the new manifest is saved.
export function createWorkspacePersistence<State extends MessageSlices>(
  onError: (error: unknown) => void,
  legacyNames: readonly string[] = [],
  options?: WorkspacePersistenceOptions
) {
  type Saved = StorageValue<State> & { history?: Record<string, string> }
  const backing = () => typeof localStorage === 'undefined' ? undefined : localStorage
  let references: Record<string, string> = {}
  let committed: State['messages'] = {}
  let committedManifestJson: string | undefined
  let legacyKeysToClean: string[] = []
  let pending: { name: string; value: StorageValue<State> } | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  const remove = (disk: Storage, keys: Iterable<string>) => {
    for (const key of keys) {
      try { disk.removeItem?.(key) } catch { /* The committed manifest is still valid. */ }
    }
  }
  const flush = () => {
    clearTimeout(timer)
    timer = undefined
    const job = pending
    pending = undefined
    const disk = backing()
    if (!job || !disk) return
    const { name, value } = job
    const { messages, inactiveFailedMessages, ...metadata } = value.state
    const next = new Map<string, string>()
    const staged: string[] = []
    const state = { ...metadata, messages: {}, inactiveFailedMessages: toPersistedMessages(inactiveFailedMessages) }
    try {
      for (const [id, list] of Object.entries(messages)) {
        const previous = references[id]
        if (previous && samePersistedRows(committed[id], list)) {
          next.set(id, previous)
          continue
        }
        const prefix = `${name}:history:${encodeURIComponent(id)}:`
        const key = `${prefix}${previous === `${prefix}a` ? 'b' : 'a'}`
        disk.setItem(key, JSON.stringify(toPersistedMessageList(list)))
        staged.push(key)
        next.set(id, key)
      }
      const manifestJson = JSON.stringify({ version: value.version, state, history: Object.fromEntries(next) })
      if (staged.length === 0 && manifestJson === committedManifestJson) {
        committed = messages
        return
      }
      disk.setItem(name, manifestJson)
      committedManifestJson = manifestJson
      if (legacyKeysToClean.length > 0) {
        remove(disk, legacyKeysToClean)
        legacyKeysToClean = []
      }
    } catch (error) {
      remove(disk, staged)
      if (!isQuotaExceededError(error)) {
        onError(error)
        return
      }
      // Replace one existing storage value atomically. Trying the largest old
      // shard as well as the manifest avoids needing room for two full copies.
      // The old manifest already points at that shard, even across a crash.
      const slots = Object.entries(references)
      let largest: [string, string] | undefined
      let maxLength = 0
      try {
        for (const entry of slots) {
          const length = disk.getItem(entry[1])?.length ?? 0
          if (length > maxLength) { maxLength = length; largest = entry }
        }
      } catch (readError) {
        onError(readError)
        return
      }
      let writtenSlot: string | undefined
      const write = (key: string, snapshot: string) => {
        try {
          disk.setItem(key, snapshot)
          writtenSlot = key
        } catch (writeError) {
          if (!largest || !isQuotaExceededError(writeError)) throw writeError
          disk.setItem(largest[1], snapshot)
          writtenSlot = largest[1]
        }
      }
      createSafeStorage(() => ({
        getItem: key => disk.getItem(key), removeItem: key => disk.removeItem(key), setItem: write
      }), onError).setItem(name, () => JSON.stringify({
        version: value.version, state: { ...state, messages: toPersistedMessages(messages) }
      }))
      if (writtenSlot) {
        remove(disk, slots.map(([, key]) => key).filter(key => key !== writtenSlot))
        if (legacyKeysToClean.length > 0) {
          remove(disk, legacyKeysToClean)
          legacyKeysToClean = []
        }
        references = largest && writtenSlot === largest[1] ? Object.fromEntries([largest]) : {}
        committed = {}
        committedManifestJson = undefined
      }
      return
    }
    const retained = new Set(next.values())
    remove(disk, Object.values(references).filter(key => !retained.has(key)))
    references = Object.fromEntries(next)
    committed = messages
  }

  return {
    flush,
    getItem(name: string): StorageValue<State> | null {
      flush()
      try {
        const disk = backing()
        if (!disk) return null
        let sourceName = name
        let raw = disk.getItem(name)
        let fromLegacy = false
        if (!raw) {
          for (const legacyName of legacyNames) {
            const candidate = disk.getItem(legacyName)
            if (candidate) {
              sourceName = legacyName
              raw = candidate
              fromLegacy = true
              break
            }
          }
        }
        if (!raw) return null
        const parsed: unknown = JSON.parse(raw)
        if (
          !parsed ||
          typeof parsed !== 'object' ||
          Array.isArray(parsed) ||
          !('state' in parsed) ||
          !parsed.state ||
          typeof parsed.state !== 'object' ||
          Array.isArray(parsed.state)
        ) {
          throw new Error('Invalid persisted workspace manifest')
        }
        const saved = parsed as Saved
        const entries = Object.entries(saved.history ?? {}).filter(([, key]) =>
          typeof key === 'string' && key.startsWith(`${sourceName}:history:`))
        if (fromLegacy) {
          legacyKeysToClean = [sourceName, ...entries.map(([, key]) => key)]
          references = {}
        } else {
          references = Object.fromEntries(entries)
        }
        const lists: Array<[string, ChatMessage[]]> = []
        for (const [id, key] of entries) {
          try {
            const rows: unknown = JSON.parse(disk.getItem(key) ?? 'null')
            if (Array.isArray(rows)) lists.push([id, rows])
            else if (rows && typeof rows === 'object' && 'state' in rows &&
                rows.state && typeof rows.state === 'object' && 'messages' in rows.state) {
              // A quota fallback committed the complete snapshot in this slot.
              references = fromLegacy ? {} : { [id]: key }
              committed = {}
              committedManifestJson = undefined
              return rows as Saved
            }
          } catch { /* One damaged slice should not hide the workspace. */ }
        }
        committed = fromLegacy ? {} : Object.fromEntries(lists)
        const restoredMessages = Object.fromEntries(lists)
        return { version: saved.version, state: { ...saved.state, messages: { ...saved.state.messages, ...restoredMessages } } }
      } catch (error) {
        onError(error)
        options?.onReadError?.(error)
        if (options?.throwOnReadError) throw error
        return null
      }
    },
    setItem(name: string, value: StorageValue<State>) {
      pending = { name, value }
      clearTimeout(timer)
      timer = setTimeout(flush, 350)
    },
    removeItem(name: string) {
      clearTimeout(timer)
      timer = undefined
      pending = undefined
      const disk = backing()
      try {
        disk?.removeItem?.(name)
        if (disk) remove(disk, Object.values(references))
        references = {}
        committed = {}
        committedManifestJson = undefined
      } catch (error) { onError(error) }
    }
  }
}
