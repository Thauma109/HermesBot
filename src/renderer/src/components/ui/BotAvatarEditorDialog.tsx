import { useLayoutEffect, useRef, useState } from 'react'
import { cloudAvatarColor } from './matchHermesCharacter'
import { Dialog } from '@/components/ui/Dialog'
import { Button } from '@/components/ui/Button'
import {
  BOT_COLORS,
  BOT_SHAPES,
  resolveBotColor,
  resolveBotShape,
  type BotColorId,
  type BotShape
} from './hermesFace'
import { HermesBotMark } from './HermesBotMark'
import { avatarFromFile } from '@/lib/avatarImage'
import { cn } from '@/lib/cn'
import { useBotStore } from '@/store/botStore'
import type { Bot } from '@/types'
import { localizeText, useT } from '@/lib/i18n'

interface BotAvatarEditorDialogProps {
  bot: Bot
  open: boolean
  onOpenChange: (open: boolean) => void
  onCloseAutoFocus?: (event: Event) => void
}

export function BotAvatarEditorDialog({ bot, open, onOpenChange, onCloseAutoFocus }: BotAvatarEditorDialogProps) {
  const t = useT()
  const setBotAvatar = useBotStore((s) => s.setBotAvatar)
  const setBotCharacter = useBotStore((s) => s.setBotCharacter)
  const defaultTab: 'bot' | 'upload' = !bot.hermesFace && bot.avatar ? 'upload' : 'bot'
  const [tab, setTab] = useState<'bot' | 'upload'>(defaultTab)
  const defaultTabRef = useRef(defaultTab)
  defaultTabRef.current = defaultTab
  const [poke, setPoke] = useState(0)
  const [avatarError, setAvatarError] = useState<string>()
  const fileRef = useRef<HTMLInputElement>(null)
  const selectionId = useRef(0)

  useLayoutEffect(() => {
    setAvatarError(undefined)
    if (open) setTab(defaultTabRef.current)
    return () => { selectionId.current++ }
  }, [open, bot.id, bot.activeAccountId])

  const invalidateSelection = () => {
    selectionId.current++
    setAvatarError(undefined)
  }

  const changeOpen = (next: boolean) => {
    if (!next) invalidateSelection()
    onOpenChange(next)
  }

  const pickFile = async (file: File) => {
    if (!open) return
    invalidateSelection()
    const selection = selectionId.current
    try {
      const avatar = await avatarFromFile(file)
      if (selectionId.current !== selection) return
      setBotAvatar(bot.id, avatar)
      changeOpen(false)
    } catch (error) {
      if (selectionId.current === selection) {
        setAvatarError(t('Could not read image: {reason}', {
          reason: error instanceof Error ? localizeText(error.message) : String(error)
        }))
      }
    }
  }

  const currentShape = resolveBotShape(bot.id, bot.avatarShape ?? (bot.hermesFace ? 'blob' : undefined))
  const currentColor = resolveBotColor(bot.id, bot.avatarColor ?? (bot.hermesFace ? cloudAvatarColor(bot.hermesFace) : bot.platformId === 'hermes' ? 'black' : undefined))
  const eyeColor = bot.avatarEyeColor ?? 'auto'

  const characterActive = Boolean(bot.hermesFace) || !bot.avatar

  const selectShape = (shape: BotShape) => {
    invalidateSelection()
    if (bot.avatar) setBotAvatar(bot.id, undefined)
    setBotCharacter(bot.id, { shape })
    setPoke((n) => n + 1)
  }

  const selectColor = (color: BotColorId) => {
    invalidateSelection()
    if (bot.avatar) setBotAvatar(bot.id, undefined)
    setBotCharacter(bot.id, { color })
    setPoke((n) => n + 1)
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen} onCloseAutoFocus={onCloseAutoFocus} title={t('Bot appearance')} className="max-w-[360px]">
      {!bot.hermesFace && <div className="mb-3 flex rounded-lg bg-hover p-0.5 text-[12px]" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'bot'}
          onClick={() => {
            invalidateSelection()
            setTab('bot')
          }}
          className={cn(
            'flex-1 rounded-md py-1 font-medium transition-colors',
            tab === 'bot' ? 'bg-surface text-ink shadow-soft' : 'text-ink-secondary hover:text-ink'
          )}
        >
          Bot
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'upload'}
          onClick={() => setTab('upload')}
          className={cn(
            'flex-1 rounded-md py-1 font-medium transition-colors',
            tab === 'upload' ? 'bg-surface text-ink shadow-soft' : 'text-ink-secondary hover:text-ink'
          )}
        >
          {t('Photo')}
        </button>
      </div>}

      {bot.hermesFace || tab === 'bot' ? (
        <div className="flex flex-col items-center gap-3 pt-6">
          <button
            type="button"
            onClick={() => setPoke((n) => n + 1)}
            aria-label={t('预览头像动作')}
            title={t('预览头像动作')}
            className="flex size-24 cursor-pointer items-center justify-center rounded-2xl bg-hover/60 transition-transform active:scale-95 focus-visible:ring-2 focus-visible:ring-ink"
          >
            <span className="block size-[72px]">
              <HermesBotMark
                seed={bot.id}
                shape={currentShape}
                color={currentColor}
                eyes={bot.avatarEyeColor}
                sizePx={72}
                followPointer
                pokeSignal={poke}
              />
            </span>
          </button>

          <div
            aria-label="Bot shapes"
            className="grid max-h-[210px] w-full grid-cols-5 gap-1.5 overflow-y-auto rounded-xl bg-hover/40 p-2"
          >
            {BOT_SHAPES.map((s) => {
              const selected = characterActive && currentShape === s
              return (
                <button
                  key={s}
                  type="button"
                  title={s}
                  aria-pressed={selected}
                  onClick={() => selectShape(s)}
                  className={cn(
                    'press-icon focus-visible:ring-2 focus-visible:ring-ink flex size-12 items-center justify-center rounded-xl transition-all',
                    selected ? 'bg-surface ring-2 ring-ink shadow-soft' : 'hover:bg-surface/70'
                  )}
                >
                  <HermesBotMark seed={bot.id} shape={s} color={currentColor} eyes={bot.avatarEyeColor} sizePx={36} isPaused isStatic />
                </button>
              )
            })}
          </div>

          <div aria-label="Bot colors" className="flex w-full items-center justify-between py-1">
            {BOT_COLORS.map((c) => {
              const selected = characterActive && currentColor === c.id
              return (
                <button
                  key={c.id}
                  type="button"
                  title={c.label}
                  aria-pressed={selected}
                  onClick={() => selectColor(c.id)}
                  className={cn(
                    'press-icon focus-visible:ring-2 focus-visible:ring-ink grid size-6 place-items-center rounded-full transition-transform',
                    selected && 'scale-110 ring-2 ring-ink ring-offset-2 ring-offset-surface'
                  )}
                >
                  <span className="size-4.5 rounded-full ring-1 ring-line"
                    style={{ backgroundColor: eyeColor === 'auto' ? `light-dark(${c.light}, ${c.dark})` : c.light }} />
                </button>
              )
            })}
          </div>
          <div className="flex w-full items-center justify-between text-xs">
            <div role="group" aria-label={t('眼睛颜色')} className="flex items-center gap-1">
              <span className="mr-1 text-ink-secondary">{t('眼睛')}</span>
              {(['auto', 'black', 'white'] as const).map(eyes => (
                <button key={eyes} type="button" data-eye={eyes} aria-pressed={eyeColor === eyes}
                  className="rounded-md px-2 py-1 text-ink-secondary hover:bg-hover aria-pressed:bg-active aria-pressed:text-ink focus-visible:ring-2 focus-visible:ring-ink"
                  onClick={() => {
                    invalidateSelection()
                    if (bot.avatar) setBotAvatar(bot.id, undefined)
                    setBotCharacter(bot.id, { eyes: eyes === 'auto' ? null : eyes })
                  }}>
                  {eyes === 'auto' ? t('自动') : eyes === 'black' ? t('黑') : t('白')}
                </button>
              ))}
            </div>
            {bot.hermesFace && <button type="button" aria-pressed={!bot.avatarColor}
              className="rounded-md px-2 py-1 text-ink-secondary hover:bg-hover aria-pressed:bg-active"
              onClick={() => setBotCharacter(bot.id, { color: null })}>
              {t('跟随云端颜色')}
            </button>}
          </div>
        </div>
      ) : (
        <div className="flex flex-col items-center gap-3 py-4">
          {bot.avatar ? (
            <img src={bot.avatar} alt="" className="size-24 rounded-full object-cover ring-1 ring-line" />
          ) : (
            <div className="flex size-24 items-center justify-center rounded-full bg-hover">
              <HermesBotMark seed={bot.id} shape={currentShape} color={currentColor} eyes={bot.avatarEyeColor} sizePx={64} />
            </div>
          )}
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0]
              event.target.value = ''
              if (file) void pickFile(file)
            }}
          />
          <div className="flex gap-2">
            <Button variant="primary" size="sm" onClick={() => fileRef.current?.click()}>
              {bot.avatar ? t('Change photo') : t('Add a photo')}
            </Button>
            {bot.avatar && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  invalidateSelection()
                  setBotAvatar(bot.id, undefined)
                  setTab('bot')
                }}
              >
                {t('Use animated Bot')}
              </Button>
            )}
          </div>
        </div>
      )}
      {avatarError && <p className="mt-2 text-center text-[12px] text-status-error" role="alert">{avatarError}</p>}
    </Dialog>
  )
}
