//go:build integration

package integration_test

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/gorilla/mux"
	"github.com/srimaln91/etcd-adminer/etcd"
	"github.com/srimaln91/etcd-adminer/http/handlers"
	"github.com/srimaln91/etcd-adminer/http/middlewares"
	"github.com/srimaln91/etcd-adminer/http/routes"
	"github.com/srimaln91/etcd-adminer/internal/audit"
	"github.com/srimaln91/etcd-adminer/internal/browsersession"
	"github.com/srimaln91/etcd-adminer/log"
	clientv3 "go.etcd.io/etcd/client/v3"
)

func testAuditIntegration(t *testing.T, ctx context.Context, admin *clientv3.Client, provider *etcd.BackEndProvider, logger log.Logger, password string, tlsConfig *tls.Config) {
	t.Helper()
	path := filepath.Join(t.TempDir(), "audit.sqlite")
	store, err := audit.Open(path, 16)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	defer func() {
		_, _ = admin.Delete(ctx, "/audit-fixture/", clientv3.WithPrefix())
		_, _ = admin.UserDelete(ctx, "audit-writer")
		_, _ = admin.RoleDelete(ctx, "audit-writer")
		_, _ = admin.UserDelete(ctx, "audit-admin")
	}()
	if _, err := admin.UserAdd(ctx, "audit-writer", password); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.RoleAdd(ctx, "audit-writer"); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.RoleGrantPermission(ctx, "audit-writer", "/audit-fixture/", clientv3.GetPrefixRangeEnd("/audit-fixture/"), clientv3.PermissionType(clientv3.PermReadWrite)); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.UserGrantRole(ctx, "audit-writer", "audit-writer"); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.UserAdd(ctx, "audit-admin", password); err != nil {
		t.Fatal(err)
	}
	if _, err := admin.UserGrantRole(ctx, "audit-admin", "root"); err != nil {
		t.Fatal(err)
	}
	if err := provider.RegisterBackend("audit-other", admin.Endpoints(), etcd.WithTLS(tlsConfig)); err != nil {
		t.Fatal(err)
	}
	h, err := handlers.NewHTTPHandlerWithAudit(logger, browsersession.New(""), store)
	if err != nil {
		t.Fatal(err)
	}
	router := mux.NewRouter()
	routes.Register(router, h, middlewares.NewRequestValidateMiddleware(provider, h.Sessions).ValidateRequest)
	call := func(method, path, user, backend, body string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, strings.NewReader(body))
		r.SetBasicAuth(user, password)
		r.Header.Set("X-Backend", backend)
		r.Header.Set("X-User", "root")
		r.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		router.ServeHTTP(w, r)
		return w
	}
	const secret = "TOP_SECRET_VALUE_DO_NOT_AUDIT_42"
	w := call("PUT", "/api/keys", "audit-writer", "test", `{"key":"/audit-fixture/key","value":"`+secret+`","expectedRevision":"0"}`)
	if w.Code != 200 || w.Header().Get("X-Audit-Operation-ID") == "" {
		t.Fatalf("create: %d %s", w.Code, w.Body.String())
	}
	created, err := admin.Get(ctx, "/audit-fixture/key")
	if err != nil {
		t.Fatal(err)
	}
	if string(created.Kvs[0].Value) != secret {
		t.Fatal("auditing changed stored value")
	}
	w = call("PUT", "/api/keys", "audit-writer", "test", `{"key":"/audit-fixture/key","value":"unchanged-by-conflict","expectedRevision":"0"}`)
	if w.Code != 409 {
		t.Fatal("CAS conflict no longer works")
	}
	w = call("PUT", "/api/keys", "audit-writer", "test", `{"key":"/outside-audit-fixture","value":"ignored","expectedRevision":"0"}`)
	if w.Code != 403 {
		t.Fatalf("permission rejection: %d %s", w.Code, w.Body.String())
	}
	for _, key := range []string{"/audit-fixture/tree/a", "/audit-fixture/tree/b"} {
		if _, err := admin.Put(ctx, key, "direct fixture"); err != nil {
			t.Fatal(err)
		}
	}
	w = call("DELETE", "/api/keys", "audit-writer", "test", `{"key":"/audit-fixture/tree","isDirectory":true}`)
	if w.Code != 200 {
		t.Fatal("prefix delete failed")
	}
	encodedKey := base64.StdEncoding.EncodeToString([]byte("/audit-fixture/imported"))
	encodedValue := base64.StdEncoding.EncodeToString([]byte(secret))
	preview := `{"version":1,"operation":"import","policy":"create","dryRun":true,"records":[{"keyBase64":"` + encodedKey + `","valueBase64":"` + encodedValue + `"}]}`
	if w := call("POST", "/api/v1/transfer/batch", "audit-writer", "test", preview); w.Code != 200 {
		t.Fatal("dry-run failed")
	}
	apply := `{"version":1,"operation":"import","policy":"create","dryRun":false,"confirmation":"IMPORT 1","records":[{"keyBase64":"` + encodedKey + `","valueBase64":"` + encodedValue + `","expectedRevision":"0"}]}`
	if w := call("POST", "/api/v1/transfer/batch", "audit-writer", "test", apply); w.Code != 200 {
		t.Fatalf("import: %d %s", w.Code, w.Body.String())
	}
	if w := call("GET", "/api/v1/audit?user=root", "audit-writer", "test", ""); w.Code != 403 {
		t.Fatalf("non-admin accessed audit: %d", w.Code)
	}
	w = call("GET", "/api/v1/audit", "audit-admin", "test", "")
	if w.Code != 200 || w.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("root-role audit: %d %s", w.Code, w.Body.String())
	}
	var page struct {
		Enabled bool          `json:"enabled"`
		Items   []audit.Event `json:"items"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if !page.Enabled || len(page.Items) != 5 {
		t.Fatalf("wrong audit operation count (dry-run must not be recorded): %s", w.Body.String())
	}
	seen := map[string]bool{}
	for _, event := range page.Items {
		if event.User != "audit-writer" {
			t.Fatal("audit used spoofed user instead of authenticated caller")
		}
		seen[event.Action+":"+event.Outcome] = true
		if event.Action == "prefix.delete" && (event.Affected != "2" || event.Targets[0].Scope != "prefix") {
			t.Fatal("prefix audit lost count/scope")
		}
	}
	for _, expected := range []string{"key.create:committed", "key.create:conflict", "key.create:rejected", "prefix.delete:committed", "keys.import_create:committed"} {
		if !seen[expected] {
			t.Fatalf("missing %s", expected)
		}
	}
	for _, forbidden := range []string{secret, encodedValue, password} {
		if strings.Contains(w.Body.String(), forbidden) {
			t.Fatal("audit API exposed secret material")
		}
	}
	w = call("GET", "/api/v1/audit", "root", "audit-other", "")
	if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil {
		t.Fatal(err)
	}
	if w.Code != 200 || len(page.Items) != 0 {
		t.Fatal("audit leaked another backend's records")
	}
	files, err := filepath.Glob(path + "*")
	if err != nil {
		t.Fatal(err)
	}
	for _, file := range files {
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		for _, forbidden := range []string{secret, encodedValue, password} {
			if strings.Contains(string(data), forbidden) {
				t.Fatal("audit database/WAL stored a password or key value")
			}
		}
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	w = call("PUT", "/api/keys", "audit-writer", "test", `{"key":"/audit-fixture/must-not-exist","value":"ignored","expectedRevision":"0"}`)
	if w.Code != 503 || !strings.Contains(w.Body.String(), "audit_unavailable") {
		t.Fatalf("audit failure did not block mutation: %d %s", w.Code, w.Body.String())
	}
	absent, err := admin.Get(ctx, "/audit-fixture/must-not-exist")
	if err != nil || len(absent.Kvs) != 0 {
		t.Fatal("mutation submitted without a durable audit intent")
	}
}
