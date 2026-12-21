import { createHash } from 'node:crypto'
import { Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import * as electron from 'electron'
import { buildConnector, fetch as undiciFetch, Pool, ProxyAgent, Socks5ProxyAgent, type Dispatcher } from 'undici'
import {
  normalizeProxyUrl,
  proxyKind,
  unbracketProxyHost,
  undiciProxyUrl,
  type ProxyKind
} from './proxyUrl'

/**
 * Node-side requests (fetch / ws) through a per-account proxy URL.
 * A configured but unusable proxy throws instead of silently going direct.
 * When no per-account proxy is configured, prefers Electron's Chromium `net.fetch`
 * so OS-level system proxies (e.g. macOS Clash / Surge) are automatically honored.
 */
const MAX_CACHED_DISPATCHERS = 32
const RETIRED_CLOSE_TIMEOUT_MS = 4_000
const dispatchers = new Map<string, ProxyDispatcher>()
const retiredDispatchers = new Map<ProxyDispatcher, Promise<void>>()

export interface ProxyTlsOptions {
  ca?: string | Buffer | Array<string | Buffer>
  rejectUnauthorized?: boolean
}

interface TransportTlsOptions {
  proxyTls?: ProxyTlsOptions
  requestTls?: ProxyTlsOptions
}

interface ProxyDispatcher {
  url: string
  dispatcher: Dispatcher
  sockets: Set<Socket>
}

type ResolvedTlsOptions = ProxyTlsOptions & { rejectUnauthorized: boolean }

function resolveTlsPolicy(options?: ProxyTlsOptions): { options: ResolvedTlsOptions; key: string } {
  const rejectUnauthorized = options?.rejectUnauthorized ?? (process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0')
  const ca = options?.ca
  const certificates = ca === undefined ? undefined : [ca].flat().map((cert) =>
    Buffer.isBuffer(cert) ? Buffer.from(cert) : cert
  )
  const fingerprints = certificates?.map((cert) => createHash('sha256').update(cert).digest('hex')) ?? null
  return { options: { ca: certificates, rejectUnauthorized }, key: JSON.stringify([rejectUnauthorized, fingerprints]) }
}

function requireProxy(raw: string): { url: string; kind: ProxyKind } {
  const url = normalizeProxyUrl(raw)
  const kind = url ? proxyKind(url) : null
  if (!url || !kind) throw new Error('代理地址无效，已拒绝直连发送（请检查账号的代理设置）')
  return { url, kind }
}

function buildDispatcher(url: string, kind: ProxyKind, tlsOptions?: TransportTlsOptions): ProxyDispatcher {
  const sockets = new Set<Socket>()
  const trackSocket = (socket: unknown): void => {
    if (socket instanceof Socket && !socket.destroyed && !socket.closed && !sockets.has(socket)) {
      sockets.add(socket)
      socket.once('close', () => sockets.delete(socket))
    }
  }
  const trackConnector = (connect: buildConnector.connector): buildConnector.connector => (options, callback) => {
    const hostname = unbracketProxyHost(options.hostname)
    const wrappedCallback: buildConnector.Callback = (...args) => {
      if (!args[0]) trackSocket(args[1])
      callback(...args)
    }
    const socket: unknown = connect({ ...options, hostname }, wrappedCallback)
    trackSocket(socket)
    return socket as ReturnType<buildConnector.connector>
  }
  let dispatcher: Dispatcher
  if (kind === 'socks') {
    dispatcher = new Socks5ProxyAgent(undiciProxyUrl(url), {
      requestTls: tlsOptions?.requestTls,
      connect: trackConnector(buildConnector({ timeout: 5_000 }))
    })
  } else {
    // Force HTTP/1.1 ALPN to the HTTPS proxy itself so HTTP CONNECT tunneling
    // never hangs against TLS proxies that also advertise HTTP/2 in ALPN.
    const pool = (origin: URL | string, options: object): Pool => {
      const { connect } = options as { connect: buildConnector.connector }
      return new Pool(origin, { ...options, connect: trackConnector(connect) })
    }
    dispatcher = new ProxyAgent({
      uri: url,
      proxyTls: kind === 'https' ? { ...tlsOptions?.proxyTls, allowH2: false } : undefined,
      requestTls: tlsOptions?.requestTls,
      clientFactory: pool,
      factory: pool
    })
  }
  return { url, dispatcher, sockets }
}

async function destroyProxyDispatcher(entry: ProxyDispatcher): Promise<void> {
  const destroyed = entry.dispatcher.destroy().catch(() => undefined)
  const socketClosures = [...entry.sockets].map(closeProxySocket)
  await Promise.all([destroyed, ...socketClosures])
}

function retireDispatcher(retired: ProxyDispatcher): void {
  let timer: ReturnType<typeof setTimeout> | undefined
  const closePromise = retired.dispatcher.close().catch(() => destroyProxyDispatcher(retired))
  const timeoutPromise = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      void destroyProxyDispatcher(retired).finally(resolve)
    }, RETIRED_CLOSE_TIMEOUT_MS)
    timer.unref?.()
  })
  const done = Promise.race([closePromise, timeoutPromise])
    .catch(() => undefined)
    .finally(() => {
      clearTimeout(timer)
      retiredDispatchers.delete(retired)
    })
  retiredDispatchers.set(retired, done)
}

