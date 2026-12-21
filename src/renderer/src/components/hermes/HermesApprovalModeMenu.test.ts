import * as React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, expect, it, vi } from 'vitest'
import type { HermesRpcRequest, HermesRpcResponse } from '@shared/ipc'
import { hermesLoginVersion, invalidateHermesLogin } from '@/store/hermesLogin'
import { HermesApprovalModeMenu } from './HermesApprovalModeMenu'
import { loadProfileSettings, peekProfileSettings, primeProfileSettings } from './hermesProfileSettings'

const menu = vi.hoisted(() => ({ selectYolo: undefined as undefined | (() => void) }))
vi.mock('@/components/ui/Menu', async () => {
  const react = await import('react')
  return {
    MenuLabel: () => null,
    MenuItem: ({ children, onSelect, disabled }: {
      children: React.ReactNode; onSelect: (event: Event) => void; disabled?: boolean
    }) => {
      if (!disabled && react.Children.toArray(children).includes('YOLO')) {
        menu.selectYolo = () => onSelect(new Event('select', { cancelable: true }))
      }
      return null
    }
  }
})
vi.mock('@/store/botStore', () => ({
  useBotStore: { getState: () => ({
    selectedBotId: 'bot', bots: [{ id: 'bot', activeAccountId: 'account' }], accounts: { account: { status: 'online' } }
  }) }
}))
vi.mock('@/store/hermesLogin', async original => {
  const login = await original<typeof import('@/store/hermesLogin')>()
  return { ...login, useHermesLoginVersion: login.hermesLoginVersion }
})

const accountId = 'account'
const mode = (value: 'manual' | 'smart' | 'off') => ({ 'approvals.mode': value })
const ok = (value: ReturnType<typeof mode>): HermesRpcResponse => ({ ok: true, data: value })
const conflict = { ok: false, status: 409, message: '审批模式已更改' } as const satisfies HermesRpcResponse
const settled = () => new Promise<void>(resolve => setTimeout(resolve, 0))

function fixture() {
  const requests: Array<{ request: HermesRpcRequest; reply: (result: HermesRpcResponse) => void }> = []
  const rpc = (request: HermesRpcRequest) => new Promise<HermesRpcResponse>(reply => { requests.push({ request, reply }) })
  vi.stubGlobal('React', React)
  vi.stubGlobal('window', { electron: { hermes: { rpc } } })
  const version = hermesLoginVersion(accountId)
  const confirm = (value: ReturnType<typeof mode>) => primeProfileSettings(accountId, version, value)
  confirm(mode('manual'))
  renderToStaticMarkup(React.createElement(HermesApprovalModeMenu, { accountId, botId: 'bot' }))
  return { requests, version, confirm, current: () => peekProfileSettings(accountId, version).data }
}

afterEach(() => {
  invalidateHermesLogin(['*'])
  menu.selectYolo = undefined
  vi.unstubAllGlobals()
})

it.each([conflict, ok(mode('off'))])('keeps a Settings confirmation after a late menu reply %#', async reply => {
  const { requests, confirm, current } = fixture()
  expect(menu.selectYolo).toBeDefined()
  menu.selectYolo!()
  expect(current()).toEqual(mode('off'))
  expect(requests[0]?.request).toMatchObject({ op: 'saveProfileSettings', before: mode('manual'), changes: mode('off') })
  const confirmed = mode('smart')
  confirm(confirmed)

  requests[0]!.reply(reply)
  await settled()

  expect(current()).toBe(confirmed)
  if (reply.ok) {
    expect(requests.map(({ request }) => request.op)).toEqual(['saveProfileSettings', 'profileSettings'])
    requests[1]!.reply(ok(mode('smart')))
    await settled()
    expect(current()).toEqual(confirmed)
  } else expect(requests).toHaveLength(1)
})

it('shows the saved approval mode after an older Settings confirmation for unrelated fields', async () => {
  const { requests, confirm, current } = fixture()
  menu.selectYolo!()
  confirm(mode('manual'))
  requests[0]!.reply(ok(mode('off')))
  await settled()
  expect(current()).toEqual(mode('manual'))
  expect(requests[1]?.request.op).toBe('profileSettings')
  requests[1]!.reply(ok(mode('off')))
  await settled()
  expect(current()).toEqual(mode('off'))
})

it('rechecks after a conflict using a fresh read and keeps a later Settings confirmation', async () => {
  const { requests, version, confirm, current } = fixture()
  const background = loadProfileSettings(accountId, version)
  menu.selectYolo!()
  expect(requests.map(({ request }) => request.op)).toEqual(['profileSettings', 'saveProfileSettings'])
  requests[1]!.reply(conflict)
  await settled()
  expect(current()).toEqual(mode('manual'))
  expect(requests).toHaveLength(2)

  requests[0]!.reply(ok(mode('manual')))
  await background
  await settled()
  expect(requests.map(({ request }) => request.op)).toEqual(['profileSettings', 'saveProfileSettings', 'profileSettings'])

  const confirmed = mode('smart')
  confirm(confirmed)
  requests[2]!.reply(ok(mode('manual')))
  await settled()
  expect(current()).toBe(confirmed)
  expect(requests).toHaveLength(3)
})
