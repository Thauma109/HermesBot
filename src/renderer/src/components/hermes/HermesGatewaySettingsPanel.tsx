import { lazy, Suspense, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Plus, RefreshCw } from 'lucide-react'
import type { HermesAuthStatus, HermesMcpTestResult, HermesMcpToolsFilterResult, HermesModelCatalog, HermesSkillItem, HermesToolsetItem } from '@shared/ipc'
import {
  HERMES_PROFILE_SETTINGS, HERMES_REASONING_CHOICES, type HermesAuxiliaryModel, type HermesCapabilityKind, type HermesGatewayMcp,
  type HermesMcpToolsFilter, type HermesProfileModelSave, type HermesProfileModelUpdate, type HermesSettingValue, type HermesSettingValues
} from '@shared/hermesSettings'
import { Button } from '@/components/ui/Button'
import { SwitchPill } from '@/components/ui/Controls'
import { Select } from '@/components/ui/Select'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { localizeText, t } from '@/lib/i18n'
import { canSendFromAccount, canUseDashboardLogin } from '@/lib/selectors'
import { useBotStore } from '@/store/botStore'
import { hermesLoginVersion, useHermesLoginVersion } from '@/store/hermesLogin'
import { modelKey } from './providerModelGroups'
import { HermesModelPicker } from './HermesModelPicker'
import { GatewayFormDialog, gatewayTextarea } from './HermesGatewayFormDialog'
import { gatewayError as message, gatewayRpc as profileRpc } from './hermesGatewayData'
import { useGatewayData } from './useGatewayData'
import { publishMcpTools, saveCapability } from './gatewayCapabilityWrites'
import { primeProfileSettings, useProfileSettingsForm } from './hermesProfileSettings'
import { invalidateOverviewSnapshot } from './overviewReadCache'
import { subscribeUsageCacheEpoch, usageCacheEpoch } from './usageReadCache'
import { hermesModelPreferenceKey, usePrefsStore } from '@/store/prefsStore'

const HermesProviderPanel = lazy(() =>
  import('./HermesProviderPanel').then(({ HermesProviderPanel }) => ({ default: HermesProviderPanel }))
)
const HermesMessagingPanel = lazy(() =>
  import('./HermesMessagingPanel').then(({ HermesMessagingPanel }) => ({ default: HermesMessagingPanel }))
)
const HermesGatewayOperations = lazy(() =>
  import('./HermesGatewayOperations').then(({ HermesGatewayOperations }) => ({ default: HermesGatewayOperations }))
)
const HermesUsagePanel = lazy(() =>
  import('./HermesUsagePanel').then(({ HermesUsagePanel }) => ({ default: HermesUsagePanel }))
)
const HermesMcpOAuthSection = lazy(() =>
  import('./HermesMcpOAuthSection').then(({ HermesMcpOAuthSection }) => ({ default: HermesMcpOAuthSection }))
)
const HermesMcpOAuthDialog = lazy(() =>
  import('./HermesMcpOAuthDialog').then(({ HermesMcpOAuthDialog }) => ({ default: HermesMcpOAuthDialog }))
)
const HermesSkillsHubSection = lazy(() =>
  import('./HermesSkillsHubSection').then(({ HermesSkillsHubSection }) => ({ default: HermesSkillsHubSection }))
)
const HermesModelAliasSection = lazy(() =>
  import('./HermesModelAliasSection').then(({ HermesModelAliasSection }) => ({ default: HermesModelAliasSection }))
)
const HermesMoaSection = lazy(() =>
  import('./HermesMoaSection').then(({ HermesMoaSection }) => ({ default: HermesMoaSection }))
)
const SkillEditor = lazy(() =>
  import('./HermesCapabilityEditors').then(({ SkillEditor }) => ({ default: SkillEditor }))
)
const McpEditor = lazy(() =>
  import('./HermesCapabilityEditors').then(({ McpEditor }) => ({ default: McpEditor }))
)
const McpTestDialog = lazy(() =>
  import('./HermesCapabilityEditors').then(({ McpTestDialog }) => ({ default: McpTestDialog }))
)
const HermesToolsetConfigDialog = lazy(() =>
  import('./HermesToolsetConfigDialog').then(({ HermesToolsetConfigDialog }) => ({ default: HermesToolsetConfigDialog }))
)
const HermesTerminalAndComputerUseSection = lazy(() =>
  import('./HermesToolsetConfigDialog').then(({ HermesTerminalAndComputerUseSection }) => ({ default: HermesTerminalAndComputerUseSection }))
)
const HermesFallbackProvidersSection = lazy(() =>
  import('./HermesFallbackProvidersSection').then(({ HermesFallbackProvidersSection }) => ({ default: HermesFallbackProvidersSection }))
)

const tabs = [
  { id: 'models', label: '模型' },
  { id: 'providers', label: '供应商' },
  { id: 'config', label: '运行与偏好' },
  { id: 'skills', label: 'Skills' },
  { id: 'toolsets', label: '工具集' },
  { id: 'mcp', label: 'MCP' },
  { id: 'channels', label: '消息渠道' },
  { id: 'operations', label: '运维' },
  { id: 'usage', label: '用量' }
] as const

const inputClass = 'input-surface min-w-0 px-2.5 py-1.5 text-[13px]'
const cardClass = 'card-surface overflow-hidden'
const rowClass = 'flex flex-wrap items-center justify-between gap-x-6 gap-y-2 px-4 py-3'

