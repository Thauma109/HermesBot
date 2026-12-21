import { memo, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { ChevronRight, MoreHorizontal, Pencil, Trash2 } from 'lucide-react'
import { ArkProjectStackSvg } from '@/components/ui/ArkGlyphs'
import { InlineEdit } from '@/components/ui/InlineEdit'
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/Menu'
import { ScrollFade } from '@/components/ui/ScrollFade'
import { findPeerBotInGateway, isDefaultSidebarGroup, isVisibleHermesBot, sidebarLeader } from '@/lib/selectors'
import { sortGroupBotsByActivity, type SidebarBotActivitySnapshot } from '@/lib/sidebarBotActivity'
import { cn } from '@/lib/cn'
import * as hermesSessionActivity from '@/store/hermesSessionActivity'
import { hermesStatusSessionId, isHermesSessionCompressing, presentedGatewayTurn, useHermesSessionActivity } from '@/store/hermesSessionActivity'
import { hermesConversationScope, hermesModelTargetKey, usePrefsStore } from '@/store/prefsStore'
import { hermesActivityLabel, isHermesChatMessage } from '@/components/chat/hermesChatPresentation'
import { useHermesBotStatus } from '@/hooks/useHermesBotStatus'
import { useBotStore } from '@/store/botStore'
import * as hermesApprovalNotices from '@/store/hermesApprovalNotices'
import { hasBotApproval, useHermesApprovalNotices } from '@/store/hermesApprovalNotices'
import * as hermesBackgroundProcesses from '@/store/hermesBackgroundProcesses'
import { useHermesBackgroundProcessCount } from '@/store/hermesBackgroundProcesses'
import { pendingRelayRound } from '@/store/hermesRelayWork'
import * as hermesSubagentProgress from '@/store/hermesSubagentProgress'
import { useHermesSubagentProgress } from '@/store/hermesSubagentProgress'
import type { Bot, BotAccount, BotGroup } from '@/types'
import { sidebarSources, type SidebarConnections } from './sidebarSources'
import { BotListItem, type BotRowLayout } from './BotListItem'
import { SidebarGroupChats } from './GroupChats'
import { useT } from '@/lib/i18n'

/** ↑/↓ move between rows; Enter opens the focused one. */
function moveBetweenRows(event: KeyboardEvent<HTMLElement>) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  if (event.altKey || event.metaKey || event.ctrlKey) return
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-bot-row]')]
  const index = rows.findIndex((row) => row === document.activeElement)
  if (index < 0) return
  const next = rows[index + (event.key === 'ArrowDown' ? 1 : -1)]
  if (next) {
    event.preventDefault()
    next.focus()
  }
}

