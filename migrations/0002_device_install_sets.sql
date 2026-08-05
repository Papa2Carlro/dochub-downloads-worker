-- Device install-set (no Doc Hub accounts). Intent only — bits stay on CDN + local extract.
CREATE TABLE IF NOT EXISTS device_install_sets (
  machine_hash TEXT PRIMARY KEY NOT NULL,
  token_hash TEXT NOT NULL,
  body TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_device_install_sets_updated
  ON device_install_sets(updated_at);
