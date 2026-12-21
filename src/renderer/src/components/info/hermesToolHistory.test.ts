import { expect, it } from 'vitest'
import type { HermesToolHistoryRow } from '@shared/ipc'
import type { ChatMessage } from '@/types'
import { createToolHistoryProjection, groupHermesToolHistory, hermesToolTimeline, hermesToolWindow, mergeToolHistory } from './hermesToolHistory'

const row = (id: string, role: HermesToolHistoryRow['role'], createdAt: number, tools?: HermesToolHistoryRow['tools']) =>
  ({ id, role, createdAt, tools })
const tools = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => ({
  id: prefix + i, name: 'web_search', status: 'completed' as const
}))

it('keeps response boundaries and chronological calls while virtualizing twenty calls', () => {
  const history = [
    row('previous-prompt', 'user', 1), row('previous-reply', 'assistant', 2, tools('old', 16)),
    row('new-prompt', 'user', 3), row('new-partial', 'assistant', 4, tools('new', 2)),
    { ...row('steer', 'user', 5), hermesSteer: true },
    row('new-reply', 'assistant', 6, tools('new', 9))
  ]
  const groups = groupHermesToolHistory(history)
  expect(groups.map(g => [g.id, g.current, g.tools.length])).toEqual([
    ['new-prompt', true, 9], ['previous-prompt', false, 16]
  ])
  const timeline = hermesToolTimeline(groups)
  const top = hermesToolWindow(timeline, 0)
  const bottom = hermesToolWindow(timeline, timeline.length - 5)
  const calls = (rows: typeof timeline) => rows.flatMap(row => row.type === 'tool' ? [row.tool.id] : [])
  expect(calls(top.rows)).toEqual([...tools('old', 16), ...tools('new', 4)].map(tool => tool.id))
  expect(calls(bottom.rows)).toEqual([...tools('old', 16).slice(5), ...tools('new', 9)].map(tool => tool.id))
  expect(timeline.filter(row => row.type === 'reply')).toHaveLength(2)
  expect(bottom.end).toBe(timeline.length)
})

it('merges overlapping history pages and preserves a live tool update', () => {
  const archive = [row('boundary', 'user', 1), row('reply', 'assistant', 2, tools('x', 2).map(tool => ({ ...tool, historyOffset: 500 })))]
  const live = [row('reply', 'assistant', 2, [{ ...tools('x', 1)[0]!, status: 'errored' }]), row('next', 'user', 3)]
  const groups = groupHermesToolHistory(mergeToolHistory(archive, live))
  expect(groups).toMatchObject([{ id: 'boundary', current: false, tools: [{ id: 'x0', status: 'errored', historyOffset: 500 }, { id: 'x1' }] }])
})

it('preserves the timeline projection through streaming text updates', () => {
  const project = createToolHistoryProjection()
  const reply: ChatMessage = { id: 'reply', botId: 'bot', accountId: 'account', role: 'bot',
    text: 'First', createdAt: 1, tools: tools('call', 1) }
  const original = project([reply])
  expect(project([{ ...reply, text: 'First part of the answer' }])).toBe(original)
  const updated = project([{ ...reply, tools: [...reply.tools!, ...tools('another-call', 1)] }])
  expect(updated).not.toBe(original)
  expect(updated[0]?.tools).toHaveLength(2)
})
