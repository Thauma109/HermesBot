import type {
  HermesAuxiliaryModel,
  HermesFallbackProviderEntry,
  HermesModelAliasItem,
  HermesProfileModelSave
} from '@shared/hermesSettings'
import { isHermesReasoningEffort, sameFallbackChain } from '@shared/hermesSettings'
import {
  isSafeRecordKey,
  type HermesAnalyticsOverview,
  type HermesCredentialPool,
  type HermesCustomEndpoint,
  type HermesCustomEndpointModelDetail,
  type HermesCustomEndpointValidateResult,
  type HermesEnvKeyItem,
  type HermesMoaConfig,
  type HermesMoaModelSlot,
  type HermesMoaPreset,
  type HermesNousHandoffResult,
  type HermesPoolDeleteResult,
  type HermesProviderOAuthDisconnectResult,
  type HermesProviderOAuthItem,
  type HermesProviderOAuthPollResult,
  type HermesProviderOAuthStartResult,
  type HermesProviderOAuthStatus,
  type HermesProviderOAuthSubmitResult,
  type HermesProviderValidateResult,
  type HermesRpcRequest
} from '@shared/ipc'
import {
  arr,
  assertSafeSegment,
  checkHttpEndpoint,
  count,
  credentialWrite,
  dashboardGet,
  dashboardGetJson,
  dashboardRequest,
  dashboardRequestDetail,
  DashboardError,
  num,
  obj,
  safeExternalHttpUrl,
  sanitizeErrorDetail,
  str,
  type JsonRecord
} from './hermesDashboard'
import { scrubSecretText as scrubSharedSecretText } from '../secretRedaction'
import type { DashboardAdminContext } from './hermesDashboardAdmin'
import { invalidateDashboardModelCatalogs, runSerializedProfileConfigWrite } from './hermesDashboardSessionData'

export type ProvidersAdminReq = Extract<
  HermesRpcRequest,
  | { op: 'listProviderEnv' }
  | { op: 'setProviderEnv' }
  | { op: 'deleteProviderEnv' }
  | { op: 'listCredentialPools' }
  | { op: 'addPoolCredential' }
  | { op: 'listCustomEndpoints' }
  | { op: 'saveCustomEndpoint' }
  | { op: 'activateCustomEndpoint' }
  | { op: 'deleteCustomEndpoint' }
  | { op: 'getAnalytics' }
  | { op: 'listModelAliases' }
  | { op: 'saveModelAlias' }
  | { op: 'updateModelAlias' }
  | { op: 'deleteModelAlias' }
  | { op: 'listAuxiliaryModels' }
  | { op: 'setAuxiliaryModel' }
  | { op: 'getFallbackProviders' }
  | { op: 'saveFallbackProviders' }
  | { op: 'validateCustomEndpoint' }
  | { op: 'validateProviderCredential' }
  | { op: 'deletePoolCredential' }
  | { op: 'listProviderOAuth' }
  | { op: 'startProviderOAuth' }
  | { op: 'pollProviderOAuth' }
  | { op: 'submitProviderOAuth' }
  | { op: 'cancelProviderOAuthSession' }
  | { op: 'disconnectProviderOAuth' }
  | { op: 'pollNousOAuthHandoff' }
  | { op: 'getMoaConfig' }
  | { op: 'saveMoaConfig' }
>

const finiteNumber = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined

function assertCustomEndpointId(value: unknown): string {
  const clean = typeof value === 'string' ? value.trim() : ''
  if (!clean || !/^[a-zA-Z0-9._:-]{1,128}$/.test(clean) || clean === '.' || clean === '..') {
    throw new DashboardError('自定义端点 ID 无效')
  }
  return clean
}

function analyticsCost(actual: unknown, estimated: unknown, fallback?: unknown) {
  const paid = finiteNumber(actual)
  const estimate = finiteNumber(estimated)
  return {
    costUsd: paid ?? estimate ?? finiteNumber(fallback) ?? null,
    costEstimated: paid === undefined && estimate !== undefined
  }
}

export function extractModelAliases(cfg: JsonRecord): HermesModelAliasItem[] {
  const items: HermesModelAliasItem[] = []
  const direct = obj(cfg.model_aliases)
  for (const [alias, raw] of Object.entries(direct)) {
    const name = alias.trim()
    if (!isSafeRecordKey(name)) continue
    const row = obj(raw)
    const model = str(row.model).trim()
    if (!model) continue
    items.push({
      alias: name,
      source: 'model_aliases',
      model,
      provider: str(row.provider).trim() || undefined,
      baseUrl: str(row.base_url).trim() || undefined,
      hasApiKey: Boolean(str(row.api_key).trim()),
      keyEnv: str(row.key_env).trim() || undefined
    })
  }
  const modelSection = obj(cfg.model)
  const currentProvider = str(modelSection.provider).trim()
  const simple = obj(modelSection.aliases)
  for (const [alias, raw] of Object.entries(simple)) {
    const name = alias.trim()
    if (!isSafeRecordKey(name)) continue
    if (typeof raw === 'string') {
      const val = raw.trim()
      if (!val) continue
      const slash = val.indexOf('/')
      const provider = slash > 0 ? val.slice(0, slash).trim() : currentProvider
      const model = slash > 0 ? val.slice(slash + 1).trim() : val
      if (!model) continue
      items.push({
        alias: name,
        source: 'model.aliases',
        model,
        provider: provider || undefined,
        hasApiKey: false
      })
      continue
    }
    const row = obj(raw)
    const model = str(row.model).trim()
    if (!model) continue
    items.push({
      alias: name,
      source: 'model.aliases',
      model,
      provider: str(row.provider).trim() || currentProvider || undefined,
      baseUrl: str(row.base_url).trim() || undefined,
      hasApiKey: Boolean(str(row.api_key).trim()),
      keyEnv: str(row.key_env).trim() || undefined
    })
  }
  return items
}

function isCommentOrBlank(line: string): boolean {
  return /^\s*(?:#.*)?$/.test(line)
}

function lineIndent(line: string): number {
  let i = 0
  while (i < line.length && line[i] === ' ') i++
  return i
}

function parseYamlMappingKey(line: string, expectedIndent: number): { key: string; rest: string } | undefined {
  if (isCommentOrBlank(line) || lineIndent(line) !== expectedIndent) return undefined
  const body = line.slice(expectedIndent)
  if (body.startsWith('-')) return undefined
  const dq = /^"((?:[^"\\]|\\.)+)"\s*:(.*)$/.exec(body)
  if (dq) {
    try {
      return { key: JSON.parse(`"${dq[1]}"`), rest: dq[2] ?? '' }
    } catch {
      return undefined
    }
  }
  const sq = /^'((?:[^']|'')+)'\s*:(.*)$/.exec(body)
  if (sq) {
    return { key: sq[1]!.replace(/''/g, "'"), rest: sq[2] ?? '' }
  }
  const plain = /^([^:\s#][^:#]*?)\s*:(.*)$/.exec(body)
  if (plain) {
    return { key: plain[1]!.trim(), rest: plain[2] ?? '' }
  }
  return undefined
}

function findYamlBlockEnd(lines: string[], startIndex: number, blockIndent: number, limit = lines.length): number {
  let end = startIndex + 1
  while (end < limit) {
    const line = lines[end]!
    if (!isCommentOrBlank(line) && lineIndent(line) <= blockIndent) break
    end++
  }
  while (end > startIndex + 1 && isCommentOrBlank(lines[end - 1]!)) {
    end--
  }
  return end
}

function formatYamlKey(key: string): string {
  return /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(key) ? key : JSON.stringify(key)
}

function formatYamlScalar(value: string): string {
  return JSON.stringify(value)
}

function findAliasSection(
  lines: string[],
  source: 'model_aliases' | 'model.aliases'
): { headerIndex: number; headerIndent: number; blockEnd: number; rest: string; sectionKey: string } | undefined {
  if (source === 'model_aliases') {
    for (let i = 0; i < lines.length; i++) {
      const parsed = parseYamlMappingKey(lines[i]!, 0)
      if (parsed?.key === 'model_aliases') {
        return {
          headerIndex: i,
          headerIndent: 0,
          blockEnd: findYamlBlockEnd(lines, i, 0),
          rest: parsed.rest,
          sectionKey: 'model_aliases'
        }
      }
    }
    return undefined
  }
  for (let i = 0; i < lines.length; i++) {
    const modelHeader = parseYamlMappingKey(lines[i]!, 0)
    if (modelHeader?.key !== 'model') continue
    const modelEnd = findYamlBlockEnd(lines, i, 0)
    let childIndent: number | undefined
    for (let j = i + 1; j < modelEnd; j++) {
      if (isCommentOrBlank(lines[j]!)) continue
      const ind = lineIndent(lines[j]!)
      if (childIndent === undefined) childIndent = ind
      if (ind !== childIndent) continue
      const child = parseYamlMappingKey(lines[j]!, childIndent)
      if (child?.key === 'aliases') {
        return {
          headerIndex: j,
          headerIndent: childIndent,
          blockEnd: findYamlBlockEnd(lines, j, childIndent, modelEnd),
          rest: child.rest,
          sectionKey: 'aliases'
        }
      }
    }
  }
  return undefined
}

function parseYamlScalarValue(rest: string): string {
  const trimmed = rest.trim()
  if (!trimmed || trimmed.startsWith('#')) return ''
  if (trimmed.startsWith('"')) {
    const match = /^"((?:[^"\\]|\\.)*)"(?:\s*(?:#.*)?)?$/.exec(trimmed)
    if (match) {
      try {
        return String(JSON.parse(`"${match[1]}"`)).trim()
      } catch {
        return match[1]!.trim()
      }
    }
  }
  if (trimmed.startsWith("'")) {
    const match = /^'((?:[^']|'')*)'(?:\s*(?:#.*)?)?$/.exec(trimmed)
    if (match) {
      return match[1]!.replace(/''/g, "'").trim()
    }
  }
  const plain = trimmed.replace(/\s+#.*$/, '').trim()
  if (!plain || plain === 'null' || plain === '~') return ''
  return plain
}

