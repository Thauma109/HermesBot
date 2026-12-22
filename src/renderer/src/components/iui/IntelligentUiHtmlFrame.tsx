import { memo, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { Check, Code2, Copy, Maximize2, Minimize2, RotateCw } from 'lucide-react'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { useT } from '@/lib/i18n'
import { useClipboardFeedback } from '@/hooks/useClipboardFeedback'
import { usePrefsStore } from '@/store/prefsStore'

const MIN_FRAME_HEIGHT = 120
const DEFAULT_FRAME_HEIGHT = 260
const MAX_FRAME_HEIGHT = 680
const EXPANDED_FRAME_HEIGHT = 960
const HERMES_IUI_SANDBOX_URL = 'hermes-iui://sandbox/frame'

const SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'"

const DARK_SCHEME_QUERY = '(prefers-color-scheme: dark)'

function readSystemDarkMode(): boolean {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return window.matchMedia(DARK_SCHEME_QUERY).matches
  }
  if (typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark') {
    return true
  }
  return false
}

function subscribeSystemDarkMode(listener: () => void): () => void {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return () => {}
  const media = window.matchMedia(DARK_SCHEME_QUERY)
  if (typeof media.addEventListener === 'function') {
    media.addEventListener('change', listener)
    return () => media.removeEventListener('change', listener)
  }
  return () => {}
}

function useSystemDarkMode(): boolean {
  return useSyncExternalStore(subscribeSystemDarkMode, readSystemDarkMode, () => false)
}

function resolveDarkMode(themePref: 'system' | 'light' | 'dark', systemDark: boolean): boolean {
  if (themePref === 'dark') return true
  if (themePref === 'light') return false
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    return systemDark
  }
  if (typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark') return true
  return systemDark
}

export interface IuiProtocolFrameWindow {
  postMessage: (message: unknown, targetOrigin: string) => void
}

export interface IuiProtocolHandshake {
  reset: () => void
  markReady: (frameWindow: IuiProtocolFrameWindow | null | undefined) => void
  postRenderIfReady: (
    currentWindow: IuiProtocolFrameWindow | null | undefined,
    renderKey: string,
    payload: unknown
  ) => boolean
  isReadyFor: (currentWindow: IuiProtocolFrameWindow | null | undefined) => boolean
}

/**
 * Tracks protocol-sandbox iframe readiness by exact contentWindow identity so remounting
 * an iframe (e.g. clicking "Reset Sandbox" or updating streamed code) never posts a render
 * payload into an unready about:blank window and never poisons the deduplication key.
 */
export function createIuiProtocolHandshake(): IuiProtocolHandshake {
  let readyWindow: IuiProtocolFrameWindow | null = null
  let renderedWindow: IuiProtocolFrameWindow | null = null
  let lastRenderedKey = ''

  return {
    reset() {
      readyWindow = null
      renderedWindow = null
      lastRenderedKey = ''
    },
    markReady(frameWindow) {
      if (!frameWindow) return
      if (readyWindow !== frameWindow) {
        readyWindow = frameWindow
        if (renderedWindow !== frameWindow) {
          renderedWindow = null
          lastRenderedKey = ''
        }
      }
    },
    postRenderIfReady(currentWindow, renderKey, payload) {
      if (!currentWindow || currentWindow !== readyWindow) return false
      if (renderedWindow === currentWindow && lastRenderedKey === renderKey) return false
      try {
        renderedWindow = currentWindow
        lastRenderedKey = renderKey
        currentWindow.postMessage(payload, '*')
        return true
      } catch {
        renderedWindow = null
        lastRenderedKey = ''
        return false
      }
    },
    isReadyFor(currentWindow) {
      return Boolean(currentWindow && currentWindow === readyWindow)
    }
  }
}

