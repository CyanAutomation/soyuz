import { verifyFleet, type NodePrincipal } from "../contracts/fleet-v1";
import type { RunRequest } from "../contracts/run-request";
import { getRunIncludingExpired, parseRequest, type RunRow } from "../db/runs";
import type { Env } from "../env";
import { stableStringify } from "../lib/canonical-json";
import { createRunId } from "../lib/uuidv7";
import { z } from "zod";
import { ApiError, errorResponse, parseJsonBody, successResponse, validationDetails } from "./http";

const ASSIGNMENT_PATH = "/v1/worker/assignments/claim";
const ASSIGNMENT_LEASE_MS = 120_000;
const IDLE_RETRY_AFTER_SECONDS = 60;
const MAX_GLOBAL_CONCURRENCY = 100;

const AssignmentRequestSchema = z.object({
  requestId: z.string().uuid(),
  available: z.literal(1),
}).strict();

interface FleetAssignment {
  runId: string;
  contractVersion: "1";
  createdAt: string;
  correlationId: string;
  requestId: string;
  requestHash: string;
  claimCallbackId: string;
  claimExpiresAt: string;
  request: RunRequest;
  scope: {
    repoUrl: string;
    ref: string;
    taskMode: RunRequest["taskMode"];
    publishMode: RunRequest["publishMode"];
  };
}

interface AssignmentRequestRow {
  node_id: string;
  generation: number;
  request_id: string;
  run_id: string;
  request_hash: string;
  claim_callback_id: string;
  claim_expires_at: string;
}

