import { expect, it, vi } from 'vitest'
import { BOT_COLORS } from '@/components/ui/hermesFace'
import type { Bot } from '@/types'
import { getHermesBubbleStyle, getHermesComposerStyle } from './HermesBubblePreferences'

const bot: Bot = {
  id: 'fixture', name: 'Fixture', emoji: '', description: '', platformId: 'hermes', groupId: '',
  accountIds: ['a'], activeAccountId: 'a', memory: [], notes: '', createdAt: 0, unread: 0
}
const themes = ['light', 'dark'] as const
const { readFileSync } = await vi.importActual<{ readFileSync(path: URL, encoding: 'utf8'): string }>('node:fs')
const globals = readFileSync(new URL('../../styles/globals.css', import.meta.url), 'utf8')
// The installed Grok Sand palette resolves onPrimary to light neutral/1 and dark neutral/5.
const grokOnPrimary = { light: '#ffffff', dark: '#f5f5f5' }

// The Sand fills and default tokens are opaque sRGB. Fail rather than silently
// treating a future translucent fill as opaque (it would need compositing).
const contrastRule = /@media\s*\(prefers-contrast:\s*more\)\s*\{\s*:root\s*\{\s*--hermes-face-contrast-ink:\s*(#[\da-f]{6});\s*\}\s*\}/i
function resolveColor(css: string, theme: typeof themes[number], more = false): string {
  if (css === 'var(--hermes-face-contrast-ink, var(--color-bubble-user-ink))') {
    const ink = more && contrastRule.exec(globals)?.[1]
    return ink || resolveColor('var(--color-bubble-user-ink)', theme)
  }
  const pair = /^light-dark\((#[\da-f]{6}), (#[\da-f]{6})\)$/i.exec(css)
  if (pair) return pair[theme === 'light' ? 1 : 2]
  if (css === 'var(--color-bubble-user)' || css === 'var(--color-bubble-user-ink)') {
    const selector = theme === 'light' ? '@theme {' : ":root[data-theme='dark'] {"
    const rules = globals.split(selector)[1]?.split('}')[0]
    const value = rules?.match(new RegExp(css.slice(4, -1) + ': (#[0-9a-f]{6});', 'i'))?.[1]
    if (!value) throw new Error('Missing ' + theme + ' token ' + css)
    return value
  }
  if (!/^#[\da-f]{6}$/i.test(css)) throw new Error(`Unsupported ${theme} color: ${css}`)
  return css
}

function luminance(hex: string) {
  const [r, g, b] = hex.slice(1).match(/../g)!.map(channel => {
    const s = parseInt(channel, 16) / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  })
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

for (const theme of themes) {
  it.each(BOT_COLORS)(theme + ' $id face bubble uses Grok Sand on-primary in normal contrast', ({ id }) => {
    const style = getHermesBubbleStyle('face', { ...bot, avatarColor: id })
    expect(resolveColor(style?.color ?? 'var(--color-bubble-user-ink)', theme)).toBe(grokOnPrimary[theme])
  })
  it.each(BOT_COLORS)(`${theme} $id face bubble has AA contrast when higher contrast is requested`, ({ id }) => {
    const style = getHermesBubbleStyle('face', { ...bot, avatarColor: id })
    if (id === 'black' || id === 'gray') expect(style).toBeUndefined()
    else expect(style?.color).toBeDefined()
    const bg = luminance(resolveColor(style?.backgroundColor ?? 'var(--color-bubble-user)', theme))
    const fg = luminance(resolveColor(style?.color ?? 'var(--color-bubble-user-ink)', theme, true))
    expect((Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05)).toBeGreaterThanOrEqual(4.5)
  })
}

it('defines the darker ink only under the system higher-contrast preference', () => {
  expect(contrastRule.exec(globals)?.[1]).toBe('#000000')
  expect(globals.replace(contrastRule, '')).not.toMatch(/--hermes-face-contrast-ink\s*:/)
  for (const { id } of BOT_COLORS) {
    const style = getHermesBubbleStyle('face', { ...bot, avatarColor: id })
    expect(style?.color?.includes('--hermes-face-contrast-ink') ?? false).toBe(['orange', 'yellow', 'green', 'cyan'].includes(id))
  }
})

it('prefers a local color, then the cloud face, then the default bubble', () => {
  const cloud = { ...bot, hermesFace: { profile: 'default', title: '', group: '', shape: 'round', color: '#00ff00', animated: false } }
  const face = (id: string) => getHermesBubbleStyle('face', { ...bot, avatarColor: id })
  expect(getHermesBubbleStyle('face', cloud)).toEqual(face('green'))
  expect(getHermesBubbleStyle('face', { ...cloud, avatarColor: 'unknown' })).toEqual(face('green'))
  expect(getHermesBubbleStyle('face', { ...cloud, avatarColor: 'blue' })).toEqual(face('blue'))
  expect(getHermesBubbleStyle('face', { ...cloud, avatarColor: 'gray' })).toBeUndefined()
  expect(getHermesBubbleStyle('face')).toBeUndefined()
  expect(face('unknown')).toBeUndefined()
})

it('does not transfer face ink to composer buttons, defaults or mixed palettes', () => {
  const orange = { ...bot, avatarColor: 'orange' }
  expect(getHermesComposerStyle('face', orange)).toEqual({
    '--send-fill': 'light-dark(#ee620d, #cd5309)', '--send-hover': 'light-dark(#d2550a, #f4650e)',
    '--send-disabled': 'light-dark(#ee620d2b, #cd530926)', '--send-ink': 'var(--color-bubble-user-ink)',
    '--send-disabled-ink': 'color-mix(in srgb, var(--send-ink) 30%, transparent)'
  })
  expect(getHermesBubbleStyle('default', orange)).toBeUndefined()
  for (const [palette, accent] of [['mint', '#38ae87'], ['cobalt', '#3769ec'], ['coral', '#df6552'], ['slate', '#70788b'], ['#112233', '#112233']] as const) {
    expect(getHermesBubbleStyle(palette, orange)).toEqual({ backgroundColor: `color-mix(in srgb, ${accent} 32%, var(--color-surface))` })
  }
})
