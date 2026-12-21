import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  HermesGroupChat,
  HermesGroupChatEvent,
  HermesGroupChatMember
} from '@shared/ipc'
import { formatClock } from '@/lib/format'
import { t, translate, type TFn } from '@/lib/i18n'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import type { Bot } from '@/types'

const sameYearDateFmtEn = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' })
const fullDateFmtEn = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric' })

/**
 * Subscribe to the active locale using basic React hooks so group components
 * re-render live on language switches and stay compatible with lightweight hook mocks in tests.
 */
export function useGroupT(): TFn {
  const [locale, setLocale] = useState<Locale>(() => usePrefsStore.getState().locale)
  const localeRef = useRef(locale)
  localeRef.current = locale
  useEffect(() => {
    const sync = (next: Locale) => {
      if (localeRef.current !== next) setLocale(next)
    }
    sync(usePrefsStore.getState().locale)
    return usePrefsStore.subscribe(state => sync(state.locale))
  }, [])
  return useMemo<TFn>(() => (text, vars) => translate(locale, text, vars), [locale])
}

export const MAX_GROUP_PURPOSE_CHARS = 500
export const MAX_GROUP_NOTES_BYTES = 4096
export const MIN_GROUP_MEMBERS = 2
export const MAX_GROUP_MEMBERS = 6
export const RESERVED_GROUP_HANDLES = new Set(['all', 'everyone'])

const utf8Encoder = new TextEncoder()

/** Exact UTF-8 byte length for group shared notes validation. */
export function groupNotesBytes(text: string): number {
  return utf8Encoder.encode(text).byteLength
}

/**
 * Extract canonical bare handle (without leading `@` or surrounding spaces).
 * Priority: `member.handle` -> `member.profile` -> `member.id`.
 */
export function memberHandleOf(member: HermesGroupChatMember): string {
  const candidates = [member.handle, member.profile, member.id]
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue
    const clean = raw.trim().replace(/^@+/, '').trim()
    if (clean) return clean
  }
  return ''
}

/** Match a group member or profile name to a local visible Bot for avatar/name reuse. */
export function findBotByProfile(
  profile: string | undefined,
  bots: readonly Bot[],
  accountId?: string,
  group?: string
): Bot | undefined {
  const clean = profile?.trim()
  if (!clean) return undefined
  return bots.find(bot => {
    if (bot.hermesProfileMissing || bot.hermesFace?.profile !== clean) return false
    // A gateway can have multiple profile accounts. Never widen a scoped lookup.
    if (group) return bot.hermesFace.group === group
    return !accountId || bot.activeAccountId === accountId || bot.hermesFace.accountId === accountId
  })
}

export function findBotForGroupMember(
  member: HermesGroupChatMember | undefined,
  bots: readonly Bot[],
  accountId?: string,
  group?: string
): Bot | undefined {
  if (!member || member.target?.kind === 'peer') return undefined
  const profile = member.profile || (member.target?.kind === 'local' ? member.target.profile : undefined)
  return findBotByProfile(profile, bots, accountId, group)
}

/**
 * Produce disambiguation hints for members sharing the same display name.
 * Unique-name members are omitted from the returned map.
 */
export function groupRoomMemberHints(members: readonly HermesGroupChatMember[]): Map<string, string> {
  const byName = new Map<string, HermesGroupChatMember[]>()
  for (const member of members) {
    const key = member.name.trim().toLowerCase()
    const bucket = byName.get(key)
    if (bucket) bucket.push(member)
    else byName.set(key, [member])
  }

  const hints = new Map<string, string>()
  for (const group of byName.values()) {
    if (group.length <= 1) continue
    const handleCounts = new Map<string, number>()
    for (const member of group) {
      const h = memberHandleOf(member).toLowerCase()
      handleCounts.set(h, (handleCounts.get(h) ?? 0) + 1)
    }
    for (const member of group) {
      const handle = memberHandleOf(member)
      const duplicateHandle = (handleCounts.get(handle.toLowerCase()) ?? 0) > 1
      const profile = member.profile?.trim() || member.target?.profile?.trim()
      if (!duplicateHandle && handle) {
        hints.set(member.id, `@${handle}`)
      } else if (profile && profile.toLowerCase() !== handle.toLowerCase()) {
        hints.set(member.id, handle ? `@${handle} · ${profile}` : profile)
      } else {
        hints.set(member.id, handle ? `@${handle} (${member.id})` : member.id)
      }
    }
  }
  return hints
}

/**
 * Two-pass scan over ordered group events to find `room.activity` (`activityStatus === 'bounded'`)
 * paused discussions that can still be continued or stopped.
 *
 * A paused discussion is fenced (inactive) if followed by:
 * - `room.stop_requested`, `room.members_changed`, or `room.disbanded`
 * - `room.continued` targeting the same `discussionEventId` (or un-scoped)
 * - a new `message.user` in the same `threadId` (default thread `""` when omitted)
 * - or if `room.continued` count for this discussion already reached `maxContinues`.
 */
