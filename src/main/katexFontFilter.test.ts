import fs from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { stripLegacyKatexFontFallbacks } from '../../vite.shared.mts'

describe('KaTeX woff2-only CSS transform', () => {
  it.each(['katex.min.css', 'katex.css'])(
    'strips .woff and .ttf fallbacks from %s while keeping all 20 .woff2 font-faces intact',
    (filename) => {
      const cssPath = path.resolve(process.cwd(), 'node_modules/katex/dist', filename)
      const raw = fs.readFileSync(cssPath, 'utf8')
      const stripped = stripLegacyKatexFontFallbacks(raw)

      const rawFaces = raw.match(/@font-face\s*\{[^}]*\}/g) ?? []
      const strippedFaces = stripped.match(/@font-face\s*\{[^}]*\}/g) ?? []
      expect(rawFaces.length).toBe(20)
      expect(strippedFaces.length).toBe(20)
      for (const face of strippedFaces) {
        expect(face).toContain('.woff2')
        expect(face).not.toMatch(/\.woff["']?\)/)
        expect(face).not.toMatch(/\.ttf["']?\)/)
      }
      expect(stripped.length).toBeLessThan(raw.length)
    }
  )
})
