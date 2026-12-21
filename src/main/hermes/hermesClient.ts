import type {
  HermesCronJob,
  HermesSessionSummary,
  HermesSkillItem,
  HermesToolsetItem
} from '@shared/ipc'
import { cronJobExecution, cronWriteError } from './hermesCronJobState'
import { normalizeHermesBaseUrl } from '@shared/hermesApiUrl'
import {
  assertAccountRevisionCurrent,
  createSession,
  currentAccountRevision,
  hermesJsonRequest,
  requireAccount
} from './hermesClientTransport'
import {
  buildHermesUserContent,
  extractInlineDataUrlImages,
  HermesApiError,
  hermesDelegationCompletions,
  hermesReasoningItem,
  mapApprovalDecisionToHermesChoice,
  mapHermesChoicesToDecisions,
  mapHermesTranscriptMessages,
  mapSessionRow,
  splitHermesReasoning,
  SseParser,
  type HermesAttachmentInput,
  type HermesTranscriptMessage,
  type ParsedSseFrame
} from './hermesTranscriptMapper'
import {
  cancelAllHermesRuns,
  decideHermesApproval,
  listHermesApprovals,
  listScopedHermesApprovals,
  sendHermesMessage,
  stopHermesRun,
  streamNativeSessionTurn,
  streamOpenAICompatTurn,
  type HermesSendResult,
  type HermesStreamCallbacks
} from './hermesClientStream'

export {
  buildHermesUserContent,
  cancelAllHermesRuns,
  decideHermesApproval,
  extractInlineDataUrlImages,
  HermesApiError,
  hermesDelegationCompletions,
  hermesReasoningItem,
  listHermesApprovals,
  listScopedHermesApprovals,
  mapApprovalDecisionToHermesChoice,
  mapHermesChoicesToDecisions,
  mapHermesTranscriptMessages,
  mapSessionRow,
  sendHermesMessage,
  splitHermesReasoning,
  SseParser,
  stopHermesRun,
  streamNativeSessionTurn,
  streamOpenAICompatTurn,
  type HermesAttachmentInput,
  type HermesSendResult,
  type HermesStreamCallbacks,
  type HermesTranscriptMessage,
  type ParsedSseFrame
}

// ---------------- Probe & Discovery ----------------

export interface HermesProbeResult {
  reachable: boolean
  authenticated: boolean
  version?: string
  platform?: string
  models: string[]
  defaultModel: string
  supportsSessions: boolean
  requiresAuth: boolean
  error?: string
}