export function activePausedDiscussions(
  events: readonly HermesGroupChatEvent[],
  maxContinues?: number
): Set<string> {
  const continueCounts = new Map<string, number>()
  const lastContinuedAt = new Map<string, number>()
  const lastUserByThread = new Map<string, number>()
  const lastBoundedAt = new Map<string, number>()
  let lastGlobalFence = -1
  let lastGlobalContinue = -1

  // Pass 1: record fence positions, latest bounded pause per discussion, and continue counts.
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!
    if (
      event.kind === 'room.stop_requested' ||
      event.kind === 'room.members_changed' ||
      event.kind === 'room.disbanded'
    ) {
      lastGlobalFence = i
      continue
    }
    if (event.kind === 'room.continued') {
      const discussionId = event.discussionEventId
      if (discussionId) {
        continueCounts.set(discussionId, (continueCounts.get(discussionId) ?? 0) + 1)
        lastContinuedAt.set(discussionId, i)
      } else {
        lastGlobalContinue = i
      }
      continue
    }
    if (event.kind === 'message.user') {
      const threadKey = event.threadId ?? ''
      lastUserByThread.set(threadKey, i)
      continue
    }
    if (event.kind === 'room.activity' && event.activityStatus === 'bounded') {
      const discussionId = event.discussionEventId || event.eventId
      if (discussionId) {
        lastBoundedAt.set(discussionId, i)
      }
    }
  }

  // Pass 2: collect discussions whose latest bounded pause is unfenced and under continue limit.
  const active = new Set<string>()
  const hasLimit = typeof maxContinues === 'number' && Number.isFinite(maxContinues)
  for (let i = 0; i < events.length; i++) {
    const event = events[i]!
    if (event.kind !== 'room.activity' || event.activityStatus !== 'bounded') continue
    const discussionId = event.discussionEventId || event.eventId
    if (!discussionId) continue
    if (lastBoundedAt.get(discussionId) !== i) continue
    if (lastGlobalFence > i) continue
    if ((lastContinuedAt.get(discussionId) ?? -1) > i || lastGlobalContinue > i) continue
    const threadKey = event.threadId ?? ''
    if ((lastUserByThread.get(threadKey) ?? -1) > i) continue
    const continues = continueCounts.get(discussionId) ?? 0
    if (hasLimit && continues >= maxContinues) continue
    active.add(discussionId)
  }

  return active
}

export function resolveGroupMember(room: HermesGroupChat, memberId?: string, author?: string) {
  // An explicit ID remains authoritative after a member leaves or changes name.
  if (memberId) return room.members.find(member => member.id === memberId)
  if (!author) return undefined
  const matches = room.members.filter(member =>
    member.name === author || member.profile === author || member.handle === author)
  return matches.length === 1 ? matches[0] : undefined
}

const CLASSIC_USER_AUTHORS = new Set(['我', '用户', 'desktop', 'user', 'me'])

/** Convert a classic read-only room's `recentMessages` into unified `HermesGroupChatEvent[]`. */
export function buildGroupEventsFromClassic(room: HermesGroupChat): HermesGroupChatEvent[] {
  if (!room.recentMessages?.length) return []
  return room.recentMessages.map(msg => {
    const authorRaw = msg.author?.trim() || ''
    const matchedMember = resolveGroupMember(room, msg.memberId,
      CLASSIC_USER_AUTHORS.has(authorRaw.toLowerCase()) ? undefined : authorRaw)
    const isUser =
      !msg.memberId &&
      !matchedMember &&
      (authorRaw === '' || CLASSIC_USER_AUTHORS.has(authorRaw.toLowerCase()))
    const createdAt =
      typeof msg.createdAt === 'number' && Number.isFinite(msg.createdAt) && msg.createdAt > 0
        ? msg.createdAt
        : undefined
    return {
      seq: msg.seq,
      eventId: `classic:${room.roomId}:${msg.seq}`,
      kind: isUser ? 'message.user' : 'message.member',
      actorKind: isUser ? 'user' : 'member',
      author: isUser ? (authorRaw || t('我')) : (matchedMember?.name || authorRaw || 'Bot'),
      ...(!isUser && (msg.memberId || matchedMember?.id)
        ? { memberId: msg.memberId || matchedMember?.id }
        : {}),
      text: msg.text,
      ...(createdAt !== undefined ? { createdAt } : {})
    }
  })
}

/** Safely format an optional epoch timestamp in milliseconds; returns `""` for invalid inputs. */
export function formatGroupTimestamp(ts?: number): string {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return ''
  const date = new Date(ts)
  if (!Number.isFinite(date.getTime())) return ''
  const now = new Date()
  const sameYear = date.getFullYear() === now.getFullYear()
  const sameDay = sameYear && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()
  const clock = formatClock(ts)
  if (sameDay) return clock
  if (usePrefsStore.getState().locale === 'en') {
    if (sameYear) return `${sameYearDateFmtEn.format(date)} ${clock}`
    return `${fullDateFmtEn.format(date)} ${clock}`
  }
  if (sameYear) return `${date.getMonth() + 1}/${date.getDate()} ${clock}`
  return `${date.getFullYear()}/${date.getMonth() + 1}/${date.getDate()} ${clock}`
}
