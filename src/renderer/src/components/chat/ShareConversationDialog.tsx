import { isHermesImageData } from '@shared/hermesChatImages'
import { downloadBlob } from '@/lib/blobDownload'
import { formatBytes } from '@/lib/format'
import { hiddenQuoteSnippets } from './chatQuoteSnippet'
import { escapeHtml, formatMessageHtml } from './shareMessageHtml'
import { useClipboardFeedback } from '@/hooks/useClipboardFeedback'
import { isHermesChatMessage } from './hermesChatPresentation'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { getPlatform } from '@adapters/platforms'
import { Check, Copy } from 'lucide-react'
import { ArkExportDocSvg } from '@/components/ui/ArkGlyphs'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { MarkdownText } from '@/components/chat/MarkdownText'
import { SegmentedControl } from '@/components/ui/SegmentedControl'
import { translate, useT } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { hermesConversationScope, usePrefsStore, type Locale } from '@/store/prefsStore'
import type { Bot, ChatMessage } from '@/types'

export interface OpenShareEventDetail {
  botId: string
  messageId?: string
  conversationKey?: string
}

export function triggerShareConversation(detail: OpenShareEventDetail): void {
  const bot = useBotStore.getState().bots.find((item) => item.id === detail.botId)
  window.dispatchEvent(new CustomEvent<OpenShareEventDetail>('hermes-bot:open-share', {
    detail: { ...detail, conversationKey: bot ? shareConversationKey(bot) : undefined }
  }))
}

const SAFE_INLINE_IMAGE_MIME_RE = /^image\/(?:png|jpe?g|webp|gif|avif|bmp)$/i

