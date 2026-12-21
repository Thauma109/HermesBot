import {
  isSafeRecordKey,
  type HermesActionSpawnResult,
  type HermesGatewayActionReceipt,
  type HermesGatewayActionStatus,
  type HermesOfficialSkillInfo,
  type HermesRpcRequest,
  type HermesSkillHubInstalledEntry,
  type HermesSkillHubItem,
  type HermesSkillHubPreview,
  type HermesSkillHubScanFinding,
  type HermesSkillHubScanResult,
  type HermesSkillHubSearchView,
  type HermesSkillHubSource,
  type HermesSkillHubSourcesView,
  type HermesSkillHubUpdateItem
} from '@shared/ipc'
import {
  arr,
  assertSafeSegment,
  dashboardGetJson,
  dashboardRequestDetail,
  DashboardError,
  num,
  obj,
  safeExternalHttpUrl,
  sanitizeErrorDetail,
  str,
  type JsonRecord
} from './hermesDashboard'
import type { DashboardAdminContext } from './hermesDashboardAdmin'

export type SkillsAdminReq = Extract<
  HermesRpcRequest,
  | { op: 'listSkillHubSources' }
  | { op: 'listOfficialSkills' }
  | { op: 'searchSkillHub' }
  | { op: 'previewSkillHub' }
  | { op: 'scanSkillHub' }
  | { op: 'installSkillHub' }
  | { op: 'uninstallSkillHub' }
  | { op: 'updateSkillHub' }
  | { op: 'listSkillHubUpdates' }
  | { op: 'getGatewayActionStatus' }
>

const SKILL_HUB_SLOW_TIMEOUT_MS = 45_000
const SKILL_HUB_UPDATES_TIMEOUT_MS = 120_000

function mapSkillHubItem(raw: unknown): HermesSkillHubItem | undefined {
  const m = obj(raw)
  const name = str(m.name)
  const identifier = str(m.identifier)
  if (!name && !identifier) return undefined
  return {
    name: name || identifier,
    description: str(m.description),
    source: str(m.source),
    identifier: identifier || name,
    trustLevel: str(m.trust_level ?? m.trustLevel) || 'community',
    repo: safeExternalHttpUrl(m.repo) ?? null,
    tags: arr(m.tags).filter((tag): tag is string => typeof tag === 'string')
  }
}

function mapInstalledMap(raw: unknown): Record<string, HermesSkillHubInstalledEntry> {
  const out = Object.create(null) as Record<string, HermesSkillHubInstalledEntry>
  for (const [key, val] of Object.entries(obj(raw))) {
    if (!isSafeRecordKey(key)) continue
    const entry = obj(val)
    const rawName = entry.name
    const rawTrust = entry.trust_level ?? entry.trustLevel
    const rawVerdict = entry.scan_verdict ?? entry.scanVerdict
    out[key] = {
      name: typeof rawName === 'string' ? rawName : null,
      trustLevel: typeof rawTrust === 'string' ? rawTrust : null,
      scanVerdict: typeof rawVerdict === 'string' ? rawVerdict : null
    }
  }
  return out
}

function mapActionSpawnResult(res: JsonRecord, fallbackName = ''): HermesActionSpawnResult {
  if (res.ok === false || res.success === false) {
    const detail = sanitizeErrorDetail(str(res.detail || res.message || res.error))
    throw new DashboardError(detail || '网关未启动技能操作任务')
  }
  const actionId = str(res.action_id ?? res.actionId)
  return {
    ok: true,
    name: str(res.name) || str(res.action) || fallbackName,
    pid: num(res.pid),
    ...(actionId ? { actionId } : {}),
    alreadyRunning: Boolean(res.already_running ?? res.alreadyRunning)
  }
}

function mapPolicy(rawPolicy: unknown, rawVerdict: unknown): 'allow' | 'ask' | 'block' {
  if (rawPolicy === 'allow' || rawPolicy === 'ask' || rawPolicy === 'block') {
    return rawPolicy
  }
  const verdict = str(rawVerdict).trim().toLowerCase()
  return verdict === 'caution' || verdict === 'warn' ? 'ask' : 'block'
}

