import { hasBearerToken, isBearerTokenConfigured } from "../auth/bearer";
import { createRun, RunApplicationError } from "../application/runs";
import { IdempotencyKeySchema } from "../contracts/run-request";
import type { Env } from "../env";
import { errorResponse, parseJsonBody, successResponse, ApiError } from "../api/http";
import { publicRun } from "../api/runs";
import { handleWorkerArtifacts } from "../api/worker-artifacts";
import { handleWorkerCallbacks } from "../api/workers";
import { getRun } from "../db/runs";
import { sha256Hex } from "../lib/sha256";
import { z } from "zod";

export const TESTACODA_BASE_COMMIT = "d3a60d53db788f5148a4645912dc7bd493e34a2e";
export const TESTACODA_README_BLOB = "98b66347ab5b709095e62e5d827e3ae9b901f7ac";
export const TESTACODA_REPOSITORY = "https://github.com/CyanAutomation/testacoda";
export const TESTACODA_QUEUE_LABEL = "soyuz-testacoda-intake";
export const TESTACODA_EXPECTED_PATCH = [
  "diff --git a/README.md b/README.md",
  "index 98b6634..4200201 100644",
  "--- a/README.md",
  "+++ b/README.md",
  "@@ -14 +14 @@",
  "-These source counts are estimates. See docs/metrics.md for the scan limits and methodology.",
  "+These source counts are estimates. See [scan limits and methodology](docs/metrics.md) for the scan limits and methodology.",
  "",
].join("\n");

