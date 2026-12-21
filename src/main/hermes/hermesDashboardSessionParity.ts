import { randomUUID } from 'node:crypto'
import { matchesSessionMutationReceipt, REWIND_UNCONFIRMED } from '@shared/hermesSessionMutation'
import {
  isSafeRecordKey,
  type HermesBranchStoredResult,
  type HermesBulkDeleteSessionsResult,
  type HermesEmptySessionsCountResult,
  type HermesEmptySessionsDeleteResult,
  type HermesLatestDescendantResult,
  type HermesRewindSessionResult,
  type HermesRpcRequest,
  type HermesSessionAroundResult,
  type HermesSessionTimelineEntry,
  type HermesSessionTimelineResult,
  type HermesSetSessionWorkspaceResult,
  type HermesSidebarError,
  type HermesSidebarProfileFailure,
  type HermesSidebarSessionsResult,
  type HermesSidebarSessionsSlice
} from '@shared/ipc'
import { mapHermesTranscriptMessages } from './hermesClient'
import { dashboardGet, dashboardRequest, DashboardError, type JsonRecord } from './hermesDashboard'
import {
  active,
  arr,
  clearSidebarSessionsProbe,
  count,
  drafts,
  isSidebarSessionsProbeActive,
  isUnsupportedRpcError,
  manualCompressions,
  markSidebarSessionsProbeUnsupported,
  num,
  obj,
  onDashboard,
  options,
  profileQuery,
  shortId,
  str,
  withMountedStatusSession,
  withStatusSocket
} from './hermesDashboardCore'
import { assertSessionGateway, cleanupDeletedSessionCaches, mapVisibleSessionRows, sessionMutationSnapshot } from './hermesDashboardSessionData'
import { getHermesAccountRevision } from './hermesStore'
import { contentToText, parseTimestampMs } from './hermesTranscriptMapper'

const MAX_PARITY_LIMIT = 500
const MAX_AROUND_LIMIT = 120

function clampLimit(value: unknown, fallback: number, max = MAX_PARITY_LIMIT): number {
  const numeric = typeof value === 'number' && Number.isFinite(value) ? Math.floor(value) : fallback
  return Math.max(1, Math.min(max, numeric || fallback))
}

function emptySidebarSessionsResult(): HermesSidebarSessionsResult {
  return {
    supported: false,
    recents: { sessions: [] },
    cron: { sessions: [] },
    messaging: { sessions: [] },
    errors: []
  }
}

function mapSidebarError(raw: unknown): HermesSidebarError | undefined {
  const entry = obj(raw)
  const profile = str(entry.profile)
  const message = str(entry.message || entry.error) || undefined
  const code = str(entry.code) || undefined
  if (!profile && !message && !code) return undefined
  return {
    profile,
    ...(message ? { message } : {}),
    ...(code ? { code } : {})
  }
}

function parseProfilesFailed(raw: unknown): {
  names?: string[]
  details?: Record<string, HermesSidebarProfileFailure>
} {
  if (Array.isArray(raw)) {
    const names = raw.map((v) => str(v)).filter((v) => Boolean(v) && isSafeRecordKey(v))
    return { names }
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const names: string[] = []
    const details: Record<string, HermesSidebarProfileFailure> = {}
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!key || !isSafeRecordKey(key)) continue
      if (value === false) continue
      const entry = obj(value)
      if (entry.failed === false) continue
      names.push(key)
      const errorText = str(entry.error || entry.message) || undefined
      details[key] = {
        failed: true,
        ...(typeof entry.retry === 'boolean' ? { retry: entry.retry } : {}),
        ...(errorText ? { error: errorText } : {})
      }
    }
    if (names.length > 0) return { names, details }
  }
  return {}
}

