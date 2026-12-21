import { useCallback, useEffect, useState } from 'react'
import { ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { sameFallbackChain, type HermesFallbackProviderEntry } from '@shared/hermesSettings'
import { Button } from '@/components/ui/Button'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { localizeText, t } from '@/lib/i18n'
import { hermesLoginVersion } from '@/store/hermesLogin'
import { gatewayError, gatewayRpc, useSafeHermesLoginVersion, useScopedGatewayQuery } from './hermesGatewayData'

const inputClass = 'input-surface min-w-0 px-2.5 py-1.5 text-[13px]'

export function HermesFallbackProvidersSection({ accountId }: { accountId: string }) {
  const loginVersion = useSafeHermesLoginVersion(accountId)
  const readFallbacks = useCallback(
    () => gatewayRpc<HermesFallbackProviderEntry[]>({ accountId, op: 'getFallbackProviders' }),
    [accountId]
  )
  const query = useScopedGatewayQuery(accountId, readFallbacks)
  const [draft, setDraft] = useState<HermesFallbackProviderEntry[] | null>(null)
  const [newProvider, setNewProvider] = useState('')
  const [newModel, setNewModel] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')

  useEffect(() => {
    setDraft(null)
    setNewProvider('')
    setNewModel('')
    setSaving(false)
    setError('')
    setNotice('')
  }, [accountId, loginVersion])

  const ready = Boolean(query.data) && !query.loading && !query.error
  const entries = draft ?? query.data ?? []
  const dirty = draft !== null

  const addEntry = () => {
    if (!ready || saving) return
    const provider = newProvider.trim()
    const model = newModel.trim()
    if (!provider || !model) {
      setError(t('请填写供应商与模型 ID'))
      return
    }
    setError('')
    setNotice('')
    setDraft([...entries, { provider, model }])
    setNewProvider('')
    setNewModel('')
  }

  const moveEntry = (index: number, delta: -1 | 1) => {
    if (!ready || saving) return
    const target = index + delta
    if (target < 0 || target >= entries.length) return
    const next = [...entries]
    const [moved] = next.splice(index, 1)
    next.splice(target, 0, moved!)
    setError('')
    setNotice('')
    setDraft(next)
  }

  const removeEntry = (index: number) => {
    if (!ready || saving) return
    const next = entries.filter((_, idx) => idx !== index)
    setError('')
    setNotice('')
    setDraft(next)
  }

  const save = async () => {
    if (!ready || saving || !dirty) return
    const versionAtStart = loginVersion
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const res = await gatewayRpc<{ ok: boolean; entries: HermesFallbackProviderEntry[] }>({
        accountId,
        op: 'saveFallbackProviders',
        entries
      })
      if (hermesLoginVersion(accountId) !== versionAtStart) return
      if (!res?.ok || !sameFallbackChain(entries, res.entries)) {
        throw new Error(t('网关未确认回退模型链及顺序，已保留编辑内容，请刷新核对或重试。'))
      }
      query.updateData(() => res.entries)
      setDraft(null)
      setNotice(t('已保存回退模型链'))
    } catch (err) {
      if (hermesLoginVersion(accountId) === versionAtStart) setError(gatewayError(err))
    } finally {
      if (hermesLoginVersion(accountId) === versionAtStart) setSaving(false)
    }
  }

  return (
    <section className="overflow-hidden rounded-2xl border border-line bg-surface" aria-label={t('回退模型链')}>
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-2.5">
        <div className="min-w-0">
          <h2 className="text-[13px] font-semibold text-ink">{t('回退模型链（fallback_providers）')}</h2>
          <p className="text-[11.5px] text-ink-secondary">{t('主模型限流或不可用时按顺序自动切换的备选供应商与模型。')}</p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <RefreshButton loading={query.loading || saving} onClick={() => { setDraft(null); setError(''); setNotice(''); query.refresh() }} />
          <Button size="sm" variant="primary" disabled={!ready || !dirty || saving} onClick={() => void save()}>
            {saving ? t('保存中…') : t('保存回退链')}
          </Button>
        </div>
      </header>
      <div className="space-y-3 px-4 py-3">
        {(query.error || error) && <p role="alert" className="text-xs text-status-error">{localizeText(error || query.error || '')}</p>}
        {notice && <p role="status" className="text-xs text-ink-secondary">{localizeText(notice)}</p>}
        {query.data === undefined && query.loading ? (
          <p role="status" className="text-xs text-ink-secondary">{t('正在读取回退模型链…')}</p>
        ) : query.data !== undefined && entries.length === 0 ? (
          <p className="text-xs text-ink-secondary">{t('当前未配置回退模型链。')}</p>
        ) : entries.length > 0 ? (
          <ol className="divide-y divide-line overflow-hidden rounded-xl border border-line">
            {entries.map((entry, idx) => (
              <li key={`${entry.provider}:${entry.model}:${idx}`} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-2 text-xs">
                <span className="min-w-[200px] flex-1 basis-52 break-all font-mono text-ink">
                  {idx + 1}. {entry.provider} / {entry.model}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <Button size="sm" variant="ghost" aria-label={t('上移 {model}', { model: entry.model })} disabled={!ready || idx === 0 || saving} onClick={() => moveEntry(idx, -1)}>
                    <ArrowUp className="size-3.5" />
                  </Button>
                  <Button size="sm" variant="ghost" aria-label={t('下移 {model}', { model: entry.model })} disabled={!ready || idx === entries.length - 1 || saving} onClick={() => moveEntry(idx, 1)}>
                    <ArrowDown className="size-3.5" />
                  </Button>
                  <Button size="sm" variant="danger" aria-label={t('移除 {model}', { model: entry.model })} disabled={!ready || saving} onClick={() => removeEntry(idx)}>
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </li>
            ))}
          </ol>
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <input
            aria-label={t('回退供应商')}
            className={inputClass}
            placeholder={t('供应商（如 openrouter）')}
            value={newProvider}
            disabled={!ready || saving}
            onChange={event => setNewProvider(event.target.value)}
          />
          <input
            aria-label={t('回退模型 ID')}
            className={inputClass}
            placeholder={t('模型 ID（如 deepseek/deepseek-chat）')}
            value={newModel}
            disabled={!ready || saving}
            onChange={event => setNewModel(event.target.value)}
          />
          <Button size="sm" variant="secondary" disabled={!ready || saving || !newProvider.trim() || !newModel.trim()} onClick={addEntry}>
            <Plus className="size-3.5" />{t('添加条目')}
          </Button>
        </div>
      </div>
    </section>
  )
}
