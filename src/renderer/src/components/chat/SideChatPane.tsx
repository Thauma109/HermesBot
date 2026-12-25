import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import {
  ArrowUp,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  CornerDownLeft,
  GitBranch,
  Sparkles,
  Square,
  X
} from 'lucide-react'
import { resolveHermesSystemNotice } from '@shared/hermesSystemNotices'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { getHermesBubbleStyle, getHermesComposerStyle } from '@/components/settings/HermesBubblePreferences'
import { ArkComposeNewSvg, ArkSideChatSvg } from '@/components/ui/ArkGlyphs'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { useClipboardFeedback } from '@/hooks/useClipboardFeedback'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { canSendFromAccount } from '@/lib/selectors'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { useSideChatStore, type SideChatMessage } from '@/store/sideChatStore'
import { hermesActionLabel } from './hermesChatPresentation'
import { MarkdownText } from './MarkdownText'
import { StreamingRevealViewport, useSmoothStreamText } from './StreamingTextReveal'
import { stabilizeStreamingMarkdown } from './streamingReveal'
import { SystemNoticeRow } from './SystemNoticeRow'
import { TypingIndicator } from './TypingIndicator'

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
  isLatest,
  onInsertToMain
}: {
  message: SideChatMessage
  botId: string
  isLatest: boolean
  onInsertToMain: (botId: string, text: string) => void
}) {
  const t = useT()
  const { copied, copy } = useClipboardFeedback(message.id)
  const isLive = Boolean(message.streaming)
  const { displayedText, isRevealing } = useSmoothStreamText(message.text, isLive, false)
  const renderedText = isRevealing ? stabilizeStreamingMarkdown(displayedText) : message.text
  const hasText = Boolean(message.text.trim())

  if (!hasText) return null

  return (
    <div className="group/side-msg flex flex-col items-start gap-1">
      <div className="chat-text max-w-[94%] min-w-9 rounded-[18px] bg-bubble px-3 py-[7px] text-[14px] leading-[21px] text-ink [overflow-wrap:anywhere]">
        <StreamingRevealViewport active={isRevealing}>
          <MarkdownText text={renderedText} />
        </StreamingRevealViewport>
      </div>

      {!isLive && (
        <div
          className={cn(
            'flex items-center gap-1 pt-0.5 transition-opacity group-hover/side-msg:opacity-100 group-focus-within/side-msg:opacity-100',
            isLatest || copied ? 'opacity-65' : 'opacity-0'
          )}
        >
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

  const bot = useBotStore((s) => (botId ? s.bots.find((b) => b.id === botId) : undefined))
  const account = useBotStore((s) => (accountId ? s.accounts[accountId] : undefined))
  const canSend = Boolean(bot && !bot.hermesProfileMissing && canSendFromAccount(account))
  const bubblePalette = usePrefsStore((s) => s.hermesBubblePalette)
  const userBubbleStyle = useMemo(() => (bot ? getHermesBubbleStyle(bubblePalette, bot) : undefined), [bubblePalette, bot])
  const actionStyle = useMemo(() => (bot ? getHermesComposerStyle(bubblePalette, bot) : undefined), [bubblePalette, bot])

  const [anchorExpanded, setAnchorExpanded] = useState(false)
  const [insertedToast, setInsertedToast] = useState(false)
  const insertedToastTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => () => {
    if (insertedToastTimer.current) clearTimeout(insertedToastTimer.current)
  }, [])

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
  const prevMsgCountRef = useRef(0)
  useEffect(() => {
    const scroller = scrollRef.current
    if (!scroller) return
    const appended = messages.length > prevMsgCountRef.current
    prevMsgCountRef.current = messages.length
    const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 120
    if (appended || nearBottom) {
      scroller.scrollTop = scroller.scrollHeight
    }
  }, [messages.length, lastMessageLen])

  const handleInsertToMain = useCallback((targetBotId: string, text: string) => {
    if (!targetBotId) return
    const store = useBotStore.getState()
    const needsSwitch = store.selectedBotId !== targetBotId || Boolean(store.selectedGroupChat)
    const dispatch = () => {
      window.dispatchEvent(new CustomEvent<InsertComposerTextDetail>(INSERT_COMPOSER_TEXT_EVENT, {
        detail: { botId: targetBotId, text }
      }))
    }
    if (needsSwitch) {
      store.selectBot(targetBotId)
      requestAnimationFrame(() => requestAnimationFrame(dispatch))
    } else {
      dispatch()
    }
    setInsertedToast(true)
    if (insertedToastTimer.current) clearTimeout(insertedToastTimer.current)
    insertedToastTimer.current = setTimeout(() => {
      insertedToastTimer.current = undefined
      setInsertedToast(false)
    }, 1800)
  }, [])

  const handleOpenInMain = useCallback(() => {
    if (!botId || !sessionId) return
    const store = useBotStore.getState()
    if (store.selectedBotId !== botId) store.selectBot(botId)
    void store.switchHermesSession(botId, sessionId)
    closeSideChat()
  }, [botId, sessionId, closeSideChat])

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

  const lastUserCreatedAt = useMemo(
    () => messages.findLast((m) => m.role === 'user')?.createdAt,
    [messages]
  )
  const waitingLabel = useMemo(() => {
    if (branching) return t('正在继承主对话上下文…')
    if (!streaming) return undefined
    const last = messages.at(-1)
    const runningTool = last?.role === 'assistant'
      ? last.tools?.findLast((call) => call.status === 'running' && call.toolType !== 'hermes-reasoning')
      : undefined
    if (runningTool) return hermesActionLabel(runningTool)
    if (last?.role === 'assistant' && last.text.trim()) return undefined
    return 'Thinking'
  }, [branching, streaming, messages, t])

  return (
    <div
      data-side-chat-pane=""
      className="flex h-full min-h-0 min-w-0 flex-col bg-main text-ink"
    >
      <PaneHeader className="justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <ArkSideChatSvg active className="size-4 shrink-0 text-ink-secondary" aria-hidden />
          <span className="shrink-0 text-[13.5px] font-semibold tracking-tight text-ink">{t('侧边追问')}</span>
          {bot && (
            <span className="truncate text-[12px] text-ink-muted">· {bot.name}</span>
          )}
        </div>

        <div className="no-drag flex shrink-0 items-center gap-0.5">
          {sessionId && (
            <IconButton
              label={t('切到主对话')}
              disabled={streaming}
              onClick={handleOpenInMain}
            >
              <ArrowUpRight />
            </IconButton>
          )}
          {(messages.length > 0 || anchor) && (
            <IconButton
              label={t('开启新侧边追问')}
              onClick={clearSideChat}
            >
              <ArkComposeNewSvg />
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
          <div className="mb-1 flex items-center gap-1.5 text-[11px] font-medium text-ink-secondary">
            <Sparkles className="size-3 shrink-0 text-accent-600" aria-hidden />
            <span className="shrink-0">{t('引用片段')}</span>
            {messages.length > 0 && (
              <span className="shrink-0 rounded-full bg-hover px-1.5 py-0.25 text-[10px] font-normal text-ink-muted">
                {contextMode === 'branch' ? t('继承完整上下文') : t('轻量片段')}
              </span>
            )}
            <div className="ml-auto flex shrink-0 items-center gap-1">
              {isLongQuote && (
                <button
                  type="button"
                  aria-expanded={anchorExpanded}
                  onClick={() => setAnchorExpanded((v) => !v)}
                  className="inline-flex h-5 items-center gap-0.5 rounded-md px-1.5 text-[11px] font-medium text-ink-muted transition-colors hover:bg-hover hover:text-ink"
                >
                  {anchorExpanded ? <ChevronUp className="size-3" aria-hidden /> : <ChevronDown className="size-3" aria-hidden />}
                  {anchorExpanded ? t('收起') : t('展开')}
                </button>
              )}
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
          </div>
          <div
            className={cn(
              anchorExpanded && 'max-h-[38vh] overflow-y-auto overscroll-contain pr-1'
            )}
          >
            <p
              className={cn(
                'whitespace-pre-wrap break-words text-[12px] leading-[1.45] text-ink-secondary',
                !anchorExpanded && 'line-clamp-3'
              )}
            >
              {quoteLines}
            </p>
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
        className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-y-auto px-3.5 py-3.5"
      >
        {messages.length === 0 ? (
          <div className="my-auto flex flex-col items-center gap-3 px-2 py-6 text-center">
            <ArkSideChatSvg className="size-6 text-ink-muted/70" aria-hidden />
            <div className="space-y-1">
              <p className="text-[13px] font-medium text-ink">
                {anchor ? t('围绕选中内容随手追问') : t('开启一段轻量侧边追问')}
              </p>
              <p className="text-[12px] leading-4.5 text-ink-muted">
                {t('独立子对话，不打断主对话')}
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
          messages.map((msg, idx) => {
            const sideRole = msg.role === 'user' ? 'user' : 'bot'
            const systemNotice = resolveHermesSystemNotice({ role: sideRole, text: msg.text })
            if (systemNotice) {
              return (
                <div key={msg.id} className="group/msg">
                  <SystemNoticeRow
                    message={{
                      id: msg.id,
                      botId: botId ?? '',
                      accountId: accountId ?? '',
                      role: sideRole,
                      text: msg.text,
                      createdAt: msg.createdAt,
                      systemNotice
                    }}
                    notice={systemNotice}
                  />
                </div>
              )
            }
            return msg.role === 'user' ? (
              <div key={msg.id} className="flex justify-end">
                <div
                  className={cn(
                    'chat-text max-w-[88%] min-w-9 whitespace-pre-wrap rounded-[18px] bg-bubble-user px-3 py-[7px] text-[14px] leading-[21px] font-normal [overflow-wrap:anywhere]',
                    userBubbleStyle ? 'text-ink' : 'text-[var(--color-bubble-user-ink)]'
                  )}
                  style={userBubbleStyle}
                >
                  {msg.text}
                </div>
              </div>
            ) : (
              <SideChatAssistantBubble
                key={msg.id}
                message={msg}
                botId={botId ?? ''}
                isLatest={idx === messages.length - 1}
                onInsertToMain={handleInsertToMain}
              />
            )
          })
        )}

        {bot && waitingLabel && (
          <TypingIndicator bot={bot} label={waitingLabel} startedAt={lastUserCreatedAt} />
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
      <div className="shrink-0 px-3 pt-1.5 pb-3">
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
              style={actionStyle}
              onClick={() => void stopStreaming()}
              className="composer-action press-icon mb-0.5 grid size-7 shrink-0 place-items-center rounded-full"
            >
              <Square className="size-3 fill-current" aria-hidden />
            </button>
          ) : (
            <button
              type="button"
              aria-label={t('发送侧边追问')}
              title={t('发送侧边追问')}
              disabled={!canSend || !draft.trim()}
              style={actionStyle}
              onClick={handleSubmit}
              className="composer-action press-icon mb-0.5 grid size-7 shrink-0 place-items-center rounded-full"
            >
              <ArrowUp className="size-3.5" strokeWidth={2.25} aria-hidden />
            </button>
          )}
        </div>
      </div>
    </div>
  )
})
