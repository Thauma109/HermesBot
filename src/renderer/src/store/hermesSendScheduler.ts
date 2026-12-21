import type { HermesLiveSessionStatus, HermesPendingApprovals } from '@shared/ipc'
import { t } from '@/lib/i18n'
import type { Bot, ChatMessage } from '@/types'
import { isUnsentPrompt, unassignedFailureScope } from './delivery'
import { isHermesAuthExpired } from './hermesLogin'
import { hasBotApproval, useHermesApprovalNotices } from './hermesApprovalNotices'
import { hermesStatusSessionId, isHermesSessionCompressing, useHermesSessionActivity } from './hermesSessionActivity'
import { hasPendingHermesTurnSettings } from './hermesTurnPresets'
import { hermesConversationScope, hermesModelTargetKey, usePrefsStore, type HermesBusySendMode } from './prefsStore'
import {
  appendTurnMessage,
  electronBridge,
  errorMessage,
  HERMES_BURST_MAX_MS,
  HERMES_BURST_PAUSE_MS,
  HERMES_QUEUE_STATUS_INTERVAL,
  hermesQueueReason,
  MISSING_PROFILE_SEND_ERROR,
  type BotStoreGet,
  type BotStoreSet,
  type HermesBurst,
  type HermesSend,
  type SendQueue
} from './botStoreTypes'

/**
 * The legacy gateway emits `typing: false` just before it releases the live turn.
 * A new prompt submitted inside this window supersedes the old turn and leaves
 * Hermes's "Your request was not processed" failed-turn notice in the transcript.
 */
const HERMES_COMPLETION_SETTLE_MS = 2_000

export interface RewoundSend {
  id: string
  accountIsCurrent: () => boolean
  onQueued: () => void
}

export interface HermesSchedulerRuntime {
  sendQueues: Map<string, SendQueue>
  wakeQueue: (queue: SendQueue) => void
  activeHermesSends: Map<string, HermesSend>
  hermesOutbox: Map<string, HermesSend>
  hermesQueuedAt: Map<string, number>
  hermesBursts: Map<string, HermesBurst>
  watchAccount: (id: string) => () => boolean
  updateMessage: (botId: string, messageId: string, patch: Partial<ChatMessage>) => void
  sameHermesTarget: (a: Bot, b: Bot) => boolean
  profileIsMissing: (botId: string) => boolean
  orderQueuedRows: (rows: ChatMessage[], queue?: SendQueue) => ChatMessage[]
  pendingApproval: (bot: Bot) => boolean
  waitingForApproval: (bot: Bot) => boolean
}

export function finalizeOutboxSend(
  set: BotStoreSet,
  get: BotStoreGet,
  rt: Pick<HermesSchedulerRuntime, 'hermesOutbox' | 'hermesQueuedAt'>,
  send: HermesSend
): void {
  const { bot: sendBot, message: sendMessage } = send
  // Resetting a gateway drops ownership even when the account ID is reused.
  if (rt.hermesOutbox.get(sendMessage.id) !== send) return
  const botId = sendBot.id
  const accountId = sendBot.activeAccountId
  rt.hermesQueuedAt.delete(sendMessage.id)
  const state = get()
  const visible = state.messages[botId]?.some(entry => entry.id === sendMessage.id) ?? false
  const currentBot = state.bots.find(entry => entry.id === botId)
  const hasAccount = Boolean(currentBot && currentBot.accountIds.includes(accountId))
  const sameActiveAccount = Boolean(currentBot && currentBot.activeAccountId === accountId && hasAccount)
  const sessionDeleted = Boolean(sendBot.activeSessionId && state.deletedHermesSessions.get(accountId)?.has(sendBot.activeSessionId))
  // A disconnect may invalidate the login before cancelling the queue. Archive
  // hidden uncertain prompts with failures so both survive that login change.
  const unsent = sendMessage.delivery === 'failed' ||
    (sendMessage.delivery === 'no-reply' && isUnsentPrompt(sendMessage))
  const canArchive = !visible && unsent && (send.accountIsCurrent() || send.cancelled) &&
    !sessionDeleted && hasAccount
  if (canArchive) {
    const scope = sendBot.activeSessionId ? hermesConversationScope(sendBot) : unassignedFailureScope(botId, accountId)
    set(current => ({
      inactiveFailedMessages: {
        ...current.inactiveFailedMessages,
        [scope]: [...(current.inactiveFailedMessages[scope] ?? []).filter(row => row.id !== sendMessage.id), sendMessage]
      }
    }))
  }
  if (
    rt.hermesOutbox.get(sendMessage.id) === send &&
    (send.cancelled || !sameActiveAccount || visible || canArchive || !send.accountIsCurrent() || !currentBot ||
      (sendMessage.delivery !== 'failed' && sendMessage.delivery !== 'no-reply'))
  ) {
    rt.hermesOutbox.delete(sendMessage.id)
  }
}

