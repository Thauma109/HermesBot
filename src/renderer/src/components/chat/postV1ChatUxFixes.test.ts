import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { hermesAdapter } from '@adapters/hermes/HermesAdapter'
import { FilePenLine, TextCursorInput } from 'lucide-react'
import { Dialog } from '@/components/ui/Dialog'
import { Select } from '@/components/ui/Select'
import { useBotStore } from '@/store/botStore'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import { useHermesBackgroundProcessCount } from '@/store/hermesBackgroundProcesses'
import { useHermesSessionDetails } from '@/store/hermesSessionDetails'
import { hermesModelTargetKey, usePrefsStore } from '@/store/prefsStore'
import type { Bot, BotAccount, ChatMessage } from '@/types'
import { refreshDashboardProfiles } from '@/services/hermesProfiles'
import { AddBotDialog } from '@/components/add-bot/AddBotDialog'
import { HermesAccountsSettingsPanel } from '@/components/hermes/HermesAccountsSettingsPanel'
import { HermesJobsSection } from '@/components/hermes/HermesJobsSection'
import { HermesWorkspaceSection } from '@/components/hermes/HermesWorkspaceSection'
import { HermesSessionCommands } from '@/components/hermes/HermesSessionCommands'
import { SlashCommandMenu } from './ComposerWidgets'
import { BackgroundProcessStatus } from './BackgroundProcessStatus'
import { ChatHeader } from './ChatHeader'
import { Composer } from './Composer'
import { attachmentDraftFor, clearLostAttachmentDraft, composerDrafts, composerScope, saveComposerDraft } from './composerDrafts'
import { MessageBubble } from './MessageBubble'
import { MessageList } from './MessageList'

const missingFilesOverride = vi.hoisted(() => ({ current: undefined as undefined | Map<string, Array<{ name: string; size: number; type: string }>> }))
vi.mock('./composerDrafts', async (importOriginal) => {
  const real = await importOriginal<typeof import('./composerDrafts')>()
  return {
    ...real,
    lostAttachmentDraftFor: (scope: string) => missingFilesOverride.current?.get(scope) ?? real.lostAttachmentDraftFor(scope),
    clearLostAttachmentDraft: (scope: string) => {
      missingFilesOverride.current?.delete(scope)
      real.clearLostAttachmentDraft(scope)
    }
  }
})

vi.mock('@/components/layout/AppShell', () => ({ PANE_RESIZE_EVENT: 'test-pane-resize' }))
vi.mock('@/store/hermesBackgroundProcesses', () => ({
  useHermesBackgroundProcessCount: vi.fn(() => 0),
  beginBackgroundDetailRead: vi.fn(() => () => true)
}))

type Props = Record<string, any>
type Element = React.ReactElement<Props>
type Effect = { deps?: readonly unknown[]; cleanup?: () => void }

const hookRuntime = vi.hoisted(() => ({
  active: null as null | {
    useState: typeof React.useState
    useRef: typeof React.useRef
    useCallback: typeof React.useCallback
    useMemo: typeof React.useMemo
    useId: typeof React.useId
    useEffect: typeof React.useEffect
    useLayoutEffect: typeof React.useLayoutEffect
  }
}))

vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof React>()
  const useSyncExternalStore: typeof react.useSyncExternalStore = (_, snapshot) => snapshot()
  const wrap = <K extends keyof NonNullable<typeof hookRuntime.active>>(name: K) =>
    ((...args: unknown[]) => {
      const fn = hookRuntime.active?.[name] ?? react[name]
      return (fn as (...a: unknown[]) => unknown)(...args)
    }) as (typeof react)[K]
  const patched = {
    ...react,
    useSyncExternalStore,
    useState: wrap('useState'),
    useRef: wrap('useRef'),
    useCallback: wrap('useCallback'),
    useMemo: wrap('useMemo'),
    useId: wrap('useId'),
    useEffect: wrap('useEffect'),
    useLayoutEffect: wrap('useLayoutEffect')
  }
  return { ...patched, default: patched }
})

vi.mock('@/store/botStore', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/botStore')>()
  const current = real.useBotStore.getState
  return {
    ...real,
    useBotStore: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.useBotStore
    )
  }
})

vi.mock('@/store/hermesSessionDetails', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/hermesSessionDetails')>()
  const current = real.useHermesSessionDetails.getState
  return {
    ...real,
    useHermesSessionDetails: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.useHermesSessionDetails
    )
  }
})

vi.mock('@/store/hermesSessionActivity', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/hermesSessionActivity')>()
  const current = real.useHermesSessionActivity.getState
  return {
    ...real,
    useHermesSessionActivity: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.useHermesSessionActivity
    )
  }
})

vi.mock('@/store/hermesApprovalNotices', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/hermesApprovalNotices')>()
  const current = real.useHermesApprovalNotices.getState
  return {
    ...real,
    useHermesApprovalNotices: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.useHermesApprovalNotices
    )
  }
})

vi.mock('@/store/prefsStore', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/prefsStore')>()
  const current = real.usePrefsStore.getState
  return {
    ...real,
    usePrefsStore: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.usePrefsStore
    )
  }
})

vi.mock('@/store/hermesLogin', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/hermesLogin')>()
  return {
    ...real,
    useHermesLoginVersion: (accountId: string) => real.hermesLoginVersion(accountId)
  }
})

vi.mock('@/store/hermesClarifyRecords', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/hermesClarifyRecords')>()
  const current = real.useHermesClarifyRecords.getState
  return {
    ...real,
    useHermesClarifyRecords: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.useHermesClarifyRecords
    )
  }
})

vi.mock('@/store/hermesSubagentProgress', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/hermesSubagentProgress')>()
  const current = real.useHermesSubagentProgress.getState
  return {
    ...real,
    useHermesSubagentProgress: Object.assign(
      <T,>(select: (s: ReturnType<typeof current>) => T) => select(current()),
      real.useHermesSubagentProgress
    )
  }
})

function createHarness<T>(renderFn: () => T) {
  let cursor = 0
  let idSeq = 0
  const slots: any[] = []
  const pendingEffects: Array<() => void> = []
  const effectSlots = new Set<number>()
  const depsChanged = (prev: readonly unknown[] | undefined, next?: readonly unknown[]) =>
    !prev || !next || prev.length !== next.length || prev.some((v, i) => !Object.is(v, next[i]))

  const hooks: NonNullable<typeof hookRuntime.active> = {
    useState: (<S,>(initial: S | (() => S)) => {
      const i = cursor++
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? (initial as () => S)() : initial
      return [
        slots[i],
        (next: S | ((prev: S) => S)) => {
          slots[i] = typeof next === 'function' ? (next as (prev: S) => S)(slots[i]) : next
        }
      ]
    }) as typeof React.useState,
    useRef: (<V,>(initial: V) => {
      const i = cursor++
      return (slots[i] ??= { current: initial })
    }) as typeof React.useRef,
    useCallback: (<F extends (...args: any[]) => any>(cb: F, deps: readonly unknown[]) => {
      const i = cursor++
      if (depsChanged(slots[i]?.deps, deps)) slots[i] = { deps, value: cb }
      return slots[i].value
    }) as typeof React.useCallback,
    useMemo: (<V,>(factory: () => V, deps: readonly unknown[]) => {
      const i = cursor++
      if (depsChanged(slots[i]?.deps, deps)) slots[i] = { deps, value: factory() }
      return slots[i].value
    }) as typeof React.useMemo,
    useId: () => {
      const i = cursor++
      return (slots[i] ??= `:test-id-${++idSeq}:`)
    },
    useEffect: (cb, deps) => {
      const i = cursor++
      effectSlots.add(i)
      const prev: Effect | undefined = slots[i]
      if (depsChanged(prev?.deps, deps)) {
        pendingEffects.push(() => {
          prev?.cleanup?.()
          const cleanup = cb()
          slots[i] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
        })
      }
    },
    useLayoutEffect: (cb, deps) => {
      const i = cursor++
      effectSlots.add(i)
      const prev: Effect | undefined = slots[i]
      if (depsChanged(prev?.deps, deps)) {
        pendingEffects.push(() => {
          prev?.cleanup?.()
          const cleanup = cb()
          slots[i] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined }
        })
      }
    }
  }

  return {
    render(): T {
      cursor = 0
      hookRuntime.active = hooks
      try {
        const tree = renderFn()
        const runNow = pendingEffects.splice(0)
        for (const fn of runNow) fn()
        return tree
      } finally {
        hookRuntime.active = null
      }
    },
    unmount() {
      for (const i of effectSlots) {
        ;(slots[i] as Effect | undefined)?.cleanup?.()
      }
    }
  }
}

