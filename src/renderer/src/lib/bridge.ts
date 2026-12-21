import type { HermesBotBridge } from '@shared/bridge'

/**
 * Safe accessor for the preload bridge. Returns `undefined` when the renderer
 * runs in a plain browser (`npm run dev:web`), so callers must handle that.
 */
export function getBridge(): HermesBotBridge | undefined {
  return typeof window === 'undefined' ? undefined : window.electron
}

export const runtimePlatform: string = getBridge()?.platform ?? 'web'
