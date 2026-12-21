import { useEffect, useState } from 'react'
import { create } from 'zustand'
import { getBridge } from '@/lib/bridge'
import { isBotForeground, isLiveAccountStatus } from '@/lib/selectors'
import { registerSidebarActivityReaders } from '@/lib/sidebarBotActivity'
import type { Bot, BotAccount } from '@/types'
import { useBotStore } from './botStore'
import { hermesLoginVersion, onHermesLoginChange } from './hermesLogin'
import { hermesStatusSessionId } from './hermesSessionActivity'

const MAX_READS = 2
const RUNNING_MS = 4_000
const IDLE_MS = 12_000
const BACKGROUND_IDLE_MAX_MS = 60_000
const FAILED_MS = 30_000
const UNSUPPORTED_MS = 120_000

interface Target {
  accountId: string
  sessionId: string
  loginVersion: number
  key: string
  created: number
  seen: number
  dueAt: number
  failed: boolean
  idleReads: number
  observed: number
}

interface Snapshot {
  target: Target
  count: number
}

// Keep the target after a positive count drops to zero. An open details
// dialog can still confirm the empty list or recover from a failed poll.
const useCounts = create<ReadonlyMap<string, Snapshot>>(() => new Map())
// Disposing an effect retires its snapshots, not outstanding IPC (e.g. StrictMode remount).
const inFlight = new Set<string>()
const resumePollers = new Set<() => void>()
let observation = 0

function statusSession(bot: Bot | undefined) {
  if (bot?.platformId !== 'hermes' || bot.hermesProfileMissing) return
  const id = hermesStatusSessionId(bot)
  // This RPC accepts only a stored Hermes session ID, never a local draft or URL path.
  return id && id.length <= 200 && !/[^a-zA-Z0-9_-]/.test(id) ? id : undefined
}

function connected(account: BotAccount | undefined) {
  return account?.platformId === 'hermes' && !account.connectionGate && !account.pending && isLiveAccountStatus(account.status)
}

function clearCounts(remove: (id: string, target: Target) => boolean) {
  useCounts.setState(counts => {
    let next: Map<string, Snapshot> | undefined
    for (const [id, { target }] of counts) {
      if (remove(id, target)) (next ??= new Map(counts)).delete(id)
    }
    return next ?? counts
  }, true)
}

function publishCount(botId: string, target: Target, count: number, sequence: number) {
  if (sequence < target.observed) return
  target.observed = sequence
  useCounts.setState(counts => {
    if ((counts.get(botId)?.count ?? 0) === count) return counts
    const next = new Map(counts)
    next.set(botId, { target, count })
    return next
  }, true)
}

// A detail refresh observes the same live processes as the sidebar poll. A delayed read
// must not overwrite a newer result or publish into a reselected session or another login.
export function beginBackgroundDetailRead(botId: string, accountId: string, sessionId: string) {
  const snapshot = useCounts.getState().get(botId)
  const target = snapshot?.target
  const sequence = ++observation
  return (count: number) => {
    const latest = useCounts.getState().get(botId)
    if (!target || target.accountId !== accountId || target.sessionId !== sessionId ||
        target.loginVersion !== hermesLoginVersion(accountId) || latest?.target !== target) return false
    // A slower detail read is still useful when a newer count corroborates its list.
    if (sequence < target.observed) return !target.failed && latest.count === count
    target.failed = false
    target.idleReads = 0
    target.dueAt = Date.now() + (count > 0 ? RUNNING_MS : IDLE_MS)
    publishCount(botId, target, count, sequence)
    for (const resume of resumePollers) resume()
    return true
  }
}

export type HermesBackgroundProcessCounts = ReadonlyMap<string, Snapshot>

export function readHermesBackgroundProcessCount(
  bot: Bot | undefined,
  counts: HermesBackgroundProcessCounts = useCounts.getState()
): number {
  const sessionId = statusSession(bot)
  if (!bot || !sessionId) return 0
  const snapshot = counts.get(bot.id)
  return snapshot && snapshot.target.accountId === bot.activeAccountId && snapshot.target.sessionId === sessionId
    && snapshot.target.loginVersion === hermesLoginVersion(bot.activeAccountId) ? snapshot.count : 0
}

export function getHermesBackgroundProcessCounts(): HermesBackgroundProcessCounts {
  return useCounts.getState()
}

registerSidebarActivityReaders({ readBackgroundCounts: getHermesBackgroundProcessCounts })

export function useHermesBackgroundProcessCounts(): HermesBackgroundProcessCounts {
  const [counts, setCounts] = useState<HermesBackgroundProcessCounts>(useCounts.getState())
  useEffect(() => {
    setCounts(useCounts.getState())
    return useCounts.subscribe(setCounts)
  }, [])
  return counts
}

export function useHermesBackgroundProcessCount(bot: Bot | undefined): number {
  return useCounts(counts => readHermesBackgroundProcessCount(bot, counts))
}