function ErrorLine({ children }: { children: ReactNode }) {
  return <p role="alert" className="text-[13px] text-status-error">{typeof children === 'string' ? localizeText(children) : children}</p>
}

function Refresh({ loading, onClick }: { loading: boolean; onClick: () => void }) {
  return <Button size="sm" variant="secondary" disabled={loading} onClick={onClick}>
    <RefreshCw size={14} className={loading ? 'animate-spin' : undefined} />{t('刷新')}
  </Button>
}

function ProfileConfig({ accountId }: { accountId: string }) {
  const version = useHermesLoginVersion(accountId)
  return <ProfileConfigForm key={version} accountId={accountId} version={version} />
}

function ProfileConfigForm({ accountId, version }: { accountId: string; version: number }) {
  const { data, loading, error, staleError, reload } = useProfileSettingsForm(accountId, version)
  const [draft, setDraft] = useState<Record<string, { before: HermesSettingValue; value: HermesSettingValue }>>({})
  const [filter, setFilter] = useState('')
  const [saving, setSaving] = useState(false)
  const [saveMessage, setSaveMessage] = useState('')
  const [saveError, setSaveError] = useState('')
  const search = filter.trim().toLowerCase()
  const visibleSections = HERMES_PROFILE_SETTINGS.map(section => ({
    ...section, fields: section.fields.filter(field => (Object.hasOwn(data ?? {}, field.key) || Object.hasOwn(draft, field.key)) &&
      `${section.title} ${t(section.title)} ${field.label} ${t(field.label)} ${field.key}`.toLowerCase().includes(search))
  })).filter(section => section.fields.length)
  // Preserve what the user actually saw when each change started. Background
  // refreshes may update untouched fields but must not rebase pending edits.
  const changed = Object.entries(draft).filter(([key, edit]) => edit.value !== data?.[key])
  const changes = Object.fromEntries(changed.map(([key, edit]) => [key, edit.value]))
  const before = Object.fromEntries(changed.map(([key, edit]) => [key, edit.before]))

  const update = (key: string, value: HermesSettingValue) => {
    setSaveMessage('')
    setSaveError('')
    if (!data) return
    setDraft(current => {
      const next = { ...current }
      if (value === data[key]) delete next[key]
      else next[key] = { before: current[key] ? current[key].before : data[key], value }
      return next
    })
  }
  const save = async () => {
    if (!data || saving || !Object.keys(changes).length || hermesLoginVersion(accountId) !== version) return
    setSaving(true)
    setSaveError('')
    setSaveMessage('')
    try {
      const confirmed = await profileRpc<HermesSettingValues>({ accountId, op: 'saveProfileSettings', before, changes })
      if (hermesLoginVersion(accountId) !== version) return
      primeProfileSettings(accountId, version, confirmed)
      setDraft({})
      setSaveMessage(t('已保存并读取网关设置'))
    } catch (err) {
      setSaveError(message(err))
    } finally { setSaving(false) }
  }

  return (
    <form className="space-y-4" onSubmit={event => { event.preventDefault(); void save() }}>
      <div className="flex items-center justify-between gap-3">
        <input type="search" aria-label={t('搜索网关配置')} placeholder={t('搜索配置')} className={inputClass}
          value={filter} onChange={event => setFilter(event.target.value)} />
        <div className="flex gap-2">
          <Refresh loading={loading || saving} onClick={() => { setDraft({}); setSaveError(''); setSaveMessage(''); void reload() }} />
          <Button size="sm" variant="primary" type="submit" disabled={loading || saving || !Object.keys(changes).length}>
            {saving ? t('正在保存…') : t('保存到网关')}
          </Button>
        </div>
      </div>
      {saveMessage && <p className="text-[13px] text-ink-secondary" role="status">{localizeText(saveMessage)}</p>}
      {(saveError || error) && <ErrorLine>{saveError || error}</ErrorLine>}
      {staleError && !saveError && <p role="status" className="text-[12px] text-ink-muted">{t('{error}（当前显示上次读取的结果）', { error: localizeText(staleError) })}</p>}
      {data && Object.keys(data).length === 0 && <p className="text-sm text-ink-secondary">{t('此网关暂未提供可编辑的设置。')}</p>}
      {search && data && !visibleSections.length && <p className="text-sm text-ink-secondary">{t('没有匹配的配置。')}</p>}
      {visibleSections.map(section => {
        return (
          <section key={section.title} className={cardClass}>
            <h2 className="border-b border-line px-4 py-2.5 text-[13px] font-semibold text-ink">{t(section.title)}</h2>
            <fieldset className="divide-y divide-line" disabled={loading || saving}>
              {section.fields.map(field => {
                const value = Object.hasOwn(draft, field.key) ? draft[field.key].value : data?.[field.key]
                const fieldLabel = t(field.label)
                return (
                  <div key={field.key} className={rowClass}>
                    <label htmlFor={'hermes-setting-' + field.key} className="text-[13px] font-medium text-ink">{fieldLabel}</label>
                    {field.kind === 'boolean' ? (
                      <SwitchPill size="sm" aria-label={fieldLabel} checked={value === true}
                        disabled={loading || saving} onCheckedChange={next => update(field.key, next)} />
                    ) : field.kind === 'choice' ? (
                      <Select id={'hermes-setting-' + field.key} aria-label={fieldLabel} size="sm" className="w-44"
                        value={String(value ?? '')} disabled={loading || saving} onValueChange={next => update(field.key, next)}
                        options={[
                          ...(!field.choices.some(([key]) => key === value) ? [{ value: String(value ?? ''), label: String(value ?? '') }] : []),
                          ...field.choices.map(([key, label]) => ({ value: key, label: t(label) }))
                        ]} />
                    ) : field.kind === 'number' ? (
                      <input id={'hermes-setting-' + field.key} type="number" className={cn(inputClass, 'w-32')} min={field.min} max={field.max}
                        step={field.whole ? 1 : 'any'} required={!field.nullable} placeholder={field.nullable ? t('默认') : undefined}
                        value={typeof value === 'number' ? value : ''} onChange={event =>
                          update(field.key, event.target.value ? event.target.valueAsNumber : null)} />
                    ) : field.kind === 'string-list' ? (
                      <textarea id={'hermes-setting-' + field.key} className={cn(inputClass, 'min-h-20 w-full max-w-sm resize-y py-2 font-mono')}
                        placeholder={field.placeholder ? t(field.placeholder) : undefined} value={String(value ?? '')}
                        onChange={event => update(field.key, event.target.value)} />
                    ) : (
                      <input id={'hermes-setting-' + field.key} className={cn(inputClass, 'w-56')} value={String(value ?? '')}
                        onChange={event => update(field.key, event.target.value)} />
                    )}
                  </div>
                )
              })}
            </fieldset>
          </section>
        )
      })}
    </form>
  )
}

