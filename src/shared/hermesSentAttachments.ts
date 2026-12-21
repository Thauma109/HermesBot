import { hermesGatewayChatFilePath, hermesGatewayImagePath, hermesMediaDirectiveSource, inferHermesFileMime } from './hermesChatImages'
import type { MuseMediaPartView } from './ipc'

const MAX_SENT_ATTACHMENTS = 12
const SIZE_LABEL_RE = /^[\d.]+\s*(?:[KMGT]i?)?B$/i
const ATTACHMENT_HINT_RE = /@(?:file|image):|\[(?:Image attached at|Attached files?|File attached at|Document|Audio|Video|Voice|Media attached):|^\s*MEDIA:/im
const ATTACHED_CONTEXT_HEADER_RE = /^--- Attached Context ---\s*$/
const ATTACHED_CONTEXT_LINE_RE = /^\s*📎\s+@file:(.+)$/
const BRACKET_TAG_RE = /\[(Image attached at|Attached files?|File attached at|Document|Audio|Video|Voice|Media attached):\s*([^\]\r\n]+)\]/gi
const INLINE_REF_RE = /@(file|image):(`[^`\r\n]+`|"[^"\r\n]+"|'[^'\r\n]+'|[^\s\r\n]+)/g
const SCREENSHOT_LINE_RE = /^\[screenshot(?: detail=(?:low|high|auto))?\]$/
const USER_ATTACHED_IMAGE_LINE_RE = /^\[User attached image: ([^\]\r\n]+)\]$/

// A comma inside a quoted filename or a MIME/size suffix is not a separator.
function attachmentList(inner: string): string[] {
  const parts: string[] = []
  let quote = ''
  let depth = 0
  let start = 0
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!
    if (quote) {
      if (ch === quote) quote = ''
    } else if ((ch === '"' || ch === "'" || ch === '`') && !inner.slice(start, i).trim()) {
      quote = ch
    } else if (ch === '(') depth++
    else if (ch === ')' && depth) depth--
    else if (ch === ',' && !depth && /^\s*(?:["'`]|[^\s,]*\/)/.test(inner.slice(i + 1))) {
      parts.push(inner.slice(start, i))
      start = i + 1
    }
  }
  parts.push(inner.slice(start))
  return parts
}

type CaptionLine = { line: string; literal: boolean }

