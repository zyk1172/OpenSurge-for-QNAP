import { isNASBuild, product } from '../product'
import { useLayoutEffect, useRef, useState } from 'react'
import { api, waitForOperation } from '../api'
import { ActivityCard } from '../components/ActivityCard'
import { CardGrid, MetricCard, PageHeader } from '../components/Common'
import { DeviceTrafficPanel } from '../components/DeviceTrafficPanel'
import { GatewayHealthCard } from '../components/GatewayHealthCard'
import { LiveRateCard } from '../components/LiveRateCard'
import { TrafficTrendCard } from '../components/TrafficTrendCard'
import { useSharedDeviceTraffic } from '../components/DeviceTrafficProvider'
import type { Overview } from '../types'
import { t } from '../i18n'
import { statusLabel } from '../status'
import { formatRate } from '../trafficFormat'

const qnapBuild = isNASBuild

export function DashboardPage({ overview, onOpenNetwork, onChanged }: { overview: Overview | null; onOpenNetwork: (action: 'start' | 'stop' | 'cleanup') => void; onChanged: () => Promise<void> }) {
  const [lifecycleBusy, setLifecycleBusy] = useState(false)
  const [restarting, setRestarting] = useState(false)
  const [controlError, setControlError] = useState('')
  const [pendingAction, setPendingAction] = useState<'stop' | 'reload' | null>(null)
  const actionDialog = useRef<HTMLDialogElement>(null)
  const running = overview?.status.gateway === 'running' || overview?.status.gateway === 'degraded'
  const stopped = overview?.status.gateway === 'stopped'
  const interrupted = overview?.status.runtime_state === 'interrupted'
  const warnings = overview?.warnings.filter(item => !(interrupted && item.includes('interrupted by a system reboot'))) ?? []
  const { traffic, history, error } = useSharedDeviceTraffic()
  const rates = traffic?.gateway_rates ?? { upload: 0, download: 0 }

  useLayoutEffect(() => {
    if (!pendingAction || !actionDialog.current) return
    const dialog = actionDialog.current
    dialog.showModal()
    return () => dialog.close()
  }, [pendingAction])

  const runQNAPLifecycle = async (action: 'start' | 'stop') => {
    if (!qnapBuild || lifecycleBusy || restarting) return
    if (action === 'stop' ? !running && !interrupted : !stopped || interrupted) return
    setLifecycleBusy(true)
    setControlError('')
    try {
      const operation = await api.gateway(action)
      await waitForOperation(operation.id)
      await onChanged()
    } catch (cause) {
      setControlError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLifecycleBusy(false)
    }
  }

  const restartGateway = async () => {
    if (!running || interrupted || restarting || lifecycleBusy) return
    setRestarting(true)
    setControlError('')
    try {
      const operation = await api.gateway('reload')
      await waitForOperation(operation.id)
      await onChanged()
    } catch (cause) {
      setControlError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setRestarting(false)
    }
  }

  const primaryAction = interrupted ? 'cleanup' : running ? 'stop' : 'start'
  const primaryLabel = lifecycleBusy
    ? t('正在执行…')
    : t(interrupted ? '安全清理旧状态' : running ? '停止网关' : '启动网关')
  const dismissGatewayAction = () => {
    actionDialog.current?.close()
    setPendingAction(null)
  }
  const confirmGatewayAction = () => {
    if (!running || interrupted || restarting || lifecycleBusy) return
    dismissGatewayAction()
    if (pendingAction === 'stop') void runQNAPLifecycle('stop')
    if (pendingAction === 'reload') void restartGateway()
  }

  return <>
    <PageHeader
      eyebrow={qnapBuild ? 'NAS GATEWAY' : 'CONTROL CENTER'}
      title={qnapBuild ? (product.platform === 'qnap' ? 'QNAP 网关总览' : 'NAS 网关总览') : '全屋网关，一眼可见'}
      description={qnapBuild ? '网关状态、实时流量与运行控制。' : 'OpenSurge 负责网关生命周期；mihomo 是当前代理引擎。'}
      action={<div className="dashboard-header-actions">
        <button type="button" className={interrupted ? 'primary' : running ? 'danger' : 'primary'} disabled={!overview || lifecycleBusy || restarting || (!running && !stopped && !interrupted)} onClick={event => {
          if (!qnapBuild) return onOpenNetwork(primaryAction)
          if (primaryAction !== 'stop') return void runQNAPLifecycle(primaryAction === 'cleanup' ? 'stop' : 'start')
          event.currentTarget.focus({ preventScroll: true })
          setPendingAction('stop')
        }}>{primaryLabel}</button>
        <button className="gateway-reload-button" type="button" disabled={!overview || !running || interrupted || restarting || lifecycleBusy} onClick={event => {
          if (!qnapBuild) return void restartGateway()
          event.currentTarget.focus({ preventScroll: true })
          setPendingAction('reload')
        }}>{t(restarting ? '正在重启…' : '重启网关')}</button>
      </div>}
    />
    {interrupted && <div className="notice warn" role="status"><strong>{t(qnapBuild ? '上一次网关运行被容器或 NAS 重启中断。' : '上一次网关运行被 Mac 重启中断。')}</strong> {t(qnapBuild ? '请先安全清理旧状态。' : '请安全清理旧状态，再重新启动完整网关。')}</div>}
    {controlError && <div className="notice warn" role="alert"><strong>{t('网关操作失败')}</strong><p>{controlError}</p></div>}
    {warnings.length ? <div className="dashboard-warning-stack" role="status">{warnings.map(item => <div className="notice warn" key={item}>{item}</div>)}</div> : null}
    {qnapBuild ? <>
      <CardGrid label={t('网关运行概览')}>
        <MetricCard label="网关" value={statusLabel(overview?.status.gateway, overview?.status.runtime_state)} note={overview?.status.lan_ip || '—'} tone={overview?.status.gateway === 'running' ? 'ok' : undefined} />
        <MetricCard label="上传" value={formatRate(rates.upload)} note={t('峰值 {{rate}}', { rate: formatRate(Math.max(rates.upload, ...history.map(point => point.upload))) })} />
        <MetricCard label="下载" value={formatRate(rates.download)} note={t('峰值 {{rate}}', { rate: formatRate(Math.max(rates.download, ...history.map(point => point.download))) })} />
        <MetricCard label="活动连接" value={traffic ? traffic.totals.active_connections + traffic.gateway_local.active_connections + traffic.unclassified_connections : '—'} note={traffic && t('{{count}} 台设备接入', { count: String(traffic.totals.devices) })} />
      </CardGrid>
      <div className="ui-monitor-stack">
        <GatewayHealthCard overview={overview} />
        <TrafficTrendCard title="流量趋势" subtitle="近 60 秒网关流量" history={history} className="gateway-trend-card" />
      </div>
    </> : <>
      <section className="dashboard-live-grid">
        <GatewayHealthCard overview={overview} />
        <LiveRateCard direction="upload" value={rates.upload} history={history} />
        <LiveRateCard direction="download" value={rates.download} history={history} />
      </section>
      <section className="dashboard-monitor-grid">
        <ActivityCard traffic={traffic} />
        <TrafficTrendCard title="流量趋势" subtitle="近 60 秒网关流量" history={history} className="gateway-trend-card" />
      </section>
    </>}
    <DeviceTrafficPanel gateway={overview?.status.gateway} traffic={traffic} history={history} error={error} />
    {pendingAction && <dialog ref={actionDialog} className="reload-dialog gateway-action-dialog" aria-labelledby="gateway-action-title" aria-describedby="gateway-action-impact" onCancel={event => {
      event.preventDefault()
      dismissGatewayAction()
    }}>
      <h2 id="gateway-action-title">{t(pendingAction === 'stop' ? '停止网关？' : '重启网关？')}</h2>
      <p id="gateway-action-impact">{t(pendingAction === 'stop'
        ? '使用此网关或 DNS 的设备可能断网，直到网关重新启动或设备改用其他网关。'
        : '重启期间，使用此网关的设备可能短暂断网。')}</p>
      <div className="dialog-actions">
        <button type="button" onClick={dismissGatewayAction}>{t('取消')}</button>
        <button className="danger" type="button" disabled={!running || interrupted} onClick={confirmGatewayAction}>{t(pendingAction === 'stop' ? '确认停止' : '确认重启')}</button>
      </div>
    </dialog>}
  </>
}
