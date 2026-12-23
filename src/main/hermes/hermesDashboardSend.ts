import { backgroundHandle } from './hermesBackgroundHandle'
import { delegatedTasks, mergeSubagents, scopeHermesSubagentRoster } from '@shared/hermesSubagents'
import { hermesStudyFileReferences } from '@shared/hermesChatImages'
import { isHermesReasoningEffort } from '@shared/hermesSettings'
import { randomUUID } from 'node:crypto'
import type {
  HermesApprovalView,
  HermesClarifyView,
  HermesModelSwitchConfirmation,
  HermesModelSwitchWarning,
  HermesRpcRequest,
  HermesSessionDetails,
  HermesSessionModel,
  HermesSessionPolicyResult,
  HermesSessionSummary,
  HermesSubagentView,
  HermesTodoItem,
  MuseToolCallView
} from '@shared/ipc'
import { extractInlineDataUrlImages, hermesReasoningItem, splitHermesReasoning, type HermesStreamCallbacks, type HermesSendResult } from './hermesClient'
import { HERMES_REDIRECT_LIMIT_TEXT, isHermesSilenceMarker, visibleHermesReplyText } from '@shared/hermesChatVisibility'
import { dashboardGet, DashboardError, dashboardUploadTimeoutMs, sanitizeErrorDetail, uploadDashboardChatFile, uploadDashboardChatImage, type DashboardSocket, type JsonRecord } from './hermesDashboard'
import { credentialOwner, getHermesAccountRevision } from './hermesStore'
import { withFirstHermesSendWork, type HermesSendWork } from './hermesSendTiming'
import {
  account,
  active,
  arr,
  assertLoginActive,
  clearLiveApproval,
  clearLiveClarify,
  closeCorrectionSocket,
  count,
  drafts,
  getDashboardSocketCapabilities,
  isUnsupportedRpcError,
  listLiveClarifies,
  liveStudyFiles,
  manualCompressions,
  obj,
  onDashboard,
  openFreshSendSocket,
  options,
  profileQuery,
  readWithCurrentDashboardLogin,
  recentToolDetails,
  setLiveClarify,
  shortId,
  socketsAwaitingCorrection,
  str,
  takeSendSocketWithInfo,
  watchDashboardBinding,
  withMountedStatusSession,
  type Active
} from './hermesDashboardCore'
import { gatewayApproval, normalizeGatewayClarify } from './hermesDashboardApprovals'
import { extractModelAliases } from './hermesDashboardProviders'
import { activeTurnRow } from './hermesDashboardControl'
import {
  listSessions,
  dashboardModelArguments,
  sessionInfoModel,
  reasoningEffort,
  metric,
  exactCacheHit,
  contextDetails,
  mergeContextDetails,
  formatDetailValue,
  parseAndFormatToolArguments,
  mapDashboardSubagents,
  sameSubagentViews,
  sessionMutationSnapshot
} from './hermesDashboardSessionData'

// Distinguish explicit gateway error frames from a lost connection or an idle timeout.
export class DashboardTurnError extends DashboardError {}

const streamOffset = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

const earlyTurnEventTypes = new Set([
  'message.start', 'message.interim', 'message.delta', 'message.complete',
  'reasoning.delta', 'reasoning.available', 'thinking.delta', 'tool.start', 'tool.complete', 'tool.progress',
  'todo.updated', 'subagent.spawn_requested', 'subagent.start', 'subagent.progress',
  'subagent.thinking', 'subagent.tool', 'subagent.complete',
  'session.info', 'session.usage', 'session.title', 'session.updated',
  'status.update', 'request.cancel', 'approval.cancelled',
  'approval.request', 'approval.settled', 'clarify.request', 'clarify.settled', 'error'
])

function normalizeTodoItems(raw: unknown): HermesTodoItem[] {
  const items: HermesTodoItem[] = []
  for (const entry of arr(raw)) {
    if (typeof entry === 'string') {
      const content = entry.trim()
      if (content) items.push({ content, status: 'pending' })
      continue
    }
    const row = obj(entry)
    const content = str(row.content || row.task || row.text || row.title || row.label).trim()
    if (!content) continue
    const id = str(row.id).trim() || undefined
    const status = str(row.status || row.state).trim() || (row.done === true || row.completed === true ? 'completed' : 'pending')
    items.push({ ...(id ? { id } : {}), content: content.slice(0, 500), status })
    if (items.length >= 100) break
  }
  return items
}

function formatToolProgressSummary(data: JsonRecord): string | undefined {
  const message = str(data.message).trim()
  const percent = typeof data.percent === 'number' && Number.isFinite(data.percent)
    ? Math.max(0, Math.min(100, Math.round(data.percent)))
    : undefined
  const progress = typeof data.progress === 'number' && Number.isFinite(data.progress) ? data.progress : undefined
  const total = typeof data.total === 'number' && Number.isFinite(data.total) && data.total > 0 ? data.total : undefined
  const ratio = percent !== undefined
    ? `${percent}%`
    : progress !== undefined && total !== undefined
      ? `${progress}/${total}`
      : progress !== undefined
        ? String(progress)
        : undefined
  const parts = [message, ratio].filter(Boolean)
  return parts.length ? parts.join(' · ').slice(0, 240) : undefined
}

const SUBAGENT_EVENT_TYPES = new Set([
  'subagent.spawn_requested',
  'subagent.start',
  'subagent.progress',
  'subagent.thinking',
  'subagent.tool',
  'subagent.complete'
])

function applySubagentStreamEvent(
  current: HermesSubagentView[],
  eventType: string,
  data: JsonRecord
): HermesSubagentView[] {
  const delegationId = str(data.delegation_id).trim() || undefined
  const taskIndex = count(data.task_index)
  const subagentId = str(data.subagent_id).trim() ||
    (delegationId && taskIndex !== undefined ? `${delegationId}:${taskIndex}` : '') ||
    (taskIndex !== undefined ? `subagent-${taskIndex}` : '')
  if (!subagentId) return current
  const statusFromEvent =
    eventType === 'subagent.spawn_requested' ? 'pending'
    : eventType === 'subagent.complete' ? 'completed'
    : 'running'
  const status = str(data.status).trim() || statusFromEvent
  const goal = str(data.goal).trim()
  const model = str(data.model).trim() || undefined
  const parentId = str(data.parent_id).trim() || undefined
  const depth = count(data.depth)
  const childSessionId = str(data.child_session_id).trim() || undefined
  const toolCount = count(data.tool_count)
  const lastTool = str(data.tool_name).trim() || undefined
  const summary = str(data.summary).trim() || undefined

  const existingIdx = current.findIndex(item => item.subagentId === subagentId || item.id === subagentId)
  const prev = existingIdx >= 0 ? current[existingIdx] : undefined
  const nextItem: HermesSubagentView = {
    ...(prev ?? { id: subagentId, subagentId, goal: goal || '子代理任务', status }),
    id: prev?.id || subagentId,
    subagentId,
    ...(delegationId ? { delegationId } : {}),
    ...(parentId ? { parentId } : {}),
    ...(depth !== undefined ? { depth } : {}),
    goal: goal || prev?.goal || '子代理任务',
    status,
    ...(model ? { model } : {}),
    ...(toolCount !== undefined ? { toolCount } : {}),
    ...(lastTool ? { lastTool } : {}),
    ...(childSessionId ? { childSessionId } : {}),
    ...(summary ? { result: summary.slice(0, 8000) } : {})
  }
  if (existingIdx >= 0) {
    const next = current.slice()
    next[existingIdx] = nextItem
    return next
  }
  return [...current, nextItem]
}
const earlyTurnFrameLimit = 1024
const earlyTurnByteLimit = 16 * 1024 * 1024
// Leave room inside the 16 MB default WS limit for base64 expansion (+33%) and JSON-RPC framing.
const MAX_DASHBOARD_WS_ATTACHMENT_BYTES = 8 * 1024 * 1024
const MAX_DASHBOARD_HTTP_FILE_BYTES = 16 * 1024 * 1024
const MAX_DASHBOARD_HTTP_IMAGE_BYTES = 25 * 1024 * 1024
const MAX_DASHBOARD_PDF_WS_BYTES = 50 * 1024 * 1024
const MAX_DASHBOARD_FILE_BYTES = 100 * 1024 * 1024
const MAX_DASHBOARD_ATTACHMENT_WS_FRAME_BYTES = 160 * 1024 * 1024
const ATTACHABLE_IMAGE_MIME = /^image\/(png|jpeg|jpg|gif|webp|avif|bmp)$/i

function dedupeSealedFinishText(sealedText: string[], finishText: string, liveText: string): string {
  if (!finishText || sealedText.length === 0) return finishText
  if (!liveText && sealedText.at(-1) === finishText) return ''
  const trimmedFinish = finishText.trimStart()
  for (const sep of ['\n\n', '\n', '']) {
    const prefix = sealedText.map((part) => part.trim()).filter(Boolean).join(sep)
    if (!prefix) continue
    if (trimmedFinish === prefix) return ''
    if (trimmedFinish.startsWith(prefix)) {
      const rest = trimmedFinish.slice(prefix.length)
      if (!rest || /^\s/.test(rest)) return rest.replace(/^\n+/, '')
    }
  }
  const joined = sealedText.join('\n\n')
  if (finishText === joined) return ''
  if (finishText.startsWith(joined)) {
    const rest = finishText.slice(joined.length)
    if (!rest || /^\s/.test(rest)) return rest.replace(/^\n+/, '')
  }
  return finishText
}

type Send = Extract<HermesRpcRequest, { op: 'sendMessage' }>
type DashboardStreamCallbacks = Omit<HermesStreamCallbacks, 'onApprovals'> & {
  onApprovals?: (pending: HermesApprovalView[], sessionId?: string, clarifies?: HermesClarifyView[]) => void
}

function matchesTurnFrameSession(
  frame: JsonRecord,
  params: JsonRecord,
  payload: JsonRecord,
  runtime: string,
  storedSessionId: string
): boolean {
  const frameSessionId = str(params.session_id) || str(payload.session_id)
  if (frame.method === 'event' && params.type === 'request.cancel') {
    return !frameSessionId || frameSessionId === runtime || frameSessionId === storedSessionId
  }
  if (frame.method === 'event' && params.type === 'approval.cancelled') {
    return params.session_id === runtime || payload.session_id === runtime || payload.stored_session_id === storedSessionId
  }
  if (frame.method === 'event' && (params.type === 'session.title' || params.type === 'session.updated')) {
    return !frameSessionId || frameSessionId === runtime || frameSessionId === storedSessionId
  }
  return params.session_id === runtime
}

function estimateFrameBytes(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 4
  if (typeof value === 'string') return Buffer.byteLength(value) + 2
  if (typeof value === 'number' || typeof value === 'boolean') return 8
  if (depth >= 8 || typeof value !== 'object') return 32
  if (Array.isArray(value)) {
    let total = 2
    for (let i = 0; i < value.length; i++) total += estimateFrameBytes(value[i], depth + 1) + 1
    return total
  }
  let total = 2
  for (const [key, item] of Object.entries(value)) {
    total += key.length + 4 + estimateFrameBytes(item, depth + 1)
  }
  return total
}

/** Lose neither text nor its terminal event merely because the owner sent many small chunks before the receipt. */
function bufferTurnEvents() {
  const buffered: JsonRecord[] = []
  const dropped = new Set<string>()
  let untrackedLoss = false
  let bytes = 0
  return {
    add(frame: JsonRecord, params: JsonRecord) {
      if (frame.method === 'event' && !earlyTurnEventTypes.has(str(params.type))) return
      const previous = buffered.at(-1)
      const prevParams = obj(previous?.params)
      const prevPayload = obj(prevParams.payload)
      const payload = obj(params.payload)
      const offset = streamOffset(payload.offset)
      const prevOffset = streamOffset(prevPayload.offset)
      const mergeDelta = frame.method === 'event' && previous?.method === 'event' && params.type === 'message.delta' &&
        prevParams.type === params.type && prevParams.admission_id === params.admission_id &&
        prevParams.execution_generation === params.execution_generation && prevPayload.segment === payload.segment &&
        typeof prevPayload.text === 'string' && typeof payload.text === 'string' &&
        (prevOffset === undefined ? offset === undefined : offset === prevOffset + prevPayload.text.length)
      if (!mergeDelta && buffered.length >= earlyTurnFrameLimit) {
        const admission = str(params.admission_id)
        if (dropped.size < 32) dropped.add(admission)
        else if (!dropped.has(admission)) untrackedLoss = true
        return
      }
      const deltaText = mergeDelta ? (payload.text as string) : undefined
      const estimated = deltaText !== undefined ? Buffer.byteLength(deltaText) : estimateFrameBytes(frame)
      const size = deltaText === undefined && bytes + estimated > earlyTurnByteLimit
        ? Buffer.byteLength(JSON.stringify(frame))
        : estimated
      if (bytes + size > earlyTurnByteLimit) {
        const admission = str(params.admission_id)
        if (dropped.size < 32) dropped.add(admission)
        else if (!dropped.has(admission)) untrackedLoss = true
        return
      }
      if (mergeDelta) prevPayload.text = str(prevPayload.text) + str(payload.text)
      else buffered.push(frame)
      bytes += size
    },
    drain(admission: string, forwarded: boolean) {
      if (untrackedLoss || (admission
        ? dropped.has(admission) || (forwarded && dropped.has(''))
        : dropped.size > 0)) {
        throw new DashboardError('Hermes 已收到消息，但回执前的回复数据超过缓存上限。请查看会话历史。', 0, 'stream-overflow')
      }
      return buffered.splice(0)
    }
  }
}

function observedTurnAdmission(params: JsonRecord, runtime: string, inputId: string): JsonRecord | undefined {
  if (params.type !== 'session.info') return
  // The canonical owner publishes this durable record after committing the input,
  // independently of the prompt.submit RPC reply. The outer event can describe a previous execution.
  return arr(obj(params.payload).pending).map(obj).find(row =>
    row.input_id === inputId && obj(row.ref).session_id === runtime && str(row.admission_id) &&
    row.steering !== true && (row.status === 'queued' ||
      (row.status === 'started' && count(row.execution_generation) !== undefined)))
}

function cleanAttachmentBase64(raw: string): string {
  const idx = raw.indexOf(';base64,')
  return idx >= 0 ? raw.slice(idx + 8).trim() : raw.trim()
}

function estimateBase64DecodedBytes(b64: string): number {
  const padding = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0
  return Math.floor((b64.length * 3) / 4) - padding
}

