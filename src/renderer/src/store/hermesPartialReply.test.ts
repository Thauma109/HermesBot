import { afterEach, expect, it, vi } from 'vitest'
import type { HermesTurnEvent } from '@adapters/hermes/events'
import type { HermesRpcRequest, HermesRpcResponse } from '@shared/ipc'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { MessageBubble } from '@/components/chat/MessageBubble'
import { t } from '@/lib/i18n'
import { startAdapterBridge } from '@/services/adapterBridge'
import type { Bot, ChatMessage } from '@/types'
import { flushWorkspacePersistence, useBotStore } from './botStore'
import { HERMES_STEER_QUEUED_TEXT, HERMES_STEER_UNCONFIRMED_TEXT } from './delivery'

const a: Bot = { id: 'a', name: 'A', emoji: '', description: '', platformId: 'hermes', groupId: 'g',
  accountIds: ['aa'], activeAccountId: 'aa', activeSessionId: 'one', memory: [], notes: '', createdAt: 1, unread: 0 }
const b: Bot = { ...a, id: 'b', accountIds: ['bb'], activeAccountId: 'bb', activeSessionId: 'two' }
const state = useBotStore.getState

afterEach(() => { flushWorkspacePersistence(); vi.unstubAllGlobals() })

it('keeps a partial reply and a non-resendable interruption on its own turn only', async () => {
  type Send = Extract<HermesRpcRequest, { op: 'sendMessage' }>
  const turns: { req: Send; settle: (result: HermesRpcResponse) => void }[] = []
  const listeners = new Set<(event: HermesTurnEvent) => void>()
  const emit = (event: HermesTurnEvent) => { for (const listener of listeners) listener(event) }
  const rpc = vi.fn((req: HermesRpcRequest) => {
    if (req.op === 'getSessionMessages') return Promise.resolve({ ok: false, status: 503, message: 'History unavailable' })
    if (req.op !== 'sendMessage') throw new Error(`Unexpected ${req.op}`)
    return new Promise<HermesRpcResponse>(settle => { turns.push({ req, settle }) })
  })
  vi.stubGlobal('window', { electron: { hermes: { rpc, onEvent: (cb: (event: HermesTurnEvent) => void) => {
    listeners.add(cb); return () => listeners.delete(cb)
  } } } })
  useBotStore.setState({ bots: [a, b], selectedBotId: a.id, typing: {}, activity: {}, messages: {},
    accounts: Object.fromEntries([a, b].map(bot => [bot.activeAccountId, { id: bot.activeAccountId,
      platformId: 'hermes' as const, handle: '', displayName: bot.name, status: 'online' as const }])) })
  const stop = startAdapterBridge()
  const accept = (req: Send) => emit({ type: 'accepted', accountId: req.accountId, sessionId: req.sessionId, requestId: req.requestId! })
  const stream = (req: Send, text: string, done = false) => emit({ type: 'stream', accountId: req.accountId,
    conversationId: req.botId, sessionId: req.sessionId, requestId: req.requestId, messageId: `reply-${req.requestId}`, text, done })
  const success = (req: Send, text: string) => ({ ok: true as const, data: { sessionId: req.sessionId, messageId: `reply-${req.requestId}`, text } })
  try {
    const first = state().sendMessage(a.id, 'First prompt')
    const other = state().sendMessage(b.id, 'Other prompt')
    const [bad, good] = turns
    accept(bad!.req); accept(good!.req)
    stream(bad!.req, 'Partial text'); stream(good!.req, 'Other draft')
    expect(state().messages.a?.[0]?.delivery).toBe('sent') // a delta acknowledges delivery, not completion
    bad!.settle({ ok: false, status: 502, message: 'Fixture stream interrupted' })
    await first
    expect(rpc.mock.calls.filter(([q]) => q.op === 'getSessionMessages')).toEqual([
      [expect.objectContaining({ accountId: 'aa', sessionId: 'one', previewOnly: false })]
    ])
    expect(state().chatActionErrors.a).toBeUndefined()
    const prompt = state().messages.a![0]!
    expect(state().messages.a?.map(m => m.text)).toEqual(['First prompt', 'Partial text'])
    expect(prompt).toMatchObject({ delivery: 'no-reply', error: expect.stringContaining('回复未收完') })
    const bubble = (error: string, isLastInRun = true, delivery: ChatMessage['delivery'] = 'no-reply') =>
      renderToStaticMarkup(createElement(MessageBubble, {
        message: { ...prompt, delivery, error }, isFirstInRun: true, isLastInRun, onRetry: vi.fn()
      }))
    const partial = bubble(prompt.error!)
    expect(partial).not.toContain('回复未收完')
    expect(partial).not.toContain('text-status-attention-ink')
    expect(partial).not.toContain(t('Sends the same message again'))
    expect(partial).toContain(`aria-label="${t('Sent')}"`)
    expect(partial).toMatch(/data-message-footer="" class="[^"]* h-5 opacity-0 group-hover\/msg:opacity-100/)
    expect(bubble(prompt.error!, false)).not.toContain('data-message-footer')
    expect(bubble('Ordinary no-reply', false)).toContain('data-message-footer')
    expect(bubble('Ordinary no-reply')).toContain(t('Sends the same message again'))
    expect(bubble('Explicit failure', false, 'failed')).toContain('Explicit failure')
    expect(bubble(HERMES_STEER_UNCONFIRMED_TEXT)).not.toContain(t('Retry may send a duplicate'))
    expect(bubble(HERMES_STEER_UNCONFIRMED_TEXT)).not.toContain(HERMES_STEER_UNCONFIRMED_TEXT)
    expect(bubble(HERMES_STEER_UNCONFIRMED_TEXT)).toContain('消息未送达')
    expect(bubble(HERMES_STEER_UNCONFIRMED_TEXT)).toContain(`> ${t('Retry')}</button>`)
    expect(bubble(HERMES_STEER_QUEUED_TEXT)).not.toContain(`> ${t('Retry')}</button>`)
    expect(state().typing.a).toBeFalsy()
    expect(state().typing.b).toBe(true)
    await state().retryMessage(a.id, prompt.id)
    expect(turns).toHaveLength(2)

    const next = state().sendMessage(a.id, 'New prompt')
    const newer = turns[2]!
    accept(newer.req); accept(bad!.req); stream(bad!.req, 'Late old final', true)
    expect(state().typing.a).toBe(true)
    expect(state().messages.a?.at(-1)).toMatchObject({ text: 'New prompt', delivery: 'accepted' })
    // Keep the internal interruption until the next turn's reply arrives.
    expect(state().messages.a?.[0]?.error).toBe(prompt.error)
    stream(newer.req, 'New complete', true); newer.settle(success(newer.req, 'New complete'))
    stream(good!.req, 'Other complete', true); good!.settle(success(good!.req, 'Other complete'))
    await Promise.all([next, other])
    expect(state().messages.a?.map(m => m.text)).toEqual(['First prompt', 'Partial text', 'New prompt', 'New complete'])
    expect(state().messages.a?.[0]).toMatchObject({ delivery: 'sent', error: undefined, hermesInterrupted: undefined })
    expect(renderToStaticMarkup(createElement(MessageBubble, {
      message: state().messages.a![0]!, isFirstInRun: true, isLastInRun: true, onRetry: vi.fn()
    }))).not.toContain('回复未收完')
    expect(state().messages.a?.[2]).toMatchObject({ delivery: 'sent', error: undefined })
    expect(state().messages.b?.[0]).toMatchObject({ delivery: 'sent', error: undefined })
    expect(state().messages.b?.at(-1)?.text).toBe('Other complete')
    expect(rpc.mock.calls.filter(([req]) => req.op === 'sendMessage')).toHaveLength(3)
  } finally { stop() }
})
