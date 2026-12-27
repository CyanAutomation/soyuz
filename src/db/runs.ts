import type { RunRequest } from "../contracts/run-request";
import { CONTRACT_VERSION } from "../contracts/queue-message";
import { canTransition, type RunStatus } from "../domain/run-state-machine";
import { stableStringify } from "../lib/canonical-json";
import { DEFAULT_RUN_PAGE_SIZE, RETENTION_POLICY_VERSION, retentionExpiry } from "../persistence/retention-policy";

/** Default page size; display pagination is independent from storage retention. */

export interface RunRow {
  id: string;
  display_id: string;
  contract_version: string;
  repo_url: string;
  git_ref: string;
  project_name: string | null;
  status: RunStatus;
  stage: string | null;
  task_mode: "patch" | "inspect";
  publish_mode: "auto" | "none" | "branch" | "pr";
  request_json: string;
  request_redacted_at?: string | null;
  persistence_schema_version: number;
  retention_policy_version: number;
  expires_at: string;
  artifact_delivery_status: "not_reported" | "complete" | "partial" | "failed";
  request_hash: string;
  result_json: string | null;
  outcome_summary_json: string | null;
  created_at: string;
  queued_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  updated_at: string;
  worker_id: string | null;
  claim_expires_at: string | null;
  exit_code: number | null;
  failure_class: string | null;
  failure_message: string | null;
  cancel_requested_at: string | null;
  idempotency_key: string | null;
  origin_type: string;
  origin_id: string;
  retry_of: string | null;
  correlation_id: string;
  request_id: string;
  admission_attempts: number;
  admission_last_attempt_at: string | null;
  last_heartbeat_at: string | null;
  operational_health: "unknown" | "healthy" | "suspect_stalled";
  /** Event ID of the currently valid claim attempt, derived from append-only run_events. */
  claim_callback_id?: string | null;
}

export interface RunEventRow {
  sequence: number;
  run_id: string;
  contract_version: string;
  event_id: string;
  type: string;
  worker_id: string | null;
  stage: string | null;
  step: string | null;
  occurred_at: string;
  recorded_at: string;
  payload_json: string;
}

export interface RunEventInput {
  eventId: string;
  type: string;
  workerId?: string | null;
  claimCallbackId?: string;
  stage?: string | null;
  step?: string | null;
  occurredAt: string;
  recordedAt: string;
  payload: Record<string, unknown>;
}

export type RunPatch = Partial<Pick<RunRow,
  | "stage"
  | "queued_at"
  | "started_at"
  | "completed_at"
  | "worker_id"
  | "claim_expires_at"
  | "exit_code"
  | "failure_class"
  | "failure_message"
  | "cancel_requested_at"
  | "result_json"
  | "outcome_summary_json"
  | "admission_attempts"
  | "admission_last_attempt_at"
  | "last_heartbeat_at"
  | "operational_health"
>>;

const RUN_PATCH_COLUMNS: ReadonlySet<keyof RunPatch> = new Set([
  "stage",
  "queued_at",
  "started_at",
  "completed_at",
  "worker_id",
  "claim_expires_at",
  "exit_code",
  "failure_class",
  "failure_message",
  "cancel_requested_at",
  "result_json",
  "outcome_summary_json",
  "admission_attempts",
  "admission_last_attempt_at",
  "last_heartbeat_at",
  "operational_health",
]);

export class RunNotFoundError extends Error {}

export class RunTransitionError extends Error {
  constructor(readonly current: RunStatus, readonly requested: RunStatus) {
    super(`Cannot transition run from ${current} to ${requested}`);
  }
}

export class RunEventLimitError extends Error {
  constructor(readonly cause: unknown) {
    super("Run event limit reached");
    this.name = "RunEventLimitError";
  }
}

export class RunEventError extends Error {
  constructor(readonly code: "WORKER_MISMATCH" | "RUN_NOT_ACTIVE" | "RUN_RETENTION_EXPIRED" | "EVENT_ID_REUSED" | "CLAIM_EXPIRED" | "STALE_CLAIM", message: string) {
    super(message);
  }
}