function dispatcherFor(raw: string, tlsOptions?: TransportTlsOptions): Dispatcher {
  const { url, kind } = requireProxy(raw)
  const proxyTls = kind === 'https' ? resolveTlsPolicy(tlsOptions?.proxyTls) : undefined
  const requestTls = resolveTlsPolicy(tlsOptions?.requestTls)
  const key = JSON.stringify([url, proxyTls?.key, requestTls.key])
  let entry = dispatchers.get(key)
  if (entry) {
    dispatchers.delete(key)
  } else {
    entry = buildDispatcher(url, kind, { proxyTls: proxyTls?.options, requestTls: requestTls.options })
  }
  dispatchers.set(key, entry)

  if (dispatchers.size > MAX_CACHED_DISPATCHERS) {
    const oldest = dispatchers.entries().next().value
    if (oldest) {
      const [retiredKey, retired] = oldest
      dispatchers.delete(retiredKey)
      retireDispatcher(retired)
    }
  }
  return entry.dispatcher
}

export async function closeProxyDispatcher(proxyUrl: string | undefined | null): Promise<void> {
  const normalized = normalizeProxyUrl(proxyUrl)
  if (!normalized) return
  const toDestroy: ProxyDispatcher[] = []
  const pendingRetired: Promise<void>[] = []
  for (const [key, entry] of dispatchers) {
    if (entry.url === normalized) {
      dispatchers.delete(key)
      toDestroy.push(entry)
    }
  }
  for (const [entry, done] of retiredDispatchers) {
    if (entry.url === normalized) {
      toDestroy.push(entry)
      pendingRetired.push(done)
    }
  }
  await Promise.allSettled([
    ...toDestroy.map((entry) => destroyProxyDispatcher(entry)),
    ...pendingRetired
  ])
}

export async function closeProxyDispatchers(): Promise<void> {
  const entries = [...dispatchers.values(), ...retiredDispatchers.keys()]
  const closing = [...retiredDispatchers.values()]
  dispatchers.clear()
  await Promise.allSettled([
    ...entries.map((entry) => destroyProxyDispatcher(entry)),
    ...closing
  ])
}

export function closeProxySocket(socket: Duplex): Promise<void> {
  return new Promise((resolve) => {
    if (socket.closed) {
      resolve()
      return
    }
    socket.once('close', resolve)
    socket.destroy()
  })
}

function systemAwareFetch(input: string, init?: RequestInit): Promise<Response> {
  try {
    if (
      electron?.app &&
      typeof electron.app.isReady === 'function' &&
      electron.app.isReady() &&
      electron.net &&
      typeof electron.net.fetch === 'function'
    ) {
      return electron.net.fetch(input, init as never) as unknown as Promise<Response>
    }
  } catch {
    /* fallback to global fetch in plain Node / unit tests */
  }
  return fetch(input, init)
}

export function proxyFetch(
  proxyUrl: string | undefined,
  input: string,
  init?: RequestInit,
  tlsOpts?: TransportTlsOptions
): Promise<Response> {
  if (!proxyUrl?.trim()) return systemAwareFetch(input, init)
  const dispatcher = dispatcherFor(proxyUrl, tlsOpts)
  return undiciFetch(input, { ...(init as object), dispatcher } as never) as unknown as Promise<Response>
}