const auxiliaryLabels: Record<string, string> = {
  vision: '图像理解', compression: '上下文压缩', session_search: '会话搜索',
  web_extract: '网页提取', approval: '审批判断', delegation: '子代理委派',
  title_generation: '生成会话标题', voice_chat: '语音对话'
}

const auxReasoningOptions = [
  { value: '', label: '继承主模型' },
  ...HERMES_REASONING_CHOICES.map(([value, label]) => ({ value, label }))
]

// Saving a route can outlive its settings tab. Serialize edits to that task
// across remounts, without blocking other Profiles, tasks or a new login.
const pendingAuxiliaryWrites = new Set<string>()
const auxiliaryWriteListeners = new Set<() => void>()
function subscribeAuxiliaryWrites(listener: () => void) {
  auxiliaryWriteListeners.add(listener)
  return () => { auxiliaryWriteListeners.delete(listener) }
}

function ModelSlot({ accountId, slot, catalog, disabledKeys, reload, refreshing }: {
  accountId: string
  slot: HermesAuxiliaryModel
  catalog: HermesModelCatalog
  disabledKeys: Record<string, boolean>
  refreshing?: boolean
  reload: () => Promise<{ provider?: string; model?: string; reasoningEffort?: string | null } | undefined>
}) {
  const [choice, setChoice] = useState('')
  const [effortDraft, setEffortDraft] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [warning, setWarning] = useState('')
  const [error, setError] = useState('')
  const [saved, setSaved] = useState(false)
  const main = slot.task === ''
  const version = useHermesLoginVersion(accountId)
  const scope = JSON.stringify([accountId, version, slot.task])
  const pending = useSyncExternalStore(subscribeAuxiliaryWrites, () => pendingAuxiliaryWrites.has(scope))
  const selected = modelKey({ id: slot.model, provider: slot.provider })
  const automatic = modelKey({ id: '', provider: 'auto' })
  const models = catalog.options
  const picked = models.find(model => modelKey(model) === choice) || { id: choice === automatic ? t('自动选择') : slot.model, provider: slot.provider }
  const model = models.find(option => modelKey(option) === choice)
  const currentEffort = slot.reasoningEffort ?? ''
  const effectiveEffort = effortDraft !== undefined ? effortDraft : currentEffort
  const effortChanged = !main && effortDraft !== undefined && effortDraft !== currentEffort
  const modelChanged = Boolean(choice && !disabledKeys[choice] && (model?.provider || (!main && choice === automatic)))
  const canApply = !pending && !refreshing && (modelChanged || effortChanged)
  const title = main ? t('Bot 默认模型') : slot.label || (auxiliaryLabels[slot.task] ? t(auxiliaryLabels[slot.task]) : slot.task)

  const save = async (confirmed: boolean) => {
    if (!canApply || pendingAuxiliaryWrites.has(scope) || hermesLoginVersion(accountId) !== version) return
    if (!main) {
      pendingAuxiliaryWrites.add(scope)
      for (const notify of auxiliaryWriteListeners) notify()
    }
    const targetProvider = modelChanged ? (model?.provider ?? 'auto') : (slot.provider || 'auto')
    const targetModel = modelChanged ? (model?.id ?? '') : slot.model
    setBusy(true)
    setError('')
    setWarning('')
    setSaved(false)
    try {
      let reply: HermesProfileModelSave
      if (!main && effortChanged) {
        // The gateway requires a full route even for an effort-only change.
        // Recheck it after any earlier write instead of submitting a stale model.
        if (!modelChanged) {
          const latest = await reload()
          if (hermesLoginVersion(accountId) !== version) return
          if (!latest || latest.provider !== slot.provider || latest.model !== slot.model) {
            setError(t('辅助模型已更改或暂时无法确认，请核对模型后重新应用推理强度。'))
            return
          }
        }
        reply = await profileRpc<HermesProfileModelSave>({
          accountId,
          op: 'setAuxiliaryModel',
          task: slot.task,
          provider: targetProvider,
          model: targetModel,
          reasoningEffort: effectiveEffort ? effectiveEffort : null,
          confirmed
        })
      } else {
        const selection: HermesProfileModelUpdate = {
          slot: main ? 'main' : 'auxiliary',
          ...(main ? {} : { task: slot.task }),
          model: targetModel,
          provider: targetProvider,
          confirmed
        }
        reply = await profileRpc<HermesProfileModelSave>({ accountId, op: 'saveProfileModel', selection })
      }
      if (hermesLoginVersion(accountId) !== version) return
      if (reply.warning) setWarning(reply.warning)
      if (reply.applied) {
        const current = await reload()
        const modelVerified = current && current.provider === reply.provider && current.model === reply.model
        const effortVerified = !effortChanged || current?.reasoningEffort === (effectiveEffort || null)
        if (!modelVerified || !effortVerified) {
          setError(modelVerified ? t('读回的推理强度与所选值不一致，请刷新核对或重试。') : t('网关已接受保存，读回的模型尚未确认。'))
          return
        }
        setChoice('')
        setEffortDraft(undefined)
        setSaved(true)
      }
    } catch (err) { setError(message(err)) }
    finally {
      if (pendingAuxiliaryWrites.delete(scope)) {
        for (const notify of auxiliaryWriteListeners) notify()
      }
      setBusy(false)
    }
  }

  return (
    <div className="px-4 py-3">
      <div className={cn(
        'grid items-center gap-2',
        main ? 'sm:grid-cols-[minmax(9rem,1fr)_minmax(10rem,1.25fr)_auto]' : 'sm:grid-cols-[minmax(8rem,1fr)_minmax(10rem,1.25fr)_8.5rem_auto]'
      )}>
        <p className="text-[13px] font-medium text-ink">{title}</p>
        <HermesModelPicker label={title} selected={picked.id ? picked : undefined} models={models}
          disabledKeys={disabledKeys} onPick={model => {
            const value = modelKey(model)
            setChoice(value === selected ? '' : value)
            setWarning('')
            setSaved(false)
          }} disabled={busy} />
        {!main && (
          <Select
            aria-label={t('{title} 推理强度', { title })}
            size="sm"
            value={effectiveEffort}
            disabled={busy}
            options={auxReasoningOptions.map(opt => ({ value: opt.value, label: t(opt.label) }))}
            onValueChange={next => {
              setEffortDraft(next === currentEffort ? undefined : next)
              setWarning('')
              setSaved(false)
            }}
          />
        )}
        <Button size="sm" variant="secondary" disabled={busy || !canApply} onClick={() => void save(Boolean(warning))}>
          {busy || pending ? t('正在保存…') : warning ? t('确认更换') : t('应用')}
        </Button>
      </div>
      {!main && choice !== automatic && selected !== automatic &&
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setChoice(automatic); setWarning(''); setSaved(false) }}>{t('使用自动选择')}</Button>}
      {saved && <p role="status" className="mt-1 text-xs text-ink-secondary">{t('已从网关重新读取')}</p>}
      {warning && <p role="status" className="mt-2 text-xs text-ink-secondary">{localizeText(warning)}</p>}
      {error && <ErrorLine>{error}</ErrorLine>}
    </div>
  )
}

