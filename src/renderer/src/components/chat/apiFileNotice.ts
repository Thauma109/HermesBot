import { apiFileContent, MAX_API_TEXT_ATTACHMENT_BYTES } from '@shared/hermesApiFileContent'
import type { AttachmentMeta } from '@adapters/types'
import { t } from '@/lib/i18n'

const limits = new WeakMap<AttachmentMeta, AttachmentMeta['apiFileScope']>()

export function apiFileScope(file: AttachmentMeta): AttachmentMeta['apiFileScope'] {
  if (file.apiFileScope) return file.apiFileScope
  if (!file.dataBase64 || file.mimeType.startsWith('image/')) return undefined
  if (limits.has(file)) return limits.get(file)
  const content = apiFileContent(file)
  const scope = content.kind === 'metadata' ? 'metadata'
    : content.kind === 'text' && content.truncated ? 'excerpt' : undefined
  limits.set(file, scope)
  return scope
}

export function apiFileNotice(file: AttachmentMeta): string | undefined {
  switch (apiFileScope(file)) {
    case 'metadata': return t('API Key 模式仅发送文件信息')
    case 'excerpt': return t('API Key 模式仅发送前 {kb} KiB 正文', { kb: MAX_API_TEXT_ATTACHMENT_BYTES / 1024 })
  }
}
