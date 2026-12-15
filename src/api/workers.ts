import {
  WorkerCancelledSchema,
  WorkerClaimSchema,
  WorkerCompletedSchema,
  WorkerEventSchema,
  WorkerFailedSchema,
  WorkerStartedSchema,
  type TaskAdmissionOutcome,
} from "../contracts/worker-callbacks";
import { serializeRunOutcomeSummary } from "../contracts/run-outcome";
import {
  findRunEvent,
  getRun,
  getRunIncludingExpired,
  parseResult,
  recordWorkerEvent,
  RunEventError,
  RunNotFoundError,
  RunTransitionError,
  transitionRun,
  updateStartedRun,
  type RunEventInput,
  type RunEventRow,
  type RunRow,
} from "../db/runs";
import type { Env } from "../env";
import { stableStringify } from "../lib/canonical-json";
import { isUuid } from "../lib/uuid";
import { ApiError, errorResponse, parseJsonBody, successResponse, validationDetails } from "./http";
import { publicEvent } from "./public-event";
import { publicRun } from "./runs";
import { reconcilePublicationEligibility } from "../publication/lifecycle";

type CallbackParseResult<T> =
  | { success: true; data: T }
  | { success: false; error: { issues: Array<{ path: PropertyKey[]; message: string }> } };

type CallbackSchema<T> = { safeParse(input: unknown): CallbackParseResult<T> };

type TerminalOutcomeData = {
  summary?: string;
  publishedUrl?: string;
  changedFileCount?: number;
  outcomeSummary?: unknown;
  taskAdmission?: TaskAdmissionOutcome;
};

function terminalOutcomeResult(data: TerminalOutcomeData): Record<string, unknown> {
  return {
    ...(data.summary ? { summary: data.summary } : {}),
    ...(data.publishedUrl ? { publishedUrl: data.publishedUrl } : {}),
    ...(data.changedFileCount !== undefined ? { changedFileCount: data.changedFileCount } : {}),
    ...(data.outcomeSummary ? { outcomeSummary: data.outcomeSummary } : {}),
    ...(data.taskAdmission ? { taskAdmission: data.taskAdmission } : {}),
  };
}

export async function handleWorkerCallbacks(
  request: Request,
  env: Env,
  url: URL,
  requestId: string,
  options: { reconcilePublication?: boolean } = {},
): Promise<Response | null> {
  const parts = url.pathname.split("/").filter(Boolean);
  if (parts[0] !== "v1" || parts[1] !== "worker" || parts[2] !== "runs") return null;
  if (parts.length === 4 && request.method === "GET") {
    const runId = parts[3];
    if (!isUuid(runId)) return errorResponse(requestId, 404, "RUN_NOT_FOUND", "Run was not found");
    try {
      const row = await getRun(env.DB, runId);
      if (!row) return errorResponse(requestId, 404, "RUN_NOT_FOUND", "Run was not found");
      return successResponse(requestId, {
        runId: row.id,
        displayId: row.display_id,
        contractVersion: row.contract_version,
        status: row.status,
        stage: row.stage,
        claimExpiresAt: row.claim_expires_at,
        cancelRequestedAt: row.cancel_requested_at,
        workerId: row.worker_id,
        claimCallbackId: row.claim_callback_id,
        updatedAt: row.updated_at,
        lastHeartbeatAt: row.last_heartbeat_at,
        operationalHealth: row.operational_health,
        origin: { type: row.origin_type, id: row.origin_id },
        retryOf: row.retry_of,
      });
    } catch {
      return errorResponse(requestId, 503, "RUN_READ_UNAVAILABLE", "Soyuz cannot reach its run database to read canonical run state. Retry shortly.");
    }
  }
  if (parts.length !== 5) return null;
  const [, , , runId, action] = parts;
  if (!isUuid(runId)) return errorResponse(requestId, 404, "RUN_NOT_FOUND", "Run was not found");
  if (request.method !== "POST") return errorResponse(requestId, 405, "METHOD_NOT_ALLOWED", "Worker callback routes accept POST requests");

  switch (action) {
    case "claim":
      return claimed(request, env, runId, requestId);
    case "started":
      return started(request, env, runId, requestId);
    case "events":
      return event(request, env, runId, requestId);
    case "completed":
      return completed(request, env, runId, requestId, options);
    case "failed":
      return failed(request, env, runId, requestId, options);
    case "cancelled":
      return cancelled(request, env, runId, requestId, options);
    default:
      return null;
  }
}

