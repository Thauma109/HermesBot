import { beforeEach, expect, it } from 'vitest'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import {
  CRON_READ_CACHE_TTL_MS,
  clearCronReadCache,
  cronReadCacheKey,
  readCronRows,
  saveCronRows
} from './cronReadCache'

beforeEach(() => clearCronReadCache())

it('serves a cached list until the ttl expires', () => {
  saveCronRows('account-a', 'listJobs', undefined, [{ id: 'job-1' }], 1_000)
  expect(readCronRows('account-a', 'listJobs', undefined, 1_500)).toEqual([{ id: 'job-1' }])
  expect(readCronRows('account-a', 'listJobs', undefined, 1_000 + CRON_READ_CACHE_TTL_MS - 1)).toEqual([{ id: 'job-1' }])
  expect(readCronRows('account-a', 'listJobs', undefined, 1_000 + CRON_READ_CACHE_TTL_MS)).toBeUndefined()
})

it('keeps accounts, operations and job ids apart', () => {
  saveCronRows('account-a', 'listJobs', undefined, ['a-jobs'], 1_000)
  saveCronRows('account-b', 'listJobs', undefined, ['b-jobs'], 1_000)
  saveCronRows('account-a', 'listJobTargets', undefined, ['local'], 1_000)
  saveCronRows('account-a', 'listJobRuns', 'job-1', ['run-1'], 1_000)
  saveCronRows('account-a', 'listJobRuns', 'job-2', ['run-2'], 1_000)
  expect(readCronRows('account-a', 'listJobs', undefined, 1_100)).toEqual(['a-jobs'])
  expect(readCronRows('account-b', 'listJobs', undefined, 1_100)).toEqual(['b-jobs'])
  expect(readCronRows('account-a', 'listJobTargets', undefined, 1_100)).toEqual(['local'])
  expect(readCronRows('account-a', 'listJobRuns', 'job-1', 1_100)).toEqual(['run-1'])
  expect(readCronRows('account-a', 'listJobRuns', 'job-2', 1_100)).toEqual(['run-2'])
  expect(readCronRows('account-a', 'listJobRuns', 'job-3', 1_100)).toBeUndefined()
  expect(cronReadCacheKey('account-a', 'listJobRuns', 'job-1')).not.toBe(cronReadCacheKey('account-a', 'listJobRuns', 'job-2'))
})

it('replaces the previous list and clears one account without touching another', () => {
  saveCronRows('account-a', 'listJobs', undefined, ['old'], 1_000)
  saveCronRows('account-a', 'listJobs', undefined, ['new'], 2_000)
  expect(readCronRows('account-a', 'listJobs', undefined, 2_100)).toEqual(['new'])
  saveCronRows('account-b', 'listJobs', undefined, ['other'], 2_000)
  clearCronReadCache('account-a')
  expect(readCronRows('account-a', 'listJobs', undefined, 2_100)).toBeUndefined()
  expect(readCronRows('account-b', 'listJobs', undefined, 2_100)).toEqual(['other'])
})

it('evicts the oldest list once the cache limit is reached', () => {
  for (let index = 0; index < 17; index++) saveCronRows('account', 'listJobRuns', `job-${index}`, [index], 1_000)
  expect(readCronRows('account', 'listJobRuns', 'job-0', 1_100)).toBeUndefined()
  expect(readCronRows('account', 'listJobRuns', 'job-1', 1_100)).toEqual([1])
  expect(readCronRows('account', 'listJobRuns', 'job-16', 1_100)).toEqual([16])
})

it('drops lists for the account whose login changed, keeping the other accounts', () => {
  saveCronRows('relogin-a', 'listJobs', undefined, ['gateway-a'], 1_000)
  saveCronRows('relogin-b', 'listJobs', undefined, ['gateway-b'], 1_000)
  invalidateHermesLogin(['relogin-a'])
  expect(readCronRows('relogin-a', 'listJobs', undefined, 1_100)).toBeUndefined()
  expect(readCronRows('relogin-b', 'listJobs', undefined, 1_100)).toEqual(['gateway-b'])
})
