import { Select } from '@/components/ui/Select'
import { t } from '@/lib/i18n'

export type HermesSignInMode = 'api-key' | 'dashboard'
export type HermesLoginFields = { username: string; password: string }
export const blankHermesLogin: HermesLoginFields = { username: '', password: '' }

const fieldClass = 'input-surface h-9 w-full px-3 text-[12.5px]'

export function HermesSignInMethod({ mode, disabled, onChange }: {
  mode: HermesSignInMode
  disabled?: boolean
  onChange: (mode: HermesSignInMode) => void
}) {
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[12px] font-medium text-ink-secondary">{t('连接方式')}</span>
      <Select aria-label={t('连接方式')} value={mode} disabled={disabled} onValueChange={onChange}
        options={[{ value: 'dashboard', label: t('网页登录（Hermes Dashboard）') },
          { value: 'api-key', label: t('API Key（Hermes API Server）') }]} />
    </div>
  )
}

export function HermesDashboardLoginFields({ value, disabled, onChange }: {
  value: HermesLoginFields
  disabled?: boolean
  onChange: (value: HermesLoginFields) => void
}) {
  return (
    <fieldset className="flex flex-col gap-2" disabled={disabled}>
      <label className="flex flex-col gap-1">
        <span className="text-[12px] font-medium text-ink-secondary">{t('Hermes 用户名')}</span>
        <input className={fieldClass} value={value.username} autoComplete="username" spellCheck={false}
          maxLength={1024} required onChange={e => onChange({ ...value, username: e.target.value })} />
      </label>
      <label className="flex flex-col gap-1">
        <span className="text-[12px] font-medium text-ink-secondary">{t('Hermes 密码')}</span>
        <input className={fieldClass} type="password" value={value.password} autoComplete="current-password"
          maxLength={4096} required onChange={e => onChange({ ...value, password: e.target.value })} />
      </label>
      <p className="text-[11.5px] text-ink-secondary">{t('网关登录后会自动同步所有可访问的 Bot。远程连接需要 HTTPS，密码仅用于本次登录。')}</p>
    </fieldset>
  )
}
