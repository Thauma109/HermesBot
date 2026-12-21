import { expect, it, vi } from 'vitest'
import { readDashboardProfiles } from './hermesProfiles'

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
