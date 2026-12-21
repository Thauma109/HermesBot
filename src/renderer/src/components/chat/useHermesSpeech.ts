import { useCallback, useEffect, useRef, useState } from 'react'
import { HERMES_SPEAK_TEXT_LIMIT } from '@shared/hermesSettings'
import { getBridge } from '@/lib/bridge'
import { localizeText, t } from '@/lib/i18n'
import { hermesLoginVersion, onHermesLoginChange } from '@/store/hermesLogin'
import type { ChatMessage } from '@/types'

export type HermesSpeechState =
  | { messageId: string; phase: 'loading' | 'playing' }
  | { messageId: string; phase: 'error'; error: string }

export function* speechChunks(text: string) {
  const limit = HERMES_SPEAK_TEXT_LIMIT
  let rest = text.trim()
  while (rest.length > limit) {
    const line = rest.lastIndexOf('\n', limit - 1)
    const space = rest.lastIndexOf(' ', limit - 1)
    const sentence = Math.max(...['。', '！', '？', '；'].map(mark => rest.lastIndexOf(mark, limit - 1))) + 1
    let end = line >= limit / 2 ? line : sentence >= limit / 2 ? sentence : space >= limit / 2 ? space : limit
    const last = rest.charCodeAt(end - 1)
    if (last >= 0xd800 && last <= 0xdbff) end--
    yield rest.slice(0, end).trimEnd()
    rest = rest.slice(end).trimStart()
  }
  if (rest) yield rest
}

type Playback = { messageId: string; accountId: string; loginVersion: number; audio?: HTMLAudioElement }

function releaseAudio(run: Playback) {
  const audio = run.audio
  if (!audio) return
  run.audio = undefined
  audio.onended = null
  audio.onerror = null
  audio.pause()
  audio.removeAttribute('src')
  audio.load()
}

export function useHermesSpeech() {
  const [speech, setSpeech] = useState<HermesSpeechState>()
  const active = useRef<Playback | undefined>(undefined)

  const release = useCallback(() => {
    const run = active.current
    active.current = undefined
    if (run) releaseAudio(run)
  }, [])

  useEffect(() => release, [release])

  useEffect(() => onHermesLoginChange(changed => {
    const run = active.current
    if (run && changed(run.accountId)) {
      release()
      setSpeech(undefined)
    }
  }), [release])

  const toggleSpeech = useCallback((message: ChatMessage) => {
    const messageId = message.id
    const isStopping = active.current?.messageId === messageId
    release()
    if (isStopping) {
      setSpeech(undefined)
      return
    }

    const accountId = message.accountId
    const loginVersion = hermesLoginVersion(accountId)
    const run: Playback = { messageId, accountId, loginVersion }
    active.current = run
    const isCurrent = () => active.current === run && hermesLoginVersion(accountId) === loginVersion
    const chunks = speechChunks(message.text)
    const fail = (error: string) => {
      if (!isCurrent()) return
      release()
      setSpeech({ messageId, phase: 'error', error })
    }
    const playNext = async () => {
      if (!isCurrent()) {
        if (active.current === run) {
          release()
          setSpeech(undefined)
        }
        return
      }
      const chunk = chunks.next()
      if (chunk.done) {
        release()
        setSpeech(undefined)
        return
      }
      setSpeech({ messageId, phase: 'loading' })
      try {
        const bridge = getBridge()?.hermes
        if (!bridge) throw new Error(t('Hermes 连接不可用'))
        const response = await bridge.rpc({ accountId, op: 'speakText', text: chunk.value })
        if (!isCurrent()) return
        if (!response.ok) throw new Error(response.message ? localizeText(response.message) : t('网关暂时无法合成语音'))
        const dataUrl = (response.data as { dataUrl?: unknown } | null)?.dataUrl
        if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:audio/')) throw new Error(t('网关未返回语音音频'))

        const audio = run.audio = new Audio(dataUrl)
        audio.onerror = () => fail(t('暂时无法播放网关返回的音频'))
        audio.onended = () => {
          if (!isCurrent()) return
          releaseAudio(run)
          void playNext()
        }
        try {
          await audio.play()
          if (isCurrent() && run.audio === audio) setSpeech({ messageId, phase: 'playing' })
          else if (!isCurrent() && run.audio === audio) releaseAudio(run)
        } catch {
          if (isCurrent() && run.audio === audio) fail(t('暂时无法播放网关返回的音频'))
        }
      } catch (error) {
        fail(error instanceof Error ? localizeText(error.message) : t('暂时无法合成语音'))
      }
    }
    void playNext()
  }, [release])

  return { speech, toggleSpeech }
}
