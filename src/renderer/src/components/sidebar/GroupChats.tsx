import { memo, useMemo, useState } from 'react'
import { ChevronRight, Plus, RefreshCw, Users } from 'lucide-react'
import type { HermesGroupChat } from '@shared/ipc'
import { cn } from '@/lib/cn'
import * as i18n from '@/lib/i18n'
import type { TFn } from '@/lib/i18n'
import { useBotStore, type SelectedGroupChat } from '@/store/botStore'
import {
  groupChatKey,
  useHermesGroupChats,
  type GroupChatDirectoryEntry,
  type GroupChatLiveSummary
} from '@/store/hermesGroupChats'
import { duplicateRoomNumbers, roomGatewayLabels, roomKey } from './groupChatDirectory'
import type { SidebarConnections } from './sidebarSources'

interface GroupRowItem {
  entry: GroupChatDirectoryEntry
  room: HermesGroupChat
  rowKey: string
  classic: boolean
  duplicateNumber?: number
  gatewayLabel?: string
  subtitle: string
  tooltip: string
  live?: GroupChatLiveSummary
  selected: boolean
}

function isSelectedRoom(
  selected: SelectedGroupChat | null,
  entry: GroupChatDirectoryEntry,
  room: HermesGroupChat
): boolean {
  if (!selected) return false
  const classic = room.recentMessages !== undefined
  return (
    selected.group === entry.source.group &&
    selected.accountId === entry.source.accountId &&
    selected.loginVersion === entry.source.version &&
    selected.profile === room.profile &&
    selected.roomId === room.roomId &&
    Boolean(selected.classic) === classic
  )
}

function groupStatusBadge(live: GroupChatLiveSummary | undefined, compact: boolean, t: TFn) {
  if (!live) return null
  if (live.needsAttention) {
    return (
      <span
        data-group-status="attention"
        aria-label={t('待审批')}
        title={t('待审批')}
        className={cn(
          'size-2 shrink-0 rounded-full bg-status-attention',
          compact && 'absolute top-1 right-1 ring-2 ring-canvas'
        )}
      />
    )
  }
  if (live.working) {
    return (
      <span
        data-group-status="working"
        aria-label={t('运行中')}
        title={t('运行中')}
        className={cn(
          'size-2 shrink-0 animate-pulse rounded-full bg-accent-500',
          compact && 'absolute top-1 right-1 ring-2 ring-canvas'
        )}
      />
    )
  }
  if (live.failed) {
    return (
      <span
        data-group-status="failed"
        aria-label={t('异常')}
        title={t('存在失败任务')}
        className={cn(
          'size-2 shrink-0 rounded-full bg-status-error',
          compact && 'absolute top-1 right-1 ring-2 ring-canvas'
        )}
      />
    )
  }
  return null
}

const fallbackT: TFn = (text, vars) => {
  if (Object.prototype.hasOwnProperty.call(i18n, 't') && typeof i18n.t === 'function') {
    return i18n.t(text, vars)
  }
  return vars
    ? text.replace(/\{([^{}]+)\}/g, (placeholder, key: string) =>
        Object.hasOwn(vars, key) ? String(vars[key]) : placeholder
      )
    : text
}

export interface SidebarGroupChatsProps {
  compact?: boolean
  connections?: SidebarConnections
  onCreateGroup?: () => void
  t?: TFn
}

