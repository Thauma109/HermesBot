export type HermesAvatarMotion = 'idle' | 'thinking' | 'tool' | 'waiting' | 'responding' | 'still'

const palette: Record<string, string> = { ink: '#0b0b0c', paper: '#e8e6e0', mint: '#68dab7', cobalt: '#3769ec', slate: '#70788b', red: '#f5494e' }

export function gatewayFaceFill(color: string, fill?: string): string {
  return fill ?? (Object.hasOwn(palette, color) ? palette[color]! : palette.ink!)
}
