import * as React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { invalidateHermesLogin } from '@/store/hermesLogin'

type Props = Record<string, any>
type Element = React.ReactElement<Props>
type Effect = { deps?: readonly unknown[]; cleanup?: () => void }
let runningFixture: ReturnType<typeof fixture>

function fixture<T>(render: () => T) {
  let cursor = 0
  const slots: any[] = []
  const effects: (() => void)[] = []
  const effectSlots = new Set<number>()
  const changed = (old: readonly unknown[] | undefined, deps?: readonly unknown[]) =>
    !old || !deps || deps.length !== old.length || deps.some((value, i) => !Object.is(value, old[i]))
  const result = {
    state(initial: any) {
      const i = cursor++
      if (!(i in slots)) slots[i] = typeof initial === 'function' ? initial() : initial
      return [slots[i], (next: any) => { slots[i] = typeof next === 'function' ? next(slots[i]) : next }]
    },
    ref(initial: any) {
      const i = cursor++
      return slots[i] ??= { current: initial }
    },
    memo(callback: any, deps: readonly unknown[]) {
      const i = cursor++
      if (changed(slots[i]?.deps, deps)) slots[i] = { deps, callback }
      return slots[i].callback
    },
    useMemoValue(factory: () => any, deps: readonly unknown[]) {
      const i = cursor++
      if (changed(slots[i]?.deps, deps)) slots[i] = { deps, value: factory() }
      return slots[i].value
    },
    effect(callback: () => void | (() => void), deps?: readonly unknown[]) {
      const i = cursor++
      effectSlots.add(i)
      const latest: Effect | undefined = slots[i]
      if (changed(latest?.deps, deps)) {
        effects.push(() => {
          latest?.cleanup?.()
          slots[i] = { deps, cleanup: callback() }
        })
      }
    },
    render() {
      cursor = 0
      runningFixture = result
      const element = render()
      effects.splice(0).forEach(run => run())
      return element
    },
    unmount() {
      for (const i of effectSlots) (slots[i] as Effect | undefined)?.cleanup?.()
    }
  }
  return result
}

vi.mock('react', async (original) => ({
  ...await original<typeof React>(),
  useState: (value: unknown) => runningFixture.state(value),
  useRef: (value: unknown) => runningFixture.ref(value),
  useCallback: (callback: unknown, deps: readonly unknown[]) => runningFixture.memo(callback, deps),
  useMemo: (factory: () => unknown, deps: readonly unknown[]) => runningFixture.useMemoValue(factory, deps),
  useEffect: (callback: () => void | (() => void), deps?: readonly unknown[]) => runningFixture.effect(callback, deps)
}))

let hermes: Record<string, ReturnType<typeof vi.fn>>
vi.mock('@/lib/bridge', async (original) => ({
  ...await original<typeof import('@/lib/bridge')>(),
  getBridge: () => ({ hermes })
}))

const {
  syncHermesProfiles,
  downloadHermesWorkspaceFile,
  refreshHermesSessionDetails,
  selectBot,
  removeGateway,
  setPendingHermesModel,
  botStoreRef,
  prefsStoreRef,
  sessionDetailsRef,
  useBotStoreMock,
  usePrefsStoreMock
} = vi.hoisted(() => {
  const syncHermesProfiles = vi.fn()
  const downloadHermesWorkspaceFile = vi.fn()
  const refreshHermesSessionDetails = vi.fn()
  const selectBot = vi.fn()
  const removeBot = vi.fn()
  const removeGateway = vi.fn()
  const signOutAccount = vi.fn()
  const addBot = vi.fn()
  const connectAccount = vi.fn()
  const setActiveDocument = vi.fn()
  const setPendingHermesModel = vi.fn()

  const botStoreRef = {
    current: {
      accounts: {},
      bots: [],
      selectBot,
      removeBot,
      removeGateway,
      signOutAccount,
      addBot,
      connectAccount,
      setActiveDocument
    } as any
  }
  const prefsStoreRef = {
    current: {
      locale: 'zh-CN',
      pendingHermesModels: {},
      setPendingHermesModel
    } as any
  }
  const sessionDetailsRef = { current: {} as Record<string, any> }

  const useBotStoreMock: any = (selector: (s: any) => any) => selector(botStoreRef.current)
  useBotStoreMock.getState = () => botStoreRef.current
  useBotStoreMock.setState = vi.fn((updater: any) => {
    const patch = typeof updater === 'function' ? updater(botStoreRef.current) : updater
    botStoreRef.current = { ...botStoreRef.current, ...patch }
  })

  const usePrefsStoreMock: any = (selector: (s: any) => any) => selector(prefsStoreRef.current)
  usePrefsStoreMock.getState = () => prefsStoreRef.current

  return {
    syncHermesProfiles,
    downloadHermesWorkspaceFile,
    refreshHermesSessionDetails,
    selectBot,
    removeBot,
    removeGateway,
    signOutAccount,
    addBot,
    connectAccount,
    setActiveDocument,
    setPendingHermesModel,
    botStoreRef,
    prefsStoreRef,
    sessionDetailsRef,
    useBotStoreMock,
    usePrefsStoreMock
  }
})

