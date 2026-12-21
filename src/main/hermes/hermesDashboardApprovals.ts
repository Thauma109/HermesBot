import { randomUUID } from 'node:crypto'
import { sameHermesApprovalScope } from '@shared/hermesApprovals'
import {
  isSafeRecordKey,
  type HermesApprovalScope,
  type HermesApprovalView,
  type HermesClarifyQuestion,
  type HermesClarifyView,
  type HermesPendingApprovals,
  type HermesRpcRequest
} from '@shared/ipc'
import { mapApprovalDecisionToHermesChoice, mapHermesChoicesToDecisions } from './hermesClient'
import { DashboardError, DashboardSocket, sanitizeErrorDetail, type JsonRecord } from './hermesDashboard'
import {
  acquireClarifyLock,
  active,
  arr,
  clearLiveApproval,
  clearLiveClarify,
  count,
  isUnsupportedRpcError,
  listLiveClarifies,
  liveApprovalRun,
  matchesLiveApprovalScope,
  obj,
  options,
  registerDashboardCleanupHook,
  releaseClarifyLock,
  restoredApprovals,
  shortId,
  str,
  watchDashboardBinding,
  withMountedStatusSession,
  withStatusSocket,
  type Active,
  type RestoredApprovalScope
} from './hermesDashboardCore'
import { credentialOwner, getHermesAccountRevision } from './hermesStore'

export async function reconcileLiveApprovals(id: string, run: Active) {
  if (!run.runtime || !run.approvalQueueIds.size) return
  const expected = [...run.approvalQueueIds]
  try {
    const { pending } = await withStatusSocket(id, link => readGatewayApprovals(link, approvalTarget(id, run.runtime!)))
    if (active.get(id) !== run) return
    const ids = new Set(pending.map(approval => approval.id))
    let changed = false
    for (const [frameId, requestId] of expected) {
      if (run.approvalQueueIds.get(frameId) === requestId && !ids.has(requestId)) {
        changed = clearLiveApproval(run, frameId) || changed
      }
    }
    if (changed) run.emit?.()
  } catch {
    // Use the live copy until the gateway confirms which requests are pending.
  }
}

type ApprovalTarget = ReturnType<typeof approvalTarget>
function restoredApprovalKey(id: string, scope: HermesApprovalScope) {
  return JSON.stringify([id, scope.botId, scope.sessionId, scope.sessionKey])
}

function approvalTarget(id: string, sessionId: string) {
  return { ...options(id), session_id: shortId(sessionId) }
}

function editApprovalSummary(editRaw: unknown): string {
  const edit = obj(editRaw)
  if (!Object.keys(edit).length) return ''
  const clean = (value: string) => value.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
  const toolName = clean(str(edit.tool_name || edit.toolName))
  const paths = arr(edit.paths).map(v => clean(str(v))).filter(Boolean)
  const singlePath = clean(str(edit.path || edit.file || edit.file_path))
  const targetPaths = paths.length ? paths : (singlePath ? [singlePath] : [])
  const pathLabel = targetPaths.length > 3
    ? `${targetPaths.slice(0, 3).join(', ')} 等 ${targetPaths.length} 个文件`
    : targetPaths.join(', ')
  const action = clean(str(edit.action || edit.operation))
  let summary = ''
  if (toolName && pathLabel) summary = `${toolName}: ${pathLabel}`
  else if (pathLabel) summary = `编辑文件: ${pathLabel}`
  else if (toolName) summary = `编辑操作: ${toolName}`
  else if (action) summary = `编辑操作: ${action}`
  else summary = '编辑文件更改'
  return summary.slice(0, 500)
}

function extraApprovalDetails(row: JsonRecord): string[] {
  const description = str(row.description).trim()
  const hasEdit = row.edit !== null && typeof row.edit === 'object' && !Array.isArray(row.edit)
  const subject = row.kind === 'access'
    ? str(row.path)
    : row.kind === 'network'
      ? str(row.host)
      : hasEdit && !str(row.command).trim()
        ? editApprovalSummary(row.edit)
        : str(row.command)
  return [...new Set([description, subject.trim()].filter(Boolean))].map(value => value.slice(0, 1000))
}

export function gatewayApproval(row: JsonRecord, id: string, restored: boolean): HermesApprovalView | undefined {
  const hasEdit = row.edit !== null && typeof row.edit === 'object' && !Array.isArray(row.edit)
  const rawKind = str(row.kind)
  const effectiveKind = rawKind === 'approval' ? str(row.approval_kind) : rawKind
  const kind = effectiveKind === 'access' || effectiveKind === 'network' || effectiveKind === 'edit'
    ? effectiveKind
    : (hasEdit && (!str(row.command).trim() || rawKind === 'approval')
        ? 'edit'
        : effectiveKind
          ? effectiveKind
          : (str(row.path).trim() ? 'access' : str(row.host).trim() ? 'network' : 'command'))
  const subject = kind === 'access'
    ? str(row.path)
    : kind === 'network'
      ? str(row.host)
      : kind === 'edit'
        ? (editApprovalSummary(row.edit) || str(row.command) || str(row.description))
        : kind === 'command'
          ? str(row.command)
          : ''
  if (!id || !subject.trim()) return
  const legacy = restored && kind === 'command'
    ? ['once', ...(row.smart_denied !== true && row.allow_session === true
        ? ['session', ...(row.allow_permanent === true ? ['always'] : [])] : []), 'deny']
    : kind === 'edit'
      ? ['once', 'deny']
      : ['deny']
  const allowed = kind === 'command'
    ? ['once', 'session', 'always', 'deny']
    : kind === 'edit'
      ? ['once', 'session', 'deny']
      : ['once', 'always', 'deny']
  const offered = (row.choices == null ? legacy : arr(row.choices)).filter(choice => allowed.includes(str(choice)))
  if (!offered.length) return
  const title = str(row.description) || (
    kind === 'access'
      ? 'Hermes 文件夹访问审批'
      : kind === 'network'
        ? 'Hermes 网络访问审批'
        : kind === 'edit'
          ? 'Hermes 文件编辑审批'
          : 'Hermes 命令审批'
  )
  const accessMode = kind === 'access' && (row.access === 'read_write' || row.access === 'read')
    ? (row.access === 'read_write' ? '读取和写入' : '只读') : undefined
  return {
    id,
    status: 'pending',
    title,
    ...(kind === 'edit' ? { approvalType: 'edit' } : {}),
    detail: [subject, accessMode, str(row.risk)].filter(Boolean).join('\n'),
    decisionOptions: mapHermesChoicesToDecisions(offered)
  }
}

