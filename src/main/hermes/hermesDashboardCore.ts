import { sameHermesApprovalScope } from '@shared/hermesApprovals'
import type {
  HermesApprovalScope,
  HermesApprovalView,
  HermesBackgroundProcess,
  HermesBackgroundProcessDetails,
  HermesClarifyView,
  HermesLiveSessionStatus,
  HermesMainEvent,
  HermesModelCatalog,
  HermesSessionDetails,
  HermesSessionModel,
  HermesSessionSummary,
  HermesToolCallDetail,
  HermesVoiceChunkPayload,
  HermesVoiceTranscriptEvent
} from '@shared/ipc'
import packageJson from '../../../package.json'
import { loadAccountProxyUrl } from '../accountProxy'
import { dashboardGet, DashboardError, DashboardSocket, refreshDashboard, type DashboardAccess, type JsonRecord } from './hermesDashboard'
import * as hermesDashboardModule from './hermesDashboard'
import { backgroundProcessId } from './hermesBackgroundHandle'
import { liveBackgroundLaunches, redactBackgroundText, recordedBackgroundProcesses, storedBackgroundLaunches } from './hermesBackgroundTurn'
import { watchDashboardSessionChanges } from './hermesDashboardSessionChanges'
import { credentialOwner, getDashboardCredential, getDashboardCredentialAsync, getHermesAccountMetadata, getHermesAccountRevision, listHermesAccountRecords, rotateDashboardCredential, bindDashboardProfiles } from './hermesStore'

export const accessCache = new Map<string, { revision: symbol; access: DashboardAccess }>()
export const refreshes = new Map<string, { revision: symbol; work: Promise<DashboardAccess> }>()
type ExpiredLogin = { revision: symbol; message: string }
export const expiredAuthOwners = new Map<string, ExpiredLogin>()
export const healthReads = new Map<string, { base: string; revision: symbol; until: number; work: Promise<JsonRecord> }>()
export const drafts = new Map<string, Map<string, HermesSessionSummary>>()
export const readStateProbes = new Map<string, { revision: symbol; retryAfter: number }>()
export const modelOptionsRestProbes = new Map<string, { revision: symbol; retryAfter: number }>()
export const SIDEBAR_SESSIONS_PROBE_TTL_MS = 60_000
export const sidebarSessionsProbes = new Map<string, { revision: symbol; retryAfter: number }>()

export function isSidebarSessionsProbeActive(
  id: string,
  revision = getHermesAccountRevision(id),
  now = Date.now()
): boolean {
  const probe = sidebarSessionsProbes.get(id)
  if (!probe) return false
  if (probe.revision !== revision || probe.retryAfter <= now) {
    sidebarSessionsProbes.delete(id)
    return false
  }
  return true
}

export function markSidebarSessionsProbeUnsupported(
  id: string,
  revision = getHermesAccountRevision(id),
  ttlMs = SIDEBAR_SESSIONS_PROBE_TTL_MS,
  now = Date.now()
): void {
  sidebarSessionsProbes.set(id, { revision, retryAfter: now + ttlMs })
}

export function clearSidebarSessionsProbe(id: string): void {
  if (id === '*') {
    sidebarSessionsProbes.clear()
    return
  }
  sidebarSessionsProbes.delete(id)
}
export const profileSettingsWrites = new Map<string, { accountId: string; owner: string; work: Promise<unknown> }>()

export function invalidateDashboardModelCatalogs(id: string): void {
  const owner = credentialOwner(id)
  for (const [accountId, entry] of modelCatalogs) {
    if (accountId === id || entry.owner === owner || accountId === owner) {
      modelCatalogs.delete(accountId)
    }
  }
}

export async function runSerializedProfileConfigWrite<T>(
  id: string,
  fn: (context: { profile: string; baseUrl: string; assertBinding: () => void }) => Promise<T>
): Promise<T> {
  const revision = getHermesAccountRevision(id)
  const { baseUrl, dashboardProfile } = account(id)
  const profile = dashboardProfile || 'default'
  let owner = credentialOwner(id)
  let ownerRevision = getHermesAccountRevision(owner)
  const bindingChanged = () => new DashboardError('Hermes 连接已更改，请刷新', 409)
  const assertBinding = () => {
    if (getHermesAccountRevision(id) !== revision) throw bindingChanged()
    const currentOwner = credentialOwner(id)
    // The first authenticated request can move legacy credentials into a shared
    // owner without changing the account's login revision.
    if (owner === id && currentOwner !== id) {
      owner = currentOwner
      ownerRevision = getHermesAccountRevision(owner)
    }
    if (currentOwner !== owner || getHermesAccountRevision(owner) !== ownerRevision) throw bindingChanged()
  }

  const run = () => {
    assertBinding()
    return fn({ profile, baseUrl, assertBinding })
  }
  // Both entry points must check the previous value against a committed readback.
  const key = JSON.stringify([owner, baseUrl, profile])
  const previous = profileSettingsWrites.get(key)
  const pending = previous ? previous.work.then(run, run) : run()
  profileSettingsWrites.set(key, { accountId: id, owner, work: pending })
  try {
    return await pending
  } finally {
    if (profileSettingsWrites.get(key)?.work === pending) profileSettingsWrites.delete(key)
  }
}

export type Active = {
  botId?: string
  sourceSessionId?: string
  sourceSessionKey?: string
  ready: Promise<boolean>
  socket?: DashboardSocket
  runtime?: string
  storedSessionId?: string
  model?: HermesSessionModel
  details?: HermesSessionDetails
  detailsLoginCurrent?: () => boolean
  requestId?: string
  pending: Map<string, HermesApprovalView>
  clarifies?: Map<string, HermesClarifyView>
  clarifyGenerations?: Map<string, number>
  approvalQueueIds: Map<string, string>
  approvalGenerations: Map<string, number>
  toolDetails: Map<string, HermesToolCallDetail>
  cancelled: boolean
  submitted?: boolean
  sending?: boolean
  dispatched?: boolean
  executionGeneration?: number
  authorityEpoch?: number
  admissionId?: string
  submissionPending?: Promise<JsonRecord>
  stopConfirmation?: Promise<boolean>
  forwarded?: boolean
  forwardedStarted?: boolean
  compacting?: boolean
  runningTool?: boolean
  legacyStreaming?: boolean
  firstLegacyActivity?: Promise<void>
  stageRedirectCheckpoint?: () => () => void
  steerTail?: Promise<unknown>
  correctionReceipt?: Promise<unknown>
  emit?: () => void
}

// Live Dashboard messages have client-generated IDs until history is reconciled.
export const liveStudyFiles = new Map<string, {
  accountId: string; owner: string; revision: symbol; ownerRevision: symbol; sessionId: string; paths: string[]
}>()
export interface DashboardSocketCapabilities {
  serverRequests: string[]
  canonicalClarifyBatch: boolean
  declinesNotShown: boolean
  clientActivity: boolean
  projectSessionsPaging: boolean
  deviceBridge: boolean
}

const socketCapabilities = new WeakMap<DashboardSocket, DashboardSocketCapabilities>()

export function getDashboardSocketCapabilities(link: DashboardSocket | undefined): DashboardSocketCapabilities | undefined {
  return link ? socketCapabilities.get(link) : undefined
}

const CLIENT_VERSION = typeof packageJson.version === 'string' && /^[!-~]{1,64}$/.test(packageJson.version.trim())
  ? packageJson.version.trim()
  : '0.1.0'