export async function getRun(db: D1Database, id: string): Promise<RunRow | null> {
  return db.prepare(`
    SELECT runs.*,
      (SELECT event_id FROM run_events
       WHERE run_id = runs.id AND type = 'run.claimed'
       ORDER BY sequence DESC LIMIT 1) AS claim_callback_id
    FROM runs WHERE id = ? AND expires_at > ?
  `).bind(id, new Date().toISOString()).first<RunRow>();
}

/** Read a canonical run for mutation guards, including records past their retention deadline. */
export async function getRunIncludingExpired(db: D1Database, id: string): Promise<RunRow | null> {
  return db.prepare(`
    SELECT runs.*,
      (SELECT event_id FROM run_events
       WHERE run_id = runs.id AND type = 'run.claimed'
       ORDER BY sequence DESC LIMIT 1) AS claim_callback_id
    FROM runs WHERE id = ?
  `).bind(id).first<RunRow>();
}

/** Read a run only while its canonical creation-anchored retention window is open. */
export async function getRetainedRun(db: D1Database, id: string): Promise<RunRow | null> {
  return db.prepare(`
    SELECT runs.*,
      (SELECT event_id FROM run_events
       WHERE run_id = runs.id AND type = 'run.claimed'
       ORDER BY sequence DESC LIMIT 1) AS claim_callback_id
    FROM runs WHERE id = ? AND expires_at > ?
  `).bind(id, new Date().toISOString()).first<RunRow>();
}

export async function isRunRetained(db: D1Database, id: string): Promise<boolean> {
  const row = await db.prepare(`
    SELECT 1 AS retained FROM runs
    WHERE id = ? AND expires_at > ?
  `).bind(id, new Date().toISOString()).first<{ retained: number }>();
  return row !== null;
}

export interface RunIdempotencyRecord {
  run_id: string;
  request_hash: string;
}

export async function getRunIdempotencyRecord(
  db: D1Database,
  key: string,
  originType = "api_client",
  originId = "client-api",
): Promise<RunIdempotencyRecord | null> {
  return db.prepare(`
    SELECT run_id, request_hash FROM run_idempotency_keys
    WHERE origin_type = ? AND origin_id = ? AND idempotency_key = ? AND expires_at > ?
  `).bind(originType, originId, key, new Date().toISOString()).first<RunIdempotencyRecord>();
}

export async function insertRun(
  db: D1Database,
  input: {
    id: string;
    request: RunRequest;
    requestHash: string;
    idempotencyKey: string | null;
    originType?: string;
    originId?: string;
    retryOf?: string | null;
    correlationId: string;
    requestId: string;
    createdAt: string;
  },
): Promise<void> {
  const {
    id, request, requestHash, idempotencyKey,
    originType = "api_client", originId = "client-api", retryOf,
    correlationId, requestId, createdAt,
  } = input;
  const initialEvent: RunEventInput = {
    eventId: "system:admission:started",
    type: "run.admitting",
    occurredAt: createdAt,
    recordedAt: createdAt,
    payload: { status: "admitting" },
  };

  const statements = [
    db.prepare(`
      INSERT INTO runs (
        id, contract_version, repo_url, git_ref, project_name, status, task_mode,
        publish_mode, request_json, request_hash, created_at, updated_at, expires_at,
        persistence_schema_version, retention_policy_version,
        idempotency_key, origin_type, origin_id, retry_of, correlation_id, request_id, admission_attempts,
        admission_last_attempt_at
      ) VALUES (?, ?, ?, ?, ?, 'admitting', ?, ?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?, ?, ?, ?, 1, ?)
    `).bind(
      id,
      CONTRACT_VERSION,
      request.repoUrl,
      request.ref,
      request.projectName ?? null,
      request.taskMode,
      request.publishMode,
      stableStringify(request),
      requestHash,
      createdAt,
      createdAt,
      retentionExpiry(createdAt),
      idempotencyKey,
      originType,
      originId,
      retryOf ?? null,
      correlationId,
      requestId,
      createdAt,
    ),
    eventStatement(db, id, initialEvent),
  ];
  if (idempotencyKey) {
    statements.push(db.prepare(`
      INSERT INTO run_idempotency_keys (
        origin_type, origin_id, idempotency_key, request_hash, run_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?)
    `).bind(originType, originId, idempotencyKey, requestHash, id, createdAt));
  }
  await db.batch(statements);
}

