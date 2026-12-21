import { create } from 'zustand'
import { createId } from '@shared/id'
import type {
  HermesGroupChat,
  HermesGroupChatAttachment,
  HermesGroupChatCapabilities,
  HermesGroupChatContext,
  HermesGroupChatDriverStatus,
  HermesGroupChatEvent,
  HermesGroupChatList,
  HermesGroupChatLog,
  HermesGroupChatMemberTarget,
  HermesGroupChatRouting,
  HermesGroupChatSendResult,
  HermesGroupChatState,
  HermesRpcResponse
} from '@shared/ipc'
import { mergeRooms, type RoomSource } from '@/components/sidebar/groupChatDirectory'
import { getBridge } from '@/lib/bridge'
import { localizeText, t } from '@/lib/i18n'
import { isVisibleHermesBot } from '@/lib/selectors'
import type { Bot, BotAccount } from '@/types'
import type { SelectedGroupChat } from './botStoreTypes'
import { hermesLoginVersion, isHermesAuthExpired, onHermesLoginChange } from './hermesLogin'

const MAX_BROADCAST_LRU = 64
const MAX_LOG_CATCHUP_PAGES = 20
const CAPABILITY_ERROR_BACKOFF_MS = 30_000
const CAPABILITY_UNSUPPORTED_BACKOFF_MS = 120_000

export interface GroupChatBotStoreBridge {
  getBots: () => Bot[]
  getAccounts: () => Record<string, BotAccount>
  getSelectedGroupChat: () => SelectedGroupChat | null
  selectGroupChat: (target: SelectedGroupChat | null) => void
  rebindGroupChat?: (target: SelectedGroupChat) => void
}

let botStoreBridge: GroupChatBotStoreBridge | undefined

export function registerGroupChatBotStoreBridge(bridge: GroupChatBotStoreBridge): void {
  botStoreBridge = bridge
}

export function groupChatKey(group: string, profile: string, roomId: string): string {
  return JSON.stringify([group, profile, roomId])
}

export function groupChatCapabilityKey(accountId: string, profile: string | undefined, loginVersion: number): string {
  return JSON.stringify([accountId, profile ?? '', loginVersion])
}

export interface GroupChatDirectoryEntry {
  source: RoomSource
  rooms: HermesGroupChat[]
  loading: boolean
  loaded: boolean
  issue?: 'failed' | 'unsupported'
  classicUnread?: boolean
  /** Internal-only: profiles skipped during partial read so cached rooms stay intact (not for sidebar red banners). */
  unreadProfiles: string[]
}

export interface GroupChatRoomSnapshot {
  state?: HermesGroupChatState
  events: HermesGroupChatEvent[]
  cursor: number
  hasMore: boolean
  epoch?: number
  loading: boolean
  refreshing: boolean
  error?: string
  capabilities?: HermesGroupChatCapabilities
  lastSyncedAt?: number
}

export interface GroupDraftAttachment {
  id: string
  name: string
  mime: string
  size: number
  status: 'uploading' | 'ready' | 'error'
  attachment?: HermesGroupChatAttachment
  error?: string
}

export interface GroupReplyTarget {
  eventId?: string
  threadId?: string
  author: string
  handle?: string
  autoMention?: boolean
  preview: string
}

// Memory only. File data is never retained here, just upload state and gateway references.
export interface GroupChatDraft {
  text: string
  replyTo?: GroupReplyTarget
  attachments: GroupDraftAttachment[]
  error?: string
}

export interface GroupChatPendingSend {
  draft?: GroupChatDraft
  eventId: string
  /** Server-side canonical event_id (`user:<sha256(eventId)>`) for real-gateway log matching. */
  serverEventId?: string
  text: string
  threadId?: string
  attachments?: HermesGroupChatAttachment[]
  status: 'sending' | 'uncertain'
  error?: string
}

async function computeUserServerEventId(clientEventId: string): Promise<string | undefined> {
  const subtle = globalThis.crypto?.subtle
  if (!subtle || typeof TextEncoder === 'undefined') return undefined
  try {
    const bytes = new TextEncoder().encode(clientEventId)
    const digest = await subtle.digest('SHA-256', bytes)
    const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
    return `user:${hex}`
  } catch {
    return undefined
  }
}

// Capture the original value of each field when editing starts. Routing and
// its lead are a single setting, so changes to either must be resolved together.
type GroupRoute = Pick<HermesGroupChatContext, 'routing' | 'leadMemberId'>
type Edit<T> = { base: T; value: T }
export interface GroupContextDraft {
  purpose?: Edit<string>
  notes?: Edit<string>
  route?: Edit<GroupRoute>
}

function sameRoute(a: GroupRoute, b: GroupRoute) {
  return (a.routing ?? 'everyone') === (b.routing ?? 'everyone') &&
    (a.routing !== 'lead' || a.leadMemberId === b.leadMemberId)
}

function missingGroupLead(room: HermesGroupChat, route: GroupRoute) {
  return route.routing === 'lead' && !room.members.some(member => member.id === route.leadMemberId)
}

function sameContext(a: HermesGroupChatState['context'], b: HermesGroupChatState['context']) {
  return (a?.purpose ?? '') === (b?.purpose ?? '') &&
    (a?.notes ?? '') === (b?.notes ?? '') &&
    sameRoute(a ?? {}, b ?? {})
}

export function resolveGroupContext(context: HermesGroupChatState['context'], draft: GroupContextDraft) {
  const current = context ?? { purpose: '', notes: '' }
  const conflicts: (keyof GroupContextDraft)[] = []
  for (const field of ['purpose', 'notes'] as const) {
    const edit = draft[field]
    if (edit && edit.base !== current[field] && edit.value !== current[field]) conflicts.push(field)
  }
  if (draft.route && !sameRoute(draft.route.base, current) && !sameRoute(draft.route.value, current)) {
    conflicts.push('route')
  }
  const route = draft.route?.value ?? current
  const value: HermesGroupChatContext = {
    purpose: draft.purpose?.value ?? current.purpose,
    notes: draft.notes?.value ?? current.notes,
    routing: route.routing ?? 'everyone',
    ...(route.routing === 'lead' ? { leadMemberId: route.leadMemberId } : {})
  }
  return { current, value, conflicts }
}

export interface GroupChatLiveSummary {
  working: boolean
  needsAttention: boolean
  failed: boolean
  activeMembers: number
}

export type GroupChatSendOutcome =
  | { ok: true; clientEventId: string; driverStarted?: boolean; event?: HermesGroupChatEvent }
  | { ok: false; admitted: false; message: string }
  | { ok: false; uncertain: true; eventId: string; message: string }
  | { ok: false; stale: true; message: string }

export type GroupChatActionResult<T = unknown> =
  | { ok: true; data: T }
  | { ok: false; message: string; stale?: boolean; code?: string; status?: number }

export function deriveGroupChatLiveSummary(driverStatus?: HermesGroupChatDriverStatus): GroupChatLiveSummary {
  const activities = driverStatus?.memberActivity ?? []
  const pendingActions = driverStatus?.pendingActions ?? []
  const activeMembers = activities.filter((item) => item.status === 'working' || item.status === 'queued').length
  const working =
    Boolean(driverStatus?.working) ||
    activeMembers > 0 ||
    (driverStatus?.counts?.working ?? 0) > 0 ||
    (driverStatus?.counts?.queued ?? 0) > 0
  const needsAttention =
    Boolean(driverStatus?.blocked) ||
    activities.some((item) => item.status === 'blocked') ||
    pendingActions.some((item) => item.kind === 'approval') ||
    (driverStatus?.counts?.blocked ?? 0) > 0
  const failed =
    activities.some((item) => item.status === 'failed') ||
    pendingActions.some((item) => item.kind === 'retry') ||
    (driverStatus?.counts?.failed ?? 0) > 0
  return { working, needsAttention, failed, activeMembers }
}

interface RoomOwnership {
  group: string
  accountId: string
  loginVersion: number
  profile: string
  roomId: string
}

interface QueuedRoomRefresh {
  target: SelectedGroupChat
  forceReset: boolean
  silent: boolean
  waiters: Array<() => void>
}

interface RoomQueueSlot {
  inFlight: Promise<void>
  queued?: QueuedRoomRefresh
  queuedLoadMore?: {
    target: SelectedGroupChat
    waiters: Array<() => void>
  }
}

interface DirectoryQueueSlot {
  writeVersion: number
  inFlight: Promise<void>
  queued?: {
    silent: boolean
    waiters: Array<() => void>
  }
}

export interface HermesGroupChatsState {
  directories: Record<string, GroupChatDirectoryEntry>
  roomsByKey: Record<string, GroupChatRoomSnapshot>
  liveByKey: Record<string, GroupChatLiveSummary>
  pendingSends: Record<string, GroupChatPendingSend>
  draftsByKey: Record<string, GroupChatDraft>
  editDraft: (target: SelectedGroupChat, change: (draft: GroupChatDraft) => GroupChatDraft) => void
  sendDraft: (target: SelectedGroupChat, retryEventId?: string) => Promise<void>
  confirmedPendingByKey: Record<string, { eventId: string; text: string }>
  capabilitiesByKey: Record<string, HermesGroupChatCapabilities>

  syncSources: (sources: RoomSource[]) => void
  refreshDirectory: (group?: string, opts?: { silent?: boolean }) => Promise<void>
  refreshCapabilities: (accountId: string, profile?: string, force?: boolean) => Promise<HermesGroupChatCapabilities | undefined>
  refreshRoom: (target: SelectedGroupChat, opts?: { forceReset?: boolean; silent?: boolean }) => Promise<void>
  loadMoreRoomEvents: (target: SelectedGroupChat) => Promise<void>
  sendMessage: (
    target: SelectedGroupChat,
    input: {
      text: string
      threadId?: string
      attachments?: HermesGroupChatAttachment[]
      retryEventId?: string
    }
  ) => Promise<GroupChatSendOutcome>
  clearPendingSend: (key: string) => void
  consumeConfirmedPending: (key: string, eventId?: string) => void
  handleGroupsChangedEvent: (accountId: string, roomIds?: string[], broadcastId?: string, accountIds?: string[]) => void

  stopRoom: (target: SelectedGroupChat, cancelId?: string) => Promise<GroupChatActionResult<{ cancelled: number }>>
  continueRoom: (
    target: SelectedGroupChat,
    discussionEventId: string
  ) => Promise<GroupChatActionResult<{ continued: boolean; event?: HermesGroupChatEvent }>>
  retryTask: (
    target: SelectedGroupChat,
    input: { taskId: string; memberId: string; executionGeneration: number }
  ) => Promise<GroupChatActionResult<{ retried: boolean; task?: unknown }>>
  approveAction: (
    target: SelectedGroupChat,
    input: {
      memberId: string
      taskId: string
      executionGeneration: number
      requestId: string
      choice: 'once' | 'deny'
    }
  ) => Promise<GroupChatActionResult<{ approved: boolean; result?: unknown }>>
  createRoom: (input: {
    group: string
    accountId: string
    loginVersion?: number
    profile?: string
    roomId?: string
    name: string
    members: Array<{ memberId: string; profile: string; handle: string; displayName?: string; target?: HermesGroupChatMemberTarget }>
  }) => Promise<GroupChatActionResult<{ room: HermesGroupChat }>>
  renameRoom: (
    target: SelectedGroupChat,
    name: string,
    eventId?: string
  ) => Promise<GroupChatActionResult<{ room: HermesGroupChat }>>
  updateMembers: (
    target: SelectedGroupChat,
    input: {
      expectedRevision: number
      members: Array<{
        memberId: string
        profile?: string
        handle: string
        displayName?: string
        target?: HermesGroupChatMemberTarget
      }>
      eventId?: string
    }
  ) => Promise<GroupChatActionResult<{ room: HermesGroupChat }>>
  updateContext: (
    target: SelectedGroupChat,
    input: {
      purpose: string
      notes: string
      routing?: HermesGroupChatRouting
      leadMemberId?: string
      eventId?: string
    }
  ) => Promise<GroupChatActionResult<{ context: HermesGroupChatContext }>>
  disbandRoom: (
    target: SelectedGroupChat,
    cancelId?: string
  ) => Promise<GroupChatActionResult<{ disbanded: true; roomId: string; disbandedAt: number }>>
  reset: () => void
}

