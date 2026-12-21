import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import * as RadixDialog from '@radix-ui/react-dialog'
import { useShallow } from 'zustand/react/shallow'
import type { AttachmentMeta } from '@adapters/types'
import { BotAvatar } from '@/components/ui/Avatar'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { apiAddressChange, canSendFromAccount, getBotAccounts, isVisibleHermesBot } from '@/lib/selectors'
import { useBotStore, type HermesSendMode } from '@/store/botStore'
import { botSessionResetVersion } from '@/store/botStoreAccounts'
import { SYNC_FAILED_TEXT } from '@/store/botStoreTypes'
import { hasBotApproval, useHermesApprovalNotices } from '@/store/hermesApprovalNotices'
import { hermesStatusSessionId, isHermesSessionCompressing, useHermesSessionActivity } from '@/store/hermesSessionActivity'
import { hermesConversationScope, hermesModelTargetKey } from '@/store/prefsStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { HermesSubagentPanel } from './HermesSubagentPanel'
import { ChatHeader } from './ChatHeader'
import { Composer, composerViewKey } from './Composer'
import { composerScope } from './composerDrafts'
import { isHermesChatMessage, isHermesPromptSending } from './hermesChatPresentation'
import { MessageList } from './MessageList'
import type { OpenShareEventDetail } from './ShareConversationDialog'
import { useHermesGatewayTurn } from './useHermesGatewayTurn'
import { useT } from '@/lib/i18n'

const ShareConversationDialog = lazy(() =>
  import('./ShareConversationDialog').then(({ ShareConversationDialog }) => ({ default: ShareConversationDialog }))
)

function ShareDialogHost({
  bot,
  messages,
  aroundMessages,
  pendingDetail,
  onReplay,
  onClosed
}: {
  bot: Bot
  messages: ChatMessage[]
  aroundMessages?: ChatMessage[]
  pendingDetail: React.MutableRefObject<OpenShareEventDetail | null>
  onReplay: (detail: OpenShareEventDetail) => void
  onClosed: () => void
}) {
  useEffect(() => {
    const detail = pendingDetail.current
    if (detail) {
      pendingDetail.current = null
      onReplay(detail)
    }
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    let seenDialog = Boolean(document.querySelector('[role="dialog"]'))
    let closeTimer: ReturnType<typeof setTimeout> | undefined
    const checkClosed = () => {
      const hasDialog = Boolean(document.querySelector('[role="dialog"]'))
      if (hasDialog) {
        seenDialog = true
        if (closeTimer) {
          clearTimeout(closeTimer)
          closeTimer = undefined
        }
      } else if (seenDialog && !closeTimer) {
        closeTimer = setTimeout(() => {
          closeTimer = undefined
          if (!document.querySelector('[role="dialog"]')) onClosed()
        }, 220)
      }
    }
    const observer = new MutationObserver(checkClosed)
    observer.observe(document.body, { childList: true })
    checkClosed()
    return () => {
      observer.disconnect()
      if (closeTimer) clearTimeout(closeTimer)
    }
  }, [pendingDetail, onReplay, onClosed])

  return <ShareConversationDialog bot={bot} messages={messages} aroundMessages={aroundMessages} />
}

const NO_MESSAGES: ChatMessage[] = []
const NO_ACCOUNTS: BotAccount[] = []
const ChatComposer = memo(Composer)

const STARTERS = [
  'What can you help me with?',
  'Draft a short status update for the team',
  'Brainstorm five names for a side project'
]

