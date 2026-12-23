import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import * as RadixDialog from '@radix-ui/react-dialog'
import { PanelRight, Plus, Search, Users, X } from 'lucide-react'
import { focusChatMessage } from '@/components/chat/MessageList'
import { duplicateRoomNumbers, roomGatewayLabels } from '@/components/sidebar/groupChatDirectory'
import { sidebarSources, type SidebarConnections } from '@/components/sidebar/sidebarSources'
import { BotAvatar } from '@/components/ui/Avatar'
import { cn } from '@/lib/cn'
import { hermesConversationScope, usePrefsStore } from '@/store/prefsStore'
import { botMatches, isVisibleHermesBot, sidebarLeader } from '@/lib/selectors'
import { focusChatComposer, shortcutLabel } from '@/lib/shortcuts'
import { useSafeSideChatOpen, useSideChatStore } from '@/store/sideChatStore'
import { useBotStore } from '@/store/botStore'
import { ArkSideChatSvg } from '@/components/ui/ArkGlyphs'
import { isPaneDocumentTarget } from '@/components/chat/nestedDocumentTarget'
import { useHermesGroupChats } from '@/store/hermesGroupChats'
import { useT } from '@/lib/i18n'
import { searchLoadedMessages } from './searchLoadedMessages'

interface Row {
  key: string
  title: string
  subtitle?: string
  lead: ReactNode
  hint?: string
  badges?: ReactNode
  composerBotId?: string
  run: () => void
}

const MAX_MESSAGE_HITS = 20

function snippet(text: string, query: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  const at = flat.toLowerCase().indexOf(query)
  if (at < 0) return flat.slice(0, 80)
  const from = Math.max(0, at - 24)
  return (from > 0 ? '…' : '') + flat.slice(from, at + query.length + 60)
}

function CommandIcon({ children }: { children: ReactNode }) {
  return (
    <span className="grid size-6 place-items-center rounded-full bg-hover text-ink-secondary [&_svg]:size-3.5">
      {children}
    </span>
  )
}

/** ⌘K: jump to a Hermes connection or message, or run a command. */
export function CommandPalette({ connections }: { connections?: SidebarConnections }) {
  const t = useT()
  const open = useBotStore((s) => s.paletteOpen)
  const key = useBotStore((s) => s.paletteKey)
  const close = useBotStore((s) => s.closePalette)
  const opener = useRef<HTMLElement | null>(null)
  const commandClose = useRef<{ key: number; composerBotId?: string; changedBot: boolean } | null>(null)
  // The chat mounts before this dialog. Its composer is listening in this
  // commit, while Radix's delayed close autofocus can miss the next keystroke.
  useEffect(() => {
    const state = useBotStore.getState()
    if (!key || state.paletteOpen || state.paletteKey !== key) return
    const previous = opener.current
    const command = commandClose.current
    opener.current = null
    if (document.activeElement !== document.body) return
    if (command?.key !== key) {
      if (previous?.isConnected) previous.focus({ preventScroll: true })
    } else if (command.composerBotId && state.selectedBotId === command.composerBotId && !state.selectedGroupChat) {
      focusChatComposer(command.changedBot)
    }
  }, [open, key])

  if (key === 0) return null
  return (
    <RadixDialog.Root open={open} onOpenChange={(next) => !next && close()}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="no-drag fixed inset-0 z-40 bg-black/18 dark:bg-black/55 data-[state=closed]:animate-scrim-out data-[state=open]:animate-scrim-in" />
        {open && <RadixDialog.Content
          key={key}
          onOpenAutoFocus={event => {
            // There is no Radix trigger. Capture the opener before moving focus,
            // without selecting the first character typed from the sidebar.
            const from = document.activeElement
            if (from instanceof HTMLElement && from !== document.body) opener.current = from
            event.preventDefault()
            const dialog = event.currentTarget as HTMLElement
            dialog.querySelector('input')?.focus()
          }}
          onCloseAutoFocus={event => event.preventDefault()}
          aria-describedby={undefined}
          className={cn(
            'no-drag fixed top-[14vh] left-1/2 z-50 flex w-[min(560px,92vw)] -translate-x-1/2 flex-col overflow-hidden',
            'rounded-[14px] border-[0.5px] border-ink/12 bg-main/92 backdrop-blur-xl shadow-dialog outline-none',
            'data-[state=open]:animate-palette-in'
          )}
        >
          <RadixDialog.Title className="sr-only">{t('Search')}</RadixDialog.Title>
          <PaletteBody connections={connections} onClose={composerBotId => {
            // Ignore repeated activation or events from a superseded search.
            const state = useBotStore.getState()
            if (!state.paletteOpen || state.paletteKey !== key) return false
            commandClose.current = {
              key,
              composerBotId,
              changedBot: state.selectedBotId !== composerBotId || Boolean(state.selectedGroupChat)
            }
            close()
          }} />
        </RadixDialog.Content>}
      </RadixDialog.Portal>
    </RadixDialog.Root>
  )
}

