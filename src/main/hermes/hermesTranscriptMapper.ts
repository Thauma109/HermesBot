import { apiFileContent } from '@shared/hermesApiFileContent'
import {
  hermesGatewayChatFilePath,
  hermesGatewayImagePath,
  hermesStudyMarkdownPath,
  hermesStudyZipPath,
  hermesWorkspaceMediaFilePath,
  inferHermesFileMime,
  isHermesHttpsImage,
  isHermesImageData
} from '@shared/hermesChatImages'
import {
  formatHermesBotRelayPreview,
  isHermesLegacySystemPrompt,
  parseHermesBotRelayPrefix,
  stripHermesInterfaceNote,
  visibleHermesReplyText
} from '@shared/hermesChatVisibility'
import { readHermesSentAttachments } from '@shared/hermesSentAttachments'
import { delegatedTasks, hermesDelegationOutcome, terminalSubagent } from '@shared/hermesSubagents'
import {
  classifyHermesTranscriptNotice,
  formatHermesSystemPreview,
  splitLegacyCompactionContent
} from '@shared/hermesSystemNotices'
import type {
  HermesBotAuthor,
  HermesDelegationOutcome,
  HermesSessionSummary,
  HermesTranscriptMessage,
  MuseMediaPartView,
  MuseToolCallView
} from '@shared/ipc'

export type { HermesTranscriptMessage }

export class HermesApiError extends Error {
  readonly status: number
  readonly code?: string
  readonly body?: unknown

  constructor(message: string, status: number, code?: string, body?: unknown) {
    super(message)
    this.name = 'HermesApiError'
    this.status = status
    this.code = code
    this.body = body
  }
}

export interface HermesAttachmentInput {
  name: string
  mimeType: string
  dataBase64: string
}

const MAX_BOT_AUTHOR_FIELD_LEN = 128

function cleanBotAuthorField(value: unknown, maxLen = MAX_BOT_AUTHOR_FIELD_LEN): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, '').trim()
  if (!cleaned) return undefined
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned
}

export function extractStructuredBotAuthor(
  row: Record<string, unknown>,
  meta?: Record<string, unknown>
): HermesBotAuthor | undefined {
  for (const candidate of [row.author, row.turn_author, meta?.author, meta?.turn_author]) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) continue
    const rec = candidate as Record<string, unknown>
    if (rec.is_bot === false) continue
    const id = cleanBotAuthorField(rec.id, 256)
    const isBot = rec.is_bot === true || (typeof id === 'string' && id.startsWith('bot:'))
    if (!isBot) continue
    const name = cleanBotAuthorField(rec.name)
    if (!name) continue
    const handle = cleanBotAuthorField(rec.handle)
    const connection = cleanBotAuthorField(rec.connection)
    return {
      ...(id ? { id } : {}),
      name,
      ...(handle ? { handle } : {}),
      ...(connection ? { connection } : {}),
      isBot: true
    }
  }
  return undefined
}

// ---------------- Pure protocol helpers (exported for unit tests) ----------------

function formatAttachmentBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function formatNonImageAttachmentForApi(file: HermesAttachmentInput): string {
  const name = file.name.replace(/[\x00-\x1f\x7f]/g, '').trim() || 'attachment'
  const mime = (file.mimeType || '').replace(/[\x00-\x1f\x7f]/g, '').trim()
  const content = apiFileContent(file)
  const header = `[Attached file: ${name}${mime ? ` (${mime})` : ''}]`
  if (content.kind === 'missing') return header
  const { totalBytes } = content
  if (content.kind === 'text') {
    const suffix = content.truncated ? `\n... [truncated at 64 KB of ${formatAttachmentBytes(totalBytes)}]` : ''
    return `${header}\n${content.decoded}${suffix}`
  }
  const sizeLabel = totalBytes > 0 ? formatAttachmentBytes(totalBytes) : ''
  const metaDesc = [mime || 'application/octet-stream', sizeLabel].filter(Boolean).join(', ')
  return `[Attached binary file: ${name} (${metaDesc}) — binary attachment cannot be inlined in API-Key mode]`
}

export function buildHermesUserContent(
  text: string,
  attachments?: HermesAttachmentInput[]
): string | Array<Record<string, unknown>> {
  const body = text?.trim() ? text : ''
  const images = (attachments ?? []).filter(
    (a) => Boolean(a.dataBase64) && /^image\//i.test(a.mimeType || '')
  )
  const nonImages = (attachments ?? []).filter(
    (a) => Boolean(a.name) && !/^image\//i.test(a.mimeType || '')
  )
  const noteBlocks = nonImages.map(formatNonImageAttachmentForApi)
  const combinedText = [body, ...noteBlocks].filter(Boolean).join('\n\n')
  if (images.length === 0) return combinedText
  const parts: Array<Record<string, unknown>> = []
  if (combinedText) {
    parts.push({ type: 'text', text: combinedText })
  }
  for (const img of images) {
    const mime = img.mimeType || 'image/png'
    const url = img.dataBase64.startsWith('data:')
      ? img.dataBase64
      : `data:${mime};base64,${img.dataBase64}`
    parts.push({
      type: 'image_url',
      image_url: { url }
    })
  }
  return parts
}

export function mapApprovalDecisionToHermesChoice(
  decision: 'allow_once' | 'allow_session' | 'allow_always' | 'deny' | 'deny_always'
): 'once' | 'session' | 'always' | 'deny' {
  switch (decision) {
    case 'allow_once':
      return 'once'
    case 'allow_session':
      return 'session'
    case 'allow_always':
      return 'always'
    case 'deny':
    case 'deny_always':
    default:
      return 'deny'
  }
}

export function mapHermesChoicesToDecisions(
  choices: unknown
): Array<'allow_once' | 'allow_session' | 'allow_always' | 'deny'> {
  if (!Array.isArray(choices) || choices.length === 0) {
    return ['allow_once', 'allow_session', 'allow_always', 'deny']
  }
  const out: Array<'allow_once' | 'allow_session' | 'allow_always' | 'deny'> = []
  for (const raw of choices) {
    const val = String(raw).toLowerCase()
    if (val === 'once' || val === 'allow_once' || val === 'approve') out.push('allow_once')
    else if (val === 'session' || val === 'allow_session') out.push('allow_session')
    else if (val === 'always' || val === 'allow_always' || val === 'permanent') out.push('allow_always')
    else if (val === 'deny' || val === 'reject') out.push('deny')
  }
  return out.length ? [...new Set(out)] : ['allow_once', 'allow_session', 'deny']
}

const MAX_STRUCTURED_DATA_URL_LEN = 25 * 1024 * 1024
const MAX_HTML_AV_TAG_OVERHEAD = 4096
const MAX_HTML_AV_INNER_SCAN = 4096
const SAFE_STRUCTURED_DATA_URL_RE = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,[A-Za-z0-9+/]+={0,2}$/i
const UNSAFE_STRUCTURED_DATA_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'image/svg+xml',
  'text/javascript',
  'application/javascript',
  'application/ecmascript'
])
const ALLOWED_INLINE_AV_DATA_MIMES = new Set([
  'video/mp4',
  'video/webm',
  'video/ogg',
  'video/quicktime',
  'audio/mpeg',
  'audio/mp3',
  'audio/mp4',
  'audio/wav',
  'audio/x-wav',
  'audio/webm',
  'audio/ogg',
  'audio/aac',
  'audio/flac',
  'audio/opus'
])

function validateInlineDataUrl(
  dataUrl: string,
  expectedGroup?: 'av'
): { isImg: boolean; mime: string } | undefined {
  if (!dataUrl || dataUrl.length > MAX_STRUCTURED_DATA_URL_LEN) return undefined
  const match = SAFE_STRUCTURED_DATA_URL_RE.exec(dataUrl)
  if (!match) return undefined
  const mime = match[1]!.toLowerCase()
  if (UNSAFE_STRUCTURED_DATA_MIMES.has(mime)) return undefined
  if (mime.startsWith('image/')) {
    if (expectedGroup === 'av') return undefined
    return isHermesImageData(dataUrl) ? { isImg: true, mime } : undefined
  }
  if (ALLOWED_INLINE_AV_DATA_MIMES.has(mime)) {
    return { isImg: false, mime }
  }
  return undefined
}

/**
 * Extract inline markdown/HTML media (`data:image/...`, `data:video/...`, `data:audio/...`,
 * plus `<video src="...">` / `<audio src="...">` tags) into Hermes Bot `MuseMediaPartView[]`
 * while leaving clean prose.
 */