const ConversationIntro = memo(function ConversationIntro({
  bot,
  canSend,
  needsPlatformLogin,
  onPick,
  onPlatformLogin
}: {
  bot: Bot
  canSend: boolean
  needsPlatformLogin: boolean
  onPick: (text: string) => void
  onPlatformLogin?: () => void
}) {
  const t = useT()
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-5 px-8 pb-6 text-center">
      <div className="flex flex-col items-center gap-3">
        <BotAvatar
          emoji={bot.emoji}
          seed={bot.id}
          hermesFace={bot.hermesFace}
          avatar={bot.avatar}
          avatarShape={bot.avatarShape}
          avatarColor={bot.avatarColor}
          avatarEyeColor={bot.avatarEyeColor}
          platformId={bot.platformId}
          size="lg"
        />
        <h2 className="text-[17px] leading-6 font-medium tracking-tight text-ink">{bot.name}</h2>
      </div>
      {bot.hermesProfileMissing ? null : needsPlatformLogin && onPlatformLogin ? (
        <div className="flex flex-wrap items-center justify-center gap-2">
          <Button variant="primary" size="lg" onClick={onPlatformLogin}>
            {t('Connect Hermes')}
          </Button>
        </div>
      ) : (
        <div className="flex max-w-xl flex-wrap justify-center gap-2">
          {STARTERS.map(key => t(key)).map((starter) => (
            <Button key={starter} size="sm" disabled={!canSend} onClick={() => onPick(starter)} className="h-8 bg-surface/90 text-[13px] font-normal shadow-soft">
              {starter}
            </Button>
          ))}
        </div>
      )}
    </div>
  )
})

