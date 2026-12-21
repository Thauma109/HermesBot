import { createContext, lazy, memo, Suspense, useContext, useEffect, useState, type ComponentType } from 'react'
import { Check, Copy, Download, Image as ImageIcon, ZoomIn } from 'lucide-react'
import {
  hermesGatewayImagePath,
  hermesMediaDirectiveSource,
  inferHermesFileMime,
  isHermesHttpsImage,
  isHermesImageData
} from '@shared/hermesChatImages'
import { useHermesChatImage } from '@/hooks/useHermesChatImage'
import { t, useT } from '@/lib/i18n'
import { downloadHermesChatFile } from '@/services/hermesChatFile'
import { useChatDownloads } from './chatDownloads'
import { ChatFileCard } from './ChatFileCard'
import { saveDataOrUrlToDisk } from './chatImageFiles'
import { ImageLightbox } from './ImageLightbox'
import { ResizableChatImage } from './ResizableChatImage'

export type HermesImageScope = {
  accountId: string
  sessionId?: string
  messageId?: string
  onOpenFile?: (path: string, label: string) => void
}
export type StudyReply = { messageId: string; references: Set<string> }
export const HermesImages = createContext<(HermesImageScope & { studyReply?: StudyReply }) | undefined>(undefined)

export const codeFence = (line: string) => /^\s*(`{3,}|~{3,})(.*)$/.exec(line)

export const closesCodeFence = (line: string, opener: string) => {
  const fence = codeFence(line)
  return !!fence && fence[1]![0] === opener[0] && fence[1]!.length >= opener.length && !fence[2]?.trim()
}

export function formatHermesImageDirectives(text: string): string {
  if (!text.includes('MEDIA:') && !/media:/i.test(text)) return text
  let fence: string | undefined
  return text.split('\n').map(line => {
    const marker = codeFence(line)?.[1]
    if (marker) {
      if (!fence) fence = marker
      else if (closesCodeFence(line, fence)) fence = undefined
      return line
    }
    if (fence || /^(?: {4}|\t)/.test(line)) return line
    let prefix = ''
    let body = line
    if (!/^\s*MEDIA:/i.test(line)) {
      const nested = /^(\s*(?:(?:>\s*)+|(?:[-*•]|\d+\.)\s+))(.*)$/.exec(line)
      if (!nested || !/^\s*MEDIA:/i.test(nested[2]!)) return line
      prefix = nested[1]!
      body = nested[2]!
    }
    const source = hermesMediaDirectiveSource(body)
    if (!source) return line
    if (!hermesGatewayImagePath(source) && !(isHermesHttpsImage(source) && /\.(?:png|jpe?g|gif|webp|avif|bmp)(?:[?#]|$)/i.test(source))) return line
    return `${prefix}![${t('图片')}](${source.replaceAll(')', '%29').replaceAll('(', '%28')})`
  }).join('\n')
}

export function ChatMarkdownImage({ source, alt, gatewayFile = false, resizable = false }: { source: string; alt: string; gatewayFile?: boolean; resizable?: boolean }) {
  const scope = useContext(HermesImages)
  const path = gatewayFile && scope ? hermesGatewayImagePath(source) : undefined
  const image = useHermesChatImage(scope?.accountId, scope?.sessionId, path ? source : undefined, scope?.messageId)
  if (!gatewayFile && (!scope || isHermesHttpsImage(source) || isHermesImageData(source))) {
    return <InlineMarkdownImage key={source} src={source} source={source} alt={alt} resizable={resizable} />
  }
  if (image.src) return <InlineMarkdownImage key={source} src={image.src} source={source} alt={alt} onRetry={image.retry} resizable={resizable} />
  if (gatewayFile && !scope) return <span className="text-ink-secondary">{alt || source}</span>
  const canLoad = Boolean(path && scope?.sessionId)
  const loading = canLoad && !image.failed
  return <span className="my-1 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-xs text-ink-secondary">
    <ImageIcon className="size-3.5" aria-hidden />
    {alt || source.split('/').pop()} · {loading ? t('加载图片…') : t('图片无法预览')}
    {canLoad && !loading && <button type="button" className="ml-1 rounded px-1 py-0.5 hover:bg-hover"
      onClick={image.retry}>{t('重试图片')}</button>}
  </span>
}

export function ChatFileDownload({ source, name, messageId, inline = false }: { source: string; name: string; messageId?: string; inline?: boolean }) {
  const scope = useContext(HermesImages)
  const downloads = useChatDownloads()
  const downloadStatus = downloads.files.get(source.trim())
  const sessionId = scope?.sessionId
  const hasSession = Boolean(scope?.accountId && sessionId && !sessionId.startsWith('draft_'))
  const canOpen = Boolean(hasSession && scope?.onOpenFile)
  const download = () => {
    if (!hasSession || !sessionId || !scope?.accountId) return
    return downloads.download(source.trim(), () =>
      downloadHermesChatFile(scope.accountId, sessionId, source, messageId ?? scope.messageId))
  }
  return <span className={inline ? 'my-0.5 inline-block max-w-full align-middle' : 'my-1.5 block max-w-full'}>
    <ChatFileCard
      name={name}
      open={canOpen ? () => scope?.onOpenFile?.(source, name) : undefined}
      download={() => void download()}
      downloadDisabled={!hasSession}
      busy={downloadStatus?.busy}
      downloaded={downloadStatus?.downloaded}
    />
    {downloadStatus?.error && <span role="alert" className="mt-1 block text-xs text-status-error">{t(downloadStatus.error)}</span>}
  </span>
}

export function ExternalMediaFile({ source, name, inline = false }: { source: string; name: string; inline?: boolean }) {
  return <span className={inline ? 'my-0.5 inline-block max-w-full align-middle' : 'my-1.5 block max-w-full'}>
    <ChatFileCard name={name} open={() => window.open(source, '_blank', 'noopener,noreferrer')} />
  </span>
}

export function StudyMarkdownFile({ path }: { path: string }) {
  const reply = useContext(HermesImages)?.studyReply
  if (!reply?.references.has(path)) return <code className="rounded bg-[color-mix(in_srgb,currentColor_12%,transparent)] px-1 py-0.5 font-mono text-[0.9em]">{path}</code>
  return <ChatFileDownload source={path} name={path.split('/').at(-1)!} messageId={reply.messageId} inline />
}

function extractImagePathName(value: string | undefined): string | undefined {
  if (!value || value.startsWith('data:') || value.startsWith('blob:')) return undefined
  const raw = value.split(/[?#]/, 1)[0]?.split('/').pop()?.trim()
  if (!raw) return undefined
  try { return decodeURIComponent(raw) } catch { return raw }
}

function InlineMarkdownImage({ src, source, alt, onRetry, resizable }: { src: string; source?: string; alt: string; onRetry?: () => void; resizable?: boolean }) {
  const [zoomed, setZoomed] = useState(false)
  const [failed, setFailed] = useState(false)

  const pathName = extractImagePathName(source) || extractImagePathName(src)
  const mimeFromData = src.startsWith('data:') ? /^data:([^;,]+)/i.exec(src)?.[1] : undefined
  const mimeType = mimeFromData || (pathName ? inferHermesFileMime(pathName) : undefined)
  const trimmedAlt = alt.trim()
  const isDefaultAlt = trimmedAlt === '图片' || trimmedAlt === t('图片')
  const filename =
    (trimmedAlt && !isDefaultAlt && /\.[a-z0-9]{1,8}$/i.test(trimmedAlt) ? trimmedAlt : undefined) ||
    pathName ||
    (trimmedAlt && !isDefaultAlt ? trimmedAlt : undefined) ||
    'image.png'

  const saveImage = () => {
    saveDataOrUrlToDisk(src, filename, mimeType)
  }

  if (failed) {
    return (
      <span className="my-1 inline-flex items-center gap-1.5 rounded-lg border border-line bg-surface px-2.5 py-1 text-[12px] text-ink-secondary">
        <ImageIcon className="size-3.5 text-ink-muted" aria-hidden />
        <a href={/^https?:\/\//i.test(src) || isHermesImageData(src) ? src : undefined} target="_blank" rel="noreferrer" className="max-w-60 truncate underline">
          {alt || filename}
        </a>
        <span>{t('图片无法预览')}</span>
        <button type="button" className="ml-1 rounded px-1 py-0.5 hover:bg-hover" onClick={() => { setFailed(false); onRetry?.() }}>{t('重试图片')}</button>
      </span>
    )
  }

  if (resizable) {
    return <ResizableChatImage src={src} alt={alt} filename={filename} mimeType={mimeType} referrerPolicy="no-referrer" loading="lazy" decoding="async"
      onError={() => setFailed(true)} className="group/img my-1.5 border border-line bg-sunken/30">
      <button type="button" onClick={saveImage} title={t('保存图片')}
        className="absolute top-2 right-2 grid size-7 place-items-center rounded-full bg-black/55 text-white opacity-0 transition-opacity focus-visible:opacity-100 group-hover/img:opacity-100">
        <Download className="size-3.5" />
      </button>
    </ResizableChatImage>
  }

  return (
    <>
      <span className="group/mdimg relative my-1.5 inline-block max-w-full overflow-hidden rounded-xl border border-line bg-sunken/30 align-top">
        <button
          type="button"
          onClick={() => setZoomed(true)}
          className="block cursor-zoom-in"
          title={t('点击放大查看')}
        >
          <img
            src={src}
            alt={alt}
            referrerPolicy="no-referrer"
            loading="lazy"
            decoding="async"
            onError={() => setFailed(true)}
            className="max-h-72 max-w-full object-contain"
          />
        </button>
        <span className="pointer-events-none absolute top-2 right-2 flex items-center gap-1 opacity-0 transition-opacity focus-within:opacity-100 group-hover/mdimg:opacity-100">
          <button
            type="button"
            onClick={() => setZoomed(true)}
            title={t('放大查看')}
            className="pointer-events-auto grid size-7 place-items-center rounded-full border-[0.5px] border-white/15 bg-black/55 text-white group-hover/mdimg:backdrop-blur-md group-focus-within/mdimg:backdrop-blur-md hover:bg-black/75"
          >
            <ZoomIn className="size-3.5" />
          </button>
          <button
            type="button"
            onClick={saveImage}
            title={t('保存图片')}
            className="pointer-events-auto grid size-7 place-items-center rounded-full border-[0.5px] border-white/15 bg-black/55 text-white group-hover/mdimg:backdrop-blur-md group-focus-within/mdimg:backdrop-blur-md hover:bg-black/75"
          >
            <Download className="size-3.5" />
          </button>
        </span>
      </span>
      {zoomed && <ImageLightbox src={src} alt={alt} filename={filename} mimeType={mimeType} onClose={() => setZoomed(false)} />}
    </>
  )
}

export function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const t = useT()
  const [state, setState] = useState<'copied' | 'failed'>()

  useEffect(() => {
    if (!state) return
    const timeout = setTimeout(() => setState(undefined), 1800)
    return () => clearTimeout(timeout)
  }, [state])

  const onCopy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      setState('copied')
    } catch {
      setState('failed')
    }
  }

  return (
    <div className="my-2 overflow-hidden rounded-xl border-[0.5px] border-ink/10 bg-surface">
      <div className="flex items-center justify-between border-b-[0.5px] border-ink/8 bg-sunken/40 px-3 py-1.5 text-[11px] text-ink-muted">
        <span className="font-mono lowercase">{lang || 'code'}</span>
        <button
          type="button"
          onClick={() => void onCopy()}
          aria-label={t('Copy code')}
          title={t('Copy code')}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
        >
          {state === 'copied' ? <Check className="size-3 text-status-online" /> : <Copy className="size-3" />}
          <span aria-live="polite">{t(state === 'copied' ? 'Copied' : state === 'failed' ? 'Could not copy' : 'Copy code')}</span>
        </button>
      </div>
      <pre className="overflow-x-auto overscroll-x-contain px-3 py-2.5 font-mono text-[12.5px] leading-[1.55] text-ink">
        <code>{code}</code>
      </pre>
    </div>
  )
}

const RenderMath = lazy<ComponentType<{ source: string; original: string; display: boolean }>>(() =>
  import('./RenderMath').catch(() => ({
    default: ({ original }: { original: string }) => <>{original}</>
  }))
)

export const MathFormula = memo(function MathFormula(props: { source: string; original: string; display: boolean }) {
  return <Suspense fallback={props.original}><RenderMath {...props} /></Suspense>
})