function mapSidebarSlice(rawSlice: unknown): HermesSidebarSessionsSlice {
  const slice = obj(rawSlice)
  const hasSessions = Array.isArray(slice.sessions)
  const sessions = mapVisibleSessionRows(arr(slice.sessions))

  const total = count(slice.total)

  let profilesTruncated: Record<string, boolean> | undefined
  if (slice.profiles_truncated && typeof slice.profiles_truncated === 'object' && !Array.isArray(slice.profiles_truncated)) {
    const rec: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(slice.profiles_truncated as Record<string, unknown>)) {
      if (!isSafeRecordKey(key)) continue
      rec[key] = Boolean(value)
    }
    profilesTruncated = rec
  }

  let profilesUsage: Record<string, { tokens: number; costUsd: number }> | undefined
  if (slice.profiles_usage && typeof slice.profiles_usage === 'object' && !Array.isArray(slice.profiles_usage)) {
    const rec: Record<string, { tokens: number; costUsd: number }> = {}
    for (const [key, value] of Object.entries(slice.profiles_usage as Record<string, unknown>)) {
      if (!isSafeRecordKey(key)) continue
      const usage = obj(value)
      rec[key] = {
        tokens: num(usage.tokens),
        costUsd: num(usage.cost_usd ?? usage.costUsd)
      }
    }
    profilesUsage = rec
  }

  const parsedFailed = parseProfilesFailed(slice.profiles_failed)

  const errors = Array.isArray(slice.errors)
    ? slice.errors.map(mapSidebarError).filter((entry): entry is HermesSidebarError => Boolean(entry))
    : undefined

  const failed = slice.failed === true || (!hasSessions && (slice.retry === true || Boolean(errors && errors.length > 0)))
  const retry = typeof slice.retry === 'boolean' ? slice.retry : undefined

  return {
    sessions,
    ...(failed ? { failed: true } : {}),
    ...(retry !== undefined ? { retry } : {}),
    ...(total !== undefined ? { total } : {}),
    ...(profilesTruncated ? { profilesTruncated } : {}),
    ...(profilesUsage ? { profilesUsage } : {}),
    ...(parsedFailed.names ? { profilesFailed: parsedFailed.names } : {}),
    ...(parsedFailed.details ? { profilesFailedDetails: parsedFailed.details } : {}),
    ...(errors ? { errors } : {})
  }
}

export async function getSidebarSessions(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'getSidebarSessions' }>
): Promise<HermesSidebarSessionsResult> {
  const revision = getHermesAccountRevision(id)
  if (isSidebarSessionsProbeActive(id, revision)) {
    return emptySidebarSessionsResult()
  }

  const query = new URLSearchParams({
    recents_profile: str(req.recentsProfile).trim() || 'all',
    recents_limit: String(clampLimit(req.recentsLimit, 50))
  })
  if (req.cronLimit !== undefined) {
    query.set('cron_limit', String(clampLimit(req.cronLimit, 50)))
  }
  if (req.messagingLimit !== undefined) {
    query.set('messaging_limit', String(clampLimit(req.messagingLimit, 50)))
  }

  let data: JsonRecord
  try {
    data = await onDashboard(id, (base, token) =>
      dashboardGet(base, token, `/api/profiles/sessions/sidebar?${query}`)
    )
  } catch (error) {
    if (isUnsupportedRpcError(error, false)) {
      markSidebarSessionsProbeUnsupported(id, revision)
      return emptySidebarSessionsResult()
    }
    throw error
  }

  clearSidebarSessionsProbe(id)
  const errors = arr(data.errors)
    .map(mapSidebarError)
    .filter((entry): entry is HermesSidebarError => Boolean(entry))
  const parsedFailed = parseProfilesFailed(data.profiles_failed)

  return {
    supported: true,
    recents: mapSidebarSlice(data.recents),
    cron: mapSidebarSlice(data.cron),
    messaging: mapSidebarSlice(data.messaging),
    errors,
    ...(parsedFailed.names ? { profilesFailed: parsedFailed.names } : {}),
    ...(parsedFailed.details ? { profilesFailedDetails: parsedFailed.details } : {})
  }
}

