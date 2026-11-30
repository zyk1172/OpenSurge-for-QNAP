package controlapi

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"open-mihomo-gateway/internal/config"
	"open-mihomo-gateway/internal/mihomo"
)

func TestTrafficReportDeduplicatesSamplesAndKeepsDifferentRoutes(t *testing.T) {
	start := time.Now().UTC()
	capture := trafficReportCollector{
		status: trafficReportStatus{StartedAt: start},
		active: map[[2]string]trafficReportFlow{},
		rows:   map[trafficReportKey]trafficReportRow{},
	}
	devices := map[string]DeviceTraffic{"192.168.50.7": {MAC: "aa:bb:cc:dd:ee:ff", Name: "Tablet"}}
	preexisting := mihomo.Connection{
		ID: "a", Start: start.Add(-time.Minute).Format(time.RFC3339Nano), Upload: 100, Download: 200,
		Rule: "DomainSuffix", RulePayload: "example.com", Chains: []string{"DIRECT"},
		Metadata: map[string]any{"sourceIP": "192.168.50.7", "destinationIP": "203.0.113.3", "destinationPort": "443", "network": "tcp"},
	}
	capture.observe([]mihomo.Connection{preexisting}, devices, "192.168.50.1", start)
	preexisting.Upload, preexisting.Download = 110, 230
	preexisting.Metadata["sniffHost"] = "Example.com."
	newConn := preexisting
	newConn.ID, newConn.Start = "b", start.Add(time.Second).Format(time.RFC3339Nano)
	newConn.Upload, newConn.Download = 7, 13
	otherRoute := newConn
	otherRoute.ID, otherRoute.Rule, otherRoute.RulePayload, otherRoute.Chains = "c", "Match", "", []string{"Proxy"}
	for _, offset := range []time.Duration{2, 4} {
		capture.observe([]mihomo.Connection{newConn, preexisting, otherRoute, newConn}, devices, "192.168.50.1", start.Add(offset*time.Second))
	}
	capture.observe(nil, devices, "192.168.50.1", start.Add(6*time.Second))
	report := capture.report()
	if len(report.Rows) != 2 {
		t.Fatalf("report rows: %+v", report.Rows)
	}
	for _, row := range report.Rows {
		if row.Target != "example.com" || row.Device != "Tablet" || !row.Sniffed {
			t.Fatalf("incorrect reporting target: %+v", row)
		}
		if row.Rule == "DomainSuffix" && (row.Connections != 2 || row.Upload != 17 || row.Download != 43 || !row.FirstSeen.Equal(start)) {
			t.Fatalf("repeated samples or lifetime counters were counted: %+v", row)
		}
		if row.Rule == "Match" && (row.Connections != 1 || row.Chain != "Proxy") {
			t.Fatalf("fallback route lost: %+v", row)
		}
	}
}

func TestTrafficReportAuthenticatedStartStopAndSave(t *testing.T) {
	server := newTestServer(t)
	server.fetchConnections = func(context.Context, config.Config) (mihomo.ConnectionsSnapshot, error) {
		return mihomo.ConnectionsSnapshot{Connections: []mihomo.Connection{{
			ID: "test", Start: time.Now().UTC().Format(time.RFC3339Nano), Upload: 8192, Rule: "Match", Chains: []string{"DIRECT"},
			Metadata: map[string]any{"sourceIP": "192.168.50.20", "host": "=example.com"},
		}}}, nil
	}
	t.Cleanup(server.trafficReports.close)
	handler := server.Handler()
	request := func(method, path, body string, authenticated bool) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, "http://127.0.0.1"+path, strings.NewReader(body))
		if authenticated {
			req.Header.Set("Authorization", "Bearer "+server.token)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		return w
	}
	const path = "/api/v1/traffic-report"
	if w := request(http.MethodGet, path, "", false); w.Code != http.StatusUnauthorized {
		t.Fatalf("unauthorized report status: %d", w.Code)
	}
	if w := request(http.MethodPost, path, `{"minutes":31}`, true); w.Code != http.StatusBadRequest {
		t.Fatalf("invalid duration status: %d", w.Code)
	}
	start := request(http.MethodPost, path, `{"minutes":240}`, true)
	var status trafficReportStatus
	if err := json.Unmarshal(start.Body.Bytes(), &status); start.Code != http.StatusAccepted || err != nil || status.ScheduledEnd.Sub(status.StartedAt) != 4*time.Hour {
		t.Fatalf("start response: %d %s (%v)", start.Code, start.Body, err)
	}
	if w := request(http.MethodPost, path, `{"minutes":30}`, true); w.Code != http.StatusConflict {
		t.Fatalf("duplicate start status: %d", w.Code)
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		report, _ := server.trafficReports.snapshot()
		if report.Samples > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("no sample collected: %+v", report)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if w := request(http.MethodPost, path+"/stop?started_at=old", "", true); w.Code != http.StatusConflict {
		t.Fatalf("stale stop status: %d", w.Code)
	}
	if w := request(http.MethodPost, path+"/stop?started_at="+url.QueryEscape(status.StartedAt.Format(time.RFC3339Nano)), "", true); w.Code != http.StatusAccepted {
		t.Fatalf("stop status: %d %s", w.Code, w.Body)
	}
	server.trafficReports.close()
	saved, err := newTrafficReports(filepath.Dir(server.trafficReports.path)).snapshot()
	if err != nil || saved == nil || saved.State != "stopped" || len(saved.Rows) != 1 || saved.Rows[0].Upload != 8192 {
		t.Fatalf("saved report = %+v, error = %v", saved, err)
	}
	export := request(http.MethodGet, path+".csv", "", true)
	cells, err := csv.NewReader(strings.NewReader(strings.TrimPrefix(export.Body.String(), "\ufeff"))).ReadAll()
	if export.Code != http.StatusOK || err != nil || len(cells) != 2 || cells[1][11] != "'=example.com" || cells[1][16] != "Match" {
		t.Fatalf("export: %d %v %s", export.Code, err, export.Body)
	}
}

