/** The Dashboard is a different server/protocol from Hermes' OpenAI-compatible API. */
import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { Agent, FormData as UndiciFormData, fetch as pooledFetch, type RequestInit as UndiciRequestInit } from 'undici'
import WebSocket from 'ws'
import { safeExternalHttpUrl } from '@shared/hermesApiUrl'
import { HERMES_REDIRECT_LIMIT_TEXT } from '@shared/hermesChatVisibility'
import { sanitizeErrorDetail } from '../secretRedaction'

export type DashboardCredential = { provider: string; refreshToken: string; profile: string; user?: string }
export type DashboardAccess = { token: string; expiresAt: number }
export type JsonRecord = Record<string, unknown>
type HttpOptions = Pick<RequestInit, 'method' | 'redirect' | 'cache' | 'signal'> & {
  headers?: Record<string, string>
  body?: string | UndiciFormData
}
type Http = (url: string, options?: HttpOptions) => Promise<Response>
// Align HTTP keep-alive below common reverse-proxy idle timeouts (e.g. Nginx 600s)
// so idle pauses do not force cold TCP/TLS handshakes every 30 seconds.
let dashboardConnections: Agent | undefined
function getDashboardDispatcher(): Agent {
  return (dashboardConnections ??= new Agent({
    keepAliveTimeout: 300_000,
    keepAliveMaxTimeout: 300_000,
    connect: { rejectUnauthorized: true }
  }))
}
export function closeDashboardConnections(): Promise<void> {
  const current = dashboardConnections
  dashboardConnections = undefined
  return current ? current.close() : Promise.resolve()
}
export function closeIdleDashboardConnections(): Promise<void> {
  return closeDashboardConnections()
}
const dashboardFetch: Http = (url, options) =>
  pooledFetch(url, { ...(options as UndiciRequestInit), dispatcher: getDashboardDispatcher() }) as unknown as Promise<Response>
const callback = 'http://127.0.0.1/hermes-bot-dashboard-login'

export function normalizeDashboardUrl(raw: string): string {
  if (typeof raw !== 'string') throw new Error('请输入 Hermes Dashboard 地址')
  const input = raw.trim()
  if (!input || input.length > 2048 || /[\x00-\x20\x7f\\]/.test(input)) throw new Error('Hermes Dashboard 地址无效')
  let url: URL
  try { url = new URL(input.includes('://') ? input : `https://${input}`) }
  catch { throw new Error('Hermes Dashboard 地址无效') }
  if (url.username || url.password || url.search || url.hash ||
      !/^\/[A-Za-z0-9_./~-]*$/.test(url.pathname) || url.pathname.includes('//')) {
    throw new Error('Hermes Dashboard 地址不能包含凭据、查询参数或特殊路径')
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' &&
      ['127.0.0.1', '[::1]'].includes(url.hostname) &&
      /^http:\/\/(127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(input))) {
    throw new Error('账号密码登录需要 HTTPS；仅本机 127.0.0.1 或 [::1] 可用 HTTP')
  }
  return url.origin + url.pathname.replace(/\/+$/, '')
}

export const obj = (value: unknown): JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {}

export function sanitizeDashboardUser(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw
    .replace(/[\x00-\x1f\x7f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 128)
}

export function extractDashboardUser(me: JsonRecord, fallbackUsername: string): string {
  const nested = obj(me.user)
  const candidates = [
    me.username, me.user_id, me.sub, me.id, me.email,
    nested.username, nested.user_id, nested.sub, nested.id, nested.email
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const clean = sanitizeDashboardUser(candidate)
      if (clean) return clean
    }
    if (typeof candidate === 'number' && Number.isSafeInteger(candidate)) return String(candidate)
  }
  return sanitizeDashboardUser(fallbackUsername)
}

export function normalizeDashboardUserKey(user?: string): string {
  return sanitizeDashboardUser(user).toLowerCase()
}

export const str = (value: unknown): string => (typeof value === 'string' ? value : '')

export const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])

export const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

export const count = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

const string = str

export class DashboardError extends Error {
  constructor(
    message: string,
    readonly status = 0,
    readonly code?: string,
    readonly sessionId?: string,
    readonly meta?: { revision?: number; executionGeneration?: number; detail?: string; submissionId?: string; admitted?: boolean },
    readonly socketTokenExpired = false
  ) {
    super(message); this.name = 'DashboardError'
  }
}

export async function credentialWrite(operation: Promise<JsonRecord>) {
  const result = await operation
  if (result.ok === false || result.success === false) throw new DashboardError('网关未保存凭据配置')
  return { ok: true }
}

export { safeExternalHttpUrl }

export function checkHttpEndpoint(value: string) {
  try {
    const url = new URL(value)
    const afterScheme = value.slice(url.protocol.length + 2)
    const authority = afterScheme.split(/[/?#]/, 1)[0] ?? ''
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !authority.includes('@') && !url.hash) {
      return url.href
    }
  } catch { /* Invalid URL. */ }
  throw new DashboardError('请输入不含登录信息或锚点的 HTTP/HTTPS 地址')
}

export function assertSafeSegment(value: unknown, label: string): string {
  const clean = typeof value === 'string' ? value.trim() : ''
  if (!clean || !/^[a-zA-Z0-9._-]{1,128}$/.test(clean) || clean === '.' || clean === '..') {
    throw new DashboardError(`${label}无效`)
  }
  return clean
}

export function assertProfileName(value: unknown): string {
  const clean = typeof value === 'string' ? value.trim() : ''
  if (!clean || !/^[a-zA-Z0-9_-]{1,64}$/.test(clean)) {
    throw new DashboardError('Profile 名称无效（仅支持字母、数字、下划线或连字符）')
  }
  return clean
}

function dashboardTransportError(error: unknown): { code?: string; message: string } {
  const rec = (error && typeof error === 'object' ? error : undefined) as {
    code?: unknown
    message?: unknown
    cause?: { code?: unknown; message?: unknown }
  } | undefined
  const code = typeof rec?.code === 'string'
    ? rec.code
    : typeof rec?.cause?.code === 'string'
      ? rec.cause.code
      : undefined
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return { code, message: '无法解析 Hermes Dashboard 域名，请检查地址与 DNS' }
  }
  if (code === 'ECONNREFUSED') {
    return { code, message: 'Hermes Dashboard 拒绝连接，请确认服务已启动' }
  }
  if (code && /^(?:CERT_|UNABLE_TO_VERIFY|ERR_TLS_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN)/.test(code)) {
    return { code, message: `Hermes Dashboard TLS 证书校验失败（${code}）` }
  }
  return { code, message: '无法连接 Hermes Dashboard；请检查地址、TLS 和网络' }
}

