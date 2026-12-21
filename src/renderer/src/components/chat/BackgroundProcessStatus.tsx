import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { hermesBackgroundLogPath } from '@shared/hermesBackgroundLog'
import type { HermesRpcResponse } from '@shared/ipc'
import { ChevronRight, Loader2, RefreshCw, Square, Terminal } from 'lucide-react'
import type { HermesBackgroundProcess, HermesRecordedBackgroundProcesses } from '@shared/ipc/chat'
import { Dialog } from '@/components/ui/Dialog'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { beginBackgroundDetailRead, useHermesBackgroundProcessCount } from '@/store/hermesBackgroundProcesses'
import { useHermesLoginVersion } from '@/store/hermesLogin'
import { hermesStatusSessionId } from '@/store/hermesSessionActivity'
import type { Bot } from '@/types'

type Snapshot = { processes: HermesBackgroundProcess[]; checkedAt: number; source: 'live' | 'transcript'; runningCount: number }

function isRecordedDetails(value: unknown): value is HermesRecordedBackgroundProcesses {
  if (!value || typeof value !== 'object') return false
  return 'source' in value && value.source === 'transcript' && 'processes' in value && Array.isArray(value.processes)
    && 'runningCount' in value && typeof value.runningCount === 'number' && Number.isSafeInteger(value.runningCount) && value.runningCount >= 0
}
type Problem = 'error' | 'unsupported'
type ReadState = { loading: boolean; snapshot?: Snapshot; problem?: Problem }

type ReadLog = (processId: string) => Promise<HermesRpcResponse> | undefined

type ComposerRef = RefObject<HTMLTextAreaElement | null>

export function BackgroundProcessStatus({ bot, composerRef }: { bot: Bot; composerRef: ComposerRef }) {
  const sessionId = hermesStatusSessionId(bot)
  const accountId = bot.activeAccountId
  const login = useHermesLoginVersion(accountId)
  const count = useHermesBackgroundProcessCount(bot)
  if (!sessionId) return null
  return <BackgroundProcessDetails key={JSON.stringify([bot.id, accountId, sessionId, login])}
    botId={bot.id} accountId={accountId} sessionId={sessionId} count={count} composerRef={composerRef} />
}