async function readGatewayApprovals(link: DashboardSocket, target: ApprovalTarget) {
  const reply = await link.call('approval.pending', target, 8_000)
  if (!Array.isArray(reply.approvals)) throw new DashboardError('Hermes 返回的审批列表格式无效', 502)
  const rows = reply.approvals.map(obj)
  const pending: HermesApprovalView[] = rows.flatMap(row => {
    const approval = gatewayApproval(row, str(row.request_id), true)
    return approval ? [approval] : []
  })
  const visibleIds = new Set(pending.map(approval => approval.id))
  const droppedRows = rows.filter(row => !visibleIds.has(str(row.request_id)))
  const waitingActions = droppedRows.slice(0, 8).flatMap(extraApprovalDetails)
  return { pending, waitingActions, droppedRows }
}

async function waitingAddress(link: DashboardSocket, id: string, sessionId: string) {
  const listing = await link.call('session.active_list', options(id), 8_000)
  if (!Array.isArray(listing.sessions)) throw new DashboardError('Hermes 返回的会话运行状态格式无效', 502)
  const row = listing.sessions.map(obj).find(row => (str(row.session_key) || str(row.id)) === sessionId && row.status === 'waiting')
  const runtime = str(row?.id)
  return { waiting: Boolean(row), runtime: runtime && runtime !== sessionId ? shortId(runtime) : undefined }
}

const MAX_CLARIFY_QUESTIONS = 16
const MAX_CLARIFY_CHOICES = 32
const MAX_CLARIFY_QUESTION_LENGTH = 4000
const MAX_CLARIFY_CHOICE_LENGTH = 8000
const MAX_CLARIFY_QID_LENGTH = 256
const RESTORED_CLARIFY_TTL_MS = 10 * 60_000

export const restoredClarifyBindings = new Map<string, {
  accountId: string
  owner: string
  clarifyId: string
  sessionId: string
  runtime?: string
  canonicalPrompt?: boolean
  executionGeneration?: number
  firstQid?: string
  questionKey?: string
  revision: symbol
  ownerRevision: symbol
  expiresAt: number
}>()

function cleanupRestoredClarifies(id: string, owner?: string): void {
  if (id === '*') {
    restoredClarifyBindings.clear()
    return
  }
  for (const [entryKey, entry] of restoredClarifyBindings) {
    if (entry.accountId === id || entry.owner === id || (owner && entry.owner === owner)) {
      restoredClarifyBindings.delete(entryKey)
    }
  }
}

if (typeof registerDashboardCleanupHook === 'function') {
  registerDashboardCleanupHook(cleanupRestoredClarifies)
}

function restoredClarifyKey(accountId: string, clarifyId: string): string {
  return JSON.stringify([accountId, clarifyId])
}

function normalizeClarifyAnswers(raw: unknown): Record<string, string | string[] | null> | null | undefined {
  if (raw === undefined) return undefined
  if (raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string | string[] | null> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!isSafeRecordKey(key) || key.length > MAX_CLARIFY_QID_LENGTH) continue
    if (value === null || typeof value === 'string') {
      out[key] = value
    } else if (Array.isArray(value)) {
      out[key] = value.filter((item): item is string => typeof item === 'string')
    }
  }
  return out
}

function sanitizeClarifyChoices(raw: unknown): string[] | null | undefined {
  if (raw === null) return null
  if (!Array.isArray(raw)) return undefined
  return raw
    .filter((c): c is string => typeof c === 'string')
    .slice(0, MAX_CLARIFY_CHOICES)
    .map(c => c.slice(0, MAX_CLARIFY_CHOICE_LENGTH))
}

function resolveClarifyQid(entry: JsonRecord, fallbackQid: string): string | undefined {
  if (typeof entry.qid === 'string' && entry.qid.trim()) {
    const qid = entry.qid.trim()
    return isSafeRecordKey(qid) && qid.length <= MAX_CLARIFY_QID_LENGTH ? qid : undefined
  }
  if (typeof entry.id === 'string' && entry.id.trim()) {
    const qid = entry.id.trim()
    return isSafeRecordKey(qid) && qid.length <= MAX_CLARIFY_QID_LENGTH ? qid : undefined
  }
  return isSafeRecordKey(fallbackQid) && fallbackQid.length <= MAX_CLARIFY_QID_LENGTH ? fallbackQid : undefined
}

