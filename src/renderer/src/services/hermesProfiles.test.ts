import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HermesTurnEvent } from '@adapters/hermes/events'
import type { HermesAuthStatus, HermesProfileView } from '@shared/ipc'
import { composerDrafts, composerScope } from '@/components/chat/composerDrafts'
import { useBotStore } from '@/store/botStore'
import { resetBotGroupSyncForTests } from './hermesBotGroups'
import { refreshDashboardProfiles, subscribeHermesAccountSnapshots, subscribeHermesProfileSync, syncHermesProfiles } from './hermesProfiles'

function deferred<T>() {
  let resolve!: (result: T) => void
  const promise = new Promise<T>(complete => { resolve = complete })
  return { promise, resolve }
}

const account = (accountId: string, dashboardGroup?: string): HermesAuthStatus => ({
  accountId, dashboardGroup, signedIn: true, authMode: 'dashboard'
})
const defaultAccount = { ...account('primary', 'owner-a'), dashboardProfile: 'default' }
const sibling = account('sibling', 'owner-a')
const separate = account('other', 'owner-b')
const profile = (row: HermesAuthStatus): HermesProfileView => ({
  group: row.dashboardGroup ?? row.accountId, accountId: row.accountId, profile: row.dashboardProfile || row.accountId,
  title: row.accountId, shape: 'round', color: 'ink', animated: false
})
const originalStore = useBotStore.getState()

function bridge(initial = [defaultAccount, sibling]) {
  let accounts = initial
  const listeners = new Set<(event: HermesTurnEvent) => void>()
  const hermes = {
    listAccounts: vi.fn(async () => accounts),
    syncProfiles: vi.fn<(id: string, all: boolean) => Promise<HermesProfileView[]>>(),
    rpc: vi.fn(async () => ({ ok: true, data: {} })),
    clearAuth: vi.fn(async (accountId: string) => {
      accounts = accounts.filter(row => row.accountId !== accountId)
      listeners.forEach(fn => fn({ type: 'login', accountId, signedIn: false }))
    }),
    configure: vi.fn(),
    onEvent: vi.fn((fn: (event: HermesTurnEvent) => void) => {
      listeners.add(fn)
      return () => { listeners.delete(fn) }
    })
  }
  vi.stubGlobal('window', { electron: { hermes } })
  return { ...hermes, listenerCount: () => listeners.size, replace: (rows: HermesAuthStatus[]) => { accounts = rows },
    emit: (event: HermesTurnEvent) => listeners.forEach(fn => fn(event)) }
}

beforeEach(() => {
  resetBotGroupSyncForTests()
  useBotStore.setState({ bots: [], accounts: {}, messages: {}, selectedBotId: null, connectAccount: vi.fn() })
})
afterEach(() => {
  resetBotGroupSyncForTests()
  useBotStore.setState(originalStore)
  vi.unstubAllGlobals()
})

it('skips expired saved logins and rejects profile results that outlive the login', async () => {
  const ipc = bridge([{ ...defaultAccount, authExpired: true }, separate])
  ipc.syncProfiles.mockResolvedValue([profile(separate)])
  await refreshDashboardProfiles()
  expect(ipc.syncProfiles.mock.calls).toEqual([['other', true]])
  await expect(syncHermesProfiles('primary')).rejects.toThrow('尚未登录')
  ipc.replace([defaultAccount, separate])
  ipc.syncProfiles.mockImplementationOnce(async () => {
    ipc.emit({ type: 'authExpired', accountId: 'owner-a', accountIds: ['primary'], message: 'expired' })
    return [profile(defaultAccount)]
  })
  await expect(syncHermesProfiles('primary')).rejects.toThrow('连接已更改')
  expect(useBotStore.getState().bots.map(bot => bot.activeAccountId)).toEqual(['other'])
})

