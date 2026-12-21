import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronRight, CircleX, Copy, Loader2 } from 'lucide-react'
import type { HermesToolCallDetail, HermesToolHistoryPage, HermesToolHistoryRow } from '@shared/ipc'
import { hermesActionLabel, isHermesPromptSending } from '@/components/chat/hermesChatPresentation'
import { Dialog } from '@/components/ui/Dialog'
import { getBridge } from '@/lib/bridge'
import { formatClock, formatDayLabel } from '@/lib/format'
import { localizeText, translate, type TFn } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { usePrefsStore } from '@/store/prefsStore'
import type { Bot, ChatMessage } from '@/types'
import { createToolHistoryProjection, groupHermesToolHistory, hermesToolTimeline, hermesToolWindow, mergeToolHistory, toolHistoryRows, type ToolTimelineRow } from './hermesToolHistory'

const EMPTY_MESSAGES: ChatMessage[] = []
const ROW_HEIGHT = 38
const MAX_HEIGHT = 600
type SelectedTool = Extract<ToolTimelineRow, { type: 'tool' }>

function useLocalT(): TFn {
  const [locale, setLocale] = useState(usePrefsStore.getState().locale)
  useEffect(() => {
    setLocale(usePrefsStore.getState().locale)
    return usePrefsStore.subscribe((state) => setLocale(state.locale))
  }, [])
  return useCallback<TFn>((text, vars) => translate(locale, text, vars), [locale])
}

function toolStatus(status: string, running: boolean, t: TFn) {
  return t(running ? '运行中' : status === 'completed' ? '已完成' : status === 'errored' ? '失败' : status === 'unknown' ? '结果未知' : '已结束')
}

function detailCommand(input: string | undefined): string | undefined {
  if (!input) return undefined
  try {
    const args = JSON.parse(input) as { command?: unknown; cmd?: unknown } | null
    const command = args?.command ?? args?.cmd
    return typeof command === 'string' && command.trim() ? command : undefined
  } catch {
    return undefined
  }
}

function SearchableOutput({ text, searchable }: { text: string; searchable: boolean }) {
  const t = useLocalT()
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const mark = useRef<HTMLElement>(null)
  const matches = useMemo(() => {
    const offsets: number[] = []
    if (!query) return offsets
    for (let at = text.indexOf(query); at >= 0; at = text.indexOf(query, at + query.length)) offsets.push(at)
    return offsets
  }, [text, query])
  const current = matches.length ? index % matches.length : 0
  const at = matches[current]
  useLayoutEffect(() => { mark.current?.scrollIntoView({ block: 'nearest' }) }, [current, query, text])
  const jump = (by: number) => { if (matches.length) setIndex((current + by + matches.length) % matches.length) }
  return <>
    {searchable && <div className="mb-1 flex items-center gap-2 text-xs">
      <input type="search" aria-label={t('查找执行结果')} placeholder={t('查找执行结果')} value={query}
        className="min-w-0 flex-1 rounded bg-hover px-2 py-1"
        onChange={e => { setQuery(e.target.value); setIndex(0) }}
        onKeyDown={e => {
          if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
          e.preventDefault()
          jump(e.shiftKey ? -1 : 1)
        }} />
      {query && <><span role="status">{matches.length ? current + 1 : 0}/{matches.length}</span>
        <button aria-label={t('上一个命中')} disabled={!matches.length} onClick={() => jump(-1)}>↑</button>
        <button aria-label={t('下一个命中')} disabled={!matches.length} onClick={() => jump(1)}>↓</button></>}
    </div>}
    <pre className="max-h-52 overflow-auto rounded-xl border-[0.5px] border-ink/10 bg-sunken/70 p-2.5 font-mono text-[12px] whitespace-pre-wrap [overflow-wrap:anywhere] text-ink">
      {at === undefined ? text : <>{text.slice(0, at)}<mark ref={mark}>{text.slice(at, at + query.length)}</mark>{text.slice(at + query.length)}</>}
    </pre>
  </>
}