export async function getSessionTimeline(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'getSessionTimeline' }>
): Promise<HermesSessionTimelineResult> {
  const sessionId = shortId(req.sessionId)
  const limit = clampLimit(req.limit, MAX_PARITY_LIMIT)
  const afterRowId = Math.max(0, Math.floor(Number(req.afterRowId ?? 0) || 0))
  const scope = options(id)

  const emptyResult = (supported: boolean): HermesSessionTimelineResult => ({
    supported,
    sessionId,
    entries: [],
    pagination: {
      limit,
      afterRowId,
      returned: 0,
      total: 0,
      hasMore: false,
      nextCursor: null
    }
  })

  if (sessionId.startsWith('draft_')) {
    return { ...emptyResult(true), profile: scope.profile }
  }

  const query = new URLSearchParams({
    profile: scope.profile,
    limit: String(limit),
    after_row_id: String(afterRowId)
  })

  let data: JsonRecord
  try {
    data = await onDashboard(id, (base, token) =>
      dashboardGet(base, token, `/api/sessions/${sessionId}/timeline?${query}`)
    )
  } catch (error) {
    if (error instanceof DashboardError) {
      if (error.status === 404) return emptyResult(true)
      if (error.status === 405 || error.status === 501) return emptyResult(false)
    }
    throw error
  }

  const entries: HermesSessionTimelineEntry[] = arr(data.entries)
    .map((raw) => {
      const entry = obj(raw)
      const rowId = count(entry.row_id ?? entry.rowId)
      if (rowId === undefined) return undefined
      return {
        rowId,
        preview: str(entry.preview),
        timestamp: parseTimestampMs(entry.timestamp, 0)
      }
    })
    .filter((entry): entry is HermesSessionTimelineEntry => Boolean(entry))

  const p = obj(data.pagination)
  const rawNext = p.next_cursor ?? p.nextCursor
  const nextCursor = typeof rawNext === 'number' && Number.isSafeInteger(rawNext) ? rawNext : null
  const profile = str(data.profile) || scope.profile

  return {
    supported: true,
    sessionId: str(data.session_id) || sessionId,
    ...(profile ? { profile } : {}),
    entries,
    pagination: {
      limit: count(p.limit) ?? limit,
      afterRowId: count(p.after_row_id ?? p.afterRowId) ?? afterRowId,
      returned: count(p.returned) ?? entries.length,
      total: count(p.total) ?? entries.length,
      hasMore: Boolean(p.has_more ?? p.hasMore),
      nextCursor
    }
  }
}

export async function getSessionMessagesAround(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'getSessionMessagesAround' }>
): Promise<HermesSessionAroundResult> {
  const sessionId = shortId(req.sessionId)
  const rowId = count(req.rowId)
  if (!rowId) throw new DashboardError('消息行号无效', 400)
  const limit = clampLimit(req.limit, MAX_AROUND_LIMIT, MAX_AROUND_LIMIT)
  const scope = options(id)
  const query = new URLSearchParams({
    profile: scope.profile,
    row_id: String(rowId),
    limit: String(limit)
  })

  let data: JsonRecord
  try {
    data = await onDashboard(id, (base, token) =>
      dashboardGet(base, token, `/api/sessions/${sessionId}/messages/around?${query}`)
    )
  } catch (error) {
    if (error instanceof DashboardError) {
      if (error.status === 404) throw new DashboardError('未找到对应消息位置', 404)
      if (error.status === 405 || error.status === 501) {
        return {
          supported: false,
          sessionId,
          messages: [],
          pagination: {
            rowId,
            limit,
            returned: 0,
            order: 'oldest',
            offset: 0,
            total: 0,
            hasOlder: false,
            hasNewer: false
          }
        }
      }
    }
    throw error
  }

  const rows = arr(data.messages)
  const messages = mapHermesTranscriptMessages(rows, true)
  const rowIds = rows.map(row => {
    const id = obj(row).id
    return count(typeof id === 'string' && /^\d+$/.test(id) ? Number(id) : id)
  }).filter((value): value is number => Boolean(value))
  const p = obj(data.pagination)
  const profile = str(data.profile) || scope.profile

  return {
    supported: true,
    sessionId: str(data.session_id) || sessionId,
    ...(profile ? { profile } : {}),
    messages,
    pagination: {
      ...(rowIds.length ? { firstRowId: rowIds[0], lastRowId: rowIds.at(-1) } : {}),
      rowId: count(p.row_id ?? p.rowId) ?? rowId,
      limit: count(p.limit) ?? limit,
      returned: count(p.returned) ?? messages.length,
      order: 'oldest',
      offset: count(p.offset) ?? 0,
      total: count(p.total) ?? messages.length,
      hasOlder: Boolean(p.has_older ?? p.hasOlder),
      hasNewer: Boolean(p.has_newer ?? p.hasNewer)
    }
  }
}