function ProfileModels({ accountId, baseUrl }: { accountId: string; baseUrl: string }) {
  const catalog = useGatewayData<HermesModelCatalog>(accountId, 'models')
  // One response for route and effort avoids combining different versions
  // of the same gateway resource.
  const auxiliary = useGatewayData<HermesAuxiliaryModel[]>(accountId, 'listAuxiliaryModels')
  const auxiliarySlots = auxiliary.data ?? []
  const data = catalog.data
  const disabledModels = usePrefsStore(state => state.disabledHermesModels)
  const setModelEnabled = usePrefsStore(state => state.setHermesModelEnabled)
  const disabledKeys = Object.fromEntries((data?.options ?? []).map(model =>
    [modelKey(model), Boolean(disabledModels[hermesModelPreferenceKey(baseUrl, model)])]))
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-[13px] text-ink-secondary">{t('默认模型用于此 Bot 的新会话。')}</p>
        {data && <HermesModelPicker models={data.options} label={t('管理可选模型')} disabledKeys={disabledKeys}
          onToggle={(model, enabled) => setModelEnabled(hermesModelPreferenceKey(baseUrl, model), enabled)} />}
        <Refresh loading={catalog.loading || auxiliary.loading} onClick={() => { void catalog.reload(); void auxiliary.reload() }} />
      </div>
      {(catalog.error || auxiliary.error) && <ErrorLine>{catalog.error || auxiliary.error}</ErrorLine>}
      {(catalog.staleError || auxiliary.staleError) && (
        <p role="status" className="text-[12px] text-ink-muted">
          {t('{error}（当前显示上次读取的结果）', { error: localizeText(catalog.staleError || auxiliary.staleError || '') })}
        </p>
      )}
      {data && (
        <>
          <section className={cardClass}>
            <ModelSlot accountId={accountId} catalog={data} disabledKeys={disabledKeys}
              slot={{ task: '', provider: data.profileProvider || '', model: data.profileModel || '' }}
              reload={async () => {
                invalidateOverviewSnapshot(accountId)
                const updated = await catalog.reload()
                return updated && { provider: updated.profileProvider, model: updated.profileModel }
              }} />
          </section>
          {!!auxiliarySlots.length && <section className={cn(cardClass, 'divide-y divide-line')}>
            <h2 className="px-4 py-2.5 text-[13px] font-semibold text-ink">{t('辅助模型')}</h2>
            {auxiliarySlots.map(slot => <ModelSlot key={slot.task} accountId={accountId} slot={slot} catalog={data} disabledKeys={disabledKeys}
              refreshing={auxiliary.loading || Boolean(auxiliary.staleError)}
              reload={async () => (await auxiliary.reload())?.find(updated => updated.task === slot.task)} />)}
          </section>}
        </>
      )}
      <Suspense fallback={null}>
        <HermesFallbackProvidersSection accountId={accountId} />
      </Suspense>
      <Suspense fallback={null}>
        <HermesModelAliasSection accountId={accountId} onSaved={() => { invalidateOverviewSnapshot(accountId); void catalog.reload(true) }} />
      </Suspense>
      <Suspense fallback={null}>
        <HermesMoaSection accountId={accountId} models={data?.options ?? []} />
      </Suspense>
    </div>
  )
}