async function claimed(request: Request, env: Env, runId: string, requestId: string): Promise<Response> {
  try {
    const payload = await parseCallbackBody(
      request, requestId, WorkerClaimSchema, "INVALID_WORKER_CALLBACK", "Claim callback failed validation",
    );
    const row = await requireRun(env, runId);
    const previous = await findRunEvent(env.DB, runId, payload.data.callbackId);
    if (callbackReplayMatches(previous, "run.claimed", payload.data.workerId, { leaseSeconds: payload.data.leaseSeconds })) {
      if (row.claim_callback_id !== payload.data.callbackId) {
        throw new ApiError(409, "STALE_CLAIM", "This claim attempt is no longer current");
      }
      return successResponse(requestId, publicRun(row));
    }
    const existingClaim = currentClaimResponse(row, payload.data.workerId, payload.data.callbackId, requestId);
    if (existingClaim) return existingClaim;

    const updated = await commitClaim(env, runId, payload.data.callbackId, payload.data.workerId, payload.data.leaseSeconds);
    return successResponse(requestId, publicRun(updated));
  } catch (error) {
    return callbackError(error, requestId);
  }
}

async function started(request: Request, env: Env, runId: string, requestId: string): Promise<Response> {
  try {
    const payload = await parseCallbackBody(
      request, requestId, WorkerStartedSchema, "INVALID_WORKER_CALLBACK", "Started callback failed validation",
    );
    const row = await requireRun(env, runId);
    if (row.worker_id && row.worker_id !== payload.data.workerId) {
      throw new ApiError(409, "WORKER_MISMATCH", "A different worker already owns this run");
    }
    assertClaimCallbackMatches(row, payload.data.claimCallbackId);
    const priorCallback = await findRunEvent(env.DB, runId, payload.data.callbackId);
    if (callbackReplayMatches(
      priorCallback,
      "run.started",
      payload.data.workerId,
      { status: "running" },
      payload.data.stage ?? null,
    )) {
      return successResponse(requestId, publicRun(row));
    }
    if (row.status === "running") return successResponse(requestId, publicRun(row));
    if (row.status !== "claimed") {
      throw new ApiError(409, row.status === "cancelled" ? "RUN_CANCELLED" : "INVALID_STATE_TRANSITION", `Run in ${row.status} state cannot start`);
    }

    const now = new Date().toISOString();
    const eventInput: RunEventInput = {
      eventId: payload.data.callbackId,
      type: "run.started",
      workerId: payload.data.workerId,
      claimCallbackId: payload.data.claimCallbackId,
      stage: payload.data.stage ?? null,
      occurredAt: payload.data.startedAt ?? now,
      recordedAt: now,
      payload: { status: "running" },
    };
    const updated = await updateStartedRun(
      env.DB,
      runId,
      payload.data.workerId,
      payload.data.startedAt ?? now,
      payload.data.stage ?? null,
      eventInput,
      payload.data.claimCallbackId,
    );
    return successResponse(requestId, publicRun(updated));
  } catch (error) {
    return callbackError(error, requestId);
  }
}

async function event(request: Request, env: Env, runId: string, requestId: string): Promise<Response> {
  try {
    const payload = await parseCallbackBody(
      request, requestId, WorkerEventSchema, "INVALID_WORKER_EVENT", "Worker event failed validation",
    );
    const now = new Date().toISOString();
    const eventInput: RunEventInput = {
      eventId: payload.data.eventId,
      type: payload.data.type,
      workerId: payload.data.workerId,
      claimCallbackId: payload.data.claimCallbackId,
      stage: payload.data.stage ?? null,
      step: payload.data.step ?? null,
      occurredAt: payload.data.timestamp ?? now,
      recordedAt: now,
      payload: payload.data.type === "validation.completed" && payload.data.payload.publicationEvidence !== undefined
        ? { ...payload.data.payload, claimCallbackId: payload.data.claimCallbackId }
        : payload.data.payload,
    };
    const saved = await recordWorkerEvent(env.DB, runId, eventInput);
    return successResponse(requestId, publicEvent(saved), 202);
  } catch (error) {
    return callbackError(error, requestId);
  }
}

