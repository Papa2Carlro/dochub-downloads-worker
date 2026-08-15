-- User feedback / bug reports (ADR 0026 FeedbackReport). Ops UI later.
CREATE TABLE IF NOT EXISTS feedback_reports (
  id TEXT PRIMARY KEY NOT NULL,
  received_at TEXT NOT NULL,
  ip_hash TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL CHECK (source IN ('site', 'app')),
  kind TEXT NOT NULL CHECK (kind IN ('feedback', 'bug', 'license')),
  email TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',
  app_version TEXT NOT NULL DEFAULT '',
  locale TEXT NOT NULL DEFAULT '',
  schema_version INTEGER NOT NULL DEFAULT 1,
  has_dtj INTEGER NOT NULL DEFAULT 0,
  dtj_attach_mode TEXT,
  dtj_session_id TEXT,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new'
    CHECK (status IN ('new', 'seen', 'closed'))
);

CREATE INDEX IF NOT EXISTS idx_feedback_received
  ON feedback_reports(received_at DESC);

CREATE INDEX IF NOT EXISTS idx_feedback_status_received
  ON feedback_reports(status, received_at DESC);