const RETRYABLE_SOCKET_ERRORS = new Set(['UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'ECONNRESET', 'EPIPE', 'ETIMEDOUT'])

async function request(base: string, path: string, init: HttpOptions, fetcher: Http, timeoutMs = 25_000): Promise<Response> {
  if (init.signal?.aborted) {
    throw new DashboardError('已取消发送', 0, 'aborted')
  }
  const method = (init.method ?? 'GET').toUpperCase()
  const isIdempotent = method === 'GET' || method === 'HEAD' || path === '/api/auth/ws-ticket'
  for (let attempt = 0; ; attempt++) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const signal = init.signal ? AbortSignal.any([timeoutSignal, init.signal]) : timeoutSignal
    try {
      return await fetcher(base + path, {
        ...init,
        redirect: init.redirect ?? 'error',
        cache: 'no-store',
        signal,
      })
    } catch (error) {
      if (init.signal?.aborted) throw new DashboardError('已取消发送', 0, 'aborted')
      if (timeoutSignal.aborted) throw new DashboardError('等待 Hermes Dashboard 响应超时，请重试', 408)
      const info = dashboardTransportError(error)
      if (attempt === 0 && isIdempotent && info.code && RETRYABLE_SOCKET_ERRORS.has(info.code)) {
        continue
      }
      throw new DashboardError(info.message, 0, info.code)
    }
  }
}

export { sanitizeErrorDetail }

export const MAX_DASHBOARD_ERROR_DETAIL_BYTES = 64 * 1024
export const MAX_DASHBOARD_TEXT_BYTES = 20 * 1024 * 1024
export const MAX_DASHBOARD_JSON_BYTES = 64 * 1024 * 1024

export async function readBoundedText(
  res: Response,
  maxBytes: number,
  limitMessage = '响应内容超过大小上限'
): Promise<string> {
  const rawLength = res.headers?.get?.('content-length')
  if (rawLength !== null && rawLength !== undefined && rawLength.trim() !== '') {
    const contentLength = Number(rawLength)
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await res.body?.cancel?.().catch(() => undefined)
      throw new DashboardError(limitMessage, 413, 'response-too-large')
    }
  }
  const reader = res.body?.getReader?.()
  if (!reader) {
    const raw = await res.text()
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
      throw new DashboardError(limitMessage, 413, 'response-too-large')
    }
    return raw
  }
  const decoder = new TextDecoder('utf-8')
  const parts: string[] = []
  let totalBytes = 0
  let cancelled = false
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      totalBytes += value.byteLength
      if (totalBytes > maxBytes) {
        cancelled = true
        await reader.cancel().catch(() => undefined)
        throw new DashboardError(limitMessage, 413, 'response-too-large')
      }
      parts.push(decoder.decode(value, { stream: true }))
    }
    const tail = decoder.decode()
    if (tail) parts.push(tail)
    return parts.join('')
  } catch (error) {
    if (!cancelled) {
      await reader.cancel().catch(() => undefined)
    }
    throw error
  } finally {
    try { reader.releaseLock() } catch { /* ignore */ }
  }
}

async function extractJsonErrorDetail(res: Response): Promise<string | undefined> {
  if (![400, 404, 409, 422].includes(res.status)) return undefined
  if (!(res.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) return undefined
  let raw: string
  try {
    raw = await readBoundedText(res, MAX_DASHBOARD_ERROR_DETAIL_BYTES, '错误响应超过大小上限')
  } catch {
    return undefined
  }
  if (!raw) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const record = parsed as JsonRecord
  const candidate = record.detail ?? record.message ?? obj(record.error).message
  let text = ''
  if (typeof candidate === 'string') {
    text = candidate
  } else if (Array.isArray(candidate)) {
    const parts: string[] = []
    for (const entry of candidate) {
      if (typeof entry === 'string') {
        if (entry.trim()) parts.push(entry.trim())
      } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const item = entry as JsonRecord
        const msg = str(item.msg || item.message || item.detail).trim()
        const loc = Array.isArray(item.loc)
          ? item.loc.filter(v => typeof v === 'string' || typeof v === 'number').join('.')
          : ''
        const combined = loc && msg ? `${loc}: ${msg}` : msg || loc
        if (combined) parts.push(combined)
      }
      if (parts.length >= 8) break
    }
    text = parts.join('; ')
  }
  const cleaned = sanitizeErrorDetail(text)
  return cleaned || undefined
}

async function parseResponse(res: Response, preserveDetail = false, rateLimitMessage = 'Hermes 登录尝试过多，请稍后重试'): Promise<unknown> {
  if (!res.ok) {
    if (res.status === 401) {
      await res.body?.cancel?.().catch(() => undefined)
      throw new DashboardError('Hermes 验证失败或登录已过期，请重新登录', 401)
    }
    if (res.status === 429) {
      await res.body?.cancel?.().catch(() => undefined)
      throw new DashboardError(rateLimitMessage, 429)
    }
    if (preserveDetail) {
      const detail = await extractJsonErrorDetail(res)
      if (detail) throw new DashboardError(detail, res.status)
    }
    await res.body?.cancel?.().catch(() => undefined)
    throw new DashboardError(`Hermes Dashboard 请求失败（HTTP ${res.status}）`, res.status)
  }
  if (res.status === 204) {
    await res.body?.cancel?.().catch(() => undefined)
    return {}
  }
  if (!(res.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) {
    await res.body?.cancel?.().catch(() => undefined)
    throw new DashboardError('该地址没有返回 Hermes Dashboard API 数据')
  }
  try {
    const raw = await readBoundedText(res, MAX_DASHBOARD_JSON_BYTES, 'Hermes Dashboard 响应超过大小上限')
    return raw ? JSON.parse(raw) : {}
  }
  catch (error) {
    if (error instanceof DashboardError) throw error
    if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) {
      throw new DashboardError('读取 Hermes Dashboard 响应超时，请重试', 408)
    }
    throw new DashboardError('Hermes Dashboard 返回的数据无效')
  }
}

