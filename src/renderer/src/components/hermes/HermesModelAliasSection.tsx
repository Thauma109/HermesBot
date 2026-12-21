import { useCallback, useState } from 'react'
import { Plus } from 'lucide-react'
import type { HermesModelAliasItem } from '@shared/hermesSettings'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { Button } from '@/components/ui/Button'
import { localizeText, t } from '@/lib/i18n'
import { GatewayFormDialog, gatewayField } from './HermesGatewayFormDialog'
import { gatewayRpc, useScopedGatewayQuery } from './hermesGatewayData'

const cardClass = 'overflow-hidden rounded-2xl border border-line bg-surface'

function ModelAliasDialog({
  accountId,
  existing,
  onClose,
  onSaved
}: {
  accountId: string
  existing?: HermesModelAliasItem
  onClose: () => void
  onSaved: () => void
}) {
  const editing = Boolean(existing)
  const [alias, setAlias] = useState(existing?.alias ?? '')
  const [model, setModel] = useState(existing?.model ?? '')
  const [provider, setProvider] = useState(existing?.provider ?? '')
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? '')
  const [keyEnv, setKeyEnv] = useState(existing?.keyEnv ?? '')
  const [apiKey, setApiKey] = useState('')
  const [clearApiKey, setClearApiKey] = useState(false)

  return (
    <GatewayFormDialog
      title={editing ? t('编辑模型别名') : t('新增模型别名')}
      scope={existing?.alias}
      label={t('保存别名')}
      disabled={!alias.trim() || !model.trim()}
      onClose={onClose}
      submit={async () => {
        if (editing && existing) {
          await gatewayRpc({
            accountId,
            op: 'updateModelAlias',
            alias: {
              alias: alias.trim(),
              previousAlias: existing.alias,
              source: existing.source,
              model: model.trim(),
              provider: provider.trim(),
              baseUrl: baseUrl.trim(),
              keyEnv: keyEnv.trim(),
              ...(clearApiKey ? { clearApiKey: true } : apiKey.trim() ? { apiKey: apiKey.trim() } : {})
            }
          })
        } else {
          await gatewayRpc({
            accountId,
            op: 'saveModelAlias',
            alias: {
              alias: alias.trim(),
              model: model.trim(),
              ...(provider.trim() ? { provider: provider.trim() } : {}),
              ...(baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
              ...(keyEnv.trim() ? { keyEnv: keyEnv.trim() } : {}),
              ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {})
            }
          })
        }
        onSaved()
      }}
    >
      <label className="grid gap-1">
        <span>{t('别名')}</span>
        <input
          value={alias}
          onChange={event => setAlias(event.target.value)}
          placeholder={t('例如 ds-flash')}
          className={gatewayField}
        />
      </label>
      <label className="grid gap-1">
        <span>{t('目标模型 ID')}</span>
        <input
          value={model}
          onChange={event => setModel(event.target.value)}
          placeholder={t('例如 deepseek-chat 或 openai/gpt-4.1')}
          className={gatewayField}
        />
      </label>
      <div className="grid grid-cols-2 gap-2">
        <label className="grid gap-1">
          <span>{t('供应商（可选，留空清空）')}</span>
          <input
            value={provider}
            onChange={event => setProvider(event.target.value)}
            placeholder={t('例如 openrouter / custom')}
            className={gatewayField}
          />
        </label>
        <label className="grid gap-1">
          <span>{t('环境变量名（可选，留空清空）')}</span>
          <input
            value={keyEnv}
            onChange={event => setKeyEnv(event.target.value)}
            placeholder={t('例如 CUSTOM_API_KEY')}
            className={gatewayField}
          />
        </label>
      </div>
      <label className="grid gap-1">
        <span>{t('Base URL（可选，留空清空）')}</span>
        <input
          value={baseUrl}
          onChange={event => setBaseUrl(event.target.value)}
          placeholder="https://api.example.com/v1"
          className={gatewayField}
        />
      </label>
      <label className="grid gap-1">
        <span>{editing && existing?.hasApiKey ? t('API Key（留空保留原值）') : t('API Key（可选，仅写入网关）')}</span>
        <input
          type="password"
          autoComplete="new-password"
          disabled={clearApiKey}
          value={apiKey}
          onChange={event => setApiKey(event.target.value)}
          placeholder={editing && existing?.hasApiKey ? t('已配置（留空保留原值）') : t('留空则使用环境变量或默认供应商凭据')}
          className={gatewayField}
        />
      </label>
      {editing && existing?.hasApiKey && (
        <label className="flex items-center gap-2 text-xs text-ink">
          <input
            type="checkbox"
            checked={clearApiKey}
            onChange={event => {
              setClearApiKey(event.target.checked)
              if (event.target.checked) setApiKey('')
            }}
          />
          {t('清除已保存的 API Key')}
        </label>
      )}
      <p className="text-[11.5px] text-ink-muted">
        {t('将写入当前 Bot 所属 Profile 的 model_aliases，桌面端不保留或回显 API Key 明文。')}
      </p>
    </GatewayFormDialog>
  )
}

