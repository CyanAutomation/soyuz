CREATE TABLE fleet_nodes (
  node_id TEXT PRIMARY KEY NOT NULL
    CHECK (length(node_id) BETWEEN 1 AND 64 AND node_id NOT GLOB '*[^A-Za-z0-9_-]*'),
  generation INTEGER NOT NULL
    CHECK (typeof(generation) = 'integer' AND generation BETWEEN 1 AND 999999999),
  public_key TEXT NOT NULL UNIQUE
    CHECK (length(public_key) = 64 AND public_key NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL
    CHECK (state IN ('pending', 'paused', 'enabled', 'draining', 'revoked', 'rejected')),
  capabilities TEXT NOT NULL DEFAULT '[]'
    CHECK (
      length(capabilities) <= 4096 AND json_valid(capabilities)
      AND json_type(capabilities) = 'array' AND json_array_length(capabilities) <= 32
    ),
  capacity INTEGER NOT NULL DEFAULT 0
    CHECK (typeof(capacity) = 'integer' AND capacity BETWEEN 0 AND 64),
  enrollment_expires_at INTEGER,
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at > 0),
  updated_at INTEGER NOT NULL CHECK (typeof(updated_at) = 'integer' AND updated_at >= created_at),
  CHECK (
    (state = 'pending' AND typeof(enrollment_expires_at) = 'integer' AND enrollment_expires_at > created_at
      AND enrollment_expires_at <= created_at + 600000)
    OR (state <> 'pending' AND enrollment_expires_at IS NULL)
  )
);

CREATE INDEX fleet_nodes_pending_expiration_idx
  ON fleet_nodes(enrollment_expires_at, node_id)
  WHERE state = 'pending';

CREATE TRIGGER fleet_nodes_capabilities_insert_guard
BEFORE INSERT ON fleet_nodes
WHEN EXISTS (SELECT 1 FROM json_each(NEW.capabilities) WHERE type <> 'text')
  OR EXISTS (SELECT 1 FROM json_each(NEW.capabilities) WHERE length(value) NOT BETWEEN 1 AND 64)
BEGIN
  SELECT RAISE(ABORT, 'fleet capabilities must be strings');
END;

CREATE TRIGGER fleet_nodes_capabilities_update_guard
BEFORE UPDATE OF capabilities ON fleet_nodes
WHEN EXISTS (SELECT 1 FROM json_each(NEW.capabilities) WHERE type <> 'text')
  OR EXISTS (SELECT 1 FROM json_each(NEW.capabilities) WHERE length(value) NOT BETWEEN 1 AND 64)
BEGIN
  SELECT RAISE(ABORT, 'fleet capabilities must be strings');
END;

CREATE TABLE fleet_nonces (
  node_id TEXT NOT NULL REFERENCES fleet_nodes(node_id) ON DELETE CASCADE,
  generation INTEGER NOT NULL
    CHECK (typeof(generation) = 'integer' AND generation BETWEEN 1 AND 999999999),
  nonce TEXT NOT NULL CHECK (length(nonce) = 32 AND nonce NOT GLOB '*[^0-9a-f]*'),
  expires_at INTEGER NOT NULL CHECK (typeof(expires_at) = 'integer' AND expires_at > 0),
  PRIMARY KEY (node_id, generation, nonce)
);

CREATE INDEX fleet_nonces_expiration_idx
  ON fleet_nonces(expires_at, node_id, generation);

CREATE TABLE fleet_audit (
  audit_id TEXT PRIMARY KEY NOT NULL CHECK (length(audit_id) BETWEEN 1 AND 128),
  node_id TEXT NOT NULL
    CHECK (length(node_id) BETWEEN 1 AND 64 AND node_id NOT GLOB '*[^A-Za-z0-9_-]*'),
  generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation BETWEEN 1 AND 999999999),
  action TEXT NOT NULL
    CHECK (action IN ('approve', 'reject', 'enable', 'pause', 'drain', 'revoke', 'rotate')),
  actor TEXT NOT NULL CHECK (length(actor) BETWEEN 1 AND 200),
  key_fingerprint TEXT NOT NULL CHECK (length(key_fingerprint) = 64 AND key_fingerprint NOT GLOB '*[^0-9a-f]*'),
  occurred_at INTEGER NOT NULL CHECK (typeof(occurred_at) = 'integer' AND occurred_at > 0),
  details_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(details_json) AND json_type(details_json) = 'object')
);

CREATE INDEX fleet_audit_node_time_idx
  ON fleet_audit(node_id, occurred_at, audit_id);

CREATE INDEX fleet_audit_retention_idx
  ON fleet_audit(occurred_at, audit_id);

CREATE TRIGGER fleet_audit_no_update
BEFORE UPDATE ON fleet_audit
BEGIN
  SELECT RAISE(ABORT, 'fleet audit is append-only');
END;

CREATE TRIGGER fleet_audit_retention_delete_guard
BEFORE DELETE ON fleet_audit
WHEN OLD.occurred_at > CAST(strftime('%s', 'now') AS INTEGER) * 1000 - 7776000000
BEGIN
  SELECT RAISE(ABORT, 'fleet audit is retained for 90 days');
END;
