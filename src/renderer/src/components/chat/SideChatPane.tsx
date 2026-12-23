import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  ArrowUp,
  ArrowUpRight,
  BookmarkCheck,
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  CornerDownLeft,
  GitBranch,
  Loader2,
  MessageSquarePlus,
  RotateCcw,
  Sparkles,
  Square,
  Wrench,
  X
} from 'lucide-react'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { useClipboardFeedback } from '@/hooks/useClipboardFeedback'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { canSendFromAccount } from '@/lib/selectors'
import { useBotStore } from '@/store/botStore'
import { useSideChatStore, type SideChatMessage } from '@/store/sideChatStore'
import { MarkdownText } from './MarkdownText'
import { StreamingRevealViewport, useSmoothStreamText } from './StreamingTextReveal'
import { stabilizeStreamingMarkdown } from './streamingReveal'

export const INSERT_COMPOSER_TEXT_EVENT = 'hermes-bot:insert-composer-text'

export interface InsertComposerTextDetail {
  botId: string
  text: string
}

const QUICK_PROMPTS = [
  '解释这段内容',
  '举个通俗例子',
  '总结核心要点'
] as const

const SideChatAssistantBubble = memo(function SideChatAssistantBubble({
  message,
  botId,
  onInsertToMain
}: {
  message: SideChatMessage
  botId: string
  onInsertToMain: (botId: string, text: string) => void
}) {
  const t = useT()
  const { copied, copy } = useClipboardFeedback(message.id)
  const isLive = Boolean(message.streaming)
  const { displayedText, isRevealing } = useSmoothStreamText(message.text, isLive, false)
  const renderedText = isRevealing ? stabilizeStreamingMarkdown(displayedText) : message.text
  const hasTools = Boolean(message.tools?.length)
  const hasText = Boolean(message.text.trim())

  return (
    <div className="group/side-msg flex flex-col items-start gap-1.5">
      {hasTools && (
        <div className="flex flex-wrap items-center gap-1">
          {message.tools!.map((tool) => (
            <span
              key={tool.id}
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] ring-[0.5px] ring-ink/10',
                tool.status === 'running'
                  ? 'bg-composer text-ink-secondary'
                  : tool.status === 'errored'
                    ? 'bg-status-error/10 text-status-error-ink'
                    : 'bg-sunken/70 text-ink-muted'
              )}
            >
              {tool.status === 'running'
                ? <Loader2 className="size-2.5 animate-spin" aria-hidden />
                : <Wrench className="size-2.5" aria-hidden />}
              <span className="max-w-[160px] truncate">{tool.name}</span>
            </span>
          ))}
        </div>
      )}

      <div className="w-full min-w-0 text-[13.5px] leading-[1.6] text-ink">
        {hasText ? (
          <StreamingRevealViewport active={isRevealing}>
            <MarkdownText text={renderedText} />
          </StreamingRevealViewport>
        ) : isLive ? (
          <span role="status" className="inline-flex items-center gap-1.5 text-[12.5px] text-ink-secondary">
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
            {t('正在思考…')}
          </span>
        ) : null}
      </div>

      {!isLive && hasText && (
        <div className="flex items-center gap-1 pt-0.5 opacity-80 transition-opacity group-hover/side-msg:opacity-100">
          <button
            type="button"
            onClick={() => onInsertToMain(botId, message.text)}
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
          >
            <CornerDownLeft className="size-3" aria-hidden />
            {t('插入主输入框')}
          </button>
          <button
            type="button"
            onClick={() => void copy(message.text)}
            className="inline-flex h-6 items-center gap-1 rounded-md px-1.5 text-[11.5px] text-ink-secondary transition-colors hover:bg-hover hover:text-ink"
          >
            {copied ? <Check className="size-3 text-status-online" aria-hidden /> : <Copy className="size-3" aria-hidden />}
            {copied ? t('已复制') : t('复制')}
          </button>
        </div>
      )}
    </div>
  )
})