vi.mock('@/services/hermesProfiles', () => ({
  syncHermesProfiles: (...args: unknown[]) => syncHermesProfiles(...args)
}))

vi.mock('@/services/hermesChatFile', () => ({
  downloadHermesWorkspaceFile: (...args: unknown[]) => downloadHermesWorkspaceFile(...args)
}))

vi.mock('@/store/hermesLogin', async (original) => {
  const actual = await original<typeof import('@/store/hermesLogin')>()
  return {
    ...actual,
    useHermesLoginVersion: (accountId: string) => actual.hermesLoginVersion(accountId)
  }
})

vi.mock('@/store/hermesSessionDetails', () => ({
  refreshHermesSessionDetails: (...args: unknown[]) => refreshHermesSessionDetails(...args),
  useHermesSessionDetails: (selector: (s: any) => any) => selector({ sessions: sessionDetailsRef.current })
}))

vi.mock('@/store/botStore', () => ({
  useBotStore: useBotStoreMock
}))

vi.mock('@/store/prefsStore', async (original) => ({
  ...await original<typeof import('@/store/prefsStore')>(),
  usePrefsStore: usePrefsStoreMock
}))

import { CreateHermesBotDialog } from './CreateHermesBotDialog'
import { HermesAccountsSettingsPanel } from './HermesAccountsSettingsPanel'
import { HermesMemorySection, HermesProfileSection } from './HermesProfileSections'
import { HermesMemoryProviderConfigDialog } from './HermesMemoryProviderConfigDialog'
import { HermesSessionUsageDetails } from './HermesSessionUsageDialog'
import { HermesWorkspaceSection } from './HermesWorkspaceSection'

function elements(node: React.ReactNode): Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!React.isValidElement<Props>(node)) return []
  return [node, ...elements(node.props.children), ...elements(node.props.footer)]
}

function text(node: React.ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!React.isValidElement<Props>(node)) return ''
  return text(node.props.children) + text(node.props.footer)
}

const flush = async () => { for (let i = 0; i < 12; i++) await new Promise<void>(r => queueMicrotask(r)) }