function collectElements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(collectElements)
  if (!React.isValidElement<Props>(node)) return []
  return [
    node,
    ...collectElements(node.props.children),
    ...collectElements(node.props.action),
    ...collectElements(node.props.footer),
    ...collectElements(node.props.headerStart)
  ]
}

function extractText(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(extractText).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!React.isValidElement<Props>(node)) return ''
  return extractText(node.props.children) + extractText(node.props.action) + extractText(node.props.footer)
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise<void>(resolve => queueMicrotask(resolve))
  }
}

function installBridgeRpc(rpc: ReturnType<typeof vi.fn>, extra?: Record<string, unknown>) {
  ;(globalThis as unknown as { window: Record<string, unknown> }).window = {
    electron: {
      hermes: {
        rpc,
        listAccounts: vi.fn().mockResolvedValue([]),
        ...extra
      }
    },
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn()
  }
}

const sampleAccount: BotAccount = {
  id: 'acc-ux',
  platformId: 'hermes',
  label: 'Hermes UX',
  displayName: 'Hermes UX',
  handle: 'http://127.0.0.1:8642',
  status: 'online'
}

const sampleBot: Bot = {
  id: 'bot-ux',
  name: 'Hermes UX',
  emoji: '🤖',
  description: '',
  platformId: 'hermes',
  groupId: 'grp-1',
  accountIds: ['acc-ux'],
  activeAccountId: 'acc-ux',
  activeSessionId: 'sess-ux',
  hermesFace: { group: 'gw-ux', profile: 'default', title: 'Hermes UX', shape: 'blob', color: '#4f46e5', animated: false },
  memory: [],
  notes: '',
  createdAt: 1_700_000_000_000,
  unread: 0
}

function makeMessage(overrides: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'hermes_10',
    botId: sampleBot.id,
    accountId: sampleAccount.id,
    role: 'user',
    text: 'hello',
    createdAt: 1_700_000_000_000,
    delivery: 'sent',
    ...overrides
  }
}