const SectionHeader = memo(function SectionHeader({
  group,
  botCount,
  collapsed,
  onToggle,
  onConfigure
}: {
  group: BotGroup
  botCount: number
  collapsed: boolean
  onToggle: (groupId: string) => void
  onConfigure: () => void
}) {
  const t = useT()
  const renameGroup = useBotStore((s) => s.renameGroup)
  const removeGroup = useBotStore((s) => s.removeGroup)
  const groups = useBotStore((s) => s.groups)
  const [renaming, setRenaming] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const restoreAfterRename = useRef(false)

  useLayoutEffect(() => {
    const trigger = triggerRef.current
    if (renaming || !restoreAfterRename.current || !trigger) return
    restoreAfterRename.current = false
    const doc = trigger.ownerDocument
    const frame = requestAnimationFrame(() => {
      cleanup()
      if (trigger === triggerRef.current && trigger.isConnected && doc.hasFocus() && doc.activeElement === doc.body) {
        trigger.focus()
      }
    })
    // A click on empty space or a focus move followed by blur also cancels the return.
    function cleanup() {
      cancelAnimationFrame(frame)
      doc.removeEventListener('pointerdown', cleanup, true)
      doc.removeEventListener('focusin', cleanup, true)
    }
    doc.addEventListener('pointerdown', cleanup, true)
    doc.addEventListener('focusin', cleanup, true)
    return cleanup
  }, [group.id, renaming])

  const only = groups.length <= 1
  const listId = `group-${group.id}`

  return (
    <div className="group/section relative flex h-7 items-center gap-0.5">
      {renaming ? (
        <div className="flex min-w-0 flex-1 items-center px-1.5">
          <InlineEdit
            value={group.name}
            label={t('Section name')}
            maxLength={40}
            className="h-7 w-full text-[12px] font-medium"
            onCommit={(name) => renameGroup(group.id, name)}
            onDone={restoreFocus => {
              restoreAfterRename.current = restoreFocus
              setRenaming(false)
            }}
          />
        </div>
      ) : (
        <button
          type="button"
          onClick={() => onToggle(group.id)}
          aria-expanded={!collapsed}
          aria-controls={listId}
          className="flex h-7 min-w-0 flex-1 items-center gap-1 rounded-md px-1.5 text-left text-ink-muted transition-colors hover:bg-hover hover:text-ink-secondary"
        >
          <span id={`${listId}-label`} className="truncate text-[12px] font-medium tracking-tight">
            {group.name === 'Bot 对话' ? t('Bot 对话') : (group.name || t('Unallocated'))}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1 pr-0.5">
            {collapsed && botCount > 0 && (
              <span className="text-[11px] tabular-nums opacity-70">{botCount}</span>
            )}
            <ChevronRight
              aria-hidden
              className={cn(
                'size-3.5 shrink-0 transition-transform duration-150',
                !collapsed ? 'rotate-90 opacity-0 group-hover/section:opacity-80' : 'opacity-70'
              )}
            />
          </span>
        </button>
      )}

      {!renaming && (
        <Menu open={menuOpen} onOpenChange={setMenuOpen}>
          <MenuTrigger
            ref={triggerRef}
            aria-label={`Section actions for ${group.name}`}
            className={cn(
              'press-icon grid size-6 shrink-0 place-items-center rounded-full text-ink-muted',
              'opacity-0 group-hover/section:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100',
              'hover:bg-hover hover:text-ink data-[state=open]:bg-hover'
            )}
          >
            <MoreHorizontal className="size-3.5" />
          </MenuTrigger>
          <MenuContent align="start" side="bottom" className="min-w-44">
            <MenuItem onSelect={() => setRenaming(true)}>
              <Pencil aria-hidden /> {t('Rename')}
            </MenuItem>
            <MenuItem onSelect={onConfigure}>
              <ArkProjectStackSvg aria-hidden /> {t('Configure sections')}
            </MenuItem>
            <MenuSeparator />
            <MenuItem
              danger
              disabled={only}
              onSelect={() => {
                if (!only) removeGroup(group.id)
              }}
            >
              <Trash2 aria-hidden /> {only ? t('Keep one section') : t('Delete section')}
            </MenuItem>
          </MenuContent>
        </Menu>
      )}
    </div>
  )
})