export async function transitionRun(
  db: D1Database,
  id: string,
  to: RunStatus,
  patch: RunPatch,
  event: RunEventInput,
  guard?: { claimOwner?: string; claimNotExpiredAt?: string; claimCallbackId?: string; expectedStatus?: RunStatus },
): Promise<RunRow> {
  const current = await getRunIncludingExpired(db, id);
  if (!current) throw new RunNotFoundError(`Run ${id} was not found`);
  assertRunWithinRetention(current);
  assertTransitionGuards(current, to, guard);
  if (current.status === to) return current;
  if (!canTransition(current.status, to)) throw new RunTransitionError(current.status, to);

  let results: D1Result[];
  try {
    results = await db.batch([
      transitionUpdateStatement(db, id, to, patch, event, current.status, guard),
      eventStatement(db, id, event, to, true),
    ]);
  } catch (error) {
    if (isRunEventLimitD1Error(error)) throw new RunEventLimitError(error);
    throw error;
  }
  return readTransitionResult(db, id, to, guard, Number(results[0]?.meta?.changes ?? 0));
}

function isRunEventLimitD1Error(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return /(?:^|:\s*)RUN_EVENT_LIMIT_REACHED(?::|$)/.test(error.message);
}

function assertTransitionGuards(
  current: RunRow,
  to: RunStatus,
  guard?: { claimOwner?: string; claimNotExpiredAt?: string; claimCallbackId?: string; expectedStatus?: RunStatus },
): void {
  if (guard?.expectedStatus && current.status !== guard.expectedStatus) throw new RunTransitionError(current.status, to);
  if (guard?.claimCallbackId && current.claim_callback_id !== guard.claimCallbackId) {
    throw new RunEventError("STALE_CLAIM", "Worker claim was superseded by a newer execution attempt");
  }
}

function transitionUpdateStatement(
  db: D1Database,
  id: string,
  to: RunStatus,
  patch: RunPatch,
  event: RunEventInput,
  currentStatus: RunStatus,
  guard?: { claimOwner?: string; claimNotExpiredAt?: string; claimCallbackId?: string },
): D1PreparedStatement {
  const patchFields = runPatchAssignments(patch);
  const filter = transitionWhereClause(id, currentStatus, guard);
  const assignments = ["status = ?", "updated_at = ?", ...patchFields.assignments];
  const values: Array<string | number | null> = [to, event.recordedAt, ...patchFields.values, ...filter.values];
  return db.prepare(`UPDATE runs SET ${assignments.join(", ")} WHERE ${filter.sql}`).bind(...values);
}

function runPatchAssignments(patch: RunPatch): { assignments: string[]; values: Array<string | number | null> } {
  const assignments: string[] = [];
  const values: Array<string | number | null> = [];
  for (const [column, value] of Object.entries(patch) as Array<[keyof RunPatch, string | number | null]>) {
    if (value === undefined) continue;
    if (!RUN_PATCH_COLUMNS.has(column)) throw new Error(`Invalid run patch column: ${String(column)}`);
    assignments.push(`${column} = ?`);
    values.push(value);
  }
  return { assignments, values };
}

function transitionWhereClause(
  id: string,
  currentStatus: RunStatus,
  guard?: { claimOwner?: string; claimNotExpiredAt?: string; claimCallbackId?: string },
): { sql: string; values: string[] } {
  let sql = "id = ? AND status = ? AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
  const values = [id, currentStatus];
  if (guard?.claimOwner) {
    sql += " AND worker_id = ?";
    values.push(guard.claimOwner);
  }
  if (guard?.claimNotExpiredAt) {
    sql += " AND julianday(claim_expires_at) > julianday(?)";
    values.push(guard.claimNotExpiredAt);
  }
  if (guard?.claimCallbackId) {
    sql += " AND ? = (SELECT event_id FROM run_events WHERE run_id = ? AND type = 'run.claimed' ORDER BY sequence DESC LIMIT 1)";
    values.push(guard.claimCallbackId, id);
  }
  return { sql, values };
}

