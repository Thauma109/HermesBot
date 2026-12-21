import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearDashboardState,
  drafts,
  isSidebarSessionsProbeActive,
  liveStudyFiles,
  recentToolDetails,
  recentToolPages,
  setDashboardAccess,
  toolPageReads
} from './hermesDashboardCore'
import { dashboardRpc } from './hermesDashboardAccount'
import { DashboardError, DashboardSocket } from './hermesDashboard'
import { mapHermesTranscriptMessages } from './hermesClient'
import { extractToolHistoryRows } from './hermesDashboardSessionData'

const state = vi.hoisted(() => ({
  revision: Symbol('rev-1'),
  ownerRevision: Symbol('owner-rev-1'),
  fetchImpl: vi.fn()
}))

vi.mock('undici', async (importOriginal) => {
  const actual = await importOriginal<typeof import('undici')>()
  return {
    ...actual,
    fetch: (...args: unknown[]) => state.fetchImpl(...args)
  }
})

vi.mock('../accountProxy', () => ({
  loadAccountProxyUrl: async () => undefined
}))

vi.mock('./hermesDashboardSessionChanges', () => ({
  watchDashboardSessionChanges: () => {}
}))

vi.mock('./hermesStore', () => ({
  credentialOwner: () => 'owner-1',
  getHermesAccountRevision: (id: string) => (id === 'owner-1' ? state.ownerRevision : state.revision),
  getHermesAccountMetadata: () => ({
    accountId: 'acc-1',
    baseUrl: 'https://dash.example',
    authMode: 'dashboard',
    dashboardGroup: 'owner-1',
    dashboardProfile: 'math',
    hasApiKey: false,
    updatedAtMs: 1
  }),
  getDashboardCredential: () => ({ provider: 'password', refreshToken: 'refresh-1', profile: 'math' }),
  getDashboardCredentialAsync: async () => ({ provider: 'password', refreshToken: 'refresh-1', profile: 'math' }),
  rotateDashboardCredential: async () => {},
  bindDashboardProfiles: async () => new Map([['math', 'acc-1']]),
  listHermesAccountRecords: () => [{
    accountId: 'acc-1',
    baseUrl: 'https://dash.example',
    authMode: 'dashboard',
    dashboardGroup: 'owner-1',
    dashboardProfile: 'math',
    dashboardSignedIn: true,
    hasApiKey: false,
    updatedAtMs: 1
  }]
}))

interface FakeLink {
  isOpen: boolean
  call: ReturnType<typeof vi.fn<(method: string, params: Record<string, unknown>) => Promise<Record<string, unknown>>>>
  reply: ReturnType<typeof vi.fn<(id: string | number, result?: Record<string, unknown>) => void>>
  close: ReturnType<typeof vi.fn<() => void>>
  onFrame: (fn: (frame: Record<string, unknown>) => void) => () => void
  onClose: (fn: () => void) => () => void
}

function createFakeLink(): FakeLink {
  const closeListeners = new Set<() => void>()
  const link: FakeLink = {
    isOpen: true,
    call: vi.fn(async () => ({})),
    reply: vi.fn(),
    close: vi.fn(() => {
      if (!link.isOpen) return
      link.isOpen = false
      for (const cb of [...closeListeners]) cb()
    }),
    onFrame: () => () => {},
    onClose: (fn) => {
      closeListeners.add(fn)
      return () => closeListeners.delete(fn)
    }
  }
  return link
}

