import { afterEach, expect, it } from 'vitest'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import {
  USAGE_CACHE_MAX_ENTRIES,
  USAGE_CACHE_TTL_MS,
  clearUsageCache,
  readUsageCache,
  saveUsageCache,
  usageCacheKey,
  type UsageSnapshot
} from './usageReadCache'

const snapshot = (inputTokens: number): UsageSnapshot => ({
  totals: { inputTokens, outputTokens: 0, cacheReadTokens: 0, reasoningTokens: 0, costUsd: null,
    apiCalls: 0, toolCalls: 0, sessions: 0 },
  models: []
})

afterEach(clearUsageCache)

it('keys periods and scopes apart', () => {
  saveUsageCache(usageCacheKey('["a","b"]', 7), snapshot(7))
  saveUsageCache(usageCacheKey('["a","b"]', 30), snapshot(30))
  saveUsageCache(usageCacheKey('["a"]', 7), snapshot(70))
  expect(readUsageCache(usageCacheKey('["a","b"]', 7))?.totals.inputTokens).toBe(7)
  expect(readUsageCache(usageCacheKey('["a","b"]', 30))?.totals.inputTokens).toBe(30)
  expect(readUsageCache(usageCacheKey('["a"]', 7))?.totals.inputTokens).toBe(70)
})

it('serves a snapshot inside the TTL and drops it after', () => {
  let now = 1_000
  saveUsageCache('30|gateway', snapshot(42), now)
  expect(readUsageCache('30|gateway', now + USAGE_CACHE_TTL_MS - 1)?.totals.inputTokens).toBe(42)
  expect(readUsageCache('30|gateway', now + USAGE_CACHE_TTL_MS)).toBeUndefined()
  // Expired entries are gone, not just hidden: a later read at an older clock cannot resurrect them.
  expect(readUsageCache('30|gateway', now + 1)).toBeUndefined()
})

it('keeps the most recently used periods and evicts the oldest beyond the cap', () => {
  for (let days = 1; days <= USAGE_CACHE_MAX_ENTRIES; days++) saveUsageCache(`k${days}`, snapshot(days), days)
  // Touch k1 so k2 becomes the oldest.
  expect(readUsageCache('k1', USAGE_CACHE_MAX_ENTRIES)?.totals.inputTokens).toBe(1)
  saveUsageCache('fresh', snapshot(99), USAGE_CACHE_MAX_ENTRIES)
  expect(readUsageCache('k1', USAGE_CACHE_MAX_ENTRIES)?.totals.inputTokens).toBe(1)
  expect(readUsageCache('k2', USAGE_CACHE_MAX_ENTRIES)).toBeUndefined()
  expect(readUsageCache('fresh', USAGE_CACHE_MAX_ENTRIES)?.totals.inputTokens).toBe(99)
})

it('overwrites the same period instead of stacking entries', () => {
  saveUsageCache('30|gateway', snapshot(1), 0)
  saveUsageCache('30|gateway', snapshot(2), 10)
  expect(readUsageCache('30|gateway', 10)?.totals.inputTokens).toBe(2)
})

it('drops readings from before a gateway login changed', () => {
  saveUsageCache('30|["gw-old"]', snapshot(7), 0)
  expect(readUsageCache('30|["gw-old"]', 10)?.totals.inputTokens).toBe(7)
  invalidateHermesLogin(['gw-old'])
  expect(readUsageCache('30|["gw-old"]', 10)).toBeUndefined()
})
