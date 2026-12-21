import {
  isSafeRecordKey,
  type HermesComputerUseCheck,
  type HermesComputerUseStatus,
  type HermesRpcRequest,
  type HermesTerminalBackendRow,
  type HermesTerminalBackendSaveResult,
  type HermesTerminalBackendsView,
  type HermesToolsetConfigView,
  type HermesToolsetEnvSaveResult,
  type HermesToolsetEnvVar,
  type HermesToolsetModelOption,
  type HermesToolsetModelSaveResult,
  type HermesToolsetModelsView,
  type HermesToolsetPostSetupResult,
  type HermesToolsetProviderRow,
  type HermesToolsetProviderSaveResult
} from '@shared/ipc'
import {
  arr,
  assertSafeSegment,
  dashboardGet,
  dashboardRequestDetail,
  DashboardError,
  num,
  obj,
  safeExternalHttpUrl,
  sanitizeErrorDetail,
  str,
  type JsonRecord
} from './hermesDashboard'
import { scrubSecretText } from '../secretRedaction'
import type { DashboardAdminContext } from './hermesDashboardAdmin'
import { runSerializedProfileConfigWrite } from './hermesDashboardCore'

export type ToolsAdminReq = Extract<
  HermesRpcRequest,
  | { op: 'getToolsetConfig' }
  | { op: 'getToolsetModels' }
  | { op: 'setToolsetModel' }
  | { op: 'setToolsetProvider' }
  | { op: 'setToolsetEnv' }
  | { op: 'runToolsetPostSetup' }
  | { op: 'listTerminalBackends' }
  | { op: 'setTerminalBackend' }
  | { op: 'getComputerUseStatus' }
>

const ENV_KEY_RE = /^[A-Z0-9_]{1,128}$/
const TOOLSET_POST_SETUP_TIMEOUT_MS = 30_000
const COMPUTER_USE_STATUS_TIMEOUT_MS = 25_000

function scrubSecretsFromError(error: unknown, secrets: string[]): never {
  if (error instanceof DashboardError) {
    const msg = scrubSecretText(error.message, secrets)
    if (msg !== error.message) {
      throw new DashboardError(msg, error.status, error.code)
    }
  }
  throw error
}

function assertWriteOk(res: JsonRecord, fallbackMessage: string, secrets: string[] = []): void {
  if (res.ok === false || res.success === false) {
    const rawDetail = str(res.detail || res.message || res.error).trim()
    const clean = rawDetail ? scrubSecretText(rawDetail, secrets) : ''
    throw new DashboardError(clean || fallbackMessage)
  }
}

function mapToolsetEnvVar(raw: unknown): HermesToolsetEnvVar | undefined {
  const e = obj(raw)
  const key = str(e.key).trim()
  if (!key || !ENV_KEY_RE.test(key)) return undefined
  const url = safeExternalHttpUrl(e.url)
  const defaultVal = typeof e.default === 'string' ? e.default : e.default === null ? null : undefined
  return {
    key,
    prompt: str(e.prompt).trim() || key,
    ...(url !== undefined ? { url } : e.url === null ? { url: null } : {}),
    ...(defaultVal !== undefined ? { default: defaultVal } : {}),
    isSet: Boolean(e.is_set ?? e.isSet)
  }
}

