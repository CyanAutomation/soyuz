ALTER TABLE fleet_nodes ADD COLUMN last_heartbeat_at INTEGER
  CHECK (last_heartbeat_at IS NULL OR (typeof(last_heartbeat_at) = 'integer' AND last_heartbeat_at > 0));
ALTER TABLE fleet_nodes ADD COLUMN reported_active INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(reported_active) = 'integer' AND reported_active IN (0, 1));
ALTER TABLE fleet_nodes ADD COLUMN software_version TEXT
  CHECK (software_version IS NULL OR (length(software_version) BETWEEN 1 AND 128 AND software_version NOT GLOB '*[^A-Za-z0-9._+-]*'));
ALTER TABLE fleet_nodes ADD COLUMN architecture TEXT
  CHECK (architecture IS NULL OR (length(architecture) BETWEEN 1 AND 64 AND architecture NOT GLOB '*[^A-Za-z0-9._+-]*'));

CREATE INDEX fleet_nodes_heartbeat_idx
  ON fleet_nodes(last_heartbeat_at, node_id)
  WHERE last_heartbeat_at IS NOT NULL;

CREATE TABLE fleet_rotation_requests (
  node_id TEXT PRIMARY KEY NOT NULL REFERENCES fleet_nodes(node_id) ON DELETE CASCADE,
  generation INTEGER NOT NULL
    CHECK (typeof(generation) = 'integer' AND generation BETWEEN 2 AND 999999999),
  public_key TEXT NOT NULL UNIQUE
    CHECK (length(public_key) = 64 AND public_key NOT GLOB '*[^0-9a-f]*'),
  created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at > 0),
  expires_at INTEGER NOT NULL
    CHECK (typeof(expires_at) = 'integer' AND expires_at > created_at AND expires_at <= created_at + 600000)
);

CREATE INDEX fleet_rotation_requests_expiration_idx
  ON fleet_rotation_requests(expires_at, node_id);
