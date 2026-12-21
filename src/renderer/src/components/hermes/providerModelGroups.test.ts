import { expect, it } from 'vitest'
import { modelKey, providerModelGroups } from './providerModelGroups'

it('keeps the gateway provider order and makes otherwise identical model IDs distinct', () => {
  const a = { id: 'model', provider: 'one', root: 'Provider One' }
  const b = { id: 'model', provider: 'two', root: 'Provider Two' }
  const groups = providerModelGroups([a, b, { ...a, id: 'another-model' }])
  expect(groups.map(group => group.label)).toEqual(['Provider One', 'Provider Two'])
  expect(groups[0]?.options.map(option => option.label)).toEqual(['model', 'another-model'])
  expect(groups[0]?.options[0]?.value).toBe(modelKey(a))
  expect(groups[1]?.options[0]?.value).toBe(modelKey(b))
  expect(modelKey(a)).not.toBe(modelKey(b))
})

it('disambiguates names as rendered without changing IDs, keys or unique configured names', () => {
  const models = [
    { id: 'beta', provider: 'north', root: 'Open  AI' },
    { id: 'beta', provider: 'south', root: 'Open AI' },
    { id: 'beta', provider: 'west', root: 'Open AI · north' },
    { id: 'alpha', provider: 'south', root: 'Open AI' }
  ]
  const groups = providerModelGroups(models)
  expect(groups.map(group => group.id)).toEqual(['north', 'south', 'west'])
  expect(groups.map(group => group.label)).toEqual(['Open AI · north #2', 'Open AI · south', 'Open AI · north'])
  expect(groups[1].options).toEqual([models[1], models[3]].map(model => ({
    label: model.id, value: modelKey(model), selectedLabel: model.id + ' · Open AI · south'
  })))
})

it('preserves the unscoped server label when a provider uses it too', () => {
  const api = { id: 'beta' }
  const scoped = { id: 'beta', provider: 'north', root: 'Hermes API Server' }
  const groups = providerModelGroups([scoped, api], 'Hermes API Server')
  expect(groups.map(group => group.label)).toEqual(['Hermes API Server · north', 'Hermes API Server'])
  expect(groups[1].options[0].value).toBe(modelKey(api))
})
