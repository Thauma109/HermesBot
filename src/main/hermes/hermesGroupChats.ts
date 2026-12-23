import { randomUUID } from 'node:crypto'
import type {
  HermesGroupChat,
  HermesGroupChatAttachment,
  HermesGroupChatCapabilities,
  HermesGroupChatContext,
  HermesGroupChatDownloadResult,
  HermesGroupChatDriverStatus,
  HermesGroupChatEvent,
  HermesGroupChatEventTool,
  HermesGroupChatList,
  HermesGroupChatLog,
  HermesGroupChatMember,
  HermesGroupChatMemberActivity,
  HermesGroupChatMemberTarget,
  HermesGroupChatPendingAction,
  HermesGroupChatRouting,
  HermesGroupChatSendResult,
  HermesGroupChatState,
  HermesGroupChatUploadResult,
  HermesRpcRequest
} from '@shared/ipc'
import { DashboardError, DashboardSocket, dashboardUploadTimeoutMs, type JsonRecord } from './hermesDashboard'
import { arr, count, obj, options, readWithCurrentDashboardLogin, str } from './hermesDashboardCore'
import { classicGroupChats } from './hermesClassicGroups'
import { boundDashboardNames } from './hermesStore'

const PAGE_SIZE = 100
const MAX_LOG_LIMIT = 500
const MAX_PAGES = 100
const MAX_GROUP_USER_TEXT_BYTES = 64 * 1024
const MAX_GROUP_ATTACHMENT_BYTES = 15_000_000
const MAX_GROUP_ATTACHMENTS_PER_MESSAGE = 8
const MAX_GROUP_MESSAGE_ATTACHMENT_BYTES = 25_000_000
const MAX_GROUP_ATTACHMENT_WS_FRAME_BYTES = 24 * 1024 * 1024
const GROUP_ATTACHMENT_KINDS = new Set(['image', 'pdf', 'file'])
const SHA256_HEX = /^[0-9a-f]{64}$/
const MAX_ROOM_PURPOSE_CHARS = 500
const MAX_ROOM_NOTES_BYTES = 4096
const MIN_GROUP_MEMBERS = 2
const MAX_GROUP_MEMBERS = 6
const RESERVED_GROUP_HANDLES = new Set(['all', 'everyone'])
const ROOM_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const CONTROL_CHARS = /[\x00-\x1f\x7f]/
const MESSAGE_EVENT_KINDS = new Set(['message', 'message.user', 'message.member'])
const SCHEDULED_ACTOR = /^cron(-notice)?:/
const MEMBER_ACTIVITY_STATUSES = new Set<HermesGroupChatMemberActivity['status']>(['working', 'queued', 'idle', 'blocked', 'failed'])
const PENDING_ACTION_KINDS = new Set<HermesGroupChatPendingAction['kind']>(['approval', 'retry', 'discard'])
const ROUTING_MODES = new Set<HermesGroupChatRouting>(['auto', 'everyone', 'lead'])

function unsupported(error: unknown) {
  return error instanceof DashboardError && (
    [-32601, 405, 501].includes(error.status) || error.code === 'method_not_found' || error.code === 'unsupported'
  )
}

// Some older dashboards report an unknown cross-profile scope instead of
// JSON-RPC method-not-found. A missing room on groups.log is still a real 404.
function unsupportedListing(error: unknown) {
  return unsupported(error) || (error instanceof DashboardError && (
    (error.status === 404 && !error.code) || error.status === -32602 || error.code === 'invalid_params' ||
    (error.status === 4000 && (!error.code || error.code === 'invalid_params')) ||
    (error.status === 4001 && !error.code)
  ))
}

function isFatalSocketError(error: unknown, link: { isOpen: boolean }) {
  return !link.isOpen || (error instanceof DashboardError && (
    [401, 409].includes(error.status) || error.code === 'ws-timeout'
  ))
}

function denied(error: unknown) {
  return error instanceof DashboardError && (error.status === 403 || error.code === 'permission_denied')
}

function unsupportedGroups(meta?: DashboardError['meta']) {
  return new DashboardError('当前网关版本不支持群聊操作', 501, 'group-chats-unsupported', undefined, meta)
}

function timestamp(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return
  const ms = Math.round(value < 1e12 ? value * 1000 : value)
  return ms >= 0 && Number.isFinite(new Date(ms).getTime()) ? ms : undefined
}

function requireRoomId(roomId: unknown, meta?: DashboardError['meta']): string {
  if (typeof roomId !== 'string' || roomId.startsWith('classic/') || !ROOM_ID.test(roomId)) {
    throw new DashboardError('群聊 ID 无效', 400, 'invalid_params', undefined, meta)
  }
  return roomId
}

function requireNonEmptyId(value: unknown, label: string, maxLen = 256, meta?: DashboardError['meta']): string {
  if (typeof value !== 'string') throw new DashboardError(`${label}无效`, 400, 'invalid_params', undefined, meta)
  const clean = value.trim()
  if (!clean || clean.length > maxLen || CONTROL_CHARS.test(clean)) {
    throw new DashboardError(`${label}无效`, 400, 'invalid_params', undefined, meta)
  }
  return clean
}

function requireRoomName(value: unknown): string {
  if (typeof value !== 'string') throw new DashboardError('群聊名称无效', 400, 'invalid_params')
  const clean = value.trim()
  if (!clean || clean.length > 128 || CONTROL_CHARS.test(clean)) {
    throw new DashboardError('群聊名称无效', 400, 'invalid_params')
  }
  return clean
}

function requireBoundProfile(id: string, profile: unknown, meta?: DashboardError['meta']): string {
  if (typeof profile !== 'string' || !profile.trim()) {
    throw new DashboardError('群聊所属 Bot 参数无效', 400, 'invalid_params', undefined, meta)
  }
  if (!boundDashboardNames(id).has(profile)) {
    throw new DashboardError('群聊所属的 Bot 未绑定到当前网关', 403, 'permission_denied', undefined, meta)
  }
  return profile
}

function cleanBase64(raw: string): string {
  const idx = raw.indexOf(';base64,')
  return (idx >= 0 ? raw.slice(idx + 8) : raw).replace(/\s+/g, '')
}

