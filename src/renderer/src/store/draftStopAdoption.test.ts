import { expect, it, vi } from 'vitest'
import { useBotStore } from './botStore'
import { startAdapterBridge } from '@/services/adapterBridge'
import type { HermesTurnEvent } from '@adapters/hermes/events'
import type { Bot } from '@/types'

it('keeps one local stop across adoption; an empty receipt leaves the same stream alive', async () => {
  const bot: Bot = { id: 'b', name: 'b', emoji: '', description: '', platformId: 'hermes', groupId: 'g', accountIds: ['a'],
    activeAccountId: 'a', activeSessionId: 'draft_before', memory: [], notes: '', createdAt: 0, unread: 0 }
  const state = useBotStore.getState
  const ops: { op: string; requestId: string }[] = [], sends: ((x: unknown) => void)[] = [], stops: ((x: unknown) => void)[] = []
  let handler!: (event: HermesTurnEvent) => void
  vi.stubGlobal('window', { electron: { hermes: { onEvent: (fn: typeof handler) => { handler = fn; return () => {} },
    rpc: (req: typeof ops[number]) => { ops.push(req); return new Promise(resolve => (req.op === 'sendMessage' ? sends : stops).push(resolve)) } } } })
  useBotStore.setState({ bots: [bot], accounts: { a: { id: 'a', displayName: '', handle: '', platformId: 'hermes', status: 'online' } },
    selectedBotId: 'b', typing: {}, stopping: {}, messages: {}, chatActionErrors: {} })
  const unsubscribe = startAdapterBridge(), sent = state().sendMessage('b', 'test')
  try {
    const id = ops[0]!.requestId, pending = state().cancelGeneration('b')
    handler({ type: 'accepted', accountId: 'a', requestId: id, sessionId: 'real' })
    const stream = (text: string) => handler({ type: 'stream', accountId: 'a', conversationId: 'b', requestId: id, sessionId: 'real', messageId: 'm', text, done: false })
    stream('A1'); await state().cancelGeneration('b'); expect(stops).toHaveLength(1); expect(state().stopping.b).toBeTruthy()
    stops[0]!({ ok: true, data: {} }); await pending; expect(state().typing.b).toBe(true); expect(state().chatActionErrors.b).toMatch(/未能确认/)
    stream('A1+A2'); expect(state().messages.b?.at(-1)?.text).toBe('A1+A2')
    const retry = state().cancelGeneration('b'); stops[1]!({ ok: true, data: { stopped: true } }); await retry
    expect(ops.map(r => r.op)).toEqual(['sendMessage', 'stopRun', 'stopRun']); expect(new Set(ops.map(r => r.requestId))).toEqual(new Set([id]))
    expect(state().typing.b).toBeFalsy()
  } finally { sends[0]?.({ ok: true, data: { sessionId: 'real', silent: true } }); await sent; unsubscribe(); vi.unstubAllGlobals() }
})