async function expectJson(res: Response, preserveDetail = false, rateLimitMessage?: string): Promise<JsonRecord> {
  return obj(await parseResponse(res, preserveDetail, rateLimitMessage))
}

function jsonPost(data: JsonRecord, extra?: Record<string, string>): HttpOptions {
  return { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json', ...extra }, body: JSON.stringify(data) }
}

function tokenResult(result: JsonRecord): DashboardAccess & { refreshToken: string } {
  const token = string(result.access_token)
  const refreshToken = string(result.refresh_token)
  const expiresAt = typeof result.expires_at === 'number' ? result.expires_at * 1000 : 0
  if (!token || !refreshToken || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
    throw new DashboardError('Hermes Dashboard 未返回可续期的有效会话')
  }
  return { token, refreshToken, expiresAt }
}

export async function loginDashboard(baseUrl: string, username: string, password: string, profile: string,
  fetcher: Http = dashboardFetch): Promise<{ credential: DashboardCredential; access: DashboardAccess }> {
  const base = normalizeDashboardUrl(baseUrl)
  if (!username || !password || username.length > 1024 || password.length > 4096) {
    throw new DashboardError('请输入有效的 Hermes 用户名和密码')
  }
  if (profile && !/^[a-zA-Z0-9_-]{1,64}$/.test(profile)) throw new DashboardError('Hermes Profile 名称无效')
  const data = await expectJson(await request(base, '/api/auth/providers', {}, fetcher))
  const providers = (Array.isArray(data.providers) ? data.providers : []).map(obj)
    .filter(p => p.supports_password === true && /^[a-zA-Z0-9_-]{1,128}$/.test(string(p.name)))
  const preferred = providers.find(p => p.name === 'password' || p.name === 'basic')
  const provider = string((preferred ?? (providers.length === 1 ? providers[0] : undefined))?.name)
  if (!provider) throw new DashboardError('该服务器没有唯一可用的 Hermes Dashboard 密码登录方式')
  const verifier = randomBytes(32).toString('base64url')
  const state = randomBytes(32).toString('base64url')
  const authParams = new URLSearchParams({
    provider, code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256', redirect_uri: callback, state,
  })
  // Read the server's flow cookie only. Do not follow the login redirect and
  // never open or navigate to the synthetic loopback return address.
  const start = await request(base, '/auth/native/authorize?' + authParams, { redirect: 'manual' }, fetcher)
  if (start.status >= 400 && ![404, 405, 501].includes(start.status)) await parseResponse(start)
  await start.body?.cancel?.().catch(() => undefined)
  const pkce = start.headers.getSetCookie().map(value => value.split(';', 1)[0])
    .find(value => /^(?:(?:__Host|__Secure)-)?hermes_session_pkce(?:_[A-Za-z0-9_-]+)?=[^\r\n;]+$/.test(value))
  if (start.status !== 302 || !pkce) {
    throw new DashboardError('该 Hermes Dashboard 不支持此客户端的原生密码登录', start.status)
  }
  const login = await expectJson(await request(base, '/auth/password-login',
    jsonPost({ provider, username, password }, { cookie: pkce }), fetcher), false, 'Hermes 登录尝试过多，请稍后重试')
  let next: URL
  try { next = new URL(string(login.next)) } catch { throw new DashboardError('Hermes 登录响应无法验证') }
  if (next.origin + next.pathname !== callback || next.username || next.password || next.hash ||
      next.searchParams.getAll('state').length !== 1 || next.searchParams.get('state') !== state ||
      next.searchParams.getAll('code').length !== 1 || !next.searchParams.get('code')) {
    throw new DashboardError('Hermes 登录响应无法验证')
  }
  const { refreshToken, ...access } = tokenResult(await expectJson(await request(base, '/auth/native/token',
    jsonPost({ code: next.searchParams.get('code'), code_verifier: verifier }), fetcher)))
  return { credential: { provider, refreshToken, profile }, access }
}

export async function refreshDashboard(base: string, last: DashboardCredential, fetcher: Http = dashboardFetch) {
  const { refreshToken, ...access } = tokenResult(await expectJson(await request(normalizeDashboardUrl(base),
    '/auth/native/refresh', jsonPost({ refresh_token: last.refreshToken, provider: last.provider }), fetcher)))
  return { credential: { ...last, refreshToken }, access }
}

export async function dashboardList(base: string, token: string, path: string, key: string): Promise<JsonRecord[]> {
  const body = await parseResponse(await request(normalizeDashboardUrl(base), path,
    { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } }, dashboardFetch))
  const items = Array.isArray(body) ? body : obj(body)[key] ?? obj(body).data
  if (!Array.isArray(items)) throw new DashboardError('Hermes Dashboard 返回的列表格式无效')
  return items.map(obj)
}

export async function dashboardGet(
  base: string,
  token: string,
  path: string,
  fetcher: Http = dashboardFetch,
  timeoutMs?: number
) {
  return expectJson(await request(normalizeDashboardUrl(base), path,
    { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } }, fetcher, timeoutMs))
}

// Older /api/fs/read-text responses omit byteSize. If supplied, compare it with
// the raw UTF-8 text before any editor can normalize line endings or strip a BOM.
export function isIncompleteDashboardText(data: JsonRecord): boolean {
  return data.truncated === true || (data.binary !== true && typeof data.text === 'string' &&
    data.byteSize !== undefined && data.byteSize !== Buffer.byteLength(data.text, 'utf8'))
}

export async function dashboardGetJson(
  base: string,
  token: string,
  path: string,
  fetcher: Http = dashboardFetch,
  timeoutMs?: number,
  preserveDetail = true
): Promise<unknown> {
  return parseResponse(await request(normalizeDashboardUrl(base), path,
    { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } }, fetcher, timeoutMs), preserveDetail)
}

export const FILE_CONNECT_TIMEOUT_MS = 30_000
export const FILE_IDLE_TIMEOUT_MS = 30_000
export const FILE_MAX_DURATION_MS = 15 * 60 * 1000
export const UPLOAD_BASE_TIMEOUT_MS = 90_000
export const UPLOAD_MIN_BYTES_PER_SECOND = 64 * 1024

