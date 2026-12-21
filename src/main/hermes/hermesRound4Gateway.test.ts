import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { HERMES_CHANNELS } from '@shared/ipc'
import {
  active,
  clearDashboardState,
  manualCompressions,
  setDashboardAccess,
  type Active
} from './hermesDashboardCore'
import { dashboardRpc } from './hermesDashboardAccount'
import { registerHermesIpc } from './hermesIpc'

type RouteHandler = (req: {
  method: string
  pathname: string
  searchParams: URLSearchParams
  headers: IncomingMessage['headers']
  bodyText: string
  bodyJson: unknown
  res: ServerResponse
}) => Promise<void> | void

const state = vi.hoisted(() => ({
  baseUrl: 'http://127.0.0.1:0',
  revision: Symbol('rev-1'),
  ownerRevision: Symbol('owner-rev-1'),
  showSaveDialog: vi.fn(),
  handlers: new Map<string, (event: unknown, arg: unknown) => Promise<unknown>>(),
  listeners: new Map<string, (event: unknown, arg: unknown) => void>()
}))

vi.mock('electron', () => ({
  BrowserWindow: {
    getAllWindows: () => []
  },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, arg: unknown) => Promise<unknown>) =>
      state.handlers.set(channel, handler),
    on: (channel: string, handler: (event: unknown, arg: unknown) => void) =>
      state.listeners.set(channel, handler)
  },
  dialog: {
    showSaveDialog: (...args: unknown[]) => state.showSaveDialog(...args)
  },
  app: { getPath: () => tmpdir() },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (v: string) => Buffer.from(v),
    decryptString: (v: Buffer) => v.toString()
  },
  shell: {
    openExternal: vi.fn(async () => undefined)
  }
}))

vi.mock('../accountProxy', () => ({
  clearProxyConfig: vi.fn(),
  loadAccountProxyUrl: async () => undefined
}))

vi.mock('../proxyTransport', () => ({
  proxyFetch: vi.fn()
}))

vi.mock('./hermesDashboardSessionChanges', () => ({
  watchDashboardSessionChanges: () => {},
  setDashboardSessionsChangedListener: () => {},
  setDashboardGroupsChangedListener: () => {}
}))

vi.mock('./hermesStore', () => ({
  credentialOwner: (id: string) => (id === 'api-key-acc' ? 'api-key-acc' : 'owner-1'),
  getHermesAccountRevision: (id: string) => (id === 'owner-1' ? state.ownerRevision : state.revision),
  getHermesAccountMetadata: (id: string) => {
    if (id === 'api-key-acc') {
      return {
        accountId: 'api-key-acc',
        baseUrl: 'https://api.example',
        authMode: 'api-key' as const,
        hasApiKey: true,
        updatedAtMs: 1
      }
    }
    return {
      accountId: id,
      baseUrl: state.baseUrl,
      authMode: 'dashboard' as const,
      dashboardGroup: 'owner-1',
      dashboardProfile: 'math',
      hasApiKey: false,
      updatedAtMs: 1
    }
  },
  getHermesAccountAsync: async () => null,
  getDashboardCredential: () => ({ provider: 'password', refreshToken: 'refresh-1', profile: 'math' }),
  getDashboardCredentialAsync: async () => ({ provider: 'password', refreshToken: 'refresh-1', profile: 'math' }),
  rotateDashboardCredential: async () => {},
  bindDashboardProfiles: async () => new Map([['math', 'acc-1']]),
  listHermesAccountRecords: () => [{
    accountId: 'acc-1',
    baseUrl: state.baseUrl,
    authMode: 'dashboard' as const,
    dashboardGroup: 'owner-1',
    dashboardProfile: 'math',
    dashboardSignedIn: true,
    hasApiKey: false,
    updatedAtMs: 1
  }],
  clearHermesAccount: async () => {},
  disconnectDashboardGateway: async () => ({ owner: 'owner-1', accounts: ['acc-1'] }),
  hermesHandleFromUrl: (baseUrl: string) => baseUrl,
  normalizeHermesBaseUrl: (u: string) => u,
  readLocalHermesEnv: () => ({ baseUrl: 'http://127.0.0.1:8642', host: '127.0.0.1', port: 8642, hasApiKey: false }),
  sameHermesOrigin: () => false,
  saveHermesAccount: async (input: { accountId: string; baseUrl: string }) => ({
    accountId: input.accountId,
    baseUrl: input.baseUrl,
    hasApiKey: false,
    updatedAtMs: 1
  }),
  updateHermesAccountModel: async (accountId: string, model: string, provider?: string) => ({
    accountId,
    baseUrl: 'https://api.example',
    model,
    modelProvider: provider,
    hasApiKey: true,
    updatedAtMs: 1
  })
}))

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = typeof body === 'string' ? body : JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(payload)
}

