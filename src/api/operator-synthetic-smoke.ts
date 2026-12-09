import { authorizeOperatorRequest } from "./operator-preflight";
import { errorResponse, jsonResponse, requestIdFor } from "./http";
import type { Env } from "../env";
import { JEV_PROFILE_CONTRACTS } from "../jev/profiles";
import { requestSenkuDecision, SENKU_REQUEST_TIMEOUT_MS, SenkuDecisionError } from "../jev/senku-client";

export const OPERATOR_SYNTHETIC_SMOKE_PATH = "/v1/operator/synthetic/jev-smoke";
export const OPERATOR_SYNTHETIC_SMOKE_MAX_WINDOW_MS = 5 * 60 * 1_000;
export const OPERATOR_SYNTHETIC_SMOKE_BODY_READ_TIMEOUT_MS = 1_000;

const PROFILE_ID = "run_operations_triage_v1";
const RATE_LIMIT_KEY = "operator-synthetic-jev-smoke";
const PROFILE_VERSION = JEV_PROFILE_CONTRACTS[PROFILE_ID].version;

/** Fixed in-memory fixture. It deliberately has no retained run ID or caller-controlled fields. */
const SYNTHETIC_INPUT: Record<string, unknown> = Object.freeze({
  run: Object.freeze({
    status: "failed",
    stage: "validation",
    operationalHealth: "suspect_stalled",
    failureClass: "provider_failure",
    createdAt: "2026-11-08T12:00:00.000Z",
    queuedAt: "2026-11-08T12:00:01.000Z",
    startedAt: "2026-11-08T12:00:02.000Z",
    completedAt: "2026-11-08T12:00:03.000Z",
    lastHeartbeatAt: "2026-11-08T12:00:02.500Z",
  }),
});

/** Operator-only, fixed-fixture inference route; it never reads or writes run state. */
export async function handleOperatorSyntheticSmoke(
  request: Request,
  env: Env,
  requestId = requestIdFor(request),
): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== OPERATOR_SYNTHETIC_SMOKE_PATH) return null;
  if (request.method !== "POST") return smokeError(404, requestId, "NOT_FOUND");
  if (activationRemainingMs(env, Date.now()) === undefined) return smokeError(404, requestId, "NOT_FOUND");

  const authError = await authorizeOperatorRequest(request, env, requestId);
  if (authError) return authError;

  // Reject query parameters before touching the stream. A non-null body can still be an empty stream.
  if (url.search) return smokeError(400, requestId, "INVALID_REQUEST");
  const bodyReadWindowMs = activationRemainingMs(env, Date.now());
  if (bodyReadWindowMs === undefined) return smokeError(404, requestId, "NOT_FOUND");
  const hasEmptyBody = await requestBodyHasNoBytes(
    request,
    Math.min(OPERATOR_SYNTHETIC_SMOKE_BODY_READ_TIMEOUT_MS, bodyReadWindowMs),
  );
  if (!hasEmptyBody) return smokeError(400, requestId, "INVALID_REQUEST");
  if (activationRemainingMs(env, Date.now()) === undefined) return smokeError(404, requestId, "NOT_FOUND");

  let limit: { success: boolean };
  try {
    // Reuse the configured JEV limiter; it is an approximate per-location rate limit, not a global invocation counter.
    limit = await env.JEV_DECISION_LIMITER.limit({ key: RATE_LIMIT_KEY });
  } catch {
    return smokeError(503, requestId, "RATE_LIMITER_UNAVAILABLE");
  }
  if (!limit.success) return smokeError(429, requestId, "RATE_LIMITED");

  const nowMs = Date.now();
  const remainingMs = activationRemainingMs(env, nowMs);
  if (remainingMs === undefined) return smokeError(404, requestId, "NOT_FOUND");
  const startedAt = nowMs;
  try {
    const decision = await requestSenkuDecision(
      env,
      PROFILE_ID,
      SYNTHETIC_INPUT,
      undefined,
      Math.min(SENKU_REQUEST_TIMEOUT_MS, remainingMs),
    );
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const event = {
      profileId: PROFILE_ID,
      profileVersion: PROFILE_VERSION,
      outcome: decision.answers,
      resolvedModel: decision.model,
      latencyMs,
      ...(decision.usage ? { usage: decision.usage } : {}),
    };
    console.info(JSON.stringify(event));

    const response = jsonResponse(200, { status: "completed", ...event });
    response.headers.set("cache-control", "no-store");
    return response;
  } catch (error: unknown) {
    const latencyMs = Math.max(0, Date.now() - startedAt);
    const code = error instanceof SenkuDecisionError ? error.code : "UNEXPECTED_ERROR";
    console.info(JSON.stringify({
      profileId: PROFILE_ID,
      profileVersion: PROFILE_VERSION,
      outcome: { status: "error", code },
      latencyMs,
    }));
    return smokeError(502, requestId, "SMOKE_EVALUATION_FAILED");
  }
}

