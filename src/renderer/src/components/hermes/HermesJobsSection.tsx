import { useEffect, useRef, useState } from 'react'
import { Clock, Ellipsis, History, LayoutTemplate, Pause, Pencil, Play, Plus, Square, Trash2 } from 'lucide-react'
import type { HermesCronCancelResult, HermesCronJob, HermesCronJobInput, HermesCronJobRun, HermesCronTarget, HermesRpcRequest } from '@shared/ipc'
import { EmptyLine, Section } from '@/components/info/Section'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { IconButton } from '@/components/ui/IconButton'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/Menu'
import { Select } from '@/components/ui/Select'
import { getBridge } from '@/lib/bridge'
import { localizeText, t } from '@/lib/i18n'
import { hermesLoginVersion, onHermesLoginChange } from '@/store/hermesLogin'
import { HermesCronBlueprintsDialog } from './HermesCronBlueprintsDialog'
import {
  beginCronAction, beginCronRead, cronReadCacheKey, pendingCronAction, readCronRows, saveCronRows,
  watchCronActions, type CronAction
} from './cronReadCache'

const fieldClass = 'min-w-0 rounded-lg border border-line-strong bg-surface px-2.5 py-2 text-[13px] text-ink outline-none disabled:opacity-60'
const runStates: Record<string, string> = {
  success: '成功', completed: '已完成', finished: '已结束', failed: '失败', error: '失败',
  running: '运行中', cancelled: '已取消', skipped: '已跳过', unknown: '状态未提供'
}

function jobTime(value: string | number | null | undefined): string | undefined {
  if (value == null || value === '') return undefined
  const numeric = Number(value)
  const at = Number.isFinite(numeric) ? numeric < 1e12 ? numeric * 1000 : numeric : Date.parse(String(value))
  return Number.isFinite(at) && Number.isFinite(new Date(at).getTime()) ? new Date(at).toLocaleString() : undefined
}

async function cronRpc(request: HermesRpcRequest): Promise<unknown> {
  const response = await getBridge()?.hermes?.rpc(request)
  if (!response?.ok) {
    if (request.op === 'runJob' && response?.status === 408) throw new Error(t('暂未收到运行结果，请先查看运行历史'))
    throw new Error(response?.message ? localizeText(response.message) : t('无法连接 Hermes 网关'))
  }
  return response.data
}

function useCronRows<T>(accountId: string, op: 'listJobs' | 'listJobTargets' | 'listJobRuns', jobId?: string) {
  const [loginVersion, setLoginVersion] = useState(() => hermesLoginVersion(accountId))
  useEffect(() => {
    setLoginVersion(hermesLoginVersion(accountId))
    return onHermesLoginChange(changed => {
      if (changed(accountId)) setLoginVersion(hermesLoginVersion(accountId))
    })
  }, [accountId])
  const currentLoginVersion = hermesLoginVersion(accountId)
  const effectiveVersion = loginVersion === currentLoginVersion ? loginVersion : currentLoginVersion
  const key = `${cronReadCacheKey(accountId, op, jobId)}\u0000${effectiveVersion}`
  // 切走管理页签再回来会整块重挂载：首帧先画上一次读到的列表，再照常向网关核对。
  const [snapshot, setSnapshot] = useState<{ key: string; rows: T[] }>(() => ({
    key, rows: readCronRows<T>(accountId, op, jobId) ?? []
  }))
  const [pending, setPending] = useState(true)
  const [error, setError] = useState<string>()
  const [revision, setRevision] = useState(0)
  // 账号、任务或登录版本切换后 key 变了，直接取新 key 的快照，不沿用上一份列表。
  const rows = snapshot.key === key ? snapshot.rows : readCronRows<T>(accountId, op, jobId) ?? []
  useEffect(() => {
    let disposed = false
    const versionAtStart = effectiveVersion
    setPending(true)
    setError(undefined)
    const read = beginCronRead(accountId, op, jobId, list => {
      if (hermesLoginVersion(accountId) !== versionAtStart) return
      setSnapshot({ key, rows: list as T[] })
      setPending(false)
      setError(undefined)
    })
    const request: HermesRpcRequest = op === 'listJobRuns'
      ? { accountId, op, jobId: jobId ?? '', limit: 20 }
      : { accountId, op }
    void cronRpc(request).then(data => {
      if (!read.current() || hermesLoginVersion(accountId) !== versionAtStart) return
      if (!Array.isArray(data)) throw new Error(t('网关返回的列表格式无效'))
      saveCronRows(accountId, op, jobId, data)
    }).catch(err => {
      if (read.current() && hermesLoginVersion(accountId) === versionAtStart) {
        setError(err instanceof Error ? localizeText(err.message) : t('读取定时任务失败'))
      }
    }).finally(() => {
      if (!disposed && hermesLoginVersion(accountId) === versionAtStart) setPending(false)
    })
    return () => {
      disposed = true
      read.dispose()
    }
  }, [accountId, key, op, jobId, revision, effectiveVersion])

  return {
    rows,
    loading: pending,
    error,
    loginVersion: effectiveVersion,
    setRows: (updater: (current: T[]) => T[], versionAtStart: number) => {
      if (hermesLoginVersion(accountId) !== versionAtStart) return
      const next = updater(readCronRows<T>(accountId, op, jobId) ?? rows)
      saveCronRows(accountId, op, jobId, next)
    },
    refresh: () => {
      setPending(true)
      setRevision(value => value + 1)
    }
  }
}

