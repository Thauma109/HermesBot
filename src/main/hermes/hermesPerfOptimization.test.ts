import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  dir: '',
  readFileSyncCalls: [] as string[],
  statSyncCalls: [] as string[],
  decryptCalls: 0,
  connectMock: vi.fn()
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return {
    ...actual,
    readFileSync: ((...args: Parameters<typeof actual.readFileSync>) => {
      state.readFileSyncCalls.push(String(args[0]))
      return actual.readFileSync(...args)
    }) as typeof actual.readFileSync,
    statSync: ((...args: Parameters<typeof actual.statSync>) => {
      state.statSyncCalls.push(String(args[0]))
      return actual.statSync(...args)
    }) as typeof actual.statSync
  }
})

vi.mock('electron', () => ({
  app: { getPath: () => state.dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    isAsyncEncryptionAvailable: async () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (v: string) => Buffer.from(`enc:${v}`, 'utf8'),
    encryptStringAsync: async (v: string) => Buffer.from(`enc:${v}`, 'utf8'),
    decryptString: (v: Buffer) => {
      state.decryptCalls += 1
      return v.toString('utf8').replace(/^enc:/, '')
    },
    decryptStringAsync: async (v: Buffer) => {
      state.decryptCalls += 1
      return { result: v.toString('utf8').replace(/^enc:/, ''), shouldReEncrypt: false }
    }
  }
}))

vi.mock('./hermesDashboard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./hermesDashboard')>()),
  DashboardSocket: { connect: state.connectMock }
}))

import { estimateBase64Bytes } from '@shared/ipc'
import { delegatedTasks } from '@shared/hermesSubagents'
import { getAccountProxyPresence, loadAccountProxyUrl, saveProxyConfig } from '../accountProxy'
import * as hermesClient from './hermesClient'
import {
  cancelAllHermesRuns,
  mapHermesTranscriptMessages,
  streamNativeSessionTurn,
  streamOpenAICompatTurn
} from './hermesClient'
import { clearDashboardState, setDashboardAccess } from './hermesDashboardCore'
import { sendDashboardMessage } from './hermesDashboardSend'
import { extractToolHistoryRows } from './hermesDashboardSessionData'
import {
  getHermesAccount,
  getHermesAccountAsync,
  getHermesAccountMetadata,
  getHermesAccountRevision,
  listHermesAccountRecords,
  saveHermesAccount,
  updateHermesAccountModel
} from './hermesStore'

state.dir = mkdtempSync(join(tmpdir(), 'hermes-perf-test-'))

afterAll(() => {
  rmSync(state.dir, { recursive: true, force: true })
})

beforeEach(() => {
  state.readFileSyncCalls = []
  state.statSyncCalls = []
  state.decryptCalls = 0
  state.connectMock.mockReset()
})

afterEach(() => {
  clearDashboardState('*')
  cancelAllHermesRuns('*')
  vi.restoreAllMocks()
})

