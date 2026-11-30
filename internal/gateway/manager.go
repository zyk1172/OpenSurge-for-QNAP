package gateway

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"time"

	"open-mihomo-gateway/internal/config"
	"open-mihomo-gateway/internal/device"
	"open-mihomo-gateway/internal/dhcp"
	"open-mihomo-gateway/internal/logfile"
	"open-mihomo-gateway/internal/mihomo"
	"open-mihomo-gateway/internal/platform"
	"open-mihomo-gateway/internal/platform/factory"
	"open-mihomo-gateway/internal/process"
	"open-mihomo-gateway/internal/runtime"
	"open-mihomo-gateway/internal/smartdns"
)

// Manager owns the gateway lifecycle: start, stop, reload and rollback.
type Manager struct {
	cfg   config.Config
	paths runtime.Paths
	deps  gatewayDeps
}

func New(cfg config.Config) Manager {
	return Manager{cfg: cfg, paths: runtime.NewPaths(cfg), deps: defaultGatewayDeps()}
}

type dhcpService interface {
	Check() error
	WriteConfig() error
	Start() (int, error)
	Stop(int) error
	Running(int) bool
}

type mihomoService interface {
	Check() error
	WriteConfig() error
	ValidateWrittenConfig() error
	ValidateWrittenConfigContext(context.Context) error
	Start() (int, error)
	Stop(int) error
	Running(int) bool
}

type smartDNSService interface {
	Check() error
	WriteConfig() error
	ValidateWrittenConfig() error
	ValidateWrittenConfigContext(context.Context) error
	Start() (int, error)
	Stop(int) error
	Running(int) bool
}

type gatewayDeps struct {
	geteuid            func() int
	loadState          func(string) (runtime.State, bool, error)
	saveState          func(string, runtime.State) error
	removeState        func(string) error
	ensure             func(runtime.Paths) error
	newDHCP            func(config.Config, runtime.Paths) dhcpService
	newMihomo          func(config.Config, runtime.Paths) mihomoService
	newSmartDNS        func(config.Config, runtime.Paths) smartDNSService
	newBackend         func() (platform.NetworkBackend, error)
	interfaces         func() ([]net.Interface, error)
	interfaceByName    func(string) (*net.Interface, error)
	interfaceAddrs     func(*net.Interface) ([]net.Addr, error)
	probeReservationIP func(ip string, expectedMAC string) error
	currentBoot        func() (runtime.BootSession, error)
	processFingerprint func(int) (string, error)
	processMatches     func(int, string) (bool, error)
	warmTailscale      func(context.Context, config.Config) error
	stopPrepared       func(config.Config) error
	now                func() time.Time
}

func defaultGatewayDeps() gatewayDeps {
	return gatewayDeps{
		geteuid:     os.Geteuid,
		loadState:   runtime.LoadState,
		saveState:   runtime.SaveState,
		removeState: runtime.RemoveState,
		ensure:      runtime.Ensure,
		newDHCP: func(cfg config.Config, paths runtime.Paths) dhcpService {
			return dhcp.New(cfg, paths)
		},
		newMihomo: func(cfg config.Config, paths runtime.Paths) mihomoService {
			return mihomo.New(cfg, paths)
		},
		newSmartDNS: func(cfg config.Config, paths runtime.Paths) smartDNSService {
			return smartdns.New(cfg, paths)
		},
		newBackend: func() (platform.NetworkBackend, error) {
			return factory.New()
		},
		interfaces:      net.Interfaces,
		interfaceByName: net.InterfaceByName,
		interfaceAddrs: func(iface *net.Interface) ([]net.Addr, error) {
			return iface.Addrs()
		},
		probeReservationIP: probeReservationIPConflict,
		currentBoot:        runtime.CurrentBootSession,
		processFingerprint: process.Fingerprint,
		processMatches:     process.MatchesFingerprint,
		warmTailscale:      mihomo.InitiateTailscaleWarmup,
		stopPrepared:       mihomo.StopPreparedLocked,
		now:                time.Now,
	}
}

func (m Manager) gatewayDeps() gatewayDeps {
	if m.deps.geteuid == nil {
		return defaultGatewayDeps()
	}
	return m.deps
}

func (m Manager) backend() (platform.NetworkBackend, error) {
	deps := m.gatewayDeps()
	if deps.newBackend == nil {
		return factory.New()
	}
	return deps.newBackend()
}

type noopSmartDNSService struct{}

func (noopSmartDNSService) Check() error                                       { return nil }
func (noopSmartDNSService) WriteConfig() error                                 { return nil }
func (noopSmartDNSService) ValidateWrittenConfig() error                       { return nil }
func (noopSmartDNSService) ValidateWrittenConfigContext(context.Context) error { return nil }
func (noopSmartDNSService) Start() (int, error)                                { return 0, nil }
func (noopSmartDNSService) Stop(int) error                                     { return nil }
func (noopSmartDNSService) Running(int) bool                                   { return true }

func newSmartDNSService(deps gatewayDeps, cfg config.Config, paths runtime.Paths) smartDNSService {
	if deps.newSmartDNS != nil {
		return deps.newSmartDNS(cfg, paths)
	}
	// Manager.New always carries the production SmartDNS constructor. A nil
	// constructor exists only on focused unit-test dependency seams that predate
	// the DNS frontend; keep those seams deterministic instead of reaching into
	// the host PATH for a real SmartDNS binary.
	if deps.geteuid != nil {
		return noopSmartDNSService{}
	}
	manager := smartdns.New(cfg, paths)
	return manager
}

