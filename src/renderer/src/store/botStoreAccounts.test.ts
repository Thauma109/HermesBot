import { afterEach, describe, expect, it } from 'vitest'
import type { Bot } from '@/types'
import { useBotStore } from './botStore'

const original = useBotStore.getState()

function makeBot(id: string, groupId: string): Bot {
  return {
    id,
    name: id,
    emoji: '🤖',
    description: '',
    platformId: 'hermes',
    groupId,
    accountIds: [id],
    activeAccountId: id,
    memory: [],
    notes: '',
    createdAt: 0,
    unread: 0
  }
}

describe('botStoreAccounts reorderBot', () => {
  afterEach(() => {
    useBotStore.setState(original)
  })

  it('expands a collapsed target group when a bot is drag-dropped onto it', () => {
    useBotStore.setState({
      groups: [
        { id: 'g-1', name: 'One' },
        { id: 'g-2', name: 'Two' }
      ],
      bots: [makeBot('b-1', 'g-1'), makeBot('b-2', 'g-2')],
      collapsedGroups: { 'g-1': false, 'g-2': true }
    })

    useBotStore.getState().reorderBot('b-1', 'g-2', null)

    const next = useBotStore.getState()
    expect(next.bots.find(b => b.id === 'b-1')?.groupId).toBe('g-2')
    expect(next.collapsedGroups['g-2']).toBe(false)
    expect(next.collapsedGroups['g-1']).toBe(false)
  })

  it('keeps collapsedGroups unchanged when dragging onto an already expanded group', () => {
    const initialCollapsed = { 'g-1': false, 'g-2': false }
    useBotStore.setState({
      groups: [
        { id: 'g-1', name: 'One' },
        { id: 'g-2', name: 'Two' }
      ],
      bots: [makeBot('b-1', 'g-1'), makeBot('b-2', 'g-2')],
      collapsedGroups: initialCollapsed
    })

    useBotStore.getState().reorderBot('b-1', 'g-2', 'b-2')

    const next = useBotStore.getState()
    expect(next.bots.map(b => [b.id, b.groupId])).toEqual([['b-1', 'g-2'], ['b-2', 'g-2']])
    expect(next.collapsedGroups).toBe(initialCollapsed)
  })
})
