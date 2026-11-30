// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ControlConfig, NetworkDefaults, Operation, Overview } from '../types'

vi.mock('../api', () => ({
  api: {
    config: vi.fn(),
    networkDefaults: vi.fn(),
    gateway: vi.fn(),
    applyRuntimeSettings: vi.fn(),
  },
  request: vi.fn(),
  waitForOperation: vi.fn(async () => ({ id: 'operation', kind: 'apply-runtime-settings', state: 'succeeded', config_revision: 'config-revision' })),
}))

import { api, request, waitForOperation } from '../api'
import { QNAPNetworkPage } from './QNAPNetworkPage'
import { product } from '../product'

const config: ControlConfig = {
  schema_version: 1,
  revision: 'config-revision',
  gateway: { mode: 'same_lan', interface: 'eth0', lan_ip: '192.168.2.241', lan_prefix_len: 24, upstream_interface: 'eth0' },
  dhcp: { enabled: false, range_start: '', range_end: '', lease_time: '12h', domain: 'lan', bypass_gateway: '', bypass_dns: [] },
  dns: { listen: '192.168.2.241', upstream: '127.0.0.1#1053', ipv6: false },
  mihomo: { store_fake_ip: true },
  transparent: { mode: 'tun', strict_route: false, tun_ipv6: 'off' },
  local_system_proxy: { enabled: false },
  lan_proxy: { enabled: false, socks_port: 7891 },
  device_policy: { enabled: true, protected_ipv4: [] },
}

const runtimeOperation: Operation = { id: 'operation', kind: 'apply-runtime-settings', state: 'running' }
const savedOperation: Operation = { ...runtimeOperation, state: 'succeeded', config_revision: config.revision }

const networkDefaults: NetworkDefaults = {
  schema_version: 1,
  mode: 'same_lan',
  snapshot: { network_service: 'QNET', interface: 'eth0', ipv4: '192.168.2.241', subnet_mask: '255.255.255.0', router: '192.168.2.1', dns: ['192.168.2.1'], ipv6_default: false },
  gateway_ipv4: '192.168.2.241',
  lan_prefix_len: 24,
  bypass_dns: [],
  warnings: [],
  blockers: [],
}

const overview: Overview = {
  schema_version: 1,
  revision: 'config-revision',
  topology: 'same_lan',
  drift: false,
  warnings: [],
  status: {
    gateway: 'stopped', runtime_state: 'none', interface: 'eth0', lan_ip: '192.168.2.241', data_plane: 'stopped', routing: 'not_applied',
    dhcp: 'stopped', dhcp_enabled: false, dns: 'running', mihomo: 'stopped', tun: 'stopped', forwarding: 'disabled', dns_ipv6: false,
    tun_ipv6_requested: 'off', ipv6_packet: 'disabled', native_ipv6_available: false, client_count: 0,
  },
  doctor: [], doctor_healthy: true, leases: [], policies: [], providers: { proxy_providers: [], rule_providers: [] },
  recovery: { stage: 'idle', required: false },
  sleep_prevention: { enabled: false, active: false },
}

type HostRoutingFixture = {
  schema_version: number
  supported: boolean
  desired: boolean
  enabled: boolean
  gateway_ready: boolean
  host_ipv4: string
  host_interface: string
  gateway_ipv4: string
  fallback_gateway: string
  dns_redirect: boolean
  dns_preserved?: boolean
  effective_dns_mode?: 'auto' | 'opensurge' | 'host'
  dns_mode: 'auto' | 'opensurge' | 'host'
  protect_tailscale: boolean
  tailscale_detected: boolean
  tailscale_interface: string
  tailscale_dns_protected: boolean
  tailscale_routes_protected: boolean
  checked_at: string
}

let hostRouting: HostRoutingFixture = {
  schema_version: 2,
  supported: true,
  desired: false,
  enabled: false,
  gateway_ready: false,
  host_ipv4: '192.168.2.240',
  host_interface: 'br0',
  gateway_ipv4: '192.168.2.241',
  fallback_gateway: '192.168.2.1',
  dns_redirect: false,
  dns_mode: 'auto',
  protect_tailscale: true,
  tailscale_detected: true,
  tailscale_interface: 'tailscale0',
  tailscale_dns_protected: true,
  tailscale_routes_protected: true,
  checked_at: '2026-09-16T00:00:00Z',
}