func currentBoot(deps gatewayDeps) (runtime.BootSession, error) {
	if deps.currentBoot != nil {
		return deps.currentBoot()
	}
	return runtime.CurrentBootSession()
}

func processFingerprint(deps gatewayDeps, pid int) (string, error) {
	if deps.processFingerprint != nil {
		return deps.processFingerprint(pid)
	}
	return process.Fingerprint(pid)
}

func processMatches(deps gatewayDeps, pid int, fingerprint string) (bool, error) {
	if deps.processMatches != nil {
		return deps.processMatches(pid, fingerprint)
	}
	return process.MatchesFingerprint(pid, fingerprint)
}

func stopTrackedProcess(deps gatewayDeps, name string, pid int, fingerprint string, stop func(int) error) error {
	if pid <= 0 {
		return nil
	}
	if strings.TrimSpace(fingerprint) == "" {
		return stop(pid)
	}
	matches, err := processMatches(deps, pid, fingerprint)
	if err != nil {
		return fmt.Errorf("verify %s pid %d before stop: %w", name, pid, err)
	}
	if !matches {
		if process.IsAlive(pid) {
			return fmt.Errorf("verify %s pid %d before stop: process identity changed; refusing to signal the PID", name, pid)
		}
		return nil
	}
	return stop(pid)
}

func trackedProcessRunning(deps gatewayDeps, pid int, fingerprint string, running func(int) bool) bool {
	if pid <= 0 {
		return false
	}
	if strings.TrimSpace(fingerprint) == "" {
		return running(pid)
	}
	matches, err := processMatches(deps, pid, fingerprint)
	return err == nil && matches && running(pid)
}

func (m Manager) Start(ctx context.Context) error {
	if m.gatewayDeps().geteuid() != 0 {
		return fmt.Errorf("start requires root privileges; OpenSurge runs as root inside its container")
	}
	return m.withLifecycleLock(func() error { return m.start(ctx) })
}

func (m Manager) StartLocked(ctx context.Context) error {
	return m.start(ctx)
}

func (m Manager) start(ctx context.Context) error {
	return m.startWithCommit(ctx, nil)
}

func (m Manager) StartCandidateLocked(ctx context.Context, commit func() error) error {
	if commit == nil {
		return fmt.Errorf("candidate commit is required")
	}
	return m.startWithCommit(ctx, commit)
}