export const SideChatPane = memo(function SideChatPane() {
  const t = useT()
  const botId = useSideChatStore((s) => s.botId)
  const accountId = useSideChatStore((s) => s.accountId)
  const anchor = useSideChatStore((s) => s.anchor)
  const contextMode = useSideChatStore((s) => s.contextMode)
  const sessionId = useSideChatStore((s) => s.sessionId)
  const promoted = useSideChatStore((s) => s.promoted)
  const messages = useSideChatStore((s) => s.messages)
  const streaming = useSideChatStore((s) => s.streaming)
  const branching = useSideChatStore((s) => s.branching)
  const draft = useSideChatStore((s) => s.draft)
  const error = useSideChatStore((s) => s.error)
  const notice = useSideChatStore((s) => s.notice)
  const focusTick = useSideChatStore((s) => s.focusTick)

  const closeSideChat = useSideChatStore((s) => s.closeSideChat)
  const clearSideChat = useSideChatStore((s) => s.clearSideChat)
  const clearAnchor = useSideChatStore((s) => s.clearAnchor)
  const setContextMode = useSideChatStore((s) => s.setContextMode)
  const setDraft = useSideChatStore((s) => s.setDraft)
  const sendMessage = useSideChatStore((s) => s.sendMessage)
  const stopStreaming = useSideChatStore((s) => s.stopStreaming)
  const promoteSession = useSideChatStore((s) => s.promoteSession)

  const bot = useBotStore((s) => (botId ? s.bots.find((b) => b.id === botId) : undefined))
  const account = useBotStore((s) => (accountId ? s.accounts[accountId] : undefined))
  const canSend = Boolean(bot && !bot.hermesProfileMissing && canSendFromAccount(account))

  const [anchorExpanded, setAnchorExpanded] = useState(false)
  const [insertedToast, setInsertedToast] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    setAnchorExpanded(false)
  }, [anchor?.messageId, anchor?.quote])

  useEffect(() => {
    const field = inputRef.current
    if (!field) return
    field.focus({ preventScroll: true })
  }, [focusTick])

  useEffect(() => {
    const field = inputRef.current
    if (!field) return
    field.style.height = 'auto'
    field.style.height = `${Math.min(144, Math.max(36, field.scrollHeight))}px`
  }, [draft])

  const lastMessageLen = messages.at(-1)?.text.length ?? 0
  useEffect(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 140
    if (nearBottom || streaming) {
      scroller.scrollTop = scroller.scrollHeight
    }
  }, [messages.length, lastMessageLen, streaming])

  const handleInsertToMain = useCallback((targetBotId: string, text: string) => {
    window.dispatchEvent(new CustomEvent<InsertComposerTextDetail>(INSERT_COMPOSER_TEXT_EVENT, {
      detail: { botId: targetBotId, text }
    }))
    setInsertedToast(true)
    setTimeout(() => setInsertedToast(false), 1800)
  }, [])

  const handleOpenInMain = useCallback(async () => {
    if (!botId || !sessionId) return
    const savedId = await promoteSession()
    if (!savedId) return
    const store = useBotStore.getState()
    if (store.selectedBotId !== botId) store.selectBot(botId)
    void store.switchHermesSession(botId, savedId)
    closeSideChat()
  }, [botId, sessionId, promoteSession, closeSideChat])

  const handleSubmit = useCallback(() => {
    if (!canSend || streaming || !draft.trim()) return
    void sendMessage()
  }, [canSend, streaming, draft, sendMessage])

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      handleSubmit()
    } else if (event.key === 'Escape' && !draft.trim() && !streaming) {
      event.preventDefault()
      closeSideChat()
    }
  }

  const canSwitchContextMode = Boolean(anchor?.canBranch && messages.length === 0 && !streaming && !branching)
  const quoteLines = useMemo(() => (anchor?.quote ?? '').trim(), [anchor?.quote])
  const isLongQuote = quoteLines.length > 180 || quoteLines.split('\n').length > 3

  return (
    <div
      data-side-chat-pane=""
      className="flex h-full min-h-0 min-w-0 flex-col bg-main text-ink"
    >
      <PaneHeader className="justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <MessageSquarePlus className="size-4 shrink-0 text-accent-600" aria-hidden />
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-[13px] font-semibold text-ink">{t('侧边追问')}</span>
              {promoted && (
                <span className="inline-flex shrink-0 items-center gap-0.5 rounded-full bg-status-online/12 px-1.5 py-0.5 text-[10.5px] font-medium text-status-online">
                  <BookmarkCheck className="size-2.5" aria-hidden />
                  {t('已保留')}
                </span>
              )}
            </div>
            {bot && (
              <p className="truncate text-[11px] leading-3.5 text-ink-muted">{bot.name}</p>
            )}
          </div>
        </div>

        <div className="no-drag flex shrink-0 items-center gap-0.5">
          {sessionId && !promoted && (
            <IconButton
              label={t('保留到历史会话')}
              disabled={streaming}
              onClick={() => void promoteSession()}
            >
              <BookmarkPlus />
            </IconButton>
          )}
          {sessionId && promoted && (
            <IconButton
              label={t('切到主对话')}
              disabled={streaming}
              onClick={() => void handleOpenInMain()}
            >
              <ArrowUpRight />
            </IconButton>
          )}
          {(messages.length > 0 || anchor) && (
            <IconButton
              label={t('清空侧边对话')}
              onClick={clearSideChat}
            >
              <RotateCcw />
            </IconButton>
          )}
          <IconButton label={t('关闭侧边追问')} onClick={closeSideChat}>
            <X />
          </IconButton>
        </div>
      </PaneHeader>

      {/* Referenced snippet card + context mode switch */}
      {anchor && (
        <div className="shrink-0 border-b-[0.5px] border-ink/10 bg-sunken/35 px-3.5 py-2.5">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0 flex-1">
              <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-ink-secondary">
                <Sparkles className="size-3 shrink-0 text-accent-600" aria-hidden />
                <span>{t('引用片段')}</span>
                {messages.length > 0 && (
                  <span className="rounded-full bg-hover px-1.5 py-0.25 text-[10px] font-normal text-ink-muted">
                    {contextMode === 'branch' ? t('继承完整上下文') : t('轻量片段')}
                  </span>
                )}
              </div>
              <p
                className={cn(
                  'whitespace-pre-wrap break-words text-[12px] leading-[1.45] text-ink-secondary',
                  !anchorExpanded && 'line-clamp-3'
                )}
              >
                {quoteLines}
              </p>
              {isLongQuote && (
                <button
                  type="button"
                  onClick={() => setAnchorExpanded((v) => !v)}
                  className="mt-1 inline-flex items-center gap-0.5 text-[11px] font-medium text-ink-muted hover:text-ink"
                >
                  {anchorExpanded ? <ChevronUp className="size-3" aria-hidden /> : <ChevronDown className="size-3" aria-hidden />}
                  {anchorExpanded ? t('收起') : t('展开')}
                </button>
              )}
            </div>
            {messages.length === 0 && !streaming && (
              <button
                type="button"
                aria-label={t('移除引用')}
                title={t('移除引用')}
                onClick={clearAnchor}
                className="grid size-5 shrink-0 place-items-center rounded-md text-ink-muted hover:bg-hover hover:text-ink"
              >
                <X className="size-3" aria-hidden />
              </button>
            )}
          </div>

          {canSwitchContextMode && (
            <div className="mt-2 flex items-center gap-1 rounded-lg bg-hover/80 p-0.5">
              <button
                type="button"
                aria-pressed={contextMode === 'snippet'}
                onClick={() => setContextMode('snippet')}
                className={cn(
                  'flex flex-1 items-center justify-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors',
                  contextMode === 'snippet'
                    ? 'bg-surface text-ink shadow-soft'
                    : 'text-ink-secondary hover:text-ink'
                )}
              >
                {t('轻量片段')}
              </button>
              <button
                type="button"
                aria-pressed={contextMode === 'branch'}
                onClick={() => setContextMode('branch')}
                className={cn(
                  'flex flex-1 items-center justify-center gap-1 rounded-md px-2 py-1 text-[11.5px] font-medium transition-colors',
                  contextMode === 'branch'
                    ? 'bg-surface text-ink shadow-soft'
                    : 'text-ink-secondary hover:text-ink'
                )}
              >
                <GitBranch className="size-3" aria-hidden />
                {t('继承完整上下文')}
              </button>
            </div>
          )}
        </div>
      )}

      {/* Message stream */}
      <div
        ref={scrollRef}
        className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-3.5 py-4"
      >
        {messages.length === 0 ? (
          <div className="my-auto flex flex-col items-center gap-3 px-2 py-6 text-center">
            <div className="grid size-9 place-items-center rounded-full bg-sunken text-accent-600">
              <MessageSquarePlus className="size-4" aria-hidden />
            </div>
            <div className="space-y-1">
              <p className="text-[13px] font-medium text-ink">
                {anchor ? t('围绕选中内容随手追问') : t('开启一段轻量侧边追问')}
              </p>
              <p className="text-[12px] leading-4.5 text-ink-muted">
                {t('不会污染主对话上下文，关闭后默认自动清理')}
              </p>
            </div>
            {anchor && (
              <div className="mt-1 flex flex-wrap justify-center gap-1.5">
                {QUICK_PROMPTS.map((key) => {
                  const label = t(key)
                  return (
                    <Button
                      key={key}
                      size="sm"
                      disabled={!canSend || streaming}
                      onClick={() => void sendMessage(label)}
                      className="h-7 rounded-full bg-surface px-2.5 text-[12px] font-normal shadow-soft"
                    >
                      {label}
                    </Button>
                  )
                })}
              </div>
            )}
          </div>
        ) : (
          messages.map((msg) =>
            msg.role === 'user' ? (
              <div key={msg.id} className="flex justify-end">
                <div className="max-w-[88%] whitespace-pre-wrap break-words rounded-2xl rounded-br-sm bg-composer px-3 py-2 text-[13px] leading-[1.55] text-ink ring-[0.5px] ring-ink/8">
                  {msg.text}
                </div>
              </div>
            ) : (
              <SideChatAssistantBubble
                key={msg.id}
                message={msg}
                botId={botId ?? ''}
                onInsertToMain={handleInsertToMain}
              />
            )
          )
        )}

        {branching && (
          <p role="status" className="inline-flex items-center gap-1.5 text-[12px] text-ink-secondary">
            <Loader2 className="size-3.5 animate-spin" aria-hidden />
            {t('正在继承主对话上下文…')}
          </p>
        )}
      </div>

      {/* Status & Error banner */}
      {(error || notice || insertedToast) && (
        <div className="shrink-0 px-3.5 pb-1.5">
          {error && (
            <p role="alert" className="rounded-lg bg-status-error/10 px-2.5 py-1.5 text-[12px] text-status-error-ink">
              {t(error)}
            </p>
          )}
          {!error && (insertedToast || notice) && (
            <p role="status" className="rounded-lg bg-sunken px-2.5 py-1.5 text-[12px] text-ink-secondary">
              {insertedToast ? t('已插入主对话输入框') : t(notice!)}
            </p>
          )}
        </div>
      )}

      {/* Compact Composer */}
      <div className="shrink-0 border-t-[0.5px] border-ink/10 p-3">
        {!canSend && (
          <p role="status" className="mb-2 text-[11.5px] text-ink-muted">
            {t('当前 Bot 未连接，恢复连接后即可发送侧边追问')}
          </p>
        )}
        <div className="flex items-end gap-1.5 rounded-2xl bg-composer px-2.5 py-1.5 ring-[0.5px] ring-ink/12 transition-colors focus-within:ring-ink/25">
          <textarea
            ref={inputRef}
            data-side-chat-composer=""
            rows={1}
            value={draft}
            disabled={!canSend}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={anchor ? t('就选中内容继续提问…') : t('输入侧边追问…')}
            aria-label={t('侧边追问输入框')}
            className="max-h-36 min-h-[36px] flex-1 resize-none bg-transparent py-1.5 text-[13px] leading-5 text-ink placeholder:text-ink-muted focus:outline-none disabled:cursor-not-allowed disabled:opacity-60"
          />
          {streaming ? (
            <button
              type="button"
              aria-label={t('停止侧边回复')}
              title={t('停止侧边回复')}
              onClick={() => void stopStreaming()}
              className="mb-0.5 grid size-7 shrink-0 place-items-center rounded-full bg-ink text-main transition-opacity hover:opacity-90"
            >
              <Square className="size-3 fill-current" aria-hidden />
            </button>
          ) : (
            <button
              type="button"
              aria-label={t('发送侧边追问')}
              title={t('发送侧边追问')}
              disabled={!canSend || !draft.trim()}
              onClick={handleSubmit}
              className="mb-0.5 grid size-7 shrink-0 place-items-center rounded-full bg-ink text-main transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-30"
            >
              <ArrowUp className="size-3.5" aria-hidden />
            </button>
          )}
        </div>
        <div className="mt-1.5 flex items-center justify-between px-1 text-[11px] text-ink-muted">
          <span>{promoted ? t('已保留到历史会话') : t('关闭后默认自动清理')}</span>
          <span>{t('Enter 发送 · Shift+Enter 换行')}</span>
        </div>
      </div>
    </div>
  )
})