function activationRemainingMs(env: Env, nowMs: number): number | undefined {
  if (env.SOYUZ_SYNTHETIC_SMOKE_ENABLED !== "true") return undefined;
  const expiresAt = env.SOYUZ_SYNTHETIC_SMOKE_EXPIRES_AT;
  if (!expiresAt) return undefined;
  const expiryMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiryMs) || new Date(expiryMs).toISOString() !== expiresAt) return undefined;
  const remainingMs = expiryMs - nowMs;
  return remainingMs > 0 && remainingMs <= OPERATOR_SYNTHETIC_SMOKE_MAX_WINDOW_MS ? remainingMs : undefined;
}

async function requestBodyHasNoBytes(request: Request, timeoutMs: number): Promise<boolean> {
  if (request.body === null) return true;

  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = request.body.getReader();
  } catch {
    return false;
  }

  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ kind: "timeout" }>((resolve) => {
    timeoutId = setTimeout(() => resolve({ kind: "timeout" }), timeoutMs);
  });
  let abortListener: (() => void) | undefined;
  const cancelled = new Promise<{ kind: "cancelled" }>((resolve) => {
    if (request.signal.aborted) {
      resolve({ kind: "cancelled" });
      return;
    }
    abortListener = () => resolve({ kind: "cancelled" });
    request.signal.addEventListener("abort", abortListener, { once: true });
  });

  try {
    if (request.signal.aborted) {
      cancelBodyReader(reader);
      releaseBodyReader(reader);
      return false;
    }
    while (true) {
      let pending: Promise<ReadableStreamReadResult<Uint8Array>>;
      try {
        pending = reader.read();
      } catch {
        cancelBodyReader(reader);
        releaseBodyReader(reader);
        return false;
      }

      const result = await Promise.race([
        pending.then(
          (value) => ({ kind: "read" as const, value }),
          () => ({ kind: "error" as const }),
        ),
        timeout,
        cancelled,
      ]);

      if (result.kind === "timeout" || result.kind === "cancelled") {
        cancelBodyReader(reader);
        void pending.then(() => releaseBodyReader(reader), () => releaseBodyReader(reader));
        return false;
      }
      if (result.kind === "error") {
        cancelBodyReader(reader);
        releaseBodyReader(reader);
        return false;
      }
      if (result.value.done) {
        releaseBodyReader(reader);
        return !request.signal.aborted;
      }
      if (result.value.value.byteLength > 0) {
        cancelBodyReader(reader);
        releaseBodyReader(reader);
        return false;
      }
    }
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
    if (abortListener) request.signal.removeEventListener("abort", abortListener);
  }
}

function cancelBodyReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    void reader.cancel().catch(() => {});
  } catch {
    // A failed cancellation still rejects the request; do not let it escape the handler.
  }
}

function releaseBodyReader(reader: ReadableStreamDefaultReader<Uint8Array>): void {
  try {
    reader.releaseLock();
  } catch {
    // A timed-out read keeps its lock until its pending read settles.
  }
}

function smokeError(status: number, requestId: string, code: string): Response {
  const response = errorResponse(requestId, status, code, "Synthetic JEV smoke request was not accepted.");
  response.headers.set("cache-control", "no-store");
  return response;
}