function normalizeUrlOrigin(rawUrl: string | undefined): string | null {
  const trimmed = rawUrl?.trim() ?? ''
  if (!trimmed) return null
  try {
    return new URL(trimmed).origin
  } catch {
    return `invalid:${trimmed}`
  }
}

type ManagedAliasKey = 'model' | 'provider' | 'base_url' | 'api_key' | 'key_env'
const MANAGED_ALIAS_KEYS: readonly ManagedAliasKey[] = ['model', 'provider', 'base_url', 'api_key', 'key_env']
const MANAGED_ALIAS_KEY_SET = new Set<string>(MANAGED_ALIAS_KEYS)

type AliasBodyItem =
  | { kind: 'managed'; key: ManagedAliasKey }
  | { kind: 'preserved'; lines: string[] }

function reindentLines(rawLines: string[], oldIndent: number | undefined, newIndent: number): string[] {
  if (oldIndent === undefined || oldIndent === newIndent) return [...rawLines]
  const delta = newIndent - oldIndent
  return rawLines.map(line => {
    if (!line.trim()) return line
    const current = lineIndent(line)
    const next = Math.max(0, current + delta)
    return ' '.repeat(next) + line.slice(current)
  })
}

function findChildEntryInSection(
  lines: string[],
  headerIndex: number,
  blockEnd: number,
  aliasName: string
): {
  start: number
  end: number
  indent: number
  propIndent?: number
  bodyItems: AliasBodyItem[]
  preservedApiKeyLine?: string
  existingBaseUrl?: string
} | undefined {
  let childIndent: number | undefined
  for (let i = headerIndex + 1; i < blockEnd; i++) {
    const line = lines[i]!
    if (isCommentOrBlank(line)) continue
    const ind = lineIndent(line)
    if (childIndent === undefined) childIndent = ind
    if (ind !== childIndent) continue
    const parsed = parseYamlMappingKey(line, childIndent)
    if (parsed?.key === aliasName) {
      const entryEnd = findYamlBlockEnd(lines, i, childIndent, blockEnd)
      let preservedApiKeyLine: string | undefined
      let existingBaseUrl: string | undefined
      let propIndent: number | undefined
      const bodyItems: AliasBodyItem[] = []
      for (let k = i + 1; k < entryEnd; k++) {
        const sub = lines[k]!
        if (isCommentOrBlank(sub)) {
          bodyItems.push({ kind: 'preserved', lines: [sub] })
          continue
        }
        const sInd = lineIndent(sub)
        if (propIndent === undefined) propIndent = sInd
        if (sInd !== propIndent) {
          bodyItems.push({ kind: 'preserved', lines: [sub] })
          continue
        }
        const subParsed = parseYamlMappingKey(sub, propIndent)
        const subEnd = findYamlBlockEnd(lines, k, propIndent, entryEnd)
        if (subParsed && MANAGED_ALIAS_KEY_SET.has(subParsed.key)) {
          const managedKey = subParsed.key as ManagedAliasKey
          if (managedKey === 'api_key') {
            if (parseYamlScalarValue(subParsed.rest)) {
              preservedApiKeyLine = sub.trim()
            }
          } else if (managedKey === 'base_url') {
            existingBaseUrl = parseYamlScalarValue(subParsed.rest) || undefined
          }
          bodyItems.push({ kind: 'managed', key: managedKey })
        } else {
          bodyItems.push({ kind: 'preserved', lines: lines.slice(k, subEnd) })
        }
        k = subEnd - 1
      }
      return { start: i, end: entryEnd, indent: childIndent, propIndent, bodyItems, preservedApiKeyLine, existingBaseUrl }
    }
  }
  return undefined
}

function removeAliasFromSection(
  lines: string[],
  source: 'model_aliases' | 'model.aliases',
  aliasName: string
): {
  removed: boolean
  preservedApiKeyLine?: string
  existingBaseUrl?: string
  propIndent?: number
  bodyItems?: AliasBodyItem[]
} {
  const section = findAliasSection(lines, source)
  if (!section) return { removed: false }
  const restTrimmed = section.rest.replace(/#.*$/, '').trim()
  if (restTrimmed && restTrimmed !== '{}' && restTrimmed !== 'null' && restTrimmed !== '~') {
    throw new DashboardError(`暂不支持编辑行内流式格式的 ${source}，请改用标准缩进 YAML`)
  }
  const entry = findChildEntryInSection(lines, section.headerIndex, section.blockEnd, aliasName)
  if (!entry) return { removed: false }
  lines.splice(entry.start, entry.end - entry.start)
  const newBlockEnd = findYamlBlockEnd(lines, section.headerIndex, section.headerIndent)
  let hasRemainingEntry = false
  for (let i = section.headerIndex + 1; i < newBlockEnd; i++) {
    if (!isCommentOrBlank(lines[i]!)) {
      hasRemainingEntry = true
      break
    }
  }
  if (!hasRemainingEntry) {
    const pad = ' '.repeat(section.headerIndent)
    lines[section.headerIndex] = `${pad}${section.sectionKey}: {}`
  }
  return {
    removed: true,
    preservedApiKeyLine: entry.preservedApiKeyLine,
    existingBaseUrl: entry.existingBaseUrl,
    propIndent: entry.propIndent,
    bodyItems: entry.bodyItems
  }
}

export function deleteModelAliasFromRawYaml(
  rawYaml: string,
  aliasName: string,
  source?: 'model_aliases' | 'model.aliases'
): { yaml: string; removed: boolean } {
  const eol = rawYaml.includes('\r\n') ? '\r\n' : '\n'
  const lines = rawYaml.replace(/\r\n/g, '\n').split('\n')
  const targets: Array<'model_aliases' | 'model.aliases'> = source ? [source] : ['model_aliases', 'model.aliases']
  let removed = false
  for (const target of targets) {
    const res = removeAliasFromSection(lines, target, aliasName)
    if (res.removed) removed = true
  }
  return { yaml: lines.join(eol), removed }
}

export function upsertModelAliasInRawYaml(
  rawYaml: string,
  options: {
    alias: string
    previousAlias?: string
    source?: 'model_aliases' | 'model.aliases'
    model: string
    provider?: string
    baseUrl?: string
    apiKey?: string
    keyEnv?: string
    clearApiKey?: boolean
  }
): string {
  const eol = rawYaml.includes('\r\n') ? '\r\n' : '\n'
  const normalized = rawYaml.replace(/\r\n/g, '\n')
  const lines = normalized === '' ? [] : normalized.split('\n')

  let preservedSecret: { apiKeyLine: string; baseUrl?: string } | undefined
  let inheritedBody: { bodyItems: AliasBodyItem[]; propIndent?: number } | undefined
  const previousName = options.previousAlias?.trim()
  if (options.source === 'model.aliases') {
    const removedOld = removeAliasFromSection(lines, 'model.aliases', previousName || options.alias)
    if (removedOld.preservedApiKeyLine) {
      preservedSecret = { apiKeyLine: removedOld.preservedApiKeyLine, baseUrl: removedOld.existingBaseUrl }
    }
    if (removedOld.bodyItems?.length) {
      inheritedBody = { bodyItems: removedOld.bodyItems, propIndent: removedOld.propIndent }
    }
  }
  if (previousName && previousName !== options.alias) {
    const removedRenamed = removeAliasFromSection(lines, 'model_aliases', previousName)
    if (removedRenamed.preservedApiKeyLine && !preservedSecret) {
      preservedSecret = { apiKeyLine: removedRenamed.preservedApiKeyLine, baseUrl: removedRenamed.existingBaseUrl }
    }
    if (removedRenamed.bodyItems?.length) {
      inheritedBody = { bodyItems: removedRenamed.bodyItems, propIndent: removedRenamed.propIndent }
    }
  }

  let section = findAliasSection(lines, 'model_aliases')
  let childIndent = 2
  let existingEntry: ReturnType<typeof findChildEntryInSection>
  if (section) {
    const restTrimmed = section.rest.replace(/#.*$/, '').trim()
    if (restTrimmed && restTrimmed !== '{}' && restTrimmed !== 'null' && restTrimmed !== '~') {
      throw new DashboardError('暂不支持编辑行内流式格式的 model_aliases，请改用标准缩进 YAML')
    }
    if (restTrimmed) {
      lines[section.headerIndex] = 'model_aliases:'
    }
    existingEntry = findChildEntryInSection(lines, section.headerIndex, section.blockEnd, options.alias)
    if (existingEntry) {
      childIndent = existingEntry.indent
      if (existingEntry.preservedApiKeyLine && !preservedSecret) {
        preservedSecret = { apiKeyLine: existingEntry.preservedApiKeyLine, baseUrl: existingEntry.existingBaseUrl }
      }
    } else {
      for (let i = section.headerIndex + 1; i < section.blockEnd; i++) {
        if (!isCommentOrBlank(lines[i]!)) {
          childIndent = lineIndent(lines[i]!)
          break
        }
      }
    }
  }

  if (preservedSecret && !options.apiKey && !options.clearApiKey) {
    const existingOrigin = normalizeUrlOrigin(preservedSecret.baseUrl)
    const nextOrigin = normalizeUrlOrigin(options.baseUrl)
    if (existingOrigin !== nextOrigin) {
      throw new DashboardError('更改模型别名的 Base URL 需要重新输入 API Key 或明确勾选清除已保存的 API Key')
    }
  }

  const sourceBody = existingEntry?.bodyItems.length
    ? { bodyItems: existingEntry.bodyItems, propIndent: existingEntry.propIndent }
    : inheritedBody
  const propIndent = existingEntry?.propIndent && existingEntry.propIndent > childIndent
    ? existingEntry.propIndent
    : childIndent + 2
  const keyPad = ' '.repeat(childIndent)
  const propPad = ' '.repeat(propIndent)

  const desiredManaged: Partial<Record<ManagedAliasKey, string>> = {
    model: `${propPad}model: ${formatYamlScalar(options.model)}`,
    ...(options.provider ? { provider: `${propPad}provider: ${formatYamlScalar(options.provider)}` } : {}),
    ...(options.baseUrl ? { base_url: `${propPad}base_url: ${formatYamlScalar(options.baseUrl)}` } : {}),
    ...(options.apiKey
      ? { api_key: `${propPad}api_key: ${formatYamlScalar(options.apiKey)}` }
      : (!options.clearApiKey && preservedSecret ? { api_key: `${propPad}${preservedSecret.apiKeyLine}` } : {})),
    ...(options.keyEnv ? { key_env: `${propPad}key_env: ${formatYamlScalar(options.keyEnv)}` } : {})
  }

  const bodyLines: string[] = []
  if (sourceBody?.bodyItems.length) {
    const writtenKeys = new Set<ManagedAliasKey>()
    let lastManagedPos = -1
    for (const item of sourceBody.bodyItems) {
      if (item.kind === 'preserved') {
        bodyLines.push(...reindentLines(item.lines, sourceBody.propIndent, propIndent))
        continue
      }
      if (writtenKeys.has(item.key)) continue
      writtenKeys.add(item.key)
      const desiredLine = desiredManaged[item.key]
      if (desiredLine !== undefined) {
        bodyLines.push(desiredLine)
        lastManagedPos = bodyLines.length
      }
    }
    const extraManaged: string[] = []
    for (const key of MANAGED_ALIAS_KEYS) {
      if (!writtenKeys.has(key) && desiredManaged[key] !== undefined) {
        extraManaged.push(desiredManaged[key]!)
      }
    }
    if (extraManaged.length > 0) {
      const insertAt = lastManagedPos >= 0 ? lastManagedPos : 0
      bodyLines.splice(insertAt, 0, ...extraManaged)
    }
  } else {
    for (const key of MANAGED_ALIAS_KEYS) {
      if (desiredManaged[key] !== undefined) bodyLines.push(desiredManaged[key]!)
    }
  }

  const entryLines: string[] = [
    `${keyPad}${formatYamlKey(options.alias)}:`,
    ...bodyLines
  ]

  if (existingEntry) {
    lines.splice(existingEntry.start, existingEntry.end - existingEntry.start, ...entryLines)
  } else if (section) {
    lines.splice(section.blockEnd, 0, ...entryLines)
  } else {
    while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
    if (lines.length > 0) lines.push('')
    lines.push('model_aliases:', ...entryLines, '')
  }

  return lines.join(eol)
}

function extractFallbackProviders(cfg: JsonRecord): HermesFallbackProviderEntry[] {
  const raw = arr(cfg.fallback_providers)
  const out: HermesFallbackProviderEntry[] = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const trimmed = item.trim()
      const slash = trimmed.indexOf('/')
      if (slash > 0 && slash < trimmed.length - 1) {
        out.push({ provider: trimmed.slice(0, slash).trim(), model: trimmed.slice(slash + 1).trim() })
      }
      continue
    }
    const row = obj(item)
    const provider = str(row.provider).trim()
    const model = str(row.model).trim()
    if (provider && model) out.push({ provider, model })
  }
  return out
}

