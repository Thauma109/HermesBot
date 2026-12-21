import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import type { HermesChatRpcRequest, HermesRpcResponse } from '@shared/ipc'
import { composerDrafts, composerScope } from '@/components/chat/composerDrafts'
import { parseHermesSlash, runHermesSlash } from '@/components/chat/hermesSlash'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { useBotStore } from './botStore'
import { mergeHydratedMessages } from './historyNormalizers'
import { invalidateHermesLogin } from './hermesLogin'
import { useHermesSessionActivity } from './hermesSessionActivity'
import { hermesModelTargetKey } from './prefsStore'

const account: BotAccount = { id: 'acc', platformId: 'hermes', displayName: 'Test', handle: '', status: 'online' }
const bot: Bot = {
  id: 'bot', name: 'Test', emoji: '', description: '', platformId: 'hermes', groupId: 'g',
  accountIds: [account.id], activeAccountId: account.id, activeSessionId: 'a',
  hermesFace: { group: 'g', profile: 'default', title: 'Test', shape: 'blob', color: '#4f46e5', animated: false },
  memory: [], notes: '', createdAt: 1_700_000_000_000, unread: 0
}
const state = useBotStore.getState
const rows = () => state().messages[bot.id]!
const scope = composerScope(bot)
const actions = ['edit', 'regenerate', '/retry'] as const
type Action = typeof actions[number]
const promptFor = (action: Action) => action === 'edit' ? 'edited prompt' : 'gateway prompt'
const unavailable: HermesRpcResponse = { ok: false, status: 503, message: 'unavailable' }

function replay(action: Action) {
  if (action === 'edit') return state().editAndResendHermesMessage!(bot.id, 3, promptFor(action))
  if (action === 'regenerate') return state().regenerateHermesMessage!(bot.id, 'hermes_4')
  return runHermesSlash(parseHermesSlash('/retry')!, { bot, typing: false })
}

function setup() {
  let resume!: (result: HermesRpcResponse) => void
  let started!: () => void
  const history = new Promise<HermesRpcResponse>(resolve => { resume = resolve })
  const refreshing = new Promise<void>(resolve => { started = resolve })
  const rewind = vi.fn(async (): Promise<HermesRpcResponse> => ({
    ok: true, data: { sessionId: 'a', targetMessageId: 3, rewoundCount: 2, targetText: 'gateway prompt' }
  }))
  const rpc = vi.fn(async (request: HermesChatRpcRequest): Promise<HermesRpcResponse> => {
    if (request.op === 'rewindSession') return rewind()
    if (request.op === 'getSessionMessages') {
      started()
      return history
    }
    throw new Error('Unexpected RPC ' + request.op)
  })
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  const send = vi.spyOn(hermesAdapter, 'sendMessage')
    .mockResolvedValue({ messageId: 'ok', acceptedAt: Date.now(), sessionId: 'a' })
  return { rpc, rewind, refreshing, resume, send }
}

beforeEach(() => {
  state().clearHermesSessionCache()
  useHermesSessionActivity.getState().reset()
  const messages: ChatMessage[] = ['keep', 'kept reply', 'local prompt', 'old reply'].map((text, i) => ({
    id: 'hermes_' + (i + 1), role: i % 2 ? 'bot' : 'user', text,
    botId: bot.id, accountId: account.id, createdAt: bot.createdAt + i * 1000, delivery: 'sent'
  }))
  useBotStore.setState({
    bots: [bot], accounts: { [account.id]: account }, selectedBotId: bot.id, typing: {},
    messages: { [bot.id]: messages }, hermesAroundViews: {}, deletedHermesSessions: new Map(),
    chatActionErrors: {}, chatActionNotices: {}, hermesReplies: {}, hermesQueueHeld: {}, replyingTo: {}
  })
  composerDrafts.set(scope, 'unrelated draft')
})