export const active = new Map<string, Active>()
export const socketsAwaitingCorrection = new Map<DashboardSocket, { accountId: string; owner: string }>()

export function closeCorrectionSocket(link: DashboardSocket) {
  if (socketsAwaitingCorrection.delete(link)) link.close()
}

export type ExternalSteerLane = {
  accountId: string
  owner: string
  tail: Promise<unknown>
  target?: { runtime: string; generation?: number; startedAt?: number; authorityEpoch?: number }
}
export const externalSteers = new Map<string, ExternalSteerLane>()

export interface RestoredApprovalScope {
  accountId: string
  owner?: string
  requestId: string
  scope: HermesApprovalScope
  runtime?: string
  revision: symbol
  ownerRevision: symbol
  expiresAt: number
}
export const restoredApprovals = new Map<string, RestoredApprovalScope>()
export const clarifyLocks = new Map<string, Set<string>>()

export type VoiceStreamCleanupHook = (id: string, owner?: string) => void
export type DashboardCleanupHook = (id: string, owner?: string) => void
export type VoiceChunkHandler = (payload: HermesVoiceChunkPayload) => void
export type VoiceTranscriptListener = (event: HermesVoiceTranscriptEvent) => void

const voiceStreamCleanupHooks = new Set<VoiceStreamCleanupHook>()
const dashboardCleanupHooks = new Set<DashboardCleanupHook>()
let voiceChunkHandler: VoiceChunkHandler | undefined
let voiceTranscriptListener: VoiceTranscriptListener | undefined
let authExpiredListener: ((event: Extract<HermesMainEvent, { type: 'authExpired' }>) => void) | undefined

export function setDashboardAuthExpiredListener(
  listener?: (event: Extract<HermesMainEvent, { type: 'authExpired' }>) => void
): void {
  authExpiredListener = listener
}

export function registerVoiceStreamCleanup(hook: VoiceStreamCleanupHook): () => void {
  voiceStreamCleanupHooks.add(hook)
  return () => { voiceStreamCleanupHooks.delete(hook) }
}

export function registerDashboardCleanupHook(hook: DashboardCleanupHook): () => void {
  dashboardCleanupHooks.add(hook)
  return () => { dashboardCleanupHooks.delete(hook) }
}

export function setVoiceChunkHandler(handler?: VoiceChunkHandler): void {
  voiceChunkHandler = handler
}

export function dispatchVoiceChunk(payload: HermesVoiceChunkPayload): void {
  voiceChunkHandler?.(payload)
}

export function setDashboardVoiceTranscriptListener(listener?: VoiceTranscriptListener): void {
  voiceTranscriptListener = listener
}

export function emitVoiceTranscript(event: HermesVoiceTranscriptEvent): void {
  voiceTranscriptListener?.(event)
}

function runVoiceStreamCleanup(id: string, owner?: string): void {
  for (const hook of voiceStreamCleanupHooks) {
    try {
      hook(id, owner)
    } catch {
      /* ignore voice stream cleanup errors */
    }
  }
}

function runDashboardCleanupHooks(id: string, owner?: string): void {
  for (const hook of dashboardCleanupHooks) {
    try {
      hook(id, owner)
    } catch {
      /* ignore dashboard cleanup hook errors */
    }
  }
}

export type ToolDetailsScope = Pick<Active, 'botId' | 'sourceSessionId' | 'sourceSessionKey' | 'storedSessionId' | 'toolDetails'>
export const recentToolDetails = new Map<string, ToolDetailsScope & {
  revision: symbol; owner: string; ownerRevision: symbol; expiresAt: number
}>()
export const TOOL_HISTORY_PAGE_SIZE = 500
export type ToolHistoryScope = { accountId: string; owner: string; sessionId: string; current: () => boolean }
export const recentToolPages = new Map<string, ToolHistoryScope & {
  until: number; rows: unknown[]; length: number
}>()
export const toolPageReads = new Map<string, ToolHistoryScope & { work: Promise<unknown[]> }>()
export const manualCompressions = new Map<string, AbortController>()

export const PREPARED_SEND_TTL_MS = 120_000
export const PREPARED_SEND_MAX_AGE_MS = 110_000
export const STATUS_SOCKET_TTL_MS = 300_000
type StatusSocket = {
  link?: DashboardSocket
  revision: symbol
  work: Promise<DashboardSocket>
  timer?: ReturnType<typeof setTimeout>
  inflight: number
  stopWatching?: () => void
}
const statusSockets = new Map<string, StatusSocket>()
const drainingStatusSockets = new Map<StatusSocket, string>()
export const modelCatalogs = new Map<string, {
  owner: string; current: () => boolean; expiresAt: number; work: Promise<HermesModelCatalog>
}>()

type PreparedSend = {
  claimed?: boolean
  accountId: string
  owner: string
  link?: DashboardSocket
  openedAt?: number
  work: Promise<SendConnection | undefined>
  timer: ReturnType<typeof setTimeout>
}
type SendConnection = {
  link: DashboardSocket
  owner: string
  revision: symbol
  ownerRevision: symbol
  openedAt: number
}
let preparedSend: PreparedSend | undefined

export const str = (value: unknown): string => (typeof value === 'string' ? value : '')
export const obj = (value: unknown): JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {}
export const arr = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
export const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
export const count = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

export function isUnsupportedRpcError(error: unknown, includeMethodNotFound = true): boolean {
  const statuses = includeMethodNotFound ? [-32601, 404, 405, 501] : [404, 405, 501]
  return error instanceof DashboardError && statuses.includes(error.status)
}

export const shortId = (id: string) => {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,200}$/.test(id)) throw new DashboardError('Hermes 会话 ID 无效')
  return id
}

export async function checkDashboardDirect(id: string) {
  // A deliberately configured proxy must never be silently bypassed.
  if (await loadAccountProxyUrl(id)) {
    throw new DashboardError('Dashboard 密码模式暂不支持 Hermes Bot 代理；请先清除该账户的代理或另建连接')
  }
}

export function setDashboardAccess(id: string, accessInfo: DashboardAccess) {
  const owner = credentialOwner(id)
  expiredAuthOwners.delete(owner)
  accessCache.set(owner, { revision: getHermesAccountRevision(owner), access: accessInfo })
}

export function resetIdleDashboardTransports(): void {
  for (const [owner, entry] of statusSockets) {
    // Keep the original transport alive for outstanding receipts; never replay a mutation.
    if (entry.link) retireStatusSocket(owner, entry)
  }
  for (const entry of drainingStatusSockets.keys()) entry.link?.probeLiveness?.(4_000)
  discardPreparedSend()
  healthReads.clear()
  for (const link of socketsAwaitingCorrection.keys()) link.probeLiveness?.(4_000)
  for (const run of active.values()) {
    run.socket?.probeLiveness?.(4_000)
  }
  if (Object.hasOwn(hermesDashboardModule, 'closeIdleDashboardConnections') &&
      typeof hermesDashboardModule.closeIdleDashboardConnections === 'function') {
    void hermesDashboardModule.closeIdleDashboardConnections().catch(() => undefined)
  }
}

