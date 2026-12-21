import { Check, ChevronDown, CircleAlert, CircleDashed, Clock3, GitBranch, LoaderCircle, Minus } from 'lucide-react'
import { memo, useEffect, useMemo, useState } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { getBridge } from '@/lib/bridge'
import type { HermesDelegationRecovery, HermesToolCallDetail, HermesSubagentView } from '@shared/ipc'
import { delegatedTasks, hermesDelegationOutcome, hermesSubagentStatus, isActiveHermesSubagent, mergeSubagents, terminalSubagent } from '@shared/hermesSubagents'
import { cn } from '@/lib/cn'
import { t } from '@/lib/i18n'
import { useSafeHermesLoginVersion } from '@/components/hermes/hermesGatewayData'
import { hermesStatusSessionId } from '@/store/hermesSessionActivity'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { useHermesSubagentProgress } from '@/store/hermesSubagentProgress'
import { useBotStore } from '@/store/botStore'
import { hermesModelTargetKey } from '@/store/prefsStore'
import type { Bot, ChatMessage } from '@/types'

const states = {
  running: { label: '进行中', icon: LoaderCircle, color: 'text-accent-600' },
  queued: { label: '排队中', icon: Clock3, color: 'text-ink-muted' },
  completed: { label: '已完成', icon: Check, color: 'text-status-online-ink' },
  failed: { label: '失败', icon: CircleAlert, color: 'text-status-error-ink' },
  cancelled: { label: '已取消', icon: Minus, color: 'text-ink-muted' },
  unknown: { label: '状态待确认', icon: CircleDashed, color: 'text-ink-muted' }
} as const

type TaskTarget = Pick<HermesSubagentView, 'id' | 'subagentId' | 'delegationId'>
type TaskUpdate = Partial<HermesSubagentView> & Pick<HermesSubagentView, 'status'>

function TaskRow({ item }: { item: HermesSubagentView }) {
  const status = hermesSubagentStatus(item.status)
  const { icon: Icon, label, color } = states[status]
  const result = item.result?.trim()
  const context = item.context?.trim()
  return <li className="relative grid min-w-0 grid-cols-[18px_minmax(0,1fr)] gap-2.5 pb-3 last:pb-0" data-subagent-row>
    <span aria-hidden className="absolute top-5 bottom-1 left-[8px] border-l border-line [li:last-child>&]:hidden" />
    <Icon aria-hidden className={cn('mt-1 size-4', color, status === 'running' && 'motion-safe:animate-spin')} />
    <div className="min-w-0">
      <div className="flex flex-wrap items-baseline gap-x-2.5">
        <p className="min-w-0 whitespace-pre-wrap text-[13px] leading-5 font-medium text-ink [overflow-wrap:anywhere]">{item.goal}</p>
        <span className={cn('text-[11px]', color)}>{item.status === 'awaiting_result' ? t('等待批次结果') : item.status === 'dispatched' ? t('已派出') : status === 'unknown' && result ? t('已返回内容') : t(label)}</span>
      </div>
      {result && <div className="mt-1 whitespace-pre-wrap text-[12.5px] leading-5 text-ink-secondary [overflow-wrap:anywhere]">
        {result.length > 240 ? <details><summary className="cursor-pointer">{result.slice(0, 240)}… <span className="text-accent-600">{t('展开结果')}</span></summary>{result.slice(240)}</details> : result}
      </div>}
      {context && context !== item.goal && <details className="group/context mt-1 text-[12px] text-ink-secondary">
        <summary className="flex w-fit cursor-pointer list-none items-center gap-1"><ChevronDown className="size-3 -rotate-90 group-open/context:rotate-0" />{t('任务说明')}</summary>
        <p className="mt-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{context}</p>
      </details>}
      {(item.lastTool || item.model || item.toolCount !== undefined) && <p className="mt-1 flex flex-wrap gap-x-3 text-[11px] text-ink-muted">
        {item.lastTool && <span>{t('最近工具 · {tool}', { tool: item.lastTool })}</span>}{item.toolCount !== undefined && <span>{t('{count} 次工具调用', { count: item.toolCount })}</span>}{item.model && <span>{item.model}</span>}
      </p>}
    </div>
  </li>
}

