import { hermesGatewayImagePath, isHermesHttpsImage, isHermesImageData } from '@shared/hermesChatImages'
import { isHermesLegacySystemPrompt, parseHermesBotRelayPrefix, stripHermesInterfaceNote, visibleHermesReplyText } from '@shared/hermesChatVisibility'
import { readHermesSentAttachments } from '@shared/hermesSentAttachments'
import type { HermesAuxiliaryModel, HermesCapabilityKind, HermesGatewayMcp, HermesGatewayChannel, HermesProfileModelSave, HermesProfileModelUpdate, HermesSettingValues } from '@shared/hermesSettings'
import { isHermesReasoningEffort } from '@shared/hermesSettings'
import { makeProfileSettingsPatch, profileSettingsFrom } from './hermesProfileSettings'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { HermesAccountQuotaOverview, HermesCompressionReply, HermesModelCatalog, HermesSessionDetails, HermesRpcRequest, HermesSessionModel, HermesSessionSummary, HermesSubagentView, HermesToolCallDetail, HermesToolHistoryRow } from '@shared/ipc'
import { HERMES_COMPRESSION_TIMEOUT_MS, sessionDeletionRejected, type HermesSessionPage } from '@shared/ipc'
import { extractInlineDataUrlImages, mapHermesTranscriptMessages, mapSessionRow, splitHermesReasoning } from './hermesClient'
import { contentToText, dashboardContentMedia, extractStructuredBotAuthor, extractStructuredMedia, parseTimestampMs } from './hermesTranscriptMapper'
import { dashboardGet, dashboardList, dashboardRequest, dashboardWrite, DashboardError, DashboardSocket, type JsonRecord } from './hermesDashboard'
import { credentialOwner, getHermesAccountRevision } from './hermesStore'
import { parseHermesCatalogQuota } from './hermesProviderQuota'
import {
  account,
  active,
  arr,
  count,
  drafts,
  invalidateDashboardModelCatalogs,
  liveStudyFiles,
  manualCompressions,
  modelCatalogs,
  modelOptionsRestProbes,
  obj,
  onDashboard,
  options,
  profileQuery,
  readStateProbes,
  readWithCurrentDashboardLogin,
  recentToolDetails,
  recentToolPages,
  runSerializedProfileConfigWrite,
  shortId,
  str,
  TOOL_HISTORY_PAGE_SIZE,
  toolPageReads,
  usingSocket,
  watchDashboardBinding,
  withCurrentDashboardLogin,
  withStatusSocket,
  type ToolDetailsScope,
  type ToolHistoryScope
} from './hermesDashboardCore'

export function newDraft(id: string, title?: string, model?: string) {
  const record = { id: `draft_${randomUUID()}`, title, model }
  const own = drafts.get(id) ?? new Map()
  if (own.size >= 32) own.delete(own.keys().next().value)
  own.set(record.id, record)
  drafts.set(id, own)
  return record
}

export function mapVisibleSessionRows(rows: unknown[]): HermesSessionSummary[] {
  return rows.flatMap(value => {
    const row = obj(value)
    // Older gateways can still include room workers, with or without config.
    if (row.hidden && str(row.title).trim().startsWith('Group:')) return []
    let config = row.model_config
    if (typeof config === 'string') {
      try { config = JSON.parse(config) } catch { /* Legacy config may be absent or malformed. */ }
    }
    if (obj(config).room_plumbing === true) return []
    const rawTitle = str(row.title).trim()
    const rootTitle = str(row.root_title).trim()
    const normalizedTitle = rootTitle === 'Bot Chat' ? 'Bot Chat' : (rawTitle || rootTitle)
    const mapped = mapSessionRow({
      ...row,
      id: row.resolved_id || row.id || row.stored_session_id || row.session_id,
      ...(normalizedTitle ? { title: normalizedTitle } : {})
    })
    const rootId = str(row.root_id) || str(row.id)
    return rootId && rootId !== mapped.id ? { ...mapped, rootId } : mapped
  }).filter(row => row.id)
}

export function mapSessionPage(raw: unknown[], withPageInfo?: boolean): HermesSessionSummary[] | HermesSessionPage {
  const rows = mapVisibleSessionRows(raw)
  return withPageInfo ? { rows, rawCount: raw.length } : rows
}

function isListScopeFallbackError(error: unknown): boolean {
  return error instanceof DashboardError && (
    error.code === 'invalid_params' ||
    error.status === -32602 ||
    error.status === 4000 ||
    (error.status === 4001 && (!error.code || error.code === 'invalid_params'))
  )
}

export async function listSessions(id: string, link: DashboardSocket, limit: number, mainOnly = false) {
  // Only Bot Chat discovery owns hidden sessions. Compact session.list rows
  // omit the hidden flag, so the gateway must exclude them before limiting.
  const safeLimit = Math.max(1, Math.min(200, Math.floor(Number(limit) || 50)))
  const scopeOptions = options(id)
  const baseParams = { ...scopeOptions, limit: safeLimit, include_hidden: mainOnly }
  let first: JsonRecord
  try {
    first = await link.call('session.list', { ...baseParams, scope: 'stored' })
  } catch (error) {
    if (!isListScopeFallbackError(error)) throw error
    first = await link.call('session.list', baseParams)
  }
  if (!Array.isArray(first.sessions)) throw new DashboardError('Hermes 返回的会话列表格式无效')
  const rows = mapVisibleSessionRows(first.sessions)
  const isCanonicalStoredScope = first.scope === 'stored'
  if (!mainOnly) {
    if (!isCanonicalStoredScope) return rows
    // On canonical v1.0.0 gateways, scope='stored' omits currently live canonical sessions.
    // Merge scope='live' (non-hidden) ahead of stored rows so active chats stay visible.
    try {
      const live = await link.call('session.list', { ...scopeOptions, limit: safeLimit, include_hidden: false, scope: 'live' })
      if (live && Array.isArray(live.sessions) && live.sessions.length > 0) {
        const merged: HermesSessionSummary[] = []
        const seen = new Set<string>()
        for (const row of [...mapVisibleSessionRows(live.sessions), ...rows]) {
          if (seen.has(row.id)) continue
          seen.add(row.id)
          merged.push(row)
          if (merged.length >= safeLimit) break
        }
        return merged
      }
    } catch (error) {
      if (!isListScopeFallbackError(error)) throw error
    }
    return rows
  }
  const canonical = (row: HermesSessionSummary) => !row.archived && row.title === 'Bot Chat' && !['tool', 'kanban', 'cron'].includes(row.source || '')
  const match = rows.find(canonical)
  if (match) return [match]
  if (isCanonicalStoredScope) {
    // On canonical v1.0.0 gateways, scope='stored' excludes live Bot Chat sessions (and
    // compressed lineages can leave the tip title blank while root_title is 'Bot Chat').
    // Canonical title lookup skips deliberate archives (only resolving active or recoverable
    // Bot Chats to their live tip), and never matches 'Bot Chat #N' unmanaged branches.
    let titleUnsupported = false
    try {
      const byTitle = await link.call('session.list', { ...scopeOptions, title: 'Bot Chat' })
      if (byTitle && Array.isArray(byTitle.sessions)) {
        const titledMatch = mapVisibleSessionRows(byTitle.sessions).find(canonical)
        return titledMatch ? [titledMatch] : []
      }
      return []
    } catch (error) {
      if (isListScopeFallbackError(error)) {
        titleUnsupported = true
      } else if (error instanceof DashboardError && (error.code === 'not_found' || error.status === 404)) {
        return []
      } else {
        throw error
      }
    }
    if (titleUnsupported) {
      try {
        const live = await link.call('session.list', { ...scopeOptions, limit: safeLimit, include_hidden: true, scope: 'live' })
        if (live && Array.isArray(live.sessions)) {
          const liveMatch = mapVisibleSessionRows(live.sessions).find(canonical)
          if (liveMatch) return [liveMatch]
        }
      } catch (error) {
        if (!isListScopeFallbackError(error)) throw error
      }
    }
    return []
  }
  if (first.sessions.length < safeLimit) return []
  // Legacy gateways: the canonical chat can be older than the RPC window. REST pagination opens the database read-only.
  let offset = 0
  const seenPages = new Set<string>()
  for (let pageIndex = 0; pageIndex < 20; pageIndex += 1) {
    const params = new URLSearchParams({ ...scopeOptions, offset: String(offset), limit: '100', archived: 'exclude', order: 'recent' })
    const page = await onDashboard(id, (base, token) => dashboardGet(base, token, `/api/sessions?${params}`))
    if (!Array.isArray(page.sessions)) throw new DashboardError('Hermes 返回的会话分页格式无效')
    const batch = mapVisibleSessionRows(page.sessions)
    const found = batch.find(canonical)
    if (found) return [found]
    offset += page.sessions.length
    if (!page.sessions.length || offset >= Number(page.total) || page.sessions.length < 100) return []
    const firstId = str(obj(page.sessions[0]).id) || batch[0]?.id
    if (!firstId || seenPages.has(firstId)) throw new DashboardError('Hermes 返回了重复的会话页')
    seenPages.add(firstId)
  }
  return []
}

