export type IuiHtmlStreamPhase = 'style' | 'markup' | 'script' | 'ready'

export interface ParsedIuiHtmlFragment {
  headStyles: string
  bodyHtml: string
  /** True when bodyHtml has at least one renderable element or non-whitespace text node. */
  hasRenderableContent: boolean
  /** True when source HTML includes a `<script>` tag (complete or still streaming). */
  hasScript: boolean
  /** True when an unclosed `<script>` block is actively streaming. */
  streamingScript: boolean
  /** Current authoring stage for subtle progress indicators. */
  phase: IuiHtmlStreamPhase
}

const SHELL_ONLY_TAGS = new Set(['html', 'head', 'body', 'meta', 'link', 'base'])
const TRAILING_PARTIAL_ENTITY_RE = /&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*)$/
const TRAILING_PARTIAL_TAG_START_RE = /^<\/?[a-zA-Z0-9:_-]*$/

/**
 * Extracts only complete top-level CSS rules/at-rules from a partially streamed `<style>` block.
 * Tracks comments, quoted strings, and nested `{ ... }` (e.g. `@media`, `@keyframes`) so
 * half-streamed rules never break earlier styles or leak unclosed selectors.
 */
export function extractSafePartialCss(rawCss: string): string {
  let depth = 0
  let lastSafeEnd = 0
  let inSingle = false
  let inDouble = false
  let inComment = false

  for (let i = 0; i < rawCss.length; i++) {
    const ch = rawCss[i]!
    const next = rawCss[i + 1]

    if (inComment) {
      if (ch === '*' && next === '/') {
        inComment = false
        i++
      }
      continue
    }
    if (inSingle) {
      if (ch === '\\') i++
      else if (ch === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '\\') i++
      else if (ch === '"') inDouble = false
      continue
    }

    if (ch === '/' && next === '*') {
      inComment = true
      i++
      continue
    }
    if (ch === "'") {
      inSingle = true
      continue
    }
    if (ch === '"') {
      inDouble = true
      continue
    }

    if (ch === '{') {
      depth++
    } else if (ch === '}') {
      if (depth > 0) {
        depth--
        if (depth === 0) {
          lastSafeEnd = i + 1
        }
      }
    }
  }

  return rawCss.slice(0, lastSafeEnd)
}

function findTagClose(src: string, start: number): number {
  let inSingle = false
  let inDouble = false
  for (let i = start + 1; i < src.length; i++) {
    const ch = src[i]!
    if (inSingle) {
      if (ch === "'") inSingle = false
      continue
    }
    if (inDouble) {
      if (ch === '"') inDouble = false
      continue
    }
    if (ch === "'") {
      inSingle = true
    } else if (ch === '"') {
      inDouble = true
    } else if (ch === '>') {
      return i
    }
  }
  return -1
}

function findClosingTagEnd(src: string, from: number, tagName: string): { openStart: number; closeEnd: number } | null {
  const re = new RegExp(`<\\/${tagName}\\s*>`, 'gi')
  re.lastIndex = from
  const match = re.exec(src)
  if (!match) return null
  return { openStart: match.index, closeEnd: match.index + match[0].length }
}

/**
 * Parses and sanitizes an `iui-html` block for both incremental streaming (`closed = false`)
 * and final activation (`closed = true`).
 *
 * While streaming:
 * - Extracts complete `<style>` blocks AND safe complete CSS rules from an unclosed trailing `<style>`.
 * - Strips document shell wrappers (`<!doctype>`, `<html>`, `<head>`, `<body>`, `<title>`, `<meta>`, `<link>`)
 *   even before `</head>` or `</body>` arrives.
 * - Strips all `<script>` blocks (complete and unclosed) so half-written JS never executes or leaks as text.
 * - Trims trailing unclosed tags (`<div class="...`), comments (`<!-- ...`), and entities (`&amp`)
 *   so partial tokens never flash as raw markup in the rendered frame.
 */
