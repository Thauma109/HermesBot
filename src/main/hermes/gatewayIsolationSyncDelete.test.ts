import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer, type WebSocket } from 'ws'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { HERMES_CHANNELS, type HermesAuthStatus, type HermesMainEvent, type HermesProfileView } from '@shared/ipc'

const mock = vi.hoisted(() => ({
  path: '',
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  contents: {
    isDestroyed: () => false,
    send: vi.fn(),
    mainFrame: {}
  },
  clearProxyCalls: [] as string[]
}))

vi.mock('electron', () => ({
  app: { getPath: () => mock.path },
  BrowserWindow: {
    getAllWindows: () => [{ isDestroyed: () => false, webContents: mock.contents }]
  },
  ipcMain: {
    handle: (name: string, fn: (...args: unknown[]) => Promise<unknown>) => mock.handlers.set(name, fn),
    on: vi.fn()
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (text: string) => Buffer.from(`enc:${text}`, 'utf8'),
    decryptString: (buf: Buffer) => {
      const s = buf.toString('utf8')
      return s.startsWith('enc:') ? s.slice(4) : s
    },
    encryptStringAsync: async (text: string) => Buffer.from(`enc:${text}`, 'utf8'),
    decryptStringAsync: async (buf: Buffer) => {
      const s = buf.toString('utf8')
      return s.startsWith('enc:') ? s.slice(4) : s
    }
  }
}))

vi.mock('../accountProxy', () => ({
  loadAccountProxyUrl: async () => undefined,
  clearProxyConfig: async (accountId: string) => {
    mock.clearProxyCalls.push(accountId)
  },
  getAccountProxyPresence: async (ids: string[]) => new Map(ids.map(id => [id, false]))
}))

import { extractDashboardUser, normalizeDashboardUserKey } from './hermesDashboard'
import {
  clearHermesAccount,
  deleteDashboardGateway,
  getDashboardCredential,
  getHermesAccountMetadata,
  getHermesAccountRevision,
  listHermesAccountRecords,
  saveHermesAccount,
  updateHermesAccountModel
} from './hermesStore'
import {
  accessCache,
  clearDashboardState,
  expiredAuthOwners,
  healthReads,
  sidebarSessionsProbes
} from './hermesDashboardCore'
import { restoredClarifyBindings } from './hermesDashboardApprovals'
import { finishDashboardVoiceStream, startDashboardVoiceStream } from './hermesDashboardWorkspace'
import { listHermesSessions, sendHermesMessage } from './hermesClient'
import { registerHermesIpc } from './hermesIpc'

const ipcEvent = { sender: mock.contents, senderFrame: mock.contents.mainFrame }
const call = (name: string, input?: unknown, client: unknown = ipcEvent) => mock.handlers.get(name)!(client, input)

let server: Server
let wss: WebSocketServer
let voiceWss: WebSocketServer
let baseUrl = ''
let tokenSeq = 0
let ticketSeq = 0
const activeTokens = new Map<string, { username: string; mePayload: Record<string, unknown> }>()
const activeCodes = new Map<string, string>()
const openTickets = new Map<string, string>()
let holdApiSessions: (() => void) | undefined
let apiSessionsEntered: (() => void) | undefined
const openVoiceSockets = new Set<WebSocket>()
const openRpcSockets = new Set<WebSocket>()

const userProfiles: Record<string, Array<{ name: string; display_name: string }>> = {
  alice: [
    { name: 'default', display_name: 'Alice Default' },
    { name: 'math', display_name: 'Alice Math' }
  ],
  bob: [
    { name: 'default', display_name: 'Bob Default' },
    { name: 'ops', display_name: 'Bob Ops' }
  ]
}

const userMePayloads: Record<string, Record<string, unknown>> = {
  alice: { username: 'alice' },
  bob: { user: { sub: 'bob' } }
}