async function completed(
  request: Request,
  env: Env,
  runId: string,
  requestId: string,
  options: { reconcilePublication?: boolean },
): Promise<Response> {
  try {
    const payload = await parseCallbackBody(
      request, requestId, WorkerCompletedSchema, "INVALID_WORKER_CALLBACK", "Completed callback failed validation",
    );
    const row = await requireActiveWorker(env, runId, payload.data.workerId, payload.data.claimCallbackId);
    const result = terminalOutcomeResult(payload.data);
    await ensureCallbackIdAvailable(env, runId, payload.data.callbackId, "run.completed", payload.data.workerId, result);
    if (row.status === "completed") {
      if (options.reconcilePublication !== false) await reconcilePublicationEligibility(env, runId).catch(() => undefined);
      return successResponse(requestId, publicRun(row));
    }
    const now = new Date().toISOString();
    const updated = await transitionRun(env.DB, runId, "completed", {
      completed_at: payload.data.completedAt ?? now,
      exit_code: payload.data.exitCode ?? 0,
      result_json: Object.keys(result).length ? stableStringify(result) : null,
      outcome_summary_json: serializeRunOutcomeSummary(payload.data.outcomeSummary),
    }, {
      eventId: payload.data.callbackId,
      type: "run.completed",
      workerId: payload.data.workerId,
      occurredAt: payload.data.completedAt ?? now,
      recordedAt: now,
      payload: result,
    }, { ...(payload.data.claimCallbackId ? { claimCallbackId: payload.data.claimCallbackId } : {}) });
    if (options.reconcilePublication !== false) await reconcilePublicationEligibility(env, runId).catch(() => undefined);
    return successResponse(requestId, publicRun(updated));
  } catch (error) {
    return callbackError(error, requestId);
  }
}

async function failed(
  request: Request,
  env: Env,
  runId: string,
  requestId: string,
  options: { reconcilePublication?: boolean },
): Promise<Response> {
  try {
    const payload = await parseCallbackBody(
      request, requestId, WorkerFailedSchema, "INVALID_WORKER_CALLBACK", "Failed callback failed validation",
    );
    const result = terminalOutcomeResult(payload.data);
    const eventPayload = {
      failureClass: payload.data.failureClass,
      failureMessage: payload.data.failureMessage,
      ...(payload.data.exitCode !== undefined ? { exitCode: payload.data.exitCode } : {}),
      ...result,
    };
    const current = await requireRun(env, runId);
    const priorCallback = await findRunEvent(env.DB, runId, payload.data.callbackId);
    if (current.status === "failed"
      && callbackReplayMatches(priorCallback, "run.failed", payload.data.workerId, eventPayload)) {
      return successResponse(requestId, publicRun(current));
    }

    const row = await requireWorkerOwnership(env, runId, payload.data.workerId, payload.data.claimCallbackId);
    await ensureCallbackIdAvailable(env, runId, payload.data.callbackId, "run.failed", payload.data.workerId, eventPayload);
    if (row.status === "failed") return successResponse(requestId, publicRun(row));
    const now = new Date().toISOString();
    if (row.status === "claimed") assertClaimIsLive(row);
    const updated = await transitionRun(env.DB, runId, "failed", {
      completed_at: payload.data.completedAt ?? now,
      exit_code: payload.data.exitCode ?? null,
      failure_class: payload.data.failureClass,
      failure_message: payload.data.failureMessage,
      result_json: Object.keys(result).length ? stableStringify(result) : null,
      outcome_summary_json: serializeRunOutcomeSummary(payload.data.outcomeSummary),
    }, {
      eventId: payload.data.callbackId,
      type: "run.failed",
      workerId: payload.data.workerId,
      occurredAt: payload.data.completedAt ?? now,
      recordedAt: now,
      payload: eventPayload,
    }, {
      ...(row.status === "claimed" ? { claimOwner: payload.data.workerId, claimNotExpiredAt: now } : {}),
      ...(payload.data.claimCallbackId ? { claimCallbackId: payload.data.claimCallbackId } : {}),
    });
    if (options.reconcilePublication !== false) await reconcilePublicationEligibility(env, runId).catch(() => undefined);
    return successResponse(requestId, publicRun(updated));
  } catch (error) {
    return callbackError(error, requestId);
  }
}

