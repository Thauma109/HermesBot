import { EN_SHELL } from './i18n.en.shell'
import { EN_CHAT } from './i18n.en.chat'
import { EN_GROUP } from './i18n.en.group'
import { EN_HERMES_A } from './i18n.en.hermesA'
import { EN_HERMES_B } from './i18n.en.hermesB'
import { EN_STORE, EN_DYNAMIC_RULES } from './i18n.en.store'

/** English translations for Chinese source keys across the app. */
export const EN: Record<string, string> = {
  ...EN_SHELL,
  ...EN_CHAT,
  ...EN_GROUP,
  ...EN_HERMES_A,
  ...EN_HERMES_B,
  ...EN_STORE
}

const HAS_CJK = /[\u4e00-\u9fff]/

/** Translate dynamic Chinese strings (e.g. IPC / backend errors) to English when locale is 'en'. */
export function translateDynamicEn(text: string): string {
  if (!text || !HAS_CJK.test(text)) return text
  const exact = EN[text]
  if (exact) return exact
  for (const [pattern, formatter] of EN_DYNAMIC_RULES) {
    const match = pattern.exec(text)
    if (match) return formatter(...match)
  }
  return text
}
