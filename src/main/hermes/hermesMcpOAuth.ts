import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import * as electron from 'electron'
import type { HermesMcpOAuthPollResult, HermesMcpOAuthStartResult } from '@shared/ipc'
import {
  assertSafeSegment,
  DashboardError,
  obj,
  safeExternalHttpUrl,
  sanitizeErrorDetail,
  str,
  type JsonRecord
} from './hermesDashboard'
import {
  isUnsupportedRpcError,
  options,
  registerDashboardCleanupHook,
  withStatusSocket
} from './hermesDashboardCore'
import { credentialOwner, getHermesAccountRevision } from './hermesStore'

const MCP_OAUTH_LOOPBACK_TTL_MS = 5 * 60_000
const MCP_OAUTH_CALLBACK_TIMEOUT_MS = 15_000
const STATIC_SECURITY_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': "default-src 'none'; sandbox",
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store'
} as const

const STATIC_CALLBACK_HTML =
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Hermes Bot</title></head>' +
  '<body><p>MCP 授权回调已接收，请返回 Hermes Bot 应用查看状态。</p></body></html>'

const STATIC_UNAVAILABLE_HTML =
  '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Hermes Bot</title></head>' +
  '<body><p>该授权回调已失效或已完成处理，请返回 Hermes Bot 应用。</p></body></html>'

interface ActiveMcpOAuthListener {
  key: string
  accountId: string
  owner: string
  revision: symbol
  ownerRevision: symbol
  name: string
  sessionId: string
  server: Server
  timer: ReturnType<typeof setTimeout>
  handled: boolean
  closed: boolean
}

const activeListeners = new Map<string, ActiveMcpOAuthListener>()
const pendingListeners = new Set<ActiveMcpOAuthListener>()

function listenerKey(accountId: string, sessionId: string): string {
  return `${accountId}:${sessionId}`
}

function closeListenerEntry(entry: ActiveMcpOAuthListener, force = true): void {
  pendingListeners.delete(entry)
  if (entry.key && activeListeners.get(entry.key) === entry) {
    activeListeners.delete(entry.key)
  }
  if (entry.closed) return
  entry.closed = true
  clearTimeout(entry.timer)
  try {
    entry.server.close()
    const srv = entry.server as Server & {
      closeIdleConnections?: () => void
      closeAllConnections?: () => void
    }
    srv.closeIdleConnections?.()
    if (force) srv.closeAllConnections?.()
  } catch {
    /* ignore close errors */
  }
}

export function closeMcpOAuthListener(accountId: string, sessionId: string): void {
  const entry = activeListeners.get(listenerKey(accountId, sessionId))
  if (entry) closeListenerEntry(entry)
}

export function activeMcpOAuthListenerCount(): number {
  return activeListeners.size
}

registerDashboardCleanupHook((id, owner) => {
  const allEntries = [...new Set([...activeListeners.values(), ...pendingListeners])]
  if (id === '*') {
    for (const entry of allEntries) {
      closeListenerEntry(entry)
    }
    return
  }
  for (const entry of allEntries) {
    if (
      entry.accountId === id ||
      entry.owner === id ||
      (owner !== undefined && (entry.owner === owner || entry.accountId === owner))
    ) {
      closeListenerEntry(entry)
    }
  }
})

function writeStaticResponse(res: ServerResponse, statusCode: number, html: string): void {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(statusCode, STATIC_SECURITY_HEADERS)
  res.end(html)
}

function openExternalUrl(url: string): void {
  try {
    const shell = (electron as { shell?: { openExternal?: (target: string) => Promise<void> } }).shell
    if (typeof shell?.openExternal === 'function') {
      void Promise.resolve(shell.openExternal(url)).catch(() => undefined)
    }
  } catch {
    /* ignore shell.openExternal errors in restricted environments */
  }
}

