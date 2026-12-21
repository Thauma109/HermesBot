import { useEffect, useState } from 'react'
import { isHermesImageData } from '@shared/hermesChatImages'
import { getBridge } from '@/lib/bridge'
import { hermesLoginVersion, onHermesLoginChange, useHermesLoginVersion } from '@/store/hermesLogin'
import { safeParseKey } from '@/store/safeAuxStorage'

// Keep recent authenticated previews in this renderer only. Each conversation and login owns its own entries.
const previews = new Map<string, { src: string; expires: number }>()
const pending = new Map<string, Promise<string | undefined>>()
const clearedEpochs = new Map<string, number>()
const inFlightByScope = new Map<string, number>()
const maxChars = 24 * 1024 * 1024
let cachedChars = 0
let globalEpoch = 0
let nextEpoch = 0

function scopeKey(accountId: string, sessionId: string) {
  return JSON.stringify([accountId, sessionId])
}

function currentScopeEpoch(accountId: string, sessionId: string) {
  return Math.max(globalEpoch, clearedEpochs.get(scopeKey(accountId, sessionId)) ?? 0)
}

export function hermesChatImageClearedEpochCount(): number {
  return clearedEpochs.size
}

function forget(key: string) {
  const entry = previews.get(key)
  if (entry && previews.delete(key)) cachedChars -= entry.src.length
}

/** Pure read for render: never mutates the LRU map during render. */
function peekCached(key: string): string | undefined {
  if (!key) return undefined
  const entry = previews.get(key)
  if (!entry || entry.expires <= Date.now()) return undefined
  return entry.src
}

/** Effect-only LRU touch and expiry cleanup. */
function touchCached(key: string): string | undefined {
  if (!key) return undefined
  const entry = previews.get(key)
  if (!entry) return undefined
  if (entry.expires <= Date.now()) {
    forget(key)
    return undefined
  }
  previews.delete(key)
  previews.set(key, entry)
  return entry.src
}

export function clearHermesChatImageCache(accountId?: string, sessionId?: string): void {
  if (!accountId) {
    globalEpoch = ++nextEpoch
    previews.clear()
    pending.clear()
    clearedEpochs.clear()
    cachedChars = 0
    return
  }
  if (sessionId) {
    const scope = scopeKey(accountId, sessionId)
    if ((inFlightByScope.get(scope) ?? 0) > 0) {
      clearedEpochs.set(scope, ++nextEpoch)
    } else {
      clearedEpochs.delete(scope)
    }
  } else {
    for (const scope of [...clearedEpochs.keys()]) {
      const parsed = safeParseKey(scope)
      if (!parsed || parsed[0] === accountId) {
        if (!inFlightByScope.has(scope)) clearedEpochs.delete(scope)
      }
    }
    for (const scope of inFlightByScope.keys()) {
      const parsed = safeParseKey(scope)
      if (parsed?.[0] === accountId) {
        clearedEpochs.set(scope, ++nextEpoch)
      }
    }
  }
  for (const key of [...previews.keys()]) {
    const parsed = safeParseKey(key)
    if (!parsed) {
      forget(key)
      continue
    }
    const [accId, , sessId] = parsed
    if (accId === accountId && (!sessionId || sessId === sessionId)) forget(key)
  }
  for (const key of [...pending.keys()]) {
    const parsed = safeParseKey(key)
    if (!parsed) {
      pending.delete(key)
      continue
    }
    const [accId, , sessId] = parsed
    if (accId === accountId && (!sessionId || sessId === sessionId)) pending.delete(key)
  }
}

onHermesLoginChange(changed => {
  for (const key of [...previews.keys()]) {
    const parsed = safeParseKey(key)
    if (!parsed || changed(parsed[0] ?? '')) forget(key)
  }
  for (const key of [...pending.keys()]) {
    const parsed = safeParseKey(key)
    if (!parsed || changed(parsed[0] ?? '')) pending.delete(key)
  }
  for (const scope of [...clearedEpochs.keys()]) {
    const parsed = safeParseKey(scope)
    if (!parsed || changed(parsed[0] ?? '')) clearedEpochs.delete(scope)
  }
})

function read(
  key: string,
  accountId: string,
  sessionId: string,
  source: string,
  loginVersion: number,
  messageId?: string
) {
  const active = pending.get(key)
  if (active) return active
  const scope = scopeKey(accountId, sessionId)
  inFlightByScope.set(scope, (inFlightByScope.get(scope) ?? 0) + 1)
  const epoch = currentScopeEpoch(accountId, sessionId)
  const request = (async () => {
    const response = await getBridge()?.hermes?.rpc({
      accountId,
      sessionId,
      source,
      ...(messageId ? { messageId } : {}),
      op: 'chatImage'
    })
    const data = response?.ok ? (response.data as { dataUrl?: unknown })?.dataUrl : undefined
    if (!isHermesImageData(data)) return
    if (hermesLoginVersion(accountId) !== loginVersion || currentScopeEpoch(accountId, sessionId) !== epoch) return
    forget(key)
    previews.set(key, { src: data, expires: Date.now() + 5 * 60_000 })
    cachedChars += data.length
    while (cachedChars > maxChars || previews.size > 48) forget(previews.keys().next().value!)
    return data
  })().finally(() => {
    if (pending.get(key) === request) pending.delete(key)
    const remaining = (inFlightByScope.get(scope) ?? 1) - 1
    if (remaining <= 0) {
      inFlightByScope.delete(scope)
      clearedEpochs.delete(scope)
    } else {
      inFlightByScope.set(scope, remaining)
    }
  })
  pending.set(key, request)
  return request
}

export function useHermesChatImage(accountId?: string, sessionId?: string, source?: string, messageId?: string) {
  const loginVersion = useHermesLoginVersion(accountId ?? '')
  const trimmedMessageId = messageId?.trim() || undefined
  const key = source && accountId && sessionId
    ? JSON.stringify(
        trimmedMessageId
          ? [accountId, String(loginVersion), sessionId, source, trimmedMessageId]
          : [accountId, String(loginVersion), sessionId, source]
      )
    : ''
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ key: string; attempt: number; src?: string }>()
  const match = result?.key === key && result.attempt === attempt
  const src = match ? result.src : peekCached(key)
  useEffect(() => {
    if (!key || !accountId || !sessionId || !source) return
    let disposed = false
    const complete = (value?: string) => { if (!disposed) setResult({ key, attempt, src: value }) }
    const ready = touchCached(key)
    if (ready) complete(ready)
    else void read(key, accountId, sessionId, source, loginVersion, trimmedMessageId).then(complete, () => complete())
    return () => { disposed = true }
  }, [key, accountId, sessionId, source, trimmedMessageId, attempt, loginVersion])
  return {
    src, failed: Boolean(key && match && !src),
    retry: () => { forget(key); setAttempt(n => n + 1) },
    fail: () => { forget(key); setResult({ key, attempt }) }
  }
}