function validateSendRequest(id: string, req: Send) {
  if (manualCompressions.has(id)) throw new DashboardError('当前会话正在压缩，请稍后发送', 409)
  if (active.has(id)) throw new DashboardError('此 Hermes 账户已有消息正在发送')
  const attachments = req.attachments ?? []
  if (attachments.length > 10) throw new DashboardError('单次最多附加 10 个文件')
  const rawText = typeof req.text === 'string' && req.text.trim() ? req.text : ''
  if ((!rawText && attachments.length === 0) || (typeof req.text === 'string' && req.text.length > 200_000)) {
    throw new DashboardError('请输入有效的消息内容')
  }
  if (req.dashboardReasoningEffort !== undefined && !isHermesReasoningEffort(req.dashboardReasoningEffort)) {
    throw new DashboardError('思考深度设置无效')
  }
  return { attachments, rawText }
}

const TRANSIENT_CONFIG_RPC_CODES = new Set([
  'aborted',
  'ws-timeout',
  'unauthorized',
  'runtime_draining',
  'rate_limited',
  'session_locked',
  'session-busy',
  'reasoning-config-unconfirmed',
  'execution_not_ready',
  'provider_error',
  'stale_generation',
  'revision_conflict',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EPIPE',
  'UND_ERR_SOCKET',
  'ETIMEDOUT'
])

function isTransientConfigRpcError(error: unknown): boolean {
  if (!(error instanceof DashboardError)) return true
  if (error.status === 401 || error.status === 403 || error.status === 408 || error.status === 429 || error.status >= 500) {
    return true
  }
  if (error.code && TRANSIENT_CONFIG_RPC_CODES.has(error.code)) return true
  return /连接中断|已关闭|超时|连接已更改|登录已更改|未确认当前会话版本/.test(error.message)
}

function isInvalidParamsRpcError(error: unknown): boolean {
  return error instanceof DashboardError && (error.code === 'invalid_params' || error.status === -32602)
}

type TurnMutationContext = {
  canonical: boolean
  storedSessionId: string
  fileRevision: ReturnType<typeof getHermesAccountRevision>
  revision?: number
  executionGeneration?: number
  beforeAttempt?: () => void
  confirmToken?: string
  allowConfirmationReturn?: boolean
}

type MutationFence = {
  revision?: number
  executionGeneration?: number
}

function advanceMutationFence(fence: MutationFence, result: JsonRecord) {
  const nextRevision = count(result.revision)
  const nextGeneration = count(result.execution_generation)
  if (nextRevision !== undefined && nextGeneration !== undefined) {
    fence.revision = nextRevision
    fence.executionGeneration = nextGeneration
  } else if (result.status !== 'noop') {
    fence.revision = undefined
    fence.executionGeneration = undefined
  }
}

async function resolveMutationFence(
  id: string,
  sessionId: string,
  fileRevision: ReturnType<typeof getHermesAccountRevision>,
  fence: MutationFence
): Promise<{ expected_revision: number; expected_generation: number }> {
  if (fence.revision !== undefined && fence.executionGeneration !== undefined) {
    return { expected_revision: fence.revision, expected_generation: fence.executionGeneration }
  }
  const snapshot = await sessionMutationSnapshot(id, sessionId, fileRevision)
  if (!snapshot || !snapshot.exists) {
    throw new DashboardError('网关未确认当前会话版本', 409, 'revision_conflict')
  }
  fence.revision = snapshot.expected_revision
  fence.executionGeneration = snapshot.expected_generation
  return { expected_revision: snapshot.expected_revision, expected_generation: snapshot.expected_generation }
}

async function callSessionPolicyMutation(args: {
  id: string
  link: DashboardSocket
  scope: Record<string, string>
  sessionId: string
  fileRevision: ReturnType<typeof getHermesAccountRevision>
  fence: MutationFence
  operation: 'model' | 'reasoning'
  payload: JsonRecord
  beforeAttempt?: () => void
}): Promise<JsonRecord> {
  const { id, link, scope, sessionId, fileRevision, fence, operation, payload, beforeAttempt } = args
  for (let attempt = 0; attempt < 2; attempt++) {
    beforeAttempt?.()
    const { expected_revision, expected_generation } = await resolveMutationFence(id, sessionId, fileRevision, fence)
    beforeAttempt?.()
    try {
      const result = await link.call('session.mutate', {
        ...scope,
        session_id: sessionId,
        request_id: randomUUID(),
        expected_revision,
        expected_generation,
        operation,
        payload
      })
      advanceMutationFence(fence, result)
      return result
    } catch (error) {
      const isConflict = error instanceof DashboardError &&
        (error.code === 'revision_conflict' || error.code === 'stale_generation')
      if (!isConflict || attempt > 0) throw error
      if (error.meta?.revision !== undefined && error.meta?.executionGeneration !== undefined) {
        fence.revision = error.meta.revision
        fence.executionGeneration = error.meta.executionGeneration
      } else {
        fence.revision = undefined
        fence.executionGeneration = undefined
      }
    }
  }
  throw new DashboardError('会话状态刚刚更新，请重试', 409, 'revision_conflict')
}

function assertMutationResultApplied(
  selected: JsonRecord,
  fromMutate: boolean,
  rejectedCode: 'model-config-rejected' | 'reasoning-config-rejected'
) {
  if (selected.status === 'deferred') {
    throw new DashboardError('当前会话正在执行上一轮，模型调整已延后，请稍后重试', 409, 'session-busy')
  }
  if (fromMutate && typeof selected.status === 'string' && !['committed', 'noop'].includes(selected.status)) {
    throw new DashboardError('网关未确认应用会话设置，请稍后重试', 400, rejectedCode)
  }
}

function modelMismatch(): never {
  throw new DashboardError('网关返回的会话模型与所选模型不一致，消息尚未发送，请重新选择模型', 409, 'model-config-rejected')
}

function modelUnconfirmed(): never {
  throw new DashboardError('Hermes 尚未确认会话模型已切换，消息尚未发送，请稍后重试', 409, 'model-config-unconfirmed')
}

function modelProviderName(provider: string) {
  const name = provider.toLowerCase()
  if (name === 'claude' || name === 'claude-code') return 'anthropic'
  if (name === 'chatgpt' || name === 'chatgpt-codex') return 'openai-codex'
  return name
}

async function matchesSelectedModel(id: string, requested: string, actual: string, provider: string, run?: Active) {
  if (actual === requested) return true
  // Only a provider's own prefix can be omitted. A slash can also be part of a model ID.
  if (provider && (actual === provider + '/' + requested || requested === provider + '/' + actual)) return true
  // Hermes expands aliases before returning the resolved model. Never trust an arbitrary rewrite.
  const assertRunCurrent = () => {
    if (run?.cancelled) throw new DashboardError('已取消发送', 0, 'aborted')
    if (run?.detailsLoginCurrent && !run.detailsLoginCurrent()) {
      throw new DashboardError('Hermes 登录已更改，消息尚未发送', 409)
    }
  }
  let aliases: ReturnType<typeof extractModelAliases>
  try {
    aliases = await onDashboard(
      id,
      async (base, token) => extractModelAliases(await dashboardGet(base, token, '/api/config?' + profileQuery(id))),
      undefined,
      assertRunCurrent
    )
  } catch (error) {
    assertRunCurrent()
    if (isAuthChangedError(error)) throw error
    if (error instanceof DashboardError && [401, 403, 409].includes(error.status)) throw error
    if (error instanceof DashboardError && [404, 405, 501].includes(error.status)) return false
    modelUnconfirmed()
  }
  const alias = aliases.find(item => item.alias.toLowerCase() === requested.toLowerCase())
  if (!alias) return false
  const aliasModelMatches = actual === alias.model ||
    (Boolean(alias.provider) && (actual === `${alias.provider}/${alias.model}` || alias.model === `${alias.provider}/${actual}`)) ||
    (Boolean(provider) && (actual === `${provider}/${alias.model}` || alias.model === `${provider}/${actual}`))
  const aliasProviderMatches = !provider || !alias.provider ||
    modelProviderName(alias.provider) === modelProviderName(provider)
  return aliasModelMatches && aliasProviderMatches
}

function matchesPriorModel(
  prior: Active['model'],
  observedModel: string,
  observedProvider: string
): boolean {
  if (!prior?.id || !observedModel) return false
  const sameModel = observedModel === prior.id ||
    (Boolean(prior.provider) && (
      observedModel === `${prior.provider}/${prior.id}` ||
      prior.id === `${prior.provider}/${observedModel}`
    ))
  if (!sameModel) return false
  return !observedProvider || !prior.provider ||
    modelProviderName(observedProvider) === modelProviderName(prior.provider)
}

function samePolicyUpdate(selected: JsonRecord, info: JsonRecord) {
  const revision = count(selected.revision)
  const generation = count(selected.execution_generation)
  return revision !== undefined && revision === count(info.revision) &&
    (generation === undefined || generation === count(info.execution_generation))
}

function sanitizeConfirmText(raw: string, maxLength = 2000): string {
  if (!raw) return ''
  return raw
    .split(/\r?\n/)
    .map(line => sanitizeErrorDetail(line, undefined, maxLength))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, maxLength)
}

function extractModelSwitchConfirmation(selected: JsonRecord): HermesModelSwitchConfirmation | undefined {
  if (selected.confirm_required !== true && selected.status !== 'confirmation_required') return undefined
  const confirmToken = str(selected.confirm).trim()
  if (!confirmToken || confirmToken.length > 256 || /[\x00-\x1f\x7f]/.test(confirmToken)) return undefined
  const warnings: HermesModelSwitchWarning[] = arr(selected.warnings).flatMap(raw => {
    const row = obj(raw)
    const msg = sanitizeConfirmText(str(row.message), 1200)
    if (!msg) return []
    const kind = sanitizeErrorDetail(str(row.kind), undefined, 64)
    const title = sanitizeErrorDetail(str(row.title), undefined, 160)
    return [{
      ...(kind ? { kind } : {}),
      ...(title ? { title } : {}),
      message: msg
    }]
  })
  const message = sanitizeConfirmText(str(selected.confirm_message)) ||
    warnings.map(item => item.message).join('\n\n') ||
    '网关要求确认本次模型切换。'
  const targetModel = sanitizeErrorDetail(str(selected.target_model), undefined, 256) || undefined
  const targetProvider = sanitizeErrorDetail(str(selected.target_provider), undefined, 128) || undefined
  return {
    confirmRequired: true,
    confirmToken,
    message,
    ...(targetModel ? { targetModel } : {}),
    ...(targetProvider ? { targetProvider } : {}),
    ...(warnings.length ? { warnings } : {})
  }
}

async function validateAndApplyModelResult(args: {
  id: string
  link: DashboardSocket
  scope: Record<string, string>
  sessionId: string
  run: Active
  selected: JsonRecord
  model: string
  provider?: string
  bundledReasoning?: NonNullable<Send['dashboardReasoningEffort']>
  fromMutate: boolean
  earlyInfo: JsonRecord[]
  allowConfirmationReturn?: boolean
}): Promise<HermesModelSwitchConfirmation | void> {
  const { id, link, scope, sessionId, run, selected, model, provider, bundledReasoning, fromMutate, earlyInfo, allowConfirmationReturn } = args
  if (selected.confirm_required === true || selected.status === 'confirmation_required') {
    if (allowConfirmationReturn && fromMutate) {
      const confirmation = extractModelSwitchConfirmation(selected)
      if (confirmation) return confirmation
    }
    const confirmMsg = sanitizeErrorDetail(str(selected.confirm_message))
    throw new DashboardError(confirmMsg || '该模型需要在 Hermes Dashboard 中确认', 409, 'model-config-rejected')
  }
  assertMutationResultApplied(selected, fromMutate, 'model-config-rejected')
  if (selected.ok === false || (typeof selected.error === 'string' && selected.error.trim())) {
    const detail = typeof selected.error === 'string' && selected.error.trim()
      ? sanitizeErrorDetail(selected.error.trim())
      : sanitizeErrorDetail(str(selected.message || selected.reason).trim())
    throw new DashboardError(detail || 'Hermes 未确认切换会话模型，消息尚未发送', 400, 'model-config-rejected')
  }
  if (selected.deferred === true) modelUnconfirmed()
  if (!fromMutate && selected.status !== undefined && !['ok', 'success', 'committed'].includes(str(selected.status))) {
    throw new DashboardError('Hermes 未确认切换会话模型，消息尚未发送', 400, 'model-config-rejected')
  }
  const checkSession = (row: JsonRecord) => {
    if (row.stored_session_id !== undefined && row.stored_session_id !== run.storedSessionId) modelMismatch()
    if (row.session_id !== undefined && row.session_id !== sessionId &&
      !(run.storedSessionId && row.stored_session_id === run.storedSessionId && run.runtime && row.session_id === run.runtime)) {
      modelMismatch()
    }
  }
  checkSession(selected)
  if ((selected.operation !== undefined && selected.operation !== 'model') ||
    (selected.key !== undefined && selected.key !== 'model') ||
    (selected.scope !== undefined && selected.scope !== 'session')) modelMismatch()

  // Legacy config.set acknowledges the resolved ID in value and omits the provider.
  const legacyValue = !fromMutate && selected.key === 'model' && selected.scope === 'session' ? str(selected.value).trim() : ''
  let actual = str(selected.model).trim() || legacyValue
  let route = str(selected.provider).trim()
  if (legacyValue && legacyValue !== actual) modelMismatch()
  // A generic custom route is resolved to the named endpoint by session.info.
  if (fromMutate && route === 'custom' && provider && provider !== route) route = ''
  const checkRoute = async (actualModel: string, actualProvider: string) => {
    if (actualProvider && provider && modelProviderName(actualProvider) !== modelProviderName(provider)) modelMismatch()
    if (actualModel && !await matchesSelectedModel(id, model, actualModel, actualProvider || provider || '', run)) modelMismatch()
  }
  await checkRoute(actual, route)
  const revision = count(selected.revision)
  const generation = count(selected.execution_generation)
  const versioned = fromMutate || revision !== undefined
  let sawPostChangeLegacy = false
  let unconfirmedLegacyPriorRoute = false
  for (const info of earlyInfo) {
    const observedModel = str(info.model).trim()
    const rawObservedProvider = str(info.provider).trim()
    const observedProvider = fromMutate && rawObservedProvider === 'custom' && provider && provider !== 'custom'
      ? ''
      : rawObservedProvider
    if (versioned) {
      await checkRoute(observedModel, observedProvider)
      if (bundledReasoning) checkReasoningEcho(info, bundledReasoning)
      if (fromMutate && !actual) actual = observedModel
      if (!route) route = observedProvider
      continue
    }
    // Unversioned legacy config.set can race with an in-flight session.info from before the switch
    // (for example, a post-resume status refresh carrying the previous model/provider).
    const providerMatches = !observedProvider || !provider ||
      modelProviderName(observedProvider) === modelProviderName(provider)
    if (!sawPostChangeLegacy) {
      if (run.model?.id) {
        if (matchesPriorModel(run.model, observedModel, observedProvider) &&
            !(providerMatches && observedProvider && provider &&
              (!run.model.provider || modelProviderName(observedProvider) !== modelProviderName(run.model.provider)))) {
          continue
        }
      } else {
        if (!providerMatches) {
          if (!observedModel || observedModel === model || observedModel === actual) {
            unconfirmedLegacyPriorRoute = true
          }
          continue
        }
        const modelMatches = !observedModel ||
          await matchesSelectedModel(id, model, observedModel, observedProvider || provider || '', run)
        if (!modelMatches) continue
        sawPostChangeLegacy = true
        unconfirmedLegacyPriorRoute = false
        if (!route) route = observedProvider
        continue
      }
    }
    await checkRoute(observedModel, observedProvider)
    sawPostChangeLegacy = true
    if (!route) route = observedProvider
  }
  if (fromMutate && (!actual || (provider && !route))) {
    // The canonical mutation contract only guarantees session_id and operation.
    const info = await link.call('session.info', { ...scope, session_id: sessionId }, 4_000).catch(error => {
      if (run.cancelled) throw new DashboardError('已取消发送', 0, 'aborted')
      if (run.detailsLoginCurrent && !run.detailsLoginCurrent()) {
        throw new DashboardError('Hermes 登录已更改，消息尚未发送', 409)
      }
      if (error instanceof DashboardError && [401, 403].includes(error.status)) throw error
      return modelUnconfirmed()
    })
    checkSession(info)
    const infoRevision = count(info.revision)
    if ((revision !== undefined && infoRevision !== undefined && infoRevision < revision) ||
      (generation !== undefined && info.execution_generation !== undefined && count(info.execution_generation) !== generation) ||
      info.deferred === true || info.ok === false || info.status === 'deferred') modelUnconfirmed()
    actual = str(info.model).trim()
    route = str(info.provider).trim()
    await checkRoute(actual, route)
    if (bundledReasoning) checkReasoningEcho(info, bundledReasoning)
  }
  // A value-only legacy reply cannot distinguish two providers serving the same model.
  if (!actual || (provider && !route && (!legacyValue || run.model?.id === actual || unconfirmedLegacyPriorRoute))) modelUnconfirmed()
  if (bundledReasoning) checkReasoningEcho(selected, bundledReasoning)
  run.model = {
    id: actual,
    provider: route || provider || '',
    ...(bundledReasoning !== undefined ? { reasoningEffort: bundledReasoning } : {})
  }
}

