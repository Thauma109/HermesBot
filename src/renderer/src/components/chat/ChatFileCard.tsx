import { ArrowUpRight, Download, FileText } from 'lucide-react'
import { t } from '@/lib/i18n'

interface ChatFileCardProps {
  name: string
  sizeLabel?: string
  download?: () => void
  downloadDisabled?: boolean
  busy?: boolean
  downloaded?: boolean
  open?: () => void
}

export function ChatFileCard({ name, sizeLabel, download, downloadDisabled, busy, downloaded, open }: ChatFileCardProps) {
  const file = <>
    <FileText className="size-4 shrink-0" aria-hidden />
    <span className="min-w-0 truncate" title={name}>{name}</span>
    {sizeLabel && <span className="shrink-0 text-xs text-ink-muted">{sizeLabel}</span>}
  </>

  return <span data-chat-file-card="" className="inline-flex max-w-full items-center gap-2 rounded-xl border border-line bg-surface px-3 py-2 align-middle text-sm text-ink">
    {open ? <button type="button" onClick={open} title={name} aria-label={t('打开 {name}', { name })}
      className="inline-flex min-w-0 items-center gap-2 rounded text-left hover:underline focus-visible:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40">
      {file}
      <ArrowUpRight className="size-3.5 shrink-0 text-ink-muted" aria-hidden />
    </button> : <span className="inline-flex min-w-0 items-center gap-2">{file}</span>}
    {download && <button type="button" onClick={download} disabled={downloadDisabled || busy}
      aria-label={t('下载 {name}', { name })} className="inline-flex shrink-0 items-center gap-1.5 rounded-md px-1 text-xs hover:underline focus-visible:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent-500/40 disabled:opacity-60">
      <Download className="size-4" aria-hidden />
      <span aria-live="polite">{busy ? t('下载中…') : downloaded ? t('已下载') : t('下载')}</span>
    </button>}
  </span>
}
