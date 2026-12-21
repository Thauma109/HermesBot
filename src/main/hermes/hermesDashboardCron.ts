import {
  isSafeRecordKey,
  type HermesCronBlueprint,
  HermesCronBlueprintField,
  HermesCronCancelResult,
  HermesCronJob,
  HermesCronJobRun,
  HermesCronTarget,
  HermesRpcRequest
} from '@shared/ipc'
import {
  arr,
  assertSafeSegment,
  dashboardGet,
  dashboardList,
  dashboardRequestDetail,
  DashboardError,
  obj,
  safeExternalHttpUrl,
  str,
  type JsonRecord
} from './hermesDashboard'
import { cronJobExecution, cronWriteError, type CronWriteAction } from './hermesCronJobState'
import type { DashboardAdminContext } from './hermesDashboardAdmin'

export type CronAdminReq = Extract<
  HermesRpcRequest,
  | { op: 'createJob' }
  | { op: 'updateJob' }
  | { op: 'listJobRuns' }
  | { op: 'listJobTargets' }
  | { op: 'toggleJob' }
  | { op: 'runJob' }
  | { op: 'deleteJob' }
  | { op: 'cancelJob' }
  | { op: 'listJobBlueprints' }
  | { op: 'instantiateJobBlueprint' }
>

function assertCronWriteOk(res: JsonRecord, action: CronWriteAction, jobId?: string): void {
  const error = cronWriteError(res, action, jobId)
  if (error) throw new DashboardError(error)
}

