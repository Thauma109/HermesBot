import type { HermesSessionModel } from '@shared/ipc'
import { create } from 'zustand'
import { getBridge } from '@/lib/bridge'
import { hermesLoginVersion, onHermesLoginChange } from './hermesLogin'

const pending = new Map<string, Promise<HermesSessionModel | undefined>>()
const providerKey = (accountId: string, sessionId: string) => JSON.stringify([accountId, sessionId])
const useHermesSessionProviders = create<Record<string, { accountId: string; provider: string | null; sequence: number }>>(() => ({}))
let nextSequence = 0

onHermesLoginChange(changed => {
  useHermesSessionProviders.setState(state =>
    Object.fromEntries(Object.entries(state).filter(([, entry]) => !changed(entry.accountId))), true)
})

export function useHermesSessionProvider(accountId: string, sessionId: string) {
  const key = providerKey(accountId, sessionId)
  return useHermesSessionProviders(state => state[key]?.provider)
}

function rememberSessionProvider(accountId: string, sessionId: string, provider: string | null | undefined, sequence = 0, incomplete = false) {
  const key = providerKey(accountId, sessionId)
  useHermesSessionProviders.setState(state => {
    const previous = state[key]
    if (provider === undefined && !previous) return state
    if (provider !== undefined && previous && (previous.sequence > sequence || incomplete && !provider && previous.provider)) return state
    const entries = Object.entries(state).filter(([entry]) => entry !== key)
    return Object.fromEntries(provider !== undefined ? [...entries.slice(-127), [key, { accountId, provider, sequence }]] : entries)
  }, true)
}

export function forgetHermesSessionProvider(accountId: string, sessionId: string) {
  const version = hermesLoginVersion(accountId)
  pending.delete(JSON.stringify([accountId, sessionId, version, false]))
  pending.delete(JSON.stringify([accountId, sessionId, version, true]))
  rememberSessionProvider(accountId, sessionId, undefined)
}

const modelListeners = new Set<(accountId: string, sessionId: string) => void>()

export function onHermesSessionModelChange(listener: (accountId: string, sessionId: string) => void) {
  modelListeners.add(listener)
  return () => { modelListeners.delete(listener) }
}

// A model write can finish while a pre-send read is still waiting for its reply.
export function invalidateHermesSessionModel(accountId: string, sessionId: string) {
  forgetHermesSessionProvider(accountId, sessionId)
  for (const listener of modelListeners) listener(accountId, sessionId)
}

export function readHermesSessionModel(accountId: string, sessionId: string, { skipCatalog = false, fresh = false } = {}) {
  const version = hermesLoginVersion(accountId)
  const key = JSON.stringify([accountId, sessionId, version, skipCatalog])
  const otherKey = JSON.stringify([accountId, sessionId, version, !skipCatalog])
  if (fresh) {
    pending.delete(key)
    pending.delete(otherKey)
  } else {
    const current = pending.get(key)
    if (current) return current
    if (skipCatalog) {
      const full = pending.get(otherKey)
      if (full) return full
    }
  }
  const sequence = ++nextSequence
  const active = () => hermesLoginVersion(accountId) === version && pending.get(key) === read
  const read = Promise.resolve().then(async () => {
    if (!active()) return
    const reply = await getBridge()?.hermes?.rpc({ accountId, sessionId, op: 'sessionModel', ...(skipCatalog && { skipCatalog: true }) })
    if (reply?.ok && active()) {
      const model = reply.data as HermesSessionModel
      rememberSessionProvider(accountId, sessionId, model.provider?.trim() || null, sequence, skipCatalog)
      return model
    }
  }).finally(() => { if (pending.get(key) === read) pending.delete(key) })
  pending.set(key, read)
  return read
}
