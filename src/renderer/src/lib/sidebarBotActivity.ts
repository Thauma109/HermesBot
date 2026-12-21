import type { Bot, BotAccount, ChatMessage } from '@/types'
import type { HermesBotState, HermesReplyStatus } from '@/store/botStoreTypes'
import type { HermesBackgroundProcessCounts } from '@/store/hermesBackgroundProcesses'
import type { HermesSubagentProgress } from '@/store/hermesSubagentProgress'
import { pendingRelayRound } from '@/lib/hermesRelayPending'
import * as approvalNoticesModule from '@/store/hermesApprovalNotices'
import { hermesLoginVersion } from '@/store/hermesLogin'
import * as sessionActivityModule from '@/store/hermesSessionActivity'
import * as subagentProgressModule from '@/store/hermesSubagentProgress'
import * as prefsStoreModule from '@/store/prefsStore'

export type SidebarBotActivityTier = 0 | 1 | 2

type FullSessionActivityState = ReturnType<typeof sessionActivityModule.useHermesSessionActivity.getState>
type ApprovalNotice = ReturnType<typeof approvalNoticesModule.useHermesApprovalNotices.getState>['byAccount'][string]

let botStateReader: (() => SidebarBotStateSlice | undefined) | undefined
let backgroundCountsReader: (() => HermesBackgroundProcessCounts | undefined) | undefined

/** Registered once by botStore / hermesBackgroundProcesses to avoid circular runtime imports. */
export function registerSidebarActivityReaders(readers: {
  readBotState?: () => SidebarBotStateSlice | undefined
  readBackgroundCounts?: () => HermesBackgroundProcessCounts | undefined
}): void {
  if (readers.readBotState) botStateReader = readers.readBotState
  if (readers.readBackgroundCounts) backgroundCountsReader = readers.readBackgroundCounts
}

export type SidebarSessionActivitySnapshot = Pick<
  FullSessionActivityState,
  'gatewayTurns' | 'gatewayReadFailures' | 'gatewayPendingChecks' | 'manualCompressions' | 'pendingCompressions' | 'relayClockTick'
>

export interface SidebarBotActivitySnapshot {
  accounts?: Record<string, BotAccount>
  typing?: Record<string, boolean>
  messages?: Record<string, ChatMessage[]>
  hermesReplies?: Record<string, HermesReplyStatus>
  approvalsByAccount?: Record<string, ApprovalNotice>
  sessionActivity?: Partial<SidebarSessionActivitySnapshot>
  subagentsBySession?: Record<string, Pick<HermesSubagentProgress, 'busy' | 'count'>>
  /** Live running background-process snapshot map from `hermesBackgroundProcesses`. */
  backgroundCounts?: HermesBackgroundProcessCounts
  /** Optional count map keyed by `hermesModelTargetKey(accountId, statusSessionId)` or `bot.id`. */
  backgroundCountBySession?: Record<string, number>
  /** Precomputed set of bots currently waiting on a relay round (avoids raw `messages` subscription in BotList). */
  relayWaitBotIds?: ReadonlySet<string>
}

export type SidebarBotStateSlice = Partial<
  Pick<HermesBotState, 'accounts' | 'typing' | 'messages' | 'hermesReplies'>
>

const EMPTY_RECORD: Record<string, never> = {}

function optionalExport<T extends object, K extends keyof T>(mod: T, key: K): T[K] | undefined {
  return Object.prototype.hasOwnProperty.call(mod, key) ? mod[key] : undefined
}

function fallbackStatusSessionId(bot: Bot): string | undefined {
  const id = bot.activeSessionId ?? (!bot.hermesSessionKey ? bot.hermesPreview?.sessionId : undefined)
  return id?.startsWith('draft_') ? undefined : id
}

/** Read a live snapshot across botStore and auxiliary Hermes activity stores. */
export function readSidebarBotActivitySnapshot(botState?: SidebarBotStateSlice): SidebarBotActivitySnapshot {
  const state = botState ?? botStateReader?.()
  const approvalsByAccount = optionalExport(approvalNoticesModule, 'useHermesApprovalNotices')?.getState?.().byAccount
  const sessionActivity = optionalExport(sessionActivityModule, 'useHermesSessionActivity')?.getState?.()
  const subagentsBySession = optionalExport(subagentProgressModule, 'useHermesSubagentProgress')?.getState?.().bySession
  const backgroundCounts = backgroundCountsReader?.()

  return {
    accounts: state?.accounts,
    typing: state?.typing,
    messages: state?.messages,
    hermesReplies: state?.hermesReplies,
    approvalsByAccount,
    sessionActivity,
    subagentsBySession,
    backgroundCounts
  }
}

/**
 * Activity tier for sidebar ordering within a group (aligned with `useHermesBotStatus` + `BotRow`):
 * - 0: working / waiting for approval / active subagents / running background scripts
 * - 1: unread new reply
 * - 2: idle / offline / error
 */
