import type { APIError, ConfigFile, ConnectionRefreshResult, ConnectivityResponse, ControlConfig, DevicePolicyDocument, DevicesResponse, DeviceTraffic, Diagnostics, DoctorRunStatus, GatewayPlan, LocalRouting, LocalRoutingMode, NetworkDefaults, NetworkInterfacesResponse, Operation, Overview, PolicySet, PolicyWorkspaceRequest, PolicyWorkspaceSnapshot, ProfileOverlay, ProfileOverlayDocument, ProfileOverlayPreview, ProxyGroup, ProxyHealthSnapshot, ProxyHealthTestResponse, SleepPreventionStatus, Source, SourceSnapshotFile, TailscaleDiscoveryResponse, TailscaleResponse, TailscaleUpdate, UIPreferences, HostHostsSync, TrafficConnections, TrafficReport, TrafficReportStatus } from './types'
import { getOperation, markOperationConnection, operationStatusUnknownMessage, recordOperation } from './operations'
import { t } from './i18n'

export class RequestError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message)
  }
}

export const authenticationRequiredEvent = 'opensurge:authentication-required'

let operationIDCounter = 0

// crypto.randomUUID() is restricted to secure browser contexts in some engines.
// QNAP is commonly administered over plain LAN HTTP, so operation correlation
// must not depend on that API being available. These IDs are request correlation
// keys, not authentication secrets.
export function createOperationID(): string {
  const cryptoAPI = globalThis.crypto
  if (cryptoAPI && typeof cryptoAPI.randomUUID === 'function') return cryptoAPI.randomUUID()

  if (cryptoAPI && typeof cryptoAPI.getRandomValues === 'function') {
    const bytes = new Uint8Array(16)
    cryptoAPI.getRandomValues(bytes)
    return `op-${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}`
  }

  operationIDCounter += 1
  const randomPart = Math.random().toString(36).slice(2, 14)
  return `op-${Date.now().toString(36)}-${operationIDCounter.toString(36)}-${randomPart}`
}

async function controlResponse(path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers: init?.body instanceof FormData ? init.headers : { 'Content-Type': 'application/json', ...init?.headers },
  })
  if (!response.ok) {
    if (response.status === 401) window.dispatchEvent(new Event(authenticationRequiredEvent))
    let payload: APIError = {}
    try { payload = await response.json() as APIError } catch { /* response was not JSON */ }
    throw new RequestError(response.status, payload.error?.code ?? 'request_failed', payload.error?.message ?? response.statusText)
  }
  return response
}

export async function request<T>(path: string, init?: RequestInit): Promise<T> {
  return (await controlResponse(path, init)).json() as Promise<T>
}

export type PolicyTestResult = ProxyHealthTestResponse['results'][number]
export type PolicyTestObserver = { onResult: (result: PolicyTestResult) => void; signal: AbortSignal }

async function policyWorkspaceRequest(action: PolicyWorkspaceRequest, observer?: PolicyTestObserver): Promise<PolicyWorkspaceSnapshot> {
  const response = await controlResponse('/api/v1/policy-workspace', {
    method: 'POST',
    body: JSON.stringify(action),
    ...(observer ? { headers: { Accept: 'text/event-stream' }, signal: observer.signal } : {}),
  })
  // Retain compatibility with services that only return a final JSON snapshot.
  if (!observer || !response.headers.get('Content-Type')?.startsWith('text/event-stream')) return response.json()
  const reader = response.body?.getReader()
  if (!reader) throw new Error(t('节点检测连接已中断，请重试。'))
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      buffer += decoder.decode(value, { stream: !done })
      buffer = buffer.replace(/\r\n/g, '\n')
      let boundary: number
      while ((boundary = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
        if (!data) continue
        const event = JSON.parse(data) as { type: string; result?: PolicyTestResult; workspace?: PolicyWorkspaceSnapshot; error?: string }
        if (event.type === 'error') throw new Error(event.error || t('节点检测连接已中断，请重试。'))
        if (event.type === 'result' && event.result) observer.onResult(event.result)
        if (event.type === 'complete' && event.workspace) return event.workspace
      }
      if (done) throw new Error(t('节点检测连接已中断，请重试。'))
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function operationStatusRequest<T>(path: string): Promise<T> {
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), 5000)
  try { return await request<T>(path, { signal: controller.signal }) }
  finally { window.clearTimeout(timer) }
}

