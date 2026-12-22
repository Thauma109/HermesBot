import { memo, useEffect, useMemo, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, ArrowUpDown, Check, ChevronLeft, ChevronRight, Search, Send } from 'lucide-react'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { normalizeTone, type IuiTone } from './iuiTypes'

const TONE_BADGE: Record<IuiTone, string> = {
  neutral: 'bg-sunken text-ink-secondary border-line',
  accent: 'bg-accent-50 text-accent-700 border-accent-200 dark:bg-accent-500/15 dark:text-accent-300 dark:border-accent-500/30',
  positive: 'bg-status-online/12 text-status-online-ink border-status-online/25',
  warning: 'bg-status-attention/14 text-status-attention-ink border-status-attention/30',
  danger: 'bg-status-error/12 text-status-error-ink border-status-error/25'
}

const TONE_DOT: Record<IuiTone, string> = {
  neutral: 'bg-ink-muted',
  accent: 'bg-accent-600',
  positive: 'bg-status-online',
  warning: 'bg-status-attention',
  danger: 'bg-status-error'
}

export function badgeClass(tone: IuiTone): string {
  return TONE_BADGE[tone]
}

interface DiffToken {
  kind: 'same' | 'removed' | 'added'
  text: string
}

const DIFF_TOKEN_RE =
  /\s+|[A-Za-z0-9_]+|[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]|[^\sA-Za-z0-9_\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]+/g

function tokenizeForDiff(text: string): string[] {
  return text.match(DIFF_TOKEN_RE) ?? []
}

function computeWordDiff(before: string, after: string): DiffToken[] {
  const a = tokenizeForDiff(before)
  const b = tokenizeForDiff(after)
  if (a.length * b.length > 40_000) {
    // Fallback to whole-block diff for very long strings to keep UI instant.
    return before === after
      ? [{ kind: 'same', text: before }]
      : [
          { kind: 'removed', text: before },
          { kind: 'added', text: after }
        ]
  }
  const m = a.length
  const n = b.length
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array<number>(n + 1).fill(0))
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? 1 + dp[i + 1]![j + 1]! : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!)
    }
  }
  const tokens: DiffToken[] = []
  let i = 0
  let j = 0
  const push = (kind: DiffToken['kind'], text: string) => {
    if (!text) return
    const prev = tokens[tokens.length - 1]
    if (prev && prev.kind === kind) prev.text += text
    else tokens.push({ kind, text })
  }
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      push('same', a[i]!)
      i++
      j++
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      push('removed', a[i]!)
      i++
    } else {
      push('added', b[j]!)
      j++
    }
  }
  while (i < m) push('removed', a[i++]!)
  while (j < n) push('added', b[j++]!)
  return tokens
}

export const IuiDiff = memo(function IuiDiff({
  title,
  before = '',
  after = '',
  defaultMode = 'inline'
}: {
  title?: string
  before?: string
  after?: string
  defaultMode?: 'inline' | 'original' | 'revised'
}) {
  const t = useT()
  const [mode, setMode] = useState<'inline' | 'original' | 'revised'>(defaultMode)
  const tokens = useMemo(() => computeWordDiff(before, after), [before, after])

  return (
    <div className="rounded-xl border border-line bg-surface p-3 shadow-soft">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <span className="text-[13px] font-semibold text-ink">{title || t('变更对比')}</span>
        <div className="inline-flex rounded-lg bg-sunken p-0.5 text-[11px]">
          {(['inline', 'original', 'revised'] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setMode(m)}
              className={cn(
                'rounded-md px-2 py-0.5 font-medium transition-colors',
                mode === m ? 'bg-surface text-ink shadow-soft' : 'text-ink-muted hover:text-ink'
              )}
            >
              {m === 'inline' ? t('差异') : m === 'original' ? t('原文') : t('修改后')}
            </button>
          ))}
        </div>
      </div>

      {mode === 'inline' && (
        <div className="whitespace-pre-wrap rounded-lg border border-line bg-main/60 px-3 py-2 text-[13px] leading-[1.65] text-ink">
          {tokens.map((tok, idx) =>
            tok.kind === 'same' ? (
              <span key={idx}>{tok.text}</span>
            ) : tok.kind === 'removed' ? (
              <del key={idx} className="rounded bg-status-error/14 px-0.5 text-status-error-ink line-through decoration-status-error/70">
                {tok.text}
              </del>
            ) : (
              <ins key={idx} className="rounded bg-status-online/14 px-0.5 text-status-online-ink no-underline">
                {tok.text}
              </ins>
            )
          )}
        </div>
      )}
      {mode === 'original' && (
        <div className="whitespace-pre-wrap rounded-lg border border-line bg-main/60 px-3 py-2 text-[13px] leading-[1.65] text-ink-secondary">
          {before}
        </div>
      )}
      {mode === 'revised' && (
        <div className="whitespace-pre-wrap rounded-lg border border-line bg-main/60 px-3 py-2 text-[13px] leading-[1.65] text-ink">
          {after}
        </div>
      )}
    </div>
  )
})