describe('QNAPNetworkPage host takeover coexistence controls', () => {
  it('hides host takeover and avoids privileged capability requests on portable NAS', async () => {
    const previous = { ...product }
    Object.assign(product, { platform: 'synology', network_driver: 'macvlan', host_takeover: false, experimental: true })
    try {
      render(<QNAPNetworkPage overview={overview} onChanged={async () => {}} onNotify={() => {}} />)
      await screen.findByRole('heading', { name: 'NAS 宿主网络' })
      await waitFor(() => expect(api.config).toHaveBeenCalled())
      expect(screen.getByText('实验性 NAS 适配')).toBeTruthy()
      expect(screen.queryByRole('button', { name: '让 NAS 使用 OpenSurge' })).toBeNull()
      expect(request).not.toHaveBeenCalledWith('/api/v1/qnap-host-routing')
    } finally {
      Object.assign(product, previous)
    }
  })
  afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals() })

  beforeEach(() => {
    hostRouting = {
      ...hostRouting,
      desired: false,
      enabled: false,
      gateway_ready: false,
      dns_redirect: false,
      dns_mode: 'auto',
      protect_tailscale: true,
    }
    vi.mocked(api.config).mockResolvedValue(config)
    vi.mocked(api.networkDefaults).mockResolvedValue(networkDefaults)
    vi.mocked(api.gateway).mockImplementation(async action => ({ id: action, kind: action, state: 'running' }))
    vi.mocked(api.applyRuntimeSettings).mockResolvedValue(runtimeOperation)
    vi.mocked(request).mockImplementation(async (path, init) => {
      if (path === '/api/v1/network/dns-runtime') {
        return { configured: true, listen: '192.168.2.241:53', default_view: 'resolver', gateway_upstream: '127.0.0.1:1053', resolver_upstreams: ['192.168.2.1'] }
      }
      if (path === '/api/v1/qnap-host-routing') {
        if (init?.method === 'PUT') {
          const body = JSON.parse(String(init.body)) as { enabled: boolean; dns_mode: 'auto' | 'opensurge' | 'host'; protect_tailscale: boolean }
          hostRouting = {
            ...hostRouting,
            desired: body.enabled,
            enabled: body.enabled,
            gateway_ready: body.enabled,
            dns_mode: body.dns_mode,
            protect_tailscale: body.protect_tailscale,
            dns_redirect: body.enabled && body.dns_mode !== 'host',
          }
        }
        return hostRouting
      }
      throw new Error(`unexpected request path ${path}`)
    })
    vi.mocked(waitForOperation).mockResolvedValue({ id: 'operation', kind: 'start', state: 'succeeded' })
  })

  it('focuses the page on network configuration and keeps the unified Tailscale status visible', async () => {
    render(<QNAPNetworkPage overview={overview} onChanged={async () => {}} onNavigate={() => {}} onNotify={() => {}} />)

    const statusPanel = await screen.findByLabelText('NAS 主机接管与 Tailscale 状态')
    expect(within(statusPanel).getByText('Tailscale')).toBeTruthy()
    expect(within(statusPanel).getByText('已检测')).toBeTruthy()
    expect(within(statusPanel).getByText('tailscale0')).toBeTruthy()
    expect(within(statusPanel).getByText('MagicDNS')).toBeTruthy()
    expect(within(statusPanel).getByText('Tailnet 路由')).toBeTruthy()
    expect(within(statusPanel).getAllByText('已保护')).toHaveLength(2)
    expect(screen.queryByRole('textbox', { name: 'OpenSurge 配置文件内容' })).toBeNull()
    expect(screen.queryByText('使用 Profile Overlay')).toBeNull()
    expect(screen.queryByRole('heading', { name: 'QNAP 网关网络' })).toBeNull()
    expect(screen.queryByRole('button', { name: /启动网关|停止网关/ })).toBeNull()
    expect(screen.queryByText('局域网 API 令牌')).toBeNull()
  })

  it('shows the actual DNS frontend and dual-view runtime path', async () => {
    render(<QNAPNetworkPage overview={overview} onChanged={async () => {}} onNavigate={() => {}} onNotify={() => {}} />)

    const dns = await screen.findByRole('heading', { name: 'DNS 服务' })
    const section = dns.closest('section') as HTMLElement
    expect(within(section).getByLabelText('DNS 实际运行状态')).toBeTruthy()
    expect(within(section).getByText('运行中')).toBeTruthy()
    expect(within(section).getByText('SmartDNS')).toBeTruthy()
    expect(within(section).getByText('192.168.2.241:53')).toBeTruthy()
    expect(within(section).getByText('Mihomo Fake-IP')).toBeTruthy()
    expect(within(section).getByText('127.0.0.1:1053')).toBeTruthy()
    expect(within(section).getByText('192.168.2.1')).toBeTruthy()
    expect(screen.getByText('已读取 SmartDNS 运行配置')).toBeTruthy()
    expect(within(section).getByText('Real-IP')).toBeTruthy()
    expect(within(section).getAllByText('Resolver View').length).toBeGreaterThan(0)
    expect(within(section).getByText('UDP any:53 · TCP any:53')).toBeTruthy()
  })

  it('does not invent applied DNS addresses when the runtime API is unavailable', async () => {
    const original = vi.mocked(request).getMockImplementation()!
    vi.mocked(request).mockImplementation(async (path, init) => {
      if (path === '/api/v1/network/dns-runtime') throw new Error('unavailable')
      return original(path, init)
    })
    render(<QNAPNetworkPage overview={overview} onChanged={async () => {}} onNotify={() => {}} />)
    const heading = await screen.findByRole('heading', { name: 'DNS 服务' })
    const section = heading.closest('section') as HTMLElement
    expect(within(section).queryByText('192.168.2.241:53')).toBeNull()
    expect(within(section).queryByText('127.0.0.1:1053')).toBeNull()
    expect(within(section).getAllByText('未读取运行配置').length).toBeGreaterThan(0)
    expect(screen.getByText('DNS 运行配置待确认')).toBeTruthy()
  })

  it('renders the NAS takeover status with the same compact card structure', async () => {
    render(<QNAPNetworkPage overview={overview} onChanged={async () => {}} onNavigate={() => {}} onNotify={() => {}} />)
    const statusPanel = await screen.findByLabelText('NAS 主机接管与 Tailscale 状态')
    const cards = statusPanel.querySelectorAll<HTMLElement>('.ui-metric-card')
    expect(cards).toHaveLength(4)
    const main = cards[0]
    expect(within(main).getByText('NAS 主机接管')).toBeTruthy()
    expect(within(main).getByText('未启用')).toBeTruthy()
    expect(main.querySelector('.mp-status-light')).toBeNull()
  })

  it('does not confuse a host-only MagicDNS resolver with the applied SmartDNS upstream', async () => {
    vi.mocked(api.networkDefaults).mockResolvedValueOnce({
      ...networkDefaults,
      snapshot: { ...networkDefaults.snapshot, dns: ['100.100.100.100', '127.0.0.11'] },
    })
    render(<QNAPNetworkPage overview={overview} onChanged={async () => {}} onNotify={() => {}} />)
    const heading = await screen.findByRole('heading', { name: 'DNS 服务' })
    const dnsSection = heading.closest('section') as HTMLElement
    await waitFor(() => expect(within(dnsSection).getByText('192.168.2.1')).toBeTruthy())
    expect(within(dnsSection).queryByText('100.100.100.100')).toBeNull()
    expect(within(dnsSection).queryByText('127.0.0.11')).toBeNull()
  })

  it('shows the effective QTS DNS route instead of presenting the selected auto mode as an active redirect', async () => {
    hostRouting = { ...hostRouting, desired: true, enabled: true, gateway_ready: true,
      dns_mode: 'auto', effective_dns_mode: 'host', dns_preserved: true, dns_redirect: false }
    render(<QNAPNetworkPage overview={overview} onChanged={async () => {}} onNotify={() => {}} />)
    const takeover = await screen.findByRole('heading', { name: 'NAS 主机接管' })
    const section = takeover.closest('section') as HTMLElement
    expect(await within(section).findByText('经 QTS 路由')).toBeTruthy()
    expect(within(section).queryByText('已透明接管')).toBeNull()
  })

  it('renders DNS and Tailscale policy controls as matching compact cards', async () => {
    render(<QNAPNetworkPage overview={overview} onChanged={async () => {}} onNavigate={() => {}} onNotify={() => {}} />)

    const dnsMode = await screen.findByRole('combobox', { name: 'NAS DNS 接管模式' })
    const tailscale = screen.getByRole('switch', { name: 'Tailscale 共存保护' })
    const dnsCard = dnsMode.closest('article')
    const tailscaleCard = tailscale.closest('article')

    expect(dnsCard?.classList.contains('ui-setting-card')).toBe(true)
    expect(dnsCard?.classList.contains('qnap-host-dns-card')).toBe(true)
    expect(tailscaleCard?.classList.contains('ui-setting-card')).toBe(true)
    expect(tailscaleCard?.classList.contains('qnap-host-tailscale-card')).toBe(true)
  })

  it('persists DNS mode and Tailscale protection through the host-routing endpoint', async () => {
    const onNotify = vi.fn()
    render(<QNAPNetworkPage overview={overview} onChanged={async () => {}} onNavigate={() => {}} onNotify={onNotify} />)

    const mode = await screen.findByRole('combobox', { name: 'NAS DNS 接管模式' })
    await userEvent.selectOptions(mode, 'host')
    const coexistence = screen.getByRole('switch', { name: 'Tailscale 共存保护' })
    expect(coexistence.closest('article')?.classList.contains('ui-setting-card')).toBe(true)
    expect(coexistence.closest('article')?.classList.contains('qnap-host-tailscale-card')).toBe(true)
    await userEvent.click(coexistence)
    await userEvent.click(screen.getByRole('button', { name: '保存接管策略' }))

    await waitFor(() => expect(request).toHaveBeenCalledWith('/api/v1/qnap-host-routing', expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ enabled: false, dns_mode: 'host', protect_tailscale: false }),
    })))
    expect(onNotify).toHaveBeenCalledWith(expect.objectContaining({ tone: 'success', title: 'NAS 接管策略已保存' }))
  })

  it('keeps runtime cards in title -> switch -> note hierarchy and preserves SOCKS inset class', async () => {
    render(<QNAPNetworkPage overview={overview} onChanged={async () => {}} onNavigate={() => {}} onNotify={() => {}} />)

    const storeSwitch = await screen.findByRole('switch', { name: 'Store fake-ip' })
    const storeCard = storeSwitch.closest('article') as HTMLElement
    expect(storeCard.querySelector(':scope > .qnap-runtime-title')?.textContent).toBe('Store fake-ip')
    expect(storeCard.children[1]).toBe(storeSwitch)
    expect((screen.getByRole('switch', { name: 'TUN strict-route' }) as HTMLButtonElement).disabled).toBe(true)
    expect(storeCard.querySelector(':scope > .qnap-runtime-note')?.textContent).toBe('持久化 fake-ip 映射')

    const socksSwitch = screen.getByRole('switch', { name: 'LAN SOCKS5 / SOCKS5H' })
    const socksCard = socksSwitch.closest('article') as HTMLElement
    expect(socksCard.classList.contains('qnap-runtime-socks-card')).toBe(true)
    expect(socksCard.querySelector(':scope > .qnap-runtime-title')?.textContent).toBe('LAN SOCKS5 / SOCKS5H')
    expect(socksCard.querySelector(':scope > .qnap-runtime-note')?.textContent).toBe('仅开放独立 SOCKS listener，不暴露内部 mixed-port')
  })

  it('persists the dedicated LAN SOCKS5 port through the runtime config', async () => {
    render(<QNAPNetworkPage overview={overview} onChanged={async () => {}} onNavigate={() => {}} onNotify={() => {}} />)

    const toggle = await screen.findByRole('switch', { name: 'LAN SOCKS5 / SOCKS5H' })
    expect(toggle.closest('article')?.classList.contains('ui-setting-card')).toBe(true)
    expect(toggle.closest('article')?.classList.contains('qnap-runtime-socks-card')).toBe(true)
    await userEvent.click(toggle)
    const port = screen.getByRole('spinbutton', { name: 'LAN SOCKS 端口' })
    await userEvent.clear(port)
    await userEvent.type(port, '17891')
    await userEvent.click(screen.getByRole('button', { name: '保存运行参数' }))

    await waitFor(() => expect(api.applyRuntimeSettings).toHaveBeenCalledWith(expect.objectContaining({
      lan_proxy: { enabled: true, socks_port: 17891 },
    })))
  })

  it('keeps advanced proxy and deployment shortcuts off the network page', async () => {
    const onNavigate = vi.fn()
    render(<QNAPNetworkPage overview={overview} onChanged={async () => {}} onNavigate={onNavigate} onNotify={() => {}} />)

    await screen.findByRole('heading', { name: 'NAS 主机接管' })
    expect(screen.queryByRole('button', { name: '打开代理与规则源' })).toBeNull()
    expect(screen.queryByText('高级代理配置')).toBeNull()
    expect(screen.queryByText('部署网络修改')).toBeNull()
    expect(screen.queryByText('IPv6 未接管')).toBeNull()
    expect(screen.queryByText('DNS 上游')).toBeNull()
    expect(screen.getByRole('switch', { name: 'Store fake-ip' })).toBeTruthy()
    expect(screen.getByRole('switch', { name: 'TUN strict-route' })).toBeTruthy()
    expect(onNavigate).not.toHaveBeenCalled()
  })
})