func (m Manager) startWithCommit(ctx context.Context, commit func() error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	ReportProgress(ctx, "checking_runtime")
	deps := m.gatewayDeps()
	if deps.geteuid() != 0 {
		return fmt.Errorf("start requires root privileges; OpenSurge runs as root inside its container")
	}
	if _, exists, err := deps.loadState(m.paths.StateFile); err != nil {
		return err
	} else if exists {
		return fmt.Errorf("gateway state already exists; run stop first")
	}
	if err := config.Normalize(&m.cfg); err != nil {
		return err
	}
	if err := config.PrepareDevicePolicy(&m.cfg); err != nil {
		return err
	}
	if err := config.Validate(m.cfg); err != nil {
		return err
	}
	if err := mihomo.PrepareDevicePolicy(&m.cfg); err != nil {
		return err
	}
	if err := m.stopPreparedEngine(deps); err != nil {
		return err
	}
	backend, err := m.backend()
	if err != nil {
		return err
	}
	ReportProgress(ctx, "validating_network")
	if err := deps.ensure(m.paths); err != nil {
		return err
	}
	bootSession, err := currentBoot(deps)
	if err != nil {
		return fmt.Errorf("determine current boot session: %w", err)
	}

	dhcpManager := deps.newDHCP(m.cfg, m.paths)
	mihomoManager := deps.newMihomo(m.cfg, m.paths)
	smartDNSManager := newSmartDNSService(deps, m.cfg, m.paths)
	if err := m.preflight(ctx, backend, dhcpManager, mihomoManager, deps); err != nil {
		return err
	}
	if err := smartDNSManager.Check(); err != nil {
		return err
	}
	ReportProgress(ctx, "checking_reservations")
	if err := m.checkReservationConflicts(deps); err != nil {
		return err
	}
	ReportProgress(ctx, "preparing_config")
	if err := mihomoManager.WriteConfig(); err != nil {
		return err
	}
	if err := dhcpManager.WriteConfig(); err != nil {
		return err
	}
	if err := smartDNSManager.WriteConfig(); err != nil {
		return err
	}
	ReportProgress(ctx, "validating_config")
	if err := mihomoManager.ValidateWrittenConfigContext(ctx); err != nil {
		return err
	}
	if err := smartDNSManager.ValidateWrittenConfigContext(ctx); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if commit != nil {
		ReportProgress(ctx, "saving_config")
		if err := commit(); err != nil {
			return err
		}
	}

	ReportProgress(ctx, "saving_runtime")
	profileDigest, err := config.MihomoProfileDigest(m.cfg)
	if err != nil {
		return fmt.Errorf("digest imported mihomo profile: %w", err)
	}
	if bundle := m.cfg.DevicePolicy.Bundle; bundle != nil {
		if err := dhcp.ReconcilePolicyLeases(m.paths.LeaseFile, bundle.Compiled.Reservations); err != nil {
			return err
		}
		if err := device.WritePolicyBundleSnapshot(m.paths.DevicePolicyApplied, *bundle); err != nil {
			return err
		}
	}

	// Same-LAN QNET traffic enters and exits on the same container interface, so
	// it can be selected safely with `ip rule iif` and does not need nftables or
	// source NAT. Isolated-LAN keeps the historical nftables/fwmark data plane.
	useIngressRouting := m.cfg.Gateway.SameLAN()
	ruleMode := platform.RoutingRuleFWMark
	if useIngressRouting {
		ruleMode = platform.RoutingRuleIngressInterface
	}

	natConfig := platform.NATConfig{
		LANInterface:      m.cfg.Gateway.Interface,
		UpstreamInterface: m.cfg.Gateway.UpstreamInterface,
		LANCIDR:           m.cfg.Gateway.LANCIDR,
		TUNDevice:         m.cfg.Transparent.TUNDevice,
		UpstreamGateway:   m.cfg.Gateway.UpstreamGateway,
		FwMark:            m.cfg.Transparent.FwMark,
		TableName:         m.cfg.Transparent.NFTTableName,
	}
	routingConfig := platform.RoutingConfig{
		LANInterface:      m.cfg.Gateway.Interface,
		UpstreamInterface: m.cfg.Gateway.UpstreamInterface,
		LANCIDR:           m.cfg.Gateway.LANCIDR,
		TUNDevice:         m.cfg.Transparent.TUNDevice,
		UpstreamGateway:   m.cfg.Gateway.UpstreamGateway,
		TableID:           m.cfg.Transparent.RouteTableID,
		RulePriority:      m.cfg.Transparent.RouteRulePriority,
		FwMark:            m.cfg.Transparent.FwMark,
		RuleMode:          ruleMode,
	}
	if useIngressRouting {
		routingConfig.FwMark = 0
	}

	snapshot, err := backend.Snapshot(ctx)
	if err != nil {
		return err
	}
	if !useIngressRouting {
		snapshot.NFTablesTable = natConfig.TableName
		snapshot.NAT = &natConfig
	}
	snapshot.Routing = &routingConfig

	state := runtime.State{
		Lifecycle:       "starting",
		StartedAt:       deps.now(),
		BootSessionID:   bootSession.ID,
		ProfileDigest:   profileDigest,
		DNSIPv6:         m.cfg.DNS.IPv6,
		DNSFrontend:     "smartdns",
		NetworkSnapshot: snapshot,
	}
	if bundle := m.cfg.DevicePolicy.Bundle; bundle != nil {
		state.DevicePolicyDigest = bundle.Digest
	}
	if err := deps.saveState(m.paths.StateFile, state); err != nil {
		_ = device.RemovePolicyBundleSnapshot(m.paths.DevicePolicyApplied)
		return err
	}

	ReportProgress(ctx, "enabling_forwarding")
	if err := ctx.Err(); err != nil {
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}
	if _, err := backend.EnableIPv4Forwarding(ctx); err != nil {
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}
	state.ForwardingApplied = true
	state.NetworkSnapshot.Applied.IPv4Forwarding = true
	if err := deps.saveState(m.paths.StateFile, state); err != nil {
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}

	ReportProgress(ctx, "starting_mihomo")
	if err := ctx.Err(); err != nil {
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}
	mihomoPID, err := startMihomoContext(ctx, mihomoManager)
	if err != nil {
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}
	state.PIDMihomo = mihomoPID
	state.MihomoProcessFingerprint, err = processFingerprint(deps, mihomoPID)
	if err != nil || (mihomoPID > 0 && state.MihomoProcessFingerprint == "") {
		if err == nil {
			err = fmt.Errorf("mihomo pid %d disappeared before its identity could be recorded", mihomoPID)
		}
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}
	if err := deps.saveState(m.paths.StateFile, state); err != nil {
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}

	ReportProgress(ctx, "starting_dns")
	pid, err := dhcpManager.Start()
	if err != nil {
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}
	state.PIDDNSMasq = pid
	state.DNSMasqProcessFingerprint, err = processFingerprint(deps, pid)
	if err != nil || (pid > 0 && state.DNSMasqProcessFingerprint == "") {
		if err == nil {
			err = fmt.Errorf("dnsmasq pid %d disappeared before its identity could be recorded", pid)
		}
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}
	if err := deps.saveState(m.paths.StateFile, state); err != nil {
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}

	ReportProgress(ctx, "waiting_for_tun")
	tunDevice, err := backend.WaitForTUN(ctx, m.cfg.Transparent.TUNDevice)
	if err != nil {
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}
	state.TUNDevice = tunDevice.Name
	routingConfig.TUNDevice = tunDevice.Name
	if !useIngressRouting {
		natConfig.TUNDevice = tunDevice.Name
		state.NetworkSnapshot.NAT = &natConfig
	}
	state.NetworkSnapshot.Routing = &routingConfig
	if err := deps.saveState(m.paths.StateFile, state); err != nil {
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}

	if !useIngressRouting {
		ReportProgress(ctx, "applying_firewall")
		if err := backend.SetupNAT(ctx, natConfig); err != nil {
			return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
		}
		state.NATApplied = true
		state.NetworkSnapshot.Applied.NAT = true
		if err := deps.saveState(m.paths.StateFile, state); err != nil {
			return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
		}
	}

	ReportProgress(ctx, "applying_routes")
	if err := backend.SetupPolicyRouting(ctx, routingConfig); err != nil {
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}
	if err := verifyPolicyRouting(ctx, backend, routingConfig); err != nil {
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}
	state.RoutingApplied = true
	state.NetworkSnapshot.Applied.PolicyRouting = true
	if err := deps.saveState(m.paths.StateFile, state); err != nil {
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}

	// Expose LAN :53 only after Mihomo, optional DHCP, TUN and policy routing are
	// all ready. This prevents clients from receiving a DNS answer while the
	// corresponding data plane is still incomplete.
	ReportProgress(ctx, "starting_dns_frontend")
	smartPID, err := smartDNSManager.Start()
	if err != nil {
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}
	state.PIDSmartDNS = smartPID
	state.SmartDNSProcessFingerprint, err = processFingerprint(deps, smartPID)
	if err != nil || (smartPID > 0 && state.SmartDNSProcessFingerprint == "") {
		if err == nil {
			err = fmt.Errorf("smartdns pid %d disappeared before its identity could be recorded", smartPID)
		}
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}
	state.Lifecycle = "running"
	if err := deps.saveState(m.paths.StateFile, state); err != nil {
		return m.rollback(ctx, err, state, backend, dhcpManager, mihomoManager, smartDNSManager)
	}

	fmt.Printf("Gateway runtime prepared in %s\n", m.paths.Dir)
	if mihomoPID > 0 {
		fmt.Printf("mihomo started with pid %d\n", mihomoPID)
	}
	if pid > 0 {
		fmt.Printf("dnsmasq DHCP started with pid %d\n", pid)
	}
	if smartPID > 0 {
		fmt.Printf("SmartDNS started with pid %d\n", smartPID)
	}
	m.warmManagedTailscale(ctx, deps)
	if useIngressRouting {
		fmt.Printf("TUN %s active; ingress-interface routing table %d applied; nftables not required for same-LAN mode\n",
			tunDevice.Name, routingConfig.TableID)
	} else {
		fmt.Printf("TUN %s active; nftables table %s and routing table %d applied\n",
			tunDevice.Name, natConfig.TableName, routingConfig.TableID)
	}
	return nil
}

