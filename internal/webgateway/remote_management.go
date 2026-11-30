package webgateway

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	remoteTokenFileName = "remote-management-token.json"
	remoteTokenPrefix   = "osr_"
	remoteAPIPrefix     = "/api/remote/v1"
	remoteSchemaVersion = 1
	remoteReadScope     = "read"
	remoteManageScope   = "manage"
)

type remoteTokenFile struct {
	SchemaVersion int       `json:"schema_version"`
	Hash          string    `json:"hash"`
	Scope         string    `json:"scope,omitempty"`
	TokenPrefix   string    `json:"token_prefix"`
	CreatedAt     time.Time `json:"created_at"`
}

type RemoteTokenStatus struct {
	SchemaVersion int        `json:"schema_version"`
	Enabled       bool       `json:"enabled"`
	Scope         string     `json:"scope,omitempty"`
	CanManage     bool       `json:"can_manage"`
	TokenPrefix   string     `json:"token_prefix,omitempty"`
	CreatedAt     *time.Time `json:"created_at,omitempty"`
	APIBase       string     `json:"api_base"`
	Capabilities  string     `json:"capabilities"`
}

type RemoteTokenStore struct {
	path string
	mu   sync.Mutex
}

func NewRemoteTokenStore(dir string) *RemoteTokenStore {
	return &RemoteTokenStore{path: filepath.Join(dir, remoteTokenFileName)}
}

func (s *RemoteTokenStore) Status() (RemoteTokenStatus, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.statusLocked()
}

func (s *RemoteTokenStore) Rotate() (string, RemoteTokenStatus, error) {
	return s.rotateScope(remoteManageScope)
}

func (s *RemoteTokenStore) rotateScope(scope string) (string, RemoteTokenStatus, error) {
	s.mu.Lock()
	defer s.mu.Unlock()

	token := remoteTokenPrefix + randomToken(32)
	digest := sha256.Sum256([]byte(token))
	created := time.Now().UTC()
	prefix := token
	if len(prefix) > 16 {
		prefix = prefix[:16]
	}
	record := remoteTokenFile{
		SchemaVersion: remoteSchemaVersion,
		Hash:          hex.EncodeToString(digest[:]),
		Scope:         scope,
		TokenPrefix:   prefix,
		CreatedAt:     created,
	}
	payload, err := json.MarshalIndent(record, "", "  ")
	if err != nil {
		return "", RemoteTokenStatus{}, err
	}
	if err := writeDurableAtomic(s.path, append(payload, '\n'), 0o600); err != nil {
		return "", RemoteTokenStatus{}, err
	}
	status := RemoteTokenStatus{
		SchemaVersion: remoteSchemaVersion,
		Enabled:       true,
		Scope:         scope,
		TokenPrefix:   prefix,
		CreatedAt:     &created,
		APIBase:       remoteAPIPrefix,
		Capabilities:  remoteAPIPrefix + "/capabilities",
	}
	return token, status, nil
}

func (s *RemoteTokenStore) Revoke() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := os.Remove(s.path); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}

func (s *RemoteTokenStore) Verify(value string) bool {
	return s.tokenScope(value) != ""
}