export const EXPIRED_SEND_ERROR = '登录已过期，消息未发送，请重新登录后重试'

type PendingSends = Pick<HermesSchedulerRuntime, 'hermesBursts' | 'hermesOutbox' | 'activeHermesSends' | 'updateMessage'>

// The outbox also owns stop-and-send messages waiting for the interrupt receipt,
// between leaving the burst timer and joining the send queue.
export function failUnsentHermesMessages(
  rt: PendingSends, accountId: string, botId?: string, error = t(EXPIRED_SEND_ERROR)
) {
  const burst = rt.hermesBursts.get(accountId)
  for (const send of [...rt.hermesOutbox.values()]) {
    if (send.bot.activeAccountId !== accountId || (botId && send.bot.id !== botId)) continue
    if (send === rt.activeHermesSends.get(accountId) || send.cancelled || send.message.hermesSteer) continue
    // A non-combined message can still be waiting on a read after the previous turn ended.
    if (send !== burst?.send && send.message.delivery !== 'queued' && !send.cancelWait) continue
    send.cancelled = true
    send.message = { ...send.message, delivery: 'failed', error }
    rt.updateMessage(send.bot.id, send.message.id, { delivery: 'failed', error })
    send.cancelWait?.()
    send.cancelWait = undefined
    if (send === burst?.send) burst.cancel(true)
    else send.finish()
  }
}

export function cancelHermesSendsForAccount(
  rt: PendingSends & Pick<HermesSchedulerRuntime, 'sendQueues' | 'hermesQueuedAt' | 'wakeQueue'>,
  botId: string,
  accountId: string
): void {
  failUnsentHermesMessages(rt, accountId, botId, t('网关连接已变更，消息未发送，请重连后重试'))
  const queue = rt.sendQueues.get(accountId)
  if (!queue) return
  const active = rt.activeHermesSends.get(accountId)
  for (const entry of [...queue.entries]) {
    if (entry.bot.id !== botId || entry.bot.activeAccountId !== accountId) continue
    entry.cancelled = true
    entry.cancelWait?.()
    entry.cancelWait = undefined
    rt.hermesQueuedAt.delete(entry.message.id)
    if (entry === active) continue
    entry.finish()
  }
  rt.wakeQueue(queue)
}

export function cancelHermesSendsForSession(
  rt: Pick<HermesSchedulerRuntime, 'hermesBursts' | 'sendQueues' | 'activeHermesSends' | 'hermesOutbox' | 'hermesQueuedAt' | 'wakeQueue'>,
  accountId: string,
  sessionId: string
): void {
  const burst = rt.hermesBursts.get(accountId)
  if (burst && burst.send.bot.activeAccountId === accountId && burst.send.bot.activeSessionId === sessionId) {
    burst.send.cancelled = true
    burst.send.accountIsCurrent = () => false
    burst.cancel(true)
  }
  const active = rt.activeHermesSends.get(accountId)
  const queue = rt.sendQueues.get(accountId)
  for (const [id, send] of [...rt.hermesOutbox]) {
    if (send.bot.activeAccountId !== accountId || send.bot.activeSessionId !== sessionId) continue
    send.cancelled = true
    send.accountIsCurrent = () => false
    send.cancelWait?.()
    send.cancelWait = undefined
    rt.hermesQueuedAt.delete(id)
    rt.hermesOutbox.delete(id)
    if (queue && send !== active && queue.entries.includes(send)) {
      send.finish()
    } else if (queue) {
      const idx = queue.entries.indexOf(send)
      if (idx >= 0) queue.entries.splice(idx, 1)
    }
  }
  if (!queue) return
  for (const entry of [...queue.entries]) {
    if (entry.bot.activeAccountId !== accountId || entry.bot.activeSessionId !== sessionId) continue
    entry.cancelled = true
    entry.accountIsCurrent = () => false
    entry.cancelWait?.()
    entry.cancelWait = undefined
    rt.hermesQueuedAt.delete(entry.message.id)
    if (entry !== active) {
      entry.finish()
    } else {
      const idx = queue.entries.indexOf(entry)
      if (idx >= 0) queue.entries.splice(idx, 1)
    }
  }
  if (!queue.entries.length && !queue.prioritizing && rt.sendQueues.get(accountId) === queue) {
    rt.sendQueues.delete(accountId)
  }
  rt.wakeQueue(queue)
}