export function dashboardUploadTimeoutMs(decodedBytes: number): number {
  if (!Number.isFinite(decodedBytes) || decodedBytes <= 0) return UPLOAD_BASE_TIMEOUT_MS
  const estimatedMs = 60_000 + Math.ceil(decodedBytes / UPLOAD_MIN_BYTES_PER_SECOND) * 1_000
  return Math.min(FILE_MAX_DURATION_MS, Math.max(UPLOAD_BASE_TIMEOUT_MS, estimatedMs))
}

async function requestFileStream(
  base: string,
  path: string,
  init: HttpOptions,
  fetcher: Http,
  connectTimeoutMs = FILE_CONNECT_TIMEOUT_MS,
  maxDurationMs = FILE_MAX_DURATION_MS
): Promise<{ res: Response; controller: AbortController; cleanup: () => void }> {
  if (init.signal?.aborted) {
    throw new DashboardError('已取消发送', 0, 'aborted')
  }
  const controller = new AbortController()
  let timedOut = false
  const abortWithTimeout = () => {
    timedOut = true
    controller.abort(new DOMException('timeout', 'TimeoutError'))
  }
  const connectTimer = setTimeout(abortWithTimeout, connectTimeoutMs)
  const maxTimer = setTimeout(abortWithTimeout, maxDurationMs)
  const signal = init.signal ? AbortSignal.any([controller.signal, init.signal]) : controller.signal
  try {
    const res = await fetcher(base + path, {
      ...init,
      redirect: init.redirect ?? 'error',
      cache: 'no-store',
      signal
    })
    clearTimeout(connectTimer)
    // File requests never ask for a range. Reject partial content before opening a local file.
    if (res.status === 206) {
      await res.body?.cancel?.().catch(() => undefined)
      throw new DashboardError('网关只返回了部分文件内容，请重新下载', res.status)
    }
    return { res, controller, cleanup: () => clearTimeout(maxTimer) }
  } catch (error) {
    clearTimeout(connectTimer)
    clearTimeout(maxTimer)
    if (error instanceof DashboardError) throw error
    if (init.signal?.aborted) throw new DashboardError('已取消发送', 0, 'aborted')
    if (timedOut || controller.signal.aborted) throw new DashboardError('等待 Hermes Dashboard 响应超时，请重试', 408)
    const info = dashboardTransportError(error)
    throw new DashboardError(info.message, 0, info.code)
  }
}

async function readChunkWithIdleTimeout(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  idleTimeoutMs: number,
  controller: AbortController
): Promise<Awaited<ReturnType<typeof reader.read>>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
      timer = setTimeout(() => {
        const err = new DOMException('timeout', 'TimeoutError')
        controller.abort(err)
        reject(err)
      }, idleTimeoutMs)
      reader.read().then(resolve, reject)
    })
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export function dashboardImageData(base: string, token: string, path: string) {
  return readBoundedFileJson(base, token, path, 12 * 1024 * 1024 + 4096, '图片超过内联预览大小上限')
}

const MAX_MANAGED_PREVIEW_RAW_BYTES = 2 * 1024 * 1024

export function dashboardManagedPreviewData(base: string, token: string, path: string, fetcher?: Http) {
  const limit = Math.ceil(MAX_MANAGED_PREVIEW_RAW_BYTES / 3) * 4 + 64 * 1024
  return readBoundedFileJson(base, token, path, limit, '文件较大，无法直接预览，请下载查看完整文件', undefined, fetcher)
}

export function dashboardManagedFileData(base: string, token: string, path: string) {
  const limit = Math.ceil(MAX_DASHBOARD_FILE_BYTES / 3) * 4 + 64 * 1024
  return readBoundedFileJson(base, token, path, limit, '附件超过 100 MB 大小上限')
}

export async function readBoundedFileJson(
  base: string,
  token: string,
  path: string,
  limit: number,
  limitMessage: string,
  timeoutMs?: number,
  fetcher: Http = dashboardFetch
) {
  const connectMs = timeoutMs ?? FILE_CONNECT_TIMEOUT_MS
  const idleMs = timeoutMs ?? FILE_IDLE_TIMEOUT_MS
  const { res, controller, cleanup } = await requestFileStream(
    normalizeDashboardUrl(base),
    path,
    { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } },
    fetcher,
    connectMs,
    Math.max(FILE_MAX_DURATION_MS, idleMs)
  )
  try {
    if (!res.ok) return await expectJson(res)
    if (!res.body || !res.headers.get('content-type')?.toLowerCase().includes('application/json')) {
      throw new DashboardError('网关没有返回文件数据')
    }
    const reader = res.body.getReader()
    const chunks: Buffer[] = []
    let length = 0
    try {
      if (Number(res.headers.get('content-length')) > limit) throw new DashboardError(limitMessage, 413)
      while (true) {
        const { done, value } = await readChunkWithIdleTimeout(reader, idleMs, controller)
        if (done) break
        length += value.byteLength
        if (length > limit) throw new DashboardError(limitMessage, 413)
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
      }
      try { return obj(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch { throw new DashboardError('网关返回的文件数据无效') }
    } catch (error) {
      if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) {
        throw new DashboardError('读取 Hermes Dashboard 响应超时，请重试', 408)
      }
      throw error
    } finally { await reader.cancel().catch(() => undefined) }
  } finally {
    cleanup()
  }
}

export const MAX_DASHBOARD_FILE_BYTES = 100 * 1024 * 1024

export function normalizeDashboardContentType(raw: string | null | undefined): string {
  if (typeof raw !== 'string') return 'application/octet-stream'
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, '').trim()
  if (!cleaned) return 'application/octet-stream'
  const [rawMime, ...rawParams] = cleaned.split(';')
  const mime = rawMime?.trim().toLowerCase() ?? ''
  if (!/^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/.test(mime)) {
    return 'application/octet-stream'
  }
  const safeParams: string[] = []
  for (const param of rawParams) {
    const trimmed = param.trim()
    if (!trimmed) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim().toLowerCase()
    const val = trimmed.slice(eq + 1).trim().replace(/^"|"$/g, '')
    if (key === 'charset' && /^[a-zA-Z0-9._-]{1,64}$/.test(val)) {
      safeParams.push(`charset=${val.toLowerCase()}`)
    }
  }
  return safeParams.length ? `${mime}; ${safeParams.join('; ')}` : mime
}

