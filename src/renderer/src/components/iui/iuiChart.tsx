import { memo, useMemo, useState } from 'react'
import { area as d3Area, curveMonotoneX, line as d3Line } from 'd3-shape'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { normalizeTone, type IuiTone } from './iuiTypes'

export interface IuiChartSeries {
  key: string
  label: string
  tone?: IuiTone
}

export interface IuiChartProps {
  type?: 'line' | 'bar' | 'area'
  title?: string
  prefix?: string
  unit?: string
  data: Record<string, unknown>[]
  xKey?: string
  yKey?: string
  series?: Array<IuiChartSeries | string>
  height?: number
}

const SERIES_COLORS: Record<IuiTone, string> = {
  accent: 'var(--color-accent-600, #1680f3)',
  positive: 'var(--color-status-online, #14c16f)',
  warning: 'var(--color-status-attention, #f59312)',
  danger: 'var(--color-status-error, #e72e3b)',
  neutral: 'var(--color-ink-secondary, #6b6b75)'
}

const FALLBACK_TONES: IuiTone[] = ['accent', 'positive', 'warning', 'danger', 'neutral']

function toNumeric(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) return val
  if (typeof val === 'string' && val.trim()) {
    const n = Number(val.replace(/,/g, ''))
    if (Number.isFinite(n)) return n
  }
  return null
}

