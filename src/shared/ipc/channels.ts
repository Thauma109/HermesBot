/**
 * Shared IPC channel names and protocol constants between renderer, preload, and main.
 */

export const MUSE_CHANNELS = {
  downloadResult: 'hermes-bot:download-result',
  downloadUrl: 'muse:download-url',
  getProxy: 'hermes-bot:proxy:get',
  setProxy: 'hermes-bot:proxy:set'
} as const

export const HERMES_RECENT_HISTORY_LIMIT = 30
export const HERMES_COMPRESSION_TIMEOUT_MS = 660_000

export const HERMES_CHANNELS = {
  configure: 'hermes-bot:configure',
  detectLocal: 'hermes-bot:detect-local',
  authStatus: 'hermes-bot:auth-status',
  listAccounts: 'hermes-bot:list-accounts',
  syncProfiles: 'hermes-bot:sync-profiles',
  disconnectGateway: 'hermes-bot:disconnect-gateway',
  deleteGateway: 'hermes-bot:delete-gateway',
  clearAuth: 'hermes-bot:clear-auth',
  rpc: 'hermes-bot:rpc',
  event: 'hermes-bot:event',
  voiceChunk: 'hermes:voice-chunk',
  voiceTranscript: 'hermes:voice-transcript'
} as const