function decodedBase64Bytes(clean: string): number | undefined {
  if (!clean || clean.length % 4 === 1 || !/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return undefined
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0
  return Math.floor((clean.length * 3) / 4) - padding
}

function withBoundGroupSocket<T>(
  id: string,
  profile: string,
  fn: (link: DashboardSocket, assertCurrent: () => void, checkProfile: () => void) => Promise<T>,
  { reuseStatusSocket = true, unsupportedMeta }: { reuseStatusSocket?: boolean; unsupportedMeta?: DashboardError['meta'] } = {}
): Promise<T> {
  const checkProfile = () => {
    if (!boundDashboardNames(id).has(profile)) {
      throw new DashboardError('群聊所属的 Bot 未绑定到当前网关', 403, 'permission_denied', undefined, unsupportedMeta)
    }
  }
  checkProfile()
  return readWithCurrentDashboardLogin(id, async (link, assertCurrent) => {
    checkProfile()
    try {
      const result = await fn(link, assertCurrent, checkProfile)
      assertCurrent()
      checkProfile()
      return result
    } catch (error) {
      if (unsupported(error)) throw unsupportedGroups(unsupportedMeta)
      throw error
    }
  }, { reuseStatusSocket })
}

function mapMember(raw: unknown): HermesGroupChatMember | undefined {
  const member = obj(raw)
  const id = str(member.member_id).trim()
  if (!id) return undefined
  const profile = str(member.profile).trim()
  const handle = str(member.handle).trim()
  const rawDisplayName = str(member.display_name).trim()
  const name = rawDisplayName || handle || profile || id
  const rawTarget = obj(member.target)
  const targetKind: 'local' | 'peer' | undefined =
    rawTarget.kind === 'local' || rawTarget.kind === 'peer' ? rawTarget.kind : undefined
  const targetProfile = str(rawTarget.profile).trim()
  let target: HermesGroupChatMemberTarget | undefined
  if (targetKind === 'local') {
    target = { kind: 'local', ...(targetProfile ? { profile: targetProfile } : {}) }
  } else if (targetKind === 'peer') {
    const peerId = str(rawTarget.peer_id).trim()
    const installationId = str(rawTarget.installation_id).trim()
    const capabilityDigest = str(rawTarget.capability_digest).trim()
    target = {
      kind: 'peer',
      ...(targetProfile ? { profile: targetProfile } : {}),
      ...(peerId ? { peerId } : {}),
      ...(installationId ? { installationId } : {}),
      ...(capabilityDigest ? { capabilityDigest } : {})
    }
  }
  return {
    id,
    name,
    ...(rawDisplayName ? { displayName: rawDisplayName } : {}),
    ...(profile ? { profile } : {}),
    ...(handle ? { handle } : {}),
    ...(target ? { target } : {})
  }
}

function mapMembers(value: unknown): HermesGroupChatMember[] {
  return arr(value).flatMap(raw => {
    const mapped = mapMember(raw)
    return mapped ? [mapped] : []
  })
}

function mapRoom(row: JsonRecord, owner: string): HermesGroupChat {
  const roomId = str(row.room_id)
  if (!ROOM_ID.test(roomId)) throw new DashboardError('网关返回的群聊信息无效', 502)
  const updatedAt = timestamp(row.updated_at)
  const revision = count(row.revision)
  const latestSeq = count(row.latest_seq)
  const authorityEpoch = count(row.authority_epoch ?? obj(row.authority).epoch ?? obj(row.authority).authority_epoch)
  const disbandedAt = timestamp(row.disbanded_at)
  return {
    roomId,
    profile: owner,
    name: str(row.name).trim() || roomId,
    members: mapMembers(row.members),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(latestSeq !== undefined ? { latestSeq } : {}),
    ...(authorityEpoch !== undefined ? { authorityEpoch } : {}),
    ...(disbandedAt !== undefined ? { disbandedAt } : {})
  }
}

function mapContext(raw: unknown): HermesGroupChatContext | null | undefined {
  if (raw === null) return null
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const ctx = obj(raw)
  const rawRouting = str(ctx.routing).trim() as HermesGroupChatRouting
  const routing = ROUTING_MODES.has(rawRouting) ? rawRouting : undefined
  const leadMemberId = str(ctx.lead_member_id).trim() || undefined
  return {
    purpose: str(ctx.purpose),
    notes: str(ctx.notes),
    ...(routing ? { routing } : {}),
    ...(leadMemberId ? { leadMemberId } : {})
  }
}

function mapMemberActivity(raw: unknown): HermesGroupChatMemberActivity | undefined {
  const row = obj(raw)
  const memberId = str(row.member_id).trim()
  if (!memberId) return undefined
  const rawStatus = str(row.status).trim()
  const status: HermesGroupChatMemberActivity['status'] =
    MEMBER_ACTIVITY_STATUSES.has(rawStatus as HermesGroupChatMemberActivity['status'])
      ? (rawStatus as HermesGroupChatMemberActivity['status'])
      : rawStatus === 'running' || rawStatus === 'starting' || rawStatus === 'stopping'
        ? 'working'
        : 'idle'
  const profile = str(row.profile).trim()
  const phase = str(row.phase).trim()
  const toolName = str(row.tool_name || row.tool).trim()
  const summary = str(row.summary || row.detail).trim()
  return {
    memberId,
    ...(profile ? { profile } : {}),
    status,
    ...(phase ? { phase } : {}),
    ...(toolName ? { toolName } : {}),
    ...(summary ? { summary } : {})
  }
}

function mapPendingAction(raw: unknown): HermesGroupChatPendingAction | undefined {
  const row = obj(raw)
  const kind = str(row.kind).trim() as HermesGroupChatPendingAction['kind']
  if (!PENDING_ACTION_KINDS.has(kind)) return undefined
  const memberId = str(row.member_id).trim()
  const taskId = str(row.task_id).trim()
  if (!memberId || !taskId) return undefined
  const executionGeneration = count(row.execution_generation)
  if (executionGeneration === undefined || executionGeneration < 1) return undefined
  const requestId = str(row.request_id).trim()
  let approval: HermesGroupChatPendingAction['approval']
  if (row.approval && typeof row.approval === 'object' && !Array.isArray(row.approval)) {
    const app = obj(row.approval)
    const appRequestId = str(app.request_id).trim()
    const promptId = str(app.prompt_id).trim()
    const command = str(app.command).trim()
    const description = str(app.description).trim()
    const toolName = str(app.tool_name).trim()
    const choices = Array.isArray(app.choices)
      ? app.choices.filter((c): c is string => typeof c === 'string' && c.length > 0)
      : undefined
    approval = {
      ...(appRequestId ? { requestId: appRequestId } : {}),
      ...(promptId ? { promptId } : {}),
      ...(command ? { command } : {}),
      ...(description ? { description } : {}),
      ...(choices ? { choices } : {}),
      ...(toolName ? { toolName } : {})
    }
  }
  return {
    kind,
    memberId,
    taskId,
    executionGeneration,
    ...(requestId ? { requestId } : {}),
    ...(approval ? { approval } : {})
  }
}

function mapDriverStatus(raw: unknown): HermesGroupChatDriverStatus | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const ds = obj(raw)
  const working = typeof ds.working === 'boolean' ? ds.working : undefined
  const blocked = typeof ds.blocked === 'boolean' ? ds.blocked : undefined
  const memberActivity = Array.isArray(ds.member_activity)
    ? ds.member_activity.flatMap(item => {
        const mapped = mapMemberActivity(item)
        return mapped ? [mapped] : []
      })
    : undefined
  let counts: Record<string, number> | undefined
  if (ds.counts && typeof ds.counts === 'object' && !Array.isArray(ds.counts)) {
    const record: Record<string, number> = {}
    for (const [key, value] of Object.entries(ds.counts as JsonRecord)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        record[key] = value
      }
    }
    counts = record
  }
  const pendingActions = Array.isArray(ds.pending_actions)
    ? ds.pending_actions.flatMap(item => {
        const mapped = mapPendingAction(item)
        return mapped ? [mapped] : []
      })
    : undefined
  const maxRounds = ds.max_rounds === null ? null : count(ds.max_rounds)
  const maxContinues = count(ds.max_continues)
  const routingModes = Array.isArray(ds.routing_modes)
    ? ds.routing_modes.filter((mode): mode is string => typeof mode === 'string' && mode.length > 0)
    : undefined
  return {
    ...(working !== undefined ? { working } : {}),
    ...(blocked !== undefined ? { blocked } : {}),
    ...(memberActivity !== undefined ? { memberActivity } : {}),
    ...(counts !== undefined ? { counts } : {}),
    ...(pendingActions !== undefined ? { pendingActions } : {}),
    ...(maxRounds !== undefined ? { maxRounds } : {}),
    ...(maxContinues !== undefined ? { maxContinues } : {}),
    ...(routingModes !== undefined ? { routingModes } : {})
  }
}

