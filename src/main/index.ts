import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, powerMonitor, shell } from 'electron'
import { MUSE_CHANNELS, validateAccountId, validateProxyConfig } from '@shared/ipc'
import { handleHermesSystemResume, registerHermesIpc } from './hermes/hermesIpc'
import { safeExternalHttpUrl } from '@shared/hermesApiUrl'
import { cancelAllHermesRuns } from './hermes/hermesClient'
import { clearDashboardState } from './hermes/hermesDashboardAccount'
import { closeDashboardConnections } from './hermes/hermesDashboard'
import { getHermesAccountMetadata } from './hermes/hermesStore'
import { getProxyView, saveProxyConfig } from './accountProxy'
import { closeProxyDispatchers } from './proxyTransport'
import { moveDownloadedFile } from './downloadMove'
import { getAppWindowIcon } from './appIcon'
import { isAllowedRendererOrigin } from './rendererOrigin'
import { isAllowedIuiFrameUrl, registerIuiSandboxProtocol, registerIuiSandboxScheme } from './iuiSandboxProtocol'
import { showWindowOnStartup } from './startupWindow'
import { migrateLegacyUserData } from './userDataMigration'
import { sanitizeErrorDetail } from './secretRedaction'

export { isAllowedRendererOrigin }

// Use Hermes Bot as the Electron app name (userData dir + macOS Keychain service).
app.setName('Hermes Bot')
registerIuiSandboxScheme()

const isMac = process.platform === 'darwin'
let mainWindow: BrowserWindow | null = null
let quitting = false
const activeDownloads = new Map<string, Electron.DownloadItem>()
const pendingDownloadTempPaths = new Set<string>()
const DOWNLOAD_FILENAME_TTL_MS = 60_000
const MAX_PENDING_DOWNLOAD_FILENAMES = 64
const pendingDownloadFilenames = new Map<string, { filename: string; expiresAt: number }>()

function evictExpiredDownloadFilenames(now = Date.now()): void {
  for (const [key, entry] of pendingDownloadFilenames) {
    if (entry.expiresAt <= now) pendingDownloadFilenames.delete(key)
  }
}

function normalizePendingDownloadKey(url: string): string {
  return url.split('#', 1)[0] ?? url
}

function recordPendingDownloadFilename(url: string, filename: string, now = Date.now()): void {
  evictExpiredDownloadFilenames(now)
  const key = normalizePendingDownloadKey(url)
  pendingDownloadFilenames.delete(key)
  while (pendingDownloadFilenames.size >= MAX_PENDING_DOWNLOAD_FILENAMES) {
    const oldest = pendingDownloadFilenames.keys().next().value
    if (oldest === undefined) break
    pendingDownloadFilenames.delete(oldest)
  }
  pendingDownloadFilenames.set(key, { filename, expiresAt: now + DOWNLOAD_FILENAME_TTL_MS })
}

function consumePendingDownloadFilename(item: Electron.DownloadItem, now = Date.now()): string | undefined {
  evictExpiredDownloadFilenames(now)
  const candidates: string[] = []
  const directUrl = item.getURL?.()
  if (typeof directUrl === 'string' && directUrl) candidates.push(normalizePendingDownloadKey(directUrl))
  const firstChainUrl = item.getURLChain?.()?.[0]
  if (typeof firstChainUrl === 'string' && firstChainUrl) {
    const normalizedChain = normalizePendingDownloadKey(firstChainUrl)
    if (!candidates.includes(normalizedChain)) candidates.push(normalizedChain)
  }
  for (const candidate of candidates) {
    const entry = pendingDownloadFilenames.get(candidate)
    if (entry) {
      pendingDownloadFilenames.delete(candidate)
      return entry.filename
    }
  }
  return undefined
}

export function sanitizeDownloadFilename(raw: unknown): string {
  if (typeof raw !== 'string') return 'attachment'
  const normalized = raw.replace(/[\x00-\x1f\x7f\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069]/g, '').replace(/\\/g, '/').trim()
  const base = basename(normalized).trim()
  if (!base || base === '.' || base === '..' || /^[\s.]+$/.test(base)) {
    return 'attachment'
  }
  return base.slice(0, 255)
}

