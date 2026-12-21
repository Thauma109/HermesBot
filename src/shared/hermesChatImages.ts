import { createInlineLinkScanner, mathSpan, removeHatchWidgets } from './markdownSpans'

const rasterPath = /\.(?:png|jpe?g|webp|gif|avif|bmp)$/i
const rasterData = /^data:image\/(?:png|jpeg|webp|gif|avif|bmp);base64,[A-Za-z0-9+/]+={0,2}$/i

const UNSAFE_RAW_PERCENT_RE = /%(?:00|25|2f|5c|2e)/i
const UNSAFE_PATH_CHARS_RE = /[\u0000-\u001f\u007f\\\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069?#]/
const PERCENT_HEX_SEQUENCE_RE = /(?:%[0-9a-f]{2})+/gi
const ANY_PERCENT_HEX_RE = /%[0-9a-f]{2}/i
const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i
const SYSTEM_SENSITIVE_ROOT_RE = /^\/(?:etc|var|proc|sys|dev|private\/etc|private\/var|system|library)(?:\/|$)/i

const GATEWAY_SAFE_DIRS = [
  'attachments',
  'uploads',
  'cache\\/scratch',
  'document_cache',
  'image_cache',
  'audio_cache',
  'video_cache',
  'media',
  'downloads',
  'messaging',
  'telegram',
  'feishu',
  'discord',
  'slack',
  'whatsapp',
  'signal',
  'matrix',
  'dingtalk',
  'wecom'
].join('|')

const GATEWAY_SCOPED_FILE_RE = new RegExp(
  `^(?:(?:\\/[^/]+)*\\/)?\\.hermes(?:\\/profiles\\/([a-zA-Z0-9_-]+))?\\/(?:${GATEWAY_SAFE_DIRS})\\/(.+)$`
)
const GATEWAY_RELATIVE_FILE_RE =
  /^(?:uploads|attachments|document_cache|image_cache|audio_cache|video_cache|media|downloads)\/(.+)$/

const MIME_BY_EXTENSION: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  bmp: 'image/bmp',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  avi: 'video/x-msvideo',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  ipynb: 'application/x-ipynb+json',
  md: 'text/markdown',
  markdown: 'text/markdown',
  html: 'text/html',
  htm: 'text/html',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  json: 'application/json',
  jsonl: 'application/json',
  xml: 'application/xml',
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
  tar: 'application/x-tar',
  gz: 'application/gzip',
  yaml: 'application/yaml',
  yml: 'application/yaml',
  js: 'text/javascript',
  mjs: 'text/javascript',
  cjs: 'text/javascript',
  css: 'text/css',
  txt: 'text/plain',
  log: 'text/plain',
  py: 'text/plain',
  ts: 'text/plain',
  tsx: 'text/plain',
  jsx: 'text/plain',
  sh: 'text/plain',
  bash: 'text/plain',
  zsh: 'text/plain',
  toml: 'text/plain',
  sql: 'text/plain',
  scss: 'text/plain',
  less: 'text/plain',
  ini: 'text/plain',
  conf: 'text/plain',
  cfg: 'text/plain',
  env: 'text/plain',
  go: 'text/plain',
  rs: 'text/plain',
  java: 'text/plain',
  kt: 'text/plain',
  swift: 'text/plain',
  c: 'text/plain',
  cc: 'text/plain',
  cpp: 'text/plain',
  h: 'text/plain',
  hpp: 'text/plain',
  rb: 'text/plain',
  php: 'text/plain',
  r: 'text/plain',
  lua: 'text/plain',
  pl: 'text/plain',
  vue: 'text/plain',
  svelte: 'text/plain',
  astro: 'text/plain'
}

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'bmp', 'svg'])

