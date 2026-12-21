import { HermesContextOverview } from './HermesContextOverview'
import { HERMES_REASONING_CHOICES, isHermesReasoningEffort } from '@shared/hermesSettings'
import { Select } from '@/components/ui/Select'
import { modelKey } from './providerModelGroups'
import { HermesModelPicker } from './HermesModelPicker'
import {
  beginApiModelWrite, catalogErrorFor, invalidateOverviewSnapshot, pendingApiModelWrite,
  readOverviewSnapshot, writeOverviewSnapshot, type ApiModelWrite
} from './overviewReadCache'
import { useGatewayData } from './useGatewayData'
import { beginHermesReasoningWrite, hermesModelPreferenceKey, hermesModelTargetKey, usePrefsStore } from '@/store/prefsStore'
import { invalidateHermesSessionModel, onHermesSessionModelChange, readHermesSessionModel } from '@/store/hermesSessionModel'
import { hermesStatusSessionId } from '@/store/hermesSessionActivity'
import { hermesLoginVersion, useHermesLoginVersion } from '@/store/hermesLogin'
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  Cpu,
  Sparkles,
  Wrench
} from 'lucide-react'
import type {
  HermesAuthStatus,
  HermesModelCatalog,
  HermesModelOption,
  HermesModelSwitchConfirmation,
  HermesSessionModel,
  HermesSkillItem,
  HermesToolsetItem
} from '@shared/ipc'
import { EmptyLine, Section } from '@/components/info/Section'
import { Dialog } from '@/components/ui/Dialog'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { Button } from '@/components/ui/Button'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { cleanSidebarError } from '@/lib/sidebarCompat'
import { localizeText, t } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'

const HERMES_CUSTOM_MODELS_KEY = 'hermes-bot.customModels.v1'
const LEGACY_HERMES_CUSTOM_MODELS_KEY = 'bothub.hermes.customModels.v1'

function loadSavedHermesModels(): string[] {
  try {
    let raw = localStorage.getItem(HERMES_CUSTOM_MODELS_KEY)
    if (!raw) {
      const legacy = localStorage.getItem(LEGACY_HERMES_CUSTOM_MODELS_KEY)
      if (legacy) {
        raw = legacy
        try {
          localStorage.setItem(HERMES_CUSTOM_MODELS_KEY, legacy)
          localStorage.removeItem(LEGACY_HERMES_CUSTOM_MODELS_KEY)
        } catch {
          /* ignore */
        }
      }
    }
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.trim().length > 0) : []
  } catch {
    return []
  }
}

function persistSavedHermesModel(modelId: string): string[] {
  const trimmed = modelId.trim()
  if (!trimmed) return loadSavedHermesModels()
  const next = [trimmed, ...loadSavedHermesModels().filter((m) => m !== trimmed)].slice(0, 24)
  try {
    localStorage.setItem(HERMES_CUSTOM_MODELS_KEY, JSON.stringify(next))
  } catch {
    /* ignore */
  }
  return next
}

// Effects and their replies can run after the store changes but before React cleans them up.
function overviewReadsPaused(accountId: string): boolean {
  const account = useBotStore.getState().accounts[accountId]
  return !account || !!account.connectionGate
}

function resolveSessionId(bot: Bot): string | undefined {
  return (bot.activeSessionId || undefined) ?? hermesStatusSessionId(bot)
}

function isUnsupportedSessionPolicyError(res: { status?: number; message?: string }): boolean {
  return res.status === 501 ||
    res.status === 405 ||
    (res.status === 400 && /unknown hermes rpc op/i.test(res.message || ''))
}

function formatPolicyError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : ''
  const trimmed = raw.replace(/\s+/g, ' ').trim()
  if (!trimmed) return fallback
  return trimmed.length > 140 ? `${trimmed.slice(0, 140)}…` : trimmed
}

type PendingWriteOp = { token: symbol; accountId: string; target: string; version: number }
type ScopedError = { accountId: string; target?: string; version: number; message: string }
type ScopedModelConfirmation = {
  accountId: string
  target: string
  version: number
  sessionId: string
  model: HermesModelOption
  provider: string
  confirmation: HermesModelSwitchConfirmation
}