export async function getSessionLatestDescendant(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'getSessionLatestDescendant' }>
): Promise<HermesLatestDescendantResult> {
  const sessionId = shortId(req.sessionId)
  if (sessionId.startsWith('draft_')) {
    return {
      supported: true,
      found: false,
      requestedSessionId: sessionId,
      sessionId,
      path: [],
      changed: false
    }
  }

  let data: JsonRecord
  try {
    data = await onDashboard(id, (base, token) =>
      dashboardGet(base, token, `/api/sessions/${sessionId}/latest-descendant?${profileQuery(id)}`)
    )
  } catch (error) {
    if (error instanceof DashboardError) {
      if (error.status === 404) {
        return {
          supported: true,
          found: false,
          requestedSessionId: sessionId,
          sessionId,
          path: [],
          changed: false
        }
      }
      if (error.status === 405 || error.status === 501) {
        return {
          supported: false,
          found: false,
          requestedSessionId: sessionId,
          sessionId,
          path: [],
          changed: false
        }
      }
    }
    throw error
  }

  return {
    supported: true,
    found: data.found !== false,
    requestedSessionId: str(data.requested_session_id) || sessionId,
    sessionId: str(data.session_id) || sessionId,
    path: arr(data.path).map((v) => str(v)).filter(Boolean),
    changed: Boolean(data.changed)
  }
}

export async function branchStoredSession(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'branchStoredSession' }>
): Promise<HermesBranchStoredResult> {
  const parentSessionId = shortId(req.parentSessionId)
  const scope = options(id)
  const revision = getHermesAccountRevision(id)
  const createPayload: JsonRecord = {
    ...scope,
    parent_session_id: parentSessionId,
    ...(req.title ? { title: req.title } : {}),
    ...(req.idempotencyKey ? { idempotency_key: req.idempotencyKey } : {}),
    ...(req.messages?.length ? { messages: req.messages } : {})
  }
  const mutatePayload: JsonRecord = {
    ...(req.title ? { title: req.title } : {}),
    ...(req.throughMessageId !== undefined ? { through_message_id: req.throughMessageId } : {})
  }

  let fallbackUsed = false
  let canonicalResult: JsonRecord | undefined
  const requestId = req.idempotencyKey || randomUUID()

  const readBranchFence = async (
    link: Parameters<Parameters<typeof withStatusSocket>[1]>[0]
  ): Promise<{ expected_revision: number; expected_generation: number } | undefined> => {
    const snapshot = await sessionMutationSnapshot(id, parentSessionId, revision)
    if (snapshot) {
      if (!snapshot.exists) throw new DashboardError('此会话已不存在，请刷新会话列表', 404)
      return {
        expected_revision: snapshot.expected_revision,
        expected_generation: snapshot.expected_generation
      }
    }
    try {
      return await withMountedStatusSession(link, scope, parentSessionId, mounted => {
        assertSessionGateway(id, revision)
        const expected_revision = count(mounted.revision)
        const expected_generation = count(mounted.execution_generation)
        if (expected_revision !== undefined && expected_generation !== undefined) {
          return { expected_revision, expected_generation }
        }
        return undefined
      }, undefined, 8_000)
    } catch (error) {
      if (!isUnsupportedRpcError(error)) throw error
    }
    return undefined
  }

  const res = await withStatusSocket(id, async (link) => {
    let fence = await readBranchFence(link)
    if (fence) {
      for (let attempt = 0; attempt < 2; attempt++) {
        assertSessionGateway(id, revision)
        try {
          canonicalResult = await link.call('session.mutate', {
            ...scope,
            session_id: parentSessionId,
            request_id: requestId,
            expected_revision: fence.expected_revision,
            expected_generation: fence.expected_generation,
            operation: 'branch',
            payload: mutatePayload
          })
          return canonicalResult
        } catch (error) {
          if (isUnsupportedRpcError(error)) {
            canonicalResult = undefined
            break
          }
          const isConflict = error instanceof DashboardError &&
            (error.code === 'revision_conflict' || error.code === 'stale_generation')
          if (!isConflict || attempt > 0) throw error
          if (error.meta?.revision !== undefined && error.meta?.executionGeneration !== undefined) {
            fence = {
              expected_revision: error.meta.revision,
              expected_generation: error.meta.executionGeneration
            }
          } else {
            const refreshed = await readBranchFence(link)
            if (!refreshed) throw error
            fence = refreshed
          }
        }
      }
    }

    if (req.throughMessageId !== undefined) {
      // session.branch_stored cannot express a cut point.
      if (!req.messages?.length) throw new DashboardError('当前网关缺少历史文本，无法从指定消息创建分支', 501)
      assertSessionGateway(id, revision)
      return link.call('session.create', createPayload)
    }
    try {
      assertSessionGateway(id, revision)
      return await link.call('session.branch_stored', {
        ...scope,
        parent_session_id: parentSessionId,
        ...(req.idempotencyKey ? { idempotency_key: req.idempotencyKey } : {})
      })
    } catch (error) {
      if (!isUnsupportedRpcError(error)) throw error
      fallbackUsed = true
      assertSessionGateway(id, revision)
      return link.call('session.create', createPayload)
    }
  })
  assertSessionGateway(id, revision)

  if (!matchesSessionMutationReceipt(res, {
    operation: 'branch', sessionId: parentSessionId, profile: scope.profile,
    fallback: !canonicalResult, requestId: canonicalResult ? requestId : req.idempotencyKey
  })) throw new DashboardError('网关未确认创建分支，请刷新会话后再试', 409)

  if (canonicalResult) {
    const branchedId = str(canonicalResult.branched_session_id)
    if (!branchedId) throw new DashboardError('网关未返回分支后的会话 ID', 502)
    const storedSessionId = str(canonicalResult.stored_session_id) || branchedId
    const messageCount = count(canonicalResult.copied_messages) ??
      (typeof canonicalResult.message_count === 'number' && Number.isFinite(canonicalResult.message_count)
        ? canonicalResult.message_count
        : undefined)
    return {
      sessionId: branchedId,
      storedSessionId,
      ...(messageCount !== undefined ? { messageCount } : {}),
      messagesOmitted: Boolean(canonicalResult.messages_omitted)
    }
  }

  const sessionId = str(res.session_id)
  if (!sessionId) throw new DashboardError('网关未返回分支后的会话 ID', 502)
  const storedSessionId = str(res.stored_session_id) || undefined
  const messageCount = typeof res.message_count === 'number' && Number.isFinite(res.message_count)
    ? res.message_count
    : undefined

  return {
    sessionId,
    ...(storedSessionId ? { storedSessionId } : {}),
    ...(messageCount !== undefined ? { messageCount } : {}),
    messagesOmitted: Boolean(res.messages_omitted),
    ...(fallbackUsed ? { fallbackUsed: true } : {})
  }
}

