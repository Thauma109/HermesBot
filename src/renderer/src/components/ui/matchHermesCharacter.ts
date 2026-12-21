import type { HermesShapeHead } from '@shared/ipc'
import type { Bot } from '@/types'
import { hermesColorRgb } from '../hermes/defaultHermesEyes'
import { gatewayFaceFill } from '../hermes/GatewayFace'
import { resolveBotShape, type BotColorId, type BotShape } from './hermesFace'

const forms: Record<HermesShapeHead['form'] | 'circle', BotShape> = {
  round: 'blob', circle: 'blob', blob: 'pebble', triangle: 'wedge', cloud: 'cloud',
  pill: 'capsule', star: 'star', square: 'squircle', diamond: 'gem', hexagon: 'hex',
  drop: 'teardrop', heart: 'heart'
}

function nearestColor(value: string): BotColorId {
  const rgb = hermesColorRgb(value)
  if (!rgb) return 'black'
  const [r, g, b] = rgb as [number, number, number]
  const max = Math.max(r, g, b)
  const range = max - Math.min(r, g, b)
  if (max < 0.15) return 'black'
  if (range < 0.14) return 'gray'
  const sector = max === r ? (g - b) / range : max === g ? 2 + (b - r) / range : 4 + (r - g) / range
  const hue = (sector * 60 + 360) % 360
  if (hue < 15 || hue >= 345) return 'red'
  if (hue < 46 && max < 0.65) return 'brown'
  if (hue < 38) return 'orange'
  if (hue < 72) return 'yellow'
  if (hue < 163) return 'green'
  if (hue < 195) return 'cyan'
  if (hue < 255) return 'blue'
  if (hue < 300) return 'violet'
  return 'magenta'
}

export function legacyHermesShape(face: NonNullable<Bot['hermesFace']>) {
  const form = face.head?.form || face.shape
  return Object.hasOwn(forms, form) ? forms[form as keyof typeof forms] : resolveBotShape(face.profile, form)
}

export function cloudAvatarColor(face: NonNullable<Bot['hermesFace']>) {
  const fill = face.head ? gatewayFaceFill(face.head.color, face.head.fill) : face.color
  return nearestColor(fill)
}