type Capability = {
  name: string
  label?: string
  enabled?: boolean
  description?: string
  configured?: boolean
  plugin?: string
  locked?: boolean
  tools?: string[] | HermesMcpToolsFilter | null
}

function mcpToolsFilterOf(tools?: string[] | HermesMcpToolsFilter | null): HermesMcpToolsFilter | null | undefined {
  if (tools === null) return null
  if (!tools || Array.isArray(tools)) return undefined
  return tools
}

function parseToolNameList(raw: string): string[] {
  return [...new Set(raw.split(/[\n,]+/).map(item => item.trim()).filter(Boolean))]
}

function McpToolsFilterDialog({
  accountId,
  serverName,
  initialFilter,
  onClose,
  onSaved
}: {
  accountId: string
  serverName: string
  initialFilter?: HermesMcpToolsFilter | null
  onClose: () => void
  onSaved: (tools: HermesMcpToolsFilter | null) => void
}) {
  const initialMode = initialFilter?.include ? 'include' : initialFilter?.exclude?.length ? 'exclude' : 'all'
  const [mode, setMode] = useState<'all' | 'include' | 'exclude'>(initialMode)
  const [rawTools, setRawTools] = useState(
    (initialMode === 'include' ? initialFilter?.include : initialMode === 'exclude' ? initialFilter?.exclude : [])?.join('\n') ?? ''
  )
  const parsed = parseToolNameList(rawTools)
  const submit = async () => {
    const result = await profileRpc<HermesMcpToolsFilterResult>({
      accountId,
      op: 'updateMcpServerTools',
      name: serverName,
      include: mode === 'include' ? parsed : null,
      exclude: mode === 'exclude' ? parsed : null
    })
    onSaved(result.tools)
  }
  return (
    <GatewayFormDialog
      title={t('MCP 工具过滤')}
      scope={serverName}
      label={t('保存过滤规则')}
      disabled={mode === 'exclude' && parsed.length === 0}
      onClose={onClose}
      submit={submit}
    >
      <div className="grid gap-1.5">
        <span>{t('过滤模式')}</span>
        <Select
          aria-label={t('过滤模式')}
          value={mode}
          onValueChange={value => {
            if (value === 'all' || value === 'include' || value === 'exclude') setMode(value)
          }}
          options={[
            { value: 'all', label: t('全部工具（不过滤）') },
            { value: 'include', label: t('仅允许指定工具 (include)') },
            { value: 'exclude', label: t('排除指定工具 (exclude)') }
          ]}
        />
      </div>
      {mode !== 'all' && (
        <label className="grid gap-1.5">
          <span>{mode === 'include' ? t('允许的工具名（每行或逗号分隔）') : t('排除的工具名（每行或逗号分隔）')}</span>
          <textarea
            rows={5}
            aria-label={t('工具名称列表')}
            className={gatewayTextarea}
            value={rawTools}
            spellCheck={false}
            placeholder={t('例如：read_file\nsearch_issues')}
            onChange={event => setRawTools(event.target.value)}
          />
          <span className="text-[11px] text-ink-muted">
            {mode === 'include'
              ? t('仅保留列表中的工具；留空表示允许 0 个工具。')
              : t('隐藏列表中的工具，其余工具保持可用。')}
          </span>
        </label>
      )}
    </GatewayFormDialog>
  )
}

