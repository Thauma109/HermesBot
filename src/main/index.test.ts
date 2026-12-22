import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { MUSE_CHANNELS } from '@shared/ipc'

const mock = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { EventEmitter: HoistedEmitter } = require('node:events') as typeof import('node:events')
  const appEmitter = new HoistedEmitter()
  const sessionEmitter = new HoistedEmitter()
  let permissionRequestHandler:
    | ((wc: unknown, permission: string, callback: (granted: boolean) => void, details: unknown) => void)
    | undefined
  let permissionCheckHandler:
    | ((wc: unknown, permission: string, requestingOrigin: string, details: unknown) => boolean)
    | undefined
  const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>()
  const windows: Array<{
    emitter: EventEmitter
    webContentsEmitter: EventEmitter & { mainFrame: { url: string }; downloadURL: ReturnType<typeof vi.fn> }
    isDestroyed: () => boolean
    setDestroyed: (v: boolean) => void
    isFullScreen: () => boolean
    setFullScreenState: (v: boolean) => void
    setFullScreen: ReturnType<typeof vi.fn>
    hide: ReturnType<typeof vi.fn>
  }> = []

  class FakeBrowserWindow extends HoistedEmitter {
    webContents: EventEmitter & {
      session: EventEmitter & {
        setPermissionRequestHandler: (fn: typeof permissionRequestHandler) => void
        setPermissionCheckHandler: (fn: typeof permissionCheckHandler) => void
      }
      setWindowOpenHandler: ReturnType<typeof vi.fn>
      getURL: () => string
      isDestroyed: () => boolean
      send: ReturnType<typeof vi.fn>
      reload: ReturnType<typeof vi.fn>
      mainFrame: { url: string }
      downloadURL: ReturnType<typeof vi.fn>
    }
    private destroyed = false
    private fullScreen = false
    hide = vi.fn()
    show = vi.fn()
    focus = vi.fn()
    restore = vi.fn()
    isMinimized = () => false
    isDestroyed = () => this.destroyed
    isFullScreen = () => this.fullScreen
    setFullScreen = vi.fn()
    setFullScreenState = (val: boolean) => {
      this.fullScreen = val
    }
    loadURL = vi.fn()
    loadFile = vi.fn()
    constructor() {
      super()
      const wc = new HoistedEmitter() as FakeBrowserWindow['webContents']
      wc.session = Object.assign(sessionEmitter, {
        setPermissionRequestHandler: (fn: typeof permissionRequestHandler) => {
          permissionRequestHandler = fn
        },
        setPermissionCheckHandler: (fn: typeof permissionCheckHandler) => {
          permissionCheckHandler = fn
        }
      })
      wc.setWindowOpenHandler = vi.fn()
      wc.getURL = () => 'file:///Applications/Hermes%20Bot.app/Contents/Resources/app.asar/out/renderer/index.html'
      wc.isDestroyed = () => this.destroyed
      wc.send = vi.fn()
      wc.reload = vi.fn()
      wc.mainFrame = { url: 'file:///Applications/Hermes%20Bot.app/Contents/Resources/app.asar/out/renderer/index.html' }
      wc.downloadURL = vi.fn()
      this.webContents = wc
      windows.push({
        emitter: this,
        webContentsEmitter: wc,
        isDestroyed: () => this.destroyed,
        setDestroyed: (v: boolean) => {
          this.destroyed = v
        },
        isFullScreen: () => this.fullScreen,
        setFullScreenState: this.setFullScreenState,
        setFullScreen: this.setFullScreen,
        hide: this.hide
      })
    }
  }

  return {
    dir: '',
    appEmitter,
    sessionEmitter,
    FakeBrowserWindow,
    windows,
    ipcHandlers,
    dialogShowSave: vi.fn(),
    getPermissionRequestHandler: () => permissionRequestHandler,
    getPermissionCheckHandler: () => permissionCheckHandler
  }
})

vi.mock('electron', () => ({
  app: Object.assign(mock.appEmitter, {
    setName: vi.fn(),
    commandLine: { hasSwitch: () => true },
    getPath: (name: string) => join(mock.dir, name),
    setPath: vi.fn(),
    requestSingleInstanceLock: () => true,
    quit: vi.fn(),
    isPackaged: true,
    whenReady: () => Promise.resolve()
  }),
  BrowserWindow: mock.FakeBrowserWindow,
  dialog: {
    showSaveDialog: (...args: unknown[]) => mock.dialogShowSave(...args),
    showMessageBox: vi.fn()
  },
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      mock.ipcHandlers.set(channel, fn)
    }),
    on: vi.fn()
  },
  nativeTheme: { shouldUseDarkColors: false },
  powerMonitor: { on: vi.fn() },
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn()
  },
  shell: { openExternal: vi.fn() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (v: string) => Buffer.from(v),
    decryptString: (v: Buffer) => v.toString()
  }
}))

