import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { HermesProviderQuota } from '@shared/ipc'
import { HermesQuotaBadge } from './HermesQuotaBadge'

beforeEach(() => vi.stubGlobal('React', React))
afterEach(() => vi.unstubAllGlobals())

function badge(props: Partial<React.ComponentProps<typeof HermesQuotaBadge>>) {
  return renderToStaticMarkup(React.createElement(HermesQuotaBadge, {
    failed: false, describeReset: value => value, ...props
  }))
}

function quota(provider: string, windows: HermesProviderQuota['windows'] = []): HermesProviderQuota {
  return { supported: true, provider, windows, notes: [] }
}

it('renders horizontal meters for partial, empty, and full readings, without a meter for missing data', () => {
  const weekly = { label: 'Weekly', remainingPercent: 0, reset: '明天重置' }
  const partial = badge({ quota: quota('openai-codex', [weekly, { label: 'Session', remainingPercent: 72.5 }]) })
  expect(partial).toContain('aria-label="短周期剩余额度 72.5%"')
  expect(partial).toContain('style="width:72.5%"')
  expect(partial).toContain('role="region"')
  expect(partial).toContain('aria-expanded="false"')
  expect(partial).toContain('剩余 0%')
  expect(partial).toContain('明天重置')

  const empty = badge({ quota: quota('openai-codex', [weekly]) })
  expect(empty).toContain('aria-label="每周剩余额度 0%"')
  expect(empty).toContain('style="width:0%"')
  expect(badge({ quota: quota('openai-codex', [{ label: 'Session', remainingPercent: 100 }]) })).toContain('style="width:100%"')

  const loading = badge({ loading: true })
  expect(loading).toContain('aria-busy="true"')
  expect(loading).not.toContain('style="width:')
  const failed = badge({ failed: true })
  expect(failed).toContain('aria-label="暂时无法读取订阅额度"')
  expect(failed).not.toContain('style="width:')
  expect(badge({})).toContain('网关未返回供应商额度。')
})

it('puts the current supplier first and includes all other suppliers, including those without a reading', () => {
  const markup = badge({
    quota: { ...quota('openai-codex', [{ label: 'Session', remainingPercent: 72 }]), plan: 'Plus' },
    otherQuotas: [
      quota('anthropic', [{ label: 'Weekly', remainingPercent: 46 }]),
      { ...quota('gemini'), supported: false },
      quota('OPENAI-CODEX', [{ label: 'Session', remainingPercent: 99 }])
    ]
  })
  expect([...markup.matchAll(/<h4[^>]*>(.*?)<\/h4>/g)].map(([, title]) => title))
    .toEqual(['GPT / Codex', 'anthropic', 'gemini'])
  expect(markup).toContain('当前会话')
  expect(markup).toContain('Plus')
  expect(markup).toContain('剩余 46%')
  expect(markup).toContain('当前网关未提供可查询的额度。')
  expect(markup).not.toContain('剩余 99%')
})

it('offers other suppliers without attributing their readings to the current session', () => {
  const otherQuotas = [quota('anthropic', [{ label: 'Weekly', remainingPercent: 46 }])]
  const markup = badge({ otherQuotas })
  expect(markup).toContain('aria-label="查看供应商额度"')
  expect(markup).toContain('剩余 46%')
  expect(markup).not.toContain('style="width:')
  expect(markup).not.toContain('当前会话')

  const cached = badge({
    quota: quota('openai-codex', [{ label: 'Session', remainingPercent: 72 }]),
    current: false,
    providersFailed: true,
    otherQuotas
  })
  expect(cached).toContain('style="width:72%"')
  expect(cached).toContain('上次读数')
  expect(cached).toContain('供应商列表刷新失败，显示上次列表。')
  expect(cached).not.toContain('当前会话')
})

it('keeps the fixed-size quota entry when the provider or directory has no readings', () => {
  for (const props of [{}, { quota: quota('google-ai-ultra') }]) {
    const markup = badge(props)
    expect(markup).toContain('data-hermes-quota-badge')
    expect(markup).toContain('h-9 w-11')
    expect(markup).toContain('aria-label="查看供应商额度"')
    expect(markup).toContain('lucide-chart-no-axes-column')
    expect(markup).not.toContain('style="width:')
  }
})

it('keeps manual refresh available with no readings and preserves cached numbers during a refresh', () => {
  const onRefresh = vi.fn()
  const getRefresh = (markup: string) => markup.match(/<button\b[^>]*data-hermes-quota-refresh[^>]*>/)?.[0]
  expect(getRefresh(badge({}))).toBeUndefined()
  const ready = getRefresh(badge({ onRefresh }))
  expect(ready).toContain('aria-label="刷新额度"')
  expect(ready).not.toMatch(/\s(?:aria-)?disabled=/)

  const refreshing = badge({ quota: quota('openai-codex', [{ label: 'Session', remainingPercent: 72 }]), loading: true, onRefresh })
  expect(refreshing).toContain('style="width:72%"')
  expect(refreshing).toContain('正在刷新额度…')
  expect(getRefresh(refreshing)).toContain('aria-disabled="true"')
  expect(getRefresh(badge({ onRefresh, refreshDisabled: true }))).toContain(' disabled=""')
})
