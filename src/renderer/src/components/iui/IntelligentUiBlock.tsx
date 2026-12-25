import { Component, Fragment, memo, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Check, Code2, Copy } from 'lucide-react'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { useClipboardFeedback } from '@/hooks/useClipboardFeedback'
import { IuiChart, type IuiChartSeries } from './iuiChart'
import { evalIuiExpression } from './iuiEval'
import { parseIuiDocument } from './iuiParser'
import { isIuiJsxMarker, normalizeTone, type IuiNode, type IuiPropValue, type IuiTone } from './iuiTypes'
import {
  badgeClass,
  IuiActionPrompt,
  IuiDiff,
  IuiNumberInput,
  IuiSegmented,
  IuiSelect,
  IuiSlider,
  IuiSteps,
  IuiTable,
  IuiTabs,
  IuiTextInput,
  IuiTimeline,
  IuiToggle,
  type IuiStepItem,
  type IuiTabItem,
  type IuiTableColumn,
  type IuiTimelineItem
} from './iuiWidgets'

const BLOCKED_SCOPE_KEYS = new Set([
  '__proto__',
  'prototype',
  'constructor',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__'
])

const GAP_CLASS: Record<string, string> = {
  none: 'gap-0',
  xs: 'gap-1',
  sm: 'gap-2',
  md: 'gap-3',
  lg: 'gap-4'
}

const CALLOUT_TONE: Record<IuiTone, string> = {
  neutral: 'border-line bg-sunken/45 text-ink',
  accent: 'border-accent-500/25 bg-accent-50/70 text-ink dark:bg-accent-500/12',
  positive: 'border-status-online/30 bg-status-online/10 text-ink',
  warning: 'border-status-attention/35 bg-status-attention/12 text-ink',
  danger: 'border-status-error/30 bg-status-error/10 text-ink'
}

const PROGRESS_TONE: Record<IuiTone, string> = {
  neutral: 'bg-ink-secondary',
  accent: 'bg-accent-600',
  positive: 'bg-status-online',
  warning: 'bg-status-attention',
  danger: 'bg-status-error'
}

const TEXT_TONE: Record<string, string> = {
  default: 'text-ink',
  neutral: 'text-ink',
  muted: 'text-ink-muted',
  secondary: 'text-ink-secondary',
  accent: 'text-accent-600 dark:text-accent-400',
  positive: 'text-status-online-ink',
  warning: 'text-status-attention-ink',
  danger: 'text-status-error-ink'
}

const CARD_TONE: Record<IuiTone, string> = {
  neutral: 'border-line bg-surface',
  accent: 'border-accent-500/30 bg-surface',
  positive: 'border-status-online/30 bg-surface',
  warning: 'border-status-attention/35 bg-surface',
  danger: 'border-status-error/30 bg-surface'
}

function evalProp(prop: IuiPropValue | undefined, scope: Record<string, unknown>): unknown {
  if (!prop) return undefined
  return prop.kind === 'literal' ? prop.value : evalIuiExpression(prop.expr, scope)
}

function evalProps(props: Record<string, IuiPropValue>, scope: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, val] of Object.entries(props)) {
    out[key] = evalProp(val, scope)
  }
  return out
}

function strProp(val: unknown): string | undefined {
  if (val === undefined || val === null) return undefined
  return String(val)
}

function numProp(val: unknown, fallback?: number): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val === 'string' && val.trim()) {
    const n = Number(val)
    if (Number.isFinite(n)) return n
  }
  return fallback
}

function renderEvaluatedValue(
  value: unknown,
  key: string,
  renderNode: (node: IuiNode, scope: Record<string, unknown>, key: string) => ReactNode
): ReactNode {
  if (value === null || value === undefined || typeof value === 'boolean') return null
  if (isIuiJsxMarker(value)) return renderNode(value.node, value.scope, key)
  if (Array.isArray(value)) {
    return value.map((item, idx) => (
      <Fragment key={`${key}-${idx}`}>{renderEvaluatedValue(item, `${key}-${idx}`, renderNode)}</Fragment>
    ))
  }
  if (typeof value === 'string' || typeof value === 'number') return String(value)
  return null
}