async function readTransitionResult(
  db: D1Database,
  id: string,
  to: RunStatus,
  guard: { claimCallbackId?: string } | undefined,
  changed: number,
): Promise<RunRow> {
  const latest = await getRunIncludingExpired(db, id);
  if (!latest) throw new RunNotFoundError(`Run ${id} was not found`);
  assertRunWithinRetention(latest);
  if (guard?.claimCallbackId && latest.claim_callback_id !== guard.claimCallbackId) {
    throw new RunEventError("STALE_CLAIM", "Worker claim was superseded by a newer execution attempt");
  }
  if (changed === 0 && latest.status !== to) throw new RunTransitionError(latest.status, to);
  return latest;
}

function assertRunWithinRetention(run: Pick<RunRow, "expires_at">): void {
  if (Date.parse(run.expires_at) <= Date.now()) {
    throw new RunEventError("RUN_RETENTION_EXPIRED", "Run retention deadline has passed");
  }
}

export async function updateStartedRun(
  db: D1Database,
  id: string,
  workerId: string,
  startedAt: string,
  stage: string | null,
  event: RunEventInput,
  claimCallbackId?: string,
): Promise<RunRow> {
  const current = await getRunIncludingExpired(db, id);
  if (!current) throw new RunNotFoundError(`Run ${id} was not found`);
  assertStartOwnership(current, workerId, claimCallbackId);
  if (current.status !== "claimed") throw new RunEventError("RUN_NOT_ACTIVE", "Run is not in a state that accepts a started callback");
  return startClaimedRun(db, current, workerId, startedAt, stage, event, claimCallbackId);
}

function assertStartOwnership(current: RunRow, workerId: string, claimCallbackId?: string): void {
  if (current.worker_id && current.worker_id !== workerId) {
    throw new RunEventError("WORKER_MISMATCH", "A different worker already owns this run");
  }
  if (claimCallbackId && current.claim_callback_id !== claimCallbackId) {
    throw new RunEventError("STALE_CLAIM", "Worker claim was superseded by a newer execution attempt");
  }
}

async function startClaimedRun(
  db: D1Database,
  current: RunRow,
  workerId: string,
  startedAt: string,
  stage: string | null,
  event: RunEventInput,
  claimCallbackId?: string,
): Promise<RunRow> {
  if (!current.claim_expires_at || Date.parse(current.claim_expires_at) <= Date.parse(event.recordedAt)) {
    throw new RunEventError("CLAIM_EXPIRED", "Worker claim expired before the run started");
  }
  try {
    return await transitionRun(db, current.id, "running", {
      worker_id: workerId,
      started_at: current.started_at ?? startedAt,
      stage: stage ?? current.stage,
      claim_expires_at: null,
      last_heartbeat_at: event.recordedAt,
      operational_health: "healthy",
    }, event, { claimOwner: workerId, claimNotExpiredAt: event.recordedAt, claimCallbackId });
  } catch (error) {
    await verifyClaimedStartFailure(db, current.id, event, claimCallbackId, error);
    throw error;
  }
}

async function verifyClaimedStartFailure(
  db: D1Database,
  id: string,
  event: RunEventInput,
  claimCallbackId: string | undefined,
  error: unknown,
): Promise<void> {
  if (!isClaimTransitionFailure(error)) return;
  const latest = await getRunIncludingExpired(db, id);
  if (hasClaimCallbackChanged(latest, claimCallbackId)) {
    throw new RunEventError("STALE_CLAIM", "Worker claim was superseded by a newer execution attempt");
  }
  if (isLatestClaimExpired(latest, event.recordedAt)) {
    throw new RunEventError("CLAIM_EXPIRED", "Worker claim expired before the run started");
  }
}

function isClaimTransitionFailure(error: unknown): error is RunTransitionError {
  return error instanceof RunTransitionError && error.current === "claimed";
}

function hasClaimCallbackChanged(latest: RunRow | null, claimCallbackId: string | undefined): boolean {
  return Boolean(claimCallbackId && latest?.claim_callback_id !== claimCallbackId);
}

function isLatestClaimExpired(latest: RunRow | null, recordedAt: string): boolean {
  return Boolean(latest?.claim_expires_at && Date.parse(latest.claim_expires_at) <= Date.parse(recordedAt));
}

