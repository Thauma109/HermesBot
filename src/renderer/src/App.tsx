import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import type { HermesAuthStatus } from '@shared/ipc'
import { statusGatewayOrigins, useHermesGatewayStatusPolling } from '@/components/chat/useHermesGatewayTurn'
import { isPaneDocumentTarget, nestedDocumentTarget } from '@/components/chat/nestedDocumentTarget'
import { ChatArea } from '@/components/chat/ChatArea'
import { AppShell } from '@/components/layout/AppShell'
import { roomSources } from '@/components/sidebar/groupChatDirectory'
import { sidebarConnections, type SidebarConnections } from '@/components/sidebar/sidebarSources'
import { Sidebar } from '@/components/sidebar/Sidebar'
import { ErrorBoundary } from '@/components/ui/ErrorBoundary'
import { getBridge } from '@/lib/bridge'
import { t } from '@/lib/i18n'
import { canSendFromAccount, isVisibleHermesBot } from '@/lib/selectors'
import { useGlobalShortcuts } from '@/lib/shortcuts'
import { startAdapterBridge } from '@/services/adapterBridge'
import { gatewayQueue, startGatewayConnections } from '@/services/gatewayScheduling'
import { onHermesLoginChange } from '@/store/hermesLogin'
import {
  clearHermesHistoryPush,
  decideForegroundAutoRefresh,
  type ForegroundRefreshReason
} from '@/services/hermesSessionChanges'
import { isBotTranscriptBehindPreview } from '@/store/botStoreHermesSessions'
import { SYNC_FAILED_TEXT } from '@/store/botStoreTypes'
import { useHermesSessionActivity } from '@/store/hermesSessionActivity'
import { hermesModelTargetKey } from '@/store/prefsStore'
import {
  pollBackgroundSidebarSessions,
  refreshDashboardProfiles,
  subscribeHermesAccountSnapshots,
  subscribeHermesProfileSync
} from '@/services/hermesProfiles'
import { holdSelectionProbesWhile, useBotStore } from '@/store/botStore'
import { useHermesBackgroundProcessPolling } from '@/store/hermesBackgroundProcesses'
import { useHermesGroupChats } from '@/store/hermesGroupChats'
import { startHermesQuotaPolling } from '@/store/hermesProviderQuota'
import { startHermesRelayWaitExpiry } from '@/store/hermesRelayWork'
import { startPrefsSync, usePrefsStore } from '@/store/prefsStore'
import { useSafeSideChatOpen } from '@/store/sideChatStore'

const SettingsView = lazy(() => import('@/components/settings/SettingsView').then(({ SettingsView }) => ({ default: SettingsView })))
const InfoPanel = lazy(() => import('@/components/info/InfoPanel').then(({ InfoPanel }) => ({ default: InfoPanel })))
const GroupChatArea = lazy(() =>
  import('@/components/group/GroupChatArea').then(({ GroupChatArea }) => ({ default: GroupChatArea }))
)
const GroupChatInfoPanel = lazy(() =>
  import('@/components/group/GroupChatInfoPanel').then(({ GroupChatInfoPanel }) => ({ default: GroupChatInfoPanel }))
)
const AddBotDialog = lazy(() => import('@/components/add-bot/AddBotDialog').then(({ AddBotDialog }) => ({ default: AddBotDialog })))
const CommandPalette = lazy(() =>
  import('@/components/palette/CommandPalette').then(({ CommandPalette }) => ({ default: CommandPalette }))
)
const DocumentCanvasPane = lazy(() =>
  import('@/components/chat/NativeDocumentDialog').then(({ DocumentCanvasPane }) => ({ default: DocumentCanvasPane }))
)
const NativeDocumentDialog = lazy(() =>
  import('@/components/chat/NativeDocumentDialog').then(({ NativeDocumentDialog }) => ({ default: NativeDocumentDialog }))
)
const SideChatPane = lazy(() =>
  import('@/components/chat/SideChatPane').then(({ SideChatPane }) => ({ default: SideChatPane }))
)

