import type {
  HermesActionSpawnResult,
  HermesBackendUpdateCheck,
  HermesBackendUpdateCommit,
  HermesBackupRunResult,
  HermesConfigIssue,
  HermesConfigIssuesView,
  HermesCuratorPauseResult,
  HermesCuratorStatus,
  HermesGatewayActionReceipt,
  HermesRpcRequest,
  HermesSystemStats,
  HermesUpdateActiveWorkView,
  HermesUpdateCancelResult,
  HermesUpdateReceiptView,
  HermesUpdateStartResult,
  HermesWebhookSubscription,
  HermesWebhooksView
} from '@shared/ipc'
import {
  arr,
  dashboardGet,
  dashboardRequestDetail,
  DashboardError,
  num,
  obj,
  sanitizeErrorDetail,
  str,
  type JsonRecord
} from './hermesDashboard'
import { scrubSecretText } from '../secretRedaction'
import type { DashboardAdminContext } from './hermesDashboardAdmin'

export type OpsAdminReq = Extract<
  HermesRpcRequest,
  | { op: 'getSystemStats' }
  | { op: 'runDoctor' }
  | { op: 'runSecurityAudit' }
  | { op: 'runBackup' }
  | { op: 'restartGateway' }
  | { op: 'checkHermesUpdate' }
  | { op: 'startHermesUpdate' }
  | { op: 'cancelHermesUpdate' }
  | { op: 'getHermesUpdateActiveWork' }
  | { op: 'getHermesUpdateReceipt' }
  | { op: 'getConfigIssues' }
  | { op: 'getCuratorStatus' }
  | { op: 'setCuratorPaused' }
  | { op: 'runCuratorNow' }
  | { op: 'listWebhooks' }
  | { op: 'enableWebhooks' }
  | { op: 'createWebhook' }
  | { op: 'toggleWebhookEnabled' }
  | { op: 'deleteWebhook' }
>

const OPS_COMMAND_TIMEOUT_MS = 45_000
const GATEWAY_RESTART_TIMEOUT_MS = 25_000
const UPDATE_CHECK_TIMEOUT_MS = 30_000

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

function formatUpdateCommitAt(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e12 ? raw * 1000 : raw
    const date = new Date(ms)
    return Number.isFinite(date.getTime()) ? date.toISOString() : ''
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed) return ''
    if (/^\d{9,13}$/.test(trimmed)) {
      const numeric = Number(trimmed)
      if (Number.isFinite(numeric) && numeric > 0) {
        const ms = numeric < 1e12 ? numeric * 1000 : numeric
        const date = new Date(ms)
        if (Number.isFinite(date.getTime())) return date.toISOString()
      }
    }
    return trimmed
  }
  return ''
}

const isPlainObject = (value: unknown): value is JsonRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

function mapOpsActionResult(res: JsonRecord, fallbackName: string): HermesBackupRunResult & { alreadyRunning?: boolean } {
  const pid = finiteNumber(res.pid)
  const actionId = str(res.action_id ?? res.actionId).trim()
  const archive = str(res.archive).trim()
  const rawMessage = str(res.message ?? res.detail).trim()
  const rawError = str(res.error).trim()
  const message = rawMessage ? sanitizeErrorDetail(rawMessage) : ''
  const error = rawError ? sanitizeErrorDetail(rawError) : ''
  const alreadyRunning = res.already_running === true || res.alreadyRunning === true
  return {
    ok: res.ok !== false && !error,
    ...(pid !== undefined ? { pid } : {}),
    name: str(res.name) || str(res.action) || fallbackName,
    ...(actionId ? { actionId } : {}),
    ...(archive ? { archive } : {}),
    ...(alreadyRunning ? { alreadyRunning: true } : {}),
    ...(message ? { message } : {}),
    ...(error ? { error } : {})
  }
}

function mapWebhookSubscription(raw: unknown, allowSecretSetFromSecret = false): HermesWebhookSubscription | undefined {
  const row = obj(raw)
  const name = str(row.name).trim()
  if (!name) return undefined
  const createdAt = str(row.created_at ?? row.createdAt).trim()
  const signature = str(row.signature).trim()
  const secretSetRaw = row.secret_set ?? row.secretSet
  const hasReturnedSecret = allowSecretSetFromSecret && typeof row.secret === 'string' && row.secret.length > 0
  return {
    name,
    description: str(row.description),
    events: arr(row.events).filter((v): v is string => typeof v === 'string'),
    deliver: str(row.deliver),
    deliverOnly: Boolean(row.deliver_only ?? row.deliverOnly),
    prompt: str(row.prompt),
    script: str(row.script),
    skills: arr(row.skills).filter((v): v is string => typeof v === 'string'),
    ...(createdAt ? { createdAt } : {}),
    url: str(row.url),
    ...(signature ? { signature } : {}),
    secretSet: typeof secretSetRaw === 'boolean' ? secretSetRaw : hasReturnedSecret,
    enabled: row.enabled !== false
  }
}

