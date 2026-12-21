import { expect, it } from 'vitest'
import type { ChatMessage } from '@/types'
import { HERMES_PARTIAL_REPLY_TEXT } from './delivery'
import { hermesHistory, mergeHydratedMessages } from './historyNormalizers'

const prompt: ChatMessage = { id: 'msg_local', botId: 'b', accountId: 'a', role: 'user', text: 'One',
  createdAt: 1, delivery: 'no-reply', error: HERMES_PARTIAL_REPLY_TEXT }
const reply: ChatMessage = { id: 'hermes_reply', botId: 'b', accountId: 'a', role: 'bot', text: 'Partial', createdAt: 2 }
const later: ChatMessage = { ...prompt, id: 'next', text: 'Two', createdAt: 3, delivery: 'sent', error: undefined }
const history = (text: string) => hermesHistory([
  { id: 'remote', role: 'user', text: 'One', createdAt: 1 },
  { id: reply.id, role: 'assistant', text, createdAt: 2 },
  { id: later.id, role: 'user', text: 'Two', createdAt: 3 },
  { id: 'second', role: 'assistant', text: 'Second reply', createdAt: 4 }
], 'b', 'a')!

it('keeps the interruption on its own prompt through repeated transcript reads and ID reconciliation', () => {
  let local = [prompt, reply, later]
  for (const text of ['Partial', 'Partial', 'Partial with another chunk']) {
    local = mergeHydratedMessages(local, history(text), local, true)
    expect(local.map(m => m.id)).toEqual(['remote', reply.id, later.id, 'second'])
    expect(local[0]).toMatchObject({ renderKey: prompt.id, delivery: 'no-reply', error: HERMES_PARTIAL_REPLY_TEXT })
    expect(local[1]?.text).toBe(text)
    expect(local[2]).toMatchObject({ delivery: 'sent', error: undefined })
  }
})

it('continues to reconcile ordinary delivery errors with history', () => {
  const local = [{ ...prompt, error: 'No reply' }, reply]
  expect(mergeHydratedMessages(local, history('Recovered reply'), local, true)[0]).toMatchObject({
    id: 'remote', delivery: 'sent', error: undefined
  })
})

const partial = { ...reply, id: 'stream_1' }
const interrupted = { ...prompt, hermesInterrupted: { sessionId: 's', requestId: 'r', replyId: partial.id } }
const saved = (text: string) => history(text).slice(0, 2)
const refresh = (local: ChatMessage[], remote: ChatMessage[]) =>
  mergeHydratedMessages(local, remote, local, true, true)

it('joins the streamed reply after an earlier poll already adopted the stored prompt ID', () => {
  let local = refresh([interrupted, partial], saved('').slice(0, 1))
  expect(local.map(m => m.id)).toEqual(['remote', partial.id])
  for (const text of ['Partial text', 'Partial text updated', 'Partial text updated']) {
    local = refresh(local, saved(text))
    expect(local.map(m => m.id)).toEqual(['remote', reply.id])
    expect(local[0]?.hermesInterrupted).toEqual(interrupted.hermesInterrupted)
    expect(local[1]).toMatchObject({ renderKey: partial.id, text })
  }
})

it('keeps the longest prefix after ID reconciliation and empty or shorter history snapshots', () => {
  let local = refresh([interrupted, partial], saved('Partial text'))
  for (const rows of [saved('Par'), [], saved('').slice(0, 1)]) {
    local = refresh(local, rows)
    expect(local.map(m => m.id)).toEqual(['remote', reply.id])
    expect(local[1]).toMatchObject({ renderKey: partial.id, text: 'Partial text' })
  }
  expect(refresh(local, saved('Partial text recovered'))[1]?.text).toBe('Partial text recovered')
})

it('does not bind an interrupted turn to the first of two identical prompts', () => {
  const old = [{ ...prompt, id: 'old', delivery: 'sent' as const, error: undefined },
    { ...reply, id: 'old-answer', text: 'Previous answer' }]
  const local = refresh([interrupted, partial], [...old, ...saved('Partial recovered')])
  expect(local.map(m => m.id)).toEqual(['old', 'old-answer', 'remote', reply.id])
  expect(local[0]?.hermesInterrupted).toBeUndefined()
  expect(local[1]?.renderKey).toBeUndefined()
  expect(local[2]?.hermesInterrupted).toEqual(interrupted.hermesInterrupted)
  expect(local[3]?.renderKey).toBe(partial.id)
})