export const api = {
  overview: () => request<Overview>('/api/v1/overview'),
  config: () => request<ControlConfig>('/api/v1/config'),
  configFile: () => request<ConfigFile>('/api/v1/config/file'),
  networkInterfaces: () => request<NetworkInterfacesResponse>('/api/v1/network/interfaces'),
  networkDefaults: (mode: NetworkDefaults['mode']) => request<NetworkDefaults>(`/api/v1/network/defaults?mode=${encodeURIComponent(mode)}`),
  saveConfig: (config: ControlConfig) => request<ControlConfig>('/api/v1/config', { method: 'PUT', headers: { 'If-Match': `"${config.revision}"` }, body: JSON.stringify(config) }),
  applyRuntimeSettings: (config: ControlConfig) => trackedRequest<Operation>('apply-runtime-settings', '/api/v1/config/runtime/apply', { method: 'POST', headers: { 'If-Match': `"${config.revision}"` }, body: JSON.stringify(config) }, true),
  saveConfigFile: (content: string, revision: string) => request<ConfigFile>('/api/v1/config/file', { method: 'PUT', headers: { 'If-Match': `"${revision}"` }, body: JSON.stringify({ content }) }),
  gateway: (action: 'start' | 'stop' | 'reload' | 'restart-mihomo' | 'recover-gateway') => trackedRequest<Operation>(action, `/api/v1/gateway/${action}`, { method: 'POST' }, true),
  setSleepPrevention: (enabled: boolean) => request<SleepPreventionStatus>('/api/v1/sleep-prevention', { method: 'PUT', body: JSON.stringify({ enabled }) }),
  setUIPreferences: (preferences: Pick<UIPreferences, 'language'>) => request<UIPreferences>('/api/v1/ui-preferences', { method: 'PUT', body: JSON.stringify(preferences) }),
  operation: (id: string) => operationStatusRequest<Operation>(`/api/v1/operations/${encodeURIComponent(id)}`),
  operations: () => operationStatusRequest<{ operations: Operation[] }>('/api/v1/operations'),
  gatewayPlan: (routerDHCPDisabled = false) => request<GatewayPlan>('/api/v1/gateway/plan', { method: 'POST', body: JSON.stringify({ router_dhcp_disabled: routerDHCPDisabled }) }),
  recovery: (stage: string) => request('/api/v1/recovery', { method: 'POST', body: JSON.stringify({ stage }) }),
  prepareRecovery: () => request('/api/v1/recovery/prepare', { method: 'POST', body: JSON.stringify({}) }),
  discardRecovery: () => request('/api/v1/recovery/discard', { method: 'POST' }),
  abandonTakeover: () => request('/api/v1/recovery/abandon-takeover', { method: 'POST' }),
  applyStatic: () => request('/api/v1/network/apply-static', { method: 'POST' }),
  probeDHCP: () => request('/api/v1/network/dhcp-probe', { method: 'POST' }),
  confirmRouterRestored: () => request('/api/v1/recovery/router-restored', { method: 'POST' }),
  finishRecoveryManually: () => request('/api/v1/recovery/manual-finish', { method: 'POST', body: JSON.stringify({ router_dhcp_restored_confirmed: true }) }),
  finishRecoveryKeepingStatic: () => request('/api/v1/recovery/keep-static', { method: 'POST', body: JSON.stringify({ keep_static_confirmed: true }) }),
  restoreMacDHCP: () => request('/api/v1/network/restore-dhcp', { method: 'POST' }),
  validateClient: (clientIPv4: string, ipv6Acknowledged: boolean) => request('/api/v1/recovery/client-validated', { method: 'POST', body: JSON.stringify({ client_ipv4: clientIPv4, gateway_dns_confirmed: true, no_explicit_proxy_confirmed: true, ipv6_bypass_warning_confirmed: ipv6Acknowledged }) }),
  skipClientValidation: () => request('/api/v1/recovery/client-validation-skip', { method: 'POST', body: JSON.stringify({ skip_confirmed: true }) }),
  sources: () => request<{ revision: string; sources: Source[] }>('/api/v1/sources'),
  importURL: (name: string, url: string) => request<Source>('/api/v1/sources', { method: 'POST', body: JSON.stringify({ name, kind: 'mihomo_profile', url }) }),
  importFile: (file: File) => {
    const data = new FormData()
    data.set('file', file)
    data.set('name', file.name)
    data.set('kind', 'mihomo_profile')
    return request<Source>('/api/v1/sources', { method: 'POST', body: data })
  },
  refreshSource: (id: string) => request<Source>(`/api/v1/sources/${id}/refresh`, { method: 'POST' }),
  saveSourceRefreshSettings: (id: string, settings: { auto_update?: boolean; interval_minutes?: number }) => request<Source>(`/api/v1/sources/${id}/refresh-settings`, { method: 'PUT', body: JSON.stringify(settings) }),
  applySource: (id: string, revision: string) => trackedRequest<Source>('apply-profile', `/api/v1/sources/${id}/apply`, { method: 'POST', headers: { 'If-Match': `"${revision}"` } }),
  sourceSnapshotLocation: (id: string) => request<SourceSnapshotFile>(`/api/v1/sources/${encodeURIComponent(id)}/snapshot-location`),
  revealSourceSnapshot: (id: string) => request<SourceSnapshotFile>(`/api/v1/sources/${encodeURIComponent(id)}/reveal`, { method: 'POST' }),
  exportSourceSnapshot: (id: string) => request<SourceSnapshotFile>(`/api/v1/sources/${encodeURIComponent(id)}/export`, { method: 'POST' }),
	tailscale: () => request<TailscaleResponse>('/api/v1/tailscale'),
	tailscaleDiscovery: () => request<TailscaleDiscoveryResponse>('/api/v1/tailscale/discovery'),
	saveTailscale: (revision: string, settings: TailscaleUpdate) => trackedRequest<TailscaleResponse>('apply-tailscale', '/api/v1/tailscale', { method: 'PUT', headers: { 'If-Match': `"${revision}"` }, body: JSON.stringify(settings) }),
	forgetTailscaleIdentity: (revision: string) => request<TailscaleResponse>('/api/v1/tailscale/forget-identity', { method: 'POST', headers: { 'If-Match': `"${revision}"` } }),
	profileOverlay: () => request<ProfileOverlay>('/api/v1/profile-overlay'),
	hostHostsSync:()=>request<HostHostsSync>('/api/v1/host-hosts-sync'),
	saveHostHostsSync:(settings:Partial<Pick<HostHostsSync,'enabled'|'auto_update'|'interval_minutes'>>)=>request<HostHostsSync>('/api/v1/host-hosts-sync',{method:'PUT',body:JSON.stringify(settings)}),
	syncHostHostsNow:()=>request<HostHostsSync>('/api/v1/host-hosts-sync',{method:'POST'}),
	saveProfileOverlayDocument: (document: ProfileOverlayDocument, revision: string) => request<ProfileOverlay>('/api/v1/profile-overlay', { method: 'PUT', headers: { 'If-Match': `"${revision}"` }, body: JSON.stringify({ document }) }),
	saveProfileOverlayYAML: (yaml: string, revision: string) => request<ProfileOverlay>('/api/v1/profile-overlay', { method: 'PUT', headers: { 'If-Match': `"${revision}"` }, body: JSON.stringify({ yaml }) }),
	sourcePreview: (id: string) => request<ProfileOverlayPreview>(`/api/v1/sources/${encodeURIComponent(id)}/preview`),
  devices: () => request<DevicesResponse>('/api/v1/devices'),
  deviceTraffic: (signal?: AbortSignal) => request<DeviceTraffic>('/api/v1/device-traffic', { signal }),
  devicePolicy: () => request<DevicePolicyDocument>('/api/v1/device-policy'),
  saveDevicePolicy: (policy: PolicySet, revision: string) => trackedRequest<DevicePolicyDocument>('save-device-policy', '/api/v1/device-policy', { method: 'PUT', headers: { 'If-Match': `"${revision}"` }, body: JSON.stringify(policy) }),
  policies: () => request<{ groups: ProxyGroup[] }>('/api/v1/policies'),
  policyWorkspace: (action: PolicyWorkspaceRequest, observer?: PolicyTestObserver) => policyWorkspaceRequest(action, observer),
  selectPolicy: (group: string, policy: string) => request(`/api/v1/policies/${encodeURIComponent(group)}/selection`, { method: 'POST', body: JSON.stringify({ policy }) }),
  localRouting: () => request<LocalRouting>('/api/v1/local-routing'),
  setLocalRouting: (mode: LocalRoutingMode, globalPolicy?: string) => request<LocalRouting>('/api/v1/local-routing', { method: 'POST', body: JSON.stringify({ mode, global_policy: globalPolicy }) }),
  refreshLocalConnections: () => request<ConnectionRefreshResult>('/api/v1/local-routing/connections/refresh', { method: 'POST' }),
  refreshDeviceConnections: (device: string) => request<ConnectionRefreshResult>(`/api/v1/devices/${encodeURIComponent(device)}/connections/refresh`, { method: 'POST' }),
  refreshPolicyConnections: (group: string) => request<ConnectionRefreshResult>(`/api/v1/policies/${encodeURIComponent(group)}/connections/refresh`, { method: 'POST' }),
  selectDevicePolicy: (device: string, slot: string, policy: string) => request(`/api/v1/devices/${encodeURIComponent(device)}/selectors/${encodeURIComponent(slot)}`, { method: 'POST', body: JSON.stringify({ policy }) }),
  proxyHealth: () => request<ProxyHealthSnapshot>('/api/v1/proxy-health'),
  testProxyHealth: (names: string[]) => request<ProxyHealthTestResponse>('/api/v1/proxy-health/tests', { method: 'POST', body: JSON.stringify({ names }) }),
  connectivity: () => request<ConnectivityResponse>('/api/v1/connectivity'),
  testConnectivity: (targetIDs: string[] = []) => request<ConnectivityResponse>('/api/v1/connectivity/tests', { method: 'POST', body: JSON.stringify({ target_ids: targetIDs }) }),
  refreshProvider: (name: string) => request(`/api/v1/providers/${encodeURIComponent(name)}/refresh`, { method: 'POST' }),
  doctorStatus: () => request<DoctorRunStatus>('/api/v1/doctor'),
  runDoctor: () => request<DoctorRunStatus>('/api/v1/doctor', { method: 'POST' }),
  diagnostics: () => request<Diagnostics>('/api/v1/diagnostics'),
  trafficDiagnostics: () => request<Diagnostics>('/api/v1/diagnostics?connections=0'),
  trafficConnections: () => request<TrafficConnections>('/api/v1/traffic-connections'),
  trafficReport: () => request<TrafficReport | null>('/api/v1/traffic-report'),
  startTrafficReport: (minutes: number) => request<TrafficReportStatus>('/api/v1/traffic-report', { method: 'POST', body: JSON.stringify({ minutes }) }),
  stopTrafficReport: async (startedAt: string) => { await controlResponse(`/api/v1/traffic-report/stop?started_at=${encodeURIComponent(startedAt)}`, { method: 'POST' }) },
}