function createLoopbackEntry(accountId: string, name: string): {
  entry: ActiveMcpOAuthListener
  redirectUriPromise: Promise<string>
} {
  const owner = credentialOwner(accountId)
  const revision = getHermesAccountRevision(accountId)
  const ownerRevision = getHermesAccountRevision(owner)

  const entry: ActiveMcpOAuthListener = {
    key: '',
    accountId,
    owner,
    revision,
    ownerRevision,
    name,
    sessionId: '',
    server: null as unknown as Server,
    timer: setTimeout(() => closeListenerEntry(entry), MCP_OAUTH_LOOPBACK_TTL_MS).unref(),
    handled: false,
    closed: false
  }

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      let url: URL
      try {
        url = new URL(req.url || '/', 'http://127.0.0.1')
      } catch {
        writeStaticResponse(res, 400, STATIC_UNAVAILABLE_HTML)
        return
      }
      if (req.method !== 'GET' || url.pathname !== '/callback') {
        if (!res.writableEnded && !res.destroyed) {
          res.writeHead(404, {
            'content-type': 'text/plain; charset=utf-8',
            'content-security-policy': "default-src 'none'; sandbox",
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store'
          })
          res.end('Not Found')
        }
        return
      }
      if (entry.closed || entry.handled || !entry.sessionId) {
        writeStaticResponse(res, 409, STATIC_UNAVAILABLE_HTML)
        return
      }
      entry.handled = true

      if (
        getHermesAccountRevision(entry.accountId) !== entry.revision ||
        getHermesAccountRevision(entry.owner) !== entry.ownerRevision
      ) {
        writeStaticResponse(res, 409, STATIC_UNAVAILABLE_HTML)
        closeListenerEntry(entry, false)
        return
      }

      const code = url.searchParams.get('code') ?? ''
      const state = url.searchParams.get('state') ?? ''
      const error = url.searchParams.get('error') ?? ''
      const iss = url.searchParams.get('iss') ?? ''

      const callbackParams: JsonRecord = {
        ...options(entry.accountId),
        name: entry.name,
        session_id: entry.sessionId,
        ...(code ? { code } : {}),
        ...(state ? { state } : {}),
        ...(error ? { error } : {}),
        ...(iss ? { iss } : {})
      }

      try {
        await withStatusSocket(entry.accountId, async (link) => {
          if (
            getHermesAccountRevision(entry.accountId) !== entry.revision ||
            getHermesAccountRevision(entry.owner) !== entry.ownerRevision
          ) {
            throw new DashboardError('Hermes 登录已更改，请刷新', 409)
          }
          return link.call('mcp.servers.oauth.callback', callbackParams, MCP_OAUTH_CALLBACK_TIMEOUT_MS)
        })
      } catch {
        /* pollMcpOAuth reports gateway-side status; keep browser response static and safe */
      } finally {
        writeStaticResponse(res, 200, STATIC_CALLBACK_HTML)
        closeListenerEntry(entry, false)
      }
    })()
  })

  entry.server = server
  server.unref()

  const redirectUriPromise = new Promise<string>((resolve, reject) => {
    const onError = (err: Error) => {
      closeListenerEntry(entry)
      reject(new DashboardError(`无法启动本地 MCP OAuth 回调监听：${err.message}`))
    }
    server.once('error', onError)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError)
      const addr = server.address() as AddressInfo | null
      if (!addr || typeof addr.port !== 'number' || addr.port <= 0) {
        closeListenerEntry(entry)
        reject(new DashboardError('无法分配本地 MCP OAuth 回调端口'))
        return
      }
      resolve(`http://127.0.0.1:${addr.port}/callback`)
    })
  })

  return { entry, redirectUriPromise }
}

function normalizeMcpOAuthStatus(raw: unknown): 'pending' | 'approved' | 'error' {
  const status = str(raw)
  if (status === 'approved' || status === 'error') return status
  return 'pending'
}

