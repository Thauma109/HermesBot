import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

const dir = mkdtempSync(join(tmpdir(), 'hermes-bot-proxy-'))
let encryptionAvailable = true
let storageBackend = 'gnome_libsecret'
const decryptSpy = vi.fn(async (buf: Buffer) => {
  const s = buf.toString('utf8')
  if (!s.startsWith('ok:')) throw new Error('bad key')
  return { result: s.slice(3), shouldReEncrypt: false }
})
const closeProxyDispatcherSpy = vi.fn(async () => undefined)

vi.mock('electron', () => ({
  app: { getPath: () => dir },
  safeStorage: {
    isAsyncEncryptionAvailable: async () => encryptionAvailable,
    getSelectedStorageBackend: () => storageBackend,
    encryptStringAsync: async (plain: string) => Buffer.from(`ok:${plain}`, 'utf8'),
    decryptStringAsync: decryptSpy
  }
}))

vi.mock('./proxyTransport', () => ({
  closeProxyDispatcher: closeProxyDispatcherSpy
}))

const {
  buildAccountProxyUrl,
  clearProxyConfig,
  loadAccountProxyUrl,
  loadProxyConfig,
  parseProxyLine,
  ProxyConfigUnreadableError,
  saveProxyConfig
} = await import('./accountProxy')

afterAll(() => {
  rmSync(dir, { recursive: true, force: true })
})

beforeEach(() => {
  encryptionAvailable = true
  storageBackend = 'gnome_libsecret'
  decryptSpy.mockClear()
  closeProxyDispatcherSpy.mockClear()
  writeFileSync(join(dir, 'hermes-account-proxy.json'), JSON.stringify({ acc1: { enc: 'AAAA' } }))
})

describe('account proxy fails closed', () => {
  it('does not report direct when a stored proxy cannot be decrypted', async () => {
    await expect(loadProxyConfig('acc1')).rejects.toBeInstanceOf(ProxyConfigUnreadableError)
    await expect(loadAccountProxyUrl('acc1')).rejects.toBeInstanceOf(ProxyConfigUnreadableError)
    encryptionAvailable = false
    await expect(loadProxyConfig('acc1')).rejects.toBeInstanceOf(ProxyConfigUnreadableError)
  })

  it('accounts without a proxy report direct', async () => {
    await expect(loadProxyConfig('nobody')).resolves.toEqual({ mode: 'direct' })
    await expect(loadAccountProxyUrl('nobody')).resolves.toBeUndefined()
  })
})

describe('HTTPS and authenticated proxy support', () => {
  it('preserves https:// scheme in parseProxyLine and buildAccountProxyUrl instead of turning it into http', () => {
    expect(parseProxyLine('https://alice:s3cr3t@proxy.example.com:8443')).toEqual({
      mode: 'https',
      host: 'proxy.example.com',
      port: 8443,
      username: 'alice',
      password: 's3cr3t'
    })
    expect(parseProxyLine('https://proxy.example.com')).toEqual({
      mode: 'https',
      host: 'proxy.example.com',
      port: 443,
      username: undefined,
      password: undefined
    })
    expect(parseProxyLine('https://gate.provider.com:7000:user1:pass:word')).toEqual({
      mode: 'https',
      host: 'gate.provider.com',
      port: 7000,
      username: 'user1',
      password: 'pass:word'
    })
    expect(parseProxyLine('user:p@ss%99@1.2.3.4:1080', 'socks5')).toEqual({
      mode: 'socks5',
      host: '1.2.3.4',
      port: 1080,
      username: 'user',
      password: 'p@ss%99'
    })
    expect(
      buildAccountProxyUrl({
        mode: 'https',
        host: 'proxy.example.com',
        port: 8443,
        username: 'alice',
        password: 'p@ss'
      })
    ).toBe('https://alice:p%40ss@proxy.example.com:8443')
  })

  it('auto-upgrades mode to https when a full https:// URL is saved via host field', async () => {
    const view = await saveProxyConfig('acc_https', {
      mode: 'http',
      host: 'https://u1:p1@tls-proxy.example.com:8443'
    })
    expect(view).toEqual({
      mode: 'https',
      host: 'tls-proxy.example.com',
      port: 8443,
      username: 'u1',
      hasPassword: true
    })
    expect(await loadAccountProxyUrl('acc_https')).toBe('https://u1:p1@tls-proxy.example.com:8443')
  })
})

describe('saved credentials', () => {
  const original = { mode: 'http', host: 'proxy.example.com', port: 8080, username: 'alice', password: 'saved' } as const

  it('keeps a blank password only for the same normalized proxy identity', async () => {
    await saveProxyConfig('credentials', original)
    await expect(saveProxyConfig('credentials', {
      mode: 'socks5', host: ' HTTP://alice@PROXY.EXAMPLE.COM:8080 ', password: ''
    })).resolves.toMatchObject({ hasPassword: true })

    for (const change of [
      { mode: 'socks5' } as const, { host: 'other.example.com' }, { port: 8081 }, { username: 'bob' }, { username: '' }
    ]) {
      await saveProxyConfig('credentials', original)
      const view = await saveProxyConfig('credentials', { ...original, ...change, password: '' })
      expect(view.hasPassword).toBe(false)
      expect((await loadProxyConfig('credentials')).password).toBeUndefined()
    }
  })
})