function ToolDetailDialog({ bot, row, active, onClose }: { bot: Bot; row: SelectedTool; active: boolean; onClose: () => void }) {
  const t = useLocalT()
  const { tool } = row
  const dashboard = Boolean(bot.hermesFace)
  const [detail, setDetail] = useState<HermesToolCallDetail | null>(null)
  const [loading, setLoading] = useState(dashboard)
  const [error, setError] = useState<string>()
  const [retry, setRetry] = useState(0)
  const [copied, setCopied] = useState<string>()
  const [copyError, setCopyError] = useState(false)
  const copyAttempt = useRef(0)
  const { id: botId, activeAccountId: accountId, activeSessionId: sessionId, hermesSessionKey: sessionKey } = bot

  useEffect(() => {
    if (!dashboard) return
    let disposed = false
    const loginVersion = hermesLoginVersion(accountId)
    const isCurrent = () => !disposed && hermesLoginVersion(accountId) === loginVersion
    const read = async () => {
      setLoading(true)
      setError(undefined)
      try {
        const result = await getBridge()?.hermes?.rpc({
          op: 'getSessionToolDetail', accountId, botId, sessionId, sessionKey, toolId: tool.id, historyOffset: tool.historyOffset
        })
        if (!isCurrent()) return
        if (!result?.ok) throw new Error(result?.message || t('无法连接 Hermes 网关'))
        setDetail(result.data as HermesToolCallDetail | null)
      } catch (err) {
        if (isCurrent()) setError(err instanceof Error ? localizeText(err.message) : t('无法读取详情'))
      } finally {
        if (isCurrent()) setLoading(false)
      }
    }
    void read()
    return () => { disposed = true }
  }, [dashboard, accountId, botId, sessionId, sessionKey, tool.id, tool.historyOffset, tool.status, active, retry, t])

  const command = detailCommand(detail?.arguments)
  const rawFields = [
    { id: 'command', label: t('命令'), text: command, searchable: false },
    { id: 'arguments', label: t('输入参数'), text: detail?.arguments, searchable: false },
    { id: 'output', label: t('执行结果'), text: detail?.output, searchable: true }
  ].filter((field): field is { id: string; label: string; text: string; searchable: boolean } => Boolean(field.text))
  const fields = rawFields.length || !tool.summary
    ? rawFields
    : [{ id: 'preview', label: t('预览'), text: tool.summary, searchable: true }]
  const status = toolStatus(tool.status === 'errored' ? tool.status : detail?.status ?? tool.status,
    row.current && active && tool.status === 'running', t)

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }} title={detail?.name || tool.name} description={t('工具调用详情')}>
      <p className="mb-3 text-[12px] text-ink-secondary">{t('{status} · 回复 {day} {time}', { status, day: formatDayLabel(row.at), time: formatClock(row.at) })}</p>
      {loading && <p role="status" className="text-[12px] text-ink-secondary">{t('正在读取调用详情…')}</p>}
      {error && (
        <div className="mb-2 flex items-center justify-between gap-2 text-[12px]">
          <p role="alert" className="text-status-error-ink">{error}</p>
          <button type="button" className="shrink-0 rounded px-1.5 py-1 hover:bg-hover" onClick={() => setRetry(value => value + 1)}>{t('重试')}</button>
        </div>
      )}
      {!loading && !error && fields.length === 0 && <p className="text-[12px] text-ink-secondary">{t('网关未提供这条动作的命令、参数或结果。')}</p>}
      {copyError && <p role="alert" className="mb-2 text-[12px] text-status-error-ink">{t('无法复制到剪贴板')}</p>}
      <div className="space-y-2.5">
        {fields.map(({ id, label, text, searchable }) => (
          <div key={id}>
            <div className="mb-1 flex items-center justify-between text-[12px] font-medium text-ink-secondary">
              <span>{label}</span>
              <button type="button" aria-label={t('复制{label}', { label })} onClick={async () => {
                const attempt = ++copyAttempt.current
                setCopied(undefined)
                setCopyError(false)
                try {
                  await navigator.clipboard.writeText(text)
                  if (attempt === copyAttempt.current) setCopied(id)
                } catch {
                  if (attempt === copyAttempt.current) setCopyError(true)
                }
              }} className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 hover:bg-hover hover:text-ink">
                {copied === id ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
                {copied === id ? t('已复制') : t('复制')}
              </button>
            </div>
            <SearchableOutput text={text} searchable={searchable} />

          </div>
        ))}
      </div>
    </Dialog>
  )
}