func verifyPolicyRouting(ctx context.Context, backend platform.NetworkBackend, cfg platform.RoutingConfig) error {
	present, err := backend.PolicyRoutingPresent(ctx, cfg)
	if err != nil {
		return fmt.Errorf("verify policy routing: %w", err)
	}
	if !present {
		return fmt.Errorf("verify policy routing: OpenSurge policy rule or dedicated routes are missing")
	}
	return nil
}

// reapplyPolicyRouting repairs the part of the data plane that can disappear
// when mihomo recreates its TUN device. It deliberately uses the persisted
// routing recipe rather than rebuilding it from desired config, so a recovery
// cannot silently apply a different topology than the one that is running.
func (m Manager) reapplyPolicyRouting(ctx context.Context, state *runtime.State, backend platform.NetworkBackend) error {
	if state == nil || state.NetworkSnapshot == nil || state.NetworkSnapshot.Routing == nil {
		return fmt.Errorf("runtime state does not contain the applied policy routing recipe")
	}
	routing := *state.NetworkSnapshot.Routing
	if !routing.DirectFallback {
		requestedTUN := strings.TrimSpace(routing.TUNDevice)
		if requestedTUN == "" {
			requestedTUN = strings.TrimSpace(m.cfg.Transparent.TUNDevice)
		}
		if requestedTUN == "" {
			return fmt.Errorf("runtime policy routing recipe does not contain a TUN device")
		}
		tunDevice, err := backend.WaitForTUN(ctx, requestedTUN)
		if err != nil {
			return fmt.Errorf("wait for replacement TUN: %w", err)
		}
		routing.TUNDevice = tunDevice.Name
	}
	if err := backend.SetupPolicyRouting(ctx, routing); err != nil {
		return fmt.Errorf("reapply policy routing: %w", err)
	}
	if err := verifyPolicyRouting(ctx, backend, routing); err != nil {
		return err
	}
	state.TUNDevice = routing.TUNDevice
	state.RoutingApplied = true
	state.NetworkSnapshot.Routing = &routing
	state.NetworkSnapshot.Applied.PolicyRouting = true
	return nil
}

func (m Manager) Reload(ctx context.Context) error {
	if m.gatewayDeps().geteuid() != 0 {
		return fmt.Errorf("reload requires root privileges")
	}
	return m.withLifecycleLock(func() error { return m.reload(ctx) })
}

func (m Manager) ReloadLocked(ctx context.Context) error {
	return m.reload(ctx)
}

