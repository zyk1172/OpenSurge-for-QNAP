package controlapi

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"open-mihomo-gateway/internal/config"
	"open-mihomo-gateway/internal/device"
	"open-mihomo-gateway/internal/mihomo"
	"open-mihomo-gateway/internal/runtime"
)

const (
	trafficReportInterval   = 2 * time.Second
	trafficReportCheckpoint = time.Minute
	trafficReportDiskSave   = 5 * time.Minute
	trafficReportRowLimit   = 20000
	trafficReportFlowLimit  = 10000
	trafficReportPreview    = 50
)

type trafficReportStatus struct {
	State         string    `json:"state"`
	StartedAt     time.Time `json:"started_at"`
	ScheduledEnd  time.Time `json:"scheduled_end"`
	ObservedUntil time.Time `json:"observed_until"`
	Samples       int       `json:"samples"`
	MissedSamples int       `json:"missed_samples"`
	LastError     string    `json:"last_error,omitempty"`
	SaveError     string    `json:"save_error,omitempty"`
	Truncated     bool      `json:"truncated"`
	RowCount      int       `json:"row_count"`
}

func (status trafficReportStatus) completedState() string {
	if status.Samples == 0 {
		return "no_data"
	}
	if status.MissedSamples > 0 || status.Truncated {
		return "partial"
	}
	return "complete"
}

type trafficReportKey struct {
	Source   string `json:"source_ip"`
	DeviceID string `json:"device_id,omitempty"`
	Target   string `json:"target"`
	Kind     string `json:"target_kind"`
	Network  string `json:"network"`
	Port     string `json:"destination_port"`
	Rule     string `json:"rule"`
	Payload  string `json:"rule_payload"`
	Chain    string `json:"chains"`
}

type trafficReportRow struct {
	trafficReportKey
	Device      string    `json:"device,omitempty"`
	Sniffed     bool      `json:"sniffed"`
	FirstSeen   time.Time `json:"first_seen"`
	LastSeen    time.Time `json:"last_seen"`
	Connections int       `json:"connections"`
	Upload      int64     `json:"upload_bytes"`
	Download    int64     `json:"download_bytes"`
}

type trafficReport struct {
	trafficReportStatus
	Rows []trafficReportRow `json:"rows"`
}

type trafficReportFlow struct {
	trafficReportRow
	baseUpload, baseDownload int64
}

type trafficReportCollector struct {
	status trafficReportStatus
	active map[[2]string]trafficReportFlow
	rows   map[trafficReportKey]trafficReportRow
}

var errTrafficReportStopped = errors.New("traffic report stopped by user")

type trafficReportSession struct {
	done   chan struct{}
	ctx    context.Context
	cancel context.CancelCauseFunc
}

type trafficReports struct {
	mu       sync.Mutex
	loadOnce sync.Once
	path     string
	current  *trafficReportSession
	closed   bool
	latest   *trafficReport
	err      error
}

func newTrafficReports(dir string) *trafficReports {
	return &trafficReports{path: filepath.Join(dir, "traffic-report.json")}
}

func (r *trafficReports) load() {
	r.loadOnce.Do(func() {
		var saved trafficReport
		if err := readJSON(r.path, &saved); err == nil {
			if saved.State == "running" {
				saved.State = "interrupted"
			} else if saved.State == "complete" {
				saved.State = saved.completedState()
			}
			r.latest = &saved
		} else if !errors.Is(err, os.ErrNotExist) {
			r.err = err
		}
	})
}

func (r *trafficReports) snapshot() (*trafficReport, error) {
	r.load()
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.latest, r.err
}