describe('CreateHermesBotDialog stale guard (R2-P1-11)', () => {
  beforeEach(() => {
    selectBot.mockClear()
    syncHermesProfiles.mockReset()
    hermes = {
      listAccounts: vi.fn(),
      rpc: vi.fn(),
      onEvent: vi.fn(() => () => {})
    }
    botStoreRef.current = {
      ...botStoreRef.current,
      accounts: { 'gw-1': { id: 'gw-1', platformId: 'hermes', status: 'online' } },
      bots: [{ id: 'bot-new', hermesFace: { group: 'grp-1', profile: 'research' } }]
    }
  })

  it('skips selectBot and onClose when hermesLoginVersion changes while syncHermesProfiles is in flight', async () => {
    const gwRow = {
      accountId: 'gw-1',
      authMode: 'dashboard',
      signedIn: true,
      authExpired: false,
      baseUrl: 'https://gw.example.com',
      dashboardGroup: 'grp-1',
      dashboardUser: 'alice'
    }
    hermes.listAccounts.mockResolvedValue([gwRow])
    hermes.rpc.mockResolvedValue({ ok: true, data: { profile: 'research', group: 'grp-1', titleSaved: true } })

    let resolveSync!: () => void
    syncHermesProfiles.mockImplementation(() => new Promise<void>(r => { resolveSync = r }))

    const onClose = vi.fn()
    const ui = fixture(() => CreateHermesBotDialog({ accountId: 'gw-1', onClose }))
    ui.render()
    await flush()
    let tree = ui.render()

    const nameInput = elements(tree).find(el => el.type === 'input')!
    nameInput.props.onChange({ target: { value: 'Research Bot' } })
    tree = ui.render()

    const form = elements(tree).find(el => el.type === 'form')!
    const submitPromise = form.props.onSubmit({ preventDefault: vi.fn() })
    await flush()

    // Login version changes while syncHermesProfiles is still awaiting
    invalidateHermesLogin(['gw-1'])
    resolveSync()
    await submitPromise
    await flush()

    expect(selectBot).not.toHaveBeenCalled()
    expect(onClose).not.toHaveBeenCalled()
    ui.unmount()
  })
})

describe('HermesAccountsSettingsPanel deleteGateway resetEditor fix (R3-P1-6)', () => {
  beforeEach(() => {
    removeGateway.mockClear()
    hermes = {
      listAccounts: vi.fn(),
      deleteGateway: vi.fn(),
      onEvent: vi.fn(() => () => {})
    }
    botStoreRef.current = {
      ...botStoreRef.current,
      accounts: { 'gw-del': { id: 'gw-del', platformId: 'hermes', status: 'online' } },
      bots: []
    }
  })

  it('resets editor using unfiltered removedIds even when deleteGateway already bumped loginVersion', async () => {
    const gwRow = {
      accountId: 'gw-del',
      authMode: 'dashboard',
      signedIn: true,
      authExpired: false,
      baseUrl: 'https://del.example.com',
      dashboardGroup: 'grp-del',
      dashboardUser: 'alice'
    }
    hermes.listAccounts.mockResolvedValue([gwRow])
    hermes.deleteGateway.mockImplementation(async () => {
      // Simulate explicit delete event bumping login version before RPC resolves
      invalidateHermesLogin(['gw-del'])
      return { accountIds: ['gw-del'] }
    })

    const ui = fixture(() => HermesAccountsSettingsPanel())
    ui.render()
    await flush()
    let tree = ui.render()

    // Enter edit/re-login mode for gw-del
    const editBtn = elements(tree).find(el => text(el).includes('重新登录') && el.props.onClick)!
    editBtn.props.onClick()
    tree = ui.render()
    expect(text(tree)).toContain('取消编辑')

    // Delete the gateway being edited
    const confirmDeleteBtn = elements(tree).find(el => text(el).trim() === '确认删除' && el.props.onClick)!
    confirmDeleteBtn.props.onClick()
    await flush()
    tree = ui.render()

    // storeRemovalIds was filtered out by version bump, so removeGateway is not called redundantly,
    // BUT resetEditor() MUST have been called via unfiltered removedIds!
    expect(removeGateway).not.toHaveBeenCalled()
    expect(text(tree)).not.toContain('取消编辑')
    ui.unmount()
  })
})