function eventStatement(
  db: D1Database,
  runId: string,
  event: RunEventInput,
  requiredStatus?: RunStatus,
  requirePriorChange = false,
): D1PreparedStatement {
  const condition = requiredStatus ? " AND status = ?" : "";
  const changedCondition = requirePriorChange ? "changes() = 1 AND " : "";
  const parameters: Array<string | null> = [
    runId,
    CONTRACT_VERSION,
    event.eventId,
    event.type,
    event.workerId ?? null,
    event.stage ?? null,
    event.step ?? null,
    event.occurredAt,
    event.recordedAt,
    stableStringify(event.payload),
    runId,
  ];
  if (requiredStatus) parameters.push(requiredStatus);
  return db.prepare(`
    INSERT OR IGNORE INTO run_events (
      run_id, contract_version, event_id, type, worker_id, stage, step,
      occurred_at, recorded_at, payload_json
    )
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE ${changedCondition}EXISTS (SELECT 1 FROM runs WHERE id = ?${condition})
  `).bind(...parameters);
}

export async function findRunEvent(db: D1Database, runId: string, eventId: string): Promise<RunEventRow | null> {
  return db.prepare("SELECT * FROM run_events WHERE run_id = ? AND event_id = ?").bind(runId, eventId).first<RunEventRow>();
}

export async function recordWorkerEvent(db: D1Database, runId: string, input: RunEventInput): Promise<RunEventRow> {
  const current = await requireWorkerEventRun(db, runId, input);
  const existing = await findRunEvent(db, runId, input.eventId);
  if (existing) {
    assertSameEvent(existing, input);
    await updateLatestStage(db, runId, input);
    return existing;
  }
  assertWorkerEventState(current);

  const inserted = await insertWorkerEvent(db, runId, input);
  const saved = await findSavedWorkerEvent(db, runId, input);
  assertSameEvent(saved, input);
  if (Number(inserted.meta.changes ?? 0) > 0 || input.type === "stage.changed") {
    await updateLatestStage(db, runId, input);
  }
  if (input.type === "worker.heartbeat") await recordWorkerHeartbeat(db, runId, input);
  return saved;
}

async function requireWorkerEventRun(db: D1Database, runId: string, input: RunEventInput): Promise<RunRow> {
  const current = await getRunIncludingExpired(db, runId);
  if (!current) throw new RunNotFoundError(`Run ${runId} was not found`);
  assertRunWithinRetention(current);
  if (current.worker_id !== input.workerId) throw new RunEventError("WORKER_MISMATCH", "Worker does not own this run");
  if (input.claimCallbackId && current.claim_callback_id !== input.claimCallbackId) {
    throw new RunEventError("STALE_CLAIM", "Worker claim was superseded by a newer execution attempt");
  }
  return current;
}

function assertWorkerEventState(current: RunRow): void {
  if (current.status !== "running" && current.status !== "cancel_requested") {
    throw new RunEventError("RUN_NOT_ACTIVE", "Run no longer accepts operational events");
  }
}

async function insertWorkerEvent(db: D1Database, runId: string, input: RunEventInput): Promise<D1Result> {
  const claimGuard = input.claimCallbackId
    ? " AND ? = (SELECT event_id FROM run_events WHERE run_id = ? AND type = 'run.claimed' ORDER BY sequence DESC LIMIT 1)"
    : "";
  const insertParameters: Array<string | null> = [
    runId,
    CONTRACT_VERSION,
    input.eventId,
    input.type,
    input.workerId ?? null,
    input.stage ?? null,
    input.step ?? null,
    input.occurredAt,
    input.recordedAt,
    stableStringify(input.payload),
    runId,
    input.workerId ?? "",
  ];
  if (input.claimCallbackId) insertParameters.push(input.claimCallbackId, runId);
  return db.prepare(`
    INSERT OR IGNORE INTO run_events (
      run_id, contract_version, event_id, type, worker_id, stage, step,
      occurred_at, recorded_at, payload_json
    )
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    WHERE EXISTS (
      SELECT 1 FROM runs WHERE id = ? AND worker_id = ?
        AND status IN ('running', 'cancel_requested')
    )${claimGuard}
  `).bind(...insertParameters).run();
}