export function extractInlineDataUrlImages(markdown: string): {
  text: string
  media: MuseMediaPartView[]
} {
  if (
    !markdown ||
    (!markdown.includes('data:image/') &&
      !markdown.includes('data:video/') &&
      !markdown.includes('data:audio/') &&
      !/<(?:video|audio)\b/i.test(markdown))
  ) {
    return { text: markdown, media: [] }
  }
  const media: MuseMediaPartView[] = []
  const seen = new Set<string>()
  let idx = 0
  const dataUrlRe =
    /!\[([^\[\]]*)\]\((data:((?:image|video|audio)\/[a-zA-Z0-9.+-]+);base64,[A-Za-z0-9+/=]+)\)/g
  let cleaned = markdown.replace(dataUrlRe, (match, alt: string, dataUrl: string) => {
    const validated = validateInlineDataUrl(dataUrl)
    if (!validated) return match
    if (seen.has(dataUrl)) return ''
    seen.add(dataUrl)
    idx += 1
    const { isImg, mime } = validated
    const ext = mime.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || (isImg ? 'png' : 'mp4')
    media.push({
      kind: isImg ? 'image' : 'file',
      path: dataUrl,
      name: alt?.trim() || `${isImg ? 'hermes-image' : 'hermes-media'}-${idx}.${ext}`,
      mimeType: mime
    })
    return ''
  })

  // Also extract inline HTML <video src="..."> / <audio src="..."> tags (strict allowlisted data:(video|audio) or https: only)
  // Linear scan avoids catastrophic backtracking on malformed/repeated unclosed tags.
  if (/<(?:video|audio)\b/i.test(cleaned)) {
    const lower = cleaned.toLowerCase()
    const lastVideoClose = lower.lastIndexOf('</video>')
    const lastAudioClose = lower.lastIndexOf('</audio>')
    const out: string[] = []
    let cursor = 0
    let searchPos = 0
    while (searchPos < cleaned.length) {
      const lt = cleaned.indexOf('<', searchPos)
      if (lt < 0) break
      let tag: 'video' | 'audio' | undefined
      if (lower.startsWith('<video', lt)) tag = 'video'
      else if (lower.startsWith('<audio', lt)) tag = 'audio'
      if (!tag) {
        searchPos = lt + 1
        continue
      }
      const afterNameIdx = lt + 1 + tag.length
      const afterChar = cleaned[afterNameIdx]
      if (afterChar !== undefined && !/[\s>/]/.test(afterChar)) {
        searchPos = lt + 1
        continue
      }
      const gt = cleaned.indexOf('>', afterNameIdx)
      if (gt < 0) break
      const nextLt = cleaned.indexOf('<', afterNameIdx)
      if (nextLt >= 0 && nextLt < gt) {
        searchPos = nextLt
        continue
      }
      if (gt - lt + 1 > MAX_STRUCTURED_DATA_URL_LEN + MAX_HTML_AV_TAG_OVERHEAD) {
        searchPos = gt + 1
        continue
      }
      const openTag = cleaned.slice(lt, gt + 1)
      const srcMatch = /\bsrc\s*=\s*(?:"([^"<>]+)"|'([^'<>]+)')/i.exec(openTag)
      const cleanSrc = (srcMatch?.[1] ?? srcMatch?.[2] ?? '').trim()
      if (!cleanSrc) {
        searchPos = gt + 1
        continue
      }
      const validatedData = cleanSrc.startsWith('data:') ? validateInlineDataUrl(cleanSrc, 'av') : undefined
      const validHttps = !validatedData && !cleanSrc.startsWith('data:') && isHermesHttpsImage(cleanSrc)
      if (!validatedData && !validHttps) {
        searchPos = gt + 1
        continue
      }
      let endIdx = gt + 1
      const closeTag = tag === 'video' ? '</video>' : '</audio>'
      const lastClose = tag === 'video' ? lastVideoClose : lastAudioClose
      if (endIdx <= lastClose) {
        const closeIdx = lower.indexOf(closeTag, endIdx)
        if (closeIdx >= 0 && closeIdx - endIdx <= MAX_HTML_AV_INNER_SCAN) {
          endIdx = closeIdx + closeTag.length
        }
      }
      out.push(cleaned.slice(cursor, lt))
      if (!seen.has(cleanSrc)) {
        seen.add(cleanSrc)
        idx += 1
        const isVideo = tag === 'video'
        const mime = validatedData?.mime || (isVideo ? 'video/mp4' : 'audio/mpeg')
        const ext = isVideo ? 'mp4' : 'mp3'
        const name = validatedData
          ? `hermes-${tag}-${idx}.${ext}`
          : cleanSrc.split(/[?#]/, 1)[0]?.split('/').pop() || `hermes-${tag}-${idx}.${ext}`
        media.push({
          kind: 'file',
          path: cleanSrc,
          name,
          mimeType: mime
        })
      }
      cursor = endIdx
      searchPos = endIdx
    }
    if (cursor > 0) {
      out.push(cleaned.slice(cursor))
      cleaned = out.join('')
    }
  }

  return { text: cleaned.replace(/\n{3,}/g, '\n\n').trim(), media }
}

export interface ParsedSseFrame {
  event: string
  data: string
}

/**
 * Incremental SSE frame parser handling arbitrary chunk boundaries, CR, LF, and CRLF,
 * comment keepalives (`: keepalive`), multi-line `data:` blocks, and `event:` headers.
 */
export class SseParser {
  private static readonly MAX_FRAME_LENGTH = 16 * 1024 * 1024
  private buffer = ''
  private currentEvent = ''
  private currentData: string[] = []
  private frameLength = 0
  private previousCR = false

  feed(chunk: string): ParsedSseFrame[] {
    return [...this.frames(chunk)]
  }

  *frames(chunk: string): Generator<ParsedSseFrame> {
    if (!chunk) return
    let start = this.previousCR && chunk.startsWith('\n') ? 1 : 0
    const separators = /\r\n|[\r\n]/g
    separators.lastIndex = start
    this.previousCR = chunk.endsWith('\r')
    for (let match = separators.exec(chunk); match; match = separators.exec(chunk)) {
      const nl = match.index
      this.checkFrameLength(this.buffer.length + nl - start + 1)
      const line = this.buffer + chunk.slice(start, nl)
      this.buffer = ''
      if (line === '') {
        const frame = this.takeFrame()
        if (frame) yield frame
      } else if (line.startsWith(':')) {
        // SSE comment / keepalive
      } else if (line.startsWith('event:')) {
        this.currentEvent = line.slice(6).trim()
      } else if (line.startsWith('data:')) {
        this.currentData.push(line.slice(5).trimStart())
      }
      if (line.startsWith('data:') || line.startsWith('event:')) this.frameLength += line.length + 1
      start = separators.lastIndex
    }
    this.checkFrameLength(this.buffer.length + chunk.length - start)
    this.buffer += chunk.slice(start)
  }

  flush(): ParsedSseFrame[] {
    const frames = this.buffer ? this.feed('\n') : []
    const frame = this.takeFrame()
    if (frame) frames.push(frame)
    return frames
  }

  private checkFrameLength(extra: number): void {
    if (this.frameLength + extra > SseParser.MAX_FRAME_LENGTH) {
      throw new HermesApiError('Hermes SSE 帧超过大小限制', 502, 'sse_frame_too_large')
    }
  }

  private takeFrame(): ParsedSseFrame | undefined {
    const frame = this.currentEvent || this.currentData.length
      ? { event: this.currentEvent || 'message', data: this.currentData.join('\n') }
      : undefined
    this.currentEvent = ''
    this.currentData = []
    this.frameLength = 0
    return frame
  }
}

export function parseTimestampMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : Math.round(raw * 1000)
  }
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw)
    if (Number.isFinite(num)) return num > 1e12 ? num : Math.round(num * 1000)
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed)) return parsed
  }
  return fallbackMs
}

export function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (part && typeof part === 'object') {
        const p = part as Record<string, unknown>
        if (p.type === 'reasoning' || p.type === 'thinking' || p.type === 'analysis') return ''
        if (typeof p['text'] === 'string') return p['text']
      }
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function extractContentReasoning(content: unknown): string {
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (!part || typeof part !== 'object') return ''
      const p = part as Record<string, unknown>
      if (p.type !== 'reasoning' && p.type !== 'thinking' && p.type !== 'analysis') return ''
      return typeof p['text'] === 'string'
        ? p['text']
        : typeof p['reasoning'] === 'string'
          ? p['reasoning']
          : typeof p['thinking'] === 'string'
            ? p['thinking']
            : ''
    })
    .filter(Boolean)
    .join('\n')
}

