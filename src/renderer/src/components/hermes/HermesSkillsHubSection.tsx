import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ExternalLink, RefreshCw, ShieldAlert, ShieldCheck, ShieldX } from 'lucide-react'
import { safeExternalHttpUrl } from '@shared/hermesApiUrl'
import type {
  HermesActionSpawnResult,
  HermesGatewayActionStatus,
  HermesOfficialSkillInfo,
  HermesSkillHubInstalledEntry,
  HermesSkillHubItem,
  HermesSkillHubPreview,
  HermesSkillHubScanResult,
  HermesSkillHubSearchView,
  HermesSkillHubSourcesView,
  HermesSkillHubUpdateItem
} from '@shared/ipc'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { Select } from '@/components/ui/Select'
import { cn } from '@/lib/cn'
import { localizeText, t } from '@/lib/i18n'
import { gatewayError, gatewayRpc } from './hermesGatewayData'

type HubMode = 'explore' | 'official' | 'updates'

const POLL_INTERVAL_MS = 1_000
const MAX_ACTION_POLL_ATTEMPTS = 120

const cardClass = 'card-surface overflow-hidden'
const inputClass = 'input-surface min-w-0 px-2.5 py-1.5 text-[13px]'

export function safeHubHttpUrl(raw: string | null | undefined): string | null {
  return safeExternalHttpUrl(raw?.trim()) ?? null
}

function findInstalledEntry(
  installed: Record<string, HermesSkillHubInstalledEntry> | undefined,
  item: Pick<HermesSkillHubItem, 'identifier' | 'name'>
): HermesSkillHubInstalledEntry | undefined {
  if (!installed) return undefined
  if (Object.hasOwn(installed, item.identifier)) return installed[item.identifier]
  if (Object.hasOwn(installed, item.name)) return installed[item.name]
  return Object.values(installed).find(entry => entry.name === item.name)
}

interface ActivePollTarget {
  name: string
  pid: number
  runKey: number
}

interface ActionDisplayState {
  name: string
  pid: number | null
  running: boolean
  exitCode: number | null
  lines: string[]
  error?: string
  timedOut?: boolean
  alreadyRunning?: boolean
}

function policyBadgeLabel(policy: HermesSkillHubScanResult['policy']): string {
  if (policy === 'block') return t('已阻止 (block)')
  if (policy === 'ask') return t('需确认 (ask)')
  return t('允许安装 (allow)')
}

