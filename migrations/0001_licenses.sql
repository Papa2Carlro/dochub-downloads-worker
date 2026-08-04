-- Pack license keys + machine seats (ADR 0024 draft)
CREATE TABLE IF NOT EXISTS licenses (
  key TEXT PRIMARY KEY NOT NULL,
  pack_id TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  seats INTEGER NOT NULL DEFAULT 2,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  gumroad_sale_id TEXT,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_licenses_sale
  ON licenses(gumroad_sale_id)
  WHERE gumroad_sale_id IS NOT NULL AND gumroad_sale_id != '';

CREATE INDEX IF NOT EXISTS idx_licenses_pack ON licenses(pack_id);

CREATE TABLE IF NOT EXISTS activations (
  key TEXT NOT NULL REFERENCES licenses(key) ON DELETE CASCADE,
  machine_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'deactivated')),
  activated_at TEXT NOT NULL,
  deactivated_at TEXT,
  PRIMARY KEY (key, machine_hash)
);

CREATE INDEX IF NOT EXISTS idx_activations_key_status
  ON activations(key, status);