function mapToolsetProviderRow(raw: unknown): HermesToolsetProviderRow | undefined {
  const row = obj(raw)
  const name = str(row.name).trim()
  if (!name) return undefined
  const postSetup = typeof row.post_setup === 'string' && row.post_setup.trim()
    ? row.post_setup.trim()
    : typeof row.postSetup === 'string' && row.postSetup.trim()
      ? row.postSetup.trim()
      : null
  const managedNousFeature = typeof row.managed_nous_feature === 'string' && row.managed_nous_feature.trim()
    ? row.managed_nous_feature.trim()
    : typeof row.managedNousFeature === 'string' && row.managedNousFeature.trim()
      ? row.managedNousFeature.trim()
      : null
  const webBackend = str(row.web_backend ?? row.webBackend).trim()
  const ttsProvider = str(row.tts_provider ?? row.ttsProvider).trim()
  const status = str(row.status).trim()
  const capabilities = Array.isArray(row.capabilities)
    ? row.capabilities.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : undefined
  return {
    name,
    ...(str(row.badge).trim() ? { badge: str(row.badge).trim() } : {}),
    ...(str(row.tag).trim() ? { tag: str(row.tag).trim() } : {}),
    envVars: arr(row.env_vars ?? row.envVars).map(mapToolsetEnvVar).filter((v): v is HermesToolsetEnvVar => Boolean(v)),
    postSetup,
    requiresNousAuth: Boolean(row.requires_nous_auth ?? row.requiresNousAuth),
    managedNousFeature,
    isActive: Boolean(row.is_active ?? row.isActive),
    ...(status ? { status } : {}),
    ...(webBackend ? { webBackend } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    ...(ttsProvider ? { ttsProvider } : {})
  }
}

function mapToolsetModelOption(raw: unknown): HermesToolsetModelOption | undefined {
  const m = obj(raw)
  const id = str(m.id).trim()
  if (!id) return undefined
  return {
    id,
    display: str(m.display).trim() || id,
    ...(str(m.speed).trim() ? { speed: str(m.speed).trim() } : {}),
    ...(str(m.strengths).trim() ? { strengths: str(m.strengths).trim() } : {}),
    ...(str(m.price).trim() ? { price: str(m.price).trim() } : {})
  }
}

export async function handleToolsAdminRpc(
  ctx: DashboardAdminContext,
  req: ToolsAdminReq,
  profile: string,
  pq: string
): Promise<unknown> {
  const id = req.accountId
  switch (req.op) {
    case 'getToolsetConfig': {
      const name = assertSafeSegment(req.name, '工具集名称')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/tools/toolsets/${encodeURIComponent(name)}/config?${pq}`)
      )
      const activeProvider = typeof (res.active_provider ?? res.activeProvider) === 'string'
        ? str(res.active_provider ?? res.activeProvider).trim() || null
        : null
      const activeSearchBackend = res.active_search_backend !== undefined || res.activeSearchBackend !== undefined
        ? (typeof (res.active_search_backend ?? res.activeSearchBackend) === 'string'
            ? str(res.active_search_backend ?? res.activeSearchBackend).trim() || null
            : null)
        : undefined
      const activeExtractBackend = res.active_extract_backend !== undefined || res.activeExtractBackend !== undefined
        ? (typeof (res.active_extract_backend ?? res.activeExtractBackend) === 'string'
            ? str(res.active_extract_backend ?? res.activeExtractBackend).trim() || null
            : null)
        : undefined
      const searchViaNous = res.search_via_nous ?? res.searchViaNous
      const extractViaNous = res.extract_via_nous ?? res.extractViaNous
      return {
        name: str(res.name).trim() || name,
        hasCategory: Boolean(res.has_category ?? res.hasCategory),
        providers: arr(res.providers).map(mapToolsetProviderRow).filter((p): p is HermesToolsetProviderRow => Boolean(p)),
        activeProvider,
        ...(activeSearchBackend !== undefined ? { activeSearchBackend } : {}),
        ...(activeExtractBackend !== undefined ? { activeExtractBackend } : {}),
        ...(typeof searchViaNous === 'boolean' ? { searchViaNous } : {}),
        ...(typeof extractViaNous === 'boolean' ? { extractViaNous } : {})
      } satisfies HermesToolsetConfigView
    }

    case 'getToolsetModels': {
      const name = assertSafeSegment(req.name, '工具集名称')
      const params = new URLSearchParams({ profile })
      const requestedProvider = str(req.provider).trim()
      if (requestedProvider) params.set('provider', requestedProvider)
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/tools/toolsets/${encodeURIComponent(name)}/models?${params}`)
      )
      const current = typeof res.current === 'string' && res.current.trim() ? res.current.trim() : null
      const def = typeof res.default === 'string' && res.default.trim() ? res.default.trim() : null
      const provider = typeof res.provider === 'string' && res.provider.trim() ? res.provider.trim() : null
      const plugin = typeof res.plugin === 'string' && res.plugin.trim() ? res.plugin.trim() : null
      return {
        name: str(res.name).trim() || name,
        hasModels: Boolean(res.has_models ?? res.hasModels),
        ...(provider !== null ? { provider } : {}),
        ...(plugin !== null ? { plugin } : {}),
        models: arr(res.models).map(mapToolsetModelOption).filter((m): m is HermesToolsetModelOption => Boolean(m)),
        current,
        default: def
      } satisfies HermesToolsetModelsView
    }

    case 'setToolsetModel': {
      const name = assertSafeSegment(req.name, '工具集名称')
      const model = str(req.model).trim()
      if (!model) throw new DashboardError('请选择有效的工具集模型')
      const provider = str(req.provider).trim()
      return runSerializedProfileConfigWrite(id, async ({ assertBinding }) => {
        assertBinding()
        const res = await ctx.onDashboard(id, (base, token) => {
          assertBinding()
          return dashboardRequestDetail(base, token, `/api/tools/toolsets/${encodeURIComponent(name)}/model?${pq}`, 'PUT', {
            model,
            ...(provider ? { provider } : {}),
            profile
          })
        })
        assertBinding()
        assertWriteOk(res, '网关未保存工具集模型')
        const plugin = str(res.plugin).trim()
        return {
          ok: true,
          name: str(res.name).trim() || name,
          model: str(res.model).trim() || model,
          ...(plugin ? { plugin } : {})
        } satisfies HermesToolsetModelSaveResult
      })
    }

    case 'setToolsetProvider': {
      const name = assertSafeSegment(req.name, '工具集名称')
      const provider = str(req.provider).trim()
      if (!provider) throw new DashboardError('请选择有效的工具集供应商')
      if (req.capability !== undefined && req.capability !== 'search' && req.capability !== 'extract') {
        throw new DashboardError('工具集能力仅支持 search 或 extract')
      }
      return runSerializedProfileConfigWrite(id, async ({ assertBinding }) => {
        assertBinding()
        const res = await ctx.onDashboard(id, (base, token) => {
          assertBinding()
          return dashboardRequestDetail(base, token, `/api/tools/toolsets/${encodeURIComponent(name)}/provider?${pq}`, 'PUT', {
            provider,
            ...(req.capability ? { capability: req.capability } : {}),
            profile
          })
        })
        assertBinding()
        assertWriteOk(res, '网关未保存工具集供应商')
        const cap = res.capability === 'search' || res.capability === 'extract'
          ? res.capability
          : req.capability
        const needsNousAuth = res.needs_nous_auth ?? res.needsNousAuth
        const feature = str(res.feature).trim()
        return {
          ok: true,
          name: str(res.name).trim() || name,
          provider: str(res.provider).trim() || provider,
          ...(cap ? { capability: cap } : {}),
          ...(typeof needsNousAuth === 'boolean' ? { needsNousAuth } : {}),
          ...(feature ? { feature } : {})
        } satisfies HermesToolsetProviderSaveResult
      })
    }

    case 'setToolsetEnv': {
      const name = assertSafeSegment(req.name, '工具集名称')
      const cleanEnv: Record<string, string> = {}
      const secrets: string[] = []
      for (const [key, value] of Object.entries(req.env ?? {})) {
        const k = key.trim()
        if (!ENV_KEY_RE.test(k)) {
          throw new DashboardError('环境变量名无效（仅支持大写字母、数字和下划线）')
        }
        if (typeof value !== 'string') {
          throw new DashboardError('环境变量值格式无效')
        }
        const trimmed = value.trim()
        cleanEnv[k] = trimmed
        if (trimmed) secrets.push(trimmed)
      }
      if (!Object.keys(cleanEnv).length) {
        throw new DashboardError('请至少填写一个环境变量')
      }
      let res: JsonRecord
      try {
        res = await ctx.onDashboard(id, (base, token) =>
          dashboardRequestDetail(base, token, `/api/tools/toolsets/${encodeURIComponent(name)}/env?${pq}`, 'PUT', {
            env: cleanEnv,
            profile
          })
        )
      } catch (error) {
        scrubSecretsFromError(error, secrets)
      }
      assertWriteOk(res, '网关未保存工具集环境变量', secrets)
      const isSet = Object.create(null) as Record<string, boolean>
      for (const [k, v] of Object.entries(obj(res.is_set ?? res.isSet))) {
        if (isSafeRecordKey(k) && ENV_KEY_RE.test(k)) {
          isSet[k] = Boolean(v)
        }
      }
      return {
        ok: true,
        name: str(res.name).trim() || name,
        saved: arr(res.saved).filter((v): v is string => typeof v === 'string'),
        skipped: arr(res.skipped).filter((v): v is string => typeof v === 'string'),
        isSet
      } satisfies HermesToolsetEnvSaveResult
    }

    case 'runToolsetPostSetup': {
      const name = assertSafeSegment(req.name, '工具集名称')
      const key = assertSafeSegment(req.key, '后置安装项')
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardRequestDetail(
          base,
          token,
          `/api/tools/toolsets/${encodeURIComponent(name)}/post-setup?${pq}`,
          'POST',
          { key, profile },
          undefined,
          TOOLSET_POST_SETUP_TIMEOUT_MS
        )
      )
      assertWriteOk(res, '网关未启动工具集后置安装任务')
      const actionId = str(res.action_id ?? res.actionId).trim()
      return {
        ok: true,
        name: str(res.name).trim() || 'tools-post-setup',
        pid: num(res.pid),
        ...(actionId ? { actionId } : {}),
        alreadyRunning: Boolean(res.already_running ?? res.alreadyRunning),
        key: str(res.key).trim() || key
      } satisfies HermesToolsetPostSetupResult
    }

    case 'listTerminalBackends': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/tools/terminal/backends?${pq}`)
      )
      const backends: HermesTerminalBackendRow[] = arr(res.backends)
        .map((raw): HermesTerminalBackendRow | undefined => {
          const row = obj(raw)
          const bName = str(row.name).trim()
          if (!bName) return undefined
          return {
            name: bName,
            label: str(row.label).trim() || bName,
            description: str(row.description).trim(),
            active: Boolean(row.active),
            status: str(row.status).trim() || 'unavailable',
            detail: sanitizeErrorDetail(str(row.detail).trim())
          }
        })
        .filter((row): row is HermesTerminalBackendRow => Boolean(row))
      return {
        active: str(res.active).trim() || backends.find(b => b.active)?.name || 'local',
        backends
      } satisfies HermesTerminalBackendsView
    }

    case 'setTerminalBackend': {
      const backend = assertSafeSegment(req.backend, '终端后端').toLowerCase()
      return runSerializedProfileConfigWrite(id, async ({ assertBinding }) => {
        assertBinding()
        const res = await ctx.onDashboard(id, (base, token) => {
          assertBinding()
          return dashboardRequestDetail(base, token, `/api/tools/terminal/backend?${pq}`, 'PUT', {
            backend,
            profile
          })
        })
        assertBinding()
        assertWriteOk(res, '网关未保存终端后端')
        return {
          ok: true,
          backend: str(res.backend).trim() || backend
        } satisfies HermesTerminalBackendSaveResult
      })
    }

    case 'getComputerUseStatus': {
      const res = await ctx.onDashboard(id, (base, token) =>
        dashboardGet(base, token, `/api/tools/computer-use/status?${pq}`, undefined, COMPUTER_USE_STATUS_TIMEOUT_MS)
      )
      const boolOrNull = (val: unknown): boolean | null => (typeof val === 'boolean' ? val : null)
      const checks: HermesComputerUseCheck[] = arr(res.checks)
        .map((raw): HermesComputerUseCheck | undefined => {
          const item = obj(raw)
          const label = str(item.label).trim()
          if (!label) return undefined
          return {
            label,
            status: str(item.status).trim(),
            message: sanitizeErrorDetail(str(item.message).trim())
          }
        })
        .filter((item): item is HermesComputerUseCheck => Boolean(item))
      const rawVersion = res.version
      const rawError = res.error
      return {
        platform: str(res.platform).trim(),
        platformSupported: Boolean(res.platform_supported ?? res.platformSupported),
        installed: Boolean(res.installed),
        version: typeof rawVersion === 'string' && rawVersion.trim() ? rawVersion.trim() : null,
        ready: boolOrNull(res.ready),
        canGrant: Boolean(res.can_grant ?? res.canGrant),
        checks,
        error: typeof rawError === 'string' && rawError.trim() ? sanitizeErrorDetail(rawError.trim()) : null,
        accessibility: boolOrNull(res.accessibility),
        screenRecording: boolOrNull(res.screen_recording ?? res.screenRecording),
        screenRecordingCapturable: boolOrNull(res.screen_recording_capturable ?? res.screenRecordingCapturable)
      } satisfies HermesComputerUseStatus
    }
  }
}
