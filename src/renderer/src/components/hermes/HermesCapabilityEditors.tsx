import { useCallback, useState } from 'react'
import type { HermesMcpServerInput, HermesMcpTestResult, HermesSkillContentView, HermesSkillItem } from '@shared/ipc'
import { Plus, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Dialog } from '@/components/ui/Dialog'
import { IconButton } from '@/components/ui/IconButton'
import { Select } from '@/components/ui/Select'
import { localizeText, t } from '@/lib/i18n'
import { GatewayFormDialog, gatewayField, gatewayTextarea } from './HermesGatewayFormDialog'
import { gatewayRpc, useGatewayQuery } from './hermesGatewayData'

function SkillForm({ accountId, skill, initial, onClose, onSaved }: {
  accountId: string; skill?: HermesSkillItem; initial?: HermesSkillContentView
  onClose: () => void; onSaved: () => void
}) {
  const [name, setName] = useState(skill?.name || '')
  const [category, setCategory] = useState('')
  const [content, setContent] = useState(initial?.content ?? '')
  const readOnly = Boolean(skill?.locked)
  const submit = async () => {
    if (skill) await gatewayRpc({ accountId, op: 'saveSkillContent', name: skill.name, content })
    else await gatewayRpc({ accountId, op: 'createSkill', name: name.trim(), content, category })
    onSaved()
  }

  return (
    <GatewayFormDialog title={skill ? skill.name : t('新建 Skill')} scope={initial?.path} onClose={onClose}
      label={skill ? t('保存到网关') : t('创建 Skill')} submit={submit}
      disabled={readOnly || (skill ? content === initial?.content : !name.trim() || !content.trim())}>
      {!skill && <>
        <label className="grid gap-1.5">{t('名称')}
          <input className={gatewayField} value={name} onChange={event => setName(event.target.value)} required />
        </label>
        <label className="grid gap-1.5">{t('分类')}
          <input className={gatewayField} value={category} onChange={event => setCategory(event.target.value)} />
        </label>
      </>}
      <label className="grid gap-1.5">{readOnly ? t('SKILL.md（已锁定）') : 'SKILL.md'}
        <textarea rows={12} className={gatewayTextarea} value={content} readOnly={readOnly}
          onChange={event => setContent(event.target.value)} spellCheck={false} />
      </label>
    </GatewayFormDialog>
  )
}

function LoadSkillForm({ accountId, skill, onClose, onSaved }: {
  accountId: string; skill: HermesSkillItem; onClose: () => void; onSaved: () => void
}) {
  const query = useGatewayQuery(useCallback(() => gatewayRpc<HermesSkillContentView>({
    accountId, op: 'getSkillContent', name: skill.name
  }), [accountId, skill.name]))
  if (query.data) return <SkillForm accountId={accountId} skill={skill} initial={query.data} onClose={onClose} onSaved={onSaved} />
  return (
    <Dialog open title={skill.name} onOpenChange={open => { if (!open) onClose() }}>
      {query.error ? <div className="flex items-center gap-2">
        <p role="alert" className="text-[13px] text-status-error">{localizeText(query.error)}</p>
        <Button size="sm" onClick={query.refresh}>{t('重试')}</Button>
      </div> : <p role="status" className="text-[13px] text-ink-secondary">{t('正在读取 SKILL.md…')}</p>}
    </Dialog>
  )
}

export function SkillEditor(props: { accountId: string; skill?: HermesSkillItem; onClose: () => void; onSaved: () => void }) {
  return props.skill ? <LoadSkillForm {...props} skill={props.skill} /> : <SkillForm {...props} />
}

type EnvField = { id: number; key: string; value: string }
const authChoices = [
  { value: 'none', label: '无需认证' }, { value: 'header', label: 'Bearer Token' }, { value: 'oauth', label: 'OAuth' }
]

