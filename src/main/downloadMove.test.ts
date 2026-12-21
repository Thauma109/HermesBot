import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { moveDownloadedFile, type DownloadMoveFs } from './downloadMove'

describe('moveDownloadedFile (C6 cross-volume atomic save)', () => {
  let srcDir: string
  let destDir: string

  beforeEach(async () => {
    srcDir = await mkdtemp(join(tmpdir(), 'hermes-dl-src-'))
    destDir = await mkdtemp(join(tmpdir(), 'hermes-dl-dest-'))
  })

  afterEach(async () => {
    await rm(srcDir, { recursive: true, force: true })
    await rm(destDir, { recursive: true, force: true })
  })

  it('moves directly on the same volume without creating temp files', async () => {
    const src = join(srcDir, 'incoming.pdf')
    const dest = join(destDir, 'saved.pdf')
    await writeFile(src, 'new-content')
    await moveDownloadedFile(src, dest)
    expect(await readFile(dest, 'utf8')).toBe('new-content')
    expect(await readdir(srcDir)).toEqual([])
  })

  it('stages to a sibling temp file on EXDEV before atomically replacing dest', async () => {
    const src = join(srcDir, 'incoming.pdf')
    const dest = join(destDir, 'existing.pdf')
    await writeFile(src, 'fresh-download')
    await writeFile(dest, 'original-important-data')

    const { rename, copyFile, unlink } = await import('node:fs/promises')
    let firstRename = true
    const observedCopyTargets: string[] = []
    const fsOps: DownloadMoveFs = {
      rename: vi.fn(async (from, to) => {
        if (firstRename) {
          firstRename = false
          const err = Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' })
          throw err
        }
        return rename(from, to)
      }),
      copyFile: vi.fn(async (from, to) => {
        observedCopyTargets.push(String(to))
        return copyFile(from, to)
      }),
      unlink: vi.fn((p) => unlink(p))
    }

    await moveDownloadedFile(src, dest, fsOps)
    expect(observedCopyTargets).toHaveLength(1)
    expect(observedCopyTargets[0]).not.toBe(dest)
    expect(observedCopyTargets[0]).toContain('.hermes-dl-')
    expect(await readFile(dest, 'utf8')).toBe('fresh-download')
    expect(await readdir(destDir)).toEqual(['existing.pdf'])
    expect(await readdir(srcDir)).toEqual([])
  })

  it('preserves pre-existing dest and cleans up temp file when EXDEV copyFile fails mid-stream', async () => {
    const src = join(srcDir, 'incoming.pdf')
    const dest = join(destDir, 'existing.pdf')
    await writeFile(src, 'fresh-download')
    await writeFile(dest, 'original-important-data')

    const { unlink } = await import('node:fs/promises')
    const fsOps: DownloadMoveFs = {
      rename: vi.fn(async () => {
        throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' })
      }),
      copyFile: vi.fn(async (_from, to) => {
        await writeFile(to, 'partial-corrupt-bytes')
        throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
      }),
      unlink: vi.fn((p) => unlink(p))
    }

    await expect(moveDownloadedFile(src, dest, fsOps)).rejects.toThrow('ENOSPC')
    // Existing destination file MUST remain completely untouched.
    expect(await readFile(dest, 'utf8')).toBe('original-important-data')
    // Partial temp file MUST be cleaned up.
    expect(await readdir(destDir)).toEqual(['existing.pdf'])
    // Source file MUST NOT be deleted when move failed.
    expect(await readFile(src, 'utf8')).toBe('fresh-download')
  })

  it('preserves dest and cleans up staged temp file when final rename fails', async () => {
    const src = join(srcDir, 'incoming.pdf')
    const dest = join(destDir, 'existing.pdf')
    await writeFile(src, 'fresh-download')
    await writeFile(dest, 'original-important-data')

    const { copyFile, unlink } = await import('node:fs/promises')
    let renameCalls = 0
    const fsOps: DownloadMoveFs = {
      rename: vi.fn(async () => {
        renameCalls += 1
        if (renameCalls === 1) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' })
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
      }),
      copyFile: vi.fn((from, to) => copyFile(from, to)),
      unlink: vi.fn((p) => unlink(p))
    }

    await expect(moveDownloadedFile(src, dest, fsOps)).rejects.toThrow('EACCES')
    expect(await readFile(dest, 'utf8')).toBe('original-important-data')
    expect(await readdir(destDir)).toEqual(['existing.pdf'])
    expect(await readFile(src, 'utf8')).toBe('fresh-download')
  })
})
