import { useState } from 'react'
import { Check } from 'lucide-react'
import { create } from 'zustand'
import { HERMES_APPROVAL_MODE_KEY, HERMES_APPROVAL_MODES, type HermesSettingValues } from '@shared/hermesSettings'
import { MenuItem, MenuLabel } from '@/components/ui/Menu'
import { localizeText, t } from '@/lib/i18n'
import { canSendFromAccount } from '@/lib/selectors'
import { useBotStore } from '@/store/botStore'
import { hermesLoginVersion, useHermesLoginVersion } from '@/store/hermesLogin'
import { gatewayError, gatewayRpc } from './hermesGatewayData'
import { loadProfileSettings, peekProfileSettings, primeProfileSettings, recheckProfileSettings, useProfileSettings } from './hermesProfileSettings'

type Props = { botId: string; accountId: string }
type Mode = (typeof HERMES_APPROVAL_MODES)[number][0]
const useApprovalModeSaves = create<Partial<Record<string, Promise<HermesSettingValues>>>>(() => ({}))

export function HermesApprovalModeMenu(props: Props) {
  const version = useHermesLoginVersion(props.accountId)
  return <ProfileApprovalModeMenu key={JSON.stringify([props.accountId, version])} {...props} version={version} />
}

function ProfileApprovalModeMenu({ botId, accountId, version }: Props & { version: number }) {
  const key = HERMES_APPROVAL_MODE_KEY
  const scope = JSON.stringify([accountId, version])
  const pendingSave = useApprovalModeSaves(state => state[scope])
  const saving = pendingSave !== undefined
  // Cached values paint on the first frame; the background read only corrects them.
  const snapshot = useProfileSettings(accountId, version)
  const data = snapshot.data
  const [saveError, setSaveError] = useState('')
  const value = data?.[key]
  const mode = HERMES_APPROVAL_MODES.find(([option]) => option === value)?.[0]
  const reading = data === undefined && !snapshot.error

  const save = async (next: Mode) => {
    if (!mode || !data || next === mode || saving || useApprovalModeSaves.getState()[scope] ||
        hermesLoginVersion(accountId) !== version) return
    const state = useBotStore.getState()
    const bot = state.bots.find(entry => entry.id === state.selectedBotId)
    const account = state.accounts[accountId]
    if (bot?.id !== botId || bot.activeAccountId !== accountId || account?.pending || !canSendFromAccount(account)) return
    setSaveError('')
    const cached = () => peekProfileSettings(accountId, version)
    if (cached().data !== data) return
    // A confirmation from Settings can replace this optimistic value while the menu saves.
    const optimistic = { ...data, [key]: next }
    primeProfileSettings(accountId, version, optimistic)
    const pending = gatewayRpc<HermesSettingValues>({
      accountId, op: 'saveProfileSettings', before: { [key]: mode }, changes: { [key]: next }
    })
    useApprovalModeSaves.setState({ [scope]: pending })
    try {
      const saved = await pending
      const current = cached().data
      if (saved && typeof saved === 'object') {
        if (current === optimistic) primeProfileSettings(accountId, version, saved)
        else if (current && current[key] !== saved[key]) void recheckProfileSettings(accountId, version)
      }
    } catch (err) {
      if (cached().data === optimistic) {
        primeProfileSettings(accountId, version, data)
        void recheckProfileSettings(accountId, version)
      }
      if (hermesLoginVersion(accountId) === version) setSaveError(gatewayError(err))
    } finally {
      useApprovalModeSaves.setState(state => {
        const remaining = { ...state }
        delete remaining[scope]
        return remaining
      }, true)
    }
  }

  const error = !data ? (snapshot.error ?? '') : ''

  return (
    <div role="group" aria-label={t('危险命令审批模式')}>
      <MenuLabel>{t('审批模式')} · {saving ? t('正在保存') : reading ? t('等待确认') : t('当前 Profile')}</MenuLabel>
      {saveError && <MenuLabel role="alert" className="text-status-error">{localizeText(saveError)}</MenuLabel>}
      {error && <MenuLabel role="alert" className="text-status-error">{localizeText(error)}</MenuLabel>}
      {error && <MenuItem onSelect={event => {
        event.preventDefault()
        void loadProfileSettings(accountId, version).catch(() => undefined)
      }}>{t('重试读取审批模式')}</MenuItem>}
      {!reading && !error && !mode && <MenuLabel>{t('此网关未提供可切换的审批模式')}</MenuLabel>}
      {HERMES_APPROVAL_MODES.map(([option, label]) => (
        <MenuItem key={option} role="menuitemradio" aria-checked={mode === option} disabled={!mode || saving}
          onSelect={event => { event.preventDefault(); void save(option) }}>
          <Check aria-hidden className={mode === option ? undefined : 'invisible'} />{t(label)}
        </MenuItem>
      ))}
    </div>
  )
}
