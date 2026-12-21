import { localizeText, t } from '@/lib/i18n'
import type { Bot } from '@/types'

export async function cancelPlatformTurn(bot: Bot, requestId?: string, holdQueue?: boolean): Promise<void> {
  const bridge = typeof window === 'undefined' ? undefined : window.electron
  const res = await bridge?.hermes?.rpc?.({
    accountId: bot.activeAccountId,
    op: 'stopRun',
    ...(requestId ? { requestId } : {}),
    ...(holdQueue === true ? { holdQueue: true } : {})
  })
  if (res?.ok !== true) {
    throw Object.assign(new Error(res?.message ? localizeText(res.message) : t('未能确认停止 Hermes 运行')), res?.code ? { code: res.code } : {})
  }
  const receipt = res.data as { ok?: boolean; stopped?: boolean } | undefined
  if (!receipt || receipt.stopped === false || !(receipt.stopped === true || receipt.ok === true)) {
    throw new Error(t('未能确认停止 Hermes 运行'))
  }
}
