import { t } from '@/lib/i18n'
import { usePrefsStore } from '@/store/prefsStore'
const DAY = 24 * 60 * 60 * 1000

function startOfDay(ts: number): number {
  const d = new Date(ts)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

const timeFmt = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const longDayFmtEn = new Intl.DateTimeFormat('en-US', { weekday: 'long', month: 'short', day: 'numeric' })
const longDayFmtZh = new Intl.DateTimeFormat('zh-CN', { weekday: 'long', month: 'short', day: 'numeric' })

/** Clock time, e.g. "09:41". */
export function formatClock(ts: number): string {
  return timeFmt.format(ts)
}

/** Label for date dividers in a conversation. */
export function formatDayLabel(ts: number, now = Date.now()): string {
  const diffDays = Math.round((startOfDay(now) - startOfDay(ts)) / DAY)
  if (diffDays <= 0) return t('Today')
  if (diffDays === 1) return t('Yesterday')
  const locale = usePrefsStore.getState().locale
  return (locale === 'zh' ? longDayFmtZh : longDayFmtEn).format(ts)
}

export function isSameDay(a: number, b: number): boolean {
  return startOfDay(a) === startOfDay(b)
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean)
  const letters = parts.length > 1
    ? (Array.from(parts[0]!)[0] ?? '') + (Array.from(parts[parts.length - 1]!)[0] ?? '')
    : Array.from(parts[0] ?? '?').slice(0, 2).join('')
  return letters.toUpperCase()
}