function isModelToken(value: unknown): value is string {
  // Hermes parses whitespace-separated flags, including Unicode dash variants.
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    !value.startsWith('-') && !/[\s\x00-\x1f\x7f\u2012-\u2015]/u.test(value)
}

export function dashboardModelArguments(model: string, provider?: string): string {
  if (!isModelToken(model) || model.toLowerCase() === 'reset' || (provider !== undefined && !isModelToken(provider))) {
    throw new DashboardError('模型和提供商须使用有效的 ID')
  }
  return provider ? `${model} --provider ${provider} --session` : `${model} --session`
}

async function dashboardModelOptions(id: string, legacySocket?: DashboardSocket, assertCurrent?: () => void) {
  const scope = options(id)
  const query = new URLSearchParams({ ...scope, explicit_only: '1' })
  const revision = getHermesAccountRevision(id)
  const probe = modelOptionsRestProbes.get(id)
  const skipHttp = probe?.revision === revision && probe.retryAfter > Date.now()
  let result
  if (!skipHttp) {
    try {
      result = await onDashboard(id, (base, token) => dashboardGet(base, token, `/api/model/options?${query}`), undefined, assertCurrent)
      modelOptionsRestProbes.delete(id)
    } catch (error) {
      if (!(error instanceof DashboardError) || ![404, 405, 501].includes(error.status)) throw error
      modelOptionsRestProbes.set(id, { revision, retryAfter: Date.now() + 60_000 })
    }
  }
  if (!result) {
    assertCurrent?.()
    const read = (link: DashboardSocket) => {
      assertCurrent?.()
      return link.call('model.options', { ...scope, explicit_only: true })
    }
    result = await (legacySocket ? read(legacySocket) : withStatusSocket(id, read))
  }
  if (!Array.isArray(result.providers)) throw new DashboardError('Hermes 返回的模型目录格式无效')
  return { model: str(result.model), provider: str(result.provider), providers: result.providers.map(obj) }
}

export function dashboardModels(id: string): Promise<HermesModelCatalog> {
  const cached = modelCatalogs.get(id)
  if (cached?.current() && cached.expiresAt > Date.now()) return cached.work
  const owner = credentialOwner(id)
  const current = watchDashboardBinding(id)
  const assertCurrent = () => {
    if (!current()) throw new DashboardError('Hermes 登录已更改，请重试', 409)
  }
  const work = dashboardModelOptions(id, undefined, assertCurrent).then(result => {
    assertCurrent()
    entry.expiresAt = Date.now() + 15_000
    return {
      profileModel: result.model || undefined,
      profileProvider: result.provider || undefined,
      options: result.providers.flatMap(provider => {
        const slug = provider.slug
        if (!isModelToken(slug) || provider.authenticated === false) return []
        const unavailable = new Set(arr(provider.unavailable_models))
        return arr(provider.models).filter((model): model is string => isModelToken(model) && model.toLowerCase() !== 'reset' && !unavailable.has(model))
          .map(model => ({ id: model, provider: slug, root: str(provider.name) || slug }))
      })
    }
  }).catch(error => {
    if (modelCatalogs.get(id) === entry) modelCatalogs.delete(id)
    throw error
  })
  const entry = { owner, current, expiresAt: Infinity, work }
  modelCatalogs.set(id, entry)
  return work
}

export async function readProfileSettings(id: string): Promise<HermesSettingValues> {
  const config = await onDashboard(id, (base, token) => dashboardGet(base, token, `/api/config?${profileQuery(id)}`))
  return profileSettingsFrom(config)
}

export function writeProfile(id: string, path: string, method: 'PUT' | 'POST', body: JsonRecord, assertBinding?: () => void) {
  const profile = account(id).dashboardProfile || 'default'
  const query = new URLSearchParams({ profile })
  return onDashboard(id, (base, token) => dashboardWrite(base, token, `${path}?${query}`, method, { ...body, profile }), undefined, assertBinding)
}

export { invalidateDashboardModelCatalogs, runSerializedProfileConfigWrite }

export function saveProfileSettings(id: string, before: HermesSettingValues, changes: HermesSettingValues) {
  return runSerializedProfileConfigWrite(id, async ({ profile, assertBinding }) => {
    const path = `/api/config?${new URLSearchParams({ profile })}`
    const read = () => onDashboard(id, (base, token) => dashboardGet(base, token, path), undefined, assertBinding)
      .then(profileSettingsFrom)
    const live = await read()
    const patch = makeProfileSettingsPatch(before, changes, live)
    if (!Object.keys(patch).length) return live
    const saved = await onDashboard(id, (base, token) => dashboardWrite(base, token, path, 'PUT', { config: patch, profile }),
      undefined, assertBinding)
    if (saved.ok !== true) throw new DashboardError('网关未保存此次变更')
    invalidateDashboardModelCatalogs(id)
    const confirmed = await read()
    const submitted = profileSettingsFrom(patch)
    if (Object.keys(changes).some(key => Object.hasOwn(submitted, key) && confirmed[key] !== submitted[key])) {
      throw new DashboardError('保存后读回的设置有差异，请刷新查看网关当前值')
    }
    return confirmed
  })
}

export async function readAuxiliaryModels(id: string): Promise<HermesAuxiliaryModel[]> {
  const data = await onDashboard(id, (base, token) => dashboardGet(base, token, `/api/model/auxiliary?${profileQuery(id)}`))
  if (!Array.isArray(data.tasks)) throw new DashboardError('Hermes 返回的辅助模型格式无效')
  return data.tasks.map(obj).filter(row => str(row.task))
    .map(row => ({ task: str(row.task), label: str(row.label) || undefined, provider: str(row.provider), model: str(row.model) }))
}

export async function saveProfileModel(id: string, selection: HermesProfileModelUpdate): Promise<HermesProfileModelSave> {
  if (!selection || !['main', 'auxiliary'].includes(selection.slot)) throw new DashboardError('模型设置无效')
  const { slot, task, provider, model } = selection
  if (!isModelToken(provider) || (!isModelToken(model) && !(slot === 'auxiliary' && provider === 'auto' && model === ''))) {
    throw new DashboardError('模型或提供商无效')
  }
  if (slot === 'auxiliary' && (!task || task === '__reset__' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(task))) {
    throw new DashboardError('辅助模型任务无效')
  }
  const result = await writeProfile(id, '/api/model/set', 'POST', {
    scope: slot, provider, model, ...(slot === 'auxiliary' ? { task } : {}),
    ...(selection.confirmed === true ? { confirm_expensive_model: true } : {})
  })
  if (result.confirm_required === true) {
    return { applied: false, warning: str(result.confirm_message).slice(0, 2000) || '网关要求确认模型变更。' }
  }
  if (result.ok !== true) throw new DashboardError('网关未保存模型设置')
  invalidateDashboardModelCatalogs(id)
  return {
    applied: true,
    provider: typeof result.provider === 'string' ? result.provider : provider,
    model: typeof result.model === 'string' ? result.model : model
  }
}