export function ProfileCapabilities({ accountId, kind }: { accountId: string; kind: HermesCapabilityKind }) {
  const op = kind === 'mcp' ? 'mcpServers' : kind
  const { data, loading, error, staleError, reload, writeNotice, loginVersion } =
    useGatewayData<(HermesSkillItem | HermesToolsetItem | HermesGatewayMcp)[]>(accountId, op)
  const [filter, setFilter] = useState('')
  const [testingName, setTestingName] = useState('')
  const [saveError, setSaveError] = useState('')
  const [editor, setEditor] = useState<'create' | HermesSkillItem>()
  const [removeMcp, setRemoveMcp] = useState('')
  const [mcpRefreshKey, setMcpRefreshKey] = useState(0)
  const [pendingMcpOAuth, setPendingMcpOAuth] = useState('')
  const [mcpTest, setMcpTest] = useState<{ name: string; result: HermesMcpTestResult }>()
  const [mcpToolsTarget, setMcpToolsTarget] = useState<{ name: string; tools?: HermesMcpToolsFilter | null }>()
  const [toolsetConfigTarget, setToolsetConfigTarget] = useState<{ name: string; label?: string }>()
  const rows: Capability[] = data ?? []
  const visible = rows.filter(row => (row.name + ' ' + (row.label ?? '')).toLowerCase().includes(filter.trim().toLowerCase()))

  const change = (name: string, field: 'enabled' | 'locked', value: boolean) => {
    setSaveError('')
    void saveCapability({ accountId, version: loginVersion, kind, rows, name, field, value })
  }
  const testMcp = async (name: string) => {
    if (testingName) return
    setTestingName(name)
    setSaveError('')
    try {
      const result = await profileRpc<HermesMcpTestResult>({ accountId, op: 'testMcpServer', name })
      setMcpTest({ name, result })
    } catch (err) {
      setSaveError(message(err))
    } finally {
      setTestingName('')
    }
  }
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap justify-between gap-2">
        <input className={cn(inputClass, 'w-56')} placeholder={t('筛选名称')} aria-label={t('筛选名称')} value={filter}
          onChange={event => setFilter(event.target.value)} />
        <div className="flex shrink-0 gap-2">
          <Refresh loading={loading} onClick={() => { setSaveError(''); void reload() }} />
          {kind !== 'toolsets' && <Button size="sm" variant="primary" disabled={loading || Boolean(error)}
            onClick={() => setEditor('create')}><Plus />{kind === 'skills' ? t('新建 Skill') : t('添加服务')}</Button>}
        </div>
      </div>
      {(saveError || error) && <ErrorLine>{saveError || error}</ErrorLine>}
      {staleError && !saveError && <p role="status" className="text-[12px] text-ink-muted">{t('{error}（当前显示上次读取的结果）', { error: localizeText(staleError) })}</p>}
      {writeNotice && <ErrorLine>{writeNotice}</ErrorLine>}
      {loading && !data && <p role="status" className="text-[13px] text-ink-secondary">{t('正在读取网关列表…')}</p>}
      {!!visible.length && <ul className={cn(cardClass, 'divide-y divide-line')}>
        {visible.map(row => (
          <li key={row.name} className={rowClass}>
            <div className="min-w-[200px] flex-1 basis-52">
              <p className="break-words text-[13px] font-medium text-ink">{row.label || row.name}</p>
              {row.description && <p className="mt-0.5 line-clamp-2 text-xs text-ink-secondary">{row.description}</p>}
              {row.configured === false && <p className="mt-0.5 text-xs text-ink-secondary">{t('网关报告此工具集尚未配置')}</p>}
              {row.plugin && <p className="mt-0.5 text-xs text-ink-secondary">{t('由插件管理 · {plugin}', { plugin: row.plugin })}</p>}
              {kind === 'mcp' && (() => {
                const activeFilter = mcpToolsFilterOf(row.tools)
                if (!activeFilter) return null
                if (Array.isArray(activeFilter.include)) {
                  return <p className="mt-0.5 text-xs text-ink-secondary">{t('工具过滤：仅允许 {count} 个工具', { count: activeFilter.include.length })}</p>
                }
                if (Array.isArray(activeFilter.exclude) && activeFilter.exclude.length > 0) {
                  return <p className="mt-0.5 text-xs text-ink-secondary">{t('工具过滤：已排除 {count} 个工具', { count: activeFilter.exclude.length })}</p>
                }
                return null
              })()}
            </div>
            {kind === 'skills' && <div className="flex shrink-0 flex-wrap gap-1">
              <Button size="sm" variant="ghost" onClick={() => setEditor({
                name: row.name, enabled: row.enabled === true, locked: row.locked
              })}>{t('查看 SKILL.md')}</Button>
              <Button size="sm" variant="ghost" onClick={() => change(row.name, 'locked', !row.locked)}>
                {row.locked ? t('解锁') : t('锁定')}
              </Button>
            </div>}
            {kind === 'toolsets' && <div className="flex shrink-0 flex-wrap gap-1">
              <Button size="sm" variant="ghost" onClick={() => setToolsetConfigTarget({ name: row.name, label: row.label })}>{t('配置')}</Button>
            </div>}
            {kind === 'mcp' && <div className="flex shrink-0 flex-wrap gap-1">
              <Button size="sm" variant="ghost" onClick={() => setMcpToolsTarget({
                name: row.name,
                tools: mcpToolsFilterOf(row.tools)
              })}>{t('工具过滤')}</Button>
              <Button size="sm" variant="ghost" disabled={Boolean(testingName)} onClick={() => void testMcp(row.name)}>
                {testingName === row.name ? t('测试中…') : t('连接测试')}
              </Button>
              {!row.plugin && <Button size="sm" variant="danger" onClick={() => setRemoveMcp(row.name)}>{t('移除')}</Button>}
            </div>}
            <label className="flex shrink-0 items-center gap-2 whitespace-nowrap text-xs text-ink-secondary">
              {row.enabled ? t('已启用') : t('已停用')}
              <input type="checkbox" aria-label={row.label || row.name} checked={row.enabled === true}
                disabled={!!row.plugin || !!error}
                className="size-4 accent-accent-600" onChange={event => change(row.name, 'enabled', event.target.checked)} />
            </label>
          </li>
        ))}
      </ul>}
      {data && !error && visible.length === 0 && <p className="text-[13px] text-ink-secondary">
        {rows.length ? t('没有符合条件的项目。') : t('网关未返回任何项目。')}
      </p>}
      {kind === 'toolsets' && (
        <Suspense fallback={null}>
          <HermesTerminalAndComputerUseSection accountId={accountId} />
        </Suspense>
      )}
      {kind === 'toolsets' && toolsetConfigTarget && (
        <Suspense fallback={null}>
          <HermesToolsetConfigDialog
            accountId={accountId}
            toolsetName={toolsetConfigTarget.name}
            toolsetLabel={toolsetConfigTarget.label}
            onClose={() => setToolsetConfigTarget(undefined)}
            onSaved={() => void reload(true)}
          />
        </Suspense>
      )}
      {kind === 'mcp' && (
        <Suspense fallback={null}>
          <HermesMcpOAuthSection accountId={accountId} refreshKey={mcpRefreshKey} onAuthorized={() => void reload(true)} />
        </Suspense>
      )}
      {kind === 'skills' && (
        <Suspense fallback={null}>
          <HermesSkillsHubSection accountId={accountId} onChanged={() => void reload(true)} />
        </Suspense>
      )}
      {kind === 'skills' && editor && (
        <Suspense fallback={null}>
          <SkillEditor accountId={accountId} skill={editor === 'create' ? undefined : editor}
            onClose={() => setEditor(undefined)} onSaved={() => void reload(true)} />
        </Suspense>
      )}
      {kind === 'mcp' && editor && (
        <Suspense fallback={null}>
          <McpEditor
            accountId={accountId}
            onClose={() => setEditor(undefined)}
            onSaved={() => {
              setMcpRefreshKey(count => count + 1)
              void reload(true)
            }}
            onAddedOAuth={name => setPendingMcpOAuth(name)}
          />
        </Suspense>
      )}
      {kind === 'mcp' && pendingMcpOAuth && (
        <Suspense fallback={null}>
          <HermesMcpOAuthDialog
            accountId={accountId}
            serverName={pendingMcpOAuth}
            onClose={() => setPendingMcpOAuth('')}
            onAuthorized={() => {
              setMcpRefreshKey(count => count + 1)
              void reload(true)
            }}
          />
        </Suspense>
      )}
      {mcpTest && (
        <Suspense fallback={null}>
          <McpTestDialog {...mcpTest} onClose={() => setMcpTest(undefined)} />
        </Suspense>
      )}
      {mcpToolsTarget && (
        <McpToolsFilterDialog
          accountId={accountId}
          serverName={mcpToolsTarget.name}
          initialFilter={mcpToolsTarget.tools}
          onClose={() => setMcpToolsTarget(undefined)}
          onSaved={tools => {
            if (hermesLoginVersion(accountId) !== loginVersion) return
            publishMcpTools(accountId, loginVersion, rows, mcpToolsTarget.name, tools)
            void reload(true)
          }}
        />
      )}
      {removeMcp && <GatewayFormDialog title={t('移除 MCP 服务')} scope={removeMcp} label={t('移除服务')} danger onClose={() => setRemoveMcp('')}
        submit={async () => {
          await profileRpc({ accountId, op: 'removeMcpServer', name: removeMcp })
          setMcpRefreshKey(count => count + 1)
          await reload(true)
        }}>
        <p>{t('当前 Profile 将移除此服务的配置。')}</p>
      </GatewayFormDialog>}
    </div>
  )
}

