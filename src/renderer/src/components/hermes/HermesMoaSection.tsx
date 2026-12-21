import { useCallback, useEffect, useRef, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import { HERMES_REASONING_CHOICES } from '@shared/hermesSettings'
import type {
  HermesMoaConfig,
  HermesMoaModelSlot,
  HermesMoaPreset,
  HermesMoaSaveInput,
  HermesModelOption,
  HermesRpcRequest
} from '@shared/ipc'
import {
  MAX_MOA_PRESETS,
  MAX_MOA_PRESET_NAME_LENGTH,
  MAX_MOA_REFERENCE_MODELS
} from '@shared/ipc/validators'
import { Button } from '@/components/ui/Button'
import { SwitchPill } from '@/components/ui/Controls'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { Select } from '@/components/ui/Select'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { localizeText, t } from '@/lib/i18n'
import { HermesModelPicker } from './HermesModelPicker'
import { gatewayField } from './HermesGatewayFormDialog'
import { extractGatewayRpcError, gatewayError, gatewayRpc, useGatewayQuery } from './hermesGatewayData'

const cardClass = 'min-w-0 overflow-hidden rounded-2xl border border-line bg-surface'
const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/
const EVERY_N_RE = /^every_n:(\d*)$/

const degradedPolicyOptions = [
  { value: 'loud', label: '显式提示降级 (loud)' },
  { value: 'silent', label: '静默忽略 (silent)' }
] as const

const fanoutModeOptions = [
  { value: 'user_turn', label: '每轮用户输入 (user_turn)' },
  { value: 'per_iteration', label: '每次迭代 (per_iteration)' },
  { value: 'every_n', label: '每隔 N 次迭代 (every_n:N)' }
] as const

export interface MoaDraft {
  defaultPreset: string
  activePreset: string
  presets: Record<string, HermesMoaPreset>
}

export function validateMoaPresetKeyName(
  raw: string,
  existingKeys: string[],
  currentKey?: string
): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return t('预设名称不能为空。')
  if (CONTROL_CHARS_RE.test(raw)) return t('预设名称不能包含控制字符。')
  if (PROTOTYPE_KEYS.has(trimmed)) return t('预设名称不能使用保留关键字。')
  if (trimmed.length > MAX_MOA_PRESET_NAME_LENGTH) {
    return t('预设名称长度不能超过 {max} 个字符。', { max: MAX_MOA_PRESET_NAME_LENGTH })
  }
  if (trimmed !== currentKey && existingKeys.includes(trimmed)) {
    return t('预设「{name}」已存在。', { name: trimmed })
  }
  return null
}

function cloneSlot(slot?: HermesMoaModelSlot): HermesMoaModelSlot {
  return {
    provider: slot?.provider ?? '',
    model: slot?.model ?? '',
    ...(slot?.reasoningEffort ? { reasoningEffort: slot.reasoningEffort } : {}),
    enabled: slot?.enabled !== false
  }
}

function clonePreset(preset?: Partial<HermesMoaPreset>): HermesMoaPreset {
  return {
    referenceModels: Array.isArray(preset?.referenceModels)
      ? preset.referenceModels.map(cloneSlot)
      : [],
    aggregator: cloneSlot(preset?.aggregator),
    referenceTemperature: preset?.referenceTemperature,
    aggregatorTemperature: preset?.aggregatorTemperature,
    referenceTimeout: preset?.referenceTimeout ?? null,
    degradedReferencePolicy: preset?.degradedReferencePolicy === 'silent' ? 'silent' : 'loud',
    fanout: preset?.fanout || 'user_turn',
    enabled: Boolean(preset?.enabled)
  }
}