function isModelToken(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    !value.startsWith('-') && !/[\s\x00-\x1f\x7f\u2012-\u2015]/u.test(value)
}

function scrubSecretText(raw: string, ...secrets: Array<string | undefined>): string {
  return scrubSharedSecretText(raw, secrets)
}

function scrubSecretFromError(error: unknown, ...secrets: Array<string | undefined>): never {
  if (error instanceof DashboardError) {
    const msg = scrubSharedSecretText(error.message, secrets)
    if (msg !== error.message) {
      throw new DashboardError(msg, error.status, error.code)
    }
  }
  throw error
}

function assertProviderWriteOk(
  res: JsonRecord,
  fallbackMessage: string,
  ...secrets: Array<string | undefined>
): void {
  if (res.ok === false || res.success === false) {
    const rawDetail = str(res.detail || res.message || res.error).trim()
    const clean = rawDetail ? scrubSecretText(rawDetail, ...secrets) : ''
    throw new DashboardError(clean || fallbackMessage)
  }
}

async function readRawConfigYaml(
  ctx: DashboardAdminContext,
  accountId: string,
  pq: string,
  assertBinding?: () => void
): Promise<string> {
  assertBinding?.()
  const raw = await ctx.onDashboard(accountId, (base, token) => {
    assertBinding?.()
    return dashboardRequestDetail(base, token, `/api/config/raw?${pq}`, 'GET')
  })
  assertBinding?.()
  return str(raw.yaml)
}

async function writeRawConfigYaml(
  ctx: DashboardAdminContext,
  accountId: string,
  pq: string,
  profile: string,
  yamlText: string,
  fallbackMessage: string,
  assertBinding?: () => void,
  ...secrets: Array<string | undefined>
): Promise<void> {
  assertBinding?.()
  let saved: JsonRecord
  try {
    saved = await ctx.onDashboard(accountId, (base, token) => {
      assertBinding?.()
      return dashboardRequestDetail(base, token, `/api/config/raw?${pq}`, 'PUT', {
        yaml_text: yamlText,
        profile
      })
    })
  } catch (error) {
    scrubSecretFromError(error, ...secrets)
  }
  assertBinding?.()
  if (saved.ok === false) {
    throw new DashboardError(
      scrubSecretText(str(saved.detail || saved.message || saved.error), ...secrets) || fallbackMessage
    )
  }
}

function extractOAuthSecrets(rawInput: string): string[] {
  const out = [rawInput]
  try {
    const parsed = new URL(rawInput)
    for (const key of ['code', 'state', 'access_token', 'refresh_token']) {
      const val = parsed.searchParams.get(key)
      if (val && val.length >= 3) out.push(val)
    }
  } catch {
    /* raw code input */
  }
  return out
}

function mapProviderOAuthStatus(raw: unknown): HermesProviderOAuthStatus {
  const st = obj(raw)
  const tokenPreview = st.token_preview ?? st.tokenPreview
  const expiresAt = st.expires_at ?? st.expiresAt
  const hasRefreshToken = st.has_refresh_token ?? st.hasRefreshToken
  const lastRefresh = st.last_refresh ?? st.lastRefresh
  const freeTier = st.free_tier ?? st.freeTier
  const accountTier = st.account_tier ?? st.accountTier
  return {
    loggedIn: Boolean(st.logged_in ?? st.loggedIn),
    ...(str(st.source) ? { source: str(st.source) } : {}),
    ...(str(st.source_label ?? st.sourceLabel) ? { sourceLabel: str(st.source_label ?? st.sourceLabel) } : {}),
    ...(tokenPreview !== undefined ? { tokenPreview: typeof tokenPreview === 'string' ? tokenPreview : null } : {}),
    ...(expiresAt !== undefined ? { expiresAt: typeof expiresAt === 'string' ? expiresAt : null } : {}),
    ...(typeof hasRefreshToken === 'boolean' ? { hasRefreshToken } : {}),
    ...(lastRefresh !== undefined ? { lastRefresh: typeof lastRefresh === 'string' ? lastRefresh : null } : {}),
    ...(typeof freeTier === 'boolean' ? { freeTier } : {}),
    ...(accountTier !== undefined ? { accountTier: typeof accountTier === 'string' ? accountTier : null } : {}),
    ...(typeof st.inherited === 'boolean' ? { inherited: st.inherited } : {}),
    ...(str(st.error) ? { error: str(st.error) } : {})
  }
}