it.each(['manual', 'background'] as const)('hides omitted Profiles after %s sync and preserves their local state', async source => {
  const ipc = bridge([defaultAccount, sibling, separate])
  ipc.syncProfiles.mockImplementation(async id => id === 'other' ? [profile(separate)] : [profile(defaultAccount), profile(sibling)])
  await refreshDashboardProfiles()
  const selected = useBotStore.getState().bots.find(bot => bot.activeAccountId === sibling.accountId)!
  const otherGateway = useBotStore.getState().bots.find(bot => bot.activeAccountId === separate.accountId)!
  useBotStore.setState({ selectedBotId: selected.id })

  const updated = { ...profile(defaultAccount), title: 'Updated title' }
  ipc.syncProfiles.mockImplementation(async id => id === 'other' ? [profile(separate)] : [updated])
  if (source === 'background') await refreshDashboardProfiles()
  else await syncHermesProfiles(defaultAccount.accountId)

  const state = useBotStore.getState()
  expect(ipc.clearAuth).not.toHaveBeenCalled()
  expect(state.selectedBotId).toBe(selected.id)
  expect(state.bots.find(bot => bot.id === selected.id)).toEqual({ ...selected, hermesProfileMissing: true })
  expect(state.bots).toContain(otherGateway)
  expect(state.bots.find(bot => bot.activeAccountId === defaultAccount.accountId)?.name).toBe(updated.title)
  expect(await ipc.listAccounts()).toContain(sibling)
})

it('imports a new Profile name while preserving the old Bot, draft and notes after an external rename', async () => {
  const ipc = bridge()
  ipc.syncProfiles.mockResolvedValueOnce([profile(defaultAccount), profile(sibling)])
  await syncHermesProfiles(defaultAccount.accountId)
  const oldBot = useBotStore.getState().bots.find(bot => bot.activeAccountId === sibling.accountId)!
  useBotStore.getState().updateNotes(oldBot.id, 'Local notes')
  useBotStore.setState({ selectedBotId: oldBot.id })
  const scope = composerScope(oldBot)
  composerDrafts.set(scope, 'Unsent draft')
  const renamed = account('renamed-binding', 'owner-a')
  ipc.syncProfiles.mockImplementationOnce(async () => {
    ipc.replace([defaultAccount, sibling, renamed])
    return [profile(defaultAccount), { ...profile(renamed), profile: 'renamed', title: 'Renamed Bot' }]
  })

  try {
    await refreshDashboardProfiles()

    const state = useBotStore.getState()
    expect(ipc.clearAuth).not.toHaveBeenCalled()
    expect(state.selectedBotId).toBe(oldBot.id)
    expect(state.bots.find(bot => bot.id === oldBot.id)).toMatchObject({
      notes: 'Local notes', activeAccountId: sibling.accountId, hermesProfileMissing: true
    })
    expect(composerDrafts.get(scope)).toBe('Unsent draft')
    expect(state.bots.find(bot => bot.activeAccountId === renamed.accountId)).toMatchObject({ name: 'Renamed Bot' })
  } finally {
    composerDrafts.delete(scope)
  }
})

it('does not hide a Bot if its account changes after the roster request starts', async () => {
  const ipc = bridge()
  ipc.syncProfiles.mockResolvedValueOnce([profile(defaultAccount), profile(sibling)])
  await syncHermesProfiles(defaultAccount.accountId)
  const original = useBotStore.getState().bots.find(bot => bot.activeAccountId === sibling.accountId)!

  const pending = deferred<HermesProfileView[]>()
  ipc.syncProfiles.mockReturnValueOnce(pending.promise)
  const refresh = refreshDashboardProfiles()
  await vi.waitFor(() => expect(ipc.syncProfiles).toHaveBeenCalledTimes(2))

  const reconfigured: HermesAuthStatus = { accountId: sibling.accountId, authMode: 'api-key', signedIn: true }
  ipc.replace([defaultAccount, reconfigured])
  ipc.emit({ type: 'login', accountId: sibling.accountId, signedIn: true })
  pending.resolve([profile(defaultAccount)])
  await refresh

  expect(ipc.clearAuth).not.toHaveBeenCalled()
  expect(await ipc.listAccounts()).toContain(reconfigured)
  expect(useBotStore.getState().bots).toContain(original)
})

it('marks absence only from a full roster with the default Profile and restores on a positive partial read', async () => {
  const ipc = bridge()
  const originalProfile = { ...profile(sibling), appearanceRevisions: { head: 2, desktop: 3 } }
  ipc.syncProfiles.mockResolvedValueOnce([profile(defaultAccount), originalProfile])
  await syncHermesProfiles(defaultAccount.accountId)
  const original = useBotStore.getState().bots.find(bot => bot.activeAccountId === sibling.accountId)!
  const saved = () => useBotStore.getState().bots.find(bot => bot.id === original.id)

  ipc.syncProfiles.mockResolvedValueOnce([profile(defaultAccount)])
  await syncHermesProfiles(defaultAccount.accountId, false)
  ipc.syncProfiles.mockRejectedValueOnce(new Error('gateway unavailable'))
  await expect(syncHermesProfiles(defaultAccount.accountId)).rejects.toThrow('gateway unavailable')
  ipc.syncProfiles.mockResolvedValueOnce([])
  await syncHermesProfiles(defaultAccount.accountId)
  ipc.syncProfiles.mockResolvedValueOnce([{ ...profile(defaultAccount), profile: 'only-visible-profile' }])
  await syncHermesProfiles(defaultAccount.accountId)
  expect(saved()).toBe(original)

  ipc.syncProfiles.mockResolvedValueOnce([profile(defaultAccount)])
  await syncHermesProfiles(defaultAccount.accountId)
  expect(saved()?.hermesProfileMissing).toBe(true)
  ipc.syncProfiles.mockResolvedValueOnce([{ ...originalProfile, appearanceRevisions: { head: 1, desktop: 2 } }])
  await syncHermesProfiles(defaultAccount.accountId, false)
  expect(saved()).toEqual(original)
  expect(ipc.clearAuth).not.toHaveBeenCalled()
})