function normalizeClarifyQuestionEntry(entry: JsonRecord, fallbackQid: string): HermesClarifyQuestion | undefined {
  const question = str(entry.question).trim().slice(0, MAX_CLARIFY_QUESTION_LENGTH)
  if (!question) return undefined
  const qid = resolveClarifyQid(entry, fallbackQid)
  if (!qid) return undefined
  const choices = sanitizeClarifyChoices(entry.choices)
  const choicesOffered = sanitizeClarifyChoices(entry.choices_offered ?? entry.choicesOffered)
  const rawMulti = entry.multi_select ?? entry.multiSelect
  const multiSelect = typeof rawMulti === 'boolean' ? rawMulti : undefined
  return {
    qid,
    question,
    ...(choices !== undefined ? { choices } : {}),
    ...(choicesOffered !== undefined ? { choicesOffered } : {}),
    ...(multiSelect !== undefined ? { multiSelect } : {})
  }
}

export function normalizeGatewayClarify(
  row: JsonRecord,
  params: JsonRecord,
  sessionId: string,
  source: 'live' | 'restored'
): HermesClarifyView | undefined {
  const clarifyId = str(row.id) || str(params.prompt_id) || str(params.request_id) || str(params.id)
  if (!clarifyId) return undefined
  let questions = arr(params.questions).slice(0, MAX_CLARIFY_QUESTIONS).flatMap((entry, index) => {
    const normalized = normalizeClarifyQuestionEntry(obj(entry), `q${index + 1}`)
    return normalized ? [normalized] : []
  })
  if (questions.length === 0) {
    const single = normalizeClarifyQuestionEntry(params, 'q1')
    if (single) questions = [single]
  }
  if (questions.length === 0) return undefined
  const answers = normalizeClarifyAnswers(params.answers)
  const owner = typeof params.owner === 'string' ? params.owner : params.owner === null ? null : undefined
  return {
    id: clarifyId,
    sessionId,
    questions,
    ...(answers !== undefined ? { answers } : {}),
    ...(owner !== undefined ? { owner } : {}),
    source
  }
}

function mergeClarifies(live: HermesClarifyView[], restored: HermesClarifyView[]): HermesClarifyView[] {
  if (!live.length) return restored
  if (!restored.length) return live
  const seen = new Set(live.map(item => item.id))
  return [...live, ...restored.filter(item => !seen.has(item.id))]
}

async function readOtherWaitingActions(
  link: DashboardSocket,
  target: ApprovalTarget,
  scopeSessionId?: string
): Promise<{
  clarifies: HermesClarifyView[]
  waitingActions: string[]
  canonicalClarifyMeta: Map<string, { executionGeneration?: number }>
  snapshotRequired: boolean
}> {
  try {
    const replay = await link.call('session.events.since', { ...target, last_seen: 0 }, 8_000)
    const clarifies: HermesClarifyView[] = []
    const waitingActions: string[] = []
    const canonicalClarifyMeta = new Map<string, { executionGeneration?: number }>()
    const seenClarifyIds = new Set<string>()
    for (const raw of arr(replay.open_requests).slice(0, 16)) {
      const row = obj(raw)
      const { method, params: payload } = row
      const params = obj(payload)
      if (params.session_id !== target.session_id) continue
      if (method === 'clarify') {
        const clarify = normalizeGatewayClarify(row, params, scopeSessionId || str(params.session_id), 'restored')
        if (clarify) {
          clarifies.push(clarify)
          seenClarifyIds.add(clarify.id)
        } else if (waitingActions.length < 8) {
          waitingActions.push(
            ...[str(params.question), ...arr(params.questions).map(question => str(obj(question).question))]
              .map(question => question.trim().slice(0, 1000))
              .filter(Boolean)
          )
        }
        continue
      }
      if (waitingActions.length >= 8) continue
      if (method === 'sudo') waitingActions.push('网关正在等待系统授权。')
      else if (method === 'secret' || method === 'vault.unlock_prompt') waitingActions.push('网关正在等待凭据输入。')
      else if (method === 'approval') {
        const details = extraApprovalDetails(params)
        waitingActions.push(...(details.length ? details : ['网关正在等待权限审批。']))
      }
    }
    const openCanonicalClarifies = new Map<string, { clarify: HermesClarifyView; executionGeneration?: number }>()
    for (const rawEvent of arr(replay.events)) {
      const ev = obj(rawEvent)
      const evType = str(ev.type)
      if (evType !== 'clarify.request' && evType !== 'clarify.settled') continue
      if (ev.session_id !== undefined && str(ev.session_id) !== target.session_id) continue
      const evPayload = obj(ev.payload)
      const promptId = str(evPayload.prompt_id)
      if (!promptId) continue
      if (evType === 'clarify.settled') {
        openCanonicalClarifies.delete(promptId)
        continue
      }
      if (evPayload.kind !== undefined && evPayload.kind !== 'clarify') continue
      const clarify = normalizeGatewayClarify({ id: promptId }, evPayload, scopeSessionId || target.session_id, 'restored')
      if (clarify) {
        const executionGeneration = count(evPayload.execution_generation) ?? count(ev.execution_generation)
        openCanonicalClarifies.set(promptId, { clarify, executionGeneration })
      }
    }
    for (const [promptId, entry] of openCanonicalClarifies) {
      if (seenClarifyIds.has(promptId) || clarifies.length >= 16) continue
      clarifies.push(entry.clarify)
      seenClarifyIds.add(promptId)
      canonicalClarifyMeta.set(promptId, { executionGeneration: entry.executionGeneration })
    }
    return {
      clarifies,
      waitingActions: waitingActions.slice(0, 8),
      canonicalClarifyMeta,
      snapshotRequired: replay.snapshot_required === true
    }
  } catch (error) {
    if (isUnsupportedRpcError(error) || isMissingApprovalSession(error)) {
      return { clarifies: [], waitingActions: [], canonicalClarifyMeta: new Map(), snapshotRequired: false }
    }
    throw error
  }
}