describe('Post-v1 Chat & Panel UX / A11y / PC / U632 fixes', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    hookRuntime.active = null
    useHermesSessionDetails.setState({ sessions: {} })
    useBotStore.setState({
      bots: [sampleBot],
      accounts: { [sampleAccount.id]: sampleAccount },
      selectedBotId: sampleBot.id,
      messages: { [sampleBot.id]: [] },
      typing: {},
      stopping: {},
      hermesQueueHeld: {},
      chatActionErrors: {},
      chatActionNotices: {},
      creatingHermesSessions: {},
      deletedHermesSessions: new Map(),
      addBotOpen: true,
      addBotKey: 1
    })
  })

  afterEach(() => {
    hookRuntime.active = null
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    delete (globalThis as unknown as { window?: unknown }).window
  })

  describe('1 & 4. MessageList regenerable filter & MessageBubble offline / queued-edit / rewind dialog', () => {
    it('excludes unsynced and attachment-only turns from regeneration and passes canWriteGateway', () => {
      installBridgeRpc(vi.fn())
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
      vi.stubGlobal('cancelAnimationFrame', vi.fn())
      const ListMemo = MessageList as unknown as { type: (p: any) => Element }
      const providerEl = ListMemo.type({
        bot: sampleBot,
        accounts: [sampleAccount],
        messages: [
          makeMessage({ id: 'hermes_10', role: 'user', text: 'text turn' }),
          makeMessage({ id: 'hermes_11', role: 'bot', text: 'reply 1' }),
          makeMessage({ id: 'relay', role: 'bot', botReplyTo: { name: 'peer' } }),
          makeMessage({ id: 'received', role: 'bot',
            relayRound: { direction: 'received', other: 'peer', question: 'q', answer: 'a', at: 1 },
            media: [{ kind: 'file', path: 'result.txt' }] }),
          makeMessage({ id: 'outgoing', role: 'bot',
            relayRound: { direction: 'sent', other: 'peer', question: 'q', answer: 'a', at: 1 } }),
          makeMessage({ id: 'msg_live', role: 'user', text: 'awaiting history' }),
          makeMessage({ id: 'live_answer', role: 'bot', text: 'latest reply' }),
          makeMessage({
            id: 'hermes_20',
            role: 'user',
            text: '   ',
            attachments: [{ id: 'f1', name: 'pic.png', mimeType: 'image/png', size: 64 }]
          }),
          makeMessage({ id: 'hermes_21', role: 'bot', text: 'reply 2 (pure attachment turn)' })
        ],
        typing: false,
        restoreWaiting: false
      })
      const TranscriptEl = providerEl.props.children as Element
      const harness = createHarness(() => (TranscriptEl.type as (p: any) => Element)(TranscriptEl.props))
      const tree = harness.render()
      const bubbles = collectElements(tree).filter(el => el.type === MessageBubble)
      const reply1Bubble = bubbles.find(b => b.props.message.id === 'hermes_11')
      const reply2Bubble = bubbles.find(b => b.props.message.id === 'hermes_21')
      expect(reply1Bubble?.props.canRegenerate).toBe(true)
      for (const id of ['relay', 'received', 'live_answer']) {
        expect(bubbles.find(b => b.props.message.id === id)?.props.canRegenerate).toBe(false)
      }
      expect(bubbles.find(b => b.props.message.id === 'outgoing')?.props.canRegenerate).toBe(true)
      expect(reply1Bubble?.props.canWriteGateway).toBe(true)
      expect(reply2Bubble?.props.canRegenerate).toBe(false)
      harness.unmount()

      const offlineProvider = ListMemo.type({
        bot: sampleBot,
        accounts: [{ ...sampleAccount, status: 'offline' }],
        messages: [makeMessage({ id: 'hermes_10', role: 'user', text: 'offline turn' })],
        typing: false,
        restoreWaiting: false
      })
      const OfflineTranscript = offlineProvider.props.children as Element
      const offlineHarness = createHarness(() => (OfflineTranscript.type as (p: any) => Element)(OfflineTranscript.props))
      const offlineTree = offlineHarness.render()
      const offlineBubble = collectElements(offlineTree).find(el => el.type === MessageBubble)
      expect(offlineBubble?.props.canWriteGateway).toBe(false)
      offlineHarness.unmount()
    })

    it('hides all gateway write actions in MessageBubble menu when account is offline', () => {
      const Bubble = MessageBubble as unknown as { type: (p: any) => Element }
      const renderMenuLabels = (props: Props) => {
        const harness = createHarness(() => Bubble.type(props))
        const tree = harness.render()
        harness.unmount()
        return collectElements(tree)
          .filter(el => typeof el.props.onSelect === 'function')
          .map(extractText)
      }

      // Online: user message shows branch, edit-and-resend, rewind
      const onlineUserLabels = renderMenuLabels({
        message: makeMessage({ id: 'hermes_10', role: 'user', text: 'hi' }),
        botPlatform: 'hermes',
        hasHermesFace: true,
        botActiveSessionId: 'sess-ux',
        canWriteGateway: true,
        isFirstInRun: true,
        isLastInRun: true
      })
      expect(onlineUserLabels).toContain('从此处分支')
      expect(onlineUserLabels).toContain('编辑并重发')
      expect(onlineUserLabels).toContain('回退到此处')

      // Offline via prop: all gateway write actions hidden, local copy/quote kept
      const offlineUserLabels = renderMenuLabels({
        message: makeMessage({ id: 'hermes_10', role: 'user', text: 'hi' }),
        botPlatform: 'hermes',
        hasHermesFace: true,
        botActiveSessionId: 'sess-ux',
        canWriteGateway: false,
        isFirstInRun: true,
        isLastInRun: true
      })
      expect(offlineUserLabels).not.toContain('从此处分支')
      expect(offlineUserLabels).not.toContain('编辑并重发')
      expect(offlineUserLabels).not.toContain('回退到此处')
      expect(offlineUserLabels).toContain('复制消息')

      // Offline via store account status fallback on assistant message: hides 重新生成 & 从此处分支
      useBotStore.setState({
        accounts: { [sampleAccount.id]: { ...sampleAccount, status: 'offline' } }
      })
      const offlineBotLabels = renderMenuLabels({
        message: makeMessage({ id: 'hermes_11', role: 'bot', text: 'answer' }),
        botPlatform: 'hermes',
        hasHermesFace: true,
        botActiveSessionId: 'sess-ux',
        canRegenerate: true,
        isFirstInRun: true,
        isLastInRun: true
      })
      expect(offlineBotLabels).not.toContain('重新生成')
      expect(offlineBotLabels).not.toContain('从此处分支')
      expect(offlineBotLabels).toContain('复制消息')
    })

    it.each(['保存', '取消'] as const)('keeps later composer sends separate during a queued edit (%s)', async action => {
      installBridgeRpc(vi.fn())
      vi.stubGlobal('requestAnimationFrame', vi.fn(() => 1))
      vi.stubGlobal('cancelAnimationFrame', vi.fn())
      let release!: () => void
      const busy = new Promise<void>(resolve => { release = resolve })
      const send = vi.spyOn(hermesAdapter, 'sendMessage').mockImplementation(async req => {
        await busy
        return { messageId: 'done', acceptedAt: Date.now(), sessionId: req.sessionId }
      })
      const store = useBotStore.getState
      const queue = (text: string) => store().sendMessage(sampleBot.id, text, undefined, true, 'queue')
      const first = store().sendMessage(sampleBot.id, 'active')
      const second = queue('original')
      const messages = store().messages[sampleBot.id]!
      const queued = messages.find(row => row.delivery === 'queued')!
      const List = MessageList as unknown as { type: (p: Props) => Element }
      const transcript = List.type({ bot: sampleBot, accounts: [sampleAccount], messages, typing: true }).props.children as Element
      const list = createHarness(() => (transcript.type as (p: Props) => Element)(transcript.props))
      const bubble = collectElements(list.render()).find(el => el.type === MessageBubble && el.props.message.id === queued.id)!
      const Bubble = MessageBubble as unknown as { type: (p: Props) => Element }
      const editor = createHarness(() => Bubble.type(bubble.props))
      const edit = collectElements(editor.render()).find(el => el.props['data-edit-queued-message'] === queued.id)!
      // Another eligible send arrived between rendering the row and clicking Edit.
      const before = queue('before')
      edit.props.onClick()
      const input = collectElements(editor.render()).find(el => el.type === 'textarea')!
      input.props.onChange({ target: { value: 'edited' } })
      const extra = queue('extra text')
      const tail = queue('more')
      collectElements(editor.render()).find(el => extractText(el).trim() === action)!.props.onClick()
      await flushMicrotasks()
      editor.unmount()
      list.unmount()
      release()
      await Promise.all([first, second, before, extra, tail])
      expect(send.mock.calls.map(([req]) => req.text)).toEqual([
        'active', action === '保存' ? 'edited' : 'original\n\nbefore', 'extra text\n\nmore'
      ])
      expect(input.props.value).toBe('original\n\nbefore')
    })

    it('exits queued inline editor with notice when message leaves queued state, guards Esc during submit, and shows inline error on failure', async () => {
      const Bubble = MessageBubble as unknown as { type: (p: any) => Element }
      let currentMsg = makeMessage({ id: 'msg-q1', role: 'user', delivery: 'queued', text: 'queued text' })
      let resolveEdit!: (ok: boolean) => void
      const onEditQueued = vi.fn(() => new Promise<boolean>(resolve => { resolveEdit = resolve }))

      const harness = createHarness(() =>
        Bubble.type({
          message: currentMsg,
          botPlatform: 'hermes',
          hasHermesFace: true,
          botActiveSessionId: 'sess-ux',
          canWriteGateway: true,
          onQueueAction: vi.fn(),
          onBeginEditQueued: () => currentMsg.text,
          onEditQueued,
          isFirstInRun: true,
          isLastInRun: true
        })
      )

      let tree = harness.render()
      const editBtn = collectElements(tree).find(el => el.props['data-edit-queued-message'] === 'msg-q1')!
      editBtn.props.onClick()
      tree = harness.render()

      // Editor opened -> start submitting -> Esc while editSubmitting must NOT close editor
      const textarea = collectElements(tree).find(el => el.type === 'textarea')!
      textarea.props.onChange({ target: { value: 'updated queued text' } })
      tree = harness.render()

      const saveBtn = collectElements(tree).find(el => extractText(el).trim() === '保存')!
      const submitPromise = saveBtn.props.onClick()
      saveBtn.props.onClick()
      editBtn.props.onClick()
      expect(onEditQueued).toHaveBeenCalledOnce()
      tree = harness.render()

      const busyTextarea = collectElements(tree).find(el => el.type === 'textarea')!
      expect(busyTextarea.props.value).toBe('updated queued text')
      const preventDefault = vi.fn()
      busyTextarea.props.onKeyDown({ key: 'Escape', preventDefault })
      tree = harness.render()
      expect(collectElements(tree).some(el => el.props['data-inline-message-editor'] === 'queued')).toBe(true)

      // Resolve failure -> stays open and displays inline role="alert" error
      resolveEdit(false)
      await submitPromise
      await flushMicrotasks()
      tree = harness.render()
      const errEl = collectElements(tree).find(el => el.props['data-inline-edit-error'] !== undefined)
      expect(errEl?.props.role).toBe('alert')
      expect(extractText(errEl)).toContain('无法保存')

      // Message transitions from queued -> sent: editor auto-closes and shows notice
      currentMsg = { ...currentMsg, delivery: 'sent' }
      tree = harness.render()
      tree = harness.render()
      expect(collectElements(tree).some(el => el.props['data-inline-message-editor'] !== undefined)).toBe(false)
      const noticeEl = collectElements(tree).find(el => el.props['data-queued-edit-notice'] !== undefined)
      expect(extractText(noticeEl)).toContain('该排队消息已发出或取消')
      harness.unmount()
    })

    it.each(['queued', 'rewind'] as const)('keeps an oversized inline edit open and focused (%s)', async mode => {
      const Bubble = MessageBubble as unknown as { type: (p: Props) => Element }
      const message = mode === 'queued' ? makeMessage({ id: 'queued', delivery: 'queued', replyQuote: 'x' }) : makeMessage()
      const onEditQueued = vi.fn()
      const harness = createHarness(() => Bubble.type({
        message, botPlatform: 'hermes', hasHermesFace: true, botActiveSessionId: 'sess-ux', canWriteGateway: true,
        onQueueAction: vi.fn(), onEditQueued, onBeginEditQueued: () => message.text
      }))
      const tree = collectElements(harness.render())
      if (mode === 'queued') tree.find(el => el.props['data-edit-queued-message'] === 'queued')!.props.onClick()
      else tree.find(el => el.props.onSelect && extractText(el).includes('编辑并重发'))!.props.onSelect()
      const input = collectElements(harness.render()).find(el => el.type === 'textarea')!
      const focus = vi.fn()
      input.props.ref.current = { focus }
      const value = 'x'.repeat(mode === 'queued' ? 199_996 : 200_001)
      input.props.onChange({ target: { value } })
      collectElements(harness.render()).find(el => el.type === 'textarea')!.props.onKeyDown({
        key: 'Enter', ctrlKey: true, preventDefault: vi.fn()
      })
      await flushMicrotasks()
      const edited = collectElements(harness.render())
      expect(edited.find(el => el.type === 'textarea')?.props.value.length).toBe(value.length)
      expect(extractText(edited.find(el => el.props.role === 'alert'))).toContain('200000')
      expect(onEditQueued.mock.calls.length).toBe(0)
      expect(focus).toHaveBeenCalled()
      harness.unmount()
    })

    it('focuses Cancel by default in rewind confirmation Dialog and shows rewindError inside Dialog on failure', async () => {
      const Bubble = MessageBubble as unknown as { type: (p: any) => Element }
      const rewindSpy = vi.fn(async () => {
        useBotStore.setState({ chatActionErrors: { [sampleBot.id]: '网关拒绝回退：会话已锁定' } })
        return null
      })
      useBotStore.setState({
        rewindHermesSession: rewindSpy as unknown as ReturnType<typeof useBotStore.getState>['rewindHermesSession']
      })

      const harness = createHarness(() =>
        Bubble.type({
          message: makeMessage({ id: 'hermes_15', role: 'user', text: 'rewind target' }),
          botPlatform: 'hermes',
          hasHermesFace: true,
          botActiveSessionId: 'sess-ux',
          canWriteGateway: true,
          isFirstInRun: true,
          isLastInRun: true
        })
      )

      let tree = harness.render()
      const rewindItem = collectElements(tree).find(el => typeof el.props.onSelect === 'function' && extractText(el).includes('回退到此处'))!
      rewindItem.props.onSelect()
      tree = harness.render()

      const dialog = collectElements(tree).find(el => el.type === Dialog && el.props.title === '回退到此消息？')!
      expect(dialog.props.open).toBe(true)
      expect(typeof dialog.props.onOpenAutoFocus).toBe('function')

      // Verify onOpenAutoFocus prevents default and focuses the Cancel button ref
      const cancelBtn = collectElements(dialog.props.footer).find(el => extractText(el).trim() === '取消')!
      const focusSpy = vi.fn()
      const cancelRef = cancelBtn.props.ref as { current: unknown } | undefined
      expect(cancelRef).toBeDefined()
      cancelRef!.current = { focus: focusSpy }
      const autoFocusEvt = { preventDefault: vi.fn() }
      dialog.props.onOpenAutoFocus(autoFocusEvt)
      expect(autoFocusEvt.preventDefault).toHaveBeenCalledOnce()
      expect(focusSpy).toHaveBeenCalledOnce()

      // Confirm rewind -> fails -> dialog stays open and renders inline role="alert" rewindError
      const confirmBtn = collectElements(dialog.props.footer).find(el => extractText(el).trim() === '确认回退')!
      await confirmBtn.props.onClick()
      await flushMicrotasks()
      tree = harness.render()

      const updatedDialog = collectElements(tree).find(el => el.type === Dialog && el.props.title === '回退到此消息？')!
      expect(updatedDialog.props.open).toBe(true)
      const errNode = collectElements(updatedDialog.props.children).find(el => el.props['data-rewind-error'] !== undefined)
      expect(errNode?.props.role).toBe('alert')
      expect(extractText(errNode)).toContain('网关拒绝回退：会话已锁定')
      harness.unmount()
    })
  })

  it.each(['enter', 'steer', 'stop-and-send'] as const)('shows a queued next turn while preserving explicit actions (%s)', action => {
    installBridgeRpc(vi.fn())
    const scope = composerScope(sampleBot)
    const target = hermesModelTargetKey(sampleBot.activeAccountId, sampleBot.activeSessionId)
    const onSend = vi.fn()
    saveComposerDraft(scope, 'Next turn')
    usePrefsStore.getState().setPendingHermesReasoning(target, 'high')
    const harness = createHarness(() => Composer({ bot: sampleBot, account: sampleAccount, typing: true, onSend, onConnect: vi.fn() }))
    try {
      const tree = collectElements(harness.render())
      expect(tree.find(el => el.key === 'send')?.props['aria-label']).toBe('排队')
      const input = tree.find(el => el.type === 'textarea')!
      expect(input.props.placeholder).toContain('排队')
      if (action === 'enter') input.props.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault: vi.fn() })
      else {
        const menu = tree.find(el => el.props.sendActions)!
        const item = collectElements(menu.props.sendActions).find(el => el.key === action)!
        expect(item.props.disabled).toBeFalsy()
        item.props.onSelect()
      }
      expect(onSend.mock.calls[0]?.[2]).toBe(action === 'enter' ? 'queue' : action === 'steer' ? 'steer-only' : action)
    } finally {
      harness.unmount()
      usePrefsStore.getState().setPendingHermesReasoning(target)
      saveComposerDraft(scope, '')
    }
  })

  it.each(['quote', 'steer', 'menu', 'enter'] as const)('keeps an oversized Dashboard draft and focus (%s)', async kind => {
    installBridgeRpc(vi.fn())
    vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() })
    const scope = composerScope(sampleBot)
    const draft = attachmentDraftFor(scope)
    const onSend = vi.fn()
    const text = kind === 'quote' ? 'x'.repeat(199_996) : (kind === 'steer' ? '/steer ' : '') + 'x'.repeat(200_001)
    saveComposerDraft(scope, text)
    if (kind === 'quote') {
      useBotStore.getState().setReplyTarget(sampleBot.id, { messageId: 'q', entryId: 'q', role: 'bot', quote: 'x' })
      await draft.add([new File(['x'], 'test.txt', { type: 'text/plain' })])
    }
    const harness = createHarness(() => Composer({ bot: sampleBot, account: sampleAccount, typing: true, onSend, onConnect: vi.fn() }))
    try {
      const tree = collectElements(harness.render())
      const focus = vi.fn()
      const input = tree.find(el => el.type === 'textarea')!
      input.props.ref.current = { focus }
      if (kind === 'menu') {
        const menu = tree.find(el => el.props.sendActions)!
        const preventDefault = vi.fn()
        collectElements(menu.props.sendActions).find(el => el.key === 'stop-and-send')!.props.onSelect()
        menu.props.onCloseAutoFocus({ preventDefault })
        expect(preventDefault).toHaveBeenCalledOnce()
        menu.props.onCloseAutoFocus({ preventDefault })
        expect(preventDefault).toHaveBeenCalledOnce()
      } else if (kind === 'enter') {
        input.props.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault: vi.fn() })
      } else {
        tree.find(el => el.key === 'send')!.props.onClick()
      }
      await flushMicrotasks()
      expect(onSend.mock.calls.length).toBe(0)
      expect(composerDrafts.get(scope)?.length).toBe(text.length)
      if (kind === 'quote') {
        expect(draft.snapshot()).toHaveLength(1)
        expect(useBotStore.getState().replyingTo[scope]?.quote).toBe('x')
      }
      const after = collectElements(harness.render())
      expect(after.find(el => el.type === 'textarea')?.props.value.length).toBe(text.length)
      expect(extractText(after.find(el => el.props.role === 'alert'))).toContain('200000')
      expect(focus).toHaveBeenCalled()
      input.props.onChange({ target: { value: 'fixed' } })
      harness.render()
      const corrected = collectElements(harness.render())
      expect(corrected.some(el => el.props.role === 'alert')).toBe(false)
      corrected.find(el => el.key === 'send')!.props.onClick()
      expect(onSend).toHaveBeenCalledOnce()
      expect(composerDrafts.has(scope)).toBe(false)
    } finally {
      harness.unmount()
      useBotStore.getState().setReplyTarget(sampleBot.id, null)
      saveComposerDraft(scope, '')
      draft.clear()
    }
  })

  describe('2. Composer queue-held bar error display & retry', () => {
    it('shows inline alert inside queue-held bar when resumeHermesQueue fails and clears it on retry success', async () => {
      installBridgeRpc(vi.fn().mockResolvedValue({ ok: true, data: {} }))
      const resumeSpy = vi.fn()
        .mockImplementationOnce(async () => {
          useBotStore.setState({ chatActionErrors: { [sampleBot.id]: '网关暂不可达，恢复失败' } })
          return false
        })
        .mockImplementationOnce(async () => {
          useBotStore.setState({ hermesQueueHeld: {}, chatActionErrors: {} })
          return true
        })
      useBotStore.setState({
        hermesQueueHeld: { [sampleBot.id]: true },
        resumeHermesQueue: resumeSpy as unknown as ReturnType<typeof useBotStore.getState>['resumeHermesQueue']
      })

      const harness = createHarness(() =>
        Composer({
          bot: sampleBot,
          account: sampleAccount,
          typing: false,
          onSend: vi.fn(),
          onCancel: vi.fn(),
          onConnect: vi.fn()
        })
      )

      let tree = harness.render()
      const resumeBtn = collectElements(tree).find(el => el.props['data-resume-queue-btn'] !== undefined)!
      resumeBtn.props.onClick()
      await flushMicrotasks()
      tree = harness.render()

      // Still held and displays error alert inside queue-held bar
      expect(collectElements(tree).some(el => el.props['data-queue-held-bar'] !== undefined)).toBe(true)
      const errEl = collectElements(tree).find(el => el.props['data-resume-queue-error'] !== undefined)
      expect(errEl?.props.role).toBe('alert')
      expect(extractText(errEl)).toContain('网关暂不可达，恢复失败')

      // Retry succeeds -> queue-held bar disappears
      const retryBtn = collectElements(tree).find(el => el.props['data-resume-queue-btn'] !== undefined)!
      retryBtn.props.onClick()
      await flushMicrotasks()
      tree = harness.render()
      expect(collectElements(tree).some(el => el.props['data-queue-held-bar'] !== undefined)).toBe(false)
      harness.unmount()
    })

    it('guards executeCommand & session commands during sendPaused and suppresses slash suggestions when missingFiles exist', async () => {
      const rpc = vi.fn().mockResolvedValue({ ok: true, data: {} })
      installBridgeRpc(rpc)
      const scope = composerScope(sampleBot)
      saveComposerDraft(scope, '/co')
      const onSend = vi.fn()

      // 1) During sendPaused (pendingRewind / pendingNavigation), executeCommand is blocked and session commands are disabled.
      const pausedHarness = createHarness(() =>
        Composer({
          bot: sampleBot,
          account: sampleAccount,
          typing: true,
          pendingRewind: true,
          onSend,
          onConnect: vi.fn()
        })
      )
      try {
        const tree = pausedHarness.render()
        const cmdEl = collectElements(tree).find(el => el.type === HermesSessionCommands)!
        expect(cmdEl.props.sendPaused).toBe(true)
        expect(cmdEl.props.sendActions).toBeUndefined()
        // Render HermesSessionCommands directly to confirm compress / usage / export / new are all disabled when sendPaused.
        const cmdHarness = createHarness(() => HermesSessionCommands(cmdEl.props as Parameters<typeof HermesSessionCommands>[0]))
        try {
          const cmdTree = cmdHarness.render()
          const commandItems = collectElements(cmdTree).filter(el => typeof el.props.onSelect === 'function' && el.key)
          expect(commandItems.map(el => el.key)).toEqual(['compress', 'usage', 'export', 'new'])
          expect(commandItems.every(el => el.props.disabled === true)).toBe(true)
        } finally {
          cmdHarness.unmount()
        }
        // Calling a stale menu callback while sendPaused must not execute any RPC.
        rpc.mockClear()
        cmdEl.props.onCommand('compress', false)
        await flushMicrotasks()
        expect(rpc).not.toHaveBeenCalled()
      } finally {
        pausedHarness.unmount()
      }

      // 2) When missingFiles is non-empty, slash suggestions stay hidden even while focused; clearing missingFiles restores them.
      vi.stubGlobal('document', {
        hidden: false,
        getElementById: () => null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn()
      })
      missingFilesOverride.current = new Map([[scope, [{ name: 'lost.pdf', size: 10, type: 'application/pdf' }]]])
      const missingHarness = createHarness(() =>
        Composer({
          bot: sampleBot,
          account: sampleAccount,
          typing: false,
          onSend,
          onConnect: vi.fn()
        })
      )
      try {
        let tree = missingHarness.render()
        const input = collectElements(tree).find(el => el.type === 'textarea')!
        input.props.onFocus()
        tree = missingHarness.render()
        expect(collectElements(tree).some(el => el.type === SlashCommandMenu)).toBe(false)

        clearLostAttachmentDraft(scope)
        tree = missingHarness.render()
        expect(collectElements(tree).some(el => el.type === SlashCommandMenu)).toBe(true)
      } finally {
        missingHarness.unmount()
        missingFilesOverride.current = undefined
        saveComposerDraft(scope, '')
      }
    })

    it('does not steal new focus in Composer onCloseAutoFocus after oversized menu send', () => {
      installBridgeRpc(vi.fn())
      vi.stubGlobal('localStorage', { getItem: () => null, setItem: vi.fn() })
      const body = { tagName: 'BODY' }
      const otherControl = { tagName: 'INPUT' }
      const doc = { body, activeElement: otherControl as unknown }
      vi.stubGlobal('document', doc)
      const scope = composerScope(sampleBot)
      saveComposerDraft(scope, 'x'.repeat(200_001))
      const harness = createHarness(() => Composer({
        bot: sampleBot, account: sampleAccount, typing: true, onSend: vi.fn(), onConnect: vi.fn()
      }))
      try {
        const tree = collectElements(harness.render())
        const focus = vi.fn()
        const input = tree.find(el => el.type === 'textarea')!
        input.props.ref.current = { focus }
        const menu = tree.find(el => el.type === HermesSessionCommands)!
        collectElements(menu.props.sendActions).find(el => el.key === 'stop-and-send')!.props.onSelect()

        // Focus moved to another control before menu exit finished: must NOT steal focus.
        const movedEvent = { preventDefault: vi.fn() }
        menu.props.onCloseAutoFocus(movedEvent)
        expect(focus).not.toHaveBeenCalled()
        expect(movedEvent.preventDefault).not.toHaveBeenCalled()

        // Flag was cleared, so a later menu close back to body will not unexpectedly focus composer either.
        doc.activeElement = body
        const laterEvent = { preventDefault: vi.fn() }
        menu.props.onCloseAutoFocus(laterEvent)
        expect(focus).not.toHaveBeenCalled()
        expect(laterEvent.preventDefault).not.toHaveBeenCalled()

        // Trigger again while activeElement === body: restores focus to composer once.
        collectElements(menu.props.sendActions).find(el => el.key === 'stop-and-send')!.props.onSelect()
        const bodyEvent = { preventDefault: vi.fn() }
        menu.props.onCloseAutoFocus(bodyEvent)
        expect(bodyEvent.preventDefault).toHaveBeenCalledOnce()
        expect(focus).toHaveBeenCalledOnce()
      } finally {
        harness.unmount()
        saveComposerDraft(scope, '')
      }
    })
  })

  describe('4. ChatHeader workspace popover guards, IME & responsive layout', () => {
    it('closes workspace dialog and clears state on session/offline/loginVersion changes, guards IME Enter, and drops stale async responses', async () => {
      const Header = ChatHeader as unknown as { type: (p: { bot: Bot }) => Element }
      let resolveSwitch!: (v: unknown) => void
      const rpc = vi.fn(() => new Promise(resolve => { resolveSwitch = resolve }))
      installBridgeRpc(rpc)

      let activeBot: Bot = { ...sampleBot, activeSessionId: 'sess-1' }
      useBotStore.setState({ bots: [activeBot] })

      const harness = createHarness(() => Header.type({ bot: activeBot }))
      let tree = harness.render()

      // Responsive workspace button hides long text on narrow screens via hidden sm:inline
      const wsBtn = collectElements(tree).find(el => el.props['data-session-workspace-btn'] !== undefined)!
      expect(wsBtn.props['aria-label']).toContain('工作目录')
      const wsLabelSpan = collectElements(wsBtn).find(el => el.type === 'span')!
      expect(wsLabelSpan.props.className).toContain('hidden')
      expect(wsLabelSpan.props.className).toContain('@[520px]:inline')

      // Open dialog & type a path
      wsBtn.props.onClick()
      tree = harness.render()
      const input = collectElements(tree).find(el => el.props['aria-label'] === '会话工作目录路径')!
      input.props.onChange({ target: { value: '/workspace/app' } })
      tree = harness.render()

      // IME composing Enter & keyCode 229 must NOT trigger submit
      const liveInput = collectElements(tree).find(el => el.props['aria-label'] === '会话工作目录路径')!
      liveInput.props.onKeyDown({ key: 'Enter', keyCode: 13, nativeEvent: { isComposing: true }, preventDefault: vi.fn() })
      liveInput.props.onKeyDown({ key: 'Enter', keyCode: 229, nativeEvent: { isComposing: false }, preventDefault: vi.fn() })
      expect(rpc).not.toHaveBeenCalled()

      // Normal Enter submits setSessionWorkspace
      liveInput.props.onKeyDown({ key: 'Enter', keyCode: 13, nativeEvent: { isComposing: false }, preventDefault: vi.fn() })
      expect(rpc).toHaveBeenCalledWith({
        accountId: sampleAccount.id,
        op: 'setSessionWorkspace',
        sessionId: 'sess-1',
        cwd: '/workspace/app'
      })

      // Switch session while RPC is in flight -> dialog auto-closes & draft clears
      activeBot = { ...sampleBot, activeSessionId: 'sess-2' }
      useBotStore.setState({ bots: [activeBot] })
      tree = harness.render()
      tree = harness.render()
      const closedDialog = collectElements(tree).find(el => el.type === Dialog && el.props.title === '当前会话工作目录')!
      expect(closedDialog.props.open).toBe(false)

      // Late RPC response from sess-1 must NOT write cwd into store
      resolveSwitch({ ok: true, data: { cwd: '/workspace/app' } })
      await flushMicrotasks()
      expect(useHermesSessionDetails.getState().sessions[hermesModelTargetKey(sampleAccount.id, 'sess-1')]?.cwd).toBeUndefined()

      // Reopen on sess-2 then bump loginVersion -> auto-closes
      collectElements(tree).find(el => el.props['data-session-workspace-btn'] !== undefined)!.props.onClick()
      tree = harness.render()
      expect(collectElements(tree).find(el => el.type === Dialog && el.props.title === '当前会话工作目录')!.props.open).toBe(true)

      invalidateHermesLogin([sampleAccount.id])
      tree = harness.render()
      tree = harness.render()
      expect(collectElements(tree).find(el => el.type === Dialog && el.props.title === '当前会话工作目录')!.props.open).toBe(false)
      harness.unmount()
    })

    it('resets workspaceSaving immediately on session switch and ignores stale request finally while session B is saving', async () => {
      const Header = ChatHeader as unknown as { type: (p: { bot: Bot }) => Element }
      let resolveSessionA!: (v: unknown) => void
      let resolveSessionB!: (v: unknown) => void
      const rpc = vi.fn((req: Record<string, unknown>) => {
        if (req.sessionId === 'sess-a') return new Promise(resolve => { resolveSessionA = resolve })
        if (req.sessionId === 'sess-b') return new Promise(resolve => { resolveSessionB = resolve })
        return Promise.resolve({ ok: true, data: {} })
      })
      installBridgeRpc(rpc)

      let activeBot: Bot = { ...sampleBot, activeSessionId: 'sess-a' }
      useBotStore.setState({ bots: [activeBot] })

      const harness = createHarness(() => Header.type({ bot: activeBot }))
      let tree = harness.render()

      // Start workspace switch in session A
      collectElements(tree).find(el => el.props['data-session-workspace-btn'] !== undefined)!.props.onClick()
      tree = harness.render()
      collectElements(tree).find(el => el.props['aria-label'] === '会话工作目录路径')!.props.onChange({ target: { value: '/ws/a' } })
      tree = harness.render()
      const submitBtnA = collectElements(tree).find(el => extractText(el).trim() === '切换目录')!
      submitBtnA.props.onClick()
      tree = harness.render()
      expect(collectElements(tree).some(el => extractText(el).trim() === '正在切换…')).toBe(true)

      // Switch to session B while session A RPC is still in flight -> workspaceSaving resets immediately
      activeBot = { ...sampleBot, activeSessionId: 'sess-b' }
      useBotStore.setState({ bots: [activeBot] })
      tree = harness.render()
      tree = harness.render()

      collectElements(tree).find(el => el.props['data-session-workspace-btn'] !== undefined)!.props.onClick()
      tree = harness.render()
      const inputB = collectElements(tree).find(el => el.props['aria-label'] === '会话工作目录路径')!
      expect(inputB.props.disabled).toBe(false)
      expect(collectElements(tree).some(el => extractText(el).trim() === '切换目录')).toBe(true)

      // Submit workspace switch in session B
      inputB.props.onChange({ target: { value: '/ws/b' } })
      tree = harness.render()
      collectElements(tree).find(el => extractText(el).trim() === '切换目录')!.props.onClick()
      tree = harness.render()
      expect(collectElements(tree).some(el => extractText(el).trim() === '正在切换…')).toBe(true)
      expect(collectElements(tree).find(el => el.props['aria-label'] === '会话工作目录路径')!.props.disabled).toBe(true)

      // Session A's slow RPC finally finishes -> must NOT clear session B's workspaceSaving
      resolveSessionA({ ok: true, data: { cwd: '/ws/a' } })
      await flushMicrotasks()
      tree = harness.render()
      expect(collectElements(tree).some(el => extractText(el).trim() === '正在切换…')).toBe(true)
      expect(collectElements(tree).find(el => el.props['aria-label'] === '会话工作目录路径')!.props.disabled).toBe(true)
      expect(useHermesSessionDetails.getState().sessions[hermesModelTargetKey(sampleAccount.id, 'sess-a')]?.cwd).toBeUndefined()

      // Session B's own RPC finishes -> resets workspaceSaving, closes dialog, updates session B cwd
      resolveSessionB({ ok: true, data: { cwd: '/ws/b' } })
      await flushMicrotasks()
      tree = harness.render()
      const dialogAfterB = collectElements(tree).find(el => el.type === Dialog && el.props.title === '当前会话工作目录')!
      expect(dialogAfterB.props.open).toBe(false)
      expect(collectElements(tree).some(el => extractText(el).trim() === '正在切换…')).toBe(false)
      expect(useHermesSessionDetails.getState().sessions[hermesModelTargetKey(sampleAccount.id, 'sess-b')]?.cwd).toBe('/ws/b')
      harness.unmount()
    })

    it('ignores stale session A response after A -> B -> A session round-trip while a new request is active', async () => {
      const Header = ChatHeader as unknown as { type: (p: { bot: Bot }) => Element }
      let resolveFirstA!: (v: unknown) => void
      let resolveSecondA!: (v: unknown) => void
      let aCalls = 0
      const rpc = vi.fn((req: Record<string, unknown>) => {
        if (req.sessionId === 'sess-a') {
          aCalls += 1
          return new Promise(resolve => {
            if (aCalls === 1) resolveFirstA = resolve
            else resolveSecondA = resolve
          })
        }
        return Promise.resolve({ ok: true, data: {} })
      })
      installBridgeRpc(rpc)

      let activeBot: Bot = { ...sampleBot, activeSessionId: 'sess-a' }
      useBotStore.setState({ bots: [activeBot] })

      const harness = createHarness(() => Header.type({ bot: activeBot }))
      let tree = harness.render()

      // Request #1 on session A
      collectElements(tree).find(el => el.props['data-session-workspace-btn'] !== undefined)!.props.onClick()
      tree = harness.render()
      collectElements(tree).find(el => el.props['aria-label'] === '会话工作目录路径')!.props.onChange({ target: { value: '/ws/a-old' } })
      tree = harness.render()
      collectElements(tree).find(el => extractText(el).trim() === '切换目录')!.props.onClick()
      tree = harness.render()

      // Switch A -> B -> A
      activeBot = { ...sampleBot, activeSessionId: 'sess-b' }
      useBotStore.setState({ bots: [activeBot] })
      tree = harness.render()
      activeBot = { ...sampleBot, activeSessionId: 'sess-a' }
      useBotStore.setState({ bots: [activeBot] })
      tree = harness.render()

      // Open dialog again on session A and start Request #2
      collectElements(tree).find(el => el.props['data-session-workspace-btn'] !== undefined)!.props.onClick()
      tree = harness.render()
      collectElements(tree).find(el => el.props['aria-label'] === '会话工作目录路径')!.props.onChange({ target: { value: '/ws/a-new' } })
      tree = harness.render()
      collectElements(tree).find(el => extractText(el).trim() === '切换目录')!.props.onClick()
      tree = harness.render()

      // Stale Request #1 resolves -> must NOT write old cwd, set error, or close Request #2's dialog
      resolveFirstA({ ok: true, data: { cwd: '/ws/a-old' } })
      await flushMicrotasks()
      tree = harness.render()
      expect(collectElements(tree).find(el => el.type === Dialog && el.props.title === '当前会话工作目录')!.props.open).toBe(true)
      expect(collectElements(tree).some(el => extractText(el).trim() === '正在切换…')).toBe(true)
      expect(useHermesSessionDetails.getState().sessions[hermesModelTargetKey(sampleAccount.id, 'sess-a')]?.cwd).toBeUndefined()

      // Request #2 resolves -> applies new cwd and closes dialog
      resolveSecondA({ ok: true, data: { cwd: '/ws/a-new' } })
      await flushMicrotasks()
      tree = harness.render()
      expect(collectElements(tree).find(el => el.type === Dialog && el.props.title === '当前会话工作目录')!.props.open).toBe(false)
      expect(useHermesSessionDetails.getState().sessions[hermesModelTargetKey(sampleAccount.id, 'sess-a')]?.cwd).toBe('/ws/a-new')
      harness.unmount()
    })
  })

  describe('5. HermesWorkspaceSection managed mode, icons, reset & loginVersion guard', () => {
    it('shows distinct edit/rename icons in fs mode, hides rename & resets state in managed mode, and keys/guards WorkspaceEditor', async () => {
      let resolveFileRead!: (v: unknown) => void
      const rpc = vi.fn((req: Record<string, unknown>) => {
        if (req.op === 'listWorkspaceFiles') {
          return Promise.resolve({
            ok: true,
            data: {
              path: req.mode === 'fs' ? '/repo' : '/managed',
              entries: [
                { name: 'README.md', path: 'README.md', isDirectory: false, size: 42 }
              ]
            }
          })
        }
        if (req.op === 'readWorkspaceFile') {
          return new Promise(resolve => { resolveFileRead = resolve })
        }
        return Promise.resolve({ ok: true, data: {} })
      })
      installBridgeRpc(rpc)

      const sectionEl = HermesWorkspaceSection({ accountId: sampleAccount.id }) as Element
      const FilesEl = sectionEl.props.children as Element
      const harness = createHarness(() => (FilesEl.type as (p: any) => Element)(FilesEl.props))

      harness.render()
      await flushMicrotasks()
      let tree = harness.render()

      // In fs mode: both Edit (FilePenLine) and Rename (TextCursorInput) buttons exist with distinct icons
      const editBtn = collectElements(tree).find(el => el.props.label === '编辑 README.md')!
      const renameBtn = collectElements(tree).find(el => el.props.label === '重命名 README.md')!
      expect(editBtn).toBeDefined()
      expect(renameBtn).toBeDefined()
      expect(collectElements(editBtn).some(el => el.type === FilePenLine)).toBe(true)
      expect(collectElements(renameBtn).some(el => el.type === TextCursorInput)).toBe(true)

      // Open editor and check key === `${mode}:${file.path}` + loginVersion guard on WorkspaceEditor
      editBtn.props.onClick()
      tree = harness.render()
      const editorEl = collectElements(tree).find(el => typeof el.type === 'function' && el.props.entry?.path === 'README.md')!
      expect(editorEl.key).toBe('fs:README.md')

      // Mount WorkspaceEditor and invalidate loginVersion while readWorkspaceFile is in flight
      const editorHarness = createHarness(() => (editorEl.type as (p: any) => Element)(editorEl.props))
      editorHarness.render()
      invalidateHermesLogin([sampleAccount.id])
      resolveFileRead({ ok: true, data: { path: 'README.md', text: 'stale-secret', byteSize: 12 } })
      await flushMicrotasks()
      const editorTreeAfterLoginChange = editorHarness.render()
      expect(extractText(editorTreeAfterLoginChange)).not.toContain('stale-secret')
      editorHarness.unmount()

      // Open rename dialog then switch mode to managed -> rename button hidden and rename/editor dialogs reset
      renameBtn.props.onClick()
      tree = harness.render()
      expect(collectElements(tree).some(el => el.props.title === '重命名')).toBe(true)

      const modeSelect = collectElements(tree).find(el => el.type === Select && el.props['aria-label'] === '文件位置')!
      modeSelect.props.onValueChange('managed')
      harness.render()
      await flushMicrotasks()
      tree = harness.render()

      expect(collectElements(tree).some(el => el.props.label === '重命名 README.md')).toBe(false)
      expect(collectElements(tree).some(el => el.props.title === '重命名')).toBe(false)
      expect(collectElements(tree).some(el => typeof el.type === 'function' && el.props.entry?.path === 'README.md')).toBe(false)
      harness.unmount()
    })
  })

  describe('6. BackgroundProcessStatus A11y + PC + U632', () => {
    it('keeps BackgroundProcessStatus trigger keyboard-focusable and shows stopError inside summary while collapsed', async () => {
      vi.mocked(useHermesBackgroundProcessCount).mockReturnValue(2)
      const rpc = vi.fn(async (req: Record<string, unknown>) => {
        if (req.op === 'sessionBackgroundProcessDetails') {
          return {
            ok: true,
            data: [
              { id: 'proc-1', command: 'sleep 99', status: 'running', pid: 101 },
              { id: 'proc-2', command: 'tail -f log', status: 'running', pid: 102 }
            ]
          }
        }
        if (req.op === 'stopBackgroundProcess') {
          return { ok: false, status: 500, message: '无法终止进程 proc-1' }
        }
        return { ok: true, data: {} }
      })
      installBridgeRpc(rpc)

      // 1) Trigger button has no tabindex="-1" and has focus-visible ring
      const html = renderToStaticMarkup(
        React.createElement(BackgroundProcessStatus, { bot: sampleBot, composerRef: { current: null } })
      )
      expect(html).not.toContain('tabindex="-1"')
      expect(html).toContain('focus-visible:outline-2')

      // 2) Open modal with 2 processes (so both rows default to collapsed: expanded === false),
      // trigger stop failure, and assert stopError renders inside <summary>
      const outer = BackgroundProcessStatus({ bot: sampleBot, composerRef: { current: null } }) as Element
      const harness = createHarness(() => (outer.type as (p: any) => Element)(outer.props))
      let tree = harness.render()
      const triggerBtn = collectElements(tree).find(el => el.props['data-background-processes'] !== undefined)!
      triggerBtn.props.onClick()
      harness.render()
      await flushMicrotasks()
      tree = harness.render()

      const groupEl = collectElements(tree).find(el => typeof el.type === 'function' && Array.isArray(el.props.processes))!
      const groupTree = (groupEl.type as (p: any) => Element)(groupEl.props)
      const firstRowEl = collectElements(groupTree).find(el => typeof el.type === 'function' && el.props.process?.id === 'proc-1')!
      expect(firstRowEl.props.expanded).toBe(false)

      // Trigger stop failure
      await firstRowEl.props.onStop('proc-1')
      await flushMicrotasks()
      tree = harness.render()

      const updatedGroupEl = collectElements(tree).find(el => typeof el.type === 'function' && Array.isArray(el.props.processes))!
      const updatedGroupTree = (updatedGroupEl.type as (p: any) => Element)(updatedGroupEl.props)
      const updatedRowEl = collectElements(updatedGroupTree).find(el => typeof el.type === 'function' && el.props.process?.id === 'proc-1')!
      const rowHarness = createHarness(() => (updatedRowEl.type as (p: any) => Element)(updatedRowEl.props))
      const rowTree = rowHarness.render()
      const detailsEl = collectElements(rowTree).find(el => el.type === 'details')!
      expect(detailsEl.props.open).toBe(false)
      const summaryEl = collectElements(detailsEl).find(el => el.type === 'summary')!
      const errInSummary = collectElements(summaryEl).find(el => el.props['data-stop-process-error'] !== undefined)
      expect(errInSummary?.props.role).toBe('alert')
      expect(extractText(errInSummary)).toContain('无法终止进程 proc-1')
      rowHarness.unmount()
      harness.unmount()
    })

    it('PC: uses responsive grid-cols-1 sm:grid-cols-2 in HermesAccountsSettingsPanel api-key form and hides Detect + aligns copy in AddBotDialog dashboard mode', () => {
      installBridgeRpc(vi.fn().mockResolvedValue({ ok: true, data: [] }))

      // HermesAccountsSettingsPanel: switch to api-key mode and verify responsive grids
      const panelHarness = createHarness(() => HermesAccountsSettingsPanel())
      let panelTree = panelHarness.render()
      const methodSwitch = collectElements(panelTree).find(el => typeof el.props.onChange === 'function' && el.props.mode === 'dashboard')!
      methodSwitch.props.onChange('api-key')
      panelTree = panelHarness.render()

      const gridDivs = collectElements(panelTree).filter(
        el => el.type === 'div' && typeof el.props.className === 'string' && el.props.className.includes('grid-cols-1 sm:grid-cols-2')
      )
      expect(gridDivs).toHaveLength(2)
      const bareTwoColDivs = collectElements(panelTree).filter(
        el => el.type === 'div' && typeof el.props.className === 'string' && /(?:^|\s)grid-cols-2(?:\s|$)/.test(el.props.className)
      )
      expect(bareTwoColDivs).toHaveLength(0)
      panelHarness.unmount()

      // AddBotDialog: dashboard mode hides Detect button and shows unified copy; api-key mode shows Detect button
      const dialogRoot = AddBotDialog() as Element
      const connHarness = createHarness(() => (dialogRoot.type as (p: any) => Element)(dialogRoot.props))
      const connTree = connHarness.render()
      const stepEl = collectElements(connTree).find(el => typeof el.type === 'function' && typeof el.props.onConnected === 'function')!
      const stepHarness = createHarness(() => (stepEl.type as (p: any) => Element)(stepEl.props))
      let stepTree = stepHarness.render()

      expect(extractText(stepTree)).toContain('连接后自动同步该网关下全部 Bot')
      expect(collectElements(stepTree).some(el => extractText(el).includes('Detect') || extractText(el).includes('检测'))).toBe(false)

      const stepMethod = collectElements(stepTree).find(el => typeof el.props.onChange === 'function' && el.props.mode === 'dashboard')!
      stepMethod.props.onChange('api-key')
      stepTree = stepHarness.render()
      expect(collectElements(stepTree).some(el => extractText(el).includes('Detect') || extractText(el).includes('检测'))).toBe(true)
      stepHarness.unmount()
      connHarness.unmount()
    })

    it('U632: places JobEditor cancel & save buttons inside Dialog footer linked via form id', async () => {
      installBridgeRpc(vi.fn().mockResolvedValue({ ok: true, data: [] }))
      const jobsHarness = createHarness(() => HermesJobsSection({ accountId: sampleAccount.id, dashboard: true }))
      jobsHarness.render()
      await flushMicrotasks()
      let tree = jobsHarness.render()

      const createBtn = collectElements(tree).find(el => el.props.label === '新建定时任务')!
      createBtn.props.onClick()
      tree = jobsHarness.render()

      const editorEl = collectElements(tree).find(el => typeof el.type === 'function' && typeof el.props.onSaved === 'function')!
      const editorHarness = createHarness(() => (editorEl.type as (p: any) => Element)(editorEl.props))
      const editorTree = editorHarness.render()

      const dialog = collectElements(editorTree).find(el => el.type === Dialog)!
      expect(dialog.props.footer).toBeDefined()
      const footerBtns = collectElements(dialog.props.footer)
      const cancelBtn = footerBtns.find(el => extractText(el).trim() === '取消')
      const saveBtn = footerBtns.find(el => extractText(el).trim() === '保存任务')
      expect(cancelBtn).toBeDefined()
      expect(saveBtn).toBeDefined()
      expect(saveBtn?.props.type).toBe('submit')

      const form = collectElements(dialog.props.children).find(el => el.type === 'form')!
      expect(form.props.id).toBeTruthy()
      expect(saveBtn?.props.form).toBe(form.props.id)
      // Ensure cancel/save buttons are NOT duplicated inside form body
      expect(collectElements(form).some(el => extractText(el).trim() === '保存任务')).toBe(false)

      editorHarness.unmount()
      jobsHarness.unmount()
    })
  })
})