// Keep disk I/O outside the status lock so a busy data volume never blocks reads.
func (r *trafficReports) publish(report trafficReport, persist bool) {
	if persist {
		data, err := json.Marshal(report)
		if err == nil {
			err = writeAtomic(r.path, data, 0o600)
		}
		report.SaveError = errorString(err)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if !persist && r.latest != nil {
		report.SaveError = r.latest.SaveError
	}
	r.latest, r.err = &report, nil
}

func (r *trafficReports) close() {
	r.mu.Lock()
	r.closed = true
	session := r.current
	r.mu.Unlock()
	if session != nil {
		session.cancel(context.Canceled)
		<-session.done
	}
}

func (s *Server) handleTrafficReport(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	reports := s.trafficReports
	reports.load()
	if r.Method == http.MethodPost {
		var request struct {
			Minutes int `json:"minutes"`
		}
		if err := decodeJSON(r, &request, 1024); err != nil || (request.Minutes != 30 && request.Minutes != 240 && request.Minutes != 1440) {
			writeError(w, http.StatusBadRequest, "invalid_duration", "duration must be 30, 240 or 1440 minutes")
			return
		}
		if _, err := config.LoadRuntime(s.configPath); err != nil {
			writeError(w, http.StatusBadRequest, "config_invalid", err.Error())
			return
		}
		reports.mu.Lock()
		if reports.closed {
			reports.mu.Unlock()
			writeError(w, http.StatusServiceUnavailable, "report_unavailable", "the control service is stopping")
			return
		}
		if reports.current != nil {
			reports.mu.Unlock()
			writeError(w, http.StatusConflict, "report_running", "a traffic report is already running")
			return
		}
		now := time.Now().UTC()
		status := trafficReportStatus{
			State: "running", StartedAt: now, ObservedUntil: now,
			ScheduledEnd: now.Add(time.Duration(request.Minutes) * time.Minute),
		}
		deadline, release := context.WithDeadline(context.Background(), status.ScheduledEnd)
		ctx, cancel := context.WithCancelCause(deadline)
		session := &trafficReportSession{done: make(chan struct{}), ctx: ctx, cancel: cancel}
		reports.current = session
		reports.latest, reports.err = &trafficReport{trafficReportStatus: status, Rows: []trafficReportRow{}}, nil
		reports.mu.Unlock()
		go func() {
			defer release()
			s.collectTrafficReport(session, status)
		}()
		writeJSON(w, http.StatusAccepted, status)
		return
	}
	report, err := reports.snapshot()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "report_unavailable", err.Error())
		return
	}
	if report == nil {
		writeJSON(w, http.StatusOK, nil)
		return
	}
	preview := *report
	preview.Rows = preview.Rows[:min(len(preview.Rows), trafficReportPreview)]
	writeJSON(w, http.StatusOK, preview)
}

func (s *Server) handleTrafficReportStop(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	reports := s.trafficReports
	reports.load()
	reports.mu.Lock()
	session := reports.current
	if reports.latest == nil || !trafficReportMatches(r, reports.latest) {
		reports.mu.Unlock()
		writeError(w, http.StatusConflict, "report_changed", "this traffic report is no longer current")
		return
	}
	reports.mu.Unlock()
	if session != nil {
		session.cancel(errTrafficReportStopped)
	}
	w.WriteHeader(http.StatusAccepted)
}

