import { parseHermesStoredRowId } from '@shared/hermesChatVisibility'
import { chatRowKey } from './useChatWindow'
import { chatQuoteSnippet } from './chatQuoteSnippet'
import { useClipboardFeedback } from '@/hooks/useClipboardFeedback'
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { AlertCircle, Check, ChevronDown, ChevronUp, Clock3, Copy, CornerDownRight, Ellipsis, EyeOff, GitBranch, Loader2, Maximize2, MessageSquarePlus, Pencil, RotateCw, Square, Undo2, Volume2 } from 'lucide-react'
import { cn } from '@/lib/cn'
import { formatClock } from '@/lib/format'
import { canSendFromAccount } from '@/lib/selectors'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore } from '@/store/prefsStore'
import { useSideChatStore } from '@/store/sideChatStore'
import { hermesLoginVersion, onHermesLoginChange } from '@/store/hermesLogin'
import { ConfigRetry } from './ConfigRetry'
import { dashboardTextError, hermesReplayText } from '@/store/hermesMessageText'
import { ATTACHMENTS_LOST_TEXT, deliveryForDisplay, hasLostAttachments, HERMES_STEER_UNCONFIRMED_TEXT, isNonRetryableHermesNotice, SEND_STILL_PENDING_TEXT } from '@/store/delivery'
import type { Bot, ChatMessage } from '@/types'
import { ArkExportDocSvg } from '@/components/ui/ArkGlyphs'
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/Menu'
import { chatSearchOffsets } from './hermesChatPresentation'
import { longMessagePreview } from './longMessagePreview'
import { hasIntelligentUiFence } from './markdownRenderer'
import { MarkdownText } from './MarkdownText'
import { StreamingRevealViewport, useSmoothStreamText } from './StreamingTextReveal'
import { stabilizeStreamingMarkdown } from './streamingReveal'
import { MediaPreview, UserAttachmentItem } from './MediaPreview'
import type { NativeDocumentTarget } from './NativeDocumentDialog'
import type { OpenShareEventDetail } from './ShareConversationDialog'
import type { HermesSpeechState } from './useHermesSpeech'
import { t, useT } from '@/lib/i18n'

type QueuedMessageAction = 'next' | 'stop-and-send' | 'cancel'

interface MessageBubbleProps {
  message: ChatMessage
  botPlatform?: Bot['platformId']
  hasHermesFace?: boolean
  botActiveSessionId?: string | null
  botProfileMissing?: boolean
  canWriteGateway?: boolean
  /** First bubble of a run from the same sender (gets the tail corner). */
  isFirstInRun: boolean
  /** Last bubble of a run (shows the meta line). */
  isLastInRun: boolean
  bubbleStyle?: CSSProperties
  speech?: HermesSpeechState
  onToggleSpeech?: (message: ChatMessage) => void
  /** Shown in the meta line when a bot has several accounts. */
  accountLabel?: string
  onRetry?: (messageId: string, fallback?: 'current-settings') => void
  onQueueAction?: (messageId: string, action: QueuedMessageAction) => void
  retainEditingRow?: (key: string) => () => void
  onBeginEditQueued?: (messageId: string) => string | undefined
  onEditQueued?: (messageId: string, newText: string) => Promise<boolean> | boolean
  canRegenerate?: boolean
  typing?: boolean
  /** True while this specific assistant message is actively receiving streamed chunks. */
  streaming?: boolean
  onHide?: (messageId: string) => void
  searchMatch?: string
  onToggleText?: () => void
}

function ExpandableMessageText({ preview, searchMatch, onToggle, children }: {
  preview: string
  searchMatch?: string
  onToggle?: () => void
  children: ReactNode
}) {
  const contentId = useId()
  const [expanded, setExpanded] = useState(false)
  const needle = searchMatch?.trim().toLowerCase()
  const revealMatch = Boolean(needle && !chatSearchOffsets(preview, needle))
  const showingFullText = expanded || revealMatch
  // Reveal before the transcript measures the match, then keep this row open after focus is cleared.
  useLayoutEffect(() => {
    if (revealMatch) setExpanded(true)
  }, [revealMatch])

  return (
    <>
      <div id={contentId} data-long-message-text="">
        {showingFullText ? children : <>{preview}<span aria-hidden>…</span></>}
      </div>
      <button type="button" aria-expanded={showingFullText} aria-controls={contentId}
        className="mt-2 inline-flex items-center gap-1 rounded px-0.5 py-0.5 text-xs font-medium text-current underline-offset-4 hover:underline focus-visible:underline"
        onClick={() => {
          onToggle?.()
          setExpanded(!showingFullText)
        }}>
        {showingFullText ? <ChevronUp className="size-3.5" aria-hidden /> : <ChevronDown className="size-3.5" aria-hidden />}
        {showingFullText ? t('收起全文') : t('展开全文')}
      </button>
    </>
  )
}

