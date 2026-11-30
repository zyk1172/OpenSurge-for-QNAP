import { useEffect, useState } from 'react'
import { api } from '../api'
import { SectionTitle } from '../components/Common'
import { t } from '../i18n'
import type { TrafficReport } from '../types'

const durationOptions = [
  { minutes: 30, label: '30 分钟' },
  { minutes: 240, label: '4 小时' },
  { minutes: 1440, label: '24 小时' },
] as const

const states = {
  running: '采集中',
  complete: '采集完成',
  partial: '仅采集到部分数据',
  no_data: '没有有效采样',
  stopped: '已提前结束',
  interrupted: '采集已中断，显示已保存的数据',
} as const

export function TrafficReportPanel() {
  const [duration, setDuration] = useState<number>(30)
  const [report, setReport] = useState<TrafficReport | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [ending, setEnding] = useState(false)
  const [error, setError] = useState('')
  const running = report?.state === 'running'
  const captureMinutes = report ? (Date.parse(report.scheduled_end) - Date.parse(report.started_at)) / 60_000 : 0

  useEffect(() => {
    let active = true
    let timer: number
    const refresh = async () => {
      try {
        const next = await api.trafficReport()
        if (!active) return
        setReport(next)
        if (next?.state !== 'running') setEnding(false)
        setError('')
      } catch (cause) {
        if (active) setError(cause instanceof Error ? cause.message : String(cause))
      } finally {
        if (active) {
          setLoading(false)
          timer = window.setTimeout(() => void refresh(), running ? 5000 : 10000)
        }
      }
    }
    if (!busy) void refresh()
    return () => { active = false; window.clearTimeout(timer) }
  }, [running, busy])

  async function start() {
    if (busy) return
    if (report && !window.confirm(t('开始新统计将替换上一次报告。继续吗？'))) return
    setBusy(true)
    setError('')
    try {
      const status = await api.startTrafficReport(duration)
      setReport({ ...status, rows: [] })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  async function stop() {
    if (ending || !report) return
    setEnding(true)
    try {
      await api.stopTrafficReport(report.started_at)
    } catch (cause) {
      setEnding(false)
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }

  return <section id="traffic-report-panel" className="section traffic-report-section">
    <SectionTitle title={t('上网统计')} subtitle={t('从开始时采集经过 OpenSurge 的连接。关闭网页后仍会继续，短于采样间隔的连接可能遗漏。')} />
    <div className="traffic-panel-actions">
      <label>{t('统计时长')}
        <select value={running ? captureMinutes : duration} disabled={running || busy} onChange={event => setDuration(Number(event.target.value))}>
          {durationOptions.map(option => <option key={option.minutes} value={option.minutes}>{t(option.label)}</option>)}
        </select>
      </label>
      {running
        ? <button type="button" disabled={ending} onClick={() => void stop()}>{t(ending ? '正在结束…' : '结束并保存')}</button>
        : <button className="ui-button ui-button--primary" type="button" disabled={busy || loading} onClick={() => void start()}>{t('开始统计')}</button>}
      {report && !running && <a className="ui-button" href={`/api/v1/traffic-report.csv?started_at=${encodeURIComponent(report.started_at)}`} download>{t('下载 CSV')}</a>}
    </div>
    {error && <p className="notice warn" role="alert">{error}</p>}
    {report && <>
      <p className="muted" role="status">
        {t(states[report.state])} · {new Date(report.started_at).toLocaleString()} – {new Date(running ? report.scheduled_end : report.observed_until).toLocaleString()}
        {' · '}{t('{{rows}} 条合并记录 · {{samples}} 次有效采样 · {{missed}} 次采样失败', { rows: String(report.row_count), samples: String(report.samples), missed: String(report.missed_samples) })}
      </p>
      {report.samples > 0 && <p className="muted">
        {t('最后一次有效采样')} <time dateTime={report.observed_until}>{new Date(report.observed_until).toLocaleString()}</time>
      </p>}
      {report.samples === 0 && !running && <p className="notice warn">{t('本次没有有效采样。请确认网关和 Mihomo 正在运行后重试。')}</p>}
      {report.missed_samples > 0 && report.samples > 0 && report.state !== 'partial' && <p className="notice warn">{t('仅采集到部分数据')}</p>}
      {report.truncated && <p className="notice warn">{t('达到采集容量上限，报告包含部分数据。')}</p>}
      {report.last_error && <p className="notice warn">{report.last_error}</p>}
      {report.save_error && <p className="notice warn">{t('报告写入失败，请先下载现有数据。')} {report.save_error}</p>}
      {report.rows.length > 0 && <>
        {report.row_count > report.rows.length && <p className="muted">{t('预览最新 {{rows}} 条记录，CSV 包含全部记录。', { rows: String(report.rows.length) })}</p>}
        <div className="traffic-report-table" tabIndex={0} role="region" aria-label={t('上网统计表')}>
          <table>
            <thead><tr><th scope="col">{t('最近活动')}</th><th scope="col">{t('设备 / 来源 IP')}</th><th scope="col">{t('域名 / 目标 IP')}</th><th scope="col">{t('命中规则')}</th><th scope="col">{t('实际出口')}</th><th scope="col">{t('连接数')}</th></tr></thead>
            <tbody>{report.rows.map(row => <tr key={JSON.stringify([row.source_ip, row.device_id, row.target, row.target_kind, row.network, row.destination_port, row.rule, row.rule_payload, row.chains])}>
              <td><time dateTime={row.last_seen}>{new Date(row.last_seen).toLocaleString()}</time></td>
              <td>{[row.device, row.source_ip].filter(Boolean).join(' · ') || '—'}</td>
              <td>{row.target || '—'}</td>
              <td>{[row.rule, row.rule_payload].filter(Boolean).join(' · ') || t('内核未报告')}</td>
              <td>{row.chains || '—'}</td>
              <td>{row.connections}</td>
            </tr>)}</tbody>
          </table>
        </div>
      </>}
    </>}
  </section>
}
