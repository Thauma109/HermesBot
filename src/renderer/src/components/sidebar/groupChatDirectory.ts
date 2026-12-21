import type { HermesGroupChat, HermesGroupChatList, HermesGroupChatLog } from '@shared/ipc'
import { getBridge } from '@/lib/bridge'
import * as i18n from '@/lib/i18n'
import { canSendFromAccount, isVisibleHermesBot } from '@/lib/selectors'
import { hermesLoginVersion } from '@/store/hermesLogin'
import type { Bot, BotAccount } from '@/types'
import { displayKey, type SidebarConnections } from './sidebarSources'

function t(text: string, vars?: Record<string, string | number>): string {
  if (Object.prototype.hasOwnProperty.call(i18n, 't') && typeof i18n.t === 'function') {
    return i18n.t(text, vars)
  }
  return vars
    ? text.replace(/\{([^{}]+)\}/g, (placeholder, key: string) =>
        Object.hasOwn(vars, key) ? String(vars[key]) : placeholder
      )
    : text
}

export type RoomSource = { group: string; accountId: string; version: number }

export function roomSources(bots: Bot[], accounts: Record<string, BotAccount>, connections?: SidebarConnections) {
  const chosen = new Map<string, { source: RoomSource; preferred: boolean }>()
  for (const bot of bots) {
    const face = bot.hermesFace
    if (!face?.group || !isVisibleHermesBot(bot, accounts)) continue
    const owner = face.accountId ?? (bot.accountIds.length === 1 ? bot.activeAccountId : undefined)
    if (!owner || !bot.accountIds.includes(owner)) continue
    const account = accounts[owner]
    if (!account || account.platformId !== 'hermes' || account.gatewaySignedOut || account.pending || !canSendFromAccount(account)) continue
    const meta = connections?.get(owner)
    if (connections && meta?.group !== face.group && meta?.group !== owner) continue
    const current = chosen.get(face.group)
    const preferred = face.profile === 'default'
    if (current && (current.preferred && !preferred || current.preferred === preferred && current.source.accountId <= owner)) continue
    const source = { group: face.group, accountId: owner, version: hermesLoginVersion(owner) }
    chosen.set(face.group, { source, preferred })
  }
  return [...chosen.values()].map(entry => entry.source)
}

export const roomKey = (room: HermesGroupChat) => JSON.stringify([room.profile, room.roomId, room.recentMessages !== undefined])

export function mergeRooms(previous: HermesGroupChat[], page: HermesGroupChatList) {
  const unread = new Set(page.unreadProfiles)
  const rooms = new Map<string, HermesGroupChat>()
  for (const room of previous) {
    const unavailable = room.recentMessages !== undefined ? page.classicUnread : unread.has(room.profile)
    if (unavailable) rooms.set(roomKey(room), room)
  }
  for (const room of page.rooms) rooms.set(roomKey(room), room)
  return [...rooms.values()].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
}

// Reserve every configured display name before numbering unnamed or ambiguous gateways.
export function roomGatewayLabels(gateways: RoomDirectory[], connections?: SidebarConnections) {
  const names = gateways.map(({ source }) => displayKey(connections?.get(source.accountId)?.name ?? ''))
  const reserved = new Set<string>()
  const duplicate = new Set<string>()
  for (const name of names) {
    if (reserved.has(name)) duplicate.add(name)
    reserved.add(name)
  }
  const labels = new Map<RoomDirectory, string>()
  let next = 1
  gateways.forEach((entry, index) => {
    let name = names[index]
    if (!name || duplicate.has(name)) {
      do { name = t('网关 {index}', { index: next++ }) } while (reserved.has(name))
    }
    labels.set(entry, name)
  })
  return labels
}

// Keep names intact. Distinguish only collisions inside one profile, without displaying opaque IDs.
export function duplicateRoomNumbers(rooms: HermesGroupChat[]) {
  const matches = new Map<string, HermesGroupChat[]>()
  const numbers = new Map<HermesGroupChat, number>()
  for (const room of rooms) {
    const key = JSON.stringify([room.profile, displayKey(room.name)])
    const group = matches.get(key) ?? []
    group.push(room)
    matches.set(key, group)
  }
  for (const group of matches.values()) {
    if (group.length < 2) continue
    group.sort((a, b) => roomKey(a).localeCompare(roomKey(b))).forEach((room, i) => numbers.set(room, i + 1))
  }
  return numbers
}

// Use the same hint in the member list and in log rows. Classic messages
// without a member ID cannot be attributed by display name alone.
export function roomMemberHints(members: HermesGroupChat['members']) {
  const groups = new Map<string, HermesGroupChat['members']>()
  for (const member of members) {
    const name = displayKey(member.name)
    const group = groups.get(name) ?? []
    group.push(member)
    groups.set(name, group)
  }
  const hints = new Map<string, string>()
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const profiles = new Set(group.map(member => displayKey(member.profile ?? '')))
    const numbered = profiles.has('') || profiles.size < group.length
    if (numbered) group.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    group.forEach((member, index) => {
      const profile = displayKey(member.profile ?? '')
      hints.set(member.id, numbered ? [`#${index + 1}`, profile].filter(Boolean).join(' · ') : profile)
    })
  }
  return hints
}

