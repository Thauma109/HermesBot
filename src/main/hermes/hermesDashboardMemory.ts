import {
  isSafeRecordKey,
  type HermesLearningNodeContent,
  type HermesMemoryOverview,
  type HermesMemoryProviderConfigView,
  type HermesMemoryProviderField,
  type HermesMemoryProviderFieldOption,
  type HermesMemoryProviderSetupInfo,
  type HermesMemoryProviderSetupResult,
  type HermesMemoryProviderSetupStepResult,
  type HermesMemoryProviderValue,
  type HermesProfileDescribeAutoResult,
  type HermesProfileExportResult,
  type HermesProfileImportResult,
  type HermesProfileSoulView,
  type HermesRpcRequest
} from '@shared/ipc'
import {
  arr,
  assertProfileName,
  dashboardGet,
  dashboardRequest,
  dashboardRequestDetail,
  dashboardWorkspaceWrite,
  DashboardError,
  isIncompleteDashboardText,
  num,
  obj,
  safeExternalHttpUrl,
  str,
  type JsonRecord
} from './hermesDashboard'
import { scrubSecretText } from '../secretRedaction'
import type { DashboardAdminContext } from './hermesDashboardAdmin'
import { active, invalidateDashboardModelCatalogs, manualCompressions, withCurrentDashboardLogin } from './hermesDashboardCore'

export type MemoryAdminReq = Extract<
  HermesRpcRequest,
  | { op: 'getMemoryOverview' }
  | { op: 'setMemoryProvider' }
  | { op: 'saveMemoryFile' }
  | { op: 'getLearningNode' }
  | { op: 'saveLearningNode' }
  | { op: 'deleteLearningNode' }
  | { op: 'resetMemory' }
  | { op: 'getProfileSoul' }
  | { op: 'saveProfileSoul' }
  | { op: 'renameProfile' }
  | { op: 'deleteProfile' }
  | { op: 'updateProfileModel' }
  | { op: 'describeProfileAuto' }
  | { op: 'exportProfile' }
  | { op: 'importProfile' }
  | { op: 'getMemoryProviderConfig' }
  | { op: 'saveMemoryProviderConfig' }
  | { op: 'setupMemoryProvider' }
>

const PROFILE_DESCRIBE_TIMEOUT_MS = 65_000
const PROFILE_TRANSFER_TIMEOUT_MS = 60_000
const MEMORY_PROVIDER_SETUP_TIMEOUT_MS = 120_000

const MEMORY_FIELD_KINDS = new Set<HermesMemoryProviderField['kind']>([
  'bool',
  'json',
  'number',
  'secret',
  'select',
  'text'
])

function normalizeMemoryFieldKind(raw: unknown): HermesMemoryProviderField['kind'] {
  if (raw === 'boolean') return 'bool'
  if (raw === 'integer') return 'number'
  return typeof raw === 'string' && MEMORY_FIELD_KINDS.has(raw as HermesMemoryProviderField['kind'])
    ? (raw as HermesMemoryProviderField['kind'])
    : 'text'
}

const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

function normalizeMemoryFieldWhen(raw: unknown): Record<string, string | number | boolean> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out = Object.create(null) as Record<string, string | number | boolean>
  let hasEntry = false
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!isSafeRecordKey(k)) continue
    if (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) {
      out[k.trim()] = v
      hasEntry = true
    }
  }
  return hasEntry ? out : undefined
}

function collectMemoryValueSecrets(value: unknown, secrets: string[], depth = 0): void {
  if (depth > 6 || value === null || value === undefined) return
  if (typeof value === 'string') {
    if (isLikelySecretValue(value)) secrets.push(value)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectMemoryValueSecrets(item, secrets, depth + 1)
    return
  }
  if (typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) {
      collectMemoryValueSecrets(v, secrets, depth + 1)
    }
  }
}