function isHermesModelCatalog(data: unknown): data is HermesModelCatalog {
  return Boolean(data) && typeof data === 'object' && !Array.isArray(data) && Array.isArray((data as { options?: unknown }).options)
}

function isModelSwitchConfirmation(data: unknown): data is HermesModelSwitchConfirmation {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return false
  const record = data as Partial<HermesModelSwitchConfirmation>
  return record.confirmRequired === true && typeof record.confirmToken === 'string' && record.confirmToken.trim().length > 0
}

function modelSwitchConfirmTitle(confirmation: HermesModelSwitchConfirmation): string {
  const kinds = new Set((confirmation.warnings ?? []).map(w => w.kind).filter(Boolean))
  if (kinds.size === 1) {
    if (kinds.has('context_cache')) return t('确认大上下文切换模型')
    if (kinds.has('cost')) return t('确认切换高费用模型')
    if (kinds.has('data_policy')) return t('确认模型数据策略')
  }
  return t('确认切换模型')
}

export function HermesServerSection({ bot }: { bot: Bot }) {
  const { activeAccountId: accountId, hermesRuntime: profileRuntime } = bot
  const sessionId = resolveSessionId(bot)
  const liveSessionId = sessionId && !sessionId.startsWith('draft_') ? sessionId : undefined
  const typing = useBotStore(s => s.typing[bot.id] === true)
  const readsPaused = useBotStore(s => !!s.accounts[accountId]?.connectionGate)
  const loginVersion = useHermesLoginVersion(accountId)
  const target = hermesModelTargetKey(accountId, sessionId)
  const modelPickerEnabled = usePrefsStore(s => s.hermesModelPickerEnabled)
  const disabledModels = usePrefsStore(s => s.disabledHermesModels)
  const pendingModel = usePrefsStore(s => s.pendingHermesModels[target])
  const setPendingModel = usePrefsStore(s => s.setPendingHermesModel)
  const pendingEffort = usePrefsStore(s => s.pendingHermesReasoning[target])
  const setPendingEffort = usePrefsStore(s => s.setPendingHermesReasoning)
  const savingEffort = usePrefsStore(s => s.reasoningWrites[target]?.version === loginVersion)
  const typingTarget = useRef<string | undefined>(undefined)
  const modelReadSeq = useRef(0)
  const suppressModelInvalidation = useRef(false)
  const [currentModel, setCurrentModel] = useState<{
    accountId: string; sessionId: string; version: number; model: HermesSessionModel | null
  }>()
  useEffect(() => {
    const hermes = getBridge()?.hermes
    if (!hermes || !bot.hermesFace || !liveSessionId) return
    if (readsPaused || overviewReadsPaused(accountId)) { setCurrentModel(undefined); return }
    const finishedTurn = !typing && typingTarget.current === target
    typingTarget.current = typing ? target : undefined
    const read = (fresh = false) => {
      const request = ++modelReadSeq.current
      const observe = (model: HermesSessionModel | null) => {
        if (request === modelReadSeq.current && hermesLoginVersion(accountId) === loginVersion && !overviewReadsPaused(accountId)) {
          setCurrentModel({ accountId, sessionId: liveSessionId, version: loginVersion, model })
        }
      }
      readHermesSessionModel(accountId, liveSessionId, { fresh }).then(model => observe(model ?? null), () => observe(null))
    }
    read(finishedTurn)
    const unsubscribe = onHermesSessionModelChange((account, session) => {
      if (suppressModelInvalidation.current) return
      if (account !== accountId || session !== liveSessionId || hermesLoginVersion(accountId) !== loginVersion) return
      setCurrentModel(undefined)
      if (!overviewReadsPaused(accountId)) read()
    })
    return () => { modelReadSeq.current++; unsubscribe() }
  }, [accountId, liveSessionId, target, typing, bot.hermesFace?.group, profileRuntime?.model, profileRuntime?.provider, readsPaused, loginVersion])
  // Seed the first render from the last completed read so a quick tab switch back shows data instead of an empty model row.
  const initialOverview = useRef(readsPaused ? undefined : readOverviewSnapshot(accountId)).current
  const [status, setStatus] = useState<HermesAuthStatus | null>(initialOverview?.status ?? null)
  const [models, setModels] = useState<HermesModelOption[]>(initialOverview?.models ?? [])
  const [catalog, setCatalog] = useState<HermesModelCatalog | undefined>(initialOverview?.catalog)
  const [catalogError, setCatalogError] = useState<string | undefined>(() => catalogErrorFor(initialOverview?.status, initialOverview?.catalog))
  const [customModels, setCustomModels] = useState<string[]>(() => loadSavedHermesModels())
  const [customInputOpen, setCustomInputOpen] = useState(false)
  const [customModelDraft, setCustomModelDraft] = useState('')
  const [savingModelOp, setSavingModelOp] = useState<PendingWriteOp>()
  const [modelConfirmState, setModelConfirmState] = useState<ScopedModelConfirmation>()
  const [errorState, setErrorState] = useState<ScopedError>()
  const currentAccount = useRef(accountId)
  currentAccount.current = accountId
  const latestRead = useRef(0)
  const modelWrite = useRef<PendingWriteOp | undefined>(undefined)

  const refresh = useCallback(async () => {
    const hermes = getBridge()?.hermes
    if (!hermes) return
    const read = ++latestRead.current
    setErrorState(undefined)
    if (readsPaused || overviewReadsPaused(accountId)) {
      setStatus(null)
      setModels([])
      setCatalog(undefined)
      setCatalogError(undefined)
      return
    }
    // A late reply from the previous login must not be applied, and must not be cached under the new login's version.
    const requestVersion = hermesLoginVersion(accountId)
    const current = () => currentAccount.current === accountId && latestRead.current === read &&
      !overviewReadsPaused(accountId) && hermesLoginVersion(accountId) === requestVersion
    const cached = readOverviewSnapshot(accountId)
    const cachedMatchesRuntime = Boolean(
      cached && (
        cached.status.authMode !== 'dashboard' ||
        (
          (!profileRuntime?.model || cached.catalog?.profileModel === profileRuntime.model) &&
          (!profileRuntime?.provider || cached.catalog?.profileProvider === profileRuntime.provider)
        )
      )
    )
    if (cached && cachedMatchesRuntime) {
      // Reopening the tab inside the freshness window reuses the last read instead of asking the gateway again.
      setStatus(cached.status)
      setModels(cached.models)
      setCatalog(cached.catalog)
      setCatalogError(catalogErrorFor(cached.status, cached.catalog))
      return
    }
    try {
      const saving = pendingApiModelWrite(accountId)
      const [statusRead, modelsRes] = await Promise.all([
        hermes.authStatus(accountId),
        hermes.rpc({ accountId, op: 'models' }).catch(() => ({ ok: false as const, status: 0, message: '' }))
      ])
      if (!current()) return
      // A remount can read the old model before the save finishes, then receive the model list later.
      const st = saving?.saved && statusRead.authMode !== 'dashboard' ? { ...statusRead, ...saving.saved } : statusRead
      const nextModels = modelsRes.ok && Array.isArray(modelsRes.data) ? modelsRes.data as HermesModelOption[] : undefined
      const dashboardCatalog = st.authMode === 'dashboard' && modelsRes.ok && isHermesModelCatalog(modelsRes.data)
        ? modelsRes.data
        : undefined
      setStatus(st)
      if (nextModels) setModels(nextModels)
      else if (dashboardCatalog) setModels([])
      setCatalog(dashboardCatalog)
      setCatalogError(catalogErrorFor(st, dashboardCatalog))
      // Only complete reads are cached; a failed or mismatched model list must not pin a broken overview.
      if (st.authMode === 'dashboard' ? Boolean(dashboardCatalog) : Boolean(nextModels)) {
        writeOverviewSnapshot(accountId, { status: st, models: nextModels ?? [], catalog: dashboardCatalog })
      }
    } catch (err) {
      if (current()) {
        const message = cleanSidebarError(err)
        setErrorState(message ? { accountId, version: requestVersion, message } : undefined)
      }
    }
  }, [accountId, readsPaused, profileRuntime?.model, profileRuntime?.provider])

  useEffect(() => {
    void refresh()
    return () => { latestRead.current++ }
  }, [refresh, loginVersion])

  const observeApiWrite = useCallback(async ({ token, version, result }: ApiModelWrite) => {
    const operation = { token, accountId, target: accountId, version }
    modelWrite.current = operation
    setSavingModelOp(operation)
    setErrorState(undefined)
    const current = () => currentAccount.current === accountId && hermesLoginVersion(accountId) === version &&
      modelWrite.current?.token === token
    try {
      const { saved, customModels } = await result
      if (!current()) return false
      if (customModels) setCustomModels(customModels)
      if (!overviewReadsPaused(accountId)) {
        setStatus(prev => prev?.accountId === accountId && prev.authMode !== 'dashboard' ? { ...prev, ...saved } : prev)
      }
      return true
    } catch (err) {
      if (current() && !overviewReadsPaused(accountId)) {
        const message = cleanSidebarError(err)
        setErrorState(message ? { accountId, version, message } : undefined)
      }
      return false
    } finally {
      if (modelWrite.current?.token === token) modelWrite.current = undefined
      setSavingModelOp(prev => (prev?.token === token ? undefined : prev))
    }
  }, [accountId])

  useEffect(() => {
    const write = pendingApiModelWrite(accountId)
    if (write && write.version === loginVersion) void observeApiWrite(write)
  }, [accountId, loginVersion, observeApiWrite])

  const handleModelChange = async (nextModel: string, provider?: string, custom = false) => {
    const trimmed = nextModel.trim()
    if (modelWrite.current?.target === accountId && modelWrite.current.version === loginVersion) return false
    const hermes = getBridge()?.hermes
    if (!hermes?.rpc || overviewReadsPaused(accountId)) return false
    const write = beginApiModelWrite(accountId, loginVersion, async () => {
      const res = await hermes.rpc({ accountId, op: 'setModel', model: trimmed, provider })
      if (!res.ok) throw new Error(res.message)
      const saved = res.data as Pick<HermesAuthStatus, 'model' | 'modelProvider' | 'handle'>
      const customModels = custom && hermesLoginVersion(accountId) === loginVersion
        ? persistSavedHermesModel(trimmed)
        : undefined
      return { saved, customModels }
    })
    if (!write) return false
    latestRead.current++
    return observeApiWrite(write)
  }

  const handleSaveCustomModel = async () => {
    const trimmed = customModelDraft.trim()
    if (!trimmed) return
    if (!(await handleModelChange(trimmed, undefined, true))) return
    setCustomModelDraft('')
    setCustomInputOpen(false)
  }

  useEffect(() => {
    setModelConfirmState(prev =>
      prev && (readsPaused || prev.accountId !== accountId || prev.target !== target || prev.version !== loginVersion)
        ? undefined
        : prev
    )
  }, [accountId, target, loginVersion, readsPaused])

  const dashboard = status?.authMode === 'dashboard'
  const savingModel = Boolean(
    savingModelOp &&
    savingModelOp.accountId === accountId &&
    savingModelOp.version === loginVersion &&
    (!dashboard || savingModelOp.target === target)
  )
  const modelConfirm = !readsPaused &&
    modelConfirmState &&
    modelConfirmState.accountId === accountId &&
    modelConfirmState.target === target &&
    modelConfirmState.version === loginVersion
    ? modelConfirmState
    : undefined
  const error = errorState && errorState.accountId === accountId && errorState.version === loginVersion &&
    (!errorState.target || errorState.target === target)
    ? errorState.message
    : undefined
  const defaultModel = { id: catalog?.profileModel || profileRuntime?.model || '',
    provider: catalog?.profileProvider || profileRuntime?.provider }
  const currentSessionModel = liveSessionId && currentModel?.sessionId === liveSessionId && currentModel?.accountId === accountId && currentModel.version === loginVersion
    ? currentModel.model : undefined
  const actualModel = currentSessionModel?.id ? currentSessionModel : undefined
  const actualEffort = currentSessionModel?.reasoningEffort
  const currentTarget = () => hermesLoginVersion(accountId) === loginVersion && !overviewReadsPaused(accountId) &&
    useBotStore.getState().bots.some(row => row.id === bot.id && row.activeAccountId === accountId && resolveSessionId(row) === sessionId)
  const enabledPending = modelPickerEnabled && pendingModel && !disabledModels[pendingModel.preferenceKey] ? pendingModel : undefined
  const selected = dashboard
    ? enabledPending || actualModel || (liveSessionId ? { id: '', provider: undefined } : defaultModel)
    : { id: status?.model || models[0]?.id || '', provider: status?.modelProvider }
  const options = new Map<string, HermesModelOption>()
  for (const model of dashboard ? catalog?.options ?? [] : models) {
    if (model.id) options.set(modelKey(model), model)
  }
  if (!dashboard) {
    for (const id of customModels) {
      if (!options.has(modelKey({ id }))) options.set(modelKey({ id }), { id })
    }
  }
  const disabledKeys = Object.fromEntries([...options.values()].map(model => [
    modelKey(model), disabledModels[hermesModelPreferenceKey(status?.baseUrl || '', model)]
  ]))

  const handleDashboardModelPick = async (model: HermesModelOption, confirmToken?: string) => {
    if (!currentTarget() || useBotStore.getState().typing[bot.id]) return
    const resolvedProvider = model.provider?.trim() || catalog?.profileProvider?.trim() || actualModel?.provider?.trim() || defaultModel.provider?.trim()
    if (!resolvedProvider) {
      setErrorState({ accountId, target, version: loginVersion, message: t('该模型缺少供应商信息，无法切换') })
      return
    }
    const normalized = { ...model, provider: resolvedProvider }
    const pendingPayload = {
      ...normalized,
      preferenceKey: hermesModelPreferenceKey(status?.baseUrl || '', normalized)
    }
    if (!liveSessionId) {
      setErrorState(undefined)
      setModelConfirmState(undefined)
      setPendingModel(target, pendingPayload)
      return
    }
    if (
      (modelWrite.current?.target === target && modelWrite.current.version === loginVersion) ||
      usePrefsStore.getState().reasoningWrites[target]?.version === loginVersion
    ) return
    const hermes = getBridge()?.hermes
    if (!hermes?.rpc) return
    const requestTarget = target
    const requestVersion = loginVersion
    const requestSessionId = liveSessionId
    const token = Symbol('session-model')
    const stillValid = () =>
      hermesLoginVersion(accountId) === requestVersion &&
      !overviewReadsPaused(accountId) &&
      useBotStore.getState().bots.some(row => row.id === bot.id && row.activeAccountId === accountId && resolveSessionId(row) === sessionId)
    modelWrite.current = { token, accountId, target: requestTarget, version: requestVersion }
    setSavingModelOp({ token, accountId, target: requestTarget, version: requestVersion })
    setErrorState(undefined)
    try {
      const res = await hermes.rpc({
        accountId,
        op: 'setSessionPolicy',
        sessionId: requestSessionId,
        model: { id: normalized.id, provider: resolvedProvider },
        ...(confirmToken ? { confirm: confirmToken } : {})
      })
      if (!stillValid()) return
      if (!res.ok) {
        setModelConfirmState(undefined)
        if (isUnsupportedSessionPolicyError(res)) {
          setPendingModel(requestTarget, pendingPayload)
          return
        }
        setErrorState({ accountId, target: requestTarget, version: requestVersion, message: formatPolicyError(res.message, t('切换模型失败')) })
        return
      }
      if (isModelSwitchConfirmation(res.data)) {
        setModelConfirmState({
          accountId,
          target: requestTarget,
          version: requestVersion,
          sessionId: requestSessionId,
          model: normalized,
          provider: resolvedProvider,
          confirmation: res.data
        })
        return
      }
      setModelConfirmState(undefined)
      const returned = res.data as Partial<HermesSessionModel> | undefined
      setPendingModel(requestTarget)
      modelReadSeq.current++
      suppressModelInvalidation.current = true
      try {
        invalidateHermesSessionModel(accountId, requestSessionId)
      } finally {
        suppressModelInvalidation.current = false
      }
      invalidateOverviewSnapshot(accountId)
      setCurrentModel(prev => {
        const base = prev?.accountId === accountId && prev.sessionId === requestSessionId && prev.version === requestVersion
          ? prev.model ?? undefined
          : undefined
        const next: HermesSessionModel = {
          ...(base ?? {}),
          ...(returned ?? {}),
          id: returned?.id || normalized.id,
          provider: returned?.provider || resolvedProvider,
          reasoningEffort: returned?.reasoningEffort ?? base?.reasoningEffort
        }
        return { accountId, sessionId: requestSessionId, version: requestVersion, model: next }
      })
    } catch (err) {
      if (stillValid()) {
        setModelConfirmState(undefined)
        setErrorState({ accountId, target: requestTarget, version: requestVersion, message: formatPolicyError(err, t('切换模型失败')) })
      }
    } finally {
      if (modelWrite.current?.token === token) modelWrite.current = undefined
      setSavingModelOp(prev => (prev?.token === token ? undefined : prev))
    }
  }

  const handleDashboardEffortChange = async (value: string) => {
    if (!isHermesReasoningEffort(value)) return
    if (!currentTarget() || useBotStore.getState().typing[bot.id]) return
    if (!liveSessionId) {
      setErrorState(undefined)
      setPendingEffort(target, value)
      return
    }
    if (modelWrite.current?.target === target && modelWrite.current.version === loginVersion) return
    const hermes = getBridge()?.hermes
    if (!hermes?.rpc) return
    const requestTarget = target
    const requestVersion = loginVersion
    const requestSessionId = liveSessionId
    const write = beginHermesReasoningWrite(requestTarget, requestVersion)
    if (!write) return
    setErrorState(undefined)
    try {
      const res = await hermes.rpc({
        accountId,
        op: 'setSessionPolicy',
        sessionId: requestSessionId,
        reasoningEffort: value
      })
      // Reconcile the original session's preset even when another session is open.
      // Only the visible session owns the component's read sequence and displayed model.
      const state = useBotStore.getState()
      if (hermesLoginVersion(accountId) !== requestVersion || overviewReadsPaused(accountId) ||
          state.deletedHermesSessions.get(accountId)?.has(requestSessionId) ||
          !state.bots.some(row => row.id === bot.id && row.activeAccountId === accountId && !row.hermesProfileMissing)) return
      if (!res.ok) {
        if (isUnsupportedSessionPolicyError(res)) {
          if (write.canReplacePreset()) setPendingEffort(requestTarget, value)
          return
        }
        if (!currentTarget() || !write.canReplacePreset()) return
        setErrorState({ accountId, target: requestTarget, version: requestVersion, message: formatPolicyError(res.message, t('切换思考深度失败')) })
        return
      }
      const returned = res.data as Partial<HermesSessionModel> | undefined
      if (write.canReplacePreset()) setPendingEffort(requestTarget)
      invalidateOverviewSnapshot(accountId)
      if (!currentTarget()) {
        invalidateHermesSessionModel(accountId, requestSessionId)
        return
      }
      modelReadSeq.current++
      suppressModelInvalidation.current = true
      try {
        invalidateHermesSessionModel(accountId, requestSessionId)
      } finally {
        suppressModelInvalidation.current = false
      }
      setCurrentModel(prev => {
        const base = prev?.accountId === accountId && prev.sessionId === requestSessionId && prev.version === requestVersion
          ? prev.model ?? undefined
          : undefined
        const next: HermesSessionModel = {
          ...(base ?? {}),
          ...(returned ?? {}),
          id: returned?.id || base?.id || defaultModel.id || '',
          provider: returned?.provider || base?.provider || defaultModel.provider,
          reasoningEffort: returned?.reasoningEffort ?? value
        }
        return { accountId, sessionId: requestSessionId, version: requestVersion, model: next }
      })
    } catch (err) {
      if (currentTarget() && write.canReplacePreset()) {
        setErrorState({ accountId, target: requestTarget, version: requestVersion, message: formatPolicyError(err, t('切换思考深度失败')) })
      }
    } finally {
      write.finish()
    }
  }

  return (
    <div className="px-4">
      <section aria-label={t('模型与思考设置')} className="space-y-2.5 py-4">
        <h2 className="mb-3 text-[13px] font-semibold text-ink">{t('模型设置')}</h2>
        {error && <p role="alert" className="text-[12px] text-status-error">{localizeText(error)}</p>}
        {catalogError && <p className="text-[12px] text-ink-secondary">{localizeText(catalogError)}</p>}
        <div className="flex items-center gap-1.5">
          <span className="flex shrink-0 items-center gap-1 text-[11.5px] text-ink-secondary">
            <Cpu className="size-3" aria-hidden />
            {dashboard ? t('模型') : t('Model')}
          </span>
          <div className="grid min-w-0 flex-1">
            <HermesModelPicker key={JSON.stringify([target, loginVersion])} label={t('选择会话模型')} models={[...options.values()]} selected={selected.id ? selected : undefined}
              disabled={!status?.signedIn || savingModel || savingEffort || !modelPickerEnabled || !options.size || (dashboard && typing)}
              title={dashboard && typing ? t('回复进行中，结束后可切换模型') : undefined}
              disabledKeys={disabledKeys}
              onPick={model => {
                if (!dashboard) { void handleModelChange(model.id, model.provider); return }
                void handleDashboardModelPick(model)
              }} />
          </div>
          {!dashboard && modelPickerEnabled && <button
            type="button"
            disabled={!status?.signedIn || savingModel}
            onClick={() => setCustomInputOpen((v) => !v)}
            className="shrink-0 rounded-full border border-line bg-surface px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-hover hover:text-ink"
            title={t('输入任意自定义模型 ID')}
          >
            {customInputOpen ? t('收起') : t('+ 自定义')}
          </button>}
        </div>

        {dashboard && (
          <div className="flex items-center gap-1.5">
            <span className="flex shrink-0 items-center gap-1 text-[11.5px] text-ink-secondary">
              <Sparkles className="size-3" aria-hidden />
              {t('思考深度')}
            </span>
            <Select
              key={JSON.stringify([target, loginVersion])}
              aria-label={t('思考深度')}
              value={pendingEffort ?? actualEffort ?? ''}
              placeholder={t('默认')}
              options={HERMES_REASONING_CHOICES.map(([value, label]) => ({ value, label: t(label) }))}
              onValueChange={value => {
                void handleDashboardEffortChange(value)
              }}
              disabled={!status?.signedIn || savingEffort || savingModel || typing}
              size="sm"
              className="min-w-0 flex-1"
            />
          </div>
        )}
        {!modelPickerEnabled && <p className="text-[11.5px] text-ink-secondary">{t('已关闭切换模型，可在设置 → 应用偏好中开启。')}</p>}
        {!dashboard && modelPickerEnabled && customInputOpen && (
          <div className="flex items-center gap-1.5">
            <input
              value={customModelDraft}
              disabled={savingModel}
              onChange={(e) => setCustomModelDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
                if (e.key === 'Enter') void handleSaveCustomModel()
              }}
              placeholder={t('输入已配置的模型 ID')}
              className="h-7 min-w-0 flex-1 rounded-lg border border-line bg-canvas px-2.5 font-mono text-[11.5px] text-ink outline-none placeholder:text-ink-muted"
            />
            <Button
              size="sm"
              variant="primary"
              disabled={savingModel || !customModelDraft.trim()}
              onClick={() => void handleSaveCustomModel()}
            >
              {t('应用')}
            </Button>
          </div>
        )}
      </section>
      {dashboard && sessionId && (
        <HermesContextOverview accountId={accountId} sessionId={sessionId}
          provider={currentSessionModel === undefined ? undefined : currentSessionModel?.provider || null} />
      )}
      <Dialog
        open={Boolean(modelConfirm)}
        onOpenChange={open => {
          if (!open && !savingModel) setModelConfirmState(undefined)
        }}
        title={modelConfirm ? modelSwitchConfirmTitle(modelConfirm.confirmation) : t('确认切换模型')}
        description={t('网关提示本次模型切换需要确认')}
        className="w-[min(92vw,460px)]"
        footer={
          <>
            <Button
              size="sm"
              variant="secondary"
              disabled={savingModel}
              onClick={() => setModelConfirmState(undefined)}
            >
              {t('取消')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={savingModel || !modelConfirm || typing}
              onClick={() => {
                if (!modelConfirm) return
                void handleDashboardModelPick(modelConfirm.model, modelConfirm.confirmation.confirmToken)
              }}
            >
              {savingModel ? t('正在切换…') : t('确认切换')}
            </Button>
          </>
        }
      >
        {modelConfirm && (
          <div className="space-y-3">
            <div className="flex items-center gap-2 rounded-lg border border-status-attention/30 bg-status-attention/8 px-3 py-2 text-[12px] text-ink">
              <AlertTriangle className="size-4 shrink-0 text-status-attention" aria-hidden />
              <span className="min-w-0 truncate font-mono text-[12px]">
                {modelConfirm.confirmation.targetProvider || modelConfirm.provider} / {modelConfirm.confirmation.targetModel || modelConfirm.model.id}
              </span>
            </div>
            <p className="whitespace-pre-wrap text-[12.5px] leading-relaxed text-ink-secondary [overflow-wrap:anywhere]">
              {modelConfirm.confirmation.message}
            </p>
            {typing && (
              <p className="text-[12px] text-status-attention-ink">{t('当前会话正在回复中，结束后可确认切换。')}</p>
            )}
          </div>
        )}
      </Dialog>
    </div>
  )
}

