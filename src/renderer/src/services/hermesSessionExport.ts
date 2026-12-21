import { getBridge } from '@/lib/bridge'
import { downloadBlob } from '@/lib/blobDownload'
import { localizeText, t } from '@/lib/i18n'

export async function downloadHermesSession(accountId: string, sessionId: string): Promise<string> {
  const reply = await getBridge()?.hermes?.rpc({ accountId, op: 'exportSession', sessionId })
  if (!reply?.ok) throw new Error(reply?.message ? localizeText(reply.message) : t('导出会话失败'))
  const data = reply.data as { filename?: string; content?: unknown } | null
  if (typeof data?.content !== 'string') throw new Error(t('网关未返回可导出的会话内容'))
  const filename = data.filename || `hermes-session-${sessionId}.json`
  downloadBlob(new Blob([data.content], { type: 'application/json;charset=utf-8' }), filename)
  return filename
}
