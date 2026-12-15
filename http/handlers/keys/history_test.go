package keys

import (
	"net/http/httptest"
	"testing"
)

func TestHistoryRejectsInvalidQueriesBeforeConnecting(t *testing.T) {
	for _, query := range []string{"", "key=", "key=x&revision=0", "key=x&revision=-1", "key=x&revision=1.5", "key=x&revision=9223372036854775808", "key=x&beforeRevision=0", "key=x&limit=0", "key=x&limit=21"} {
		t.Run(query, func(t *testing.T) {
			w := httptest.NewRecorder()
			(&Handler{}).History(w, httptest.NewRequest("GET", "/api/v1/keys/history?"+query, nil))
			if w.Code != 400 || w.Header().Get("Cache-Control") != "no-store" {
				t.Fatalf("invalid query accepted: %d %s", w.Code, w.Body.String())
			}
		})
	}
}