it('does not hide a Bot with an additional connection when its gateway Profile is missing', async () => {
  const ipc = bridge([defaultAccount, sibling, separate])
  ipc.syncProfiles.mockResolvedValueOnce([profile(defaultAccount), profile(sibling)])
  await syncHermesProfiles(defaultAccount.accountId)
  const attached = useBotStore.getState().bots.find(bot => bot.activeAccountId === sibling.accountId)!
  useBotStore.setState(state => ({
    bots: state.bots.map(bot => bot.id === attached.id ? { ...bot, accountIds: [...bot.accountIds, separate.accountId] } : bot)
  }))
  ipc.syncProfiles.mockResolvedValueOnce([profile(defaultAccount)])
  await syncHermesProfiles(defaultAccount.accountId)
  expect(useBotStore.getState().bots.find(bot => bot.id === attached.id)?.hermesProfileMissing).toBeUndefined()
})

it('does not hide a Profile after a later partial request reports it present', async () => {
  const ipc = bridge()
  ipc.syncProfiles.mockResolvedValueOnce([profile(defaultAccount), profile(sibling)])
  await syncHermesProfiles(defaultAccount.accountId)
  const oldRoster = deferred<HermesProfileView[]>()
  ipc.syncProfiles.mockReturnValueOnce(oldRoster.promise)
  const old = syncHermesProfiles(defaultAccount.accountId)
  await vi.waitFor(() => expect(ipc.syncProfiles).toHaveBeenCalledTimes(2))
  ipc.syncProfiles.mockResolvedValueOnce([profile(sibling)])
  await syncHermesProfiles(sibling.accountId, false)
  oldRoster.resolve([profile(defaultAccount)])
  await old
  expect(useBotStore.getState().bots.find(bot => bot.activeAccountId === sibling.accountId)?.hermesProfileMissing).toBeUndefined()
})

it.each([false, true])('shares a renderer import across profile ids (background first=%s)', async backgroundFirst => {
  const ipc = bridge()
  const incoming = deferred<HermesProfileView[]>()
  ipc.syncProfiles.mockReturnValue(incoming.promise)
  const notify = vi.fn()
  const stop = subscribeHermesProfileSync(notify)
  try {
    const first = backgroundFirst ? refreshDashboardProfiles() : syncHermesProfiles(sibling.accountId)
    await vi.waitFor(() => expect(ipc.syncProfiles).toHaveBeenCalledTimes(1))
    const second = backgroundFirst ? syncHermesProfiles(sibling.accountId) : refreshDashboardProfiles()
    await vi.waitFor(() => expect(ipc.listAccounts).toHaveBeenCalledTimes(2))
    incoming.resolve([profile(defaultAccount), profile(sibling)])
    const [one, two] = await Promise.all([first, second])
    expect(one ?? two).toEqual({ added: 2, total: 2, group: 'owner-a', accountIds: ['primary', 'sibling'] })
    expect(ipc.syncProfiles).toHaveBeenCalledExactlyOnceWith(backgroundFirst ? 'primary' : 'sibling', true)
    expect(notify).toHaveBeenCalledTimes(1)
    expect(useBotStore.getState().bots.map(bot => bot.activeAccountId)).toEqual(['primary', 'sibling'])
    expect(ipc.configure).not.toHaveBeenCalled()
  } finally { stop() }
})