export function clearDashboardState(id: string, owner = id, forceOwner = false) {
  if (id === '*') {
    discardPreparedSend()
    for (const run of active.values()) {
      run.cancelled = true
      run.clarifies?.clear()
      run.clarifyGenerations?.clear()
      run.socket?.close()
    }
    active.clear()
    clarifyLocks.clear()
    runVoiceStreamCleanup('*', owner)
    runDashboardCleanupHooks('*', owner)
    for (const link of socketsAwaitingCorrection.keys()) closeCorrectionSocket(link)
    liveStudyFiles.clear()
    for (const key of new Set([...statusSockets.keys(), ...drainingStatusSockets.values()])) closeStatusSocket(key)
    accessCache.clear()
    expiredAuthOwners.clear()
    healthReads.clear()
    modelCatalogs.clear()
    refreshes.clear()
    drafts.clear()
    readStateProbes.clear()
    modelOptionsRestProbes.clear()
    sidebarSessionsProbes.clear()
    profileSettingsWrites.clear()
    externalSteers.clear()
    recentToolDetails.clear()
    recentToolPages.clear()
    toolPageReads.clear()
    restoredApprovals.clear()
    for (const controller of manualCompressions.values()) controller.abort()
    manualCompressions.clear()
    if (Object.hasOwn(hermesDashboardModule, 'closeDashboardConnections') &&
        typeof hermesDashboardModule.closeDashboardConnections === 'function') {
      void hermesDashboardModule.closeDashboardConnections().catch(() => undefined)
    }
    return
  }
  const ownerRevision = getHermesAccountRevision(owner)
  const hasActiveOwnerSiblings = typeof listHermesAccountRecords === 'function' &&
    listHermesAccountRecords().some(row => row.accountId !== id && row.dashboardGroup === owner)
  const ownerStale = forceOwner || id === owner || !hasActiveOwnerSiblings ||
    (accessCache.has(owner) && accessCache.get(owner)?.revision !== ownerRevision) ||
    (statusSockets.has(owner) && statusSockets.get(owner)?.revision !== ownerRevision)
  for (const [accountId, entry] of modelCatalogs) {
    if (accountId === id || (ownerStale && entry.owner === owner)) modelCatalogs.delete(accountId)
  }
  for (const [key, entry] of recentToolPages) {
    if (entry.accountId === id || (ownerStale && entry.owner === owner)) recentToolPages.delete(key)
  }
  for (const [key, entry] of toolPageReads) {
    if (entry.accountId === id || (ownerStale && entry.owner === owner)) toolPageReads.delete(key)
  }
  for (const [messageId, item] of liveStudyFiles) {
    if (item.accountId === id || (ownerStale && item.owner === owner)) liveStudyFiles.delete(messageId)
  }
  for (const [link, scope] of socketsAwaitingCorrection) {
    if (scope.accountId === id || (ownerStale && scope.owner === owner)) closeCorrectionSocket(link)
  }
  for (const [key, lane] of externalSteers) {
    if (lane.accountId === id || (ownerStale && lane.owner === owner)) externalSteers.delete(key)
  }
  for (const [key, entry] of profileSettingsWrites) {
    if (entry.accountId === id || (ownerStale && entry.owner === owner)) profileSettingsWrites.delete(key)
  }
  if (preparedSend?.accountId === id || (ownerStale && preparedSend?.owner === owner)) discardPreparedSend()
  const run = active.get(id)
  if (run) {
    run.cancelled = true
    run.clarifies?.clear()
    run.clarifyGenerations?.clear()
    run.socket?.close()
  }
  active.delete(id)
  clarifyLocks.delete(id)
  manualCompressions.get(id)?.abort()
  manualCompressions.delete(id)
  drafts.delete(id)
  readStateProbes.delete(id)
  modelOptionsRestProbes.delete(id)
  sidebarSessionsProbes.delete(id)
  recentToolDetails.delete(id)
  const cleanupOwner = ownerStale ? owner : undefined
  runVoiceStreamCleanup(id, cleanupOwner)
  runDashboardCleanupHooks(id, cleanupOwner)
  if (ownerStale) {
    accessCache.delete(owner)
    expiredAuthOwners.delete(owner)
    healthReads.delete(owner)
    refreshes.delete(owner)
    sidebarSessionsProbes.delete(owner)
    closeStatusSocket(owner)
  }
  expiredAuthOwners.delete(id)
  for (const [key, binding] of restoredApprovals) {
    if (binding.accountId === id || (ownerStale && binding.owner === owner) || credentialOwner(binding.accountId) === id) {
      restoredApprovals.delete(key)
    }
  }
}

export function account(id: string) {
  const rec = getHermesAccountMetadata(id)
  if (!rec || rec.authMode !== 'dashboard') throw new DashboardError('Hermes Dashboard 尚未登录')
  return rec
}

export function options(id: string): Record<string, string> {
  return { profile: account(id).dashboardProfile || 'default' }
}

export function profileQuery(id: string) {
  return new URLSearchParams(options(id)).toString()
}

type AccessRefreshMode = boolean | { failedToken: string }

export function assertLoginActive(owner: string, recovering?: ExpiredLogin) {
  const expired = expiredAuthOwners.get(owner)
  if (expired && expired !== recovering && expired.revision === getHermesAccountRevision(owner)) {
    throw new DashboardError(expired.message, 401, 'auth-expired')
  }
}

async function accessByOwner(owner: string, baseUrl: string, refresh: AccessRefreshMode = false,
  recovering?: ExpiredLogin): Promise<DashboardAccess> {
  const revision = getHermesAccountRevision(owner)
  assertLoginActive(owner, recovering)
  const cached = accessCache.get(owner)
  const failedToken = typeof refresh === 'object' ? refresh.failedToken : undefined
  const force = refresh === true
  if (
    !force &&
    cached?.revision === revision &&
    cached.access.expiresAt > Date.now() + 30_000 &&
    (!failedToken || cached.access.token !== failedToken)
  ) {
    return cached.access
  }
  const existing = refreshes.get(owner)
  if (existing?.revision === revision) return existing.work
  const work = (async () => {
    let result: Awaited<ReturnType<typeof refreshDashboard>>
    try {
      const credentials = typeof getDashboardCredentialAsync === 'function'
        ? await getDashboardCredentialAsync(owner)
        : getDashboardCredential(owner)
      if (!credentials) throw new DashboardError('Hermes Dashboard 尚未登录', 401)
      if (getHermesAccountRevision(owner) !== revision) throw new DashboardError('Hermes 登录已更改，请重试')
      result = await refreshDashboard(baseUrl, credentials)
    } catch (error) {
      if (error instanceof DashboardError && (error.status === 401 || error.status === 403) &&
          getHermesAccountRevision(owner) === revision) {
        expiredAuthOwners.set(owner, { revision, message: error.message })
        accessCache.delete(owner)
        healthReads.delete(owner)
        if (preparedSend?.owner === owner) discardPreparedSend()
        closeStatusSocket(owner)
        const records = typeof listHermesAccountRecords === 'function' ? listHermesAccountRecords() : []
        const siblings = records
          .filter(row => row.accountId === owner || row.dashboardGroup === owner)
          .map(row => row.accountId)
        const accountIds = siblings.length ? siblings : [owner]
        authExpiredListener?.({ type: 'authExpired', accountId: owner, accountIds, message: error.message })
      }
      throw error
    }
    await rotateDashboardCredential(owner, revision, result.credential)
    if (getHermesAccountRevision(owner) !== revision) throw new DashboardError('Hermes 登录已更改，请重试')
    // A socket still marked OPEN can belong to the old access grant.
    const previous = statusSockets.get(owner)
    if (previous?.link) retireStatusSocket(owner, previous)
    if (preparedSend?.owner === owner && preparedSend.link) discardPreparedSend()
    accessCache.set(owner, { revision, access: result.access })
    return result.access
  })()
  refreshes.set(owner, { revision, work })
  try { return await work }
  finally { if (refreshes.get(owner)?.work === work) refreshes.delete(owner) }
}