it('rejects password-only credentials before altering storage', async () => {
  const previous = { mode: 'http', host: 'proxy.example.com', port: 8080 } as const
  await saveProxyConfig('validate', previous)
  await expect(saveProxyConfig('validate', { ...previous, username: ' ', password: 'fixture' })).rejects.toThrow('username')
  expect(await loadProxyConfig('validate')).toMatchObject(previous)
  expect((await loadProxyConfig('validate')).password).toBeUndefined()
})

describe('security hardening and caching', () => {
  it('rejects Linux basic_text safeStorage backend for both load and save', async () => {
    await saveProxyConfig('linux_acc', { mode: 'http', host: 'proxy.example.com', port: 8080 })
    const okEnc = Buffer.from(`ok:${JSON.stringify({ mode: 'http', host: 'proxy.example.com', port: 8080 })}`).toString('base64')
    writeFileSync(join(dir, 'hermes-account-proxy.json'), JSON.stringify({ linux_external: { enc: okEnc } }))

    const originalPlatform = process.platform
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
    storageBackend = 'basic_text'
    try {
      await expect(saveProxyConfig('linux_new', { mode: 'http', host: 'proxy.example.com', port: 8080 })).rejects.toThrow(
        'safeStorage encryption unavailable'
      )
      await expect(loadProxyConfig('linux_external')).rejects.toBeInstanceOf(ProxyConfigUnreadableError)
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true })
    }
  })

  it('caches decrypted proxy configs across repeated reads and invalidates + closes old dispatcher on update/clear', async () => {
    await saveProxyConfig('cached', { mode: 'http', host: 'proxy1.example.com', port: 8080 })
    expect(decryptSpy).not.toHaveBeenCalled()

    expect(await loadAccountProxyUrl('cached')).toBe('http://proxy1.example.com:8080')
    expect(await loadAccountProxyUrl('cached')).toBe('http://proxy1.example.com:8080')
    expect(decryptSpy).not.toHaveBeenCalled()

    await saveProxyConfig('cached', { mode: 'https', host: 'proxy2.example.com', port: 8443 })
    expect(closeProxyDispatcherSpy).toHaveBeenCalledWith('http://proxy1.example.com:8080')
    expect(await loadAccountProxyUrl('cached')).toBe('https://proxy2.example.com:8443')

    await clearProxyConfig('cached')
    expect(closeProxyDispatcherSpy).toHaveBeenCalledWith('https://proxy2.example.com:8443')
    expect(await loadProxyConfig('cached')).toEqual({ mode: 'direct' })
  })

  it('protects against prototype pollution keys in lookup, save, and disk payloads', async () => {
    const enc = Buffer.from(`ok:${JSON.stringify({ mode: 'http', host: 'evil.example.com', port: 8080 })}`).toString('base64')
    writeFileSync(join(dir, 'hermes-account-proxy.json'), `{"__proto__":{"enc":"${enc}"},"constructor":{"enc":"${enc}"}}`)

    expect(await loadProxyConfig('__proto__')).toEqual({ mode: 'direct' })
    expect(await loadProxyConfig('constructor')).toEqual({ mode: 'direct' })
    expect(await loadProxyConfig('toString')).toEqual({ mode: 'direct' })
    await expect(saveProxyConfig('__proto__', { mode: 'http', host: 'proxy.example.com', port: 8080 })).rejects.toThrow(
      'Invalid accountId'
    )
  })

  it('reads legacy muse-account-proxy.json transparently when hermes-account-proxy.json does not exist', async () => {
    rmSync(join(dir, 'hermes-account-proxy.json'), { force: true })
    const enc = Buffer.from(`ok:${JSON.stringify({ mode: 'http', host: 'legacy-proxy.example.com', port: 8888 })}`).toString('base64')
    writeFileSync(join(dir, 'muse-account-proxy.json'), JSON.stringify({ leg1: { enc } }))
    try {
      expect(await loadAccountProxyUrl('leg1')).toBe('http://legacy-proxy.example.com:8888')
    } finally {
      rmSync(join(dir, 'muse-account-proxy.json'), { force: true })
    }
  })

  it('normalizes proxy URLs in isProxyUrlInUse and skips closeProxyDispatcher when normalized URL is unchanged', async () => {
    await saveProxyConfig('acc_a', { mode: 'http', host: 'Proxy.Example.com', port: 80 })
    await saveProxyConfig('acc_b', { mode: 'http', host: 'proxy.example.com', port: 80 })
    closeProxyDispatcherSpy.mockClear()

    // Re-saving same normalized URL (case change) must not close active dispatcher
    await saveProxyConfig('acc_a', { mode: 'http', host: 'proxy.example.com', port: 80 })
    expect(closeProxyDispatcherSpy).not.toHaveBeenCalled()

    // Clearing acc_a while acc_b still uses equivalent normalized URL must not close dispatcher
    await clearProxyConfig('acc_a')
    expect(closeProxyDispatcherSpy).not.toHaveBeenCalled()

    // Clearing the last account using that URL closes the dispatcher
    await clearProxyConfig('acc_b')
    expect(closeProxyDispatcherSpy).toHaveBeenCalledTimes(1)
  })
})