function renderIuiNode(
  node: IuiNode,
  scope: Record<string, unknown>,
  key: string,
  onSendPrompt?: (prompt: string) => void
): ReactNode {
  if (node.kind === 'text') return node.value
  if (node.kind === 'expr') {
    const val = evalIuiExpression(node.expr, scope)
    return renderEvaluatedValue(val, key, (n, s, k) => renderIuiNode(n, s, k, onSendPrompt))
  }

  const tag = node.tag
  const tagLower = tag.toLowerCase()
  const props = evalProps(node.props, scope)
  const renderChildren = () =>
    node.children.map((child, idx) => (
      <Fragment key={`${key}-${idx}`}>{renderIuiNode(child, scope, `${key}-${idx}`, onSendPrompt)}</Fragment>
    ))

  if (tag === 'Fragment' || tagLower === 'ui') {
    return <div className="space-y-2.5">{renderChildren()}</div>
  }

  switch (tagLower) {
    case 'stack':
    case 'box':
    case 'row':
    case 'hstack':
    case 'col':
    case 'column':
    case 'vstack': {
      const horizontal =
        tagLower === 'row' ||
        tagLower === 'hstack' ||
        props.direction === 'horizontal' ||
        props.direction === 'row'
      const gap = GAP_CLASS[String(props.gap ?? 'sm')] ?? 'gap-2.5'
      const alignMap: Record<string, string> = {
        start: 'items-start',
        center: 'items-center',
        end: 'items-end',
        stretch: 'items-stretch'
      }
      const justifyMap: Record<string, string> = {
        start: 'justify-start',
        center: 'justify-center',
        end: 'justify-end',
        between: 'justify-between'
      }
      return (
        <div
          className={cn(
            'flex min-w-0',
            horizontal ? 'flex-row' : 'flex-col',
            horizontal && props.wrap !== false && 'flex-wrap',
            gap,
            alignMap[String(props.align ?? '')] ?? (horizontal ? 'items-center' : 'items-stretch'),
            justifyMap[String(props.justify ?? '')]
          )}
        >
          {renderChildren()}
        </div>
      )
    }

    case 'grid': {
      const cols = Math.max(1, Math.min(4, Math.round(numProp(props.cols, 2) ?? 2)))
      const gap = GAP_CLASS[String(props.gap ?? 'sm')] ?? 'gap-2.5'
      const colClass =
        cols === 1
          ? 'grid-cols-1'
          : cols === 2
            ? 'grid-cols-1 sm:grid-cols-2'
            : cols === 3
              ? 'grid-cols-1 sm:grid-cols-3'
              : 'grid-cols-2 sm:grid-cols-4'
      return <div className={cn('grid min-w-0', colClass, gap)}>{renderChildren()}</div>
    }

    case 'card': {
      const tone = normalizeTone(props.tone, 'neutral')
      const title = strProp(props.title)
      const subtitle = strProp(props.subtitle)
      const badge = strProp(props.badge)
      const footer = strProp(props.footer)
      return (
        <section className={cn('min-w-0 rounded-xl border p-3.5 shadow-soft', CARD_TONE[tone])}>
          {(title || subtitle || badge) && (
            <header className="mb-2.5 flex items-start justify-between gap-2">
              <div className="min-w-0">
                {title && <h3 className="text-[14px] leading-5 font-semibold text-ink">{title}</h3>}
                {subtitle && <p className="mt-0.5 text-[12px] leading-4 text-ink-secondary">{subtitle}</p>}
              </div>
              {badge && (
                <span className={cn('shrink-0 rounded-full border px-2 py-0.5 text-[11px] font-medium', badgeClass(tone))}>
                  {badge}
                </span>
              )}
            </header>
          )}
          <div className="space-y-2.5">{renderChildren()}</div>
          {footer && <footer className="mt-2.5 border-t border-line pt-2 text-[11.5px] text-ink-muted">{footer}</footer>}
        </section>
      )
    }

    case 'section': {
      const title = strProp(props.title)
      const subtitle = strProp(props.subtitle)
      return (
        <section className="min-w-0 space-y-2">
          {(title || subtitle) && (
            <div>
              {title && <h4 className="text-[13px] font-semibold text-ink">{title}</h4>}
              {subtitle && <p className="text-[11.5px] text-ink-muted">{subtitle}</p>}
            </div>
          )}
          <div className="space-y-2">{renderChildren()}</div>
        </section>
      )
    }

    case 'tabs': {
      const tabItems: IuiTabItem[] = []
      node.children.forEach((child, idx) => {
        if (child.kind !== 'element' || child.tag.toLowerCase() !== 'tab') return
        const cProps = evalProps(child.props, scope)
        const value = strProp(cProps.value) ?? strProp(cProps.label) ?? `tab-${idx}`
        const label = strProp(cProps.label) ?? value
        tabItems.push({
          value,
          label,
          content: (
            <div className="space-y-2">
              {child.children.map((grand, gi) => (
                <Fragment key={`${key}-t${idx}-${gi}`}>
                  {renderIuiNode(grand, scope, `${key}-t${idx}-${gi}`, onSendPrompt)}
                </Fragment>
              ))}
            </div>
          )
        })
      })
      if (!tabItems.length) return <div className="space-y-2">{renderChildren()}</div>
      return (
        <IuiTabs
          tabs={tabItems}
          value={strProp(props.value)}
          defaultValue={strProp(props.defaultValue)}
          onChange={typeof props.onChange === 'function' ? (v) => (props.onChange as (v: string) => void)(v) : undefined}
        />
      )
    }

    case 'divider':
      return <hr className="my-1 border-t border-line" />

    case 'heading': {
      const level = Math.max(1, Math.min(4, Math.round(numProp(props.level, 3) ?? 3)))
      const cls =
        level === 1
          ? 'text-[16px] leading-6 font-semibold text-ink'
          : level === 2
            ? 'text-[14.5px] leading-5 font-semibold text-ink'
            : level === 3
              ? 'text-[13.5px] leading-5 font-semibold text-ink'
              : 'text-[12.5px] leading-4 font-semibold text-ink-secondary'
      return <div className={cls}>{renderChildren()}</div>
    }

    case 'text':
    case 'p':
    case 'span': {
      const sizeMap: Record<string, string> = {
        xs: 'text-[11.5px] leading-4',
        sm: 'text-[12.5px] leading-[18px]',
        md: 'text-[13.5px] leading-5',
        lg: 'text-[15px] leading-6'
      }
      const weightMap: Record<string, string> = {
        normal: 'font-normal',
        medium: 'font-medium',
        semibold: 'font-semibold',
        bold: 'font-bold'
      }
      return (
        <p
          className={cn(
            'm-0 whitespace-pre-wrap',
            sizeMap[String(props.size ?? 'sm')] ?? 'text-[13px] leading-[19px]',
            weightMap[String(props.weight ?? 'normal')] ?? 'font-normal',
            TEXT_TONE[String(props.tone ?? 'default')] ?? 'text-ink',
            Boolean(props.mono) && 'font-mono tabular-nums'
          )}
        >
          {renderChildren()}
        </p>
      )
    }

    case 'badge':
    case 'tag':
    case 'chip':
    case 'pill': {
      const tone = normalizeTone(props.tone, 'neutral')
      return (
        <span className={cn('inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium', badgeClass(tone))}>
          {strProp(props.label) ?? renderChildren()}
        </span>
      )
    }

    case 'metric':
    case 'stat':
    case 'kpi': {
      const tone = normalizeTone(props.tone, 'neutral')
      const label = strProp(props.label)
      const value = strProp(props.value)
      const delta = strProp(props.delta)
      const hint = strProp(props.hint)
      return (
        <div className="min-w-0 rounded-xl border border-line bg-main/65 px-3 py-2.5">
          {label && <p className="truncate text-[11.5px] font-medium text-ink-muted">{label}</p>}
          <div className="mt-0.5 flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className="text-[18px] leading-6 font-semibold tracking-tight text-ink tabular-nums">
              {value ?? renderChildren()}
            </span>
            {delta && (
              <span className={cn('rounded-full border px-1.5 py-0.25 text-[10.5px] font-medium tabular-nums', badgeClass(tone))}>
                {delta}
              </span>
            )}
          </div>
          {hint && <p className="mt-1 text-[11px] text-ink-muted">{hint}</p>}
        </div>
      )
    }

    case 'keyvalue': {
      const items = Array.isArray(props.items)
        ? props.items.filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
        : []
      if (!items.length && props.label !== undefined) {
        items.push({ label: props.label, value: props.value, tone: props.tone })
      }
      return (
        <dl className="divide-y divide-line rounded-xl border border-line bg-main/50 px-3">
          {items.map((item, idx) => {
            const tone = normalizeTone(item.tone, 'neutral')
            return (
              <div key={idx} className="flex items-baseline justify-between gap-3 py-2 text-[12.5px]">
                <dt className="text-ink-muted">{String(item.label ?? '')}</dt>
                <dd className={cn('text-right font-medium tabular-nums', tone === 'neutral' ? 'text-ink' : TEXT_TONE[tone])}>
                  {item.value == null ? '—' : String(item.value)}
                </dd>
              </div>
            )
          })}
        </dl>
      )
    }

    case 'callout':
    case 'alert':
    case 'note':
    case 'tip':
    case 'banner': {
      const tone = normalizeTone(props.tone, 'accent')
      const title = strProp(props.title)
      return (
        <div className={cn('rounded-xl border px-3 py-2.5 text-[12.5px] leading-[1.55]', CALLOUT_TONE[tone])}>
          {title && <p className="mb-0.5 font-semibold text-ink">{title}</p>}
          <div className="text-ink-secondary">{renderChildren()}</div>
        </div>
      )
    }

    case 'progress':
    case 'progressbar':
    case 'bar': {
      const max = Math.max(0.0001, numProp(props.max, 100) ?? 100)
      const val = Math.max(0, Math.min(max, numProp(props.value, 0) ?? 0))
      const pct = Math.round((val / max) * 100)
      const tone = normalizeTone(props.tone, 'accent')
      const label = strProp(props.label)
      const showValue = props.showValue !== false
      return (
        <div className="space-y-1">
          {(label || showValue) && (
            <div className="flex items-center justify-between gap-2 text-[12px]">
              <span className="font-medium text-ink">{label ?? ''}</span>
              {showValue && <span className="font-mono text-ink-secondary tabular-nums">{pct}%</span>}
            </div>
          )}
          <div className="h-2 w-full overflow-hidden rounded-full bg-sunken">
            <div
              className={cn('h-full rounded-full transition-[width] duration-200', PROGRESS_TONE[tone])}
              style={{ width: `${pct}%` }}
            />
          </div>
        </div>
      )
    }

    case 'diff':
      return (
        <IuiDiff
          title={strProp(props.title)}
          before={strProp(props.before) ?? ''}
          after={strProp(props.after) ?? ''}
        />
      )

    case 'table':
      return (
        <IuiTable
          title={strProp(props.title)}
          columns={props.columns as IuiTableColumn[] | undefined}
          rows={(Array.isArray(props.rows) ? props.rows : []) as Record<string, unknown>[]}
          sortable={props.sortable !== false}
          searchable={Boolean(props.searchable)}
        />
      )

    case 'steps': {
      const items = Array.isArray(props.items)
        ? (props.items as IuiStepItem[])
        : node.children
            .filter((c): c is Extract<IuiNode, { kind: 'element' }> => c.kind === 'element' && c.tag.toLowerCase() === 'step')
            .map((c) => {
              const cp = evalProps(c.props, scope)
              return {
                title: strProp(cp.title) ?? '',
                detail: strProp(cp.detail) ?? c.children.map((ch) => (ch.kind === 'text' ? ch.value : '')).join('').trim(),
                badge: strProp(cp.badge)
              }
            })
      return (
        <IuiSteps
          items={items}
          active={numProp(props.active)}
          defaultActive={numProp(props.defaultActive)}
          onChange={typeof props.onChange === 'function' ? (i) => (props.onChange as (i: number) => void)(i) : undefined}
        />
      )
    }

    case 'timeline':
      return <IuiTimeline items={(Array.isArray(props.items) ? props.items : []) as IuiTimelineItem[]} />

    case 'chart': {
      const rawType = String(props.type ?? 'line').toLowerCase()
      const chartType = rawType === 'bar' || rawType === 'area' ? rawType : 'line'
      return (
        <IuiChart
          type={chartType}
          title={strProp(props.title)}
          prefix={strProp(props.prefix)}
          unit={strProp(props.unit)}
          data={(Array.isArray(props.data) ? props.data : []) as Record<string, unknown>[]}
          xKey={strProp(props.xKey)}
          yKey={strProp(props.yKey)}
          series={Array.isArray(props.series) ? (props.series as Array<IuiChartSeries | string>) : undefined}
          height={numProp(props.height, 200)}
        />
      )
    }

    case 'button': {
      const variant = String(props.variant ?? 'secondary').toLowerCase()
      const size = String(props.size ?? 'sm').toLowerCase()
      const onClick = typeof props.onClick === 'function' ? (props.onClick as () => void) : undefined
      return (
        <button
          type="button"
          disabled={Boolean(props.disabled)}
          onClick={() => onClick?.()}
          className={cn(
            'inline-flex items-center justify-center gap-1.5 rounded-lg font-medium transition-colors disabled:opacity-45',
            size === 'md' ? 'px-3 py-1.5 text-[13px]' : 'px-2.5 py-1 text-[12px]',
            variant === 'primary'
              ? 'bg-accent-600 text-white hover:bg-accent-700'
              : variant === 'ghost'
                ? 'text-ink-secondary hover:bg-hover hover:text-ink'
                : 'border border-line bg-surface text-ink hover:bg-hover'
          )}
        >
          {strProp(props.label) ?? renderChildren()}
        </button>
      )
    }

    case 'slider':
      return (
        <IuiSlider
          label={strProp(props.label)}
          value={numProp(props.value, numProp(props.min, 0) ?? 0) ?? 0}
          min={numProp(props.min, 0)}
          max={numProp(props.max, 100)}
          step={numProp(props.step, 1)}
          unit={strProp(props.unit)}
          onChange={typeof props.onChange === 'function' ? (v) => (props.onChange as (v: number) => void)(v) : undefined}
        />
      )

    case 'toggle':
    case 'switch':
    case 'checkbox':
      return (
        <IuiToggle
          label={strProp(props.label)}
          checked={Boolean(props.checked ?? props.value)}
          onChange={typeof props.onChange === 'function' ? (v) => (props.onChange as (v: boolean) => void)(v) : undefined}
        />
      )

    case 'segmented':
    case 'segmentedcontrol':
      return (
        <IuiSegmented
          options={props.options}
          value={strProp(props.value)}
          onChange={typeof props.onChange === 'function' ? (v) => (props.onChange as (v: string) => void)(v) : undefined}
        />
      )

    case 'numberinput':
      return (
        <IuiNumberInput
          label={strProp(props.label)}
          value={numProp(props.value, 0) ?? 0}
          min={numProp(props.min)}
          max={numProp(props.max)}
          step={numProp(props.step, 1)}
          unit={strProp(props.unit)}
          onChange={typeof props.onChange === 'function' ? (v) => (props.onChange as (v: number) => void)(v) : undefined}
        />
      )

    case 'select':
      return (
        <IuiSelect
          label={strProp(props.label)}
          options={props.options}
          value={strProp(props.value)}
          onChange={typeof props.onChange === 'function' ? (v) => (props.onChange as (v: string) => void)(v) : undefined}
        />
      )

    case 'textinput':
    case 'input':
      return (
        <IuiTextInput
          label={strProp(props.label)}
          value={strProp(props.value) ?? ''}
          placeholder={strProp(props.placeholder)}
          onChange={typeof props.onChange === 'function' ? (v) => (props.onChange as (v: string) => void)(v) : undefined}
        />
      )

    case 'actionprompt': {
      const variant = props.variant === 'primary' || props.variant === 'ghost' ? props.variant : 'secondary'
      return (
        <IuiActionPrompt
          label={strProp(props.label) ?? ''}
          prompt={strProp(props.prompt)}
          variant={variant}
          onSendPrompt={onSendPrompt}
        />
      )
    }

    case 'strong':
    case 'b':
      return <strong className="font-semibold text-ink">{renderChildren()}</strong>

    case 'em':
    case 'i':
      return <em className="italic">{renderChildren()}</em>

    case 'code':
      return <code className="rounded bg-sunken px-1 py-0.25 font-mono text-[12px] text-ink">{renderChildren()}</code>

    case 'br':
      return <br />

    case 'ul':
    case 'list':
      return <ul className="list-disc space-y-1 pl-5 text-[12.5px] text-ink-secondary">{renderChildren()}</ul>

    case 'ol':
      return <ol className="list-decimal space-y-1 pl-5 text-[12.5px] text-ink-secondary">{renderChildren()}</ol>

    case 'li':
    case 'listitem':
      return <li className="leading-[1.55]">{renderChildren()}</li>

    default:
      // Graceful fallback for unknown tags: keep children visible without crashing.
      return <div className="space-y-1.5">{renderChildren()}</div>
  }
}