function isDeniedError(error: unknown, accountId: string): boolean {
  const failure = error as { status?: number; code?: string } | undefined
  // A failed credential refresh precedes same-binding recovery. An actual permission
  // denial still retires the room, including any pending sends.
  if (failure?.status === 403 || failure?.code === 'permission_denied') return true
  return failure?.status === 401 && failure.code !== 'auth-expired' && !isHermesAuthExpired(accountId)
}

function isUnsupportedError(error: unknown): boolean {
  const failure = error as { status?: number; code?: string } | undefined
  return failure?.status === 501 || failure?.code === 'group-chats-unsupported'
}

function isNotFoundError(error: unknown): boolean {
  const failure = error as { status?: number; code?: string } | undefined
  return failure?.status === 404 || failure?.code === 'room_not_found'
}

function failureMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message) return localizeText(error.message)
  const obj = error as { message?: unknown } | undefined
  if (typeof obj?.message === 'string' && obj.message.trim()) return localizeText(obj.message)
  return t(fallback)
}

function isClassicTarget(target: Pick<SelectedGroupChat, 'roomId' | 'classic'>): boolean {
  return target.classic === true || target.roomId.startsWith('classic/')
}

function matchesRoom(room: HermesGroupChat, target: Pick<SelectedGroupChat, 'profile' | 'roomId' | 'classic'>): boolean {
  if (room.profile !== target.profile || room.roomId !== target.roomId) return false
  const roomIsClassic = room.recentMessages !== undefined
  return target.classic !== undefined ? roomIsClassic === target.classic : true
}

export function groupChatDisplayRoom(state: HermesGroupChatsState, target: SelectedGroupChat) {
  if (!isClassicTarget(target)) {
    const key = groupChatKey(target.group, target.profile, target.roomId)
    const room = state.roomsByKey[key]?.state?.room
    if (room) return room
  }
  return state.directories[target.group]?.rooms.find(item => matchesRoom(item, target))
}

function normalizeLogEvents(page: HermesGroupChatLog): HermesGroupChatEvent[] {
  if (Array.isArray(page.events)) return page.events
  return (page.messages ?? []).map((msg) => ({
    seq: msg.seq,
    kind: msg.memberId ? 'message.member' : 'message.user',
    author: msg.author,
    actorKind: msg.memberId ? 'member' : 'user',
    ...(msg.memberId ? { memberId: msg.memberId } : {}),
    text: msg.text,
    ...(msg.createdAt !== undefined ? { createdAt: msg.createdAt } : {})
  }))
}

function maxEventSeq(events: readonly HermesGroupChatEvent[]): number {
  let max = 0
  for (const ev of events) {
    if (ev.seq > max) max = ev.seq
  }
  return max
}

function mergeEventsBySeq(
  base: readonly HermesGroupChatEvent[],
  incoming: readonly HermesGroupChatEvent[]
): HermesGroupChatEvent[] {
  const bySeq = new Map<number, HermesGroupChatEvent>()
  for (const ev of base) bySeq.set(ev.seq, ev)
  for (const ev of incoming) bySeq.set(ev.seq, ev)
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq)
}

function findConfirmedPendingEvent(
  pending: GroupChatPendingSend | undefined,
  events: readonly HermesGroupChatEvent[]
): HermesGroupChatEvent | undefined {
  if (!pending) return undefined
  return events.find(
    (ev) =>
      ev.eventId === pending.eventId ||
      (pending.serverEventId !== undefined && ev.eventId === pending.serverEventId) ||
      (!pending.threadId && ev.kind === 'message.user' && ev.threadId === pending.eventId)
  )
}

function reconcileConfirmedPending(
  state: Pick<HermesGroupChatsState, 'pendingSends' | 'confirmedPendingByKey' | 'draftsByKey'>,
  key: string,
  events: readonly HermesGroupChatEvent[]
): Pick<HermesGroupChatsState, 'pendingSends' | 'confirmedPendingByKey' | 'draftsByKey'> {
  const pending = state.pendingSends[key]
  if (!pending || pending.status !== 'uncertain' || !findConfirmedPendingEvent(pending, events)) {
    return {
      draftsByKey: state.draftsByKey,
      pendingSends: state.pendingSends,
      confirmedPendingByKey: state.confirmedPendingByKey
    }
  }
  return {
    draftsByKey: pending.draft && state.draftsByKey[key] === pending.draft
      ? omitKeys(state.draftsByKey, new Set([key]))
      : state.draftsByKey,
    pendingSends: omitKeys(state.pendingSends, new Set([key])),
    confirmedPendingByKey: {
      ...state.confirmedPendingByKey,
      [key]: { eventId: pending.eventId, text: pending.text }
    }
  }
}

function hasSequenceGap(baseCursor: number, incoming: readonly HermesGroupChatEvent[]): boolean {
  if (baseCursor <= 0 || !incoming.length) return false
  const fresh = incoming.filter((ev) => ev.seq > baseCursor).sort((a, b) => a.seq - b.seq)
  if (!fresh.length) return false
  let expected = baseCursor + 1
  for (const ev of fresh) {
    if (ev.seq !== expected) return true
    expected += 1
  }
  return false
}

function parseCapabilityAccountId(capKey: string): string | undefined {
  try {
    const parsed = JSON.parse(capKey)
    return Array.isArray(parsed) && typeof parsed[0] === 'string' ? parsed[0] : undefined
  } catch {
    return undefined
  }
}

function omitKeys<T>(record: Record<string, T>, drop: ReadonlySet<string>): Record<string, T> {
  if (!drop.size) return record
  let changed = false
  const next: Record<string, T> = {}
  for (const [k, v] of Object.entries(record)) {
    if (drop.has(k)) {
      changed = true
      continue
    }
    next[k] = v
  }
  return changed ? next : record
}

const roomOwnership = new Map<string, RoomOwnership>()
const roomGenerations = new Map<string, number>()
const roomQueues = new Map<string, RoomQueueSlot>()
const directoryQueues = new Map<string, DirectoryQueueSlot>()
const capabilityInFlight = new Map<string, Promise<HermesGroupChatCapabilities | undefined>>()
const capabilityRetryAfter = new Map<string, number>()
const seenBroadcastIdsByScope = new Map<string, Set<string>>()
const broadcastScopeTags = new Map<string, Set<string>>()
let nextGeneration = 0

function bumpRoomGeneration(key: string): number {
  const gen = ++nextGeneration
  roomGenerations.set(key, gen)
  return gen
}

function currentRoomGeneration(key: string): number {
  return roomGenerations.get(key) ?? 0
}

function recordBroadcastId(scope: string, tags: Iterable<string>, broadcastId?: string): boolean {
  let tagSet = broadcastScopeTags.get(scope)
  if (!tagSet) {
    tagSet = new Set<string>([scope])
    broadcastScopeTags.set(scope, tagSet)
  }
  for (const tag of tags) {
    if (tag) tagSet.add(tag)
  }
  if (!broadcastId) return true
  let seen = seenBroadcastIdsByScope.get(scope)
  if (!seen) {
    seen = new Set<string>()
    seenBroadcastIdsByScope.set(scope, seen)
  }
  if (seen.has(broadcastId)) {
    seen.delete(broadcastId)
    seen.add(broadcastId)
    return false
  }
  seen.add(broadcastId)
  while (seen.size > MAX_BROADCAST_LRU) {
    const oldest = seen.values().next().value
    if (oldest === undefined) break
    seen.delete(oldest)
  }
  return true
}

function clearBroadcastIdsFor(shouldDrop: (tag: string) => boolean): void {
  for (const [scope, tags] of [...broadcastScopeTags.entries()]) {
    let hit = shouldDrop(scope)
    if (!hit) {
      for (const tag of tags) {
        if (shouldDrop(tag)) {
          hit = true
          break
        }
      }
    }
    if (hit) {
      seenBroadcastIdsByScope.delete(scope)
      broadcastScopeTags.delete(scope)
    }
  }
}

function wakeRoomSlotWaiters(slot: RoomQueueSlot | undefined): void {
  if (!slot) return
  if (slot.queued) {
    const waiters = slot.queued.waiters
    slot.queued = undefined
    for (const wake of waiters) wake()
  }
  if (slot.queuedLoadMore) {
    const waiters = slot.queuedLoadMore.waiters
    slot.queuedLoadMore = undefined
    for (const wake of waiters) wake()
  }
}

function canRebindRepresentative(accountId: string, loginVersion: number, source: RoomSource): boolean {
  return accountId !== source.accountId &&
    hermesLoginVersion(accountId) === loginVersion &&
    hermesLoginVersion(source.accountId) === source.version
}

function cachedCapabilitiesFor(
  capabilitiesByKey: Record<string, HermesGroupChatCapabilities>,
  accountId: string,
  profile: string,
  loginVersion: number
): HermesGroupChatCapabilities | undefined {
  // Omitting profile asks about the representative's own profile, not every room.
  return capabilitiesByKey[groupChatCapabilityKey(accountId, profile, loginVersion)]
}

// Older gateways without a capability response allow plain text. A stale
// room binding must disable actions instead of using that compatibility path.
const unavailableRoom: HermesGroupChatCapabilities = {
  driver: false, persistentProcess: false, methods: [], features: [], seatableProfiles: []
}

export function roomCapabilities(state: HermesGroupChatsState, key: string, target: SelectedGroupChat) {
  const { accountId, profile, loginVersion, group } = target
  const source = state.directories[group]?.source
  if (hermesLoginVersion(accountId) !== loginVersion ||
      (source && (source.accountId !== accountId || source.version !== loginVersion))) return unavailableRoom
  const owner = roomOwnership.get(key)
  const sameOwner = !owner || (owner.accountId === accountId && owner.loginVersion === loginVersion && owner.profile === profile)
  if (!sameOwner) return unavailableRoom
  return cachedCapabilitiesFor(state.capabilitiesByKey, accountId, profile, loginVersion) ??
    state.roomsByKey[key]?.capabilities
}

// Store updates can retire an action before React replaces its click handler.
export function canUseRoomMethod(target: SelectedGroupChat, method: string): boolean {
  const state = useHermesGroupChats.getState()
  const key = groupChatKey(target.group, target.profile, target.roomId)
  const room = state.roomsByKey[key]?.state?.room
  return !isClassicTarget(target) && room?.recentMessages === undefined && room?.disbandedAt === undefined &&
    Boolean(roomCapabilities(state, key, target)?.methods?.includes(method))
}

