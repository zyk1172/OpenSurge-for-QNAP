import { product } from '../product'
import { useEffect, useMemo, useState } from 'react'
import { t } from '../i18n'
import { ActionBar, CardGrid, CopyValue, FormField, MetricCard, SectionTitle, copyText } from './Common'

type RemoteTokenScope = 'read' | 'manage'

export type RemoteTokenStatus = {
  schema_version: number
  enabled: boolean
  can_manage: boolean
  scope?: RemoteTokenScope
  token_prefix?: string
  created_at?: string
  api_base: string
  capabilities: string
}

type RemoteTokenIssued = RemoteTokenStatus & { token: string }

async function remoteAuthRequest<T>(method: 'GET' | 'POST' | 'DELETE', scope?: RemoteTokenScope): Promise<T> {
  const response = await fetch('/api/auth/remote-token', {
    method,
    credentials: 'same-origin',
    headers: method === 'GET' ? undefined : { 'Content-Type': 'application/json' },
    body: scope ? JSON.stringify({ scope }) : undefined,
  })
  if (!response.ok) {
    let message = response.statusText
    try {
      const body = await response.json() as { error?: string | { message?: string } }
      if (typeof body.error === 'string') message = body.error
      else if (body.error?.message) message = body.error.message
    } catch { /* non-JSON error */ }
    throw new Error(message || `HTTP ${response.status}`)
  }
  return response.json() as Promise<T>
}

export function RemoteManagementCard() {
  const [scope, setScope] = useState<RemoteTokenScope>('read')
  const [status, setStatus] = useState<RemoteTokenStatus | null>(null)
  const [issuedToken, setIssuedToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [copied, setCopied] = useState('')

  const load = async () => {
    try {
      const next = await remoteAuthRequest<RemoteTokenStatus>('GET')
      setStatus(next)
      setScope(next.scope ?? 'read')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  useEffect(() => { void load() }, [])

  const apiBase = useMemo(() => status ? `${window.location.origin}${status.api_base}` : `${window.location.origin}/api/remote/v1`, [status])
  const capabilities = useMemo(() => status ? `${window.location.origin}${status.capabilities}` : `${window.location.origin}/api/remote/v1/capabilities`, [status])
  const connectionBlock = [
    `${product.name} · ${t('远程管理')}`,
    t('API 地址：{{url}}', { url: apiBase }),
    t('认证：Authorization: Bearer <TOKEN>'),
    t('能力清单：{{url}}', { url: capabilities }),
    t('先读取 GET /capabilities；配置写入保留 ETag/If-Match，异步操作按 operation id 查询结果。'),
  ].join('\n')

  const copy = async (label: string, value: string) => {
    try {
      await copyText(value)
      setCopied(label)
      window.setTimeout(() => setCopied(current => current === label ? '' : current), 1800)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  const rotate = async () => {
    if (status?.enabled && !window.confirm(t('确定轮换远程管理令牌？现有令牌将立即失效。'))) return
    setBusy(true)
    setError('')
    setCopied('')
    try {
      const next = await remoteAuthRequest<RemoteTokenIssued>('POST', scope)
      setStatus(next)
      setIssuedToken(next.token)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  const revoke = async () => {
    if (!status?.enabled || !window.confirm(t('确定撤销远程管理令牌？现有 AI/API 客户端将立即失去访问权限。'))) return
    setBusy(true)
    setError('')
    setCopied('')
    try {
      const next = await remoteAuthRequest<RemoteTokenStatus>('DELETE')
      setStatus(next)
      setIssuedToken('')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return <section className="section qnap-remote-management" id="remote-management">
    <SectionTitle title="局域网 API 令牌" subtitle="供可信自动化客户端访问管理 API。" />

    {error && <div className="notice warn" role="alert"><strong>{t('管理 API 错误')}</strong><p>{error}</p></div>}

    <CardGrid columns="three">
      <MetricCard label="令牌" value={status?.enabled ? `${status.token_prefix}…` : status ? t('未创建') : '—'} />
      <MetricCard label="当前权限" value={status?.enabled ? t(status.scope === 'read' ? '只读诊断' : '完整管理') : '—'} />
      <MetricCard label="创建时间" value={status?.created_at ? new Date(status.created_at).toLocaleString() : '—'} />
    </CardGrid>
    <div className="ui-copy-list">
      <CopyValue label="API 地址" value={apiBase} />
      <CopyValue label="能力清单" value={capabilities} />
    </div>

    {status && !status.can_manage && <p className="notice">{t('创建、轮换或撤销令牌需要登录管理，或由部署者显式启用局域网令牌管理。')}</p>}
    {status?.can_manage && <FormField className="remote-token-scope" label="新令牌权限">
      <select value={scope} disabled={busy} onChange={event => setScope(event.target.value as RemoteTokenScope)}>
        <option value="read">{t('只读诊断')}</option>
        <option value="manage">{t('完整管理')}</option>
      </select>
    </FormField>}
    <ActionBar>
      <button className="ui-button" type="button" onClick={() => void copy('agent', connectionBlock)}>{copied === 'agent' ? t('已复制') : t('复制 AI 配置')}</button>
      <button className="ui-button ui-button--danger" type="button" disabled={busy || !status?.can_manage || !status.enabled} onClick={() => void revoke()}>{t('撤销令牌')}</button>
      <button className="ui-button ui-button--primary" type="button" disabled={busy || !status?.can_manage} onClick={() => void rotate()}>{busy ? t('处理中…') : status?.enabled ? t('轮换令牌') : t('创建令牌')}</button>
    </ActionBar>

    {issuedToken && <div className="notice warn" role="status">
      <strong>{t('请立即保存令牌；关闭后无法再次查看。')}</strong>
      <p>{t('轮换或撤销后，旧令牌立即失效。')}</p>
      <div className="remote-token-row">
        <input aria-label={t('远程管理令牌')} readOnly value={issuedToken} onFocus={event => event.currentTarget.select()} />
        <button type="button" onClick={() => void copy('token', issuedToken)}>{copied === 'token' ? t('已复制') : t('复制令牌')}</button>
      </div>
    </div>}

    <div className="notice remote-management-usage">
      <strong>{t('API 使用')}</strong>
      <p>{t('使用 Bearer 令牌访问 API；客户端应先读取 /capabilities。')}</p>
    </div>
  </section>
}