function BackgroundProcessDetails({ botId, accountId, sessionId, count, composerRef }: {
  botId: string
  accountId: string
  sessionId: string
  count: number
  composerRef: ComposerRef
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [hasOpened, setHasOpened] = useState(false)
  const [read, setRead] = useState<ReadState>()
  const [choices, setChoices] = useState<ReadonlyMap<string, boolean>>()
  const [stoppingIds, setStoppingIds] = useState<ReadonlySet<string>>(() => new Set())
  const [stopErrors, setStopErrors] = useState<ReadonlyMap<string, string>>(() => new Map())
  const request = useRef(0)
  const ownCount = useRef<number | undefined>(undefined)

  useEffect(() => {
    if (open) setHasOpened(true)
  }, [open])

  const refresh = useCallback(async () => {
    const id = ++request.current
    const publishCount = beginBackgroundDetailRead(botId, accountId, sessionId)
    setRead(previous => ({ loading: true, snapshot: previous?.snapshot }))
    let result: Omit<ReadState, 'loading'> = { problem: 'error' }
    try {
      const response = await getBridge()?.hermes.rpc({ accountId, sessionId, op: 'sessionBackgroundProcessDetails' })
      if (response?.ok && Array.isArray(response.data)) {
        const processes = (response.data as HermesBackgroundProcess[]).filter(process => process.status === 'running')
        result = { snapshot: { processes, checkedAt: Date.now(), source: 'live', runningCount: processes.length } }
      } else if (response?.ok && isRecordedDetails(response.data)) {
        result = { snapshot: { ...response.data, checkedAt: Date.now() } }
      } else if (response?.ok && response.data === 'unsupported') {
        result = { problem: 'unsupported' }
      }
    } catch { /* Keep the last successful snapshot for this session and offer retry. */ }
    if (request.current !== id) return
    if (result.snapshot) {
      if (!publishCount(result.snapshot.runningCount)) result = { problem: 'error' }
      else ownCount.current = result.snapshot.runningCount
    }
    setRead(previous => ({ loading: false, problem: result.problem,
      snapshot: result.snapshot ?? previous?.snapshot }))
  }, [accountId, sessionId, botId])

  useEffect(() => {
    if (!open) {
      ownCount.current = undefined
      return
    }
    if (ownCount.current !== count) void refresh()
    ownCount.current = undefined
    return () => { request.current++ }
  }, [open, refresh, count])

  const handleStopProcess = useCallback(async (processId: string) => {
    setStoppingIds(prev => new Set(prev).add(processId))
    setStopErrors(prev => {
      if (!prev.has(processId)) return prev
      const next = new Map(prev)
      next.delete(processId)
      return next
    })
    try {
      const response = await getBridge()?.hermes.rpc({ accountId, sessionId, processId, op: 'stopBackgroundProcess' })
      if (!response?.ok) {
        const message = response?.message ? t(response.message) : t('停止后台脚本失败')
        setStopErrors(prev => new Map(prev).set(processId, message))
        return
      }
      await refresh()
    } catch (error) {
      setStopErrors(prev => new Map(prev).set(processId, error instanceof Error ? t(error.message) : t('停止后台脚本失败')))
    } finally {
      setStoppingIds(prev => {
        if (!prev.has(processId)) return prev
        const next = new Set(prev)
        next.delete(processId)
        return next
      })
    }
  }, [accountId, sessionId, refresh, t])

  const { snapshot, problem } = read ?? {}
  const loading = open && (!read || read.loading)
  const processes = snapshot?.processes
  const confirmed = snapshot && !loading && !problem && snapshot.runningCount === count
  const isExpanded = (processId: string) => choices?.get(processId) ?? (processes?.length === 1)
  const changeExpansion = (processId: string, expanded: boolean) => {
    setChoices(previous => new Map(previous).set(processId, expanded))
  }
  const title = t('Background script details')

  if (count === 0 && !open && !hasOpened) return null

  return (
    <>
      {count > 0 && (
        <button type="button" data-background-processes aria-haspopup="dialog" aria-expanded={open}
          title={title} onClick={() => setOpen(true)}
          className="mb-2 inline-flex max-w-full items-center gap-1.5 rounded-full bg-composer px-2.5 py-1 text-left text-[12px] leading-4 text-ink-secondary ring-[0.5px] ring-ink/10 hover:bg-ink/[0.06] hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent-600">
          <Terminal aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">{t('Background scripts running · {count}', { count })}</span>
          <ChevronRight aria-hidden className="size-3 shrink-0" />
        </button>
      )}
      <Dialog open={open} onOpenChange={setOpen} title={title} className="w-[min(92vw,700px)]"
        description={count === 0 && !problem && !loading && snapshot?.runningCount === 0
          ? t('当前会话已无运行中的后台脚本。')
          : count === 0 ? (problem ? t('暂时无法确认后台脚本状态。') : t('正在核对后台脚本状态…'))
          : snapshot?.source === 'transcript'
            ? t('The gateway reports {count} running background scripts.', { count })
            : t('Running background scripts in this conversation')} showDescription
        onCloseAutoFocus={event => {
          const composer = composerRef.current
          if (!composer || composer.disabled) return
          event.preventDefault()
          composer.focus({ preventScroll: true })
        }}
        footer={<>
          <div role="status" className="mr-auto min-w-0 text-[12px] text-ink-secondary tabular-nums">
            {snapshot && t('Last checked at {time}', {
              time: new Date(snapshot.checkedAt).toLocaleTimeString(undefined, { timeStyle: 'medium', hourCycle: 'h23' })
            })}
          </div>
          <button type="button" onClick={() => void refresh()} disabled={loading}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-ink/[0.06] px-3 py-1.5 text-[13px] hover:bg-ink/10 focus-visible:outline-2 focus-visible:outline-accent-600 disabled:opacity-50">
            <RefreshCw aria-hidden className={cn('size-3.5', loading && 'motion-safe:animate-spin')} />
            {t(loading ? 'Refreshing…' : problem ? 'Retry' : 'Refresh')}
          </button>
        </>}>
        {!snapshot && loading && <p role="status" className="py-3 text-[13px] text-ink-secondary">
          {t('Loading background scripts…')}
        </p>}
        {problem && <p role="alert" className="mb-3 rounded-lg bg-status-attention/8 px-3 py-2 text-[13px] text-status-attention-ink">
          {problem === 'unsupported'
            ? t('Background script details are unavailable for this conversation.')
            : t('Could not load background script details.')}
          {snapshot && <> {t('Showing the last successful check.')}</>}
        </p>}
        {snapshot?.source === 'transcript' && !processes?.length && (
          <p role="status" className="py-3 text-[13px] text-ink-secondary">{t('No corresponding command or output was found in the available conversation history.')}</p>
        )}
        {confirmed && snapshot.source !== 'transcript' && !processes?.length && (
          <p role="status" data-background-processes-empty="" className="py-3 text-[13px] text-ink-secondary">
            {t('当前会话已无运行中的后台脚本。')}
          </p>
        )}
        {snapshot && processes && processes.length > 0 && <ProcessGroup
          label={snapshot.source === 'transcript' ? t('Latest commands and output recorded in this conversation')
            : confirmed ? t('Running · {count}', { count: processes.length }) : t('上次检查的脚本')}
          readLog={processId => getBridge()?.hermes.rpc({ accountId, sessionId, processId, op: 'sessionBackgroundProcessLog' })}
          onStop={confirmed && snapshot.source === 'live' ? handleStopProcess : undefined}
          stoppingIds={stoppingIds}
          stopErrors={stopErrors}
          recorded={snapshot.source === 'transcript'} processes={processes} isExpanded={isExpanded} onExpansionChange={changeExpansion} />}
      </Dialog>
    </>
  )
}

function ProcessGroup({ label, processes, recorded, readLog, onStop, stoppingIds, stopErrors, isExpanded, onExpansionChange }: {
  readLog: ReadLog
  onStop?: (processId: string) => Promise<void>
  stoppingIds: ReadonlySet<string>
  stopErrors: ReadonlyMap<string, string>
  recorded: boolean
  label: string
  processes: HermesBackgroundProcess[]
  isExpanded: (processId: string) => boolean
  onExpansionChange: (processId: string, expanded: boolean) => void
}) {
  return <section aria-label={label}>
    <h3 className="mb-2 text-[12px] font-medium text-ink-secondary">{label}</h3>
    <ul className="divide-y divide-ink/10 rounded-xl border border-ink/10 bg-ink/[0.025]">
      {processes.map(process => <ProcessRow key={process.id} readLog={readLog} onStop={onStop}
        stopping={stoppingIds.has(process.id)} stopError={stopErrors.get(process.id)}
        process={process} recorded={recorded} expanded={isExpanded(process.id)}
        onExpansionChange={onExpansionChange} />)}
    </ul>
  </section>
}

function displayDate(at: number | undefined) {
  if (at === undefined) return
  const date = new Date(at)
  if (!Number.isFinite(date.getTime())) return
  return <time dateTime={date.toISOString()}>
    {date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium', hourCycle: 'h23' })}
  </time>
}

function ProcessRow({ process, recorded, readLog, onStop, stopping, stopError, expanded, onExpansionChange }: {
  readLog: ReadLog
  onStop?: (processId: string) => Promise<void>
  stopping: boolean
  stopError?: string
  recorded: boolean
  process: HermesBackgroundProcess
  expanded: boolean
  onExpansionChange: (processId: string, expanded: boolean) => void
}) {
  const t = useT()
  const { command, commandText, commandTruncated, script, id, pid, uptimeSeconds,
    startedAt, resultText, resultTruncated } = process
  const duration = uptimeSeconds === undefined ? undefined
    : uptimeSeconds >= 3600 ? t('{count} h', { count: Math.floor(uptimeSeconds / 3600) })
    : uptimeSeconds >= 60 ? t('{count} min', { count: Math.floor(uptimeSeconds / 60) })
    : t('{count} s', { count: uptimeSeconds })
  const fields = [
    { label: t('Started at'), value: displayDate(startedAt) },
    { label: t('Recorded at'), value: recorded ? displayDate(process.observedAt) : undefined },
    { label: t('Run duration'), value: duration }
  ].filter(field => field.value !== undefined)
  const logPath = commandTruncated ? undefined : hermesBackgroundLogPath(commandText)
  const entrypoint = script ?? command ?? commandText?.split('\n', 1)[0]
  return (
    <li>
      <details open={expanded} onToggle={event => {
        if (event.currentTarget.open !== expanded) onExpansionChange(id, event.currentTarget.open)
      }} className="group">
        <summary className="flex cursor-pointer list-none items-start gap-2.5 rounded-xl px-3.5 py-3 hover:bg-ink/[0.035] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent-600 [&::-webkit-details-marker]:hidden">
          <ChevronRight aria-hidden className="mt-1 size-3.5 shrink-0 text-ink-secondary group-open:rotate-90" />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-mono text-[13px] leading-5 font-medium">{entrypoint || id}</span>
            {(entrypoint || pid !== undefined) && <span className="flex flex-wrap gap-x-2.5 gap-y-0.5 font-mono text-[11px] text-ink-secondary">
              {script && command && <span className="wrap-anywhere">{command}</span>}
              {entrypoint && <span className="wrap-anywhere">{id}</span>}
              {pid !== undefined && <span>PID {pid}</span>}
            </span>}
            {stopError && (
              <span
                role="alert"
                data-stop-process-error=""
                className="mt-1.5 block rounded-md bg-status-error/10 px-2 py-1 text-[12px] font-normal text-status-error [overflow-wrap:anywhere]"
              >
                {t(stopError)}
              </span>
            )}
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {!recorded && process.status === 'running' && onStop && (
              <button
                type="button"
                data-stop-background-process={id}
                disabled={stopping}
                onClick={event => {
                  event.preventDefault()
                  event.stopPropagation()
                  void onStop(id)
                }}
                className="inline-flex items-center gap-1 rounded-md border border-status-error/30 bg-status-error/10 px-2 py-0.5 text-[11px] leading-4 font-medium text-status-error hover:bg-status-error/20 disabled:opacity-50"
              >
                {stopping ? <Loader2 className="size-3 animate-spin" aria-hidden /> : <Square className="size-2.5 fill-current" aria-hidden />}
                {stopping ? t('停止中…') : t('停止')}
              </button>
            )}
            <span className={cn('max-w-full shrink-0 rounded-md px-2 py-0.5 text-[11px] leading-4 font-medium',
              !onStop ? 'bg-ink/[0.06] text-ink-secondary' : 'bg-status-busy/10 text-status-busy-ink')}>
              {recorded ? t('Conversation record') : onStop ? t('Running') : t('上次检查')}
            </span>
          </span>
        </summary>
        <div className="space-y-3 px-3.5 pb-3.5">
          <ProcessText label={t('Command')} value={commandText} empty={t('Full command is unavailable.')}
            note={commandTruncated ? t('Showing the available part of the command.') : undefined} />
          <ProcessText label={t(recorded ? 'Last recorded output' : 'Execution result')} value={resultText}
            empty={t(resultText === '' ? 'No output' : 'Result is unavailable.')}
            note={resultTruncated ? t('Showing the part of the output retained by the gateway.') : undefined} />
          {logPath && <BackgroundLog key={logPath} path={logPath} processId={id} readLog={readLog} />}
          {fields.length > 0 && <dl className="grid grid-cols-2 gap-x-3 gap-y-2 border-t border-line pt-3 text-[12px]">
            {fields.map(({ label, value }) => <div key={label} className="min-w-0">
              <dt className="text-ink-secondary">{label}</dt>
              <dd className="wrap-anywhere mt-0.5 tabular-nums">{value}</dd>
            </div>)}
          </dl>}
        </div>
      </details>
    </li>
  )
}

function BackgroundLog({ path, processId, readLog }: { path: string; processId: string; readLog: ReadLog }) {
  const t = useT()
  const [loading, setLoading] = useState(false)
  const [problem, setProblem] = useState<string>()
  const [log, setLog] = useState<{ text: string; truncated: boolean }>()
  const read = async () => {
    setLoading(true)
    setProblem(undefined)
    try {
      const response = await readLog(processId)
      if (response?.ok) {
        const data = response.data
        if (data && typeof data === 'object' && 'text' in data && typeof data.text === 'string' &&
            'truncated' in data && typeof data.truncated === 'boolean') {
          setLog({ text: data.text, truncated: data.truncated })
          return
        }
      } else if (response && [401, 403].includes(response.status)) {
        setProblem('The gateway did not grant read access to this log.')
        return
      } else if (response?.status === 404) {
        setProblem('The log file could not be found in this session.')
        return
      }
      setProblem('Could not read the log file.')
    } catch {
      setProblem('Could not read the log file.')
    } finally {
      setLoading(false)
    }
  }
  return <section className="space-y-1.5">
    <div className="flex items-start justify-between gap-2">
      <div className="min-w-0">
        <h4 className="text-[12px] font-medium">{t('Output log')}</h4>
        <span dir="ltr" className="block break-all font-mono text-[11px] text-ink-secondary">{path}</span>
      </div>
      <button type="button" disabled={loading} onClick={() => void read()}
        className="shrink-0 rounded-lg bg-ink/[0.06] px-2 py-1 text-[12px] hover:bg-ink/10 focus-visible:outline-2 focus-visible:outline-accent-600 disabled:opacity-50">
        {t(loading ? 'Reading log…' : log ? 'Refresh log' : 'View log')}
      </button>
    </div>
    {problem && <p role="alert" className="text-[12px] text-status-attention-ink">{t(problem)} {log && t('Showing the last successful check.')}</p>}
    {log && <ProcessText label={t('Log contents')} value={log.text} empty={t('The log file is empty.')}
      note={log.truncated ? t('Only part of the log is available.') : undefined} />}
  </section>
}

function ProcessText({ label, value, empty, note }: { label: string; value?: string; empty: string; note?: string }) {
  return <section>
    <h4 className="mb-1.5 text-[12px] font-medium text-ink-secondary">{label}</h4>
    {value
      ? <pre dir="ltr" tabIndex={0} aria-label={label}
          className="max-h-56 overflow-auto whitespace-pre-wrap rounded-lg border border-line bg-sunken px-3 py-2 font-mono text-[12px] leading-5 text-ink [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-accent-600">{value}</pre>
      : <p className="rounded-lg border border-line bg-sunken px-3 py-2 text-[12px] text-ink-secondary">{empty}</p>}
    {note && <p className="mt-1 text-[11px] text-ink-secondary">{note}</p>}
  </section>
}
