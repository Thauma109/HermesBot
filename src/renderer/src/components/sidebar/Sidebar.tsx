import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Bot as BotIcon, Plus, Search, Settings, Users } from 'lucide-react'
import { CreateGroupChatDialog, type GroupGatewayOption } from '@/components/group/GroupDialogs'
import { CreateHermesBotDialog } from '@/components/hermes/CreateHermesBotDialog'
import { HermesSidebarQuota } from '@/components/hermes/HermesProviderQuota'
import { ArkComposeNewSvg, ArkProjectStackSvg } from '@/components/ui/ArkGlyphs'
import { IconButton } from '@/components/ui/IconButton'
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/Menu'
import { localizeText, useT } from '@/lib/i18n'
import { runtimePlatform } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { isVisibleHermesBot } from '@/lib/selectors'
import { shortcutLabel } from '@/lib/shortcuts'
import { useHermesSessionCreationReason } from '@/hooks/useHermesSessionCreationReason'
import { useBotStore } from '@/store/botStore'
import { groupChatCapabilityKey, useHermesGroupChats } from '@/store/hermesGroupChats'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { ConfigureSectionsDialog } from './ConfigureSectionsDialog'
import { roomGatewayLabels } from './groupChatDirectory'
import type { SidebarConnections } from './sidebarSources'
import { BotList } from './BotList'

export function shouldTriggerSidebarSearch(event: {
  defaultPrevented: boolean
  key: string
  keyCode: number
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  nativeEvent?: { isComposing?: boolean }
  target?: EventTarget | null
}): boolean {
  if (event.defaultPrevented || event.nativeEvent?.isComposing || event.keyCode === 229) return false
  if (event.key.length !== 1 || event.key === ' ' || event.metaKey || event.ctrlKey || event.altKey) return false
  const target = event.target as { closest?: (selector: string) => Element | null } | null | undefined
  if (typeof target?.closest === 'function' && target.closest('[role="dialog"], input, textarea, select, [contenteditable]:not([contenteditable="false"])')) {
    return false
  }
  return true
}

