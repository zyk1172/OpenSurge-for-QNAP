import { useState, type ReactNode } from 'react'
import { recoveryLabel } from '../status'
import '../i18n.layout-audit.en'
import { t } from '../i18n'

export function RecoveryBanner({ recovery, onOpen }: { recovery: string; onOpen: () => void }) {
  return <div className="recovery-banner" role="alert"><span aria-hidden="true">⚠</span><div><strong>{t('网络恢复尚未完成')}</strong><p>{t('{{stage}}。网络已开始变更；请在网络设置中完成状态机，并在路由器 DHCP 恢复已验证前不要把 Mac 切回自动 DHCP。', { stage: recoveryLabel(recovery) })}</p></div><button onClick={onOpen}>{t('继续恢复')}</button></div>
}

export function PageHeader({ eyebrow, title, description, action }: { eyebrow: string; title: string; description: string; action?: ReactNode }) {
  return <header className="page-header"><div><small>{t(eyebrow)}</small><h1>{t(title)}</h1><p>{t(description)}</p></div>{action}</header>
}

export function CardGrid({ label, children, columns = 'metrics', className = '' }: { label?: string; children: ReactNode; columns?: 'metrics' | 'three' | 'pair' | 'settings'; className?: string }) {
  return <section className={`ui-card-grid-frame ${className}`.trim()} aria-label={label}>
    <div className={`ui-card-grid ui-card-grid--${columns}`}>{children}</div>
  </section>
}

export function MetricCard({ label, value, note, tone }: { label: string; value: ReactNode; note?: ReactNode; tone?: 'ok' | 'warn' }) {
  return <article className="ui-metric-card" data-tone={tone}>
    <span>{t(label)}</span><strong>{value}</strong><small>{note}</small>
  </article>
}

export async function copyText(value: string) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value)
      return
    } catch { /* Fall back for browsers that restrict clipboard access. */ }
  }
  const previous = document.activeElement
  const field = document.createElement('textarea')
  field.value = value
  field.style.position = 'fixed'
  field.style.opacity = '0'
  document.body.appendChild(field)
  try {
    field.select()
    if (!document.execCommand?.('copy')) throw new Error(t('浏览器无法自动复制，请选中文字后复制。'))
  } finally {
    field.remove()
    if (previous instanceof HTMLElement) previous.focus()
  }
}

export function CopyValue({ label, value }: { label: string; value: string }) {
  const [message, setMessage] = useState('')
  const copy = async () => {
    try {
      await copyText(value)
      setMessage(t('已复制'))
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error))
    }
  }
  return <div className="ui-copy-row">
    <div><small>{t(label)}</small><code dir="ltr">{value}</code></div>
    <button className="ui-button" type="button" aria-label={t('复制 {{label}}', { label: t(label) })} onClick={() => void copy()}>{t('复制')}</button>
    {message && <small role="status">{message}</small>}
  </div>
}

export function Panel({ children, className = '', busy }: { children: ReactNode; className?: string; busy?: boolean }) {
  return <section className={`ui-panel ${className}`.trim()} aria-busy={busy || undefined}>{children}</section>
}

export function SectionHeader({ title, subtitle, action, eyebrow }: { title: string; subtitle: string; action?: ReactNode; eyebrow?: string }) {
  return <div className="ui-section-header"><div>{eyebrow && <small>{t(eyebrow)}</small>}<h2>{t(title)}</h2><p>{t(subtitle)}</p></div>{action}</div>
}

export function SectionTitle({ title, subtitle }: { title: string; subtitle: string }) {
  return <div className="section-title ui-section-header"><div><h2>{t(title)}</h2><p>{t(subtitle)}</p></div></div>
}

export function FormField({ label, hint, children, className = '' }: { label: string; hint?: string; children: ReactNode; className?: string }) {
  return <label className={`ui-field ${className}`.trim()}><span>{t(label)}</span>{children}{hint && <small>{t(hint)}</small>}</label>
}

export function TableSurface({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`ui-table-wrap ${className}`.trim()}>{children}</div>
}

export function ActionBar({ status, children, className = '' }: { status?: ReactNode; children: ReactNode; className?: string }) {
  return <div className={`ui-action-bar ${className}`.trim()}>{status != null && <span>{status}</span>}{children}</div>
}

export function Switch({ label, checked, disabled, onChange, title }: { label: string; checked: boolean; disabled?: boolean; onChange?: (checked: boolean) => void; title?: string }) {
  return <button className="ui-switch-button" type="button" role="switch" aria-label={t(label)} aria-checked={checked} disabled={disabled} title={title && t(title)} onClick={() => onChange?.(!checked)}><i aria-hidden="true" /><span>{t(checked ? '已启用' : '已停用')}</span></button>
}

export function Metric({ label, value, note }: { label: string; value: ReactNode; note: string }) {
  return <article className="metric"><small>{t(label)}</small><strong>{value}</strong><span>{t(note)}</span></article>
}

export function Service({ name, state, detail }: { name: string; state?: string; detail: string }) {
  return <article className="service"><StatusDot status={state ?? 'stopped'} /><div><strong>{t(name)}</strong><small>{t(detail)}</small></div><span>{t(state ?? '—')}</span></article>
}

export function Mode({ title, description, badge, active, expanded, controls, disabled, onSelect }: { title: string; description: string; badge?: string; active?: boolean; expanded?: boolean; controls?: string; disabled?: boolean; onSelect?: () => void }) {
  return <button type="button" className={`mode ${active ? 'active' : ''}`} aria-pressed={active} aria-expanded={expanded} aria-controls={controls} disabled={disabled} onClick={onSelect}><span>{badge && <span className="pill ok">{t(badge)}</span>}<h3>{t(title)}</h3><p>{t(description)}</p></span><span className="mode-state" aria-hidden="true"><span className="radio">{active ? '●' : '○'}</span><span className="mode-chevron">⌄</span></span></button>
}

export function Empty({ text }: { text: string }) { return <div className="empty">{t(text)}</div> }

export function StatusDot({ status }: { status: string }) {
  const state = status.includes('running') || status === 'ready' || status === 'applied' || status === 'enabled'
    ? 'running'
    : status.includes('degraded') || status === 'failed' || status === 'unknown' || status === 'missing'
      ? 'degraded'
      : 'stopped'
  return <span className={`status-dot ${state}`} aria-label={state} />
}