function dashboardContentImages(content: unknown): string[] {
  if (!Array.isArray(content)) return []
  const sources = content.flatMap(part => {
    if (!part || typeof part !== 'object') return []
    const { type, image_url, url } = part as Record<string, unknown>
    if (type !== 'image_url' && type !== 'input_image' && type !== 'image') return []
    const source = image_url && typeof image_url === 'object' ? (image_url as Record<string, unknown>).url : image_url || url
    if (typeof source !== 'string' || !(isHermesImageData(source) || hermesGatewayImagePath(source) || isHermesHttpsImage(source))) return []
    return [source]
  })
  return [...new Set(sources)].slice(0, 12)
}

const CONTENT_MEDIA_TYPES = new Set([
  'file',
  'input_file',
  'document',
  'audio',
  'input_audio',
  'video',
  'media'
])

function cleanMediaString(value: unknown, maxLen = 4096): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, '').trim()
  if (!cleaned || cleaned.length > maxLen) return undefined
  return cleaned
}

function cleanMediaMime(value: unknown): string | undefined {
  const cleaned = cleanMediaString(value, 128)?.toLowerCase()
  if (!cleaned) return undefined
  return /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(cleaned) ? cleaned : undefined
}

function formatToMimeType(format: unknown, blockType?: string): string | undefined {
  const fmt = cleanMediaString(format, 32)?.toLowerCase()
  if (!fmt || !/^[a-z0-9.+-]+$/.test(fmt)) return undefined
  if (fmt.includes('/')) return cleanMediaMime(fmt)
  if (fmt === 'mp3') return 'audio/mpeg'
  if (fmt === 'wav') return 'audio/wav'
  if (fmt === 'ogg' || fmt === 'opus') return 'audio/ogg'
  if (fmt === 'm4a' || fmt === 'aac' || fmt === 'flac') return `audio/${fmt}`
  if (fmt === 'mp4' || fmt === 'mov' || fmt === 'mkv') return `video/${fmt}`
  if (fmt === 'webm') return blockType === 'audio' || blockType === 'input_audio' ? 'audio/webm' : 'video/webm'
  if (fmt === 'pdf') return 'application/pdf'
  if (blockType === 'audio' || blockType === 'input_audio') return `audio/${fmt}`
  if (blockType === 'video') return `video/${fmt}`
  return undefined
}

function cleanMediaSizeLabel(rec: Record<string, unknown>, nested: Record<string, unknown>): string | undefined {
  const rawLabel = cleanMediaString(rec.sizeLabel ?? rec.size_label ?? nested.sizeLabel ?? nested.size_label, 32)
  if (rawLabel && /^[\d.]+\s*(?:[KMGT]i?)?B$/i.test(rawLabel)) return rawLabel
  const rawBytes = rec.size ?? rec.bytes ?? rec.file_size ?? nested.size ?? nested.bytes ?? nested.file_size
  if (typeof rawBytes === 'number' && Number.isFinite(rawBytes) && rawBytes >= 0) {
    return formatAttachmentBytes(rawBytes)
  }
  return undefined
}

