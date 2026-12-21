import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { HermesTurnEvent } from '@adapters/hermes/events'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import type { HermesRpcRequest, HermesRpcResponse } from '@shared/ipc'
import type { Bot } from '@/types'
import { startAdapterBridge } from '@/services/adapterBridge'
import { useBotStore } from './botStore'

const bot: Bot = { id: 'bot', name: 'Bot', emoji: '', description: '', platformId: 'hermes', groupId: 'group',
  accountIds: ['account'], activeAccountId: 'account', activeSessionId: 'A', memory: [], notes: '', createdAt: 1, unread: 0 }
const handlers = new Set<(event: HermesTurnEvent) => void>()
const state = useBotStore.getState
let stop: () => void
let requestId: string
let finish: (response: HermesRpcResponse) => void
beforeAll(() => {
  vi.stubGlobal('window', { electron: { hermes: {
    onEvent(handler: (event: HermesTurnEvent) => void) {
      handlers.add(handler)
      return () => handlers.delete(handler)
    },
    rpc(request: HermesRpcRequest & { requestId?: string }) {
      if (request.op === 'createSession') return Promise.resolve({ ok: false, status: 404 })
      if (request.op !== 'sendMessage') return Promise.resolve({ ok: true, data: [] })
      requestId = request.requestId!
      return new Promise<HermesRpcResponse>(resolve => { finish = resolve })
    }
  } } })
  stop = startAdapterBridge()
})
afterAll(() => { stop(); vi.unstubAllGlobals() })
beforeEach(() => {
  useBotStore.setState({ bots: [bot], selectedBotId: bot.id, accounts: { account: {
    id: 'account', platformId: 'hermes', displayName: '', handle: '', status: 'online'
  } }, messages: {}, typing: {}, activity: {} })
})

function stream(text: string, done: boolean, sessionId?: string) {
  for (const handler of handlers) handler({ type: 'stream', accountId: 'account', conversationId: 'bot',
    messageId: 'reply', text, done, requestId, sessionId })
}
function send() {
  const current = state().bots[0]!
  return hermesAdapter.sendMessage({ accountId: 'account', conversationId: 'bot', text: 'question',
    sessionId: current.activeSessionId, hermesSessionKey: current.hermesSessionKey })
}
function texts() {
  return state().messages.bot?.map(m => m.text) ?? []
}

it('drops named-session deltas and terminal payloads after opening a new legacy chat', async () => {
  const opening = state().startNewHermesSession('bot')
  const pending = send()
  try {
    expect(await opening).toBe(true)
    expect(state().bots[0]?.hermesSessionKey).toBeTruthy()
    stream('belongs to A', false, 'A')
    expect(state().typing.bot).toBeFalsy()
    stream('complete A', true, 'A')
    expect(texts()).toEqual([])
  } finally {
    finish({ ok: true, data: { text: 'RPC reply from A', messageId: 'rpc', sessionId: 'A' } })
    await pending
  }
  expect(texts()).toEqual([])
})

it.each(['named', 'another temporary'] as const)('isolates a pending legacy send from a %s conversation', async destination => {
  expect(await state().startNewHermesSession('bot')).toBe(true)
  // The first chunk can arrive after a temporary chat was requested but
  // before the legacy gateway reports that it requires a session key.
  const opening = destination === 'another temporary' ? state().startNewHermesSession('bot') : undefined
  const pending = send()
  try {
    stream('valid partial', false)
    expect(texts()).toEqual(['valid partial'])
    expect(state().typing.bot).toBe(true)
    if (destination === 'named') await state().switchHermesSession('bot', 'B')
    else expect(await opening).toBe(true)
    stream('late partial', false)
    expect(state().typing.bot).toBeFalsy()
    state().setTyping('bot', true)
    stream('late completion', true)
    expect(state().typing.bot).toBe(true)
  } finally {
    finish({ ok: true, data: { text: 'late RPC reply', messageId: 'rpc' } })
    await pending
  }
  expect(texts()).toEqual([])
  expect(state().typing.bot).toBe(true)
})

it('accepts the unnumbered reply and completion in the originating temporary chat', async () => {
  expect(await state().startNewHermesSession('bot')).toBe(true)
  const pending = send()
  stream('partial', false)
  expect(texts()).toEqual(['partial'])
  finish({ ok: true, data: { text: 'complete', messageId: 'reply' } })
  await pending
  expect(texts()).toEqual(['complete'])
  expect(state().typing.bot).toBeFalsy()
})