export async function rewindSession(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'rewindSession' }>
): Promise<HermesRewindSessionResult> {
  const sessionId = shortId(req.sessionId)
  if (sessionId.startsWith('draft_')) {
    throw new DashboardError('当前草稿会话还没有可回退的历史消息', 400)
  }
  const targetMessageId = count(req.targetMessageId)
  if (targetMessageId === undefined || targetMessageId < 1) {
    throw new DashboardError('回退目标消息行号无效', 400)
  }
  if (active.has(id) || manualCompressions.has(id)) {
    throw new DashboardError('当前会话仍在运行，请先停止当前回复后再回退', 409, 'session_busy')
  }
  const scope = options(id)
  const revision = getHermesAccountRevision(id)
  const requestId = (typeof req.requestId === 'string' && req.requestId.trim()) ? req.requestId.trim() : randomUUID()
  const payload: JsonRecord = {
    target_message_id: targetMessageId,
    ...(typeof req.preserveCompactionHandoff === 'boolean'
      ? { preserve_compaction_handoff: req.preserveCompactionHandoff }
      : {})
  }

  const readFence = async (
    link: Parameters<Parameters<typeof withStatusSocket>[1]>[0]
  ): Promise<{ expected_revision: number; expected_generation: number } | undefined> => {
    const snapshot = await sessionMutationSnapshot(id, sessionId, revision)
    if (snapshot) {
      if (!snapshot.exists) throw new DashboardError('此会话已不存在，请刷新会话列表', 404)
      return {
        expected_revision: snapshot.expected_revision,
        expected_generation: snapshot.expected_generation
      }
    }
    try {
      return await withMountedStatusSession(link, scope, sessionId, mounted => {
        assertSessionGateway(id, revision)
        const expected_revision = count(mounted.revision)
        const expected_generation = count(mounted.execution_generation)
        if (expected_revision !== undefined && expected_generation !== undefined) {
          return { expected_revision, expected_generation }
        }
        return undefined
      }, undefined, 8_000)
    } catch (error) {
      if (!isUnsupportedRpcError(error)) throw error
    }
    return undefined
  }

  const result = await withStatusSocket(id, async (link) => {
    let fence = await readFence(link)
    if (!fence) {
      throw new DashboardError('当前 Hermes 网关版本不支持会话回退', 501, 'rewind-unsupported')
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      assertSessionGateway(id, revision)
      try {
        return await link.call('session.mutate', {
          ...scope,
          session_id: sessionId,
          request_id: requestId,
          expected_revision: fence.expected_revision,
          expected_generation: fence.expected_generation,
          operation: 'rewind',
          payload
        })
      } catch (error) {
        if (isUnsupportedRpcError(error) || (error instanceof DashboardError && error.code === 'unsupported_control')) {
          throw new DashboardError('当前 Hermes 网关版本不支持会话回退', 501, 'rewind-unsupported')
        }
        if (error instanceof DashboardError && (error.code === 'session_busy' || error.code === 'session-busy')) {
          throw new DashboardError('当前会话仍在运行，请先停止当前回复后再回退', 409, 'session_busy')
        }
        if (error instanceof DashboardError && error.code === 'invalid_params') {
          const detailText = `${error.message} ${error.meta?.detail ?? ''}`
          if (/compacted|summary|压缩/i.test(detailText)) {
            throw new DashboardError('该消息已被上下文压缩归档，无法回退到此位置', 400, 'rewind-compacted')
          }
          throw new DashboardError('目标用户消息已不在当前活跃历史中，无法回退', 400, 'invalid_params')
        }
        const isConflict = error instanceof DashboardError &&
          (error.code === 'revision_conflict' || error.code === 'stale_generation')
        if (!isConflict || attempt > 0) throw error
        if (error.meta?.revision !== undefined && error.meta?.executionGeneration !== undefined) {
          fence = {
            expected_revision: error.meta.revision,
            expected_generation: error.meta.executionGeneration
          }
        } else {
          const refreshed = await readFence(link)
          if (!refreshed) throw error
          fence = refreshed
        }
      }
    }
    throw new DashboardError('会话状态刚刚变化，请刷新后重试回退', 409, 'revision_conflict')
  })
  assertSessionGateway(id, revision)

  if (!matchesSessionMutationReceipt(result, {
    operation: 'rewind', source: 'gateway', sessionId, targetMessageId, requestId, profile: scope.profile
  })) {
    throw new DashboardError(REWIND_UNCONFIRMED, 409, 'rewind-unconfirmed')
  }
  cleanupDeletedSessionCaches(id, [sessionId])

  const targetObj = obj(result.target_message)
  const rawContent = targetObj.content
  const targetText = typeof rawContent === 'string'
    ? rawContent
    : Array.isArray(rawContent)
      ? contentToText(rawContent)
      : undefined
  const nextRevision = count(result.revision)
  const nextGeneration = count(result.execution_generation)
  const rawHead = result.new_head_id
  const newHeadId = rawHead === null ? null : count(rawHead)

  return {
    sessionId,
    rewoundCount: count(result.rewound_count) ?? 0,
    targetMessageId,
    ...(targetText !== undefined ? { targetText } : {}),
    ...(nextRevision !== undefined ? { revision: nextRevision } : {}),
    ...(nextGeneration !== undefined ? { executionGeneration: nextGeneration } : {}),
    ...(newHeadId !== undefined ? { newHeadId } : {})
  }
}