function mapAttachments(value: unknown): HermesGroupChatAttachment[] {
  return arr(value).flatMap(raw => {
    const item = obj(raw)
    const attachmentId = str(item.attachment_id).trim()
    const name = str(item.name).split(/[\\/]/).pop()?.trim() || ''
    if (!attachmentId && !name) return []
    const kind = str(item.kind).trim() || 'file'
    const mime = str(item.mime || item.mime_type).trim() || 'application/octet-stream'
    const size = count(item.size)
    return [{
      attachmentId,
      kind,
      name,
      mime,
      ...(size !== undefined ? { size } : {})
    }]
  })
}

function mapEventTools(value: unknown): HermesGroupChatEventTool[] {
  return arr(value).flatMap(raw => {
    const item = obj(raw)
    const name = str(item.name || item.tool_name).trim()
    if (!name) return []
    const id = str(item.id || item.tool_id || item.tool_call_id).trim()
    const status = str(item.status).trim()
    const summary = str(item.summary || item.detail).trim()
    return [{
      ...(id ? { id } : {}),
      name,
      ...(status ? { status } : {}),
      ...(summary ? { summary } : {})
    }]
  })
}

function mapEvent(event: JsonRecord, seq: number): HermesGroupChatEvent {
  const kind = str(event.kind)
  const eventId = str(event.event_id).trim() || undefined
  const actor = obj(event.actor)
  const payload = obj(event.payload)
  const rawActorKind = str(actor.kind)
  const actorKind: HermesGroupChatEvent['actorKind'] =
    rawActorKind === 'user' || rawActorKind === 'member' || rawActorKind === 'system'
      ? rawActorKind
      : kind === 'message.user'
        ? 'user'
        : kind === 'message.member'
          ? 'member'
          : undefined
  const isMessage = MESSAGE_EVENT_KINDS.has(kind)
  const actorId = str(actor.id).trim()
  const memberId = actorKind === 'member'
    ? (actorId || str(payload.member_id).trim() || undefined)
    : (str(payload.member_id).trim() || undefined)
  const author = isMessage
    ? (str(actor.display_name).trim() || (actorKind !== 'member' && actorId === 'desktop' ? '我' : actorId) || (actorKind === 'member' ? 'Bot' : '用户'))
    : (str(actor.display_name).trim() || actorId || undefined)
  const createdAt = timestamp(event.created_at)
  const scheduled = kind === 'message.user' && SCHEDULED_ACTOR.test(actorId) ? true : undefined
  const threadId = str(payload.thread_id).trim() || undefined
  const text = isMessage ? (str(payload.text) || str(payload.content) || undefined) : undefined
  const attachments = isMessage ? mapAttachments(payload.attachments) : []
  const tools = kind === 'turn.tools' || Array.isArray(payload.tools) ? mapEventTools(payload.tools) : []
  const messageEventId = str(payload.message_event_id).trim() || undefined
  const routedMemberIds = Array.isArray(payload.member_ids)
    ? payload.member_ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
    : undefined
  const routedEveryone = typeof payload.everyone === 'boolean' ? payload.everyone : undefined
  const discussionEventId = str(payload.discussion_event_id).trim() || undefined
  const activityStatus = str(payload.status).trim() || undefined
  const messageCount = count(payload.message_count)
  const eventMembers = Array.isArray(payload.members) ? mapMembers(payload.members) : undefined
  const previousMembers = Array.isArray(payload.previous_members) ? mapMembers(payload.previous_members) : undefined
  const reason = str(payload.reason || payload.reason_code).trim() || undefined
  const error = str(payload.error).trim() || undefined

  return {
    seq,
    ...(eventId ? { eventId } : {}),
    kind,
    ...(author ? { author } : {}),
    ...(actorKind ? { actorKind } : {}),
    ...(memberId ? { memberId } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(threadId ? { threadId } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(scheduled ? { scheduled } : {}),
    ...(attachments.length ? { attachments } : {}),
    ...(tools.length ? { tools } : {}),
    ...(messageEventId ? { messageEventId } : {}),
    ...(routedMemberIds ? { routedMemberIds } : {}),
    ...(routedEveryone !== undefined ? { routedEveryone } : {}),
    ...(discussionEventId ? { discussionEventId } : {}),
    ...(activityStatus ? { activityStatus } : {}),
    ...(messageCount !== undefined ? { messageCount } : {}),
    ...(eventMembers ? { members: eventMembers } : {}),
    ...(previousMembers ? { previousMembers } : {}),
    ...(reason ? { reason } : {}),
    ...(error ? { error } : {})
  }
}

export function getGroupChatCapabilities(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'getGroupChatCapabilities' }>
): Promise<HermesGroupChatCapabilities> {
  const profile = req.profile !== undefined
    ? requireBoundProfile(id, req.profile)
    : requireBoundProfile(id, options(id).profile)
  return withBoundGroupSocket(id, profile, async link => {
    const raw = await link.call('groups.capabilities', { profile })
    const maxLogLimit = count(raw.max_log_limit)
    return {
      driver: raw.driver === true,
      persistentProcess: raw.persistent_process === true,
      methods: arr(raw.methods).filter((item): item is string => typeof item === 'string' && item.length > 0),
      features: arr(raw.features).filter((item): item is string => typeof item === 'string' && item.length > 0),
      seatableProfiles: arr(raw.seatable_profiles).filter((item): item is string => typeof item === 'string' && item.length > 0),
      ...(maxLogLimit !== undefined ? { maxLogLimit } : {})
    }
  })
}

export function listGroupChats(id: string): Promise<HermesGroupChatList> {
  return readWithCurrentDashboardLogin(id, async (link, assertCurrent) => {
    const profiles = boundDashboardNames(id)
    const rooms = new Map<string, HermesGroupChat>()
    const unread = new Set<string>()
    let pages = 0
    let classicOnly = false
    let scoped = false
    let classicUnread = false
    let classicRooms: HermesGroupChat[] | undefined

    async function readPages(method: 'groups.list_all' | 'groups.list', profile: string) {
      let offset = 0
      for (;;) {
        assertCurrent()
        if (!boundDashboardNames(id).has(profile)) throw new DashboardError('群聊所属的 Bot 已变更，请刷新', 409)
        if (++pages > MAX_PAGES) throw new DashboardError('群聊列表过长，请刷新后重试', 502)
        const page = await link.call(method, { profile, limit: PAGE_SIZE, offset })
        if (!Array.isArray(page.rooms)) throw new DashboardError('网关返回的群聊列表无效', 502)
        for (const name of arr(page.unread_profiles)) {
          if (typeof name === 'string' && profiles.has(name)) unread.add(name)
        }
        for (const raw of page.rooms) {
          const row = obj(raw)
          const owner = method === 'groups.list' && row.profile == null ? profile : str(row.profile)
          if (!profiles.has(owner) || (method === 'groups.list' && owner !== profile)) continue
          const roomId = str(row.room_id)
          if (!ROOM_ID.test(roomId)) continue
          const key = JSON.stringify([owner, roomId])
          if (row.disbanded_at != null) {
            rooms.delete(key)
            continue
          }
          if (!rooms.has(key)) rooms.set(key, mapRoom(row, owner))
        }
        if (page.next_offset == null) return
        const next = count(page.next_offset)
        if (next === undefined || next <= offset) throw new DashboardError('网关返回的群聊分页位置无效', 502)
        offset = next
      }
    }

    try {
      await readPages('groups.list_all', options(id).profile)
    } catch (error) {
      // A failed page is not a capability probe. Never mix two pagination schemes.
      if (pages !== 1) throw error
      // A profile-scoped connection cannot enumerate the host. It may
      // still list that profile's own rooms, but must not probe siblings.
      scoped = denied(error)
      if (!scoped && !unsupportedListing(error)) throw error
      let completed = false
      let failure: unknown
      for (const profile of scoped ? [options(id).profile] : profiles) {
        try {
          await readPages('groups.list', profile)
          completed = true
        } catch (partError) {
          assertCurrent()
          if (isFatalSocketError(partError, link)) throw partError
          if (scoped) throw partError
          if (denied(partError)) {
            for (const [key, room] of rooms) if (room.profile === profile) rooms.delete(key)
          } else unread.add(profile)
          if (!failure || unsupportedListing(failure) || denied(partError)) failure = partError
        }
      }
      if (!completed && !rooms.size) {
        if (!unsupportedListing(failure)) throw failure
        classicOnly = true
        unread.clear()
      }
    }

    // Live rooms and older Desktop mirrors can coexist. A profile-scoped
    // connection never fetches the default profile on another login.
    if (!scoped && profiles.has('default') && boundDashboardNames(id).has('default')) {
      assertCurrent()
      try {
        const snapshot = await link.call('profiles.list', { include_sessions: false })
        if (!Array.isArray(snapshot.profiles)) throw new DashboardError('群聊同步资料格式无效', 502)
        classicRooms = classicGroupChats(snapshot)
      } catch (error) {
        if (classicOnly) throw unsupported(error) ? unsupportedGroups() : error
        if (isFatalSocketError(error, link)) throw error
        classicUnread = !unsupported(error) && !denied(error)
      }
    }
    if (classicOnly && !rooms.size && !classicRooms) throw unsupportedGroups()
    for (const room of classicRooms ?? []) rooms.set(room.roomId, room)
    const current = boundDashboardNames(id)
    return {
      ...(classicUnread && { classicUnread }),
      rooms: [...rooms.values()].filter(room => current.has(room.profile)),
      unreadProfiles: [...unread].filter(profile => current.has(profile))
    }
  }, { reuseStatusSocket: true })
}

export function getGroupChatState(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'getGroupChatState' }>
): Promise<HermesGroupChatState> {
  const roomId = requireRoomId(req.roomId)
  const profile = requireBoundProfile(id, req.profile)
  return withBoundGroupSocket(id, profile, async link => {
    const raw = await link.call('groups.state', {
      profile,
      room_id: roomId,
      ...(req.includeDisbanded === true ? { include_disbanded: true } : {})
    })
    if (raw.profile !== undefined && raw.profile !== profile) {
      throw new DashboardError('网关返回了其他群聊的状态', 502)
    }
    const roomRow = obj(raw.room)
    if (roomRow.room_id !== roomId || (roomRow.profile !== undefined && roomRow.profile !== profile)) {
      throw new DashboardError('网关返回了其他群聊的状态', 502)
    }
    const room = mapRoom(roomRow, profile)
    const context = mapContext(raw.context)
    const driverStatus = mapDriverStatus(raw.driver_status)
    return {
      room,
      ...(context !== undefined ? { context } : {}),
      ...(typeof raw.change_events === 'boolean' ? { changeEvents: raw.change_events } : {}),
      ...(driverStatus !== undefined ? { driverStatus } : {})
    }
  })
}