function themeCssVars(dark: boolean): Record<string, string> {
  if (dark) {
    return {
      '--bg': '#141416',
      '--surface': '#1c1c1f',
      '--sunken': '#26262a',
      '--ink': '#f2f2f5',
      '--ink-secondary': 'rgba(242, 242, 245, 0.72)',
      '--ink-muted': 'rgba(242, 242, 245, 0.54)',
      '--line': 'rgba(242, 242, 245, 0.12)',
      '--line-strong': 'rgba(242, 242, 245, 0.22)',
      '--accent': '#4d9bff',
      '--accent-soft': 'rgba(77, 155, 255, 0.16)',
      '--positive': '#14c16f',
      '--warning': '#f59312',
      '--danger': '#f04e59'
    }
  }
  return {
    '--bg': '#fcfcfc',
    '--surface': '#ffffff',
    '--sunken': '#efefef',
    '--ink': '#1c1c1c',
    '--ink-secondary': 'rgba(28, 28, 28, 0.68)',
    '--ink-muted': 'rgba(28, 28, 28, 0.54)',
    '--line': 'rgba(28, 28, 28, 0.10)',
    '--line-strong': 'rgba(28, 28, 28, 0.18)',
    '--accent': '#1680f3',
    '--accent-soft': 'rgba(22, 128, 243, 0.12)',
    '--positive': '#17784f',
    '--warning': '#95620a',
    '--danger': '#c32f37'
  }
}

function normalizeHtmlFragment(raw: string): { headStyles: string; bodyHtml: string } {
  const trimmed = raw.trim()
  if (!/<(?:!doctype|html|head|body)\b/i.test(trimmed)) {
    return { headStyles: '', bodyHtml: raw }
  }
  const styles: string[] = []
  const headMatch = /<head\b[^>]*>([\s\S]*?)<\/head>/i.exec(trimmed)
  if (headMatch?.[1]) {
    const styleRe = /<style\b[^>]*>[\s\S]*?<\/style>/gi
    let m: RegExpExecArray | null
    while ((m = styleRe.exec(headMatch[1]))) {
      styles.push(m[0])
    }
  }
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(trimmed)
  const bodyHtml = bodyMatch
    ? bodyMatch[1]!
    : trimmed
        .replace(/<!doctype\b[^>]*>/gi, '')
        .replace(/<\/?(?:html|head|body)\b[^>]*>/gi, '')
        .replace(/<meta\b[^>]*>/gi, '')
        .replace(/<title\b[^>]*>[\s\S]*?<\/title>/gi, '')
  return { headStyles: styles.join('\n'), bodyHtml }
}

export function buildIntelligentUiHtmlSrcDoc(html: string, frameId: string, dark: boolean): string {
  const vars = themeCssVars(dark)
  const varCss = Object.entries(vars)
    .map(([k, v]) => `${k}:${v}`)
    .join(';')
  const safeFrameId = JSON.stringify(frameId)
  const { headStyles, bodyHtml } = normalizeHtmlFragment(html)
  // Escape closing script tags inside user HTML shouldn't touch our head bootstrap; we inject head first.
  return `<!doctype html>
<html lang="en" style="color-scheme:${dark ? 'dark' : 'light'}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="${SANDBOX_CSP}" />
<style>
:root { ${varCss}; }
*, *::before, *::after { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: transparent;
  color: var(--ink);
  font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', ui-sans-serif, sans-serif;
  font-size: 13.5px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
body { padding: 14px; overflow-x: auto; }
#hermes-iui-root { width: 100%; }
button, input, select {
  font: inherit;
  color: var(--ink);
}
button {
  background: var(--sunken);
  border: 1px solid var(--line);
  border-radius: 8px;
  padding: 5px 10px;
  cursor: pointer;
}
button:hover { border-color: var(--line-strong); }
input[type="range"] { accent-color: var(--accent); }
</style>
${headStyles}
<script>
(function() {
  var FRAME_ID = ${safeFrameId};
  function postHeight() {
    try {
      var root = document.getElementById('hermes-iui-root');
      var h = root
        ? Math.ceil(Math.max(root.getBoundingClientRect().height, root.scrollHeight)) + 28
        : Math.max(
            document.documentElement ? document.documentElement.scrollHeight : 0,
            document.body ? document.body.scrollHeight : 0
          );
      window.parent.postMessage({ type: 'hermes-iui:resize', id: FRAME_ID, height: h }, '*');
    } catch (e) {}
  }
  window.hermesUI = {
    sendPrompt: function(text) {
      if (typeof text !== 'string' || !text.trim()) return;
      try {
        window.parent.postMessage({ type: 'hermes-iui:prompt', id: FRAME_ID, text: text.trim().slice(0, 2000) }, '*');
      } catch (e) {}
    },
    resize: postHeight
  };
  window.addEventListener('message', function(ev) {
    var data = ev && ev.data;
    if (!data || data.type !== 'hermes-iui:theme' || data.id !== FRAME_ID) return;
    document.documentElement.style.colorScheme = data.dark ? 'dark' : 'light';
    if (data.tokens && typeof data.tokens === 'object') {
      Object.keys(data.tokens).forEach(function(k) {
        document.documentElement.style.setProperty(k, data.tokens[k]);
      });
    }
  });
  window.addEventListener('load', function() {
    postHeight();
    setTimeout(postHeight, 120);
    var target = document.getElementById('hermes-iui-root') || document.body;
    if (typeof ResizeObserver !== 'undefined' && target) {
      new ResizeObserver(postHeight).observe(target);
    }
  });
  document.addEventListener('DOMContentLoaded', postHeight);
})();
</script>
</head>
<body>
<div id="hermes-iui-root">
${bodyHtml}
</div>
</body>
</html>`
}

