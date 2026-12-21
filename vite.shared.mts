import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import type { PluginOption } from 'vite'

export { rendererAlias, rendererRoot, sharedAlias } from './vite.aliases.mts'

const KATEX_CSS_RE = /[\\/]katex[\\/]dist[\\/]katex(?:\.min)?\.css(?:$|\?)/
const KATEX_LEGACY_FONT_FALLBACK_RE =
  /,\s*url\([^)]+\.(?:woff|ttf)["']?\)\s*format\(\s*["'](?:woff|truetype)["']\s*\)/g

/**
 * Electron/Chromium and modern browsers always support woff2. Stripping legacy
 * woff/ttf fallbacks from KaTeX CSS avoids emitting ~800 KB of unused fonts.
 */
export function stripLegacyKatexFontFallbacks(css: string): string {
  return css.replace(KATEX_LEGACY_FONT_FALLBACK_RE, '')
}

function katexWoff2Only(): PluginOption {
  return {
    name: 'katex-woff2-only',
    enforce: 'pre',
    transform(code, id) {
      if (!KATEX_CSS_RE.test(id)) return null
      const next = stripLegacyKatexFontFallbacks(code)
      return next === code ? null : { code: next, map: null }
    }
  }
}

/**
 * Renderer Vite plugins used by the Electron renderer build (electron.vite.config.ts).
 */
export function rendererPlugins(): PluginOption[] {
  return [katexWoff2Only(), react(), tailwindcss()]
}