it('ignores a relay answer and keeps the original reply anchored to its own prompt', () => {
  const [question, answer] = saved('Partial recovered')
  const other = { ...reply, id: 'relay', text: 'Partial relay', botReplyTo: { name: 'Other' } }
  const local = refresh([interrupted, partial], [question!, other, answer!])
  expect(local.map(m => m.id)).toEqual(['remote', other.id, reply.id])
  expect(local[1]?.renderKey).toBeUndefined()
  expect(local[2]?.renderKey).toBe(partial.id)
})

it('never maps a stored interrupted prompt to another same-text turn or account', () => {
  const current = refresh([interrupted, partial], saved('').slice(0, 1))
  const unrelated = [{ ...saved('')[0]!, id: 'new' }, { ...reply, id: 'new-answer', text: 'Partial new' }]
  const local = refresh(current, unrelated)
  expect(local.find(m => m.id === 'remote')?.hermesInterrupted).toEqual(interrupted.hermesInterrupted)
  expect(local.find(m => m.id === partial.id)?.text).toBe('Partial')
  expect(local.find(m => m.id === 'new')?.hermesInterrupted).toBeUndefined()
  expect(local.find(m => m.id === 'new-answer')?.renderKey).toBeUndefined()
  const elsewhere = unrelated.map(m => ({ ...m, accountId: 'other' }))
  expect(refresh(current, elsewhere)).toEqual(elsewhere)
})

it('does not guess when two different turns have matching prompt and reply text', () => {
  const otherTurn = saved('Partial response').map(m => ({ ...m, id: 'older-' + m.id }))
  const local = refresh([interrupted, partial], [...otherTurn, ...saved('Partial response')])
  expect(local.find(m => m.hermesInterrupted)?.id).toBe(interrupted.id)
  expect(local.filter(m => m.role === 'bot').map(m => m.id).sort())
    .toEqual([partial.id, 'older-' + reply.id, reply.id].sort())
  expect(local.some(m => m.renderKey === partial.id)).toBe(false)
})

it('reconciles a replacement stored ID against the same stream without dropping separate tool segments', () => {
  const current = refresh([interrupted, partial], saved('Partial answer'))
  const [question, answer] = saved('Partial answer with end')
  const segment = { ...reply, id: 'segment', text: 'Tool result' }
  const local = refresh(current, [question!, segment, { ...answer!, id: 'replacement' }])
  expect(local.map(m => m.id)).toEqual(['remote', 'segment', 'replacement'])
  expect(local[1]).toMatchObject({ text: segment.text })
  expect(local[1]?.renderKey).toBeUndefined()
  expect(local[2]).toMatchObject({ renderKey: partial.id, text: 'Partial answer with end' })
})

it('reconciles a streamed reply when an empty history row gains text on the next poll', () => {
  const [question, placeholder] = saved('')
  const tools = [{ id: 'tool', name: 'read', status: 'completed' as const }]
  const current = refresh([interrupted, partial], [question!, { ...placeholder!, tools }])
  expect(current.filter(row => row.text).map(row => row.text)).toEqual(['One', 'Partial'])
  const local = refresh(current, saved('Partial answer'))
  expect(local.map(m => m.id)).toEqual(['remote', reply.id])
  expect(local[1]).toMatchObject({ renderKey: partial.id, text: 'Partial answer', tools })
})

it('waits for the new turn if a stale poll only contains an older identical question with a different answer', () => {
  const old = saved('Previous answer').map(m => ({ ...m, id: 'old-' + m.id }))
  const current = refresh([interrupted, partial], old)
  expect(current.find(m => m.hermesInterrupted)?.id).toBe(interrupted.id)
  const local = refresh(current, [...old, ...saved('Partial answer')])
  expect(local.map(m => m.id)).toEqual(['old-remote', 'old-' + reply.id, 'remote', reply.id])
  expect(local[0]?.hermesInterrupted).toBeUndefined()
  expect(local[1]?.text).toBe('Previous answer')
  expect(local[2]?.hermesInterrupted).toEqual(interrupted.hermesInterrupted)
  expect(local[3]).toMatchObject({ renderKey: partial.id, text: 'Partial answer' })
})