export async function listGatewayMcp(id: string): Promise<HermesGatewayMcp[]> {
  const rows = await readCapabilityList(id, '/api/mcp/servers', 'servers')
  return rows.filter(row => str(row.name)).map(row => {
    const url = str(row.url)
    const command = str(row.command)
    const args = arr(row.args).filter((v): v is string => typeof v === 'string')
    const auth = str(row.auth)
    const envKeys = arr(row.env_keys).filter((v): v is string => typeof v === 'string')
    const rawTools = row.tools && typeof row.tools === 'object' && !Array.isArray(row.tools) ? obj(row.tools) : undefined
    const toolsInclude = rawTools && Array.isArray(rawTools.include)
      ? rawTools.include.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())).map(v => v.trim())
      : undefined
    const toolsExclude = rawTools && Array.isArray(rawTools.exclude)
      ? rawTools.exclude.filter((v): v is string => typeof v === 'string' && Boolean(v.trim())).map(v => v.trim())
      : undefined
    const tools = toolsInclude !== undefined || (toolsExclude && toolsExclude.length > 0)
      ? {
          ...(toolsInclude !== undefined ? { include: toolsInclude } : {}),
          ...(toolsExclude && toolsExclude.length > 0 ? { exclude: toolsExclude } : {})
        }
      : undefined
    return {
      name: str(row.name),
      enabled: row.enabled === true,
      plugin: str(row.plugin) || (row.source === 'plugin' ? '插件' : undefined),
      ...(url ? { url } : {}),
      ...(command ? { command } : {}),
      ...(args.length ? { args } : {}),
      ...(auth ? { auth } : {}),
      ...(envKeys.length ? { envKeys } : {}),
      ...(tools ? { tools } : {})
    }
  })
}

export async function readCapabilityList(id: string, path: string, key: string) {
  try {
    return await onDashboard(id, (base, token) => dashboardList(base, token, `${path}?${profileQuery(id)}`, key))
  } catch (error) {
    if (error instanceof DashboardError && [404, 405, 501].includes(error.status)) {
      throw new DashboardError('当前 Hermes 网关未提供此列表接口', error.status)
    }
    throw error
  }
}

export async function setProfileCapability(id: string, kind: HermesCapabilityKind, name: string, enabled: boolean) {
  const validName = typeof name === 'string' && Boolean(name.trim()) && name.length <= 256 && !/[\x00-\x1f\x7f]/.test(name)
  const validPath = validName && (kind === 'skills' || (!/[\/\\]/.test(name) && name !== '.' && name !== '..'))
  if (typeof enabled !== 'boolean' || !validName || !validPath) throw new DashboardError('能力设置无效')
  const encoded = encodeURIComponent(name)
  const path = kind === 'skills' ? '/api/skills/toggle'
    : kind === 'toolsets' ? `/api/tools/toolsets/${encoded}`
    : kind === 'mcp' ? `/api/mcp/servers/${encoded}/enabled` : undefined
  if (!path) throw new DashboardError('网关能力类型无效')
  const saved = await writeProfile(id, path, 'PUT', kind === 'skills' ? { name, enabled } : { enabled })
  if (saved.ok !== true) throw new DashboardError('网关没有确认此次变更')
  return { ok: true }
}

export function reasoningEffort(value: unknown) {
  const config = obj(value)
  const raw = config.effort ?? value
  const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : raw
  const effort = value === false || config.enabled === false || normalized === 'false' || normalized === 'disabled' ? 'none' : normalized
  return isHermesReasoningEffort(effort) ? effort : undefined
}

function reasoningModelNames(model: string) {
  const names = new Set<string>()
  const parts = model.split('/')
  const bases = [model, parts.at(-1)!, parts.slice(1).join('/')]
  for (const base of bases.filter(Boolean)) {
    const dashed = base.replaceAll('.', '-')
    const dotted = base.replaceAll('-', '.')
    const numericDots = (s: string) => s.replace(/(\d)-(\d)/g, '$1.$2')
    const numericDashes = (s: string) => s.replace(/(\d)\.(\d)/g, '$1-$2')
    for (const name of [base, dashed, dotted, numericDots(base), numericDashes(base), numericDots(dashed), numericDashes(dotted)]) names.add(name)
  }
  // Hermes checks standard provider names before reverse-matching custom prefixes.
  for (const name of [...names].filter(value => !value.includes('/'))) {
    for (const provider of ['anthropic', 'openai', 'google', 'openrouter', 'groq', 'mistral', 'xai', 'cohere', 'perplexity', 'together', 'fireworks', 'deepseek']) names.add(provider + '/' + name)
  }
  for (const name of [...names].filter(value => value.split('/').length === 2)) {
    for (const aggregator of ['openrouter', 'opencode', 'fireworks', 'groq', 'together']) names.add(aggregator + '/' + name)
  }
  return names
}

function profileReasoningEffort(model: string, agent: JsonRecord) {
  const overrides = obj(agent.reasoning_overrides)
  if (model && Object.keys(overrides).length) {
    const names = reasoningModelNames(model)
    for (const name of names) {
      const effort = reasoningEffort(overrides[name])
      if (effort) return effort
    }
    for (const [key, value] of Object.entries(overrides)) {
      if (!key.includes('/')) continue
      const effort = reasoningEffort(value)
      if (effort && [...reasoningModelNames(key.split('/').slice(1).join('/'))].some(name => names.has(name))) return effort
    }
  }
  return reasoningEffort(agent.reasoning_effort)
}

export function sessionInfoModel(info: JsonRecord, previous?: HermesSessionModel): HermesSessionModel | undefined {
  const id = str(info.model)
  const effort = reasoningEffort(info.reasoning_effort)
  if (!id && !effort) return previous
  const provider = str(info.provider)
  const sameRoute = id === previous?.id && (!provider || provider === previous?.provider)
  const route = id ? { ...(sameRoute ? previous : {}), id, provider: provider || (sameRoute ? previous?.provider : '') } : previous ?? { id: '' }
  return effort ? { ...route, reasoningEffort: effort } : route
}

async function sessionModelDetails(accountId: string, detail: JsonRecord, resolveCatalog: boolean): Promise<HermesSessionModel> {
  let config = obj(detail.model_config)
  if (typeof detail.model_config === 'string') {
    try { config = obj(JSON.parse(detail.model_config)) } catch { /* Legacy rows can lack route metadata. */ }
  }
  const title = str(detail.title).trim()
  const followsProfile = Boolean(config.follow_profile_config || title === 'Bot Chat')
  const runtime = obj(config.gateway_runtime)
  const lock = obj(config.browser_model_lock)
  const pin = obj(config.composer_override_profile)
  const pinModel = str(pin.model).trim()
  const pinProvider = str(pin.provider).trim()
  const hasPin = Boolean(pinModel || pinProvider)
  const rowModel = str(detail.model).trim()
  // Canonical model mutations update sessions.model and model_config.provider, leaving
  // model_config.model untouched. Billing-only rows can instead describe an old fallback.
  const savedProvider = str(config.provider).trim()
  const billingProvider = str(detail.billing_provider).trim()
  const versioned = count(detail.runtime_revision) !== undefined && count(detail.runtime_generation) !== undefined
  const canonicalPick = !hasPin && !lock.confirmed && savedProvider && savedProvider !== 'auto' &&
    (!billingProvider || (versioned && billingProvider === savedProvider)) ? rowModel : ''
  const runtimeModel = runtime.provider ? str(runtime.model).trim() : ''
  const lockModel = lock.confirmed ? str(lock.model).trim() : ''
  const explicitSessionModel = runtimeModel || canonicalPick || str(config.model).trim() || lockModel
  const explicitSessionProvider = str(runtime.provider).trim() || savedProvider
  const roomPlumbing = Boolean(config.room_plumbing || (detail.hidden && title.startsWith('Group:')))
  if (followsProfile || roomPlumbing) {
    const settings = await onDashboard(accountId, (base, token) =>
      dashboardGet(base, token, `/api/config?${profileQuery(accountId)}`))
    const rawModel = settings.model
    const model = obj(rawModel)
    const profileId = str(typeof rawModel === 'string' ? rawModel : model.default).trim()
    const provider = str(model.provider).trim()
    const normalizedProfileProvider = provider.toLowerCase() === 'auto' ? '' : provider
    const pinMatchesProfile = Boolean(
      profileId &&
      pinModel === profileId &&
      (!normalizedProfileProvider || !pinProvider || pinProvider === normalizedProfileProvider)
    )
    const hasExplicitOverride = Boolean(
      explicitSessionModel && (
        !profileId ||
        explicitSessionModel !== profileId ||
        (explicitSessionProvider && explicitSessionProvider !== 'auto' && explicitSessionProvider !== normalizedProfileProvider)
      )
    )
    const keepSessionOverride = !roomPlumbing && (hasPin ? pinMatchesProfile : hasExplicitOverride)
    if (!keepSessionOverride) {
      const catalog = resolveCatalog && (!profileId || !normalizedProfileProvider)
        ? await dashboardModels(accountId).catch(() => undefined) : undefined
      const id = profileId || catalog?.profileModel || ''
      const route = catalog?.profileProvider || normalizedProfileProvider
      // A committed reasoning pick can override the level without changing the followed model.
      // Unversioned rows may still carry a previous profile's reasoning snapshot.
      const sameRoute = versioned && !roomPlumbing && !hasPin && id && (runtimeModel || canonicalPick) === id &&
        route && route !== 'auto' && explicitSessionProvider === route && (!billingProvider || billingProvider === route)
      const saved = sameRoute && obj(config.session_pins).reasoning !== false ? reasoningEffort(config.reasoning_config) : undefined
      const effort = saved ?? profileReasoningEffort(id, obj(settings.agent))
      return { id, provider: route, ...(effort ? { reasoningEffort: effort } : {}) }
    }
  }
  const lockedRow = runtime.provider || lockModel === rowModel ? rowModel : ''
  const id = runtimeModel || lockedRow || explicitSessionModel || rowModel
  const provider = explicitSessionProvider ||
    (id === rowModel ? str(detail.model_provider || detail.provider || detail.billing_provider).trim() : '')
  const effort = reasoningEffort(config.reasoning_config)
  return { id, provider, ...(effort ? { reasoningEffort: effort } : {}) }
}

