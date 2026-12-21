import { beforeEach, expect, it } from 'vitest'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import {
  GATEWAY_SETTINGS_CACHE_TTL_MS,
  clearGatewaySettingsCache,
  readGatewaySettingsCache,
  saveGatewaySettingsCache
} from './gatewaySettingsCache'

beforeEach(() => clearGatewaySettingsCache())

it('serves a cached payload until the ttl expires', () => {
  saveGatewaySettingsCache('account-a', 'models', { options: [{ id: 'model-a' }] }, 1_000)
  expect(readGatewaySettingsCache('account-a', 'models', 1_500)).toEqual({
    value: { options: [{ id: 'model-a' }] },
    ageMs: 500
  })
  expect(readGatewaySettingsCache('account-a', 'models', 1_000 + GATEWAY_SETTINGS_CACHE_TTL_MS)).toMatchObject({ ageMs: GATEWAY_SETTINGS_CACHE_TTL_MS })
  expect(readGatewaySettingsCache('account-a', 'models', 1_001 + GATEWAY_SETTINGS_CACHE_TTL_MS)).toBeUndefined()
})

it('keeps accounts and operations apart', () => {
  saveGatewaySettingsCache('account-a', 'skills', ['a-skill'], 1_000)
  saveGatewaySettingsCache('account-b', 'skills', ['b-skill'], 1_000)
  saveGatewaySettingsCache('account-a', 'toolsets', ['a-toolset'], 1_000)
  expect(readGatewaySettingsCache('account-a', 'skills', 1_100)?.value).toEqual(['a-skill'])
  expect(readGatewaySettingsCache('account-b', 'skills', 1_100)?.value).toEqual(['b-skill'])
  expect(readGatewaySettingsCache('account-a', 'toolsets', 1_100)?.value).toEqual(['a-toolset'])
  expect(readGatewaySettingsCache('account-a', 'mcpServers', 1_100)).toBeUndefined()
})

it('replaces the previous payload and clears one account without touching another', () => {
  saveGatewaySettingsCache('account-a', 'skills', ['old'], 1_000)
  saveGatewaySettingsCache('account-a', 'skills', ['new'], 2_000)
  expect(readGatewaySettingsCache('account-a', 'skills', 2_100)).toMatchObject({ value: ['new'], ageMs: 100 })
  saveGatewaySettingsCache('account-b', 'skills', ['other'], 2_000)
  clearGatewaySettingsCache('account-a')
  expect(readGatewaySettingsCache('account-a', 'skills', 2_100)).toBeUndefined()
  expect(readGatewaySettingsCache('account-b', 'skills', 2_100)?.value).toEqual(['other'])
})

it('evicts the oldest payload once the cache limit is reached', () => {
  for (let index = 0; index < 33; index++) saveGatewaySettingsCache('account', `op-${index}`, [index], 1_000)
  expect(readGatewaySettingsCache('account', 'op-0', 1_100)).toBeUndefined()
  expect(readGatewaySettingsCache('account', 'op-1', 1_100)?.value).toEqual([1])
  expect(readGatewaySettingsCache('account', 'op-32', 1_100)?.value).toEqual([32])
})

it('drops payloads for the account whose login changed, keeping the other accounts', () => {
  saveGatewaySettingsCache('relogin-a', 'models', ['gateway-a'], 1_000)
  saveGatewaySettingsCache('relogin-b', 'models', ['gateway-b'], 1_000)
  invalidateHermesLogin(['relogin-a'])
  expect(readGatewaySettingsCache('relogin-a', 'models', 1_100)).toBeUndefined()
  expect(readGatewaySettingsCache('relogin-b', 'models', 1_100)?.value).toEqual(['gateway-b'])
})