it('moves the stream alias to the final matching stored segment without duplicating partial text', () => {
  const stream = { ...partial, text: 'First segment\n\nPartial' }
  const [question, first] = saved('First segment')
  const tools = [{ id: 'tool', name: 'read', status: 'completed' as const }]
  const firstPoll = [question!, { ...first!, tools }]
  const last = { ...reply, id: 'last', text: 'Partial answer' }
  const restored = refresh([interrupted, stream], firstPoll)
  expect(restored[1]).toMatchObject({ text: stream.text, renderKey: partial.id })
  for (const start of [[interrupted, stream], restored]) {
    let local = start
    const complete = [...firstPoll, last]
    for (const rows of [complete, complete, firstPoll, [...firstPoll, { ...last, text: 'Par' }], [], [question!, last]]) {
      local = refresh(local, rows)
      expect(local.map(m => [m.id, m.text])).toEqual([
        ['remote', 'One'], [reply.id, 'First segment'], ['last', 'Partial answer']
      ])
      expect(local[1]?.tools).toEqual(tools)
      expect(local[1]?.renderKey).toBeUndefined()
      expect(local[2]?.renderKey).toBe(partial.id)
    }
  }
})

it('never moves the stream alias across a relay or to an unrelated segment', () => {
  const stream = { ...partial, text: 'First segment\n\nPartial' }
  const firstPoll = saved('First segment')
  const relay = { ...reply, id: 'relay', text: 'Partial relay', botReplyTo: { name: 'Other' } }
  const last = { ...reply, id: 'last', text: 'Partial answer' }
  const restored = refresh([interrupted, stream], firstPoll)
  for (const extra of [[relay, last], [{ ...last, text: 'Different answer' }]]) {
    const local = refresh(restored, [...firstPoll, ...extra])
    expect(local.map(m => m.id)).toEqual(['remote', reply.id, ...extra.map(m => m.id)])
    expect(local[1]).toMatchObject({ text: stream.text, renderKey: partial.id })
    expect(local.slice(2).map(m => m.text)).toEqual(extra.map(m => m.text))
    expect(local.slice(2).every(m => !m.renderKey)).toBe(true)
  }
})

it.each([false, true])('shows the longest streamed tail when the first split page lags (head seen: %s)', headSeen => {
  const [question, first] = saved('First part')
  const tools = [{ id: 'tool', name: 'read', status: 'completed' as const }]
  const media = [{ kind: 'file' as const, name: 'a.txt', path: 'a.txt' }]
  const head = [question!, { ...first!, tools, media }]
  const remaining = { kind: 'file' as const, name: 'b.txt', path: 'b.txt' }
  const stream = { ...partial, text: 'First part\n\nHalf', tools, media: [...media, remaining] }
  let local: ChatMessage[] = [interrupted, stream]
  if (headSeen) local = refresh(local, head)
  for (const [text, expected] of [['Ha', 'Half'], ['Half more done', 'Half more done'], ['H', 'Half more done']] as const) {
    local = refresh(local, [...head, { ...reply, id: 'tail', text }])
    expect(local.map(m => [m.id, m.text])).toEqual([
      ['remote', 'One'], [reply.id, 'First part'], ['tail', expected]
    ])
    expect(local[1]?.renderKey).toBeUndefined()
    expect(local[2]?.renderKey).toBe(partial.id)
    expect(local.flatMap(m => m.tools ?? [])).toEqual(tools)
    expect(local[1]?.media).toEqual(media)
    expect(local[2]?.media).toEqual([remaining])
  }
})

it('preserves each complete tool segment as the history catches up to a three-part stream', () => {
  const stream = { ...partial, text: 'First part\n\nMiddle\n\nHalf' }
  const head = [...saved('First part'), { ...reply, id: 'middle', text: 'Middle' }]
  const initial = refresh([interrupted, stream], head)
  expect(initial.map(m => m.text)).toEqual(['One', 'First part', 'Middle\n\nHalf'])
  for (const start of [[interrupted, stream], initial]) {
    let local = start
    for (const [text, expected] of [['Ha', 'Half'], ['Half more done', 'Half more done']] as const) {
      local = refresh(local, [...head, { ...reply, id: 'tail', text }])
      expect(local.map(m => m.text)).toEqual(['One', 'First part', 'Middle', expected])
      expect(local.filter(m => m.renderKey === partial.id).map(m => m.id)).toEqual(['tail'])
    }
  }
})