function sanitizeMemoryConfigValues(
  raw: Record<string, HermesMemoryProviderValue>
): { values: JsonRecord; secrets: string[] } {
  const filteredValues = Object.create(null) as JsonRecord
  const secrets: string[] = []
  for (const [key, val] of Object.entries(raw)) {
    if (!isSafeRecordKey(key)) continue
    const trimmedKey = key.trim()
    if (!isSafeRecordKey(trimmedKey)) continue
    if (
      val === null ||
      typeof val === 'string' ||
      typeof val === 'boolean' ||
      (typeof val === 'number' && Number.isFinite(val)) ||
      (typeof val === 'object')
    ) {
      filteredValues[trimmedKey] = val
      collectMemoryValueSecrets(val, secrets)
    }
  }
  return { values: filteredValues, secrets }
}

function normalizeMemoryFieldValue(raw: unknown, kind: HermesMemoryProviderField['kind']): string {
  if (kind === 'secret') return ''
  if (typeof raw === 'string') return raw
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  if (kind === 'json' && raw !== null && raw !== undefined && typeof raw === 'object') {
    try {
      return JSON.stringify(raw)
    } catch {
      return ''
    }
  }
  return ''
}

const BENIGN_MEMORY_TOKENS = new Set(['true', 'false', 'local', 'default', 'auto', 'json', 'text', 'bool', 'select', 'secret', 'number'])

function isLikelySecretValue(value: string): boolean {
  return value.length >= 4 && !BENIGN_MEMORY_TOKENS.has(value.toLowerCase())
}

function scrubSecretsFromError(error: unknown, secrets: string[]): never {
  if (error instanceof DashboardError) {
    const msg = scrubSecretText(error.message, secrets)
    if (msg !== error.message) {
      throw new DashboardError(msg, error.status, error.code)
    }
  }
  throw error
}

function scrubSecretsFromText(raw: string, secrets: string[]): string {
  return scrubSecretText(raw, secrets)
}

function assertMemoryWriteOk(res: JsonRecord, fallbackMessage: string, secrets: string[] = []): void {
  if (res.ok === false || res.success === false) {
    const rawDetail = str(res.detail || res.message || res.error).trim()
    const clean = rawDetail ? scrubSecretsFromText(rawDetail, secrets) : ''
    throw new DashboardError(clean || fallbackMessage)
  }
}

function memoryFilePath(profile: string, target: 'memory' | 'user', profileDir?: string): string {
  const fileName = target === 'memory' ? 'MEMORY.md' : 'USER.md'
  const cleanDir = profileDir?.trim().replace(/[\\/]+$/, '')
  if (cleanDir) {
    const sep = cleanDir.includes('\\') && !cleanDir.includes('/') ? '\\' : '/'
    return `${cleanDir}${sep}memories${sep}${fileName}`
  }
  return profile === 'default'
    ? `~/.hermes/memories/${fileName}`
    : `~/.hermes/profiles/${profile}/memories/${fileName}`
}

async function resolveMemoryProfileContext(
  base: string,
  token: string,
  profile: string,
  pq: string
): Promise<{ profileDir?: string; isSshBackend: boolean }> {
  const ignoreNonAuth = (error: unknown): JsonRecord => {
    if (error instanceof DashboardError && error.status === 401) throw error
    return {}
  }
  const [profilesData, cfgData] = await Promise.all([
    dashboardGet(base, token, '/api/profiles').catch(ignoreNonAuth),
    dashboardGet(base, token, `/api/config?${pq}`).catch(ignoreNonAuth)
  ])
  const match = arr(profilesData.profiles).map(obj).find(row => str(row.name) === profile)
  const profileDir = str(match?.path).trim() || undefined
  const backend = str(obj(cfgData.terminal).backend).trim().toLowerCase()
  return { profileDir, isSshBackend: backend === 'ssh' }
}

async function fetchMemoryFile(
  base: string,
  token: string,
  profile: string,
  target: 'memory' | 'user',
  profileDir?: string
): Promise<string | undefined> {
  const query = new URLSearchParams({ profile, path: memoryFilePath(profile, target, profileDir) })
  try {
    const data = await dashboardGet(base, token, `/api/fs/read-text?${query}`)
    // Keep an incomplete read distinct from a legitimately empty or absent file.
    if (data.binary === true || typeof data.text !== 'string' || isIncompleteDashboardText(data)) return undefined
    return data.text
  } catch (error) {
    if (error instanceof DashboardError && error.status === 404) return ''
    throw error
  }
}