async function dashboardFileResponse(
  base: string,
  token: string,
  path: string,
  timeoutMs?: number,
  fetcher: Http = dashboardFetch
) {
  const connectMs = timeoutMs ?? FILE_CONNECT_TIMEOUT_MS
  const idleMs = timeoutMs ?? FILE_IDLE_TIMEOUT_MS
  const opened = await requestFileStream(
    normalizeDashboardUrl(base),
    path,
    { headers: { authorization: `Bearer ${token}` } },
    fetcher,
    connectMs,
    Math.max(FILE_MAX_DURATION_MS, idleMs)
  )
  if (!opened.res.ok) {
    try {
      await parseResponse(opened.res)
    } finally {
      opened.cleanup()
    }
  }
  return { ...opened, idleMs }
}

async function* dashboardFileChunks(res: Response, controller: AbortController, idleTimeoutMs: number) {
  const limit = MAX_DASHBOARD_FILE_BYTES
  if (!res.body) throw new DashboardError('网关未返回文件内容')
  const reader = res.body.getReader()
  let length = 0
  try {
    const contentLength = Number(res.headers.get('content-length'))
    if (Number.isFinite(contentLength) && contentLength > limit) throw new DashboardError('附件超过 100 MB 下载上限', 413)
    while (true) {
      const { done, value } = await readChunkWithIdleTimeout(reader, idleTimeoutMs, controller)
      if (done) break
      length += value.byteLength
      if (length > limit) throw new DashboardError('附件超过 100 MB 下载上限', 413)
      yield value
    }
  } catch (error) {
    if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) {
      throw new DashboardError('读取 Hermes Dashboard 响应超时，请重试', 408)
    }
    throw error
  } finally { await reader.cancel().catch(() => undefined) }
}

export async function dashboardFileData(
  base: string,
  token: string,
  path: string,
  timeoutMs?: number,
  fetcher: Http = dashboardFetch
) {
  const { res, controller, cleanup, idleMs } = await dashboardFileResponse(base, token, path, timeoutMs, fetcher)
  try {
    const chunks: Uint8Array[] = []
    for await (const chunk of dashboardFileChunks(res, controller, idleMs)) chunks.push(chunk)
    return {
      dataBase64: Buffer.concat(chunks).toString('base64'),
      mimeType: normalizeDashboardContentType(res.headers.get('content-type'))
    }
  } finally {
    cleanup()
  }
}

export async function streamDashboardFile(
  base: string,
  token: string,
  path: string,
  temporaryPath: string,
  timeoutMs?: number,
  fetcher: Http = dashboardFetch
) {
  const { res, controller, cleanup, idleMs } = await dashboardFileResponse(base, token, path, timeoutMs, fetcher)
  try {
    await pipeline(
      dashboardFileChunks(res, controller, idleMs),
      createWriteStream(temporaryPath, { flags: 'wx', mode: 0o600 })
    )
  } finally {
    cleanup()
  }
}

export async function dashboardRequest(
  base: string,
  token: string,
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  body?: JsonRecord,
  fetcher: Http = dashboardFetch,
  timeoutMs?: number
): Promise<JsonRecord> {
  const init: HttpOptions = body !== undefined
    ? jsonPost(body, { authorization: `Bearer ${token}` })
    : { method, headers: { authorization: `Bearer ${token}`, accept: 'application/json' } }
  const result = await parseResponse(await request(normalizeDashboardUrl(base), path, { ...init, method }, fetcher, timeoutMs))
  // A JSON false is an explicit refusal. Keep 204 and empty legacy receipts distinct.
  if (result === false && (((method === 'DELETE' || method === 'PATCH') && path.startsWith('/api/sessions/')) ||
    path === '/api/sessions/bulk-delete')) {
    return { ok: false }
  }
  return obj(result)
}

export async function dashboardRequestDetail(
  base: string,
  token: string,
  path: string,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' = 'GET',
  body?: JsonRecord,
  fetcher: Http = dashboardFetch,
  timeoutMs?: number
): Promise<JsonRecord> {
  const init: HttpOptions = body !== undefined
    ? jsonPost(body, { authorization: `Bearer ${token}` })
    : { method, headers: { authorization: `Bearer ${token}`, accept: 'application/json' } }
  const result = await parseResponse(await request(normalizeDashboardUrl(base), path, { ...init, method }, fetcher, timeoutMs), true)
  // A cron write can explicitly return false. Preserve that refusal before obj() turns it into a legacy empty receipt.
  if (result === false && method !== 'GET' && path.startsWith('/api/cron/')) return { ok: false }
  return obj(result)
}

// Workspace mutations may return a bare false. Keep explicit refusals distinct from
// successful 204 and empty legacy receipts before normalizing the response to an object.
export async function dashboardWorkspaceWrite(
  base: string, token: string, path: string, method: 'POST' | 'DELETE', body: JsonRecord
): Promise<JsonRecord> {
  const init = jsonPost(body, { authorization: `Bearer ${token}` })
  const res = await request(normalizeDashboardUrl(base), path, { ...init, method }, dashboardFetch)
  const receipt = await parseResponse(res, true)
  return receipt === false ? { ok: false } : obj(receipt)
}

export async function dashboardWrite(base: string, token: string, path: string, method: 'PUT' | 'POST', body: JsonRecord) {
  return dashboardRequest(base, token, path, method, body)
}

async function parseUploadJson(res: Response): Promise<JsonRecord> {
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => undefined)
    if (res.status === 401) throw new DashboardError('Hermes 验证失败或登录已过期，请重新登录', 401)
    if (res.status === 413) throw new DashboardError('附件超过 Hermes 网关单文件大小上限，请压缩后重试', 413)
    if ([404, 405, 501].includes(res.status)) {
      throw new DashboardError('当前 Hermes 网关版本不支持大附件直传接口', res.status, 'upload-unsupported')
    }
    if (res.status === 429) throw new DashboardError('Hermes 请求过多，请稍后重试', 429)
    throw new DashboardError(`Hermes Dashboard 上传失败（HTTP ${res.status}）`, res.status)
  }
  return expectJson(res)
}

