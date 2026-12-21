export type InlineLink = { end: number; bracket: number; closeLabel: number; image: boolean }

/** Scan at a candidate opener. Null means the rest of the text has no links. */
export function createInlineLinkScanner(text: string) {
  let closeLabel = -1
  let closingParens: Map<number, number> | undefined
  let nextBracket = text.indexOf('[')
  let exhausted = false

  return (from: number): InlineLink | null | undefined => {
    if (exhausted) return null
    if (nextBracket !== -1 && nextBracket < from) nextBracket = text.indexOf('[', from)
    const bracket = nextBracket
    if (bracket === -1) return null
    const image = bracket === from + 1 && text[from] === '!'
    if (bracket !== from && !image) return
    if (closeLabel < bracket) closeLabel = text.indexOf(']', bracket + 1)
    if (closeLabel === -1) {
      exhausted = true
      return null
    }
    const urlStart = closeLabel + 2
    if (text[closeLabel + 1] === '(' && (image || closeLabel > bracket + 1)) {
      // Index matching delimiters once so a malformed destination cannot hide a later link.
      if (!closingParens) {
        closingParens = new Map()
        const open: number[] = []
        for (let i = urlStart - 1; i < text.length; i++) {
          const char = text[i]
          if (char === '\\') i++
          else if (char === '(') open.push(i)
          else if (char === ')') {
            const opener = open.pop()
            if (opener !== undefined) closingParens.set(opener, i)
          }
        }
      }
      const closeUrl = closingParens.get(urlStart - 1)
      if (closeUrl !== undefined && closeUrl > urlStart) return { end: closeUrl + 1, bracket, closeLabel, image }
    }
    nextBracket = text.indexOf('[', closeLabel + 1)
  }
}

function escaped(text: string, index: number) {
  let slashes = 0
  while (index > 0 && text[--index] === '\\') slashes++
  return slashes % 2 === 1
}

export function mathSpan(text: string, start: number) {
  if (escaped(text, start)) return
  const opener = text.startsWith('$$', start) ? '$$' :
    text.startsWith('\\(', start) ? '\\(' :
    text.startsWith('\\[', start) ? '\\[' : text[start] === '$' ? '$' : undefined
  if (!opener || (opener === '$' && text[start - 1] === '$')) return
  const display = opener === '$$' || opener === '\\['
  const closer = opener === '\\(' ? '\\)' : opener === '\\[' ? '\\]' : opener
  const from = start + opener.length
  if (opener === '$' && (!text[from] || /\s/.test(text[from]!))) return
  let end = text.indexOf(closer, from)
  while (end !== -1 && escaped(text, end)) end = text.indexOf(closer, end + closer.length)
  if (end < 0 || end - from > 12_000) return
  const body = text.slice(from, end)
  if (!body.trim() || (!display && body.includes('\n')) ||
      (opener === '$' && (/\s$/.test(body) || /[\d$]/.test(text[end + 1] || '')))) return
  return { body: body.trim(), display, end: end + closer.length }
}

export function removeHatchWidgets(text: string, replacement = ''): string {
  const prefix = '[[hatch_widget:'
  const pieces: string[] = []
  let consumed = 0
  let from = 0
  let close = -1
  for (let start = text.indexOf(prefix); start !== -1; start = text.indexOf(prefix, from)) {
    const content = start + prefix.length
    if (close < content) close = text.indexOf(']', content)
    if (close === -1) break
    if (close > content && text[close + 1] === ']') {
      pieces.push(text.slice(consumed, start), replacement)
      consumed = close + 2
      from = consumed
    } else {
      from = close + 1
    }
  }
  if (consumed === 0) return text
  pieces.push(text.slice(consumed))
  return pieces.join('')
}
