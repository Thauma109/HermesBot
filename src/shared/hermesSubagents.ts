import type { HermesDelegationOutcome, HermesSubagentView } from './ipc'

export type HermesSubagentStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown'

export function hermesSubagentStatus(value: string): HermesSubagentStatus {
  switch (value.trim().toLowerCase()) {
    case 'queued':
    case 'pending': return 'queued'
    case 'running':
    case 'working': return 'running'
    case 'completed':
    case 'done':
    case 'succeeded':
    case 'success': return 'completed'
    case 'failed':
    case 'errored':
    case 'error':
    case 'timed_out': return 'failed'
    case 'cancelled':
    case 'canceled':
    case 'interrupted': return 'cancelled'
    default: return 'unknown'
  }
}

export function isActiveHermesSubagent(value: string) {
  const status = hermesSubagentStatus(value)
  return status === 'running' || status === 'queued'
}


export function terminalSubagent(status: string) {
  return ['completed', 'failed', 'cancelled'].includes(hermesSubagentStatus(status))
}

export function hermesDelegationOutcome(task: Pick<HermesSubagentView, 'id' | 'delegationId'>, outcome: HermesDelegationOutcome | undefined) {
  const slot = /:(\d+)$/.exec(task.id)?.[1]
  if (!outcome || outcome.delegationId !== task.delegationId || slot === undefined) return undefined
  return outcome.statuses[Number(slot)] ?? undefined
}

// A roster ID identifies a child, while a tool row ID identifies its slot in a call.
export function mergeSubagents(base: HermesSubagentView[], updates: HermesSubagentView[], roster = false) {
  const remaining = new Set(updates)
  const rows = base.map(task => {
    let match = updates.find(row => remaining.has(row) && (!roster && task.id === row.id ||
      (task.subagentId && task.subagentId === row.subagentId)))
    // A goal can be repeated in later turns. It can identify a slot only within its known batch.
    if (!match && roster && !task.subagentId && task.delegationId) {
      const sameSlot = (row: HermesSubagentView) => row.goal === task.goal && row.delegationId === task.delegationId
      const candidates = updates.filter(row => sameSlot(row) && remaining.has(row) &&
        !base.some(other => other.subagentId && other.subagentId === row.subagentId))
      if (candidates.length === 1 && base.filter(sameSlot).length === 1) match = candidates[0]
    }
    if (!match) return task
    remaining.delete(match)
    const keepBase = terminalSubagent(task.status) && !terminalSubagent(match.status)
    return { ...task, ...match, id: task.id, subagentId: match.subagentId || task.subagentId,
      delegationId: match.delegationId || task.delegationId, context: match.context || task.context,
      status: keepBase ? task.status : match.status,
      result: (keepBase ? task.result : match.result) || task.result || match.result }
  })
  return rows.concat([...remaining])
}

export function scopeHermesSubagentRoster(tasks: HermesSubagentView[], roster: HermesSubagentView[]) {
  const merged = mergeSubagents(tasks, roster, true)
  const items = merged.slice(0, tasks.length)
  const descendants = new Map<string, HermesSubagentView[]>()
  for (const child of merged.slice(tasks.length)) {
    if (!child.parentId) continue
    const siblings = descendants.get(child.parentId) ?? []
    siblings.push(child)
    descendants.set(child.parentId, siblings)
  }
  const attached = new Set(items.map(item => item.subagentId))
  for (const item of items) {
    if (!item.subagentId) continue
    for (const child of descendants.get(item.subagentId) ?? []) {
      if (!child.subagentId || attached.has(child.subagentId)) continue
      attached.add(child.subagentId)
      items.push(child)
    }
  }
  const running = new Set(roster.filter(item => isActiveHermesSubagent(item.status)).map(item => item.subagentId))
  const count = new Set(items.filter(item => item.subagentId && running.has(item.subagentId) &&
    isActiveHermesSubagent(item.status)).map(item => item.subagentId)).size
  return { items, count }
}

function decoded(value: unknown): unknown {
  if (typeof value !== 'string') return value
  const trimmed = value.trimStart()
  if (!trimmed || (trimmed[0] !== '{' && trimmed[0] !== '[' && trimmed[0] !== '"')) return value
  try { return JSON.parse(value) } catch { return value }
}

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

function displayText(...choices: unknown[]) {
  return choices.find((value): value is string => typeof value === 'string' && Boolean(value.trim()))?.trim().slice(0, 8000)
}

// delegate_task can carry a single goal or an ordered batch. Keep tool-input
// context and returned summaries available even when subagent.list is absent.
export function delegatedTasks(id: string, input: unknown, output: unknown, toolStatus: string,
  cachedStructureWasClipped = false): HermesSubagentView[] {
  const args = cachedStructureWasClipped && typeof input === 'string' ? input : decoded(input)
  const incompleteObject = cachedStructureWasClipped && typeof args === 'string' && args === input
  const call = fields(args)
  const result = decoded(output)
  const response = fields(result)
  const tasks = Array.isArray(call.tasks) ? call.tasks : [args]
  const goals = Array.isArray(response.goals) ? response.goals : []
  const results = Array.isArray(response.results) ? response.results : Array.isArray(result) ? result : [result]
  return Array.from({ length: Math.min(64, Math.max(tasks.length, goals.length, results.length)) }, (_, index) => {
    const task = fields(tasks[index])
    const receiptTask = fields(goals[index])
    const returned = fields(results[index])
    const subagentId = displayText(returned.subagent_id, Array.isArray(response.subagent_ids) && response.subagent_ids[index])
    const delegationId = displayText(response.delegation_id)
    const receiptGoal = displayText(receiptTask.goal, receiptTask.task, receiptTask.prompt, goals[index], returned.goal)
    const goal = displayText(task.goal, task.task, task.prompt, incompleteObject ? receiptGoal : undefined,
      tasks[index], receiptGoal)
    const context = displayText(task.context, receiptTask.context)
    const summary = displayText(returned.summary, returned.response, returned.result, returned.output, returned.error,
      typeof results[index] === 'string' && results[index])
    if (!goal && !context && !summary) return undefined
    const status = displayText(returned.status, response.status === 'dispatched' && 'dispatched') || (returned.error || returned.success === false || toolStatus === 'errored'
      ? 'failed' : toolStatus === 'running' ? 'running' : returned.success === true || (toolStatus === 'completed' && summary) ? 'completed' : 'unknown')
    return { id: id + ':' + index, subagentId, delegationId, goal: goal || '子代理任务', status, context, result: summary }
  }).filter((item): item is NonNullable<typeof item> => Boolean(item))
}
