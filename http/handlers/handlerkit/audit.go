package handlerkit

import (
	"context"
	"errors"
	"net"
	"net/http"
	"time"

	"github.com/srimaln91/etcd-adminer/http/request"
	"github.com/srimaln91/etcd-adminer/http/response"
	"github.com/srimaln91/etcd-adminer/internal/audit"
	"go.etcd.io/etcd/api/v3/v3rpc/rpctypes"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

// BeginAudit is called only after caller authentication and validation, and
// before submitting a mutation. When enabled, failure is fail-closed.
func (clients *Clients) BeginAudit(w http.ResponseWriter, r *http.Request, action string, targets []audit.Target) (*audit.Attempt, bool) {
	if clients.Audit == nil {
		return nil, true
	}
	meta, ok := request.Meta(r.Context())
	if !ok || meta.Backend == nil {
		response.WriteError(w, 500, "internal_error", "request metadata missing")
		return nil, false
	}
	peer, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		peer = r.RemoteAddr
	}
	if len(peer) > 256 {
		peer = "unavailable"
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	attempt, err := clients.Audit.Begin(ctx, audit.Intent{BackendID: audit.BackendID(meta.Backend.Name(), meta.Backend.Endpoints()), Backend: meta.Backend.Name(), User: meta.User, Action: action, Peer: peer, Targets: targets})
	if err != nil {
		if clients.Logger != nil {
			clients.Logger.Error(r.Context(), "audit intent could not be persisted; mutation not submitted")
		}
		response.WriteError(w, http.StatusServiceUnavailable, "audit_unavailable", "audit storage is unavailable; no mutation was submitted")
		return nil, false
	}
	w.Header().Set("X-Audit-Operation-ID", attempt.ID)
	return attempt, true
}

func (clients *Clients) FinishAudit(w http.ResponseWriter, r *http.Request, attempt *audit.Attempt, result audit.Result) {
	if attempt == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), 5*time.Second)
	defer cancel()
	if err := clients.Audit.Complete(ctx, attempt, result); err != nil {
		// Never turn an acknowledged etcd commit into a retry-inducing error.
		// The durable intent remains visible as pending/outcome unknown.
		w.Header().Set("X-Audit-Warning", "outcome_not_recorded")
		if clients.Logger != nil {
			clients.Logger.Error(ctx, "audit outcome not recorded; inspect durable intent before retrying", "operationId", attempt.ID)
		}
	}
}

func AuditFailure(err error) audit.Result {
	switch {
	case errors.Is(err, rpctypes.ErrAuthFailed), status.Code(err) == codes.Unauthenticated:
		return audit.Result{Outcome: "rejected", Code: "authentication_failed"}
	case errors.Is(err, rpctypes.ErrPermissionDenied), status.Code(err) == codes.PermissionDenied:
		return audit.Result{Outcome: "rejected", Code: "permission_denied"}
	case errors.Is(err, rpctypes.ErrLeaseNotFound):
		return audit.Result{Outcome: "rejected", Code: "lease_expired"}
	case status.Code(err) == codes.InvalidArgument:
		return audit.Result{Outcome: "rejected", Code: "invalid_request"}
	case errors.Is(err, context.Canceled), status.Code(err) == codes.Canceled:
		return audit.Result{Outcome: "unknown", Code: "cancelled"}
	case errors.Is(err, context.DeadlineExceeded), status.Code(err) == codes.DeadlineExceeded:
		return audit.Result{Outcome: "unknown", Code: "timeout"}
	default:
		return audit.Result{Outcome: "unknown", Code: "upstream_failure"}
	}
}
