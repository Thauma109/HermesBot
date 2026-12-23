import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { describe, expect, it, vi } from 'vitest'
import WebSocket, { WebSocketServer } from 'ws'
import {
  dashboardGet,
  dashboardRequestDetail,
  DashboardSocket,
  dashboardText,
  dashboardUploadTimeoutMs,
  FILE_MAX_DURATION_MS,
  loginDashboard,
  MAX_DASHBOARD_ERROR_DETAIL_BYTES,
  MAX_DASHBOARD_JSON_BYTES,
  MAX_DASHBOARD_TEXT_BYTES,
  normalizeDashboardUrl,
  openDashboardVoiceSocket,
  readBoundedText,
  UPLOAD_BASE_TIMEOUT_MS
} from './hermesDashboard'

describe('Dashboard password transport', () => {
  it('reports a Dashboard request deadline separately from a connection failure', async () => {
    const deadline = AbortSignal.abort(new DOMException('Fixture deadline', 'TimeoutError'))
    const timer = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline)
    const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(deadline.reason).mockRejectedValueOnce(new Error('Disconnected'))
    try {
      await expect(loginDashboard('https://hermes.example', 'fixture', 'fixture', '', fetcher))
        .rejects.toMatchObject({ status: 408 })
      await expect(loginDashboard('https://hermes.example', 'fixture', 'fixture', '', fetcher))
        .rejects.toMatchObject({ status: 0 })
    } finally {
      timer.mockRestore()
    }
  })

  it('requires HTTPS and accepts only canonical literal loopback HTTP', () => {
    expect(normalizeDashboardUrl('hermes.example.net:9443/team/')).toBe('https://hermes.example.net:9443/team')
    expect(normalizeDashboardUrl('http://127.0.0.1:9119')).toBe('http://127.0.0.1:9119')
    expect(normalizeDashboardUrl('http://[::1]:9119/')).toBe('http://[::1]:9119')
    for (const url of ['http://example.com', 'http://localhost', 'http://100.100.0.1', 'http://127.1',
      'http://2130706433', 'https://user:secret@example.com', 'https://example.com/?token=q',
      'https://example.com/#token=q', 'file:///etc/passwd', 'https://example.com/%2f']) {
      expect(() => normalizeDashboardUrl(url)).toThrow()
    }
  })

  function fixture(nextState?: string) {
    let challenge = '', state = ''
    const fn = vi.fn<typeof fetch>().mockImplementation(async (raw, init) => {
      const url = new URL(String(raw))
      expect(url.origin).toBe('https://hermes.example')
      expect(init?.redirect).toBe(url.pathname.endsWith('/authorize') ? 'manual' : 'error')
      const data = init?.body ? JSON.parse(String(init.body)) : {}
      switch (url.pathname) {
        case '/mount/api/auth/providers':
          return Response.json({ providers: [{ name: 'basic', supports_password: true }, { name: 'sso', supports_password: false }] })
        case '/mount/auth/native/authorize':
          expect(url.searchParams.get('code_challenge_method')).toBe('S256')
          expect(url.searchParams.get('provider')).toBe('basic')
          expect(url.searchParams.get('redirect_uri')).toBe('http://127.0.0.1/hermes-bot-dashboard-login')
          challenge = url.searchParams.get('code_challenge')!
          state = url.searchParams.get('state')!
          return new Response(null, { status: 302, headers: {
            'set-cookie': '__Secure-hermes_session_pkce=fake-broker; Secure; HttpOnly;',
            location: 'https://ignored.example/'
          } })
        case '/mount/auth/password-login':
          expect(data).toEqual({ username: 'test', password: '  test secret  ', provider: 'basic' })
          expect(new Headers(init?.headers).get('cookie')).toBe('__Secure-hermes_session_pkce=fake-broker')
          return Response.json({ ok: true, next: `http://127.0.0.1/hermes-bot-dashboard-login?code=temporary&state=${nextState ?? state}` })
        case '/mount/auth/native/token':
          expect(data.code).toBe('temporary')
          expect(createHash('sha256').update(data.code_verifier).digest('base64url')).toBe(challenge)
          expect(new Headers(init?.headers).get('cookie')).toBeNull()
          return Response.json({ access_token: 'test-access', refresh_token: 'test-refresh', expires_at: Date.now() / 1000 + 900 })
        default: throw new Error('Unexpected origin or route')
      }
    })
    return fn
  }

  it('uses PKCE, forwards only the flow cookie and never follows either redirect', async () => {
    const fetcher = fixture()
    const result = await loginDashboard('https://hermes.example/mount', 'test', '  test secret  ', 'math', fetcher)
    expect(result.credential).toEqual({ provider: 'basic', refreshToken: 'test-refresh', profile: 'math' })
    expect(result.access.token).toBe('test-access')
    expect(fetcher).toHaveBeenCalledTimes(4)
    expect(fetcher.mock.calls.filter(([, init]) => String(init?.body).includes('test secret'))).toHaveLength(1)
  })

  it('rejects a mismatched state before redeeming a token', async () => {
    const fetcher = fixture('invalid-callback-state')
    await expect(loginDashboard('https://hermes.example/mount', 'test', '  test secret  ', 'math', fetcher)).rejects.toThrow('无法验证')
    expect(fetcher).toHaveBeenCalledTimes(3)
  })

  it('does not transmit secrets if the input address or profile is unsafe', async () => {
    const fetcher = fixture()
    await expect(loginDashboard('http://hermes.example', 'test', '  test secret  ', 'math', fetcher)).rejects.toThrow('HTTPS')
    await expect(loginDashboard('https://hermes.example', 'test', '  test secret  ', '../math', fetcher)).rejects.toThrow('Profile')
    expect(fetcher).not.toHaveBeenCalled()
  })
})

