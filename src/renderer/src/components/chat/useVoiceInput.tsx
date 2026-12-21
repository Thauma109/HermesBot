import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from 'react'
import { Loader2, Mic, Square, X } from 'lucide-react'
import { createId } from '@shared/id'
import type { HermesVoiceTranscribeFinishResult, HermesVoiceTranscribeStartResult } from '@shared/ipc'
import { Button } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'
import { getBridge } from '@/lib/bridge'
import { cn } from '@/lib/cn'
import { localizeText, t } from '@/lib/i18n'
import { useSafeHermesLoginVersion } from '@/components/hermes/hermesGatewayData'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { composerDrafts, mapDraftOffset, saveComposerDraft } from './composerDrafts'

const MAX_PENDING_VOICE_CHUNKS = 64

const VOICE_WORKLET_SOURCE = `
class HermesPcmProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0]?.[0]
    if (channel && channel.length > 0) {
      this.port.postMessage(new Float32Array(channel))
    }
    return true
  }
}
registerProcessor('hermes-pcm-processor', HermesPcmProcessor)
`

export function downsampleFloat32(samples: Float32Array, fromRate: number, toRate: number): Float32Array {
  if (fromRate === toRate || fromRate <= 0 || toRate <= 0 || samples.length === 0) return samples
  const ratio = fromRate / toRate
  const length = Math.max(1, Math.floor(samples.length / ratio))
  const result = new Float32Array(length)
  for (let i = 0; i < length; i++) {
    const pos = i * ratio
    const left = Math.floor(pos)
    const right = Math.min(samples.length - 1, left + 1)
    const frac = pos - left
    result[i] = samples[left]! * (1 - frac) + samples[right]! * frac
  }
  return result
}

export function float32ToInt16Pcm(samples: Float32Array): Int16Array {
  const out = new Int16Array(samples.length)
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!))
    out[i] = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff)
  }
  return out
}

export function encodeWavBlob(pcmChunks: ReadonlyArray<Int16Array>, sampleRate: number): Blob {
  const totalSamples = pcmChunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const dataBytes = totalSamples * 2
  const buffer = new ArrayBuffer(44 + dataBytes)
  const view = new DataView(buffer)
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i))
  }
  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + dataBytes, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(36, 'data')
  view.setUint32(40, dataBytes, true)
  let offset = 44
  for (const chunk of pcmChunks) {
    new Int16Array(buffer, offset, chunk.length).set(chunk)
    offset += chunk.length * 2
  }
  return new Blob([buffer], { type: 'audio/wav' })
}