it('does not reconcile a short prefix from another turn or a relay', () => {
  const stream = { ...partial, text: 'First part\n\nHalf' }
  const head = saved('First part')
  const short = { ...reply, id: 'tail', text: 'Ha' }
  for (const extra of [[later, short], [{ ...short, botReplyTo: { name: 'Other' } }]]) {
    const local = refresh([interrupted, stream], [...head, ...extra])
    expect(local.map(m => m.text)).toEqual(['One', stream.text, ...extra.map(m => m.text)])
    expect(local[1]?.renderKey).toBe(stream.id)
    expect(local.at(-1)?.renderKey).toBeUndefined()
  }
})

it('uses the sealed boundary when the short tail also matches the beginning of the first segment', () => {
  const stream = { ...partial, text: '我先看一下\n\n我已检查' }
  const head = saved('我先看一下')
  let local: ChatMessage[] = [interrupted, stream]
  for (const [text, expected] of [['我', '我已检查'], ['我已检查完', '我已检查完']] as const) {
    local = refresh(local, [...head, { ...reply, id: 'tail', text }])
    expect(local.map(m => m.text)).toEqual(['One', '我先看一下', expected])
    expect(local[2]?.renderKey).toBe(partial.id)
  }
})

const settledPrompt: ChatMessage = {
  ...prompt,
  createdAt: 1_700_000_000_000,
  delivery: 'sent',
  error: undefined,
  hermesSettledPartial: { sessionId: 's', replyId: partial.id }
}
const settledTurn = [
  settledPrompt,
  { ...partial, text: 'Early', createdAt: 1_700_000_000_000 },
  { ...later, id: 'msg_next', text: 'Next', createdAt: 1_700_000_000_001 },
  { ...reply, id: 'new_reply', text: 'NEW-TURN', createdAt: 1_700_000_000_002 }
]

it('clears a settled partial on empty history and drops its reply without orphans on non-overlapping replacement', () => {
  expect(mergeHydratedMessages(settledTurn, [], settledTurn, true, true, { sessionId: 's' })).toEqual([])
  // Prompt-only page keeps the settled reply in place until the stored reply lands.
  const promptOnly = mergeHydratedMessages(
    settledTurn,
    hermesHistory([
      { id: 'hermes_1', role: 'user', text: 'One', createdAt: 1 },
      { id: 'hermes_3', role: 'user', text: 'Next', createdAt: 3 },
      { id: 'hermes_4', role: 'assistant', text: 'NEW-TURN', createdAt: 4 }
    ], 'b', 'a')!,
    settledTurn,
    true,
    true,
    { sessionId: 's' }
  )
  expect(promptOnly.map(m => [m.id, m.text])).toEqual([
    ['hermes_1', 'One'], [partial.id, 'Early'], ['hermes_3', 'Next'], ['hermes_4', 'NEW-TURN']
  ])
  // Non-overlapping remote replacement that drops the stored prompt must not leave an orphan reply.
  const storedSettled = mergeHydratedMessages(
    settledTurn,
    hermesHistory([
      { id: 'hermes_1', role: 'user', text: 'One', createdAt: 1_700_000_000_000 },
      { id: 'hermes_2', role: 'assistant', text: 'Early stored', createdAt: 1_700_000_000_001 },
      { id: 'hermes_3', role: 'user', text: 'Next', createdAt: 1_700_000_000_002 },
      { id: 'hermes_4', role: 'assistant', text: 'NEW-TURN', createdAt: 1_700_000_000_003 }
    ], 'b', 'a')!,
    settledTurn,
    true,
    true,
    { sessionId: 's' }
  )
  const replaced = mergeHydratedMessages(
    storedSettled,
    hermesHistory([
      { id: 'hermes_900', role: 'user', text: 'Fresh', createdAt: 1_700_000_050_000 },
      { id: 'hermes_901', role: 'assistant', text: 'Fresh answer', createdAt: 1_700_000_050_001 }
    ], 'b', 'a')!,
    storedSettled,
    true,
    true,
    { sessionId: 's', replaceNonOverlappingRemote: true }
  )
  expect(replaced.map(m => m.id)).toEqual(['hermes_900', 'hermes_901'])
})