function reasoningRejected(detail?: string): never {
  throw new DashboardError(detail || 'Hermes 未确认思考深度，消息尚未发送', 400, 'reasoning-config-rejected')
}

function checkReasoningEcho(row: JsonRecord, effort: NonNullable<Send['dashboardReasoningEffort']>, value?: unknown) {
  // Gateway versions use different fields. A matching echo must not mask a conflicting one.
  let echoed = false
  for (const field of [row.effort, row.reasoning_effort, row.reasoning, row.reasoning_config, value]) {
    if (effort === 'none' && (field === true || obj(field).enabled === true)) reasoningRejected()
    const actual = reasoningEffort(field)
    if (!actual && !str(obj(field).effort ?? field).trim()) continue
    if (actual !== effort) reasoningRejected()
    echoed = true
  }
  return echoed
}

function validateAndApplyReasoningResult(
  run: Active,
  selected: JsonRecord,
  effort: NonNullable<Send['dashboardReasoningEffort']>,
  sessionId: string,
  fromMutate: boolean
) {
  if (selected.deferred === true || selected.status === 'deferred') {
    throw new DashboardError('思考深度调整已延后，消息尚未发送，请稍后重试', 409, 'reasoning-config-unconfirmed')
  }
  assertMutationResultApplied(selected, fromMutate, 'reasoning-config-rejected')
  if (selected.ok === false || str(selected.error).trim()) {
    reasoningRejected(sanitizeErrorDetail(str(selected.error || selected.message || selected.reason).trim()))
  }
  if (selected.confirm_required === true ||
    (selected.session_id !== undefined && selected.session_id !== sessionId) ||
    (selected.stored_session_id !== undefined && selected.stored_session_id !== run.storedSessionId) ||
    (selected.operation !== undefined && selected.operation !== 'reasoning') ||
    (selected.key !== undefined && selected.key !== 'reasoning') ||
    (selected.scope !== undefined && selected.scope !== 'session')) reasoningRejected()

  const echoed = checkReasoningEcho(selected, effort, selected.value)
  if (fromMutate) {
    // Canonical receipts can identify the committed operation without repeating the effort.
    if (!echoed && selected.ok !== true && !['committed', 'noop'].includes(str(selected.status)) &&
      !(selected.operation === 'reasoning' && selected.session_id === sessionId)) {
      throw new DashboardError('Hermes 尚未确认思考深度，消息尚未发送，请稍后重试', 409, 'reasoning-config-unconfirmed')
    }
  } else if (selected.value !== effort ||
    (selected.status !== undefined && !['ok', 'success', 'committed'].includes(str(selected.status)))) {
    reasoningRejected()
  }
  run.model = { ...(run.model ?? { id: '' }), reasoningEffort: effort }
}

function rethrowConfigRejection(error: unknown, rejectedCode: 'model-config-rejected' | 'reasoning-config-rejected'): never {
  if (error instanceof DashboardError && error.code === 'reasoning-config-rejected') {
    throw error
  }
  if (error instanceof DashboardError && !isTransientConfigRpcError(error)) {
    throw new DashboardError(error.message, error.status || 400, rejectedCode)
  }
  throw error
}

async function configureTurnModelAndReasoning(
  id: string,
  link: DashboardSocket,
  scope: Record<string, string>,
  runtime: string,
  req: Send,
  configured: ReturnType<typeof account>,
  draft: HermesSessionSummary | undefined,
  run: Active,
  context: TurnMutationContext
): Promise<HermesModelSwitchConfirmation | void> {
  const currentModel = run.model
  const rawModel = req.dashboardModel === undefined
    ? req.model || draft?.model || configured.model
    : req.dashboardModel?.id
  const model = typeof rawModel === 'string' ? rawModel.trim() : undefined
  const rawProvider = req.dashboardModel === undefined
    ? (req.model || draft?.model ? undefined : configured.modelProvider)
    : req.dashboardModel?.provider
  const provider = typeof rawProvider === 'string' ? rawProvider.trim() || undefined : undefined
  const placeholder = model === 'hermes-agent' && !(req.dashboardModel && provider)
  if (req.dashboardModel && (!model || placeholder)) {
    throw new DashboardError('请选择具体的会话模型，消息尚未发送', 400, 'model-config-rejected')
  }
  const needsModelSwitch = Boolean(
    model && !placeholder &&
    !(currentModel?.id === model && (!provider || currentModel.provider === provider))
  )
  const effort = req.dashboardReasoningEffort
  // A model change can reset effort even if the prior model had the requested value.
  const needsReasoningSwitch = effort !== undefined && (needsModelSwitch || currentModel?.reasoningEffort !== effort)

  const targetSessionId = context.storedSessionId || runtime
  const fence: MutationFence = {
    revision: context.revision,
    executionGeneration: context.executionGeneration
  }
  let useCanonicalMutate = context.canonical && fence.revision !== undefined && fence.executionGeneration !== undefined
  let reasoningAppliedWithModel = false

  const mutateModel = async (
    currentModelId: string,
    currentProvider: string | undefined,
    bundledReasoning: NonNullable<Send['dashboardReasoningEffort']> | undefined
  ) => {
    const basePayload: JsonRecord = {
      model: currentModelId,
      ...(currentProvider ? { provider: currentProvider } : {}),
      ...(context.confirmToken ? { confirm: context.confirmToken } : {})
    }
    if (bundledReasoning) {
      try {
        const res = await callSessionPolicyMutation({
          id, link, scope, sessionId: targetSessionId, fileRevision: context.fileRevision,
          fence, operation: 'model', payload: { ...basePayload, reasoning: bundledReasoning },
          beforeAttempt: context.beforeAttempt
        })
        reasoningAppliedWithModel = true
        return res
      } catch (error) {
        if (!isInvalidParamsRpcError(error)) throw error
      }
    }
    return callSessionPolicyMutation({
      id, link, scope, sessionId: targetSessionId, fileRevision: context.fileRevision,
      fence, operation: 'model', payload: basePayload,
      beforeAttempt: context.beforeAttempt
    })
  }

  // session.info may arrive in several pieces before the RPC resolves. Check
  // all matching frames so a later partial or stale event cannot mask a conflict.
  const writeSetting = async (operation: 'model' | 'reasoning', apply: () => Promise<JsonRecord>) => {
    const frames: JsonRecord[] = []
    const stop = link.onFrame?.(frame => {
      const params = obj(frame.params)
      if (frame.method !== 'event' || params.type !== 'session.info' || params.session_id !== runtime) return
      const payload = obj(params.payload)
      if (payload.stored_session_id !== undefined && payload.stored_session_id !== targetSessionId) return
      if (payload.session_id !== undefined && payload.session_id !== runtime && payload.session_id !== targetSessionId) return
      frames.push(payload)
    })
    try {
      let selected: JsonRecord
      try {
        selected = await apply()
      } catch (error) {
        const fallback = error instanceof DashboardError && (useCanonicalMutate
          ? error.status === -32601
          : error.code === 'use_session_mutation_model' ||
            (operation === 'reasoning' && error.code === 'use_session_mutation_reasoning') ||
            (context.canonical && isInvalidParamsRpcError(error)))
        if (!fallback) throw error
        useCanonicalMutate = !useCanonicalMutate
        frames.length = 0
        selected = await apply()
      }
      const earlyInfo = frames.filter(info => useCanonicalMutate || count(selected.revision) !== undefined
        ? samePolicyUpdate(selected, info)
        : operation === 'model' && str(info.model).trim())
      return { selected, earlyInfo }
    } catch (error) {
      rethrowConfigRejection(error, operation === 'model' ? 'model-config-rejected' : 'reasoning-config-rejected')
    } finally {
      stop?.()
    }
  }

  if (needsModelSwitch && model) {
    const bundledEffort = needsReasoningSwitch ? effort : undefined
    const switchModel = () => {
      context.beforeAttempt?.()
      return useCanonicalMutate
        ? mutateModel(model, provider, bundledEffort)
        : link.call('config.set', { ...scope, session_id: runtime, key: 'model', scope: 'session',
          value: dashboardModelArguments(model, provider) })
    }
    const { selected, earlyInfo } = await writeSetting('model', switchModel)
    const confirmation = await validateAndApplyModelResult({
      id, link, scope, sessionId: useCanonicalMutate ? targetSessionId : runtime,
      run, selected, model, provider, earlyInfo, fromMutate: useCanonicalMutate,
      bundledReasoning: reasoningAppliedWithModel ? bundledEffort : undefined,
      allowConfirmationReturn: context.allowConfirmationReturn
    })
    if (confirmation) return confirmation
  }

  if (run.cancelled) throw new DashboardError('已取消发送', 0, 'aborted')

  if (run.detailsLoginCurrent && !run.detailsLoginCurrent()) throw new DashboardError('Hermes 登录已更改，消息尚未发送', 409)
  if (!effort || reasoningAppliedWithModel || !needsReasoningSwitch) return
  const switchReasoning = () => {
    context.beforeAttempt?.()
    return useCanonicalMutate
      ? callSessionPolicyMutation({
        id, link, scope, sessionId: targetSessionId, fileRevision: context.fileRevision,
        fence, operation: 'reasoning', payload: { effort },
        beforeAttempt: context.beforeAttempt
      })
      : link.call('config.set', { ...scope, session_id: runtime, key: 'reasoning', scope: 'session', value: effort })
  }
  const { selected, earlyInfo } = await writeSetting('reasoning', switchReasoning)
  for (const info of earlyInfo) checkReasoningEcho(info, effort)
  validateAndApplyReasoningResult(run, selected, effort, useCanonicalMutate ? targetSessionId : runtime, useCanonicalMutate)
}

const ATTACHMENT_UPLOAD_CONCURRENCY = 4

function isPdfAttachment(name: string, mimeType: string): boolean {
  const mime = mimeType.trim().toLowerCase()
  return mime === 'application/pdf' || (mime === 'application/octet-stream' && /\.pdf$/i.test(name.trim()))
}

function isPdfAttachFallbackError(error: unknown): boolean {
  return error instanceof DashboardError && (
    error.status === 5028 ||
    error.code === '5028' ||
    isUnsupportedRpcError(error) ||
    /pdftoppm|5028|unsupported/i.test(error.message)
  )
}

function formatFileRef(res: JsonRecord, filename: string): string {
  return str(res.ref_text) || str(res.text) || (str(res.ref_path) ? `@file:${str(res.ref_path)}` : `[Attached file: ${filename}]`)
}

function isAuthChangedError(error: unknown): boolean {
  return error instanceof DashboardError && error.message.includes('Hermes 登录已更改')
}

function isUnknownParamRpcError(error: unknown): boolean {
  return error instanceof DashboardError && (
    error.code === 'invalid_params' ||
    error.status === -32602 ||
    error.status === 4000 ||
    (error.status === 4001 && (!error.code || error.code === 'invalid_params'))
  )
}