class OperationStatusUnknownError extends Error {
  constructor() { super(operationStatusUnknownMessage); this.name = 'OperationStatusUnknownError' }
}

// Tracking starts before the mutation is acknowledged. The same observer is
// shared by the page awaiting completion and the global, navigation-safe card.
async function trackedRequest<T>(kind: string, path: string, init: RequestInit, asynchronous = false): Promise<T> {
  const id = createOperationID()
  const now = new Date().toISOString()
  recordOperation({ id, kind, state: 'running', phase: 'submitting', created_at: now, updated_at: now, phase_started_at: now })
  const response = request<T>(path, { ...init, headers: { ...init.headers, [asynchronous ? 'Idempotency-Key' : 'X-OpenSurge-Operation-ID']: id } })
  void waitForOperation(id).catch(() => { /* the card and original caller own feedback */ })
  try {
    const result = await response
    if (asynchronous) {
      recordOperation(result as Operation)
    } else {
      recordOperation({ id, kind, state: 'succeeded' })
      // The final request can win the polling race; retain its last phase and
      // best-effort notices without delaying the next user workflow step.
      void api.operation(id).then(recordOperation).catch(() => {})
    }
    return result
  } catch (cause) {
    if (cause instanceof RequestError) {
      recordOperation({ id, kind, state: 'failed', error: cause.message })
      throw cause
    }
    markOperationConnection(id, 'unknown')
    // Losing the HTTP response is not evidence that a privileged action failed.
    // Keep querying its ID, and never replay the POST/PUT automatically.
    throw new OperationStatusUnknownError()
  }
}

