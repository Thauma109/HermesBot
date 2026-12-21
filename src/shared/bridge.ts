import type {
  AttachmentDownloadResult,
  HermesAuthStatus,
  HermesConfigureRequest,
  HermesLocalDetection,
  HermesMainEvent,
  HermesProfileView,
  HermesRpcRequest,
  HermesRpcResponse,
  HermesVoiceChunkPayload,
  HermesVoiceTranscriptEvent,
  MuseProxyConfigInput,
  MuseProxyView
} from './ipc'

/** Minimal proxy helpers shared with Hermes API Key mode. */
export interface MuseBridge {
  onDownloadResult?(listener: (result: AttachmentDownloadResult) => void): () => void
  downloadUrl?(url: string, filename?: string): Promise<void>
  getProxy?(accountId: string): Promise<MuseProxyView>
  setProxy?(accountId: string, config: MuseProxyConfigInput): Promise<MuseProxyView>
}

export interface HermesBridge {
  configure(request: HermesConfigureRequest): Promise<HermesAuthStatus>
  detectLocal(baseUrl?: string): Promise<HermesLocalDetection>
  authStatus(accountId: string, forceRefresh?: boolean): Promise<HermesAuthStatus>
  disconnectGateway?(id: string): Promise<{ ok: true; accountIds: string[] }>
  deleteGateway?(id: string): Promise<{ ok: true; accountIds: string[] }>
  syncProfiles(accountId: string, all?: boolean): Promise<HermesProfileView[]>
  listAccounts(): Promise<HermesAuthStatus[]>
  clearAuth(accountId: string): Promise<void>
  rpc(request: HermesRpcRequest): Promise<HermesRpcResponse>
  onEvent(listener: (event: HermesMainEvent) => void): () => void
  sendVoiceChunk?(payload: HermesVoiceChunkPayload): void
  onVoiceTranscript?(listener: (event: HermesVoiceTranscriptEvent) => void): () => void
}

export interface HermesBotBridge {
  readonly platform: string
  readonly versions: {
    readonly electron: string
    readonly chrome: string
    readonly node: string
  }
  readonly muse?: MuseBridge
  readonly hermes: HermesBridge
}
