package controlapi

import (
	"context"
	"net/http"
	"sync"
	"time"

	"open-mihomo-gateway/internal/config"
	"open-mihomo-gateway/internal/mihomo"
)

type trafficConnectionSample struct {
	connections mihomo.ConnectionsSnapshot
	config      config.Config
	requestedAt time.Time
	at          time.Time
}

type trafficConnectionCache struct {
	mu     sync.Mutex
	sample trafficConnectionSample
}

func (s *Server) sampleTrafficConnections(ctx context.Context, notBefore time.Time) (trafficConnectionSample, error) {
	cache := &s.trafficSamples
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if err := ctx.Err(); err != nil {
		return trafficConnectionSample{}, err
	}
	if !cache.sample.requestedAt.Before(notBefore) && time.Since(cache.sample.at) < 750*time.Millisecond {
		return cache.sample, nil
	}
	cfg, err := config.LoadRuntime(s.configPath)
	if err != nil {
		return trafficConnectionSample{}, err
	}
	requestedAt := time.Now().UTC()
	connections, err := s.fetchConnections(ctx, cfg)
	if err != nil {
		return trafficConnectionSample{}, err
	}
	cache.sample = trafficConnectionSample{
		connections: connections, config: cfg,
		requestedAt: requestedAt, at: time.Now().UTC(),
	}
	return cache.sample, nil
}

func (s *Server) handleTrafficConnections(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	sample, err := s.sampleTrafficConnections(r.Context(), time.Time{})
	connections := sample.connections.Connections
	if connections == nil {
		connections = []mihomo.Connection{}
	}
	writeJSON(w, http.StatusOK, struct {
		Connections     []mihomo.Connection `json:"connections"`
		ConnectionError string              `json:"connection_error,omitempty"`
	}{connections, errorString(err)})
}