func (m Manager) reload(ctx context.Context) error {
	ReportProgress(ctx, "checking_runtime")
	deps := m.gatewayDeps()
	if deps.geteuid() != 0 {
		return fmt.Errorf("reload requires root privileges")
	}
	state, exists, err := deps.loadState(m.paths.StateFile)
	if err != nil {
		return err
	}
	if !exists {
		return fmt.Errorf("gateway is not running; run start instead")
	}
	bootSession, err := currentBoot(deps)
	if err != nil {
		return fmt.Errorf("determine current boot session: %w", err)
	}
	if !state.BelongsToBoot(bootSession) {
		return fmt.Errorf("gateway runtime was interrupted by a container or host restart; run stop to recover it before reload")
	}
	dhcpManager := deps.newDHCP(m.cfg, m.paths)
	mihomoManager := deps.newMihomo(m.cfg, m.paths)
	smartDNSManager := newSmartDNSService(deps, m.cfg, m.paths)
	dhcpReady := !m.cfg.DHCP.Enabled || trackedProcessRunning(deps, state.PIDDNSMasq, state.DNSMasqProcessFingerprint, dhcpManager.Running)
	if !dhcpReady ||
		!trackedProcessRunning(deps, state.PIDSmartDNS, state.SmartDNSProcessFingerprint, smartDNSManager.Running) ||
		!trackedProcessRunning(deps, state.PIDMihomo, state.MihomoProcessFingerprint, mihomoManager.Running) {
		return fmt.Errorf("gateway is degraded; reload requires SmartDNS, mihomo, and enabled DHCP to be running")
	}
	if err := m.ValidateReloadCandidate(ctx); err != nil {
		return &ReloadError{Phase: ReloadValidation, Err: err}
	}
	if err := m.stop(ctx); err != nil {
		return &ReloadError{Phase: ReloadStop, Err: err}
	}
	if err := m.start(ctx); err != nil {
		return &ReloadError{Phase: ReloadStart, Err: err}
	}
	return nil
}

func (m Manager) RestartMihomo(ctx context.Context) error {
	if m.gatewayDeps().geteuid() != 0 {
		return fmt.Errorf("restart-mihomo requires root privileges")
	}
	return m.withLifecycleLock(func() error { return m.restartMihomo(ctx) })
}

func (m Manager) restartMihomo(ctx context.Context) error {
	ReportProgress(ctx, "checking_runtime")
	deps := m.gatewayDeps()
	if deps.geteuid() != 0 {
		return fmt.Errorf("restart-mihomo requires root privileges")
	}
	state, exists, err := deps.loadState(m.paths.StateFile)
	if err != nil {
		return err
	}
	if !exists {
		return fmt.Errorf("gateway is not running; run start instead")
	}
	bootSession, err := currentBoot(deps)
	if err != nil {
		return fmt.Errorf("determine current boot session: %w", err)
	}
	if !state.BelongsToBoot(bootSession) {
		return fmt.Errorf("gateway runtime was interrupted by a restart; run stop to recover it first")
	}
	if state.Lifecycle != "" && state.Lifecycle != "running" || state.DNSFrontend == "smartdns" && state.PIDSmartDNS <= 0 {
		return fmt.Errorf("gateway startup or cleanup is incomplete; full gateway recovery is required before restarting mihomo")
	}
	if state.DNSFrontend == "smartdns" {
		dns := newSmartDNSService(deps, m.cfg, m.paths)
		localDNS := deps.newDHCP(m.cfg, m.paths)
		if !trackedProcessRunning(deps, state.PIDSmartDNS, state.SmartDNSProcessFingerprint, dns.Running) ||
			dhcp.ShouldRun(m.cfg) && !trackedProcessRunning(deps, state.PIDDNSMasq, state.DNSMasqProcessFingerprint, localDNS.Running) {
			return fmt.Errorf("gateway DNS is not running; full gateway recovery is required before restarting mihomo")
		}
	}
	desiredProfileDigest, err := config.MihomoProfileDigest(m.cfg)
	if err != nil {
		return fmt.Errorf("digest current imported mihomo profile: %w", err)
	}
	if desiredProfileDigest != state.ProfileDigest {
		return fmt.Errorf("desired imported mihomo profile differs from the applied runtime; run reload instead")
	}

	mihomoManager := deps.newMihomo(m.cfg, m.paths)
	ReportProgress(ctx, "validating_config")
	if err := mihomoManager.ValidateWrittenConfig(); err != nil {
		return fmt.Errorf("prepared mihomo config validation failed: %w", err)
	}

	previousPID := state.PIDMihomo
	previousFingerprint := state.MihomoProcessFingerprint
	previousRoutingApplied := state.RoutingApplied
	state.PIDMihomo = 0
	state.MihomoProcessFingerprint = ""
	// A Mihomo restart can recreate the TUN and invalidate the dedicated default
	// route. Persist the transition as degraded before touching the process so a
	// crash cannot leave runtime state claiming that routing is still healthy.
	state.RoutingApplied = false
	if err := deps.saveState(m.paths.StateFile, state); err != nil {
		return fmt.Errorf("mark mihomo restart in runtime state: %w", err)
	}
	ReportProgress(ctx, "stopping_mihomo")
	if err := stopTrackedProcess(deps, "mihomo", previousPID, previousFingerprint, mihomoManager.Stop); err != nil {
		if trackedProcessRunning(deps, previousPID, previousFingerprint, mihomoManager.Running) {
			state.PIDMihomo = previousPID
			state.MihomoProcessFingerprint = previousFingerprint
			state.RoutingApplied = previousRoutingApplied
		}
		return errors.Join(fmt.Errorf("stop mihomo pid %d: %w", previousPID, err), deps.saveState(m.paths.StateFile, state))
	}

	archivedLog, err := archiveMihomoLog(m.paths.MihomoLog, deps.now())
	if err != nil {
		return fmt.Errorf("archive mihomo log before restart: %w", err)
	}
	ReportProgress(ctx, "starting_mihomo")
	newPID, err := startMihomoContext(ctx, mihomoManager)
	if err != nil {
		return fmt.Errorf("start replacement mihomo process: %w", err)
	}
	state.PIDMihomo = newPID
	state.MihomoProcessFingerprint, err = processFingerprint(deps, newPID)
	if err != nil || (newPID > 0 && state.MihomoProcessFingerprint == "") {
		if err == nil {
			err = fmt.Errorf("replacement mihomo pid %d disappeared before its identity could be recorded", newPID)
		}
		return errors.Join(err, mihomoManager.Stop(newPID))
	}
	if err := deps.saveState(m.paths.StateFile, state); err != nil {
		return errors.Join(fmt.Errorf("save replacement mihomo pid: %w", err), mihomoManager.Stop(newPID))
	}

	ReportProgress(ctx, "reapplying_routes")
	backend, err := m.backend()
	if err != nil {
		stopErr := mihomoManager.Stop(newPID)
		if stopErr == nil {
			state.PIDMihomo = 0
			state.MihomoProcessFingerprint = ""
		}
		return errors.Join(fmt.Errorf("create network backend while repairing policy routing: %w", err), stopErr, deps.saveState(m.paths.StateFile, state))
	}
	if err := m.reapplyPolicyRouting(ctx, &state, backend); err != nil {
		stopErr := mihomoManager.Stop(newPID)
		if stopErr == nil {
			state.PIDMihomo = 0
			state.MihomoProcessFingerprint = ""
			state.RoutingApplied = false
		}
		return errors.Join(fmt.Errorf("repair policy routing after mihomo restart: %w", err), stopErr, deps.saveState(m.paths.StateFile, state))
	}
	if err := deps.saveState(m.paths.StateFile, state); err != nil {
		// The previous durable state already tracks the replacement PID but marks
		// routing as unapplied. Keep the replacement process running so recovery
		// can still identify and stop it safely; killing it here would leave a
		// durable dead PID with no way to record the correction when storage is
		// already failing.
		return fmt.Errorf("save repaired routing state: %w; replacement mihomo remains running and runtime stays degraded for recovery", err)
	}

	fmt.Printf("mihomo restarted with pid %d\n", newPID)
	if archivedLog != "" {
		fmt.Printf("previous mihomo log archived at %s\n", archivedLog)
	}
	return nil
}

