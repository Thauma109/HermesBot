import { parseHermesApiUrl } from '@shared/hermesApiUrl'
import type { HermesSessionSummary } from '@shared/ipc'
import { loadAccountProxyUrl } from '../accountProxy'
import { proxyFetch } from '../proxyTransport'
import { DashboardError, MAX_DASHBOARD_JSON_BYTES, readBoundedText, sanitizeErrorDetail } from './hermesDashboard'
import * as hermesStore from './hermesStore'
import { HermesApiError, mapSessionRow } from './hermesTranscriptMapper'

export interface HermesConnection {
  accountId: string
  baseUrl: string
  apiKey?: string
  fetchImpl?: typeof fetch
}

export async function fetchForAccount(
  accountId: string | undefined,
  url: string,
  init?: RequestInit,
  explicitFetch?: typeof fetch
): Promise<Response> {
  init?.signal?.throwIfAborted()
  const endpoint = parseHermesApiUrl(url)
  const request: RequestInit = { ...init, redirect: 'error' }
  if (explicitFetch) return explicitFetch(endpoint.href, request)
  const proxyUrl = accountId ? await loadAccountProxyUrl(accountId) : undefined
  return fetchHermesUrl(proxyUrl, endpoint.href, request)
}

export function fetchHermesUrl(proxyUrl: string | undefined, url: string, init?: RequestInit): Promise<Response> {
  init?.signal?.throwIfAborted()
  if (url.startsWith('http:')) return fetch(url, init)
  return proxyFetch(proxyUrl, url, init, {
    proxyTls: { rejectUnauthorized: true },
    requestTls: { rejectUnauthorized: true }
  })
}

export function buildAuthHeaders(apiKey?: string, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...extra
  }
  if (apiKey?.trim()) {
    headers['Authorization'] = `Bearer ${apiKey.trim()}`
  }
  return headers
}

const HTML_DOC_RE = /^<!doctype\s+html\b|^<html\b|^<head\b|^<body\b/i
const HTML_CONTENT_TYPE_RE = /(?:^|[;\s,])(?:text\/html|application\/xhtml\+xml)(?:[;\s,]|$)/i
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_.:-]{1,64}$/
const MAX_ERROR_BODY_BYTES = 64 * 1024

async function readBoundedErrorText(res: Response): Promise<{ text: string; truncated: boolean }> {
  const reader = res.body?.getReader()
  if (!reader) {
    const raw = await res.text().catch(() => '')
    const truncated = Buffer.byteLength(raw, 'utf8') > MAX_ERROR_BODY_BYTES
    return { text: truncated ? raw.slice(0, 1024) : raw, truncated }
  }
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value?.byteLength) continue
      const remaining = MAX_ERROR_BODY_BYTES - total
      if (value.byteLength > remaining) {
        if (remaining > 0) chunks.push(value.subarray(0, remaining))
        total = MAX_ERROR_BODY_BYTES
        truncated = true
        await reader.cancel().catch(() => undefined)
        break
      }
      chunks.push(value)
      total += value.byteLength
    }
  } catch {
    return { text: '', truncated: false }
  } finally {
    try { reader.releaseLock() } catch { /* ignore */ }
  }
  const out = Buffer.concat(chunks.map(chunk => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)), total)
  return { text: out.toString('utf8'), truncated }
}

export async function readErrorMessage(res: Response): Promise<{ message: string; code?: string; body?: unknown }> {
  const fallback = `Hermes HTTP ${res.status}`
  const contentType = res.headers?.get('content-type') ?? ''
  if (HTML_CONTENT_TYPE_RE.test(contentType)) {
    await res.body?.cancel().catch(() => undefined)
    return { message: fallback }
  }
  const { text, truncated } = await readBoundedErrorText(res)
  const trimmed = text.trim()
  if (!trimmed) return { message: fallback }
  if (!truncated) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { message: fallback }
      }
      const record = parsed as Record<string, unknown>
      const errObj =
        record['error'] && typeof record['error'] === 'object' && !Array.isArray(record['error'])
          ? (record['error'] as Record<string, unknown>)
          : record
      const rawMsg =
        (typeof errObj['message'] === 'string' && errObj['message']) ||
        (typeof record['error'] === 'string' && record['error']) ||
        (typeof record['detail'] === 'string' && record['detail']) ||
        ''
      const message = (rawMsg ? sanitizeErrorDetail(rawMsg) : '') || fallback
      const rawCode = typeof errObj['code'] === 'string' ? errObj['code'].trim() : ''
      const code = SAFE_ERROR_CODE_RE.test(rawCode) ? rawCode : undefined
      return { message, code }
    } catch {
      // Fall through to plain-text handling below.
    }
  }
  if (HTML_DOC_RE.test(trimmed)) return { message: fallback }
  const message = sanitizeErrorDetail(trimmed.slice(0, 1024)) || fallback
  return { message }
}

