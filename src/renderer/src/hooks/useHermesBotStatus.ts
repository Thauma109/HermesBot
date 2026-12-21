import type { BotStatus } from '@/components/ui/Status'
import type { HermesAvatarMotion } from '@/components/hermes/GatewayFace'
import { isHermesCompactionPhase } from '@/components/chat/hermesChatPresentation'
import { selectBotLastMessageMeta } from '@/lib/selectors'
import { useBotStore } from '@/store/botStore'
import { useHermesApprovalNotices } from '@/store/hermesApprovalNotices'
import { hermesStatusSessionId, isHermesSessionCompressing, presentedGatewayTurn, useHermesSessionActivity } from '@/store/hermesSessionActivity'
import { useHermesSubagentProgress } from '@/store/hermesSubagentProgress'
import { pendingRelayRound } from '@/store/hermesRelayWork'
import { hermesConversationScope, hermesModelTargetKey } from '@/store/prefsStore'
import type { Bot } from '@/types'

export function useHermesBotStatus(bot: Bot): { status: BotStatus; motion: HermesAvatarMotion; compacting: boolean } {
  const accountId = bot.activeAccountId
  const connection = useBotStore(state => state.accounts[accountId]?.status ?? 'offline')
  const typing = useBotStore(state => state.typing[bot.id] === true)
  const approval = useHermesApprovalNotices(state => {
    const notice = state.byAccount[accountId]
    return notice?.botId === bot.id && notice.sessionId === bot.activeSessionId && notice.sessionKey === bot.hermesSessionKey
  })
  const statusSessionId = hermesStatusSessionId(bot)
  const unread = useBotStore(state => state.hermesReplies[hermesConversationScope(
    statusSessionId ? { ...bot, activeSessionId: statusSessionId } : bot
  )]?.unread)
  const session = hermesModelTargetKey(accountId, statusSessionId)
  const gatewayTurn = useHermesSessionActivity(state => presentedGatewayTurn(state, session))
  const manualCompression = useHermesSessionActivity(state => isHermesSessionCompressing(state, session, gatewayTurn))
  const relayClockTick = useHermesSessionActivity(state => state.relayClockTick)
  const phase = useBotStore(state => typing ? state.activity[accountId]?.code : undefined)
  // Work that a gateway turn does not report: waiting on another bot, or a running subagent.
  const relayWait = useBotStore(state => {
    void relayClockTick
    return pendingRelayRound(state.messages[bot.id])
  })
  const subagentCount = useHermesSubagentProgress(state => {
    const progress = state.bySession[hermesModelTargetKey(accountId, statusSessionId)]
    return progress?.busy ? progress.count : 0
  })

  let status: BotStatus = connection
  if (bot.platformId === 'hermes' && connection !== 'offline' && connection !== 'error') {
    if (approval || gatewayTurn === 'waiting' || typing && connection === 'attention') status = 'attention'
    else if (typing || manualCompression || gatewayTurn === 'working' || relayWait || subagentCount > 0) status = 'busy'
    else if (gatewayTurn === 'unconfirmed') status = 'unconfirmed'
    else status = unread ? 'unread' : 'online'
  }
  const compacting = status === 'busy' && (manualCompression || isHermesCompactionPhase(phase))
  const motion = useBotStore((state): HermesAvatarMotion => {
    if (status === 'offline' || status === 'error' || status === 'unconfirmed') return 'still'
    if (status === 'attention') return 'waiting'
    if (compacting) return 'tool'
    if (status !== 'busy') return 'idle'
    if (!typing) return 'thinking'
    if (selectBotLastMessageMeta(state, bot.id).lastUserDelivery === 'sending') return gatewayTurn === 'working' ? 'thinking' : 'idle'
    if (phase === 'working') return 'tool'
    return phase === 'responding' ? 'responding' : 'thinking'
  })
  return { status, motion, compacting }
}
