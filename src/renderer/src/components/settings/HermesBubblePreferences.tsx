import { BOT_COLORS, type BotColorId } from '@/components/ui/hermesFace'
import { Check } from 'lucide-react'
import { useState, type CSSProperties } from 'react'
import { cloudAvatarColor } from '@/components/ui/matchHermesCharacter'
import { Button } from '@/components/ui/Button'
import { cn } from '@/lib/cn'
import { translate } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'
import { usePrefsStore, type HermesBubblePalette, type HermesBubblePreset } from '@/store/prefsStore'
import type { Bot } from '@/types'

const palettes: Record<HermesBubblePreset, { label: string; color?: string }> = {
  default: { label: '默认' },
  face: { label: '跟随 Bot 头像颜色' },
  mint: { label: '薄荷绿', color: '#38ae87' },
  cobalt: { label: '钴蓝', color: '#3769ec' },
  coral: { label: '珊瑚红', color: '#df6552' },
  slate: { label: '石板灰', color: '#70788b' }
}

function isCustomColor(value: string): value is `#${string}` {
  return /^#[0-9a-f]{6}$/i.test(value)
}

// Grok Sand's primary and hover primitives. User bubbles use light hover and dark primary.
type SandHue = Exclude<BotColorId, 'black' | 'gray'>
// Four midtone fills use darker message text when the system requests higher contrast.
type SandColors = [lightPrimary: string, lightHover: string, darkPrimary: string, darkHover: string, darkInkOnHighContrast?: true]
const sandColors: Record<SandHue, SandColors> = {
  brown:   ['#9d6937', '#86592e', '#8c5d31', '#aa723d'],
  red:     ['#e72e3b', '#c82532', '#cf2b35', '#f73643'],
  orange:  ['#ee620d', '#d2550a', '#cd5309', '#f4650e', true],
  yellow:  ['#da830e', '#c2730b', '#c8770c', '#ea8c10', true],
  green:   ['#10ab61', '#0d9655', '#0e9f5a', '#13bb6b', true],
  cyan:    ['#10a693', '#0d9381', '#0e9886', '#12b39f', true],
  blue:    ['#1680f3', '#126fd4', '#116dd2', '#1784fb'],
  violet:  ['#8351e4', '#7442d1', '#7845d7', '#8e59f8'],
  magenta: ['#e52f8b', '#c82779', '#cf297e', '#f63397']
}

function botColors(bot?: Pick<Bot, 'avatarColor' | 'hermesFace'>) {
  const local = BOT_COLORS.find(color => color.id === bot?.avatarColor)
  const hue = local?.id ?? (bot?.hermesFace && cloudAvatarColor(bot.hermesFace))
  return hue && hue !== 'black' && hue !== 'gray' ? sandColors[hue] : undefined
}

export function getHermesTimelineColor(bot?: Pick<Bot, 'avatarColor' | 'hermesFace'>): string | undefined {
  const colors = botColors(bot)
  if (!colors) return undefined
  const [, lightHover, darkPrimary] = colors
  return `light-dark(${lightHover}, ${darkPrimary})`
}

export function getHermesBubbleStyle(palette: HermesBubblePalette, bot?: Pick<Bot, 'avatarColor' | 'hermesFace'>) {
  if (palette === 'face') {
    const colors = botColors(bot)
    if (!colors) return undefined
    const [, lightHover, darkPrimary, , darkInkOnHighContrast] = colors
    const color = darkInkOnHighContrast
      ? 'var(--hermes-face-contrast-ink, var(--color-bubble-user-ink))'
      : 'var(--color-bubble-user-ink)'
    return { backgroundColor: `light-dark(${lightHover}, ${darkPrimary})`, color }
  }
  const accent = isCustomColor(palette) ? palette : palettes[palette]?.color
  if (!accent) return undefined
  return { backgroundColor: `color-mix(in srgb, ${accent} 32%, var(--color-surface))` }
}

