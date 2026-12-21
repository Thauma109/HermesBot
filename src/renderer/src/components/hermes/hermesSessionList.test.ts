import { expect, it } from 'vitest'
import { sessionListRows } from './HermesSessionsSection'

it('keeps even an off-page Bot Chat ahead of pinned matches and keeps the server snippet', () => {
  const main = { id: 'old', title: 'Bot Chat' }
  const hits = [{ id: 'archived', archived: true }, { id: 'ordinary' }, { id: 'pinned', pinned: true }]
  expect(sessionListRows(hits, main, false).map(r => r.id)).toEqual(['old', 'pinned', 'ordinary', 'archived'])
  const match = { ...main, preview: '>>>needle<<<' }
  expect(sessionListRows([match, ...hits, match], main, false)[0]).toBe(match)
  expect(sessionListRows(hits, main, true).map(r => r.id)).toEqual(['archived'])
})

it('excludes a background session with the reserved title from main-chat ranking', () => {
  const fake = { id: 'job', source: 'cron', title: 'Bot Chat' }
  const main = { id: 'main', title: 'Bot Chat' }
  expect(sessionListRows([fake, main], undefined, false)).toEqual([main, fake])
})

it('only lists matching rows during a search', () => {
  const main = { id: 'main', title: 'Bot Chat' }
  const hit = { id: 'notes', title: 'Notes' }
  expect(sessionListRows([], main, false, 'absent')).toEqual([])
  expect(sessionListRows([hit], main, false, 'notes')).toEqual([hit])
  expect(sessionListRows([main], main, false, 'bot')).toEqual([main])
})
