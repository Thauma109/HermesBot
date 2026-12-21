import { expect, it } from 'vitest'
import { withFirstHermesSendWork } from './hermesSendTiming'

it('records the first observed pre-response milestone on the same clock as the submission and reply', () => {
  const timing = { acceptedMs: 1_100 }
  const first = withFirstHermesSendWork(timing, 'reasoning', 4_900)
  expect(first).toEqual({ ...timing, firstWork: { kind: 'reasoning', elapsedMs: 4_900 } })
  expect(withFirstHermesSendWork(first, 'tool', 5_400)).toBe(first)
  expect(withFirstHermesSendWork(timing, 'tool', 2_200)?.firstWork?.kind).toBe('tool')
})

it('omits buffered, pre-acceptance, forwarded and post-response events', () => {
  const timing = { acceptedMs: 1_100 }
  expect(withFirstHermesSendWork(undefined, 'tool', 800)).toBeUndefined()
  expect(withFirstHermesSendWork(timing, 'reasoning')).toBe(timing)
  expect(withFirstHermesSendWork(timing, 'reasoning', 900)).toBe(timing)
  const forwarded = { ...timing, forwarded: true as const }
  expect(withFirstHermesSendWork(forwarded, 'tool', 2_000)).toBe(forwarded)
  const streamed = { ...timing, response: 'streamed' as const, firstContentMs: 2_000 }
  expect(withFirstHermesSendWork(streamed, 'reasoning', 2_100)).toBe(streamed)
})