const operationMonitors = new Map<string, Promise<Operation>>()
const operationStatusTimeoutMs = 180_000

export function waitForOperation(id: string, timeoutMs = operationStatusTimeoutMs): Promise<Operation> {
  const existing = operationMonitors.get(id)
  if (existing) return existing
  const monitor = pollOperation(id, timeoutMs)
  operationMonitors.set(id, monitor)
  const finished = () => { operationMonitors.delete(id) }
  void monitor.then(finished, finished)
  return monitor
}

async function pollOperation(id: string, timeoutMs: number): Promise<Operation> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const known = getOperation(id)
    if (known?.state === 'succeeded') return known
    if (known?.state === 'failed') throw new Error(known.error || `${known.kind} failed`)
    try {
      const operation = await api.operation(id)
      recordOperation(operation)
      if (operation.state === 'succeeded') return operation
      if (operation.state === 'failed') throw new RequestError(409, 'operation_failed', operation.error || `${operation.kind} failed`)
    } catch (cause) {
      if (cause instanceof RequestError && cause.code === 'operation_failed') throw cause
      if (cause instanceof RequestError && cause.status === 401) {
        markOperationConnection(id, 'unknown')
        throw cause
      }
      // A correlated configuration request may not have created its operation
      // yet, so its initial 404 is just the handoff window.
      const handingOff = cause instanceof RequestError && cause.status === 404 && known?.phase === 'submitting' && Date.now() - Date.parse(known.created_at || '') < 3000
      if (!handingOff) markOperationConnection(id, 'reconnecting')
    }
    await new Promise(resolve => window.setTimeout(resolve, 500))
  }
  markOperationConnection(id, 'unknown')
  throw new OperationStatusUnknownError()
}

// Discover recent operations after refresh or when they start elsewhere.
// Keep tracking known IDs while leaving older, unobserved records in diagnostics.
export function watchOperations() {
  let stopped = false
  let fetching = false
  const discover = async () => {
    if (stopped || fetching) return
    fetching = true
    try {
      const { operations } = await api.operations()
      if (stopped) return
      for (const operation of operations ?? []) {
        const running = operation.state === 'running'
        const updatedAt = Date.parse(operation.updated_at || operation.created_at || '')
        const recent = Date.now() - updatedAt < operationStatusTimeoutMs
        if (!getOperation(operation.id) && (!running || !recent)) continue
        recordOperation(operation)
        if (!running) continue
        if (recent) {
          void waitForOperation(operation.id).catch(() => {})
        } else {
          markOperationConnection(operation.id, 'unknown')
        }
      }
    } catch { /* normal auth and connection banners handle discovery errors */ }
    finally { fetching = false }
  }
  void discover()
  const timer = window.setInterval(() => void discover(), 4000)
  return () => { stopped = true; window.clearInterval(timer) }
}
