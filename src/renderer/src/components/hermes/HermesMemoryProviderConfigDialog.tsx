import { useCallback, useEffect, useRef, useState } from 'react'
import { ExternalLink, Loader2, Wrench } from 'lucide-react'
import { safeExternalHttpUrl } from '@shared/hermesApiUrl'
import type {
  HermesMemoryProviderConfigView,
  HermesMemoryProviderField,
  HermesMemoryProviderSetupResult
} from '@shared/ipc'
import { Button } from '@/components/ui/Button'
import { SwitchPill } from '@/components/ui/Controls'
import { Dialog } from '@/components/ui/Dialog'
import { Select } from '@/components/ui/Select'
import { localizeText, t } from '@/lib/i18n'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { gatewayError, gatewayRpc } from './hermesGatewayData'
import { gatewayField, gatewayTextarea } from './HermesGatewayFormDialog'

export interface HermesMemoryProviderConfigDialogProps {
  accountId: string
  providerName: string
  providerLabel?: string
  profile?: string
  onClose: () => void
  onSaved: () => void
}

function initialDrafts(fields: HermesMemoryProviderField[]): Record<string, string> {
  const next: Record<string, string> = {}
  for (const field of fields) {
    if (field.kind === 'secret') {
      next[field.key] = ''
    } else if (field.kind === 'bool') {
      next[field.key] = field.value === 'true' || field.value === '1' ? 'true' : 'false'
    } else {
      next[field.key] = field.value ?? ''
    }
  }
  return next
}

export function isMemoryFieldVisible(
  field: HermesMemoryProviderField,
  drafts: Record<string, string>
): boolean {
  if (!field.when || typeof field.when !== 'object') return true
  const entries = Object.entries(field.when)
  if (entries.length === 0) return true
  return entries.every(([depKey, expected]) => String(drafts[depKey] ?? '') === String(expected))
}

function buildSaveValues(fields: HermesMemoryProviderField[], drafts: Record<string, string>): Record<string, string> {
  const values: Record<string, string> = {}
  for (const field of fields) {
    if (!isMemoryFieldVisible(field, drafts)) continue
    const raw = drafts[field.key] ?? ''
    if (field.kind === 'secret') {
      // Never overwrite existing secrets with an empty or whitespace-only string when left blank.
      const trimmed = raw.trim()
      if (trimmed !== '') values[field.key] = trimmed
      continue
    }
    values[field.key] = raw
  }
  return values
}

function formatSetupOutput(result: HermesMemoryProviderSetupResult): string {
  if (result.output?.trim()) return result.output
  if (!result.results?.length) return ''
  return result.results
    .map(step => {
      const header = `[${step.status}] ${step.kind}${step.name ? ` (${step.name})` : ''}${step.command ? `: ${step.command}` : ''}`
      const lines = [header]
      if (step.stdout?.trim()) lines.push(step.stdout.trim())
      if (step.stderr?.trim()) lines.push(`stderr: ${step.stderr.trim()}`)
      return lines.join('\n')
    })
    .join('\n\n')
}

function formatSetupError(result: HermesMemoryProviderSetupResult): string {
  if (result.error?.trim()) return result.error
  const failed = result.results?.filter(step => step.status === 'failed') ?? []
  if (failed.length) {
    const details = failed
      .map(step => step.stderr?.trim() || `${step.kind} ${step.name} failed${step.returncode != null ? ` (exit ${step.returncode})` : ''}`)
      .filter(Boolean)
    if (details.length) return details.join('\n')
  }
  return result.message || t('安装或初始化依赖失败')
}