export function normalizeMoaDraft(config: HermesMoaConfig): MoaDraft {
  const presets: Record<string, HermesMoaPreset> = {}
  for (const [key, value] of Object.entries(config.presets ?? {})) {
    const trimmed = key.trim()
    if (!trimmed || PROTOTYPE_KEYS.has(trimmed) || !value) continue
    presets[trimmed] = clonePreset(value)
  }

  let activePreset = config.activePreset?.trim() || ''
  let defaultPreset = config.defaultPreset?.trim() || ''

  if (Object.keys(presets).length === 0) {
    const fallbackName =
      (activePreset && !PROTOTYPE_KEYS.has(activePreset) ? activePreset : '') ||
      (defaultPreset && !PROTOTYPE_KEYS.has(defaultPreset) ? defaultPreset : '') ||
      'default'
    presets[fallbackName] = clonePreset(config)
    activePreset = fallbackName
    defaultPreset = fallbackName
  } else {
    if (!activePreset || !Object.hasOwn(presets, activePreset)) {
      activePreset = Object.hasOwn(presets, defaultPreset) ? defaultPreset : Object.keys(presets)[0]!
    }
    if (!defaultPreset || !Object.hasOwn(presets, defaultPreset)) {
      defaultPreset = activePreset
    }
  }

  return { defaultPreset, activePreset, presets }
}

function cleanSlotForSave(slot: HermesMoaModelSlot): HermesMoaModelSlot {
  const provider = slot.provider?.trim() ?? ''
  const model = slot.model?.trim() ?? ''
  const reasoningEffort = slot.reasoningEffort?.trim() ?? ''
  return {
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    enabled: slot.enabled !== false
  }
}

function normalizeFanoutForSave(fanout?: string): string {
  const trimmed = fanout?.trim() || 'user_turn'
  if (trimmed === 'user_turn' || trimmed === 'per_iteration') return trimmed
  const match = EVERY_N_RE.exec(trimmed)
  if (match) {
    const digits = match[1]
    const n = digits ? Math.min(999, Math.max(1, Number(digits))) : 1
    return `every_n:${n}`
  }
  return trimmed
}

function cleanPresetForSave(preset: HermesMoaPreset): HermesMoaPreset {
  return {
    referenceModels: preset.referenceModels.map(cleanSlotForSave),
    aggregator: cleanSlotForSave(preset.aggregator),
    ...(preset.referenceTemperature !== undefined ? { referenceTemperature: preset.referenceTemperature } : {}),
    ...(preset.aggregatorTemperature !== undefined ? { aggregatorTemperature: preset.aggregatorTemperature } : {}),
    referenceTimeout: preset.referenceTimeout ?? null,
    degradedReferencePolicy: preset.degradedReferencePolicy ?? 'loud',
    fanout: normalizeFanoutForSave(preset.fanout),
    enabled: preset.enabled
  }
}

export function buildMoaSavePayload(draft: MoaDraft): HermesMoaSaveInput {
  const presets: Record<string, HermesMoaPreset> = {}
  for (const [key, preset] of Object.entries(draft.presets)) {
    if (PROTOTYPE_KEYS.has(key)) continue
    presets[key] = cleanPresetForSave(preset)
  }
  const active = presets[draft.activePreset] ?? cleanPresetForSave(clonePreset())
  return {
    defaultPreset: draft.defaultPreset,
    activePreset: draft.activePreset,
    presets,
    referenceModels: active.referenceModels,
    aggregator: active.aggregator,
    ...(active.referenceTemperature !== undefined ? { referenceTemperature: active.referenceTemperature } : {}),
    ...(active.aggregatorTemperature !== undefined ? { aggregatorTemperature: active.aggregatorTemperature } : {}),
    referenceTimeout: active.referenceTimeout ?? null,
    degradedReferencePolicy: active.degradedReferencePolicy,
    fanout: active.fanout,
    enabled: active.enabled
  }
}

export function extractMoaSaveError(message: string, body?: string): string {
  return extractGatewayRpcError(message, body, t('保存 MoA 配置失败'))
}

