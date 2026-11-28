package mihomo

import (
	"bytes"
	"fmt"
	"path/filepath"
	"sort"
	"strings"
	"text/template"

	"open-mihomo-gateway/internal/config"
)

const configTemplate = `mixed-port: {{ .MixedPort }}
allow-lan: {{ .LANProxyEnabled }}
bind-address: "{{ .MihomoBindAddress }}"
mode: rule
log-level: info
ipv6: {{ .IPv6Enabled }}
{{ if .TUNEnabled }}
interface-name: {{ .UpstreamInterface }}
{{ end }}

external-controller: {{ .APIAddr }}
{{- if .Secret }}
secret: {{ .Secret }}
{{- end }}

profile:
  store-selected: true
  store-fake-ip: {{ .StoreFakeIP }}

{{ if .SnifferEnabled }}
sniffer:
  enable: true
  force-dns-mapping: true
  parse-pure-ip: true
  override-destination: false
  sniff:
    HTTP:
      ports: [80, 8080-8880]
      override-destination: false
    TLS:
      ports: [443, 8443]
    QUIC:
      ports: [443]
{{- end }}

# Use MetaCubeX's documented CDN endpoints instead of the GitHub release URLs
# baked into mihomo. Imported profiles can contain GEOIP/GEOSITE/GEOASN rules,
# and engine validation must not depend on a slow GitHub asset download.
geox-url:
  geoip: https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geoip.dat
  geosite: https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geosite.dat
  mmdb: https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/geoip.metadb
  asn: https://testingcf.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@release/GeoLite2-ASN.mmdb

{{ if .Hosts }}hosts:
{{ .Hosts }}

{{ end }}dns:
  enable: true
  listen: 127.0.0.1:1053
  ipv6: {{ .DNSIPv6 }}
  enhanced-mode: fake-ip
  fake-ip-range: 198.18.0.1/16
{{- if .DNSIPv6 }}
  fake-ip-range6: {{ .FakeIPv6Range }}
{{- end }}
{{ .DNSResolverFields }}

{{ if .TUNEnabled }}
tun:
  enable: true
  stack: {{ .TUNStack }}
{{- if and (eq .TUNStack "mips") .TUNCongestion }}
  congestion-controller: {{ .TUNCongestion }}
{{- end }}
  device: {{ .TUNDevice }}
  auto-route: {{ .TUNAutoRoute }}
  auto-detect-interface: {{ .TUNAutoDetectInterface }}
  strict-route: {{ .TUNStrictRoute }}
{{- if .TUNIPv6Enabled }}
  inet6-address:
    - {{ .TUNIPv6Address }}
{{- end }}
  dns-hijack:
    - any:53
    - tcp://any:53
{{- if .TUNRouteAddresses }}
  route-address:
{{ .TUNRouteAddresses }}
{{- end }}
{{- if not .TUNCustomRoutes }}
  route-exclude-address:
    - {{ .LANPrefix }}
    - 127.0.0.0/8
    - 10.0.0.0/8
    - 172.16.0.0/12
    - 192.168.0.0/16
    - 224.0.0.0/4
    - 255.255.255.255/32
{{- end }}

{{ end }}
{{ if or .DedicatedLANProxyEnabled .TUNIPv6Enabled .SmartDNSProxyEnabled }}
listeners:
{{ if .SmartDNSProxyEnabled }}  - name: open-surge/smartdns
    type: socks
    listen: "127.0.0.1"
    port: {{ .SmartDNSProxyPort }}
    udp: false
    proxy: {{ .SmartDNSProxyTarget }}
{{ end }}
{{ if .DedicatedLANProxyEnabled }}  - name: open-surge/lan-socks5
    type: socks
    listen: "{{ .DedicatedLANProxyListen }}"
    port: {{ .DedicatedLANProxyPort }}
{{ end }}{{ if .TUNIPv6Enabled }}  - name: {{ .IPv6PacketListenerName }}
    type: opensurge-packet
    socket: {{ .IPv6PacketSocket }}
    mtu: {{ .IPv6PacketMTU }}
    device-users:
{{ .IPv6DeviceUsers }}
{{ end }}
{{ end }}
{{ .PolicySections }}
`

func RenderConfig(cfg config.Config) (string, error) {
	tmpl, err := template.New("mihomo").Parse(configTemplate)
	if err != nil {
		return "", err
	}
	data, err := newTemplateData(cfg)
	if err != nil {
		return "", err
	}
	var out bytes.Buffer
	if err := tmpl.Execute(&out, data); err != nil {
		return "", err
	}
	return out.String(), nil
}

type templateData struct {
	config.MihomoConfig
	TUNEnabled               bool
	TUNDevice                string
	TUNStack                 string
	TUNCongestion            string
	TUNAutoRoute             bool
	TUNAutoDetectInterface   bool
	TUNStrictRoute           bool
	TUNRouteAddresses        string
	TUNCustomRoutes          bool
	LANProxyEnabled          bool
	MihomoBindAddress        string
	DedicatedLANProxyEnabled bool
	DedicatedLANProxyListen  string
	DedicatedLANProxyPort    int
	SmartDNSProxyEnabled     bool
	SmartDNSProxyPort        int
	SmartDNSProxyTarget      string
	IPv6Enabled              bool
	TUNIPv6Enabled           bool
	TUNIPv6Address           string
	UpstreamInterface        string
	LANPrefix                string
	UpstreamProxy            config.UpstreamProxyConfig
	DNSIPv6                  bool
	FakeIPv6Range            string
	IPv6PacketListenerName   string
	IPv6PacketSocket         string
	IPv6PacketMTU            int
	IPv6DeviceUsers          string
	Hosts                    string
	DNSResolverFields        string
	PolicySections           string
}