afterEach(() => {
  composerDrafts.delete(scope)
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe.each(actions)('REPLAY-1: %s', action => {
  it('retains one failed prompt when going offline after rewind and retries only the send', async () => {
    const { rpc, rewind, refreshing, resume, send } = setup()
    const pending = replay(action)
    await refreshing
    expect(rpc.mock.calls.map(([req]) => req.op)).toEqual(['rewindSession', 'getSessionMessages'])
    expect(rpc.mock.calls[0]![0]).toMatchObject({ targetMessageId: 3, sessionId: 'a' })
    expect(rows().map(m => m.id)).toEqual(['hermes_1', 'hermes_2'])
    state().setAccountStatus(account.id, 'offline')
    resume(unavailable)
    const result = await pending
    expect(send).not.toHaveBeenCalled()
    expect(result).toBe(action === '/retry' ? undefined : false)
    const failed = rows()[2]!
    expect(rows()).toHaveLength(3)
    expect(failed).toMatchObject({ text: promptFor(action), role: 'user', delivery: 'failed', accountId: account.id })
    expect(failed.id).not.toMatch(/^hermes_/)
    expect(failed.error).toMatch(/已回退.*未发/)
    expect(composerDrafts.get(scope)).toBe('unrelated draft')

    state().setAccountStatus(account.id, 'online')
    expect(send).not.toHaveBeenCalled()
    await Promise.all([state().retryMessage(bot.id, failed.id), state().retryMessage(bot.id, failed.id)])
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![0]).toMatchObject({ accountId: account.id, sessionId: 'a', text: promptFor(action) })
    expect(rewind).toHaveBeenCalledTimes(1)
    expect(rows().map(m => m.id)).toEqual(['hermes_1', 'hermes_2', failed.id])
    expect(rows()[2]?.delivery).toBe('sent')
    expect(composerDrafts.get(scope)).toBe('unrelated draft')
  })

  it('sends once if the same refresh fails while the account stays online', async () => {
    const { rewind, refreshing, resume, send } = setup()
    const pending = replay(action)
    await refreshing
    expect(send).not.toHaveBeenCalled()
    resume(unavailable)
    const result = await pending
    if (action === '/retry') expect(result).toMatch(/重新发送/)
    else expect(result).toBe(true)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![0]).toMatchObject({ accountId: account.id, sessionId: 'a', text: promptFor(action) })
    expect(rewind).toHaveBeenCalledTimes(1)
    expect(rows().slice(2)).toMatchObject([{ text: promptFor(action), delivery: 'sent' }])
    expect(composerDrafts.get(scope)).toBe('unrelated draft')
  })

  it.each([2, 4])('keeps a new quote of row %i only if its target survives the rewind', async id => {
    const { refreshing, resume, send } = setup()
    const target = rows()[id - 1]!
    const reply = { messageId: target.id, entryId: target.id, role: target.role, quote: target.text }
    const pending = replay(action)
    state().setReplyTarget(bot.id, reply)
    await refreshing
    resume(unavailable)
    await pending
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]![0].text).toBe(promptFor(action))
    expect(state().replyingTo[scope]).toEqual(id === 2 ? reply : undefined)
  })

  it('preserves history without creating a failed send when rewind is refused', async () => {
    const { rewind, rpc, send } = setup()
    rewind.mockResolvedValueOnce({ ok: false, status: 409, message: 'session busy' })
    const pending = replay(action)
    if (action === '/retry') await expect(pending).rejects.toThrow('session busy')
    else expect(await pending).toBe(false)
    expect(rpc).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()
    expect(rows().map(m => m.id)).toEqual(['hermes_1', 'hermes_2', 'hermes_3', 'hermes_4'])
    expect(composerDrafts.get(scope)).toBe('unrelated draft')
  })

  it('does not report a rejected send as delivered or duplicate the failed prompt', async () => {
    const { refreshing, resume, send, rewind } = setup()
    send.mockRejectedValueOnce(new Error('rejected before acceptance'))
    const pending = replay(action)
    await refreshing
    resume(unavailable)
    const result = await pending
    expect(send).toHaveBeenCalledTimes(1)
    expect(rewind).toHaveBeenCalledTimes(1)
    expect(rows().slice(2)).toMatchObject([
      { text: promptFor(action), delivery: 'failed', error: expect.stringContaining('rejected before acceptance') }
    ])
    expect(result).toBe(action === '/retry' ? undefined : false)
  })

  it('ignores double activation while rewind is pending', async () => {
    const { refreshing, resume, send, rewind } = setup()
    const first = replay(action)
    const second = replay(action).catch((error: Error) => error.message)
    await refreshing
    resume(unavailable)
    const firstResult = await first
    const secondResult = await second
    if (action === '/retry') {
      expect(firstResult).toMatch(/重新发送/)
      expect(secondResult).not.toBe(firstResult)
    } else {
      expect(firstResult).toBe(true)
      expect(secondResult).toBe(false)
    }
    expect(rewind).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledTimes(1)
    expect(rows().slice(2)).toMatchObject([{ text: promptFor(action), delivery: 'sent' }])
  })

  it('does not continue after leaving the Bot and returning during refresh', async () => {
    const { refreshing, resume, send } = setup()
    const pending = replay(action)
    await refreshing
    useBotStore.setState({ selectedBotId: 'other' })
    useBotStore.setState({ selectedBotId: bot.id })
    resume(unavailable)
    expect(await pending).toBe(action === '/retry' ? undefined : false)
    expect(send).not.toHaveBeenCalled()
    expect(rows().map(m => m.id).slice(0, 2)).toEqual(['hermes_1', 'hermes_2'])
    expect(rows().slice(2)).toMatchObject([{ delivery: 'failed', text: promptFor(action), error: expect.stringContaining('未发') }])
    expect(composerDrafts.get(scope)).toBe('unrelated draft')
    await state().retryMessage(bot.id, rows()[2]!.id)
    expect(send).toHaveBeenCalledOnce()
    expect(send.mock.calls[0]![0]).toMatchObject({ sessionId: 'a', text: promptFor(action) })
  })

  it('keeps the unsent prompt in A if rewind commits after navigation to B', async () => {
    const { rpc, rewind, send } = setup()
    let finish!: (value: HermesRpcResponse) => void
    rewind.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const pending = replay(action)
    rpc.mockResolvedValue({ ok: true, data: { messages: [], nextOffset: null } })
    await state().switchHermesSession(bot.id, 'b')
    finish({ ok: true, data: { sessionId: 'a', targetMessageId: 3, rewoundCount: 2, targetText: 'gateway prompt' } })
    await pending
    expect(rows()).toEqual([])
    expect(send).not.toHaveBeenCalled()
    await state().switchHermesSession(bot.id, 'a')
    expect(rows().filter(row => row.delivery === 'failed')).toMatchObject([{ text: promptFor(action) }])
    expect(composerDrafts.get(scope)).toBe('unrelated draft')
    expect(send).not.toHaveBeenCalled()
  })

  it('never replays or creates a failure in a replacement login', async () => {
    const { refreshing, resume, send } = setup()
    const pending = replay(action)
    await refreshing
    invalidateHermesLogin([account.id])
    const next = [{ ...rows()[0]!, text: 'new login' }]
    useBotStore.setState({ messages: { [bot.id]: next } })
    resume(unavailable)
    expect(await pending).toBe(action === '/retry' ? undefined : false)
    expect(send).not.toHaveBeenCalled()
    expect(rows()).toEqual(next)
  })
})