export function mapCronJob(row: JsonRecord): HermesCronJob {
  const id = str(row.id) || str(row.job_id)
  const scheduleConfig = obj(row.schedule)
  const schedule = str(row.schedule) || str(row.schedule_display) || str(scheduleConfig.display)
  const scheduleInput = str(row.schedule) || str(scheduleConfig.expr) || str(scheduleConfig.run_at) ||
    (scheduleConfig.kind === 'interval' && typeof scheduleConfig.minutes === 'number' ? `every ${scheduleConfig.minutes}m` : schedule)
  const repeat = typeof row.repeat === 'object' && row.repeat !== null ? obj(row.repeat).times : row.repeat
  const { state, running } = cronJobExecution(row)
  const paused = row.paused === true || state === 'paused' || (!state && row.enabled === false)
  const liveExecution = obj(row.live_execution)
  const latestExecution = obj(row.latest_execution)
  const runningExecutionId = str(liveExecution.id) || str(latestExecution.id) || null
  const lastStatus = str(row.last_status ?? row.lastStatus) || null
  const optStrOrNull = (val: unknown): string | null | undefined => {
    if (val === undefined) return undefined
    if (val === null) return null
    if (typeof val === 'string') return val.trim() || null
    return undefined
  }
  const optStrArrayOrNull = (val: unknown): string[] | null | undefined => {
    if (val === undefined) return undefined
    if (val === null) return null
    if (Array.isArray(val)) return val.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map(v => v.trim())
    return undefined
  }
  const model = optStrOrNull(row.model)
  const provider = optStrOrNull(row.provider)
  const skills = optStrArrayOrNull(row.skills)
  const workdir = optStrOrNull(row.workdir)
  const timezone = optStrOrNull(row.timezone)
  const script = optStrOrNull(row.script)
  const rawNoAgent = row.no_agent !== undefined ? row.no_agent : row.noAgent
  const noAgent = typeof rawNoAgent === 'boolean' ? rawNoAgent : undefined
  const rawToolsets = row.enabled_toolsets !== undefined ? row.enabled_toolsets : row.enabledToolsets
  const enabledToolsets = optStrArrayOrNull(rawToolsets)
  const rawLastRunAt = row.last_run_at ?? row.lastRunAt ?? null
  const lastRunAt = typeof rawLastRunAt === 'string' || typeof rawLastRunAt === 'number' ? rawLastRunAt : null
  const rawNextRunAt = row.next_run_at ?? row.nextRunAt ?? null
  const nextRunAt = typeof rawNextRunAt === 'string' || typeof rawNextRunAt === 'number' ? rawNextRunAt : null
  return {
    id,
    name: str(row.name) || id,
    schedule,
    scheduleInput,
    ...(typeof row.prompt === 'string' ? { prompt: row.prompt } : {}),
    enabled: row.enabled !== false && !paused,
    paused,
    state,
    ...(typeof row.deliver === 'string' ? { deliver: row.deliver } : {}),
    repeat: typeof repeat === 'string' || typeof repeat === 'number' ? repeat : null,
    lastRunAt,
    nextRunAt,
    running,
    runningExecutionId,
    lastStatus,
    ...(model !== undefined ? { model } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(skills !== undefined ? { skills } : {}),
    ...(workdir !== undefined ? { workdir } : {}),
    ...(timezone !== undefined ? { timezone } : {}),
    ...(script !== undefined ? { script } : {}),
    ...(noAgent !== undefined ? { noAgent } : {}),
    ...(enabledToolsets !== undefined ? { enabledToolsets } : {})
  }
}

function mapCronBlueprintField(raw: unknown): HermesCronBlueprintField | undefined {
  const row = obj(raw)
  const name = str(row.name).trim()
  if (!name || !isSafeRecordKey(name)) return undefined
  const defaultValue = typeof row.default === 'string'
    ? row.default
    : row.default === null || row.default === undefined
      ? null
      : String(row.default)
  return {
    name,
    type: str(row.type) || 'text',
    label: str(row.label) || name,
    default: defaultValue,
    options: arr(row.options).filter((opt): opt is string => typeof opt === 'string'),
    optional: Boolean(row.optional),
    ...(typeof row.strict === 'boolean' ? { strict: row.strict } : {}),
    help: str(row.help)
  }
}

function mapCronBlueprint(raw: unknown): HermesCronBlueprint | undefined {
  const row = obj(raw)
  const key = str(row.key).trim()
  if (!key) return undefined
  const source = row.source === 'builtin' || row.source === 'plugin' ? row.source : undefined
  return {
    key,
    title: str(row.title) || key,
    description: str(row.description),
    category: str(row.category),
    tags: arr(row.tags).filter((tag): tag is string => typeof tag === 'string'),
    fields: arr(row.fields).map(mapCronBlueprintField).filter((f): f is HermesCronBlueprintField => Boolean(f)),
    command: str(row.command),
    appUrl: safeExternalHttpUrl(row.appUrl ?? row.app_url) ?? '',
    ...(source !== undefined ? { source } : {}),
    ...(row.plugin !== undefined ? { plugin: typeof row.plugin === 'string' ? row.plugin : null } : {})
  }
}

export async function handleCronAdminRpc(
  ctx: DashboardAdminContext,
  req: CronAdminReq,
  profile: string,
  pq: string
): Promise<unknown> {
  const id = req.accountId
  switch (req.op) {
    case 'listJobTargets': {
      const data = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/cron/delivery-targets?${pq}`)
      )
      return arr(data.targets).map(raw => {
        const row = obj(raw)
        return {
          id: str(row.id) || 'local',
          name: str(row.name) || str(row.id) || 'Local',
          homeTargetSet: row.home_target_set !== false,
          homeEnvVar: typeof row.home_env_var === 'string' ? row.home_env_var : null
        } satisfies HermesCronTarget
      })
    }
    case 'listJobRuns': {
      const jobId = assertSafeSegment(req.jobId, '定时任务 ID')
      const limit = Math.max(1, Math.min(100, Math.floor(Number(req.limit) || 20)))
      const query = new URLSearchParams({ profile, limit: String(limit) })
      const rows = await ctx.onDashboard(id, (base, token) =>
        dashboardList(base, token, `/api/cron/jobs/${encodeURIComponent(jobId)}/runs?${query}`, 'runs')
      )
      return rows.map(row => ({
        id: str(row.id) || undefined,
        startedAt: (row.started_at ?? row.startedAt ?? null) as string | number | null,
        finishedAt: (row.finished_at ?? row.finishedAt ?? row.ended_at ?? null) as string | number | null,
        status: str(row.status) || (row.success === true ? 'success' : row.success === false || row.error ? 'failed' :
          row.scheduler_owned === true ? 'running' : row.ended_at != null ? 'finished' : 'unknown'),
        summary: str(row.summary) || str(row.output) || str(row.preview) || str(row.title) || undefined,
        error: str(row.error) || undefined,
        durationMs: typeof row.duration_ms === 'number' ? row.duration_ms : undefined
      } satisfies HermesCronJobRun))
    }
    case 'createJob': {
      const name = str(req.job?.name).trim()
      const schedule = str(req.job?.schedule).trim()
      const prompt = str(req.job?.prompt).trim()
      const script = typeof req.job?.script === 'string' ? req.job.script.trim() : ''
      const noAgent = req.job?.noAgent === true
      if (!schedule) throw new DashboardError('请填写定时周期')
      if (!prompt && !(noAgent && script)) {
        throw new DashboardError(noAgent ? '仅脚本模式需要填写脚本路径或命令' : '请填写定时周期与任务提示词')
      }
      const cleanStrList = (raw: unknown): string[] | undefined => {
        if (!Array.isArray(raw)) return undefined
        return raw.map(item => str(item).trim()).filter(Boolean)
      }
      const skills = cleanStrList(req.job?.skills)
      const enabledToolsets = Array.isArray(req.job?.enabledToolsets)
        ? req.job.enabledToolsets.map(item => str(item).trim()).filter(Boolean)
        : undefined
      const model = typeof req.job?.model === 'string' ? req.job.model.trim() : ''
      const provider = typeof req.job?.provider === 'string' ? req.job.provider.trim() : ''
      const workdir = typeof req.job?.workdir === 'string' ? req.job.workdir.trim() : ''
      const timezone = typeof req.job?.timezone === 'string' ? req.job.timezone.trim() : ''
      const body: JsonRecord = {
        name,
        schedule,
        prompt,
        deliver: str(req.job.deliver).trim() || 'local',
        paused: req.job.paused === true,
        ...(req.job.repeat !== undefined && req.job.repeat !== '' ? { repeat: req.job.repeat } : {}),
        ...(model ? { model } : {}),
        ...(provider ? { provider } : {}),
        ...(skills && skills.length ? { skills } : {}),
        ...(workdir ? { workdir } : {}),
        ...(timezone ? { timezone } : {}),
        ...(script ? { script } : {}),
        ...(noAgent ? { no_agent: true } : {}),
        ...(enabledToolsets !== undefined ? { enabled_toolsets: enabledToolsets } : {})
      }
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/cron/jobs?${pq}`, 'POST', body)
      )
      assertCronWriteOk(res, 'create')
      const mapped = mapCronJob(obj(res.job ?? res))
      if (!mapped.id) throw new DashboardError('网关未返回有效的定时任务 ID', 502)
      return mapped
    }
    case 'updateJob': {
      const jobId = assertSafeSegment(req.jobId, '定时任务 ID')
      const updates: JsonRecord = {}
      if (typeof req.updates?.name === 'string') updates.name = req.updates.name.trim()
      if (typeof req.updates?.schedule === 'string' && req.updates.schedule.trim()) {
        updates.schedule = req.updates.schedule.trim()
      }
      if (typeof req.updates?.prompt === 'string') {
        const trimmedPrompt = req.updates.prompt.trim()
        if (trimmedPrompt || req.updates.noAgent === true) {
          updates.prompt = trimmedPrompt
        }
      }
      if (typeof req.updates?.deliver === 'string' && req.updates.deliver.trim()) {
        updates.deliver = req.updates.deliver.trim()
      }
      if (typeof req.updates?.enabled === 'boolean') {
        updates.enabled = req.updates.enabled
      } else if (typeof req.updates?.paused === 'boolean') {
        updates.enabled = !req.updates.paused
      }
      if (req.updates?.repeat !== undefined) updates.repeat = req.updates.repeat
      const optionalTextUpdate = (value: string | null | undefined, wireKey: string) => {
        if (value === undefined) return
        if (value === null) {
          updates[wireKey] = null
        } else if (typeof value === 'string') {
          updates[wireKey] = value.trim() || null
        }
      }
      optionalTextUpdate(req.updates?.model, 'model')
      optionalTextUpdate(req.updates?.provider, 'provider')
      optionalTextUpdate(req.updates?.workdir, 'workdir')
      optionalTextUpdate(req.updates?.timezone, 'timezone')
      optionalTextUpdate(req.updates?.script, 'script')
      if (req.updates?.skills !== undefined) {
        updates.skills = req.updates.skills === null
          ? null
          : Array.isArray(req.updates.skills)
            ? req.updates.skills.map(item => str(item).trim()).filter(Boolean)
            : null
      }
      if (typeof req.updates?.noAgent === 'boolean') {
        updates.no_agent = req.updates.noAgent
      }
      if (req.updates?.enabledToolsets !== undefined) {
        // [] is the explicit zero-tool allowlist; null clears the restriction.
        updates.enabled_toolsets = req.updates.enabledToolsets === null
          ? null
          : Array.isArray(req.updates.enabledToolsets)
            ? req.updates.enabledToolsets.map(item => str(item).trim()).filter(Boolean)
            : null
      }
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/cron/jobs/${encodeURIComponent(jobId)}?${pq}`, 'PUT', { updates })
      )
      assertCronWriteOk(res, 'update', jobId)
      const mapped = mapCronJob(obj(res.job ?? res))
      if (!mapped.id) throw new DashboardError('网关未返回有效的定时任务 ID', 502)
      return mapped
    }
    case 'toggleJob': {
      const jobId = assertSafeSegment(req.jobId, '定时任务 ID')
      const action = req.pause ? 'pause' : 'resume'
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/cron/jobs/${encodeURIComponent(jobId)}/${action}?${pq}`, 'POST', {})
      )
      assertCronWriteOk(res, action, jobId)
      return res
    }
    case 'runJob': {
      const jobId = assertSafeSegment(req.jobId, '定时任务 ID')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/cron/jobs/${encodeURIComponent(jobId)}/trigger?${pq}`, 'POST', {}, undefined, 600_000)
      )
      assertCronWriteOk(res, 'run', jobId)
      return res
    }
    case 'deleteJob': {
      const jobId = assertSafeSegment(req.jobId, '定时任务 ID')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/cron/jobs/${encodeURIComponent(jobId)}?${pq}`, 'DELETE')
      )
      assertCronWriteOk(res, 'delete', jobId)
      return res
    }
    case 'cancelJob': {
      const jobId = assertSafeSegment(req.jobId, '定时任务 ID')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/cron/jobs/${encodeURIComponent(jobId)}/cancel?${pq}`, 'POST', {})
      )
      assertCronWriteOk(res, 'cancel', jobId)
      return {
        cancelled: res.cancelled === true,
        detail: str(res.detail) || undefined,
        executionId: typeof res.execution_id === 'string' ? res.execution_id : null,
        jobId: str(res.job_id) || jobId
      } satisfies HermesCronCancelResult
    }
    case 'listJobBlueprints': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/cron/blueprints?${pq}`, 'GET')
      )
      return arr(res.blueprints).map(mapCronBlueprint).filter((bp): bp is HermesCronBlueprint => Boolean(bp))
    }
    case 'instantiateJobBlueprint': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/cron/blueprints/instantiate?${pq}`, 'POST', {
          blueprint: req.blueprint,
          values: req.values
        })
      )
      assertCronWriteOk(res, 'blueprint')
      const mapped = mapCronJob(obj(res.job ?? res))
      if (!mapped.id) throw new DashboardError('网关未返回有效的定时任务 ID', 502)
      return mapped
    }
  }
}