async function findSavedWorkerEvent(db: D1Database, runId: string, input: RunEventInput): Promise<RunEventRow> {
  const saved = await findRunEvent(db, runId, input.eventId);
  if (!saved) {
    const latest = await getRunIncludingExpired(db, runId);
    if (input.claimCallbackId && latest?.claim_callback_id !== input.claimCallbackId) {
      throw new RunEventError("STALE_CLAIM", "Worker claim was superseded by a newer execution attempt");
    }
    if (latest?.worker_id !== input.workerId) {
      throw new RunEventError("WORKER_MISMATCH", "Worker does not own this run");
    }
    throw new RunEventError("RUN_NOT_ACTIVE", "Run no longer accepts operational events");
  }
  return saved;
}

async function recordWorkerHeartbeat(db: D1Database, runId: string, input: RunEventInput): Promise<void> {
  const operationalHealth = input.payload.executionActive === false || input.payload.hostHealthy === false
    ? "suspect_stalled"
    : "healthy";
  const claimGuard = input.claimCallbackId
    ? " AND ? = (SELECT event_id FROM run_events WHERE run_id = ? AND type = 'run.claimed' ORDER BY sequence DESC LIMIT 1)"
    : "";
  const parameters: Array<string | null> = [
    input.recordedAt,
    operationalHealth,
    input.recordedAt,
    runId,
    input.workerId ?? "",
    input.recordedAt,
    input.recordedAt,
  ];
  if (input.claimCallbackId) parameters.push(input.claimCallbackId, runId);
  await db.prepare(`
    UPDATE runs SET last_heartbeat_at = ?, operational_health = ?, updated_at = ?
    WHERE id = ? AND worker_id = ? AND status IN ('running', 'cancel_requested')
      AND expires_at > ?
      AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      AND (last_heartbeat_at IS NULL OR julianday(last_heartbeat_at) <= julianday(?))
    ${claimGuard}
  `).bind(...parameters).run();
}

export async function listStaleRunningRuns(
  db: D1Database,
  olderThan: string,
  limit: number,
): Promise<RunRow[]> {
  const rows = await db.prepare(`
    SELECT * FROM runs
    WHERE expires_at > ? AND status IN ('running', 'cancel_requested')
      AND operational_health != 'suspect_stalled'
      AND COALESCE(last_heartbeat_at, started_at) <= ?
    ORDER BY COALESCE(last_heartbeat_at, started_at) ASC
    LIMIT ?
  `).bind(new Date().toISOString(), olderThan, limit).all<RunRow>();
  return rows.results;
}

export function calculateStaleDurationMs(heartbeatAt: string, observedAt: string): number {
  return Math.max(0, Date.parse(observedAt) - Date.parse(heartbeatAt));
}

/** Mark stale liveness as a health classification without changing lifecycle status or requeueing. */
export async function markRunSuspectedStalled(
  db: D1Database,
  row: RunRow,
  observedAt: string,
): Promise<boolean> {
  const heartbeatAt = row.last_heartbeat_at ?? row.started_at;
  if (!heartbeatAt) return false;
  const eventId = `system:stalled:${heartbeatAt}`;
  const payload = stableStringify({
    lastHeartbeatAt: row.last_heartbeat_at,
    startedAt: row.started_at,
    observedAt,
    staleForMs: calculateStaleDurationMs(heartbeatAt, observedAt),
    automaticRetry: false,
  });
  const results = await db.batch([
    db.prepare(`
      UPDATE runs SET operational_health = 'suspect_stalled', updated_at = ?
      WHERE id = ? AND status IN ('running', 'cancel_requested')
        AND expires_at > ?
        AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        AND operational_health != 'suspect_stalled'
        AND COALESCE(last_heartbeat_at, started_at) = ?
    `).bind(observedAt, row.id, observedAt, heartbeatAt),
    db.prepare(`
      INSERT INTO run_events (
        run_id, contract_version, event_id, type, worker_id, stage, step,
        occurred_at, recorded_at, payload_json
      )
      SELECT id, ?, ?, 'run.suspected_stalled', worker_id, stage, NULL, ?, ?, ?
      FROM runs WHERE id = ? AND expires_at > ? AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        AND operational_health = 'suspect_stalled'
      ON CONFLICT(run_id, event_id) DO NOTHING
    `).bind(CONTRACT_VERSION, eventId, heartbeatAt, observedAt, payload, row.id, observedAt),
  ]);
  return Number(results[0]?.meta?.changes ?? 0) === 1;
}