it.each([
  ['b', 'hermes_4', true, false],
  ['b', 'hermes_2', true, true],
  ['b', 'hermes_4', false, true],
  ['b', 'live-reply', true, false],
  ['a', 'hermes_4', true, false],
  ['a', 'hermes_2', true, true],
  ['a', 'local-unloaded', true, true]
] as const)('cleans up only confirmed removed quotes when back on %s (target %s, success %s)', async (active, id, ok, keep) => {
  const { rpc, rewind, send } = setup()
  let finish!: (value: HermesRpcResponse) => void
  rewind.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  useBotStore.setState({ messages: { [bot.id]: rows().map(row =>
    row.id === 'hermes_4' ? { ...row, renderKey: 'live-reply' } : row) } })
  const pending = replay('regenerate')
  const quote = { messageId: id, entryId: id, role: 'bot' as const, quote: 'from A' }
  state().setReplyTarget(bot.id, quote)
  rpc.mockResolvedValue({ ok: true, data: { messages: [], nextOffset: null } })
  await state().switchHermesSession(bot.id, 'b')
  const other = { ...quote, quote: 'from B' }
  state().setReplyTarget(bot.id, other)
  if (active === 'a') await state().switchHermesSession(bot.id, 'a')
  finish(ok ? { ok: true, data: { sessionId: 'a', targetMessageId: 3, rewoundCount: 2 } } : unavailable)
  expect(await pending).toBe(false)
  expect(send).not.toHaveBeenCalled()
  expect(state().replyingTo[composerScope({ ...bot, activeSessionId: 'b' })]).toEqual(other)
  if (active === 'b') await state().switchHermesSession(bot.id, 'a')
  expect(state().replyingTo[scope]).toEqual(keep ? quote : undefined)
})