export function McpEditor({ accountId, onClose, onSaved, onAddedOAuth }: {
  accountId: string; onClose: () => void; onSaved: () => void; onAddedOAuth?: (serverName: string) => void
}) {
  const [name, setName] = useState('')
  const [mode, setMode] = useState('http')
  const [url, setUrl] = useState('')
  const [command, setCommand] = useState('')
  const [args, setArgs] = useState('')
  const [auth, setAuth] = useState<HermesMcpServerInput['auth']>('none')
  const [token, setToken] = useState('')
  const [fields, setFields] = useState<EnvField[]>([])
  const [nextFieldId, setNextFieldId] = useState(0)
  const setField = (id: number, change: Partial<Pick<EnvField, 'key' | 'value'>>) =>
    setFields(rows => rows.map(row => row.id === id ? { ...row, ...change } : row))

  const submit = async () => {
    const server: HermesMcpServerInput = { name: name.trim() }
    if (mode === 'http') {
      server.url = url.trim()
      server.auth = auth
      if (auth === 'header') server.bearerToken = token.trim()
    } else {
      server.command = command.trim()
      server.args = args.split('\n').map(value => value.trim()).filter(Boolean)
      const entries = fields.filter(row => row.key.trim() || row.value).map(row => [row.key.trim(), row.value] as const)
      if (entries.some(([key]) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) || new Set(entries.map(([key]) => key)).size !== entries.length) {
        throw new Error(t('环境变量名须有效且不能重复'))
      }
      server.env = Object.fromEntries(entries)
    }
    await gatewayRpc({ accountId, op: 'addMcpServer', server })
    onSaved()
    if (mode === 'http' && auth === 'oauth') {
      onAddedOAuth?.(server.name)
    }
  }

  return (
    <GatewayFormDialog title={t('添加 MCP 服务')} label={t('添加服务')} submit={submit} onClose={onClose}
      disabled={!name.trim() || (mode === 'http' ? !url.trim() || (auth === 'header' && !token.trim()) : !command.trim())}>
      <label className="grid gap-1.5">{t('服务名称')}
        <input value={name} className={gatewayField} onChange={event => setName(event.target.value)} required />
      </label>
      <div className="grid gap-1.5">{t('连接方式')}
        <Select aria-label={t('连接方式')} value={mode} onValueChange={setMode}
          options={[{ value: 'http', label: 'HTTP URL' }, { value: 'stdio', label: t('Stdio 命令') }]} />
      </div>
      {mode === 'http' ? <>
        <label className="grid gap-1.5">{t('服务地址')}
          <input value={url} type="url" className={gatewayField} onChange={event => setUrl(event.target.value)} required />
        </label>
        <div className="grid gap-1.5">{t('认证方式')}
          <Select aria-label={t('认证方式')} value={auth ?? 'none'} onValueChange={value => setAuth(authChoices.find(item => item.value === value)?.value as HermesMcpServerInput['auth'])}
            options={authChoices.map(item => ({ value: item.value, label: t(item.label) }))} />
        </div>
        {auth === 'header' && <label className="grid gap-1.5">Bearer Token
          <input value={token} type="password" className={gatewayField} onChange={event => setToken(event.target.value)} autoComplete="new-password" required />
        </label>}
      </> : <>
        <label className="grid gap-1.5">{t('启动命令')}
          <input value={command} className={gatewayField} onChange={event => setCommand(event.target.value)} required />
        </label>
        <label className="grid gap-1.5">{t('参数（每行一个）')}
          <textarea rows={3} className={gatewayTextarea} value={args} onChange={event => setArgs(event.target.value)} spellCheck={false} />
        </label>
        {fields.map(row => (
          <div key={row.id} className="grid grid-cols-[1fr_1fr_auto] items-center gap-2">
            <input aria-label={t('环境变量名')} value={row.key} className={gatewayField} onChange={event => setField(row.id, { key: event.target.value })} placeholder={t('变量名')} />
            <input aria-label={t('环境变量值')} value={row.value} type="password" className={gatewayField}
              onChange={event => setField(row.id, { value: event.target.value })} autoComplete="new-password" placeholder={t('变量值')} />
            <IconButton label={t('移除环境变量')} onClick={() => setFields(rows => rows.filter(field => field.id !== row.id))}><Trash2 /></IconButton>
          </div>
        ))}
        <Button size="sm" variant="ghost" className="justify-self-start" onClick={() => {
          setFields(rows => [...rows, { id: nextFieldId, key: '', value: '' }])
          setNextFieldId(id => id + 1)
        }}><Plus />{t('环境变量')}</Button>
      </>}
    </GatewayFormDialog>
  )
}

export function McpTestDialog({ name, result, onClose }: { name: string; result: HermesMcpTestResult; onClose: () => void }) {
  return (
    <Dialog open title={t('MCP 连接测试')} description={name} showDescription onOpenChange={open => { if (!open) onClose() }}>
      <p role="status" className="text-[13px]">{result.ok ? t('连接成功') : (result.message ? localizeText(result.message) : t('连接失败'))}
        {result.latencyMs !== undefined && <span className="ml-2 tabular-nums text-ink-secondary">{result.latencyMs} ms</span>}
      </p>
      {result.tools?.length ? <ul className="mt-3 max-h-64 divide-y divide-line overflow-auto rounded-lg border border-line">
        {result.tools.map((tool, index) => <li className="px-3 py-2 font-mono text-[12px]" key={`${tool}:${index}`}>{tool}</li>)}
      </ul> : result.ok && <p className="mt-2 text-[12px] text-ink-secondary">{t('服务未返回工具')}</p>}
    </Dialog>
  )
}