async function readMountedCanonicalPrompts(
  link: DashboardSocket,
  targetScope: JsonRecord,
  sessionId: string,
  scopeSessionId?: string
): Promise<{
  pending: HermesApprovalView[]
  clarifies: HermesClarifyView[]
  canonicalClarifyMeta: Map<string, { executionGeneration?: number }>
}> {
  try {
    return await withMountedStatusSession(link, targetScope, sessionId, mounted => {
      const pending: HermesApprovalView[] = []
      const clarifies: HermesClarifyView[] = []
      const canonicalClarifyMeta = new Map<string, { executionGeneration?: number }>()
      const generation = count(mounted.execution_generation)
      const seenApprovalIds = new Set<string>()
      const seenClarifyIds = new Set<string>()
      for (const rawPrompt of arr(mounted.prompts)) {
        const prompt = obj(rawPrompt)
        const promptId = str(prompt.prompt_id)
        if (!promptId) continue
        const promptGen = count(prompt.execution_generation) ?? generation
        if (prompt.kind === 'approval') {
          if (seenApprovalIds.has(promptId)) continue
          const approval = gatewayApproval(prompt, promptId, true)
          if (approval) {
            pending.push(approval)
            seenApprovalIds.add(promptId)
          }
        } else if (prompt.kind === 'clarify') {
          if (seenClarifyIds.has(promptId) || clarifies.length >= 16) continue
          const clarify = normalizeGatewayClarify({ id: promptId }, prompt, scopeSessionId || sessionId, 'restored')
          if (clarify) {
            clarifies.push(clarify)
            seenClarifyIds.add(promptId)
            canonicalClarifyMeta.set(promptId, { executionGeneration: promptGen })
          }
        }
      }
      return { pending, clarifies, canonicalClarifyMeta }
    }, undefined, 8_000)
  } catch (error) {
    if (isUnsupportedRpcError(error) || isMissingApprovalSession(error)) {
      return { pending: [], clarifies: [], canonicalClarifyMeta: new Map() }
    }
    throw error
  }
}

function isMissingApprovalSession(error: unknown) {
  return error instanceof DashboardError && (error.status === 404 || error.status === 4001 &&
    (!error.code || error.code === 'not_found'))
}

function currentRestoredApprovals(id: string, binding: RestoredApprovalScope) {
  return binding.expiresAt > Date.now() && binding.revision === getHermesAccountRevision(id) &&
    binding.ownerRevision === getHermesAccountRevision(credentialOwner(id))
}