export async function readSessionModel(id: string, sessionId: string, resolveCatalog = true): Promise<HermesSessionModel> {
  if (sessionId.startsWith('draft_')) return sessionModelDetails(id, { model_config: { follow_profile_config: true } }, resolveCatalog)
  const run = active.get(id)
  const live = run && (run.storedSessionId === sessionId || run.sourceSessionId === sessionId) ? run.model : undefined
  if (live?.reasoningEffort) return live
  const saved = await onDashboard(id, (base, token) => dashboardGet(base, token,
    `/api/sessions/${sessionId}?${profileQuery(id)}`)).then(detail => sessionModelDetails(id, detail, resolveCatalog))
    .catch(error => { if (live?.id) return live; throw error })
  if (!live?.id) return saved
  return saved.id === live.id && (!live.provider || !saved.provider || live.provider === saved.provider)
    ? { ...saved, ...live, provider: live.provider || saved.provider } : live
}

export const metric = (value: unknown, max: number): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : undefined

export function exactCacheHit(data: JsonRecord) {
  const prompt = count(data.prompt ?? data.prompt_tokens)
  const read = count(data.cache_read_tokens)
  if (!prompt || read === undefined || read > prompt) return undefined
  return { prompt, calls: count(data.calls ?? data.api_calls), model: str(data.model), percent: (read / prompt) * 100 }
}

export function contextDetails(value: unknown, preciseCacheHit?: number): HermesSessionDetails {
  const data = obj(value)
  const lastPrompt = count(data.last_prompt_tokens)
  const liveTokens = count(data.context_tokens)
  const used = count(data.context_used) ?? (liveTokens || lastPrompt || undefined)
  const limit = count(data.context_max ?? data.context_length)
  const compressionCount = count(data.compressions ?? data.compression_count)
  const prompt = count(data.prompt ?? data.prompt_tokens)
  const input = prompt ?? count(data.input ?? data.input_tokens)
  const output = count(data.completion ?? data.completion_tokens ?? data.output ?? data.output_tokens)
  const reasoning = count(data.reasoning ?? data.reasoning_tokens)
  const tokensPerSecond = metric(data.avg_tps ?? data.tokens_per_s, 1_000_000)
  const cacheHitPercent = preciseCacheHit ?? exactCacheHit(data)?.percent ?? metric(data.cache_hit_pct, 100)
  const averageLatencySeconds = metric(data.avg_latency_s, 1_000_000)
  const apiCalls = count(data.calls ?? data.api_calls)
  return {
    ...(limit && used !== undefined ? { usage: { used, limit,
      estimated: data.context_estimated === true ||
        (typeof data.context_source === 'string' && data.context_source !== 'provider_usage') ||
        (data.context_used === undefined && lastPrompt !== undefined && used !== lastPrompt) } } : {}),
    ...(input !== undefined && output !== undefined && (input || output)
      ? { totals: { input, output, ...(reasoning ? { reasoning } : {}) } } : {}),
    ...(tokensPerSecond !== undefined || cacheHitPercent !== undefined || averageLatencySeconds !== undefined || apiCalls !== undefined
      ? { performance: {
        ...(tokensPerSecond !== undefined && { tokensPerSecond }),
        ...(cacheHitPercent !== undefined && { cacheHitPercent }),
        ...(averageLatencySeconds !== undefined && { averageLatencySeconds }),
        ...(apiCalls !== undefined && { apiCalls })
      } } : {}),
    ...(compressionCount ? { compressionCount } : {}),
    ...(str(data.cwd).trim() ? { cwd: str(data.cwd).trim() } : {})
  }
}

export function mergeContextDetails(previous: HermesSessionDetails | undefined, update: HermesSessionDetails): HermesSessionDetails {
  return {
    ...previous,
    ...(update.compaction && { usage: undefined }),
    ...update,
    ...(update.performance && { performance: { ...previous?.performance, ...update.performance } })
  }
}

export async function readSessionContext(id: string, sessionId: string): Promise<HermesSessionDetails> {
  if (sessionId.startsWith('draft_')) return {}
  const activeForSession = () => {
    const run = active.get(id)
    if (run && (run.sourceSessionId === sessionId || run.storedSessionId === sessionId) && run.detailsLoginCurrent?.()) return run
  }
  const requestRun = activeForSession()
  return readWithCurrentDashboardLogin(id, async link => {
    const runBeforeStats = activeForSession() ?? requestRun
    // session.stats reads the stored session directly.
    let snapshot: HermesSessionDetails = {}
    try {
      snapshot = contextDetails(await link.call('session.stats', { ...options(id), session_id: sessionId }, 8_000))
    } catch (error) {
      if (!(error instanceof DashboardError) || ![-32601, 4004, 4006, 4018, 404].includes(error.status)) throw error
    }
    // The turn may finish before the stored snapshot arrives. Its last live
    // readings still take precedence while the login is current.
    const live = activeForSession()?.details ??
      (runBeforeStats?.detailsLoginCurrent?.() ? runBeforeStats.details : undefined)
    return live ? mergeContextDetails(snapshot, live) : snapshot
  }, { reuseStatusSocket: true })
}

const knownQuotaProviders = new Set(['anthropic', 'nous', 'openai-codex', 'openrouter'])

async function readQuotaCatalog(id: string, refresh: boolean, assertCurrent: () => void) {
  const read = () => dashboardModelOptions(id, undefined, assertCurrent)
  let catalog = await read()
  if (catalog.providers.some(row => {
    if (row.authenticated === false || row.is_user_defined === true || row.auth_type === 'virtual') return false
    return (row.usage === undefined && knownQuotaProviders.has(str(row.slug))) ||
      (refresh && Array.isArray(obj(row.usage).windows))
  })) {
    // The catalog can return a cached sample while refreshing quota in the background.
    // Re-read once for an empty tracked provider or an explicit refresh.
    await delay(1_000)
    catalog = await read().catch(() => catalog)
  }
  assertCurrent()

  const providers: HermesAccountQuotaOverview['providers'] = []
  const seen = new Set<string>()
  for (const row of catalog.providers) {
    const provider = row.slug
    if (!isModelToken(provider) || row.authenticated === false || row.auth_type === 'virtual' ||
      provider.toLowerCase() === 'auto' || seen.has(provider.toLowerCase())) continue
    seen.add(provider.toLowerCase())
    const usage = row.is_user_defined === true ? undefined : row.usage
    const quota = parseHermesCatalogQuota(provider, usage)
    if (Array.isArray(obj(usage).accounts)) quota.notes.push('该供应商有多个账户，暂无统一的剩余额度。')
    const providerName = str(row.name).trim().slice(0, 120)
    providers.push({ ...quota, provider, ...(providerName && { providerName }) })
  }
  return { profileProvider: catalog.provider, providers }
}

export function readAccountQuotaOverview(id: string, refresh: boolean): Promise<HermesAccountQuotaOverview> {
  return withCurrentDashboardLogin(id, async assertCurrent => {
    try {
      const { providers, profileProvider } = await readQuotaCatalog(id, refresh, assertCurrent)
      return {
        ...(isModelToken(profileProvider) && profileProvider.toLowerCase() !== 'auto' && { profileProvider }),
        providers,
        providersFailed: false
      }
    } catch {
      return { providers: [], providersFailed: true }
    }
  })
}