beforeAll(async () => {
  mock.path = await mkdtemp(join(tmpdir(), 'hermes-gw-iso-'))
  registerHermesIpc()

  server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    let body: Record<string, unknown> = {}
    try { body = raw ? JSON.parse(raw) as Record<string, unknown> : {} } catch { body = {} }
    const json = (data: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }

    if (url.pathname === '/api/auth/providers') {
      return json({ providers: [{ name: 'basic', supports_password: true }] })
    }
    if (url.pathname === '/auth/native/authorize') {
      const state = url.searchParams.get('state') || ''
      res.writeHead(302, { location: '/login', 'set-cookie': `hermes_session_pkce=${state}; HttpOnly` })
      return res.end()
    }
    if (url.pathname === '/auth/password-login') {
      const state = String(req.headers.cookie || '').replace(/^hermes_session_pkce=/, '')
      const username = String(body.username || '').trim().toLowerCase()
      if (!state || !['alice', 'bob'].includes(username) || body.password !== 'secret-pw') {
        return json({ detail: 'invalid credentials' }, 401)
      }
      const code = `code-${++tokenSeq}`
      activeCodes.set(code, username)
      return json({ ok: true, next: `http://127.0.0.1/hermes-bot-dashboard-login?state=${state}&code=${code}` })
    }
    if (url.pathname === '/auth/native/token') {
      const username = activeCodes.get(String(body.code || ''))
      if (!username) return json({}, 401)
      activeCodes.delete(String(body.code || ''))
      const accessToken = `access-${username}-${++tokenSeq}`
      const refreshToken = `refresh-${username}-${tokenSeq}`
      activeTokens.set(accessToken, { username, mePayload: userMePayloads[username]! })
      return json({
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_at: Math.floor(Date.now() / 1000) + 3600
      })
    }
    if (url.pathname === '/auth/native/refresh') {
      const rt = String(body.refresh_token || '')
      const username = rt.includes('-bob-') ? 'bob' : 'alice'
      const accessToken = `access-${username}-${++tokenSeq}`
      activeTokens.set(accessToken, { username, mePayload: userMePayloads[username]! })
      return json({
        access_token: accessToken,
        refresh_token: `refresh-${username}-${tokenSeq}`,
        expires_at: Math.floor(Date.now() / 1000) + 3600
      })
    }

    if (url.pathname === '/api/sessions') {
      apiSessionsEntered?.()
      if (holdApiSessions) {
        await new Promise<void>(resolve => { holdApiSessions = resolve })
      }
      return json({ data: [{ id: 'stale-api-sess', title: 'Stale' }] })
    }
    const authHeader = req.headers.authorization || ''
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : ''
    const session = activeTokens.get(bearer)
    if (!session) return json({ detail: 'unauthorized' }, 401)

    if (url.pathname === '/api/auth/me') {
      return json(session.mePayload)
    }
    if (url.pathname === '/api/auth/ws-ticket') {
      const ticket = `t-${++ticketSeq}`
      openTickets.set(ticket, session.username)
      return json({ ticket })
    }
    return json({}, 404)
  })

  wss = new WebSocketServer({ noServer: true })
  voiceWss = new WebSocketServer({ noServer: true })

  server.on('upgrade', (req, sock, head) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/api/ws') {
      const ticket = url.searchParams.get('ticket') || ''
      const username = openTickets.get(ticket)
      if (!username) {
        sock.destroy()
        return
      }
      openTickets.delete(ticket)
      wss.handleUpgrade(req, sock, head, ws => wss.emit('connection', ws, username))
      return
    }
    if (url.pathname === '/api/audio/transcribe-stream') {
      const auth = req.headers.authorization || ''
      const bearer = auth.startsWith('Bearer ') ? auth.slice(7) : ''
      if (!activeTokens.has(bearer)) {
        sock.destroy()
        return
      }
      voiceWss.handleUpgrade(req, sock, head, ws => voiceWss.emit('connection', ws))
      return
    }
    sock.destroy()
  })

  wss.on('connection', (ws: WebSocket, username: string) => {
    openRpcSockets.add(ws)
    ws.on('close', () => openRpcSockets.delete(ws))
    ws.on('message', raw => {
      const frame = JSON.parse(String(raw)) as { id?: string; method?: string }
      const reply = (result: object) => ws.send(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }))
      if (frame.method === 'profiles.list') {
        return reply({ profiles: userProfiles[username] ?? [{ name: 'default', display_name: 'Default' }] })
      }
      if (frame.method === 'session.list') {
        return reply({ sessions: [] })
      }
      if (frame.method === 'session.active_list') {
        return reply({ sessions: [{ id: 'sess-1', session_key: 'sess-1', status: 'working' }] })
      }
      return reply({})
    })
  })

  voiceWss.on('connection', (ws: WebSocket) => {
    openVoiceSockets.add(ws)
    ws.on('close', () => openVoiceSockets.delete(ws))
    ws.send(JSON.stringify({ type: 'ready', provider: 'test-stt' }))
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Failed to bind test server')
  baseUrl = `http://127.0.0.1:${address.port}`
})

