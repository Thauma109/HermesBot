import { afterEach, describe, expect, it, vi } from 'vitest'
import { previewText } from '@/components/sidebar/BotListItem'
import type { Bot, ChatMessage } from '@/types'
import { archiveInterrupted, restoreInterrupted, type InterruptedTurns } from './interruptedTurns'
import { HERMES_PARTIAL_REPLY_TEXT } from './delivery'
import { hermesConversationScope } from './prefsStore'

const bot = { id: 'b', name: 'fixture', platformId: 'hermes', groupId: 'g', accountIds: ['a', 'b2'], activeAccountId: 'a', activeSessionId: 's', emoji: '', description: '', memory: [], notes: '', createdAt: 1, unread: 0 } satisfies Bot
const prompt: ChatMessage = { id: 'msg_q', role: 'user', text: 'question', botId: 'b', accountId: 'a', createdAt: 1,
  delivery: 'no-reply', error: HERMES_PARTIAL_REPLY_TEXT, hermesInterrupted: { replyId: 'hermes_7', requestId: 'r', sessionId: 's' },
  attachments: [{ id: 'f', size: 4, mimeType: 'text/plain', name: 'private-name', dataBase64: 'private-bytes' }] }
const reply: ChatMessage = { id: 'hermes_7', role: 'bot', text: 'half', botId: 'b', accountId: 'a', createdAt: 2,
  media: [{ kind: 'file', name: 'private-name', path: '/private-path' }] }
const ordinary: ChatMessage = { id: 'other', role: 'bot', text: 'unrelated', botId: 'b', accountId: 'a', createdAt: 3 }
const remote = (text: string) => [{ id: 'hermes_6', role: 'user', text: 'question', createdAt: 1 },
  { id: reply.id, role: 'assistant', text, createdAt: 2 }]

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })
async function fixture(rows: ChatMessage[] = [prompt, reply, ordinary]) {
  const disk = new Map<string, string>()
  const storage = { getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, s: string) => disk.set(k, s), removeItem: (k: string) => disk.delete(k) }
  const rpc = vi.fn(async (_q: {op: string}): Promise<{ok: boolean; data: unknown}> => ({ ok: true, data: [] }))
  vi.stubGlobal('document', { compatMode: 'CSS1Compat', addEventListener() {} })
  vi.stubGlobal('localStorage', storage)
  vi.stubGlobal('window', { localStorage: storage, addEventListener() {}, electron: { hermes: { rpc, onEvent: () => () => {} } } })
  const boot = async () => { vi.resetModules(); return import('./botStore') }
  let app = await boot(); const get = () => app.useBotStore.getState()
  const account = (id: string) => ({ id, platformId: 'hermes' as const, handle: '', displayName: 'example', status: 'online' as const })
  app.useBotStore.setState({ bots: [bot], accounts: { a: account('a'), b2: account('b2') }, messages: { b: rows } })
  const nav = (s: string) => get().switchHermesSession('b', s)
  const reboot = async () => { app.flushWorkspacePersistence(); app = await boot() }
  return { get, nav, reboot, rpc, disk, flush: () => app.flushWorkspacePersistence() }
}