it.each(['queued', 'sending'] as const)('blocks manual rewind and /undo before truncating a %s prompt', async delivery => {
  const { rpc, rewind } = setup()
  rewind.mockResolvedValue(unavailable)
  const messages = [...rows(), { ...rows()[2]!, id: 'local', delivery }]
  useBotStore.setState({ messages: { [bot.id]: messages } })
  const blocked = vi.fn()
  expect(await state().rewindHermesSession!(bot.id, 3, blocked)).toBeNull()
  expect(rpc).not.toHaveBeenCalled()
  expect(blocked).toHaveBeenCalledWith(expect.stringContaining('回退'))
  await expect(runHermesSlash(parseHermesSlash('/undo')!, { bot, typing: false })).rejects.toThrow('回退')
  expect(rpc).not.toHaveBeenCalled()
  expect(rows()).toEqual(messages)
})

it('shows a queued prompt without claiming delivery and dispatches only after the gateway is idle', async () => {
  const { rpc, rewind, refreshing, resume, send } = setup()
  const pending = replay('/retry')
  await refreshing
  let release!: (result: HermesRpcResponse) => void
  const status = new Promise<HermesRpcResponse>(resolve => { release = resolve })
  rpc.mockReturnValueOnce(status)
  useHermesSessionActivity.getState().observeGatewayTurn(hermesModelTargetKey(account.id, 'a'), 'working')
  resume(unavailable)
  expect(await pending).toBeUndefined()
  expect(rows().slice(2)).toMatchObject([{ text: 'gateway prompt', delivery: 'queued' }])
  expect(send).not.toHaveBeenCalled()
  expect(rpc.mock.calls.at(-1)?.[0]).toMatchObject({ op: 'sessionLiveStatus', sessionId: 'a' })
  release({ ok: true, data: 'idle' })
  await vi.waitFor(() => expect(rows().slice(2)).toMatchObject([{ text: 'gateway prompt', delivery: 'sent' }]))
  expect(rewind).toHaveBeenCalledTimes(1)
  expect(send).toHaveBeenCalledTimes(1)
})

it('keeps a single unconfirmed prompt when the connection drops after acceptance', async () => {
  const { refreshing, resume, send } = setup()
  send.mockImplementationOnce(async req => {
    req.onAccepted?.()
    throw new Error('lost after acceptance')
  })
  const pending = replay('/retry')
  await refreshing
  resume(unavailable)
  expect(await pending).toBeUndefined()
  expect(rows().slice(2)).toMatchObject([{ text: 'gateway prompt', delivery: 'no-reply' }])
  expect(send).toHaveBeenCalledTimes(1)
})

