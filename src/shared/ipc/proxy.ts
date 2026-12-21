/**
 * Per-account proxy IPC types shared across renderer, preload, and main.
 */

export type MuseProxyMode = 'direct' | 'http' | 'https' | 'socks5' | 'socks5h'

/** Renderer-safe proxy view (password never returned). */
export interface MuseProxyView {
  mode: MuseProxyMode
  host?: string
  port?: number
  username?: string
  hasPassword: boolean
}

export interface MuseProxyConfigInput {
  mode: MuseProxyMode
  host?: string
  port?: number
  username?: string
  /** Empty string keeps previous password when hasPassword. */
  password?: string
}