export async function listRestoredApprovals(id: string, scope: HermesApprovalScope): Promise<HermesPendingApprovals> {
  const initialLocal = liveApprovalRun(id, scope)
  const initialLiveClarifies = listLiveClarifies(initialLocal)
  if (!scope.botId || !scope.sessionId || scope.sessionId.startsWith('draft_')) {
    return initialLiveClarifies.length
      ? { ...(initialLocal?.requestId ? { requestId: initialLocal.requestId } : {}), pending: [], clarifies: initialLiveClarifies }
      : { pending: [] }
  }
  const revision = getHermesAccountRevision(id)
  const owner = credentialOwner(id)
  const ownerRevision = getHermesAccountRevision(owner)
  const target = approvalTarget(id, scope.sessionId)
  const key = restoredApprovalKey(id, scope)
  const readRestored = async (link: DashboardSocket): Promise<{
    pending: HermesApprovalView[]
    runtime?: string
    clarifies?: HermesClarifyView[]
    canonicalClarifyMeta?: Map<string, { executionGeneration?: number }>
    waitingActions?: string[]
    approvalsUnsupported?: boolean
  }> => {
    let approvalsUnsupported = false
    const read = async (address: ApprovalTarget) => {
      try { return await readGatewayApprovals(link, address) }
      catch (error) {
        if (isUnsupportedRpcError(error)) approvalsUnsupported = true
        else if (!isMissingApprovalSession(error)) throw error
        return { pending: [] as HermesApprovalView[], waitingActions: [] as string[], droppedRows: [] as JsonRecord[] }
      }
    }
    const withWaitingReplay = async (
      address: ApprovalTarget,
      approvals: { pending: HermesApprovalView[]; waitingActions: string[]; droppedRows: JsonRecord[] },
      waiting: boolean,
      runtime?: string
    ) => {
      let replayError: unknown
      const other = await readOtherWaitingActions(link, address, scope.sessionId).catch((error: unknown) => {
        replayError = error
        return undefined
      })
      const baseClarifies = other?.clarifies ?? []
      const baseClarifyMeta = new Map(other?.canonicalClarifyMeta ?? [])
      const needsMountedPrompts =
        other?.snapshotRequired === true ||
        approvals.droppedRows.length > 0 ||
        (waiting && !runtime && !approvals.pending.length && !baseClarifies.length)

      if (!needsMountedPrompts) {
        if (replayError && !approvals.pending.length && !approvals.waitingActions.length) {
          throw replayError
        }
        return {
          pending: approvals.pending,
          ...(baseClarifies.length ? { clarifies: baseClarifies } : {}),
          ...(baseClarifyMeta.size ? { canonicalClarifyMeta: baseClarifyMeta } : {}),
          ...(approvals.waitingActions.length
            ? { waitingActions: approvals.waitingActions }
            : other?.waitingActions.length
              ? { waitingActions: other.waitingActions }
              : {})
        }
      }

      let mountedError: unknown
      const mounted = await readMountedCanonicalPrompts(link, options(id), address.session_id, scope.sessionId)
        .catch((error: unknown) => {
          mountedError = error
          return {
            pending: [] as HermesApprovalView[],
            clarifies: [] as HermesClarifyView[],
            canonicalClarifyMeta: new Map<string, { executionGeneration?: number }>()
          }
        })

      const seenPendingIds = new Set(approvals.pending.map(item => item.id))
      const mergedPending = [...approvals.pending]
      for (const item of mounted.pending) {
        if (!seenPendingIds.has(item.id)) {
          mergedPending.push(item)
          seenPendingIds.add(item.id)
        }
      }

      const seenClarifyIds = new Set(baseClarifies.map(item => item.id))
      const mergedClarifies = [...baseClarifies]
      for (const item of mounted.clarifies) {
        if (!seenClarifyIds.has(item.id) && mergedClarifies.length < 16) {
          mergedClarifies.push(item)
          seenClarifyIds.add(item.id)
        }
      }
      for (const [clarifyId, meta] of mounted.canonicalClarifyMeta) {
        if (!baseClarifyMeta.has(clarifyId) || baseClarifyMeta.get(clarifyId)?.executionGeneration === undefined) {
          baseClarifyMeta.set(clarifyId, meta)
        }
      }

      const remainingDroppedActions = approvals.droppedRows.length
        ? approvals.droppedRows.filter(row => !seenPendingIds.has(str(row.request_id))).slice(0, 8).flatMap(extraApprovalDetails)
        : approvals.waitingActions
      const mergedWaitingActions = remainingDroppedActions.length
        ? remainingDroppedActions
        : (other?.waitingActions ?? [])

      if (!mergedPending.length && !mergedClarifies.length && !mergedWaitingActions.length) {
        if (replayError) throw replayError
        if (mountedError) throw mountedError
      }

      return {
        pending: mergedPending,
        ...(mergedClarifies.length ? { clarifies: mergedClarifies } : {}),
        ...(baseClarifyMeta.size ? { canonicalClarifyMeta: baseClarifyMeta } : {}),
        ...(mergedWaitingActions.length ? { waitingActions: mergedWaitingActions } : {})
      }
    }
    const direct = await read(target)
    if (direct.pending.length || direct.waitingActions.length || direct.droppedRows.length) {
      return withWaitingReplay(target, direct, false)
    }
    const { waiting, runtime } = await waitingAddress(link, id, target.session_id).catch((error: unknown) => {
      if (!isUnsupportedRpcError(error)) throw error
      return { waiting: true, runtime: undefined }
    })
    const address = runtime ? { ...target, session_id: runtime } : target
    const restored = runtime ? await read(address) : direct
    if (!waiting && !restored.pending.length && !restored.waitingActions.length && !restored.droppedRows.length && !initialLiveClarifies.length) {
      return { pending: restored.pending, runtime, approvalsUnsupported }
    }
    return { ...await withWaitingReplay(address, restored, waiting, runtime), runtime, approvalsUnsupported }
  }
  const { pending, runtime, clarifies: restoredClarifies, canonicalClarifyMeta, waitingActions, approvalsUnsupported } = await withStatusSocket(id, readRestored)
  if (
    getHermesAccountRevision(id) !== revision ||
    credentialOwner(id) !== owner ||
    getHermesAccountRevision(owner) !== ownerRevision
  ) {
    throw new DashboardError('Hermes 连接已更改，请刷新')
  }
  const now = Date.now()
  for (const [entryKey, entry] of restoredClarifyBindings) {
    if (entry.expiresAt <= now) restoredClarifyBindings.delete(entryKey)
  }
  if (restoredClarifies?.length) {
    for (const clarify of restoredClarifies) {
      const meta = canonicalClarifyMeta?.get(clarify.id)
      restoredClarifyBindings.set(restoredClarifyKey(id, clarify.id), {
        accountId: id,
        owner,
        clarifyId: clarify.id,
        questionKey: JSON.stringify(clarify.questions),
        sessionId: scope.sessionId,
        runtime,
        ...(meta ? { canonicalPrompt: true, executionGeneration: meta.executionGeneration } : {}),
        ...(clarify.questions[0]?.qid ? { firstQid: clarify.questions[0].qid } : {}),
        revision,
        ownerRevision,
        expiresAt: now + RESTORED_CLARIFY_TTL_MS
      })
    }
  }
  const binding = restoredApprovals.get(key)
  const local = liveApprovalRun(id, scope)
  const clarifies = mergeClarifies(listLiveClarifies(local), restoredClarifies ?? [])
  if (!pending.length) {
    restoredApprovals.delete(key)
    return {
      ...(local?.requestId && clarifies.length ? { requestId: local.requestId } : {}),
      pending,
      ...(clarifies.length ? { clarifies } : {}),
      ...(waitingActions?.length ? { waitingActions } : {}),
      ...(approvalsUnsupported ? { approvalsUnsupported } : {})
    }
  }
  if (local?.pending.size) {
    return {
      requestId: local.requestId,
      pending: [...local.pending.values()],
      ...(clarifies.length ? { clarifies } : {})
    }
  }
  const same = binding && binding.runtime === runtime && sameHermesApprovalScope(scope, binding.scope) && currentRestoredApprovals(id, binding)
  const next = { accountId: id, owner, requestId: same ? binding.requestId : randomUUID(), scope, runtime, revision, ownerRevision,
    expiresAt: Date.now() + 60_000 }
  if (!currentRestoredApprovals(id, next)) throw new DashboardError('Hermes 连接已更改，请刷新')
  for (const [entryKey, entry] of restoredApprovals) {
    if (entry.expiresAt <= Date.now()) restoredApprovals.delete(entryKey)
  }
  restoredApprovals.set(key, next)
  return {
    requestId: next.requestId,
    pending,
    ...(clarifies.length ? { clarifies } : {}),
    ...(waitingActions?.length ? { waitingActions } : {})
  }
}