function DeliveryState({ message, onRetry, botActiveSessionId }: Pick<MessageBubbleProps, 'message' | 'onRetry' | 'botActiveSessionId'>) {
  switch (deliveryForDisplay(message)) {
    case 'queued':
    case 'sending':
      return (
        <span className="inline-flex items-center gap-1">
          <Clock3 className="size-3" aria-hidden /> {message.delivery === 'queued' ? (message.error ? t(message.error) : t('排队发送中…')) : t('Sending…')}
        </span>
      )
    case 'accepted':
      return (
        <span className="inline-flex items-center gap-1">
          <Loader2 className="size-3 animate-spin" aria-hidden /> {t('Delivered · replying')}
        </span>
      )
    case 'failed': {
      const needsAttachments = hasLostAttachments(message)
      const reason = message.error === HERMES_STEER_UNCONFIRMED_TEXT
        ? t('消息未送达')
        : (message.error ? t(message.error) : t('Not sent'))
      return (
        <span className="inline-flex items-center gap-1.5 text-status-error-ink">
          <AlertCircle className="size-3 shrink-0" aria-hidden />
          <span>{reason}{needsAttachments && message.error !== ATTACHMENTS_LOST_TEXT && ` · ${t(ATTACHMENTS_LOST_TEXT)}`}</span>
          {onRetry && !needsAttachments && (message.hermesRejectedSetting ? (
            <ConfigRetry key={JSON.stringify([message.accountId, botActiveSessionId, message.id])}
              message={message} botActiveSessionId={botActiveSessionId} onRetry={onRetry} />
          ) : (
            <button
              type="button"
              onClick={() => onRetry(message.id)}
              className="inline-flex items-center gap-1 rounded px-1 font-medium underline-offset-2 hover:underline"
            >
              <RotateCw className="size-3" aria-hidden /> {t('Retry')}
            </button>
          ))}
        </span>
      )
    }
    case 'no-reply': {
      return (
        <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-status-attention-ink">
          <AlertCircle className="size-3" aria-hidden />
          <span>{message.error ? t(message.error) : t('Delivered, but no reply')}</span>
          {onRetry && message.error !== SEND_STILL_PENDING_TEXT && !isNonRetryableHermesNotice(message.error) && !hasLostAttachments(message) && (
            <button
              type="button"
              onClick={() => onRetry(message.id)}
              title={t('Sends the same message again')}
              className="inline-flex shrink-0 items-center gap-1 rounded px-1 font-medium underline underline-offset-2"
            >
              <RotateCw className="size-3" aria-hidden /> {t('Send again')}
            </button>
          )}
        </span>
      )
    }
    case 'sent':
      return <Check className="size-3" aria-label={t('Sent')} />
    default:
      return null
  }
}

/** One-line gist of a bot-to-bot relay: the transcript shows this instead of the whole handoff. */
export function relayPreview(text: string): string {
  const line = text.split('\n').map(part => part.trim()).find(part => part.length > 0) ?? ''
  return line.length > 96 ? `${line.slice(0, 96)}…` : line
}