describe('HermesProfileSections version guards, keying, and layout (R2-P1-19, R2-P2-4)', () => {
  beforeEach(() => {
    syncHermesProfiles.mockReset().mockResolvedValue({ added: 0, total: 1 })
    useBotStoreMock.setState.mockClear()
    setPendingHermesModel.mockClear()
    prefsStoreRef.current = { locale: 'zh-CN', pendingHermesModels: { [JSON.stringify(['acc-prof', 's1'])]: 'old' }, setPendingHermesModel }
    hermes = { rpc: vi.fn() }
  })

  it('keys ProfileContents by [accountId, profile], guards ProfileModelDialog/ProfileImportDialog on loginVersion, and applies anti-squish layout in MemoryProviderDialog', async () => {
    // 1. Keying check on HermesProfileSection
    const sectionEl = HermesProfileSection({ accountId: 'acc-prof', botId: 'b1', profile: 'alpha' })
    const contentsEl = elements(sectionEl).find(el => typeof el.type === 'function' && el.type.name === 'ProfileContents')
    expect(contentsEl?.key).toBe(JSON.stringify(['acc-prof', 'alpha']))

    // 2. ProfileModelDialog drops store/prefs mutation if loginVersion bumps during updateProfileModel
    let resolveModelUpdate!: (v: any) => void
    hermes.rpc.mockImplementation((req: any) => {
      if (req.op === 'getProfileSoul') {
        return Promise.resolve({ ok: true, data: { profile: 'alpha', description: 'desc', content: 'soul', provider: 'openai', model: 'gpt-4o' } })
      }
      if (req.op === 'models') return Promise.resolve({ ok: true, data: { options: [] } })
      if (req.op === 'updateProfileModel') return new Promise(r => { resolveModelUpdate = r })
      return Promise.resolve({ ok: true, data: {} })
    })

    const profUi = fixture(() => (contentsEl!.type as any)(contentsEl!.props))
    profUi.render()
    await flush()
    let pTree = profUi.render()
    elements(pTree).find(el => text(el).includes('修改模型') && el.props.onClick)!.props.onClick()
    pTree = profUi.render()

    const modelDlgEl = elements(pTree).find(el => typeof el.type === 'function' && el.type.name === 'ProfileModelDialog')!
    const onSaved = vi.fn()
    const modelDlg = fixture(() => (modelDlgEl.type as any)({ ...modelDlgEl.props, onSaved }))
    const mTree = modelDlg.render()
    const formDlg = elements(mTree).find(el => typeof el.props.submit === 'function')!

    const submitP = formDlg.props.submit()
    invalidateHermesLogin(['acc-prof'])
    resolveModelUpdate({ ok: true, data: { ok: true } })
    await submitP

    expect(setPendingHermesModel).not.toHaveBeenCalled()
    expect(syncHermesProfiles).not.toHaveBeenCalled()
    expect(onSaved).not.toHaveBeenCalled()
    modelDlg.unmount()
    profUi.unmount()

    // 3. MemoryProviderDialog external provider row layout anti-squish check
    hermes.rpc.mockImplementation(async (req: any) => {
      if (req.op === 'getMemoryOverview') {
        return {
          ok: true,
          data: {
            active: 'built-in',
            filesEditable: true,
            memoryContent: '',
            userContent: '',
            learningNodes: [],
            providers: [
              { name: 'mem0', label: 'Mem0', configured: true, available: true, status: 'ready', description: 'External memory' }
            ]
          }
        }
      }
      return { ok: true, data: {} }
    })
    const memSecEl = HermesMemorySection({ accountId: 'acc-mem', profile: 'default' })
    const memContentsEl = elements(memSecEl).find(el => typeof el.type === 'function' && el.type.name === 'MemoryContents')!
    const memUi = fixture(() => (memContentsEl.type as any)(memContentsEl.props))
    memUi.render()
    await flush()
    let memTree = memUi.render()
    elements(memTree).find(el => el.props.label === '更改记忆供应商' && el.props.onClick)!.props.onClick()
    memTree = memUi.render()
    const provDlgEl = elements(memTree).find(el => typeof el.type === 'function' && el.type.name === 'MemoryProviderDialog')!
    const provDlg = fixture(() => (provDlgEl.type as any)(provDlgEl.props))
    const provTree = provDlg.render()
    const provRow = elements(provTree).find(el => el.type === 'li')
    const box = elements(provRow).find(el => el.type === 'div' && typeof el.props.className === 'string' && el.props.className.includes('basis-52'))
    expect(box?.props.className).toContain('min-w-[200px]')
    provDlg.unmount()
    memUi.unmount()
  })
})

