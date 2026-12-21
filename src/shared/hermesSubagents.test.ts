import { expect, it } from 'vitest'
import { delegatedTasks, mergeSubagents, scopeHermesSubagentRoster } from './hermesSubagents'

const dispatch = (goals: string[], children: string[]) => ({
  status: 'dispatched', delegation_id: 'batch', goals, subagent_ids: children
})

it.each([
  { status: 'completed', summary: '目录一致' },
  { status: 'failed', error: '目录缺失' }
])('keeps single-task instructions from invocation through dispatch and $status', terminal => {
  const task = { goal: '核对目录', context: '逐个检查相对路径' }
  const input = JSON.stringify(task)
  const slot = { id: 'call:0', ...task }
  expect(delegatedTasks('call', input, undefined, 'running')).toMatchObject([{ ...slot, status: 'running' }])

  const receipt = dispatch(['目录'], ['child'])
  const child = { ...slot, delegationId: 'batch', subagentId: 'child' }
  expect(delegatedTasks('call', input, JSON.stringify(receipt), 'completed'))
    .toMatchObject([{ ...child, status: 'dispatched', result: undefined }])
  expect(delegatedTasks('call', input, { ...receipt, results: [terminal] }, 'completed'))
    .toMatchObject([{ ...child, status: terminal.status, result: terminal.summary ?? terminal.error }])
})

it('uses the receipt goal when tool.complete only has truncated cached arguments', () => {
  const input = { goal: '核对目录', context: '合成说明'.repeat(12_500) }
  const startArgs = JSON.stringify(input, null, 2)
  const [start] = delegatedTasks('call', startArgs, undefined, 'running')
  expect(start?.goal).toBe(input.goal)
  const cachedArgs = startArgs.slice(0, 48_000)
  expect(() => JSON.parse(cachedArgs)).toThrow()
  const [complete] = delegatedTasks('call', cachedArgs, dispatch(['回执目标'], ['child']), 'completed', true)
  expect(complete?.goal).toBe('回执目标')
  expect(complete).toMatchObject({ id: 'call:0', subagentId: 'child', status: 'dispatched' })
})

it('keeps a plain text goal ahead of a shorter receipt label', () => {
  const input = '[检查] 对照目录和文件名'
  expect(delegatedTasks('call', input, dispatch(['目录'], ['child']), 'completed')[0]?.goal).toBe(input)
})

it('keeps ordered batch instructions paired with their own child and result', () => {
  const tasks = [{ goal: '核对', context: '检查目录' }, { goal: '核对', context: '检查图片' }]
  const receipt = dispatch(['目录', '图片'], ['a', 'b'])
  const results = [{ status: 'failed', error: '缺少目录' }, { status: 'completed', summary: '图片齐全' }]
  expect(delegatedTasks('call', { tasks }, { ...receipt, results }, 'completed')).toMatchObject([
    { ...tasks[0], id: 'call:0', subagentId: 'a', status: 'failed', result: '缺少目录' },
    { ...tasks[1], id: 'call:1', subagentId: 'b', status: 'completed', result: '图片齐全' }
  ])
})

it('fills missing goals without copying the single input context to another slot', () => {
  const input = { context: '只属于第一项' }
  expect(delegatedTasks('call', input, dispatch(['目录', '图片'], ['a', 'b']), 'completed')).toMatchObject([
    { id: 'call:0', goal: '目录', context: input.context, subagentId: 'a' },
    { id: 'call:1', goal: '图片', context: undefined, subagentId: 'b' }
  ])
})

it('recovers ordered goals and statuses from the receipt alone', () => {
  expect(delegatedTasks('call', undefined, dispatch(['目录', '图片'], ['a', 'b']), 'completed')).toMatchObject([
    { id: 'call:0', goal: '目录', subagentId: 'a', status: 'dispatched', context: undefined },
    { id: 'call:1', goal: '图片', subagentId: 'b', status: 'dispatched', context: undefined }
  ])
})

it('matches reversed same-goal roster entries by child ID', () => {
  const base = ['a', 'b'].map((subagentId, i) => ({ id: 'call:' + i, subagentId, goal: '核对', status: 'dispatched' }))
  const live = [{ ...base[1]!, id: 'b', status: 'failed' }, { ...base[0]!, id: 'a', status: 'completed' }]
  expect(mergeSubagents(base, live, true).map(row => [row.id, row.subagentId, row.status])).toEqual([
    ['call:0', 'a', 'completed'], ['call:1', 'b', 'failed']
  ])
})

it('keeps distinct same-goal tool slots without child IDs', () => {
  const a = { id: 'call:0', goal: '核对', status: 'completed' }
  const b = { ...a, id: 'call:1', status: 'failed' }
  expect(mergeSubagents([], [a, b])).toEqual([a, b])
  expect(mergeSubagents([a], [b])).toEqual([a, b])
})

it('counts confirmed descendants and leaves unrelated or finished children out of the live count', () => {
  const roster = (id: string, status: string, parentId?: string) => ({ id, subagentId: id, goal: id, status, parentId })
  const local = [{ ...roster('root', 'dispatched'), id: 'call:0' }]
  const live = [roster('other', 'running'), roster('grandchild', 'queued', 'child'), roster('root', 'completed'), roster('child', 'running', 'root')]
  expect(scopeHermesSubagentRoster(local, live)).toMatchObject({ count: 2, items: [
    { id: 'call:0', status: 'completed' }, { id: 'child', status: 'running' }, { id: 'grandchild', status: 'queued' }
  ] })
  expect(scopeHermesSubagentRoster(local, [])).toEqual({ count: 0, items: local })
})

it('does not attach a same-goal child from an earlier batch to an unresolved tool slot', () => {
  const task = { id: 'current-call:0', goal: '核对目录', status: 'running' }
  const previous = { id: 'previous', subagentId: 'previous', delegationId: 'old-batch', goal: task.goal, status: 'running' }
  expect(scopeHermesSubagentRoster([task], [previous])).toEqual({ count: 0, items: [task] })
  const dispatched = { ...task, delegationId: 'current-batch', status: 'dispatched' }
  const current = { ...previous, id: 'current', subagentId: 'current', delegationId: 'current-batch' }
  expect(scopeHermesSubagentRoster([dispatched], [previous, current])).toMatchObject({
    count: 1, items: [{ id: task.id, subagentId: 'current', delegationId: 'current-batch' }]
  })
})

it('uses a successful tool result as completion evidence when a child omits its status', () => {
  expect(delegatedTasks('call', { goal: '核对' }, { summary: '已核对' }, 'completed'))
    .toMatchObject([{ status: 'completed', result: '已核对' }])
  expect(delegatedTasks('call', { goal: '核对' }, { status: 'dispatched', summary: '已提交' }, 'completed'))
    .toMatchObject([{ status: 'dispatched' }])
})
