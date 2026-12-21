import { describe, expect, it } from 'vitest'
import { initials } from './format'

describe('initials', () => {
  it('handles ASCII and empty names', () => {
    expect(initials('')).toBe('?')
    expect(initials('   ')).toBe('?')
    expect(initials('Alice')).toBe('AL')
    expect(initials('Alice Bob')).toBe('AB')
    expect(initials('Alice Middle Bob')).toBe('AB')
  })

  it('does not split UTF-16 surrogate pairs for emoji-prefixed or emoji-suffixed names', () => {
    expect(initials('🤖 Bot')).toBe('🤖B')
    expect(initials('Bot 🚀')).toBe('B🚀')
    expect(initials('a🤖')).toBe('A🤖')
    expect(initials('🤖a')).toBe('🤖A')
    expect(initials('🤖')).toBe('🤖')
    expect(initials('🚀✨🌟')).toBe('🚀✨')
    for (const sample of ['🤖 Bot', 'Bot 🚀', 'a🤖', '🤖a', '🤖', '🚀✨']) {
      const out = initials(sample)
      expect(() => encodeURIComponent(out)).not.toThrow()
    }
  })
})
