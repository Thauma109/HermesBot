import type { HermesToolHistoryRow } from '@shared/ipc'
import type { ChatMessage } from '@/types'

export const HERMES_TOOL_WINDOW_SIZE = 20
type Tool = NonNullable<HermesToolHistoryRow['tools']>[number]

export function toolHistoryRows(messages: readonly ChatMessage[]): HermesToolHistoryRow[] {
  return messages.filter(message => message.delivery !== 'queued').map(message => ({
    id: message.id, role: message.role === 'user' ? 'user' : 'assistant', createdAt: message.createdAt,
    hermesSteer: message.hermesSteer,
    tools: message.tools?.filter(tool => tool.toolType !== 'hermes-reasoning')
  }))
}

export function createToolHistoryProjection() {
  let previous: readonly ChatMessage[] = []
  let rows: HermesToolHistoryRow[] = []
  return (messages: readonly ChatMessage[]) => {
    if (messages === previous) return rows
    if (messages.length !== previous.length || messages.some((message, index) => {
      const old = previous[index]!
      return message !== old && (message.id !== old.id || message.role !== old.role || message.createdAt !== old.createdAt ||
        message.hermesSteer !== old.hermesSteer || message.tools !== old.tools || (message.delivery === 'queued') !== (old.delivery === 'queued'))
    })) rows = toolHistoryRows(messages)
    previous = messages
    return rows
  }
}

export function mergeToolHistory(older: readonly HermesToolHistoryRow[], newer: readonly HermesToolHistoryRow[]): HermesToolHistoryRow[] {
  const rows = new Map<string, HermesToolHistoryRow>()
  for (const row of [...older, ...newer]) {
    const previous = rows.get(row.id)
    const tools = new Map(previous?.tools?.map(tool => [tool.id, tool]))
    for (const tool of row.tools ?? []) tools.set(tool.id, { ...tools.get(tool.id), ...tool })
    rows.set(row.id, previous ? { ...row, tools: [...tools.values()] } : row)
  }
  return [...rows.values()].sort((a, b) => a.createdAt - b.createdAt)
}

interface ToolTurn {
  id: string
  at: number
  current: boolean
  tools: Tool[]
}

export function groupHermesToolHistory(rows: readonly HermesToolHistoryRow[]): ToolTurn[] {
  const groups: ToolTurn[] = []
  let tools = new Map<string, Tool>()
  let anchor: HermesToolHistoryRow | undefined
  let time = 0
  const finish = (current: boolean) => {
    if (anchor && tools.size) groups.push({ id: anchor.id, at: time || anchor.createdAt, current, tools: [...tools.values()] })
    tools = new Map()
    time = 0
  }
  for (const row of rows) {
    if (row.role === 'user' && !row.hermesSteer) {
      finish(false)
      anchor = row
    } else if (row.role === 'assistant') {
      anchor ??= row
      time = row.createdAt
      for (const tool of row.tools ?? []) tools.set(tool.id, { ...tools.get(tool.id), ...tool })
    }
  }
  finish(true)
  return groups.reverse()
}

export type ToolTimelineRow =
  | { key: string; type: 'reply'; at: number; current: boolean }
  | { key: string; type: 'tool'; tool: Tool; at: number; current: boolean }

export function hermesToolTimeline(groups: readonly ToolTurn[]): ToolTimelineRow[] {
  return [...groups].reverse().flatMap(group => [
    { key: JSON.stringify([group.id]), type: 'reply' as const, at: group.at, current: group.current },
    ...group.tools.map(tool => ({
      key: JSON.stringify([group.id, tool.id]), type: 'tool' as const, tool, at: group.at, current: group.current
    }))
  ])
}

export function hermesToolWindow(rows: readonly ToolTimelineRow[], firstVisible: number) {
  let start = Math.max(0, Math.min(rows.length, Math.floor(firstVisible)) - 2)
  let end = start
  let tools = 0
  while (end < rows.length && tools < HERMES_TOOL_WINDOW_SIZE) {
    if (rows[end]?.type === 'tool') tools++
    end++
  }
  while (start > 0 && tools < HERMES_TOOL_WINDOW_SIZE) {
    start--
    if (rows[start]?.type === 'tool') tools++
  }
  return { start, end, rows: rows.slice(start, end) }
}