const EMPTY_DELEGATE_TOOLS: Array<string | readonly HermesSubagentView[] | undefined> = []

export function selectTurnDelegateToolsFlat(
  messages: readonly ChatMessage[] | undefined,
  accountId: string
): Array<string | readonly HermesSubagentView[] | undefined> {
  if (!messages?.length) return EMPTY_DELEGATE_TOOLS
  let turnStart = -1
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role === 'user' && message.delivery !== 'queued' && !message.hermesSteer) {
      turnStart = i
      break
    }
  }
  let flat: Array<string | readonly HermesSubagentView[] | undefined> | undefined
  for (let i = turnStart + 1; i < messages.length; i++) {
    const message = messages[i]!
    if (message.accountId !== accountId || !message.tools?.length) continue
    for (const tool of message.tools) {
      if (tool.name !== 'delegate_task') continue
      flat ??= []
      flat.push(tool.id, tool.status, tool.delegations)
    }
  }
  return flat ?? EMPTY_DELEGATE_TOOLS
}

export const HermesSubagentPanel = memo(function HermesSubagentPanel({ bot }: { bot: Bot }) {
  const key = hermesModelTargetKey(bot.activeAccountId, hermesStatusSessionId(bot))
  const progress = useHermesSubagentProgress(state => state.bySession[key])
  const flatTools = useBotStore(useShallow(state => selectTurnDelegateToolsFlat(state.messages[bot.id], bot.activeAccountId)))
  const missingPairs = useMemo(() => {
    const pairs: [string, string][] = []
    for (let i = 0; i < flatTools.length; i += 3) {
      const id = flatTools[i] as string
      const status = flatTools[i + 1] as string
      const delegations = flatTools[i + 2] as readonly HermesSubagentView[] | undefined
      if (!delegations?.length) pairs.push([id, status])
    }
    return pairs
  }, [flatTools])
  const missing = useMemo(() => JSON.stringify(missingPairs), [missingPairs])
  const { id: botId, activeAccountId: accountId, activeSessionId: sessionId, hermesSessionKey: sessionKey } = bot
  const loginVersion = useSafeHermesLoginVersion(accountId)
  const lookup = JSON.stringify([botId, accountId, loginVersion, sessionId, sessionKey, missing])
  const [recovered, setRecovered] = useState<{ lookup: string; items: HermesSubagentView[] }>()
  const needsLookup = Boolean(bot.hermesFace && !bot.hermesProfileMissing && missing !== '[]')
  useEffect(() => {
    if (!needsLookup) return
    let current = true
    const startLogin = hermesLoginVersion(accountId)
    const isCurrent = () => current && hermesLoginVersion(accountId) === startLogin
    const read = async ([toolId, status]: [string, string]) => {
      try {
        const reply = await getBridge()?.hermes?.rpc({ op: 'getSessionToolDetail', accountId, botId, sessionId, sessionKey, toolId })
        if (!isCurrent()) return []
        const detail = reply?.ok ? reply.data as HermesToolCallDetail | null : null
        return detail ? delegatedTasks(toolId, detail.arguments, detail.output, status) : []
      } catch { return [] }
    }
    void Promise.all(missingPairs.map(read)).then(groups => {
      if (isCurrent()) setRecovered({ lookup, items: groups.flat() })
    })
    return () => { current = false }
  }, [lookup, missingPairs, needsLookup, accountId, botId, sessionId, sessionKey, loginVersion])
  const history = useMemo(() => {
    const items: HermesSubagentView[] = []
    for (let i = 0; i < flatTools.length; i += 3) {
      const delegations = flatTools[i + 2] as readonly HermesSubagentView[] | undefined
      if (delegations?.length) items.push(...delegations)
    }
    return items
  }, [flatTools])
  const merged = mergeSubagents([...history, ...(lookup === recovered?.lookup ? recovered.items : [])], progress?.items ?? [])
  const liveFromMain = progress?.busy === true && !progress.restored && progress.count > 0
  const tracksLive = (item: HermesSubagentView) => Boolean(liveFromMain && item.subagentId && progress.items.some(row =>
    row.subagentId === item.subagentId && isActiveHermesSubagent(row.status)))
  const liveScope = JSON.stringify([botId, accountId, loginVersion, sessionId, sessionKey])
  const [latest, setLatest] = useState<{ scope: string; updates: Record<string, TaskUpdate> }>()
  const applied = latest?.scope === liveScope ? latest.updates : undefined
  const tracking = JSON.stringify(merged.filter(item => !terminalSubagent(applied?.[item.id]?.status ?? item.status) &&
    !terminalSubagent(item.status) && !tracksLive(item))
    .map(({ id, subagentId, delegationId }): TaskTarget => ({ id, subagentId, delegationId })))
  useEffect(() => {
    if (bot.hermesProfileMissing || !sessionId || tracking === '[]') return
    let disposed = false
    const startLogin = hermesLoginVersion(accountId)
    const isActive = () => !disposed && hermesLoginVersion(accountId) === startLogin
    let timer: ReturnType<typeof setTimeout>
    let reading = false
    let rosterUnavailable = false
    let waiting: TaskTarget[] = JSON.parse(tracking)
    let quietPolls = 0
    const poll = async () => {
      if (!isActive() || document.hidden || reading || !waiting.length) return
      reading = true
      try {
        const rpc = getBridge()?.hermes?.rpc
        const scope = { accountId, sessionId }
        const response = !liveFromMain && !rosterUnavailable && waiting.some(task => task.subagentId)
          ? await rpc?.({ ...scope, op: 'getSessionSubagents' }).catch(() => undefined) : undefined
        if (!isActive()) return
        if (response && !response.ok && [-32601, 404, 405, 501].includes(response.status ?? 0)) rosterUnavailable = true
        const roster = new Map<string, HermesSubagentView>()
        if (response?.ok && Array.isArray(response.data)) {
          for (const row of response.data as HermesSubagentView[]) roster.set(row.subagentId ?? row.id, row)
        }
        const missing = waiting.filter(task => {
          const live = task.subagentId ? roster.get(task.subagentId) : undefined
          return !live || !isActiveHermesSubagent(live.status) && !terminalSubagent(live.status)
        })
        let archived: HermesDelegationRecovery | undefined
        if (missing.length) {
          const delegationIds = [...new Set(missing.flatMap(task => task.delegationId ? [task.delegationId] : []))]
          const result = await rpc?.({ ...scope, op: 'getSessionMessages', recentOnly: true, delegationIds }).catch(() => undefined)
          if (!isActive()) return
          if (result?.ok) archived = result.data as HermesDelegationRecovery
        }
        const stored = archived?.tasks ?? []
        const outcomes = new Map(archived?.outcomes?.map(outcome => [outcome.delegationId, outcome]))
        const updates: Record<string, TaskUpdate> = {}
        let live = false
        waiting = waiting.filter(task => {
          const current = task.subagentId ? roster.get(task.subagentId) : undefined
          const recovered = stored.find(row => row.id === task.id || !!task.subagentId && row.subagentId === task.subagentId)
          const exact = { ...task, delegationId: recovered?.delegationId ?? task.delegationId }
          const settled = exact.delegationId ? hermesDelegationOutcome(exact, outcomes.get(exact.delegationId)) : undefined
          const status = settled ?? (recovered && terminalSubagent(recovered.status) ? recovered.status : current?.status)
          if (status && (isActiveHermesSubagent(status) || terminalSubagent(status))) {
            updates[task.id] = { ...recovered, ...current, status }
            live ||= isActiveHermesSubagent(status)
            return !terminalSubagent(status)
          }
          if (archived && (task.subagentId || recovered?.subagentId || exact.delegationId)) {
            updates[task.id] = { ...recovered, ...current, status: 'awaiting_result' }
            task.subagentId ??= recovered?.subagentId
            task.delegationId ??= exact.delegationId
          }
          return true
        })
        if (Object.keys(updates).length) setLatest(previous => {
          const prior = previous?.scope === liveScope ? previous.updates : {}
          const next = { ...prior }
          for (const [id, update] of Object.entries(updates)) {
            const old = prior[id]
            if (old && terminalSubagent(old.status) && !terminalSubagent(update.status)) continue
            next[id] = { ...old, ...update, result: update.result || old?.result }
          }
          return previous?.scope === liveScope && JSON.stringify(next) === JSON.stringify(prior) ? previous : { scope: liveScope, updates: next }
        })
        // Completion notices can arrive after the child leaves the live roster.
        quietPolls = live ? 0 : Math.min(quietPolls + 1, 4)
      } finally {
        reading = false
        if (isActive() && !document.hidden && waiting.length) {
          const interval = Math.min(60_000, 8_000 * 2 ** Math.max(0, quietPolls - 1))
          timer = setTimeout(poll, interval)
        }
      }
    }
    const visibility = () => { clearTimeout(timer); quietPolls = 0; void poll() }
    document.addEventListener('visibilitychange', visibility)
    visibility()
    return () => {
      disposed = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [accountId, loginVersion, sessionId, tracking, liveScope, liveFromMain, bot.hermesProfileMissing])
  const tasks = merged.map(item => {
    const update = applied?.[item.id]
    if (!update || terminalSubagent(item.status) || tracksLive(item) && !terminalSubagent(update.status)) return item
    return { ...item, ...update, id: item.id, goal: item.goal, result: update.result || item.result }
  })
  const count = tasks.length
  if (!count) return null
  const statuses = tasks.map(item => hermesSubagentStatus(item.status))
  const running = statuses.filter(status => status === 'running').length
  const completed = statuses.filter(status => status === 'completed').length
  const summaryLabels = { running: t('运行'), queued: t('排队'), completed: t('完成'), failed: t('失败'), cancelled: t('取消'), unknown: t('待确认'),
    dispatched: t('已派出'), awaiting_result: t('待结果') }
  const counts = new Map<string, number>()
  for (const item of tasks) {
    const status = item.status === 'dispatched' || item.status === 'awaiting_result' ? item.status : hermesSubagentStatus(item.status)
    const label = summaryLabels[status]
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  const summary = [...counts].map(([label, total]) => label + ' ' + total).join(' · ')
  const SummaryIcon = statuses.includes('failed') ? CircleAlert : running ? LoaderCircle : completed === count ? Check : GitBranch
  return <section data-subagent-progress="header" className="no-drag mx-auto w-fit max-w-[calc(100%_-_1rem)] has-[details[open]]:w-96">
    <details key={`${key}:${loginVersion}`}
      className="group/agents overflow-hidden rounded-xl border border-line bg-surface shadow-float">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 whitespace-nowrap px-3 py-1.5 text-xs text-ink-secondary hover:bg-hover [&::-webkit-details-marker]:hidden">
        <SummaryIcon aria-hidden className={cn('size-3.5 shrink-0',
          running > 0 && 'text-accent-600 motion-safe:animate-spin',
          completed === count && 'text-status-online-ink')} />
        <span>{t('子代理')}</span>
        <span className="tabular-nums">{count}</span>
        <span className="ml-auto min-w-0 whitespace-normal text-right tabular-nums">{summary}</span>
        <ChevronDown aria-hidden className="size-3.5 shrink-0 -rotate-90 group-open/agents:rotate-0" />
      </summary>
      <ul aria-label={t('委派任务')} className="max-h-80 overflow-y-auto overscroll-contain border-t border-line px-3.5 py-3">
        {tasks.map(item => <TaskRow key={item.id} item={item} />)}
      </ul>
    </details>
  </section>
})