export const IntelligentUiHtmlFrame = memo(function IntelligentUiHtmlFrame({
  code,
  closed = true,
  onSendPrompt
}: {
  code: string
  closed?: boolean
  onSendPrompt?: (prompt: string) => void
}) {
  const t = useT()
  const rawId = useId()
  const frameId = useMemo(() => `iui-${rawId.replace(/[^a-zA-Z0-9_-]/g, '')}`, [rawId])
  const themePref = usePrefsStore((s) => s.theme)
  const systemDark = useSystemDarkMode()
  const dark = resolveDarkMode(themePref, systemDark)
  const initialDarkRef = useRef(dark)
  const iframeRef = useRef<HTMLIFrameElement | null>(null)
  const containerRef = useRef<HTMLDivElement | null>(null)
  const rawHeightRef = useRef<number | null>(null)
  const [height, setHeight] = useState(DEFAULT_FRAME_HEIGHT)
  const [expanded, setExpanded] = useState(false)
  const [showSource, setShowSource] = useState(false)
  const [previewWhileStreaming, setPreviewWhileStreaming] = useState(false)
  const [reloadNonce, setReloadNonce] = useState(0)
  const [inView, setInView] = useState(true)
  const { copied, copy } = useClipboardFeedback(frameId)

  const useProtocolSandbox = useMemo(() => Boolean(getBridge()), [])
  const shouldMountFrame = !showSource && (closed || previewWhileStreaming) && inView
  const fragment = useMemo(() => normalizeHtmlFragment(code), [code])
  const srcDoc = useMemo(
    () => (!useProtocolSandbox && shouldMountFrame ? buildIntelligentUiHtmlSrcDoc(code, frameId, initialDarkRef.current) : ''),
    [useProtocolSandbox, shouldMountFrame, code, frameId]
  )
  const frameSrc = useProtocolSandbox && shouldMountFrame ? `${HERMES_IUI_SANDBOX_URL}#${frameId}` : undefined
  const handshakeRef = useRef<IuiProtocolHandshake | null>(null)
  if (!handshakeRef.current) {
    handshakeRef.current = createIuiProtocolHandshake()
  }
  const hasRenderedOnceRef = useRef(false)
  const prevCodeRef = useRef(code)

  const triggerReload = useCallback(() => {
    handshakeRef.current?.reset()
    setReloadNonce((n) => n + 1)
  }, [])

  // When code changes while a protocol frame is already mounted (e.g. preview-while-streaming -> final),
  // remount the iframe for a clean global JS scope so top-level const/let declarations never collide.
  useEffect(() => {
    if (prevCodeRef.current !== code) {
      prevCodeRef.current = code
      if (useProtocolSandbox && shouldMountFrame && hasRenderedOnceRef.current) {
        triggerReload()
      }
    }
  }, [code, useProtocolSandbox, shouldMountFrame, triggerReload])

  const renderKey = `${reloadNonce}\0${code}`

  const postRenderToFrame = useCallback(() => {
    if (!useProtocolSandbox) return
    const win = iframeRef.current?.contentWindow
    if (!win) return
    const posted = handshakeRef.current?.postRenderIfReady(win, renderKey, {
      type: 'hermes-iui:render',
      id: frameId,
      headStyles: fragment.headStyles,
      bodyHtml: fragment.bodyHtml,
      dark: initialDarkRef.current,
      tokens: themeCssVars(initialDarkRef.current)
    })
    if (posted) {
      hasRenderedOnceRef.current = true
    }
  }, [useProtocolSandbox, renderKey, frameId, fragment.headStyles, fragment.bodyHtml])

  const handleProtocolFrameLoad = useCallback(() => {
    if (!useProtocolSandbox) return
    const win = iframeRef.current?.contentWindow
    if (!win) return
    handshakeRef.current?.markReady(win)
    postRenderToFrame()
  }, [useProtocolSandbox, postRenderToFrame])

  useEffect(() => {
    if (!shouldMountFrame) {
      handshakeRef.current?.reset()
      hasRenderedOnceRef.current = false
      return
    }
    if (useProtocolSandbox && handshakeRef.current?.isReadyFor(iframeRef.current?.contentWindow)) {
      postRenderToFrame()
    }
  }, [shouldMountFrame, useProtocolSandbox, postRenderToFrame])

  // Live-sync light/dark theme tokens into already-mounted sandboxed iframe without reloading state.
  useEffect(() => {
    initialDarkRef.current = dark
    const win = iframeRef.current?.contentWindow
    if (!win) return
    try {
      win.postMessage({ type: 'hermes-iui:theme', id: frameId, dark, tokens: themeCssVars(dark) }, '*')
    } catch {
      /* ignore cross-frame errors */
    }
  }, [dark, frameId])

  // Receive ready, resize & sendPrompt messages strictly from our own iframe contentWindow.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const frameWindow = iframeRef.current?.contentWindow
      if (!frameWindow || event.source !== frameWindow) return
      const data = event.data as { type?: unknown; id?: unknown; height?: unknown; text?: unknown } | null
      if (!data || data.id !== frameId) return
      if (data.type === 'hermes-iui:ready') {
        handshakeRef.current?.markReady(frameWindow)
        postRenderToFrame()
      } else if (data.type === 'hermes-iui:resize' && typeof data.height === 'number' && Number.isFinite(data.height)) {
        const raw = Math.ceil(data.height) + 4
        rawHeightRef.current = raw
        const cap = expanded ? EXPANDED_FRAME_HEIGHT : MAX_FRAME_HEIGHT
        const clamped = Math.max(MIN_FRAME_HEIGHT, Math.min(cap, raw))
        setHeight(clamped)
      } else if (data.type === 'hermes-iui:prompt' && typeof data.text === 'string' && data.text.trim()) {
        onSendPrompt?.(data.text.trim().slice(0, 2000))
      }
    }
    window.addEventListener('message', onMessage)
    return () => window.removeEventListener('message', onMessage)
  }, [frameId, expanded, onSendPrompt, postRenderToFrame])

  // Re-clamp immediately when user toggles expand/collapse without waiting for a new iframe resize event.
  useEffect(() => {
    if (rawHeightRef.current === null) return
    const cap = expanded ? EXPANDED_FRAME_HEIGHT : MAX_FRAME_HEIGHT
    setHeight(Math.max(MIN_FRAME_HEIGHT, Math.min(cap, rawHeightRef.current)))
  }, [expanded])

  // Pause far off-screen HTML iframes to keep long chats light on memory.
  useEffect(() => {
    const el = containerRef.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        if (entry) setInView(entry.isIntersecting)
      },
      { rootMargin: '600px 0px' }
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  const lineCount = useMemo(() => code.split('\n').length, [code])

  return (
    <div
      ref={containerRef}
      data-iui-html=""
      className="group/iui relative my-2 overflow-hidden rounded-xl border border-line bg-surface shadow-soft"
    >
      <div
        className={cn(
          'absolute top-2 right-2 z-10 flex shrink-0 items-center gap-0.5 rounded-lg border border-line bg-surface/90 p-0.5 text-[11px] text-ink-secondary shadow-soft backdrop-blur-sm transition-opacity',
          showSource
            ? 'opacity-100'
            : 'pointer-events-none opacity-0 group-hover/iui:pointer-events-auto group-hover/iui:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100'
        )}
      >
        {!showSource && closed && (
          <>
            <button
              type="button"
              onClick={triggerReload}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
              title={t('重置沙箱')}
              aria-label={t('重置沙箱')}
            >
              <RotateCw className="size-3" aria-hidden />
            </button>
            <button
              type="button"
              onClick={() => setExpanded((e) => !e)}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
              title={expanded ? t('恢复默认高度') : t('展开高度')}
              aria-label={expanded ? t('恢复默认高度') : t('展开高度')}
            >
              {expanded ? <Minimize2 className="size-3" aria-hidden /> : <Maximize2 className="size-3" aria-hidden />}
            </button>
          </>
        )}
        <button
          type="button"
          onClick={() => setShowSource((v) => !v)}
          title={showSource ? t('预览') : t('源码')}
          aria-label={showSource ? t('预览') : t('源码')}
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
        >
          <Code2 className="size-3" aria-hidden />
          {showSource && <span>{t('预览')}</span>}
        </button>
        <button
          type="button"
          onClick={() => void copy(code)}
          title={copied ? t('已复制') : t('复制')}
          aria-label={copied ? t('已复制') : t('复制')}
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-ink-secondary hover:bg-hover hover:text-ink"
        >
          {copied ? <Check className="size-3 text-status-online-ink" aria-hidden /> : <Copy className="size-3" aria-hidden />}
          {copied && <span>{t('已复制')}</span>}
        </button>
      </div>

      {showSource ? (
        <pre className="max-h-[420px] overflow-auto bg-sunken/30 p-3 pt-9 font-mono text-[12px] leading-[1.55] text-ink">
          <code>{code}</code>
        </pre>
      ) : !closed && !previewWhileStreaming ? (
        <div className="flex items-center justify-between gap-3 px-3.5 py-4 text-[12.5px] text-ink-secondary">
          <div className="flex items-center gap-2">
            <span className="inline-block size-2 animate-pulse rounded-full bg-accent-600" aria-hidden />
            <span>{t('正在生成交互界面（已接收 {count} 行）…', { count: lineCount })}</span>
          </div>
          <button
            type="button"
            onClick={() => setPreviewWhileStreaming(true)}
            className="shrink-0 rounded-md border border-line bg-surface px-2 py-1 text-[11.5px] font-medium text-ink hover:bg-hover"
          >
            {t('提前预览')}
          </button>
        </div>
      ) : !inView ? (
        <div style={{ height }} className="grid place-items-center bg-sunken/20 text-[12px] text-ink-muted">
          {t('滚回此处以恢复交互沙箱')}
        </div>
      ) : (
        <iframe
          key={reloadNonce}
          ref={iframeRef}
          data-file-drop-preview-iframe=""
          title={t('Intelligent UI 交互沙箱')}
          sandbox="allow-scripts"
          {...(frameSrc ? { src: frameSrc, onLoad: handleProtocolFrameLoad } : { srcDoc })}
          style={{ height }}
          className={cn('block w-full border-0 bg-transparent transition-[height] duration-150')}
        />
      )}
    </div>
  )
})