function formatGatewayErrorSurface(surfaceRaw: unknown, failureReason?: string): string {
  const surface = obj(surfaceRaw)
  const hasSurface = Object.keys(surface).length > 0
  const summary = sanitizeErrorDetail(str(surface.summary))
  const message = sanitizeErrorDetail(str(surface.message) || str(obj(surface.usage_limit).message))
  const fix = sanitizeErrorDetail(str(surface.fix))
  const code = sanitizeErrorDetail(str(surface.code) || str(failureReason || ''))
  const providerLabel = sanitizeErrorDetail(str(surface.provider_label) || str(surface.provider))

  if (!hasSurface && !code) return ''

  const knownCodeFallback = (errCode: string): string => {
    switch (errCode) {
      case 'data_policy_denied': {
        const base = providerLabel
          ? `${providerLabel} 数据隐私策略拒绝了本次请求`
          : '模型供应商的数据隐私策略拒绝了本次请求'
        return surface.free_model === true
          ? `${base}（免费模型通常需要开启对应数据策略或切换付费模型）`
          : base
      }
      case 'auth':
      case 'auth_permanent':
        return providerLabel ? `${providerLabel} 鉴权失败，请重新登录或检查凭据` : '模型供应商鉴权失败，请检查凭据'
      case 'billing':
      case 'billing_unverified':
      case 'usage_window':
      case 'free_plan_limit':
        return providerLabel ? `${providerLabel} 额度或计费受限，请检查套餐与余额` : '账户额度或计费受限，请检查套餐与余额'
      case 'rate_limit':
      case 'rate_limited':
        return providerLabel ? `${providerLabel} 触发频率限制，请稍后重试` : '触发频率限制，请稍后重试'
      case 'context_overflow':
        return '上下文超出模型长度上限，请压缩会话或切换更大上下文模型'
      case 'model_not_found':
        return '所选模型不存在或当前不可用，请切换模型'
      case 'content_policy_blocked':
      case 'provider_policy_blocked':
      case 'guardrail_blocked':
        return '请求被模型安全或内容策略拦截'
      case 'region_blocked':
      case 'upstream_blocked':
        return '当前地区或上游服务拒绝访问'
      case 'disk_full':
        return '网关磁盘空间不足，请清理磁盘后重试'
      case 'local_runtime_unavailable':
        return '本地模型服务不可用，请检查本地运行状态'
      case 'workspace_unavailable':
        return '工作区目录不可用，请检查工作区路径'
      default:
        return ''
    }
  }

  const parts: string[] = []
  const pushUnique = (text: string) => {
    if (!text) return
    if (parts.some(existing => existing === text || existing.includes(text))) return
    parts.push(text)
  }
  pushUnique(summary)
  pushUnique(message)
  if (!parts.length && code) {
    pushUnique(knownCodeFallback(code))
  }
  pushUnique(fix)

  const joined = parts.join('；')
  if (!joined) return code
  return code && !joined.includes(code) ? `${joined} [${code}]` : joined
}

async function uploadDashboardAttachments(
  id: string,
  link: DashboardSocket,
  scope: Record<string, string>,
  runtime: string,
  attachments: NonNullable<Send['attachments']>,
  run: Active,
  canonical: boolean
) {
  type PreparedAttachment = {
    att: NonNullable<Send['attachments']>[number]
    b64: string
    decodedBytes: number
    mime: string
    isImage: boolean
    isPdf: boolean
  }

  const items: PreparedAttachment[] = []
  let totalDecodedBytes = 0
  for (const att of attachments) {
    const b64 = cleanAttachmentBase64(att.dataBase64 || '')
    if (!b64) continue
    const decodedBytes = estimateBase64DecodedBytes(b64)
    const mime = (att.mimeType || 'application/octet-stream').trim()
    const isImage = ATTACHABLE_IMAGE_MIME.test(mime)
    const isPdf = isPdfAttachment(att.name || '', mime)
    if (isImage && decodedBytes > MAX_DASHBOARD_HTTP_IMAGE_BYTES) {
      throw new DashboardError(`图片「${att.name}」超过 25 MB 上传上限，请压缩后再发送`, 413)
    }
    if (decodedBytes > MAX_DASHBOARD_FILE_BYTES) {
      throw new DashboardError(`附件「${att.name}」超过 100 MB 上传上限，请压缩后再发送`, 413)
    }
    totalDecodedBytes += decodedBytes
    items.push({ att, b64, decodedBytes, mime, isImage, isPdf })
  }
  if (items.length === 0) return { fileRefs: [], imageNotes: [], stagedImages: [] }

  const profile = str(scope.profile)
  const results = new Array<{ kind: 'image' | 'file'; value: string; stagedImage?: { path: string; mime: string } }>(items.length)
  const extractStagedImage = (res: JsonRecord): { path: string; mime: string } | undefined => {
    const path = typeof res.path === 'string' ? res.path : ''
    const mime = typeof res.mime === 'string' ? res.mime.trim() : ''
    return path.trim() && mime ? { path, mime } : undefined
  }
  let nextIndex = 0
  let firstError: unknown
  let hasError = false
  const uploadAbort = new AbortController()
  if (run.cancelled) uploadAbort.abort()
  const offClose: unknown = link.onClose(() => uploadAbort.abort())
  const assertNotCancelled = () => {
    if (run.cancelled) throw new DashboardError('已取消发送', 0, 'aborted')
  }
  const toDataUrl = (item: PreparedAttachment) =>
    item.att.dataBase64.startsWith('data:') ? item.att.dataBase64 : `data:${item.mime};base64,${item.b64}`

  const sendWsFileAttachDataUrl = async (item: PreparedAttachment): Promise<string> => {
    let dataUrl: string | undefined = toDataUrl(item)
    try {
      const large = item.decodedBytes > MAX_DASHBOARD_WS_ATTACHMENT_BYTES
      const uploadTimeoutMs = dashboardUploadTimeoutMs(item.decodedBytes)
      const res = large
        ? await link.call(
            'file.attach',
            { ...scope, session_id: runtime, name: item.att.name, data_url: dataUrl },
            uploadTimeoutMs,
            MAX_DASHBOARD_ATTACHMENT_WS_FRAME_BYTES
          )
        : item.decodedBytes > 512 * 1024
          ? await link.call(
              'file.attach',
              { ...scope, session_id: runtime, name: item.att.name, data_url: dataUrl },
              uploadTimeoutMs
            )
          : await link.call('file.attach', { ...scope, session_id: runtime, name: item.att.name, data_url: dataUrl })
      return formatFileRef(res, item.att.name)
    } finally {
      dataUrl = undefined
    }
  }

  const uploadViaHttpFile = async (item: PreparedAttachment): Promise<string> => {
    let buffer: Buffer | undefined = Buffer.from(item.b64, 'base64')
    let uploaded: JsonRecord
    const uploadTimeoutMs = dashboardUploadTimeoutMs(item.decodedBytes)
    try {
      uploaded = await onDashboard(
        id,
        (base, token) => uploadDashboardChatFile(
          base, token, profile, buffer!, item.att.name, item.mime, uploadAbort.signal, undefined, uploadTimeoutMs
        ),
        undefined,
        assertNotCancelled
      )
    } finally {
      buffer = undefined
    }
    const stagedUpload = uploaded.staged_upload && typeof uploaded.staged_upload === 'object' && !Array.isArray(uploaded.staged_upload)
      ? (uploaded.staged_upload as JsonRecord)
      : undefined
    const uploadedPath = str(uploaded.path)
    if (!stagedUpload && !uploadedPath) throw new DashboardError('网关未返回上传后的文件路径', 502)
    const attachParams: JsonRecord = {
      ...scope,
      session_id: runtime,
      name: item.att.name,
      ...(uploadedPath ? { path: uploadedPath } : {}),
      ...(stagedUpload ? { staged_upload: stagedUpload } : {})
    }
    let res: JsonRecord
    try {
      res = await link.call('file.attach', attachParams)
    } catch (error) {
      if (stagedUpload && uploadedPath && isUnknownParamRpcError(error)) {
        res = await link.call('file.attach', { ...scope, session_id: runtime, name: item.att.name, path: uploadedPath })
      } else {
        throw error
      }
    }
    return formatFileRef(res, item.att.name)
  }

  const uploadFilePreferringHttp = async (item: PreparedAttachment): Promise<string> => {
    if (item.decodedBytes <= MAX_DASHBOARD_HTTP_FILE_BYTES) {
      try {
        return await uploadViaHttpFile(item)
      } catch (httpError) {
        const isHttpUploadUnsupported = httpError instanceof DashboardError && httpError.code === 'upload-unsupported'
        if (hasError || run.cancelled || uploadAbort.signal.aborted ||
            (httpError instanceof DashboardError && httpError.status === 401) ||
            isAuthChangedError(httpError) ||
            (!isHttpUploadUnsupported && isUnsupportedRpcError(httpError))) {
          throw httpError
        }
        return sendWsFileAttachDataUrl(item)
      }
    }
    return sendWsFileAttachDataUrl(item)
  }

  const attachLargeImageLegacy = async (item: PreparedAttachment): Promise<string> => {
    let dataUrl: string | undefined = toDataUrl(item)
    let uploaded: JsonRecord | undefined
    const uploadTimeoutMs = dashboardUploadTimeoutMs(item.decodedBytes)
    try {
      uploaded = await onDashboard(
        id,
        (base, token) => uploadDashboardChatImage(
          base, token, profile, dataUrl!, item.att.name, uploadAbort.signal, undefined, uploadTimeoutMs
        ),
        undefined,
        assertNotCancelled
      )
    } catch (error) {
      if (!run.cancelled && error instanceof DashboardError && [404, 405, 501].includes(error.status)) {
        const res = await link.call(
          'image.attach_bytes',
          { ...scope, session_id: runtime, content_base64: item.b64, filename: item.att.name },
          uploadTimeoutMs,
          MAX_DASHBOARD_ATTACHMENT_WS_FRAME_BYTES
        )
        return str(res.text) || `[User attached image: ${item.att.name}]`
      }
      throw error
    } finally {
      dataUrl = undefined
    }
    const uploadedPath = str(uploaded.path)
    if (!uploadedPath) throw new DashboardError('网关未返回上传后的图片路径', 502)
    const res = await link.call('image.attach', { ...scope, session_id: runtime, path: uploadedPath })
    return str(res.text) || `[User attached image: ${item.att.name}]`
  }

  const worker = async () => {
    while (true) {
      if (hasError || run.cancelled) return
      const index = nextIndex++
      if (index >= items.length) return
      const item = items[index]!
      try {
        if (item.isPdf) {
          const uploadTimeoutMs = dashboardUploadTimeoutMs(item.decodedBytes)
          if (canonical) {
            try {
              results[index] = { kind: 'file', value: await uploadFilePreferringHttp(item) }
            } catch (error) {
              if (!run.cancelled && isUnsupportedRpcError(error) && item.decodedBytes <= MAX_DASHBOARD_PDF_WS_BYTES) {
                const res = await link.call(
                  'pdf.attach',
                  { ...scope, session_id: runtime, content_base64: item.b64, filename: item.att.name },
                  uploadTimeoutMs,
                  MAX_DASHBOARD_ATTACHMENT_WS_FRAME_BYTES
                )
                results[index] = { kind: 'file', value: formatFileRef(res, item.att.name) }
              } else {
                throw error
              }
            }
          } else if (item.decodedBytes <= MAX_DASHBOARD_PDF_WS_BYTES) {
            try {
              const res = await link.call(
                'pdf.attach',
                { ...scope, session_id: runtime, content_base64: item.b64, filename: item.att.name },
                uploadTimeoutMs,
                MAX_DASHBOARD_ATTACHMENT_WS_FRAME_BYTES
              )
              results[index] = { kind: 'file', value: formatFileRef(res, item.att.name) }
            } catch (error) {
              if (run.cancelled || !isPdfAttachFallbackError(error)) throw error
              if (item.decodedBytes <= MAX_DASHBOARD_HTTP_FILE_BYTES) {
                try {
                  results[index] = { kind: 'file', value: await uploadViaHttpFile(item) }
                } catch (httpError) {
                  if (hasError || run.cancelled || uploadAbort.signal.aborted ||
                      (httpError instanceof DashboardError && httpError.status === 401) ||
                      isAuthChangedError(httpError)) {
                    throw httpError
                  }
                  results[index] = { kind: 'file', value: await sendWsFileAttachDataUrl(item) }
                }
              } else {
                results[index] = { kind: 'file', value: await sendWsFileAttachDataUrl(item) }
              }
            }
          } else {
            results[index] = { kind: 'file', value: await sendWsFileAttachDataUrl(item) }
          }
        } else if (item.isImage) {
          const uploadTimeoutMs = dashboardUploadTimeoutMs(item.decodedBytes)
          if (canonical) {
            try {
              const res = item.decodedBytes > MAX_DASHBOARD_WS_ATTACHMENT_BYTES
                ? await link.call(
                    'image.attach_bytes',
                    { ...scope, session_id: runtime, content_base64: item.b64, filename: item.att.name },
                    uploadTimeoutMs,
                    MAX_DASHBOARD_ATTACHMENT_WS_FRAME_BYTES
                  )
                : await link.call('image.attach_bytes', {
                    ...scope, session_id: runtime, content_base64: item.b64, filename: item.att.name
                  }, uploadTimeoutMs)
              const stagedImage = extractStagedImage(res)
              results[index] = {
                kind: 'image',
                value: str(res.text) || `[User attached image: ${item.att.name}]`,
                ...(stagedImage ? { stagedImage } : {})
              }
            } catch (error) {
              const isInvalidParamsLike = error instanceof DashboardError && (
                error.code === 'invalid_params' ||
                (error.status === 4001 && !error.code)
              )
              const canFallbackFile = !run.cancelled && (
                isUnsupportedRpcError(error) ||
                (error instanceof DashboardError && (
                  error.status === 413 ||
                  error.status === 4018 ||
                  (isInvalidParamsLike && (
                    item.decodedBytes > MAX_DASHBOARD_HTTP_IMAGE_BYTES ||
                    !/^image\/(png|jpeg|gif|webp)$/i.test(item.mime)
                  ))
                ))
              )
              if (!canFallbackFile) throw error
              try {
                results[index] = { kind: 'file', value: await uploadFilePreferringHttp(item) }
              } catch (fileError) {
                if (!run.cancelled && item.decodedBytes > MAX_DASHBOARD_WS_ATTACHMENT_BYTES && isUnsupportedRpcError(fileError)) {
                  results[index] = { kind: 'image', value: await attachLargeImageLegacy(item) }
                } else {
                  throw fileError
                }
              }
            }
          } else if (item.decodedBytes <= MAX_DASHBOARD_WS_ATTACHMENT_BYTES) {
            const res = await link.call('image.attach_bytes', {
              ...scope, session_id: runtime, content_base64: item.b64, filename: item.att.name
            }, uploadTimeoutMs)
            results[index] = { kind: 'image', value: str(res.text) || `[User attached image: ${item.att.name}]` }
          } else {
            results[index] = { kind: 'image', value: await attachLargeImageLegacy(item) }
          }
        } else if (item.decodedBytes <= MAX_DASHBOARD_WS_ATTACHMENT_BYTES) {
          results[index] = { kind: 'file', value: await sendWsFileAttachDataUrl(item) }
        } else if (item.decodedBytes <= MAX_DASHBOARD_HTTP_FILE_BYTES) {
          try {
            results[index] = { kind: 'file', value: await uploadViaHttpFile(item) }
          } catch (error) {
            if (!run.cancelled && error instanceof DashboardError && [404, 405, 501, 413].includes(error.status)) {
              results[index] = { kind: 'file', value: await sendWsFileAttachDataUrl(item) }
            } else {
              throw error
            }
          }
        } else {
          results[index] = { kind: 'file', value: await sendWsFileAttachDataUrl(item) }
        }
      } catch (error) {
        if (!hasError) {
          hasError = true
          firstError = error
          uploadAbort.abort()
        }
        return
      }
    }
  }

  const maxConcurrency = totalDecodedBytes > 48 * 1024 * 1024 ? 1
    : totalDecodedBytes > 24 * 1024 * 1024 ? 2
      : ATTACHMENT_UPLOAD_CONCURRENCY
  try {
    const workerCount = Math.min(maxConcurrency, items.length)
    await Promise.all(Array.from({ length: workerCount }, worker))
  } finally {
    if (typeof offClose === 'function') offClose()
  }
  if (run.cancelled) throw new DashboardError('已取消发送', 0, 'aborted')
  if (hasError) throw firstError

  const fileRefs: string[] = []
  const imageNotes: string[] = []
  const stagedImages: Array<{ path: string; mime: string }> = []
  for (const entry of results) {
    if (entry.kind === 'image') {
      imageNotes.push(entry.value)
      if (entry.stagedImage && stagedImages.length < 10) {
        stagedImages.push(entry.stagedImage)
      }
    } else {
      fileRefs.push(entry.value)
    }
  }
  return { fileRefs, imageNotes, stagedImages }
}