func newTemplateData(cfg config.Config) (templateData, error) {
	if err := config.PrepareDevicePolicy(&cfg); err != nil {
		return templateData{}, err
	}
	lanPrefix, err := cfg.LANPrefix()
	if err != nil {
		return templateData{}, err
	}
	var imported *importedProfile
	dnsResolverFields := defaultDNSResolverFieldsYAML
	hostsYAML := ""
	if cfg.Mihomo.ProfileMode == config.MihomoProfileModeImported {
		loaded, err := loadImportedProfile(cfg.Mihomo.Profile)
		if err != nil {
			return templateData{}, err
		}
		imported = &loaded
		dnsResolverFields = loaded.dnsResolverFields
		hostsYAML, err = loadProfileHostsYAML(cfg.Mihomo.Profile)
		if err != nil {
			return templateData{}, err
		}
	}
	if cfg.DNS.ResolverProxyEnabled || cfg.DNS.MihomoUseSmartDNS {
		var err error
		dnsResolverFields, hostsYAML, err = renderSmartDNSIntegration(cfg, imported, dnsResolverFields, hostsYAML)
		if err != nil {
			return templateData{}, err
		}
	}
	if err := resolveDevicePolicy(&cfg, imported); err != nil {
		return templateData{}, err
	}
	policySections, err := renderPolicySections(cfg, imported)
	if err != nil {
		return templateData{}, err
	}
	transparent := cfg.Transparent
	packetSocket, err := filepath.Abs(cfg.RuntimePath("ipv6-packet.sock"))
	if err != nil {
		return templateData{}, fmt.Errorf("resolve IPv6 packet socket: %w", err)
	}
	tunRouteAddresses := renderTailscaleRouteAddresses(cfg, lanPrefix)
	lanProxyEnabled := !transparent.TUNEnabled()
	mihomoBindAddress := "127.0.0.1"
	if lanProxyEnabled {
		mihomoBindAddress = "*"
	}
	if hostsYAML != "" {
		hostsYAML = indentYAMLBlock(hostsYAML, "  ")
	}
	return templateData{
		MihomoConfig:             cfg.Mihomo,
		TUNEnabled:               transparent.TUNEnabled(),
		TUNDevice:                transparent.TUNDevice,
		TUNStack:                 transparent.TUNStack,
		TUNCongestion:            transparent.TUNCongestion,
		TUNAutoRoute:             transparent.TUNAutoRoute,
		TUNAutoDetectInterface:   transparent.TUNAutoDetectInterface,
		TUNStrictRoute:           transparent.TUNStrictRoute,
		TUNRouteAddresses:        tunRouteAddresses,
		TUNCustomRoutes:          tunRouteAddresses != "",
		LANProxyEnabled:          lanProxyEnabled,
		MihomoBindAddress:        mihomoBindAddress,
		DedicatedLANProxyEnabled: cfg.LANProxy.Enabled,
		DedicatedLANProxyListen:  cfg.Gateway.LANIP,
		DedicatedLANProxyPort:    cfg.LANProxy.SOCKSPort,
		SmartDNSProxyEnabled:     cfg.DNS.ResolverProxyEnabled,
		SmartDNSProxyPort:        config.SmartDNSProxyPort,
		SmartDNSProxyTarget:      yamlQuote(cfg.DNS.ResolverProxyTarget),
		IPv6Enabled:              cfg.DNS.IPv6 || transparent.TUNIPv6 != config.TUNIPv6Off,
		TUNIPv6Enabled:           transparent.TUNIPv6 != config.TUNIPv6Off,
		TUNIPv6Address:           config.MihomoTUNIPv6,
		UpstreamInterface:        cfg.Gateway.UpstreamInterface,
		LANPrefix:                lanPrefix,
		UpstreamProxy:            cfg.UpstreamProxy,
		DNSIPv6:                  cfg.DNS.IPv6,
		FakeIPv6Range:            config.MihomoFakeIPv6Range,
		IPv6PacketListenerName:   config.IPv6PacketListenerName,
		IPv6PacketSocket:         yamlQuote(packetSocket),
		IPv6PacketMTU:            transparent.IPv6PacketMTU,
		IPv6DeviceUsers:          renderIPv6DeviceUsers(cfg),
		Hosts:                    hostsYAML,
		DNSResolverFields:        indentYAMLBlock(dnsResolverFields, "  "),
		PolicySections:           policySections,
	}, nil
}

func renderIPv6DeviceUsers(cfg config.Config) string {
	users := map[string]string{}
	if cfg.DevicePolicy.Bundle != nil {
		for _, managed := range cfg.DevicePolicy.Bundle.Compiled.Devices {
			if managed.MAC != "" {
				users[managed.MAC] = DeviceInboundUser(managed.ID)
			}
		}
	}
	keys := make([]string, 0, len(users))
	for mac := range users {
		keys = append(keys, mac)
	}
	sort.Strings(keys)
	if len(keys) == 0 {
		return "      {}"
	}
	var out strings.Builder
	for _, mac := range keys {
		out.WriteString("      " + yamlQuote(mac) + ": " + yamlQuote(users[mac]) + "\n")
	}
	return strings.TrimRight(out.String(), "\n")
}

func indentYAMLBlock(value, indent string) string {
	lines := strings.Split(strings.TrimRight(value, "\n"), "\n")
	for i := range lines {
		lines[i] = indent + lines[i]
	}
	return strings.Join(lines, "\n")
}
