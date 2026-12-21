import { useCallback, useEffect, useRef, useState } from 'react'
import { ShieldCheck } from 'lucide-react'
import type { MuseProxyMode, MuseProxyView } from '@shared/ipc'
import { EmptyLine, Section } from '@/components/info/Section'
import { Button } from '@/components/ui/Button'
import { TextInput } from '@/components/ui/Field'
import { Select } from '@/components/ui/Select'
import { RefreshButton } from '@/components/ui/RefreshButton'
import { getBridge } from '@/lib/bridge'
import { localizeText, t } from '@/lib/i18n'
import { useBotStore } from '@/store/botStore'

const MODES: Array<{ value: MuseProxyMode; label: string }> = [
  { value: 'direct', label: 'Direct (no proxy)' },
  { value: 'http', label: 'HTTP proxy' },
  { value: 'https', label: 'HTTPS proxy' },
  { value: 'socks5', label: 'SOCKS5' },
  { value: 'socks5h', label: 'SOCKS5H (remote DNS)' }
]

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function isBareIpv6Host(value: string): boolean {
  const segments = value.split(':')
  const isHex = (part: string) => /^[0-9a-f]{1,4}$/i.test(part)
  const isIpv4 = (part: string) => /^\d{1,3}(?:\.\d{1,3}){3}$/.test(part)
  if (value.includes('::')) {
    if (value.split('::').length !== 2) return false
    const nonEmpty = segments.filter(Boolean)
    if (nonEmpty.length > 7) return false
    if (nonEmpty.length === 0) return true
    const last = nonEmpty[nonEmpty.length - 1]!
    return nonEmpty.slice(0, -1).every(isHex) && (isHex(last) || isIpv4(last))
  }
  if (segments.length === 8 && segments.every(isHex)) return true
  if (segments.length === 7 && segments.slice(0, 6).every(isHex) && isIpv4(segments[6] ?? '')) {
    return true
  }
  return false
}

/**
 * Smart parser when a user pastes a complete proxy URL (`https://user:pass@host:port`,
 * `socks5://host:port`, or `host:port:user:pass`) into the Host input box.
 */
