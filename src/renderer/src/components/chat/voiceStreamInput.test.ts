import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HermesVoiceTranscriptEvent } from '@shared/ipc'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import type { Bot, BotAccount } from '@/types'
import { Composer } from './Composer'
import { composerDrafts } from './composerDrafts'
import { downsampleFloat32, encodeWavBlob, float32ToInt16Pcm, useVoiceInput } from './useVoiceInput'

vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof React>()
  const useSyncExternalStore: typeof react.useSyncExternalStore = (_, snapshot) => snapshot()
  return { ...react, default: { ...react, useSyncExternalStore }, useSyncExternalStore }
})

vi.mock('@/store/botStore', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/botStore')>()
  const current = real.useBotStore.getState
  return {
    ...real,
    useBotStore: Object.assign(<T,>(select: (s: ReturnType<typeof current>) => T) => select(current()), real.useBotStore)
  }
})

const voiceBot: Bot = {
  id: 'voice-bot',
  name: 'Voice Bot',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g',
  accountIds: ['acc-1'],
  activeAccountId: 'acc-1',
  activeSessionId: 'sess-1',
  hermesFace: {
    profile: 'default',
    group: 'g',
    title: 'Voice Bot',
    shape: 'round',
    color: 'ink',
    animated: true
  },
  memory: [],
  notes: '',
  createdAt: 0,
  unread: 0
}

const voiceAccount: BotAccount = {
  id: 'acc-1',
  platformId: 'hermes',
  displayName: 'Acc',
  handle: '',
  status: 'online'
}

