import { useCallback, useEffect, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type {
  HermesActionSpawnResult,
  HermesBackendUpdateCheck,
  HermesBackupDownloadResult,
  HermesBackupRunResult,
  HermesCheckpointsOverview,
  HermesConfigIssuesView,
  HermesCuratorPauseResult,
  HermesCuratorStatus,
  HermesGatewayActionReceipt,
  HermesGatewayActionStatus,
  HermesGatewayLogsView,
  HermesSystemStats,
  HermesUpdateActiveWorkView,
  HermesUpdateCancelResult,
  HermesUpdateReceiptView,
  HermesUpdateStartResult
} from '@shared/ipc'
import { Button } from '@/components/ui/Button'
import { SwitchPill } from '@/components/ui/Controls'
import { Dialog } from '@/components/ui/Dialog'
import { Select } from '@/components/ui/Select'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { formatBytes } from '@/lib/format'
import { localizeText, t } from '@/lib/i18n'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { HermesWebhooksSection, extractGatewayRpcError } from './HermesWebhooksSection'
import { gatewayError, gatewayRpc, useSafeHermesLoginVersion, useScopedGatewayQuery } from './hermesGatewayData'

const POLL_INTERVAL_MS = 1_000
const MAX_ACTION_POLL_ATTEMPTS = 120
const RESTART_POLL_INTERVAL_MS = 1_500
const MAX_RESTART_POLL_ATTEMPTS = 20

const logTypes = [
  { value: 'agent', label: 'Agent' }, { value: 'gateway', label: '网关' }, { value: 'errors', label: '错误' }
] as const
const logLevels = [
  { value: 'ALL', label: '全部级别' },
  { value: 'DEBUG', label: 'DEBUG' },
  { value: 'INFO', label: 'INFO' },
  { value: 'WARNING', label: 'WARNING' },
  { value: 'ERROR', label: 'ERROR' },
  { value: 'CRITICAL', label: 'CRITICAL' }
] as const
const logComponents = [
  { value: 'all', label: '全部模块' },
  { value: 'gateway', label: 'gateway' },
  { value: 'agent', label: 'agent' },
  { value: 'tools', label: 'tools' },
  { value: 'cli', label: 'cli' },
  { value: 'cron', label: 'cron' },
  { value: 'gui', label: 'gui' }
] as const
const lineCounts = ['50', '150', '500'] as const

const actionLabels: Record<string, string> = {
  doctor: '环境诊断',
  'security-audit': '安全审计',
  backup: '创建备份',
  'hermes-update': '在线更新'
}

interface ActionPollTarget {
  op: 'doctor' | 'security-audit' | 'backup' | 'hermes-update'
  name: string
  pid: number | null
  actionId?: string
  runKey: number
}

interface ActionDisplayState {
  op: 'doctor' | 'security-audit' | 'backup' | 'hermes-update'
  name: string
  pid: number | null
  actionId?: string
  running: boolean
  exitCode: number | null
  lines: string[]
  error?: string
  timedOut?: boolean
  alreadyRunning?: boolean
  waitingForIdle?: boolean
  canCancel?: boolean
  cancelling?: boolean
  cancelled?: boolean
  waitRemainingSeconds?: number | null
  activeWork?: Array<Record<string, unknown>>
  receipt?: HermesGatewayActionReceipt | null
}

interface RestartPollState {
  phase: 'polling' | 'restarted' | 'timeout' | 'error'
  message: string
}

export function formatUptime(seconds?: number): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return t('未知')
  const total = Math.floor(seconds)
  const days = Math.floor(total / 86_400)
  const hours = Math.floor((total % 86_400) / 3_600)
  const minutes = Math.floor((total % 3_600) / 60)
  const secs = total % 60
  if (days > 0) return t('{days} 天 {hours} 小时', { days, hours })
  if (hours > 0) return t('{hours} 小时 {minutes} 分', { hours, minutes })
  if (minutes > 0) return t('{minutes} 分 {secs} 秒', { minutes, secs })
  return t('{secs} 秒', { secs })
}

export function formatPercent(value?: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return t('未知')
  return `${value.toFixed(1)}%`
}

export function isTransientRestartError(status?: number, message?: string): boolean {
  if (status === 0 || status === 408 || status === 502 || status === 503 || status === 504) return true
  if (!message) return false
  return /disconnect|reset|refused|closed|eof|socket|drain|unavailable|timeout|timed out|abort|network|fetch|408|502|503|504|连接|断开|中断|重启|超时/i.test(message)
}