export async function handleMemoryAdminRpc(
  ctx: DashboardAdminContext,
  req: MemoryAdminReq,
  profile: string,
  pq: string
): Promise<unknown> {
  const id = req.accountId
  switch (req.op) {
    case 'getMemoryOverview': {
      let learningError: string | undefined
      const learningGraph = ctx.onDashboard(id, (base, token) => dashboardGet(base, token, `/api/learning/graph?${pq}`))
        .catch((error: unknown): JsonRecord => {
          learningError = error instanceof DashboardError && [404, 405, 501].includes(error.status)
            ? '此网关未提供学习节点接口' : '暂时无法读取学习节点'
          return {}
        })
      const profileContextPromise = ctx.onDashboard(id, (base, token) => resolveMemoryProfileContext(base, token, profile, pq))
      let filesEditable = true
      const readVisibleFile = async (target: 'memory' | 'user') => {
        const { profileDir, isSshBackend } = await profileContextPromise
        if (isSshBackend) {
          filesEditable = false
          return ''
        }
        return ctx.onDashboard(id, (base, token) => fetchMemoryFile(base, token, profile, target, profileDir)).catch((error: unknown) => {
          if (error instanceof DashboardError && (error.status === 403 || error.status === 503)) {
            filesEditable = false
            return ''
          }
          throw error
        })
      }

      const [memStatus, memoryContent, userContent, graph] = await Promise.all([
        ctx.onDashboard(id, (base, token) => dashboardGet(base, token, `/api/memory?${pq}`)),
        readVisibleFile('memory'),
        readVisibleFile('user'),
        learningGraph
      ])
      const incompleteFiles: Array<'memory' | 'user'> = []
      if (memoryContent === undefined) incompleteFiles.push('memory')
      if (userContent === undefined) incompleteFiles.push('user')
      const builtin = obj(memStatus.builtin_files)
      if (!learningError && !Array.isArray(graph.nodes)) learningError = '网关返回的学习节点格式无效'
      const memoryBodyById = new Map<string, string>()
      arr(graph.memory).forEach((raw, index) => {
        const card = obj(raw)
        const body = str(card.body).trim()
        if (!body) return
        const explicitId = str(card.id).trim()
        if (explicitId) memoryBodyById.set(explicitId, body)
        const source = str(card.source).trim()
        const fingerprint = str(card.fingerprint).trim()
        if (source) {
          if (fingerprint) {
            memoryBodyById.set(`memory:${source}:${index}:${fingerprint}`, body)
          }
          memoryBodyById.set(`memory:${source}:${index}`, body)
        }
      })
      return {
        active: str(memStatus.active) || 'built-in',
        filesEditable,
        builtinFiles: {
          memoryBytes: num(builtin.memory),
          userBytes: num(builtin.user)
        },
        memoryContent: memoryContent ?? '',
        userContent: userContent ?? '',
        ...(incompleteFiles.length ? { incompleteFiles } : {}),
        learningError,
        providers: arr(memStatus.providers).map(raw => {
          const row = obj(raw)
          const supportsSetup = row.supports_setup ?? row.supportsSetup
          return {
            name: str(row.name),
            label: str(row.label) || undefined,
            status: str(row.status) || undefined,
            configured: typeof row.configured === 'boolean' ? row.configured : undefined,
            available: typeof row.available === 'boolean' ? row.available : undefined,
            description: str(row.description) || undefined,
            health: str(row.health) || undefined,
            error: str(row.error) || undefined,
            supportsSetup: typeof supportsSetup === 'boolean' ? supportsSetup : undefined
          }
        }).filter(row => row.name),
        learningNodes: arr(graph.nodes)
          .map(raw => {
            const node = obj(raw)
            const nodeId = str(node.id)
            return {
              id: nodeId,
              kind: str(node.kind) || str(node.type) || 'memory',
              title: str(node.title) || str(node.label) || nodeId,
              summary: str(node.summary) || str(node.preview) || memoryBodyById.get(nodeId) || undefined,
              ...(typeof node.content === 'string' ? { content: node.content } : {}),
              editable: node.editable !== false
            }
          })
          .filter(node => node.id)
      } satisfies HermesMemoryOverview
    }
    case 'setMemoryProvider': {
      if (typeof req.provider !== 'string' || (req.provider && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(req.provider))) {
        throw new DashboardError('记忆供应商无效')
      }
      return ctx.onDashboard(id, async (base, token) => {
        const result = obj(await dashboardRequest(base, token, `/api/memory/provider?${pq}`, 'PUT', { provider: req.provider }))
        if (result.ok !== true) throw new DashboardError('网关未确认记忆供应商变更')
        const current = await dashboardGet(base, token, `/api/memory?${pq}`)
        const active = current.active
        if (typeof active !== 'string') throw new DashboardError('暂时无法确认网关上的记忆供应商，请刷新后查看')
        const builtin = ['built-in', 'builtin', 'none'].includes(active)
        if ((builtin ? '' : active) !== req.provider) {
          throw new DashboardError('网关读回的记忆供应商不同，请刷新后查看')
        }
        return { active: req.provider || 'built-in' }
      })
    }
    case 'saveMemoryFile': {
      if (req.target !== 'memory' && req.target !== 'user') throw new DashboardError('记忆文件类型无效')
      const target = req.target
      return withCurrentDashboardLogin(id, assertCurrent => ctx.onDashboard(id, async (base, token) => {
        assertCurrent()
        const { profileDir, isSshBackend } = await resolveMemoryProfileContext(base, token, profile, pq)
        assertCurrent()
        if (isSshBackend) {
          throw new DashboardError('当前 Profile 使用 SSH 远程终端后端，暂不支持直接写入本地记忆文件', 403)
        }
        const path = memoryFilePath(profile, target, profileDir)
        const current = await fetchMemoryFile(base, token, profile, target, profileDir)
        assertCurrent()
        if (current === undefined) throw new DashboardError('无法读取完整记忆文件，请保留草稿后重新读取', 409)
        if (typeof req.expectedContent === 'string' && current !== req.expectedContent) {
          throw new DashboardError('网关记忆已变动，请保留草稿后重新读取', 409)
        }
        const res = await dashboardWorkspaceWrite(base, token, `/api/fs/write-text?${pq}`, 'POST', {
          path,
          content: typeof req.content === 'string' ? req.content : ''
        })
        assertMemoryWriteOk(res, '保存记忆文件失败')
        return res
      }))
    }
    case 'getLearningNode': {
      const nodeId = str(req.id).trim()
      if (!nodeId || /[\x00-\x1f\x7f]/.test(nodeId) || nodeId.length > 512) {
        throw new DashboardError('记忆节点 ID 无效', 400)
      }
      const query = new URLSearchParams({ id: nodeId, profile })
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/learning/node?${query}`)
      )
      if (res.ok === false || typeof res.content !== 'string') {
        throw new DashboardError(str(res.detail || res.message || res.error).trim() || '读取学习节点失败', 502)
      }
      const kind = str(res.kind).trim() || undefined
      const label = str(res.label).trim() || undefined
      return {
        id: str(res.id).trim() || nodeId,
        content: res.content,
        ...(typeof res.editable === 'boolean' ? { editable: res.editable } : {}),
        ...(kind ? { kind } : {}),
        ...(label ? { label } : {})
      } satisfies HermesLearningNodeContent
    }
    case 'saveLearningNode': {
      const nodeId = str(req.id).trim()
      if (!nodeId) throw new DashboardError('记忆节点 ID 无效')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/learning/node?${pq}`, 'PUT', {
          id: nodeId,
          content: typeof req.content === 'string' ? req.content : '',
          profile
        })
      )
      assertMemoryWriteOk(res, '保存记忆节点失败')
      return res
    }
    case 'deleteLearningNode': {
      const nodeId = str(req.id).trim()
      if (!nodeId) throw new DashboardError('记忆节点 ID 无效')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/learning/node?${pq}`, 'DELETE', { id: nodeId, profile })
      )
      assertMemoryWriteOk(res, '删除记忆节点失败')
      return res
    }
    case 'resetMemory': {
      if (!['all', 'memory', 'user'].includes(req.target)) throw new DashboardError('记忆重置目标无效')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/memory/reset?${pq}`, 'POST', { target: req.target })
      )
      assertMemoryWriteOk(res, '重置记忆失败')
      return res
    }
    case 'getProfileSoul': {
      const encodedProfile = encodeURIComponent(assertProfileName(profile))
      const [soul, profilesData] = await Promise.all([
        ctx.onDashboard(id, (base, token) => dashboardGet(base, token, `/api/profiles/${encodedProfile}/soul`))
          .catch(err => (err instanceof DashboardError && err.status === 404 ? { content: '' } : Promise.reject(err))),
        ctx.onDashboard(id, (base, token) => dashboardGet(base, token, '/api/profiles'))
      ])
      const match = arr(profilesData.profiles).map(obj).find(row => str(row.name) === profile)
      const provider = str(match?.provider) || undefined
      const model = str(match?.model) || undefined
      return {
        profile,
        content: str(soul.content),
        description: str(match?.description),
        descriptionAuto: Boolean(match?.description_auto ?? match?.descriptionAuto),
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {})
      } satisfies HermesProfileSoulView
    }
    case 'saveProfileSoul': {
      const encodedProfile = encodeURIComponent(assertProfileName(profile))
      if (typeof req.content === 'string') {
        const soulRes = await ctx.onDashboard(id, (base, token) =>
          dashboardRequest(base, token, `/api/profiles/${encodedProfile}/soul`, 'PUT', { content: req.content })
        )
        assertMemoryWriteOk(soulRes, '保存人设内容失败')
      }
      if (typeof req.description === 'string') {
        const descRes = await ctx.onDashboard(id, (base, token) =>
          dashboardRequest(base, token, `/api/profiles/${encodedProfile}/description`, 'PUT', {
            description: req.description
          })
        )
        assertMemoryWriteOk(descRes, '保存 Profile 描述失败')
      }
      return { ok: true }
    }
    case 'renameProfile': {
      if (profile === 'default') throw new DashboardError('默认 Profile 不支持重命名')
      const encodedProfile = encodeURIComponent(assertProfileName(profile))
      const newName = assertProfileName(req.newName)
      const renamed = await ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/profiles/${encodedProfile}`, 'PATCH', { new_name: newName })
      )
      if (renamed.ok !== true || renamed.name && renamed.name !== newName) throw new DashboardError('网关未确认 Profile 改名')
      return { ...renamed, name: newName }
    }
    case 'deleteProfile': {
      if (profile === 'default') throw new DashboardError('默认 Profile 不支持删除')
      const encodedProfile = encodeURIComponent(assertProfileName(profile))
      const deleted = await ctx.onDashboard(id, (base, token) =>
        dashboardRequest(base, token, `/api/profiles/${encodedProfile}`, 'DELETE')
      )
      if (deleted.ok !== true) throw new DashboardError('网关未确认 Profile 删除')
      return deleted
    }
    case 'updateProfileModel': {
      const targetProfile = assertProfileName(req.profile ?? profile)
      if (targetProfile === profile && (active.has(id) || manualCompressions.has(id))) {
        throw new DashboardError('当前 Bot 仍在处理任务，请稍后操作', 409)
      }
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(
          base,
          token,
          `/api/profiles/${encodeURIComponent(targetProfile)}/model`,
          'PUT',
          { provider: req.provider, model: req.model }
        )
      )
      const ok = res.ok !== false && !res.confirm_required && !res.confirmRequired
      if (ok) {
        invalidateDashboardModelCatalogs(id)
      }
      const reason = str(res.error || res.message || res.reason || res.detail).trim()
      return {
        ok,
        profile: str(res.profile ?? res.name) || targetProfile,
        provider: str(res.provider) || req.provider,
        model: str(res.model) || req.model,
        ...(res.confirm_required || res.confirmRequired ? { confirmRequired: true } : {}),
        ...(reason && !ok ? { reason } : {})
      }
    }
    case 'describeProfileAuto': {
      const targetProfile = assertProfileName(req.profile ?? profile)
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(
          base,
          token,
          `/api/profiles/${encodeURIComponent(targetProfile)}/describe-auto`,
          'POST',
          { overwrite: Boolean(req.overwrite) },
          undefined,
          PROFILE_DESCRIBE_TIMEOUT_MS
        )
      )
      const reason = str(res.reason).trim()
      return {
        ok: res.ok !== false,
        ...(reason ? { reason } : {}),
        description: str(res.description),
        descriptionAuto: Boolean(res.description_auto ?? res.descriptionAuto)
      } satisfies HermesProfileDescribeAutoResult
    }
    case 'exportProfile': {
      const targetProfile = assertProfileName(req.profile ?? profile)
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(
          base,
          token,
          `/api/profiles/${encodeURIComponent(targetProfile)}/export`,
          'POST',
          { output: req.output ?? '' },
          undefined,
          PROFILE_TRANSFER_TIMEOUT_MS
        )
      )
      return {
        ok: res.ok !== false,
        archive: str(res.archive || res.path || res.output)
      } satisfies HermesProfileExportResult
    }
    case 'importProfile': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(
          base,
          token,
          '/api/profiles/import',
          'POST',
          { archive: req.archive, name: req.name || null },
          undefined,
          PROFILE_TRANSFER_TIMEOUT_MS
        )
      )
      const desktop = res.desktop !== null && typeof res.desktop === 'object' && !Array.isArray(res.desktop)
        ? obj(res.desktop)
        : undefined
      return {
        ok: res.ok !== false,
        name: str(res.name) || str(req.name),
        path: str(res.path),
        ...(desktop ? { desktop } : {})
      } satisfies HermesProfileImportResult
    }
    case 'getMemoryProviderConfig': {
      const params = new URLSearchParams({ profile })
      if (req.surface) params.set('surface', req.surface)
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(
          base,
          token,
          `/api/memory/providers/${encodeURIComponent(req.provider)}/config?${params}`,
          'GET'
        )
      )
      const docsUrl = safeExternalHttpUrl(res.docs_url ?? res.docsUrl)
      const fields = arr(res.fields)
        .map((raw): HermesMemoryProviderField | undefined => {
          const f = obj(raw)
          const key = str(f.key).trim()
          if (!key || !isSafeRecordKey(key)) return undefined
          const kind = normalizeMemoryFieldKind(f.kind)
          const isSet = Boolean(f.is_set ?? f.isSet)
          const group = str(f.group).trim()
          const info = str(f.info).trim()
          const description = str(f.description).trim()
          const placeholder = str(f.placeholder).trim()
          const url = safeExternalHttpUrl(f.url)
          const when = normalizeMemoryFieldWhen(f.when)
          const minimum = f.minimum === null ? null : finiteNumber(f.minimum)
          const maximum = f.maximum === null ? null : finiteNumber(f.maximum)
          const step = f.step === null ? null : finiteNumber(f.step)
          const options = arr(f.options)
            .map((rawOpt): HermesMemoryProviderFieldOption | undefined => {
              if (typeof rawOpt === 'string') {
                return { value: rawOpt, label: rawOpt }
              }
              const opt = obj(rawOpt)
              const val = str(opt.value)
              const lbl = str(opt.label)
              if (!val && !lbl) return undefined
              const optDesc = str(opt.description).trim()
              return {
                value: val || lbl,
                label: lbl || val,
                ...(optDesc ? { description: optDesc } : {})
              }
            })
            .filter((o): o is HermesMemoryProviderFieldOption => Boolean(o))
          return {
            key,
            label: str(f.label) || key,
            kind,
            value: normalizeMemoryFieldValue(f.value, kind),
            isSet,
            ...(group ? { group } : {}),
            ...(info ? { info } : {}),
            ...(typeof f.inline === 'boolean' ? { inline: f.inline } : {}),
            ...(description ? { description } : {}),
            ...(placeholder ? { placeholder } : {}),
            ...(typeof f.required === 'boolean' ? { required: f.required } : {}),
            ...(url ? { url } : {}),
            ...(when ? { when } : {}),
            ...(minimum !== undefined ? { minimum } : {}),
            ...(maximum !== undefined ? { maximum } : {}),
            ...(step !== undefined ? { step } : {}),
            options
          }
        })
        .filter((f): f is HermesMemoryProviderField => Boolean(f))

      let setup: HermesMemoryProviderSetupInfo | undefined
      if (res.setup !== null && typeof res.setup === 'object' && !Array.isArray(res.setup)) {
        const s = obj(res.setup)
        const pipDeps = arr(s.pip_dependencies)
          .map(item => str(item).trim())
          .filter(Boolean)
        const externalDeps = arr(s.external_dependencies)
          .map(raw => {
            if (typeof raw === 'string') {
              return { name: raw.trim(), install: '', check: '' }
            }
            const dep = obj(raw)
            return {
              name: str(dep.name).trim(),
              install: str(dep.install).trim(),
              check: str(dep.check).trim()
            }
          })
          .filter(dep => Boolean(dep.name || dep.install || dep.check))
        const supported = typeof s.supported === 'boolean'
          ? s.supported
          : Boolean(s.python_dependencies_declared) || pipDeps.length > 0 || externalDeps.length > 0
        const installed = typeof s.installed === 'boolean'
          ? s.installed
          : typeof s.dependencies_installed === 'boolean'
            ? s.dependencies_installed
            : undefined
        const command = str(s.command).trim()
        const rawDetail = str(s.detail).trim()
        const rawPackageName = str(s.package_name ?? s.packageName).trim()
        const packageName = rawPackageName || (pipDeps.length > 0 ? pipDeps.join(', ') : '')
        const externalSummary = externalDeps
          .map(dep => (dep.name && dep.install ? `${dep.name} (${dep.install})` : dep.name || dep.install || dep.check))
          .filter(Boolean)
        const detail = rawDetail || (externalSummary.length > 0 ? `外部依赖：${externalSummary.join('；')}` : '')
        setup = {
          supported,
          ...(installed !== undefined ? { installed } : {}),
          ...(command ? { command } : {}),
          ...(detail ? { detail } : {}),
          ...(packageName ? { packageName } : {})
        }
      }

      return {
        name: str(res.name) || req.provider,
        label: str(res.label) || str(res.name) || req.provider,
        ...(docsUrl ? { docsUrl } : {}),
        fields,
        ...(setup ? { setup } : {})
      } satisfies HermesMemoryProviderConfigView
    }
    case 'saveMemoryProviderConfig': {
      const params = new URLSearchParams({ profile })
      if (req.surface) params.set('surface', req.surface)
      const { values: filteredValues, secrets } = sanitizeMemoryConfigValues(req.values)
      let res: JsonRecord
      try {
        res = await ctx.onDashboard(id, (base, token) =>
          dashboardRequestDetail(
            base,
            token,
            `/api/memory/providers/${encodeURIComponent(req.provider)}/config?${params}`,
            'PUT',
            { values: filteredValues }
          )
        )
      } catch (error) {
        scrubSecretsFromError(error, secrets)
      }
      assertMemoryWriteOk(res, '保存记忆供应商配置失败', secrets)
      const message = str(res.message)
      const activeProvider = str(res.active).trim()
      return {
        ok: true,
        name: str(res.name) || req.provider,
        ...(activeProvider ? { active: activeProvider } : {}),
        ...(message ? { message: scrubSecretsFromText(message, secrets) } : {})
      }
    }
    case 'setupMemoryProvider': {
      let body: JsonRecord = {}
      let secrets: string[] = []
      if (req.values) {
        const sanitized = sanitizeMemoryConfigValues(req.values)
        secrets = sanitized.secrets
        body = { values: sanitized.values }
      }
      let res: JsonRecord
      try {
        res = await ctx.onDashboard(id, (base, token) =>
          dashboardRequestDetail(
            base,
            token,
            `/api/memory/providers/${encodeURIComponent(req.provider)}/setup?${pq}`,
            'POST',
            body,
            undefined,
            MEMORY_PROVIDER_SETUP_TIMEOUT_MS
          )
        )
      } catch (error) {
        scrubSecretsFromError(error, secrets)
      }
      const pid = typeof res.pid === 'number' && Number.isFinite(res.pid) ? res.pid : undefined
      const providerName = str(res.provider) || str(res.name) || req.provider
      const name = str(res.name) || providerName
      const parsedResults: HermesMemoryProviderSetupStepResult[] | undefined = Array.isArray(res.results)
        ? res.results
            .map((rawStep): HermesMemoryProviderSetupStepResult | undefined => {
              const s = obj(rawStep)
              const kind = str(s.kind).trim()
              const stepName = str(s.name).trim()
              const status = str(s.status).trim()
              if (!kind && !stepName && !status) return undefined
              const command = str(s.command).trim()
              const returncode = s.returncode === null ? null : finiteNumber(s.returncode)
              const stdout = str(s.stdout).trim()
              const stderr = str(s.stderr).trim()
              return {
                kind: kind || 'setup',
                name: stepName || providerName,
                status: status || 'unknown',
                ...(command ? { command: scrubSecretsFromText(command, secrets) } : {}),
                ...(returncode !== undefined ? { returncode } : {}),
                ...(stdout ? { stdout: scrubSecretsFromText(stdout, secrets) } : {}),
                ...(stderr ? { stderr: scrubSecretsFromText(stderr, secrets) } : {})
              }
            })
            .filter((step): step is HermesMemoryProviderSetupStepResult => Boolean(step))
        : undefined
      const rawStatus = res.status
      const status = rawStatus === null
        ? null
        : rawStatus && typeof rawStatus === 'object' && !Array.isArray(rawStatus)
          ? obj(rawStatus)
          : undefined
      const formattedResultsOutput = parsedResults?.length
        ? parsedResults
            .map((step) => {
              const header = `[${step.status}] ${step.kind}${step.name ? ` (${step.name})` : ''}${step.command ? `: ${step.command}` : ''}`
              const parts = [header]
              if (step.stdout) parts.push(step.stdout)
              if (step.stderr) parts.push(`stderr: ${step.stderr}`)
              return parts.join('\n')
            })
            .join('\n\n')
        : ''
      const failedSteps = parsedResults?.filter((step) => step.status === 'failed') ?? []
      const derivedError = failedSteps
        .map((step) => step.stderr || `${step.kind} ${step.name} failed${step.returncode != null ? ` (exit ${step.returncode})` : ''}`)
        .filter(Boolean)
        .join('\n')
      const rawOutput = str(res.output)
      const output = rawOutput ? scrubSecretsFromText(rawOutput, secrets) : formattedResultsOutput
      const message = str(res.message)
      const rawError = str(res.error)
      const errorText = rawError ? scrubSecretsFromText(rawError, secrets) : derivedError
      const ok = typeof res.ok === 'boolean'
        ? res.ok && !rawError
        : !rawError && failedSteps.length === 0
      return {
        ok,
        ...(name ? { name } : {}),
        ...(str(res.provider) ? { provider: providerName } : {}),
        ...(pid !== undefined ? { pid } : {}),
        ...(output ? { output } : {}),
        ...(message ? { message: scrubSecretsFromText(message, secrets) } : {}),
        ...(errorText ? { error: errorText } : {}),
        ...(parsedResults !== undefined ? { results: parsedResults } : {}),
        ...(status !== undefined ? { status } : {})
      } satisfies HermesMemoryProviderSetupResult
    }
  }
}
