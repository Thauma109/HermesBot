import { describe, expect, it } from 'vitest'
import { EN, translateDynamicEn } from './i18n.en'
import { translate } from './i18n'
import { detectInitialLocale } from '@/store/prefsStore'

const HAS_CJK = /[\u4e00-\u9fff]/

function placeholders(text: string): string[] {
  return [...new Set(Array.from(text.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1]!))].sort()
}

describe('i18n dictionary integrity and runtime localization', () => {
  it('contains no CJK characters in English dictionary values', () => {
    const offending = Object.entries(EN)
      .filter(([, value]) => HAS_CJK.test(value))
      .map(([key, value]) => `${key} => ${value}`)
    expect(offending).toEqual([])
  })

  it('keeps placeholder sets aligned between Chinese keys and English values', () => {
    const mismatched: string[] = []
    for (const [key, value] of Object.entries(EN)) {
      const kVars = placeholders(key)
      const vVars = placeholders(value)
      if (kVars.join(',') !== vVars.join(',')) {
        mismatched.push(`${key} [${kVars.join(',')}] => ${value} [${vVars.join(',')}]`)
      }
    }
    expect(mismatched).toEqual([])
  })

  it('translates both English keys (to zh) and Chinese keys (to en)', () => {
    expect(translate('zh', 'Sessions')).toBe('会话')
    expect(translate('en', 'Sessions')).toBe('Sessions')
    expect(translate('zh', 'Language')).toBe('语言')
    expect(translate('en', 'Language')).toBe('Language')
    expect(translate('zh', '网关配置')).toBe('网关配置')
    expect(translate('en', '网关配置')).not.toMatch(HAS_CJK)
    expect(translateDynamicEn('网关配置')).not.toMatch(HAS_CJK)
  })

  it('detects initial locale from OS language in Electron and defaults to zh in test env', () => {
    expect(detectInitialLocale()).toBe('zh')
    expect(detectInitialLocale('en-US', true)).toBe('en')
    expect(detectInitialLocale('fr-FR', true)).toBe('en')
    expect(detectInitialLocale('zh-Hans-CN', true)).toBe('zh')
    expect(detectInitialLocale('zh-TW', true)).toBe('zh')
  })
})
