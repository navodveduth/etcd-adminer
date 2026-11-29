package audit

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"
)

func eventQuery(filter Filter) (string, []any, error) {
	if len(filter.BackendID) != 64 || filter.Limit < 1 || filter.Limit > 100 || filter.Before < 0 || len(filter.User) > 512 || len(filter.Action) > 64 || len(filter.Outcome) > 64 || (!filter.From.IsZero() && !filter.To.IsZero() && filter.From.After(filter.To)) {
		return "", nil, errors.New("invalid audit filter")
	}
	where := []string{filterBackendSQL}
	args := []any{filter.BackendID}
	if filter.Before > 0 {
		where = append(where, filterBeforeSQL)
		args = append(args, filter.Before)
	}
	if filter.User != "" {
		where = append(where, filterUserSQL)
		args = append(args, filter.User)
	}
	if filter.Action != "" {
		where = append(where, filterActionSQL)
		args = append(args, filter.Action)
	}
	if filter.Outcome != "" {
		where = append(where, filterOutcomeSQL)
		args = append(args, filter.Outcome)
	}
	if !filter.From.IsZero() {
		where = append(where, filterFromSQL)
		args = append(args, filter.From.UnixMicro())
	}
	if !filter.To.IsZero() {
		where = append(where, filterToSQL)
		args = append(args, filter.To.UnixMicro())
	}
	if filter.KeyBase64 != "" {
		key, err := base64.StdEncoding.DecodeString(filter.KeyBase64)
		if err != nil || len(key) == 0 || len(key) > MaxKeyBytes {
			return "", nil, errors.New("invalid audit key filter")
		}
		where = append(where, filterKeySQL)
		args = append(args, key, key)
	}
	args = append(args, filter.Limit+1)
	return fmt.Sprintf(selectEventsSQL, strings.Join(where, " AND ")), args, nil
}

func (s *Store) readEvents(ctx context.Context, query string, args []any) ([]Event, error) {
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var events []Event
	for rows.Next() {
		var event Event
		var id, started, finished int64
		if err := rows.Scan(&id, &event.OperationID, &started, &event.Backend, &event.User, &event.Action, &event.Peer, &finished, &event.Outcome, &event.Revision, &event.Affected, &event.Code); err != nil {
			return nil, err
		}
		event.ID = strconv.FormatInt(id, 10)
		event.Time = time.UnixMicro(started).UTC().Format(time.RFC3339Nano)
		if finished != 0 {
			event.CompletedAt = time.UnixMicro(finished).UTC().Format(time.RFC3339Nano)
		}
		events = append(events, event)
	}
	return events, rows.Err()
}

func (s *Store) readTargets(ctx context.Context, eventID string) ([]Target, error) {
	rows, err := s.db.QueryContext(ctx, selectTargetsSQL, eventID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	targets := make([]Target, 0)
	for rows.Next() {
		var key []byte
		var scope string
		if err := rows.Scan(&key, &scope); err != nil {
			return nil, err
		}
		targets = append(targets, Target{base64.StdEncoding.EncodeToString(key), scope})
	}
	return targets, rows.Err()
}

func (s *Store) Query(ctx context.Context, filter Filter) (*Page, error) {
	query, args, err := eventQuery(filter)
	if err != nil {
		return nil, err
	}
	// Finish reading operation rows before target queries: the store deliberately
	// serializes SQLite access through a single connection.
	candidates, err := s.readEvents(ctx, query, args)
	if err != nil {
		return nil, err
	}
	page := &Page{Items: make([]Event, 0)}
	bytes := 0
	for _, event := range candidates {
		if len(page.Items) == filter.Limit {
			page.HasMore = true
			break
		}
		event.Targets, err = s.readTargets(ctx, event.ID)
		if err != nil {
			return nil, err
		}
		encoded, err := json.Marshal(event)
		if err != nil {
			return nil, err
		}
		if bytes+len(encoded) > MaxPageBytes && len(page.Items) > 0 {
			page.HasMore = true
			break
		}
		bytes += len(encoded)
		page.Items = append(page.Items, event)
	}
	if page.HasMore {
		page.NextBeforeID = page.Items[len(page.Items)-1].ID
	}
	return page, nil
}