export const ChatArea = memo(function ChatArea() {
  const t = useT()
  const bot = useBotStore((s) =>
    s.bots.find(
      (b) =>
        b.platformId === 'hermes' &&
        b.id === s.selectedBotId &&
        !(b.hermesFace && s.accounts[b.activeAccountId]?.gatewaySignedOut === true)
    )
  )
  // Keep the textarea (including any IME composition) on the same view as MessageList.
  // Composer still receives the assigned session ID for drafts, attachments and sends.
  const composerKey = useBotStore(state => bot && composerViewKey(bot, state.hermesSessionViews))
  // Returning to the unnamed draft after a reset must not reuse its adopted editor.
  const resetVersion = bot && botSessionResetVersion(bot)
  const adopted = Boolean(bot && composerScope(bot) !== composerKey)
  const [editor, setEditor] = useState({ adopted, generation: 0 })
  const generation = editor.adopted && !adopted ? editor.generation + 1 : editor.generation
  if (adopted !== editor.adopted) setEditor({ adopted, generation })
  const sessionError = useBotStore((s) => s.selectedBotId ? s.hermesSessionErrors[s.selectedBotId] : undefined)
  const chatActionError = useBotStore((s) => s.selectedBotId ? s.chatActionErrors[s.selectedBotId] : undefined)
  const chatActionNotice = useBotStore((s) => s.selectedBotId ? s.chatActionNotices?.[s.selectedBotId] : undefined)
  const rawForceStopOffer = useBotStore((s) => s.selectedBotId ? s.forceStopOffers?.[s.selectedBotId] : undefined)
  const forceStopPending = useBotStore((s) => s.selectedBotId ? Boolean(s.forceStopPending?.[s.selectedBotId]) : false)
  const rawDescendant = useBotStore((s) => s.selectedBotId ? s.hermesLatestDescendants?.[s.selectedBotId] : undefined)
  const rawAroundView = useBotStore((s) => s.selectedBotId ? s.hermesAroundViews?.[s.selectedBotId] : undefined)
  const accounts = useBotStore(useShallow((s) => bot ? getBotAccounts(bot, s.accounts) : NO_ACCOUNTS))
  const messages = useBotStore((s) => (s.selectedBotId ? s.messages[s.selectedBotId] : undefined) ?? NO_MESSAGES)
  const typing = useBotStore((s) => (s.selectedBotId ? s.typing[s.selectedBotId] === true : false))
  const pendingNavigation = useBotStore(s => bot && s.pendingSessionNavigation(bot.id))
  const pendingRewind = useBotStore(s => bot && s.pendingSessionRewind(bot.id))
  const cancelGeneration = useBotStore((s) => s.cancelGeneration)
  const forceInterruptGeneration = useBotStore((s) => s.forceInterruptGeneration)
  const clearChatActionNotice = useBotStore((s) => s.clearChatActionNotice)
  const checkHermesLatestDescendant = useBotStore((s) => s.checkHermesLatestDescendant)
  const switchHermesSession = useBotStore((s) => s.switchHermesSession)
  const connectAccount = useBotStore((s) => s.connectAccount)
  const setAddBotOpen = useBotStore((s) => s.setAddBotOpen)
  const hasBots = useBotStore((s) => s.bots.some((b) => isVisibleHermesBot(b, s.accounts)))
  const hasEarlierHistory = useBotStore(s => Boolean(bot && typeof s.hermesHistoryOffsets[hermesConversationScope(bot)] === 'number'))

  const activeAccount = accounts.find((account) => account.id === bot?.activeAccountId)
  const changingAddress = Boolean(apiAddressChange(activeAccount))
  const connected = !bot?.hermesProfileMissing && canSendFromAccount(activeAccount)
  const connecting = !bot?.hermesProfileMissing && activeAccount?.pending === true
  const pendingApproval = useHermesApprovalNotices(s => Boolean(bot && hasBotApproval(bot, s.byAccount[bot.activeAccountId])))
  const gatewayTurn = useHermesGatewayTurn(connected && bot?.hermesFace ? bot : undefined, typing)
  const target = hermesModelTargetKey(bot?.activeAccountId ?? '', bot && hermesStatusSessionId(bot))
  // Display freshness must not change sending safeguards or restart approval recovery.
  const lastTurn = useHermesSessionActivity(s => gatewayTurn === 'unconfirmed' ? s.gatewayTurns[target] : gatewayTurn)
  const controlTurn = typing && lastTurn === 'working' ? undefined : lastTurn
  const restoreWaiting = controlTurn === 'waiting'
  const compressing = useHermesSessionActivity(s => Boolean(bot && isHermesSessionCompressing(s, target, gatewayTurn)))
  const knownSession = bot?.activeSessionId || bot?.hermesPreview?.sessionId
  const loadedHistory = useHermesSessionActivity(s => bot && knownSession && s.historyReads[hermesModelTargetKey(bot.activeAccountId, knownSession)])
  const isDiscovering = useHermesSessionActivity(s => Boolean(bot && s.discoveringBots[bot.id]))
  const discoveredEmpty = useHermesSessionActivity(s => Boolean(bot && s.discoveredEmpty[bot.id]))
  const isLoadingHistory = useHermesSessionActivity(s => Boolean(bot && knownSession && s.loadingHistory[hermesModelTargetKey(bot.activeAccountId, knownSession)]))
  const botId = bot?.id
  const activeAccountId = bot?.activeAccountId
  const activeSessionId = bot?.activeSessionId
  const profileMissing = Boolean(bot?.hermesProfileMissing)
  const hasAroundView = Boolean(
    rawAroundView &&
    !profileMissing &&
    activeSessionId &&
    rawAroundView.accountId === activeAccountId &&
    rawAroundView.sessionId === activeSessionId
  )
  const hasMessages = messages.some(isHermesChatMessage) || hasAroundView
  const awaitingInitialDiscovery = Boolean(
    bot?.hermesFace && !bot.activeSessionId && !bot.hermesSessionKey && !bot.hermesPreview?.sessionId && !discoveredEmpty && !hasMessages
  )
  const hasDiscoverableKnownSession = Boolean(
    knownSession && !knownSession.startsWith('draft_') && (bot?.activeSessionId || !discoveredEmpty)
  )
  const openingHistory = (connected || connecting) && !chatActionError && (
    (connecting && !hasMessages && Boolean(bot?.hermesFace)) ||
    awaitingInitialDiscovery ||
    isDiscovering ||
    (!loadedHistory && (isLoadingHistory || hasDiscoverableKnownSession))
  )

  const sessionKey = bot?.hermesSessionKey
  // A keyboard, retry or menu handler may still belong to the previous render.
  const currentSendTarget = useCallback(() => {
    const state = useBotStore.getState()
    if (!botId || state.selectedBotId !== botId || state.pendingSessionNavigation(botId) ||
        state.pendingSessionRewind(botId)) return
    const current = state.bots.find(entry => entry.id === botId)
    if (!current || current.hermesProfileMissing || current.activeAccountId !== activeAccountId ||
        current.activeSessionId !== activeSessionId || current.hermesSessionKey !== sessionKey ||
        botSessionResetVersion(current) !== resetVersion ||
        !canSendFromAccount(state.accounts[current.activeAccountId])) return
    return current
  }, [botId, activeAccountId, activeSessionId, sessionKey, resetVersion])
  const onSend = useCallback(
    (text: string, attachments: AttachmentMeta[] = [], mode?: HermesSendMode) => {
      const current = currentSendTarget()
      if (!current) return false
      void useBotStore.getState().sendMessage(current.id, text, attachments, true, mode)
      return true
    },
    [currentSendTarget]
  )
  const onRetry = useCallback(
    (messageId: string, fallback?: 'current-settings') => {
      const current = currentSendTarget()
      if (current) void useBotStore.getState().retryMessage(current.id, messageId, fallback)
    },
    [currentSendTarget]
  )
  const onCancel = useCallback(() => {
    if (botId) void cancelGeneration(botId, { holdQueue: true }).catch((error: unknown) => console.error('[hermesbot] Could not stop generation', error instanceof Error ? error.name : typeof error))
  }, [botId, cancelGeneration])
  const onConnect = useCallback((accountId: string) => void connectAccount(accountId), [connectAccount])
  const [forceStopDialogOpen, setForceStopDialogOpen] = useState(false)
  const cancelForceStopRef = useRef<HTMLButtonElement>(null)
  const lastDescendantCheckKey = useRef<string | undefined>(undefined)
  const [dismissedDescendantKey, setDismissedDescendantKey] = useState<string | undefined>(undefined)
  const [switchingDescendant, setSwitchingDescendant] = useState(false)
  const botSessionId = bot ? (hermesStatusSessionId(bot) ?? bot.activeSessionId) : undefined
  const forceStopOffer =
    bot &&
    rawForceStopOffer &&
    rawForceStopOffer.botId === bot.id &&
    rawForceStopOffer.accountId === bot.activeAccountId &&
    rawForceStopOffer.sessionId === botSessionId &&
    rawForceStopOffer.sessionKey === bot.hermesSessionKey
      ? rawForceStopOffer
      : undefined

  useEffect(() => {
    if (!forceStopOffer) setForceStopDialogOpen(false)
  }, [forceStopOffer])

  useEffect(() => {
    if (!chatActionNotice || !botId) return
    const timer = setTimeout(() => clearChatActionNotice(botId), 4_000)
    return () => clearTimeout(timer)
  }, [chatActionNotice, botId, clearChatActionNotice])

  useEffect(() => {
    if (!botId || !activeSessionId || activeSessionId.startsWith('draft_') || !connected || profileMissing) return
    if (typeof checkHermesLatestDescendant !== 'function') return
    const checkKey = `${botId}:${activeAccountId ?? ''}:${activeSessionId}`
    if (lastDescendantCheckKey.current === checkKey) return
    lastDescendantCheckKey.current = checkKey
    void Promise.resolve(checkHermesLatestDescendant(botId, activeSessionId)).catch(() => {})
  }, [botId, activeAccountId, activeSessionId, connected, profileMissing, checkHermesLatestDescendant])

  const [shareMounted, setShareMounted] = useState(false)
  const pendingShareDetail = useRef<OpenShareEventDetail | null>(null)
  const replayingShare = useRef(false)
  const replayShare = useCallback((detail: OpenShareEventDetail) => {
    replayingShare.current = true
    try {
      window.dispatchEvent(new CustomEvent<OpenShareEventDetail>('hermes-bot:open-share', { detail }))
    } finally {
      replayingShare.current = false
    }
  }, [])
  const unmountShare = useCallback(() => {
    pendingShareDetail.current = null
    setShareMounted(false)
  }, [])

  useEffect(() => {
    setShareMounted(false)
    pendingShareDetail.current = null
  }, [botId])

  useEffect(() => {
    if (!botId) return
    const onOpenShare = (event: Event) => {
      if (replayingShare.current) return
      const detail = (event as CustomEvent<OpenShareEventDetail>).detail
      if (!detail || detail.botId !== botId) return
      if (!shareMounted) {
        pendingShareDetail.current = detail
        setShareMounted(true)
      }
    }
    window.addEventListener('hermes-bot:open-share', onOpenShare)
    return () => window.removeEventListener('hermes-bot:open-share', onOpenShare)
  }, [botId, shareMounted])

  if (!bot) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <div className="drag-region h-[52px] shrink-0" />
        {hasBots ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 pb-[52px]">
            <p className="text-[13px] text-ink-muted">{t('Select a bot')}</p>
          </div>
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center gap-4 pb-[52px]">
            <h1 className="text-xl font-semibold tracking-tight text-ink">Hermes Bot</h1>
            <p className="text-sm text-ink-secondary">{t('连接 Hermes 网关，打开已有会话或开始新对话。')}</p>
            <Button variant="primary" onClick={() => setAddBotOpen(true)}>{t('Connect Hermes')}</Button>
          </div>
        )}
      </div>
    )
  }

  const needsPlatformLogin = !bot.hermesProfileMissing && activeAccount?.connectionGate !== 'unverified' &&
    (activeAccount?.status === 'offline' || activeAccount?.connectionGate === 'manual' || activeAccount?.connectionGate === 'network-lost')
  const openAccountSettings = () => useBotStore.getState().setSettingsOpen(true, 'hermes-accounts')
  const descendantTargetId = rawDescendant?.sessionId
  const descendantFound = (rawDescendant as { found?: boolean } | undefined)?.found ?? true
  const descendantMatchesAccount = Boolean(rawDescendant && rawDescendant.accountId === bot.activeAccountId)
  const descendantMatchesSession = !rawDescendant?.requestedSessionId || rawDescendant.requestedSessionId === bot.activeSessionId
  const descendantBannerKey = descendantTargetId
    ? `${bot.id}:${bot.activeAccountId}:${bot.activeSessionId ?? ''}:${descendantTargetId}`
    : undefined
  const showDescendantBanner = Boolean(
    !bot.hermesProfileMissing &&
    rawDescendant &&
    descendantFound &&
    rawDescendant.changed &&
    descendantMatchesAccount &&
    descendantMatchesSession &&
    descendantTargetId &&
    descendantTargetId !== bot.activeSessionId &&
    descendantBannerKey !== dismissedDescendantKey
  )

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      <div data-chat-drop-region="" className="relative flex min-h-0 min-w-0 flex-1 flex-col">
        <div
          className="chat-top-fade pointer-events-none absolute inset-x-0 top-0 z-10 pb-3 [&>*]:pointer-events-auto"
        >
          <ChatHeader key={`${bot.id}:${bot.activeAccountId}`} bot={bot} />
          {bot.platformId === 'hermes' && <HermesSubagentPanel bot={bot} />}
          {sessionError && (
            <div className="mx-4 my-2 flex items-center rounded-xl border border-status-error/25 bg-surface/95 px-3 py-2 shadow-soft backdrop-blur-sm sm:mx-6">
              <p role="alert" className="min-w-0 text-[12.5px] leading-[18px] text-status-error [overflow-wrap:anywhere]">
                {t('Could not start a new conversation. {reason}', { reason: t(sessionError) })}
              </p>
            </div>
          )}
          {(chatActionError || forceStopOffer) && (
            <div className="mx-4 my-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-surface/95 px-3 py-1.5 shadow-soft backdrop-blur-sm sm:mx-6">
              {chatActionError && (
                <p role="alert" className="min-w-0 flex-1 text-[12.5px] leading-[18px] text-status-error [overflow-wrap:anywhere]">
                  {t(chatActionError)}
                </p>
              )}
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                {chatActionError === SYNC_FAILED_TEXT && !forceStopOffer && connected && bot.platformId === 'hermes' && !bot.hermesProfileMissing && !typing && (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => void useBotStore.getState().refreshHermesChat(bot.id, false, false, { userInitiated: true }).catch(() => undefined)}
                  >
                    {t('重试')}
                  </Button>
                )}
                {forceStopOffer && (
                  <Button
                    size="sm"
                    variant="danger-confirm"
                    disabled={forceStopPending}
                    onClick={() => setForceStopDialogOpen(true)}
                    className="h-auto min-h-7 max-w-full py-1 whitespace-normal text-left"
                  >
                    {forceStopPending ? t('正在强制停止…') : t('强制停止会话…')}
                  </Button>
                )}
              </div>
            </div>
          )}
          {showDescendantBanner && descendantTargetId && (
            <div
              role="status"
              data-descendant-banner=""
              className="mx-4 my-2 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-surface/95 px-3 py-2 text-[12.5px] text-ink shadow-soft sm:mx-6"
            >
              <span className="min-w-0 flex-1 text-ink-secondary [overflow-wrap:anywhere]">
                {t('此会话已压缩并续写到新会话')}
              </span>
              <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant="primary"
                  disabled={switchingDescendant}
                  onClick={() => {
                    if (!botId) return
                    setSwitchingDescendant(true)
                    void Promise.resolve(switchHermesSession(botId, descendantTargetId))
                      .catch(() => {})
                      .finally(() => setSwitchingDescendant(false))
                  }}
                >
                  {t('前往最新会话')}
                </Button>
                <IconButton
                  size="sm"
                  label={t('关闭提示')}
                  onClick={() => setDismissedDescendantKey(descendantBannerKey)}
                >
                  <X aria-hidden />
                </IconButton>
              </div>
            </div>
          )}
          {chatActionNotice && !chatActionError && (
            <div className="mx-4 my-2 flex items-center rounded-xl border border-line bg-surface/95 px-3 py-1.5 shadow-soft backdrop-blur-sm sm:mx-6">
              <p role="status" className="min-w-0 text-[12.5px] leading-[18px] text-ink-secondary [overflow-wrap:anywhere]">
                {t(chatActionNotice)}
              </p>
            </div>
          )}
        </div>
        {!hasMessages && !hasEarlierHistory && !typing && !gatewayTurn && !compressing && !openingHistory && (!chatActionError || !connected || needsPlatformLogin) && !pendingApproval ? (
          <div className="flex min-h-0 flex-1 flex-col pt-[52px]">
            <ConversationIntro
              bot={bot}
              canSend={connected && !pendingNavigation && !pendingRewind}
              needsPlatformLogin={needsPlatformLogin}
              onPick={(text) => onSend(text)}
              onPlatformLogin={openAccountSettings}
            />
          </div>
        ) : !hasMessages && !hasEarlierHistory && openingHistory && !pendingApproval && !(restoreWaiting && activeSessionId) ? (
          <div className="flex min-h-0 flex-1 items-center justify-center pt-[52px] text-[13px] text-ink-secondary">
            <span>{t('正在同步会话记录…')}</span>
          </div>
        ) : (
          <MessageList bot={bot} messages={messages} accounts={accounts} typing={typing} gatewayTurn={gatewayTurn}
            restoreWaiting={restoreWaiting} onRetry={connected && !pendingNavigation && !pendingRewind ? onRetry : undefined} />
        )}
        {bot.hermesProfileMissing && <p role="status" className="mx-auto px-5 py-2 text-[12px] text-ink-secondary">
          {t('网关未列出此 Bot，正在查看本机保留的会话。')}
        </p>}
        {changingAddress && <p role="status" className="mx-auto px-5 py-2 text-[12px] text-ink-secondary">
          {t('正在更换 API Server 地址，暂时无法发送消息。')}
        </p>}
        <ChatComposer
          key={`${resetVersion}:${generation}:${composerKey}`}
          viewKey={composerKey}
          bot={bot}
          account={changingAddress ? { ...activeAccount!, pending: true } : activeAccount}
          typing={typing}
          externalTurn={controlTurn}
          sending={isHermesPromptSending(messages)}
          pendingNavigation={pendingNavigation}
          pendingRewind={pendingRewind}
          onSend={onSend}
          onCancel={onCancel}
          onConnect={onConnect}
          hideNotice={changingAddress || bot.hermesProfileMissing || (needsPlatformLogin && !hasMessages && !typing && !gatewayTurn)}
        />
      </div>
      <RadixDialog.Root
        open={forceStopDialogOpen && Boolean(forceStopOffer)}
        onOpenChange={(open) => {
          if (!open && !forceStopPending) setForceStopDialogOpen(false)
        }}
      >
        <RadixDialog.Portal>
          <RadixDialog.Overlay className="no-drag fixed inset-0 z-40 bg-black/18 dark:bg-black/55 data-[state=closed]:animate-scrim-out data-[state=open]:animate-scrim-in" />
          <RadixDialog.Content
            role="alertdialog"
            aria-modal="true"
            onOpenAutoFocus={(event) => {
              event.preventDefault()
              cancelForceStopRef.current?.focus()
            }}
            onEscapeKeyDown={(event) => {
              if (forceStopPending) event.preventDefault()
            }}
            className="no-drag fixed top-1/2 left-1/2 z-50 flex w-[min(calc(100vw-2rem),400px)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-[14px] border-[0.5px] border-ink/12 bg-main p-5 shadow-dialog outline-none data-[state=closed]:animate-dialog-sink data-[state=open]:animate-dialog-rise"
          >
            <RadixDialog.Title className="text-[15px] leading-5 font-semibold tracking-tight text-ink">
              {t('强制停止当前会话？')}
            </RadixDialog.Title>
            <RadixDialog.Description className="mt-2 text-[13px] leading-[19px] text-ink-secondary [overflow-wrap:anywhere]">
              {t('无法确认只停止当前这一轮，继续操作将向网关发送会话级中断（session.interrupt），可能同时中止同会话内其他端或队列中的任务。')}
            </RadixDialog.Description>
            {chatActionError && forceStopDialogOpen && (
              <p role="alert" className="mt-3 text-[12px] text-status-error [overflow-wrap:anywhere]">
                {t(chatActionError)}
              </p>
            )}
            <div className="mt-5 flex flex-wrap justify-end gap-2">
              <Button
                ref={cancelForceStopRef}
                variant="secondary"
                size="sm"
                disabled={forceStopPending}
                onClick={() => setForceStopDialogOpen(false)}
              >
                {t('取消')}
              </Button>
              <Button
                variant="danger-confirm"
                size="sm"
                disabled={forceStopPending}
                onClick={() => {
                  if (!botId) return
                  void forceInterruptGeneration(botId, { holdQueue: true }).then((ok) => {
                    if (ok) setForceStopDialogOpen(false)
                  })
                }}
              >
                {forceStopPending ? t('正在停止…') : t('确认强制停止')}
              </Button>
            </div>
          </RadixDialog.Content>
        </RadixDialog.Portal>
      </RadixDialog.Root>
      {shareMounted && (
        <Suspense fallback={null}>
          <ShareDialogHost
            bot={bot}
            messages={messages}
            aroundMessages={hasAroundView ? rawAroundView?.messages : undefined}
            pendingDetail={pendingShareDetail}
            onReplay={replayShare}
            onClosed={unmountShare}
          />
        </Suspense>
      )}
    </div>
  )
})
