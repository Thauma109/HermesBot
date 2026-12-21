import { useEffect, useState } from 'react'
import { usePrefsStore, type Locale } from '@/store/prefsStore'
import { ZH } from './i18n.zh'
import { EN, translateDynamicEn } from './i18n.en'

function isZhLocale(locale: unknown): boolean {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('zh')
}

/**
 * Bidirectional lightweight i18n with `{name}` placeholders.
 * - English keys translate via `ZH` when locale is `'zh'` (or `'zh-*'`).
 * - Chinese keys translate via `EN` (and dynamic backend patterns) when locale is `'en'`.
 */
export function translate(locale: Locale, text: string, vars?: Record<string, string | number>): string {
  const out = isZhLocale(locale) ? (ZH[text] ?? text) : (EN[text] ?? translateDynamicEn(text))
  return vars
    ? out.replace(/\{([^{}]+)\}/g, (placeholder, key: string) =>
        Object.hasOwn(vars, key) ? String(vars[key]) : placeholder
      )
    : out
}

export type TFn = (text: string, vars?: Record<string, string | number>) => string

const tZh: TFn = (text, vars) => translate('zh', text, vars)
const tEn: TFn = (text, vars) => translate('en', text, vars)

export function plural(t: TFn, n: number, singular: string, plural: string): string {
  return t(n === 1 ? singular : plural, { n })
}

function readCurrentLocale(): Locale {
  try {
    return usePrefsStore.getState().locale ?? 'zh'
  } catch {
    return 'zh'
  }
}

export function useT(): TFn {
  // Subscribe via ESM React useState/useEffect instead of Zustand's CJS useSyncExternalStore
  // so lightweight ESM vi.mock('react') unit tests work without a CJS hook dispatcher.
  // Returns module-level stable functions per locale to avoid breaking React.memo hot paths.
  let locale: Locale = readCurrentLocale()
  try {
    const [current, setCurrent] = useState<Locale>(readCurrentLocale)
    locale = current ?? readCurrentLocale()
    useEffect(() => {
      if (typeof usePrefsStore.subscribe !== 'function') return
      return usePrefsStore.subscribe((state) => {
        setCurrent(state.locale ?? 'zh')
      })
    }, [])
  } catch {
    locale = readCurrentLocale()
  }
  return isZhLocale(locale) ? tZh : tEn
}

/** Non-hook access (stores, helpers). */
export const t: TFn = (text, vars) => translate(readCurrentLocale(), text, vars)

/** Localize an arbitrary runtime / IPC string for the active locale. */
export function localizeText(text: string): string {
  return translate(readCurrentLocale(), text)
}