function OnDemandDialog({ open, children }: { open: boolean; children: ReactNode }) {
  const [hasOpened, setHasOpened] = useState(open)
  useEffect(() => {
    if (open) setHasOpened(true)
  }, [open])

  // Keep Radix mounted after the first open so it can animate out and restore focus.
  return open || hasOpened ? <Suspense fallback={null}>{children}</Suspense> : null
}

export default function App() {
  const statusOrigins = useRef(new Map<string, string>())
  useHermesGatewayStatusPolling(statusOrigins)
  useHermesBackgroundProcessPolling()
  const [connections, setConnections] = useState<SidebarConnections>()
  const quotaAccountKey = useBotStore(state => {
    const gatewayGroupOfBot = (bot: (typeof state.bots)[number]): string | undefined => {
      const accountId = bot.hermesFace?.accountId ?? bot.activeAccountId
      if (!accountId) return undefined
      const fromConnection = connections?.get(accountId)?.group
      if (fromConnection) return fromConnection
      if (bot.hermesFace) return bot.hermesFace.group || accountId
      return undefined
    }
    const visibleBots = state.bots.filter(bot => isVisibleHermesBot(bot, state.accounts))
    const selectedBot = state.selectedBotId ? visibleBots.find(bot => bot.id === state.selectedBotId) : undefined
    let targetGroup: string | undefined
    if (selectedBot) {
      targetGroup = gatewayGroupOfBot(selectedBot)
      if (!targetGroup) return '[]'
    } else {
      const firstOnline = visibleBots.find(bot => {
        const group = gatewayGroupOfBot(bot)
        const id = bot.hermesFace?.accountId ?? bot.activeAccountId
        return Boolean(group && id && canSendFromAccount(state.accounts[id]) && !state.accounts[id]?.pending)
      })
      targetGroup = firstOnline ? gatewayGroupOfBot(firstOnline) : undefined
      if (!targetGroup) return '[]'
    }
    const dashboard = new Set<string>()
    for (const [id, connection] of connections ?? []) {
      if (connection.group === targetGroup) dashboard.add(id)
    }
    for (const bot of visibleBots) {
      if (!bot.hermesFace) continue
      const id = bot.hermesFace.accountId ?? (bot.accountIds.length === 1 ? bot.accountIds[0] : undefined)
      if (!id || !bot.accountIds.includes(id)) continue
      const group = connections?.get(id)?.group ?? bot.hermesFace.group ?? id
      if (group === targetGroup) dashboard.add(id)
    }
    return JSON.stringify([...dashboard].filter(id => canSendFromAccount(state.accounts[id]) && !state.accounts[id]?.pending).sort())
  })
  const quotaAccountIds = useMemo(() => JSON.parse(quotaAccountKey) as string[], [quotaAccountKey])
  const settingsOpen = useBotStore((s) => s.settingsOpen)
  const addBotOpen = useBotStore((s) => s.addBotOpen)
  const paletteOpen = useBotStore((s) => s.paletteOpen)
  const selectedBotId = useBotStore((s) => s.selectedBotId)
  const selectedGroupChat = useBotStore((s) => s.selectedGroupChat)
  const selectedGroupChatKey = selectedGroupChat
    ? `${selectedGroupChat.group}:${selectedGroupChat.profile ?? ''}:${selectedGroupChat.roomId}:${selectedGroupChat.classic ? 'classic' : 'live'}`
    : null
  const selectedProfileMissing = useBotStore(s => s.bots.some(bot => bot.id === s.selectedBotId && bot.hermesProfileMissing))
  const infoOpen = useBotStore((s) =>
    s.infoPanelOpen && (
      Boolean(s.selectedGroupChat) ||
      s.bots.some((bot) => isVisibleHermesBot(bot, s.accounts) && bot.id === s.selectedBotId)
    )
  )
  const paneDocument = useBotStore((s) =>
    isPaneDocumentTarget(s.activeDocument) ? s.activeDocument : null
  )
  const modalDocument = useBotStore((s) =>
    s.activeDocument && !isPaneDocumentTarget(s.activeDocument) ? s.activeDocument : null
  )
  const setActiveDocument = useBotStore((s) => s.setActiveDocument)
  const openModalNestedDoc = useCallback((path: string, label: string) => {
    const current = useBotStore.getState().activeDocument
    if (!current) return
    setActiveDocument(nestedDocumentTarget(current, path, label))
  }, [setActiveDocument])

  useEffect(() => {
    const stop = startAdapterBridge()
    const stopRelayExpiry = startHermesRelayWaitExpiry()
    const { accounts, bots, selectedBotId, selectBot } = useBotStore.getState()
    const hermesBots = bots.filter((bot) => bot.platformId === 'hermes')
    if (selectedBotId && !hermesBots.some((bot) => bot.id === selectedBotId && isVisibleHermesBot(bot, accounts))) {
      // Startup owns verification of the replacement selection as well.
      const release = holdSelectionProbesWhile(() => true)
      try { selectBot(hermesBots.find(bot => isVisibleHermesBot(bot, accounts))?.id ?? null) }
      finally { release() }
    }
    const stopConnections = startGatewayConnections(subscribeHermesProfileSync)
    return () => {
      stopConnections()
      stop()
      stopRelayExpiry()
    }
  }, [])

  useEffect(() => {
    let disposed = false
    let busy = false
    let last = 0
    let snapshotSeq = 0
    let lastConnections: SidebarConnections | undefined
    const sameSidebarConnections = (a: SidebarConnections | undefined, b: SidebarConnections) => {
      if (!a || a.size !== b.size) return false
      for (const [id, entry] of b) {
        const prev = a.get(id)
        if (!prev || prev.group !== entry.group || prev.name !== entry.name) return false
      }
      return true
    }
    const applySnapshot = (accounts: readonly HermesAuthStatus[]) => {
      if (disposed) return
      const list = [...accounts]
      statusOrigins.current = statusGatewayOrigins(list)
      const nextConnections = sidebarConnections(list)
      if (!sameSidebarConnections(lastConnections, nextConnections)) {
        lastConnections = nextConnections
        setConnections(nextConnections)
      }
      useBotStore.getState().syncGatewaySignedOutState?.(list)
    }
    const refreshSnapshot = async () => {
      const hermes = getBridge()?.hermes
      if (disposed || !hermes?.listAccounts) return
      const seq = ++snapshotSeq
      try {
        const accounts = await hermes.listAccounts()
        if (disposed || seq !== snapshotSeq) return
        applySnapshot(accounts)
      } catch {
        // Keep last snapshot on transient listAccounts error.
      }
    }
    const refresh = async () => {
      if (disposed || busy || (typeof document !== 'undefined' && document.hidden) || Date.now() - last < 15_000) return
      busy = true
      last = Date.now()
      const seq = ++snapshotSeq
      try {
        await refreshDashboardProfiles(() => !disposed, accounts => {
          if (seq === snapshotSeq) applySnapshot(accounts)
        })
      } catch {
        // Keep last known gateway origins on transient refresh error.
      } finally { busy = false }
    }
    const trigger = () => { void refresh().catch(() => undefined) }
    const triggerSnapshot = () => { void refreshSnapshot().catch(() => undefined) }
    const onVisible = () => { if (!document.hidden) trigger() }
    const stopLogin = onHermesLoginChange(triggerSnapshot)
    const stopAccountSnapshots = subscribeHermesAccountSnapshots((latestAccounts) => {
      ++snapshotSeq
      applySnapshot(latestAccounts)
    })
    trigger()
    const timer = setInterval(trigger, 60_000)
    window.addEventListener('focus', trigger)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      disposed = true
      clearInterval(timer)
      stopLogin()
      stopAccountSnapshots()
      window.removeEventListener('focus', trigger)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [])
  useEffect(() => startHermesQuotaPolling(quotaAccountIds), [quotaAccountIds])
  useEffect(() => {
    if (!getBridge()?.hermes?.rpc) return
    const sync = () => {
      const { bots, accounts } = useBotStore.getState()
      useHermesGroupChats.getState().syncSources(roomSources(bots, accounts, connections))
    }
    sync()
    const stopStore = useBotStore.subscribe((state, previous) => {
      if (state.bots !== previous.bots || state.accounts !== previous.accounts) sync()
    })
    const stopLogin = onHermesLoginChange(sync)
    return () => {
      stopStore()
      stopLogin()
    }
  }, [connections])
  useEffect(() => {
    if (!getBridge()?.hermes?.rpc) return
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return
      void useHermesGroupChats.getState().refreshDirectory(undefined, { silent: true })
    }, 10_000)
    const stopProfileSync = subscribeHermesProfileSync(({ group }) => {
      void useHermesGroupChats.getState().refreshDirectory(group, { silent: true })
    })
    return () => {
      clearInterval(timer)
      stopProfileSync()
    }
  }, [])
  const dashboardBots = useBotStore(s => s.bots.filter(b => isVisibleHermesBot(b, s.accounts) && b.hermesFace).map(b => b.id).join(','))
  const dashboardSelected = Boolean(!selectedGroupChat && selectedBotId && dashboardBots.split(',').includes(selectedBotId))
  useEffect(() => {
    if (!dashboardSelected || !selectedBotId) return
    let lastAutoRefresh: { key: string; at: number } | undefined
    const refresh = (reason: ForegroundRefreshReason = 'poll') => {
      if (document.hidden) return
      const now = Date.now()
      const state = useBotStore.getState()
      if (state.selectedBotId !== selectedBotId) return
      const bot = state.bots.find(row => row.id === selectedBotId)
      if (!bot || !isVisibleHermesBot(bot, state.accounts)) return
      if (!canSendFromAccount(state.accounts[bot.activeAccountId]) || state.typing[selectedBotId]) return
      const loadKey = bot.activeSessionId
        ? hermesModelTargetKey(bot.activeAccountId, bot.activeSessionId)
        : undefined
      const targetKey = loadKey ?? `${bot.id}:${bot.activeAccountId}`
      const lastReadAt = loadKey ? useHermesSessionActivity.getState().historyReads[loadKey]?.at : undefined
      const messages = state.messages[selectedBotId]
      const decision = decideForegroundAutoRefresh({
        reason,
        accountId: bot.activeAccountId,
        targetKey,
        hasSessionId: Boolean(bot.activeSessionId),
        hasMessages: Boolean(messages?.length),
        behindPreview: isBotTranscriptBehindPreview(bot, messages, state.hermesReplies),
        hasSyncError: state.chatActionErrors[selectedBotId] === SYNC_FAILED_TEXT,
        lastHistoryReadAt: lastReadAt,
        lastAutoRefresh,
        now
      })
      if (decision.nextLastAutoRefresh) lastAutoRefresh = decision.nextLastAutoRefresh
      if (!decision.shouldRefresh) return
      void state.refreshHermesChat(selectedBotId).catch(() => undefined)
    }
    const onFocus = () => refresh('focus')
    const onVisible = () => {
      if (!document.hidden) refresh('visible')
    }
    const onOnline = () => {
      clearHermesHistoryPush(['*'])
      const state = useBotStore.getState()
      const bot = state.bots.find(row => row.id === selectedBotId)
      if (bot && canSendFromAccount(state.accounts[bot.activeAccountId])) {
        refresh('online')
      }
    }
    const unsubscribe = useBotStore.subscribe((state, previous) => {
      if (state.selectedBotId !== selectedBotId) return
      if (previous.settingsOpen && !state.settingsOpen) {
        refresh('visible')
        return
      }
      if (state.accounts === previous.accounts) return
      const bot = state.bots.find(row => row.id === selectedBotId)
      if (!bot || !isVisibleHermesBot(bot, state.accounts)) return
      const wasReady = canSendFromAccount(previous.accounts[bot.activeAccountId])
      const isReady = canSendFromAccount(state.accounts[bot.activeAccountId])
      if (!wasReady && isReady) {
        clearHermesHistoryPush([bot.activeAccountId])
        refresh('online')
      }
    })
    const stopLoginRefresh = onHermesLoginChange((changed) => {
      if (document.hidden) return
      const state = useBotStore.getState()
      if (state.selectedBotId !== selectedBotId) return
      const bot = state.bots.find(row => row.id === selectedBotId)
      if (!bot || !isVisibleHermesBot(bot, state.accounts) || !changed(bot.activeAccountId)) return
      clearHermesHistoryPush([bot.activeAccountId])
      if (canSendFromAccount(state.accounts[bot.activeAccountId]) && !state.typing[selectedBotId]) {
        void state.refreshHermesChat(selectedBotId).catch(() => undefined)
      }
    })
    refresh('mount')
    const timer = setInterval(() => refresh('poll'), 5_000)
    window.addEventListener('focus', onFocus)
    window.addEventListener('online', onOnline)
    window.addEventListener('hermes:system-resume', onOnline)
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(timer)
      unsubscribe()
      stopLoginRefresh()
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('hermes:system-resume', onOnline)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [dashboardSelected, selectedBotId])
  useEffect(() => {
    const ids = dashboardBots.split(',').filter(Boolean)
    if (!ids.length) return
    const idSet = new Set(ids)
    let disposed = false
    const queue = gatewayQueue(2)
    const scanning = new Set<string>()
    const pending = new Set<string>()
    let lastScan = -Infinity
    const lastRead = new Map<string, number>()
    const scan = async (group: string, members: string[], wake: boolean) => {
      if (scanning.has(group)) {
        if (wake) pending.add(group)
        return
      }
      scanning.add(group)
      try {
        do {
          pending.delete(group)
          await pollBackgroundSidebarSessions({
            ids: members,
            lastRead,
            wake,
            queue,
            isDisposed: () => disposed
          })
          wake = true
        } while (!disposed && !document.hidden && pending.has(group))
      } finally {
        scanning.delete(group)
      }
    }
    const background = (wake = false, immediate = false) => {
      if (disposed || document.hidden || (!immediate && Date.now() - lastScan < 5_000)) return
      lastScan = Date.now()
      const groups = new Map<string, string[]>()
      for (const bot of useBotStore.getState().bots) {
        if (!idSet.has(bot.id)) continue
        const group = bot.hermesFace?.group || bot.activeAccountId
        const members = groups.get(group) ?? []
        members.push(bot.id)
        groups.set(group, members)
      }
      for (const [group, members] of groups) void scan(group, members, wake || immediate)
    }
    const wake = () => { void background(true) }
    const clearBotsForAccounts = (accountPredicate: (accountId: string) => boolean) => {
      const state = useBotStore.getState()
      let affected = false
      for (const bot of state.bots) {
        if (!idSet.has(bot.id)) continue
        if (accountPredicate(bot.activeAccountId)) {
          lastRead.delete(bot.id)
          affected = true
        }
      }
      if (affected) void background(true, true)
    }
    const unsubscribeAccounts = useBotStore.subscribe((state, previous) => {
      if (state.accounts === previous.accounts) return
      const newlyLive = new Set<string>()
      for (const [accountId, account] of Object.entries(state.accounts)) {
        if (canSendFromAccount(account) && !canSendFromAccount(previous.accounts[accountId])) {
          newlyLive.add(accountId)
        }
      }
      if (newlyLive.size > 0) clearBotsForAccounts(id => newlyLive.has(id))
    })
    const unsubscribeLogin = onHermesLoginChange(changed => {
      clearBotsForAccounts(changed)
    })
    const unsubscribeProfileSync = subscribeHermesProfileSync(result => {
      const synced = new Set(result.accountIds)
      clearBotsForAccounts(id => synced.has(id))
    })
    wake()
    const previews = setInterval(background, 30_000)
    window.addEventListener('focus', wake)
    window.addEventListener('online', wake)
    window.addEventListener('hermes:system-resume', wake)
    document.addEventListener('visibilitychange', wake)
    return () => {
      disposed = true
      clearInterval(previews)
      unsubscribeAccounts()
      unsubscribeLogin()
      unsubscribeProfileSync()
      window.removeEventListener('focus', wake)
      window.removeEventListener('online', wake)
      window.removeEventListener('hermes:system-resume', wake)
      document.removeEventListener('visibilitychange', wake)
    }
  }, [dashboardBots])
  useEffect(() => startPrefsSync(), [])
  useGlobalShortcuts()
  useEffect(() => {
    const timer = setTimeout(() => { void import('@/components/settings/SettingsView') }, 1200)
    return () => clearTimeout(timer)
  }, [])

  // Test harness for CDP/E2E scripts (dev, or ?e2e=1 / localStorage HERMES_BOT_E2E).
  useEffect(() => {
    const e2e =
      import.meta.env.DEV ||
      (typeof window !== 'undefined' &&
        (new URLSearchParams(window.location.search).get('e2e') === '1' ||
          window.localStorage.getItem('HERMES_BOT_E2E') === '1'))
    if (!e2e) return
    Object.assign(window, {
      __hermesBot: {
        store: useBotStore,
        prefs: usePrefsStore,
        hermesAdapter
      }
    })
  }, [])

  const sideChatOpen = useSafeSideChatOpen() && !selectedGroupChat

  return (
    <>
      <div className="relative isolate h-full">
        <AppShell
          asideOpen={infoOpen}
          readingPane={paneDocument ? (
            <ErrorBoundary surface={t('右侧阅读')} resetKey={`${paneDocument.replyId ?? ''}:${paneDocument.path ?? paneDocument.title}`}>
              <Suspense fallback={null}>
                <DocumentCanvasPane
                  key={`${paneDocument.replyId ?? ''}:${paneDocument.path ?? paneDocument.title}`}
                  target={paneDocument}
                  onOpenNestedDoc={setActiveDocument}
                  onClose={() => setActiveDocument(null)}
                />
              </Suspense>
            </ErrorBoundary>
          ) : sideChatOpen ? (
            <ErrorBoundary surface={t('侧边追问')}>
              <Suspense fallback={null}>
                <SideChatPane />
              </Suspense>
            </ErrorBoundary>
          ) : undefined}
          sidebar={collapsed => <Sidebar collapsed={collapsed} connections={connections} quotaAccountIds={quotaAccountIds} />}
          main={
            selectedGroupChat ? (
              <ErrorBoundary surface={t('群聊区')} resetKey={selectedGroupChatKey}>
                <Suspense fallback={null}>
                  <GroupChatArea key={selectedGroupChatKey} target={selectedGroupChat} />
                </Suspense>
              </ErrorBoundary>
            ) : (
              <ErrorBoundary surface={t('对话区')}>
                <ChatArea />
              </ErrorBoundary>
            )
          }
          aside={
            selectedGroupChat ? (
              <ErrorBoundary surface={t('右侧面板')} resetKey={selectedGroupChatKey}>
                <OnDemandDialog open={infoOpen}>
                  <GroupChatInfoPanel key={selectedGroupChatKey} target={selectedGroupChat} />
                </OnDemandDialog>
              </ErrorBoundary>
            ) : !selectedProfileMissing && (
              <ErrorBoundary surface={t('右侧面板')} resetKey={selectedBotId}>
                <OnDemandDialog open={infoOpen}>
                  <InfoPanel />
                </OnDemandDialog>
              </ErrorBoundary>
            )
          }
        />
      </div>
      <OnDemandDialog open={addBotOpen}>
        <AddBotDialog />
      </OnDemandDialog>
      <OnDemandDialog open={paletteOpen}>
        <CommandPalette connections={connections} />
      </OnDemandDialog>
      <OnDemandDialog open={settingsOpen}>
        <SettingsView />
      </OnDemandDialog>
      {modalDocument && (
        <ErrorBoundary surface={t('文档预览')} resetKey={`${modalDocument.path ?? ''}:${modalDocument.title}`}>
          <Suspense fallback={null}>
            <NativeDocumentDialog
              target={modalDocument}
              onFileLinkClick={openModalNestedDoc}
              onClose={() => setActiveDocument(null)}
            />
          </Suspense>
        </ErrorBoundary>
      )}
    </>
  )
}
