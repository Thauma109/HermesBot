import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { showWindowOnStartup } from './startupWindow'

afterEach(() => vi.useRealTimers())

it.each(['ready first', 'timer first', 'closed before ready'])('shows the startup window at most once: %s', order => {
  vi.useFakeTimers()
  const win = Object.assign(new EventEmitter(), {
    show: vi.fn(), isVisible: () => false, isDestroyed: () => false
  })
  showWindowOnStartup(win, () => false)
  if (order === 'ready first') win.emit('ready-to-show')
  if (order === 'timer first') vi.advanceTimersByTime(1500)
  win.emit('close')
  win.emit('ready-to-show')
  vi.advanceTimersByTime(1500)
  expect(win.show).toHaveBeenCalledTimes(order === 'closed before ready' ? 0 : 1)
})
