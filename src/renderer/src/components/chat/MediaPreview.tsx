import { apiFileNotice } from './apiFileNotice'
import { hermesAssistantFilePath, hermesGatewayChatFilePath, hermesGatewayImagePath, inferHermesFileMime, isHermesImageData } from '@shared/hermesChatImages'
import { useHermesChatImage } from '@/hooks/useHermesChatImage'
import { useClipboardFeedback } from '@/hooks/useClipboardFeedback'
import { Button } from '@/components/ui/Button'
import { ChatFileCard } from './ChatFileCard'
import { ImageLightbox } from './ImageLightbox'
import { base64ToBytes, downloadAttachment, saveDataOrUrlToDisk, copyImage } from './chatImageFiles'
import { ResizableChatImage } from './ResizableChatImage'
import { lazy, memo, Suspense, useEffect, useMemo, useState } from 'react'
import { Check, Copy, Download, FileText, Film, Image as ImageIcon, Maximize2, Music, ZoomIn } from 'lucide-react'
import { cn } from '@/lib/cn'
import { formatBytes } from '@/lib/format'
import { t, useT } from '@/lib/i18n'
import type { ChatMediaPart, ChatMessage } from '@/types'
import { useBase64BlobUrl } from '@/hooks/useBase64BlobUrl'
import type { NativeDocumentTarget } from './NativeDocumentDialog'
import {
  downloadHermesChatFile,
  readHermesChatFile
} from '@/services/hermesChatFile'
import { useChatDownloads } from './chatDownloads'

const LazyNativeDocumentDialog = lazy(() =>
  import('./NativeDocumentDialog').then((m) => ({ default: m.NativeDocumentDialog }))
)

function isHttp(path: string): boolean {
  return /^https?:\/\//i.test(path)
}

