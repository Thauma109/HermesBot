import * as React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useBotStore, type SelectedGroupChat } from '@/store/botStore'

vi.mock('react', async (orig) => ({
  ...await orig<typeof React>(),
  useState: <T,>(initial: T | (() => T)) => [typeof initial === 'function' ? (initial as () => T)() : initial, vi.fn()],
  useRef: <T,>(current: T) => ({ current }),
  useCallback: <T,>(fn: T) => fn,
  useMemo: <T,>(fn: () => T) => fn(),
  useEffect: () => {},
  useSyncExternalStore: <T,>(_sub: unknown, snap: () => T) => snap()
}))

vi.mock('@/components/chat/useHermesGatewayTurn', async (orig) => ({
  ...await orig<typeof import('@/components/chat/useHermesGatewayTurn')>(),
  useHermesGatewayStatusPolling: () => {}
}))

vi.mock('@/store/hermesBackgroundProcesses', async (orig) => ({
  ...await orig<typeof import('@/store/hermesBackgroundProcesses')>(),
  useHermesBackgroundProcessPolling: () => {}
}))

vi.mock('@/store/botStore', async (orig) => {
  const real = await orig<typeof import('@/store/botStore')>()
  return {
    ...real,
    useBotStore: Object.assign(
      <T,>(select: (state: ReturnType<typeof real.useBotStore.getState>) => T) => select(real.useBotStore.getState()),
      real.useBotStore
    )
  }
})

vi.mock('@/lib/shortcuts', () => ({ useGlobalShortcuts: () => {} }))

import App from '@/App'
import { AppShell } from '@/components/layout/AppShell'

function collectElements(node: React.ReactNode): Array<React.ReactElement<Record<string, any>>> {
  if (Array.isArray(node)) return node.flatMap(collectElements)
  if (!React.isValidElement<Record<string, any>>(node)) return []
  return [node, ...collectElements(node.props.children)]
}

function getGroupPaneKeys(selectedGroupChat: SelectedGroupChat) {
  useBotStore.setState({ selectedGroupChat, infoPanelOpen: true })
  const tree = App()
  const shell = collectElements(tree).find(el => el.type === AppShell)!
  const mainBoundary = shell.props.main as React.ReactElement<Record<string, any>>
  const mainArea = collectElements(mainBoundary).find(el => el.props.target === selectedGroupChat)!
  const asideBoundary = shell.props.aside as React.ReactElement<Record<string, any>>
  const asidePanel = collectElements(asideBoundary).find(el => el.props.target === selectedGroupChat)!
  return {
    mainResetKey: mainBoundary.props.resetKey,
    mainAreaKey: mainArea.key,
    asideResetKey: asideBoundary.props.resetKey,
    asidePanelKey: asidePanel.key
  }
}

describe('R5-UI-P1-4: App selectedGroupChatKey stability across representative handover', () => {
  const initial = useBotStore.getState()

  beforeEach(() => {
    useBotStore.setState(initial, true)
  })

  afterEach(() => {
    useBotStore.setState(initial, true)
  })

  it('keeps GroupChatArea and GroupChatInfoPanel mounted across same-gateway accountId/loginVersion handover', () => {
    const before = getGroupPaneKeys({
      group: 'gw-1',
      accountId: 'acc-a',
      loginVersion: 1,
      profile: 'default',
      roomId: 'room-1'
    })
    const afterHandover = getGroupPaneKeys({
      group: 'gw-1',
      accountId: 'acc-b',
      loginVersion: 7,
      profile: 'default',
      roomId: 'room-1'
    })

    expect(afterHandover).toEqual(before)
    expect(before.mainAreaKey).toBe('gw-1:default:room-1:live')
    expect(before.asidePanelKey).toBe('gw-1:default:room-1:live')
  })

  it('changes keys when room identity or classic mode changes and handles undefined profile', () => {
    const live = getGroupPaneKeys({
      group: 'gw-1',
      accountId: 'acc-a',
      loginVersion: 1,
      profile: undefined as unknown as string,
      roomId: 'room-1'
    })
    const classic = getGroupPaneKeys({
      group: 'gw-1',
      accountId: 'acc-a',
      loginVersion: 1,
      profile: '',
      roomId: 'room-1',
      classic: true
    })
    const otherRoom = getGroupPaneKeys({
      group: 'gw-1',
      accountId: 'acc-a',
      loginVersion: 1,
      profile: 'default',
      roomId: 'room-2'
    })

    expect(live.mainAreaKey).toBe('gw-1::room-1:live')
    expect(classic.mainAreaKey).toBe('gw-1::room-1:classic')
    expect(otherRoom.mainAreaKey).toBe('gw-1:default:room-2:live')
  })
})