function IntelligentUiBody({
  code,
  closed,
  onSendPrompt
}: {
  code: string
  closed: boolean
  onSendPrompt?: (prompt: string) => void
}) {
  const t = useT()
  const doc = useMemo(() => parseIuiDocument(code, !closed), [code, closed])

  // Compute initial state from useState(...) declarations, allowing initializers to reference
  // earlier top-level pure constants while preserving user interactions across stream updates.
  const initialState = useMemo(() => {
    const preConst: Record<string, unknown> = Object.create(null)
    for (const derived of doc.derivedDecls) {
      if (BLOCKED_SCOPE_KEYS.has(derived.name)) continue
      const val = evalIuiExpression(derived.expr, preConst)
      if (val !== undefined) preConst[derived.name] = val
    }
    const init: Record<string, unknown> = {}
    for (const decl of doc.stateDecls) {
      if (BLOCKED_SCOPE_KEYS.has(decl.name)) continue
      init[decl.name] = evalIuiExpression(decl.initial, { ...preConst, ...init })
    }
    return init
  }, [doc.stateDecls, doc.derivedDecls])

  const [stateMap, setStateMap] = useState<Record<string, unknown>>(initialState)

  // Merge newly discovered state variables while streaming without clobbering already-interacted state.
  useEffect(() => {
    setStateMap((prev) => {
      let changed = false
      const next = { ...prev }
      for (const [k, v] of Object.entries(initialState)) {
        if (!Object.hasOwn(next, k)) {
          next[k] = v
          changed = true
        }
      }
      return changed ? next : prev
    })
  }, [initialState])

  const sendPromptAction = useCallback(
    (prompt: unknown) => {
      if (typeof prompt === 'string' && prompt.trim()) {
        onSendPrompt?.(prompt.trim().slice(0, 2000))
      }
    },
    [onSendPrompt]
  )

  const scope = useMemo(() => {
    const env: Record<string, unknown> = { ...initialState, ...stateMap, sendPrompt: sendPromptAction }
    for (const decl of doc.stateDecls) {
      if (BLOCKED_SCOPE_KEYS.has(decl.name) || BLOCKED_SCOPE_KEYS.has(decl.setter)) continue
      env[decl.setter] = (nextOrUpdater: unknown) => {
        setStateMap((prev) => {
          const cur = Object.hasOwn(prev, decl.name) ? prev[decl.name] : initialState[decl.name]
          const next = typeof nextOrUpdater === 'function'
            ? (nextOrUpdater as (v: unknown) => unknown)(cur)
            : nextOrUpdater
          if (Object.is(cur, next)) return prev
          return { ...prev, [decl.name]: next }
        })
      }
    }
    for (const derived of doc.derivedDecls) {
      if (BLOCKED_SCOPE_KEYS.has(derived.name)) continue
      env[derived.name] = evalIuiExpression(derived.expr, env)
    }
    return env
  }, [doc.stateDecls, doc.derivedDecls, initialState, stateMap, sendPromptAction])

  if (!doc.nodes.length) {
    if (!closed) {
      return (
        <div className="flex items-center gap-2 rounded-xl border border-line bg-surface px-3.5 py-3 text-[12.5px] text-ink-secondary">
          <span className="inline-block size-2 animate-pulse rounded-full bg-accent-600" aria-hidden />
          <span>{t('正在组装交互界面…')}</span>
        </div>
      )
    }
    return (
      <pre className="overflow-x-auto rounded-xl border border-line bg-sunken/35 p-3 font-mono text-[12px] leading-[1.55] text-ink">
        <code>{code}</code>
      </pre>
    )
  }

  return (
    <div className="space-y-2.5">
      {doc.nodes.map((node, idx) => (
        <Fragment key={`root-${idx}`}>{renderIuiNode(node, scope, `root-${idx}`, onSendPrompt)}</Fragment>
      ))}
      {!closed && (
        <div
          data-iui-stream-badge=""
          className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface/90 px-2.5 py-0.5 text-[11px] font-medium text-ink-secondary"
        >
          <span className="inline-block size-1.5 animate-pulse rounded-full bg-accent-600" aria-hidden />
          <span>{t('实时生成中…')}</span>
        </div>
      )}
    </div>
  )
}

