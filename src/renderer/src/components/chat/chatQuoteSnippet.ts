import { t } from '@/lib/i18n'

const QUOTE_LIMIT = 140

function normalize(text: string) {
  return (text || '').replace(/\s+/g, ' ').trim() || t('引用消息')
}

function truncate(snippet: string) {
  if (snippet.length <= QUOTE_LIMIT) return snippet
  // The budget counts UTF-16 units. Leave a two-unit character intact.
  const end = snippet.codePointAt(QUOTE_LIMIT - 1)! > 0xffff ? QUOTE_LIMIT - 1 : QUOTE_LIMIT
  return snippet.slice(0, end) + '…'
}

export function chatQuoteSnippet(text: string) {
  return truncate(normalize(text))
}

// Older history may contain a split surrogate or its decoded replacement.
// Only match those forms when filtering hidden quotes from a share.
export function hiddenQuoteSnippets(text: string) {
  const snippet = normalize(text)
  const current = truncate(snippet)
  if (snippet.length <= QUOTE_LIMIT) return [current]
  const legacy = snippet.slice(0, QUOTE_LIMIT) + '…'
  return current === legacy ? [current] : [current, legacy, snippet.slice(0, QUOTE_LIMIT - 1) + '\uFFFD…']
}