export async function startMcpOAuth(accountId: string, rawName: string): Promise<HermesMcpOAuthStartResult> {
  const name = assertSafeSegment(rawName, 'MCP 服务名称')
  for (const pending of [...pendingListeners]) {
    if (pending.accountId === accountId && pending.name === name) {
      closeListenerEntry(pending)
    }
  }
  const { entry, redirectUriPromise } = createLoopbackEntry(accountId, name)
  pendingListeners.add(entry)

  let redirectUri: string
  try {
    redirectUri = await redirectUriPromise
  } catch (error) {
    closeListenerEntry(entry)
    throw error
  }

  if (entry.closed) {
    throw new DashboardError('MCP OAuth 授权已被新的请求取代或取消', 409)
  }

  let res: JsonRecord
  try {
    res = await withStatusSocket(accountId, (link) =>
      link.call('mcp.servers.oauth.start', {
        ...options(accountId),
        name,
        client_redirect_uri: redirectUri
      })
    )
  } catch (error) {
    closeListenerEntry(entry)
    if (isUnsupportedRpcError(error)) {
      throw new DashboardError('当前 Hermes 网关版本不支持桌面端 MCP OAuth 授权', 501, 'mcp-oauth-unsupported')
    }
    throw error
  }

  if (entry.closed) {
    throw new DashboardError('MCP OAuth 授权已被新的请求取代或取消', 409)
  }

  const sessionId = str(res.session_id ?? res.sessionId)
  const rawAuthUrl = res.auth_url ?? res.authUrl
  const authUrl = safeExternalHttpUrl(rawAuthUrl) ?? ''
  const status = normalizeMcpOAuthStatus(res.status)

  if (status === 'pending' && (!sessionId || !authUrl)) {
    closeListenerEntry(entry)
    throw new DashboardError('网关返回的 MCP OAuth 授权会话或地址无效', 502)
  }

  // Close any superseded listener for the same account + MCP server name.
  for (const existing of [...activeListeners.values()]) {
    if (existing.accountId === accountId && existing.name === name) {
      closeListenerEntry(existing)
    }
  }

  if (
    getHermesAccountRevision(entry.accountId) !== entry.revision ||
    getHermesAccountRevision(entry.owner) !== entry.ownerRevision
  ) {
    closeListenerEntry(entry)
    throw new DashboardError('Hermes 登录已更改，请刷新', 409)
  }

  if (status === 'approved' || status === 'error') {
    closeListenerEntry(entry)
  } else {
    pendingListeners.delete(entry)
    entry.sessionId = sessionId
    entry.key = listenerKey(accountId, sessionId)
    activeListeners.set(entry.key, entry)
    openExternalUrl(authUrl)
  }

  return {
    ok: res.ok !== false && status !== 'error',
    sessionId,
    authUrl,
    flow: str(res.flow) || 'oauth',
    status
  }
}

export async function pollMcpOAuth(
  accountId: string,
  rawName: string,
  rawSessionId: string
): Promise<HermesMcpOAuthPollResult> {
  const name = assertSafeSegment(rawName, 'MCP 服务名称')
  const sessionId = assertSafeSegment(rawSessionId, 'OAuth 会话 ID')
  let res: JsonRecord
  try {
    res = await withStatusSocket(accountId, (link) =>
      link.call('mcp.servers.oauth.poll', {
        ...options(accountId),
        name,
        session_id: sessionId
      })
    )
  } catch (error) {
    closeMcpOAuthListener(accountId, sessionId)
    throw error
  }
  const status = normalizeMcpOAuthStatus(res.status)
  if (status === 'approved' || status === 'error') {
    closeMcpOAuthListener(accountId, sessionId)
  }

  const rawErrorMessage = res.error_message ?? res.errorMessage
  const rawAuthUrl = res.auth_url ?? res.authUrl
  const authUrl = rawAuthUrl === undefined
    ? undefined
    : rawAuthUrl === null
      ? null
      : (safeExternalHttpUrl(rawAuthUrl) ?? null)

  const tools = Array.isArray(res.tools)
    ? res.tools
      .map((rawTool) => {
        const tool = obj(rawTool)
        const toolName = str(tool.name)
        if (!toolName) return undefined
        const desc = str(tool.description)
        return { name: toolName, ...(desc ? { description: desc } : {}) }
      })
      .filter((t): t is { name: string; description?: string } => Boolean(t))
    : undefined

  return {
    ok: res.ok !== false,
    sessionId: str(res.session_id ?? res.sessionId) || sessionId,
    status,
    ...(rawErrorMessage !== undefined
      ? { errorMessage: typeof rawErrorMessage === 'string' ? sanitizeErrorDetail(rawErrorMessage) : null }
      : {}),
    ...(authUrl !== undefined ? { authUrl } : {}),
    ...(tools !== undefined ? { tools } : {})
  }
}

export async function cancelMcpOAuth(
  accountId: string,
  rawName: string,
  rawSessionId: string
): Promise<{ ok: boolean; cancelled: boolean }> {
  const name = assertSafeSegment(rawName, 'MCP 服务名称')
  const sessionId = assertSafeSegment(rawSessionId, 'OAuth 会话 ID')
  closeMcpOAuthListener(accountId, sessionId)
  try {
    await withStatusSocket(accountId, (link) =>
      link.call('mcp.servers.oauth.cancel', {
        ...options(accountId),
        name,
        session_id: sessionId
      })
    )
  } catch {
    /* best-effort gateway cancel */
  }
  return { ok: true, cancelled: true }
}