function assertSameEvent(saved: RunEventRow, input: RunEventInput): void {
  const same = saved.type === input.type
    && saved.worker_id === (input.workerId ?? null)
    && saved.stage === (input.stage ?? null)
    && saved.step === (input.step ?? null)
    && saved.payload_json === stableStringify(input.payload);
  if (!same) throw new RunEventError("EVENT_ID_REUSED", "eventId was already used for a different event");
}

async function updateLatestStage(db: D1Database, runId: string, input: RunEventInput): Promise<void> {
  if (input.type !== "stage.changed" || !input.stage) return;
  await db.prepare(`
    UPDATE runs SET stage = ?, updated_at = ?
    WHERE id = ? AND status IN ('running', 'cancel_requested')
      AND expires_at > ?
      AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      AND worker_id = ?
      AND ? = (
        SELECT event_id FROM run_events
        WHERE run_id = ? AND type = 'stage.changed'
        ORDER BY sequence DESC LIMIT 1
      )
  `).bind(input.stage, input.recordedAt, runId, input.recordedAt, input.workerId ?? "", input.eventId, runId).run();
}

export interface RunCursor {
  createdAt: string;
  id: string;
}

export async function listRuns(
  db: D1Database,
  limit: number,
  status?: RunStatus,
  cursor?: RunCursor,
): Promise<RunRow[]> {
  const filters: string[] = [];
  const values: Array<string | number> = [];
  if (status !== undefined) {
    filters.push("status = ?");
    values.push(status);
  }
  if (cursor) {
    filters.push("(created_at, id) < (?, ?)");
    values.push(cursor.createdAt, cursor.id);
  }
  filters.unshift("expires_at > ?");
  values.unshift(new Date().toISOString());
  const rows = await db.prepare(`
    SELECT * FROM runs
    WHERE ${filters.join(" AND ")}
    ORDER BY created_at DESC, id DESC
    LIMIT ?
  `).bind(...values, limit).all<RunRow>();
  return rows.results;
}

export async function listRunEvents(db: D1Database, runId: string, after: number, limit: number): Promise<RunEventRow[]> {
  const rows = await db.prepare(`
    SELECT * FROM run_events WHERE run_id = ? AND sequence > ?
    ORDER BY sequence ASC LIMIT ?
  `).bind(runId, after, limit).all<RunEventRow>();
  return rows.results;
}

export async function listStaleAdmissions(db: D1Database, olderThan: string, limit: number): Promise<RunRow[]> {
  const rows = await db.prepare(`
    SELECT * FROM runs
    WHERE expires_at > ? AND status = 'admitting' AND admission_last_attempt_at <= ?
    ORDER BY admission_last_attempt_at ASC LIMIT ?
  `).bind(new Date().toISOString(), olderThan, limit).all<RunRow>();
  return rows.results;
}

export async function listStaleQueuedRuns(db: D1Database, olderThan: string, limit: number): Promise<RunRow[]> {
  const rows = await db.prepare(`
    SELECT * FROM runs
    WHERE expires_at > ? AND status = 'queued' AND updated_at <= ?
    ORDER BY updated_at ASC LIMIT ?
  `).bind(new Date().toISOString(), olderThan, limit).all<RunRow>();
  return rows.results;
}

export async function listExpiredClaims(db: D1Database, at: string, limit: number): Promise<RunRow[]> {
  const rows = await db.prepare(`
    SELECT * FROM runs WHERE expires_at > ? AND status = 'claimed'
      AND started_at IS NULL AND claim_expires_at <= ?
    ORDER BY claim_expires_at ASC LIMIT ?
  `).bind(at, at, limit).all<RunRow>();
  return rows.results;
}

export async function reserveAdmissionRetry(db: D1Database, run: RunRow, attemptedAt: string): Promise<boolean> {
  const result = await db.prepare(`
    UPDATE runs SET admission_attempts = admission_attempts + 1,
      admission_last_attempt_at = ?, updated_at = ?
    WHERE id = ? AND expires_at > ? AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      AND status = 'admitting' AND admission_last_attempt_at = ?
  `).bind(attemptedAt, attemptedAt, run.id, attemptedAt, run.admission_last_attempt_at).run();
  return Number(result.meta.changes ?? 0) === 1;
}

