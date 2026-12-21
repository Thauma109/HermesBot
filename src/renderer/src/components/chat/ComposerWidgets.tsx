import { apiFileNotice } from './apiFileNotice'
import { CornerDownRight, FileText, Film, Loader2, Music, PlugZap, X } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { formatBytes } from '@/lib/format'
import { t } from '@/lib/i18n'
import type { BotAccount, ChatReplyTarget } from '@/types'
import { MAX_FILE_ATTACHMENT_BYTES, MAX_IMAGE_ATTACHMENT_BYTES } from './attachmentDraft'
import type { attachmentDraftFor } from './composerDrafts'
import type { hermesCommands } from './hermesSlash'

type HermesCommand = ReturnType<typeof hermesCommands>[number]
type AttachmentDraft = ReturnType<typeof attachmentDraftFor>
type AttachmentEntry = ReturnType<AttachmentDraft['snapshot']>[number]

export function ConnectionNotice({ account, onConnect }: { account: BotAccount; onConnect: () => void }) {
  const isError = account.status === 'error'
  return (
    <div
      className={cn(
        'mb-2 flex animate-step-in flex-wrap items-center gap-2 rounded-xl border py-1.5 pr-1.5 pl-3',
        isError ? 'border-status-error/20 bg-status-error/5 text-status-error' : 'border-line bg-surface text-ink'
      )}
      role="status"
    >
      <PlugZap className="size-4 shrink-0 text-ink-muted" aria-hidden />
      <span className="min-w-0 flex-1 text-[13px]">
        {account.connectionGate === 'unverified' && account.pending ? t('正在检查 Hermes 连接，暂时不能发送消息')
          : account.statusDetail ? t(account.statusDetail) : (isError ? t('Hermes 连接失败') : account.connectionGate === 'unverified'
            ? t('Hermes 连接尚未确认，连接后即可发送消息') : t('连接 Hermes 后即可发消息'))}
      </span>
      <Button size="sm" variant="secondary" onClick={onConnect} disabled={account.pending}>
        {account.pending && <Loader2 className="animate-spin" aria-hidden />}
        {account.pending ? t('连接中') : isError ? t('重试') : t('连接')}
      </Button>
    </div>
  )
}

export function SlashCommandMenu({
  menuId,
  suggestions,
  activeSuggestion,
  onSelect
}: {
  menuId: string
  suggestions: readonly HermesCommand[]
  activeSuggestion: HermesCommand
  onSelect: (name: string) => void
}) {
  return (
    <ul role="listbox" id={menuId} aria-label={t('Hermes 命令')}
      className="absolute inset-x-2 bottom-full z-20 mb-2 max-h-60 overflow-y-auto rounded-xl border border-line bg-main p-1 shadow-pop">
      {suggestions.map(command => (
        <li key={command.name} role="option" id={menuId + '-' + command.name} aria-selected={command === activeSuggestion}>
          <button type="button" tabIndex={-1} onPointerDown={event => event.preventDefault()} onClick={() => onSelect(command.name)}
            className={cn('flex w-full items-center gap-3 rounded-lg px-2.5 py-1.5 text-left hover:bg-hover', command === activeSuggestion && 'bg-hover')}>
            <span className="w-[76px] shrink-0 font-mono text-[12px] text-ink">/{command.name}</span>
            <span className="text-[12px] text-ink-secondary">{t(command.description)}</span>
          </button>
        </li>
      ))}
    </ul>
  )
}

export function ReplyQuoteBanner({
  botName,
  replyTarget,
  onClear
}: {
  botName: string
  replyTarget: ChatReplyTarget
  onClear: () => void
}) {
  return (
    <div className="mb-1.5 flex items-center justify-between gap-2 rounded-xl border border-line bg-sunken/50 px-2.5 py-1.5 text-[12px]">
      <div className="flex min-w-0 items-center gap-1.5">
        <CornerDownRight className="size-3.5 shrink-0 text-accent-600" aria-hidden />
        <span className="shrink-0 font-medium text-ink-secondary">
          {replyTarget.role === 'user' ? t('引用自己：') : t('引用 {name}：', { name: botName })}
        </span>
        <span className="truncate text-ink">{replyTarget.quote}</span>
      </div>
      <button
        type="button"
        aria-label={t('取消引用')}
        onClick={onClear}
        className="press-icon grid size-5 shrink-0 place-items-center rounded-md text-ink-muted hover:bg-active hover:text-ink"
      >
        <X className="size-3" />
      </button>
    </div>
  )
}

export function AttachmentDraftList({
  attachments,
  apiKeyMode,
  draft
}: {
  apiKeyMode?: boolean
  attachments: readonly AttachmentEntry[]
  draft: AttachmentDraft
}) {
  return (
    <ul aria-label={t('Attachments')}
      className="flex max-h-[min(26vh,12rem)] scroll-py-1 flex-wrap gap-1.5 overflow-y-auto overscroll-contain px-1 pt-0.5 pb-1.5">
      {attachments.map(({ file, status, previewUrl }) => {
        const image = file.mimeType.startsWith('image/')
        const isImg = image && status === 'ready'
        const isVideo = file.mimeType.startsWith('video/')
        const isAudio = file.mimeType.startsWith('audio/')
        const invalid = status !== 'ready' && status !== 'reading'
        const detail = {
          reading: t('Reading attachment…'),
          ready: formatBytes(file.size),
          'too-large': t('File exceeds {limit} MB', {
            limit: Math.round((image ? MAX_IMAGE_ATTACHMENT_BYTES : MAX_FILE_ATTACHMENT_BYTES) / (1024 * 1024))
          }),
          empty: t('Empty file'),
          'read-failed': t('Could not read file')
        }[status]
        return (
          <li
            key={file.id}
            className={cn(
              'flex min-w-0 max-w-full animate-mark-pop items-center gap-2 rounded-xl border border-line/70 bg-hover/80 py-1 pr-1.5 pl-1.5 text-[12px]',
              invalid && 'border-status-error/40 bg-status-error/5'
            )}
          >
            {isImg ? (
              <img
                src={previewUrl ?? `data:${file.mimeType};base64,${file.dataBase64}`}
                alt={file.name}
                className="size-8 shrink-0 rounded-lg object-cover ring-1 ring-line/60"
              />
            ) : (
              <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-surface text-accent-600">
                {status === 'reading' ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden />
                ) : isVideo ? (
                  <Film className="size-3.5" aria-hidden />
                ) : isAudio ? (
                  <Music className="size-3.5" aria-hidden />
                ) : (
                  <FileText className="size-3.5 text-ink-secondary" aria-hidden />
                )}
              </span>
            )}
            <div className="min-w-0">
              <span title={file.name} className="block max-w-40 truncate font-medium text-ink">{file.name}</span>
              <span
                className={cn('block text-[11px] tabular-nums', invalid ? 'text-status-error' : 'text-ink-muted')}
                aria-live="polite"
              >
                {detail}{apiKeyMode && status === 'ready' && <span className="block">{apiFileNotice(file)}</span>}
              </span>
            </div>
            {status === 'read-failed' && <Button size="sm" onClick={() => void draft.retry(file.id)}>{t('重试读取')}</Button>}
            <button
              type="button"
              aria-label={t('Remove {name}', { name: file.name })}
              onClick={() => draft.remove(file.id)}
              className="press-icon grid size-5 shrink-0 place-items-center rounded-md text-ink-muted hover:bg-active hover:text-ink"
            >
              <X className="size-3" />
            </button>
          </li>
        )
      })}
    </ul>
  )
}
