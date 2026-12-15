package audit

// Keep SQL centralized. Only fixed predicate constants are composed into the
// list query; all caller-supplied filter values remain bound parameters.
const (
	busyTimeoutPragma  = `busy_timeout(5000)`
	foreignKeysPragma  = `foreign_keys(ON)`
	synchronousPragma  = `synchronous(FULL)`
	maxPageCountPragma = `max_page_count(%d)`
	enableWALSQL       = `PRAGMA journal_mode=WAL`
	pageSizeSQL        = `PRAGMA page_size`
	maxPageCountSQL    = `PRAGMA max_page_count=%d`
	insertOperationSQL = `
INSERT INTO audit_operations (operation_id, started_us, backend_id, backend, actor, action, peer)
VALUES (?, ?, ?, ?, ?, ?, ?)`
	insertTargetSQL = `
INSERT INTO audit_targets (operation_id, ordinal, key, scope)
VALUES (?, ?, ?, ?)`
	insertOutcomeSQL = `
INSERT INTO audit_outcomes (operation_id, finished_us, outcome, revision, affected, code)
SELECT id, ?, ?, ?, ?, ? FROM audit_operations WHERE id = ? AND operation_id = ?`
	selectEventsSQL = `
SELECT o.id, o.operation_id, o.started_us, o.backend, o.actor, o.action, o.peer,
       COALESCE(r.finished_us, 0), COALESCE(r.outcome, 'pending_or_unknown'),
       COALESCE(r.revision, ''), COALESCE(r.affected, ''), COALESCE(r.code, '')
FROM audit_operations o
LEFT JOIN audit_outcomes r ON r.operation_id = o.id
WHERE %s
ORDER BY o.id DESC
LIMIT ?`
	selectTargetsSQL = `
SELECT key, scope FROM audit_targets WHERE operation_id = ? ORDER BY ordinal LIMIT 50`
	filterBackendSQL = `o.backend_id = ?`
	filterBeforeSQL  = `o.id < ?`
	filterUserSQL    = `o.actor = ?`
	filterActionSQL  = `o.action = ?`
	filterOutcomeSQL = `COALESCE(r.outcome, 'pending_or_unknown') = ?`
	filterFromSQL    = `o.started_us >= ?`
	filterToSQL      = `o.started_us <= ?`
	filterKeySQL     = `EXISTS (
 SELECT 1 FROM audit_targets t WHERE t.operation_id = o.id
 AND ((t.scope = 'key' AND t.key = ?)
   OR (t.scope = 'prefix' AND substr(?, 1, length(t.key)) = t.key))
)`
	schemaSQL = `
CREATE TABLE IF NOT EXISTS audit_operations (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 operation_id TEXT NOT NULL UNIQUE,
 started_us INTEGER NOT NULL,
 backend_id TEXT NOT NULL,
 backend TEXT NOT NULL,
 actor TEXT NOT NULL,
 action TEXT NOT NULL,
 peer TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS audit_targets (
 operation_id INTEGER NOT NULL REFERENCES audit_operations(id),
 ordinal INTEGER NOT NULL,
 key BLOB NOT NULL,
 scope TEXT NOT NULL CHECK(scope IN ('key', 'prefix', 'lease')),
 PRIMARY KEY(operation_id, ordinal)
);
CREATE TABLE IF NOT EXISTS audit_outcomes (
 operation_id INTEGER PRIMARY KEY REFERENCES audit_operations(id),
 finished_us INTEGER NOT NULL,
 outcome TEXT NOT NULL CHECK(outcome IN ('committed', 'no_change', 'conflict', 'rejected', 'unknown')),
 revision TEXT NOT NULL,
 affected TEXT NOT NULL,
 code TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_backend_id ON audit_operations(backend_id, id DESC);
CREATE INDEX IF NOT EXISTS audit_actor ON audit_operations(backend_id, actor, id DESC);
CREATE INDEX IF NOT EXISTS audit_time ON audit_operations(backend_id, started_us);
CREATE INDEX IF NOT EXISTS audit_target_key ON audit_targets(key, operation_id);
CREATE TRIGGER IF NOT EXISTS audit_operations_no_update BEFORE UPDATE ON audit_operations
 BEGIN SELECT RAISE(ABORT, 'append-only audit'); END;
CREATE TRIGGER IF NOT EXISTS audit_operations_no_delete BEFORE DELETE ON audit_operations
 BEGIN SELECT RAISE(ABORT, 'append-only audit'); END;
CREATE TRIGGER IF NOT EXISTS audit_targets_no_update BEFORE UPDATE ON audit_targets
 BEGIN SELECT RAISE(ABORT, 'append-only audit'); END;
CREATE TRIGGER IF NOT EXISTS audit_targets_no_delete BEFORE DELETE ON audit_targets
 BEGIN SELECT RAISE(ABORT, 'append-only audit'); END;
CREATE TRIGGER IF NOT EXISTS audit_outcomes_no_update BEFORE UPDATE ON audit_outcomes
 BEGIN SELECT RAISE(ABORT, 'append-only audit'); END;
CREATE TRIGGER IF NOT EXISTS audit_outcomes_no_delete BEFORE DELETE ON audit_outcomes
 BEGIN SELECT RAISE(ABORT, 'append-only audit'); END;`
)