function extractFileExtension(pathOrName: string): string {
  const clean = pathOrName.trim().split(/[?#]/, 1)[0] ?? ''
  const base = clean.split('/').at(-1) ?? ''
  const dot = base.lastIndexOf('.')
  if (dot <= 0 || dot === base.length - 1) return ''
  return base.slice(dot + 1).toLowerCase()
}

export function inferHermesFileMime(pathOrName: string): string | undefined {
  const ext = extractFileExtension(pathOrName)
  return ext && Object.hasOwn(MIME_BY_EXTENSION, ext) ? MIME_BY_EXTENSION[ext] : undefined
}

export function isHermesImageExtension(pathOrName: string): boolean {
  const ext = extractFileExtension(pathOrName)
  return Boolean(ext && IMAGE_EXTENSIONS.has(ext))
}

/** Single-pass URI component decode preserving literal `%` (e.g. `100%完成.pdf`) while blocking traversal/double-encoding. */
export function decodeSafeGatewayUriComponent(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > 4096) return undefined
  if (UNSAFE_RAW_PERCENT_RE.test(raw) || UNSAFE_PATH_CHARS_RE.test(raw)) return undefined
  let decoded: string
  try {
    decoded = raw.replace(PERCENT_HEX_SEQUENCE_RE, (seq) => decodeURIComponent(seq))
  } catch {
    return undefined
  }
  if (
    ANY_PERCENT_HEX_RE.test(decoded) ||
    UNSAFE_PATH_CHARS_RE.test(decoded) ||
    decoded.includes('//') ||
    URI_SCHEME_RE.test(decoded)
  ) {
    return undefined
  }
  if (decoded.split('/').some((part) => part === '.' || part === '..')) {
    return undefined
  }
  return decoded
}

export function isHermesImageData(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 12 * 1024 * 1024 && rasterData.test(value)
}

export function hermesGatewayImagePath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw || raw.length > 4096 || UNSAFE_PATH_CHARS_RE.test(raw)) return
  let source = raw
  if (/^file:\/\/\//i.test(raw)) {
    try {
      const parsed = new URL(raw)
      if (parsed.username || parsed.password || parsed.host || parsed.search || parsed.hash) return
      // Validate raw pathname after `file://` rather than URL-normalized pathname so `..` / `.` segments are rejected.
      source = raw.slice('file://'.length)
    } catch {
      return
    }
  }
  const path = decodeSafeGatewayUriComponent(source)
  if (!path || !rasterPath.test(path)) return
  if (SYSTEM_SENSITIVE_ROOT_RE.test(path)) return
  const normalized = path.startsWith('~/') ? path.slice(2) : path
  const parts = (normalized.startsWith('/') ? normalized.slice(1) : normalized).split('/')
  if (
    !parts.length ||
    parts.some((part, index) => {
      if (!part || part.trim() !== part) return true
      if (!part.startsWith('.')) return false
      return part !== '.hermes' || parts.indexOf('.hermes') !== index || index === parts.length - 1
    })
  ) {
    return
  }
  return path
}

export function hermesGatewayChatFilePath(
  raw: unknown,
  profile?: string,
  options?: { allowCrossProfile?: boolean }
): string | undefined {
  const path = decodeSafeGatewayUriComponent(raw)
  if (!path) return
  const normalized = path.startsWith('~/') ? path.slice(2) : path
  const scoped = GATEWAY_SCOPED_FILE_RE.exec(normalized)
  const suffix = scoped?.[2] ?? GATEWAY_RELATIVE_FILE_RE.exec(path)?.[1]
  if (!suffix || path.split('/').some(part => part === '..' || part === '.') ||
      suffix.split('/').some(part => !part || part.startsWith('.'))) return
  if (scoped && profile && !options?.allowCrossProfile && (scoped[1] ?? 'default') !== profile) return
  return path
}

export function isHermesHttpsImage(value: string): boolean {
  if (!/^https:\/\//i.test(value) || /[\u0000-\u0020\u007f]/.test(value)) return false
  try {
    const url = new URL(value)
    return !url.username && !url.password
  } catch {
    return false
  }
}

export function hermesMediaDirectiveSource(line: string) {
  if (/^(?: {4}|\t)/.test(line)) return
  const candidate = /^\s*MEDIA:\s*(.+?)\s*$/i.exec(line)?.[1]
  return candidate?.replace(/^<([^>]+)>$|^"([^"]+)"$|^'([^']+)'$/, '$1$2$3')
}

const studyRoot = '/root/study/'
const studyPathPart = /^[\p{L}\p{M}\p{N}\p{Pd} _().,，、·（）｜|:=@+]+$/u

function isStudyPathPart(part: string) {
  return !part.startsWith('.') && part !== '.' && part !== '..' && part.trim() === part && studyPathPart.test(part)
}

// A study path is only a candidate. Downloading it also requires the same assistant reply and session.
export function hermesStudyMarkdownPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 4096 || !raw.startsWith(studyRoot) || !/\.md$/iu.test(raw)) return
  const [subject, ...parts] = raw.slice(studyRoot.length).split('/')
  if (!subject || !/^[a-z0-9_-]+$/i.test(subject) || !parts.length) return
  if (!parts.every(isStudyPathPart)) return
  return raw
}

export function hermesStudyZipPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 4096 || !raw.startsWith(studyRoot) || !/\.zip$/i.test(raw)) return
  if (!raw.slice(studyRoot.length).split('/').every(isStudyPathPart)) return
  return raw
}

export function hermesAssistantMediaFilePath(raw: unknown): string | undefined {
  const path = decodeSafeGatewayUriComponent(raw)
  if (!path || !path.startsWith('/') || path.endsWith('/')) return
  if (SYSTEM_SENSITIVE_ROOT_RE.test(path)) return
  if (hermesGatewayImagePath(path)) return
  const parts = path.slice(1).split('/')
  if (!parts.length || parts.some(part => !part || part === '.' || part === '..' || part.startsWith('.') || part.trim() !== part)) return
  return path
}

export function hermesAssistantFilePath(raw: unknown): string | undefined {
  return hermesStudyMarkdownPath(raw) ?? hermesStudyZipPath(raw) ?? hermesAssistantMediaFilePath(raw) ?? hermesWorkspaceMediaFilePath(raw)
}

export function hermesWorkspaceMediaFilePath(raw: unknown): string | undefined {
  const path = decodeSafeGatewayUriComponent(raw)
  if (!path || !path.startsWith('workspace/') || path.endsWith('/')) return
  if (hermesGatewayImagePath(path)) return
  const parts = path.split('/')
  if (parts.length < 2 || parts.some(part => !part || part === '.' || part === '..' || part.startsWith('.') || part.trim() !== part)) return
  return path
}

