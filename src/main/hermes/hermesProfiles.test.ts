import { expect, it, vi } from 'vitest'
import { DashboardError } from './hermesDashboard'
import { readDashboardProfiles, setDashboardProfileGroup } from './hermesProfiles'

it('preserves explicit Bot Mode titles, display names and Desktop HSL swatches', async () => {
  const call = vi.fn().mockResolvedValue({ profiles: [
    { name: 'alpha', display_name: 'A', ui_meta: { 'hermes-bots': { title: 'Reviewer', color: 'hsl(120 68% 58%)', shape: 'triangle' } } },
    { name: 'ops', display_name: 'ops' },
    { name: 'default' }
  ] })
  const rows = await readDashboardProfiles({ call })
  expect(rows[0]).toMatchObject({ title: 'Reviewer', color: 'hsl(120 68% 58%)', shape: 'triangle' })
  expect(rows[1].title).toBe('ops')
  expect(rows[2]).toMatchObject({ title: 'Hermes', shape: 'squircle', color: '#8b5cf6' })
  expect(call).toHaveBeenCalledExactlyOnceWith('profiles.list', { include_sessions: false })
})

it('rejects a Profile list that reports the same technical name twice', async () => {
  const call = vi.fn().mockResolvedValue({ profiles: [
    { name: 'default' },
    { name: 'math', display_name: 'Math tutor' },
    { name: ' math ', display_name: 'Other title' }
  ] })

  await expect(readDashboardProfiles({ call })).rejects.toThrow('网关返回了重复的 Profile 名称')
})

it('renders additional HQ shape forms and uses a matching Desktop swatch for a newer palette name', async () => {
  const call = vi.fn().mockResolvedValue({ profiles: [
    { name: 'reviewer-fixture', has_avatar: true, ui_meta: {
      'dispatch-head': { theme: 'shape', form: 'drop', color: 'plum', tile: 'none' },
      'hermes-bots': { shape: 'drop', color: '#747d86' }
    } },
    { name: 'future-palette-fixture', has_avatar: true, ui_meta: {
      'dispatch-head': { theme: 'shape', form: 'drop', color: 'future', tile: 'none' },
      'hermes-bots': { shape: 'drop', color: 'hsl(205 12% 55%)' }
    } },
    { name: 'heart-fixture', has_avatar: true, ui_meta: {
      'dispatch-head': { theme: 'shape', form: 'heart', color: 'mint' }
    } },
    { name: 'blob-fixture', has_avatar: true, ui_meta: {
      'dispatch-head': { theme: 'shape', form: 'blob', color: '#7436cf' }
    } }
  ] })
  const rows = await readDashboardProfiles({ call })
  expect(rows.map(row => row.head)).toEqual([
    { form: 'drop', color: 'plum', fill: '#8a3f96' },
    { form: 'drop', color: 'future', fill: 'hsl(205 12% 55%)' },
    { form: 'heart', color: 'mint' },
    { form: 'blob', color: '#7436cf', fill: '#7436cf' }
  ])
  expect(rows.every(row => row.animated && !row.image)).toBe(true)
  expect(call).toHaveBeenCalledExactlyOnceWith('profiles.list', { include_sessions: false })
})

it('reads only shape and color metadata even when profiles advertise photo, pet, or themed assets', async () => {
  const dispatch = { theme: 'shape', form: 'drop', color: 'ink' }
  const meta = (name: string, desktop: Record<string, unknown>, head?: object) => ({
    name, has_avatar: true, ui_meta: { 'hermes-bots': desktop, 'dispatch-head': head }
  })
  const asset = 'data:image/png;base64,AAAA'
  const call = vi.fn().mockResolvedValueOnce({ profiles: [
    meta('shape', { shape: 'drop', color: '#747d86', imageKind: 'shape' }),
    meta('photo', { imageKind: 'photo' }, dispatch),
    meta('pet', { pet: true }, dispatch),
    meta('tile', { imageKind: 'shape' }, { ...dispatch, tile: 'dark' }),
    meta('other-theme', { imageKind: 'shape' }, { ...dispatch, theme: 'robot' }),
    meta('unknown-color', { shape: 'squircle', color: '#747d86' }, { ...dispatch, color: 'unknown' }),
    meta('unpaired-color', { color: '#747d86' }, { ...dispatch, form: 'heart', color: 'unknown' })
  ] }).mockResolvedValue({ found: true, data: asset })
  const rows = await readDashboardProfiles({ call })
  expect(rows[0]).toMatchObject({ shape: 'drop', color: '#747d86', animated: true })
  expect(rows[0].image).toBeUndefined()
  expect(rows.every(row => row.animated && row.image === undefined)).toBe(true)
  expect(rows[3].head).toEqual({ form: 'drop', color: 'ink' })
  expect(rows[6].head?.form).toBe('heart')
  expect(call).toHaveBeenCalledExactlyOnceWith('profiles.list', { include_sessions: false })
})