export const SidebarGroupChats = memo(function SidebarGroupChats({
  compact = false,
  connections,
  onCreateGroup,
  t: tProp
}: SidebarGroupChatsProps) {
  const t = tProp ?? fallbackT
  const directories = useHermesGroupChats((s) => s.directories)
  const liveByKey = useHermesGroupChats((s) => s.liveByKey)
  const refreshDirectory = useHermesGroupChats((s) => s.refreshDirectory)
  const selectedGroupChat = useBotStore((s) => s.selectedGroupChat)
  const selectGroupChat = useBotStore((s) => s.selectGroupChat)
  const [collapsed, setCollapsed] = useState(false)

  const entries = useMemo(
    () => Object.values(directories).filter((entry) => entry.issue !== 'unsupported'),
    [directories]
  )

  const loading = useMemo(() => entries.some((entry) => entry.loading), [entries])

  const items = useMemo<GroupRowItem[]>(() => {
    if (entries.length === 0) return []
    const gatewayLabels = entries.length > 1 ? roomGatewayLabels(entries, connections) : undefined
    const list: GroupRowItem[] = []
    for (const entry of entries) {
      const activeRooms = entry.rooms.filter((room) => room.disbandedAt === undefined)
      const numbers = duplicateRoomNumbers(activeRooms)
      const gatewayLabel = gatewayLabels?.get(entry)
      for (const room of activeRooms) {
        const classic = room.recentMessages !== undefined
        const live = liveByKey[groupChatKey(entry.source.group, room.profile, room.roomId)]
        const duplicateNumber = numbers.get(room)
        const statusText = live?.needsAttention
          ? t('待审批')
          : live?.working
            ? live.activeMembers > 0
              ? t('{count} 位讨论中', { count: live.activeMembers })
              : t('运行中')
            : t('{count} 位成员', { count: room.members.length })
        const subtitle = gatewayLabel ? `${gatewayLabel} · ${statusText}` : statusText
        const baseTitle = duplicateNumber !== undefined ? `${room.name} #${duplicateNumber}` : room.name
        const tooltipParts = [baseTitle]
        if (gatewayLabel) tooltipParts.push(gatewayLabel)
        if (live?.needsAttention) tooltipParts.push(t('待审批'))
        else if (live?.working) tooltipParts.push(t('运行中'))
        list.push({
          entry,
          room,
          rowKey: `${entry.source.group}:${roomKey(room)}`,
          classic,
          duplicateNumber,
          gatewayLabel,
          subtitle,
          tooltip: tooltipParts.join(' · '),
          live,
          selected: isSelectedRoom(selectedGroupChat, entry, room)
        })
      }
    }
    return list.sort((a, b) => (b.room.updatedAt ?? 0) - (a.room.updatedAt ?? 0))
  }, [entries, connections, liveByKey, selectedGroupChat, t])

  const openRoom = (item: GroupRowItem) => {
    selectGroupChat({
      group: item.entry.source.group,
      accountId: item.entry.source.accountId,
      loginVersion: item.entry.source.version,
      profile: item.room.profile,
      roomId: item.room.roomId,
      classic: item.classic
    })
  }

  if (compact) {
    if (items.length === 0) return null
    return (
      <div className="flex w-full flex-col items-center gap-1" data-sidebar-group-chats="compact">
        <div className="my-1 h-px w-5 rounded-full bg-ink/10" aria-hidden />
        {items.map((item) => (
          <button
            key={item.rowKey}
            type="button"
            data-bot-row=""
            data-group-chat-row={item.rowKey}
            title={item.tooltip}
            aria-label={item.tooltip}
            aria-current={item.selected ? 'page' : undefined}
            onClick={() => openRoom(item)}
            className={cn(
              'press relative grid size-9 place-items-center rounded-full transition-colors duration-[120ms]',
              item.selected
                ? 'bg-active text-accent-600'
                : 'text-ink-secondary hover:bg-ink/[0.05] hover:text-ink'
            )}
          >
            <Users className="size-4" aria-hidden />
            {groupStatusBadge(item.live, true, t)}
          </button>
        ))}
      </div>
    )
  }

  if (entries.length === 0) return null

  return (
    <section aria-labelledby="group-chats-section-label" data-sidebar-group-chats="expanded">
      <div className="group/section relative flex h-7 items-center gap-0.5">
        <button
          type="button"
          onClick={() => setCollapsed((prev) => !prev)}
          aria-expanded={!collapsed}
          aria-controls="sidebar-group-chats-list"
          className="flex h-7 min-w-0 flex-1 items-center gap-1 rounded-md px-1.5 text-left text-ink-muted transition-colors hover:bg-hover hover:text-ink-secondary"
        >
          <span id="group-chats-section-label" className="truncate text-[12px] font-medium tracking-tight">
            {t('群聊')}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1 pr-0.5">
            {collapsed && items.length > 0 && (
              <span className="text-[11px] tabular-nums opacity-70">{items.length}</span>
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
        {onCreateGroup && (
          <button
            type="button"
            aria-label={t('新建群聊')}
            title={t('新建群聊')}
            onClick={onCreateGroup}
            className={cn(
              'press-icon grid size-6 shrink-0 place-items-center rounded-full text-ink-muted',
              'opacity-0 group-hover/section:opacity-100 focus-visible:opacity-100',
              'hover:bg-hover hover:text-ink'
            )}
          >
            <Plus className="size-3.5" aria-hidden />
          </button>
        )}
        <button
          type="button"
          aria-label={t('刷新群聊')}
          title={t('刷新群聊')}
          disabled={loading}
          onClick={() => void refreshDirectory()}
          className={cn(
            'press-icon grid size-6 shrink-0 place-items-center rounded-full text-ink-muted',
            loading
              ? 'opacity-100'
              : 'opacity-0 group-hover/section:opacity-100 focus-visible:opacity-100',
            'hover:bg-hover hover:text-ink disabled:opacity-60'
          )}
        >
          <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} aria-hidden />
        </button>
      </div>

      {!collapsed && (
        items.length > 0 ? (
          <ul id="sidebar-group-chats-list" className="mt-0.5 flex flex-col gap-1">
            {items.map((item) => (
              <li key={item.rowKey}>
                <button
                  type="button"
                  data-bot-row=""
                  data-group-chat-row={item.rowKey}
                  aria-current={item.selected ? 'page' : undefined}
                  onClick={() => openRoom(item)}
                  className={cn(
                    'flex min-h-[49px] w-full items-center gap-2.5 rounded-xl px-2.5 py-2 text-left transition-colors duration-150',
                    item.selected ? 'bg-active' : 'hover:bg-ink/[0.05]'
                  )}
                >
                  <span
                    aria-hidden
                    className={cn(
                      'grid size-9 shrink-0 place-items-center rounded-full ring-1 ring-ink/10',
                      item.selected ? 'bg-accent-500/15 text-accent-600' : 'bg-sunken text-ink-secondary'
                    )}
                  >
                    <Users className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 items-center gap-1">
                      <span className="truncate text-[13.5px] leading-5 font-medium text-ink" title={item.room.name}>
                        {item.room.name}
                      </span>
                      {item.duplicateNumber !== undefined && (
                        <span className="shrink-0 text-[11px] font-medium text-ink-muted tabular-nums">
                          #{item.duplicateNumber}
                        </span>
                      )}
                    </span>
                    <span
                      title={item.subtitle}
                      className={cn(
                        'block truncate text-[12px] leading-[17px]',
                        item.live?.needsAttention ? 'text-status-attention-ink' : 'text-ink-muted'
                      )}
                    >
                      {item.subtitle}
                    </span>
                  </span>
                  {groupStatusBadge(item.live, false, t)}
                </button>
              </li>
            ))}
          </ul>
        ) : !loading ? (
          <p className="px-2.5 py-1.5 text-[12px] text-ink-muted">{t('暂无群聊')}</p>
        ) : null
      )}
    </section>
  )
})