export async function decideRestoredApproval(id: string, req: Extract<HermesRpcRequest, { op: 'decideApproval' }>) {
  const key = req.scope && restoredApprovalKey(id, req.scope)
  const binding = key && restoredApprovals.get(key)
  const sessionId = req.scope?.sessionId
  if (!sessionId || !binding || binding.requestId !== req.approvalRunId ||
      !sameHermesApprovalScope(req.scope, binding.scope) || !currentRestoredApprovals(id, binding)) {
    throw new DashboardError('此审批已结束或不属于当前会话', 409)
  }
  const target = approvalTarget(id, sessionId)
  const choice = mapApprovalDecisionToHermesChoice(req.decision)
  const isCurrent = () => currentRestoredApprovals(id, binding) &&
    restoredApprovals.get(key!)?.requestId === binding.requestId
  const checkPending = async (link: DashboardSocket, address: ApprovalTarget) => {
    const { pending } = await readGatewayApprovals(link, address)
    if (!isCurrent() || !pending.some(row => row.id === req.approvalId && row.decisionOptions?.includes(req.decision))) {
      throw new DashboardError('此审批已结束或不支持该选择', 409)
    }
  }
  const respondLegacy = async (link: DashboardSocket, address: ApprovalTarget) => {
    if (!isCurrent()) throw new DashboardError('此审批已结束或不属于当前会话', 409)
    const result = await link.call('approval.respond', { ...address, request_id: req.approvalId, choice })
    if (result.resolved !== 1) throw new DashboardError('此审批已结束', 409)
    return { ok: true }
  }
  if (binding.runtime) {
    return withStatusSocket(id, async link => {
      const address = { ...target, session_id: binding.runtime! }
      const [waiting] = await Promise.all([waitingAddress(link, id, sessionId), checkPending(link, address)])
      if (waiting.runtime !== binding.runtime) {
        throw new DashboardError('此审批已结束或不属于当前会话', 409)
      }
      return respondLegacy(link, address)
    })
  }
  return withStatusSocket(id, async link => {
    let precheckSupported = true
    const precheck = await readGatewayApprovals(link, target).catch((error: unknown) => {
      if (isMissingApprovalSession(error)) {
        throw new DashboardError('此审批已结束或不属于当前会话', 409)
      }
      if (isUnsupportedRpcError(error)) {
        precheckSupported = false
        return { pending: [] as HermesApprovalView[], waitingActions: [] as string[], droppedRows: [] as JsonRecord[] }
      }
      throw error
    })
    if (!isCurrent()) {
      throw new DashboardError('此审批已结束或不属于当前会话', 409)
    }
    const matchedPrecheck = precheck.pending.find(row => row.id === req.approvalId)
    const matchedDropped = precheck.droppedRows.find(row => str(row.request_id) === req.approvalId)
    if (precheckSupported) {
      if (!matchedPrecheck && !matchedDropped) {
        throw new DashboardError('此审批已结束或不支持该选择', 409)
      }
      if (matchedPrecheck && !matchedPrecheck.decisionOptions?.includes(req.decision)) {
        throw new DashboardError('此审批已结束或不支持该选择', 409)
      }
      if (matchedDropped && Array.isArray(matchedDropped.choices) && !arr(matchedDropped.choices).includes(choice)) {
        throw new DashboardError('此审批已结束或不支持该选择', 409)
      }
    }
    // Canonical gateways only accept decisions from an attached viewer with the exact execution generation.
    // Edit approvals can be omitted (or lack edit details) in approval.pending, so verify against
    // authoritative mounted.prompts once attached.
    return withMountedStatusSession(link, options(id), target.session_id, async mounted => {
      const generation = mounted.execution_generation
      const runtime = str(mounted.session_id)
      if (!isCurrent()) {
        throw new DashboardError('Hermes 连接已更改，请刷新', 409)
      }
      if (typeof generation === 'number' && Number.isSafeInteger(generation)) {
        const prompt = arr(mounted.prompts).map(obj).find(row => row.kind === 'approval' &&
          row.prompt_id === req.approvalId && row.execution_generation === generation && arr(row.choices).includes(choice))
        if ((runtime !== sessionId && runtime !== target.session_id) || mounted.running !== true || !prompt) {
          throw new DashboardError('此审批已结束或不属于当前会话', 409)
        }
        const result = await link.call('approval.respond', { ...target, execution_generation: generation,
          prompt_id: req.approvalId, choice })
        if (result.status !== 'resolved' || result.prompt_id !== req.approvalId) throw new DashboardError('此审批已结束', 409)
      } else {
        if (!runtime || (str(mounted.stored_session_id) || runtime) !== sessionId) {
          throw new DashboardError('此审批不属于当前会话', 409)
        }
        const address = { ...target, session_id: shortId(runtime) }
        await checkPending(link, address)
        return respondLegacy(link, address)
      }
      return { ok: true }
    }, undefined, 12_000)
  })
}

