import { randomUUID } from 'node:crypto'
/**
 * Encrypted credential & endpoint store for Nous Research Hermes Agent accounts.
 *
 * Persists `hermes-accounts.json` in `userData` with `0600` atomic writes.
 * API keys (`API_SERVER_KEY`) are encrypted via Electron `safeStorage`
 * (fail-closed: refuses plaintext storage if keychain encryption is unavailable).
 * Raw API keys never cross IPC to the renderer process.
 */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { app, safeStorage } from 'electron'
import { normalizeHermesBaseUrl, parseHermesApiUrl } from '@shared/hermesApiUrl'
import { isSafeRecordKey } from '@shared/ipc'
import { createMutex } from '@shared/proxyPool'
import { readJsonFile, writeJsonAtomicAsync } from '../jsonFile'
import { isRealEncryptionAvailable } from '../safeStorage'
import { DashboardError, normalizeDashboardUrl, normalizeDashboardUserKey, sanitizeDashboardUser, type DashboardCredential } from './hermesDashboard'

const STORE_FILE = 'hermes-accounts.json'
const withStoreLock = createMutex()
const accountRevisions = new Map<string, symbol>()
const apiKeyCache = new Map<string, { revision: symbol; enc: string; value: string }>()
const dashboardAuthCache = new Map<string, { revision: symbol; enc: string; value: DashboardCredential }>()
let defaultRevision = Symbol()

export interface StoredHermesAccountRecord {
  baseUrl: string
  displayName?: string
  model?: string
  modelProvider?: string
  /** Base64 safeStorage ciphertext for API_SERVER_KEY (omitted for unauthenticated local servers). */
  apiKeyEnc?: string
  credentialRef?: string
  credentialOnly?: boolean
  dashboardAuthEnc?: string
  dashboardProfile?: string
  dashboardUser?: string
  updatedAtMs: number
}

// Persist these checkpoints in the same atomic write as removal of the credentials.
// Keep them out of account enumeration, including on ordinary read-modify-writes.
const DELETIONS_KEY = ':gateway-deletions'
const deletions = Symbol(DELETIONS_KEY)
type PendingDeletion = { accounts: string[]; cleared: number; notified: number }
type StoredHermesAccountMap = Record<string, StoredHermesAccountRecord> & { [deletions]?: PendingDeletion[] }

interface GatewayDeletionEffects {
  stop(owner: string, accounts: string[]): void
  clearProxy(accountId: string): Promise<void>
  notify(accountId: string): void
}

function validDeletion(row: PendingDeletion): boolean {
  return Array.isArray(row?.accounts) && row.accounts.length > 0 &&
    row.accounts.every(id => isSafeRecordKey(id) && id === id.trim() && !id.startsWith(':') && id !== '*') &&
    new Set(row.accounts).size === row.accounts.length &&
    Number.isInteger(row.cleared) && row.cleared >= 0 && row.cleared <= row.accounts.length &&
    Number.isInteger(row.notified) && row.notified >= 0 && row.notified < row.accounts.length &&
    (row.notified === 0 || row.cleared === row.accounts.length)
}

export interface ResolvedHermesAccount {
  accountId: string
  baseUrl: string
  apiKey?: string
  hasApiKey: boolean
  authMode?: 'api-key' | 'dashboard'
  dashboardProfile?: string
  dashboardGroup?: string
  dashboardUser?: string
  dashboardSignedIn?: boolean
  displayName?: string
  model?: string
  modelProvider?: string
  updatedAtMs: number
}

export interface LocalHermesEnvInfo {
  baseUrl: string
  host: string
  port: number
  hasApiKey: boolean
  /** Kept strictly in main process; never returned to renderer. */
  apiKey?: string
}

export { normalizeHermesBaseUrl } from '@shared/hermesApiUrl'

export function hermesHandleFromUrl(baseUrl: string, model?: string): string {
  try {
    const u = new URL(baseUrl)
    const hostPort = u.host + (u.pathname && u.pathname !== '/' ? u.pathname : '')
    return model && model !== 'hermes-agent' ? `${model} @ ${hostPort}` : hostPort
  } catch {
    return baseUrl
  }
}

function storePath(): string {
  return join(app.getPath('userData'), STORE_FILE)
}

function toNullProtoStore(raw: unknown): StoredHermesAccountMap {
  const safe = Object.create(null) as StoredHermesAccountMap
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return safe
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (key === DELETIONS_KEY) {
      if (Array.isArray(val)) safe[deletions] = val.filter(validDeletion)
      continue
    }
    if (!isSafeRecordKey(key) || !val || typeof val !== 'object' || Array.isArray(val)) continue
    safe[key] = val as StoredHermesAccountRecord
  }
  return safe
}

function hasOwnRecord(store: StoredHermesAccountMap, key: unknown): key is string {
  return isSafeRecordKey(key) && Object.hasOwn(store, key)
}

function invalidateCaches(id: string): void {
  apiKeyCache.delete(id)
  dashboardAuthCache.delete(id)
}