it('joins a provisional owner promoted during the local lookup, even if its receipt wins the race', async () => {
  const ipc = bridge([account('primary')])
  const incoming = deferred<HermesProfileView[]>()
  const metadata = deferred<HermesAuthStatus[]>()
  ipc.syncProfiles.mockReturnValue(incoming.promise)
  const foreground = syncHermesProfiles('primary')
  await vi.waitFor(() => expect(ipc.syncProfiles).toHaveBeenCalledTimes(1))
  ipc.replace([sibling, defaultAccount])
  ipc.listAccounts.mockReturnValueOnce(metadata.promise)
  const background = refreshDashboardProfiles()
  incoming.resolve([profile(defaultAccount), profile(sibling)])
  await expect(foreground).resolves.toMatchObject({ group: 'owner-a', added: 2 })
  metadata.resolve([sibling, defaultAccount])
  await background
  expect(ipc.syncProfiles).toHaveBeenCalledExactlyOnceWith('primary', true)
})

it.each(['relog', 'removal'] as const)('does not reuse a completed import after %s during the second metadata lookup', async change => {
  const ipc = bridge([account('primary')])
  const incoming = deferred<HermesProfileView[]>()
  const metadata = deferred<HermesAuthStatus[]>()
  ipc.syncProfiles.mockReturnValueOnce(incoming.promise)
  const notify = vi.fn()
  const stop = subscribeHermesProfileSync(notify)
  try {
    const first = syncHermesProfiles('primary')
    await vi.waitFor(() => expect(ipc.syncProfiles).toHaveBeenCalledTimes(1))
    ipc.replace([defaultAccount, sibling])
    ipc.listAccounts.mockReturnValueOnce(metadata.promise)
    const second = syncHermesProfiles('sibling')
    const settled = vi.fn()
    void second.then(settled, settled)
    incoming.resolve([profile(defaultAccount), profile(sibling)])
    await expect(first).resolves.toMatchObject({ added: 2, total: 2, group: 'owner-a' })
    expect(settled).not.toHaveBeenCalled()
    expect(notify).toHaveBeenCalledTimes(1)

    const latest = change === 'relog' ? [defaultAccount, sibling] : [sibling]
    if (change === 'relog') {
      ipc.emit({ type: 'login', accountId: 'primary', signedIn: false })
      ipc.emit({ type: 'login', accountId: 'primary', signedIn: true })
    } else {
      useBotStore.setState(state => ({
        accounts: { sibling: state.accounts.sibling },
        bots: state.bots.filter(bot => bot.activeAccountId === 'sibling')
      }))
      ipc.replace(latest)
    }
    const rejected = expect(second).rejects.toThrow('Hermes 连接已更改，请重试')
    metadata.resolve(latest)
    await rejected
    expect(ipc.listenerCount()).toBe(0)
    expect(ipc.syncProfiles).toHaveBeenCalledTimes(1)
    expect(notify).toHaveBeenCalledTimes(1)

    ipc.syncProfiles.mockResolvedValueOnce([{ ...profile(sibling), title: 'Current title' }])
    await expect(syncHermesProfiles('sibling')).resolves.toMatchObject({ added: 0, total: 1, group: 'owner-a' })
    expect(ipc.syncProfiles).toHaveBeenLastCalledWith('sibling', true)
    expect(useBotStore.getState().bots.find(bot => bot.activeAccountId === 'sibling')?.name).toBe('Current title')
    expect(notify).toHaveBeenCalledTimes(2)
    expect(ipc.configure).not.toHaveBeenCalled()
  } finally { stop() }
})

it('scopes an auth change before grouping to the affected gateway', async () => {
  const ipc = bridge([defaultAccount, sibling, separate])
  const metadata = deferred<HermesAuthStatus[]>()
  ipc.listAccounts.mockReturnValueOnce(metadata.promise)
  ipc.syncProfiles.mockImplementation(async id => id === 'other' ? [profile(separate)] : [profile(defaultAccount)])
  const foreground = syncHermesProfiles('primary')
  const background = refreshDashboardProfiles()
  expect(ipc.listAccounts).toHaveBeenCalledTimes(1)
  const rejected = expect(foreground).rejects.toThrow('Hermes 连接已更改，请重试')
  ipc.emit({ type: 'login', accountId: 'sibling', signedIn: false })
  ipc.emit({ type: 'login', accountId: 'sibling', signedIn: true })
  metadata.resolve([defaultAccount, sibling, separate])
  await Promise.all([rejected, background])
  expect(ipc.syncProfiles).toHaveBeenCalledExactlyOnceWith('other', true)
  expect(useBotStore.getState().bots.map(bot => bot.activeAccountId)).toEqual(['other'])
})

