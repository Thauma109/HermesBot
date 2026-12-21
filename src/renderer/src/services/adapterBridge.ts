import type { HermesTurnEvent } from '@adapters/hermes/events'
import { isHermesCompactionPhase } from '@/components/chat/hermesChatPresentation'
import { useHermesSessionDetails } from '@/store/hermesSessionDetails'
import { useHermesGroupChats } from '@/store/hermesGroupChats'
import { hasBotApproval, useHermesApprovalNotices } from '@/store/hermesApprovalNotices'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import { canSendFromAccount } from '@/lib/selectors'
import { useHermesSubagentProgress } from '@/store/hermesSubagentProgress'
import { hermesStatusSessionId, useHermesSessionActivity } from '@/store/hermesSessionActivity'
import { hermesModelTargetKey } from '@/store/prefsStore'
import { getBridge } from '@/lib/bridge'
import { startApiKeyRecovery } from './apiKeyRecovery'
import { clearHermesHistoryPush, createHermesSessionChanges } from './hermesSessionChanges'
import { getEventBot, matchesEventSession } from './sessionEvents'
import { hermesAdapter } from "@adapters/hermes/HermesAdapter"
import type { AdapterEvent, PlatformId } from "@adapters/types"
import { useBotStore } from "@/store/botStore"
import { replyWatchdog as watchdog } from "@/store/replyWatchdog"

/** Clear stale "thinking" and flag the unanswered message. */
function checkStalledReplies(): void {
  const store = useBotStore.getState()
  const approvals = useHermesApprovalNotices.getState().byAccount
  const sessionActivity = useHermesSessionActivity.getState()
  const waitingIds = store.bots
    .filter((bot) => {
      if (store.typing[bot.id] !== true) return false
      if (store.accounts[bot.activeAccountId]?.status === 'attention') return false
      if (hasBotApproval(bot, approvals[bot.activeAccountId])) return false
      return true
    })
    .map((bot) => bot.id)
  const stalled = watchdog.stalled(waitingIds, (botId) => {
    const bot = store.bots.find((b) => b.id === botId)
    if (!bot || store.typing[botId] !== true) return false
    const sessionId = hermesStatusSessionId(bot)
    if (sessionId) {
      const turn = sessionActivity.gatewayTurns[hermesModelTargetKey(bot.activeAccountId, sessionId)]
      if (turn === 'working') return true
    }
    return Boolean(store.activity[bot.activeAccountId]?.busy)
  })
  for (const botId of stalled) store.finishReply(botId, true)
}

function handleEvent(platformId: PlatformId, event: AdapterEvent): void {
  const store = useBotStore.getState()
  const accountId = event.type === "message" ? event.message.accountId : event.accountId
  const account = store.accounts[accountId]
  if (!account || account.platformId !== platformId) return
  const eventSessionId = event.type === 'message'
    ? event.message.sessionId
    : (event.type === 'typing' || event.type === 'message_delta' || event.type === 'activity' || event.type === 'approvals')
      ? event.sessionId
      : (event.type === 'status' && event.status === 'attention')
        ? event.sessionId
        : undefined
  if (eventSessionId && store.deletedHermesSessions.get(accountId)?.has(eventSessionId)) return
  switch (event.type) {
    case "message": {
      const message = event.message
      const bot = getEventBot(store.bots, accountId, message.conversationId, message.sessionId, message.requestSessionKey)
      if (!bot) return
      watchdog.touch(bot.id)
      store.receiveMessage({ ...message, conversationId: bot.id })
      break
    }
    case "typing": {
      const bot = getEventBot(store.bots, accountId, event.conversationId, event.sessionId, event.requestSessionKey)
      if (!bot) return
      if (event.isTyping) {
        watchdog.touch(bot.id)
        if (!store.typing[bot.id]) store.setTyping(bot.id, true)
      } else {
        watchdog.forget(bot.id)
        if (platformId === 'hermes' && event.completedTurn) {
          const sessionId = hermesStatusSessionId(bot) ?? event.sessionId
          if (sessionId && !sessionId.startsWith('draft_')) {
            useHermesSessionActivity.getState().completeGatewayTurn(hermesModelTargetKey(accountId, sessionId))
          }
        }
        store.finishReply(bot.id)
      }
      break
    }
    case "status":
      if (event.status === 'attention' && !canSendFromAccount(account)) break
      store.setAccountStatus(event.accountId, event.status, event.detail)
      if (platformId === 'hermes' && (event.status === 'offline' || event.status === 'error')) {
        useHermesApprovalNotices.getState().clear(event.accountId)
      }
      break
    case "message_delta": {
      const bot = getEventBot(store.bots, accountId, event.conversationId, event.sessionId, event.requestSessionKey)
      if (!bot) return
      watchdog.touch(bot.id)
      if (!store.typing[bot.id]) store.setTyping(bot.id, true)
      if (
        event.text ||
        event.tools?.length ||
        event.media?.length
      ) {
        store.applyMessageDelta(
          event.messageId,
          bot.id,
          event.accountId,
          event.text || "",
          event.tools,
          event.media,
          event.sessionId,
          event.requestSessionKey
        )
      }
      break
    }
    case "approvals":
      if (!canSendFromAccount(account)) break
      if (event.pending.length > 0) store.setAccountStatus(event.accountId, "attention")
      break
    case "login":
      store.completeAccountLogin(event.accountId, event.signedIn, event.reason, event.recovery)
      break
    case "activity": {
      const targets = store.bots.filter((bot) => bot.activeAccountId === accountId &&
        matchesEventSession(bot, event.sessionId, event.requestSessionKey))
      if (!targets.length) return
      for (const bot of targets) {
        if (store.typing[bot.id]) watchdog.touch(bot.id)
      }
      store.setActivity(event.accountId, {
        code: event.activity.code,
        text: event.activity.text,
        emoji: event.activity.emoji,
        busy: event.activity.busy,
        ctaLabel: event.activity.ctaLabel
      })
      break
    }
  }
}

