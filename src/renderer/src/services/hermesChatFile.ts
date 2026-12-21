import { getBridge } from '@/lib/bridge'
import { localizeText, t } from '@/lib/i18n'
import { hermesLoginVersion, onHermesLoginChange } from '@/store/hermesLogin'
import type { HermesWorkspaceMode } from '@shared/ipc'

export interface HermesChatFileData {
  dataBase64: string
  mimeType: string
  filename?: string
}

function dedupeInFlight<T>(map: Map<string, Promise<T>>, key: string, runner: () => Promise<T>): Promise<T> {
  const current = map.get(key)
  if (current) return current
  const request = runner().finally(() => {
    if (map.get(key) === request) map.delete(key)
  })
  map.set(key, request)
  return request
}

async function fetchChatFile(
  accountId: string,
  sessionId: string,
  source: string,
  messageId?: string
): Promise<HermesChatFileData> {
  const reply = await getBridge()?.hermes?.rpc({ accountId, sessionId, source, op: 'chatFile', ...(messageId && { messageId }) })
  if (!reply?.ok) throw new Error(reply?.message ? localizeText(reply.message) : t('无法读取网关附件'))
  const data = reply.data as { dataBase64?: string; mimeType?: string; filename?: string } | undefined
  if (typeof data?.dataBase64 !== 'string' || typeof data.mimeType !== 'string') throw new Error(t('网关未返回可用的附件'))
  return { dataBase64: data.dataBase64, mimeType: data.mimeType, filename: data.filename }
}

async function fetchWorkspaceBinaryFile(
  accountId: string,
  path: string,
  mode: HermesWorkspaceMode = 'fs',
  sessionId?: string
): Promise<HermesChatFileData> {
  const reply = await getBridge()?.hermes?.rpc({
    accountId,
    op: 'readWorkspaceBinaryFile',
    path,
    mode,
    ...(sessionId && { sessionId })
  })
  if (!reply?.ok) throw new Error(reply?.message ? localizeText(reply.message) : t('无法读取工作区文件'))
  const data = reply.data as { dataBase64?: string; mimeType?: string; filename?: string } | undefined
  if (typeof data?.dataBase64 !== 'string' || typeof data.mimeType !== 'string') {
    throw new Error(t('网关未返回可用的工作区文件'))
  }
  return { dataBase64: data.dataBase64, mimeType: data.mimeType, filename: data.filename }
}

async function saveWorkspaceFile(
  accountId: string,
  path: string,
  mode: HermesWorkspaceMode = 'fs',
  sessionId?: string
): Promise<boolean> {
  const reply = await getBridge()?.hermes?.rpc({
    accountId,
    op: 'downloadWorkspaceFile',
    path,
    mode,
    ...(sessionId && { sessionId })
  })
  if (!reply?.ok) throw new Error(reply?.message ? localizeText(reply.message) : t('无法下载工作区文件'))
  return (reply.data as { saved?: boolean })?.saved === true
}

const pendingChatReads = new Map<string, Promise<HermesChatFileData>>()
const pendingWorkspaceReads = new Map<string, Promise<HermesChatFileData>>()
const pendingWorkspaceDownloads = new Map<string, Promise<boolean>>()

function parsePendingAccountId(key: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(key)
    return Array.isArray(parsed) && typeof parsed[0] === 'string' && parsed[0].length > 0
      ? parsed[0]
      : undefined
  } catch {
    return undefined
  }
}

function dropPendingForLoginChange<T>(map: Map<string, Promise<T>>, changed: (accountId: string) => boolean) {
  for (const key of [...map.keys()]) {
    const accountId = parsePendingAccountId(key)
    if (!accountId || changed(accountId)) map.delete(key)
  }
}

onHermesLoginChange(changed => {
  dropPendingForLoginChange(pendingChatReads, changed)
  dropPendingForLoginChange(pendingWorkspaceReads, changed)
  dropPendingForLoginChange(pendingWorkspaceDownloads, changed)
})

export function readHermesChatFile(accountId: string, sessionId: string, source: string, messageId?: string) {
  const key = JSON.stringify([accountId, hermesLoginVersion(accountId), sessionId, source, messageId])
  return dedupeInFlight(pendingChatReads, key, () => fetchChatFile(accountId, sessionId, source, messageId))
}

export async function downloadHermesChatFile(accountId: string, sessionId: string, source: string, messageId?: string) {
  const reply = await getBridge()?.hermes?.rpc({
    accountId, sessionId, source, op: 'downloadChatFile', ...(messageId && { messageId })
  })
  if (!reply?.ok) throw new Error(reply?.message ? localizeText(reply.message) : t('无法下载网关附件'))
  return (reply.data as { saved?: boolean })?.saved === true
}

export function readHermesWorkspaceBinaryFile(
  accountId: string,
  path: string,
  mode: HermesWorkspaceMode = 'fs',
  sessionId?: string
) {
  const key = JSON.stringify([accountId, hermesLoginVersion(accountId), path, mode, sessionId])
  return dedupeInFlight(pendingWorkspaceReads, key, () => fetchWorkspaceBinaryFile(accountId, path, mode, sessionId))
}

export function downloadHermesWorkspaceFile(
  accountId: string,
  path: string,
  mode: HermesWorkspaceMode = 'fs',
  sessionId?: string
) {
  const key = JSON.stringify([accountId, hermesLoginVersion(accountId), path, mode, sessionId])
  return dedupeInFlight(pendingWorkspaceDownloads, key, () => saveWorkspaceFile(accountId, path, mode, sessionId))
}
