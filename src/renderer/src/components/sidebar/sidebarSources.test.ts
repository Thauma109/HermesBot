import { describe, expect, it } from 'vitest'
import type { Bot, BotAccount } from '@/types'
import { sidebarConnections, sidebarSources } from './sidebarSources'

const bot = (id: string, account: string, group?: string): Bot => ({
  id, name: '助手', emoji: '', description: '', platformId: 'hermes', groupId: 'section',
  activeAccountId: account, accountIds: [account], notes: '', memory: [], unread: 0, createdAt: 1,
  hermesFace: group ? { accountId: account, group, profile: id, title: '助手', shape: 'blob', color: 'blue', animated: true } : undefined
})
const account = (id: string, label?: string): BotAccount => ({
  id, label, platformId: 'hermes', status: 'offline', displayName: 'raw-account-field', handle: 'opaque-handle'
})
const a = bot('writer', 'a', 'owner'), b = bot('reviewer', 'b', 'owner'), c = bot('other', 'c')

describe('sidebar connection labels', () => {
  it('does not annotate different profiles of one dashboard, or two bots on one API account', () => {
    expect(sidebarSources([a, b], {}).size).toBe(0)
    expect(sidebarSources([c, { ...c, id: 'other bot' }], {}).size).toBe(0)
  })
  it('reads configured gateway names instead of profile titles and consistently applies a local alias to siblings', () => {
    const meta = sidebarConnections([a, b, c].map(x => ({ accountId: x.activeAccountId, signedIn: false,
      dashboardGroup: x.hermesFace?.group, displayName: x === c ? '个人' : '办公' })))
    const show = (bots: Bot[], accounts: Record<string, BotAccount>) => sidebarSources(bots, accounts, meta)
    expect([...show([a, b, c], {}).values()]).toEqual(['办公', '办公', '个人'])
    expect(show([c, b, a], { a: account('a', '工作') })).toEqual(new Map([[a.id, '工作'], [b.id, '工作'], [c.id, '个人']]))
    expect(show([a, { ...c, name: '翻译' }], {}).size).toBe(0)
  })
  it.each([undefined, '常用'])('makes missing or identical labels stable under reorder, repin and section changes (%s)', label => {
    const accounts = { a: account('a', label), c: account('c', label) }
    const before = sidebarSources([a, c], accounts)
    expect(new Set(before.values()).size).toBe(2)
    expect([...before.values()].every(v => v.startsWith(`${label ?? '连接'} #`))).toBe(true)
    expect(sidebarSources([{ ...c, pinned: true, groupId: 'hidden' }, a], accounts)).toEqual(before)
    expect(sidebarSources([b, c, a], accounts).get(b.id)).toBe(before.get(a.id))
  })
  it('does not split profiles across the pre-binding list or a subsequent complete list', () => {
    const before = sidebarConnections([{ accountId: 'a', dashboardGroup: 'a', signedIn: true, displayName: '工作' }])
    const after = sidebarConnections(['a', 'b'].map(accountId => ({ accountId, dashboardGroup: 'owner', signedIn: true, displayName: '工作' })))
    for (const snapshot of [before, after]) {
      expect(sidebarSources([a, b], {}, snapshot).size).toBe(0)
      const legacy = [a, b].map(bot => ({ ...bot, hermesFace: { ...bot.hermesFace!, accountId: undefined } }))
      expect(sidebarSources(legacy, {}, snapshot).size).toBe(0)
    }
  })
  it('does not borrow a previous Dashboard group when the active account changes or the old account is removed', () => {
    const partial = sidebarConnections([{ accountId: 'b', dashboardGroup: 'owner', signedIn: true, displayName: '工作' }])
    for (const accountIds of [['a', 'new'], ['new']]) {
      const changed = { ...a, activeAccountId: 'new', accountIds }
      expect(sidebarSources([changed, b], { new: account('new', '个人') }, partial)).toEqual(new Map([[a.id, '个人'], [b.id, '工作']]))
    }
  })
  it('keeps confirmed Dashboard sources through pre-binding metadata without borrowing provisional names', () => {
    const other = bot('other', 'b', 'group-B')
    const rows = sidebarConnections(['a', 'b'].map(id => ({ accountId: id, dashboardGroup: id, signedIn: true, displayName: '临时名字' })))
    const sources = sidebarSources([a, other], {}, rows)
    expect(sources.size).toBe(2)
    expect(new Set(sources.values()).size).toBe(2)
    for (const value of sources.values()) expect(value).toMatch(/^连接 #[A-Z0-9]+$/)
    const api = sidebarConnections([{ accountId: 'c', signedIn: true, displayName: '个人' }])
    for (const mixed of [api, new Map([...rows, ...api])]) {
      const labels = sidebarSources([a, c], {}, mixed)
      expect(labels.get(a.id)).toMatch(/^连接 #[A-Z0-9]+$/)
      expect(labels.get(c.id)).toBe('个人')
    }
  })
  it('keeps the current account alias across removal of a legacy profile even before a refresh', () => {
    const changed = { ...a, hermesFace: { ...a.hermesFace!, accountId: undefined }, activeAccountId: 'new' }
    const sibling = { ...b, hermesFace: { ...b.hermesFace!, accountId: undefined } }
    const stale = sidebarConnections(['a', 'b'].map(accountId => ({ accountId, dashboardGroup: 'owner', signedIn: true, displayName: '工作' })))
    for (const rows of [stale, undefined]) {
      for (const accountIds of [['a', 'new'], ['new']]) {
        const labels = sidebarSources([{ ...changed, accountIds }, sibling], { new: account('new', '个人') }, rows)
        expect(labels.get(a.id)).toBe('个人')
        if (rows) expect(labels.get(b.id)).toBe('工作')
        else expect(labels.get(b.id)).toMatch(/^连接 #[A-Z0-9]+$/)
      }
    }
  })
  it('uses confirmed groups even if the snapshot is missing both newly synced accounts', () => {
    const left = bot('1', 'x', 'g1'), right = bot('2', 'y', 'g2')
    expect([...sidebarSources([left, right], { x: account('x', '甲'), y: account('y', '乙') }, new Map()).values()]).toEqual(['甲', '乙'])
  })
  it('normalizes Bot and connection labels for comparison only; neither user name is rewritten', () => {
    const first = { ...a, name: 'Café A' }, second = { ...c, name: 'Cafe\u0301  A' }
    for (const [x, y] of [['Café', 'Cafe\u0301'], ['Team A', 'Team  A']]) {
      const labels = sidebarSources([first, second], { a: account('a', x), c: account('c', y) })
      expect(labels.get(first.id)).toMatch(/ #[A-Z0-9]+$/)
      expect(labels.get(second.id)).toMatch(/ #[A-Z0-9]+$/)
      expect(labels.get(first.id)!.split('#')[1]).not.toBe(labels.get(second.id)!.split('#')[1])
      expect([first.name, second.name]).toEqual(['Café A', 'Cafe\u0301  A'])
    }
  })
  it('does not share another account’s alias through an unowned legacy face', () => {
    const legacy = [a, b].map(bot => ({ ...bot, hermesFace: { ...bot.hermesFace!, accountId: undefined } }))
    const entries = sidebarSources([...legacy, c], { a: account('a', '工作'), c: account('c', '个人') })
    expect(entries.get(b.id)).not.toBe(entries.get(a.id))
  })
  it('groups by active account, even when only one of its Bot rows has profile provenance', () => {
    const other = { ...c, activeAccountId: a.activeAccountId, accountIds: [a.activeAccountId] }
    expect(sidebarSources([a, other], {}, new Map()).size).toBe(0)
    expect(sidebarSources([{ ...a, hermesFace: { ...a.hermesFace!, accountId: undefined } }, other], {}).size).toBe(0)
  })
  it('does not surface an endpoint, query, identity, handle or key as a fallback', () => {
    const raw = 'https://user:FAKE@fixture.invalid/p?token=CANARY'
    const meta = sidebarConnections([{ accountId: 'a', signedIn: false, displayName: raw, baseUrl: raw, dashboardGroup: 'owner' },
      { accountId: 'c', signedIn: false, displayName: 'opaque-handle', handle: 'opaque-handle' }])
    for (const bad of [raw, 'token=CANARY', 'sk-fixture', 'a', 'owner', 'opaque-handle', 'x'.repeat(40)]) {
      const labels = [...sidebarSources([a, c], { a: account('a', bad) }, meta).values()]
      expect(labels).toEqual([expect.stringMatching(/^连接 #[A-Z0-9]+$/), expect.stringMatching(/^连接 #[A-Z0-9]+$/)])
    }
  })
})