func (s *RemoteTokenStore) tokenScope(value string) string {
	value = strings.TrimSpace(value)
	if !strings.HasPrefix(value, remoteTokenPrefix) || len(value) < len(remoteTokenPrefix)+32 {
		return ""
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	record, err := s.loadLocked()
	if err != nil {
		return ""
	}
	want, err := hex.DecodeString(record.Hash)
	if err != nil || len(want) != sha256.Size {
		return ""
	}
	got := sha256.Sum256([]byte(value))
	if subtle.ConstantTimeCompare(got[:], want) != 1 {
		return ""
	}
	return record.Scope
}

func (s *RemoteTokenStore) statusLocked() (RemoteTokenStatus, error) {
	record, err := s.loadLocked()
	if errors.Is(err, os.ErrNotExist) {
		return RemoteTokenStatus{SchemaVersion: remoteSchemaVersion, APIBase: remoteAPIPrefix, Capabilities: remoteAPIPrefix + "/capabilities"}, nil
	}
	if err != nil {
		return RemoteTokenStatus{}, err
	}
	created := record.CreatedAt
	return RemoteTokenStatus{
		SchemaVersion: remoteSchemaVersion,
		Enabled:       true,
		Scope:         record.Scope,
		TokenPrefix:   record.TokenPrefix,
		CreatedAt:     &created,
		APIBase:       remoteAPIPrefix,
		Capabilities:  remoteAPIPrefix + "/capabilities",
	}, nil
}

func (s *RemoteTokenStore) loadLocked() (remoteTokenFile, error) {
	data, err := os.ReadFile(s.path)
	if err != nil {
		return remoteTokenFile{}, err
	}
	var record remoteTokenFile
	if err := json.Unmarshal(data, &record); err != nil {
		return remoteTokenFile{}, err
	}
	if record.SchemaVersion != remoteSchemaVersion || record.Hash == "" || record.TokenPrefix == "" || record.CreatedAt.IsZero() {
		return remoteTokenFile{}, errors.New("remote management token file is invalid or unsupported")
	}
	if record.Scope == "" {
		record.Scope = remoteManageScope // Existing automation tokens retain their scope.
	}
	if record.Scope != remoteReadScope && record.Scope != remoteManageScope {
		return remoteTokenFile{}, errors.New("remote management token scope is unsupported")
	}
	return record, nil
}

func bearerToken(r *http.Request) string {
	header := strings.TrimSpace(r.Header.Get("Authorization"))
	if len(header) < 8 || !strings.EqualFold(header[:7], "Bearer ") {
		return ""
	}
	return strings.TrimSpace(header[7:])
}

func (s *Server) canManageRemoteTokens() bool {
	return !s.disableAuthentication || s.allowOpenTokenAdmin
}

func (s *Server) requireAdminSession(w http.ResponseWriter, r *http.Request, mutation bool) bool {
	w.Header().Set("Cache-Control", "no-store")
	if mutation && !s.canManageRemoteTokens() {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": map[string]string{"code": "remote_token_admin_disabled", "message": "enable Web authentication or explicitly allow token administration for the trusted LAN"}})
		return false
	}
	if !s.authenticated(r) {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": map[string]string{"code": "authentication_required", "message": "sign in to OpenSurge"}})
		return false
	}
	if mutation && !sameOrigin(r) {
		writeJSON(w, http.StatusForbidden, map[string]any{"error": map[string]string{"code": "origin_rejected", "message": "mutation origin is not allowed"}})
		return false
	}
	return true
}

func (s *Server) handleRemoteTokenStatus(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdminSession(w, r, false) {
		return
	}
	status, err := s.remoteTokens.Status()
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": map[string]string{"code": "remote_token_state_failed", "message": err.Error()}})
		return
	}
	status.CanManage = s.canManageRemoteTokens()
	writeJSON(w, http.StatusOK, status)
}

func (s *Server) handleRemoteTokenRotate(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdminSession(w, r, true) {
		return
	}
	var input struct {
		Scope string `json:"scope"`
	}
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1024))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&input); err != nil && !errors.Is(err, io.EOF) {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid remote token request"})
		return
	}
	if input.Scope == "" {
		current, err := s.remoteTokens.Status()
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "remote token status is unavailable"})
			return
		}
		input.Scope = current.Scope
		if input.Scope == "" {
			input.Scope = remoteManageScope // Compatibility with older management clients.
		}
	}
	if input.Scope != remoteReadScope && input.Scope != remoteManageScope {
		writeJSON(w, http.StatusBadRequest, map[string]string{"error": "remote token scope must be read or manage"})
		return
	}
	token, status, err := s.remoteTokens.rotateScope(input.Scope)
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": map[string]string{"code": "remote_token_rotate_failed", "message": err.Error()}})
		return
	}
	status.CanManage = true
	writeJSON(w, http.StatusCreated, struct {
		RemoteTokenStatus
		Token string `json:"token"`
	}{status, token})
}