function messageText(payload: JsonRecord) {
  const text = str(payload.text) || str(payload.content)
  const attachments = arr(payload.attachments).map(raw => {
    const name = str(obj(raw).name).split(/[\\/]/).pop()?.trim()
    return name ? '[附件] ' + name : '[附件]'
  })
  return [text, ...attachments].filter(Boolean).join('\n')
}

function assertGroupScope(row: JsonRecord, profile: string, roomId: string) {
  if ((row.room_id !== undefined && row.room_id !== roomId) || (row.profile !== undefined && row.profile !== profile)) {
    throw new DashboardError('网关返回了其他群聊的记录', 502)
  }
}

function mapLog(page: JsonRecord, profile: string, roomId: string, since: number): HermesGroupChatLog {
  assertGroupScope(page, profile, roomId)
  if (!Array.isArray(page.events)) throw new DashboardError('网关返回的群聊记录无效', 502)
  const messages: HermesGroupChatLog['messages'] = []
  const events: HermesGroupChatEvent[] = []
  let cursor = since
  for (const raw of page.events) {
    const event = obj(raw)
    assertGroupScope(event, profile, roomId)
    const seq = count(event.seq)
    if (seq !== undefined && seq <= since) continue
    if (seq !== cursor + 1) throw new DashboardError('群聊记录不连续，请刷新后重试', 502)
    cursor = seq
    events.push(mapEvent(event, seq))
    if (!MESSAGE_EVENT_KINDS.has(str(event.kind))) continue
    const actor = obj(event.actor)
    const actorId = str(actor.id)
    const member = actor.kind === 'member' || event.kind === 'message.member'
    const author = str(actor.display_name).trim() || (!member && actorId === 'desktop' ? '我' : actorId) || (member ? 'Bot' : '用户')
    const text = messageText(obj(event.payload))
    if (text) messages.push({
      seq, author, ...(member && actorId ? { memberId: actorId } : {}), text, createdAt: timestamp(event.created_at)
    })
  }
  const hasMore = page.has_more === true
  if (hasMore && cursor === since) throw new DashboardError('群聊记录分页没有推进，请刷新后重试', 502)
  return {
    messages,
    events,
    cursor,
    hasMore,
    epoch: count(obj(page.authority).epoch ?? page.authority_epoch ?? obj(page.authority).authority_epoch)
  }
}