export function validateWorkspaceCwd(rawCwd: unknown): string {
  if (typeof rawCwd !== 'string') throw new DashboardError('工作目录路径无效', 400)
  const trimmed = rawCwd.trim()
  if (!trimmed || trimmed.length > 1024 || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new DashboardError('工作目录路径无效', 400)
  }
  const isAbsoluteLike = trimmed.startsWith('/') || trimmed === '~' || trimmed.startsWith('~/') || /^[a-zA-Z]:[\\/]/.test(trimmed)
  if (!isAbsoluteLike) {
    throw new DashboardError('工作目录须使用绝对路径（如 /path/to/dir 或 ~/project）', 400)
  }
  const segments = trimmed.split(/[\\/]+/)
  if (segments.includes('..')) {
    throw new DashboardError('工作目录路径不能包含上级目录跳转（..）', 400)
  }
  return trimmed
}

export async function setSessionWorkspace(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'setSessionWorkspace' }>
): Promise<HermesSetSessionWorkspaceResult> {
  const sessionId = shortId(req.sessionId)
  if (sessionId.startsWith('draft_')) {
    throw new DashboardError('请先发送消息创建会话后再切换工作目录', 400)
  }
  const cwd = validateWorkspaceCwd(req.cwd)
  if (active.has(id) || manualCompressions.has(id)) {
    throw new DashboardError('当前会话仍在运行，请等本轮结束后再切换工作目录', 409, 'session_busy')
  }
  const scope = options(id)
  const revision = getHermesAccountRevision(id)
  const requestId = (typeof req.requestId === 'string' && req.requestId.trim()) ? req.requestId.trim() : randomUUID()

  const readFence = async (
    link: Parameters<Parameters<typeof withStatusSocket>[1]>[0]
  ): Promise<{ expected_revision: number; expected_generation: number } | undefined> => {
    const snapshot = await sessionMutationSnapshot(id, sessionId, revision)
    if (snapshot) {
      if (!snapshot.exists) throw new DashboardError('此会话已不存在，请刷新会话列表', 404)
      return {
        expected_revision: snapshot.expected_revision,
        expected_generation: snapshot.expected_generation
      }
    }
    try {
      return await withMountedStatusSession(link, scope, sessionId, mounted => {
        assertSessionGateway(id, revision)
        const expected_revision = count(mounted.revision)
        const expected_generation = count(mounted.execution_generation)
        if (expected_revision !== undefined && expected_generation !== undefined) {
          return { expected_revision, expected_generation }
        }
        return undefined
      }, undefined, 8_000)
    } catch (error) {
      if (!isUnsupportedRpcError(error)) throw error
    }
    return undefined
  }

  const result = await withStatusSocket(id, async (link) => {
    let fence = await readFence(link)
    if (!fence) {
      throw new DashboardError('当前 Hermes 网关版本不支持切换会话工作目录', 501, 'workspace-unsupported')
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      assertSessionGateway(id, revision)
      try {
        return await link.call('session.mutate', {
          ...scope,
          session_id: sessionId,
          request_id: requestId,
          expected_revision: fence.expected_revision,
          expected_generation: fence.expected_generation,
          operation: 'workspace',
          payload: { cwd }
        })
      } catch (error) {
        if (isUnsupportedRpcError(error) || (error instanceof DashboardError && error.code === 'unsupported_control')) {
          throw new DashboardError('当前 Hermes 网关版本不支持切换会话工作目录', 501, 'workspace-unsupported')
        }
        if (error instanceof DashboardError && (error.code === 'session_busy' || error.code === 'session-busy')) {
          throw new DashboardError('当前会话仍在运行，请等本轮结束后再切换工作目录', 409, 'session_busy')
        }
        if (error instanceof DashboardError && error.code === 'invalid_params') {
          throw new DashboardError('目标工作目录不存在或网关无法访问该路径', 400, 'invalid_params')
        }
        const isConflict = error instanceof DashboardError &&
          (error.code === 'revision_conflict' || error.code === 'stale_generation')
        if (!isConflict || attempt > 0) throw error
        if (error.meta?.revision !== undefined && error.meta?.executionGeneration !== undefined) {
          fence = {
            expected_revision: error.meta.revision,
            expected_generation: error.meta.executionGeneration
          }
        } else {
          const refreshed = await readFence(link)
          if (!refreshed) throw error
          fence = refreshed
        }
      }
    }
    throw new DashboardError('会话状态刚刚变化，请重试切换工作目录', 409, 'revision_conflict')
  })
  assertSessionGateway(id, revision)

  if (!matchesSessionMutationReceipt(result, { operation: 'workspace', sessionId, profile: scope.profile, requestId })) {
    throw new DashboardError('网关未确认切换工作目录，请刷新会话后再试', 409)
  }
  const resolvedCwd = str(result.cwd) || str(obj(result.policy).cwd) || cwd
  const nextRevision = count(result.revision)
  const nextGeneration = count(result.execution_generation)
  return {
    sessionId: str(result.session_id) || sessionId,
    cwd: resolvedCwd,
    ...(nextRevision !== undefined ? { revision: nextRevision } : {}),
    ...(nextGeneration !== undefined ? { executionGeneration: nextGeneration } : {})
  }
}