const BotRow = memo(function BotRow({ bot, layout, source }: { bot: Bot; layout: BotRowLayout; source?: string }) {
  const { status, motion } = useHermesBotStatus(bot)
  const t = useT()
  const backgroundCount = useHermesBackgroundProcessCount(bot)
  // Background scripts keep the row active but do not make session commands or sending busy.
  const backgroundOnly = backgroundCount > 0 && (status === 'online' || status === 'unread' || status === 'unconfirmed')
  const displayStatus = backgroundOnly ? 'busy' : status
  const approvalPending = useHermesApprovalNotices(s => hasBotApproval(bot, s.byAccount[bot.activeAccountId]))
  const typing = useBotStore((s) => s.typing[bot.id] === true)
  const activity = useBotStore((s) => s.activity[bot.activeAccountId])
  const statusSession = hermesModelTargetKey(bot.activeAccountId, hermesStatusSessionId(bot))
  // A running subagent keeps the row in "working" even when the gateway turn already looks idle.
  const subagentCount = useHermesSubagentProgress(state => {
    const progress = state.bySession[statusSession]
    return progress?.busy ? progress.count : 0
  })
  const gatewayTurn = useHermesSessionActivity(state => presentedGatewayTurn(state, statusSession))
  const manualCompression = useHermesSessionActivity(state => isHermesSessionCompressing(state, statusSession, gatewayTurn))
  const relayClockTick = useHermesSessionActivity(state => state.relayClockTick)
  const liveLabel = useBotStore(state => {
    void relayClockTick
    return hermesActivityLabel(state.messages[bot.id], typing, gatewayTurn,
      activity?.code, manualCompression, status === 'attention',
      peer => findPeerBotInGateway(state.bots, bot, peer, state.accounts)?.name ?? peer)
  })
  const hiddenIds = usePrefsStore(state => layout === 'expanded' ? state.hiddenHermesMessages[hermesConversationScope(bot)] : undefined)
  const hidden = useMemo(() => hiddenIds?.length ? new Set(hiddenIds) : undefined, [hiddenIds])
  const last = useBotStore(state => layout !== 'expanded' ? undefined :
    state.messages[bot.id]?.findLast(message => isHermesChatMessage(message) && !hidden?.has(message.id)))
  const selected = useBotStore((s) => !s.selectedGroupChat && s.selectedBotId === bot.id)
  const selectBot = useBotStore((s) => s.selectBot)
  return (
    <BotListItem bot={bot} source={source} layout={layout} status={displayStatus} motion={backgroundOnly ? 'tool' : motion}
      last={last} localPreviewOnly={Boolean(hidden)} typing={typing || displayStatus === 'busy'} activity={activity}
      liveLabel={(backgroundOnly ? undefined : liveLabel) ?? (subagentCount > 0 ? t('子代理 {count} 运行中', { count: subagentCount }) :
        backgroundCount > 0 ? t('Background scripts running · {count}', { count: backgroundCount }) :
        status === 'busy' ? activity?.code === 'responding' ? t('正在回复') : 'Thinking' : undefined)}
      approvalPending={approvalPending} subagentCount={subagentCount} selected={selected} onSelect={selectBot} />
  )
})

const EMPTY_RECORD: Record<string, never> = {}
const EMPTY_BOT_ID_SET: ReadonlySet<string> = new Set()

function optionalExport<T extends object, K extends keyof T>(mod: T, key: K): T[K] | undefined {
  return Object.prototype.hasOwnProperty.call(mod, key) ? mod[key] : undefined
}

