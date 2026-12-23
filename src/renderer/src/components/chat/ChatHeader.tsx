import { Ellipsis, FolderOpen, Loader2, MessagesSquare, Pin, PinOff, RefreshCw } from 'lucide-react'
import { memo, useEffect, useRef, useState } from 'react'
import { ThinkingPhrase } from './ThinkingPhrase'
import { PaneHeader } from '@/components/layout/PaneHeader'
import { ArkComposeNewSvg, ArkDrawerToggleSvg, ArkExportDocSvg, ArkSideChatSvg } from '@/components/ui/ArkGlyphs'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import type { OpenShareEventDetail } from './ShareConversationDialog'
import { BotAvatar } from '@/components/ui/Avatar'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/Menu'
import { IconButton } from '@/components/ui/IconButton'
import { getStatusLabel } from '@/components/ui/Status'
import { useHermesBotStatus } from '@/hooks/useHermesBotStatus'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { shortcutLabel } from '@/lib/shortcuts'
import { canSendFromAccount, selectBotLastMessageMeta, sidebarLeader } from '@/lib/selectors'
import { useSafeHermesLoginVersion } from '@/components/hermes/hermesGatewayData'
import { useHermesSessionCreationReason } from '@/hooks/useHermesSessionCreationReason'
import { isHermesSessionCreationBlocked, useBotStore } from '@/store/botStore'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { useHermesSessionActivity } from '@/store/hermesSessionActivity'
import { useHermesSessionDetails } from '@/store/hermesSessionDetails'
import { hermesModelTargetKey } from '@/store/prefsStore'
import { useSafeSideChatOpen, useSideChatStore } from '@/store/sideChatStore'
import type { Bot } from '@/types'
import { useT } from '@/lib/i18n'
import { HERMES_COMPACTING_LABEL } from './hermesChatPresentation'
import { isPaneDocumentTarget } from './nestedDocumentTarget'

