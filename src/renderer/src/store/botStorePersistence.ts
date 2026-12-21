import { readHermesSentAttachments } from '@shared/hermesSentAttachments'
import {
  isHermesLegacySystemPrompt,
  parseHermesBotRelayPrefix,
  sameBotAuthor,
  sanitizeHermesRelayPreview,
  stripHermesInterfaceNote,
  visibleHermesReplyText
} from '@shared/hermesChatVisibility'
import type { PersistStorage } from 'zustand/middleware'
import { shallow } from 'zustand/shallow'
import { legacyHermesShape } from '@/components/ui/matchHermesCharacter'
import { deriveBotLastMessageMeta } from '@/lib/selectors'
import { isUnsentPrompt, sanitizePersisted, unassignedFailureScope } from './delivery'
import { hermesConversationScope } from './prefsStore'
import { createWorkspacePersistence } from './workspacePersistence'
import type { HermesSchedulerRuntime } from './hermesSendScheduler'
import { infoPanelWidth, type HermesBotState } from './botStoreTypes'

let sourceAccounts: HermesBotState['accounts'] | undefined
let persistedAccounts: HermesBotState['accounts'] = {}
let prevSliceState: Partial<HermesBotState> | undefined
let prevSliceOutput: WorkspaceSnapshot | undefined

const PERSISTED_KEYS = [
  'groups', 'bots', 'accounts', 'messages', 'inactiveFailedMessages', 'inactiveInterrupted',
  'hermesReplies', 'replyingTo', 'selectedBotId', 'collapsedGroups', 'infoPanelOpen', 'infoPanelWidth',
  'readingPaneWidth', 'sidebarCollapsed', 'sidebarWidth'
] as const

export type WorkspaceSnapshot = {
  groups: HermesBotState['groups']
  bots: HermesBotState['bots']
  accounts: HermesBotState['accounts']
  messages: HermesBotState['messages']
  inactiveFailedMessages: HermesBotState['inactiveFailedMessages']
  inactiveInterrupted: HermesBotState['inactiveInterrupted']
  replyingTo: HermesBotState['replyingTo']
  hermesReplies: HermesBotState['hermesReplies']
  selectedBotId: HermesBotState['selectedBotId']
  collapsedGroups: HermesBotState['collapsedGroups']
  infoPanelOpen: HermesBotState['infoPanelOpen']
  infoPanelWidth: HermesBotState['infoPanelWidth']
  readingPaneWidth: HermesBotState['readingPaneWidth']
  sidebarCollapsed: HermesBotState['sidebarCollapsed']
  sidebarWidth: HermesBotState['sidebarWidth']
}

export type WorkspaceOutbox = Pick<HermesSchedulerRuntime, 'hermesOutbox' | 'orderQueuedRows' | 'sendQueues'>

// Only the active transcript is persisted for each bot. Project hidden local sends into
// its other sessions' recovery rows without changing the running queue. Outbox delivery
// can change even when none of the memoized workspace slices have changed.
export function partializeWorkspace(state: HermesBotState, rt?: WorkspaceOutbox): WorkspaceSnapshot {
  const snapshot = workspaceSlices(state)
  if (!rt?.hermesOutbox.size) return snapshot
  const hidden: WorkspaceSnapshot['inactiveFailedMessages'] = {}
  for (const send of rt.hermesOutbox.values()) {
    const { bot, message } = send
    if (send.cancelled || !send.accountIsCurrent() ||
        message.delivery === 'failed' || !isUnsentPrompt(message)) continue
    const current = state.bots.find(entry => entry.id === bot.id)
    if (!current || current.activeAccountId !== bot.activeAccountId || (bot.activeSessionId
      ? current.activeSessionId === bot.activeSessionId || state.deletedHermesSessions.get(bot.activeAccountId)?.has(bot.activeSessionId)
      : state.messages[bot.id]?.some(row => row.id === message.id))) continue
    const scope = bot.activeSessionId ? hermesConversationScope(bot) : unassignedFailureScope(bot.id, bot.activeAccountId)
    // Finalization can archive an unconfirmed send before it leaves the outbox.
    if (snapshot.inactiveFailedMessages[scope]?.some(row => row.id === message.id)) continue
    const rows = hidden[scope] ??= []
    rows.push(message)
  }
  const scopes = Object.keys(hidden)
  if (!scopes.length) return snapshot
  for (const scope of scopes) {
    const rows = hidden[scope]!
    // A promoted prompt can start before items that entered the outbox earlier.
    rows.sort((a, b) => Number(a.delivery === 'queued') - Number(b.delivery === 'queued'))
    hidden[scope] = rt.orderQueuedRows(rows, rt.sendQueues.get(rows[0]!.accountId))
  }
  const interrupted = sanitizePersisted({ messages: hidden }).messages
  const archived = { ...snapshot.inactiveFailedMessages }
  const previous = lastWorkspace?.inactiveFailedMessages
  for (const scope of scopes) {
    const rows = [...(archived[scope] ?? []), ...interrupted[scope]!]
    const prior = previous?.[scope]
    archived[scope] = prior && prior.length === rows.length && prior.every((row, i) => shallow(row, rows[i]))
      ? prior : rows
  }
  return { ...snapshot, inactiveFailedMessages: previous && shallow(previous, archived) ? previous : archived }
}