export function useHermesBackgroundProcessPolling() {
  useEffect(() => {
    const hermes = getBridge()?.hermes
    if (!hermes) return
    const targets = new Map<string, Target>()
    // Capability is scoped to the account's current login, not each visited session.
    const unsupported = new Map<string, { version: number; until: number }>()
    let revision = 0
    let foreground: string | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let disposed = false

    const read = async ({ key, accountId, sessionId, loginVersion }: Target, atRevision: number) => {
      const sequence = ++observation
      let data: unknown
      try {
        const response = await hermes.rpc({ accountId, op: 'sessionBackgroundProcesses', sessionId })
        data = response.ok ? response.data : undefined
      } catch { /* A transport rejection is a failed observation. */ }
      if (disposed || hermesLoginVersion(accountId) !== loginVersion) return
      const now = Date.now()
      if ((unsupported.get(accountId)?.until ?? 0) > now) return
      const count = typeof data === 'number' && Number.isSafeInteger(data) && data >= 0 ? data : undefined
      for (const [id, target] of targets) {
        // Even an identical key may have left and re-entered the roster while this read was in flight.
        if (target.key !== key || target.created > atRevision) continue
        if (sequence < target.observed) continue
        if (data === 'unsupported') {
          unsupported.set(accountId, { version: loginVersion, until: now + UNSUPPORTED_MS })
          clearCounts((_id, snapshot) => snapshot.accountId === accountId)
          return
        }
        target.failed = count === undefined
        target.idleReads = count === 0 ? Math.min(target.idleReads + 1, 4) : 0
        const idleInterval = id === foreground ? IDLE_MS
          : Math.min(BACKGROUND_IDLE_MAX_MS, IDLE_MS * 2 ** Math.max(0, target.idleReads - 1))
        target.dueAt = now + (target.failed ? FAILED_MS : count ? RUNNING_MS : idleInterval)
        publishCount(id, target, count ?? 0, sequence)
      }
    }

    function poll() {
      clearTimeout(timer)
      if (disposed || document.hidden) return
      const now = Date.now()
      let wakeAt = Infinity
      while (inFlight.size < MAX_READS) {
        let candidate: Target | undefined
        for (const [id, target] of targets) {
          if (inFlight.has(target.key)) continue
          const due = Math.max(target.dueAt, unsupported.get(target.accountId)?.until ?? 0)
          if (due > now) {
            wakeAt = Math.min(wakeAt, due)
            continue
          }
          if (id === foreground) {
            candidate = target
            break
          }
          if (!candidate || target.dueAt < candidate.dueAt) candidate = target
        }
        if (!candidate) break
        const { key } = candidate
        inFlight.add(key)
        void read(candidate, revision).finally(() => {
          inFlight.delete(key)
          for (const resume of resumePollers) resume()
        })
      }
      if (inFlight.size < MAX_READS && Number.isFinite(wakeAt)) timer = setTimeout(poll, Math.max(1, wakeAt - Date.now()))
    }

    function sync(state = useBotStore.getState()) {
      revision++
      for (const [accountId, entry] of unsupported) {
        if (entry.version !== hermesLoginVersion(accountId) || !connected(state.accounts[accountId])) unsupported.delete(accountId)
      }
      for (const bot of state.bots) {
        const sessionId = statusSession(bot)
        const accountId = bot.activeAccountId
        if (!sessionId || !connected(state.accounts[accountId]) || state.deletedHermesSessions.get(accountId)?.has(sessionId)) continue
        const loginVersion = hermesLoginVersion(accountId)
        const prior = targets.get(bot.id)
        if (prior && prior.accountId === accountId && prior.sessionId === sessionId && prior.loginVersion === loginVersion) {
          prior.seen = revision
        } else {
          targets.set(bot.id, { accountId, sessionId, loginVersion, key: JSON.stringify([accountId, sessionId, loginVersion]),
            created: revision, seen: revision, dueAt: 0, failed: false, idleReads: 0, observed: 0 })
        }
      }
      for (const [id, target] of targets) if (target.seen !== revision) targets.delete(id)
      clearCounts((id, target) => targets.get(id) !== target)
      const selected = state.selectedBotId && isBotForeground(state, state.selectedBotId) ? state.selectedBotId : undefined
      if (selected !== foreground) {
        foreground = selected
        const target = selected ? targets.get(selected) : undefined
        if (target && !target.failed) target.dueAt = 0
      }
      poll()
    }

    const wake = (event: Event) => {
      if (!document.hidden) {
        const snapshots = useCounts.getState()
        for (const [id, target] of targets) {
          if (event.type === 'online' || event.type === 'hermes:system-resume' || (!target.failed && (id === foreground || snapshots.get(id)?.count))) {
            target.dueAt = 0
          }
        }
      }
      poll()
    }
    const unsubscribe = useBotStore.subscribe((state, previous) => {
      if (state.bots !== previous.bots || state.accounts !== previous.accounts || state.selectedBotId !== previous.selectedBotId ||
          state.selectedGroupChat !== previous.selectedGroupChat || state.settingsOpen !== previous.settingsOpen ||
          state.deletedHermesSessions !== previous.deletedHermesSessions) sync(state)
    })
    const unsubscribeLogin = onHermesLoginChange(() => sync())
    resumePollers.add(poll)
    window.addEventListener('focus', wake)
    window.addEventListener('online', wake)
    window.addEventListener('hermes:system-resume', wake)
    document.addEventListener('visibilitychange', wake)
    sync()
    return () => {
      disposed = true
      clearTimeout(timer)
      resumePollers.delete(poll)
      unsubscribe()
      unsubscribeLogin()
      window.removeEventListener('focus', wake)
      window.removeEventListener('online', wake)
      window.removeEventListener('hermes:system-resume', wake)
      document.removeEventListener('visibilitychange', wake)
      clearCounts((id, target) => targets.get(id) === target)
    }
  }, [])
}