func (m Manager) warmManagedTailscale(ctx context.Context, deps gatewayDeps) {
	if !m.cfg.Tailscale.Enabled || deps.warmTailscale == nil {
		return
	}
	ReportProgress(ctx, "initiating_tailscale")
	if err := deps.warmTailscale(ctx, m.cfg); err != nil {
		reportNotice(ctx, "tailscale_warmup_unavailable")
		return
	}
	reportNotice(ctx, "tailscale_warmup_started")
}

func archiveMihomoLog(path string, _ time.Time) (string, error) {
	info, err := os.Stat(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if info.Size() == 0 {
		return "", nil
	}
	if err := logfile.Rotate(path, logfile.MaxSize, true); err != nil {
		return "", err
	}
	ext := filepath.Ext(path)
	return strings.TrimSuffix(path, ext) + "-previous" + ext, nil
}

// ValidateReloadCandidate validates generated configuration in an isolated
// directory while the current gateway is still serving clients.
func (m Manager) ValidateReloadCandidate(ctx context.Context) error {
	ReportProgress(ctx, "validating_network")
	parent := filepath.Dir(m.paths.Dir)
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return err
	}
	temp, err := os.MkdirTemp(parent, ".opensurge-reload-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(temp)

	candidateConfig := m.cfg
	if err := config.Normalize(&candidateConfig); err != nil {
		return err
	}
	if err := config.PrepareDevicePolicy(&candidateConfig); err != nil {
		return err
	}
	candidateConfig.Runtime.Dir = temp
	candidateConfig.Mihomo.Config = filepath.Join(temp, "mihomo.yaml")
	if err := config.Validate(candidateConfig); err != nil {
		return err
	}
	candidate := Manager{cfg: candidateConfig, paths: runtime.NewPaths(candidateConfig), deps: m.gatewayDeps()}
	deps := candidate.gatewayDeps()
	if err := deps.ensure(candidate.paths); err != nil {
		return err
	}
	backend, err := candidate.backend()
	if err != nil {
		return err
	}
	dhcpManager := deps.newDHCP(candidate.cfg, candidate.paths)
	mihomoManager := deps.newMihomo(candidate.cfg, candidate.paths)
	smartDNSManager := newSmartDNSService(deps, candidate.cfg, candidate.paths)
	if err := candidate.preflightWithOwnership(ctx, backend, dhcpManager, mihomoManager, deps, false); err != nil {
		return err
	}
	if err := smartDNSManager.Check(); err != nil {
		return err
	}
	ReportProgress(ctx, "checking_reservations")
	if err := candidate.checkReservationConflicts(deps); err != nil {
		return err
	}
	ReportProgress(ctx, "preparing_config")
	if err := mihomoManager.WriteConfig(); err != nil {
		return err
	}
	if err := dhcpManager.WriteConfig(); err != nil {
		return err
	}
	if err := smartDNSManager.WriteConfig(); err != nil {
		return err
	}
	ReportProgress(ctx, "validating_config")
	if err := mihomoManager.ValidateWrittenConfig(); err != nil {
		return err
	}
	return smartDNSManager.ValidateWrittenConfigContext(ctx)
}

func (m Manager) Stop(ctx context.Context) error {
	if m.gatewayDeps().geteuid() != 0 {
		return fmt.Errorf("stop requires root privileges")
	}
	return m.withLifecycleLock(func() error { return m.stop(ctx) })
}

// StopLocked is for configuration transactions holding the runtime lifecycle lock.
func (m Manager) StopLocked(ctx context.Context) error {
	return m.stop(ctx)
}

func (m Manager) stop(ctx context.Context) error {
	ReportProgress(ctx, "checking_runtime")
	deps := m.gatewayDeps()
	if deps.geteuid() != 0 {
		return fmt.Errorf("stop requires root privileges")
	}
	// An unresolved prepared process must not prevent independent, owned
	// gateway resources from being cleaned. Keep the error and retry journal.
	cleanupErr := m.stopPreparedEngine(deps)
	state, exists, err := deps.loadState(m.paths.StateFile)
	if err != nil {
		return errors.Join(cleanupErr, err)
	}
	if exists {
		bootSession, bootErr := currentBoot(deps)
		if bootErr != nil {
			return errors.Join(cleanupErr, fmt.Errorf("determine current boot session: %w", bootErr))
		}
		if !state.BelongsToBoot(bootSession) {
			return errors.Join(cleanupErr, m.cleanupInterruptedRuntime(ctx, deps, state))
		}
	}
	backend, err := m.backend()
	if err != nil {
		return errors.Join(cleanupErr, err)
	}
	if exists {
		if state.NetworkSnapshot == nil && (state.ForwardingApplied || state.NATApplied || state.RoutingApplied) {
			return errors.Join(cleanupErr, fmt.Errorf("runtime state records applied network changes but has no network snapshot; refusing blind cleanup"))
		}
		state.Lifecycle = "stopping"
		if err := deps.saveState(m.paths.StateFile, state); err != nil {
			return errors.Join(cleanupErr, fmt.Errorf("mark gateway teardown before stopping services: %w", err))
		}
		// Stop the LAN DNS front door first so no new client can receive an
		// answer while the network data plane is being dismantled.
		ReportProgress(ctx, "stopping_dns_frontend")
		smartDNSManager := newSmartDNSService(deps, m.cfg, m.paths)
		cleanupErr = errors.Join(cleanupErr, stopTrackedProcess(deps, "smartdns", state.PIDSmartDNS, state.SmartDNSProcessFingerprint, smartDNSManager.Stop))
		ReportProgress(ctx, "restoring_network")
		if state.NetworkSnapshot != nil {
			cleanupErr = errors.Join(cleanupErr, backend.Restore(ctx, state.NetworkSnapshot))
		}
		ReportProgress(ctx, "stopping_dns")
		dhcpManager := deps.newDHCP(m.cfg, m.paths)
		cleanupErr = errors.Join(cleanupErr, stopTrackedProcess(deps, "dnsmasq", state.PIDDNSMasq, state.DNSMasqProcessFingerprint, dhcpManager.Stop))
		ReportProgress(ctx, "stopping_mihomo")
		mihomoManager := deps.newMihomo(m.cfg, m.paths)
		cleanupErr = errors.Join(cleanupErr, stopTrackedProcess(deps, "mihomo", state.PIDMihomo, state.MihomoProcessFingerprint, mihomoManager.Stop))
	}
	if cleanupErr != nil {
		return cleanupErr
	}
	ReportProgress(ctx, "clearing_runtime")
	cleanupErr = errors.Join(cleanupErr, deps.removeState(m.paths.StateFile))
	cleanupErr = errors.Join(cleanupErr, device.RemovePolicyBundleSnapshot(m.paths.DevicePolicyApplied))
	if cleanupErr != nil {
		return cleanupErr
	}

	fmt.Println("Gateway stopped and runtime state cleared.")
	return nil
}

func (m Manager) stopPreparedEngine(deps gatewayDeps) error {
	stop := deps.stopPrepared
	if stop == nil {
		stop = mihomo.StopPreparedLocked
	}
	if err := stop(m.cfg); err != nil {
		return fmt.Errorf("release prepared engine before gateway transition: %w", err)
	}
	return nil
}

// cleanupInterruptedRuntime never signals stale PIDs. It may, however, restore
// persisted network state: snapshot cleanup is content-scoped and is exactly the
// safe recovery path required after a container/process restart.
func (m Manager) cleanupInterruptedRuntime(ctx context.Context, deps gatewayDeps, state runtime.State) error {
	if state.NetworkSnapshot != nil {
		backend, err := m.backend()
		if err != nil {
			return err
		}
		cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		defer cancel()
		ReportProgress(cleanupCtx, "restoring_network")
		if err := backend.Restore(cleanupCtx, state.NetworkSnapshot); err != nil {
			return fmt.Errorf("restore interrupted gateway network state: %w", err)
		}
	}
	ReportProgress(ctx, "clearing_runtime")
	cleanupErr := errors.Join(
		deps.removeState(m.paths.StateFile),
		device.RemovePolicyBundleSnapshot(m.paths.DevicePolicyApplied),
	)
	if cleanupErr != nil {
		return cleanupErr
	}
	fmt.Println("Interrupted gateway runtime was reconciled without signaling stale PIDs.")
	return nil
}

func (m Manager) preflight(ctx context.Context, backend platform.NetworkBackend, dhcpManager dhcpService, mihomoManager mihomoService, deps gatewayDeps) error {
	return m.preflightWithOwnership(ctx, backend, dhcpManager, mihomoManager, deps, true)
}

func (m Manager) preflightWithOwnership(ctx context.Context, backend platform.NetworkBackend, dhcpManager dhcpService, mihomoManager mihomoService, deps gatewayDeps, checkOwnership bool) error {
	if err := dhcpManager.Check(); err != nil {
		return err
	}
	if err := mihomoManager.Check(); err != nil {
		return err
	}
	caps, err := backend.Capabilities(ctx)
	if err != nil {
		return err
	}
	sameLAN := m.cfg.Gateway.SameLAN()
	// Real platform backends return a non-nil Missing map. Test doubles may omit
	// it; in that case capability gating is intentionally left to the test.
	if caps.Missing != nil {
		if !caps.CapNetAdmin {
			return platform.NewError(platform.CodeCapabilityMissing, "CAP_NET_ADMIN is required").WithDetail("capability", "NET_ADMIN")
		}
		if m.cfg.DHCP.Enabled && !caps.CapNetRaw {
			return platform.NewError(platform.CodeCapabilityMissing, "CAP_NET_RAW is required while DHCP is enabled").WithDetail("capability", "NET_RAW")
		}
		if !caps.TUNDeviceNode {
			return platform.NewError(platform.CodeTUNUnavailable, "/dev/net/tun is required")
		}
		if !sameLAN && (!caps.NFTables || !caps.NFTablesJSON) {
			return platform.NewError(platform.CodeNFTablesUnavailable, "nftables with JSON output is required for isolated-LAN mode")
		}
		if !caps.IProute2 {
			return platform.NewError(platform.CodeIPRoute2Unavailable, "iproute2 is required")
		}
		if !caps.IPv4ForwardSysctl || !caps.IPv4ForwardReady {
			return platform.NewError(platform.CodeForwardingUnavailable, "IPv4 forwarding must already be enabled or writable in this network namespace")
		}
	}

	sameInterface := strings.TrimSpace(m.cfg.Gateway.Interface) == strings.TrimSpace(m.cfg.Gateway.UpstreamInterface)
	if sameLAN {
		if !sameInterface {
			return fmt.Errorf("gateway.mode %s requires gateway and upstream interfaces to match", m.cfg.Gateway.Mode)
		}
	} else if sameInterface {
		return fmt.Errorf("gateway and upstream interfaces must differ")
	}
	if err := backend.EnsureTUN(ctx); err != nil {
		return err
	}
	topology := platform.NetworkConfig{
		LANInterface:       m.cfg.Gateway.Interface,
		LANIP:              m.cfg.Gateway.LANIP,
		LANCIDR:            m.cfg.Gateway.LANCIDR,
		UpstreamInterface:  m.cfg.Gateway.UpstreamInterface,
		UpstreamGateway:    m.cfg.Gateway.UpstreamGateway,
		NFTTableName:       m.cfg.Transparent.NFTTableName,
		FwMark:             m.cfg.Transparent.FwMark,
		RouteTableID:       m.cfg.Transparent.RouteTableID,
		RouteRulePriority:  m.cfg.Transparent.RouteRulePriority,
		SameLAN:            sameLAN,
		SkipOwnershipCheck: !checkOwnership,
	}
	if err := backend.ValidateTopology(ctx, topology); err != nil {
		return err
	}
	if _, err := deps.interfaceByName(m.cfg.Gateway.Interface); err != nil {
		return fmt.Errorf("interface %s: %w", m.cfg.Gateway.Interface, err)
	}
	return nil
}

func (m Manager) rollback(ctx context.Context, cause error, state runtime.State, backend platform.NetworkBackend, dhcpManager dhcpService, mihomoManager mihomoService, smartDNSManager smartDNSService) error {
	if ctx.Err() != nil {
		cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
		defer cancel()
		ctx = cleanupCtx
	}
	ReportProgress(ctx, "rolling_back")
	deps := m.gatewayDeps()
	var cleanupErr error
	state.Lifecycle = "cleanup"
	cleanupErr = errors.Join(cleanupErr, deps.saveState(m.paths.StateFile, state))
	cleanupErr = errors.Join(cleanupErr, stopTrackedProcess(deps, "smartdns", state.PIDSmartDNS, state.SmartDNSProcessFingerprint, smartDNSManager.Stop))
	if state.NetworkSnapshot != nil {
		cleanupErr = errors.Join(cleanupErr, backend.Restore(ctx, state.NetworkSnapshot))
	}
	cleanupErr = errors.Join(cleanupErr, stopTrackedProcess(deps, "dnsmasq", state.PIDDNSMasq, state.DNSMasqProcessFingerprint, dhcpManager.Stop))
	cleanupErr = errors.Join(cleanupErr, stopTrackedProcess(deps, "mihomo", state.PIDMihomo, state.MihomoProcessFingerprint, mihomoManager.Stop))
	if cleanupErr != nil {
		return fmt.Errorf("%w; rollback failed and runtime state was retained for recovery: %v", cause, cleanupErr)
	}
	cleanupErr = errors.Join(cleanupErr, deps.removeState(m.paths.StateFile))
	cleanupErr = errors.Join(cleanupErr, device.RemovePolicyBundleSnapshot(m.paths.DevicePolicyApplied))
	if cleanupErr != nil {
		return fmt.Errorf("%w; rollback cleanup failed: %v", cause, cleanupErr)
	}
	return cause
}

// Production engines observe the lifecycle budget. Existing test doubles and
// services without a contextual starter retain their narrow Start contract.
func startMihomoContext(ctx context.Context, engine mihomoService) (int, error) {
	if contextual, ok := engine.(interface {
		StartContext(context.Context) (int, error)
	}); ok {
		return contextual.StartContext(ctx)
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	return engine.Start()
}