export function getGroupChatLog(id: string, req: Extract<HermesRpcRequest, { op: 'getGroupChatLog' }>): Promise<HermesGroupChatLog> {
  const { profile, roomId, sinceSeq = 0, limit = PAGE_SIZE, includeDisbanded } = req
  if (typeof roomId !== 'string' || roomId.startsWith('classic/') || !ROOM_ID.test(roomId) ||
      count(sinceSeq) === undefined || count(limit) === undefined || limit < 1 || limit > MAX_LOG_LIMIT ||
      typeof profile !== 'string' || !profile.trim()) {
    throw new DashboardError('群聊记录请求参数无效', 400)
  }
  requireBoundProfile(id, profile)
  return withBoundGroupSocket(id, profile, async link => {
    const page = await link.call('groups.log', {
      profile,
      room_id: roomId,
      since_seq: sinceSeq,
      limit,
      ...(includeDisbanded === true ? { include_disbanded: true } : {})
    })
    return mapLog(page, profile, roomId, sinceSeq)
  })
}

function resolveGroupAttachmentKind(rawKind: unknown, mime: string, meta?: DashboardError['meta']): 'image' | 'pdf' | 'file' {
  const kind = requireNonEmptyId(rawKind, '附件类型', 64, meta).toLowerCase()
  if (!GROUP_ATTACHMENT_KINDS.has(kind)) {
    throw new DashboardError('附件类型无效', 400, 'invalid_params', undefined, meta)
  }
  const normalizedMime = mime.toLowerCase()
  if (normalizedMime === 'application/pdf') return 'pdf'
  if (normalizedMime.startsWith('image/')) return 'image'
  if (kind === 'image' || kind === 'pdf') {
    throw new DashboardError('附件类型与 MIME 类型不匹配', 400, 'invalid_params', undefined, meta)
  }
  return 'file'
}

export function sendGroupChatMessage(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'sendGroupChatMessage' }>
): Promise<HermesGroupChatSendResult> {
  const notAdmitted = { admitted: false as const }
  const roomId = requireRoomId(req.roomId, notAdmitted)
  const profile = requireBoundProfile(id, req.profile, notAdmitted)
  const eventId = requireNonEmptyId(req.eventId, '消息事件 ID', 128, notAdmitted)
  if (typeof req.text !== 'string' || Buffer.byteLength(req.text, 'utf8') > MAX_GROUP_USER_TEXT_BYTES) {
    throw new DashboardError('群聊消息内容无效或超过长度上限', 400, 'invalid_params', undefined, notAdmitted)
  }
  const threadId = req.threadId !== undefined
    ? requireNonEmptyId(req.threadId, '会话线程 ID', 128, notAdmitted)
    : eventId
  const rawAttachments = req.attachments ?? []
  if (!Array.isArray(rawAttachments) || rawAttachments.length > MAX_GROUP_ATTACHMENTS_PER_MESSAGE) {
    throw new DashboardError(`单条群聊消息最多附带 ${MAX_GROUP_ATTACHMENTS_PER_MESSAGE} 个附件`, 400, 'invalid_params', undefined, notAdmitted)
  }
  let totalAttachmentBytes = 0
  const attachments: JsonRecord[] = rawAttachments.map(item => {
    const attachmentId = requireNonEmptyId(item?.attachmentId, '附件 ID', 128, notAdmitted)
    const name = requireNonEmptyId(item?.name, '附件名称', 256, notAdmitted)
    const mime = requireNonEmptyId(item?.mime, '附件 MIME 类型', 128, notAdmitted)
    const kind = resolveGroupAttachmentKind(item?.kind, mime, notAdmitted)
    const size = count(item?.size)
    if (size === undefined || size < 1 || size > MAX_GROUP_ATTACHMENT_BYTES) {
      throw new DashboardError('附件大小参数无效', 400, 'invalid_params', undefined, notAdmitted)
    }
    totalAttachmentBytes += size
    return {
      attachment_id: attachmentId,
      kind,
      name,
      mime,
      size
    }
  })
  if (totalAttachmentBytes > MAX_GROUP_MESSAGE_ATTACHMENT_BYTES) {
    throw new DashboardError('单条群聊消息附件总大小超过 25 MB 上限', 413, 'attachment_too_large', undefined, notAdmitted)
  }
  if (!req.text.trim() && attachments.length === 0) {
    throw new DashboardError('请输入群聊消息内容或添加附件', 400, 'invalid_params', undefined, notAdmitted)
  }

  return withBoundGroupSocket(id, profile, async link => {
    const payload: JsonRecord = {
      text: req.text,
      thread_id: threadId,
      ...(attachments.length ? { attachments } : {})
    }
    try {
      const res = await link.call('groups.send', {
        profile,
        room_id: roomId,
        event_id: eventId,
        payload
      })
      const event = obj(res.event)
      assertGroupScope(res, profile, roomId)
      assertGroupScope(event, profile, roomId)
      // Echoes are optional. Check them before unlocking a rejected draft too.
      // The server's event_id can differ from our client_event_id.
      const mismatchedId = [res, event, obj(event.payload)].some(row =>
        (row.client_event_id !== undefined && row.client_event_id !== eventId) ||
        (row.thread_id !== undefined && row.thread_id !== threadId)
      )
      const actor = obj(event.actor)
      if (mismatchedId || (event.kind !== undefined && event.kind !== 'message.user' && event.kind !== 'message') ||
          (actor.kind !== undefined && actor.kind !== 'user') || SCHEDULED_ACTOR.test(str(actor.id).trim())) {
        throw new DashboardError('网关返回了其他群聊消息的发送结果', 502)
      }
      if (res.admitted === false && res.accepted !== true) {
        throw new DashboardError('网关未受理该群聊消息，请重试', 502, undefined, undefined, notAdmitted)
      }
      if (res.accepted !== true || res.ok === false || res.success === false || res.admitted === false || res.error) {
        throw new DashboardError('网关未确认该群聊消息发送结果', 502)
      }
      const eventSeq = count(event.seq)
      return {
        accepted: true,
        clientEventId: eventId,
        ...(typeof res.driver_started === 'boolean' ? { driverStarted: res.driver_started } : {}),
        ...(eventSeq !== undefined ? { event: mapEvent(event, eventSeq) } : {})
      }
    } catch (error) {
      if (error instanceof DashboardError && (error.meta?.admitted === false || error.status === 4123 || error.status === 5124)) {
        if (error.meta?.admitted === false) throw error
        throw new DashboardError(
          error.message,
          error.status,
          error.code,
          error.sessionId,
          { ...error.meta, admitted: false },
          error.socketTokenExpired
        )
      }
      throw error
    }
  }, { unsupportedMeta: notAdmitted })
}