it.each(['other', 'sibling'])('handles %s relog while the first group lookup is still pending', async changedId => {
  const accounts = [defaultAccount, sibling, separate]
  const ipc = bridge(accounts)
  const slow = deferred<HermesAuthStatus[]>()
  ipc.listAccounts.mockReturnValueOnce(slow.promise)
  ipc.syncProfiles.mockResolvedValue([profile(defaultAccount), profile(sibling)])
  const notify = vi.fn()
  const stop = subscribeHermesProfileSync(notify)
  try {
    const original = syncHermesProfiles('primary')
    const rejected = changedId === 'sibling' ? expect(original).rejects.toThrow('Hermes 连接已更改，请重试') : null
    ipc.emit({ type: 'login', accountId: changedId, signedIn: false })
    ipc.emit({ type: 'login', accountId: changedId, signedIn: true })
    // The fresh lookup and its import both finish before the old metadata arrives.
    const fresh = await syncHermesProfiles('sibling')
    expect(fresh).toMatchObject({ added: 2, total: 2, group: 'owner-a' })
    slow.resolve(accounts)
    if (rejected) await rejected
    else await expect(original).resolves.toEqual(fresh)
    expect(ipc.syncProfiles).toHaveBeenCalledExactlyOnceWith('sibling', true)
    expect(notify).toHaveBeenCalledExactlyOnceWith(fresh)
    expect(ipc.listenerCount()).toBe(0)
  } finally { stop() }
})

it('starts fresh metadata for a call made after relog even if the old lookup is still pending', async () => {
  const ipc = bridge()
  const metadata = deferred<HermesAuthStatus[]>()
  ipc.listAccounts.mockReturnValueOnce(metadata.promise)
  ipc.syncProfiles.mockResolvedValue([profile(defaultAccount)])
  const old = syncHermesProfiles('primary')
  const rejected = expect(old).rejects.toThrow('Hermes 连接已更改，请重试')
  ipc.emit({ type: 'login', accountId: 'sibling', signedIn: false })
  ipc.emit({ type: 'login', accountId: 'sibling', signedIn: true })
  const current = syncHermesProfiles('primary')
  const lookupsBeforeOldReceipt = ipc.listAccounts.mock.calls.length
  metadata.resolve([defaultAccount, sibling])
  const [, result] = await Promise.all([rejected, current])
  expect(lookupsBeforeOldReceipt).toBe(2)
  expect(result).toMatchObject({ added: 1, total: 1, group: 'owner-a' })
  expect(ipc.syncProfiles).toHaveBeenCalledExactlyOnceWith('primary', true)
})

it('lets simultaneous gateways complete independently and retries after failure', async () => {
  const ipc = bridge([defaultAccount, sibling, separate])
  const primary = deferred<HermesProfileView[]>()
  const other = deferred<HermesProfileView[]>()
  ipc.syncProfiles.mockImplementationOnce(() => primary.promise).mockImplementationOnce(() => other.promise)
  const tick = refreshDashboardProfiles()
  await vi.waitFor(() => expect(ipc.syncProfiles).toHaveBeenCalledTimes(2))
  other.resolve([profile(separate)])
  await vi.waitFor(() => expect(useBotStore.getState().bots.map(bot => bot.activeAccountId)).toEqual(['other']))
  primary.resolve([profile(defaultAccount), profile(sibling)])
  await tick
  expect(useBotStore.getState().bots.map(bot => [bot.activeAccountId, bot.hermesFace?.group]))
    .toEqual([['other', 'owner-b'], ['primary', 'owner-a'], ['sibling', 'owner-a']])
  ipc.syncProfiles.mockRejectedValueOnce(new Error('fixture temporary error'))
  await expect(syncHermesProfiles('sibling')).rejects.toThrow('fixture temporary error')
  ipc.syncProfiles.mockResolvedValueOnce([{ ...profile(defaultAccount), title: 'Updated primary' }, profile(sibling)])
  await expect(syncHermesProfiles('sibling')).resolves.toMatchObject({ added: 0, group: 'owner-a' })
  expect(useBotStore.getState().bots.map(bot => bot.name)).toEqual(['other', 'Updated primary', 'sibling'])
  expect(ipc.configure).not.toHaveBeenCalled()
})