describe('Round 2 Step 1 gateway parity & bot relay', () => {
  beforeEach(() => {
    clearDashboardState('*')
    vi.restoreAllMocks()
    state.revision = Symbol('rev-1')
    state.ownerRevision = Symbol('owner-rev-1')
    state.fetchImpl.mockReset()
    setDashboardAccess('acc-1', { token: 'tok-1', expiresAt: Date.now() + 120_000 })
  })

  afterEach(() => {
    clearDashboardState('*')
    vi.useRealTimers()
  })

  it('keeps cached attachments when a successful HTTP response rejects a single deletion', async () => {
    liveStudyFiles.set('attached', {
      accountId: 'acc-1', owner: 'owner-1', revision: state.revision, ownerRevision: state.ownerRevision,
      sessionId: 's1', paths: ['/example/file.txt']
    })
    state.fetchImpl.mockResolvedValueOnce(Response.json({
      session_id: 's1', exists: true, runtime_generation: 1, runtime_revision: 2
    })).mockResolvedValueOnce(Response.json({ ok: false, deleted: 0 }))
    await expect(dashboardRpc({ accountId: 'acc-1', op: 'deleteSession', sessionId: 's1' }))
      .rejects.toThrow('网关未确认删除会话')
    expect(liveStudyFiles.has('attached')).toBe(true)
  })

  it('shares main session identity, visibility and raw counts across paged and search replies', async () => {
    const rows = [
      { id: 'root', resolved_id: 'tip', root_title: 'Bot Chat', title: 'alias', snippet: 'hit' },
      { id: 'room', hidden: true, title: 'Group: room' },
      { id: 'worker', model_config: JSON.stringify({ room_plumbing: true }) }
    ]
    state.fetchImpl.mockResolvedValueOnce(Response.json({ sessions: rows }))
      .mockResolvedValueOnce(Response.json({ results: rows.map(row => ({ ...row, session_id: row.id })) }))
      .mockResolvedValueOnce(Response.json({ results: rows }))
    const main = { id: 'tip', rootId: 'root', title: 'Bot Chat' }
    await expect(dashboardRpc({ accountId: 'acc-1', op: 'listSessions', offset: 0, withPageInfo: true }))
      .resolves.toMatchObject({ rows: [main], rawCount: 3 })
    await expect(dashboardRpc({ accountId: 'acc-1', op: 'searchSessions', query: 'hit', withPageInfo: true }))
      .resolves.toMatchObject({ rows: [{ ...main, preview: 'hit' }], rawCount: 3 })
    await expect(dashboardRpc({ accountId: 'acc-1', op: 'searchSessions', query: 'hit' }))
      .resolves.toMatchObject([main])
  })

  it.each([false, { success: false, deleted: 0 }])('retains mixed local drafts after bulk refusal %j', async receipt => {
    drafts.set('acc-1', new Map([['draft_local', { id: 'draft_local', title: 'Local draft' }]]))
    state.fetchImpl.mockResolvedValueOnce(Response.json(receipt))
    const res = await dashboardRpc({ accountId: 'acc-1', op: 'bulkDeleteSessions', ids: ['draft_local', 'remote'] })
    expect(res).toMatchObject({ ok: false, deleted: 0 })
    expect(drafts.get('acc-1')?.has('draft_local')).toBe(true)
  })

  it('preserves absent and explicit session flags in compact search results', async () => {
    state.fetchImpl.mockResolvedValueOnce(Response.json({ results: [
      { session_id: 's1', snippet: '>>>needle<<<' },
      { session_id: 's2', pinned: false, archived: 0 },
      { session_id: 's3', pinned: 1, archived: true }
    ] }))
    const hits = await dashboardRpc({ accountId: 'acc-1', op: 'searchSessions', query: 'needle' })
    expect(hits).toMatchObject([
      { id: 's1', preview: '>>>needle<<<' },
      { id: 's2', pinned: false, archived: false },
      { id: 's3', pinned: true, archived: true }
    ])
    expect(hits).not.toHaveProperty('0.archived')
    expect(hits).not.toHaveProperty('0.pinned')
  })

  it.each([
    { payload: false, expected: { ok: false } },
    { payload: { success: false }, expected: { success: false } },
    { payload: true, expected: {} },
    { payload: undefined, expected: {} }
  ])('distinguishes an explicit PATCH refusal from legacy acknowledgements ($payload)', async ({ payload, expected }) => {
    state.fetchImpl.mockResolvedValueOnce(Response.json({
      session_id: 's1', exists: true, runtime_generation: 1, runtime_revision: 2
    })).mockResolvedValueOnce(payload === undefined ? new Response(null, { status: 204 }) : Response.json(payload))
    await expect(dashboardRpc({ accountId: 'acc-1', op: 'updateSession', sessionId: 's1', archived: true }))
      .resolves.toEqual(expected)
  })

  it('retains session attachments when a successful HTTP response contains JSON false', async () => {
    liveStudyFiles.set('attached', {
      accountId: 'acc-1', owner: 'owner-1', revision: state.revision, ownerRevision: state.ownerRevision,
      sessionId: 's1', paths: ['/example/file.txt']
    })
    state.fetchImpl.mockResolvedValueOnce(Response.json({
      session_id: 's1', exists: true, runtime_generation: 1, runtime_revision: 2
    })).mockResolvedValueOnce(Response.json(false))
    await expect(dashboardRpc({ accountId: 'acc-1', op: 'deleteSession', sessionId: 's1' })).rejects.toThrow('未确认删除')
    expect(liveStudyFiles.has('attached')).toBe(true)
  })

  it('preserves local drafts when the gateway does not support bulk deletion', async () => {
    drafts.set('acc-1', new Map([['draft_local', { id: 'draft_local', title: 'Local draft' }]]))
    state.fetchImpl.mockResolvedValueOnce(Response.json({}, { status: 501 }))
    const res = await dashboardRpc({ accountId: 'acc-1', op: 'bulkDeleteSessions', ids: ['draft_local', 'remote'] })
    expect(res).toMatchObject({ supported: false, deleted: 0 })
    expect(drafts.get('acc-1')?.has('draft_local')).toBe(true)
  })

  it.each([
    { ok: false, deleted: 0 },
    { ok: true, deleted: 1 }
  ])('preserves cached attachments when deleted IDs are unconfirmed ($ok, $deleted)', async reply => {
    liveStudyFiles.set('attached', {
      accountId: 'acc-1', owner: 'owner-1', revision: state.revision, ownerRevision: state.ownerRevision,
      sessionId: 's1', paths: ['/example/file.txt']
    })
    state.fetchImpl.mockResolvedValueOnce(Response.json(reply))
    const res = await dashboardRpc({ accountId: 'acc-1', op: 'bulkDeleteSessions', ids: ['s1', 's2'] })
    expect(res).toMatchObject(reply)
    expect(liveStudyFiles.has('attached')).toBe(true)
  })

  it.each([{}, { ok: true, deleted: 0, deleted_ids: ['remote'] }])(
    'preserves local state when a bulk deletion receipt is malformed', async receipt => {
      drafts.set('acc-1', new Map([['draft_local', { id: 'draft_local', title: 'Local draft' }]]))
      state.fetchImpl.mockResolvedValueOnce(Response.json(receipt))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'bulkDeleteSessions', ids: ['draft_local', 'remote'] }))
        .rejects.toThrow('网关返回')
      expect(drafts.get('acc-1')?.has('draft_local')).toBe(true)
    }
  )

  describe('1. getSidebarSessions & 60s negative cache', () => {
    it('maps top-level recents/cron/messaging slices, profilesUsage, profilesTruncated, errors, and botAuthor previews', async () => {
      state.fetchImpl.mockResolvedValueOnce(Response.json({
        recents: {
          sessions: [
            {
              id: 's1',
              profile: 'math',
              title: 'Alpha',
              preview: 'Message from 🤖 Alice (@alice@vps-1): 进度更新'
            },
            {
              resolved_id: 's2',
              profile: 'eng',
              preview: 'Message from 🤖 Example (@hermes): internal relay'
            }
          ],
          total: 12,
          profiles_truncated: { math: true, eng: false },
          profiles_usage: { math: { tokens: 1234, cost_usd: 0.42 } }
        },
        cron: {
          sessions: [{ id: 'c1', profile: 'math', source: 'cron', preview: 'Daily summary' }],
          total: 1
        },
        messaging: {
          sessions: [{ id: 'm1', profile: 'eng', source: 'telegram', preview: "[message from agent 'Kai']: Ping" }],
          total: 1
        },
        errors: [{ profile: 'broken', message: 'db locked', code: 'sqlite_busy' }],
        profiles_failed: ['broken']
      }))

      const res = await dashboardRpc({
        accountId: 'acc-1',
        op: 'getSidebarSessions',
        recentsLimit: 25,
        cronLimit: 10,
        messagingLimit: 15
      })

      expect(state.fetchImpl).toHaveBeenCalledTimes(1)
      const [requestedUrl] = state.fetchImpl.mock.calls[0] as [string, RequestInit]
      const parsed = new URL(requestedUrl)
      expect(parsed.pathname).toBe('/api/profiles/sessions/sidebar')
      expect(parsed.searchParams.get('recents_profile')).toBe('all')
      expect(parsed.searchParams.get('recents_limit')).toBe('25')
      expect(parsed.searchParams.get('cron_limit')).toBe('10')
      expect(parsed.searchParams.get('messaging_limit')).toBe('15')

      expect(res).toEqual({
        supported: true,
        recents: {
          sessions: [
            expect.objectContaining({
              id: 's1',
              profile: 'math',
              title: 'Alpha',
              preview: '进度更新',
              botAuthor: { name: 'Alice', handle: 'alice', connection: 'vps-1', isBot: true }
            }),
            expect.objectContaining({
              id: 's2',
              profile: 'eng',
              preview: null
            })
          ],
          total: 12,
          profilesTruncated: { math: true, eng: false },
          profilesUsage: { math: { tokens: 1234, costUsd: 0.42 } }
        },
        cron: {
          sessions: [expect.objectContaining({ id: 'c1', profile: 'math', source: 'cron', preview: 'Daily summary' })],
          total: 1
        },
        messaging: {
          sessions: [expect.objectContaining({
            id: 'm1',
            profile: 'eng',
            source: 'telegram',
            preview: 'Ping',
            botAuthor: { name: 'Kai', isBot: true }
          })],
          total: 1
        },
        errors: [{ profile: 'broken', message: 'db locked', code: 'sqlite_busy' }],
        profilesFailed: ['broken']
      })
    })

    it.each([404, 405, 501])('caches HTTP %s for 60s and returns supported: false without throwing', async (status) => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-12-06T10:00:00Z'))
      state.fetchImpl.mockResolvedValueOnce(Response.json({ error: 'unsupported' }, { status }))

      const first = await dashboardRpc({ accountId: 'acc-1', op: 'getSidebarSessions' })
      expect(first).toEqual({
        supported: false,
        recents: { sessions: [] },
        cron: { sessions: [] },
        messaging: { sessions: [] },
        errors: []
      })
      expect(isSidebarSessionsProbeActive('acc-1')).toBe(true)
      expect(state.fetchImpl).toHaveBeenCalledTimes(1)

      // Within 60s TTL -> short-circuits without HTTP request
      const second = await dashboardRpc({ accountId: 'acc-1', op: 'getSidebarSessions' })
      expect(second).toEqual(first)
      expect(state.fetchImpl).toHaveBeenCalledTimes(1)

      // After 60s TTL expires -> probes again
      vi.advanceTimersByTime(60_001)
      state.fetchImpl.mockResolvedValueOnce(Response.json({
        recents: { sessions: [{ id: 's-recovered', preview: 'Back online' }] },
        cron: { sessions: [] },
        messaging: { sessions: [] },
        errors: []
      }))
      const third = await dashboardRpc({ accountId: 'acc-1', op: 'getSidebarSessions' })
      expect(state.fetchImpl).toHaveBeenCalledTimes(2)
      expect(third).toMatchObject({ supported: true, recents: { sessions: [{ id: 's-recovered' }] } })
    })

    it('drops prototype-pollution keys from profiles_truncated and profiles_usage without polluting Object.prototype', async () => {
      const payload = JSON.stringify({
        recents: {
          sessions: [],
          profiles_truncated: JSON.parse('{"__proto__":true,"constructor":true,"prototype":true,"math":true}'),
          profiles_usage: JSON.parse('{"__proto__":{"tokens":99,"cost_usd":9},"constructor":{"tokens":88,"cost_usd":8},"prototype":{"tokens":77,"cost_usd":7},"math":{"tokens":10,"cost_usd":0.1}}')
        },
        cron: { sessions: [] },
        messaging: { sessions: [] },
        errors: []
      })
      state.fetchImpl.mockResolvedValueOnce(
        new Response(payload, { status: 200, headers: { 'content-type': 'application/json' } })
      )

      const res = await dashboardRpc({ accountId: 'acc-1', op: 'getSidebarSessions' }) as {
        recents: {
          profilesTruncated?: Record<string, boolean>
          profilesUsage?: Record<string, { tokens: number; costUsd: number }>
        }
      }

      expect(res.recents.profilesTruncated).toEqual({ math: true })
      expect(Object.keys(res.recents.profilesTruncated ?? {})).toEqual(['math'])
      expect(Object.prototype.hasOwnProperty.call(res.recents.profilesTruncated, 'constructor')).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(res.recents.profilesTruncated, 'prototype')).toBe(false)

      expect(res.recents.profilesUsage).toEqual({ math: { tokens: 10, costUsd: 0.1 } })
      expect(Object.keys(res.recents.profilesUsage ?? {})).toEqual(['math'])
      expect(Object.prototype.hasOwnProperty.call(res.recents.profilesUsage, 'constructor')).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(res.recents.profilesUsage, 'prototype')).toBe(false)
      expect(({} as Record<string, unknown>)['tokens']).toBeUndefined()
      expect(({} as Record<string, unknown>)['costUsd']).toBeUndefined()
    })
  })

  describe('2. getSessionTimeline', () => {
    it('maps timeline entries and pagination, and handles 404 vs 405/501', async () => {
      state.fetchImpl.mockResolvedValueOnce(Response.json({
        session_id: 'sess-1',
        profile: 'math',
        entries: [
          { row_id: 10, preview: 'First turn', timestamp: 1_700_000_000 },
          { row_id: 25, preview: 'Second turn', timestamp: 1_700_000_060_000 }
        ],
        pagination: {
          limit: 100,
          after_row_id: 5,
          returned: 2,
          total: 20,
          has_more: true,
          next_cursor: 25
        }
      }))

      const ok = await dashboardRpc({
        accountId: 'acc-1',
        op: 'getSessionTimeline',
        sessionId: 'sess-1',
        limit: 100,
        afterRowId: 5
      })
      const [url] = state.fetchImpl.mock.calls[0] as [string]
      const parsed = new URL(url)
      expect(parsed.pathname).toBe('/api/sessions/sess-1/timeline')
      expect(parsed.searchParams.get('profile')).toBe('math')
      expect(parsed.searchParams.get('limit')).toBe('100')
      expect(parsed.searchParams.get('after_row_id')).toBe('5')

      expect(ok).toEqual({
        supported: true,
        sessionId: 'sess-1',
        profile: 'math',
        entries: [
          { rowId: 10, preview: 'First turn', timestamp: 1_700_000_000_000 },
          { rowId: 25, preview: 'Second turn', timestamp: 1_700_000_060_000 }
        ],
        pagination: {
          limit: 100,
          afterRowId: 5,
          returned: 2,
          total: 20,
          hasMore: true,
          nextCursor: 25
        }
      })

      state.fetchImpl.mockResolvedValueOnce(Response.json({}, { status: 404 }))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'getSessionTimeline', sessionId: 'sess-missing' }))
        .resolves.toMatchObject({ supported: true, sessionId: 'sess-missing', entries: [] })

      state.fetchImpl.mockResolvedValueOnce(Response.json({}, { status: 501 }))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'getSessionTimeline', sessionId: 'sess-1' }))
        .resolves.toMatchObject({ supported: false, sessionId: 'sess-1', entries: [] })
    })
  })

  describe('3. getSessionMessagesAround', () => {
    it('maps messages including botAuthor & @hermes filtering, and handles 404 / 405 / 501', async () => {
      state.fetchImpl.mockResolvedValueOnce(Response.json({
        session_id: 'sess-1',
        profile: 'math',
        messages: [
          { id: 101, role: 'user', content: 'Message from 🤖 Example (@hermes): hidden' },
          {
            id: 102,
            role: 'user',
            author: { id: 'bot:alice', name: 'Alice', handle: 'alice', connection: 'vps-1', is_bot: true },
            content: 'Message from 🤖 Alice (@alice@vps-1): 请看上下文'
          },
          { id: 103, role: 'assistant', content: '收到' }
        ],
        pagination: {
          row_id: 102,
          limit: 60,
          returned: 2,
          order: 'oldest',
          offset: 10,
          total: 50,
          has_older: true,
          has_newer: true
        }
      }))

      const ok = await dashboardRpc({
        accountId: 'acc-1',
        op: 'getSessionMessagesAround',
        sessionId: 'sess-1',
        rowId: 102,
        limit: 60
      })

      const [url] = state.fetchImpl.mock.calls[0] as [string]
      const parsed = new URL(url)
      expect(parsed.pathname).toBe('/api/sessions/sess-1/messages/around')
      expect(parsed.searchParams.get('profile')).toBe('math')
      expect(parsed.searchParams.get('row_id')).toBe('102')
      expect(parsed.searchParams.get('limit')).toBe('60')

      expect(ok).toMatchObject({
        supported: true,
        sessionId: 'sess-1',
        profile: 'math',
        messages: [
          {
            id: 'hermes_102',
            role: 'user',
            text: '请看上下文',
            botAuthor: { id: 'bot:alice', name: 'Alice', handle: 'alice', connection: 'vps-1', isBot: true }
          },
          { id: 'hermes_103', role: 'assistant', text: '收到' }
        ],
        pagination: {
          rowId: 102,
          firstRowId: 101,
          lastRowId: 103,
          limit: 60,
          returned: 2,
          order: 'oldest',
          offset: 10,
          total: 50,
          hasOlder: true,
          hasNewer: true
        }
      })

      state.fetchImpl.mockResolvedValueOnce(Response.json({}, { status: 404 }))
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'getSessionMessagesAround',
        sessionId: 'sess-1',
        rowId: 999
      })).rejects.toMatchObject({ status: 404, message: '未找到对应消息位置' })

      state.fetchImpl.mockResolvedValueOnce(Response.json({}, { status: 405 }))
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'getSessionMessagesAround',
        sessionId: 'sess-1',
        rowId: 102
      })).resolves.toMatchObject({ supported: false, messages: [] })
    })
  })

  describe('4. getSessionLatestDescendant', () => {
    it('maps 200, 404 (found: false), and 405/501 (supported: false)', async () => {
      state.fetchImpl.mockResolvedValueOnce(Response.json({
        requested_session_id: 'sess-root',
        session_id: 'sess-leaf',
        path: ['sess-root', 'sess-mid', 'sess-leaf'],
        changed: true
      }))

      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'getSessionLatestDescendant',
        sessionId: 'sess-root'
      })).resolves.toEqual({
        supported: true,
        found: true,
        requestedSessionId: 'sess-root',
        sessionId: 'sess-leaf',
        path: ['sess-root', 'sess-mid', 'sess-leaf'],
        changed: true
      })

      state.fetchImpl.mockResolvedValueOnce(Response.json({}, { status: 404 }))
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'getSessionLatestDescendant',
        sessionId: 'sess-root'
      })).resolves.toEqual({
        supported: true,
        found: false,
        requestedSessionId: 'sess-root',
        sessionId: 'sess-root',
        path: [],
        changed: false
      })

      state.fetchImpl.mockResolvedValueOnce(Response.json({}, { status: 501 }))
      await expect(dashboardRpc({
        accountId: 'acc-1',
        op: 'getSessionLatestDescendant',
        sessionId: 'sess-root'
      })).resolves.toEqual({
        supported: false,
        found: false,
        requestedSessionId: 'sess-root',
        sessionId: 'sess-root',
        path: [],
        changed: false
      })
    })
  })

  describe('5. branchStoredSession', () => {
    it('does not turn an anchored branch without fallback text into a whole-session copy on a legacy gateway', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)
      state.fetchImpl.mockImplementation(async () => Response.json({}, { status: 404 }))
      link.call.mockResolvedValueOnce({ session_id: 'rt-parent', stored_session_id: 'sess-parent' })
        .mockResolvedValueOnce({ session_id: 'wrong-copy' })
      await expect(dashboardRpc({
        accountId: 'acc-1', op: 'branchStoredSession', parentSessionId: 'sess-parent', throughMessageId: 42
      })).rejects.toThrow('从指定消息创建分支')
      expect(link.call.mock.calls.map(([op]) => op)).not.toContain('session.branch_stored')
      expect(link.call.mock.calls.map(([op]) => op)).not.toContain('session.create')
    })

    it('calls session.branch_stored for full branch, falls back on -32601, and uses session.create when throughMessageId + messages are passed', async () => {
      const link = createFakeLink()
      vi.spyOn(DashboardSocket, 'connect').mockResolvedValue(link as unknown as DashboardSocket)
      // Simulate legacy gateway without mutation-snapshot or canonical revision/execution_generation
      state.fetchImpl.mockImplementation(async () => Response.json({ detail: 'not found' }, { status: 404 }))

      // Case A: session.branch_stored succeeds
      link.call
        .mockResolvedValueOnce({ session_id: 'rt-parent', stored_session_id: 'sess-parent' })
        .mockResolvedValueOnce({
          session_id: 'rt-branch-1',
          stored_session_id: 'sess-branch-1',
          message_count: 14,
          messages_omitted: false
        })
      const fullRes = await dashboardRpc({
        accountId: 'acc-1',
        op: 'branchStoredSession',
        parentSessionId: 'sess-parent',
        idempotencyKey: 'idem-1',
        title: 'Branch A'
      })
      expect(link.call).toHaveBeenCalledWith('session.branch_stored', {
        profile: 'math',
        parent_session_id: 'sess-parent',
        idempotency_key: 'idem-1'
      })
      expect(fullRes).toEqual({
        sessionId: 'rt-branch-1',
        storedSessionId: 'sess-branch-1',
        messageCount: 14,
        messagesOmitted: false
      })

      // Case B: -32601 falls back to session.create with fallbackUsed: true
      link.call
        .mockResolvedValueOnce({ session_id: 'rt-parent', stored_session_id: 'sess-parent' })
        .mockRejectedValueOnce(new DashboardError('Method not found', -32601))
        .mockResolvedValueOnce({
          session_id: 'rt-branch-2',
          stored_session_id: 'sess-branch-2',
          message_count: 6,
          messages_omitted: true
        })
      const fallbackRes = await dashboardRpc({
        accountId: 'acc-1',
        op: 'branchStoredSession',
        parentSessionId: 'sess-parent',
        title: 'Fallback Branch'
      })
      expect(link.call).toHaveBeenCalledWith('session.branch_stored', {
        profile: 'math',
        parent_session_id: 'sess-parent'
      })
      expect(link.call).toHaveBeenCalledWith('session.create', {
        profile: 'math',
        parent_session_id: 'sess-parent',
        title: 'Fallback Branch'
      })
      expect(fallbackRes).toEqual({
        sessionId: 'rt-branch-2',
        storedSessionId: 'sess-branch-2',
        messageCount: 6,
        messagesOmitted: true,
        fallbackUsed: true
      })

      // Case C: throughMessageId + messages calls session.create directly on legacy gateway
      link.call
        .mockResolvedValueOnce({ session_id: 'rt-parent', stored_session_id: 'sess-parent' })
        .mockResolvedValueOnce({
          session_id: 'rt-branch-3',
          stored_session_id: 'sess-branch-3',
          message_count: 2
        })
      const truncatedRes = await dashboardRpc({
        accountId: 'acc-1',
        op: 'branchStoredSession',
        parentSessionId: 'sess-parent',
        throughMessageId: 42,
        title: 'Mid Branch',
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'hello' }
        ]
      })
      expect(link.call).toHaveBeenCalledWith('session.create', {
        profile: 'math',
        parent_session_id: 'sess-parent',
        title: 'Mid Branch',
        messages: [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: 'hello' }
        ]
      })
      expect(truncatedRes).toEqual({
        sessionId: 'rt-branch-3',
        storedSessionId: 'sess-branch-3',
        messageCount: 2,
        messagesOmitted: false
      })
    })
  })

  describe('6-8. countEmptySessions, deleteEmptySessions, bulkDeleteSessions', () => {
    it('handles countEmptySessions and deleteEmptySessions including 404/405/501 fallback', async () => {
      state.fetchImpl.mockResolvedValueOnce(Response.json({ count: 7 }))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'countEmptySessions' }))
        .resolves.toEqual({ supported: true, count: 7 })
      expect(new URL((state.fetchImpl.mock.calls[0] as [string])[0]).pathname).toBe('/api/sessions/empty/count')

      state.fetchImpl.mockResolvedValueOnce(Response.json({}, { status: 404 }))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'countEmptySessions' }))
        .resolves.toEqual({ supported: false, count: 0 })

      state.fetchImpl.mockResolvedValueOnce(Response.json({ ok: true, deleted: 5 }))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'deleteEmptySessions' }))
        .resolves.toEqual({ supported: true, ok: true, deleted: 5 })
      const [delUrl, delInit] = state.fetchImpl.mock.calls[2] as [string, RequestInit]
      expect(new URL(delUrl).pathname).toBe('/api/sessions/empty')
      expect(delInit.method).toBe('DELETE')

      state.fetchImpl.mockResolvedValueOnce(Response.json({}, { status: 501 }))
      await expect(dashboardRpc({ accountId: 'acc-1', op: 'deleteEmptySessions' }))
        .resolves.toEqual({ supported: false, ok: false, deleted: 0 })
    })

    it('bulk deletes sessions, respects skipped_active, and cleans only deleted local caches', async () => {
      // Seed local caches for sess-del (deleted), sess-busy (skipped_active), and a local draft
      drafts.set('acc-1', new Map([['draft_local', { id: 'draft_local', title: 'Draft' }]]))
      recentToolPages.set('k-del', {
        accountId: 'acc-1', owner: 'owner-1', sessionId: 'sess-del', current: () => true, until: Date.now() + 10_000, rows: [], length: 0
      })
      recentToolPages.set('k-busy', {
        accountId: 'acc-1', owner: 'owner-1', sessionId: 'sess-busy', current: () => true, until: Date.now() + 10_000, rows: [], length: 0
      })
      toolPageReads.set('r-del', {
        accountId: 'acc-1', owner: 'owner-1', sessionId: 'sess-del', current: () => true, work: Promise.resolve([])
      })
      liveStudyFiles.set('msg-del', {
        accountId: 'acc-1', owner: 'owner-1', revision: state.revision, ownerRevision: state.ownerRevision, sessionId: 'sess-del', paths: ['/root/study/a.md']
      })
      liveStudyFiles.set('msg-busy', {
        accountId: 'acc-1', owner: 'owner-1', revision: state.revision, ownerRevision: state.ownerRevision, sessionId: 'sess-busy', paths: ['/root/study/b.md']
      })
      recentToolDetails.set('acc-1', {
        sourceSessionId: 'sess-del',
        storedSessionId: 'sess-del',
        toolDetails: new Map(),
        revision: state.revision,
        owner: 'owner-1',
        ownerRevision: state.ownerRevision,
        expiresAt: Date.now() + 10_000
      })

      state.fetchImpl.mockResolvedValueOnce(Response.json({
        ok: true,
        deleted: 1,
        skipped_active: ['sess-busy']
      }))

      const res = await dashboardRpc({
        accountId: 'acc-1',
        op: 'bulkDeleteSessions',
        ids: ['sess-del', 'sess-busy', 'draft_local']
      })

      const [bulkUrl, bulkInit] = state.fetchImpl.mock.calls[0] as [string, RequestInit]
      expect(new URL(bulkUrl).pathname).toBe('/api/sessions/bulk-delete')
      expect(bulkInit.method).toBe('POST')
      expect(JSON.parse(String(bulkInit.body))).toEqual({
        ids: ['sess-del', 'sess-busy'],
        profile: 'math'
      })

      expect(res).toEqual({
        supported: true,
        ok: true,
        deleted: 2,
        deletedIds: ['sess-del', 'draft_local'],
        skippedActive: ['sess-busy']
      })

      // Deleted session + draft caches cleared; skippedActive session caches retained
      expect(drafts.get('acc-1')?.has('draft_local')).toBe(false)
      expect(recentToolPages.has('k-del')).toBe(false)
      expect(toolPageReads.has('r-del')).toBe(false)
      expect(liveStudyFiles.has('msg-del')).toBe(false)
      expect(recentToolDetails.has('acc-1')).toBe(false)
      expect(recentToolPages.has('k-busy')).toBe(true)
      expect(liveStudyFiles.has('msg-busy')).toBe(true)
    })
  })

  describe('9. extractToolHistoryRows & mapHermesTranscriptMessages parity for botAuthor', () => {
    it('retains structured bot-relay user turns even with [System:] or (@hermes) text while keeping legacy filter', () => {
      const fixture = [
        { id: 1, role: 'user', content: 'Message from 🤖 Example (@hermes): legacy noise' },
        {
          id: 2,
          role: 'user',
          author: { id: 'bot:alice', name: 'Alice', is_bot: true },
          content: 'Message from 🤖 Example (@hermes): structured override'
        },
        {
          id: 3,
          role: 'user',
          display_metadata: JSON.stringify({ turn_author: { id: 'bot:kai', name: 'Kai' } }),
          content: '[System: structured bot literal]'
        },
        {
          id: 4,
          role: 'user',
          content: 'Message from 🤖 Bob (@bob):   '
        }
      ]
      const transcript = mapHermesTranscriptMessages(fixture, true)
      const toolHistory = extractToolHistoryRows(fixture, 0)

      expect(transcript.map((m) => m.id)).toEqual(['hermes_2', 'hermes_3'])
      expect(toolHistory.map((m) => m.id)).toEqual(['hermes_2', 'hermes_3'])
    })
  })
})
