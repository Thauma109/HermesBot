import { expect, it } from 'vitest'
import { cloudAvatarColor, legacyHermesShape } from './matchHermesCharacter'

const face = { profile: 'fixture', group: 'gateway', title: 'Fixture', shape: 'circle', color: 'hsl(120 68% 58%)', animated: true }

it('preserves the previous silhouette once when loading an older desktop profile', () => {
  expect(legacyHermesShape(face)).toBe('blob')
  expect(legacyHermesShape({ ...face, head: { form: 'triangle', color: 'plum' } })).toBe('wedge')
})

it('matches cloud color independently of the remote shape', () => {
  expect(cloudAvatarColor(face)).toBe('green')
  expect(cloudAvatarColor({ ...face, shape: 'drop' })).toBe('green')
  expect(cloudAvatarColor({ ...face, head: { form: 'triangle', color: 'plum', fill: '#8a3f96' } })).toBe('violet')
})
