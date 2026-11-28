package config

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

func Load(path string) (Config, error) {
	return load(path, true)
}

// LoadRuntime parses and validates the gateway configuration while deliberately
// deferring the mutable desired device-policy document. It lets stop/status and
// applied-policy controls continue to work when an operator is editing an
// invalid next policy on disk.
func LoadRuntime(path string) (Config, error) {
	return load(path, false)
}

func load(path string, loadDevicePolicy bool) (Config, error) {
	cfg, err := LoadRecovery(path)
	if err != nil {
		return Config{}, err
	}
	if err := Normalize(&cfg); err != nil {
		return Config{}, err
	}
	if loadDevicePolicy {
		if err := PrepareDevicePolicy(&cfg); err != nil {
			return Config{}, err
		}
	}
	if err := validate(cfg, loadDevicePolicy); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

// LoadRecovery parses persisted configuration without validating the next
// deployment or reading mutable policy drafts. Recovery callers must validate
// their actual targets and retain trusted-path and resource-ownership checks.
// Syntax, unknown fields, typed values and required runtime paths remain strict.
func LoadRecovery(path string) (Config, error) {
	cfg := Default()

	file, err := os.Open(path)
	if err != nil {
		return Config{}, err
	}
	defer file.Close()

	section := ""
	scanner := bufio.NewScanner(file)
	for lineNo := 1; scanner.Scan(); lineNo++ {
		raw := strings.TrimSpace(stripComment(scanner.Text()))
		if raw == "" {
			continue
		}
		if strings.HasSuffix(raw, ":") {
			section = strings.TrimSuffix(raw, ":")
			continue
		}

		key, value, ok := strings.Cut(raw, ":")
		if !ok {
			return Config{}, fmt.Errorf("%s:%d: expected key: value", path, lineNo)
		}
		key = strings.TrimSpace(key)
		value = unquote(strings.TrimSpace(value))
		if err := applyValue(&cfg, section, key, value); err != nil {
			return Config{}, fmt.Errorf("%s:%d: %w", path, lineNo, err)
		}
	}
	if err := scanner.Err(); err != nil {
		return Config{}, err
	}
	resolveRelativePaths(path, &cfg)
	if strings.TrimSpace(cfg.Runtime.Dir) == "" || strings.TrimSpace(cfg.Mihomo.Config) == "" {
		return Config{}, fmt.Errorf("runtime.dir and mihomo.config are required for recovery")
	}

	return cfg, nil
}

func resolveRelativePaths(configPath string, cfg *Config) {
	if cfg.Mihomo.Profile != "" && !filepath.IsAbs(cfg.Mihomo.Profile) {
		cfg.Mihomo.Profile = filepath.Join(filepath.Dir(configPath), cfg.Mihomo.Profile)
	}
	if cfg.DevicePolicy.File != "" && !filepath.IsAbs(cfg.DevicePolicy.File) {
		cfg.DevicePolicy.File = filepath.Join(filepath.Dir(configPath), cfg.DevicePolicy.File)
	}
	if cfg.Tailscale.AuthKeyFile != "" && !filepath.IsAbs(cfg.Tailscale.AuthKeyFile) {
		cfg.Tailscale.AuthKeyFile = filepath.Join(filepath.Dir(configPath), cfg.Tailscale.AuthKeyFile)
	}
	if cfg.Tailscale.StateDir != "" && !filepath.IsAbs(cfg.Tailscale.StateDir) {
		cfg.Tailscale.StateDir = filepath.Join(filepath.Dir(configPath), cfg.Tailscale.StateDir)
	}
}

func stripComment(line string) string {
	inSingle := false
	inDouble := false
	for i, r := range line {
		switch r {
		case '\'':
			if !inDouble {
				inSingle = !inSingle
			}
		case '"':
			if !inSingle {
				inDouble = !inDouble
			}
		case '#':
			if !inSingle && !inDouble {
				return line[:i]
			}
		}
	}
	return line
}

func unquote(value string) string {
	if len(value) < 2 {
		return value
	}
	if (value[0] == '"' && value[len(value)-1] == '"') || (value[0] == '\'' && value[len(value)-1] == '\'') {
		return value[1 : len(value)-1]
	}
	return value
}

func applyValue(cfg *Config, section, key, value string) error {
	switch section + "." + key {
	case "gateway.mode":
		cfg.Gateway.Mode = strings.ToLower(value)
	case "gateway.interface":
		cfg.Gateway.Interface = value
	case "gateway.lan_ip":
		cfg.Gateway.LANIP = value
	case "gateway.lan_prefix_len":
		prefixLen, err := strconv.Atoi(value)
		if err != nil {
			return fmt.Errorf("gateway.lan_prefix_len must be a number")
		}
		cfg.Gateway.LANPrefixLen = prefixLen
	case "gateway.upstream_interface":
		cfg.Gateway.UpstreamInterface = value
	case "gateway.lan_cidr":
		cfg.Gateway.LANCIDR = value
	case "gateway.upstream_gateway":
		cfg.Gateway.UpstreamGateway = value
	case "dhcp.binary":
		cfg.DHCP.Binary = value
	case "dhcp.enabled":
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("dhcp.enabled must be a boolean")
		}
		cfg.DHCP.Enabled = enabled
	case "dhcp.range_start":
		cfg.DHCP.RangeStart = value
	case "dhcp.range_end":
		cfg.DHCP.RangeEnd = value
	case "dhcp.lease_time":
		cfg.DHCP.LeaseTime = value
	case "dhcp.domain":
		cfg.DHCP.Domain = value
	case "dhcp.bypass_gateway":
		cfg.DHCP.BypassGateway = value
	case "dhcp.bypass_dns":
		cfg.DHCP.BypassDNS = splitCommaSeparated(value)
	case "device_policy.file":
		cfg.DevicePolicy.File = value
	case "device_policy.protected_ipv4":
		cfg.DevicePolicy.ProtectedIPv4 = splitCommaSeparated(value)
	case "dns.listen":
		cfg.DNS.Listen = value
	case "dns.port":
		port, err := strconv.Atoi(value)
		if err != nil {
			return fmt.Errorf("dns.port must be a number")
		}
		cfg.DNS.Port = port
	case "dns.resolver_mode":
		cfg.DNS.ResolverMode = value
	case "dns.resolver_proxy_enabled", "dns.mihomo_use_smartdns":
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("dns.%s must be a boolean", key)
		}
		if key == "resolver_proxy_enabled" {
			cfg.DNS.ResolverProxyEnabled = enabled
		} else {
			cfg.DNS.MihomoUseSmartDNS = enabled
		}
	case "dns.resolver_proxy_target":
		cfg.DNS.ResolverProxyTarget = value
	case "dns.resolver_allow_plaintext":
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("dns.resolver_allow_plaintext must be a boolean")
		}
		cfg.DNS.ResolverAllowPlaintext = enabled
	case "dns.resolver_upstreams", "dns.proxy_node_upstreams":
		upstreams := []ResolverUpstream{}
		for _, entry := range splitCommaSeparated(value) {
			address, options, _ := strings.Cut(entry, "|")
			bootstrap, route, _ := strings.Cut(options, "|")
			if strings.Contains(route, "|") {
				return fmt.Errorf("dns.%s expects address[|bootstrap_ipv4[|proxy_route]]", key)
			}
			upstreams = append(upstreams, ResolverUpstream{Address: address, BootstrapIPv4: bootstrap, ProxyRoute: route})
		}
		if key == "resolver_upstreams" {
			cfg.DNS.ResolverUpstreams = upstreams
		} else if len(upstreams) > 0 {
			cfg.DNS.ProxyNodeUpstreams = upstreams
		} else {
			cfg.DNS.ProxyNodeUpstreams = nil
		}
	case "dns.upstream":
		cfg.DNS.Upstream = value
	case "dns.ipv6":
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("dns.ipv6 must be a boolean")
		}
		cfg.DNS.IPv6 = enabled
	case "mihomo.binary":
		cfg.Mihomo.Binary = value
	case "mihomo.config":
		cfg.Mihomo.Config = value
	case "mihomo.profile_mode":
		cfg.Mihomo.ProfileMode = strings.ToLower(value)
	case "mihomo.profile":
		cfg.Mihomo.Profile = value
	case "mihomo.profile_source_digest":
		cfg.Mihomo.ProfileSourceDigest = value
	case "mihomo.profile_overlay_digest":
		cfg.Mihomo.ProfileOverlayDigest = value
	case "mihomo.sniffer_enabled":
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("mihomo.sniffer_enabled must be a boolean")
		}
		cfg.Mihomo.SnifferEnabled = enabled
	case "mihomo.store_fake_ip":
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("mihomo.store_fake_ip must be a boolean")
		}
		cfg.Mihomo.StoreFakeIP = enabled
	case "mihomo.mixed_port":
		port, err := strconv.Atoi(value)
		if err != nil {
			return fmt.Errorf("mihomo.mixed_port must be a number")
		}
		cfg.Mihomo.MixedPort = port
	case "mihomo.redir_port":
		port, err := strconv.Atoi(value)
		if err != nil {
			return fmt.Errorf("mihomo.redir_port must be a number")
		}
		cfg.Mihomo.RedirPort = port
	case "mihomo.api_addr":
		cfg.Mihomo.APIAddr = value
	case "mihomo.secret":
		cfg.Mihomo.Secret = value
	case "tailscale.enabled":
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("tailscale.enabled must be a boolean")
		}
		cfg.Tailscale.Enabled = enabled
	case "tailscale.display_name":
		cfg.Tailscale.DisplayName = value
	case "tailscale.hostname":
		cfg.Tailscale.Hostname = strings.ToLower(value)
	case "tailscale.control_url":
		cfg.Tailscale.ControlURL = value
	case "tailscale.auth_key_file":
		cfg.Tailscale.AuthKeyFile = value
	case "tailscale.state_dir":
		cfg.Tailscale.StateDir = value
	case "tailscale.accept_routes":
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("tailscale.accept_routes must be a boolean")
		}
		cfg.Tailscale.AcceptRoutes = enabled
	case "tailscale.magic_dns_suffixes":
		cfg.Tailscale.MagicDNSSuffixes = splitCommaSeparated(strings.ToLower(value))
	case "tailscale.peer_cidrs":
		cfg.Tailscale.PeerCIDRs = splitCommaSeparated(value)
	case "tailscale.subnet_routes":
		cfg.Tailscale.SubnetRoutes = splitCommaSeparated(value)
	case "tailscale.allow_mac":
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("tailscale.allow_mac must be a boolean")
		}
		cfg.Tailscale.AllowMac = enabled
	case "tailscale.allow_all_devices":
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("tailscale.allow_all_devices must be a boolean")
		}
		cfg.Tailscale.AllowAllDevices = enabled
	case "tailscale.allowed_devices":
		cfg.Tailscale.AllowedDevices = splitCommaSeparated(value)
	case "tailscale.exit_node":
		cfg.Tailscale.ExitNode = value
	case "tailscale.exit_node_allow_lan_access":
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("tailscale.exit_node_allow_lan_access must be a boolean")
		}
		cfg.Tailscale.ExitNodeAllowLANAccess = enabled
	case "nftables.table_name":
		cfg.Transparent.NFTTableName = value
	case "nftables.fw_mark":
		mark, err := strconv.ParseUint(value, 0, 32)
		if err != nil {
			return fmt.Errorf("nftables.fw_mark must be a number")
		}
		cfg.Transparent.FwMark = uint32(mark)
	case "nftables.route_table_id":
		table, err := strconv.ParseUint(value, 0, 32)
		if err != nil {
			return fmt.Errorf("nftables.route_table_id must be a number")
		}
		cfg.Transparent.RouteTableID = uint32(table)
	case "nftables.route_rule_priority":
		priority, err := strconv.ParseUint(value, 0, 32)
		if err != nil {
			return fmt.Errorf("nftables.route_rule_priority must be a number")
		}
		cfg.Transparent.RouteRulePriority = uint32(priority)
	case "transparent.mode":
		cfg.Transparent.Mode = strings.ToLower(value)
	case "transparent.tun_device":
		cfg.Transparent.TUNDevice = value
	case "transparent.tun_stack":
		cfg.Transparent.TUNStack = strings.ToLower(value)
	case "transparent.tun_congestion_controller":
		cfg.Transparent.TUNCongestion = strings.ToLower(value)
	case "transparent.tun_auto_route":
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("transparent.tun_auto_route must be a boolean")
		}
		cfg.Transparent.TUNAutoRoute = enabled
	case "transparent.tun_auto_detect_interface":
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("transparent.tun_auto_detect_interface must be a boolean")
		}
		cfg.Transparent.TUNAutoDetectInterface = enabled
	case "transparent.tun_strict_route":
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("transparent.tun_strict_route must be a boolean")
		}
		cfg.Transparent.TUNStrictRoute = enabled
	case "transparent.tun_ipv6":
		cfg.Transparent.TUNIPv6 = strings.ToLower(value)
	case "transparent.ipv6_shared_l2_ready":
		ready, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("transparent.ipv6_shared_l2_ready must be a boolean")
		}
		cfg.Transparent.IPv6SharedL2Ready = ready
	case "transparent.ipv6_packet_broker_binary":
		cfg.Transparent.IPv6PacketBrokerBinary = value
	case "transparent.ipv6_packet_mtu":
		mtu, err := strconv.Atoi(value)
		if err != nil {
			return fmt.Errorf("transparent.ipv6_packet_mtu must be a number")
		}
		cfg.Transparent.IPv6PacketMTU = mtu
	case "local_system_proxy.enabled":
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("local_system_proxy.enabled must be a boolean")
		}
		cfg.LocalSystemProxy.Enabled = enabled
	case "lan_proxy.enabled":
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("lan_proxy.enabled must be a boolean")
		}
		cfg.LANProxy.Enabled = enabled
	case "lan_proxy.socks_port":
		port, err := strconv.Atoi(value)
		if err != nil {
			return fmt.Errorf("lan_proxy.socks_port must be a number")
		}
		cfg.LANProxy.SOCKSPort = port
	case "upstream_proxy.enabled":
		enabled, err := strconv.ParseBool(value)
		if err != nil {
			return fmt.Errorf("upstream_proxy.enabled must be a boolean")
		}
		cfg.UpstreamProxy.Enabled = enabled
	case "upstream_proxy.name":
		cfg.UpstreamProxy.Name = value
	case "upstream_proxy.type":
		cfg.UpstreamProxy.Type = strings.ToLower(value)
	case "upstream_proxy.server":
		cfg.UpstreamProxy.Server = value
	case "upstream_proxy.port":
		port, err := strconv.Atoi(value)
		if err != nil {
			return fmt.Errorf("upstream_proxy.port must be a number")
		}
		cfg.UpstreamProxy.Port = port
	case "upstream_proxy.username":
		cfg.UpstreamProxy.Username = value
	case "upstream_proxy.password":
		cfg.UpstreamProxy.Password = value
	case "upstream_proxy.match_domain":
		cfg.UpstreamProxy.MatchDomain = strings.ToLower(value)
	case "runtime.dir":
		cfg.Runtime.Dir = value
	default:
		return fmt.Errorf("unknown config key %s.%s", section, key)
	}
	return nil
}

func splitCommaSeparated(value string) []string {
	if strings.TrimSpace(value) == "" {
		return nil
	}
	parts := strings.Split(value, ",")
	values := make([]string, 0, len(parts))
	for _, part := range parts {
		if trimmed := strings.TrimSpace(part); trimmed != "" {
			values = append(values, trimmed)
		}
	}
	return values
}
