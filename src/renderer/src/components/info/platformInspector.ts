import type { PlatformId } from '@adapters/types'

export type InspectorTabId = 'overview' | 'progress' | 'memory' | 'library' | 'computer' | 'members'

export interface InspectorTabSpec {
  id: InspectorTabId
  /** English i18n key passed to `t(label)`. */
  label: string
}

export interface PlatformInspectorSpec {
  platformId: PlatformId
  displayName: string
  /** Short protocol / runtime tag shown in the inspector hero. */
  protocolLabel: string
  /** Whether the platform has an interactive web app usable in WebSessionPane. */
  supportsWebSession: boolean
  /** Whether ChatHeader offers a one-click "New conversation" button. */
  supportsQuickNewConversation: boolean
  /** Product-specific right-side inspector tabs (only real capabilities, no empty placeholders). */
  tabs: ReadonlyArray<InspectorTabSpec>
}

const HERMES_INSPECTOR: PlatformInspectorSpec = {
  platformId: 'hermes',
  displayName: 'Hermes',
  protocolLabel: 'HTTP/SSE · API Server',
  supportsWebSession: false,
  supportsQuickNewConversation: true,
  tabs: [
    { id: 'overview', label: 'Overview' },
    { id: 'progress', label: 'Progress' },
    { id: 'computer', label: 'Manage' }
  ]
}

export const PLATFORM_INSPECTORS: Record<PlatformId, PlatformInspectorSpec> = {
  hermes: HERMES_INSPECTOR
} as Record<PlatformId, PlatformInspectorSpec>

export function getPlatformInspector(_platformId?: PlatformId): PlatformInspectorSpec {
  return HERMES_INSPECTOR
}

export function resolveInspectorTab(
  platformId: PlatformId,
  requestedTab: InspectorTabId
): InspectorTabId {
  const spec = PLATFORM_INSPECTORS[platformId]
  return spec.tabs.some((tab) => tab.id === requestedTab) ? requestedTab : 'overview'
}