export async function probeHermesServer(args: {
  accountId?: string
  baseUrl: string
  apiKey?: string
  fetchImpl?: typeof fetch
}): Promise<HermesProbeResult> {
  const baseUrl = normalizeHermesBaseUrl(args.baseUrl)
  let version: string | undefined
  let platform: string | undefined
  let reachable = false
  let verified = false
  let models: string[] = []
  let requiresAuth = false
  let supportsSessions = false
  let errorMessage: string | undefined

  const authRejected = (error: unknown) => {
    if (!(error instanceof HermesApiError) || (error.status !== 401 && error.status !== 403)) return false
    reachable = true
    requiresAuth = true
    verified = false
    errorMessage = args.apiKey ? 'API Key 无效，请检查 Hermes 的 API_SERVER_KEY' : '该 Hermes 服务需要 API_SERVER_KEY 鉴权'
    return true
  }

  let modelsVerified = false
  try {
    const health = await hermesJsonRequest<Record<string, unknown> | null>({
      accountId: args.accountId,
      baseUrl,
      path: '/health',
      timeoutMs: 8_000,
      fetchImpl: args.fetchImpl
    })
    reachable = true
    if (typeof health?.['version'] === 'string') version = health['version']
    if (typeof health?.['platform'] === 'string') platform = health['platform']
  } catch (error) {
    // A reverse proxy can expose the authenticated endpoints without /health.
    if (error instanceof HermesApiError && error.status === 0) {
      errorMessage = error.message
      if (error.message.includes('代理配置无法读取')) {
        return {
          reachable: false,
          authenticated: false,
          models: [],
          defaultModel: 'hermes-agent',
          supportsSessions: false,
          requiresAuth: false,
          error: error.message
        }
      }
    }
  }

  let modelsRejected = false
  try {
    const modelsRes = await hermesJsonRequest<Record<string, unknown> | null>({
      accountId: args.accountId,
      baseUrl,
      apiKey: args.apiKey,
      path: '/v1/models',
      timeoutMs: 10_000,
      fetchImpl: args.fetchImpl
    })
    reachable = true
    const data = modelsRes?.['data']
    if (Array.isArray(data) && (data.length > 0 || modelsRes?.['object'] === 'list') &&
      data.every((row) => row && typeof row.id === 'string' && row.id.trim())) {
      modelsVerified = true
      verified = true
      models = data.map((row) => row.id as string)
    }
  } catch (error) {
    modelsRejected = authRejected(error)
    if (!modelsRejected && error instanceof HermesApiError && error.status === 0) {
      errorMessage = error.message
      if (error.message.includes('代理配置无法读取')) {
        return {
          reachable: false,
          authenticated: false,
          models: [],
          defaultModel: 'hermes-agent',
          supportsSessions: false,
          requiresAuth: false,
          error: error.message
        }
      }
    }
  }

  if (!modelsRejected) {
    try {
      const caps = await hermesJsonRequest<Record<string, unknown> | null>({
        accountId: args.accountId,
        baseUrl,
        apiKey: args.apiKey,
        path: '/v1/capabilities',
        timeoutMs: 8_000,
        fetchImpl: args.fetchImpl
      })
      reachable = true
      const auth = caps?.['auth'] as Record<string, unknown> | undefined
      if (caps && (caps['object'] === 'hermes.api_server.capabilities' ||
        (caps['platform'] === 'hermes-agent' && typeof auth?.['required'] === 'boolean'))) {
        requiresAuth = auth?.['required'] === true
        verified = !requiresAuth || (modelsVerified && Boolean(args.apiKey?.trim()))
        if (!verified && requiresAuth && !args.apiKey?.trim()) {
          errorMessage = '该 Hermes 服务需要 API_SERVER_KEY 鉴权'
        } else if (!verified && !errorMessage) {
          errorMessage = 'Hermes 未能验证模型与鉴权接口'
        }
        if (typeof caps['model'] === 'string' && caps['model'] && !models.includes(caps['model'])) {
          models.unshift(caps['model'])
        }
        const endpoints = (caps['endpoints'] as Record<string, { path?: unknown }> | undefined) ?? {}
        supportsSessions = Object.values(endpoints).some((endpoint) =>
          typeof endpoint?.path === 'string' && endpoint.path.startsWith('/api/sessions'))
      }
    } catch (error) {
      if (!authRejected(error) && error instanceof HermesApiError && error.status === 0) {
        errorMessage ??= error.message
      }
    }
  }

  return {
    reachable,
    authenticated: verified,
    version,
    platform,
    models: models.length || !verified ? models : ['hermes-agent'],
    defaultModel: models[0] || 'hermes-agent',
    supportsSessions,
    requiresAuth,
    ...(!verified && { error: errorMessage || (reachable
      ? 'Hermes 未返回可验证的 API 响应'
      : `无法连接到 ${baseUrl}（请确认已运行 hermes gateway 且启用 API_SERVER_ENABLED=true）`) })
  }
}

// ---------------- Control Plane APIs ----------------

async function withCurrentAccount<T>(
  accountId: string,
  operation: (acc: Awaited<ReturnType<typeof requireAccount>>) => Promise<T>
): Promise<T> {
  const revision = currentAccountRevision(accountId)
  const acc = await requireAccount(accountId)
  assertAccountRevisionCurrent(accountId, revision)
  const result = await operation(acc)
  assertAccountRevisionCurrent(accountId, revision)
  return result
}

export async function listHermesModels(accountId: string): Promise<Array<{ id: string; root?: string; ownedBy?: string }>> {
  return withCurrentAccount(accountId, async (acc) => {
    const res = await hermesJsonRequest<Record<string, unknown>>({
      accountId,
      baseUrl: acc.baseUrl,
      apiKey: acc.apiKey,
      path: '/v1/models',
      timeoutMs: 10_000
    })
    const rows = Array.isArray(res['data']) ? (res['data'] as Array<Record<string, unknown>>) : []
    return rows
      .map((m) => ({
        id: String(m['id'] ?? ''),
        root: typeof m['root'] === 'string' ? m['root'] : undefined,
        ownedBy: typeof m['owned_by'] === 'string' ? m['owned_by'] : undefined
      }))
      .filter((m) => Boolean(m.id))
  })
}