func (s *Server) collectTrafficReport(session *trafficReportSession, status trafficReportStatus) {
	defer close(session.done)
	defer session.cancel(nil)
	reports := s.trafficReports
	collector := trafficReportCollector{
		status: status,
		active: make(map[[2]string]trafficReportFlow),
		rows:   make(map[trafficReportKey]trafficReportRow),
	}
	reports.publish(collector.report(), true)
	lastSave := time.Now()
	ticker := time.NewTicker(trafficReportInterval)
	defer ticker.Stop()
	checkpoint := time.NewTicker(trafficReportCheckpoint)
	defer checkpoint.Stop()
	var cfg config.Config
	var names map[string]DeviceTraffic
	sample := func() {
		snapshot, err := s.sampleTrafficConnections(session.ctx, status.StartedAt)
		if session.ctx.Err() != nil {
			return
		}
		if err != nil {
			collector.status.MissedSamples++
			collector.status.LastError = err.Error()
			if collector.status.Samples == 0 && collector.status.MissedSamples == 1 {
				reports.publish(collector.report(), false)
			}
			return
		}
		if names == nil {
			cfg = snapshot.config
			names = trafficReportDevices(cfg)
		}
		collector.observe(snapshot.connections.Connections, names, cfg.Gateway.LANIP, snapshot.at)
		if collector.status.Samples == 1 {
			reports.publish(collector.report(), false)
		}
	}
	sample()
	for session.ctx.Err() == nil {
		select {
		case <-session.ctx.Done():
		case <-ticker.C:
			sample()
		case <-checkpoint.C:
			names = nil // Refresh leases and applied names on the next sample.
			save := time.Since(lastSave) >= trafficReportDiskSave
			reports.publish(collector.report(), save)
			if save {
				lastSave = time.Now()
			}
		}
	}
	switch context.Cause(session.ctx) {
	case context.DeadlineExceeded:
		collector.status.State = "complete"
	case errTrafficReportStopped:
		collector.status.State = "stopped"
	default:
		collector.status.State = "interrupted"
	}
	reports.publish(collector.report(), true)
	reports.mu.Lock()
	reports.current = nil
	reports.mu.Unlock()
}

func trafficReportDevices(cfg config.Config) map[string]DeviceTraffic {
	paths := runtime.NewPaths(cfg)
	leases, _ := device.LoadLeases(paths.LeaseFile)
	applied := loadAppliedDevicePolicy(paths)
	response := aggregateDeviceTrafficWithPolicy(leases, applied, mihomo.ConnectionsSnapshot{}, cfg.Gateway.LANIP, cfg.Gateway.LANPrefixLen, true)
	byIP := make(map[string]DeviceTraffic, len(response.Devices))
	for _, row := range response.Devices {
		byIP[row.IP] = row
	}
	return byIP
}

// Under pressure keep every still-active tracked flow so its counters are
// continuous. Admit new flows by ID/start independent of Mihomo's list order.
// The snapshot can be shared with live readers; only sort private indices.
func (c *trafficReportCollector) limitedConnections(connections []mihomo.Connection) []mihomo.Connection {
	if len(connections) <= trafficReportFlowLimit {
		return connections
	}
	selected := make([]mihomo.Connection, 0, trafficReportFlowLimit)
	seen := make(map[[2]string]bool, trafficReportFlowLimit)
	var candidates []int
	for i, connection := range connections {
		id := [2]string{connection.ID, connection.Start}
		if connection.ID == "" {
			c.status.Truncated = true
			continue
		}
		if _, tracked := c.active[id]; !tracked {
			candidates = append(candidates, i)
		} else if !seen[id] {
			selected = append(selected, connection)
			seen[id] = true
		}
	}
	if len(selected) < trafficReportFlowLimit {
		slices.SortFunc(candidates, func(a, b int) int {
			if byID := strings.Compare(connections[a].ID, connections[b].ID); byID != 0 {
				return byID
			}
			return strings.Compare(connections[a].Start, connections[b].Start)
		})
	}
	for _, i := range candidates {
		connection := connections[i]
		id := [2]string{connection.ID, connection.Start}
		if seen[id] {
			continue
		}
		if len(selected) == trafficReportFlowLimit {
			c.status.Truncated = true
			break
		}
		selected = append(selected, connection)
		seen[id] = true
	}
	return selected
}

