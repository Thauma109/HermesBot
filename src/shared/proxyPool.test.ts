import { describe, expect, it } from 'vitest'
import { createMutex } from './proxyPool'

describe('createMutex', () => {
  it('runs sections one at a time even across awaits', async () => {
    const lock = createMutex()
    let value = 0
    const bump = () =>
      lock(async () => {
        const read = value
        await new Promise((r) => setTimeout(r, 5))
        value = read + 1
      })
    await Promise.all([bump(), bump(), bump()])
    expect(value).toBe(3)
  })

  it('keeps going after a section throws', async () => {
    const lock = createMutex()
    await expect(lock(() => Promise.reject(new Error('x')))).rejects.toThrow('x')
    await expect(lock(() => 1)).resolves.toBe(1)
  })
})
