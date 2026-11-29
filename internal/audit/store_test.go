package audit

import (
	"context"
	"encoding/base64"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

const (
	testUpdateOperationSQL = `UPDATE audit_operations SET actor='changed'`
	testDeleteOperationSQL = `DELETE FROM audit_operations`
	testUpdateOutcomeSQL   = `UPDATE audit_outcomes SET outcome='committed'`
	testDeleteTargetSQL    = `DELETE FROM audit_targets`
)

func openTestStore(t *testing.T) *Store {
	t.Helper()
	s, err := Open(filepath.Join(t.TempDir(), "audit.sqlite"), 16)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = s.Close()
	})
	return s
}
func testIntent(key string) Intent {
	return Intent{BackendID: BackendID("DEV", []string{"http://one:2379"}), Backend: "DEV", User: "writer", Action: "key.update", Peer: "192.0.2.10", Targets: []Target{KeyTarget(key, false)}}
}
func addEvent(t *testing.T, s *Store, intent Intent, result *Result) *Attempt {
	t.Helper()
	a, err := s.Begin(context.Background(), intent)
	if err != nil {
		t.Fatal(err)
	}
	if result != nil {
		if err := s.Complete(context.Background(), a, *result); err != nil {
			t.Fatal(err)
		}
	}
	return a
}
func readTestPage(t *testing.T, s *Store, filter Filter) *Page {
	t.Helper()
	p, err := s.Query(context.Background(), filter)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestAuditPersistsValueFreeIntentsAndOutcomes(t *testing.T) {
	path := filepath.Join(t.TempDir(), "audit ?#name.sqlite")
	s, err := Open(path, 16)
	if err != nil {
		t.Fatal(err)
	}
	intent := testIntent("/exact\nkey")
	addEvent(t, s, intent, &Result{Outcome: "committed", Revision: "9007199254740993", Affected: "1"})
	addEvent(t, s, testIntent("/interrupted"), nil)
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s, err = Open(path, 16)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	page := readTestPage(t, s, Filter{BackendID: intent.BackendID, Limit: 50})
	if len(page.Items) != 2 || page.Items[0].Outcome != "pending_or_unknown" || page.Items[1].Outcome != "committed" || page.Items[1].Revision != "9007199254740993" || page.Items[1].User != "writer" {
		t.Fatalf("reopened records: %+v", page.Items)
	}
	if page.Items[1].Targets[0] != intent.Targets[0] || page.Items[1].CompletedAt == "" {
		t.Fatal("lost exact metadata")
	}
	info, err := os.Stat(path)
	if err != nil || info.Mode().Perm() != 0600 {
		t.Fatal("database permissions are not private")
	}
	for _, query := range []string{testUpdateOperationSQL, testDeleteOperationSQL, testUpdateOutcomeSQL, testDeleteTargetSQL} {
		if _, err := s.db.Exec(query); err == nil {
			t.Fatal("append-only protection allowed a modification")
		}
	}
}

func TestAuditFiltersIsolationAndPagination(t *testing.T) {
	s := openTestStore(t)
	intent := testIntent("/one")
	first := addEvent(t, s, intent, &Result{Outcome: "committed", Revision: "5"})
	prefix := testIntent("/folder/")
	prefix.Action = "prefix.delete"
	prefix.Targets = []Target{KeyTarget("/folder/", true)}
	addEvent(t, s, prefix, &Result{Outcome: "committed", Revision: "6", Affected: "12"})
	addEvent(t, s, intent, &Result{Outcome: "conflict", Affected: "0"})
	other := intent
	other.BackendID = BackendID("OTHER", []string{"http://two:2379"})
	addEvent(t, s, other, nil)
	filter := Filter{BackendID: intent.BackendID, Limit: 2}
	page := readTestPage(t, s, filter)
	if len(page.Items) != 2 || !page.HasMore {
		t.Fatal("pagination/isolation failed")
	}
	filter.Before, _ = strconv.ParseInt(page.NextBeforeID, 10, 64)
	page = readTestPage(t, s, filter)
	if len(page.Items) != 1 || page.Items[0].ID != strconv.FormatInt(first.RowID, 10) || page.HasMore {
		t.Fatal("pagination skipped or crossed backends")
	}
	filter = Filter{BackendID: intent.BackendID, Limit: 50, KeyBase64: base64.StdEncoding.EncodeToString([]byte("/folder/child"))}
	page = readTestPage(t, s, filter)
	if len(page.Items) != 1 || page.Items[0].Action != "prefix.delete" {
		t.Fatal("key filter did not include prefix deletion")
	}
	filter.KeyBase64 = ""
	filter.User = "writer' OR 1=1 --"
	if len(readTestPage(t, s, filter).Items) != 0 {
		t.Fatal("filter values were not parameterized")
	}
	filter.User = "writer"
	filter.Outcome = "conflict"
	if len(readTestPage(t, s, filter).Items) != 1 {
		t.Fatal("outcome filter failed")
	}
	filter.Outcome = ""
	filter.From = time.Now().Add(time.Hour)
	if len(readTestPage(t, s, filter).Items) != 0 {
		t.Fatal("date filter failed")
	}
	if BackendID("DEV", []string{"b", "a"}) != BackendID("DEV", []string{"a", "b"}) {
		t.Fatal("endpoint order changes audit identity")
	}
}

func TestAuditBinaryTargetsValidationAndCompletion(t *testing.T) {
	s := openTestStore(t)
	intent := testIntent("\xff\x00\n")
	a := addEvent(t, s, intent, nil)
	if err := s.Complete(context.Background(), a, Result{Outcome: "unknown", Code: "timeout"}); err != nil {
		t.Fatal(err)
	}
	if err := s.Complete(context.Background(), a, Result{Outcome: "committed"}); err == nil {
		t.Fatal("outcome was overwritten")
	}
	filter := Filter{BackendID: intent.BackendID, KeyBase64: intent.Targets[0].KeyBase64, Limit: 50}
	page := readTestPage(t, s, filter)
	if len(page.Items) != 1 || page.Items[0].Targets[0] != intent.Targets[0] {
		t.Fatal("binary target changed")
	}
	for _, invalid := range []Result{{Outcome: "committed", Code: "raw-secret-value"}, {Outcome: "committed", Revision: "1.5"}, {Outcome: "something"}} {
		if err := s.Complete(context.Background(), a, invalid); err == nil {
			t.Fatal("accepted invalid audit result")
		}
	}
	intent.Targets = []Target{KeyTarget(strings.Repeat("x", MaxKeyBytes+1), false)}
	if _, err := s.Begin(context.Background(), intent); err == nil {
		t.Fatal("accepted unbounded target")
	}
	if _, err := s.Query(context.Background(), Filter{BackendID: intent.BackendID, Limit: 101}); err == nil {
		t.Fatal("accepted unbounded query")
	}
	if _, err := s.Query(context.Background(), Filter{BackendID: intent.BackendID, Limit: 1, KeyBase64: "bad!"}); err == nil {
		t.Fatal("accepted invalid key filter")
	}
}
