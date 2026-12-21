import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { EN } from '../renderer/src/lib/i18n.en'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const RENDERER_SRC = join(REPO_ROOT, 'src/renderer/src')
const HAS_CJK = /[\u4e00-\u9fff]/

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, out)
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full)
  }
  return out
}

function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1')
}

describe('i18n source coverage and open-source hygiene guard', () => {
  it('has English dictionary entries for every Chinese literal passed to t() or translate()', () => {
    const files = walkFiles(RENDERER_SRC).filter((file) => {
      const rel = relative(RENDERER_SRC, file)
      return !rel.includes('.test.') && !rel.startsWith('lib/i18n.')
    })

    const missing: string[] = []
    const callPatterns = [
      /\b(?:t|tStatic|fallbackT|translateStatic)\(\s*'([^'\\]*(?:\\.[^'\\]*)*)'/g,
      /\b(?:t|tStatic|fallbackT|translateStatic)\(\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g,
      /\btranslate\(\s*[^,]+,\s*'([^'\\]*(?:\\.[^'\\]*)*)'/g,
      /\btranslate\(\s*[^,]+,\s*"([^"\\]*(?:\\.[^"\\]*)*)"/g
    ]

    for (const file of files) {
      const rel = relative(RENDERER_SRC, file)
      const content = stripComments(readFileSync(file, 'utf8'))
      for (const regex of callPatterns) {
        for (const match of content.matchAll(regex)) {
          const raw = match[1]
          if (!raw || !HAS_CJK.test(raw)) continue
          const unescaped = raw.replace(/\\n/g, '\n').replace(/\\'/g, "'").replace(/\\"/g, '"')
          if (!Object.hasOwn(EN, unescaped)) {
            missing.push(`${rel}: ${unescaped}`)
          }
        }
      }
    }

    expect([...new Set(missing)]).toEqual([])
  })

  it('contains no untranslated CJK string attributes in renderer JSX components', () => {
    const files = walkFiles(RENDERER_SRC).filter((file) => file.endsWith('.tsx') && !file.includes('.test.'))
    const offending: string[] = []
    const propPattern = /\b([a-zA-Z][a-zA-Z0-9_-]*)="([^"]*[\u4e00-\u9fff][^"]*)"/g

    for (const file of files) {
      const rel = relative(RENDERER_SRC, file)
      const content = stripComments(readFileSync(file, 'utf8'))
      for (const match of content.matchAll(propPattern)) {
        if (match[2] === '简体中文') continue
        offending.push(`${rel}: ${match[1]}="${match[2]}"`)
      }
    }

    expect(offending).toEqual([])
  })

  it('contains no hardcoded local home directory paths in production source files', () => {
    const localHome = /\/Users\/[A-Za-z0-9._-]+\//
    const files = walkFiles(join(REPO_ROOT, 'src')).filter((file) => !file.includes('.test.'))
    const hits: string[] = []
    for (const file of files) {
      const content = stripComments(readFileSync(file, 'utf8'))
      if (localHome.test(content)) hits.push(relative(REPO_ROOT, file))
    }
    expect(hits).toEqual([])
  })
})
