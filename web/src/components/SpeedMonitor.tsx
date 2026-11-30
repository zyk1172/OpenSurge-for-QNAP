import { useEffect, useId, useState } from 'react'
import { useAnimatedTrafficSeries } from '../hooks/useAnimatedTrafficSeries'
import { t } from '../i18n'
import { buildSmoothChart } from '../trafficChart'
import { formatRate } from '../trafficFormat'
import { useSharedDeviceTraffic } from './DeviceTrafficProvider'
import './SpeedMonitor.css'

const compactViewport = '(max-width: 1180px)'

export function SpeedMonitor({ gateway, sidebarCompact = false }: { gateway?: string; sidebarCompact?: boolean }) {
  const { traffic, history, error } = useSharedDeviceTraffic()
  const [compact, setCompact] = useState(() => window.matchMedia?.(compactViewport)?.matches ?? false)
  const [override, setOverride] = useState<boolean>()
  const panelID = useId()
  const expanded = override ?? !(compact || sidebarCompact)
  const running = gateway === 'running' || gateway === 'degraded'
  const sample = running ? history.at(-1) : undefined
  const interrupted = Boolean(error || traffic?.connection_error)
  const live = Boolean(sample && !interrupted)
  const status = gateway === 'stopped' ? '网关已停止' : running && interrupted ? '采样中断' : sample ? '实时' : '等待采样'
  const series = useAnimatedTrafficSeries(expanded && running ? history : [], expanded && sample ? sample.sampled_at : 'idle')
  const latest = series.at(-1)
  const upload = live && sample ? formatRate(expanded ? latest?.upload ?? sample.upload : sample.upload) : '—'
  const download = live && sample ? formatRate(expanded ? latest?.download ?? sample.download : sample.download) : '—'

  useEffect(() => {
    const media = window.matchMedia?.(compactViewport)
    const update = () => { setCompact(Boolean(media?.matches)); setOverride(undefined) }
    media?.addEventListener?.('change', update)
    return () => media?.removeEventListener?.('change', update)
  }, [])

  useEffect(() => { setOverride(undefined) }, [sidebarCompact])

  return <section className="speed-monitor" aria-label={t('网关实时网速')} data-expanded={expanded} data-live={live}>
    <button className="speed-monitor-toggle" type="button" aria-controls={panelID} aria-expanded={expanded}
      onClick={() => setOverride(!expanded)}
      onKeyDown={event => {
        if (event.key === 'Escape' && expanded) {
          event.stopPropagation()
          setOverride(false)
        }
      }}>
      <i aria-hidden="true" />
      <span className="speed-monitor-title">{t('网关实时网速')}</span>
      <span className="speed-monitor-mini"><span className="speed-upload"><span className="speed-sr-only">{t('上传')} </span>↑ {upload}</span><span className="speed-download"><span className="speed-sr-only">{t('下载')} </span>↓ {download}</span></span>
      <span className="speed-monitor-chevron" aria-hidden="true">⌃</span>
    </button>
    <div className="speed-monitor-drawer" id={panelID} inert={!expanded}>
      <div className="speed-monitor-content">
        <div className="speed-monitor-lanes">
          <SpeedLane direction="upload" label="上传" value={upload} values={series.map(point => point.upload)} live={live} />
          <SpeedLane direction="download" label="下载" value={download} values={series.map(point => point.download)} live={live} />
        </div>
        <footer><span role="status">{t(status)}</span><span>{t('近 60 秒')}</span></footer>
      </div>
    </div>
  </section>
}

function SpeedLane({ direction, label, value, values, live }: { direction: 'upload' | 'download'; label: string; value: string; values: number[]; live: boolean }) {
  const gradient = useId().replace(/[^a-z0-9_-]/gi, '')
  const rate = values.at(-1) ?? 0
  const maximum = Math.max(1, ...values)
  const chart = buildSmoothChart(values.length === 1 ? [rate, rate] : values, maximum, 6, 38)
  return <div className={`speed-lane speed-${direction}`}>
    <span className="speed-lane-label"><span aria-hidden="true">{direction === 'upload' ? '↑' : '↓'}</span>{t(label)}</span>
    <strong>{value}</strong>
    <svg viewBox="0 0 108 44" preserveAspectRatio="none" aria-hidden="true" data-active={live && rate > 0}>
      <defs><linearGradient id={gradient} x2="0" y2="1">
        <stop stopColor="currentColor" stopOpacity=".48" /><stop offset="1" stopColor="currentColor" stopOpacity="0" />
      </linearGradient></defs>
      <path d="M 0 12 H 108 M 0 25 H 108 M 0 38 H 108" className="speed-lane-grid" />
      {values.length > 0 && <g transform="translate(3 0)">
        <path fill={`url(#${gradient})`} d={chart.areaPath} />
        <path className="speed-lane-line" d={chart.linePath} />
        <circle className="speed-lane-halo" cx="100" cy={38 - rate / maximum * 32} r="4" />
        <circle cx="100" cy={38 - rate / maximum * 32} r="2" fill="currentColor" />
      </g>}
    </svg>
  </div>
}
