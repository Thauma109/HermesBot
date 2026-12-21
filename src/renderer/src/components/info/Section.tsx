import { createContext, useContext, useState, type ReactNode } from 'react'
import { ChevronRight } from 'lucide-react'
import { cn } from '@/lib/cn'

/** Default open state for Sections below; rarely used panes wrap themselves in `<SectionsCollapsed>`. */
const DefaultOpen = createContext(true)

export function SectionsCollapsed({ children }: { children: ReactNode }) {
  return <DefaultOpen.Provider value={false}>{children}</DefaultOpen.Provider>
}

const STORE_KEY = 'hermes-bot.info.sections'
const LEGACY_STORE_KEY = 'bothub.info.sections'
let cachedSections: Record<string, boolean> | undefined

if (typeof window !== 'undefined') {
  window.addEventListener?.('storage', (event) => {
    if (event.key === null || event.key === STORE_KEY || event.key === LEGACY_STORE_KEY) cachedSections = undefined
  })
}

function loadSections(): Record<string, boolean> {
  if (cachedSections) return cachedSections
  try {
    let raw = localStorage.getItem(STORE_KEY)
    if (!raw) {
      const legacy = localStorage.getItem(LEGACY_STORE_KEY)
      if (legacy) {
        raw = legacy
        try {
          localStorage.setItem(STORE_KEY, legacy)
          localStorage.removeItem(LEGACY_STORE_KEY)
        } catch {
          /* ignore migration write errors */
        }
      }
    }
    const parsed: unknown = JSON.parse(raw || '{}')
    cachedSections = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, boolean>)
      : {}
  } catch {
    cachedSections = {}
  }
  return cachedSections
}

function readOpen(title: string, fallback: boolean): boolean {
  const value = loadSections()[title]
  return typeof value === 'boolean' ? value : fallback
}

function writeOpen(title: string, open: boolean) {
  const next = { ...loadSections(), [title]: open }
  cachedSections = next
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(next))
  } catch {
    /* storage unavailable: state stays in memory */
  }
}

interface SectionProps {
  title: string
  count?: number
  action?: ReactNode
  children: ReactNode
  /** Rows inside run edge to edge (they pad themselves). */
  flush?: boolean
  className?: string
  /** Override the inherited default open state. */
  defaultOpen?: boolean
}

/** Collapsible titled card — the details panel's only building block. Open state persists per title. */
export function Section({ title, count, action, children, flush = false, className, defaultOpen }: SectionProps) {
  const inherited = useContext(DefaultOpen)
  const [open, setOpen] = useState(() => readOpen(title, defaultOpen ?? inherited))
  return (
    <section className={cn('px-3 pt-2.5', className)}>
      <header className="flex h-7 items-center gap-1 pr-1">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => {
            setOpen(!open)
            writeOpen(title, !open)
          }}
          className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-lg pl-1 text-left text-ink-secondary outline-none transition-colors hover:bg-ink/[0.08] hover:text-ink focus-visible:bg-hover focus-visible:ring-1 focus-visible:ring-line-strong"
        >
          <ChevronRight
            aria-hidden
            className={cn('size-3.5 shrink-0 text-ink-muted transition-transform duration-150', open && 'rotate-90')}
          />
          <h3 className="truncate text-[12px] font-semibold tracking-tight">{title}</h3>
          {count !== undefined && count > 0 && (
            <span className="rounded-full bg-hover px-1.5 text-[10.5px] leading-4 font-medium text-ink-muted tabular-nums">
              {count}
            </span>
          )}
        </button>
        {action && open && <div className="flex shrink-0 items-center">{action}</div>}
      </header>
      {open && (
        <div className={cn('card-surface mt-1 overflow-hidden', !flush && 'px-3 py-2.5')}>
          {children}
        </div>
      )}
    </section>
  )
}

/** One-line placeholder for an empty card. */
export function EmptyLine({ children }: { children: ReactNode }) {
  return <p className="py-0.5 text-[12px] text-ink-muted">{children}</p>
}