function isRoomUnavailableInDirectory(
  entry: GroupChatDirectoryEntry,
  target: Pick<SelectedGroupChat, 'profile' | 'roomId' | 'classic'>
): boolean {
  if (!entry.loaded || entry.issue) return false
  if (isClassicTarget(target)) {
    if (entry.classicUnread) return false
  } else if (entry.unreadProfiles.includes(target.profile)) {
    return false
  }
  const found = entry.rooms.find((room) => matchesRoom(room, target))
  return !found || found.disbandedAt !== undefined
}

export const useHermesGroupChats = create<HermesGroupChatsState>((set, get) => {
  const dropRoomKeys = (keys: Iterable<string>) => {
    const dropSet = new Set(keys)
    if (!dropSet.size) return
    for (const key of dropSet) {
      bumpRoomGeneration(key)
      roomOwnership.delete(key)
      wakeRoomSlotWaiters(roomQueues.get(key))
      roomQueues.delete(key)
    }
    set((state) => {
      const roomsByKey = omitKeys(state.roomsByKey, dropSet)
      const liveByKey = omitKeys(state.liveByKey, dropSet)
      const draftsByKey = omitKeys(state.draftsByKey, dropSet)
      const pendingSends = omitKeys(state.pendingSends, dropSet)
      const confirmedPendingByKey = omitKeys(state.confirmedPendingByKey, dropSet)
      if (
        roomsByKey === state.roomsByKey &&
        liveByKey === state.liveByKey &&
        draftsByKey === state.draftsByKey &&
        pendingSends === state.pendingSends &&
        confirmedPendingByKey === state.confirmedPendingByKey
      ) {
        return state
      }
      return { roomsByKey, liveByKey, draftsByKey, pendingSends, confirmedPendingByKey }
    })
  }

  const keysForGroup = (group: string): string[] => {
    const out = new Set<string>()
    for (const [key, meta] of roomOwnership) {
      if (meta.group === group) out.add(key)
    }
    const state = get()
    const matchKey = (key: string) => {
      try {
        const parsed = JSON.parse(key)
        return Array.isArray(parsed) && parsed[0] === group
      } catch {
        return false
      }
    }
    for (const key of Object.keys(state.roomsByKey)) if (matchKey(key)) out.add(key)
    for (const key of Object.keys(state.liveByKey)) if (matchKey(key)) out.add(key)
    for (const key of Object.keys(state.draftsByKey)) if (matchKey(key)) out.add(key)
    for (const key of Object.keys(state.pendingSends)) if (matchKey(key)) out.add(key)
    return [...out]
  }

  const clearSelectionIf = (predicate: (selected: SelectedGroupChat) => boolean) => {
    const selected = botStoreBridge?.getSelectedGroupChat()
    if (selected && predicate(selected)) {
      botStoreBridge?.selectGroupChat(null)
    }
  }

  const hasBoundGatewayAccount = (group: string): boolean => {
    if (!botStoreBridge) return false
    const bots = botStoreBridge.getBots()
    const accounts = botStoreBridge.getAccounts()
    return bots.some((bot) =>
      isVisibleHermesBot(bot, accounts) &&
      bot.hermesFace?.group === group &&
      bot.accountIds.some((accId) => {
        const acc = accounts[accId]
        return acc?.platformId === 'hermes' && !acc.gatewaySignedOut
      })
    )
  }

  const isDirectoryEntryCurrent = (group: string, source: RoomSource): boolean => {
    const entry = get().directories[group]
    return Boolean(
      entry &&
        entry.source.accountId === source.accountId &&
        entry.source.version === source.version &&
        hermesLoginVersion(source.accountId) === source.version
    )
  }

  const executeDirectoryRead = async (group: string, silent: boolean, slot: DirectoryQueueSlot): Promise<void> => {
    const version = slot.writeVersion
    const initial = get().directories[group]
    if (!initial || initial.issue === 'unsupported') return
    const { source } = initial
    if (hermesLoginVersion(source.accountId) !== source.version) return

    if (!silent || !initial.loaded) {
      set((state) => {
        const current = state.directories[group]
        if (!current || current.source.accountId !== source.accountId || current.source.version !== source.version) {
          return state
        }
        return {
          directories: {
            ...state.directories,
            [group]: { ...current, loading: true }
          }
        }
      })
    }

    const rpc = getBridge()?.hermes?.rpc
    if (!rpc) {
      if (!isDirectoryEntryCurrent(group, source)) return
      set((state) => {
        const current = state.directories[group]
        if (!current || current.source.accountId !== source.accountId || current.source.version !== source.version) {
          return state
        }
        return {
          directories: {
            ...state.directories,
            [group]: { ...current, loading: false, issue: 'failed' }
          }
        }
      })
      return
    }

    let nextRooms = initial.rooms
    let nextIssue: GroupChatDirectoryEntry['issue']
    let nextUnreadProfiles: string[] = []
    let nextClassicUnread: boolean | undefined
    let nextLoaded = initial.loaded
    let shouldClearRooms = false

    try {
      const result = await rpc({ accountId: source.accountId, op: 'listGroupChats' })
      if (!result?.ok) throw result
      const page = result.data as HermesGroupChatList
      const latestRooms = get().directories[group]?.rooms ?? initial.rooms
      const merged = mergeRooms(latestRooms, {
        rooms: (page.rooms ?? []).filter((room) => room.disbandedAt === undefined),
        unreadProfiles: page.unreadProfiles ?? [],
        ...(page.classicUnread ? { classicUnread: true } : {})
      })
      nextRooms = merged
      nextUnreadProfiles = page.unreadProfiles ?? []
      nextClassicUnread = page.classicUnread
      nextLoaded = true
      nextIssue = undefined
    } catch (error) {
      const unsupported = isUnsupportedError(error)
      const denied = isDeniedError(error, source.accountId)
      if (unsupported || denied) {
        nextRooms = []
        shouldClearRooms = true
      } else {
        nextRooms = get().directories[group]?.rooms ?? initial.rooms
      }
      nextIssue = unsupported ? 'unsupported' : 'failed'
      nextUnreadProfiles = []
      nextClassicUnread = undefined
    }

    // Each successful directory write schedules a fresh read on the same queue.
    // The older list cannot prove deletion of a room created while it was in flight.
    if (directoryQueues.get(group) !== slot || version !== slot.writeVersion || !isDirectoryEntryCurrent(group, source)) return

    const updatedEntry: GroupChatDirectoryEntry = {
      source,
      rooms: nextRooms,
      loading: false,
      loaded: nextLoaded,
      issue: nextIssue,
      classicUnread: nextClassicUnread,
      unreadProfiles: nextUnreadProfiles
    }

    set((state) => {
      const current = state.directories[group]
      if (!current || current.source.accountId !== source.accountId || current.source.version !== source.version) {
        return state
      }
      return {
        directories: {
          ...state.directories,
          [group]: updatedEntry
        }
      }
    })

    if (shouldClearRooms) {
      dropRoomKeys(keysForGroup(group))
      clearSelectionIf((selected) => selected.group === group)
      return
    }

    if (updatedEntry.loaded && !updatedEntry.issue) {
      const staleRoomKeys: string[] = []
      for (const key of keysForGroup(group)) {
        const meta = roomOwnership.get(key)
        if (!meta) continue
        if (isRoomUnavailableInDirectory(updatedEntry, meta)) {
          staleRoomKeys.push(key)
        }
      }
      if (staleRoomKeys.length) dropRoomKeys(staleRoomKeys)
      clearSelectionIf(
        (selected) => selected.group === group && isRoomUnavailableInDirectory(updatedEntry, selected)
      )
    }
  }

  const scheduleDirectoryRefresh = (group: string, silent: boolean): Promise<void> => {
    const entry = get().directories[group]
    if (!entry || entry.issue === 'unsupported') return Promise.resolve()
    const existing = directoryQueues.get(group)
    if (existing) {
      if (!existing.queued) {
        existing.queued = { silent, waiters: [] }
      } else if (!silent) {
        existing.queued.silent = false
      }
      return new Promise<void>((resolve) => {
        existing.queued!.waiters.push(resolve)
      })
    }

    const slot: DirectoryQueueSlot = { inFlight: Promise.resolve(), writeVersion: 0 }
    const run = async (runSilent: boolean): Promise<void> => {
      try {
        await executeDirectoryRead(group, runSilent, slot)
      } finally {
        if (directoryQueues.get(group) === slot) {
          const next = slot.queued
          if (next) {
            slot.queued = undefined
            const followUp = run(next.silent).finally(() => {
              for (const wake of next.waiters) wake()
            })
            slot.inFlight = followUp
          } else {
            directoryQueues.delete(group)
          }
        }
      }
    }
    directoryQueues.set(group, slot)
    slot.inFlight = run(silent)
    return slot.inFlight
  }

  const updateRoomSnapshot = (key: string, updater: (prev: GroupChatRoomSnapshot | undefined) => GroupChatRoomSnapshot) => {
    set((state) => ({
      roomsByKey: {
        ...state.roomsByKey,
        [key]: updater(state.roomsByKey[key])
      }
    }))
  }

  const syncRoomIntoDirectory = (
    group: string,
    room: HermesGroupChat,
    opts?: { committed?: boolean; insertIfMissing?: boolean }
  ) => {
    const slot = directoryQueues.get(group)
    if (slot && opts?.committed) slot.writeVersion++
    set((state) => {
      const entry = state.directories[group]
      if (!entry) return state
      const idx = entry.rooms.findIndex(
        (item) => item.profile === room.profile && item.roomId === room.roomId && item.recentMessages === undefined
      )
      if (idx < 0) {
        if (!opts?.insertIfMissing || room.disbandedAt !== undefined) return state
        const nextRooms = [room, ...entry.rooms].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        return {
          directories: {
            ...state.directories,
            [group]: { ...entry, rooms: nextRooms }
          }
        }
      }
      const nextRooms = entry.rooms.slice()
      if (room.disbandedAt !== undefined) {
        nextRooms.splice(idx, 1)
      } else {
        nextRooms[idx] = { ...nextRooms[idx]!, ...room }
      }
      return {
        directories: {
          ...state.directories,
          [group]: { ...entry, rooms: nextRooms }
        }
      }
    })
  }

  const executeRoomRefresh = async (
    target: SelectedGroupChat,
    opts: { forceReset: boolean; silent: boolean }
  ): Promise<void> => {
    const key = groupChatKey(target.group, target.profile, target.roomId)
    const { accountId, loginVersion, profile, roomId, group } = target
    if (hermesLoginVersion(accountId) !== loginVersion) return
    const dir = get().directories[group]
    if (dir && (dir.source.accountId !== accountId || dir.source.version !== loginVersion)) return

    // Validate the snapshot before rebinding the room key. A later exact
    // capability response always supersedes it, including on a failed log read.
    const previous = roomCapabilities(get(), key, target)
    const capabilities = () => cachedCapabilitiesFor(get().capabilitiesByKey, accountId, profile, loginVersion) ?? previous
    roomOwnership.set(key, { group, accountId, loginVersion, profile, roomId })
    const existing = get().roomsByKey[key]
    let gen = currentRoomGeneration(key)
    let expectedState = existing?.state
    const isCurrent = () => {
      if (hermesLoginVersion(accountId) !== loginVersion || currentRoomGeneration(key) !== gen) return false
      // updateContext replaces state and queues a fresh poll. A prior poll (including
      // any of its log pages) must never put the previous context back.
      if (get().roomsByKey[key]?.state !== expectedState) return false
      const latestDir = get().directories[group]
      return !latestDir || (latestDir.source.accountId === accountId && latestDir.source.version === loginVersion)
    }

    const rpc = getBridge()?.hermes?.rpc
    if (!rpc) {
      updateRoomSnapshot(key, (prev) => ({
        state: prev?.state,
        events: prev?.events ?? [],
        cursor: prev?.cursor ?? 0,
        hasMore: prev?.hasMore ?? false,
        epoch: prev?.epoch,
        loading: false,
        refreshing: false,
        error: t('Hermes 桌面桥接不可用'),
        capabilities: capabilities(),
        lastSyncedAt: prev?.lastSyncedAt
      }))
      return
    }

    updateRoomSnapshot(key, (prev) => ({
      state: prev?.state,
      events: prev?.events ?? [],
      cursor: prev?.cursor ?? 0,
      hasMore: prev?.hasMore ?? false,
      epoch: prev?.epoch,
      loading: !opts.silent && !prev?.state && !(prev?.events.length ?? 0),
      refreshing: true,
      error: opts.silent ? prev?.error : undefined,
      capabilities: capabilities(),
      lastSyncedAt: prev?.lastSyncedAt
    }))

    let stateRes: HermesRpcResponse
    try {
      stateRes = await rpc({
        accountId,
        op: 'getGroupChatState',
        profile,
        roomId
      })
    } catch (error) {
      if (!isCurrent()) return
      updateRoomSnapshot(key, (prev) => ({
        state: prev?.state,
        events: prev?.events ?? [],
        cursor: prev?.cursor ?? 0,
        hasMore: prev?.hasMore ?? false,
        epoch: prev?.epoch,
        loading: false,
        refreshing: false,
        error: failureMessage(error, '群聊状态加载失败'),
        capabilities: capabilities(),
        lastSyncedAt: prev?.lastSyncedAt
      }))
      return
    }
    if (!isCurrent()) return

    if (!stateRes?.ok) {
      if (isDeniedError(stateRes, accountId)) {
        dropRoomKeys([key])
        clearSelectionIf(
          (selected) => groupChatKey(selected.group, selected.profile, selected.roomId) === key
        )
        return
      }
      if (isNotFoundError(stateRes)) {
        dropRoomKeys([key])
        clearSelectionIf(
          (selected) => groupChatKey(selected.group, selected.profile, selected.roomId) === key
        )
        void get().refreshDirectory(group, { silent: true })
        return
      }
      updateRoomSnapshot(key, (prev) => ({
        state: prev?.state,
        events: prev?.events ?? [],
        cursor: prev?.cursor ?? 0,
        hasMore: prev?.hasMore ?? false,
        epoch: prev?.epoch,
        loading: false,
        refreshing: false,
        error: failureMessage(stateRes, '群聊状态加载失败'),
        capabilities: capabilities(),
        lastSyncedAt: prev?.lastSyncedAt
      }))
      return
    }

    const roomState = stateRes.data as HermesGroupChatState
    const liveSummary = deriveGroupChatLiveSummary(roomState.driverStatus)
    syncRoomIntoDirectory(group, roomState.room)
    if (roomState.room.disbandedAt !== undefined) {
      dropRoomKeys([key])
      clearSelectionIf(
        (selected) => groupChatKey(selected.group, selected.profile, selected.roomId) === key
      )
      return
    }

    const prevSnap = get().roomsByKey[key]
    const prevEpoch = prevSnap?.epoch ?? prevSnap?.state?.room.authorityEpoch
    const stateEpoch = roomState.room.authorityEpoch
    const prevCursor = prevSnap?.cursor ?? 0
    const latestSeq = roomState.room.latestSeq
    const epochChanged = prevEpoch !== undefined && stateEpoch !== undefined && prevEpoch !== stateEpoch
    // A receipt can advance prevCursor while the state RPC is pending.
    const seqRewound = latestSeq !== undefined && latestSeq < (existing?.cursor ?? 0)
    const shouldReset = Boolean(opts.forceReset || epochChanged || seqRewound)
    if (shouldReset) {
      gen = bumpRoomGeneration(key)
    }

    let baseEvents = shouldReset ? [] : (prevSnap?.events ?? [])
    let baseCursor = shouldReset ? 0 : prevCursor
    const needsLogRead =
      shouldReset ||
      prevSnap?.lastSyncedAt === undefined ||
      latestSeq === undefined ||
      latestSeq > baseCursor ||
      Boolean(prevSnap?.hasMore)

    if (!needsLogRead) {
      const resolvedCaps = capabilities()
      set((state) => ({
        roomsByKey: {
          ...state.roomsByKey,
          [key]: {
            state: roomState,
            events: baseEvents,
            cursor: baseCursor,
            hasMore: false,
            epoch: stateEpoch ?? prevEpoch,
            loading: false,
            refreshing: false,
            error: undefined,
            capabilities: resolvedCaps,
            lastSyncedAt: Date.now()
          }
        },
        liveByKey: {
          ...state.liveByKey,
          [key]: liveSummary
        },
        ...reconcileConfirmedPending(state, key, baseEvents)
      }))
      if (!resolvedCaps || resolvedCaps === unavailableRoom) {
        void get().refreshCapabilities(accountId, profile)
      }
      return
    }

    // Membership can change independently of context. Publish both to an open
    // form before the log catches up. A save still invalidates this poll by identity.
    if (prevSnap?.state) {
      expectedState = roomState
      updateRoomSnapshot(key, (prev) => ({ ...(prev ?? prevSnap), state: roomState, capabilities: capabilities() }))
    }

    // Reads are serialized per room, but sends can append confirmed events during
    // any log page. Retain only those receipts, never old history after a reset.
    // Do not advance the cursor across a gap just because a future seq was confirmed.
    const withReceipts = (events: HermesGroupChatEvent[], cursor: number, epoch = stateEpoch) => {
      const latest = get().roomsByKey[key]
      const readEpoch = stateEpoch ?? prevEpoch
      if (epoch !== undefined && readEpoch !== undefined && epoch !== readEpoch) return { events, cursor }
      if (!latest || latest.events === prevSnap?.events) return { events, cursor }
      const before = new Set(prevSnap?.events)
      const receipts = latest.events.filter(event => !before.has(event))
      for (const receipt of receipts) {
        if (receipt.seq === cursor + 1) cursor = receipt.seq
      }
      return { events: mergeEventsBySeq(receipts, events), cursor }
    }

    const fetchLog = async (sinceSeq: number): Promise<HermesRpcResponse> => {
      return rpc({
        accountId,
        op: 'getGroupChatLog',
        profile,
        roomId,
        sinceSeq
      })
    }

    let logRes: HermesRpcResponse
    try {
      logRes = await fetchLog(baseCursor)
    } catch (error) {
      if (!isCurrent()) return
      set((state) => ({
        roomsByKey: {
          ...state.roomsByKey,
          [key]: {
            state: roomState,
            ...withReceipts(baseEvents, baseCursor),
            hasMore: shouldReset ? false : (prevSnap?.hasMore ?? false),
            epoch: stateEpoch ?? prevEpoch,
            loading: false,
            refreshing: false,
            error: failureMessage(error, '群消息暂时无法读取'),
            capabilities: capabilities(),
            lastSyncedAt: prevSnap?.lastSyncedAt
          }
        },
        liveByKey: {
          ...state.liveByKey,
          [key]: liveSummary
        }
      }))
      return
    }
    if (!isCurrent()) return

    if (!logRes?.ok) {
      if (isDeniedError(logRes, accountId)) {
        dropRoomKeys([key])
        clearSelectionIf(
          (selected) => groupChatKey(selected.group, selected.profile, selected.roomId) === key
        )
        return
      }
      if (isNotFoundError(logRes)) {
        dropRoomKeys([key])
        clearSelectionIf(
          (selected) => groupChatKey(selected.group, selected.profile, selected.roomId) === key
        )
        void get().refreshDirectory(group, { silent: true })
        return
      }
      set((state) => ({
        roomsByKey: {
          ...state.roomsByKey,
          [key]: {
            state: roomState,
            ...withReceipts(baseEvents, baseCursor),
            hasMore: shouldReset ? false : (prevSnap?.hasMore ?? false),
            epoch: stateEpoch ?? prevEpoch,
            loading: false,
            refreshing: false,
            error: failureMessage(logRes, '群消息暂时无法读取'),
            capabilities: capabilities(),
            lastSyncedAt: prevSnap?.lastSyncedAt
          }
        },
        liveByKey: {
          ...state.liveByKey,
          [key]: liveSummary
        }
      }))
      return
    }

    let page = logRes.data as HermesGroupChatLog
    let incoming = normalizeLogEvents(page)
    const logEpochChanged =
      !shouldReset &&
      prevEpoch !== undefined &&
      page.epoch !== undefined &&
      page.epoch !== prevEpoch
    const gapDetected = !shouldReset && Array.isArray(page.events) && hasSequenceGap(baseCursor, incoming)

    if ((logEpochChanged || gapDetected) && baseCursor > 0) {
      baseEvents = []
      baseCursor = 0
      try {
        const retryRes = await fetchLog(0)
        if (!isCurrent()) return
        if (!retryRes?.ok) {
          set((state) => ({
            roomsByKey: {
              ...state.roomsByKey,
              [key]: {
                state: roomState,
                ...withReceipts([], 0, page.epoch),
                hasMore: false,
                epoch: page.epoch ?? stateEpoch,
                loading: false,
                refreshing: false,
                error: failureMessage(retryRes, '群消息暂时无法读取'),
                capabilities: capabilities(),
                lastSyncedAt: prevSnap?.lastSyncedAt
              }
            },
            liveByKey: {
              ...state.liveByKey,
              [key]: liveSummary
            }
          }))
          return
        }
        page = retryRes.data as HermesGroupChatLog
        incoming = normalizeLogEvents(page)
      } catch (error) {
        if (!isCurrent()) return
        set((state) => ({
          roomsByKey: {
            ...state.roomsByKey,
            [key]: {
              state: roomState,
              ...withReceipts([], 0, page.epoch),
              hasMore: false,
              epoch: page.epoch ?? stateEpoch,
              loading: false,
              refreshing: false,
              error: failureMessage(error, '群消息暂时无法读取'),
              capabilities: capabilities(),
              lastSyncedAt: prevSnap?.lastSyncedAt
            }
          },
          liveByKey: {
            ...state.liveByKey,
            [key]: liveSummary
          }
        }))
        return
      }
    }

    let mergedEvents = mergeEventsBySeq(baseEvents, incoming)
    let nextCursor = Math.max(baseCursor, page.cursor ?? 0, maxEventSeq(incoming))
    let nextEpoch = page.epoch ?? stateEpoch ?? prevEpoch
    let hasMore = Boolean(page.hasMore)
    let pagesFetched = 1

    while (hasMore && pagesFetched < MAX_LOG_CATCHUP_PAGES) {
      const prevLoopCursor = nextCursor
      let moreRes: HermesRpcResponse
      try {
        moreRes = await fetchLog(prevLoopCursor)
      } catch {
        break
      }
      if (!isCurrent()) return
      if (!moreRes?.ok) {
        if (isDeniedError(moreRes, accountId)) {
          dropRoomKeys([key])
          clearSelectionIf(
            (selected) => groupChatKey(selected.group, selected.profile, selected.roomId) === key
          )
          return
        }
        if (isNotFoundError(moreRes)) {
          dropRoomKeys([key])
          clearSelectionIf(
            (selected) => groupChatKey(selected.group, selected.profile, selected.roomId) === key
          )
          void get().refreshDirectory(group, { silent: true })
          return
        }
        break
      }
      const morePage = moreRes.data as HermesGroupChatLog
      if (nextEpoch !== undefined && morePage.epoch !== undefined && morePage.epoch !== nextEpoch) {
        break
      }
      const moreIncoming = normalizeLogEvents(morePage)
      mergedEvents = mergeEventsBySeq(mergedEvents, moreIncoming)
      const advancedCursor = Math.max(prevLoopCursor, morePage.cursor ?? 0, maxEventSeq(moreIncoming))
      nextEpoch = morePage.epoch ?? nextEpoch
      pagesFetched += 1
      if (morePage.hasMore && advancedCursor <= prevLoopCursor) {
        hasMore = false
        break
      }
      nextCursor = advancedCursor
      hasMore = Boolean(morePage.hasMore)
    }

    // A rejected catch-up page breaks out before its usual ownership check.
    if (!isCurrent()) return
    const merged = withReceipts(mergedEvents, nextCursor, nextEpoch)
    const resolvedCaps = capabilities()

    set((state) => ({
      roomsByKey: {
        ...state.roomsByKey,
        [key]: {
          state: roomState,
          ...merged,
          hasMore,
          epoch: nextEpoch,
          loading: false,
          refreshing: false,
          error: undefined,
          capabilities: resolvedCaps,
          lastSyncedAt: Date.now()
        }
      },
      liveByKey: {
        ...state.liveByKey,
        [key]: liveSummary
      },
      ...reconcileConfirmedPending(state, key, merged.events)
    }))
    if (!resolvedCaps || resolvedCaps === unavailableRoom) {
      void get().refreshCapabilities(accountId, profile)
    }
  }

  const executeLoadMoreRoomEvents = async (target: SelectedGroupChat): Promise<void> => {
    if (isClassicTarget(target)) return
    const key = groupChatKey(target.group, target.profile, target.roomId)
    const { accountId, loginVersion, profile, roomId, group } = target
    if (hermesLoginVersion(accountId) !== loginVersion) return

    const snap = get().roomsByKey[key]
    if (!snap || !snap.hasMore || snap.loading) return

    const rpc = getBridge()?.hermes?.rpc
    if (!rpc) return

    roomOwnership.set(key, { group, accountId, loginVersion, profile, roomId })
    const gen = currentRoomGeneration(key)
    const requestCursor = snap.cursor
    const isCurrent = () => hermesLoginVersion(accountId) === loginVersion && currentRoomGeneration(key) === gen

    updateRoomSnapshot(key, (prev) => ({
      state: prev?.state,
      events: prev?.events ?? [],
      cursor: prev?.cursor ?? 0,
      hasMore: prev?.hasMore ?? false,
      epoch: prev?.epoch,
      loading: false,
      refreshing: true,
      error: undefined,
      capabilities: prev?.capabilities,
      lastSyncedAt: prev?.lastSyncedAt
    }))

    try {
      const res = await rpc({
        accountId,
        op: 'getGroupChatLog',
        profile,
        roomId,
        sinceSeq: requestCursor
      })
      if (!isCurrent()) return
      if (!res?.ok) {
        if (isDeniedError(res, accountId)) {
          dropRoomKeys([key])
          clearSelectionIf(
            (selected) => groupChatKey(selected.group, selected.profile, selected.roomId) === key
          )
          return
        }
        if (isNotFoundError(res)) {
          dropRoomKeys([key])
          clearSelectionIf(
            (selected) => groupChatKey(selected.group, selected.profile, selected.roomId) === key
          )
          void get().refreshDirectory(group, { silent: true })
          return
        }
        updateRoomSnapshot(key, (prev) => ({
          state: prev?.state,
          events: prev?.events ?? [],
          cursor: prev?.cursor ?? 0,
          hasMore: prev?.hasMore ?? false,
          epoch: prev?.epoch,
          loading: false,
          refreshing: false,
          error: failureMessage(res, '群消息暂时无法读取'),
          capabilities: prev?.capabilities,
          lastSyncedAt: prev?.lastSyncedAt
        }))
        return
      }

      const page = res.data as HermesGroupChatLog
      const latestSnap = get().roomsByKey[key] ?? snap
      if (latestSnap.cursor !== requestCursor) {
        updateRoomSnapshot(key, (prev) => ({
          state: prev?.state,
          events: prev?.events ?? [],
          cursor: prev?.cursor ?? 0,
          hasMore: prev?.hasMore ?? false,
          epoch: prev?.epoch,
          loading: false,
          refreshing: false,
          error: prev?.error,
          capabilities: prev?.capabilities,
          lastSyncedAt: prev?.lastSyncedAt
        }))
        return
      }
      if (latestSnap.epoch !== undefined && page.epoch !== undefined && latestSnap.epoch !== page.epoch) {
        void get().refreshRoom(target, { forceReset: true })
        return
      }
      if (page.hasMore && page.cursor <= latestSnap.cursor) {
        updateRoomSnapshot(key, (prev) => ({
          state: prev?.state,
          events: prev?.events ?? [],
          cursor: prev?.cursor ?? 0,
          hasMore: false,
          epoch: prev?.epoch,
          loading: false,
          refreshing: false,
          error: t('群聊记录分页未推进，请刷新后重试'),
          capabilities: prev?.capabilities,
          lastSyncedAt: prev?.lastSyncedAt
        }))
        return
      }
      const incoming = normalizeLogEvents(page)
      const merged = mergeEventsBySeq(latestSnap.events, incoming)
      const nextCursor = Math.max(latestSnap.cursor, page.cursor ?? 0, maxEventSeq(incoming))
      set((state) => {
        const prev = state.roomsByKey[key]
        return {
          roomsByKey: {
            ...state.roomsByKey,
            [key]: {
              state: prev?.state,
              events: merged,
              cursor: nextCursor,
              hasMore: Boolean(page.hasMore),
              epoch: page.epoch ?? prev?.epoch,
              loading: false,
              refreshing: false,
              error: undefined,
              capabilities: prev?.capabilities,
              lastSyncedAt: Date.now()
            }
          },
          ...reconcileConfirmedPending(state, key, merged)
        }
      })
    } catch (error) {
      if (!isCurrent()) return
      updateRoomSnapshot(key, (prev) => ({
        state: prev?.state,
        events: prev?.events ?? [],
        cursor: prev?.cursor ?? 0,
        hasMore: prev?.hasMore ?? false,
        epoch: prev?.epoch,
        loading: false,
        refreshing: false,
        error: failureMessage(error, '群消息暂时无法读取'),
        capabilities: prev?.capabilities,
        lastSyncedAt: prev?.lastSyncedAt
      }))
    }
  }

  const runGroupAction = async <T>(
    accountId: string,
    loginVersion: number,
    call: (rpc: NonNullable<NonNullable<ReturnType<typeof getBridge>>['hermes']>['rpc']) => Promise<HermesRpcResponse>,
    onSuccess?: (data: T) => void | Promise<void>
  ): Promise<GroupChatActionResult<T>> => {
    if (hermesLoginVersion(accountId) !== loginVersion) {
      return { ok: false, stale: true, message: t('登录状态已变更，请重试') }
    }
    const rpc = getBridge()?.hermes?.rpc
    if (!rpc) {
      return { ok: false, message: t('Hermes 桌面桥接不可用') }
    }
    let res: HermesRpcResponse
    try {
      res = await call(rpc)
    } catch (error) {
      if (hermesLoginVersion(accountId) !== loginVersion) {
        return { ok: false, stale: true, message: t('登录状态已变更，请重试') }
      }
      return { ok: false, message: failureMessage(error, '操作失败，请重试') }
    }
    if (hermesLoginVersion(accountId) !== loginVersion) {
      return { ok: false, stale: true, message: t('登录状态已变更，请重试') }
    }
    if (!res?.ok) {
      return {
        ok: false,
        message: failureMessage(res, '操作失败，请重试'),
        ...(res && !res.ok && res.code ? { code: res.code } : {}),
        ...(res && !res.ok && typeof res.status === 'number' ? { status: res.status } : {})
      }
    }
    const data = res.data as T
    if (onSuccess) await onSuccess(data)
    return { ok: true, data }
  }

  const handleLoginChange = (changed: (accountId: string) => boolean, recovery: boolean) => {
    const state = get()
    const affectedGroups = new Set<string>()
    for (const [group, entry] of Object.entries(state.directories)) {
      if (changed(entry.source.accountId) || hermesLoginVersion(entry.source.accountId) !== entry.source.version) {
        affectedGroups.add(group)
      }
    }

    // A gateway can switch representative accounts without changing room identity.
    // Also prune drafts if a sibling account belonging to that gateway signs out.
    const draftGroups = new Set<string>()
    for (const bot of botStoreBridge?.getBots() ?? []) {
      const face = bot.hermesFace
      if (face && (changed(bot.activeAccountId) || (face.accountId && changed(face.accountId)) || bot.accountIds.some(changed))) {
        draftGroups.add(face.group)
      }
    }
    const dropDraftKeys = new Set<string>()
    const dropRoomKeySet = new Set<string>()
    for (const [key, meta] of roomOwnership) {
      if (draftGroups.has(meta.group)) dropDraftKeys.add(key)
      if (
        changed(meta.accountId) ||
        hermesLoginVersion(meta.accountId) !== meta.loginVersion ||
        affectedGroups.has(meta.group)
      ) {
        dropRoomKeySet.add(key)
      }
    }
    for (const group of affectedGroups) {
      for (const key of keysForGroup(group)) dropRoomKeySet.add(key)
      const dirSlot = directoryQueues.get(group)
      if (dirSlot?.queued) {
        const waiters = dirSlot.queued.waiters
        dirSlot.queued = undefined
        for (const wake of waiters) wake()
      }
      directoryQueues.delete(group)
    }

    const dropCapKeySet = new Set<string>()
    for (const capKey of Object.keys(state.capabilitiesByKey)) {
      const accountId = parseCapabilityAccountId(capKey)
      if (!accountId || changed(accountId)) dropCapKeySet.add(capKey)
    }
    for (const capKey of [...capabilityInFlight.keys()]) {
      const accountId = parseCapabilityAccountId(capKey)
      if (!accountId || changed(accountId)) capabilityInFlight.delete(capKey)
    }
    for (const capKey of [...capabilityRetryAfter.keys()]) {
      const accountId = parseCapabilityAccountId(capKey)
      if (!accountId || changed(accountId)) capabilityRetryAfter.delete(capKey)
    }

    // Only the main process can signal recovery of the same authenticated binding.
    // Invalidate all reads but retain local work and the original retry identity.
    const recovered = new Set<string>()
    for (const key of dropRoomKeySet) {
      bumpRoomGeneration(key)
      const owner = roomOwnership.get(key)
      if (recovery && owner && changed(owner.accountId)) {
        recovered.add(key)
        roomOwnership.set(key, { ...owner, loginVersion: hermesLoginVersion(owner.accountId) })
      } else {
        roomOwnership.delete(key)
      }
      wakeRoomSlotWaiters(roomQueues.get(key))
      roomQueues.delete(key)
    }
    clearBroadcastIdsFor((tag) => changed(tag) || affectedGroups.has(tag))

    if (affectedGroups.size || dropRoomKeySet.size || dropCapKeySet.size || dropDraftKeys.size) {
      set((current) => {
        const directories = omitKeys(current.directories, affectedGroups)
        const roomsByKey = omitKeys(current.roomsByKey, dropRoomKeySet)
        const liveByKey = omitKeys(current.liveByKey, dropRoomKeySet)
        const discarded = new Set([...dropRoomKeySet].filter(key => !recovered.has(key)))
        let draftsByKey = omitKeys(current.draftsByKey, recovery ? discarded : new Set([...dropDraftKeys, ...discarded]))
        let pendingSends = omitKeys(current.pendingSends, discarded)
        for (const key of recovered) {
          const pending = pendingSends[key]
          if (pending?.status === 'sending') {
            if (pendingSends === current.pendingSends) pendingSends = { ...pendingSends }
            pendingSends[key] = { ...pending, status: 'uncertain', error: t('连接已恢复，发送结果待确认') }
          }
          const draft = draftsByKey[key]
          if (draft?.attachments.some(item => item.status === 'uploading')) {
            if (draftsByKey === current.draftsByKey) draftsByKey = { ...draftsByKey }
            draftsByKey[key] = {
              ...draft,
              attachments: draft.attachments.map(item => item.status === 'uploading'
                ? { ...item, status: 'error', error: t('上传已中断，请移除后重新添加') }
                : item)
            }
          }
        }
        const confirmedPendingByKey = omitKeys(current.confirmedPendingByKey, dropRoomKeySet)
        const capabilitiesByKey = omitKeys(current.capabilitiesByKey, dropCapKeySet)
        if (
          directories === current.directories &&
          roomsByKey === current.roomsByKey &&
          liveByKey === current.liveByKey &&
          draftsByKey === current.draftsByKey &&
          pendingSends === current.pendingSends &&
          confirmedPendingByKey === current.confirmedPendingByKey &&
          capabilitiesByKey === current.capabilitiesByKey
        ) {
          return current
        }
        return { directories, roomsByKey, liveByKey, draftsByKey, pendingSends, confirmedPendingByKey, capabilitiesByKey }
      })
    }

    const selected = botStoreBridge?.getSelectedGroupChat()
    if (recovery && selected && changed(selected.accountId)) {
      const target = { ...selected, loginVersion: hermesLoginVersion(selected.accountId) }
      if (botStoreBridge?.rebindGroupChat) botStoreBridge.rebindGroupChat(target)
      else botStoreBridge?.selectGroupChat(target)
      return
    }
    clearSelectionIf(
      (selected) =>
        changed(selected.accountId) ||
        hermesLoginVersion(selected.accountId) !== selected.loginVersion ||
        affectedGroups.has(selected.group)
    )
  }

  onHermesLoginChange(handleLoginChange)

  return {
    directories: {},
    roomsByKey: {},
    liveByKey: {},
    draftsByKey: {},
    pendingSends: {},
    confirmedPendingByKey: {},
    capabilitiesByKey: {},

    syncSources: (sources) => {
      const prevDirs = get().directories
      const sourceByGroup = new Map(sources.map((s) => [s.group, s]))
      const removedGroups: string[] = []
      const replacedGroups: string[] = []
      const groupsToFetch: string[] = []
      let nextDirs: Record<string, GroupChatDirectoryEntry> | undefined

      for (const group of Object.keys(prevDirs)) {
        if (!sourceByGroup.has(group)) {
          removedGroups.push(group)
          nextDirs ??= { ...prevDirs }
          delete nextDirs[group]
        }
      }

      for (const source of sources) {
        const existing = prevDirs[source.group]
        if (
          existing &&
          existing.source.accountId === source.accountId &&
          existing.source.version === source.version &&
          hermesLoginVersion(source.accountId) === source.version
        ) {
          continue
        }
        const sameGatewayHandover = existing &&
          canRebindRepresentative(existing.source.accountId, existing.source.version, source)
        if (existing && !sameGatewayHandover) replacedGroups.push(source.group)
        nextDirs ??= { ...prevDirs }
        const keepUnsupported = sameGatewayHandover && existing?.issue === 'unsupported'
        nextDirs[source.group] = sameGatewayHandover && existing
          ? {
              ...existing,
              source,
              loading: keepUnsupported ? false : true
            }
          : {
              source,
              rooms: [],
              loading: true,
              loaded: false,
              unreadProfiles: []
            }
        if (!keepUnsupported) {
          groupsToFetch.push(source.group)
        }
      }

      const staleGroups = [
        ...removedGroups.filter((group) => !hasBoundGatewayAccount(group)),
        ...replacedGroups
      ]
      if (staleGroups.length) {
        const staleRoomKeys: string[] = []
        for (const group of staleGroups) {
          const dirSlot = directoryQueues.get(group)
          if (dirSlot?.queued) {
            const waiters = dirSlot.queued.waiters
            dirSlot.queued = undefined
            for (const wake of waiters) wake()
          }
          directoryQueues.delete(group)
          staleRoomKeys.push(...keysForGroup(group))
        }
        if (staleRoomKeys.length) dropRoomKeys(staleRoomKeys)
      }

      if (nextDirs) {
        // A temporary disconnect drops the directory but retains bound rooms.
        // Reconcile their own representative with the returning source.
        const { roomsByKey, capabilitiesByKey } = get()
        let reboundRooms: HermesGroupChatsState['roomsByKey'] | undefined
        for (const [key, meta] of roomOwnership) {
          const nextSrc = sourceByGroup.get(meta.group)
          if (nextSrc && canRebindRepresentative(meta.accountId, meta.loginVersion, nextSrc)) {
            roomOwnership.set(key, {
              ...meta,
              accountId: nextSrc.accountId,
              loginVersion: nextSrc.version
            })
            // Room IDs survive a representative change. Its profile permissions do not.
            const room = roomsByKey[key]
            if (room) {
              reboundRooms ??= { ...roomsByKey }
              reboundRooms[key] = {
                ...room,
                // Do not fall back to legacy plain-text sending while a previously
                // capability-aware room is waiting for its new representative.
                capabilities: cachedCapabilitiesFor(capabilitiesByKey, nextSrc.accountId, meta.profile, nextSrc.version) ??
                  (room.capabilities ? unavailableRoom : undefined)
              }
            }
          }
        }
        set({ directories: nextDirs, ...(reboundRooms ? { roomsByKey: reboundRooms } : {}) })
      }

      const currentDirs = get().directories
      const currentSelected = botStoreBridge?.getSelectedGroupChat()
      if (currentSelected) {
        const src = sourceByGroup.get(currentSelected.group)
        if (src && canRebindRepresentative(currentSelected.accountId, currentSelected.loginVersion, src)) {
          botStoreBridge?.selectGroupChat({
            ...currentSelected,
            accountId: src.accountId,
            loginVersion: src.version
          })
        }
      }

      clearSelectionIf((selected) => {
        if (hermesLoginVersion(selected.accountId) !== selected.loginVersion) {
          return true
        }
        const src = sourceByGroup.get(selected.group)
        if (!src) {
          return !hasBoundGatewayAccount(selected.group)
        }
        if (src.accountId !== selected.accountId || src.version !== selected.loginVersion) {
          return true
        }
        const entry = currentDirs[selected.group]
        return Boolean(entry && isRoomUnavailableInDirectory(entry, selected))
      })

      for (const group of groupsToFetch) {
        void scheduleDirectoryRefresh(group, false)
      }
    },

    refreshDirectory: async (group, opts) => {
      const silent = Boolean(opts?.silent)
      if (group !== undefined) {
        await scheduleDirectoryRefresh(group, silent)
        return
      }
      const groups = Object.keys(get().directories)
      await Promise.all(groups.map((item) => scheduleDirectoryRefresh(item, silent)))
    },

    refreshCapabilities: async (accountId, profile, force = false) => {
      const loginVersion = hermesLoginVersion(accountId)
      const capKey = groupChatCapabilityKey(accountId, profile, loginVersion)
      if (!force) {
        const cached = get().capabilitiesByKey[capKey]
        if (cached) return cached
        const inFlight = capabilityInFlight.get(capKey)
        if (inFlight) return inFlight
        const retryAfter = capabilityRetryAfter.get(capKey)
        if (retryAfter !== undefined && retryAfter > Date.now()) return undefined
      } else {
        capabilityRetryAfter.delete(capKey)
      }
      const rpc = getBridge()?.hermes?.rpc
      if (!rpc) return undefined

      // A forced refresh can overtake a preceding request for the very same key.
      const current = () => capabilityInFlight.get(capKey) === work && hermesLoginVersion(accountId) === loginVersion
      const request = async () => rpc({
        accountId,
        op: 'getGroupChatCapabilities',
        ...(profile ? { profile } : {})
      })
      let work!: Promise<HermesGroupChatCapabilities | undefined>
      work = (async () => {
        try {
          const res = await request()
          if (!current()) return undefined
          if (!res?.ok) {
            capabilityRetryAfter.set(
              capKey,
              Date.now() + (isUnsupportedError(res) ? CAPABILITY_UNSUPPORTED_BACKOFF_MS : CAPABILITY_ERROR_BACKOFF_MS)
            )
            return undefined
          }
          capabilityRetryAfter.delete(capKey)
          const caps = res.data as HermesGroupChatCapabilities
          set((state) => {
            if (!current()) return state
            let nextRooms = state.roomsByKey
            for (const [key, meta] of roomOwnership) {
              if (
                meta.accountId === accountId &&
                meta.loginVersion === loginVersion &&
                meta.profile === profile &&
                state.roomsByKey[key]
              ) {
                if (nextRooms === state.roomsByKey) nextRooms = { ...state.roomsByKey }
                nextRooms[key] = { ...nextRooms[key]!, capabilities: caps }
              }
            }
            return {
              capabilitiesByKey: {
                ...state.capabilitiesByKey,
                [capKey]: caps
              },
              ...(nextRooms !== state.roomsByKey ? { roomsByKey: nextRooms } : {})
            }
          })
          return caps
        } catch (error) {
          if (current()) {
            capabilityRetryAfter.set(
              capKey,
              Date.now() + (isUnsupportedError(error) ? CAPABILITY_UNSUPPORTED_BACKOFF_MS : CAPABILITY_ERROR_BACKOFF_MS)
            )
          }
          return undefined
        } finally {
          if (capabilityInFlight.get(capKey) === work) {
            capabilityInFlight.delete(capKey)
          }
        }
      })()

      capabilityInFlight.set(capKey, work)
      return work
    },

    refreshRoom: (target, opts) => {
      const key = groupChatKey(target.group, target.profile, target.roomId)
      const forceReset = Boolean(opts?.forceReset)
      const silent = Boolean(opts?.silent)
      if (hermesLoginVersion(target.accountId) !== target.loginVersion) {
        return Promise.resolve()
      }

      // The classic mirror only exists in listGroupChats. Caching a second copy
      // here would pin the pre-refresh directory while the list request runs.
      if (isClassicTarget(target)) return get().refreshDirectory(target.group, { silent })

      const existing = roomQueues.get(key)
      if (existing) {
        if (!existing.queued) {
          existing.queued = { target, forceReset, silent, waiters: [] }
        } else {
          existing.queued.target = target
          existing.queued.forceReset ||= forceReset
          existing.queued.silent &&= silent
        }
        return new Promise<void>((resolve) => {
          existing.queued!.waiters.push(resolve)
        })
      }

      const slot: RoomQueueSlot = { inFlight: Promise.resolve() }
      const drainNext = () => {
        if (roomQueues.get(key) !== slot) return
        if (slot.queued) {
          const next = slot.queued
          slot.queued = undefined
          slot.inFlight = runStep(() => executeRoomRefresh(next.target, { forceReset: next.forceReset, silent: next.silent }))
            .finally(() => {
              for (const wake of next.waiters) wake()
            })
          return
        }
        if (slot.queuedLoadMore) {
          const next = slot.queuedLoadMore
          slot.queuedLoadMore = undefined
          slot.inFlight = runStep(() => executeLoadMoreRoomEvents(next.target))
            .finally(() => {
              for (const wake of next.waiters) wake()
            })
          return
        }
        roomQueues.delete(key)
      }
      const runStep = async (work: () => Promise<void>): Promise<void> => {
        try {
          await work()
        } finally {
          drainNext()
        }
      }
      slot.inFlight = runStep(() => executeRoomRefresh(target, { forceReset, silent }))
      roomQueues.set(key, slot)
      return slot.inFlight
    },

    loadMoreRoomEvents: (target) => {
      if (isClassicTarget(target)) return Promise.resolve()
      const key = groupChatKey(target.group, target.profile, target.roomId)
      if (hermesLoginVersion(target.accountId) !== target.loginVersion) return Promise.resolve()

      const existing = roomQueues.get(key)
      if (existing) {
        if (!existing.queuedLoadMore) {
          existing.queuedLoadMore = { target, waiters: [] }
        } else {
          existing.queuedLoadMore.target = target
        }
        return new Promise<void>((resolve) => {
          existing.queuedLoadMore!.waiters.push(resolve)
        })
      }

      const slot: RoomQueueSlot = { inFlight: Promise.resolve() }
      const drainNext = () => {
        if (roomQueues.get(key) !== slot) return
        if (slot.queued) {
          const next = slot.queued
          slot.queued = undefined
          slot.inFlight = runStep(() => executeRoomRefresh(next.target, { forceReset: next.forceReset, silent: next.silent }))
            .finally(() => {
              for (const wake of next.waiters) wake()
            })
          return
        }
        if (slot.queuedLoadMore) {
          const next = slot.queuedLoadMore
          slot.queuedLoadMore = undefined
          slot.inFlight = runStep(() => executeLoadMoreRoomEvents(next.target))
            .finally(() => {
              for (const wake of next.waiters) wake()
            })
          return
        }
        roomQueues.delete(key)
      }
      const runStep = async (work: () => Promise<void>): Promise<void> => {
        try {
          await work()
        } finally {
          drainNext()
        }
      }
      slot.inFlight = runStep(() => executeLoadMoreRoomEvents(target))
      roomQueues.set(key, slot)
      return slot.inFlight
    },

    editDraft: (target, change) => {
      const key = groupChatKey(target.group, target.profile, target.roomId)
      if (get().pendingSends[key] || isClassicTarget(target) || hermesLoginVersion(target.accountId) !== target.loginVersion) return
      const previous = get().draftsByKey[key]
      const next = change(previous ?? { text: '', attachments: [] })
      if (next === previous) return
      if (!roomOwnership.has(key)) roomOwnership.set(key, target)
      set(state => ({
        draftsByKey: next.text || next.attachments.length || next.replyTo || next.error
          ? { ...state.draftsByKey, [key]: next }
          : omitKeys(state.draftsByKey, new Set([key]))
      }))
    },

    sendDraft: async (target, retryEventId) => {
      const key = groupChatKey(target.group, target.profile, target.roomId)
      const { pendingSends, draftsByKey, sendMessage } = get()
      const pending = pendingSends[key]
      if (hermesLoginVersion(target.accountId) !== target.loginVersion) return
      if (retryEventId) {
        if (pending?.status !== 'uncertain' || pending.eventId !== retryEventId) return
      } else if (pending) return
      let draft = draftsByKey[key]
      if (!pending && (!draft || draft.attachments.some(item => item.status !== 'ready' || !item.attachment))) return
      if (!pending && draft?.error) {
        draft = { ...draft, error: undefined }
        set({ draftsByKey: { ...draftsByKey, [key]: draft } })
      }
      const text = pending?.text ?? draft?.text.trim() ?? ''
      const threadId = pending ? pending.threadId : draft?.replyTo?.threadId || draft?.replyTo?.eventId
      const attachments = pending ? pending.attachments : draft?.attachments.map(item => item.attachment!)
      if (!text && !attachments?.length) return
      const result = await sendMessage(target, {
        text,
        ...(threadId ? { threadId } : {}),
        ...(attachments?.length ? { attachments } : {}),
        ...(retryEventId ? { retryEventId } : {})
      })
      // A new view may already have mounted. Only settle the exact draft that was submitted.
      if (hermesLoginVersion(target.accountId) !== target.loginVersion) return
      if (!draft || get().draftsByKey[key] !== draft || (pending?.draft && pending.draft !== draft)) return
      if (result.ok) {
        set(state => ({ draftsByKey: omitKeys(state.draftsByKey, new Set([key])) }))
      } else if ('admitted' in result || 'stale' in result) {
        set(state => ({ draftsByKey: { ...state.draftsByKey, [key]: { ...draft, error: result.message } } }))
      }
    },

    sendMessage: async (target, input) => {
      const { group, accountId, loginVersion, profile, roomId } = target
      if (hermesLoginVersion(accountId) !== loginVersion) {
        return { ok: false, stale: true, message: t('登录状态已变更，请重试') }
      }
      if (isClassicTarget(target)) {
        return { ok: false, admitted: false, message: t('经典镜像群聊暂不支持发送消息') }
      }
      const key = groupChatKey(group, profile, roomId)
      const existingPending = get().pendingSends[key]
      if (existingPending?.status === 'sending') {
        return { ok: false, uncertain: true, eventId: existingPending.eventId, message: t('上一条消息正在发送中') }
      }
      const rpc = getBridge()?.hermes?.rpc
      if (!rpc) {
        return { ok: false, admitted: false, message: t('Hermes 桌面桥接不可用') }
      }

      const eventId = input.retryEventId || (existingPending?.status === 'uncertain' ? existingPending.eventId : createId('gmsg'))
      const cachedServerEventId = existingPending?.eventId === eventId ? existingPending.serverEventId : undefined
      roomOwnership.set(key, { group, accountId, loginVersion, profile, roomId })
      const gen = currentRoomGeneration(key)

      let pendingEntry: GroupChatPendingSend = {
        draft: existingPending?.draft ?? get().draftsByKey[key],
        eventId,
        ...(cachedServerEventId ? { serverEventId: cachedServerEventId } : {}),
        text: input.text,
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        status: 'sending'
      }

      set((state) => ({
        pendingSends: {
          ...state.pendingSends,
          [key]: pendingEntry
        }
      }))

      const stillOwns = () =>
        hermesLoginVersion(accountId) === loginVersion &&
        get().pendingSends[key] === pendingEntry

      if (!cachedServerEventId) {
        const computedServerEventId = await computeUserServerEventId(eventId)
        if (!stillOwns()) return { ok: false, stale: true, message: t('连接已变更') }
        if (computedServerEventId) {
          pendingEntry = { ...pendingEntry, serverEventId: computedServerEventId }
          set(state => ({ pendingSends: { ...state.pendingSends, [key]: pendingEntry } }))
        }
      }
      if (!stillOwns()) return { ok: false, stale: true, message: t('连接已变更') }
      if (currentRoomGeneration(key) !== gen) {
        // Nothing was dispatched. Restore the original uncertain retry, or unlock a new draft.
        set(state => ({
          pendingSends: existingPending
            ? { ...state.pendingSends, [key]: existingPending }
            : omitKeys(state.pendingSends, new Set([key]))
        }))
        return { ok: false, stale: true, message: t('群聊已更新，请核对后重试') }
      }

      const resolveConfirmedOrMarkUncertain = (message: string): GroupChatSendOutcome => {
        const currentPending = get().pendingSends[key] ?? pendingEntry
        const confirmed = findConfirmedPendingEvent(currentPending, get().roomsByKey[key]?.events ?? [])
        if (confirmed) {
          set((state) => ({
            pendingSends: omitKeys(state.pendingSends, new Set([key]))
          }))
          return { ok: true, clientEventId: eventId, event: confirmed }
        }
        set((state) => ({
          pendingSends: {
            ...state.pendingSends,
            [key]: { ...currentPending, status: 'uncertain', error: message }
          }
        }))
        return { ok: false, uncertain: true, eventId, message }
      }

      let res: HermesRpcResponse
      try {
        res = await rpc({
          accountId,
          op: 'sendGroupChatMessage',
          profile,
          roomId,
          eventId,
          text: input.text,
          ...(input.threadId ? { threadId: input.threadId } : {}),
          ...(input.attachments?.length ? { attachments: input.attachments } : {})
        })
      } catch (error) {
        if (!stillOwns()) {
          return { ok: false, stale: true, message: t('连接已变更') }
        }
        const message = failureMessage(error, '发送超时或连接中断，结果待确认')
        return resolveConfirmedOrMarkUncertain(message)
      }

      if (!stillOwns()) {
        return { ok: false, stale: true, message: t('连接已变更') }
      }

      if (currentRoomGeneration(key) !== gen) {
        // A resync retired the old transcript. Only the fresh room log can confirm this attempt.
        return resolveConfirmedOrMarkUncertain(t('群聊已更新，发送结果待确认'))
      }

      if (res?.ok) {
        const data = res.data as HermesGroupChatSendResult | undefined
        if (data && data.accepted !== false && data.clientEventId === eventId) {
          set((state) => {
            const pendingSends = omitKeys(state.pendingSends, new Set([key]))
            const confirmedEvent = data.event
            const prevSnap = state.roomsByKey[key]
            if (!confirmedEvent || typeof confirmedEvent.seq !== 'number' || confirmedEvent.seq <= 0 || !prevSnap) {
              return { pendingSends }
            }
            const mergedEvents = mergeEventsBySeq(prevSnap.events, [confirmedEvent])
            const nextCursor =
              confirmedEvent.seq === prevSnap.cursor + 1 ? confirmedEvent.seq : prevSnap.cursor
            return {
              pendingSends,
              roomsByKey: {
                ...state.roomsByKey,
                [key]: {
                  ...prevSnap,
                  events: mergedEvents,
                  cursor: nextCursor
                }
              }
            }
          })
          void get().refreshRoom(target, { silent: true })
          return {
            ok: true,
            clientEventId: data.clientEventId,
            driverStarted: data.driverStarted,
            event: data.event
          }
        }
        const message = t('网关未确认该群聊消息发送结果，请重试')
        return resolveConfirmedOrMarkUncertain(message)
      }

      if (res && !res.ok && res.admitted === false) {
        // Rejection applies only to this attempt. The timed-out original may already be in the log.
        if (existingPending?.status === 'uncertain' && existingPending.eventId === eventId) {
          return resolveConfirmedOrMarkUncertain(failureMessage(res, '重试未被受理，原消息发送结果待确认'))
        }
        set((state) => ({
          pendingSends: omitKeys(state.pendingSends, new Set([key]))
        }))
        return {
          ok: false,
          admitted: false,
          message: failureMessage(res, '消息未被群聊受理')
        }
      }

      const message = failureMessage(res, '发送结果未确认，请重试原消息')
      return resolveConfirmedOrMarkUncertain(message)
    },

    clearPendingSend: (key) => {
      set((state) => {
        if (!(key in state.pendingSends)) return state
        return { pendingSends: omitKeys(state.pendingSends, new Set([key])) }
      })
    },

    consumeConfirmedPending: (key, eventId) => {
      set((state) => {
        const entry = state.confirmedPendingByKey[key]
        if (!entry) return state
        if (eventId && entry.eventId !== eventId) return state
        return { confirmedPendingByKey: omitKeys(state.confirmedPendingByKey, new Set([key])) }
      })
    },

    handleGroupsChangedEvent: (accountId, roomIds, broadcastId, accountIds) => {
      const candidateIds = new Set<string>([accountId, ...(accountIds ?? [])].filter(Boolean))
      const state = get()
      const matchedGroups = new Set<string>()
      for (const [group, entry] of Object.entries(state.directories)) {
        if (candidateIds.has(group) || candidateIds.has(entry.source.accountId)) {
          matchedGroups.add(group)
        }
      }
      const bots = botStoreBridge?.getBots() ?? []
      for (const bot of bots) {
        if (
          bot.hermesFace?.group &&
          state.directories[bot.hermesFace.group] &&
          (candidateIds.has(bot.hermesFace.group) || bot.accountIds.some((id) => candidateIds.has(id)))
        ) {
          matchedGroups.add(bot.hermesFace.group)
        }
      }
      const tags = new Set<string>([...candidateIds, ...matchedGroups])
      if (!recordBroadcastId(accountId, tags, broadcastId)) return

      for (const group of matchedGroups) {
        void get().refreshDirectory(group, { silent: true })
      }

      const selected = botStoreBridge?.getSelectedGroupChat()
      if (!selected || isClassicTarget(selected)) return
      const sameGateway =
        candidateIds.has(selected.group) ||
        candidateIds.has(selected.accountId) ||
        matchedGroups.has(selected.group)
      if (!sameGateway) return
      if (roomIds?.length && !roomIds.includes(selected.roomId)) return
      void get().refreshRoom(selected, { silent: true })
    },

    stopRoom: (target, cancelId) =>
      runGroupAction<{ cancelled: number }>(
        target.accountId,
        target.loginVersion,
        (rpc) =>
          rpc({
            accountId: target.accountId,
            op: 'stopGroupChat',
            profile: target.profile,
            roomId: target.roomId,
            ...(cancelId ? { cancelId } : {})
          }),
        () => {
          void get().refreshRoom(target, { silent: true })
        }
      ),

    continueRoom: (target, discussionEventId) =>
      runGroupAction<{ continued: boolean; event?: HermesGroupChatEvent }>(
        target.accountId,
        target.loginVersion,
        (rpc) =>
          rpc({
            accountId: target.accountId,
            op: 'continueGroupChat',
            profile: target.profile,
            roomId: target.roomId,
            discussionEventId
          }),
        () => {
          void get().refreshRoom(target, { silent: true })
        }
      ),

    retryTask: (target, input) =>
      runGroupAction<{ retried: boolean; task?: unknown }>(
        target.accountId,
        target.loginVersion,
        (rpc) =>
          rpc({
            accountId: target.accountId,
            op: 'retryGroupChatTask',
            profile: target.profile,
            roomId: target.roomId,
            taskId: input.taskId,
            memberId: input.memberId,
            executionGeneration: input.executionGeneration
          }),
        () => {
          void get().refreshRoom(target, { silent: true })
        }
      ),

    approveAction: (target, input) =>
      runGroupAction<{ approved: boolean; result?: unknown }>(
        target.accountId,
        target.loginVersion,
        (rpc) =>
          rpc({
            accountId: target.accountId,
            op: 'approveGroupChatAction',
            profile: target.profile,
            roomId: target.roomId,
            memberId: input.memberId,
            taskId: input.taskId,
            executionGeneration: input.executionGeneration,
            requestId: input.requestId,
            choice: input.choice
          }),
        () => {
          void get().refreshRoom(target, { silent: true })
        }
      ),

    createRoom: (input) => {
      const loginVersion = input.loginVersion ?? hermesLoginVersion(input.accountId)
      const roomId = input.roomId || createId('room').replace(/_/g, '-')
      return runGroupAction<{ room: HermesGroupChat }>(
        input.accountId,
        loginVersion,
        (rpc) =>
          rpc({
            accountId: input.accountId,
            op: 'createGroupChat',
            ...(input.profile ? { profile: input.profile } : {}),
            roomId,
            name: input.name,
            members: input.members
          }),
        ({ room }) => {
          if (room) {
            syncRoomIntoDirectory(input.group, room, { committed: true, insertIfMissing: true })
          }
          void get().refreshDirectory(input.group, { silent: true })
        }
      )
    },

    renameRoom: (target, name, eventId) =>
      runGroupAction<{ room: HermesGroupChat }>(
        target.accountId,
        target.loginVersion,
        (rpc) =>
          rpc({
            accountId: target.accountId,
            op: 'renameGroupChat',
            profile: target.profile,
            roomId: target.roomId,
            eventId: eventId || createId('gren'),
            name
          }),
        ({ room }) => {
          syncRoomIntoDirectory(target.group, room, { committed: true })
          void get().refreshDirectory(target.group, { silent: true })
          void get().refreshRoom(target, { silent: true })
        }
      ),

    updateMembers: async (target, input) => {
      const key = groupChatKey(target.group, target.profile, target.roomId)
      const latest = get().roomsByKey[key]?.state?.room.revision
      if (latest !== undefined && latest !== input.expectedRevision) {
        return { ok: false, stale: true, message: t('群聊信息已更新，请重新打开成员列表后再保存。') }
      }
      return runGroupAction<{ room: HermesGroupChat }>(
        target.accountId,
        target.loginVersion,
        (rpc) =>
          rpc({
            accountId: target.accountId,
            op: 'updateGroupChatMembers',
            profile: target.profile,
            roomId: target.roomId,
            eventId: input.eventId || createId('gmem'),
            expectedRevision: input.expectedRevision,
            members: input.members
          }),
        ({ room }) => {
          syncRoomIntoDirectory(target.group, room, { committed: true })
          void get().refreshDirectory(target.group, { silent: true })
          void get().refreshRoom(target, { silent: true })
        }
      )
    },

    updateContext: async (target, input) => {
      const key = groupChatKey(target.group, target.profile, target.roomId)
      const before = get().roomsByKey[key]?.state
      const generation = currentRoomGeneration(key)
      const stillCurrent = () => {
        const source = get().directories[target.group]?.source
        return hermesLoginVersion(target.accountId) === target.loginVersion &&
          currentRoomGeneration(key) === generation &&
          (!source || (source.accountId === target.accountId && source.version === target.loginVersion))
      }
      const stale = { ok: false, stale: true, message: t('群聊已更新，请核对设置后重试') } as const
      if (!before || !stillCurrent() || isClassicTarget(target) || before.room.disbandedAt !== undefined) return stale
      if (missingGroupLead(before.room, input)) {
        return { ok: false, message: t('原主控成员已离开，请重新选择 Lead 成员') }
      }
      const result = await runGroupAction<{ context: HermesGroupChatContext }>(
        target.accountId,
        target.loginVersion,
        (rpc) =>
          rpc({
            accountId: target.accountId,
            op: 'updateGroupChatContext',
            profile: target.profile,
            roomId: target.roomId,
            eventId: input.eventId || createId('gctx'),
            purpose: input.purpose,
            notes: input.notes,
            ...(input.routing !== undefined ? { routing: input.routing } : {}),
            ...(input.leadMemberId !== undefined ? { leadMemberId: input.leadMemberId } : {})
          })
      )
      const existing = get().roomsByKey[key]
      if (!existing?.state || !stillCurrent()) return stale
      if (!result.ok) return result
      const saved = result.data?.context ?? {
        ...before.context,
        purpose: input.purpose,
        notes: input.notes,
        ...(input.routing !== undefined ? { routing: input.routing } : {}),
        ...(input.leadMemberId !== undefined
          ? { leadMemberId: input.leadMemberId }
          : input.routing !== undefined && input.routing !== 'lead'
            ? { leadMemberId: undefined }
            : {})
      }
      // A newer poll may have removed the lead or committed different settings.
      if (
        missingGroupLead(existing.state.room, saved) ||
        (!sameContext(existing.state.context, before.context) && !sameContext(existing.state.context, saved))
      ) {
        void get().refreshRoom(target, { silent: true })
        return stale
      }
      const state = { ...existing.state, context: saved }
      updateRoomSnapshot(key, (prev) => ({ ...(prev ?? existing), state }))
      void get().refreshRoom(target, { silent: true })
      return result
    },

    disbandRoom: (target, cancelId) =>
      runGroupAction<{ disbanded: true; roomId: string; disbandedAt: number }>(
        target.accountId,
        target.loginVersion,
        (rpc) =>
          rpc({
            accountId: target.accountId,
            op: 'disbandGroupChat',
            profile: target.profile,
            roomId: target.roomId,
            ...(cancelId ? { cancelId } : {})
          }),
        (data) => {
          const key = groupChatKey(target.group, target.profile, target.roomId)
          syncRoomIntoDirectory(target.group, {
            roomId: target.roomId,
            profile: target.profile,
            name: '',
            members: [],
            disbandedAt: data.disbandedAt
          }, { committed: true })
          dropRoomKeys([key])
          clearSelectionIf(
            (selected) => groupChatKey(selected.group, selected.profile, selected.roomId) === key
          )
          void get().refreshDirectory(target.group, { silent: true })
        }
      ),

    reset: () => {
      for (const key of roomOwnership.keys()) bumpRoomGeneration(key)
      for (const slot of roomQueues.values()) wakeRoomSlotWaiters(slot)
      for (const dirSlot of directoryQueues.values()) {
        if (dirSlot.queued) {
          const waiters = dirSlot.queued.waiters
          dirSlot.queued = undefined
          for (const wake of waiters) wake()
        }
      }
      roomOwnership.clear()
      roomQueues.clear()
      directoryQueues.clear()
      capabilityInFlight.clear()
      capabilityRetryAfter.clear()
      seenBroadcastIdsByScope.clear()
      broadcastScopeTags.clear()
      set({
        directories: {},
        roomsByKey: {},
        liveByKey: {},
        draftsByKey: {},
        pendingSends: {},
        confirmedPendingByKey: {},
        capabilitiesByKey: {}
      })
    }
  }
})
