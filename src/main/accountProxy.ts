/**
 * Per-account client egress proxy store, encrypted via Electron safeStorage.
 */
import { statSync } from 'node:fs'
import { isIP } from 'node:net'
import { join } from "node:path"
import { domainToASCII } from 'node:url'
import { app, safeStorage } from "electron"
import { isSafeRecordKey, type MuseProxyMode, type MuseProxyView } from '@shared/ipc'
import { createMutex } from "@shared/proxyPool"
import { readJsonFile, writeJsonAtomicAsync } from "./jsonFile"
import { closeProxyDispatcher } from './proxyTransport'
import { normalizeProxyUrl } from "./proxyUrl"
import { isRealEncryptionAvailable } from './safeStorage'

export type { MuseProxyMode, MuseProxyView }

/** One lock for both proxy files: every change is read-modify-write across awaits. */
const withProxyStoreLock = createMutex()

export interface MuseProxyConfig {
  mode: MuseProxyMode
  host?: string
  port?: number
  username?: string
  password?: string
}

interface StoredEntry {
  enc: string
  /** null means a manually saved configuration; undefined is the legacy format. */
  poolItemId?: string | null
}

type StoreFile = Record<string, StoredEntry>

interface DecryptedCacheEntry {
  enc: string
  config: MuseProxyConfig
}

let readSnapshot: { path: string; signature: string; records: StoreFile } | undefined
const decryptedCache = new Map<string, DecryptedCacheEntry>()

function storePath(): string {
  return join(app.getPath("userData"), "hermes-account-proxy.json")
}

function legacyStorePath(): string {
  return join(app.getPath("userData"), "muse-account-proxy.json")
}

function toNullProtoStore(raw: StoreFile): StoreFile {
  const out = Object.create(null) as StoreFile
  for (const key of Object.keys(raw)) {
    if (!isSafeRecordKey(key) || !Object.hasOwn(raw, key)) continue
    out[key] = raw[key]!
  }
  return out
}

