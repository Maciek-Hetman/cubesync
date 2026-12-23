-- CubeSync schema for Cloudflare D1 (SQLite).
--
-- Conventions:
--   * UUIDs are lowercase 36-character text.
--   * Timestamps are fixed-width UTC text with microseconds
--     (YYYY-MM-DDTHH:MM:SS.ffffffZ), so text order is time order. See src/time.ts.
--   * Token hashes are lowercase hex SHA-256.

CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE CHECK (email = lower(email)),
    email_verified_at TEXT,
    user_role TEXT NOT NULL DEFAULT 'user' CHECK (user_role IN ('user', 'admin')),
    -- Optimistic lock that serializes one user's mutation syncs. See src/sync/service.ts.
    sync_revision INTEGER NOT NULL DEFAULT 0,
    -- Changes of this user with a lower change_id may have been pruned from change_log.
    pruned_before INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX users_created_at_idx ON users (created_at);

CREATE TABLE password_credentials (
    user_id TEXT PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    password_hash TEXT NOT NULL,
    updated_at TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE identities (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider IN ('google')),
    subject TEXT NOT NULL,
    email TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (provider, subject),
    UNIQUE (user_id, provider)
) WITHOUT ROWID;

CREATE TABLE refresh_tokens (
    id TEXT PRIMARY KEY,
    family_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX refresh_tokens_user_id_idx ON refresh_tokens (user_id);
CREATE INDEX refresh_tokens_family_id_idx ON refresh_tokens (family_id);
CREATE INDEX refresh_tokens_expires_at_idx ON refresh_tokens (expires_at);

CREATE TABLE one_time_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('verify_email', 'reset_password')),
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX one_time_tokens_user_kind_idx ON one_time_tokens (user_id, kind);
CREATE INDEX one_time_tokens_expires_at_idx ON one_time_tokens (expires_at);

CREATE TABLE devices (
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT '',
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    last_ack_cursor INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, id)
) WITHOUT ROWID;
CREATE INDEX devices_last_seen_at_idx ON devices (last_seen_at);

CREATE TABLE cube_sessions (
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    event TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('manual', 'automatic')),
    started_at TEXT NOT NULL,
    ended_at TEXT,
    archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    PRIMARY KEY (user_id, id)
) WITHOUT ROWID;
CREATE INDEX cube_sessions_history_idx ON cube_sessions (user_id, started_at, id);

CREATE TABLE solves (
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    session_id TEXT,
    duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
    penalty TEXT NOT NULL CHECK (penalty IN ('none', 'plus_two', 'dnf')),
    solved_at TEXT NOT NULL,
    scramble TEXT NOT NULL DEFAULT '',
    event TEXT NOT NULL,
    timing_device TEXT NOT NULL DEFAULT 'keyboard'
        CHECK (timing_device IN ('keyboard', 'external_timer', 'smart_cube')),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    updated_at TEXT NOT NULL,
    deleted_at TEXT,
    PRIMARY KEY (user_id, id),
    FOREIGN KEY (user_id, session_id) REFERENCES cube_sessions (user_id, id)
) WITHOUT ROWID;
CREATE INDEX solves_user_solved_at_idx ON solves (user_id, solved_at, id);
-- deleted_at lets the live-solve count per session be answered from the index alone.
CREATE INDEX solves_user_session_idx ON solves (user_id, session_id, solved_at, id, deleted_at);

CREATE TABLE processed_mutations (
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    device_id TEXT NOT NULL,
    mutation_id TEXT NOT NULL,
    outcome TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, device_id, mutation_id),
    FOREIGN KEY (user_id, device_id) REFERENCES devices (user_id, id) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX processed_mutations_created_at_idx ON processed_mutations (created_at);

-- AUTOINCREMENT matters: cursors handed to clients must never be reused, even
-- after retention prunes the newest rows or an account is deleted.
CREATE TABLE change_log (
    change_id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    entity_type TEXT NOT NULL CHECK (entity_type IN ('session', 'solve')),
    entity_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),
    version INTEGER NOT NULL,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX change_log_user_cursor_idx ON change_log (user_id, change_id);
-- Clients may still hold cursors from the former PostgreSQL server. Starting far
-- above them makes such a cursor recognizable: it precedes every change.
INSERT INTO sqlite_sequence (name, seq) VALUES ('change_log', 1000000000);

CREATE TABLE request_stats_hourly (
    bucket_hour TEXT NOT NULL,
    method TEXT NOT NULL,
    route TEXT NOT NULL,
    status_code INTEGER NOT NULL,
    request_count INTEGER NOT NULL DEFAULT 0 CHECK (request_count >= 0),
    total_duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (total_duration_ms >= 0),
    max_duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (max_duration_ms >= 0),
    PRIMARY KEY (bucket_hour, method, route, status_code)
) WITHOUT ROWID;

CREATE TABLE request_errors (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    user_id TEXT,
    method TEXT NOT NULL,
    route TEXT NOT NULL,
    status_code INTEGER NOT NULL,
    code TEXT NOT NULL,
    message TEXT NOT NULL
);
CREATE INDEX request_errors_created_at_idx ON request_errors (created_at, id);

-- Always empty. D1 has no interactive transactions, so a batch that depends on
-- an earlier read inserts here when its precondition no longer holds; the
-- failing CHECK aborts and rolls back the whole batch. See src/db.ts.
CREATE TABLE tx_guard (
    ok INTEGER NOT NULL CONSTRAINT tx_guard_failed CHECK (ok = 1)
);