export function isAllowedPermissionRequest(
  permission: string,
  details: {
    mediaTypes?: readonly string[]
    securityOrigin?: string
    requestingUrl?: string
    isMainFrame?: boolean
  } | undefined,
  opts: { isPackaged: boolean; devRendererUrl?: string; webContentsUrl?: string }
): boolean {
  if (details?.isMainFrame === false) return false
  if (permission === 'media') {
    const mediaTypes = details?.mediaTypes
    if (!Array.isArray(mediaTypes) || mediaTypes.length === 0 || !mediaTypes.every((t) => t === 'audio')) {
      return false
    }
  } else if (permission !== 'clipboard-sanitized-write') {
    return false
  }
  const candidates = [details?.requestingUrl, details?.securityOrigin].filter(
    (value): value is string => typeof value === 'string' && value.trim().length > 0
  )
  if (candidates.length > 0) {
    return candidates.every((candidate) => isAllowedRendererOrigin(candidate, opts))
  }
  return isAllowedRendererOrigin(opts.webContentsUrl, opts)
}

export function isAllowedPermissionCheck(
  permission: string,
  requestingOrigin: string,
  details: {
    mediaType?: string
    securityOrigin?: string
    requestingUrl?: string
    isMainFrame?: boolean
  } | undefined,
  opts: { isPackaged: boolean; devRendererUrl?: string; webContentsUrl?: string }
): boolean {
  if (details?.isMainFrame === false) return false
  if (permission === 'media') {
    if (details?.mediaType !== 'audio') return false
  } else if (permission !== 'clipboard-sanitized-write') {
    return false
  }
  const candidates = [requestingOrigin, details?.requestingUrl, details?.securityOrigin].filter(
    (value): value is string => typeof value === 'string' && value.trim().length > 0
  )
  if (candidates.length > 0) {
    return candidates.every((candidate) => isAllowedRendererOrigin(candidate, opts))
  }
  return isAllowedRendererOrigin(opts.webContentsUrl, opts)
}

function cleanupActiveDownloads(clearTrackedPaths = false): void {
  for (const [tempPath, item] of [...activeDownloads.entries()]) {
    activeDownloads.delete(tempPath)
    try {
      if (item.getState() === 'progressing') item.cancel()
    } catch {
      /* ignore download cancel errors during quit */
    }
  }
  for (const tempPath of [...pendingDownloadTempPaths]) {
    try {
      rmSync(tempPath, { force: true })
    } catch {
      /* ignore temp file cleanup errors during quit */
    }
    if (clearTrackedPaths) pendingDownloadTempPaths.delete(tempPath)
  }
}

if (!app.commandLine.hasSwitch('user-data-dir')) {
  try {
    const { targetDir } = migrateLegacyUserData(app.getPath('appData'))
    app.setPath('userData', targetDir)
  } catch {
    /* ignore migration failures on startup */
  }
}

// Two instances share userData and race on every JSON store and on
// Chromium's profile; hand the second launch over to the first.
const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (quitting || !mainWindow || mainWindow.isDestroyed()) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  })
}

function redactErrorText(text: string): string {
  return sanitizeErrorDetail(text, undefined, Number.POSITIVE_INFINITY)
}

function sanitizeStackTopLine(stack: string | undefined): string {
  if (!stack) return ''
  const frame = stack.split('\n').find((line) => /^\s*at\s/.test(line))?.trim()
  if (!frame) return ''
  const home = homedir()
  const masked = home ? frame.split(home).join('~') : frame
  return redactErrorText(masked).slice(0, 200)
}

// A stray rejection or transient socket error in a timer/proxy/IPC handler
// should be logged cleanly instead of crashing the whole desktop workspace.
process.on('unhandledRejection', (reason) => {
  console.error('[hermesbot] unhandled rejection:', reason instanceof Error ? reason.name : typeof reason)
})
process.on('uncaughtException', (error) => {
  const message = redactErrorText(error?.message || '').slice(0, 240)
  const topFrame = sanitizeStackTopLine(error?.stack)
  console.error('[hermesbot] uncaught exception:', error?.name || 'Error', message, topFrame)
})

