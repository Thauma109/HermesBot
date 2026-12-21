import { useEffect } from 'react'
import type { HermesAuthStatus, HermesLiveSessionStatus } from '@shared/ipc'
import { getBridge } from '@/lib/bridge'
import { isBotForeground } from '@/lib/selectors'
import { useBotStore } from '@/store/botStore'
import { hermesLoginVersion, onHermesLoginChange } from '@/store/hermesLogin'
import { hermesStatusSessionId, presentedGatewayTurn, useHermesSessionActivity } from '@/store/hermesSessionActivity'
import { interruptedRequest } from '@/store/interruptedTurns'
import { hermesModelTargetKey } from '@/store/prefsStore'
import type { Bot } from '@/types'

// The legacy gateway emits the completed reply just before releasing the live turn.
const COMPLETION_SETTLE_MS = 1_000
const MAX_STATUS_READS = 3
// An effect cleanup stops publication, not the underlying RPC (including StrictMode remounts).
const inFlight = new Map<string, { accountId: string; botId: string; owner: string; origin?: string; loginVersion: number; stale: boolean }>()
const seatReleased = new Set<() => void>()

function accountIdFromTargetKey(key: string): string | undefined {
  try {
    const parsed = JSON.parse(key)
    return Array.isArray(parsed) && typeof parsed[0] === 'string' ? parsed[0] : undefined
  } catch {
    return undefined
  }
}

// Private scheduler hints from the existing local account listing. Never persist or log URLs.
export function statusGatewayOrigins(rows: ReadonlyArray<Pick<HermesAuthStatus, 'accountId' | 'baseUrl'>>) {
  const origins = new Map<string, string>()
  for (const { accountId, baseUrl } of rows) {
    if (!baseUrl) continue
    try {
      const url = new URL(baseUrl)
      if (url.protocol === 'http:' || url.protocol === 'https:') origins.set(accountId, url.origin)
    } catch { /* No proven origin. The last seat stays reserved. */ }
  }
  return origins
}

export function useHermesGatewayTurn(bot: Bot | undefined, typing: boolean) {
  const key = hermesModelTargetKey(bot?.activeAccountId ?? '', bot && hermesStatusSessionId(bot))
  const turn = useHermesSessionActivity(state => presentedGatewayTurn(state, key))
  return !bot || (typing && turn === 'working') ? undefined : turn
}