function stripLocalFileScheme(raw: string): string {
  if (!/^file:\/\/\//i.test(raw)) return raw
  try {
    return decodeURIComponent(new URL(raw).pathname)
  } catch {
    return raw
  }
}

function sanitizeStructuredMediaSource(
  rawSource: string,
  mimeType?: string,
  blockType?: string
): { kind: 'image' | 'file'; path: string; mimeType?: string } | undefined {
  if (!rawSource || /[\u0000-\u001f\u007f]/.test(rawSource)) return undefined
  if (rawSource.startsWith('data:')) {
    if (rawSource.length > MAX_STRUCTURED_DATA_URL_LEN) return undefined
    const match = SAFE_STRUCTURED_DATA_URL_RE.exec(rawSource)
    if (!match) return undefined
    const dataMime = match[1]!.toLowerCase()
    if (UNSAFE_STRUCTURED_DATA_MIMES.has(dataMime)) return undefined
    if (isHermesImageData(rawSource)) return { kind: 'image', path: rawSource, mimeType: dataMime }
    if (dataMime.startsWith('image/')) return undefined
    return { kind: 'file', path: rawSource, mimeType: dataMime }
  }
  if (rawSource.length > 4096) return undefined

  const gatewayImg = hermesGatewayImagePath(rawSource)
  if (gatewayImg) {
    const forceFile = blockType === 'file' || blockType === 'input_file' || blockType === 'document'
    return { kind: forceFile ? 'file' : 'image', path: gatewayImg }
  }

  if (isHermesHttpsImage(rawSource)) {
    const isExplicitNonImage =
      blockType === 'file' ||
      blockType === 'input_file' ||
      blockType === 'document' ||
      blockType === 'audio' ||
      blockType === 'input_audio' ||
      blockType === 'video'
    const isImage = !isExplicitNonImage && (Boolean(mimeType?.startsWith('image/')) || blockType === 'image' || /\.(?:png|jpe?g|webp|gif|avif|bmp)(?:[?#]|$)/i.test(rawSource))
    return { kind: isImage ? 'image' : 'file', path: rawSource }
  }

  const localCandidate = stripLocalFileScheme(rawSource)
  const chatFile = hermesGatewayChatFilePath(localCandidate, undefined, { allowCrossProfile: true })
  if (chatFile) {
    const inferredMime = mimeType ?? inferHermesFileMime(chatFile)
    const isImage = Boolean(inferredMime?.startsWith('image/')) && blockType !== 'file' && blockType !== 'input_file' && blockType !== 'document'
    return { kind: isImage ? 'image' : 'file', path: chatFile, ...(inferredMime ? { mimeType: inferredMime } : {}) }
  }

  const workspaceFile = hermesWorkspaceMediaFilePath(rawSource)
  if (workspaceFile) return { kind: 'file', path: workspaceFile }

  const studyFile = hermesStudyMarkdownPath(rawSource) ?? hermesStudyZipPath(rawSource)
  if (studyFile) return { kind: 'file', path: studyFile }

  return undefined
}

function asMediaRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function resolveMediaSourceCandidate(
  rec: Record<string, unknown>,
  nested: Record<string, unknown>,
  mimeType?: string
): { rawSource?: string; hasUnsafeOrExplicitSource: boolean } {
  const candidates: unknown[] = [
    rec.data_url,
    nested.data_url,
    rec.file_url,
    nested.file_url,
    typeof rec.url === 'object' && rec.url ? (rec.url as Record<string, unknown>).url : rec.url,
    typeof nested.url === 'object' && nested.url ? (nested.url as Record<string, unknown>).url : nested.url,
    rec.path,
    nested.path,
    rec.file_path,
    nested.file_path,
    rec.local_path,
    nested.local_path,
    rec.src,
    nested.src
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return { rawSource: candidate.trim(), hasUnsafeOrExplicitSource: true }
    }
  }
  const inlineData = rec.file_data ?? nested.file_data ?? rec.data ?? nested.data
  if (typeof inlineData === 'string' && inlineData.trim()) {
    const trimmed = inlineData.trim()
    if (trimmed.startsWith('data:')) {
      return { rawSource: trimmed, hasUnsafeOrExplicitSource: true }
    }
    if (
      mimeType &&
      !UNSAFE_STRUCTURED_DATA_MIMES.has(mimeType) &&
      trimmed.length <= MAX_STRUCTURED_DATA_URL_LEN &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)
    ) {
      return { rawSource: `data:${mimeType};base64,${trimmed}`, hasUnsafeOrExplicitSource: true }
    }
    return { hasUnsafeOrExplicitSource: true }
  }
  return { hasUnsafeOrExplicitSource: false }
}

function parseMediaEntry(
  rawEntry: unknown,
  blockType?: string,
  allowFileIdFallback = false
): MuseMediaPartView | undefined {
  if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return undefined
  const rec = rawEntry as Record<string, unknown>
  const nested = blockType
    ? asMediaRecord(rec[blockType] ?? rec.file ?? rec.source)
    : asMediaRecord(rec.file ?? rec.source)
  const name = cleanMediaString(rec.filename ?? rec.name ?? nested.filename ?? nested.name, 256)
  const mimeType =
    cleanMediaMime(rec.mime_type ?? rec.mimeType ?? nested.mime_type ?? nested.mimeType ?? nested.media_type) ??
    formatToMimeType(rec.format ?? nested.format, blockType)
  const sizeLabel = cleanMediaSizeLabel(rec, nested)

  const { rawSource, hasUnsafeOrExplicitSource } = resolveMediaSourceCandidate(rec, nested, mimeType)
  if (rawSource) {
    const sanitized = sanitizeStructuredMediaSource(rawSource, mimeType, blockType)
    if (!sanitized) return undefined
    const effectiveMime = mimeType ?? sanitized.mimeType
    const fallbackName =
      sanitized.path.startsWith('data:')
        ? undefined
        : sanitized.path.split(/[?#]/, 1)[0]?.split('/').pop()
    return {
      kind: sanitized.kind,
      path: sanitized.path,
      name: name || fallbackName || (sanitized.kind === 'image' ? '图片' : '附件'),
      ...(effectiveMime ? { mimeType: effectiveMime } : {}),
      ...(sizeLabel ? { sizeLabel } : {})
    }
  }

  if (allowFileIdFallback && !hasUnsafeOrExplicitSource) {
    const fileId = cleanMediaString(rec.file_id ?? nested.file_id, 256)
    if (fileId && !/[\\]/.test(fileId) && !/^[a-z][a-z0-9+.-]*:/i.test(fileId) && !fileId.split('/').includes('..')) {
      return {
        kind: 'file',
        path: `hermes-file:${fileId}`,
        name: name || fileId,
        ...(mimeType ? { mimeType } : {}),
        ...(sizeLabel ? { sizeLabel } : {})
      }
    }
  }
  return undefined
}

function pushUniqueMedia(target: MuseMediaPartView[], candidate: MuseMediaPartView, limit = 16): void {
  const existing = target.find((item) => item.path === candidate.path)
  if (existing) {
    if (!existing.name && candidate.name) existing.name = candidate.name
    if (!existing.mimeType && candidate.mimeType) existing.mimeType = candidate.mimeType
    if (!existing.sizeLabel && candidate.sizeLabel) existing.sizeLabel = candidate.sizeLabel
    return
  }
  if (target.length < limit) {
    target.push(candidate)
  }
}

export function extractStructuredMedia(
  row: Record<string, unknown>,
  meta?: Record<string, unknown>
): MuseMediaPartView[] {
  const media: MuseMediaPartView[] = []
  const lists = [row.attachments, row.media, row.files, meta?.attachments, meta?.media, meta?.files]
  for (const list of lists) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      const parsed = parseMediaEntry(item, undefined, false)
      if (parsed) pushUniqueMedia(media, parsed)
    }
  }
  return media
}

export function dashboardContentMedia(content: unknown): MuseMediaPartView[] {
  if (!Array.isArray(content)) return []
  const media: MuseMediaPartView[] = []
  for (const part of content) {
    if (!part || typeof part !== 'object' || Array.isArray(part)) continue
    const blockType = typeof (part as Record<string, unknown>).type === 'string'
      ? ((part as Record<string, unknown>).type as string).toLowerCase()
      : ''
    if (!CONTENT_MEDIA_TYPES.has(blockType)) continue
    const parsed = parseMediaEntry(part, blockType, true)
    if (parsed) pushUniqueMedia(media, parsed)
  }
  return media
}

// Only structured attachment fields can establish gateway-file provenance. Textual
// attachment hints are also rendered as media, but can be authored by a chat user.
export function hasStructuredTranscriptAttachment(row: Record<string, unknown>, path: string): boolean {
  const sources = [
    ...extractStructuredMedia(row, displayMetadata(row.display_metadata)),
    ...dashboardContentMedia(row.content),
    ...dashboardContentMedia(row.display_content)
  ]
  if (sources.some(media => media.path === path)) return true
  return [...dashboardContentImages(row.content), ...dashboardContentImages(row.display_content)]
    .some(source => hermesGatewayImagePath(source) === path)
}

export function splitHermesReasoning(raw: string): { text: string; reasoning: string } {
  const reasoning: string[] = []
  let text = raw
  while (true) {
    const opening = /^\s*<(think|thinking|reasoning|analysis)>/i.exec(text)
    if (!opening) {
      const partial = text.trimStart().toLowerCase()
      const waiting = partial.startsWith('<') && ['<think>', '<thinking>', '<reasoning>', '<analysis>'].some(tag => tag.startsWith(partial))
      return { text: waiting ? '' : text, reasoning: reasoning.join('\n') }
    }
    const closing = '</' + opening[1]!.toLowerCase() + '>'
    const end = text.toLowerCase().indexOf(closing, opening[0].length)
    reasoning.push(text.slice(opening[0].length, end < 0 ? undefined : end).trim())
    if (end < 0) return { text: '', reasoning: reasoning.join('\n') }
    text = text.slice(end + closing.length).trimStart()
  }
}

export function hermesReasoningItem(id: string, summary: string | undefined, finished: boolean): MuseToolCallView {
  return { id, name: '思考过程', toolType: 'hermes-reasoning', status: finished ? 'completed' : 'running', summary }
}

const internalDisplayKinds = new Set(['hidden', 'internal_notification', 'process_complete', 'async_delegation_complete'])

const standaloneSystemDisplayKinds = new Set(['model_switch', 'personality_switch', 'auto_continue', 'plugin_card'])

const MAX_JSON_OBJECT_CHARS = 512 * 1024
const MAX_JSON_PARSE_ATTEMPTS = 256

function looksLikeJsonObjectStart(text: string, openIdx: number, closeIdx: number): boolean {
  for (let i = openIdx + 1; i <= closeIdx; i += 1) {
    const code = text.charCodeAt(i)
    if (code === 32 || code === 9 || code === 10 || code === 13) continue
    return code === 34 || code === 125 // '"' or '}'
  }
  return false
}

/** Extract top-level balanced JSON objects out of raw text in linear/bounded time. */
export function extractJsonObjects(text: string): Record<string, unknown>[] {
  if (!text || text.indexOf('{') < 0 || text.indexOf('}') < 0) return []
  const spans: Array<{ start: number; end: number }> = []
  const stack: number[] = []
  let inString = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (ch === '\\') i += 1
      else if (ch === '"' || ch === '\n' || ch === '\r') inString = false
      continue
    }
    if (ch === '{') {
      if (stack.length === 0) {
        let next = i + 1
        while (next < text.length) {
          const code = text.charCodeAt(next)
          if (code === 32 || code === 9 || code === 10 || code === 13) next += 1
          else break
        }
        const nextCh = text[next]
        if (nextCh === '"' || nextCh === '}') {
          stack.push(i)
        } else {
          i = next - 1
        }
      } else {
        stack.push(i)
      }
    } else if (ch === '}') {
      const start = stack.pop()
      if (start !== undefined) {
        spans.push({ start, end: i })
      }
    } else if (ch === '"' && stack.length > 0) {
      inString = true
    }
  }
  if (spans.length === 0) return []
  spans.sort((a, b) => a.start - b.start || b.end - a.end)
  const objects: Record<string, unknown>[] = []
  let cursor = 0
  let parseAttempts = 0
  for (const span of spans) {
    if (span.start < cursor) continue
    const len = span.end - span.start + 1
    if (len > MAX_JSON_OBJECT_CHARS) continue
    if (!looksLikeJsonObjectStart(text, span.start, span.end)) continue
    parseAttempts += 1
    if (parseAttempts > MAX_JSON_PARSE_ATTEMPTS) break
    try {
      const parsed = JSON.parse(text.slice(span.start, span.end + 1)) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        objects.push(parsed as Record<string, unknown>)
        cursor = span.end + 1
      }
    } catch {
      /* continue so inner JSON objects inside non-JSON braces are still scanned */
    }
  }
  return objects
}

const NOTIFY_ONLY_MODES = new Set(['notify', 'notify_only', 'notify-only', 'one_way', 'one-way', 'fire_and_forget', 'no_reply'])
const NOTIFY_ONLY_REPLY_DELIVERY = new Set(['none', 'no_reply', 'notify'])
const TERMINAL_RELAY_ERROR_STATUSES = new Set([
  'error', 'failed', 'rejected', 'declined', 'refused', 'cancelled', 'canceled',
  'timeout', 'timed_out', 'unreachable', 'not_found', 'offline', 'target_offline',
  'target_busy', 'ambiguous'
])
const NOTIFY_ONLY_RELAY_STATUSES = new Set(['notified', 'no_reply', 'sent_no_reply'])
const ACTIVE_RELAY_DELIVERY_STATUSES = new Set(['queued', 'pending', 'running', 'dispatched', 'waiting', 'in_progress', 'claimed'])
const SILENT_RELAY_REPLY = /^\[?\s*(?:SILENT|NO_REPLY|NO REPLY)\s*\]?$/i