it('does not apply hermesSettledPartial across a different sessionId', () => {
  const synced = mergeHydratedMessages(
    settledTurn,
    hermesHistory([
      { id: 'hermes_1', role: 'user', text: 'One', createdAt: 1_700_000_000_000 },
      { id: 'hermes_2', role: 'assistant', text: 'Early stored', createdAt: 1_700_000_000_001 },
      { id: 'hermes_3', role: 'user', text: 'Next', createdAt: 1_700_000_000_002 },
      { id: 'hermes_4', role: 'assistant', text: 'NEW-TURN', createdAt: 1_700_000_000_003 }
    ], 'b', 'a')!,
    settledTurn,
    true,
    true,
    { sessionId: 's' }
  )
  // Under a mismatched sessionId, the settled identity must NOT protect against short text.
  const otherSession = mergeHydratedMessages(
    synced,
    hermesHistory([
      { id: 'hermes_1', role: 'user', text: 'One', createdAt: 1_700_000_000_000 },
      { id: 'hermes_2', role: 'assistant', text: 'Ear', createdAt: 1_700_000_000_001 },
      { id: 'hermes_3', role: 'user', text: 'Next', createdAt: 1_700_000_000_002 },
      { id: 'hermes_4', role: 'assistant', text: 'NEW-TURN', createdAt: 1_700_000_000_003 }
    ], 'b', 'a')!,
    synced,
    true,
    true,
    { sessionId: 'other-session' }
  )
  expect(otherSession[1]?.text).toBe('Ear')
})

it('never mis-pairs a settled prompt to an older same-text turn, and narrows same-prefix & non-prefix rewrites using following prompts', () => {
  // Remote contains ONLY an older same-text turn with a different answer (no following Next).
  const onlyOld = hermesHistory([
    { id: 'old_1', role: 'user', text: 'One', createdAt: 1 },
    { id: 'old_2', role: 'assistant', text: 'Previous answer', createdAt: 2 }
  ], 'b', 'a')!
  const waited = mergeHydratedMessages(settledTurn, onlyOld, settledTurn, true, true, { sessionId: 's' })
  expect(waited.find(m => m.id === 'old_1')?.hermesSettledPartial).toBeUndefined()
  expect(waited.find(m => m.id === 'old_2')?.renderKey).toBeUndefined()
  expect(waited.find(m => m.id === settledPrompt.id)?.hermesSettledPartial).toEqual({ sessionId: 's', replyId: partial.id })

  // Two identical prompts whose replies share the exact same prefix ("Early"): following Next uniquely picks the second turn.
  const samePrefixRemote = hermesHistory([
    { id: 'old_1', role: 'user', text: 'One', createdAt: 1 },
    { id: 'old_2', role: 'assistant', text: 'Early previous', createdAt: 2 },
    { id: 'hermes_1', role: 'user', text: 'One', createdAt: 3 },
    { id: 'hermes_2', role: 'assistant', text: 'Early stored', createdAt: 4 },
    { id: 'hermes_3', role: 'user', text: 'Next', createdAt: 5 },
    { id: 'hermes_4', role: 'assistant', text: 'NEW-TURN', createdAt: 6 }
  ], 'b', 'a')!
  const narrowed = mergeHydratedMessages(settledTurn, samePrefixRemote, settledTurn, true, true, { sessionId: 's' })
  expect(narrowed.map(m => [m.id, m.text])).toEqual([
    ['old_1', 'One'], ['old_2', 'Early previous'],
    ['hermes_1', 'One'], ['hermes_2', 'Early stored'],
    ['hermes_3', 'Next'], ['hermes_4', 'NEW-TURN']
  ])
  expect(narrowed[1]?.renderKey).toBeUndefined()
  expect(narrowed[3]?.renderKey).toBe(partial.id)

  // Non-prefix legitimate rewrite (Early -> Corrected) without timestamps is reconciled in place without duplicates.
  const rewrittenRemote = hermesHistory([
    { id: 'old_1', role: 'user', text: 'One', createdAt: 1 },
    { id: 'old_2', role: 'assistant', text: 'Early previous', createdAt: 2 },
    { id: 'hermes_1', role: 'user', text: 'One', createdAt: 3 },
    { id: 'hermes_2', role: 'assistant', text: 'Corrected answer', createdAt: 4 },
    { id: 'hermes_3', role: 'user', text: 'Next', createdAt: 5 },
    { id: 'hermes_4', role: 'assistant', text: 'NEW-TURN', createdAt: 6 }
  ], 'b', 'a')!
  const rewritten = mergeHydratedMessages(settledTurn, rewrittenRemote, settledTurn, true, true, { sessionId: 's' })
  expect(rewritten.map(m => [m.id, m.text])).toEqual([
    ['old_1', 'One'], ['old_2', 'Early previous'],
    ['hermes_1', 'One'], ['hermes_2', 'Corrected answer'],
    ['hermes_3', 'Next'], ['hermes_4', 'NEW-TURN']
  ])
  expect(rewritten[3]?.renderKey).toBe(partial.id)
})