export interface IuiTableColumn {
  key: string
  label: string
  align?: 'left' | 'center' | 'right'
}

export const IuiTable = memo(function IuiTable({
  title,
  columns,
  rows,
  sortable = true,
  searchable = false
}: {
  title?: string
  columns?: IuiTableColumn[]
  rows: Record<string, unknown>[]
  sortable?: boolean
  searchable?: boolean
}) {
  const t = useT()
  const [query, setQuery] = useState('')
  const [sortKey, setSortKey] = useState<string | null>(null)
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('asc')

  const safeRows = useMemo(
    () => (Array.isArray(rows) ? rows.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object')) : []),
    [rows]
  )

  const resolvedCols = useMemo<IuiTableColumn[]>(() => {
    if (Array.isArray(columns) && columns.length) {
      return columns.map((c) =>
        typeof c === 'string'
          ? { key: c, label: c }
          : { key: String(c.key ?? c.label ?? ''), label: String(c.label ?? c.key ?? ''), align: c.align }
      )
    }
    const first = safeRows[0]
    if (!first) return []
    return Object.keys(first).map((k) => ({ key: k, label: k }))
  }, [columns, safeRows])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const base = !q
      ? safeRows
      : safeRows.filter((row) =>
          resolvedCols.some((c) => String(row[c.key] ?? '').toLowerCase().includes(q))
        )
    if (!sortKey) return base
    return [...base].sort((a, b) => {
      const av = a[sortKey]
      const bv = b[sortKey]
      const an = typeof av === 'number' ? av : Number(String(av ?? '').replace(/[^0-9.-]/g, ''))
      const bn = typeof bv === 'number' ? bv : Number(String(bv ?? '').replace(/[^0-9.-]/g, ''))
      const numeric = Number.isFinite(an) && Number.isFinite(bn) && String(av ?? '').trim() !== '' && String(bv ?? '').trim() !== ''
      const cmp = numeric ? an - bn : String(av ?? '').localeCompare(String(bv ?? ''))
      return sortDir === 'asc' ? cmp : -cmp
    })
  }, [safeRows, resolvedCols, query, sortKey, sortDir])

  const toggleSort = (key: string) => {
    if (!sortable) return
    if (sortKey !== key) {
      setSortKey(key)
      setSortDir('asc')
    } else if (sortDir === 'asc') {
      setSortDir('desc')
    } else {
      setSortKey(null)
    }
  }

  return (
    <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-soft">
      {title && (
        <div className="border-b border-line px-3 py-2 text-[13px] font-semibold text-ink">
          {title}
        </div>
      )}
      {searchable && (
        <div className="flex items-center gap-2 border-b border-line bg-sunken/35 px-3 py-1.5">
          <Search className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('筛选表格内容…')}
            aria-label={t('筛选表格内容…')}
            className="w-full bg-transparent text-[12.5px] text-ink placeholder:text-ink-muted outline-none"
          />
        </div>
      )}
      <div className="max-w-full overflow-x-auto">
        <table className="w-full border-collapse text-left text-[12.5px]">
          <thead>
            <tr className="border-b border-line bg-sunken/45">
              {resolvedCols.map((col) => {
                const active = sortKey === col.key
                return (
                  <th
                    key={col.key}
                    className={cn(
                      'px-3 py-2 font-semibold text-ink',
                      col.align === 'right' && 'text-right',
                      col.align === 'center' && 'text-center'
                    )}
                  >
                    {sortable ? (
                      <button
                        type="button"
                        onClick={() => toggleSort(col.key)}
                        className={cn(
                          'inline-flex items-center gap-1 hover:text-accent-600',
                          col.align === 'right' && 'flex-row-reverse'
                        )}
                      >
                        <span>{col.label}</span>
                        {active ? (
                          sortDir === 'asc' ? <ArrowUp className="size-3" aria-hidden /> : <ArrowDown className="size-3" aria-hidden />
                        ) : (
                          <ArrowUpDown className="size-3 opacity-40" aria-hidden />
                        )}
                      </button>
                    ) : (
                      col.label
                    )}
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {filtered.length === 0 ? (
              <tr>
                <td colSpan={Math.max(1, resolvedCols.length)} className="px-3 py-4 text-center text-[12px] text-ink-muted">
                  {t('无匹配数据')}
                </td>
              </tr>
            ) : (
              filtered.map((row, ri) => (
                <tr key={ri} className="hover:bg-hover/40">
                  {resolvedCols.map((col) => (
                    <td
                      key={col.key}
                      className={cn(
                        'px-3 py-2 text-ink-secondary tabular-nums',
                        col.align === 'right' && 'text-right',
                        col.align === 'center' && 'text-center'
                      )}
                    >
                      {row[col.key] == null ? '—' : String(row[col.key])}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  )
})

export interface IuiTabItem {
  value: string
  label: string
  content: ReactNode
}

export const IuiTabs = memo(function IuiTabs({
  tabs,
  value,
  defaultValue,
  onChange
}: {
  tabs: IuiTabItem[]
  value?: string
  defaultValue?: string
  onChange?: (val: string) => void
}) {
  const isControlled = value !== undefined && typeof onChange === 'function'
  const [internal, setInternal] = useState(value ?? defaultValue ?? tabs[0]?.value ?? '')
  useEffect(() => {
    if (!isControlled && value !== undefined) setInternal(value)
  }, [isControlled, value])
  const active = isControlled ? value : (tabs.some((tab) => tab.value === internal) ? internal : tabs[0]?.value ?? '')
  const current = tabs.find((tab) => tab.value === active) ?? tabs[0]

  const select = (next: string) => {
    setInternal(next)
    onChange?.(next)
  }

  return (
    <div className="space-y-2.5">
      <div className="inline-flex max-w-full flex-wrap gap-1 rounded-xl bg-sunken p-1" role="tablist">
        {tabs.map((tab) => {
          const selected = tab.value === current?.value
          return (
            <button
              key={tab.value}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => select(tab.value)}
              className={cn(
                'rounded-lg px-2.5 py-1 text-[12px] font-medium transition-colors',
                selected ? 'bg-surface text-ink shadow-soft' : 'text-ink-muted hover:text-ink'
              )}
            >
              {tab.label}
            </button>
          )
        })}
      </div>
      {current && <div role="tabpanel">{current.content}</div>}
    </div>
  )
})

export interface IuiStepItem {
  title: string
  detail?: string
  badge?: string
}

export const IuiSteps = memo(function IuiSteps({
  items,
  active,
  defaultActive,
  onChange
}: {
  items: IuiStepItem[]
  active?: number
  defaultActive?: number
  onChange?: (index: number) => void
}) {
  const t = useT()
  const isControlled = active !== undefined && typeof onChange === 'function'
  const initialIndex = active !== undefined ? Number(active) || 0 : (defaultActive !== undefined ? Number(defaultActive) || 0 : 0)
  const [internal, setInternal] = useState(initialIndex)
  useEffect(() => {
    if (!isControlled && active !== undefined) {
      setInternal(Number(active) || 0)
    }
  }, [isControlled, active])
  const safeItems = Array.isArray(items) ? items : []
  const rawIdx = isControlled ? Number(active) || 0 : internal
  const idx = Math.max(0, Math.min(safeItems.length - 1, rawIdx))
  const current = safeItems[idx]

  const go = (next: number) => {
    const clamped = Math.max(0, Math.min(safeItems.length - 1, next))
    setInternal(clamped)
    onChange?.(clamped)
  }

  if (!safeItems.length) return null

  return (
    <div className="rounded-xl border border-line bg-surface p-3 shadow-soft">
      <div className="mb-2.5 flex flex-wrap items-center gap-2">
        {safeItems.map((item, i) => {
          const isCurrent = i === idx
          const isDone = i < idx
          return (
            <button
              key={i}
              type="button"
              onClick={() => go(i)}
              className={cn(
                'box-border inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-[11.5px] leading-none font-medium transition-colors',
                isCurrent
                  ? 'border-accent-500/40 bg-accent-50 text-accent-700 dark:bg-accent-500/15 dark:text-accent-300'
                  : isDone
                    ? 'border-line bg-sunken/50 text-ink'
                    : 'border-line bg-surface text-ink-muted hover:bg-hover hover:text-ink'
              )}
            >
              <span
                className={cn(
                  'inline-flex size-4 shrink-0 items-center justify-center rounded-full text-[10px] leading-none font-medium tabular-nums',
                  isCurrent
                    ? 'bg-accent-600 text-white'
                    : isDone
                      ? 'bg-status-online text-white'
                      : 'bg-sunken text-ink-secondary'
                )}
              >
                {isDone ? <Check className="size-2.5" aria-hidden /> : i + 1}
              </span>
              <span className="max-w-[140px] truncate leading-none">{item.title}</span>
            </button>
          )
        })}
      </div>

      {current && (
        <div className="rounded-lg border border-line bg-main/60 px-3 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <p className="text-[13.5px] font-semibold text-ink">
              {idx + 1}. {current.title}
            </p>
            {current.badge && (
              <span className="rounded-full border border-line bg-sunken px-2 py-0.5 text-[11px] font-medium text-ink-secondary">
                {current.badge}
              </span>
            )}
          </div>
          {current.detail && (
            <p className="mt-1 whitespace-pre-wrap text-[12.5px] leading-[1.55] text-ink-secondary">
              {current.detail}
            </p>
          )}
        </div>
      )}

      {safeItems.length > 1 && (
        <div className="mt-2.5 flex items-center justify-between text-[11.5px] text-ink-muted">
          <span className="tabular-nums">
            {idx + 1} / {safeItems.length}
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={idx <= 0}
              onClick={() => go(idx - 1)}
              className="inline-flex items-center gap-0.5 rounded-lg border border-line bg-surface px-2 py-1 text-[11.5px] font-medium text-ink hover:bg-hover disabled:opacity-40"
            >
              <ChevronLeft className="size-3.5" aria-hidden />
              {t('上一步')}
            </button>
            <button
              type="button"
              disabled={idx >= safeItems.length - 1}
              onClick={() => go(idx + 1)}
              className="inline-flex items-center gap-0.5 rounded-lg border border-line bg-surface px-2 py-1 text-[11.5px] font-medium text-ink hover:bg-hover disabled:opacity-40"
            >
              {t('下一步')}
              <ChevronRight className="size-3.5" aria-hidden />
            </button>
          </div>
        </div>
      )}
    </div>
  )
})

export interface IuiTimelineItem {
  time?: string
  title: string
  detail?: string
  tone?: IuiTone
}

export const IuiTimeline = memo(function IuiTimeline({ items }: { items: IuiTimelineItem[] }) {
  const safeItems = Array.isArray(items) ? items : []
  if (!safeItems.length) return null
  return (
    <ol className="space-y-2.5 rounded-xl border border-line bg-surface p-3 shadow-soft">
      {safeItems.map((item, idx) => {
        const tone = normalizeTone(item.tone, 'accent')
        return (
          <li key={idx} className="relative flex gap-3 pl-1">
            <div className="flex flex-col items-center pt-1.5">
              <span className={cn('size-2.5 shrink-0 rounded-full', TONE_DOT[tone])} aria-hidden />
              {idx < safeItems.length - 1 && <span className="mt-1 w-px flex-1 bg-line" aria-hidden />}
            </div>
            <div className="min-w-0 flex-1 pb-1">
              <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                {item.time && <span className="font-mono text-[11px] text-ink-muted tabular-nums">{item.time}</span>}
                <span className="text-[13px] font-medium text-ink">{item.title}</span>
              </div>
              {item.detail && <p className="mt-0.5 text-[12px] leading-[1.5] text-ink-secondary">{item.detail}</p>}
            </div>
          </li>
        )
      })}
    </ol>
  )
})

export const IuiSlider = memo(function IuiSlider({
  label,
  value,
  min = 0,
  max = 100,
  step = 1,
  unit = '',
  onChange
}: {
  label?: string
  value: number
  min?: number
  max?: number
  step?: number
  unit?: string
  onChange?: (val: number) => void
}) {
  const initialVal = Number.isFinite(Number(value)) ? Number(value) : min
  const [uncontrolled, setUncontrolled] = useState(initialVal)
  const numVal = onChange ? initialVal : uncontrolled
  const handleChange = (next: number) => {
    if (!onChange) setUncontrolled(next)
    onChange?.(next)
  }
  return (
    <label className="block space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-[12.5px]">
        {label && <span className="font-medium text-ink">{label}</span>}
        <span className="ml-auto rounded-md bg-sunken px-1.5 py-0.5 font-mono text-[12px] font-medium text-ink tabular-nums">
          {numVal}
          {unit ? ` ${unit}` : ''}
        </span>
      </div>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={numVal}
        onChange={(e) => handleChange(Number(e.target.value))}
        className="h-1.5 w-full cursor-pointer accent-accent-600"
      />
    </label>
  )
})

export const IuiToggle = memo(function IuiToggle({
  label,
  checked,
  onChange
}: {
  label?: string
  checked: boolean
  onChange?: (val: boolean) => void
}) {
  const [uncontrolled, setUncontrolled] = useState(Boolean(checked))
  const current = onChange ? Boolean(checked) : uncontrolled
  const handleToggle = () => {
    const next = !current
    if (!onChange) setUncontrolled(next)
    onChange?.(next)
  }
  return (
    <button
      type="button"
      role="switch"
      aria-checked={current}
      onClick={handleToggle}
      className="inline-flex items-center gap-2 rounded-lg py-0.5 text-left text-[12.5px] font-medium text-ink"
    >
      <span
        className={cn(
          'relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors',
          current ? 'bg-accent-600' : 'bg-control'
        )}
      >
        <span
          className={cn(
            'inline-block size-4 rounded-full bg-white shadow-soft transition-transform',
            current ? 'translate-x-4.5' : 'translate-x-0.5'
          )}
        />
      </span>
      {label && <span>{label}</span>}
    </button>
  )
})

export interface IuiOption {
  value: string
  label: string
}

function normalizeOptions(raw: unknown): IuiOption[] {
  if (!Array.isArray(raw)) return []
  return raw.map((item) =>
    typeof item === 'string' || typeof item === 'number'
      ? { value: String(item), label: String(item) }
      : {
          value: String((item as { value?: unknown; label?: unknown })?.value ?? (item as { label?: unknown })?.label ?? ''),
          label: String((item as { label?: unknown; value?: unknown })?.label ?? (item as { value?: unknown })?.value ?? '')
        }
  )
}

export const IuiSegmented = memo(function IuiSegmented({
  options,
  value,
  onChange
}: {
  options: unknown
  value?: string
  onChange?: (val: string) => void
}) {
  const opts = useMemo(() => normalizeOptions(options), [options])
  const [uncontrolled, setUncontrolled] = useState(() => String(value ?? opts[0]?.value ?? ''))
  if (!opts.length) return null
  const current = onChange ? String(value ?? '') : uncontrolled
  return (
    <div className="inline-flex max-w-full flex-wrap gap-0.5 rounded-lg bg-sunken p-0.5">
      {opts.map((opt) => {
        const active = current === opt.value
        return (
          <button
            key={opt.value}
            type="button"
            onClick={() => {
              if (!onChange) setUncontrolled(opt.value)
              onChange?.(opt.value)
            }}
            className={cn(
              'rounded-md px-2.5 py-1 text-[12px] font-medium transition-colors',
              active ? 'bg-surface text-ink shadow-soft' : 'text-ink-muted hover:text-ink'
            )}
          >
            {opt.label}
          </button>
        )
      })}
    </div>
  )
})

export const IuiNumberInput = memo(function IuiNumberInput({
  label,
  value,
  min,
  max,
  step = 1,
  unit = '',
  onChange
}: {
  label?: string
  value: number
  min?: number
  max?: number
  step?: number
  unit?: string
  onChange?: (val: number) => void
}) {
  const clamp = (n: number) => {
    let out = n
    if (min !== undefined && Number.isFinite(min)) out = Math.max(min, out)
    if (max !== undefined && Number.isFinite(max)) out = Math.min(max, out)
    return out
  }
  const initialVal = Number.isFinite(Number(value)) ? Number(value) : 0
  const [uncontrolled, setUncontrolled] = useState(initialVal)
  const numVal = onChange ? initialVal : uncontrolled
  const [draft, setDraft] = useState(() => String(numVal))

  useEffect(() => {
    setDraft(String(numVal))
  }, [numVal])

  const commit = (next: number) => {
    const clamped = clamp(next)
    setDraft(String(clamped))
    if (!onChange) setUncontrolled(clamped)
    onChange?.(clamped)
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      {label && <span className="text-[12.5px] font-medium text-ink">{label}</span>}
      <div className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface px-1 py-0.5">
        <button
          type="button"
          onClick={() => commit(numVal - step)}
          className="grid size-6 place-items-center rounded-md text-ink-secondary hover:bg-hover hover:text-ink"
          aria-label="-"
        >
          −
        </button>
        <input
          type="text"
          inputMode="decimal"
          value={draft}
          onChange={(e) => {
            const raw = e.target.value
            setDraft(raw)
            const trimmed = raw.trim()
            if (!trimmed || trimmed === '-' || trimmed === '.' || trimmed === '-.') return
            const parsed = Number(trimmed)
            if (Number.isFinite(parsed)) {
              const clamped = clamp(parsed)
              if (!onChange) setUncontrolled(clamped)
              onChange?.(clamped)
            }
          }}
          onBlur={() => {
            const parsed = Number(draft.trim())
            if (draft.trim() !== '' && Number.isFinite(parsed)) commit(parsed)
            else setDraft(String(numVal))
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              const parsed = Number(draft.trim())
              if (draft.trim() !== '' && Number.isFinite(parsed)) commit(parsed)
              else setDraft(String(numVal))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              commit(numVal + step)
            } else if (e.key === 'ArrowDown') {
              e.preventDefault()
              commit(numVal - step)
            }
          }}
          className="w-16 bg-transparent text-center font-mono text-[12.5px] font-medium text-ink tabular-nums outline-none"
        />
        {unit && <span className="pr-1 text-[11.5px] text-ink-muted">{unit}</span>}
        <button
          type="button"
          onClick={() => commit(numVal + step)}
          className="grid size-6 place-items-center rounded-md text-ink-secondary hover:bg-hover hover:text-ink"
          aria-label="+"
        >
          +
        </button>
      </div>
    </div>
  )
})

export const IuiSelect = memo(function IuiSelect({
  label,
  options,
  value,
  onChange
}: {
  label?: string
  options: unknown
  value?: string
  onChange?: (val: string) => void
}) {
  const opts = useMemo(() => normalizeOptions(options), [options])
  const [uncontrolled, setUncontrolled] = useState(() => String(value ?? opts[0]?.value ?? ''))
  const current = onChange ? String(value ?? opts[0]?.value ?? '') : uncontrolled
  return (
    <label className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]">
      {label && <span className="font-medium text-ink">{label}</span>}
      <select
        value={current}
        onChange={(e) => {
          if (!onChange) setUncontrolled(e.target.value)
          onChange?.(e.target.value)
        }}
        className="rounded-lg border border-line bg-surface px-2.5 py-1 text-[12.5px] text-ink outline-none focus:border-accent-600"
      >
        {opts.map((opt) => (
          <option key={opt.value} value={opt.value}>
            {opt.label}
          </option>
        ))}
      </select>
    </label>
  )
})

export const IuiTextInput = memo(function IuiTextInput({
  label,
  value = '',
  placeholder,
  onChange
}: {
  label?: string
  value?: string
  placeholder?: string
  onChange?: (val: string) => void
}) {
  const [uncontrolled, setUncontrolled] = useState(value)
  const current = onChange ? value : uncontrolled
  return (
    <label className="block space-y-1 text-[12.5px]">
      {label && <span className="font-medium text-ink">{label}</span>}
      <input
        type="text"
        value={current}
        placeholder={placeholder}
        onChange={(e) => {
          if (!onChange) setUncontrolled(e.target.value)
          onChange?.(e.target.value)
        }}
        className="w-full rounded-lg border border-line bg-surface px-2.5 py-1.5 text-[12.5px] text-ink placeholder:text-ink-muted outline-none focus:border-accent-600"
      />
    </label>
  )
})

export const IuiActionPrompt = memo(function IuiActionPrompt({
  label,
  prompt,
  variant = 'secondary',
  onSendPrompt
}: {
  label: string
  prompt?: string
  variant?: 'primary' | 'secondary' | 'ghost'
  onSendPrompt?: (prompt: string) => void
}) {
  const text = (prompt || label || '').trim()
  return (
    <button
      type="button"
      title={text || undefined}
      disabled={!text || !onSendPrompt}
      onClick={() => text && onSendPrompt?.(text)}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[12px] font-medium transition-colors disabled:opacity-45',
        variant === 'primary'
          ? 'bg-accent-600 text-white hover:bg-accent-700'
          : variant === 'ghost'
            ? 'text-accent-600 hover:bg-hover'
            : 'border border-line bg-surface text-ink hover:bg-hover'
      )}
    >
      <Send className="size-3" aria-hidden />
      <span>{label || text}</span>
    </button>
  )
})