func (c *trafficReportCollector) observe(connections []mihomo.Connection, devices map[string]DeviceTraffic, gatewayIP string, at time.Time) {
	c.status.Samples++
	c.status.LastError = ""
	c.status.ObservedUntil = at
	next := make(map[[2]string]trafficReportFlow, min(len(connections), trafficReportFlowLimit))
	for _, connection := range c.limitedConnections(connections) {
		id := [2]string{connection.ID, connection.Start}
		if connection.ID == "" {
			c.status.Truncated = true
			continue
		}
		if _, duplicate := next[id]; duplicate {
			continue
		}
		upload, download := nonnegativeBytes(connection.Upload), nonnegativeBytes(connection.Download)
		flow, known := c.active[id]
		if !known {
			start, err := time.Parse(time.RFC3339Nano, connection.Start)
			flow.FirstSeen = at
			flow.LastSeen = at
			if err == nil && !start.Before(c.status.StartedAt) && !start.After(at) {
				flow.FirstSeen = start
			} else {
				flow.baseUpload, flow.baseDownload = upload, download
			}
		}
		row := reportRowForConnection(connection, devices, gatewayIP)
		if !known || row.Kind == "domain" {
			flow.Target, flow.Kind, flow.Sniffed = row.Target, row.Kind, row.Sniffed
		}
		flow.Source, flow.Network, flow.Port = row.Source, row.Network, row.Port
		flow.Rule, flow.Payload, flow.Chain = row.Rule, row.Payload, row.Chain
		if !known || (flow.DeviceID == "" && flow.Device == "") {
			flow.Device, flow.DeviceID = row.Device, row.DeviceID
		}
		observedUpload := counterDelta(upload, flow.baseUpload)
		observedDownload := counterDelta(download, flow.baseDownload)
		if observedUpload > flow.Upload || observedDownload > flow.Download {
			flow.LastSeen = at
		}
		flow.Upload = max(flow.Upload, observedUpload)
		flow.Download = max(flow.Download, observedDownload)
		flow.Connections = 1
		next[id] = flow
	}
	for id, flow := range c.active {
		if _, stillActive := next[id]; !stillActive {
			c.status.Truncated = !mergeTrafficReportRow(c.rows, flow.trafficReportRow) || c.status.Truncated
		}
	}
	c.active = next
}

func reportRowForConnection(connection mihomo.Connection, devices map[string]DeviceTraffic, gatewayIP string) trafficReportRow {
	meta := connection.Metadata
	source := normalizeTrafficIP(metadataString(meta, "sourceIP"))
	host := metadataString(meta, "host")
	sniffed := metadataString(meta, "sniffHost")
	fromSniffer := sniffed != "" && !strings.EqualFold(sniffed, host)
	if fromSniffer {
		host = sniffed
	}
	kind := "domain"
	if host == "" || normalizeTrafficIP(host) != "" {
		kind = "ip"
		if host == "" {
			host = normalizeTrafficIP(metadataString(meta, "destinationIP"))
		}
	}
	if host == "" {
		kind = "unknown"
	}
	identity := devices[source]
	row := trafficReportRow{
		trafficReportKey: trafficReportKey{
			Source: source, DeviceID: identity.MAC, Target: strings.ToLower(strings.TrimSuffix(host, ".")), Kind: kind,
			Network: metadataString(meta, "network"), Port: metadataString(meta, "destinationPort"),
			Rule: connection.Rule, Payload: connection.RulePayload, Chain: strings.Join(connection.Chains, " → "),
		},
		Device: identity.Name, Sniffed: fromSniffer && kind == "domain",
	}
	if row.Device == "" {
		row.Device = identity.Hostname
	}
	if isGatewayLocalConnection(connection, gatewayIP, nil) {
		row.Device, row.DeviceID = "OpenSurge", "gateway"
	}
	return row
}

func mergeTrafficReportRow(rows map[trafficReportKey]trafficReportRow, row trafficReportRow) bool {
	key := row.trafficReportKey
	if previous, exists := rows[key]; exists {
		if row.FirstSeen.Before(previous.FirstSeen) {
			previous.FirstSeen = row.FirstSeen
		}
		if row.LastSeen.After(previous.LastSeen) {
			previous.LastSeen = row.LastSeen
			if row.Device != "" {
				previous.Device = row.Device
			}
		}
		previous.Sniffed = previous.Sniffed || row.Sniffed
		previous.Connections += row.Connections
		previous.Upload += row.Upload
		previous.Download += row.Download
		rows[key] = previous
		return true
	}
	if len(rows) >= trafficReportRowLimit {
		return false
	}
	rows[key] = row
	return true
}