func TestTrafficReportOverCapacityKeepsActiveFlowsAndAdmitsNewOnes(t *testing.T) {
	start := time.Now().UTC()
	c := trafficReportCollector{
		status: trafficReportStatus{StartedAt: start},
		rows:   make(map[trafficReportKey]trafficReportRow),
	}
	connections := make([]mihomo.Connection, trafficReportFlowLimit+1)
	for i := range connections {
		connections[i] = mihomo.Connection{ID: fmt.Sprintf("b%05d", i), Upload: 10, Start: start.Format(time.RFC3339Nano)}
	}
	// Reverse the input to ensure the first selection does not depend on the core's order.
	slices.Reverse(connections)
	c.observe(connections, nil, "", start)
	if len(c.active) != trafficReportFlowLimit || !c.status.Truncated || c.status.Samples != 1 {
		t.Fatalf("first sample: active=%d status=%+v", len(c.active), c.status)
	}
	if _, tracked := c.active[[2]string{connections[0].ID, connections[0].Start}]; tracked {
		t.Fatal("unexpected flow selected from reversed snapshot")
	}
	// The previously omitted connection now has the smallest ID. It must wait
	// until a tracked flow actually disappears, even when the input is reordered.
	connections[0].ID = "a"
	for i := range connections {
		connections[i].Upload += 2
	}
	slices.Reverse(connections)
	c.observe(connections, nil, "", start.Add(time.Second))
	key := [2]string{"a", start.Format(time.RFC3339Nano)}
	if _, admitted := c.active[key]; admitted {
		t.Fatal("new flow evicted a tracked flow")
	}
	connections = connections[1:]
	c.observe(connections, nil, "", start.Add(2*time.Second))
	if _, admitted := c.active[key]; !admitted {
		t.Fatal("did not fill a free slot")
	}
	row := c.report().Rows[0]
	if row.Connections != trafficReportFlowLimit+1 || row.Upload != int64(12*(trafficReportFlowLimit+1)) {
		t.Fatalf("flow churn changed totals: %+v", row)
	}
}

func TestTrafficReportServiceShutdownPersistsInterruptedState(t *testing.T) {
	server := newTestServer(t)
	server.fetchConnections = func(context.Context, config.Config) (mihomo.ConnectionsSnapshot, error) {
		connections := make([]mihomo.Connection, trafficReportFlowLimit+1)
		for i := range connections {
			connections[i].ID = fmt.Sprint(i)
		}
		return mihomo.ConnectionsSnapshot{Connections: connections}, nil
	}
	req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1/api/v1/traffic-report", strings.NewReader(`{"minutes":30}`))
	req.Header.Set("Authorization", "Bearer "+server.token)
	w := httptest.NewRecorder()
	server.Handler().ServeHTTP(w, req)
	if w.Code != http.StatusAccepted {
		t.Fatalf("start: %d %s", w.Code, w.Body)
	}
	t.Cleanup(server.trafficReports.close)
	deadline := time.Now().Add(3 * time.Second)
	for {
		report, _ := server.trafficReports.snapshot()
		if report.Samples > 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("over-capacity sample was not published")
		}
		time.Sleep(10 * time.Millisecond)
	}
	server.trafficReports.close()
	saved, err := newTrafficReports(filepath.Dir(server.trafficReports.path)).snapshot()
	if err != nil || saved == nil || saved.State != "interrupted" || !saved.Truncated ||
		saved.MissedSamples != 0 || len(saved.Rows) != 1 || saved.Rows[0].Connections != trafficReportFlowLimit {
		t.Fatalf("after service shutdown: report=%+v err=%v", saved, err)
	}
}

func TestEffectiveDNSPreviewIdentifiesOwnListener(t *testing.T) {
	content, warnings, err := effectiveDNSPreview(`hosts: {printer.lan: 192.168.50.7}
dns:
  nameserver: ['127.0.0.1:1053']
  direct-nameserver: ['127.0.0.1:53']
  nameserver-policy:
    '+.test': ['udp://localhost:1053#DIRECT']
proxies: [{name: excluded}]`)
	if err != nil || len(warnings) != 2 || warnings[0] != "nameserver" || warnings[1] != "nameserver-policy" ||
		!strings.Contains(content, "printer.lan") || strings.Contains(content, "proxies") {
		t.Fatalf("DNS preview = %s, warnings = %v, error = %v", content, warnings, err)
	}
}

func TestTimedTrafficReportDistinguishesCoverage(t *testing.T) {
	for _, test := range []struct {
		status trafficReportStatus
		want   string
	}{
		{trafficReportStatus{State: "complete", MissedSamples: 15}, "no_data"},
		{trafficReportStatus{State: "complete", Samples: 10, MissedSamples: 1}, "partial"},
		{trafficReportStatus{State: "complete", Samples: 10, Truncated: true}, "partial"},
		{trafficReportStatus{State: "complete", Samples: 10}, "complete"},
		{trafficReportStatus{State: "interrupted", Samples: 10}, "interrupted"},
	} {
		collector := trafficReportCollector{status: test.status}
		if got := collector.report().State; got != test.want {
			t.Errorf("capture state = %q, want %q", got, test.want)
		}
	}
}