it('handles stored reply ID swaps and swap-back (hermes_18 -> hermes_24 -> hermes_18) including short pages on a settled turn', () => {
  const pageWith = (replyId: string, text: string) => hermesHistory([
    { id: 'hermes_17', role: 'user', text: 'One', createdAt: 1_700_000_000_000 },
    { id: replyId, role: 'assistant', text, createdAt: 1_700_000_000_001 },
    { id: 'hermes_19', role: 'user', text: 'Next', createdAt: 1_700_000_000_002 },
    { id: 'hermes_20', role: 'assistant', text: 'NEW-TURN', createdAt: 1_700_000_000_003 }
  ], 'b', 'a')!
  let local = mergeHydratedMessages(settledTurn, pageWith('hermes_18', 'Early stored'), settledTurn, true, true, { sessionId: 's' })
  expect(local.map(m => [m.id, m.text])).toEqual([
    ['hermes_17', 'One'], ['hermes_18', 'Early stored'], ['hermes_19', 'Next'], ['hermes_20', 'NEW-TURN']
  ])
  expect(local[1]?.renderKey).toBe(partial.id)

  // ID switches to hermes_24 with shorter prefix -> preserves Early stored and renderKey
  local = mergeHydratedMessages(local, pageWith('hermes_24', 'Ear'), local, true, true, { sessionId: 's' })
  expect(local.map(m => [m.id, m.text])).toEqual([
    ['hermes_17', 'One'], ['hermes_24', 'Early stored'], ['hermes_19', 'Next'], ['hermes_20', 'NEW-TURN']
  ])
  expect(local[1]?.renderKey).toBe(partial.id)

  // ID switches back to hermes_18 with shorter prefix -> still preserves Early stored and renderKey
  local = mergeHydratedMessages(local, pageWith('hermes_18', 'Early'), local, true, true, { sessionId: 's' })
  expect(local.map(m => [m.id, m.text])).toEqual([
    ['hermes_17', 'One'], ['hermes_18', 'Early stored'], ['hermes_19', 'Next'], ['hermes_20', 'NEW-TURN']
  ])
  expect(local[1]?.renderKey).toBe(partial.id)

  // Non-prefix correction after ID binding is accepted in place
  local = mergeHydratedMessages(local, pageWith('hermes_24', 'Legitimate edit'), local, true, true, { sessionId: 's' })
  expect(local.map(m => [m.id, m.text])).toEqual([
    ['hermes_17', 'One'], ['hermes_24', 'Legitimate edit'], ['hermes_19', 'Next'], ['hermes_20', 'NEW-TURN']
  ])
  expect(local[1]?.renderKey).toBe(partial.id)
})