export type DeliverFn = (
  botId: string,
  messageId: string,
  retry?: boolean,
  hermesSend?: HermesSend,
  allowNewTurn?: boolean
) => Promise<void | 'gateway-busy' | 'approval-wait' | 'steer-wait' | 'turn-idle' | 'steer-fallback-queue'>

export function createHermesSendScheduler({
  set,
  get,
  rt,
  deliver
}: {
  set: BotStoreSet
  get: BotStoreGet
  rt: HermesSchedulerRuntime
  deliver: DeliverFn
}) {
  const {
    sendQueues,
    wakeQueue,
    activeHermesSends,
    hermesOutbox,
    hermesQueuedAt,
    hermesBursts,
    watchAccount,
    updateMessage,
    sameHermesTarget,
    profileIsMissing,
    orderQueuedRows,
    pendingApproval,
    waitingForApproval
  } = rt

  const queueHermesSend = async (bot: Bot, message: ChatMessage, mergeMode?: HermesBusySendMode,
    mergeText = false, replay?: RewoundSend) => {
    const { id: botId, activeAccountId: accountId } = bot
    if (hermesOutbox.has(message.id)) return
    const queue: SendQueue = sendQueues.get(accountId) ?? { entries: [], waiting: new Set() }
    const previous = queue.entries.length > 0
    const send: HermesSend = {
      bot, message, mergeMode, mergeText, accountIsCurrent: replay?.accountIsCurrent ?? watchAccount(accountId),
      finish: () => {
        if (activeHermesSends.get(accountId) === send) activeHermesSends.delete(accountId)
        finalizeOutboxSend(set, get, rt, send)
        const index = queue.entries.indexOf(send)
        if (index >= 0) queue.entries.splice(index, 1)
        if (!queue.entries.length && !queue.prioritizing && sendQueues.get(accountId) === queue) sendQueues.delete(accountId)
        wakeQueue(queue)
      }
    }
    const showDelivery = (patch: Partial<ChatMessage>) => {
      send.message = { ...send.message, ...patch }
      if (patch.delivery === 'queued') replay?.onQueued()
      set(state => {
        const list = state.messages[botId]
        if (!list?.some(entry => entry.id === message.id)) return state
        const updated = appendTurnMessage(list.filter(entry => entry.id !== message.id), send.message)
        return { messages: { ...state.messages, [botId]: orderQueuedRows(updated, queue) } }
      })
    }
    queue.entries.push(send)
    sendQueues.set(accountId, queue)
    const isDisconnecting = () => {
      const account = get().accounts[accountId]
      return account?.connectionGate === 'manual' && Boolean(account.pending)
    }
    const isConfirmedManualDisconnect = () => {
      const account = get().accounts[accountId]
      return account?.connectionGate === 'manual' && !account.pending
    }
    const hasSlot = () => {
      // A paused session must neither dispatch in the background nor block
      // another session on this account. Resuming cannot preempt an active send.
      const active = activeHermesSends.get(accountId)
      if (queue.prioritizing || isDisconnecting()) return false
      if (active && active !== send && queue.entries.includes(active)) return false
      return queue.entries.find(entry => !entry.held) === send
    }
    const waitForSlot = async () => {
      while (!hasSlot() && queue.entries.includes(send)) {
        replay?.onQueued()
        await new Promise<void>(wake => queue.waiting.add(wake))
      }
    }
    hermesOutbox.set(message.id, send)
    const canSend = () => !send.cancelled && send.accountIsCurrent() && !isHermesAuthExpired(accountId) &&
      !isConfirmedManualDisconnect() &&
      get().bots.some(entry => entry.id === botId && !entry.hermesProfileMissing &&
        entry.activeAccountId === accountId && entry.accountIds.includes(accountId))
    const guide = (external: boolean, allowNewTurn = false) => {
      const target = hermesModelTargetKey(accountId, hermesStatusSessionId(send.bot))
      if (send.held || queue.prioritizing || !canSend() || isDisconnecting() || !send.bot.hermesFace || send.message.delivery !== 'queued' || send.message.attachments?.length ||
          send.message.replyToId || send.message.hermesRejectedSetting || pendingApproval(send.bot) || isHermesSessionCompressing(useHermesSessionActivity.getState(), target) ||
          get().activity[accountId]?.code === 'compacting') return
      send.externalSteer = external ? true : undefined
      showDelivery({ delivery: 'sending', hermesSteer: true, error: undefined, createdAt: Date.now() })
      return deliver(botId, message.id, false, send, allowNewTurn)
    }
    if (previous) {
      if (message.delivery !== 'queued') showDelivery({ delivery: 'queued', error: undefined })
      let guided: ReturnType<typeof guide>
      const revertGuided = (outcome: Awaited<ReturnType<typeof guide>>) => {
        if (outcome !== 'turn-idle' && outcome !== 'steer-fallback-queue') return
        if (send.cancelled || !send.accountIsCurrent()) return
        send.externalSteer = undefined
        if (outcome === 'steer-fallback-queue') send.mergeMode = 'queue'
        if (send.message.delivery !== 'queued' || send.message.hermesSteer || send.message.error !== undefined) {
          showDelivery({ delivery: 'queued', hermesSteer: undefined, error: undefined })
        }
      }
      send.checkNow = () => {
        const running = activeHermesSends.get(accountId)
        if (running && sameHermesTarget(send.bot, running.bot) && running.message.delivery === 'accepted' &&
            !waitingForApproval(send.bot)) {
          const attempt = guide(false, true)
          if (attempt) {
            guided = attempt.then(outcome => {
              revertGuided(outcome)
              return outcome
            })
          }
        }
      }
      await waitForSlot()
      send.checkNow = undefined
      if (guided) {
        const outcome = await guided
        if (outcome === 'turn-idle' || outcome === 'steer-fallback-queue') {
          revertGuided(outcome)
        } else if (outcome !== 'approval-wait' && outcome !== 'steer-wait') {
          return
        }
      }
    }
    const fail = (error: string) => {
      if (send.cancelled) return
      showDelivery({ delivery: 'failed', error })
      send.finish()
    }
    const beginSend = () => {
      activeHermesSends.set(accountId, send)
      if (send.message.delivery === 'queued') {
        showDelivery({ delivery: 'sending', error: undefined, createdAt: Date.now() })
      } else if (send.message.delivery !== 'sending') {
        // A retry starts a new turn. Place the original prompt where its new reply will follow.
        showDelivery({ delivery: 'sending', error: undefined, createdAt: Date.now() })
      }
    }
    const waitForCheck = (ms: number, onWake = () => {}) => new Promise<void>(resolve => {
      const wake = () => {
        clearTimeout(timer)
        send.checkNow = undefined
        send.cancelWait = undefined
        resolve()
      }
      send.cancelWait = wake
      const timer = setTimeout(wake, ms)
      send.checkNow = () => { onWake(); wake() }
    })
    // Release the local waiter immediately if its read-only status query outlives the queue item.
    const readWhileQueued = <T,>(reading: Promise<T> | undefined) => new Promise<T | undefined>(resolve => {
      const cancel = () => resolve(undefined)
      send.cancelWait = cancel
      void Promise.resolve(reading).catch(() => undefined).then(result => {
        if (send.cancelWait === cancel) send.cancelWait = undefined
        resolve(result)
      })
    })
    let allowExternalSteer = true
    const waitForGateway = async (sessionId: string, turn: 'working' | 'waiting', delayBeforeFirstCheck: boolean) => {
      const rpc = electronBridge()?.hermes?.rpc
      showDelivery({ delivery: 'queued', error: hermesQueueReason(turn) })
      let delay = delayBeforeFirstCheck ? HERMES_QUEUE_STATUS_INTERVAL : 0
      let manualGuide = false
      const requestGuide = () => { manualGuide = true }
      const observeIdle = () => {
        // The next send is a new turn, even if another reply starts before submission.
        allowExternalSteer = false
        useHermesSessionActivity.getState().observeGatewayTurn(hermesModelTargetKey(accountId, sessionId), 'idle')
      }
      for (let failures = 0; canSend();) {
        if (!hasSlot()) await waitForSlot()
        if (!hasSlot()) continue
        if (delay) {
          await waitForCheck(delay, requestGuide)
          delay = 0
        }
        if (!canSend()) break
        if (!hasSlot()) continue
        send.checkNow = requestGuide
        const response = await readWhileQueued(rpc?.({ accountId, op: 'sessionLiveStatus', sessionId }))
        send.checkNow = undefined
        const autoSteer = allowExternalSteer && send.mergeMode === 'steer' &&
          !hasPendingHermesTurnSettings(usePrefsStore.getState(), send.bot)
        const shouldGuide = autoSteer || manualGuide
        const canStartNewTurn = autoSteer || manualGuide
        manualGuide = false
        const status = response?.ok ? response.data as HermesLiveSessionStatus : undefined
        if (!canSend()) break
        if (!hasSlot()) return true
        const approvals = useHermesApprovalNotices.getState()
        const notice = approvals.byAccount[accountId]
        if (status === 'idle' && notice && hasBotApproval(send.bot, notice)) {
          // The originating chat may have been closed before its approval card refreshed.
          const scope = { botId, sessionId: send.bot.activeSessionId, sessionKey: send.bot.hermesSessionKey }
          const result = await readWhileQueued(rpc?.({ accountId, op: 'listApprovals', scope, restore: true }))
          const snapshot = result?.ok ? result.data as HermesPendingApprovals | undefined : undefined
          if (!canSend()) break
          if (Array.isArray(snapshot?.pending) && !snapshot.pending.length && !snapshot.clarifies?.length &&
              !snapshot.approvalsUnsupported &&
              useHermesApprovalNotices.getState().byAccount[accountId] === notice) approvals.clear(accountId, scope)
        }
        if (pendingApproval(send.bot)) {
          delay = HERMES_QUEUE_STATUS_INTERVAL
          continue
        }
        if (status === 'idle') {
          observeIdle()
          return true
        }
        if (status === 'working' || status === 'waiting') {
          failures = 0
          if (status === 'waiting') send.mergeMode = 'queue'
          const guided = shouldGuide && status === 'working' ? guide(true, canStartNewTurn) : undefined
          if (guided) {
            const result = await guided
            if (result === 'turn-idle') {
              // The steer never reached the old turn. Keep the same queue slot.
              send.externalSteer = undefined
              observeIdle()
              showDelivery({ delivery: 'queued', hermesSteer: undefined, error: undefined })
              return true
            }
            if (result === 'steer-wait') {
              send.externalSteer = undefined
              delay = HERMES_QUEUE_STATUS_INTERVAL
              continue
            }
            if (result === 'steer-fallback-queue') {
              send.externalSteer = undefined
              send.mergeMode = 'queue'
              showDelivery({ delivery: 'queued', hermesSteer: undefined, error: hermesQueueReason('working') })
              delay = 0
              continue
            }
            if (result !== 'approval-wait') return false
            send.mergeMode = 'queue'
          }
          const error = hermesQueueReason(guided ? 'waiting' : status)
          if (send.message.error !== error) showDelivery({ delivery: 'queued', error })
        } else if (!rpc || status === 'unsupported') {
          fail(t('消息尚未发送。此网关无法查询上一轮是否结束，请在会话空闲后重试。'))
          return false
        } else {
          failures += 1
          const error = t('消息仍在队列。暂时无法确认网关状态，恢复后会继续检查')
          if (send.message.error !== error) showDelivery({ delivery: 'queued', error })
        }
        delay = Math.min(30_000, HERMES_QUEUE_STATUS_INTERVAL * 2 ** Math.min(failures, 3))
      }
      fail(profileIsMissing(botId) ? t(MISSING_PROFILE_SEND_ERROR) : t('网关连接已变更，排队消息未发送'))
      return false
    }

    let busyRejections = 0
    while (canSend()) {
      if (!hasSlot()) await waitForSlot()
      if (!hasSlot()) continue
      const sessionId = send.bot.hermesFace ? hermesStatusSessionId(send.bot) : undefined
      const target = hermesModelTargetKey(accountId, sessionId)
      const activity = useHermesSessionActivity.getState()
      const waiting = pendingApproval(send.bot)
      if (waiting && !sessionId) {
        showDelivery({ delivery: 'queued', error: hermesQueueReason('waiting') })
        await waitForCheck(HERMES_QUEUE_STATUS_INTERVAL)
        continue
      }
      const turn = waiting ? 'waiting' : activity.gatewayTurns[target]
      const completion = activity.turnCompletions[target]
      const settling = Boolean(completion && Date.now() - completion.at < HERMES_COMPLETION_SETTLE_MS)
      if (sessionId && !turn && settling && !send.message.hermesSteer && send.mergeMode !== 'stop-and-send') {
        // Ask the gateway before opening a new turn: a just-finished local reply may
        // still be a live turn upstream. Queue/steer instead of superseding it.
        const response = await readWhileQueued(electronBridge()?.hermes?.rpc({
          accountId, op: 'sessionLiveStatus', sessionId
        }))
        if (!canSend()) break
        const status = response?.ok ? response.data as HermesLiveSessionStatus : undefined
        if (status === 'working' || status === 'waiting') {
          if (!await waitForGateway(sessionId, status, false)) return
        }
      }
      if (sessionId && (busyRejections || turn)) {
        if (turn === 'waiting') send.mergeMode = 'queue'
        // The turn can end between the refusal and the status check. If a retry is
        // refused too, keep the interval even if the status snapshot keeps saying idle.
        if (!await waitForGateway(sessionId, turn ?? 'working', busyRejections > 1)) return
      }
      if (!canSend()) break
      if (!hasSlot()) continue
      beginSend()
      if (await deliver(botId, message.id, false, send) !== 'gateway-busy') return
      if (activeHermesSends.get(accountId) === send) {
        activeHermesSends.delete(accountId)
        // An earlier slot may have been resumed while this request was in flight.
        wakeQueue(queue)
      }
      busyRejections += 1
    }
    fail(profileIsMissing(botId) ? t(MISSING_PROFILE_SEND_ERROR) : t('网关连接已变更，排队消息未发送'))
  }

  const createHermesBurst = ({
    botId,
    accountId,
    messageId,
    provisional,
    dispatch,
    immediate
  }: {
    botId: string
    accountId: string
    messageId: string
    provisional: HermesSend
    dispatch: () => Promise<void>
    immediate: boolean
  }): Promise<void> => {
    let resolve!: () => void
    const done = new Promise<void>(finish => { resolve = finish })
    const deadline = Date.now() + HERMES_BURST_MAX_MS
    const takeBatch = () => {
      if (hermesBursts.get(accountId) !== batch) return false
      hermesBursts.delete(accountId)
      clearTimeout(batch.timer)
      return true
    }
    const batch: HermesBurst = {
      send: provisional,
      done,
      extend: () => {
        clearTimeout(batch.timer)
        batch.timer = setTimeout(batch.flush, Math.max(0, Math.min(HERMES_BURST_PAUSE_MS, deadline - Date.now())))
      },
      cancel: (discard = false) => {
        if (!takeBatch()) return
        hermesQueuedAt.delete(messageId)
        if (!discard) {
          provisional.message = { ...provisional.message, delivery: 'failed', error: t('已在发送前停止，可重试') }
          updateMessage(botId, messageId, provisional.message)
        }
        provisional.finish()
        resolve()
      },
      flush: () => {
        if (!takeBatch()) return
        void dispatch().catch(error => {
          if (provisional.cancelled) return
          hermesQueuedAt.delete(messageId)
          provisional.message = { ...provisional.message, delivery: 'failed', error: errorMessage(error) }
          updateMessage(botId, messageId, provisional.message)
          provisional.finish()
        }).finally(resolve)
      }
    }
    hermesOutbox.set(messageId, provisional)
    hermesBursts.set(accountId, batch)
    if (immediate) batch.flush()
    else batch.extend()
    return done
  }

  return { queueHermesSend, createHermesBurst }
}