async function cancelled(
  request: Request,
  env: Env,
  runId: string,
  requestId: string,
  options: { reconcilePublication?: boolean },
): Promise<Response> {
  try {
    const payload = await parseCallbackBody(
      request, requestId, WorkerCancelledSchema, "INVALID_WORKER_CALLBACK", "Cancelled callback failed validation",
    );
    const row = await requireWorkerOwnership(env, runId, payload.data.workerId, payload.data.claimCallbackId);
    const result = terminalOutcomeResult(payload.data);
    const eventPayload = {
      ...(payload.data.reason ? { reason: payload.data.reason } : {}),
      ...(payload.data.exitCode !== undefined ? { exitCode: payload.data.exitCode } : {}),
      ...result,
    };
    await ensureCallbackIdAvailable(env, runId, payload.data.callbackId, "run.cancelled", payload.data.workerId, eventPayload);
    if (row.status === "cancelled") return successResponse(requestId, publicRun(row));
    const now = new Date().toISOString();
    if (row.status === "claimed") assertClaimIsLive(row);
    const updated = await transitionRun(env.DB, runId, "cancelled", {
      completed_at: payload.data.completedAt ?? now,
      exit_code: payload.data.exitCode ?? null,
      failure_class: "cancelled",
      failure_message: payload.data.reason ?? null,
      result_json: Object.keys(result).length ? stableStringify(result) : null,
      outcome_summary_json: serializeRunOutcomeSummary(payload.data.outcomeSummary),
    }, {
      eventId: payload.data.callbackId,
      type: "run.cancelled",
      workerId: payload.data.workerId,
      occurredAt: payload.data.completedAt ?? now,
      recordedAt: now,
      payload: eventPayload,
    }, {
      ...(row.status === "claimed" ? { claimOwner: payload.data.workerId, claimNotExpiredAt: now } : {}),
      ...(payload.data.claimCallbackId ? { claimCallbackId: payload.data.claimCallbackId } : {}),
    });
    if (options.reconcilePublication !== false) await reconcilePublicationEligibility(env, runId).catch(() => undefined);
    return successResponse(requestId, publicRun(updated));
  } catch (error) {
    return callbackError(error, requestId);
  }
}

async function requireRun(env: Env, runId: string): Promise<RunRow> {
  const row = await getRunIncludingExpired(env.DB, runId);
  if (!row) throw new ApiError(404, "RUN_NOT_FOUND", "Run was not found");
  if (Date.parse(row.expires_at) <= Date.now()) {
    throw new ApiError(410, "RUN_RETENTION_EXPIRED", "Run retention deadline has passed.");
  }
  return row;
}

function currentClaimResponse(row: RunRow, workerId: string, claimCallbackId: string, requestId: string): Response | null {
  if (row.status === "claimed" || row.status === "running") {
    if (row.worker_id === workerId && row.claim_callback_id === claimCallbackId) {
      return successResponse(requestId, publicRun(row));
    }
    if (row.worker_id === workerId) {
      throw new ApiError(409, "STALE_CLAIM", "This worker identity already has an active claim from a different execution attempt");
    }
    throw new ApiError(409, "RUN_CLAIMED", "Another worker already owns this run");
  }
  if (row.status !== "queued") {
    throw new ApiError(409, row.status === "cancelled" ? "RUN_CANCELLED" : "INVALID_STATE_TRANSITION", `Run in ${row.status} state cannot be claimed`);
  }
  return null;
}

async function commitClaim(
  env: Env,
  runId: string,
  callbackId: string,
  workerId: string,
  leaseSeconds: number,
): Promise<RunRow> {
  const now = new Date().toISOString();
  const claimExpiresAt = new Date(Date.now() + leaseSeconds * 1_000).toISOString();
  try {
    const updated = await transitionRun(env.DB, runId, "claimed", {
      worker_id: workerId,
      claim_expires_at: claimExpiresAt,
    }, {
      eventId: callbackId,
      type: "run.claimed",
      workerId,
      occurredAt: now,
      recordedAt: now,
      payload: { leaseSeconds },
    });
    return requireClaimOwner(updated, workerId);
  } catch (error) {
    return recoverClaimRace(env, runId, workerId, callbackId, error);
  }
}

function requireClaimOwner(row: RunRow, workerId: string): RunRow {
  if (row.worker_id !== workerId) throw new ApiError(409, "RUN_CLAIMED", "Another worker already owns this run");
  return row;
}

async function recoverClaimRace(
  env: Env,
  runId: string,
  workerId: string,
  callbackId: string,
  error: unknown,
): Promise<RunRow> {
  if (!(error instanceof RunTransitionError)) throw error;
  const latest = await getRun(env.DB, runId);
  if (isSupersededClaim(latest, workerId, callbackId)) {
    throw new ApiError(409, "STALE_CLAIM", "This worker identity already has an active claim from a different execution attempt");
  }
  if (isSameActiveClaim(latest, workerId, callbackId)) return latest;
  if (isOwnedByAnotherWorker(latest, workerId)) {
    throw new ApiError(409, "RUN_CLAIMED", "Another worker already owns this run");
  }
  throw error;
}

function isSupersededClaim(row: RunRow | null, workerId: string, callbackId: string): boolean {
  return row?.status === "claimed" && row.worker_id === workerId && row.claim_callback_id !== callbackId;
}

