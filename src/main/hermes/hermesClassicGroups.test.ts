import { expect, it } from 'vitest'
import { classicGroupChats } from './hermesClassicGroups'

const log = [
  { at: 1000, from: { kind: 'user', name: 'You' }, text: '开会' },
  { at: 2000, from: { kind: 'member', name: 'review' }, text: '收到', images: [{ data: 'do-not-include' }] }
]
const room = { name: '工作群', roomId: 'one', members: [{ name: 'default' }, { name: 'review', handle: '审校' }], log }
function source(rooms: object, deleted: object = {}, version = 3) {
  return { install_id: 'home', profiles: [
    { name: 'default', ui_meta: { 'hermes-bots-groups': { version, rooms, deleted } } },
    { name: 'editor', previous_names: ['review'] }, { name: 'other', unserved: true }
  ] }
}

it('reads the latest named classic room, preserving the projected log and the speaker, without image data', () => {
  const result = classicGroupChats(source({ 'id:one': room }))
  expect(result).toEqual([expect.objectContaining({
    name: '工作群', updatedAt: 2000, profile: 'default',
    members: [expect.objectContaining({ name: 'default' }), expect.objectContaining({ name: '审校' })],
    recentMessages: [
      expect.objectContaining({ text: '开会', author: '我', seq: 1 }),
      expect.objectContaining({ text: '收到', author: 'review', seq: 2 })
    ]
  })])
  expect(JSON.stringify(result)).not.toContain('do-not-include')
  expect(classicGroupChats(source({ 'id:one': { ...room, name: '改名' } }))?.[0]?.roomId).toBe(result?.[0]?.roomId)
})

it('reads name-keyed snapshots, keeping same-name newer rooms but never reviving disbanded IDs', () => {
  expect(classicGroupChats(source({ 以前: { ...room, name: undefined, roomId: undefined, revision: 4 } }, { 以前: 3 }, 2))?.[0]?.name).toBe('以前')
  expect(classicGroupChats(source({ 旧: { ...room, revision: 3 } }, { 旧: 1780000000 }, 1))).toHaveLength(1)
  expect(classicGroupChats(source({ 以前: { ...room, revision: 2 } }, { 以前: 3 }, 2))).toEqual([])
  expect(classicGroupChats(source({ 'id:one': { ...room, revision: 9 } }, { 'id:one': 2 }))).toEqual([])
})

it('skips gateway room copies and rooms not hosted by this gateway even when profiles collide', () => {
  const data = source({
    'id:one': { ...room, members: [{ name: 'review', installId: 'foreign' }, { name: 'default' }] },
    'id:two': { ...room, members: [{ name: 'other' }] },
    'id:three': { ...room, engine: { kind: 'gateway' } },
    'id:four': { ...room, log: [] }, broken: null
  })
  expect(classicGroupChats(data)).toEqual([])
  expect(classicGroupChats(source({ 'id:one': { ...room, members: [{ name: 'default', installId: 'home' }] } }))).toHaveLength(1)
})