export function useHermesGatewayStatusPolling(sources?: { current: ReadonlyMap<string, string> }) {
  useEffect(() => {
    const hermes = getBridge()?.hermes
    if (!hermes) return
    const nextRead = new Map<string, number>()
    let lastCompletions = useHermesSessionActivity.getState().turnCompletions
    let foregroundKey: string | undefined
    let disposed = false
    let timer: ReturnType<typeof setTimeout> | undefined

    const refresh = () => {
      clearTimeout(timer)
      if (disposed) return
      const state = useBotStore.getState()
      const activity = useHermesSessionActivity.getState()
      if (activity.turnCompletions !== lastCompletions) {
        for (const key of Object.keys(activity.turnCompletions)) {
          if (activity.turnCompletions[key] !== lastCompletions[key]) nextRead.delete(key)
        }
        lastCompletions = activity.turnCompletions
      }
      const targets = state.bots.flatMap(bot => {
        if (!bot.hermesFace || bot.hermesProfileMissing) return []
        const sessionId = hermesStatusSessionId(bot)
        if (!sessionId) return []
        const key = hermesModelTargetKey(bot.activeAccountId, sessionId)
        const status = state.accounts[bot.activeAccountId]?.status
        const serviceable = !!status && status !== 'offline' && status !== 'error'
        return [{ bot, sessionId, key, origin: sources?.current.get(bot.activeAccountId), owner: bot.hermesFace.group || bot.activeAccountId, serviceable,
          foreground: isBotForeground(state, bot.id) }]
      })
      const selectedKey = targets.find(target => target.foreground && target.serviceable)?.key
      if (selectedKey !== foregroundKey) {
        foregroundKey = selectedKey
        if (selectedKey) {
          nextRead.delete(selectedKey)
          // A read started before opening the conversation can describe a turn that already finished.
          const olderRead = inFlight.get(selectedKey)
          if (olderRead) olderRead.stale = true
          activity.recheckGatewayTurn(selectedKey)
        }
      }
      for (const [key, read] of inFlight) {
        const target = targets.find(t => t.key === key && t.bot.id === read.botId && t.owner === read.owner && t.serviceable)
        if (!read.stale && target) read.origin ??= target.origin
        if (!read.stale && (!target || hermesLoginVersion(read.accountId) !== read.loginVersion || (target.origin && read.origin !== target.origin))) {
          read.stale = true // A later rebind must re-read, but the old RPC still occupies its seat.
          nextRead.delete(key)
        }
      }
      const keys = new Set(targets.map(target => target.key))
      for (const key of nextRead.keys()) if (!keys.has(key)) nextRead.delete(key)
      for (const key of Object.keys(activity.gatewayTurns)) {
        if (!keys.has(key)) activity.observeGatewayTurn(key)
      }
      // Among due background reads, serve less occupied sources first, then the oldest deadline.
      // An unread profile on a blocked source must not displace another source's overdue recheck.
      const load = (t: typeof targets[number]) => [...inFlight.values()].filter(read =>
        t.origin && read.origin ? t.origin === read.origin : t.owner === read.owner).length
      targets.sort((a, b) => Number(b.foreground) - Number(a.foreground) || load(a) - load(b) ||
        (nextRead.get(a.key) ?? 0) - (nextRead.get(b.key) ?? 0))
      const now = Date.now()
      let wakeAt = Infinity
      for (const { bot, sessionId, key, owner, origin, serviceable, foreground } of targets) {
        if (inFlight.size >= MAX_STATUS_READS) break
        if (!serviceable) {
          nextRead.delete(key)
          continue
        }
        if (inFlight.has(key)) continue
        // Different account / credential IDs do not establish different gateways.
        // Without local metadata, keep an extra seat available for a foreground switch.
        const pending = [...inFlight.values()]
        const blockedUnknown = !foreground && !origin && pending.some(read => !read.stale && !read.origin)
        const reserved = pending.length === MAX_STATUS_READS - 1 && (!foreground ||
          new Set([origin, ...pending.map(read => read.origin)].filter(Boolean)).size < 2 ||
          pending.every(read => read.owner === owner))
        if (blockedUnknown || reserved) {
          // Gateway-origin hints can arrive without a store update.
          if (blockedUnknown || foreground && (!origin || pending.some(read => !read.origin && !read.stale))) {
            wakeAt = Math.min(wakeAt, now + 1_000)
          }
          continue
        }
        const completion = activity.turnCompletions[key]
        const due = Math.max(nextRead.get(key) ?? 0, completion ? completion.at + COMPLETION_SETTLE_MS : 0)
        if (due > now) {
          wakeAt = Math.min(wakeAt, due)
          continue
        }
        const accountId = bot.activeAccountId
        const loginVersion = hermesLoginVersion(accountId)
        const read = { accountId, botId: bot.id, owner, origin, loginVersion, stale: false }
        inFlight.set(key, read)
        const interval = document.hidden ? 25_000 : foreground || activity.gatewayTurns[key] ? 5_000 : 12_000
        nextRead.set(key, now + interval)
        void hermes.rpc({ accountId, op: 'sessionLiveStatus', sessionId, includeStopTarget: true })
          .catch(() => ({ ok: false as const }))
          .then(response => {
            if (disposed || read.stale || hermesLoginVersion(accountId) !== loginVersion) return
            const current = useBotStore.getState()
            const currentBot = current.bots.find(candidate => candidate.id === bot.id)
            const status = current.accounts[accountId]?.status
            if (currentBot?.activeAccountId !== accountId || currentBot.hermesProfileMissing || hermesStatusSessionId(currentBot) !== sessionId ||
                !status || status === 'offline' || status === 'error') return
            const sessionActivity = useHermesSessionActivity.getState()
            if (sessionActivity.turnCompletions[key] !== completion) {
              nextRead.delete(key)
              return
            }
            const snapshot = response.ok ? response.data as HermesLiveSessionStatus | { status: HermesLiveSessionStatus; stopTarget: string } | null : undefined
            const turn = typeof snapshot === 'string' ? snapshot : snapshot?.status
            const wasRunning = Boolean(sessionActivity.gatewayTurns[key])
            if (turn === 'unsupported' && !wasRunning) {
              // Legacy gateways without a live turn keep their capability backoff.
              sessionActivity.observeGatewayTurn(key, turn)
              nextRead.set(key, now + 60_000)
              return
            }
            if (turn !== 'working' && turn !== 'waiting' && turn !== 'idle') {
              // Losing the capability is not evidence that a previously observed turn ended.
              sessionActivity.observeGatewayTurn(key, 'read-failed')
              return
            }
            sessionActivity.observeGatewayTurn(key, turn, typeof snapshot === 'object' && snapshot ? snapshot.stopTarget : undefined)
            const interrupted = interruptedRequest(currentBot, current.messages?.[bot.id])
            // The live socket is gone. A running turn can publish more text
            // without a change in status. Reuse this poll and the history lock.
            const refreshHistory = interrupted && turn === 'working'
              ? !sessionActivity.loadingHistory[key]
              : wasRunning !== (turn !== 'idle')
            if (refreshHistory && !current.typing[bot.id]) {
              const preview = !interrupted && !isBotForeground(current, bot.id)
              void current.refreshHermesChat(bot.id, preview, true).catch(() => undefined)
            }
            if (!document.hidden && (turn === 'working' || turn === 'waiting')) nextRead.set(key, now + 5_000)
          }).catch(() => undefined).finally(() => {
            if (inFlight.get(key) === read) inFlight.delete(key)
            for (const resume of seatReleased) resume()
          })
      }
      if (Number.isFinite(wakeAt)) timer = setTimeout(refresh, Math.max(1, wakeAt - Date.now()))
    }
    const wake = () => {
      if (document.hidden) return
      nextRead.clear()
      refresh()
    }
    const unsubscribe = useBotStore.subscribe((state, previous) => {
      // Wake the existing scheduler once on interruption. A status read
      // started before the socket closed cannot settle the interrupted turn.
      let interrupted = false
      if (state.messages !== previous.messages) {
        for (const bot of state.bots) {
          if (!bot.hermesFace || state.typing[bot.id] || state.messages[bot.id] === previous.messages[bot.id]) continue
          const request = interruptedRequest(bot, state.messages[bot.id])
          if (!request || request === interruptedRequest(bot, previous.messages[bot.id])) continue
          const key = hermesModelTargetKey(bot.activeAccountId, bot.activeSessionId)
          nextRead.delete(key)
          const older = inFlight.get(key)
          if (older) older.stale = true
          interrupted = true
        }
      }
      if (interrupted || state.selectedBotId !== previous.selectedBotId || state.selectedGroupChat !== previous.selectedGroupChat ||
          state.settingsOpen !== previous.settingsOpen || state.bots !== previous.bots || state.accounts !== previous.accounts) refresh()
    })
    const unsubscribeActivity = useHermesSessionActivity.subscribe((state, previous) => {
      if (state.turnCompletions !== previous.turnCompletions) refresh()
    })
    const unsubscribeLogin = onHermesLoginChange(changed => {
      let affected = false
      for (const [key, read] of [...inFlight.entries()]) {
        if (changed(read.accountId)) {
          read.stale = true
          inFlight.delete(key)
          nextRead.delete(key)
          affected = true
        }
      }
      for (const key of [...nextRead.keys()]) {
        const accountId = accountIdFromTargetKey(key)
        if (accountId && changed(accountId)) {
          nextRead.delete(key)
          affected = true
        }
      }
      const currentBots = useBotStore.getState().bots
      if (!affected && currentBots.some(bot => bot.hermesFace && !bot.hermesProfileMissing && changed(bot.activeAccountId))) {
        affected = true
      }
      if (affected) refresh()
    })
    seatReleased.add(refresh)
    refresh()
    window.addEventListener('focus', wake)
    window.addEventListener('online', wake)
    window.addEventListener('hermes:system-resume', wake)
    document.addEventListener('visibilitychange', wake)
    return () => {
      disposed = true
      clearTimeout(timer)
      seatReleased.delete(refresh)
      unsubscribe()
      unsubscribeActivity()
      unsubscribeLogin()
      window.removeEventListener('focus', wake)
      window.removeEventListener('online', wake)
      window.removeEventListener('hermes:system-resume', wake)
      document.removeEventListener('visibilitychange', wake)
    }
  }, [sources])
}