function mapProviderOAuthItem(raw: unknown): HermesProviderOAuthItem | undefined {
  const item = obj(raw)
  const pid = str(item.id)
  if (!pid) return undefined
  const disconnectHint = item.disconnect_hint ?? item.disconnectHint
  const disconnectCommand = item.disconnect_command ?? item.disconnectCommand
  const connectionsUrl = safeExternalHttpUrl(item.connections_url ?? item.connectionsUrl)
  const rawLinks = item.links
  const links = Array.isArray(rawLinks)
    ? rawLinks
      .map((rawLink) => {
        const l = obj(rawLink)
        const label = str(l.label)
        const url = safeExternalHttpUrl(l.url)
        return label && url ? { label, url } : undefined
      })
      .filter((l): l is { label: string; url: string } => Boolean(l))
    : undefined
  const splitSignOut = item.split_sign_out ?? item.splitSignOut
  return {
    id: pid,
    name: str(item.name) || pid,
    flow: str(item.flow) || 'external',
    cliCommand: str(item.cli_command ?? item.cliCommand),
    docsUrl: safeExternalHttpUrl(item.docs_url ?? item.docsUrl) ?? '',
    disconnectHint: typeof disconnectHint === 'string' ? disconnectHint : null,
    disconnectCommand: typeof disconnectCommand === 'string' ? disconnectCommand : null,
    disconnectable: Boolean(item.disconnectable),
    status: mapProviderOAuthStatus(item.status),
    ...(str(item.subtitle) ? { subtitle: str(item.subtitle) } : {}),
    ...(str(item.plan_notice ?? item.planNotice) ? { planNotice: str(item.plan_notice ?? item.planNotice) } : {}),
    ...(str(item.connections_label ?? item.connectionsLabel)
      ? { connectionsLabel: str(item.connections_label ?? item.connectionsLabel) }
      : {}),
    ...(str(item.sign_in_label ?? item.signInLabel) ? { signInLabel: str(item.sign_in_label ?? item.signInLabel) } : {}),
    ...(str(item.sign_out_label ?? item.signOutLabel)
      ? { signOutLabel: str(item.sign_out_label ?? item.signOutLabel) }
      : {}),
    ...(str(item.sign_out_confirm ?? item.signOutConfirm)
      ? { signOutConfirm: str(item.sign_out_confirm ?? item.signOutConfirm) }
      : {}),
    ...(str(item.disconnect_label ?? item.disconnectLabel)
      ? { disconnectLabel: str(item.disconnect_label ?? item.disconnectLabel) }
      : {}),
    ...(str(item.disconnect_confirm ?? item.disconnectConfirm)
      ? { disconnectConfirm: str(item.disconnect_confirm ?? item.disconnectConfirm) }
      : {}),
    ...(typeof splitSignOut === 'boolean' ? { splitSignOut } : {}),
    ...(connectionsUrl ? { connectionsUrl } : {}),
    ...(links !== undefined ? { links } : {}),
    ...(str(item.completion) ? { completion: str(item.completion) } : {})
  }
}

function mapProviderOAuthPollResult(res: JsonRecord, fallbackSessionId = ''): HermesProviderOAuthPollResult {
  const errorMessage = res.error_message ?? res.errorMessage
  const expiresAt = res.expires_at ?? res.expiresAt
  const accountEmail = res.account_email ?? res.accountEmail
  const rawHandoffStatus = res.handoff_status ?? res.handoffStatus
  const retryAfter = res.retry_after ?? res.retryAfter
  return {
    sessionId: str(res.session_id ?? res.sessionId) || fallbackSessionId,
    status: str(res.status) || 'pending',
    ...(errorMessage !== undefined ? { errorMessage: typeof errorMessage === 'string' ? errorMessage : null } : {}),
    ...(expiresAt !== undefined ? { expiresAt: typeof expiresAt === 'number' ? expiresAt : null } : {}),
    ...(res.reason !== undefined ? { reason: typeof res.reason === 'string' ? res.reason : null } : {}),
    ...(accountEmail !== undefined ? { accountEmail: typeof accountEmail === 'string' ? accountEmail : null } : {}),
    ...(res.model !== undefined ? { model: typeof res.model === 'string' ? res.model : null } : {}),
    ...(res.handoff !== undefined ? { handoff: typeof res.handoff === 'string' ? res.handoff : null } : {}),
    ...(rawHandoffStatus !== undefined
      ? {
          handoffStatus:
            rawHandoffStatus && typeof rawHandoffStatus === 'object' && !Array.isArray(rawHandoffStatus)
              ? obj(rawHandoffStatus)
              : null
        }
      : {}),
    ...(res.retryable !== undefined ? { retryable: typeof res.retryable === 'boolean' ? res.retryable : null } : {}),
    ...(retryAfter !== undefined ? { retryAfter: typeof retryAfter === 'number' ? retryAfter : null } : {})
  }
}

function mapNousHandoffStatus(res: JsonRecord): HermesNousHandoffResult {
  const rawState = str(res.state).trim()
  const rawStatus = str(res.status).trim()
  const state = rawState || rawStatus || 'idle'
  const rawUpdatedAt = res.updated_at !== undefined ? res.updated_at : res.updatedAt
  const rawAccountEmail = res.account_email !== undefined ? res.account_email : res.accountEmail
  const rawConnectorsKind = res.connectors_kind !== undefined ? res.connectors_kind : res.connectorsKind
  const movedToolkits = arr(res.moved_toolkits ?? res.movedToolkits).filter((v): v is string => typeof v === 'string')
  const droppedToolkits = arr(res.dropped_toolkits ?? res.droppedToolkits).filter((v): v is string => typeof v === 'string')
  const probablyMoved = Boolean(res.probably_moved ?? res.probablyMoved)
  const rawRetryAfter = res.retry_after !== undefined ? res.retry_after : res.retryAfter
  const lines = arr(res.lines).filter((v): v is string => typeof v === 'string')
  const compatStatus = rawStatus || (state !== 'idle' ? state : undefined)
  const compatHandoff = res.handoff !== undefined
    ? (typeof res.handoff === 'string' ? res.handoff : null)
    : (lines.length > 0 ? lines.join(' ') : undefined)
  return {
    state,
    ...(rawUpdatedAt !== undefined ? { updatedAt: typeof rawUpdatedAt === 'string' ? rawUpdatedAt : null } : {}),
    ...(rawAccountEmail !== undefined ? { accountEmail: typeof rawAccountEmail === 'string' ? rawAccountEmail : null } : {}),
    ...(rawConnectorsKind !== undefined ? { connectorsKind: typeof rawConnectorsKind === 'string' ? rawConnectorsKind : null } : {}),
    movedToolkits,
    droppedToolkits,
    probablyMoved,
    ...(res.error !== undefined ? { error: typeof res.error === 'string' ? res.error : null } : {}),
    ...(rawRetryAfter !== undefined
      ? { retryAfter: typeof rawRetryAfter === 'number' && Number.isFinite(rawRetryAfter) ? rawRetryAfter : null }
      : {}),
    lines,
    ...(compatStatus ? { status: compatStatus } : {}),
    ...(compatHandoff !== undefined ? { handoff: compatHandoff } : {})
  }
}

function mapEnvKeyItem(key: string, item: JsonRecord, configured: boolean): HermesEnvKeyItem {
  const label = str(item.label).trim()
  const provider = str(item.provider).trim()
  const providerLabel = str(item.provider_label ?? item.providerLabel).trim()
  const description = str(item.description).trim()
  const category = str(item.category).trim()
  const redactedValue = str(item.redacted_value ?? item.redactedValue).trim()
  const rawChannelManaged = item.channel_managed ?? item.channelManaged
  const channelManaged = typeof rawChannelManaged === 'boolean' ? rawChannelManaged : undefined
  const custom = typeof item.custom === 'boolean' ? item.custom : undefined
  // Never copy or return raw `value` / secret fields.
  return {
    key,
    ...(label ? { label } : {}),
    ...(provider ? { provider } : {}),
    ...(providerLabel ? { providerLabel } : {}),
    ...(description ? { description } : {}),
    ...(category ? { category } : {}),
    ...(redactedValue ? { redactedValue } : {}),
    ...(channelManaged !== undefined ? { channelManaged } : {}),
    ...(custom !== undefined ? { custom } : {}),
    configured
  }
}

function mapMoaModelSlot(raw: unknown): HermesMoaModelSlot {
  const s = obj(raw)
  const provider = str(s.provider).trim()
  const model = str(s.model).trim()
  const reasoningEffort = str(s.reasoning_effort ?? s.reasoningEffort).trim()
  const enabled = typeof s.enabled === 'boolean' ? s.enabled : true
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    enabled
  }
}

function mapMoaPreset(raw: unknown): HermesMoaPreset {
  const p = obj(raw)
  const refTemp = finiteNumber(p.reference_temperature ?? p.referenceTemperature)
  const aggTemp = finiteNumber(p.aggregator_temperature ?? p.aggregatorTemperature)
  const rawTimeout = p.reference_timeout !== undefined ? p.reference_timeout : p.referenceTimeout
  const referenceTimeout = rawTimeout === null ? null : finiteNumber(rawTimeout)
  const rawPolicy = p.degraded_reference_policy ?? p.degradedReferencePolicy
  const degradedReferencePolicy = rawPolicy === 'loud' || rawPolicy === 'silent' ? rawPolicy : undefined
  const fanout = str(p.fanout).trim()
  return {
    referenceModels: arr(p.reference_models ?? p.referenceModels).map(mapMoaModelSlot),
    aggregator: mapMoaModelSlot(p.aggregator),
    ...(refTemp !== undefined ? { referenceTemperature: refTemp } : {}),
    ...(aggTemp !== undefined ? { aggregatorTemperature: aggTemp } : {}),
    ...(referenceTimeout !== undefined ? { referenceTimeout } : {}),
    ...(degradedReferencePolicy !== undefined ? { degradedReferencePolicy } : {}),
    ...(fanout ? { fanout } : {}),
    enabled: Boolean(p.enabled)
  }
}

function mapMoaConfig(raw: unknown): HermesMoaConfig {
  const c = obj(raw)
  const presets = Object.create(null) as Record<string, HermesMoaPreset>
  const rawPresets = obj(c.presets)
  for (const [key, val] of Object.entries(rawPresets)) {
    if (!isSafeRecordKey(key)) continue
    const trimmed = key.trim()
    if (!isSafeRecordKey(trimmed)) continue
    presets[trimmed] = mapMoaPreset(val)
  }
  return {
    defaultPreset: str(c.default_preset ?? c.defaultPreset),
    activePreset: str(c.active_preset ?? c.activePreset),
    presets,
    ...mapMoaPreset(c)
  }
}

