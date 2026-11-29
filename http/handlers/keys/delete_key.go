package keys

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/srimaln91/etcd-adminer/http/handlers/handlerkit"
	"github.com/srimaln91/etcd-adminer/http/request"
	"github.com/srimaln91/etcd-adminer/http/response"
	"github.com/srimaln91/etcd-adminer/internal/audit"
	clientv3 "go.etcd.io/etcd/client/v3"
)

func (jh *Handler) DeleteKey(w http.ResponseWriter, r *http.Request) {
	var body request.DeleteKeyRequest
	if err := request.DecodeJSON(w, r, &body); err != nil || body.Key == "" || (body.IsDirectory && strings.Trim(body.Key, "/") == "") {
		response.WriteError(w, 400, "invalid_request", "a non-empty, non-root deletion target is required")
		return
	}
	client, ctx, cleanup, ok := jh.RequestClient(w, r, false)
	if !ok {
		return
	}
	defer cleanup()
	target := body.Key
	action := "key.delete"
	var options []clientv3.OpOption
	if body.IsDirectory {
		action = "prefix.delete"
		if !strings.HasSuffix(target, "/") {
			target += "/"
		}
		options = []clientv3.OpOption{clientv3.WithPrefix()}
	}
	attempt, ok := jh.BeginAudit(w, r, action, []audit.Target{audit.KeyTarget(target, body.IsDirectory)})
	if !ok {
		return
	}
	result, err := client.Delete(ctx, target, options...)
	if err != nil {
		jh.FinishAudit(w, r, attempt, handlerkit.AuditFailure(err))
		response.WriteRPCError(w, err)
		return
	}
	outcome := "committed"
	if result.Deleted == 0 {
		outcome = "no_change"
	}
	jh.FinishAudit(w, r, attempt, audit.Result{Outcome: outcome, Revision: strconv.FormatInt(result.Header.Revision, 10), Affected: strconv.FormatInt(result.Deleted, 10)})
	response.WriteJSON(w, response.UpdateKeyResponse{Revision: result.Header.Revision})
}