async function migrateDashboardOwner(accountId: string): Promise<string> {
  const oldRevision = getHermesAccountRevision(accountId)
  await bindDashboardProfiles(accountId, oldRevision, [])
  const legacy = accessCache.get(accountId)
  const owner = credentialOwner(accountId)
  if (legacy?.revision === oldRevision) {
    setDashboardAccess(accountId, legacy.access)
    if (owner !== accountId) accessCache.delete(accountId)
  }
  return owner
}

export async function access(
  accountId: string,
  refresh: AccessRefreshMode = false,
  preResolved?: { baseUrl?: string; owner?: string }
): Promise<DashboardAccess> {
  const baseUrl = preResolved?.baseUrl ?? account(accountId).baseUrl
  const initial = preResolved?.owner ?? credentialOwner(accountId)
  const owner = initial === accountId ? await migrateDashboardOwner(accountId) : initial
  return accessByOwner(owner, baseUrl, refresh)
}

export async function onDashboard<T>(id: string, operation: (base: string, token: string) => Promise<T>,
  discard?: (result: T) => void, assertBinding?: () => void,
  preResolved?: { baseUrl?: string; owner?: string }): Promise<T> {
  const revision = getHermesAccountRevision(id)
  assertBinding?.()
  await checkDashboardDirect(id)
  assertBinding?.()
  if (revision !== getHermesAccountRevision(id)) throw new DashboardError('Hermes 登录已更改，请重试')
  const resolved = preResolved?.baseUrl ? undefined : account(id)
  const baseUrl = preResolved?.baseUrl ?? resolved!.baseUrl
  const owner = preResolved?.owner ?? resolved?.dashboardGroup ?? credentialOwner(id)
  const assertUnchanged = (dispose?: () => void) => {
    try {
      assertBinding?.()
      if (revision !== getHermesAccountRevision(id)) throw new DashboardError('Hermes 登录已更改，请重试')
    } catch (error) {
      dispose?.()
      throw error
    }
  }
  let credentials = await access(id, false, { baseUrl, owner })
  assertUnchanged()
  try {
    const result = await operation(baseUrl, credentials.token)
    assertUnchanged(() => discard?.(result))
    return result
  } catch (e) {
    if (!(e instanceof DashboardError) || e.status !== 401) throw e
    assertUnchanged()
    credentials = await access(id, { failedToken: credentials.token }, { baseUrl, owner })
    assertUnchanged()
    const result = await operation(baseUrl, credentials.token)
    assertUnchanged(() => discard?.(result))
    return result
  }
}

async function onDashboardOwner<T>(owner: string, baseUrl: string, revision: symbol,
  operation: (base: string, token: string) => Promise<T>, discard?: (result: T) => void, recovering?: ExpiredLogin): Promise<T> {
  const assertUnchanged = (dispose?: () => void) => {
    if (getHermesAccountRevision(owner) !== revision) {
      dispose?.()
      throw new DashboardError('Hermes 登录已更改，请重试')
    }
  }
  assertUnchanged()
  let credentials = await accessByOwner(owner, baseUrl, false, recovering)
  assertUnchanged()
  try {
    const result = await operation(baseUrl, credentials.token)
    assertUnchanged(() => discard?.(result))
    return result
  } catch (e) {
    if (!(e instanceof DashboardError) || e.status !== 401) throw e
    assertUnchanged()
    credentials = await accessByOwner(owner, baseUrl, { failedToken: credentials.token }, recovering)
    assertUnchanged()
    const result = await operation(baseUrl, credentials.token)
    assertUnchanged(() => discard?.(result))
    return result
  }
}

export async function verifyDashboardAccount(id: string, share = false, onRecovered?: (owner: string) => void) {
  const before = watchDashboardBinding(id)
  await checkDashboardDirect(id)
  if (!before()) throw new DashboardError('Hermes 登录已更改，请重试', 409)
  if (credentialOwner(id) === id) await migrateDashboardOwner(id)
  const current = watchDashboardBinding(id)
  const owner = credentialOwner(id)
  const { baseUrl } = account(id)
  const revision = getHermesAccountRevision(owner)
  // Only this manual check can bypass the exact failure it is attempting to recover.
  const recovering = share ? undefined : expiredAuthOwners.get(owner)
  assertLoginActive(owner, recovering)
  const verify = () => onDashboardOwner(owner, baseUrl, revision, async (base, token) => {
    const result = await dashboardGet(base, token, '/api/auth/me')
    if (getHermesAccountRevision(owner) !== revision) throw new DashboardError('Hermes 登录已更改，请重试', 409)
    assertLoginActive(owner, recovering)
    const pooled = statusSockets.get(owner)
    if (!share || pooled?.revision !== revision || !pooled.link?.isOpen) {
      const probe = await DashboardSocket.connect(base, token)
      try {
        if (!probe.isOpen) throw new DashboardError('无法建立 Hermes Dashboard 会话连接')
      } finally {
        probe.close()
      }
    }
    return result
  }, undefined, recovering)
  if (!share) {
    healthReads.delete(owner)
    const result = await verify()
    if (!current()) throw new DashboardError('Hermes 登录已更改，请重试', 409)
    assertLoginActive(owner, recovering)
    // Sibling probes can overlap. Only the probe clearing this exact expiry can announce recovery.
    if (recovering?.revision === revision && expiredAuthOwners.get(owner) === recovering) {
      expiredAuthOwners.delete(owner)
      onRecovered?.(owner)
    }
    return result
  }
  let entry = healthReads.get(owner)
  if (entry?.base !== baseUrl || entry.revision !== revision || entry.until <= Date.now()) {
    const next = {
      base: baseUrl,
      revision,
      until: Infinity,
      work: verify()
    }
    healthReads.set(owner, next)
    void next.work.then(() => { next.until = Date.now() + 2_000 }, () => {
      if (healthReads.get(owner) === next) healthReads.delete(owner)
    })
    entry = next
  }
  const result = await entry.work
  assertLoginActive(owner)
  if (!current()) throw new DashboardError('Hermes 登录已更改，请重试', 409)
  return result
}

// A refresh rotates access without changing the login revision. Record the
// access used by each actual handshake, including the second attempt after 401.
const socketGrants = new WeakMap<DashboardSocket, DashboardAccess>()

function hasCurrentGrant(owner: string, link: DashboardSocket) {
  const grant = socketGrants.get(link)
  return grant !== undefined && grant === accessCache.get(owner)?.access
}

function rotatedGrantError() {
  return new DashboardError('Hermes 连接已更新，请重试', 409, 'grant-changed')
}

async function connectWithGrant(owner: string, base: string, token: string) {
  const grant = accessCache.get(owner)?.access
  if (!grant || grant.token !== token) throw rotatedGrantError()
  const link = await DashboardSocket.connect(base, token)
  socketGrants.set(link, grant)
  if (!hasCurrentGrant(owner, link)) {
    link.close()
    throw rotatedGrantError()
  }
  return link
}

