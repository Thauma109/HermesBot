import { describe, expect, it, vi } from 'vitest'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { createHermesSendScheduler, type DeliverFn, type HermesSchedulerRuntime } from './hermesSendScheduler'
import type { HermesBotState, HermesSend, SendQueue } from './botStoreTypes'

function makeBot(id = 'bot-1', accountId = 'acc-1', sessionId = 'sess-1'): Bot {
  return {
    id,
    name: 'Hermes',
    emoji: '🤖',
    description: '',
    platformId: 'hermes',
    groupId: 'g-work',
    accountIds: [accountId],
    activeAccountId: accountId,
    activeSessionId: sessionId,
    memory: [],
    notes: '',
    createdAt: 0,
    unread: 0,
    hermesFace: {
      accountId,
      group: 'gw-1',
      profile: 'default',
      title: 'Hermes',
      shape: 'blob',
      color: '#22c55e',
      animated: false
    }
  }
}

function makeMessage(id: string, botId: string, accountId: string, delivery: ChatMessage['delivery']): ChatMessage {
  return {
    id,
    botId,
    accountId,
    role: 'user',
    text: 'follow-up',
    createdAt: 100,
    delivery
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

function setupScheduler(options: { deliver: DeliverFn; held?: boolean; accountCurrent?: () => boolean }) {
  const bot = makeBot()
  const runningMsg = makeMessage('msg-running', bot.id, bot.activeAccountId, 'accepted')
  const queuedMsg = makeMessage('msg-queued', bot.id, bot.activeAccountId, 'queued')

  const account: BotAccount = {
    id: bot.activeAccountId,
    platformId: 'hermes',
    displayName: 'Hermes',
    handle: '@default',
    status: 'online'
  }

  let state = {
    bots: [bot],
    accounts: { [bot.activeAccountId]: account },
    messages: { [bot.id]: [runningMsg, queuedMsg] },
    activity: {},
    hermesQueueHeld: options.held ? { [bot.id]: true } : {},
    inactiveFailedMessages: {},
    deletedHermesSessions: new Map()
  } as unknown as HermesBotState

  const set = (partial: unknown) => {
    const patch = typeof partial === 'function' ? partial(state) : partial
    if (patch && patch !== state) state = { ...state, ...patch }
  }
  const get = () => state

  const sendQueues = new Map<string, SendQueue>()
  const wakeQueue = (queue: SendQueue) => {
    const waiters = [...queue.waiting]
    queue.waiting.clear()
    for (const wake of waiters) wake()
  }
  const activeHermesSends = new Map<string, HermesSend>()
  const hermesOutbox = new Map<string, HermesSend>()
  const hermesQueuedAt = new Map<string, number>()
  const hermesBursts = new Map()

  const runningSend: HermesSend = {
    bot,
    message: runningMsg,
    accountIsCurrent: () => true,
    finish: () => {
      activeHermesSends.delete(bot.activeAccountId)
      const q = sendQueues.get(bot.activeAccountId)
      if (q) {
        const idx = q.entries.indexOf(runningSend)
        if (idx >= 0) q.entries.splice(idx, 1)
        wakeQueue(q)
      }
    }
  }
  activeHermesSends.set(bot.activeAccountId, runningSend)
  sendQueues.set(bot.activeAccountId, { entries: [runningSend], waiting: new Set() })

  const rt: HermesSchedulerRuntime = {
    sendQueues,
    wakeQueue,
    activeHermesSends,
    hermesOutbox,
    hermesQueuedAt,
    hermesBursts,
    watchAccount: () => options.accountCurrent ?? (() => true),
    updateMessage: (botId, messageId, patch) => {
      set({
        messages: {
          ...state.messages,
          [botId]: (state.messages[botId] ?? []).map(m => m.id === messageId ? { ...m, ...patch } : m)
        }
      })
    },
    sameHermesTarget: (a, b) => a.id === b.id && a.activeAccountId === b.activeAccountId && a.activeSessionId === b.activeSessionId,
    profileIsMissing: () => false,
    orderQueuedRows: rows => rows,
    pendingApproval: () => false,
    waitingForApproval: () => false
  }

  const scheduler = createHermesSendScheduler({ set: set as never, get, rt, deliver: options.deliver })
  return { bot, queuedMsg, runningSend, rt, scheduler, getState: get, setState: set }
}

describe('hermesSendScheduler guideQueuedMessage immediate revert', () => {
  it.each(['turn-idle', 'steer-fallback-queue'] as const)(
    'immediately reverts delivery from sending/hermesSteer to queued on %s while still waiting behind waitForSlot()',
    async outcome => {
      const steer = deferred<Awaited<ReturnType<DeliverFn>>>()
      const deliver = vi.fn<DeliverFn>()
        .mockImplementationOnce(() => steer.promise)
        .mockResolvedValue(undefined)

      const { bot, queuedMsg, runningSend, rt, scheduler, getState, setState } = setupScheduler({
        deliver,
        held: true
      })

      const run = scheduler.queueHermesSend(bot, queuedMsg, 'steer')
      const queuedSend = rt.hermesOutbox.get(queuedMsg.id)!
      expect(queuedSend).toBeDefined()
      expect(queuedSend.checkNow).toBeDefined()

      // User clicks "guide now" while the queue is blocked behind runningSend & held queue
      queuedSend.checkNow!()
      expect(getState().messages[bot.id]!.find(m => m.id === queuedMsg.id)).toMatchObject({
        delivery: 'sending',
        hermesSteer: true
      })

      // Steer settles BEFORE waitForSlot() releases
      steer.resolve(outcome)
      await Promise.resolve()
      await Promise.resolve()

      // Must immediately revert to queued without waiting for waitForSlot()
      const row = getState().messages[bot.id]!.find(m => m.id === queuedMsg.id)!
      expect(row.delivery).toBe('queued')
      expect(row.hermesSteer).toBeUndefined()
      expect(row.error).toBeUndefined()
      expect(queuedSend.externalSteer).toBeUndefined()
      expect(queuedSend.mergeMode).toBe(outcome === 'steer-fallback-queue' ? 'queue' : 'steer')

      // Cleanup: release running turn & unhold queue so the queued message proceeds normally
      runningSend.finish()
      setState({ hermesQueueHeld: {} })
      rt.wakeQueue(rt.sendQueues.get(bot.activeAccountId)!)
      await run
      expect(deliver).toHaveBeenCalledTimes(2)
    }
  )

  it('does not overwrite a cancelled queued send when an in-flight guide settles to steer-fallback-queue', async () => {
    const steer = deferred<Awaited<ReturnType<DeliverFn>>>()
    const deliver = vi.fn<DeliverFn>().mockImplementationOnce(() => steer.promise)
    const { bot, queuedMsg, runningSend, rt, scheduler, getState } = setupScheduler({ deliver })

    const run = scheduler.queueHermesSend(bot, queuedMsg, 'steer')
    const queuedSend = rt.hermesOutbox.get(queuedMsg.id)!
    queuedSend.checkNow!()

    // Cancel and mark failed before steer settles
    queuedSend.cancelled = true
    rt.updateMessage(bot.id, queuedMsg.id, { delivery: 'failed', error: 'cancelled' })
    steer.resolve('steer-fallback-queue')
    await Promise.resolve()
    await Promise.resolve()

    expect(getState().messages[bot.id]!.find(m => m.id === queuedMsg.id)).toMatchObject({
      delivery: 'failed',
      error: 'cancelled'
    })

    runningSend.finish()
    await run
  })
})