function isSameActiveClaim(row: RunRow | null, workerId: string, callbackId: string): row is RunRow {
  return row?.status === "claimed" && row.worker_id === workerId && row.claim_callback_id === callbackId;
}

function isOwnedByAnotherWorker(row: RunRow | null, workerId: string): boolean {
  return isActiveClaim(row) && row?.worker_id !== workerId;
}

function isActiveClaim(row: RunRow | null): boolean {
  return row?.status === "claimed" || row?.status === "running";
}

async function parseCallbackBody<T>(
  request: Request,
  requestId: string,
  schema: CallbackSchema<T>,
  code: string,
  message: string,
): Promise<{ data: T }> {
  const result = schema.safeParse(await parseJsonBody(request, requestId));
  if (!result.success) throw new ApiError(422, code, message, validationDetails(result.error.issues));
  return { data: result.data };
}

function callbackReplayMatches(
  existing: RunEventRow | null,
  expectedType: string,
  workerId: string,
  payload: Record<string, unknown>,
  expectedStage?: string | null,
): boolean {
  if (!existing) return false;
  if (existing.type !== expectedType
    || existing.worker_id !== workerId
    || (expectedStage !== undefined && existing.stage !== expectedStage)
    || existing.payload_json !== stableStringify(payload)) {
    throw new ApiError(409, "CALLBACK_ID_REUSED", "callbackId was already used for a different callback");
  }
  return true;
}

async function requireActiveWorker(env: Env, runId: string, workerId: string, claimCallbackId?: string): Promise<RunRow> {
  return requireOwnedWorker(env, runId, workerId, ["running", "cancel_requested"], "terminal", claimCallbackId);
}

async function requireWorkerOwnership(env: Env, runId: string, workerId: string, claimCallbackId?: string): Promise<RunRow> {
  return requireOwnedWorker(env, runId, workerId, ["claimed", "running", "cancel_requested"], "cancellation", claimCallbackId);
}

async function requireOwnedWorker(
  env: Env,
  runId: string,
  workerId: string,
  acceptedStatuses: readonly RunRow["status"][],
  callbackKind: "terminal" | "cancellation",
  claimCallbackId?: string,
): Promise<RunRow> {
  const row = await requireRun(env, runId);
  if (row.worker_id !== workerId) throw new ApiError(409, "WORKER_MISMATCH", "Worker does not own this run");
  assertClaimCallbackMatches(row, claimCallbackId);
  if (row.status === "completed" || row.status === "failed" || row.status === "cancelled") return row;
  if (!acceptedStatuses.includes(row.status)) {
    throw new ApiError(409, "INVALID_STATE_TRANSITION", `Run in ${row.status} state cannot accept a ${callbackKind} callback`);
  }
  return row;
}

function assertClaimCallbackMatches(row: RunRow, claimCallbackId?: string): void {
  if (claimCallbackId && row.claim_callback_id !== claimCallbackId) {
    throw new ApiError(409, "STALE_CLAIM", "Worker claim was superseded by a newer execution attempt");
  }
}

function assertClaimIsLive(row: RunRow): void {
  if (!row.claim_expires_at || Date.parse(row.claim_expires_at) <= Date.now()) {
    throw new ApiError(409, "CLAIM_EXPIRED", "Worker claim expired before the terminal callback was recorded");
  }
}

async function ensureCallbackIdAvailable(
  env: Env,
  runId: string,
  callbackId: string,
  expectedType: string,
  workerId: string,
  payload: Record<string, unknown>,
): Promise<void> {
  const existing = await findRunEvent(env.DB, runId, callbackId);
  callbackReplayMatches(existing, expectedType, workerId, payload);
}

function callbackError(error: unknown, requestId: string): Response {
  if (error instanceof ApiError) return error.toResponse(requestId);
  if (error instanceof RunNotFoundError) return errorResponse(requestId, 404, "RUN_NOT_FOUND", "Run was not found");
  if (error instanceof RunTransitionError) return errorResponse(requestId, 409, "INVALID_STATE_TRANSITION", `Run changed to ${error.current} before the callback was committed`);
  if (error instanceof RunEventError) {
    if (error.code === "RUN_RETENTION_EXPIRED") return errorResponse(requestId, 410, error.code, error.message);
    const code = error.code === "EVENT_ID_REUSED" ? "CALLBACK_ID_REUSED" : error.code;
    return errorResponse(requestId, 409, code, error.message);
  }
  return errorResponse(requestId, 503, "CALLBACK_UNAVAILABLE", "Soyuz cannot reach its run database to record the worker callback. Retry with the same callback ID.");
}