it.each(['auth', 'metadata', 'removed'] as const)('does not apply old profile results after %s changes', async change => {
  const ipc = bridge()
  const pending = deferred<HermesProfileView[]>()
  ipc.syncProfiles.mockReturnValueOnce(pending.promise)
  const addBot = useBotStore.getState().addBot
  addBot({ platformId: 'hermes', name: 'Old local name', accounts: [{ key: 'primary', accountId: 'primary', displayName: 'Old local name', handle: '' }] })
  const notify = vi.fn()
  const stop = subscribeHermesProfileSync(notify)
  try {
    const syncing = syncHermesProfiles('sibling')
    const rejected = expect(syncing).rejects.toThrow(/尚未登录|连接已更改/)
    await vi.waitFor(() => expect(ipc.syncProfiles).toHaveBeenCalledTimes(1))
    if (change === 'auth') {
      ipc.emit({ type: 'login', accountId: 'primary', signedIn: false })
      ipc.emit({ type: 'login', accountId: 'primary', signedIn: true })
    } else if (change === 'metadata') {
      ipc.replace([defaultAccount, { ...sibling, signedIn: false }])
    } else {
      // The renderer can remove the account before main-process cleanup reaches metadata.
      useBotStore.setState({ bots: [], accounts: {} })
    }
    pending.resolve([profile(defaultAccount), profile(sibling)])
    await rejected
    expect(notify).not.toHaveBeenCalled()
    expect(useBotStore.getState().bots.map(bot => bot.name)).toEqual(change === 'removed' ? [] : ['Old local name'])
  } finally { stop() }
})

it('does not merge partial and full imports or publish partial results as full completion', async () => {
  const ipc = bridge()
  const partial = deferred<HermesProfileView[]>()
  const full = deferred<HermesProfileView[]>()
  ipc.syncProfiles.mockReturnValueOnce(partial.promise).mockReturnValueOnce(full.promise)
  const notify = vi.fn()
  const stop = subscribeHermesProfileSync(notify)
  try {
    const first = syncHermesProfiles('primary', false)
    await vi.waitFor(() => expect(ipc.syncProfiles).toHaveBeenCalledWith('primary', false))
    const second = syncHermesProfiles('sibling')
    await vi.waitFor(() => expect(ipc.syncProfiles).toHaveBeenCalledWith('sibling', true))
    partial.resolve([profile(defaultAccount)])
    await expect(first).resolves.toMatchObject({ added: 0 })
    expect(notify).not.toHaveBeenCalled()
    full.resolve([profile(defaultAccount), profile(sibling)])
    await expect(second).resolves.toMatchObject({ added: 2 })
    expect(notify).toHaveBeenCalledTimes(1)
  } finally { stop() }
})

it('places a second online gateway in its own independent BotGroup and selects default bot when previous selection is disconnected', async () => {
  const gwA: HermesAuthStatus = { ...defaultAccount, baseUrl: 'https://gw-a.example.com' }
  const gwASibling: HermesAuthStatus = { ...sibling, baseUrl: 'https://gw-a.example.com' }
  const gwBDefault: HermesAuthStatus = { accountId: 'b-default', dashboardGroup: 'owner-b', dashboardProfile: 'default', signedIn: true, authMode: 'dashboard', baseUrl: 'https://gw-b.example.com' }
  const gwBWorker: HermesAuthStatus = { accountId: 'b-worker', dashboardGroup: 'owner-b', dashboardProfile: 'worker', signedIn: true, authMode: 'dashboard', baseUrl: 'https://gw-b.example.com' }

  const ipc = bridge([gwA, gwASibling])
  ipc.syncProfiles.mockResolvedValueOnce([profile(gwA), profile(gwASibling)])
  await syncHermesProfiles(gwA.accountId)

  const stateAfterA = useBotStore.getState()
  const botA = stateAfterA.bots.find(b => b.activeAccountId === gwA.accountId)!
  const groupAId = botA.groupId
  useBotStore.setState({ selectedBotId: botA.id })

  // Disconnect gateway A (manual gate), then bring gateway B online
  useBotStore.getState().completeAccountLogin(gwA.accountId, false, 'disconnect')
  useBotStore.getState().completeAccountLogin(gwASibling.accountId, false, 'disconnect')
  expect(useBotStore.getState().selectedBotId).toBeNull()

  ipc.replace([gwA, gwASibling, gwBDefault, gwBWorker])
  ipc.syncProfiles.mockResolvedValueOnce([profile(gwBWorker), profile(gwBDefault)])
  await syncHermesProfiles(gwBDefault.accountId)

  const stateAfterB = useBotStore.getState()
  const botBDefault = stateAfterB.bots.find(b => b.activeAccountId === gwBDefault.accountId)!
  const botBWorker = stateAfterB.bots.find(b => b.activeAccountId === gwBWorker.accountId)!
  expect(botBDefault.groupId).not.toBe(groupAId)
  expect(botBWorker.groupId).toBe(botBDefault.groupId)
  expect(stateAfterB.groups.find(g => g.id === botBDefault.groupId)?.hermesGatewayGroup).toBe('owner-b')
  expect(stateAfterB.groups.find(g => g.id === botBDefault.groupId)?.name).toBe('gw-b.example.com')
  // Automatically selects gateway B's default bot instead of staying null
  expect(stateAfterB.selectedBotId).toBe(botBDefault.id)
})