function workspaceSlices(state: HermesBotState): WorkspaceSnapshot {
  if (prevSliceState && prevSliceOutput && PERSISTED_KEYS.every((k) => prevSliceState![k] === state[k])) {
    return prevSliceOutput
  }
  if (sourceAccounts !== state.accounts) {
    sourceAccounts = state.accounts
    const accounts = Object.fromEntries(Object.entries(state.accounts).map(([id, account]) => {
      const { pending: _pending, connectionGate: _gate, ...saved } = account
      const previous = persistedAccounts[id]
      return [id, previous && shallow(previous, saved) ? previous : saved]
    }))
    if (!shallow(persistedAccounts, accounts)) persistedAccounts = accounts
  }
  const output: WorkspaceSnapshot = {
    groups: state.groups,
    bots: state.bots,
    accounts: persistedAccounts,
    messages: state.messages,
    inactiveFailedMessages: state.inactiveFailedMessages,
    inactiveInterrupted: state.inactiveInterrupted,
    hermesReplies: state.hermesReplies,
    replyingTo: state.replyingTo,
    selectedBotId: state.selectedBotId,
    collapsedGroups: state.collapsedGroups,
    infoPanelOpen: state.infoPanelOpen,
    infoPanelWidth: state.infoPanelWidth,
    readingPaneWidth: state.readingPaneWidth,
    sidebarCollapsed: state.sidebarCollapsed,
    sidebarWidth: state.sidebarWidth
  }
  prevSliceState = state
  prevSliceOutput = output
  return output
}

let lastWorkspace: WorkspaceSnapshot | undefined
let warnedStorage = false
let hydrationLocked = false
let streamingDepth = 0
let deferredStreamingSnapshot: { name: string; version?: number; state: WorkspaceSnapshot } | undefined

export function markWorkspaceHydrationFailed(): void {
  hydrationLocked = true
  deferredStreamingSnapshot = undefined
}

export function clearWorkspaceHydrationFailed(): void {
  hydrationLocked = false
}

export function isWorkspaceHydrationLocked(): boolean {
  return hydrationLocked
}

export function runStreamingDelta<T>(fn: () => T): T {
  streamingDepth += 1
  try {
    return fn()
  } finally {
    streamingDepth -= 1
  }
}

const workspaceBacking = createWorkspacePersistence<WorkspaceSnapshot>(error => {
  lastWorkspace = undefined
  if (warnedStorage) return
  warnedStorage = true
  console.warn('[hermes-bot] could not save workspace:', error instanceof Error ? error.name : 'error')
}, ['bothub-workspace-v1'], {
  onReadError: () => {
    markWorkspaceHydrationFailed()
  },
  throwOnReadError: true
})

export const workspaceStorage: PersistStorage<WorkspaceSnapshot> = {
  getItem(name) {
    return workspaceBacking.getItem(name)
  },
  setItem(name, value) {
    if (hydrationLocked) return
    if (streamingDepth > 0) {
      if (!lastWorkspace || !shallow(lastWorkspace, value.state)) {
        deferredStreamingSnapshot = { name, version: value.version, state: value.state }
      }
      return
    }
    deferredStreamingSnapshot = undefined
    if (lastWorkspace && shallow(lastWorkspace, value.state)) return
    lastWorkspace = value.state
    workspaceBacking.setItem(name, value)
  },
  removeItem(name) {
    hydrationLocked = false
    deferredStreamingSnapshot = undefined
    lastWorkspace = undefined
    workspaceBacking.removeItem(name)
  }
}