function CronReadError({ error, onRetry }: { error: string; onRetry: () => void }) {
  return <div className="flex items-center justify-between gap-2 text-[12px]">
    <p role="alert" className="text-status-error-ink">{localizeText(error)}</p>
    <Button size="sm" variant="ghost" onClick={onRetry}>{t('重试')}</Button>
  </div>
}

function parseDelimitedList(raw: string): string[] {
  return [...new Set(raw.split(/[\n,]+/).map(item => item.trim()).filter(Boolean))]
}

function sameStringList(a: string[] | null | undefined, b: string[] | null | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.length === b.length && a.every((item, idx) => item === b[idx])
}

function JobEditor({ accountId, job, onClose, onSaved }: {
  accountId: string; job?: HermesCronJob; onClose: () => void; onSaved: () => void
}) {
  const initialSchedule = job?.scheduleInput || job?.schedule || ''
  const initialRepeat = job?.repeat == null || job.repeat === 'forever' ? '' : String(job.repeat === 'once' ? 1 : job.repeat)
  const initialModel = job?.model ?? ''
  const initialProvider = job?.provider ?? ''
  const initialSkills = (job?.skills ?? []).join(', ')
  const initialWorkdir = job?.workdir ?? ''
  const initialTimezone = job?.timezone ?? ''
  const initialScript = job?.script ?? ''
  const initialNoAgent = job?.noAgent === true
  const initialToolsetsMode: 'default' | 'restrict' | 'none' =
    Array.isArray(job?.enabledToolsets)
      ? (job.enabledToolsets.length === 0 ? 'none' : 'restrict')
      : 'default'
  const initialToolsetsText = Array.isArray(job?.enabledToolsets) ? job.enabledToolsets.join(', ') : ''

  const [name, setName] = useState(job?.name ?? '')
  const [schedule, setSchedule] = useState(initialSchedule)
  const [prompt, setPrompt] = useState(job?.prompt ?? '')
  const [repeat, setRepeat] = useState(initialRepeat)
  const [deliver, setDeliver] = useState(job?.deliver || 'local')
  const [paused, setPaused] = useState(false)
  const [model, setModel] = useState(initialModel)
  const [provider, setProvider] = useState(initialProvider)
  const [skillsText, setSkillsText] = useState(initialSkills)
  const [workdir, setWorkdir] = useState(initialWorkdir)
  const [timezone, setTimezone] = useState(initialTimezone)
  const [script, setScript] = useState(initialScript)
  const [noAgent, setNoAgent] = useState(initialNoAgent)
  const [toolsetsMode, setToolsetsMode] = useState<'default' | 'restrict' | 'none'>(initialToolsetsMode)
  const [toolsetsText, setToolsetsText] = useState(initialToolsetsText)
  const [showAdvanced, setShowAdvanced] = useState(Boolean(
    initialModel || initialProvider || initialSkills || initialWorkdir || initialTimezone || initialScript || initialNoAgent || initialToolsetsMode !== 'default'
  ))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()
  const savingRef = useRef(false)
  const targets = useCronRows<HermesCronTarget>(accountId, 'listJobTargets')
  const choices = [
    { value: 'local', label: t('仅保留在网关') },
    ...targets.rows.filter(target => target.id !== 'local').map(target => ({
      value: target.id, label: target.name, disabled: !target.homeTargetSet,
      description: !target.homeTargetSet ? t('未配置默认投递位置') : undefined
    }))
  ]
  if (!choices.some(option => option.value === deliver)) choices.push({ value: deliver, label: deliver })
  const save = async () => {
    if (savingRef.current) return
    setError(undefined)
    const parsedSkills = parseDelimitedList(skillsText)
    const parsedToolsets: string[] | null =
      toolsetsMode === 'default' ? null : toolsetsMode === 'none' ? [] : parseDelimitedList(toolsetsText)
    const trimmedScript = script.trim()
    const input: HermesCronJobInput = {
      name: name.trim(),
      schedule: schedule.trim(),
      prompt: prompt.trim(),
      deliver,
      ...(repeat.trim() ? { repeat: Number(repeat) } : {}),
      paused,
      ...(model.trim() ? { model: model.trim() } : {}),
      ...(provider.trim() ? { provider: provider.trim() } : {}),
      ...(parsedSkills.length ? { skills: parsedSkills } : {}),
      ...(workdir.trim() ? { workdir: workdir.trim() } : {}),
      ...(timezone.trim() ? { timezone: timezone.trim() } : {}),
      ...(trimmedScript ? { script: trimmedScript } : {}),
      ...(noAgent ? { noAgent: true } : {}),
      ...(parsedToolsets !== null ? { enabledToolsets: parsedToolsets } : {})
    }
    const scriptOnlyValid = noAgent && Boolean(trimmedScript)
    if (!input.schedule || (!scriptOnlyValid && (!job || job.prompt?.trim()) && !input.prompt)) {
      setError(noAgent ? t('仅脚本模式需要填写执行周期与脚本路径') : t('请填写执行周期和任务指令'))
      return
    }
    if (repeat.trim() && (!Number.isSafeInteger(input.repeat) || Number(input.repeat) < 1)) {
      setError(t('运行次数须为正整数，留空表示由网关按排期运行'))
      return
    }
    savingRef.current = true
    setSaving(true)
    try {
      if (job) {
        const nextSkills = parsedSkills.length ? parsedSkills : null
        const prevSkills = job.skills?.length ? job.skills : null
        const prevToolsets = Array.isArray(job.enabledToolsets) ? job.enabledToolsets : null
        // Avoid rewriting stored schedule/repeat values or editing legacy script jobs on a metadata-only change.
        const promptChanged = prompt !== (job.prompt ?? '')
        // 主进程只在明确指定仅脚本模式时才允许清空任务指令。
        const clearScriptPrompt = promptChanged && scriptOnlyValid && !input.prompt && Boolean(job.prompt)
        const updates: Partial<HermesCronJobInput> = {
          ...(input.name !== job.name ? { name: input.name } : {}),
          ...(input.schedule !== initialSchedule ? { schedule: input.schedule } : {}),
          ...(promptChanged ? { prompt: input.prompt } : {}),
          ...(deliver !== (job.deliver || 'local') ? { deliver } : {}),
          ...(repeat.trim() !== initialRepeat ? { repeat: input.repeat ?? null } : {}),
          ...(model.trim() !== initialModel ? { model: model.trim() || null } : {}),
          ...(provider.trim() !== initialProvider ? { provider: provider.trim() || null } : {}),
          ...(!sameStringList(nextSkills, prevSkills) ? { skills: nextSkills } : {}),
          ...(workdir.trim() !== initialWorkdir ? { workdir: workdir.trim() || null } : {}),
          ...(timezone.trim() !== initialTimezone ? { timezone: timezone.trim() || null } : {}),
          ...(trimmedScript !== initialScript ? { script: trimmedScript || null } : {}),
          ...(noAgent !== initialNoAgent || clearScriptPrompt ? { noAgent } : {}),
          ...(!sameStringList(parsedToolsets, prevToolsets) ? { enabledToolsets: parsedToolsets } : {})
        }
        if (Object.keys(updates).length) await cronRpc({ accountId, op: 'updateJob', jobId: job.id, updates })
      } else {
        await cronRpc({ accountId, op: 'createJob', job: input })
      }
      onSaved()
    } catch (err) {
      setError(err instanceof Error ? localizeText(err.message) : t('无法保存定时任务'))
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }
  const formId = job ? `hermes-job-editor-${job.id}` : 'hermes-job-editor-new'
  return (
    <Dialog
      open
      title={job ? t('编辑定时任务') : t('新建定时任务')}
      onOpenChange={open => { if (!open && !saving) onClose() }}
      footer={(
        <>
          <Button size="sm" disabled={saving} onClick={onClose}>{t('取消')}</Button>
          <Button size="sm" type="submit" form={formId} variant="primary" disabled={saving}>
            {saving ? t('保存中…') : t('保存任务')}
          </Button>
        </>
      )}
    >
      <form id={formId} className="grid gap-3 text-[12px] text-ink-secondary" onSubmit={event => { event.preventDefault(); void save() }}>
        <label className="grid gap-1">{t('任务名称')}
          <input className={fieldClass} value={name} onChange={event => setName(event.target.value)} disabled={saving} />
        </label>
        <label className="grid gap-1">{t('执行周期')}
          <input className={fieldClass} value={schedule} onChange={event => setSchedule(event.target.value)} disabled={saving}
            placeholder={t('例如 0 9 * * * 或 every 30m')} required />
        </label>
        <label className="grid gap-1">{noAgent ? t('任务指令（仅脚本模式可留空）') : t('任务指令')}
          <textarea className={fieldClass} rows={4} value={prompt} onChange={event => setPrompt(event.target.value)}
            required={!noAgent && (!job || Boolean(job.prompt?.trim()))} disabled={saving} />
        </label>
        <div className="grid grid-cols-2 gap-3">
          <div className="grid gap-1">
            <span>{t('投递目标')}</span>
            <Select aria-label={t('投递目标')} value={deliver} onValueChange={setDeliver} options={choices} disabled={saving} />
          </div>
          <label className="grid gap-1">{t('运行次数')}
            <input type="number" min={1} className={fieldClass} value={repeat} onChange={event => setRepeat(event.target.value)}
              disabled={saving} placeholder={t('留空由网关决定')} />
          </label>
        </div>
        {targets.error && <CronReadError error={t('无法读取投递目标，{error}', { error: localizeText(targets.error) })} onRetry={targets.refresh} />}
        {!job && <label className="flex items-center gap-2"><input type="checkbox" checked={paused} onChange={event => setPaused(event.target.checked)} disabled={saving} /> {t('创建后保持暂停')}</label>}
        <div>
          <Button size="sm" variant="ghost" onClick={() => setShowAdvanced(v => !v)}>
            {showAdvanced ? t('收起高级选项') : t('展开高级选项（模型 / 时区 / 脚本 / 工具集）')}
          </Button>
        </div>
        {showAdvanced && (
          <div className="grid gap-2.5 rounded-xl border border-line bg-canvas p-3">
            <div className="grid grid-cols-2 gap-2.5">
              <label className="grid gap-1">{t('指定供应商（可选）')}
                <input aria-label={t('任务供应商')} className={fieldClass} value={provider} onChange={event => setProvider(event.target.value)}
                  disabled={saving} placeholder={t('留空沿用默认')} />
              </label>
              <label className="grid gap-1">{t('指定模型（可选）')}
                <input aria-label={t('任务模型')} className={fieldClass} value={model} onChange={event => setModel(event.target.value)}
                  disabled={saving} placeholder={t('例如 gpt-4.1-mini')} />
              </label>
            </div>
            <div className="grid grid-cols-2 gap-2.5">
              <label className="grid gap-1">{t('时区（IANA，可选）')}
                <input aria-label={t('任务时区')} className={fieldClass} value={timezone} onChange={event => setTimezone(event.target.value)}
                  disabled={saving} placeholder={t('例如 Asia/Shanghai')} />
              </label>
              <label className="grid gap-1">{t('工作目录（可选）')}
                <input aria-label={t('任务工作目录')} className={fieldClass} value={workdir} onChange={event => setWorkdir(event.target.value)}
                  disabled={saving} placeholder="/path/to/repo" />
              </label>
            </div>
            <label className="grid gap-1">{t('绑定 Skills（逗号或换行分隔，可选）')}
              <input aria-label={t('绑定 Skills')} className={fieldClass} value={skillsText} onChange={event => setSkillsText(event.target.value)}
                disabled={saving} placeholder={t('例如 daily-brief, git-summary')} />
            </label>
            <label className="grid gap-1">{t('执行脚本（可选）')}
              <input aria-label={t('执行脚本')} className={fieldClass} value={script} onChange={event => setScript(event.target.value)}
                disabled={saving} placeholder={t('脚本路径或命令')} />
            </label>
            <label className="flex items-center gap-2 text-ink">
              <input type="checkbox" checked={noAgent} onChange={event => setNoAgent(event.target.checked)} disabled={saving} />
              {t('仅脚本执行（no_agent，不调用 Agent）')}
            </label>
            <div className="grid gap-1">
              <span>{t('允许的工具集（enabled_toolsets）')}</span>
              <Select
                aria-label={t('允许的工具集模式')}
                value={toolsetsMode}
                disabled={saving}
                onValueChange={val => {
                  if (val === 'default' || val === 'restrict' || val === 'none') setToolsetsMode(val)
                }}
                options={[
                  { value: 'default', label: t('沿用默认（不限制）') },
                  { value: 'restrict', label: t('仅允许指定工具集') },
                  { value: 'none', label: t('禁用所有工具（空列表 []）') }
                ]}
              />
            </div>
            {toolsetsMode === 'restrict' && (
              <label className="grid gap-1">{t('工具集列表（逗号或换行分隔）')}
                <input aria-label={t('工具集列表')} className={fieldClass} value={toolsetsText} onChange={event => setToolsetsText(event.target.value)}
                  disabled={saving} placeholder={t('例如 web, terminal')} />
              </label>
            )}
          </div>
        )}
        {error && <p role="alert" className="text-status-error-ink">{localizeText(error)}</p>}
      </form>
    </Dialog>
  )
}

function JobHistory({ accountId, job, onClose }: { accountId: string; job: HermesCronJob; onClose: () => void }) {
  const runs = useCronRows<HermesCronJobRun>(accountId, 'listJobRuns', job.id)
  return (
    <Dialog open title={t('运行历史')} description={job.name} showDescription onOpenChange={open => { if (!open) onClose() }}>
      <div className="mb-2 flex justify-end"><RefreshButton loading={runs.loading} onClick={runs.refresh} /></div>
      {runs.error && <CronReadError error={runs.error} onRetry={runs.refresh} />}
      {!runs.rows.length && !runs.error && <EmptyLine>{runs.loading ? t('正在读取运行历史…') : t('暂无运行记录')}</EmptyLine>}
      <ol className="divide-y divide-line rounded-lg border border-line">
        {runs.rows.map((run, index) => (
          <li className="grid gap-1.5 px-3 py-2.5" key={run.id ?? index}>
            <p className="flex items-center justify-between gap-2 text-[12px] font-medium">
              <span>{runStates[run.status] ? t(runStates[run.status]) : run.status}</span>
              <span className="text-ink-secondary">{jobTime(run.startedAt ?? run.finishedAt)}</span>
            </p>
            {run.durationMs !== undefined && <p className="text-[11px] text-ink-muted">{run.durationMs < 1000
              ? t('耗时 {ms} ms', { ms: run.durationMs }) : t('耗时 {sec} 秒', { sec: (run.durationMs / 1000).toFixed(1) })}</p>}
            {run.summary && <p className="max-h-36 overflow-auto whitespace-pre-wrap break-words text-[12px] text-ink-secondary">{run.summary}</p>}
            {run.error && <p className="max-h-36 overflow-auto whitespace-pre-wrap break-words text-[12px] text-status-error-ink">{run.error}</p>}
          </li>
        ))}
      </ol>
    </Dialog>
  )
}

type JobDialog = { kind: 'create' } | { kind: 'blueprints' } | { kind: 'edit' | 'history' | 'delete' | 'runPaused'; job: HermesCronJob }

export function HermesJobsSection({ accountId, dashboard }: { accountId: string; dashboard: boolean }) {
  const jobs = useCronRows<HermesCronJob>(accountId, 'listJobs')
  const [dialog, setDialog] = useState<JobDialog>()
  const [, setActionRevision] = useState(0)
  const [stopResults, setStopResults] = useState(() => new Map<string, { message: string; error?: boolean; executionId?: string }>())
  const [error, setError] = useState<string>()
  const [notice, setNotice] = useState<string>()
  const close = () => { setDialog(undefined); setError(undefined) }
  const pending = (jobId: string, stop = false) => pendingCronAction(accountId, jobs.loginVersion, jobId, stop)

  useEffect(() => {
    setDialog(undefined)
    setError(undefined)
    setNotice(undefined)
    setStopResults(new Map())
    return watchCronActions(accountId, jobs.loginVersion, (request, result) => {
      setActionRevision(value => value + 1)
      if (!result) {
        setError(undefined)
        setNotice(undefined)
        setStopResults(current => {
          if (!current.has(request.jobId)) return current
          const next = new Map(current)
          next.delete(request.jobId)
          return next
        })
        return
      }
      if (request.op === 'cancelJob') {
        const message = result.error || result.notice || t('当前没有正在运行的任务实例')
        setStopResults(current => new Map(current).set(request.jobId, {
          message, error: Boolean(result.error), executionId: result.executionId
        }))
      } else if (result.error) {
        setError(result.error)
      } else if (request.op === 'deleteJob') {
        setDialog(current => current?.kind === 'delete' && current.job.id === request.jobId ? undefined : current)
      } else if (result.notice) {
        setNotice(result.notice)
      }
      jobs.refresh()
    })
  }, [accountId, jobs.loginVersion])

  const act = async (request: CronAction, executionId?: string) => {
    const finish = beginCronAction(request, jobs.loginVersion)
    if (!finish) return
    let notice: string | undefined
    try {
      const data = await cronRpc(request)
      if (request.op === 'toggleJob') {
        jobs.setRows(rows => rows.map(row => row.id === request.jobId
          ? { ...row, paused: request.pause, enabled: !request.pause } : row), jobs.loginVersion)
      } else if (request.op === 'runJob') {
        notice = t('网关已返回运行结果，可查看最近运行历史。')
      } else if (request.op === 'cancelJob') {
        const result = data as HermesCronCancelResult | undefined
        executionId = result?.executionId || executionId
        notice = result?.cancelled ? t('已请求停止本次运行，排期保持不变') : result?.detail
      }
    } catch (err) {
      finish({ executionId, error: err instanceof Error ? localizeText(err.message) : t('定时任务操作失败') })
      return
    }
    finish({ notice, executionId })
  }
  const cancel = (job: HermesCronJob) => act({ accountId, op: 'cancelJob', jobId: job.id }, job.runningExecutionId || undefined)
  const run = (jobId: string, confirmed = false) => {
    if (jobs.loginVersion !== hermesLoginVersion(accountId) || pending(jobId) || pending(jobId, true)) return
    const job = (readCronRows<HermesCronJob>(accountId, 'listJobs') ?? jobs.rows).find(row => row.id === jobId)
    if (!job || job.running || job.state === 'running' || (dashboard && job.state === 'completed')) return
    if (dashboard && job.paused && !confirmed) {
      setError(undefined)
      setDialog({ kind: 'runPaused', job })
      return
    }
    void act({ accountId, op: 'runJob', jobId })
  }
  const toggle = (job: HermesCronJob) => void act({ accountId, op: 'toggleJob', jobId: job.id, pause: !job.paused })
  // 列表已经画出来（含缓存首帧）时不再因为一次后台核对就把菜单禁掉。
  const confirming = dialog?.kind === 'delete' || dialog?.kind === 'runPaused'
  const dialogBusy = confirming && Boolean(pending(dialog.job.id))
  return (
    <Section title={t('Scheduled Jobs')} count={jobs.rows.length || undefined} action={<div className="flex shrink-0 items-center gap-1">
      {dashboard && <>
        <Button size="sm" variant="ghost" className="h-6 shrink-0 gap-1 px-1.5 text-[11px]"
          onClick={() => setDialog({ kind: 'blueprints' })}>
          <LayoutTemplate aria-hidden className="size-3" /><span>{t('自动化蓝图')}</span>
        </Button>
        <IconButton label={t('新建定时任务')} size="sm" onClick={() => setDialog({ kind: 'create' })}><Plus aria-hidden /></IconButton>
      </>}
      <RefreshButton loading={jobs.loading} onClick={jobs.refresh} />
    </div>}>
      {jobs.error && <CronReadError error={jobs.error} onRetry={jobs.refresh} />}
      {error && !confirming && <p role="alert" className="mb-2 text-[12px] text-status-error-ink">{localizeText(error)}</p>}
      {notice && <p role="status" className="mb-2 text-[12px] text-ink-secondary">{localizeText(notice)}</p>}
      {!jobs.rows.length && !jobs.error && <EmptyLine>{jobs.loading ? t('正在读取定时任务…') : t('No scheduled jobs')}</EmptyLine>}
      <ul className="flex flex-col gap-1.5">
        {jobs.rows.map(job => {
          const complete = job.state === 'completed'
          const action = pending(job.id)
          const actionsDisabled = Boolean(action)
          const effectivePaused = action?.op === 'toggleJob' ? action.pause : job.paused
          const isCancelling = Boolean(pending(job.id, true))
          const isRunning = job.running === true || job.state === 'running' || action?.op === 'runJob' || isCancelling
          const stopResult = stopResults.get(job.id)
          // 老版网关可能不返回执行 ID，只有明确换了一次运行时才隐藏旧提示。
          const differentExecution = stopResult?.executionId && job.runningExecutionId && stopResult.executionId !== job.runningExecutionId
          const next = jobTime(job.nextRunAt)
          const statusLabel = isRunning
            ? (isCancelling ? t('运行中 · 正在停止…') : t('运行中'))
            : action?.op === 'deleteJob' ? t('处理中…')
            : action?.op === 'toggleJob' ? (action.pause ? t('正在暂停…') : t('正在恢复…'))
            : complete ? t('已结束') : effectivePaused ? t('已暂停') : job.enabled ? t('已启用') : t('未启用')
          const statusLine = job.schedule ? `${statusLabel} · ${job.schedule}` : statusLabel
          return (
            <li className="flex min-w-0 items-center gap-1.5 rounded-lg border border-line px-2 py-1.5" key={job.id}>
              <div className="min-w-0 flex-1">
                <p className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium">
                  <Clock aria-hidden className="size-3 shrink-0 text-ink-muted" /><span className="truncate">{job.name}</span>
                </p>
                <p className="min-w-0 truncate text-[11px] text-ink-secondary" title={statusLine}>
                  {statusLine}
                </p>
                {(job.noAgent || job.model || job.timezone) && (
                  <p className="truncate text-[10.5px] text-ink-muted">
                    {[
                      job.noAgent ? t('仅脚本') : undefined,
                      job.model ? (job.provider ? `${job.provider}/${job.model}` : job.model) : undefined,
                      job.timezone || undefined
                    ].filter(Boolean).join(' · ')}
                  </p>
                )}
                {stopResult && !differentExecution && <p role={stopResult.error ? 'alert' : 'status'}
                  className={stopResult.error ? 'text-[11px] text-status-error-ink' : 'text-[11px] text-ink-secondary'}>
                  {localizeText(stopResult.message)}
                </p>}
                {next && !effectivePaused && !complete && <p className="truncate text-[11px] text-ink-muted">{t('下次 {time}', { time: next })}</p>}
              </div>
              {dashboard ? (
                <div className="flex shrink-0 items-center gap-0.5">
                  {isRunning && (
                    <IconButton label={t('停止本次运行')} size="sm" disabled={isCancelling} onClick={() => void cancel(job)}>
                      <Square aria-hidden className="size-3 fill-current" />
                    </IconButton>
                  )}
                  <Menu>
                    <MenuTrigger asChild><IconButton label={t('定时任务操作 · {name}', { name: job.name })} size="sm"><Ellipsis aria-hidden /></IconButton></MenuTrigger>
                    <MenuContent side="left" align="start">
                      <MenuItem onSelect={() => setDialog({ kind: 'history', job })}><History aria-hidden /> {t('运行历史')}</MenuItem>
                      {isRunning && (
                        <MenuItem disabled={isCancelling} onSelect={() => void cancel(job)}>
                          <Square aria-hidden className="size-3 fill-current" /> {t('停止本次运行')}
                        </MenuItem>
                      )}
                      <MenuItem disabled={actionsDisabled} onSelect={() => setDialog({ kind: 'edit', job })}><Pencil aria-hidden /> {t('编辑')}</MenuItem>
                      <MenuItem disabled={actionsDisabled || complete} onSelect={() => toggle({ ...job, paused: effectivePaused })}>
                        {effectivePaused ? <Play aria-hidden /> : <Pause aria-hidden />}{effectivePaused ? t('恢复') : t('暂停')}
                      </MenuItem>
                      <MenuItem disabled={actionsDisabled || complete || isRunning} onSelect={() => run(job.id)}><Play aria-hidden /> {t('立即运行')}</MenuItem>
                      <MenuSeparator />
                      <MenuItem danger disabled={actionsDisabled} onSelect={() => { setError(undefined); setDialog({ kind: 'delete', job }) }}>
                        <Trash2 aria-hidden /> {t('删除任务')}
                      </MenuItem>
                    </MenuContent>
                  </Menu>
                </div>
              ) : <div className="flex shrink-0 items-center gap-0.5">
                <IconButton label={effectivePaused ? t('Resume') : t('Pause')} size="sm" disabled={actionsDisabled} onClick={() => toggle({ ...job, paused: effectivePaused })}>
                  {effectivePaused ? <Play aria-hidden /> : <Pause aria-hidden />}
                </IconButton>
                <Button size="sm" disabled={actionsDisabled || isRunning} onClick={() => run(job.id)}>{t('Run')}</Button>
              </div>}
            </li>
          )
        })}
      </ul>
      {dialog?.kind === 'blueprints' && <HermesCronBlueprintsDialog accountId={accountId} onClose={close}
        onCreated={() => { close(); jobs.refresh() }} />}
      {dialog?.kind === 'create' || dialog?.kind === 'edit' ? <JobEditor accountId={accountId}
        job={dialog.kind === 'edit' ? dialog.job : undefined} onClose={close} onSaved={() => { close(); jobs.refresh() }} /> : null}
      {dialog?.kind === 'history' && <JobHistory accountId={accountId} job={dialog.job} onClose={close} />}
      {confirming && <Dialog open title={dialog.kind === 'delete' ? t('删除定时任务') : t('运行已暂停的任务')}
        onOpenChange={open => { if (!open && !dialogBusy) close() }}>
        <p className="mb-4 text-[13px] text-ink-secondary">{dialog.kind === 'delete'
          ? t('删除「{name}」后，网关将停止这条任务的排期。', { name: dialog.job.name })
          : t('立即运行「{name}」会恢复这条任务的排期。', { name: dialog.job.name })}</p>
        {error && <p role="alert" className="mb-3 text-[12px] text-status-error-ink">{localizeText(error)}</p>}
        <div className="flex justify-end gap-2">
          <Button size="sm" disabled={dialogBusy} onClick={close}>{t('取消')}</Button>
          {dialog.kind === 'delete' ? <Button size="sm" variant="danger" disabled={dialogBusy}
            onClick={() => void act({ accountId, op: 'deleteJob', jobId: dialog.job.id })}>{t('确认删除')}</Button> :
            <Button size="sm" variant="primary" disabled={dialogBusy} onClick={() => { close(); run(dialog.job.id, true) }}>{t('恢复并运行')}</Button>}
        </div>
      </Dialog>}
    </Section>
  )
}
