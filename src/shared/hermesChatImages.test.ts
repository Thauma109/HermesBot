import { describe, expect, it } from 'vitest'
import {
  hermesAssistantMediaFilePath,
  hermesGatewayImagePath,
  hermesStudyFileReferences
} from './hermesChatImages'

describe('SEC-CHAT-IMAGE path hardening in hermesChatImages', () => {
  it('blocks system sensitive roots (including /private/var) in hermesGatewayImagePath and hermesAssistantMediaFilePath', () => {
    for (const blocked of [
      '/etc/foo.png',
      '/var/log/shot.png',
      '/proc/self/img.png',
      '/sys/devices/chart.png',
      '/dev/shm/pic.png',
      '/private/etc/hosts.png',
      '/private/var/x.png',
      '/Private/Var/mobile/x.jpg',
      '/System/Library/CoreServices/icon.png',
      '/Library/Preferences/logo.png'
    ]) {
      expect(hermesGatewayImagePath(blocked)).toBeUndefined()
      expect(hermesGatewayImagePath(`file://${blocked}`)).toBeUndefined()
    }
    expect(hermesAssistantMediaFilePath('/private/var/db/secret.txt')).toBeUndefined()
    expect(hermesAssistantMediaFilePath('/private/var/log/install.log')).toBeUndefined()
  })

  it('rejects dot-prefixed segments outside .hermes and unsafe file:/// URIs', () => {
    for (const blocked of [
      '/root/.ssh/x.png',
      '/Users/victim/.config/secret.png',
      '/Users/victim/.aws/creds.png',
      '/root/.hermes/.env.png',
      '/root/.hermes/profiles/math/uploads/.hidden.png',
      '/root/.hermes/.hermes/pic.png',
      '~/.ssh/key.png',
      '.hidden.png',
      'file:///root/.ssh/x.png',
      'file:///workspace/../secret.png',
      'file:///workspace/%2e%2e/secret.png',
      'file://attacker.example/pic.png',
      'file:///workspace/pic.png?raw=1',
      'file:///workspace/pic.png#hash',
      'file:////etc/foo.png'
    ]) {
      expect(hermesGatewayImagePath(blocked)).toBeUndefined()
    }
  })

  it('allows legitimate .hermes and workspace assistant images', () => {
    expect(hermesGatewayImagePath('/root/.hermes/telegram/diagram.png')).toBe('/root/.hermes/telegram/diagram.png')
    expect(hermesGatewayImagePath('~/.hermes/profiles/math/image_cache/plot.png')).toBe(
      '~/.hermes/profiles/math/image_cache/plot.png'
    )
    expect(hermesGatewayImagePath('/root/.hermes/profiles/math/uploads/photo.webp')).toBe(
      '/root/.hermes/profiles/math/uploads/photo.webp'
    )
    expect(hermesGatewayImagePath('uploads/pic.png')).toBe('uploads/pic.png')
    expect(hermesGatewayImagePath('/workspace/chart%20%281%29.png')).toBe('/workspace/chart (1).png')
    expect(hermesGatewayImagePath('file:///workspace/chart%20%281%29.png')).toBe('/workspace/chart (1).png')
    expect(hermesGatewayImagePath('file:///root/.hermes/profiles/math/uploads/chart.png')).toBe(
      '/root/.hermes/profiles/math/uploads/chart.png'
    )
  })

  it('extracts assistant image references with profile while rejecting cross-profile and sensitive paths', () => {
    const text = [
      '![chart](/workspace/chart%20%281%29.png)',
      'MEDIA:/workspace/plot.jpg',
      '![same](/root/.hermes/profiles/math/image_cache/ok.png)',
      '![cross](/root/.hermes/profiles/ops/image_cache/secret.png)',
      '![cross-file](file:///root/.hermes/profiles/ops/uploads/secret.png)',
      '![etc](/etc/foo.png)',
      '![priv](/private/var/x.png)',
      '![ssh](/root/.ssh/x.png)'
    ].join('\n')
    expect(hermesStudyFileReferences(text, 'math')).toEqual([
      '/workspace/chart (1).png',
      '/root/.hermes/profiles/math/image_cache/ok.png',
      '/workspace/plot.jpg'
    ])
    // Without profile (MarkdownText file-link mode), markdown images are not returned as study file links.
    expect(hermesStudyFileReferences('![chart](/workspace/chart%20%281%29.png)')).toEqual([])
  })
})