it('invalidates an in-flight sync when a wildcard or multi-account login event arrives', async () => {
  const ipc = bridge([defaultAccount, sibling])
  const pending = deferred<HermesProfileView[]>()
  ipc.syncProfiles.mockReturnValueOnce(pending.promise)
  const syncing = syncHermesProfiles('primary')
  await vi.waitFor(() => expect(ipc.syncProfiles).toHaveBeenCalledTimes(1))
  ipc.emit({ type: 'login', accountId: '*', signedIn: false, reason: 'clear' })
  pending.resolve([profile(defaultAccount), profile(sibling)])
  await expect(syncing).rejects.toThrow('Hermes 连接已更改，请重试')
})

it('A sync late account snapshot must not reopen disconnected B', async () => {
  const ipc = bridge([defaultAccount, separate])
  ipc.syncProfiles.mockImplementation(async id => [profile(id === 'other' ? separate : defaultAccount)])
  await refreshDashboardProfiles()
  const stop = subscribeHermesAccountSnapshots(rows => useBotStore.getState().syncGatewaySignedOutState([...rows]))
  const old = deferred<HermesAuthStatus[]>()
  ipc.listAccounts.mockClear().mockResolvedValueOnce([defaultAccount, separate]).mockReturnValueOnce(old.promise)
  try {
    const flight = syncHermesProfiles('primary')
    await vi.waitFor(() => expect(ipc.listAccounts).toHaveBeenCalledTimes(2))
    ipc.replace([defaultAccount, { ...separate, signedIn: false }])
    ipc.emit({ type: 'login', accountId: 'other', signedIn: false, reason: 'disconnect' })
    useBotStore.getState().completeAccountLogin('other', false, 'disconnect')
    expect(useBotStore.getState().accounts.other.gatewaySignedOut).toBe(true)
    old.resolve([defaultAccount, separate])
    await flight
    expect(useBotStore.getState().accounts.other.gatewaySignedOut).toBe(true)
  } finally { stop() }
})

it('preserves local Dashboard bot renames while gateway title is unchanged or unnamed, and applies genuine gateway title changes', async () => {
  const ipc = bridge([defaultAccount])
  ipc.syncProfiles.mockResolvedValueOnce([{ ...profile(defaultAccount), title: 'Gateway Alpha' }])
  await refreshDashboardProfiles()

  const bot = useBotStore.getState().bots.find(b => b.activeAccountId === defaultAccount.accountId)!
  expect(bot.name).toBe('Gateway Alpha')

  // User renames the bot locally
  useBotStore.getState().renameBot(bot.id, 'My Local Alias')
  expect(useBotStore.getState().bots.find(b => b.id === bot.id)?.name).toBe('My Local Alias')

  // Gateway returns the same title as last sync -> preserve local rename
  ipc.syncProfiles.mockResolvedValueOnce([{ ...profile(defaultAccount), title: 'Gateway Alpha' }])
  await refreshDashboardProfiles()
  expect(useBotStore.getState().bots.find(b => b.id === bot.id)?.name).toBe('My Local Alias')
  expect(useBotStore.getState().bots.find(b => b.id === bot.id)?.hermesFace?.title).toBe('Gateway Alpha')

  // Gateway returns default unnamed title -> preserve local rename
  ipc.syncProfiles.mockResolvedValueOnce([{ ...profile(defaultAccount), title: '未命名 Bot' }])
  await refreshDashboardProfiles()
  expect(useBotStore.getState().bots.find(b => b.id === bot.id)?.name).toBe('My Local Alias')
  expect(useBotStore.getState().bots.find(b => b.id === bot.id)?.hermesFace?.title).toBe('未命名 Bot')

  // Gateway genuinely changes title -> apply new gateway title
  ipc.syncProfiles.mockResolvedValueOnce([{ ...profile(defaultAccount), title: 'Gateway Beta' }])
  await refreshDashboardProfiles()
  expect(useBotStore.getState().bots.find(b => b.id === bot.id)?.name).toBe('Gateway Beta')
  expect(useBotStore.getState().bots.find(b => b.id === bot.id)?.hermesFace?.title).toBe('Gateway Beta')
})