describe('Workstream A performance & correctness optimizations', () => {
  it('estimateBase64Bytes matches reference output and validates 8MB payloads cleanly', () => {
    const clean8MB = 'data:application/octet-stream;base64,' + 'QUJDRENC'.repeat(1_000_000) + '=='
    const ws8MB = 'data:application/octet-stream;base64,' + ('QUJDRENC'.repeat(10) + '\n').repeat(100_000) + '=='

    const expectedBytes = Math.floor(((8_000_002) * 3) / 4) - 2
    expect(estimateBase64Bytes(clean8MB)).toBe(expectedBytes)
    expect(estimateBase64Bytes(ws8MB)).toBe(expectedBytes)

    const t0 = performance.now()
    for (let i = 0; i < 10; i++) {
      expect(estimateBase64Bytes(clean8MB)).toBe(expectedBytes)
      expect(estimateBase64Bytes(ws8MB)).toBe(expectedBytes)
    }
    // Loose by design: this is a complexity guard, not a benchmark. A 2-core box under load can
    // swing this loop by several times, so a tight bound flakes without meaning anything.
    const elapsedMs = performance.now() - t0
    expect(elapsedMs).toBeLessThan(20_000)
  })

  it('throttles burst SSE assistant.delta emissions, reuses tool snapshots, and flushes immediately on tool events', async () => {
    const deltas: Array<{ text: string; tools?: unknown[]; done: boolean }> = []
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const sse = new ReadableStream<Uint8Array>({ start: (c) => { controller = c } })
    const encoder = new TextEncoder()
    const send = (event: string, data: object) =>
      controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))

    const turnPromise = streamNativeSessionTurn({
      accountId: 'sse-throttle',
      baseUrl: 'http://127.0.0.1:8642',
      sessionId: 'sess-1',
      sessionKey: 'hermes-bot:s1',
      userContent: 'hi',
      controller: new AbortController(),
      fetchImpl: async () => new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } }),
      callbacks: {
        onDelta: (payload) => deltas.push({ text: payload.text, tools: payload.tools, done: payload.done })
      }
    })

    await Promise.resolve()
    send('tool.started', { tool_id: 't1', tool_name: 'terminal', preview: 'ls' })
    // Send 150 rapid deltas synchronously in one burst
    for (let i = 0; i < 150; i++) {
      send('assistant.delta', { message_id: 'm1', delta: `w${i} ` })
    }
    // Wait for throttled timer tick so at least 2 text ticks occur with unchanged tools
    await new Promise((r) => setTimeout(r, 60))
    for (let i = 150; i < 200; i++) {
      send('assistant.delta', { message_id: 'm1', delta: `w${i} ` })
    }
    await new Promise((r) => setTimeout(r, 60))

    // Tool completion must flush immediately without waiting for throttle
    send('tool.completed', { tool_id: 't1', tool_name: 'terminal', preview: 'ok' })
    send('assistant.completed', { message_id: 'm1', content: Array.from({ length: 200 }, (_, i) => `w${i} `).join('') })
    send('done', {})
    controller.close()

    const result = await turnPromise
    expect(result.text).toBe(Array.from({ length: 200 }, (_, i) => `w${i} `).join(''))
    // 200 deltas + 2 tool events + 1 done would be 203 unthrottled; throttled should be <= 10
    expect(deltas.length).toBeLessThanOrEqual(10)
    expect(deltas.at(-1)?.done).toBe(true)

    // Tool snapshot array reference is reused across consecutive text-only ticks when tools haven't changed
    const runningSnapshots = deltas.filter((d) => !d.done && d.tools?.[0] && (d.tools[0] as { status: string }).status === 'running')
    expect(runningSnapshots.length).toBeGreaterThanOrEqual(2)
    expect(runningSnapshots[0]?.tools).toBe(runningSnapshots[1]?.tools)

    // After tool.completed, a fresh tools snapshot is created and emitted immediately
    const completedSnapshot = deltas.find((d) => !d.done && d.tools?.[0] && (d.tools[0] as { status: string }).status === 'completed')
    expect(completedSnapshot).toBeDefined()
    expect(completedSnapshot?.tools).not.toBe(runningSnapshots[0]?.tools)
  })

  it('throttles OpenAI-compat SSE delta bursts while preserving exact final text', async () => {
    const deltas: Array<{ text: string; done: boolean }> = []
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const sse = new ReadableStream<Uint8Array>({ start: (c) => { controller = c } })
    const encoder = new TextEncoder()

    const turnPromise = streamOpenAICompatTurn({
      accountId: 'sse-oai-throttle',
      baseUrl: 'http://127.0.0.1:8642',
      sessionKey: 'hermes-bot:s1',
      userContent: 'hi',
      controller: new AbortController(),
      fetchImpl: async () => new Response(sse, { headers: { 'Content-Type': 'text/event-stream' } }),
      callbacks: {
        onDelta: (payload) => deltas.push({ text: payload.text, done: payload.done })
      }
    })

    await Promise.resolve()
    for (let i = 0; i < 100; i++) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: 'c1', choices: [{ delta: { content: 'x' } }] })}\n\n`))
    }
    controller.enqueue(encoder.encode('data: [DONE]\n\n'))
    controller.close()

    const result = await turnPromise
    expect(result.text).toBe('x'.repeat(100))
    expect(deltas.length).toBeLessThan(10)
    expect(deltas.at(-1)).toEqual({ text: 'x'.repeat(100), done: true })
  })

  it('hermesStore and accountProxy update readSnapshot after write without re-reading disk', async () => {
    await saveHermesAccount({
      accountId: 'cache-acc',
      baseUrl: 'https://hermes.example',
      apiKey: 'secret-1',
      expectedRevision: getHermesAccountRevision('cache-acc'),
      displayName: 'Cache Acc',
      model: 'm1'
    })
    await updateHermesAccountModel('cache-acc', 'm2', 'openai')

    state.readFileSyncCalls = []
    state.decryptCalls = 0
    const meta = getHermesAccountMetadata('cache-acc')
    const syncAcc = getHermesAccount('cache-acc')
    const asyncAcc = await getHermesAccountAsync('cache-acc')
    const list = listHermesAccountRecords()

    expect(meta?.model).toBe('m2')
    expect(syncAcc?.apiKey).toBe('secret-1')
    expect(asyncAcc?.apiKey).toBe('secret-1')
    expect(list.some((r) => r.accountId === 'cache-acc')).toBe(true)
    expect(state.readFileSyncCalls.filter((p) => p.endsWith('hermes-accounts.json'))).toHaveLength(0)
    expect(state.decryptCalls).toBe(0)

    await saveProxyConfig('cache-acc', { mode: 'http', host: 'proxy.example.com', port: 8080 })
    state.readFileSyncCalls = []
    state.statSyncCalls = []
    state.decryptCalls = 0

    expect(await loadAccountProxyUrl('cache-acc')).toBe('http://proxy.example.com:8080')
    expect(state.readFileSyncCalls.filter((p) => p.endsWith('hermes-account-proxy.json'))).toHaveLength(0)
    expect(state.decryptCalls).toBe(0)

    // Batch proxy presence check issues only 1 statSync regardless of N accounts
    state.statSyncCalls = []
    const ids = Array.from({ length: 10 }, (_, i) => (i === 0 ? 'cache-acc' : `other-${i}`))
    const presence = await getAccountProxyPresence(ids)
    expect(presence.get('cache-acc')).toBe(true)
    expect(presence.get('other-5')).toBe(false)
    expect(state.statSyncCalls.filter((p) => p.endsWith('hermes-account-proxy.json'))).toHaveLength(1)
  })

  it('extractToolHistoryRows matches mapHermesTranscriptMessages projection across diverse rows without reparsing in the hot path', () => {
    const bigMarkdown = `${'# Heading\n\nParagraph with details. '.repeat(25)}\n\n![img](data:image/png;base64,${'AAAA'.repeat(2000)})`
    const fixture: unknown[] = [
      { id: 1, role: 'user', content: '[System: boot prompt]', timestamp: 1000 },
      { id: 2, role: 'user', content: 'Run check\n[System: This conversation is now being answered on a different interface: cli — any earlier interface guidance in this conversation is superseded — follow cli]', timestamp: 2000 },
      { id: 3, role: 'assistant', display_kind: 'hidden', content: 'hidden', timestamp: 2500 },
      { id: 4, role: 'assistant', display_metadata: JSON.stringify({ model_only: true }), content: 'internal', timestamp: 2600 },
      { id: 5, role: 'assistant', reasoning: 'thinking step', content: '', timestamp: 3000 },
      {
        id: 6,
        role: 'assistant',
        content: '<think>reasoning trace</think>\n\nWorking on it',
        tool_calls: [{ id: 'tc1', function: { name: 'delegate_task', arguments: JSON.stringify({ goal: 'g1', context: 'c'.repeat(500) }) } }],
        timestamp: 4000
      },
      { id: 7, role: 'tool', tool_call_id: 'tc1', tool_name: 'delegate_task', content: JSON.stringify({ status: 'dispatched', goals: ['g1'], subagent_ids: ['sub1'] }), timestamp: 5000 },
      { id: 8, role: 'tool', tool_call_id: 'tc2', tool_name: 'terminal', is_error: true, content: 'failed output', timestamp: 6000 },
      { id: 9, role: 'user', display_kind: 'steer', content: 'steer note', timestamp: 7000 },
      { id: 10, role: 'assistant', content: bigMarkdown, timestamp: 8000 },
      { id: 11, role: 'assistant', content: 'NO_REPLY', timestamp: 9000 },
      { id: 12, role: 'user', display_content: 'Projected prompt', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,QQ==' } }], timestamp: 10000 }
    ]

    const expected = mapHermesTranscriptMessages(fixture, true).map((message) => ({
      id: message.id,
      role: message.role,
      createdAt: message.createdAt,
      ...(message.hermesSteer !== undefined ? { hermesSteer: message.hermesSteer } : {}),
      ...(message.tools?.filter((t) => t.toolType !== 'hermes-reasoning').length
        ? {
          tools: message.tools
            .filter((t) => t.toolType !== 'hermes-reasoning')
            .map(({ id, name, status }) => ({ id, name, status, historyOffset: 500 }))
        }
        : {})
    }))

    const actual = extractToolHistoryRows(fixture, 500)
    expect(actual).toEqual(expected)

    // 500-message speed comparison
    const page500: unknown[] = []
    for (let i = 0; i < 125; i++) {
      page500.push(
        { id: `u_${i}`, role: 'user', content: `Prompt ${i} ${'detail '.repeat(20)}`, timestamp: 1000 + i * 10 },
        {
          id: `a1_${i}`,
          role: 'assistant',
          content: '',
          tool_calls: [{ id: `tc_${i}`, function: { name: 'delegate_task', arguments: JSON.stringify({ goal: `Goal ${i}`, context: 'ctx '.repeat(100) }) } }],
          timestamp: 1001 + i * 10
        },
        { id: `t_${i}`, role: 'tool', tool_call_id: `tc_${i}`, tool_name: 'delegate_task', content: JSON.stringify({ status: 'completed', summary: 'done '.repeat(50) }), timestamp: 1002 + i * 10 },
        { id: `a2_${i}`, role: 'assistant', content: `<think>thought ${i}</think>\n\n${bigMarkdown}`, timestamp: 1003 + i * 10 }
      )
    }

    // Warm the JIT so neither loop pays compile cost inside its measurement.
    mapHermesTranscriptMessages(page500, true)
    extractToolHistoryRows(page500, 0)

    const tOld0 = performance.now()
    for (let k = 0; k < 20; k++) mapHermesTranscriptMessages(page500, true)
    const oldMs = performance.now() - tOld0

    // The optimization this test protects is "don't route history rows back through JSON parsing".
    // Count parses instead of comparing wall clock: a relative 5x+50ms guard stayed green even after
    // the optimization was reverted (newMs ~= oldMs), so it could not catch the regression it exists for.
    const parseSpy = vi.spyOn(JSON, 'parse')
    const tNew0 = performance.now()
    for (let k = 0; k < 20; k++) extractToolHistoryRows(page500, 0)
    const newMs = performance.now() - tNew0
    expect(parseSpy).not.toHaveBeenCalled()
    parseSpy.mockRestore()

    // Absolute ceilings, not a benchmark: both sit far above real timings so a loaded 2-core box does
    // not flake, but they are pinned so the reference path can't drift upward and silently loosen the
    // hot path's budget.
    expect(oldMs).toBeLessThan(8_000)
    expect(newMs).toBeLessThan(4_000)
  })

  it('delegatedTasks skips JSON.parse for pre-parsed objects, plain text, and clipped structured args', () => {
    const parseSpy = vi.spyOn(JSON, 'parse')
    const tasks = delegatedTasks(
      'call-1',
      { goal: 'Check files', context: 'ctx' },
      { status: 'dispatched', delegation_id: 'd1', goals: ['Check files'], subagent_ids: ['sub-1'] },
      'completed'
    )
    expect(tasks).toMatchObject([{ id: 'call-1:0', goal: 'Check files', subagentId: 'sub-1', status: 'dispatched' }])
    expect(parseSpy).not.toHaveBeenCalled()

    const plainTasks = delegatedTasks('call-2', 'Plain text task instruction', { summary: 'ok' }, 'completed')
    expect(plainTasks[0]?.goal).toBe('Plain text task instruction')
    expect(parseSpy).not.toHaveBeenCalled()

    const clipped = delegatedTasks(
      'call-3',
      '{"goal":"Truncated","context":"' + 'x'.repeat(48_000),
      { status: 'dispatched', goals: ['Receipt Goal'], subagent_ids: ['sub-3'] },
      'completed',
      true
    )
    expect(clipped[0]?.goal).toBe('Receipt Goal')
    expect(parseSpy).not.toHaveBeenCalled()
  })

  it('uploadDashboardAttachments runs with bounded concurrency while preserving order and avoids per-token splitHermesReasoning inside <think>', async () => {
    await saveHermesAccount({
      accountId: 'dash-perf',
      baseUrl: 'https://dash.example',
      dashboardAuth: { provider: 'password', refreshToken: 'r1', profile: 'math' },
      expectedRevision: getHermesAccountRevision('dash-perf')
    })
    setDashboardAccess('dash-perf', { token: 'tok', expiresAt: Date.now() + 600_000 })

    let inFlight = 0
    let maxInFlight = 0
    const promptSubmitted: string[] = []
    let onFrame!: (frame: Record<string, unknown>) => void

    state.connectMock.mockResolvedValue({
      isOpen: true,
      onFrame: (cb: typeof onFrame) => { onFrame = cb },
      onClose: () => {},
      close: () => {},
      reply: () => {},
      call: async (method: string, params: Record<string, unknown>) => {
        if (method === 'client.capabilities') return {}
        if (method === 'session.resume') {
          return { session_id: 'rt-1', stored_session_id: 'sess-1', subscription_id: 'sub-1', info: {} }
        }
        if (method === 'image.attach_bytes' || method === 'file.attach') {
          inFlight += 1
          maxInFlight = Math.max(maxInFlight, inFlight)
          await new Promise((r) => setTimeout(r, 20))
          inFlight -= 1
          if (method === 'image.attach_bytes') {
            return { text: `[img:${String(params.filename)}]` }
          }
          return { ref_text: `@file:${String(params.name)}` }
        }
        if (method === 'prompt.submit') {
          promptSubmitted.push(String(params.text))
          setImmediate(() => {
            onFrame({ method: 'event', params: { session_id: 'rt-1', admission_id: 'adm-1', type: 'message.delta', payload: { text: '<think>' } } })
            for (let i = 0; i < 120; i++) {
              onFrame({ method: 'event', params: { session_id: 'rt-1', admission_id: 'adm-1', type: 'message.delta', payload: { text: `reasoning ${i} ` } } })
            }
            onFrame({ method: 'event', params: { session_id: 'rt-1', admission_id: 'adm-1', type: 'message.delta', payload: { text: '</think>\n\nFinal answer' } } })
            onFrame({ method: 'event', params: { session_id: 'rt-1', admission_id: 'adm-1', type: 'message.complete', payload: { text: '<think>done</think>\n\nFinal answer', status: 'complete' } } })
          })
          return { status: 'started', admission_id: 'adm-1', execution_generation: 1 }
        }
        return {}
      }
    })

    const splitSpy = vi.spyOn(hermesClient, 'splitHermesReasoning')
    const attachments = [
      { name: 'f1.txt', mimeType: 'text/plain', dataBase64: 'QQ==' },
      { name: 'i1.png', mimeType: 'image/png', dataBase64: 'QQ==' },
      { name: 'f2.txt', mimeType: 'text/plain', dataBase64: 'QQ==' },
      { name: 'i2.png', mimeType: 'image/png', dataBase64: 'QQ==' },
      { name: 'f3.txt', mimeType: 'text/plain', dataBase64: 'QQ==' },
      { name: 'f4.txt', mimeType: 'text/plain', dataBase64: 'QQ==' }
    ]

    const res = await sendDashboardMessage({
      op: 'sendMessage',
      accountId: 'dash-perf',
      sessionId: 'sess-1',
      text: 'analyze',
      attachments
    }, { onDelta: () => {} })

    expect(res.text).toBe('Final answer')
    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(4)
    expect(promptSubmitted[0]).toBe('analyze\n\n@file:f1.txt\n\n@file:f2.txt\n\n@file:f3.txt\n\n@file:f4.txt')
    // 120 tokens inside open <think> should NOT invoke splitHermesReasoning 120 times!
    expect(splitSpy.mock.calls.length).toBeLessThan(10)
  })
})