describe('Dashboard outbound text limit', () => {
  const quote = { messageId: 'q', entryId: 'q', role: 'bot' as const, quote: 'x\ny' }
  const atLimit = 'x'.repeat(200_000 - '> x\n> y\n\n'.length)
  const tooLong = 'x'.repeat(200_001)

  it.each(actions)('rejects %s before a destructive rewind', async action => {
    const { rpc, send, resume } = setup()
    resume(unavailable)
    if (action !== 'edit') rows()[2]!.text = tooLong
    const before = rows()
    if (action === 'edit') {
      const onBlocked = vi.fn()
      expect(await state().editAndResendHermesMessage!(bot.id, 3, tooLong, onBlocked)).toBe(false)
      expect(onBlocked).toHaveBeenCalledWith(expect.stringContaining('200000'))
    } else if (action === '/retry') {
      await expect(replay(action)).rejects.toThrow('200000')
    } else {
      expect(await replay(action)).toBe(false)
      expect(state().chatActionErrors[bot.id]).toContain('200000')
    }
    expect(rpc.mock.calls.length).toBe(0)
    expect(send.mock.calls.length).toBe(0)
    expect(rows()).toBe(before)
  })

  it.each(['regenerate', '/retry'] as const)('replays a hydrated quote exactly once during %s', async action => {
    const { rewind, send, resume } = setup()
    const text = '> x\n> y\n\n' + atLimit
    const local = rows().slice()
    local[2] = { ...local[2]!, id: 'msg_local', text: atLimit, replyQuote: quote.quote }
    const remote = rows().slice()
    remote[2] = { ...remote[2]!, text }
    const merged = mergeHydratedMessages(local, remote, local, true)
    expect(merged[2]?.replyQuote).toBe(quote.quote)
    expect(merged[2]?.text === atLimit).toBe(true)
    useBotStore.setState({ messages: { [bot.id]: JSON.parse(JSON.stringify(merged)) } })
    rewind.mockResolvedValueOnce({ ok: true, data: action === '/retry' ? {} : { targetText: text } })
    resume(unavailable)
    expect(await replay(action)).toBe(action === 'regenerate' ? true : '已回退并重新发送上一轮消息')
    expect(send.mock.calls[0]?.[0].text.length).toBe(200_000)
    expect(send.mock.calls[0]?.[0].text === text).toBe(true)
  })

  it.each(['manual', 'legacy'] as const)('honors %s quote prefixes when rewind omits targetText', async kind => {
    const { rewind, send, resume } = setup()
    const prefix = '> x\n> y\n\n'
    const body = prefix + 'handwritten'
    const local = rows().slice()
    local[2] = { ...local[2]!, id: 'msg_local', text: body, replyQuote: quote.quote }
    const remote = rows().slice()
    remote[2] = { ...remote[2]!, text: prefix + body }
    const merged = mergeHydratedMessages(local, remote, local, true)
    if (kind === 'legacy') merged[2] = { ...remote[2]!, replyQuote: quote.quote }
    useBotStore.setState({ messages: { [bot.id]: merged } })
    rewind.mockResolvedValueOnce({ ok: true, data: {} })
    resume(unavailable)
    expect(await replay('regenerate')).toBe(true)
    expect(send.mock.calls[0]?.[0].text).toBe(prefix + body)
  })

  it('keeps the original locally if only the rewind response reveals an oversized text', async () => {
    const { rewind, send, resume } = setup()
    rewind.mockResolvedValueOnce({ ok: true, data: { targetText: tooLong } })
    resume(unavailable)
    expect(await replay('regenerate')).toBe(false)
    expect(rows()[2]?.delivery).toBe('failed')
    expect(rows()[2]?.text.length).toBe(tooLong.length)
    expect(rows()[2]?.error).toContain('200000')
    await state().retryMessage(bot.id, rows()[2]!.id)
    expect(send.mock.calls.length).toBe(0)
    expect(composerDrafts.get(scope)).toBe('unrelated draft')
  })

  it.each(['queue', 'stop-and-send', 'steer', 'steer-only'] as const)('blocks %s without changing the active run', async mode => {
    const { rpc, send } = setup()
    vi.spyOn(hermesAdapter, 'activeRequestFor').mockReturnValue('active')
    let release!: () => void
    send.mockImplementationOnce(async req => {
      req.onAccepted?.('a')
      await new Promise<void>(resolve => { release = resolve })
      return { messageId: 'done', acceptedAt: 1 }
    })
    const first = state().sendMessage(bot.id, 'active')
    const before = rows()
    const extra = state().sendMessage(bot.id, tooLong, undefined, true, mode)
    const untouched = rows() === before
    release()
    await Promise.all([first, extra])
    expect(untouched).toBe(true)
    expect(rpc.mock.calls.map(([req]) => req.op)).not.toContain('interruptSession')
    expect(rpc.mock.calls.map(([req]) => req.op)).not.toContain('steerMessage')
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('checks the actual multiline quote, keeps held messages and permits exactly 200000', async () => {
    const { send } = setup()
    state().setReplyTarget(bot.id, quote)
    useBotStore.setState({ hermesQueueHeld: { [bot.id]: true } })
    await state().sendMessage(bot.id, atLimit + ' ')
    expect(send.mock.calls.length).toBe(0)
    expect(state().replyingTo[scope]).toEqual(quote)
    expect(state().hermesQueueHeld[bot.id]).toBe(true)
    expect(state().chatActionErrors[bot.id]).toContain('200000')
    await state().sendMessage(bot.id, atLimit)
    expect(send.mock.calls[0]?.[0].text.length).toBe(200_000)
    expect(state().chatActionErrors[bot.id]).toBeUndefined()
  })

  it('does not change a quoted queue entry when the edit would exceed the limit', async () => {
    const { send } = setup()
    let release!: () => void
    send.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve })
      return { messageId: 'done', acceptedAt: 1 }
    })
    const first = state().sendMessage(bot.id, 'active')
    state().setReplyTarget(bot.id, quote)
    const second = state().sendMessage(bot.id, 'original', undefined, true, 'queue')
    const id = rows().at(-1)!.id
    const accepted = await state().editQueuedMessage(bot.id, id, atLimit)
    const edited = await state().editQueuedMessage(bot.id, id, atLimit + '!')
    release()
    await Promise.all([first, second])
    expect(accepted).toBe(true)
    expect(edited).toBe(false)
    expect(send.mock.calls[1]?.[0].text.length).toBe(200_000)
  })

  it('rejects a quoted retry before reordering a failed entry', async () => {
    const { send } = setup()
    const failed: ChatMessage = { ...rows()[2]!, id: 'failed', delivery: 'failed', text: atLimit + '!', replyQuote: quote.quote }
    useBotStore.setState({ messages: { [bot.id]: [failed, ...rows()] } })
    await state().retryMessage(bot.id, failed.id)
    expect(send.mock.calls.length).toBe(0)
    expect(rows()[0]).toBe(failed)
    expect(state().chatActionErrors[bot.id]).toContain('200000')
  })

  it('does not count the slash command prefix or apply the Dashboard cap to API Key', async () => {
    const { send } = setup()
    const onSend = vi.fn()
    const steer = (text: string) => runHermesSlash(parseHermesSlash('/steer ' + text)!, { bot, typing: true, onSend })
    await steer(tooLong.slice(1))
    expect(onSend.mock.calls[0]?.[0].length).toBe(200_000)
    await expect(steer(tooLong)).rejects.toThrow('200000')
    expect(onSend).toHaveBeenCalledTimes(1)
    useBotStore.setState({ bots: [{ ...bot, hermesFace: undefined }] })
    await state().sendMessage(bot.id, tooLong)
    expect(send.mock.calls[0]?.[0].text.length).toBe(200_001)
  })
})