describe('Round 4 Gateway backend (Ops, Webhooks, Profiles, MoA, Memory Providers)', () => {
  let server: ReturnType<typeof createServer>
  let routeHandler: RouteHandler = ({ res }) => sendJson(res, 404, { detail: 'not mocked' })
  const recordedRequests: Array<{ method: string; pathname: string; search: string; body: unknown }> = []
  let tempDir = ''

  const rpc = (payload: Record<string, unknown>) =>
    state.handlers.get(HERMES_CHANNELS.rpc)!(null, payload)

  beforeAll(async () => {
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      }
      const bodyText = Buffer.concat(chunks).toString('utf8')
      let bodyJson: unknown = undefined
      if (bodyText) {
        try {
          bodyJson = JSON.parse(bodyText)
        } catch {
          bodyJson = undefined
        }
      }
      const url = new URL(req.url || '/', 'http://127.0.0.1')
      recordedRequests.push({
        method: req.method || 'GET',
        pathname: url.pathname,
        search: url.search,
        body: bodyJson
      })
      await routeHandler({
        method: req.method || 'GET',
        pathname: url.pathname,
        searchParams: url.searchParams,
        headers: req.headers,
        bodyText,
        bodyJson,
        res
      })
    })
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Failed to bind loopback test server')
    state.baseUrl = `http://127.0.0.1:${addr.port}`

    const mockWindow = {
      isDestroyed: () => false,
      isVisible: () => true,
      isFocused: () => true,
      webContents: {
        isDestroyed: () => false,
        mainFrame: 'main-frame'
      }
    }
    // Use registerHermesIpc() with undefined mainWindow (test mode skips assertDesktop)
    registerHermesIpc()
    void mockWindow
  })

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()))
    })
  })

  beforeEach(async () => {
    clearDashboardState('*')
    vi.restoreAllMocks()
    state.revision = Symbol('rev-1')
    state.ownerRevision = Symbol('owner-rev-1')
    state.showSaveDialog.mockReset()
    recordedRequests.length = 0
    routeHandler = ({ res }) => sendJson(res, 404, { detail: 'unhandled route' })
    setDashboardAccess('acc-1', { token: 'tok-1', expiresAt: Date.now() + 120_000 })
    tempDir = await mkdtemp(join(tmpdir(), 'hermes-r4-'))
  })

  afterEach(async () => {
    active.clear()
    manualCompressions.clear()
    clearDashboardState('*')
    if (tempDir) {
      await rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
      tempDir = ''
    }
  })

  describe('1. Ops & System stats / diagnostics / backup / restart / update', () => {
    it('maps getSystemStats safely from snake_case loopback response', async () => {
      routeHandler = ({ pathname, searchParams, res }) => {
        expect(pathname).toBe('/api/system/stats')
        expect(searchParams.get('profile')).toBe('math')
        sendJson(res, 200, {
          system: 'Darwin',
          release: '24.1.0',
          version: 'Darwin Kernel Version 24.1.0',
          platform_label: 'macOS 15.1 (arm64)',
          arch: 'arm64',
          hostname: 'mbp.local',
          python_version: '3.12.7',
          python_impl: 'CPython',
          hermes_version: '0.9.4',
          cpu_count: 10,
          cpu_percent: 23.5,
          load_avg: [1.5, 1.2, 0.9],
          uptime_seconds: 86400,
          psutil: true,
          memory: { total: 16_000_000, available: 8_000_000, used: 8_000_000, percent: 50 },
          disk: { total: 500_000_000, used: 200_000_000, free: 300_000_000, percent: 40 },
          process: { pid: 4242, rss: 120_000, create_time: 1730000000, num_threads: 12 }
        })
      }

      const res = await rpc({ accountId: 'acc-1', op: 'getSystemStats' })
      expect(res).toEqual({
        ok: true,
        data: {
          platform: 'Darwin',
          release: '24.1.0',
          version: 'Darwin Kernel Version 24.1.0',
          platformLabel: 'macOS 15.1 (arm64)',
          arch: 'arm64',
          hostname: 'mbp.local',
          pythonVersion: '3.12.7',
          pythonImpl: 'CPython',
          hermesVersion: '0.9.4',
          cpuCount: 10,
          cpuPercent: 23.5,
          loadAvg: [1.5, 1.2, 0.9],
          uptimeSeconds: 86400,
          psutil: true,
          memory: { total: 16_000_000, available: 8_000_000, used: 8_000_000, percent: 50 },
          disk: { total: 500_000_000, used: 200_000_000, free: 300_000_000, percent: 40 },
          process: { pid: 4242, rss: 120_000, createTime: 1730000000, numThreads: 12 }
        }
      })
    })

    it('runs doctor, security-audit, backup (with archive), and restartGateway', async () => {
      routeHandler = ({ method, pathname, bodyJson, res }) => {
        expect(method).toBe('POST')
        expect(bodyJson).toEqual({})
        if (pathname === '/api/ops/doctor') {
          return sendJson(res, 200, { ok: true, pid: 101, name: 'doctor', message: 'All checks passed' })
        }
        if (pathname === '/api/ops/security-audit') {
          return sendJson(res, 200, {
            ok: false,
            pid: 102,
            name: 'security-audit',
            error: 'Exposed key Bearer sk-secret-token-123456'
          })
        }
        if (pathname === '/api/ops/backup') {
          return sendJson(res, 200, {
            ok: true,
            pid: 103,
            name: 'backup',
            archive: 'hermes-backup-20261206.zip',
            message: 'Backup created'
          })
        }
        if (pathname === '/api/gateway/restart') {
          return sendJson(res, 200, { ok: true, pid: 200, name: 'gateway-restart', message: 'Restarting' })
        }
        return sendJson(res, 404, { detail: 'not found' })
      }

      await expect(rpc({ accountId: 'acc-1', op: 'runDoctor' })).resolves.toEqual({
        ok: true,
        data: { ok: true, pid: 101, name: 'doctor', message: 'All checks passed' }
      })
      await expect(rpc({ accountId: 'acc-1', op: 'runSecurityAudit' })).resolves.toEqual({
        ok: true,
        data: { ok: false, pid: 102, name: 'security-audit', error: 'Exposed key Bearer ***' }
      })
      await expect(rpc({ accountId: 'acc-1', op: 'runBackup' })).resolves.toEqual({
        ok: true,
        data: {
          ok: true,
          pid: 103,
          name: 'backup',
          archive: 'hermes-backup-20261206.zip',
          message: 'Backup created'
        }
      })
      await expect(rpc({ accountId: 'acc-1', op: 'restartGateway' })).resolves.toEqual({
        ok: true,
        data: { ok: true, pid: 200, name: 'gateway-restart', message: 'Restarting' }
      })

      // 408 timeout from gateway surfaces cleanly as status 408
      routeHandler = ({ res }) => sendJson(res, 408, { detail: 'Restart timed out' })
      await expect(rpc({ accountId: 'acc-1', op: 'restartGateway' })).resolves.toMatchObject({
        ok: false,
        status: 408
      })
    })

    it('checks Hermes backend updates with optional force=true', async () => {
      routeHandler = ({ pathname, searchParams, res }) => {
        expect(pathname).toBe('/api/hermes/update/check')
        expect(searchParams.get('profile')).toBe('math')
        const force = searchParams.get('force')
        sendJson(res, 200, {
          install_method: 'git',
          current_version: '0.9.3',
          behind: force === 'true' ? 3 : 1,
          update_available: true,
          rollback_to: '0.9.2',
          held: 'downgrade',
          channel: 'stable',
          branch: 'main',
          source_version: '0.9.4',
          can_apply: true,
          update_command: 'hermes update',
          message: '3 commits behind',
          commits: [
            { sha: 'abc1234', summary: 'Fix memory', author: 'hermes', at: '2026-12-06T10:00:00Z' }
          ]
        })
      }

      await expect(rpc({ accountId: 'acc-1', op: 'checkHermesUpdate' })).resolves.toMatchObject({
        ok: true,
        data: {
          installMethod: 'git',
          currentVersion: '0.9.3',
          behind: 1,
          updateAvailable: true,
          rollbackTo: '0.9.2',
          held: 'downgrade',
          channel: 'stable',
          branch: 'main',
          sourceVersion: '0.9.4',
          canApply: true,
          updateCommand: 'hermes update',
          message: '3 commits behind',
          commits: [{ sha: 'abc1234', summary: 'Fix memory', author: 'hermes', at: '2026-12-06T10:00:00Z' }]
        }
      })

      await expect(rpc({ accountId: 'acc-1', op: 'checkHermesUpdate', force: true })).resolves.toMatchObject({
        ok: true,
        data: { behind: 3 }
      })
      expect(recordedRequests[0]?.search).toBe('?profile=math')
      expect(recordedRequests[1]?.search).toBe('?profile=math&force=true')
    })

    it('downloads backup atomically via .part temp file, handles dialog cancel, and cleans up .part on error/revision change', async () => {
      const zipBytes = Buffer.from('PK\x03\x04mock-backup-zip-content')
      routeHandler = ({ pathname, searchParams, res }) => {
        expect(pathname).toBe('/api/ops/backup/download')
        expect(searchParams.get('archive')).toBe('backups/daily 2026.zip')
        expect(searchParams.get('profile')).toBe('math')
        res.writeHead(200, {
          'content-type': 'application/zip',
          'content-length': String(zipBytes.length)
        })
        res.end(zipBytes)
      }

      const destPath = join(tempDir, 'saved-backup.zip')
      let seenSuggestedFilename = ''
      const res = await dashboardRpc(
        { accountId: 'acc-1', op: 'downloadBackup', archive: 'backups/daily 2026.zip' },
        async (filename) => {
          seenSuggestedFilename = filename
          return destPath
        }
      )
      expect(seenSuggestedFilename).toBe('daily_2026.zip')
      expect(res).toEqual({ canceled: false, savedPath: destPath })
      expect(await readFile(destPath)).toEqual(zipBytes)
      expect(await readdir(tempDir)).toEqual(['saved-backup.zip'])

      // Dialog canceled -> does not hit server
      const callsBeforeCancel = recordedRequests.length
      await expect(
        dashboardRpc({ accountId: 'acc-1', op: 'downloadBackup', archive: 'b.zip' }, async () => undefined)
      ).resolves.toEqual({ canceled: true })
      expect(recordedRequests.length).toBe(callsBeforeCancel)

      // Gateway error during download -> cleans up .part file and does not create destination
      routeHandler = ({ res: sres }) => sendJson(sres, 500, { detail: 'archive corrupt' })
      const failedDest = join(tempDir, 'failed.zip')
      await expect(
        dashboardRpc({ accountId: 'acc-1', op: 'downloadBackup', archive: 'b.zip' }, async () => failedDest)
      ).rejects.toMatchObject({ status: 500 })
      expect(await readdir(tempDir)).toEqual(['saved-backup.zip'])

      // Revision change mid-stream -> rejects 409 and cleans up .part
      routeHandler = ({ res: sres }) => {
        state.revision = Symbol('rev-changed-mid-download')
        sres.writeHead(200, { 'content-type': 'application/zip' })
        sres.end(zipBytes)
      }
      const revFailDest = join(tempDir, 'rev-fail.zip')
      await expect(
        dashboardRpc({ accountId: 'acc-1', op: 'downloadBackup', archive: 'b.zip' }, async () => revFailDest)
      ).rejects.toMatchObject({ status: 409 })
      expect(await readdir(tempDir)).toEqual(['saved-backup.zip'])
    })
  })

  describe('2. Webhooks CRUD & secret hygiene', () => {
    it('lists webhooks without exposing secret, enables webhooks, creates webhook, toggles, and deletes', async () => {
      routeHandler = ({ method, pathname, bodyJson, res }) => {
        if (method === 'GET' && pathname === '/api/webhooks') {
          return sendJson(res, 200, {
            enabled: true,
            base_url: 'https://hooks.example.com',
            subscriptions: [
              {
                name: 'gh-push',
                description: 'GitHub push trigger',
                events: ['push'],
                deliver: 'telegram',
                deliver_only: true,
                prompt: 'Summarize commit',
                script: '',
                skills: ['git'],
                created_at: '2026-12-01T00:00:00Z',
                url: 'https://hooks.example.com/webhooks/gh-push',
                signature: 'github',
                secret_set: true,
                secret: 'must-never-leak-on-list',
                enabled: true
              }
            ]
          })
        }
        if (method === 'POST' && pathname === '/api/webhooks/enable') {
          return sendJson(res, 200, {
            ok: true,
            enabled: true,
            needs_restart: true,
            restart_started: false
          })
        }
        if (method === 'POST' && pathname === '/api/webhooks') {
          expect(bodyJson).toEqual({
            name: 'linear-triage',
            description: 'Triage new issues',
            events: ['Issue.create'],
            prompt: 'Analyze issue',
            skills: ['linear'],
            deliver: 'local',
            deliver_only: false,
            deliver_chat_id: 'chat-42',
            secret: 'whsec_client_secret_999',
            signature: 'linear'
          })
          return sendJson(res, 200, {
            subscription: {
              name: 'linear-triage',
              description: 'Triage new issues',
              events: ['Issue.create'],
              deliver: 'local',
              deliver_only: false,
              prompt: 'Analyze issue',
              script: '',
              skills: ['linear'],
              url: '/webhooks/linear-triage',
              signature: 'linear',
              secret_set: true,
              enabled: true
            },
            secret: 'whsec_generated_one_time'
          })
        }
        if (method === 'PUT' && pathname === '/api/webhooks/linear-triage/enabled') {
          expect(bodyJson).toEqual({ enabled: false })
          return sendJson(res, 200, { ok: true, name: 'linear-triage', enabled: false })
        }
        if (method === 'DELETE' && pathname === '/api/webhooks/linear-triage') {
          return sendJson(res, 200, { ok: true, name: 'linear-triage' })
        }
        return sendJson(res, 404, { detail: 'not found' })
      }

      const listRes = await rpc({ accountId: 'acc-1', op: 'listWebhooks' }) as {
        ok: boolean
        data: { enabled: boolean; baseUrl: string; subscriptions: Array<Record<string, unknown>> }
      }
      expect(listRes.ok).toBe(true)
      expect(listRes.data.enabled).toBe(true)
      expect(listRes.data.baseUrl).toBe('https://hooks.example.com')
      expect(listRes.data.subscriptions).toEqual([
        {
          name: 'gh-push',
          description: 'GitHub push trigger',
          events: ['push'],
          deliver: 'telegram',
          deliverOnly: true,
          prompt: 'Summarize commit',
          script: '',
          skills: ['git'],
          createdAt: '2026-12-01T00:00:00Z',
          url: 'https://hooks.example.com/webhooks/gh-push',
          signature: 'github',
          secretSet: true,
          enabled: true
        }
      ])
      expect(Object.hasOwn(listRes.data.subscriptions[0]!, 'secret')).toBe(false)

      await expect(rpc({ accountId: 'acc-1', op: 'enableWebhooks' })).resolves.toEqual({
        ok: true,
        data: { ok: true, enabled: true, needsRestart: true, restartStarted: false }
      })

      const createdRes = await rpc({
        accountId: 'acc-1',
        op: 'createWebhook',
        webhook: {
          name: 'linear-triage',
          description: 'Triage new issues',
          events: ['Issue.create'],
          prompt: 'Analyze issue',
          skills: ['linear'],
          deliver: 'local',
          deliverOnly: false,
          deliverChatId: 'chat-42',
          secret: 'whsec_client_secret_999',
          signature: 'linear'
        }
      })
      expect(createdRes).toEqual({
        ok: true,
        data: {
          name: 'linear-triage',
          description: 'Triage new issues',
          events: ['Issue.create'],
          deliver: 'local',
          deliverOnly: false,
          prompt: 'Analyze issue',
          script: '',
          skills: ['linear'],
          url: '/webhooks/linear-triage',
          signature: 'linear',
          secretSet: true,
          enabled: true,
          secret: 'whsec_generated_one_time'
        }
      })

      await expect(
        rpc({ accountId: 'acc-1', op: 'toggleWebhookEnabled', name: 'linear-triage', enabled: false })
      ).resolves.toEqual({
        ok: true,
        data: { ok: true, name: 'linear-triage', enabled: false }
      })

      await expect(rpc({ accountId: 'acc-1', op: 'deleteWebhook', name: 'linear-triage' })).resolves.toEqual({
        ok: true,
        data: { ok: true, name: 'linear-triage' }
      })
    })

    it('scrubs submitted webhook secret from gateway error details', async () => {
      routeHandler = ({ res }) =>
        sendJson(res, 400, { detail: 'Failed validating webhook secret=whsec_super_secret_val' })

      const res = await rpc({
        accountId: 'acc-1',
        op: 'createWebhook',
        webhook: { name: 'hook-1', secret: 'whsec_super_secret_val' }
      }) as { ok: boolean; status: number; message: string }
      expect(res.ok).toBe(false)
      expect(res.status).toBe(400)
      expect(res.message).not.toContain('whsec_super_secret_val')
      expect(res.message).toContain('***')
    })
  })

  describe('3. MoA config (getMoaConfig, saveMoaConfig & 422 propagation)', () => {
    it('normalizes MoA config and skips prototype-pollution preset keys', async () => {
      routeHandler = ({ pathname, res }) => {
        expect(pathname).toBe('/api/model/moa')
        const rawJson = `{
          "default_preset": "balanced",
          "active_preset": "balanced",
          "presets": {
            "__proto__": { "reference_models": [], "aggregator": {}, "enabled": true },
            "constructor": { "reference_models": [], "aggregator": {}, "enabled": true },
            "prototype": { "reference_models": [], "aggregator": {}, "enabled": true },
            "balanced": {
              "reference_models": [
                { "provider": "openai", "model": "gpt-5", "base_url": "https://api.openai.com/v1", "reasoning_effort": "high" }
              ],
              "aggregator": { "provider": "anthropic", "model": "claude-sonnet-4-5" },
              "reference_temperature": 0.4,
              "aggregator_temperature": 0.2,
              "reference_timeout": 45,
              "degraded_reference_policy": "loud",
              "fanout": "every_n:2",
              "enabled": true
            }
          },
          "reference_models": [
            { "provider": "openai", "model": "gpt-5" }
          ],
          "aggregator": { "provider": "anthropic", "model": "claude-sonnet-4-5" },
          "reference_temperature": 0.4,
          "aggregator_temperature": 0.2,
          "reference_timeout": null,
          "degraded_reference_policy": "silent",
          "fanout": "user_turn",
          "enabled": true
        }`
        sendJson(res, 200, rawJson)
      }

      const res = await rpc({ accountId: 'acc-1', op: 'getMoaConfig' }) as {
        ok: boolean
        data: Record<string, unknown>
      }
      expect(res.ok).toBe(true)
      const presets = res.data.presets as Record<string, unknown>
      expect(Object.keys(presets)).toEqual(['balanced'])
      expect(Object.prototype.hasOwnProperty.call(presets, '__proto__')).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(presets, 'constructor')).toBe(false)
      expect(Object.prototype.hasOwnProperty.call(presets, 'prototype')).toBe(false)
      expect(res.data).toMatchObject({
        defaultPreset: 'balanced',
        activePreset: 'balanced',
        presets: {
          balanced: {
              referenceModels: [
                {
                  provider: 'openai',
                  model: 'gpt-5',
                  reasoningEffort: 'high',
                  enabled: true
                }
              ],
              aggregator: { provider: 'anthropic', model: 'claude-sonnet-4-5', enabled: true },
            referenceTemperature: 0.4,
            aggregatorTemperature: 0.2,
            referenceTimeout: 45,
            degradedReferencePolicy: 'loud',
            fanout: 'every_n:2',
            enabled: true
          }
        },
        referenceModels: [{ provider: 'openai', model: 'gpt-5' }],
        aggregator: { provider: 'anthropic', model: 'claude-sonnet-4-5' },
        referenceTemperature: 0.4,
        aggregatorTemperature: 0.2,
        referenceTimeout: null,
        degradedReferencePolicy: 'silent',
        fanout: 'user_turn',
        enabled: true
      })
    })

    it('serializes saveMoaConfig camelCase -> snake_case and propagates HTTP 422 detail cleanly', async () => {
      let seenBody: unknown
      routeHandler = ({ method, pathname, bodyJson, res }) => {
        expect(method).toBe('PUT')
        expect(pathname).toBe('/api/model/moa')
        seenBody = bodyJson
        sendJson(res, 200, {
          ok: true,
          ...(bodyJson as Record<string, unknown>)
        })
      }

      const saveRes = await rpc({
        accountId: 'acc-1',
        op: 'saveMoaConfig',
        config: {
          defaultPreset: 'deep',
          activePreset: 'deep',
          presets: {
            deep: {
              referenceModels: [{ provider: 'openai', model: 'o3', reasoningEffort: 'high', enabled: false }],
              aggregator: { provider: 'anthropic', model: 'claude-opus-4-1', enabled: true },
              referenceTemperature: 0.3,
              aggregatorTemperature: 0.1,
              referenceTimeout: 120,
              degradedReferencePolicy: 'loud',
              fanout: 'per_iteration',
              enabled: true
            }
          },
          referenceTemperature: 0.3,
          aggregatorTemperature: 0.1,
          referenceTimeout: 120,
          degradedReferencePolicy: 'loud',
          fanout: 'per_iteration',
          enabled: true
        }
      })

      expect(seenBody).toEqual({
        default_preset: 'deep',
        active_preset: 'deep',
        presets: {
          deep: {
            reference_models: [{ provider: 'openai', model: 'o3', reasoning_effort: 'high', enabled: false }],
            aggregator: { provider: 'anthropic', model: 'claude-opus-4-1', enabled: true },
            reference_temperature: 0.3,
            aggregator_temperature: 0.1,
            reference_timeout: 120,
            degraded_reference_policy: 'loud',
            fanout: 'per_iteration',
            enabled: true
          }
        },
        reference_temperature: 0.3,
        aggregator_temperature: 0.1,
        reference_timeout: 120,
        degraded_reference_policy: 'loud',
        fanout: 'per_iteration',
        enabled: true
      })
      expect(saveRes).toMatchObject({
        ok: true,
        data: {
          ok: true,
          defaultPreset: 'deep',
          activePreset: 'deep',
          fanout: 'per_iteration',
          enabled: true
        }
      })

      // HTTP 422 validation error propagation
      routeHandler = ({ res }) =>
        sendJson(res, 422, {
          detail: [{ loc: ['body', 'presets', 'deep', 'aggregator'], msg: 'Aggregator model required' }]
        })
      await expect(
        rpc({
          accountId: 'acc-1',
          op: 'saveMoaConfig',
          config: {
            defaultPreset: 'deep',
            activePreset: 'deep',
            presets: {
              deep: {
                referenceModels: [],
                aggregator: {},
                enabled: true
              }
            }
          }
        })
      ).resolves.toEqual({
        ok: false,
        status: 422,
        message: 'body.presets.deep.aggregator: Aggregator model required'
      })
    })
  })

  describe('4. Profile lifecycle & Memory provider config/setup', () => {
    it('returns extended fields in getMemoryOverview and getProfileSoul', async () => {
      routeHandler = ({ pathname, res }) => {
        if (pathname === '/api/memory') {
          return sendJson(res, 200, {
            active: 'mem0',
            builtin_files: { memory: 120, user: 80 },
            providers: [
              {
                name: 'mem0',
                label: 'Mem0',
                status: 'configured',
                configured: true,
                available: true,
                description: 'Long-term memory store',
                health: 'healthy',
                error: '',
                supports_setup: true
              }
            ]
          })
        }
        if (pathname === '/api/fs/read-text') {
          return sendJson(res, 200, { text: '# Memory' })
        }
        if (pathname === '/api/learning/graph') {
          return sendJson(res, 200, { nodes: [] })
        }
        if (pathname === '/api/profiles/math/soul') {
          return sendJson(res, 200, { content: 'Be rigorous.' })
        }
        if (pathname === '/api/profiles') {
          return sendJson(res, 200, {
            profiles: [
              {
                name: 'math',
                description: 'Math tutor',
                description_auto: true,
                provider: 'anthropic',
                model: 'claude-sonnet-4-5'
              }
            ]
          })
        }
        return sendJson(res, 404, { detail: 'not found' })
      }

      const overview = await rpc({ accountId: 'acc-1', op: 'getMemoryOverview' })
      expect(overview).toMatchObject({
        ok: true,
        data: {
          active: 'mem0',
          providers: [
            {
              name: 'mem0',
              label: 'Mem0',
              description: 'Long-term memory store',
              health: 'healthy',
              supportsSetup: true
            }
          ]
        }
      })

      const soul = await rpc({ accountId: 'acc-1', op: 'getProfileSoul' })
      expect(soul).toEqual({
        ok: true,
        data: {
          profile: 'math',
          content: 'Be rigorous.',
          description: 'Math tutor',
          descriptionAuto: true,
          provider: 'anthropic',
          model: 'claude-sonnet-4-5'
        }
      })
    })

    it('handles updateProfileModel (including active-run guard), describeProfileAuto (preserving ok: false), exportProfile, and importProfile', async () => {
      routeHandler = ({ method, pathname, bodyJson, res }) => {
        if (method === 'PUT' && pathname === '/api/profiles/math/model') {
          expect(bodyJson).toEqual({ provider: 'openai', model: 'gpt-5' })
          return sendJson(res, 200, { ok: true, profile: 'math', provider: 'openai', model: 'gpt-5' })
        }
        if (method === 'PUT' && pathname === '/api/profiles/coding/model') {
          expect(bodyJson).toEqual({ provider: 'anthropic', model: 'claude-opus-4-1' })
          return sendJson(res, 200, { ok: true })
        }
        if (method === 'POST' && pathname === '/api/profiles/math/describe-auto') {
          const overwrite = (bodyJson as { overwrite?: boolean })?.overwrite
          if (!overwrite) {
            return sendJson(res, 200, {
              ok: false,
              reason: 'no_auxiliary_model',
              description: '',
              description_auto: false
            })
          }
          return sendJson(res, 200, {
            ok: true,
            description: 'Auto-generated math tutor description',
            description_auto: true
          })
        }
        if (method === 'POST' && pathname === '/api/profiles/math/export') {
          expect(bodyJson).toEqual({ output: '/tmp/math-export.zip' })
          return sendJson(res, 200, { ok: true, archive: '/tmp/math-export.zip' })
        }
        if (method === 'POST' && pathname === '/api/profiles/import') {
          return sendJson(res, 200, {
            ok: true,
            name: (bodyJson as { name?: string | null })?.name || 'imported-math',
            path: '/home/hermes/.hermes/profiles/imported-math',
            desktop: { shape: 'round', color: '#3b82f6' }
          })
        }
        return sendJson(res, 404, { detail: 'not found' })
      }

      // Active run blocks mutating the active profile ('math')
      active.set('acc-1', {
        ready: Promise.resolve(true),
        pending: new Map(),
        approvalQueueIds: new Map(),
        approvalGenerations: new Map(),
        toolDetails: new Map(),
        cancelled: false
      } as Active)
      await expect(
        rpc({ accountId: 'acc-1', op: 'updateProfileModel', provider: 'openai', model: 'gpt-5' })
      ).resolves.toMatchObject({ ok: false, status: 409 })

      // Mutating a different profile ('coding') succeeds even while active run is on 'math'
      await expect(
        rpc({ accountId: 'acc-1', op: 'updateProfileModel', profile: 'coding', provider: 'anthropic', model: 'claude-opus-4-1' })
      ).resolves.toEqual({
        ok: true,
        data: { ok: true, profile: 'coding', provider: 'anthropic', model: 'claude-opus-4-1' }
      })

      active.clear()
      await expect(
        rpc({ accountId: 'acc-1', op: 'updateProfileModel', provider: 'openai', model: 'gpt-5' })
      ).resolves.toEqual({
        ok: true,
        data: { ok: true, profile: 'math', provider: 'openai', model: 'gpt-5' }
      })

      // describeProfileAuto preserves ok: false cleanly without throwing
      await expect(
        rpc({ accountId: 'acc-1', op: 'describeProfileAuto', overwrite: false })
      ).resolves.toEqual({
        ok: true,
        data: {
          ok: false,
          reason: 'no_auxiliary_model',
          description: '',
          descriptionAuto: false
        }
      })

      await expect(
        rpc({ accountId: 'acc-1', op: 'describeProfileAuto', overwrite: true })
      ).resolves.toEqual({
        ok: true,
        data: {
          ok: true,
          description: 'Auto-generated math tutor description',
          descriptionAuto: true
        }
      })

      await expect(
        rpc({ accountId: 'acc-1', op: 'exportProfile', output: '/tmp/math-export.zip' })
      ).resolves.toEqual({
        ok: true,
        data: { ok: true, archive: '/tmp/math-export.zip' }
      })

      await expect(
        rpc({ accountId: 'acc-1', op: 'importProfile', archive: '/tmp/math-export.zip' })
      ).resolves.toEqual({
        ok: true,
        data: {
          ok: true,
          name: 'imported-math',
          path: '/home/hermes/.hermes/profiles/imported-math',
          desktop: { shape: 'round', color: '#3b82f6' }
        }
      })
      const importReq = recordedRequests.find(r => r.pathname === '/api/profiles/import')
      expect(importReq?.body).toEqual({ archive: '/tmp/math-export.zip', name: null })
    })

    it('handles getMemoryProviderConfig (redacting secrets), saveMemoryProviderConfig, and setupMemoryProvider', async () => {
      routeHandler = ({ method, pathname, searchParams, bodyJson, res }) => {
        if (method === 'GET' && pathname === '/api/memory/providers/mem0/config') {
          return sendJson(res, 200, {
            name: 'mem0',
            label: 'Mem0 Cloud',
            docs_url: 'https://docs.mem0.ai/guide',
            fields: [
              {
                key: 'api_key',
                label: 'API Key',
                kind: 'secret',
                is_set: true,
                value: 'mem0_raw_secret_should_not_echo',
                group: 'auth',
                info: 'Required for cloud',
                inline: false,
                description: 'Mem0 API key',
                placeholder: 'm0-...',
                options: []
              },
              {
                key: 'mode',
                label: 'Mode',
                kind: 'select',
                is_set: true,
                value: 'cloud',
                options: [{ value: 'cloud', label: 'Cloud', description: 'Hosted' }, 'local']
              }
            ],
            setup: {
              supported: true,
              installed: false,
              command: 'pip install mem0ai',
              detail: 'Install client',
              package_name: 'mem0ai'
            }
          })
        }
        if (method === 'PUT' && pathname === '/api/memory/providers/mem0/config') {
          expect(searchParams.get('surface')).toBe('declared')
          expect(bodyJson).toEqual({ values: { api_key: 'm0-new-secret-123', mode: 'cloud' } })
          return sendJson(res, 200, { ok: true, name: 'mem0', message: 'Saved m0-new-secret-123 ok' })
        }
        if (method === 'POST' && pathname === '/api/memory/providers/mem0/setup') {
          return sendJson(res, 200, {
            ok: true,
            name: 'mem0',
            pid: 909,
            output: 'Installed with token m0-setup-secret-456',
            message: 'Setup started'
          })
        }
        return sendJson(res, 404, { detail: 'not found' })
      }

      const cfgRes = await rpc({ accountId: 'acc-1', op: 'getMemoryProviderConfig', provider: 'mem0' })
      expect(recordedRequests[0]?.search).toBe('?profile=math')
      expect(cfgRes).toEqual({
        ok: true,
        data: {
          name: 'mem0',
          label: 'Mem0 Cloud',
          docsUrl: 'https://docs.mem0.ai/guide',
          fields: [
            {
              key: 'api_key',
              label: 'API Key',
              kind: 'secret',
              value: '',
              isSet: true,
              group: 'auth',
              info: 'Required for cloud',
              inline: false,
              description: 'Mem0 API key',
              placeholder: 'm0-...',
              options: []
            },
            {
              key: 'mode',
              label: 'Mode',
              kind: 'select',
              value: 'cloud',
              isSet: true,
              options: [
                { value: 'cloud', label: 'Cloud', description: 'Hosted' },
                { value: 'local', label: 'local' }
              ]
            }
          ],
          setup: {
            supported: true,
            installed: false,
            command: 'pip install mem0ai',
            detail: 'Install client',
            packageName: 'mem0ai'
          }
        }
      })

      const saveRes = await rpc({
        accountId: 'acc-1',
        op: 'saveMemoryProviderConfig',
        provider: 'mem0',
        surface: 'declared',
        values: { api_key: 'm0-new-secret-123', mode: 'cloud' }
      }) as { ok: boolean; data: { message: string } }
      expect(saveRes.ok).toBe(true)
      expect(saveRes.data.message).not.toContain('m0-new-secret-123')
      expect(saveRes.data.message).toContain('***')

      const setupRes = await rpc({
        accountId: 'acc-1',
        op: 'setupMemoryProvider',
        provider: 'mem0',
        values: { token: 'm0-setup-secret-456' }
      }) as { ok: boolean; data: { ok: boolean; pid: number; output: string; message: string } }
      expect(setupRes.ok).toBe(true)
      expect(setupRes.data.pid).toBe(909)
      expect(setupRes.data.output).not.toContain('m0-setup-secret-456')
      expect(setupRes.data.output).toContain('***')
    })
  })

  describe('5. IPC validation (400) & API-Key mode rejections (501)', () => {
    it('rejects malformed Round 4 RPC inputs with status 400', async () => {
      const invalidPayloads: Array<Record<string, unknown>> = [
        { accountId: 'acc-1', op: 'downloadBackup', archive: '../secret.zip' },
        { accountId: 'acc-1', op: 'downloadBackup', archive: 'backup.tar.gz' },
        { accountId: 'acc-1', op: 'checkHermesUpdate', force: 'yes' },
        { accountId: 'acc-1', op: 'createWebhook', webhook: { name: '../evil' } },
        { accountId: 'acc-1', op: 'createWebhook', webhook: { name: 'ok', signature: 'slack' } },
        { accountId: 'acc-1', op: 'toggleWebhookEnabled', name: 'hook-1', enabled: 'true' },
        { accountId: 'acc-1', op: 'deleteWebhook', name: '' },
        { accountId: 'acc-1', op: 'updateProfileModel', profile: '../bad', provider: 'openai', model: 'gpt-5' },
        { accountId: 'acc-1', op: 'describeProfileAuto', overwrite: 'yes' },
        { accountId: 'acc-1', op: 'exportProfile', output: '../bad.zip' },
        { accountId: 'acc-1', op: 'importProfile', archive: '' },
        {
          accountId: 'acc-1',
          op: 'saveMoaConfig',
          config: { defaultPreset: 'a', activePreset: 'a', presets: {} }
        },
        { accountId: 'acc-1', op: 'getMemoryProviderConfig', provider: '../bad', surface: 'declared' },
        { accountId: 'acc-1', op: 'getMemoryProviderConfig', provider: 'mem0', surface: 'invalid' },
        {
          accountId: 'acc-1',
          op: 'saveMemoryProviderConfig',
          provider: 'mem0',
          values: { constructor: 'bad' }
        },
        { accountId: 'acc-1', op: 'setupMemoryProvider', provider: 'mem0', values: 'not-object' }
      ]

      for (const payload of invalidPayloads) {
        await expect(rpc(payload)).resolves.toMatchObject({ ok: false, status: 400 })
      }
    })

    it('rejects all 21 Round 4 ops with status 501 in API-Key mode', async () => {
      const apiKeyPayloads: Array<Record<string, unknown>> = [
        { accountId: 'api-key-acc', op: 'getSystemStats' },
        { accountId: 'api-key-acc', op: 'runDoctor' },
        { accountId: 'api-key-acc', op: 'runSecurityAudit' },
        { accountId: 'api-key-acc', op: 'runBackup' },
        { accountId: 'api-key-acc', op: 'downloadBackup', archive: 'backup.zip' },
        { accountId: 'api-key-acc', op: 'restartGateway' },
        { accountId: 'api-key-acc', op: 'checkHermesUpdate' },
        { accountId: 'api-key-acc', op: 'listWebhooks' },
        { accountId: 'api-key-acc', op: 'enableWebhooks' },
        { accountId: 'api-key-acc', op: 'createWebhook', webhook: { name: 'hook-1' } },
        { accountId: 'api-key-acc', op: 'toggleWebhookEnabled', name: 'hook-1', enabled: true },
        { accountId: 'api-key-acc', op: 'deleteWebhook', name: 'hook-1' },
        { accountId: 'api-key-acc', op: 'updateProfileModel', provider: 'openai', model: 'gpt-5' },
        { accountId: 'api-key-acc', op: 'describeProfileAuto' },
        { accountId: 'api-key-acc', op: 'exportProfile' },
        { accountId: 'api-key-acc', op: 'importProfile', archive: 'profile.zip' },
        { accountId: 'api-key-acc', op: 'getMoaConfig' },
        {
          accountId: 'api-key-acc',
          op: 'saveMoaConfig',
          config: {
            defaultPreset: 'p1',
            activePreset: 'p1',
            presets: { p1: { referenceModels: [], aggregator: {}, enabled: true } }
          }
        },
        { accountId: 'api-key-acc', op: 'getMemoryProviderConfig', provider: 'mem0' },
        { accountId: 'api-key-acc', op: 'saveMemoryProviderConfig', provider: 'mem0', values: { k: 'v' } },
        { accountId: 'api-key-acc', op: 'setupMemoryProvider', provider: 'mem0' }
      ]
      expect(apiKeyPayloads).toHaveLength(21)
      for (const payload of apiKeyPayloads) {
        await expect(rpc(payload)).resolves.toMatchObject({
          ok: false,
          status: 501,
          message: '当前为 API Key 模式，需要登录 Hermes Dashboard 才能使用此功能'
        })
      }
    })
  })
})
