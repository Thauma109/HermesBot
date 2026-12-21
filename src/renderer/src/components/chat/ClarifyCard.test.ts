import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HermesClarifyView } from '@shared/ipc'
import { useBotStore } from '@/store/botStore'
import { hasBotApproval, hasBotClarify, useHermesApprovalNotices } from '@/store/hermesApprovalNotices'
import type { Bot, BotAccount } from '@/types'
import { useGlobalShortcuts } from '@/lib/shortcuts'
import { ApprovalCard } from './ApprovalCard'
import { buildClarifyAnswers, ClarifyCard, clarifyDraftFor, initClarifyDrafts, pruneClarifyDrafts, withClarifyDraft, withoutClarifyDraft } from './ClarifyCard'
import { Composer } from './Composer'
import { HermesChatApprovals } from './HermesChatApprovals'

vi.mock('react', async (importOriginal) => {
  const react = await importOriginal<typeof React>()
  const useSyncExternalStore: typeof react.useSyncExternalStore = (_, snapshot) => snapshot()
  return { ...react, default: { ...react, useSyncExternalStore }, useSyncExternalStore }
})

vi.mock('@/store/botStore', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/store/botStore')>()
  const current = real.useBotStore.getState
  return {
    ...real,
    useBotStore: Object.assign(<T,>(select: (s: ReturnType<typeof current>) => T) => select(current()), real.useBotStore)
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

const sampleBot: Bot = {
  id: 'clarify-bot',
  name: 'Clarify Bot',
  emoji: '',
  description: '',
  platformId: 'hermes',
  groupId: 'g',
  accountIds: ['acc-1'],
  activeAccountId: 'acc-1',
  activeSessionId: 'sess-1',
  memory: [],
  notes: '',
  createdAt: 0,
  unread: 0
}

const sampleAccount: BotAccount = {
  id: 'acc-1',
  platformId: 'hermes',
  displayName: 'Acc',
  handle: '',
  status: 'attention'
}

describe('ClarifyCard & clarify notice state', () => {
  beforeEach(() => {
    useHermesApprovalNotices.getState().invalidateAccounts()
    useBotStore.setState({
      bots: [sampleBot],
      accounts: { 'acc-1': sampleAccount },
      selectedBotId: sampleBot.id,
      messages: {},
      typing: {},
      activity: {},
      chatActionErrors: {}
    })
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('initializes prefilled drafts across single-select, multi-select (array & JSON), custom, and open-ended questions', () => {
    const clarify: HermesClarifyView = {
      id: 'c-1',
      sessionId: 'sess-1',
      questions: [
        { qid: 'q1', question: 'Mode?', choices: ['Fast (Recommended)', 'Safe'] },
        { qid: 'q2', question: 'Env?', choicesOffered: ['Prod', 'Staging'] },
        { qid: 'q3', question: 'Features?', choices: ['Logs', 'Metrics'], multiSelect: true },
        { qid: 'q4', question: 'Notes?' }
      ],
      answers: {
        q1: 'Fast (Recommended)',
        q2: 'Custom environment',
        q3: '["Logs","Tracing"]',
        q4: 'Check timeout'
      }
    }

    const drafts = initClarifyDrafts(clarify)
    expect(drafts.q1).toEqual({ selected: ['Fast (Recommended)'], customEnabled: false, customText: '', openText: '' })
    expect(drafts.q2).toEqual({ selected: [], customEnabled: true, customText: 'Custom environment', openText: '' })
    expect(drafts.q3).toEqual({ selected: ['Logs'], customEnabled: true, customText: 'Tracing', openText: '' })
    expect(drafts.q4).toEqual({ selected: [], customEnabled: false, customText: '', openText: 'Check timeout' })

    expect(buildClarifyAnswers(clarify.questions, drafts)).toEqual({
      q1: 'Fast (Recommended)',
      q2: 'Custom environment',
      q3: ['Logs', 'Tracing'],
      q4: 'Check timeout'
    })
  })

  it('omits unanswered questions in buildClarifyAnswers to support partial answers', () => {
    const clarify: HermesClarifyView = {
      id: 'c-partial',
      sessionId: 'sess-1',
      questions: [
        { qid: 'q1', question: 'First', choices: ['A', 'B'] },
        { qid: 'q2', question: 'Second' }
      ],
      answers: { q1: 'A' }
    }
    const drafts = initClarifyDrafts(clarify)
    expect(buildClarifyAnswers(clarify.questions, drafts)).toEqual({ q1: 'A' })
  })

  it('renders single vs multi-question ClarifyCard markup, Recommended badge, and submitting/error states', () => {
    const single: HermesClarifyView = {
      id: 'c-single',
      sessionId: 'sess-1',
      questions: [{ qid: 'q1', question: 'Choose branch', choices: ['main (Recommended)', 'dev'] }]
    }
    const singleHtml = renderToStaticMarkup(
      React.createElement(ClarifyCard, { clarify: single, onDecide: vi.fn() })
    )
    expect(singleHtml).toContain('data-clarify-card="true"')
    expect(singleHtml).not.toContain('1 / 1')
    expect(singleHtml).toContain('(Recommended)')
    expect(singleHtml).toContain('其他（自定义输入）')
    expect(singleHtml).toContain('跳过 / 取消')
    expect(singleHtml).toContain('提交回答')

    const multi: HermesClarifyView = {
      id: 'c-multi',
      sessionId: 'sess-1',
      questions: [
        { qid: 'q1', question: 'Targets?', choices: ['mac', 'linux'], multiSelect: true },
        { qid: 'q2', question: 'Reason?' }
      ]
    }
    const multiHtml = renderToStaticMarkup(
      React.createElement(ClarifyCard, {
        clarify: multi,
        busy: true,
        submitting: 'submitted',
        error: '网关暂时不可用，请重试',
        onDecide: vi.fn()
      })
    )
    expect(multiHtml).toContain('共 2 题')
    expect(multiHtml).toContain('1 / 2')
    expect(multiHtml).toContain('2 / 2')
    expect(multiHtml).toContain('role="checkbox"')
    expect(multiHtml).toContain('maxLength="4000"')
    expect(multiHtml).toContain('role="alert"')
    expect(multiHtml).toContain('网关暂时不可用，请重试')
    expect(multiHtml).toContain('提交中')
  })

  it('tracks clarify notices in useHermesApprovalNotices and updates Composer placeholder while blocking steer', () => {
    const notices = useHermesApprovalNotices.getState()
    const clarify: HermesClarifyView = {
      id: 'c-live',
      sessionId: 'sess-1',
      questions: [{ qid: 'q1', question: 'Confirm deploy?' }]
    }
    notices.observe({
      type: 'approvals',
      accountId: 'acc-1',
      scope: { botId: 'clarify-bot', sessionId: 'sess-1' },
      pending: [],
      clarifies: [clarify]
    })

    expect(hasBotApproval(sampleBot, useHermesApprovalNotices.getState().byAccount['acc-1'])).toBe(true)
    expect(hasBotClarify(sampleBot, useHermesApprovalNotices.getState().byAccount['acc-1'])).toBe(true)

    const composerHtml = renderToStaticMarkup(
      React.createElement(Composer, {
        bot: sampleBot,
        account: sampleAccount,
        typing: true,
        onSend: vi.fn(),
        onCancel: vi.fn(),
        onConnect: vi.fn()
      })
    )
    expect(composerHtml).toContain('请先回应上方问题，或输入下一条消息…')

    useHermesApprovalNotices.getState().resolveClarify('acc-1', { botId: 'clarify-bot', sessionId: 'sess-1' }, 'c-live')
    expect(hasBotClarify(sampleBot, useHermesApprovalNotices.getState().byAccount['acc-1'])).toBe(false)
    expect(useHermesApprovalNotices.getState().byAccount['acc-1']).toBeUndefined()
  })

  it('keeps pending approvals when resolving clarify and vice versa', () => {
    const scope = { botId: 'clarify-bot', sessionId: 'sess-1' }
    useHermesApprovalNotices.getState().observe({
      type: 'approvals',
      accountId: 'acc-1',
      scope,
      requestId: 'req-1',
      pending: [{ id: 'app-1', status: 'pending', title: 'Run bash', decisionOptions: ['allow_once', 'deny'] }],
      clarifies: [{ id: 'c-1', sessionId: 'sess-1', questions: [{ qid: 'q1', question: 'Confirm?' }] }]
    })
    useHermesApprovalNotices.getState().resolveClarify('acc-1', scope, 'c-1')
    expect(useHermesApprovalNotices.getState().byAccount['acc-1']?.pending).toHaveLength(1)
    expect(useHermesApprovalNotices.getState().byAccount['acc-1']?.clarifies).toBeUndefined()

    useHermesApprovalNotices.getState().resolveItem('acc-1', scope, 'req-1', 'app-1')
    expect(useHermesApprovalNotices.getState().byAccount['acc-1']).toBeUndefined()
  })

  it('guards ApprovalCard Enter shortcut and keepChatFocus when interacting with [data-clarify-card]', () => {
    class FakeElement {
      private selectors: Set<string>
      constructor(selectors: string[]) { this.selectors = new Set(selectors) }
      closest(selector: string) {
        return selector.split(',').some(part => this.selectors.has(part.trim())) ? this : null
      }
      getClientRects() { return [{}] }
    }
    vi.stubGlobal('Element', FakeElement)
    const composer = Object.assign(new FakeElement(['textarea[data-chat-composer]:enabled']), {
      value: '',
      focus: vi.fn()
    })
    const clarifyBtn = new FakeElement(['button', '[data-clarify-card]'])
    const normalBtn = new FakeElement(['button'])

    let mouseHandler: ((e: unknown) => void) | undefined
    let keyHandler: ((e: unknown) => void) | undefined
    vi.stubGlobal('window', {
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        if (type === 'mousedown') mouseHandler = fn
        if (type === 'keydown') keyHandler = fn
      },
      removeEventListener: vi.fn()
    })
    const allowBtnClick = vi.fn()
    let hasClarifyCard = true
    let activeEl: unknown = clarifyBtn
    vi.stubGlobal('document', {
      get activeElement() { return activeEl },
      querySelector: (selector: string) => {
        if (selector === '[data-clarify-card]') return hasClarifyCard ? clarifyBtn : null
        if (selector === 'textarea[data-approval-shortcut-ready]' || selector === 'textarea[data-chat-composer]:enabled') return composer
        return null
      }
    })

    const effects: Array<() => void> = []
    vi.spyOn(React, 'useEffect').mockImplementation((fn) => { effects.push(fn) })
    vi.spyOn(React, 'useLayoutEffect').mockImplementation((fn) => { effects.push(fn) })
    vi.spyOn(React, 'useRef').mockReturnValue({ current: { disabled: false, click: allowBtnClick } })

    renderToStaticMarkup(React.createElement(() => {
      useGlobalShortcuts()
      return React.createElement(ApprovalCard, {
        approval: { id: 'a1', status: 'pending', title: 'Bash', decisionOptions: ['allow_once', 'deny'] },
        busy: false,
        enterToAllowOnce: true,
        onDecide: vi.fn()
      })
    }))
    effects.forEach(fn => fn())

    // Clicking inside [data-clarify-card] does NOT steal focus back to composer
    const clarifyMouseEvent = { button: 0, defaultPrevented: false, target: clarifyBtn, preventDefault: vi.fn() }
    mouseHandler!(clarifyMouseEvent)
    expect(composer.focus).not.toHaveBeenCalled()

    // Clicking a normal button outside [data-clarify-card] still returns focus to composer
    const normalMouseEvent = { button: 0, defaultPrevented: false, target: normalBtn, preventDefault: vi.fn() }
    mouseHandler!(normalMouseEvent)
    expect(composer.focus).toHaveBeenCalledTimes(1)

    // Pressing Enter while focus/target is inside [data-clarify-card] does NOT click allow_once
    const enterOnClarify = {
      key: 'Enter',
      repeat: false,
      isComposing: false,
      keyCode: 13,
      defaultPrevented: false,
      shiftKey: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      target: clarifyBtn,
      preventDefault: vi.fn(),
      stopPropagation: vi.fn()
    }
    keyHandler!(enterOnClarify)
    expect(allowBtnClick).not.toHaveBeenCalled()

    // Pressing Enter even outside [data-clarify-card] (e.g. composer/body after clicking blank area) is STILL blocked while [data-clarify-card] exists in DOM
    activeEl = null
    keyHandler!({ ...enterOnClarify, target: composer })
    expect(allowBtnClick).not.toHaveBeenCalled()

    // Pressing Enter from composer/body when clarify card is no longer in DOM triggers allow_once
    hasClarifyCard = false
    keyHandler!({ ...enterOnClarify, target: composer })
    expect(allowBtnClick).toHaveBeenCalledTimes(1)
  })

  it('keeps live ClarifyCard interactive when listApprovals fails with lookupError, while locking restored clarify', async () => {
    const listeners = new Set<(event: unknown) => void>()
    const rpc = vi.fn(async (req: { op: string }) => {
      if (req.op === 'listApprovals') return { ok: false, status: 502, message: '网关暂不可达' }
      return { ok: true, data: {} }
    })
    vi.stubGlobal('window', {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      electron: {
        hermes: {
          rpc,
          onEvent: (fn: (event: unknown) => void) => {
            listeners.add(fn)
            return () => listeners.delete(fn)
          }
        }
      }
    })

    const states: unknown[] = []
    let stateIdx = 0
    const effects: Array<() => void | (() => void)> = []
    vi.spyOn(React, 'useState').mockImplementation(((init: unknown) => {
      const idx = stateIdx++
      if (!(idx in states)) states[idx] = typeof init === 'function' ? (init as () => unknown)() : init
      const setter = (next: unknown) => {
        states[idx] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(states[idx]) : next
      }
      return [states[idx], setter]
    }) as typeof React.useState)
    vi.spyOn(React, 'useEffect').mockImplementation((fn) => { effects.push(fn) })

    const render = () => {
      stateIdx = 0
      effects.length = 0
      return renderToStaticMarkup(
        React.createElement(HermesChatApprovals, {
          accountId: 'acc-1',
          botId: sampleBot.id,
          sessionId: 'sess-1',
          dashboard: true,
          restore: false
        })
      )
    }

    // Initial mount & failed listApprovals -> sets lookupError
    render()
    const cleanups: Array<() => void> = []
    for (const effect of effects) {
      const c = effect()
      if (typeof c === 'function') cleanups.push(c)
    }
    await new Promise((r) => setTimeout(r, 0))

    // Gateway pushes a live clarify via WebSocket event while lookupError is active
    for (const fn of listeners) {
      fn({
        type: 'approvals',
        accountId: 'acc-1',
        scope: { botId: sampleBot.id, sessionId: 'sess-1' },
        pending: [],
        clarifies: [
          {
            id: 'c-live-err',
            sessionId: 'sess-1',
            source: 'live',
            questions: [{ qid: 'q1', question: 'Live question?', choices: ['Yes', 'No'] }]
          }
        ]
      })
    }
    await new Promise((r) => setTimeout(r, 0))

    const liveHtml = render()
    expect(liveHtml).toContain('data-clarify-card="true"')
    // A live request stays usable while revalidation fails: no red gateway banner over the options.
    expect(liveHtml).not.toContain('暂时无法核对审批是否仍有效')
    expect(liveHtml).not.toMatch(/<button[^>]*disabled=""[^>]*>.*?Yes/)
    expect(liveHtml).not.toMatch(/<button[^>]*disabled=""[^>]*>提交回答/)

    // Now push a restored clarify while lookupError is active -> should be locked/disabled
    for (const fn of listeners) {
      fn({
        type: 'approvals',
        accountId: 'acc-1',
        scope: { botId: sampleBot.id, sessionId: 'sess-1' },
        pending: [],
        clarifies: [
          {
            id: 'c-restored-err',
            sessionId: 'sess-1',
            source: 'restored',
            questions: [{ qid: 'q1', question: 'Restored question?', choices: ['Yes', 'No'] }]
          }
        ]
      })
    }
    await new Promise((r) => setTimeout(r, 0))

    const restoredHtml = render()
    expect(restoredHtml).toContain('data-clarify-card="true"')
    expect(restoredHtml).toMatch(/<button[^>]*disabled=""[^>]*>.*?提交回答/)

    // A live approval, unlike a live clarify, cannot be submitted while the lookup is failing, so
    // the failure must stay visible with a retry instead of leaving a card that cannot be clicked.
    for (const fn of listeners) {
      fn({
        type: 'approvals',
        accountId: 'acc-1',
        scope: { botId: sampleBot.id, sessionId: 'sess-1' },
        requestId: 'req-err',
        pending: [{ id: 'app-err', status: 'pending', title: 'Run bash', decisionOptions: ['allow_once', 'deny'] }],
        clarifies: []
      })
    }
    await new Promise((r) => setTimeout(r, 0))

    const approvalHtml = render()
    expect(approvalHtml).toContain('暂时无法核对审批是否仍有效')
    expect(approvalHtml).toContain('重新检查')
    expect(approvalHtml).toMatch(/<button[^>]*\sdisabled=""[^>]*>/)

    cleanups.forEach((c) => c())
  })
  it('keeps each clarify draft by id across switching, starts new clarifies fresh, and clears after submit', () => {
    const first: HermesClarifyView = {
      id: 'c-draft-1',
      sessionId: 'sess-1',
      questions: [
        { qid: 'q1', question: 'Mode?', choices: ['Fast', 'Safe'] },
        { qid: 'q2', question: 'Note?', choices: ['A', 'B'] }
      ]
    }
    const second: HermesClarifyView = {
      id: 'c-draft-2',
      sessionId: 'sess-1',
      questions: [{ qid: 'q1', question: 'Other?', choices: ['X', 'Y'] }]
    }
    const edited = {
      q1: { selected: ['Fast'], customEnabled: false, customText: '', openText: '' },
      q2: { selected: [], customEnabled: true, customText: '自定义答案XYZ', openText: '' }
    }
    let byId = withClarifyDraft({}, first, edited)
    expect(clarifyDraftFor(byId, second)).toEqual(initClarifyDrafts(second))
    expect(clarifyDraftFor(byId, first)).toEqual(edited)
    expect(buildClarifyAnswers(first.questions, clarifyDraftFor(byId, first))).toEqual({ q1: 'Fast', q2: '自定义答案XYZ' })
    const html = renderToStaticMarkup(
      React.createElement(ClarifyCard, { clarify: first, drafts: clarifyDraftFor(byId, first), onDecide: vi.fn() })
    )
    expect(html).toContain('自定义答案XYZ')
    expect(html).toContain('aria-checked="true"')
    byId = withClarifyDraft(byId, second, clarifyDraftFor(byId, second))
    byId = pruneClarifyDrafts(byId, [second])
    expect(clarifyDraftFor(byId, first)).toEqual(initClarifyDrafts(first))
    byId = withClarifyDraft(byId, first, edited)
    byId = withoutClarifyDraft(byId, first.id)
    expect(clarifyDraftFor(byId, first)).toEqual(initClarifyDrafts(first))
  })
})