describe('rewind with local and stored prompts', () => {
  const command = (text: string) => runHermesSlash(parseHermesSlash(text)!, { bot, typing: false })
  function append(extra: Partial<ChatMessage> = {}) {
    const prompt: ChatMessage = { ...rows()[2]!, id: 'msg_latest', text: 'latest', ...extra }
    const reply = { ...rows()[3]!, id: 'live_answer', text: 'Latest reply' }
    useBotStore.setState({ messages: { [bot.id]: [...rows(), prompt, reply] } })
  }

  it.each(['sent', 'accepted', 'no-reply'] as const)('does not skip a local prompt (%s) or rewind an extra turn', async delivery => {
    const { rpc, send, resume } = setup()
    resume(unavailable)
    append({ delivery })
    const original = rows()
    for (const slash of ['/undo', '/undo 2', '/retry']) {
      await expect(command(slash)).rejects.toThrow(/同步/)
    }
    expect(await state().regenerateHermesMessage!(bot.id, 'live_answer')).toBe(false)
    expect(state().chatActionErrors[bot.id]).toMatch(/同步/)
    expect(rpc).not.toHaveBeenCalled()
    expect(send).not.toHaveBeenCalled()
    expect(rows()).toBe(original)
  })

  it('stops at an unsynced attachment turn before an earlier plain-text prompt', async () => {
    const { rpc, resume } = setup()
    resume(unavailable)
    append({ text: '', attachments: [{ id: 'f', name: 'file', mimeType: 'text/plain', size: 1 }] })
    await expect(command('/retry')).rejects.toThrow(/同步/)
    expect(await state().regenerateHermesMessage!(bot.id, 'live_answer')).toBe(false)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('limits the sync guard to the requested range and still allows explicit earlier targets', async () => {
    const { rewind, rpc } = setup()
    rewind.mockResolvedValue(unavailable)
    const before = rows()
    const gap = { ...before[2]!, id: 'msg_middle' }
    useBotStore.setState({ messages: { [bot.id]: [...before.slice(0, 2), gap, ...before.slice(2)] } })
    await expect(command('/undo 2')).rejects.toThrow(/同步/)
    expect(await state().regenerateHermesMessage!(bot.id, 'hermes_4')).toBe(false)
    expect(await state().regenerateHermesMessage!(bot.id, 'hermes_2')).toBe(false)
    expect(rpc.mock.calls.map(([req]) => req.op === 'rewindSession' && req.targetMessageId)).toEqual([3, 1])
  })

  it('resolves the same prompt after history supplies its row ID', async () => {
    const { rewind, rpc } = setup()
    rewind.mockResolvedValue(unavailable)
    append({ replyQuote: 'context' })
    await expect(command('/undo')).rejects.toThrow(/同步/)
    const local = rows()
    const remote = [...local.slice(0, 4),
      { ...local[2]!, id: 'hermes_5', text: '> context\n\nlatest' },
      { ...local[3]!, id: 'hermes_6', text: 'Latest reply' }]
    useBotStore.setState({ messages: { [bot.id]: mergeHydratedMessages(local, remote, local, true) } })
    for (const slash of ['/undo', '/undo 2', '/retry']) await expect(command(slash)).rejects.toThrow('unavailable')
    expect(await state().regenerateHermesMessage!(bot.id, 'hermes_6')).toBe(false)
    expect(rpc.mock.calls.map(([req]) => req.op === 'rewindSession' && req.targetMessageId)).toEqual([5, 3, 5, 5])
  })

  it.each(['sending', 'queued'] as const)('retains the existing send-in-progress feedback for %s prompts', async delivery => {
    const { rpc } = setup()
    append({ delivery })
    await expect(command('/retry')).rejects.toThrow(/发送完成/)
    expect(await state().regenerateHermesMessage!(bot.id, 'hermes_2')).toBe(false)
    expect(state().chatActionErrors[bot.id]).toMatch(/发送完成/)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('uses the selected search window only for an explicit reply, never for /retry or /undo', async () => {
    const { rewind, rpc } = setup()
    rewind.mockResolvedValue(unavailable)
    const stored = rows().slice(0, 2)
    append()
    useBotStore.setState({ hermesAroundViews: { [bot.id]: {
      accountId: account.id, sessionId: 'a', anchorRowId: 2, messages: stored,
      hasOlder: false, hasNewer: true, total: 6, offset: 0
    } } })
    await expect(command('/retry')).rejects.toThrow(/同步/)
    await expect(command('/undo')).rejects.toThrow(/同步/)
    expect(await state().regenerateHermesMessage!(bot.id, 'hermes_2')).toBe(false)
    expect(rpc).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'rewindSession', targetMessageId: 1 }))
  })

  it.each(['botAuthor', 'botReplyTo', 'received', 'user'] as const)('rejects a non-local reply target (%s) before rewind', async kind => {
    const { rpc, resume } = setup()
    resume(unavailable)
    const author = { name: 'peer', isBot: true as const }
    append({ botAuthor: author })
    const row = rows().at(-1)!
    if (kind === 'received') {
      row.relayRound = { direction: 'received', other: 'peer', question: 'q', answer: row.text, at: row.createdAt }
      row.media = [{ kind: 'file', path: 'result.txt' }]
    } else if (kind === 'user') row.role = 'user'
    else row[kind] = author
    expect(await state().regenerateHermesMessage!(bot.id, row.id)).toBe(false)
    expect(rpc).not.toHaveBeenCalled()
  })

  it('keeps regeneration for an outgoing relay attached to our own reply', async () => {
    const { rpc, rewind } = setup()
    rewind.mockResolvedValue(unavailable)
    const row = rows().at(-1)!
    row.relayRound = { direction: 'sent', other: 'peer', question: 'q', answer: 'a', at: row.createdAt }
    expect(await state().regenerateHermesMessage!(bot.id, row.id)).toBe(false)
    expect(rpc).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ op: 'rewindSession', targetMessageId: 3 }))
  })

  it('does not treat a bot relay as another user turn', async () => {
    const { rewind, rpc } = setup()
    rewind.mockResolvedValue(unavailable)
    append({ botAuthor: { name: 'relay', isBot: true } })
    await expect(command('/undo')).rejects.toThrow('unavailable')
    await expect(command('/retry')).rejects.toThrow('unavailable')
    expect(rpc.mock.calls.map(([req]) => req.op === 'rewindSession' && req.targetMessageId)).toEqual([3, 3])
  })
})