function safeAttachmentImageDataUrl(mimeType: string | undefined, dataBase64: string | undefined): string | undefined {
  if (!mimeType || !dataBase64) return undefined
  const base = mimeType.split(';', 1)[0]!.trim().toLowerCase()
  if (!SAFE_INLINE_IMAGE_MIME_RE.test(base)) return undefined
  const clean = dataBase64.replace(/\s+/g, '')
  if (!clean || clean.length > 12 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return undefined
  return `data:${base};base64,${clean}`
}

function shareFilename(value?: string, displayName = false): string | undefined {
  let path = value?.trim()
  if (!path || /^data:/i.test(path)) return
  // Plain display names can contain literal #, ?, and percent escapes. Paths and URLs may carry private metadata.
  if (displayName && !/[/\\]/.test(path)) return path.replace(/[\u0000-\u001f\u007f]/g, '').trim() || undefined
  if (/^https?:\/\//i.test(path)) {
    try { path = new URL(path).pathname } catch { return }
  }
  path = path.split(/[?#]/, 1)[0] ?? ''
  try { path = decodeURIComponent(path) } catch { /* Keep literal percent signs in names. */ }
  return path.split(/[?#]/, 1)[0]?.split(/[/\\]/).at(-1)?.replace(/[\u0000-\u001f\u007f]/g, '').trim() || undefined
}

function shareMediaLabel(part: NonNullable<ChatMessage['media']>[number]): string {
  return shareFilename(part.name, true) || shareFilename(part.path) || (part.kind === 'image' ? 'image' : 'file')
}

function shareMetadata(size: string | undefined, mimeType?: string): string {
  const mime = mimeType?.split(';', 1)[0]?.trim()
  return [
    size && /^\d+(?:\.\d+)?\s*(?:[kmgt]?i?b|bytes?)$/i.test(size) ? size : undefined,
    mime && /^[\w.+-]+\/[\w.+-]+$/.test(mime) ? mime : undefined
  ].filter(Boolean).join(' · ')
}

function shareMarkdownName(name: string): string {
  return escapeHtml(name).replace(/[\\\[\]*_\x60~!|]/g, '\\$&')
}

function formatShareAttachmentsHtml(m: ChatMessage): string {
  const parts: string[] = []
  for (const att of m.attachments ?? []) {
    const name = shareFilename(att.name, true) || 'file'
    const imgUrl = safeAttachmentImageDataUrl(att.mimeType, att.dataBase64)
    if (imgUrl) {
      parts.push(`<img class="share-img" src="${imgUrl}" alt="${escapeHtml(name)}" />`)
    } else {
      const meta = shareMetadata(formatBytes(att.size), att.mimeType)
      parts.push(`<div class="attach-card">📎 <span>${escapeHtml(name)}</span>${meta ? `<span class="attach-meta">${escapeHtml(meta)}</span>` : ''}</div>`)
    }
  }
  for (const media of m.media ?? []) {
    if (isHermesImageData(media.path)) {
      parts.push(`<img class="share-img" src="${media.path}" alt="${escapeHtml(shareMediaLabel(media))}" />`)
    } else {
      const label = shareMediaLabel(media)
      const meta = shareMetadata(media.sizeLabel, media.mimeType)
      parts.push(`<div class="attach-card">📎 <span>${escapeHtml(label)}</span>${meta ? `<span class="attach-meta">${escapeHtml(meta)}</span>` : ''}</div>`)
    }
  }
  return parts.length ? `<div class="attachments">${parts.join('')}</div>` : ''
}

function formatShareAttachmentsMarkdown(m: ChatMessage): string {
  const lines: string[] = []
  for (const att of m.attachments ?? []) {
    const name = shareFilename(att.name, true) || 'file'
    const imgUrl = safeAttachmentImageDataUrl(att.mimeType, att.dataBase64)
    if (imgUrl) {
      lines.push(`![${shareMarkdownName(name)}](${imgUrl})`)
    } else {
      const meta = shareMetadata(formatBytes(att.size), att.mimeType)
      lines.push(`- 📎 ${shareMarkdownName(name)}${meta ? ` (${meta})` : ''}`)
    }
  }
  for (const media of m.media ?? []) {
    if (isHermesImageData(media.path)) {
      lines.push(`![${shareMarkdownName(shareMediaLabel(media))}](${media.path})`)
    } else {
      const label = shareMediaLabel(media)
      const meta = shareMetadata(media.sizeLabel, media.mimeType)
      lines.push(`- 📎 ${shareMarkdownName(label)}${meta ? ` (${meta})` : ''}`)
    }
  }
  return lines.join('\n')
}

export function buildStandaloneShareHtml(
  bot: Bot,
  platformName: string,
  items: ChatMessage[],
  locale: Locale = 'zh'
): string {
  const language = locale === 'zh' ? 'zh-CN' : 'en'
  const dateLabel = new Date().toLocaleString(language)
  const turnsHtml = items
    .map((m) => {
      const isUser = m.role === 'user' && !m.botAuthor?.isBot
      const time = new Date(m.createdAt).toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' })
      const quote = m.replyQuote
        ? `<div class="quote">↳ ${escapeHtml(m.replyQuote)}</div>`
        : ''
      const attachmentsHtml = formatShareAttachmentsHtml(m)
      const bubbleHtml = m.text ? `<div class="bubble">${formatMessageHtml(m.text)}</div>` : ''
      return `<article class="turn ${isUser ? 'turn-user' : 'turn-bot'}">
  <div class="meta">${escapeHtml(isUser ? translate(locale, 'You') : (m.botAuthor?.isBot ? m.botAuthor.name : bot.name))} · ${time}</div>
  ${quote}
  ${attachmentsHtml}
  ${bubbleHtml}
</article>`
    })
    .join('\n')

  return `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(bot.name)} · ${escapeHtml(translate(locale, 'Share conversation'))}</title>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f6f5f2;
    --card: #ffffff;
    --ink: #171717;
    --muted: #6e6d6a;
    --line: rgba(23,23,23,0.09);
    --bubble-bot: #efeeea;
    --bubble-user: #18181b;
    --bubble-user-ink: #fafafa;
    --code-bg: #e7e5e0;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #121212;
      --card: #1b1b1c;
      --ink: #f3f3f3;
      --muted: #9a9a9e;
      --line: rgba(255,255,255,0.1);
      --bubble-bot: #242426;
      --bubble-user: #f4f4f5;
      --bubble-user-ink: #141415;
      --code-bg: #161618;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 40px 20px 64px;
    background: var(--bg);
    color: var(--ink);
    font: 14.5px/1.65 -apple-system, BlinkMacSystemFont, "Inter", "PingFang SC", system-ui, sans-serif;
  }
  .sheet {
    max-width: 780px;
    margin: 0 auto;
    background: var(--card);
    border: 1px solid var(--line);
    border-radius: 24px;
    overflow: hidden;
    box-shadow: 0 18px 48px -16px rgba(0,0,0,0.12);
  }
  header {
    padding: 22px 28px;
    border-bottom: 1px solid var(--line);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .title { font-size: 17px; font-weight: 600; letter-spacing: -0.01em; }
  .sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
  .badge {
    font-size: 11.5px;
    padding: 4px 10px;
    border-radius: 999px;
    border: 1px solid var(--line);
    color: var(--muted);
  }
  main { padding: 24px 28px; display: flex; flex-direction: column; gap: 18px; }
  .turn { display: flex; flex-direction: column; gap: 5px; align-items: flex-start; }
  .turn-user { align-items: flex-end; }
  .meta { font-size: 11.5px; color: var(--muted); padding: 0 4px; }
  .quote {
    font-size: 12px;
    color: var(--muted);
    border: 1px solid var(--line);
    border-radius: 10px;
    padding: 4px 10px;
    max-width: 76%;
  }
  .bubble {
    max-width: 82%;
    padding: 11px 16px;
    border-radius: 18px;
    background: var(--bubble-bot);
    word-break: break-word;
  }
  .turn-user .bubble {
    background: var(--bubble-user);
    color: var(--bubble-user-ink);
  }
  .code-wrap {
    margin: 10px 0;
    border-radius: 12px;
    overflow: hidden;
    background: var(--code-bg);
    border: 1px solid var(--line);
  }
  .code-lang {
    font: 11px ui-monospace, SFMono-Regular, Menlo, monospace;
    padding: 5px 12px;
    border-bottom: 1px solid var(--line);
    color: var(--muted);
  }
  pre {
    margin: 0;
    padding: 12px;
    overflow-x: auto;
    font: 12.5px/1.55 ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .inline-code {
    font: 0.9em ui-monospace, SFMono-Regular, Menlo, monospace;
    padding: 1px 5px;
    border-radius: 5px;
    background: var(--code-bg);
  }
  .attachments {
    display: flex;
    flex-direction: column;
    gap: 6px;
    max-width: 82%;
  }
  .turn-user .attachments { align-items: flex-end; }
  .share-img {
    max-width: 100%;
    max-height: 360px;
    border-radius: 14px;
    border: 1px solid var(--line);
    display: block;
  }
  .attach-card {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 6px 12px;
    border-radius: 12px;
    border: 1px solid var(--line);
    background: var(--card);
    font-size: 12.5px;
  }
  .attach-meta { color: var(--muted); font-size: 11.5px; }
  footer {
    padding: 14px 28px;
    border-top: 1px solid var(--line);
    font-size: 12px;
    color: var(--muted);
    display: flex;
    justify-content: space-between;
  }
</style>
</head>
<body>
  <div class="sheet">
    <header>
      <div>
        <div class="title">${escapeHtml(bot.name)}</div>
        <div class="sub">${escapeHtml(platformName)} · ${escapeHtml(translate(locale, 'Messages: {count}', { count: items.length }))}</div>
      </div>
      <span class="badge">Hermes Bot</span>
    </header>
    <main>
${turnsHtml}
    </main>
    <footer>
      <span>${escapeHtml(translate(locale, 'Exported on {date}', { date: dateLabel }))}</span>
      <span>Hermes Bot</span>
    </footer>
  </div>
</body>
</html>`
}

export function buildShareMarkdown(
  bot: Bot,
  platformName: string,
  items: ChatMessage[],
  locale: Locale = 'zh'
): string {
  const header = `# ${translate(locale, '{name} ({platform})', { name: bot.name, platform: platformName })}\n\n`
  const body = items
    .map((m) => {
      const speaker = m.botAuthor?.isBot ? shareMarkdownName(m.botAuthor.name) : m.role === 'user' ? translate(locale, 'Me') : bot.name
      const quote = m.replyQuote ? `> ${translate(locale, 'Quote: {text}', { text: m.replyQuote })}\n\n` : ''
      const attachMd = formatShareAttachmentsMarkdown(m)
      const parts = [m.text || '', attachMd].filter(Boolean)
      return `### **${speaker}**\n\n${quote}${parts.join('\n\n')}`
    })
    .join('\n\n---\n\n')
  return header + body + '\n'
}

// Older gateway history can contain only the outbound blockquote, without its local reply ID.
export function prepareShareMessages(messages: ChatMessage[], hidden?: readonly string[]) {
  const excluded = new Set(hidden)
  const hiddenQuoteIds = new Set([...excluded].map(id => id.replace(/^grok_(u_)?/, '')))
  const hiddenSnippets = new Set(messages.filter(m => excluded.has(m.id)).flatMap(m => hiddenQuoteSnippets(m.text)))
  return messages.flatMap(message => {
    if (excluded.has(message.id) || !isHermesChatMessage(message)) return []
    let text = message.text
    let replyQuote = message.replyQuote
    if (excluded.size && message.role === 'user') {
      const embedded = /^> ([^\n]+)\n\n/.exec(text)
      const knownHidden = message.replyToId !== undefined && hiddenQuoteIds.has(message.replyToId)
      if (knownHidden || (!message.replyToId && replyQuote && hiddenSnippets.has(replyQuote))) replyQuote = undefined
      if (embedded && message.id.startsWith('hermes_') && !message.replyToId && !message.replyQuote &&
          hiddenSnippets.has(embedded[1]!)) {
        text = text.slice(embedded[0].length)
      }
    }
    if (!text.trim() && !message.attachments?.length && !message.media?.length) return []
    return [text === message.text && replyQuote === message.replyQuote ? message : { ...message, text, replyQuote }]
  })
}

type ShareScope = 'all' | 'focus'
type ShareSelection = { conversationKey: string; messageId?: string; scope: ShareScope; id: symbol }

function shareConversationKey(bot: Bot): string {
  return JSON.stringify([bot.id, bot.activeSessionId ?? bot.hermesSessionKey, bot.activeAccountId])
}

export function ShareConversationDialog({
  bot,
  messages,
  aroundMessages
}: {
  bot: Bot
  messages: ChatMessage[]
  aroundMessages?: ChatMessage[]
}) {
  const t = useT()
  const [previewCount, setPreviewCount] = useState(12)
  const [selection, setSelection] = useState<ShareSelection>()
  const currentShare = useRef<symbol>(undefined)
  const conversationKey = shareConversationKey(bot)
  const activeSelection = selection?.conversationKey === conversationKey ? selection : undefined
  const focusMessageId = activeSelection?.messageId
  const scope = activeSelection?.scope ?? 'all'
  const open = activeSelection !== undefined
  const scopeKey = hermesConversationScope(bot)
  const olderOffset = useBotStore(state =>
    !bot.hermesFace || bot.hermesProfileMissing || !bot.activeSessionId
      ? undefined
      : state.hermesHistoryOffsets[scopeKey]
  )
  const backfilled = useBotStore(state => state.hermesHistoryBackfilled[scopeKey])
  const loadEarlier = useBotStore(state => state.loadEarlierHermesChat)
  const needHistory = open && scope === 'all' && typeof olderOffset === 'number' && !backfilled
  const [historyError, setHistoryError] = useState<symbol>()
  const [historyRetry, setHistoryRetry] = useState(0)
  const { copy, copied: copiedMd, copyFailed } = useClipboardFeedback(activeSelection?.id)
  const hidden = usePrefsStore(s => s.hiddenHermesMessages[hermesConversationScope(bot)])

  useLayoutEffect(() => {
    const onOpen = (event: Event) => {
      const detail = (event as CustomEvent<OpenShareEventDetail>).detail
      if (!detail || detail.botId !== bot.id) return
      if (detail.conversationKey !== undefined && detail.conversationKey !== conversationKey) return
      const id = Symbol()
      currentShare.current = id
      setPreviewCount(12)
      setSelection({ conversationKey, messageId: detail.messageId, scope: detail.messageId ? 'focus' : 'all', id })
    }
    window.addEventListener('hermes-bot:open-share', onOpen)
    return () => {
      currentShare.current = undefined
      window.removeEventListener('hermes-bot:open-share', onOpen)
    }
  }, [bot.id, conversationKey])

  useEffect(() => {
    setSelection((previous) => previous?.conversationKey === conversationKey ? previous : undefined)
  }, [conversationKey])

  useEffect(() => {
    if (!needHistory || !activeSelection) return
    const { id } = activeSelection
    setHistoryError(undefined)
    void loadEarlier(bot.id, true)
      .then(() => {
        if (currentShare.current !== id) return
        const state = useBotStore.getState()
        if (typeof state.hermesHistoryOffsets[scopeKey] === 'number' && !state.hermesHistoryBackfilled[scopeKey]) {
          setHistoryError(id)
        }
      })
      .catch(() => {
        if (currentShare.current === id) setHistoryError(id)
      })
  }, [activeSelection, bot.id, historyRetry, loadEarlier, needHistory, scopeKey])

  const close = () => {
    currentShare.current = undefined
    setSelection(undefined)
  }

  const platform = getPlatform(bot.platformId)
  const locale = usePrefsStore((s) => s.locale)
  const intelligentUiEnabled = usePrefsStore((s) => s.hermesIntelligentUiEnabled)
  const isCurrentShare = () => {
    if (!activeSelection || currentShare.current !== activeSelection.id) return false
    const state = useBotStore.getState()
    const currentBot = state.bots.find((item) => item.id === state.selectedBotId)
    return currentBot !== undefined && shareConversationKey(currentBot) === conversationKey
  }

  const shareable = useMemo(() => open ? prepareShareMessages(messages, hidden) : [], [open, hidden, messages])
  const selectedMessages = useMemo(() => {
    if (scope === 'all') return shareable
    const source = aroundMessages?.some(message => message.id === focusMessageId) ? aroundMessages : messages
    const focused = source === messages ? shareable : prepareShareMessages(source, hidden)
    const index = source.findIndex(message => message.id === focusMessageId)
    const target = focused.find(message => message.id === focusMessageId)
    if (!target) return []
    const previous = focused.find(message => message.id === source[index - 1]?.id)
    return target.role === 'bot' && previous?.role === 'user' ? [previous, target] : [target]
  }, [shareable, focusMessageId, messages, scope, aroundMessages, hidden])
  const canExport = open && !needHistory && selectedMessages.length > 0

  const handleDownloadHtml = () => {
    if (!canExport || !isCurrentShare()) return
    const html = buildStandaloneShareHtml(bot, platform.name, selectedMessages, locale)
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' })
    const slug = bot.name.replace(/[^\p{L}\p{N}_-]+/gu, '-').replace(/^-|-$/g, '') || 'conversation'
    downloadBlob(blob, `${slug}-share.html`)
  }

  const handleCopyMarkdown = () => {
    if (!canExport || !isCurrentShare()) return
    void copy(buildShareMarkdown(bot, platform.name, selectedMessages, locale))
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => { if (!next) close() }}
      title={t('Share conversation')}
      className="w-[min(92vw,580px)]"
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <BotAvatar
              emoji={bot.emoji}
              seed={bot.id}
              hermesFace={bot.hermesFace}
              avatar={bot.avatar}
              avatarShape={bot.avatarShape}
              avatarColor={bot.avatarColor}
              avatarEyeColor={bot.avatarEyeColor}
              platformId={bot.platformId}
              size="sm"
            />
            <div>
              <p className="text-[13.5px] font-semibold text-ink">{bot.name}</p>
              <p className="text-[11.5px] text-ink-muted">
                {platform.name} · {t('Selected messages: {count}', { count: selectedMessages.length })}
                {scope === 'all' && backfilled && typeof olderOffset === 'number' && <> · {t('仍有更早消息可载入')}</>}
              </p>
            </div>
          </div>

          {focusMessageId && (
            <SegmentedControl<ShareScope>
              size="xs"
              value={scope}
              onValueChange={(scope) => {
                const id = Symbol()
                currentShare.current = id
                setPreviewCount(12)
                setSelection({ ...activeSelection, scope, id })
              }}
              options={[
                { value: 'focus', label: t('Current exchange') },
                { value: 'all', label: t('Entire conversation ({count})', { count: shareable.length }) }
              ]}
            />
          )}
        </div>

        {copyFailed && <p role="alert" className="text-xs text-status-error-ink">{t('无法复制 Markdown，请重试或下载分享页。')}</p>}
        {needHistory && (historyError === activeSelection?.id
          ? <Button size="sm" onClick={() => setHistoryRetry(value => value + 1)}>{t('重新加载完整会话')}</Button>
          : <p role="status" className="text-xs text-ink-muted">{t('正在加载完整会话…')}</p>)}
        <div className="max-h-[340px] overflow-y-auto rounded-2xl border border-line/80 bg-sunken/35 p-4">
          {selectedMessages.length === 0 ? (
            <p className="py-8 text-center text-[13px] text-ink-muted">
              {t(scope === 'focus' ? 'This message has no shareable text or is unavailable' : 'This conversation has no shareable messages')}
            </p>
          ) : (
            <div className="flex flex-col gap-3">
              {selectedMessages.slice(0, previewCount).map((m) => {
                const mine = m.role === 'user' && !m.botAuthor?.isBot
                return (
                  <div key={m.id} className={mine ? 'flex flex-col items-end' : 'flex flex-col items-start'}>
                    {m.botAuthor?.isBot && <span className="text-xs text-ink-secondary">{m.botAuthor.name}</span>}
                    {m.replyQuote && (
                      <div className="mb-1 max-w-[80%] truncate rounded-lg border border-line bg-surface px-2 py-0.5 text-[11px] text-ink-muted">
                        ↳ {m.replyQuote}
                      </div>
                    )}
                    {((m.attachments && m.attachments.length > 0) || (m.media && m.media.length > 0)) && (
                      <div className={mine ? 'mb-1 flex max-w-[82%] flex-wrap justify-end gap-1' : 'mb-1 flex max-w-[86%] flex-wrap gap-1'}>
                        {m.attachments?.map(att => (
                          <span key={att.id} className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface px-2 py-0.5 text-[11px] text-ink-secondary">
                            📎 {shareFilename(att.name, true) || 'file'} · {formatBytes(att.size)}
                          </span>
                        ))}
                        {m.media?.map((media, idx) => (
                          <span key={`${media.path}-${idx}`} className="inline-flex items-center gap-1 rounded-lg border border-line bg-surface px-2 py-0.5 text-[11px] text-ink-secondary">
                            📎 {shareMediaLabel(media)}{media.sizeLabel ? ` · ${media.sizeLabel}` : ''}
                          </span>
                        ))}
                      </div>
                    )}
                    {m.text && (
                      <div
                        className={
                          mine
                            ? 'max-w-[82%] rounded-2xl bg-bubble-user px-3.5 py-2 text-[13px] leading-5 text-main'
                            : 'max-w-[86%] rounded-2xl bg-surface px-3.5 py-2.5 text-[13px] leading-5 text-ink ring-1 ring-line/60'
                        }
                      >
                        {mine ? m.text : <MarkdownText text={m.text} intelligentUi={intelligentUiEnabled} />}
                      </div>
                    )}
                  </div>
                )
              })}
              {selectedMessages.length > previewCount && (
                <Button size="sm" onClick={() => setPreviewCount(n => n + 12)}>
                  {t('Continue preview ({count} remaining)', { count: selectedMessages.length - previewCount })}
                </Button>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={!canExport}
              onClick={handleCopyMarkdown}
            >
              {copiedMd ? <Check className="size-3.5 text-status-online" /> : <Copy className="size-3.5" />}
              {t(copiedMd ? 'Copied Markdown' : 'Copy Markdown')}
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!canExport}
              onClick={handleDownloadHtml}
            >
              <ArkExportDocSvg className="size-3.5" />
              {t('Download share page (.html)')}
            </Button>
          </div>
        </div>
      </div>
    </Dialog>
  )
}