function looksLikeImage(part: ChatMediaPart): boolean {
  if (hermesGatewayChatFilePath(part.path) && !hermesGatewayImagePath(part.path)) return false
  if (part.kind === 'image') return true
  const mime = (part.mimeType || '').toLowerCase()
  if (mime.startsWith('image/')) return true
  if (isHermesImageData(part.path || '')) return true
  return /\.(png|jpe?g|gif|webp|svg|avif|bmp)(?:[?#].*)?$/i.test(part.path || part.name || '')
}

function looksLikeAudio(part: ChatMediaPart): boolean {
  const mime = (part.mimeType || '').toLowerCase()
  if (mime.startsWith('audio/')) return true
  if (/^data:audio\//i.test(part.path || '')) return true
  return /\.(mp3|m4a|aac|wav|ogg|oga|flac)(?:[?#].*)?$/i.test(part.path || part.name || '')
}

function looksLikeVideo(part: ChatMediaPart): boolean {
  const mime = (part.mimeType || '').toLowerCase()
  if (mime.startsWith('video/')) return true
  if (/^data:video\//i.test(part.path || '')) return true
  return /\.(mp4|m4v|webm|mov|mkv|avi)(?:[?#].*)?$/i.test(part.path || part.name || '')
}

function inlineMediaBytes(part: ChatMediaPart) {
  if (!part.path.startsWith('data:')) return
  const comma = part.path.indexOf(',')
  const header = part.path.slice(5, comma)
  if (comma < 0 || !/;base64$/i.test(header)) return
  return {
    mimeType: header.split(';')[0] || part.mimeType || 'application/octet-stream',
    dataBase64: part.path.slice(comma + 1),
    filename: part.name
  }
}

async function fetchPlatformMediaBytes(
  part: ChatMediaPart,
  context?: { accountId?: string; sessionId?: string; messageId?: string; isHermes?: boolean }
): Promise<{ dataBase64: string; mimeType: string; filename?: string } | null> {
  const rawPath = (part.path || '').trim()
  if (rawPath.startsWith('data:')) return inlineMediaBytes(part) ?? null
  if (!context?.accountId || !context.sessionId || context.sessionId.startsWith('draft_') || !rawPath || isHttp(rawPath)) {
    return null
  }
  if (hermesGatewayChatFilePath(rawPath)) {
    return await readHermesChatFile(context.accountId, context.sessionId, rawPath, context.messageId)
  }
  if (context.isHermes && context.messageId && hermesAssistantFilePath(rawPath)) {
    return await readHermesChatFile(context.accountId, context.sessionId, rawPath, context.messageId)
  }
  return null
}

function sniffImageMimeFromBase64(b64: string): string | undefined {
  if (b64.startsWith('iVBORw0KGgo')) return 'image/png'
  if (b64.startsWith('/9j/')) return 'image/jpeg'
  if (b64.startsWith('UklGR')) return 'image/webp'
  if (b64.startsWith('R0lGOD')) return 'image/gif'
  return undefined
}

function ChatImageActions({ src, filename, mimeType }: { src: string; filename: string; mimeType?: string }) {
  const { copy, copied, copyFailed } = useClipboardFeedback(src)
  return <span className="absolute top-2 right-2 flex gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover/img:opacity-100">
    <button type="button" title={copied ? t('已复制图片') : t('复制图片')} onClick={() => void copy(() => copyImage(src))}
      className="grid size-7 place-items-center rounded-full bg-black/55 text-white hover:bg-black/75">
      {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
    </button>
    {copyFailed && <span role="alert" className="rounded bg-black/75 px-2 text-xs text-white">{t('复制失败，可重试')}</span>}
    <button type="button" title={t('保存图片')} onClick={() => saveDataOrUrlToDisk(src, filename, mimeType)}
      className="grid size-7 place-items-center rounded-full bg-black/55 text-white hover:bg-black/75">
      <Download className="size-3.5" />
    </button>
  </span>
}

export function WorkspaceImage({
  part,
  accountId,
  sessionId,
  messageId,
  resizable,
  alignEnd
}: {
  part: ChatMediaPart
  accountId?: string
  sessionId?: string
  messageId?: string
  resizable?: boolean
  alignEnd?: boolean
}) {
  const { kind, path, name, imageId, mimeType } = part
  const imagePart = useMemo(() => ({ kind, path, name, imageId, mimeType }), [kind, path, name, imageId, mimeType])
  const gatewayImage = Boolean(sessionId && hermesGatewayImagePath(path))
  const gateway = useHermesChatImage(accountId, sessionId, gatewayImage ? path : undefined)
  const initialDirectSrc =
    isHermesImageData(part.path) || isHttp(part.path)
      ? part.path
      : null
  const [directSrc, setSrc] = useState<string | null>(initialDirectSrc)
  const [directFailed, setFailed] = useState(false)
  const src = gatewayImage ? gateway.src : directSrc
  const failed = gatewayImage ? gateway.failed || !accountId : directFailed || (!src && !accountId)
  const [triedProxy, setTriedProxy] = useState(false)
  const [retryNonce, setRetryNonce] = useState(0)
  const [lightboxOpen, setLightboxOpen] = useState(false)

  useEffect(() => {
    const nextDirect =
      isHermesImageData(part.path) || isHttp(part.path)
        ? part.path
        : null
    setSrc(nextDirect)
    setFailed(false)
    setTriedProxy(false)
  }, [part.path])

  useEffect(() => {
    if (gatewayImage || src || failed || !accountId) return
    let cancelled = false
    void (async () => {
      try {
        const fetched = await fetchPlatformMediaBytes(imagePart, {
          accountId,
          sessionId,
          messageId,
          isHermes: Boolean(resizable)
        })
        if (cancelled) return
        if (!fetched?.dataBase64) {
          setFailed(true)
          return
        }
        const rawMime =
          (fetched.mimeType && fetched.mimeType.toLowerCase().startsWith('image/')
            ? fetched.mimeType
            : undefined) ||
          sniffImageMimeFromBase64(fetched.dataBase64) ||
          (imagePart.mimeType?.toLowerCase().startsWith('image/') ? imagePart.mimeType : undefined) ||
          (looksLikeImage(imagePart) ? 'image/png' : '')
        const baseMime = rawMime.split(';', 1)[0]!.trim().toLowerCase()
        const normalizedMime = baseMime === 'image/jpg' ? 'image/jpeg' : baseMime
        const cleanBase64 = fetched.dataBase64.replace(/\s+/g, '')
        const nextUrl = normalizedMime ? `data:${normalizedMime};base64,${cleanBase64}` : ''
        if (!isHermesImageData(nextUrl)) {
          setFailed(true)
          return
        }
        setSrc(nextUrl)
      } catch {
        if (!cancelled) setFailed(true)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [accountId, imagePart, src, failed, retryNonce, gatewayImage, sessionId, messageId, resizable])

  const filename =
    part.name ||
    (!part.path.startsWith('data:') && !part.path.startsWith('blob:')
      ? part.path.split(/[?#]/, 1)[0]?.split('/').pop()
      : undefined) ||
    'image.png'
  const effectiveMimeType =
    part.mimeType ||
    (src?.startsWith('data:') ? /^data:([^;,]+)/i.exec(src)?.[1] : undefined) ||
    inferHermesFileMime(filename)

  const onError = () => {
    if (gatewayImage) { gateway.fail(); return }
    if (src && isHttp(src) && !triedProxy && accountId) {
      setTriedProxy(true)
      setSrc(null)
    } else {
      setSrc(null)
      setFailed(true)
    }
  }
  if (src && resizable) {
    return <ResizableChatImage loading="lazy" decoding="async" referrerPolicy="no-referrer" src={src} alt={part.name || t('图片')} filename={filename} mimeType={effectiveMimeType} onError={onError} alignEnd={alignEnd}
      className="group/img border border-line bg-sunken/30">
      <ChatImageActions src={src} filename={filename} mimeType={effectiveMimeType} />
    </ResizableChatImage>
  }
  if (src) {
    return (
      <>
        <div className="group/img relative bg-sunken/30">
          <button
            type="button"
            onClick={() => setLightboxOpen(true)}
            className="block w-full cursor-zoom-in text-left"
            title={t('点击放大查看')}
          >
            <img
              src={src}
              loading="lazy" decoding="async" referrerPolicy="no-referrer"
              alt={part.name || part.path}
              className="max-h-72 max-w-full object-contain"
              onError={onError}
            />
          </button>
          <div className="pointer-events-none absolute top-2 right-2 flex items-center gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover/img:opacity-100">
            <button
              type="button"
              onClick={() => setLightboxOpen(true)}
              title={t('放大查看')}
              className="pointer-events-auto grid size-7 place-items-center rounded-full bg-black/55 text-white backdrop-blur-sm hover:bg-black/75"
            >
              <ZoomIn className="size-3.5" />
            </button>
            <button
              type="button"
              onClick={() => saveDataOrUrlToDisk(src, filename, effectiveMimeType)}
              title={t('保存图片')}
              className="pointer-events-auto grid size-7 place-items-center rounded-full bg-black/55 text-white backdrop-blur-sm hover:bg-black/75"
            >
              <Download className="size-3.5" />
            </button>
          </div>
        </div>
        {lightboxOpen && (
          <ImageLightbox
            src={src}
            alt={part.name || part.path}
            filename={filename}
            mimeType={effectiveMimeType}
            onClose={() => setLightboxOpen(false)}
          />
        )}
      </>
    )
  }
  return (
    <div className="flex items-center gap-2 px-2.5 py-2 text-[12px]">
      <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-50 text-accent-600">
        <ImageIcon className="size-4" aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block max-w-56 truncate font-medium text-ink">{part.name || part.path}</span>
        <span className="block truncate text-caption text-ink-muted" title={part.path}>
          {failed ? t('Preview unavailable') : t('Loading preview…')}
        </span>
      </span>
      {failed && (accountId || initialDirectSrc) && (
        <button
          type="button"
          onClick={() => {
            if (gatewayImage) { gateway.retry(); return }
            setSrc(initialDirectSrc)
            setFailed(false)
            setTriedProxy(false)
            setRetryNonce((n) => n + 1)
          }}
          className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-accent-600 hover:bg-active"
        >
          {t('重试')}
        </button>
      )}
    </div>
  )
}

function WorkspaceAV({
  part,
  accountId,
  sessionId,
  messageId,
  isHermes,
  kind,
  onDownload,
  downloadBusy,
  downloaded,
  onOpen
}: {
  part: ChatMediaPart
  accountId?: string
  sessionId?: string
  messageId?: string
  isHermes?: boolean
  kind: 'audio' | 'video'
  onDownload?: () => void
  downloadBusy?: boolean
  downloaded?: boolean
  onOpen?: () => void
}) {
  const { path, name, mimeType, imageId, kind: mediaKind } = part
  const directSrc = /^data:(?:audio|video)\//i.test(path) || isHttp(path) ? path : null
  const [retryNonce, setRetryNonce] = useState(0)
  const source = useMemo(() => ({
    accountId, sessionId, messageId, isHermes,
    part: { path, name, mimeType, imageId, kind: mediaKind }, kind, retryNonce
  }), [accountId, sessionId, messageId, isHermes, path, name, mimeType, imageId, mediaKind, kind, retryNonce])
  const [proxySrc, setProxySrc] = useState<{ source: typeof source; url: string }>()
  const [failedSource, setFailedSource] = useState<typeof source>()
  const [proxySource, setProxySource] = useState<typeof source>()
  const useProxy = !directSrc || proxySource === source
  const failed = failedSource === source || (useProxy && !accountId)
  const src = failed ? null : useProxy
    ? (proxySrc?.source === source ? proxySrc.url : null)
    : directSrc

  useEffect(() => {
    const { accountId: owner, sessionId: sess, messageId: msgId, isHermes: hermesMode, part: media, kind: mediaType } = source
    if (!useProxy || !owner) return
    let cancelled = false
    let objectUrl: string | null = null
    void (async () => {
      try {
        const fetched = await fetchPlatformMediaBytes(media, {
          accountId: owner,
          sessionId: sess,
          messageId: msgId,
          isHermes: hermesMode
        })
        if (cancelled) return
        if (!fetched?.dataBase64) {
          setFailedSource(source)
          return
        }
        const mt = (fetched.mimeType || media.mimeType || '').toLowerCase()
        const fallbackMime = mediaType === 'audio' ? 'audio/mpeg' : 'video/mp4'
        const effectiveMime = mt.startsWith(`${mediaType}/`) ? mt : fallbackMime
        const blob = new Blob([base64ToBytes(fetched.dataBase64)], { type: effectiveMime })
        objectUrl = URL.createObjectURL(blob)
        setProxySrc({ source, url: objectUrl })
      } catch {
        if (!cancelled) setFailedSource(source)
      }
    })()
    return () => {
      cancelled = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [source, useProxy])

  const filename =
    part.name ||
    (!isHttp(part.path) ? part.path.split('/').pop() : undefined) ||
    (kind === 'audio' ? 'audio.mp3' : 'video.mp4')

  const handleMediaError = () => {
    if (src && isHttp(src) && !useProxy && accountId) {
      setProxySource(source)
    } else {
      setFailedSource(source)
    }
  }

  if (src) {
    return (
      <div className="px-2.5 py-2">
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-ink">
            {kind === 'video' ? (
              <Film className="size-3.5 shrink-0 text-accent-600" aria-hidden />
            ) : (
              <Music className="size-3.5 shrink-0 text-accent-600" aria-hidden />
            )}
            <span className="max-w-56 truncate">{filename}</span>
          </span>
          <span className="flex shrink-0 items-center gap-1">
            {onOpen && (
              <button
                type="button"
                onClick={onOpen}
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-accent-600 hover:bg-active"
                title={t('放大预览')}
              >
                <Maximize2 className="size-3" /> {t('打开')}
              </button>
            )}
            <button
              type="button"
              disabled={downloadBusy}
              onClick={() => onDownload ? onDownload() : saveDataOrUrlToDisk(src, filename, part.mimeType)}
              className="inline-flex shrink-0 items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-ink-secondary hover:bg-active hover:text-ink disabled:opacity-50"
              title={t('下载保存')}
            >
              <Download className="size-3" /> {downloadBusy ? t('下载中…') : downloaded ? t('已下载') : t('保存')}
            </button>
          </span>
        </div>
        {kind === 'audio' ? (
          <audio controls preload="metadata" src={src} onError={handleMediaError} className="w-full max-w-md" />
        ) : (
          <video
            controls
            playsInline
            preload="metadata"
            src={src}
            onError={handleMediaError}
            className="max-h-72 w-full max-w-md rounded-lg bg-black"
          />
        )}
      </div>
    )
  }
  return (
    <div className="flex items-center gap-2 px-2.5 py-2 text-[12px]">
      <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-50 text-accent-600">
        {kind === 'video' ? <Film className="size-4" aria-hidden /> : <Music className="size-4" aria-hidden />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block max-w-56 truncate font-medium text-ink">{filename}</span>
        <span className="block truncate text-caption text-ink-muted" title={part.path}>
          {failed ? t('Preview unavailable') : t('Loading preview…')}
        </span>
      </span>
      {failed && accountId && (
        <button
          type="button"
          onClick={() => setRetryNonce((n) => n + 1)}
          className="shrink-0 rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-accent-600 hover:bg-active"
        >
          {t('重试')}
        </button>
      )}
      {onDownload && (
        <button
          type="button"
          disabled={downloadBusy}
          onClick={onDownload}
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-accent-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-accent-700 disabled:opacity-50"
        >
          <Download className="size-3" /> {downloadBusy ? t('下载中…') : downloaded ? t('已下载') : t('下载')}
        </button>
      )}
    </div>
  )
}

const mediaDownloadKey = (part: ChatMediaPart) => part.path?.trim() || part.name || 'part'

export const MediaPreview = memo(function MediaPreview({
  parts,
  accountId,
  onOpenDoc,
  resizable,
  sessionId,
  messageId,
  alignEnd
}: {
  parts: ChatMediaPart[]
  accountId?: string
  resizable?: boolean
  sessionId?: string
  messageId?: string
  alignEnd?: boolean
  onOpenDoc?: (target: NativeDocumentTarget) => void
}) {
  const t = useT()
  const downloads = useChatDownloads()
  if (!parts.length) return null

  const handleDirectDownload = (part: ChatMediaPart) => downloads.download(mediaDownloadKey(part), async () => {
    const rawPath = (part.path || '').trim()
    if (resizable && accountId && sessionId && !sessionId.startsWith('draft_') &&
        (hermesGatewayChatFilePath(rawPath) || (messageId && hermesAssistantFilePath(rawPath)))) {
      return downloadHermesChatFile(accountId, sessionId, rawPath, messageId)
    }
    const fetched = await fetchPlatformMediaBytes(part, {
      accountId,
      sessionId,
      messageId,
      isHermes: Boolean(resizable)
    })
    if (!fetched) throw new Error(t('附件无法下载'))

    const dataBase64 = fetched.dataBase64 || ''
    const mimeType = fetched.mimeType || part.mimeType || 'application/octet-stream'
    const filename =
      fetched.filename ||
      part.name ||
      (!rawPath.startsWith('data:') ? rawPath.split('/').pop() : undefined) ||
      'attachment'
    const src = rawPath.startsWith('data:') ? rawPath : `data:${mimeType};base64,${dataBase64}`
    return downloadAttachment(src, filename)
  })
  const downloadError = parts.map(part => downloads.files.get(mediaDownloadKey(part))?.error).find(Boolean)

  const allImages = parts.length >= 2 && parts.every((p) => looksLikeImage(p))

  return (
    <>
      <ul
        className={cn(
          'mb-1.5 max-w-[78%] gap-1.5',
          allImages && !resizable ? 'grid grid-cols-2' : cn('flex flex-col', alignEnd ? 'ml-auto items-end' : 'items-start')
        )}
        aria-label={t('Media')}
      >
      {parts.map((part) => {
        if (part.path.startsWith('hermes-file:')) {
          return <li key={part.path} className="max-w-full rounded-xl border border-line bg-surface px-3 py-2 text-xs">
            <span className="block truncate font-medium text-ink">{part.name || t('附件')}</span>
            <span className="text-ink-secondary">{t('网关仅返回了文件 ID，无法预览或下载。')}</span>
          </li>
        }
        const inline = inlineMediaBytes(part)
        const isHttpUrl = isHttp(part.path)
        const activeSession = Boolean(sessionId && !sessionId.startsWith('draft_'))
        const chatFile = Boolean(resizable && activeSession &&
          (hermesGatewayChatFilePath(part.path) || (messageId && hermesAssistantFilePath(part.path))))
        const subtitle = isHttpUrl
          ? part.mimeType || t('外部链接')
          : chatFile ? part.mimeType || t('会话附件') : inline ? inline.mimeType : part.path
        const key = part.path || part.name || 'part'
        const downloadStatus = downloads.files.get(mediaDownloadKey(part))
        const canPreview = Boolean(onOpenDoc && (inline || (accountId && chatFile)))
        const canDownload = Boolean(
          (chatFile && accountId) ||
          inline
        )
        const openFile = () => {
          if (isHttpUrl) {
            window.open(part.path, '_blank', 'noopener,noreferrer')
            return
          }
          if (!onOpenDoc) return
          if (inline) {
            onOpenDoc({ accountId: accountId ?? '', title: part.name || t('附件'), mimeType: inline.mimeType, dataBase64: inline.dataBase64 })
            return
          }
          if (!accountId || !chatFile) return
          onOpenDoc({
            accountId,
            title: part.name || (!isHttpUrl ? part.path.split('/').pop() : undefined) || 'Document',
            path: part.path,
            mimeType: part.mimeType,
            platformId: chatFile ? 'hermes' : undefined,
            sessionId: chatFile ? sessionId : undefined,
            replyId: chatFile ? messageId : undefined
          })
        }
        const isAudio = looksLikeAudio(part)
        const isVideo = looksLikeVideo(part)
        if ((chatFile || inline) && !looksLikeImage(part) && !isAudio && !isVideo) {
          const name = part.name || (!inline && part.path.split('/').at(-1)) || t('附件')
          return <li key={key} className="max-w-full">
            <ChatFileCard name={name} sizeLabel={part.sizeLabel} open={canPreview ? openFile : undefined}
              download={() => void handleDirectDownload(part)} downloadDisabled={!canDownload}
              busy={downloadStatus?.busy} downloaded={downloadStatus?.downloaded} />
          </li>
        }
        return (
          <li
            key={key}
            className={resizable && looksLikeImage(part) ? 'max-w-full'
              : 'overflow-hidden rounded-xl border border-line bg-surface shadow-soft'}
          >
            {looksLikeImage(part) ? (
              <WorkspaceImage part={part} accountId={accountId} resizable={resizable} sessionId={sessionId} messageId={messageId} alignEnd={alignEnd} />
            ) : isAudio || isVideo ? (
              <WorkspaceAV
                part={part}
                accountId={accountId}
                sessionId={sessionId}
                messageId={messageId}
                isHermes={Boolean(resizable)}
                kind={isAudio ? 'audio' : 'video'}
                onDownload={canDownload ? () => void handleDirectDownload(part) : undefined}
                downloadBusy={downloadStatus?.busy}
                downloaded={downloadStatus?.downloaded}
                onOpen={canPreview ? openFile : undefined}
              />
            ) : (
              <div className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[12px]">
                <button
                  type="button"
                  disabled={!canPreview && !isHttpUrl}
                  onClick={openFile}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left hover:opacity-85"
                >
                  <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-accent-50 text-accent-600">
                    <FileText className="size-4" aria-hidden />
                  </span>
                  <span className="min-w-0">
                    <span className="block max-w-56 truncate font-medium text-ink">
                      {part.name || part.path}
                    </span>
                    <span className="block truncate text-caption text-ink-muted" title={subtitle}>
                      {subtitle}
                    </span>
                  </span>
                </button>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    disabled={!canPreview && !isHttpUrl}
                    onClick={openFile}
                    className="inline-flex items-center gap-1 rounded-full bg-hover px-2 py-0.5 text-[11px] font-medium text-accent-600 hover:bg-active"
                  >
                    <Maximize2 className="size-3" /> {isHttpUrl ? t('打开链接') : t('预览')}
                  </button>
                  {!isHttpUrl && <button
                    type="button"
                    disabled={!canDownload || downloadStatus?.busy}
                    onClick={() => void handleDirectDownload(part)}
                    className="inline-flex items-center gap-1 rounded-full bg-accent-600 px-2.5 py-0.5 text-[11px] font-medium text-white hover:bg-accent-700 disabled:opacity-50"
                  >
                    <Download className="size-3" /> {downloadStatus?.busy ? t('下载中…') : downloadStatus?.downloaded ? t('已下载') : t('下载')}
                  </button>}
                </div>
              </div>
            )}
          </li>
        )
      })}
      </ul>
      {downloadError && <p role="alert" className="mb-1.5 text-[12px] text-status-error-ink">{t(downloadError)}</p>}
    </>
  )
})

export const UserAttachmentItem = memo(function UserAttachmentItem({
  file,
  resizable,
  apiKeyMode,
  onOpenDoc
}: {
  apiKeyMode?: boolean
  file: NonNullable<ChatMessage['attachments']>[number]
  resizable?: boolean
  onOpenDoc?: (target: NativeDocumentTarget) => void
}) {
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [preview, setPreview] = useState(false)
  const isImage = file.mimeType.startsWith('image/') && Boolean(file.dataBase64)
  const isVideo = file.mimeType.startsWith('video/') && Boolean(file.dataBase64)
  const isAudio = file.mimeType.startsWith('audio/') && Boolean(file.dataBase64)

  const imageUrl = useBase64BlobUrl(file.dataBase64, file.mimeType, isImage)
  const avUrl = useBase64BlobUrl(file.dataBase64, file.mimeType, isVideo || isAudio)
  const [brokenMedia, setBrokenMedia] = useState<string>()
  const downloads = useChatDownloads()
  const scopeNotice = apiKeyMode && apiFileNotice(file)
  const fileNotice = scopeNotice && <p className="text-xs text-ink-muted">{scopeNotice}</p>
  const downloadKey = `attachment:${file.id}`
  const downloadStatus = downloads.files.get(downloadKey)
  if (isImage && imageUrl) {
    if (resizable) return (
      <li className="max-w-full">
        <ResizableChatImage alignEnd src={imageUrl} alt={file.name} filename={file.name} mimeType={file.mimeType} className="group/img border border-line bg-surface">
          <ChatImageActions src={imageUrl} filename={file.name} mimeType={file.mimeType} />
        </ResizableChatImage>
      </li>
    )
    return (
      <>
        <li className="overflow-hidden rounded-xl border border-line bg-surface shadow-soft">
          <button
            type="button"
            onClick={() => setLightboxOpen(true)}
            className="block cursor-zoom-in"
            title={file.name}
          >
            <img src={imageUrl} alt={file.name} className="max-h-56 max-w-64 object-contain" />
          </button>
        </li>
        {lightboxOpen && (
          <ImageLightbox
            src={imageUrl}
            alt={file.name}
            filename={file.name}
            mimeType={file.mimeType}
            onClose={() => setLightboxOpen(false)}
          />
        )}
      </>
    )
  }

  if ((isVideo || isAudio) && avUrl && brokenMedia !== avUrl) {
    return (
      <li className="overflow-hidden rounded-xl border border-line bg-surface px-2.5 py-2 shadow-soft">
        <div className="mb-1 flex items-center justify-between gap-2">
          <span title={file.name} className="truncate text-[12px] font-medium text-ink">{file.name}</span>
          <Button size="sm" onClick={() => saveDataOrUrlToDisk(avUrl, file.name, file.mimeType)}>{t('另存为')}</Button>
        </div>
        {fileNotice}
        {isVideo ? (
          <video controls playsInline preload="metadata" src={avUrl} onError={() => setBrokenMedia(avUrl)} className="max-h-56 w-full max-w-sm rounded-lg bg-black" />
        ) : (
          <audio controls preload="metadata" src={avUrl} onError={() => setBrokenMedia(avUrl)} className="w-64 max-w-full" />
        )}
      </li>
    )
  }

  const data = file.dataBase64
  const openAttachmentDoc = () => {
    if (!data) return
    const target: NativeDocumentTarget = {
      accountId: '',
      title: file.name,
      mimeType: file.mimeType,
      size: file.size,
      dataBase64: data
    }
    if (onOpenDoc) onOpenDoc(target)
    else setPreview(true)
  }
  const previewDialog = preview && data && (
    <Suspense fallback={null}>
      <LazyNativeDocumentDialog
        target={{
          accountId: '',
          title: file.name,
          mimeType: file.mimeType,
          size: file.size,
          dataBase64: data
        }}
        onClose={() => setPreview(false)}
      />
    </Suspense>
  )
  const playbackFailure = brokenMedia && avUrl === brokenMedia && <span role="status" className="text-xs text-ink-muted">{t('无法播放，可另存为')}</span>

  if (resizable) {
    const download = () => downloads.download(downloadKey, () =>
      downloadAttachment(`data:${file.mimeType || 'application/octet-stream'};base64,${data}`, file.name))
    return <li className="max-w-full">
      <ChatFileCard name={file.name} sizeLabel={formatBytes(file.size)}
        open={data ? openAttachmentDoc : undefined}
        download={data ? () => void download() : undefined} busy={downloadStatus?.busy} downloaded={downloadStatus?.downloaded} />
      {fileNotice}
      {playbackFailure}
      {downloadStatus?.error && <p role="alert" className="text-xs text-status-error-ink">{t(downloadStatus.error)}</p>}
      {previewDialog}
    </li>
  }

  return (
    <li className="flex max-w-full flex-wrap items-center gap-2 rounded-xl border border-line bg-surface py-1.5 pr-3 pl-2 shadow-soft">
      <span className="grid size-7 place-items-center rounded-lg bg-accent-50 text-accent-600">
        {file.mimeType.startsWith('image/') ? (
          <ImageIcon className="size-4" aria-hidden />
        ) : file.mimeType.startsWith('video/') ? (
          <Film className="size-4" aria-hidden />
        ) : file.mimeType.startsWith('audio/') ? (
          <Music className="size-4" aria-hidden />
        ) : (
          <FileText className="size-4" aria-hidden />
        )}
      </span>
      <span className="min-w-0">
        <span title={file.name} className="block max-w-48 truncate text-ui font-medium">{file.name}</span>
        <span className="block text-caption text-ink-muted">{formatBytes(file.size)}</span>
      </span>
      {playbackFailure}
      {data && <>
        <Button size="sm" onClick={openAttachmentDoc}>{t('打开')}</Button>
        <Button size="sm" onClick={() => saveDataOrUrlToDisk(`data:${file.mimeType || 'application/octet-stream'};base64,${data}`, file.name, file.mimeType)}>{t('另存为')}</Button>
        {previewDialog}
      </>}
    </li>
  )
})
