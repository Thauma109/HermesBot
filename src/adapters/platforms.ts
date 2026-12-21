import type { PlatformDescriptor, PlatformId } from './types'

/**
 * Catalog of platforms shown in the UI. Only "available" platforms with a
 * registered adapter can be used to create bots; the rest render as
 * "coming soon".
 */
export const PLATFORMS: readonly PlatformDescriptor[] = [
  {
    id: 'hermes',
    name: 'Hermes',
    description: 'Nous 开源智能体 · 直连本机或远程网关，支持流式与审批',
    availability: 'available',
    monogram: 'He',
    homeUrl: 'http://127.0.0.1:8642'
  }
]

export function getPlatform(id: PlatformId): PlatformDescriptor {
  return PLATFORMS.find((p) => p.id === id) ?? PLATFORMS[0]!
}