function readStoreFromDisk(path = storePath()): StoreFile {
  const raw = readJsonFile<StoreFile>(
    path,
    Object.create(null) as StoreFile,
    (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
  )
  return toNullProtoStore(raw)
}

function readStoreSnapshot(): StoreFile {
  let path = storePath()
  let stat: ReturnType<typeof statSync> | undefined
  try {
    stat = statSync(path, { bigint: true, throwIfNoEntry: false })
    if (!stat) {
      const legacy = legacyStorePath()
      stat = statSync(legacy, { bigint: true, throwIfNoEntry: false })
      if (stat) path = legacy
    }
  } catch {
    return readStoreFromDisk(path)
  }
  if (!stat) {
    readSnapshot = undefined
    decryptedCache.clear()
    return Object.create(null) as StoreFile
  }
  const signature = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  if (readSnapshot?.path === path && readSnapshot.signature === signature) {
    return readSnapshot.records
  }
  const records = readStoreFromDisk(path)
  readSnapshot = { path, signature, records }
  return records
}

async function writeStore(store: StoreFile): Promise<void> {
  const path = storePath()
  readSnapshot = undefined
  await writeJsonAtomicAsync(path, store)
  try {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false })
    if (stat) {
      readSnapshot = {
        path,
        signature: `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
        records: toNullProtoStore(store)
      }
      return
    }
  } catch {
    // Fall back to leaving snapshot invalidated if statSync fails.
  }
  readSnapshot = undefined
}

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function formatHostForUrl(host: string): string {
  const clean = host.trim()
  if (clean.includes(":") && !clean.startsWith("[")) return `[${clean}]`
  return clean
}

function splitHostAndPort(
  hostPort: string,
  fallbackPort?: number
): { host: string; port: number; extraParts?: string[] } | null {
  const raw = hostPort.trim()
  if (!raw) return null

  if (raw.startsWith("[")) {
    const closeIdx = raw.indexOf("]")
    if (closeIdx <= 1) return null
    const host = raw.slice(0, closeIdx + 1)
    const rest = raw.slice(closeIdx + 1)
    if (!rest) {
      if (!fallbackPort) return null
      return { host, port: fallbackPort }
    }
    if (!rest.startsWith(":")) return null
    const afterColon = rest.slice(1).split(":")
    const port = Number(afterColon[0])
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null
    return {
      host,
      port,
      extraParts: afterColon.length > 1 ? afterColon.slice(1) : undefined
    }
  }

  const parts = raw.split(":")
  if (parts.length === 1) {
    if (!fallbackPort) return null
    const host = parts[0]!.trim()
    if (!host) return null
    return { host, port: fallbackPort }
  }

  // `host:port` or `host:port:username:password`
  const host = parts[0]!.trim()
  const port = Number(parts[1])
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null
  return {
    host,
    port,
    extraParts: parts.length > 2 ? parts.slice(2) : undefined
  }
}

function normalize(cfg: MuseProxyConfig | null | undefined): MuseProxyConfig {
  if (!cfg || cfg.mode === "direct") return { mode: "direct" }
  if (!["http", "https", "socks5", "socks5h"].includes(cfg.mode)) throw new Error("Invalid proxy mode")
  const rawHost = (cfg.host || "").trim()

  // If the user pasted a full URL (`https://user:pass@host:port`) or `host:port:user:pass`
  // into the single-account Host input, honor the scheme (`https` stays `https`) and credentials.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(rawHost) || (!cfg.port && rawHost.includes(":"))) {
    const parsed = parseProxyLine(rawHost, cfg.mode)
    if (parsed && parsed.mode !== "direct" && parsed.host && parsed.port) {
      const explicitPort = Number(cfg.port)
      const validExplicitPort = Number.isInteger(explicitPort) && explicitPort >= 1 && explicitPort <= 65535
      cfg = {
        mode: /^[a-z][a-z0-9+.-]*:\/\//i.test(rawHost) ? parsed.mode : cfg.mode,
        host: parsed.host,
        port: /^[a-z][a-z0-9+.-]*:\/\//i.test(rawHost) ? parsed.port : validExplicitPort ? explicitPort : parsed.port,
        username: cfg.username?.trim() || parsed.username?.trim() || undefined,
        password: cfg.password || parsed.password || undefined
      }
    }
  }

  const host = cfg.host?.trim() ?? ''
  // A bare host must not be able to introduce URL userinfo, a path, or another port.
  if ((host.includes(':') && isIP(host.replace(/^\[|\]$/g, '')) !== 6) || /[\s/@\\?#]/.test(host)) {
    throw new Error('Invalid proxy host')
  }
  const rawPort = cfg.port ?? (cfg.mode === 'https' ? 443 : cfg.mode === 'http' ? 80 : undefined)
  const port = Number(rawPort)
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("Proxy host and port (1–65535) are required")
  }
  return {
    mode: cfg.mode,
    host,
    port,
    username: cfg.username?.trim() || undefined,
    password: cfg.password || undefined
  }
}

function proxyIdentity(cfg: MuseProxyConfig): string {
  const rawHost = cfg.host?.trim().toLowerCase() ?? ''
  const address = rawHost.replace(/^\[|\]$/g, '')
  const host = isIP(address) === 6 && !address.includes('%')
    ? new URL(`http://[${address}]`).hostname
    : /^[\p{L}\p{N}\p{M}_.-]+$/u.test(rawHost)
      ? (domainToASCII(rawHost) || rawHost).replace(/\.$/, '')
      : rawHost
  return JSON.stringify([cfg.mode, host, cfg.port, cfg.username])
}

/** A proxy is configured but cannot be read (keychain/safeStorage). Never go direct silently. */
export class ProxyConfigUnreadableError extends Error {
  constructor(detail?: string) {
    super(`代理配置无法读取（系统钥匙串/加密不可用${detail ? `：${detail}` : ""}），已阻止直连；请重新保存该账号的代理`)
    this.name = "ProxyConfigUnreadableError"
  }
}

async function loadProxyConfigFromStore(store: StoreFile, accountId: string): Promise<MuseProxyConfig> {
  if (!isSafeRecordKey(accountId)) return { mode: "direct" }
  const entry = Object.hasOwn(store, accountId) ? store[accountId] : undefined
  if (!entry?.enc) {
    decryptedCache.delete(accountId)
    return { mode: "direct" }
  }
  const cached = decryptedCache.get(accountId)
  if (cached && cached.enc === entry.enc) {
    return { ...cached.config }
  }
  const available = await isRealEncryptionAvailable()
  if (!available) throw new ProxyConfigUnreadableError()
  try {
    let decrypted: string
    if (typeof safeStorage.decryptStringAsync === "function") {
      const res = await safeStorage.decryptStringAsync(Buffer.from(entry.enc, "base64"))
      decrypted = typeof res === "string" ? res : res.result
    } else {
      decrypted = safeStorage.decryptString(Buffer.from(entry.enc, "base64"))
    }
    const config = normalize(JSON.parse(decrypted) as MuseProxyConfig)
    decryptedCache.set(accountId, { enc: entry.enc, config })
    return { ...config }
  } catch (err) {
    throw new ProxyConfigUnreadableError(err instanceof Error ? err.message : undefined)
  }
}

export async function loadProxyConfig(accountId: string): Promise<MuseProxyConfig> {
  if (!isSafeRecordKey(accountId)) return { mode: "direct" }
  return loadProxyConfigFromStore(readStoreSnapshot(), accountId)
}

export async function getAccountProxyPresence(accountIds: string[]): Promise<Map<string, boolean>> {
  const store = readStoreSnapshot()
  const presence = new Map<string, boolean>()
  await Promise.all(
    accountIds.map(async (accountId) => {
      if (!isSafeRecordKey(accountId) || !Object.hasOwn(store, accountId) || !store[accountId]?.enc) {
        presence.set(accountId, false)
        return
      }
      const cfg = await loadProxyConfigFromStore(store, accountId).catch(() => null)
      presence.set(accountId, Boolean(cfg && buildAccountProxyUrl(cfg)))
    })
  )
  return presence
}

export async function getProxyView(accountId: string): Promise<MuseProxyView> {
  const cfg = await loadProxyConfig(accountId)
  if (cfg.mode === "direct") return { mode: "direct", hasPassword: false }
  return {
    mode: cfg.mode,
    host: cfg.host,
    port: cfg.port,
    username: cfg.username,
    hasPassword: Boolean(cfg.password)
  }
}

export async function saveProxyConfig(accountId: string, input: MuseProxyConfig): Promise<MuseProxyView> {
  return withProxyStoreLock(() => saveProxyConfigUnlocked(accountId, input))
}

async function isProxyUrlInUse(store: StoreFile, targetUrl: string, excludeAccountId: string): Promise<boolean> {
  const normalizedTarget = normalizeProxyUrl(targetUrl) ?? targetUrl
  for (const otherId of Object.keys(store)) {
    if (otherId === excludeAccountId || !store[otherId]?.enc) continue
    const cfg = await loadProxyConfigFromStore(store, otherId).catch(() => null)
    const otherUrl = cfg ? buildAccountProxyUrl(cfg) : null
    if (otherUrl && (normalizeProxyUrl(otherUrl) ?? otherUrl) === normalizedTarget) return true
  }
  return false
}

async function saveProxyConfigUnlocked(accountId: string, input: MuseProxyConfig): Promise<MuseProxyView> {
  if (!isSafeRecordKey(accountId)) throw new TypeError("Invalid accountId")
  const next = normalize(input)
  const store = toNullProtoStore(readStoreSnapshot())
  const prev = await loadProxyConfig(accountId).catch(() => null)
  const prevUrl = prev ? buildAccountProxyUrl(prev) : null

  if (next.mode === "direct") {
    delete store[accountId]
    decryptedCache.delete(accountId)
    await writeStore(store)
    if (prevUrl && !(await isProxyUrlInUse(store, prevUrl, accountId))) {
      await closeProxyDispatcher(prevUrl)
    }
    return { mode: "direct", hasPassword: false }
  }
  // A blank password in the editor can retain credentials for the same proxy identity.
  if (!next.password && prev?.password && proxyIdentity(prev) === proxyIdentity(next)) {
    next.password = prev.password
  }
  if (next.password && !next.username) throw new Error('Proxy password requires a username')
  const normalizedNextUrl = normalizeProxyUrl(buildAccountProxyUrl(next))
  if (!normalizedNextUrl) throw new Error('Invalid proxy host or port')
  const available = await isRealEncryptionAvailable()
  if (!available) {
    throw new Error("safeStorage encryption unavailable; refusing to store proxy credentials in plaintext")
  }
  const encBuf =
    typeof safeStorage.encryptStringAsync === "function"
      ? await safeStorage.encryptStringAsync(JSON.stringify(next))
      : safeStorage.encryptString(JSON.stringify(next))
  const enc = encBuf.toString("base64")
  store[accountId] = { enc, poolItemId: null }
  await writeStore(store)
  decryptedCache.set(accountId, { enc, config: { ...next } })
  const normalizedPrevUrl = prevUrl ? (normalizeProxyUrl(prevUrl) ?? prevUrl) : null
  if (prevUrl && normalizedPrevUrl !== normalizedNextUrl && !(await isProxyUrlInUse(store, prevUrl, accountId))) {
    await closeProxyDispatcher(prevUrl)
  }
  return {
    mode: next.mode,
    host: next.host,
    port: next.port,
    username: next.username,
    hasPassword: Boolean(next.password)
  }
}

export async function clearProxyConfig(accountId: string): Promise<void> {
  await withProxyStoreLock(() => saveProxyConfigUnlocked(accountId, { mode: "direct" }))
}

export function buildAccountProxyUrl(cfg: MuseProxyConfig): string | null {
  if (cfg.mode === "direct" || !cfg.host || !cfg.port) return null
  const auth =
    cfg.username && cfg.password
      ? `${encodeURIComponent(cfg.username)}:${encodeURIComponent(cfg.password)}@`
      : cfg.username
        ? `${encodeURIComponent(cfg.username)}@`
        : ""
  const host = formatHostForUrl(cfg.host)
  return `${cfg.mode}://${auth}${host}:${cfg.port}`
}

/**
 * Resolve the per-account proxy URL string (`http://...`, `https://...`, `socks5://...`, `socks5h://...`)
 * for Node-side `proxyFetch` / `proxyWsAgent` callers (Grok, Dot, Hermes, etc.).
 * Throws `ProxyConfigUnreadableError` if a proxy is configured on disk yet
 * `safeStorage` cannot decrypt it — never silently falls back to direct.
 */
export async function loadAccountProxyUrl(accountId: string): Promise<string | undefined> {
  const cfg = await loadProxyConfig(accountId)
  return buildAccountProxyUrl(cfg) ?? undefined
}

/** Parse one proxy line (`https://u:p@h:p`, `socks5://u:p@h:p`, `http://h:p`, `h:p:u:p`, `h:p`). */
export function parseProxyLine(
  line: string,
  defaultMode: Exclude<MuseProxyMode, "direct"> = "socks5"
): MuseProxyConfig | null {
  const trimmed = line.trim()
  if (!trimmed || trimmed.startsWith("#")) return null

  const schemeMatch = /^(https?|socks5h?|socks):\/\/(.+)$/i.exec(trimmed)
  if (schemeMatch) {
    const rawScheme = schemeMatch[1]!.toLowerCase()
    const mode: Exclude<MuseProxyMode, "direct"> =
      rawScheme === "https"
        ? "https"
        : rawScheme === "http"
          ? "http"
          : rawScheme === "socks5h"
            ? "socks5h"
            : "socks5"
    const rest = schemeMatch[2]!.replace(/[/?#].*$/, "")
    const atIdx = rest.lastIndexOf("@")
    const hostPortPart = atIdx >= 0 ? rest.slice(atIdx + 1) : rest
    const authPart = atIdx >= 0 ? rest.slice(0, atIdx) : ""
    const defaultPort = mode === "https" ? 443 : mode === "http" ? 80 : undefined
    const parsedHostPort = splitHostAndPort(hostPortPart, defaultPort)
    if (!parsedHostPort) return null

    let username: string | undefined
    let password: string | undefined
    if (authPart) {
      const cIdx = authPart.indexOf(":")
      if (cIdx >= 0) {
        username = safeDecodeURIComponent(authPart.slice(0, cIdx))
        password = safeDecodeURIComponent(authPart.slice(cIdx + 1))
      } else {
        username = safeDecodeURIComponent(authPart)
      }
    } else if (parsedHostPort.extraParts && parsedHostPort.extraParts.length > 0) {
      // Vendor format with scheme: `https://gate.provider.com:7000:user:pass`
      username = safeDecodeURIComponent(parsedHostPort.extraParts[0]?.trim() ?? "")
      password =
        parsedHostPort.extraParts.length > 1
          ? safeDecodeURIComponent(parsedHostPort.extraParts.slice(1).join(":"))
          : undefined
    }
    return {
      mode,
      host: parsedHostPort.host,
      port: parsedHostPort.port,
      username: username || undefined,
      password: password || undefined
    }
  }

  // `user:pass@host:port` without scheme
  if (trimmed.includes("@")) {
    const atIdx = trimmed.lastIndexOf("@")
    const authPart = trimmed.slice(0, atIdx)
    const hostPort = trimmed.slice(atIdx + 1)
    const parsedHostPort = splitHostAndPort(hostPort)
    if (!parsedHostPort) return null
    const cIdx = authPart.indexOf(":")
    const username = cIdx >= 0 ? safeDecodeURIComponent(authPart.slice(0, cIdx)).trim() : safeDecodeURIComponent(authPart).trim()
    const password = cIdx >= 0 ? safeDecodeURIComponent(authPart.slice(cIdx + 1)) : undefined
    return {
      mode: defaultMode,
      host: parsedHostPort.host,
      port: parsedHostPort.port,
      username: username || undefined,
      password: password || undefined
    }
  }

  // `host:port` or `host:port:user:pass` (including `[::1]:1080`)
  const parsedHostPort = splitHostAndPort(trimmed)
  if (parsedHostPort) {
    const username = parsedHostPort.extraParts?.[0]?.trim() || undefined
    const password =
      parsedHostPort.extraParts && parsedHostPort.extraParts.length > 1
        ? parsedHostPort.extraParts.slice(1).join(":")
        : undefined
    return {
      mode: defaultMode,
      host: parsedHostPort.host,
      port: parsedHostPort.port,
      username,
      password
    }
  }
  return null
}
