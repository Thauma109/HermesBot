import { memo, useContext, type ReactNode } from 'react'
import { createInlineLinkScanner, mathSpan, removeHatchWidgets, type InlineLink } from '@shared/markdownSpans'
import {
  hermesAssistantFilePath,
  hermesGatewayChatFilePath,
  hermesGatewayImagePath,
  hermesMediaDirectiveSource,
  hermesStudyMarkdownPath,
  hermesWorkspaceMediaFilePath,
  isHermesHttpsImage,
  isHermesImageData
} from '@shared/hermesChatImages'
import { cn } from '@/lib/cn'
import { t } from '@/lib/i18n'
import { IntelligentUiBlock } from '@/components/iui/IntelligentUiBlock'
import { IntelligentUiHtmlFrame } from '@/components/iui/IntelligentUiHtmlFrame'
import {
  ChatFileDownload,
  ChatMarkdownImage,
  closesCodeFence,
  CodeBlock,
  codeFence,
  ExternalMediaFile,
  HermesImages,
  MathFormula,
  StudyMarkdownFile,
  type StudyReply
} from './markdownMedia'

const DANGEROUS_URL_SCHEME_RE =
  /^(?:javascript|vbscript|file):|^data:(?:text\/html|application\/xhtml\+xml|text\/javascript|application\/javascript|image\/svg\+xml|(?:text|application)\/xml)/i

export function isDangerousUrlScheme(raw: string): boolean {
  const compact = raw.replace(/[\u0000-\u0020]+/g, '')
  return DANGEROUS_URL_SCHEME_RE.test(compact)
}

const SAFE_FILE_EXT_RE =
  /\.(?:md|markdown|txt|json|jsonl|csv|tsv|html|htm|pdf|ipynb|docx|xlsx|xls|pptx|zip|xml|toml|yaml|yml|log|png|jpe?g|gif|webp|avif|bmp|svg|mp3|mp4|wav|ogg|oga|m4a|aac|flac|mov|m4v|webm|mkv|py|ts|tsx|js|jsx|mjs|cjs|sh|sql)$/i

const PURE_DOMAIN_HEAD_RE =
  /^(?:localhost|www\.[\w.-]+|[\w-]+\.(?:com|org|net|edu|gov|io|dev|app|ai|cn|co|me|tv|cc|info|biz))$/i