export async function listHermesSkills(accountId: string): Promise<HermesSkillItem[]> {
  return withCurrentAccount(accountId, async (acc) => {
    const res = await hermesJsonRequest<Record<string, unknown>>({
      accountId,
      baseUrl: acc.baseUrl,
      apiKey: acc.apiKey,
      path: '/v1/skills',
      timeoutMs: 12_000
    })
    const rows = Array.isArray(res['data']) ? (res['data'] as Array<Record<string, unknown>>) : []
    return rows
      .map((s) => ({
        name: String(s['name'] ?? s['id'] ?? ''),
        description: typeof s['description'] === 'string' ? s['description'] : undefined,
        category: typeof s['category'] === 'string' ? s['category'] : undefined,
        enabled: typeof s['enabled'] === 'boolean' ? s['enabled'] : true
      }))
      .filter((s) => Boolean(s.name))
  })
}

export async function listHermesToolsets(accountId: string): Promise<HermesToolsetItem[]> {
  return withCurrentAccount(accountId, async (acc) => {
    const res = await hermesJsonRequest<Record<string, unknown>>({
      accountId,
      baseUrl: acc.baseUrl,
      apiKey: acc.apiKey,
      path: '/v1/toolsets',
      timeoutMs: 12_000
    })
    const rows = Array.isArray(res['data']) ? (res['data'] as Array<Record<string, unknown>>) : []
    return rows
      .map((t) => ({
        name: String(t['name'] ?? ''),
        label: typeof t['label'] === 'string' ? t['label'] : undefined,
        description: typeof t['description'] === 'string' ? t['description'] : undefined,
        enabled: Boolean(t['enabled']),
        configured: Boolean(t['configured']),
        tools: Array.isArray(t['tools']) ? t['tools'].map(String) : []
      }))
      .filter((t) => Boolean(t.name))
  })
}

export async function listHermesJobs(accountId: string): Promise<HermesCronJob[]> {
  return withCurrentAccount(accountId, async (acc) => {
    const res = await hermesJsonRequest<Record<string, unknown>>({
      accountId,
      baseUrl: acc.baseUrl,
      apiKey: acc.apiKey,
      path: '/api/jobs?include_disabled=true',
      timeoutMs: 10_000
    })
    const rows = Array.isArray(res['jobs'])
      ? (res['jobs'] as Array<Record<string, unknown>>)
      : Array.isArray(res['data'])
        ? (res['data'] as Array<Record<string, unknown>>)
        : []
    return rows
      .map((j) => ({
        id: String(j['id'] ?? j['job_id'] ?? ''),
        name: String(j['name'] ?? j['id'] ?? 'Scheduled job'),
        schedule: String(j['schedule'] ?? j['schedule_display'] ?? ''),
        prompt: typeof j['prompt'] === 'string' ? j['prompt'] : undefined,
        ...cronJobExecution(j),
        enabled: j['enabled'] !== false && j['state'] !== 'paused',
        paused: j['state'] === 'paused' || j['enabled'] === false,
        lastRunAt: (j['last_run_at'] as string | number | null | undefined) ?? null,
        nextRunAt: (j['next_run_at'] as string | number | null | undefined) ?? null
      }))
      .filter((j) => Boolean(j.id))
  })
}

const MAX_HERMES_SEGMENT_LENGTH = 200

export function assertHermesPathSegment(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new HermesApiError(`${label}无效`, 400, 'invalid_parameter')
  }
  const clean = value.trim()
  if (
    !clean ||
    clean.length > MAX_HERMES_SEGMENT_LENGTH ||
    clean === '.' ||
    clean === '..' ||
    /[\s/\\\x00-\x1f\x7f?#%]/.test(clean)
  ) {
    throw new HermesApiError(`${label}无效`, 400, 'invalid_parameter')
  }
  return clean
}