function createUsageObserver(
  observe: (details: HermesSessionDetails) => void,
  getCurrentModelId: () => string | undefined
) {
  let lastExactCacheHit: ReturnType<typeof exactCacheHit>
  return {
    resetOnModelChange(reportedModel: string) {
      const previousModel = lastExactCacheHit?.model || getCurrentModelId()
      if (reportedModel && previousModel && reportedModel !== previousModel) lastExactCacheHit = undefined
    },
    resetOnCompact() {
      lastExactCacheHit = undefined
    },
    observeUsage(usage: JsonRecord, counters = usage) {
      // The nested status-bar view omits the cache counters carried by the same event.
      const prompt = count(usage.prompt ?? usage.prompt_tokens)
      const calls = count(usage.calls ?? usage.api_calls)
      const model = str(usage.model)
      const conflicts = (sample: NonNullable<ReturnType<typeof exactCacheHit>>) =>
        (prompt !== undefined && sample.prompt !== prompt) ||
        (calls !== undefined && sample.calls !== undefined && sample.calls !== calls) ||
        (model && sample.model && sample.model !== model)
      const outer = counters === usage ? undefined : exactCacheHit(counters)
      let exact = exactCacheHit(usage) ?? (outer && !conflicts(outer) ? outer : undefined)
      if (!exact && lastExactCacheHit) {
        const rounded = metric(usage.cache_hit_pct, 100)
        // A rounded update can represent the same sample, including Python's ties-to-even rounding.
        const roundedMatches = rounded !== undefined && Number.isInteger(rounded) &&
          Math.abs(lastExactCacheHit.percent - rounded) <= 0.5
        if (conflicts(lastExactCacheHit) || (rounded !== undefined && !roundedMatches && rounded !== lastExactCacheHit.percent)) {
          lastExactCacheHit = undefined
        } else if (roundedMatches && prompt === lastExactCacheHit.prompt && calls !== undefined && calls === lastExactCacheHit.calls) {
          exact = lastExactCacheHit
        }
      }
      if (exact) lastExactCacheHit = exact
      observe(contextDetails(usage, exact?.percent))
    }
  }
}