class IuiErrorBoundary extends Component<
  { resetKey: string; fallback: ReactNode; children: ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false }
  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true }
  }
  componentDidUpdate(prevProps: { resetKey: string }): void {
    if (this.state.hasError && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ hasError: false })
    }
  }
  render() {
    return this.state.hasError ? this.props.fallback : this.props.children
  }
}

export const IntelligentUiBlock = memo(function IntelligentUiBlock({
  code,
  closed = true,
  onSendPrompt
}: {
  code: string
  closed?: boolean
  onSendPrompt?: (prompt: string) => void
}) {
  const t = useT()
  const [showSource, setShowSource] = useState(false)
  const { copied, copy } = useClipboardFeedback(code)

  return (
    <div data-iui-native="" className="group/iui relative my-2 min-w-0">
      <div
        className={cn(
          'absolute top-2 right-2 z-10 flex items-center gap-0.5 rounded-lg border border-line bg-surface/90 p-0.5 text-[11px] text-ink-muted shadow-soft backdrop-blur-sm transition-opacity',
          showSource
            ? 'opacity-100'
            : 'pointer-events-none opacity-0 group-hover/iui:pointer-events-auto group-hover/iui:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100'
        )}
      >
        <button
          type="button"
          onClick={() => setShowSource((v) => !v)}
          title={showSource ? t('界面') : t('源码')}
          aria-label={showSource ? t('界面') : t('源码')}
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-hover hover:text-ink"
        >
          <Code2 className="size-3" aria-hidden />
          {showSource && <span>{t('界面')}</span>}
        </button>
        <button
          type="button"
          onClick={() => void copy(code)}
          title={copied ? t('已复制') : t('复制')}
          aria-label={copied ? t('已复制') : t('复制')}
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-hover hover:text-ink"
        >
          {copied ? <Check className="size-3 text-status-online-ink" aria-hidden /> : <Copy className="size-3" aria-hidden />}
          {copied && <span>{t('已复制')}</span>}
        </button>
      </div>

      {showSource ? (
        <pre className="max-h-[420px] overflow-auto rounded-xl border border-line bg-sunken/35 p-3 pt-9 font-mono text-[12px] leading-[1.55] text-ink">
          <code>{code}</code>
        </pre>
      ) : (
        <IuiErrorBoundary
          resetKey={code}
          fallback={
            <pre className="overflow-x-auto rounded-xl border border-line bg-sunken/35 p-3 font-mono text-[12px] leading-[1.55] text-ink">
              <code>{code}</code>
            </pre>
          }
        >
          <IntelligentUiBody code={code} closed={closed} onSendPrompt={onSendPrompt} />
        </IuiErrorBoundary>
      )}
    </div>
  )
})
