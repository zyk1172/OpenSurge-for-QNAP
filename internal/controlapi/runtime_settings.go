package controlapi

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"open-mihomo-gateway/internal/config"
	"open-mihomo-gateway/internal/gateway"
	"open-mihomo-gateway/internal/mihomo"
	"open-mihomo-gateway/internal/runtime"
)

const runtimeSettingsOperation = "apply-runtime-settings"

type runtimeSettingsRunner interface {
	ApplyRuntimeSettings(context.Context, string, string, ControlConfig) (ProfileApplyResult, error)
}

func (s *Server) handleApplyRuntimeSettings(w http.ResponseWriter, r *http.Request) {
	runner, ok := s.runner.(runtimeSettingsRunner)
	if !ok {
		writeError(w, http.StatusNotFound, "not_found", "runtime settings are only available in the NAS container")
		return
	}
	id := r.Header.Get("Idempotency-Key")
	if id != "" {
		if !validOperationID(id) {
			writeError(w, http.StatusBadRequest, "invalid_operation_id", "invalid operation id")
			return
		}
		if existing, err := s.store.Operation(id); err == nil {
			if existing.Kind != runtimeSettingsOperation {
				writeError(w, http.StatusConflict, "operation_id_conflict", "operation id belongs to a different action")
				return
			}
			writeJSON(w, http.StatusAccepted, existing)
			return
		}
	} else {
		id = randomToken(12)
	}

	revision := strings.Trim(r.Header.Get("If-Match"), `"`)
	if revision == "" || revision != fileDigest(s.configPath) {
		writeError(w, http.StatusConflict, "revision_conflict", "If-Match must contain the current config revision")
		return
	}
	var input ControlConfig
	if err := decodeJSON(r, &input, 256<<10); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", err.Error())
		return
	}
	if !s.lifecycleMu.TryLock() {
		writeError(w, http.StatusConflict, "operation_in_progress", "another gateway lifecycle operation is already running")
		return
	}
	op := newOperation(id, runtimeSettingsOperation)
	if err := s.store.CreateOperation(op); err != nil {
		s.lifecycleMu.Unlock()
		code := http.StatusInternalServerError
		if errors.Is(err, errOperationExists) {
			code = http.StatusConflict
		}
		writeError(w, code, "operation_failed", err.Error())
		return
	}
	go func(op Operation) {
		defer s.lifecycleMu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), gatewayOperationTimeout)
		defer cancel()
		result, err := runner.ApplyRuntimeSettings(s.observeOperation(ctx, &op), s.configPath, revision, input)
		op.ConfigRevision, op.GatewayRestarted, op.Rollback = result.Revision, result.Reloaded, result.Rollback
		if s.dnsHealth != nil && (result.Reloaded || result.Rollback != nil) {
			s.dnsHealth.reset()
		}
		s.finishOperation(&op, err)
	}(op)
	writeJSON(w, http.StatusAccepted, op)
}

type runtimeSettingsDeps struct {
	profileApplyDeps
	validateCandidate func(context.Context, config.Config) error
	stop              func(context.Context, config.Config) error
	write             func(string, []byte, os.FileMode) error
}

func (ContainerRunner) ApplyRuntimeSettings(ctx context.Context, path, revision string, input ControlConfig) (ProfileApplyResult, error) {
	if os.Geteuid() != 0 {
		return ProfileApplyResult{}, fmt.Errorf("privileged helper is required")
	}
	initial, err := config.LoadRecovery(path)
	if err != nil {
		return ProfileApplyResult{}, err
	}
	var result ProfileApplyResult
	err = runtime.WithLifecycleLock(initial, func() error {
		cfg, err := config.LoadRecovery(path)
		if err != nil {
			return err
		}
		if filepath.Clean(cfg.Runtime.Dir) != filepath.Clean(initial.Runtime.Dir) {
			return fmt.Errorf("runtime.dir changed while applying settings; reread configuration")
		}
		if err := validateContainerTopology(cfg.Gateway.Mode); err != nil {
			return err
		}
		paths := runtime.NewPaths(cfg)
		state, active, err := runtime.LoadState(paths.StateFile)
		if err != nil {
			return err
		}
		if active {
			boot, err := runtime.CurrentBootSession()
			if err != nil {
				return err
			}
			if !state.BelongsToBoot(boot) || (state.Lifecycle != "" && state.Lifecycle != "running") {
				return fmt.Errorf("gateway cleanup or recovery is required before applying runtime settings")
			}
			desired, found, err := runtime.LoadGatewayDesiredState(runtime.GatewayDesiredStatePath(paths.Dir))
			if err != nil {
				return err
			}
			if found && !desired.Running {
				return fmt.Errorf("gateway stop is pending; reread configuration after teardown")
			}
		}
		result, err = applyRuntimeSettingsLocked(ctx, path, revision, cfg, input, active, runtimeSettingsDeps{
			profileApplyDeps: defaultLockedProfileApplyDeps(),
			validateCandidate: func(ctx context.Context, candidate config.Config) error {
				return gateway.New(candidate).ValidateReloadCandidate(ctx)
			},
			stop: func(ctx context.Context, current config.Config) error {
				return gateway.New(current).StopLocked(ctx)
			},
			write: writeAtomic,
		})
		return err
	})
	return result, err
}

