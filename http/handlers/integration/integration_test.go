//go:build integration

package integration_test

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"

	"github.com/srimaln91/etcd-adminer/etcd"
	"github.com/srimaln91/etcd-adminer/http/handlers"
	"github.com/srimaln91/etcd-adminer/http/handlers/access"
	"github.com/srimaln91/etcd-adminer/http/middlewares"
	"github.com/srimaln91/etcd-adminer/http/request"
	"github.com/srimaln91/etcd-adminer/http/response"
	"github.com/srimaln91/etcd-adminer/http/routes"
	"github.com/srimaln91/etcd-adminer/internal/browsersession"
	"github.com/srimaln91/etcd-adminer/internal/keyspace"
	"github.com/srimaln91/etcd-adminer/log"
	"go.etcd.io/etcd/api/v3/v3rpc/rpctypes"
	clientv3 "go.etcd.io/etcd/client/v3"
)

// Wire contracts decoded by integration tests, deliberately independent of
// private feature implementation types.
type permissionInput struct {
	Name           string `json:"name"`
	KeyBase64      string `json:"keyBase64"`
	RangeEndBase64 string `json:"rangeEndBase64"`
}

type changeEvent struct {
	Type     string `json:"type"`
	Key      string `json:"key"`
	Revision string `json:"revision"`
}