export function botSidebarActivityTier(bot: Bot, snapshot: SidebarBotActivitySnapshot): SidebarBotActivityTier {
  const accountId = bot.activeAccountId
  const connection = snapshot.accounts?.[accountId]?.status ?? 'offline'
  if (bot.platformId !== 'hermes' || connection === 'offline' || connection === 'error') {
    return 2
  }

  const typing = snapshot.typing?.[bot.id] === true
  const notice = snapshot.approvalsByAccount?.[accountId]
  const hasApprovalFn = optionalExport(approvalNoticesModule, 'hasBotApproval')
  const approval = typeof hasApprovalFn === 'function'
    ? hasApprovalFn(bot, notice)
    : Boolean(
        notice &&
        notice.botId === bot.id &&
        notice.sessionId === bot.activeSessionId &&
        notice.sessionKey === bot.hermesSessionKey
      )

  const statusSessionIdFn = optionalExport(sessionActivityModule, 'hermesStatusSessionId')
  const statusSessionId = typeof statusSessionIdFn === 'function'
    ? statusSessionIdFn(bot)
    : fallbackStatusSessionId(bot)

  const targetKeyFn = optionalExport(prefsStoreModule, 'hermesModelTargetKey')
  const session = typeof targetKeyFn === 'function'
    ? targetKeyFn(accountId, statusSessionId)
    : JSON.stringify([accountId, statusSessionId ?? ''])

  const rawSessionActivity = snapshot.sessionActivity
  const normalizedSessionActivity = rawSessionActivity
    ? {
        gatewayTurns: rawSessionActivity.gatewayTurns ?? EMPTY_RECORD,
        gatewayReadFailures: rawSessionActivity.gatewayReadFailures ?? EMPTY_RECORD,
        gatewayPendingChecks: rawSessionActivity.gatewayPendingChecks ?? EMPTY_RECORD,
        manualCompressions: rawSessionActivity.manualCompressions ?? EMPTY_RECORD,
        pendingCompressions: rawSessionActivity.pendingCompressions ?? EMPTY_RECORD,
        relayClockTick: rawSessionActivity.relayClockTick ?? 0
      } as FullSessionActivityState
    : undefined

  const presentedTurnFn = optionalExport(sessionActivityModule, 'presentedGatewayTurn')
  const gatewayTurn = normalizedSessionActivity
    ? (typeof presentedTurnFn === 'function'
        ? presentedTurnFn(normalizedSessionActivity, session)
        : normalizedSessionActivity.gatewayTurns[session])
    : undefined

  const isCompressingFn = optionalExport(sessionActivityModule, 'isHermesSessionCompressing')
  const manualCompression = normalizedSessionActivity
    ? (typeof isCompressingFn === 'function'
        ? isCompressingFn(normalizedSessionActivity, session, gatewayTurn)
        : Boolean(normalizedSessionActivity.manualCompressions[session]))
    : false

  void normalizedSessionActivity?.relayClockTick
  const relayWait = snapshot.relayWaitBotIds !== undefined
    ? snapshot.relayWaitBotIds.has(bot.id)
    : Boolean(pendingRelayRound(snapshot.messages?.[bot.id]))

  const subagentProgress = snapshot.subagentsBySession?.[session]
  const subagentCount = subagentProgress?.busy ? subagentProgress.count : 0

  let liveBackgroundCount = 0
  if (snapshot.backgroundCounts && !bot.hermesProfileMissing && statusSessionId && statusSessionId.length <= 200 && !/[^a-zA-Z0-9_-]/.test(statusSessionId)) {
    const bgEntry = snapshot.backgroundCounts.get(bot.id)
    if (
      bgEntry &&
      bgEntry.target.accountId === accountId &&
      bgEntry.target.sessionId === statusSessionId &&
      bgEntry.target.loginVersion === hermesLoginVersion(accountId)
    ) {
      liveBackgroundCount = bgEntry.count
    }
  }
  const overrideBackgroundCount =
    snapshot.backgroundCountBySession?.[session] ??
    snapshot.backgroundCountBySession?.[bot.id] ??
    0
  const backgroundCount = Math.max(liveBackgroundCount, overrideBackgroundCount)

  if (
    approval ||
    gatewayTurn === 'waiting' ||
    (typing && connection === 'attention') ||
    typing ||
    manualCompression ||
    gatewayTurn === 'working' ||
    relayWait ||
    subagentCount > 0 ||
    backgroundCount > 0
  ) {
    return 0
  }

  if (gatewayTurn !== 'unconfirmed') {
    const unreadBot = statusSessionId ? { ...bot, activeSessionId: statusSessionId } : bot
    const scopeFn = optionalExport(prefsStoreModule, 'hermesConversationScope')
    const scope = typeof scopeFn === 'function'
      ? scopeFn(unreadBot)
      : JSON.stringify([unreadBot.id, unreadBot.activeAccountId, unreadBot.activeSessionId ?? unreadBot.hermesSessionKey ?? ''])
    if (snapshot.hermesReplies?.[scope]?.unread === true) {
      return 1
    }
  }

  return 2
}

/** Stable sort within a single sidebar group: tier 0 > tier 1 > tier 2, preserving original order within each tier. */
export function sortGroupBotsByActivity(
  groupBots: Bot[],
  snapshot: SidebarBotActivitySnapshot
): Bot[] {
  if (groupBots.length <= 1) return groupBots
  const tiers = new Map<Bot, SidebarBotActivityTier>()
  let alreadySorted = true
  let prevTier: SidebarBotActivityTier = 0
  for (let i = 0; i < groupBots.length; i++) {
    const bot = groupBots[i]!
    const tier = botSidebarActivityTier(bot, snapshot)
    tiers.set(bot, tier)
    if (i > 0 && tier < prevTier) alreadySorted = false
    prevTier = tier
  }
  if (alreadySorted) return groupBots
  return groupBots.slice().sort((a, b) => (tiers.get(a) ?? 2) - (tiers.get(b) ?? 2))
}
