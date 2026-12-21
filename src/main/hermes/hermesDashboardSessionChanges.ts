import type { HermesMainEvent } from '@shared/ipc'
import type { DashboardSocket, JsonRecord } from './hermesDashboard'

type SessionChanges = Extract<HermesMainEvent, { type: 'sessionsChanged' | 'sessionsPushClosed' }>
type GroupsChanged = Extract<HermesMainEvent, { type: 'groupsChanged' }>
let onSessionsChanged: ((event: SessionChanges) => void) | undefined
let onGroupsChanged: ((event: GroupsChanged) => void) | undefined

const GROUP_CHANGED_ROOM_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/

export function setDashboardSessionsChangedListener(listener?: typeof onSessionsChanged) {
  onSessionsChanged = listener
}

export function setDashboardGroupsChangedListener(listener?: typeof onGroupsChanged) {
  onGroupsChanged = listener
}

export function watchDashboardSessionChanges(
  link: Pick<DashboardSocket, 'onFrame' | 'onClose'>,
  owner: string,
  currentAccountIds: (profile?: string) => string[],
  isCurrent: () => boolean = () => true
) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const pending = new Map<string, { global: boolean; sessions: Set<string> }>()
  const pushedAccounts = new Set<string>()

  const isValidSessionId = (value: unknown): value is string =>
    typeof value === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(value)

  const addBucket = (profileKey: string, isGlobal: boolean, ids: string[] = []) => {
    let bucket = pending.get(profileKey)
    if (!bucket) {
      bucket = { global: false, sessions: new Set<string>() }
      pending.set(profileKey, bucket)
    }
    if (isGlobal) {
      bucket.global = true
    } else if (!bucket.global) {
      for (const sid of ids) {
        if (isValidSessionId(sid)) bucket.sessions.add(sid)
      }
    }
    if (bucket.sessions.size > 64) bucket.global = true
    if (bucket.global) bucket.sessions.clear()
  }

  const offFrame = link.onFrame(frame => {
    if (frame.id !== undefined) return
    const params = frame.params as JsonRecord | undefined
    const isGroupEvent = frame.method === 'groups.changed' || (frame.method === 'event' && params?.type === 'groups.changed')
    if (isGroupEvent) {
      if (!onGroupsChanged || !isCurrent()) return
      const payload = params?.payload && typeof params.payload === 'object' && !Array.isArray(params.payload)
        ? (params.payload as JsonRecord)
        : undefined
      const rawRoomIds = Array.isArray(payload?.room_ids)
        ? payload.room_ids
        : Array.isArray(params?.room_ids)
          ? params.room_ids
          : undefined
      let roomIds: string[] | undefined
      if (rawRoomIds) {
        const unique = new Set<string>()
        for (const item of rawRoomIds) {
          if (typeof item === 'string' && GROUP_CHANGED_ROOM_ID.test(item)) {
            unique.add(item)
          }
        }
        if (unique.size > 0 && unique.size <= 64) roomIds = [...unique]
      }
      const rawBroadcastId = typeof payload?.broadcast_id === 'string'
        ? payload.broadcast_id.trim()
        : typeof params?.broadcast_id === 'string'
          ? params.broadcast_id.trim()
          : ''
      const broadcastId = rawBroadcastId && rawBroadcastId.length <= 128 && !/[\x00-\x1f\x7f]/.test(rawBroadcastId)
        ? rawBroadcastId
        : undefined
      const accountIds = currentAccountIds()
      if (!accountIds.length) return
      onGroupsChanged({
        type: 'groupsChanged',
        accountId: owner,
        accountIds,
        ...(roomIds ? { roomIds } : {}),
        ...(broadcastId ? { broadcastId } : {})
      })
      return
    }
    if (!onSessionsChanged || frame.method !== 'event') return
    if (params?.type !== 'sessions.changed') return
    const payload = params.payload && typeof params.payload === 'object' && !Array.isArray(params.payload)
      ? (params.payload as JsonRecord)
      : undefined
    const hasNestedChanges = Array.isArray(payload?.changes) && payload.changes.length > 0
    const hasNestedProfiles = Array.isArray(payload?.profiles) && payload.profiles.length > 0
    const payloadFullRefresh = payload?.full_refresh === true

    if (hasNestedChanges || hasNestedProfiles || payloadFullRefresh) {
      const seenProfiles = new Set<string>()
      if (hasNestedChanges) {
        for (const rawChange of payload!.changes as unknown[]) {
          if (!rawChange || typeof rawChange !== 'object' || Array.isArray(rawChange)) continue
          const change = rawChange as JsonRecord
          const profileKey = typeof change.profile === 'string' && change.profile.trim() ? change.profile.trim() : ''
          if (profileKey) seenProfiles.add(profileKey)
          const hasSessionIds = Array.isArray(change.session_ids)
          const hasDeletedIds = Array.isArray(change.deleted_ids)
          const ids = [
            ...(hasSessionIds ? (change.session_ids as unknown[]).filter(isValidSessionId) : []),
            ...(hasDeletedIds ? (change.deleted_ids as unknown[]).filter(isValidSessionId) : [])
          ]
          const changeGlobal = change.full_refresh === true ||
            payloadFullRefresh ||
            change.tree_changed === true ||
            (!hasSessionIds && !hasDeletedIds)
          if (changeGlobal) {
            addBucket(profileKey, true)
          } else if (ids.length > 0) {
            addBucket(profileKey, false, ids)
          }
        }
      }
      if (hasNestedProfiles) {
        for (const rawProfile of payload!.profiles as unknown[]) {
          const profileKey = typeof rawProfile === 'string' && rawProfile.trim() ? rawProfile.trim() : ''
          if (profileKey && !seenProfiles.has(profileKey)) {
            seenProfiles.add(profileKey)
            addBucket(profileKey, true)
          }
        }
      } else if (!hasNestedChanges && payloadFullRefresh) {
        const profileKey = typeof params.profile === 'string' && params.profile.trim() ? params.profile.trim() : ''
        addBucket(profileKey, true)
      }
    } else {
      const sessionId = params.session_id
      const isGlobal = sessionId === '' || sessionId === undefined || sessionId === null
      if (!isGlobal && !isValidSessionId(sessionId)) return
      const profileKey = typeof params.profile === 'string' && params.profile.trim() ? params.profile.trim() : ''
      addBucket(profileKey, isGlobal, isGlobal ? [] : [sessionId as string])
    }
    if (pending.size === 0 || timer) return
    timer = setTimeout(() => {
      timer = undefined
      if (!isCurrent()) {
        pending.clear()
        return
      }
      const snapshot = [...pending.entries()]
      pending.clear()
      for (const [profile, item] of snapshot) {
        const sessionIds = item.global ? undefined : [...item.sessions]
        const accountIds = currentAccountIds(profile || undefined)
        if (accountIds.length) {
          for (const id of accountIds) pushedAccounts.add(id)
          onSessionsChanged?.({
            type: 'sessionsChanged',
            accountId: owner,
            accountIds,
            ...(sessionIds ? { sessionIds } : {})
          })
        }
      }
    }, 120)
    timer.unref()
  })
  const finish = () => {
    offFrame?.()
    clearTimeout(timer)
    timer = undefined
    pending.clear()
    if (pushedAccounts.size && isCurrent()) {
      const accountIds = [...pushedAccounts]
      pushedAccounts.clear()
      onSessionsChanged?.({ type: 'sessionsPushClosed', accountId: owner, accountIds })
    } else {
      pushedAccounts.clear()
    }
  }
  link.onClose(finish)
  return finish
}