export function HermesModelAliasSection({ accountId, onSaved }: { accountId: string; onSaved?: () => void }) {
  const readAliases = useCallback(
    () => gatewayRpc<HermesModelAliasItem[]>({ accountId, op: 'listModelAliases' }),
    [accountId]
  )
  const aliases = useScopedGatewayQuery(accountId, readAliases)
  const [addOpen, setAddOpen] = useState(false)
  const [editingItem, setEditingItem] = useState<HermesModelAliasItem>()
  const [deletingItem, setDeletingItem] = useState<HermesModelAliasItem>()
  const items = aliases.data ?? []

  return (
    <section className={cardClass}>
      <header className="flex items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <div>
          <h2 className="text-[13px] font-semibold text-ink">{t('模型别名')}</h2>
          <p className="text-[11.5px] text-ink-secondary">{t('读取网关 model_aliases 与 model.aliases 配置（API Key 仅展示脱敏状态）')}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <RefreshButton loading={aliases.loading} onClick={aliases.refresh} />
          <Button size="sm" variant="primary" onClick={() => setAddOpen(true)}>
            <Plus />{t('新增别名')}
          </Button>
        </div>
      </header>
      {aliases.error && <p role="alert" className="px-4 py-3 text-[13px] text-status-error">{localizeText(aliases.error)}</p>}
      {aliases.data && items.length === 0 && !aliases.error && (
        <p className="px-4 py-3 text-[13px] text-ink-secondary">{t('当前 Profile 尚未配置自定义模型别名。')}</p>
      )}
      {!!items.length && (
        <ul className="divide-y divide-line">
          {items.map(item => (
            <li key={`${item.source}:${item.alias}`} className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
              <div className="min-w-[200px] flex-1 basis-52">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-mono text-[13px] font-medium text-ink">{item.alias}</span>
                  <span className="whitespace-nowrap rounded bg-hover px-1.5 py-0.5 text-[11px] text-ink-secondary">{item.source}</span>
                </div>
                <p className="mt-0.5 break-all text-xs text-ink-secondary">
                  {item.provider ? `${item.provider} / ${item.model}` : item.model}
                  {item.baseUrl ? ` · ${item.baseUrl}` : ''}
                </p>
              </div>
              <div className="flex shrink-0 flex-wrap items-center gap-2">
                <span className="whitespace-nowrap text-xs text-ink-secondary">
                  {item.hasApiKey ? t('已配置 API Key（已脱敏）') : item.keyEnv ? t('环境变量 {name}', { name: item.keyEnv }) : t('使用默认凭据')}
                </span>
                <Button size="sm" variant="ghost" onClick={() => setEditingItem(item)}>{t('编辑')}</Button>
                <Button size="sm" variant="danger" onClick={() => setDeletingItem(item)}>{t('删除')}</Button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {addOpen && (
        <ModelAliasDialog
          accountId={accountId}
          onClose={() => setAddOpen(false)}
          onSaved={() => {
            aliases.refresh()
            onSaved?.()
          }}
        />
      )}
      {editingItem && (
        <ModelAliasDialog
          accountId={accountId}
          existing={editingItem}
          onClose={() => setEditingItem(undefined)}
          onSaved={() => {
            aliases.refresh()
            onSaved?.()
          }}
        />
      )}
      {deletingItem && (
        <GatewayFormDialog
          title={t('删除模型别名')}
          scope={`${deletingItem.alias} (${deletingItem.source})`}
          label={t('确认删除')}
          danger
          onClose={() => setDeletingItem(undefined)}
          submit={async () => {
            await gatewayRpc({
              accountId,
              op: 'deleteModelAlias',
              alias: deletingItem.alias,
              source: deletingItem.source
            })
            aliases.refresh()
            onSaved?.()
          }}
        >
          <p>{t('将从当前 Profile 的配置文件中移除模型别名「{alias}」，其他配置与注释保持不变。', { alias: deletingItem.alias })}</p>
        </GatewayFormDialog>
      )}
    </section>
  )
}