export function assertSessionGateway(id: string, revision: ReturnType<typeof getHermesAccountRevision>) {
  if (revision !== getHermesAccountRevision(id)) throw new DashboardError('Hermes 连接已更改', 409)
}

export async function sessionMutationSnapshot(id: string, sessionId: string, revision: ReturnType<typeof getHermesAccountRevision>) {
  const snapshot = await onDashboard(id, (base, token) => dashboardGet(base, token,
    `/api/sessions/${sessionId}/mutation-snapshot?${profileQuery(id)}`)).catch(error => {
      if (error instanceof DashboardError && [404, 405, 501].includes(error.status)) return undefined
      throw error
    })
  assertSessionGateway(id, revision)
  if (!snapshot) return undefined
  if (snapshot.session_id !== sessionId || typeof snapshot.exists !== 'boolean') {
    throw new DashboardError('网关未确认当前会话版本')
  }
  if (!snapshot.exists) return { exists: false } as const
  const expected_revision = count(snapshot.runtime_revision)
  const expected_generation = count(snapshot.runtime_generation)
  if (expected_revision === undefined || expected_generation === undefined) {
    throw new DashboardError('网关未确认当前会话版本')
  }
  return { exists: true, expected_revision, expected_generation } as const
}

export async function updateDashboardSession(req: Extract<HermesRpcRequest, { op: 'updateSession' }>) {
  const id = req.accountId
  const sessionId = shortId(req.sessionId)
  const revision = getHermesAccountRevision(id)
  const snapshot = await sessionMutationSnapshot(id, sessionId, revision)
  if (snapshot?.exists === false) throw new DashboardError('此会话已不存在，请刷新会话列表', 404)
  const body: JsonRecord = { ...options(id) }
  if (snapshot) {
    body.request_id = randomUUID()
    body.expected_revision = snapshot.expected_revision
    body.expected_generation = snapshot.expected_generation
  }
  if (typeof req.title === 'string') body.title = req.title.trim()
  if (typeof req.pinned === 'boolean') body.pinned = req.pinned
  if (typeof req.archived === 'boolean') body.archived = req.archived
  return onDashboard(id, (base, token) => {
    assertSessionGateway(id, revision)
    return dashboardRequest(base, token, `/api/sessions/${sessionId}`, 'PATCH', body)
  })
}

export async function dashboardSessionReadState(id: string, sessionId: string) {
  const revision = getHermesAccountRevision(id)
  const probe = readStateProbes.get(id)
  if (probe?.revision === revision && probe.retryAfter > Date.now()) return undefined
  let unsupportedEndpoint = false
  const detail = await onDashboard(id, (base, token) => dashboardRequest(base, token,
    `/api/sessions/${sessionId}?${profileQuery(id)}`, 'GET', undefined, undefined, 3_000)).catch(error => {
      if (error instanceof DashboardError && [404, 405, 501].includes(error.status)) {
        if (error.status === 405 || error.status === 501) unsupportedEndpoint = true
        return undefined
      }
      throw error
    })
  if (unsupportedEndpoint) {
    readStateProbes.set(id, { revision, retryAfter: Date.now() + 60_000 })
    return undefined
  }
  if (detail?.id !== sessionId) return undefined
  const watermark = detail.last_read_at
  const unreadFlag = detail.unread === true || detail.unread === false || detail.unread === 0 || detail.unread === 1
    ? Boolean(detail.unread)
    : undefined
  if (watermark === null || typeof watermark === 'number' && Number.isFinite(watermark) && watermark >= 0) {
    readStateProbes.delete(id)
    return {
      lastReadAt: watermark,
      ...(watermark === null && unreadFlag !== undefined ? { unread: unreadFlag } : {})
    }
  }
  if (unreadFlag !== undefined) {
    readStateProbes.delete(id)
    return { unread: unreadFlag }
  }
  readStateProbes.set(id, { revision, retryAfter: Date.now() + 60_000 })
  return undefined
}

export async function markDashboardSessionRead(id: string, sessionId: string, replyId: string) {
  const target = shortId(sessionId)
  const revision = getHermesAccountRevision(id)
  const snapshot = await sessionMutationSnapshot(id, target, revision)
  if (!snapshot?.exists) throw new DashboardError('网关未确认当前会话版本')
  const query = new URLSearchParams({
    ...options(id), limit: '30', order: 'latest', inline_images: 'false', include_compacted: 'true'
  })
  return onDashboard(id, async (base, token) => {
    assertSessionGateway(id, revision)
    const data = await dashboardGet(base, token, `/api/sessions/${target}/messages?${query}`)
    const rows = data.messages ?? data.data
    if (!Array.isArray(rows)) throw new DashboardError('无法确认已读的回复')
    const latest = mapHermesTranscriptMessages(rows, true).findLast(row =>
      !row.systemNotice &&
      ((row.role === 'user' && !row.hermesSteer) || (row.role === 'assistant' && (row.text?.trim() || row.media?.length))))
    if (latest?.role !== 'assistant' || latest.id !== replyId) throw new DashboardError('已收到更新的会话内容', 409)
    assertSessionGateway(id, revision)
    return dashboardRequest(base, token, `/api/sessions/${target}`, 'PATCH', {
      ...options(id), unread: false, request_id: randomUUID(),
      expected_revision: snapshot.expected_revision, expected_generation: snapshot.expected_generation
    })
  })
}

export function cleanupDeletedSessionCaches(id: string, sessionIds: Iterable<string>): void {
  const targets = new Set<string>()
  for (const sessionId of sessionIds) {
    if (sessionId) targets.add(sessionId)
  }
  if (targets.size === 0) return
  const matches = (entry: ToolHistoryScope) => entry.accountId === id && targets.has(entry.sessionId)
  for (const [key, entry] of recentToolPages) if (matches(entry)) recentToolPages.delete(key)
  for (const [key, entry] of toolPageReads) if (matches(entry)) toolPageReads.delete(key)
  for (const [messageId, item] of liveStudyFiles) {
    if (item.accountId === id && targets.has(item.sessionId)) liveStudyFiles.delete(messageId)
  }
  const recent = recentToolDetails.get(id)
  if (recent && ((recent.sourceSessionId && targets.has(recent.sourceSessionId)) ||
      (recent.storedSessionId && targets.has(recent.storedSessionId)))) {
    recentToolDetails.delete(id)
  }
}

export async function deleteDashboardSession(id: string, sessionId: string) {
  if (drafts.get(id)?.delete(sessionId)) return { ok: true }
  const target = shortId(sessionId)
  const revision = getHermesAccountRevision(id)
  const finish = <T>(result: T) => {
    // The legacy socket can finish after its account has logged in again.
    assertSessionGateway(id, revision)
    if (sessionDeletionRejected(result)) throw new DashboardError('网关未确认删除会话，请刷新后重试', 409)
    cleanupDeletedSessionCaches(id, [target])
    return result
  }
  const snapshot = await sessionMutationSnapshot(id, target, revision)
  if (!snapshot) return usingSocket(id, link => {
    assertSessionGateway(id, revision)
    return link.call('session.delete', { ...options(id), session_id: target })
  }).then(finish)
  if (!snapshot.exists) return finish({ ok: true })
  const query = new URLSearchParams({
    ...options(id), request_id: randomUUID(),
    expected_revision: String(snapshot.expected_revision),
    expected_generation: String(snapshot.expected_generation)
  })
  return onDashboard(id, (base, token) => {
    assertSessionGateway(id, revision)
    return dashboardRequest(base, token, `/api/sessions/${target}?${query}`, 'DELETE')
  }).then(finish)
}