export function HermesMemoryProviderConfigDialog({
  accountId,
  providerName,
  providerLabel,
  profile,
  onClose,
  onSaved
}: HermesMemoryProviderConfigDialogProps) {
  const [config, setConfig] = useState<HermesMemoryProviderConfigView>()
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string>()
  const [saveError, setSaveError] = useState<string>()
  const [setupError, setSetupError] = useState<string>()
  const [setupNotice, setSetupNotice] = useState<string>()
  const [setupOutput, setSetupOutput] = useState<string>()
  const [saving, setSaving] = useState(false)
  const [settingUp, setSettingUp] = useState(false)

  const mountedRef = useRef(true)
  const scopeRef = useRef({ accountId, providerName })
  scopeRef.current = { accountId, providerName }
  const loadSeqRef = useRef(0)
  const inFlightRef = useRef(false)
  const onSavedRef = useRef(onSaved)
  onSavedRef.current = onSaved
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const isCurrentScope = (targetAccount: string, targetProvider: string, versionAtStart: number) =>
    mountedRef.current &&
    scopeRef.current.accountId === targetAccount &&
    scopeRef.current.providerName === targetProvider &&
    hermesLoginVersion(targetAccount) === versionAtStart

  const loadConfig = useCallback(async () => {
    const targetAccount = accountId
    const targetProvider = providerName
    const versionAtStart = hermesLoginVersion(targetAccount)
    const seq = ++loadSeqRef.current
    setLoading(true)
    setLoadError(undefined)
    try {
      const view = await gatewayRpc<HermesMemoryProviderConfigView>({
        accountId: targetAccount,
        op: 'getMemoryProviderConfig',
        provider: targetProvider
      })
      if (!isCurrentScope(targetAccount, targetProvider, versionAtStart) || loadSeqRef.current !== seq) return
      setConfig(view)
      setDrafts(initialDrafts(view.fields ?? []))
    } catch (error) {
      if (!isCurrentScope(targetAccount, targetProvider, versionAtStart) || loadSeqRef.current !== seq) return
      setLoadError(gatewayError(error))
    } finally {
      if (isCurrentScope(targetAccount, targetProvider, versionAtStart) && loadSeqRef.current === seq) {
        setLoading(false)
      }
    }
  }, [accountId, providerName])

  useEffect(() => {
    setConfig(undefined)
    setDrafts({})
    setSaveError(undefined)
    setSetupError(undefined)
    setSetupNotice(undefined)
    setSetupOutput(undefined)
    void loadConfig()
  }, [loadConfig])

  const updateDraft = (key: string, value: string) => {
    setDrafts(current => ({ ...current, [key]: value }))
    setSaveError(undefined)
  }

  const handleSave = async () => {
    if (inFlightRef.current || !config) return
    const targetAccount = accountId
    const targetProvider = providerName
    const versionAtStart = hermesLoginVersion(targetAccount)
    inFlightRef.current = true
    setSaving(true)
    setSaveError(undefined)
    try {
      const values = buildSaveValues(config.fields, drafts)
      const res = await gatewayRpc<{ ok?: boolean; error?: string; message?: string; detail?: string } | null>({
        accountId: targetAccount,
        op: 'saveMemoryProviderConfig',
        provider: targetProvider,
        values
      })
      if (!isCurrentScope(targetAccount, targetProvider, versionAtStart)) return
      if (res && typeof res === 'object' && 'ok' in res && res.ok === false) {
        const detail = [res.error, res.message, res.detail].find(
          (item): item is string => typeof item === 'string' && item.trim().length > 0
        )
        throw new Error(detail?.trim() || t('保存记忆供应商配置失败'))
      }
      onSavedRef.current()
      onCloseRef.current()
    } catch (error) {
      if (isCurrentScope(targetAccount, targetProvider, versionAtStart)) {
        setSaveError(gatewayError(error))
      }
    } finally {
      inFlightRef.current = false
      if (mountedRef.current) setSaving(false)
    }
  }

  const handleSetup = async () => {
    if (inFlightRef.current || !config?.setup?.supported) return
    const targetAccount = accountId
    const targetProvider = providerName
    const versionAtStart = hermesLoginVersion(targetAccount)
    inFlightRef.current = true
    setSettingUp(true)
    setSetupError(undefined)
    setSetupNotice(undefined)
    setSetupOutput(undefined)
    try {
      const currentValues = buildSaveValues(config.fields, drafts)
      const result = await gatewayRpc<HermesMemoryProviderSetupResult>({
        accountId: targetAccount,
        op: 'setupMemoryProvider',
        provider: targetProvider,
        ...(Object.keys(currentValues).length > 0 ? { values: currentValues } : {})
      })
      if (!isCurrentScope(targetAccount, targetProvider, versionAtStart)) return
      const formattedOutput = formatSetupOutput(result)
      if (!result.ok) {
        setSetupError(formatSetupError(result))
        if (formattedOutput) setSetupOutput(formattedOutput)
        return
      }
      setSetupNotice(result.message ? localizeText(result.message) : t('依赖安装/初始化已完成'))
      if (formattedOutput) setSetupOutput(formattedOutput)
      await loadConfig()
      if (isCurrentScope(targetAccount, targetProvider, versionAtStart)) {
        onSavedRef.current()
      }
    } catch (error) {
      if (isCurrentScope(targetAccount, targetProvider, versionAtStart)) {
        setSetupError(gatewayError(error))
      }
    } finally {
      inFlightRef.current = false
      if (mountedRef.current) setSettingUp(false)
    }
  }

  const displayName = config?.label || providerLabel || providerName
  const safeDocsUrl = safeExternalHttpUrl(config?.docsUrl?.trim())
  const busy = saving || settingUp
  const setup = config?.setup
  const visibleFields = (config?.fields ?? []).filter(field => isMemoryFieldVisible(field, drafts))

  return (
    <Dialog
      open
      title={t('配置记忆供应商 · {name}', { name: displayName })}
      description={profile ? `Profile · ${profile}` : undefined}
      showDescription={Boolean(profile)}
      onOpenChange={open => {
        if (!open && !inFlightRef.current) onClose()
      }}
    >
      <form
        onSubmit={event => {
          event.preventDefault()
          void handleSave()
        }}
        className="grid min-w-0 gap-3 text-[13px] text-ink-secondary"
      >
        {loading && !config && (
          <p role="status" className="flex items-center gap-2 text-ink">
            <Loader2 className="size-4 animate-spin" />
            {t('正在读取供应商配置…')}
          </p>
        )}

        {loadError && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-canvas p-3">
            <p role="alert" className="min-w-0 flex-1 break-words text-status-error">{localizeText(loadError)}</p>
            <Button size="sm" variant="secondary" disabled={busy} onClick={() => void loadConfig()}>{t('重试')}</Button>
          </div>
        )}

        {config && (
          <>
            {safeDocsUrl && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-canvas px-3 py-2 text-xs">
                <span className="text-ink-secondary">{t('供应商文档')}</span>
                <a
                  href={safeDocsUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 break-all text-accent-600 underline hover:text-accent-500"
                >
                  <ExternalLink className="size-3.5 shrink-0" />
                  {t('查看文档')}
                </a>
              </div>
            )}

            {setup?.supported && (
              <div className="grid gap-2 rounded-xl border border-line bg-canvas p-3 text-xs">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span className="font-medium text-ink">{t('依赖安装与初始化')}</span>
                    <span className="rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary">
                      {setup.installed ? t('已就绪') : t('未安装 / 未初始化')}
                    </span>
                  </div>
                  <Button size="sm" variant="secondary" disabled={busy} onClick={() => void handleSetup()}>
                    <Wrench />
                    {settingUp ? t('正在安装/初始化…') : t('安装/初始化依赖')}
                  </Button>
                </div>
                {setup.packageName && (
                  <p className="break-words text-ink-secondary">{t('依赖包：{name}', { name: setup.packageName })}</p>
                )}
                {setup.command && (
                  <code className="break-all rounded bg-surface px-2 py-1 font-mono text-[11.5px] text-ink">
                    {setup.command}
                  </code>
                )}
                {setup.detail && (
                  <p className="break-words text-ink-secondary">{setup.detail}</p>
                )}
                {setupNotice && (
                  <p role="status" className="break-words text-ink">{localizeText(setupNotice)}</p>
                )}
                {setupError && (
                  <p role="alert" className="break-words text-status-error">{localizeText(setupError)}</p>
                )}
                {setupOutput && (
                  <pre className="max-h-32 overflow-auto rounded bg-surface p-2 font-mono text-[11px] text-ink">
                    {setupOutput}
                  </pre>
                )}
              </div>
            )}

            {visibleFields.length === 0 ? (
              <p className="text-xs text-ink-secondary">{t('此供应商暂无可配置参数。')}</p>
            ) : (
              <fieldset disabled={busy} className="grid min-w-0 gap-3">
                {visibleFields.map((field, index) => {
                  const prevGroup = index > 0 ? visibleFields[index - 1]?.group : undefined
                  const showGroup = Boolean(field.group && field.group !== prevGroup)
                  const value = drafts[field.key] ?? ''
                  const helper = field.description || field.info
                  const safeFieldUrl = safeExternalHttpUrl(field.url?.trim())

                  return (
                    <div key={field.key} className="grid min-w-0 gap-1.5">
                      {showGroup && (
                        <div className="pt-1 text-[11px] font-semibold uppercase tracking-wide text-ink-muted">
                          {field.group}
                        </div>
                      )}

                      {field.kind === 'bool' ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-canvas px-3 py-2">
                          <div className="min-w-0 flex-1">
                            <div className="text-[13px] font-medium text-ink">
                              {field.label}
                              {field.required && <span className="ml-1 text-status-error">*</span>}
                            </div>
                            {helper && <p className="mt-0.5 break-words text-[11.5px] text-ink-muted">{helper}</p>}
                          </div>
                          <SwitchPill
                            size="sm"
                            aria-label={field.label}
                            checked={value === 'true'}
                            disabled={busy}
                            onCheckedChange={checked => updateDraft(field.key, checked ? 'true' : 'false')}
                          />
                        </div>
                      ) : field.kind === 'select' ? (
                        <label className="grid min-w-0 gap-1">
                          <span className="font-medium text-ink">
                            {field.label}
                            {field.required && <span className="ml-1 text-status-error">*</span>}
                          </span>
                          {helper && <span className="break-words text-[11.5px] text-ink-muted">{helper}</span>}
                          <Select
                            aria-label={field.label}
                            className="w-full"
                            value={value}
                            disabled={busy}
                            options={field.options.map(option => ({
                              value: option.value,
                              label: option.label,
                              ...(option.description ? { description: option.description } : {})
                            }))}
                            onValueChange={next => updateDraft(field.key, next)}
                          />
                        </label>
                      ) : field.kind === 'json' ? (
                        <label className="grid min-w-0 gap-1">
                          <span className="font-medium text-ink">
                            {field.label}
                            {field.required && <span className="ml-1 text-status-error">*</span>}
                          </span>
                          {helper && <span className="break-words text-[11.5px] text-ink-muted">{helper}</span>}
                          <textarea
                            rows={4}
                            aria-label={field.label}
                            value={value}
                            placeholder={field.placeholder}
                            required={field.required}
                            className={gatewayTextarea}
                            spellCheck={false}
                            onChange={event => updateDraft(field.key, event.target.value)}
                          />
                        </label>
                      ) : field.kind === 'secret' ? (
                        <label className="grid min-w-0 gap-1">
                          <span className="flex flex-wrap items-center gap-1.5 font-medium text-ink">
                            <span>
                              {field.label}
                              {field.required && <span className="ml-1 text-status-error">*</span>}
                            </span>
                            {field.isSet && (
                              <span className="rounded bg-hover px-1.5 py-0.5 text-[10.5px] font-normal text-ink-secondary">
                                {t('已设置')}
                              </span>
                            )}
                          </span>
                          {helper && <span className="break-words text-[11.5px] text-ink-muted">{helper}</span>}
                          <input
                            type="password"
                            autoComplete="new-password"
                            aria-label={field.label}
                            value={value}
                            placeholder={field.isSet ? t('已设置（留空保留原值）') : field.placeholder}
                            required={field.required && !field.isSet}
                            className={gatewayField}
                            onChange={event => updateDraft(field.key, event.target.value)}
                          />
                        </label>
                      ) : (
                        <label className="grid min-w-0 gap-1">
                          <span className="font-medium text-ink">
                            {field.label}
                            {field.required && <span className="ml-1 text-status-error">*</span>}
                          </span>
                          {helper && <span className="break-words text-[11.5px] text-ink-muted">{helper}</span>}
                          <input
                            type={field.kind === 'number' ? 'number' : 'text'}
                            aria-label={field.label}
                            value={value}
                            placeholder={field.placeholder}
                            min={field.kind === 'number' && typeof field.minimum === 'number' ? field.minimum : undefined}
                            max={field.kind === 'number' && typeof field.maximum === 'number' ? field.maximum : undefined}
                            step={field.kind === 'number' && typeof field.step === 'number' ? field.step : undefined}
                            required={field.required}
                            className={gatewayField}
                            onChange={event => updateDraft(field.key, event.target.value)}
                          />
                        </label>
                      )}
                      {safeFieldUrl && (
                        <a
                          href={safeFieldUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 self-start text-[11.5px] text-accent-600 underline hover:text-accent-500"
                        >
                          <ExternalLink className="size-3 shrink-0" />
                          {t('了解更多')}
                        </a>
                      )}
                    </div>
                  )
                })}
              </fieldset>
            )}
          </>
        )}

        {saveError && <p role="alert" className="break-words text-status-error">{localizeText(saveError)}</p>}

        <div className="flex justify-end gap-2 pt-1">
          <Button size="sm" onClick={onClose} disabled={busy}>{t('取消')}</Button>
          <Button
            size="sm"
            type="submit"
            variant="primary"
            disabled={busy || !config || config.fields.length === 0}
          >
            {saving ? t('处理中…') : t('保存配置')}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}