export function uploadGroupChatAttachment(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'uploadGroupChatAttachment' }>
): Promise<HermesGroupChatUploadResult> {
  const roomId = requireRoomId(req.roomId)
  const profile = requireBoundProfile(id, req.profile)
  const uploadId = requireNonEmptyId(req.uploadId, '上传 ID', 128)
  const name = requireNonEmptyId(req.name, '附件名称', 256)
  const mime = requireNonEmptyId(req.mime, '附件 MIME 类型', 128)
  const kind = resolveGroupAttachmentKind(req.kind, mime)
  if (typeof req.dataBase64 !== 'string') {
    throw new DashboardError('附件内容无效', 400, 'invalid_params')
  }
  const clean = cleanBase64(req.dataBase64)
  const bytes = decodedBase64Bytes(clean)
  if (bytes === undefined || bytes <= 0) {
    throw new DashboardError('附件 Base64 数据无效', 400, 'invalid_params')
  }
  if (bytes > MAX_GROUP_ATTACHMENT_BYTES) {
    throw new DashboardError('群聊附件超过 15 MB 大小上限', 413, 'attachment_too_large')
  }

  const uploadTimeoutMs = bytes > 512 * 1024 ? dashboardUploadTimeoutMs(bytes) : 60_000
  return withBoundGroupSocket(id, profile, async link => {
    const res = await link.call('groups.attachment.upload', {
      profile,
      room_id: roomId,
      upload_id: uploadId,
      kind,
      name,
      mime,
      data_base64: clean
    }, uploadTimeoutMs, MAX_GROUP_ATTACHMENT_WS_FRAME_BYTES)
    const attachmentId = str(res.attachment_id).trim()
    if (!attachmentId) throw new DashboardError('网关未返回有效的群聊附件 ID', 502)
    const size = count(res.size)
    const sha256 = str(res.sha256).trim()
    return {
      attachmentId,
      kind: str(res.kind).trim() || kind,
      name: str(res.name).trim() || name,
      mime: str(res.mime).trim() || mime,
      ...(size !== undefined ? { size } : {}),
      ...(sha256 ? { sha256 } : {})
    }
  })
}

export function downloadGroupChatAttachment(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'downloadGroupChatAttachment' }>
): Promise<HermesGroupChatDownloadResult> {
  const roomId = requireRoomId(req.roomId)
  const profile = requireBoundProfile(id, req.profile)
  const eventId = requireNonEmptyId(req.eventId, '消息事件 ID', 128)
  const attachmentId = requireNonEmptyId(req.attachmentId, '附件 ID', 128)

  return withBoundGroupSocket(id, profile, async link => {
    const res = await link.call('groups.attachment.download', {
      profile,
      room_id: roomId,
      event_id: eventId,
      attachment_id: attachmentId
    }, dashboardUploadTimeoutMs(MAX_GROUP_ATTACHMENT_BYTES))
    const rawData = str(res.data_base64)
    const clean = cleanBase64(rawData)
    const bytes = decodedBase64Bytes(clean)
    if (bytes === undefined || bytes <= 0) {
      throw new DashboardError('网关返回的群聊附件数据无效', 502)
    }
    if (bytes > MAX_GROUP_ATTACHMENT_BYTES) {
      throw new DashboardError('群聊附件超过 15 MB 下载上限', 413, 'attachment_too_large')
    }
    const size = count(res.size)
    const safeName = str(res.name).trim().replace(/[\\/]+/g, '_') || 'attachment'
    return {
      attachmentId: str(res.attachment_id).trim() || attachmentId,
      kind: str(res.kind).trim() || 'file',
      name: safeName,
      mime: str(res.mime).trim() || 'application/octet-stream',
      ...(size !== undefined ? { size } : {}),
      dataBase64: clean
    }
  })
}

export function stopGroupChat(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'stopGroupChat' }>
): Promise<{ cancelled: number }> {
  const roomId = requireRoomId(req.roomId)
  const profile = requireBoundProfile(id, req.profile)
  const cancelId = req.cancelId !== undefined
    ? requireNonEmptyId(req.cancelId, '取消标识', 128)
    : randomUUID()
  return withBoundGroupSocket(id, profile, async link => {
    const res = await link.call('groups.stop', {
      profile,
      room_id: roomId,
      cancel_id: cancelId
    })
    const cancelled = count(res.cancelled)
    if (cancelled === undefined) throw new DashboardError('网关未确认群聊停止结果', 502)
    return { cancelled }
  })
}

export function continueGroupChat(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'continueGroupChat' }>
): Promise<{ continued: boolean; event?: HermesGroupChatEvent }> {
  const roomId = requireRoomId(req.roomId)
  const profile = requireBoundProfile(id, req.profile)
  const discussionEventId = requireNonEmptyId(req.discussionEventId, '讨论事件 ID', 128)
  return withBoundGroupSocket(id, profile, async link => {
    const res = await link.call('groups.continue', {
      profile,
      room_id: roomId,
      discussion_event_id: discussionEventId
    })
    const rawEvent = res.event && typeof res.event === 'object' && !Array.isArray(res.event) ? obj(res.event) : undefined
    const seq = rawEvent ? count(rawEvent.seq) : undefined
    return {
      continued: res.continued !== false,
      ...(rawEvent && seq !== undefined ? { event: mapEvent(rawEvent, seq) } : {})
    }
  })
}

