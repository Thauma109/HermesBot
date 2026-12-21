import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const yaml = createRequire(import.meta.url)('js-yaml')
const workflow = yaml.load(readFileSync('.github/workflows/release.yml', 'utf8'))
const { build, publish } = workflow.jobs
const names = ['arm64.dmg', 'arm64.zip', 'x64.dmg', 'x64.zip'].map(ext => 'Hermes-Bot-1.2.3-' + ext)
const releaseAssets = [...names, 'SHA256SUMS.txt']

it('keeps installer publishing confined to version tags, without enabling automatic updates', () => {
  expect(workflow.on).toEqual({ push: { tags: ['v*'] } })
  expect(build.needs).toBe('prepare')
  expect(publish.needs).toBe('build')
  expect(build.steps.at(-2).run).toContain('--mac --publish never')
  expect(readFileSync('electron-builder.config.cjs', 'utf8')).toContain('publish: null')
})

// Exercise the actual Actions shell blocks with a local replacement for gh.
function run(script: string, files: string[], draft = true, inspect?: (cwd: string) => void) {
  const cwd = mkdtempSync(join(tmpdir(), 'hermes-release-'))
  try {
    mkdirSync(join(cwd, 'release'))
    for (const name of files) writeFileSync(join(cwd, 'release', name.replace('Hermes-Bot', 'Hermes Bot')), 'fixture')
    const stub = `
      gh() {
        case "$2" in
          view) if [ "$7" = isDraft ]; then echo "$DRAFT"; else echo "$ASSETS"; fi ;;
          upload) shift 5; echo "$1"; shift; for file in "$@"; do test -s "$file"; echo "$file"; done ;;
          edit) echo "$*" ;;
          *) exit 99 ;;
        esac
      }
    `
    const result = spawnSync('/bin/bash', ['-eo', 'pipefail', '-c', stub + script], {
      cwd, encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', TAG: 'v1.2.3', DRAFT: String(draft), ASSETS: files.join('\n') }
    })
    inspect?.(cwd)
    return result
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

it.runIf(process.platform !== 'win32')('uploads only complete installer sets with SHA256SUMS.txt to a draft and allows retry', () => {
  const script = build.steps.at(-1).run
  let checksums = ''
  const result = run(script, names, true, cwd => {
    checksums = readFileSync(join(cwd, 'release/SHA256SUMS.txt'), 'utf8')
  })
  expect(result.status).toBe(0)
  expect(result.stdout.trim().split('\n')).toEqual(['--clobber', ...releaseAssets.map(name => 'release/' + name)])
  for (const name of names) {
    expect(checksums).toMatch(new RegExp(`^[0-9a-f]{64}  ${name.replace(/\./g, '\\.')}$`, 'm'))
  }
  for (const attempt of [run(script, names.slice(1)), run(script, names, false)]) {
    expect(attempt.status).toBe(1)
    expect(attempt.stdout).not.toContain('--clobber')
  }
})

it.runIf(process.platform !== 'win32')('rejects stale release assets or missing SHA256SUMS.txt before publishing', () => {
  const script = publish.steps.at(-1).run
  expect(run(script, releaseAssets).stdout).toContain('release edit v1.2.3')
  for (const missing of names) {
    const attempt = run(script, releaseAssets.map(name => name === missing ? name.replace('1.2.3', '1.2.2') : name))
    expect(attempt.status).toBe(1)
    expect(attempt.stdout).not.toContain('release edit')
  }
  const missingChecksums = run(script, names)
  expect(missingChecksums.status).toBe(1)
  expect(missingChecksums.stdout).not.toContain('release edit')
})