function serializeClarifyResult(
  outcome: 'submitted' | 'cancelled',
  answers: Record<string, string | string[] | null>
): JsonRecord {
  if (outcome === 'cancelled') {
    return { answers: {}, outcome: 'cancelled' }
  }
  const serialized: Record<string, string | null> = {}
  for (const [key, value] of Object.entries(answers)) {
    serialized[key] = Array.isArray(value) ? JSON.stringify(value) : value
  }
  return { answers: serialized, outcome: 'submitted' }
}

function serializeClarifyAnswer(
  outcome: 'submitted' | 'cancelled',
  answers: Record<string, string | string[] | null>,
  firstQid?: string
): string {
  if (outcome === 'cancelled') return ''
  const raw = firstQid && Object.hasOwn(answers, firstQid)
    ? answers[firstQid]
    : Object.values(answers).find(value => value !== undefined)
  if (raw === null || raw === undefined) return ''
  if (Array.isArray(raw)) return JSON.stringify(raw)
  return String(raw)
}

export async function decideDashboardClarify(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'decideClarify' }>
): Promise<{ ok: true }> {
  if (!acquireClarifyLock(id, req.clarifyId)) {
    throw new DashboardError('该问答正在提交中，请勿重复操作', 409)
  }
  try {
    const payload = serializeClarifyResult(req.outcome, req.answers)
    const run = active.get(id)
    const liveClarify = run && !run.cancelled ? run.clarifies?.get(req.clarifyId) : undefined
    // A new question may reuse this ID while the previous answer is in flight.
    const clearSubmittedLive = () => {
      if (run && liveClarify && active.get(id) === run && run.clarifies?.get(req.clarifyId) === liveClarify) {
        if (clearLiveClarify(run, req.clarifyId)) run.emit?.()
      }
    }
    if (liveClarify && run) {
      if (req.botId && !matchesLiveApprovalScope(run, { botId: req.botId, sessionId: req.sessionId, sessionKey: req.sessionKey })) {
        throw new DashboardError('此问答已结束或不属于当前会话', 409)
      }
      if (!req.botId && req.sessionId && run.storedSessionId !== req.sessionId &&
          run.sourceSessionId !== req.sessionId && run.runtime !== req.sessionId) {
        throw new DashboardError('此问答已结束或不属于当前会话', 409)
      }
      if (run.detailsLoginCurrent?.() === false) {
        throw new DashboardError('Hermes 登录已更改，请刷新', 409)
      }
      const canonicalGeneration = run.clarifyGenerations?.get(req.clarifyId)
      if (canonicalGeneration !== undefined) {
        if (!run.socket?.isOpen || !run.runtime || canonicalGeneration !== run.executionGeneration) {
          throw new DashboardError('此问答已结束或已失效', 409, 'clarify-not-found')
        }
        const answer = serializeClarifyAnswer(req.outcome, req.answers, liveClarify.questions[0]?.qid)
        const result = await run.socket.call('clarify.respond', {
          ...options(id),
          session_id: run.runtime,
          execution_generation: canonicalGeneration,
          prompt_id: req.clarifyId,
          answer
        })
        if (
          result.ok === false ||
          result.success === false ||
          result.answered === false ||
          result.prompt_id !== req.clarifyId ||
          !['resolved', 'already_resolved'].includes(str(result.status))
        ) {
          throw new DashboardError(
            sanitizeErrorDetail(str(result.detail || result.message || result.error)) || '网关未确认问答结果，请重新检查',
            409
          )
        }
        clearSubmittedLive()
        if (result.status === 'already_resolved') {
          throw new DashboardError('此问答已结束或已失效', 409, 'clarify-not-found')
        }
        return { ok: true }
      }
      if (run.socket?.isOpen) {
        run.socket.reply(req.clarifyId, payload)
        clearSubmittedLive()
        return { ok: true }
      }
    }

    const isCurrent = watchDashboardBinding(id)
    const bindingKey = restoredClarifyKey(id, req.clarifyId)
    const binding = restoredClarifyBindings.get(bindingKey)
    // Polling refreshes the binding and extends its expiry even for the same question.
    const sameBinding = (next: typeof binding) => next === binding || Boolean(next && binding &&
      next.revision === binding.revision && next.ownerRevision === binding.ownerRevision &&
      next.sessionId === binding.sessionId && next.runtime === binding.runtime &&
      next.canonicalPrompt === binding.canonicalPrompt && next.executionGeneration === binding.executionGeneration &&
      next.questionKey === binding.questionKey && next.firstQid === binding.firstQid)
    const clearSubmittedQuestion = () => {
      if (binding && sameBinding(restoredClarifyBindings.get(bindingKey))) restoredClarifyBindings.delete(bindingKey)
      clearSubmittedLive()
    }
    const checkQuestion = () => {
      const current = active.get(id)?.clarifies?.get(req.clarifyId)
      const restored = restoredClarifyBindings.get(bindingKey)
      if ((current && current !== liveClarify) || (restored && !sameBinding(restored))) {
        throw new DashboardError('此问答已被替换，请重新检查', 409, 'clarify-not-found')
      }
    }
    const bindingCurrent = Boolean(
      binding &&
      binding.expiresAt > Date.now() &&
      binding.revision === getHermesAccountRevision(id) &&
      binding.ownerRevision === getHermesAccountRevision(credentialOwner(id))
    )
    if (binding && !bindingCurrent) {
      restoredClarifyBindings.delete(bindingKey)
    }
    if (binding && bindingCurrent && req.sessionId &&
        req.sessionId !== binding.sessionId && req.sessionId !== binding.runtime) {
      throw new DashboardError('此问答已结束或不属于当前会话', 409)
    }
    const targetSessionId = (bindingCurrent ? (binding?.runtime || binding?.sessionId) : undefined) ||
      (req.sessionId && !req.sessionId.startsWith('draft_') ? req.sessionId : undefined)
    try {
      if (bindingCurrent && binding?.canonicalPrompt && targetSessionId) {
        const answer = serializeClarifyAnswer(req.outcome, req.answers, binding.firstQid)
        const result = await withStatusSocket(id, async link => {
          if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
          const target = approvalTarget(id, targetSessionId)
          const scope = options(id)
          return withMountedStatusSession(link, scope, target.session_id, mounted => {
            if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
            const generation = count(mounted.execution_generation) ?? binding.executionGeneration
            const runtime = str(mounted.session_id) || target.session_id
            if (generation === undefined) {
              throw new DashboardError('此问答已结束或已失效', 409, 'clarify-not-found')
            }
            if (Array.isArray(mounted.prompts)) {
              const prompt = mounted.prompts.map(obj).find(row =>
                row.kind === 'clarify' && row.prompt_id === req.clarifyId && row.execution_generation === generation
              )
              if (!prompt) {
                throw new DashboardError('此问答已结束或已失效', 409, 'clarify-not-found')
              }
            }
            checkQuestion()
            return link.call('clarify.respond', {
              ...scope,
              session_id: shortId(runtime),
              execution_generation: generation,
              prompt_id: req.clarifyId,
              answer
            })
          }, undefined, 12_000)
        })
        if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
        if (
          result.ok === false ||
          result.success === false ||
          result.answered === false ||
          result.status === 'already_resolved' ||
          result.prompt_id !== req.clarifyId ||
          result.status !== 'resolved'
        ) {
          throw new DashboardError(
            sanitizeErrorDetail(str(result.detail || result.message || result.error)) || '此问答已结束或已失效',
            409,
            'clarify-not-found'
          )
        }
        clearSubmittedQuestion()
        return { ok: true }
      }

      const settled = await withStatusSocket(id, async link => {
        if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
        let answerResult: JsonRecord | undefined
        let answerError: unknown
        try {
          checkQuestion()
          answerResult = await link.call('request.answer', {
            ...options(id),
            id: req.clarifyId,
            result: payload
          })
        } catch (error) {
          answerError = error
        }
        if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
        const answerStatus = answerResult !== undefined ? str(answerResult.status).trim().toLowerCase() : ''
        const answerExpired = answerResult !== undefined && (
          answerStatus === 'expired' ||
          answerStatus === 'already_resolved' ||
          answerResult.resolved === 0
        )
        const answerRejected = answerResult !== undefined && (
          answerResult.ok === false ||
          answerResult.success === false ||
          answerResult.answered === false ||
          ['not_found', 'error', 'rejected'].includes(answerStatus)
        )
        if (!answerError && !answerExpired && !answerRejected) {
          return true
        }
        const canTryCanonicalServerRequest = Boolean(targetSessionId) && (
          req.clarifyId.startsWith('srq-') ||
          answerStatus === 'expired'
        ) && (
          !answerError ||
          isUnsupportedRpcError(answerError) ||
          (answerError instanceof DashboardError && (answerError.status === 404 || answerError.status === 4001 || answerError.code === 'not_found'))
        )
        if (answerRejected && !answerExpired) {
          if (answerStatus === 'not_found') {
            if (!canTryCanonicalServerRequest) {
              throw new DashboardError('此问答已结束或已失效', 409, 'clarify-not-found')
            }
          } else {
            const detail = sanitizeErrorDetail(str(answerResult?.detail || answerResult?.message || answerResult?.error))
            throw new DashboardError(detail || '网关未接受问答提交，请重试', 409)
          }
        }
        if (canTryCanonicalServerRequest && targetSessionId) {
          const target = approvalTarget(id, targetSessionId)
          return withMountedStatusSession(link, options(id), target.session_id, mounted => {
            if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
            const openMatch = arr(mounted.open_requests).map(obj).find(row =>
              str(row.id) === req.clarifyId && (!str(row.method) || str(row.method) === 'clarify')
            )
            if (!openMatch) {
              throw new DashboardError('此问答已结束或已失效', 409, 'clarify-not-found')
            }
            checkQuestion()
            link.reply(req.clarifyId, payload)
            return true
          }, undefined, 12_000)
        }
        if (answerError) throw answerError
        throw new DashboardError('此问答已结束或已失效', 409, 'clarify-not-found')
      })
      if (!isCurrent()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
      if (!settled) {
        throw new DashboardError('此问答已结束或已失效', 409, 'clarify-not-found')
      }
      clearSubmittedQuestion()
      return { ok: true }
    } catch (error) {
      const isGone = error instanceof DashboardError && (
        error.code === 'not_found' ||
        error.code === 'clarify-not-found' ||
        error.code === 'stale_generation' ||
        error.status === 404 ||
        error.status === 4001 ||
        /not_found|already.?resolved|expired/i.test(error.message)
      )
      if (isGone) {
        clearSubmittedQuestion()
        if (error.status === 409) throw error
        throw new DashboardError('此问答已结束或已失效', 409, 'clarify-not-found')
      }
      throw error
    }
  } finally {
    releaseClarifyLock(id, req.clarifyId)
  }
}
