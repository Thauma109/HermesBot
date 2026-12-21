import { HERMES_COMPRESSION_TIMEOUT_MS } from '@shared/ipc'
import { beforeEach, expect, it } from 'vitest'
import { invalidateHermesLogin } from './hermesLogin'
import { isHermesSessionCompressing, useHermesSessionActivity } from './hermesSessionActivity'

const store = useHermesSessionActivity.getState
const target = '["account","session"]'
const other = '["account","other-session"]'
const compressing = (key = target) => isHermesSessionCompressing(store(), key)

beforeEach(() => useHermesSessionActivity.setState({
  manualCompressions: {}, pendingCompressions: {}, gatewayTurns: {}
}))

it('recovers only the matching running compression after restart and forgets it on idle', () => {
  expect(store().beginCompression(target)).toBe(true)
  useHermesSessionActivity.setState({ manualCompressions: {} })
  expect(compressing()).toBe(false)
  store().observeGatewayTurn(other, 'working')
  expect(compressing(other)).toBe(false)
  store().observeGatewayTurn(target, 'working')
  expect(compressing()).toBe(true)
  expect(store().beginCompression(target)).toBe(false)

  store().observeGatewayTurn(target, 'idle')
  expect(store().pendingCompressions[target]).toBeUndefined()
  store().observeGatewayTurn(target, 'working')
  expect(compressing()).toBe(false)
})

it('retains a local compression while it is being submitted and clears its record on completion', () => {
  store().beginCompression(target)
  store().observeGatewayTurn(target, 'idle')
  expect(compressing()).toBe(true)
  expect(store().pendingCompressions[target]).toBeDefined()
  store().finishCompression(target)
  expect(compressing()).toBe(false)
  expect(store().pendingCompressions[target]).toBeUndefined()
})

it('does not recover expired records or confuse an approval wait with compression', () => {
  useHermesSessionActivity.setState({ pendingCompressions: {
    [target]: Date.now() - HERMES_COMPRESSION_TIMEOUT_MS,
    [other]: Date.now()
  } })
  store().observeGatewayTurn(target, 'working')
  expect(compressing()).toBe(false)
  store().observeGatewayTurn(other, 'waiting')
  expect(compressing(other)).toBe(false)
  expect(store().pendingCompressions).toEqual({})
})

it('clears automatic compression on stream completion but preserves a separate manual request', () => {
  store().observeCompressionPhase(target, true)
  store().beginCompression(other)
  store().completeGatewayTurn(target)
  store().completeGatewayTurn(other)
  store().observeGatewayTurn(target, 'working')
  expect(compressing()).toBe(false)
  expect(store().pendingCompressions[target]).toBeUndefined()
  expect(compressing(other)).toBe(true)
})

it('clears all account-scoped activity state on login change, clearAccount, and reset', () => {
  const otherAccKey = '["other-acc","s1"]'
  store().recordHistoryRead(target, 0, 100)
  store().recordHistoryRead(otherAccKey, 0, 100)
  store().observeGatewayTurn(target, 'working', 'stop-1')
  store().observeGatewayTurn(target, 'read-failed')
  store().recheckGatewayTurn(target)
  store().beginCompression(target)
  store().beginHistoryLoad(target)
  store().beginForegroundSync(target)
  store().beginDiscovery('bot-1')
  store().markDiscoveredEmpty('bot-1', true)

  invalidateHermesLogin(['account'])
  expect(store().historyReads[target]).toBeUndefined()
  expect(store().gatewayTurns[target]).toBeUndefined()
  expect(store().gatewayStopTargets[target]).toBeUndefined()
  expect(store().gatewayReadFailures[target]).toBeUndefined()
  expect(store().gatewayPendingChecks[target]).toBeUndefined()
  expect(store().manualCompressions[target]).toBeUndefined()
  expect(store().pendingCompressions[target]).toBeUndefined()
  expect(store().loadingHistory[target]).toBeUndefined()
  expect(store().foregroundSyncing[target]).toBeUndefined()
  expect(store().historyReads[otherAccKey]).toBeDefined()

  store().clearAccount('other-acc', ['bot-1'])
  expect(store().historyReads[otherAccKey]).toBeUndefined()
  expect(store().discoveringBots['bot-1']).toBeUndefined()
  expect(store().discoveredEmpty['bot-1']).toBeUndefined()

  store().observeGatewayTurn(otherAccKey, 'working')
  store().beginDiscovery('bot-2')
  store().reset()
  expect(store().gatewayTurns).toEqual({})
  expect(store().discoveringBots).toEqual({})
})
