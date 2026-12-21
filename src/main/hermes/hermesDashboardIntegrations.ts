import type {
  HermesMcpCatalogEntry,
  HermesMcpCatalogEnvRequirement,
  HermesMcpCatalogView,
  HermesMcpToolsFilter
} from '@shared/hermesSettings'
import type {
  HermesChannelQrApplyResult,
  HermesChannelQrPlatform,
  HermesChannelQrStartResult,
  HermesChannelQrStatusResult,
  HermesMcpTestResult,
  HermesMcpToolsFilterResult,
  HermesMessagingChannelSaveResult,
  HermesMessagingChannelTestResult,
  HermesMessagingLiveApply,
  HermesPairingItem,
  HermesRpcRequest
} from '@shared/ipc'
import {
  arr,
  assertSafeSegment,
  checkHttpEndpoint,
  credentialWrite,
  dashboardGet,
  dashboardRequest,
  dashboardRequestDetail,
  DashboardError,
  obj,
  safeExternalHttpUrl,
  sanitizeErrorDetail,
  str,
  type JsonRecord
} from './hermesDashboard'
import type { DashboardAdminContext } from './hermesDashboardAdmin'
import { scrubSecretText } from '../secretRedaction'
import { cancelMcpOAuth, pollMcpOAuth, startMcpOAuth } from './hermesMcpOAuth'

export type IntegrationsAdminReq = Extract<
  HermesRpcRequest,
  | { op: 'addMcpServer' }
  | { op: 'removeMcpServer' }
  | { op: 'testMcpServer' }
  | { op: 'updateMcpServerTools' }
  | { op: 'saveMessagingChannelConfig' }
  | { op: 'testMessagingChannel' }
  | { op: 'listPairings' }
  | { op: 'decidePairing' }
  | { op: 'listMcpCatalog' }
  | { op: 'installMcpCatalogEntry' }
  | { op: 'startMcpOAuth' }
  | { op: 'pollMcpOAuth' }
  | { op: 'cancelMcpOAuth' }
  | { op: 'startChannelQrOnboarding' }
  | { op: 'getChannelQrOnboardingStatus' }
  | { op: 'applyChannelQrOnboarding' }
  | { op: 'cancelChannelQrOnboarding' }
>

function mapMcpCatalogEntry(row: JsonRecord): HermesMcpCatalogEntry | undefined {
  const name = str(row.name).trim()
  if (!name) return
  const requiredEnv: HermesMcpCatalogEnvRequirement[] = []
  for (const raw of arr(row.required_env)) {
    const item = obj(raw)
    const envName = str(item.name).trim()
    if (!envName) continue
    requiredEnv.push({
      name: envName,
      prompt: str(item.prompt).trim() || undefined,
      required: item.required !== false
    })
  }
  const args = arr(row.args).map(v => (typeof v === 'string' ? v : '')).filter(Boolean)
  const bootstrap = arr(row.bootstrap).map(v => (typeof v === 'string' ? v : '')).filter(Boolean)
  const defaultEnabled = Array.isArray(row.default_enabled)
    ? row.default_enabled.map(v => (typeof v === 'string' ? v : '')).filter(Boolean)
    : undefined
  return {
    name,
    description: str(row.description).trim() || undefined,
    connectorSlug: str(row.connector_slug).trim() || undefined,
    source: str(row.source).trim() || undefined,
    transport: str(row.transport).trim() || 'stdio',
    authType: str(row.auth_type).trim() || undefined,
    requiredEnv,
    command: str(row.command).trim() || undefined,
    args: args.length ? args : undefined,
    url: str(row.url).trim() || undefined,
    installUrl: str(row.install_url).trim() || undefined,
    installRef: str(row.install_ref).trim() || undefined,
    bootstrap: bootstrap.length ? bootstrap : undefined,
    defaultEnabled,
    postInstall: str(row.post_install).trim() || undefined,
    needsInstall: row.needs_install === true,
    installed: row.installed === true,
    enabled: row.enabled === true
  }
}

function scrubSecretsFromError(error: unknown, secrets: string[]): never {
  if (error instanceof DashboardError) {
    const msg = scrubSecretText(error.message, secrets)
    if (msg !== error.message) {
      throw new DashboardError(msg, error.status, error.code)
    }
    throw error
  }
  if (error instanceof Error) {
    const msg = scrubSecretText(error.message, secrets)
    if (msg !== error.message) {
      throw new DashboardError(msg)
    }
  }
  throw error
}