export async function countEmptySessions(id: string): Promise<HermesEmptySessionsCountResult> {
  try {
    const data = await onDashboard(id, (base, token) =>
      dashboardGet(base, token, `/api/sessions/empty/count?${profileQuery(id)}`)
    )
    return {
      supported: true,
      count: num(data.count)
    }
  } catch (error) {
    if (isUnsupportedRpcError(error, false)) {
      return { supported: false, count: 0 }
    }
    throw error
  }
}

export async function deleteEmptySessions(id: string): Promise<HermesEmptySessionsDeleteResult> {
  try {
    const data = await onDashboard(id, (base, token) =>
      dashboardRequest(base, token, `/api/sessions/empty?${profileQuery(id)}`, 'DELETE')
    )
    return {
      supported: true,
      ok: data.ok !== false && data.success !== false,
      deleted: num(data.deleted)
    }
  } catch (error) {
    if (isUnsupportedRpcError(error, false)) {
      return { supported: false, ok: false, deleted: 0 }
    }
    throw error
  }
}

export async function bulkDeleteSessions(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'bulkDeleteSessions' }>
): Promise<HermesBulkDeleteSessionsResult> {
  const revision = getHermesAccountRevision(id)
  const assertBinding = () => assertSessionGateway(id, revision)
  const validIds = new Set(req.ids.map(shortId))
  const draftIds: string[] = []
  const remoteIds: string[] = []
  for (const sid of validIds) {
    if (sid.startsWith('draft_')) draftIds.push(sid)
    else remoteIds.push(sid)
  }

  const accountDrafts = drafts.get(id)
  const deleteSelectedDrafts = () => draftIds.filter(sid => accountDrafts?.delete(sid))
  if (remoteIds.length === 0) {
    assertBinding()
    const deletedIds = deleteSelectedDrafts()
    return { supported: true, ok: true, deleted: deletedIds.length, deletedIds, skippedActive: [] }
  }

  const profile = options(id).profile
  let data: JsonRecord
  try {
    data = await onDashboard(
      id,
      (base, token) => {
        assertBinding()
        return dashboardRequest(base, token, '/api/sessions/bulk-delete', 'POST', {
          ids: remoteIds,
          ...(profile ? { profile } : {})
        })
      },
      undefined,
      assertBinding
    )
  } catch (error) {
    if (isUnsupportedRpcError(error, false)) {
      return { supported: false, ok: false, deleted: 0, skippedActive: [] }
    }
    throw error
  }
  assertBinding()

  const skippedActive = arr(data.skipped_active).map(String)
  if (data.ok === false || data.success === false) return { supported: true, ok: false, deleted: 0, skippedActive }
  const skippedSet = new Set(skippedActive)
  const eligible = remoteIds.filter(sid => !skippedSet.has(sid))
  const deletedRemoteCount = data.deleted
  if (typeof deletedRemoteCount !== 'number' || !Number.isSafeInteger(deletedRemoteCount) ||
      deletedRemoteCount < 0 || deletedRemoteCount > eligible.length) {
    throw new DashboardError('网关返回的批量删除数量无效，请刷新会话列表', 502)
  }
  // A partial count alone cannot identify the removed sessions.
  const reportedIds = Array.isArray(data.deleted_ids) ? new Set(data.deleted_ids) : undefined
  const confirmedIds = reportedIds
    ? eligible.filter(sid => reportedIds.has(sid))
    : deletedRemoteCount === eligible.length ? eligible : []
  if (data.deleted_ids !== undefined && (!reportedIds || reportedIds.size !== deletedRemoteCount || confirmedIds.length !== deletedRemoteCount)) {
    throw new DashboardError('网关返回的已删除会话与数量不一致，请刷新会话列表', 502)
  }
  cleanupDeletedSessionCaches(id, confirmedIds)
  const deletedDraftIds = deleteSelectedDrafts()
  return {
    supported: true,
    ok: true,
    deleted: deletedRemoteCount + deletedDraftIds.length,
    deletedIds: [...confirmedIds, ...deletedDraftIds],
    skippedActive
  }
}