func (c *trafficReportCollector) report() trafficReport {
	status := c.status
	rows := make(map[trafficReportKey]trafficReportRow, len(c.rows))
	for key, row := range c.rows {
		rows[key] = row
	}
	for _, flow := range c.active {
		status.Truncated = !mergeTrafficReportRow(rows, flow.trafficReportRow) || status.Truncated
	}
	report := trafficReport{trafficReportStatus: status, Rows: make([]trafficReportRow, 0, len(rows))}
	for _, row := range rows {
		report.Rows = append(report.Rows, row)
	}
	slices.SortFunc(report.Rows, func(a, b trafficReportRow) int {
		if order := b.LastSeen.Compare(a.LastSeen); order != 0 {
			return order
		}
		return strings.Compare(a.Target, b.Target)
	})
	report.RowCount = len(report.Rows)
	if report.State == "complete" {
		report.State = report.completedState()
	}
	return report
}

func (s *Server) handleTrafficReportCSV(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	report, err := s.trafficReports.snapshot()
	if err != nil {
		writeError(w, http.StatusInternalServerError, "report_unavailable", err.Error())
		return
	}
	if report == nil || report.State == "running" {
		writeError(w, http.StatusConflict, "report_not_ready", "finish collection before exporting")
		return
	}
	if r.URL.Query().Has("started_at") && !trafficReportMatches(r, report) {
		writeError(w, http.StatusConflict, "report_changed", "this traffic report is no longer current")
		return
	}
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="opensurge-traffic-`+report.StartedAt.UTC().Format("20060102T150405Z")+`.csv"`)
	_, _ = w.Write([]byte("\xef\xbb\xbf"))
	writer := csv.NewWriter(w)
	_ = writer.Write([]string{
		"window_start_utc", "window_observed_until_utc", "capture_state", "samples", "missed_samples", "truncated",
		"first_seen_utc", "last_seen_utc", "device", "device_id", "source_ip", "target", "target_kind", "sniffed_domain",
		"network", "destination_port", "rule_type", "rule_payload", "actual_chain", "observed_connections", "upload_bytes", "download_bytes",
	})
	for _, row := range report.Rows {
		_ = writer.Write([]string{
			report.StartedAt.Format(time.RFC3339), report.ObservedUntil.Format(time.RFC3339), report.State,
			strconv.Itoa(report.Samples), strconv.Itoa(report.MissedSamples), strconv.FormatBool(report.Truncated),
			row.FirstSeen.UTC().Format(time.RFC3339Nano), row.LastSeen.UTC().Format(time.RFC3339Nano),
			trafficCSVText(row.Device), trafficCSVText(row.DeviceID), trafficCSVText(row.Source),
			trafficCSVText(row.Target), row.Kind, strconv.FormatBool(row.Sniffed), trafficCSVText(row.Network), trafficCSVText(row.Port),
			trafficCSVText(row.Rule), trafficCSVText(row.Payload), trafficCSVText(row.Chain),
			strconv.Itoa(row.Connections), strconv.FormatInt(row.Upload, 10), strconv.FormatInt(row.Download, 10),
		})
	}
	writer.Flush()
}

func trafficReportMatches(r *http.Request, report *trafficReport) bool {
	started, err := time.Parse(time.RFC3339Nano, r.URL.Query().Get("started_at"))
	return err == nil && started.Equal(report.StartedAt)
}

func trafficCSVText(value string) string {
	trimmed := strings.TrimSpace(value)
	if strings.HasPrefix(value, "\t") || strings.HasPrefix(value, "\r") || strings.HasPrefix(value, "\n") ||
		(trimmed != "" && strings.ContainsRune("=+-@", rune(trimmed[0]))) {
		return "'" + value
	}
	return value
}