export function parseStreamingIuiHtml(raw: string, closed: boolean): ParsedIuiHtmlFragment {
  const styleBlocks: string[] = []
  const bodyChunks: string[] = []
  let hasVisibleElement = false
  let hasVisibleText = false
  let hasScript = false
  let streamingScript = false
  let inHead = false
  let svgDepth = 0
  let i = 0

  while (i < raw.length) {
    const lt = raw.indexOf('<', i)
    if (lt === -1) {
      if (!inHead) {
        let tail = raw.slice(i)
        if (!closed) {
          tail = tail.replace(TRAILING_PARTIAL_ENTITY_RE, '')
        }
        if (tail) {
          bodyChunks.push(tail)
          if (tail.trim()) hasVisibleText = true
        }
      }
      break
    }

    if (lt > i && !inHead) {
      const textChunk = raw.slice(i, lt)
      bodyChunks.push(textChunk)
      if (textChunk.trim()) hasVisibleText = true
    }

    // HTML comment: <!-- ... -->
    if (raw.startsWith('<!--', lt)) {
      const commentEnd = raw.indexOf('-->', lt + 4)
      if (commentEnd === -1) {
        break
      }
      i = commentEnd + 3
      continue
    }

    // Document declaration or directive: <!doctype ...>
    if (raw.startsWith('<!', lt)) {
      const declClose = findTagClose(raw, lt)
      if (declClose === -1) {
        break
      }
      i = declClose + 1
      continue
    }

    // Inspect potential tag name
    const tagMatch = /^<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)/.exec(raw.slice(lt))
    if (!tagMatch) {
      const rest = raw.slice(lt)
      if (!closed && (TRAILING_PARTIAL_TAG_START_RE.test(rest) || /^<!-?$/.test(rest))) {
        break
      }
      if (!inHead) {
        bodyChunks.push('<')
        hasVisibleText = true
      }
      i = lt + 1
      continue
    }

    const isClosing = tagMatch[1] === '/'
    const tagLower = tagMatch[2]!.toLowerCase()
    const tagClose = findTagClose(raw, lt)
    if (tagClose === -1) {
      if (!isClosing && tagLower === 'script') {
        hasScript = true
        if (!closed) streamingScript = true
      }
      // Drop incomplete trailing open/close tag cleanly while streaming (or truncated output).
      break
    }

    const tagText = raw.slice(lt, tagClose + 1)
    const isSelfClosing = !isClosing && /\/\s*>$/.test(tagText)

    // <style> ... </style>
    if (tagLower === 'style') {
      if (isClosing) {
        i = tagClose + 1
        continue
      }
      const closing = findClosingTagEnd(raw, tagClose + 1, 'style')
      if (!closing) {
        const safeCss = extractSafePartialCss(raw.slice(tagClose + 1))
        if (safeCss.trim()) {
          if (svgDepth > 0) {
            bodyChunks.push(`<style>${safeCss}</style>`)
          } else {
            styleBlocks.push(`<style>${safeCss}</style>`)
          }
        }
        break
      }
      const cssBody = raw.slice(tagClose + 1, closing.openStart)
      if (cssBody.trim()) {
        if (svgDepth > 0) {
          bodyChunks.push(raw.slice(lt, closing.closeEnd))
        } else {
          styleBlocks.push(`<style>${cssBody}</style>`)
        }
      }
      i = closing.closeEnd
      continue
    }

    // <script> ... </script>
    if (tagLower === 'script') {
      if (isClosing) {
        i = tagClose + 1
        continue
      }
      hasScript = true
      const closing = findClosingTagEnd(raw, tagClose + 1, 'script')
      if (!closing) {
        if (!closed) streamingScript = true
        break
      }
      if (closed) {
        bodyChunks.push(raw.slice(lt, closing.closeEnd))
      }
      i = closing.closeEnd
      continue
    }

    // <title> ... </title>
    if (tagLower === 'title') {
      if (isClosing) {
        i = tagClose + 1
        continue
      }
      const closing = findClosingTagEnd(raw, tagClose + 1, 'title')
      if (!closing) break
      i = closing.closeEnd
      continue
    }

    // Document shell tags
    if (SHELL_ONLY_TAGS.has(tagLower)) {
      if (tagLower === 'head') {
        inHead = !isClosing && !isSelfClosing
      } else if (tagLower === 'body') {
        inHead = false
      }
      i = tagClose + 1
      continue
    }

    // Track inline SVG nesting so SVG-scoped <style> stays intact.
    if (tagLower === 'svg') {
      if (!isClosing && !isSelfClosing) svgDepth++
      else if (isClosing) svgDepth = Math.max(0, svgDepth - 1)
    }

    if (!inHead) {
      bodyChunks.push(tagText)
      if (!isClosing) hasVisibleElement = true
    }
    i = tagClose + 1
  }

  const hasRenderableContent = hasVisibleElement || hasVisibleText
  const phase: IuiHtmlStreamPhase = closed
    ? 'ready'
    : streamingScript
      ? 'script'
      : hasRenderableContent
        ? 'markup'
        : 'style'

  return {
    headStyles: styleBlocks.join('\n'),
    bodyHtml: bodyChunks.join(''),
    hasRenderableContent,
    hasScript,
    streamingScript,
    phase
  }
}
