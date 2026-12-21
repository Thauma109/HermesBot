import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const RENDERER_SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../renderer/src')

function walkTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full))
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

function resolveImport(fromFile: string, specifier: string): string | null {
  let base: string
  if (specifier.startsWith('@/')) {
    base = path.join(RENDERER_SRC_ROOT, specifier.slice(2))
  } else if (specifier.startsWith('.')) {
    base = path.resolve(path.dirname(fromFile), specifier)
  } else {
    return null
  }
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, 'index.ts'),
    path.join(base, 'index.tsx')
  ]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return candidate
    }
  }
  return null
}

function findRuntimeStronglyConnectedComponents(rootDir: string): string[][] {
  const files = walkTsFiles(rootDir)
  const graph = new Map<string, string[]>()
  const importRe = /(?:^|\n)\s*(?:import|export)\s+(?!type\s)(?:[^"']*?\s+from\s+)?["']([^"']+)["']/g

  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8')
    const deps = new Set<string>()
    let match: RegExpExecArray | null
    while ((match = importRe.exec(src))) {
      const stmt = match[0]
      const braces = stmt.match(/\{([^}]*)\}/)
      if (braces && !/import\s+[A-Za-z_*]/.test(stmt.replace(/\{[^}]*\}/, ''))) {
        const items = braces[1]!.split(',').map((s) => s.trim()).filter(Boolean)
        if (items.length > 0 && items.every((item) => /^type\s+/.test(item))) continue
      }
      const target = resolveImport(file, match[1]!)
      if (target) deps.add(target)
    }
    graph.set(file, [...deps])
  }

  let index = 0
  const indices = new Map<string, number>()
  const lowlink = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const sccs: string[][] = []

  const strongConnect = (v: string) => {
    indices.set(v, index)
    lowlink.set(v, index)
    index += 1
    stack.push(v)
    onStack.add(v)
    for (const w of graph.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w)
        lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!))
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!))
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const comp: string[] = []
      while (true) {
        const w = stack.pop()!
        onStack.delete(w)
        comp.push(w)
        if (w === v) break
      }
      if (comp.length > 1) {
        sccs.push(comp.map((p) => path.relative(rootDir, p).replace(/\\/g, '/')).sort())
      }
    }
  }

  for (const file of files) {
    if (!indices.has(file)) strongConnect(file)
  }
  return sccs
}

describe('renderer startup module graph', () => {
  it('has zero runtime circular imports involving botStore or hydration modules', () => {
    const sccs = findRuntimeStronglyConnectedComponents(RENDERER_SRC_ROOT)
    const criticalModules = new Set([
      'store/botStore.ts',
      'store/botStorePersistence.ts',
      'lib/selectors.ts',
      'lib/sidebarBotActivity.ts',
      'store/hermesGroupChats.ts',
      'store/hermesBackgroundProcesses.ts',
      'store/hermesRelayWork.ts'
    ])
    const forbiddenCycles = sccs.filter((comp) => comp.some((file) => criticalModules.has(file)))
    expect(forbiddenCycles).toEqual([])
  })
})