export async function socket(id: string) {
  const revision = getHermesAccountRevision(id)
  const open = () => onDashboard(id, (base, token) => connectWithGrant(credentialOwner(id), base, token), opened => opened.close())
  let link: DashboardSocket
  try {
    link = await open()
  } catch (error) {
    if (!(error instanceof DashboardError) || error.code !== 'grant-changed' || revision !== getHermesAccountRevision(id)) {
      throw error
    }
    link = await open()
  }
  if (revision !== getHermesAccountRevision(id)) {
    link.close()
    throw new DashboardError('Hermes 登录已更改，请重试')
  }
  return link
}

// Stop accepting new work and announce loss of push while the old owner is
// still current. Sibling RPCs already sent must be allowed to finish.
function retireStatusSocket(owner: string, entry: StatusSocket) {
  if (statusSockets.get(owner) !== entry) return
  clearTimeout(entry.timer)
  entry.stopWatching?.()
  statusSockets.delete(owner)
  if (entry.inflight && entry.link?.isOpen) {
    drainingStatusSockets.set(entry, owner)
  } else {
    void entry.work.then(link => link.close(), () => undefined)
  }
}

export function closeStatusSocket(owner: string) {
  const entry = statusSockets.get(owner)
  // Logout and deletion invalidate the entire binding. Its listeners must not
  // report a late push disconnect to a subsequent login.
  if (entry) {
    statusSockets.delete(owner)
    clearTimeout(entry.timer)
    void entry.work.then(link => link.close(), () => undefined)
  }
  for (const [old, key] of drainingStatusSockets) {
    if (key !== owner) continue
    drainingStatusSockets.delete(old)
    old.link?.close()
  }
}

async function acquireStatusSocket(id: string, retryRotation = true): Promise<{ owner: string; link: DashboardSocket; release: () => void }> {
  const accountRevision = getHermesAccountRevision(id)
  await checkDashboardDirect(id)
  if (getHermesAccountRevision(id) !== accountRevision) throw new DashboardError('Hermes 登录已更改，请重试')
  const meta = account(id)
  // Ensure credential migration and expired access tokens are refreshed before reusing/opening the socket.
  await access(id, false, { baseUrl: meta.baseUrl, owner: meta.dashboardGroup ?? credentialOwner(id) })
  const owner = credentialOwner(id)
  const revision = getHermesAccountRevision(owner)
  let entry = statusSockets.get(owner)
  if (entry?.revision !== revision || (entry.link && (!entry.link.isOpen || !hasCurrentGrant(owner, entry.link)))) {
    if (entry) retireStatusSocket(owner, entry)
    const opened: StatusSocket = {
      revision,
      inflight: 0,
      work: onDashboardOwner(owner, meta.baseUrl, revision,
        (base, token) => connectWithGrant(owner, base, token), openedLink => openedLink.close())
    }
    entry = opened
    statusSockets.set(owner, opened)
    void opened.work.then(link => {
      if (statusSockets.get(owner) !== opened || getHermesAccountRevision(owner) !== revision || !hasCurrentGrant(owner, link)) {
        link.close()
        return
      }
      opened.link = link
      const isCurrent = () => statusSockets.get(owner) === opened && getHermesAccountRevision(owner) === revision
      opened.stopWatching = watchDashboardSessionChanges(
        link,
        owner,
        profile => {
          if (!isCurrent()) return []
          return listHermesAccountRecords()
            .filter(row => (row.dashboardGroup === owner || row.accountId === owner) && row.dashboardSignedIn &&
              (!profile || (row.dashboardProfile || 'default') === profile))
            .map(row => row.accountId)
        },
        isCurrent
      )
      link.onClose(() => {
        if (statusSockets.get(owner) === opened) retireStatusSocket(owner, opened)
      })
    }, () => undefined)
  }
  const current = entry
  current.inflight += 1
  clearTimeout(current.timer)
  current.timer = undefined
  let released = false
  const release = () => {
    if (released) return
    released = true
    current.inflight = Math.max(0, current.inflight - 1)
    if (current.inflight === 0 && drainingStatusSockets.delete(current)) {
      current.link?.close()
    } else if (current.inflight === 0 && statusSockets.get(owner) === current && current.link?.isOpen) {
      clearTimeout(current.timer)
      current.timer = setTimeout(() => {
        if (current.inflight === 0) retireStatusSocket(owner, current)
      }, STATUS_SOCKET_TTL_MS)
      current.timer.unref()
    }
  }
  let link: DashboardSocket
  try {
    link = await current.work
    if (!hasCurrentGrant(owner, link)) throw rotatedGrantError()
  } catch (error) {
    release()
    retireStatusSocket(owner, current)
    // Reacquire only before the caller has run. Never replay a dispatched RPC.
    if (retryRotation && error instanceof DashboardError && error.code === 'grant-changed' &&
        getHermesAccountRevision(id) === accountRevision && credentialOwner(id) === owner &&
        getHermesAccountRevision(owner) === revision) {
      return acquireStatusSocket(id, false)
    }
    throw error
  }
  if (!link.isOpen || getHermesAccountRevision(owner) !== revision) {
    release()
    retireStatusSocket(owner, current)
    throw new DashboardError(!link.isOpen ? 'Hermes 状态连接已关闭' : 'Hermes 连接已更改，请刷新')
  }
  if (getHermesAccountRevision(id) !== accountRevision || credentialOwner(id) !== owner) {
    release()
    throw new DashboardError('Hermes 连接已更改，请刷新')
  }
  return { owner, link, release }
}

export async function withStatusSocket<T>(id: string, fn: (link: DashboardSocket) => Promise<T>): Promise<T> {
  const { owner, link, release } = await acquireStatusSocket(id)
  try {
    return await fn(link)
  } catch (error) {
    if (error instanceof DashboardError && (error.code === 'ws-timeout' || error.status === 401)) {
      const entry = statusSockets.get(owner)
      if (entry?.link === link) {
        retireStatusSocket(owner, entry)
        healthReads.delete(owner)
      }
    }
    throw error
  } finally {
    release()
  }
}

export async function withExistingStatusSocketOrTransient<T>(id: string, fn: (link: DashboardSocket) => Promise<T>): Promise<T> {
  const owner = credentialOwner(id)
  const revision = getHermesAccountRevision(owner)
  const existing = statusSockets.get(owner)
  if (existing && existing.revision === revision && existing.link?.isOpen && hasCurrentGrant(owner, existing.link)) {
    return withStatusSocket(id, fn)
  }
  return usingSocket(id, fn)
}

export async function withMountedStatusSession<T>(
  link: DashboardSocket,
  scope: JsonRecord,
  sessionId: string,
  fn: (mounted: JsonRecord) => Promise<T> | T,
  resumeExtra?: JsonRecord,
  timeoutMs?: number
): Promise<T> {
  const params: JsonRecord = { ...scope, session_id: sessionId, omit_messages: true, ...resumeExtra }
  const mounted = timeoutMs === undefined
    ? await link.call('session.resume', params)
    : await link.call('session.resume', params, timeoutMs)
  const subscriptionId = str(mounted.subscription_id)
  const runtimeId = str(mounted.session_id) || sessionId
  try {
    return await fn(mounted)
  } finally {
    if (subscriptionId) {
      await link.call('session.detach', {
        ...scope,
        session_id: runtimeId,
        subscription_id: subscriptionId
      }, 4_000).catch(() => undefined)
    }
  }
}

