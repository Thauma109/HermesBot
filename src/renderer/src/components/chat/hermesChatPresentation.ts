import type { PresentedGatewayTurn } from '@/store/hermesSessionActivity'
import type { ChatMessage, ChatToolCall } from '@/types'
import { t } from '@/lib/i18n'
import { pendingRelayRound } from '@/lib/hermesRelayPending'

export const HERMES_COMPACTING_LABEL = 'Compressing'

export function isHermesCompactionPhase(phase?: string) {
  return phase === 'compacting' || phase === 'compressing'
}

const actionLabels = new Map([
  ['search', '正在搜索'], ['web_search', '正在搜索'], ['x_search', '正在搜索'],
  ['search_files', '正在搜索文件'], ['session_search', '正在查找会话'],
  ['web_extract', '正在阅读网页'], ['browser_navigate', '正在打开网页'], ['browser_exec', '正在操作网页'],
  ['read_file', '正在读取文件'], ['skill_view', '正在读取技能'],
  ['write_file', '正在写入文件'], ['patch', '正在编辑文件'],
  ['terminal', '正在运行命令'], ['execute_code', '正在运行代码'],
  ['image_generate', '正在生成图片'], ['image_gen', '正在生成图片'], ['vision_analyze', '正在查看图片'],
  ['delegate_task', '正在分派任务']
])

export function isHermesChatMessage(message: ChatMessage): boolean {
  return message.role === 'user' ||
    Boolean(message.systemNotice || message.text.trim() || message.media?.length || message.attachments?.length)
}

/** Map a lowercase search hit back to UTF-16 offsets in the original DOM text. */
export function chatSearchOffsets(text: string, lowercaseNeedle: string): [number, number] | undefined {
  const lower = text.toLowerCase()
  const match = lower.indexOf(lowercaseNeedle)
  if (match < 0 || !lowercaseNeedle) return
  const matchEnd = match + lowercaseNeedle.length
  if (lower.length === text.length) return [match, matchEnd]

  let start = 0
  let originalOffset = 0
  let lowerOffset = 0
  for (const character of text) {
    const nextLowerOffset = lowerOffset + character.toLowerCase().length
    if (lowerOffset <= match && match < nextLowerOffset) start = originalOffset
    originalOffset += character.length
    if (nextLowerOffset >= matchEnd) return [start, originalOffset]
    lowerOffset = nextLowerOffset
  }
}

export function hermesActionLabel(tool: ChatToolCall): string {
  return t(actionLabels.get(tool.name) || '正在处理')
}

export function latestHermesTurn(messages: readonly ChatMessage[] | undefined): ChatMessage | undefined {
  return messages?.findLast(message => !message.systemNotice && !message.hermesSteer && message.delivery !== 'queued')
}

export function isHermesPromptSending(messages: readonly ChatMessage[] | undefined): boolean {
  return messages?.findLast(message => message.role === 'user' && !message.hermesSteer &&
    message.delivery !== 'queued')?.delivery === 'sending'
}

/** Only the active turn's newest running action belongs in the waiting row. */
export function hermesWaitingLabel(last: ChatMessage | undefined, phase?: string): string | undefined {
  if (isHermesCompactionPhase(phase)) return HERMES_COMPACTING_LABEL
  if (phase === 'responding') return
  if (phase === 'thinking') return 'Thinking'
  const tool = last?.role === 'bot' && last.tools?.findLast(call =>
    call.status === 'running' && call.toolType !== 'hermes-reasoning')
  if (tool) return hermesActionLabel(tool)
  if (last?.role === 'bot' && isHermesChatMessage(last) && phase !== 'working') return
  return 'Thinking'
}

export function hermesActivityLabel(
  messages: readonly ChatMessage[] | undefined,
  typing: boolean,
  gatewayTurn: PresentedGatewayTurn | undefined,
  phase?: string,
  manualCompression?: boolean,
  approvalPending?: boolean,
  /** Maps a relay peer (profile id or bot name) to the name shown to the reader. */
  peerName?: (peer: string) => string,
  now?: number
): string | undefined {
  if (approvalPending || gatewayTurn === 'waiting') return t('等待操作')
  if (manualCompression || typing && isHermesCompactionPhase(phase)) return HERMES_COMPACTING_LABEL
  const relayRound = pendingRelayRound(messages, now)
  if (relayRound) return t('等 {peer} 回复', { peer: peerName?.(relayRound.other) ?? relayRound.other })
  if (typing && !isHermesPromptSending(messages)) return hermesWaitingLabel(latestHermesTurn(messages), phase)
  if (gatewayTurn === 'working') return 'Thinking'
  if (gatewayTurn === 'unconfirmed' && !typing) return t('状态暂未确认')
}