describe('voice streaming PCM helpers & Composer partial preview', () => {
  afterEach(() => {
    composerDrafts.clear()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('converts Float32 audio to clamped s16le Int16 PCM and downsamples cleanly', () => {
    const pcm = float32ToInt16Pcm(new Float32Array([-1.5, -1, 0, 0.5, 1, 2]))
    expect(Array.from(pcm)).toEqual([-32768, -32768, 0, 16384, 32767, 32767])

    const downsampled = downsampleFloat32(new Float32Array([0, 0.25, 0.5, 0.75, 1, 1]), 48000, 16000)
    expect(downsampled.length).toBe(2)
    expect(downsampled[0]).toBeCloseTo(0)
    expect(downsampled[1]).toBeCloseTo(0.75)
  })

  it('encodes valid RIFF/WAVE mono 16-bit PCM Blob', async () => {
    const chunk = new Int16Array([100, -100, 200, -200])
    const blob = encodeWavBlob([chunk], 16000)
    expect(blob.type).toBe('audio/wav')
    expect(blob.size).toBe(44 + 8)
    const bytes = new Uint8Array(await blob.arrayBuffer())
    expect(String.fromCharCode(...bytes.slice(0, 4))).toBe('RIFF')
    expect(String.fromCharCode(...bytes.slice(8, 12))).toBe('WAVE')
    const view = new DataView(bytes.buffer)
    expect(view.getUint32(24, true)).toBe(16000)
    expect(view.getUint16(34, true)).toBe(16)
    expect(view.getUint32(40, true)).toBe(8)
  })

  it('renders partial transcript preview above Composer only while actively recording and non-empty', () => {
    const idleHtml = renderToStaticMarkup(
      React.createElement(Composer, {
        bot: voiceBot,
        account: voiceAccount,
        onSend: vi.fn(),
        onConnect: vi.fn()
      })
    )
    expect(idleHtml).not.toContain('data-voice-partial')
    expect(idleHtml).not.toContain('实时识别：')
  })

  function setupVoice() {
    const readBlobs: Blob[] = []
    let transcriptListener: ((event: HermesVoiceTranscriptEvent) => void) | undefined
    const sendVoiceChunk = vi.fn()
    const rpcCalls: Array<{ op: string; [k: string]: unknown }> = []
    const started = { ok: true, data: { active: true } }
    let startResult: unknown = started
    const transcribed = { ok: true, data: { transcript: '兜底结果' } }
    let transcribeResult: unknown = transcribed

    const rpc = vi.fn(async (req: { op: string; [k: string]: unknown }) => {
      rpcCalls.push(req)
      if (req.op === 'startVoiceTranscribeStream') {
        const result = startResult
        startResult = started
        return result
      }
      if (req.op === 'finishVoiceTranscribeStream') return { ok: true, data: { transcript: '流式结果' } }
      if (req.op === 'transcribeAudio') return transcribeResult
      if (req.op === 'cancelVoiceTranscribeStream') return { ok: true, data: { cancelled: true } }
      return { ok: true, data: {} }
    })

    class FakeMediaRecorder {
      static isTypeSupported = () => true
      state = 'inactive'
      mimeType = 'audio/webm'
      ondataavailable: ((e: { data: Blob }) => void) | null = null
      onstop: (() => void) | null = null
      onerror: (() => void) | null = null
      start() { this.state = 'recording' }
      stop() {
        this.state = 'inactive'
        this.ondataavailable?.({ data: new Blob([new Uint8Array([1, 2, 3])], { type: 'audio/webm' }) })
        this.onstop?.()
      }
    }

    let audioProcessCb: ((e: { inputBuffer: { getChannelData: (n: number) => Float32Array } }) => void) | undefined
    class FakeAudioContext {
      sampleRate = 16000
      state = 'running'
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() })
      createGain = () => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() })
      createScriptProcessor = () => ({
        set onaudioprocess(fn: typeof audioProcessCb) { audioProcessCb = fn },
        connect: vi.fn(),
        disconnect: vi.fn()
      })
      close = vi.fn(async () => { this.state = 'closed' })
    }

    vi.stubGlobal('MediaRecorder', FakeMediaRecorder)
    vi.stubGlobal('FileReader', class {
      result = 'data:audio/webm;base64,AQID'
      onload: (() => void) | null = null
      onerror: (() => void) | null = null
      readAsDataURL(blob: Blob) {
        readBlobs.push(blob)
        this.onload?.()
      }
    })
    vi.stubGlobal('requestAnimationFrame', (fn: () => void) => { fn(); return 1 })
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] }))
      }
    })
    const transcriptUnsubscribe = vi.fn(() => { transcriptListener = undefined })
    vi.stubGlobal('window', {
      AudioContext: FakeAudioContext,
      electron: {
        hermes: {
          rpc,
          sendVoiceChunk,
          onVoiceTranscript: (listener: typeof transcriptListener) => {
            transcriptListener = listener
            return transcriptUnsubscribe
          }
        }
      }
    })

    const onTranscript = vi.fn()
    const onNotice = vi.fn()

    // Use a minimal React hook harness for useVoiceInput
    let stateSlot = 0
    const states: unknown[] = []
    const refs: Array<{ current: unknown }> = []
    let refSlot = 0

    vi.spyOn(React, 'useState').mockImplementation(((init: unknown) => {
      const idx = stateSlot++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? (init as () => unknown)() : init
      const setter = (next: unknown) => {
        states[idx] = typeof next === 'function' ? (next as (p: unknown) => unknown)(states[idx]) : next
      }
      return [states[idx], setter]
    }) as typeof React.useState)
    vi.spyOn(React, 'useRef').mockImplementation(((init: unknown) => {
      const idx = refSlot++
      if (!(idx in refs)) refs[idx] = { current: init }
      return refs[idx]!
    }) as typeof React.useRef)
    const insertion = { current: null as number | null }
    const textareaRef: React.RefObject<HTMLTextAreaElement | null> = { current: null }
    let viewKey = 'voice-bot:acc-1:sess-1'
    let scope: string | undefined = viewKey
    let effectSlot = 0
    const effects: { deps?: React.DependencyList; cleanup?: () => void }[] = []
    const runEffect: typeof React.useEffect = (effect, deps) => {
      const index = effectSlot++
      const previous = effects[index]
      if (previous && deps && previous.deps?.every((dep, i) => dep === deps[i])) return
      previous?.cleanup?.()
      effects[index] = { deps, cleanup: effect() || undefined }
    }
    vi.spyOn(React, 'useEffect').mockImplementation(() => {}) // Ignore the elapsed recording timer.
    vi.spyOn(React, 'useLayoutEffect').mockImplementation(runEffect)

    const renderHook = () => {
      effectSlot = 0
      stateSlot = 0
      refSlot = 0
      return useVoiceInput({
        viewKey,
        getDraftScope: () => scope,
        accountId: 'acc-1',
        textLength: 0,
        textareaRef,
        insertion,
        onTranscript,
        onNotice
      })
    }

    return {
      renderHook, onNotice, onTranscript, rpcCalls, sendVoiceChunk, transcriptUnsubscribe, readBlobs, insertion, textareaRef,
      adopt(key?: string) { scope = key },
      switchView(key: string) { viewKey = key; scope = key },
      unmount() { effects[0]?.cleanup?.() },
      delayTranscription() {
        let resolve!: (result: unknown) => void
        transcribeResult = new Promise(done => { resolve = done })
        return (ok = true) => resolve(ok ? transcribed : { ok: false, message: '失败' })
      },
      listener: () => transcriptListener,
      sendSamples(count: number) {
        audioProcessCb?.({ inputBuffer: { getChannelData: () => new Float32Array(count).fill(0.25) } })
      },
      delayStart() {
        let resolve!: (data: typeof started) => void
        startResult = new Promise<typeof started>(done => { resolve = done })
        return () => resolve(started)
      },
      refuseStart() { startResult = { ok: true, data: { active: false, reason: 'dashboard-required' } } },
      failTranscription(fail: boolean) { transcribeResult = fail ? { ok: false, message: '失败' } : transcribed }
    }
  }

  const settle = () => new Promise<void>(done => setTimeout(done, 0))

  it.each(['denied', 'cancelled'])('retains the previous failed recording if reopening the microphone is %s', async outcome => {
    const voice = setupVoice()
    voice.refuseStart()
    voice.failTranscription(true)
    await voice.renderHook().toggleVoiceInput()
    await voice.renderHook().toggleVoiceInput()
    await settle()
    const failed = voice.renderHook().retryAudio
    expect(failed?.size).toBeGreaterThan(0)
    voice.insertion.current = 3
    let reject!: (reason: Error) => void
    vi.mocked(navigator.mediaDevices.getUserMedia).mockReturnValueOnce(new Promise<MediaStream>((_, fail) => { reject = fail }))
    const opening = voice.renderHook().toggleVoiceInput()
    expect(voice.renderHook().openingMic).toBe(true)
    if (outcome === 'cancelled') voice.renderHook().cancelVoice()
    reject(new DOMException('offline', 'NotFoundError'))
    await opening
    expect(voice.insertion.current).toBe(3)
    expect(voice.renderHook().retryAudio).toBe(failed)
    voice.failTranscription(false)
    voice.renderHook().retryTranscription()
    await settle()
    expect(voice.readBlobs[1]).toBe(failed)
    expect(voice.onTranscript).toHaveBeenCalledTimes(1)
  })

  it.each(['permission', 'recording'])('follows edits around the selected text during %s', async when => {
    const voice = setupVoice()
    const field = { value: '甲乙', selectionStart: 1, selectionEnd: 2 }
    voice.textareaRef.current = field as HTMLTextAreaElement
    const opening = voice.renderHook().toggleVoiceInput()
    if (when === 'recording') await opening
    else expect(voice.renderHook().openingMic).toBe(true)
    const edit = (next: string) => {
      voice.renderHook().trackDraftEdit(field.value, next)
      field.value = next
      composerDrafts.set('voice-bot:acc-1:sess-1', next)
    }
    edit('😀甲乙')
    edit('😀甲乙丙')
    await opening
    await voice.renderHook().toggleVoiceInput()
    await settle()
    expect(voice.onTranscript).toHaveBeenCalledWith('😀甲流式结果乙丙')
  })

  it('never splits a surrogate pair at a stale UTF-16 selection offset', async () => {
    const voice = setupVoice()
    voice.textareaRef.current = { value: '😀', selectionStart: 1 } as HTMLTextAreaElement
    composerDrafts.set('voice-bot:acc-1:sess-1', '😀')
    await voice.renderHook().toggleVoiceInput()
    await voice.renderHook().toggleVoiceInput()
    await settle()
    expect(voice.onTranscript).toHaveBeenCalledWith('😀流式结果')
  })

  it('does not revive the old insertion point after sending while permission is pending', async () => {
    const voice = setupVoice()
    voice.textareaRef.current = { selectionStart: 1 } as HTMLTextAreaElement
    const opening = voice.renderHook().toggleVoiceInput()
    voice.renderHook().clearInsertion()
    composerDrafts.set('voice-bot:acc-1:sess-1', '下一条')
    await opening
    await voice.renderHook().toggleVoiceInput()
    await settle()
    expect(voice.onTranscript).toHaveBeenCalledWith('下一条流式结果')
  })

  it('keeps the edited retry position when a new microphone request is cancelled', async () => {
    const voice = setupVoice()
    voice.refuseStart()
    voice.failTranscription(true)
    voice.textareaRef.current = { selectionStart: 1 } as HTMLTextAreaElement
    await voice.renderHook().toggleVoiceInput()
    await voice.renderHook().toggleVoiceInput()
    await settle()
    voice.textareaRef.current = { selectionStart: 0 } as HTMLTextAreaElement
    const opening = voice.renderHook().toggleVoiceInput()
    voice.renderHook().trackDraftEdit('甲乙', '😀甲乙')
    composerDrafts.set('voice-bot:acc-1:sess-1', '😀甲乙')
    voice.renderHook().cancelVoice()
    await opening
    voice.failTranscription(false)
    voice.renderHook().retryTranscription()
    await settle()
    expect(voice.onTranscript).toHaveBeenCalledWith('😀甲兜底结果乙')
  })

  it('discards a pending microphone selection after a view switch', async () => {
    const voice = setupVoice()
    const stop = vi.fn()
    vi.mocked(navigator.mediaDevices.getUserMedia).mockResolvedValueOnce({ getTracks: () => [{ stop }] } as unknown as MediaStream)
    const opening = voice.renderHook().toggleVoiceInput()
    voice.switchView('other')
    voice.renderHook()
    await opening
    expect(stop).toHaveBeenCalledOnce()
    expect(voice.renderHook().voiceControlsActive).toBe(false)
    expect(voice.rpcCalls).toHaveLength(0)
  })

  it('keeps an active stream and insertion point while the draft acquires its permanent ID', async () => {
    const voice = setupVoice()
    await voice.renderHook().toggleVoiceInput()
    voice.insertion.current = 1
    composerDrafts.set('saved', '前后')
    voice.adopt('saved')
    voice.renderHook()
    expect(voice.renderHook().recording).toBe(true)
    await voice.renderHook().toggleVoiceInput()
    await settle()
    expect(voice.onTranscript).toHaveBeenCalledWith('前流式结果后')
    expect([...composerDrafts]).toEqual([['saved', '前流式结果后']])
    expect(voice.rpcCalls.map(c => c.op)).toEqual(['startVoiceTranscribeStream', 'finishVoiceTranscribeStream'])
  })

  it('sets the caret only when the committed textarea contains the inserted transcript', async () => {
    const voice = setupVoice()
    const field = { value: '前后', selectionStart: 1, focus: vi.fn(), setSelectionRange: vi.fn() }
    voice.textareaRef.current = field as unknown as HTMLTextAreaElement
    await voice.renderHook().toggleVoiceInput()
    voice.adopt('saved')
    composerDrafts.set('saved', field.value)
    await voice.renderHook().toggleVoiceInput()
    await settle()
    // An intervening render can still show the old value while React processes the transcript.
    voice.renderHook()
    expect(field.setSelectionRange).not.toHaveBeenCalled()
    field.value = '前流式结果后'
    voice.renderHook()
    expect(field.setSelectionRange).toHaveBeenCalledWith(5, 5)
    voice.renderHook()
    expect(field.focus).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])('uses the latest draft for a delayed fallback response before the next render (ok=%s)', async ok => {
    const voice = setupVoice()
    voice.refuseStart()
    const release = voice.delayTranscription()
    await voice.renderHook().toggleVoiceInput()
    await voice.renderHook().toggleVoiceInput()
    await settle()
    voice.insertion.current = null // Sending the original message clears its insertion point.
    voice.adopt('assigned')
    composerDrafts.set('assigned', '下一句')
    release(ok)
    await settle()
    if (!ok) {
      expect(voice.onNotice).toHaveBeenCalledWith({ scope: 'assigned', text: '失败', error: true })
      voice.renderHook()
      expect(voice.renderHook().retryAudio).toBe(voice.readBlobs[0])
      voice.failTranscription(false)
      voice.renderHook().retryTranscription()
      await settle()
      expect(voice.readBlobs[1]).toBe(voice.readBlobs[0])
    }
    expect([...composerDrafts]).toEqual([['assigned', '下一句兜底结果']])
  })

  it.each(['switch', 'discard', 'unmount', 'stale'])('ignores delayed dictation after %s', async action => {
    const voice = setupVoice()
    voice.refuseStart()
    const release = voice.delayTranscription()
    await voice.renderHook().toggleVoiceInput()
    await voice.renderHook().toggleVoiceInput()
    await settle()
    if (action === 'switch') {
      voice.switchView('other')
      voice.renderHook()
    } else if (action === 'unmount') voice.unmount()
    else if (action === 'discard') voice.renderHook().cancelVoice()
    else voice.adopt(undefined)
    release()
    await settle()
    expect(voice.onTranscript).not.toHaveBeenCalled()
    expect(composerDrafts.size).toBe(0)
  })

  it('runs streaming STT lifecycle and keeps partial results out of the draft', async () => {
    const { renderHook, rpcCalls, sendVoiceChunk, sendSamples, listener, onTranscript } = setupVoice()
    await renderHook().toggleVoiceInput()
    expect(renderHook()).toMatchObject({ openingMic: false, recording: true })
    const streamId = rpcCalls.find(c => c.op === 'startVoiceTranscribeStream')?.streamId as string
    expect(streamId).toBeTruthy()

    sendSamples(2000)
    expect(sendVoiceChunk).toHaveBeenCalledWith(expect.objectContaining({ accountId: 'acc-1', streamId }))
    listener()?.({ accountId: 'acc-1', streamId, kind: 'partial', text: '正在识别的片段' })
    expect(renderHook().partialTranscript).toBe('正在识别的片段')
    expect(composerDrafts.get('voice-bot:acc-1:sess-1')).toBeUndefined()

    await renderHook().toggleVoiceInput()
    await settle()
    expect(renderHook()).toMatchObject({ recording: false, transcribing: false, partialTranscript: '' })
    expect(onTranscript).toHaveBeenCalledWith('流式结果')
    expect(rpcCalls.some(c => c.op === 'transcribeAudio')).toBe(false)
  })

  it('falls back cleanly on stream refusal', async () => {
    const { renderHook, rpcCalls, refuseStart, onTranscript } = setupVoice()
    refuseStart()
    await renderHook().toggleVoiceInput()
    expect(renderHook().recording).toBe(true)
    await renderHook().toggleVoiceInput()
    await settle()
    expect(onTranscript).toHaveBeenCalledWith('兜底结果')
    expect(rpcCalls.some(c => c.op === 'transcribeAudio')).toBe(true)
    expect(renderHook().retryAudio).toBeNull()
  })

  it('unsubscribes and cancels an active stream when dropping a recording', async () => {
    const { renderHook, rpcCalls, transcriptUnsubscribe, listener } = setupVoice()
    await renderHook().toggleVoiceInput()
    expect(renderHook().recording).toBe(true)
    expect(listener()).toBeDefined()
    renderHook().cancelVoice()
    expect(transcriptUnsubscribe).toHaveBeenCalledTimes(1)
    expect(listener()).toBeUndefined()
    expect(renderHook()).toMatchObject({ recording: false, partialTranscript: '' })
    expect(rpcCalls.some(c => c.op === 'cancelVoiceTranscribeStream')).toBe(true)
  })

  it('preserves all 64 buffered chunks and subsequent live audio at the limit', async () => {
    const { renderHook, delayStart, sendSamples, sendVoiceChunk, onTranscript, rpcCalls } = setupVoice()
    const open = delayStart()
    await renderHook().toggleVoiceInput()
    sendSamples(64 * 1920)
    expect(sendVoiceChunk).not.toHaveBeenCalled()
    open()
    await settle()
    sendSamples(1920)
    await renderHook().toggleVoiceInput()
    await settle()
    expect(sendVoiceChunk).toHaveBeenCalledTimes(65)
    expect(rpcCalls.map(c => c.op)).toEqual(['startVoiceTranscribeStream', 'finishVoiceTranscribeStream'])
    expect(onTranscript).toHaveBeenCalledWith('流式结果')
  })

  it('cancels on the 65th pending chunk and transcribes the entire WAV including later audio', async () => {
    const { renderHook, delayStart, sendSamples, sendVoiceChunk, onTranscript, rpcCalls, readBlobs } = setupVoice()
    vi.stubGlobal('MediaRecorder', undefined)
    const open = delayStart()
    await renderHook().toggleVoiceInput()
    sendSamples(65 * 1920)
    open()
    await settle()
    sendSamples(1920 + 53)
    await renderHook().toggleVoiceInput()
    await settle()
    expect(sendVoiceChunk).not.toHaveBeenCalled()
    expect(rpcCalls.map(c => c.op)).toEqual(['startVoiceTranscribeStream', 'cancelVoiceTranscribeStream', 'transcribeAudio'])
    expect(readBlobs[0]).toMatchObject({ type: 'audio/wav', size: 44 + 2 * (66 * 1920 + 53) })
    expect(onTranscript).toHaveBeenCalledWith('兜底结果')
  })

  it('falls back immediately on overflow during stop and retries the same complete recording', async () => {
    const voice = setupVoice()
    const open = voice.delayStart()
    voice.failTranscription(true)
    await voice.renderHook().toggleVoiceInput()
    voice.sendSamples(64 * 1920 + 1)
    await voice.renderHook().toggleVoiceInput()
    await settle()
    const failed = voice.renderHook()
    expect(failed.retryAudio).toBeInstanceOf(Blob)
    expect(failed.transcribing).toBe(false)
    expect(voice.onTranscript).not.toHaveBeenCalled()
    voice.failTranscription(false)
    failed.retryTranscription()
    open()
    await settle()
    expect(voice.readBlobs).toHaveLength(2)
    expect(voice.readBlobs[0]).toBe(failed.retryAudio)
    expect(voice.readBlobs[1]).toBe(failed.retryAudio)
    expect(voice.sendVoiceChunk).not.toHaveBeenCalled()
    expect(voice.rpcCalls.filter(c => c.op === 'cancelVoiceTranscribeStream')).toHaveLength(1)
    expect(voice.onTranscript).toHaveBeenCalledTimes(1)
    expect(voice.onTranscript).toHaveBeenCalledWith('兜底结果')
  })

  it.each([1, 65])('cancels a discarded stream with %i chunks after it opens without affecting the next recording', async chunks => {
    const voice = setupVoice()
    const open = voice.delayStart()
    await voice.renderHook().toggleVoiceInput()
    const discarded = voice.rpcCalls[0]!.streamId
    voice.sendSamples(chunks * 1920)
    voice.renderHook().cancelVoice()
    await voice.renderHook().toggleVoiceInput()
    const next = voice.rpcCalls.at(-1)!.streamId
    expect(voice.rpcCalls.map(c => c.op)).toEqual(['startVoiceTranscribeStream', 'startVoiceTranscribeStream'])
    open()
    await settle()
    expect(voice.rpcCalls.at(-1)).toMatchObject({ op: 'cancelVoiceTranscribeStream', streamId: discarded })
    expect(voice.listener()).toBeDefined()
    voice.sendSamples(1920)
    expect(voice.sendVoiceChunk).toHaveBeenCalledTimes(1)
    expect(voice.sendVoiceChunk).toHaveBeenCalledWith(expect.objectContaining({ streamId: next }))
    await voice.renderHook().toggleVoiceInput()
    await settle()
    expect(voice.rpcCalls.at(-1)).toMatchObject({ op: 'finishVoiceTranscribeStream', streamId: next })
    expect(voice.onTranscript).toHaveBeenCalledTimes(1)
    expect(voice.onTranscript).toHaveBeenCalledWith('流式结果')
  })

  it('invalidates active voice recording, retryAudio, and late transcripts when gateway login changes', async () => {
    const voice = setupVoice()
    voice.refuseStart()
    const release = voice.delayTranscription()
    await voice.renderHook().toggleVoiceInput()
    await voice.renderHook().toggleVoiceInput()
    await settle()

    invalidateHermesLogin(['acc-1'])
    voice.renderHook()
    release(true)
    await settle()

    expect(voice.onTranscript).not.toHaveBeenCalled()
    expect(voice.renderHook().retryAudio).toBeNull()
    expect(voice.renderHook().transcribing).toBe(false)
    expect(composerDrafts.size).toBe(0)
  })

  it('closes AudioContext and disconnects nodes when audio capture setup throws', async () => {
    const voice = setupVoice()
    const sourceDisconnect = vi.fn()
    const close = vi.fn(async () => {})
    class ThrowingAudioContext {
      sampleRate = 16000
      state = 'running'
      createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: sourceDisconnect })
      createGain = () => { throw new Error('gain setup failed') }
      close = close
    }
    ;(window as unknown as { AudioContext: unknown }).AudioContext = ThrowingAudioContext

    await voice.renderHook().toggleVoiceInput()
    expect(sourceDisconnect).toHaveBeenCalledOnce()
    expect(close).toHaveBeenCalledOnce()
  })
})