async function openSendSocket(id: string): Promise<SendConnection> {
  const link = await socket(id)
  try {
    // The first authenticated request can migrate an older credential owner.
    const owner = credentialOwner(id)
    const revision = getHermesAccountRevision(id)
    const ownerRevision = getHermesAccountRevision(owner)
    const clientIdentity = { name: 'hermes-bot', version: CLIENT_VERSION, kind: 'desktop' }
    let capsResult: JsonRecord
    try {
      capsResult = await link.call('client.capabilities', {
        server_requests: true,
        client: clientIdentity
      })
    } catch (error) {
      const unknownClientKey = error instanceof DashboardError && (
        error.status === 4000 ||
        error.status === 4001 ||
        error.status === -32602 ||
        error.code === 'invalid_params'
      )
      if (!unknownClientKey) throw error
      capsResult = await link.call('client.capabilities', { server_requests: true })
    }
    assertLoginActive(owner)
    if (!hasCurrentGrant(owner, link)) throw rotatedGrantError()
    socketCapabilities.set(link, {
      serverRequests: arr(capsResult.server_requests).map(str).filter(Boolean),
      canonicalClarifyBatch: capsResult.canonical_clarify_batch === true,
      declinesNotShown: capsResult.declines_not_shown === true,
      clientActivity: capsResult.client_activity === true,
      projectSessionsPaging: capsResult.project_sessions_paging === true,
      deviceBridge: capsResult.device_bridge === true
    })
    return { link, owner, revision, ownerRevision, openedAt: Date.now() }
  } catch (error) {
    link.close()
    throw error
  }
}

function discardPreparedSend() {
  const entry = preparedSend
  if (!entry) return
  preparedSend = undefined
  clearTimeout(entry.timer)
  void entry.work.then(connection => connection?.link.close())
}

export function prepareSend(id: string) {
  if (active.has(id)) return
  if (
    preparedSend?.accountId === id &&
    (!preparedSend.link || (preparedSend.link.isOpen && Date.now() - (preparedSend.openedAt ?? Date.now()) < PREPARED_SEND_MAX_AGE_MS))
  ) {
    clearTimeout(preparedSend.timer)
    preparedSend.timer = setTimeout(discardPreparedSend, PREPARED_SEND_TTL_MS).unref()
    return
  }
  discardPreparedSend()
  const owner = credentialOwner(id)
  const entry: PreparedSend = {
    accountId: id,
    owner,
    work: Promise.resolve(undefined),
    timer: setTimeout(discardPreparedSend, PREPARED_SEND_TTL_MS).unref()
  }
  const work = openSendSocket(id).then(connection => {
    if (preparedSend !== entry && !entry.claimed) {
      connection.link.close()
      return undefined
    }
    entry.link = connection.link
    entry.openedAt = connection.openedAt
    connection.link.onClose(() => {
      if (preparedSend === entry) discardPreparedSend()
    })
    return connection
  }).catch(() => {
    if (preparedSend === entry) discardPreparedSend()
    return undefined
  })
  entry.work = work
  preparedSend = entry
}

export async function takeSendSocketWithInfo(id: string): Promise<{ link: DashboardSocket; reused: boolean }> {
  const entry = preparedSend
  if (entry?.accountId === id) {
    entry.claimed = true
    preparedSend = undefined
    clearTimeout(entry.timer)
    const connection = await entry.work
    const freshAge = connection ? Date.now() - connection.openedAt <= PREPARED_SEND_MAX_AGE_MS : false
    if (connection?.link.isOpen && freshAge) {
      try {
        await checkDashboardDirect(id)
        assertLoginActive(connection.owner)
        if (connection.link.isOpen && hasCurrentGrant(connection.owner, connection.link) &&
            connection.revision === getHermesAccountRevision(id) &&
            connection.ownerRevision === getHermesAccountRevision(connection.owner) && connection.owner === credentialOwner(id)) {
          return { link: connection.link, reused: true }
        }
      } catch (error) {
        connection.link.close()
        throw error
      }
    }
    connection?.link.close()
  }
  return { link: (await openSendSocket(id)).link, reused: false }
}

export async function takeSendSocket(id: string): Promise<DashboardSocket> {
  return (await takeSendSocketWithInfo(id)).link
}

export async function openFreshSendSocket(id: string): Promise<DashboardSocket> {
  return (await openSendSocket(id)).link
}

export async function usingSocket<T>(id: string, execute: (link: DashboardSocket) => Promise<T>) {
  const link = await socket(id)
  try { return await execute(link) }
  finally { link.close() }
}

export function watchDashboardBinding(id: string) {
  let revision = getHermesAccountRevision(id)
  const owner = credentialOwner(id)
  const ownerRevision = getHermesAccountRevision(owner)
  const { baseUrl, dashboardProfile } = account(id)
  return () => {
    if (getHermesAccountRevision(owner) !== ownerRevision) return false
    const currentRevision = getHermesAccountRevision(id)
    if (currentRevision === revision) return true
    // Profile administration can update the revisions of unaffected sibling Bots.
    const current = getHermesAccountMetadata(id)
    if (current?.dashboardGroup !== owner || current.baseUrl !== baseUrl || current.dashboardProfile !== dashboardProfile) return false
    revision = currentRevision
    return true
  }
}