export function useVoiceInput({
  viewKey,
  getDraftScope,
  accountId,
  textLength,
  textareaRef,
  insertion,
  onTranscript,
  onNotice
}: {
  viewKey: string
  getDraftScope: () => string | undefined
  accountId: string
  textLength: number
  textareaRef: RefObject<HTMLTextAreaElement | null>
  insertion: MutableRefObject<number | null>
  onTranscript?: (text: string) => void
  onNotice: (notice: { scope: string; text: string; error?: boolean } | undefined) => void
}) {
  const loginVersion = useSafeHermesLoginVersion(accountId)
  const [openingMic, setOpeningMic] = useState(false)
  const [recording, setRecording] = useState(false)
  const [transcribing, setTranscribing] = useState(false)
  const [retryAudio, setRetryAudio] = useState<Blob | null>(null)
  const [recordedSeconds, setRecordedSeconds] = useState(0)
  const [partialTranscript, setPartialTranscript] = useState('')
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const voiceRequest = useRef<symbol | undefined>(undefined)
  // A failed take still owns its insertion point until a new recording starts.
  // Both positions follow edits while the microphone permission prompt is open.
  const openingInsertion = useRef<number | null>(null)
  const pendingCaret = useRef<{ value: string; offset: number } | null>(null)
  const captureCleanupRef = useRef<(() => void) | null>(null)
  const finishCaptureRef = useRef<(() => void) | null>(null)
  const transcriptUnsubscribeRef = useRef<(() => void) | null>(null)
  const activeStreamRef = useRef<{ accountId: string; streamId: string } | null>(null)

  const trackDraftEdit = (previous: string, next: string) => {
    if (insertion.current !== null) insertion.current = mapDraftOffset(previous, next, insertion.current)
    if (openingInsertion.current !== null) openingInsertion.current = mapDraftOffset(previous, next, openingInsertion.current)
  }

  const clearInsertion = () => {
    insertion.current = null
    openingInsertion.current = null
  }

  const stopCapturePipeline = () => {
    captureCleanupRef.current?.()
    captureCleanupRef.current = null
    finishCaptureRef.current = null
    transcriptUnsubscribeRef.current?.()
    transcriptUnsubscribeRef.current = null
  }

  const cancelRemoteStream = () => {
    const active = activeStreamRef.current
    if (!active) return
    activeStreamRef.current = null
    void getBridge()?.hermes?.rpc?.({
      accountId: active.accountId,
      op: 'cancelVoiceTranscribeStream',
      streamId: active.streamId
    }).catch(() => undefined)
  }

  useLayoutEffect(() => {
    setRetryAudio(null)
    setPartialTranscript('')
    setOpeningMic(false)
    setRecording(false)
    setTranscribing(false)
    return () => {
      clearInsertion()
      pendingCaret.current = null
      voiceRequest.current = undefined
      stopCapturePipeline()
      cancelRemoteStream()
      const recorder = recorderRef.current
      recorderRef.current = null
      if (recorder) {
        recorder.ondataavailable = null
        recorder.onstop = null
        recorder.onerror = null
        if (recorder.state !== 'inactive') {
          try { recorder.stop() } catch { /* The stream is released below. */ }
        }
      }
      streamRef.current?.getTracks().forEach(track => track.stop())
      streamRef.current = null
    }
  }, [viewKey, accountId, loginVersion])

  useEffect(() => {
    if (!recording) return
    const since = Date.now()
    setRecordedSeconds(0)
    const timer = setInterval(() => setRecordedSeconds(Math.floor((Date.now() - since) / 1000)), 500)
    return () => clearInterval(timer)
  }, [recording])

  const reportError = (text: string) => {
    const scope = getDraftScope()
    if (scope) onNotice({ scope, text, error: true })
  }

  const applyTranscript = (transcript: string) => {
    const scope = getDraftScope()
    if (!scope) return
    const previous = composerDrafts.get(scope) ?? ''
    let index = Math.min(insertion.current ?? previous.length, previous.length)
    // Textarea offsets are UTF-16 units. Never split a surrogate pair.
    if (index > 0 && previous.codePointAt(index - 1)! > 0xffff) index++
    const next = previous.slice(0, index) + transcript + previous.slice(index)
    saveComposerDraft(scope, next)
    pendingCaret.current = { value: next, offset: index + transcript.length }
    insertion.current = null
    onTranscript?.(next)
  }

  // An animation frame may run before React commits the new textarea value.
  useLayoutEffect(() => {
    const caret = pendingCaret.current
    if (!caret) return
    const scope = getDraftScope()
    if (!scope || composerDrafts.get(scope) !== caret.value) {
      pendingCaret.current = null
      return
    }
    const field = textareaRef.current
    if (field?.value !== caret.value) return
    pendingCaret.current = null
    field.focus()
    field.setSelectionRange(caret.offset, caret.offset)
  })

  const transcribe = async (blob: Blob, request: symbol) => {
    const startLogin = hermesLoginVersion(accountId)
    const current = () => voiceRequest.current === request && hermesLoginVersion(accountId) === startLogin
    setTranscribing(true)
    setRetryAudio(null)
    onNotice(undefined)
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result))
        reader.onerror = () => reject(new Error(t('读取录音数据失败')))
        reader.readAsDataURL(blob)
      })
      if (!current()) return
      const reply = await getBridge()?.hermes?.rpc({
        accountId,
        op: 'transcribeAudio',
        dataUrl,
        mimeType: blob.type || 'audio/webm'
      })
      if (!current()) return
      if (!reply?.ok) throw new Error(reply?.message ? localizeText(reply.message) : t('语音转文字失败'))
      const transcript = (reply.data as { transcript?: string })?.transcript?.trim()
      if (!transcript) throw new Error(t('未识别到有效语音内容'))
      applyTranscript(transcript)
    } catch (err) {
      if (current()) {
        setRetryAudio(blob)
        reportError(err instanceof Error ? localizeText(err.message) : t('语音转文字失败'))
      }
    } finally {
      if (current()) {
        voiceRequest.current = undefined
        setTranscribing(false)
      }
    }
  }

  const cancelVoice = () => {
    openingInsertion.current = null
    voiceRequest.current = undefined
    stopCapturePipeline()
    cancelRemoteStream()
    const recorder = recorderRef.current
    if (recorder) {
      recorder.ondataavailable = null
      recorder.onstop = null
      recorder.onerror = null
      if (recorder.state !== 'inactive') {
        try { recorder.stop() } catch { /* The stream is released below. */ }
      }
    }
    streamRef.current?.getTracks().forEach(track => track.stop())
    recorderRef.current = streamRef.current = null
    // Cancelling the microphone prompt leaves the earlier failed take retryable.
    if (!openingMic || !retryAudio) {
      insertion.current = null
      setRetryAudio(null)
    }
    setPartialTranscript('')
    setOpeningMic(false)
    setRecording(false)
    setTranscribing(false)
    onNotice(undefined)
  }

  const toggleVoiceInput = async () => {
    if (transcribing) return
    if (recording) {
      const recorder = recorderRef.current
      if (recorder && recorder.state !== 'inactive') {
        try {
          stopCapturePipeline()
          recorder.stop()
          setTranscribing(true)
          setRecording(false)
          return
        } catch {
          cancelVoice()
          reportError(t('录音中断，请检查麦克风后重试'))
          return
        }
      }
      if (finishCaptureRef.current) {
        const finalize = finishCaptureRef.current
        stopCapturePipeline()
        setTranscribing(true)
        setRecording(false)
        finalize()
        return
      }
      cancelVoice()
      return
    }
    if (voiceRequest.current) return
    const hermes = getBridge()?.hermes
    const AudioCtx = typeof window !== 'undefined'
      ? (window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext)
      : undefined
    const hasMediaRecorder = typeof MediaRecorder !== 'undefined'
    if (!hermes?.rpc || !navigator.mediaDevices?.getUserMedia || (!hasMediaRecorder && !AudioCtx)) {
      reportError(t('当前环境不支持麦克风录音'))
      return
    }
    onNotice(undefined)
    openingInsertion.current = textareaRef.current?.selectionStart ?? textLength
    setPartialTranscript('')
    setOpeningMic(true)
    const request = voiceRequest.current = Symbol()
    const startLogin = hermesLoginVersion(accountId)
    const isCurrent = () => voiceRequest.current === request && hermesLoginVersion(accountId) === startLogin
    const finish = () => {
      if (!isCurrent()) return
      voiceRequest.current = undefined
      setTranscribing(false)
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!isCurrent()) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      setOpeningMic(false)
      streamRef.current = stream

      const streamId = createId('voice')
      const streamHandle = { accountId, streamId }
      const wavChunks: Int16Array[] = []
      const captureWavFallback = !hasMediaRecorder
      const canStream = Boolean(hermes.sendVoiceChunk && hermes.onVoiceTranscript)
      const streamState = {
        failed: !canStream,
        sampleRate: 16000,
        pendingChunks: [] as Uint8Array[],
        startPromise: Promise.resolve()
      }

      if (AudioCtx && (canStream || captureWavFallback)) {
        let audioCtx: AudioContext | undefined
        let source: MediaStreamAudioSourceNode | undefined
        let silentGain: GainNode | undefined
        try {
          try {
            audioCtx = new AudioCtx({ sampleRate: 16000 })
          } catch {
            audioCtx = new AudioCtx()
          }
          const ctx = audioCtx
          const rawRate = Math.round(ctx.sampleRate) || 16000
          const targetRate = rawRate >= 8000 && rawRate <= 48000 ? rawRate : 16000
          streamState.sampleRate = targetRate
          const chunkSampleTarget = Math.max(160, Math.round(targetRate * 0.12))
          const pendingFloat: number[] = []

          const emitSamples = (samples: Float32Array) => {
            const int16 = float32ToInt16Pcm(samples)
            if (captureWavFallback) wavChunks.push(int16)
            if (!streamState.failed && hermes.sendVoiceChunk) {
              const pcm = new Uint8Array(int16.buffer, int16.byteOffset, int16.byteLength)
              if (activeStreamRef.current === streamHandle) {
                hermes.sendVoiceChunk({ accountId, streamId, pcm })
              } else if (streamState.pendingChunks.length < MAX_PENDING_VOICE_CHUNKS) {
                streamState.pendingChunks.push(pcm)
              } else {
                // A gap would make even a successful stream transcript incomplete.
                streamState.failed = true
                streamState.pendingChunks.length = 0
              }
            }
          }

          const pushFloat32 = (input: Float32Array) => {
            const normalized = rawRate === targetRate ? input : downsampleFloat32(input, rawRate, targetRate)
            for (let i = 0; i < normalized.length; i++) pendingFloat.push(normalized[i]!)
            while (pendingFloat.length >= chunkSampleTarget) {
              const batch = new Float32Array(pendingFloat.splice(0, chunkSampleTarget))
              emitSamples(batch)
            }
          }

          source = ctx.createMediaStreamSource(stream)
          silentGain = ctx.createGain()
          const sourceNode = source
          const gainNode = silentGain
          gainNode.gain.value = 0
          let disconnectNode: (() => void) | undefined

          const startLegacyScriptProcessor = () => {
            if (typeof ctx.createScriptProcessor !== 'function') return false
            const processor = ctx.createScriptProcessor(2048, 1, 1)
            processor.onaudioprocess = (event) => {
              const channel = event.inputBuffer.getChannelData(0)
              if (channel.length > 0) pushFloat32(channel)
            }
            sourceNode.connect(processor)
            processor.connect(gainNode)
            gainNode.connect(ctx.destination)
            disconnectNode = () => {
              processor.onaudioprocess = null
              processor.disconnect()
            }
            return true
          }

          if (typeof AudioWorkletNode !== 'undefined' && ctx.audioWorklet?.addModule && typeof URL.createObjectURL === 'function') {
            const blobUrl = URL.createObjectURL(new Blob([VOICE_WORKLET_SOURCE], { type: 'application/javascript' }))
            void ctx.audioWorklet.addModule(blobUrl).then(() => {
              if (!isCurrent() || ctx.state === 'closed') return
              const worklet = new AudioWorkletNode(ctx, 'hermes-pcm-processor', {
                numberOfInputs: 1,
                numberOfOutputs: 1,
                channelCount: 1
              })
              worklet.port.onmessage = (event) => {
                if (event.data instanceof Float32Array) pushFloat32(event.data)
              }
              sourceNode.connect(worklet)
              worklet.connect(gainNode)
              gainNode.connect(ctx.destination)
              disconnectNode = () => {
                worklet.port.onmessage = null
                worklet.disconnect()
              }
            }).catch(() => {
              if (isCurrent() && ctx.state !== 'closed' && !startLegacyScriptProcessor()) {
                streamState.failed = true
              }
            }).finally(() => {
              URL.revokeObjectURL(blobUrl)
            })
          } else if (!startLegacyScriptProcessor()) {
            streamState.failed = true
          }

          if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined)

          captureCleanupRef.current = () => {
            if (pendingFloat.length > 0) {
              emitSamples(new Float32Array(pendingFloat.splice(0, pendingFloat.length)))
            }
            disconnectNode?.()
            disconnectNode = undefined
            try { sourceNode.disconnect() } catch { /* ignore */ }
            try { gainNode.disconnect() } catch { /* ignore */ }
            if (ctx.state !== 'closed') {
              void ctx.close().catch(() => undefined)
            }
          }
        } catch {
          try { source?.disconnect() } catch { /* ignore */ }
          try { silentGain?.disconnect() } catch { /* ignore */ }
          if (audioCtx && audioCtx.state !== 'closed') {
            void audioCtx.close().catch(() => undefined)
          }
          streamState.failed = true
        }
      }

      if (canStream && !streamState.failed && hermes.onVoiceTranscript) {
        transcriptUnsubscribeRef.current?.()
        transcriptUnsubscribeRef.current = hermes.onVoiceTranscript((event) => {
          if (!isCurrent() || event.accountId !== accountId || event.streamId !== streamId) return
          if (event.kind === 'partial') {
            if (!streamState.failed) setPartialTranscript(event.text ?? event.transcript ?? '')
          } else if (event.kind === 'error') {
            streamState.failed = true
          }
        })
        streamState.startPromise = hermes.rpc({
          accountId,
          op: 'startVoiceTranscribeStream',
          streamId,
          sampleRate: streamState.sampleRate
        }).then((reply) => {
          const started = reply.ok && (reply.data as HermesVoiceTranscribeStartResult | undefined)?.active === true
          if (!started || !isCurrent() || streamState.failed) {
            streamState.failed = true
            streamState.pendingChunks.length = 0
            if (started) {
              // The main process registers streams only after the handshake succeeds.
              void hermes.rpc({ accountId, op: 'cancelVoiceTranscribeStream', streamId }).catch(() => undefined)
            }
            return
          }
          activeStreamRef.current = streamHandle
          for (const chunk of streamState.pendingChunks.splice(0)) {
            hermes.sendVoiceChunk?.({ accountId, streamId, pcm: chunk })
          }
        }).catch(() => {
          streamState.failed = true
          streamState.pendingChunks.length = 0
        })
      }

      const finalizeRecording = async (fallbackBlob: Blob) => {
        if (!streamState.failed) await streamState.startPromise
        if (!isCurrent()) return
        if (!streamState.failed && activeStreamRef.current === streamHandle) {
          try {
            const finishReply = await hermes.rpc({
              accountId,
              op: 'finishVoiceTranscribeStream',
              streamId
            })
            if (activeStreamRef.current === streamHandle) activeStreamRef.current = null
            if (!isCurrent()) return
            const finishData = finishReply.ok
              ? (finishReply.data as HermesVoiceTranscribeFinishResult | undefined)
              : undefined
            const transcript = finishData?.transcript?.trim()
            if (finishReply.ok && !finishData?.fallbackRequired && transcript) {
              setPartialTranscript('')
              applyTranscript(transcript)
              finish()
              return
            }
          } catch {
            if (activeStreamRef.current === streamHandle) activeStreamRef.current = null
            if (!isCurrent()) return
          }
        } else {
          cancelRemoteStream()
        }
        setPartialTranscript('')
        if (!fallbackBlob.size) {
          finish()
          reportError(t('没有录到声音，请重新录音'))
          return
        }
        void transcribe(fallbackBlob, request)
      }

      if (hasMediaRecorder) {
        const chunks: BlobPart[] = []
        const mimeType = MediaRecorder.isTypeSupported?.('audio/webm;codecs=opus')
          ? 'audio/webm;codecs=opus'
          : MediaRecorder.isTypeSupported?.('audio/webm') ? 'audio/webm' : ''
        const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream)
        recorderRef.current = recorder
        recorder.ondataavailable = event => {
          if (event.data.size > 0) chunks.push(event.data)
        }
        recorder.onstop = () => {
          recorder.ondataavailable = null
          recorder.onstop = null
          recorder.onerror = null
          stream.getTracks().forEach(track => track.stop())
          if (!isCurrent()) return
          stopCapturePipeline()
          setRecording(false)
          streamRef.current = null
          recorderRef.current = null
          const blob = new Blob(chunks, { type: recorder.mimeType || 'audio/webm' })
          void finalizeRecording(blob)
        }
        recorder.onerror = () => {
          if (!isCurrent()) return
          cancelVoice()
          reportError(t('录音中断，请检查麦克风后重试'))
        }
        recorder.start()
      } else {
        finishCaptureRef.current = () => {
          stream.getTracks().forEach(track => track.stop())
          streamRef.current = null
          const wavBlob = wavChunks.length ? encodeWavBlob(wavChunks, streamState.sampleRate) : new Blob([], { type: 'audio/wav' })
          void finalizeRecording(wavBlob)
        }
      }
      insertion.current = openingInsertion.current
      openingInsertion.current = null
      setRetryAudio(null)
      setRecording(true)
    } catch (err) {
      if (!isCurrent()) return
      openingInsertion.current = null
      stopCapturePipeline()
      cancelRemoteStream()
      streamRef.current?.getTracks().forEach(track => track.stop())
      streamRef.current = null
      recorderRef.current = null
      finish()
      setPartialTranscript('')
      setOpeningMic(false)
      setRecording(false)
      reportError(
        err instanceof DOMException && err.name === 'NotAllowedError'
          ? t('麦克风权限未开启，请在系统设置中允许 Hermes Bot 使用麦克风')
          : err instanceof DOMException && err.name === 'NotFoundError' ? t('未找到麦克风，请连接设备后重试')
            : err instanceof Error ? localizeText(err.message) : t('无法打开麦克风，请检查系统权限')
      )
    }
  }

  const voiceCaptureActive = openingMic || recording || transcribing
  const voiceControlsActive = Boolean(voiceCaptureActive || retryAudio)
  const retryTranscription = () => {
    if (retryAudio && !voiceRequest.current && hermesLoginVersion(accountId) === loginVersion) {
      void transcribe(retryAudio, voiceRequest.current = Symbol())
    }
  }

  return {
    openingMic,
    recording,
    transcribing,
    retryAudio,
    recordedSeconds,
    partialTranscript,
    voiceCaptureActive,
    voiceControlsActive,
    trackDraftEdit,
    clearInsertion,
    cancelVoice,
    toggleVoiceInput,
    retryTranscription
  }
}