export async function compressSession(id: string, sessionId: string): Promise<HermesCompressionReply> {
  const target = shortId(sessionId)
  if (target.startsWith('draft_')) throw new DashboardError('当前会话还没有可压缩的内容')
  if (active.has(id) || manualCompressions.has(id)) throw new DashboardError('请等当前会话处理完再压缩', 409)
  const revision = getHermesAccountRevision(id)
  const controller = new AbortController()
  manualCompressions.set(id, controller)
  try {
    const scope = options(id)
    let currentLogin: (() => boolean) | undefined
    const result = await usingSocket(id, async link => {
      controller.signal.throwIfAborted()
      currentLogin = watchDashboardBinding(id)
      controller.signal.addEventListener('abort', () => link.close(), { once: true })
      const snapshot = await sessionMutationSnapshot(id, target, revision)
      controller.signal.throwIfAborted()
      if (snapshot) {
        if (!snapshot.exists) throw new DashboardError('会话已不存在，未提交压缩')
        try {
          return await link.call('session.mutate', { ...scope, session_id: target, request_id: randomUUID(),
            operation: 'compress', payload: {}, expected_revision: snapshot.expected_revision,
            expected_generation: snapshot.expected_generation }, HERMES_COMPRESSION_TIMEOUT_MS)
        } catch (error) {
          // Fall back only on a definitive method-not-found. A timeout can have committed.
          if (!(error instanceof DashboardError) || error.status !== -32601) throw error
        }
      }
      const resumed = await link.call('session.resume', { ...scope, session_id: target, omit_messages: true })
      const runtime = str(resumed.session_id)
      if (!runtime || resumed.running === true || resumed.inflight) throw new DashboardError('此会话仍在处理，暂时不能压缩', 409)
      if (revision !== getHermesAccountRevision(id)) throw new DashboardError('Hermes 连接已更改')
      return link.call('session.compress', { ...scope, session_id: runtime }, HERMES_COMPRESSION_TIMEOUT_MS)
    })
    controller.signal.throwIfAborted()
    if (!currentLogin?.()) throw new DashboardError('Hermes 登录已更改，请刷新', 409)
    const details = contextDetails(result.usage)
    if (result.lock_held === true) throw new DashboardError('网关已有压缩在运行，请稍后查看会话', 409)
    const summary = obj(result.summary)
    if (result.status === 'aborted' || summary.aborted === true) throw new DashboardError('网关未完成压缩，已保留原上下文')
    if (result.status === 'noop' || summary.noop === true || result.compressed === false) return { status: 'noop', ...details }
    if (result.status !== 'compressed' && result.compressed !== true &&
        !(result.operation === 'compress' && result.session_id === target && count(result.revision) !== undefined)) {
      throw new DashboardError('网关没有返回可确认的压缩结果，请先刷新会话')
    }
    // Canonical receipts provide the same rough measurements in the manual report.
    const tokenLine = /^Approx request size: ~([\d,]+) → ~([\d,]+) tokens$/.exec(str(summary.token_line))
    const before = count(result.before_tokens) ?? (tokenLine ? count(Number(tokenLine[1]!.replaceAll(',', ''))) : undefined)
    const after = count(result.after_tokens) ?? (tokenLine ? count(Number(tokenLine[2]!.replaceAll(',', ''))) : undefined)
    return { status: 'compressed', ...details, compaction: { at: Date.now(), before, after } }
  } finally {
    if (manualCompressions.get(id) === controller) manualCompressions.delete(id)
  }
}

export const editableChannels = new Set(['telegram', 'discord', 'slack', 'whatsapp', 'signal', 'matrix', 'feishu', 'dingtalk', 'wecom'])

export async function listMessagingChannels(id: string, assertBinding?: () => void): Promise<HermesGatewayChannel[]> {
  const rows = await onDashboard(id, (base, token) => dashboardList(base, token, `/api/messaging/platforms?${profileQuery(id)}`, 'platforms'), undefined, assertBinding)
  return rows.filter(row => str(row.id)).map(row => {
    const rawEnv = arr(row.env_keys ?? row.env_vars).flatMap(item => {
      const entry = obj(item)
      const key = typeof item === 'string' ? item : str(entry.key || entry.name)
      if (!key) return []
      const label = str(entry.label || entry.prompt || entry.description)
      return [{
        key,
        configured: typeof item === 'string' ? false : Boolean(entry.configured ?? entry.is_set ?? entry.set),
        ...(label ? { label } : {})
      }]
    })
    return {
      id: str(row.id), name: str(row.name), enabled: row.enabled === true, configured: row.configured === true,
      state: str(row.state), canEdit: editableChannels.has(str(row.id)) &&
        row.relay_exclusive !== true && row.disabled_by_relay !== true,
      ...(rawEnv.length ? { envKeys: rawEnv } : {})
    }
  })
}

export function formatDetailValue(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'string') return value.trim() ? value : undefined
  try {
    const serialized = JSON.stringify(value, null, 2)
    return serialized || undefined
  } catch {
    return String(value)
  }
}

export function parseAndFormatToolArguments(value: unknown): {
  formatted: string | undefined
  parsed: unknown
  isStructured: boolean
} {
  if (value === undefined || value === null) {
    return { formatted: undefined, parsed: undefined, isStructured: false }
  }
  if (typeof value === 'string') {
    if (!value.trim()) return { formatted: undefined, parsed: undefined, isStructured: false }
    try {
      const parsed: unknown = JSON.parse(value)
      return {
        formatted: formatDetailValue(parsed),
        parsed,
        isStructured: parsed !== null && typeof parsed === 'object'
      }
    } catch {
      return { formatted: value, parsed: value, isStructured: false }
    }
  }
  return {
    formatted: formatDetailValue(value),
    parsed: value,
    isStructured: typeof value === 'object'
  }
}

export function formatToolArguments(value: unknown): string | undefined {
  return parseAndFormatToolArguments(value).formatted
}

function estimateDetailChars(value: unknown, depth = 0): number {
  if (value === null || value === undefined) return 4
  if (typeof value === 'string') return value.length + 2
  if (typeof value === 'number' || typeof value === 'boolean') return 8
  if (depth >= 6 || typeof value !== 'object') return 32
  if (Array.isArray(value)) {
    let total = 2
    for (let i = 0; i < value.length; i++) total += estimateDetailChars(value[i], depth + 1) + 1
    return total
  }
  let total = 2
  for (const [key, item] of Object.entries(value)) {
    total += key.length + 4 + estimateDetailChars(item, depth + 1)
  }
  return total
}

const TOOL_HISTORY_INTERNAL_DISPLAY_KINDS = new Set([
  'hidden', 'internal_notification', 'model_switch', 'personality_switch',
  'auto_continue', 'process_complete', 'async_delegation_complete'
])

function isModelOnlyRow(rawMeta: unknown): boolean {
  if (!rawMeta) return false
  if (typeof rawMeta === 'string') {
    if (!rawMeta.includes('model_only')) return false
    try {
      const parsed: unknown = JSON.parse(rawMeta)
      return Boolean(parsed && typeof parsed === 'object' && (parsed as Record<string, unknown>).model_only === true)
    } catch {
      return false
    }
  }
  return typeof rawMeta === 'object' && (rawMeta as Record<string, unknown>).model_only === true
}

const CONTENT_MEDIA_BLOCK_TYPES = new Set([
  'file', 'input_file', 'document', 'audio', 'input_audio', 'video', 'media'
])

function hasArrayMedia(content: unknown): boolean {
  if (!Array.isArray(content)) return false
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const rec = part as Record<string, unknown>
    const type = rec.type
    if (type === 'image_url' || type === 'input_image' || type === 'image') {
      const image_url = rec.image_url
      const source = image_url && typeof image_url === 'object'
        ? (image_url as Record<string, unknown>).url
        : image_url || rec.url
      if (typeof source === 'string' && (isHermesImageData(source) || Boolean(hermesGatewayImagePath(source)) || isHermesHttpsImage(source))) {
        return true
      }
      continue
    }
    if (typeof type === 'string' && CONTENT_MEDIA_BLOCK_TYPES.has(type.toLowerCase())) {
      if (dashboardContentMedia([part]).length > 0) return true
    }
  }
  return false
}

function hasRowStructuredMedia(row: Record<string, unknown>): boolean {
  const hasTop = Boolean(row['attachments'] || row['media'] || row['files'])
  const rawMeta = row['display_metadata']
  let meta: Record<string, unknown> | undefined
  if (rawMeta) {
    if (typeof rawMeta === 'string') {
      if (rawMeta.includes('attachments') || rawMeta.includes('media') || rawMeta.includes('files')) {
        try {
          const parsed: unknown = JSON.parse(rawMeta)
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            meta = parsed as Record<string, unknown>
          }
        } catch {
          // Ignore malformed metadata JSON
        }
      }
    } else if (typeof rawMeta === 'object' && !Array.isArray(rawMeta)) {
      meta = rawMeta as Record<string, unknown>
    }
  }
  if (!hasTop && !meta?.attachments && !meta?.media && !meta?.files) return false
  return extractStructuredMedia(row, meta).length > 0
}