it('notifies the composer through the rewind receipt and history refresh, scoped to this session', async () => {
  const { refreshing, resume } = setup()
  const pending = () => state().pendingSessionRewind(bot.id)
  const transitions: boolean[] = []
  const unsubscribe = useBotStore.subscribe(() => {
    const busy = pending()
    if (busy !== (transitions.at(-1) ?? false)) transitions.push(busy)
  })
  try {
    const work = state().rewindHermesSession!(bot.id, 3)
    expect(transitions).toEqual([true])
    await refreshing
    expect(pending()).toBe(true)
    useBotStore.setState({ bots: [{ ...bot, activeSessionId: 'b' }] })
    expect(pending()).toBe(false)
    useBotStore.setState({ bots: [bot] })
    expect(pending()).toBe(true)
    resume(unavailable)
    await work
    expect(transitions).toEqual([true, false, true, false])
  } finally {
    unsubscribe()
    resume(unavailable)
  }
})

it('releases a rejected rewind and ignores an old receipt while the next login is rewinding', async () => {
  const { rewind } = setup()
  const pending = () => state().pendingSessionRewind(bot.id)
  let release!: (result: HermesRpcResponse) => void
  rewind.mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
  const old = state().rewindHermesSession!(bot.id, 3)
  expect(pending()).toBe(true)
  invalidateHermesLogin([account.id])
  expect(pending()).toBe(false)
  let fail!: (error: Error) => void
  rewind.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject }))
  const current = state().rewindHermesSession!(bot.id, 3)
  expect(pending()).toBe(true)
  release(unavailable)
  await old
  expect(pending()).toBe(true)
  fail(new Error('network unavailable'))
  await current
  expect(pending()).toBe(false)
})