export async function reserveQueuedRunRecovery(db: D1Database, run: RunRow, attemptedAt: string): Promise<boolean> {
  const eventId = `system:queue-recovery:${attemptedAt}`;
  const results = await db.batch([
    db.prepare(`
      UPDATE runs SET updated_at = ?
      WHERE id = ? AND expires_at > ? AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        AND status = 'queued' AND updated_at = ?
    `).bind(attemptedAt, run.id, attemptedAt, run.updated_at),
    db.prepare(`
      INSERT INTO run_events (
        run_id, contract_version, event_id, type, worker_id, stage, step,
        occurred_at, recorded_at, payload_json
      )
      SELECT ?, ?, ?, 'run.queue_recovery_attempted', NULL, NULL, NULL, ?, ?, ?
      WHERE changes() = 1
        AND EXISTS (SELECT 1 FROM runs WHERE id = ? AND expires_at > ?
          AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AND status = 'queued' AND updated_at = ?)
      ON CONFLICT(run_id, event_id) DO NOTHING
    `).bind(
      run.id,
      CONTRACT_VERSION,
      eventId,
      attemptedAt,
      attemptedAt,
      stableStringify({ queue: "soyuz-runs", reason: "queue_retention" }),
      run.id,
      attemptedAt,
      attemptedAt,
    ),
  ]);
  return Number(results[0]?.meta?.changes ?? 0) === 1;
}

/** Reserve a single native-Queue retention recovery only when no durable delivery receipt exists. */
export async function reserveNativeQueuedRunRecovery(db: D1Database, run: RunRow, attemptedAt: string): Promise<boolean> {
  const eventId = "system:queue-recovery:native-v1";
  const results = await db.batch([
    db.prepare(`
      UPDATE runs SET updated_at = ?
      WHERE id = ? AND expires_at > ? AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        AND status = 'queued' AND worker_id IS NULL AND started_at IS NULL AND claim_expires_at IS NULL
        AND updated_at = ?
        AND NOT EXISTS (SELECT 1 FROM run_intake_receipts receipt
          WHERE receipt.run_id = runs.id AND receipt.request_hash = runs.request_hash)
        AND NOT EXISTS (SELECT 1 FROM run_events event
          WHERE event.run_id = runs.id AND event.event_id = ?)
    `).bind(attemptedAt, run.id, attemptedAt, run.updated_at, eventId),
    db.prepare(`
      INSERT INTO run_events (
        run_id, contract_version, event_id, type, worker_id, stage, step,
        occurred_at, recorded_at, payload_json
      )
      SELECT ?, ?, ?, 'run.queue_recovery_attempted', NULL, NULL, NULL, ?, ?, ?
      WHERE changes() = 1
        AND EXISTS (SELECT 1 FROM runs WHERE id = ? AND status = 'queued'
          AND worker_id IS NULL AND started_at IS NULL AND claim_expires_at IS NULL
          AND updated_at = ? AND expires_at > ?)
        AND NOT EXISTS (SELECT 1 FROM run_intake_receipts receipt
          WHERE receipt.run_id = ?)
      ON CONFLICT(run_id, event_id) DO NOTHING
    `).bind(
      run.id,
      CONTRACT_VERSION,
      eventId,
      attemptedAt,
      attemptedAt,
      stableStringify({ queue: "soyuz-runs", reason: "native_queue_retention", attempt: "once" }),
      run.id,
      attemptedAt,
      attemptedAt,
      run.id,
    ),
  ]);
  return Number(results[0]?.meta?.changes ?? 0) === 1;
}

export function parseRequest(row: RunRow): RunRequest {
  return JSON.parse(row.request_json) as RunRequest;
}

export function parseResult(row: RunRow): Record<string, unknown> | null {
  return row.result_json ? JSON.parse(row.result_json) as Record<string, unknown> : null;
}

export function parseEventPayload(row: RunEventRow): Record<string, unknown> {
  return JSON.parse(row.payload_json) as Record<string, unknown>;
}
