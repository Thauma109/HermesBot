import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { Select } from '@/components/ui/Select'
import { canSendFromAccount, canUseDashboardLogin } from '@/lib/selectors'
import { getBridge } from '@/lib/bridge'
import { localizeText, t } from '@/lib/i18n'
import { syncHermesProfiles } from '@/services/hermesProfiles'
import { useBotStore } from '@/store/botStore'
import { hermesLoginVersion } from '@/store/hermesLogin'
import type { HermesAuthStatus } from '@shared/ipc'

export function CreateHermesBotDialog({ accountId, onClose }: { accountId?: string; onClose: () => void }) {
  const [gateways, setGateways] = useState<HermesAuthStatus[]>()
  const initialAccount = useRef(accountId)
  const storeAccounts = useBotStore(state => state.accounts)
  const [gatewayId, setGatewayId] = useState('')
  const [loadError, setLoadError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const revision = useRef(0)
  const [name, setName] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [created, setCreated] = useState(false)
  const submitting = useRef(false)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    const bridge = getBridge()?.hermes
    const load = async () => {
      const request = ++revision.current
      setRefreshing(true)
      setLoadError('')
      try {
        const rows = await bridge?.listAccounts() ?? []
        if (request !== revision.current) return
        const groups = new Map<string, HermesAuthStatus>()
        for (const row of rows) {
          if (row.authMode !== 'dashboard') continue
          const group = row.dashboardGroup || row.accountId
          if (!groups.has(group) || row.accountId === initialAccount.current) groups.set(group, row)
        }
        const choices = [...groups.values()]
        setGateways(choices)
        const initial = rows.find(row => row.accountId === initialAccount.current)
        setGatewayId(previous => previous ||
          (initialAccount.current && (!initial || initial.authMode === 'dashboard') ? initialAccount.current :
            choices.find(canUseDashboardLogin)?.accountId || choices[0]?.accountId || ''))
      } catch {
        if (request === revision.current) setLoadError(t('无法读取已连接的网关。'))
      } finally {
        if (request === revision.current) setRefreshing(false)
      }
    }
    const stop = bridge?.onEvent?.(event => {
      if (event.type === 'login' || event.type === 'authExpired') void load()
    })
    void load()
    return () => { revision.current++; stop?.() }
  }, [])

  const target = gateways?.find(row => row.accountId === gatewayId)
  const currentStore = storeAccounts[gatewayId]
  const unavailable = !gateways?.length ? undefined
    : !target ? t('原网关已移除，请重新选择网关。')
    : target.authExpired ? t('当前网关登录已过期，请重新登录后再新建 Bot。')
    : currentStore?.pending ? t('正在确认连接…')
    : !canUseDashboardLogin(target) || (currentStore && !canSendFromAccount(currentStore))
      ? t('当前网关不可用，请重新连接后再新建 Bot。') : undefined

  const blocked = refreshing || Boolean(loadError || unavailable)
  const notice = created ? error : loadError || unavailable || error
  const create = async () => {
    const title = name.trim()
    const bridge = getBridge()?.hermes
    if (!bridge || !title || !target || blocked || submitting.current || created) return
    const targetGatewayId = gatewayId
    const request = revision.current
    const loginVersion = hermesLoginVersion(targetGatewayId)
    const isCurrent = () =>
      mountedRef.current &&
      revision.current === request &&
      hermesLoginVersion(targetGatewayId) === loginVersion
    submitting.current = true
    setBusy(true)
    setError('')
    try {
      // Reject stale form submissions even when the login event is still in transit.
      const latest = (await bridge.listAccounts()).find(row => row.accountId === targetGatewayId)
      if (!mountedRef.current) return
      const live = useBotStore.getState().accounts[targetGatewayId]
      if (!isCurrent() || !latest || !canUseDashboardLogin(latest) ||
          latest.dashboardGroup !== target.dashboardGroup || latest.dashboardUser !== target.dashboardUser ||
          latest.baseUrl !== target.baseUrl || live?.pending || (live && !canSendFromAccount(live))) {
        setError(t('网关连接已变更，请确认登录后重试。'))
        return
      }
      const result = await bridge.rpc({ op: 'createProfileBot', accountId: targetGatewayId, name: title })
      if (!isCurrent()) return
      if (!result.ok) throw new Error(result.message)
      const { profile, group, titleSaved } = result.data as { profile: string; group: string; titleSaved: boolean }
      setCreated(true)
      try {
        await syncHermesProfiles(targetGatewayId)
        if (!isCurrent()) return
        const store = useBotStore.getState()
        const bot = store.bots.find(row => row.hermesFace?.group === group && row.hermesFace.profile === profile)
        if (!bot) throw new Error()
        store.selectBot(bot.id)
      } catch {
        if (isCurrent()) setError(t('Bot 已创建，列表还未同步。可以在设置的「网关」里重新同步。'))
        return
      }
      if (!isCurrent()) return
      if (titleSaved) onClose()
      else setError(t('Bot 已创建，但网关未保存显示名称。'))
    } catch (error) {
      if (isCurrent()) setError(error instanceof Error ? localizeText(error.message) : t('无法新建 Bot。'))
    } finally {
      submitting.current = false
      if (mountedRef.current) setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={open => { if (!open && !submitting.current) onClose() }} title={t('新建 Bot')} className="max-w-[400px]">
      <form className="space-y-4" onSubmit={event => { event.preventDefault(); void create() }}>
        {gateways?.length ? (
          <>
            {(gateways.length > 1 || !target) && (
              <Select aria-label={t('网关')} value={target?.accountId ?? ''} onValueChange={id => { setGatewayId(id); setError('') }} disabled={busy || created}
                options={gateways.map(row => ({
                  value: row.accountId, label: [row.dashboardUser, row.baseUrl || row.handle || 'Hermes'].filter(Boolean).join(' · ')
                }))} />
            )}
            {target && <p className="text-[12px] text-ink-secondary [overflow-wrap:anywhere]">
              {[target.baseUrl || target.handle || 'Hermes', target.dashboardUser].filter(Boolean).join(' · ')}
            </p>}
            <label className="block text-[13px] font-medium">
              {t('Bot 名称')}
              <input autoFocus value={name} onChange={event => setName(event.target.value)} maxLength={40}
                disabled={busy || created} placeholder={t('输入显示名称')}
                className="mt-1.5 h-9 w-full rounded-lg border border-line-strong bg-canvas px-3 text-[14px] font-normal" />
            </label>
            <p className="text-[12px] text-ink-secondary">{t('Bot 会建在现有网关。模型可在「网关配置」里选择。')}</p>
          </>
        ) : !error && !loadError && <p className="text-[13px] text-ink-secondary">{gateways ? t('新建 Bot 需要已有的 Hermes Dashboard 连接。') : t('正在读取网关…')}</p>}
        {notice && <p role="status" className="text-[13px] text-status-error">{localizeText(notice)}</p>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose} disabled={busy}>{created ? t('完成') : t('取消')}</Button>
          {!created && <Button type="submit" variant="primary" disabled={busy || !name.trim() || !target || blocked}>{busy ? t('正在创建…') : t('创建 Bot')}</Button>}
        </div>
      </form>
    </Dialog>
  )
}
