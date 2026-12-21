import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Plus } from 'lucide-react'
import type {
  HermesCredentialPool,
  HermesCustomEndpoint,
  HermesCustomEndpointInput,
  HermesCustomEndpointValidateResult,
  HermesEnvKeyItem,
  HermesPoolDeleteResult,
  HermesProviderValidateResult
} from '@shared/ipc'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { Select } from '@/components/ui/Select'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { localizeText, t } from '@/lib/i18n'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { GatewayFormDialog, gatewayField } from './HermesGatewayFormDialog'
import { HermesProviderOAuthSection, safeExternalUrl } from './HermesProviderOAuthSection'
import { gatewayError, gatewayRpc, useGatewayQuery, useSafeHermesLoginVersion } from './hermesGatewayData'

const modes = [
  { value: '', label: '网关默认' }, { value: 'chat_completions', label: 'Chat Completions' },
  { value: 'codex_responses', label: 'Responses' }, { value: 'anthropic_messages', label: 'Anthropic Messages' }
] as const

function ValidatedFormDialog({
  title,
  scope,
  label,
  warningLabel,
  disabled,
  error,
  warning,
  onError,
  onClose,
  submit,
  children
}: {
  title: string
  scope?: string
  label: string
  warningLabel?: string
  disabled?: boolean
  error?: string
  warning?: string
  onError: (message?: string) => void
  onClose: () => void
  submit: () => Promise<boolean>
  children: ReactNode
}) {
  const resolvedWarningLabel = warningLabel ?? t('仍然保存')
  const inFlight = useRef(false)
  const [saving, setSaving] = useState(false)
  const run = async () => {
    if (inFlight.current || disabled) return
    inFlight.current = true
    setSaving(true)
    onError(undefined)
    try {
      const done = await submit()
      if (done) onClose()
    } catch (err) {
      onError(gatewayError(err))
    } finally {
      inFlight.current = false
      setSaving(false)
    }
  }

  return (
    <Dialog
      open
      title={title}
      description={scope}
      showDescription={Boolean(scope)}
      onOpenChange={open => { if (!open && !inFlight.current) onClose() }}
    >
      <form onSubmit={event => { event.preventDefault(); void run() }} className="grid gap-3 text-[13px] text-ink-secondary">
        <fieldset disabled={saving} className="grid min-w-0 gap-3">{children}</fieldset>
        {error && <p role="alert" className="break-words text-status-error">{localizeText(error)}</p>}
        {!error && warning && (
          <p role="status" className="break-words rounded-lg border border-line bg-canvas px-3 py-2 text-xs text-ink">
            {localizeText(warning)}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <Button size="sm" onClick={onClose} disabled={saving}>{t('取消')}</Button>
          <Button size="sm" type="submit" variant="primary" disabled={saving || disabled}>
            {saving ? t('处理中…') : warning ? resolvedWarningLabel : label}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

function isSameOriginUrl(entered: string, resolved: string): boolean {
  const safeResolved = safeExternalUrl(resolved)
  if (!safeResolved) return false
  try {
    return new URL(entered).origin === new URL(safeResolved).origin
  } catch {
    return false
  }
}

function CredentialDialog({ accountId, entry, remove, onClose, onSaved }: {
  accountId: string; entry?: HermesEnvKeyItem; remove?: boolean; onClose: () => void; onSaved: () => void
}) {
  const [key, setKey] = useState(entry?.key ?? '')
  const [value, setValue] = useState('')
  const [error, setError] = useState<string>()
  const [unreachableWarning, setUnreachableWarning] = useState<string>()

  const clearFeedback = () => {
    setError(undefined)
    setUnreachableWarning(undefined)
  }

  if (remove && entry) {
    return (
      <GatewayFormDialog
        title={t('清除供应商凭据')}
        scope={entry.key}
        label={t('清除凭据')}
        danger
        onClose={onClose}
        submit={async () => {
          await gatewayRpc({ accountId, op: 'deleteProviderEnv', key: entry.key })
          onSaved()
        }}
      >
        <p>{t('使用此凭据的请求可能在重新配置前失败。')}</p>
      </GatewayFormDialog>
    )
  }

  const targetKey = entry?.key || key.trim()
  const submit = async () => {
    const trimmedValue = value.trim()
    if (!unreachableWarning) {
      const res = await gatewayRpc<HermesProviderValidateResult>({
        accountId,
        op: 'validateProviderCredential',
        key: targetKey,
        value: trimmedValue
      })
      if (!res.ok) {
        if (res.reachable) {
          setError(res.message ? localizeText(res.message) : t('凭据验证失败'))
          return false
        }
        setUnreachableWarning(res.message ? localizeText(res.message) : t('网络不可达，无法验证凭据有效性'))
        return false
      }
    }
    await gatewayRpc({ accountId, op: 'setProviderEnv', key: targetKey, value: trimmedValue })
    onSaved()
    return true
  }

  return (
    <ValidatedFormDialog
      title={entry ? t('更新供应商凭据') : t('添加供应商凭据')}
      scope={entry?.key}
      label={t('保存凭据')}
      error={error}
      warning={unreachableWarning}
      onError={setError}
      onClose={onClose}
      submit={submit}
      disabled={!/^[A-Z0-9_]{1,128}$/.test(targetKey) || !value.trim()}
    >
      {!entry && (
        <label className="grid gap-1.5">{t('环境变量名')}
          <input
            className={gatewayField}
            value={key}
            onChange={event => { setKey(event.target.value); clearFeedback() }}
            required
            autoComplete="off"
          />
        </label>
      )}
      <label className="grid gap-1.5">{t('新凭据')}
        <input
          className={gatewayField}
          value={value}
          type="password"
          onChange={event => { setValue(event.target.value); clearFeedback() }}
          required
          autoComplete="new-password"
        />
      </label>
    </ValidatedFormDialog>
  )
}

function EndpointDialog({
  accountId,
  endpoint,
  onClose,
  onSaved
}: {
  accountId: string
  endpoint?: HermesCustomEndpoint
  onClose: () => void
  onSaved: () => void
}) {
  const editing = Boolean(endpoint)
  const [name, setName] = useState(endpoint?.name ?? '')
  const [baseUrl, setBaseUrl] = useState(endpoint?.baseUrl ?? '')
  const [model, setModel] = useState(endpoint?.model ?? '')
  const [apiKey, setApiKey] = useState('')
  const [clearApiKey, setClearApiKey] = useState(false)
  const [apiMode, setApiMode] = useState<HermesCustomEndpointInput['apiMode']>(
    modes.find(mode => mode.value === endpoint?.apiMode)?.value ?? ''
  )
  const [contextLength, setContextLength] = useState(
    typeof endpoint?.contextLength === 'number' && endpoint.contextLength > 0 ? String(endpoint.contextLength) : ''
  )
  const [discoverModels, setDiscoverModels] = useState(endpoint?.discoverModels ?? true)
  const loginVersion = useSafeHermesLoginVersion(accountId)
  const [makeDefault, setMakeDefault] = useState(false)
  const [error, setError] = useState<string>()
  const [unreachableWarning, setUnreachableWarning] = useState<string>()
  const [testingEndpoint, setTestingEndpoint] = useState(false)
  const [testResult, setTestResult] = useState<HermesCustomEndpointValidateResult>()
  const testSeqRef = useRef(0)

  useEffect(() => () => {
    testSeqRef.current += 1
  }, [])

  const clearFeedback = () => {
    testSeqRef.current += 1
    setTestingEndpoint(false)
    setError(undefined)
    setUnreachableWarning(undefined)
    setTestResult(undefined)
  }

  const testEndpointConnection = async () => {
    const trimmedUrl = baseUrl.trim()
    if (!trimmedUrl || testingEndpoint) return
    const versionAtStart = loginVersion
    const seq = ++testSeqRef.current
    const isCurrent = () => testSeqRef.current === seq && hermesLoginVersion(accountId) === versionAtStart
    setTestingEndpoint(true)
    setError(undefined)
    setTestResult(undefined)
    try {
      const res = await gatewayRpc<HermesCustomEndpointValidateResult>({
        accountId,
        op: 'validateCustomEndpoint',
        endpoint: {
          name: name.trim() || 'custom',
          baseUrl: trimmedUrl,
          model: model.trim(),
          ...(clearApiKey ? {} : apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          apiMode
        }
      })
      if (!isCurrent()) return
      setTestResult(res)
    } catch (err) {
      if (isCurrent()) {
        setError(gatewayError(err))
      }
    } finally {
      if (isCurrent()) {
        setTestingEndpoint(false)
      }
    }
  }

  const submit = async () => {
    let targetBaseUrl = baseUrl.trim()
    const trimmedContext = contextLength.trim()
    let parsedContextLength: number | null | undefined
    if (trimmedContext !== '') {
      const numeric = Number(trimmedContext)
      if (!Number.isSafeInteger(numeric) || numeric <= 0) {
        setError(t('上下文长度须为正整数，或留空以自动/清除限制'))
        return false
      }
      parsedContextLength = numeric
    } else if (editing && endpoint?.contextLength != null) {
      parsedContextLength = null
    }

    const trimmedApiKey = clearApiKey ? '' : apiKey.trim()
    let discoveredModels: string[] | undefined
    const shouldValidate = !editing || targetBaseUrl !== (endpoint?.baseUrl ?? '') || Boolean(trimmedApiKey)
    if (shouldValidate && !unreachableWarning) {
      const res = await gatewayRpc<HermesProviderValidateResult>({
        accountId,
        op: 'validateProviderCredential',
        key: 'OPENAI_BASE_URL',
        value: targetBaseUrl,
        ...(trimmedApiKey ? { apiKey: trimmedApiKey } : {})
      })
      if (!res.ok) {
        if (res.reachable) {
          setError(res.message ? localizeText(res.message) : t('端点或凭据验证失败'))
          return false
        }
        setUnreachableWarning(res.message ? localizeText(res.message) : t('网络不可达，无法验证凭据有效性'))
        return false
      }
      if (res.resolvedBaseUrl && isSameOriginUrl(targetBaseUrl, res.resolvedBaseUrl)) {
        targetBaseUrl = res.resolvedBaseUrl
      }
      if (Array.isArray(res.models) && res.models.length > 0) {
        discoveredModels = res.models
      }
    }
    const payload: HermesCustomEndpointInput = {
      ...(endpoint?.id ? { id: endpoint.id } : {}),
      name: name.trim(),
      baseUrl: targetBaseUrl,
      model: model.trim(),
      ...(clearApiKey ? { clearApiKey: true } : { apiKey: trimmedApiKey }),
      apiMode,
      ...(parsedContextLength !== undefined ? { contextLength: parsedContextLength } : {}),
      discoverModels,
      ...(discoveredModels ? { models: discoveredModels } : {}),
      makeDefault
    }
    await gatewayRpc({
      accountId,
      op: 'saveCustomEndpoint',
      endpoint: payload
    })
    onSaved()
    return true
  }

  return (
    <ValidatedFormDialog
      title={editing ? t('编辑兼容端点') : t('新增兼容端点')}
      scope={endpoint?.name}
      label={editing ? t('保存端点') : t('添加端点')}
      error={error}
      warning={unreachableWarning}
      onError={setError}
      onClose={onClose}
      disabled={!name.trim() || !baseUrl.trim() || !model.trim()}
      submit={submit}
    >
      <label className="grid gap-1.5">{t('端点名称')}
        <input value={name} onChange={event => { setName(event.target.value); clearFeedback() }} className={gatewayField} required />
      </label>
      <label className="grid gap-1.5">Base URL
        <input value={baseUrl} onChange={event => { setBaseUrl(event.target.value); clearFeedback() }} className={gatewayField} type="url" required />
      </label>
      <label className="grid gap-1.5">{t('模型 ID')}
        <input value={model} onChange={event => { setModel(event.target.value); clearFeedback() }} className={gatewayField} required />
      </label>
      <label className="grid gap-1.5">API Key{editing && endpoint?.hasApiKey ? t('（留空保留原值）') : t('（可选）')}
        <input
          value={apiKey}
          disabled={clearApiKey}
          placeholder={editing && endpoint?.hasApiKey ? (endpoint.apiKeyPreview || t('已配置（留空保留）')) : undefined}
          onChange={event => { setApiKey(event.target.value); clearFeedback() }}
          className={gatewayField}
          type="password"
          autoComplete="new-password"
        />
      </label>
      {editing && endpoint?.hasApiKey && (
        <label className="flex items-center gap-2 text-xs text-ink">
          <input
            type="checkbox"
            checked={clearApiKey}
            onChange={event => {
              setClearApiKey(event.target.checked)
              if (event.target.checked) setApiKey('')
              clearFeedback()
            }}
          />
          {t('清空已保存的 API Key')}
        </label>
      )}
      <label className="grid gap-1.5">{t('上下文长度（留空自动/清除）')}
        <input
          aria-label={t('上下文长度')}
          type="number"
          min={1}
          step={1}
          placeholder={t('自动')}
          value={contextLength}
          onChange={event => { setContextLength(event.target.value); clearFeedback() }}
          className={gatewayField}
        />
      </label>
      <div className="grid gap-1.5">{t('请求协议')}
        <Select
          aria-label={t('请求协议')}
          value={apiMode ?? ''}
          onValueChange={value => {
            setApiMode(modes.find(mode => mode.value === value)?.value ?? '')
            clearFeedback()
          }}
          options={modes.map(m => ({ value: m.value, label: t(m.label) }))}
        />
      </div>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={discoverModels} onChange={event => { setDiscoverModels(event.target.checked); clearFeedback() }} />
        {t('自动发现端点模型')}
      </label>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={makeDefault} onChange={event => { setMakeDefault(event.target.checked); clearFeedback() }} />
        {editing ? t('保存后设为默认') : t('添加后设为默认')}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="secondary"
          disabled={!baseUrl.trim() || testingEndpoint}
          onClick={() => void testEndpointConnection()}
        >
          {testingEndpoint ? t('测试中…') : t('测试连接')}
        </Button>
        {testResult && (
          <span
            role={testResult.ok ? 'status' : 'alert'}
            className={testResult.ok ? 'text-xs text-emerald-700 dark:text-emerald-300' : 'text-xs text-status-error'}
          >
            {testResult.ok
              ? t('连接成功 · 发现 {count} 个模型{transport}', {
                  count: testResult.models.length,
                  transport: testResult.transportChecked ? ` (${testResult.transportChecked})` : ''
                })
              : (testResult.message ? localizeText(testResult.message) : (testResult.reachable ? t('端点返回异常') : t('端点不可达')))}
          </span>
        )}
      </div>
      {testResult?.resolvedBaseUrl && testResult.resolvedBaseUrl !== baseUrl.trim() && (
        <p className="text-[11px] text-ink-muted">
          {t('解析后的 Base URL：')}<code className="font-mono">{testResult.resolvedBaseUrl}</code>
        </p>
      )}
    </ValidatedFormDialog>
  )
}

function safeBaseLabel(value: string) {
  try {
    const url = new URL(value)
    return url.origin + url.pathname
  } catch { return undefined }
}

function CredentialPoolDialog({ accountId, onClose, onSaved }: {
  accountId: string; onClose: () => void; onSaved: () => void
}) {
  const [provider, setProvider] = useState('')
  const [label, setLabel] = useState('')
  const [apiKey, setApiKey] = useState('')

  return (
    <GatewayFormDialog title={t('添加池凭据')} label={t('添加凭据')} onClose={onClose}
      disabled={!/^[a-z0-9][a-z0-9_.:-]{0,127}$/i.test(provider.trim()) || !apiKey.trim()}
      submit={async () => {
        await gatewayRpc({
          accountId,
          op: 'addPoolCredential',
          provider: provider.trim(),
          label: label.trim(),
          apiKey: apiKey.trim()
        })
        onSaved()
      }}>
      <label className="grid gap-1.5">{t('供应商 ID')}
        <input className={gatewayField} value={provider} maxLength={128} required autoComplete="off"
          onChange={event => setProvider(event.target.value)} />
      </label>
      <label className="grid gap-1.5">{t('备注（可选）')}
        <input className={gatewayField} value={label} maxLength={120} onChange={event => setLabel(event.target.value)} />
      </label>
      <label className="grid gap-1.5">{t('池 API Key')}
        <input className={gatewayField} value={apiKey} maxLength={8192} required type="password" autoComplete="new-password"
          onChange={event => setApiKey(event.target.value)} />
      </label>
    </GatewayFormDialog>
  )
}

export function HermesProviderPanel({ accountId }: { accountId: string }) {
  const env = useGatewayQuery(useCallback(() => gatewayRpc<HermesEnvKeyItem[]>({ accountId, op: 'listProviderEnv' }), [accountId]))
  const pools = useGatewayQuery(useCallback(() => gatewayRpc<HermesCredentialPool[]>({ accountId, op: 'listCredentialPools' }), [accountId]))
  const endpoints = useGatewayQuery(useCallback(() => gatewayRpc<HermesCustomEndpoint[]>({ accountId, op: 'listCustomEndpoints' }), [accountId]))
  const [credential, setCredential] = useState<{ entry?: HermesEnvKeyItem; remove?: boolean }>()
  const [poolDialogOpen, setPoolDialogOpen] = useState(false)
  const [poolDelete, setPoolDelete] = useState<{ provider: string; index: number; label: string }>()
  const [poolNotice, setPoolNotice] = useState('')
  const [action, setAction] = useState<{ type: 'activate' | 'delete' | 'edit'; endpoint: HermesCustomEndpoint } | { type: 'create' }>()

  return (
    <div className="grid gap-4">
      <HermesProviderOAuthSection accountId={accountId} onChanged={() => { env.refresh(); pools.refresh() }} />
      <section className="overflow-hidden rounded-2xl border border-line bg-surface">
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
          <h2 className="text-[13px] font-semibold">{t('供应商凭据')}</h2>
          <div className="flex gap-2">
            <RefreshButton loading={env.loading} onClick={env.refresh} />
            <Button size="sm" variant="primary" disabled={!env.data} onClick={() => setCredential({})}><Plus />{t('添加凭据')}</Button>
          </div>
        </header>
        {env.error && <p role="alert" className="px-4 py-3 text-[13px] text-status-error">{localizeText(env.error)}</p>}
        {env.data?.length === 0 && <p className="px-4 py-3 text-[13px] text-ink-secondary">{t('暂无凭据')}</p>}
        <ul className="divide-y divide-line">
          {env.data?.map(entry => (
            <li className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-[13px]" key={entry.key}>
              <div className="min-w-0">
                <p className="break-all font-mono">{entry.key}</p>
                <p className="text-xs text-ink-secondary">
                  {[
                    entry.label || entry.providerLabel,
                    entry.configured ? t('已配置') : t('未配置'),
                    entry.configured && entry.redactedValue ? entry.redactedValue : undefined
                  ].filter(Boolean).join(' · ')}
                </p>
                {entry.description && <p className="mt-0.5 text-[11.5px] text-ink-muted">{entry.description}</p>}
              </div>
              <div className="flex gap-1">
                <Button size="sm" variant="ghost" onClick={() => setCredential({ entry })}>{entry.configured ? t('替换') : t('设置')}</Button>
                {entry.configured && <Button size="sm" variant="danger" onClick={() => setCredential({ entry, remove: true })}>{t('清除')}</Button>}
              </div>
            </li>
          ))}
        </ul>
      </section>
      <section className="overflow-hidden rounded-2xl border border-line bg-surface">
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
          <h2 className="text-[13px] font-semibold">{t('凭据池')}</h2>
          <div className="flex gap-2">
            <RefreshButton loading={pools.loading} onClick={() => { setPoolNotice(''); pools.refresh() }} />
            <Button size="sm" variant="primary" disabled={!pools.data} onClick={() => { setPoolNotice(''); setPoolDialogOpen(true) }}><Plus />{t('添加池凭据')}</Button>
          </div>
        </header>
        {poolNotice && <p role="status" className="border-b border-line px-4 py-2 text-xs text-ink-secondary">{poolNotice}</p>}
        {pools.error && <p role="alert" className="px-4 py-3 text-[13px] text-status-error">{localizeText(pools.error)}</p>}
        {pools.data?.length === 0 && <p className="px-4 py-3 text-[13px] text-ink-secondary">{t('暂无池凭据')}</p>}
        <div className="divide-y divide-line">
          {pools.data?.map(pool => (
            <div key={pool.provider} className="px-4 py-3">
              <h3 className="break-all text-[13px] font-medium">{pool.provider}</h3>
              <ul className="mt-1 divide-y divide-line/60 text-[13px] text-ink-secondary">
                {pool.entries.map((entry, idx) => {
                  const entryIndex = entry.index >= 1 ? entry.index : idx + 1
                  const entryLabel = entry.label || t('未命名凭据')
                  return (
                    <li key={entry.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                      <div className="min-w-0 flex-1">
                        <span className="break-all text-ink">{entryLabel}</span>
                        <span className="ml-2 text-xs text-ink-secondary">{[
                          entry.authType === 'api_key' ? 'API Key' : entry.authType === 'oauth' ? 'OAuth' : entry.authType,
                          entry.requestCount === undefined ? undefined : t('{count} 次请求', { count: entry.requestCount })
                        ].filter(Boolean).join(' · ')}</span>
                      </div>
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => setPoolDelete({ provider: pool.provider, index: entryIndex, label: entryLabel })}
                      >
                        {t('删除')}
                      </Button>
                    </li>
                  )
                })}
              </ul>
            </div>
          ))}
        </div>
      </section>
      <section className="overflow-hidden rounded-2xl border border-line bg-surface">
        <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
          <h2 className="text-[13px] font-semibold">{t('自定义兼容端点')}</h2>
          <div className="flex gap-2">
            <RefreshButton loading={endpoints.loading} onClick={endpoints.refresh} />
            <Button size="sm" variant="primary" disabled={!endpoints.data} onClick={() => setAction({ type: 'create' })}><Plus />{t('新增端点')}</Button>
          </div>
        </header>
        {endpoints.error && <p role="alert" className="px-4 py-3 text-[13px] text-status-error">{localizeText(endpoints.error)}</p>}
        {endpoints.data?.length === 0 && <p className="px-4 py-3 text-[13px] text-ink-secondary">{t('暂无端点')}</p>}
        <ul className="divide-y divide-line">
          {endpoints.data?.map(endpoint => (
            <li className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-[13px]" key={endpoint.id}>
              <div className="min-w-0 break-words">
                <p className="font-medium">{endpoint.name}{endpoint.active && <span className="ml-2 text-xs text-ink-secondary">{t('默认')}</span>}</p>
                <p className="text-xs text-ink-secondary">
                  {[
                    endpoint.model,
                    safeBaseLabel(endpoint.baseUrl),
                    typeof endpoint.contextLength === 'number' && endpoint.contextLength > 0 ? t('上下文 {length}', { length: endpoint.contextLength }) : undefined,
                    endpoint.apiKeyPreview || undefined
                  ].filter(Boolean).join(' · ')}
                </p>
              </div>
              <div className="flex gap-1">
                <Button size="sm" variant="ghost" onClick={() => setAction({ type: 'edit', endpoint })}>{t('编辑')}</Button>
                {!endpoint.active && <Button size="sm" variant="ghost" onClick={() => setAction({ type: 'activate', endpoint })}>{t('设为默认')}</Button>}
                <Button size="sm" variant="danger" onClick={() => setAction({ type: 'delete', endpoint })}>{t('删除')}</Button>
              </div>
            </li>
          ))}
        </ul>
      </section>
      {credential && <CredentialDialog accountId={accountId} {...credential} onSaved={env.refresh} onClose={() => setCredential(undefined)} />}
      {poolDialogOpen && <CredentialPoolDialog accountId={accountId} onSaved={pools.refresh} onClose={() => setPoolDialogOpen(false)} />}
      {poolDelete && (
        <GatewayFormDialog
          title={t('删除池凭据')}
          scope={`${poolDelete.provider} · ${poolDelete.label}`}
          label={t('删除凭据')}
          danger
          onClose={() => setPoolDelete(undefined)}
          submit={async () => {
            const result = await gatewayRpc<HermesPoolDeleteResult & { error?: string; message?: string; detail?: string }>({
              accountId,
              op: 'deletePoolCredential',
              provider: poolDelete.provider,
              index: poolDelete.index
            })
            if (result && 'ok' in result && result.ok === false) {
              const detail = [result.error, result.message, result.detail].find(
                (item): item is string => typeof item === 'string' && item.trim().length > 0
              )
              throw new Error(detail ? localizeText(detail.trim()) : t('删除池凭据失败'))
            }
            const parts = [t('已删除 {provider} 凭据（剩余 {count} 条）', { provider: result.provider || poolDelete.provider, count: result.count })]
            if (result.cleaned?.length) parts.push(t('已清理：{items}', { items: result.cleaned.join(t('、')) }))
            if (result.hints?.length) parts.push(t('提示：{hints}', { hints: result.hints.join(t('；')) }))
            setPoolNotice(parts.join(' · '))
            pools.refresh()
            env.refresh()
          }}
        >
          <p>{t('将从 {provider} 凭据池移除第 {index} 条凭据，此操作不可撤销。', { provider: poolDelete.provider, index: poolDelete.index })}</p>
        </GatewayFormDialog>
      )}
      {action?.type === 'create' && <EndpointDialog accountId={accountId} onSaved={endpoints.refresh} onClose={() => setAction(undefined)} />}
      {action?.type === 'edit' && <EndpointDialog accountId={accountId} endpoint={action.endpoint} onSaved={endpoints.refresh} onClose={() => setAction(undefined)} />}
      {action && action.type !== 'create' && action.type !== 'edit' && (
        <GatewayFormDialog title={action.type === 'activate' ? t('设为默认端点') : t('删除兼容端点')} scope={action.endpoint.name}
          label={action.type === 'activate' ? t('设为默认') : t('删除端点')} danger={action.type === 'delete'} onClose={() => setAction(undefined)}
          submit={async () => {
            await gatewayRpc({ accountId, op: action.type === 'activate' ? 'activateCustomEndpoint' : 'deleteCustomEndpoint',
              endpointId: action.endpoint.id })
            endpoints.refresh()
          }}>
          <p>{action.type === 'activate' ? t('当前 Profile 的默认端点将随之更新。') : t('将删除当前 Profile 保存的此端点配置。')}</p>
        </GatewayFormDialog>
      )}
    </div>
  )
}