export function VoiceControls({
  voice,
  busy,
  hasVoiceInput
}: {
  voice: ReturnType<typeof useVoiceInput>
  busy: boolean
  hasVoiceInput: boolean
}) {
  return (
    <>
      {voice.recording && (
        <span className="shrink-0 text-xs tabular-nums">
          {Math.floor(voice.recordedSeconds / 60)}:{String(voice.recordedSeconds % 60).padStart(2, '0')}
        </span>
      )}
      {voice.retryAudio && !voice.voiceCaptureActive && <Button size="sm" onClick={voice.retryTranscription}>{t('重试转写')}</Button>}
      {voice.voiceControlsActive && (
        <IconButton
          label={voice.openingMic ? t('取消打开麦克风') : voice.transcribing ? t('取消转写') : voice.recording ? t('取消录音') : t('丢弃录音')}
          onClick={voice.cancelVoice}
        >
          <X />
        </IconButton>
      )}
      {(voice.voiceCaptureActive || (!busy && hasVoiceInput)) && (
        <IconButton
          label={voice.openingMic ? t('正在打开麦克风') : voice.recording ? t('停止录音') : voice.transcribing ? t('正在转写…') : t('语音输入')}
          disabled={voice.openingMic || voice.transcribing}
          onClick={() => void voice.toggleVoiceInput()}
          className={cn(
            'size-7 rounded-full ring-[0.5px] ring-ink/[0.08] [&_svg]:size-4',
            voice.recording ? 'bg-status-error/15 text-status-error hover:bg-status-error/25'
              : 'bg-ink/[0.06] text-ink-muted hover:bg-ink/[0.09] hover:text-ink'
          )}
        >
          {voice.openingMic || voice.transcribing ? <Loader2 className="animate-spin" /> : voice.recording ? <Square className="size-3.5 fill-current" /> : <Mic />}
        </IconButton>
      )}
    </>
  )
}