export function BotList({
  compact = false,
  onConfigure,
  onCreateGroup,
  connections
}: {
  compact?: boolean
  onConfigure: () => void
  onCreateGroup?: () => void
  connections?: SidebarConnections
}) {
  const groups = useBotStore((s) => s.groups)
  const t = useT()
  const allBots = useBotStore((s) => s.bots)
  const accounts = useBotStore((s) => s.accounts)
  const typing = useBotStore((s) => s.typing)
  const hermesReplies = useBotStore((s) => s.hermesReplies)
  const useApprovalNotices = optionalExport(hermesApprovalNotices, 'useHermesApprovalNotices')
  const approvalsByAccount = typeof useApprovalNotices === 'function'
    ? useApprovalNotices((s) => s.byAccount)
    : EMPTY_RECORD
  const useSessionActivity = optionalExport(hermesSessionActivity, 'useHermesSessionActivity')
  const gatewayTurns = typeof useSessionActivity === 'function'
    ? useSessionActivity((s) => s.gatewayTurns)
    : EMPTY_RECORD
  const gatewayReadFailures = typeof useSessionActivity === 'function'
    ? useSessionActivity((s) => s.gatewayReadFailures)
    : EMPTY_RECORD
  const gatewayPendingChecks = typeof useSessionActivity === 'function'
    ? useSessionActivity((s) => s.gatewayPendingChecks)
    : EMPTY_RECORD
  const manualCompressions = typeof useSessionActivity === 'function'
    ? useSessionActivity((s) => s.manualCompressions)
    : EMPTY_RECORD
  const pendingCompressions = typeof useSessionActivity === 'function'
    ? useSessionActivity((s) => s.pendingCompressions)
    : EMPTY_RECORD
  const relayClockTick = typeof useSessionActivity === 'function'
    ? useSessionActivity((s) => s.relayClockTick)
    : 0
  const relayWaitKey = useBotStore((s) => {
    void relayClockTick
    if (!s.messages || !s.bots) return ''
    let key = ''
    for (const bot of s.bots) {
      if (pendingRelayRound(s.messages[bot.id])) key += `${bot.id}\n`
    }
    return key
  })
  const useSubagentProgress = optionalExport(hermesSubagentProgress, 'useHermesSubagentProgress')
  const activeSubagentKey = typeof useSubagentProgress === 'function'
    ? useSubagentProgress((s) => {
        let key = ''
        for (const [session, progress] of Object.entries(s.bySession)) {
          if (progress?.busy && progress.count > 0) key += `${session}\n`
        }
        return key
      })
    : ''
  const useBgCounts = optionalExport(hermesBackgroundProcesses, 'useHermesBackgroundProcessCounts')
  const backgroundCounts = typeof useBgCounts === 'function' ? useBgCounts() : undefined
  const bots = useMemo(() => allBots.filter(bot => isVisibleHermesBot(bot, accounts)), [allBots, accounts])
  const accountMetaKey = useBotStore((s) => {
    let key = ''
    for (const bot of s.bots) {
      if (!isVisibleHermesBot(bot, s.accounts)) continue
      const id = bot.activeAccountId
      const acc = s.accounts?.[id]
      key += `${id}\u0000${acc?.label ?? ''}\u0000${acc?.handle ?? ''}\u0000${acc?.importKey ?? ''}\n`
    }
    return key
  })
  const sources = useMemo(() => {
    const accounts: Record<string, BotAccount> = {}
    if (accountMetaKey) {
      for (const row of accountMetaKey.split('\n')) {
        if (!row) continue
        const [id, label, handle, importKey] = row.split('\u0000')
        if (!id || accounts[id]) continue
        if (label || handle || importKey) {
          accounts[id] = {
            id,
            label: label || undefined,
            handle: handle || undefined,
            importKey: importKey || undefined
          } as BotAccount
        }
      }
    }
    return sidebarSources(bots, accounts, connections, t('连接'))
  }, [bots, accountMetaKey, connections, t])
  const collapsed = useBotStore((s) => s.collapsedGroups)
  const toggleGroup = useBotStore((s) => s.toggleGroup)
  const reorderBot = useBotStore((s) => s.reorderBot)
  const [dragId, setDragId] = useState<string | null>(null)
  const [dropAt, setDropAt] = useState<string | null>(null)
  const leader = sidebarLeader(bots, accounts)

  const relayWaitBotIds = useMemo(
    () => (relayWaitKey ? new Set(relayWaitKey.split('\n').filter(Boolean)) : EMPTY_BOT_ID_SET),
    [relayWaitKey]
  )
  const activeSubagentsBySession = useMemo(() => {
    if (!activeSubagentKey) return EMPTY_RECORD
    const map: Record<string, { busy: boolean; count: number }> = {}
    for (const session of activeSubagentKey.split('\n')) {
      if (session) map[session] = { busy: true, count: 1 }
    }
    return map
  }, [activeSubagentKey])
  const activitySnapshot = useMemo<SidebarBotActivitySnapshot>(() => ({
    accounts,
    typing,
    hermesReplies,
    relayWaitBotIds,
    approvalsByAccount,
    sessionActivity: {
      gatewayTurns,
      gatewayReadFailures,
      gatewayPendingChecks,
      manualCompressions,
      pendingCompressions,
      relayClockTick
    },
    subagentsBySession: activeSubagentsBySession,
    backgroundCounts
  }), [
    accounts,
    typing,
    hermesReplies,
    relayWaitBotIds,
    approvalsByAccount,
    gatewayTurns,
    gatewayReadFailures,
    gatewayPendingChecks,
    manualCompressions,
    pendingCompressions,
    relayClockTick,
    activeSubagentsBySession,
    backgroundCounts
  ])

  // Empty sections stay visible as drop targets.
  const sections = useMemo(() => groups.map((group) => ({
    group,
    bots: sortGroupBotsByActivity(
      bots.filter((b) => b.groupId === group.id && b !== leader),
      activitySnapshot
    )
  })), [bots, groups, leader, activitySnapshot])

  // Compact Rail Mode (Grok Bot `isCollapsed`)
  if (compact) {
    return (
      <ScrollFade fadeColor="canvas" className="w-full" viewportClassName="flex w-full flex-col items-center" onKeyDown={moveBetweenRows}>
        <div className="flex w-full flex-col items-center gap-1.5 pt-4 pb-1">
          {leader && <BotRow key={leader.id} bot={leader} source={sources.get(leader.id)} layout="collapsed" />}
          {leader && sections.some((s) => s.bots.length > 0) && (
            <div className="my-1 h-px w-6 rounded-full bg-ink/10" aria-hidden />
          )}
          {sections
            .filter((s) => isDefaultSidebarGroup(s.group) || !collapsed[s.group.id])
            .map((s, idx) => (
              <div key={s.group.id} className="flex w-full flex-col items-center gap-1">
                {idx > 0 && s.bots.length > 0 && (
                  <div className="my-0.5 h-px w-5 rounded-full bg-ink/10" aria-hidden />
                )}
                {s.bots.map((bot) => (
                  <BotRow key={bot.id} bot={bot} source={sources.get(bot.id)} layout="collapsed" />
                ))}
              </div>
            ))}
          <SidebarGroupChats compact connections={connections} onCreateGroup={onCreateGroup} t={t} />
        </div>
      </ScrollFade>
    )
  }

  return (
    <div className="relative flex h-full min-h-0 flex-col rounded-xl transition-colors">
      <ScrollFade fadeColor="canvas" onKeyDown={moveBetweenRows}>
        {/* Leave the first avatar room for a full jump inside the scroll viewport. */}
        <div className={cn('flex flex-col gap-2.5 px-0', leader ? 'pt-5' : 'pt-3')}>
          {leader && (
            <section aria-label={t('Pinned')} className="mx-auto w-full max-w-28 px-0.5 pb-1">
              <div draggable onDragStart={event => {
                event.dataTransfer.effectAllowed = 'copy'
                event.dataTransfer.setData('text/plain', leader.id)
              }}>
                <BotRow key={leader.id} bot={leader} source={sources.get(leader.id)} layout="pinned" />
              </div>
            </section>
          )}

          {sections.map(({ group, bots: groupBots }) => {
            const showHeader = !isDefaultSidebarGroup(group)
            const isCollapsed = showHeader && collapsed[group.id] === true
            const listId = `group-${group.id}`
            return (
              <section
                key={group.id}
                aria-label={showHeader ? undefined : t('默认分组')}
                aria-labelledby={showHeader ? `${listId}-label` : undefined}
                onDragOver={(e) => dragId && e.preventDefault()}
                onDrop={(e) => {
                  if (!dragId || e.defaultPrevented) return
                  e.preventDefault()
                  reorderBot(dragId, group.id, null)
                  setDragId(null)
                  setDropAt(null)
                }}
              >
                {showHeader && <SectionHeader
                  group={group}
                  botCount={groupBots.length}
                  collapsed={isCollapsed}
                  onToggle={toggleGroup}
                  onConfigure={onConfigure}
                />}
                {!isCollapsed && (
                  <ul id={listId} className="mt-0.5 flex flex-col gap-2">
                    {groupBots.map((bot) => (
                      <li
                        key={bot.id}
                        draggable
                        onDragStart={(e) => {
                          setDragId(bot.id)
                          e.dataTransfer.effectAllowed = 'copyMove'
                          e.dataTransfer.setData('text/plain', bot.id)
                        }}
                        onDragEnd={() => {
                          setDragId(null)
                          setDropAt(null)
                        }}
                        onDragOver={(e) => {
                          if (!dragId) return
                          e.preventDefault()
                          setDropAt(bot.id)
                        }}
                        onDrop={(e) => {
                          e.preventDefault()
                          if (dragId) reorderBot(dragId, group.id, bot.id)
                          setDragId(null)
                          setDropAt(null)
                        }}
                        className={cn(
                          'relative',
                          dragId === bot.id && 'opacity-40',
                          dropAt === bot.id &&
                            dragId !== bot.id &&
                            'before:absolute before:inset-x-2 before:-top-1 before:-translate-y-1/2 before:h-0.5 before:rounded-full before:bg-accent-500'
                        )}
                      >
                        <BotRow bot={bot} source={sources.get(bot.id)} layout="expanded" />
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )
          })}
          <SidebarGroupChats connections={connections} onCreateGroup={onCreateGroup} t={t} />
        </div>
      </ScrollFade>

    </div>
  )
}