function serializeMoaModelSlot(slot: HermesMoaModelSlot): JsonRecord {
  return {
    ...(slot.provider !== undefined ? { provider: slot.provider } : {}),
    ...(slot.model !== undefined ? { model: slot.model } : {}),
    ...(slot.reasoningEffort !== undefined ? { reasoning_effort: slot.reasoningEffort } : {}),
    enabled: slot.enabled !== false
  }
}

function serializeMoaPreset(preset: HermesMoaPreset): JsonRecord {
  return {
    reference_models: preset.referenceModels.map(serializeMoaModelSlot),
    aggregator: serializeMoaModelSlot(preset.aggregator),
    ...(preset.referenceTemperature !== undefined ? { reference_temperature: preset.referenceTemperature } : {}),
    ...(preset.aggregatorTemperature !== undefined ? { aggregator_temperature: preset.aggregatorTemperature } : {}),
    ...(preset.referenceTimeout !== undefined ? { reference_timeout: preset.referenceTimeout } : {}),
    ...(preset.degradedReferencePolicy !== undefined
      ? { degraded_reference_policy: preset.degradedReferencePolicy }
      : {}),
    ...(preset.fanout !== undefined ? { fanout: preset.fanout } : {}),
    enabled: preset.enabled
  }
}

export async function handleProvidersAdminRpc(
  ctx: DashboardAdminContext,
  req: ProvidersAdminReq,
  profile: string,
  pq: string
): Promise<unknown> {
  const id = req.accountId
  switch (req.op) {
    case 'listProviderEnv': {
      const data = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/env?${pq}`)
      )
      const rawVars = arr(data.vars ?? data.env ?? data.items ?? data.keys)
      const list = rawVars.length
        ? rawVars.map(raw => {
            const item = obj(raw)
            const configured = Boolean(item.configured ?? item.is_set ?? item.set ?? item.has_value)
            return mapEnvKeyItem(str(item.key || item.name), item, configured)
          })
        : Object.entries(obj(data.values ?? data)).flatMap(([key, val]) => {
            if (!/^[A-Z0-9_]+$/.test(key)) return []
            if (typeof val === 'boolean') return [{ key, configured: val }]
            const item = obj(val)
            const configured = Boolean(item.configured ?? item.is_set ?? item.set ?? item.has_value)
            return [mapEnvKeyItem(key, item, configured)]
          })
      // Never return any raw secret value field.
      return list.filter(item => item.key) satisfies HermesEnvKeyItem[]
    }
    case 'setProviderEnv': {
      const key = str(req.key).trim()
      if (!/^[A-Z0-9_]{1,128}$/.test(key)) throw new DashboardError('环境变量名无效（仅支持大写字母、数字和下划线）')
      if (typeof req.value !== 'string' || !req.value.trim()) throw new DashboardError('请输入有效的凭据或配置值')
      const saved = await credentialWrite(ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/env?${pq}`, 'PUT', {
          key,
          value: req.value.trim(),
          profile,
          provider_setup: true
        })
      ))
      invalidateDashboardModelCatalogs(id)
      return saved
    }
    case 'deleteProviderEnv': {
      const key = str(req.key).trim()
      if (!/^[A-Z0-9_]{1,128}$/.test(key)) throw new DashboardError('环境变量名无效')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/env?${pq}`, 'DELETE', { key, profile })
      )
      assertProviderWriteOk(res, '删除环境变量失败')
      invalidateDashboardModelCatalogs(id)
      return res
    }
    case 'listCredentialPools': {
      const data = await ctx.onDashboard(id, (base, token) => dashboardGet(base, token, `/api/credentials/pool?${pq}`))
      if (!Array.isArray(data.providers)) throw new DashboardError('网关未返回有效的凭据池列表')
      return data.providers.map(raw => {
        const pool = obj(raw)
        return {
          provider: str(pool.provider),
          entries: arr(pool.entries)
            .map((rawEntry, rawIdx) => {
              const entry = obj(rawEntry)
              const index = typeof entry.index === 'number' && Number.isSafeInteger(entry.index) && entry.index >= 1
                ? entry.index
                : rawIdx + 1
              return { entry, index }
            })
            .filter(({ entry }) => Boolean(str(entry.id)))
            .map(({ entry, index }) => ({
              index,
              id: str(entry.id),
              label: str(entry.label),
              authType: str(entry.auth_type),
              requestCount: typeof entry.request_count === 'number' && Number.isSafeInteger(entry.request_count) &&
                entry.request_count >= 0 ? entry.request_count : undefined
            }))
        }
      }).filter(pool => pool.provider && pool.entries.length) satisfies HermesCredentialPool[]
    }
    case 'addPoolCredential': {
      const provider = str(req.provider).trim().toLowerCase()
      const apiKey = str(req.apiKey).trim()
      const label = str(req.label).trim()
      if (!/^[a-z0-9][a-z0-9_.:-]{0,127}$/.test(provider)) throw new DashboardError('供应商 ID 无效')
      if (!apiKey || apiKey.length > 8192 || /[\r\n\u0000]/.test(apiKey)) throw new DashboardError('请输入有效的 API Key')
      if (label.length > 120 || /[\r\n\u0000]/.test(label)) throw new DashboardError('凭据备注无效')
      const saved = await ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/credentials/pool?${pq}`, 'POST', {
          provider, api_key: apiKey, ...(label ? { label } : {})
        })
      )
      if (saved.ok !== true || saved.provider !== provider) throw new DashboardError('网关未确认新增凭据，请刷新凭据池')
      invalidateDashboardModelCatalogs(id)
      return { ok: true }
    }
    case 'listCustomEndpoints': {
      const data = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/providers/custom-endpoints?${pq}`)
      )
      return arr(data.endpoints ?? data.items).map(raw => {
        const item = obj(raw)
        const rawContextLength = item.context_length !== undefined ? item.context_length : item.contextLength
        const contextLength = rawContextLength === null
          ? null
          : finiteNumber(rawContextLength)
        const rawDiscoverModels = item.discover_models ?? item.discoverModels
        const models = Array.isArray(item.models)
          ? item.models.filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
          : undefined
        const rawPreview = item.api_key_preview !== undefined ? item.api_key_preview : item.apiKeyPreview
        const apiKeyPreview = rawPreview === null
          ? null
          : (typeof rawPreview === 'string' && rawPreview.trim() ? rawPreview.trim() : undefined)
        const source = str(item.source).trim()
        return {
          id: str(item.id) || str(item.name),
          name: str(item.name) || str(item.id),
          baseUrl: str(item.base_url || item.baseUrl),
          model: str(item.model),
          ...(models !== undefined ? { models } : {}),
          apiMode: str(item.api_mode || item.apiMode) || undefined,
          ...(contextLength !== undefined ? { contextLength } : {}),
          ...(typeof rawDiscoverModels === 'boolean' ? { discoverModels: rawDiscoverModels } : {}),
          active: item.is_current === true || item.active === true || item.is_default === true,
          hasApiKey: Boolean(item.has_api_key ?? item.api_key_set ?? item.configured),
          ...(apiKeyPreview !== undefined ? { apiKeyPreview } : {}),
          ...(source ? { source } : {})
        } satisfies HermesCustomEndpoint
      }).filter(item => item.name)
    }
    case 'saveCustomEndpoint': {
      const name = str(req.endpoint?.name).trim()
      const baseUrl = str(req.endpoint?.baseUrl).trim()
      const model = str(req.endpoint?.model).trim()
      if (!name || !baseUrl || !model) throw new DashboardError('请填写端点名称、Base URL 和模型 ID')
      const href = checkHttpEndpoint(baseUrl)
      const clearApiKey = req.endpoint.clearApiKey === true
      const apiKey = clearApiKey ? '' : str(req.endpoint.apiKey).trim()
      if (req.endpoint.id && !apiKey && !clearApiKey) {
        const available = await ctx.onDashboard(id, (base, token) => dashboardGet(base, token, `/api/providers/custom-endpoints?${pq}`))
        const existing = arr(available.endpoints ?? available.items).map(obj).find(item => (str(item.id) || str(item.name)) === req.endpoint.id)
        if (!existing) {
          throw new DashboardError('未找到该自定义端点，请刷新后重试', 404)
        }
        const hasKey = Boolean(existing.has_api_key ?? existing.api_key_set ?? existing.configured)
        if (hasKey) {
          let existingHref: string | undefined
          try {
            existingHref = checkHttpEndpoint(str(existing.base_url || existing.baseUrl))
          } catch {
            existingHref = undefined
          }
          if (existingHref !== href) {
            throw new DashboardError('更改端点地址需要重新填写凭据')
          }
        }
      }
      let contextLengthPayload: { context_length: number | null } | Record<string, never> = {}
      if (req.endpoint.contextLength !== undefined) {
        if (req.endpoint.contextLength === null) {
          contextLengthPayload = { context_length: null }
        } else if (
          typeof req.endpoint.contextLength === 'number' &&
          Number.isSafeInteger(req.endpoint.contextLength) &&
          req.endpoint.contextLength > 0
        ) {
          contextLengthPayload = { context_length: req.endpoint.contextLength }
        } else {
          throw new DashboardError('上下文长度须为正整数或留空清除')
        }
      }
      const models = Array.isArray(req.endpoint.models)
        ? req.endpoint.models.map(m => str(m).trim()).filter(Boolean)
        : undefined
      const res = await credentialWrite(ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/providers/custom-endpoints?${pq}`, 'POST', {
          ...(req.endpoint.id ? { id: req.endpoint.id } : {}),
          name,
          base_url: baseUrl,
          model,
          ...(clearApiKey ? { api_key: '' } : apiKey ? { api_key: apiKey } : {}),
          ...(req.endpoint.apiMode !== undefined ? { api_mode: req.endpoint.apiMode } : {}),
          ...contextLengthPayload,
          ...(typeof req.endpoint.discoverModels === 'boolean' ? { discover_models: req.endpoint.discoverModels } : {}),
          ...(models !== undefined ? { models } : {}),
          make_default: req.endpoint.makeDefault === true
        })
      ))
      invalidateDashboardModelCatalogs(id)
      return res
    }
    case 'activateCustomEndpoint': {
      const endpointId = assertCustomEndpointId(req.endpointId)
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/providers/custom-endpoints/${encodeURIComponent(endpointId)}/activate?${pq}`, 'POST', {})
      )
      assertProviderWriteOk(res, '激活自定义端点失败')
      invalidateDashboardModelCatalogs(id)
      return res
    }
    case 'deleteCustomEndpoint': {
      const endpointId = assertCustomEndpointId(req.endpointId)
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/providers/custom-endpoints/${encodeURIComponent(endpointId)}?${pq}`, 'DELETE')
      )
      assertProviderWriteOk(res, '删除自定义端点失败')
      invalidateDashboardModelCatalogs(id)
      return res
    }
    case 'getAnalytics': {
      const days = [7, 30, 90].includes(Number(req.days)) ? Number(req.days) : 30
      const query = new URLSearchParams({ days: String(days), profile })
      const [usage, models] = await Promise.all([
        ctx.onDashboard(id, (base, token) => dashboardGet(base, token, `/api/analytics/usage?${query}`)),
        ctx.onDashboard(id, (base, token) => dashboardGet(base, token, `/api/analytics/models?${query}`)).catch((): JsonRecord => ({}))
      ])
      const totals = obj(usage.totals ?? usage.summary ?? usage)
      const modelList = [models.models, usage.by_model, usage.models].find(Array.isArray)
      if (!Object.keys(totals).length) throw new DashboardError('网关返回的用量数据格式无效', 502)
      const toolCalls = (() => {
        if (totals.tool_calls !== undefined && totals.tool_calls !== null) return num(totals.tool_calls)
        if (totals.total_tool_calls !== undefined && totals.total_tool_calls !== null) return num(totals.total_tool_calls)
        if (Array.isArray(models.models) && models.models.length > 0) {
          const sumFromModels = models.models.reduce((sum, raw) => sum + num(obj(raw).tool_calls), 0)
          if (sumFromModels > 0) return sumFromModels
        }
        if (usage.tools && typeof usage.tools === 'object') {
          if (Array.isArray(usage.tools)) {
            return usage.tools.reduce<number>((sum, raw) => sum + num(obj(raw).count ?? obj(raw).calls ?? obj(raw).tool_calls), 0)
          }
          return Object.values(obj(usage.tools)).reduce<number>((sum, val) => sum + num(val), 0)
        }
        return 0
      })()
      return {
        periodDays: days,
        totals: {
          inputTokens: num(totals.total_input ?? totals.input_tokens ?? totals.prompt_tokens),
          outputTokens: num(totals.total_output ?? totals.output_tokens ?? totals.completion_tokens),
          cacheReadTokens: num(totals.total_cache_read ?? totals.cache_read_tokens),
          reasoningTokens: num(totals.total_reasoning ?? totals.reasoning_tokens),
          ...analyticsCost(totals.total_actual_cost ?? totals.actual_cost, totals.total_estimated_cost ?? totals.estimated_cost, totals.cost),
          apiCalls: num(totals.total_api_calls ?? totals.api_calls),
          toolCalls,
          sessions: num(totals.total_sessions ?? totals.sessions ?? obj(models.totals).total_sessions ?? obj(models.totals).sessions)
        },
        ...(!modelList && { modelBreakdownUnavailable: true as const }),
        models: (modelList ?? []).map(raw => {
          const item = obj(raw)
          return {
            model: str(item.model) || 'unknown',
            provider: str(item.billing_provider || item.provider) || undefined,
            inputTokens: num(item.input_tokens),
            outputTokens: num(item.output_tokens),
            ...analyticsCost(item.actual_cost, item.estimated_cost),
            apiCalls: num(item.api_calls),
            sessions: num(item.sessions)
          }
        }),
        ...(Array.isArray(usage.daily) && {
          daily: usage.daily.flatMap(raw => {
            const item = obj(raw)
            const date = str(item.day)
            if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return []
            return [{ date, inputTokens: num(item.input_tokens), outputTokens: num(item.output_tokens),
              apiCalls: finiteNumber(item.api_calls) }]
          })
        })
      } satisfies HermesAnalyticsOverview
    }
    case 'listModelAliases': {
      const cfg = await ctx.onDashboard(id, (base, token) => dashboardGet(base, token, `/api/config?${pq}`))
      return extractModelAliases(cfg)
    }
    case 'saveModelAlias': {
      const aliasName = str(req.alias.alias).trim()
      const model = str(req.alias.model).trim()
      if (!aliasName || aliasName.length > 64 || /\s/.test(aliasName) || !isSafeRecordKey(aliasName)) {
        throw new DashboardError('请输入不含空白的有效别名（1-64 个字符）')
      }
      if (!model) throw new DashboardError('请输入别名对应的模型 ID')
      const provider = str(req.alias.provider).trim()
      const baseUrl = str(req.alias.baseUrl).trim() ? checkHttpEndpoint(str(req.alias.baseUrl).trim()) : ''
      const apiKey = str(req.alias.apiKey).trim()
      const keyEnv = str(req.alias.keyEnv).trim()
      if (keyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv)) {
        throw new DashboardError('环境变量名仅支持字母、数字和下划线，且不能以数字开头')
      }
      const entry: JsonRecord = {
        model,
        ...(provider ? { provider } : {}),
        ...(baseUrl ? { base_url: baseUrl } : {}),
        ...(apiKey ? { api_key: apiKey } : {}),
        ...(keyEnv ? { key_env: keyEnv } : {})
      }
      const modelAliases = Object.assign(Object.create(null) as Record<string, JsonRecord>, { [aliasName]: entry })
      return runSerializedProfileConfigWrite(id, async ({ assertBinding }) => {
        assertBinding()
        await ctx.writeProfile(id, '/api/config', 'PUT', { config: { model_aliases: modelAliases } })
        invalidateDashboardModelCatalogs(id)
        assertBinding()
        const verified = await ctx.onDashboard(id, (base, token) => dashboardGet(base, token, `/api/config?${pq}`))
        assertBinding()
        const aliases = extractModelAliases(verified)
        const saved = aliases.find(item => item.source === 'model_aliases' && item.alias === aliasName && item.model === model)
        if (!saved) throw new DashboardError('网关未确认保存的模型别名')
        return { ok: true, aliases }
      })
    }
    case 'updateModelAlias': {
      const aliasName = str(req.alias.alias).trim()
      const model = str(req.alias.model).trim()
      if (!aliasName || aliasName.length > 64 || /\s/.test(aliasName) || !isSafeRecordKey(aliasName)) {
        throw new DashboardError('请输入不含空白的有效别名（1-64 个字符）')
      }
      if (!model) throw new DashboardError('请输入别名对应的模型 ID')
      const provider = str(req.alias.provider).trim()
      const rawBaseUrl = str(req.alias.baseUrl).trim()
      const baseUrl = rawBaseUrl ? checkHttpEndpoint(rawBaseUrl) : ''
      const apiKey = req.alias.clearApiKey === true ? '' : str(req.alias.apiKey).trim()
      const keyEnv = str(req.alias.keyEnv).trim()
      if (keyEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(keyEnv)) {
        throw new DashboardError('环境变量名仅支持字母、数字和下划线，且不能以数字开头')
      }
      return runSerializedProfileConfigWrite(id, async ({ assertBinding }) => {
        const rawYaml = await readRawConfigYaml(ctx, id, pq, assertBinding)
        const nextYaml = upsertModelAliasInRawYaml(rawYaml, {
          alias: aliasName,
          previousAlias: str(req.alias.previousAlias).trim() || undefined,
          source: req.alias.source,
          model,
          provider: provider || undefined,
          baseUrl: baseUrl || undefined,
          apiKey: apiKey || undefined,
          keyEnv: keyEnv || undefined,
          clearApiKey: req.alias.clearApiKey === true
        })
        await writeRawConfigYaml(ctx, id, pq, profile, nextYaml, '网关未保存模型别名', assertBinding, apiKey)
        invalidateDashboardModelCatalogs(id)
        assertBinding()
        const verified = await ctx.onDashboard(id, (base, token) => dashboardGet(base, token, `/api/config?${pq}`))
        assertBinding()
        const aliases = extractModelAliases(verified)
        const match = aliases.find(item => item.source === 'model_aliases' && item.alias === aliasName && item.model === model)
        if (!match) throw new DashboardError('网关未确认更新后的模型别名')
        return { ok: true, aliases }
      })
    }
    case 'deleteModelAlias': {
      const aliasName = str(req.alias).trim()
      if (!aliasName || aliasName.length > 64 || /\s/.test(aliasName) || !isSafeRecordKey(aliasName)) {
        throw new DashboardError('模型别名无效')
      }
      return runSerializedProfileConfigWrite(id, async ({ assertBinding }) => {
        const rawYaml = await readRawConfigYaml(ctx, id, pq, assertBinding)
        const { yaml: nextYaml, removed } = deleteModelAliasFromRawYaml(rawYaml, aliasName, req.source)
        if (!removed) {
          throw new DashboardError('未在网关配置文件中找到该模型别名，请刷新后重试', 404)
        }
        await writeRawConfigYaml(ctx, id, pq, profile, nextYaml, '网关未删除模型别名', assertBinding)
        invalidateDashboardModelCatalogs(id)
        assertBinding()
        const verified = await ctx.onDashboard(id, (base, token) => dashboardGet(base, token, `/api/config?${pq}`))
        assertBinding()
        const aliases = extractModelAliases(verified)
        const stillPresent = aliases.some(item => item.alias === aliasName && (!req.source || item.source === req.source))
        if (stillPresent) throw new DashboardError('网关未确认删除该模型别名')
        return { ok: true, aliases }
      })
    }
    case 'listAuxiliaryModels': {
      const data = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/model/auxiliary?${pq}`)
      )
      if (!Array.isArray(data.tasks)) throw new DashboardError('Hermes 返回的辅助模型格式无效')
      return data.tasks
        .map(obj)
        .filter(row => str(row.task))
        .map((row): HermesAuxiliaryModel => {
          const rawEffort = row.reasoning_effort !== undefined ? row.reasoning_effort : row.reasoningEffort
          const reasoningEffort = typeof rawEffort === 'string' && rawEffort.trim()
            ? rawEffort.trim()
            : rawEffort === null
              ? null
              : undefined
          const baseUrl = str(row.base_url ?? row.baseUrl).trim()
          const hint = str(row.hint).trim()
          const plugin = str(row.plugin).trim()
          const rawInherit = row.inherit_from !== undefined ? row.inherit_from : row.inheritFrom
          const inheritFrom = typeof rawInherit === 'string' && rawInherit.trim()
            ? rawInherit.trim()
            : rawInherit === null
              ? null
              : undefined
          const localEndpoint = row.local_endpoint ?? row.localEndpoint
          return {
            task: str(row.task),
            ...(str(row.label) ? { label: str(row.label) } : {}),
            provider: str(row.provider),
            model: str(row.model),
            ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
            ...(baseUrl ? { baseUrl } : {}),
            ...(typeof localEndpoint === 'boolean' ? { localEndpoint } : {}),
            ...(hint ? { hint } : {}),
            ...(plugin ? { plugin } : {}),
            ...(inheritFrom !== undefined ? { inheritFrom } : {})
          }
        })
    }
    case 'setAuxiliaryModel': {
      const task = str(req.task).trim()
      const provider = str(req.provider).trim()
      const model = str(req.model).trim()
      if (!task || task === '__reset__' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(task)) {
        throw new DashboardError('辅助模型任务无效')
      }
      if (!isModelToken(provider) || (!isModelToken(model) && !(provider === 'auto' && model === ''))) {
        throw new DashboardError('模型或提供商无效')
      }
      let reasoningPayload: { reasoning_effort: string | null } | Record<string, never> = {}
      if (req.reasoningEffort !== undefined) {
        if (req.reasoningEffort === null) {
          reasoningPayload = { reasoning_effort: null }
        } else {
          const effort = str(req.reasoningEffort).trim().toLowerCase()
          if (!isHermesReasoningEffort(effort)) {
            throw new DashboardError('推理强度值无效')
          }
          reasoningPayload = { reasoning_effort: effort }
        }
      }
      const result = await ctx.writeProfile(id, '/api/model/set', 'POST', {
        scope: 'auxiliary',
        task,
        provider,
        model,
        ...reasoningPayload,
        ...(req.confirmed === true ? { confirm_expensive_model: true } : {})
      })
      if (result.confirm_required === true) {
        return {
          applied: false,
          warning: sanitizeErrorDetail(str(result.confirm_message)).slice(0, 2000) || '网关要求确认模型变更。'
        } satisfies HermesProfileModelSave
      }
      if (result.ok !== true) {
        throw new DashboardError(sanitizeErrorDetail(str(result.detail || result.message || result.error)) || '网关未保存辅助模型设置')
      }
      return {
        applied: true,
        provider: typeof result.provider === 'string' ? result.provider : provider,
        model: typeof result.model === 'string' ? result.model : model
      } satisfies HermesProfileModelSave
    }
    case 'getFallbackProviders': {
      const cfg = await ctx.onDashboard(id, (base, token) => dashboardGet(base, token, `/api/config?${pq}`))
      return extractFallbackProviders(cfg)
    }
    case 'saveFallbackProviders': {
      const entries: HermesFallbackProviderEntry[] = []
      for (const raw of req.entries ?? []) {
        const provider = str(raw?.provider).trim()
        const model = str(raw?.model).trim()
        if (!isModelToken(provider) || !isModelToken(model)) {
          throw new DashboardError('回退链条目需要有效的供应商与模型 ID')
        }
        entries.push({ provider, model })
      }
      return runSerializedProfileConfigWrite(id, async ({ assertBinding }) => {
        assertBinding()
        const saved = await ctx.writeProfile(id, '/api/config', 'PUT', {
          config: { fallback_providers: entries }
        })
        assertBinding()
        assertProviderWriteOk(saved, '网关未保存回退模型链')
        const verified = await ctx.onDashboard(id, (base, token) => {
          assertBinding()
          return dashboardGet(base, token, `/api/config?${pq}`)
        })
        assertBinding()
        const confirmed = extractFallbackProviders(verified)
        return { ok: sameFallbackChain(entries, confirmed), entries: confirmed }
      })
    }
    case 'validateCustomEndpoint': {
      const baseUrl = str(req.endpoint?.baseUrl).trim()
      if (!baseUrl) throw new DashboardError('请先填写端点 Base URL')
      checkHttpEndpoint(baseUrl)
      const name = str(req.endpoint?.name).trim() || 'custom'
      const model = str(req.endpoint?.model).trim()
      const apiKey = str(req.endpoint?.apiKey).trim()
      const apiMode = req.endpoint?.apiMode
      let res: JsonRecord
      try {
        res = await ctx.onDashboard(id, (base, token) =>
          dashboardRequestDetail(base, token, `/api/providers/custom-endpoints/validate?${pq}`, 'POST', {
            name,
            base_url: baseUrl,
            model,
            ...(apiKey ? { api_key: apiKey } : {}),
            ...(apiMode !== undefined ? { api_mode: apiMode } : {})
          })
        )
      } catch (error) {
        scrubSecretFromError(error, apiKey)
      }
      const resolvedBaseUrl = safeExternalHttpUrl(res.resolved_base_url ?? res.resolvedBaseUrl)
      const models = arr(res.models).filter((m): m is string => typeof m === 'string')
      const rawDetails = res.model_details ?? res.modelDetails
      const modelDetails: HermesCustomEndpointModelDetail[] | undefined = Array.isArray(rawDetails)
        ? rawDetails
            .map((raw): HermesCustomEndpointModelDetail | undefined => {
              const d = obj(raw)
              const mid = str(d.id).trim()
              if (!mid) return undefined
              const canonical = d.canonical_model ?? d.canonicalModel
              const effort = d.reasoning_effort ?? d.reasoningEffort
              return {
                id: mid,
                ...(canonical !== undefined ? { canonicalModel: typeof canonical === 'string' ? canonical : null } : {}),
                ...(effort !== undefined ? { reasoningEffort: typeof effort === 'string' ? effort : null } : {})
              }
            })
            .filter((d): d is HermesCustomEndpointModelDetail => Boolean(d))
        : undefined
      const transportChecked = str(res.transport_checked ?? res.transportChecked).trim()
      return {
        ok: Boolean(res.ok),
        reachable: Boolean(res.reachable),
        message: scrubSecretText(str(res.message), apiKey),
        models,
        ...(modelDetails !== undefined ? { modelDetails } : {}),
        ...(transportChecked ? { transportChecked } : {}),
        ...(resolvedBaseUrl ? { resolvedBaseUrl } : {})
      } satisfies HermesCustomEndpointValidateResult
    }
    case 'validateProviderCredential': {
      const key = str(req.key).trim()
      if (!/^[A-Z0-9_]{1,128}$/.test(key)) throw new DashboardError('环境变量名无效（仅支持大写字母、数字和下划线）')
      const value = str(req.value).trim()
      if (!value) throw new DashboardError('请输入有效的凭据或地址')
      const apiKey = typeof req.apiKey === 'string' ? req.apiKey.trim() : undefined
      let res: JsonRecord
      try {
        res = await ctx.onDashboard(id, (base, token) =>
          dashboardRequestDetail(base, token, `/api/providers/validate?${pq}`, 'POST', {
            key,
            value,
            api_key: apiKey ?? '',
            profile
          })
        )
      } catch (error) {
        scrubSecretFromError(error, value, apiKey)
      }
      const resolvedBaseUrl = safeExternalHttpUrl(res.resolved_base_url ?? res.resolvedBaseUrl)
      const models = arr(res.models).filter((m): m is string => typeof m === 'string')
      const message = scrubSecretText(str(res.message), value, apiKey)
      return {
        ok: Boolean(res.ok),
        reachable: Boolean(res.reachable),
        message,
        models,
        ...(resolvedBaseUrl ? { resolvedBaseUrl } : {})
      } satisfies HermesProviderValidateResult
    }
    case 'deletePoolCredential': {
      const provider = str(req.provider).trim().toLowerCase()
      if (!/^[a-z0-9][a-z0-9_.:-]{0,127}$/.test(provider)) throw new DashboardError('供应商 ID 无效')
      if (!Number.isSafeInteger(req.index) || req.index < 1) throw new DashboardError('凭据索引无效')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/credentials/pool/${encodeURIComponent(provider)}/${req.index}?${pq}`, 'DELETE')
      )
      assertProviderWriteOk(res, '删除凭据池条目失败')
      invalidateDashboardModelCatalogs(id)
      return {
        ok: true,
        provider: str(res.provider) || provider,
        count: count(res.count) ?? 0,
        cleaned: arr(res.cleaned).filter((v): v is string => typeof v === 'string'),
        hints: arr(res.hints).filter((v): v is string => typeof v === 'string')
      } satisfies HermesPoolDeleteResult
    }
    case 'listProviderOAuth': {
      const raw = await ctx.onDashboard(id, (base, token) =>
        dashboardGetJson(base, token, `/api/providers/oauth?${pq}`)
      )
      const rows = Array.isArray(raw) ? raw : arr(obj(raw).providers ?? obj(raw).items ?? obj(raw).data)
      return rows.map(mapProviderOAuthItem).filter((item): item is HermesProviderOAuthItem => Boolean(item))
    }
    case 'startProviderOAuth': {
      const providerId = assertSafeSegment(req.providerId, '供应商 ID')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/providers/oauth/${encodeURIComponent(providerId)}/start?${pq}`, 'POST', {
          profile
        })
      )
      const sessionId = str(res.session_id ?? res.sessionId)
      if (!sessionId) throw new DashboardError('网关未返回 OAuth 会话 ID', 502)
      const verificationUrl = safeExternalHttpUrl(res.verification_url ?? res.verificationUrl)
      const authUrl = safeExternalHttpUrl(res.auth_url ?? res.authUrl)
      const userCode = str(res.user_code ?? res.userCode)
      return {
        sessionId,
        flow: str(res.flow) === 'pkce' ? 'pkce' : 'device_code',
        ...(userCode ? { userCode } : {}),
        ...(verificationUrl ? { verificationUrl } : {}),
        ...(authUrl ? { authUrl } : {}),
        expiresIn: num(res.expires_in ?? res.expiresIn),
        pollInterval: num(res.poll_interval ?? res.pollInterval) || 5
      } satisfies HermesProviderOAuthStartResult
    }
    case 'pollProviderOAuth': {
      const providerId = assertSafeSegment(req.providerId, '供应商 ID')
      const sessionId = assertSafeSegment(req.sessionId, 'OAuth 会话 ID')
      const waitSeconds = typeof req.waitSeconds === 'number' && Number.isFinite(req.waitSeconds) ? req.waitSeconds : 0
      const query = new URLSearchParams({
        profile,
        ...(req.waitSeconds !== undefined ? { wait: String(waitSeconds) } : {})
      })
      const timeoutMs = waitSeconds > 0 ? 35_000 : 15_000
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(
          base,
          token,
          `/api/providers/oauth/${encodeURIComponent(providerId)}/poll/${encodeURIComponent(sessionId)}?${query}`,
          'GET',
          undefined,
          undefined,
          timeoutMs
        )
      )
      const mapped = mapProviderOAuthPollResult(res, sessionId)
      if (mapped.status === 'approved') {
        invalidateDashboardModelCatalogs(id)
      }
      return mapped
    }
    case 'submitProviderOAuth': {
      const providerId = assertSafeSegment(req.providerId, '供应商 ID')
      const sessionId = assertSafeSegment(req.sessionId, 'OAuth 会话 ID')
      const code = str(req.code).trim()
      if (!code) throw new DashboardError('请输入有效的授权码或回调链接')
      const oauthSecrets = extractOAuthSecrets(code)
      let res: JsonRecord
      try {
        res = await ctx.onDashboard(id, (base, token) =>
          dashboardRequestDetail(base, token, `/api/providers/oauth/${encodeURIComponent(providerId)}/submit?${pq}`, 'POST', {
            session_id: sessionId,
            code
          })
        )
      } catch (error) {
        scrubSecretFromError(error, ...oauthSecrets)
      }
      const message = scrubSecretText(str(res.message ?? res.detail), ...oauthSecrets)
      const accountEmail = res.account_email ?? res.accountEmail
      const ok = res.ok !== false && res.success !== false
      const status = str(res.status) || (!ok ? 'error' : 'approved')
      if (ok && status !== 'error') {
        invalidateDashboardModelCatalogs(id)
      }
      return {
        ok,
        status,
        ...(message ? { message } : {}),
        ...(accountEmail !== undefined ? { accountEmail: typeof accountEmail === 'string' ? accountEmail : null } : {})
      } satisfies HermesProviderOAuthSubmitResult
    }
    case 'cancelProviderOAuthSession': {
      const sessionId = assertSafeSegment(req.sessionId, 'OAuth 会话 ID')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/providers/oauth/sessions/${encodeURIComponent(sessionId)}?${pq}`, 'DELETE')
      )
      const ok = res.ok !== false
      return {
        ok,
        cancelled: typeof res.cancelled === 'boolean' ? res.cancelled : ok
      }
    }
    case 'disconnectProviderOAuth': {
      const providerId = assertSafeSegment(req.providerId, '供应商 ID')
      const query = new URLSearchParams({
        profile,
        ...(req.mode ? { mode: req.mode } : {}),
        ...(req.sub ? { sub: req.sub } : {})
      })
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/providers/oauth/${encodeURIComponent(providerId)}?${query}`, 'DELETE')
      )
      assertProviderWriteOk(res, '断开供应商 OAuth 授权失败')
      invalidateDashboardModelCatalogs(id)
      const revokeError = res.revoke_error ?? res.revokeError
      const rawConnectionsUrl = res.connections_url ?? res.connectionsUrl
      const connectionsUrl = rawConnectionsUrl === null
        ? null
        : safeExternalHttpUrl(rawConnectionsUrl)
      const rawRemovedSubs = res.removed_subs ?? res.removedSubs
      return {
        ok: true,
        provider: str(res.provider) || providerId,
        ...(str(res.mode) ? { mode: str(res.mode) } : {}),
        ...(typeof res.revoked === 'boolean' ? { revoked: res.revoked } : {}),
        ...(revokeError !== undefined ? { revokeError: typeof revokeError === 'string' ? revokeError : null } : {}),
        ...(connectionsUrl !== undefined ? { connectionsUrl } : {}),
        ...(Array.isArray(rawRemovedSubs)
          ? { removedSubs: rawRemovedSubs.filter((v): v is string => typeof v === 'string') }
          : {})
      } satisfies HermesProviderOAuthDisconnectResult
    }
    case 'pollNousOAuthHandoff': {
      const waitSeconds = typeof req.waitSeconds === 'number' && Number.isFinite(req.waitSeconds) ? req.waitSeconds : 0
      const query = new URLSearchParams({
        profile,
        ...(req.since ? { since: req.since } : {}),
        ...(req.waitSeconds !== undefined ? { wait: String(waitSeconds) } : {})
      })
      const timeoutMs = waitSeconds > 0 ? 35_000 : 15_000
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(
          base,
          token,
          `/api/providers/oauth/nous/handoff?${query}`,
          'GET',
          undefined,
          undefined,
          timeoutMs
        )
      )
      return mapNousHandoffStatus(res)
    }
    case 'getMoaConfig': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/model/moa?${pq}`, 'GET')
      )
      return mapMoaConfig(res.config ?? res)
    }
    case 'saveMoaConfig': {
      const cfg = req.config
      const presets = Object.create(null) as Record<string, JsonRecord>
      for (const [key, preset] of Object.entries(cfg.presets)) {
        if (!isSafeRecordKey(key)) continue
        const trimmed = key.trim()
        if (!isSafeRecordKey(trimmed)) continue
        presets[trimmed] = serializeMoaPreset(preset)
      }
      const body: JsonRecord = {
        default_preset: cfg.defaultPreset,
        active_preset: cfg.activePreset,
        presets,
        ...(cfg.referenceModels !== undefined
          ? { reference_models: cfg.referenceModels.map(serializeMoaModelSlot) }
          : {}),
        ...(cfg.aggregator !== undefined ? { aggregator: serializeMoaModelSlot(cfg.aggregator) } : {}),
        ...(cfg.referenceTemperature !== undefined ? { reference_temperature: cfg.referenceTemperature } : {}),
        ...(cfg.aggregatorTemperature !== undefined ? { aggregator_temperature: cfg.aggregatorTemperature } : {}),
        ...(cfg.referenceTimeout !== undefined ? { reference_timeout: cfg.referenceTimeout } : {}),
        ...(cfg.degradedReferencePolicy !== undefined
          ? { degraded_reference_policy: cfg.degradedReferencePolicy }
          : {}),
        ...(cfg.fanout !== undefined ? { fanout: cfg.fanout } : {}),
        ...(cfg.enabled !== undefined ? { enabled: cfg.enabled } : {})
      }
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(base, token, `/api/model/moa?${pq}`, 'PUT', body)
      )
      assertProviderWriteOk(res, '保存 MoA 配置失败')
      invalidateDashboardModelCatalogs(id)
      return {
        ok: true as const,
        ...mapMoaConfig(res.config ?? res)
      }
    }
  }
}