function bumpRevision(id: string): void {
  accountRevisions.set(id, Symbol())
  invalidateCaches(id)
}

function readRawStore(path = storePath()): StoredHermesAccountMap {
  const raw = readJsonFile<StoredHermesAccountMap>(
    path,
    Object.create(null) as StoredHermesAccountMap,
    (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
  )
  return toNullProtoStore(raw)
}

let readSnapshot: { path: string; signature: string; records: StoredHermesAccountMap } | undefined

function readAccountSnapshot(): StoredHermesAccountMap {
  const path = storePath()
  let stat
  try { stat = statSync(path, { bigint: true, throwIfNoEntry: false }) }
  catch { return readRawStore(path) }
  if (!stat) {
    readSnapshot = undefined
    return Object.create(null) as StoredHermesAccountMap
  }
  const signature = `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
  if (readSnapshot?.path === path && readSnapshot.signature === signature) return readSnapshot.records
  const records = readRawStore(path)
  readSnapshot = { path, signature, records }
  return records
}

async function writeRawStore(data: StoredHermesAccountMap): Promise<void> {
  const path = storePath()
  readSnapshot = undefined
  const pending = data[deletions]
  const payload = pending?.length ? { ...data, [DELETIONS_KEY]: pending } : data
  await writeJsonAtomicAsync(path, payload, 0o600)
  try {
    const stat = statSync(path, { bigint: true, throwIfNoEntry: false })
    if (stat) {
      readSnapshot = {
        path,
        signature: `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`,
        records: toNullProtoStore(payload)
      }
      return
    }
  } catch {
    // Fall back to leaving snapshot invalidated if statSync fails.
  }
  readSnapshot = undefined
}

function isSyncEncryptionAvailable(): boolean {
  try {
    return typeof safeStorage?.isEncryptionAvailable === 'function' && safeStorage.isEncryptionAvailable() &&
      (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend?.() !== 'basic_text')
  } catch {
    return false
  }
}

async function encryptSecretAsync(secret: string): Promise<string> {
  if (!(await isRealEncryptionAvailable())) {
    throw new Error('系统钥匙串加密（safeStorage）当前不可用，已拒绝明文保存 Hermes API Key')
  }
  const encrypted = typeof safeStorage?.encryptStringAsync === 'function'
    ? await safeStorage.encryptStringAsync(secret)
    : safeStorage.encryptString(secret)
  return encrypted.toString('base64')
}

function decryptApiKeySync(encBase64: string): string | undefined {
  if (!encBase64) return undefined
  if (!isSyncEncryptionAvailable()) {
    throw new Error('系统钥匙串加密（safeStorage）不可用，无法解密 Hermes API Key')
  }
  try {
    return safeStorage.decryptString(Buffer.from(encBase64, 'base64'))
  } catch {
    throw new DashboardError('Hermes 登录凭据已失效（钥匙串已切换为 Hermes Bot），请重新登录', 401, 'auth-expired')
  }
}

async function decryptSecretAsync(encBase64: string): Promise<string | undefined> {
  if (!encBase64) return undefined
  if (!(await isRealEncryptionAvailable())) {
    throw new Error('系统钥匙串加密（safeStorage）不可用，无法解密 Hermes API Key')
  }
  const buf = Buffer.from(encBase64, 'base64')
  try {
    if (typeof safeStorage?.decryptStringAsync === 'function') {
      const res = await safeStorage.decryptStringAsync(buf)
      return typeof res === 'string' ? res : res.result
    }
    return safeStorage.decryptString(buf)
  } catch {
    throw new DashboardError('Hermes 登录凭据已失效（钥匙串已切换为 Hermes Bot），请重新登录', 401, 'auth-expired')
  }
}

type HermesAccountMetadata = Omit<ResolvedHermesAccount, 'apiKey'>

function accountMetadata(accountId: string, rec: StoredHermesAccountRecord, owner?: StoredHermesAccountRecord): HermesAccountMetadata {
  const isDashboard = Boolean(rec.dashboardAuthEnc || rec.credentialRef)
  const dashboardUser = isDashboard ? (owner?.dashboardUser ?? rec.dashboardUser) : undefined
  return {
    accountId,
    baseUrl: rec.baseUrl,
    hasApiKey: Boolean(rec.apiKeyEnc),
    ...(isDashboard ? {
      authMode: 'dashboard' as const,
      dashboardProfile: rec.dashboardProfile,
      dashboardGroup: rec.credentialRef || accountId,
      ...(dashboardUser ? { dashboardUser } : {}),
      dashboardSignedIn: Boolean((owner ?? rec).dashboardAuthEnc)
    } : {}),
    displayName: owner?.displayName || rec.displayName,
    model: rec.model,
    modelProvider: rec.modelProvider,
    updatedAtMs: rec.updatedAtMs
  }
}

function resolveApiKeySync(id: string, enc: string | undefined): string | undefined {
  if (!enc) return undefined
  const revision = getHermesAccountRevision(id)
  const cached = apiKeyCache.get(id)
  if (cached && cached.revision === revision && cached.enc === enc) return cached.value
  const value = decryptApiKeySync(enc)
  if (value !== undefined) apiKeyCache.set(id, { revision, enc, value })
  return value
}

async function resolveApiKeyAsync(id: string, enc: string | undefined): Promise<string | undefined> {
  if (!enc) return undefined
  const revision = getHermesAccountRevision(id)
  const cached = apiKeyCache.get(id)
  if (cached && cached.revision === revision && cached.enc === enc) return cached.value
  const value = await decryptSecretAsync(enc)
  if (value !== undefined && getHermesAccountRevision(id) === revision) {
    apiKeyCache.set(id, { revision, enc, value })
  }
  return value
}

export function getHermesAccount(accountId: string): ResolvedHermesAccount | null {
  if (!isSafeRecordKey(accountId)) return null
  const id = accountId.trim()
  const store = readAccountSnapshot()
  const rec = hasOwnRecord(store, id) ? store[id] : undefined
  if (!rec?.baseUrl || rec.credentialOnly) return null
  if (!rec.dashboardAuthEnc && !rec.credentialRef) parseHermesApiUrl(rec.baseUrl)
  const ownerId = rec.credentialRef ?? id
  const ownerRec = hasOwnRecord(store, ownerId) ? store[ownerId] : undefined
  return { ...accountMetadata(id, rec, ownerRec), apiKey: resolveApiKeySync(id, rec.apiKeyEnc) }
}

export async function getHermesAccountAsync(accountId: string): Promise<ResolvedHermesAccount | null> {
  if (!isSafeRecordKey(accountId)) return null
  const id = accountId.trim()
  const store = readAccountSnapshot()
  const rec = hasOwnRecord(store, id) ? store[id] : undefined
  if (!rec?.baseUrl || rec.credentialOnly) return null
  if (!rec.dashboardAuthEnc && !rec.credentialRef) parseHermesApiUrl(rec.baseUrl)
  const ownerId = rec.credentialRef ?? id
  const ownerRec = hasOwnRecord(store, ownerId) ? store[ownerId] : undefined
  return { ...accountMetadata(id, rec, ownerRec), apiKey: await resolveApiKeyAsync(id, rec.apiKeyEnc) }
}

export function getHermesAccountMetadata(accountId: string): HermesAccountMetadata | null {
  if (!isSafeRecordKey(accountId)) return null
  const id = accountId.trim()
  const store = readAccountSnapshot()
  const rec = hasOwnRecord(store, id) ? store[id] : undefined
  if (!rec?.baseUrl || rec.credentialOnly) return null
  const ownerId = rec.credentialRef ?? id
  return accountMetadata(id, rec, hasOwnRecord(store, ownerId) ? store[ownerId] : undefined)
}

export function listHermesAccountRecords(): HermesAccountMetadata[] {
  const store = readAccountSnapshot()
  return Object.entries(store)
    .filter(([accountId, rec]) => isSafeRecordKey(accountId) && rec?.baseUrl && !rec.credentialOnly)
    .map(([accountId, rec]) => {
      const ownerId = rec.credentialRef ?? accountId
      return accountMetadata(accountId, rec, hasOwnRecord(store, ownerId) ? store[ownerId] : undefined)
    })
}

export function getHermesAccountRevision(accountId: string): symbol {
  return accountRevisions.get(accountId) ?? defaultRevision
}

export function sameHermesOrigin(first: string, second: string): boolean {
  return new URL(first).origin === new URL(second).origin
}

export function credentialOwner(accountId: string): string {
  if (!isSafeRecordKey(accountId)) return accountId
  const store = readAccountSnapshot()
  return (hasOwnRecord(store, accountId) ? store[accountId].credentialRef : undefined) ?? accountId
}

// Each login owns one rotating credential, even when several local bots use it.
export function boundDashboardNames(id: string): Set<string> {
  if (!isSafeRecordKey(id)) return new Set(['default'])
  const store = readAccountSnapshot()
  const record = hasOwnRecord(store, id) ? store[id] : undefined
  if (!record?.credentialRef) return new Set([record?.dashboardProfile || 'default'])
  return new Set(Object.values(store).filter(row => row.credentialRef === record.credentialRef).map(row => row.dashboardProfile || 'default'))
}

export async function bindDashboardProfiles(id: string, revision: symbol, names: string[]): Promise<Map<string, string>> {
  if (!isSafeRecordKey(id)) throw new TypeError('Invalid accountId')
  return withStoreLock(async () => {
    const store = readRawStore()
    const current = hasOwnRecord(store, id) ? store[id] : undefined
    if (!current || current.credentialOnly || (!current.dashboardAuthEnc && !current.credentialRef) ||
        getHermesAccountRevision(id) !== revision) throw new Error('Hermes 连接已更改，请重试')
    let changed = !current.credentialRef
    const owner = current.credentialRef ?? (':auth:' + randomUUID())
    if (!current.credentialRef) {
      store[owner] = {
        baseUrl: current.baseUrl,
        displayName: current.displayName,
        ...(current.dashboardUser ? { dashboardUser: current.dashboardUser } : {}),
        updatedAtMs: Date.now(),
        credentialOnly: true,
        dashboardAuthEnc: current.dashboardAuthEnc
      }
      delete current.dashboardAuthEnc
      delete current.dashboardUser
      current.credentialRef = owner
      current.dashboardProfile ||= 'default'
      invalidateCaches(id)
    }
    const ids = new Map(Object.entries(store).filter(([, row]) => row.credentialRef === owner)
      .map(([key, row]) => [row.dashboardProfile!, key]))
    for (const profile of names) {
      if (ids.has(profile)) continue
      changed = true
      const key = 'acc_' + randomUUID()
      store[key] = { baseUrl: current.baseUrl, dashboardProfile: profile, credentialRef: owner,
        displayName: profile, updatedAtMs: Date.now() }
      ids.set(profile, key)
    }
    if (changed) await writeRawStore(store)
    return ids
  })
}

function pruneCredential(store: StoredHermesAccountMap, owner?: string) {
  if (owner && hasOwnRecord(store, owner) && store[owner]?.credentialOnly && !Object.values(store).some(row => row.credentialRef === owner)) {
    delete store[owner]
    bumpRevision(owner)
  }
}

export async function updateDashboardProfileBinding(id: string, revision: symbol, renamedTo?: string) {
  if (!isSafeRecordKey(id)) throw new TypeError('Invalid accountId')
  await withStoreLock(async () => {
    const store = readRawStore()
    const row = hasOwnRecord(store, id) ? store[id] : undefined
    if (!row || row.credentialOnly || (!row.credentialRef && !row.dashboardAuthEnc) ||
        getHermesAccountRevision(id) !== revision) {
      throw new Error('网关已修改 Profile，本机连接已变化，请重新同步网关')
    }
    const group = Object.keys(store).filter(key => key === id || (row.credentialRef && store[key]?.credentialRef === row.credentialRef))
    if (renamedTo) {
      if (group.some(key => key !== id && store[key]?.dashboardProfile === renamedTo)) {
        throw new Error('网关已改名，本机已有同名 Profile，请检查网关连接')
      }
      row.dashboardProfile = renamedTo
      row.updatedAtMs = Date.now()
    } else {
      delete store[id]
      pruneCredential(store, row.credentialRef)
    }
    await writeRawStore(store)
    for (const key of group) bumpRevision(key)
  })
}

function parseDashboardCredential(rawJson: string | undefined): DashboardCredential {
  let item: DashboardCredential
  try {
    item = JSON.parse(rawJson ?? '{}') as DashboardCredential
  } catch {
    throw new DashboardError('Hermes 登录凭据已失效（钥匙串已切换为 Hermes Bot），请重新登录', 401, 'auth-expired')
  }
  if (!item.provider || !item.refreshToken || typeof item.profile !== 'string') {
    throw new Error('Hermes 登录凭据无效，请重新登录')
  }
  return item
}

export function getDashboardCredential(accountId: string): DashboardCredential | undefined {
  if (!isSafeRecordKey(accountId)) return undefined
  const store = readAccountSnapshot()
  const ownerId = (hasOwnRecord(store, accountId) ? store[accountId].credentialRef : undefined) ?? accountId
  const record = hasOwnRecord(store, ownerId) ? store[ownerId] : undefined
  if (!record?.dashboardAuthEnc) return undefined
  const revision = getHermesAccountRevision(ownerId)
  const cached = dashboardAuthCache.get(ownerId)
  if (cached && cached.revision === revision && cached.enc === record.dashboardAuthEnc) return cached.value
  const item = parseDashboardCredential(decryptApiKeySync(record.dashboardAuthEnc))
  dashboardAuthCache.set(ownerId, { revision, enc: record.dashboardAuthEnc, value: item })
  return item
}

export async function getDashboardCredentialAsync(accountId: string): Promise<DashboardCredential | undefined> {
  if (!isSafeRecordKey(accountId)) return undefined
  const store = readAccountSnapshot()
  const ownerId = (hasOwnRecord(store, accountId) ? store[accountId].credentialRef : undefined) ?? accountId
  const record = hasOwnRecord(store, ownerId) ? store[ownerId] : undefined
  if (!record?.dashboardAuthEnc) return undefined
  const revision = getHermesAccountRevision(ownerId)
  const cached = dashboardAuthCache.get(ownerId)
  if (cached && cached.revision === revision && cached.enc === record.dashboardAuthEnc) return cached.value
  const item = parseDashboardCredential(await decryptSecretAsync(record.dashboardAuthEnc))
  if (getHermesAccountRevision(ownerId) === revision) {
    dashboardAuthCache.set(ownerId, { revision, enc: record.dashboardAuthEnc, value: item })
  }
  return item
}

export async function rotateDashboardCredential(accountId: string, expectedRevision: symbol, item: DashboardCredential): Promise<void> {
  if (!isSafeRecordKey(accountId)) throw new TypeError('Invalid accountId')
  await withStoreLock(async () => {
    if (getHermesAccountRevision(accountId) !== expectedRevision) throw new Error('Hermes 登录已更改，请重试')
    const store = readRawStore()
    const record = hasOwnRecord(store, accountId) ? store[accountId] : undefined
    if (!record?.dashboardAuthEnc) throw new Error('Hermes 已退出登录')
    const enc = await encryptSecretAsync(JSON.stringify(item))
    store[accountId] = { ...record, dashboardAuthEnc: enc }
    await writeRawStore(store)
    dashboardAuthCache.set(accountId, { revision: expectedRevision, enc, value: item })
  })
}

function hasDuplicateDashboardGateway(
  store: StoredHermesAccountMap, normalizedUrl: string, newUserKey: string, disconnectedOwner?: string
): boolean {
  for (const [key, row] of Object.entries(store)) {
    if (row.baseUrl !== normalizedUrl || (row.credentialRef ?? key) === disconnectedOwner) continue
    const isDashboard = Boolean(row.dashboardAuthEnc || row.credentialRef || row.credentialOnly)
    if (!isDashboard) continue
    if (row.credentialOnly && !Object.values(store).some(member => member.credentialRef === key)) continue
    const ownerRec = row.credentialRef && hasOwnRecord(store, row.credentialRef) ? store[row.credentialRef] : undefined
    const existingUserKey = normalizeDashboardUserKey(ownerRec?.dashboardUser ?? row.dashboardUser)
    if (!existingUserKey && !(ownerRec ?? row).dashboardAuthEnc) continue
    if (!existingUserKey || !newUserKey || existingUserKey === newUserKey) {
      return true
    }
  }
  return false
}

export async function saveHermesAccount(args: {
  accountId: string
  baseUrl: string
  apiKey?: string
  keepExistingKey?: boolean
  dashboardAuth?: DashboardCredential
  switchFrom?: { accountId: string; expectedRevision: symbol }
  recoverProfile?: boolean
  expectedRevision: symbol
  displayName?: string
  model?: string
}): Promise<HermesAccountMetadata & { disconnected?: ReturnType<typeof stageDashboardDisconnect> }> {
  if (!isSafeRecordKey(args.accountId)) throw new TypeError('Invalid accountId')
  const id = args.accountId.trim()
  if (id.startsWith(':')) throw new TypeError('Invalid accountId')
  const normalizedUrl = args.dashboardAuth ? normalizeDashboardUrl(args.baseUrl) : normalizeHermesBaseUrl(args.baseUrl)
  return withStoreLock(async () => {
    if (args.expectedRevision !== getHermesAccountRevision(id)) {
      throw new Error('验证期间 Hermes 账号配置已更改，请重试')
    }
    const store = readRawStore()
    const prev = hasOwnRecord(store, id) ? store[id] : undefined
    const prevIsDashboard = Boolean(prev && (prev.credentialRef || prev.dashboardAuthEnc))
    if (args.dashboardAuth) {
      const normalizedProfile = args.dashboardAuth.profile?.trim() || 'default'
      const dashboardUser = sanitizeDashboardUser(args.dashboardAuth.user) || undefined
      const newUserKey = normalizeDashboardUserKey(dashboardUser)
      const source = args.switchFrom
      if (source && (getHermesAccountRevision(source.accountId) !== source.expectedRevision ||
          store[source.accountId]?.baseUrl !== normalizedUrl)) {
        throw new Error('验证期间 Hermes 账号配置已更改，请重试')
      }
      const disconnected = source && stageDashboardDisconnect(store, source.accountId)
      if (disconnected?.accounts.includes(id)) throw new DashboardError('无法在原账号上切换登录身份')
      const commitDashboard = async () => {
        await writeRawStore(store)
        if (disconnected) {
          for (const key of [disconnected.owner, ...disconnected.accounts]) bumpRevision(key)
        }
      }
      if (!prevIsDashboard) {
        if (hasDuplicateDashboardGateway(store, normalizedUrl, newUserKey, disconnected?.owner)) {
          throw new DashboardError('这个网关已经添加，可在设置 → 网关中重新登录')
        }
      } else {
        if (prev!.baseUrl !== normalizedUrl) {
          throw new DashboardError('如需更改此网关的地址或连接方式，请添加新的网关')
        }
        const prevOwner = prev!.credentialRef && hasOwnRecord(store, prev!.credentialRef) ? store[prev!.credentialRef] : undefined
        const existingUserKey = normalizeDashboardUserKey(prevOwner?.dashboardUser ?? prev!.dashboardUser)
        if (newUserKey && existingUserKey !== newUserKey) {
          throw new DashboardError('当前网关已绑定其他账号，请重新登录以切换账号')
        }
      }
      const credentialToStore: DashboardCredential = {
        ...args.dashboardAuth,
        profile: normalizedProfile,
        ...(dashboardUser ? { user: dashboardUser } : {})
      }
      const enc = await encryptSecretAsync(JSON.stringify(credentialToStore))
      const sameDashboardProfile = prevIsDashboard && prev!.baseUrl === normalizedUrl &&
        (prev!.dashboardProfile || 'default') === normalizedProfile
      if (prevIsDashboard && ((prev!.credentialRef && sameDashboardProfile) || args.recoverProfile)) {
        const owner = prev!.credentialRef ?? ':auth:' + randomUUID()
        const prevOwner = hasOwnRecord(store, owner) ? store[owner] : undefined
        const resolvedUser = dashboardUser || prevOwner?.dashboardUser || prev!.dashboardUser
        const updated: StoredHermesAccountRecord = {
          ...(prevOwner ?? { baseUrl: normalizedUrl, credentialOnly: true }),
          baseUrl: normalizedUrl,
          credentialOnly: true,
          dashboardAuthEnc: enc,
          displayName: args.displayName?.trim() || prevOwner?.displayName || prev!.displayName || undefined,
          ...(resolvedUser ? { dashboardUser: resolvedUser } : {}),
          updatedAtMs: Date.now()
        }
        store[owner] = updated
        if (!prev!.credentialRef) {
          prev!.credentialRef = owner
          delete prev!.dashboardAuthEnc
          delete prev!.dashboardUser
        }
        prev!.dashboardProfile ||= 'default'
        // A missing Profile can reappear. Keep its ID and local conversations intact.
        let bindingId = id
        if (!sameDashboardProfile) {
          const sibling = Object.keys(store).find(key =>
            store[key].credentialRef === owner && (store[key].dashboardProfile || 'default') === normalizedProfile)
          bindingId = sibling ?? 'acc_' + randomUUID()
          store[bindingId] ??= {
            baseUrl: normalizedUrl, credentialRef: owner, dashboardProfile: normalizedProfile,
            displayName: normalizedProfile, updatedAtMs: Date.now()
          }
        }
        await commitDashboard()
        for (const [key, row] of Object.entries(store)) {
          if (key === owner || row.credentialRef === owner) bumpRevision(key)
        }
        dashboardAuthCache.set(owner, { revision: getHermesAccountRevision(owner), enc, value: credentialToStore })
        return { ...accountMetadata(bindingId, store[bindingId], updated), ...(disconnected ? { disconnected } : {}) }
      }
      const now = Date.now()
      const owner = ':auth:' + randomUUID()
      const prevOwner = prev?.credentialRef && hasOwnRecord(store, prev.credentialRef) ? store[prev.credentialRef] : undefined
      const resolvedUser = dashboardUser || (prevIsDashboard ? (prevOwner?.dashboardUser ?? prev?.dashboardUser) : undefined)
      const displayName = args.displayName?.trim() || prevOwner?.displayName || prev?.displayName || undefined
      const model = args.model?.trim() || (args.model === undefined && sameDashboardProfile ? prev?.model : undefined)
      const ownerRec: StoredHermesAccountRecord = {
        baseUrl: normalizedUrl,
        displayName,
        ...(resolvedUser ? { dashboardUser: resolvedUser } : {}),
        credentialOnly: true,
        dashboardAuthEnc: enc,
        updatedAtMs: now
      }
      const next: StoredHermesAccountRecord = {
        baseUrl: normalizedUrl,
        displayName,
        model,
        modelProvider: sameDashboardProfile && model && model === prev?.model ? prev?.modelProvider : undefined,
        credentialRef: owner,
        dashboardProfile: normalizedProfile,
        updatedAtMs: now
      }
      store[owner] = ownerRec
      store[id] = next
      pruneCredential(store, prev?.credentialRef)
      await commitDashboard()
      bumpRevision(owner)
      bumpRevision(id)
      dashboardAuthCache.set(owner, { revision: getHermesAccountRevision(owner), enc, value: credentialToStore })
      return { ...accountMetadata(id, next, ownerRec), ...(disconnected ? { disconnected } : {}) }
    }

    if (prevIsDashboard) {
      throw new DashboardError('如需更改此网关的地址或连接方式，请添加新的网关')
    }
    let apiKeyEnc: string | undefined
    const trimmedKey = typeof args.apiKey === 'string' ? args.apiKey.trim() : ''
    if (trimmedKey) {
      apiKeyEnc = await encryptSecretAsync(trimmedKey)
    } else if (args.keepExistingKey && prev?.apiKeyEnc && sameHermesOrigin(normalizedUrl, prev.baseUrl)) {
      apiKeyEnc = prev.apiKeyEnc
    }
    const model = args.model?.trim() || (args.model === undefined ? prev?.model : undefined)
    const next: StoredHermesAccountRecord = {
      baseUrl: normalizedUrl,
      displayName: args.displayName?.trim() || prev?.displayName || undefined,
      model,
      ...(apiKeyEnc ? { apiKeyEnc } : {}),
      updatedAtMs: Date.now()
    }
    const prevKeyCache = args.keepExistingKey && apiKeyEnc && apiKeyEnc === prev?.apiKeyEnc ? apiKeyCache.get(id) : undefined
    store[id] = next
    await writeRawStore(store)
    bumpRevision(id)
    const newRevision = getHermesAccountRevision(id)
    if (trimmedKey && apiKeyEnc) {
      apiKeyCache.set(id, { revision: newRevision, enc: apiKeyEnc, value: trimmedKey })
    } else if (prevKeyCache && prevKeyCache.enc === apiKeyEnc) {
      apiKeyCache.set(id, { revision: newRevision, enc: prevKeyCache.enc, value: prevKeyCache.value })
    }
    return accountMetadata(id, next)
  })
}

export async function updateHermesAccountModel(accountId: string, model: string, provider?: string): Promise<HermesAccountMetadata> {
  if (!isSafeRecordKey(accountId)) throw new TypeError('Invalid accountId')
  const id = accountId.trim()
  return withStoreLock(async () => {
    const store = readRawStore()
    const prev = hasOwnRecord(store, id) ? store[id] : undefined
    if (!prev) throw new Error('Hermes 账号尚未配置')
    const next: StoredHermesAccountRecord = {
      ...prev,
      model: model.trim() || undefined,
      modelProvider: model.trim() ? provider : undefined,
      updatedAtMs: Date.now()
    }
    store[id] = next
    await writeRawStore(store)
    const ownerId = next.credentialRef ?? id
    const ownerRec = hasOwnRecord(store, ownerId) ? store[ownerId] : undefined
    return accountMetadata(id, next, ownerRec)
  })
}

// Mutate only an isolated store snapshot. Login switches write both groups in a single commit.
function stageDashboardDisconnect(store: StoredHermesAccountMap, id: string) {
  const current = hasOwnRecord(store, id) ? store[id] : undefined
  if (!current?.credentialRef && !current?.dashboardAuthEnc) throw new Error('网关未连接')
  const owner = current.credentialRef || ':auth:' + randomUUID()
  if (!current.credentialRef) {
    current.credentialRef = owner
    current.dashboardProfile ||= 'default'
    store[owner] = {
      baseUrl: current.baseUrl,
      displayName: current.displayName,
      ...(current.dashboardUser ? { dashboardUser: current.dashboardUser } : {}),
      updatedAtMs: Date.now(),
      credentialOnly: true
    }
    delete current.dashboardAuthEnc
    delete current.dashboardUser
  }
  const credential = hasOwnRecord(store, owner) ? store[owner] : undefined
  if (!credential?.credentialOnly) throw new Error('网关登录信息不可用')
  delete credential.dashboardAuthEnc
  const accounts = Object.keys(store).filter(key => store[key]?.credentialRef === owner)
  return { owner, accounts }
}

export async function disconnectDashboardGateway(id: string): Promise<{ owner: string; accounts: string[] }> {
  if (!isSafeRecordKey(id)) throw new TypeError('Invalid accountId')
  return withStoreLock(async () => {
    const store = readRawStore()
    const { owner, accounts } = stageDashboardDisconnect(store, id)
    await writeRawStore(store)
    for (const key of [owner, ...accounts]) bumpRevision(key)
    return { owner, accounts }
  })
}

// Called under withStoreLock, so a login cannot replace a checked ID during proxy cleanup.
// If a previous attempt was interrupted, any row now present belongs to a newer login.
async function finishGatewayDeletion(
  store: StoredHermesAccountMap, job: PendingDeletion, effects: GatewayDeletionEffects
): Promise<void> {
  while (job.cleared < job.accounts.length) {
    const id = job.accounts[job.cleared]
    if (!hasOwnRecord(store, id)) await effects.clearProxy(id)
    job.cleared++
    await writeRawStore(store)
  }
  while (job.notified < job.accounts.length) {
    const id = job.accounts[job.notified]
    if (!hasOwnRecord(store, id)) effects.notify(id)
    job.notified++
    if (job.notified === job.accounts.length) {
      store[deletions] = store[deletions]?.filter(entry => entry !== job)
    }
    await writeRawStore(store)
  }
}

export async function resumePendingGatewayDeletions(effects: GatewayDeletionEffects): Promise<void> {
  if (!readAccountSnapshot()[deletions]?.length) return
  await withStoreLock(async () => {
    const store = readRawStore()
    for (const job of store[deletions] ?? []) {
      try {
        await finishGatewayDeletion(store, job, effects)
      } catch {
        // A transient cleanup failure must not hide other accounts. Retry on the next list.
      }
    }
  })
}

export async function deleteDashboardGateway(
  id: string, effects?: GatewayDeletionEffects
): Promise<{ owner: string; accounts: string[] }> {
  if (!isSafeRecordKey(id)) throw new TypeError('Invalid accountId')
  const cleanId = id.trim()
  if (cleanId.startsWith(':') || cleanId === '*') throw new TypeError('Invalid accountId')
  const revision = getHermesAccountRevision(cleanId)
  // A list refresh may finish this retry before we acquire the lock. It must never
  // turn into a fresh delete of a new account with the same ID.
  const queued = readAccountSnapshot()[deletions]?.find(job => job.accounts.includes(cleanId))
  return withStoreLock(async () => {
    const store = readRawStore()
    const pending = store[deletions]?.find(job => job.accounts.includes(cleanId))
    const retry = pending ?? queued
    if (retry) {
      if (pending && effects) await finishGatewayDeletion(store, pending, effects)
      // The renderer also removes its original group on success, including reused IDs.
      if (retry.accounts.some(key => hasOwnRecord(store, key))) {
        throw new Error('网关账号已重新登录，已保留新登录。请刷新后确认。')
      }
      return { owner: cleanId, accounts: retry.accounts }
    }
    const current = hasOwnRecord(store, cleanId) ? store[cleanId] : undefined
    if (!current || current.credentialOnly) return { owner: cleanId, accounts: [] }
    if (getHermesAccountRevision(cleanId) !== revision) throw new Error('Hermes 连接已更改，请重试')
    const isDashboard = Boolean(current.credentialRef || current.dashboardAuthEnc)
    const owner = isDashboard ? (current.credentialRef || cleanId) : cleanId
    const accounts = isDashboard
      ? Object.keys(store).filter(key => {
          const row = store[key]
          if (!row || row.credentialOnly) return false
          return key === cleanId || row.credentialRef === owner
        })
      : [cleanId]
    const job = { accounts, cleared: 0, notified: 0 }
    if (!validDeletion(job)) throw new Error('网关账号信息无效')
    effects?.stop(owner, accounts)
    for (const key of accounts) delete store[key]
    if (isDashboard && hasOwnRecord(store, owner)) delete store[owner]
    if (effects) (store[deletions] ??= []).push(job)
    await writeRawStore(store)
    for (const key of new Set([owner, ...accounts])) bumpRevision(key)
    if (effects) {
      effects.stop(owner, accounts)
      await finishGatewayDeletion(store, job, effects)
    }
    return { owner, accounts }
  })
}

export async function clearHermesAccount(accountId: string): Promise<void> {
  if (typeof accountId !== 'string') return
  const id = accountId.trim()
  if (!id) return
  await withStoreLock(async () => {
    if (id === '*') {
      const empty = Object.create(null) as StoredHermesAccountMap
      empty[deletions] = readRawStore()[deletions]
      await writeRawStore(empty)
      accountRevisions.clear()
      apiKeyCache.clear()
      dashboardAuthCache.clear()
      defaultRevision = Symbol()
      return
    }
    if (!isSafeRecordKey(id)) return
    const store = readRawStore()
    if (hasOwnRecord(store, id)) {
      const owner = store[id].credentialRef
      delete store[id]
      pruneCredential(store, owner)
      await writeRawStore(store)
    }
    bumpRevision(id)
  })
}

/**
 * Parse a dotenv-style file (`KEY=VALUE`) without executing shell code.
 */
export function parseDotEnvText(raw: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    let key = line.slice(0, eq).trim()
    if (key.startsWith('export ')) key = key.slice(7).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let val = line.slice(eq + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1)
    } else {
      const hash = val.indexOf(' #')
      if (hash >= 0) val = val.slice(0, hash).trim()
    }
    out[key] = val
  }
  return out
}

/**
 * Inspect local `~/.hermes/.env` (or `$HERMES_HOME/.env`) for API_SERVER_HOST /
 * API_SERVER_PORT / API_SERVER_KEY. Purely local read inside main process;
 * the API key is never returned across IPC.
 */
export function readLocalHermesEnv(): LocalHermesEnvInfo {
  const hermesHome = process.env['HERMES_HOME']?.trim() || join(homedir(), '.hermes')
  const envFile = join(hermesHome, '.env')
  let parsed: Record<string, string> = {}
  try {
    if (existsSync(envFile)) {
      parsed = parseDotEnvText(readFileSync(envFile, 'utf8'))
    }
  } catch {
    /* ignore unreadable ~/.hermes/.env */
  }
  const rawHost = (parsed['API_SERVER_HOST'] || process.env['API_SERVER_HOST'] || '127.0.0.1').trim()
  const connectHost = rawHost === '0.0.0.0' || rawHost === '::' || !rawHost ? '127.0.0.1' : rawHost
  const rawPort = Number.parseInt(parsed['API_SERVER_PORT'] || process.env['API_SERVER_PORT'] || '8642', 10)
  const port = Number.isFinite(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 8642
  const apiKey = (parsed['API_SERVER_KEY'] || process.env['API_SERVER_KEY'] || '').trim() || undefined
  const hostForUrl = connectHost.includes(':') && !connectHost.startsWith('[') ? `[${connectHost}]` : connectHost
  return {
    baseUrl: normalizeHermesBaseUrl(`${hostForUrl}:${port}`),
    host: connectHost,
    port,
    hasApiKey: Boolean(apiKey),
    apiKey
  }
}