describe('inactive locally interrupted turns', () => {
  it('persists only the identified pair (no attachment metadata, media or other transcript)', async () => {
    const f = await fixture(); await f.nav('away'); f.flush()
    const json = f.disk.get('hermes-bot-workspace-v1')!
    for (const privateValue of ['private-name', 'private-bytes', 'private-path', 'unrelated']) expect(json).not.toContain(privateValue)
    const saved = JSON.parse(json).state.inactiveInterrupted[hermesConversationScope(bot)]
    expect(saved.map((m: ChatMessage) => m.id)).toEqual([prompt.id, reply.id]); expect(saved[0].error).toBe(HERMES_PARTIAL_REPLY_TEXT)
    await f.reboot(); await f.nav('s'); expect(f.get().messages.b!.map(m => m.id)).toEqual([prompt.id, reply.id])
    await f.get().retryMessage('b', prompt.id); expect(f.rpc.mock.calls.map(([q])=>q.op)).toEqual(['getSessionMessages','getSessionMessages'])
  })
  it('keeps one matching prompt and the longer partial after a second restart, without inventing completion', async () => {
    const f = await fixture(); await f.nav('away'); await f.reboot()
    f.rpc.mockResolvedValueOnce({ok:true,data:remote('half plus')}); await f.nav('s')
    expect(f.get().messages.b!.map(m => [m.text,m.error])).toEqual([['question',HERMES_PARTIAL_REPLY_TEXT],['half plus',undefined]])
    await f.nav('away'); await f.reboot(); await f.nav('s'); expect(f.get().messages.b?.map(m=>m.text)).toEqual(['question','half plus'])
    expect(f.rpc.mock.calls.filter(([q])=>q.op==='sendMessage')).toHaveLength(0)
  })
  it('does not clear a warning for an unrelated final; an explicit matching terminal request, session and row clears it once', async () => {
    const f = await fixture(); await f.nav('away'); await f.reboot(); await f.nav('s')
    const incoming = { accountId:'a', conversationId:'b', sessionId:'s', id:'another', text:'new round', createdAt:5, completedRequestId:'r2' }
    f.get().receiveMessage(incoming); expect(f.get().messages.b![0]?.error).toBe(HERMES_PARTIAL_REPLY_TEXT)
    f.get().receiveMessage({...incoming,id:reply.id,completedRequestId:'r',text:'finished'});
    expect(f.get().messages.b![0]).toMatchObject({delivery:'sent',error:undefined});expect(f.get().messages.b!.filter(m=>m.id===reply.id)).toHaveLength(1)
    await f.nav('away'); await f.reboot(); await f.nav('s'); expect(f.get().messages.b).toEqual([])
  })
  it('does not resurrect a deleted session on late history or when opened again after restart', async () => {
    const f=await fixture(); await f.nav('away'); await f.reboot(); let release!: (v:{ok:boolean;data:unknown})=>void
    f.rpc.mockImplementationOnce(()=>new Promise(r=>{release=r}));const opening=f.nav('s'); f.get().clearHermesSessionCache('a','s'); release({ok:true,data:remote('half')}); await opening
    await f.nav('away');await f.reboot();await f.nav('s');expect(f.get().messages.b).toEqual([]);expect(f.rpc.mock.calls.every(([q])=>q.op==='getSessionMessages')).toBe(true)
  })
  it('isolates equal session IDs and purges retained rows when the original account binding is removed', async () => {
    const f=await fixture();await f.nav('away');await f.reboot();f.get().setActiveAccount('b','b2');await f.nav('s');expect(f.get().messages.b).toEqual([])
    f.get().removeAccountFromBot('b','a'); await f.reboot(); expect(f.get().inactiveInterrupted).toEqual({})
    expect(f.rpc.mock.calls.every(([q])=>q.op==='getSessionMessages')).toBe(true)
  })
  it('does not persist normal, missing-body, or mismatched-session pairs', () => {
    expect(archiveInterrupted({}, bot, [prompt,ordinary])).toEqual({}); expect(archiveInterrupted({}, {...bot,activeSessionId:'other'},[prompt,reply])).toEqual({})
    expect(archiveInterrupted({},bot,[{...prompt,delivery:'sent',error:undefined},reply])).toEqual({})
  })
  it('preserves a large partial verbatim within budget and bounds oversized pairs without losing the warning', () => {
    const large = { ...reply, text: 'x'.repeat(90 * 1024) }
    const archive = (r: ChatMessage) => archiveInterrupted({}, bot, [prompt, r])
    expect(restoreInterrupted(bot, [], archive(large))[1]?.text).toBe(large.text)
    const huge = archive({ ...reply, text: 'x'.repeat(700 * 1024) })
    expect(JSON.stringify(huge).length).toBeLessThan(512 * 1024)
    const pair = restoreInterrupted(bot, [], huge)
    expect(pair[0]?.error).toBe(HERMES_PARTIAL_REPLY_TEXT)
    expect(pair[1]?.text).toContain('[Message body omitted')
    expect(restoreInterrupted(bot, [], archiveInterrupted({}, bot, pair))).toEqual(pair)
  })
  it('bounds retained scopes and skips other-account rows', () => {
    let saved: InterruptedTurns={};for(let n=0;n<40;n++){const id=`s${n}`;saved=archiveInterrupted(saved,{...bot,activeSessionId:id},[{...prompt,hermesInterrupted:{...prompt.hermesInterrupted!,sessionId:id}},reply])}
    expect(Object.keys(saved)).toHaveLength(32); expect(restoreInterrupted({...bot,activeSessionId:'s0'},[],saved)).toEqual([])
    expect(restoreInterrupted({...bot,activeSessionId:'s39',activeAccountId:'b2'},[],saved)).toEqual([])
  })
})

