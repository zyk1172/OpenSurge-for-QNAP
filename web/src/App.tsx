import { isNASBuild, product } from './product'
import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent } from 'react'
import { api, authenticationRequiredEvent, RequestError } from './api'
import { CommandPalette } from './components/CommandPalette'
import { PageErrorBoundary } from './components/PageErrorBoundary'
import { DeviceTrafficProvider } from './components/DeviceTrafficProvider'
import { SpeedMonitor } from './components/SpeedMonitor'
import { ConnectionRefreshPrompts, queueConnectionRefreshSuggestion, type ConnectionRefreshSuggestion, type ConnectionRefreshSuggestionItem } from './components/ConnectionRefreshPrompts'
import { OperationNotifications, type OperationNotification, type OperationNotificationItem } from './components/OperationNotifications'
import { OperationProgress } from './components/OperationProgress'
import { LanguageSelector } from './components/LanguageSelector'
import { RecoveryBanner, StatusDot } from './components/Common'
import { ShellIcon } from './components/ShellIcon'
import { DashboardPage } from './pages/DashboardPage'
import type { PoliciesViewState } from './pages/PoliciesPage'
import { needsNetworkRecoveryWarning, statusLabel } from './status'
import { operationStatusUnknownMessage } from './operations'
import type { Overview } from './types'
import { activateLanguage, cacheRequestedLanguage, initialRequestedLanguage, isRequestedLanguage, prepareLanguage, t, type RequestedLanguage } from './i18n'

const CloudflareOptimizerPage = lazy(() => import('./pages/CloudflareOptimizerPage').then(module => ({ default: module.CloudflareOptimizerPage })))
const ConnectivityPage = lazy(() => import('./pages/ConnectivityPage').then(module => ({ default: module.ConnectivityPage })))
const DevicesPage = lazy(() => import('./pages/DevicesPage').then(module => ({ default: module.DevicesPage })))
const DiagnosticsPage = lazy(() => import('./pages/DiagnosticsPage').then(module => ({ default: module.DiagnosticsPage })))
const NetworkPage = lazy(() => import('./pages/NetworkPage').then(module => ({ default: module.NetworkPage })))
const TrafficAnalysisPage = lazy(() => import('./pages/TrafficAnalysisPage').then(module => ({ default: module.TrafficAnalysisPage })))
const QNAPNetworkPage = lazy(() => import('./pages/QNAPNetworkPage').then(module => ({ default: module.QNAPNetworkPage })))
const QNAPManagementPage = lazy(() => import('./pages/QNAPManagementPage').then(module => ({ default: module.QNAPManagementPage })))
const PoliciesPage = lazy(() => import('./pages/PoliciesPage').then(module => ({ default: module.PoliciesPage })))
const SourcesPage = lazy(() => import('./pages/SourcesPage').then(module => ({ default: module.SourcesPage })))
const QNAPSourcesPage = lazy(() => import('./pages/QNAPSourcesPage').then(module => ({ default: module.QNAPSourcesPage })))
const TutorialPage = lazy(() => import('./pages/TutorialPage').then(module => ({ default: module.TutorialPage })))

type Page = 'dashboard' | 'network' | 'cloudflare' | 'sources' | 'devices' | 'policies' | 'management' | 'connectivity' | 'diagnostics' | 'traffic' | 'tutorial'
type NetworkNavigationTarget = 'none' | 'control' | 'bottom'
type NavGroup = 'control' | 'observe'
type NavItem = { id: Page; label: string; group: NavGroup; qnapOnly?: boolean }

const qnapBuild = isNASBuild
const releaseTag = import.meta.env.VITE_OPENSURGE_RELEASE_TAG