function assertQrPlatform(raw: unknown): HermesChannelQrPlatform {
  if (raw !== 'whatsapp' && raw !== 'telegram') {
    throw new DashboardError('目前仅支持 WhatsApp 与 Telegram 扫码引导')
  }
  return raw
}

function mapQrStatusFields(platform: HermesChannelQrPlatform, pairingId: string, res: JsonRecord): HermesChannelQrStatusResult {
  const optStrOrNull = (val: unknown): string | null | undefined =>
    val === null ? null : typeof val === 'string' && val.trim() ? val.trim() : undefined
  const qrPayload = optStrOrNull(res.qr_payload !== undefined ? res.qr_payload : res.qrPayload)
  const expiresAt = optStrOrNull(res.expires_at !== undefined ? res.expires_at : res.expiresAt)
  const botUsername = optStrOrNull(res.bot_username !== undefined ? res.bot_username : res.botUsername)
  const ownerUserId = optStrOrNull(res.owner_user_id !== undefined ? res.owner_user_id : res.ownerUserId)
  const accountIdVal = optStrOrNull(res.account_id !== undefined ? res.account_id : res.accountId)
  const accountName = optStrOrNull(res.account_name !== undefined ? res.account_name : res.accountName)
  const accountPhone = optStrOrNull(res.account_phone !== undefined ? res.account_phone : res.accountPhone)
  const rawErr = res.error
  const error = rawErr === null
    ? null
    : typeof rawErr === 'string' && rawErr.trim()
      ? sanitizeErrorDetail(rawErr.trim())
      : undefined
  const mode = str(res.mode).trim()
  const allowedUsers = str(res.allowed_users ?? res.allowedUsers).trim()
  return {
    platform,
    pairingId: str(res.pairing_id ?? res.pairingId).trim() || pairingId,
    status: str(res.status).trim() || 'waiting',
    ...(qrPayload !== undefined ? { qrPayload } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(botUsername !== undefined ? { botUsername } : {}),
    ...(ownerUserId !== undefined ? { ownerUserId } : {}),
    ...(mode ? { mode } : {}),
    ...(allowedUsers ? { allowedUsers } : {}),
    ...(accountIdVal !== undefined ? { accountId: accountIdVal } : {}),
    ...(accountName !== undefined ? { accountName } : {}),
    ...(accountPhone !== undefined ? { accountPhone } : {}),
    ...(error !== undefined ? { error } : {})
  }
}

export async function handleIntegrationsAdminRpc(
  ctx: DashboardAdminContext,
  req: IntegrationsAdminReq,
  profile: string,
  pq: string
): Promise<unknown> {
  const id = req.accountId
  switch (req.op) {
    case 'addMcpServer': {
      const name = assertSafeSegment(req.server?.name, 'MCP 服务名称')
      const url = str(req.server?.url).trim()
      const command = str(req.server?.command).trim()
      if (Boolean(url) === Boolean(command)) throw new DashboardError('请选择 HTTP 地址或 Stdio 命令')
      if (url) checkHttpEndpoint(url)
      const body: JsonRecord = {
        name,
        profile,
        ...(url ? { url } : {}),
        ...(command ? { command } : {}),
        ...(Array.isArray(req.server?.args) && req.server.args.length ? { args: req.server.args } : {}),
        ...(req.server?.env && Object.keys(req.server.env).length ? { env: req.server.env } : {}),
        ...(req.server?.auth ? { auth: req.server.auth } : {}),
        ...(req.server?.bearerToken?.trim() ? { bearer_token: req.server.bearerToken.trim() } : {})
      }
      return credentialWrite(ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/mcp/servers?${pq}`, 'POST', body)
      ))
    }
    case 'removeMcpServer': {
      const name = assertSafeSegment(req.name, 'MCP 服务名称')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/mcp/servers/${encodeURIComponent(name)}?${pq}`, 'DELETE')
      )
      if (res.ok === false || res.success === false) {
        const detail = sanitizeErrorDetail(str(res.detail || res.message || res.error))
        throw new DashboardError(detail || '删除 MCP 服务失败')
      }
      return res
    }
    case 'testMcpServer': {
      const name = assertSafeSegment(req.name, 'MCP 服务名称')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/mcp/servers/${encodeURIComponent(name)}/test?${pq}`, 'POST', {})
      )
      return {
        ok: res.ok !== false,
        message: res.ok === false ? '网关连接测试未通过' : undefined,
        tools: arr(res.tools).map(item => (typeof item === 'string' ? item : str(obj(item).name))).filter(Boolean),
        latencyMs: typeof res.latency_ms === 'number' ? res.latency_ms : undefined
      } satisfies HermesMcpTestResult
    }
    case 'updateMcpServerTools': {
      const name = assertSafeSegment(req.name, 'MCP 服务名称')
      const body: JsonRecord = {
        profile,
        ...(req.include !== undefined ? { include: req.include } : {}),
        ...(req.exclude !== undefined ? { exclude: req.exclude } : {})
      }
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/mcp/servers/${encodeURIComponent(name)}/tools?${pq}`, 'PUT', body)
      )
      if (res.ok === false || res.success === false) {
        const detail = sanitizeErrorDetail(str(res.detail || res.message || res.error))
        throw new DashboardError(detail || '更新 MCP 工具过滤失败')
      }
      const rawTools = res.tools && typeof res.tools === 'object' && !Array.isArray(res.tools) ? obj(res.tools) : null
      const include = rawTools && Array.isArray(rawTools.include)
        ? rawTools.include.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : undefined
      const exclude = rawTools && Array.isArray(rawTools.exclude)
        ? rawTools.exclude.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : undefined
      const tools: HermesMcpToolsFilter | null = rawTools && (include !== undefined || exclude !== undefined)
        ? {
            ...(include !== undefined ? { include } : {}),
            ...(exclude !== undefined ? { exclude } : {})
          }
        : null
      return {
        ok: true,
        name: str(res.name) || name,
        tools
      } satisfies HermesMcpToolsFilterResult
    }
    case 'saveMessagingChannelConfig': {
      if (!ctx.isEditableChannel(req.channel)) throw new DashboardError('此渠道目前不可在客户端修改')
      const cleanEnv: Record<string, string> = {}
      for (const [k, v] of Object.entries(req.env ?? {})) {
        if (/^[A-Z0-9_]{1,128}$/.test(k) && typeof v === 'string' && v.trim()) {
          cleanEnv[k] = v.trim()
        }
      }
      const secrets = Object.values(cleanEnv)
      let res: JsonRecord
      try {
        res = await ctx.writeProfile(id, `/api/messaging/platforms/${req.channel}`, 'PUT', {
          ...(typeof req.enabled === 'boolean' ? { enabled: req.enabled } : {}),
          env: cleanEnv,
          ...(Array.isArray(req.clearEnv) && req.clearEnv.length ? { clear_env: req.clearEnv } : {})
        })
      } catch (error) {
        scrubSecretsFromError(error, secrets)
      }
      if (res.ok === false || res.success === false) {
        const detail = scrubSecretText(str(res.detail || res.message || res.error), secrets)
        throw new DashboardError(detail || '网关未保存凭据配置')
      }
      const rawHotServed = res.hot_served ?? res.hotServed
      const rawLive = res.live && typeof res.live === 'object' && !Array.isArray(res.live) ? obj(res.live) : undefined
      const liveDetail = rawLive ? scrubSecretText(str(rawLive.detail), secrets) : ''
      const live: HermesMessagingLiveApply | undefined = rawLive
        ? {
            applied: Boolean(rawLive.applied),
            ...(rawLive.state !== undefined ? { state: typeof rawLive.state === 'string' ? rawLive.state : null } : {}),
            ...(liveDetail ? { detail: liveDetail } : {})
          }
        : undefined
      return {
        ok: res.ok !== false,
        ...(str(res.platform) ? { platform: str(res.platform) } : {}),
        ...(typeof rawHotServed === 'boolean' ? { hotServed: rawHotServed } : {}),
        ...(live ? { live } : {})
      } satisfies HermesMessagingChannelSaveResult
    }
    case 'testMessagingChannel': {
      if (!ctx.isEditableChannel(req.channel)) throw new DashboardError('此渠道目前不可在客户端测试')
      const result = await ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/messaging/platforms/${req.channel}/test?${pq}`, 'POST', {})
      )
      const state = str(result.state).trim()
      const message = str(result.message).trim()
      const authPosture = str(result.auth_posture ?? result.authPosture).trim()
      return {
        ok: result.ok === true,
        ...(state ? { state } : {}),
        ...(message ? { message } : {}),
        ...(authPosture ? { authPosture } : {})
      } satisfies HermesMessagingChannelTestResult
    }
    case 'listPairings': {
      const data = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/pairing?${pq}`)
      )
      const pending: JsonRecord[] = arr(data.pending).map(raw => ({ ...obj(raw), _status: 'pending' }))
      const approved: JsonRecord[] = arr(data.approved).map(raw => ({ ...obj(raw), _status: 'approved' }))
      const combined: JsonRecord[] = [...pending, ...approved, ...arr(data.requests ?? data.items).map(obj)]
      return combined
        .map(row => ({
          platform: str(row.platform),
          userId: str(row.user_id || row.userId),
          username: str(row.user_name || row.username || row.name) || undefined,
          code: str(row.code) || undefined,
          requestId: str(row.request_id) || undefined,
          status: str(row.status) || str(row._status) || 'pending',
          requestedAt: (row.requested_at ?? row.created_at ?? null) as string | number | null
        } satisfies HermesPairingItem))
        .filter(item => item.platform && (item.userId || item.requestId || item.code))
    }
    case 'decidePairing': {
      const platform = str(req.platform).trim()
      if (!platform) throw new DashboardError('缺少渠道名称')
      if (req.action === 'approve') {
        const requestId = str(req.requestId).trim()
        const code = str(req.code).trim()
        if (!requestId && !code) throw new DashboardError('缺少配对请求编号')
        return ctx.onDashboard(id, (base, token) =>
          dashboardRequest(base, token, '/api/pairing/approve', 'POST', {
            platform,
            ...(requestId ? { request_id: requestId } : { code }),
            profile
          })
        )
      }
      if (req.action !== 'revoke') throw new DashboardError('配对操作无效')
      if (!req.userId?.trim()) throw new DashboardError('缺少用户 ID')
      return ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, '/api/pairing/revoke', 'POST', {
          platform,
          user_id: req.userId!.trim(),
          profile
        })
      )
    }
    case 'listMcpCatalog': {
      try {
        const data = await ctx.onDashboard(id, (base, token) => dashboardGet(base, token, `/api/mcp/catalog?${pq}`))
        if (!Array.isArray(data.entries)) throw new DashboardError('网关返回的 MCP 目录格式无效', 502)
        return {
          entries: data.entries.map(raw => mapMcpCatalogEntry(obj(raw))).filter((entry): entry is HermesMcpCatalogEntry => Boolean(entry)),
          diagnostics: arr(data.diagnostics).map(raw => {
            const item = obj(raw)
            return { name: str(item.name), kind: str(item.kind), message: str(item.message) }
          }).filter(item => item.name || item.message)
        } satisfies HermesMcpCatalogView
      } catch (error) {
        if (error instanceof DashboardError && (error.status === 404 || error.status === 410)) {
          return { entries: [], diagnostics: [] } satisfies HermesMcpCatalogView
        }
        throw error
      }
    }
    case 'installMcpCatalogEntry': {
      const name = str(req.name).trim()
      if (!name) throw new DashboardError('缺少 MCP 目录条目名称')
      const env: Record<string, string> = {}
      if (req.env && typeof req.env === 'object') {
        for (const [key, value] of Object.entries(req.env)) {
          const k = key.trim()
          const v = typeof value === 'string' ? value.trim() : ''
          if (k && v) env[k] = v
        }
      }
      const secrets = Object.values(env)
      let result: JsonRecord
      try {
        result = await ctx.onDashboard(id, (base, token) =>
          dashboardRequest(base, token, `/api/mcp/catalog/install?${pq}`, 'POST', {
            name,
            env,
            enable: req.enable !== false
          })
        )
      } catch (error) {
        if (error instanceof DashboardError && error.status === 410) {
          throw new DashboardError('官方 MCP 目录已在网关 v1.0.0 下线，请改用「添加服务」手动配置 MCP 服务', 410)
        }
        scrubSecretsFromError(error, secrets)
      }
      if (result.ok === false || result.success === false) {
        const detail = scrubSecretText(str(result.detail || result.message || result.error), secrets)
        throw new DashboardError(detail || '安装官方 MCP 失败')
      }
      return {
        ok: true,
        name: str(result.name) || name,
        background: result.background === true,
        ...(str(result.action) ? { action: str(result.action) } : {})
      }
    }
    case 'startMcpOAuth':
      return startMcpOAuth(id, req.name)
    case 'pollMcpOAuth':
      return pollMcpOAuth(id, req.name, req.sessionId)
    case 'cancelMcpOAuth':
      return cancelMcpOAuth(id, req.name, req.sessionId)
    case 'startChannelQrOnboarding': {
      const platform = assertQrPlatform(req.platform)
      const body: JsonRecord = platform === 'whatsapp'
        ? {
            mode: str(req.mode).trim() || 'bot',
            allowed_users: str(req.allowedUsers).trim(),
            profile,
            reset_session: req.resetSession === true
          }
        : {
            ...(req.botName?.trim() ? { bot_name: req.botName.trim() } : {})
          }
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/messaging/${platform}/onboarding/start?${pq}`, 'POST', body, undefined, 25_000)
      )
      const pairingId = str(res.pairing_id ?? res.pairingId).trim()
      if (!pairingId) throw new DashboardError('网关未返回扫码引导会话 ID', 502)
      const deepLink = safeExternalHttpUrl(res.deep_link ?? res.deepLink)
      const suggestedUsername = str(res.suggested_username ?? res.suggestedUsername).trim()
      return {
        ...mapQrStatusFields(platform, pairingId, res),
        ...(deepLink ? { deepLink } : {}),
        ...(suggestedUsername ? { suggestedUsername } : {})
      } satisfies HermesChannelQrStartResult
    }
    case 'getChannelQrOnboardingStatus': {
      const platform = assertQrPlatform(req.platform)
      const pairingId = assertSafeSegment(req.pairingId, '扫码引导会话 ID')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/messaging/${platform}/onboarding/${encodeURIComponent(pairingId)}`, 'GET')
      )
      return mapQrStatusFields(platform, pairingId, res)
    }
    case 'applyChannelQrOnboarding': {
      const platform = assertQrPlatform(req.platform)
      const pairingId = assertSafeSegment(req.pairingId, '扫码引导会话 ID')
      let body: JsonRecord
      if (platform === 'telegram') {
        const ids = Array.isArray(req.allowedUserIds)
          ? req.allowedUserIds.map(v => str(v).trim()).filter(v => /^\d+$/.test(v))
          : []
        if (!ids.length) throw new DashboardError('请至少填写一个数字形式的 Telegram 用户 ID')
        body = { allowed_user_ids: ids, profile }
      } else {
        body = {
          ...(req.mode !== undefined ? { mode: str(req.mode).trim() } : {}),
          ...(req.allowedUsers !== undefined ? { allowed_users: str(req.allowedUsers).trim() } : {}),
          profile
        }
      }
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(
          base,
          token,
          `/api/messaging/${platform}/onboarding/${encodeURIComponent(pairingId)}/apply?${pq}`,
          'POST',
          body,
          undefined,
          25_000
        )
      )
      if (res.ok === false) {
        throw new DashboardError(sanitizeErrorDetail(str(res.detail || res.message || res.error)) || '保存扫码引导配置失败')
      }
      const rawBotUsername = res.bot_username !== undefined ? res.bot_username : res.botUsername
      const needsRestart = res.needs_restart ?? res.needsRestart
      const restartStarted = res.restart_started ?? res.restartStarted
      const detail = sanitizeErrorDetail(str(res.detail || res.message).trim())
      return {
        ok: true,
        platform,
        ...(rawBotUsername !== undefined ? { botUsername: typeof rawBotUsername === 'string' ? rawBotUsername : null } : {}),
        ...(typeof needsRestart === 'boolean' ? { needsRestart } : {}),
        ...(typeof restartStarted === 'boolean' ? { restartStarted } : {}),
        ...(detail ? { detail } : {})
      } satisfies HermesChannelQrApplyResult
    }
    case 'cancelChannelQrOnboarding': {
      const platform = assertQrPlatform(req.platform)
      const pairingId = assertSafeSegment(req.pairingId, '扫码引导会话 ID')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/messaging/${platform}/onboarding/${encodeURIComponent(pairingId)}`, 'DELETE')
      )
      if (res.ok === false) {
        throw new DashboardError(sanitizeErrorDetail(str(res.detail || res.message || res.error)) || '取消扫码引导失败')
      }
      return { ok: true }
    }
  }
}
