import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'

const TARGET_DIR_NAME = 'Hermes Bot'
const LEGACY_DIR_NAMES = ['botark', 'bothub'] as const
const MIGRATION_MARKER = '.migrated-from-legacy'
const SAFE_USER_STATE_ENTRIES = [
  'Local Storage',
  'Session Storage',
  'IndexedDB',
  'Preferences',
  'hermes-accounts.json'
] as const

function hasUsableLegacyData(dir: string): boolean {
  return (
    existsSync(join(dir, 'hermes-accounts.json')) ||
    existsSync(join(dir, 'Local Storage')) ||
    existsSync(join(dir, 'Partitions'))
  )
}

/**
 * Copy safe non-secret workspace state (`Local Storage`, `Session Storage`, `IndexedDB`,
 * `Preferences`, `hermes-accounts.json`) from legacy `botark`/`bothub` `userData` folders
 * into `Hermes Bot` on first launch, leaving the legacy directory intact as backup.
 */
export function migrateLegacyUserData(appDataDir: string): { targetDir: string; migratedFrom?: string } {
  const targetDir = join(appDataDir, TARGET_DIR_NAME)
  const markerPath = join(targetDir, MIGRATION_MARKER)
  if (
    existsSync(markerPath) ||
    existsSync(join(targetDir, 'hermes-accounts.json')) ||
    existsSync(join(targetDir, 'Local Storage'))
  ) {
    return { targetDir }
  }

  let sourceName: (typeof LEGACY_DIR_NAMES)[number] | undefined
  let sourceDir: string | undefined
  for (const candidate of LEGACY_DIR_NAMES) {
    const candidateDir = join(appDataDir, candidate)
    if (existsSync(candidateDir) && hasUsableLegacyData(candidateDir)) {
      sourceName = candidate
      sourceDir = candidateDir
      break
    }
  }
  if (!sourceName || !sourceDir) return { targetDir }

  mkdirSync(targetDir, { recursive: true })
  for (const entry of SAFE_USER_STATE_ENTRIES) {
    const src = join(sourceDir, entry)
    const dst = join(targetDir, entry)
    if (!existsSync(src) || existsSync(dst)) continue
    try {
      cpSync(src, dst, {
        recursive: true,
        filter: (srcPath) => basename(srcPath) !== 'LOCK'
      })
    } catch {
      /* One locked optional store must not block migrating the remaining workspace state. */
    }
  }
  writeFileSync(markerPath, `${sourceName}\n`, 'utf8')
  return { targetDir, migratedFrom: sourceName }
}