export async function uploadDashboardChatImage(
  base: string,
  token: string,
  profile: string,
  dataUrl: string,
  filename?: string,
  signal?: AbortSignal,
  fetcher: Http = dashboardFetch,
  timeoutMs?: number
): Promise<JsonRecord> {
  const query = profile ? `?profile=${encodeURIComponent(profile)}` : ''
  const estimatedDecodedBytes = Math.ceil((dataUrl.length * 3) / 4)
  const res = await request(
    normalizeDashboardUrl(base),
    `/api/chat/image-upload${query}`,
    {
      ...jsonPost({ data_url: dataUrl, ...(filename ? { filename } : {}) }, { authorization: `Bearer ${token}` }),
      ...(signal ? { signal } : {})
    },
    fetcher,
    timeoutMs ?? dashboardUploadTimeoutMs(estimatedDecodedBytes)
  )
  return parseUploadJson(res)
}

export async function uploadDashboardChatFile(
  base: string,
  token: string,
  profile: string,
  buffer: Buffer,
  filename: string,
  mimeType: string,
  signal?: AbortSignal,
  fetcher: Http = dashboardFetch,
  timeoutMs?: number
): Promise<JsonRecord> {
  const query = profile ? `?profile=${encodeURIComponent(profile)}` : ''
  const form = new UndiciFormData()
  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  form.append('file', new Blob([bytes], { type: mimeType || 'application/octet-stream' }), filename || 'attachment')
  const res = await request(
    normalizeDashboardUrl(base),
    `/api/chat/file-upload${query}`,
    {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      body: form,
      ...(signal ? { signal } : {})
    },
    fetcher,
    timeoutMs ?? dashboardUploadTimeoutMs(buffer.byteLength)
  )
  return parseUploadJson(res)
}

export async function dashboardText(base: string, token: string, path: string, fetcher: Http = dashboardFetch): Promise<string> {
  const res = await request(normalizeDashboardUrl(base), path,
    { headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/plain' } }, fetcher)
  if (!res.ok) {
    await res.body?.cancel?.().catch(() => undefined)
    if (res.status === 401) throw new DashboardError('Hermes 验证失败或登录已过期，请重新登录', 401)
    if (res.status === 429) throw new DashboardError('Hermes 请求过多，请稍后重试', 429)
    throw new DashboardError(`Hermes Dashboard 请求失败（HTTP ${res.status}）`, res.status)
  }
  try {
    return await readBoundedText(res, MAX_DASHBOARD_TEXT_BYTES, '导出内容超过大小上限')
  } catch (error) {
    if (error instanceof DashboardError) throw error
    if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) {
      throw new DashboardError('读取 Hermes Dashboard 响应超时，请重试', 408)
    }
    throw new DashboardError('读取 Hermes Dashboard 响应失败')
  }
}

function buildDashboardWsUrl(base: string, path: string, query?: Record<string, string>): URL {
  const url = new URL(normalizeDashboardUrl(base) + path)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value) url.searchParams.set(key, value)
    }
  }
  return url
}

function openDashboardRawWebSocket(
  url: URL,
  options: { headers?: Record<string, string>; maxPayload?: number } = {}
): WebSocket {
  return new WebSocket(url, {
    followRedirects: false,
    rejectUnauthorized: true,
    handshakeTimeout: 30_000,
    maxPayload: options.maxPayload ?? 24 * 1024 * 1024,
    ...(options.headers ? { headers: options.headers } : {})
  })
}

export const dashboardVoiceFallbackError = () => {}

export async function openDashboardVoiceSocket(base: string, token: string, profile?: string): Promise<WebSocket> {
  const url = buildDashboardWsUrl(base, '/api/audio/transcribe-stream', profile ? { profile } : undefined)
  const ws = openDashboardRawWebSocket(url, {
    headers: { authorization: `Bearer ${token}` },
    maxPayload: 2 * 1024 * 1024
  })
  await new Promise<void>((resolve, reject) => {
    let settled = false
    const finish = (error?: Error) => {
      if (settled) return
      settled = true
      ws.off('open', onOpen)
      ws.off('unexpected-response', onUnexpected)
      ws.off('error', onError)
      ws.off('close', onClose)
      if (error) reject(error)
      else resolve()
    }
    const onOpen = () => {
      // Keep a removable fallback error listener across the async handoff so no post-open error goes unhandled.
      ws.on('error', dashboardVoiceFallbackError)
      finish()
    }
    const onUnexpected = (_req: unknown, res: { statusCode?: number }) => {
      const status = res.statusCode ?? 0
      const msg = status === 401
        ? 'Hermes 验证失败或登录已过期，请重新登录'
        : `Hermes 语音流连接被拒绝（HTTP ${status || 404}）`
      finish(new DashboardError(msg, status, status ? `http-${status}` : 'handshake-rejected'))
      // ws emits asynchronous error(s) when terminating a CONNECTING socket.
      ws.on('error', dashboardVoiceFallbackError)
      ws.terminate()
    }
    const onError = (error: Error) => {
      const match = /Unexpected server response:\s*(\d{3})/.exec(error.message)
      const status = match ? Number(match[1]) : 0
      finish(new DashboardError(
        status === 401 ? 'Hermes 验证失败或登录已过期，请重新登录' : '无法建立 Hermes 流式语音连接',
        status,
        status ? `http-${status}` : 'connect-failed'
      ))
      ws.on('error', dashboardVoiceFallbackError)
      ws.terminate()
    }
    const onClose = () => finish(new DashboardError('Hermes 流式语音连接已关闭', 0, 'connect-closed'))
    ws.once('open', onOpen)
    ws.once('unexpected-response', onUnexpected)
    ws.once('error', onError)
    ws.once('close', onClose)
  })
  return ws
}