// Run only against the disposable cluster created by scripts/test-integration.sh.
func TestRBACIntegration(t *testing.T) {
	endpoint := os.Getenv("ETCD_TEST_ENDPOINT")
	if endpoint == "" {
		t.Fatal("use scripts/test-integration.sh to create an isolated cluster")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	tlsOptions := etcd.TLSOptions{}
	if directory := os.Getenv("ETCD_TEST_CERTIFICATES"); directory != "" {
		tlsOptions = etcd.TLSOptions{Enabled: true, CAFile: filepath.Join(directory, "ca.pem"), CertFile: filepath.Join(directory, "client.pem"), KeyFile: filepath.Join(directory, "client-key.pem")}
	}
	tlsConfig, err := tlsOptions.Load()
	if err != nil {
		t.Fatal(err)
	}
	setup, err := clientv3.New(clientv3.Config{Endpoints: []string{endpoint}, DialTimeout: 5 * time.Second, TLS: tlsConfig})
	if err != nil {
		t.Fatal(err)
	}
	defer setup.Close()
	ticker := time.NewTicker(100 * time.Millisecond)
	defer ticker.Stop()
	for {
		attempt, done := context.WithTimeout(ctx, time.Second)
		_, err := setup.Status(attempt, endpoint)
		done()
		if err == nil {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-ticker.C:
		}
	}
	const password = "integration-only-password"
	if _, err := setup.UserAdd(ctx, "root", password); err != nil {
		t.Fatal(err)
	}
	if _, err := setup.UserGrantRole(ctx, "root", "root"); err != nil {
		t.Fatal(err)
	}
	if _, err := setup.AuthEnable(ctx); err != nil {
		t.Fatal(err)
	}
	admin, err := clientv3.New(clientv3.Config{Endpoints: []string{endpoint}, Username: "root", Password: password, TLS: tlsConfig})
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	for _, key := range []string{"/a", "/a/child", "/b", "exact", "exact/child", "z"} {
		if _, err := admin.Put(ctx, key, "value"); err != nil {
			t.Fatal(err)
		}
	}
	provider := etcd.NewBackendProvider()
	defer provider.Close()
	if err := provider.RegisterBackend("test", []string{endpoint}, etcd.WithTLS(tlsConfig), etcd.WithProtectedUsers("root")); err != nil {
		t.Fatal(err)
	}
	backend, err := provider.GetBackend("test")
	if err != nil {
		t.Fatal(err)
	}
	logger, err := log.NewLogger(log.ERROR)
	if err != nil {
		t.Fatal(err)
	}
	features, err := handlers.NewHTTPHandler(logger)
	if err != nil {
		t.Fatal(err)
	}
	// A test-local fixture keeps cross-feature assertions about HTTP contracts,
	// without depending on private fields or methods in any handler package.
	handler := struct {
		*access.Handler
		Metrics, TransferBatch, ExportPage, UpdateKey, ListKeys, Leases, Lease, Watch http.HandlerFunc
	}{features.Access, features.Cluster.Metrics, features.Transfer.TransferBatch, features.Transfer.ExportPage,
		features.Keys.UpdateKey, features.Keys.ListKeys, features.Leases.Leases, features.Leases.Lease, features.Watch.Watch}
	t.Run("exact key routing preserves control characters", func(t *testing.T) {
		router := mux.NewRouter()
		routes.Register(router, features, middlewares.NewRequestValidateMiddleware(provider, features.Sessions).ValidateRequest)
		for _, suffix := range []string{"line\nbreak", "carriage\rreturn", "tab\tquote\"backslash\\日本語", "empty-value"} {
			key := "/routing-fixture/" + suffix
			value := "exact value for " + suffix
			if suffix == "empty-value" {
				value = ""
			}
			written, err := admin.Put(ctx, key, value)
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest(http.MethodGet, "/api/keys?"+url.Values{"key": {key}}.Encode(), nil)
			r.SetBasicAuth("root", password)
			r.Header.Set("X-Backend", "test")
			w := httptest.NewRecorder()
			router.ServeHTTP(w, r)
			var result struct {
				Key      string `json:"key"`
				Value    string `json:"value"`
				Revision string `json:"modRevision"`
			}
			if w.Code != 200 {
				t.Fatalf("key %q: %d %s", key, w.Code, w.Body.String())
			}
			if err := json.Unmarshal(w.Body.Bytes(), &result); err != nil {
				t.Fatalf("key %q received a list instead of a record: %s", key, w.Body.String())
			}
			if result.Key != key || result.Value != value || result.Revision != strconv.FormatInt(written.Header.Revision, 10) {
				t.Fatalf("wrong exact record for %q: %+v", key, result)
			}
			if _, err := admin.Delete(ctx, key); err != nil {
				t.Fatal(err)
			}
		}
	})
	t.Run("read-only key history retains exact values and caller RBAC", func(t *testing.T) {
		const key = "/history-fixture/key\nname"
		defer func() {
			_, _ = admin.Delete(ctx, "/history-fixture/", clientv3.WithPrefix())
			_, _ = admin.UserDelete(ctx, "history-reader")
			_, _ = admin.RoleDelete(ctx, "history-reader")
		}()
		if _, err := admin.UserAdd(ctx, "history-reader", password); err != nil {
			t.Fatal(err)
		}
		if _, err := admin.RoleAdd(ctx, "history-reader"); err != nil {
			t.Fatal(err)
		}
		if _, err := admin.RoleGrantPermission(ctx, "history-reader", key, "", clientv3.PermissionType(clientv3.PermRead)); err != nil {
			t.Fatal(err)
		}
		if _, err := admin.UserGrantRole(ctx, "history-reader", "history-reader"); err != nil {
			t.Fatal(err)
		}
		first, err := admin.Put(ctx, key, "")
		if err != nil {
			t.Fatal(err)
		}
		second, err := admin.Put(ctx, key, "\xff\x00")
		if err != nil {
			t.Fatal(err)
		}
		third, err := admin.Put(ctx, key, "current")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := admin.Put(ctx, "/history-fixture/forbidden", "private"); err != nil {
			t.Fatal(err)
		}
		router := mux.NewRouter()
		router.Use(middlewares.ReadOnly(true))
		routes.Register(router, features, middlewares.NewRequestValidateMiddleware(provider, features.Sessions).ValidateRequest)
		call := func(query url.Values) *httptest.ResponseRecorder {
			r := httptest.NewRequest("GET", "/api/v1/keys/history?"+query.Encode(), nil)
			r.SetBasicAuth("history-reader", password)
			r.Header.Set("X-Backend", "test")
			w := httptest.NewRecorder()
			router.ServeHTTP(w, r)
			return w
		}
		type entry struct {
			Value    string `json:"value"`
			Encoding string `json:"valueEncoding"`
			Revision string `json:"modRevision"`
		}
		type historyPage struct {
			Items     []entry `json:"items"`
			Revision  string  `json:"revision"`
			More      bool    `json:"hasMore"`
			Next      string  `json:"nextBeforeRevision"`
			Compacted bool    `json:"compacted"`
		}
		query := url.Values{"key": {key}, "revision": {strconv.FormatInt(third.Header.Revision, 10)}, "limit": {"1"}}
		w := call(query)
		var page historyPage
		if w.Code != 200 {
			t.Fatalf("history: %d %s", w.Code, w.Body.String())
		}
		if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		if len(page.Items) != 1 || page.Items[0].Value != "/wA=" || page.Items[0].Encoding != "base64" || !page.More || page.Items[0].Revision != strconv.FormatInt(second.Header.Revision, 10) {
			t.Fatalf("first history page: %s", w.Body.String())
		}
		if w.Header().Get("Cache-Control") != "no-store" {
			t.Fatal("history may be cached")
		}
		if _, err := admin.Put(ctx, key, "concurrent change"); err != nil {
			t.Fatal(err)
		}
		query.Set("beforeRevision", page.Next)
		w = call(query)
		if w.Code != 200 {
			t.Fatalf("history continuation: %d %s", w.Code, w.Body.String())
		}
		if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		if len(page.Items) != 1 || page.Items[0].Value != "" || page.Items[0].Revision != strconv.FormatInt(first.Header.Revision, 10) || page.More {
			t.Fatal("history pagination lost empty value or snapshot")
		}
		denied := url.Values{"key": {"/history-fixture/forbidden"}}
		if w := call(denied); w.Code != 403 {
			t.Fatalf("history bypassed exact-key RBAC: %d %s", w.Code, w.Body.String())
		}
		if _, err := admin.Compact(ctx, second.Header.Revision); err != nil {
			t.Fatal(err)
		}
		query.Del("beforeRevision")
		query.Set("limit", "10")
		w = call(query)
		if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		if w.Code != 200 || !page.Compacted || page.More {
			t.Fatalf("compaction not exposed: %d %s", w.Code, w.Body.String())
		}
		query.Set("revision", strconv.FormatInt(first.Header.Revision, 10))
		if w := call(query); w.Code != 409 {
			t.Fatalf("compacted snapshot: %d %s", w.Code, w.Body.String())
		}
		if _, err := admin.Delete(ctx, key); err != nil {
			t.Fatal(err)
		}
		if _, err := admin.Put(ctx, key, "recreated"); err != nil {
			t.Fatal(err)
		}
		w = call(url.Values{"key": {key}})
		if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil {
			t.Fatal(err)
		}
		if w.Code != 200 || len(page.Items) != 0 || page.More {
			t.Fatal("history crossed deletion/recreation boundary")
		}
	})
	t.Run("persistent root-only audit", func(t *testing.T) {
		testAuditIntegration(t, ctx, admin, provider, logger, password, tlsConfig)
	})
	t.Run("RBAC administration and legacy protections", func(t *testing.T) {
		invoke := func(method, path, user, pass, body string, action http.HandlerFunc, vars map[string]string) *httptest.ResponseRecorder {
			r := httptest.NewRequest(method, path, strings.NewReader(body))
			r.Header.Set("Content-Type", "application/json")
			r = r.WithContext(request.WithMeta(ctx, request.RequestMeta{Backend: backend, User: user, Pass: pass}))
			if vars != nil {
				r = mux.SetURLVars(r, vars)
			}
			w := httptest.NewRecorder()
			action(w, r)
			return w
		}
		check := func(w *httptest.ResponseRecorder, status int) {
			t.Helper()
			if w.Code != status {
				t.Fatalf("wanted %d, got %d: %s", status, w.Code, w.Body.String())
			}
		}
		call := func(method, path, body string, action http.HandlerFunc, status int) *httptest.ResponseRecorder {
			t.Helper()
			w := invoke(method, path, "root", password, body, action, nil)
			check(w, status)
			return w
		}
		call("POST", "/", `{"name":"team/reader"}`, handler.Roles, 201)
		call("POST", "/", `{"name":"team/reader"}`, handler.Roles, 409)
		call("POST", "/", `{"userName":"person/one","password":"initial-password","roles":[]}`, handler.CreateUser, 201)
		call("GET", "/", "", handler.Metrics, 200)
		check(invoke("GET", "/", "person/one", "initial-password", "", handler.Metrics, nil), 403)
		capabilities := invoke("GET", "/", "person/one", "initial-password", "", handler.Capabilities, nil)
		check(capabilities, 200)
		if !strings.Contains(capabilities.Body.String(), `"administrator":false`) {
			t.Fatal("non-admin capability elevated")
		}
		t.Run("logical batches are atomic and export at one snapshot", func(t *testing.T) {
			defer func() {
				for _, prefix := range []string{"/bulk/", "/transfer-snapshot/"} {
					if _, err := admin.Delete(ctx, prefix, clientv3.WithPrefix()); err != nil {
						t.Error(err)
					}
				}
			}()
			payload := `{"version":1,"operation":"import","policy":"create","dryRun":true,"records":[{"keyBase64":"L2J1bGsvYQ==","valueBase64":"/wA="},{"keyBase64":"L2J1bGsvYg==","valueBase64":"dmFsdWU="}]}`
			preview := call("POST", "/", payload, handler.TransferBatch, 200)
			var result struct {
				Records json.RawMessage `json:"records"`
			}
			if err := json.Unmarshal(preview.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			apply := `{"version":1,"operation":"import","policy":"create","dryRun":false,"confirmation":"IMPORT 2","records":` + string(result.Records) + `}`
			call("POST", "/", apply, handler.TransferBatch, 200)
			call("POST", "/", apply, handler.TransferBatch, 409)
			value, err := admin.Get(ctx, "/bulk/a")
			if err != nil || len(value.Kvs) != 1 || !bytes.Equal(value.Kvs[0].Value, []byte{255, 0}) {
				t.Fatal("binary import did not round trip")
			}
			exported := call("GET", "/?prefix=%2Fbulk%2F", "", handler.ExportPage, 200)
			if !strings.Contains(exported.Body.String(), `"valueBase64":"/wA="`) {
				t.Fatal("binary export lost bytes")
			}
			lease, err := admin.Grant(ctx, 120)
			if err != nil {
				t.Fatal(err)
			}
			defer admin.Revoke(ctx, lease.ID)
			if _, err := admin.Put(ctx, "/bulk/b", "leased", clientv3.WithLease(lease.ID)); err != nil {
				t.Fatal(err)
			}
			overwritePayload := strings.Replace(payload, `"policy":"create"`, `"policy":"overwrite"`, 1)
			overwritePreview := call("POST", "/", overwritePayload, handler.TransferBatch, 200)
			if err := json.Unmarshal(overwritePreview.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			call("POST", "/", `{"version":1,"operation":"import","policy":"overwrite","dryRun":false,"confirmation":"IMPORT 2","records":`+string(result.Records)+`}`, handler.TransferBatch, 200)
			leased, err := admin.Get(ctx, "/bulk/b")
			if err != nil || len(leased.Kvs) != 1 || leased.Kvs[0].Lease != int64(lease.ID) {
				t.Fatal("bulk overwrite detached a lease")
			}
			for i := 0; i < 25; i++ {
				if _, err := admin.Put(ctx, fmt.Sprintf("/transfer-snapshot/%02d", i), "before"); err != nil {
					t.Fatal(err)
				}
			}
			first := call("GET", "/?prefix=%2Ftransfer-snapshot%2F", "", handler.ExportPage, 200)
			var export struct {
				NextCursor string `json:"nextCursor"`
				Revision   string `json:"revision"`
				Records    []struct {
					Value string `json:"valueBase64"`
				} `json:"records"`
			}
			if err := json.Unmarshal(first.Body.Bytes(), &export); err != nil {
				t.Fatal(err)
			}
			if len(export.Records) != 20 || export.NextCursor == "" {
				t.Fatal("export did not paginate")
			}
			if _, err := admin.Put(ctx, "/transfer-snapshot/24", "after"); err != nil {
				t.Fatal(err)
			}
			second := call("GET", "/?prefix=%2Ftransfer-snapshot%2F&cursor="+url.QueryEscape(export.NextCursor), "", handler.ExportPage, 200)
			firstRevision := export.Revision
			if err := json.Unmarshal(second.Body.Bytes(), &export); err != nil {
				t.Fatal(err)
			}
			if len(export.Records) != 5 || export.Revision != firstRevision {
				t.Fatal("export snapshot changed between pages")
			}
			for _, record := range export.Records {
				if record.Value != "YmVmb3Jl" {
					t.Fatal("export included post-snapshot value")
				}
			}
			deletePreview := call("POST", "/", strings.Replace(payload, `"operation":"import"`, `"operation":"delete"`, 1), handler.TransferBatch, 200)
			if err := json.Unmarshal(deletePreview.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			deleteBatch := `{"version":1,"operation":"delete","policy":"overwrite","dryRun":false,"confirmation":"DELETE 2","records":` + string(result.Records) + `}`
			if _, err := admin.Put(ctx, "/bulk/a", "changed"); err != nil {
				t.Fatal(err)
			}
			call("POST", "/", deleteBatch, handler.TransferBatch, 409)
			value, err = admin.Get(ctx, "/bulk/b")
			if err != nil || len(value.Kvs) != 1 {
				t.Fatal("conflicting batch partially deleted keys")
			}
			freshDelete := call("POST", "/", strings.Replace(payload, `"operation":"import"`, `"operation":"delete"`, 1), handler.TransferBatch, 200)
			if err := json.Unmarshal(freshDelete.Body.Bytes(), &result); err != nil {
				t.Fatal(err)
			}
			call("POST", "/", `{"version":1,"operation":"delete","policy":"overwrite","dryRun":false,"confirmation":"DELETE 2","records":`+string(result.Records)+`}`, handler.TransferBatch, 200)
			deleted, err := admin.Get(ctx, "/bulk/", clientv3.WithPrefix())
			if err != nil || deleted.Count != 0 {
				t.Fatal("atomic delete did not remove selected keys")
			}
			check(invoke("POST", "/", "person/one", "initial-password", payload, handler.TransferBatch, nil), 403)
		})
		check(invoke("GET", "/", "person/one", "initial-password", "", handler.Roles, nil), 403)
		for _, rule := range []string{
			`{"name":"team/reader","access":"read","scope":"exact","key":"/rbac/exact"}`,
			`{"name":"team/reader","access":"read","scope":"prefix","key":"/rbac/prefix/"}`,
			`{"name":"team/reader","access":"read","scope":"range","key":"/rbac/range/a","rangeEnd":"/rbac/range/c"}`,
		} {
			call("POST", "/", rule, handler.RolePermissions, 204)
		}
		call("POST", "/", `{"userName":"person/one","role":"team/reader","operation":"grant"}`, handler.UserRoles, 204)
		for _, tc := range []struct {
			key  string
			read bool
		}{{"/rbac/exact", true}, {"/rbac/exact/child", false}} {
			w := invoke("GET", "/?key="+url.QueryEscape(tc.key), "person/one", "initial-password", "", handler.Capabilities, nil)
			check(w, 200)
			var hints struct {
				Read  bool `json:"read"`
				Write bool `json:"write"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &hints); err != nil {
				t.Fatal(err)
			}
			if hints.Read != tc.read || hints.Write {
				t.Fatalf("incorrect scoped access hints for %s: %s", tc.key, w.Body.String())
			}
		}
		reader, err := backend.NewClient("person/one", "initial-password")
		if err != nil {
			t.Fatal(err)
		}
		defer reader.Close()
		for _, key := range []string{"/rbac/exact", "/rbac/prefix/a", "/rbac/range/b"} {
			if _, err := reader.Get(ctx, key); err != nil {
				t.Fatalf("granted read %q failed: %v", key, err)
			}
		}
		for _, key := range []string{"/rbac/exact/child", "/rbac/prefix-other", "/rbac/range/c"} {
			if _, err := reader.Get(ctx, key); err == nil {
				t.Fatalf("scope leaked read to %q", key)
			}
		}
		detail := call("GET", "/?name=team%2Freader", "", handler.RoleDetail, 200)
		var role struct {
			Permissions []permissionInput `json:"permissions"`
		}
		if err := json.Unmarshal(detail.Body.Bytes(), &role); err != nil {
			t.Fatal(err)
		}
		if len(role.Permissions) != 3 {
			t.Fatalf("wrong permissions: %s", detail.Body.String())
		}
		for _, permission := range role.Permissions {
			permission.Name = "team/reader"
			body, _ := json.Marshal(permission)
			call("DELETE", "/", string(body), handler.RolePermissions, 204)
		}
		if _, err := reader.Get(ctx, "/rbac/exact"); err == nil {
			t.Fatal("revoked permission still readable")
		}
		call("GET", "/?name=person%2Fone", "", handler.UserDetail, 200)
		call("POST", "/", `{"userName":"person/one","role":"root","operation":"grant"}`, handler.UserRoles, 400)
		check(invoke("POST", "/", "root", password, "", handler.AssignRole, map[string]string{"name": "person/one", "role": "root"}), 400)
		call("POST", "/", `{"userName":"person/one","role":"root","operation":"grant","confirmation":"GRANT ROOT"}`, handler.UserRoles, 204)
		call("POST", "/", `{"userName":"person/one","role":"root","operation":"revoke"}`, handler.UserRoles, 204)
		call("POST", "/", `{"userName":"root","role":"root","operation":"revoke"}`, handler.UserRoles, 400)
		check(invoke("DELETE", "/", "root", password, "", handler.UnassignRole, map[string]string{"name": "root", "role": "root"}), 400)
		check(invoke("DELETE", "/", "root", password, "", handler.DeleteUser, map[string]string{"name": "root"}), 400)
		call("DELETE", "/?name=root", `{"confirmation":"root"}`, handler.RoleDetail, 400)
		call("DELETE", "/?name=root", `{"confirmation":"root"}`, handler.UserDetail, 400)
		call("POST", "/", `{"userName":"root","password":"changed"}`, handler.UserPassword, 400)
		if _, err := admin.UserAdd(ctx, "service-admin", password); err != nil {
			t.Fatal(err)
		}
		if _, err := admin.UserGrantRole(ctx, "service-admin", "root"); err != nil {
			t.Fatal(err)
		}
		if err := provider.RegisterBackend("service-protection", []string{endpoint}, etcd.WithTLS(tlsConfig), etcd.WithProtectedUsers("service-admin")); err != nil {
			t.Fatal(err)
		}
		serviceBackend, err := provider.GetBackend("service-protection")
		if err != nil {
			t.Fatal(err)
		}
		for _, tc := range []struct {
			action             http.HandlerFunc
			method, path, body string
			vars               map[string]string
		}{
			{handler.UserPassword, "POST", "/", `{"userName":"service-admin","password":"changed"}`, nil},
			{handler.UserRoles, "POST", "/", `{"userName":"service-admin","role":"root","operation":"revoke"}`, nil},
			{handler.UserDetail, "DELETE", "/?name=service-admin", `{"confirmation":"service-admin"}`, nil},
			{handler.UnassignRole, "DELETE", "/", "", map[string]string{"name": "service-admin", "role": "root"}},
			{handler.DeleteUser, "DELETE", "/", "", map[string]string{"name": "service-admin"}},
		} {
			r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			r.Header.Set("Content-Type", "application/json")
			r = r.WithContext(request.WithMeta(ctx, request.RequestMeta{Backend: serviceBackend, User: "root", Pass: password}))
			if tc.vars != nil {
				r = mux.SetURLVars(r, tc.vars)
			}
			w := httptest.NewRecorder()
			tc.action(w, r)
			check(w, 400)
		}
		check(invoke("POST", "/", "person/one", "initial-password", `{"userName":"person/one","password":"changed-password"}`, handler.UserPassword, nil), 403)
		call("POST", "/", `{"userName":"person/one","password":"changed-password"}`, handler.UserPassword, 204)
		changed, err := backend.NewClient("person/one", "changed-password")
		if err != nil {
			t.Fatal(err)
		}
		defer changed.Close()
		if _, err := changed.Authenticate(ctx, "person/one", "changed-password"); err != nil {
			t.Fatal(err)
		}
		if _, err := changed.Authenticate(ctx, "person/one", "initial-password"); err == nil {
			t.Fatal("old password still authenticates")
		}
		call("DELETE", "/?name=team%2Freader", `{"confirmation":"team/reader"}`, handler.RoleDetail, 204)
		call("DELETE", "/?name=person%2Fone", `{"confirmation":"person/one"}`, handler.UserDetail, 204)
		call("GET", "/?name=person%2Fone", "", handler.UserDetail, 404)
	})
	for _, tc := range []struct {
		name, start, end string
		permission       clientv3.PermissionType
		root             bool
		want             []string
	}{
		{name: "empty"},
		{name: "exact", start: "exact", permission: clientv3.PermissionType(clientv3.PermRead), want: []string{"exact"}},
		{name: "range", start: "/a", end: "/c", permission: clientv3.PermissionType(clientv3.PermRead), want: []string{"/a", "/a/child", "/b"}},
		{name: "writeonly", start: "/a", end: "/c", permission: clientv3.PermissionType(clientv3.PermWrite)},
		{name: "administrator", root: true, want: []string{"/a", "/a/child", "/b", "exact", "exact/child", "z"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := admin.UserAdd(ctx, tc.name, password); err != nil {
				t.Fatal(err)
			}
			if tc.root {
				if _, err := admin.UserGrantRole(ctx, tc.name, "root"); err != nil {
					t.Fatal(err)
				}
			} else if tc.start != "" {
				if _, err := admin.RoleAdd(ctx, tc.name); err != nil {
					t.Fatal(err)
				}
				if _, err := admin.RoleGrantPermission(ctx, tc.name, tc.start, tc.end, tc.permission); err != nil {
					t.Fatal(err)
				}
				if _, err := admin.UserGrantRole(ctx, tc.name, tc.name); err != nil {
					t.Fatal(err)
				}
			}
			result, err := keyspace.ReadForUser(ctx, backend, tc.name, password)
			if err != nil {
				t.Fatal(err)
			}
			var keys []string
			for _, kv := range result.Kvs {
				keys = append(keys, string(kv.Key))
			}
			if !reflect.DeepEqual(keys, tc.want) {
				t.Fatalf("keys = %q, want %q", keys, tc.want)
			}
			if _, err := keyspace.ReadForUser(ctx, backend, tc.name, "wrong"); err == nil {
				t.Fatal("wrong password accepted")
			}
			if !tc.root {
				caller, err := backend.NewClient(tc.name, password)
				if err != nil {
					t.Fatal(err)
				}
				defer caller.Close()
				if _, err := caller.Get(ctx, "/forbidden"); !errors.Is(err, rpctypes.ErrPermissionDenied) {
					t.Fatalf("transport overrode caller permissions: %v", err)
				}
			}
			if tc.name == "range" {
				if _, err := admin.RoleAdd(ctx, "overlap"); err != nil {
					t.Fatal(err)
				}
				if _, err := admin.RoleGrantPermission(ctx, "overlap", "/a", "/b", clientv3.PermissionType(clientv3.PermRead)); err != nil {
					t.Fatal(err)
				}
				if _, err := admin.UserGrantRole(ctx, tc.name, "overlap"); err != nil {
					t.Fatal(err)
				}
				result, err := keyspace.ReadForUser(ctx, backend, tc.name, password)
				if err != nil || len(result.Kvs) != 3 {
					t.Fatalf("overlap result: %+v, %v", result, err)
				}
				if _, err := admin.UserRevokeRole(ctx, tc.name, tc.name); err != nil {
					t.Fatal(err)
				}
				result, err = keyspace.ReadForUser(ctx, backend, tc.name, password)
				if err != nil || len(result.Kvs) != 2 {
					t.Fatalf("revoked range still accessible: %+v, %v", result, err)
				}
				if _, err := admin.UserRevokeRole(ctx, tc.name, "overlap"); err != nil {
					t.Fatal(err)
				}
				result, err = keyspace.ReadForUser(ctx, backend, tc.name, password)
				if err != nil || len(result.Kvs) != 0 {
					t.Fatalf("revoked roles still accessible: %+v, %v", result, err)
				}
			}
		})
	}
	t.Run("conditional writes preserve leases and reject conflicts", func(t *testing.T) {
		lease, err := admin.Grant(ctx, 120)
		if err != nil {
			t.Fatal(err)
		}
		written, err := admin.Put(ctx, "/leased", "before", clientv3.WithLease(lease.ID))
		if err != nil {
			t.Fatal(err)
		}
		write := func(key, value, revision string, leases ...string) *httptest.ResponseRecorder {
			payload := request.CreateKeyRequest{Key: key, Value: value, ExpectedRevision: revision}
			if len(leases) > 0 {
				payload.Lease = &leases[0]
			}
			body, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
			r := httptest.NewRequest("PUT", "/api/keys", bytes.NewReader(body))
			r.Header.Set("Content-Type", "application/json")
			r = r.WithContext(request.WithMeta(ctx, request.RequestMeta{Backend: backend, User: "root", Pass: password}))
			w := httptest.NewRecorder()
			handler.UpdateKey(w, r)
			return w
		}
		revision := strconv.FormatInt(written.Header.Revision, 10)
		if w := write("/leased", "after", revision); w.Code != 200 {
			t.Fatalf("save: %d %s", w.Code, w.Body.String())
		}
		if w := write("/leased", "stale", revision); w.Code != 409 {
			t.Fatalf("stale save: %d %s", w.Code, w.Body.String())
		}
		value, err := admin.Get(ctx, "/leased")
		if err != nil {
			t.Fatal(err)
		}
		if value.Kvs[0].Lease != int64(lease.ID) || string(value.Kvs[0].Value) != "after" {
			t.Fatal("lease or value changed unexpectedly")
		}
		if w := write("/leased", "permanent", strconv.FormatInt(value.Kvs[0].ModRevision, 10), "0"); w.Code != 200 {
			t.Fatalf("detach: %d %s", w.Code, w.Body.String())
		}
		if _, err := admin.Revoke(ctx, lease.ID); err != nil {
			t.Fatal(err)
		}
		value, err = admin.Get(ctx, "/leased")
		if err != nil || value.Count != 1 || value.Kvs[0].Lease != 0 {
			t.Fatal("detached key did not survive lease revocation")
		}
		if w := write("/new", "first", "0"); w.Code != 200 {
			t.Fatalf("create: %d %s", w.Code, w.Body.String())
		}
		if w := write("/new", "overwrite", "0"); w.Code != 409 {
			t.Fatalf("duplicate create: %d %s", w.Code, w.Body.String())
		}
		if w := write("/new", "unsafe", ""); w.Code != 400 {
			t.Fatalf("missing revision: %d", w.Code)
		}
	})
	t.Run("lease expiration deletes attached keys", func(t *testing.T) {
		lease, err := admin.Grant(ctx, 1)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := admin.Put(ctx, "/lease-expiry", "temporary", clientv3.WithLease(lease.ID)); err != nil {
			t.Fatal(err)
		}
		ticker := time.NewTicker(100 * time.Millisecond)
		defer ticker.Stop()
		deadline := time.NewTimer(10 * time.Second)
		defer deadline.Stop()
		for {
			select {
			case <-ticker.C:
				value, err := admin.Get(ctx, "/lease-expiry")
				if err != nil {
					t.Fatal(err)
				}
				if value.Count == 0 {
					return
				}
			case <-deadline.C:
				t.Fatal("expired lease did not delete its attached key")
			}
		}
	})
	t.Run("folder seeks are bounded caller-scoped and snapshot-paginated", func(t *testing.T) {
		for _, key := range []string{"/folder-fixture/allowed/project/a", "/folder-fixture/allowed/project/b", "/folder-fixture/hidden/secret", "/folder-fixture/other/key"} {
			if _, err := admin.Put(ctx, key, "private-value-must-not-be-listed"); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := admin.UserAdd(ctx, "folder-reader", password); err != nil {
			t.Fatal(err)
		}
		if _, err := admin.RoleAdd(ctx, "folder-reader"); err != nil {
			t.Fatal(err)
		}
		for _, permission := range []struct{ start, end string }{{"/folder-fixture/allowed/project/a", ""}, {"/folder-fixture/other/", clientv3.GetPrefixRangeEnd("/folder-fixture/other/")}} {
			if _, err := admin.RoleGrantPermission(ctx, "folder-reader", permission.start, permission.end, clientv3.PermissionType(clientv3.PermRead)); err != nil {
				t.Fatal(err)
			}
		}
		if _, err := admin.UserGrantRole(ctx, "folder-reader", "folder-reader"); err != nil {
			t.Fatal(err)
		}
		list := func(user, prefix, cursor, limit string, action http.HandlerFunc) *httptest.ResponseRecorder {
			query := url.Values{"prefix": {prefix}, "limit": {limit}}
			if cursor != "" {
				query.Set("cursor", cursor)
			}
			r := httptest.NewRequest("GET", "/api/v1/folders?"+query.Encode(), nil)
			r = r.WithContext(request.WithMeta(ctx, request.RequestMeta{Backend: backend, User: user, Pass: password}))
			w := httptest.NewRecorder()
			action(w, r)
			return w
		}
		type folderPage struct {
			Items []struct {
				Key         string `json:"key"`
				IsDirectory bool   `json:"isDirectory"`
			} `json:"items"`
			Revision   string `json:"revision"`
			HasMore    bool   `json:"hasMore"`
			NextCursor string `json:"nextCursor"`
		}
		decode := func(w *httptest.ResponseRecorder) folderPage {
			t.Helper()
			if w.Code != 200 {
				t.Fatalf("folder request: %d %s", w.Code, w.Body.String())
			}
			if strings.Contains(w.Body.String(), "private-value") {
				t.Fatal("folder returned values")
			}
			var page folderPage
			if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil {
				t.Fatal(err)
			}
			return page
		}
		reader := decode(list("folder-reader", "/folder-fixture/", "", "100", features.Keys.ListFolder))
		if len(reader.Items) != 2 || reader.Items[0].Key != "/folder-fixture/allowed" || reader.Items[1].Key != "/folder-fixture/other" {
			t.Fatalf("leaked/missing directories: %+v", reader)
		}
		exact := decode(list("folder-reader", "/folder-fixture/allowed/project/", "", "100", features.Keys.ListFolder))
		if len(exact.Items) != 1 || exact.Items[0].IsDirectory || exact.Items[0].Key != "/folder-fixture/allowed/project/a" {
			t.Fatalf("exact-key permission widened: %+v", exact)
		}
		first := decode(list("root", "/folder-fixture/", "", "1", features.Keys.ListFolder))
		if len(first.Items) != 1 || !first.HasMore || !first.Items[0].IsDirectory {
			t.Fatalf("unbounded folder response: %+v", first)
		}
		if _, err := admin.Put(ctx, "/folder-fixture/between/key", "new"); err != nil {
			t.Fatal(err)
		}
		second := decode(list("root", "/folder-fixture/", first.NextCursor, "1", features.Keys.ListFolder))
		if second.Revision != first.Revision || second.Items[0].Key != "/folder-fixture/hidden" {
			t.Fatalf("snapshot drift: %+v", second)
		}
		for _, args := range [][4]string{{"folder-reader", "/folder-fixture/", first.NextCursor, "1"}, {"root", "/other/", first.NextCursor, "1"}, {"root", "/folder-fixture/", first.NextCursor, "2"}, {"root", "/folder-fixture/", first.NextCursor + "tamper", "1"}, {"root", "/folder-fixture/", "", "201"}} {
			if w := list(args[0], args[1], args[2], args[3], features.Keys.ListFolder); w.Code != 400 {
				t.Fatalf("invalid cursor/query accepted: %d", w.Code)
			}
		}
		if w := list("root", "/folder-fixture/", first.NextCursor, "1", features.Keys.ListKeys); w.Code != 400 {
			t.Fatal("folder cursor accepted by key-list API")
		}
		var keysPage response.KeyPage
		keysResponse := list("root", "/folder-fixture/", "", "1", features.Keys.ListKeys)
		if keysResponse.Code != 200 {
			t.Fatalf("key cursor fixture: %d", keysResponse.Code)
		}
		if err := json.Unmarshal(keysResponse.Body.Bytes(), &keysPage); err != nil {
			t.Fatal(err)
		}
		if keysPage.NextCursor == "" {
			t.Fatal("expected a key continuation cursor")
		}
		if w := list("root", "/folder-fixture/", keysPage.NextCursor, "1", features.Keys.ListFolder); w.Code != 400 {
			t.Fatal("key cursor accepted by folder API")
		}
		revision, err := strconv.ParseInt(first.Revision, 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := admin.Compact(ctx, revision+1); err != nil {
			t.Fatal(err)
		}
		if w := list("root", "/folder-fixture/", first.NextCursor, "1", features.Keys.ListFolder); w.Code != 409 {
			t.Fatalf("compacted folder cursor: %d %s", w.Code, w.Body.String())
		}
	})
	t.Run("explicit HTTP opt-in restores and revokes remembered login", func(t *testing.T) {
		const origin = "http://admin.internal:8080"
		sessions := browsersession.New(origin, browsersession.Options{AllowInsecureHTTP: true})
		h, err := handlers.NewHTTPHandler(logger, sessions)
		if err != nil {
			t.Fatal(err)
		}
		router := mux.NewRouter()
		router.Use(middlewares.SameOrigin(origin))
		routes.Register(router, h, middlewares.NewRequestValidateMiddleware(provider, sessions).ValidateRequest)
		login := httptest.NewRequest("POST", origin+"/api/auth", strings.NewReader(`{"profile":"http-root","remember":true}`))
		login.Host = "etcd-adminer.common-services.svc:8080"
		login.SetBasicAuth("root", password)
		login.Header.Set("X-Backend", "test")
		login.Header.Set("Origin", origin)
		login.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		router.ServeHTTP(w, login)
		if w.Code != 200 {
			t.Fatalf("HTTP login: %d %s", w.Code, w.Body.String())
		}
		var authenticated struct {
			Session browsersession.Connection `json:"session"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &authenticated); err != nil {
			t.Fatal(err)
		}
		cookies := w.Result().Cookies()
		if len(cookies) != 1 || cookies[0].Name != "etcd-adminer-http" || cookies[0].Secure || !cookies[0].HttpOnly || cookies[0].SameSite != http.SameSiteStrictMode || cookies[0].MaxAge != 604800 {
			t.Fatal("wrong HTTP opt-in cookie")
		}
		call := func(method, path, originHeader string) *httptest.ResponseRecorder {
			r := httptest.NewRequest(method, origin+path, nil)
			r.Host = "etcd-adminer.common-services.svc:8080"
			r.AddCookie(cookies[0])
			r.Header.Set("X-Backend", "test")
			r.Header.Set("X-Connection-ID", authenticated.Session.ID)
			r.Header.Set("Origin", originHeader)
			w := httptest.NewRecorder()
			router.ServeHTTP(w, r)
			return w
		}
		listed := call("GET", "/api/v1/sessions", "")
		var restored struct {
			Connections []browsersession.Connection `json:"connections"`
		}
		if err := json.Unmarshal(listed.Body.Bytes(), &restored); err != nil {
			t.Fatal(err)
		}
		if len(restored.Connections) != 1 || restored.Connections[0].ID != authenticated.Session.ID {
			t.Fatal("new request did not restore remembered connection")
		}
		if strings.Contains(listed.Body.String(), password) || strings.Contains(listed.Body.String(), cookies[0].Value) {
			t.Fatal("session restoration leaked secrets")
		}
		if w := call("GET", "/api/keys?key=%2Fa", ""); w.Code != 200 {
			t.Fatalf("cookie-authenticated read failed: %d %s", w.Code, w.Body.String())
		}
		if w := call("DELETE", "/api/v1/sessions", ""); w.Code != 403 {
			t.Fatal("HTTP session revocation did not require Origin")
		}
		if w := call("DELETE", "/api/v1/sessions", origin); w.Code != 204 {
			t.Fatal("HTTP session logout failed")
		}
		if w := call("GET", "/api/keys?key=%2Fa", ""); w.Code != 401 {
			t.Fatal("HTTP session remained valid after logout")
		}
	})
	t.Run("remembered browser sessions preserve RBAC and revoke in read-only mode", func(t *testing.T) {
		if _, err := admin.Put(ctx, "/browser-fixture/key", "value"); err != nil {
			t.Fatal(err)
		}
		if _, err := admin.UserAdd(ctx, "browser-reader", password); err != nil {
			t.Fatal(err)
		}
		if _, err := admin.RoleAdd(ctx, "browser-reader"); err != nil {
			t.Fatal(err)
		}
		if _, err := admin.RoleGrantPermission(ctx, "browser-reader", "/browser-fixture/", clientv3.GetPrefixRangeEnd("/browser-fixture/"), clientv3.PermissionType(clientv3.PermRead)); err != nil {
			t.Fatal(err)
		}
		if _, err := admin.UserGrantRole(ctx, "browser-reader", "browser-reader"); err != nil {
			t.Fatal(err)
		}
		router := mux.NewRouter()
		router.Use(middlewares.SameOrigin(""))
		router.Use(middlewares.ReadOnly(true))
		routes.Register(router, features, middlewares.NewRequestValidateMiddleware(provider, features.Sessions).ValidateRequest)
		call := func(method, target, user, body, origin, id string, cookie *http.Cookie) *httptest.ResponseRecorder {
			r := httptest.NewRequest(method, target, strings.NewReader(body))
			r.Header.Set("Origin", origin)
			r.Header.Set("Content-Type", "application/json")
			r.Header.Set("X-Backend", "test")
			r.Header.Set("X-Connection-ID", id)
			if user != "" {
				r.SetBasicAuth(user, password)
			}
			if cookie != nil {
				r.AddCookie(cookie)
			}
			w := httptest.NewRecorder()
			router.ServeHTTP(w, r)
			return w
		}
		type result struct {
			Session struct {
				ID string `json:"id"`
			} `json:"session"`
		}
		login := call("POST", "http://localhost/api/auth", "browser-reader", `{"profile":"reader","remember":true}`, "http://localhost", "", nil)
		if login.Code != 200 {
			t.Fatalf("login: %d %s", login.Code, login.Body.String())
		}
		var reader result
		if err := json.Unmarshal(login.Body.Bytes(), &reader); err != nil {
			t.Fatal(err)
		}
		cookie := login.Result().Cookies()[0]
		if !cookie.HttpOnly || cookie.MaxAge != 604800 || cookie.SameSite != http.SameSiteStrictMode {
			t.Fatal("unsafe remembered cookie")
		}
		if w := call("GET", "http://localhost/api/v1/keys?prefix=%2Fbrowser-fixture%2F", "", "", "", reader.Session.ID, cookie); w.Code != 200 {
			t.Fatalf("cookie read: %d %s", w.Code, w.Body.String())
		}
		if w := call("GET", "http://localhost/api/v1/roles", "", "", "", reader.Session.ID, cookie); w.Code != 403 {
			t.Fatalf("reader gained admin access: %d", w.Code)
		}
		rootLogin := call("POST", "http://localhost/api/auth", "root", `{"profile":"root","remember":true}`, "http://localhost", "", cookie)
		var root result
		if err := json.Unmarshal(rootLogin.Body.Bytes(), &root); err != nil {
			t.Fatal(err)
		}
		cookie = rootLogin.Result().Cookies()[0]
		if w := call("GET", "http://localhost/api/v1/roles", "", "", "", root.Session.ID, cookie); w.Code != 200 {
			t.Fatalf("root session: %d %s", w.Code, w.Body.String())
		}
		if w := call("GET", "http://localhost/api/v1/roles", "", "", "", reader.Session.ID, cookie); w.Code != 403 {
			t.Fatal("root login elevated another workspace")
		}
		if w := call("GET", "http://localhost/api/v1/sessions", "", "", "", "", cookie); w.Code != 200 || strings.Contains(w.Body.String(), password) || strings.Contains(w.Body.String(), cookie.Value) {
			t.Fatal("session metadata leaked credentials")
		}
		if w := call("DELETE", "http://localhost/api/v1/sessions?id="+reader.Session.ID, "", "", "https://attacker.example", "", cookie); w.Code != 403 {
			t.Fatal("cross-origin logout accepted")
		}
		if w := call("DELETE", "http://localhost/api/v1/sessions?id="+reader.Session.ID, "", "", "http://localhost", "", cookie); w.Code != 204 {
			t.Fatalf("read-only logout rejected: %d", w.Code)
		}
		if w := call("GET", "http://localhost/api/v1/keys", "", "", "", reader.Session.ID, cookie); w.Code != 401 {
			t.Fatal("revoked reference still authenticates")
		}
		if w := call("GET", "http://localhost/api/v1/roles", "", "", "", root.Session.ID, cookie); w.Code != 200 {
			t.Fatal("logout affected unrelated workspace")
		}
		if w := call("DELETE", "http://localhost/api/v1/sessions", "", "", "http://localhost", "", cookie); w.Code != 204 {
			t.Fatal("logout all failed")
		}
		if w := call("GET", "http://localhost/api/v1/roles", "", "", "", root.Session.ID, cookie); w.Code != 401 {
			t.Fatal("logout all not revoked")
		}
		insecure := call("POST", "http://remote.internal/api/auth", "root", `{"profile":"http","remember":true}`, "http://remote.internal", "", nil)
		if insecure.Code != 200 || len(insecure.Result().Cookies()) != 0 || !strings.Contains(insecure.Body.String(), "requires HTTPS") {
			t.Fatal("persistent credentials allowed on remote HTTP")
		}
	})
	t.Run("bounded pages retain their snapshot and reject altered cursors", func(t *testing.T) {
		list := func(prefix, cursor string) *httptest.ResponseRecorder {
			query := url.Values{"prefix": {prefix}, "limit": {"1"}}
			if cursor != "" {
				query.Set("cursor", cursor)
			}
			r := httptest.NewRequest("GET", "/api/v1/keys?"+query.Encode(), nil)
			r = r.WithContext(request.WithMeta(ctx, request.RequestMeta{Backend: backend, User: "root", Pass: password}))
			w := httptest.NewRecorder()
			handler.ListKeys(w, r)
			return w
		}
		firstResponse := list("/a", "")
		if firstResponse.Code != 200 {
			t.Fatalf("first page: %d %s", firstResponse.Code, firstResponse.Body.String())
		}
		var first response.KeyPage
		if err := json.Unmarshal(firstResponse.Body.Bytes(), &first); err != nil {
			t.Fatal(err)
		}
		if len(first.Items) != 1 || first.Items[0].Key != "/a" || !first.HasMore {
			t.Fatalf("unexpected first page: %+v", first)
		}
		if _, err := admin.Put(ctx, "/a/new", "must not appear in old snapshot"); err != nil {
			t.Fatal(err)
		}
		secondResponse := list("/a", first.NextCursor)
		if secondResponse.Code != 200 {
			t.Fatalf("second page: %d %s", secondResponse.Code, secondResponse.Body.String())
		}
		var second response.KeyPage
		if err := json.Unmarshal(secondResponse.Body.Bytes(), &second); err != nil {
			t.Fatal(err)
		}
		if len(second.Items) != 1 || second.Items[0].Key != "/a/child" || second.HasMore || second.Revision != first.Revision {
			t.Fatalf("inconsistent snapshot: %+v", second)
		}
		if w := list("/b", first.NextCursor); w.Code != 400 {
			t.Fatalf("changed query accepted: %d", w.Code)
		}
		if w := list("/a", first.NextCursor+"tamper"); w.Code != 400 {
			t.Fatalf("tampered cursor accepted: %d", w.Code)
		}
		revision, err := strconv.ParseInt(first.Revision, 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := admin.Compact(ctx, revision+1); err != nil {
			t.Fatal(err)
		}
		if w := list("/a", first.NextCursor); w.Code != 409 {
			t.Fatalf("compacted cursor: %d %s", w.Code, w.Body.String())
		}
	})
	t.Run("lease lifecycle authorization attachment and revocation", func(t *testing.T) {
		invoke := func(method, id, user, body string, action func(http.ResponseWriter, *http.Request)) *httptest.ResponseRecorder {
			r := httptest.NewRequest(method, "/api/v1/leases", strings.NewReader(body))
			r.Header.Set("Content-Type", "application/json")
			r = r.WithContext(request.WithMeta(ctx, request.RequestMeta{Backend: backend, User: user, Pass: password}))
			r = mux.SetURLVars(r, map[string]string{"id": id})
			w := httptest.NewRecorder()
			action(w, r)
			return w
		}
		if w := invoke("GET", "", "empty", "", handler.Leases); w.Code != 403 {
			t.Fatalf("non-admin listed leases: %d %s", w.Code, w.Body.String())
		}
		granted := invoke("POST", "", "root", `{"ttl":60}`, handler.Leases)
		if granted.Code != 200 {
			t.Fatalf("grant: %d %s", granted.Code, granted.Body.String())
		}
		var lease struct {
			ID string `json:"id"`
		}
		if err := json.Unmarshal(granted.Body.Bytes(), &lease); err != nil {
			t.Fatal(err)
		}
		id, err := strconv.ParseInt(lease.ID, 10, 64)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := admin.Put(ctx, "/lease-lifecycle", "temporary", clientv3.WithLease(clientv3.LeaseID(id))); err != nil {
			t.Fatal(err)
		}
		detail := invoke("GET", lease.ID, "root", "", handler.Lease)
		if detail.Code != 200 || !strings.Contains(detail.Body.String(), `"keyCount":1`) {
			t.Fatalf("detail: %d %s", detail.Code, detail.Body.String())
		}
		if w := invoke("POST", lease.ID, "root", "", handler.Lease); w.Code != 200 {
			t.Fatalf("renew: %d %s", w.Code, w.Body.String())
		}
		if w := invoke("DELETE", lease.ID, "root", `{"confirmation":"wrong"}`, handler.Lease); w.Code != 400 {
			t.Fatal("revoke accepted wrong confirmation")
		}
		if w := invoke("DELETE", lease.ID, "root", `{"confirmation":"`+lease.ID+`"}`, handler.Lease); w.Code != 204 {
			t.Fatalf("revoke: %d %s", w.Code, w.Body.String())
		}
		value, err := admin.Get(ctx, "/lease-lifecycle")
		if err != nil || value.Count != 0 {
			t.Fatalf("attached key survived revocation: %+v %v", value, err)
		}
		if w := invoke("GET", lease.ID, "root", "", handler.Lease); w.Code != 404 {
			t.Fatalf("expired lease: %d %s", w.Code, w.Body.String())
		}
	})
	t.Run("watch frames resume transactions without leaking values or permissions", func(t *testing.T) {
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			user := r.Header.Get("X-Test-User")
			if user == "" {
				user = "root"
			}
			r = r.WithContext(request.WithMeta(r.Context(), request.RequestMeta{Backend: backend, User: user, Pass: password}))
			handler.Watch(w, r)
		}))
		defer server.Close()
		client := &http.Client{Timeout: 10 * time.Second}
		open := func(after string) (*http.Response, *bufio.Reader) {
			query := url.Values{"key": {"/watch-test/"}, "mode": {"prefix"}, "afterRevision": {after}}
			response, err := client.Get(server.URL + "?" + query.Encode())
			if err != nil {
				t.Fatal(err)
			}
			if response.StatusCode != 200 {
				response.Body.Close()
				t.Fatalf("watch status: %d", response.StatusCode)
			}
			return response, bufio.NewReader(response.Body)
		}
		read := func(reader *bufio.Reader) (string, map[string]json.RawMessage) {
			kind, data := "", ""
			for {
				line, err := reader.ReadString('\n')
				if err != nil {
					t.Fatal(err)
				}
				if strings.HasPrefix(line, "event:") {
					kind = strings.TrimSpace(strings.TrimPrefix(line, "event:"))
				}
				if strings.HasPrefix(line, "data:") {
					data = strings.TrimSpace(strings.TrimPrefix(line, "data:"))
				}
				if line == "\n" {
					break
				}
			}
			var frame map[string]json.RawMessage
			if err := json.Unmarshal([]byte(data), &frame); err != nil {
				t.Fatal(err)
			}
			if strings.Contains(data, "secret-value") {
				t.Fatal("watch leaked a value without explicit opt-in")
			}
			return kind, frame
		}
		first, reader := open("0")
		defer first.Body.Close()
		if kind, _ := read(reader); kind != "ready" {
			t.Fatal("watch did not establish a baseline revision")
		}
		if _, err := admin.Txn(ctx).Then(clientv3.OpPut("/watch-test/a", "secret-value"), clientv3.OpPut("/watch-test/b", "secret-value")).Commit(); err != nil {
			t.Fatal(err)
		}
		kind, frame := read(reader)
		var events []changeEvent
		if err := json.Unmarshal(frame["events"], &events); err != nil {
			t.Fatal(err)
		}
		if kind != "changes" || len(events) != 2 || events[0].Revision != events[1].Revision {
			t.Fatalf("transaction split: %s %+v", kind, events)
		}
		var revision string
		if err := json.Unmarshal(frame["revision"], &revision); err != nil {
			t.Fatal(err)
		}
		_ = first.Body.Close()
		if _, err := admin.Put(ctx, "/watch-test/c", "secret-value"); err != nil {
			t.Fatal(err)
		}
		second, reader := open(revision)
		defer second.Body.Close()
		if kind, _ := read(reader); kind != "ready" {
			t.Fatal("resume missing ready frame")
		}
		kind, frame = read(reader)
		if err := json.Unmarshal(frame["events"], &events); err != nil {
			t.Fatal(err)
		}
		if kind != "changes" || len(events) != 1 || events[0].Key != "/watch-test/c" {
			t.Fatalf("resume skipped or repeated changes: %+v", events)
		}
		if _, err := admin.Delete(ctx, "/watch-test/c"); err != nil {
			t.Fatal(err)
		}
		kind, frame = read(reader)
		if err := json.Unmarshal(frame["events"], &events); err != nil {
			t.Fatal(err)
		}
		if kind != "changes" || len(events) != 1 || events[0].Type != "DELETE" {
			t.Fatalf("missing delete event: %+v", events)
		}
		_ = second.Body.Close()
		request, err := http.NewRequest("GET", server.URL+"?key=exact&mode=prefix", nil)
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("X-Test-User", "exact")
		denied, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		_ = denied.Body.Close()
		if denied.StatusCode != 403 {
			t.Fatalf("unauthorized watch started: %d", denied.StatusCode)
		}
		ticker := time.NewTicker(10 * time.Millisecond)
		defer ticker.Stop()
		deadline := time.NewTimer(2 * time.Second)
		defer deadline.Stop()
		for {
			active := features.Watch.Active()
			if active == 0 {
				break
			}
			select {
			case <-ticker.C:
			case <-deadline.C:
				t.Fatal("stopped watches retained resources")
			}
		}
	})
	t.Run("100k key first page benchmark", func(t *testing.T) {
		if os.Getenv("ETCD_TEST_LARGE") != "1" {
			t.Skip("set ETCD_TEST_LARGE=1 to seed 100k keys in the disposable cluster")
		}
		for start := 0; start < 100000; start += 100 {
			operations := make([]clientv3.Op, 0, 100)
			for index := start; index < start+100; index++ {
				operations = append(operations, clientv3.OpPut(fmt.Sprintf("/benchmark/%06d", index), "representative value"))
			}
			if _, err := admin.Txn(ctx).Then(operations...).Commit(); err != nil {
				t.Fatal(err)
			}
		}
		latencies := make([]time.Duration, 0, 20)
		for sample := 0; sample < 20; sample++ {
			r := httptest.NewRequest("GET", "/api/v1/keys?prefix=%2Fbenchmark%2F&limit=100", nil)
			r = r.WithContext(request.WithMeta(ctx, request.RequestMeta{Backend: backend, User: "root", Pass: password}))
			w := httptest.NewRecorder()
			start := time.Now()
			handler.ListKeys(w, r)
			latencies = append(latencies, time.Since(start))
			if w.Code != 200 {
				t.Fatalf("benchmark request: %d %s", w.Code, w.Body.String())
			}
			var page response.KeyPage
			if err := json.Unmarshal(w.Body.Bytes(), &page); err != nil {
				t.Fatal(err)
			}
			if len(page.Items) != 100 || !page.HasMore || w.Body.Len() > 64*1024 {
				t.Fatal("first-page work was not bounded")
			}
		}
		sort.Slice(latencies, func(i, j int) bool {
			return latencies[i] < latencies[j]
		})
		t.Logf("100k-key authenticated first page, 20 samples: p50=%s p95=%s", latencies[9], latencies[18])
	})
}
