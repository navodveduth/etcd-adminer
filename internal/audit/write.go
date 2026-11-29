package audit

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"strconv"
	"time"
)

func validateIntent(intent Intent) ([][]byte, error) {
	if len(intent.BackendID) != 64 || intent.Backend == "" || intent.User == "" || len(intent.Backend) > 512 || len(intent.User) > 512 || len(intent.Action) > 64 || len(intent.Peer) > 256 || len(intent.Targets) < 1 || len(intent.Targets) > MaxTargets {
		return nil, errors.New("invalid audit intent")
	}
	switch intent.Action {
	case "key.create", "key.update", "key.delete", "prefix.delete", "keys.import_create", "keys.import_overwrite", "keys.delete", "lease.revoke":
	default:
		return nil, errors.New("invalid audit action")
	}
	keys := make([][]byte, len(intent.Targets))
	for index, target := range intent.Targets {
		key, err := base64.StdEncoding.DecodeString(target.KeyBase64)
		if err != nil || len(key) < 1 || len(key) > MaxKeyBytes || (target.Scope != "key" && target.Scope != "prefix" && target.Scope != "lease") {
			return nil, errors.New("invalid audit target")
		}
		keys[index] = key
	}
	return keys, nil
}

func (s *Store) Begin(ctx context.Context, intent Intent) (*Attempt, error) {
	keys, err := validateIntent(intent)
	if err != nil {
		return nil, err
	}
	var random [16]byte
	if _, err := rand.Read(random[:]); err != nil {
		return nil, err
	}
	id := hex.EncodeToString(random[:])
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	result, err := tx.ExecContext(ctx, insertOperationSQL, id, time.Now().UTC().UnixMicro(), intent.BackendID, intent.Backend, intent.User, intent.Action, intent.Peer)
	if err != nil {
		return nil, err
	}
	rowID, err := result.LastInsertId()
	if err != nil {
		return nil, err
	}
	for index, target := range intent.Targets {
		if _, err := tx.ExecContext(ctx, insertTargetSQL, rowID, index, keys[index], target.Scope); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &Attempt{RowID: rowID, ID: id}, nil
}

func validateResult(result Result) error {
	switch result.Outcome {
	case "committed", "no_change", "conflict", "rejected", "unknown":
	default:
		return errors.New("invalid audit outcome")
	}
	for _, number := range []string{result.Revision, result.Affected} {
		if number == "" {
			continue
		}
		n, err := strconv.ParseInt(number, 10, 64)
		if err != nil || n < 0 || strconv.FormatInt(n, 10) != number {
			return errors.New("invalid audit result number")
		}
	}
	switch result.Code {
	case "", "permission_denied", "authentication_failed", "invalid_request", "lease_expired", "cancelled", "timeout", "upstream_failure":
		return nil
	default:
		return errors.New("invalid audit result code")
	}
}

func (s *Store) Complete(ctx context.Context, attempt *Attempt, result Result) error {
	if attempt == nil || attempt.RowID < 1 {
		return errors.New("invalid audit operation")
	}
	if err := validateResult(result); err != nil {
		return err
	}
	completed, err := s.db.ExecContext(ctx, insertOutcomeSQL, time.Now().UTC().UnixMicro(), result.Outcome, result.Revision, result.Affected, result.Code, attempt.RowID, attempt.ID)
	if err != nil {
		return err
	}
	count, err := completed.RowsAffected()
	if err != nil {
		return err
	}
	if count != 1 {
		return errors.New("audit intent not found")
	}
	return nil
}
