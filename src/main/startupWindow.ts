import type { BrowserWindow } from 'electron'

export function showWindowOnStartup(
  win: Pick<BrowserWindow, 'isDestroyed' | 'isVisible' | 'show'> & Pick<NodeJS.EventEmitter, 'once' | 'off'>,
  isQuitting: () => boolean
): void {
  // ready-to-show and the fallback timer share exactly one opportunity to show the window.
  const cancel = () => {
    clearTimeout(timer)
    win.off('ready-to-show', show)
    win.off('close', cancel)
  }
  const show = () => {
    cancel()
    if (!isQuitting() && !win.isDestroyed() && !win.isVisible()) win.show()
  }
  const timer = setTimeout(show, 1500)
  win.once('ready-to-show', show)
  win.once('close', cancel)
}