it('blocks retryMessage and guideQueuedMessage while rewind is in flight for the active session', async () => {
  const { rewind, rpc, send } = setup()
  let finishRewind!: (value: HermesRpcResponse) => void
  rewind.mockImplementationOnce(() => new Promise(resolve => { finishRewind = resolve }))
  // Keep a failed message before the cut (index 0) so rewind is allowed to start, while retryMessage has a real target.
  const failedBeforeCut: ChatMessage = {
    id: 'msg_failed_old',
    role: 'user',
    botId: bot.id,
    accountId: account.id,
    text: 'old failed',
    createdAt: bot.createdAt - 1_000,
    delivery: 'failed',
    error: 'network error'
  }
  useBotStore.setState({ messages: { [bot.id]: [failedBeforeCut, ...rows()] } })

  const rewinding = state().rewindHermesSession!(bot.id, 3)
  expect(state().pendingSessionRewind(bot.id)).toBe(true)

  const beforeMessages = rows()
  await state().retryMessage(bot.id, failedBeforeCut.id)
  state().guideQueuedMessage(bot.id)
  expect(send).not.toHaveBeenCalled()
  expect(rows()).toBe(beforeMessages)

  // Switching to a different session is not blocked by session 'a's rewind.
  useBotStore.setState({ bots: [{ ...bot, activeSessionId: 'b' }], messages: { [bot.id]: [failedBeforeCut] } })
  expect(state().pendingSessionRewind(bot.id)).toBe(false)
  await state().retryMessage(bot.id, failedBeforeCut.id)
  expect(send).toHaveBeenCalledTimes(1)
  expect(send.mock.calls[0]![0]).toMatchObject({ sessionId: 'b', text: 'old failed' })

  finishRewind(unavailable)
  await rewinding
  expect(rpc).toHaveBeenCalledTimes(1)
})