function createMainWindow(): BrowserWindow {
  const windowIcon = getAppWindowIcon()
  const win = new BrowserWindow({
    width: 960,
    height: 720,
    minWidth: 960,
    minHeight: 620,
    show: false,
    title: 'Hermes Bot',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0e0e0e' : '#f5f5f5',
    autoHideMenuBar: true,
    ...(windowIcon ? { icon: windowIcon } : {}),
    ...(isMac ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 18, y: 28 } } : {}),
    webPreferences: {
      backgroundThrottling: false,
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })

  showWindowOnStartup(win, () => quitting)

  // On macOS the red button hides the window while leaving Hermes connected.
  let pendingFullscreenHide = false
  win.on('close', (event) => {
    if (isMac && !quitting) {
      event.preventDefault()
      // Hiding a fullscreen window leaves an empty black Space behind.
      if (win.isFullScreen()) {
        if (!pendingFullscreenHide) {
          pendingFullscreenHide = true
          win.once('leave-full-screen', () => {
            pendingFullscreenHide = false
            if (!quitting && !win.isDestroyed()) win.hide()
          })
        }
        win.setFullScreen(false)
      } else {
        win.hide()
      }
    }
  })
  win.on('closed', () => {
    pendingFullscreenHide = false
    if (mainWindow === win) mainWindow = null
  })

  const session = win.webContents.session
  const permissionOriginOpts = () => ({
    isPackaged: app.isPackaged,
    devRendererUrl: process.env['ELECTRON_RENDERER_URL']
  })
  session.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const mediaDetails = details as {
      mediaTypes?: readonly string[]
      securityOrigin?: string
      requestingUrl?: string
      isMainFrame?: boolean
    }
    callback(
      isAllowedPermissionRequest(permission, mediaDetails, {
        ...permissionOriginOpts(),
        webContentsUrl: webContents?.getURL?.()
      })
    )
  })
  session.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
    return isAllowedPermissionCheck(permission, requestingOrigin, details, {
      ...permissionOriginOpts(),
      webContentsUrl: webContents?.getURL?.()
    })
  })

  const onDownload = (_event: Electron.Event, item: Electron.DownloadItem, sender: Electron.WebContents) => {
    if (sender !== win.webContents) return
    const preferredFilename = consumePendingDownloadFilename(item)
    const filename = sanitizeDownloadFilename(preferredFilename ?? item.getFilename())
    const url = item.getURL()
    const notify = (state: 'completed' | 'cancelled' | 'interrupted') => {
      if (url.startsWith('blob:') && !sender.isDestroyed()) sender.send(MUSE_CHANNELS.downloadResult, { url, state })
    }
    const tempPath = join(app.getPath('temp'), `hermes-dl-${randomUUID()}`)
    activeDownloads.set(tempPath, item)
    pendingDownloadTempPaths.add(tempPath)
    item.setSavePath(tempPath)
    const donePromise = new Promise<'completed' | 'cancelled' | 'interrupted'>((resolve) => {
      item.once('done', (_doneEvent, state) => resolve(state))
    })
    item.pause()

    void (async () => {
      try {
        let destination: string | undefined
        try {
          if (!win.isDestroyed()) {
            const result = await dialog.showSaveDialog(win, {
              title: '保存附件',
              buttonLabel: '保存',
              defaultPath: join(app.getPath('downloads'), filename)
            })
            if (!result.canceled) destination = result.filePath
          }
        } catch {
          destination = undefined
        }

        if (!destination) {
          if (item.getState() === 'progressing') item.cancel()
          await donePromise
          await unlink(tempPath).catch(() => undefined)
          notify('cancelled')
          return
        }

        if (item.isPaused()) item.resume()
        const state = await donePromise
        if (state !== 'completed') {
          await unlink(tempPath).catch(() => undefined)
          notify(state)
          if (!win.isDestroyed() && state === 'interrupted') {
            void dialog.showMessageBox(win, {
              type: 'error',
              message: '下载未完成',
              detail: filename + ' 下载中断，请重新下载。',
              buttons: ['知道了']
            })
          }
          return
        }

        try {
          await moveDownloadedFile(tempPath, destination)
          notify('completed')
        } catch {
          await unlink(tempPath).catch(() => undefined)
          notify('interrupted')
          if (!win.isDestroyed()) {
            void dialog.showMessageBox(win, {
              type: 'error',
              message: '下载未完成',
              detail: filename + ' 保存失败，请重新下载。',
              buttons: ['知道了']
            })
          }
        }
      } finally {
        activeDownloads.delete(tempPath)
        pendingDownloadTempPaths.delete(tempPath)
      }
    })()
  }
  session.on('will-download', onDownload)
  win.once('closed', () => session.off('will-download', onDownload))

  // Never open new Electron windows from the renderer; hand http(s) links to the OS.
  win.webContents.setWindowOpenHandler(({ url }) => {
    const safeUrl = safeExternalHttpUrl(url)
    if (safeUrl) void shell.openExternal(safeUrl)
    return { action: 'deny' }
  })

  // The app is a single page: block navigations (e.g. a file dropped onto the
  // window) that would replace the UI. Reloads are not affected.
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  win.webContents.on('will-frame-navigate', (event) => {
    if (!event?.isMainFrame && isAllowedIuiFrameUrl(event?.url)) return
    event.preventDefault()
  })

  // Self-heal if Chromium's renderer process crashes or runs out of memory.
  win.webContents.on('render-process-gone', (_event, details) => {
    console.error('[hermesbot] renderer gone:', details.reason, 'exitCode=', details.exitCode)
    if (details.reason !== 'clean-exit') {
      try { cancelAllHermesRuns('*') } catch { /* ignore */ }
      try { clearDashboardState('*') } catch { /* ignore */ }
    }
    if (!quitting && !win.isDestroyed() && details.reason !== 'clean-exit') {
      setTimeout(() => {
        if (!quitting && !win.isDestroyed()) win.webContents.reload()
      }, 600)
    }
  })
  win.on('unresponsive', () => {
    console.warn('[hermesbot] main window became unresponsive')
  })

  const devUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && devUrl) {
    void win.loadURL(devUrl)
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }

  return win
}