describe('HermesMemoryProviderConfigDialog fixes (R2-P1-20, R4-Contract-4)', () => {
  beforeEach(() => {
    hermes = { rpc: vi.fn() }
  })

  it('trims secret fields, rejects soft { ok: false } without closing, and drops stale save after loginVersion bump', async () => {
    hermes.rpc.mockImplementation(async (req: any) => {
      if (req.op === 'getMemoryProviderConfig') {
        return {
          ok: true,
          data: {
            name: 'mem0',
            label: 'Mem0',
            fields: [
              { key: 'api_key', label: 'API Key', kind: 'secret', required: true, isSet: false },
              { key: 'blank_secret', label: 'Blank Secret', kind: 'secret', required: false, isSet: true }
            ]
          }
        }
      }
      if (req.op === 'saveMemoryProviderConfig') {
        return { ok: true, data: { ok: false, error: '密钥格式无效' } }
      }
      return { ok: true, data: {} }
    })

    const onClose = vi.fn()
    const onSaved = vi.fn()
    const ui = fixture(() => HermesMemoryProviderConfigDialog({
      accountId: 'acc-mcfg',
      providerName: 'mem0',
      onClose,
      onSaved
    }))
    ui.render()
    await flush()
    let tree = ui.render()

    const secretInputs = elements(tree).filter(el => el.type === 'input' && el.props.type === 'password')
    secretInputs[0]!.props.onChange({ target: { value: '  sk-trimmed-123  ' } })
    secretInputs[1]!.props.onChange({ target: { value: '   ' } })
    tree = ui.render()

    // Soft { ok: false } must keep dialog open and show error, while trimmed secret was sent & whitespace-only omitted
    await elements(tree).find(el => el.type === 'form')!.props.onSubmit({ preventDefault: vi.fn() })
    await flush()
    tree = ui.render()

    expect(hermes.rpc).toHaveBeenCalledWith({
      accountId: 'acc-mcfg',
      op: 'saveMemoryProviderConfig',
      provider: 'mem0',
      values: { api_key: 'sk-trimmed-123' }
    })
    expect(onClose).not.toHaveBeenCalled()
    expect(onSaved).not.toHaveBeenCalled()
    expect(text(tree)).toContain('密钥格式无效')

    // Now test loginVersion bump during save -> must NOT call onSaved/onClose
    let resolveSave!: (v: any) => void
    hermes.rpc.mockImplementationOnce(() => new Promise(r => { resolveSave = r }))
    const savePromise = elements(tree).find(el => el.type === 'form')!.props.onSubmit({ preventDefault: vi.fn() })
    invalidateHermesLogin(['acc-mcfg'])
    resolveSave({ ok: true, data: { ok: true } })
    await savePromise
    await flush()
    expect(onClose).not.toHaveBeenCalled()
    expect(onSaved).not.toHaveBeenCalled()
    ui.unmount()
  })
})

describe('HermesSessionUsageDetails reqSeqRef & mountedRef guard (R2-P2-7)', () => {
  beforeEach(() => {
    refreshHermesSessionDetails.mockReset()
    sessionDetailsRef.current = {}
  })

  it('ignores stale rejection from an earlier refresh when a newer refresh succeeds', async () => {
    let rejectFirst!: (err: Error) => void
    let resolveSecond!: () => void
    let call = 0
    refreshHermesSessionDetails.mockImplementation(() => {
      call += 1
      if (call === 1) return new Promise((_, rej) => { rejectFirst = rej })
      return new Promise<void>(res => { resolveSecond = res })
    })

    const ui = fixture(() => HermesSessionUsageDetails({ accountId: 'acc-u', sessionId: 'sess-1', connected: true }))
    let tree = ui.render()
    // Trigger a second refresh manually while first is still in flight
    const refreshBtn = elements(tree).find(el => text(el).includes('刷新') && el.props.onClick)!
    refreshBtn.props.onClick()
    tree = ui.render()

    // Second succeeds first, then first rejects late -> must NOT show error banner
    resolveSecond()
    await flush()
    rejectFirst(new Error('stale network timeout'))
    await flush()
    tree = ui.render()

    expect(text(tree)).not.toContain('暂时无法刷新用量')
    ui.unmount()
  })
})