export interface RoomDirectory {
  source: RoomSource
  rooms: HermesGroupChat[]
  loading: boolean
  issue?: 'failed' | 'unsupported'
  unreadProfiles?: string[]
  classicUnread?: boolean
}

function denied(error: unknown) {
  const failure = error as { status?: number; code?: string } | undefined
  return failure?.status === 401 || failure?.status === 403 || failure?.code === 'permission_denied'
}

// Each entry lives only while its gateway has the same visible representative and login.
export function createRoomDirectory(publish: (directories: RoomDirectory[]) => void) {
  const entries = new Map<string, RoomDirectory>()
  const pendingRefresh = new WeakMap<RoomDirectory, boolean>()
  const emit = () => publish([...entries.values()])
  const current = (entry: RoomDirectory) => entries.get(entry.source.group) === entry &&
    entry.source.version === hermesLoginVersion(entry.source.accountId)

  async function read(entry: RoomDirectory) {
    const { group, accountId } = entry.source
    if (!current(entry)) return
    pendingRefresh.set(entry, false)
    let rooms = entry.rooms
    let issue: RoomDirectory['issue']
    let unreadProfiles: string[] | undefined
    let classicUnread: boolean | undefined
    try {
      const result = await getBridge()?.hermes.rpc({ accountId, op: 'listGroupChats' })
      if (!result?.ok) throw result
      const page = result.data as HermesGroupChatList
      rooms = mergeRooms(rooms, page)
      classicUnread = page.classicUnread
      if (page.unreadProfiles.length) unreadProfiles = page.unreadProfiles
    } catch (error) {
      const failure = error as { status?: number; code?: string } | undefined
      const unsupported = failure?.status === 501 || failure?.code === 'group-chats-unsupported'
      if (unsupported || denied(error)) rooms = []
      issue = unsupported ? 'unsupported' : 'failed'
    }
    if (!current(entry)) return
    const loading = pendingRefresh.get(entry) === true
    const next = { source: entry.source, rooms, loading, issue, unreadProfiles, classicUnread }
    entries.set(group, next)
    if (loading) void read(next)
    emit()
  }

  return {
    sync(sources: RoomSource[]) {
      let changed = false
      const visible = new Set(sources.map(s => s.group))
      for (const group of entries.keys()) if (!visible.has(group)) {
        entries.delete(group)
        changed = true
      }
      for (const source of sources) {
        const old = entries.get(source.group)?.source
        if (old?.accountId === source.accountId && old.version === source.version) continue
        const entry = { source, rooms: [], loading: true }
        entries.set(source.group, entry)
        changed = true
        // Let startup profile sync and StrictMode remounts settle before the initial read.
        setTimeout(() => void read(entry), 0)
      }
      if (changed) emit()
    },
    refresh(group?: string) {
      let changed = false
      for (const [key, item] of entries) {
        if (group && group !== key || !current(item)) continue
        if (item.issue === 'unsupported') continue
        if (item.loading) {
          // Once the request is out, a sync can discover newer rooms. Coalesce one follow-up.
          if (pendingRefresh.has(item)) pendingRefresh.set(item, true)
          continue
        }
        const entry = { ...item, loading: true }
        entries.set(key, entry)
        changed = true
        void read(entry)
      }
      if (changed) emit()
    },
    clear() { entries.clear() }
  }
}

export type GroupLogResetReason = 'denied' | 'stale'

export async function readGroupLog(source: RoomSource, room: HermesGroupChat, previous: HermesGroupChatLog | undefined,
  isOpen: () => boolean, onReset: (reason: GroupLogResetReason) => void): Promise<HermesGroupChatLog> {
  const { accountId } = source
  const read = async (sinceSeq?: number) => {
    const current = () => isOpen() && hermesLoginVersion(accountId) === source.version
    if (!current()) throw new Error(t('群聊已关闭'))
    try {
      const result = await getBridge()?.hermes.rpc({
        op: 'getGroupChatLog', accountId, profile: room.profile, roomId: room.roomId,
        ...(sinceSeq !== undefined ? { sinceSeq } : {})
      })
      if (!current() || !result?.ok) throw result
      return result.data as HermesGroupChatLog
    } catch (error) {
      if (current() && denied(error)) onReset('denied')
      throw new Error(t('群消息暂时无法读取'))
    }
  }
  let page = await read(previous?.cursor)
  if (previous && previous.epoch !== page.epoch) {
    onReset('stale')
    previous = undefined
    page = await read()
  }
  if (page.hasMore && page.cursor <= (previous?.cursor ?? 0)) throw new Error(t('群消息加载未推进'))
  const bySeq = new Map((previous?.messages ?? []).map(message => [message.seq, message]))
  for (const message of page.messages) bySeq.set(message.seq, message)
  return { ...page, cursor: Math.max(page.cursor, previous?.cursor ?? 0), messages: [...bySeq.values()].sort((a, b) => a.seq - b.seq) }
}