export async function sendDashboardMessage(req: Send, cb: DashboardStreamCallbacks): Promise<HermesSendResult> {
  const startedAt = performance.now()
  const id = req.accountId
  const pendingPolicy = policyMutations.get(id)
  if (pendingPolicy) {
    await pendingPolicy.catch(() => undefined)
  }
  const { attachments, rawText } = validateSendRequest(id, req)
  const initialAccount = account(id)
  const scope = { profile: initialAccount.dashboardProfile || 'default' }
  let fileOwner = initialAccount.dashboardGroup || credentialOwner(id)
  let fileRevision = getHermesAccountRevision(id)
  let fileOwnerRevision = getHermesAccountRevision(fileOwner)

  let markReady!: (ready: boolean) => void
  let markLegacyActivity: (() => void) | undefined
  const ready = new Promise<boolean>(resolve => { markReady = resolve })
  const run: Active = {
    requestId: req.requestId, botId: req.botId, sourceSessionId: req.sessionId,
    sourceSessionKey: req.sessionKey, pending: new Map(), clarifyGenerations: new Map(),
    approvalQueueIds: new Map(), approvalGenerations: new Map(),
    toolDetails: new Map(), cancelled: false, ready
  }
  active.set(id, run)

  let sessionId = req.sessionId
  let text = ''
  let openReasoning: { closing: string; contentStart: number; scanPos: number; hasContent: boolean } | undefined
  let segment: number | undefined
  let wireOffset = 0
  let draftVersion = 0
  let checkpointPrefix = ''
  const sealedText: string[] = []
  let lastSealedSegment: number | undefined
  let hasReasoning = false
  const tools = new Map<string, MuseToolCallView>()
  // Run-local provenance of the cached detail, never inferred from a later text prefix.
  const clippedStructuredArgs = new Set<string>()
  const messageId = randomUUID()
  let timer: ReturnType<typeof setTimeout> | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let subagentTimer: ReturnType<typeof setInterval> | undefined
  let textPublishTimer: ReturnType<typeof setTimeout> | undefined
  let stopReceivingFrames: (() => void) | undefined
  let accepted = false

  try {
    const firstSocket = await takeSendSocketWithInfo(id)
    let link = run.socket = firstSocket.link
    if (run.cancelled) throw new DashboardError('已取消发送', 0, 'aborted')
    fileOwner = credentialOwner(id)
    fileRevision = getHermesAccountRevision(id)
    fileOwnerRevision = getHermesAccountRevision(fileOwner)
    const currentLogin = watchDashboardBinding(id)
    const detailsLoginCurrent = run.detailsLoginCurrent = () => !run.cancelled && currentLogin()
    const publishSessionDetails = (targetSessionId: string, details: HermesSessionDetails) => {
      if (cb.onSessionDetails && active.get(id) === run && detailsLoginCurrent()) cb.onSessionDetails(targetSessionId, details)
    }

    let targetSessionId = sessionId
    let createDispatched = false
    const probeActiveTurn = (target: string) =>
      link.call('session.active_list', scope, 1500).then(snapshot => activeTurnRow(snapshot, target), () => undefined)
    const mountSession = async () => {
      if (!targetSessionId && !req.sessionKey) targetSessionId = (await listSessions(id, link, 200, true))[0]?.id
      if (run.cancelled) throw new DashboardError('已取消发送', 0, 'aborted')
      if (!currentLogin()) throw new DashboardError('Hermes 登录已更改，消息尚未发送', 409)
      const draft = targetSessionId?.startsWith('draft_')
        ? drafts.get(id)?.get(targetSessionId) ?? { id: targetSessionId, title: '临时对话', model: undefined }
        : undefined
      const storedTarget = targetSessionId && !draft ? shortId(targetSessionId) : undefined
      assertLoginActive(fileOwner)
      if (link.isOpen === false) throw new DashboardError('Hermes Dashboard 会话连接已关闭')
      // session.create has no idempotency key. After dispatch a lost reply cannot
      // distinguish a failed write from a successfully created conversation.
      createDispatched = !storedTarget
      // Only initial main-chat creation (no draft and no legacy sessionKey, after
      // mainOnly discovery confirmed no Bot Chat exists) and explicit 'Bot Chat'
      // drafts carry title: 'Bot Chat'. Ordinary side/new-chat drafts omit title
      // so the gateway auto-titles them.
      const explicitBotChatTitle = (draft ? draft.title === 'Bot Chat' : !req.sessionKey) ? 'Bot Chat' : undefined
      const mounting = storedTarget
        ? link.call('session.resume', { ...scope, session_id: storedTarget, omit_messages: true })
        : link.call('session.create', {
            ...scope,
            source: 'gui',
            ...(explicitBotChatTitle ? { title: explicitBotChatTitle } : {}),
            follow_profile_config: true
          })
      // Start the ordinary Steer probe in parallel with resume.
      const liveTurn = req.dashboardSteerOnBusy === true && !attachments.length && storedTarget
        ? probeActiveTurn(storedTarget) : undefined
      const response = await mounting
      return { draft, storedTarget, liveTurn, response }
    }

    let mounted: Awaited<ReturnType<typeof mountSession>>
    for (let attempt = 0; ; attempt++) {
      try {
        mounted = await mountSession()
        break
      } catch (error) {
        if (!detailsLoginCurrent() || !(error instanceof DashboardError)) throw error
        // Only an explicit token_expired from session.resume identifies a
        // stale socket grant. Never replay a create or retry a login denial.
        if (error.status === 401) {
          if (!error.socketTokenExpired || !targetSessionId || createDispatched) throw error
        } else if (error.code !== 'ws-timeout' && link.isOpen && !/连接中断|已关闭/.test(error.message)) {
          throw error
        }
        if (createDispatched) {
          throw new DashboardError('未能确认会话是否已创建，消息尚未发送。请先刷新会话列表。', error.status, 'session-create-unconfirmed')
        }
        if (attempt || !firstSocket.reused) throw error
        assertLoginActive(fileOwner)
        link.close()
        link = run.socket = await openFreshSendSocket(id)
      }
    }
    sessionId = targetSessionId
    const { draft, storedTarget, liveTurn, response } = mounted
    if (run.cancelled) throw new DashboardError('已取消发送', 0, 'aborted')
    const runtime = str(response.session_id)
    const canonical = Boolean(str(response.subscription_id))
    // Listings already resolve aliases. A resume must identify the selected
    // stored conversation before any model updates, uploads or submission.
    const mountedSessionId = str(response.stored_session_id) || str(response.session_key)
    if (storedTarget && mountedSessionId && mountedSessionId !== storedTarget) {
      throw new DashboardError('网关返回了其他会话，消息尚未发送。请刷新会话列表。', 409, 'session-mismatch')
    }
    // A legacy sidecar can resume an idle copy of a running conversation.
    // Check before changing its settings, even if attachments rule out Steer.
    const hasTurnPreset = Boolean(
      req.dashboardModel ||
      req.dashboardReasoningEffort ||
      (req.dashboardModel === undefined && (req.model || initialAccount.model))
    )
    const legacyTurn = !canonical && storedTarget && (liveTurn ?? (hasTurnPreset && probeActiveTurn(storedTarget)))
    if (response.running === true || response.inflight || (legacyTurn && await legacyTurn)) {
      throw new DashboardError('当前会话上一轮仍在运行，本条消息尚未提交。', 409, 'session-busy', storedTarget)
    }
    if (run.cancelled) throw new DashboardError('已取消发送', 0, 'aborted')
    sessionId = mountedSessionId
    if (!runtime || !sessionId) throw new DashboardError('Hermes Dashboard 没有返回可用的会话 ID')
    const storedSessionId = sessionId
    run.runtime = runtime
    run.storedSessionId = sessionId
    run.authorityEpoch = count(response.authority_epoch)
    run.model = sessionInfoModel(obj(response.info))
    const noticeScope = req.sessionId && !req.sessionId.startsWith('draft_') ? req.sessionId : sessionId
    const observe = (details: HermesSessionDetails) => {
      if (!details.usage && !details.totals && !details.performance && !details.compressionCount && !details.compaction) return
      run.details = mergeContextDetails(run.details, details)
      publishSessionDetails(noticeScope, details)
    }
    const usageObserver = createUsageObserver(observe, () => run.model?.id)
    usageObserver.observeUsage(obj(obj(response.info).usage))
    {
      const infoObj = obj(response.info)
      const initialCwd = str(infoObj.cwd || response.cwd).trim() || undefined
      const initialTitle = str(infoObj.title).trim() || undefined
      const initialTodoState = obj(response.todo_state)
      const initialTodos = Array.isArray(initialTodoState.todos) ? normalizeTodoItems(initialTodoState.todos) : undefined
      const initialQueueHeld = typeof response.queue_held === 'boolean'
        ? response.queue_held
        : (typeof infoObj.queue_held === 'boolean' ? infoObj.queue_held : undefined)
      if (initialCwd || initialTitle || initialTodos !== undefined || initialQueueHeld !== undefined) {
        publishSessionDetails(noticeScope, {
          ...(initialCwd ? { cwd: initialCwd } : {}),
          ...(initialTitle ? { title: initialTitle } : {}),
          ...(initialTodos !== undefined ? { todos: initialTodos, ...(count(initialTodoState.revision) !== undefined ? { todoRevision: count(initialTodoState.revision) } : {}) } : {}),
          ...(initialQueueHeld !== undefined ? { queueHeld: initialQueueHeld } : {})
        })
      }
    }

    // A successful session.create is independent of prompt acceptance. Preserve
    // the confirmed target for a retry or the next queued message on this login.
    const withCreatedSession = (error: unknown) => {
      if (storedTarget || !detailsLoginCurrent() || !(error instanceof DashboardError) || error.code === 'aborted') return error
      if (draft) drafts.get(id)?.delete(draft.id)
      return new DashboardError(error.message, error.status, error.code, shortId(storedSessionId), error.meta, error.socketTokenExpired)
    }
    let prepared: Awaited<ReturnType<typeof uploadDashboardAttachments>>
    try {
      await configureTurnModelAndReasoning(id, link, scope, runtime, req, initialAccount, draft, run, {
        canonical,
        storedSessionId,
        fileRevision,
        revision: count(response.revision),
        executionGeneration: count(response.execution_generation)
      })
      if (run.cancelled) throw new DashboardError('已取消发送', 0, 'aborted')
      prepared = await uploadDashboardAttachments(id, link, scope, runtime, attachments, run, canonical)
    } catch (error) {
      throw withCreatedSession(error)
    }
    const { fileRefs, imageNotes, stagedImages } = prepared
    const promptText = [rawText, ...fileRefs].filter(Boolean).join('\n\n') || imageNotes.join('\n') || '请查看附件'

    let syncIdleTimer: (() => void) | undefined
    run.emit = () => {
      syncIdleTimer?.()
      cb.onApprovals?.([...run.pending.values()], sessionId, listLiveClarifies(run))
    }
    let admissionId = ''
    let forwarded = false
    let sendTiming: HermesSessionDetails['sendTiming']
    const recordWork = (kind: HermesSendWork, elapsedMs?: number) => {
      const next = withFirstHermesSendWork(sendTiming, kind, elapsedMs)
      if (next !== sendTiming) {
        sendTiming = next
        publishSessionDetails(storedSessionId, { sendTiming })
      }
    }
    const earlyFrames = bufferTurnEvents()
    let acceptObserved!: (receipt: JsonRecord) => void
    const observedAdmission = new Promise<JsonRecord>(resolve => { acceptObserved = resolve })
    let toolVersion = 0
    let lastPublished = { text: '', toolVersion: 0, hasReasoning: false }
    let lastPublishedAt = 0
    let compacting = false
    let phase: 'thinking' | 'working' | 'responding' = 'thinking'
    let subagentList: HermesSubagentView[] = []
    let liveStreamSubagents: HermesSubagentView[] = []
    let confirmedSubagents = 0
    let subagentFetching = false
    let rosterUnavailable = false
    const hasDelegationInFlight = () => [...tools.values()].some(tool => tool.name === 'delegate_task' && tool.status === 'running')
    const emitPhase = () => {
      const delegated = mergeSubagents(
        [...tools.values()].flatMap(tool => tool.delegations ?? []),
        liveStreamSubagents
      )
      const { items, count: liveCount } = scopeHermesSubagentRoster(delegated, subagentList)
      confirmedSubagents = liveCount
      cb.onActivity?.({
        code: compacting ? 'compacting' : phase, busy: true, subagents: liveCount,
        ...(items.length ? { subagentList: items } : {})
      }, sessionId)
    }
    const refreshSubagents = async () => {
      if (rosterUnavailable || subagentFetching || run.cancelled || !runtime) return
      subagentFetching = true
      try {
        const res = await link.call('subagent.list', { ...scope, session_id: runtime }, 4_000).catch(error => {
          rosterUnavailable = error instanceof DashboardError && [-32601, 404, 405, 501].includes(error.status)
          return undefined
        })
        if (active.get(id) !== run || run.cancelled) return
        if (res && !Array.isArray(res.subagents)) rosterUnavailable = true
        const mapped = Array.isArray(res?.subagents) ? mapDashboardSubagents(res.subagents) : []
        if (!sameSubagentViews(mapped, subagentList)) {
          subagentList = mapped
          if (accepted) emitPhase()
        }
      } finally {
        subagentFetching = false
        if ((rosterUnavailable || !hasDelegationInFlight() && !confirmedSubagents) && subagentTimer) {
          clearInterval(subagentTimer)
          subagentTimer = undefined
        }
      }
    }
    const ensureSubagentPoll = () => {
      if (rosterUnavailable) return
      subagentTimer ??= setInterval(() => void refreshSubagents(), 2_000)
      void refreshSubagents()
    }
    const setPhase = (next: typeof phase) => {
      if (phase === next) return
      phase = next
      if (accepted && !compacting) emitPhase()
    }
    const dropBreak = (raw: string) => checkpointPrefix ? raw.replace(/^\n\n/, '') : raw
    const withoutCheckpoint = (raw: string) => dropBreak(checkpointPrefix && raw.startsWith(checkpointPrefix)
      ? raw.slice(checkpointPrefix.length) : raw)

    const publish = (raw: string, done: boolean) => {
      clearTimeout(textPublishTimer)
      textPublishTimer = undefined
      const parts = splitHermesReasoning(raw)
      if (parts.reasoning) hasReasoning = true
      const assembled = [...sealedText, dropBreak(parts.text)].filter(Boolean).join('\n\n')
      const visible = visibleHermesReplyText(assembled, !done)
      const { text: replyText, media } = done ? extractInlineDataUrlImages(visible) : { text: visible, media: undefined }
      if (!done && replyText === lastPublished.text && toolVersion === lastPublished.toolVersion &&
          hasReasoning === lastPublished.hasReasoning) return
      lastPublished = { text: replyText, toolVersion, hasReasoning }
      lastPublishedAt = performance.now()
      const activity = [...tools.values()]
      if (hasReasoning) activity.unshift(hermesReasoningItem(messageId + '-reasoning', undefined, done))
      const result = { messageId, sessionId, text: replyText, tools: activity, media,
        ...(done && isHermesSilenceMarker(assembled) ? { silent: true } : {}) }
      if (sessionId && (replyText.includes('/') || liveStudyFiles.has(messageId))) {
        const paths = hermesStudyFileReferences(replyText, scope.profile)
        if (paths.length) {
          liveStudyFiles.set(messageId, { accountId: id, owner: fileOwner, revision: fileRevision,
            ownerRevision: fileOwnerRevision, sessionId, paths })
          if (liveStudyFiles.size > 256) liveStudyFiles.delete(liveStudyFiles.keys().next().value!)
        } else if (done) {
          liveStudyFiles.delete(messageId)
        }
      }
      cb.onDelta({ ...result, done })
      if (!result.silent && sendTiming && !sendTiming.response && (replyText.trim() || media?.length || done)) {
        const hasContent = Boolean(replyText.trim() || media?.length)
        sendTiming = { ...sendTiming, response: hasContent ? (done ? 'complete' : 'streamed') : 'empty',
          ...(hasContent ? { firstContentMs: Math.round(performance.now() - startedAt) } : {}) }
        publishSessionDetails(storedSessionId, { sendTiming })
      }
      return result
    }
    const flushText = () => {
      if (!run.cancelled && active.get(id) === run && detailsLoginCurrent()) publish(text, false)
    }
    const publishText = () => {
      const wait = 40 - (performance.now() - lastPublishedAt)
      if (!lastPublished.text || wait <= 0) flushText()
      else textPublishTimer ??= setTimeout(flushText, Math.ceil(wait))
    }
    const sealCheckpoint = (prefix: string) => {
      const parts = splitHermesReasoning(dropBreak(prefix))
      const visible = parts.text.trimEnd()
      if (!visible.trim()) return
      if (parts.reasoning) hasReasoning = true
      sealedText.push(visible)
      checkpointPrefix += prefix
      text = text.slice(prefix.length)
      openReasoning = undefined
      draftVersion += 1
      if (!text) setPhase('thinking')
      if (accepted) publish(text, false)
    }
    run.stageRedirectCheckpoint = () => {
      const before = text
      const version = draftVersion
      return () => {
        // The first new tokens may arrive before the RPC reply. Seal only what
        // was already visible, unless the gateway has sealed this draft itself.
        if (draftVersion === version && text.startsWith(before)) sealCheckpoint(before)
      }
    }

    const applyToolEvent = (type: string, data: JsonRecord, elapsedMs?: number) => {
      const toolId = str(data.tool_id) || str(data.tool_call_id)
      if (!toolId || (tools.size >= 200 && !tools.has(toolId))) return
      if (type === 'tool.start') recordWork('tool', elapsedMs)
      const previous = tools.get(toolId)
      const done = type === 'tool.complete'
      const result = obj(data.result)
      const status = done ? (data.is_error === true || result.error || result.success === false ? 'errored' : 'completed') : previous?.status || 'running'
      const name = str(data.name) || str(data.tool_name) || previous?.name || '工具'
      const summary = !done ? previous?.summary : undefined
      tools.set(toolId, { id: toolId, name, status, ...(summary ? { summary } : {}) })
      if (previous?.name !== name || previous?.status !== status || previous?.summary !== summary) toolVersion += 1
      if (done && Array.isArray(data.todos)) {
        const todos = normalizeTodoItems(data.todos)
        const todoRevision = count(data.revision)
        publishSessionDetails(noticeScope, {
          todos,
          ...(todoRevision !== undefined ? { todoRevision } : {})
        })
      }
      const prevDetail = run.toolDetails.get(toolId)
      const providedInfo = parseAndFormatToolArguments(data.args ?? data.arguments)
      const providedArgs = providedInfo.formatted
      const argsTextInfo = providedArgs === undefined || providedArgs === '{}'
        ? parseAndFormatToolArguments(data.args_text)
        : undefined
      const freshArgsInfo = providedArgs !== undefined && providedArgs !== '{}'
        ? providedInfo
        : argsTextInfo?.formatted !== undefined
          ? argsTextInfo
          : undefined
      const freshArgs = freshArgsInfo?.formatted
      const fromCache = freshArgs === undefined && prevDetail?.arguments !== undefined
      const nextArgs = freshArgs ?? prevDetail?.arguments ?? providedArgs ?? formatDetailValue(data.preview ?? data.context)
      const cachedArgs = nextArgs?.slice(0, 48_000)
      if (!fromCache) {
        clippedStructuredArgs.delete(toolId)
        if (name === 'delegate_task' && nextArgs && cachedArgs !== nextArgs && freshArgsInfo?.isStructured) {
          clippedStructuredArgs.add(toolId)
        }
      }
      let rawOutSource: unknown
      let nextOut: string | undefined
      if (done) {
        for (const candidate of [data.result_text, data.result, data.summary]) {
          const formatted = formatDetailValue(candidate)
          if (formatted !== undefined) {
            rawOutSource = candidate
            nextOut = formatted
            break
          }
        }
      }
      const delegateOutput = nextOut !== undefined ? rawOutSource : prevDetail?.output
      nextOut ??= prevDetail?.output
      const handle = name === 'terminal' ? prevDetail?.backgroundProcessId ??
        (done ? backgroundHandle(data.result) ?? backgroundHandle(data.result_text) : undefined) : undefined
      if (name === 'delegate_task') {
        const delegateInput = freshArgsInfo !== undefined
          ? freshArgsInfo.parsed
          : fromCache
            ? prevDetail?.arguments
            : providedArgs !== undefined
              ? providedInfo.parsed
              : (data.preview ?? data.context)
        const delegations = delegatedTasks(toolId, delegateInput, delegateOutput, status, fromCache && clippedStructuredArgs.has(toolId))
        tools.set(toolId, { id: toolId, name, status, delegations })
        if (!sameSubagentViews(previous?.delegations, delegations)) toolVersion++
      }
      run.toolDetails.set(toolId, {
        ...(handle && { backgroundProcessId: handle }),
        id: toolId,
        name,
        status,
        ...(cachedArgs ? { arguments: cachedArgs } : {}),
        ...(nextOut ? { output: nextOut.slice(0, 48_000) } : {})
      })
      run.runningTool = [...tools.values()].some(tool => tool.status === 'running')
      if (name === 'delegate_task') ensureSubagentPoll()
      setPhase(done && !run.runningTool ? 'thinking' : 'working')
      if (accepted) {
        if (name === 'delegate_task') emitPhase()
        publish(text, false)
      }
    }

    const REASONING_OPEN_RE = /^<(think|thinking|reasoning|analysis)>/i
    const REASONING_OPEN_TAGS = ['<think>', '<thinking>', '<reasoning>', '<analysis>']
    const hasVisibleDeltaAfterReasoning = (chunkLen: number): boolean => {
      if (openReasoning) {
        const from = Math.max(openReasoning.contentStart, text.length - chunkLen - openReasoning.closing.length + 1)
        const closeAt = text.slice(from).toLowerCase().indexOf(openReasoning.closing)
        const contentEnd = closeAt >= 0 ? from + closeAt : text.length
        if (!openReasoning.hasContent && contentEnd > openReasoning.scanPos && text.slice(openReasoning.scanPos, contentEnd).trim() !== '') {
          openReasoning.hasContent = true
          hasReasoning = true
        }
        if (closeAt < 0) {
          openReasoning.scanPos = text.length
          return false
        }
        openReasoning = undefined
        return splitHermesReasoning(text).text.trim() !== ''
      }
      const trimmedStart = text.trimStart()
      if (!trimmedStart) return false
      if (!trimmedStart.startsWith('<')) return true
      const leadingWs = text.length - trimmedStart.length
      const opening = REASONING_OPEN_RE.exec(trimmedStart.slice(0, 20))
      if (opening) {
        const closing = '</' + opening[1]!.toLowerCase() + '>'
        const contentStart = leadingWs + opening[0].length
        const end = text.slice(contentStart).toLowerCase().indexOf(closing)
        if (end < 0) {
          const hasContent = text.slice(contentStart).trim() !== ''
          if (hasContent) hasReasoning = true
          openReasoning = { closing, contentStart, scanPos: text.length, hasContent }
          return false
        }
        return splitHermesReasoning(text).text.trim() !== ''
      }
      if (trimmedStart.length < 12 && REASONING_OPEN_TAGS.some(tag => tag.startsWith(trimmedStart.toLowerCase()))) {
        return false
      }
      return true
    }

    const IDLE_TIMEOUT_MS = 10 * 60_000
    let final: JsonRecord | undefined
    let sessionError: DashboardError | undefined
    let receiveFrame: (frame: JsonRecord, elapsedMs?: number) => void
    const completed = new Promise<JsonRecord>((resolve, reject) => {
      syncIdleTimer = () => {
        if (timer) {
          clearTimeout(timer)
          timer = undefined
        }
        if (run.pending.size > 0 || (run.clarifies?.size ?? 0) > 0) return
        timer = setTimeout(
          () => reject(new DashboardError('等待 Hermes 回复超时，请先查看会话历史再重试', 408)),
          IDLE_TIMEOUT_MS
        )
      }
      syncIdleTimer()
      link.onClose(() => reject(new DashboardError(
        run.cancelled ? '已取消发送' : 'Hermes 连接中断，请先查看会话历史再重试',
        0,
        run.cancelled ? 'aborted' : undefined
      )))
      receiveFrame = (frame, elapsedMs) => {
        const params = obj(frame.params)
        const payload = obj(params.payload)
        const frameAdmission = str(params.admission_id)
        if (admissionId && frameAdmission && frameAdmission !== admissionId) return
        if (!matchesTurnFrameSession(frame, params, payload, runtime, storedSessionId)) return
        syncIdleTimer?.()
        if (frame.method === 'event' && params.type === 'request.cancel') {
          const cancelId = str(payload.id)
          const clearedApproval = clearLiveApproval(run, cancelId)
          const clearedClarify = clearLiveClarify(run, cancelId)
          if (clearedApproval || clearedClarify) run.emit?.()
          return
        }
        if (frame.method === 'event' && params.type === 'approval.cancelled') {
          const cleared = arr(payload.request_ids).map(str).filter(Boolean).map(reqId => clearLiveApproval(run, reqId))
          if (cleared.includes(true)) run.emit?.()
          return
        }
        if (frame.method === 'approval' && typeof frame.id === 'string') {
          const existing = run.pending.has(frame.id)
          const approval = gatewayApproval(params, frame.id, false)
          if (!approval) link.reply(frame.id)
          else if (!existing && (run.sending || accepted) && run.pending.size < 32) {
            run.pending.set(frame.id, approval)
            const queueId = str(params.request_id)
            if (queueId) run.approvalQueueIds.set(frame.id, queueId)
            if (accepted) run.emit?.()
          }
        } else if (frame.method === 'clarify' && typeof frame.id === 'string') {
          if (str(params.session_id) !== runtime) {
            link.reply(frame.id)
          } else {
            const clarify = normalizeGatewayClarify(frame, params, storedSessionId, 'live')
            if (!clarify) {
              link.reply(frame.id)
            } else if ((run.sending || accepted) && (run.clarifies?.size ?? 0) < 32) {
              setLiveClarify(run, clarify)
              if (accepted) run.emit?.()
            }
          }
        } else if (typeof frame.id === 'string') {
          link.reply(frame.id) // Unsupported secret/privilege/device requests fail closed.
        } else if (frame.method === 'event') {
          const data = payload
          const eventType = str(params.type)
          const executionEvent = /^(message|reasoning|thinking|tool)\./.test(eventType)
          if (!canonical && !forwarded && !admissionId && run.submitted && accepted) {
            if (eventType === 'message.complete') run.legacyStreaming = false
            else if (/^(message\.delta|thinking\.delta|reasoning\.delta|tool\.start)$/.test(eventType)) {
              run.legacyStreaming = true
              markLegacyActivity?.()
            }
          }
          if (admissionId && !forwarded && executionEvent && frameAdmission !== admissionId) return
          if (forwarded && eventType === 'message.start') {
            run.forwardedStarted = true
            markReady(true)
          }
          if (forwarded && !run.forwardedStarted && executionEvent && eventType !== 'message.complete') return
          if (eventType !== 'session.info' && (!admissionId || frameAdmission === admissionId)) {
            run.executionGeneration ??= count(params.execution_generation) ?? count(data.execution_generation)
          }
          if (!run.submitted && !forwarded && admissionId && frameAdmission === admissionId &&
              /^(message\.(start|delta)|reasoning\.|thinking\.|tool\.)/.test(eventType)) {
            run.submitted = true
            markReady(true)
          }
          if (canonical && (eventType === 'approval.request' || eventType === 'approval.settled')) {
            const approvalId = str(data.prompt_id)
            const generation = count(data.execution_generation)
            if (!run.submitted || run.cancelled || !approvalId || generation === undefined ||
                generation !== run.executionGeneration) return
            if (eventType === 'approval.settled') {
              if (run.approvalGenerations.get(approvalId) === generation && clearLiveApproval(run, approvalId)) run.emit?.()
              return
            }
            if (data.kind !== 'approval' || run.pending.has(approvalId) || run.pending.size >= 32) return
            const hasEdit = data.edit !== null && typeof data.edit === 'object' && !Array.isArray(data.edit)
            const approvalKind = str(data.approval_kind) || (
              hasEdit ? 'edit' : str(data.path).trim() ? 'access' : str(data.host).trim() ? 'network' : 'command'
            )
            const approval = gatewayApproval({ ...data, kind: approvalKind }, approvalId, false)
            if (approval) {
              run.pending.set(approvalId, approval)
              run.approvalGenerations.set(approvalId, generation)
              run.emit?.()
              void link.call('approval.received', { ...scope, session_id: runtime, request_id: approvalId }, 4_000).catch(() => undefined)
            }
          } else if (canonical && (eventType === 'clarify.request' || eventType === 'clarify.settled')) {
            const promptId = str(data.prompt_id)
            const generation = count(data.execution_generation)
            if (!run.submitted || run.cancelled || !promptId || generation === undefined ||
                generation !== run.executionGeneration) return
            if (eventType === 'clarify.settled') {
              if (run.clarifyGenerations?.get(promptId) === generation && clearLiveClarify(run, promptId)) run.emit?.()
              return
            }
            if ((data.kind !== undefined && data.kind !== 'clarify') || run.clarifies?.has(promptId) || (run.clarifies?.size ?? 0) >= 32) return
            const clarify = normalizeGatewayClarify({ id: promptId }, data, storedSessionId, 'live')
            if (clarify) {
              setLiveClarify(run, clarify)
              ;(run.clarifyGenerations ??= new Map()).set(promptId, generation)
              run.emit?.()
            }
          } else if (eventType === 'error') {
            const errCode = str(obj(data.error_surface).code) || str(data.code) || undefined
            const surfaceText = formatGatewayErrorSurface(data.error_surface, str(data.code))
            const rawMsg = sanitizeErrorDetail(str(data.message) || str(data.error))
            const detail = surfaceText && rawMsg && !surfaceText.includes(rawMsg) && !rawMsg.includes(surfaceText)
              ? `${surfaceText}（${rawMsg}）`
              : (surfaceText || rawMsg || sanitizeErrorDetail(str(data.code)))
            const errorObj = new DashboardTurnError(
              detail ? `Hermes 会话错误（${detail}）` : 'Hermes 会话发生错误，请在 Dashboard 查看详情',
              0,
              errCode
            )
            sessionError = errorObj
            if (accepted) reject(errorObj)
          } else if (eventType === 'session.info') {
            const matched = admissionId ? arr(data.pending).map(obj).find(row =>
              row.admission_id === admissionId && (row.status === 'started' || row.status === 'queued')) : undefined
            if (run.executionGeneration === undefined && !forwarded) {
              const matchedGeneration = matched ? count(matched.execution_generation) : undefined
              const fallbackGeneration = matched?.status === 'started' || (arr(data.pending).length === 0 && data.running === true)
                ? count(data.execution_generation) ?? count(params.execution_generation) : undefined
              const gen = matchedGeneration ?? fallbackGeneration
              if (gen !== undefined) run.executionGeneration = gen
            }
            if (!run.submitted && !forwarded && matched?.status === 'started') {
              run.submitted = true
              markReady(true)
            }
            usageObserver.resetOnModelChange(str(data.model))
            run.model = sessionInfoModel(data, run.model)
            usageObserver.observeUsage(obj(data.usage))
            {
              const infoCwd = str(data.cwd).trim() || undefined
              const infoTitle = str(data.title).trim() || undefined
              const infoQueueHeld = typeof data.queue_held === 'boolean' ? data.queue_held : undefined
              if (infoCwd || infoTitle || infoQueueHeld !== undefined) {
                publishSessionDetails(noticeScope, {
                  ...(infoCwd ? { cwd: infoCwd } : {}),
                  ...(infoTitle ? { title: infoTitle } : {}),
                  ...(infoQueueHeld !== undefined ? { queueHeld: infoQueueHeld } : {})
                })
              }
            }
          } else if (eventType === 'session.title') {
            const nextTitle = str(data.title).trim()
            if (nextTitle) publishSessionDetails(noticeScope, { title: nextTitle })
          } else if (eventType === 'session.updated') {
            const operation = str(data.operation).trim() || undefined
            const nextTitle = str(data.title).trim() || undefined
            const nextCwd = str(data.cwd || obj(data.policy).cwd).trim() || undefined
            publishSessionDetails(noticeScope, {
              ...(nextTitle ? { title: nextTitle } : {}),
              ...(nextCwd ? { cwd: nextCwd } : {}),
              sessionUpdated: {
                at: Date.now(),
                ...(operation ? { operation } : {}),
                ...(nextTitle ? { title: nextTitle } : {}),
                ...(nextCwd ? { cwd: nextCwd } : {})
              }
            })
          } else if (eventType === 'todo.updated') {
            const todos = normalizeTodoItems(data.todos)
            const todoRevision = count(data.revision)
            publishSessionDetails(noticeScope, {
              todos,
              ...(todoRevision !== undefined ? { todoRevision } : {})
            })
          } else if (eventType === 'tool.progress') {
            const toolId = str(data.tool_id) || str(data.tool_call_id)
            if (toolId && (tools.has(toolId) || tools.size < 200)) {
              const previous = tools.get(toolId)
              const name = str(data.name) || previous?.name || '工具'
              const summary = formatToolProgressSummary(data) ?? previous?.summary
              tools.set(toolId, {
                ...(previous ?? { id: toolId, name, status: 'running' as const }),
                name,
                ...(summary ? { summary } : {})
              })
              if (previous?.summary !== summary || !previous) toolVersion += 1
              if (accepted) publish(text, false)
            }
          } else if (SUBAGENT_EVENT_TYPES.has(eventType)) {
            const nextLive = applySubagentStreamEvent(liveStreamSubagents, eventType, data)
            const nextSubagents = applySubagentStreamEvent(subagentList, eventType, data)
            const changed = !sameSubagentViews(nextLive, liveStreamSubagents) || !sameSubagentViews(nextSubagents, subagentList)
            if (changed) {
              liveStreamSubagents = nextLive
              subagentList = nextSubagents
              if (accepted) emitPhase()
            }
          } else if (eventType === 'session.usage') {
            const usageObj = obj(data.usage ?? data)
            usageObserver.observeUsage(usageObj, data)
          } else if (eventType === 'status.update') {
            const starting = data.kind === 'compacting' || data.kind === 'compressing'
            const ended = data.kind === 'compacted' || data.kind === 'ready'
            if (!starting && !ended) return
            const previous = compacting
            compacting = starting
            run.compacting = compacting
            if (data.kind === 'compacted') {
              usageObserver.resetOnCompact()
              observe({ compaction: { at: Date.now() } })
            }
            if (accepted && previous !== compacting) emitPhase()
          } else if (eventType === 'message.start') {
            setPhase('thinking')
          } else if (eventType === 'message.interim') {
            const ended = typeof data.segment === 'number' ? data.segment : segment
            if (ended !== undefined && (lastSealedSegment !== undefined && ended <= lastSealedSegment ||
                segment !== undefined && ended < segment)) return
            const interimParts = splitHermesReasoning(str(data.text))
            const curParts = splitHermesReasoning(text)
            if (interimParts.reasoning || curParts.reasoning) hasReasoning = true
            const visible = str(data.text)
              ? splitHermesReasoning(withoutCheckpoint(str(data.text))).text
              : splitHermesReasoning(dropBreak(text)).text
            if (visible.trim()) sealedText.push(visible)
            lastSealedSegment = ended
            text = ''
            openReasoning = undefined
            checkpointPrefix = ''
            wireOffset = 0
            draftVersion += 1
            setPhase('thinking')
            if (accepted) publish(text, false)
          } else if (eventType === 'message.delta') {
            if (data.text === null) {
              sealCheckpoint(text)
              return
            }
            if (typeof data.text !== 'string' || !data.text) return
            if (typeof data.segment === 'number') {
              if (lastSealedSegment !== undefined && data.segment <= lastSealedSegment) return
              if (segment !== undefined && data.segment < segment) return
              if (segment !== data.segment) {
                if (splitHermesReasoning(text).reasoning) hasReasoning = true
                segment = data.segment
                text = ''
                openReasoning = undefined
                checkpointPrefix = ''
                wireOffset = 0
                draftVersion += 1
              }
            }
            const offset = streamOffset(data.offset) ?? wireOffset
            // Replayed offsets count UTF-16 code units, as in JavaScript strings.
            const chunk = data.text.slice(Math.max(0, wireOffset - offset))
            if (!chunk) return
            wireOffset += chunk.length
            text += chunk
            if (phase !== 'responding' && hasVisibleDeltaAfterReasoning(chunk.length)) setPhase('responding')
            if (accepted && !(openReasoning?.hasContent && lastPublished.hasReasoning && toolVersion === lastPublished.toolVersion && phase !== 'responding')) {
              publishText()
            }
          } else if (eventType === 'reasoning.delta' || eventType === 'reasoning.available' || eventType === 'thinking.delta') {
            const trace = str(data.text)
            if (trace.trim()) recordWork('reasoning', elapsedMs)
            if (trace) hasReasoning = true
            setPhase('thinking')
            if (accepted) publish(text, false)
          } else if (eventType === 'tool.start' || eventType === 'tool.complete') {
            applyToolEvent(eventType, data, elapsedMs)
          } else if (eventType === 'message.complete') {
            usageObserver.observeUsage(obj(data.usage))
            final = data
            if (accepted) resolve(data)
          }
        }
      }
      stopReceivingFrames = link.onFrame(frame => {
        if (accepted) receiveFrame(frame, Math.round(performance.now() - startedAt))
        else if (run.sending) {
          const params = obj(frame.params)
          const payload = obj(params.payload)
          if (!matchesTurnFrameSession(frame, params, payload, runtime, storedSessionId)) return
          if (canonical && frame.method === 'event') {
            const receipt = observedTurnAdmission(params, runtime, messageId)
            if (receipt) acceptObserved(receipt)
          }
          earlyFrames.add(frame, params)
        }
      })
    })
    // A socket can close before prompt.submit finishes; consume the rejection
    // immediately and still propagate it when the turn is awaited below.
    void completed.catch(() => {})
    let missedGatewayPings = 0
    heartbeat = setInterval(() => {
      if ((link.bufferedAmount ?? 0) > 0) {
        missedGatewayPings = 0
        return
      }
      void link.call('gateway.ping', {}, 10_000).then(() => {
        missedGatewayPings = 0
      }, (error) => {
        if (isUnsupportedRpcError(error)) {
          if (heartbeat) {
            clearInterval(heartbeat)
            heartbeat = undefined
          }
          return
        }
        if (error instanceof DashboardError && error.code === 'ws-timeout' && link.isOpen) {
          missedGatewayPings += 1
          if (missedGatewayPings < 2) return
        }
        link.close()
      })
    }, 20_000)
    // Mounting a session and preparing attachments can outlive a failed refresh.
    assertLoginActive(fileOwner)
    run.sending = true
    run.dispatched = true
    const submissionAck = link.call('prompt.submit', { ...scope, session_id: runtime, text: promptText, queued: true,
      ...(canonical ? { submission_id: messageId } : {}),
      ...(canonical && stagedImages.length > 0 ? { attachments: stagedImages } : {}),
      ...(canonical && getDashboardSocketCapabilities(link)?.canonicalClarifyBatch ? { clarify_batch: true } : {}) })
    // A late or missing RPC reply cannot invalidate a matching committed admission.
    run.submissionPending = canonical ? Promise.race([submissionAck, observedAdmission]) : submissionAck
    let submission: JsonRecord
    try {
      submission = await run.submissionPending
    } catch (error) {
      // The session was mounted, but the socket lost the submit receipt. Keep the
      // stored target for history recovery even when this was a new draft.
      if (detailsLoginCurrent() && error instanceof DashboardError &&
          (error.code === 'submit-unconfirmed' || error.code === 'ws-timeout')) {
        if (draft) drafts.get(id)?.delete(draft.id)
        throw new DashboardError('网关未确认消息是否送达，请先核对会话记录', error.status,
          'submit-unconfirmed', storedSessionId, canonical ? { submissionId: messageId } : undefined)
      }
      throw withCreatedSession(error)
    } finally {
      run.submissionPending = undefined
    }
    const status = str(submission.status)
    admissionId = str(submission.admission_id)
    forwarded = submission.forwarded === true
    run.forwarded = forwarded
    run.admissionId = canonical || forwarded ? admissionId : undefined
    run.sending = false
    run.submitted = status === 'streaming' || status === 'started'
    if (!forwarded) run.executionGeneration ??= count(submission.execution_generation)
    if (!canonical && !forwarded && !admissionId && run.submitted && run.executionGeneration === undefined) {
      run.firstLegacyActivity = new Promise<void>(resolve => { markLegacyActivity = resolve })
    }
    if (run.submitted || (!forwarded && !admissionId)) markReady(run.submitted)
    if (!['streaming', 'started', 'queued', 'terminal', 'steered', 'redirected'].includes(status)) {
      throw withCreatedSession(new DashboardError('Hermes 未接收消息，请检查会话状态'))
    }
    if (draft) drafts.get(id)?.delete(draft.id)
    cb.onAccepted?.(sessionId)
    const localWaitMs = count(req.localWaitMs)
    sendTiming = {
      ...(localWaitMs === undefined ? {} : { localWaitMs }),
      acceptedMs: Math.round(performance.now() - startedAt),
      ...(forwarded ? { forwarded: true } : {})
    }
    publishSessionDetails(storedSessionId, { sendTiming })
    if ((status === 'queued' && !admissionId && !forwarded) || status === 'steered' || status === 'redirected') {
      return { messageId, sessionId, text: '', queued: true }
    }
    accepted = true
    emitPhase()
    for (const frame of earlyFrames.drain(admissionId, forwarded)) receiveFrame!(frame)
    if (run.cancelled) throw new DashboardError('已取消发送', 0, 'aborted')
    if (sessionError && !final) throw sessionError
    const responseEnd = final ?? (status === 'terminal' ? {} : await completed.catch(error => {
      // Keep text already received inside the throttle window, even when
      // history is unreachable. flushText checks login, run and cancellation.
      if (textPublishTimer && !link.isOpen && !sessionError) flushText()
      throw error
    }))
    // Completion can precede prompt.cancel's independent receipt on this socket.
    // Keep the admission mounted until the receipt distinguishes cancellation from a natural finish.
    if (run.stopConfirmation) await run.stopConfirmation.catch(() => false)
    if (run.cancelled) throw new DashboardError('已取消发送', 0, 'aborted')
    if (str(responseEnd.reasoning)) hasReasoning = true
    if (responseEnd.status === 'error') {
      const failureReason = str(responseEnd.failure_reason) || str(responseEnd.reason)
      if (failureReason === 'redirect_restart_limit_exceeded') {
        throw new DashboardTurnError(HERMES_REDIRECT_LIMIT_TEXT, 409, 'redirect_restart_limit_exceeded')
      }
      const surfaceText = formatGatewayErrorSurface(responseEnd.error_surface, failureReason)
      const rawErr = sanitizeErrorDetail(
        str(responseEnd.error) || str(responseEnd.message) || str(obj(responseEnd.billing).message) || str(responseEnd.reason)
      )
      const errDetail = surfaceText && rawErr && !surfaceText.includes(rawErr) && !rawErr.includes(surfaceText)
        ? `${surfaceText}（${rawErr}）`
        : (surfaceText || rawErr || sanitizeErrorDetail(failureReason))
      const errCode = str(obj(responseEnd.error_surface).code) || failureReason || undefined
      throw new DashboardTurnError(
        errDetail ? `Hermes 未完成回复（${errDetail}）` : 'Hermes 未完成回复，请在 Dashboard 查看详情',
        0,
        errCode
      )
    }
    if (responseEnd.status === 'interrupted' || responseEnd.outcome === 'cancelled') {
      const partialRaw = str(responseEnd.text) ? withoutCheckpoint(str(responseEnd.text)) : text
      const partialParts = splitHermesReasoning(partialRaw)
      if (partialParts.reasoning) hasReasoning = true
      const cleanPartial = str(responseEnd.text) ? partialParts.text : text
      const cleanLive = splitHermesReasoning(text).text
      const dedupedPartial = dedupeSealedFinishText(sealedText, cleanPartial, cleanLive)
      const rawWarning = str(responseEnd.warning).trim()
      const warning = rawWarning ? sanitizeErrorDetail(rawWarning) : ''
      if (warning) {
        publishSessionDetails(storedSessionId, { warning })
      }
      const alreadyHasWarning = warning && [...sealedText, dedupedPartial].join('\n\n').includes(warning)
      const interruptedText = warning && !alreadyHasWarning
        ? (dedupedPartial.trim() ? `${dedupedPartial}\n\n> ⚠️ ${warning}` : `> ⚠️ ${warning}`)
        : dedupedPartial
      if (interruptedText.trim() || sealedText.length > 0 || textPublishTimer) {
        publish(interruptedText, false)
      }
      throw new DashboardError(warning || '已取消发送', 0, 'aborted')
    }
    const rawFinish = str(responseEnd.text) ? withoutCheckpoint(str(responseEnd.text)) : text
    const finishParts = splitHermesReasoning(rawFinish)
    if (finishParts.reasoning) hasReasoning = true
    const cleanFinish = str(responseEnd.text) ? finishParts.text : text
    const cleanLive = splitHermesReasoning(text).text
    const rawCompleteWarning = str(responseEnd.warning).trim()
    const completeWarning = rawCompleteWarning ? sanitizeErrorDetail(rawCompleteWarning) : ''
    if (completeWarning) {
      publishSessionDetails(storedSessionId, { warning: completeWarning })
    }
    const dedupedFinish = dedupeSealedFinishText(sealedText, cleanFinish, cleanLive)
    const finishText = completeWarning && ![...sealedText, dedupedFinish].join('\n\n').includes(completeWarning)
      ? (dedupedFinish.trim() ? `${dedupedFinish}\n\n> ⚠️ ${completeWarning}` : `> ⚠️ ${completeWarning}`)
      : dedupedFinish
    const result = publish(finishText, true)!
    return {
      ...result,
      ...(forwarded ? { forwarded: true as const } : {}),
      ...(completeWarning ? { warning: completeWarning } : {})
    }
  } finally {
    if (textPublishTimer) {
      clearTimeout(textPublishTimer)
      textPublishTimer = undefined
    }
    markReady(false)
    markLegacyActivity?.()
    if (timer) clearTimeout(timer)
    if (heartbeat) clearInterval(heartbeat)
    if (subagentTimer) clearInterval(subagentTimer)
    stopReceivingFrames?.()
    const link = run.socket
    const currentOwner = credentialOwner(id)
    const awaitingSteer = run.correctionReceipt && run.steerTail
      ? Promise.allSettled([run.correctionReceipt, run.steerTail])
      : (run.correctionReceipt ?? run.steerTail)
    if (link && run.detailsLoginCurrent?.() && awaitingSteer) {
      // The correction has its own RPC receipt, which can arrive after message.complete.
      socketsAwaitingCorrection.set(link, { accountId: id, owner: currentOwner })
      const close = () => closeCorrectionSocket(link)
      void awaitingSteer.then(close, close)
    } else link?.close()
    if (active.get(id) === run) {
      active.delete(id)
      if (!run.cancelled && run.toolDetails.size) {
        recentToolDetails.delete(id)
        recentToolDetails.set(id, {
          botId: run.botId, sourceSessionId: run.sourceSessionId,
          sourceSessionKey: run.sourceSessionKey, storedSessionId: run.storedSessionId, toolDetails: run.toolDetails,
          revision: getHermesAccountRevision(id), owner: currentOwner, ownerRevision: getHermesAccountRevision(currentOwner), expiresAt: Date.now() + 120_000
        })
        if (recentToolDetails.size > 4) recentToolDetails.delete(recentToolDetails.keys().next().value!)
      }
    }
    const shouldClearApprovals = accepted || run.pending.size > 0 || (run.clarifies?.size ?? 0) > 0
    run.clarifies?.clear()
    run.clarifyGenerations?.clear()
    cb.onActivity?.({ code: 'idle', busy: false, subagents: 0 }, sessionId)
    if (shouldClearApprovals) {
      cb.onApprovals?.([], sessionId, [])
    }
  }
}

