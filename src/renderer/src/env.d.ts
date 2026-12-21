/// <reference types="vite/client" />
import type { HermesBotBridge } from '@shared/bridge'

declare global {
  interface Window {
    /** Present only inside Electron (exposed by the preload script). */
    electron?: HermesBotBridge
  }
}

export {}