function parseMessageAgentReplyExpectation(obj: Record<string, unknown>): boolean | undefined {
  const falseFlag =
    obj['expects_reply'] === false ||
    obj['expect_reply'] === false ||
    obj['reply_expected'] === false ||
    obj['reply_needed'] === false ||
    obj['await_reply'] === false ||
    obj['awaiting_reply'] === false ||
    obj['wait_for_reply'] === false ||
    obj['notify_only'] === true ||
    obj['one_way'] === true ||
    obj['no_reply'] === true
  if (falseFlag) return false
  if (typeof obj['mode'] === 'string' && NOTIFY_ONLY_MODES.has(obj['mode'].trim().toLowerCase())) return false
  if (typeof obj['reply_delivery'] === 'string' && NOTIFY_ONLY_REPLY_DELIVERY.has(obj['reply_delivery'].trim().toLowerCase())) return false
  const trueFlag =
    obj['expects_reply'] === true ||
    obj['expect_reply'] === true ||
    obj['reply_expected'] === true ||
    obj['reply_needed'] === true ||
    obj['await_reply'] === true ||
    obj['wait_for_reply'] === true ||
    obj['awaiting_reply'] === true
  if (trueFlag) return true
  return undefined
}

const BRACKET_NO_REPLY = /\[\s*(?:no\s+reply\s+needed|no\s+response\s+needed|notify[- ]only|无需回复|不用回复|不需要回复|不必回复|仅通知|仅作通知)\s*\]|【\s*(?:无需回复|不用回复|不需要回复|不必回复|仅通知|仅作通知)\s*】/i
const HEADER_NO_REPLY = /^\s*(?:Reply\s+needed\s*[:：]\s*(?:(?:no|none|false|n\/a|0)(?:\s+(?:reply|response)(?:\s+needed)?)?|(?:否|无|不需要|不用|无需|不必)(?:回复)?)\s*(?:[.,，。;；!！]|$)|(?:是否)?需要回复\s*[:：]\s*(?:否|无|不需要|不用|无需|不必|不)(?:回复)?\s*(?:[.,，。;；!！]|$))/im
const ZH_NO_REPLY_CLAUSE = /(?:无需|不用|不需要|不必|不要)(?:回复|回消息)(?:了|即可|就行|哦|啦|哈)?(?=$|[\r\n.,，。;；!！)）\]】])/g
const ZH_CONDITIONAL_PREFIX = /(?:如果|要是|是否|不是|并非|除非|若|如)$/
const EN_NO_REPLY_CLAUSE = /(?:^|[\s([【,，。.;；!！:：])(?:(?:no\s+(?:reply|response)\s+(?:is\s+)?needed|no\s+need\s+to\s+(?:reply|respond)|notify[- ]only|notification\s+only|fyi\s+only)(?=$|[\r\n.,，。;；!！)）\]】])|(?:do\s+not|don't)\s+(?:reply|respond)(?:\s+to\s+this(?:\s+message)?)?(?=$|[\r\n.,，。;；!！)）\]】]))/gi
const EN_CONDITIONAL_OR_NEGATION_PREFIX = /\b(?:if|unless|whether|not|isn't|aren't|no\s+longer)\s*(?:a\s+)?$/i
const ZH_NOTIFY_ONLY_MARKER = /(?:仅作通知|仅通知|纯通知)/g
const ZH_NOTIFY_NEGATION_PREFIX = /(?:不是|并非|不算|非)$/

function messageExplicitlyDeclinesReply(text: string): boolean {
  if (!text) return false
  if (BRACKET_NO_REPLY.test(text) || HEADER_NO_REPLY.test(text)) return true
  for (const match of text.matchAll(ZH_NO_REPLY_CLAUSE)) {
    const before = text.slice(Math.max(0, (match.index ?? 0) - 6), match.index ?? 0).trimEnd()
    if (!ZH_CONDITIONAL_PREFIX.test(before)) return true
  }
  for (const match of text.matchAll(EN_NO_REPLY_CLAUSE)) {
    const before = text.slice(Math.max(0, (match.index ?? 0) - 20), match.index ?? 0)
    if (!EN_CONDITIONAL_OR_NEGATION_PREFIX.test(before)) return true
  }
  if (!/[?？]/.test(text)) {
    for (const match of text.matchAll(ZH_NOTIFY_ONLY_MARKER)) {
      const before = text.slice(Math.max(0, (match.index ?? 0) - 6), match.index ?? 0).trimEnd()
      if (!ZH_NOTIFY_NEGATION_PREFIX.test(before)) return true
    }
  }
  return false
}

function normalizeRelayReply(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return !trimmed || SILENT_RELAY_REPLY.test(trimmed) ? '' : trimmed
}

function outcomeIndicatesNoReply(text: string): boolean {
  if (!text) return false
  return /\b(?:notified|no[- ]reply|without replying|notify[- ]only|silent)\b|无需回复|不需要回复|不用回复|仅通知/i.test(text)
}

function isRelayCompletionPayload(obj: Record<string, unknown>): boolean {
  return typeof obj['delivery_id'] === 'string' || typeof obj['outcome'] === 'string' || typeof obj['reply'] === 'string'
}

function containsDeliveryIdToken(text: string, deliveryId: string): boolean {
  if (deliveryId.length < 4) return false
  const escaped = deliveryId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[^a-zA-Z0-9_-])${escaped}(?:$|[^a-zA-Z0-9_-])`).test(text)
}

function outcomeMentionsPeer(outcome: string, other: string): boolean {
  if (!outcome || !other) return false
  const escaped = other.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(?:^|[\\s(])@?${escaped}(?:$|[^a-zA-Z0-9_-])`, 'i').test(outcome)
}

function displayMetadata(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return undefined }
  }
  return value && typeof value === 'object' ? value as Record<string, unknown> : undefined
}

export function hiddenHermesTranscriptRow(row: Record<string, unknown>, meta = displayMetadata(row.display_metadata)) {
  return internalDisplayKinds.has(String(row.display_kind)) || meta?.model_only === true
}

export function isHermesTranscriptTurnStart(row: Record<string, unknown>) {
  if (row.row_kind === 'compaction') return false
  if (String(row.role).toLowerCase() !== 'user' || hiddenHermesTranscriptRow(row)) return false
  const displayKind = typeof row.display_kind === 'string' ? row.display_kind.trim() : ''
  if (displayKind) return false
  return typeof row.display_content === 'string' || !isHermesLegacySystemPrompt(stripHermesInterfaceNote(contentToText(row.content)))
}

function delegationCompletion(row: Record<string, unknown>, meta: Record<string, unknown> | undefined): HermesDelegationOutcome | undefined {
  if (row.display_kind !== 'async_delegation_complete' || !meta || typeof meta.delegation_id !== 'string' ||
      typeof meta.task_count !== 'number' || !Number.isInteger(meta.task_count) || meta.task_count < 1 || meta.task_count > 64) return
  const size = meta.task_count
  const statuses = Array<HermesDelegationOutcome['statuses'][number]>(size).fill(null)
  if (meta.completed_count === size) statuses.fill('completed')
  else if (meta.failed_count === size) statuses.fill('failed')
  else if (typeof row.content === 'string') {
    for (const match of row.content.matchAll(/^--- ([✓✗✘✕]) TASK (\d+)\/(\d+):/gm)) {
      const slot = Number(match[2]) - 1
      if (Number(match[3]) === size && slot >= 0 && slot < size) statuses[slot] = match[1] === '✓' ? 'completed' : 'failed'
    }
  }
  return statuses.some(Boolean) ? { delegationId: meta.delegation_id, statuses } : undefined
}

export function hermesDelegationCompletions(rows: unknown[], ids: Set<string>): HermesDelegationOutcome[] {
  const outcomes = new Map<string, HermesDelegationOutcome>()
  for (const raw of rows) {
    if (!raw || typeof raw !== 'object') continue
    const row = raw as Record<string, unknown>
    if (row.display_kind !== 'async_delegation_complete') continue
    const outcome = delegationCompletion(row, displayMetadata(row.display_metadata))
    if (!outcome || !ids.has(outcome.delegationId)) continue
    const previous = outcomes.get(outcome.delegationId)
    if (previous?.statuses.length === outcome.statuses.length) {
      outcome.statuses = outcome.statuses.map((status, index) => previous.statuses[index] ?? status)
    }
    outcomes.set(outcome.delegationId, outcome)
  }
  return [...outcomes.values()]
}