it('invalidates wildcard login even when affectedAccountIds is also populated', async () => {
  const ipc = bridge([defaultAccount])
  let releaseSync!: (rows: HermesProfileView[]) => void
  let syncStarted!: () => void
  const started = new Promise<void>(resolve => { syncStarted = resolve })
  ipc.syncProfiles.mockImplementationOnce(() => {
    syncStarted()
    return new Promise(resolve => { releaseSync = resolve })
  })

  const syncing = syncHermesProfiles(defaultAccount.accountId)
  await started

  // Wildcard logout with a non-empty affectedAccountIds naming only another account must still invalidate '*'
  ipc.emit({
    type: 'login',
    accountId: '*',
    signedIn: false,
    affectedAccountIds: ['unrelated-account'],
    reason: 'clear'
  })
  releaseSync([profile(defaultAccount)])

  await expect(syncing).rejects.toThrow('Hermes 连接已更改')
})

it('syncs bot groups bidirectionally between gateway profiles and sidebar sections', async () => {
  const ipc = bridge([defaultAccount, sibling])
  ipc.rpc.mockResolvedValue({ ok: true, data: { profile: 'sibling', group: '开发', desktopRevision: 6 } })

  // 1. Gateway -> Client: creates group from gateway botGroup and places bot in it
  ipc.syncProfiles.mockResolvedValueOnce([
    { ...profile(defaultAccount), botGroupOrder: ['考研', '开发'] },
    { ...profile(sibling), botGroup: '考研', appearanceRevisions: { head: 1, desktop: 2 } }
  ])
  await syncHermesProfiles(defaultAccount.accountId)

  let state = useBotStore.getState()
  const studyGroup = state.groups.find((g) => g.name === '考研')
  expect(studyGroup).toBeDefined()
  const siblingBot = state.bots.find((b) => b.activeAccountId === sibling.accountId)!
  expect(siblingBot.groupId).toBe(studyGroup!.id)
  expect(siblingBot.hermesFace?.botGroup).toBe('考研')

  // 2. Client -> Gateway: moving bot to another custom group writes setProfileBotGroup
  const devGroupId = state.addGroup('开发')
  useBotStore.getState().moveBotToGroup(siblingBot.id, devGroupId)
  await vi.waitFor(() => {
    expect(ipc.rpc).toHaveBeenCalledWith({
      accountId: sibling.accountId,
      op: 'setProfileBotGroup',
      group: '开发'
    })
  })

  // 3. Client -> Gateway: renaming group updates gateway for member bots
  ipc.rpc.mockClear()
  useBotStore.getState().renameGroup(devGroupId, '工程')
  await vi.waitFor(() => {
    expect(ipc.rpc).toHaveBeenCalledWith({
      accountId: sibling.accountId,
      op: 'setProfileBotGroup',
      group: '工程'
    })
  })

  // 4. Client -> Gateway: moving bot back to default group sends null
  ipc.rpc.mockClear()
  const defaultGroup = useBotStore.getState().groups.find((g) => g.id === 'g-work')!
  useBotStore.getState().moveBotToGroup(siblingBot.id, defaultGroup.id)
  await vi.waitFor(() => {
    expect(ipc.rpc).toHaveBeenCalledWith({
      accountId: sibling.accountId,
      op: 'setProfileBotGroup',
      group: null
    })
  })

  // 5. Gateway -> Client: ungrouping on gateway moves bot back to default group
  resetBotGroupSyncForTests()
  ipc.syncProfiles.mockResolvedValueOnce([
    profile(defaultAccount),
    { ...profile(sibling), botGroup: '新分组', appearanceRevisions: { head: 1, desktop: 8 } }
  ])
  await syncHermesProfiles(defaultAccount.accountId)
  state = useBotStore.getState()
  const newGroup = state.groups.find((g) => g.name === '新分组')
  expect(newGroup).toBeDefined()
  expect(state.bots.find((b) => b.id === siblingBot.id)?.groupId).toBe(newGroup!.id)

  ipc.syncProfiles.mockResolvedValueOnce([
    profile(defaultAccount),
    { ...profile(sibling), appearanceRevisions: { head: 1, desktop: 9 } }
  ])
  await syncHermesProfiles(defaultAccount.accountId)
  expect(useBotStore.getState().bots.find((b) => b.id === siblingBot.id)?.groupId).toBe(defaultGroup.id)
})