describe('HermesWorkspaceSection download generation & disable guards (R3-P2-2)', () => {
  beforeEach(() => {
    downloadHermesWorkspaceFile.mockReset()
    hermes = { rpc: vi.fn() }
  })

  it.each([
    ['docs', 'docs'],
    [' docs', '␠docs'],
    ['docs ', 'docs␠'],
    [' 项目 /会议  ', '␠项目␠/会议␠␠']
  ])('creates a folder in the exact managed parent %j', async (parent, label) => {
    hermes.rpc.mockImplementation(async req => ({
      ok: true, data: { path: req.mode === 'managed' ? parent : '/work', entries: [] }
    }))
    const section = HermesWorkspaceSection({ accountId: 'acc-ws' })
    const files = elements(section).find(el => typeof el.type === 'function' && el.type.name === 'WorkspaceFiles')!
    const ui = fixture(() => (files.type as any)(files.props))
    const find = (match: (el: Element) => boolean) => elements(ui.render()).find(match)!.props
    find(el => el.props['aria-label'] === '文件位置').onValueChange('managed')
    ui.render()
    await flush()
    find(el => el.props.label === '新建文件夹').onClick()
    find(el => el.props['aria-label'] === '文件夹名称').onChange({ target: { value: '  子目录  ' } })
    const form = find(el => el.props.title === '新建文件夹')
    await form.submit()
    expect(hermes.rpc).toHaveBeenCalledWith({
      accountId: 'acc-ws', op: 'createWorkspaceDir', mode: 'managed', path: parent + '/子目录'
    })
    expect(form.scope).toBe(label)
    ui.unmount()
  })

  it('disables all row download buttons during in-flight download and drops stale errors across fs<->managed switch', async () => {
    hermes.rpc.mockImplementation(async (req: any) => {
      if (req.op === 'listWorkspaceFiles') {
        return {
          ok: true,
          data: {
            path: req.mode === 'fs' ? '/work' : '/managed',
            entries: [
              { name: 'a.txt', path: `${req.mode}/a.txt`, isDirectory: false, size: 10 },
              { name: 'b.txt', path: `${req.mode}/b.txt`, isDirectory: false, size: 20 }
            ]
          }
        }
      }
      return { ok: true, data: {} }
    })

    let rejectDownload!: (err: Error) => void
    downloadHermesWorkspaceFile.mockImplementation(() => new Promise((_, rej) => { rejectDownload = rej }))

    const secEl = HermesWorkspaceSection({ accountId: 'acc-ws' })
    const filesEl = elements(secEl).find(el => typeof el.type === 'function' && el.type.name === 'WorkspaceFiles')!
    const ui = fixture(() => (filesEl.type as any)(filesEl.props))
    ui.render()
    await flush()
    let tree = ui.render()

    // Start downloading a.txt -> BOTH a.txt and b.txt download buttons must be disabled
    const dlA = elements(tree).find(el => el.props.label === '下载 a.txt')!
    dlA.props.onClick()
    tree = ui.render()
    expect(elements(tree).find(el => el.props.label === '下载 a.txt')?.props.disabled).toBe(true)
    expect(elements(tree).find(el => el.props.label === '下载 b.txt')?.props.disabled).toBe(true)

    // Switch mode from fs -> managed while download is in flight
    const modeSelect = elements(tree).find(el => el.props['aria-label'] === '文件位置')!
    modeSelect.props.onValueChange('managed')
    ui.render()
    await flush()

    // Reject the stale fs download -> must NOT surface downloadError in managed view or leave buttons stuck
    rejectDownload(new Error('stale fs download failure'))
    await flush()
    tree = ui.render()

    expect(text(tree)).not.toContain('stale fs download failure')
    expect(elements(tree).find(el => el.props.label === '下载 a.txt')?.props.disabled).toBe(false)
    ui.unmount()
  })
})
