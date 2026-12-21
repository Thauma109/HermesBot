import { isHermesPromptSending } from '@/components/chat/hermesChatPresentation'
import { t } from '@/lib/i18n'
import { canSendFromAccount, isVisibleHermesBot } from '@/lib/selectors'
import type { Bot } from '@/types'
import type { HermesBotState } from './botStoreTypes'
import { hasBotApproval, useHermesApprovalNotices } from './hermesApprovalNotices'
import { pendingRelayRound } from '@/lib/hermesRelayPending'
import { hermesStatusSessionId, isHermesSessionCompressing, useHermesSessionActivity } from './hermesSessionActivity'
import { useHermesSubagentProgress } from './hermesSubagentProgress'
import { hermesModelTargetKey } from './prefsStore'

// All five user entry points and the final dispatch check use the same current
// target. A stale menu must not open a new conversation for another selection.
export function hermesSessionCreationReason(state: HermesBotState, source?: Bot): string | undefined {
  const bot = source && state.bots.find(row => row.id === source.id)
  if (!source || !bot || state.selectedBotId !== bot.id || !isVisibleHermesBot(bot, state.accounts) ||
      bot.activeAccountId !== source.activeAccountId || bot.activeSessionId !== source.activeSessionId ||
      bot.hermesSessionKey !== source.hermesSessionKey) return t('请先选择可用的 Bot')
  if (state.creatingHermesSessions[bot.id]) return t('正在新建会话…')
  const account = state.accounts[bot.activeAccountId]
  if (!canSendFromAccount(account)) return t('请先恢复连接')
  if (isHermesPromptSending(state.messages[bot.id])) return t('请等待当前消息送达')

  const typing = state.typing[bot.id]
  if (bot.hermesFace) {
    const target = hermesModelTargetKey(bot.activeAccountId, hermesStatusSessionId(bot))
    const activity = useHermesSessionActivity.getState()
    // A failed status refresh does not end the last confirmed turn.
    const turn = activity.gatewayTurns[target]
    if (turn === 'waiting' || (typing && account?.status === 'attention') ||
        hasBotApproval(bot, useHermesApprovalNotices.getState().byAccount[bot.activeAccountId])) {
      return t('请先处理当前会话的待办事项')
    }
    if (isHermesSessionCompressing(activity, target)) return t('请等待上下文压缩完成')
    if (turn === 'working') return t('请先等待或停止当前回复')
    const progress = useHermesSubagentProgress.getState().bySession[target]
    if ((progress?.busy && progress.count > 0) || pendingRelayRound(state.messages[bot.id])) {
      return t('请等待当前任务完成')
    }
  }
  if (typing) return t('请先等待或停止当前回复')
}