function SkillHubDetailDialog({
  accountId,
  item,
  installed,
  actionRunning,
  onClose,
  onStartAction
}: {
  accountId: string
  item: HermesSkillHubItem
  installed: boolean
  actionRunning: boolean
  onClose: () => void
  onStartAction: (result: HermesActionSpawnResult) => void
}) {
  const [preview, setPreview] = useState<HermesSkillHubPreview>()
  const [previewLoading, setPreviewLoading] = useState(true)
  const [previewError, setPreviewError] = useState('')

  const [scan, setScan] = useState<HermesSkillHubScanResult>()
  const [scanLoading, setScanLoading] = useState(true)
  const [scanError, setScanError] = useState('')

  const [askConfirmed, setAskConfirmed] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [installError, setInstallError] = useState('')
  const [revision, setRevision] = useState(0)
  const installingRef = useRef(false)

  useEffect(() => {
    let disposed = false
    setPreview(undefined)
    setPreviewLoading(true)
    setPreviewError('')
    setScan(undefined)
    setScanLoading(true)
    setScanError('')
    setAskConfirmed(false)
    setInstallError('')

    void gatewayRpc<HermesSkillHubPreview>({
      accountId,
      op: 'previewSkillHub',
      identifier: item.identifier
    }).then(data => {
      if (!disposed) setPreview(data)
    }).catch(err => {
      if (!disposed) setPreviewError(gatewayError(err))
    }).finally(() => {
      if (!disposed) setPreviewLoading(false)
    })

    void gatewayRpc<HermesSkillHubScanResult>({
      accountId,
      op: 'scanSkillHub',
      identifier: item.identifier
    }).then(data => {
      if (!disposed) setScan(data)
    }).catch(err => {
      if (!disposed) setScanError(gatewayError(err))
    }).finally(() => {
      if (!disposed) setScanLoading(false)
    })

    return () => { disposed = true }
  }, [accountId, item.identifier, revision])

  const safeRepo = safeHubHttpUrl(item.repo)
  const policy = scan?.policy
  const canInstall = Boolean(scan) && !scanLoading && !scanError && !installing && !actionRunning && (
    policy === 'allow' || (policy === 'ask' && askConfirmed)
  )

  const confirmInstall = async () => {
    if (!canInstall || installingRef.current) return
    installingRef.current = true
    setInstalling(true)
    setInstallError('')
    try {
      const result = await gatewayRpc<HermesActionSpawnResult>({
        accountId,
        op: 'installSkillHub',
        identifier: item.identifier
      })
      if (!result?.ok || !result.name) {
        throw new Error(t('网关未启动 Skill 安装任务'))
      }
      onStartAction(result)
      onClose()
    } catch (err) {
      setInstallError(gatewayError(err))
    } finally {
      installingRef.current = false
      setInstalling(false)
    }
  }

  return (
    <Dialog
      open
      title={item.name}
      description={`${item.identifier} · ${item.source}`}
      showDescription
      className="w-[min(94vw,660px)]"
      onOpenChange={open => {
        if (!open && !installingRef.current) onClose()
      }}
      footer={(
        <>
          <Button size="sm" variant="secondary" disabled={installing} onClick={onClose}>{t('Close')}</Button>
          <Button size="sm" variant="primary" disabled={!canInstall} onClick={() => void confirmInstall()}>
            {installing ? t('正在提交…') : installed ? t('重新安装') : t('确认安装')}
          </Button>
        </>
      )}
    >
      <div className="space-y-4 text-[12.5px]">
        <div className="space-y-1.5 rounded-xl border border-line bg-canvas p-3 text-xs text-ink-secondary">
          {item.description && <p className="text-[12.5px] text-ink">{item.description}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <span>{t('来源：{source}', { source: item.source })}</span>
            <span>{t('可信级别：{level}', { level: item.trustLevel })}</span>
            {installed && <span className="rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink">{t('已安装')}</span>}
            {safeRepo && (
              <a
                href={safeRepo}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-accent-600 hover:underline"
              >
                {t('仓库链接')} <ExternalLink aria-hidden className="size-3" />
              </a>
            )}
          </div>
          {item.tags?.length > 0 && (
            <div className="flex flex-wrap gap-1 pt-0.5">
              {item.tags.map(tag => (
                <span key={tag} className="rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-muted">{tag}</span>
              ))}
            </div>
          )}
        </div>

        <section className="space-y-2 rounded-xl border border-line p-3">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-[12.5px] font-semibold text-ink">{t('安全扫描结果')}</h3>
            {(scanError || previewError) && (
              <Button size="sm" variant="ghost" onClick={() => setRevision(v => v + 1)}>{t('重试读取')}</Button>
            )}
          </div>
          {scanLoading && <p role="status" className="text-xs text-ink-secondary">{t('正在执行安全扫描…')}</p>}
          {scanError && <p role="alert" className="text-xs text-status-error-ink">{localizeText(scanError)}</p>}
          {scan && (
            <div className="space-y-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <span className={cn(
                  'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
                  scan.policy === 'block'
                    ? 'bg-status-error/10 text-status-error'
                    : scan.policy === 'ask'
                      ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                      : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                )}>
                  {scan.policy === 'block' ? <ShieldX aria-hidden className="size-3.5" /> :
                    scan.policy === 'ask' ? <ShieldAlert aria-hidden className="size-3.5" /> :
                      <ShieldCheck aria-hidden className="size-3.5" />}
                  {policyBadgeLabel(scan.policy)}
                </span>
                <span className="font-medium text-ink">{t('结论：{verdict}', { verdict: scan.verdict })}</span>
              </div>
              {scan.summary && <p className="text-ink-secondary">{scan.summary}</p>}
              {scan.policyReason && (
                <p
                  role={scan.policy === 'block' ? 'alert' : undefined}
                  className={cn(
                    'rounded-lg border px-2.5 py-2',
                    scan.policy === 'block'
                      ? 'border-status-error/30 bg-status-error/10 text-status-error'
                      : 'border-line bg-canvas text-ink'
                  )}
                >
                  {t('策略原因：{reason}', { reason: scan.policyReason })}
                </p>
              )}
              {Object.keys(scan.severityCounts ?? {}).length > 0 && (
                <div className="flex flex-wrap gap-1.5 text-[11px] text-ink-secondary">
                  {Object.entries(scan.severityCounts).map(([severity, count]) => (
                    <span key={severity} className="rounded bg-hover px-1.5 py-0.5 tabular-nums">
                      {severity}: {count}
                    </span>
                  ))}
                </div>
              )}
              {scan.findings?.length > 0 ? (
                <ul className="max-h-40 space-y-1.5 overflow-auto rounded-lg border border-line bg-canvas p-2">
                  {scan.findings.map((finding, index) => (
                    <li key={`${finding.file}:${finding.line ?? index}:${index}`} className="text-[11.5px]">
                      <p className="font-medium text-ink">
                        [{finding.severity}] {finding.category} · {finding.file}
                        {finding.line != null ? `:${finding.line}` : ''}
                      </p>
                      <p className="text-ink-secondary">{finding.description}</p>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-ink-muted">{t('未发现高危或异常扫描项。')}</p>
              )}
              {scan.policy === 'block' && !scan.policyReason && (
                <p role="alert" className="text-status-error">{t('当前安全策略禁止安装此 Skill。')}</p>
              )}
              {scan.policy === 'ask' && (
                <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-line bg-canvas px-2.5 py-2 text-xs text-ink">
                  <input
                    type="checkbox"
                    checked={askConfirmed}
                    disabled={installing}
                    onChange={event => setAskConfirmed(event.target.checked)}
                    className="size-4 accent-accent-600"
                  />
                  <span>{t('我已核对扫描结果与 SKILL.md 内容，确认继续安装此 Skill')}</span>
                </label>
              )}
            </div>
          )}
        </section>

        <section className="space-y-2 rounded-xl border border-line p-3">
          <h3 className="text-[12.5px] font-semibold text-ink">{t('SKILL.md 与文件预览')}</h3>
          {previewLoading && <p role="status" className="text-xs text-ink-secondary">{t('正在读取 Skill 预览内容…')}</p>}
          {previewError && <p role="alert" className="text-xs text-status-error-ink">{localizeText(previewError)}</p>}
          {preview && (
            <div className="space-y-2.5">
              <div>
                <p className="mb-1 text-[11px] font-medium text-ink-secondary">{t('SKILL.md（纯文本）')}</p>
                <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-sunken p-2.5 font-mono text-[11.5px] leading-5 text-ink">
                  {preview.skillMd || t('（空）')}
                </pre>
              </div>
              <div>
                <p className="mb-1 text-[11px] font-medium text-ink-secondary">{t('包含文件（{count}）', { count: preview.files.length })}</p>
                {preview.files.length > 0 ? (
                  <ul className="max-h-32 overflow-auto rounded-lg border border-line bg-canvas px-2.5 py-2 font-mono text-[11.5px] text-ink-secondary">
                    {preview.files.map(file => (
                      <li key={file} className="break-all">{file}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="text-xs text-ink-muted">{t('无附加文件')}</p>
                )}
              </div>
            </div>
          )}
        </section>

        {installError && <p role="alert" className="text-xs text-status-error-ink">{localizeText(installError)}</p>}
      </div>
    </Dialog>
  )
}

export function HermesSkillsHubSection({ accountId, onChanged }: { accountId: string; onChanged: () => void }) {
  const [modeState, setModeState] = useState<{ accountId: string; mode: HubMode }>({ accountId, mode: 'explore' })
  const mode: HubMode = modeState.accountId === accountId ? modeState.mode : 'explore'
  const setMode = useCallback((next: HubMode) => {
    setModeState({ accountId, mode: next })
  }, [accountId])

  const [sourcesData, setSourcesData] = useState<HermesSkillHubSourcesView>()
  const [sourcesLoading, setSourcesLoading] = useState(true)
  const [sourcesError, setSourcesError] = useState('')
  const [sourcesRev, setSourcesRev] = useState(0)

  const [officialData, setOfficialData] = useState<HermesOfficialSkillInfo[]>()
  const [officialLoading, setOfficialLoading] = useState(false)
  const [officialError, setOfficialError] = useState('')
  const [officialRev, setOfficialRev] = useState(0)
  const [officialLoadedOnce, setOfficialLoadedOnce] = useState(false)

  const [updatesData, setUpdatesData] = useState<HermesSkillHubUpdateItem[]>()
  const [updatesLoading, setUpdatesLoading] = useState(false)
  const [updatesError, setUpdatesError] = useState('')
  const [updatesRev, setUpdatesRev] = useState(0)
  const [updatesLoadedOnce, setUpdatesLoadedOnce] = useState(false)

  const [searchInput, setSearchInput] = useState('')
  const [sourceFilter, setSourceFilter] = useState('all')
  const [searchView, setSearchView] = useState<HermesSkillHubSearchView>()
  const [searching, setSearching] = useState(false)
  const [searchError, setSearchError] = useState('')
  const [lastQuery, setLastQuery] = useState<{ query: string; source?: string }>()
  const searchGeneration = useRef(0)

  const [inspectItem, setInspectItem] = useState<HermesSkillHubItem>()
  const [uninstallTarget, setUninstallTarget] = useState<{ name: string }>()
  const [uninstalling, setUninstalling] = useState(false)
  const [uninstallError, setUninstallError] = useState('')
  const uninstallingRef = useRef(false)
  const cancelUninstallRef = useRef<HTMLButtonElement>(null)

  const [updatingAll, setUpdatingAll] = useState(false)
  const [updateError, setUpdateError] = useState('')
  const updatingRef = useRef(false)

  const [pollTarget, setPollTarget] = useState<ActivePollTarget>()
  const [actionState, setActionState] = useState<ActionDisplayState>()
  const actionRunSeq = useRef(0)
  const accountRef = useRef(accountId)
  accountRef.current = accountId
  const onChangedRef = useRef(onChanged)
  onChangedRef.current = onChanged
  const officialLoadedRef = useRef(false)
  officialLoadedRef.current = officialLoadedOnce
  const updatesLoadedRef = useRef(false)
  updatesLoadedRef.current = updatesLoadedOnce
  const officialFetchKeyRef = useRef<{ accountId: string; rev: number } | null>(null)
  const updatesFetchKeyRef = useRef<{ accountId: string; rev: number } | null>(null)

  useEffect(() => {
    setModeState({ accountId, mode: 'explore' })
    setSourcesData(undefined)
    setSourcesError('')
    setOfficialData(undefined)
    setOfficialError('')
    setOfficialLoadedOnce(false)
    officialFetchKeyRef.current = null
    setUpdatesData(undefined)
    setUpdatesError('')
    setUpdatesLoadedOnce(false)
    updatesFetchKeyRef.current = null
    setSearchInput('')
    setSourceFilter('all')
    setSearchView(undefined)
    setSearching(false)
    setSearchError('')
    setLastQuery(undefined)
    searchGeneration.current++
    setInspectItem(undefined)
    setUninstallTarget(undefined)
    setUninstalling(false)
    setUninstallError('')
    uninstallingRef.current = false
    setUpdatingAll(false)
    setUpdateError('')
    updatingRef.current = false
    setPollTarget(undefined)
    setActionState(undefined)
  }, [accountId])

  useEffect(() => {
    let disposed = false
    setSourcesLoading(true)
    setSourcesError('')
    void gatewayRpc<HermesSkillHubSourcesView>({ accountId, op: 'listSkillHubSources' }).then(data => {
      if (!disposed) setSourcesData(data)
    }).catch(err => {
      if (!disposed) setSourcesError(gatewayError(err))
    }).finally(() => {
      if (!disposed) setSourcesLoading(false)
    })
    return () => { disposed = true }
  }, [accountId, sourcesRev])

  useEffect(() => {
    const last = officialFetchKeyRef.current
    const accountChanged = !last || last.accountId !== accountId
    const revChanged = Boolean(last && last.accountId === accountId && last.rev !== officialRev)
    const shouldFetch = (mode === 'official' && accountChanged) || (revChanged && (mode === 'official' || officialLoadedRef.current))
    if (!shouldFetch) return
    officialFetchKeyRef.current = { accountId, rev: officialRev }
    let disposed = false
    let settled = false
    setOfficialLoading(true)
    setOfficialError('')
    void gatewayRpc<HermesOfficialSkillInfo[]>({ accountId, op: 'listOfficialSkills' }).then(data => {
      if (!disposed) {
        settled = true
        setOfficialData(Array.isArray(data) ? data : [])
        setOfficialLoadedOnce(true)
      }
    }).catch(err => {
      if (!disposed) {
        settled = true
        setOfficialError(gatewayError(err))
      }
    }).finally(() => {
      if (!disposed) setOfficialLoading(false)
    })
    return () => {
      disposed = true
      if (!settled && officialFetchKeyRef.current?.accountId === accountId && officialFetchKeyRef.current.rev === officialRev) {
        officialFetchKeyRef.current = null
      }
    }
  }, [accountId, mode, officialRev])

  useEffect(() => {
    const last = updatesFetchKeyRef.current
    const accountChanged = !last || last.accountId !== accountId
    const revChanged = Boolean(last && last.accountId === accountId && last.rev !== updatesRev)
    const shouldFetch = (mode === 'updates' && accountChanged) || (revChanged && (mode === 'updates' || updatesLoadedRef.current))
    if (!shouldFetch) return
    updatesFetchKeyRef.current = { accountId, rev: updatesRev }
    let disposed = false
    let settled = false
    setUpdatesLoading(true)
    setUpdatesError('')
    void gatewayRpc<HermesSkillHubUpdateItem[]>({ accountId, op: 'listSkillHubUpdates' }).then(data => {
      if (!disposed) {
        settled = true
        setUpdatesData(Array.isArray(data) ? data : [])
        setUpdatesLoadedOnce(true)
      }
    }).catch(err => {
      if (!disposed) {
        settled = true
        setUpdatesError(gatewayError(err))
      }
    }).finally(() => {
      if (!disposed) setUpdatesLoading(false)
    })
    return () => {
      disposed = true
      if (!settled && updatesFetchKeyRef.current?.accountId === accountId && updatesFetchKeyRef.current.rev === updatesRev) {
        updatesFetchKeyRef.current = null
      }
    }
  }, [accountId, mode, updatesRev])

  const executeSearch = useCallback(async (queryText: string, sourceId?: string) => {
    const trimmed = queryText.trim()
    if (!trimmed) return
    const targetAccountId = accountId
    const seq = ++searchGeneration.current
    setSearching(true)
    setSearchError('')
    setLastQuery({ query: trimmed, ...(sourceId ? { source: sourceId } : {}) })
    try {
      const result = await gatewayRpc<HermesSkillHubSearchView>({
        accountId: targetAccountId,
        op: 'searchSkillHub',
        query: trimmed,
        ...(sourceId ? { source: sourceId } : {}),
        limit: 30
      })
      if (accountRef.current !== targetAccountId || searchGeneration.current !== seq) return
      setSearchView(result)
    } catch (err) {
      if (accountRef.current !== targetAccountId || searchGeneration.current !== seq) return
      setSearchError(gatewayError(err))
    } finally {
      if (accountRef.current === targetAccountId && searchGeneration.current === seq) {
        setSearching(false)
      }
    }
  }, [accountId])

  const startPollingAction = useCallback((result: HermesActionSpawnResult) => {
    const runKey = ++actionRunSeq.current
    setActionState({
      name: result.name,
      pid: result.pid ?? null,
      running: true,
      exitCode: null,
      lines: [],
      alreadyRunning: result.alreadyRunning
    })
    setPollTarget({ name: result.name, pid: result.pid, runKey })
  }, [])

  const lastQueryRef = useRef(lastQuery)
  lastQueryRef.current = lastQuery

  useEffect(() => {
    if (!pollTarget) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    const targetAccountId = accountId

    const finishRefresh = () => {
      onChangedRef.current()
      setSourcesRev(v => v + 1)
      if (officialLoadedRef.current) setOfficialRev(v => v + 1)
      if (updatesLoadedRef.current) setUpdatesRev(v => v + 1)
      if (lastQueryRef.current) {
        void executeSearch(lastQueryRef.current.query, lastQueryRef.current.source)
      }
    }

    const poll = async () => {
      try {
        const status = await gatewayRpc<HermesGatewayActionStatus>({
          accountId: targetAccountId,
          op: 'getGatewayActionStatus',
          name: pollTarget.name,
          lines: 100
        })
        if (disposed || accountRef.current !== targetAccountId) return
        setActionState(current => ({
          name: status.name || pollTarget.name,
          pid: status.pid ?? current?.pid ?? pollTarget.pid,
          running: status.running,
          exitCode: status.exitCode,
          lines: Array.isArray(status.lines) ? status.lines : [],
          alreadyRunning: current?.alreadyRunning
        }))
        if (!status.running) {
          setPollTarget(undefined)
          finishRefresh()
          return
        }
        attempts += 1
        if (attempts >= MAX_ACTION_POLL_ATTEMPTS) {
          setActionState(current => current ? { ...current, running: false, timedOut: true } : current)
          setPollTarget(undefined)
          return
        }
        timer = setTimeout(() => { void poll() }, POLL_INTERVAL_MS)
      } catch (err) {
        if (disposed || accountRef.current !== targetAccountId) return
        setActionState(current => current
          ? { ...current, running: false, error: gatewayError(err) }
          : {
              name: pollTarget.name,
              pid: pollTarget.pid,
              running: false,
              exitCode: null,
              lines: [],
              error: gatewayError(err)
            })
        setPollTarget(undefined)
      }
    }

    void poll()

    return () => {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [accountId, pollTarget, executeSearch])

  const installedMap = useMemo(
    () => ({ ...(sourcesData?.installed ?? {}), ...(searchView?.installed ?? {}) }),
    [sourcesData?.installed, searchView?.installed]
  )

  const sourceOptions = useMemo(() => [
    { value: 'all', label: t('全部来源') },
    ...(sourcesData?.sources ?? []).map(src => ({
      value: src.id,
      label: src.label || src.id,
      description: src.rateLimited ? t('已限流') : src.available === false ? t('不可用') : undefined
    }))
  ], [sourcesData?.sources])

  const runSearch = () => {
    const selectedSource = sourceFilter === 'all' ? undefined : sourceFilter
    void executeSearch(searchInput, selectedSource)
  }

  const clearSearch = () => {
    searchGeneration.current++
    setSearchInput('')
    setSearchView(undefined)
    setSearchError('')
    setLastQuery(undefined)
    setSearching(false)
  }

  const confirmUninstall = async () => {
    if (!uninstallTarget || uninstallingRef.current) return
    uninstallingRef.current = true
    setUninstalling(true)
    setUninstallError('')
    try {
      const result = await gatewayRpc<HermesActionSpawnResult>({
        accountId,
        op: 'uninstallSkillHub',
        name: uninstallTarget.name
      })
      if (!result?.ok || !result.name) {
        throw new Error(t('网关未启动 Skill 卸载任务'))
      }
      setUninstallTarget(undefined)
      startPollingAction(result)
    } catch (err) {
      setUninstallError(gatewayError(err))
    } finally {
      uninstallingRef.current = false
      setUninstalling(false)
    }
  }

  const runUpdateAll = async () => {
    if (updatingRef.current || Boolean(actionState?.running)) return
    updatingRef.current = true
    setUpdatingAll(true)
    setUpdateError('')
    try {
      const result = await gatewayRpc<HermesActionSpawnResult>({
        accountId,
        op: 'updateSkillHub'
      })
      if (!result?.ok || !result.name) {
        throw new Error(t('网关未启动 Skill 更新任务'))
      }
      startPollingAction(result)
    } catch (err) {
      setUpdateError(gatewayError(err))
    } finally {
      updatingRef.current = false
      setUpdatingAll(false)
    }
  }

  const renderHubRow = (item: HermesSkillHubItem, options?: { category?: string; explicitInstalled?: boolean }) => {
    const entry = findInstalledEntry(installedMap, item)
    const isInstalled = options?.explicitInstalled ?? Boolean(entry)
    const uninstallName = entry?.name || item.name
    const safeRepo = safeHubHttpUrl(item.repo)
    return (
      <li key={`${item.source}:${item.identifier}`} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
        <div className="min-w-[200px] flex-1 basis-52">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[13px] font-medium text-ink">{item.name}</span>
            <span className="whitespace-nowrap rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary">{item.source}</span>
            {options?.category && (
              <span className="whitespace-nowrap rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary">{options.category}</span>
            )}
            <span className="whitespace-nowrap rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-muted">{item.trustLevel}</span>
            {isInstalled && (
              <span className="whitespace-nowrap rounded bg-accent-50/70 px-1.5 py-0.5 text-[11px] font-medium text-ink">{t('已安装')}</span>
            )}
            {safeRepo && (
              <a
                href={safeRepo}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 whitespace-nowrap text-[11.5px] text-accent-600 hover:underline"
              >
                {t('仓库')} <ExternalLink aria-hidden className="size-3" />
              </a>
            )}
          </div>
          {item.description && <p className="mt-0.5 line-clamp-2 text-xs text-ink-secondary">{item.description}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          {isInstalled && (
            <Button
              size="sm"
              variant="danger"
              disabled={Boolean(actionState?.running) || updatingAll}
              onClick={() => {
                setUninstallError('')
                setUninstallTarget({ name: uninstallName })
              }}
            >
              {t('卸载')}
            </Button>
          )}
          <Button
            size="sm"
            variant={isInstalled ? 'secondary' : 'primary'}
            onClick={() => setInspectItem(item)}
          >
            {isInstalled ? t('查看详情') : t('检查并安装')}
          </Button>
        </div>
      </li>
    )
  }

  const exploreItems = searchView ? searchView.results : (sourcesData?.featured ?? [])

  return (
    <section className={cardClass} aria-label="Skills Hub">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
        <div>
          <h2 className="text-[13px] font-semibold text-ink">Skills Hub</h2>
          <p className="text-[11.5px] text-ink-secondary">{t('浏览官方目录与公共来源，安装前自动执行安全扫描与内容预览。')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1" role="tablist" aria-label={t('Skills Hub 模式')}>
          {([
            ['explore', t('探索与搜索')],
            ['official', t('官方目录')],
            ['updates', t('检查更新')]
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={mode === id}
              onClick={() => setMode(id)}
              className={cn(
                'rounded-lg px-2.5 py-1 text-[12px] font-medium transition-colors',
                mode === id ? 'bg-active text-ink' : 'text-ink-secondary hover:bg-hover hover:text-ink'
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </header>

      {actionState && (
        <div className="space-y-2 border-b border-line bg-canvas px-4 py-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-ink">{t('后台操作：{name}', { name: actionState.name })}</span>
              <span
                role="status"
                className={cn(
                  'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
                  actionState.running
                    ? 'bg-accent-50/70 text-ink'
                    : actionState.error || actionState.timedOut || actionState.exitCode !== 0
                      ? 'bg-status-error/10 text-status-error'
                      : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                )}
              >
                {actionState.running && <RefreshCw aria-hidden className="size-3 animate-spin" />}
                {actionState.running
                  ? t('运行中')
                  : actionState.timedOut
                    ? t('轮询超时')
                    : actionState.error
                      ? t('查询失败')
                      : actionState.exitCode === 0
                        ? t('已完成')
                        : t('已结束（退出码 {code}）', { code: actionState.exitCode ?? t('未知') })}
              </span>
              {actionState.pid != null && <span className="text-ink-muted tabular-nums">PID {actionState.pid}</span>}
              {actionState.alreadyRunning && <span className="text-ink-secondary">{t('已附着到运行中的任务')}</span>}
            </div>
            {!actionState.running && (
              <Button size="sm" variant="ghost" onClick={() => setActionState(undefined)}>{t('关闭日志')}</Button>
            )}
          </div>
          {actionState.error && <p role="alert" className="text-status-error-ink">{localizeText(actionState.error)}</p>}
          {actionState.timedOut && <p className="text-ink-secondary">{t('任务仍在后台运行，已达到轮询上限，可稍后刷新列表确认状态。')}</p>}
          <pre className="max-h-44 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-sunken p-2.5 font-mono text-[11.5px] leading-5 text-ink">
            {actionState.lines.length > 0 ? actionState.lines.join('\n') : t('等待网关输出日志…')}
          </pre>
        </div>
      )}

      {mode === 'explore' && (
        <div className="space-y-3 p-4">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="search"
              aria-label={t('搜索 Skills Hub')}
              placeholder={t('搜索 Skill 名称、用途或标签')}
              value={searchInput}
              onChange={event => setSearchInput(event.target.value)}
              onKeyDown={event => {
                if (event.key !== 'Enter') return
                if (event.nativeEvent?.isComposing || event.keyCode === 229) return
                event.preventDefault()
                runSearch()
              }}
              className={cn(inputClass, 'min-w-44 flex-1')}
            />
            <Select
              aria-label={t('筛选来源')}
              size="sm"
              className="w-40"
              value={sourceFilter}
              onValueChange={setSourceFilter}
              options={sourceOptions}
            />
            <Button size="sm" variant="primary" disabled={searching || !searchInput.trim()} onClick={runSearch}>
              {searching ? t('搜索中…') : t('搜索')}
            </Button>
            {searchView && (
              <Button size="sm" variant="ghost" onClick={clearSearch}>{t('清除搜索')}</Button>
            )}
            <RefreshButton loading={sourcesLoading} onClick={() => setSourcesRev(v => v + 1)} />
          </div>

          {sourcesError && <p role="alert" className="text-xs text-status-error-ink">{localizeText(sourcesError)}</p>}
          {searchError && <p role="alert" className="text-xs text-status-error-ink">{localizeText(searchError)}</p>}
          {searchView?.timedOut?.length ? (
            <p className="text-xs text-ink-secondary">{t('部分来源请求超时：{sources}', { sources: searchView.timedOut.join(', ') })}</p>
          ) : null}
          {sourcesData && !sourcesData.indexAvailable && !searchView && (
            <p className="text-xs text-ink-secondary">{t('精选索引暂不可用，仍可直接输入关键词搜索。')}</p>
          )}
          {sourcesLoading && !sourcesData && !searchView && (
            <p role="status" className="text-xs text-ink-secondary">{t('正在读取 Skills Hub 来源与推荐…')}</p>
          )}

          {exploreItems.length > 0 ? (
            <div>
              <p className="mb-2 text-xs font-medium text-ink-secondary">
                {searchView ? t('搜索结果（{count}）', { count: exploreItems.length }) : t('精选推荐')}
              </p>
              <ul className="divide-y divide-line rounded-xl border border-line">
                {exploreItems.map(item => renderHubRow(item))}
              </ul>
            </div>
          ) : (
            !sourcesLoading && !searching && !sourcesError && !searchError && (
              <p className="text-xs text-ink-secondary">
                {searchView ? t('没有找到匹配的 Skill。') : t('暂无精选推荐 Skill，可尝试输入关键词搜索。')}
              </p>
            )
          )}
        </div>
      )}

      {mode === 'official' && (
        <div className="space-y-3 p-4">
          <div className="flex items-center justify-between gap-2">
            <p className="text-xs text-ink-secondary">{t('来自 Hermes 官方维护目录的 Skills。')}</p>
            <RefreshButton loading={officialLoading} onClick={() => setOfficialRev(v => v + 1)} />
          </div>
          {officialError && <p role="alert" className="text-xs text-status-error-ink">{localizeText(officialError)}</p>}
          {officialLoading && !officialData && (
            <p role="status" className="text-xs text-ink-secondary">{t('正在读取官方目录…')}</p>
          )}
          {officialData && officialData.length === 0 && !officialError && (
            <p className="text-xs text-ink-secondary">{t('官方目录暂未返回条目。')}</p>
          )}
          {officialData && officialData.length > 0 && (
            <ul className="divide-y divide-line rounded-xl border border-line">
              {officialData.map(item => renderHubRow(item, { category: item.category, explicitInstalled: item.installed }))}
            </ul>
          )}
        </div>
      )}

      {mode === 'updates' && (
        <div className="space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-ink-secondary">{t('检查已安装的 Hub Skills 是否有可用更新。')}</p>
            <div className="flex items-center gap-2">
              <RefreshButton loading={updatesLoading} onClick={() => setUpdatesRev(v => v + 1)} />
              <Button
                size="sm"
                variant="primary"
                disabled={updatesLoading || updatingAll || Boolean(actionState?.running) || !updatesData?.length}
                onClick={() => void runUpdateAll()}
              >
                {updatingAll ? t('正在启动更新…') : t('更新全部')}
              </Button>
            </div>
          </div>
          {updatesError && <p role="alert" className="text-xs text-status-error-ink">{localizeText(updatesError)}</p>}
          {updateError && <p role="alert" className="text-xs text-status-error-ink">{localizeText(updateError)}</p>}
          {updatesLoading && !updatesData && (
            <p role="status" className="text-xs text-ink-secondary">{t('正在检查 Hub Skill 更新…')}</p>
          )}
          {updatesData && updatesData.length === 0 && !updatesError && (
            <p className="text-xs text-ink-secondary">{t('当前所有已安装的 Hub Skills 均为最新版本。')}</p>
          )}
          {updatesData && updatesData.length > 0 && (
            <ul className="divide-y divide-line rounded-xl border border-line">
              {updatesData.map(item => (
                <li key={`${item.source}:${item.identifier}`} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs">
                  <div className="min-w-[200px] flex-1 basis-52">
                    <p className="font-medium text-ink">{item.name}</p>
                    <p className="truncate font-mono text-[11px] text-ink-muted">{item.identifier} · {item.source}</p>
                  </div>
                  <span className="whitespace-nowrap rounded bg-hover px-2 py-0.5 text-[11px] text-ink-secondary">{t('有可用更新')}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {inspectItem && (
        <SkillHubDetailDialog
          accountId={accountId}
          item={inspectItem}
          installed={Boolean(findInstalledEntry(installedMap, inspectItem)) || Boolean((inspectItem as Partial<HermesOfficialSkillInfo>).installed)}
          actionRunning={Boolean(actionState?.running)}
          onClose={() => setInspectItem(undefined)}
          onStartAction={startPollingAction}
        />
      )}

      {uninstallTarget && (
        <Dialog
          open
          title={t('卸载 Hub Skill')}
          description={uninstallTarget.name}
          showDescription
          onOpenAutoFocus={event => {
            event.preventDefault()
            cancelUninstallRef.current?.focus()
          }}
          onOpenChange={open => {
            if (!open && !uninstallingRef.current) setUninstallTarget(undefined)
          }}
          footer={(
            <>
              <Button
                ref={cancelUninstallRef}
                size="sm"
                variant="secondary"
                disabled={uninstalling}
                onClick={() => setUninstallTarget(undefined)}
              >
                {t('取消')}
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={uninstalling}
                onClick={() => void confirmUninstall()}
              >
                {uninstalling ? t('正在卸载…') : t('确认卸载')}
              </Button>
            </>
          )}
        >
          <div className="space-y-2 text-[13px] text-ink-secondary">
            <p>{t('确认从当前 Bot 卸载「{name}」吗？卸载后需要重新安装才能再次使用。', { name: uninstallTarget.name })}</p>
            {uninstallError && <p role="alert" className="text-xs text-status-error-ink">{localizeText(uninstallError)}</p>}
          </div>
        </Dialog>
      )}
    </section>
  )
}