export const nav: readonly NavItem[] = [
  { id: 'dashboard', label: '总览', group: 'control' },
  { id: 'network', label: '网络设置', group: 'control' },
  { id: 'sources', label: '代理与规则源', group: 'control' },
  { id: 'devices', label: '设备', group: 'control' },
  { id: 'policies', label: '策略', group: 'control' },
  { id: 'connectivity', label: '连通性', group: 'observe' },
  { id: 'diagnostics', label: '诊断', group: 'observe' },
  { id: 'traffic', label: '流量分析', group: 'observe' },
  { id: 'management', label: '管理', group: 'observe', qnapOnly: true },
  { id: 'tutorial', label: '教程', group: 'observe', qnapOnly: true },
  { id: 'cloudflare', label: 'Cloudflare 优选', group: 'observe', qnapOnly: true },
]

const availableNav = nav.filter(item => !item.qnapOnly || qnapBuild)
const commandItems = availableNav.map(item => ({ id: item.id, label: item.label, icon: item.id }))

function currentPage(): Page {
  const candidate = window.location.pathname.split('/').filter(Boolean)[0] as Page | undefined
  return availableNav.some(item => item.id === candidate) ? candidate! : 'dashboard'
}

function initialSidebarCompact() {
  return window.localStorage.getItem('opensurge-sidebar') === 'compact'
}

