import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { migrateLegacyUserData } from './userDataMigration'

const tempRoots: string[] = []

function makeAppDataRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-bot-userdata-test-'))
  tempRoots.push(dir)
  return dir
}

afterEach(() => {
  while (tempRoots.length) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true })
  }
})

describe('migrateLegacyUserData', () => {
  it('copies safe workspace/account state from botark into Hermes Bot, skips caches/proxy/locks, and is idempotent', () => {
    const appData = makeAppDataRoot()
    const botarkDir = join(appData, 'botark')
    const bothubDir = join(appData, 'bothub')
    mkdirSync(join(botarkDir, 'Local Storage', 'leveldb'), { recursive: true })
    mkdirSync(join(botarkDir, 'Cache'), { recursive: true })
    mkdirSync(join(bothubDir, 'Local Storage'), { recursive: true })

    writeFileSync(join(botarkDir, 'Local Storage', 'leveldb', '000001.log'), 'botark-ls')
    writeFileSync(join(botarkDir, 'Local Storage', 'leveldb', 'LOCK'), 'skip-leveldb-lock')
    writeFileSync(join(botarkDir, 'hermes-accounts.json'), '{"acc1":{"baseUrl":"https://gw.example"}}')
    writeFileSync(join(botarkDir, 'Preferences'), '{"spellcheck":true}')
    writeFileSync(join(botarkDir, 'Cache', 'blob'), 'skip-cache')
    writeFileSync(join(botarkDir, 'SingletonLock'), 'skip-lock')
    writeFileSync(join(botarkDir, 'muse-account-proxy.json'), '{"acc1":{"enc":"old"}}')
    writeFileSync(join(bothubDir, 'hermes-accounts.json'), '{"old":{"baseUrl":"https://old.example"}}')

    // First run migrates from botark (prioritized over bothub)
    expect(migrateLegacyUserData(appData)).toEqual({
      targetDir: join(appData, 'Hermes Bot'),
      migratedFrom: 'botark'
    })

    const targetDir = join(appData, 'Hermes Bot')
    expect(readFileSync(join(targetDir, 'Local Storage', 'leveldb', '000001.log'), 'utf8')).toBe('botark-ls')
    expect(readFileSync(join(targetDir, 'hermes-accounts.json'), 'utf8')).toContain('gw.example')
    expect(readFileSync(join(targetDir, 'Preferences'), 'utf8')).toContain('spellcheck')
    expect(readFileSync(join(targetDir, '.migrated-from-legacy'), 'utf8').trim()).toBe('botark')

    // Caches, singleton locks, nested LOCK files, and legacy encrypted proxy file are NOT copied
    expect(existsSync(join(targetDir, 'Cache'))).toBe(false)
    expect(existsSync(join(targetDir, 'SingletonLock'))).toBe(false)
    expect(existsSync(join(targetDir, 'Local Storage', 'leveldb', 'LOCK'))).toBe(false)
    expect(existsSync(join(targetDir, 'muse-account-proxy.json'))).toBe(false)

    // Original legacy dir remains untouched as backup
    expect(existsSync(join(botarkDir, 'hermes-accounts.json'))).toBe(true)

    // Second run is idempotent even if a file is modified in legacy
    writeFileSync(join(botarkDir, 'hermes-accounts.json'), '{"mutated":true}')
    expect(migrateLegacyUserData(appData)).toEqual({ targetDir: join(appData, 'Hermes Bot') })
    expect(readFileSync(join(targetDir, 'hermes-accounts.json'), 'utf8')).toContain('gw.example')
  })

  it('falls back to bothub when botark does not exist', () => {
    const appData = makeAppDataRoot()
    const bothubDir = join(appData, 'bothub')
    mkdirSync(join(bothubDir, 'Partitions', 'p1'), { recursive: true })
    writeFileSync(join(bothubDir, 'Preferences'), '{"fromBothub":true}')

    expect(migrateLegacyUserData(appData)).toEqual({
      targetDir: join(appData, 'Hermes Bot'),
      migratedFrom: 'bothub'
    })
    const targetDir = join(appData, 'Hermes Bot')
    expect(readFileSync(join(targetDir, 'Preferences'), 'utf8')).toContain('fromBothub')
    expect(readFileSync(join(targetDir, '.migrated-from-legacy'), 'utf8').trim()).toBe('bothub')
  })
})