function extractArchiveFromLines(lines: string[]): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const match = lines[i]?.match(/([^\s"'`<>]+\.zip)\b/i)
    if (match?.[1]) return match[1]
  }
  return undefined
}

function SystemStatsCard({ accountId, refreshSignal }: { accountId: string; refreshSignal: number }) {
  const read = useCallback(() => gatewayRpc<HermesSystemStats>({ accountId, op: 'getSystemStats' }), [accountId])
  const { data, loading, error, refresh } = useScopedGatewayQuery(accountId, read)
  const lastSignal = useRef(refreshSignal)

  useEffect(() => {
    if (refreshSignal !== lastSignal.current) {
      lastSignal.current = refreshSignal
      refresh()
    }
  }, [refreshSignal, refresh])

  const osLabel = data
    ? [data.platformLabel || [data.platform, data.release].filter(Boolean).join(' '), data.arch].filter(Boolean).join(' · ')
    : ''
  const loadText = data?.loadAvg?.length ? data.loadAvg.map(n => n.toFixed(2)).join(' / ') : t('未知')

  return (
    <section className="min-w-0 overflow-hidden rounded-2xl border border-line bg-surface" aria-label={t('系统状态')}>
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
        <h2 className="text-sm font-semibold text-ink">{t('系统状态')}</h2>
        <Button size="sm" onClick={refresh} disabled={loading}>{t('刷新')}</Button>
      </header>
      <div className="px-4 py-3 text-xs text-ink-secondary">
        {loading && !data && <p role="status">{t('正在读取系统状态…')}</p>}
        {error && <p role="alert" className="text-status-error">{localizeText(error)}</p>}
        {data && (
          <dl className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
            <div className="rounded-xl border border-line bg-canvas px-3 py-2">
              <dt className="text-[11px] text-ink-muted">{t('系统与主机')}</dt>
              <dd className="mt-0.5 font-medium text-ink break-words">{osLabel || t('未知')}</dd>
              <dd className="mt-0.5 font-mono text-[11px] text-ink-secondary truncate" title={data.hostname}>
                {data.hostname}
              </dd>
            </div>

            <div className="rounded-xl border border-line bg-canvas px-3 py-2">
              <dt className="text-[11px] text-ink-muted">CPU</dt>
              <dd className="mt-0.5 font-medium text-ink tabular-nums">
                {t('{count} 核', { count: data.cpuCount })} · {formatPercent(data.cpuPercent)}
              </dd>
              <dd className="mt-0.5 text-[11px] text-ink-secondary tabular-nums">{t('负载 {load}', { load: loadText })}</dd>
            </div>

            <div className="rounded-xl border border-line bg-canvas px-3 py-2">
              <dt className="text-[11px] text-ink-muted">{t('内存 (RAM)')}</dt>
              {data.memory ? (
                <>
                  <dd className="mt-0.5 font-medium text-ink tabular-nums">
                    {formatBytes(data.memory.used)} / {formatBytes(data.memory.total)}
                  </dd>
                  <dd className="mt-0.5 text-[11px] text-ink-secondary tabular-nums">
                    {t('占用 {percent}', { percent: formatPercent(data.memory.percent) })}
                  </dd>
                </>
              ) : (
                <dd className="mt-0.5 text-ink-muted">{t('不可用')}</dd>
              )}
            </div>

            <div className="rounded-xl border border-line bg-canvas px-3 py-2">
              <dt className="text-[11px] text-ink-muted">{t('磁盘空间')}</dt>
              {data.disk ? (
                <>
                  <dd className="mt-0.5 font-medium text-ink tabular-nums">
                    {formatBytes(data.disk.used)} / {formatBytes(data.disk.total)}
                  </dd>
                  <dd className="mt-0.5 text-[11px] text-ink-secondary tabular-nums">
                    {t('占用 {percent}', { percent: formatPercent(data.disk.percent) })}
                  </dd>
                </>
              ) : (
                <dd className="mt-0.5 text-ink-muted">{t('不可用')}</dd>
              )}
            </div>

            <div className="rounded-xl border border-line bg-canvas px-3 py-2">
              <dt className="text-[11px] text-ink-muted">{t('运行环境')}</dt>
              <dd className="mt-0.5 font-medium text-ink break-words">Hermes {data.hermesVersion || t('未知')}</dd>
              <dd className="mt-0.5 text-[11px] text-ink-secondary break-words">
                Python {data.pythonVersion}{data.pythonImpl ? ` (${data.pythonImpl})` : ''}
              </dd>
            </div>

            <div className="rounded-xl border border-line bg-canvas px-3 py-2">
              <dt className="text-[11px] text-ink-muted">{t('网关进程')}</dt>
              <dd className="mt-0.5 font-medium text-ink tabular-nums">
                PID {data.process?.pid ?? t('未知')} · RSS {data.process ? formatBytes(data.process.rss) : t('未知')}
              </dd>
              <dd className="mt-0.5 text-[11px] text-ink-secondary tabular-nums">
                {t('运行时长 {uptime}', { uptime: formatUptime(data.uptimeSeconds) })}
              </dd>
            </div>
          </dl>
        )}
      </div>
    </section>
  )
}

function DiagnosticsBackupUpdateCard({
  accountId,
  profileLabel,
  onRestarted
}: {
  accountId: string
  profileLabel: string
  onRestarted: () => void
}) {
  const [pollTarget, setPollTarget] = useState<ActionPollTarget>()
  const [actionState, setActionState] = useState<ActionDisplayState>()
  const [triggerError, setTriggerError] = useState('')
  const [startingAction, setStartingAction] = useState(false)

  const [backupArchive, setBackupArchive] = useState('')
  const [downloadingBackup, setDownloadingBackup] = useState(false)
  const [downloadFeedback, setDownloadFeedback] = useState<{ error?: string; status?: string }>()

  const loginVersion = useSafeHermesLoginVersion(accountId)
  const [updateCheck, setUpdateCheck] = useState<HermesBackendUpdateCheck>()
  const [updateLoading, setUpdateLoading] = useState(false)
  const [updateError, setUpdateError] = useState('')
  const [updateApplying, setUpdateApplying] = useState(false)
  const [updateCancelling, setUpdateCancelling] = useState(false)
  const [updateReceipt, setUpdateReceipt] = useState<HermesGatewayActionReceipt | null>()
  const [receiptLoading, setReceiptLoading] = useState(false)
  const [activeWorkSnapshot, setActiveWorkSnapshot] = useState<HermesUpdateActiveWorkView>()
  const [commandCopied, setCommandCopied] = useState(false)

  const [restartConfirm, setRestartConfirm] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [restartDialogError, setRestartDialogError] = useState('')
  const [restartState, setRestartState] = useState<RestartPollState>()
  const [restartPollRunKey, setRestartPollRunKey] = useState(0)

  const mountedRef = useRef(true)
  const accountRef = useRef(accountId)
  accountRef.current = accountId
  const loginVersionRef = useRef(loginVersion)
  loginVersionRef.current = loginVersion
  const onRestartedRef = useRef(onRestarted)
  onRestartedRef.current = onRestarted

  const isSameLogin = (targetAccountId: string, versionAtStart: number) =>
    mountedRef.current &&
    accountRef.current === targetAccountId &&
    loginVersionRef.current === versionAtStart &&
    hermesLoginVersion(targetAccountId) === versionAtStart

  const actionSeq = useRef(0)
  const startingRef = useRef(false)
  const downloadingRef = useRef(false)
  const checkingUpdateRef = useRef(false)
  const updateApplyingRef = useRef(false)
  const updateCancellingRef = useRef(false)
  const receiptLoadingRef = useRef(false)
  const restartingRef = useRef(false)
  const restartSeq = useRef(0)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    actionSeq.current++
    restartSeq.current++
    setPollTarget(undefined)
    setActionState(undefined)
    setTriggerError('')
    setStartingAction(false)
    setBackupArchive('')
    setDownloadingBackup(false)
    setDownloadFeedback(undefined)
    setUpdateCheck(undefined)
    setUpdateLoading(false)
    setUpdateError('')
    setUpdateApplying(false)
    setUpdateCancelling(false)
    setUpdateReceipt(undefined)
    setReceiptLoading(false)
    setActiveWorkSnapshot(undefined)
    setCommandCopied(false)
    setRestartConfirm(false)
    setRestarting(false)
    setRestartDialogError('')
    setRestartState(undefined)
    setRestartPollRunKey(0)
    startingRef.current = false
    downloadingRef.current = false
    checkingUpdateRef.current = false
    updateApplyingRef.current = false
    updateCancellingRef.current = false
    receiptLoadingRef.current = false
    restartingRef.current = false
    if (copyTimerRef.current !== undefined) {
      clearTimeout(copyTimerRef.current)
      copyTimerRef.current = undefined
    }
  }, [accountId, loginVersion])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      if (copyTimerRef.current !== undefined) {
        clearTimeout(copyTimerRef.current)
        copyTimerRef.current = undefined
      }
    }
  }, [])

  useEffect(() => {
    if (!pollTarget) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    const targetAccountId = accountId
    const versionAtStart = loginVersion
    const targetRunKey = pollTarget.runKey
    const isCurrent = () =>
      !disposed &&
      isSameLogin(targetAccountId, versionAtStart) &&
      actionSeq.current === targetRunKey

    const poll = async () => {
      if (!isCurrent()) return
      try {
        const status = await gatewayRpc<HermesGatewayActionStatus & { archive?: string }>({
          accountId: targetAccountId,
          op: 'getGatewayActionStatus',
          name: pollTarget.name,
          lines: 120,
          ...(pollTarget.actionId ? { actionId: pollTarget.actionId } : {})
        })
        if (!isCurrent()) return
        const lines = Array.isArray(status.lines) ? status.lines : []
        setActionState(current => ({
          op: pollTarget.op,
          name: status.name || pollTarget.name,
          pid: status.pid ?? current?.pid ?? pollTarget.pid,
          actionId: status.actionId ?? current?.actionId ?? pollTarget.actionId,
          running: status.running,
          exitCode: status.exitCode,
          lines,
          alreadyRunning: current?.alreadyRunning,
          waitingForIdle: status.waitingForIdle,
          canCancel: status.canCancel,
          cancelling: status.cancelling,
          cancelled: status.cancelled,
          waitRemainingSeconds: status.waitRemainingSeconds,
          activeWork: status.activeWork,
          receipt: status.receipt !== undefined ? status.receipt : current?.receipt
        }))
        if (pollTarget.op === 'hermes-update') {
          if (status.receipt) setUpdateReceipt(status.receipt)
          if (status.waitingForIdle) {
            void gatewayRpc<HermesUpdateActiveWorkView>({ accountId: targetAccountId, op: 'getHermesUpdateActiveWork' })
              .then(work => {
                if (isCurrent()) setActiveWorkSnapshot(work)
              })
              .catch(() => undefined)
          }
        }
        if (pollTarget.op === 'backup') {
          const detectedArchive =
            (typeof status.archive === 'string' && status.archive.trim()) ||
            (!status.running && status.exitCode === 0 ? extractArchiveFromLines(lines) : undefined)
          if (detectedArchive) setBackupArchive(detectedArchive)
        }
        if (!status.running) {
          setPollTarget(undefined)
          if (pollTarget.op === 'hermes-update' && !status.receipt) {
            void gatewayRpc<HermesUpdateReceiptView | null>({ accountId: targetAccountId, op: 'getHermesUpdateReceipt' })
              .then(res => {
                if (isCurrent() && res?.summary) {
                  setUpdateReceipt(res.summary)
                }
              })
              .catch(() => undefined)
          }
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
        if (!isCurrent()) return
        setActionState(current => current
          ? { ...current, running: false, error: gatewayError(err) }
          : {
              op: pollTarget.op,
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
  }, [accountId, loginVersion, pollTarget])

  useEffect(() => {
    if (!restartPollRunKey) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let attempts = 0
    const targetAccountId = accountId
    const versionAtStart = loginVersion
    const targetSeq = restartSeq.current
    const isCurrent = () =>
      !disposed &&
      isSameLogin(targetAccountId, versionAtStart) &&
      restartSeq.current === targetSeq

    const checkReady = async () => {
      if (!isCurrent()) return
      const bridge = getBridge()?.hermes
      if (!bridge) {
        if (isCurrent()) {
          setRestartState({ phase: 'error', message: t('Hermes 网关连接不可用') })
        }
        return
      }
      attempts += 1
      try {
        const res = await bridge.rpc({ accountId: targetAccountId, op: 'getSystemStats' })
        if (!isCurrent()) return
        if (res.ok) {
          setRestartState({ phase: 'restarted', message: t('网关已重启并恢复连接。') })
          onRestartedRef.current()
          return
        }
        if (isTransientRestartError(res.status, res.message) && attempts < MAX_RESTART_POLL_ATTEMPTS) {
          timer = setTimeout(() => { void checkReady() }, RESTART_POLL_INTERVAL_MS)
          return
        }
        if (attempts >= MAX_RESTART_POLL_ATTEMPTS) {
          setRestartState({ phase: 'timeout', message: t('已触发网关重启，等待恢复超时，请稍后刷新状态。') })
          return
        }
        setRestartState({ phase: 'error', message: extractGatewayRpcError(res.message, res.body) })
      } catch (err) {
        if (!isCurrent()) return
        const msg = gatewayError(err)
        if (isTransientRestartError(undefined, msg) && attempts < MAX_RESTART_POLL_ATTEMPTS) {
          timer = setTimeout(() => { void checkReady() }, RESTART_POLL_INTERVAL_MS)
          return
        }
        setRestartState({
          phase: attempts >= MAX_RESTART_POLL_ATTEMPTS ? 'timeout' : 'error',
          message: attempts >= MAX_RESTART_POLL_ATTEMPTS
            ? t('已触发网关重启，等待恢复超时，请稍后刷新状态。')
            : msg
        })
      }
    }

    timer = setTimeout(() => { void checkReady() }, RESTART_POLL_INTERVAL_MS)
    return () => {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [accountId, loginVersion, restartPollRunKey])

  const triggerAction = async (kind: 'doctor' | 'security-audit' | 'backup') => {
    if (startingRef.current || Boolean(actionState?.running)) return
    const targetAccountId = accountId
    const versionAtStart = loginVersion
    startingRef.current = true
    setStartingAction(true)
    setTriggerError('')
    if (kind === 'backup') {
      setBackupArchive('')
      setDownloadFeedback(undefined)
    }
    try {
      const op = kind === 'doctor' ? 'runDoctor' : kind === 'security-audit' ? 'runSecurityAudit' : 'runBackup'
      const result = await gatewayRpc<HermesActionSpawnResult | HermesBackupRunResult>({
        accountId: targetAccountId,
        op
      })
      if (!isSameLogin(targetAccountId, versionAtStart)) return
      if (!result || result.ok === false) {
        const errText = (result as HermesBackupRunResult | undefined)?.error || (result as HermesBackupRunResult | undefined)?.message
        throw new Error(errText || t('网关未启动{action}任务', { action: t(actionLabels[kind]) }))
      }
      if (kind === 'backup') {
        const archive = (result as HermesBackupRunResult).archive
        if (archive) setBackupArchive(archive)
      }
      const actionName = result.name || kind
      const runKey = ++actionSeq.current
      const pid = typeof result.pid === 'number' ? result.pid : null
      setActionState({
        op: kind,
        name: actionName,
        pid,
        running: true,
        exitCode: null,
        lines: [],
        alreadyRunning: (result as HermesActionSpawnResult).alreadyRunning
      })
      const actionId = (result as HermesActionSpawnResult).actionId
      setPollTarget({ op: kind, name: actionName, pid, ...(actionId ? { actionId } : {}), runKey })
    } catch (err) {
      if (isSameLogin(targetAccountId, versionAtStart)) setTriggerError(gatewayError(err))
    } finally {
      if (isSameLogin(targetAccountId, versionAtStart)) {
        startingRef.current = false
        setStartingAction(false)
      }
    }
  }

  const runDownloadBackup = async () => {
    if (!backupArchive || downloadingRef.current) return
    const targetAccountId = accountId
    const versionAtStart = loginVersion
    downloadingRef.current = true
    setDownloadingBackup(true)
    setDownloadFeedback(undefined)
    try {
      const reply = await gatewayRpc<HermesBackupDownloadResult>({
        accountId: targetAccountId,
        op: 'downloadBackup',
        archive: backupArchive
      })
      if (!isSameLogin(targetAccountId, versionAtStart)) return
      if (reply.canceled) {
        setDownloadFeedback({ status: t('已取消下载备份。') })
      } else if (reply.savedPath) {
        setDownloadFeedback({ status: t('已保存至 {path}', { path: reply.savedPath }) })
      } else {
        setDownloadFeedback({ status: t('已保存备份文件。') })
      }
    } catch (err) {
      if (isSameLogin(targetAccountId, versionAtStart)) {
        setDownloadFeedback({ error: gatewayError(err) })
      }
    } finally {
      if (isSameLogin(targetAccountId, versionAtStart)) {
        downloadingRef.current = false
        setDownloadingBackup(false)
      }
    }
  }

  const runCheckUpdate = async () => {
    if (checkingUpdateRef.current || updateLoading) return
    const targetAccountId = accountId
    const versionAtStart = loginVersion
    checkingUpdateRef.current = true
    setUpdateLoading(true)
    setUpdateError('')
    setCommandCopied(false)
    try {
      const result = await gatewayRpc<HermesBackendUpdateCheck>({
        accountId: targetAccountId,
        op: 'checkHermesUpdate',
        force: true
      })
      if (!isSameLogin(targetAccountId, versionAtStart)) return
      setUpdateCheck(result)
    } catch (err) {
      if (isSameLogin(targetAccountId, versionAtStart)) {
        setUpdateError(gatewayError(err))
      }
    } finally {
      if (isSameLogin(targetAccountId, versionAtStart)) {
        checkingUpdateRef.current = false
        setUpdateLoading(false)
      }
    }
  }

  const runStartUpdate = async (options?: { force?: boolean; escalate?: boolean }) => {
    if (updateApplyingRef.current || updateApplying) return
    if (!options?.escalate && (startingRef.current || Boolean(actionState?.running))) return
    const targetAccountId = accountId
    const versionAtStart = loginVersion
    updateApplyingRef.current = true
    setUpdateApplying(true)
    setUpdateError('')
    try {
      const result = await gatewayRpc<HermesUpdateStartResult>({
        accountId: targetAccountId,
        op: 'startHermesUpdate',
        ...(options?.force ? { force: true } : {}),
        ...(options?.escalate ? { escalate: true } : {}),
        ...(actionState?.op === 'hermes-update' && actionState.actionId ? { actionId: actionState.actionId } : {})
      })
      if (!isSameLogin(targetAccountId, versionAtStart)) return
      const runKey = ++actionSeq.current
      const actionName = result.name || 'hermes-update'
      setActionState({
        op: 'hermes-update',
        name: actionName,
        pid: result.pid,
        actionId: result.actionId,
        running: true,
        exitCode: null,
        lines: [],
        alreadyRunning: result.alreadyRunning
      })
      setPollTarget({
        op: 'hermes-update',
        name: actionName,
        pid: result.pid,
        ...(result.actionId ? { actionId: result.actionId } : {}),
        runKey
      })
    } catch (err) {
      if (isSameLogin(targetAccountId, versionAtStart)) {
        setUpdateError(gatewayError(err))
      }
    } finally {
      if (isSameLogin(targetAccountId, versionAtStart)) {
        updateApplyingRef.current = false
        setUpdateApplying(false)
      }
    }
  }

  const runCancelUpdate = async () => {
    if (updateCancellingRef.current || updateCancelling) return
    const targetAccountId = accountId
    const versionAtStart = loginVersion
    updateCancellingRef.current = true
    setUpdateCancelling(true)
    setUpdateError('')
    try {
      const res = await gatewayRpc<HermesUpdateCancelResult>({
        accountId: targetAccountId,
        op: 'cancelHermesUpdate',
        ...(actionState?.op === 'hermes-update' && actionState.actionId ? { actionId: actionState.actionId } : {})
      })
      if (!isSameLogin(targetAccountId, versionAtStart)) return
      const cancelledNow = res.cancelled && !res.pendingExit
      if (cancelledNow) {
        actionSeq.current += 1
        setPollTarget(undefined)
      }
      setActionState(cur => cur ? {
        ...cur,
        cancelling: res.pendingExit,
        cancelled: cancelledNow,
        running: cancelledNow ? false : cur.running
      } : cur)
    } catch (err) {
      if (isSameLogin(targetAccountId, versionAtStart)) {
        setUpdateError(gatewayError(err))
      }
    } finally {
      if (isSameLogin(targetAccountId, versionAtStart)) {
        updateCancellingRef.current = false
        setUpdateCancelling(false)
      }
    }
  }

  const loadLatestReceipt = async () => {
    if (receiptLoadingRef.current || receiptLoading) return
    const targetAccountId = accountId
    const versionAtStart = loginVersion
    receiptLoadingRef.current = true
    setReceiptLoading(true)
    setUpdateError('')
    try {
      const res = await gatewayRpc<HermesUpdateReceiptView | null>({
        accountId: targetAccountId,
        op: 'getHermesUpdateReceipt'
      })
      if (!isSameLogin(targetAccountId, versionAtStart)) return
      setUpdateReceipt(res?.summary ?? null)
    } catch (err) {
      if (isSameLogin(targetAccountId, versionAtStart)) {
        setUpdateError(gatewayError(err))
      }
    } finally {
      if (isSameLogin(targetAccountId, versionAtStart)) {
        receiptLoadingRef.current = false
        setReceiptLoading(false)
      }
    }
  }

  const copyUpdateCommand = async (command: string) => {
    const targetAccountId = accountId
    const versionAtStart = loginVersion
    try {
      await navigator.clipboard.writeText(command)
      if (!isSameLogin(targetAccountId, versionAtStart)) return
      setCommandCopied(true)
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = undefined
        if (isSameLogin(targetAccountId, versionAtStart)) setCommandCopied(false)
      }, 1600)
    } catch {
      // Ignore clipboard failure; command remains visible for manual copy
    }
  }

  const confirmRestart = async () => {
    if (restartingRef.current) return
    const targetAccountId = accountId
    const versionAtStart = loginVersion
    const bridge = getBridge()?.hermes
    if (!bridge) {
      setRestartDialogError(t('Hermes 网关连接不可用'))
      return
    }
    restartingRef.current = true
    setRestarting(true)
    setRestartDialogError('')
    const seq = ++restartSeq.current
    try {
      const response = await bridge.rpc({ accountId: targetAccountId, op: 'restartGateway' })
      if (!isSameLogin(targetAccountId, versionAtStart) || restartSeq.current !== seq) return
      const data = response.ok && response.data && typeof response.data === 'object'
        ? response.data as Record<string, unknown>
        : undefined
      if (response.ok && data?.ok === false) {
        const detail = [data.message, data.error, data.detail, data.reason]
          .find((item): item is string => typeof item === 'string' && item.trim().length > 0)
        setRestartDialogError(detail?.trim() || t('网关拒绝了重启请求'))
        return
      }
      if (response.ok || isTransientRestartError(response.status, response.message)) {
        setRestartConfirm(false)
        setRestartState({ phase: 'polling', message: t('网关正在重启并排空连接，等待恢复…') })
        setRestartPollRunKey(key => key + 1)
      } else {
        setRestartDialogError(extractGatewayRpcError(response.message, response.body))
      }
    } catch (err) {
      if (!isSameLogin(targetAccountId, versionAtStart) || restartSeq.current !== seq) return
      const msg = gatewayError(err)
      if (isTransientRestartError(undefined, msg)) {
        setRestartConfirm(false)
        setRestartState({ phase: 'polling', message: t('网关正在重启并排空连接，等待恢复…') })
        setRestartPollRunKey(key => key + 1)
      } else {
        setRestartDialogError(msg)
      }
    } finally {
      if (isSameLogin(targetAccountId, versionAtStart)) {
        restartingRef.current = false
        setRestarting(false)
      }
    }
  }

  const actionBusy = startingAction || Boolean(actionState?.running)
  const exitIsSuccess = Boolean(
    actionState && !actionState.running && !actionState.error && !actionState.timedOut && actionState.exitCode === 0
  )

  return (
    <section className="min-w-0 overflow-hidden rounded-2xl border border-line bg-surface" aria-label={t('诊断、备份与更新')}>
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-ink">{t('诊断、备份与更新')}</h2>
          <p className="text-[11.5px] text-ink-secondary">{t('运行环境自检、安全审计、备份归档、版本检查及网关重启。')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <Button size="sm" disabled={actionBusy} onClick={() => void triggerAction('doctor')}>{t('环境诊断')}</Button>
          <Button size="sm" disabled={actionBusy} onClick={() => void triggerAction('security-audit')}>{t('安全审计')}</Button>
          <Button size="sm" disabled={actionBusy} onClick={() => void triggerAction('backup')}>{t('创建备份')}</Button>
          <Button size="sm" disabled={updateLoading} onClick={() => void runCheckUpdate()}>
            {updateLoading ? t('检查中…') : t('检查更新')}
          </Button>
          <Button
            size="sm"
            variant="danger"
            disabled={restarting || restartState?.phase === 'polling'}
            onClick={() => {
              setRestartDialogError('')
              setRestartConfirm(true)
            }}
          >
            {t('重启网关')}
          </Button>
        </div>
      </header>

      {triggerError && <p role="alert" className="px-4 py-2.5 text-xs text-status-error">{localizeText(triggerError)}</p>}

      {restartState && (
        <div className="border-b border-line bg-canvas px-4 py-2.5 text-xs">
          {restartState.phase === 'error' || restartState.phase === 'timeout' ? (
            <p role="alert" className="text-status-error">{localizeText(restartState.message)}</p>
          ) : (
            <p
              role="status"
              className={restartState.phase === 'restarted' ? 'text-emerald-700 dark:text-emerald-300' : 'text-ink-secondary'}
            >
              {localizeText(restartState.message)}
            </p>
          )}
        </div>
      )}

      {actionState && (
        <div className="space-y-2 border-b border-line bg-canvas px-4 py-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-ink">
                {actionLabels[actionState.op] ? t(actionLabels[actionState.op]) : actionState.name}
              </span>
              <span
                role="status"
                className={cn(
                  'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
                  actionState.running
                    ? 'bg-accent-50/70 text-ink'
                    : actionState.cancelled
                      ? 'bg-hover text-ink-secondary'
                      : exitIsSuccess
                        ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                        : 'bg-status-error/10 text-status-error'
                )}
              >
                {actionState.running && <RefreshCw aria-hidden className="size-3 animate-spin" />}
                {actionState.running
                  ? t('运行中')
                  : actionState.cancelled
                    ? t('已取消')
                    : actionState.timedOut
                      ? t('轮询超时')
                      : actionState.error
                        ? t('查询失败')
                        : actionState.exitCode === 0
                          ? t('退出码 0 · 已完成')
                          : t('退出码 {code}', { code: actionState.exitCode ?? t('未知') })}
              </span>
              {actionState.pid != null && <span className="text-ink-muted tabular-nums">PID {actionState.pid}</span>}
              {actionState.alreadyRunning && <span className="text-ink-secondary">{t('已附着到运行中的任务')}</span>}
            </div>
            {!actionState.running && (
              <Button size="sm" variant="ghost" onClick={() => setActionState(undefined)}>{t('关闭输出')}</Button>
            )}
          </div>
          {actionState.error && <p role="alert" className="text-status-error">{localizeText(actionState.error)}</p>}
          {actionState.op === 'hermes-update' && actionState.waitingForIdle && (
            <div className="space-y-1.5 rounded-lg border border-line bg-surface p-2.5 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-ink">
                  {t('正在等待进行中的任务空闲（waiting_for_idle）')}
                  {typeof actionState.waitRemainingSeconds === 'number' ? t(' · 剩余 {seconds} 秒', { seconds: Math.ceil(actionState.waitRemainingSeconds) }) : ''}
                </span>
                <div className="flex gap-1.5">
                  {actionState.canCancel && (
                    <Button size="sm" variant="secondary" disabled={updateCancelling} onClick={() => void runCancelUpdate()}>
                      {updateCancelling ? t('正在取消…') : t('取消更新')}
                    </Button>
                  )}
                  <Button size="sm" variant="danger" disabled={updateApplying} onClick={() => void runStartUpdate({ escalate: true })}>
                    {t('强制继续')}
                  </Button>
                </div>
              </div>
              {(() => {
                const workItems = actionState.activeWork?.length
                  ? actionState.activeWork
                  : activeWorkSnapshot?.activeWork ?? []
                if (!workItems.length) return null
                return (
                  <p className="text-[11px] text-ink-secondary">
                    {t('当前活跃任务：{count} 项（{items}）', {
                      count: workItems.length,
                      items: workItems.map(item => String(item.label || item.kind || item.id || t('任务'))).slice(0, 3).join(t('、'))
                    })}
                  </p>
                )
              })()}
            </div>
          )}
          {actionState.op === 'hermes-update' && !actionState.waitingForIdle && actionState.running && actionState.canCancel && (
            <div className="flex justify-end">
              <Button size="sm" variant="secondary" disabled={updateCancelling} onClick={() => void runCancelUpdate()}>
                {updateCancelling ? t('正在取消…') : t('取消更新')}
              </Button>
            </div>
          )}
          {actionState.op === 'hermes-update' && (actionState.cancelling || actionState.cancelled) && (
            <p role="status" className="text-xs text-ink-secondary">
              {actionState.cancelled ? t('更新任务已安全取消。') : t('正在回滚并取消更新任务…')}
            </p>
          )}
          {actionState.timedOut && (
            <p className="text-ink-secondary">{t('任务仍在后台运行，已达到轮询上限，请稍后重新查看结果。')}</p>
          )}
          <pre
            tabIndex={0}
            aria-label={t('操作输出日志')}
            className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-sunken p-2.5 font-mono text-[11.5px] leading-5 text-ink"
          >
            {actionState.lines.length > 0 ? actionState.lines.join('\n') : t('等待网关输出日志…')}
          </pre>
        </div>
      )}

      {backupArchive && (
        <div className="space-y-1.5 border-b border-line bg-canvas px-4 py-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <p className="font-medium text-ink">{t('备份归档已就绪')}</p>
              <p className="mt-0.5 break-all font-mono text-[11.5px] text-ink-secondary">{backupArchive}</p>
            </div>
            <Button size="sm" variant="primary" disabled={downloadingBackup} onClick={() => void runDownloadBackup()}>
              {downloadingBackup ? t('正在保存…') : t('下载备份')}
            </Button>
          </div>
          {downloadFeedback?.status && <p role="status" className="text-ink-secondary">{localizeText(downloadFeedback.status)}</p>}
          {downloadFeedback?.error && <p role="alert" className="text-status-error">{localizeText(downloadFeedback.error)}</p>}
        </div>
      )}

      {updateError && <p role="alert" className="px-4 py-2.5 text-xs text-status-error">{localizeText(updateError)}</p>}

      {updateCheck && (
        <div className="space-y-2.5 px-4 py-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-ink">{t('当前版本：{version}', { version: updateCheck.currentVersion })}</span>
            <span className="rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary">
              {t('安装方式：{method}', { method: updateCheck.installMethod })}
            </span>
            {updateCheck.channel && (
              <span className="rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary">
                {t('渠道：{channel}', { channel: updateCheck.channel })}
              </span>
            )}
            {updateCheck.aheadOfRelease === true && (
              <span className="rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary">
                {t('领先于发布版')}
              </span>
            )}
            <span
              className={cn(
                'rounded-full px-2 py-0.5 text-[11px] font-medium',
                updateCheck.updateAvailable
                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                  : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
              )}
            >
              {updateCheck.updateAvailable
                ? (updateCheck.behind != null ? t('有可用更新（落后 {count} 个提交）', { count: updateCheck.behind }) : t('有可用更新'))
                : t('已是最新版本')}
            </span>
          </div>

          {updateCheck.held && (
            <p className="rounded-lg border border-line bg-canvas px-2.5 py-2 text-ink">
              {t('更新已暂停：{reason}', { reason: updateCheck.held === 'downgrade' ? t('检测到版本回退 (downgrade)') : updateCheck.held })}
            </p>
          )}
          {updateCheck.rollbackTo && (
            <p className="text-ink-secondary">{t('可回滚至：')}<span className="font-mono text-ink">{updateCheck.rollbackTo}</span></p>
          )}
          {updateCheck.message && <p className="text-ink-secondary">{updateCheck.message}</p>}

          {updateCheck.updateCommand && (
            <div className="flex flex-wrap items-center gap-2 rounded-lg border border-line bg-sunken px-3 py-2">
              <code className="min-w-0 flex-1 break-all font-mono text-[11.5px] text-ink select-all">
                {updateCheck.updateCommand}
              </code>
              <Button size="sm" variant="secondary" onClick={() => void copyUpdateCommand(updateCheck.updateCommand!)}>
                {commandCopied ? t('已复制') : t('复制命令')}
              </Button>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {updateCheck.canApply && updateCheck.updateAvailable && (
              <Button
                size="sm"
                variant="primary"
                disabled={updateApplying || actionBusy}
                onClick={() => void runStartUpdate()}
              >
                {updateApplying ? t('正在启动更新…') : t('立即更新')}
              </Button>
            )}
            <Button size="sm" variant="ghost" disabled={receiptLoading} onClick={() => void loadLatestReceipt()}>
              {receiptLoading ? t('读取回执中…') : t('查看最近更新回执')}
            </Button>
          </div>

          {updateReceipt !== undefined && (
            <div className="rounded-lg border border-line bg-canvas px-3 py-2 text-xs">
              {updateReceipt === null ? (
                <p className="text-ink-muted">{t('尚无更新回执记录。')}</p>
              ) : (
                <div className="space-y-1">
                  <p className="font-medium text-ink">
                    {t('更新回执：{outcome}', { outcome: updateReceipt.outcome || t('未知') })}
                    {updateReceipt.postVersion ? t(' · 版本 {version}', { version: updateReceipt.postVersion }) : ''}
                  </p>
                  {(updateReceipt.preSha || updateReceipt.postSha) && (
                    <p className="font-mono text-[11px] text-ink-secondary">
                      {updateReceipt.preSha ? updateReceipt.preSha.slice(0, 8) : '?'} → {updateReceipt.postSha ? updateReceipt.postSha.slice(0, 8) : '?'}
                    </p>
                  )}
                  {updateReceipt.followups && updateReceipt.followups.length > 0 && (
                    <ul className="list-disc pl-4 text-[11px] text-ink-secondary">
                      {updateReceipt.followups.map(f => (
                        <li key={f.step}>{f.step}{f.reason ? t('：{reason}', { reason: f.reason }) : ''}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}

          {updateCheck.commits && updateCheck.commits.length > 0 && (
            <ul aria-label={t('待更新提交')} className="max-h-44 divide-y divide-line overflow-auto rounded-lg border border-line bg-canvas">
              {updateCheck.commits.map(commit => (
                <li key={commit.sha} className="px-3 py-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-[11px] text-ink-muted">{commit.sha.slice(0, 8)}</span>
                    <span className="font-medium text-ink">{commit.summary}</span>
                  </div>
                  {(commit.author || commit.at) && (
                    <p className="mt-0.5 text-[11px] text-ink-muted">
                      {[commit.author, commit.at].filter(Boolean).join(' · ')}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {restartConfirm && (
        <Dialog
          open
          title={t('重启网关')}
          onOpenChange={open => {
            if (!open && !restartingRef.current) setRestartConfirm(false)
          }}
          footer={
            <>
              <Button size="sm" disabled={restarting} onClick={() => setRestartConfirm(false)}>{t('取消')}</Button>
              <Button size="sm" variant="danger" disabled={restarting} onClick={() => void confirmRestart()}>
                {restarting ? t('正在重启…') : t('确认重启')}
              </Button>
            </>
          }
        >
          <p className="text-sm text-ink-secondary">
            {t('重启「{profile}」所在网关将中断此网关上所有正在进行的对话轮次与实时连接。确定立即重启吗？', { profile: profileLabel })}
          </p>
          {restartDialogError && <p role="alert" className="mt-3 text-xs text-status-error">{localizeText(restartDialogError)}</p>}
        </Dialog>
      )}
    </section>
  )
}

function Checkpoints({ accountId, profileLabel }: { accountId: string; profileLabel: string }) {
  const loginVersion = useSafeHermesLoginVersion(accountId)
  const read = useCallback(() => gatewayRpc<HermesCheckpointsOverview>({ accountId, op: 'listCheckpoints' }), [accountId])
  const { data, loading, error, refresh } = useScopedGatewayQuery(accountId, read)
  const [confirm, setConfirm] = useState(false)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [pendingPid, setPendingPid] = useState<number>()
  const [pruneError, setPruneError] = useState('')
  const pruning = useRef(false)
  const mountedRef = useRef(true)
  const accountRef = useRef(accountId)
  accountRef.current = accountId
  const loginVersionRef = useRef(loginVersion)
  loginVersionRef.current = loginVersion

  const isSameLogin = (targetAccountId: string, versionAtStart: number) =>
    mountedRef.current &&
    accountRef.current === targetAccountId &&
    loginVersionRef.current === versionAtStart &&
    hermesLoginVersion(targetAccountId) === versionAtStart

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    pruning.current = false
    setConfirm(false)
    setBusy(false)
    setNotice('')
    setPendingPid(undefined)
    setPruneError('')
  }, [accountId, loginVersion])

  const prune = async () => {
    if (pruning.current || pendingPid) return
    const targetAccountId = accountId
    const versionAtStart = loginVersion
    pruning.current = true
    setBusy(true)
    setPruneError('')
    try {
      const result = await gatewayRpc<{ ok?: boolean; pid?: number }>({ accountId: targetAccountId, op: 'pruneCheckpoints' })
      if (!isSameLogin(targetAccountId, versionAtStart)) return
      if (result.ok === false) throw new Error(t('网关未接受清理请求'))
      setConfirm(false)
      if (Number.isSafeInteger(result.pid) && result.pid! > 0) {
        setPendingPid(result.pid)
        setNotice(t('网关正在清理检查点…'))
      } else {
        setNotice(t('已提交清理请求。网关处理后可刷新查看占用。'))
        refresh()
      }
    } catch (error) {
      if (isSameLogin(targetAccountId, versionAtStart)) setPruneError(gatewayError(error))
    } finally {
      if (isSameLogin(targetAccountId, versionAtStart)) {
        pruning.current = false
        setBusy(false)
      }
    }
  }

  useEffect(() => {
    if (!pendingPid) return
    let disposed = false
    let timer: ReturnType<typeof setTimeout>
    const targetAccountId = accountId
    const versionAtStart = loginVersion
    const isCurrent = () => !disposed && isSameLogin(targetAccountId, versionAtStart)
    const until = Date.now() + 30_000
    const finish = (message: string, failed = false) => {
      if (!isCurrent()) return
      setPendingPid(undefined)
      setNotice(failed ? '' : message)
      if (failed) setPruneError(message)
      refresh()
    }
    const check = async () => {
      if (!isCurrent()) return
      try {
        const result = await gatewayRpc<{ state: 'running' | 'complete' | 'failed' | 'unknown'; exitCode?: number }>({
          accountId: targetAccountId, op: 'checkpointPruneStatus', pid: pendingPid
        })
        if (!isCurrent()) return
        if (result.state === 'complete') finish(t('检查点清理完成。'))
        else if (result.state === 'failed') finish(t('网关清理失败（退出码 {code}）。', { code: result.exitCode ?? '' }), true)
        else if (result.state === 'running' && Date.now() < until) timer = setTimeout(() => void check(), 1_500)
        else finish(t('已提交清理请求，暂未收到完成结果。可刷新查看占用。'))
      } catch {
        if (isCurrent()) finish(t('已提交清理请求，暂未收到完成结果。可刷新查看占用。'))
      }
    }
    void check()
    return () => { disposed = true; clearTimeout(timer) }
  }, [accountId, loginVersion, pendingPid, refresh])

  return <section className="min-w-0 overflow-hidden rounded-2xl border border-line bg-surface">
    <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
      <h2 className="text-sm font-semibold">{t('检查点')}</h2>
      <div className="flex gap-1">
        <Button size="sm" onClick={refresh} disabled={loading || busy}>{t('刷新检查点')}</Button>
        <Button size="sm" variant="danger" disabled={!data?.sessions.length || busy || Boolean(pendingPid)} onClick={() => {
          setPruneError('')
          setNotice('')
          setConfirm(true)
        }}>{t('清理检查点')}</Button>
      </div>
    </header>
    <div className="px-4 py-3 text-xs text-ink-secondary">
      {loading && <p role="status">{t('正在读取检查点…')}</p>}
      {error && <p role="alert" className="text-status-error-ink">{localizeText(error)}</p>}
      {notice && <p role="status" className="mb-2">{localizeText(notice)}</p>}
      {!confirm && pruneError && <p role="alert" className="mb-2 text-status-error-ink">{localizeText(pruneError)}</p>}
      {data && <p className="tabular-nums">{t('总占用')} <strong className="text-ink">{formatBytes(data.totalBytes)}</strong>
        <span className="ml-3">{t('{count} 个会话', { count: data.sessions.length })}</span>
      </p>}
    </div>
    {data && data.sessions.length > 0 && <ul aria-label={t('会话检查点')} className="max-h-56 divide-y divide-line overflow-auto border-t border-line">
      {data.sessions.toSorted((a, b) => b.bytes - a.bytes).map(session => <li key={session.session}
        className="flex items-center gap-3 px-4 py-2 text-xs">
        <span className="min-w-0 flex-1 truncate font-mono" title={session.session}>{session.session}</span>
        <span className="shrink-0 text-ink-secondary">{t('{count} 个文件', { count: session.files })}</span>
        <span className="w-20 shrink-0 text-right tabular-nums">{formatBytes(session.bytes)}</span>
      </li>)}
    </ul>}
    {confirm && <Dialog open title={t('清理检查点')} onOpenChange={open => { if (!open && !pruning.current) setConfirm(false) }}
      footer={<><Button disabled={busy} onClick={() => setConfirm(false)}>{t('取消')}</Button>
        <Button variant="danger" disabled={busy} onClick={() => void prune()}>{busy ? t('正在提交…') : t('确认清理')}</Button></>}>
      <p className="text-sm text-ink-secondary">{t('按网关的清理策略处理「{profile}」的过期或孤立检查点。清理掉的检查点将无法用于回滚。', { profile: profileLabel })}</p>
      {pruneError && <p role="alert" className="mt-3 text-xs text-status-error-ink">{localizeText(pruneError)}</p>}
    </Dialog>}
  </section>
}

function ConfigIssuesCard({ accountId }: { accountId: string }) {
  const readIssues = useCallback(
    () => gatewayRpc<HermesConfigIssuesView>({ accountId, op: 'getConfigIssues' }),
    [accountId]
  )
  const { data, loading, error, refresh } = useScopedGatewayQuery(accountId, readIssues)
  const issues = data?.issues ?? []

  return (
    <section className="min-w-0 overflow-hidden rounded-2xl border border-line bg-surface" aria-label={t('配置校验告警')}>
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-ink">{t('配置校验告警')}</h2>
          <p className="text-[11.5px] text-ink-secondary">{t('检查当前 Profile 的 config.yaml 潜在配置问题与修复建议。')}</p>
        </div>
        <Button size="sm" onClick={refresh} disabled={loading}>{t('刷新校验')}</Button>
      </header>
      <div className="px-4 py-3 text-xs text-ink-secondary">
        {loading && !data && <p role="status">{t('正在检查配置告警…')}</p>}
        {error && <p role="alert" className="text-status-error">{localizeText(error)}</p>}
        {data && !error && issues.length === 0 && <p>{t('当前配置校验正常，未发现告警。')}</p>}
        {issues.length > 0 && (
          <ul className="divide-y divide-line overflow-hidden rounded-xl border border-line bg-canvas">
            {issues.map((issue, idx) => (
              <li key={`${issue.severity}:${issue.message}:${idx}`} className="space-y-1 px-3 py-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <span className={cn(
                    'rounded-full px-2 py-0.5 text-[10.5px] font-medium uppercase',
                    issue.severity === 'error'
                      ? 'bg-status-error/15 text-status-error'
                      : 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                  )}>
                    {issue.severity}
                  </span>
                  <span className="font-medium text-ink">{issue.message}</span>
                </div>
                {issue.hint && <p className="text-[11.5px] text-ink-muted">{t('建议：{hint}', { hint: issue.hint })}</p>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  )
}

function CuratorCard({ accountId }: { accountId: string }) {
  const loginVersion = useSafeHermesLoginVersion(accountId)
  const readCurator = useCallback(
    () => gatewayRpc<HermesCuratorStatus>({ accountId, op: 'getCuratorStatus' }),
    [accountId]
  )
  const { data, loading, error, refresh, updateData } = useScopedGatewayQuery(accountId, readCurator)
  const [toggling, setToggling] = useState(false)
  const [runningNow, setRunningNow] = useState(false)
  const [curatorError, setCuratorError] = useState('')
  const [curatorNotice, setCuratorNotice] = useState('')

  useEffect(() => {
    setToggling(false)
    setRunningNow(false)
    setCuratorError('')
    setCuratorNotice('')
  }, [accountId, loginVersion])

  const togglePaused = async (paused: boolean) => {
    if (toggling) return
    const versionAtStart = loginVersion
    setToggling(true)
    setCuratorError('')
    setCuratorNotice('')
    try {
      const res = await gatewayRpc<HermesCuratorPauseResult>({ accountId, op: 'setCuratorPaused', paused })
      if (hermesLoginVersion(accountId) !== versionAtStart) return
      updateData(cur => ({ ...cur, paused: res.paused }))
      setCuratorNotice(res.paused ? t('已暂停记忆整理器后台巡检。') : t('已恢复记忆整理器后台巡检。'))
    } catch (err) {
      if (hermesLoginVersion(accountId) === versionAtStart) setCuratorError(gatewayError(err))
    } finally {
      if (hermesLoginVersion(accountId) === versionAtStart) setToggling(false)
    }
  }

  const runNow = async () => {
    if (runningNow) return
    const versionAtStart = loginVersion
    setRunningNow(true)
    setCuratorError('')
    setCuratorNotice('')
    try {
      const res = await gatewayRpc<HermesActionSpawnResult>({ accountId, op: 'runCuratorNow' })
      if (hermesLoginVersion(accountId) !== versionAtStart) return
      setCuratorNotice(t('已触发记忆整理任务（PID {pid}）。', { pid: res.pid ?? '' }))
      refresh()
    } catch (err) {
      if (hermesLoginVersion(accountId) === versionAtStart) setCuratorError(gatewayError(err))
    } finally {
      if (hermesLoginVersion(accountId) === versionAtStart) setRunningNow(false)
    }
  }

  return (
    <section className="min-w-0 overflow-hidden rounded-2xl border border-line bg-surface" aria-label={t('记忆整理器')}>
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-ink">{t('记忆整理器（Curator）')}</h2>
          <p className="text-[11.5px] text-ink-secondary">{t('管理后台技能与记忆整理巡检的启停与手动触发。')}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={refresh} disabled={loading || toggling || runningNow}>{t('刷新')}</Button>
          <Button size="sm" variant="primary" disabled={runningNow || loading} onClick={() => void runNow()}>
            {runningNow ? t('触发中…') : t('立即整理')}
          </Button>
        </div>
      </header>
      <div className="space-y-2.5 px-4 py-3 text-xs text-ink-secondary">
        {loading && !data && <p role="status">{t('正在读取记忆整理器状态…')}</p>}
        {(error || curatorError) && <p role="alert" className="text-status-error">{localizeText(curatorError || error || '')}</p>}
        {curatorNotice && <p role="status" className="text-ink-secondary">{localizeText(curatorNotice)}</p>}
        {data && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className={cn(
                  'rounded-full px-2 py-0.5 text-[11px] font-medium',
                  !data.enabled
                    ? 'bg-hover text-ink-muted'
                    : data.paused
                      ? 'bg-amber-500/15 text-amber-700 dark:text-amber-300'
                      : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                )}>
                  {!data.enabled ? t('未启用') : data.paused ? t('已暂停') : t('运行中')}
                </span>
                {data.intervalHours != null && <span>{t('巡检周期：{hours} 小时', { hours: data.intervalHours })}</span>}
                {data.lastRunAt != null && <span>{t('上次运行：{time}', { time: String(data.lastRunAt) })}</span>}
              </div>
              <p className="text-[11px] text-ink-muted">
                {[
                  data.minIdleHours != null ? t('最小空闲 {hours}h', { hours: data.minIdleHours }) : undefined,
                  data.staleAfterDays != null ? t('过期阈值 {days} 天', { days: data.staleAfterDays }) : undefined,
                  data.archiveAfterDays != null ? t('归档阈值 {days} 天', { days: data.archiveAfterDays }) : undefined
                ].filter(Boolean).join(' · ') || t('使用网关默认整理策略')}
              </p>
            </div>
            <label className="flex items-center gap-2 text-xs text-ink">
              <span>{data.paused ? t('已暂停') : t('自动巡检中')}</span>
              <SwitchPill
                size="sm"
                aria-label={t('记忆整理器暂停开关')}
                checked={!data.paused}
                disabled={toggling || !data.enabled}
                onCheckedChange={active => void togglePaused(!active)}
              />
            </label>
          </div>
        )}
      </div>
    </section>
  )
}

function GatewayLogs({ accountId }: { accountId: string }) {
  const [file, setFile] = useState<(typeof logTypes)[number]['value']>('agent')
  const [level, setLevel] = useState<(typeof logLevels)[number]['value']>('ALL')
  const [component, setComponent] = useState<(typeof logComponents)[number]['value']>('all')
  const [lines, setLines] = useState('150')
  const [input, setInput] = useState('')
  const [search, setSearch] = useState('')
  const read = useCallback(() => gatewayRpc<HermesGatewayLogsView>({
    accountId,
    op: 'readGatewayLogs',
    file,
    lines: Number(lines),
    search,
    ...(level !== 'ALL' ? { level } : {}),
    ...(component !== 'all' ? { component } : {})
  }), [accountId, file, lines, search, level, component])
  const { data, loading, error, refresh } = useScopedGatewayQuery(accountId, read)

  return <section className="min-w-0 overflow-hidden rounded-2xl border border-line bg-surface">
    <header className="border-b border-line px-4 py-3">
      <h2 className="mb-2 text-sm font-semibold">{t('网关日志')}</h2>
      <form className="flex flex-wrap items-center gap-2" onSubmit={event => {
        event.preventDefault()
        const next = input.trim()
        if (next === search) refresh()
        else setSearch(next)
      }}>
        <Select aria-label={t('日志来源')} size="sm" className="w-24" options={logTypes.map(o => ({ value: o.value, label: t(o.label) }))} value={file} onValueChange={setFile} />
        <Select aria-label={t('日志级别')} size="sm" className="w-28" options={logLevels.map(o => ({ value: o.value, label: t(o.label) }))} value={level} onValueChange={setLevel} />
        <Select aria-label={t('日志模块')} size="sm" className="w-28" options={logComponents.map(o => ({ value: o.value, label: t(o.label) }))} value={component} onValueChange={setComponent} />
        <Select aria-label={t('日志行数')} size="sm" className="w-24" options={lineCounts.map(value => ({ value, label: t('{count} 行', { count: value }) }))} value={lines} onValueChange={setLines} />
        <input type="search" aria-label={t('日志关键词')} placeholder={t('搜索最近日志')} value={input}
          onChange={event => setInput(event.target.value)} className="h-8 min-w-28 flex-1 rounded-lg border border-line bg-canvas px-2 text-xs" />
        <Button type="submit" size="sm">{input.trim() || search ? t('搜索日志') : t('刷新日志')}</Button>
      </form>
    </header>
    {error && <p role="alert" className="px-4 py-3 text-xs text-status-error-ink">{localizeText(error)}</p>}
    {loading && <p role="status" className="px-4 py-3 text-xs text-ink-secondary">{t('正在读取日志…')}</p>}
    {data && (data.lines.length > 0
      ? <pre tabIndex={0} aria-label={t('日志内容')} className="max-h-80 overflow-auto bg-sunken px-4 py-3 font-mono text-[11.5px] leading-5 text-ink">
        {data.lines.join('\n')}
      </pre>
      : <p className="px-4 py-3 text-xs text-ink-secondary">{search || level !== 'ALL' || component !== 'all' ? t('近期日志中没有匹配结果。') : t('暂无日志。')}</p>)}
  </section>
}

export function HermesGatewayOperations({ accountId, profileLabel }: { accountId: string; profileLabel: string }) {
  const [statsRefreshSignal, setStatsRefreshSignal] = useState(0)
  return <div className="space-y-4">
    <SystemStatsCard accountId={accountId} refreshSignal={statsRefreshSignal} />
    <DiagnosticsBackupUpdateCard
      accountId={accountId}
      profileLabel={profileLabel}
      onRestarted={() => setStatsRefreshSignal(v => v + 1)}
    />
    <ConfigIssuesCard accountId={accountId} />
    <CuratorCard accountId={accountId} />
    <HermesWebhooksSection accountId={accountId} />
    <Checkpoints accountId={accountId} profileLabel={profileLabel} />
    <GatewayLogs accountId={accountId} />
  </div>
}
