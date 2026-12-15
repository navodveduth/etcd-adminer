// Package audit stores value-free, append-only mutation intents and outcomes.
// SQLite and etcd cannot commit atomically: an intent without an outcome means
// pending/unknown, never evidence that a write succeeded or failed.
package audit

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"time"

	_ "modernc.org/sqlite"
)

type Store struct{ db *sql.DB }

const databasePageSize = 4096

func Open(path string, maxMiB int) (*Store, error) {
	if path == "" || path == ":memory:" || maxMiB < 16 || maxMiB > 16384 {
		return nil, errors.New("audit requires a persistent path and a 16–16384 MiB database limit")
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(filepath.Dir(abs), 0700); err != nil {
		return nil, err
	}
	file, err := os.OpenFile(abs, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if err := file.Close(); err != nil {
		return nil, err
	}
	if err := os.Chmod(abs, 0600); err != nil {
		return nil, err
	}
	u := url.URL{Scheme: "file", Path: abs}
	query := u.Query()
	maxPages := int64(maxMiB) * 1024 * 1024 / databasePageSize
	for _, pragma := range []string{busyTimeoutPragma, foreignKeysPragma, synchronousPragma, fmt.Sprintf(maxPageCountPragma, maxPages)} {
		query.Add("_pragma", pragma)
	}
	u.RawQuery = query.Encode()
	db, err := sql.Open("sqlite", u.String())
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(1)
	success := false
	defer func() {
		if !success {
			_ = db.Close()
		}
	}()
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := db.ExecContext(ctx, enableWALSQL); err != nil {
		return nil, err
	}
	var pageSize int64
	if err := db.QueryRowContext(ctx, pageSizeSQL).Scan(&pageSize); err != nil {
		return nil, err
	}
	if pageSize != databasePageSize {
		return nil, errors.New("unsupported audit database page size")
	}
	var effectiveLimit int64
	if err := db.QueryRowContext(ctx, fmt.Sprintf(maxPageCountSQL, maxPages)).Scan(&effectiveLimit); err != nil {
		return nil, err
	}
	if effectiveLimit > maxPages {
		return nil, errors.New("audit database already exceeds its configured size limit; back up and rotate it offline")
	}
	if _, err := db.ExecContext(ctx, schemaSQL); err != nil {
		return nil, err
	}
	success = true
	return &Store{db: db}, nil
}

func (s *Store) Close() error {
	return s.db.Close()
}