export class DashboardSocket {
  private next = 0
  private pending = new Map<number, { method: string; reject: (e: Error) => void; resolve: (r: JsonRecord) => void }>()
  private ended = false
  private listeners = new Set<(packet: JsonRecord) => void>()
  private closeListeners = new Set<() => void>()
  private pingTimer?: ReturnType<typeof setInterval>
  private pongTimer?: ReturnType<typeof setTimeout>
  private cleanupHeartbeat?: () => void
  private constructor(private ws: WebSocket, readonly baseUrl?: string) {
    ws.on('error', () => this.end())
    ws.on('close', () => this.end())
    if (ws.readyState === WebSocket.OPEN) this.attachHeartbeat(ws)
    else ws.once('open', () => this.attachHeartbeat(ws))
    ws.on('message', (raw, binary) => {
      if (binary || this.ended) return
      let frame: JsonRecord
      try { frame = obj(JSON.parse(String(raw))) } catch { return }
      if (frame.jsonrpc !== '2.0') return
      if (typeof frame.id === 'number' && this.pending.has(frame.id)) {
        const p = this.pending.get(frame.id)!
        this.pending.delete(frame.id)
        if (frame.error) {
          const error = obj(frame.error)
          const errData = obj(error.data)
          const reason = string(errData.reason)
          const errRevision = count(errData.revision)
          const errGeneration = count(errData.execution_generation)
          const errAdmitted = typeof errData.admitted === 'boolean' ? errData.admitted : undefined
          const dataDetail = sanitizeErrorDetail(string(errData.detail))
          const rawMessage = sanitizeErrorDetail(string(error.message))
          const resolvedDetail = dataDetail || (rawMessage && rawMessage !== reason ? rawMessage : '')
          const errMeta = errRevision !== undefined || errGeneration !== undefined || resolvedDetail || errAdmitted !== undefined
            ? {
                ...(errRevision !== undefined ? { revision: errRevision } : {}),
                ...(errGeneration !== undefined ? { executionGeneration: errGeneration } : {}),
                ...(resolvedDetail ? { detail: resolvedDetail } : {}),
                ...(errAdmitted !== undefined ? { admitted: errAdmitted } : {})
              }
            : undefined
          const messages: Record<string, { message: string; status?: number; code?: string }> = {
            not_found: { message: '网关未找到此会话或请求' },
            permission_denied: { message: '当前网关登录没有读取或操作此请求的权限' },
            invalid_params: { message: '网关不接受本次请求的数据格式' },
            runtime_draining: { message: '网关正在重启，请稍后再试' },
            execution_not_ready: { message: '当前运行尚不能接收改向，请稍候' },
            unsupported_control: { message: '当前运行不支持此改向方式' },
            stale_generation: { message: '当前运行轮次已结束，请查看最新消息' },
            revision_conflict: { message: '会话状态刚刚更新，请重试', status: 409, code: 'revision_conflict' },
            redirect_restart_limit_exceeded: { message: HERMES_REDIRECT_LIMIT_TEXT },
            session_busy: { message: '当前会话正在处理上一轮请求，请稍候', status: 409, code: 'session-busy' },
            already_running: { message: '当前会话正在处理上一轮请求，请稍候', status: 409, code: 'session-busy' },
            turn_in_progress: { message: '当前会话正在处理上一轮请求，请稍候', status: 409, code: 'session-busy' },
            unauthorized: { message: 'Hermes 登录已过期，请重新登录', status: 401, code: 'unauthorized' },
            unauthenticated: { message: 'Hermes 登录已过期，请重新登录', status: 401, code: 'unauthorized' },
            token_expired: { message: 'Hermes 登录已过期，请重新登录', status: 401, code: 'unauthorized' },
            rate_limited: { message: 'Hermes 请求过于频繁，请稍后再试', status: 429, code: 'rate_limited' },
            session_locked: { message: '当前会话正在整理上下文，请稍后再试', status: 409, code: 'session_locked' },
            compacting: { message: '当前会话正在整理上下文，请稍后再试', status: 409, code: 'session_locked' },
            profile_not_found: { message: '网关未找到该角色档案', status: 404, code: 'profile_not_found' },
            model_unavailable: { message: resolvedDetail ? `所选模型当前不可用（${resolvedDetail}）` : '所选模型当前不可用' },
            model_resolution_failed: { message: resolvedDetail ? `所选模型不可用（${resolvedDetail}）` : '所选模型不可用', status: 400, code: 'model_resolution_failed' },
            provider_error: { message: resolvedDetail ? `模型服务异常（${resolvedDetail}）` : '模型服务异常，请稍后重试' }
          }
          const known = Object.hasOwn(messages, reason) ? messages[reason]! : undefined
          if (known) {
            p.reject(new DashboardError(known.message, known.status ?? (Number(error.code) || 0),
              known.code ?? reason, undefined, errMeta, reason === 'token_expired'))
          } else {
            const safeReason = reason && /^[a-z0-9._-]{1,64}$/i.test(reason) ? reason : undefined
            const errCode = Number(error.code) || 0
            const detail = (rawMessage && rawMessage !== reason ? rawMessage : dataDetail || rawMessage) || safeReason || (errCode ? `code ${errCode}` : '')
            const context = detail ? `${p.method}: ${detail}` : p.method
            p.reject(new DashboardError(
              context ? `Hermes Dashboard 操作失败（${context}）` : 'Hermes Dashboard 操作失败',
              errCode,
              safeReason,
              undefined,
              errMeta
            ))
          }
        }
        else p.resolve(obj(frame.result))
      } else if (typeof frame.method === 'string') {
        for (const listener of this.listeners) listener(frame)
      }
    })
  }
  private attachHeartbeat(ws: WebSocket) {
    if (this.ended || this.cleanupHeartbeat) return
    const rawSocket = (ws as unknown as { _socket?: { setKeepAlive?: (enable: boolean, initialDelay?: number) => void } })._socket
    rawSocket?.setKeepAlive?.(true, 15_000)
    if (typeof ws.ping !== 'function') return
    let missedPongs = 0
    const clearPong = () => {
      if (this.pongTimer) {
        clearTimeout(this.pongTimer)
        this.pongTimer = undefined
      }
    }
    const onAlive = () => {
      missedPongs = 0
      clearPong()
    }
    ws.on('pong', onAlive)
    ws.on('message', onAlive)
    this.cleanupHeartbeat = () => {
      missedPongs = 0
      clearPong()
      if (this.pingTimer) {
        clearInterval(this.pingTimer)
        this.pingTimer = undefined
      }
      ws.off?.('pong', onAlive)
      ws.off?.('message', onAlive)
    }
    this.pingTimer = setInterval(() => {
      if (!this.isOpen || typeof ws.ping !== 'function') return
      if (this.pongTimer) return
      // Large outbound frames (e.g. multi-megabyte WS attachment uploads over slow links)
      // can legitimately keep the socket write buffer busy past a single ping window.
      if (this.bufferedAmount > 0) {
        missedPongs = 0
        return
      }
      this.pongTimer = setTimeout(() => {
        this.pongTimer = undefined
        if (this.ended) return
        if (this.bufferedAmount > 0) {
          missedPongs = 0
          return
        }
        missedPongs += 1
        if (missedPongs >= 2) this.close()
      }, 10_000)
      this.pongTimer.unref?.()
      try { ws.ping() } catch { this.close() }
    }, 25_000)
    this.pingTimer.unref?.()
  }
  probeLiveness(timeoutMs = 4_000): void {
    if (!this.isOpen || typeof this.ws.ping !== 'function') return
    if (this.bufferedAmount > 0) return
    if (this.pongTimer) clearTimeout(this.pongTimer)
    this.pongTimer = setTimeout(() => {
      this.pongTimer = undefined
      if (!this.ended && this.bufferedAmount === 0) this.close()
    }, timeoutMs)
    this.pongTimer.unref?.()
    try { this.ws.ping() } catch { this.close() }
  }
  static async connect(base: string, token: string, fetcher: Http = dashboardFetch): Promise<DashboardSocket> {
    const verified = normalizeDashboardUrl(base)
    const grant = await expectJson(await request(verified, '/api/auth/ws-ticket',
      jsonPost({}, { authorization: `Bearer ${token}` }), fetcher))
    const ticket = string(grant.ticket)
    if (!ticket || ticket.length > 4096) throw new DashboardError('Hermes Dashboard 未返回 WebSocket 连接票据')
    const url = buildDashboardWsUrl(verified, '/api/ws', { ticket })
    const ws = openDashboardRawWebSocket(url)
    let connection: DashboardSocket
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let offClose: (() => void) | undefined
      const cleanup = () => {
        ws.off?.('open', onOpen)
        ws.off?.('unexpected-response', onUnexpected)
        ws.off?.('error', onError)
        offClose?.()
      }
      const finish = (error?: Error) => {
        if (settled) return
        settled = true
        cleanup()
        if (error) reject(error)
        else resolve()
      }
      const onUnexpected = (_req: unknown, res: { statusCode?: number }) => {
        const status = res.statusCode ?? 0
        const msg = status === 401 || status === 403
          ? 'Hermes 验证失败或登录已过期，请重新登录'
          : `无法建立 Hermes Dashboard 会话连接（HTTP ${status || 404}）`
        finish(new DashboardError(msg, status, status ? `http-${status}` : 'handshake-rejected'))
        try { ws.terminate() } catch { /* ignore */ }
      }
      const onError = (error: Error) => {
        const match = /Unexpected server response:\s*(\d{3})/.exec(error.message)
        const status = match ? Number(match[1]) : 0
        const detail = sanitizeErrorDetail(error.message, [ticket])
        finish(new DashboardError(
          status === 401 || status === 403
            ? 'Hermes 验证失败或登录已过期，请重新登录'
            : detail
              ? `无法建立 Hermes Dashboard 会话连接（${detail}）`
              : '无法建立 Hermes Dashboard 会话连接',
          status,
          status ? `http-${status}` : 'connect-failed'
        ))
        try { ws.terminate() } catch { /* ignore */ }
      }
      const onOpen = () => finish()
      ws.once('unexpected-response', onUnexpected)
      ws.once('error', onError)
      connection = new DashboardSocket(ws, verified)
      offClose = connection.onClose(() => finish(new DashboardError('无法建立 Hermes Dashboard 会话连接')))
      if (ws.readyState === WebSocket.OPEN) {
        onOpen()
      } else {
        ws.once('open', onOpen)
      }
    })
    return connection!
  }
  onFrame(listener: (packet: JsonRecord) => void) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  onClose(listener: () => void) {
    if (this.ended) listener()
    else this.closeListeners.add(listener)
    return () => this.closeListeners.delete(listener)
  }
  get isOpen() { return !this.ended && this.ws.readyState === WebSocket.OPEN }
  get bufferedAmount() { return this.ended ? 0 : (this.ws.bufferedAmount ?? 0) }
  reply(id: string | number, result?: JsonRecord) {
    if (!this.ended && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id,
        ...(result ? { result } : { error: { code: -32601, message: 'Unsupported client request' } }) }))
    }
  }
  async call(method: string, params: JsonRecord = {}, timeoutMs = 30_000, maxFrameBytes = 16 * 1024 * 1024): Promise<JsonRecord> {
    if (this.ended || this.ws.readyState !== WebSocket.OPEN) throw new DashboardError('Hermes Dashboard 会话连接已关闭')
    const id = ++this.next
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new DashboardError('Hermes Dashboard 请求超时', 408, 'ws-timeout'))
      }, timeoutMs)
      this.pending.set(id, {
        method,
        resolve: r => { clearTimeout(timer); resolve(r) },
        reject: e => { clearTimeout(timer); reject(e) },
      })
      try {
        const serialized = JSON.stringify({ jsonrpc: '2.0', id, method, params })
        if (Buffer.byteLength(serialized) > maxFrameBytes) {
          clearTimeout(timer)
          this.pending.delete(id)
          reject(new DashboardError('Hermes Dashboard 请求内容超过大小上限', 413))
          return
        }
        this.ws.send(serialized)
      } catch {
        clearTimeout(timer)
        this.pending.delete(id)
        reject(new DashboardError('Hermes Dashboard 发送失败'))
      }
    })
  }
  close() { this.end(); this.ws.terminate() }
  private end() {
    if (this.ended) return
    this.ended = true
    this.cleanupHeartbeat?.()
    this.cleanupHeartbeat = undefined
    for (const p of this.pending.values()) {
      p.reject(new DashboardError('Hermes Dashboard 连接中断', 0, p.method === 'prompt.submit' ? 'submit-unconfirmed' : undefined))
    }
    this.pending.clear()
    for (const cb of this.closeListeners) cb()
    this.closeListeners.clear()
    this.listeners.clear()
  }
}