describe('SmartDNS custom upstream settings', () => {
  afterEach(() => { cleanup(); vi.clearAllMocks() })
  beforeEach(() => {
    vi.mocked(api.config).mockResolvedValue(config)
    vi.mocked(api.networkDefaults).mockResolvedValue(networkDefaults)
    vi.mocked(api.applyRuntimeSettings).mockResolvedValue(runtimeOperation)
    vi.mocked(waitForOperation).mockResolvedValue(savedOperation)
    vi.mocked(request).mockResolvedValue({ configured: false, resolver_upstreams: [] })
  })
  it('saves a chosen encrypted preset and verifies persisted settings', async () => {
    const user = userEvent.setup()
    let persisted = structuredClone(config)
    vi.mocked(api.config).mockImplementation(async () => persisted)
    vi.mocked(api.applyRuntimeSettings).mockImplementation(async next => { persisted = next; return runtimeOperation })
    render(<QNAPNetworkPage overview={overview} onChanged={async () => {}} onNotify={() => {}} />)
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Resolver View 上游来源' }), 'custom')
    await user.selectOptions(screen.getByRole('combobox', { name: '上游 DNS 预设' }), 'Cloudflare DoH')
    await user.click(screen.getByRole('button', { name: '添加预设' }))
    expect((screen.getByRole('textbox', { name: '上游地址 1' }) as HTMLInputElement).value).toBe('https://cloudflare-dns.com/dns-query')
    expect((screen.getByRole('textbox', { name: '固定连接 IPv4 1' }) as HTMLInputElement).value).toBe('1.1.1.1')
    await user.click(screen.getByRole('button', { name: '保存上游 DNS' }))
    await waitFor(() => expect(api.applyRuntimeSettings).toHaveBeenCalled())
    expect(persisted.dns.resolver_mode).toBe('custom')
    expect(persisted.dns.resolver_upstreams).toEqual([{ address: 'https://cloudflare-dns.com/dns-query', bootstrap_ipv4: '1.1.1.1' }])
    expect(persisted.dns.resolver_allow_plaintext || false).toBe(false)
    await screen.findByText('配置已保存。')
  })
  it('submits a single runtime settings operation and verifies both DNS integrations after restart', async () => {
    const user = userEvent.setup()
    const order: string[] = []
    let persisted = structuredClone(config)
    vi.mocked(api.config).mockImplementation(async () => { order.push('read'); return persisted })
    vi.mocked(api.applyRuntimeSettings).mockImplementation(async next => { order.push('submit'); persisted = next; return runtimeOperation })
    vi.mocked(waitForOperation).mockImplementation(async () => { order.push('wait'); return { ...savedOperation, gateway_restarted: true } })
    vi.mocked(api.gateway).mockImplementation(async kind => { order.push(kind); return { id: kind } as Awaited<ReturnType<typeof api.gateway>> })
    render(<QNAPNetworkPage overview={{ ...overview, status: { ...overview.status, gateway: 'running' } }} onChanged={async () => {}} onNotify={() => {}} />)
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Resolver View 上游来源' }), 'custom')
    expect(screen.getByRole('switch', { name: '上游 DNS 查询经过 OpenSurge 代理' }).getAttribute('aria-checked')).toBe('false')
    expect(screen.getByRole('switch', { name: '用 SmartDNS 替换 Mihomo DNS 上游' }).getAttribute('aria-checked')).toBe('false')
    await user.selectOptions(screen.getByRole('combobox', { name: '上游 DNS 预设' }), '阿里 DNS DoH')
    await user.click(screen.getByRole('button', { name: '添加预设' }))
    await user.selectOptions(screen.getByRole('combobox', { name: '上游 DNS 预设' }), '腾讯 DNSPod DoH')
    await user.click(screen.getByRole('button', { name: '添加预设' }))
    await user.click(screen.getByRole('switch', { name: '上游 DNS 查询经过 OpenSurge 代理' }))
    await user.type(screen.getByRole('combobox', { name: 'DNS 代理节点或策略组' }), '节点选择')
    await user.click(screen.getByRole('switch', { name: '用 SmartDNS 替换 Mihomo DNS 上游' }))
    await user.click(screen.getByRole('button', { name: '添加节点 DNS 预设' }))
    order.length = 0
    await user.click(screen.getByRole('button', { name: '保存上游 DNS' }))
    await screen.findByText('配置已保存并重启网关。')
    expect(order.slice(0, 3)).toEqual(['submit', 'wait', 'read'])
    expect(api.gateway).not.toHaveBeenCalled()
    expect(persisted.dns).toMatchObject({ resolver_proxy_enabled: true, resolver_proxy_target: '节点选择', mihomo_use_smartdns: true, resolver_upstreams: [
      { address: 'https://dns.alidns.com/dns-query', bootstrap_ipv4: '223.5.5.5' },
      { address: 'https://doh.pub/dns-query', bootstrap_ipv4: '1.12.12.12' },
    ], proxy_node_upstreams: [{ address: 'https://dns.alidns.com/dns-query', bootstrap_ipv4: '223.5.5.5' }] })
  })
  it('exposes legacy inheritance and rejects saving it before stopping a gateway', async () => {
    const user = userEvent.setup()
    vi.mocked(api.config).mockResolvedValue({ ...config, dns: { ...config.dns, resolver_mode: 'custom', resolver_upstreams: [{ address: 'https://dns.google/dns-query', bootstrap_ipv4: '8.8.8.8' }], resolver_proxy_enabled: true, resolver_proxy_target: '节点选择' } })
    render(<QNAPNetworkPage overview={{ ...overview, status: { ...overview.status, gateway: 'running' } }} onChanged={async () => {}} onNotify={() => {}} />)
    await screen.findByRole('heading', { name: '代理节点 DNS（直连）' })
    expect(screen.getByText(/尚未单独配置代理节点 DNS/)).toBeTruthy()
    await user.click(screen.getByRole('button', { name: '保存上游 DNS' }))
    await screen.findByText('请单独配置至少一个能直连的加密代理节点 DNS，再保存设置。')
    expect(api.gateway).not.toHaveBeenCalled()
    expect(api.applyRuntimeSettings).not.toHaveBeenCalled()
  })
  it('keeps proxied Google separate from node DNS and detects a lost node pool after save', async () => {
    const user = userEvent.setup()
    const upstreams = [{ address: 'https://dns.google/dns-query', bootstrap_ipv4: '8.8.8.8' }]
    const original = { ...config, dns: { ...config.dns, resolver_mode: 'custom' as const, resolver_upstreams: upstreams, resolver_proxy_enabled: true, resolver_proxy_target: '节点选择' } }
    let persisted: ControlConfig = structuredClone(original)
    vi.mocked(api.config).mockImplementation(async () => persisted)
    vi.mocked(api.applyRuntimeSettings).mockImplementation(async next => { persisted = { ...next, dns: { ...next.dns, proxy_node_upstreams: [] } }; return runtimeOperation })
    render(<QNAPNetworkPage overview={overview} onChanged={async () => {}} onNotify={() => {}} />)
    await user.click(await screen.findByRole('button', { name: '添加节点 DNS 预设' }))
    await user.click(screen.getByRole('button', { name: '保存上游 DNS' }))
    await screen.findByText('上游 DNS 保存后校验失败，请重新读取配置。')
    expect(api.applyRuntimeSettings).toHaveBeenCalledWith(expect.objectContaining({ dns: expect.objectContaining({ resolver_upstreams: upstreams, proxy_node_upstreams: [{ address: 'https://dns.alidns.com/dns-query', bootstrap_ipv4: '223.5.5.5' }] }) }))
    expect(screen.queryByText('配置已保存。')).toBeNull()
  })
  it('keeps the gateway running when a saved upstream still requires the disabled DNS proxy', async () => {
    const user = userEvent.setup()
    vi.mocked(api.config).mockResolvedValue({ ...config, dns: {
      ...config.dns, resolver_mode: 'custom', resolver_proxy_enabled: true, resolver_proxy_target: '节点选择',
      resolver_upstreams: [{ address: 'https://dns.google/dns-query', bootstrap_ipv4: '8.8.8.8', proxy_route: 'proxy' }],
    } })
    render(<QNAPNetworkPage overview={{ ...overview, status: { ...overview.status, gateway: 'running' } }} onChanged={async () => {}} onNotify={() => {}} />)
    await user.click(await screen.findByRole('switch', { name: '上游 DNS 查询经过 OpenSurge 代理' }))
    await user.click(screen.getByRole('button', { name: '保存上游 DNS' }))
    await screen.findByText('关闭 DNS 代理前，请将使用代理的上游改为「跟随全局」或「始终直连」。')
    expect(api.gateway).not.toHaveBeenCalled()
    expect(api.applyRuntimeSettings).not.toHaveBeenCalled()
  })
  it('rejects an empty DNS proxy target before stopping the gateway', async () => {
    const user = userEvent.setup()
    render(<QNAPNetworkPage overview={{ ...overview, status: { ...overview.status, gateway: 'running' } }} onChanged={async () => {}} onNotify={() => {}} />)
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Resolver View 上游来源' }), 'custom')
    await user.selectOptions(screen.getByRole('combobox', { name: '上游 DNS 预设' }), '阿里 DNS DoH')
    await user.click(screen.getByRole('button', { name: '添加预设' }))
    await user.click(screen.getByRole('switch', { name: '上游 DNS 查询经过 OpenSurge 代理' }))
    await user.click(screen.getByRole('button', { name: '保存上游 DNS' }))
    await screen.findByText('请选择代理节点或策略组作为 DNS 出口。')
    expect(api.gateway).not.toHaveBeenCalled()
    expect(api.applyRuntimeSettings).not.toHaveBeenCalled()
  })
  it('rejects an empty custom list before stopping the running gateway', async () => {
    const user = userEvent.setup()
    render(<QNAPNetworkPage overview={{ ...overview, status: { ...overview.status, gateway: 'running' } }} onChanged={async () => {}} onNotify={() => {}} />)
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Resolver View 上游来源' }), 'custom')
    await user.click(screen.getByRole('button', { name: '保存上游 DNS' }))
    await screen.findByText('自定义上游至少需要填写一个 DNS。')
    expect(api.gateway).not.toHaveBeenCalled()
    expect(api.applyRuntimeSettings).not.toHaveBeenCalled()
  })
  it('prevents duplicate presets, re-enables removed presets, and supports keyboard switches', async () => {
    const user = userEvent.setup()
    render(<QNAPNetworkPage overview={overview} onChanged={async () => {}} onNotify={() => {}} />)
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Resolver View 上游来源' }), 'custom')
    await user.click(screen.getByRole('button', { name: '添加预设' }))
    expect((screen.getByRole('button', { name: '已添加' }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getAllByRole('textbox', { name: /^上游地址 / })).toHaveLength(1)
    await user.click(screen.getByRole('button', { name: '移除上游 · 1' }))
    expect(screen.getByText('尚未添加上游 DNS')).toBeTruthy()
    expect((screen.getByRole('button', { name: '添加预设' }) as HTMLButtonElement).disabled).toBe(false)
    const proxy = screen.getByRole('switch', { name: '上游 DNS 查询经过 OpenSurge 代理' })
    proxy.focus()
    await user.keyboard(' ')
    expect(proxy.getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('combobox', { name: 'DNS 代理节点或策略组' })).toBeTruthy()
    await user.keyboard('{Enter}')
    expect(proxy.getAttribute('aria-checked')).toBe('false')
    expect(screen.queryByRole('combobox', { name: 'DNS 代理节点或策略组' })).toBeNull()
  })
  it('locks DNS, runtime and host controls until persistence is verified', async () => {
    const user = userEvent.setup()
    let persisted = structuredClone(config)
    let finishSave = () => {}
    vi.mocked(api.config).mockImplementation(async () => persisted)
    vi.mocked(api.applyRuntimeSettings).mockImplementation(next => new Promise(resolve => {
      finishSave = () => { persisted = next; resolve(runtimeOperation) }
    }))
    render(<QNAPNetworkPage overview={overview} onChanged={async () => {}} onNotify={() => {}} />)
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Resolver View 上游来源' }), 'custom')
    await user.click(screen.getByRole('button', { name: '添加预设' }))
    await user.click(screen.getByRole('button', { name: '保存上游 DNS' }))
    await waitFor(() => expect(api.applyRuntimeSettings).toHaveBeenCalledTimes(1))
    for (const name of ['允许明文 DNS', '上游 DNS 查询经过 OpenSurge 代理', '用 SmartDNS 替换 Mihomo DNS 上游', 'Store fake-ip', 'LAN SOCKS5 / SOCKS5H', 'Tailscale 共存保护']) {
      expect((screen.getByRole('switch', { name }) as HTMLButtonElement).disabled).toBe(true)
    }
    expect((screen.getByRole('textbox', { name: '上游地址 1' }) as HTMLInputElement).disabled).toBe(true)
    expect((screen.getByRole('combobox', { name: 'NAS DNS 接管模式' }) as HTMLSelectElement).disabled).toBe(true)
    expect((screen.getByRole('button', { name: '重新读取' }) as HTMLButtonElement).disabled).toBe(true)
    await user.click(screen.getByRole('switch', { name: '允许明文 DNS' }))
    expect(persisted.dns.resolver_allow_plaintext || false).toBe(false)
    await act(async () => finishSave())
    await screen.findByText('配置已保存。')
    await waitFor(() => expect((screen.getByRole('switch', { name: '允许明文 DNS' }) as HTMLButtonElement).disabled).toBe(false))
  })
  it('preserves the local edit when a new configuration revision arrives', async () => {
    const user = userEvent.setup()
    const onChanged = vi.fn()
    const onDirtyChange = vi.fn()
    const { rerender } = render(<QNAPNetworkPage overview={overview} onChanged={onChanged} onNotify={() => {}} onDirtyChange={onDirtyChange} />)
    await user.click(await screen.findByRole('switch', { name: '域名嗅探' }))
    const latest = { ...config, revision: 'new-revision' }
    vi.mocked(api.config).mockResolvedValue(latest)
    rerender(<QNAPNetworkPage overview={{ ...overview, revision: latest.revision }} onChanged={onChanged} onNotify={() => {}} onDirtyChange={onDirtyChange} />)
    await screen.findByText('服务器配置已更新。本地修改已保留，请重新读取后再保存。')
    expect(screen.getByRole('switch', { name: '域名嗅探' }).getAttribute('aria-checked')).toBe('true')
    expect((screen.getByRole('button', { name: '保存运行参数' }) as HTMLButtonElement).disabled).toBe(true)
    expect(onDirtyChange).toHaveBeenLastCalledWith(true)
  })

  it('reports a verification failure if the backend loses DNS settings', async () => {
    const user = userEvent.setup()
    vi.mocked(api.applyRuntimeSettings).mockResolvedValue(runtimeOperation)
    render(<QNAPNetworkPage overview={overview} onChanged={async () => {}} onNotify={() => {}} />)
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Resolver View 上游来源' }), 'custom')
    await user.selectOptions(screen.getByRole('combobox', { name: '上游 DNS 预设' }), 'Google DoH')
    await user.click(screen.getByRole('button', { name: '添加预设' }))
    await user.click(screen.getByRole('button', { name: '保存上游 DNS' }))
    await screen.findByText('上游 DNS 保存后校验失败，请重新读取配置。')
    expect(screen.queryByText('配置已保存。')).toBeNull()
  })
})
