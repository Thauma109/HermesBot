import { expect, it } from 'vitest'
import type { ChatMessage } from '@/types'
import { chatSearchOffsets, hermesActivityLabel, hermesWaitingLabel, isHermesChatMessage, latestHermesTurn } from './hermesChatPresentation'

const user: ChatMessage = { role: 'user', id: 'user', text: 'hello', botId: 'bot', accountId: 'account', createdAt: 1 }

it('shows one live label without treating additional instructions as a new turn', () => {
  const progress: ChatMessage = {
    ...user, id: 'reply', role: 'bot', text: '', tools: [
      { id: 'think', name: 'private', status: 'running', toolType: 'hermes-reasoning' },
      { id: 'read', name: 'read_file', status: 'running' },
      { id: 'search', name: 'web_search', status: 'running' }
    ]
  }
  const steer = { ...user, id: 'steer', hermesSteer: true, delivery: 'failed' } as const
  expect([user, progress, steer].filter(isHermesChatMessage)).toEqual([user, steer])
  expect(hermesWaitingLabel(latestHermesTurn([user, progress, steer]))).toBe('正在搜索')
  expect(hermesWaitingLabel({ ...progress, tools: progress.tools?.map(tool => ({ ...tool, status: 'completed' })) })).toBe('Thinking')
  const replying = { ...progress, text: 'answer' }
  expect(hermesWaitingLabel(replying, 'responding')).toBeUndefined()
  expect(hermesWaitingLabel(replying, 'working')).toBe('正在搜索')
  expect(hermesWaitingLabel(replying, 'thinking')).toBe('Thinking')
})

it('shows Compressing for a manual command or either live compression signal', () => {
  expect(hermesActivityLabel([user], false, 'working', undefined, true)).toBe('Compressing')
  expect(hermesActivityLabel([user], true, 'working', 'compacting')).toBe('Compressing')
  expect(hermesActivityLabel([user], true, 'working', 'compressing')).toBe('Compressing')
  expect(hermesActivityLabel([user], true, undefined, 'thinking')).toBe('Thinking')
  expect(hermesActivityLabel([user], true, 'waiting', 'compacting')).toBe('等待操作')
})

it('maps a lowercase search result onto its original UTF-16 range', () => {
  expect(chatSearchOffsets('İstanbul站', '站')).toEqual([8, 9])
  expect(chatSearchOffsets('İİ', 'i\u0307i')).toEqual([0, 2])
  expect(chatSearchOffsets('İ', '\u0307')).toEqual([0, 1])
  expect(chatSearchOffsets('😀İABC', 'abc')).toEqual([3, 6])
  expect(chatSearchOffsets('ΟΣ', 'ς')).toEqual([1, 2])
  expect(chatSearchOffsets('Hello!', 'ell')).toEqual([1, 4])
  expect(chatSearchOffsets('İ', 'no')).toBeUndefined()
})