export function HermesSkillsSection({ accountId }: { accountId: string }) {
  const { data, loading, error, staleError, reload } = useGatewayData<HermesSkillItem[]>(accountId, 'skills')
  const skills = data ?? []

  return (
    <Section
      title={t('Skills')}
      count={skills.length || undefined}
      action={<RefreshButton loading={loading} onClick={() => void reload()} />}
    >
      {error && <p className="pb-1 text-[12px] text-status-error">{localizeText(error)}</p>}
      {staleError && !error && (
        <p role="status" className="pb-1 text-[11.5px] text-ink-muted">{t('{error}（当前显示上次读取的结果）', { error: localizeText(staleError) })}</p>
      )}
      {loading && !data && <EmptyLine>{t('Loading…')}</EmptyLine>}
      {data !== undefined && skills.length === 0 && (
        <EmptyLine>{t('No installed skills')}</EmptyLine>
      )}
      {skills.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {skills.map((skill) => (
            <li key={skill.name} className="rounded-lg border border-line bg-surface px-2.5 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium text-ink">
                  <Sparkles className="size-3 shrink-0 text-accent-600" aria-hidden />
                  <span className="truncate">{skill.name}</span>
                </span>
                {skill.category && (
                  <span className="shrink-0 rounded bg-hover px-1.5 py-0.5 text-[10px] text-ink-muted">
                    {skill.category}
                  </span>
                )}
              </div>
              {skill.description && (
                <p className="mt-0.5 line-clamp-2 text-[11.5px] leading-[16px] text-ink-secondary">
                  {skill.description}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </Section>
  )
}

export function HermesToolsetsSection({ accountId }: { accountId: string }) {
  const { data, loading, error, staleError, reload } = useGatewayData<HermesToolsetItem[]>(accountId, 'toolsets')
  const toolsets = data ?? []

  return (
    <Section
      title={t('Toolsets')}
      count={toolsets.filter((ts) => ts.enabled).length || undefined}
      action={<RefreshButton loading={loading} onClick={() => void reload()} />}
    >
      {error && <p className="pb-1 text-[12px] text-status-error">{localizeText(error)}</p>}
      {staleError && !error && (
        <p role="status" className="pb-1 text-[11.5px] text-ink-muted">{t('{error}（当前显示上次读取的结果）', { error: localizeText(staleError) })}</p>
      )}
      {loading && !data && <EmptyLine>{t('Loading…')}</EmptyLine>}
      {data !== undefined && toolsets.length === 0 && (
        <EmptyLine>{t('No toolsets reported')}</EmptyLine>
      )}
      {toolsets.length > 0 && (
        <ul className="flex flex-col gap-1.5">
          {toolsets.map((ts) => (
            <li key={ts.name} className="rounded-lg border border-line bg-surface px-2.5 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium text-ink">
                  <Wrench className="size-3 shrink-0 text-ink-secondary" aria-hidden />
                  <span className="truncate">{ts.label || ts.name}</span>
                </span>
                <span
                  className={cn(
                    'shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium',
                    ts.enabled
                      ? 'bg-status-online/15 text-status-online'
                      : 'bg-hover text-ink-muted'
                  )}
                >
                  {ts.enabled ? t('Enabled') : t('Off')}
                </span>
              </div>
              {ts.tools.length > 0 && (
                <p className="mt-1 truncate font-mono text-[10.5px] text-ink-muted">
                  {ts.tools.slice(0, 6).join(', ')}
                  {ts.tools.length > 6 ? ` +${ts.tools.length - 6}` : ''}
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
    </Section>
  )
}
