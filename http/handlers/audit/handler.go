package audit

import (
	"encoding/base64"
	"net/http"
	"strconv"
	"time"

	"github.com/srimaln91/etcd-adminer/http/handlers/handlerkit"
	"github.com/srimaln91/etcd-adminer/http/request"
	"github.com/srimaln91/etcd-adminer/http/response"
	store "github.com/srimaln91/etcd-adminer/internal/audit"
)

type Handler struct{ *handlerkit.Clients }

func (h *Handler) List(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	// Always verify the root role against this request's actual etcd caller,
	// including when auditing is disabled. UI hints are not authorization.
	_, ctx, cleanup, ok := h.RequestClient(w, r, true)
	if !ok {
		return
	}
	defer cleanup()
	if h.Audit == nil {
		response.WriteJSON(w, struct {
			Enabled bool          `json:"enabled"`
			Items   []store.Event `json:"items"`
			HasMore bool          `json:"hasMore"`
		}{Items: []store.Event{}})
		return
	}
	meta, _ := request.Meta(r.Context())
	q := r.URL.Query()
	filter := store.Filter{BackendID: store.BackendID(meta.Backend.Name(), meta.Backend.Endpoints()), User: q.Get("user"), Action: q.Get("action"), Outcome: q.Get("outcome"), KeyBase64: q.Get("keyBase64"), Limit: 50}
	invalid := func() {
		response.WriteError(w, 400, "invalid_audit_filter", "use bounded filters, positive decimal IDs/limits and RFC3339 dates")
	}
	if q.Has("key") {
		if filter.KeyBase64 != "" || q.Get("key") == "" {
			invalid()
			return
		}
		filter.KeyBase64 = base64.StdEncoding.EncodeToString([]byte(q.Get("key")))
	}
	if q.Has("beforeId") {
		n, err := strconv.ParseInt(q.Get("beforeId"), 10, 64)
		if err != nil || n < 1 || strconv.FormatInt(n, 10) != q.Get("beforeId") {
			invalid()
			return
		}
		filter.Before = n
	}
	if q.Has("limit") {
		n, err := strconv.Atoi(q.Get("limit"))
		if err != nil || n < 1 || n > 100 {
			invalid()
			return
		}
		filter.Limit = n
	}
	for name, destination := range map[string]*time.Time{"from": &filter.From, "to": &filter.To} {
		if q.Has(name) {
			parsed, err := time.Parse(time.RFC3339Nano, q.Get(name))
			if err != nil {
				invalid()
				return
			}
			*destination = parsed.UTC()
		}
	}
	if len(filter.User) > 512 || len(filter.Action) > 64 || len(filter.Outcome) > 64 || (!filter.From.IsZero() && !filter.To.IsZero() && filter.From.After(filter.To)) {
		invalid()
		return
	}
	if filter.KeyBase64 != "" {
		decoded, err := base64.StdEncoding.DecodeString(filter.KeyBase64)
		if err != nil || len(decoded) == 0 || len(decoded) > store.MaxKeyBytes {
			invalid()
			return
		}
	}
	page, err := h.Audit.Query(ctx, filter)
	if err != nil {
		response.WriteError(w, 503, "audit_unavailable", "audit records are temporarily unavailable")
		return
	}
	response.WriteJSON(w, struct {
		Enabled bool `json:"enabled"`
		*store.Page
	}{true, page})
}
