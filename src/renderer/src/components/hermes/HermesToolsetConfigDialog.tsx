import { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type {
  HermesComputerUseStatus,
  HermesGatewayActionStatus,
  HermesTerminalBackendsView,
  HermesToolsetConfigView,
  HermesToolsetEnvSaveResult,
  HermesToolsetModelsView,
  HermesToolsetPostSetupResult,
  HermesToolsetProviderRow,
  HermesToolsetProviderSaveResult
} from '@shared/ipc'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { Select } from '@/components/ui/Select'
import { cn } from '@/lib/cn'
import { localizeText, t } from '@/lib/i18n'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { gatewayField } from './HermesGatewayFormDialog'
import { gatewayError, gatewayRpc, useSafeHermesLoginVersion, useScopedGatewayQuery } from './hermesGatewayData'

const readinessLabels: Record<string, string> = {
  ready: '就绪',
  needs_keys: '缺少密钥',
  needs_auth: '需要授权',
  needs_setup: '待初始化',
  unavailable: '不可用'
}

const POST_SETUP_POLL_MS = 1_200
const POST_SETUP_MAX_POLLS = 100

export function HermesToolsetConfigDialog({
  accountId,
  toolsetName,
  toolsetLabel,
  onClose,
  onSaved
}: {
  accountId: string
  toolsetName: string
  toolsetLabel?: string
  onClose: () => void
  onSaved?: () => void
}) {
  const loginVersion = useSafeHermesLoginVersion(accountId)
  const readConfig = useCallback(
    () => gatewayRpc<HermesToolsetConfigView>({ accountId, op: 'getToolsetConfig', name: toolsetName }),
    [accountId, toolsetName]
  )
  const configQuery = useScopedGatewayQuery(accountId, readConfig)

  const [selectedProvider, setSelectedProvider] = useState('')
  const [modelsView, setModelsView] = useState<HermesToolsetModelsView>()
  const [modelsLoading, setModelsLoading] = useState(false)
  const [selectedModel, setSelectedModel] = useState('')
  const [envDrafts, setEnvDrafts] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const [postSetupStatus, setPostSetupStatus] = useState<{
    key: string
    running: boolean
    exitCode: number | null
    lines: string[]
    error?: string
  }>()

  const activeProviderName = selectedProvider || configQuery.data?.activeProvider || configQuery.data?.providers[0]?.name || ''
  const activeRow: HermesToolsetProviderRow | undefined = configQuery.data?.providers.find(p => p.name === activeProviderName)

  const postSetupTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const postSetupGenRef = useRef(0)
  const mountedRef = useRef(true)
  const accountRef = useRef(accountId)
  accountRef.current = accountId
  const toolsetRef = useRef(toolsetName)
  toolsetRef.current = toolsetName

  const isCurrentScope = (targetAccount: string, targetToolset: string, versionAtStart: number) =>
    mountedRef.current &&
    accountRef.current === targetAccount &&
    toolsetRef.current === targetToolset &&
    hermesLoginVersion(targetAccount) === versionAtStart

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const stopPostSetupPolling = useCallback(() => {
    postSetupGenRef.current += 1
    if (postSetupTimerRef.current !== undefined) {
      clearTimeout(postSetupTimerRef.current)
      postSetupTimerRef.current = undefined
    }
  }, [])

  const handleClose = useCallback(() => {
    stopPostSetupPolling()
    onClose()
  }, [onClose, stopPostSetupPolling])

  useEffect(() => {
    stopPostSetupPolling()
    setSelectedProvider('')
    setEnvDrafts({})
    setBusy(false)
    setNotice('')
    setError('')
    setPostSetupStatus(undefined)
    return () => {
      stopPostSetupPolling()
    }
  }, [accountId, toolsetName, loginVersion, stopPostSetupPolling])

  useEffect(() => {
    let disposed = false
    const targetAccount = accountId
    const targetToolset = toolsetName
    const versionAtStart = loginVersion
    setModelsLoading(true)
    void gatewayRpc<HermesToolsetModelsView>({
      accountId: targetAccount,
      op: 'getToolsetModels',
      name: targetToolset,
      ...(activeProviderName ? { provider: activeProviderName } : {})
    })
      .then(data => {
        if (disposed || !isCurrentScope(targetAccount, targetToolset, versionAtStart)) return
        setModelsView(data)
        setSelectedModel(data.current || data.default || data.models[0]?.id || '')
      })
      .catch(() => {
        if (disposed || !isCurrentScope(targetAccount, targetToolset, versionAtStart)) return
        setModelsView(undefined)
        setSelectedModel('')
      })
      .finally(() => {
        if (!disposed && isCurrentScope(targetAccount, targetToolset, versionAtStart)) {
          setModelsLoading(false)
        }
      })
    return () => { disposed = true }
  }, [accountId, toolsetName, activeProviderName, loginVersion])

  const selectProvider = async (providerName: string, capability?: 'search' | 'extract') => {
    if (busy) return
    const targetAccount = accountId
    const targetToolset = toolsetName
    const versionAtStart = loginVersion
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await gatewayRpc<HermesToolsetProviderSaveResult>({
        accountId: targetAccount,
        op: 'setToolsetProvider',
        name: targetToolset,
        provider: providerName,
        ...(capability ? { capability } : {})
      })
      if (!isCurrentScope(targetAccount, targetToolset, versionAtStart)) return
      setSelectedProvider(providerName)
      setNotice(
        res.needsNousAuth
          ? t('已选择 {provider}，但当前尚未完成 Nous Portal 授权（{feature}）。', { provider: providerName, feature: res.feature || 'tool_gateway' })
          : capability === 'search'
            ? t('已将 搜索 后端切换为 {provider}。', { provider: providerName })
            : capability === 'extract'
              ? t('已将 提取 后端切换为 {provider}。', { provider: providerName })
              : t('已将供应商切换为 {provider}。', { provider: providerName })
      )
      configQuery.refresh()
      onSaved?.()
    } catch (err) {
      if (isCurrentScope(targetAccount, targetToolset, versionAtStart)) setError(gatewayError(err))
    } finally {
      if (isCurrentScope(targetAccount, targetToolset, versionAtStart)) setBusy(false)
    }
  }

  const saveModel = async () => {
    if (busy || !selectedModel) return
    const targetAccount = accountId
    const targetToolset = toolsetName
    const versionAtStart = loginVersion
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await gatewayRpc({
        accountId: targetAccount,
        op: 'setToolsetModel',
        name: targetToolset,
        model: selectedModel,
        ...(activeProviderName ? { provider: activeProviderName } : {})
      })
      if (!isCurrentScope(targetAccount, targetToolset, versionAtStart)) return
      setNotice(t('已保存工具集模型：{model}', { model: selectedModel }))
      onSaved?.()
    } catch (err) {
      if (isCurrentScope(targetAccount, targetToolset, versionAtStart)) setError(gatewayError(err))
    } finally {
      if (isCurrentScope(targetAccount, targetToolset, versionAtStart)) setBusy(false)
    }
  }

  const saveEnv = async () => {
    if (busy || !activeRow?.envVars.length) return
    const payload: Record<string, string> = {}
    for (const envVar of activeRow.envVars) {
      const val = (envDrafts[envVar.key] ?? '').trim()
      if (val) payload[envVar.key] = val
    }
    if (!Object.keys(payload).length) {
      setError(t('请至少填写一个需要保存的环境变量值'))
      return
    }
    const targetAccount = accountId
    const targetToolset = toolsetName
    const versionAtStart = loginVersion
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const res = await gatewayRpc<HermesToolsetEnvSaveResult>({
        accountId: targetAccount,
        op: 'setToolsetEnv',
        name: targetToolset,
        env: payload
      })
      if (!isCurrentScope(targetAccount, targetToolset, versionAtStart)) return
      const savedKeys = Array.isArray(res.saved) ? res.saved : []
      const skippedKeys = Array.isArray(res.skipped) ? res.skipped : []
      if (savedKeys.length > 0) {
        setEnvDrafts(current => {
          const next = { ...current }
          for (const k of savedKeys) delete next[k]
          return next
        })
        setNotice(t('已保存环境变量：{keys}', { keys: savedKeys.join(t('、')) }))
        configQuery.refresh()
        onSaved?.()
      }
      if (skippedKeys.length > 0) {
        setError(t('以下环境变量未保存（已跳过）：{keys}', { keys: skippedKeys.join(t('、')) }))
      } else if (savedKeys.length === 0) {
        setError(t('网关未保存任何环境变量'))
      }
    } catch (err) {
      if (isCurrentScope(targetAccount, targetToolset, versionAtStart)) setError(gatewayError(err))
    } finally {
      if (isCurrentScope(targetAccount, targetToolset, versionAtStart)) setBusy(false)
    }
  }

  const triggerPostSetup = async (key: string) => {
    if (busy || postSetupStatus?.running) return
    const targetAccount = accountId
    const targetToolset = toolsetName
    const versionAtStart = loginVersion
    stopPostSetupPolling()
    const pollGen = postSetupGenRef.current
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const started = await gatewayRpc<HermesToolsetPostSetupResult>({
        accountId: targetAccount,
        op: 'runToolsetPostSetup',
        name: targetToolset,
        key
      })
      if (postSetupGenRef.current !== pollGen || !isCurrentScope(targetAccount, targetToolset, versionAtStart)) return
      setPostSetupStatus({ key, running: true, exitCode: null, lines: [] })
      let attempts = 0
      const poll = async () => {
        if (postSetupGenRef.current !== pollGen || !isCurrentScope(targetAccount, targetToolset, versionAtStart)) return
        try {
          const st = await gatewayRpc<HermesGatewayActionStatus>({
            accountId: targetAccount,
            op: 'getGatewayActionStatus',
            name: started.name || 'tools-post-setup',
            lines: 80,
            ...(started.actionId ? { actionId: started.actionId } : {})
          })
          if (postSetupGenRef.current !== pollGen || !isCurrentScope(targetAccount, targetToolset, versionAtStart)) return
          setPostSetupStatus({
            key,
            running: st.running,
            exitCode: st.exitCode,
            lines: st.lines
          })
          if (!st.running) {
            configQuery.refresh()
            onSaved?.()
            return
          }
          attempts += 1
          if (attempts < POST_SETUP_MAX_POLLS && postSetupGenRef.current === pollGen) {
            postSetupTimerRef.current = setTimeout(() => {
              postSetupTimerRef.current = undefined
              void poll()
            }, POST_SETUP_POLL_MS)
          } else if (postSetupGenRef.current === pollGen) {
            setPostSetupStatus(cur => cur ? { ...cur, running: false, error: t('后置安装状态轮询超时，请稍后刷新查看结果。') } : undefined)
          }
        } catch (err) {
          if (postSetupGenRef.current !== pollGen || !isCurrentScope(targetAccount, targetToolset, versionAtStart)) return
          setPostSetupStatus(cur => cur ? { ...cur, running: false, error: gatewayError(err) } : undefined)
        }
      }
      void poll()
    } catch (err) {
      if (postSetupGenRef.current === pollGen && isCurrentScope(targetAccount, targetToolset, versionAtStart)) {
        setError(gatewayError(err))
      }
    } finally {
      if (postSetupGenRef.current === pollGen && isCurrentScope(targetAccount, targetToolset, versionAtStart)) {
        setBusy(false)
      }
    }
  }

  const config = configQuery.data

  return (
    <Dialog
      open
      title={t('工具集配置')}
      description={toolsetLabel ? `${toolsetLabel} (${toolsetName})` : toolsetName}
      showDescription
      className="w-[min(92vw,640px)]"
      onOpenChange={open => { if (!open && !busy) handleClose() }}
      footer={<Button size="sm" disabled={busy} onClick={handleClose}>{t('Close')}</Button>}
    >
      <div className="space-y-4 text-[13px] text-ink-secondary">
        {configQuery.loading && !config && <p role="status">{t('正在读取工具集配置…')}</p>}
        {configQuery.error && <p role="alert" className="text-status-error">{localizeText(configQuery.error)}</p>}
        {error && <p role="alert" className="text-status-error">{localizeText(error)}</p>}
        {notice && <p role="status" className="rounded-lg border border-line bg-canvas px-3 py-2 text-xs text-ink">{notice}</p>}

        {config && !config.hasCategory && (
          <p className="text-xs text-ink-secondary">{t('此工具集暂无专用供应商或环境变量配置项。')}</p>
        )}

        {config && config.hasCategory && (
          <>
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold text-ink">{t('供应商选择')}</h3>
                <RefreshButton loading={configQuery.loading} onClick={configQuery.refresh} />
              </div>
              {toolsetName === 'web' && (config.activeSearchBackend || config.activeExtractBackend) && (
                <p className="text-xs text-ink-muted">
                  {t('当前搜索后端：{search}{searchNous} · 提取后端：{extract}{extractNous}', {
                    search: config.activeSearchBackend || t('默认'),
                    searchNous: config.searchViaNous ? ' (Nous)' : '',
                    extract: config.activeExtractBackend || t('默认'),
                    extractNous: config.extractViaNous ? ' (Nous)' : ''
                  })}
                </p>
              )}
              <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line">
                {config.providers.map(prov => {
                  const statusLabel = prov.status ? (readinessLabels[prov.status] ? t(readinessLabels[prov.status]) : prov.status) : ''
                  const selected = prov.name === activeProviderName
                  return (
                    <li key={prov.name} className={cn('flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2.5', selected && 'bg-hover/60')}>
                      <button
                        type="button"
                        className="min-w-[200px] flex-1 basis-52 text-left"
                        onClick={() => setSelectedProvider(prov.name)}
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-medium text-ink">{prov.name}</span>
                          {prov.isActive && <span className="whitespace-nowrap rounded bg-accent-50/80 px-1.5 py-0.5 text-[10.5px] text-ink">{t('当前生效')}</span>}
                          {prov.badge && <span className="whitespace-nowrap rounded bg-hover px-1.5 py-0.5 text-[10.5px] text-ink-secondary">{prov.badge}</span>}
                          {statusLabel && <span className="whitespace-nowrap text-[11px] text-ink-muted">{statusLabel}</span>}
                        </div>
                      </button>
                      <div className="flex shrink-0 flex-wrap gap-1">
                        {toolsetName === 'web' && prov.capabilities?.length ? (
                          <>
                            {prov.capabilities.includes('search') && (
                              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void selectProvider(prov.name, 'search')}>
                                {t('设为搜索')}
                              </Button>
                            )}
                            {prov.capabilities.includes('extract') && (
                              <Button size="sm" variant="ghost" disabled={busy} onClick={() => void selectProvider(prov.name, 'extract')}>
                                {t('设为提取')}
                              </Button>
                            )}
                          </>
                        ) : (
                          <Button size="sm" variant="secondary" disabled={busy} onClick={() => void selectProvider(prov.name)}>
                            {t('设为当前')}
                          </Button>
                        )}
                        {prov.postSetup && (
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={busy || Boolean(postSetupStatus?.running)}
                            onClick={() => void triggerPostSetup(prov.postSetup!)}
                          >
                            {postSetupStatus?.running && postSetupStatus.key === prov.postSetup ? t('安装中…') : t('后置安装')}
                          </Button>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            </div>

            {activeRow && activeRow.envVars.length > 0 && (
              <div className="space-y-2 rounded-xl border border-line bg-canvas p-3">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="text-xs font-semibold text-ink">{t('{name} 环境变量', { name: activeRow.name })}</h3>
                  <Button size="sm" variant="primary" disabled={busy} onClick={() => void saveEnv()}>
                    {t('保存环境变量')}
                  </Button>
                </div>
                <div className="grid gap-2.5">
                  {activeRow.envVars.map(envVar => (
                    <label key={envVar.key} className="grid gap-1 text-xs">
                      <span className="flex items-center justify-between gap-2">
                        <span className="font-mono text-ink">{envVar.key}</span>
                        <span className="text-[11px] text-ink-muted">{envVar.isSet ? t('已配置') : t('未配置')}</span>
                      </span>
                      <input
                        type="password"
                        autoComplete="new-password"
                        className={gatewayField}
                        placeholder={envVar.isSet ? t('已配置（留空保持不变）') : envVar.prompt}
                        value={envDrafts[envVar.key] ?? ''}
                        disabled={busy}
                        onChange={event => setEnvDrafts(cur => ({ ...cur, [envVar.key]: event.target.value }))}
                      />
                    </label>
                  ))}
                </div>
              </div>
            )}
          </>
        )}

        {modelsView?.hasModels && modelsView.models.length > 0 && (
          <div className="space-y-2 rounded-xl border border-line bg-canvas p-3">
            <h3 className="text-xs font-semibold text-ink">{t('工具集模型')}</h3>
            <div className="flex flex-wrap items-center gap-2">
              <Select
                aria-label={t('工具集模型')}
                size="sm"
                className="min-w-48 flex-1"
                value={selectedModel}
                disabled={busy || modelsLoading}
                onValueChange={setSelectedModel}
                options={modelsView.models.map(m => ({
                  value: m.id,
                  label: [m.display, m.price].filter(Boolean).join(' · ')
                }))}
              />
              <Button size="sm" variant="primary" disabled={busy || !selectedModel} onClick={() => void saveModel()}>
                {t('保存模型')}
              </Button>
            </div>
          </div>
        )}

        {postSetupStatus && (
          <div className="space-y-1.5 rounded-xl border border-line bg-canvas p-3 text-xs">
            <div className="flex items-center gap-2 font-medium text-ink">
              {postSetupStatus.running && <RefreshCw aria-hidden className="size-3 animate-spin" />}
              <span>{t('后置安装 ({key})', { key: postSetupStatus.key })}</span>
              <span className="text-ink-muted">
                {postSetupStatus.running
                  ? t('运行中…')
                  : postSetupStatus.error
                    ? t('查询失败')
                    : postSetupStatus.exitCode === 0
                      ? t('已完成')
                      : t('退出码 {code}', { code: postSetupStatus.exitCode ?? t('未知') })}
              </span>
            </div>
            {postSetupStatus.error && <p role="alert" className="text-status-error">{localizeText(postSetupStatus.error)}</p>}
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-sunken p-2 font-mono text-[11px] text-ink">
              {postSetupStatus.lines.length ? postSetupStatus.lines.join('\n') : t('等待网关输出…')}
            </pre>
          </div>
        )}
      </div>
    </Dialog>
  )
}

export function HermesTerminalAndComputerUseSection({ accountId }: { accountId: string }) {
  const loginVersion = useSafeHermesLoginVersion(accountId)
  const readBackends = useCallback(
    () => gatewayRpc<HermesTerminalBackendsView>({ accountId, op: 'listTerminalBackends' }),
    [accountId]
  )
  const readComputerUse = useCallback(
    () => gatewayRpc<HermesComputerUseStatus>({ accountId, op: 'getComputerUseStatus' }),
    [accountId]
  )
  const backendsQuery = useScopedGatewayQuery(accountId, readBackends)
  const computerUseQuery = useScopedGatewayQuery(accountId, readComputerUse)
  const [switching, setSwitching] = useState('')
  const [switchError, setSwitchError] = useState('')
  const [switchNotice, setSwitchNotice] = useState('')

  useEffect(() => {
    setSwitching('')
    setSwitchError('')
    setSwitchNotice('')
  }, [accountId, loginVersion])

  const selectBackend = async (backend: string) => {
    if (switching) return
    const versionAtStart = loginVersion
    setSwitching(backend)
    setSwitchError('')
    setSwitchNotice('')
    try {
      await gatewayRpc({ accountId, op: 'setTerminalBackend', backend })
      if (hermesLoginVersion(accountId) !== versionAtStart) return
      setSwitchNotice(t('已将终端后端切换为 {backend}', { backend }))
      backendsQuery.refresh()
    } catch (err) {
      if (hermesLoginVersion(accountId) === versionAtStart) setSwitchError(gatewayError(err))
    } finally {
      if (hermesLoginVersion(accountId) === versionAtStart) setSwitching('')
    }
  }

  const cu = computerUseQuery.data

  return (
    <div className="space-y-4">
      <section className="card-surface overflow-hidden" aria-label={t('终端后端')}>
        <header className="flex items-center justify-between gap-2 border-b border-line px-4 py-2.5">
          <div>
            <h2 className="text-[13px] font-semibold text-ink">{t('终端后端')}</h2>
            <p className="text-[11.5px] text-ink-secondary">{t('检测并切换网关可用终端执行环境')}</p>
          </div>
          <RefreshButton loading={backendsQuery.loading} onClick={backendsQuery.refresh} />
        </header>
        {backendsQuery.error && <p role="alert" className="px-4 py-3 text-xs text-status-error">{localizeText(backendsQuery.error)}</p>}
        {switchError && <p role="alert" className="px-4 py-2 text-xs text-status-error">{localizeText(switchError)}</p>}
        {switchNotice && <p role="status" className="px-4 py-2 text-xs text-ink-secondary">{switchNotice}</p>}
        {backendsQuery.data && (
          <ul className="divide-y divide-line">
            {backendsQuery.data.backends.map(row => (
              <li key={row.name} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-2.5 text-xs">
                <div className="min-w-[200px] flex-1 basis-52 break-words">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-ink">{row.label}</span>
                    {row.active && <span className="whitespace-nowrap rounded bg-accent-50/80 px-1.5 py-0.5 text-[10.5px] text-ink">{t('当前使用')}</span>}
                    <span className={cn(
                      'whitespace-nowrap rounded px-1.5 py-0.5 text-[10.5px]',
                      row.status === 'ready'
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : row.status === 'needs_setup'
                          ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                          : 'bg-hover text-ink-muted'
                    )}>
                      {readinessLabels[row.status] ? t(readinessLabels[row.status]) : row.status}
                    </span>
                  </div>
                  {row.description && <p className="mt-0.5 text-ink-secondary">{row.description}</p>}
                  {row.detail && <p className="mt-0.5 text-[11px] text-ink-muted">{row.detail}</p>}
                </div>
                {!row.active && (
                  <Button
                    size="sm"
                    variant="secondary"
                    className="shrink-0"
                    disabled={Boolean(switching)}
                    onClick={() => void selectBackend(row.name)}
                  >
                    {switching === row.name ? t('切换中…') : t('使用')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card-surface overflow-hidden" aria-label={t('Computer Use 状态')}>
        <header className="flex items-center justify-between gap-2 border-b border-line px-4 py-2.5">
          <div>
            <h2 className="text-[13px] font-semibold text-ink">{t('Computer Use 状态')}</h2>
            <p className="text-[11.5px] text-ink-secondary">{t('桌面自动化驱动与系统权限就绪度')}</p>
          </div>
          <RefreshButton loading={computerUseQuery.loading} onClick={computerUseQuery.refresh} />
        </header>
        <div className="space-y-2 px-4 py-3 text-xs text-ink-secondary">
          {computerUseQuery.loading && !cu && <p role="status">{t('正在检测 Computer Use 状态…')}</p>}
          {computerUseQuery.error && <p role="alert" className="text-status-error">{localizeText(computerUseQuery.error)}</p>}
          {cu && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className={cn(
                  'rounded-full px-2 py-0.5 text-[11px] font-medium',
                  cu.ready === true
                    ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                    : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                )}>
                  {cu.ready === true ? t('已就绪') : cu.installed ? t('待授权/检查') : t('未安装驱动')}
                </span>
                {cu.platform && <span className="text-ink-muted">{t('平台：{platform}', { platform: cu.platform })}</span>}
                {cu.version && <span className="font-mono text-ink-muted">{cu.version}</span>}
              </div>
              {cu.platform === 'darwin' && (
                <p className="text-ink-secondary">
                  {t('辅助功能：{accessibility} · 屏幕录制：{screenRecording}', {
                    accessibility: cu.accessibility === true ? t('已授权') : cu.accessibility === false ? t('未授权') : t('未知'),
                    screenRecording: cu.screenRecording === true ? t('已授权') : cu.screenRecording === false ? t('未授权') : t('未知')
                  })}
                </p>
              )}
              {cu.error && <p role="alert" className="text-status-error">{localizeText(cu.error)}</p>}
              {cu.checks.length > 0 && (
                <ul className="divide-y divide-line rounded-lg border border-line bg-canvas">
                  {cu.checks.map(check => (
                    <li key={`${check.label}:${check.status}`} className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5">
                      <span className="font-medium text-ink">{check.label}</span>
                      <span className="text-ink-muted">{check.status}{check.message ? ` · ${check.message}` : ''}</span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      </section>
    </div>
  )
}
