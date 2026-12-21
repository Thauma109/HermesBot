import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import {
  clearHermesChatImageCache,
  hermesChatImageClearedEpochCount,
  useHermesChatImage
} from './useHermesChatImage'

const effects: Array<() => void | (() => void)> = []
let stateValues: unknown[] = []
let stateIdx = 0

vi.mock('@/store/hermesLogin', async importOriginal => {
  const actual = await importOriginal<typeof import('@/store/hermesLogin')>()
  return {
    ...actual,
    useHermesLoginVersion: (accountId: string) => actual.hermesLoginVersion(accountId)
  }
})

vi.mock('react', () => ({
  useState: (init: unknown) => {
    const idx = stateIdx++
    if (!(idx in stateValues)) {
      stateValues[idx] = typeof init === 'function' ? (init as () => unknown)() : init
    }
    const set = (next: unknown) => {
      stateValues[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(stateValues[idx]) : next
    }
    return [stateValues[idx], set]
  },
  useEffect: (fn: () => void | (() => void)) => {
    effects.push(fn)
  }
}))

function runHook(accountId: string, sessionId: string, source: string) {
  stateIdx = 0
  effects.length = 0
  const result = useHermesChatImage(accountId, sessionId, source)
  for (const fn of effects) fn()
  return result
}

describe('useHermesChatImage clearedEpochs lifecycle', () => {
  beforeEach(() => {
    stateValues = []
    stateIdx = 0
    effects.length = 0
    clearHermesChatImageCache()
  })

  afterEach(() => {
    clearHermesChatImageCache()
    vi.unstubAllGlobals()
  })

  it('does not accumulate clearedEpochs when clearing idle scopes and deletes scope epoch once pending reads settle', async () => {
    let resolveImg!: (value: unknown) => void
    const rpc = vi.fn(() => new Promise(resolve => { resolveImg = resolve }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    // Clearing idle sessions does not leave stale entries in clearedEpochs
    clearHermesChatImageCache('acc-idle', 'sess-1')
    clearHermesChatImageCache('acc-idle', 'sess-2')
    expect(hermesChatImageClearedEpochCount()).toBe(0)

    // Start an in-flight image read
    runHook('acc-live', 'sess-live', 'images/a.png')
    expect(rpc).toHaveBeenCalledTimes(1)

    // Clear that session while read is still in flight -> epoch is tracked to reject stale writeback
    clearHermesChatImageCache('acc-live', 'sess-live')
    expect(hermesChatImageClearedEpochCount()).toBe(1)

    // Resolve the stale read -> discarded, and once pending finishes, epoch entry is deleted
    resolveImg({ ok: true, data: { dataUrl: 'data:image/png;base64,AAAA' } })
    await Promise.resolve()
    await Promise.resolve()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(hermesChatImageClearedEpochCount()).toBe(0)

    // Subsequent render must re-fetch (stale read was not cached)
    stateValues = []
    rpc.mockResolvedValueOnce({ ok: true, data: { dataUrl: 'data:image/png;base64,BBBB' } })
    runHook('acc-live', 'sess-live', 'images/a.png')
    expect(rpc).toHaveBeenCalledTimes(2)
  })

  it('prunes clearedEpochs matching accountId on onHermesLoginChange and clearHermesChatImageCache(accountId)', async () => {
    const resolvers: Array<(value: unknown) => void> = []
    const rpc = vi.fn(() => new Promise(resolve => { resolvers.push(resolve) }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    // Two accounts with in-flight reads
    runHook('acc-1', 's-1', 'a.png')
    stateValues = []
    runHook('acc-2', 's-2', 'b.png')

    clearHermesChatImageCache('acc-1', 's-1')
    clearHermesChatImageCache('acc-2', 's-2')
    expect(hermesChatImageClearedEpochCount()).toBe(2)

    // Login change on acc-1 immediately prunes acc-1's clearedEpochs without touching acc-2
    invalidateHermesLogin(['acc-1'])
    expect(hermesChatImageClearedEpochCount()).toBe(1)

    // Account-wide clear on acc-2 while read is in flight keeps acc-2's epoch bumped until settled
    clearHermesChatImageCache('acc-2')
    expect(hermesChatImageClearedEpochCount()).toBe(1)

    for (const r of resolvers) r({ ok: true, data: { dataUrl: 'data:image/png;base64,CCCC' } })
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(hermesChatImageClearedEpochCount()).toBe(0)
  })

  it('never writes back a stale read when a global clear follows a scoped clear while in-flight', async () => {
    const resolvers: Array<(value: unknown) => void> = []
    const rpc = vi.fn(() => new Promise(resolve => { resolvers.push(resolve) }))
    vi.stubGlobal('window', { electron: { hermes: { rpc } } })

    // Read #1 starts -> scoped clear -> Read #2 starts while Read #1 still in-flight -> global clear
    runHook('acc-m', 's-1', 'first.png')
    clearHermesChatImageCache('acc-m', 's-1')
    stateValues = []
    runHook('acc-m', 's-1', 'second.png')
    clearHermesChatImageCache()

    // Both pre-clear reads resolve after global clear -> neither may populate previews
    for (const r of resolvers) r({ ok: true, data: { dataUrl: 'data:image/png;base64,STALE' } })
    await new Promise(resolve => setTimeout(resolve, 0))

    stateValues = []
    rpc.mockResolvedValueOnce({ ok: true, data: { dataUrl: 'data:image/png;base64,FRESH' } })
    runHook('acc-m', 's-1', 'second.png')
    expect(rpc).toHaveBeenCalledTimes(3)
  })
})
