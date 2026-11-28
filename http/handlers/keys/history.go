package keys

import (
	"errors"
	"net/http"
	"strconv"
	"unicode/utf8"

	"github.com/srimaln91/etcd-adminer/etcd"
	"github.com/srimaln91/etcd-adminer/http/response"
	"github.com/srimaln91/etcd-adminer/internal/keyspace"
	"go.etcd.io/etcd/api/v3/v3rpc/rpctypes"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func (jh *Handler) History(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	query := r.URL.Query()
	key := query.Get("key")
	if key == "" || len(key) > 8192 || !utf8.ValidString(key) {
		response.WriteError(w, http.StatusBadRequest, "invalid_key", "an exact UTF-8 key of at most 8192 bytes is required")
		return
	}
	var snapshot, before int64
	for field, output := range map[string]*int64{"revision": &snapshot, "beforeRevision": &before} {
		if !query.Has(field) {
			continue
		}
		value := query.Get(field)
		parsed, err := strconv.ParseInt(value, 10, 64)
		if err != nil || parsed < 1 || strconv.FormatInt(parsed, 10) != value {
			response.WriteError(w, http.StatusBadRequest, "invalid_revision", "history revisions must be positive decimal int64 strings")
			return
		}
		*output = parsed
	}
	limit := 10
	if query.Has("limit") {
		parsed, err := strconv.Atoi(query.Get("limit"))
		if err != nil || parsed < 1 || parsed > keyspace.MaxHistoryItems {
			response.WriteError(w, http.StatusBadRequest, "invalid_limit", "history limit must be between 1 and 20")
			return
		}
		limit = parsed
	}
	// Bound the incoming RPC too, before allocating/decoding a potentially huge
	// value. Leave a small protobuf/key allowance above the raw-value page budget.
	client, ctx, cleanup, ok := jh.RequestClient(w, r, false, etcd.WithMaxReceiveBytes(keyspace.MaxHistoryBytes+64*1024))
	if !ok {
		return
	}
	defer cleanup()
	page, err := keyspace.ReadHistory(ctx, client.KV, key, snapshot, before, limit)
	if err != nil {
		switch {
		case errors.Is(err, keyspace.ErrHistoryNotFound):
			response.WriteError(w, http.StatusNotFound, "not_found", "key did not exist at this history snapshot")
		case errors.Is(err, keyspace.ErrInvalidHistory), errors.Is(err, rpctypes.ErrFutureRev):
			response.WriteError(w, http.StatusBadRequest, "invalid_revision", "history query does not match an available key snapshot")
		case errors.Is(err, keyspace.ErrHistoryValueTooLarge), status.Code(err) == codes.ResourceExhausted:
			response.WriteError(w, http.StatusRequestEntityTooLarge, "history_too_large", "a historical value exceeds the 4 MiB history page budget")
		default:
			response.WriteRPCError(w, err)
		}
		return
	}
	type item struct {
		Value         string `json:"value"`
		ValueEncoding string `json:"valueEncoding"`
		ModRevision   string `json:"modRevision"`
		Version       string `json:"version"`
		Lease         string `json:"lease"`
	}
	output := struct {
		Key                string `json:"key"`
		Revision           string `json:"revision"`
		Items              []item `json:"items"`
		HasMore            bool   `json:"hasMore"`
		NextBeforeRevision string `json:"nextBeforeRevision,omitempty"`
		Compacted          bool   `json:"compacted"`
	}{Key: key, Revision: strconv.FormatInt(page.Revision, 10), Items: make([]item, 0, len(page.Items)), HasMore: page.More, Compacted: page.Compacted}
	if page.More {
		output.NextBeforeRevision = strconv.FormatInt(page.NextBefore, 10)
	}
	for _, record := range page.Items {
		value, encoding := response.DisplayBytes(record.Value)
		output.Items = append(output.Items, item{Value: value, ValueEncoding: encoding, ModRevision: strconv.FormatInt(record.ModRevision, 10), Version: strconv.FormatInt(record.Version, 10), Lease: strconv.FormatInt(record.Lease, 10)})
	}
	response.WriteJSON(w, output)
}