function findInlineCodeSpanEnd(text: string, openIndex: number): { closeStart: number; closeEnd: number; len: number } | undefined {
  if (text[openIndex - 1] === '\\') return undefined
  let openEnd = openIndex
  while (text[openEnd] === '`') openEnd++
  const len = openEnd - openIndex
  let cursor = openEnd
  while (cursor < text.length) {
    const idx = text.indexOf('`', cursor)
    if (idx === -1) return undefined
    let runEnd = idx
    while (text[runEnd] === '`') runEnd++
    if (runEnd - idx === len) {
      if (text.slice(openEnd, idx).includes('\n\n')) return undefined
      return { closeStart: idx, closeEnd: runEnd, len }
    }
    cursor = runEnd
  }
  return undefined
}

function assistantReferencePath(source: unknown, profile?: string, image = false) {
  const scoped = profile && hermesGatewayChatFilePath(source, profile)
  if (scoped && (!image || hermesGatewayImagePath(scoped))) return scoped
  if (profile) {
    const candidate = hermesGatewayImagePath(source)
    if (candidate && !hermesGatewayChatFilePath(candidate, profile, { allowCrossProfile: true })) {
      return candidate
    }
  }
  return image ? undefined : hermesAssistantFilePath(source)
}

function extractSafeLinkFilePath(rawHref: string, profile?: string, image = false): string | undefined {
  if (!rawHref || /[\r\n\0]/.test(rawHref)) return undefined
  const trimmed = rawHref.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('<')) {
    const close = trimmed.indexOf('>')
    if (close <= 1) return undefined
    return assistantReferencePath(trimmed.slice(1, close).trim(), profile, image)
  }
  const withoutTitle = trimmed.replace(/\s+(?:"[^"]*"|'[^']*')\s*$/, '').trim()
  return assistantReferencePath(withoutTitle, profile, image)
    ?? (withoutTitle !== trimmed ? assistantReferencePath(trimmed, profile, image) : undefined)
}

export function hermesStudyFileReferences(text: string, profile?: string): string[] {
  const paths = new Set<string>()
  if (!text.includes('/')) return []
  let fence = ''
  const lines = text.split(/\r\n?|\n/).map(line => {
    const trimmed = line.replace(/^\s*(?:>\s*)*/, '')
    const marker = /^(\x60{3,}|~{3,})(.*)$/.exec(trimmed)
    if (marker) {
      if (!fence) fence = marker[1]!
      else if (marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = ''
      return ''
    }
    if (fence || /^(?: {4}|\t)/.test(line)) return ''
    return removeHatchWidgets(line, '\0').replace(/\[\[hatch_widget:[^\n]*?\]\]/g, '\0')
  })
  const visible = lines.join('\n')
  const scanLink = createInlineLinkScanner(visible)
  const markup = /[!`\[$\\]/g
  let cursor = 0
  const pieces: string[] = []
  for (let mark = markup.exec(visible); mark; mark = markup.exec(visible)) {
    if (mark[0] === '`') {
      const codeSpan = findInlineCodeSpanEnd(visible, mark.index)
      if (!codeSpan) continue
      if (codeSpan.len === 1) {
        const inner = visible.slice(mark.index + 1, codeSpan.closeStart)
        const studyPath = hermesStudyMarkdownPath(inner) ?? hermesWorkspaceMediaFilePath(inner)
        if (studyPath) paths.add(studyPath)
      }
      pieces.push(visible.slice(cursor, mark.index), visible.slice(mark.index, codeSpan.closeEnd).replace(/[^\n]+/g, '\0'))
      cursor = markup.lastIndex = codeSpan.closeEnd
      continue
    }
    const span = mark[0] === '!' || mark[0] === '[' ? scanLink(mark.index) : mathSpan(visible, mark.index)
    if (!span) continue
    if ('image' in span && (!span.image || profile)) {
      const linkPath = extractSafeLinkFilePath(visible.slice(span.closeLabel + 2, span.end - 1), profile, span.image)
      if (linkPath) paths.add(linkPath)
    }
    // Destinations, widgets, and formula input are not file references displayed by the renderer.
    // Preserve line boundaries, without concatenating fragments into a newly invented path.
    pieces.push(visible.slice(cursor, mark.index), visible.slice(mark.index, span.end).replace(/[^\n]+/g, '\0'))
    cursor = markup.lastIndex = span.end
  }
  pieces.push(visible.slice(cursor))
  for (const line of pieces.join('').split('\n')) {
    const directive = hermesMediaDirectiveSource(line.replace(/^ {0,3}(?:(?:> *)+|(?:[-*•]|\d+\.) +)/, ''))
    const mediaFile = assistantReferencePath(directive, profile)
    if (mediaFile) paths.add(mediaFile)
  }
  return [...paths]
}

export function hasHermesStudyFileReference(text: string, path: string, profile?: string): boolean {
  return hermesStudyFileReferences(text, profile).includes(path)
}