function captionLines(raw: string): CaptionLine[] {
  let fence = ''
  return raw.split(/\r?\n/).map(line => {
    const marker = /^(\x60{3,}|~{3,})(.*)$/.exec(line.replace(/^\s*(?:>\s*)*/, ''))
    if (marker) {
      if (!fence) fence = marker[1]!
      else if (marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = ''
    }
    return { line, literal: Boolean(marker || fence || /^(?: {4}|\t)/.test(line)) }
  })
}

function unquoteUploadPath(value: string): string {
  const path = value.trim()
  const quote = path[0]
  return (quote === '`' || quote === '"' || quote === "'") && path.endsWith(quote)
    ? path.slice(1, -1) : path
}

function normalizeSizeLabel(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim()
  return trimmed && SIZE_LABEL_RE.test(trimmed) ? trimmed : undefined
}

function parseAttachedContextLine(line: string): { reference: string; mimeType?: string; sizeLabel?: string } | undefined {
  const match = ATTACHED_CONTEXT_LINE_RE.exec(line)
  if (!match) return undefined
  const rest = match[1]!.trim()
  if (!rest) return undefined
  const quote = rest[0]
  if (quote === '`' || quote === '"' || quote === "'") {
    const closeIdx = rest.indexOf(quote, 1)
    if (closeIdx > 1) {
      const reference = rest.slice(0, closeIdx + 1)
      const tail = rest.slice(closeIdx + 1).trim()
      const meta = /^\(([\w.+-]+\/[\w.+-]+)(?:,\s*([^()\r\n]*))?\)/.exec(tail)
      return {
        reference,
        mimeType: meta?.[1],
        sizeLabel: normalizeSizeLabel(meta?.[2])
      }
    }
  }
  const unquoted = /^(.+?)(?:\s+\(([\w.+-]+\/[\w.+-]+)(?:,\s*([^()\r\n]*))?\))?(?:\s+—[^\r\n]*)?$/.exec(rest)
  if (!unquoted) return undefined
  return {
    reference: unquoted[1]!.trim(),
    mimeType: unquoted[2],
    sizeLabel: normalizeSizeLabel(unquoted[3])
  }
}

function stripTrailingMeta(inner: string): { ref: string; mimeType?: string; sizeLabel?: string } {
  const trimmed = inner.trim()
  const quote = trimmed[0]
  if (quote === '`' || quote === '"' || quote === "'") {
    const closeIdx = trimmed.indexOf(quote, 1)
    if (closeIdx > 1) {
      const ref = trimmed.slice(0, closeIdx + 1)
      const tail = trimmed.slice(closeIdx + 1).trim()
      const meta = /^\(([\w.+-]+\/[\w.+-]+)(?:,\s*([^()\r\n]*))?\)/.exec(tail)
      return { ref, mimeType: meta?.[1], sizeLabel: normalizeSizeLabel(meta?.[2]) }
    }
  }
  const metaMatch = /^(.+?)\s+\(([\w.+-]+\/[\w.+-]+)(?:,\s*([^()\r\n]*))?\)$/.exec(trimmed)
  if (metaMatch) {
    return { ref: metaMatch[1]!, mimeType: metaMatch[2], sizeLabel: normalizeSizeLabel(metaMatch[3]) }
  }
  const pipeMatch = /^(.+?)\s*\|\s*([\w.+-]+\/[\w.+-]+)$/.exec(trimmed)
  if (pipeMatch) {
    return { ref: pipeMatch[1]!, mimeType: pipeMatch[2] }
  }
  return { ref: trimmed }
}

export function readHermesSentAttachments(raw: string): { text: string; media: MuseMediaPartView[] } | undefined {
  if (!ATTACHMENT_HINT_RE.test(raw)) return undefined

  const media: MuseMediaPartView[] = []
  const byKey = new Map<string, { item: MuseMediaPartView; inferredMime: boolean }>()

  const addMedia = (entry: MuseMediaPartView): boolean => {
    const key = `${entry.kind}:${entry.path}`
    const existing = byKey.get(key)
    if (existing) {
      if (entry.mimeType && (!existing.item.mimeType || existing.inferredMime)) {
        existing.item.mimeType = entry.mimeType
        existing.inferredMime = false
      }
      if (entry.sizeLabel && !existing.item.sizeLabel) existing.item.sizeLabel = entry.sizeLabel
      if (entry.name && !existing.item.name) existing.item.name = entry.name
      return true
    }
    if (media.length >= MAX_SENT_ATTACHMENTS) return false
    const inferred = !entry.mimeType ? inferHermesFileMime(entry.path) : undefined
    const resolvedMime = entry.mimeType || inferred
    const item: MuseMediaPartView = {
      ...entry,
      ...(resolvedMime ? { mimeType: resolvedMime } : {}),
      ...(entry.name ? { name: entry.name } : {})
    }
    media.push(item)
    byKey.set(key, { item, inferredMime: Boolean(!entry.mimeType && inferred) })
    return true
  }

  const tryAddImage = (rawRef: string): boolean => {
    const source = unquoteUploadPath(rawRef)
    const path = hermesGatewayImagePath(source)
    if (!path || !source) return false
    return addMedia({
      kind: 'image',
      path: source,
      mimeType: inferHermesFileMime(path),
      name: path.split('/').at(-1)
    })
  }

  const tryAddGatewayFile = (rawRef: string, mimeType?: string, sizeLabel?: string): boolean => {
    const source = unquoteUploadPath(rawRef)
    const path = hermesGatewayChatFilePath(source, undefined, { allowCrossProfile: true })
    if (!path) return false
    const safeSize = normalizeSizeLabel(sizeLabel)
    return addMedia({
      kind: 'file',
      path,
      mimeType,
      ...(safeSize ? { sizeLabel: safeSize } : {}),
      name: path.split('/').at(-1)
    })
  }

  const tryAddMediaOrFile = (rawRef: string, mimeType?: string, sizeLabel?: string): boolean => {
    const source = unquoteUploadPath(rawRef)
    const imagePath = hermesGatewayImagePath(source)
    const chatPath = hermesGatewayChatFilePath(source, undefined, { allowCrossProfile: true })
    if (imagePath) {
      return addMedia({
        kind: 'image',
        path: source,
        mimeType: mimeType || inferHermesFileMime(imagePath),
        name: imagePath.split('/').at(-1)
      })
    }
    if (chatPath) {
      const safeSize = normalizeSizeLabel(sizeLabel)
      return addMedia({
        kind: 'file',
        path: chatPath,
        mimeType: mimeType || inferHermesFileMime(chatPath),
        ...(safeSize ? { sizeLabel: safeSize } : {}),
        name: chatPath.split('/').at(-1)
      })
    }
    return false
  }

  const tryAddBracketedTag = (tag: string, inner: string): boolean => {
    const lowerTag = tag.toLowerCase()
    if (lowerTag === 'image attached at') {
      return tryAddImage(inner)
    }
    const parts = lowerTag === 'attached files' ? attachmentList(inner) : [inner]
    const add = lowerTag === 'media attached' ? tryAddMediaOrFile : tryAddGatewayFile
    let anyAdded = false
    for (const part of parts) {
      const parsed = stripTrailingMeta(part)
      if (add(parsed.ref, parsed.mimeType, parsed.sizeLabel)) anyAdded = true
    }
    return anyAdded
  }

  const lines = captionLines(raw)
  const header = lines.findIndex(row => !row.literal && ATTACHED_CONTEXT_HEADER_RE.test(row.line))
  const caption = header < 0 ? lines : lines.slice(0, header)
  const contextLines = header < 0 ? [] : lines.slice(header + 1)

  // Pre-scan Attached Context lines to capture exact (possibly space-containing unquoted) references and metadata.
  const contextEntries: Array<{ reference: string; mimeType?: string; sizeLabel?: string }> = []
  const consumedContextLines = new Set<number>()
  for (let i = 0; i < contextLines.length; i++) {
    if (contextLines[i]!.literal) continue
    const parsed = parseAttachedContextLine(contextLines[i]!.line)
    if (!parsed) continue
    const path = hermesGatewayChatFilePath(unquoteUploadPath(parsed.reference), undefined, { allowCrossProfile: true })
    if (!path) continue
    contextEntries.push(parsed)
    consumedContextLines.add(i)
  }

  const processLine = (line: string): { line: string; consumed: boolean } => {
    const trimmed = line.trim()
    if (!trimmed) return { line, consumed: false }

    // Standalone `📎 @file:<ref> ...` outside an Attached Context block
    const attachedLine = parseAttachedContextLine(trimmed)
    if (attachedLine && tryAddGatewayFile(attachedLine.reference, attachedLine.mimeType, attachedLine.sizeLabel)) {
      return { line: '', consumed: true }
    }

    // Standalone `MEDIA:<path>` directive
    const mediaDirective = hermesMediaDirectiveSource(line)
    if (mediaDirective && tryAddMediaOrFile(mediaDirective)) {
      return { line: '', consumed: true }
    }

    let updated = line
    let changed = false

    // Match exact references known from `--- Attached Context ---` first (preserves unquoted paths with spaces)
    for (const ctx of contextEntries) {
      const marker = '@file:' + ctx.reference
      let searchFrom = 0
      while (true) {
        const idx = updated.indexOf(marker, searchFrom)
        if (idx === -1) break
        const afterChar = updated[idx + marker.length]
        const beforeChar = idx > 0 ? updated[idx - 1] : undefined
        const validBoundaryBefore = beforeChar === undefined || /\s/.test(beforeChar)
        const validBoundaryAfter =
          afterChar === undefined ||
          /[\s，。！？；、,;!]/.test(afterChar) ||
          ctx.reference.endsWith('`') ||
          ctx.reference.endsWith('"') ||
          ctx.reference.endsWith("'")
        if (validBoundaryBefore && validBoundaryAfter) {
          if (tryAddGatewayFile(ctx.reference, ctx.mimeType, ctx.sizeLabel)) {
            updated = updated.slice(0, idx) + updated.slice(idx + marker.length)
            changed = true
            searchFrom = idx
            continue
          }
        }
        searchFrom = idx + marker.length
      }
    }

    // Match bracketed platform tags anywhere on the line
    updated = updated.replace(BRACKET_TAG_RE, (full, tag: string, inner: string) => {
      if (tryAddBracketedTag(tag, inner)) {
        changed = true
        return ''
      }
      return full
    })

    // Skip version suffixes like .v2 and .0 before a space. Otherwise the
    // first complete extension ends the filename, even if the caption names another file.
    const standalone = /^@(file|image):([^"'`].*?\.(?!v?\d+\s)[a-z0-9]{1,16})(?=$|[\s，。！？；、,;!]|[.?]$)/i.exec(updated.trim())
    if (standalone && /\s/.test(standalone[2]!) && !/@(?:file|image):/.test(standalone[2]!)) {
      const add = standalone[1] === 'image' ? tryAddImage : tryAddGatewayFile
      if (add(standalone[2]!)) {
        changed = true
        updated = updated.trim().slice(standalone[0].length)
      }
    }

    // Match inline `@file:` / `@image:` references anywhere on the line
    updated = updated.replace(INLINE_REF_RE, (full, kind: string, rawRef: string) => {
      const end = /^["'`]/.test(rawRef) ? -1 : rawRef.search(/(?<=\.[a-z0-9]{1,16})(?:[，。！？；、,;!]|[.?]$)/i)
      const ref = end < 0 ? rawRef : rawRef.slice(0, end)
      const ok = kind === 'image' ? tryAddImage(ref) : tryAddGatewayFile(ref)
      if (ok) {
        changed = true
        return end < 0 ? '' : rawRef.slice(end)
      }
      return full
    })

    if (!changed) return { line, consumed: false }
    const cleaned = updated.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+(?=[，。！？；、,;!])/g, '').trim()
    return { line: cleaned, consumed: cleaned.length === 0 }
  }

  const processLines = (rows: CaptionLine[]) => rows.flatMap(row => {
    if (row.literal) return [row]
    const result = processLine(row.line)
    return result.consumed ? [] : [{ line: result.line, literal: false }]
  })
  const keptCaptionLines = processLines(caption)
  for (const ctx of contextEntries) tryAddGatewayFile(ctx.reference, ctx.mimeType, ctx.sizeLabel)
  const keptContextLines = processLines(contextLines.filter((_, i) => !consumedContextLines.has(i)))

  if (!media.length) return undefined

  // Strip `[User attached image: ...]` and `[screenshot...]` metadata lines tied to extracted images
  // before deciding whether `--- Attached Context ---` still has remaining lines.
  const imageMedia = media.filter(item => item.kind === 'image')
  const uploadedImageNames = new Set(imageMedia.map(item => item.name).filter((n): n is string => Boolean(n)))
  let remainingScreenshotsToStrip = imageMedia.length

  const stripImageMetadata = (lines: CaptionLine[]): string[] => {
    const out = lines.map(row => row.line)
    for (let i = out.length - 1; i >= 0; i--) {
      if (lines[i]!.literal) continue
      const trimmed = out[i]!.trim()
      if (!trimmed) continue
      if (remainingScreenshotsToStrip > 0 && SCREENSHOT_LINE_RE.test(trimmed)) {
        out.splice(i, 1)
        remainingScreenshotsToStrip -= 1
        continue
      }
      const attachedName = USER_ATTACHED_IMAGE_LINE_RE.exec(trimmed)?.[1]
      if (attachedName && uploadedImageNames.has(attachedName)) {
        out.splice(i, 1)
      }
    }
    return out
  }

  const cleanedContextLines = stripImageMetadata(keptContextLines)
  const cleanedCaptionLines = stripImageMetadata(keptCaptionLines)

  const combinedLines = [...cleanedCaptionLines]
  if (header >= 0 && cleanedContextLines.some(line => line.trim().length > 0)) {
    combinedLines.push('--- Attached Context ---', ...cleanedContextLines)
  }

  // Trim empty edge lines only. Leading four spaces or a tab mark literal
  // code and must survive the removal of a neighbouring attachment.
  const text = combinedLines
    .join('\n')
    .replace(/^(?:[ \t]*\n)+/, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()

  return { text, media }
}