func (s *Server) handleRemoteTokenRevoke(w http.ResponseWriter, r *http.Request) {
	if !s.requireAdminSession(w, r, true) {
		return
	}
	if err := s.remoteTokens.Revoke(); err != nil {
		writeJSON(w, http.StatusInternalServerError, map[string]any{"error": map[string]string{"code": "remote_token_revoke_failed", "message": err.Error()}})
		return
	}
	writeJSON(w, http.StatusOK, RemoteTokenStatus{SchemaVersion: remoteSchemaVersion, CanManage: true, APIBase: remoteAPIPrefix, Capabilities: remoteAPIPrefix + "/capabilities"})
}

type remoteEndpoint struct {
	Method      string `json:"method"`
	Path        string `json:"path"`
	Summary     string `json:"summary"`
	Notes       string `json:"notes,omitempty"`
	Diagnostics bool   `json:"-"`
}

var remoteEndpointRegistry = []remoteEndpoint{
	{Method: "GET", Path: "/overview", Diagnostics: true, Summary: "Read gateway, policy, provider, device and recovery overview."},
	{Method: "GET", Path: "/config", Summary: "Read runtime configuration and current revision."},
	{Method: "PUT", Path: "/config", Summary: "Validate and persist runtime configuration.", Notes: "Requires If-Match with the current config revision."},
	{Method: "GET|POST", Path: "/gateway/plan", Summary: "Inspect the gateway start plan and blockers."},
	{Method: "POST", Path: "/gateway/start", Summary: "Start the gateway."},
	{Method: "POST", Path: "/gateway/stop", Summary: "Stop the gateway or clean interrupted runtime state."},
	{Method: "POST", Path: "/gateway/reload", Summary: "Reload the active gateway configuration."},
	{Method: "POST", Path: "/gateway/restart-mihomo", Summary: "Restart only the mihomo data plane."},
	{Method: "GET|POST", Path: "/sources", Summary: "List or import a URL/file configuration source."},
	{Method: "POST", Path: "/sources/{id}/refresh", Summary: "Refresh a source from its origin."},
	{Method: "GET", Path: "/sources/{id}/preview", Summary: "Preview a source and effective inventory."},
	{Method: "POST", Path: "/sources/{id}/apply", Summary: "Apply a source version.", Notes: "Use If-Match when the resource supplies a revision."},
	{Method: "POST", Path: "/sources/{id}/export", Summary: "Export the stored source snapshot."},
	{Method: "GET|PUT", Path: "/profile-overlay", Summary: "Read or update the profile overlay."},
	{Method: "GET", Path: "/devices", Diagnostics: true, Summary: "List observed and registered LAN devices."},
	{Method: "GET", Path: "/device-traffic", Diagnostics: true, Summary: "Read per-device traffic."},
	{Method: "GET|PUT", Path: "/device-policy", Summary: "Read or persist device policy configuration."},
	{Method: "POST", Path: "/devices/{device}/selectors/{slot}", Summary: "Change a device policy selector."},
	{Method: "POST", Path: "/devices/{device}/connections/refresh", Summary: "Close/refresh active connections for one device."},
	{Method: "GET", Path: "/policies", Diagnostics: true, Summary: "List proxy policy groups and selections."},
	{Method: "POST", Path: "/policies/{group}/selection", Summary: "Change a proxy group selection."},
	{Method: "POST", Path: "/policy-workspace", Summary: "Read/select/test policies through the workspace API."},
	{Method: "GET|POST", Path: "/local-routing", Diagnostics: true, Summary: "Read or change gateway-local rule/global/direct routing."},
	{Method: "POST", Path: "/local-routing/connections/refresh", Summary: "Refresh local gateway connections after route changes."},
	{Method: "GET", Path: "/proxy-health", Diagnostics: true, Summary: "Read proxy health status."},
	{Method: "POST", Path: "/proxy-health/tests", Summary: "Run proxy latency/health tests."},
	{Method: "GET", Path: "/connectivity", Diagnostics: true, Summary: "Read connectivity status."},
	{Method: "POST", Path: "/connectivity/tests", Summary: "Run connectivity tests."},
	{Method: "GET", Path: "/providers", Diagnostics: true, Summary: "List proxy and rule providers."},
	{Method: "POST", Path: "/providers/{name}/refresh", Summary: "Refresh a provider."},
	{Method: "GET", Path: "/network/interfaces", Diagnostics: true, Summary: "Read container-visible network interfaces."},
	{Method: "GET", Path: "/network/defaults", Diagnostics: true, Summary: "Read detected network defaults."},
	{Method: "GET", Path: "/network/discovery", Diagnostics: true, Summary: "Read network discovery data."},
	{Method: "POST", Path: "/network/dhcp-probe", Summary: "Probe DHCP state without mutating NAS host networking."},
	{Method: "GET|PUT", Path: "/tailscale", Summary: "Read or update Tailscale/Headscale integration."},
	{Method: "GET", Path: "/tailscale/discovery", Summary: "Discover Tailscale nodes and routes."},
	{Method: "POST", Path: "/tailscale/forget-identity", Summary: "Forget persisted Tailscale identity."},
	{Method: "GET|POST", Path: "/doctor", Diagnostics: true, Summary: "Read or run the NAS environment Doctor."},
	{Method: "GET", Path: "/diagnostics", Diagnostics: true, Summary: "Read detailed diagnostics and process logs."},
	{Method: "GET", Path: "/operations", Diagnostics: true, Summary: "List recent operations."},
	{Method: "GET", Path: "/operations/{id}", Diagnostics: true, Summary: "Read one asynchronous operation."},
	{Method: "GET", Path: "/events", Diagnostics: true, Summary: "Stream/read operation events when supported by the existing control API."},
	{Method: "POST", Path: "/config/runtime/apply", Summary: "Apply NAS runtime settings as a tracked operation.", Notes: "Requires If-Match with the current revision."},
	{Method: "GET|PUT", Path: "/config/file", Summary: "Read or update the managed configuration file."},
	{Method: "POST", Path: "/gateway/recover-gateway", Summary: "Recover the gateway according to persisted intent."},
	{Method: "GET", Path: "/network/dns-runtime", Diagnostics: true, Summary: "Read applied DNS listeners and upstreams."},
	{Method: "GET", Path: "/sources/{id}/snapshot-location", Summary: "Read the saved source location."},
	{Method: "PUT", Path: "/sources/{id}/refresh-settings", Summary: "Change subscription refresh settings."},
	{Method: "DELETE", Path: "/sources/{id}", Summary: "Delete an unused source."},
	{Method: "POST", Path: "/policies/{group}/connections/refresh", Summary: "Refresh connections for the selected policy group."},
	{Method: "GET|PUT|POST", Path: "/host-hosts-sync", Summary: "Read or manage host Hosts synchronization."},
	{Method: "GET", Path: "/traffic-connections", Diagnostics: true, Summary: "Read active connection summaries."},
	{Method: "GET|POST", Path: "/traffic-report", Diagnostics: true, Summary: "Read or begin timed traffic collection."},
	{Method: "POST", Path: "/traffic-report/stop", Summary: "Finish the current traffic collection."},
	{Method: "GET", Path: "/traffic-report.csv", Diagnostics: true, Summary: "Download a finished traffic report."},
	{Method: "GET|PUT", Path: "/qnap-host-routing", Summary: "Read or update QNAP host routing."},
	{Method: "GET|PUT", Path: "/cloudflare-opt", Summary: "Read or manage Cloudflare optimizer settings."},
	{Method: "POST", Path: "/cloudflare-opt/scan", Summary: "Run Cloudflare IP optimization."},
	{Method: "POST", Path: "/cloudflare-opt/check", Summary: "Check Cloudflare IP health."},
}

