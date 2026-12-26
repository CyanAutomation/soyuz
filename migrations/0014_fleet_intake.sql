CREATE TABLE run_intake_receipts (
  run_id TEXT PRIMARY KEY NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  queue_name TEXT NOT NULL CHECK (length(queue_name) BETWEEN 1 AND 128),
  received_at TEXT NOT NULL
);

CREATE INDEX run_intake_receipts_hash_idx
  ON run_intake_receipts(request_hash, received_at);

CREATE TABLE fleet_assignment_requests (
  node_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  request_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
  claim_callback_id TEXT NOT NULL UNIQUE,
  claim_expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (node_id, generation, request_id),
  UNIQUE (run_id, claim_callback_id)
);

CREATE INDEX fleet_assignment_requests_run_idx
  ON fleet_assignment_requests(run_id, created_at);

CREATE INDEX runs_active_worker_idx
  ON runs(worker_id, status)
  WHERE worker_id IS NOT NULL;
