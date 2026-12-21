import { isPaneDocumentTarget, nestedDocumentTarget } from './nestedDocumentTarget'
import { base64ToBytes, decodeAttachmentText } from './chatImageFiles'
import { downloadBlob } from '@/lib/blobDownload'
import { useBase64BlobUrl } from '@/hooks/useBase64BlobUrl'
import { useClipboardFeedback } from '@/hooks/useClipboardFeedback'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type DragEvent as ReactDragEvent, type ReactNode } from 'react'
import { Check, Copy, Download, FileCode, FileText, Maximize2, Minimize2, RefreshCw, X, ZoomIn, ZoomOut } from 'lucide-react'
import { Dialog } from '@/components/ui/Dialog'
import { Button } from '@/components/ui/Button'
import { MarkdownText } from './MarkdownText'
import { cn } from '@/lib/cn'
import { formatBytes } from '@/lib/format'
import { t } from '@/lib/i18n'
import {
  hermesAssistantFilePath,
  hermesGatewayChatFilePath
} from '@shared/hermesChatImages'
import { useChatDownloads } from './chatDownloads'
import type { HermesWorkspaceMode, HermesWorkspaceTextFile } from '@shared/ipc'
import { gatewayRpc, useSafeHermesLoginVersion } from '@/components/hermes/hermesGatewayData'
import {
  downloadHermesChatFile,
  downloadHermesWorkspaceFile,
  readHermesChatFile,
  readHermesWorkspaceBinaryFile
} from '@/services/hermesChatFile'

/**
 * Best-effort preview bridge: a drag whose first hit is inside a preview
 * <iframe>'s child document never reaches the parent window — the HTML
 * preview is sandbox="" srcDoc (opaque origin) and the PDF preview runs in
 * the browser's viewer plugin, so neither child document is reachable
 * from here; that first-inside-child case is a known unsupported path
 * (Electron has no native external-drag boundary events for webContents).
 * Chromium forwards drag events into a same-process child frame, so the
 * parent document may not even dispatch dragenter/dragover to the iframe
 * *element*; when it does, forward it as a signal for the composer's
 * chat-column drop overlay, whose pointer-events-auto layer then takes
 * over the hit area inside that column. While a file drag is active the
 * composer also sets inline pointer-events:none on preview iframes
 * (data-file-drop-preview-iframe) — including any mounted mid-drag,
 * caught by its MutationObserver on <body> — so a drop released over an
 * outside-column preview lands in the parent document instead of the
 * child document; the original inline value is restored when the drag
 * ends. Silent for non-file drags; no intercept otherwise.
 */
function notifyPreviewFileDrag(event: ReactDragEvent<HTMLIFrameElement>) {
  if (!event.dataTransfer.types.includes('Files')) return
  window.dispatchEvent(new CustomEvent('hermes-bot:preview-file-drag', { detail: { source: event.currentTarget } }))
}

export interface NativeDocumentTarget {
  accountId: string
  title: string
  /** Optional inline markdown/text already available in the message/widget. */
  markdown?: string
  /** Optional raw HTML already available. */
  html?: string
  /** Optional inline base64 bytes already available (e.g. local attachments). */
  dataBase64?: string
  /** Optional byte size metadata. */
  size?: number
  /** Optional VM workspace path (`workspace/...`) or remote URL/fileId to load. */
  path?: string
  mimeType?: string
  platformId?: string
  agentId?: string
  sessionId?: string
  replyId?: string
  presentation?: 'modal' | 'pane'
  workspaceMode?: HermesWorkspaceMode
  hermesImages?: ComponentProps<typeof MarkdownText>['hermesImages']
}

function documentTargetKey(target: NativeDocumentTarget, loginVersion = 0): string {
  return JSON.stringify([
    target.platformId, target.accountId, loginVersion, target.agentId, target.sessionId, target.replyId, target.workspaceMode,
    target.path, target.title, target.mimeType, target.markdown, target.html, target.size,
    target.dataBase64 ? `${target.dataBase64.length}:${target.dataBase64.slice(0, 32)}` : undefined
  ])
}

function isTextMime(mime: string): boolean {
  return mime.startsWith('text/') ||
    mime === 'image/svg+xml' ||
    /^application\/(?:[^/]+\+)?(?:json|xml|markdown|javascript|x-javascript|x-sh|x-yaml|yaml|toml|sql)$/.test(mime)
}

function isBinaryPreviewMime(mime: string): boolean {
  const base = mime.split(';')[0]!.trim().toLowerCase()
  if (!base) return false
  if (base.startsWith('image/') || base.startsWith('audio/') || base.startsWith('video/')) return true
  if (base === 'application/pdf' || base === 'application/octet-stream') return true
  if (base === 'application/zip' || base === 'application/x-zip-compressed' || base === 'application/x-tar' || base === 'application/gzip') return true
  return /(?:wordprocessingml|msword|spreadsheetml|ms-excel|presentationml|ms-powerpoint)/.test(base)
}