func (s *Server) remoteEndpoints(scope string) []remoteEndpoint {
	var endpoints []remoteEndpoint
	for _, endpoint := range remoteEndpointRegistry {
		if remotePathBlocked("/api/v1"+endpoint.Path) || s.platformPathBlocked("/api/v1"+endpoint.Path) {
			continue
		}
		if scope == remoteReadScope {
			if !endpoint.Diagnostics {
				continue
			}
			endpoint.Method = http.MethodGet
		}
		endpoints = append(endpoints, endpoint)
	}
	return endpoints
}

func matchesRemotePath(template, actual string) bool {
	if template == actual {
		return true
	}
	if !strings.Contains(template, "{") {
		return false
	}
	pattern, segments := strings.Split(template, "/"), strings.Split(actual, "/")
	if len(pattern) != len(segments) {
		return false
	}
	for i, segment := range pattern {
		if strings.HasPrefix(segment, "{") {
			if segments[i] == "" {
				return false
			}
		} else if segments[i] != segment {
			return false
		}
	}
	return true
}

func (s *Server) remoteRouteAllowed(scope, method, requestPath string) bool {
	if path.Clean(requestPath) != requestPath {
		return false
	}
	for _, endpoint := range s.remoteEndpoints(scope) {
		if slices.Contains(strings.Split(endpoint.Method, "|"), method) && matchesRemotePath(endpoint.Path, requestPath) {
			return true
		}
	}
	return false
}

