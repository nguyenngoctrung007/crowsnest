// Schema DDL as an ordered migration list. `meta.schema_version` holds the number of applied migrations.
export const MIGRATIONS: readonly string[] = [
  `CREATE TABLE sessions (
    id TEXT PRIMARY KEY, agent_kind TEXT NOT NULL, agent_version TEXT, mode TEXT NOT NULL,
    cwd TEXT, workspace_id TEXT, name TEXT, entrypoint TEXT, pid INTEGER,
    status TEXT NOT NULL, status_source TEXT NOT NULL, waiting_reason TEXT,
    started_at INTEGER, last_activity_at INTEGER, ended_at INTEGER, model TEXT
  );
  CREATE TABLE jobs (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL, description TEXT, status TEXT NOT NULL,
    exit_code INTEGER, started_at INTEGER, ended_at INTEGER, output_ref TEXT
  );
  CREATE TABLE workspaces (
    id TEXT PRIMARY KEY, path TEXT NOT NULL, repo_root TEXT, remote_url TEXT, is_worktree INTEGER NOT NULL,
    branch TEXT, dirty INTEGER, ahead INTEGER, behind INTEGER, last_checked_at INTEGER
  );
  CREATE TABLE usage (
    message_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, job_id TEXT, model TEXT, timestamp INTEGER NOT NULL,
    input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, cache_creation_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL, thinking_tokens INTEGER NOT NULL
  );
  CREATE TABLE events (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL, job_id TEXT, timestamp INTEGER NOT NULL, type TEXT NOT NULL,
    tool_name TEXT, duration_ms INTEGER, snippet TEXT, detail_ref TEXT
  );
  CREATE TABLE cursors (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE INDEX idx_events_session_ts ON events(session_id, timestamp);
  CREATE INDEX idx_usage_ts ON usage(timestamp);
  CREATE INDEX idx_jobs_session ON jobs(session_id);`,
  'CREATE INDEX idx_usage_session ON usage(session_id); CREATE INDEX idx_usage_job ON usage(job_id);',
];