const TESTACODA_TASK_PROMPT = `On Testacoda base ${TESTACODA_BASE_COMMIT} (README blob ${TESTACODA_README_BLOB}), change only README.md line 14. Replace exactly "These source counts are estimates. See docs/metrics.md for the scan limits and methodology." with "These source counts are estimates. See [scan limits and methodology](docs/metrics.md) for the scan limits and methodology." Do not change any other file.`;
const TESTACODA_RUN_ORIGIN = { type: "api_client", id: "testacoda-intake" } as const;
const TESTACODA_REQUEST_SCHEMA = z.object({
  repoUrl: z.literal(TESTACODA_REPOSITORY),
  ref: z.literal(TESTACODA_BASE_COMMIT),
  taskPrompt: z.literal(TESTACODA_TASK_PROMPT),
  taskMode: z.literal("patch"),
  publishMode: z.literal("none"),
  changedFilesAllowlist: z.tuple([z.literal("README.md")]),
  maxDiffBytes: z.literal(1024),
  idempotencyKey: IdempotencyKeySchema,
}).strict();
const TESTACODA_VALIDATION_SCHEMA = z.object({
  contractVersion: z.literal("1"),
  eventId: z.string().uuid(),
  workerId: z.string().min(1).max(200),
  claimCallbackId: z.string().uuid(),
  type: z.literal("validation.completed"),
  payload: z.object({
    outcome: z.literal("passed"),
    runId: z.string().uuid(),
    claimCallbackId: z.string().uuid(),
    baseCommit: z.literal(TESTACODA_BASE_COMMIT),
    readmeBlob: z.literal(TESTACODA_README_BLOB),
    changedFiles: z.tuple([z.literal("README.md")]),
    artifactId: z.string().uuid(),
    artifactSha256: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict(),
}).strict();

type TestacodaBindings = {
  db: D1Database;
  queue: Queue;
  artifacts: R2Bucket;
  clientToken: string;
  workerToken: string;
};

export async function handleTestacodaRequest(request: Request, env: Env, url: URL, requestId: string): Promise<Response> {
  const bindings = testacodaBindings(env);
  if (!bindings) {
    return errorResponse(requestId, 503, "TESTACODA_INTAKE_UNAVAILABLE", "The isolated Testacoda intake is not fully configured.");
  }
  const isolatedEnv = isolatedEnvironment(env, bindings);

  if (url.pathname === "/v1/testacoda/runs") {
    if (request.method !== "POST") return errorResponse(requestId, 405, "METHOD_NOT_ALLOWED", "Testacoda intake accepts POST requests");
    if (!(await hasBearerToken(request, bindings.clientToken))) {
      return errorResponse(requestId, 401, "UNAUTHORIZED", "Testacoda client credential is missing or invalid.");
    }
    return admitTestacodaRun(request, isolatedEnv, requestId);
  }

  if (url.pathname.startsWith("/v1/testacoda/worker/")) {
    if (!(await hasBearerToken(request, bindings.workerToken))) {
      return errorResponse(requestId, 401, "UNAUTHORIZED", "Testacoda worker credential is missing or invalid.");
    }
    return handleTestacodaWorkerRequest(request, isolatedEnv, url, requestId);
  }

  return errorResponse(requestId, 404, "NOT_FOUND", "Testacoda route was not found");
}

async function admitTestacodaRun(request: Request, env: Env, requestId: string): Promise<Response> {
  try {
    const body = await parseJsonBody(request, requestId);
    const parsed = TESTACODA_REQUEST_SCHEMA.safeParse(body);
    if (!parsed.success) {
      return errorResponse(requestId, 422, "TESTACODA_TARGET_MISMATCH", "The request must match the pinned Testacoda fixture, exact README edit, and no-publication policy.");
    }
    const admission = await createRun(
      env,
      parsed.data,
      requestId,
      request.headers.get("idempotency-key"),
      TESTACODA_RUN_ORIGIN,
    );
    return successResponse(requestId, publicRun(admission.row), admission.statusCode);
  } catch (error) {
    if (error instanceof ApiError) return error.toResponse(requestId);
    if (error instanceof RunApplicationError) {
      return errorResponse(requestId, error.status, error.code, error.publicMessage, { details: error.details });
    }
    return errorResponse(requestId, 503, "TESTACODA_ADMISSION_UNAVAILABLE", "Soyuz could not accept the isolated Testacoda request.");
  }
}

async function handleTestacodaWorkerRequest(request: Request, env: Env, url: URL, requestId: string): Promise<Response> {
  const workerUrl = new URL(url);
  workerUrl.pathname = url.pathname.replace(/^\/v1\/testacoda/, "/v1");
  const parts = workerUrl.pathname.split("/").filter(Boolean);
  const isPublicationPath = parts[4] === "publication-intents" || parts[4] === "publication-manifests";
  if (isPublicationPath) {
    return errorResponse(requestId, 403, "TESTACODA_PUBLICATION_DISABLED", "Publication routes are unavailable to the isolated Testacoda intake.");
  }
  if (!isAllowedWorkerPath(workerUrl.pathname, request.method)) {
    return errorResponse(requestId, 404, "NOT_FOUND", "Testacoda worker route was not found");
  }
  if (await carriesPublicationOutcome(request, workerUrl.pathname)) {
    return errorResponse(requestId, 403, "TESTACODA_PUBLICATION_DISABLED", "Publication outcomes are not accepted on the isolated Testacoda path.");
  }
  const runId = parts[3];
  const action = parts[4];
  if (request.method === "POST" && action !== "claim") {
    const callback = await request.clone().json().catch(() => null) as Record<string, unknown> | null;
    if (!callback || typeof callback.claimCallbackId !== "string" || !z.string().uuid().safeParse(callback.claimCallbackId).success) {
      return errorResponse(requestId, 422, "TESTACODA_CLAIM_REQUIRED", "Testacoda worker callbacks must be bound to the current claim ID.");
    }
    if (action === "events" && callback.type === "validation.completed") {
      const validationError = await validateTestacodaValidation(request, env, runId!, requestId);
      if (validationError) return validationError;
    }
    if (action === "completed" && !(await hasTestacodaValidation(env, runId!, callback))) {
      return errorResponse(requestId, 409, "TESTACODA_VALIDATION_REQUIRED", "Completion requires one passed, claim-bound validation of the exact Testacoda README patch.");
    }
  }
  const artifactResponse = await handleWorkerArtifacts(request, env, workerUrl, requestId);
  if (artifactResponse) return artifactResponse;
  return await handleWorkerCallbacks(request, env, workerUrl, requestId, { reconcilePublication: false })
    ?? errorResponse(requestId, 404, "NOT_FOUND", "Testacoda worker route was not found");
}

async function validateTestacodaValidation(request: Request, env: Env, runId: string, requestId: string): Promise<Response | null> {
  const parsed = TESTACODA_VALIDATION_SCHEMA.safeParse(await request.clone().json().catch(() => null));
  if (!parsed.success || parsed.data.payload.runId !== runId) {
    return errorResponse(requestId, 422, "TESTACODA_VALIDATION_REJECTED", "Validation must bind the exact Testacoda base, artifact, run, and current claim.");
  }
  try {
    const run = await getRun(env.DB, runId);
    if (!run || run.status !== "running" || run.worker_id !== parsed.data.workerId
      || run.claim_callback_id !== parsed.data.claimCallbackId
      || parsed.data.payload.claimCallbackId !== parsed.data.claimCallbackId
      || run.repo_url !== TESTACODA_REPOSITORY || run.git_ref !== TESTACODA_BASE_COMMIT || run.publish_mode !== "none") {
      return errorResponse(requestId, 409, "TESTACODA_VALIDATION_REJECTED", "Validation does not match the active isolated Testacoda claim.");
    }

    const prior = await env.DB.prepare("SELECT event_id FROM run_events WHERE run_id = ? AND type = 'validation.completed' LIMIT 1")
      .bind(runId).first<{ event_id: string }>();
    if (prior && prior.event_id !== parsed.data.eventId) {
      return errorResponse(requestId, 409, "TESTACODA_VALIDATION_ALREADY_RECORDED", "Only one canonical Testacoda validation result is accepted.");
    }

    const artifact = await env.DB.prepare("SELECT sha256, object_key, state FROM run_artifacts WHERE id = ? AND run_id = ?")
      .bind(parsed.data.payload.artifactId, runId).first<{ sha256: string | null; object_key: string; state: string }>();
    const expectedDigest = await sha256Hex(TESTACODA_EXPECTED_PATCH);
    if (!artifact || artifact.state !== "ready" || artifact.sha256 !== expectedDigest
      || parsed.data.payload.artifactSha256 !== expectedDigest) {
      return errorResponse(requestId, 422, "TESTACODA_VALIDATION_REJECTED", "The validation artifact is not the exact expected README patch.");
    }
    const stored = await env.ARTIFACTS!.get(artifact.object_key);
    const storedContent = stored?.body ? await new Response(stored.body).text() : null;
    if (storedContent !== TESTACODA_EXPECTED_PATCH) {
      return errorResponse(requestId, 422, "TESTACODA_VALIDATION_REJECTED", "The uploaded patch does not match the exact one-line Testacoda candidate diff.");
    }
    return null;
  } catch {
    return errorResponse(requestId, 503, "TESTACODA_VALIDATION_UNAVAILABLE", "Soyuz could not verify the isolated Testacoda validation artifact.");
  }
}

async function hasTestacodaValidation(env: Env, runId: string, callback: Record<string, unknown>): Promise<boolean> {
  if (typeof callback.claimCallbackId !== "string" || typeof callback.workerId !== "string") return false;
  const result = await env.DB.prepare("SELECT worker_id, payload_json FROM run_events WHERE run_id = ? AND type = 'validation.completed' LIMIT 2")
    .bind(runId).all<{ worker_id: string | null; payload_json: string }>();
  if (result.results?.length !== 1) return false;
  try {
    const payload = JSON.parse(result.results[0]!.payload_json) as Record<string, unknown>;
    return result.results[0]!.worker_id === callback.workerId
      && payload.outcome === "passed"
      && payload.runId === runId
      && payload.claimCallbackId === callback.claimCallbackId
      && payload.baseCommit === TESTACODA_BASE_COMMIT
      && payload.readmeBlob === TESTACODA_README_BLOB
      && payload.changedFiles instanceof Array
      && payload.changedFiles.length === 1
      && payload.changedFiles[0] === "README.md";
  } catch {
    return false;
  }
}

function isAllowedWorkerPath(pathname: string, method: string): boolean {
  const parts = pathname.split("/").filter(Boolean);
  if (parts[0] !== "v1" || parts[1] !== "worker" || parts[2] !== "runs") return false;
  if (parts.length === 4) return method === "GET";
  if (parts.length === 5 && ["claim", "started", "events", "completed", "failed", "cancelled"].includes(parts[4]!)) {
    return method === "POST";
  }
  return parts.length === 6 && parts[4] === "artifacts" && method === "PUT";
}

async function carriesPublicationOutcome(request: Request, pathname: string): Promise<boolean> {
  if (request.method !== "POST") return false;
  const action = pathname.split("/").filter(Boolean).at(-1);
  if (action !== "completed" && action !== "failed" && action !== "cancelled" && action !== "events") return false;
  const body = await request.clone().json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  if (action === "events") return (body as Record<string, unknown>).type === "publish.completed";
  return Object.hasOwn(body, "publishedUrl");
}

function testacodaBindings(env: Env): TestacodaBindings | null {
  const clientToken = env.TESTACODA_CLIENT_API_TOKEN;
  const workerToken = env.TESTACODA_WORKER_API_TOKEN;
  const requiredTokens = [clientToken, workerToken];
  if (env.TESTACODA_INTAKE_ENABLED !== "true"
    || !env.TESTACODA_DB || !env.TESTACODA_QUEUE || !env.TESTACODA_ARTIFACTS
    || env.TESTACODA_QUEUE_NAME !== TESTACODA_QUEUE_LABEL
    || env.TESTACODA_QUEUE_NAME === (env.RUN_QUEUE_NAME ?? "soyuz-runs")
    || env.TESTACODA_DB === env.DB
    || env.TESTACODA_QUEUE === env.RUN_QUEUE
    || env.TESTACODA_ARTIFACTS === env.ARTIFACTS
    || requiredTokens.some((token) => !isBearerTokenConfigured(token))) return null;

  const testTokens = requiredTokens as [string, string];
  const productionTokens = [
    env.CLIENT_API_TOKEN,
    env.CLIENT_API_TOKEN_PREVIOUS,
    env.WORKER_API_TOKEN,
    env.WORKER_API_TOKEN_PREVIOUS,
    env.KASEKI_SUBMISSION_API_TOKEN,
    env.KASEKI_SUBMISSION_API_TOKEN_PREVIOUS,
  ].filter(isBearerTokenConfigured);
  if (new Set(testTokens).size !== testTokens.length
    || testTokens.some((token) => productionTokens.includes(token))) return null;

  return {
    db: env.TESTACODA_DB,
    queue: env.TESTACODA_QUEUE,
    artifacts: env.TESTACODA_ARTIFACTS,
    clientToken: testTokens[0],
    workerToken: testTokens[1],
  };
}

function isolatedEnvironment(env: Env, bindings: TestacodaBindings): Env {
  return {
    ...env,
    DB: bindings.db,
    RUN_QUEUE: bindings.queue,
    RUN_QUEUE_NAME: TESTACODA_QUEUE_LABEL,
    ARTIFACTS: bindings.artifacts,
    CLIENT_API_TOKEN: bindings.clientToken,
    CLIENT_API_TOKEN_PREVIOUS: undefined,
    CLIENT_API_TOKEN_PREVIOUS_EXPIRES_AT: undefined,
    WORKER_API_TOKEN: bindings.workerToken,
    WORKER_API_TOKEN_PREVIOUS: undefined,
    WORKER_API_TOKEN_PREVIOUS_EXPIRES_AT: undefined,
    KASEKI_SUBMISSION_API_TOKEN: undefined,
    KASEKI_SUBMISSION_API_TOKEN_PREVIOUS: undefined,
    KASEKI_SUBMISSION_API_TOKEN_PREVIOUS_EXPIRES_AT: undefined,
    KASEKI_SUBMISSION_IDENTITY: undefined,
    SENKU: { fetch: async () => new Response("Inference is unavailable on the Testacoda path", { status: 503 }) } as unknown as Fetcher,
    SENKU_SOYUZ_API_TOKEN: undefined,
    KIRISAME: undefined,
    KIRISAME_CALLER_ID: undefined,
    KIRISAME_API_KEY: undefined,
    PUBLICATION_DISPATCH_ENABLED: "false",
    PUBLICATION_REPOSITORY_ALLOWLIST: undefined,
  };
}
