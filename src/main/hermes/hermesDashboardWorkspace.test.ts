import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import WebSocket from 'ws'
import * as hermesDashboard from './hermesDashboard'
import { clearDashboardState, setDashboardAccess } from './hermesDashboardAccount'
import { startDashboardVoiceStream } from './hermesDashboardWorkspace'
import { getHermesAccountRevision, saveHermesAccount } from './hermesStore'

const mock = vi.hoisted(() => ({ dir: '' }))

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => mock.dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (v: string) => Buffer.from(v),
    decryptString: (v: Buffer) => v.toString()
  }
}))

class FakeVoiceSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN
  bufferedAmount = 0
  terminated = false
  sent: unknown[] = []
  send(data: unknown) {
    this.sent.push(data)
  }
  close() {
    this.readyState = WebSocket.CLOSED
  }
  terminate() {
    this.terminated = true
    this.readyState = WebSocket.CLOSED
    // Simulate ws emitting an error when terminated early.
    this.emit('error', new Error('terminated during handoff'))
  }
}

describe('startDashboardVoiceStream error listener safety', () => {
  beforeEach(async () => {
    mock.dir = await mkdtemp(join(tmpdir(), 'hermes-voice-ws-'))
    clearDashboardState('*')
    await saveHermesAccount({
      accountId: 'acc-voice',
      baseUrl: 'https://dash.example',
      dashboardAuth: { provider: 'basic', refreshToken: 'rt-1', profile: 'default' },
      expectedRevision: getHermesAccountRevision('acc-voice')
    })
    setDashboardAccess('acc-voice', { token: 'tok-1', expiresAt: Date.now() + 60_000 })
  })

  afterEach(async () => {
    clearDashboardState('*')
    vi.restoreAllMocks()
    await rm(mock.dir, { recursive: true, force: true })
  })

  it('attaches an error listener before early ws.terminate() when login changes or socket is replaced', async () => {
    // 1. Socket returned not OPEN triggers immediate early terminate without unhandled error throw
    const closingSock = new FakeVoiceSocket()
    closingSock.readyState = WebSocket.CLOSING
    vi.spyOn(hermesDashboard, 'openDashboardVoiceSocket').mockResolvedValueOnce(closingSock as unknown as WebSocket)
    await expect(startDashboardVoiceStream('acc-voice', 'stream-early', 16000)).resolves.toEqual({
      active: false,
      reason: 'login-changed'
    })
    expect(closingSock.terminated).toBe(true)

    // 2. Out-of-order concurrent start where older handshake finishes second triggers early terminate safely
    let resolveFirst!: (ws: WebSocket) => void
    const firstPromise = new Promise<WebSocket>(resolve => { resolveFirst = resolve })
    const secondSock = new FakeVoiceSocket()
    const firstSock = new FakeVoiceSocket()
    vi.spyOn(hermesDashboard, 'openDashboardVoiceSocket')
      .mockReturnValueOnce(firstPromise)
      .mockResolvedValueOnce(secondSock as unknown as WebSocket)

    const p1 = startDashboardVoiceStream('acc-voice', 'stream-race', 16000)
    const p2 = startDashboardVoiceStream('acc-voice', 'stream-race', 16000)
    await expect(p2).resolves.toEqual({ active: true })
    resolveFirst(firstSock as unknown as WebSocket)
    await expect(p1).resolves.toEqual({ active: false, reason: 'replaced' })
    expect(firstSock.terminated).toBe(true)
  })
})