it('handles split multi-segment tool replies on a settled turn: tail ID swap with non-prefix rewrite, missing tail, and head-only progression', () => {
  const tools = [{ id: 'tool-1', name: 'read', status: 'completed' as const }]
  const baseTs = 1_700_000_000_000
  const splitSettled: ChatMessage[] = [
    { ...settledPrompt, text: 'Split', createdAt: baseTs },
    { ...partial, text: 'First part\n\nHalf', createdAt: baseTs + 1, tools },
    { ...later, id: 'msg_next', text: 'Next', createdAt: baseTs + 2 },
    { ...reply, id: 'new_reply', text: 'NEW-TURN', createdAt: baseTs + 3 }
  ]
  const makeRemote = (assistantRows: Array<{ id: string; text: string; tools?: typeof tools }>) => hermesHistory([
    { id: 'hermes_17', role: 'user', text: 'Split', createdAt: baseTs },
    ...assistantRows.map((row, idx) => ({ id: row.id, role: 'assistant' as const, text: row.text, createdAt: baseTs + 1 + idx, ...(row.tools ? { tools: row.tools } : {}) })),
    { id: 'hermes_20', role: 'user', text: 'Next', createdAt: baseTs + 10 },
    { id: 'hermes_21', role: 'assistant', text: 'NEW-TURN', createdAt: baseTs + 11 }
  ], 'b', 'a')!

  // (b) head-only -> split -> missing tail: never clobbers head and keeps tail intact
  let local = mergeHydratedMessages(splitSettled, makeRemote([{ id: 'hermes_18', text: 'First part', tools }]), splitSettled, true, true, { sessionId: 's' })
  expect(local.map(m => [m.id, m.text])).toEqual([
    ['hermes_17', 'Split'], ['hermes_18', 'First part\n\nHalf'], ['hermes_20', 'Next'], ['hermes_21', 'NEW-TURN']
  ])
  expect(local[1]?.renderKey).toBe(partial.id)

  local = mergeHydratedMessages(local, makeRemote([
    { id: 'hermes_18', text: 'First part', tools },
    { id: 'hermes_19', text: 'Ha' }
  ]), local, true, true, { sessionId: 's' })
  expect(local.map(m => [m.id, m.text])).toEqual([
    ['hermes_17', 'Split'], ['hermes_18', 'First part'], ['hermes_19', 'Half'], ['hermes_20', 'Next'], ['hermes_21', 'NEW-TURN']
  ])
  expect(local[1]?.renderKey).toBeUndefined()
  expect(local[1]?.tools).toEqual(tools)
  expect(local[2]?.renderKey).toBe(partial.id)

  // Missing tail page: head stays 'First part' (not clobbered) and tail 'Half' is preserved
  const missingTail = mergeHydratedMessages(local, makeRemote([
    { id: 'hermes_18', text: 'First part', tools }
  ]), local, true, true, { sessionId: 's' })
  expect(missingTail.map(m => [m.id, m.text])).toEqual([
    ['hermes_17', 'Split'], ['hermes_18', 'First part'], ['hermes_19', 'Half'], ['hermes_20', 'Next'], ['hermes_21', 'NEW-TURN']
  ])
  expect(missingTail[1]?.renderKey).toBeUndefined()
  expect(missingTail[2]?.renderKey).toBe(partial.id)

  // (a) Tail ID changes (hermes_19 -> hermes_24) AND text is a non-prefix rewrite ('Corrected tail'):
  // replaces in place with no duplicate bubble and keeps renderKey.
  const rewrittenTail = mergeHydratedMessages(local, makeRemote([
    { id: 'hermes_18', text: 'First part', tools },
    { id: 'hermes_24', text: 'Corrected tail' }
  ]), local, true, true, { sessionId: 's' })
  expect(rewrittenTail.map(m => [m.id, m.text])).toEqual([
    ['hermes_17', 'Split'], ['hermes_18', 'First part'], ['hermes_24', 'Corrected tail'], ['hermes_20', 'Next'], ['hermes_21', 'NEW-TURN']
  ])
  expect(rewrittenTail[1]?.tools).toEqual(tools)
  expect(rewrittenTail[1]?.renderKey).toBeUndefined()
  expect(rewrittenTail[2]?.renderKey).toBe(partial.id)

  // If BOTH head and tail changed IDs to non-prefix texts (unmatchedReplies.length === 2), refuse to guess.
  const bothChanged = mergeHydratedMessages(local, makeRemote([
    { id: 'hermes_30', text: 'Rewritten head', tools },
    { id: 'hermes_31', text: 'Rewritten tail' }
  ]), local, true, true, { sessionId: 's' })
  expect(bothChanged.some(m => m.id === 'hermes_30' && m.renderKey === partial.id)).toBe(false)
  expect(bothChanged.some(m => m.id === 'hermes_31' && m.renderKey === partial.id)).toBe(false)
})

