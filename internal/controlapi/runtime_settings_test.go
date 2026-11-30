package controlapi

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"sync"
	"testing"
	"time"

	"open-mihomo-gateway/internal/config"
	"open-mihomo-gateway/internal/gateway"
	"open-mihomo-gateway/internal/runtime"
)

func TestRuntimeSettingsPreserveRunningIntentAndRollback(t *testing.T) {
	for _, failure := range []string{"none", "revision", "validate", "write", "verify", "start"} {
		t.Run(failure, func(t *testing.T) {
			path, original := writeProfileApplyTestConfig(t)
			current, err := config.LoadRecovery(path)
			if err != nil {
				t.Fatal(err)
			}
			revision := fileDigest(path)
			input := controlConfigFrom(current, revision)
			enabled := true
			input.Mihomo.SnifferEnabled = &enabled
			input.Gateway.LANIP = "203.0.113.8" // A runtime settings client cannot change deployment topology.
			if failure == "revision" {
				revision = "stale"
			}
			var steps []string
			deps := runtimeSettingsDeps{
				profileApplyDeps: profileApplyDeps{
					stateExists: func(config.Config) (bool, error) { return false, nil },
					start: func(ctx context.Context, cfg config.Config) error {
						if cfg.Mihomo.SnifferEnabled {
							steps = append(steps, "start candidate")
							if failure == "start" {
								return errors.New("candidate DNS failed")
							}
						} else {
							steps = append(steps, "start previous")
						}
						return nil
					},
					status: func(context.Context, config.Config) (gateway.Status, error) {
						return gateway.Status{Gateway: "running", RuntimeState: "active", Mihomo: "running",
							TUN: "disabled", DNS: "running", LocalDNS: "disabled", Forwarding: "enabled",
							Routing: "applied", NFTables: "not_required"}, nil
					},
				},
				validateCandidate: func(context.Context, config.Config) error {
					steps = append(steps, "validate")
					if failure == "validate" {
						return errors.New("invalid SmartDNS candidate")
					}
					return nil
				},
				stop: func(context.Context, config.Config) error {
					steps = append(steps, "stop")
					desired, exists, err := runtime.LoadGatewayDesiredState(runtime.GatewayDesiredStatePath(current.Runtime.Dir))
					if err != nil || !exists || !desired.Running {
						t.Fatalf("running intent lost at stop: state=%+v exists=%t err=%v", desired, exists, err)
					}
					return nil
				},
				write: func(path string, data []byte, mode os.FileMode) error {
					if bytes.Equal(data, original) {
						steps = append(steps, "restore")
						return writeAtomic(path, data, mode)
					}
					steps = append(steps, "persist")
					if failure == "write" {
						return errors.New("write failed")
					}
					if failure == "verify" {
						return writeAtomic(path, original, mode)
					}
					return writeAtomic(path, data, mode)
				},
			}
			result, err := applyRuntimeSettingsLocked(context.Background(), path, revision, current, input, true, deps)
			want := map[string][]string{
				"none":     {"validate", "stop", "persist", "start candidate"},
				"revision": nil,
				"validate": {"validate"},
				"write":    {"validate", "stop", "persist", "start previous"},
				"verify":   {"validate", "stop", "persist", "start previous"},
				"start":    {"validate", "stop", "persist", "start candidate", "restore", "start previous"},
			}[failure]
			if !slices.Equal(steps, want) {
				t.Fatalf("transaction steps = %v, want %v; result=%+v err=%v", steps, want, result, err)
			}
			if failure == "none" {
				saved, loadErr := config.Load(path)
				if err != nil || loadErr != nil || !result.Reloaded || result.Revision != fileDigest(path) ||
					!saved.Mihomo.SnifferEnabled || saved.Gateway.LANIP != current.Gateway.LANIP {
					t.Fatalf("saved runtime state = %+v, err=%v, readback err=%v", result, err, loadErr)
				}
				return
			}
			if err == nil {
				t.Fatal("expected apply to fail")
			}
			raw, readErr := os.ReadFile(path)
			if readErr != nil || !bytes.Equal(raw, original) {
				t.Fatalf("old configuration was not preserved: %v", readErr)
			}
			if failure == "write" || failure == "verify" || failure == "start" {
				if result.Rollback == nil || !result.Rollback.ConfigRestored || !result.Rollback.PreviousGatewayReady {
					t.Fatalf("rollback was not confirmed: %+v", result.Rollback)
				}
			}
		})
	}
}

type runtimeSettingsRunnerFixture struct {
	ActionRunner
	apply func(context.Context, string, string, ControlConfig) (ProfileApplyResult, error)
}

func (f runtimeSettingsRunnerFixture) ApplyRuntimeSettings(ctx context.Context, path, revision string, input ControlConfig) (ProfileApplyResult, error) {
	return f.apply(ctx, path, revision, input)
}

func TestApplyRuntimeSettingsOperationSurvivesRequestAndReplaysReceipt(t *testing.T) {
	server := newTestServer(t)
	allowCompletion := make(chan struct{})
	release := sync.OnceFunc(func() { close(allowCompletion) })
	defer release()
	var calls int
	server.runner = runtimeSettingsRunnerFixture{ActionRunner: server.runner, apply: func(ctx context.Context, _, _ string, _ ControlConfig) (ProfileApplyResult, error) {
		calls++
		<-allowCompletion
		return ProfileApplyResult{Revision: "applied-revision", Reloaded: true}, ctx.Err()
	}}
	handler := server.Handler()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	submit := func(ctx context.Context, revision string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequestWithContext(ctx, http.MethodPost, "http://127.0.0.1:61767/api/v1/config/runtime/apply", bytes.NewReader([]byte("{}")))
		req.Header.Set("Authorization", "Bearer "+server.token)
		req.Header.Set("If-Match", revision)
		req.Header.Set("Idempotency-Key", "settings-test")
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}
	if rec := submit(ctx, "stale"); rec.Code != http.StatusConflict {
		t.Fatalf("stale submit status %d", rec.Code)
	}
	if rec := submit(ctx, fileDigest(server.configPath)); rec.Code != http.StatusAccepted {
		t.Fatalf("submit status %d: %s", rec.Code, rec.Body.String())
	}
	cancel()
	if rec := submit(context.Background(), "stale"); rec.Code != http.StatusAccepted {
		t.Fatalf("repeat status %d: %s", rec.Code, rec.Body.String())
	}
	release()
	for deadline := time.Now().Add(2 * time.Second); time.Now().Before(deadline); {
		op, err := server.store.Operation("settings-test")
		if err == nil && op.State != "running" {
			if op.State != "succeeded" || op.ConfigRevision != "applied-revision" || !op.GatewayRestarted || calls != 1 {
				data, _ := json.Marshal(op)
				t.Fatalf("unexpected outcome: %s with %d calls", data, calls)
			}
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("operation did not finish")
}