export async function withCurrentDashboardLogin<T>(id: string, read: (assertCurrent: () => void) => Promise<T>): Promise<T> {
  const revision = getHermesAccountRevision(id)
  // An older account may acquire a separate credential owner on its first authenticated read.
  if (credentialOwner(id) === id) {
    await checkDashboardDirect(id)
    await access(id)
  }
  const current = watchDashboardBinding(id)
  const assertCurrent = () => {
    if (!current()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
  }
  if (getHermesAccountRevision(id) !== revision) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
  try {
    return await read(assertCurrent)
  } finally {
    assertCurrent()
  }
}

export function readWithCurrentDashboardLogin<T>(id: string, read: (link: DashboardSocket, assertCurrent: () => void) => Promise<T>,
  { reuseStatusSocket = false } = {}): Promise<T> {
  return withCurrentDashboardLogin(id, assertCurrent => {
    const execute = (link: DashboardSocket) => {
      assertCurrent()
      return read(link, assertCurrent)
    }
    return reuseStatusSocket ? withStatusSocket(id, execute) : usingSocket(id, execute)
  })
}

export function matchesLiveApprovalScope(run: Active, scope: HermesApprovalScope) {
  const source = { botId: run.botId ?? '', sessionId: run.sourceSessionId, sessionKey: run.sourceSessionKey }
  return sameHermesApprovalScope(scope, source) ||
    Boolean(run.storedSessionId && sameHermesApprovalScope(scope, { ...source, sessionId: run.storedSessionId }))
}

export function liveApprovalRun(id: string, scope: HermesApprovalScope) {
  const run = active.get(id)
  return run?.requestId && run.submitted && !run.cancelled && matchesLiveApprovalScope(run, scope) ? run : undefined
}

export function clearLiveApproval(run: Active, requestId: string) {
  const frameId = run.pending.has(requestId) ? requestId :
    [...run.approvalQueueIds].find(([, id]) => id === requestId)?.[0]
  if (!frameId || !run.pending.delete(frameId)) return false
  run.approvalQueueIds.delete(frameId)
  run.approvalGenerations.delete(frameId)
  return true
}

export function setLiveClarify(run: Active, clarify: HermesClarifyView): void {
  (run.clarifies ??= new Map()).set(clarify.id, clarify)
}

export function clearLiveClarify(run: Active, clarifyId: string): boolean {
  const removed = Boolean(run.clarifies?.delete(clarifyId))
  run.clarifyGenerations?.delete(clarifyId)
  return removed
}

export function listLiveClarifies(run: Active | undefined): HermesClarifyView[] {
  return run?.clarifies ? [...run.clarifies.values()] : []
}

export function acquireClarifyLock(accountId: string, clarifyId: string): boolean {
  let locks = clarifyLocks.get(accountId)
  if (!locks) {
    locks = new Set<string>()
    clarifyLocks.set(accountId, locks)
  }
  if (locks.has(clarifyId)) return false
  locks.add(clarifyId)
  return true
}

export function releaseClarifyLock(accountId: string, clarifyId: string): void {
  const locks = clarifyLocks.get(accountId)
  if (!locks) return
  locks.delete(clarifyId)
  if (locks.size === 0) clarifyLocks.delete(accountId)
}

export async function confirmCorrectionTurnIdle(id: string, sessionId: string, isCurrent: () => boolean, run?: Active) {
  const canCheck = () => isCurrent() && (!active.has(id) || active.get(id) === run)
  if (!canCheck()) return
  let snapshot: JsonRecord
  try {
    snapshot = await withStatusSocket(id, async link => {
      if (!canCheck()) return {}
      return link.call('session.active_list', options(id), 8_000)
    })
  } catch { return }
  if (!canCheck()) return
  const matches = arr(snapshot.sessions).map(obj).filter(row => (str(row.session_key) || str(row.id)) === sessionId)
  // An omitted row can also mean a detached session or an unavailable profile.
  if (matches.length === 1 && matches[0].status === 'idle') {
    throw new DashboardError('会话已空闲，追加尚未发送', 409, 'steer-turn-idle')
  }
}

export async function readSessionLiveStatus(id: string, sessionId: string): Promise<HermesLiveSessionStatus> {
  if (sessionId.startsWith('draft_')) return 'idle'
  try {
    // Retry this read once after evicting an expired socket. The generic
    // withStatusSocket also serves mutations, so it never replays callbacks.
    const current = watchDashboardBinding(id)
    const read = () => withStatusSocket(id, async link => {
      if (!current()) throw new DashboardError('Hermes 连接已更改，请刷新')
      const result = await link.call('session.active_list', options(id), 8_000)
      if (!current()) throw new DashboardError('Hermes 连接已更改，请刷新')
      return result
    })
    const snapshot = await read().catch(error => {
      if (!(error instanceof DashboardError) || error.code !== 'unauthorized' || !current()) throw error
      return read()
    })
    if (!Array.isArray(snapshot.sessions)) throw new DashboardError('Hermes 返回的会话运行状态格式无效', 502)
    const matches = snapshot.sessions.map(obj).filter(row => (str(row.session_key) || str(row.id)) === sessionId)
    // A listed execution generation is observational; it is not an atomic stop capability.
    return matches.some(row => row.status === 'waiting') ? 'waiting' :
      matches.some(row => row.status === 'working' || row.status === 'starting') ? 'working' : 'idle'
  } catch (error) {
    if (isUnsupportedRpcError(error)) return 'unsupported'
    throw error
  }
}

function isMissingBackgroundProcessRpc(error: unknown) {
  // A session/profile may be missing or forbidden even when the method exists.
  return error instanceof DashboardError && !error.code &&
    (error.status === -32601 || error.status === 405 || error.status === 501)
}

const BACKGROUND_PROCESS_RPC_TIMEOUT_MS = 4_000
const backgroundProcessExecutables = new Set([
  'bash', 'bun', 'curl', 'deno', 'docker', 'ffmpeg', 'git', 'node', 'npm', 'npx', 'pip', 'pip3', 'pnpm',
  'python', 'python3', 'ruby', 'sh', 'sleep', 'uv', 'uvx', 'wget', 'yarn', 'zsh'
])
const scriptExtensions = new Map([
  ['bash', /\.sh$/], ['sh', /\.sh$/], ['zsh', /\.(?:sh|zsh)$/],
  ['python', /\.py$/], ['python3', /\.py$/], ['ruby', /\.rb$/],
  ['node', /\.(?:[cm]?js|[cm]?ts)$/], ['bun', /\.(?:[cm]?js|[cm]?ts)$/]
])

async function listBackgroundProcesses(link: DashboardSocket, scope: JsonRecord, runtime: string) {
  const result = await link.call('process.list', { ...scope, session_id: shortId(runtime) }, BACKGROUND_PROCESS_RPC_TIMEOUT_MS)
  if (!Array.isArray(result.processes)) throw new DashboardError('Hermes 返回的后台进程列表格式无效', 502)
  return result.processes.map(obj)
}

function processTimestamp(value: unknown) {
  const milliseconds = Math.round(num(value) * 1_000)
  return milliseconds > 0 && milliseconds <= 8.64e15 ? milliseconds : undefined
}

function backgroundScriptName(entry: string, executable: string) {
  const extension = scriptExtensions.get(executable)
  if (!extension) return
  const path = entry.replace(/^(['"])(.*)\1$/, '$2')
  if (!/^(?:[a-zA-Z]:[\\/])?[a-zA-Z0-9._/\\][a-zA-Z0-9._/\\-]*$/.test(path)) return
  const basename = path.split(/[\\/]/).at(-1) ?? ''
  if (/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(basename) && extension.test(basename)) return basename
}

function backgroundOutput(row: JsonRecord) {
  const value = row.output_tail ?? row.output_preview
  if (typeof value !== 'string') return {}
  const resultTruncated = Boolean(value) && (typeof row.output_tail !== 'string' ||
    value.length >= (typeof row.output_preview === 'string' ? 4_000 : 32_768))
  return { resultText: redactBackgroundText(value.slice(-32_768)), resultTruncated }
}

async function readBackgroundHistory(id: string, sessionId: string, assertCurrent: () => void, wanted?: Set<string>) {
  return onDashboard(id, async (base, token) => {
    const rows: JsonRecord[] = []
    const pageSize = 100
    const scope = options(id)
    for (let offset = 0; offset < 5 * pageSize; offset += pageSize) {
      assertCurrent()
      const query = new URLSearchParams({ ...scope, order: 'latest', inline_images: 'false',
        limit: String(pageSize), offset: String(offset) })
      const result = await dashboardGet(base, token, `/api/sessions/${shortId(sessionId)}/messages?${query}`)
      if (('session_id' in result && result.session_id !== sessionId) || ('profile' in result && result.profile !== scope.profile)) {
        throw new DashboardError('后台命令所属的会话已更改，请刷新', 409)
      }
      const page = result.messages ?? result.data
      if (!Array.isArray(page)) break
      rows.unshift(...page.map(obj))
      if (page.length < pageSize) break
      if (wanted && new Set(storedBackgroundLaunches(rows, wanted).filter(launch => launch.commandText).map(launch => launch.id)).size === wanted.size) break
    }
    return rows
  }, undefined, assertCurrent)
}

async function runningBackgroundDetails(id: string, sessionId: string, rows: JsonRecord[],
  live: ReturnType<typeof liveBackgroundLaunches>, assertCurrent: () => void): Promise<HermesBackgroundProcess[]> {
  assertCurrent()
  const records = new Map<string, JsonRecord>()
  for (const row of rows) {
    const handle = str(row.session_id)
    if (row.status === 'running' && backgroundProcessId.test(handle) && !records.has(handle)) records.set(handle, row)
  }
  const launches = new Map(live.map(launch => [launch.id, launch]))
  const wanted = new Set([...records.keys()].filter(handle => {
    const launch = launches.get(handle)
    return !launch?.commandText || launch.commandTruncated
  }))
  if (wanted.size) {
    try {
      const history = storedBackgroundLaunches(await readBackgroundHistory(id, sessionId, assertCurrent, wanted), wanted)
      for (const launch of history) {
        if (launch.commandText) launches.set(launch.id, launch)
      }
    } catch (error) {
      // The scoped registry still has its own command preview if older history isn't available.
      if (!(error instanceof DashboardError) || [401, 403, 409].includes(error.status)) throw error
    }
  }
  assertCurrent()
  const now = Date.now()
  return [...records].map(([id, row]) => {
    const launch = launches.get(id)
    const preview = str(row.command)
    const [first = '', entry = ''] = (launch?.commandText ?? preview).trimStart().split(/\s+/, 2)
    const firstWord = first.replace(/^(['"])(.*)\1$/, '$2')
    const executable = firstWord.split(/[\\/]/).at(-1) ?? ''
    const script = backgroundScriptName(entry, executable)
    const startedAt = processTimestamp(row.started_epoch)
    const uptimeSeconds = count(row.uptime_seconds) ?? (startedAt === undefined ? undefined : count(Math.floor((now - startedAt) / 1_000)))
    const pid = count(row.pid) || launch?.pid
    return { ...launch, id, status: 'running',
      ...(!launch?.commandText && preview ? { commandText: redactBackgroundText(preview).slice(0, 200), commandTruncated: true } : {}),
      ...(backgroundProcessExecutables.has(executable) ? { command: executable } : {}),
      ...(script && { script }),
      ...(pid && { pid }),
      ...(startedAt === undefined ? {} : { startedAt }),
      ...(uptimeSeconds === undefined ? {} : { uptimeSeconds }),
      ...backgroundOutput(row)
    }
  })
}

function rosterBackgroundCount(roster: JsonRecord, sessionId: string): number {
  if (!Array.isArray(roster.sessions)) throw new DashboardError('Hermes 返回的后台进程名册格式无效', 502)
  for (const raw of roster.sessions) {
    const row = obj(raw)
    if (row.session_id !== sessionId) continue
    const background = count(row.background)
    if (background === undefined) throw new DashboardError('Hermes 返回的后台进程数无效', 502)
    return background
  }
  return 0
}

async function recordedBackgroundDetails(link: DashboardSocket, id: string, sessionId: string, assertCurrent: () => void): Promise<HermesBackgroundProcessDetails> {
  assertCurrent()
  const roster = await link.call('subagent.roster', options(id), BACKGROUND_PROCESS_RPC_TIMEOUT_MS)
  const runningCount = rosterBackgroundCount(roster, sessionId)
  if (!runningCount) return []
  let processes: HermesBackgroundProcess[] = []
  try {
    processes = recordedBackgroundProcesses(await readBackgroundHistory(id, sessionId, assertCurrent))
  } catch (error) {
    if (!(error instanceof DashboardError) || error.status !== 404) throw error
  }
  assertCurrent()
  return { source: 'transcript', runningCount, processes }
}

export async function readSessionBackgroundProcessDetails(id: string, sessionId: string): Promise<HermesBackgroundProcessDetails> {
  if (sessionId.startsWith('draft_')) return []
  try {
    const run = active.get(id)
    const runtime = run?.runtime
    const socket = run?.socket
    if (run?.submitted && run.storedSessionId === sessionId && runtime && socket?.isOpen && run.detailsLoginCurrent?.()) {
      // A local turn already holds a verified session on its own transport.
      const assertCurrent = () => {
        if (active.get(id) !== run || run.socket !== socket || run.runtime !== runtime ||
            run.storedSessionId !== sessionId || !run.detailsLoginCurrent?.()) {
          throw new DashboardError('Hermes 会话已更改，请刷新', 409)
        }
      }
      try {
        const rows = await listBackgroundProcesses(socket, options(id), runtime)
        return await runningBackgroundDetails(id, sessionId, rows, liveBackgroundLaunches(run.toolDetails.values()), assertCurrent)
      } catch (error) {
        assertCurrent()
        if (!isMissingBackgroundProcessRpc(error)) throw error
        return await recordedBackgroundDetails(socket, id, sessionId, assertCurrent)
      }
    }
    return await readWithCurrentDashboardLogin(id, async (link, assertCurrent) => {
      const scope = options(id)
      try {
        const snapshot = await link.call('session.active_list', scope, BACKGROUND_PROCESS_RPC_TIMEOUT_MS)
        if (!Array.isArray(snapshot.sessions)) throw new DashboardError('Hermes 返回的会话运行状态格式无效', 502)
        const matches = snapshot.sessions.map(obj).filter(row => row.session_key === sessionId || row.id === sessionId)
        // Only the authority's stored/runtime identity is readable without mounting on this socket.
        if (matches.length === 1 && matches[0].session_key === sessionId && matches[0].id === sessionId) {
          assertCurrent()
          const rows = await listBackgroundProcesses(link, scope, sessionId)
          return await runningBackgroundDetails(id, sessionId, rows, [], assertCurrent)
        }
      } catch (error) {
        if (!isMissingBackgroundProcessRpc(error)) throw error
      }
      return recordedBackgroundDetails(link, id, sessionId, assertCurrent)
    }, { reuseStatusSocket: true })
  } catch (error) {
    if (isMissingBackgroundProcessRpc(error)) return 'unsupported'
    throw error
  }
}

export async function readSessionBackgroundProcesses(id: string, sessionId: string): Promise<number | 'unsupported'> {
  if (sessionId.startsWith('draft_')) return 0
  return readWithCurrentDashboardLogin(id, async (link, assertCurrent): Promise<number | 'unsupported'> => {
    const scope = options(id)
    const timeout = BACKGROUND_PROCESS_RPC_TIMEOUT_MS
    let roster: JsonRecord | undefined
    try {
      roster = await link.call('subagent.roster', scope, timeout)
    } catch (error) {
      if (!isMissingBackgroundProcessRpc(error)) throw error
    }
    if (roster) {
      return rosterBackgroundCount(roster, sessionId)
    }

    try {
      assertCurrent()
      // The old list is transport-bound; a stored ID is not necessarily a runtime ID.
      // Preserve deferred hydration on the legacy count path. The detail read never mounts.
      return await withMountedStatusSession(link, scope, sessionId, async mounted => {
        assertCurrent()
        const runtime = str(mounted.session_id)
        if ((mounted.stored_session_id ?? mounted.session_key) !== sessionId || !runtime) {
          throw new DashboardError('无法核对后台进程所属会话', 409)
        }
        return (await listBackgroundProcesses(link, scope, runtime)).filter(row => row.status === 'running').length
      }, { defer_history: true }, timeout)
    } catch (error) {
      if (isMissingBackgroundProcessRpc(error)) return 'unsupported'
      throw error
    }
  }, { reuseStatusSocket: true })
}