export function inferMimeFromName(pathOrTitle: string, rawMime: string): string {
  const base = rawMime.split(';')[0]!.trim().toLowerCase()
  const clean = pathOrTitle.split(/[?#]/, 1)[0]!.toLowerCase()
  // OS file associations can label delimited text as an Excel workbook.
  const excelDelimited = base === 'application/vnd.ms-excel' && /\.[ct]sv$/.test(clean)
  if (base && base !== 'application/octet-stream' && base !== 'text/plain' && !excelDelimited) return rawMime
  if (clean.endsWith('.ipynb')) return 'application/x-ipynb+json'
  if (clean.endsWith('.md') || clean.endsWith('.markdown')) return 'text/markdown'
  if (clean.endsWith('.json') || clean.endsWith('.jsonl')) return 'application/json'
  if (clean.endsWith('.csv')) return 'text/csv'
  if (clean.endsWith('.tsv')) return 'text/tab-separated-values'
  if (clean.endsWith('.html') || clean.endsWith('.htm')) return 'text/html'
  if (clean.endsWith('.pdf')) return 'application/pdf'
  if (clean.endsWith('.xml')) return 'application/xml'
  if (clean.endsWith('.svg')) return 'image/svg+xml'
  if (clean.endsWith('.png')) return 'image/png'
  if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg'
  if (clean.endsWith('.gif')) return 'image/gif'
  if (clean.endsWith('.webp')) return 'image/webp'
  if (clean.endsWith('.avif')) return 'image/avif'
  if (clean.endsWith('.bmp')) return 'image/bmp'
  if (clean.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  if (clean.endsWith('.xlsx')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  if (clean.endsWith('.xls')) return 'application/vnd.ms-excel'
  if (clean.endsWith('.pptx')) return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  if (clean.endsWith('.zip')) return 'application/zip'
  if (clean.endsWith('.mp4') || clean.endsWith('.m4v')) return 'video/mp4'
  if (clean.endsWith('.webm')) return 'video/webm'
  if (clean.endsWith('.mov')) return 'video/quicktime'
  if (clean.endsWith('.mkv')) return 'video/x-matroska'
  if (clean.endsWith('.avi')) return 'video/x-msvideo'
  if (clean.endsWith('.mp3')) return 'audio/mpeg'
  if (clean.endsWith('.wav')) return 'audio/wav'
  if (clean.endsWith('.m4a') || clean.endsWith('.aac')) return 'audio/mp4'
  if (clean.endsWith('.ogg') || clean.endsWith('.oga')) return 'audio/ogg'
  if (clean.endsWith('.flac')) return 'audio/flac'
  if (/\.(?:py|ts|tsx|js|jsx|mjs|cjs|sh|bash|zsh|yaml|yml|toml|sql|log|txt|css|scss|ini|conf|cfg)$/i.test(clean)) {
    return base === 'text/plain' ? rawMime : 'text/plain'
  }
  return rawMime
}

function isHermesDocumentScope(target: NativeDocumentTarget): boolean {
  return (target.platformId === 'hermes' || !target.platformId) && (
    Boolean(target.workspaceMode) ||
    Boolean(target.sessionId && !target.sessionId.startsWith('draft_'))
  )
}

function resolveHermesDownloadSource(target: NativeDocumentTarget): string | undefined {
  const rawPath = target.workspaceMode ? target.path : target.path?.trim()
  if (target.workspaceMode || !rawPath || !target.sessionId || target.sessionId.startsWith('draft_') || !isHermesDocumentScope(target)) return undefined
  if (hermesGatewayChatFilePath(rawPath)) return rawPath
  if (target.replyId && hermesAssistantFilePath(rawPath)) return rawPath
  return undefined
}

function resolveHermesWorkspaceDownloadPath(target: NativeDocumentTarget): string | undefined {
  const rawPath = target.workspaceMode ? target.path : target.path?.trim()
  if (!target.workspaceMode || !rawPath || !isHermesDocumentScope(target)) return undefined
  if (/^https?:\/\//i.test(rawPath) || /^[a-z][a-z0-9+.-]*:/i.test(rawPath) || rawPath.startsWith('//')) return undefined
  return rawPath
}

function useTargetDownload(target: NativeDocumentTarget, viewer: DocumentViewerState) {
  const downloads = useChatDownloads()
  const hermesSource = resolveHermesDownloadSource(target)
  const workspacePath = resolveHermesWorkspaceDownloadPath(target)
  const downloadKey = hermesSource ?? workspacePath
  const hermesStatus = downloadKey ? downloads.files.get(downloadKey) : undefined
  const busy = downloadKey ? Boolean(hermesStatus?.busy) : !viewer.ready
  const trigger = () => {
    if (hermesSource && target.sessionId) {
      return void downloads.download(hermesSource, () =>
        downloadHermesChatFile(
          target.accountId,
          target.sessionId!,
          hermesSource,
          target.replyId
        ))
    }
    if (workspacePath && downloadKey) {
      return void downloads.download(downloadKey, () =>
        downloadHermesWorkspaceFile(target.accountId, workspacePath, target.workspaceMode ?? 'fs', target.sessionId))
    }
    if (viewer.ready) {
      triggerTargetDownload(target, viewer.content, viewer.rawBase64, viewer.mime, viewer.isHtml, viewer.isMarkdown)
    }
  }
  return { busy, error: hermesStatus?.error, trigger }
}

const stripAnsi = (value: string) => value.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')

function makeSafeCodeFence(text: string, lang = ''): string {
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map(m => m[0].length + 1)))
  return `${fence}${lang}\n${text.replace(/\n$/, '')}\n${fence}`
}

function notebookTextValue(raw: unknown): string {
  if (Array.isArray(raw)) return raw.filter((part): part is string => typeof part === 'string').join('')
  return typeof raw === 'string' ? raw : ''
}

function notebookImageMarkdown(data: Record<string, unknown>, mime: 'image/png' | 'image/jpeg'): string | undefined {
  const clean = notebookTextValue(data[mime]).replace(/\s+/g, '')
  if (!clean || clean.length > 12 * 1024 * 1024 || !/^[A-Za-z0-9+/]+={0,2}$/.test(clean)) return undefined
  return `![Output](data:${mime};base64,${clean})`
}

function formatNotebookOutputs(rawOutputs: unknown): string[] {
  if (!Array.isArray(rawOutputs)) return []
  const rendered: string[] = []
  for (const item of rawOutputs) {
    if (!item || typeof item !== 'object') continue
    const output = item as {
      output_type?: unknown
      text?: unknown
      data?: unknown
      ename?: unknown
      evalue?: unknown
      traceback?: unknown
    }
    if (output.output_type === 'stream') {
      const streamText = stripAnsi(notebookTextValue(output.text)).trimEnd()
      if (streamText) rendered.push(makeSafeCodeFence(streamText, 'text'))
      continue
    }
    if (output.output_type === 'error') {
      const trace = Array.isArray(output.traceback)
        ? stripAnsi(output.traceback.filter((line): line is string => typeof line === 'string').join('\n')).trimEnd()
        : ''
      const summary = [output.ename, output.evalue]
        .filter((part): part is string => typeof part === 'string' && part.trim().length > 0)
        .join(': ')
      const body = trace || stripAnsi(summary)
      if (body) rendered.push(`**Error Output**\n${makeSafeCodeFence(body, 'text')}`)
      continue
    }
    if ((output.output_type === 'execute_result' || output.output_type === 'display_data') && output.data && typeof output.data === 'object') {
      const data = output.data as Record<string, unknown>
      const png = notebookImageMarkdown(data, 'image/png')
      const jpeg = notebookImageMarkdown(data, 'image/jpeg')
      if (png) rendered.push(png)
      else if (jpeg) rendered.push(jpeg)
      else {
        const plain = stripAnsi(notebookTextValue(data['text/plain'])).trimEnd()
        if (plain) rendered.push(makeSafeCodeFence(plain, 'text'))
      }
    }
  }
  return rendered
}

export function formatNotebookMarkdown(raw: string): string | undefined {
  let parsed: { cells?: unknown; metadata?: { kernelspec?: { language?: unknown }; language_info?: { name?: unknown } } }
  try { parsed = JSON.parse(raw) } catch { return undefined }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.cells)) return undefined
  const defaultLang = String(
    parsed.metadata?.language_info?.name || parsed.metadata?.kernelspec?.language || 'python'
  ).replace(/[^a-z0-9_+-]/gi, '') || 'python'
  const blocks: string[] = []
  let codeIndex = 0
  for (const rawCell of parsed.cells) {
    if (!rawCell || typeof rawCell !== 'object') continue
    const cell = rawCell as { cell_type?: unknown; source?: unknown; outputs?: unknown }
    const text = notebookTextValue(cell.source)
    const outputs = cell.cell_type === 'code' ? formatNotebookOutputs(cell.outputs) : []
    if (!text.trim() && !outputs.length) continue
    if (cell.cell_type === 'code') {
      codeIndex += 1
      if (text.trim()) {
        blocks.push(`**Code [${codeIndex}]**\n${makeSafeCodeFence(text, defaultLang)}`)
      }
      blocks.push(...outputs)
    } else if (text.trim()) {
      blocks.push(text.trimEnd())
    }
  }
  return blocks.length ? blocks.join('\n\n') : undefined
}

const MAX_DELIMITED_ROWS = 200
const MAX_DELIMITED_COLUMNS = 32
const MAX_DELIMITED_CHARS = 512 * 1024
const MAX_DELIMITED_CELL_CHARS = 4096

export function parseDelimitedTable(raw: string, delimiter: ',' | '\t') {
  const input = raw.slice(0, MAX_DELIMITED_CHARS).replace(/^\ufeff/, '')
  const parsedRows: string[][] = []
  let truncated = raw.length > MAX_DELIMITED_CHARS
  let row: string[] = []
  let cell = ''
  let inQuotes = false
  let fieldStart = true
  function append(ch: string) {
    fieldStart = false
    if (row.length < MAX_DELIMITED_COLUMNS && cell.length < MAX_DELIMITED_CELL_CHARS) cell += ch
    else truncated = true
  }
  function endField() {
    if (row.length < MAX_DELIMITED_COLUMNS) row.push(cell)
    else truncated = true
    cell = ''
    fieldStart = true
  }
  for (let i = 0; i < input.length; i += 1) {
    if (parsedRows.length > MAX_DELIMITED_ROWS) {
      truncated = true
      break
    }
    const ch = input[i]!
    if (inQuotes) {
      if (ch !== '"') append(ch)
      else if (input[i + 1] === '"') {
        append('"')
        i += 1
      } else inQuotes = false
    } else if (ch === '"' && fieldStart) {
      fieldStart = false
      inQuotes = true
    } else if (ch === delimiter) {
      endField()
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') i += 1
      endField()
      parsedRows.push(row)
      row = []
    } else append(ch)
  }
  if (!fieldStart || row.length) {
    endField()
    parsedRows.push(row)
  }
  if (!parsedRows.length) return undefined
  return { headers: parsedRows[0]!, rows: parsedRows.slice(1), truncated }
}

const HTML_CSP_META =
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; connect-src 'none';">`

export function buildIsolatedHtmlSrcDoc(html: string): string {
  // Establish the policy before parsing any markup supplied by the document.
  return `<!doctype html><html><head><meta charset="utf-8">${HTML_CSP_META}${html}`
}

function describeBinaryFormat(cleanName: string, mime: string): string {
  if (cleanName.endsWith('.docx') || cleanName.endsWith('.doc')) return t('Word 文档')
  if (cleanName.endsWith('.xlsx') || cleanName.endsWith('.xls')) return t('Excel 表格')
  if (cleanName.endsWith('.pptx') || cleanName.endsWith('.ppt')) return t('PowerPoint 演示文稿')
  if (cleanName.endsWith('.zip')) return t('ZIP 压缩包')
  if (mime && mime !== 'application/octet-stream') return mime
  return t('二进制文件')
}

function decodeDocumentPath(path: string): string {
  try { return decodeURIComponent(path) } catch { return path }
}

export const DocumentMarkdown = memo(function DocumentMarkdown({ target, content, onFileLinkClick }: {
  target: NativeDocumentTarget
  content: string
  onFileLinkClick?: ComponentProps<typeof MarkdownText>['onFileLinkClick']
}) {
  const scope = target.hermesImages
  // Only the original inline assistant reply carries its own file references.
  const assistantMessageId = target.platformId === 'hermes' && target.path === undefined && target.html === undefined &&
    target.markdown === content && scope?.accountId === target.accountId && scope.sessionId === target.sessionId
    ? target.replyId : undefined
  return <MarkdownText text={content} hermesImages={scope} assistantMessageId={assistantMessageId} onFileLinkClick={onFileLinkClick} />
})

interface DocumentContent {
  content: string
  rawBase64?: string
  mime: string
  byteSize?: number
  truncated?: boolean
}

interface DownloadedDocument {
  dataBase64?: string
  mimeType?: string
  text?: unknown
}

function downloadedContent(
  data: DownloadedDocument,
  target: NativeDocumentTarget,
  fallbackMime: string
): DocumentContent {
  const sourceMime = data.mimeType || target.mimeType || fallbackMime
  const effectiveMime = inferMimeFromName(target.path || target.title || '', sourceMime)
  const mime = effectiveMime.split(';')[0]!.trim().toLowerCase()
  const rawBase64 = typeof data.dataBase64 === 'string' ? data.dataBase64 : undefined
  const isText = isTextMime(mime)
  if (rawBase64 === undefined && (!isText || typeof data.text !== 'string')) {
    throw new Error(t('Document preview is unavailable'))
  }
  let content = ''
  if (isText) {
    if (typeof data.text === 'string') content = data.text
    // The inferred display format can change the base type, never the byte encoding.
    else if (rawBase64 !== undefined) content = decodeAttachmentText(rawBase64, sourceMime)
  }
  const byteSize = rawBase64 !== undefined
    ? Math.floor((rawBase64.replace(/=+$/, '').length * 3) / 4)
    : target.size
  return { rawBase64, mime, content, ...(byteSize !== undefined ? { byteSize } : {}) }
}

export async function loadDocument(target: NativeDocumentTarget): Promise<DocumentContent> {
  if (target.dataBase64 !== undefined) {
    return downloadedContent({ dataBase64: target.dataBase64, mimeType: target.mimeType }, target, target.mimeType || 'application/octet-stream')
  }
  if (target.markdown) return { content: target.markdown, mime: 'text/markdown' }
  if (target.html) return { content: target.html, mime: 'text/html' }
  const rawPath = target.workspaceMode ? target.path : target.path?.trim()
  if (!rawPath) {
    if (target.markdown !== undefined) return { content: target.markdown, mime: 'text/markdown' }
    if (target.html !== undefined) return { content: target.html, mime: 'text/html' }
    throw new Error(t('Document preview is unavailable'))
  }
  const isHttpUrl = /^https?:\/\//i.test(rawPath)
  if (isHermesDocumentScope(target) && !isHttpUrl) {
    const gatewayFileSource = resolveHermesDownloadSource(target)
    if (gatewayFileSource && target.sessionId) {
      const response = await readHermesChatFile(
        target.accountId,
        target.sessionId,
        gatewayFileSource,
        target.replyId
      )
      return downloadedContent(response, target, 'application/octet-stream')
    }
    if (!target.workspaceMode || /^[a-z][a-z0-9+.-]*:/i.test(rawPath) || rawPath.startsWith('//')) {
      throw new Error(t('此引用不是可读取的网关文件路径'))
    }
    const mode = target.workspaceMode ?? 'fs'
    const guessedMime = inferMimeFromName(rawPath, target.mimeType || '')
    const guessedBase = guessedMime.split(';')[0]!.trim().toLowerCase()
    if (isBinaryPreviewMime(guessedBase)) {
      const binary = await readHermesWorkspaceBinaryFile(target.accountId, rawPath, mode, target.sessionId)
      return downloadedContent(binary, target, guessedMime || 'application/octet-stream')
    }
    const file = await gatewayRpc<HermesWorkspaceTextFile>({
      op: 'readWorkspaceFile',
      mode,
      accountId: target.accountId,
      ...(target.sessionId ? { sessionId: target.sessionId } : {}),
      path: rawPath
    })
    if (file.binary || typeof file.text !== 'string') {
      const binary = await readHermesWorkspaceBinaryFile(target.accountId, rawPath, mode, target.sessionId)
      return downloadedContent(binary, target, file.mimeType || guessedMime || 'application/octet-stream')
    }
    const resolvedMime = inferMimeFromName(rawPath, file.mimeType || target.mimeType || 'text/plain')
    return {
      content: file.text,
      mime: resolvedMime.split(';')[0]!.trim().toLowerCase(),
      byteSize: file.byteSize,
      ...(file.truncated ? { truncated: true } : {})
    }
  }
  throw new Error(t('Document preview is unavailable'))
}

type DocumentRequest = { targetKey: string; requestId: number }
type DocumentLoad = DocumentRequest & (
  | { status: 'loading' }
  | { status: 'loaded'; data: DocumentContent }
  | { status: 'error'; error: string }
)

function useDocumentContent(target: NativeDocumentTarget) {
  const loginVersion = useSafeHermesLoginVersion(target.accountId)
  const targetKey = useMemo(() => documentTargetKey(target, loginVersion), [target, loginVersion])
  const sequence = useRef(0)
  const currentTarget = useRef({ target, targetKey })
  const [load, setLoad] = useState<DocumentLoad>()

  useLayoutEffect(() => {
    currentTarget.current = { target, targetKey }
  }, [target, targetKey])

  const reload = useCallback(async () => {
    const current = currentTarget.current
    if (current.targetKey !== targetKey) return
    const request = { targetKey, requestId: ++sequence.current }
    const startLogin = hermesLoginVersion(current.target.accountId)
    const isCurrent = () =>
      sequence.current === request.requestId &&
      hermesLoginVersion(current.target.accountId) === startLogin
    setLoad({ ...request, status: 'loading' })
    try {
      const data = await loadDocument(current.target)
      if (isCurrent()) setLoad({ ...request, status: 'loaded', data })
    } catch (error) {
      if (isCurrent()) {
        setLoad({ ...request, status: 'error', error: error instanceof Error ? error.message : String(error) })
      }
    }
  }, [targetKey])

  useLayoutEffect(() => {
    void reload()
    return () => { sequence.current++ }
  }, [reload, target.dataBase64])

  const current = load?.targetKey === targetKey && load.requestId === sequence.current ? load : undefined
  const data = current?.status === 'loaded' ? current.data : undefined
  return {
    targetKey,
    requestId: current?.requestId,
    loading: !current || current.status === 'loading',
    ready: data !== undefined,
    error: current?.status === 'error' ? current.error : undefined,
    content: data?.content ?? '',
    rawBase64: data?.rawBase64,
    mime: data?.mime ?? '',
    byteSize: data?.byteSize ?? target.size,
    truncated: data?.truncated,
    reload
  }
}

export function triggerTargetDownload(
  target: NativeDocumentTarget,
  content: string,
  rawBase64: string | undefined,
  mime: string,
  isHtml: boolean,
  isMarkdown: boolean
) {
  let blob: Blob
  if (rawBase64 !== undefined) {
    blob = new Blob([base64ToBytes(rawBase64)], { type: mime || 'application/octet-stream' })
  } else {
    blob = new Blob([content], { type: `${mime || 'text/plain'};charset=utf-8` })
  }
  const filePath =
    target.path && !/^https?:\/\//i.test(target.path)
      ? target.path
      : undefined
  const pathName = filePath && (target.workspaceMode ? filePath : decodeDocumentPath(filePath)).split('/').pop()
  const titleIsPath = filePath && (target.title === filePath || target.title === filePath.split('/').pop())
  const filename =
    (!titleIsPath && /\.[a-z0-9]{1,8}$/i.test(target.title) ? target.title : undefined) ||
    pathName ||
    (isHtml
      ? `${target.title || 'document'}.html`
      : isMarkdown
        ? `${target.title || 'document'}.md`
        : target.title || 'document.txt')
  downloadBlob(blob, filename)
}

function ZoomableImagePreview({ src, alt, maxHeight }: { src: string; alt: string; maxHeight: string }) {
  const [zoom, setZoom] = useState(1)
  const [size, setSize] = useState<{ width: number; ratio: number }>()
  const fittedWidth = size
    ? `min(100%, ${size.width}px, calc((${maxHeight} - 1.5rem) * ${size.ratio}))`
    : '100%'
  return (
    <div className="flex flex-col gap-2 rounded-2xl border border-line bg-surface p-4 shadow-soft">
      <div className="flex items-center justify-end gap-1 text-[11px] text-ink-secondary">
        <button
          type="button"
          onClick={() => setZoom((z) => Math.max(0.5, Number((z - 0.25).toFixed(2))))}
          className="inline-flex items-center gap-0.5 rounded-md bg-hover px-2 py-1 hover:bg-active hover:text-ink"
          disabled={zoom <= 0.5}
          title={t('缩小')}
        >
          <ZoomOut className="size-3.5" />
        </button>
        <button
          type="button"
          onClick={() => setZoom(1)}
          className="rounded-md bg-hover px-2 py-1 tabular-nums hover:bg-active hover:text-ink"
          title={t('重置缩放')}
        >
          {Math.round(zoom * 100)}%
        </button>
        <button
          type="button"
          onClick={() => setZoom((z) => Math.min(3, Number((z + 0.25).toFixed(2))))}
          className="inline-flex items-center gap-0.5 rounded-md bg-hover px-2 py-1 hover:bg-active hover:text-ink"
          disabled={zoom >= 3}
          title={t('放大')}
        >
          <ZoomIn className="size-3.5" />
        </button>
      </div>
      <div style={{ maxHeight }} className="overflow-auto rounded-xl bg-sunken/50 p-3">
        <img
          src={src}
          alt={alt}
          onLoad={({ currentTarget }) => setSize({
            width: currentTarget.naturalWidth,
            ratio: currentTarget.naturalWidth / Math.max(1, currentTarget.naturalHeight)
          })}
          style={{ width: `calc(${fittedWidth} * ${zoom})` }}
          className="mx-auto block h-auto max-w-none rounded-lg object-contain"
        />
      </div>
    </div>
  )
}

function useDocumentViewer(target: NativeDocumentTarget) {
  const { targetKey, requestId, loading, ready, error, content, rawBase64, mime, byteSize, truncated, reload } = useDocumentContent(target)
  const [mode, setMode] = useState<'rendered' | 'source'>('rendered')
  const { copied, copyFailed, copy } = useClipboardFeedback(requestId)

  useEffect(() => {
    setMode('rendered')
  }, [targetKey])

  const cleanName = (target.path || target.title || '').split(/[?#]/, 1)[0]!.toLowerCase()
  const notebookMarkdown = useMemo(
    () => (content && (cleanName.endsWith('.ipynb') || mime === 'application/x-ipynb+json')
      ? formatNotebookMarkdown(content) : undefined),
    [content, cleanName, mime]
  )
  const isNotebook = Boolean(notebookMarkdown)
  const isMarkdown = Boolean(content) && (
    mime.includes('markdown') ||
    cleanName.endsWith('.md') ||
    cleanName.endsWith('.markdown') ||
    Boolean(target.markdown))
  const isHtml = mime.includes('html') || cleanName.endsWith('.html') || cleanName.endsWith('.htm') || Boolean(target.html)
  const isTsv = mime === 'text/tab-separated-values' || cleanName.endsWith('.tsv')
  const isCsv = mime === 'text/csv' || cleanName.endsWith('.csv') || isTsv
  const delimitedTable = useMemo(
    () => (content && isCsv ? parseDelimitedTable(content, isTsv ? '\t' : ',') : undefined),
    [content, isCsv, isTsv]
  )
  const isSvg = mime === 'image/svg+xml' || cleanName.endsWith('.svg')
  const isImage = mime.startsWith('image/') || /\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i.test(cleanName)
  const isVideo = mime.startsWith('video/') || /\.(mp4|m4v|webm|mov|mkv|avi)$/i.test(cleanName)
  const isAudio = mime.startsWith('audio/') || /\.(mp3|m4a|aac|wav|ogg|oga|flac)$/i.test(cleanName)
  const isPdf = mime === 'application/pdf' || /\.pdf$/i.test(cleanName)
  const svgDataUrl = useMemo(() => {
    if (!isSvg || truncated) return undefined
    if (rawBase64) return `data:image/svg+xml;base64,${rawBase64}`
    if (content) return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(content)}`
    return undefined
  }, [isSvg, truncated, rawBase64, content])
  const binaryBlobUrl = useBase64BlobUrl(
    rawBase64,
    isPdf ? 'application/pdf' : isVideo ? (mime.startsWith('video/') ? mime : 'video/mp4') : isAudio ? (mime.startsWith('audio/') ? mime : 'audio/mpeg') : mime,
    Boolean(rawBase64 && (isVideo || isAudio || isPdf))
  )
  const isUnsupportedBinary = ready && !isImage && !isVideo && !isAudio && !isPdf && !isMarkdown && !isHtml && !isNotebook && !isCsv && !isTextMime(mime)

  return {
    targetKey, loading, ready, error, content, rawBase64, mime, byteSize, ...(truncated ? { truncated: true } : {}), reload,
    mode, setMode, copied, copyFailed, copy,
    cleanName, isMarkdown, isHtml, isNotebook, notebookMarkdown, isCsv, delimitedTable,
    isSvg, svgDataUrl, isImage, isVideo, isAudio, isPdf, binaryBlobUrl, isUnsupportedBinary
  }
}

function DocumentModeToggle({
  mode,
  onChange,
  compact,
  renderedLabel
}: {
  mode: 'rendered' | 'source'
  onChange: (next: 'rendered' | 'source') => void
  compact?: boolean
  renderedLabel: string
}) {
  const buttonClass = (active: boolean) => cn(
    'inline-flex items-center gap-1 rounded-md font-medium transition-colors',
    compact ? 'px-2 py-0.5' : 'px-2.5 py-1',
    active ? 'bg-surface text-ink shadow-soft' : 'text-ink-secondary hover:text-ink'
  )
  const iconSize = compact ? 'size-3' : 'size-3.5'
  return (
    <div className={cn('flex rounded-lg bg-hover p-0.5', compact ? 'mr-1 text-[11.5px]' : 'text-[12px]')}>
      <button type="button" aria-pressed={mode === 'rendered'} onClick={() => onChange('rendered')} className={buttonClass(mode === 'rendered')}>
        <FileText className={iconSize} /> {renderedLabel}
      </button>
      <button type="button" aria-pressed={mode === 'source'} onClick={() => onChange('source')} className={buttonClass(mode === 'source')}>
        <FileCode className={iconSize} /> {t('源码')}
      </button>
    </div>
  )
}

export function DocumentPreviewBody({
  target,
  viewer,
  variant,
  onFileLinkClick,
  onDownload,
  downloadBusy
}: {
  target: NativeDocumentTarget
  viewer: ReturnType<typeof useDocumentViewer>
  variant: 'pane' | 'dialog'
  onFileLinkClick?: (path: string, label: string) => void
  onDownload?: () => void
  downloadBusy?: boolean
}) {
  const pane = variant === 'pane'
  const {
    targetKey, loading, error, content, rawBase64, mime, byteSize, truncated, mode,
    cleanName, isMarkdown, isHtml, isNotebook, notebookMarkdown, isCsv, delimitedTable,
    svgDataUrl, isImage, isVideo, isAudio, isPdf, binaryBlobUrl, isUnsupportedBinary
  } = viewer

  if (loading) {
    return <div className={cn('text-center text-[13px] text-ink-muted', pane ? 'py-16' : 'py-12')}>{t('Loading preview…')}</div>
  }
  if (error) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-status-error/20 bg-status-error/5 p-4 text-[13px] text-status-error">
        <span>{t(error)}</span>
        {onDownload && resolveHermesWorkspaceDownloadPath(target) && (
          <Button size="sm" variant="secondary" disabled={downloadBusy} onClick={onDownload}>
            <Download className="size-3.5" /> {downloadBusy ? t('下载中…') : t('下载完整文件')}
          </Button>
        )}
      </div>
    )
  }
  const truncatedNotice = truncated ? (
    <div
      role="status"
      data-truncated-preview-notice=""
      className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-line bg-surface/90 px-3.5 py-2 text-[12px] text-ink-secondary"
    >
      <span>
        {byteSize !== undefined && byteSize > 0
          ? t('预览内容可能不完整（网关报告的文件大小为 {size}）。', { size: formatBytes(byteSize) })
          : t('预览内容可能不完整。')}
      </span>
      {onDownload && (
        <Button size="sm" variant="secondary" disabled={downloadBusy} onClick={onDownload}>
          <Download className="size-3.5" /> {downloadBusy ? t('下载中…') : t('下载完整文件')}
        </Button>
      )}
    </div>
  ) : null
  const wrapTruncated = (node: ReactNode) => (truncatedNotice ? <>{truncatedNotice}{node}</> : node)
  if (mode === 'rendered' && isImage && (svgDataUrl || rawBase64)) {
    return (
      <ZoomableImagePreview
        key={targetKey}
        src={svgDataUrl ?? `data:${mime.startsWith('image/') ? mime : 'image/png'};base64,${rawBase64}`}
        alt={target.title}
        maxHeight={pane ? '70vh' : '58vh'}
      />
    )
  }
  if (isVideo && binaryBlobUrl) {
    return (
      <div className={cn('flex justify-center p-4', pane ? 'rounded-2xl border border-line bg-surface shadow-soft' : 'rounded-xl bg-sunken')}>
        <video controls playsInline preload="metadata" src={binaryBlobUrl} className={cn('w-full bg-black', pane ? 'max-h-[72vh] rounded-xl' : 'max-h-[62vh] rounded-lg')} />
      </div>
    )
  }
  if (isAudio && binaryBlobUrl) {
    return (
      <div className={cn('border border-line bg-surface p-5', pane ? 'rounded-2xl shadow-soft' : 'rounded-xl')}>
        <p className="mb-3 text-[13px] font-medium text-ink">{target.title}</p>
        <audio controls preload="metadata" src={binaryBlobUrl} className="w-full" />
      </div>
    )
  }
  if (isPdf && binaryBlobUrl) {
    return (
      <iframe
        data-file-drop-preview-iframe=""
        title={target.title}
        src={binaryBlobUrl}
        onDragEnter={notifyPreviewFileDrag}
        onDragOver={notifyPreviewFileDrag}
        className={cn('w-full border border-line bg-white', pane ? 'h-full min-h-[560px] rounded-2xl shadow-soft' : 'h-[64vh] rounded-xl')}
      />
    )
  }
  if (mode === 'rendered' && isCsv && delimitedTable) {
    const colCount = Math.max(delimitedTable.headers.length, ...delimitedTable.rows.map(r => r.length))
    return wrapTruncated(
      <div className={cn('flex flex-col gap-2', pane ? 'h-full' : 'max-h-[66vh]')}>
        <div className={cn('max-w-full overflow-auto border border-line bg-surface shadow-soft', pane ? 'rounded-2xl' : 'rounded-xl')}>
          <table className="w-full border-collapse text-left text-[12.5px]">
            <thead className="sticky top-0 z-10 bg-surface">
              <tr className="border-b border-line bg-sunken/60">
                {Array.from({ length: colCount }, (_, ci) => (
                  <th key={ci} className="whitespace-nowrap px-3 py-2 font-semibold text-ink">
                    {delimitedTable.headers[ci] ?? ''}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {delimitedTable.rows.map((row, ri) => (
                <tr key={ri} className="hover:bg-hover/40">
                  {Array.from({ length: colCount }, (_, ci) => (
                    <td key={ci} className="whitespace-nowrap px-3 py-1.5 text-ink-secondary">
                      {row[ci] ?? ''}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {delimitedTable.truncated && (
          <p className="text-[11.5px] text-ink-muted">
            {t('表格预览已截断，超出的行、列或单元格内容已省略。下载可查看完整文件。')}
          </p>
        )}
      </div>
    )
  }
  if (mode === 'rendered' && (isMarkdown || (isNotebook && notebookMarkdown))) {
    return wrapTruncated(
      <article className={cn('border border-line bg-surface text-[14.5px] leading-[1.7] text-ink shadow-soft', pane ? 'mx-auto max-w-[640px] overflow-x-auto rounded-2xl px-5 py-6' : 'max-h-[66vh] overflow-y-auto rounded-xl p-6')}>
        <DocumentMarkdown target={target} content={isNotebook && notebookMarkdown ? notebookMarkdown : content} onFileLinkClick={onFileLinkClick} />
      </article>
    )
  }
  if (mode === 'rendered' && isHtml) {
    return wrapTruncated(
      <iframe
        data-file-drop-preview-iframe=""
        title={target.title}
        sandbox=""
        srcDoc={buildIsolatedHtmlSrcDoc(content)}
        onDragEnter={notifyPreviewFileDrag}
        onDragOver={notifyPreviewFileDrag}
        className={cn('w-full border border-line bg-white', pane ? 'h-full min-h-[520px] rounded-2xl shadow-soft' : 'h-[64vh] rounded-xl')}
      />
    )
  }
  if (isUnsupportedBinary) {
    const filename = target.title || target.path?.split('/').pop() || t('未命名文件')
    return (
      <div className={cn('flex flex-col items-center justify-center gap-3 border border-line bg-surface p-8 text-center shadow-soft', pane ? 'rounded-2xl' : 'rounded-xl')}>
        <span className="grid size-12 place-items-center rounded-2xl bg-accent-50 text-accent-600">
          <FileText className="size-6" aria-hidden />
        </span>
        <div className="space-y-1">
          <p className="max-w-md break-all text-[14px] font-semibold text-ink">{filename}</p>
          <p className="text-[12px] text-ink-muted">
            {describeBinaryFormat(cleanName, mime)}
            {byteSize !== undefined ? ` · ${formatBytes(byteSize)}` : ''}
          </p>
        </div>
        <p className="max-w-sm text-[12.5px] text-ink-secondary">
          {t('此格式暂不支持在线预览，请下载后使用本机应用打开。')}
        </p>
        {onDownload && (
          <Button size="md" variant="primary" disabled={downloadBusy} onClick={onDownload}>
            <Download className="size-4" /> {downloadBusy ? t('下载中…') : t('下载文件')}
          </Button>
        )}
      </div>
    )
  }
  return wrapTruncated(
    <pre className={cn('overflow-auto border border-line bg-sunken p-4 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap text-ink', pane ? 'rounded-2xl' : 'max-h-[66vh] rounded-xl')}>
      {content || t('（空文件）')}
    </pre>
  )
}

/**
 * Right-side Split-Pane Document / Artifact Canvas Viewer (aligned with ChatGPT Canvas / Claude Artifacts / Muse Workspace).
 */
export function DocumentCanvasPane({
  target,
  viewer,
  onClose,
  onOpenNestedDoc
}: {
  target: NativeDocumentTarget
  viewer?: DocumentViewerState
  onClose: () => void
  onOpenNestedDoc?: (next: NativeDocumentTarget) => void
}) {
  return viewer
    ? <DocumentCanvasPaneContent target={target} viewer={viewer} onClose={onClose} onOpenNestedDoc={onOpenNestedDoc} />
    : <FetchingDocumentCanvasPane target={target} onClose={onClose} onOpenNestedDoc={onOpenNestedDoc} />
}

function FetchingDocumentCanvasPane({
  target,
  onClose,
  onOpenNestedDoc
}: {
  target: NativeDocumentTarget
  onClose: () => void
  onOpenNestedDoc?: (next: NativeDocumentTarget) => void
}) {
  const viewer = useDocumentViewer(target)
  return <DocumentCanvasPaneContent target={target} viewer={viewer} onClose={onClose} onOpenNestedDoc={onOpenNestedDoc} />
}

function DocumentCanvasPaneContent({
  target,
  viewer,
  onClose,
  onOpenNestedDoc
}: {
  target: NativeDocumentTarget
  viewer: DocumentViewerState
  onClose: () => void
  onOpenNestedDoc?: (next: NativeDocumentTarget) => void
}) {
  const { loading, ready, content, mime, reload, mode, setMode, copied, copyFailed, copy, isMarkdown, isHtml, isNotebook, isCsv, isSvg, svgDataUrl } = viewer
  const [expandedModal, setExpandedModal] = useState(false)
  const download = useTargetDownload(target, viewer)

  const handleFileLink = useCallback((path: string, label: string) => {
    if (!onOpenNestedDoc) return
    onOpenNestedDoc(nestedDocumentTarget(target, path, label))
  }, [onOpenNestedDoc, target])
  const openFileLink = onOpenNestedDoc ? handleFileLink : undefined

  return (
    <div data-reading-pane="" className="flex h-full w-full min-w-0 flex-col bg-surface">
      {/* Top Canvas Header */}
      <div className="drag-region flex min-h-[52px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-1.5">
        <div className="no-drag flex min-w-0 flex-1 items-center gap-2.5">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-50 text-accent-600">
            <FileText className="size-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <h3 className="truncate text-[13.5px] font-semibold text-ink">
              {target.title || target.path?.split('/').pop() || 'Document'}
            </h3>
            {(target.path || !target.replyId) && (
              <p className="truncate text-[11px] text-ink-muted" title={target.path || undefined}>
                {target.path || (isHtml ? 'HTML Artifact' : isMarkdown ? 'Article / Markdown' : mime || 'Document')}
              </p>
            )}
          </div>
        </div>

        <div className="no-drag flex shrink-0 flex-wrap items-center gap-1">
          {(isMarkdown || isHtml || isNotebook || isCsv || (isSvg && Boolean(svgDataUrl) && Boolean(content))) && (
            <DocumentModeToggle mode={mode} onChange={setMode} compact renderedLabel={t('排版')} />
          )}
          {target.path && (
            <Button size="sm" variant="ghost" disabled={loading} onClick={() => void reload()} title={t('Refresh')} aria-label={t('刷新文档')}>
              <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} />
            </Button>
          )}
          <Button size="sm" variant="ghost" disabled={!ready || !content} onClick={() => void copy(content)} title={copied ? t('已复制') : t('Copy')} aria-label={t('复制文档内容')}>
            {copied ? <Check className="size-3.5 text-status-online" /> : <Copy className="size-3.5" />}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={download.busy}
            onClick={download.trigger}
            title={t('Download')}
            aria-label={t('下载文档')}
          >
            <Download className="size-3.5" />
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setExpandedModal(true)}
            title={t('弹窗大屏阅读')}
            aria-label={t('弹窗大屏阅读')}
          >
            <Maximize2 className="size-3.5" />
          </Button>
          <Button size="sm" variant="ghost" onClick={onClose} title={t('关闭文档侧栏')} aria-label={t('关闭文档侧栏')}>
            <X className="size-4" />
          </Button>
        </div>
      </div>

      {/* Document Body */}
      {copyFailed && <p role="alert" className="px-4 py-1 text-xs text-status-error-ink">{t('无法复制文档，请重试。')}</p>}
      {download.error && <p role="alert" className="px-4 py-1 text-xs text-status-error">{t(download.error)}</p>}
      <div tabIndex={0} aria-label={t('文档正文')} className="min-h-0 flex-1 overflow-auto bg-canvas/40 p-4">
        <DocumentPreviewBody
          target={target}
          viewer={viewer}
          variant="pane"
          onFileLinkClick={openFileLink}
          onDownload={download.trigger}
          downloadBusy={download.busy}
        />
      </div>

      {expandedModal && (
        <NativeDocumentDialog target={target} viewer={viewer} onFileLinkClick={openFileLink} onClose={() => setExpandedModal(false)} />
      )}
    </div>
  )
}

type DocumentViewerState = ReturnType<typeof useDocumentViewer>

type DocumentDialogProps = {
  target: NativeDocumentTarget
  viewer?: DocumentViewerState
  onClose: () => void
  onFileLinkClick?: (path: string, label: string) => void
}

export function NativeDocumentDialog({ target, viewer, ...props }: Omit<DocumentDialogProps, 'target'> & { target: NativeDocumentTarget | null }) {
  if (!target) return null
  return viewer
    ? <NativeDocumentDialogContent target={target} viewer={viewer} {...props} />
    : <FetchingNativeDocumentDialog target={target} {...props} />
}

function FetchingNativeDocumentDialog({ target, onClose, onFileLinkClick }: Omit<DocumentDialogProps, 'viewer'>) {
  const viewer = useDocumentViewer(target)
  return <NativeDocumentDialogContent target={target} viewer={viewer} onClose={onClose} onFileLinkClick={onFileLinkClick} />
}

function NativeDocumentDialogContent({
  target,
  viewer,
  onClose,
  onFileLinkClick
}: Omit<DocumentDialogProps, 'viewer'> & { viewer: DocumentViewerState }) {
  const { loading, ready, content, reload, mode, setMode, copied, copyFailed, copy, isMarkdown, isHtml, isNotebook, isCsv, isSvg, svgDataUrl } = viewer
  const download = useTargetDownload(target, viewer)

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      title={target.title || target.path || 'Document'}
      className="max-w-[820px]"
    >
      {copyFailed && <p role="alert" className="px-4 py-1 text-xs text-status-error-ink">{t('无法复制文档，请重试。')}</p>}
      {download.error && <p role="alert" className="px-4 py-1 text-xs text-status-error">{t(download.error)}</p>}
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-line pb-2.5">
        <div className="flex items-center gap-1.5">
          {(isMarkdown || isHtml || isNotebook || isCsv || (isSvg && Boolean(svgDataUrl) && Boolean(content))) && (
            <DocumentModeToggle mode={mode} onChange={setMode} renderedLabel={t('排版视图')} />
          )}
          {target.path && (
            <span className="max-w-[320px] truncate font-mono text-[11px] text-ink-muted" title={target.path}>
              {target.path}
            </span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {target.path && (
            <Button size="sm" variant="ghost" disabled={loading} onClick={() => void reload()}>
              <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} /> {t('Refresh')}
            </Button>
          )}
          <Button size="sm" variant="secondary" disabled={!ready || !content} onClick={() => void copy(content)}>
            {copied ? <Check className="size-3.5 text-status-online" /> : <Copy className="size-3.5" />}
            {copied ? t('已复制') : t('Copy')}
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={download.busy}
            onClick={download.trigger}
          >
            <Download className="size-3.5" /> {t('Download')}
          </Button>
          {isPaneDocumentTarget(target) && (
            <Button size="sm" variant="ghost" onClick={onClose} title={t('收起至侧栏')}>
              <Minimize2 className="size-3.5" />
            </Button>
          )}
        </div>
      </div>

      {/* Viewer Body */}
      <DocumentPreviewBody
        target={target}
        viewer={viewer}
        variant="dialog"
        onFileLinkClick={onFileLinkClick}
        onDownload={download.trigger}
        downloadBusy={download.busy}
      />
    </Dialog>
  )
}