export async function hermesJsonRequest<T = unknown>(args: {
  accountId?: string
  baseUrl: string
  apiKey?: string
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'
  path: string
  body?: unknown
  headers?: Record<string, string>
  timeoutMs?: number
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}): Promise<T> {
  const url = `${args.baseUrl}${args.path.startsWith('/') ? args.path : `/${args.path}`}`
  const timeoutController = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    timeoutController.abort(new DOMException('Hermes request timed out', 'TimeoutError'))
  }, args.timeoutMs ?? 20_000)
  const onExternalAbort = () => timeoutController.abort(args.signal?.reason)
  args.signal?.addEventListener('abort', onExternalAbort, { once: true })
  try {
    args.signal?.throwIfAborted()
    const headers = buildAuthHeaders(args.apiKey, {
      ...(args.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...args.headers
    })
    const res = await fetchForAccount(
      args.accountId,
      url,
      {
        method: args.method ?? 'GET',
        headers,
        body: args.body !== undefined ? JSON.stringify(args.body) : undefined,
        signal: timeoutController.signal
      },
      args.fetchImpl
    )
    args.signal?.throwIfAborted()
    if (!res.ok) {
      const err = await readErrorMessage(res)
      throw new HermesApiError(err.message, res.status, err.code, err.body)
    }
    let text: string
    try {
      text = await readBoundedText(res, MAX_DASHBOARD_JSON_BYTES, 'Hermes 响应内容超过大小上限')
    } catch (error) {
      if (error instanceof DashboardError && error.status === 413) {
        throw new HermesApiError(error.message, 413, 'response_too_large')
      }
      throw error
    }
    if (!text.trim()) return {} as T
    return JSON.parse(text) as T
  } catch (error) {
    args.signal?.throwIfAborted()
    if (error instanceof HermesApiError) throw error
    if (timedOut || (error instanceof Error && error.name === 'TimeoutError')) {
      throw new HermesApiError('Hermes 请求超时，请重试', 408, 'timeout')
    }
    if (error instanceof Error && error.name === 'AbortError') {
      throw new HermesApiError('Hermes 请求已取消', 0, 'aborted')
    }
    const rawMsg = error instanceof Error ? error.message : String(error)
    throw new HermesApiError(sanitizeErrorDetail(rawMsg) || 'Hermes 网络请求失败', 0, 'network')
  } finally {
    clearTimeout(timer)
    args.signal?.removeEventListener('abort', onExternalAbort)
  }
}

export function currentAccountRevision(accountId: string): symbol | undefined {
  return Object.hasOwn(hermesStore, 'getHermesAccountRevision') && typeof hermesStore.getHermesAccountRevision === 'function'
    ? hermesStore.getHermesAccountRevision(accountId)
    : undefined
}

export function assertAccountRevisionCurrent(accountId: string, expectedRevision: symbol | undefined): void {
  if (expectedRevision !== undefined && currentAccountRevision(accountId) !== expectedRevision) {
    throw new HermesApiError('Hermes 连接已更改，请刷新', 409)
  }
}

export async function requireAccount(accountId: string) {
  const acc = Object.hasOwn(hermesStore, 'getHermesAccountAsync') && typeof hermesStore.getHermesAccountAsync === 'function'
    ? await hermesStore.getHermesAccountAsync(accountId)
    : hermesStore.getHermesAccount(accountId)
  if (!acc) {
    throw new HermesApiError('Hermes 账号尚未配置', 401, 'not_configured')
  }
  return acc
}

export async function createSession(
  connection: HermesConnection,
  opts: { title?: string; model?: string; signal?: AbortSignal }
): Promise<HermesSessionSummary> {
  const payload: Record<string, unknown> = { source: 'api_server' }
  if (opts.title?.trim()) payload['title'] = opts.title.trim()
  const { model, signal } = opts
  if (model && model !== 'hermes-agent') payload['model'] = model
  const res = await hermesJsonRequest<Record<string, unknown>>({
    ...connection,
    method: 'POST',
    path: '/api/sessions',
    body: payload,
    signal,
    timeoutMs: 12_000
  })
  const session = (res['session'] as Record<string, unknown> | undefined) ?? res
  const mapped = mapSessionRow(session)
  if (!mapped.id) throw new HermesApiError('Hermes 返回的会话 ID 为空', 502)
  return mapped
}