export async function handleSkillsAdminRpc(
  ctx: DashboardAdminContext,
  req: SkillsAdminReq,
  profile: string,
  pq: string
): Promise<unknown> {
  const id = req.accountId
  switch (req.op) {
    case 'listSkillHubSources': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/skills/hub/sources?${pq}`, 'GET')
      )
      const sources = arr(res.sources)
        .map((raw): HermesSkillHubSource | undefined => {
          const s = obj(raw)
          const sid = str(s.id)
          if (!sid) return undefined
          const rateLimited = s.rate_limited ?? s.rateLimited
          return {
            id: sid,
            label: str(s.label) || sid,
            ...(typeof s.available === 'boolean' ? { available: s.available } : {}),
            ...(typeof rateLimited === 'boolean' ? { rateLimited } : {}),
            ...(typeof s.searchable === 'boolean' ? { searchable: s.searchable } : {})
          }
        })
        .filter((s): s is HermesSkillHubSource => Boolean(s))
      return {
        sources,
        indexAvailable: Boolean(res.index_available ?? res.indexAvailable),
        featured: arr(res.featured).map(mapSkillHubItem).filter((item): item is HermesSkillHubItem => Boolean(item)),
        installed: mapInstalledMap(res.installed)
      } satisfies HermesSkillHubSourcesView
    }

    case 'listOfficialSkills': {
      const raw = await ctx.onDashboard(id, (base, token) =>
        dashboardGetJson(base, token, `/api/skills/hub/official?${pq}`)
      )
      const rows = Array.isArray(raw)
        ? raw
        : arr(obj(raw).skills ?? obj(raw).official ?? obj(raw).items ?? obj(raw).data)
      return rows
        .map((entry): HermesOfficialSkillInfo | undefined => {
          const row = obj(entry)
          const base = mapSkillHubItem(row)
          if (!base) return undefined
          return {
            ...base,
            category: str(row.category),
            installed: Boolean(row.installed)
          }
        })
        .filter((item): item is HermesOfficialSkillInfo => Boolean(item))
    }

    case 'searchSkillHub': {
      const query = new URLSearchParams({ q: req.query })
      if (req.source) query.set('source', req.source)
      if (req.limit !== undefined) query.set('limit', String(req.limit))
      query.set('profile', profile)
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/skills/hub/search?${query}`, 'GET', undefined, undefined, SKILL_HUB_SLOW_TIMEOUT_MS)
      )
      const sourceCounts = Object.create(null) as Record<string, number>
      for (const [k, v] of Object.entries(obj(res.source_counts ?? res.sourceCounts))) {
        if (isSafeRecordKey(k) && typeof v === 'number' && Number.isFinite(v)) {
          sourceCounts[k] = v
        }
      }
      return {
        results: arr(res.results).map(mapSkillHubItem).filter((item): item is HermesSkillHubItem => Boolean(item)),
        sourceCounts,
        timedOut: arr(res.timed_out ?? res.timedOut).filter((v): v is string => typeof v === 'string'),
        installed: mapInstalledMap(res.installed)
      } satisfies HermesSkillHubSearchView
    }

    case 'previewSkillHub': {
      const query = new URLSearchParams({ identifier: req.identifier, profile })
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/skills/hub/preview?${query}`, 'GET', undefined, undefined, SKILL_HUB_SLOW_TIMEOUT_MS)
      )
      const mapped = mapSkillHubItem(res) ?? {
        name: str(res.name) || req.identifier,
        description: str(res.description),
        source: str(res.source),
        identifier: str(res.identifier) || req.identifier,
        trustLevel: str(res.trust_level ?? res.trustLevel) || 'community',
        repo: safeExternalHttpUrl(res.repo) ?? null,
        tags: arr(res.tags).filter((tag): tag is string => typeof tag === 'string')
      }
      return {
        ...mapped,
        skillMd: str(res.skill_md ?? res.skillMd),
        files: arr(res.files).filter((v): v is string => typeof v === 'string')
      } satisfies HermesSkillHubPreview
    }

    case 'scanSkillHub': {
      const query = new URLSearchParams({ identifier: req.identifier, profile })
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/skills/hub/scan?${query}`, 'GET', undefined, undefined, SKILL_HUB_SLOW_TIMEOUT_MS)
      )
      const severityCounts = Object.create(null) as Record<string, number>
      for (const [k, v] of Object.entries(obj(res.severity_counts ?? res.severityCounts))) {
        if (isSafeRecordKey(k) && typeof v === 'number' && Number.isFinite(v)) {
          severityCounts[k] = v
        }
      }
      const rawTier1 = res.tier1
      let tier1: HermesSkillHubScanResult['tier1']
      if (rawTier1 && typeof rawTier1 === 'object' && !Array.isArray(rawTier1)) {
        const t1 = obj(rawTier1)
        const incompleteChecks = t1.incomplete_checks ?? t1.incompleteChecks
        tier1 = {
          passed: Boolean(t1.passed),
          ...(typeof incompleteChecks === 'boolean' ? { incompleteChecks } : {}),
          findings: arr(t1.findings).map((rawFinding) => {
            const f = obj(rawFinding)
            const secretsClass = f.secrets_class ?? f.secretsClass
            return {
              check: str(f.check),
              validator: str(f.validator),
              severity: str(f.severity),
              message: str(f.message),
              ...(typeof f.file === 'string' ? { file: f.file } : {}),
              ...(f.line !== undefined ? { line: typeof f.line === 'number' ? f.line : null } : {}),
              ...(typeof secretsClass === 'boolean' ? { secretsClass } : {})
            }
          })
        }
      } else if (rawTier1 === null) {
        tier1 = null
      }
      const policyReason = res.policy_reason ?? res.policyReason
      return {
        name: str(res.name) || req.identifier,
        identifier: str(res.identifier) || req.identifier,
        source: str(res.source),
        trustLevel: str(res.trust_level ?? res.trustLevel) || 'community',
        verdict: str(res.verdict),
        summary: str(res.summary),
        policy: mapPolicy(res.policy, res.verdict),
        policyReason: typeof policyReason === 'string' ? policyReason : null,
        findings: arr(res.findings).map((rawFinding): HermesSkillHubScanFinding => {
          const f = obj(rawFinding)
          return {
            severity: str(f.severity),
            category: str(f.category),
            file: str(f.file),
            line: typeof f.line === 'number' ? f.line : null,
            description: str(f.description)
          }
        }),
        severityCounts,
        ...(tier1 !== undefined ? { tier1 } : {})
      } satisfies HermesSkillHubScanResult
    }

    case 'installSkillHub': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/skills/hub/install?${pq}`, 'POST', {
          identifier: req.identifier,
          profile
        })
      )
      return mapActionSpawnResult(res)
    }

    case 'uninstallSkillHub': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/skills/hub/uninstall?${pq}`, 'POST', {
          name: req.name,
          profile
        })
      )
      return mapActionSpawnResult(res, req.name)
    }

    case 'updateSkillHub': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/skills/hub/update?${pq}`, 'POST', {
          profile
        })
      )
      return mapActionSpawnResult(res)
    }

    case 'listSkillHubUpdates': {
      const raw = await ctx.onDashboard(id, (base, token) =>
        dashboardGetJson(base, token, `/api/skills/hub/updates?${pq}`, undefined, SKILL_HUB_UPDATES_TIMEOUT_MS)
      )
      const rows = Array.isArray(raw)
        ? raw
        : arr(obj(raw).updates ?? obj(raw).items ?? obj(raw).skills ?? obj(raw).data)
      return rows
        .map((entry): HermesSkillHubUpdateItem | undefined => {
          const u = obj(entry)
          const name = str(u.name)
          const identifier = str(u.identifier)
          if (!name && !identifier) return undefined
          return {
            name: name || identifier,
            identifier: identifier || name,
            source: str(u.source)
          }
        })
        .filter((item): item is HermesSkillHubUpdateItem => Boolean(item))
    }

    case 'getGatewayActionStatus': {
      const name = assertSafeSegment(req.name, '任务名称')
      const lines = Math.max(1, Math.min(2000, Math.floor(Number(req.lines) || 50)))
      const query = new URLSearchParams({ lines: String(lines) })
      const requestedActionId = typeof req.actionId === 'string' ? req.actionId.trim() : ''
      if (requestedActionId) query.set('action_id', requestedActionId)
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/actions/${encodeURIComponent(name)}/status?${query}`, 'GET')
      )
      const actionId = str(res.action_id ?? res.actionId)
      const archive = typeof res.archive === 'string' && res.archive.trim() ? res.archive.trim() : undefined
      const exitCode = res.exit_code ?? res.exitCode
      const waitingForIdle = res.waiting_for_idle ?? res.waitingForIdle
      const canCancel = res.can_cancel ?? res.canCancel
      const rawWaitRemaining = res.wait_remaining_s !== undefined ? res.wait_remaining_s : res.waitRemainingSeconds
      const waitRemainingSeconds = rawWaitRemaining === null
        ? null
        : typeof rawWaitRemaining === 'number' && Number.isFinite(rawWaitRemaining)
          ? rawWaitRemaining
          : undefined
      const rawActiveWork = res.active_work ?? res.activeWork
      const activeWork = Array.isArray(rawActiveWork)
        ? rawActiveWork
            .filter((entry): entry is JsonRecord => Boolean(entry) && typeof entry === 'object' && !Array.isArray(entry))
            .map((entry) => obj(entry))
        : undefined
      let receipt: HermesGatewayActionReceipt | null | undefined
      if (res.receipt === null) {
        receipt = null
      } else if (res.receipt && typeof res.receipt === 'object' && !Array.isArray(res.receipt)) {
        const r = obj(res.receipt)
        const strOrNull = (val: unknown) => (val === null ? null : typeof val === 'string' ? val : undefined)
        const outcome = strOrNull(r.outcome)
        const startedAt = strOrNull(r.started_at !== undefined ? r.started_at : r.startedAt)
        const finishedAt = strOrNull(r.finished_at !== undefined ? r.finished_at : r.finishedAt)
        const receiptActionId = strOrNull(r.action_id !== undefined ? r.action_id : r.actionId)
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
                return { step, reason: str(f.reason) }
              })
              .filter((f): f is { step: string; reason: string } => Boolean(f))
          : undefined
        const rawUserAction = r.user_action !== undefined ? r.user_action : r.userAction
        const userAction = rawUserAction === null
          ? null
          : rawUserAction && typeof rawUserAction === 'object' && !Array.isArray(rawUserAction)
            ? obj(rawUserAction)
            : undefined
        receipt = {
          ...(outcome !== undefined ? { outcome } : {}),
          ...(startedAt !== undefined ? { startedAt } : {}),
          ...(finishedAt !== undefined ? { finishedAt } : {}),
          ...(receiptActionId !== undefined ? { actionId: receiptActionId } : {}),
          ...(preSha !== undefined ? { preSha } : {}),
          ...(postSha !== undefined ? { postSha } : {}),
          ...(postVersion !== undefined ? { postVersion } : {}),
          ...(fleetStates !== undefined ? { fleetStates } : {}),
          ...(followups !== undefined ? { followups } : {}),
          ...(userAction !== undefined ? { userAction } : {})
        }
      }
      return {
        name: str(res.name) || name,
        running: Boolean(res.running),
        exitCode: typeof exitCode === 'number' ? exitCode : null,
        pid: typeof res.pid === 'number' ? res.pid : null,
        lines: arr(res.lines).filter((v): v is string => typeof v === 'string'),
        ...(actionId ? { actionId } : {}),
        ...(archive ? { archive } : {}),
        ...(typeof waitingForIdle === 'boolean' ? { waitingForIdle } : {}),
        ...(typeof canCancel === 'boolean' ? { canCancel } : {}),
        ...(typeof res.cancelling === 'boolean' ? { cancelling: res.cancelling } : {}),
        ...(typeof res.cancelled === 'boolean' ? { cancelled: res.cancelled } : {}),
        ...(waitRemainingSeconds !== undefined ? { waitRemainingSeconds } : {}),
        ...(activeWork !== undefined ? { activeWork } : {}),
        ...(receipt !== undefined ? { receipt } : {})
      } satisfies HermesGatewayActionStatus
    }
  }
}
