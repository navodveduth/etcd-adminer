package keyspace

import (
	"context"
	"errors"

	"go.etcd.io/etcd/api/v3/mvccpb"
	"go.etcd.io/etcd/api/v3/v3rpc/rpctypes"
	clientv3 "go.etcd.io/etcd/client/v3"
)

const MaxHistoryItems = 20
const MaxHistoryBytes = 4 * 1024 * 1024

var ErrHistoryNotFound = errors.New("key did not exist at the requested history snapshot")
var ErrInvalidHistory = errors.New("invalid history query")
var ErrHistoryValueTooLarge = errors.New("historical value exceeds the history byte budget")

type HistoryGetter interface {
	Get(context.Context, string, ...clientv3.OpOption) (*clientv3.GetResponse, error)
}

type HistoryPage struct {
	Items      []*mvccpb.KeyValue
	Revision   int64
	NextBefore int64
	More       bool
	Compacted  bool
}

// ReadHistory walks only this exact key's current lifetime backwards, skipping
// unrelated global revisions. A snapshot pins pagination across concurrent writes.
// Authorization is enforced by the caller-authenticated client on every exact Get.
func ReadHistory(ctx context.Context, kv HistoryGetter, key string, snapshot, before int64, limit int) (*HistoryPage, error) {
	if key == "" || snapshot < 0 || before < 0 || limit < 1 || limit > MaxHistoryItems {
		return nil, ErrInvalidHistory
	}
	options := []clientv3.OpOption{clientv3.WithLimit(1), clientv3.WithKeysOnly()}
	if snapshot > 0 {
		options = append(options, clientv3.WithRev(snapshot))
	}
	anchor, err := kv.Get(ctx, key, options...)
	if err != nil {
		return nil, err
	}
	if len(anchor.Kvs) == 0 {
		return nil, ErrHistoryNotFound
	}
	current := anchor.Kvs[0]
	if string(current.Key) != key || current.CreateRevision < 1 || current.ModRevision < current.CreateRevision {
		return nil, ErrInvalidHistory
	}
	page := &HistoryPage{Items: make([]*mvccpb.KeyValue, 0), Revision: current.ModRevision}
	if before == 0 {
		before = current.ModRevision
	}
	if before > current.ModRevision {
		return nil, ErrInvalidHistory
	}
	bytes := 0
	for before > current.CreateRevision {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		if len(page.Items) == limit {
			page.More = true
			page.NextBefore = before
			return page, nil
		}
		result, err := kv.Get(ctx, key, clientv3.WithRev(before-1), clientv3.WithLimit(1))
		if errors.Is(err, rpctypes.ErrCompacted) {
			page.Compacted = true
			return page, nil
		}
		if err != nil {
			return nil, err
		}
		if len(result.Kvs) == 0 {
			return page, nil
		}
		item := result.Kvs[0]
		if string(item.Key) != key || item.CreateRevision != current.CreateRevision || item.ModRevision < current.CreateRevision || item.ModRevision >= before {
			return nil, ErrInvalidHistory
		}
		if len(item.Value) > MaxHistoryBytes {
			return nil, ErrHistoryValueTooLarge
		}
		if bytes+len(item.Value) > MaxHistoryBytes {
			page.More = true
			page.NextBefore = before
			return page, nil
		}
		bytes += len(item.Value)
		page.Items = append(page.Items, item)
		before = item.ModRevision
	}
	return page, nil
}
