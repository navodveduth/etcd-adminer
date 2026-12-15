package router

import (
	"encoding/json"
	"net/http/httptest"
	"testing"

	"github.com/srimaln91/etcd-adminer/config"
	"github.com/srimaln91/etcd-adminer/etcd"
)

func TestHTTPRememberedSessionOptInWiring(t *testing.T) {
	previous := config.AppConfig
	t.Cleanup(func() {
		config.AppConfig = previous
	})
	for _, enabled := range []bool{false, true} {
		cfg := new(config.Config)
		cfg.HTTP.PublicOrigin = "http://admin.internal:8080"
		cfg.HTTP.AllowInsecureSessions = enabled
		config.AppConfig = cfg
		provider := etcd.NewBackendProvider()
		router, err := NewRouter(nil, provider)
		if err != nil {
			t.Fatal(err)
		}
		for _, path := range []string{"/api/getconfig", "/api/v1/sessions"} {
			w := httptest.NewRecorder()
			// Model the internal Host produced by a reverse proxy while the
			// configured publicOrigin remains the external browser origin.
			router.ServeHTTP(w, httptest.NewRequest("GET", "http://upstream.namespace.svc:8080"+path, nil))
			var result map[string]json.RawMessage
			if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			field := "available"
			if path == "/api/getconfig" {
				field = "rememberSessions"
			}
			var available bool
			if err := json.Unmarshal(result[field], &available); err != nil {
				t.Fatal(err)
			}
			if w.Code != 200 || available != enabled {
				t.Fatalf("%s: opt-in=%v, availability=%v", path, enabled, available)
			}
		}
		provider.Close()
	}
}
