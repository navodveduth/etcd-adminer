package audit

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"sort"
	"time"
)

const (
	MaxTargets   = 50
	MaxKeyBytes  = 8192
	MaxPageBytes = 4 * 1024 * 1024
)

type Target struct {
	KeyBase64 string `json:"keyBase64"`
	Scope     string `json:"scope"`
}

func KeyTarget(key string, prefix bool) Target {
	scope := "key"
	if prefix {
		scope = "prefix"
	}
	return Target{base64.StdEncoding.EncodeToString([]byte(key)), scope}
}

func BackendID(name string, endpoints []string) string {
	sorted := append([]string(nil), endpoints...)
	sort.Strings(sorted)
	data, _ := json.Marshal(struct {
		Name      string
		Endpoints []string
	}{name, sorted})
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

type Intent struct {
	BackendID, Backend, User, Action, Peer string
	Targets                                []Target
}
type Attempt struct {
	RowID int64
	ID    string
}
type Result struct{ Outcome, Revision, Affected, Code string }
type Event struct {
	ID          string   `json:"id"`
	OperationID string   `json:"operationId"`
	Time        string   `json:"time"`
	CompletedAt string   `json:"completedAt,omitempty"`
	Backend     string   `json:"backend"`
	User        string   `json:"user"`
	Action      string   `json:"action"`
	Peer        string   `json:"peer"`
	Outcome     string   `json:"outcome"`
	Revision    string   `json:"revision,omitempty"`
	Affected    string   `json:"affected,omitempty"`
	Code        string   `json:"code,omitempty"`
	Targets     []Target `json:"targets"`
}
type Filter struct {
	BackendID, User, KeyBase64, Action, Outcome string
	From, To                                    time.Time
	Before                                      int64
	Limit                                       int
}
type Page struct {
	Items        []Event `json:"items"`
	HasMore      bool    `json:"hasMore"`
	NextBeforeID string  `json:"nextBeforeId,omitempty"`
}