func (s *Server) remoteCapabilities(scope string) map[string]any {
	return map[string]any{
		"schema_version": remoteSchemaVersion,
		"product":        s.nasPlatform.productName(),
		"host_takeover":  s.nasPlatform == "qnap",
		"api_base":       remoteAPIPrefix,
		"authentication": map[string]string{
			"type":   "bearer",
			"header": "Authorization: Bearer <remote-management-token>",
		},
		"notes": []string{
			"Remote management exposes the existing NAS Web management surface through a dedicated prefix.",
			"Browser session cookies are not accepted on the remote prefix; a remote management token is required.",
			"Configuration writes use optimistic concurrency: GET the current resource first and send its ETag/revision with If-Match when required.",
			"Gateway lifecycle operations can be asynchronous; follow the returned operation id through /operations/{id}.",
			"NAS-blocked desktop/macOS operations remain unavailable remotely.",
		},
		"scope":     scope,
		"endpoints": s.remoteEndpoints(scope),
	}
}

func remotePathBlocked(path string) bool {
	if qnapPathBlocked(path) {
		return true
	}
	// The bootstrap exchange belongs to the loopback/native launcher trust
	// boundary. A remote management token never needs to mint a browser session.
	return path == "/api/v1/session/bootstrap"
}

func (s *Server) handleRemoteManagement(w http.ResponseWriter, r *http.Request) {
	scope := s.remoteTokens.tokenScope(bearerToken(r))
	if scope == "" {
		writeJSON(w, http.StatusUnauthorized, map[string]any{"error": map[string]string{"code": "remote_token_required", "message": "a valid remote management bearer token is required"}})
		return
	}

	if r.URL.Path == remoteAPIPrefix || r.URL.Path == remoteAPIPrefix+"/" || r.URL.Path == remoteAPIPrefix+"/capabilities" {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		writeJSON(w, http.StatusOK, s.remoteCapabilities(scope))
		return
	}

	suffix := strings.TrimPrefix(r.URL.Path, remoteAPIPrefix)
	if suffix == r.URL.Path || !strings.HasPrefix(suffix, "/") {
		http.NotFound(w, r)
		return
	}
	targetPath := "/api/v1" + suffix
	if !s.remoteRouteAllowed(scope, r.Method, suffix) {
		http.NotFound(w, r)
		return
	}

	// The external token is consumed at the Web boundary. The reverse proxy
	// replaces Authorization with the loopback-only control token before the
	// request reaches the privileged control process.
	r.URL.Path = targetPath
	r.URL.RawPath = ""
	r.Header.Set("X-OpenSurge-Remote-Management", "token")
	s.proxy.ServeHTTP(w, r)
}
