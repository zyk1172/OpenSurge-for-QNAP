import type { ControlConfig, ResolverUpstream } from './types'

export const resolverPresets: Array<ResolverUpstream & { name: string }> = [
  { name: '阿里 DNS', address: 'https://dns.alidns.com/dns-query', bootstrap_ipv4: '223.5.5.5' },
  { name: '腾讯 DNSPod', address: 'https://doh.pub/dns-query', bootstrap_ipv4: '1.12.12.12' },
  { name: 'Cloudflare', address: 'https://cloudflare-dns.com/dns-query', bootstrap_ipv4: '1.1.1.1' },
  { name: 'Google', address: 'https://dns.google/dns-query', bootstrap_ipv4: '8.8.8.8' },
  { name: 'Quad9', address: 'https://dns.quad9.net/dns-query', bootstrap_ipv4: '9.9.9.9' },
]

// Validate before stopping a running gateway. The server validates the same
// configuration again before persisting it.
function validateUpstreams(config: ControlConfig, upstreams: ResolverUpstream[], nodeDNS: boolean): string | null {
  if (upstreams.length > 16) return '最多可配置 16 个上游 DNS。'
  const seen = new Set<string>()
  const ipv4 = (value: string) => {
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(value)) return false
    const octets = value.split('.').map(Number)
    if (octets.some((n, i) => n > 255 || String(n) !== value.split('.')[i])) return false
    return octets[0] !== 0 && octets[0] !== 127 && octets[0] < 224 && !(octets[0] === 169 && octets[1] === 254)
      && value !== '100.100.100.100' && value !== config.dns.listen && value !== config.gateway.lan_ip
  }
  for (const upstream of upstreams) {
    const invalid = '请填写有效的上游地址；加密 DNS 需填写证书域名和固定连接 IPv4，明文 DNS 需明确允许。'
    const address = upstream.address.trim()
    if (!address || address.length > 2048 || /[\s"'#,|\\]/.test(address)) return invalid
    try {
      const endpoint = new URL(address.includes('://') ? address : `udp://${address}`)
      if (endpoint.username || endpoint.password || endpoint.hash || (endpoint.port && (+endpoint.port < 1 || +endpoint.port > 65535))) return invalid
      const encrypted = endpoint.protocol === 'https:' || endpoint.protocol === 'tls:'
      if (nodeDNS && !encrypted) return '代理节点 DNS 仅支持带固定连接 IPv4 的加密 DoH 或 DoT 上游。'
      if (!nodeDNS && config.dns.resolver_proxy_enabled && endpoint.protocol === 'udp:') return '代理查询支持 DoH、DoT 和 TCP DNS；请将 UDP 上游改为加密或 TCP 上游。'
      if (nodeDNS && endpoint.search) return '代理节点 DNS 地址不能带查询参数。'
      if (encrypted) {
        if (endpoint.hostname.length > 253 || !endpoint.hostname.includes('.') || !endpoint.hostname.split('.').every(label => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(label)) || /^\d+(\.\d+){3}$/.test(endpoint.hostname)) return invalid
        if (!ipv4(upstream.bootstrap_ipv4?.trim() || '')) return invalid
        if (endpoint.protocol === 'https:' ? endpoint.pathname === '/' : endpoint.pathname !== '' || endpoint.search !== '') return invalid
      } else {
        if (!['udp:', 'tcp:'].includes(endpoint.protocol) || !config.dns.resolver_allow_plaintext || !ipv4(endpoint.hostname) || endpoint.pathname || endpoint.search || upstream.bootstrap_ipv4?.trim()) return invalid
      }
      const key = `${endpoint.protocol}|${endpoint.host}|${endpoint.pathname}|${endpoint.search}|${upstream.bootstrap_ipv4?.trim() || ''}`
      if (seen.has(key)) return '上游 DNS 列表中存在重复地址。'
      seen.add(key)
    } catch { return invalid }
  }
  return null
}

export function validateResolverDraft(config: ControlConfig): string | null {
  const upstreams = config.dns.resolver_upstreams || []
  const nodeUpstreams = config.dns.proxy_node_upstreams || []
  const integration = config.dns.resolver_proxy_enabled || config.dns.mihomo_use_smartdns
  if (integration && config.dns.resolver_mode !== 'custom') return '代理查询和替换 Mihomo DNS 需要选择自定义上游。'
  if (config.dns.resolver_proxy_enabled && (!config.dns.resolver_proxy_target?.trim() || config.dns.resolver_proxy_target.length > 256 || /["\\\x00-\x1f\x7f]/.test(config.dns.resolver_proxy_target) || /^(DIRECT|REJECT|REJECT-DROP|REJECT-TINYGIF|PASS|COMPATIBLE|GLOBAL)$/i.test(config.dns.resolver_proxy_target.trim()))) return '请选择代理节点或策略组作为 DNS 出口。'
  if (config.dns.resolver_mode === 'custom' && !upstreams.length) return '自定义上游至少需要填写一个 DNS。'
  if (!config.dns.resolver_proxy_enabled && upstreams.some(upstream => upstream.proxy_route === 'proxy')) return '关闭 DNS 代理前，请将使用代理的上游改为「跟随全局」或「始终直连」。'
  const resolverError = validateUpstreams(config, upstreams, false)
  if (resolverError) return resolverError
  if (integration && !nodeUpstreams.length) return '请单独配置至少一个能直连的加密代理节点 DNS，再保存设置。'
  return validateUpstreams(config, nodeUpstreams, true)
}