export const ChatHeader = memo(function ChatHeader({ bot }: { bot: Bot }) {
  const t = useT()
  const hasMessages = useBotStore((s) => selectBotLastMessageMeta(s, bot.id).count > 0)
  const sideChatOpen = useSafeSideChatOpen(bot.id)
  const hasPaneDoc = useBotStore((s) => isPaneDocumentTarget(s.activeDocument))
  const sideChatVisible = sideChatOpen && !hasPaneDoc
  const infoOpen = useBotStore((s) => s.infoPanelOpen && !isPaneDocumentTarget(s.activeDocument) && !sideChatOpen)
  const toggleInfoPanel = useBotStore((s) => s.toggleInfoPanel)
  const toggleSideChat = () => {
    const side = useSideChatStore.getState()
    const store = useBotStore.getState()
    if (side.open && side.botId === bot.id && !isPaneDocumentTarget(store.activeDocument)) {
      side.closeSideChat()
      return
    }
    if (!bot.activeAccountId) return
    if (store.activeDocument) store.setActiveDocument(null)
    side.openSideChat({
      botId: bot.id,
      accountId: bot.activeAccountId,
      preserveIfSameBot: true
    })
  }
  const pinned = useBotStore(state => sidebarLeader(state.bots, state.accounts)?.id === bot.id)
  const togglePinBot = useBotStore((s) => s.togglePinBot)
  const startNewHermesSession = useBotStore((s) => s.startNewHermesSession)
  const openMainHermesChat = useBotStore((s) => s.openMainHermesChat)
  const connectAccount = useBotStore((s) => s.connectAccount)
  const refreshHermesChat = useBotStore((s) => s.refreshHermesChat)
  const typing = useBotStore((s) => s.typing[bot.id] === true)
  const creationReason = useHermesSessionCreationReason(bot)
  const creationBlocked = useBotStore((s) => isHermesSessionCreationBlocked(s, bot.id))
  const activeAccount = useBotStore((s) => s.accounts[bot.activeAccountId])
  const canCreateSession = Boolean(bot.activeAccountId && canSendFromAccount(activeAccount))
  const [workspaceOpen, setWorkspaceOpen] = useState(false)
  const [workspaceDraft, setWorkspaceDraft] = useState('')
  const [workspaceSaving, setWorkspaceSaving] = useState(false)
  const [workspaceError, setWorkspaceError] = useState<string>()
  const workspaceReqRef = useRef(0)
  const workspaceSavingRef = useRef(false)

  const storedSessionId = bot.activeSessionId && !bot.activeSessionId.startsWith('draft_')
    ? bot.activeSessionId
    : undefined
  const loginVersion = useSafeHermesLoginVersion(bot.activeAccountId)
  const sessionDetailsKey = hermesModelTargetKey(bot.activeAccountId, storedSessionId)
  const currentCwd = useHermesSessionDetails(s => s.sessions[sessionDetailsKey]?.cwd)
  const canSwitchWorkspace = Boolean(bot.hermesFace && !bot.hermesProfileMissing && storedSessionId && canCreateSession)
  const shortCwd = currentCwd
    ? (currentCwd.replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || currentCwd)
    : undefined

  useEffect(() => {
    workspaceReqRef.current += 1
    workspaceSavingRef.current = false
    setWorkspaceOpen(false)
    setWorkspaceDraft('')
    setWorkspaceSaving(false)
    setWorkspaceError(undefined)
    return () => {
      workspaceReqRef.current += 1
      workspaceSavingRef.current = false
    }
  }, [bot.id, bot.activeAccountId, storedSessionId, canSwitchWorkspace, loginVersion])

  const openWorkspaceDialog = () => {
    setWorkspaceDraft(currentCwd ?? '')
    setWorkspaceError(undefined)
    setWorkspaceOpen(true)
  }

  const submitWorkspaceSwitch = async () => {
    if (!storedSessionId || !canSwitchWorkspace || workspaceSaving || workspaceSavingRef.current) return
    const nextCwd = workspaceDraft.trim()
    if (!nextCwd) {
      setWorkspaceError(t('请输入工作目录路径'))
      return
    }
    const reqId = ++workspaceReqRef.current
    workspaceSavingRef.current = true
    const targetBotId = bot.id
    const targetAccountId = bot.activeAccountId
    const targetSessionId = storedSessionId
    const targetLoginVersion = hermesLoginVersion(targetAccountId)
    const isStillCurrent = () => {
      if (workspaceReqRef.current !== reqId) return false
      if (hermesLoginVersion(targetAccountId) !== targetLoginVersion) return false
      const latest = useBotStore.getState()
      const latestBot = latest.bots.find((b) => b.id === targetBotId)
      return Boolean(
        latestBot &&
        latestBot.activeAccountId === targetAccountId &&
        latestBot.activeSessionId === targetSessionId &&
        !latestBot.hermesProfileMissing &&
        canSendFromAccount(latest.accounts[targetAccountId])
      )
    }
    setWorkspaceSaving(true)
    setWorkspaceError(undefined)
    try {
      const response = await getBridge()?.hermes?.rpc({
        accountId: targetAccountId,
        op: 'setSessionWorkspace',
        sessionId: targetSessionId,
        cwd: nextCwd
      })
      if (!isStillCurrent()) return
      if (!response?.ok) {
        setWorkspaceError(response?.message ? t(response.message) : t('切换工作目录失败'))
        return
      }
      const data = response.data as { cwd?: string } | undefined
      const resolvedCwd = typeof data?.cwd === 'string' && data.cwd.trim() ? data.cwd.trim() : nextCwd
      useHermesSessionDetails.getState().observe(targetAccountId, targetSessionId, { cwd: resolvedCwd })
      setWorkspaceOpen(false)
    } catch (error) {
      if (isStillCurrent()) {
        setWorkspaceError(error instanceof Error ? t(error.message) : t('切换工作目录失败'))
      }
    } finally {
      if (workspaceReqRef.current === reqId) {
        workspaceSavingRef.current = false
        setWorkspaceSaving(false)
      }
    }
  }

  const { status, motion, compacting } = useHermesBotStatus(bot)
  const missing = bot.hermesProfileMissing === true
  const historyLoadKey = hermesModelTargetKey(bot.activeAccountId, bot.activeSessionId)
  const foregroundSyncing = useHermesSessionActivity((s) => Boolean(s.foregroundSyncing[historyLoadKey]))
  const hasTopAlert = useBotStore((s) => Boolean(s.hermesSessionErrors?.[bot.id] || s.chatActionErrors?.[bot.id] || s.forceStopOffers?.[bot.id]))
  const canShowSyncHint = hasMessages && !typing && !compacting && !missing && !hasTopAlert
  const [shownForKey, setShownForKey] = useState<string | null>(null)
  const syncHintShownRef = useRef<{ key: string; at: number } | null>(null)
  const showSyncHint = canShowSyncHint && shownForKey === historyLoadKey
  useEffect(() => {
    if (!canShowSyncHint) {
      syncHintShownRef.current = null
      setShownForKey(null)
      return
    }
    if (syncHintShownRef.current && syncHintShownRef.current.key !== historyLoadKey) {
      syncHintShownRef.current = null
      setShownForKey(null)
    }
    if (foregroundSyncing) {
      if (syncHintShownRef.current?.key === historyLoadKey) return
      const showTimer = setTimeout(() => {
        syncHintShownRef.current = { key: historyLoadKey, at: Date.now() }
        setShownForKey(historyLoadKey)
      }, 450)
      return () => clearTimeout(showTimer)
    }
    const shown = syncHintShownRef.current
    if (!shown || shown.key !== historyLoadKey) {
      setShownForKey(null)
      return
    }
    const elapsed = Date.now() - shown.at
    const remaining = Math.max(0, 350 - elapsed)
    if (remaining === 0) {
      syncHintShownRef.current = null
      setShownForKey(null)
      return
    }
    const hideTimer = setTimeout(() => {
      syncHintShownRef.current = null
      setShownForKey(null)
    }, remaining)
    return () => clearTimeout(hideTimer)
  }, [foregroundSyncing, canShowSyncHint, historyLoadKey])
  const Capsule = missing ? 'div' : 'button'
  const statusLabel = missing ? t('网关未列出') : compacting ? HERMES_COMPACTING_LABEL : getStatusLabel(status)
  return (
    <>
    <div className="relative">
    <PaneHeader className="@container gap-2 pr-3 @[360px]:gap-3">
      <div className="min-w-0 flex-1" />
      {/* The capsule: avatar + name; hovering reveals the way into details. */}
      <Capsule
        type={missing ? undefined : 'button'}
        data-capsule
        data-chathead-pill
        onClick={missing ? undefined : toggleInfoPanel}
        aria-expanded={missing ? undefined : infoOpen}
        title={`${bot.name} · ${statusLabel}`}
        className={cn(
          'no-drag flex h-10 max-w-[min(420px,50%)] min-w-0 items-center gap-2 rounded-full pl-[5.5px] pr-[13.5px]',
          'bg-composer text-ink ring-[0.5px] ring-ink/10 shadow-float',
          !missing && 'press transition-colors duration-[120ms] hover:bg-composer-hover'
        )}
      >
        <BotAvatar
          emoji={bot.emoji}
          seed={bot.id}
          hermesFace={bot.hermesFace}
          avatar={bot.avatar}
          avatarShape={bot.avatarShape}
          avatarColor={bot.avatarColor}
          avatarEyeColor={bot.avatarEyeColor}
          platformId={bot.platformId}
          status={missing ? 'offline' : status}
          hermesMotion={missing ? 'still' : motion}
          size="xs"
          ringClassName="ring-composer"
        />
        <span className="flex min-w-0 flex-col items-start">
          <h1 className="max-w-full min-w-0 truncate text-[14px] leading-5 font-medium text-ink">{bot.name}</h1>
          {(missing || (!compacting && status !== 'online' && status !== 'busy')) && (
            <span className="-mt-0.5 max-w-full truncate text-[10.5px] leading-[13px] text-ink-muted" data-capsule-status>
              {statusLabel}
            </span>
          )}
        </span>
      </Capsule>

      <div className="flex min-w-0 flex-1 items-center justify-end gap-1">
        {canSwitchWorkspace && (
          <button
            type="button"
            data-session-workspace-btn=""
            aria-label={currentCwd ? t('当前工作目录：{cwd}', { cwd: currentCwd }) : t('切换当前会话工作目录')}
            title={currentCwd ? t('当前工作目录：{cwd}', { cwd: currentCwd }) : t('切换当前会话工作目录')}
            onClick={openWorkspaceDialog}
            className="no-drag inline-flex h-7 max-w-[148px] min-w-0 shrink items-center gap-1 rounded-full bg-composer/80 px-2 text-[11.5px] text-ink-secondary ring-[0.5px] ring-ink/10 transition-colors hover:bg-composer-hover hover:text-ink"
          >
            <FolderOpen className="size-3.5 shrink-0" aria-hidden />
            <span className="hidden truncate font-mono @[520px]:inline">{shortCwd || t('工作目录')}</span>
          </button>
        )}
        {!missing && bot.activeAccountId && (
          <IconButton
            label={sideChatVisible ? t('关闭侧边追问') : t('侧边追问')}
            shortcut={shortcutLabel('L')}
            active={sideChatVisible}
            onClick={toggleSideChat}
          >
            <ArkSideChatSvg active={sideChatVisible} />
          </IconButton>
        )}
        {hasMessages && (
          <IconButton
            label={t('共享对话页面')}
            onClick={() => {
              window.dispatchEvent(new CustomEvent<OpenShareEventDetail>('hermes-bot:open-share', {
                detail: {
                  botId: bot.id,
                  conversationKey: JSON.stringify([bot.id, bot.activeSessionId ?? bot.hermesSessionKey, bot.activeAccountId])
                }
              }))
            }}
          >
            <ArkExportDocSvg />
          </IconButton>
        )}
        {!missing && <Menu>
          <MenuTrigger asChild>
            <IconButton label={t('会话操作')}><Ellipsis /></IconButton>
          </MenuTrigger>
          <MenuContent align="end">
            <MenuItem disabled={Boolean(creationReason)} hint={creationReason} onSelect={() => void startNewHermesSession(bot)}>
              <ArkComposeNewSvg /> {t('New conversation')}
            </MenuItem>
            {bot.activeAccountId && (
              <MenuItem onSelect={toggleSideChat} hint={shortcutLabel('L')}>
                <ArkSideChatSvg active={sideChatVisible} aria-hidden /> {sideChatVisible ? t('关闭侧边追问') : t('侧边追问')}
              </MenuItem>
            )}
            {bot.hermesFace && (bot.activeSessionId || bot.hermesSessionKey) && (
              <MenuItem disabled={creationBlocked || !canCreateSession} onSelect={() => void openMainHermesChat(bot.id)}>
                <MessagesSquare aria-hidden /> {t('返回主对话')}
              </MenuItem>
            )}
            {bot.activeAccountId && (
              <MenuItem
                disabled={activeAccount?.pending}
                onSelect={() => {
                  const accountId = bot.activeAccountId
                  const targetBotId = bot.id
                  if (canSendFromAccount(activeAccount)) {
                    void connectAccount(accountId)
                    void refreshHermesChat(targetBotId, false, false, { userInitiated: true }).catch(() => undefined)
                    return
                  }
                  void connectAccount(accountId).then(() => {
                    const latest = useBotStore.getState()
                    const latestBot = latest.bots.find((b) => b.id === targetBotId)
                    if (
                      latestBot?.activeAccountId === accountId &&
                      !latestBot.hermesProfileMissing &&
                      canSendFromAccount(latest.accounts[accountId])
                    ) {
                      return latest.refreshHermesChat(targetBotId, false, false, { userInitiated: true })
                    }
                    return undefined
                  }).catch(() => undefined)
                }}
              >
                <RefreshCw /> {t('Sync conversation')}
              </MenuItem>
            )}
            <MenuItem onSelect={() => togglePinBot(bot.id)}>
              {pinned ? <PinOff /> : <Pin />} {pinned ? t('Unpin from sidebar') : t('Pin to sidebar')}
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              onSelect={() => {
                if (useSideChatStore.getState().open) {
                  useSideChatStore.getState().closeSideChat()
                  if (!useBotStore.getState().infoPanelOpen) toggleInfoPanel()
                  return
                }
                toggleInfoPanel()
              }}
              hint={shortcutLabel('I')}
            >
              <ArkDrawerToggleSvg active={infoOpen} /> {infoOpen ? t('Hide details') : t('Show details')}
            </MenuItem>
          </MenuContent>
        </Menu>}
      </div>
    </PaneHeader>
    {!compacting && showSyncHint && (
      <div
        role="status"
        aria-live="polite"
        data-hermes-history-syncing=""
        className="pointer-events-none absolute inset-x-0 top-[calc(100%-2px)] z-10 flex justify-center"
      >
        <span className="flex select-none items-center gap-1.5 rounded-full bg-composer/95 px-2.5 py-0.5 text-[11px] font-medium text-ink-secondary ring-[0.5px] ring-ink/10 shadow-float backdrop-blur-sm animate-fade-in">
          <Loader2 className="size-3 shrink-0 motion-safe:animate-spin" aria-hidden />
          <span>{t('正在同步最新消息…')}</span>
        </span>
      </div>
    )}
    </div>
    {compacting && (
      <div role="status" data-chat-compression className="mx-auto mb-1 flex w-fit select-none items-center gap-1.5 rounded-full bg-composer px-2.5 py-1 text-[11px] font-medium text-ink-secondary shadow-float">
        <span aria-hidden className="size-1.5 rounded-full bg-accent-600 motion-safe:animate-pulse" />
        <ThinkingPhrase botId={bot.id} compressing />
      </div>
    )}
    <Dialog
      open={workspaceOpen}
      onOpenChange={(open) => {
        if (!open && !workspaceSaving && !workspaceSavingRef.current) setWorkspaceOpen(false)
      }}
      title={t('当前会话工作目录')}
      description={currentCwd ? t('当前目录：{cwd}', { cwd: currentCwd }) : t('为当前会话指定独立的工作目录（仅影响下一轮起的工具执行目录）。')}
      showDescription
      footer={(
        <>
          <Button size="sm" variant="secondary" disabled={workspaceSaving} onClick={() => setWorkspaceOpen(false)}>
            {t('取消')}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={workspaceSaving || typing || !workspaceDraft.trim()}
            onClick={() => void submitWorkspaceSwitch()}
          >
            {workspaceSaving ? t('正在切换…') : t('切换目录')}
          </Button>
        </>
      )}
    >
      <div className="space-y-2.5" data-session-workspace-dialog="">
        <input
          type="text"
          aria-label={t('会话工作目录路径')}
          value={workspaceDraft}
          disabled={workspaceSaving || typing}
          placeholder={t('/path/to/workspace 或 ~/project')}
          onChange={(event) => setWorkspaceDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'Enter' && !event.repeat && !workspaceSaving && !workspaceSavingRef.current && !typing && workspaceDraft.trim()) {
              event.preventDefault()
              void submitWorkspaceSwitch()
            }
          }}
          className="w-full rounded-lg border border-line bg-main px-3 py-2 font-mono text-[13px] text-ink outline-none focus:border-accent-600 disabled:opacity-60"
        />
        {typing && (
          <p className="text-[12px] text-ink-muted">{t('当前回复进行中，请等本轮结束后再切换工作目录。')}</p>
        )}
        {workspaceError && (
          <p role="alert" className="text-[12px] text-status-error [overflow-wrap:anywhere]">
            {t(workspaceError)}
          </p>
        )}
      </div>
    </Dialog>
    </>
  )
})