it('narrows three identical prompts by maximum shared depth and reconciles two consecutive settled turns in one sync', () => {
  const baseTs = 1_700_000_000_000
  // (a) Three identical prompts with same-prefix replies: Turn 1 settled, Turn 2 & Turn 3 completed
  const threeSame: ChatMessage[] = [
    { ...settledPrompt, id: 'msg_1', text: 'Same Q', createdAt: baseTs, hermesSettledPartial: { sessionId: 's', replyId: 'stream_1' } },
    { ...partial, id: 'stream_1', text: 'Prefix', createdAt: baseTs + 1 },
    { ...later, id: 'msg_2', text: 'Same Q', createdAt: baseTs + 2 },
    { ...reply, id: 'reply_2', text: 'Prefix second', createdAt: baseTs + 3 },
    { ...later, id: 'msg_3', text: 'Same Q', createdAt: baseTs + 4 },
    { ...reply, id: 'reply_3', text: 'Third', createdAt: baseTs + 5 }
  ]
  const remoteThree = hermesHistory([
    { id: 'hermes_1', role: 'user', text: 'Same Q', createdAt: 1 },
    { id: 'hermes_2', role: 'assistant', text: 'Prefix stored', createdAt: 2 },
    { id: 'hermes_3', role: 'user', text: 'Same Q', createdAt: 3 },
    { id: 'hermes_4', role: 'assistant', text: 'Prefix second', createdAt: 4 },
    { id: 'hermes_5', role: 'user', text: 'Same Q', createdAt: 5 },
    { id: 'hermes_6', role: 'assistant', text: 'Third', createdAt: 6 }
  ], 'b', 'a')!
  const mergedThree = mergeHydratedMessages(threeSame, remoteThree, threeSame, true, true, { sessionId: 's' })
  expect(mergedThree.map(m => [m.id, m.text])).toEqual([
    ['hermes_1', 'Same Q'], ['hermes_2', 'Prefix stored'],
    ['hermes_3', 'Same Q'], ['hermes_4', 'Prefix second'],
    ['hermes_5', 'Same Q'], ['hermes_6', 'Third']
  ])
  expect(mergedThree[1]?.renderKey).toBe('stream_1')

  // (b) Two consecutive settled interrupted turns followed by Turn 3 completing, synced all at once
  const twoSettledThenThird: ChatMessage[] = [
    { ...settledPrompt, id: 'msg_1', text: 'Same Q', createdAt: baseTs, hermesSettledPartial: { sessionId: 's', replyId: 'stream_1' } },
    { ...partial, id: 'stream_1', text: 'Prefix', createdAt: baseTs + 1 },
    { ...settledPrompt, id: 'msg_2', text: 'Same Q', createdAt: baseTs + 2, hermesSettledPartial: { sessionId: 's', replyId: 'stream_2' } },
    { ...partial, id: 'stream_2', text: 'Prefix second', createdAt: baseTs + 3 },
    { ...later, id: 'msg_3', text: 'Same Q', createdAt: baseTs + 4 },
    { ...reply, id: 'reply_3', text: 'Third', createdAt: baseTs + 5 }
  ]
  const remoteBoth = hermesHistory([
    { id: 'hermes_1', role: 'user', text: 'Same Q', createdAt: 1 },
    { id: 'hermes_2', role: 'assistant', text: 'Pre', createdAt: 2 },
    { id: 'hermes_3', role: 'user', text: 'Same Q', createdAt: 3 },
    { id: 'hermes_4', role: 'assistant', text: 'Prefix second stored', createdAt: 4 },
    { id: 'hermes_5', role: 'user', text: 'Same Q', createdAt: 5 },
    { id: 'hermes_6', role: 'assistant', text: 'Third', createdAt: 6 }
  ], 'b', 'a')!
  const mergedBoth = mergeHydratedMessages(twoSettledThenThird, remoteBoth, twoSettledThenThird, true, true, { sessionId: 's' })
  expect(mergedBoth.map(m => [m.id, m.text])).toEqual([
    ['hermes_1', 'Same Q'], ['hermes_2', 'Prefix'],
    ['hermes_3', 'Same Q'], ['hermes_4', 'Prefix second stored'],
    ['hermes_5', 'Same Q'], ['hermes_6', 'Third']
  ])
  expect(mergedBoth[1]?.renderKey).toBe('stream_1')
  expect(mergedBoth[3]?.renderKey).toBe('stream_2')
})