export function mapHermesTranscriptMessages(rawRows: unknown[], hideRawToolData = false): HermesTranscriptMessage[] {
  const out: HermesTranscriptMessage[] = []
  const calls = new Map<string, MuseToolCallView>()
  const delegateCalls = new Map<string, { tool: MuseToolCallView; args: unknown }>()
  let pendingTools: MuseToolCallView[] = []
  let lastKnownTs: number | undefined
  for (const raw of rawRows) {
    if (!raw || typeof raw !== 'object') continue
    const ts = parseTimestampMs((raw as Record<string, unknown>)['timestamp'], -1)
    if (ts >= 0) {
      lastKnownTs = ts
      break
    }
  }
  let pendingAnchor: { id: string; createdAt: number } | undefined
  // A turn started by another bot (relayed question) is answered by the next assistant reply.
  let relayAsk: HermesBotAuthor | undefined
  let relayAskText = ''
  // The `message_agent` rounds this session sent, tracked for tool results and delivery completion.
  interface TrackedSentRound {
    callId: string
    deliveryId?: string
    heuristicNoReply?: boolean
    round: NonNullable<HermesTranscriptMessage['relayRound']>
    message?: HermesTranscriptMessage
  }
  let pendingSentRound: TrackedSentRound | undefined
  const sentRoundsByCallId = new Map<string, TrackedSentRound>()
  const sentRoundMessages: TrackedSentRound[] = []
  const syncSentRoundMessage = (tracked: TrackedSentRound) => {
    if (tracked.message) tracked.message.relayRound = { ...tracked.round }
  }
  const flushActivity = () => {
    if (pendingTools.length && pendingAnchor) {
      out.push({ ...pendingAnchor, role: 'assistant', text: '', tools: pendingTools })
    }
    pendingTools = []
    pendingAnchor = undefined
    pendingSentRound = undefined
  }

  for (let i = 0; i < rawRows.length; i += 1) {
    const row = rawRows[i]
    if (!row || typeof row !== 'object') continue
    const r = row as Record<string, unknown>
    const meta = displayMetadata(r.display_metadata)
    if (r.display_kind === 'async_delegation_complete') {
      const outcome = delegationCompletion(r, meta)
      if (outcome) {
        for (const call of delegateCalls.values()) for (const task of call.tool.delegations ?? []) {
          const status = hermesDelegationOutcome(task, outcome)
          if (status && !terminalSubagent(task.status)) task.status = status
        }
      }
      continue
    }
    // A relayed bot question arrives as an internal notification: the row itself is not shown, but
    // the answer it triggers still has to say who asked, so read it before the notification skip.
    const internalKind = String(r.display_kind)
    const rawInternalText = stripHermesInterfaceNote(contentToText(r.content))
    if (internalKind === 'internal_notification' && String(r['role'] ?? '').toLowerCase() === 'user') {
      const relay = parseHermesBotRelayPrefix(rawInternalText)
      if (relay) {
        relayAsk = relay.author
        relayAskText = relay.body
      }
    }
    // The other bot's delivery result, e.g. `{"outcome": "@english answered.", "reply": "…"}`
    // or a no-reply / error completion like `{"outcome": "@english notified."}`.
    if (internalKind === 'process_complete' && (sentRoundMessages.length > 0 || pendingSentRound)) {
      const parsed = extractJsonObjects(rawInternalText).find(isRelayCompletionPayload)
      const deliveryId = typeof parsed?.['delivery_id'] === 'string' ? parsed['delivery_id'].trim() : ''
      const outcome = typeof parsed?.['outcome'] === 'string' ? parsed['outcome'].trim() : ''
      const reply = normalizeRelayReply(parsed?.['reply'])
      const candidates = pendingSentRound ? [...sentRoundMessages, pendingSentRound] : sentRoundMessages
      let targetRound: TrackedSentRound | undefined
      if (deliveryId) {
        targetRound = candidates.findLast(item => item.deliveryId === deliveryId)
      } else if (!parsed) {
        targetRound = candidates.findLast(item => item.deliveryId && !item.round.answer && !item.round.settled &&
          containsDeliveryIdToken(rawInternalText, item.deliveryId))
      } else {
        const unsettled = candidates.filter(item => !item.round.answer && !item.round.settled)
        targetRound = (outcome ? unsettled.findLast(item => outcomeMentionsPeer(outcome, item.round.other)) : undefined) ??
          unsettled.at(-1)
        if (!targetRound && reply) {
          const unanswered = candidates.filter(item => !item.round.answer)
          targetRound = (outcome ? unanswered.findLast(item => outcomeMentionsPeer(outcome, item.round.other)) : undefined) ??
            unanswered.at(-1)
        }
      }
      if (targetRound) {
        const statusStr = typeof parsed?.['status'] === 'string' ? parsed['status'].trim() : ''
        const statusLower = statusStr.toLowerCase()
        const errorText = typeof parsed?.['error'] === 'string' ? parsed['error'].trim() : ''
        const expectsReply = parsed ? parseMessageAgentReplyExpectation(parsed) : undefined
        targetRound.round.settled = true
        if (reply) targetRound.round.answer = reply
        if (errorText || parsed?.['ok'] === false || TERMINAL_RELAY_ERROR_STATUSES.has(statusLower)) {
          targetRound.round.failed = true
        }
        const nextStatus = errorText || outcome || statusStr
        if (nextStatus) targetRound.round.status = nextStatus
        if (expectsReply === false || (!reply && !targetRound.round.failed && outcomeIndicatesNoReply(nextStatus))) {
          targetRound.round.expectsReply = false
        }
        syncSentRoundMessage(targetRound)
      }
    }
    if (hiddenHermesTranscriptRow(r, meta)) continue
    const projected = typeof r.display_content === 'string'
    const content = projected ? r.display_content : r.content
    const role = String(r['role'] ?? '').toLowerCase()
    const displayKind = typeof r['display_kind'] === 'string' ? r['display_kind'].trim() : ''
    const rowKind = typeof r['row_kind'] === 'string' ? r['row_kind'].trim() : ''
    const parsedTs = parseTimestampMs(r['timestamp'], -1)
    const createdAt = parsedTs >= 0 ? parsedTs : (lastKnownTs !== undefined ? lastKnownTs + i + 1 : (i + 1) * 1000)
    if (parsedTs >= 0) lastKnownTs = parsedTs

    const id = 'hermes_' + String(r['id'] ?? r['row_id'] ?? i)
    if (rowKind === 'compaction') {
      const summaryText = contentToText(r['text'] ?? content).trim()
      const compactedMessages = typeof r['compacted_messages'] === 'number' ? r['compacted_messages'] : undefined
      const systemNotice = classifyHermesTranscriptNotice({
        role: 'system',
        text: summaryText,
        displayKind: displayKind || undefined,
        rowKind,
        compactedMessages,
        meta
      })
      if (systemNotice) {
        flushActivity()
        out.push({ id, role: 'assistant', text: systemNotice.body ?? summaryText, createdAt, systemNotice })
      }
      continue
    }

    if (standaloneSystemDisplayKinds.has(displayKind)) {
      const rawNoticeText = stripHermesInterfaceNote(contentToText(content)).trim()
      const systemNotice = classifyHermesTranscriptNotice({
        role,
        text: rawNoticeText,
        displayKind,
        meta
      })
      if (systemNotice) {
        flushActivity()
        out.push({ id, role: 'assistant', text: systemNotice.body ?? '', createdAt, systemNotice })
      }
      continue
    }

    if (role === 'system') {
      const rawSystemText = stripHermesInterfaceNote(contentToText(content)).trim()
      if (!rawSystemText || isHermesLegacySystemPrompt(rawSystemText)) continue
      const systemNotice = classifyHermesTranscriptNotice({
        role: 'system',
        text: rawSystemText,
        displayKind: displayKind || undefined,
        meta
      })
      if (systemNotice) {
        flushActivity()
        out.push({ id, role: 'assistant', text: systemNotice.body ?? rawSystemText, createdAt, systemNotice })
      }
      continue
    }
    if (role === 'tool') {
      pendingAnchor ??= { id, createdAt }
      const callId = String(r['tool_call_id'] ?? `tool_${i}`)
      const toolName = String(r['tool_name'] ?? 'tool')
      const delegate = delegateCalls.get(callId)
      if (delegate) {
        const status = r.is_error === true ? 'errored' : 'completed'
        delegate.tool.status = status
        delegate.tool.delegations = delegatedTasks(callId, delegate.args, content, status)
        continue
      }
      const rawToolContent = contentToText(content)
      const explicitCallId = typeof r['tool_call_id'] === 'string' && r['tool_call_id'].trim() ? r['tool_call_id'].trim() : ''
      if (toolName === 'message_agent' || (explicitCallId && sentRoundsByCallId.has(explicitCallId))) {
        const tracked = explicitCallId
          ? sentRoundsByCallId.get(explicitCallId)
          : (pendingSentRound ?? sentRoundMessages.at(-1))
        if (tracked) {
          const parsed = extractJsonObjects(rawToolContent)[0]
          if (typeof parsed?.['delivery_id'] === 'string' && parsed['delivery_id'].trim()) {
            tracked.deliveryId = parsed['delivery_id'].trim()
          }
          const toolExpectsReply = parsed ? parseMessageAgentReplyExpectation(parsed) : undefined
          if (toolExpectsReply === false) {
            tracked.round.expectsReply = false
            tracked.heuristicNoReply = false
          } else if (toolExpectsReply === true && tracked.heuristicNoReply) {
            delete tracked.round.expectsReply
            tracked.heuristicNoReply = false
          }
          const reply = normalizeRelayReply(parsed?.['reply'])
          if (reply) {
            tracked.round.answer = reply
            tracked.round.settled = true
          }
          const outcome = typeof parsed?.['outcome'] === 'string' ? parsed['outcome'].trim() : ''
          const statusRaw = typeof parsed?.['status'] === 'string' ? parsed['status'].trim() : ''
          const statusLower = statusRaw.toLowerCase()
          const errorText = typeof parsed?.['error'] === 'string' ? parsed['error'].trim() : ''
          if (r.is_error === true || errorText || parsed?.['ok'] === false || TERMINAL_RELAY_ERROR_STATUSES.has(statusLower)) {
            tracked.round.settled = true
            tracked.round.failed = true
            const detail = errorText || outcome || statusRaw || (r.is_error === true ? rawToolContent.trim().slice(0, 140) : '')
            if (detail) tracked.round.status = detail
          } else if (NOTIFY_ONLY_RELAY_STATUSES.has(statusLower)) {
            tracked.round.expectsReply = false
            tracked.round.settled = true
            if (outcome || statusRaw) tracked.round.status = outcome || statusRaw
          } else if (
            statusLower === 'settled' || statusLower === 'completed' ||
            (outcome && !ACTIVE_RELAY_DELIVERY_STATUSES.has(statusLower))
          ) {
            tracked.round.settled = true
            if (outcome || statusRaw) tracked.round.status = outcome || statusRaw
            if (outcomeIndicatesNoReply(outcome)) tracked.round.expectsReply = false
          } else if (
            (statusLower === 'delivered' || statusLower === 'sent') &&
            !tracked.deliveryId &&
            parsed?.['process_id'] === undefined &&
            parsed?.['background_process_id'] === undefined &&
            toolExpectsReply !== true
          ) {
            tracked.round.settled = true
            if (outcome || statusRaw) tracked.round.status = outcome || statusRaw
          }
          syncSentRoundMessage(tracked)
        }
      }
      const rawOut = hideRawToolData ? '' : rawToolContent
      const existing = calls.get(callId) ?? pendingTools.find((t) => t.id === callId)
      if (existing) {
        existing.status = r.is_error === true ? 'errored' : 'completed'
        if (!existing.summary && rawOut) existing.summary = rawOut.slice(0, 140)
      } else {
        pendingTools.push({
          id: callId,
          name: toolName,
          status: r.is_error === true ? 'errored' : 'completed',
          summary: rawOut ? rawOut.slice(0, 140) : undefined
        })
      }
      continue
    }

    if (role === 'user') {
      const structuredAuthor = extractStructuredBotAuthor(r, meta)
      let raw = stripHermesInterfaceNote(contentToText(content))
      if (!structuredAuthor && !projected) {
        const legacyCompaction = splitLegacyCompactionContent(raw)
        if (legacyCompaction) {
          flushActivity()
          out.push({
            id: legacyCompaction.remainder ? `${id}_compaction` : id,
            role: 'assistant',
            text: legacyCompaction.summary,
            createdAt,
            systemNotice: {
              kind: 'compaction',
              tone: 'neutral',
              presentation: 'pill',
              ...(legacyCompaction.summary ? { body: legacyCompaction.summary } : {}),
              ...(legacyCompaction.compactedMessages !== undefined
                ? { compactedMessages: legacyCompaction.compactedMessages }
                : {})
            }
          })
          if (!legacyCompaction.remainder) continue
          raw = legacyCompaction.remainder
        }
      }
      const untypedUserNotice = !structuredAuthor && !displayKind
        ? classifyHermesTranscriptNotice({ role: 'user', text: raw, meta })
        : undefined
      if (untypedUserNotice && untypedUserNotice.presentation !== 'refused_user') {
        flushActivity()
        out.push({ id, role: 'assistant', text: untypedUserNotice.body ?? '', createdAt, systemNotice: untypedUserNotice })
        continue
      }
      const refusedNotice = displayKind === 'content_refused'
        ? classifyHermesTranscriptNotice({ role: 'user', text: raw, displayKind, meta })
        : undefined
      // `Message from 🤖 X (@hermes): …` is how the gateway records a bot asking another bot. Keep
      // the asker so its reply can be labelled; a real user message resets it.
      const prefixFromText = parseHermesBotRelayPrefix(raw)
      if (prefixFromText) relayAsk = prefixFromText.author
      if (!structuredAuthor && !projected && !refusedNotice && isHermesLegacySystemPrompt(raw)) continue
      if (!prefixFromText) relayAsk = undefined
      const isNonHermesPrefix = Boolean(prefixFromText && prefixFromText.author.handle !== 'hermes')
      const stripPrefix = Boolean(prefixFromText && (structuredAuthor || isNonHermesPrefix))
      const effectiveRaw = stripPrefix && prefixFromText ? prefixFromText.body : raw
      const attachments = readHermesSentAttachments(effectiveRaw)
      const original = projected && !attachments
        ? readHermesSentAttachments(stripHermesInterfaceNote(contentToText(r.content)).trim())
        : undefined
      const restored = attachments?.media ?? original?.media ?? []
      const parsed = extractInlineDataUrlImages(attachments?.text ?? effectiveRaw)
      const text = parsed.text
      const media: MuseMediaPartView[] = []
      for (const item of parsed.media) pushUniqueMedia(media, item)
      for (const item of restored) pushUniqueMedia(media, item)
      for (const path of [...dashboardContentImages(r.display_content), ...dashboardContentImages(r.content)]) {
        const mime = /^data:([^;]+);/i.exec(path)?.[1]?.toLowerCase()
        pushUniqueMedia(media, {
          kind: 'image',
          path,
          name: hermesGatewayImagePath(path)?.split('/').at(-1) || '图片',
          ...(mime ? { mimeType: mime } : {})
        })
      }
      for (const item of [...dashboardContentMedia(r.display_content), ...dashboardContentMedia(r.content)]) {
        pushUniqueMedia(media, item)
      }
      for (const item of extractStructuredMedia(r, meta)) {
        pushUniqueMedia(media, item)
      }
      if (!text.trim() && !media.length) continue
      const fallbackPrefix = structuredAuthor && projected && (!structuredAuthor.handle || !structuredAuthor.connection)
        ? parseHermesBotRelayPrefix(stripHermesInterfaceNote(contentToText(r.content)).trim())
        : undefined
      const prefixAuthor = (stripPrefix ? prefixFromText?.author : undefined) ?? fallbackPrefix?.author
      const botAuthor: HermesBotAuthor | undefined = structuredAuthor
        ? {
            ...structuredAuthor,
            ...(prefixAuthor?.handle && !structuredAuthor.handle ? { handle: prefixAuthor.handle } : {}),
            ...(prefixAuthor?.connection && !structuredAuthor.connection ? { connection: prefixAuthor.connection } : {})
          }
        : isNonHermesPrefix && prefixFromText
          ? prefixFromText.author
          : undefined
      flushActivity()
      out.push({
        id: `hermes_${String(r['id'] ?? i)}`,
        role: 'user',
        text,
        createdAt,
        ...(typeof r.submission_id === 'string' && r.submission_id ? { submissionId: r.submission_id } : {}),
        ...(displayKind === 'steer' ? { hermesSteer: true } : {}),
        ...(refusedNotice ? { systemNotice: refusedNotice } : {}),
        ...(botAuthor ? { botAuthor } : {}),
        ...(media.length ? { media } : {})
      })
      continue
    }

    if (role === 'assistant') {
      const raw = splitHermesReasoning(contentToText(content).trim())
      const storedReasoning = r['reasoning_content'] || r['reasoning']
      const reasoning =
        (typeof storedReasoning === 'string' ? storedReasoning.trim() : '') ||
        raw.reasoning ||
        extractContentReasoning(content).trim()
      if (reasoning) pendingTools.push(hermesReasoningItem(id + '-reasoning', hideRawToolData ? undefined : reasoning.slice(0, 24_000), true))
      if (reasoning || Array.isArray(r['tool_calls'])) pendingAnchor ??= { id, createdAt }
      if (Array.isArray(r['tool_calls'])) {
        for (const tc of r['tool_calls'] as Array<Record<string, unknown>>) {
          if (!tc || typeof tc !== 'object' || Array.isArray(tc)) continue
          const fn = (tc['function'] as Record<string, unknown> | undefined) ?? {}
          const id = String(tc['id'] ?? `tc_${pendingTools.length}`)
          const name = String(fn['name'] ?? tc['name'] ?? 'tool')
          const argsStr = !hideRawToolData && typeof fn['arguments'] === 'string' ? fn['arguments'] : ''
          const tool: MuseToolCallView = {
            id,
            name,
            status: 'unknown',
            summary: argsStr ? argsStr.slice(0, 140) : undefined
          }
          if (name === 'message_agent') {
            const rawArgs = fn['arguments'] ?? tc['arguments']
            try {
              const parsed = (typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs) as Record<string, unknown> | null
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const target = typeof parsed['target'] === 'string' ? parsed['target'] : ''
                const question = typeof parsed['message'] === 'string' ? parsed['message'] : ''
                if (target && question) {
                  const explicit = parseMessageAgentReplyExpectation(parsed)
                  const heuristicNoReply = explicit === undefined && messageExplicitlyDeclinesReply(question)
                  const expectsReply = explicit !== undefined ? explicit : (heuristicNoReply ? false : undefined)
                  const tracked: TrackedSentRound = {
                    callId: id,
                    ...(heuristicNoReply ? { heuristicNoReply: true } : {}),
                    round: {
                      direction: 'sent',
                      other: target,
                      question,
                      at: createdAt,
                      ...(expectsReply === false ? { expectsReply: false } : {})
                    }
                  }
                  pendingSentRound = tracked
                  sentRoundsByCallId.set(id, tracked)
                }
              }
            } catch { /* malformed arguments: no round card */ }
          }
          if (name === 'delegate_task') {
            const args = fn.arguments ?? tc.arguments
            tool.delegations = delegatedTasks(id, args, undefined, 'unknown')
            delegateCalls.set(id, { tool, args })
          }
          calls.set(id, tool)
          pendingTools.push(tool)
        }
      }
      const parsedInline = extractInlineDataUrlImages(visibleHermesReplyText(raw.text))
      let text = parsedInline.text
      const media: MuseMediaPartView[] = []
      for (const item of parsedInline.media) pushUniqueMedia(media, item)
      for (const path of [...dashboardContentImages(r.display_content), ...dashboardContentImages(r.content)]) {
        const mime = /^data:([^;]+);/i.exec(path)?.[1]?.toLowerCase()
        pushUniqueMedia(media, {
          kind: 'image',
          path,
          name: hermesGatewayImagePath(path)?.split('/').at(-1) || (isHermesHttpsImage(path) ? path.split(/[?#]/, 1)[0]?.split('/').pop() : undefined) || '图片',
          ...(mime ? { mimeType: mime } : {})
        })
      }
      for (const item of [...dashboardContentMedia(r.display_content), ...dashboardContentMedia(r.content)]) {
        pushUniqueMedia(media, item)
      }
      for (const item of extractStructuredMedia(r, meta)) {
        pushUniqueMedia(media, item)
      }
      if (!projected && text) {
        const legacyCompaction = splitLegacyCompactionContent(text)
        if (legacyCompaction) {
          out.push({
            id: legacyCompaction.remainder || media.length ? `${id}_compaction` : id,
            role: 'assistant',
            text: legacyCompaction.summary,
            createdAt,
            systemNotice: {
              kind: 'compaction',
              tone: 'neutral',
              presentation: 'pill',
              ...(legacyCompaction.summary ? { body: legacyCompaction.summary } : {}),
              ...(legacyCompaction.compactedMessages !== undefined
                ? { compactedMessages: legacyCompaction.compactedMessages }
                : {})
            }
          })
          if (!legacyCompaction.remainder && media.length === 0) {
            pendingTools = []
            pendingAnchor = undefined
            continue
          }
          text = legacyCompaction.remainder
        }
      }
      if (!text && media.length === 0) continue
      const answeredRelay = text.trim() ? relayAsk : undefined
      if (answeredRelay) relayAsk = undefined
      // Another bot answering inside this session arrives as an assistant row. The gateway only
      // records `author` for a non-default speaker, so its presence means "this is a relay, not the
      // session's own bot" — surface it so the chat can show it as a handoff instead of a reply.
      const author = extractStructuredBotAuthor(r, meta)
      // Guard against gateways that stamp the session's own bot on every row: only a row whose
      // owner marker (bot_id / profile) disagrees with the author counts as a foreign handoff.
      const ownerHint = [r['bot_id'], r['profile'], meta?.['profile']]
        .find(value => typeof value === 'string' && value.trim()) as string | undefined
      const relayAuthor = author && !(ownerHint &&
        (ownerHint === author.id || ownerHint === author.handle || ownerHint === author.name))
        ? author : undefined
      const systemNotice = !relayAuthor && !answeredRelay && media.length === 0
        ? classifyHermesTranscriptNotice({
            role: 'assistant',
            text,
            displayKind: displayKind || undefined,
            meta
          })
        : undefined
      const message: HermesTranscriptMessage = {
        id: `hermes_${String(r['id'] ?? i)}`,
        role: 'assistant',
        text,
        createdAt,
        ...(systemNotice ? { systemNotice } : {}),
        ...(relayAuthor ? { botAuthor: relayAuthor } : {}),
        ...(answeredRelay ? { botReplyTo: answeredRelay } : {}),
        ...(pendingTools.length ? { tools: pendingTools } : {}),
        ...(media.length ? { media } : {})
      }
      if (answeredRelay && relayAskText) {
        message.relayRound = { direction: 'received', other: answeredRelay.name, question: relayAskText,
          answer: text, at: createdAt }
        pendingSentRound = undefined
      } else if (pendingSentRound) {
        pendingSentRound.round.at = createdAt
        message.relayRound = { ...pendingSentRound.round }
        pendingSentRound.message = message
        sentRoundMessages.push(pendingSentRound)
        pendingSentRound = undefined
      }
      if (!relayAsk) relayAskText = ''
      out.push(message)
      pendingTools = []
      pendingAnchor = undefined
    }
  }

  flushActivity()
  return out
}

export function mapSessionRow(row: Record<string, unknown>): HermesSessionSummary {
  const structuredAuthor = extractStructuredBotAuthor(row, displayMetadata(row.display_metadata))
  const isLegacyPrompt = typeof row.preview === 'string' && !structuredAuthor && isHermesLegacySystemPrompt(row.preview)
  const cleanedPreview = typeof row.preview === 'string' && !isLegacyPrompt
    ? visibleHermesReplyText(stripHermesInterfaceNote(row.preview))
    : ''
  const formattedPreview = cleanedPreview ? formatHermesBotRelayPreview(cleanedPreview) : { text: '' }
  const rawPreviewText = visibleHermesReplyText(formattedPreview.text).trim()
  const botAuthor: HermesBotAuthor | undefined = structuredAuthor
    ? {
        ...structuredAuthor,
        ...(formattedPreview.botAuthor?.handle && !structuredAuthor.handle ? { handle: formattedPreview.botAuthor.handle } : {}),
        ...(formattedPreview.botAuthor?.connection && !structuredAuthor.connection ? { connection: formattedPreview.botAuthor.connection } : {})
      }
    : formattedPreview.botAuthor && formattedPreview.botAuthor.handle !== 'hermes'
      ? formattedPreview.botAuthor
      : undefined
  const previewText = !botAuthor ? (formatHermesSystemPreview(rawPreviewText) ?? rawPreviewText) : rawPreviewText
  const profile = typeof row['profile'] === 'string' && row['profile'].trim() ? row['profile'].trim() : undefined
  return {
    id: String(row['id'] ?? ''),
    title: typeof row['title'] === 'string' ? row['title'] : null,
    model: typeof row['model'] === 'string' ? row['model'] : null,
    source: typeof row['source'] === 'string' ? row['source'] : null,
    ...(profile ? { profile } : {}),
    startedAt: (row['started_at'] as string | number | null | undefined) ?? null,
    lastActive: (row['last_active'] as string | number | null | undefined) ?? null,
    preview: previewText || null,
    ...(botAuthor ? { botAuthor } : {}),
    messageCount: typeof row['message_count'] === 'number' ? row['message_count'] : undefined,
    toolCallCount: typeof row['tool_call_count'] === 'number' ? row['tool_call_count'] : undefined,
    // Compact search hits can omit either flag. Preserve explicit false.
    ...(row.pinned != null ? { pinned: Boolean(row.pinned) } : {}),
    ...(row.archived != null ? { archived: Boolean(row.archived) } : {})
  }
}