export function parseInlineProxyInput(
  raw: string,
  fallbackMode: Exclude<MuseProxyMode, 'direct'> = 'http'
): {
  mode: Exclude<MuseProxyMode, 'direct'>
  host: string
  port?: string
  username?: string
  password?: string
} | null {
  const trimmed = raw.trim()
  if (!trimmed) return null

  const schemeMatch = /^(https?|socks5h?|socks):\/\/(.+)$/i.exec(trimmed)
  if (schemeMatch) {
    const rawScheme = schemeMatch[1]!.toLowerCase()
    const mode: Exclude<MuseProxyMode, 'direct'> =
      rawScheme === 'https'
        ? 'https'
        : rawScheme === 'http'
          ? 'http'
          : rawScheme === 'socks5h'
            ? 'socks5h'
            : 'socks5'
    const rest = schemeMatch[2]!.replace(/[/?#].*$/, '')
    const atIdx = rest.lastIndexOf('@')
    const hostPort = atIdx >= 0 ? rest.slice(atIdx + 1) : rest
    const authPart = atIdx >= 0 ? rest.slice(0, atIdx) : ''
    if (!hostPort) return null

    let host = hostPort
    let port: string | undefined
    let extraUser: string | undefined
    let extraPass: string | undefined

    if (hostPort.startsWith('[')) {
      const closeIdx = hostPort.indexOf(']')
      if (closeIdx <= 1) return null
      host = hostPort.slice(0, closeIdx + 1)
      const tail = hostPort.slice(closeIdx + 1)
      if (tail.startsWith(':')) {
        const parts = tail.slice(1).split(':')
        if (/^\d+$/.test(parts[0] ?? '')) port = parts[0]
        if (parts.length > 1) extraUser = parts[1]
        if (parts.length > 2) extraPass = parts.slice(2).join(':')
      }
    } else {
      if (isBareIpv6Host(hostPort)) return null
      const parts = hostPort.split(':')
      host = parts[0]!.trim()
      if (parts.length >= 2) {
        if (!/^\d+$/.test(parts[1] ?? '')) return null
        if (parts.length >= 3 && !parts[2]?.trim()) return null
        port = parts[1]
        if (parts.length > 2) extraUser = parts[2]
        if (parts.length > 3) extraPass = parts.slice(3).join(':')
      }
    }

    if (!port && mode === 'https') port = '443'
    if (!port && mode === 'http') port = '80'

    let username: string | undefined
    let password: string | undefined
    if (authPart) {
      const cIdx = authPart.indexOf(':')
      username = cIdx >= 0 ? safeDecode(authPart.slice(0, cIdx)) : safeDecode(authPart)
      password = cIdx >= 0 ? safeDecode(authPart.slice(cIdx + 1)) : undefined
    } else if (extraUser) {
      username = safeDecode(extraUser)
      password = extraPass ? safeDecode(extraPass) : undefined
    }

    if (!host) return null
    return { mode, host, port, username, password }
  }

  // `host:port:user:pass` or `user:pass@host:port` pasted into Host field
  if (trimmed.includes('@')) {
    const atIdx = trimmed.lastIndexOf('@')
    const authPart = trimmed.slice(0, atIdx)
    const hostPort = trimmed.slice(atIdx + 1)
    let h = ''
    let p = ''
    if (hostPort.startsWith('[')) {
      const closeIdx = hostPort.indexOf(']')
      if (closeIdx <= 1) return null
      h = hostPort.slice(0, closeIdx + 1)
      const tail = hostPort.slice(closeIdx + 1)
      if (!tail.startsWith(':')) return null
      p = tail.slice(1).trim()
    } else {
      if (isBareIpv6Host(hostPort)) return null
      const colonIdx = hostPort.lastIndexOf(':')
      if (colonIdx <= 0) return null
      h = hostPort.slice(0, colonIdx).trim()
      if (h.includes(':')) return null
      p = hostPort.slice(colonIdx + 1).trim()
    }
    if (!h || !/^\d+$/.test(p)) return null
    const cIdx = authPart.indexOf(':')
    return {
      mode: fallbackMode,
      host: h,
      port: p,
      username: cIdx >= 0 ? safeDecode(authPart.slice(0, cIdx)) : safeDecode(authPart),
      password: cIdx >= 0 ? safeDecode(authPart.slice(cIdx + 1)) : undefined
    }
  }

  if (!trimmed.startsWith('[')) {
    if (isBareIpv6Host(trimmed)) return null
    const parts = trimmed.split(':')
    if (parts.length >= 2 && parts[0]?.trim() && /^\d+$/.test(parts[1] ?? '')) {
      if (parts.length >= 3 && !parts[2]?.trim()) return null
      return {
        mode: fallbackMode,
        host: parts[0]!.trim(),
        port: parts[1]!.trim(),
        username: parts[2]?.trim() || undefined,
        password: parts.length > 3 ? parts.slice(3).join(':') : undefined
      }
    }
  }

  return null
}

/**
 * Per-account isolated egress proxy across all 6 platforms (partition + WSS/RPC transport).
 * Password stored via OS Keychain (`safeStorage`) with fail-closed leak protection.
 */
export function ProxySection({ accountId }: { accountId: string }) {
  const [view, setView] = useState<MuseProxyView | null>(null)
  const [mode, setMode] = useState<MuseProxyMode>('direct')
  const [host, setHost] = useState('')
  const [port, setPort] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string>()
  const [hint, setHint] = useState<string>()

  const mountedRef = useRef(true)
  const accountRef = useRef(accountId)
  accountRef.current = accountId
  const reqSeqRef = useRef(0)
  const savingRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      reqSeqRef.current += 1
    }
  }, [])

  const refresh = useCallback(async () => {
    if (savingRef.current) return
    const muse = getBridge()?.muse
    if (!muse?.getProxy) {
      setView(null)
      return
    }
    const targetAccount = accountId
    const seq = ++reqSeqRef.current
    const isCurrent = () =>
      mountedRef.current && accountRef.current === targetAccount && reqSeqRef.current === seq
    setLoading(true)
    setError(undefined)
    try {
      const next = await muse.getProxy(targetAccount)
      if (!isCurrent()) return
      setView(next)
      setMode(next.mode)
      setHost(next.host || '')
      setPort(next.port != null ? String(next.port) : '')
      setUsername(next.username || '')
      setPassword('')
    } catch (err) {
      if (isCurrent()) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (isCurrent()) setLoading(false)
    }
  }, [accountId])

  useEffect(() => {
    reqSeqRef.current += 1
    savingRef.current = false
    setSaving(false)
    setError(undefined)
    setHint(undefined)
    setPassword('')
    void refresh()
  }, [refresh])

  const handleHostChange = (rawValue: string) => {
    const fallback: Exclude<MuseProxyMode, 'direct'> = mode === 'direct' ? 'http' : mode
    if (rawValue.includes('://') || rawValue.includes('@') || (rawValue.split(':').length >= 2 && /:\d+/.test(rawValue))) {
      const parsed = parseInlineProxyInput(rawValue, fallback)
      if (parsed) {
        setMode(parsed.mode)
        setHost(parsed.host)
        if (parsed.port) setPort(parsed.port)
        if (parsed.username !== undefined) setUsername(parsed.username)
        if (parsed.password !== undefined) setPassword(parsed.password)
        return
      }
    }
    setHost(rawValue)
  }

  const save = async () => {
    if (savingRef.current || loading) return
    const muse = getBridge()?.muse
    if (!muse?.setProxy) return
    const targetAccount = accountId
    const seq = ++reqSeqRef.current
    const isCurrent = () =>
      mountedRef.current && accountRef.current === targetAccount && reqSeqRef.current === seq
    savingRef.current = true
    setSaving(true)
    setError(undefined)
    setHint(undefined)
    try {
      const next = await muse.setProxy(targetAccount, {
        mode,
        host: host.trim() || undefined,
        port: port.trim() ? Number(port) : mode === 'https' ? 443 : undefined,
        username: username.trim() || undefined,
        password: password || undefined
      })
      if (!isCurrent()) return
      setView(next)
      setMode(next.mode)
      setHost(next.host || '')
      setPort(next.port != null ? String(next.port) : '')
      setUsername(next.username || '')
      setPassword('')
      setHint(t('独立代理已加密生效（钥匙串锁定异常时自动阻断直连防泄漏）'))
      void useBotStore.getState().connectAccount(targetAccount, 'user').catch(() => undefined)
    } catch (err) {
      if (isCurrent()) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (accountRef.current === targetAccount && reqSeqRef.current === seq) {
        savingRef.current = false
        if (mountedRef.current) setSaving(false)
      }
    }
  }

  if (!getBridge()?.muse?.getProxy) {
    return (
      <Section title={t('Account proxy')}>
        <EmptyLine>{t('Proxy settings require the Electron app')}</EmptyLine>
      </Section>
    )
  }

  return (
    <Section
      title={t('Account proxy')}
      action={<RefreshButton loading={loading || saving} onClick={() => void refresh()} />}
    >
      {error && <p className="pb-1 text-[12px] text-status-error">{localizeText(error)}</p>}
      {hint && <p className="pb-1 text-[12px] text-ink-secondary">{hint}</p>}
      <p className="mb-2 flex items-center gap-1 text-[11px] text-ink-muted">
        <ShieldCheck className="size-3 shrink-0 text-status-online-ink" aria-hidden />
        <span>{t('钥匙串加密存储 · 不可读时自动阻断直连')}</span>
      </p>
      <div className="flex flex-col gap-2">
        <div className="flex flex-col gap-1 text-[12px]">
          <span className="font-medium text-ink">{t('Mode')}</span>
          <Select
            size="sm"
            value={mode}
            onValueChange={(next) => {
              setMode(next)
              if (next === 'https' && !port.trim()) setPort('443')
            }}
            options={MODES.map((m) => ({ value: m.value, label: t(m.label) }))}
          />
        </div>
        {mode !== 'direct' && (
          <>
            <div className="grid grid-cols-[1fr_84px] gap-1.5">
              <label className="flex flex-col gap-1 text-[12px]">
                <span className="font-medium text-ink">{t('Host')}</span>
                <TextInput
                  value={host}
                  onChange={(e) => handleHostChange(e.target.value)}
                  placeholder={mode === 'https' ? t('proxy.example.com 或粘贴完整代理链接') : t('127.0.0.1 或粘贴完整代理链接')}
                />
              </label>
              <label className="flex flex-col gap-1 text-[12px]">
                <span className="font-medium text-ink">{t('Port')}</span>
                <TextInput
                  value={port}
                  onChange={(e) => setPort(e.target.value)}
                  placeholder={mode === 'https' ? '443' : '7890'}
                />
              </label>
            </div>
            <label className="flex flex-col gap-1 text-[12px]">
              <span className="font-medium text-ink">{t('Username (optional)')}</span>
              <TextInput value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="off" />
            </label>
            <label className="flex flex-col gap-1 text-[12px]">
              <span className="font-medium text-ink">
                {t('Password')}
                {view?.hasPassword ? ` · ${t('stored')}` : ''}
              </span>
              <TextInput
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={view?.hasPassword ? t('Leave blank to keep') : ''}
                autoComplete="new-password"
              />
            </label>
          </>
        )}
        <Button size="sm" variant="secondary" disabled={saving || loading} onClick={() => void save()}>
          {t('Save proxy')}
        </Button>
      </div>
    </Section>
  )
}
