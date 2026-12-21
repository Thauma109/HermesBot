import type { PlatformId } from '@adapters/types'
import hermesIcon from '@/assets/platforms/hermes.png'

export function platformIcon(id: PlatformId | undefined): string | undefined {
  return id === 'hermes' ? hermesIcon : undefined
}