it('rekeys the exact partial bubble and retains the server ID after completion', async () => {
  const f = await fixture()
  f.get().receiveMessage({
    accountId: 'a', conversationId: 'b', sessionId: 's', completedRequestId: 'r', replacesMessageId: reply.id,
    id: 'hermes_82', text: 'complete', createdAt: 4
  })
  const rows = f.get().messages.b!
  expect(rows.map(row => row.id)).toEqual([prompt.id, 'hermes_82', ordinary.id])
  expect(rows[0]).toMatchObject({ delivery: 'sent' })
  expect(rows[1]).toMatchObject({ text: 'complete', createdAt: reply.createdAt })
})

it('keeps the stored reply ID and stream alias across restart and a delayed final frame', async () => {
  const f = await fixture()
  await f.nav('away'); await f.reboot()
  f.rpc.mockResolvedValueOnce({ ok: true, data: [remote('')[0], { ...remote('half plus')[1], id: 'hermes_82' }] })
  await f.nav('s')
  expect(f.get().messages.b?.[1]).toMatchObject({ id: 'hermes_82', renderKey: reply.id, text: 'half plus' })
  await f.nav('away'); await f.reboot(); await f.nav('s')
  expect(f.get().messages.b?.map(m => m.id)).toEqual(['hermes_6', 'hermes_82'])
  f.get().receiveMessage({ accountId: 'a', conversationId: 'b', sessionId: 's', completedRequestId: 'r',
    id: reply.id, text: 'half plus final', createdAt: 5 })
  expect(f.get().messages.b?.map(m => [m.id, m.text])).toEqual([['hermes_6', 'question'], ['hermes_82', 'half plus final']])
  expect(f.get().messages.b?.[0]?.hermesInterrupted).toBeUndefined()
})

it.each<[string, string, string | undefined, string]>([
  [reply.id, reply.id, undefined, reply.id],
  [reply.id, 'hermes_82', reply.id, 'hermes_82'],
  ['hermes_82', reply.id, undefined, 'hermes_82'],
  ['hermes_82', 'hermes_82', undefined, 'hermes_82'],
  ['hermes_82', 'hermes_82', reply.id, 'hermes_82'],
  ['hermes_82', 'hermes_93', reply.id, 'hermes_93'],
  ['hermes_82', 'hermes_93', 'hermes_82', 'hermes_93']
])('keeps recovered text on a late final for row %s, ID %s, replacing %s', async (rowId, id, replacesMessageId, expectedId) => {
  const current = { ...reply, text: 'Half more done', id: rowId, ...(rowId !== reply.id ? { renderKey: reply.id } : {}) }
  const f = await fixture([prompt, current])
  const tools = [{ id: 'tool', name: 'read', status: 'completed' as const }]
  const media = [{ kind: 'file' as const, name: 'output', path: '/output' }]
  f.get().receiveMessage({
    accountId: 'a', conversationId: 'b', sessionId: 's', completedRequestId: 'r', createdAt: 4,
    id, replacesMessageId, text: 'Half', tools, media
  })
  const rows = f.get().messages.b!
  expect(rows.map(m => m.text)).toEqual(['question', 'Half more done'])
  expect(previewText(rows.at(-1))).toBe('Half more done')
  expect(rows[1]).toMatchObject({ id: expectedId, tools, media: [...reply.media!, ...media] })
  expect(rows[1]?.renderKey ?? rows[1]?.id).toBe(reply.id)
  expect(rows[0]).toMatchObject({ delivery: 'sent', error: undefined, hermesInterrupted: undefined })
  expect(f.get().getCachedHermesTranscripts().get(hermesConversationScope(bot))).toEqual(rows)
})

