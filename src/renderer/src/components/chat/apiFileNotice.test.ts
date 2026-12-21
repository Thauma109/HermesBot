import { expect, it } from 'vitest'
import type { AttachmentMeta } from '@adapters/types'
import type { ChatMessage } from '@/types'
import { toPersistedMessageList } from '@/store/delivery'
import { apiFileNotice, apiFileScope } from './apiFileNotice'

it('keeps the original API attachment limit on local history cards after file bytes are dropped', () => {
  const files: AttachmentMeta[] = [
    { id: 'pdf', name: 'example.pdf', mimeType: 'application/pdf', size: 3, dataBase64: btoa('pdf') },
    { id: 'text', name: 'long.txt', mimeType: 'text/plain', size: 65537, dataBase64: btoa('a'.repeat(65537)) },
    { id: 'small', name: 'short.txt', mimeType: 'text/plain', size: 3, dataBase64: btoa('abc') }
  ]
  const message: ChatMessage = { id: 'm', botId: 'b', accountId: 'a', role: 'user', text: '', createdAt: 1,
    attachments: files.map(file => ({ ...file, apiFileScope: apiFileScope(file) })) }
  const saved = toPersistedMessageList([message])[0]!.attachments!
  expect(saved.every(file => file.dataBase64 === undefined)).toBe(true)
  expect(saved.map(apiFileNotice)).toEqual(['API Key 模式仅发送文件信息', 'API Key 模式仅发送前 64 KiB 正文', undefined])
  expect(apiFileNotice({ ...files[0]!, dataBase64: undefined })).toBeUndefined()
})