export function getHermesComposerStyle(palette: HermesBubblePalette, bot: Bot): CSSProperties | undefined {
  const colors = palette === 'face' && botColors(bot)
  if (colors) {
    const [light, lightHover, dark, darkHover] = colors
    return {
      '--send-fill': `light-dark(${light}, ${dark})`,
      '--send-hover': `light-dark(${lightHover}, ${darkHover})`,
      '--send-disabled': `light-dark(${light}2b, ${dark}26)`,
      '--send-ink': 'var(--color-bubble-user-ink)',
      '--send-disabled-ink': 'color-mix(in srgb, var(--send-ink) 30%, transparent)'
    } as CSSProperties
  }
  const custom = getHermesBubbleStyle(palette, bot)
  if (!custom) return undefined
  return {
    '--send-fill': custom.backgroundColor,
    '--send-hover': `color-mix(in srgb, ${custom.backgroundColor} 95%, black)`,
    '--send-ink': 'var(--color-ink)'
  } as CSSProperties
}

export function HermesBubblePreferences() {
  const bot = useBotStore(state => state.bots.find(candidate => candidate.id === state.selectedBotId))
  const selected = usePrefsStore(state => state.hermesBubblePalette)
  const select = usePrefsStore(state => state.setHermesBubblePalette)
  const locale = usePrefsStore(state => state.locale) ?? 'zh'
  const t = (text: string, vars?: Record<string, string | number>) => translate(locale, text, vars)
  const [draft, setDraft] = useState<string>()
  const customColor = draft ?? (isCustomColor(selected) ? selected : '#3769ec')
  const customValue = customColor.trim()
  const validCustom = isCustomColor(customValue)
  const preview = getHermesBubbleStyle(draft !== undefined && validCustom ? customValue : selected, bot)
  const apply = (palette: HermesBubblePalette) => {
    select(palette)
    setDraft(undefined)
  }
  return (
    <section aria-label={t('我的气泡颜色')} className="space-y-3 px-4 py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-sm font-medium text-ink">{t('我的气泡颜色')}</h2>
          <p className="mt-1 text-xs text-ink-secondary">{t('应用到所有 Bot 会话')}</p>
        </div>
        <span className={cn('rounded-[18px] px-3.5 py-1.5 text-[13px]', preview ? 'text-ink' : 'bg-bubble-user text-[var(--color-bubble-user-ink)]')}
          style={preview}>{t('你的消息')}</span>
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {(Object.keys(palettes) as HermesBubblePreset[]).map(palette => (
          <button key={palette} type="button" aria-pressed={palette === selected}
            onClick={() => apply(palette)}
            className={cn('flex min-h-9 items-center gap-2 rounded-lg border-[0.5px] border-ink/10 px-2.5 text-left text-[13px] transition-colors hover:bg-hover',
              palette === selected && 'border-ink/25 bg-active')}>
            <span aria-hidden className="size-3 shrink-0 rounded-full border border-ink/15"
              style={{ backgroundColor: getHermesBubbleStyle(palette, bot)?.backgroundColor ?? 'var(--color-bubble-user)' }} />
            {t(palettes[palette].label)}
            {palette === selected && <Check className="ml-auto size-3.5 shrink-0" aria-hidden />}
          </button>
        ))}
      </div>
      <form className="mt-3 flex flex-wrap items-center gap-2" onSubmit={event => {
        event.preventDefault()
        const color = customColor.trim().toLowerCase()
        if (isCustomColor(color)) apply(color)
      }}>
        <label htmlFor="hermes-bubble-custom" className="text-[13px] text-ink">{t('自定义颜色')}</label>
        <input type="color" aria-label={t('选取自定义颜色')} value={validCustom ? customValue.toLowerCase() : '#3769ec'}
          className="size-7 cursor-pointer rounded border border-line bg-surface p-0.5"
          onChange={event => setDraft(event.target.value)} />
        <input id="hermes-bubble-custom" value={customColor} maxLength={7} spellCheck={false} aria-invalid={!validCustom}
          className="h-8 w-[76px] rounded-lg border border-line bg-surface px-2 font-mono text-xs text-ink"
          onChange={event => setDraft(event.target.value)} />
        <Button type="submit" size="sm" className="ml-auto" disabled={!validCustom}>{t('应用')}</Button>
      </form>
    </section>
  )
}