it('allows corrected text and ordinary finals to replace a longer message', async () => {
  const f = await fixture([prompt, { ...reply, text: 'Half more done' }])
  const frame = { accountId: 'a', conversationId: 'b', sessionId: 's', createdAt: 4, id: reply.id }
  f.get().receiveMessage({ ...frame, completedRequestId: 'r', text: 'Correct' })
  expect(f.get().messages.b?.[1]?.text).toBe('Correct')
  f.get().receiveMessage({ ...frame, text: 'Cor' })
  expect(f.get().messages.b?.[1]?.text).toBe('Cor')
})

it('clears the cached interruption when the terminal frame adds no metadata or text', async () => {
  const f = await fixture([prompt, { ...reply, text: 'Half more done', tools: undefined }])
  f.get().receiveMessage({
    accountId: 'a', conversationId: 'b', sessionId: 's', completedRequestId: 'r',
    id: reply.id, text: 'Half', createdAt: 4
  })
  const cached = f.get().getCachedHermesTranscripts().get(hermesConversationScope(bot))
  expect(cached?.[0]).toMatchObject({
    delivery: 'sent',
    hermesInterrupted: undefined,
    hermesSettledPartial: { sessionId: 's', replyId: reply.id }
  })
  expect(cached?.[1]?.text).toBe('Half more done')
})

it('retains settled partial identity after a terminal final to guard short history syncs without persisting it to disk', async () => {
  const f = await fixture([prompt, { ...reply, text: 'Half more done' }])
  f.get().receiveMessage({
    accountId: 'a', conversationId: 'b', sessionId: 's', completedRequestId: 'r',
    id: reply.id, text: 'Half more done', createdAt: 4
  })
  const rows = f.get().messages.b!
  expect(rows[0]).toMatchObject({
    delivery: 'sent',
    error: undefined,
    hermesInterrupted: undefined,
    hermesSettledPartial: { sessionId: 's', replyId: reply.id }
  })
  // Settled partial must never be persisted to disk (neither manifest nor history shards) or archived into inactiveInterrupted.
  f.flush()
  const manifest = JSON.parse(f.disk.get('hermes-bot-workspace-v1')!) as { history?: Record<string, string> }
  const shardKey = manifest.history?.b
  expect(shardKey).toBeTruthy()
  const shard = f.disk.get(shardKey!)!
  expect(shard).toContain('Half more done')
  expect(shard).toContain('question')
  for (const value of f.disk.values()) {
    expect(value).not.toContain('hermesSettledPartial')
  }
  expect(archiveInterrupted({}, bot, rows)).toEqual({})
  // A subsequent short history sync keeps the longer settled text, while a non-prefix correction is accepted.
  f.rpc.mockResolvedValueOnce({ ok: true, data: remote('Ha') })
  await f.get().refreshHermesChat('b')
  expect(f.get().messages.b?.map(m => m.text)).toEqual(['question', 'Half more done'])
  f.rpc.mockResolvedValueOnce({ ok: true, data: remote('Corrected final') })
  await f.get().refreshHermesChat('b')
  expect(f.get().messages.b?.map(m => m.text)).toEqual(['question', 'Corrected final'])
})