vi.mock('./startupWindow', () => ({ showWindowOnStartup: vi.fn() }))
vi.mock('./appIcon', () => ({ getAppWindowIcon: () => undefined }))
vi.mock('./hermes/hermesIpc', () => ({
  registerHermesIpc: vi.fn(),
  handleHermesSystemResume: vi.fn()
}))
vi.mock('./hermes/hermesClient', () => ({ cancelAllHermesRuns: vi.fn() }))
vi.mock('./hermes/hermesDashboardAccount', () => ({ clearDashboardState: vi.fn() }))
vi.mock('./hermes/hermesDashboard', () => ({ closeDashboardConnections: vi.fn(async () => undefined) }))
vi.mock('./proxyTransport', () => ({ closeProxyDispatchers: vi.fn(async () => undefined) }))

describe('main/index.ts security, download cleanup, and macOS fullscreen close hardening', () => {
  let mod: typeof import('./index')

  beforeAll(async () => {
    mock.dir = await mkdtemp(join(tmpdir(), 'hermes-main-index-'))
    mod = await import('./index')
    // Wait for app.whenReady().then() to create mainWindow
    await vi.waitFor(() => expect(mock.windows.length).toBeGreaterThanOrEqual(1))
  })

  afterAll(async () => {
    await rm(mock.dir, { recursive: true, force: true })
  })

  it('allows ONLY audio-only media from app renderer origin and denies all other permissions', () => {
    const prodOpts = { isPackaged: true, webContentsUrl: 'file:///app/index.html' }
    const devOpts = { isPackaged: false, devRendererUrl: 'http://localhost:5173', webContentsUrl: 'http://localhost:5173/' }

    // Allowed: audio-only media and clipboard-sanitized-write from main-frame file: or dev renderer origin
    expect(mod.isAllowedPermissionRequest('media', { mediaTypes: ['audio'], requestingUrl: 'file:///app/index.html', isMainFrame: true }, prodOpts)).toBe(true)
    expect(mod.isAllowedPermissionRequest('media', { mediaTypes: ['audio'], requestingUrl: 'http://localhost:5173/chat', isMainFrame: true }, devOpts)).toBe(true)
    expect(mod.isAllowedPermissionRequest('clipboard-sanitized-write', { requestingUrl: 'file:///app/index.html', isMainFrame: true }, prodOpts)).toBe(true)
    expect(mod.isAllowedPermissionRequest('clipboard-sanitized-write', { requestingUrl: 'http://localhost:5173/chat', isMainFrame: true }, devOpts)).toBe(true)
    expect(mod.isAllowedPermissionRequest('clipboard-sanitized-write', { requestingUrl: 'file:///app/index.html', isMainFrame: false }, prodOpts)).toBe(false)
    expect(mod.isAllowedPermissionRequest('clipboard-sanitized-write', { requestingUrl: 'https://evil.example/', isMainFrame: true }, prodOpts)).toBe(false)
    expect(mod.isAllowedPermissionCheck('media', 'file://', { mediaType: 'audio', requestingUrl: 'file:///app/index.html', isMainFrame: true }, prodOpts)).toBe(true)
    expect(mod.isAllowedPermissionCheck('media', 'http://localhost:5173', { mediaType: 'audio', isMainFrame: true }, devOpts)).toBe(true)
    expect(mod.isAllowedPermissionCheck('clipboard-sanitized-write', 'file://', { requestingUrl: 'file:///app/index.html', isMainFrame: true }, prodOpts)).toBe(true)
    expect(mod.isAllowedPermissionCheck('clipboard-sanitized-write', 'https://evil.example', { isMainFrame: true }, prodOpts)).toBe(false)

    // Denied: camera/video, mixed audio+video, empty mediaTypes, unknown mediaType, subframes
    expect(mod.isAllowedPermissionRequest('media', { mediaTypes: ['video'], requestingUrl: 'file:///app/index.html', isMainFrame: true }, prodOpts)).toBe(false)
    expect(mod.isAllowedPermissionRequest('media', { mediaTypes: ['audio', 'video'], requestingUrl: 'file:///app/index.html', isMainFrame: true }, prodOpts)).toBe(false)
    expect(mod.isAllowedPermissionRequest('media', { mediaTypes: [], requestingUrl: 'file:///app/index.html', isMainFrame: true }, prodOpts)).toBe(false)
    expect(mod.isAllowedPermissionRequest('media', { mediaTypes: ['audio'], requestingUrl: 'file:///app/index.html', isMainFrame: false }, prodOpts)).toBe(false)
    expect(mod.isAllowedPermissionCheck('media', 'file://', { mediaType: 'video', isMainFrame: true }, prodOpts)).toBe(false)
    expect(mod.isAllowedPermissionCheck('media', 'file://', { mediaType: 'unknown', isMainFrame: true }, prodOpts)).toBe(false)
    expect(mod.isAllowedPermissionCheck('media', 'file://', { mediaType: 'audio', isMainFrame: false }, prodOpts)).toBe(false)

    // Denied: foreign origins or dev origin when packaged
    expect(mod.isAllowedPermissionRequest('media', { mediaTypes: ['audio'], requestingUrl: 'https://evil.example/', isMainFrame: true }, prodOpts)).toBe(false)
    expect(mod.isAllowedPermissionRequest('media', { mediaTypes: ['audio'], requestingUrl: 'http://localhost:5173/', isMainFrame: true }, prodOpts)).toBe(false)
    expect(mod.isAllowedPermissionRequest('media', { mediaTypes: ['audio'], requestingUrl: 'file://attacker.example/a.html', isMainFrame: true }, prodOpts)).toBe(false)
    expect(mod.isAllowedPermissionCheck('media', 'https://evil.example', { mediaType: 'audio', isMainFrame: true }, devOpts)).toBe(false)

    // Denied: all other sensitive permissions
    for (const perm of ['geolocation', 'notifications', 'hid', 'serial', 'usb', 'midi', 'midiSysex', 'display-capture', 'clipboard-read', 'openExternal']) {
      expect(mod.isAllowedPermissionRequest(perm, { requestingUrl: 'file:///app/index.html', isMainFrame: true }, prodOpts)).toBe(false)
      expect(mod.isAllowedPermissionCheck(perm, 'file://', { isMainFrame: true }, prodOpts)).toBe(false)
    }

    // Verify Electron session handlers are actually wired fail-closed
    const reqHandler = mock.getPermissionRequestHandler()
    const checkHandler = mock.getPermissionCheckHandler()
    expect(reqHandler).toBeTypeOf('function')
    expect(checkHandler).toBeTypeOf('function')
    const cb = vi.fn()
    reqHandler!(mock.windows[0]!.webContentsEmitter, 'geolocation', cb, { requestingUrl: 'file:///app/index.html', isMainFrame: true })
    expect(cb).toHaveBeenCalledWith(false)
    reqHandler!(mock.windows[0]!.webContentsEmitter, 'media', cb, { mediaTypes: ['audio'], requestingUrl: 'file:///app/index.html', isMainFrame: true })
    expect(cb).toHaveBeenLastCalledWith(true)
    expect(checkHandler!(mock.windows[0]!.webContentsEmitter, 'usb', 'file://', { isMainFrame: true })).toBe(false)
    expect(checkHandler!(mock.windows[0]!.webContentsEmitter, 'media', 'file://', { mediaType: 'audio', isMainFrame: true })).toBe(true)
  })

  it('blocks subframe navigations via will-frame-navigate except the dedicated hermes-iui sandbox shell', () => {
    const win = mock.windows[0]!
    const preventDefault = vi.fn()
    win.webContentsEmitter.emit('will-frame-navigate', { preventDefault })
    expect(preventDefault).toHaveBeenCalledOnce()

    // Non-sandbox URLs and main-frame navigations remain blocked
    const preventExternal = vi.fn()
    win.webContentsEmitter.emit('will-frame-navigate', { preventDefault: preventExternal, isMainFrame: false, url: 'https://example.com' })
    expect(preventExternal).toHaveBeenCalledOnce()

    const preventMain = vi.fn()
    win.webContentsEmitter.emit('will-frame-navigate', { preventDefault: preventMain, isMainFrame: true, url: 'hermes-iui://sandbox/frame#a' })
    expect(preventMain).toHaveBeenCalledOnce()

    const preventBadPath = vi.fn()
    win.webContentsEmitter.emit('will-frame-navigate', { preventDefault: preventBadPath, isMainFrame: false, url: 'hermes-iui://sandbox/other' })
    expect(preventBadPath).toHaveBeenCalledOnce()

    // Exact sandbox frame shell in a subframe is permitted
    const allowSandbox = vi.fn()
    win.webContentsEmitter.emit('will-frame-navigate', { preventDefault: allowSandbox, isMainFrame: false, url: 'hermes-iui://sandbox/frame#iui-1' })
    expect(allowSandbox).not.toHaveBeenCalled()
  })

  it('sanitizes download filenames against ., .., control chars, and path traversal', () => {
    expect(mod.sanitizeDownloadFilename('.')).toBe('attachment')
    expect(mod.sanitizeDownloadFilename('..')).toBe('attachment')
    expect(mod.sanitizeDownloadFilename('...')).toBe('attachment')
    expect(mod.sanitizeDownloadFilename('/tmp/..')).toBe('attachment')
    expect(mod.sanitizeDownloadFilename('\x00\x1f\r\n')).toBe('attachment')
    expect(mod.sanitizeDownloadFilename('report\x00\r\n.pdf')).toBe('report.pdf')
    expect(mod.sanitizeDownloadFilename('dir\\..\\notes.md')).toBe('notes.md')
    expect(mod.sanitizeDownloadFilename('807讲课单.md')).toBe('807讲课单.md')
  })

  it('deduplicates macOS fullscreen close listeners and skips hide when destroyed', () => {
    if (process.platform !== 'darwin') return
    const win = mock.windows[0]!
    win.hide.mockReset()
    win.setFullScreenState(true)
    try {
      const prevent1 = vi.fn()
      const prevent2 = vi.fn()
      win.emitter.emit('close', { preventDefault: prevent1 })
      win.emitter.emit('close', { preventDefault: prevent2 })
      expect(prevent1).toHaveBeenCalledOnce()
      expect(prevent2).toHaveBeenCalledOnce()
      // Only one leave-full-screen listener should be queued while leaving fullscreen
      expect(win.emitter.listenerCount('leave-full-screen')).toBe(1)

      // If window is destroyed before leave-full-screen fires, hide() must NOT be called
      win.setDestroyed(true)
      win.setFullScreenState(false)
      win.emitter.emit('leave-full-screen')
      expect(win.hide).not.toHaveBeenCalled()
    } finally {
      win.setDestroyed(false)
      win.setFullScreenState(false)
    }
  })

  it('tracks active will-download items and cancels + removes hermes-dl-* temp files on will-quit', async () => {
    const win = mock.windows[0]!
    let savedTempPath = ''
    let state: 'progressing' | 'cancelled' | 'completed' = 'progressing'
    const item = Object.assign(new EventEmitter(), {
      getFilename: () => '..',
      getURL: () => 'blob:https://app.local/123',
      setSavePath: (p: string) => {
        savedTempPath = p
        writeFileSync(p, 'partial download data')
      },
      pause: vi.fn(),
      resume: vi.fn(),
      isPaused: () => true,
      getState: () => state,
      cancel: vi.fn(() => {
        state = 'cancelled'
        item.emit('done', {}, 'cancelled')
      })
    })
    // Hold save dialog open so download stays active when will-quit fires
    let releaseDialog!: (val: { canceled: boolean }) => void
    mock.dialogShowSave.mockImplementationOnce(
      () => new Promise<{ canceled: boolean }>((resolve) => { releaseDialog = resolve })
    )

    // Ensure temp dir exists
    await import('node:fs/promises').then((fs) => fs.mkdir(join(mock.dir, 'temp'), { recursive: true }))
    mock.sessionEmitter.emit('will-download', {}, item, win.webContentsEmitter)

    expect(savedTempPath).toContain('hermes-dl-')
    expect(existsSync(savedTempPath)).toBe(true)
    // Verify sanitized defaultPath did not pass '..' to dialog
    expect(mock.dialogShowSave).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ defaultPath: join(mock.dir, 'downloads', 'attachment') })
    )

    // Trigger will-quit while download is active
    mock.appEmitter.emit('before-quit')
    mock.appEmitter.emit('will-quit', { preventDefault: vi.fn() })

    expect(item.cancel).toHaveBeenCalledOnce()
    expect(existsSync(savedTempPath)).toBe(false)
    releaseDialog({ canceled: true })
  })

  it('hardens assertDesktop (origin/destroyed/frame) and wires muse:download-url with TTL preferred filename', async () => {
    const win = mock.windows[0]!
    const downloadHandler = mock.ipcHandlers.get(MUSE_CHANNELS.downloadUrl)
    expect(downloadHandler).toBeTypeOf('function')

    const validEvent = { sender: win.webContentsEmitter, senderFrame: win.webContentsEmitter.mainFrame }
    // Disallowed origin rejected
    win.webContentsEmitter.mainFrame.url = 'https://evil.example/index.html'
    expect(() => downloadHandler!(validEvent, 'https://files.example.com/report.pdf', 'report.pdf')).toThrow('Desktop window required')
    // Missing senderFrame rejected
    expect(() => downloadHandler!({ sender: win.webContentsEmitter, senderFrame: null }, 'https://files.example.com/report.pdf')).toThrow('Desktop window required')
    // Destroyed window rejected
    win.webContentsEmitter.mainFrame.url = 'file:///Applications/Hermes%20Bot.app/Contents/Resources/app.asar/out/renderer/index.html'
    win.setDestroyed(true)
    expect(() => downloadHandler!(validEvent, 'https://files.example.com/report.pdf')).toThrow('Desktop window required')
    win.setDestroyed(false)

    // Non-http(s) URL rejected
    expect(() => downloadHandler!(validEvent, 'file:///etc/passwd', 'passwd')).toThrow('Invalid download URL')
    expect(() => downloadHandler!(validEvent, 'javascript:alert(1)')).toThrow('Invalid download URL')

    // Valid https URL calls downloadURL and records sanitized preferred filename consumed on redirect chain
    win.webContentsEmitter.downloadURL.mockReset()
    downloadHandler!(validEvent, 'https://files.example.com/download?id=42', '../nested/月度报告.pdf')
    expect(win.webContentsEmitter.downloadURL).toHaveBeenCalledWith('https://files.example.com/download?id=42')

    const item = Object.assign(new EventEmitter(), {
      getFilename: () => 'opaque-blob-id',
      getURL: () => 'https://cdn.example.com/final-object',
      getURLChain: () => ['https://files.example.com/download?id=42', 'https://cdn.example.com/final-object'],
      setSavePath: vi.fn(),
      pause: vi.fn(),
      resume: vi.fn(),
      isPaused: () => true,
      getState: () => 'progressing' as const,
      cancel: vi.fn(() => item.emit('done', {}, 'cancelled'))
    })
    mock.dialogShowSave.mockResolvedValueOnce({ canceled: true })
    mock.sessionEmitter.emit('will-download', {}, item, win.webContentsEmitter)
    expect(mock.dialogShowSave).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ defaultPath: join(mock.dir, 'downloads', '月度报告.pdf') })
    )
  })

  it('ships hardened production CSP, macOS entitlements, Windows-safe verify-local, and no dead screenshot harness', async () => {
    const repoRoot = resolve(__dirname, '../..')
    const indexHtml = readFileSync(join(repoRoot, 'src/renderer/index.html'), 'utf8')
    expect(indexHtml).toContain("connect-src 'self' data:;")
    expect(indexHtml).toContain("object-src 'none'; base-uri 'none'; form-action 'none'")
    expect(indexHtml).not.toContain('ws:')
    expect(indexHtml).not.toContain('http://localhost:*')

    const viteConfigSrc = readFileSync(join(repoRoot, 'electron.vite.config.ts'), 'utf8')
    expect(viteConfigSrc).toContain("apply: 'serve'")
    expect(viteConfigSrc).toContain('ws://localhost:* http://localhost:*')

    const entitlements = readFileSync(join(repoRoot, 'build/entitlements.mac.plist'), 'utf8')
    for (const key of [
      'com.apple.security.cs.allow-jit',
      'com.apple.security.cs.allow-unsigned-executable-memory',
      'com.apple.security.cs.disable-library-validation',
      'com.apple.security.device.audio-input'
    ]) {
      expect(entitlements).toContain(`<key>${key}</key>`)
    }

    const builderCfg = readFileSync(join(repoRoot, 'electron-builder.config.cjs'), 'utf8')
    expect(builderCfg).toContain("entitlements: 'build/entitlements.mac.plist'")
    expect(builderCfg).toContain("entitlementsInherit: 'build/entitlements.mac.plist'")
    expect(builderCfg).toContain('NSMicrophoneUsageDescription')

    const verifyLocal = readFileSync(join(repoRoot, 'scripts/verify-local.mjs'), 'utf8')
    expect(verifyLocal).toContain("process.platform === 'win32' ? 'npm.cmd' : 'npm'")
    expect(verifyLocal).toContain("shell: process.platform === 'win32'")

    expect(existsSync(join(repoRoot, 'scripts/screenshot'))).toBe(false)
    const viteShared = readFileSync(join(repoRoot, 'vite.shared.mts'), 'utf8')
    expect(viteShared).not.toContain('vite.web.config.ts')
  })
})