function formatAxisTick(n: number): string {
  const abs = Math.abs(n)
  if (abs >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  if (abs >= 10_000) return `${(n / 1_000).toFixed(0)}k`
  if (abs >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  if (Number.isInteger(n)) return String(n)
  return Number(n.toFixed(2)).toString()
}

export const IuiChart = memo(function IuiChart({
  type = 'line',
  title,
  prefix = '',
  unit = '',
  data,
  xKey,
  yKey,
  series,
  height = 200
}: IuiChartProps) {
  const t = useT()
  const [activeIndex, setActiveIndex] = useState<number | null>(null)

  const resolved = useMemo(() => {
    const rows = Array.isArray(data) ? data.filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object')) : []
    if (!rows.length) return null

    const first = rows[0]!
    const keys = Object.keys(first)
    const effectiveXKey = xKey || keys.find((k) => typeof first[k] === 'string') || keys[0] || 'x'
    const effectiveSeries: Array<{ key: string; label: string; color: string }> = series?.length
      ? series.map((raw, idx) => {
          const s = typeof raw === 'string' ? { key: raw, label: raw } : raw
          return {
            key: s.key,
            label: s.label || s.key,
            color: SERIES_COLORS[normalizeTone(s.tone, FALLBACK_TONES[idx % FALLBACK_TONES.length]!)]
          }
        })
      : (() => {
          const fallbackY = yKey || keys.find((k) => k !== effectiveXKey && toNumeric(first[k]) !== null) || keys[1]
          if (!fallbackY) return []
          return [{ key: fallbackY, label: fallbackY, color: SERIES_COLORS.accent }]
        })()

    if (!effectiveSeries.length) return null

    const allValues: number[] = []
    for (const row of rows) {
      for (const s of effectiveSeries) {
        const v = toNumeric(row[s.key])
        if (v !== null) allValues.push(v)
      }
    }
    if (!allValues.length) return null

    let minVal = Math.min(...allValues)
    let maxVal = Math.max(...allValues)
    if (type === 'bar') minVal = Math.min(0, minVal)
    if (minVal === maxVal) {
      const pad = Math.abs(minVal || 1) * 0.2
      minVal -= pad
      maxVal += pad
    } else {
      const span = maxVal - minVal
      if (type !== 'bar') minVal = minVal - span * 0.08
      maxVal = maxVal + span * 0.08
    }

    return { rows, effectiveXKey, effectiveSeries, minVal, maxVal }
  }, [data, xKey, yKey, series, type])

  if (!resolved) {
    return (
      <div className="rounded-xl border border-line bg-surface/60 px-3 py-4 text-center text-[12px] text-ink-muted">
        {t('暂无图表数据')}
      </div>
    )
  }

  const { rows, effectiveXKey, effectiveSeries, minVal, maxVal } = resolved
  const chartHeight = Math.max(140, Math.min(340, Number(height) || 200))
  const width = 540
  const pad = { top: 14, right: 16, bottom: 28, left: 46 }
  const plotW = width - pad.left - pad.right
  const plotH = chartHeight - pad.top - pad.bottom

  const xPos = (idx: number) => {
    if (type === 'bar') {
      const step = plotW / Math.max(1, rows.length)
      return pad.left + step * idx + step / 2
    }
    if (rows.length === 1) return pad.left + plotW / 2
    return pad.left + (idx / (rows.length - 1)) * plotW
  }

  const yPos = (val: number) => {
    const ratio = (val - minVal) / (maxVal - minVal || 1)
    return pad.top + plotH - ratio * plotH
  }

  const yTicks = [0, 0.33, 0.66, 1].map((r) => minVal + (maxVal - minVal) * r)
  const labelStride = Math.max(1, Math.ceil(rows.length / 7))
  const selectedRow = activeIndex !== null ? rows[activeIndex] : rows[rows.length - 1]
  const selectedIdx = activeIndex !== null ? activeIndex : rows.length - 1

  const groupW = plotW / Math.max(1, rows.length)
  const barGap = 3
  const maxBarW = Math.min(34, (groupW * 0.72) / Math.max(1, effectiveSeries.length))

  return (
    <div className="rounded-xl border border-line bg-surface p-3 shadow-soft">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <div className="min-w-0">
          {title && <p className="truncate text-[13px] font-semibold text-ink">{title}</p>}
          {selectedRow && (
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11.5px] text-ink-secondary tabular-nums">
              <span className="font-medium text-ink">{String(selectedRow[effectiveXKey] ?? selectedIdx + 1)}</span>
              {effectiveSeries.map((s) => {
                const v = toNumeric(selectedRow[s.key])
                return (
                  <span key={s.key} className="inline-flex items-center gap-1">
                    <span className="size-2 rounded-full" style={{ backgroundColor: s.color }} aria-hidden />
                    {effectiveSeries.length > 1 && <span className="text-ink-muted">{s.label}:</span>}
                    <span className="font-medium text-ink">
                      {v !== null ? `${prefix}${formatAxisTick(v)}` : '—'}
                      {v !== null && unit ? ` ${unit}` : ''}
                    </span>
                  </span>
                )
              })}
            </div>
          )}
        </div>
        {effectiveSeries.length > 1 && (
          <div className="flex flex-wrap items-center gap-2 text-[11px] text-ink-muted">
            {effectiveSeries.map((s) => (
              <span key={s.key} className="inline-flex items-center gap-1">
                <span className="size-2 rounded-full" style={{ backgroundColor: s.color }} aria-hidden />
                {s.label}
              </span>
            ))}
          </div>
        )}
      </div>

      <svg
        viewBox={`0 0 ${width} ${chartHeight}`}
        className="block h-auto w-full select-none overflow-visible"
        role="img"
        aria-label={title || t('数据图表')}
        onMouseLeave={() => setActiveIndex(null)}
      >
        {/* Horizontal gridlines & Y ticks */}
        {yTicks.map((tickVal, idx) => {
          const y = yPos(tickVal)
          return (
            <g key={idx}>
              <line
                x1={pad.left}
                x2={width - pad.right}
                y1={y}
                y2={y}
                stroke="var(--color-line)"
                strokeDasharray={idx === 0 ? undefined : '3 3'}
              />
              <text
                x={pad.left - 8}
                y={y + 3.5}
                textAnchor="end"
                className="fill-ink-muted text-[10px] tabular-nums"
              >
                {`${prefix}${formatAxisTick(tickVal)}`}
              </text>
            </g>
          )
        })}

        {/* Bar chart */}
        {type === 'bar' && rows.map((row, ri) => {
          const totalW = effectiveSeries.length * maxBarW + Math.max(0, effectiveSeries.length - 1) * barGap
          const startX = xPos(ri) - totalW / 2
          const baselineY = yPos(Math.max(minVal, 0))
          return (
            <g key={ri}>
              {effectiveSeries.map((s, si) => {
                const v = toNumeric(row[s.key])
                if (v === null) return null
                const y = yPos(v)
                const top = Math.min(y, baselineY)
                const barH = Math.max(2, Math.abs(baselineY - y))
                const isSelected = activeIndex === ri
                return (
                  <rect
                    key={s.key}
                    x={startX + si * (maxBarW + barGap)}
                    y={top}
                    width={maxBarW}
                    height={barH}
                    rx={4}
                    fill={s.color}
                    opacity={activeIndex === null || isSelected ? 0.9 : 0.42}
                    className="transition-opacity duration-150"
                  />
                )
              })}
            </g>
          )
        })}

        {/* Line / Area chart */}
        {type !== 'bar' && effectiveSeries.map((s) => {
          const pts = rows
            .map((row, ri) => {
              const v = toNumeric(row[s.key])
              return v === null ? null : ([xPos(ri), yPos(v), ri] as [number, number, number])
            })
            .filter((p): p is [number, number, number] => p !== null)

          const lineGen = d3Line<[number, number, number]>()
            .x((d) => d[0])
            .y((d) => d[1])
            .curve(curveMonotoneX)
          const areaGen = d3Area<[number, number, number]>()
            .x((d) => d[0])
            .y0(pad.top + plotH)
            .y1((d) => d[1])
            .curve(curveMonotoneX)

          const pathD = lineGen(pts) ?? ''
          const areaD = type === 'area' ? (areaGen(pts) ?? '') : ''

          return (
            <g key={s.key}>
              {areaD && <path d={areaD} fill={s.color} opacity={0.14} />}
              {pathD && (
                <path
                  d={pathD}
                  fill="none"
                  stroke={s.color}
                  strokeWidth={2.2}
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              )}
              {pts.map(([cx, cy, ri]) => {
                const isActive = selectedIdx === ri
                return (
                  <circle
                    key={ri}
                    cx={cx}
                    cy={cy}
                    r={isActive ? 4.5 : rows.length <= 16 ? 2.8 : 0}
                    fill={isActive ? 'var(--color-surface)' : s.color}
                    stroke={s.color}
                    strokeWidth={isActive ? 2.2 : 0}
                  />
                )
              })}
            </g>
          )
        })}

        {/* Active vertical guide */}
        {type !== 'bar' && activeIndex !== null && (
          <line
            x1={xPos(activeIndex)}
            x2={xPos(activeIndex)}
            y1={pad.top}
            y2={pad.top + plotH}
            stroke="var(--color-line-strong)"
            strokeDasharray="2 3"
          />
        )}

        {/* X axis labels */}
        {rows.map((row, ri) => {
          if (ri % labelStride !== 0 && ri !== rows.length - 1) return null
          const label = String(row[effectiveXKey] ?? ri + 1)
          return (
            <text
              key={ri}
              x={xPos(ri)}
              y={chartHeight - 8}
              textAnchor="middle"
              className={cn(
                'text-[10px] tabular-nums',
                activeIndex === ri ? 'fill-ink font-medium' : 'fill-ink-muted'
              )}
            >
              {label.length > 10 ? `${label.slice(0, 9)}…` : label}
            </text>
          )
        })}

        {/* Interactive hit targets */}
        {rows.map((_row, ri) => {
          const hitW = plotW / Math.max(1, rows.length)
          const hitX = type === 'bar' ? pad.left + hitW * ri : xPos(ri) - hitW / 2
          return (
            <rect
              key={`hit-${ri}`}
              x={Math.max(pad.left, hitX)}
              y={pad.top}
              width={hitW}
              height={plotH}
              fill="transparent"
              className="cursor-pointer"
              onMouseEnter={() => setActiveIndex(ri)}
              onClick={() => setActiveIndex(ri)}
            />
          )
        })}
      </svg>
    </div>
  )
})