export async function handleFleetAssignmentRequest(
  request: Request,
  env: Env,
  url: URL,
  requestId: string,
): Promise<Response | null> {
  if (url.pathname !== ASSIGNMENT_PATH) return null;
  if (request.method !== "POST") return methodNotAllowed(requestId);
  if (env.FLEET_ASSIGNMENTS_ENABLED !== "true") {
    return errorResponse(requestId, 503, "FLEET_ASSIGNMENTS_DISABLED", "Fleet assignment is disabled until a scoped intake cutover is approved");
  }
  if ((request.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return errorResponse(requestId, 415, "UNSUPPORTED_MEDIA_TYPE", "Fleet assignment requests must use application/json");
  }

  const trustedRequest = request as unknown as Request;
  const input = await parseAssignmentRequest(trustedRequest, requestId);
  if ("response" in input) return input.response;
  const principal = await authenticateFleetNode(trustedRequest, env, requestId);
  if ("response" in principal) return principal.response;
  return claimAssignmentForNode(env, principal.value, input.value.requestId, requestId);
}

function methodNotAllowed(requestId: string): Response {
  return errorResponse(requestId, 405, "METHOD_NOT_ALLOWED", "Fleet assignment claims accept POST requests");
}

async function parseAssignmentRequest(
  request: Request,
  requestId: string,
): Promise<{ value: z.infer<typeof AssignmentRequestSchema> } | { response: Response }> {
  let body: unknown;
  try {
    body = await parseJsonBody(request.clone() as unknown as Request, requestId);
  } catch (error) {
    const response = error instanceof ApiError
      ? error.toResponse(requestId)
      : errorResponse(requestId, 400, "INVALID_JSON", "Request body must be valid JSON");
    return { response };
  }
  const parsed = AssignmentRequestSchema.safeParse(body);
  return parsed.success
    ? { value: parsed.data }
    : { response: errorResponse(requestId, 422, "INVALID_ASSIGNMENT_REQUEST", "Assignment request failed validation", {
      details: validationDetails(parsed.error.issues),
    }) };
}

async function authenticateFleetNode(
  request: Request,
  env: Env,
  requestId: string,
): Promise<{ value: NodePrincipal } | { response: Response }> {
  try {
    const principal = await verifyFleet(request, env.DB);
    return principal
      ? { value: principal }
      : { response: errorResponse(requestId, 401, "FLEET_UNAUTHORIZED", "Fleet identity is missing, invalid, or replayed") };
  } catch (error) {
    console.error(JSON.stringify({
      event: "soyuz_fleet_assignment_auth_unavailable",
      errorClass: error instanceof Error ? error.name : "Error",
    }));
    return { response: errorResponse(requestId, 503, "FLEET_IDENTITY_UNAVAILABLE", "Soyuz cannot verify the signed fleet identity. Retry shortly.") };
  }
}

async function claimAssignmentForNode(
  env: Env,
  principal: NodePrincipal,
  logicalRequestId: string,
  requestId: string,
): Promise<Response> {
  const existing = await readPriorAssignment(env.DB, principal, logicalRequestId, requestId);
  if (existing instanceof Response) return existing;
  if (principal.state !== "enabled" || principal.capacity < 1) {
    return errorResponse(requestId, 403, "FLEET_NODE_NOT_ELIGIBLE", "This node is not enabled for new assignments");
  }
  if (existing) return replayAssignment(env.DB, principal, existing, logicalRequestId, requestId);
  const globalCap = parseGlobalCap(env.FLEET_GLOBAL_CONCURRENCY_CAP);
  if (globalCap === null) {
    return errorResponse(requestId, 503, "FLEET_CAPACITY_UNAVAILABLE", "Fleet concurrency configuration is invalid");
  }
  return reserveAndRespond(env, principal, logicalRequestId, globalCap, requestId);
}

async function readPriorAssignment(
  db: D1Database,
  principal: NodePrincipal,
  logicalRequestId: string,
  requestId: string,
): Promise<AssignmentRequestRow | null | Response> {
  try {
    return await findAssignmentRequest(db, principal, logicalRequestId);
  } catch (error) {
    console.error(JSON.stringify({
      event: "soyuz_fleet_assignment_lookup_failed",
      nodeId: principal.nodeId,
      errorClass: error instanceof Error ? error.name : "Error",
    }));
    return errorResponse(requestId, 503, "ASSIGNMENT_READ_UNAVAILABLE", "Soyuz cannot reconcile the prior assignment request. Retry with the same request ID and a fresh nonce.");
  }
}

async function replayAssignment(
  db: D1Database,
  principal: NodePrincipal,
  existing: AssignmentRequestRow,
  logicalRequestId: string,
  requestId: string,
): Promise<Response> {
  try {
    const assignment = await currentAssignment(db, principal, existing);
    return successResponse(requestId, { requestId: logicalRequestId, assignment });
  } catch (error) {
    if (error instanceof ApiError) return error.toResponse(requestId);
    return errorResponse(requestId, 503, "ASSIGNMENT_READ_UNAVAILABLE", "Soyuz cannot reconcile the prior assignment request. Retry shortly.");
  }
}

async function reserveAndRespond(
  env: Env,
  principal: NodePrincipal,
  logicalRequestId: string,
  globalCap: number,
  requestId: string,
): Promise<Response> {
  try {
    const assignment = await reserveAssignment(env, principal, logicalRequestId, globalCap);
    return assignment
      ? successResponse(requestId, { requestId: logicalRequestId, assignment })
      : new Response(null, { status: 204, headers: { "retry-after": String(IDLE_RETRY_AFTER_SECONDS) } });
  } catch (error) {
    if (error instanceof ApiError) return error.toResponse(requestId);
    console.error(JSON.stringify({
      event: "soyuz_fleet_assignment_reservation_failed",
      nodeId: principal.nodeId,
      errorClass: error instanceof Error ? error.name : "Error",
    }));
    return errorResponse(requestId, 503, "ASSIGNMENT_RESERVATION_UNAVAILABLE", "Soyuz could not reserve an assignment. Retry with the same request ID.");
  }
}

const UPDATE_RUN_FOR_ASSIGNMENT_SQL = `
  UPDATE runs
  SET status = 'claimed', worker_id = ?, claim_expires_at = ?, updated_at = ?
  WHERE id = (
    SELECT r.id FROM runs r
    JOIN run_intake_receipts receipt ON receipt.run_id = r.id AND receipt.request_hash = r.request_hash
    WHERE r.expires_at > ? AND r.status = 'queued' AND r.worker_id IS NULL
      AND r.started_at IS NULL AND r.claim_expires_at IS NULL
      AND EXISTS (SELECT 1 FROM fleet_nodes n
        WHERE n.node_id = ? AND n.generation = ? AND n.state = 'enabled' AND n.capacity >= 1
          AND EXISTS (SELECT 1 FROM json_each(n.capabilities) capability
            WHERE capability.value = 'task:' || r.task_mode))
      AND (SELECT COUNT(*) FROM runs active
        WHERE active.status IN ('claimed', 'running', 'cancel_requested')) < ?
      AND NOT EXISTS (SELECT 1 FROM runs active
        WHERE active.worker_id = ? AND active.status IN ('claimed', 'running', 'cancel_requested'))
      AND NOT EXISTS (SELECT 1 FROM runs active
        WHERE active.repo_url = r.repo_url AND active.git_ref = r.git_ref
          AND active.status IN ('claimed', 'running', 'cancel_requested'))
    ORDER BY r.created_at ASC, r.id ASC LIMIT 1
  )
    AND status = 'queued' AND worker_id IS NULL AND started_at IS NULL AND claim_expires_at IS NULL
    AND expires_at > ?
    AND EXISTS (SELECT 1 FROM fleet_nodes n
      WHERE n.node_id = ? AND n.generation = ? AND n.state = 'enabled' AND n.capacity >= 1
        AND EXISTS (SELECT 1 FROM json_each(n.capabilities) capability
          WHERE capability.value = 'task:' || runs.task_mode))
    AND (SELECT COUNT(*) FROM runs active
      WHERE active.status IN ('claimed', 'running', 'cancel_requested')) < ?
    AND NOT EXISTS (SELECT 1 FROM runs active
      WHERE active.worker_id = ? AND active.status IN ('claimed', 'running', 'cancel_requested'))
    AND NOT EXISTS (SELECT 1 FROM runs active
      WHERE active.repo_url = runs.repo_url AND active.git_ref = runs.git_ref
        AND active.status IN ('claimed', 'running', 'cancel_requested'))
`;

const INSERT_ASSIGNMENT_EVENT_SQL = `
  INSERT INTO run_events (
    run_id, contract_version, event_id, type, worker_id, stage, step,
    occurred_at, recorded_at, payload_json
  )
  SELECT id, contract_version, ?, 'run.claimed', ?, NULL, NULL, ?, ?, ?
  FROM runs
  WHERE changes() = 1 AND status = 'claimed' AND worker_id = ? AND claim_expires_at = ?
    AND expires_at > ?
`;

const INSERT_ASSIGNMENT_REQUEST_SQL = `
  INSERT INTO fleet_assignment_requests (
    node_id, generation, request_id, run_id, request_hash, claim_callback_id, claim_expires_at, created_at
  )
  SELECT ?, ?, ?, runs.id, runs.request_hash, ?, ?, ? FROM runs
  WHERE changes() = 1 AND status = 'claimed' AND worker_id = ? AND claim_expires_at = ?
    AND ? = (SELECT event_id FROM run_events WHERE run_id = runs.id AND type = 'run.claimed' ORDER BY sequence DESC LIMIT 1)
`;

async function reserveAssignment(
  env: Env,
  principal: NodePrincipal,
  requestId: string,
  globalCap = parseGlobalCap(env.FLEET_GLOBAL_CONCURRENCY_CAP) ?? 2,
  at = new Date(),
): Promise<FleetAssignment | null> {
  if (principal.state !== "enabled" || principal.capacity < 1) return null;
  const now = at.toISOString();
  const claimExpiresAt = new Date(at.getTime() + ASSIGNMENT_LEASE_MS).toISOString();
  const claimCallbackId = createRunId(at.getTime());
  const eventPayload = stableStringify({
    source: "fleet_assignment",
    requestId,
    generation: principal.generation,
    leaseSeconds: ASSIGNMENT_LEASE_MS / 1_000,
  });
  const results = await env.DB.batch([
    env.DB.prepare(UPDATE_RUN_FOR_ASSIGNMENT_SQL).bind(
      principal.nodeId,
      claimExpiresAt,
      now,
      now,
      principal.nodeId,
      principal.generation,
      globalCap,
      principal.nodeId,
      now,
      principal.nodeId,
      principal.generation,
      globalCap,
      principal.nodeId,
    ),
    env.DB.prepare(INSERT_ASSIGNMENT_EVENT_SQL).bind(claimCallbackId, principal.nodeId, now, now, eventPayload, principal.nodeId, claimExpiresAt, now),
    env.DB.prepare(INSERT_ASSIGNMENT_REQUEST_SQL).bind(
      principal.nodeId,
      principal.generation,
      requestId,
      claimCallbackId,
      claimExpiresAt,
      now,
      principal.nodeId,
      claimExpiresAt,
      claimCallbackId,
    ),
  ]);
  if (Number(results[0]?.meta?.changes ?? 0) === 0) return null;

  const reserved = await findAssignmentRequest(env.DB, principal, requestId);
  if (!reserved) throw new Error("Assignment reservation was not durable after its transaction");
  return currentAssignment(env.DB, principal, reserved);
}

async function findAssignmentRequest(
  db: D1Database,
  principal: NodePrincipal,
  requestId: string,
): Promise<AssignmentRequestRow | null> {
  return db.prepare(`
    SELECT node_id, generation, request_id, run_id, request_hash, claim_callback_id, claim_expires_at
    FROM fleet_assignment_requests WHERE node_id = ? AND generation = ? AND request_id = ?
  `).bind(principal.nodeId, principal.generation, requestId).first<AssignmentRequestRow>();
}

async function currentAssignment(
  db: D1Database,
  principal: NodePrincipal,
  reservation: AssignmentRequestRow,
): Promise<FleetAssignment> {
  const row = await getRunIncludingExpired(db, reservation.run_id);
  if (!hasCurrentClaim(row, principal, reservation, Date.now())) {
    throw new ApiError(409, "ASSIGNMENT_STALE", "This request no longer owns a current assignment; create a new request ID before polling again");
  }
  const request = parseRequest(row);
  return assignmentFor(row, request, reservation);
}

function hasCurrentClaim(
  row: RunRow | null,
  principal: NodePrincipal,
  reservation: AssignmentRequestRow,
  now: number,
): row is RunRow {
  if (!row) return false;
  return matchesAssignmentIdentity(row, principal, reservation)
    && isActiveAssignmentStatus(row.status)
    && hasNotExpired(row.expires_at, now)
    && (row.status === "running" || hasNotExpired(row.claim_expires_at, now));
}

function matchesAssignmentIdentity(
  row: RunRow,
  principal: NodePrincipal,
  reservation: AssignmentRequestRow,
): boolean {
  return row.worker_id === principal.nodeId && row.claim_callback_id === reservation.claim_callback_id;
}

function isActiveAssignmentStatus(status: RunRow["status"]): boolean {
  return status === "claimed" || status === "running";
}

function hasNotExpired(value: string | null, now: number): boolean {
  if (!value) return false;
  const expiration = Date.parse(value);
  return Number.isFinite(expiration) && expiration > now;
}

function assignmentFor(row: RunRow, request: RunRequest, reservation: AssignmentRequestRow): FleetAssignment {
  return {
    runId: row.id,
    contractVersion: "1",
    createdAt: row.created_at,
    correlationId: row.correlation_id,
    requestId: row.request_id,
    requestHash: reservation.request_hash,
    claimCallbackId: reservation.claim_callback_id,
    claimExpiresAt: reservation.claim_expires_at,
    request,
    scope: {
      repoUrl: request.repoUrl,
      ref: request.ref,
      taskMode: request.taskMode,
      publishMode: request.publishMode,
    },
  };
}

function parseGlobalCap(value: string | undefined): number | null {
  if (value === undefined || value === "") return 2;
  if (!/^[1-9]\d{0,2}$/.test(value)) return null;
  const cap = Number(value);
  return cap <= MAX_GLOBAL_CONCURRENCY ? cap : null;
}
