package access

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestAuthenticateRejectsInvalidProfileWithActionableJSON(t *testing.T) {
	for _, name := range []string{"", "   ", strings.Repeat("x", 513), strings.Repeat("日", 171)} {
		body, err := json.Marshal(map[string]any{"profile": name, "remember": true})
		if err != nil {
			t.Fatal(err)
		}
		r := httptest.NewRequest(http.MethodPost, "/api/auth", strings.NewReader(string(body)))
		r.SetBasicAuth("alice", "must-not-be-echoed")
		w := httptest.NewRecorder()
		(&Handler{}).Authenticate(w, r)
		var response struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &response); err != nil {
			t.Fatal(err)
		}
		if w.Code != http.StatusBadRequest || response.Code != "invalid_profile" || !strings.Contains(response.Message, "repair") {
			t.Fatalf("unhelpful profile validation: %d %s", w.Code, w.Body.String())
		}
		if strings.Contains(w.Body.String(), "must-not-be-echoed") || w.Header().Get("Set-Cookie") != "" {
			t.Fatal("invalid profile response exposed credentials or issued a session")
		}
	}
}

func TestAuthenticateRejectsMalformedOrTrailingOptions(t *testing.T) {
	for _, body := range []string{`{bad`, `{"unknown":"secret"}`, `{"profile":"saved","remember":true} {}`, `{"profile":"saved","remember":true} trailing`} {
		w := httptest.NewRecorder()
		(&Handler{}).Authenticate(w, httptest.NewRequest(http.MethodPost, "/api/auth", strings.NewReader(body)))
		if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), `"code":"invalid_auth_options"`) || strings.Contains(w.Body.String(), "secret") {
			t.Fatalf("invalid auth options response: %d %s", w.Code, w.Body.String())
		}
	}
}