export function retryGroupChatTask(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'retryGroupChatTask' }>
): Promise<{
  retried: boolean
  task: {
    roomId: string
    taskId: string
    threadId: string
    turnId: string
    status: string
    executionGeneration: number
    cancelGeneration: number
  }
}> {
  const roomId = requireRoomId(req.roomId)
  const profile = requireBoundProfile(id, req.profile)
  const taskId = requireNonEmptyId(req.taskId, '任务 ID', 128)
  const memberId = requireNonEmptyId(req.memberId, '成员 ID', 128)
  const executionGeneration = count(req.executionGeneration)
  if (executionGeneration === undefined || executionGeneration < 1) {
    throw new DashboardError('任务执行代次无效', 400, 'invalid_params')
  }
  return withBoundGroupSocket(id, profile, async link => {
    const res = await link.call('groups.retry', {
      profile,
      room_id: roomId,
      task_id: taskId,
      member_id: memberId,
      execution_generation: executionGeneration
    })
    const task = obj(res.task)
    return {
      retried: res.retried !== false,
      task: {
        roomId: str(task.room_id) || roomId,
        taskId: str(task.task_id) || taskId,
        threadId: str(task.thread_id),
        turnId: str(task.turn_id),
        status: str(task.status),
        executionGeneration: count(task.execution_generation) ?? 0,
        cancelGeneration: count(task.cancel_generation) ?? 0
      }
    }
  })
}

export function approveGroupChatAction(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'approveGroupChatAction' }>
): Promise<{ approved: boolean; result?: unknown }> {
  const roomId = requireRoomId(req.roomId)
  const profile = requireBoundProfile(id, req.profile)
  const memberId = requireNonEmptyId(req.memberId, '成员 ID', 128)
  const taskId = requireNonEmptyId(req.taskId, '任务 ID', 128)
  const requestId = requireNonEmptyId(req.requestId, '审批请求 ID', 128)
  const executionGeneration = count(req.executionGeneration)
  if (executionGeneration === undefined || executionGeneration < 1) {
    throw new DashboardError('任务执行代次无效', 400, 'invalid_params')
  }
  if (req.choice !== 'once' && req.choice !== 'deny') {
    throw new DashboardError('审批选项无效', 400, 'invalid_params')
  }
  return withBoundGroupSocket(id, profile, async link => {
    const res = await link.call('groups.approve', {
      profile,
      room_id: roomId,
      member_id: memberId,
      task_id: taskId,
      execution_generation: executionGeneration,
      request_id: requestId,
      choice: req.choice
    })
    return {
      approved: res.approved !== false,
      ...(res.result !== undefined ? { result: res.result } : {})
    }
  })
}

type GroupMemberInput = {
  memberId: string
  profile?: string
  handle: string
  displayName?: string
  target?: HermesGroupChatMemberTarget
}

function validateAndSerializeMembers(rawMembers: unknown, requireProfileForAll: boolean): JsonRecord[] {
  if (!Array.isArray(rawMembers) || rawMembers.length < MIN_GROUP_MEMBERS || rawMembers.length > MAX_GROUP_MEMBERS) {
    throw new DashboardError(`群聊成员数量须为 ${MIN_GROUP_MEMBERS}–${MAX_GROUP_MEMBERS} 人`, 400, 'invalid_params')
  }
  const seenIds = new Set<string>()
  const seenHandles = new Set<string>()
  return rawMembers.map(raw => {
    const item = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Partial<GroupMemberInput>
    const memberId = requireNonEmptyId(item.memberId, '成员 ID', 128)
    const idKey = memberId.toLowerCase()
    if (seenIds.has(idKey)) throw new DashboardError('群聊成员 ID 不能重复', 400, 'invalid_params')
    seenIds.add(idKey)

    const handle = requireNonEmptyId(item.handle, '成员代号', 64)
    if (/\s/.test(handle) || handle.startsWith('@')) {
      throw new DashboardError('成员代号不能包含空格或 @ 前缀', 400, 'invalid_params')
    }
    const handleKey = handle.toLowerCase()
    if (RESERVED_GROUP_HANDLES.has(handleKey)) {
      throw new DashboardError(`成员代号不能使用保留词 ${handle}`, 400, 'invalid_params')
    }
    if (seenHandles.has(handleKey)) {
      throw new DashboardError('群聊成员代号不能重复', 400, 'invalid_params')
    }
    seenHandles.add(handleKey)

    let target: JsonRecord | undefined
    if (item.target !== undefined) {
      if (!item.target || typeof item.target !== 'object' || Array.isArray(item.target) ||
          (item.target.kind !== 'local' && item.target.kind !== 'peer')) {
        throw new DashboardError('成员目标配置无效', 400, 'invalid_params')
      }
      const targetProfile = item.target.profile !== undefined
        ? requireNonEmptyId(item.target.profile, '成员目标 Profile', 64)
        : undefined
      if (item.target.kind === 'peer') {
        const peerId = item.target.peerId !== undefined
          ? requireNonEmptyId(item.target.peerId, '跨网关成员 Peer ID', 128)
          : undefined
        const installationId = item.target.installationId !== undefined
          ? requireNonEmptyId(item.target.installationId, '跨网关成员安装 ID', 128)
          : undefined
        let capabilityDigest: string | undefined
        if (item.target.capabilityDigest !== undefined) {
          if (typeof item.target.capabilityDigest !== 'string') {
            throw new DashboardError('跨网关成员能力摘要无效', 400, 'invalid_params')
          }
          capabilityDigest = item.target.capabilityDigest.trim()
          if (!SHA256_HEX.test(capabilityDigest)) {
            throw new DashboardError('跨网关成员能力摘要无效', 400, 'invalid_params')
          }
        }
        target = {
          kind: 'peer',
          ...(targetProfile ? { profile: targetProfile } : {}),
          ...(peerId ? { peer_id: peerId } : {}),
          ...(installationId ? { installation_id: installationId } : {}),
          ...(capabilityDigest ? { capability_digest: capabilityDigest } : {})
        }
      } else {
        target = { kind: 'local', ...(targetProfile ? { profile: targetProfile } : {}) }
      }
    }

    const isPeer = target?.kind === 'peer'
    const profile = item.profile !== undefined && item.profile !== ''
      ? requireNonEmptyId(item.profile, '成员 Profile', 64)
      : undefined
    const resolvedProfile = profile || (typeof target?.profile === 'string' ? target.profile : undefined)
    if ((requireProfileForAll || !isPeer) && !resolvedProfile) {
      throw new DashboardError('本地群聊成员缺少所属 Profile', 400, 'invalid_params')
    }
    if (!target && resolvedProfile && requireProfileForAll) {
      target = { kind: 'local', profile: resolvedProfile }
    }

    const displayName = item.displayName !== undefined && item.displayName.trim()
      ? requireNonEmptyId(item.displayName, '成员显示名', 128)
      : undefined

    return {
      member_id: memberId,
      ...(resolvedProfile ? { profile: resolvedProfile } : {}),
      handle,
      ...(displayName ? { display_name: displayName } : {}),
      ...(target ? { target } : {})
    }
  })
}

