const LONG_MESSAGE_LENGTH = 1200
const LONG_MESSAGE_LINES = 12
const PREVIEW_LENGTH = 280
const PREVIEW_LINES = 6

/** Make a bounded plain-text preview, or leave a short message unchanged. */
export function longMessagePreview(text: string): string | undefined {
  const exceedsLength = text.length > LONG_MESSAGE_LENGTH
  // If the length already qualifies, only inspect the displayed prefix for line breaks.
  const prefix = exceedsLength ? text.slice(0, PREVIEW_LENGTH) : text
  let end = Math.min(text.length, PREVIEW_LENGTH)
  let lines = 1
  for (const lineBreak of prefix.matchAll(/\r\n?|\n/g)) {
    lines += 1
    if (lines === PREVIEW_LINES + 1) {
      end = Math.min(end, lineBreak.index)
      if (exceedsLength) break
    }
    if (lines > LONG_MESSAGE_LINES) break
  }
  if (!exceedsLength && lines <= LONG_MESSAGE_LINES) return

  const before = text.charCodeAt(end - 1)
  const after = text.charCodeAt(end)
  if (before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) end -= 1
  return text.slice(0, end).trimEnd()
}
