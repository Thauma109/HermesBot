import { useCallback, useEffect, useState } from 'react'
import type { HermesRpcRequest } from '@shared/ipc'
import { getBridge } from '@/lib/bridge'
import { localizeText, t } from '@/lib/i18n'
import { hermesLoginVersion, onHermesLoginChange } from '@/store/hermesLogin'

export function useSafeHermesLoginVersion(accountId: string): number {
  const [version, setVersion] = useState(() => hermesLoginVersion(accountId))
  useEffect(() => {
    setVersion(hermesLoginVersion(accountId))
    return onHermesLoginChange(changed => {
      if (changed(accountId)) setVersion(hermesLoginVersion(accountId))
    })
  }, [accountId])
  const live = hermesLoginVersion(accountId)
  return version === live ? version : live
}

export function extractGatewayRpcError(message: string, body?: string, fallback?: string): string {
  const base = localizeText(message?.trim() || fallback || t('Hermes 网关操作失败'))
  if (!body) return base
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>
    if (Array.isArray(parsed.detail)) {
      const items = parsed.detail
        .map(entry => {
          if (typeof entry === 'string') return localizeText(entry)
          if (entry && typeof entry === 'object') {
            const msg = (entry as { msg?: unknown }).msg
            const loc = Array.isArray((entry as { loc?: unknown }).loc)
              ? (entry as { loc: unknown[] }).loc.map(String).join('.')
              : ''
            if (typeof msg === 'string' && msg.trim()) {
              return loc ? `${loc}: ${localizeText(msg.trim())}` : localizeText(msg.trim())
            }
          }
          return ''
        })
        .filter(Boolean)
      if (items.length > 0) return `${base}: ${items.join(t('；'))}`
    }
    const detail = [parsed.detail, parsed.message, parsed.error]
      .find((item): item is string => typeof item === 'string' && item.trim().length > 0)
    if (detail && !base.includes(detail.trim())) {
      return `${base}: ${localizeText(detail.trim())}`
    }
  } catch {
    const trimmed = body.trim()
    if (trimmed && !base.includes(trimmed) && trimmed.length <= 240) {
      return `${base}: ${localizeText(trimmed)}`
    }
  }
  return base
}

export async function gatewayRpc<T>(request: HermesRpcRequest): Promise<T> {
  const bridge = getBridge()?.hermes
  if (!bridge) throw new Error(t('Hermes 网关连接不可用'))
  const result = await bridge.rpc(request)
  if (!result.ok) throw new Error(localizeText(result.message))
  return result.data as T
}

export function gatewayError(error: unknown): string {
  return error instanceof Error ? localizeText(error.message) : t('Hermes 网关操作失败')
}

export function useGatewayQuery<T>(read: () => Promise<T>) {
  const [request, setRequest] = useState(0)
  const [result, setResult] = useState<{
    read: () => Promise<T>
    request: number
    data?: T
    error?: string
  }>()
  const refresh = useCallback(() => setRequest(value => value + 1), [])
  const updateData = useCallback((update: (current: T) => T) => {
    setResult(previous => previous?.read === read && previous.data !== undefined
      ? { ...previous, data: update(previous.data) } : previous)
  }, [read])

  useEffect(() => {
    let current = true
    void read().then(data => {
      if (current) setResult({ read, request, data })
    }).catch(error => {
      if (current) setResult({ read, request, error: gatewayError(error) })
    })
    return () => { current = false }
  }, [read, request])

  const shown = result?.read === read ? result : undefined
  const loading = !shown || shown.request !== request
  return { data: shown?.data, error: shown?.error, loading, refresh, updateData }
}

/**
 * Login-version-aware gateway query: drops stale responses from prior logins/gateways
 * and reloads cleanly whenever `accountId` or its `hermesLoginVersion` changes.
 */
export function useScopedGatewayQuery<T>(accountId: string, read: () => Promise<T>) {
  const loginVersion = useSafeHermesLoginVersion(accountId)
  const [request, setRequest] = useState(0)
  const [result, setResult] = useState<{
    accountId: string
    loginVersion: number
    read: () => Promise<T>
    request: number
    data?: T
    error?: string
  }>()
  const refresh = useCallback(() => setRequest(value => value + 1), [])
  const updateData = useCallback((update: (current: T) => T) => {
    setResult(previous =>
      previous?.accountId === accountId &&
      previous.loginVersion === loginVersion &&
      previous.read === read &&
      previous.data !== undefined
        ? { ...previous, data: update(previous.data) }
        : previous
    )
  }, [accountId, loginVersion, read])

  useEffect(() => {
    let current = true
    const versionAtStart = loginVersion
    void read().then(data => {
      if (current && hermesLoginVersion(accountId) === versionAtStart) {
        setResult({ accountId, loginVersion: versionAtStart, read, request, data })
      }
    }).catch(error => {
      if (current && hermesLoginVersion(accountId) === versionAtStart) {
        setResult({ accountId, loginVersion: versionAtStart, read, request, error: gatewayError(error) })
      }
    })
    return () => { current = false }
  }, [accountId, loginVersion, read, request])

  const shown =
    result?.accountId === accountId && result.loginVersion === loginVersion && result.read === read
      ? result
      : undefined
  const loading = !shown || shown.request !== request
  return { data: shown?.data, error: shown?.error, loading, refresh, updateData, loginVersion }
}
