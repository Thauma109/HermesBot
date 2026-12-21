import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStore } from 'zustand/vanilla'
import { persist } from 'zustand/middleware'
import { createSeed } from '@/data/seed'
import type { Bot, ChatMessage } from '@/types'
import {
  clearWorkspaceHydrationFailed,
  flushWorkspacePersistence,
  isWorkspaceHydrationLocked,
  markWorkspaceHydrationFailed,
  mergePersistedWorkspace,
  workspaceStorage,
  type WorkspaceSnapshot
} from './botStorePersistence'
import type { HermesBotState } from './botStoreTypes'

function makeMemoryLocalStorage() {
  const store = new Map<string, string>()
  return {
    store,
    storage: {
      get length() { return store.size },
      clear: () => store.clear(),
      getItem: (k: string) => store.get(k) ?? null,
      key: (i: number) => [...store.keys()][i] ?? null,
      removeItem: (k: string) => { store.delete(k) },
      setItem: (k: string, v: string) => { store.set(k, v) }
    } as Storage
  }
}

describe('botStore workspace hydration safety', () => {
  const originalLocalStorage = globalThis.localStorage

  afterEach(() => {
    clearWorkspaceHydrationFailed()
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalLocalStorage,
      configurable: true,
      writable: true
    })
  })

  it('hydrates persisted bots with saved messages, custom avatar face, and custom groups cleanly', () => {
    const seed = createSeed()
    const current = {
      ...seed,
      botLastMessageMeta: {},
      inactiveFailedMessages: {},
      inactiveInterrupted: {},
      hermesReplies: {},
      replyingTo: {},
      selectedBotId: null,
      collapsedGroups: {},
      infoPanelOpen: true,
      infoPanelWidth: 320,
      readingPaneWidth: undefined,
      sidebarCollapsed: false,
      sidebarWidth: 260
    } as unknown as HermesBotState

    const bot: Bot = {
      id: 'bot_saved_1',
      name: '助手C',
      emoji: '🤖',
      description: '英语助手',
      groupId: 'g-study',
      platformId: 'hermes',
      accountIds: ['acc-1'],
      activeAccountId: 'acc-1',
      avatarShape: 'star',
      avatarColor: 'red',
      avatarEyeColor: 'white',
      memory: [],
      notes: '',
      hermesFace: {
        group: 'gw-1',
        profile: 'english',
        accountId: 'acc-1',
        title: '助手C',
        shape: 'blob',
        color: '#22c55e',
        animated: true
      },
      unread: 0,
      createdAt: 1000
    }
    const msg: ChatMessage = {
      id: 'm-1',
      botId: 'bot_saved_1',
      accountId: 'acc-1',
      role: 'bot',
      text: '上次聊到的内容',
      createdAt: 2000
    }
    const persisted = {
      groups: [
        { id: 'g-work', name: 'Workspace' },
        { id: 'g-study', name: '学习' }
      ],
      bots: [bot],
      accounts: {
        'acc-1': {
          id: 'acc-1',
          platformId: 'hermes',
          label: 'Hermes',
          displayName: '助手C',
          handle: '@english',
          status: 'online'
        }
      },
      messages: { bot_saved_1: [msg] },
      selectedBotId: 'bot_saved_1'
    }

    const merged = mergePersistedWorkspace(persisted, current)
    expect(merged.groups.map((g) => g.name)).toEqual(['Workspace', '学习'])
    expect(merged.bots).toHaveLength(1)
    expect(merged.bots[0]?.avatarShape).toBe('star')
    expect(merged.bots[0]?.avatarColor).toBe('red')
    expect(merged.bots[0]?.avatarEyeColor).toBe('white')
    expect(merged.bots[0]?.groupId).toBe('g-study')
    expect(merged.messages['bot_saved_1']).toHaveLength(1)
    expect(merged.botLastMessageMeta['bot_saved_1']).toMatchObject({
      count: 1,
      lastId: 'm-1',
      lastRole: 'bot',
      lastText: '上次聊到的内容'
    })
  })

  it('locks workspaceStorage writes when hydration fails so persisted localStorage cannot be overwritten with empty seed', () => {
    const { store, storage } = makeMemoryLocalStorage()
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true
    })

    const sentinel = JSON.stringify({ state: { bots: [{ id: 'bot_precious' }] }, version: 0 })
    store.set('hermes-bot-workspace-v1', sentinel)

    markWorkspaceHydrationFailed()
    expect(isWorkspaceHydrationLocked()).toBe(true)

    const emptySnapshot = {
      groups: [{ id: 'g-work', name: 'Workspace' }],
      bots: [],
      accounts: {},
      messages: {},
      inactiveFailedMessages: {},
      inactiveInterrupted: {},
      hermesReplies: {},
      replyingTo: {},
      selectedBotId: null,
      collapsedGroups: {},
      infoPanelOpen: true,
      infoPanelWidth: 320,
      readingPaneWidth: undefined,
      sidebarCollapsed: false,
      sidebarWidth: 260
    } as WorkspaceSnapshot

    workspaceStorage.setItem('hermes-bot-workspace-v1', { state: emptySnapshot, version: 0 })
    flushWorkspacePersistence()

    expect(store.get('hermes-bot-workspace-v1')).toBe(sentinel)

    workspaceStorage.removeItem('hermes-bot-workspace-v1')
    expect(isWorkspaceHydrationLocked()).toBe(false)
  })

  it.each([
    ['corrupted JSON', '{not-valid-json'],
    ['malformed null state', JSON.stringify({ version: 0, state: null })],
    ['non-object root', JSON.stringify(['unexpected'])]
  ])('locks persistence when localStorage has %s and refuses subsequent overwrites', (_label, badPayload) => {
    const { store, storage } = makeMemoryLocalStorage()
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true
    })
    store.set('hermes-bot-workspace-v1', badPayload)

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(() => workspaceStorage.getItem('hermes-bot-workspace-v1')).toThrow()
      expect(isWorkspaceHydrationLocked()).toBe(true)

      const emptySnapshot = {
        groups: [{ id: 'g-work', name: 'Workspace' }],
        bots: [],
        accounts: {},
        messages: {},
        inactiveFailedMessages: {},
        inactiveInterrupted: {},
        hermesReplies: {},
        replyingTo: {},
        selectedBotId: null,
        collapsedGroups: {},
        infoPanelOpen: true,
        infoPanelWidth: 320,
        readingPaneWidth: undefined,
        sidebarCollapsed: false,
        sidebarWidth: 260
      } as WorkspaceSnapshot

      workspaceStorage.setItem('hermes-bot-workspace-v1', { state: emptySnapshot, version: 0 })
      flushWorkspacePersistence()

      expect(store.get('hermes-bot-workspace-v1')).toBe(badPayload)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('locks persistence when localStorage.getItem throws and leaves genuinely empty storage unlocked', () => {
    const { store, storage } = makeMemoryLocalStorage()
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true
    })

    // Empty localStorage returns null without locking
    expect(workspaceStorage.getItem('hermes-bot-workspace-v1')).toBeNull()
    expect(isWorkspaceHydrationLocked()).toBe(false)

    // Throwing localStorage.getItem locks persistence and propagates error
    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        ...storage,
        getItem: () => {
          throw new Error('storage unreadable')
        }
      } as Storage,
      configurable: true,
      writable: true
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(() => workspaceStorage.getItem('hermes-bot-workspace-v1')).toThrow('storage unreadable')
      expect(isWorkspaceHydrationLocked()).toBe(true)
      expect(store.size).toBe(0)
    } finally {
      warnSpy.mockRestore()
    }
  })

  it('propagates read errors to Zustand persist onRehydrateStorage and preserves corrupt localStorage across writes', () => {
    const { store, storage } = makeMemoryLocalStorage()
    Object.defineProperty(globalThis, 'localStorage', {
      value: storage,
      configurable: true,
      writable: true
    })
    const corrupt = '{"version":0,"state":null}'
    store.set('hermes-bot-workspace-v1', corrupt)

    const rehydrateErrors: unknown[] = []
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const testStore = createStore(
        persist<{
          groups: WorkspaceSnapshot['groups']
          bots: WorkspaceSnapshot['bots']
          accounts: WorkspaceSnapshot['accounts']
          messages: WorkspaceSnapshot['messages']
          inactiveFailedMessages: WorkspaceSnapshot['inactiveFailedMessages']
          inactiveInterrupted: WorkspaceSnapshot['inactiveInterrupted']
          hermesReplies: WorkspaceSnapshot['hermesReplies']
          replyingTo: WorkspaceSnapshot['replyingTo']
          selectedBotId: WorkspaceSnapshot['selectedBotId']
          collapsedGroups: WorkspaceSnapshot['collapsedGroups']
          infoPanelOpen: WorkspaceSnapshot['infoPanelOpen']
          infoPanelWidth: WorkspaceSnapshot['infoPanelWidth']
          readingPaneWidth: WorkspaceSnapshot['readingPaneWidth']
          sidebarCollapsed: WorkspaceSnapshot['sidebarCollapsed']
          sidebarWidth: WorkspaceSnapshot['sidebarWidth']
        }>(
          () => ({
            groups: [{ id: 'g-work', name: 'Workspace' }],
            bots: [],
            accounts: {},
            messages: {},
            inactiveFailedMessages: {},
            inactiveInterrupted: {},
            hermesReplies: {},
            replyingTo: {},
            selectedBotId: null,
            collapsedGroups: {},
            infoPanelOpen: true,
            infoPanelWidth: 320,
            readingPaneWidth: undefined,
            sidebarCollapsed: false,
            sidebarWidth: 260
          }),
          {
            name: 'hermes-bot-workspace-v1',
            storage: workspaceStorage,
            onRehydrateStorage: () => (_state, error) => {
              if (error) {
                rehydrateErrors.push(error)
                markWorkspaceHydrationFailed()
              }
            }
          }
        )
      )

      expect(rehydrateErrors).toHaveLength(1)
      expect(isWorkspaceHydrationLocked()).toBe(true)

      testStore.setState({ sidebarCollapsed: true })
      flushWorkspacePersistence()
      expect(store.get('hermes-bot-workspace-v1')).toBe(corrupt)
    } finally {
      warnSpy.mockRestore()
    }
  })
})