type SetSessionPolicyRequest = Extract<HermesRpcRequest, { op: 'setSessionPolicy' }>
const policyMutations = new Map<string, Promise<unknown>>()

export async function applyDashboardSessionPolicy(
  id: string,
  req: SetSessionPolicyRequest
): Promise<HermesSessionPolicyResult> {
  if (typeof req.sessionId !== 'string' || !req.sessionId.trim()) {
    throw new DashboardError('会话 ID 无效', 400)
  }
  if (req.sessionId.startsWith('draft_')) {
    throw new DashboardError('草稿会话尚未创建，发送消息时将自动应用所选模型', 400)
  }
  const targetSessionId = shortId(req.sessionId)
  if (req.model === undefined && req.reasoningEffort === undefined) {
    throw new DashboardError('请提供要切换的模型或思考深度', 400)
  }
  let confirmToken: string | undefined
  if (req.confirm !== undefined) {
    const cleanConfirm = typeof req.confirm === 'string' ? req.confirm.trim() : ''
    if (!cleanConfirm || cleanConfirm.length > 256 || /[\x00-\x1f\x7f]/.test(cleanConfirm)) {
      throw new DashboardError('模型切换确认令牌无效', 400, 'model-config-rejected')
    }
    confirmToken = cleanConfirm
  }
  let normalizedModel: { id: string; provider: string } | undefined
  if (req.model !== undefined) {
    if (!req.model || typeof req.model !== 'object' || Array.isArray(req.model)) {
      throw new DashboardError('请选择具体的会话模型', 400, 'model-config-rejected')
    }
    const modelId = typeof req.model.id === 'string' ? req.model.id.trim() : ''
    const provider = req.model.provider === undefined ? '' : typeof req.model.provider === 'string' ? req.model.provider.trim() : null
    if (!modelId || provider === null || (modelId === 'hermes-agent' && !provider)) {
      throw new DashboardError('请选择具体的会话模型', 400, 'model-config-rejected')
    }
    normalizedModel = { id: modelId, provider }
  }
  if (req.reasoningEffort !== undefined && !isHermesReasoningEffort(req.reasoningEffort)) {
    throw new DashboardError('思考深度设置无效', 400, 'reasoning-config-rejected')
  }

  const assertNotBusyLocally = () => {
    if (manualCompressions.has(id)) {
      throw new DashboardError('当前会话正在压缩，结束后可切换', 409, 'session-busy', targetSessionId)
    }
    const liveRun = active.get(id)
    if (
      liveRun &&
      !liveRun.cancelled &&
      (!liveRun.storedSessionId || liveRun.storedSessionId === targetSessionId || liveRun.sourceSessionId === targetSessionId)
    ) {
      throw new DashboardError('当前会话正在回复中，结束后可切换', 409, 'session-busy', targetSessionId)
    }
  }
  assertNotBusyLocally()

  const execute = (): Promise<HermesSessionPolicyResult> =>
    readWithCurrentDashboardLogin(id, async (link, assertCurrent) => {
      const scope = options(id)
      const configured = account(id)
      const fileRevision = getHermesAccountRevision(id)
      const detailsLoginCurrent = watchDashboardBinding(id)
      assertNotBusyLocally()

      try {
        const liveSnapshot = await link.call('session.active_list', scope, 8_000)
        assertCurrent()
        if (Array.isArray(liveSnapshot.sessions)) {
          const matches = liveSnapshot.sessions
            .map(obj)
            .filter(row => (str(row.session_key) || str(row.id)) === targetSessionId)
          if (matches.some(row => row.status === 'working' || row.status === 'starting' || row.status === 'waiting')) {
            throw new DashboardError('当前会话正在回复中，结束后可切换', 409, 'session-busy', targetSessionId)
          }
        }
      } catch (error) {
        if (!isUnsupportedRpcError(error)) throw error
      }
      assertNotBusyLocally()

      return withMountedStatusSession(link, scope, targetSessionId, async mounted => {
        assertCurrent()
        assertNotBusyLocally()
        const runtime = str(mounted.session_id)
        const canonical = Boolean(str(mounted.subscription_id))
        const mountedSessionId = str(mounted.stored_session_id) || str(mounted.session_key)
        if (mountedSessionId && mountedSessionId !== targetSessionId) {
          throw new DashboardError('网关返回了其他会话，请刷新会话列表。', 409, 'session-mismatch')
        }
        if (mounted.running === true || mounted.inflight) {
          throw new DashboardError('当前会话正在回复中，结束后可切换', 409, 'session-busy', targetSessionId)
        }
        const storedSessionId = mountedSessionId || targetSessionId
        if (!runtime) {
          throw new DashboardError('Hermes Dashboard 没有返回可用的会话 ID')
        }
        const run: Active = {
          ready: Promise.resolve(true),
          socket: link,
          runtime,
          storedSessionId,
          model: sessionInfoModel(obj(mounted.info)),
          detailsLoginCurrent,
          pending: new Map(),
          approvalQueueIds: new Map(),
          approvalGenerations: new Map(),
          toolDetails: new Map(),
          cancelled: false
        }
        const policyReq: Send = {
          accountId: id,
          op: 'sendMessage',
          sessionId: targetSessionId,
          text: '',
          dashboardModel: normalizedModel ?? null,
          ...(req.reasoningEffort !== undefined ? { dashboardReasoningEffort: req.reasoningEffort } : {})
        }
        const confirmation = await configureTurnModelAndReasoning(id, link, scope, runtime, policyReq, configured, undefined, run, {
          canonical,
          storedSessionId,
          fileRevision,
          revision: count(mounted.revision),
          executionGeneration: count(mounted.execution_generation),
          beforeAttempt: assertNotBusyLocally,
          confirmToken,
          allowConfirmationReturn: true
        })
        assertCurrent()
        if (confirmation) return confirmation
        if (!run.model?.id) {
          const info = await link.call(
            'session.info',
            { ...scope, session_id: canonical ? storedSessionId : runtime },
            4_000
          ).catch(() => undefined)
          const parsed = info ? sessionInfoModel(obj(info)) : undefined
          if (parsed?.id) {
            run.model = {
              ...parsed,
              ...(run.model?.reasoningEffort !== undefined ? { reasoningEffort: run.model.reasoningEffort } : {})
            }
          }
        }
        const effective = run.model ?? { id: '' }
        return {
          id: effective.id,
          ...(effective.provider ? { provider: effective.provider } : {}),
          ...(effective.reasoningEffort !== undefined ? { reasoningEffort: effective.reasoningEffort } : {})
        } satisfies HermesSessionModel
      })
    })

  const previous = policyMutations.get(id)
  const pending = previous ? previous.then(execute, execute) : execute()
  policyMutations.set(id, pending)
  try {
    return await pending
  } finally {
    if (policyMutations.get(id) === pending) {
      policyMutations.delete(id)
    }
  }
}
