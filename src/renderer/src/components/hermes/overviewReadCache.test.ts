import { beforeEach, expect, it } from 'vitest'
import type { HermesAuthStatus, HermesModelOption } from '@shared/ipc'
import { invalidateHermesLogin } from '@/store/hermesLogin'
import {
  OVERVIEW_FRESH_MS,
  catalogErrorFor,
  clearOverviewSnapshots,
  readOverviewSnapshot,
  writeOverviewSnapshot
} from './overviewReadCache'
import { contextReadHint } from './HermesContextOverview'

const status: HermesAuthStatus = { accountId: 'acc', signedIn: true, authMode: 'dashboard' }
const models: HermesModelOption[] = [{ id: 'model-a' }, { id: 'model-b' }]
const catalog = { profileModel: 'model-a', options: models }

beforeEach(() => { clearOverviewSnapshots() })

it('reuses a complete read inside the freshness window and drops it after the window', () => {
  writeOverviewSnapshot('acc', { status, models, catalog }, 1_000)

  expect(readOverviewSnapshot('acc', 1_000)).toMatchObject({ status, models, catalog })
  expect(readOverviewSnapshot('acc', 1_000 + OVERVIEW_FRESH_MS - 1)).toBeDefined()
  expect(readOverviewSnapshot('acc', 1_000 + OVERVIEW_FRESH_MS)).toBeUndefined()
  expect(readOverviewSnapshot('other-acc', 1_000)).toBeUndefined()
})

it('forgets a snapshot when the account logs in again', () => {
  writeOverviewSnapshot('acc', { status, models })
  expect(readOverviewSnapshot('acc')).toBeDefined()

  invalidateHermesLogin(['acc'])

  expect(readOverviewSnapshot('acc')).toBeUndefined()
})

it('clears every account on demand', () => {
  writeOverviewSnapshot('acc', { status, models })
  writeOverviewSnapshot('acc-2', { status, models })
  clearOverviewSnapshots()

  expect(readOverviewSnapshot('acc')).toBeUndefined()
  expect(readOverviewSnapshot('acc-2')).toBeUndefined()
})

it('only reports a missing catalog for dashboard logins', () => {
  expect(catalogErrorFor(status, undefined)).toBe('暂时无法读取此 Bot 的模型目录')
  expect(catalogErrorFor(status, catalog)).toBeUndefined()
  expect(catalogErrorFor({ accountId: 'acc', signedIn: true, authMode: 'api-key' }, undefined)).toBeUndefined()
  expect(catalogErrorFor(null, undefined)).toBeUndefined()
})

it('tells a pending read apart from a gateway that has no reading', () => {
  expect(contextReadHint('reading', true)).toBe('正在读取上下文…')
  expect(contextReadHint('ready', true)).toBe('网关暂未提供上下文读数')
  expect(contextReadHint('error', true)).toBe('上下文读取失败，点击重试')
  expect(contextReadHint('error', false)).toBe('连接 Hermes 后可读取上下文')
})