export function commitDeferredWorkspace(): void {
  if (hydrationLocked) return
  const pending = deferredStreamingSnapshot
  if (!pending) return
  deferredStreamingSnapshot = undefined
  if (lastWorkspace && shallow(lastWorkspace, pending.state)) return
  lastWorkspace = pending.state
  workspaceBacking.setItem(pending.name, { state: pending.state, version: pending.version })
}

export function flushWorkspacePersistence(): void {
  if (hydrationLocked) return
  commitDeferredWorkspace()
  workspaceBacking.flush()
}

if (typeof window !== 'undefined') {
  window.addEventListener?.('beforeunload', flushWorkspacePersistence)
  window.addEventListener?.('pagehide', flushWorkspacePersistence)
}
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', flushWorkspacePersistence)

export function setLastWorkspace(snapshot: WorkspaceSnapshot) {
  deferredStreamingSnapshot = undefined
  lastWorkspace = snapshot
}

export function mergePersistedWorkspace(persisted: unknown, current: HermesBotState): HermesBotState {
  const restored = { ...current, ...sanitizePersisted((persisted ?? {}) as Partial<HermesBotState>) }
  const messages = { ...restored.messages }
  const hermesReplies = { ...restored.hermesReplies }
  const bots = restored.bots.map(saved => {
    try {
      if (saved.platformId !== 'hermes') return saved
      const bot = saved.hermesFace && !saved.avatarShape
        ? { ...saved, avatarShape: legacyHermesShape(saved.hermesFace) } : saved
      const scope = hermesConversationScope(bot)
      const reply = hermesReplies[scope]
      if (messages[bot.id]) messages[bot.id] = messages[bot.id]!.flatMap(message => {
        if (!message.text) return [message]
        if (message.role === 'user' && message.id.startsWith('hermes_') && !message.botAuthor && isHermesLegacySystemPrompt(message.text)) return []
        const stripped = message.role === 'bot' ? visibleHermesReplyText(message.text) : stripHermesInterfaceNote(message.text)
        const relay =
          message.role === 'user' && message.id.startsWith('hermes_') && !isHermesLegacySystemPrompt(stripped)
            ? parseHermesBotRelayPrefix(stripped)
            : undefined
        const botAuthor = relay?.author
        const bodyText = relay ? relay.body : stripped
        if (message.role === 'user' && message.id.startsWith('hermes_')) {
          const upload = readHermesSentAttachments(bodyText)
          if (upload) {
            const savedMedia = message.media ?? []
            return [{
              ...message,
              text: upload.text,
              media: [...savedMedia, ...upload.media.filter(part => !savedMedia.some(p => p.path === part.path))],
              ...(botAuthor && !message.botAuthor ? { botAuthor } : {})
            }]
          }
        }
        const text = bodyText
        if (text === message.text && (!botAuthor || message.botAuthor)) return [message]
        if (!text && !message.media?.length && !message.attachments?.length) {
          if (reply?.id === message.id || reply?.historyId === message.id) delete hermesReplies[scope]
          if (!message.tools?.length) return []
        }
        return [{ ...message, text, ...(botAuthor && !message.botAuthor ? { botAuthor } : {}) }]
      })
      const preview = bot.hermesPreview
      if (!preview?.text) return bot
      const cleaned = sanitizeHermesRelayPreview(preview.text)
      const nextAuthor = preview.botAuthor ?? cleaned.botAuthor
      const nextText = cleaned.text
      const nextCreatedAt = nextText ? preview.createdAt : 0
      if (
        nextText === preview.text &&
        nextCreatedAt === preview.createdAt &&
        sameBotAuthor(preview.botAuthor, nextAuthor)
      ) {
        return bot
      }
      return {
        ...bot,
        hermesPreview: {
          sessionId: preview.sessionId,
          text: nextText,
          createdAt: nextCreatedAt,
          ...(nextAuthor ? { botAuthor: nextAuthor } : {})
        }
      }
    } catch (error) {
      console.error('[hermes-bot] failed to normalize persisted bot during hydration:', saved?.id, error)
      return saved
    }
  })
  const botLastMessageMeta = Object.fromEntries(
    Object.entries(messages).map(([id, list]) => {
      try {
        return [id, deriveBotLastMessageMeta(list)]
      } catch (error) {
        console.error('[hermes-bot] failed to derive persisted message metadata:', id, error)
        return [id, { count: list?.length ?? 0 }]
      }
    })
  )
  return {
    ...restored,
    infoPanelWidth: infoPanelWidth(restored.infoPanelWidth),
    bots,
    messages,
    botLastMessageMeta,
    hermesReplies
  }
}
