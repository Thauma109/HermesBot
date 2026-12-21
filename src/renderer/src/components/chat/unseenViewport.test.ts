import { expect, it, vi } from 'vitest'
import { remainingUnseenIds } from './MessageList'

vi.mock('@/components/layout/AppShell', () => ({ PANE_RESIZE_EVENT: 'test-pane-resize' }))

// Viewport 100..500. No scrollHeight/distance-to-bottom input: fully-contained
// rows deduct regardless of how far the viewport is from the bottom.
it('deducts only unseen bot messages fully inside the viewport', () => {
  const remaining = remainingUnseenIds(['a', 'b', 'c', 'd'], [
    { id: 'a', top: 100, bottom: 500 },
    { id: 'b', top: 120, bottom: 501 },
    { id: 'c', top: 501, bottom: 640 },
    { id: 'x', top: 100, bottom: 500 }
  ], 100, 500)
  expect(remaining).toEqual(['b', 'c', 'd'])
})

it('clears the count when every unseen message is fully in view', () => {
  expect(remainingUnseenIds(['a', 'b'], [
    { id: 'a', top: 110, bottom: 300 },
    { id: 'b', top: 310, bottom: 490 }
  ], 100, 500)).toEqual([])
})

it('keeps unseen ids with no rendered row and leaves an empty list untouched', () => {
  expect(remainingUnseenIds(['gone'], [], 100, 500)).toEqual(['gone'])
  expect(remainingUnseenIds([], [{ id: 'a', top: 100, bottom: 200 }], 100, 500)).toEqual([])
})
