import type { Bot } from '@/types'
import { hermesModelTargetKey, type PrefsState } from './prefsStore'

export function pendingHermesTurnSettings(preferences: PrefsState, target: string) {
  const pendingModel = preferences.pendingHermesModels[target]
  const dashboardModel = pendingModel?.provider && preferences.hermesModelPickerEnabled &&
    !preferences.disabledHermesModels[pendingModel.preferenceKey]
    ? { id: pendingModel.id, provider: pendingModel.provider } : null
  const dashboardReasoningEffort = preferences.pendingHermesReasoning[target]
  return { pendingModel, dashboardModel, dashboardReasoningEffort }
}

// Steer adds text to an existing turn and cannot apply the next turn's settings.
export function hasPendingHermesTurnSettings(preferences: PrefsState, bot: Bot) {
  if (!bot.hermesFace) return false
  const target = hermesModelTargetKey(bot.activeAccountId, bot.activeSessionId)
  const { dashboardModel, dashboardReasoningEffort } = pendingHermesTurnSettings(preferences, target)
  return Boolean(dashboardModel || dashboardReasoningEffort)
}