export function createGroupChat(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'createGroupChat' }>
): Promise<{ room: HermesGroupChat }> {
  const profile = req.profile !== undefined
    ? requireBoundProfile(id, req.profile)
    : requireBoundProfile(id, options(id).profile)
  const roomId = requireRoomId(req.roomId)
  const name = requireRoomName(req.name)
  const serializedMembers = validateAndSerializeMembers(req.members, true)

  return withBoundGroupSocket(id, profile, async link => {
    const res = await link.call('groups.create', {
      profile,
      room_id: roomId,
      name,
      members: serializedMembers
    })
    const roomRow = obj(res.room)
    const roomProfile = str(roomRow.profile).trim()
    if (roomRow.room_id !== roomId || (roomProfile && roomProfile !== profile)) {
      throw new DashboardError('网关返回的群聊创建结果无效', 502)
    }
    return { room: mapRoom(roomRow, profile) }
  })
}

export function renameGroupChat(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'renameGroupChat' }>
): Promise<{ room: HermesGroupChat }> {
  const roomId = requireRoomId(req.roomId)
  const profile = requireBoundProfile(id, req.profile)
  const eventId = requireNonEmptyId(req.eventId, '重命名事件 ID', 128)
  const name = requireRoomName(req.name)

  return withBoundGroupSocket(id, profile, async link => {
    const res = await link.call('groups.rename', {
      profile,
      room_id: roomId,
      event_id: eventId,
      name
    })
    const roomRow = obj(res.room)
    const roomProfile = str(roomRow.profile).trim()
    if (roomRow.room_id !== roomId || (roomProfile && roomProfile !== profile)) {
      throw new DashboardError('网关返回的群聊重命名结果无效', 502)
    }
    return { room: mapRoom(roomRow, profile) }
  })
}

export function updateGroupChatMembers(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'updateGroupChatMembers' }>
): Promise<{ room: HermesGroupChat }> {
  const roomId = requireRoomId(req.roomId)
  const profile = requireBoundProfile(id, req.profile)
  const eventId = requireNonEmptyId(req.eventId, '成员变更事件 ID', 128)
  const expectedRevision = count(req.expectedRevision)
  if (expectedRevision === undefined) {
    throw new DashboardError('群聊版本号无效', 400, 'invalid_params')
  }
  const serializedMembers = validateAndSerializeMembers(req.members, false)

  return withBoundGroupSocket(id, profile, async link => {
    const res = await link.call('groups.members.update', {
      profile,
      room_id: roomId,
      event_id: eventId,
      expected_revision: expectedRevision,
      members: serializedMembers
    })
    const roomRow = obj(res.room)
    const roomProfile = str(roomRow.profile).trim()
    if (roomRow.room_id !== roomId || (roomProfile && roomProfile !== profile)) {
      throw new DashboardError('网关返回的群聊成员更新结果无效', 502)
    }
    return { room: mapRoom(roomRow, profile) }
  })
}

export function updateGroupChatContext(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'updateGroupChatContext' }>
): Promise<{ context: HermesGroupChatContext }> {
  const roomId = requireRoomId(req.roomId)
  const profile = requireBoundProfile(id, req.profile)
  const eventId = requireNonEmptyId(req.eventId, '设置更新事件 ID', 128)
  if (typeof req.purpose !== 'string' || req.purpose.length > MAX_ROOM_PURPOSE_CHARS) {
    throw new DashboardError(`群聊目标不能超过 ${MAX_ROOM_PURPOSE_CHARS} 字`, 400, 'invalid_params')
  }
  if (typeof req.notes !== 'string' || Buffer.byteLength(req.notes, 'utf8') > MAX_ROOM_NOTES_BYTES) {
    throw new DashboardError(`群聊共享笔记不能超过 ${MAX_ROOM_NOTES_BYTES} 字节`, 400, 'invalid_params')
  }
  if (req.routing !== undefined && !ROUTING_MODES.has(req.routing)) {
    throw new DashboardError('群聊路由模式无效', 400, 'invalid_params')
  }
  if (req.leadMemberId !== undefined) {
    if (typeof req.leadMemberId !== 'string' || req.leadMemberId.length > 128 || CONTROL_CHARS.test(req.leadMemberId)) {
      throw new DashboardError('主责成员 ID 无效', 400, 'invalid_params')
    }
    if (req.routing === 'lead' && !req.leadMemberId.trim()) {
      throw new DashboardError('主责路由模式需要指定主责成员', 400, 'invalid_params')
    }
  } else if (req.routing === 'lead') {
    throw new DashboardError('主责路由模式需要指定主责成员', 400, 'invalid_params')
  }

  return withBoundGroupSocket(id, profile, async link => {
    const res = await link.call('groups.context', {
      profile,
      room_id: roomId,
      event_id: eventId,
      purpose: req.purpose,
      notes: req.notes,
      ...(req.routing !== undefined ? { routing: req.routing } : {}),
      ...(req.leadMemberId !== undefined ? { lead_member_id: req.leadMemberId } : {})
    })
    const ctxSource = res.context && typeof res.context === 'object' && !Array.isArray(res.context)
      ? res.context
      : res
    const mapped = mapContext(ctxSource)
    return {
      context: mapped ?? {
        purpose: req.purpose,
        notes: req.notes,
        ...(req.routing ? { routing: req.routing } : {}),
        ...(req.leadMemberId?.trim() ? { leadMemberId: req.leadMemberId.trim() } : {})
      }
    }
  })
}

export function disbandGroupChat(
  id: string,
  req: Extract<HermesRpcRequest, { op: 'disbandGroupChat' }>
): Promise<{ disbanded: true; roomId: string; disbandedAt: number }> {
  const roomId = requireRoomId(req.roomId)
  const profile = requireBoundProfile(id, req.profile)
  const cancelId = req.cancelId !== undefined
    ? requireNonEmptyId(req.cancelId, '取消标识', 128)
    : randomUUID()
  return withBoundGroupSocket(id, profile, async link => {
    const res = await link.call('groups.disband', {
      profile,
      room_id: roomId,
      cancel_id: cancelId
    })
    const tombstone = obj(res.tombstone)
    const tombstoneProfile = str(tombstone.profile).trim()
    const disbandedAt = timestamp(tombstone.disbanded_at)
    if (res.disbanded === false || tombstone.room_id !== roomId || (tombstoneProfile && tombstoneProfile !== profile) || disbandedAt === undefined) {
      throw new DashboardError('网关未确认群聊解散结果', 502)
    }
    return { disbanded: true, roomId, disbandedAt }
  })
}
