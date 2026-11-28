package keyspace

import (
	"context"
	"errors"
	"testing"

	"go.etcd.io/etcd/api/v3/mvccpb"
	"go.etcd.io/etcd/api/v3/v3rpc/rpctypes"
	clientv3 "go.etcd.io/etcd/client/v3"
)

type historyKV struct {
	records   []*mvccpb.KeyValue
	compacted int64
	calls     []clientv3.Op
	failure   error
}

func (h *historyKV) Get(ctx context.Context, key string, opts ...clientv3.OpOption) (*clientv3.GetResponse, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	op := clientv3.OpGet(key, opts...)
	h.calls = append(h.calls, op)
	if h.failure != nil {
		return nil, h.failure
	}
	if op.Rev() > 0 && op.Rev() < h.compacted {
		return nil, rpctypes.ErrCompacted
	}
	var found *mvccpb.KeyValue
	for _, record := range h.records {
		if string(record.Key) == key && (op.Rev() == 0 || record.ModRevision <= op.Rev()) {
			found = record
		}
	}
	if found == nil {
		return &clientv3.GetResponse{}, nil
	}
	copy := &mvccpb.KeyValue{Key: found.Key, Value: found.Value, CreateRevision: found.CreateRevision, ModRevision: found.ModRevision, Version: found.Version, Lease: found.Lease}
	if op.IsKeysOnly() {
		copy.Value = nil
	}
	return &clientv3.GetResponse{Kvs: []*mvccpb.KeyValue{copy}}, nil
}
func historyRecord(revision, created, version int64, value string) *mvccpb.KeyValue {
	return &mvccpb.KeyValue{Key: []byte("/key"), Value: []byte(value), ModRevision: revision, CreateRevision: created, Version: version}
}

func TestHistorySkipsGlobalRevisionsAndPinsPages(t *testing.T) {
	kv := &historyKV{records: []*mvccpb.KeyValue{historyRecord(10, 10, 1, "one"), historyRecord(50, 10, 2, "two"), historyRecord(90, 10, 3, "current")}}
	first, err := ReadHistory(context.Background(), kv, "/key", 90, 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Items) != 1 || string(first.Items[0].Value) != "two" || first.NextBefore != 50 || !first.More || first.Revision != 90 {
		t.Fatalf("first: %+v", first)
	}
	kv.records = append(kv.records, historyRecord(100, 10, 4, "concurrent"))
	second, err := ReadHistory(context.Background(), kv, "/key", first.Revision, first.NextBefore, 1)
	if err != nil {
		t.Fatal(err)
	}
	if len(second.Items) != 1 || string(second.Items[0].Value) != "one" || second.More {
		t.Fatalf("second: %+v", second)
	}
	for _, op := range kv.calls {
		if string(op.KeyBytes()) != "/key" || len(op.RangeBytes()) != 0 || op.Limit() != 1 {
			t.Fatal("history issued a range or unbounded read")
		}
	}
	if kv.calls[1].Rev() != 89 || kv.calls[3].Rev() != 49 {
		t.Fatal("history scanned unrelated global revisions")
	}
}

func TestHistoryCompactionAndRecreationBoundaries(t *testing.T) {
	kv := &historyKV{records: []*mvccpb.KeyValue{historyRecord(10, 10, 1, "one"), historyRecord(50, 10, 2, "two"), historyRecord(90, 10, 3, "current")}, compacted: 60}
	page, err := ReadHistory(context.Background(), kv, "/key", 90, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 1 || !page.Compacted || page.More {
		t.Fatalf("compaction: %+v", page)
	}
	if _, err := ReadHistory(context.Background(), kv, "/key", 20, 0, 10); !errors.Is(err, rpctypes.ErrCompacted) {
		t.Fatal("compacted anchor not reported")
	}
	kv.compacted = 0
	kv.records = append(kv.records, historyRecord(120, 120, 1, "recreated"), historyRecord(150, 120, 2, "new current"))
	page, err = ReadHistory(context.Background(), kv, "/key", 150, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 1 || string(page.Items[0].Value) != "recreated" || page.More {
		t.Fatal("crossed deletion/recreation boundary")
	}
}

func TestHistoryPreservesEmptyBinaryAndLargeRevisions(t *testing.T) {
	const rev int64 = 9007199254740993
	kv := &historyKV{records: []*mvccpb.KeyValue{historyRecord(rev, rev, 1, ""), historyRecord(rev+2, rev, 2, "\xff\x00"), historyRecord(rev+5, rev, 3, "current")}}
	page, err := ReadHistory(context.Background(), kv, "/key", rev+5, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 2 || string(page.Items[0].Value) != "\xff\x00" || len(page.Items[1].Value) != 0 || page.Items[1].ModRevision != rev {
		t.Fatal("history altered stored bytes or revision precision")
	}
}

func TestHistoryBoundsAndFailures(t *testing.T) {
	kv := &historyKV{records: []*mvccpb.KeyValue{historyRecord(10, 10, 1, "first"), historyRecord(50, 10, 2, "current")}}
	for _, limit := range []int{0, 21} {
		if _, err := ReadHistory(context.Background(), kv, "/key", 50, 0, limit); !errors.Is(err, ErrInvalidHistory) {
			t.Fatal("accepted unbounded history limit")
		}
	}
	if _, err := ReadHistory(context.Background(), kv, "/key", 50, 51, 1); !errors.Is(err, ErrInvalidHistory) {
		t.Fatal("accepted a future continuation")
	}
	if _, err := ReadHistory(context.Background(), kv, "/missing", 0, 0, 1); !errors.Is(err, ErrHistoryNotFound) {
		t.Fatal("missing anchor not reported")
	}
	kv.failure = rpctypes.ErrPermissionDenied
	if _, err := ReadHistory(context.Background(), kv, "/key", 50, 0, 1); !errors.Is(err, rpctypes.ErrPermissionDenied) {
		t.Fatal("masked permission failure")
	}
	kv.failure = nil
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := ReadHistory(ctx, kv, "/key", 50, 0, 1); !errors.Is(err, context.Canceled) {
		t.Fatal("ignored cancellation")
	}
	kv.records[0].Value = make([]byte, MaxHistoryBytes+1)
	if _, err := ReadHistory(context.Background(), kv, "/key", 50, 0, 1); !errors.Is(err, ErrHistoryValueTooLarge) {
		t.Fatal("accepted oversized historical value")
	}
}

func TestHistoryBytePaginationDoesNotSkipValues(t *testing.T) {
	kv := &historyKV{records: []*mvccpb.KeyValue{historyRecord(10, 10, 1, ""), historyRecord(20, 10, 2, ""), historyRecord(30, 10, 3, "current")}}
	kv.records[0].Value = make([]byte, 3*1024*1024)
	kv.records[1].Value = make([]byte, 3*1024*1024)
	page, err := ReadHistory(context.Background(), kv, "/key", 30, 0, 10)
	if err != nil {
		t.Fatal(err)
	}
	if len(page.Items) != 1 || !page.More || page.NextBefore != 20 {
		t.Fatal("byte budget did not produce a safe continuation")
	}
	page, err = ReadHistory(context.Background(), kv, "/key", 30, page.NextBefore, 10)
	if err != nil || len(page.Items) != 1 || page.Items[0].ModRevision != 10 || page.More {
		t.Fatal("byte pagination skipped the older value")
	}
}