let shutdownStarted = false
let shutdownFinished = false

app.on('before-quit', () => {
  quitting = true
})

// The renderer flushes its outbox on unload. Cancelling a run while that window
// is still alive can wake its queue and submit the next message during exit.
app.on('will-quit', (event) => {
  if (!gotLock || shutdownFinished) return
  event.preventDefault()
  if (shutdownStarted) return
  shutdownStarted = true
  cleanupActiveDownloads(false)
  const finish = () => {
    if (shutdownFinished) return
    shutdownFinished = true
    clearTimeout(deadline)
    cleanupActiveDownloads(true)
    // A fast promise can settle before Electron has finished cancelling will-quit.
    setImmediate(() => app.quit())
  }
  const deadline = setTimeout(finish, 2500)
  void Promise.allSettled([
    Promise.resolve().then(() => cancelAllHermesRuns('*')),
    Promise.resolve().then(() => clearDashboardState('*')),
    closeDashboardConnections(),
    closeProxyDispatchers()
  ]).finally(finish)
})

app.whenReady().then(() => {
  if (!gotLock || quitting) return
  registerIuiSandboxProtocol()
  registerHermesIpc(() => mainWindow)
  // The Hermes API Key mode shares the existing account proxy store.
  const assertDesktop = (event: Electron.IpcMainInvokeEvent): BrowserWindow => {
    const win = mainWindow
    if (
      !win ||
      win.isDestroyed() ||
      !event?.senderFrame ||
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame ||
      !isAllowedRendererOrigin(event.senderFrame.url, {
        isPackaged: app.isPackaged,
        devRendererUrl: process.env['ELECTRON_RENDERER_URL']
      })
    ) {
      throw new Error('Desktop window required')
    }
    return win
  }
  const assertAccount = (accountId: unknown): string => {
    const id = validateAccountId(accountId)
    if (!getHermesAccountMetadata(id)) {
      throw new TypeError('Invalid Hermes account')
    }
    return id
  }
  ipcMain.handle(MUSE_CHANNELS.downloadUrl, (event, rawUrl: unknown, rawFilename?: unknown) => {
    const win = assertDesktop(event)
    const safeUrl = safeExternalHttpUrl(rawUrl)
    if (!safeUrl) {
      throw new TypeError('Invalid download URL')
    }
    if (rawFilename !== undefined) {
      if (typeof rawFilename !== 'string') {
        throw new TypeError('Invalid download filename')
      }
      const trimmed = rawFilename.trim()
      if (trimmed) {
        recordPendingDownloadFilename(safeUrl, sanitizeDownloadFilename(trimmed))
      }
    }
    win.webContents.downloadURL(safeUrl)
  })
  ipcMain.handle(MUSE_CHANNELS.getProxy, (event, accountId: unknown) => {
    assertDesktop(event)
    return getProxyView(assertAccount(accountId))
  })
  ipcMain.handle(MUSE_CHANNELS.setProxy, async (event, accountId: unknown, config: unknown) => {
    assertDesktop(event)
    const id = assertAccount(accountId)
    const proxy = validateProxyConfig(config)
    if (getHermesAccountMetadata(id)?.authMode === 'dashboard' && proxy.mode !== 'direct') {
      throw new Error('Hermes Dashboard 登录需要直连')
    }
    const saved = await saveProxyConfig(id, proxy)
    cancelAllHermesRuns(id)
    return saved
  })

  let lastResumeAt = 0
  const onSystemResume = () => {
    if (quitting) return
    const now = Date.now()
    if (now - lastResumeAt < 5_000) return
    lastResumeAt = now
    handleHermesSystemResume()
  }
  powerMonitor?.on?.('resume', onSystemResume)
  powerMonitor?.on?.('unlock-screen', onSystemResume)

  mainWindow = createMainWindow()

  app.on('activate', () => {
    if (quitting) return
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show()
    else mainWindow = createMainWindow()
  })
})

app.on('window-all-closed', () => {
  if (!isMac) app.quit()
})