export function PaletteBody({ onClose, connections }: { onClose: (composerBotId?: string) => boolean | void; connections?: SidebarConnections }) {
  const t = useT()
  const seed = useBotStore((s) => s.paletteQuery)
  const allBots = useBotStore((s) => s.bots)
  const groups = useBotStore((s) => s.groups)
  const accounts = useBotStore((s) => s.accounts)
  const bots = useMemo(() => allBots.filter(bot => isVisibleHermesBot(bot, accounts)), [allBots, accounts])
  const sources = useMemo(() => sidebarSources(bots, accounts, connections, t('连接')), [bots, accounts, connections, t])
  const messages = useBotStore((s) => s.messages)
  const selectedBotId = useBotStore((s) => s.selectedBotId)
  const selectedGroupChat = useBotStore((s) => s.selectedGroupChat)
  const sideChatOpen = useSafeSideChatOpen(selectedBotId ?? undefined)
  const infoOpen = useBotStore((s) => s.infoPanelOpen)
  const selectBot = useBotStore((s) => s.selectBot)
  const selectGroupChat = useBotStore((s) => s.selectGroupChat)
  const setAddBotOpen = useBotStore((s) => s.setAddBotOpen)
  const toggleInfoPanel = useBotStore((s) => s.toggleInfoPanel)
  const groupDirectories = useHermesGroupChats((s) => s.directories)
  const input = useRef<HTMLInputElement>(null)
  const hidden = usePrefsStore(s => s.hiddenHermesMessages)
  const [query, setQuery] = useState(seed)
  const [chosenKey, setChosenKey] = useState<string>()
  const [searchingHistory, setSearchingHistory] = useState(false)
  const wanted = query.trim().toLowerCase()
  const searchingMessages = wanted.length >= 2 || /\p{Script=Han}/u.test(wanted)

  useEffect(() => {
    const state = useBotStore.getState()
    const targets = searchingMessages ? state.bots.filter(bot => {
      if (!isVisibleHermesBot(bot, state.accounts)) return false
      const key = hermesConversationScope(bot)
      return typeof state.hermesHistoryOffsets[key] === 'number' && !state.hermesHistoryBackfilled[key]
    }) : []
    setSearchingHistory(targets.length > 0)
    if (!targets.length) return
    let closed = false
    const timer = setTimeout(() => {
      targets.sort((a, b) => Number(b.id === state.selectedBotId) - Number(a.id === state.selectedBotId))
      const refresh = async () => {
        for (let i = 0; i < targets.length && !closed; i += 2) {
          await Promise.all(targets.slice(i, i + 2).map(bot => {
            const current = useBotStore.getState()
            const selected = current.bots.find(row => row.id === bot.id)
            if (selected && isVisibleHermesBot(selected, current.accounts) && hermesConversationScope(selected) === hermesConversationScope(bot)) {
              return current.loadEarlierHermesChat(bot.id, true).catch(() => undefined)
            }
          }))
        }
      }
      void refresh().finally(() => { if (!closed) setSearchingHistory(false) })
    }, 250)
    return () => { closed = true; clearTimeout(timer) }
  }, [searchingMessages])

  const { sections, messageTotal } = useMemo(() => {
    const out: Array<[string, Row[]]> = []
    let messageTotal = 0

    const botTitle = (bot: typeof bots[number]) => {
      const source = sources.get(bot.id)
      return source ? `${bot.name} · ${source}` : bot.name
    }
    const leader = sidebarLeader(bots, accounts)
    const botRows: Row[] = bots
      .filter((bot) => botMatches(bot, wanted, accounts, groups.find((g) => g.id === bot.groupId)))
      .sort((a, b) => Number(b.id === leader?.id) - Number(a.id === leader?.id))
      .map((bot) => ({
        key: `bot:${bot.id}`,
        title: botTitle(bot),
        lead: <BotAvatar emoji={bot.emoji} seed={bot.id} hermesFace={bot.hermesFace} avatar={bot.avatar} avatarShape={bot.avatarShape} avatarColor={bot.avatarColor} avatarEyeColor={bot.avatarEyeColor} platformId={bot.platformId} size="xs" isStatic />,
        composerBotId: bot.id,
        run: () => selectBot(bot.id)
      }))
    if (botRows.length) out.push([t('Bots'), botRows])

    const dirEntries = Object.values(groupDirectories).filter((entry) => entry.issue !== 'unsupported')
    if (dirEntries.length) {
      const showGateway = dirEntries.length > 1
      const gatewayLabels = showGateway ? roomGatewayLabels(dirEntries, connections) : undefined
      const groupRows: Row[] = []
      for (const entry of dirEntries) {
        const activeRooms = entry.rooms.filter((room) => room.disbandedAt === undefined)
        const numbers = duplicateRoomNumbers(activeRooms)
        const gwLabel = gatewayLabels?.get(entry)
        for (const room of activeRooms) {
          const memberNames = room.members.map((m) => m.name).filter(Boolean)
          if (wanted) {
            const matched =
              room.name.toLowerCase().includes(wanted) ||
              room.profile.toLowerCase().includes(wanted) ||
              (gwLabel ? gwLabel.toLowerCase().includes(wanted) : false) ||
              memberNames.some((name) => name.toLowerCase().includes(wanted))
            if (!matched) continue
          }
          const num = numbers.get(room)
          const baseTitle = num !== undefined ? `${room.name} #${num}` : room.name
          const title = gwLabel ? `${baseTitle} · ${gwLabel}` : baseTitle
          const subtitle = memberNames.length
            ? t('{count} 位成员 · {names}', { count: room.members.length, names: memberNames.slice(0, 4).join(t('、')) })
            : undefined
          const classic = room.recentMessages !== undefined
          groupRows.push({
            key: `group:${entry.source.group}:${room.profile}:${room.roomId}:${classic ? 'classic' : 'live'}`,
            title,
            subtitle,
            lead: (
              <CommandIcon>
                <Users />
              </CommandIcon>
            ),
            run: () =>
              selectGroupChat({
                group: entry.source.group,
                accountId: entry.source.accountId,
                loginVersion: entry.source.version,
                profile: room.profile,
                roomId: room.roomId,
                ...(classic ? { classic: true } : {})
              })
          })
        }
      }
      if (groupRows.length) out.push([t('群聊'), groupRows])
    }

    if (searchingMessages) {
      const { hits: recent, total } = searchLoadedMessages(bots, messages, useBotStore.getState().getCachedHermesTranscripts(),
        hidden, wanted, MAX_MESSAGE_HITS)
      messageTotal = total
      const hits: Row[] = recent.map(({ bot, sessionId, scope, message }) => ({
        key: 'msg:' + JSON.stringify([scope, message.id]),
        title: botTitle(bot),
        subtitle: snippet(message.text, wanted),
        lead: <BotAvatar emoji={bot.emoji} seed={bot.id} hermesFace={bot.hermesFace} avatar={bot.avatar} avatarShape={bot.avatarShape} avatarColor={bot.avatarColor} avatarEyeColor={bot.avatarEyeColor} platformId={bot.platformId} size="xs" isStatic />,
        run: () => {
          const store = useBotStore.getState()
          const current = store.bots.find(row => row.id === bot.id && row.activeAccountId === bot.activeAccountId)
          if (!current || !isVisibleHermesBot(current, store.accounts)) return
          selectBot(bot.id)
          if (sessionId && hermesConversationScope(current) !== scope) {
            // Switching exposes the cached transcript synchronously while its refresh is pending.
            void store.switchHermesSession(bot.id, sessionId)
          } else {
            store.clearHermesAroundView?.(bot.id)
          }
          const selected = useBotStore.getState().bots.find(row => row.id === bot.id)
          if (selected && hermesConversationScope(selected) === scope) focusChatMessage(bot.id, message.id, wanted, scope)
        }
      }))
      if (hits.length) out.push([t('Messages'), hits])
    }

    const activeBotForSideChat = selectedGroupChat
      ? undefined
      : bots.find((b) => b.id === selectedBotId && !b.hermesProfileMissing && b.activeAccountId)
    const sideOpenForBot = Boolean(activeBotForSideChat && sideChatOpen)
    const commands: Row[] = [
      {
        key: 'cmd:new',
        title: t('Connect Hermes'),
        lead: (
          <CommandIcon>
            <Plus />
          </CommandIcon>
        ),
        run: () => setAddBotOpen(true)
      },
      ...(activeBotForSideChat?.activeAccountId ? [{
        key: 'cmd:side-chat',
        title: sideOpenForBot ? t('关闭侧边追问') : t('侧边追问'),
        hint: shortcutLabel('L'),
        lead: (
          <CommandIcon>
            <ArkSideChatSvg active={sideOpenForBot} />
          </CommandIcon>
        ),
        run: () => {
          const store = useBotStore.getState()
          const side = useSideChatStore.getState()
          if (side.open && side.botId === activeBotForSideChat.id && !isPaneDocumentTarget(store.activeDocument)) {
            side.closeSideChat()
          } else {
            if (store.activeDocument) store.setActiveDocument(null)
            side.openSideChat({
              botId: activeBotForSideChat.id,
              accountId: activeBotForSideChat.activeAccountId,
              preserveIfSameBot: true
            })
          }
        }
      }] : []),
      {
        key: 'cmd:details',
        title: infoOpen ? t('Hide details') : t('Show details'),
        hint: shortcutLabel('I'),
        lead: (
          <CommandIcon>
            <PanelRight />
          </CommandIcon>
        ),
        run: () => {
          if (useSideChatStore.getState().open) {
            useSideChatStore.getState().closeSideChat()
            if (!useBotStore.getState().infoPanelOpen) toggleInfoPanel()
            return
          }
          toggleInfoPanel()
        }
      }
    ].filter((row) => !wanted || row.title.toLowerCase().includes(wanted))
    if (commands.length) out.push([t('Commands'), commands])
    return { sections: out, messageTotal }
  }, [t, bots, groups, accounts, sources, hidden, messages, wanted, searchingMessages, infoOpen, selectedBotId, selectedGroupChat, sideChatOpen, selectBot, selectGroupChat, setAddBotOpen, toggleInfoPanel, groupDirectories, connections])

  const rows = sections.flatMap(([, items]) => items)
  const lastIndex = Math.max(rows.length - 1, 0)
  const active = Math.max(0, rows.findIndex(row => row.key === chosenKey))
  const activeKey = rows[active]?.key
  const resultList = useRef<HTMLDivElement>(null)
  const byPointer = useRef(false)

  useLayoutEffect(() => {
    if (activeKey !== chosenKey) setChosenKey(activeKey)
  }, [activeKey, chosenKey])

  useEffect(() => {
    if (!byPointer.current) resultList.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [activeKey])

  const changeQuery = (value: string) => {
    // Clearing or refining can keep the same active key, even after a manual scroll.
    byPointer.current = false
    if (resultList.current) resultList.current.scrollTop = 0
    setQuery(value)
    setChosenKey(undefined)
  }

  const choose = (row: Row | undefined) => {
    if (!row || onClose(row.composerBotId) === false) return
    if (row.composerBotId) return row.run()
    const key = useBotStore.getState().paletteKey
    const from = document.activeElement
    requestAnimationFrame(() => {
      if (useBotStore.getState().paletteKey !== key || (document.activeElement !== from && document.activeElement !== document.body)) return
      row.run()
    })
  }

  let index = -1
  return (
    <>
      <div className="flex h-[52px] items-center gap-2 border-b-[0.5px] border-line-strong pr-3 pl-4">
        <Search className="size-[18px] shrink-0 text-ink-muted" aria-hidden />
        <input
          ref={input}
          value={query}
          role="combobox"
          aria-expanded
          aria-controls="palette-results"
          aria-activedescendant={activeKey ? `palette-${activeKey}` : undefined}
          aria-label={t('Search')}
          placeholder={t('Search')}
          onChange={event => changeQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
            byPointer.current = false
            if (event.key === 'ArrowDown') {
              event.preventDefault()
              setChosenKey(rows[Math.min(active + 1, lastIndex)]?.key)
            } else if (event.key === 'ArrowUp') {
              event.preventDefault()
              setChosenKey(rows[Math.max(active - 1, 0)]?.key)
            } else if (event.key === 'Enter') {
              event.preventDefault()
              if (!event.repeat) choose(rows[active])
            }
          }}
          className="h-full min-w-0 flex-1 bg-transparent text-[15px] text-ink outline-none placeholder:text-ink-muted"
        />
        {query && (
          <button
            type="button"
            aria-label={t('Clear search')}
            onClick={() => {
              changeQuery('')
              input.current?.focus()
            }}
            className="press-icon grid size-6 place-items-center rounded-full text-ink-muted hover:bg-hover hover:text-ink"
          >
            <X className="size-3.5" />
          </button>
        )}
      </div>

      <div
        ref={resultList}
        id="palette-results"
        role="listbox"
        aria-label={t('Results')}
        className="relative flex max-h-[min(402px,54vh)] min-h-[120px] flex-col gap-0.5 overflow-y-auto p-2"
      >
        {searchingHistory && <p role="status" className="px-2 py-1 text-xs text-ink-muted">{t('正在搜索历史消息…')}</p>}
        {messageTotal > MAX_MESSAGE_HITS && (
          <p role="status" className="px-2 py-1 text-xs text-ink-muted">{t('仅显示最近 {max} 条，共 {total} 条匹配消息', { max: MAX_MESSAGE_HITS, total: messageTotal })}</p>
        )}
        {wanted && !searchingMessages && (
          <p role="status" className="px-2 py-1 text-xs text-ink-muted">{t('搜索消息至少需要 2 个字符')}</p>
        )}
        {rows.length === 0 && !searchingHistory ? (
          <div className="flex flex-1 animate-veil-in flex-col items-center justify-center gap-2 py-8 text-ink-muted">
            <Search className="size-5 text-ink-faint" aria-hidden />
            <p className="text-[13px]">{searchingMessages ? t('No matches in loaded conversations') : t('No results')}</p>
          </div>
        ) : (
          sections.map(([title, items]) => (
            <div key={title} role="presentation" className="flex flex-col gap-0.5">
              <p className="relative px-2 pt-2 pb-1 text-[12px] text-ink-muted first:pt-0">{title}</p>
              {items.map((row) => {
                index += 1
                const at = index
                return (
                  <button
                    key={row.key}
                    id={`palette-${row.key}`}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={at === active}
                    onPointerMove={() => { byPointer.current = true; if (at !== active) setChosenKey(row.key) }}
                    onClick={() => choose(row)}
                    className={cn(
                      'relative flex w-full shrink-0 cursor-pointer items-center gap-2.5 rounded-lg px-2 text-left aria-selected:bg-active',
                      row.subtitle ? 'h-[49px]' : 'h-10'
                    )}
                  >
                    <span className="grid size-6 shrink-0 place-items-center">{row.lead}</span>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-[14px] leading-5 text-ink">{row.title}</span>
                      {row.subtitle && <span className="truncate text-[12px] leading-4 text-ink-muted">{row.subtitle}</span>}
                    </span>
                    {row.badges}
                    {row.hint && <span className="shrink-0 text-[12px] text-ink-muted tabular-nums">{row.hint}</span>}
                  </button>
                )
              })}
            </div>
          ))
        )}
      </div>
    </>
  )
}
