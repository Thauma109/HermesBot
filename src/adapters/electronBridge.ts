import type { HermesBotBridge } from '@shared/bridge'

/** Renderer-only accessor; adapters ship in the web bundle. */
export function getHermesBotBridge(): HermesBotBridge | undefined {
  return (globalThis as { window?: { electron?: HermesBotBridge } }).window?.electron
}