function SidebarCreateGroupDialog({
  open,
  onOpenChange,
  connections
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  connections?: SidebarConnections
}) {
  const t = useT()
  const directories = useHermesGroupChats((s) => s.directories)
  const capabilitiesByKey = useHermesGroupChats((s) => s.capabilitiesByKey)
  const allBots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const selectedBotId = useBotStore((s) => s.selectedBotId)
  const selectedGroupChat = useBotStore((s) => s.selectedGroupChat)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState<string>()

  const entries = useMemo(
    () => Object.values(directories).filter((entry) => entry.issue !== 'unsupported'),
    [directories]
  )
  const visibleBots = useMemo(
    () => allBots.filter((bot) => isVisibleHermesBot(bot, accounts)),
    [allBots, accounts]
  )
  const entryKey = useMemo(
    () => entries.map((entry) => `${entry.source.group}:${entry.source.accountId}:${entry.source.version}`).join('|'),
    [entries]
  )

  useEffect(() => {
    if (!open || entries.length === 0) {
      setLoading(false)
      setLoadError(undefined)
      return
    }
    let cancelled = false
    setLoading(true)
    setLoadError(undefined)
    void Promise.all(
      entries.map((entry) =>
        useHermesGroupChats.getState().refreshCapabilities(entry.source.accountId, undefined, true)
      )
    )
      .then((results) => {
        if (cancelled) return
        const capsMap = useHermesGroupChats.getState().capabilitiesByKey
        const anyLoaded = results.some(Boolean) || entries.some((entry) =>
          Boolean(capsMap[groupChatCapabilityKey(entry.source.accountId, undefined, entry.source.version)])
        )
        if (!anyLoaded) {
          setLoadError(t('暂时无法读取可用网关的群聊成员，请确认网关支持群聊功能后重试。'))
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open, entryKey, t])

  const gateways = useMemo<GroupGatewayOption[]>(() => {
    const labels = roomGatewayLabels(entries, connections)
    return entries.map((entry) => {
      const capKey = groupChatCapabilityKey(entry.source.accountId, undefined, entry.source.version)
      const caps = capabilitiesByKey[capKey]
      const supportsCreate =
        !caps ||
        caps.methods.length === 0 ||
        caps.methods.some((method) => method === 'groups.create' || method === 'create' || method === 'createGroupChat')
      return {
        accountId: entry.source.accountId,
        group: entry.source.group,
        label: labels.get(entry) ?? entry.source.accountId,
        seatableProfiles: supportsCreate ? (caps?.seatableProfiles ?? []) : [],
        disabled: !supportsCreate,
        ...(supportsCreate ? {} : { description: t('当前网关版本不支持创建群聊') })
      }
    })
  }, [entries, connections, capabilitiesByKey, t])

  const defaultAccountId = useMemo(() => {
    if (selectedGroupChat && entries.some((entry) => entry.source.accountId === selectedGroupChat.accountId)) {
      return selectedGroupChat.accountId
    }
    const selectedBot = visibleBots.find((bot) => bot.id === selectedBotId)
    if (selectedBot) {
      const byGroup = selectedBot.hermesFace?.group
        ? entries.find((entry) => entry.source.group === selectedBot.hermesFace?.group)
        : undefined
      if (byGroup) return byGroup.source.accountId
      const byAccount = entries.find((entry) => entry.source.accountId === selectedBot.activeAccountId)
      if (byAccount) return byAccount.source.accountId
    }
    return undefined
  }, [selectedGroupChat, visibleBots, selectedBotId, entries])

  const handleSubmit = useCallback(
    async (input: {
      accountId: string
      profile?: string
      name: string
      members: Array<{ memberId: string; profile: string; handle: string; displayName?: string }>
    }) => {
      const currentDirs = useHermesGroupChats.getState().directories
      const entry = Object.values(currentDirs).find(
        (item) => item.issue !== 'unsupported' && item.source.accountId === input.accountId
      )
      if (!entry) {
        throw new Error(t('所选网关已离线或不可用，请重新选择。'))
      }
      const result = await useHermesGroupChats.getState().createRoom({
        group: entry.source.group,
        accountId: entry.source.accountId,
        loginVersion: entry.source.version,
        profile: input.profile,
        name: input.name,
        members: input.members
      })
      if (!result.ok) {
        throw new Error(localizeText(result.message))
      }
      onOpenChange(false)
      useBotStore.getState().selectGroupChat({
        group: entry.source.group,
        accountId: entry.source.accountId,
        loginVersion: entry.source.version,
        profile: result.data.room.profile,
        roomId: result.data.room.roomId,
        classic: false
      })
    },
    [onOpenChange, t]
  )

  return (
    <CreateGroupChatDialog
      open={open}
      onOpenChange={onOpenChange}
      gateways={gateways}
      defaultAccountId={defaultAccountId}
      bots={visibleBots}
      loading={loading}
      loadError={loadError}
      onSubmit={handleSubmit}
    />
  )
}

export const Sidebar = memo(function Sidebar({ collapsed, connections, quotaAccountIds = [] }: {
  collapsed: boolean; connections?: SidebarConnections; quotaAccountIds?: readonly string[]
}) {
  const t = useT()
  const openPalette = useBotStore((s) => s.openPalette)
  const settingsOpen = useBotStore((s) => s.settingsOpen)
  const setSettingsOpen = useBotStore((s) => s.setSettingsOpen)
  const selected = useBotStore((s) => s.bots.find(bot => bot.id === s.selectedBotId && isVisibleHermesBot(bot, s.accounts)))
  const groupDirectories = useHermesGroupChats((s) => s.directories)
  const canCreateGroup = useMemo(
    () => Object.values(groupDirectories).some((entry) => entry.issue !== 'unsupported'),
    [groupDirectories]
  )
  const createGroupReason = canCreateGroup ? undefined : t('需要已连接的 Hermes Dashboard 网关')
  const creationReason = useHermesSessionCreationReason(selected)
  const startNewHermesSession = useBotStore((s) => s.startNewHermesSession)
  const [configureOpen, setConfigureOpen] = useState(false)
  const openConfigure = useCallback(() => setConfigureOpen(true), [])
  const [createMenuOpen, setCreateMenuOpen] = useState(false)
  const [botDialogOpen, setBotDialogOpen] = useState(false)
  const [groupDialogOpen, setGroupDialogOpen] = useState(false)
  const openCreateGroup = useCallback(() => setGroupDialogOpen(true), [])

  const createTrigger = useRef<HTMLButtonElement>(null)
  const temporaryFocus = useRef<{ closed: boolean; ready?: () => void } | null>(null)
  const changeCreateMenu = useCallback((open: boolean) => {
    if (open) temporaryFocus.current = null
    setCreateMenuOpen(open)
  }, [])

  useEffect(() => {
    const open = () => changeCreateMenu(true)
    window.addEventListener('hermes-bot:open-create-menu', open)
    return () => window.removeEventListener('hermes-bot:open-create-menu', open)
  }, [changeCreateMenu])

  // Radix restores focus after the exit animation. If creation is still pending,
  // allow that restoration and hand off later only while the trigger retains focus.
  const onCreateClose = (event: Event) => {
    const request = temporaryFocus.current
    if (!request) return
    if (document.activeElement !== document.body && document.activeElement !== createTrigger.current) {
      event.preventDefault()
      temporaryFocus.current = null
    } else if (request.ready) {
      event.preventDefault()
      request.ready()
    } else {
      request.closed = true
    }
  }

  const startTemporaryChat = async () => {
    if (!selected || creationReason) return
    if (useBotStore.getState().selectedGroupChat) {
      useBotStore.getState().selectBot(selected.id)
    }
    const request: NonNullable<typeof temporaryFocus.current> = { closed: false }
    temporaryFocus.current = request
    const version = hermesLoginVersion(selected.activeAccountId)
    const ok = await startNewHermesSession(selected, t('临时对话'))
    if (temporaryFocus.current !== request) return
    const target = useBotStore.getState().bots.find(row => row.id === selected.id)
    if (!ok || !target) {
      temporaryFocus.current = null
      return
    }
    const isCurrent = () => {
      const state = useBotStore.getState()
      if (state.selectedGroupChat) return false
      const current = state.bots.find(row => row.id === state.selectedBotId)
      return current?.id === target.id && current.activeAccountId === target.activeAccountId &&
        current.activeSessionId === target.activeSessionId && current.hermesSessionKey === target.hermesSessionKey &&
        hermesLoginVersion(target.activeAccountId) === version
    }
    const focus = () => {
      temporaryFocus.current = null
      const from = document.activeElement
      if (!isCurrent() || (request.closed && from !== createTrigger.current)) return
      setSettingsOpen(false)
      requestAnimationFrame(() => {
        if (createTrigger.current && document.activeElement === from && isCurrent()) {
          window.dispatchEvent(new Event('hermes-bot:focus-composer'))
        }
      })
    }
    if (request.closed) focus()
    else request.ready = focus
  }

  const createControls = (
    <>
      <Menu open={createMenuOpen} onOpenChange={changeCreateMenu}>
        <MenuTrigger asChild>
          <IconButton ref={createTrigger} round label={t('新建')} shortcut={shortcutLabel('N')}><Plus /></IconButton>
        </MenuTrigger>
        <MenuContent onCloseAutoFocus={onCreateClose} align={collapsed ? 'start' : 'end'} side={collapsed ? 'right' : 'bottom'}>
          <MenuItem onSelect={() => setBotDialogOpen(true)}><BotIcon aria-hidden /> {t('新建 Bot')}</MenuItem>
          <MenuItem disabled={!canCreateGroup} hint={createGroupReason} onSelect={openCreateGroup}>
            <Users aria-hidden /> {t('新建群聊')}
          </MenuItem>
          <MenuItem disabled={Boolean(creationReason)} hint={creationReason ? t(creationReason) : undefined} onSelect={() => void startTemporaryChat()}>
            <ArkComposeNewSvg aria-hidden /> {t('临时对话')}
          </MenuItem>
          <MenuItem onSelect={() => setConfigureOpen(true)}><ArkProjectStackSvg aria-hidden /> {t('Configure sections')}</MenuItem>
        </MenuContent>
      </Menu>
      {configureOpen && <ConfigureSectionsDialog open={configureOpen} onOpenChange={setConfigureOpen} />}
      {botDialogOpen && <CreateHermesBotDialog accountId={selected?.activeAccountId} onClose={() => setBotDialogOpen(false)} />}
      {groupDialogOpen && <SidebarCreateGroupDialog open={groupDialogOpen} onOpenChange={setGroupDialogOpen} connections={connections} />}
    </>
  )
  // Typing while the sidebar has focus starts a search.
  const typeToSearch = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!shouldTriggerSidebarSearch(event)) return
    event.preventDefault()
    openPalette(event.key)
  }

  const quota = <HermesSidebarQuota accountIds={quotaAccountIds} accountId={selected?.activeAccountId} sessionId={selected?.activeSessionId} />

  if (collapsed) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center" onKeyDown={typeToSearch}>
        <div className="drag-region h-[42px] w-full shrink-0" />
        <div className="flex min-h-0 w-full flex-1 flex-col items-center px-1.5 pt-1 pb-2">
          <BotList compact connections={connections} onConfigure={openConfigure} onCreateGroup={openCreateGroup} />
        </div>
        <div className="no-drag flex shrink-0 flex-col items-center gap-1.5 pb-3 pt-1">
          {createControls}
          <div className="flex items-center gap-1">
            <IconButton
              round
              active={settingsOpen}
              label={t('设置')}
              onClick={() => setSettingsOpen(!settingsOpen, 'hermes-accounts')}
            >
              <Settings />
            </IconButton>
            {quota}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={typeToSearch}>
      <header
        className={cn(
          'drag-region flex h-[54px] shrink-0 items-center gap-1.5 px-3 pt-1.5',
          runtimePlatform === 'darwin' && 'pl-[78px]'
        )}
      >
        <div className="no-drag ml-auto flex shrink-0 items-center gap-0.5">
          <IconButton round label={t('Search')} shortcut={shortcutLabel('K')} onClick={() => openPalette()}>
            <Search />
          </IconButton>
          {createControls}
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col px-2 pt-2 pb-2">
        <BotList connections={connections} onConfigure={openConfigure} onCreateGroup={openCreateGroup} />
      </div>

      <footer data-sidebar-footer="simple" className="no-drag px-4 pt-2 pb-4">
        <div className="flex items-center gap-2">
          <button
            type="button"
            aria-label={t('Settings')}
            onClick={() => setSettingsOpen(!settingsOpen, settingsOpen ? undefined : 'hermes-accounts')}
            className={cn(
              'press flex h-9 min-w-0 flex-1 items-center justify-center gap-2 rounded-full bg-composer px-4 text-[13.5px] font-medium ring-[0.5px] ring-ink/10 shadow-float transition-colors duration-[120ms]',
              settingsOpen ? 'bg-composer-hover text-ink' : 'text-ink hover:bg-composer-hover'
            )}
          >
            <Settings className="size-4 shrink-0 text-ink-secondary" aria-hidden />
            <span className="truncate">{t('设置')}</span>
          </button>
          {quota}
        </div>
      </footer>
    </div>
  )
})
