import type { AttachmentMeta } from '@adapters/types'
import type { HermesCompressionReply } from '@shared/ipc'
import { HERMES_REASONING_CHOICES, isHermesReasoningEffort } from '@shared/hermesSettings'
import { getBridge } from '@/lib/bridge'
import { localizeText, t } from '@/lib/i18n'
import { downloadHermesSession } from '@/services/hermesSessionExport'
import { useBotStore } from '@/store/botStore'
import { findHermesRewindTurn, REWIND_SYNC_REQUIRED } from '@/store/hermesRewind'
import { hermesSessionCreationReason } from '@/store/hermesSessionCreation'
import { dashboardTextError } from '@/store/hermesMessageText'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { describeHermesContext, formatHermesTokens, refreshHermesSessionDetails, useHermesSessionDetails } from '@/store/hermesSessionDetails'
import { useHermesSessionActivity } from '@/store/hermesSessionActivity'
import { readHermesSessionModel } from '@/store/hermesSessionModel'
import { hermesModelTargetKey, usePrefsStore } from '@/store/prefsStore'
import type { Bot } from '@/types'

const commands = [
  { name: 'context', description: '查看会话的上下文用量与剩余空间', dashboard: true },
  { name: 'usage', description: '查看历史用量、按模型和日期统计，以及当前会话用量', dashboard: true },
  { name: 'compress', description: '压缩当前会话的上下文', dashboard: true },
  { name: 'search', description: '搜索历史会话，用法：/search 关键词', dashboard: true },
  { name: 'export', description: '导出当前会话为 JSON 文件', dashboard: true },
  { name: 'new', description: '开始新会话' },
  { name: 'model', description: '查看当前会话模型', dashboard: true },
  { name: 'reasoning', description: '查看思考深度，或用 /reasoning high 设置下一条消息', dashboard: true },
  { name: 'steer', description: '向正在运行的回复追加指示', running: true, dashboard: true },
  { name: 'undo', description: '回退最近 N 轮对话（默认 1 轮），用法：/undo [N]', dashboard: true },
  { name: 'retry', description: '回退并重新生成上一轮回复', dashboard: true },
  { name: 'stop', description: '停止当前回复', running: true },
  { name: 'help', description: '查看可用的斜杠命令' }
] as const satisfies ReadonlyArray<{ name: string; description: string; dashboard?: boolean; running?: boolean }>

export function hermesCommands(dashboard: boolean, running: boolean) {
  return commands
    .filter(command => (!('dashboard' in command) || dashboard) && (!('running' in command) || running))
    .map(command => ({ ...command, description: t(command.description) }))
}

export function parseHermesSlash(text: string) {
  const match = /^\/([a-z][a-z0-9_-]*)(?:[ \t]+([\s\S]*))?$/i.exec(text.trim())
  if (!match) return undefined
  const name = match[1]!.toLowerCase()
  return { name: name === 'compact' ? 'compress' : name, argument: match[2]?.trim() ?? '' }
}

export const KEEP_COMMAND_DRAFT = Symbol('keep-command-draft')

type Slash = NonNullable<ReturnType<typeof parseHermesSlash>>