function isSafeFileReferenceTarget(input: string, allowQueryOrHash: boolean): boolean {
  const raw = input.replace(/^(?:\.\/)+(?=[^./])/, '')
  if (!raw || raw.length > 4096 || raw.trim() !== raw) return false
  if (isDangerousUrlScheme(raw)) return false
  if (/^https?:\/\//i.test(raw) || raw.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(raw)) return false
  if (/[\u0000-\u001f\u007f\\<>"'`*$]/.test(raw)) return false
  if (!allowQueryOrHash && /[?#]/.test(raw)) return false
  const clean = raw.split(/[?#]/, 1)[0]!
  if (!clean || clean.endsWith('/') || /[;=]/.test(clean)) return false
  const parts = clean.split('/').filter((part, index) => !(index === 0 && part === ''))
  if (!parts.length || parts.some(part => !part || part === '.' || part === '..')) return false
  if (!hermesGatewayChatFilePath(clean) && parts.some(part => part.startsWith('.'))) return false
  if (parts.length === 1 && /^www\./i.test(parts[0]!)) return false
  if (parts.length > 1 && PURE_DOMAIN_HEAD_RE.test(parts[0]!)) return false
  return clean.startsWith('workspace/') || SAFE_FILE_EXT_RE.test(clean)
}

function scanBareUrl(text: string, start: number): number {
  if (start > 0 && /[a-z0-9]/i.test(text[start - 1]!)) return start
  const schemeLen = text.startsWith('https://', start) ? 8 : text.startsWith('http://', start) ? 7 : 0
  if (!schemeLen) return start
  let pos = start + schemeLen
  let openParens = 0
  let openBrackets = 0
  while (pos < text.length) {
    const ch = text[pos]!
    if (/[\s<>。，、；：！？（）【】《》「」『』“”‘’]/.test(ch)) break
    if (ch === '(') {
      openParens++
    } else if (ch === ')') {
      if (openParens === 0) break
      openParens--
    } else if (ch === '[') {
      openBrackets++
    } else if (ch === ']') {
      if (openBrackets === 0) break
      openBrackets--
    }
    pos++
  }
  while (pos > start + schemeLen) {
    const tail = text[pos - 1]!
    if (/[.,;:!?'"…]/.test(tail)) {
      pos--
      continue
    }
    if (tail === '(' && openParens > 0) {
      openParens--
      pos--
      continue
    }
    if (tail === '[' && openBrackets > 0) {
      openBrackets--
      pos--
      continue
    }
    break
  }
  return pos > start + schemeLen ? pos : start
}

export function renderInline(
  text: string,
  keyPrefix: string,
  onFileLinkClick?: (path: string, label: string) => void,
  suppressWorkspaceImages?: boolean,
  onLinkClick?: (href: string, label: string) => boolean,
  renderHermesImages = false,
  preview = false,
  contrastBubble = false
): ReactNode[] {
  const nodes: ReactNode[] = []
  let scanLink: ReturnType<typeof createInlineLinkScanner> | undefined
  const candidates = /[*!$\\\[`~h]/g
  const afterUnmatchedBrackets = /[*$\\`~h]/g
  let nextNewline = -1
  let last = 0
  let i = 0

  let match: RegExpExecArray | null
  let tokenStart = candidates
  while ((match = tokenStart.exec(text))) {
    const start = match.index
    let end = start
    let backtickLen = 0
    let link: InlineLink | undefined
    if (match[0] === '$' || match[0] === '\\') {
      const math = mathSpan(text, start)
      if (math) {
        if (start > last) nodes.push(text.slice(last, start))
        nodes.push(preview ? math.body : <MathFormula key={keyPrefix + '-math-' + start} source={math.body} display={math.display}
          original={text.slice(start, math.end)} />)
        last = tokenStart.lastIndex = math.end
      }
      continue
    }
    switch (match[0]) {
      case '[':
      case '!': {
        if (match[0] === '!' && text[start + 1] !== '[') continue
        scanLink ??= createInlineLinkScanner(text)
        const candidate = scanLink(start)
        link = candidate ?? undefined
        if (link) end = link.end
        if (candidate === null) {
          tokenStart = afterUnmatchedBrackets
          tokenStart.lastIndex = start + 1
        }
        break
      }
      case '*': {
        const bold = text[start + 1] === '*'
        if (bold) {
          const delimiter = text[start + 2] === '*' ? '***' : '**'
          const content = start + delimiter.length
          const close = text.indexOf(delimiter, content)
          if (close > content) end = close + delimiter.length
          break
        }
        const content = start + 1
        if (nextNewline < content) {
          const index = text.indexOf('\n', content)
          nextNewline = index === -1 ? text.length : index
        }
        let scan = content
        while (scan < nextNewline) {
          const idx = text.indexOf('*', scan)
          if (idx === -1 || idx >= nextNewline) break
          let runLen = 1
          while (text[idx + runLen] === '*') runLen++
          if (runLen === 1) {
            if (idx > content) end = idx + 1
            break
          }
          if (runLen === 3 && idx > content) {
            end = idx + 3
            break
          }
          scan = idx + runLen
        }
        break
      }
      case '~': {
        if (text[start + 1] !== '~') continue
        const content = start + 2
        const close = text.indexOf('~~', content)
        if (close > content) end = close + 2
        break
      }
      case '`': {
        let openLen = 1
        while (text[start + openLen] === '`') openLen++
        let searchFrom = start + openLen
        while (searchFrom < text.length) {
          const idx = text.indexOf('`', searchFrom)
          if (idx === -1) break
          let runLen = 1
          while (text[idx + runLen] === '`') runLen++
          if (runLen === openLen) {
            end = idx + runLen
            backtickLen = openLen
            break
          }
          searchFrom = idx + runLen
        }
        if (end === start) {
          tokenStart.lastIndex = start + openLen
        }
        break
      }
      case 'h':
        end = scanBareUrl(text, start)
        break
    }
    if (end === start) continue
    const token = link ? '' : text.slice(start, end)
    const label = link ? text.slice(link.bracket + 1, link.closeLabel) : ''
    const href = link ? text.slice(link.closeLabel + 2, link.end - 1).trim().replace(/\\([()\\])/g, '$1') : ''
    if (start > last) {
      nodes.push(text.slice(last, start))
    }
    if (preview && link) {
      nodes.push(label || (link.image ? t('图片') : href))
    } else if (link?.image) {
      const alt = label
      const url = href
      if (isDangerousUrlScheme(url)) {
        nodes.push(text.slice(start, end))
      } else if (/^data:video\//i.test(url) || (/^https?:\/\//i.test(url) && /\.(mp4|m4v|webm|mov|mkv)(?:[?#].*)?$/i.test(url))) {
        nodes.push(
          <video
            key={`${keyPrefix}-vid-${i}`}
            controls
            playsInline
            preload="metadata"
            src={url}
            className="my-1.5 max-h-72 w-full max-w-md rounded-lg border border-line bg-black"
          />
        )
      } else if (/^data:audio\//i.test(url) || (/^https?:\/\//i.test(url) && /\.(mp3|m4a|aac|wav|ogg|oga|flac)(?:[?#].*)?$/i.test(url))) {
        nodes.push(
          <audio
            key={`${keyPrefix}-aud-${i}`}
            controls
            preload="metadata"
            src={url}
            className="my-1.5 w-full max-w-md"
          />
        )
      } else if (/^https?:\/\//i.test(url) || Boolean(isHermesImageData(url))) {
        nodes.push(<ChatMarkdownImage key={`${keyPrefix}-img-${i}`} source={url} alt={alt} resizable={renderHermesImages} />)
      } else if (renderHermesImages && hermesGatewayImagePath(url)) {
        nodes.push(<ChatMarkdownImage key={`${keyPrefix}-himg-${i}`} gatewayFile source={url} alt={alt} resizable={renderHermesImages} />)
      } else if (
        (/^\/?(?:fs\/raw\/)?workspace\//i.test(url) || /\.(png|jpe?g|gif|webp|avif|bmp|svg)(?:[?#].*)?$/i.test(url)) &&
        !url.startsWith('//') &&
        !/^[a-z][a-z0-9+.-]*:/i.test(url) &&
        !url.split('/').includes('..')
      ) {
        if (!suppressWorkspaceImages) {
          const cleanPath = url.split(/[?#]/, 1)[0]!.replace(/^\/?fs\/raw\//i, '')
          const imageLabel = alt || cleanPath.split('/').pop() || cleanPath
          if (onFileLinkClick) {
            nodes.push(
              <button
                key={`${keyPrefix}-wimg-${i}`}
                type="button"
                onClick={() => onFileLinkClick(cleanPath, imageLabel)}
                className="inline-flex items-center gap-1 rounded-md border border-line bg-surface/95 px-2 py-0.5 font-mono text-[12px] font-medium text-accent-600 transition-colors hover:bg-hover"
              >
                🖼️ {imageLabel}
              </button>
            )
          } else {
            nodes.push(imageLabel)
          }
        }
      } else {
        nodes.push(text.slice(start, end))
      }
    } else if (link) {
      if (isDangerousUrlScheme(href)) {
        nodes.push(label)
      } else if (/^https?:\/\//i.test(href)) {
        nodes.push(
          <a
            key={`${keyPrefix}-a-${i}`}
            href={href}
            target="_blank"
            rel="noreferrer"
            onClick={(e) => {
              if (onLinkClick?.(href, label)) {
                e.preventDefault()
              }
            }}
            className={contrastBubble
              ? 'font-medium text-inherit underline decoration-current/60 underline-offset-2 hover:decoration-current'
              : 'font-medium text-accent-600 underline decoration-accent-600/40 underline-offset-2 hover:decoration-accent-600'}
          >
            {label}
          </a>
        )
      } else if (onFileLinkClick && isSafeFileReferenceTarget(href, true)) {
        const cleanHref = href.split(/[?#]/, 1)[0]!
        nodes.push(
          <button
            key={`${keyPrefix}-f-${i}`}
            type="button"
            onClick={() => onFileLinkClick(cleanHref, label)}
            className="inline-flex items-center gap-1 rounded-md border border-line bg-surface/95 px-2 py-0.5 font-mono text-[12px] font-medium text-accent-600 transition-colors hover:bg-hover"
          >
            📄 {label}
          </button>
        )
      } else if (!onFileLinkClick && renderHermesImages && hermesStudyMarkdownPath(href)) {
        nodes.push(<StudyMarkdownFile key={`${keyPrefix}-lstudy-${i}`} path={href} />)
      } else if (onLinkClick && href && !/^[a-z][a-z0-9+.-]*:/i.test(href)) {
        nodes.push(
          <button
            key={`${keyPrefix}-act-${i}`}
            type="button"
            onClick={() => onLinkClick(href, label)}
            className={contrastBubble
              ? 'font-medium text-inherit underline decoration-current/60 underline-offset-2 hover:decoration-current'
              : 'font-medium text-accent-600 underline decoration-accent-600/40 underline-offset-2 hover:decoration-accent-600'}
          >
            {label}
          </button>
        )
      } else {
        nodes.push(label)
      }
    } else if (token.startsWith('**')) {
      nodes.push(
        <strong key={`${keyPrefix}-b-${i}`} className={preview ? 'font-normal' : 'font-semibold'}>
          {renderInline(token.slice(2, -2), `${keyPrefix}-b-${i}`, onFileLinkClick, suppressWorkspaceImages, onLinkClick, renderHermesImages, preview, contrastBubble)}
        </strong>
      )
    } else if (token.startsWith('~~')) {
      nodes.push(
        <del key={`${keyPrefix}-s-${i}`} className="opacity-65 line-through">
          {renderInline(token.slice(2, -2), `${keyPrefix}-s-${i}`, onFileLinkClick, suppressWorkspaceImages, onLinkClick, renderHermesImages, preview, contrastBubble)}
        </del>
      )
    } else if (backtickLen > 0) {
      let inner = token.slice(backtickLen, -backtickLen)
      if (backtickLen > 1 && inner.length >= 2 && inner.startsWith(' ') && inner.endsWith(' ') && inner.trim().length > 0) {
        inner = inner.slice(1, -1)
      }
      if (backtickLen === 1 && renderHermesImages && hermesStudyMarkdownPath(inner)) {
        nodes.push(<StudyMarkdownFile key={keyPrefix + '-study-' + i} path={inner} />)
      } else if (
        backtickLen === 1 &&
        onFileLinkClick &&
        !inner.startsWith('/root/study/') &&
        isSafeFileReferenceTarget(inner, false)
      ) {
        nodes.push(
          <button
            key={`${keyPrefix}-fc-${i}`}
            type="button"
            onClick={() => onFileLinkClick(inner, inner)}
            title={t('点击原生打开预览')}
            className="rounded bg-surface/95 px-1.5 py-0.5 font-mono text-[0.9em] text-accent-600 underline decoration-dotted underline-offset-2 hover:bg-hover"
          >
            {inner}
          </button>
        )
      } else {
        nodes.push(
          <code key={`${keyPrefix}-c-${i}`} className="rounded bg-[color-mix(in_srgb,currentColor_12%,transparent)] px-1 py-0.5 font-mono text-[0.9em]">
            {inner}
          </code>
        )
      }
    } else if (token.startsWith('*')) {
      nodes.push(
        <em key={`${keyPrefix}-i-${i}`} className="italic">
          {renderInline(token.slice(1, -1), `${keyPrefix}-i-${i}`, onFileLinkClick, suppressWorkspaceImages, onLinkClick, renderHermesImages, preview, contrastBubble)}
        </em>
      )
    } else if (!preview && /^https?:\/\//i.test(token)) {
      nodes.push(
        <a
          key={`${keyPrefix}-u-${i}`}
          href={token}
          target="_blank"
          rel="noreferrer"
          onClick={(e) => {
            if (onLinkClick?.(token, token)) {
              e.preventDefault()
            }
          }}
          className={contrastBubble
            ? 'break-all text-inherit underline decoration-current/60 underline-offset-2 hover:decoration-current'
            : 'break-all text-accent-600 underline decoration-accent-600/40 underline-offset-2 hover:decoration-accent-600'}
        >
          {token}
        </a>
      )
    } else {
      nodes.push(token)
    }
    last = end
    tokenStart.lastIndex = end
    i += 1
  }
  if (last < text.length) nodes.push(text.slice(last))
  return nodes
}

function isTableRow(line: string): boolean {
  const t = line.trim()
  return t.startsWith('|') && t.endsWith('|') && t.length > 2
}

function isTableDivider(line: string): boolean {
  const t = line.trim()
  return /^\|[\s:|-]+\|$/.test(t) && t.includes('-')
}

function splitTableCells(line: string): string[] {
  const cells: string[] = []
  let cell = ''
  let backslashes = 0
  for (const char of line.trim().slice(1, -1)) {
    if (char === '|' && backslashes % 2 === 0) {
      cells.push(cell.trim())
      cell = ''
    } else if (char === '|') {
      cell = cell.slice(0, -1) + '|'
    } else {
      cell += char
    }
    backslashes = char === '\\' ? backslashes + 1 : 0
  }
  cells.push(cell.trim())
  return cells
}

export function isIntelligentUiNativeLang(lang: string): boolean {
  const lower = lang.trim().toLowerCase()
  return lower === 'iui' || lower === 'intelligent-ui'
}

export function isIntelligentUiHtmlLang(lang: string): boolean {
  const lower = lang.trim().toLowerCase()
  return lower === 'iui-html' || lower === 'intelligent-ui-html'
}

const INTELLIGENT_UI_FENCE_RE = /^[ \t]*(?:`{3,}|~{3,})[ \t]*(?:iui(?:-html)?|intelligent-ui(?:-html)?)(?:[ \t]|$)/im

export function hasIntelligentUiFence(text: string): boolean {
  return Boolean(text && INTELLIGENT_UI_FENCE_RE.test(text))
}

type ParsedBlock =
  | { type: 'code'; key: string; signature: string; lang: string; code: string; closed: boolean }
  | { type: 'study-file'; key: string; signature: string; source: string; name: string; messageId: string }
  | { type: 'gateway-file'; key: string; signature: string; source: string; name: string }
  | { type: 'workspace-file'; key: string; signature: string; source: string; name: string }
  | { type: 'external-media'; key: string; signature: string; source: string; name: string }
  | { type: 'math'; key: string; signature: string; body: string; original: string }
  | { type: 'hr'; key: string; signature: string }
  | { type: 'heading'; key: string; index: number; signature: string; level: number; text: string }
  | { type: 'table'; key: string; index: number; signature: string; headers: string[]; rows: string[][] }
  | { type: 'quote'; key: string; index: number; signature: string; text: string }
  | { type: 'ul'; key: string; index: number; signature: string; items: string[] }
  | { type: 'ol'; key: string; index: number; signature: string; start: number; items: string[] }
  | { type: 'paragraph'; key: string; index: number; signature: string; text: string }

type ResolvedMediaDirective =
  | { type: 'study-file'; source: string; name: string; messageId: string }
  | { type: 'gateway-file'; source: string; name: string }
  | { type: 'workspace-file'; source: string; name: string }
  | { type: 'external-media'; source: string; name: string }

function resolveMediaDirective(
  rawLine: string,
  cleanLine: string,
  renderHermesImages: boolean,
  studyReply: StudyReply | undefined
): ResolvedMediaDirective | undefined {
  const studySource = studyReply ? hermesMediaDirectiveSource(rawLine) : undefined
  const assistantMedia = studySource && !hermesGatewayChatFilePath(studySource) ? hermesAssistantFilePath(studySource) : undefined
  if (studyReply && assistantMedia && studyReply.references.has(assistantMedia)) {
    return {
      type: 'study-file',
      source: assistantMedia,
      name: assistantMedia.split('/').at(-1)!,
      messageId: studyReply.messageId
    }
  }
  const source = renderHermesImages ? hermesMediaDirectiveSource(cleanLine) : undefined
  if (!source) return undefined
  const filePath = hermesGatewayChatFilePath(source)
  if (filePath) {
    return { type: 'gateway-file', source, name: filePath.split('/').at(-1)! }
  }
  const workspacePath = hermesWorkspaceMediaFilePath(source)
  if (workspacePath) {
    return { type: 'workspace-file', source: workspacePath, name: workspacePath.split('/').at(-1)! }
  }
  if (isHermesHttpsImage(source)) {
    const cleanName = (() => {
      try { return decodeURIComponent(new URL(source).pathname.split('/').filter(Boolean).pop() || source) }
      catch { return source }
    })()
    return { type: 'external-media', source, name: cleanName }
  }
  return undefined
}

function renderResolvedMediaDirective(resolved: ResolvedMediaDirective, key: string, inline = false): ReactNode {
  switch (resolved.type) {
    case 'study-file':
      return <ChatFileDownload key={key} source={resolved.source} name={resolved.name} messageId={resolved.messageId} inline={inline} />
    case 'gateway-file':
      return <ChatFileDownload key={key} source={resolved.source} name={resolved.name} inline={inline} />
    case 'workspace-file':
      return <ChatFileDownload key={key} source={resolved.source} name={resolved.name} inline={inline} />
    case 'external-media':
      return <ExternalMediaFile key={key} source={resolved.source} name={resolved.name} inline={inline} />
  }
}

const blockMathStart = /^(?:\$\$|\\\[)/

export interface MarkdownParseCache {
  prefixText: string
  prefixBlocks: ParsedBlock[]
  nextBlockIndex: number
  renderHermesImages: boolean
  studyReply: StudyReply | undefined
  lastText: string
  lastBlocks: ParsedBlock[]
}

function parseMarkdownBlocksFrom(
  text: string,
  renderHermesImages: boolean,
  studyReply: StudyReply | undefined,
  startBlock: number
): { blocks: ParsedBlock[]; safeLine: number; safeBlockCount: number; safeBlockIndex: number } {
  let activeFence: string | undefined
  const rawLines = (text.includes('\r') ? text.replace(/\r\n/g, '\n') : text).split('\n')
  const lines = rawLines.map(line => {
    if (activeFence) {
      if (closesCodeFence(line, activeFence)) activeFence = undefined
      return line
    }
    activeFence = codeFence(line)?.[1]
    return activeFence ? line : removeHatchWidgets(line)
  })
  const blocks: ParsedBlock[] = []
  let i = 0
  let block = startBlock
  let safeLine = 0
  let safeBlockCount = 0
  let safeBlockIndex = startBlock
  let hasUnclosedMath = false
  const markSafe = (nextLine: number) => {
    if (nextLine < lines.length && !hasUnclosedMath) {
      safeLine = nextLine
      safeBlockCount = blocks.length
      safeBlockIndex = block
    }
  }

  while (i < lines.length) {
    const line = lines[i] ?? ''

    // Fenced code block
    const fence = codeFence(line)
    if (fence) {
      const lang = fence[2]?.trim().split(/\s+/, 1)[0] || ''
      const codeLines: string[] = []
      i += 1
      while (i < lines.length && !closesCodeFence(lines[i] ?? '', fence[1]!)) {
        codeLines.push(lines[i] ?? '')
        i += 1
      }
      const closed = i < lines.length
      if (closed) i += 1
      const code = codeLines.join('\n')
      blocks.push({ type: 'code', key: `code-${block++}`, signature: `code:${lang}:${closed ? '1' : '0'}:${code}`, lang, code, closed })
      if (closed) markSafe(i)
      continue
    }

    const resolvedMedia = resolveMediaDirective(rawLines[i] ?? '', line, renderHermesImages, studyReply)
    if (resolvedMedia) {
      const mediaKey = resolvedMedia.type === 'workspace-file'
        ? `wfile-${block++}-${resolvedMedia.source}`
        : resolvedMedia.type === 'external-media'
          ? `efile-${block++}-${resolvedMedia.source}`
          : `file-${block++}-${resolvedMedia.source}`
      const signature = resolvedMedia.type === 'study-file'
        ? `sf:${resolvedMedia.source}:${resolvedMedia.messageId}`
        : resolvedMedia.type === 'gateway-file'
          ? `gf:${resolvedMedia.source}`
          : resolvedMedia.type === 'workspace-file'
            ? `wf:${resolvedMedia.source}`
            : `ef:${resolvedMedia.source}`
      blocks.push({ ...resolvedMedia, key: mediaKey, signature })
      i += 1
      markSafe(i)
      continue
    }

    // Standalone display math may contain Markdown-looking lines or blank lines.
    const trimmed = line.trimStart()
    if (blockMathStart.test(trimmed)) {
      const sourceLines = [trimmed]
      const limit = Math.min(lines.length, i + 100)
      const closing = trimmed.startsWith('$$') ? '$$' : '\\]'
      let end = i
      while (!sourceLines.at(-1)!.slice(end === i ? 2 : 0).includes(closing) &&
          end + 1 < limit && !codeFence(lines[end + 1] ?? '')) {
        sourceLines.push(lines[++end] ?? '')
      }
      const joined = sourceLines.join('\n')
      const math = mathSpan(joined, 0)
      if (math && !joined.slice(math.end).trim()) {
        blocks.push({ type: 'math', key: 'math-' + block++, signature: `math:${joined}`, body: math.body, original: joined })
        i = end + 1
        markSafe(i)
        continue
      }
      hasUnclosedMath = true
    }

    // Horizontal rule
    if (/^\s*(?:---|___|\*\*\*)\s*$/.test(line)) {
      blocks.push({ type: 'hr', key: `hr-${block++}`, signature: 'hr' })
      i += 1
      markSafe(i)
      continue
    }

    // Heading (# .. ######)
    const heading = /^(#{1,6})\s+(.+)$/.exec(line)
    if (heading) {
      const level = heading[1]!.length
      const headingText = heading[2]!
      const index = ++block
      blocks.push({ type: 'heading', key: `h-${index - 1}`, index, signature: `h:${level}:${headingText}`, level, text: headingText })
      i += 1
      markSafe(i)
      continue
    }

    // GFM Table
    if (isTableRow(line) && i + 1 < lines.length && isTableDivider(lines[i + 1] ?? '')) {
      const headers = splitTableCells(line)
      const rawRows = [line]
      i += 2
      const rows: string[][] = []
      while (i < lines.length && isTableRow(lines[i] ?? '')) {
        const rowLine = lines[i] ?? ''
        rawRows.push(rowLine)
        rows.push(splitTableCells(rowLine))
        i += 1
      }
      const index = ++block
      blocks.push({ type: 'table', key: `tbl-${index - 1}`, index, signature: `tbl:${rawRows.join('\n')}`, headers, rows })
      if (i + 1 < lines.length) markSafe(i)
      continue
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const qLines: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i] ?? '')) {
        qLines.push((lines[i] ?? '').replace(/^\s*>\s?/, ''))
        i += 1
      }
      const index = ++block
      const quoteText = qLines.join('\n')
      blocks.push({ type: 'quote', key: `q-${index - 1}`, index, signature: `q:${quoteText}`, text: quoteText })
      if (i + 1 < lines.length) markSafe(i)
      continue
    }

    // Unordered / Task list run
    if (/^\s*[-*•]\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*[-*•]\s+/.test(lines[i] ?? '')) {
        items.push((lines[i] ?? '').replace(/^\s*[-*•]\s+/, ''))
        i += 1
      }
      const index = ++block
      blocks.push({ type: 'ul', key: `ul-${index - 1}`, index, signature: `ul:${items.join('\n')}`, items })
      if (i + 1 < lines.length) markSafe(i)
      continue
    }

    // Ordered list run
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = []
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? '')) {
        items.push((lines[i] ?? '').replace(/^\s*\d+\.\s+/, ''))
        i += 1
      }
      const index = ++block
      const start = Number.parseInt(line, 10)
      blocks.push({ type: 'ol', key: `ol-${index - 1}`, index, signature: `ol:${start}:${items.join('\n')}`, start, items })
      if (i + 1 < lines.length) markSafe(i)
      continue
    }

    // Blank line
    if (!line.trim()) {
      i += 1
      markSafe(i)
      continue
    }

    // Paragraph: merge consecutive plain lines
    const para: string[] = [line]
    i += 1
    while (
      i < lines.length &&
      (lines[i] ?? '').trim() &&
      !/^(#{1,6})\s+/.test(lines[i] ?? '') &&
      !/^\s*[-*•]\s+/.test(lines[i] ?? '') &&
      !/^\s*\d+\.\s+/.test(lines[i] ?? '') &&
      !/^\s*>\s?/.test(lines[i] ?? '') &&
      !/^\s*(?:---|___|\*\*\*)\s*$/.test(lines[i] ?? '') &&
      !(renderHermesImages && hermesMediaDirectiveSource(lines[i] ?? '')) &&
      !isTableRow(lines[i] ?? '') &&
      !blockMathStart.test((lines[i] ?? '').trimStart()) &&
      !codeFence(lines[i] ?? '')
    ) {
      para.push(lines[i] ?? '')
      i += 1
    }
    const index = ++block
    const paraText = para.join('\n')
    blocks.push({ type: 'paragraph', key: `p-${index - 1}`, index, signature: `p:${paraText}`, text: paraText })
    if (i + 1 < lines.length) markSafe(i)
  }

  return { blocks, safeLine, safeBlockCount, safeBlockIndex }
}

function lineOffset(text: string, lineCount: number): number {
  let offset = 0
  for (let l = 0; l < lineCount; l++) {
    const nl = text.indexOf('\n', offset)
    if (nl === -1) return text.length
    offset = nl + 1
  }
  return offset
}

export function parseMarkdownBlocksCached(
  text: string,
  renderHermesImages: boolean,
  studyReply: StudyReply | undefined,
  cache?: MarkdownParseCache | null
): { blocks: ParsedBlock[]; cache: MarkdownParseCache } {
  const usable = cache && cache.renderHermesImages === renderHermesImages && cache.studyReply === studyReply
    ? cache : undefined
  if (usable && usable.lastText === text) {
    return { blocks: usable.lastBlocks, cache: usable }
  }
  if (usable && usable.prefixText.length > 0 && text.startsWith(usable.prefixText)) {
    const tail = text.slice(usable.prefixText.length)
    const parsed = parseMarkdownBlocksFrom(tail, renderHermesImages, studyReply, usable.nextBlockIndex)
    const blocks = usable.prefixBlocks.concat(parsed.blocks)
    let nextPrefixText = usable.prefixText
    let nextPrefixBlocks = usable.prefixBlocks
    let nextBlockIndex = usable.nextBlockIndex
    if (parsed.safeLine > 0) {
      const splitOffset = lineOffset(tail, parsed.safeLine)
      nextPrefixText = usable.prefixText + tail.slice(0, splitOffset)
      nextPrefixBlocks = blocks.slice(0, usable.prefixBlocks.length + parsed.safeBlockCount)
      nextBlockIndex = parsed.safeBlockIndex
    }
    return {
      blocks,
      cache: {
        prefixText: nextPrefixText,
        prefixBlocks: nextPrefixBlocks,
        nextBlockIndex,
        renderHermesImages,
        studyReply,
        lastText: text,
        lastBlocks: blocks
      }
    }
  }
  const parsed = parseMarkdownBlocksFrom(text, renderHermesImages, studyReply, 0)
  const splitOffset = parsed.safeLine > 0 ? lineOffset(text, parsed.safeLine) : 0
  return {
    blocks: parsed.blocks,
    cache: {
      prefixText: splitOffset > 0 ? text.slice(0, splitOffset) : '',
      prefixBlocks: splitOffset > 0 ? parsed.blocks.slice(0, parsed.safeBlockCount) : [],
      nextBlockIndex: splitOffset > 0 ? parsed.safeBlockIndex : 0,
      renderHermesImages,
      studyReply,
      lastText: text,
      lastBlocks: parsed.blocks
    }
  }
}

export function parseMarkdownBlocks(text: string, renderHermesImages: boolean, studyReply?: StudyReply): ParsedBlock[] {
  return parseMarkdownBlocksFrom(text, renderHermesImages, studyReply, 0).blocks
}

interface InlineRenderOptions {
  onFileLinkClick?: (path: string, label: string) => void
  suppressWorkspaceImages?: boolean
  onLinkClick?: (href: string, label: string) => boolean
  renderHermesImages: boolean
  contrastBubble: boolean
}

const MarkdownListItem = memo(function MarkdownListItem({
  rawItem,
  keyPrefix,
  taskAware,
  onFileLinkClick,
  suppressWorkspaceImages,
  onLinkClick,
  renderHermesImages,
  contrastBubble
}: InlineRenderOptions & { rawItem: string; keyPrefix: string; taskAware: boolean }) {
  const studyReply = useContext(HermesImages)?.studyReply
  const taskMatch = taskAware ? /^\[([ xX])\]\s+(.*)$/.exec(rawItem) : null
  if (taskMatch) {
    const checked = taskMatch[1]!.toLowerCase() === 'x'
    const taskResolved = renderHermesImages && /media:/i.test(taskMatch[2]!)
      ? resolveMediaDirective(taskMatch[2]!, taskMatch[2]!, renderHermesImages, studyReply)
      : undefined
    return (
      <li className="flex items-start gap-2 leading-[1.55] list-none -ml-4">
        <input
          type="checkbox"
          checked={checked}
          disabled
          aria-label={taskMatch[2]!.trim() || (checked ? t('已完成任务') : t('未完成任务'))}
          className="mt-1 size-3.5 shrink-0 rounded border-line accent-accent-600"
        />
        <span className={cn(checked && 'opacity-65 line-through')}>
          {taskResolved
            ? renderResolvedMediaDirective(taskResolved, `${keyPrefix}-media`, true)
            : renderInline(taskMatch[2]!, keyPrefix, onFileLinkClick, suppressWorkspaceImages, onLinkClick, renderHermesImages, false, contrastBubble)}
        </span>
      </li>
    )
  }
  const resolved = renderHermesImages && /media:/i.test(rawItem)
    ? resolveMediaDirective(rawItem, rawItem, renderHermesImages, studyReply)
    : undefined
  return (
    <li className="leading-[1.55]">
      {resolved
        ? renderResolvedMediaDirective(resolved, `${keyPrefix}-media`, true)
        : renderInline(rawItem, keyPrefix, onFileLinkClick, suppressWorkspaceImages, onLinkClick, renderHermesImages, false, contrastBubble)}
    </li>
  )
})

const MarkdownQuoteBlock = memo(function MarkdownQuoteBlock({
  text,
  blockIndex,
  onFileLinkClick,
  suppressWorkspaceImages,
  onLinkClick,
  renderHermesImages,
  contrastBubble
}: InlineRenderOptions & { text: string; blockIndex: number }) {
  const studyReply = useContext(HermesImages)?.studyReply
  const hasMedia = renderHermesImages && /media:/i.test(text)
  if (!hasMedia) {
    return (
      <blockquote className="my-1.5 border-l-[3px] border-[color-mix(in_srgb,currentColor_35%,transparent)] pl-3 opacity-85 italic">
        {renderInline(text, `q${blockIndex}`, onFileLinkClick, suppressWorkspaceImages, onLinkClick, renderHermesImages, false, contrastBubble)}
      </blockquote>
    )
  }
  const lines = text.split('\n')
  const segments: Array<{ kind: 'text'; text: string } | { kind: 'media'; resolved: ResolvedMediaDirective }> = []
  let textBuffer: string[] = []
  const flushText = () => {
    if (textBuffer.length) {
      segments.push({ kind: 'text', text: textBuffer.join('\n') })
      textBuffer = []
    }
  }
  for (const line of lines) {
    const resolved = resolveMediaDirective(line, line, renderHermesImages, studyReply)
    if (resolved) {
      flushText()
      segments.push({ kind: 'media', resolved })
    } else {
      textBuffer.push(line)
    }
  }
  flushText()
  return (
    <blockquote className="my-1.5 border-l-[3px] border-[color-mix(in_srgb,currentColor_35%,transparent)] pl-3 opacity-85 italic">
      {segments.map((segment, idx) => segment.kind === 'media'
        ? <span key={`qm-${blockIndex}-${idx}`} className="my-1 block not-italic">
            {renderResolvedMediaDirective(segment.resolved, `qm-${blockIndex}-${idx}`, true)}
          </span>
        : <span key={`qt-${blockIndex}-${idx}`} className="block whitespace-pre-wrap">
            {renderInline(segment.text, `q${blockIndex}-${idx}`, onFileLinkClick, suppressWorkspaceImages, onLinkClick, renderHermesImages, false, contrastBubble)}
          </span>
      )}
    </blockquote>
  )
})

const MarkdownTableRow = memo(function MarkdownTableRow({
  row,
  columnCount,
  blockIndex,
  rowIndex,
  onFileLinkClick,
  suppressWorkspaceImages,
  onLinkClick,
  renderHermesImages,
  contrastBubble
}: InlineRenderOptions & { row: string[]; columnCount: number; blockIndex: number; rowIndex: number }) {
  return (
    <tr className="hover:bg-hover/40">
      {Array.from({ length: columnCount }, (_, ci) => (
        <td key={ci} className="px-3 py-1.5 text-ink-secondary">
          {renderInline(row[ci] ?? '', `td-${blockIndex}-${rowIndex}-${ci}`, onFileLinkClick, suppressWorkspaceImages, onLinkClick, renderHermesImages, false, contrastBubble)}
        </td>
      ))}
    </tr>
  )
}, (prev, next) =>
  prev.columnCount === next.columnCount &&
  prev.blockIndex === next.blockIndex &&
  prev.rowIndex === next.rowIndex &&
  prev.onFileLinkClick === next.onFileLinkClick &&
  prev.suppressWorkspaceImages === next.suppressWorkspaceImages &&
  prev.onLinkClick === next.onLinkClick &&
  prev.renderHermesImages === next.renderHermesImages &&
  prev.contrastBubble === next.contrastBubble &&
  prev.row.length === next.row.length &&
  prev.row.every((cell, i) => cell === next.row[i])
)

interface BlockViewProps extends InlineRenderOptions {
  block: ParsedBlock
  intelligentUi?: boolean
  onSendPrompt?: (prompt: string) => void
}

export const MarkdownBlockView = memo(function MarkdownBlockView({
  block,
  onFileLinkClick,
  suppressWorkspaceImages,
  onLinkClick,
  renderHermesImages,
  contrastBubble,
  intelligentUi = false,
  onSendPrompt
}: BlockViewProps) {
  const inline = (s: string, key: string) =>
    renderInline(s, key, onFileLinkClick, suppressWorkspaceImages, onLinkClick, renderHermesImages, false, contrastBubble)

  switch (block.type) {
    case 'code':
      if (intelligentUi && isIntelligentUiNativeLang(block.lang)) {
        return <IntelligentUiBlock code={block.code} closed={block.closed} onSendPrompt={onSendPrompt} />
      }
      if (intelligentUi && isIntelligentUiHtmlLang(block.lang)) {
        return <IntelligentUiHtmlFrame code={block.code} closed={block.closed} onSendPrompt={onSendPrompt} />
      }
      return <CodeBlock lang={block.lang} code={block.code} />
    case 'study-file':
      return <ChatFileDownload source={block.source} name={block.name} messageId={block.messageId} />
    case 'gateway-file':
      return <ChatFileDownload source={block.source} name={block.name} />
    case 'workspace-file':
      return <ChatFileDownload source={block.source} name={block.name} />
    case 'external-media':
      return <ExternalMediaFile source={block.source} name={block.name} />
    case 'math':
      return <MathFormula source={block.body} display original={block.original} />
    case 'hr':
      return <hr className="my-2.5 border-t border-[color-mix(in_srgb,currentColor_22%,transparent)]" />
    case 'heading': {
      const cls =
        block.level === 1
          ? 'md-heading text-[16px] leading-6 font-semibold'
          : block.level === 2
            ? 'md-heading text-[15px] leading-5 font-semibold'
            : block.level === 3
              ? 'md-heading text-[14.5px] leading-5 font-semibold'
              : 'md-heading text-[13.5px] font-semibold'
      const Tag = `h${Math.min(6, Math.max(1, block.level))}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      return <Tag className={cls}>{inline(block.text, `h${block.index}`)}</Tag>
    }
    case 'table':
      return (
        <div className="my-2 max-w-full overflow-x-auto overscroll-x-contain rounded-xl border-[0.5px] border-ink/10 bg-surface">
          <table className="w-full border-collapse text-left text-[12.5px]">
            <thead className="sticky top-0 z-10 bg-surface">
              <tr className="border-b-[0.5px] border-ink/10 bg-sunken/50">
                {block.headers.map((h, hi) => (
                  <th key={hi} className="px-3 py-1.5 font-semibold text-ink">
                    {inline(h, `th-${block.index}-${hi}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {block.rows.map((r, ri) => (
                <MarkdownTableRow
                  key={ri}
                  row={r}
                  columnCount={block.headers.length}
                  blockIndex={block.index}
                  rowIndex={ri}
                  onFileLinkClick={onFileLinkClick}
                  suppressWorkspaceImages={suppressWorkspaceImages}
                  onLinkClick={onLinkClick}
                  renderHermesImages={renderHermesImages}
                  contrastBubble={contrastBubble}
                />
              ))}
            </tbody>
          </table>
        </div>
      )
    case 'quote':
      return (
        <MarkdownQuoteBlock
          text={block.text}
          blockIndex={block.index}
          onFileLinkClick={onFileLinkClick}
          suppressWorkspaceImages={suppressWorkspaceImages}
          onLinkClick={onLinkClick}
          renderHermesImages={renderHermesImages}
          contrastBubble={contrastBubble}
        />
      )
    case 'ul':
      return (
        <ul className="my-1.5 list-disc space-y-1 pl-5">
          {block.items.map((rawItem, idx) => (
            <MarkdownListItem
              key={`li-${block.index - 1}-${idx}`}
              rawItem={rawItem}
              keyPrefix={`li${block.index}-${idx}`}
              taskAware
              onFileLinkClick={onFileLinkClick}
              suppressWorkspaceImages={suppressWorkspaceImages}
              onLinkClick={onLinkClick}
              renderHermesImages={renderHermesImages}
              contrastBubble={contrastBubble}
            />
          ))}
        </ul>
      )
    case 'ol':
      return (
        <ol start={block.start} className="my-1.5 list-decimal space-y-1 pl-5">
          {block.items.map((itemText, idx) => (
            <MarkdownListItem
              key={`oli-${block.index - 1}-${idx}`}
              rawItem={itemText}
              keyPrefix={`oli${block.index}-${idx}`}
              taskAware={false}
              onFileLinkClick={onFileLinkClick}
              suppressWorkspaceImages={suppressWorkspaceImages}
              onLinkClick={onLinkClick}
              renderHermesImages={renderHermesImages}
              contrastBubble={contrastBubble}
            />
          ))}
        </ol>
      )
    case 'paragraph':
      return (
        <p className="my-1 whitespace-pre-wrap leading-[1.6] first:mt-0 last:mb-0">
          {inline(block.text, `p${block.index}`)}
        </p>
      )
  }
}, (prev, next) =>
  prev.block.signature === next.block.signature &&
  prev.block.key === next.block.key &&
  prev.onFileLinkClick === next.onFileLinkClick &&
  prev.suppressWorkspaceImages === next.suppressWorkspaceImages &&
  prev.onLinkClick === next.onLinkClick &&
  prev.renderHermesImages === next.renderHermesImages &&
  prev.contrastBubble === next.contrastBubble &&
  prev.intelligentUi === next.intelligentUi &&
  prev.onSendPrompt === next.onSendPrompt
)