function normalizePaginationLimit(limit: unknown, fallback = 50): number {
  if (typeof limit !== 'number' || !Number.isFinite(limit)) return fallback
  return Math.max(1, Math.min(200, Math.floor(limit)))
}

function normalizePaginationOffset(offset: unknown, fallback = 0): number {
  if (typeof offset !== 'number' || !Number.isFinite(offset)) return fallback
  return Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(offset)))
}

async function writeHermesJob(accountId: string, jobId: string, action: 'pause' | 'resume' | 'run' | 'delete'): Promise<unknown> {
  const id = assertHermesPathSegment(jobId, 'Hermes 任务 ID')
  const path = `/api/jobs/${encodeURIComponent(id)}`
  return withCurrentAccount(accountId, async (acc) => {
    const receipt = await hermesJsonRequest({
      accountId,
      baseUrl: acc.baseUrl,
      apiKey: acc.apiKey,
      ...(action === 'delete' ? { method: 'DELETE', path } : { method: 'POST', path: `${path}/${action}`, body: {} })
    })
    const error = cronWriteError(receipt, action, id, acc.apiKey)
    if (error) throw new HermesApiError(error, 502)
    return receipt
  })
}

export function toggleHermesJob(accountId: string, jobId: string, pause: boolean): Promise<unknown> {
  return writeHermesJob(accountId, jobId, pause ? 'pause' : 'resume')
}

export function runHermesJob(accountId: string, jobId: string): Promise<unknown> {
  return writeHermesJob(accountId, jobId, 'run')
}

export function deleteHermesJob(accountId: string, jobId: string): Promise<unknown> {
  return writeHermesJob(accountId, jobId, 'delete')
}

// ---------------- Sessions ----------------

export async function listHermesSessions(accountId: string, limit = 50, offset = 0): Promise<HermesSessionSummary[]> {
  const safeLimit = normalizePaginationLimit(limit, 50)
  const safeOffset = normalizePaginationOffset(offset, 0)
  return withCurrentAccount(accountId, async (acc) => {
    const res = await hermesJsonRequest<Record<string, unknown>>({
      accountId,
      baseUrl: acc.baseUrl,
      apiKey: acc.apiKey,
      path: `/api/sessions?limit=${safeLimit}&offset=${safeOffset}`,
      timeoutMs: 12_000
    })
    const rows = Array.isArray(res['data']) ? (res['data'] as Array<Record<string, unknown>>) : []
    return rows.map(mapSessionRow).filter((s) => Boolean(s.id))
  })
}

export async function createHermesSession(
  accountId: string,
  opts?: { title?: string; model?: string }
): Promise<HermesSessionSummary> {
  return withCurrentAccount(accountId, (acc) => createSession({ accountId, baseUrl: acc.baseUrl, apiKey: acc.apiKey }, {
    title: opts?.title,
    model: opts?.model?.trim() || acc.model
  }))
}

export async function deleteHermesSession(accountId: string, sessionId: string): Promise<unknown> {
  const cleanId = encodeURIComponent(assertHermesPathSegment(sessionId, 'Hermes 会话 ID'))
  return withCurrentAccount(accountId, (acc) => hermesJsonRequest({
    accountId,
    baseUrl: acc.baseUrl,
    apiKey: acc.apiKey,
    method: 'DELETE',
    path: `/api/sessions/${cleanId}`
  }))
}

export async function getHermesSessionMessages(
  accountId: string,
  sessionId: string
): Promise<HermesTranscriptMessage[]> {
  const cleanId = encodeURIComponent(assertHermesPathSegment(sessionId, 'Hermes 会话 ID'))
  return withCurrentAccount(accountId, async (acc) => {
    const res = await hermesJsonRequest<Record<string, unknown>>({
      accountId,
      baseUrl: acc.baseUrl,
      apiKey: acc.apiKey,
      path: `/api/sessions/${cleanId}/messages`,
      timeoutMs: 15_000
    })
    const rows = Array.isArray(res['data'])
      ? res['data']
      : Array.isArray(res['messages'])
        ? res['messages']
        : []
    return mapHermesTranscriptMessages(rows, true)
  })
}