export function HermesToolProgress({ bot }: { bot: Bot }) {
  const t = useLocalT()
  const { activeAccountId: accountId, activeSessionId: sessionId } = bot
  const projectHistory = useMemo(createToolHistoryProjection, [])
  const historyRows = useBotStore(state => projectHistory(state.messages[bot.id] ?? EMPTY_MESSAGES))
  const active = useBotStore(state => Boolean(state.typing[bot.id]) && !isHermesPromptSending(state.messages[bot.id]))
  const [archive, setArchive] = useState<HermesToolHistoryRow[]>([])
  const [scrollTop, setScrollTop] = useState(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string>()
  const [selection, setSelection] = useState<SelectedTool>()
  const detailTrigger = useRef<HTMLButtonElement>(null)
  const cursor = useRef<number | undefined>(bot.hermesFace && sessionId && !sessionId.startsWith('draft_') ? 0 : undefined)
  const scrollRef = useRef<HTMLOListElement>(null)
  const mounted = useRef(false)
  const loadingArchive = useRef(false)
  const stickToLatest = useRef(true)
  const anchor = useRef<{ key: string; offset: number } | undefined>(undefined)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const groups = useMemo(() => groupHermesToolHistory(mergeToolHistory(archive, historyRows)), [archive, historyRows])
  const loadedCount = useMemo(() => groups.reduce((n, g) => n + g.tools.length, 0), [groups])
  const timeline = useMemo(() => hermesToolTimeline(groups), [groups])
  const timelineRef = useRef(timeline)
  timelineRef.current = timeline
  const visible = hermesToolWindow(timeline, scrollTop / ROW_HEIGHT)

  useLayoutEffect(() => {
    const view = scrollRef.current
    if (!view) return
    const previous = anchor.current
    anchor.current = undefined
    const index = previous ? timeline.findIndex(row => row.key === previous.key) : -1
    if (previous && index >= 0) view.scrollTop = index * ROW_HEIGHT + previous.offset
    else if (stickToLatest.current) view.scrollTop = view.scrollHeight
    setScrollTop(view.scrollTop)

    const resize = new ResizeObserver(() => {
      if (stickToLatest.current) view.scrollTop = view.scrollHeight
      setScrollTop(view.scrollTop)
    })
    resize.observe(view)
    return () => resize.disconnect()
  }, [timeline])

  const loadOlder = useCallback(async () => {
    const bridge = getBridge()?.hermes
    if (!sessionId || !bridge || cursor.current === undefined || loadingArchive.current) return
    const loginVersion = hermesLoginVersion(accountId)
    const isCurrent = () => mounted.current && hermesLoginVersion(accountId) === loginVersion
    loadingArchive.current = true
    setLoading(true)
    setError(undefined)
    let rows = archive
    try {
      const count = loadedCount
      while (cursor.current !== undefined && isCurrent()) {
        const offset = cursor.current
        const result = await bridge.rpc({ accountId, sessionId, op: 'getSessionToolHistory', offset })
        if (!isCurrent()) return
        if (!result.ok) throw new Error(result.message)
        const batch = result.data as HermesToolHistoryPage
        const merged = mergeToolHistory(batch.rows, rows)
        if (offset > 0 && batch.nextOffset !== undefined && merged.length === rows.length) {
          throw new Error(t('网关未返回新的历史记录'))
        }
        rows = merged
        cursor.current = batch.nextOffset
        const latest = useBotStore.getState().messages[bot.id] ?? EMPTY_MESSAGES
        const total = groupHermesToolHistory(mergeToolHistory(rows, toolHistoryRows(latest)))
          .reduce((sum, group) => sum + group.tools.length, 0)
        if (total > count) break
      }
    } catch (err) {
      if (isCurrent()) setError(err instanceof Error ? localizeText(err.message) : t('无法读取更早的工具调用'))
    } finally {
      loadingArchive.current = false
      if (isCurrent()) {
        if (rows !== archive) {
          const top = scrollRef.current?.scrollTop ?? 0
          const first = timelineRef.current[Math.floor(top / ROW_HEIGHT)]
          if (first) anchor.current = { key: first.key, offset: top % ROW_HEIGHT }
          setArchive(rows)
        }
        setLoading(false)
      }
    }
  }, [accountId, archive, bot.id, sessionId, loadedCount, t])

  useEffect(() => {
    const view = scrollRef.current
    // A short panel has no scrollbar yet. Read enough archived history to make scrolling possible.
    if (view && view.scrollHeight <= view.clientHeight) void loadOlder()
  }, [loadOlder, timeline.length])

  const selected = timeline.find((row): row is SelectedTool => row.type === 'tool' && row.key === selection?.key) ?? selection

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1 px-4 pt-3 pb-3">
      <h2 className="shrink-0 pb-1 text-[13px] font-semibold text-ink">{t('工具调用')}</h2>
      <ol ref={scrollRef} aria-label={t('工具调用记录')} tabIndex={timeline.length ? 0 : -1}
        className="min-h-0 overflow-y-auto overscroll-contain [overflow-anchor:none]"
        style={{ height: Math.min(timeline.length * ROW_HEIGHT, MAX_HEIGHT) }}
        onScroll={event => {
          const view = event.currentTarget
          setScrollTop(view.scrollTop)
          stickToLatest.current = view.scrollHeight - view.clientHeight - view.scrollTop < ROW_HEIGHT
          if (view.scrollTop <= ROW_HEIGHT * 2 && !stickToLatest.current) void loadOlder()
        }}>
        {visible.start > 0 && <li aria-hidden style={{ height: visible.start * ROW_HEIGHT }} />}
        {visible.rows.map(row => {
          if (row.type === 'reply') return (
            <li key={row.key} data-tool-turn style={{ height: ROW_HEIGHT }}
              className="flex items-center gap-2 text-[11px] text-ink-muted">
              <time className="shrink-0 tabular-nums" dateTime={new Date(row.at).toISOString()}>{formatDayLabel(row.at)} {formatClock(row.at)}</time>
              <span aria-hidden className="h-px flex-1 bg-line" />
              {row.current && <span className="text-ink-secondary">{t('本次回复')}</span>}
            </li>
          )
          const { tool } = row
          const running = row.current && active && tool.status === 'running'
          const failed = tool.status === 'errored'
          const status = toolStatus(tool.status, running, t)
          const label = hermesActionLabel(tool)
          const actionText = label === '正在处理' || label === 'Working' ? tool.name : t(label.replace(/^正在/, ''))
          return (
            <li key={row.key} data-tool-history-row data-current-tool={row.current} style={{ height: ROW_HEIGHT }}>
              <button
                type="button"
                onClick={event => {
                  detailTrigger.current = event.currentTarget
                  setSelection(row)
                }}
                aria-haspopup="dialog"
                className="group flex h-full w-full items-center gap-2.5 text-left text-[12.5px] text-ink"
              >
                <span aria-hidden className="grid w-4 shrink-0 place-items-center">
                  {running ? <Loader2 size={13} className="text-ink-secondary motion-safe:animate-spin" /> :
                    failed ? <CircleX size={13} className="text-status-error-ink" /> :
                    <span className="size-1 rounded-full bg-ink-muted/55" />}
                </span>
                <span className="min-w-0 flex-1 truncate">{actionText}</span>
                <span className={failed ? 'shrink-0 text-[11px] text-status-error-ink' : running ? 'shrink-0 text-[11px] text-ink-secondary' : 'sr-only'}>{status}</span>
                <span aria-hidden className="grid size-6 shrink-0 place-items-center rounded-full text-ink-muted/70 group-hover:bg-hover group-hover:text-ink-secondary">
                  <ChevronRight size={12} />
                </span>
              </button>
            </li>
          )
        })}
        {visible.end < timeline.length && <li aria-hidden style={{ height: (timeline.length - visible.end) * ROW_HEIGHT }} />}
      </ol>
      {selected && <ToolDetailDialog key={selected.key} bot={bot} row={selected} active={active} onClose={() => {
        setSelection(undefined)
        requestAnimationFrame(() => detailTrigger.current?.focus({ preventScroll: true }))
      }} />}
      {!timeline.length && !loading && !error && (
        <p className="py-4 text-[13px] text-ink-secondary">
          {active ? t('当前回合正在等待回复') : t('暂无工具调用记录')}
        </p>
      )}
      {loading && <p role="status" className="px-1 text-[11.5px] text-ink-secondary">{t('正在读取更早的调用…')}</p>}
      {error && (
        <div className="flex items-center justify-between gap-2 text-[12px]">
          <span role="alert" className="text-status-error">{error}</span>
          <button type="button" onClick={() => void loadOlder()} className="shrink-0 rounded px-1.5 py-1 hover:bg-hover">{t('重试')}</button>
        </div>
      )}
    </div>
  )
}