afterAll(async () => {
  clearDashboardState('*')
  for (const ws of [...openRpcSockets, ...openVoiceSockets]) ws.terminate()
  wss.close()
  voiceWss.close()
  await new Promise<void>(resolve => server.close(() => resolve()))
  await rm(mock.path, { recursive: true, force: true })
})

beforeEach(async () => {
  clearDashboardState('*')
  await clearHermesAccount('*')
  mock.contents.send.mockClear()
  mock.clearProxyCalls.length = 0
})

describe('Gateway isolation, user switch, sync, and full delete', () => {
  it('extractDashboardUser checks canonical fields in priority order and falls back to username', () => {
    expect(extractDashboardUser({ username: '  Alice ', user_id: 'u1' }, 'fallback')).toBe('Alice')
    expect(extractDashboardUser({ user_id: 'u1', sub: 's1' }, 'fallback')).toBe('u1')
    expect(extractDashboardUser({ sub: 's1', id: 42 }, 'fallback')).toBe('s1')
    expect(extractDashboardUser({ id: 42, email: 'a@b.c' }, 'fallback')).toBe('42')
    expect(extractDashboardUser({ email: 'a@b.c' }, 'fallback')).toBe('a@b.c')
    expect(extractDashboardUser({ user: { sub: 'nested-bob' } }, 'fallback')).toBe('nested-bob')
    expect(extractDashboardUser({ provider: 'basic' }, '  tao  ')).toBe('tao')
    expect(normalizeDashboardUserKey('  Alice  ')).toBe('alice')
  })

  it('distinguishes an expired gateway login from a disconnect for all saved profiles', async () => {
    const request = { accountId: 'gw-alice', baseUrl, dashboardLogin: { username: 'alice', password: 'secret-pw' } }
    const login = await call(HERMES_CHANNELS.configure, request) as HermesAuthStatus
    await call(HERMES_CHANNELS.syncProfiles, request.accountId)
    const owner = login.dashboardGroup!
    const list = async () => (await call(HERMES_CHANNELS.listAccounts) as HermesAuthStatus[])
      .map(row => [row.signedIn, Boolean(row.authExpired)])
    expiredAuthOwners.set(owner, { revision: getHermesAccountRevision(owner), message: 'expired' })
    expect(await list()).toEqual([[true, true], [true, true]])
    await call(HERMES_CHANNELS.configure, request)
    expect(await list()).toEqual([[true, false], [true, false]])
    await call(HERMES_CHANNELS.disconnectGateway, request.accountId)
    expect(await list()).toEqual([[false, false], [false, false]])
    expect(await call(HERMES_CHANNELS.authStatus, request.accountId)).toMatchObject({ signedIn: false })
    expect(expiredAuthOwners.has(owner)).toBe(false)
  })

  it('deletes an entire Dashboard gateway group (owner + all profile rows + caches) and allows re-adding same baseUrl', async () => {
    const loginRes = await call(HERMES_CHANNELS.configure, {
      accountId: 'gw-alice',
      baseUrl,
      dashboardLogin: { username: 'alice', password: 'secret-pw' }
    }) as HermesAuthStatus

    expect(loginRes).toMatchObject({
      accountId: 'gw-alice',
      signedIn: true,
      authMode: 'dashboard',
      baseUrl,
      dashboardProfile: 'default',
      dashboardUser: 'alice'
    })
    // Immediately created :auth:<uuid> owner on first login (no 3-state drift)
    expect(loginRes.dashboardGroup).toMatch(/^:auth:/)
    const owner = loginRes.dashboardGroup!

    const profiles = await call(HERMES_CHANNELS.syncProfiles, 'gw-alice') as HermesProfileView[]
    expect(profiles.map(p => p.profile)).toEqual(['default', 'math'])
    const mathId = profiles.find(p => p.profile === 'math')!.accountId

    // Seed owner-level and clarify caches
    expiredAuthOwners.set(owner, { revision: getHermesAccountRevision(owner), message: 'stale' })
    healthReads.set(owner, { base: baseUrl, revision: getHermesAccountRevision(owner), until: Infinity, work: Promise.resolve({}) })
    sidebarSessionsProbes.set(owner, { revision: getHermesAccountRevision(owner), retryAfter: Date.now() + 60_000 })
    restoredClarifyBindings.set('key-1', {
      accountId: mathId,
      owner,
      clarifyId: 'c-1',
      sessionId: 's-1',
      revision: getHermesAccountRevision(mathId),
      ownerRevision: getHermesAccountRevision(owner),
      expiresAt: Date.now() + 60_000
    })

    mock.contents.send.mockClear()
    const delRes = await call(HERMES_CHANNELS.deleteGateway, mathId) as { ok: true; accountIds: string[] }
    expect(delRes.ok).toBe(true)
    expect(delRes.accountIds).toHaveLength(2)
    expect(delRes.accountIds).toEqual(expect.arrayContaining(['gw-alice', mathId]))

    // Store is completely clean including :auth:<uuid>
    expect(await readFile(join(mock.path, 'hermes-accounts.json'), 'utf8')).toBe('{}')
    expect(listHermesAccountRecords()).toEqual([])
    expect(getDashboardCredential('gw-alice')).toBeUndefined()
    expect(accessCache.has(owner)).toBe(false)
    expect(expiredAuthOwners.has(owner)).toBe(false)
    expect(healthReads.has(owner)).toBe(false)
    expect(sidebarSessionsProbes.has(owner)).toBe(false)
    expect(restoredClarifyBindings.size).toBe(0)
    expect(mock.clearProxyCalls).toEqual(expect.arrayContaining(['gw-alice', mathId]))

    // Broadcasted login signedIn:false with reason:'delete' for each deleted account
    const deleteEvents = mock.contents.send.mock.calls
      .filter(([ch, ev]) => ch === HERMES_CHANNELS.event && (ev as HermesMainEvent).type === 'login')
      .map(([, ev]) => ev)
    expect(deleteEvents).toEqual(expect.arrayContaining([
      { type: 'login', accountId: 'gw-alice', signedIn: false, reason: 'delete' },
      { type: 'login', accountId: mathId, signedIn: false, reason: 'delete' }
    ]))

    // Re-adding the same baseUrl and same user succeeds immediately after delete
    const readded = await call(HERMES_CHANNELS.configure, {
      accountId: 'gw-alice-2',
      baseUrl,
      dashboardLogin: { username: 'alice', password: 'secret-pw' }
    }) as HermesAuthStatus
    expect(readded).toMatchObject({
      accountId: 'gw-alice-2',
      signedIn: true,
      dashboardUser: 'alice',
      dashboardProfile: 'default'
    })
    expect(readded.dashboardGroup).toMatch(/^:auth:/)
    expect(readded.dashboardGroup).not.toBe(owner)

    // Fallback: deleteGateway also deletes a single API-Key account cleanly
    await saveHermesAccount({
      accountId: 'api-only-1',
      baseUrl: 'https://api.example',
      apiKey: 'k-1',
      expectedRevision: getHermesAccountRevision('api-only-1')
    })
    const apiDel = await call(HERMES_CHANNELS.deleteGateway, 'api-only-1') as { ok: true; accountIds: string[] }
    expect(apiDel).toEqual({ ok: true, accountIds: ['api-only-1'] })
    expect(getHermesAccountMetadata('api-only-1')).toBeNull()
  })

  it('allows adding a second distinct user on the same baseUrl while rejecting same-user duplicates', async () => {
    const alice = await call(HERMES_CHANNELS.configure, {
      accountId: 'gw-alice',
      baseUrl,
      dashboardLogin: { username: 'alice', password: 'secret-pw' }
    }) as HermesAuthStatus
    expect(alice).toMatchObject({ signedIn: true, accountId: 'gw-alice', dashboardUser: 'alice' })

    // Duplicate same user (case-insensitive) is rejected
    const dupAlice = await call(HERMES_CHANNELS.configure, {
      accountId: 'gw-alice-dup',
      baseUrl,
      dashboardLogin: { username: 'ALICE', password: 'secret-pw' }
    }) as HermesAuthStatus
    expect(dupAlice).toMatchObject({ signedIn: false, error: expect.stringContaining('已经添加') })

    // Upgrading an existing API-Key account to a duplicate (baseUrl, user) is also rejected
    await saveHermesAccount({
      accountId: 'api-upgrade',
      baseUrl: 'https://other.example',
      apiKey: 'k-upgrade',
      expectedRevision: getHermesAccountRevision('api-upgrade')
    })
    const dupUpgrade = await call(HERMES_CHANNELS.configure, {
      accountId: 'api-upgrade',
      baseUrl,
      dashboardLogin: { username: 'alice', password: 'secret-pw' }
    }) as HermesAuthStatus
    expect(dupUpgrade).toMatchObject({ signedIn: false, error: expect.stringContaining('已经添加') })

    // Adding a second DIFFERENT user (bob) on the same baseUrl succeeds with independent owner & accountId
    const bob = await call(HERMES_CHANNELS.configure, {
      accountId: 'gw-bob',
      baseUrl,
      dashboardLogin: { username: 'bob', password: 'secret-pw' }
    }) as HermesAuthStatus
    expect(bob).toMatchObject({
      signedIn: true,
      accountId: 'gw-bob',
      baseUrl,
      dashboardUser: 'bob',
      dashboardProfile: 'default'
    })
    expect(bob.dashboardGroup).toMatch(/^:auth:/)
    expect(bob.dashboardGroup).not.toBe(alice.dashboardGroup)

    const listed = await call(HERMES_CHANNELS.listAccounts) as HermesAuthStatus[]
    expect(listed).toEqual(expect.arrayContaining([
      expect.objectContaining({ accountId: 'gw-alice', dashboardGroup: alice.dashboardGroup, dashboardUser: 'alice', signedIn: true }),
      expect.objectContaining({ accountId: 'gw-bob', dashboardGroup: bob.dashboardGroup, dashboardUser: 'bob', signedIn: true })
    ]))
  })

  it('rejects adding any new gateway on the same baseUrl when a legacy record lacks dashboardUser', async () => {
    const storeFile = join(mock.path, 'hermes-accounts.json')
    await writeFile(storeFile, JSON.stringify({
      'legacy-gw': {
        baseUrl,
        credentialRef: ':auth:legacy-owner',
        dashboardProfile: 'default',
        updatedAtMs: Date.now()
      },
      ':auth:legacy-owner': {
        baseUrl,
        credentialOnly: true,
        dashboardAuthEnc: Buffer.from('enc:{"provider":"basic","refreshToken":"rt","profile":"default"}').toString('base64'),
        updatedAtMs: Date.now()
      }
    }))
    const res = await call(HERMES_CHANNELS.configure, {
      accountId: 'new-bob',
      baseUrl,
      dashboardLogin: { username: 'bob', password: 'secret-pw' }
    }) as HermesAuthStatus
    expect(res).toMatchObject({ signedIn: false, error: expect.stringContaining('已经添加') })
  })

  it('re-logging in as a different user disconnects User A with reason:switch-user, creates User B group, and reuses existing User A group when switching back', async () => {
    // 1. Login User A (alice) and sync profiles
    const alice = await call(HERMES_CHANNELS.configure, {
      accountId: 'gw-alice',
      baseUrl,
      dashboardLogin: { username: 'alice', password: 'secret-pw', profile: 'math' }
    }) as HermesAuthStatus
    expect(alice).toMatchObject({ signedIn: true, accountId: 'gw-alice', dashboardUser: 'alice', dashboardProfile: 'math' })
    const aliceProfiles = await call(HERMES_CHANNELS.syncProfiles, 'gw-alice') as HermesProfileView[]
    const aliceDefaultId = aliceProfiles.find(p => p.profile === 'default')!.accountId
    const aliceOwner = alice.dashboardGroup!

    // 2. Re-login on Alice's gateway using Bob's credentials (User A -> User B, brand new User B)
    mock.contents.send.mockClear()
    const switchedToBob = await call(HERMES_CHANNELS.configure, {
      accountId: 'gw-alice',
      baseUrl,
      dashboardLogin: { username: 'bob', password: 'secret-pw' }
    }) as HermesAuthStatus

    expect(switchedToBob).toMatchObject({
      signedIn: true,
      baseUrl,
      authMode: 'dashboard',
      dashboardUser: 'bob',
      dashboardProfile: 'default'
    })
    // Must NEVER reuse Alice's accountId or overwrite Alice's :auth:<uuid>
    expect(switchedToBob.accountId).not.toBe('gw-alice')
    expect(switchedToBob.accountId).not.toBe(aliceDefaultId)
    expect(switchedToBob.accountId).toMatch(/^acc_/)
    expect(switchedToBob.dashboardGroup).toMatch(/^:auth:/)
    expect(switchedToBob.dashboardGroup).not.toBe(aliceOwner)

    // Alice's group is disconnected, credential removed, metadata preserved
    expect(getDashboardCredential('gw-alice')).toBeUndefined()
    expect(getHermesAccountMetadata('gw-alice')).toMatchObject({
      accountId: 'gw-alice',
      dashboardGroup: aliceOwner,
      dashboardUser: 'alice',
      dashboardSignedIn: false
    })
    expect(getHermesAccountMetadata(aliceDefaultId)).toMatchObject({
      accountId: aliceDefaultId,
      dashboardGroup: aliceOwner,
      dashboardUser: 'alice',
      dashboardSignedIn: false
    })

    // Events: switch-user for all Alice accounts + login signedIn:true for Bob's new accountId
    const loginEvents = mock.contents.send.mock.calls
      .filter(([ch, ev]) => ch === HERMES_CHANNELS.event && (ev as HermesMainEvent).type === 'login')
      .map(([, ev]) => ev)
    expect(loginEvents).toEqual(expect.arrayContaining([
      { type: 'login', accountId: 'gw-alice', signedIn: false, reason: 'switch-user' },
      { type: 'login', accountId: aliceDefaultId, signedIn: false, reason: 'switch-user' },
      expect.objectContaining({
        type: 'login',
        accountId: switchedToBob.accountId,
        signedIn: true,
        baseUrl,
        dashboardGroup: switchedToBob.dashboardGroup,
        dashboardProfile: 'default',
        dashboardUser: 'bob',
        loginReceipt: switchedToBob.loginReceipt
      })
    ]))

    // 3. Switch BACK from Bob's gateway to Alice (recovering Alice's existing disconnected group)
    mock.contents.send.mockClear()
    const switchedBackToAlice = await call(HERMES_CHANNELS.configure, {
      accountId: switchedToBob.accountId,
      baseUrl,
      dashboardLogin: { username: 'alice', password: 'secret-pw' }
    }) as HermesAuthStatus

    // Reuses Alice's existing 'default' profile accountId and existing aliceOwner group
    expect(switchedBackToAlice).toMatchObject({
      signedIn: true,
      accountId: aliceDefaultId,
      dashboardGroup: aliceOwner,
      dashboardProfile: 'default',
      dashboardUser: 'alice'
    })
    // Bob is now disconnected with switch-user; Alice's sibling ('gw-alice') is also signed in again
    expect(getDashboardCredential(switchedToBob.accountId)).toBeUndefined()
    expect(getHermesAccountMetadata('gw-alice')?.dashboardSignedIn).toBe(true)
    const backEvents = mock.contents.send.mock.calls
      .filter(([ch, ev]) => ch === HERMES_CHANNELS.event && (ev as HermesMainEvent).type === 'login')
      .map(([, ev]) => ev)
    expect(backEvents).toContainEqual({
      type: 'login',
      accountId: switchedToBob.accountId,
      signedIn: false,
      reason: 'switch-user'
    })
    expect(backEvents).toContainEqual(expect.objectContaining({
      type: 'login',
      accountId: aliceDefaultId,
      signedIn: true,
      dashboardGroup: aliceOwner,
      dashboardUser: 'alice',
      affectedAccountIds: expect.arrayContaining(['gw-alice', aliceDefaultId])
    }))
  })

  it('scopes sessions.changed by profile, suppresses stale sessionsPushClosed on disconnect, and cleans up voiceStreams + restoredClarifyBindings', async () => {
    const alice = await call(HERMES_CHANNELS.configure, {
      accountId: 'gw-alice',
      baseUrl,
      dashboardLogin: { username: 'alice', password: 'secret-pw' }
    }) as HermesAuthStatus
    const profiles = await call(HERMES_CHANNELS.syncProfiles, 'gw-alice') as HermesProfileView[]
    const mathId = profiles.find(p => p.profile === 'math')!.accountId
    const owner = alice.dashboardGroup!

    // Open status socket via sessionLiveStatus
    const beforeSockets = new Set(openRpcSockets)
    expect(await call(HERMES_CHANNELS.rpc, { accountId: 'gw-alice', op: 'sessionLiveStatus', sessionId: 'sess-1' }))
      .toEqual({ ok: true, data: 'working' })
    const statusSocket = [...openRpcSockets].find(ws => !beforeSockets.has(ws))!
    expect(statusSocket).toBeDefined()

    // Push profile-scoped sessions.changed for 'math' -> only mathId should receive it
    mock.contents.send.mockClear()
    statusSocket.send(JSON.stringify({
      jsonrpc: '2.0',
      method: 'event',
      params: { type: 'sessions.changed', session_id: 'sess-math-1', profile: 'math', payload: {} }
    }))
    await vi.waitFor(() => {
      expect(mock.contents.send.mock.calls.some(([ch, ev]) =>
        ch === HERMES_CHANNELS.event && (ev as HermesMainEvent).type === 'sessionsChanged'
      )).toBe(true)
    })
    const scopedEvent = mock.contents.send.mock.calls
      .map(([, ev]) => ev as HermesMainEvent)
      .find(ev => ev.type === 'sessionsChanged')
    expect(scopedEvent).toEqual({
      type: 'sessionsChanged',
      accountId: owner,
      accountIds: [mathId],
      sessionIds: ['sess-math-1']
    })

    // Start a real voice stream on mathId and seed a restoredClarifyBinding on gw-alice
    const voiceRes = await startDashboardVoiceStream(mathId, 'stream-1', 16000)
    expect(voiceRes.active).toBe(true)
    expect(openVoiceSockets.size).toBe(1)

    restoredClarifyBindings.set('clarify-key', {
      accountId: 'gw-alice',
      owner,
      clarifyId: 'cl-1',
      sessionId: 'sess-1',
      revision: getHermesAccountRevision('gw-alice'),
      ownerRevision: getHermesAccountRevision(owner),
      expiresAt: Date.now() + 60_000
    })

    // Disconnect gateway: must close voice stream, clear restoredClarifyBindings, broadcast reason:disconnect,
    // and NOT emit a stale sessionsPushClosed event!
    mock.contents.send.mockClear()
    await call(HERMES_CHANNELS.disconnectGateway, 'gw-alice')

    await vi.waitFor(() => expect(openVoiceSockets.size).toBe(0))
    expect(restoredClarifyBindings.size).toBe(0)
    const voiceFinish = await finishDashboardVoiceStream(mathId, 'stream-1')
    expect(voiceFinish.fallbackRequired).toBe(true)

    const emittedEvents = mock.contents.send.mock.calls
      .filter(([ch]) => ch === HERMES_CHANNELS.event)
      .map(([, ev]) => ev as HermesMainEvent)
    expect(emittedEvents).toEqual(expect.arrayContaining([
      { type: 'login', accountId: 'gw-alice', signedIn: false, reason: 'disconnect' },
      { type: 'login', accountId: mathId, signedIn: false, reason: 'disconnect' }
    ]))
    expect(emittedEvents.some(ev => ev.type === 'sessionsPushClosed')).toBe(false)
  })

  it('preserves accountRevision on updateHermesAccountModel, guards API-Key mode on revision change, and attaches affectedAccountIds on clearAuth(*)', async () => {
    await saveHermesAccount({
      accountId: 'api-guard',
      baseUrl,
      apiKey: 'secret-key',
      expectedRevision: getHermesAccountRevision('api-guard'),
      model: 'm1'
    })
    const revBeforeModel = getHermesAccountRevision('api-guard')
    await updateHermesAccountModel('api-guard', 'm2', 'openai')
    expect(getHermesAccountRevision('api-guard')).toBe(revBeforeModel)

    // API-Key sendHermesMessage rejects stale response when account revision changes mid-flight
    let releaseFetch!: () => void
    let markFetchStarted!: () => void
    const fetchStarted = new Promise<void>(resolve => { markFetchStarted = resolve })
    const slowFetch = (async () => {
      markFetchStarted()
      await new Promise<void>(r => { releaseFetch = r })
      return new Response(JSON.stringify({ id: 'sess-stale' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }) as unknown as typeof fetch

    const onDelta = vi.fn()
    const sending = sendHermesMessage({
      accountId: 'api-guard',
      text: 'hello',
      callbacks: { onDelta },
      fetchImpl: slowFetch
    })
    await fetchStarted
    await deleteDashboardGateway('api-guard')
    releaseFetch()
    await expect(sending).rejects.toMatchObject({ status: 409 })
    expect(onDelta).not.toHaveBeenCalled()

    // API-Key listHermesSessions rejects stale response when account revision changes mid-flight
    await saveHermesAccount({
      accountId: 'api-list',
      baseUrl,
      apiKey: 'secret-key',
      expectedRevision: getHermesAccountRevision('api-list')
    })
    const sessionsInFlight = new Promise<void>(resolve => { apiSessionsEntered = resolve })
    holdApiSessions = () => {}
    const listing = listHermesSessions('api-list')
    await sessionsInFlight
    await clearHermesAccount('api-list')
    const resumeSessions = holdApiSessions
    holdApiSessions = undefined
    apiSessionsEntered = undefined
    resumeSessions?.()
    await expect(listing).rejects.toMatchObject({ status: 409 })

    // clearAuth('*') broadcast includes affectedAccountIds and reason:'clear'
    await saveHermesAccount({
      accountId: 'clear-a',
      baseUrl: 'https://a.example',
      apiKey: 'k-a',
      expectedRevision: getHermesAccountRevision('clear-a')
    })
    await saveHermesAccount({
      accountId: 'clear-b',
      baseUrl: 'https://b.example',
      apiKey: 'k-b',
      expectedRevision: getHermesAccountRevision('clear-b')
    })
    mock.contents.send.mockClear()
    await call(HERMES_CHANNELS.clearAuth, '*')
    expect(mock.contents.send).toHaveBeenCalledWith(HERMES_CHANNELS.event, {
      type: 'login',
      accountId: '*',
      signedIn: false,
      reason: 'clear',
      affectedAccountIds: expect.arrayContaining(['clear-a', 'clear-b'])
    })
  })
})