export async function runHermesSlash({ name, argument }: Slash, {
  bot, typing, onSend, onCancel, onUsage, onAccepted
}: {
  bot: Bot
  typing: boolean
  onSend?: (text: string, attachments: AttachmentMeta[]) => boolean | void
  onCancel?: () => void
  onUsage?: (sessionId?: string) => void
  onAccepted?: () => void
}): Promise<string | typeof KEEP_COMMAND_DRAFT | undefined> {
  const available = hermesCommands(Boolean(bot.hermesFace), typing)
  if (!available.some(command => command.name === name)) {
    throw new Error(t('此会话暂不支持该命令，可输入 /help 查看可用命令'))
  }
  if (argument && name !== 'reasoning' && name !== 'steer' && name !== 'search' && name !== 'undo') throw new Error(t('/{name} 目前无需参数', { name }))
  const { activeAccountId: accountId, activeSessionId: sessionId } = bot
  const target = hermesModelTargetKey(accountId, sessionId)
  const hermes = getBridge()?.hermes
  const stored = sessionId && !sessionId.startsWith('draft_') ? sessionId : undefined
  const readModel = async () => stored ? readHermesSessionModel(accountId, stored) : undefined

  switch (name) {
    case 'help':
      return available.map(command => '/' + command.name).join(' · ')
    case 'new': {
      const state = useBotStore.getState()
      if (state.creatingHermesSessions[bot.id]) return KEEP_COMMAND_DRAFT
      const reason = hermesSessionCreationReason(state, bot)
      if (reason) throw new Error(localizeText(reason))
      // The store reports actual failures in ChatArea. Never consume input
      // on a failed or superseded request, or publish an error in a new view.
      if (!await state.startNewHermesSession(bot)) return KEEP_COMMAND_DRAFT
      return
    }
    case 'stop':
      onCancel?.()
      return
    case 'steer': {
      if (!argument) throw new Error(t('请输入 /steer 后要追加的内容'))
      const reason = dashboardTextError({ text: argument })
      if (reason) throw new Error(reason)
      if (!onSend) throw new Error(t('当前入口无法发送追加指示'))
      if (onSend(argument, []) === false) return KEEP_COMMAND_DRAFT
      return
    }
    case 'model': {
      const model = await readModel()
      const route = model?.id ? [model.provider, model.id].filter(Boolean).join(' / ') : undefined
      return route ? t('当前模型 · {route}', { route }) : t('网关还没有返回当前模型')
    }
    case 'reasoning': {
      if (argument) {
        const effort = argument.toLowerCase()
        if (typing) throw new Error(t('请等当前回复结束后再调整思考深度'))
        if (!isHermesReasoningEffort(effort)) {
          throw new Error(t('可用级别 · {levels}', { levels: HERMES_REASONING_CHOICES.map(([level]) => level).join(' / ') }))
        }
        usePrefsStore.getState().setPendingHermesReasoning(target, effort)
        return t('下一条消息的思考深度已选为 {effort}', { effort })
      }
      const current = (await readModel().catch(() => undefined))?.reasoningEffort
      const pending = usePrefsStore.getState().pendingHermesReasoning[target]
      const currentLabel = current ?? t('暂未读到')
      return pending
        ? t('当前思考深度 · {current}　下一条消息 · {pending}', { current: currentLabel, pending })
        : t('当前思考深度 · {current}', { current: currentLabel })
    }
    case 'usage':
    case 'context': {
      if (name === 'usage' && onUsage) {
        onUsage(stored)
        return
      }
      const details = stored
        ? await refreshHermesSessionDetails(accountId, stored).catch(() => useHermesSessionDetails.getState().sessions[target])
        : undefined
      const context = details?.usage ? localizeText(describeHermesContext(details.usage)) : t('还没有可用的会话读数')
      const totals = details?.totals
      return name === 'usage' && totals
        ? t('{context} · 累计输入 {input}，输出 {output} tokens', {
            context,
            input: formatHermesTokens(totals.input),
            output: formatHermesTokens(totals.output)
          })
        : context
    }
    case 'compress': {
      if (typing) throw new Error(t('请等当前回复结束后再压缩'))
      if (!stored) throw new Error(t('当前会话还没有可压缩的内容'))
      const activity = useHermesSessionActivity.getState()
      if (!activity.beginCompression(target)) throw new Error(t('当前会话正在压缩'))
      const version = hermesLoginVersion(accountId)
      try {
        const reply = await hermes?.rpc({ accountId, sessionId: stored, op: 'compressSession' })
        if (!reply?.ok) throw new Error(reply?.message ? localizeText(reply.message) : t('暂时无法连接 Hermes 网关'))
        if (hermesLoginVersion(accountId) !== version) throw new Error(t('Hermes 登录已更改，请重试'))
        const result = reply.data as HermesCompressionReply
        useHermesSessionDetails.getState().observe(accountId, stored, result)
        activity.completeGatewayTurn(target)
        if (result.status === 'noop') return t('上下文无需压缩')
        const current = useBotStore.getState().bots.find(candidate => candidate.id === bot.id)
        if (current?.activeAccountId === accountId && current.activeSessionId === stored) {
          void useBotStore.getState().refreshHermesChat(bot.id)
        }
        return
      } finally {
        activity.finishCompression(target)
      }
    }
    case 'search': {
      if (!argument) throw new Error(t('请输入 /search 后要搜索的关键词'))
      const reply = await hermes?.rpc({ accountId, op: 'searchSessions', query: argument, limit: 10 })
      if (!reply?.ok) throw new Error(reply?.message ? localizeText(reply.message) : t('搜索会话失败'))
      const rows = Array.isArray(reply.data) ? (reply.data as Array<{ id: string; title?: string | null; preview?: string | null }>) : []
      if (!rows.length) return t('没有找到包含「{query}」的历史会话', { query: argument })
      const sessions = rows.slice(0, 5)
        .map(row => `${row.title || row.preview || row.id} (${row.id.slice(0, 8)})`)
        .join(' · ')
      return t('匹配会话（可在右栏「管理 → 会话」切换）：{sessions}', { sessions })
    }
    case 'export': {
      if (!stored) throw new Error(t('当前会话还没有可导出的内容'))
      const filename = await downloadHermesSession(accountId, stored)
      return t('Download started: {filename}', { filename })
    }
    case 'undo': {
      if (typing) throw new Error(t('请等当前回复结束后再执行 /undo'))
      if (!stored) throw new Error(t('当前会话还没有可回退的历史消息'))
      let turns = 1
      if (argument) {
        if (!/^\d+$/.test(argument)) throw new Error(t('用法：/undo [轮数]，例如 /undo 或 /undo 2'))
        turns = Number(argument)
        if (!Number.isSafeInteger(turns) || turns < 1 || turns > 50) {
          throw new Error(t('回退轮数需为 1 到 50 之间的正整数'))
        }
      }
      const store = useBotStore.getState()
      const target = findHermesRewindTurn(store.messages[bot.id] ?? [], turns)
      if (target.status === 'unsynced') throw new Error(localizeText(REWIND_SYNC_REQUIRED))
      if (target.status === 'missing') {
        if (!target.loaded) throw new Error(t('当前会话没有可回退的服务端历史消息'))
        throw new Error(t('当前仅加载了 {loaded} 轮可回退消息，无法回退 {turns} 轮', { loaded: target.loaded, turns }))
      }
      let blockedReason: string | undefined
      let committed = false
      const rewound = await store.rewindHermesSession?.(bot.id, target.rowId, reason => { blockedReason = reason },
        () => { committed = true })
      if (!rewound) {
        if (committed) return
        const fallback = blockedReason || useBotStore.getState().chatActionErrors[bot.id]
        throw new Error(fallback ? localizeText(fallback) : t('回退失败，请重试'))
      }
      return rewound.rewoundCount > 0
        ? t('已回退最近 {turns} 轮（移除 {removed} 条消息）', { turns, removed: rewound.rewoundCount })
        : t('已回退最近 {turns} 轮', { turns })
    }
    case 'retry': {
      if (typing) throw new Error(t('请等当前回复结束后再执行 /retry'))
      if (!stored) throw new Error(t('当前会话还没有可重试的历史消息'))
      const outcome = onAccepted
        ? await useBotStore.getState().retryLastHermesMessage(bot, onAccepted)
        : await useBotStore.getState().retryLastHermesMessage(bot)
      if (outcome === 'not-rewound') return KEEP_COMMAND_DRAFT
      // Consume the command after rewind. The message itself owns any pending
      // or failed send, so pressing Enter cannot rewind the preceding turn.
      if (outcome === 'sent') return t('已回退并重新发送上一轮消息')
      return
    }
    default:
      throw new Error(t('此会话暂不支持该命令'))
  }
}