it('reads botGroup from sectionId/sectionName and ignores group/groups (Group Chats) and virtual Pinned section', async () => {
  const call = vi.fn().mockResolvedValue({
    profiles: [
      {
        name: 'default',
        display_name: '小粒',
        ui_meta: {
          'hermes-bots': {
            group: '某个群聊',
            groups: ['某个群聊'],
            pinned: true,
            sectionId: 'hermes-hq-pinned',
            sectionName: 'Pinned',
            pinnedFrom: null,
            color: 'hsl(150 68% 58%)',
            shape: 'cloud'
          },
          'hermes-hq-sync.sessions': {
            data: { botGroupOrder: ['考研', '开发'] }
          }
        }
      },
      {
        name: 'math',
        display_name: '点点',
        ui_meta: {
          'hermes-bots': {
            group: '学习群',
            groups: ['学习群'],
            sectionId: 'hq-sec-study',
            sectionName: '考研',
            shape: 'triangle',
            color: '#3769ec'
          }
        }
      },
      {
        name: 'code',
        display_name: '代码',
        ui_meta: {
          'hermes-bots': {
            pinned: true,
            sectionId: 'hermes-hq-pinned',
            sectionName: 'Pinned',
            pinnedFrom: { sectionId: 'hq-sec-dev', sectionName: '开发' },
            shape: 'squircle',
            color: '#70788b'
          }
        }
      }
    ]
  })

  const rows = await readDashboardProfiles({ call })
  expect(rows[0].botGroup).toBeUndefined()
  expect(rows[0].botGroupOrder).toEqual(['考研', '开发'])
  expect(rows[1].botGroup).toBe('考研')
  expect(rows[2].botGroup).toBe('开发')
})

it('writes sectionId/sectionName via profiles.configure without touching group/groups and reuses matching sectionId', async () => {
  const call = vi.fn()
    .mockResolvedValueOnce({
      profiles: [
        {
          name: 'english',
          ui_meta: { 'hermes-bots': { sectionId: 'hq-sec-study', sectionName: '考研' } }
        },
        {
          name: 'math',
          ui_meta_revisions: { 'hermes-bots': 3 },
          ui_meta: { 'hermes-bots': { custom: true, color: '#3769ec', shape: 'triangle', group: null, groups: [] } }
        }
      ]
    })
    .mockRejectedValueOnce(new DashboardError('revision conflict', 409, 'revision_conflict'))
    .mockResolvedValueOnce({
      profiles: [
        {
          name: 'english',
          ui_meta: { 'hermes-bots': { sectionId: 'hq-sec-study', sectionName: '考研' } }
        },
        {
          name: 'math',
          ui_meta_revisions: { 'hermes-bots': 4 },
          ui_meta: { 'hermes-bots': { custom: true, color: '#3769ec', shape: 'triangle', group: '原群聊', groups: ['原群聊'] } }
        }
      ]
    })
    .mockResolvedValueOnce({ applied: { ui_meta: true }, ui_meta_revisions: { 'hermes-bots': 5 } })

  const res = await setDashboardProfileGroup({ call }, 'math', '考研')
  expect(res).toEqual({ profile: 'math', group: '考研', desktopRevision: 5 })
  expect(call).toHaveBeenLastCalledWith('profiles.configure', {
    name: 'math',
    ui_meta: {
      'hermes-bots': {
        custom: true,
        color: '#3769ec',
        shape: 'triangle',
        group: '原群聊',
        groups: ['原群聊'],
        sectionId: 'hq-sec-study',
        sectionName: '考研'
      }
    },
    ui_meta_expected_revisions: { 'hermes-bots': 4 }
  })
})
