import { randomUUID } from 'node:crypto'
import { copyFile, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

export interface DownloadMoveFs {
  rename: typeof rename
  copyFile: typeof copyFile
  unlink: typeof unlink
}

const defaultFs: DownloadMoveFs = { rename, copyFile, unlink }

/**
 * Move a downloaded temp file to its final destination without corrupting any
 * existing file at `dest` if a cross-volume (`EXDEV`) copy fails mid-stream.
 */
export async function moveDownloadedFile(
  src: string,
  dest: string,
  fsOps: DownloadMoveFs = defaultFs
): Promise<void> {
  try {
    await fsOps.rename(src, dest)
    return
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
  }

  const destTmp = join(dirname(dest), `.hermes-dl-${randomUUID()}.part`)
  let renamed = false
  try {
    await fsOps.copyFile(src, destTmp)
    await fsOps.rename(destTmp, dest)
    renamed = true
  } finally {
    if (!renamed) {
      await fsOps.unlink(destTmp).catch(() => undefined)
    }
  }
  await fsOps.unlink(src).catch(() => undefined)
}
