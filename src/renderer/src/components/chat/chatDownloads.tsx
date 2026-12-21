import { createContext, useContext, useState, useSyncExternalStore, type ReactNode } from 'react'

interface DownloadStatus {
  busy?: boolean
  downloaded?: boolean
  error?: string
}

const empty = new Map<string, DownloadStatus>()

export function createChatDownloads() {
  const messages = new Map<string, ReadonlyMap<string, DownloadStatus>>()
  const listeners = new Set<() => void>()
  const snapshot = (message: string) => messages.get(message) ?? empty
  const update = (message: string, file: string, status: DownloadStatus) => {
    const files = new Map(snapshot(message))
    if (status.busy || status.downloaded || status.error) files.set(file, status)
    else files.delete(file)
    if (files.size) messages.set(message, files)
    else messages.delete(message)
    for (const listener of listeners) listener()
  }
  return {
    snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async download(message: string, file: string, save: () => Promise<boolean>) {
      const previous = snapshot(message).get(file)
      if (previous?.busy) return
      update(message, file, { busy: true, downloaded: previous?.downloaded })
      try {
        const saved = await save()
        update(message, file, { downloaded: saved || previous?.downloaded })
      } catch (error) {
        update(message, file, {
          downloaded: previous?.downloaded,
          error: error instanceof Error ? error.message : String(error)
        })
      }
    }
  }
}

const ChatDownloadContext = createContext<ReturnType<typeof createChatDownloads> | undefined>(undefined)
export const ChatDownloadMessage = createContext('')

export function ChatDownloadsProvider({ children }: { children: ReactNode }) {
  const [downloads] = useState(createChatDownloads)
  return <ChatDownloadContext.Provider value={downloads}>{children}</ChatDownloadContext.Provider>
}

export function useChatDownloads() {
  const conversation = useContext(ChatDownloadContext)
  const message = useContext(ChatDownloadMessage)
  const [downloads] = useState(() => conversation ?? createChatDownloads())
  const snapshot = () => downloads.snapshot(message)
  return {
    files: useSyncExternalStore(downloads.subscribe, snapshot, snapshot),
    download: (file: string, save: () => Promise<boolean>) => downloads.download(message, file, save)
  }
}
