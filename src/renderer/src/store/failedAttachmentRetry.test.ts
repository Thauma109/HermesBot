import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { expect, it, vi } from 'vitest'
import type { HermesRpcRequest, HermesRpcResponse } from '@shared/ipc'
import type { Bot } from '@/types'
import { ATTACHMENTS_LOST_TEXT } from './delivery'

const bot: Bot = { id: 'b', name: 'Test', emoji: '', description: '', platformId: 'hermes', groupId: 'g',
  accountIds: ['a'], activeAccountId: 'a', activeSessionId: 'original', memory: [], notes: '', createdAt: 1, unread: 0 }
const files = [
  { id: 'one', name: 'one.txt', mimeType: 'text/plain', size: 3, dataBase64: 'b25l' },
  { id: 'two', name: 'two.txt', mimeType: 'text/plain', size: 3, dataBase64: 'dHdv' }
]

it.each(['restored', 'mixed', 'intact', 'text'] as const)('failed attachment retry: %s', async scenario => {
  const values = new Map<string, string>()
  const storage = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => values.set(k, v),
    removeItem: (k: string) => values.delete(k) }
  const sends: Extract<HermesRpcRequest, { op: 'sendMessage' }>[] = []
  const rpc = async (r: HermesRpcRequest): Promise<HermesRpcResponse> => {
    if (r.op !== 'sendMessage') return { ok: true, data: [] }
    sends.push(r)
    return sends.length === 1 ? { ok: false, status: 400, message: 'Fixture not received' }
      : { ok: true, data: { sessionId: r.sessionId, silent: true } }
  }
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('window', { localStorage: storage, addEventListener() {}, electron: { hermes: { rpc, onEvent: () => () => {} } } })
  vi.stubGlobal('document', { compatMode: 'CSS1Compat', addEventListener() {} })
  vi.stubGlobal('fetch', () => { throw Error('unexpected network request') })
  const load = async () => { vi.resetModules(); return import('./botStore') }
  let store = await load()
  const state = () => store.useBotStore.getState()
  const message = () => state().messages[bot.id]![0]!
  const attachments = scenario === 'text' ? undefined : files
  try {
    store.useBotStore.setState({ bots: [bot], accounts: { a: { id: 'a', platformId: 'hermes', displayName: 'A', handle: '', status: 'online' } }, messages: {} })
    await state().sendMessage(bot.id, 'Synthetic prompt', attachments, true)
    const id = message().id
    expect(message().delivery).toBe('failed')
    if (scenario === 'restored') {
      await state().switchHermesSession(bot.id, 'other')
      store.flushWorkspacePersistence()
      store = await load()
      await state().switchHermesSession(bot.id, 'original')
      expect(message().id).toBe(id)
      expect(message().attachments?.map(file => file.dataBase64)).toEqual([undefined, undefined])
    } else if (scenario === 'mixed') {
      store.useBotStore.setState({ messages: { [bot.id]: [{ ...message(), attachments: [files[0]!, { ...files[1]!, dataBase64: undefined }] }] } })
    }
    const { MessageBubble } = await import('../components/chat/MessageBubble')
    const { t } = await import('@/lib/i18n')
    const retry = (mid: string) => state().retryMessage(bot.id, mid)
    const paint = () => renderToStaticMarkup(createElement(MessageBubble, {
      message: message(), isFirstInRun: true, isLastInRun: false, onRetry: retry
    })).replace(/<[^>]*>/g, '')
    const first = paint()
    expect(first).toContain('Synthetic prompt')
    for (const file of attachments ?? []) expect(first).toContain(file.name)
    expect(sends).toHaveLength(1)
    if (scenario === 'restored' || scenario === 'mixed') {
      const reason = message().error
      expect(reason).toBe('Fixture not received')
      expect(first).toContain(reason!)
      expect(first).toContain(ATTACHMENTS_LOST_TEXT)
      expect(first).not.toContain(t('Retry'))
      // Even a stale action cannot resend only the remaining files or plain text.
      await retry(id)
      expect(sends).toHaveLength(1)
      expect(message().delivery).toBe('failed')
      expect(message().error).toBe(reason)
      expect(paint()).toBe(first)
    } else {
      expect(first).toContain(t('Retry'))
      expect(first).not.toContain(ATTACHMENTS_LOST_TEXT)
      await retry(id)
      expect(sends).toHaveLength(2)
      expect(sends[1]).toMatchObject({ accountId: 'a', sessionId: 'original', text: 'Synthetic prompt' })
      expect(sends[1]?.attachments ?? []).toEqual((attachments ?? []).map(({ name, mimeType, dataBase64 }) => ({ name, mimeType, dataBase64 })))
      expect(message().delivery).toBe('sent')
    }
  } finally {
    store.flushWorkspacePersistence()
    vi.unstubAllGlobals()
  }
})