func applyRuntimeSettingsLocked(ctx context.Context, path, revision string, current config.Config, input ControlConfig, active bool, deps runtimeSettingsDeps) (ProfileApplyResult, error) {
	if err := ctx.Err(); err != nil {
		return ProfileApplyResult{}, err
	}
	original, err := os.ReadFile(path)
	if err != nil {
		return ProfileApplyResult{}, err
	}
	digest := sha256.Sum256(original)
	if hex.EncodeToString(digest[:]) != revision {
		return ProfileApplyResult{}, fmt.Errorf("config revision conflict; reread configuration")
	}

	// The NAS UI owns runtime options. Deployment topology and the immutable DNS
	// listeners still come from the current persisted configuration.
	settings := controlConfigFrom(current, revision)
	settings.DNS.ResolverMode = input.DNS.ResolverMode
	settings.DNS.ResolverUpstreams = input.DNS.ResolverUpstreams
	settings.DNS.ProxyNodeUpstreams = input.DNS.ProxyNodeUpstreams
	settings.DNS.ResolverAllowPlaintext = input.DNS.ResolverAllowPlaintext
	settings.DNS.ResolverProxyEnabled = input.DNS.ResolverProxyEnabled
	settings.DNS.ResolverProxyTarget = input.DNS.ResolverProxyTarget
	settings.DNS.MihomoUseSmartDNS = input.DNS.MihomoUseSmartDNS
	settings.Mihomo = input.Mihomo
	settings.Transparent.TUNStack = input.Transparent.TUNStack
	settings.Transparent.TUNCongestion = input.Transparent.TUNCongestion
	settings.LANProxy = input.LANProxy
	settings.DNS.IPv6 = false
	settings.Transparent.TUNIPv6 = config.TUNIPv6Off
	settings.Transparent.IPv6SharedL2Ready = false

	gateway.ReportProgress(ctx, "validating_config")
	candidate, createdPolicy, err := prepareControlConfig(path, current, settings)
	keepPolicy := false
	defer func() {
		if createdPolicy != "" && !keepPolicy {
			_ = os.Remove(createdPolicy)
		}
	}()
	if err != nil {
		return ProfileApplyResult{}, err
	}
	if err := config.PrepareDevicePolicy(&candidate); err != nil {
		return ProfileApplyResult{}, err
	}
	if active {
		if err := deps.validateCandidate(ctx, candidate); err != nil {
			return ProfileApplyResult{}, err
		}
	}
	if err := ctx.Err(); err != nil {
		return ProfileApplyResult{}, err
	}
	if revision != fileDigest(path) {
		return ProfileApplyResult{}, fmt.Errorf("config revision conflict; reread configuration")
	}

	payload := []byte(config.Render(candidate))
	if active {
		// Preserve the operator's running intent during a planned restart.
		// Legacy installs infer it from runtime state, which stop removes.
		desiredPath := runtime.GatewayDesiredStatePath(current.Runtime.Dir)
		if _, exists, err := runtime.LoadGatewayDesiredState(desiredPath); err != nil {
			return ProfileApplyResult{}, err
		} else if !exists {
			if err := runtime.SaveGatewayDesiredState(desiredPath, true); err != nil {
				return ProfileApplyResult{}, err
			}
		}
		if err := deps.stop(ctx, current); err != nil {
			stopErr := &gateway.ReloadError{Phase: gateway.ReloadStop, Err: err}
			rollback, recoveryErr := restorePreviousGateway(ctx, current, true, stopErr, deps.profileApplyDeps)
			return ProfileApplyResult{Rollback: rollback}, configurationRollbackError("runtime settings", stopErr, nil, recoveryErr, rollback)
		}
	} else if err := mihomo.StopPreparedLocked(current); err != nil {
		return ProfileApplyResult{}, fmt.Errorf("release prepared engine before applying settings: %w", err)
	}

	gateway.ReportProgress(ctx, "saving_config")
	err = deps.write(path, payload, 0o640)
	var persisted config.Config
	if err == nil {
		persisted, err = verifyRuntimeSettingsFile(path, payload)
	}
	if active && err == nil {
		err = deps.start(ctx, persisted)
	}
	if err == nil {
		keepPolicy = true
		revision := sha256.Sum256(payload)
		return ProfileApplyResult{Revision: hex.EncodeToString(revision[:]), Reloaded: active}, nil
	}

	gateway.ReportProgress(ctx, "restoring_config")
	contents, readErr := os.ReadFile(path)
	var restoreErr error
	if readErr != nil || !bytes.Equal(contents, original) {
		restoreErr = deps.write(path, original, 0o640)
		if restoreErr == nil {
			_, restoreErr = verifyRuntimeSettingsFile(path, original)
		}
	}
	// A failed restoration can leave the new config referencing this file.
	keepPolicy = restoreErr != nil
	if !active {
		return ProfileApplyResult{}, errors.Join(err, restoreErr)
	}
	rollback, recoveryErr := restorePreviousGateway(ctx, current, restoreErr == nil, err, deps.profileApplyDeps)
	return ProfileApplyResult{Rollback: rollback}, configurationRollbackError("runtime settings", err, restoreErr, recoveryErr, rollback)
}

func verifyRuntimeSettingsFile(path string, expected []byte) (config.Config, error) {
	persisted, err := os.ReadFile(path)
	if err != nil {
		return config.Config{}, fmt.Errorf("reread runtime configuration: %w", err)
	}
	if !bytes.Equal(persisted, expected) {
		return config.Config{}, fmt.Errorf("runtime configuration changed during save")
	}
	return config.Load(path)
}