export function startAdapterBridge(): () => void {
  const unsubscribeAdapter = hermesAdapter.subscribe((event) => handleEvent(hermesAdapter.id, event))

  const sessionChanges = createHermesSessionChanges(useBotStore.getState)
  const unsubscribeHermes = getBridge()?.hermes?.onEvent?.((event: HermesTurnEvent) => {
    try {
      const state = useBotStore.getState()
      if (event.type === 'sessionDetails') {
        if (event.sessionId && state.deletedHermesSessions.get(event.accountId)?.has(event.sessionId)) return
        useHermesSessionDetails.getState().observe(event.accountId, event.sessionId, event.details)
      } else if (event.type === 'approvals') {
        if (!canSendFromAccount(state.accounts[event.accountId])) return
        const approvalSessionId = event.sessionId ?? event.scope?.sessionId
        if (approvalSessionId && state.deletedHermesSessions.get(event.accountId)?.has(approvalSessionId)) return
        useHermesApprovalNotices.getState().observe(event)
      } else if (event.type === 'activity') {
        if (!state.accounts[event.accountId] || (event.sessionId && state.deletedHermesSessions.get(event.accountId)?.has(event.sessionId))) return
        if (event.sessionId && !event.sessionId.startsWith('draft_')) {
          useHermesSessionActivity.getState().observeCompressionPhase(
            hermesModelTargetKey(event.accountId, event.sessionId), event.busy && isHermesCompactionPhase(event.activityCode)
          )
        }
        useHermesSubagentProgress.getState().observe(event)
      } else if (event.type === 'login') {
        const accounts = event.accountId === '*'
          ? ['*']
          : event.affectedAccountIds?.length
            ? event.affectedAccountIds
            : [event.accountId]
        if (event.signedIn) {
          const store = useBotStore.getState()
          for (const targetId of accounts) {
            if (targetId !== '*' && store.accounts[targetId]) {
              store.completeAccountLogin(targetId, true, undefined, event.recovery)
            }
          }
        }
        clearHermesHistoryPush(accounts)
        invalidateHermesLogin(accounts, event.signedIn && event.recovery)
        // Recovery can finish during a background account list with no settings dialog.
        // Only the main process knows which IDs are still deleted after a new login.
        if (event.signedIn === false && event.reason === 'delete' && event.accountId !== '*') {
          state.removeGateway([event.accountId])
        }
      } else if (event.type === 'sessionsChanged') {
        sessionChanges.observe(event)
      } else if (event.type === 'groupsChanged') {
        useHermesGroupChats.getState().handleGroupsChangedEvent(event.accountId, event.roomIds, event.broadcastId, event.accountIds)
      } else if (event.type === 'sessionsPushClosed') {
        clearHermesHistoryPush(event.accountIds)
      } else if (event.type === 'authExpired') {
        useBotStore.getState().markAccountAuthExpired(event.accountIds, event.message)
      } else if (event.type === 'systemResume') {
        clearHermesHistoryPush(['*'])
        if (typeof window !== 'undefined' && typeof CustomEvent !== 'undefined') {
          window.dispatchEvent(new CustomEvent('hermes:system-resume'))
        }
      }
    } catch (error) {
      console.error('[hermes] onEvent handler failed', error)
    }
  })
  const stopRecovery = startApiKeyRecovery()
  const watchdogTimer = setInterval(checkStalledReplies, 15_000)

  return () => {
    stopRecovery()
    clearInterval(watchdogTimer)
    sessionChanges.dispose()
    unsubscribeHermes?.()
    unsubscribeAdapter()
  }
}