export const MessageBubble = memo(function MessageBubble({
  message,
  botPlatform: botPlatformProp,
  hasHermesFace: hasHermesFaceProp,
  botActiveSessionId: botActiveSessionIdProp,
  botProfileMissing: botProfileMissingProp,
  canWriteGateway: canWriteGatewayProp,
  isFirstInRun,
  isLastInRun,
  bubbleStyle,
  speech,
  onToggleSpeech,
  accountLabel,
  onRetry,
  onQueueAction,
  retainEditingRow,
  onBeginEditQueued,
  onEditQueued,
  canRegenerate = false,
  typing = false,
  streaming = false,
  onHide,
  searchMatch,
  onToggleText
}: MessageBubbleProps) {
  const t = useT()
  const isBotRelay = Boolean(message.botAuthor?.isBot)
  const mine = message.role === 'user' && !isBotRelay
  const textPreview = useMemo(() => mine ? longMessagePreview(message.text) : undefined, [mine, message.text])
  const speechActive = speech?.phase === 'loading' || speech?.phase === 'playing'
  const speechLabel = speech?.phase === 'loading' ? t('取消朗读') : speechActive ? t('停止朗读') : t('朗读')
  const userStyle = mine && message.delivery !== 'failed' ? bubbleStyle : undefined
  const needsBotFallback =
    botPlatformProp === undefined ||
    hasHermesFaceProp === undefined ||
    botActiveSessionIdProp === undefined ||
    botProfileMissingProp === undefined
  const fallbackMeta = useBotStore((s) => {
    if (!needsBotFallback) return ''
    const found = s.bots.find((b) => b.id === message.botId)
    if (!found) return '\0\0\0'
    const face = found.activeAccountId === message.accountId && Boolean(found.hermesFace) ? '1' : '0'
    const missing = found.hermesProfileMissing ? '1' : '0'
    return `${found.platformId ?? ''}\0${face}\0${found.activeSessionId ?? ''}\0${missing}`
  })
  const fallbackParts = needsBotFallback ? fallbackMeta.split('\0') : undefined
  const botPlatform = botPlatformProp ?? ((fallbackParts?.[0] || undefined) as Bot['platformId'] | undefined)
  const hasHermesFace = hasHermesFaceProp ?? (fallbackParts?.[1] === '1')
  const botActiveSessionId = botActiveSessionIdProp !== undefined
    ? (botActiveSessionIdProp ?? undefined)
    : (fallbackParts?.[2] || undefined)
  const botProfileMissing = botProfileMissingProp ?? (fallbackParts?.[3] === '1')
  const fallbackCanWriteGateway = useBotStore((s) => {
    if (canWriteGatewayProp !== undefined) return true
    const account = s.accounts[message.accountId]
    return account ? canSendFromAccount(account) : true
  })
  const canWriteGateway = canWriteGatewayProp ?? fallbackCanWriteGateway
  const hermes = botPlatform === 'hermes'
  const throughMessageId = parseHermesStoredRowId(message.id)
  const canBranchSession = Boolean(
    hermes &&
    hasHermesFace &&
    canWriteGateway &&
    !botProfileMissing &&
    botActiveSessionId &&
    !botActiveSessionId.startsWith('draft_') &&
    message.delivery !== 'queued' &&
    message.delivery !== 'sending' &&
    message.delivery !== 'accepted' &&
    message.delivery !== 'failed'
  )
  const media = message.media ?? []
  const hermesImages = useMemo(
    () => (hasHermesFace ? { accountId: message.accountId, sessionId: botActiveSessionId } : undefined),
    [hasHermesFace, message.accountId, botActiveSessionId]
  )
  const [menuOpen, setMenuOpen] = useState(false)
  const [relayOpen, setRelayOpen] = useState(false)
  const revealRelay = isBotRelay && Boolean(searchMatch)
  const relayExpanded = relayOpen || revealRelay
  // Keep the highlighted text mounted after the transcript clears its focus target.
  useLayoutEffect(() => {
    if (revealRelay) setRelayOpen(true)
  }, [revealRelay])
  const [menuPoint, setMenuPoint] = useState<{ x: number; y: number }>()
  const [menuRevision, setMenuRevision] = useState(0)
  const dismissMenuForInput = () => {
    // Radix closes after onSelect. Retire the fading menu now so its pointer
    // leave handler cannot steal the first keystroke from the next input.
    setMenuOpen(false)
    setMenuPoint(undefined)
    setMenuRevision(value => value + 1)
  }
  const [branching, setBranching] = useState(false)
  const branchingRef = useRef(false)
  const [editingMode, setEditingMode] = useState<'rewind' | 'queued' | null>(null)
  const inlineEditRef = useRef<HTMLTextAreaElement>(null)
  const startingInlineEdit = useRef(false)
  // Opening and saving can both be triggered twice before the next render.
  const activeEdit = useRef<{ submitting: boolean } | undefined>(undefined)
  const [editDraft, setEditDraft] = useState('')
  const [editSubmitting, setEditSubmitting] = useState(false)
  const [editError, setEditError] = useState<string>()
  const [queuedEditNotice, setQueuedEditNotice] = useState<string>()
  const [rewindConfirmOpen, setRewindConfirmOpen] = useState(false)
  const [rewinding, setRewinding] = useState(false)
  const [rewindError, setRewindError] = useState<string>()
  const cancelRewindRef = useRef<HTMLButtonElement>(null)
  const [regenerating, setRegenerating] = useState(false)
  const { copyFailed, copy } = useClipboardFeedback(message.id)

  const closeInlineEdit = () => {
    activeEdit.current = undefined
    startingInlineEdit.current = false
    setEditingMode(null)
    setEditDraft('')
    setEditError(undefined)
    setEditSubmitting(false)
  }
  const cancelInlineEdit = () => {
    if (!activeEdit.current?.submitting) closeInlineEdit()
  }

  // Only the bubble with an active action needs to watch login changes.
  const [actionLogin, setActionLogin] = useState<number>()
  const actionActive = editingMode !== null || rewindConfirmOpen || regenerating
  const currentLogin = () => actionLogin === hermesLoginVersion(message.accountId)
  useLayoutEffect(() => {
    if (!actionActive) return
    const reset = () => {
      setActionLogin(undefined)
      if (editingMode !== null) closeInlineEdit()
      setRewindConfirmOpen(false)
      setRewinding(false)
      setRewindError(undefined)
      setRegenerating(false)
    }
    if (actionLogin !== hermesLoginVersion(message.accountId)) return reset()
    return onHermesLoginChange(changed => {
      if (changed(message.accountId)) reset()
    })
  }, [message.accountId, actionLogin, actionActive, editingMode])

  const rowKey = chatRowKey(message)
  useLayoutEffect(() => {
    if (editingMode !== null) return retainEditingRow?.(rowKey)
  }, [editingMode, retainEditingRow, rowKey])

  useEffect(() => {
    if (editingMode === 'queued' && message.delivery !== 'queued') {
      closeInlineEdit()
      setQueuedEditNotice(t('该排队消息已发出或取消'))
    }
  }, [editingMode, message.delivery, t])

  const restoreInlineFocus = () => {
    const active = typeof document !== 'undefined' ? document.activeElement : null
    // Only recover focus lost to the closing menu, never a new interaction.
    if (active && active !== document.body && !active.closest?.('[role="menu"][data-state="closed"]')) return
    inlineEditRef.current?.focus?.({ preventScroll: true })
  }

  useLayoutEffect(() => {
    const el = inlineEditRef.current
    if (editingMode === null || !el) return
    el.focus?.({ preventScroll: true })
    const len = el.value?.length ?? 0
    el.setSelectionRange?.(len, len)
    // Radix may release its FocusScope after the editor opens. Only the initial
    // focus above should place the caret, even if the user starts typing immediately.
    const timer = globalThis.setTimeout(restoreInlineFocus, 0)
    const raf = typeof globalThis.requestAnimationFrame === 'function'
      ? globalThis.requestAnimationFrame(restoreInlineFocus)
      : undefined
    return () => {
      globalThis.clearTimeout(timer)
      if (raf !== undefined && typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(raf)
      }
    }
  }, [editingMode])

  const hasAttachmentsOrMedia = Boolean(message.attachments?.length || message.media?.length)
  const canRewindSession = Boolean(canBranchSession && !typing)
  const canEditAndResend = Boolean(mine && canRewindSession && throughMessageId !== undefined && !hasAttachmentsOrMedia)
  const canRewindHere = Boolean(mine && canRewindSession && throughMessageId !== undefined)
  const canRegenerateReply = Boolean(message.role === 'bot' && !isBotRelay && canRewindSession && canRegenerate)

  const startInlineEdit = (mode: 'rewind' | 'queued') => {
    if (activeEdit.current) return
    const text = mode === 'queued' ? onBeginEditQueued?.(message.id) : hermesReplayText(message)
    if (text === undefined) {
      setQueuedEditNotice(t('该排队消息已发出或取消'))
      return
    }
    activeEdit.current = { submitting: false }
    setActionLogin(hermesLoginVersion(message.accountId))
    if (mode === 'rewind') {
      startingInlineEdit.current = true
      dismissMenuForInput()
    }
    setEditDraft(text)
    setEditError(undefined)
    setQueuedEditNotice(undefined)
    setEditingMode(mode)
  }

  const submitInlineEdit = async () => {
    const trimmed = editDraft.trim()
    const edit = activeEdit.current
    const current = () => activeEdit.current === edit && currentLogin()
    if (!trimmed || !edit || edit.submitting || !current()) return
    if (editingMode === 'queued' && message.delivery !== 'queued') {
      closeInlineEdit()
      setQueuedEditNotice(t('该排队消息已发出或取消'))
      return
    }
    const reason = hasHermesFace && dashboardTextError({
      text: editDraft, replyQuote: editingMode === 'queued' ? message.replyQuote : undefined
    })
    if (reason) {
      setEditError(t(reason))
      inlineEditRef.current?.focus?.({ preventScroll: true })
      return
    }
    setEditError(undefined)
    edit.submitting = true
    setEditSubmitting(true)
    try {
      let ok = false
      if (editingMode === 'queued' && onEditQueued) {
        ok = await Promise.resolve(onEditQueued(message.id, editDraft))
        if (!current()) return
        if (!ok) {
          setEditError(t('该排队消息已发出、取消或内容无效，无法保存'))
        }
      } else if (editingMode === 'rewind' && throughMessageId !== undefined) {
        let blockedReason: string | undefined
        ok = await useBotStore.getState().editAndResendHermesMessage?.(
          message.botId, throughMessageId, editDraft, reason => { blockedReason = reason }
        ) ?? false
        if (!current()) return
        if (!ok) {
          const fallback = blockedReason || useBotStore.getState().chatActionErrors[message.botId]
          setEditError(fallback ? t(fallback) : t('编辑并重发失败，请重试'))
        }
      }
      if (ok) closeInlineEdit()
    } catch (error) {
      if (current()) setEditError(error instanceof Error ? t(error.message) : t('保存失败，请重试'))
    } finally {
      if (current()) {
        edit.submitting = false
        setEditSubmitting(false)
      }
    }
  }

  const confirmRewindHere = async () => {
    if (!canRewindHere || throughMessageId === undefined || rewinding || !currentLogin()) return
    setRewindError(undefined)
    setRewinding(true)
    try {
      let blockedReason: string | undefined
      const result = await useBotStore.getState().rewindHermesSession?.(
        message.botId, throughMessageId, reason => { blockedReason = reason }
      )
      if (!currentLogin()) return
      if (result) {
        setRewindConfirmOpen(false)
        setRewindError(undefined)
      } else {
        const fallback = blockedReason || useBotStore.getState().chatActionErrors[message.botId]
        setRewindError(fallback ? t(fallback) : t('回退会话失败，请重试'))
      }
    } catch (error) {
      if (currentLogin()) setRewindError(error instanceof Error ? t(error.message) : t('回退会话失败，请重试'))
    } finally {
      if (currentLogin()) setRewinding(false)
    }
  }

  const regenerateReply = async () => {
    if (!canRegenerateReply || regenerating) return
    const login = hermesLoginVersion(message.accountId)
    setActionLogin(login)
    setRegenerating(true)
    try {
      await useBotStore.getState().regenerateHermesMessage?.(message.botId, message.id)
    } finally {
      if (login === hermesLoginVersion(message.accountId)) setRegenerating(false)
    }
  }

  const openDocument = useCallback((target: NativeDocumentTarget) => {
    useBotStore.getState().setActiveDocument({
      ...target,
      platformId: target.platformId ?? botPlatform
    })
  }, [botPlatform])

  const onFileLinkClick = useCallback((path: string, label: string) => {
    openDocument({
      accountId: message.accountId,
      title: label || path.split('/').pop() || 'Document',
      sessionId: botActiveSessionId,
      replyId: message.id,
      path
    })
  }, [openDocument, message.accountId, message.id, botActiveSessionId])

  const canAuthorizeReplyFiles = Boolean(
    hasHermesFace &&
    message.delivery !== 'queued' &&
    message.delivery !== 'sending' &&
    message.delivery !== 'failed'
  )

  const openReplyInReader = () => {
    const reportTitleMatch = /^(?:---[\s\S]*?---\s*)?#+\s+(.+)$/m.exec(message.text)
    const reportTitle = reportTitleMatch?.[1]?.replace(/[*`]/g, '').trim() || t('回复正文')
    openDocument({
      accountId: message.accountId,
      title: reportTitle,
      markdown: message.text,
      sessionId: botActiveSessionId,
      mimeType: 'text/markdown',
      replyId: canAuthorizeReplyFiles ? message.id : undefined,
      presentation: 'pane',
      hermesImages
    })
  }

  const openShareDialog = () => {
    const bot = useBotStore.getState().bots.find((item) => item.id === message.botId)
    window.dispatchEvent(new CustomEvent<OpenShareEventDetail>('hermes-bot:open-share', {
      detail: {
        botId: message.botId,
        messageId: message.id,
        conversationKey: bot ? JSON.stringify([bot.id, bot.activeSessionId ?? bot.hermesSessionKey, bot.activeAccountId]) : undefined
      }
    }))
  }

  const copyMessageText = () => {
    if (!message.text) return
    void copy(message.text)
  }

  const branchFromHere = () => {
    const store = useBotStore.getState()
    if (!canBranchSession || throughMessageId === undefined || branchingRef.current || store.creatingHermesSessions?.[message.botId]) return
    const fn = store.branchHermesSession
    if (typeof fn !== 'function') return
    branchingRef.current = true
    setBranching(true)
    void Promise.resolve(fn(message.botId, { throughMessageId }))
      .catch(() => {})
      .finally(() => {
        branchingRef.current = false
        setBranching(false)
      })
  }

  const openInSideChat = () => {
    if (!message.text.trim()) return
    const botState = useBotStore.getState()
    if (botState.activeDocument) botState.setActiveDocument(null)
    useSideChatStore.getState().openSideChat({
      botId: message.botId,
      accountId: message.accountId,
      anchor: {
        messageId: message.id,
        storedRowId: throughMessageId,
        quote: message.text.trim(),
        messageText: message.text,
        role: message.role,
        sourceSessionId: botActiveSessionId && !botActiveSessionId.startsWith('draft_') ? botActiveSessionId : undefined,
        canBranch: Boolean(canBranchSession && throughMessageId !== undefined)
      }
    })
  }

  const quoting = useRef(false)
  const quoteReplyMessage = () => {
    quoting.current = true
    const entryId = message.id.replace(/^grok_(u_)?/, '')
    const quote = chatQuoteSnippet(message.text)
    useBotStore.getState().setReplyTarget(message.botId, {
      messageId: message.id,
      entryId,
      quote,
      role: message.role
    })
    // Release the menu focus trap before the composer handles the event.
    flushSync(dismissMenuForInput)
    window.dispatchEvent(new CustomEvent('hermes-bot:focus-composer'))
  }

  const remoteImages = media.filter(part => part.kind === 'image').length
  const allImagesRestored = remoteImages > 0 && remoteImages === message.attachments?.filter(file => file.mimeType.startsWith('image/')).length
  const attachments = hermes ? message.attachments?.filter(file =>
    !(allImagesRestored && file.mimeType.startsWith('image/')) && !media.some(part => part.name === file.name)) : message.attachments
  const mediaPreview = media.length > 0 && <MediaPreview parts={media} accountId={message.accountId} onOpenDoc={openDocument}
    resizable={hermes} sessionId={hermes ? botActiveSessionId : undefined} messageId={message.id} alignEnd={mine} />
  const hermesIntelligentUiEnabled = usePrefsStore((s) => s.hermesIntelligentUiEnabled)
  const intelligentUiActive = Boolean(!mine && hermesIntelligentUiEnabled)
  const hasIntelligentUi = intelligentUiActive && hasIntelligentUiFence(message.text)
  const onSendIntelligentUiPrompt = useCallback(
    (prompt: string) => {
      if (!prompt.trim() || !canWriteGateway) return
      void useBotStore.getState().sendMessage(message.botId, prompt, undefined, true)
    },
    [message.botId, canWriteGateway]
  )
  const isLiveStreaming = Boolean(streaming && !mine && !isBotRelay && textPreview === undefined && !searchMatch)
  const { displayedText, isRevealing } = useSmoothStreamText(message.text, isLiveStreaming, intelligentUiActive)
  const renderedMarkdownText = isRevealing ? stabilizeStreamingMarkdown(displayedText) : message.text
  const fullText = (
    <StreamingRevealViewport active={isRevealing}>
      <MarkdownText
        text={renderedMarkdownText}
        hermesImages={hermesImages}
        assistantMessageId={canAuthorizeReplyFiles ? message.id : undefined}
        contrastBubble={Boolean(mine && message.delivery !== 'failed' && (!userStyle || Boolean(userStyle.color)))}
        suppressWorkspaceImages={media.length > 0}
        onFileLinkClick={onFileLinkClick}
        intelligentUi={intelligentUiActive}
        onSendPrompt={canWriteGateway ? onSendIntelligentUiPrompt : undefined}
      />
    </StreamingRevealViewport>
  )
  const canSpeak = Boolean(onToggleSpeech && message.role === 'bot' && !isBotRelay && message.text.trim())
  const hasAttachments = Boolean(attachments?.length)
  const textBubbleRendered = Boolean(message.text && (!isBotRelay || relayExpanded))
  const delivery = deliveryForDisplay(message)
  const hasDeliveryNotice = delivery === 'queued' || delivery === 'failed' || delivery === 'no-reply'
  const showFooter = isLastInRun || hasDeliveryNotice || delivery === 'sending' || !mine
  // Intermediate bubbles in a same-sender user run omit the footer row to keep run spacing tight;
  // anchor the menu button right beside the bubble's bottom-left edge instead of the far row edge.
  const midRunAnchor = showFooter
    ? undefined
    : textBubbleRendered ? 'bubble'
    : hasAttachments ? 'attachments'
    : mediaPreview && hermes ? 'media'
    : 'row'
  const hasMenuActions = Boolean(
    message.text || canBranchSession || canEditAndResend || canRewindHere || canRegenerateReply || canSpeak || onHide
  )
  const messageMenu = hasMenuActions && (
    <Menu open={menuOpen} onOpenChange={open => {
      setMenuOpen(open)
      if (open) {
        quoting.current = false
        startingInlineEdit.current = false
      } else {
        setMenuPoint(undefined)
      }
    }}>
      <MenuTrigger asChild>
        <button
          type="button"
          aria-label={t('消息菜单')}
          title={t('消息菜单')}
          className={cn(
            'grid size-5 shrink-0 place-items-center rounded-full text-ink-secondary opacity-0 transition-colors focus-visible:opacity-100 hover:bg-hover hover:text-ink group-hover/msg:opacity-100',
            menuOpen && 'bg-hover text-ink opacity-100',
            menuPoint
              ? 'pointer-events-none fixed z-10 !size-px !opacity-0'
              : !showFooter && 'absolute right-full bottom-0.5 z-10 mr-1.5'
          )}
          style={menuPoint ? { left: menuPoint.x, top: menuPoint.y } : undefined}
        ><Ellipsis className="size-3.5" aria-hidden /></button>
      </MenuTrigger>
      <MenuContent key={menuRevision}
        align={menuPoint ? 'start' : mine ? 'end' : 'start'} sideOffset={4} onCloseAutoFocus={event => {
        const refocusInline = startingInlineEdit.current
        if (quoting.current || refocusInline) event.preventDefault()
        quoting.current = false
        startingInlineEdit.current = false
        if (refocusInline) restoreInlineFocus()
      }}>
        {message.text && (
          <MenuItem onSelect={copyMessageText}>
            <Copy aria-hidden />{t('复制消息')}
          </MenuItem>
        )}
        {message.text && (
          <MenuItem onSelect={quoteReplyMessage}>
            <CornerDownRight aria-hidden />{t('引用回复')}
          </MenuItem>
        )}
        {hermes && message.text.trim() && !botProfileMissing && (
          <MenuItem onSelect={openInSideChat}>
            <MessageSquarePlus aria-hidden />{t('在侧边追问')}
          </MenuItem>
        )}
        {canSpeak && (
          <MenuItem onSelect={() => onToggleSpeech?.(message)}>
            {speech?.phase === 'loading' ? <Loader2 className="animate-spin" aria-hidden /> :
              speechActive ? <Square aria-hidden /> : <Volume2 aria-hidden />}
            {speechLabel}
          </MenuItem>
        )}
        {message.role === 'bot' && message.text.trim() && !isBotRelay && (
          <>
            <MenuItem onSelect={openShareDialog}>
              <ArkExportDocSvg aria-hidden />{t('分享')}
            </MenuItem>
            <MenuItem onSelect={openReplyInReader}>
              <Maximize2 aria-hidden />{t('右侧阅读')}
            </MenuItem>
          </>
        )}
        {canBranchSession && (
          <MenuItem disabled={branching || throughMessageId === undefined} onSelect={branchFromHere}
            hint={throughMessageId === undefined ? t('等待历史同步') : undefined}>
            <GitBranch aria-hidden />{branching ? t('正在创建分支…') : t('从此处分支')}
          </MenuItem>
        )}
        {canEditAndResend && !editingMode && (
          <MenuItem onSelect={() => startInlineEdit('rewind')}>
            <Pencil aria-hidden />{t('编辑并重发')}
          </MenuItem>
        )}
        {canRewindHere && (
          <MenuItem onSelect={() => {
            setActionLogin(hermesLoginVersion(message.accountId))
            setRewindError(undefined)
            setRewindConfirmOpen(true)
          }}>
            <Undo2 aria-hidden />{t('回退到此处')}
          </MenuItem>
        )}
        {canRegenerateReply && (
          <MenuItem disabled={regenerating} onSelect={() => void regenerateReply()}>
            <RotateCw aria-hidden />{regenerating ? t('正在重新生成…') : t('重新生成')}
          </MenuItem>
        )}
        {onHide && (
          <MenuItem onSelect={() => onHide(message.id)}>
            <EyeOff aria-hidden />{t('在本机隐藏')}
          </MenuItem>
        )}
      </MenuContent>
    </Menu>
  )
  const [relayPrefix, relaySuffix] = t('来自 {name} 的转达').split('{name}')

  return (
    <div
      data-side-chat-bubble=""
      data-message-id={message.id}
      data-message-role={message.role}
      data-stored-row-id={throughMessageId !== undefined ? String(throughMessageId) : undefined}
      className={cn('relative flex flex-col', mine ? 'items-end' : 'items-start')}
      onContextMenu={hermes && hasMenuActions ? event => {
        if (editingMode !== null) return
        if (typeof Element !== 'undefined' && event.target instanceof Element && event.target.closest('textarea, input, [contenteditable]')) return
        event.preventDefault()
        setMenuPoint({ x: event.clientX, y: event.clientY })
        setMenuOpen(true)
      } : undefined}
    >
      {copyFailed && <p role="alert" className="text-xs text-status-error-ink">{t('无法复制消息，请重试。')}</p>}
      <div className={cn('relative flex w-full flex-col', mine ? 'items-end' : 'items-start')}>
      {midRunAnchor === 'row' && messageMenu}
      {/* 0. Quoted message snippet when user replied to a bubble */}
      {message.replyQuote && (
        <div
          className={cn(
            'mb-1 flex max-w-[72%] items-center gap-1.5 rounded-xl border border-line bg-sunken/45 px-2.5 py-1 text-[11.5px] text-ink-secondary',
            mine && 'self-end'
          )}
        >
          <CornerDownRight className="size-3 shrink-0 text-accent-600" aria-hidden />
          <span className="truncate">{message.replyQuote}</span>
        </div>
      )}

      {/* 0. Bot-relay author header when there is no text bubble */}
      {isBotRelay && message.botAuthor && !message.text && (
        <div
          data-bot-relay-author=""
          className="mb-1 flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 rounded-xl border border-line border-l-2 border-l-accent-600/70 bg-sunken/70 px-2.5 py-1 text-[11.5px] leading-4 text-ink-secondary"
        >
          <span className="inline-flex shrink-0 items-center gap-1 text-ink-muted">
            <span aria-hidden>🤖</span>
            <span>{t('来自')}</span>
          </span>
          <strong className="min-w-0 max-w-full truncate font-medium text-ink">{message.botAuthor.name}</strong>
          {(message.botAuthor.handle || message.botAuthor.connection) && (
            <span className="min-w-0 max-w-full truncate text-ink-muted">
              {message.botAuthor.handle ? `@${message.botAuthor.handle}` : ''}
              {message.botAuthor.connection ? `@${message.botAuthor.connection}` : ''}
            </span>
          )}
        </div>
      )}

      {/* 0b. A bot-relay handoff stays folded: the transcript is human conversation, not bot plumbing. */}
      {isBotRelay && message.text && !relayExpanded && (
        <div className="relative w-full">
        <button
          type="button"
          data-bot-relay-collapsed=""
          onClick={() => setRelayOpen(true)}
          className="mt-1 flex w-full max-w-[min(88%,690px)] items-start gap-2 rounded-xl border border-line border-l-2 border-l-accent-600/70 bg-sunken/70 px-2.5 py-1.5 text-left"
        >
          <span aria-hidden className="text-[11.5px] leading-4">🤖</span>
          <span className="min-w-0 flex-1">
            <span className="block text-[11.5px] leading-4 text-ink-muted">
              {relayPrefix}<strong className="font-medium text-ink">{message.botAuthor?.name ?? 'Bot'}</strong>{relaySuffix}
            </span>
            <span className="mt-0.5 block truncate text-[13px] leading-[18px] text-ink-secondary">{relayPreview(message.text)}</span>
          </span>
          <span className="shrink-0 text-[11px] leading-4 text-ink-muted">{t('展开')}</span>
        </button>
        </div>
      )}

      {/* 1. User uploaded attachment chips / image & video previews */}
      {attachments && attachments.length > 0 && (
        <div className={cn('relative flex w-full flex-col', mine ? 'items-end' : 'items-start')}>
          <div className="relative mb-1.5 max-w-[78%]">
          {midRunAnchor === 'attachments' && messageMenu}
          <ul className={cn('flex flex-wrap gap-1.5', mine && 'justify-end')}>
            {attachments.map((file) => (
              <UserAttachmentItem key={file.id} file={file} apiKeyMode={mine && hermes && !hasHermesFace} resizable={hermes} onOpenDoc={openDocument} />
            ))}
          </ul>
          </div>
        </div>
      )}

      {mine && hermes && mediaPreview && <div className="relative flex w-full flex-col items-end">
        <div className="relative w-fit max-w-[calc(100%-2rem)]">
          {midRunAnchor === 'media' && messageMenu}
          {mediaPreview}
        </div>
      </div>}

      {message.botReplyTo && (
        <div data-bot-reply-to="" className="mb-1 ml-0.5 flex min-w-0 items-center gap-1 text-[11px] leading-4 text-ink-muted">
          <span aria-hidden>↩</span>
          <span>{t('回复')}</span>
          <strong className="min-w-0 truncate font-medium text-ink-secondary">{message.botReplyTo.name}</strong>
          <span className="shrink-0">{t('（另一个 Bot 的转达）')}</span>
        </div>
      )}

      {/* 3. Message text or inline editor */}
      {editingMode !== null ? (
        <div
          data-inline-message-editor={editingMode}
          className={cn(
            'w-full max-w-[min(84%,620px)] rounded-2xl border border-line bg-composer p-2.5 shadow-soft',
            mine && 'self-end'
          )}
        >
          <textarea
            ref={inlineEditRef}
            aria-label={editingMode === 'rewind' ? t('编辑并重发消息') : t('编辑排队消息')}
            value={editDraft}
            rows={3}
            disabled={editSubmitting}
            onChange={(event) => { setEditDraft(event.target.value); setEditError(undefined) }}
            onKeyDown={(event) => {
              if (event.nativeEvent?.isComposing || event.keyCode === 229 || event.nativeEvent?.keyCode === 229) return
              if (event.key === 'Escape') {
                event.preventDefault()
                cancelInlineEdit()
              } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault()
                void submitInlineEdit()
              }
            }}
            className="w-full resize-y rounded-lg border border-line bg-main px-2.5 py-1.5 text-[14px] leading-5 text-ink outline-none focus:border-accent-600"
          />
          {editError && (
            <p role="alert" data-inline-edit-error="" className="mt-1.5 text-[12px] text-status-error [overflow-wrap:anywhere]">
              {t(editError)}
            </p>
          )}
          <div className="mt-2 flex items-center justify-end gap-1.5">
            <Button size="sm" variant="secondary" disabled={editSubmitting} onClick={cancelInlineEdit}>
              {t('取消')}
            </Button>
            <Button size="sm" variant="primary" disabled={editSubmitting || !editDraft.trim()} onClick={() => void submitInlineEdit()}>
              {editSubmitting
                ? (editingMode === 'rewind' ? t('正在回退并重发…') : t('保存中…'))
                : (editingMode === 'rewind' ? t('保存并重发') : t('保存'))}
            </Button>
          </div>
        </div>
      ) : message.text && (!isBotRelay || relayExpanded) && (
        <div className={cn('relative flex w-full flex-col', mine ? 'items-end' : 'items-start')}>
        <div className={cn('relative max-w-[min(78%,calc(100%-64px))]', !mine && hermes && 'max-w-[min(88%,690px)]', hasIntelligentUi && 'w-full max-w-[min(92%,720px)]')}>
          {midRunAnchor === 'bubble' && messageMenu}
        <div
          data-bot-relay={isBotRelay ? 'true' : undefined}
          className={cn(
            'chat-text min-w-9 rounded-[18px] px-3 py-[7px] text-[15px] leading-[22px]',
            (!isFirstInRun || !isLastInRun) && (mine ? 'rounded-ee-[6px]' : 'rounded-es-[6px]'),
            mine ? cn('relative bg-bubble-user whitespace-pre-wrap font-normal [overflow-wrap:anywhere]', userStyle ? 'text-ink' : 'text-[var(--color-bubble-user-ink)]') : 'text-ink',
            !mine && !isBotRelay && 'bg-bubble',
            isBotRelay && 'border border-line border-l-2 border-l-accent-600/70 bg-sunken/70',
            !hermes && !userStyle?.color && (message.delivery === 'queued' || message.delivery === 'sending') && 'opacity-70',
            message.delivery === 'failed' && 'bg-status-error/10 text-ink ring-1 ring-status-error/30'
          )}
          style={message.delivery === 'failed' ? undefined : userStyle}
        >
          {isBotRelay && message.botAuthor && (
            <div
              data-bot-relay-author=""
              className="mb-1 flex min-w-0 max-w-full flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11.5px] leading-4 text-ink-secondary"
            >
              <span className="inline-flex shrink-0 items-center gap-1 text-ink-muted">
                <span aria-hidden>🤖</span>
                <span>{t('来自')}</span>
              </span>
              <strong className="min-w-0 max-w-full truncate font-medium text-ink">{message.botAuthor.name}</strong>
              {(message.botAuthor.handle || message.botAuthor.connection) && (
                <span className="min-w-0 max-w-full truncate text-ink-muted">
                  {message.botAuthor.handle ? `@${message.botAuthor.handle}` : ''}
                  {message.botAuthor.connection ? `@${message.botAuthor.connection}` : ''}
                </span>
              )}
              <button
                type="button"
                onClick={() => setRelayOpen(false)}
                className="ml-auto shrink-0 rounded px-1 text-[11px] text-ink-muted hover:bg-hover hover:text-ink"
              >
                {t('收起')}
              </button>
            </div>
          )}
          {textPreview === undefined ? fullText : (
            <ExpandableMessageText preview={textPreview} searchMatch={searchMatch} onToggle={onToggleText}>
              {fullText}
            </ExpandableMessageText>
          )}
        </div>
        </div>
        </div>
      )}

      {/* 3. Media / File / Artifact cards below message text */}
      {!mine && mediaPreview && <div className={cn('relative w-full', message.text && 'mt-2')}>{mediaPreview}</div>}

      </div>
      {showFooter && (
        <div
          data-message-footer=""
          className={cn(
            'mt-1 flex flex-wrap items-center gap-2 px-1.5 text-[11px] text-ink-muted transition-opacity duration-150',
            hasDeliveryNotice ? 'min-h-5' : 'h-5',
            menuOpen || speech || hasDeliveryNotice || delivery === 'sending' || (!hermes && delivery === 'accepted')
              ? 'opacity-100'
              : 'opacity-0 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100'
          )}
        >
          {accountLabel && <span className="text-ink-secondary">{accountLabel}</span>}
          {accountLabel && <span aria-hidden>·</span>}
          <time dateTime={new Date(message.createdAt).toISOString()} className="tabular-nums">
            {formatClock(message.createdAt)}
          </time>
          {mine ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {hermes && message.delivery === 'accepted' ? <Check className="size-3" aria-label={t('Sent')} /> :
                <DeliveryState message={message} onRetry={onRetry} botActiveSessionId={botActiveSessionId} />}
              {onQueueAction && (
                <>
                  {message.delivery === 'queued' && onEditQueued && !editingMode && (
                    <button
                      type="button"
                      data-edit-queued-message={message.id}
                      onClick={() => startInlineEdit('queued')}
                      className="shrink-0 rounded-md px-1.5 py-0.5 text-ink-secondary underline-offset-2 hover:bg-hover focus-visible:underline"
                    >
                      {t('编辑')}
                    </button>
                  )}
                  {message.delivery === 'queued' && (
                    <Menu>
                      <MenuTrigger asChild>
                        <button type="button" aria-label={t('排队消息插队')} className="shrink-0 rounded-md px-1.5 py-0.5 text-ink-secondary underline-offset-2 hover:bg-hover focus-visible:underline">
                          {t('插队')}
                        </button>
                      </MenuTrigger>
                      <MenuContent align="end">
                        <MenuItem onSelect={() => onQueueAction(message.id, 'stop-and-send')}>{t('停止当前回复并优先发送')}</MenuItem>
                        <MenuItem onSelect={() => onQueueAction(message.id, 'next')}>{t('排到本会话下一条')}</MenuItem>
                      </MenuContent>
                    </Menu>
                  )}
                  <button
                    type="button"
                    onClick={() => onQueueAction(message.id, 'cancel')}
                    className="shrink-0 rounded-md px-1.5 py-0.5 text-ink-secondary underline-offset-2 hover:bg-hover focus-visible:underline"
                  >
                    {message.delivery === 'queued' ? t('取消发送') : t('移除未发送消息')}
                  </button>
                </>
              )}
            </div>
          ) : null}
          {messageMenu}
        </div>
      )}
      {queuedEditNotice && (
        <p role="status" data-queued-edit-notice="" className="mt-1 px-1.5 text-[11.5px] text-ink-secondary">
          {t(queuedEditNotice)}
        </p>
      )}
      {speech?.phase === 'error' && <p role="alert" className="mt-1 px-1.5 text-[11.5px] text-status-error-ink">{t(speech.error)}</p>}
      {/* Drop an invalid login's confirmation immediately, without an interactive exit animation. */}
      <Dialog
        key={actionLogin}
        open={rewindConfirmOpen}
        onOpenChange={(open) => {
          if (!open && !rewinding) {
            setRewindConfirmOpen(false)
            setRewindError(undefined)
          }
        }}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          cancelRewindRef.current?.focus()
        }}
        title={t('回退到此消息？')}
        description={t('将截断该条消息及之后的所有对话记录，此操作不可撤销。')}
        showDescription
        footer={(
          <>
            <Button ref={cancelRewindRef} size="sm" variant="secondary" disabled={rewinding} onClick={() => { setRewindConfirmOpen(false); setRewindError(undefined) }}>
              {t('取消')}
            </Button>
            <Button size="sm" variant="danger-confirm" disabled={rewinding || !canRewindHere} onClick={() => void confirmRewindHere()}>
              {rewinding ? t('正在回退…') : t('确认回退')}
            </Button>
          </>
        )}
      >
        <p className="truncate rounded-lg border border-line bg-sunken px-3 py-2 text-[12.5px] text-ink-secondary">
          {message.text || t('（空消息）')}
        </p>
        {rewindError && (
          <p role="alert" data-rewind-error="" className="mt-2 text-[12px] text-status-error [overflow-wrap:anywhere]">
            {t(rewindError)}
          </p>
        )}
      </Dialog>
    </div>
  )
})