it.each(['manual', 'background'])('keeps an imported gateway when %s sync recovers after a timeout', async source => {
  const saved = useBotStore.getState()
  useBotStore.setState({ bots: [], accounts: {}, selectedBotId: null, addBotOpen: true, addBotKey: 1, connectAccount: vi.fn() })
  const root = AddBotDialog() as Element
  const dialog = createHarness(() => (root.type as (p: Props) => Element)(root.props))
  try {
    const step = collectElements(dialog.render()).find(el => typeof el.props.onConnected === 'function')!
    const accountId = step.props.accountId
    const bridge = {
      listAccounts: vi.fn(async () => [{ accountId, dashboardGroup: 'owner', dashboardProfile: 'default', signedIn: true, authMode: 'dashboard' }]),
      syncProfiles: vi.fn(async () => [{ accountId, group: 'owner', profile: 'default', title: 'Gateway Bot', shape: 'round', color: 'ink', animated: false }])
        .mockRejectedValueOnce(new Error('Network timeout')),
      deleteGateway: vi.fn()
    }
    vi.stubGlobal('window', { electron: { hermes: bridge } })
    step.props.onConnected({ dashboard: true, handle: 'local', displayName: 'Hermes' })
    await flushMicrotasks(30)
    const initial = dialog.render()
    expect(extractText(initial)).toContain('Network timeout')
    if (source === 'manual') {
      collectElements(initial).find(el => el.props.onClick && extractText(el) === '重试同步')!.props.onClick()
    } else {
      await refreshDashboardProfiles()
    }
    await flushMicrotasks(30)
    expect(useBotStore.getState().bots).toHaveLength(1)
    expect(useBotStore.getState().addBotOpen).toBe(false)
    initial.props.onOpenChange(false)
    expect(bridge.deleteGateway).not.toHaveBeenCalled()
  } finally {
    dialog.unmount()
    useBotStore.setState(saved)
    vi.unstubAllGlobals()
  }
})
