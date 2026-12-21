import { contextBridge, ipcRenderer } from 'electron'
import type { HermesBotBridge } from '@shared/bridge'
import {
  HERMES_CHANNELS,
  MUSE_CHANNELS,
  type AttachmentDownloadResult,
  type HermesAuthStatus,
  type HermesConfigureRequest,
  type HermesMainEvent,
  type HermesVoiceChunkPayload,
  type HermesVoiceTranscriptEvent
} from '@shared/ipc'

type HermesDesktopBridge = Pick<HermesBotBridge, 'platform' | 'versions' | 'hermes'> & {
  muse: NonNullable<HermesBotBridge['muse']>
}

// An invoke reply and a webContents.send notification can arrive in either order.
// Finish Dashboard configure after its own login event, before profile sync subscribes.
async function configure(request: HermesConfigureRequest): Promise<HermesAuthStatus> {
  if (!request?.dashboardLogin) return ipcRenderer.invoke(HERMES_CHANNELS.configure, request)
  const received = new Map<string, Set<string>>()
  const latestByAccount = new Map<string, string | undefined>()
  let expectedAccountId: string | undefined
  let expectedReceipt: string | undefined
  let confirm: (() => void) | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const onLogin = (_event: unknown, payload: HermesMainEvent) => {
    if (payload?.type !== 'login' || typeof payload.accountId !== 'string' || !payload.accountId) return
    if (payload.accountId === '*' && !payload.signedIn) {
      latestByAccount.clear()
      return
    }
    const receipt = payload.signedIn ? payload.loginReceipt : undefined
    latestByAccount.set(payload.accountId, receipt)
    if (receipt) {
      let receipts = received.get(payload.accountId)
      if (!receipts) {
        receipts = new Set<string>()
        received.set(payload.accountId, receipts)
      }
      receipts.add(receipt)
    }
    if (expectedAccountId && expectedReceipt && payload.accountId === expectedAccountId && receipt === expectedReceipt) {
      confirm?.()
    }
  }
  ipcRenderer.on(HERMES_CHANNELS.event, onLogin)
  try {
    const status: HermesAuthStatus = await ipcRenderer.invoke(HERMES_CHANNELS.configure, request)
    expectedAccountId = typeof status.accountId === 'string' ? status.accountId.trim() : ''
    expectedReceipt = status.loginReceipt
    if (!status.signedIn || !expectedAccountId || !expectedReceipt) return status
    if (!received.get(expectedAccountId)?.has(expectedReceipt)) {
      await new Promise<void>((resolve, reject) => {
        confirm = resolve
        timer = setTimeout(() => reject(new Error('已登录，但未收到对应的登录通知，请刷新网关状态')), 5_000)
      })
    }
    if (latestByAccount.get(expectedAccountId) !== expectedReceipt) throw new Error('Hermes 连接已更改，请重试')
    return status
  } finally {
    clearTimeout(timer)
    ipcRenderer.removeListener(HERMES_CHANNELS.event, onLogin)
  }
}

const bridge: HermesDesktopBridge = {
  platform: process.platform,
  versions: {
    electron: process.versions.electron ?? '',
    chrome: process.versions.chrome ?? '',
    node: process.versions.node ?? ''
  },
  muse: {
    onDownloadResult: (listener) => {
      const handler = (_event: unknown, result: AttachmentDownloadResult) => listener(result)
      ipcRenderer.on(MUSE_CHANNELS.downloadResult, handler)
      return () => ipcRenderer.removeListener(MUSE_CHANNELS.downloadResult, handler)
    },
    downloadUrl: (url, filename) => ipcRenderer.invoke(MUSE_CHANNELS.downloadUrl, url, filename),
    getProxy: (accountId) => ipcRenderer.invoke(MUSE_CHANNELS.getProxy, accountId),
    setProxy: (accountId, config) => ipcRenderer.invoke(MUSE_CHANNELS.setProxy, accountId, config)
  },
  hermes: {
    configure,
    detectLocal: (baseUrl) => ipcRenderer.invoke(HERMES_CHANNELS.detectLocal, baseUrl),
    authStatus: (accountId, forceRefresh) => ipcRenderer.invoke(HERMES_CHANNELS.authStatus, accountId, forceRefresh),
    disconnectGateway: (id) => ipcRenderer.invoke(HERMES_CHANNELS.disconnectGateway, id),
    deleteGateway: (id) => ipcRenderer.invoke(HERMES_CHANNELS.deleteGateway, id),
    syncProfiles: (id, all) => ipcRenderer.invoke(HERMES_CHANNELS.syncProfiles, id, all),
    listAccounts: () => ipcRenderer.invoke(HERMES_CHANNELS.listAccounts),
    clearAuth: (accountId) => ipcRenderer.invoke(HERMES_CHANNELS.clearAuth, accountId),
    rpc: (request) => ipcRenderer.invoke(HERMES_CHANNELS.rpc, request),
    onEvent: (listener) => {
      const handler = (_event: unknown, payload: HermesMainEvent) => listener(payload)
      ipcRenderer.on(HERMES_CHANNELS.event, handler)
      return () => ipcRenderer.removeListener(HERMES_CHANNELS.event, handler)
    },
    sendVoiceChunk: (payload: HermesVoiceChunkPayload) => {
      ipcRenderer.send(HERMES_CHANNELS.voiceChunk, payload)
    },
    onVoiceTranscript: (listener) => {
      const handler = (_event: unknown, payload: HermesVoiceTranscriptEvent) => listener(payload)
      ipcRenderer.on(HERMES_CHANNELS.voiceTranscript, handler)
      return () => ipcRenderer.removeListener(HERMES_CHANNELS.voiceTranscript, handler)
    }
  },
}

contextBridge.exposeInMainWorld('electron', bridge)
