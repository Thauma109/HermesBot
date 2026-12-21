import { useEffect, useState } from 'react'
import type { HermesChannelToggleResult, HermesGatewayChannel } from '@shared/hermesSettings'
import { t } from '@/lib/i18n'
import { hermesLoginVersion, onHermesLoginChange } from '@/store/hermesLogin'
import { gatewayError, gatewayRpc, useSafeHermesLoginVersion } from './hermesGatewayData'

type Snapshot = {
  accountId: string
  version: number
  data?: HermesGatewayChannel[]
  loading: boolean
  error?: string
  saving: ReadonlyMap<string, boolean>
  notices: ReadonlyMap<string, string>
}
type ChannelList = {
  snapshot: Snapshot
  listeners: Set<(snapshot: Snapshot) => void>
  refreshAfterSave: boolean
}

// A channel write belongs to the login, not the settings tab. Retain its list
// only while mounted or saving. Reopening during a write joins the same request.
const lists = new Map<string, ChannelList>()
onHermesLoginChange(changed => {
  for (const id of lists.keys()) if (changed(id)) lists.delete(id)
})

function release(list: ChannelList) {
  const { accountId, saving } = list.snapshot
  if (!saving.size && !list.listeners.size && lists.get(accountId) === list) lists.delete(accountId)
}

function publish(list: ChannelList, patch: Partial<Snapshot>) {
  list.snapshot = { ...list.snapshot, ...patch }
  for (const listener of list.listeners) listener(list.snapshot)
}

function current(list: ChannelList) {
  const { accountId, version } = list.snapshot
  return lists.get(accountId) === list && hermesLoginVersion(accountId) === version
}

async function refresh(list: ChannelList) {
  if (!current(list)) return
  if (list.snapshot.saving.size) {
    // A configuration or QR change can request a refresh while another row saves.
    list.refreshAfterSave = true
    return
  }
  publish(list, { loading: true })
  const request = list.snapshot
  try {
    const data = await gatewayRpc<HermesGatewayChannel[]>({ accountId: request.accountId, op: 'listMessagingChannels' })
    if (current(list) && list.snapshot === request) {
      publish(list, { data, loading: false, error: undefined, notices: new Map() })
    }
  } catch (error) {
    // A failed verification cannot undo a successful write or clear its retry guidance.
    if (current(list) && list.snapshot === request) publish(list, { loading: false, error: gatewayError(error) })
  }
}

async function toggle(list: ChannelList, channel: HermesGatewayChannel) {
  const { accountId, data, saving, notices, loading } = list.snapshot
  const { id } = channel
  if (!current(list) || loading || saving.has(id) || !data?.includes(channel)) return
  const enabled = !channel.enabled
  const remaining = new Map(notices)
  remaining.delete(id)
  publish(list, { saving: new Map(saving).set(id, enabled), notices: remaining })
  let confirmed: HermesGatewayChannel | undefined
  let notice: string | undefined
  try {
    const result = await gatewayRpc<HermesChannelToggleResult | undefined>({
      accountId, op: 'setMessagingChannel', channel: id, enabled
    })
    if (!current(list)) return
    if (result?.id === id && typeof result.enabled === 'boolean' &&
        typeof result.canEdit === 'boolean' && typeof result.configured === 'boolean') {
      confirmed = result
      if (result.verificationPending) notice = t('已保存，暂时无法核对，请刷新')
    } else {
      // Older IPC replies can acknowledge a write without a channel row.
      const rows = await gatewayRpc<HermesGatewayChannel[]>({ accountId, op: 'listMessagingChannels' }).catch(() => [])
      confirmed = rows.find(row => row.id === id && typeof row.enabled === 'boolean')
      if (!confirmed) notice = t('无法确认渠道状态，请刷新核对')
    }
    if (confirmed && confirmed.enabled !== enabled) notice = t('渠道状态与所选状态不同，已显示网关返回的值')
  } catch (error) {
    notice = gatewayError(error)
  }

  if (!current(list)) return
  const pending = new Map(list.snapshot.saving)
  pending.delete(id)
  const messages = new Map(list.snapshot.notices)
  if (notice) messages.set(id, notice)
  publish(list, {
    data: list.snapshot.data?.map(row => row.id === id && confirmed ? confirmed : row),
    saving: pending, notices: messages
  })
  release(list)
  if (!pending.size && list.refreshAfterSave) {
    list.refreshAfterSave = false
    void refresh(list)
  }
}

export function useMessagingChannels(accountId: string) {
  const version = useSafeHermesLoginVersion(accountId)
  const [snapshot, setSnapshot] = useState<Snapshot>()
  useEffect(() => {
    if (hermesLoginVersion(accountId) !== version) return
    const list: ChannelList = lists.get(accountId) ?? {
      snapshot: { accountId, version, saving: new Map(), notices: new Map(), loading: false },
      listeners: new Set(), refreshAfterSave: false
    }
    lists.set(accountId, list)
    list.listeners.add(setSnapshot)
    if (list.snapshot.loading || list.snapshot.data) setSnapshot(list.snapshot)
    else void refresh(list)
    return () => {
      list.listeners.delete(setSnapshot)
      release(list)
    }
  }, [accountId, version])

  const list = lists.get(accountId)
  const shown = snapshot?.accountId === accountId && snapshot.version === version ? snapshot : undefined
  return {
    data: shown?.data, loading: !shown || shown.loading, error: shown?.error,
    saving: shown?.saving, notices: shown?.notices,
    refresh: () => { if (list) void refresh(list) },
    toggle: (channel: HermesGatewayChannel) => { if (list) void toggle(list, channel) }
  }
}
