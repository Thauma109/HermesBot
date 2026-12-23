import { apiFileScope } from './apiFileNotice'
import { lazy, Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import type { AttachmentMeta } from '@adapters/types'
import { ArrowUp, FileUp, Loader2, Play, Square } from 'lucide-react'
import { getHermesComposerStyle } from '@/components/settings/HermesBubblePreferences'
import { HermesSessionCommands } from '@/components/hermes/HermesSessionCommands'
import { MenuItem } from '@/components/ui/Menu'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { formatBytes } from '@/lib/format'
import { useT } from '@/lib/i18n'
import { canSendFromAccount } from '@/lib/selectors'
import { useBotStore, type HermesSendMode } from '@/store/botStore'
import type { HermesBotState } from '@/store/botStoreTypes'
import { hasBotApproval, hasBotClarify, useHermesApprovalNotices } from '@/store/hermesApprovalNotices'
import { hermesLoginVersion, useHermesLoginVersion } from '@/store/hermesLogin'
import { dashboardTextError, DASHBOARD_TEXT_TOO_LONG } from '@/store/hermesMessageText'
import { hermesStatusSessionId } from '@/store/hermesSessionActivity'
import { hasPendingHermesTurnSettings } from '@/store/hermesTurnPresets'
import { useHermesSessionDetails } from '@/store/hermesSessionDetails'
import { HERMES_BUSY_SEND_MODES, hermesModelTargetKey, usePrefsStore, type HermesBusySendMode } from '@/store/prefsStore'
import type { Bot, BotAccount } from '@/types'
import { LocalMessageRecovery } from './LocalMessageRecovery'
import { BackgroundProcessStatus } from './BackgroundProcessStatus'
import { AttachmentDraftList, ConnectionNotice, ReplyQuoteBanner, SlashCommandMenu } from './ComposerWidgets'
import { MAX_IPC_ATTACHMENTS } from '@shared/ipc/validators'
import { attachmentBytes, DRAFT_ATTACHMENT_BYTES, type AttachmentDraft } from './attachmentDraft'
import { ATTACHMENT_WORKSPACE_BYTES, attachmentDraftFor, attachmentWorkspaceBytes, claimCommandDraft, clearLostAttachmentDraft, composerDrafts, composerScope, draftSaveFailed, lostAttachmentDraftFor, MAX_ATTACHMENT_DRAFTS, retryDraftPersistence, saveComposerDraft, subscribeDraftPersistence } from './composerDrafts'
import { hermesCommands, KEEP_COMMAND_DRAFT, parseHermesSlash, runHermesSlash } from './hermesSlash'
import { useVoiceInput, VoiceControls } from './useVoiceInput'

const HermesSessionUsageDialog = lazy(() =>
  import('@/components/hermes/HermesSessionUsageDialog').then(({ HermesSessionUsageDialog }) => ({ default: HermesSessionUsageDialog }))
)

export function composerViewKey(bot: Bot, views: HermesBotState['hermesSessionViews']) {
  const adopted = views[bot.id]
  return adopted && adopted.sessionId === bot.activeSessionId && adopted.accountId === bot.activeAccountId
    ? composerScope({ ...bot, activeSessionId: adopted.viewId })
    : composerScope(bot)
}

interface ComposerProps {
  bot: Bot
  viewKey?: string
  account: BotAccount | undefined
  typing?: boolean
  sending?: boolean
  externalTurn?: 'working' | 'waiting'
  pendingNavigation?: 'create' | 'main'
  pendingRewind?: boolean
  /** A synchronous refusal leaves the draft intact. */
  onSend: (text: string, attachments: AttachmentMeta[], mode?: HermesSendMode) => boolean | void
  onCancel?: () => void
  onConnect: (accountId: string) => void
  /** The empty conversation already shows its own sign-in action. */
  hideNotice?: boolean
}

export function Composer({ bot, viewKey, account, typing = false, sending = false, externalTurn, onSend, onCancel, onConnect,
  pendingNavigation, pendingRewind, hideNotice = false }: ComposerProps) {
  const t = useT()
  const scope = composerScope(bot)
  const text = useSyncExternalStore(subscribeDraftPersistence, () => composerDrafts.get(scope) ?? '')
  const unsavedDraft = useSyncExternalStore(subscribeDraftPersistence, () => draftSaveFailed(scope))
  const [focused, setFocused] = useState(false)
  const [dismissedSlash, setDismissedSlash] = useState(false)
  const [slashIndex, setSlashIndex] = useState(0)
  const loginVersion = useHermesLoginVersion(bot.activeAccountId)
  const [command, setCommand] = useState<{ name: string; loginVersion: number }>()
  const runningCommand = command?.loginVersion === loginVersion ? command.name : undefined
  const [usage, setUsage] = useState<{ scope: string; sessionId?: string }>()
  if (usage && usage.scope !== scope) setUsage(undefined)
  const commandLogin = useRef<number | undefined>(undefined)
  const [slashNotice, setSlashNotice] = useState<{ scope: string; text: string; error?: boolean }>()
  const menuId = useId()
  const [restoredDraft, setRestoredDraft] = useState(0)
  const draft = useMemo(() => attachmentDraftFor(scope), [scope, restoredDraft])
  const attachments = useSyncExternalStore(draft.subscribe, draft.snapshot)
  const [limitedDraft, setLimitedDraft] = useState<{ draft: AttachmentDraft; reason: 'draft-limit' | 'byte-limit' | 'file-limit'; attempted: number; attemptedBytes: number }>()
  const missingFiles = useSyncExternalStore(subscribeDraftPersistence, () => lostAttachmentDraftFor(scope))
  const limited = limitedDraft?.draft === draft ? limitedDraft : undefined
  const currentBytes = attachmentBytes(attachments)
  let limitedMessage: string | undefined
  if (limited?.reason === 'file-limit' && attachments.length + limited.attempted > MAX_IPC_ATTACHMENTS) {
    limitedMessage = t('已有 {count} 个附件，本次 {attempted} 个未添加（上限 {limit} 个）。请移除部分附件后重试。', {
      count: attachments.length,
      attempted: limited.attempted,
      limit: MAX_IPC_ATTACHMENTS
    })
  } else if (limited?.reason === 'byte-limit' &&
    (currentBytes + limited.attemptedBytes > DRAFT_ATTACHMENT_BYTES || attachmentWorkspaceBytes() + limited.attemptedBytes > ATTACHMENT_WORKSPACE_BYTES)) {
    limitedMessage = t('附件总量超过上限：当前占用 {current}，本次 {attempted} 个附件（{attemptedSize}）未添加（单个草稿上限 {draftLimit}，所有草稿上限 {workspaceLimit}）。请移除部分附件后重试。', {
      current: formatBytes(currentBytes),
      attempted: limited.attempted,
      attemptedSize: formatBytes(limited.attemptedBytes),
      draftLimit: formatBytes(DRAFT_ATTACHMENT_BYTES),
      workspaceLimit: formatBytes(ATTACHMENT_WORKSPACE_BYTES)
    })
  } else if (limited?.reason === 'draft-limit') {
    limitedMessage = t('Files not added: {limit} drafts already have attachments. Send one of those drafts or remove all its attachments, then try again.', { limit: MAX_ATTACHMENT_DRAFTS })
  }
  const [fileDropActive, setFileDropActive] = useState(false)
  const [fileDropRect, setFileDropRect] = useState<{ top: number; left: number; width: number; height: number } | 'window' | null>(null)
  const dragDepth = useRef(0)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const focusAfterMenu = useRef(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const insertion = useRef<number | null>(null)
  const stopping = useBotStore(s => Boolean(s.stopping[bot.id]))
  const localQueueHeld = useBotStore(s => Boolean(s.hermesQueueHeld?.[bot.id]))
  const sessionDetailsKey = hermesModelTargetKey(bot.activeAccountId, hermesStatusSessionId(bot) ?? bot.activeSessionId)
  const gatewayQueueHeld = useHermesSessionDetails(s => Boolean(s.sessions[sessionDetailsKey]?.queueHeld))
  const queueHeld = localQueueHeld || gatewayQueueHeld
  const [resumingQueue, setResumingQueue] = useState(false)
  const [resumeQueueError, setResumeQueueError] = useState<string>()
  const replyTarget = useBotStore((s) => s.replyingTo[scope])
  const setReplyTarget = useBotStore((s) => s.setReplyTarget)
  useEffect(() => {
    setSlashNotice(notice => notice?.text === DASHBOARD_TEXT_TOO_LONG ? undefined : notice)
  }, [text, replyTarget])
  const preferredMode = usePrefsStore(state => state.hermesBusySendMode)

  const connected = !bot.hermesProfileMissing && canSendFromAccount(account)
  const bubblePalette = usePrefsStore(state => state.hermesBubblePalette)
  const actionStyle = getHermesComposerStyle(bubblePalette, bot)
  const hasVoiceInput = bot.platformId === 'hermes' && Boolean(bot.hermesFace) && connected
  const [multiline, setMultiline] = useState(false)
  const expanded = multiline || attachments.length > 0 || Boolean(replyTarget)
  const leadingTrimmedText = text.trimStart()
  const hasContent = leadingTrimmedText.length > 0 || attachments.length > 0
  const slashDraft = leadingTrimmedText.startsWith('/')
  const sendPaused = pendingNavigation || pendingRewind
  const canSend = connected && !sendPaused && !runningCommand && hasContent && !missingFiles.length &&
    attachments.every((entry) => entry.status === 'ready')
  const showStop = Boolean((typing || sending || externalTurn) && onCancel)
  const pendingApproval = useHermesApprovalNotices(s => hasBotApproval(bot, s.byAccount[bot.activeAccountId]))
  const pendingClarify = useHermesApprovalNotices(s => hasBotClarify(bot, s.byAccount[bot.activeAccountId]))
  const awaitingApproval = pendingApproval || externalTurn === 'waiting' || typing && account?.status === 'attention'
  const busy = Boolean(typing || sending || externalTurn || awaitingApproval)
  const showBusyModes = Boolean(bot.hermesFace && busy)
  const canSteer = !attachments.length && !replyTarget
  const pendingSettings = usePrefsStore(state => hasPendingHermesTurnSettings(state, bot))
  const sendMode = awaitingApproval || preferredMode === 'steer' && (!canSteer || pendingSettings) ? 'queue' : preferredMode
  const rawSendModeLabel = HERMES_BUSY_SEND_MODES.find(item => item.value === sendMode)?.label
  const sendModeLabel = rawSendModeLabel ? t(rawSendModeLabel) : t('Send message')
  const canPrepare = Boolean(!sendPaused && !awaitingApproval && !externalTurn && connected && bot.hermesFace && !typing && !sending && !runningCommand)
  const prepared = useRef<{ accountId: string; at: number } | undefined>(undefined)

  useEffect(() => {
    if (typeof document === 'undefined' || !canPrepare || slashDraft) return
    const accountId = bot.activeAccountId
    const prepare = () => {
      if (document.hidden) return
      const at = Date.now()
      const prior = prepared.current
      if (!prior || prior.accountId !== accountId || at - prior.at >= 60_000) {
        prepared.current = { accountId, at }
        void getBridge()?.hermes?.rpc({ accountId, op: 'prepareSend' }).catch(() => undefined)
      }
    }
    prepare()
    // Keep one warm connection ready across a short reading/drafting pause without polling aggressively.
    const timers = [90_000].map(ms => setTimeout(prepare, ms))
    const visible = () => { if (!document.hidden) prepare() }
    document.addEventListener('visibilitychange', visible)
    return () => {
      timers.forEach(clearTimeout)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [canPrepare, focused, slashDraft, hasContent, bot.activeAccountId])

  const slashQuery = !sendPaused && !missingFiles.length && slashDraft && focused && connected && bot.platformId === 'hermes' && !sending && !runningCommand && !dismissedSlash
    ? /^\/([a-z0-9_-]*)$/i.exec(leadingTrimmedText.trimEnd())?.[1]?.toLowerCase() : undefined
  const suggestions = slashQuery !== undefined
    ? hermesCommands(Boolean(bot.hermesFace), typing || Boolean(externalTurn)).filter(command => command.name.startsWith(slashQuery)) : []
  const activeSuggestion = suggestions[slashIndex] ?? suggestions[0]

  useEffect(() => {
    if (activeSuggestion) document.getElementById(menuId + '-' + activeSuggestion.name)?.scrollIntoView({ block: 'nearest' })
  }, [activeSuggestion, menuId])

  // The palette asks for focus after jumping to a bot, and Side Chat can insert conclusions into the draft.
  useLayoutEffect(() => {
    const focus = () => textareaRef.current?.focus()
    const insertText = (event: Event) => {
      const detail = (event as CustomEvent<{ botId?: string; text?: string }>).detail
      if (!detail?.text || (detail.botId && detail.botId !== bot.id)) return
      const currentScope = committedScope.current
      const existing = composerDrafts.get(currentScope) ?? ''
      const next = existing.trim()
        ? `${existing.trimEnd()}\n\n${detail.text.trim()}`
        : detail.text.trim()
      saveComposerDraft(currentScope, next)
      const field = textareaRef.current
      if (field) {
        field.focus()
        requestAnimationFrame(() => {
          field.setSelectionRange(next.length, next.length)
        })
      }
    }
    window.addEventListener('hermes-bot:focus-composer', focus)
    window.addEventListener('hermes-bot:insert-composer-text', insertText)
    return () => {
      window.removeEventListener('hermes-bot:focus-composer', focus)
      window.removeEventListener('hermes-bot:insert-composer-text', insertText)
    }
  }, [bot.id])

  useEffect(() => {
    const textarea = textareaRef.current
    if (!textarea) return
    // The textarea sizes itself. Only the outer container's corners depend on its height.
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setMultiline((entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height) > 40)
    })
    observer.observe(textarea, { box: 'border-box' })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    setLimitedDraft(undefined)
    setResumeQueueError(undefined)
    setDismissedSlash(false)
    setSlashIndex(0)
  }, [scope])

  useEffect(() => {
    if (!queueHeld) setResumeQueueError(undefined)
  }, [queueHeld])

  const committedScope = useRef(scope)
  useLayoutEffect(() => { committedScope.current = scope }, [scope])
  const voice = useVoiceInput({
    viewKey: viewKey ?? scope,
    // Async voice callbacks can settle after ID adoption but before the next render.
    getDraftScope: () => {
      if (!viewKey) return scope
      const state = useBotStore.getState()
      const current = state.bots.find(item => item.id === state.selectedBotId)
      if (!current || composerViewKey(current, state.hermesSessionViews) !== viewKey) return undefined
      const next = composerScope(current)
      // A reset can beat React's unmount while reverting to the original provisional ID.
      if (committedScope.current !== viewKey && next === viewKey) return undefined
      return next
    },
    accountId: bot.activeAccountId,
    textLength: text.length,
    textareaRef,
    insertion,
    onNotice: setSlashNotice
  })

  const emptyForShortcut = !text && !attachments.length && !missingFiles.length && !replyTarget && !voice.voiceControlsActive
  useEffect(() => {
    if (!emptyForShortcut || pendingRewind) return
    // A click on a disappearing approval card can leave focus on the document.
    const onBodyEnter = (event: globalThis.KeyboardEvent) => {
      if (event.target !== document.body || event.key !== 'Enter' || event.defaultPrevented || event.repeat ||
          event.isComposing || event.keyCode === 229 || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey ||
          !textareaRef.current?.getClientRects().length ||
          document.querySelector('[aria-modal="true"], [role="menu"], [role="listbox"], [data-chat-approvals], [data-clarify-card]')) return
      useBotStore.getState().guideQueuedMessage(bot.id)
    }
    window.addEventListener('keydown', onBodyEnter)
    return () => window.removeEventListener('keydown', onBodyEnter)
  }, [emptyForShortcut, bot.id, pendingRewind])

  const updateText = (value: string) => {
    if (bot.hermesFace && !replyTarget && !attachments.length) {
      const leadingTrimmedValue = value.trimStart()
      if (leadingTrimmedValue && !leadingTrimmedValue.startsWith('/')) useBotStore.getState().keepHermesSendWindow(bot.id)
    }
    voice.trackDraftEdit(text, value)
    saveComposerDraft(scope, value)
    setDismissedSlash(false)
    setSlashIndex(0)
  }

  const chooseSlash = (name: string) => {
    updateText('/' + name + ' ')
    setDismissedSlash(true)
    textareaRef.current?.focus()
  }

  const focusDraft = (fromMenu: boolean) => {
    if (fromMenu) focusAfterMenu.current = true
    else textareaRef.current?.focus()
  }

  const executeCommand = (slash: NonNullable<ReturnType<typeof parseHermesSlash>>, isBusy: boolean, fromInput: boolean, fromMenu = false) => {
    if (sendPaused) return
    // The same composer can survive a new login. Its old command no longer owns the draft or lock.
    const currentLogin = () => hermesLoginVersion(bot.activeAccountId) === loginVersion
    if (!currentLogin() || commandLogin.current === loginVersion) return
    // Creation has a view-scoped store lock. A superseded /new may outlive this view.
    if (slash.name !== 'new') {
      commandLogin.current = loginVersion
      setCommand({ name: slash.name, loginVersion })
    }
    setSlashNotice(undefined)
    const consumeDraft = fromInput ? claimCommandDraft(scope, text) : undefined
    let released = false
    const onAccepted = () => {
      if (released || !currentLogin()) return
      released = true
      consumeDraft?.()
      if (slash.name !== 'new') {
        commandLogin.current = undefined
        setCommand(undefined)
      }
    }
    void runHermesSlash(slash, { bot, typing: isBusy,
      onSend: (value, files) => onSend(value, files, slash.name === 'steer' ? 'steer-only' : undefined), onCancel,
      onUsage: sessionId => setUsage({ scope, sessionId }), onAccepted }).then(result => {
      if (released || !currentLogin() || result === KEEP_COMMAND_DRAFT) return
      consumeDraft?.()
      if (result) setSlashNotice({ scope, text: result })
      else if (!fromInput && slash.name === 'compress') setSlashNotice({ scope, text: t('上下文已压缩') })
    }).catch(error => {
      if (released || !currentLogin()) return
      if (error instanceof Error && error.message === DASHBOARD_TEXT_TOO_LONG) focusDraft(fromMenu)
      setSlashNotice({ scope, text: error instanceof Error ? error.message : t('Hermes 命令执行失败'), error: true })
    }).finally(() => {
      if (released || slash.name === 'new' || !currentLogin()) return
      commandLogin.current = undefined
      setCommand(undefined)
    })
  }

  const submit = (mode?: HermesBusySendMode) => {
    if (!connected || sendPaused || runningCommand || commandLogin.current === loginVersion) return
    // Enter and busy-send shortcuts also reach this function directly.
    if (lostAttachmentDraftFor(scope).length) return
    const sendable = draft.forSend()
    if (!sendable || (!leadingTrimmedText && !sendable.length)) return
    const slash = bot.platformId === 'hermes' && slashDraft ? parseHermesSlash(text) : undefined
    if (activeSuggestion && (!slash || (slash.name !== activeSuggestion.name && !suggestions.some(item => item.name === slash.name)))) {
      chooseSlash(activeSuggestion.name)
      return
    }
    if (slash) {
      if (sending) {
        setSlashNotice({ scope, text: t('请等当前消息送达后再执行命令'), error: true })
        return
      }
      if (sendable.length || (slash.name === 'steer' && replyTarget)) {
        setSlashNotice({ scope, text: t('请先移除附件或引用，再执行命令'), error: true })
        return
      }
      executeCommand(slash, typing || Boolean(externalTurn), true, Boolean(mode))
      return
    }
    if (bot.platformId === 'hermes' && slashDraft && leadingTrimmedText.trimEnd() === '/') {
      setSlashNotice({ scope, text: t('请输入命令名，可用 /help 查看命令'), error: true })
      return
    }
    if (bot.hermesFace) {
      const reason = dashboardTextError({
        text: leadingTrimmedText ? text : '', replyQuote: useBotStore.getState().replyingTo[scope]?.quote
      })
      if (reason) {
        setSlashNotice({ scope, text: reason, error: true })
        focusDraft(Boolean(mode))
        return
      }
    }
    setSlashNotice(undefined)
    const files = bot.platformId === 'hermes' && !bot.hermesFace ? sendable.map(file => {
      const limit = apiFileScope(file)
      return limit ? { ...file, apiFileScope: limit } : file
    }) : sendable
    if (onSend(text, files, mode === 'steer' ? 'steer-only' : mode ?? sendMode) === false) return
    voice.clearInsertion()
    setLimitedDraft(undefined)
    saveComposerDraft(scope, '')
    draft.clear()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || event.metaKey || event.ctrlKey) return
    if (activeSuggestion) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const step = event.key === 'ArrowDown' ? 1 : -1
        setSlashIndex((suggestions.indexOf(activeSuggestion) + step + suggestions.length) % suggestions.length)
        return
      }
      if (event.key === 'Tab' && !event.shiftKey) {
        event.preventDefault()
        chooseSlash(activeSuggestion.name)
        return
      }
      if (event.key === 'Escape') {
        event.preventDefault()
        setDismissedSlash(true)
        return
      }
      if (event.key === 'Enter' && !event.shiftKey && suggestions[0] !== activeSuggestion) {
        event.preventDefault()
        chooseSlash(activeSuggestion.name)
        return
      }
    }
    if (event.key === 'Escape' && replyTarget) {
      event.preventDefault()
      setReplyTarget(bot.id, null)
      return
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      if (event.repeat || pendingRewind) return
      if (emptyForShortcut) {
        useBotStore.getState().guideQueuedMessage(bot.id)
      } else {
        submit()
      }
    }
  }

  const addFiles = (files: FileList | File[] | null) => {
    if (files?.length) {
      const attempted = files.length
      const attemptedBytes = Array.from(files).reduce((sum, file) => sum + file.size, 0)
      const result = draft.add(files)
      setLimitedDraft(typeof result === 'string' ? { draft, reason: result, attempted, attemptedBytes } : undefined)
    }
  }

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const { files } = event.clipboardData
    if (!files.length) return
    const field = event.currentTarget
    const owner = field.ownerDocument
    const focused = owner?.activeElement === field
    if (field.isConnected === false || field.disabled || field.readOnly ||
        (owner && field !== textareaRef.current) || (event.isTrusted && (!focused || event.target !== field))) {
      event.preventDefault()
      return
    }
    addFiles(files)
    const plain = event.clipboardData.getData('text/plain')
    // Let Chromium record a real paste as its own undo step. onChange then
    // receives the textarea's LF-normalized text, including on undo and redo.
    if (event.isTrusted && plain) return
    event.preventDefault()
    if (!plain) return

    // Synthetic paste events have no default edit.
    const pasted = plain.replace(/\r\n?/g, '\n')
    const { selectionStart: start, selectionEnd: end } = field
    const before = field.value ?? text
    if (focused) {
      try {
        if (owner.execCommand?.('insertText', false, pasted)) return
      } catch { /* Use the field-local replacement below. */ }
      if (field.value !== before) return
    }
    if (typeof field.setRangeText === 'function') {
      field.setRangeText(pasted, start, end, 'end')
      updateText(field.value)
    } else {
      updateText(before.slice(0, start) + pasted + before.slice(end))
      field.setSelectionRange(start + pasted.length, start + pasted.length)
    }
  }

  // Window-level file drop: the whole window is the drop zone while this
  // composer is mounted. The ref always points at the latest addFiles so a
  // drop can never land in a previous scope's draft.
  const addFilesRef = useRef(addFiles)
  useEffect(() => { addFilesRef.current = addFiles })

  useEffect(() => {
    const hasFiles = (event: globalThis.DragEvent): event is globalThis.DragEvent & { dataTransfer: DataTransfer } =>
      event.dataTransfer?.types.includes('Files') ?? false
    // Every hovered node stays tracked until its own dragleave arrives.
    // Chromium fires dragenter on the new target BEFORE dragleave on the
    // old one, and can deliver that leave to a node already removed from
    // the DOM (never reaching window). Replacing the tracked node on entry
    // would drop the old node's listener and leak the depth counter, so
    // targets accumulate in a set; each decrements exactly once (removing
    // itself), and drop/dragend/unmount clears the whole set.
    const leaveTargets = new Set<EventTarget>()
    const handledLeave = new WeakSet<EventTarget>()
    // Same drop event arriving via node-direct and window bubble must land once.
    const handledDrop = new WeakSet<Event>()
    const trackedLeave = onTrackedDragLeave as unknown as EventListener
    const trackedDrop = onTrackedDrop as unknown as EventListener
    // Overlay covers only the chat column ([data-chat-drop-region] in
    // ChatArea), not the whole window. ResizeObserver on the region
    // (rather than a window resize listener) also tracks right-pane /
    // sidebar drags that resize the column mid-drag. The measured rect
    // is clipped to the visible <main> rect (during sidebar-collapse
    // animation the column can stick out past <main>, and pure position
    // changes do not fire ResizeObserver; size changes still do). A
    // missing region (or an empty intersection) falls back to a
    // full-window inset rect (no cached pixel width/height) and never
    // throws.
    let dropRectObserver: ResizeObserver | null = null
    let observedDropRegion: Element | null = null
    type DropRect = { top: number; left: number; width: number; height: number } | 'window'
    const measureDropRect = (): { rect: DropRect; region: Element | null } => {
      try {
        const region = document.querySelector?.('[data-chat-drop-region]') ?? null
        if (region && typeof region.getBoundingClientRect === 'function') {
          const r = region.getBoundingClientRect()
          let rect: DropRect = { top: r.top, left: r.left, width: r.width, height: r.height }
          try {
            const main = typeof region.closest === 'function' ? region.closest('main') : null
            if (main && typeof main.getBoundingClientRect === 'function') {
              const m = main.getBoundingClientRect()
              const left = Math.max(r.left, m.left)
              const top = Math.max(r.top, m.top)
              const right = Math.min(r.left + r.width, m.left + m.width)
              const bottom = Math.min(r.top + r.height, m.top + m.height)
              if (right - left <= 0 || bottom - top <= 0) return { rect: 'window', region }
              rect = { top, left, width: right - left, height: bottom - top }
            }
          } catch { /* keep the unclipped region rect */ }
          return { rect, region }
        }
      } catch { /* fall through to the window inset */ }
      return { rect: 'window', region: null }
    }
    // Preview iframes live outside the chat column (right pane/dialog):
    // a drop released over one would land in its child document and be
    // lost. While a file drag is active, exclude them from hit-testing
    // (inline pointerEvents only, original value restored on end) so
    // the parent document receives the drop; the visual overlay still
    // covers only the chat column. Sandbox attributes are untouched.
    // A MutationObserver on <body> (childList+subtree, same lifecycle
    // as the ResizeObserver: created on activation, disconnected on
    // deactivate/unmount) re-runs the suppression scan when a preview
    // iframe mounts mid-drag (e.g. right pane switching from its
    // loading placeholder to the HTML/PDF iframe); already-suppressed
    // elements are not re-recorded (Map guard in suppressPreviewIframes).
    const suppressedPreviews = new Map<Element, string>()
    const suppressPreviewIframes = () => {
      try {
        document.querySelectorAll?.('[data-file-drop-preview-iframe]')?.forEach(el => {
          if (suppressedPreviews.has(el)) return
          const style = (el as HTMLElement).style
          if (!style) return
          suppressedPreviews.set(el, style.pointerEvents ?? '')
          style.pointerEvents = 'none'
        })
      } catch { /* best-effort: preview exclusion only */ }
    }
    const restorePreviewIframes = () => {
      suppressedPreviews.forEach((pointerEvents, el) => {
        try { const style = (el as HTMLElement).style; if (style) style.pointerEvents = pointerEvents } catch { /* already gone */ }
      })
      suppressedPreviews.clear()
    }
    let previewMutationObserver: MutationObserver | null = null
    const startPreviewWatching = () => {
      if (previewMutationObserver || typeof MutationObserver === 'undefined' || !document.body) return
      try {
        previewMutationObserver = new MutationObserver(() => suppressPreviewIframes())
        previewMutationObserver.observe(document.body, { childList: true, subtree: true })
      } catch { previewMutationObserver = null }
    }
    const stopPreviewWatching = () => {
      previewMutationObserver?.disconnect()
      previewMutationObserver = null
    }
    const stopObservingDropRect = () => {
      dropRectObserver?.disconnect()
      dropRectObserver = null
      observedDropRegion = null
      stopPreviewWatching()
    }
    const activateDropOverlay = () => {
      suppressPreviewIframes()
      const { rect, region } = measureDropRect()
      setFileDropRect(rect)
      if (region && region !== observedDropRegion) {
        stopObservingDropRect()
        if (typeof ResizeObserver !== 'undefined') {
          try {
            dropRectObserver = new ResizeObserver(() => setFileDropRect(measureDropRect().rect))
            dropRectObserver.observe(region)
            // Also observe <main>: it can resize independently of the
            // column (its callback re-runs the same intersection measure).
            try {
              const main = typeof region.closest === 'function' ? region.closest('main') : null
              if (main) dropRectObserver.observe(main)
            } catch { /* region-only observation still applies */ }
            observedDropRegion = region
          } catch { dropRectObserver = null; observedDropRegion = null }
        }
      }
      startPreviewWatching()
      setFileDropActive(true)
    }
    const deactivateDropOverlay = () => {
      restorePreviewIframes()
      stopObservingDropRect()
      setFileDropActive(false)
    }
    const decrement = () => {
      dragDepth.current = Math.max(0, dragDepth.current - 1)
      if (!dragDepth.current) deactivateDropOverlay()
    }
    function onTrackedDragLeave(event: globalThis.DragEvent) {
      if (!hasFiles(event)) return
      event.stopPropagation?.()
      const target = event.target
      if (!target || !leaveTargets.has(target)) return
      leaveTargets.delete(target)
      target.removeEventListener('dragleave', trackedLeave)
      target.removeEventListener('drop', trackedDrop)
      handledLeave.add(target)
      decrement()
    }
    // A registered node unmounted before release still receives the drop
    // from Chromium's cached target, without bubbling to window — hence a
    // direct drop listener per node, mirroring the dragleave one. It
    // stopPropagation()s so the same event cannot re-enter via window.
    function onTrackedDrop(event: globalThis.DragEvent) {
      if (!hasFiles(event)) return
      event.preventDefault()
      event.stopPropagation?.()
      acceptDrop(event)
    }
    const acceptDrop = (event: globalThis.DragEvent & { dataTransfer: DataTransfer }) => {
      if (handledDrop.has(event)) return
      handledDrop.add(event)
      dragDepth.current = 0
      detachTargets()
      deactivateDropOverlay()
      addFilesRef.current(event.dataTransfer.files)
    }
    // Single idempotent entry point for both native dragenter and the
    // preview-iframe signal: only the first registration of a given target
    // counts depth (and hooks its self-cleaning dragleave + drop); repeats
    // of the same target — native enter, forwarded signal, dragover
    // repeats — never double-count.
    const registerTarget = (target: EventTarget | null) => {
      if (!target || leaveTargets.has(target) || typeof target.addEventListener !== 'function') return
      handledLeave.delete(target)
      leaveTargets.add(target)
      target.addEventListener('dragleave', trackedLeave)
      target.addEventListener('drop', trackedDrop)
      dragDepth.current += 1
      activateDropOverlay()
    }
    const detachTargets = () => {
      leaveTargets.forEach(target => {
        target.removeEventListener('dragleave', trackedLeave)
        target.removeEventListener('drop', trackedDrop)
      })
      leaveTargets.clear()
    }
    const onDragEnter = (event: globalThis.DragEvent) => {
      if (!hasFiles(event)) return
      event.preventDefault()
      registerTarget(event.target)
    }
    const onDragOver = (event: globalThis.DragEvent) => {
      if (!hasFiles(event)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
    }
    const onDragLeave = (event: globalThis.DragEvent) => {
      if (!hasFiles(event)) return
      // A tracked node's own listener owns its dragleave (and stops it
      // bubbling here); ignore the same leave if it still reaches window,
      // whether already handled directly or still pending.
      if (!event.target) { decrement(); return }
      if (leaveTargets.has(event.target) || handledLeave.has(event.target)) return
      decrement()
    }
    // Best-effort preview bridge: Chromium forwards drag events into a
    // same-process child frame, so the parent document may never dispatch
    // dragenter/dragover to the <iframe> element at all (and a first hit
    // inside the sandboxed HTML / PDF-viewer child document is a known
    // unsupported path — Electron exposes no native external-drag boundary
    // events for webContents/BrowserWindow to cover it). When the element
    // does get an event, NativeDocumentDialog forwards it here; the source
    // is the same iframe element a native enter would carry, so the shared
    // registerTarget dedupes signal + native enter on one target to a
    // single depth count, balanced by that element's one dragleave.
    const onPreviewFileDrag = (event: Event) => {
      const source = (event as CustomEvent<{ source?: EventTarget }>).detail?.source
      registerTarget(source ?? null)
    }
    const onDrop = (event: globalThis.DragEvent) => {
      if (!hasFiles(event)) return
      event.preventDefault()
      acceptDrop(event)
    }
    const onDragEnd = () => {
      dragDepth.current = 0
      detachTargets()
      deactivateDropOverlay()
    }
    window.addEventListener('dragenter', onDragEnter)
    window.addEventListener('dragover', onDragOver)
    window.addEventListener('dragleave', onDragLeave)
    window.addEventListener('drop', onDrop)
    window.addEventListener('dragend', onDragEnd)
    window.addEventListener('hermes-bot:preview-file-drag', onPreviewFileDrag)
    return () => {
      dragDepth.current = 0
      detachTargets()
      stopObservingDropRect()
      restorePreviewIframes()
      window.removeEventListener('dragenter', onDragEnter)
      window.removeEventListener('dragover', onDragOver)
      window.removeEventListener('dragleave', onDragLeave)
      window.removeEventListener('drop', onDrop)
      window.removeEventListener('dragend', onDragEnd)
      window.removeEventListener('hermes-bot:preview-file-drag', onPreviewFileDrag)
    }
  }, [])

  const voiceNode = <VoiceControls voice={voice} busy={busy} hasVoiceInput={hasVoiceInput} />
  const sendActions = showBusyModes && !awaitingApproval && canSend
    ? HERMES_BUSY_SEND_MODES.map(({ value, label }) => (
      <MenuItem key={value} disabled={value === 'steer' && !canSteer} onSelect={() => submit(value)}>{t(label)}</MenuItem>
    ))
    : undefined

  // Portalled to <body>: above every Dialog (overlay z-40 / content z-50).
  // Fixed to the measured chat-column rect ([data-chat-drop-region] in
  // ChatArea, clipped to <main>; full-window inset fallback when missing),
  // so it is a real hit target only inside that column — a drop over a
  // preview <iframe> there lands on the overlay in the parent document
  // and bubbles to the handler above, while sidebar/right-pane drags
  // stay outside the rect and keep reaching the window handlers (except
  // preview iframes, which are excluded from hit-testing while a file
  // drag is active — see suppressPreviewIframes). Entry uses the
  // existing fade-in token; no infinite pulse.
  const fileDropOverlay = fileDropActive ? createPortal(
    <div data-file-drop-overlay="" role="status"
      style={fileDropRect && fileDropRect !== 'window'
        ? { top: fileDropRect.top, left: fileDropRect.left, width: fileDropRect.width, height: fileDropRect.height }
        : { top: 0, left: 0, right: 0, bottom: 0 }}
      className="pointer-events-auto fixed z-[60]">
      <div className="absolute inset-3 animate-fade-in overflow-hidden rounded-[20px] border-2 border-dashed border-accent-600/80 bg-main/70 shadow-sm transition-colors">
        <div aria-hidden className="absolute inset-0 bg-accent-600/[0.06]" />
        <div className="relative flex h-full flex-col items-center justify-center gap-2 px-6 text-center text-ink">
          <span aria-hidden className="flex size-14 items-center justify-center rounded-2xl bg-accent-600 text-white shadow-lg shadow-accent-600/25">
            <FileUp className="size-7" />
          </span>
          <p className="text-[15px] font-medium">{t('Release to add attachments')}</p>
          <p className="text-[13px] text-ink-secondary">{t('Added to the current conversation draft')}</p>
        </div>
      </div>
    </div>, document.body) : null

  return (
    <div className="relative z-10 -mt-3 shrink-0 px-6 pt-5 pb-5 before:pointer-events-none before:absolute before:inset-x-0 before:top-0 before:h-6 before:bg-gradient-to-b before:from-transparent before:via-main/88 before:to-main">
      {usage?.scope === scope && (
        <Suspense fallback={null}>
          <HermesSessionUsageDialog accountId={bot.activeAccountId} sessionId={usage.sessionId}
            onClose={() => setUsage(undefined)} />
        </Suspense>
      )}
      {fileDropOverlay}
      <div className="relative mx-auto max-w-[820px] px-2">
        {activeSuggestion && (
          <SlashCommandMenu menuId={menuId} suggestions={suggestions} activeSuggestion={activeSuggestion} onSelect={chooseSlash} />
        )}
        {sendPaused ? (
          <p role="status" className="mb-2 px-2 text-[12px] text-ink-secondary">
            {pendingNavigation === 'main' ? t('正在返回主对话…') : pendingNavigation === 'create'
              ? t('正在新建会话…') : t('正在回退会话，草稿会保留。请在回退结束后手动发送。')}
          </p>
        ) : ((runningCommand && runningCommand !== 'compress') || slashNotice?.scope === scope) && (
          <p role={slashNotice?.error && !runningCommand ? 'alert' : 'status'}
            className={cn('mb-2 px-2 text-[12px]', slashNotice?.error ? 'text-status-error' : 'text-ink-secondary')}>
            {runningCommand ? t('正在执行 Hermes 命令…') : (slashNotice?.text ? t(slashNotice.text) : undefined)}
          </p>
        )}
        {bot.platformId === 'hermes' && <LocalMessageRecovery key={scope} bot={bot}
          blocked={Boolean(text || replyTarget || attachments.length || missingFiles.length || sendPaused || runningCommand || voice.voiceControlsActive)}
          onRestored={() => {
            setRestoredDraft(value => value + 1)
            textareaRef.current?.focus()
          }} />}
        {unsavedDraft && (
          <p role="alert" className="mb-2 flex items-center gap-2 px-2 text-[12px] text-status-error">
            <span className="min-w-0 flex-1">{t('草稿未完整保存，重启后可能丢失改动。请先备份正文和附件。')}</span>
            <button type="button" className="shrink-0 underline" onClick={retryDraftPersistence}>{t('重试保存')}</button>
          </p>
        )}
        {missingFiles.length > 0 && (
          <p role="alert" className="mb-2 flex items-center gap-2 px-2 text-[12px] text-status-error">
            <span className="max-h-[min(12vh,6rem)] min-w-0 flex-1 overflow-y-auto overscroll-contain [overflow-wrap:anywhere]">
              {t('上次的附件草稿在重启后已失效：{names}。请重新添加，或清除提示后仅发送现有内容。', {
                names: missingFiles.map(item => item.name).join(t('、'))
              })}
            </span>
            <button type="button" aria-label={t('清除失效附件草稿提示')} className="shrink-0 underline"
              onClick={() => { clearLostAttachmentDraft(scope); textareaRef.current?.focus() }}>
              {t('清除失效附件提示')}
            </button>
          </p>
        )}
        {limitedMessage && (
          <p role="alert" className="mb-2 px-2 text-[12px] text-status-error">
            {limitedMessage}
          </p>
        )}
        {account && !connected && !hideNotice && (
          <ConnectionNotice
            account={account}
            onConnect={() => onConnect(account.id)}
          />
        )}
        {voice.voiceCaptureActive && voice.partialTranscript.trim() && (
          <p
            role="status"
            aria-live="polite"
            data-voice-partial=""
            className="mb-1.5 min-w-0 truncate px-2 text-[12px] text-ink-secondary"
            title={voice.partialTranscript}
          >
            {t('实时识别：{text}', { text: voice.partialTranscript })}
          </p>
        )}
        {voice.voiceControlsActive && (
          <div className="mb-1.5 flex flex-wrap items-center justify-end gap-1 px-2">
            {voiceNode}
          </div>
        )}
        {connected && <BackgroundProcessStatus bot={bot} composerRef={textareaRef} />}
        {connected && queueHeld && (
          <div
            role="status"
            data-queue-held-bar=""
            className="mb-2 flex flex-col gap-1.5 rounded-xl border border-line bg-composer px-3 py-1.5 text-[12px] text-ink-secondary shadow-soft"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="truncate">{t('队列已暂挂，排队中的消息将等待您恢复后继续发送')}</span>
              <button
                type="button"
                data-resume-queue-btn=""
                disabled={resumingQueue || pendingRewind}
                onClick={() => {
                  if (useBotStore.getState().pendingSessionRewind(bot.id)) return
                  setResumeQueueError(undefined)
                  setResumingQueue(true)
                  void useBotStore.getState().resumeHermesQueue(bot.id)
                    .then((ok) => {
                      if (!ok) {
                        const err = useBotStore.getState().chatActionErrors[bot.id]
                        setResumeQueueError(err ? t(err) : t('恢复队列失败，请重试'))
                      }
                    })
                    .catch((error) => {
                      setResumeQueueError(error instanceof Error ? t(error.message) : t('恢复队列失败，请重试'))
                    })
                    .finally(() => setResumingQueue(false))
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-accent-600 px-2.5 py-1 text-[11.5px] font-medium text-white hover:bg-accent-700 disabled:opacity-50"
              >
                <Play className="size-3 fill-current" aria-hidden />
                {resumingQueue ? t('正在恢复…') : t('继续队列')}
              </button>
            </div>
            {resumeQueueError && (
              <p role="alert" data-resume-queue-error="" className="text-[11.5px] text-status-error [overflow-wrap:anywhere]">
                {t(resumeQueueError)}
              </p>
            )}
          </div>
        )}

        <div
          className={cn(
            'bg-composer composer-shell p-2 ring-[0.5px] ring-ink/10 shadow-composer transition-[border-radius,box-shadow] duration-200',
            expanded ? 'rounded-[18px]' : 'rounded-[22px]',
            'hover:ring-ink/[0.22] focus-within:ring-ink/[0.22]'
          )}
        >
          {replyTarget && (
            <ReplyQuoteBanner botName={bot.name} replyTarget={replyTarget} onClear={() => setReplyTarget(bot.id, null)} />
          )}
          {attachments.length > 0 && <AttachmentDraftList apiKeyMode={bot.platformId === 'hermes' && !bot.hermesFace} attachments={attachments} draft={draft} />}

          <div className="flex items-end gap-1">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              hidden
              onChange={(event) => {
                addFiles(event.target.files)
                event.target.value = ''
              }}
            />
            <HermesSessionCommands key={scope} bot={bot} sending={sending} connected={connected} running={runningCommand} sendPaused={Boolean(sendPaused)} sendActions={sendActions}
              onOpenChange={open => { if (open) focusAfterMenu.current = false }}
              onCloseAutoFocus={event => {
                if (!focusAfterMenu.current) return
                focusAfterMenu.current = false
                if (typeof document !== 'undefined' && document.activeElement && document.activeElement !== document.body) return
                event.preventDefault()
                textareaRef.current?.focus()
              }}
              changingConnection={Boolean(account?.pending)}
              onUpload={() => fileInputRef.current?.click()}
              onCommand={(name, isBusy) => executeCommand({ name, argument: '' }, isBusy, false)} />
            <textarea
              ref={textareaRef}
              data-chat-composer=""
              data-approval-shortcut-ready={emptyForShortcut || undefined}
              role="combobox"
              aria-expanded={Boolean(activeSuggestion)}
              aria-autocomplete="list"
              value={text}
              rows={1}
              onChange={event => updateText(event.target.value)}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              aria-controls={activeSuggestion ? menuId : undefined}
              aria-activedescendant={activeSuggestion ? menuId + '-' + activeSuggestion.name : undefined}
              onKeyDown={onKeyDown}
              onPaste={onPaste}
              placeholder={pendingClarify ? t('请先回应上方问题，或输入下一条消息…') : awaitingApproval ? t('输入下一条消息…') :
                showBusyModes && sendMode === 'queue' && pendingSettings ? t('排队发送，下一轮应用预设…') :
                showBusyModes && sendMode === 'steer' ? t('追加指示…') : t('Message {name}', { name: bot.name })}
              aria-label={t('Message {name}', { name: bot.name })}
              className="block max-h-[200px] min-h-7 min-w-0 flex-1 resize-none bg-transparent px-1.5 py-[3px] text-[14.5px] leading-[22px] text-ink outline-none [field-sizing:content] placeholder:text-ink-muted"
            />
            {!busy && !voice.voiceControlsActive && voiceNode}
            {showStop && (
              <button
                key="stop"
                type="button"
                onClick={onCancel}
                disabled={stopping}
                aria-busy={stopping}
                aria-label={stopping ? t('正在等待停止确认') : t('Stop generating')}
                title={stopping ? t('正在等待停止确认') : t('Stop generating')}
                style={actionStyle}
                className="composer-action press-icon grid size-7 shrink-0 place-items-center rounded-full"
              >
                {stopping ? <Loader2 className="size-3.5 animate-spin" /> : <Square className="size-3 fill-current" />}
              </button>
            )}
            {(hasContent || (!busy && !hasVoiceInput)) && (
              <button
                key="send"
                type="button"
                onClick={() => submit()}
                disabled={!canSend}
                style={actionStyle}
                aria-label={showBusyModes ? sendModeLabel : t('Send message')}
                title={showBusyModes ? `${sendModeLabel} · Enter` : t('Send (Enter)')}
                className="composer-action press-icon grid size-7 shrink-0 place-items-center rounded-full"
              >
                <ArrowUp className="size-3.5" strokeWidth={2.25} />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