describe('MAIN-BOUND-PERM streaming bounded text readers and WS hardening', () => {
  function chunkedStreamResponse(
    chunkSize: number,
    totalChunks: number,
    opts: { status?: number; contentType?: string; prefix?: string } = {}
  ) {
    const cancel = vi.fn()
    let produced = 0
    const payload = new Uint8Array(chunkSize).fill(0x61) // 'a'
    const prefixBytes = opts.prefix ? new TextEncoder().encode(opts.prefix) : undefined
    let sentPrefix = false
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (prefixBytes && !sentPrefix) {
          sentPrefix = true
          controller.enqueue(prefixBytes)
          return
        }
        if (produced >= totalChunks) {
          controller.close()
          return
        }
        produced += 1
        controller.enqueue(payload)
      },
      cancel
    })
    const res = new Response(stream, {
      status: opts.status ?? 200,
      headers: opts.contentType ? { 'content-type': opts.contentType } : {}
    })
    return { res, cancel, getProduced: () => produced }
  }

  it('aborts chunked responses without Content-Length immediately upon exceeding maxBytes and falls back when res.body is absent', async () => {
    const { res, cancel, getProduced } = chunkedStreamResponse(1024, 100)
    await expect(readBoundedText(res, 2500, 'too big')).rejects.toMatchObject({
      status: 413,
      code: 'response-too-large',
      message: 'too big'
    })
    expect(cancel).toHaveBeenCalledOnce()
    // Stopped immediately on the 3rd chunk (3072 > 2500), never buffering all 100 chunks.
    expect(getProduced()).toBeLessThanOrEqual(4)

    // Mock Response fallback when res.body is undefined
    const mockRes = {
      headers: new Headers(),
      body: undefined,
      text: async () => 'hello world'
    } as unknown as Response
    expect(await readBoundedText(mockRes, 100)).toBe('hello world')
    await expect(readBoundedText(mockRes, 5, 'mock too big')).rejects.toMatchObject({
      status: 413,
      message: 'mock too big'
    })
  })

  it('enforces 64 KiB streaming cap in extractJsonErrorDetail, 20 MiB in dashboardText, and 64 MiB in parseResponse', async () => {
    // 1. extractJsonErrorDetail: chunked 400 JSON > 64 KiB cancels stream and falls back cleanly
    const errStream = chunkedStreamResponse(16 * 1024, 10, {
      status: 400,
      contentType: 'application/json',
      prefix: '{"detail":"'
    })
    await expect(
      dashboardRequestDetail('https://hermes.example', 'tok', '/api/test', 'POST', {}, async () => errStream.res)
    ).rejects.toMatchObject({
      status: 400,
      message: 'Hermes Dashboard 请求失败（HTTP 400）'
    })
    expect(errStream.cancel).toHaveBeenCalledOnce()
    expect(errStream.getProduced()).toBeLessThan(10)
    expect(MAX_DASHBOARD_ERROR_DETAIL_BYTES).toBe(64 * 1024)

    // 2. dashboardText: chunked text > 20 MiB without Content-Length cancels stream cleanly
    const textStream = chunkedStreamResponse(4 * 1024 * 1024, 10, {
      status: 200,
      contentType: 'text/plain'
    })
    await expect(
      dashboardText('https://hermes.example', 'tok', '/api/export', async () => textStream.res)
    ).rejects.toMatchObject({
      status: 413,
      message: '导出内容超过大小上限'
    })
    expect(textStream.cancel).toHaveBeenCalledOnce()
    expect(textStream.getProduced()).toBeLessThan(10)
    expect(MAX_DASHBOARD_TEXT_BYTES).toBe(20 * 1024 * 1024)

    // 3. parseResponse (via dashboardGet): chunked JSON > 64 MiB without Content-Length cancels stream cleanly
    const jsonStream = chunkedStreamResponse(16 * 1024 * 1024, 8, {
      status: 200,
      contentType: 'application/json',
      prefix: '{"data":"'
    })
    await expect(
      dashboardGet('https://hermes.example', 'tok', '/api/big', async () => jsonStream.res)
    ).rejects.toMatchObject({
      status: 413,
      code: 'response-too-large'
    })
    expect(jsonStream.cancel).toHaveBeenCalledOnce()
    expect(jsonStream.getProduced()).toBeLessThan(8)
    expect(MAX_DASHBOARD_JSON_BYTES).toBe(64 * 1024 * 1024)
  })

  it('keeps a fallback error listener on opened voice sockets and handles errors during connect/terminate without uncaught throw', async () => {
    const server = createServer()
    const wss = new WebSocketServer({ server, path: '/api/audio/transcribe-stream' })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const addr = server.address()
      if (!addr || typeof addr === 'string') throw new Error('Missing server address')
      const ws = await openDashboardVoiceSocket(`http://127.0.0.1:${addr.port}`, 'tok')
      expect(ws.listenerCount('error')).toBeGreaterThanOrEqual(1)
      // Emitting an error immediately after open (before caller binds its own listener) must not throw unhandled.
      expect(() => ws.emit('error', new Error('transient post-open error'))).not.toThrow()
      ws.terminate()
    } finally {
      wss.close()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }

    // Connection refused / error path should also never throw an unhandled error event when terminating
    const closedServer = createServer()
    await new Promise<void>(resolve => closedServer.listen(0, '127.0.0.1', resolve))
    const closedPort = (closedServer.address() as { port: number }).port
    await new Promise<void>(resolve => closedServer.close(() => resolve()))
    await expect(openDashboardVoiceSocket(`http://127.0.0.1:${closedPort}`, 'tok'))
      .rejects.toMatchObject({ code: 'connect-failed' })
  })

  it('redacts ws ticket in DashboardSocket.connect errors even when echoed raw or in query string', async () => {
    const secretTicket = 'ws_ticket_super_secret_987654321'
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(
      Response.json({ ticket: secretTicket })
    )
    const closedServer = createServer()
    await new Promise<void>(resolve => closedServer.listen(0, '127.0.0.1', resolve))
    const port = (closedServer.address() as { port: number }).port
    await new Promise<void>(resolve => closedServer.close(() => resolve()))

    const origEmit = WebSocket.prototype.emit
    const emitSpy = vi.spyOn(WebSocket.prototype, 'emit').mockImplementation(function (this: WebSocket, event, ...args) {
      if (event === 'error') {
        const forged = new Error(`connect failed for ws://127.0.0.1:${port}/api/ws?ticket=${secretTicket} raw=${secretTicket}`)
        return origEmit.call(this, event, forged)
      }
      return origEmit.call(this, event, ...args)
    })
    try {
      await expect(DashboardSocket.connect(`http://127.0.0.1:${port}`, 'tok', fetcher))
        .rejects.toSatisfy((err: unknown) => {
          const msg = (err as Error).message
          expect(msg).not.toContain(secretTicket)
          expect(msg).toContain('***')
          return true
        })
    } finally {
      emitSpy.mockRestore()
    }
  })

  it('scales attachment upload timeout dynamically with file size and caps at FILE_MAX_DURATION_MS', () => {
    expect(dashboardUploadTimeoutMs(0)).toBe(UPLOAD_BASE_TIMEOUT_MS)
    expect(dashboardUploadTimeoutMs(1024 * 1024)).toBe(UPLOAD_BASE_TIMEOUT_MS)
    const twentyOneMb = 21 * 1024 * 1024
    expect(dashboardUploadTimeoutMs(twentyOneMb)).toBeGreaterThan(360_000)
    expect(dashboardUploadTimeoutMs(twentyOneMb)).toBeLessThan(FILE_MAX_DURATION_MS)
    expect(dashboardUploadTimeoutMs(100 * 1024 * 1024)).toBe(FILE_MAX_DURATION_MS)
  })

  it('keeps DashboardSocket open while buffered outbound data is draining and tolerates a single missed pong', async () => {
    vi.useFakeTimers()
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>()
    let buffered = 16 * 1024 * 1024
    const fakeWs = {
      readyState: WebSocket.OPEN,
      get bufferedAmount() { return buffered },
      ping: vi.fn(),
      terminate: vi.fn(),
      send: vi.fn(),
      on(event: string, fn: (...args: unknown[]) => void) {
        if (!listeners.has(event)) listeners.set(event, new Set())
        listeners.get(event)!.add(fn)
        return fakeWs
      },
      once(event: string, fn: (...args: unknown[]) => void) {
        const wrapped = (...args: unknown[]) => {
          listeners.get(event)?.delete(wrapped)
          fn(...args)
        }
        return fakeWs.on(event, wrapped)
      },
      off(event: string, fn: (...args: unknown[]) => void) {
        listeners.get(event)?.delete(fn)
        return fakeWs
      },
      emit(event: string, ...args: unknown[]) {
        for (const fn of [...(listeners.get(event) ?? [])]) fn(...args)
      }
    }
    const Ctor = DashboardSocket as unknown as new (ws: unknown, baseUrl?: string) => DashboardSocket
    const sock = new Ctor(fakeWs, 'https://hermes.example')
    try {
      // While large upload is still draining (bufferedAmount > 0), heartbeat must not kill the socket.
      await vi.advanceTimersByTimeAsync(75_000)
      expect(sock.isOpen).toBe(true)
      expect(fakeWs.ping).not.toHaveBeenCalled()
      expect(fakeWs.terminate).not.toHaveBeenCalled()

      // Once outbound buffer drains, a single missed pong must not close the socket.
      buffered = 0
      await vi.advanceTimersByTimeAsync(25_000) // t=100s: ping #1
      expect(fakeWs.ping).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(10_000) // t=110s: miss #1
      expect(sock.isOpen).toBe(true)
      expect(fakeWs.terminate).not.toHaveBeenCalled()

      // Receiving a pong resets the missed counter so another isolated miss still survives.
      fakeWs.emit('pong')
      await vi.advanceTimersByTimeAsync(15_000) // t=125s: ping #2
      expect(fakeWs.ping).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(10_000) // t=135s: miss #1 after reset
      expect(sock.isOpen).toBe(true)

      // Two consecutive missed pongs close the dead socket cleanly.
      await vi.advanceTimersByTimeAsync(15_000) // t=150s: ping #3
      expect(fakeWs.ping).toHaveBeenCalledTimes(3)
      await vi.advanceTimersByTimeAsync(10_000) // t=160s: miss #2 -> close
      expect(sock.isOpen).toBe(false)
      expect(fakeWs.terminate).toHaveBeenCalledTimes(1)
    } finally {
      sock.close()
      vi.useRealTimers()
    }
  })
})
