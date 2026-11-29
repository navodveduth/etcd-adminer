package handlerkit

import (
	"context"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/srimaln91/etcd-adminer/internal/audit"
	"go.etcd.io/etcd/api/v3/v3rpc/rpctypes"
)

func TestAuditCompletionUsesDetachedContextAndDoesNotMaskMutationResult(t *testing.T) {
	store, err := audit.Open(filepath.Join(t.TempDir(), "audit.sqlite"), 16)
	if err != nil {
		t.Fatal(err)
	}
	defer store.Close()
	intent := audit.Intent{BackendID: audit.BackendID("test", []string{"http://one:2379"}), Backend: "test", User: "writer", Action: "key.create", Targets: []audit.Target{audit.KeyTarget("/key", false)}}
	first, err := store.Begin(context.Background(), intent)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	r := httptest.NewRequest("PUT", "/api/keys", nil).WithContext(ctx)
	clients := &Clients{Audit: store}
	w := httptest.NewRecorder()
	clients.FinishAudit(w, r, first, audit.Result{Outcome: "committed", Revision: "9007199254740993", Affected: "1"})
	page, err := store.Query(context.Background(), audit.Filter{BackendID: intent.BackendID, Limit: 1})
	if err != nil || page.Items[0].Outcome != "committed" {
		t.Fatal("request cancellation discarded a completed mutation's audit outcome")
	}
	second, err := store.Begin(context.Background(), intent)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	w = httptest.NewRecorder()
	clients.FinishAudit(w, r, second, audit.Result{Outcome: "committed", Revision: "6"})
	if w.Header().Get("X-Audit-Warning") != "outcome_not_recorded" || w.Code != 200 {
		t.Fatal("audit finalization failure masked the acknowledged mutation")
	}
}

func TestAuditFailureDoesNotLabelUncertainWritesAsRejected(t *testing.T) {
	for _, tc := range []struct {
		err     error
		outcome string
	}{{context.DeadlineExceeded, "unknown"}, {context.Canceled, "unknown"}, {rpctypes.ErrPermissionDenied, "rejected"}, {rpctypes.ErrAuthFailed, "rejected"}} {
		if got := AuditFailure(tc.err); got.Outcome != tc.outcome {
			t.Fatalf("wrong audit outcome: %+v", got)
		}
	}
}