function hasRowStructuredBotAuthor(row: Record<string, unknown>): boolean {
  if (row['author'] || row['turn_author']) {
    if (extractStructuredBotAuthor(row)) return true
  }
  const rawMeta = row['display_metadata']
  if (!rawMeta) return false
  if (typeof rawMeta === 'string') {
    if (!rawMeta.includes('author')) return false
    try {
      const parsed: unknown = JSON.parse(rawMeta)
      return Boolean(parsed && typeof parsed === 'object' && extractStructuredBotAuthor(row, parsed as Record<string, unknown>))
    } catch {
      return false
    }
  }
  return typeof rawMeta === 'object' && Boolean(extractStructuredBotAuthor(row, rawMeta as Record<string, unknown>))
}

function hasUserRowContent(
  content: unknown,
  rawContent: unknown,
  projected: boolean,
  hasBotAuthor = false,
  row?: Record<string, unknown>
): boolean {
  const checkText = (raw: string) => {
    const stripped = stripHermesInterfaceNote(raw).trim()
    if (!hasBotAuthor && !projected && isHermesLegacySystemPrompt(stripped)) return { skip: true, hasText: false }
    const parsedPrefix = parseHermesBotRelayPrefix(stripped)
    const effective = parsedPrefix && (hasBotAuthor || parsedPrefix.author.handle !== 'hermes')
      ? parsedPrefix.body
      : stripped
    return { skip: false, hasText: Boolean(effective), effective }
  }
  if (typeof content === 'string') {
    const check = checkText(content)
    if (check.skip) return false
    if (check.hasText) return true
    if (readHermesSentAttachments(check.effective ?? '')?.media.length) return true
  } else if (Array.isArray(content)) {
    const check = checkText(contentToText(content))
    if (check.skip) return false
    if (check.hasText || hasArrayMedia(content)) return true
  } else if (!hasArrayMedia(rawContent) && !(row && hasRowStructuredMedia(row))) {
    return false
  }
  if (projected && typeof rawContent === 'string' && rawContent.trim()) {
    const recovered = readHermesSentAttachments(stripHermesInterfaceNote(rawContent).trim())
    if (recovered && (recovered.media.length > 0 || recovered.text.trim().length > 0)) return true
  }
  return hasArrayMedia(rawContent) || Boolean(row && hasRowStructuredMedia(row))
}

const REASONING_TAG_OPEN_RE = /^<(think|thinking|reasoning|analysis)>/i
const REASONING_TAG_PREFIXES = ['<think>', '<thinking>', '<reasoning>', '<analysis>']

function skipLeadingReasoningOffset(trimmed: string): number {
  let pos = 0
  while (pos < trimmed.length) {
    while (pos < trimmed.length && /\s/.test(trimmed[pos]!)) pos += 1
    if (trimmed[pos] !== '<') return pos
    const opening = REASONING_TAG_OPEN_RE.exec(trimmed.slice(pos, pos + 20))
    if (!opening) {
      const rest = trimmed.slice(pos, pos + 12).toLowerCase()
      if (REASONING_TAG_PREFIXES.some((tag) => tag.startsWith(rest))) return trimmed.length
      return pos
    }
    const closing = '</' + opening[1]!.toLowerCase() + '>'
    const contentStart = pos + opening[0].length
    let closeIdx = trimmed.indexOf(closing, contentStart)
    if (closeIdx < 0) {
      const lowerIdx = trimmed.slice(contentStart).toLowerCase().indexOf(closing)
      if (lowerIdx < 0) return trimmed.length
      closeIdx = contentStart + lowerIdx
    }
    pos = closeIdx + closing.length
  }
  return pos
}

function hasAssistantVisibleOutput(content: unknown): boolean {
  const raw = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? (hasArrayMedia(content) ? '__MEDIA__' : contentToText(content))
      : ''
  if (raw === '__MEDIA__') return true
  const trimmed = raw.trim()
  if (!trimmed) return false
  const start = trimmed[0] === '<' ? skipLeadingReasoningOffset(trimmed) : 0
  if (start >= trimmed.length) return false
  const remaining = trimmed.length - start
  if (remaining > 64) {
    const head = trimmed.slice(start, start + 256)
    const mediaTagIdx = head.search(/!\[|<(?:video|audio)\b/i)
    if (mediaTagIdx < 0) {
      if (
        !trimmed.includes('data:image/', start) &&
        !trimmed.includes('data:video/', start) &&
        !trimmed.includes('data:audio/', start) &&
        !/<(?:video|audio)\b/i.test(trimmed.slice(start))
      ) {
        return true
      }
    } else if (mediaTagIdx > 0 && head.slice(0, mediaTagIdx).trim().length > 0) {
      return true
    }
  }
  const rest = start === 0 ? trimmed : trimmed.slice(start)
  const { text, media } = extractInlineDataUrlImages(visibleHermesReplyText(rest))
  return Boolean(text || media.length)
}

function hasAssistantReasoning(row: Record<string, unknown>, content: unknown): boolean {
  const stored = row['reasoning_content'] || row['reasoning']
  if (typeof stored === 'string' && stored.trim()) return true
  if (typeof content === 'string') {
    const trimmed = content.trimStart()
    return /^<(?:think|thinking|reasoning|analysis)>/i.test(trimmed) && Boolean(splitHermesReasoning(trimmed).reasoning)
  }
  if (Array.isArray(content)) {
    const text = contentToText(content).trim()
    return Boolean(text && splitHermesReasoning(text).reasoning)
  }
  return false
}

export function extractToolHistoryRows(rawRows: unknown[], offset: number): HermesToolHistoryRow[] {
  type HistoryTool = NonNullable<HermesToolHistoryRow['tools']>[number]
  const out: HermesToolHistoryRow[] = []
  const calls = new Map<string, HistoryTool>()
  let pendingTools: HistoryTool[] = []
  const now = Date.now()
  let pendingAnchor: { id: string; createdAt: number } | undefined

  const flushActivity = () => {
    if (pendingTools.length && pendingAnchor) {
      out.push({ id: pendingAnchor.id, role: 'assistant', createdAt: pendingAnchor.createdAt, tools: pendingTools })
    }
    pendingTools = []
    pendingAnchor = undefined
  }

  for (let i = 0; i < rawRows.length; i += 1) {
    const row = rawRows[i]
    if (!row || typeof row !== 'object') continue
    const r = row as Record<string, unknown>
    if (TOOL_HISTORY_INTERNAL_DISPLAY_KINDS.has(String(r['display_kind'])) || isModelOnlyRow(r['display_metadata'])) {
      continue
    }
    const role = String(r['role'] ?? '').toLowerCase()
    if (role !== 'tool' && role !== 'user' && role !== 'assistant') continue

    const createdAt = parseTimestampMs(r['timestamp'], now - (rawRows.length - i) * 1000)
    const id = 'hermes_' + String(r['id'] ?? i)

    if (role === 'tool') {
      pendingAnchor ??= { id, createdAt }
      const callId = String(r['tool_call_id'] ?? `tool_${i}`)
      const toolName = String(r['tool_name'] ?? 'tool')
      const status = r['is_error'] === true ? 'errored' : 'completed'
      const existing = calls.get(callId) ?? pendingTools.find((t) => t.id === callId)
      if (existing) {
        existing.status = status
      } else {
        pendingTools.push({ id: callId, name: toolName, status, historyOffset: offset })
      }
      continue
    }

    const projected = typeof r['display_content'] === 'string'
    const content = projected ? r['display_content'] : r['content']

    if (role === 'user') {
      if (!hasUserRowContent(content, r['content'], projected, hasRowStructuredBotAuthor(r), r)) continue
      flushActivity()
      out.push({
        id,
        role: 'user',
        createdAt,
        ...(r['display_kind'] === 'steer' ? { hermesSteer: true } : {})
      })
      continue
    }

    const rawToolCalls = Array.isArray(r['tool_calls']) ? (r['tool_calls'] as Array<Record<string, unknown>>) : undefined
    if (rawToolCalls) {
      pendingAnchor ??= { id, createdAt }
      for (const tc of rawToolCalls) {
        if (!tc || typeof tc !== 'object' || Array.isArray(tc)) continue
        const fn = (tc?.['function'] as Record<string, unknown> | undefined) ?? {}
        const tcId = String(tc?.['id'] ?? `tc_${pendingTools.length}`)
        const tcName = String(fn['name'] ?? tc?.['name'] ?? 'tool')
        const tool: HistoryTool = { id: tcId, name: tcName, status: 'unknown', historyOffset: offset }
        calls.set(tcId, tool)
        pendingTools.push(tool)
      }
    } else if (hasAssistantReasoning(r, content)) {
      pendingAnchor ??= { id, createdAt }
    }

    if (!hasAssistantVisibleOutput(content) && !hasArrayMedia(r['content']) && !hasArrayMedia(r['display_content']) && !hasRowStructuredMedia(r)) continue
    out.push({
      id,
      role: 'assistant',
      createdAt,
      ...(pendingTools.length ? { tools: pendingTools } : {})
    })
    pendingTools = []
    pendingAnchor = undefined
  }

  flushActivity()
  return out
}

function readStoredToolDetail(rows: unknown[], toolId: string, detail: HermesToolCallDetail): boolean {
  let found = false
  for (const raw of rows) {
    const row = obj(raw)
    if (row.display_kind === 'hidden') continue
    if (str(row.role).toLowerCase() === 'assistant' && Array.isArray(row.tool_calls)) {
      for (const rawTc of row.tool_calls) {
        const tc = obj(rawTc)
        if (String(tc.id ?? '') !== toolId) continue
        found = true
        const fn = obj(tc.function)
        detail.name ||= str(fn.name || tc.name)
        detail.arguments ??= formatToolArguments(fn.arguments ?? tc.arguments)?.slice(0, 48_000)
      }
    } else if (str(row.role).toLowerCase() === 'tool' && String(row.tool_call_id ?? '') === toolId) {
      found = true
      detail.name ||= str(row.tool_name)
      detail.output ??= formatDetailValue(row.content)?.slice(0, 48_000)
      detail.status = row.is_error === true ? 'errored' : 'completed'
    }
  }
  return found
}

function toolPageKey(id: string, sessionId: string, offset: number) {
  return JSON.stringify([id, sessionId, offset])
}

export async function readToolPage(id: string, sessionId: string, offset: number) {
  const key = toolPageKey(id, sessionId, offset)
  const pending = toolPageReads.get(key)
  if (pending?.current()) return pending.work
  const scope = { accountId: id, owner: credentialOwner(id), sessionId, current: watchDashboardBinding(id) }
  const query = new URLSearchParams({ ...options(id), limit: String(TOOL_HISTORY_PAGE_SIZE), offset: String(offset),
    order: 'latest', include_compacted: 'true', inline_images: 'false' })
  const work = onDashboard(id, (base, token) => dashboardGet(base, token, `/api/sessions/${sessionId}/messages?${query}`)).then(data => {
    if (!scope.current() || toolPageReads.get(key)?.work !== work) throw new DashboardError('会话记录已更改，请刷新', 409)
    const rows = data.messages ?? data.data
    if (!Array.isArray(rows)) throw new DashboardError('无法读取当前会话的工具记录', 502)
    recentToolPages.delete(key)
    let chars = 0
    const details: unknown[] = []
    for (const raw of rows) {
      const row = obj(raw)
      if (row.display_kind === 'hidden') continue
      const role = str(row.role).toLowerCase()
      let detail: unknown
      let rowChars = 0
      if (role === 'assistant' && Array.isArray(row.tool_calls)) {
        detail = { role, tool_calls: row.tool_calls }
        rowChars = 64
        for (const rawTc of row.tool_calls) {
          const tc = obj(rawTc)
          const fn = obj(tc.function)
          rowChars += estimateDetailChars(fn.arguments ?? tc.arguments) + 128
        }
      } else if (role === 'tool') {
        detail = { role, tool_call_id: row.tool_call_id, tool_name: row.tool_name, content: row.content, is_error: row.is_error }
        rowChars = estimateDetailChars(row.content) + 128
      } else {
        continue
      }
      chars += rowChars
      if (chars > 512 * 1024) return rows
      details.push(detail)
    }
    for (const [oldKey, entry] of recentToolPages) if (entry.until <= Date.now()) recentToolPages.delete(oldKey)
    recentToolPages.set(key, { ...scope, until: Date.now() + 15_000, rows: details, length: rows.length })
    if (recentToolPages.size > 4) recentToolPages.delete(recentToolPages.keys().next().value!)
    return rows
  }).finally(() => { if (toolPageReads.get(key)?.work === work) toolPageReads.delete(key) })
  toolPageReads.set(key, { ...scope, work })
  return work
}

export function sameSubagentViews(a?: HermesSubagentView[], b?: HermesSubagentView[]): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!
    const y = b[i]!
    if (
      x.id !== y.id ||
      x.subagentId !== y.subagentId ||
      x.delegationId !== y.delegationId ||
      x.parentId !== y.parentId ||
      x.depth !== y.depth ||
      x.goal !== y.goal ||
      x.context !== y.context ||
      x.result !== y.result ||
      x.status !== y.status ||
      x.model !== y.model ||
      x.toolCount !== y.toolCount ||
      x.lastTool !== y.lastTool ||
      x.childSessionId !== y.childSessionId
    ) {
      return false
    }
  }
  return true
}