export function HermesGatewaySettingsPanel() {
  const bots = useBotStore(state => state.bots)
  const storeAccounts = useBotStore(state => state.accounts)
  const active = useBotStore(state => state.bots.find(bot => bot.id === state.selectedBotId)?.activeAccountId)
  const epoch = useSyncExternalStore(subscribeUsageCacheEpoch, usageCacheEpoch, usageCacheEpoch)
  const [eventTick, setEventTick] = useState(0)
  const listVersion = `${epoch}:${eventTick}`
  const [list, setList] = useState<{ version: string; accounts?: HermesAuthStatus[]; error?: string }>()
  const { accounts, error } = list?.version === listVersion ? list : {}
  const [selection, setSelection] = useState('')
  const [gateway, setGateway] = useState('')
  const [tab, setTab] = useState<(typeof tabs)[number]['id']>('models')
  useEffect(() => {
    const stop = getBridge()?.hermes?.onEvent?.(event => {
      if (event.type === 'login' || event.type === 'authExpired') {
        setEventTick(tick => tick + 1)
      }
    })
    return () => { stop?.() }
  }, [])
  useEffect(() => {
    const bridge = getBridge()?.hermes
    if (!bridge) { setList({ version: listVersion, accounts: [] }); return }
    let disposed = false
    bridge.listAccounts().then(accounts => {
      if (!disposed) setList({ version: listVersion, accounts: accounts.filter(row => row.authMode === 'dashboard') })
    }).catch(err => { if (!disposed) setList({ version: listVersion, error: message(err) }) })
    return () => { disposed = true }
  }, [listVersion])
  const gateways = useMemo(() => {
    const groups = new Map<string, HermesAuthStatus>()
    for (const account of accounts ?? []) {
      const key = account.dashboardGroup || account.accountId
      if (!groups.has(key) || account.dashboardProfile === 'default') groups.set(key, account)
    }
    return [...groups].map(([value, account]) => ({
      value,
      label: [account.dashboardUser, account.displayName || 'Hermes'].filter(Boolean).join(' · '),
      description: account.baseUrl,
      account
    }))
  }, [accounts])
  const activeAccount = accounts?.find(account => account.accountId === active)
  const activeGroupKey = activeAccount?.dashboardGroup || activeAccount?.accountId
  // Keep the chosen identity across status changes. A removed gateway requires
  // a new explicit selection, even when only one other gateway remains.
  const currentGateway = gateway
    ? gateways.find(option => option.value === gateway)
    : gateways.find(option => option.value === activeGroupKey)
      ?? gateways.find(option => canUseDashboardLogin(option.account)) ?? gateways[0]
  const options = (accounts ?? []).filter(account => (account.dashboardGroup || account.accountId) === currentGateway?.value).map(account => ({
    value: account.accountId,
    label: bots.find(bot => bot.activeAccountId === account.accountId)?.name || 'Hermes',
    baseUrl: account.baseUrl || '',
    profile: account.dashboardProfile || 'default',
    defaultBot: (account.dashboardProfile || 'default') === 'default',
    account
  }))
  const current = selection ? options.find(option => option.value === selection)
    : options.find(option => option.value === active) || options.find(option => option.defaultBot) || options[0]
  useEffect(() => {
    if (!gateway && currentGateway) setGateway(currentGateway.value)
    if (!selection && current) setSelection(current.value)
  }, [gateway, currentGateway?.value, selection, current?.value])
  const currentLoginVersion = useHermesLoginVersion(current?.value ?? '')
  const currentStore = current && storeAccounts[current.value]
  const unavailable = !accounts?.length ? undefined
    : !current ? t('原连接已移除，请重新选择网关或 Bot。')
    : current.account.authExpired ? t('当前网关登录已过期，请重新登录后再配置。')
    : currentStore?.pending ? t('正在确认连接…')
    : !canUseDashboardLogin(current.account) || (currentStore && !canSendFromAccount(currentStore))
      ? t('当前连接不可用，请重新连接后再配置。') : undefined
  const gatewayAccountIds = JSON.stringify([...new Map(options.map(option => [option.profile, option.value])).values()])

  return (
    <div className="space-y-4">
      <header className={cn(cardClass, 'flex flex-wrap items-end justify-between gap-3 px-4 py-3.5')}>
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <h1 className="text-base font-semibold text-ink">{t('网关配置')}</h1>
          <p className="mt-1 text-xs text-ink-secondary">{currentGateway
            ? [currentGateway.description, currentGateway.account.dashboardUser].filter(Boolean).join(' · ') || currentGateway.label
            : t('通过 Hermes Dashboard 登录网关')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {(gateways.length > 1 || (gateways.length === 1 && !currentGateway)) && <Select aria-label={t('网关')} size="sm" className="w-40" options={gateways}
            value={currentGateway?.value ?? ''} onValueChange={value => { setGateway(value); setSelection('') }} />}
          {(options.length > 1 || (options.length === 1 && !current)) && <div className="flex items-center gap-2">
            <span className="text-xs text-ink-secondary">{t('配置 Bot')}</span>
            <Select aria-label={t('配置 Bot')} size="sm" className="w-36" options={options} value={current?.value ?? ''} onValueChange={setSelection} />
          </div>}
        </div>
      </header>
      {error && <ErrorLine>{error}</ErrorLine>}
      {accounts?.length === 0 && <p className="text-[13px] text-ink-secondary">{t('通过账号密码连接 Hermes Dashboard 后即可打开网关设置。')}</p>}
      {unavailable && <p role="status" className="text-[13px] text-ink-secondary">{unavailable}</p>}
      {current && !unavailable && (
        <>
          <nav aria-label={t('网关设置')} className="flex flex-wrap gap-1 border-b border-line pb-2">
            {tabs.map(item => <button type="button" key={item.id} onClick={() => setTab(item.id)}
              aria-current={tab === item.id ? 'page' : undefined}
              className={cn('rounded-lg px-3 py-1.5 text-[13px] font-medium', tab === item.id ? 'bg-active text-ink' : 'text-ink-secondary hover:bg-hover')}>
              {t(item.label)}
            </button>)}
          </nav>
          <div key={`${current.value}:${tab}:${currentLoginVersion}`}>
            <Suspense fallback={<p role="status" className="text-[13px] text-ink-secondary">{t('正在加载面板…')}</p>}>
              {tab === 'models' ? <ProfileModels accountId={current.value} baseUrl={current.baseUrl} /> :
                tab === 'config' ? <ProfileConfig accountId={current.value} /> :
                  tab === 'providers' ? <HermesProviderPanel accountId={current.value} /> :
                  tab === 'channels' ? <HermesMessagingPanel accountId={current.value} /> :
                    tab === 'operations' ? <HermesGatewayOperations accountId={current.value} profileLabel={current.label} /> :
                      tab === 'usage' ? <HermesUsagePanel accountId={current.value} gatewayAccountIds={gatewayAccountIds} /> :
                        <ProfileCapabilities accountId={current.value} kind={tab} />}
            </Suspense>
          </div>
        </>
      )}
    </div>
  )
}