async function saveMoaRpc(request: HermesRpcRequest): Promise<HermesMoaConfig> {
  const bridge = getBridge()?.hermes
  if (!bridge) throw new Error(t('Hermes 网关连接不可用'))
  const response = await bridge.rpc(request)
  if (!response.ok) {
    throw new Error(extractMoaSaveError(response.message, response.body))
  }
  return response.data as HermesMoaConfig
}

function fanoutModeOf(fanout?: string): 'user_turn' | 'per_iteration' | 'every_n' {
  if (fanout === 'per_iteration') return 'per_iteration'
  if (fanout && EVERY_N_RE.test(fanout)) return 'every_n'
  return 'user_turn'
}

function everyNValueOf(fanout?: string): string {
  if (!fanout) return '2'
  const match = EVERY_N_RE.exec(fanout)
  return match ? match[1] : '2'
}

export function HermesMoaSection({ accountId, models }: { accountId: string; models: HermesModelOption[] }) {
  const read = useCallback(() => gatewayRpc<HermesMoaConfig>({ accountId, op: 'getMoaConfig' }), [accountId])
  const moa = useGatewayQuery(read)

  const [draft, setDraft] = useState<MoaDraft>()
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [saveMessage, setSaveMessage] = useState('')
  const [presetMode, setPresetMode] = useState<'create' | 'rename'>()
  const [presetInput, setPresetInput] = useState('')
  const [presetError, setPresetError] = useState('')

  const savingRef = useRef(false)
  const accountRef = useRef(accountId)
  accountRef.current = accountId

  useEffect(() => {
    setDraft(undefined)
    setSaving(false)
    setSaveError('')
    setSaveMessage('')
    setPresetMode(undefined)
    setPresetInput('')
    setPresetError('')
    savingRef.current = false
  }, [accountId])

  const currentDraft = draft ?? (moa.data ? normalizeMoaDraft(moa.data) : undefined)
  const presetKeys = currentDraft ? Object.keys(currentDraft.presets) : []
  const active = currentDraft ? currentDraft.presets[currentDraft.activePreset] : undefined

  const mutateDraft = (updater: (base: MoaDraft) => MoaDraft) => {
    setDraft(previous => {
      const base = previous ?? (moa.data ? normalizeMoaDraft(moa.data) : undefined)
      return base ? updater(base) : previous
    })
  }

  const updateActivePreset = (patch: Partial<HermesMoaPreset>) => {
    setSaveError('')
    setSaveMessage('')
    mutateDraft(current => {
      const existing = current.presets[current.activePreset]
      if (!existing) return current
      return {
        ...current,
        presets: {
          ...current.presets,
          [current.activePreset]: { ...existing, ...patch }
        }
      }
    })
  }

  const updateAggregator = (patch: Partial<HermesMoaModelSlot>) => {
    setSaveError('')
    setSaveMessage('')
    mutateDraft(current => {
      const existing = current.presets[current.activePreset]
      if (!existing) return current
      return {
        ...current,
        presets: {
          ...current.presets,
          [current.activePreset]: {
            ...existing,
            aggregator: { ...existing.aggregator, ...patch }
          }
        }
      }
    })
  }

  const updateReferenceModel = (index: number, patch: Partial<HermesMoaModelSlot>) => {
    setSaveError('')
    setSaveMessage('')
    mutateDraft(current => {
      const existing = current.presets[current.activePreset]
      if (!existing) return current
      return {
        ...current,
        presets: {
          ...current.presets,
          [current.activePreset]: {
            ...existing,
            referenceModels: existing.referenceModels.map((slot, idx) =>
              idx === index ? { ...slot, ...patch } : slot
            )
          }
        }
      }
    })
  }

  const addReferenceModel = () => {
    setSaveError('')
    setSaveMessage('')
    mutateDraft(current => {
      const existing = current.presets[current.activePreset]
      if (!existing || existing.referenceModels.length >= MAX_MOA_REFERENCE_MODELS) return current
      return {
        ...current,
        presets: {
          ...current.presets,
          [current.activePreset]: {
            ...existing,
            referenceModels: [...existing.referenceModels, { provider: '', model: '', enabled: true }]
          }
        }
      }
    })
  }

  const removeReferenceModel = (index: number) => {
    setSaveError('')
    setSaveMessage('')
    mutateDraft(current => {
      const existing = current.presets[current.activePreset]
      if (!existing) return current
      return {
        ...current,
        presets: {
          ...current.presets,
          [current.activePreset]: {
            ...existing,
            referenceModels: existing.referenceModels.filter((_, idx) => idx !== index)
          }
        }
      }
    })
  }

  const applyPresetAction = () => {
    if (!currentDraft || !presetMode) return
    if (presetMode === 'create' && presetKeys.length >= MAX_MOA_PRESETS) {
      setPresetError(t('最多支持 {max} 个 MoA 预设。', { max: MAX_MOA_PRESETS }))
      return
    }
    const err = validateMoaPresetKeyName(
      presetInput,
      presetKeys,
      presetMode === 'rename' ? currentDraft.activePreset : undefined
    )
    if (err) {
      setPresetError(err)
      return
    }
    const nextName = presetInput.trim()
    setSaveError('')
    setSaveMessage('')
    if (presetMode === 'create') {
      const basePreset = active ? clonePreset(active) : clonePreset()
      setDraft({
        ...currentDraft,
        activePreset: nextName,
        presets: { ...currentDraft.presets, [nextName]: basePreset }
      })
    } else {
      const oldName = currentDraft.activePreset
      const nextPresets: Record<string, HermesMoaPreset> = {}
      for (const [key, value] of Object.entries(currentDraft.presets)) {
        const targetKey = key === oldName ? nextName : key
        if (!PROTOTYPE_KEYS.has(targetKey)) {
          nextPresets[targetKey] = value
        }
      }
      setDraft({
        defaultPreset: currentDraft.defaultPreset === oldName ? nextName : currentDraft.defaultPreset,
        activePreset: nextName,
        presets: nextPresets
      })
    }
    setPresetMode(undefined)
    setPresetInput('')
    setPresetError('')
  }

  const deleteActivePreset = () => {
    if (!currentDraft || presetKeys.length <= 1) return
    const remainingKeys = presetKeys.filter(key => key !== currentDraft.activePreset)
    if (remainingKeys.length === 0) return
    const nextPresets: Record<string, HermesMoaPreset> = {}
    for (const key of remainingKeys) {
      nextPresets[key] = currentDraft.presets[key]!
    }
    const nextActive = remainingKeys[0]!
    const nextDefault = currentDraft.defaultPreset === currentDraft.activePreset ? nextActive : currentDraft.defaultPreset
    setSaveError('')
    setSaveMessage('')
    setPresetMode(undefined)
    setPresetError('')
    setDraft({
      defaultPreset: nextDefault,
      activePreset: nextActive,
      presets: nextPresets
    })
  }

  const save = async () => {
    if (!currentDraft || savingRef.current) return
    const targetAccount = accountId
    savingRef.current = true
    setSaving(true)
    setSaveError('')
    setSaveMessage('')
    try {
      const payload = buildMoaSavePayload(currentDraft)
      const confirmed = await saveMoaRpc({ accountId: targetAccount, op: 'saveMoaConfig', config: payload })
      if (accountRef.current !== targetAccount) return
      if (confirmed && typeof confirmed === 'object' && 'presets' in confirmed) {
        setDraft(normalizeMoaDraft(confirmed))
      }
      setSaveMessage(t('MoA 配置已保存'))
    } catch (err) {
      if (accountRef.current === targetAccount) {
        setSaveError(gatewayError(err))
      }
    } finally {
      savingRef.current = false
      if (accountRef.current === targetAccount) setSaving(false)
    }
  }

  const presetOptions = presetKeys.map(key => ({ value: key, label: key }))
  const fanoutKind = fanoutModeOf(active?.fanout)
  const everyNValue = everyNValueOf(active?.fanout)

  return (
    <section className={cardClass} aria-label={t('MoA 多模型协同')}>
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <div>
          <h2 className="text-[13px] font-semibold text-ink">{t('MoA 多模型协同')}</h2>
          <p className="text-[11.5px] text-ink-secondary">
            {t('配置 Mixture of Agents 预设、参考模型集合、聚合模型与扇出策略。')}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <RefreshButton
            loading={moa.loading}
            onClick={() => {
              setDraft(undefined)
              setSaveError('')
              setSaveMessage('')
              moa.refresh()
            }}
          />
          <Button
            size="sm"
            variant="primary"
            disabled={moa.loading || saving || !currentDraft}
            onClick={() => void save()}
          >
            {saving ? t('正在保存…') : t('保存 MoA 配置')}
          </Button>
        </div>
      </header>

      {moa.loading && !currentDraft && (
        <p role="status" className="px-4 py-3 text-xs text-ink-secondary">{t('正在读取 MoA 配置…')}</p>
      )}
      {moa.error && !currentDraft && (
        <p role="alert" className="px-4 py-3 text-[13px] text-status-error">{localizeText(moa.error)}</p>
      )}

      {currentDraft && active && (
        <form
          className="space-y-4 p-4 text-xs"
          onSubmit={event => {
            event.preventDefault()
            void save()
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-canvas px-3 py-2.5">
            <div>
              <p className="text-[13px] font-medium text-ink">{t('启用当前 MoA 预设')}</p>
              <p className="text-[11.5px] text-ink-secondary">{t('开启后，当前预设将按扇出策略并发征询参考模型并聚合回复。')}</p>
            </div>
            <SwitchPill
              size="sm"
              aria-label={t('启用 MoA')}
              checked={active.enabled}
              disabled={saving}
              onCheckedChange={enabled => updateActivePreset({ enabled })}
            />
          </div>

          <div className="space-y-2.5 rounded-xl border border-line bg-canvas p-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="grid gap-1">
                <span className="font-medium text-ink">{t('当前激活预设 (activePreset)')}</span>
                <Select
                  aria-label={t('当前激活预设')}
                  size="sm"
                  options={presetOptions}
                  value={currentDraft.activePreset}
                  disabled={saving}
                  onValueChange={next => {
                    setSaveError('')
                    setSaveMessage('')
                    setPresetMode(undefined)
                    setPresetError('')
                    mutateDraft(current => ({ ...current, activePreset: next }))
                  }}
                />
              </div>

              <div className="grid gap-1">
                <span className="font-medium text-ink">{t('默认预设 (defaultPreset)')}</span>
                <Select
                  aria-label={t('默认预设')}
                  size="sm"
                  options={presetOptions}
                  value={currentDraft.defaultPreset}
                  disabled={saving}
                  onValueChange={next => {
                    setSaveError('')
                    setSaveMessage('')
                    mutateDraft(current => ({ ...current, defaultPreset: next }))
                  }}
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <Button
                size="sm"
                variant="secondary"
                disabled={saving || presetKeys.length >= MAX_MOA_PRESETS}
                onClick={() => {
                  setPresetMode('create')
                  setPresetInput('')
                  setPresetError('')
                }}
              >
                <Plus aria-hidden />{t('新建预设')}
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={saving}
                onClick={() => {
                  setPresetMode('rename')
                  setPresetInput(currentDraft.activePreset)
                  setPresetError('')
                }}
              >
                {t('重命名预设')}
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={saving || presetKeys.length <= 1}
                onClick={deleteActivePreset}
              >
                <Trash2 aria-hidden />{t('删除预设')}
              </Button>
            </div>

            {presetMode && (
              <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-surface p-2.5">
                <input
                  type="text"
                  autoFocus
                  aria-label={presetMode === 'create' ? t('新预设名称') : t('新预设名')}
                  value={presetInput}
                  onChange={event => {
                    setPresetInput(event.target.value)
                    setPresetError('')
                  }}
                  onKeyDown={event => {
                    if (event.nativeEvent?.isComposing || event.keyCode === 229) return
                    if (event.key === 'Enter') {
                      event.preventDefault()
                      event.stopPropagation()
                      applyPresetAction()
                    } else if (event.key === 'Escape') {
                      event.preventDefault()
                      event.stopPropagation()
                      setPresetMode(undefined)
                      setPresetInput('')
                      setPresetError('')
                    }
                  }}
                  placeholder={presetMode === 'create' ? t('输入新预设名称（如 coding）') : t('输入重命名后的名称')}
                  className={cn(gatewayField, 'min-w-44 flex-1 py-1 text-xs')}
                />
                <Button size="sm" variant="primary" onClick={applyPresetAction}>{t('确认')}</Button>
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setPresetMode(undefined)
                    setPresetInput('')
                    setPresetError('')
                  }}
                >
                  {t('取消')}
                </Button>
                {presetError && <p role="alert" className="w-full text-[11.5px] text-status-error">{localizeText(presetError)}</p>}
              </div>
            )}
          </div>

          <div className="space-y-2 rounded-xl border border-line bg-canvas p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12.5px] font-semibold text-ink">{t('聚合模型 (Aggregator)')}</span>
              {models.length > 0 && (
                <HermesModelPicker
                  label={t('选择聚合模型')}
                  models={models}
                  selected={active.aggregator.model ? { id: active.aggregator.model, provider: active.aggregator.provider } : undefined}
                  disabled={saving}
                  onPick={picked => updateAggregator({ provider: picked.provider || '', model: picked.id })}
                />
              )}
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="grid gap-1">
                <span className="text-ink-secondary">{t('供应商 (provider)')}</span>
                <input
                  type="text"
                  aria-label={t('聚合模型供应商')}
                  value={active.aggregator.provider ?? ''}
                  disabled={saving}
                  onChange={event => updateAggregator({ provider: event.target.value })}
                  placeholder={t('例如 openai / openrouter')}
                  className={cn(gatewayField, 'py-1.5 text-xs')}
                />
              </label>
              <label className="grid gap-1">
                <span className="text-ink-secondary">{t('模型 ID (model)')}</span>
                <input
                  type="text"
                  aria-label={t('聚合模型 ID')}
                  value={active.aggregator.model ?? ''}
                  disabled={saving}
                  onChange={event => updateAggregator({ model: event.target.value })}
                  placeholder={t('例如 gpt-5')}
                  className={cn(gatewayField, 'py-1.5 text-xs')}
                />
              </label>
            </div>
          </div>

          <div className="space-y-2.5 rounded-xl border border-line bg-canvas p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[12.5px] font-semibold text-ink">
                {t('参考模型列表 ({count}/{max})', { count: active.referenceModels.length, max: MAX_MOA_REFERENCE_MODELS })}
              </span>
              <Button
                size="sm"
                variant="secondary"
                disabled={saving || active.referenceModels.length >= MAX_MOA_REFERENCE_MODELS}
                onClick={addReferenceModel}
              >
                <Plus aria-hidden />{t('添加参考模型')}
              </Button>
            </div>

            {active.referenceModels.length === 0 ? (
              <p className="text-ink-secondary">{t('暂未添加参考模型，点击右上角「添加参考模型」新增一行。')}</p>
            ) : (
              <ul className="space-y-2">
                {active.referenceModels.map((slot, index) => {
                  const effortValue = slot.reasoningEffort ?? ''
                  const effortOptions = [
                    { value: '', label: t('默认') },
                    ...(!HERMES_REASONING_CHOICES.some(([v]) => v === effortValue) && effortValue
                      ? [{ value: effortValue, label: effortValue }]
                      : []),
                    ...HERMES_REASONING_CHOICES.map(([v, label]) => ({ value: v, label: `${t(label)} (${v})` }))
                  ]
                  return (
                    <li key={index} className="space-y-2 rounded-lg border border-line bg-surface p-2.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-medium text-ink">{t('参考模型 #{index}', { index: index + 1 })}</span>
                          <SwitchPill
                            size="sm"
                            aria-label={t('启用参考模型 {index}', { index: index + 1 })}
                            checked={slot.enabled !== false}
                            disabled={saving}
                            onCheckedChange={enabled => updateReferenceModel(index, { enabled })}
                          />
                          <span className="text-[11px] text-ink-muted">
                            {slot.enabled !== false ? t('已启用') : t('已停用')}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          {models.length > 0 && (
                            <HermesModelPicker
                              label={t('选择参考模型 {index}', { index: index + 1 })}
                              models={models}
                              selected={slot.model ? { id: slot.model, provider: slot.provider } : undefined}
                              disabled={saving}
                              onPick={picked => updateReferenceModel(index, {
                                provider: picked.provider || '',
                                model: picked.id
                              })}
                            />
                          )}
                          <Button
                            size="sm"
                            variant="danger"
                            aria-label={t('移除参考模型 {index}', { index: index + 1 })}
                            disabled={saving}
                            onClick={() => removeReferenceModel(index)}
                          >
                            {t('移除')}
                          </Button>
                        </div>
                      </div>
                      <div className="grid gap-2 sm:grid-cols-3">
                        <label className="grid gap-1">
                          <span className="text-ink-secondary">{t('供应商')}</span>
                          <input
                            type="text"
                            aria-label={t('参考模型 {index} 供应商', { index: index + 1 })}
                            value={slot.provider ?? ''}
                            disabled={saving}
                            onChange={event => updateReferenceModel(index, { provider: event.target.value })}
                            placeholder={t('例如 anthropic')}
                            className={cn(gatewayField, 'py-1.5 text-xs')}
                          />
                        </label>
                        <label className="grid gap-1">
                          <span className="text-ink-secondary">{t('模型 ID')}</span>
                          <input
                            type="text"
                            aria-label={t('参考模型 {index} 模型', { index: index + 1 })}
                            value={slot.model ?? ''}
                            disabled={saving}
                            onChange={event => updateReferenceModel(index, { model: event.target.value })}
                            placeholder={t('例如 claude-sonnet-4-5')}
                            className={cn(gatewayField, 'py-1.5 text-xs')}
                          />
                        </label>
                        <div className="grid gap-1">
                          <span className="text-ink-secondary">{t('推理强度 (reasoningEffort)')}</span>
                          <Select
                            aria-label={t('参考模型 {index} 推理强度', { index: index + 1 })}
                            size="sm"
                            options={effortOptions}
                            value={effortValue}
                            disabled={saving}
                            onValueChange={next => updateReferenceModel(index, { reasoningEffort: next })}
                          />
                        </div>
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </div>

          <div className="grid gap-3 rounded-xl border border-line bg-canvas p-3 sm:grid-cols-2 lg:grid-cols-3">
            <label className="grid gap-1">
              <span className="font-medium text-ink">{t('参考温度 (referenceTemperature)')}</span>
              <input
                type="number"
                aria-label={t('参考温度')}
                min={0}
                max={2}
                step={0.1}
                placeholder={t('默认')}
                disabled={saving}
                value={active.referenceTemperature ?? ''}
                onChange={event => {
                  const raw = event.target.value
                  if (raw === '') {
                    updateActivePreset({ referenceTemperature: undefined })
                  } else {
                    const parsed = Number(raw)
                    if (Number.isFinite(parsed)) updateActivePreset({ referenceTemperature: parsed })
                  }
                }}
                className={cn(gatewayField, 'py-1.5 text-xs')}
              />
            </label>

            <label className="grid gap-1">
              <span className="font-medium text-ink">{t('聚合温度 (aggregatorTemperature)')}</span>
              <input
                type="number"
                aria-label={t('聚合温度')}
                min={0}
                max={2}
                step={0.1}
                placeholder={t('默认')}
                disabled={saving}
                value={active.aggregatorTemperature ?? ''}
                onChange={event => {
                  const raw = event.target.value
                  if (raw === '') {
                    updateActivePreset({ aggregatorTemperature: undefined })
                  } else {
                    const parsed = Number(raw)
                    if (Number.isFinite(parsed)) updateActivePreset({ aggregatorTemperature: parsed })
                  }
                }}
                className={cn(gatewayField, 'py-1.5 text-xs')}
              />
            </label>

            <label className="grid gap-1">
              <span className="font-medium text-ink">{t('参考超时（秒）')}</span>
              <input
                type="number"
                aria-label={t('参考超时')}
                min={1}
                max={600}
                step={1}
                placeholder={t('留空不限')}
                disabled={saving}
                value={active.referenceTimeout ?? ''}
                onChange={event => {
                  const raw = event.target.value
                  if (raw === '') {
                    updateActivePreset({ referenceTimeout: null })
                  } else {
                    const parsed = Number(raw)
                    if (Number.isFinite(parsed)) updateActivePreset({ referenceTimeout: parsed })
                  }
                }}
                className={cn(gatewayField, 'py-1.5 text-xs')}
              />
            </label>

            <div className="grid gap-1">
              <span className="font-medium text-ink">{t('降级策略 (degradedReferencePolicy)')}</span>
              <Select
                aria-label={t('降级策略')}
                size="sm"
                options={degradedPolicyOptions.map(opt => ({ value: opt.value, label: t(opt.label) }))}
                value={active.degradedReferencePolicy ?? 'loud'}
                disabled={saving}
                onValueChange={next => updateActivePreset({ degradedReferencePolicy: next as 'loud' | 'silent' })}
              />
            </div>

            <div className="grid gap-1 sm:col-span-2">
              <span className="font-medium text-ink">{t('扇出时机 (fanout)')}</span>
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  aria-label={t('扇出时机')}
                  size="sm"
                  className="min-w-48 flex-1"
                  options={fanoutModeOptions.map(opt => ({ value: opt.value, label: t(opt.label) }))}
                  value={fanoutKind}
                  disabled={saving}
                  onValueChange={next => {
                    if (next === 'every_n') {
                      updateActivePreset({ fanout: `every_n:${everyNValue || '2'}` })
                    } else {
                      updateActivePreset({ fanout: next })
                    }
                  }}
                />
                {fanoutKind === 'every_n' && (
                  <label className="flex items-center gap-1.5">
                    <span className="text-ink-secondary">N =</span>
                    <input
                      type="number"
                      aria-label={t('扇出间隔 N')}
                      min={1}
                      max={999}
                      step={1}
                      disabled={saving}
                      value={everyNValue}
                      onChange={event => {
                        const digits = event.target.value.replace(/\D/g, '')
                        if (!digits) {
                          updateActivePreset({ fanout: 'every_n:' })
                          return
                        }
                        const parsed = Math.min(999, Math.max(1, Number(digits)))
                        updateActivePreset({ fanout: `every_n:${parsed}` })
                      }}
                      onBlur={() => {
                        const normalized = normalizeFanoutForSave(active.fanout)
                        if (normalized !== active.fanout) {
                          updateActivePreset({ fanout: normalized })
                        }
                      }}
                      className={cn(gatewayField, 'w-20 py-1.5 text-xs')}
                    />
                  </label>
                )}
              </div>
            </div>
          </div>

          {saveError && (
            <p role="alert" className="break-words text-xs text-status-error">{localizeText(saveError)}</p>
          )}
          {saveMessage && (
            <p role="status" className="text-xs text-emerald-700 dark:text-emerald-300">{localizeText(saveMessage)}</p>
          )}
        </form>
      )}
    </section>
  )
}