export function mapDashboardSubagents(values: unknown[]): HermesSubagentView[] {
  return values.map(obj).map((s): HermesSubagentView => ({
    id: str(s.subagent_id) || str(s.id), subagentId: str(s.subagent_id) || str(s.id),
    delegationId: str(s.delegation_id) || undefined,
    ...(str(s.parent_id) ? { parentId: str(s.parent_id) } : {}),
    ...(count(s.depth) !== undefined ? { depth: count(s.depth) } : {}),
    goal: str(s.goal) || str(s.task) || '子代理任务',
    ...(str(s.context) ? { context: str(s.context).slice(0, 8000) } : {}),
    ...(str(s.summary) || str(s.result) ? { result: (str(s.summary) || str(s.result)).slice(0, 8000) } : {}),
    status: str(s.status) || 'unknown',
    ...(str(s.model) ? { model: str(s.model) } : {}),
    ...(count(s.tool_count) !== undefined ? { toolCount: count(s.tool_count) } : {}),
    ...(str(s.last_tool) ? { lastTool: str(s.last_tool) } : {}),
    ...(str(s.child_session_id) ? { childSessionId: str(s.child_session_id) } : {})
  })).filter(s => s.id)
}

export async function readSessionToolDetail(req: Extract<HermesRpcRequest, { op: 'getSessionToolDetail' }>): Promise<HermesToolCallDetail | null> {
  const { accountId: id, botId, sessionId, sessionKey, toolId } = req
  if (typeof toolId !== 'string' || !toolId || toolId.length > 512) throw new DashboardError('工具调用 ID 无效')
  const matches = (scope: ToolDetailsScope | undefined) => scope && (!botId || scope.botId === botId) &&
    (sessionId ? [scope.sourceSessionId, scope.storedSessionId].includes(sessionId)
      : botId && !scope.sourceSessionId && scope.sourceSessionKey === sessionKey)
  const running = active.get(id)
  const recent = recentToolDetails.get(id)
  const liveDetail = (matches(running) && running?.toolDetails.get(toolId)) ||
    (recent && recent.expiresAt > Date.now() && recent.revision === getHermesAccountRevision(id) &&
      recent.owner === credentialOwner(id) && recent.ownerRevision === getHermesAccountRevision(recent.owner) &&
      matches(recent) && recent.toolDetails.get(toolId)) || null
  if (!sessionId || sessionId.startsWith('draft_') || (liveDetail && req.historyOffset === undefined)) return liveDetail

  const sid = shortId(sessionId)
  const offset = count(req.historyOffset) ?? 0
  const readPage = async (start: number) => {
    const cached = recentToolPages.get(toolPageKey(id, sid, start))
    if (cached?.current() && cached.until > Date.now()) return cached
    const rows = await readToolPage(id, sid, start)
    return { rows, length: rows.length }
  }
  const page = await readPage(offset)
  const detail = { id: toolId, name: '', status: 'unknown' } as HermesToolCallDetail
  let found = readStoredToolDetail(page.rows, toolId, detail)
  for (const neighbor of [page.length === TOOL_HISTORY_PAGE_SIZE ? offset + TOOL_HISTORY_PAGE_SIZE : -1,
    offset > 0 ? Math.max(0, offset - TOOL_HISTORY_PAGE_SIZE) : -1]) {
    if (detail.arguments !== undefined && detail.output !== undefined) break
    if (neighbor >= 0 && readStoredToolDetail((await readPage(neighbor)).rows, toolId, detail)) found = true
  }
  return found ? detail : liveDetail
}