function animateButtonActivation(event: MouseEvent) {
  if (!(event.target instanceof Element) || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
  const button = event.target.closest('button:not(:disabled):not([aria-disabled="true"]), summary, a.sidebar-round-control')
  if (!button?.animate) return
  button.animate([
    { scale: '.95', filter: 'brightness(1.34)' },
    { scale: '1.025', filter: 'brightness(1.16)', offset: .55 },
    { scale: '1', filter: 'brightness(1)' },
  ], { duration: 360, easing: 'cubic-bezier(.18,.85,.3,1)' })
}

function focusGatewayControl(target: Exclude<NetworkNavigationTarget, 'none'>) {
  const control = document.getElementById('gateway-control')
  if (!(control instanceof HTMLButtonElement)) return
  const reducedMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (target === 'bottom') {
    window.scrollTo?.({ top: document.documentElement.scrollHeight, behavior: reducedMotion ? 'auto' : 'smooth' })
  } else {
    control.scrollIntoView?.({ behavior: reducedMotion ? 'auto' : 'smooth', block: 'center' })
  }
  if (!control.disabled) control.focus({ preventScroll: true })
}

function networkNavigationHash(target: NetworkNavigationTarget) {
  if (target === 'control') return '#gateway-control'
  if (target === 'bottom') return '#gateway-control-bottom'
  return ''
}

export function App() {
  const [page, setPage] = useState<Page>(currentPage)
  const [overview, setOverview] = useState<Overview | null>(null)
  const [error, setError] = useState('')
  const [authenticationRequired, setAuthenticationRequired] = useState(false)
  const [language, setLanguage] = useState<RequestedLanguage>(initialRequestedLanguage)
  const [languageChanging, setLanguageChanging] = useState(false)
  const [policiesViewState, setPoliciesViewState] = useState<PoliciesViewState>({ search: '', scope: 'global', activeGroup: null })
  const [sleepPreventionChanging, setSleepPreventionChanging] = useState(false)
  const [notifications, setNotifications] = useState<OperationNotificationItem[]>([])
  const [connectionRefreshSuggestions, setConnectionRefreshSuggestions] = useState<ConnectionRefreshSuggestionItem[]>([])
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarCompact, setSidebarCompact] = useState(initialSidebarCompact)
  const [commandOpen, setCommandOpen] = useState(false)
  const notificationID = useRef(0)
  const connectionRefreshSuggestionID = useRef(0)
  const sleepPreventionGeneration = useRef(0)
  const languageGeneration = useRef(0)
  const policiesScrollPosition = useRef<number | null>(null)
  const pageRef = useRef(page)
  const pageDirty = useRef(false)
  const pageLocation = useRef(window.location.pathname + window.location.search + window.location.hash)
  const drawerRef = useRef<HTMLElement>(null)
  const drawerCloseRef = useRef<HTMLButtonElement>(null)
  const drawerButtonRef = useRef<HTMLButtonElement>(null)
  const restoreDrawerFocus = useRef(false)
  pageRef.current = page

  const markPageDirty = useCallback((dirty: boolean) => { pageDirty.current = dirty }, [])
  const allowPageChange = useCallback((next: Page) => {
    if (next === pageRef.current) return true
    const prompt = pageRef.current === 'devices'
      ? '设备页还有尚未保存的修改，确定离开并放弃这些修改吗？'
      : '当前页面有尚未保存的修改。确定放弃修改并离开吗？'
    if (pageDirty.current && !window.confirm(t(prompt))) return false
    pageDirty.current = false
    if (pageRef.current === 'policies') policiesScrollPosition.current = window.scrollY
    return true
  }, [])

  useEffect(() => {
    const warn = (event: BeforeUnloadEvent) => {
      if (!pageDirty.current) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [])

  useLayoutEffect(() => {
    if (!sidebarOpen) {
      if (restoreDrawerFocus.current) {
        restoreDrawerFocus.current = false
        drawerButtonRef.current?.focus({ preventScroll: true })
      }
      return
    }
    restoreDrawerFocus.current = true
    drawerCloseRef.current?.focus({ preventScroll: true })
    const mobile = window.matchMedia?.('(max-width: 860px)')
    const onBreakpoint = (event: MediaQueryListEvent) => {
      if (!event.matches) setSidebarOpen(false)
    }
    mobile?.addEventListener?.('change', onBreakpoint)
    return () => mobile?.removeEventListener?.('change', onBreakpoint)
  }, [sidebarOpen])

  const handleDrawerKey = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (!sidebarOpen) return
    if (event.key === 'Escape') {
      event.preventDefault()
      setSidebarOpen(false)
      return
    }
    if (event.key !== 'Tab') return
    const controls = Array.from(drawerRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href]') ?? [])
      .filter(control => control.getClientRects().length > 0)
    const boundary = event.shiftKey ? controls[0] : controls.at(-1)
    if (boundary && document.activeElement === boundary) {
      event.preventDefault()
      const next = event.shiftKey ? controls.at(-1) : controls[0]
      next?.focus()
    }
  }

  useEffect(() => {
    document.documentElement.dataset.theme = 'dark'
    window.localStorage.removeItem('opensurge-theme')
  }, [])

  useEffect(() => {
    if (!sidebarOpen && !commandOpen) return
    const previousBodyOverflow = document.body.style.overflow
    const previousRootOverflow = document.documentElement.style.overflow
    document.body.style.overflow = 'hidden'
    document.documentElement.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previousBodyOverflow
      document.documentElement.style.overflow = previousRootOverflow
    }
  }, [sidebarOpen, commandOpen])

  useEffect(() => {
    window.localStorage.setItem('opensurge-sidebar', sidebarCompact ? 'compact' : 'expanded')
  }, [sidebarCompact])

  useEffect(() => {
    activateLanguage(language)
    cacheRequestedLanguage(language)
  }, [language])

  useEffect(() => {
    const openCommandPalette = (event: KeyboardEvent) => {
      if (sidebarOpen || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k') return
      event.preventDefault()
      setCommandOpen(current => !current)
    }
    window.addEventListener('keydown', openCommandPalette)
    return () => window.removeEventListener('keydown', openCommandPalette)
  }, [sidebarOpen])

  const commitLanguage = useCallback(async (nextLanguage: RequestedLanguage) => {
    await prepareLanguage(nextLanguage)
    activateLanguage(nextLanguage)
    setLanguage(nextLanguage)
  }, [])

  const refresh = useCallback(async () => {
    const sleepGeneration = sleepPreventionGeneration.current
    const requestedLanguageGeneration = languageGeneration.current
    try {
      const nextOverview = await api.overview()
      setOverview(current => sleepGeneration === sleepPreventionGeneration.current || !current
        ? nextOverview
        : { ...nextOverview, sleep_prevention: current.sleep_prevention })
      setError('')
      if (requestedLanguageGeneration === languageGeneration.current && isRequestedLanguage(nextOverview.ui_preferences?.language)) {
        await commitLanguage(nextOverview.ui_preferences.language)
      }
    } catch (cause) {
      if (cause instanceof RequestError && cause.status === 401) {
        setAuthenticationRequired(true)
        setError('')
        return
      }
      setError(cause instanceof Error ? cause.message : String(cause))
    }
  }, [commitLanguage])

  const changeLanguage = async (nextLanguage: RequestedLanguage) => {
    if (languageChanging || nextLanguage === language) return
    const previousLanguage = language
    languageGeneration.current += 1
    setLanguageChanging(true)
    try {
      await commitLanguage(nextLanguage)
      const preferences = await api.setUIPreferences({ language: nextLanguage })
      languageGeneration.current += 1
      await commitLanguage(preferences.language)
      await refresh()
    } catch (cause) {
      languageGeneration.current += 1
      await commitLanguage(previousLanguage)
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setLanguageChanging(false)
    }
  }

  useEffect(() => {
    const requireAuthentication = () => {
      setAuthenticationRequired(true)
      setError('')
    }
    window.addEventListener(authenticationRequiredEvent, requireAuthentication)
    return () => window.removeEventListener(authenticationRequiredEvent, requireAuthentication)
  }, [])

  useEffect(() => {
    if (authenticationRequired) return
    let events: EventSource | null = null
    let fetching = false
    let lastRefresh = 0
    const refreshVisible = async () => {
      if (fetching || document.visibilityState === 'hidden') return
      fetching = true
      try {
        await refresh()
      } finally {
        fetching = false
        lastRefresh = Date.now()
      }
    }
    const updateSubscription = () => {
      if (document.visibilityState === 'hidden') {
        events?.close()
        events = null
        return
      }
      void refreshVisible()
      if (!events && typeof EventSource !== 'undefined') {
        events = new EventSource('/api/v1/events')
        events.addEventListener('state', () => void refreshVisible())
      }
    }
    updateSubscription()
    document.addEventListener('visibilitychange', updateSubscription)
    const timer = window.setInterval(() => {
      if (events?.readyState !== 1 || Date.now() - lastRefresh >= 30_000) void refreshVisible()
    }, 8000)
    return () => {
      window.clearInterval(timer)
      events?.close()
      document.removeEventListener('visibilitychange', updateSubscription)
    }
  }, [authenticationRequired, refresh])

  useEffect(() => {
    const onPop = () => {
      const next = currentPage()
      if (!allowPageChange(next)) {
        history.pushState({}, '', pageLocation.current)
        return
      }
      pageLocation.current = window.location.pathname + window.location.search + window.location.hash
      setPage(next)
      setSidebarOpen(false)
      setCommandOpen(false)
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [allowPageChange])

  const go = (next: Page, networkTarget: NetworkNavigationTarget = 'none') => {
    if (!allowPageChange(next)) return
    setSidebarOpen(false)
    const destination = `/${next}${networkNavigationHash(networkTarget)}`
    if (next === page) {
      if (networkTarget !== 'none') {
        history.replaceState({}, '', destination)
        pageLocation.current = destination
        focusGatewayControl(networkTarget)
      }
      return
    }
    history.pushState({}, '', destination)
    pageLocation.current = destination
    setPage(next)
  }

  const selectCommandItem = (id: string) => {
    const target = availableNav.find(item => item.id === id)
    if (!target) return
    setCommandOpen(false)
    go(target.id)
  }

  const setSleepPrevention = async (enabled: boolean) => {
    if (sleepPreventionChanging) return
    sleepPreventionGeneration.current += 1
    setSleepPreventionChanging(true)
    try {
      const sleepPrevention = await api.setSleepPrevention(enabled)
      sleepPreventionGeneration.current += 1
      setOverview(current => current ? { ...current, sleep_prevention: sleepPrevention } : current)
      await refresh()
    } catch (cause) {
      sleepPreventionGeneration.current += 1
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setSleepPreventionChanging(false)
    }
  }

  const notify = useCallback((notification: OperationNotification) => {
    const uncertain = notification.message.includes(operationStatusUnknownMessage) || notification.message.includes(t(operationStatusUnknownMessage))
    const item = { ...notification, title: uncertain ? t('结果尚未确认') : notification.title, id: ++notificationID.current }
    setNotifications(current => [...current, item].slice(-3))
  }, [])

  const dismissNotification = useCallback((id: number) => {
    setNotifications(current => current.filter(notification => notification.id !== id))
  }, [])

  const suggestConnectionRefresh = useCallback((suggestion: ConnectionRefreshSuggestion) => {
    const id = ++connectionRefreshSuggestionID.current
    setConnectionRefreshSuggestions(current => queueConnectionRefreshSuggestion(current, suggestion, id))
  }, [])

  const dismissConnectionRefreshSuggestion = useCallback((id: number) => {
    setConnectionRefreshSuggestions(current => current.filter(suggestion => suggestion.id !== id))
  }, [])

  useEffect(() => {
    if (overview && overview.status.gateway !== 'running') setConnectionRefreshSuggestions([])
  }, [overview?.status.gateway])

  const updatePoliciesViewState = useCallback((patch: Partial<PoliciesViewState>) => {
    setPoliciesViewState(current => {
      const next = { ...current, ...patch }
      return next.search === current.search && next.scope === current.scope && next.activeGroup === current.activeGroup ? current : next
    })
  }, [])

  const updatePoliciesScrollPosition = useCallback((scrollY: number) => {
    policiesScrollPosition.current = scrollY
  }, [])

  const activeItem = availableNav.find(item => item.id === page) ?? availableNav[0]
  const gatewayStatus = statusLabel(overview?.status.gateway, overview?.status.runtime_state)
  const controlNav = availableNav.filter(item => item.group === 'control')
  const observeNav = availableNav.filter(item => item.group === 'observe')
  const gatewayRunning = overview?.status.gateway === 'running' || overview?.status.gateway === 'degraded'

  return <DeviceTrafficProvider gateway={gatewayRunning ? 'running' : overview?.status.gateway} enabled={!authenticationRequired && (page === 'dashboard' || (qnapBuild && gatewayRunning))}>
    <div className={`app-shell ${sidebarCompact ? 'sidebar-compact' : ''} ${sidebarOpen ? 'mobile-nav-open' : ''}`} onClickCapture={qnapBuild ? animateButtonActivation : undefined}>
    <div className="app-wallpaper" aria-hidden="true"><span className="wallpaper-orb one" /><span className="wallpaper-orb two" /><span className="wallpaper-orb three" /></div>
    {sidebarOpen && <div className="mobile-nav-backdrop" aria-hidden="true" onClick={() => setSidebarOpen(false)} />}
    <aside ref={drawerRef} id="main-navigation" className="sidebar" role={sidebarOpen ? 'dialog' : undefined} aria-modal={sidebarOpen || undefined} aria-label={sidebarOpen ? t('主导航') : undefined} onKeyDown={handleDrawerKey}>
      <div className="sidebar-brand-row">
        <div className="brand"><img className="brand-mark" src="/opensurge-icon.png" alt="" aria-hidden="true" /><div><strong>OpenSurge</strong><small>{qnapBuild ? product.name.replace('OpenSurge ', '') : 'for Mac'}</small></div></div>
        <button type="button" className="sidebar-collapse" aria-label="Toggle compact navigation" aria-pressed={sidebarCompact} onClick={() => setSidebarCompact(current => !current)}><ShellIcon name="collapse" /></button>
        <button ref={drawerCloseRef} type="button" className="mobile-sidebar-close" aria-label={t('关闭导航')} onClick={() => setSidebarOpen(false)}>×</button>
      </div>
      <div className="sidebar-nav-scroll">
        <small className="nav-section-label">{t('控制')}</small>
        <nav aria-label="OpenSurge sections">
          {controlNav.map(item => <button key={item.id} className={page === item.id ? 'active' : ''} aria-current={page === item.id ? 'page' : undefined} title={t(item.label)} onClick={() => go(item.id)}><span className="nav-icon"><ShellIcon name={item.id} /></span><span className="nav-label">{t(item.label)}</span></button>)}
        </nav>
        <small className="nav-section-label secondary">{t('观察')}</small>
        <nav aria-label="OpenSurge observability">
          {observeNav.map(item => <button key={item.id} className={page === item.id ? 'active' : ''} aria-current={page === item.id ? 'page' : undefined} title={t(item.label)} onClick={() => go(item.id)}><span className="nav-icon"><ShellIcon name={item.id} /></span><span className="nav-label">{t(item.label)}</span></button>)}
        </nav>
      </div>
      {qnapBuild && !authenticationRequired && <SpeedMonitor gateway={overview?.status.gateway} sidebarCompact={sidebarCompact} />}
      {qnapBuild ? <div className="sidebar-bottom-controls" aria-label={t('快捷控制')}>
        <span className="sidebar-round-control" role="status" aria-label={gatewayStatus} title={gatewayStatus}><span className={`mp-status-light ${gatewayRunning ? 'ok' : ''}`} /></span>
        <LanguageSelector language={language} changing={languageChanging} onChange={next => void changeLanguage(next)} />
        <a className="sidebar-round-control sidebar-github-button" href="https://github.com/zyk1172/OpenSurge-for-QNAP" target="_blank" rel="noreferrer" aria-label="GitHub" title="GitHub"><ShellIcon name="github" /></a>
      </div> : <>
        <div className="sidebar-controls">
          <LanguageSelector language={language} changing={languageChanging} onChange={next => void changeLanguage(next)} />
          <a className="theme-toggle sidebar-theme-toggle sidebar-github-link" href="https://github.com/zyk1172/OpenSurge-for-QNAP" target="_blank" rel="noreferrer" aria-label="GitHub"><ShellIcon name="github" /><span>GitHub</span></a>
          <label className={`sidebar-switch ${overview?.sleep_prevention?.active ? 'active' : ''}`} title={t('阻止空闲睡眠和合盖睡眠。合盖运行可能明显增加耗电与发热，请勿放入不通风的包内。')}><input type="checkbox" checked={overview?.sleep_prevention?.active ?? false} disabled={!overview || sleepPreventionChanging} onChange={event => void setSleepPrevention(event.target.checked)} /><span><strong>{t(sleepPreventionChanging ? '正在切换…' : '合盖保持运行')}</strong><small>{t(overview?.sleep_prevention?.active ? '系统睡眠已临时禁用' : '默认关闭 · 本次运行有效')}</small></span></label>
          {overview?.sleep_prevention?.error && <small className="sidebar-control-error" role="status">{overview.sleep_prevention.error}</small>}
        </div>
        <div className="sidebar-status"><StatusDot status={overview?.status.gateway ?? 'unreachable'} /><div><strong>{gatewayStatus}</strong><small>{`${releaseTag} Wind Rose`}</small></div></div>
      </>}
    </aside>
    <main className="workspace" inert={sidebarOpen}>
      <header className="workspace-toolbar">
        <div className="workspace-toolbar-start">
          <button ref={drawerButtonRef} type="button" className="mobile-menu-button" aria-label={t('打开导航')} aria-controls="main-navigation" aria-expanded={sidebarOpen} onClick={() => setSidebarOpen(true)}><ShellIcon name="menu" /></button>
          <button type="button" className="global-search-trigger" aria-label={t('打开快速跳转')} onClick={() => setCommandOpen(true)}>
            <ShellIcon name="search" />
            <span className="global-search-copy"><strong>{t('搜索页面、功能或状态…')}</strong><small>{t(activeItem.label)}</small></span>
            <kbd>⌘ K</kbd>
          </button>
        </div>
      </header>
      <div className="workspace-canvas">
        {authenticationRequired ? <section className="session-expired" role="alert"><span aria-hidden="true">!</span><div><h1>{t('Web GUI 与 OpenSurge 的安全连接已过期')}</h1>{qnapBuild ? <p><a href="/auth/">重新登录</a></p> : <p>{t('请点击 macOS 菜单栏中的 OpenSurge 图标，然后选择“打开 OpenSurge 面板”。')}</p>}</div></section> : <>
          {!qnapBuild && overview?.recovery.required && needsNetworkRecoveryWarning(overview.recovery.stage) && <RecoveryBanner recovery={overview.recovery.stage} onOpen={() => go('network', 'control')} />}
          {error && <div className="error-banner" role="alert"><span>!</span><p>{error}</p><button onClick={() => void refresh()}>{t('重试')}</button></div>}
          <PageErrorBoundary key={page}>
            <Suspense fallback={<section className="section" role="status">{t('正在加载页面…')}</section>}>
            {page === 'dashboard' && <DashboardPage overview={overview} onChanged={refresh} onOpenNetwork={action => go('network', action === 'cleanup' ? 'control' : action === 'stop' ? 'bottom' : 'none')} />}
            {page === 'network' && (qnapBuild
              ? <QNAPNetworkPage overview={overview} onChanged={refresh} onNavigate={() => go('sources')} onNotify={notify} onDirtyChange={markPageDirty} />
              : <NetworkPage overview={overview} onChanged={refresh} onNavigate={() => go('devices')} onNotify={notify} />)}
            {page === 'cloudflare' && qnapBuild && <CloudflareOptimizerPage onDirtyChange={markPageDirty} />}
            {page === 'sources' && (qnapBuild
              ? <QNAPSourcesPage overview={overview} onChanged={refresh} onNotify={notify} onDirtyChange={markPageDirty} />
              : <SourcesPage overview={overview} onChanged={refresh} onNotify={notify} />)}
            {page === 'devices' && <DevicesPage overview={overview} onChanged={refresh} onNavigate={go} onDirtyChange={markPageDirty} onNotify={notify} />}
            {page === 'policies' && <PoliciesPage overview={overview} onChanged={refresh} onSuggestConnectionRefresh={suggestConnectionRefresh} viewState={policiesViewState} onViewStateChange={updatePoliciesViewState} restoreScrollY={policiesScrollPosition.current} onScrollPositionChange={updatePoliciesScrollPosition} />}
            {page === 'management' && qnapBuild && <QNAPManagementPage />}
            {page === 'connectivity' && <ConnectivityPage overview={overview} onChanged={refresh} />}
            {page === 'diagnostics' && <DiagnosticsPage overview={overview} />}
            {page === 'traffic' && <TrafficAnalysisPage />}
            {page === 'tutorial' && qnapBuild && <TutorialPage />}
                      </Suspense>
          </PageErrorBoundary>
        </>}
      </div>
    </main>
    <CommandPalette open={commandOpen} activeID={page} items={commandItems} onClose={() => setCommandOpen(false)} onSelect={selectCommandItem} />
    {!authenticationRequired && <div className="bottom-right-stack" inert={sidebarOpen || commandOpen}>
      <ConnectionRefreshPrompts suggestions={connectionRefreshSuggestions} onDismiss={dismissConnectionRefreshSuggestion} onRefreshed={refresh} />
      <OperationProgress onOpenDiagnostics={() => go('diagnostics')} />
    </div>}
    <div inert={sidebarOpen}><OperationNotifications notifications={notifications} onDismiss={dismissNotification} /></div>
    </div>
  </DeviceTrafficProvider>
}