function mapUpdateReceiptSummary(raw: unknown): HermesGatewayActionReceipt | null {
  if (!isPlainObject(raw)) return null
  const r = obj(raw)
  const strOrNull = (val: unknown) => (val === null ? null : typeof val === 'string' ? val : undefined)
  const outcome = strOrNull(r.outcome)
  const startedAt = strOrNull(r.started_at !== undefined ? r.started_at : r.startedAt)
  const finishedAt = strOrNull(r.finished_at !== undefined ? r.finished_at : r.finishedAt)
  const actionId = strOrNull(r.action_id !== undefined ? r.action_id : r.actionId)
  const preSha = strOrNull(r.pre_sha !== undefined ? r.pre_sha : r.preSha)
  const postSha = strOrNull(r.post_sha !== undefined ? r.post_sha : r.postSha)
  const postVersion = strOrNull(r.post_version !== undefined ? r.post_version : r.postVersion)
  const rawFleetStates = r.fleet_states ?? r.fleetStates
  const fleetStates = Array.isArray(rawFleetStates)
    ? rawFleetStates.filter((v): v is string => typeof v === 'string')
    : undefined
  const followups = Array.isArray(r.followups)
    ? r.followups
        .map((rawFollowup) => {
          const f = obj(rawFollowup)
          const step = str(f.step).trim()
          if (!step) return undefined
          return { step, reason: sanitizeErrorDetail(str(f.reason)) }
        })
        .filter((f): f is { step: string; reason: string } => Boolean(f))
    : undefined
  const rawUserAction = r.user_action !== undefined ? r.user_action : r.userAction
  const userAction = rawUserAction === null
    ? null
    : isPlainObject(rawUserAction)
      ? obj(rawUserAction)
      : undefined
  return {
    ...(outcome !== undefined ? { outcome } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(finishedAt !== undefined ? { finishedAt } : {}),
    ...(actionId !== undefined ? { actionId } : {}),
    ...(preSha !== undefined ? { preSha } : {}),
    ...(postSha !== undefined ? { postSha } : {}),
    ...(postVersion !== undefined ? { postVersion } : {}),
    ...(fleetStates !== undefined ? { fleetStates } : {}),
    ...(followups !== undefined ? { followups } : {}),
    ...(userAction !== undefined ? { userAction } : {})
  }
}

function scrubSecretFromError(error: unknown, secret?: string): never {
  if (error instanceof DashboardError) {
    const msg = scrubSecretText(error.message, [secret])
    if (msg !== error.message) {
      throw new DashboardError(msg, error.status, error.code)
    }
  }
  throw error
}

export async function handleOpsAdminRpc(
  ctx: DashboardAdminContext,
  req: OpsAdminReq,
  profile: string,
  pq: string
): Promise<unknown> {
  const id = req.accountId
  switch (req.op) {
    case 'getSystemStats': {
      const data = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/system/stats?${pq}`)
      )
      const platformLabel = str(data.platform_label ?? data.platformLabel)
      const pythonImpl = str(data.python_impl ?? data.pythonImpl)
      const cpuPercent = finiteNumber(data.cpu_percent ?? data.cpuPercent)
      const rawLoadAvg = data.load_avg ?? data.loadAvg
      const loadAvg = Array.isArray(rawLoadAvg)
        ? rawLoadAvg.filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
        : undefined
      const uptimeSeconds = finiteNumber(data.uptime_seconds ?? data.uptimeSeconds)
      const rawMemory = data.memory
      const rawDisk = data.disk
      const rawProcess = data.process

      const stats: HermesSystemStats = {
        platform: str(data.platform) || str(data.system),
        release: str(data.release),
        version: str(data.version),
        ...(platformLabel ? { platformLabel } : {}),
        arch: str(data.arch),
        hostname: str(data.hostname),
        pythonVersion: str(data.python_version ?? data.pythonVersion),
        ...(pythonImpl ? { pythonImpl } : {}),
        hermesVersion: str(data.hermes_version ?? data.hermesVersion),
        cpuCount: num(data.cpu_count ?? data.cpuCount),
        ...(cpuPercent !== undefined ? { cpuPercent } : {}),
        ...(loadAvg !== undefined ? { loadAvg } : {}),
        ...(uptimeSeconds !== undefined ? { uptimeSeconds } : {}),
        psutil: Boolean(data.psutil),
        ...(isPlainObject(rawMemory)
          ? {
              memory: {
                total: num(rawMemory.total),
                available: num(rawMemory.available),
                used: num(rawMemory.used),
                percent: num(rawMemory.percent)
              }
            }
          : {}),
        ...(isPlainObject(rawDisk)
          ? {
              disk: {
                total: num(rawDisk.total),
                used: num(rawDisk.used),
                free: num(rawDisk.free),
                percent: num(rawDisk.percent)
              }
            }
          : {}),
        ...(isPlainObject(rawProcess)
          ? {
              process: {
                pid: num(rawProcess.pid),
                rss: num(rawProcess.rss),
                createTime: num(rawProcess.create_time ?? rawProcess.createTime),
                numThreads: num(rawProcess.num_threads ?? rawProcess.numThreads)
              }
            }
          : {})
      }
      return stats
    }

    case 'runDoctor': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/ops/doctor?${pq}`, 'POST', {}, undefined, OPS_COMMAND_TIMEOUT_MS)
      )
      return mapOpsActionResult(res, 'doctor')
    }

    case 'runSecurityAudit': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/ops/security-audit?${pq}`, 'POST', {}, undefined, OPS_COMMAND_TIMEOUT_MS)
      )
      return mapOpsActionResult(res, 'security-audit')
    }

    case 'runBackup': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/ops/backup?${pq}`, 'POST', {}, undefined, OPS_COMMAND_TIMEOUT_MS)
      )
      return mapOpsActionResult(res, 'backup')
    }

    case 'restartGateway': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/gateway/restart?${pq}`, 'POST', {}, undefined, GATEWAY_RESTART_TIMEOUT_MS)
      )
      return mapOpsActionResult(res, 'gateway-restart')
    }

    case 'checkHermesUpdate': {
      const params = new URLSearchParams({ profile })
      if (req.force === true) params.set('force', 'true')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/hermes/update/check?${params}`, 'GET', undefined, undefined, UPDATE_CHECK_TIMEOUT_MS)
      )
      const behind = finiteNumber(res.behind) ?? null
      const rollbackTo = str(res.rollback_to ?? res.rollbackTo)
      const held = str(res.held)
      const channel = str(res.channel)
      const branch = str(res.branch)
      const sourceVersion = str(res.source_version ?? res.sourceVersion)
      const rawAhead = res.ahead_of_release !== undefined ? res.ahead_of_release : res.aheadOfRelease
      const aheadOfRelease = typeof rawAhead === 'boolean' ? rawAhead : rawAhead === null ? null : undefined
      const updateCommand = str(res.update_command ?? res.updateCommand)
      const message = str(res.message)
      const commits = Array.isArray(res.commits)
        ? res.commits
            .map((raw): HermesBackendUpdateCommit | undefined => {
              const c = obj(raw)
              const sha = str(c.sha || c.hash || c.id)
              const summary = str(c.summary || c.message || c.title)
              if (!sha && !summary) return undefined
              const author = str(c.author)
              const at = formatUpdateCommitAt(c.at !== undefined ? c.at : c.date !== undefined ? c.date : c.timestamp)
              return {
                sha,
                summary,
                ...(author ? { author } : {}),
                ...(at ? { at } : {})
              }
            })
            .filter((item): item is HermesBackendUpdateCommit => Boolean(item))
        : undefined
      return {
        installMethod: str(res.install_method ?? res.installMethod),
        currentVersion: str(res.current_version ?? res.currentVersion),
        behind,
        updateAvailable: Boolean(res.update_available ?? res.updateAvailable),
        ...(rollbackTo ? { rollbackTo } : {}),
        ...(held ? { held } : {}),
        ...(channel ? { channel } : {}),
        ...(branch ? { branch } : {}),
        ...(sourceVersion ? { sourceVersion } : {}),
        ...(aheadOfRelease !== undefined ? { aheadOfRelease } : {}),
        canApply: Boolean(res.can_apply ?? res.canApply),
        ...(updateCommand ? { updateCommand } : {}),
        ...(message ? { message } : {}),
        ...(commits !== undefined ? { commits } : {})
      } satisfies HermesBackendUpdateCheck
    }

    case 'startHermesUpdate': {
      const body: JsonRecord = {
        ...(req.force === true ? { force: true } : {}),
        ...(req.escalate === true ? { escalate: true } : {}),
        ...(req.actionId?.trim() ? { action_id: req.actionId.trim() } : {})
      }
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, '/api/hermes/update', 'POST', body, undefined, OPS_COMMAND_TIMEOUT_MS)
      )
      if (res.ok === false) {
        const msg = sanitizeErrorDetail(str(res.message || res.detail || res.error))
        throw new DashboardError(msg || '当前环境无法直接应用更新')
      }
      const actionId = str(res.action_id ?? res.actionId).trim()
      const pid = finiteNumber(res.pid) ?? null
      return {
        ok: true,
        name: str(res.name).trim() || 'hermes-update',
        pid,
        ...(actionId ? { actionId } : {}),
        ...(res.already_running === true || res.alreadyRunning === true ? { alreadyRunning: true } : {}),
        ...(typeof res.forced === 'boolean' ? { forced: res.forced } : {})
      } satisfies HermesUpdateStartResult
    }

    case 'cancelHermesUpdate': {
      const body: JsonRecord = {
        ...(req.actionId?.trim() ? { action_id: req.actionId.trim() } : {})
      }
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, '/api/hermes/update/cancel', 'POST', body, undefined, 25_000)
      )
      if (res.ok === false) {
        const msg = sanitizeErrorDetail(str(res.detail || res.message || res.error))
        throw new DashboardError(msg || '无法取消当前更新任务')
      }
      return {
        ok: true,
        cancelled: res.cancelled !== false,
        pendingExit: Boolean(res.pending_exit ?? res.pendingExit)
      } satisfies HermesUpdateCancelResult
    }

    case 'getHermesUpdateActiveWork': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, '/api/hermes/update/active-work')
      )
      const activeWork = arr(res.active_work ?? res.activeWork)
        .filter((item): item is JsonRecord => isPlainObject(item))
        .map(item => obj(item))
      const rawCount = finiteNumber(res.count)
      return {
        activeWork,
        count: rawCount !== undefined ? rawCount : activeWork.length
      } satisfies HermesUpdateActiveWorkView
    }

    case 'getHermesUpdateReceipt': {
      try {
        const res = await ctx.onDashboard(id, (base, token) =>
          dashboardRequestDetail(base, token, '/api/hermes/update/receipt', 'GET')
        )
        const receipt = isPlainObject(res.receipt) ? obj(res.receipt) : {}
        const summary = mapUpdateReceiptSummary(res.summary)
        return { receipt, summary } satisfies HermesUpdateReceiptView
      } catch (error) {
        if (error instanceof DashboardError && error.status === 404) {
          return null
        }
        throw error
      }
    }

    case 'getConfigIssues': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/config/issues?${pq}`)
      )
      const issues: HermesConfigIssue[] = arr(res.issues)
        .map((raw): HermesConfigIssue | undefined => {
          const item = obj(raw)
          const msg = sanitizeErrorDetail(str(item.message).trim())
          if (!msg) return undefined
          const hint = sanitizeErrorDetail(str(item.hint).trim())
          return {
            severity: str(item.severity).trim().toLowerCase() || 'warning',
            message: msg,
            ...(hint ? { hint } : {})
          }
        })
        .filter((item): item is HermesConfigIssue => Boolean(item))
      return { issues } satisfies HermesConfigIssuesView
    }

    case 'getCuratorStatus': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/curator?${pq}`)
      )
      const numOrNull = (val: unknown): number | null => finiteNumber(val) ?? null
      const lastRunAt = res.last_run_at ?? res.lastRunAt
      return {
        enabled: res.enabled !== false,
        paused: Boolean(res.paused),
        intervalHours: numOrNull(res.interval_hours ?? res.intervalHours),
        lastRunAt: typeof lastRunAt === 'string' || typeof lastRunAt === 'number' ? lastRunAt : null,
        minIdleHours: numOrNull(res.min_idle_hours ?? res.minIdleHours),
        staleAfterDays: numOrNull(res.stale_after_days ?? res.staleAfterDays),
        archiveAfterDays: numOrNull(res.archive_after_days ?? res.archiveAfterDays)
      } satisfies HermesCuratorStatus
    }

    case 'setCuratorPaused': {
      const paused = Boolean(req.paused)
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/curator/paused?${pq}`, 'PUT', { paused })
      )
      if (res.ok === false) {
        throw new DashboardError(sanitizeErrorDetail(str(res.detail || res.message || res.error)) || '更新记忆整理器状态失败')
      }
      return {
        ok: true,
        paused: typeof res.paused === 'boolean' ? res.paused : paused
      } satisfies HermesCuratorPauseResult
    }

    case 'runCuratorNow': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/curator/run?${pq}`, 'POST', {}, undefined, OPS_COMMAND_TIMEOUT_MS)
      )
      if (res.ok === false) {
        throw new DashboardError(sanitizeErrorDetail(str(res.detail || res.message || res.error)) || '启动记忆整理任务失败')
      }
      const actionId = str(res.action_id ?? res.actionId).trim()
      return {
        ok: true,
        name: str(res.name).trim() || 'curator-run',
        pid: num(res.pid),
        ...(actionId ? { actionId } : {}),
        alreadyRunning: Boolean(res.already_running ?? res.alreadyRunning)
      } satisfies HermesActionSpawnResult
    }

    case 'listWebhooks': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/webhooks?${pq}`)
      )
      const rawSubs = arr(res.subscriptions ?? res.webhooks ?? res.items)
      return {
        enabled: Boolean(res.enabled),
        baseUrl: str(res.base_url ?? res.baseUrl),
        subscriptions: rawSubs
          .map((item) => mapWebhookSubscription(item, false))
          .filter((item): item is HermesWebhookSubscription => Boolean(item))
      } satisfies HermesWebhooksView
    }

    case 'enableWebhooks': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/webhooks/enable?${pq}`, 'POST', {})
      )
      return {
        ok: res.ok !== false,
        enabled: typeof res.enabled === 'boolean' ? res.enabled : res.ok !== false,
        needsRestart: Boolean(res.needs_restart ?? res.needsRestart),
        restartStarted: Boolean(res.restart_started ?? res.restartStarted)
      }
    }

    case 'createWebhook': {
      const w = req.webhook
      const body: JsonRecord = {
        name: w.name,
        ...(w.description !== undefined ? { description: w.description } : {}),
        ...(w.events !== undefined ? { events: w.events } : {}),
        ...(w.prompt !== undefined ? { prompt: w.prompt } : {}),
        ...(w.script !== undefined ? { script: w.script } : {}),
        ...(w.skills !== undefined ? { skills: w.skills } : {}),
        ...(w.deliver !== undefined ? { deliver: w.deliver } : {}),
        ...(w.deliverOnly !== undefined ? { deliver_only: w.deliverOnly } : {}),
        ...(w.deliverChatId !== undefined ? { deliver_chat_id: w.deliverChatId } : {}),
        ...(w.secret !== undefined ? { secret: w.secret } : {}),
        ...(w.signature !== undefined ? { signature: w.signature } : {})
      }
      let res: JsonRecord
      try {
        res = await ctx.onDashboard(id, (base, token) =>
          dashboardRequestDetail(base, token, `/api/webhooks?${pq}`, 'POST', body)
        )
      } catch (error) {
        scrubSecretFromError(error, w.secret)
      }
      if (res.ok === false || res.success === false) {
        const msg = scrubSecretText(str(res.detail || res.message || res.error), [w.secret])
        throw new DashboardError(msg || '创建 Webhook 订阅失败')
      }
      const rawSub = obj(res.subscription ?? res.webhook ?? res)
      const mapped = mapWebhookSubscription({ ...rawSub, name: str(rawSub.name) || w.name }, true)!
      const returnedSecret = typeof res.secret === 'string' && res.secret
        ? res.secret
        : typeof rawSub.secret === 'string' && rawSub.secret
          ? rawSub.secret
          : undefined
      return {
        ...mapped,
        ...(returnedSecret ? { secret: returnedSecret } : {})
      }
    }

    case 'toggleWebhookEnabled': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(
          base,
          token,
          `/api/webhooks/${encodeURIComponent(req.name)}/enabled?${pq}`,
          'PUT',
          { enabled: req.enabled }
        )
      )
      if (res.ok === false || res.success === false) {
        throw new DashboardError(sanitizeErrorDetail(str(res.detail || res.message || res.error)) || '切换 Webhook 状态失败')
      }
      return {
        ok: true,
        name: str(res.name) || req.name,
        enabled: typeof res.enabled === 'boolean' ? res.enabled : req.enabled
      }
    }

    case 'deleteWebhook': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(
          base,
          token,
          `/api/webhooks/${encodeURIComponent(req.name)}?${pq}`,
          'DELETE'
        )
      )
      if (res.ok === false || res.success === false) {
        throw new DashboardError(sanitizeErrorDetail(str(res.detail || res.message || res.error)) || '删除 Webhook 订阅失败')
      }
      return {
        ok: true,
        name: str(res.name) || req.name
      }
    }
  }
}
