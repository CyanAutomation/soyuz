import {
  verifyFleet,
  verifyFleetProof,
  type FleetEnrollmentProof,
  type FleetHeartbeatResult,
  type FleetHeartbeatState,
  type FleetHeartbeatReport,
  type NodePrincipal,
} from "../contracts/fleet-v1";
import type { Env } from "../env";
import { sha256Hex } from "../lib/sha256";
import { isUuid } from "../lib/uuid";
import { ApiError, errorResponse, parseJsonBody, successResponse } from "./http";
import { z } from "zod";

const ENROLL_PATH = "/v1/worker/fleet/enroll";
const HEARTBEAT_PATH = "/v1/worker/fleet/heartbeat";
const ROTATION_REQUEST_PATH = "/v1/worker/fleet/rotate-request";
const MAX_PENDING_ENROLLMENTS = 100;
const ENROLLMENT_TTL_MS = 10 * 60 * 1_000;
const HEARTBEAT_WRITE_INTERVAL_MS = 30 * 1_000;
const FLEET_HEARTBEAT_STALE_AFTER_MS = 120 * 1_000;

const PublicKeySchema = z.string().regex(/^[a-f0-9]{64}$/);
const EnrollmentSchema = z.object({ publicKey: PublicKeySchema }).strict();
const HeartbeatSchema = z.object({
  active: z.union([z.literal(0), z.literal(1)]),
  softwareVersion: z.string().min(1).max(128).regex(/^[A-Za-z0-9._+-]+$/).optional(),
  architecture: z.string().min(1).max(64).regex(/^[A-Za-z0-9._+-]+$/).optional(),
}).strict();

const ApproveSchema = z.object({
  action: z.literal("approve"),
  expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  capacity: z.literal(1),
  capabilities: z.array(z.enum(["task:patch", "task:inspect"])).min(1).max(2),
}).strict();
const KeyActionSchema = z.object({
  action: z.enum(["reject", "enable", "drain", "pause", "revoke", "rotate"]),
  expectedFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
const FleetActionSchema = z.discriminatedUnion("action", [ApproveSchema, KeyActionSchema]);
type FleetActionInput = z.infer<typeof FleetActionSchema>;
type FleetLifecycleActionName = Exclude<FleetActionInput["action"], "rotate">;
type FleetLifecycleAction = Extract<FleetActionInput, { action: "approve" }> | {
  action: Exclude<FleetLifecycleActionName, "approve">;
  expectedFingerprint: string;
};

interface FleetNodeRow {
  node_id: string;
  generation: number;
  public_key: string;
  state: NodePrincipal["state"] | "pending" | "rejected";
  capabilities: string;
  capacity: number;
  enrollment_expires_at: number | null;
  created_at: number;
  updated_at: number;
  last_heartbeat_at: number | null;
  reported_active: number;
  software_version: string | null;
  architecture: string | null;
  active_run_id: string | null;
  rotation_generation: number | null;
  rotation_public_key: string | null;
  rotation_expires_at: number | null;
}

interface RotationRequestRow {
  generation: number;
  public_key: string;
  expires_at: number;
}

interface FleetOperatorActor {
  readonly githubUserId: string;
  readonly githubLogin: string;
}

/** Signed node-only enrollment, rotation proof, and liveness routes. */
export async function handleFleetNodeRequest(
  request: Request,
  env: Env,
  url: URL,
  requestId: string,
): Promise<Response | null> {
  if (![ENROLL_PATH, HEARTBEAT_PATH, ROTATION_REQUEST_PATH].includes(url.pathname)) return null;
  if (request.method !== "POST") {
    return errorResponse(requestId, 405, "METHOD_NOT_ALLOWED", "Fleet node routes accept POST requests");
  }
  if ((request.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    return errorResponse(requestId, 415, "UNSUPPORTED_MEDIA_TYPE", "Fleet node requests must use application/json");
  }
  const proofRequest = request.clone() as Request;
  const parsed = await readJson(request, requestId);
  if (parsed instanceof Response) return parsed;

  if (url.pathname === ENROLL_PATH) return enrollNode(proofRequest, env, parsed, requestId);
  if (url.pathname === ROTATION_REQUEST_PATH) return requestRotation(proofRequest, env, parsed, requestId);
  return recordHeartbeat(proofRequest, env, parsed, requestId);
}

/** OAuth dashboard entry point. The caller has already checked the GitHub allowlist and read scope. */
export async function handleFleetDashboardRequest(
  request: Request,
  env: Env,
  url: URL,
  requestId: string,
  actor: FleetOperatorActor,
): Promise<Response | null> {
  const segments = url.pathname.slice("/dashboard/api".length).split("/").filter(Boolean);
  if (segments[0] !== "fleet") return null;
  if (segments.length === 2 && segments[1] === "nodes") {
    if (request.method !== "GET") return errorResponse(requestId, 405, "METHOD_NOT_ALLOWED", "Fleet node status is read-only");
    return listFleetNodes(env, requestId);
  }
  if (segments.length === 4 && segments[1] === "nodes" && segments[3] === "actions") {
    if (request.method !== "POST") return errorResponse(requestId, 405, "METHOD_NOT_ALLOWED", "Fleet node actions accept POST requests");
    return operateFleetNode(request, env, segments[2]!, requestId, actor);
  }
  return errorResponse(requestId, 404, "NOT_FOUND", "Fleet route was not found");
}

/**
 * Select signed identity when fleet headers are present or the named node is registered.
 * Legacy shared-bearer workers remain available only for identities not present in the registry.
 */
export async function authenticateWorkerFleetRequest(
  request: Request,
  env: Env,
  url: URL,
  requestId: string,
): Promise<{ mode: "legacy" } | { mode: "fleet"; principal: NodePrincipal } | { response: Response }> {
  const hasFleetHeader = [
    "x-fleet-signature", "x-fleet-generation", "x-fleet-time", "x-fleet-nonce",
  ].some((name) => request.headers.has(name));
  if (hasFleetHeader) return verifyWorkerPrincipal(request, env, requestId);

  try {
    if (await legacyRequestRequiresFleetIdentity(request, env, url)) {
      return { response: fleetSignatureRequired(requestId) };
    }
    return { mode: "legacy" };
  } catch (error) {
    console.error(JSON.stringify({
      event: "soyuz_fleet_legacy_separation_unavailable",
      errorClass: error instanceof Error ? error.name : "Error",
    }));
    return { response: errorResponse(requestId, 503, "FLEET_IDENTITY_UNAVAILABLE", "Soyuz cannot verify whether a worker request belongs to a registered fleet node") };
  }
}

async function legacyRequestRequiresFleetIdentity(request: Request, env: Env, url: URL): Promise<boolean> {
  const nodeId = request.headers.get("x-soyuz-worker-id")?.trim() ?? "";
  if (nodeId && await registeredNodeExists(env, nodeId)) return true;
  if (await runOwnedByRegisteredNode(env, workerRunId(url.pathname))) return true;
  if (!isWorkerCallbackPath(url.pathname) || request.method !== "POST") return false;
  const body = await request.clone().json().catch(() => null) as { workerId?: unknown } | null;
  return typeof body?.workerId === "string" && await registeredNodeExists(env, body.workerId);
}

async function runOwnedByRegisteredNode(env: Env, runId: string | null): Promise<boolean> {
  if (!runId) return false;
  const run = await env.DB.prepare("SELECT worker_id FROM runs WHERE id = ?").bind(runId)
    .first<{ worker_id: string | null }>();
  return Boolean(run?.worker_id && await registeredNodeExists(env, run.worker_id));
}

function fleetSignatureRequired(requestId: string): Response {
  return errorResponse(requestId, 401, "FLEET_SIGNATURE_REQUIRED", "Registered fleet nodes must sign every worker request");
}

export async function authorizeFleetRunRequest(
  request: Request,
  env: Env,
  url: URL,
  principal: NodePrincipal,
  requestId: string,
): Promise<Response | null> {
  const runId = workerRunId(url.pathname);
  if (!runId) return null;
  if (request.headers.get("x-soyuz-worker-id") !== principal.nodeId) {
    return errorResponse(requestId, 409, "WORKER_MISMATCH", "Signed node identity does not match the worker identity header");
  }
  const claimCallbackId = request.headers.get("x-soyuz-claim-callback-id") ?? "";
  if (!isUuid(claimCallbackId)) {
    return errorResponse(requestId, 400, "CLAIM_CALLBACK_ID_REQUIRED", "Signed fleet requests require the current claim callback ID");
  }
  try {
    const row = await env.DB.prepare(`SELECT r.worker_id,
        (SELECT e.event_id FROM run_events e WHERE e.run_id = r.id AND e.type = 'run.claimed'
          ORDER BY e.sequence DESC LIMIT 1) AS claim_callback_id
      FROM runs r WHERE r.id = ?`).bind(runId)
      .first<{ worker_id: string | null; claim_callback_id: string | null }>();
    if (!row) return errorResponse(requestId, 404, "RUN_NOT_FOUND", "Run was not found");
    if (row.worker_id !== principal.nodeId) {
      return errorResponse(requestId, 409, "WORKER_MISMATCH", "This node does not own the requested run");
    }
    if (!row.claim_callback_id || row.claim_callback_id !== claimCallbackId) {
      return errorResponse(requestId, 409, "STALE_CLAIM", "This claim attempt is no longer current");
    }
    return null;
  } catch {
    return errorResponse(requestId, 503, "RUN_READ_UNAVAILABLE", "Soyuz could not verify the current run owner and claim fence");
  }
}

async function verifyWorkerPrincipal(
  request: Request,
  env: Env,
  requestId: string,
): Promise<{ mode: "fleet"; principal: NodePrincipal } | { response: Response }> {
  try {
    const principal = await verifyFleet(request, env.DB);
    return principal
      ? { mode: "fleet", principal }
      : { response: errorResponse(requestId, 401, "FLEET_UNAUTHORIZED", "Fleet identity is missing, invalid, revoked, or replayed") };
  } catch (error) {
    console.error(JSON.stringify({
      event: "soyuz_fleet_identity_unavailable",
      errorClass: error instanceof Error ? error.name : "Error",
    }));
    return { response: errorResponse(requestId, 503, "FLEET_IDENTITY_UNAVAILABLE", "Soyuz cannot verify the signed fleet identity") };
  }
}

async function enrollNode(request: Request, env: Env, body: unknown, requestId: string): Promise<Response> {
  const parsed = EnrollmentSchema.safeParse(body);
  if (!parsed.success) return errorResponse(requestId, 422, "INVALID_FLEET_ENROLLMENT", "Fleet enrollment requires one lowercase raw Ed25519 public key");
  const proof: FleetEnrollmentProof = parsed.data;
  const identity = signedIdentity(request, 1, requestId);
  if (identity instanceof Response) return identity;
  if (!(await verifyCandidateProof(request, proof.publicKey, requestId))) {
    return errorResponse(requestId, 401, "FLEET_PROOF_INVALID", "Enrollment proof does not match the proposed public key");
  }
  const now = Date.now();
  const expiresAt = now + ENROLLMENT_TTL_MS;
  const pending = await ensurePendingEnrollment(env, identity.nodeId, proof.publicKey, now, expiresAt, requestId);
  if (pending instanceof Response) return pending;
  const nonceResult = await reserveEnrollmentNonce(request, env, identity.nodeId, proof.publicKey, now, requestId);
  if (nonceResult) return nonceResult;
  return successResponse(requestId, {
    nodeId: identity.nodeId,
    generation: 1,
    state: "pending",
    fingerprint: await fingerprint(proof.publicKey),
    expiresAt: new Date(pending.enrollment_expires_at!).toISOString(),
  }, 202);
}

async function ensurePendingEnrollment(
  env: Env,
  nodeId: string,
  publicKey: string,
  now: number,
  expiresAt: number,
  requestId: string,
): Promise<FleetNodeRow | Response> {
  const existing = await readNode(env, nodeId, requestId);
  if (existing instanceof Response) return existing;
  const identityError = validatePendingIdentity(existing, publicKey, requestId);
  if (identityError) return identityError;
  return preparePendingEnrollment(env, existing, nodeId, publicKey, now, expiresAt, requestId);
}

async function preparePendingEnrollment(
  env: Env,
  existing: FleetNodeRow | null,
  nodeId: string,
  publicKey: string,
  now: number,
  expiresAt: number,
  requestId: string,
): Promise<FleetNodeRow | Response> {
  const prepared = existing
    ? await renewExpiredEnrollment(env, existing, publicKey, now, expiresAt, requestId)
    : await insertPendingEnrollment(env, nodeId, publicKey, now, expiresAt, requestId);
  if (prepared instanceof Response) return prepared;
  const row = await readNode(env, nodeId, requestId);
  if (row instanceof Response) return row;
  if (row && row.public_key === publicKey && row.state === "pending" && (row.enrollment_expires_at ?? 0) > now) return row;
  return pendingEnrollmentError(env, requestId);
}

function validatePendingIdentity(row: FleetNodeRow | null, publicKey: string, requestId: string): Response | null {
  if (row && row.public_key !== publicKey) {
    return errorResponse(requestId, 409, "NODE_ID_REPLACEMENT_REQUIRED", "This node ID already has a different key; submit an explicit rotation proof");
  }
  if (row && row.state !== "pending") {
    return errorResponse(requestId, 409, "NODE_ALREADY_REGISTERED", "This node ID is already registered and cannot enroll again");
  }
  return null;
}

async function pendingEnrollmentError(env: Env, requestId: string): Promise<Response> {
  const count = await pendingEnrollmentCount(env).catch(() => MAX_PENDING_ENROLLMENTS);
  const full = count >= MAX_PENDING_ENROLLMENTS;
  return errorResponse(requestId, full ? 429 : 409,
    full ? "FLEET_ENROLLMENT_CAPACITY" : "FLEET_ENROLLMENT_EXPIRED",
    full ? "Soyuz has reached its bounded pending enrollment capacity" : "Pending enrollment is no longer eligible; retry with a fresh proof");
}

async function renewExpiredEnrollment(
  env: Env,
  row: FleetNodeRow,
  publicKey: string,
  now: number,
  expiresAt: number,
  requestId: string,
): Promise<true | Response> {
  if ((row.enrollment_expires_at ?? 0) > now) return true;
  try {
    await env.DB.prepare(`UPDATE fleet_nodes SET created_at = ?, enrollment_expires_at = ?, updated_at = ?
      WHERE node_id = ? AND generation = 1 AND public_key = ? AND state = 'pending' AND enrollment_expires_at <= ?`)
      .bind(now, expiresAt, now, row.node_id, publicKey, now).run();
    return true;
  } catch {
    return errorResponse(requestId, 503, "FLEET_REGISTRY_UNAVAILABLE", "Soyuz could not renew the expired pending enrollment");
  }
}

async function insertPendingEnrollment(
  env: Env,
  nodeId: string,
  publicKey: string,
  now: number,
  expiresAt: number,
  requestId: string,
): Promise<true | Response> {
  try {
    await env.DB.prepare(`INSERT INTO fleet_nodes (
      node_id, generation, public_key, state, capabilities, capacity, enrollment_expires_at, created_at, updated_at
    ) SELECT ?, 1, ?, 'pending', '[]', 0, ?, ?, ?
    WHERE (SELECT COUNT(*) FROM fleet_nodes WHERE state = 'pending') < ?
    ON CONFLICT(node_id) DO NOTHING`)
      .bind(nodeId, publicKey, expiresAt, now, now, MAX_PENDING_ENROLLMENTS).run();
    return true;
  } catch (error) {
    const conflict = error instanceof Error && /unique/i.test(error.message);
    return errorResponse(requestId, conflict ? 409 : 503,
      conflict ? "PUBLIC_KEY_ALREADY_REGISTERED" : "FLEET_REGISTRY_UNAVAILABLE",
      conflict ? "This public key is already assigned to another node ID" : "Soyuz could not persist the pending enrollment");
  }
}

async function reserveEnrollmentNonce(
  request: Request,
  env: Env,
  nodeId: string,
  publicKey: string,
  now: number,
  requestId: string,
): Promise<Response | null> {
  try {
    const result = await env.DB.prepare(`
      INSERT INTO fleet_nonces(node_id, generation, nonce, expires_at)
      SELECT node_id, 1, ?, ? FROM fleet_nodes
      WHERE node_id = ? AND generation = 1 AND public_key = ? AND state = 'pending' AND enrollment_expires_at > ?
      ON CONFLICT(node_id, generation, nonce) DO NOTHING RETURNING nonce
    `).bind(request.headers.get("x-fleet-nonce"), Number(request.headers.get("x-fleet-time")) + 300_000,
      nodeId, publicKey, now).first<{ nonce: string }>();
    return result ? null : errorResponse(requestId, 409, "FLEET_REPLAY", "This enrollment proof has already been used or is no longer pending");
  } catch {
    return errorResponse(requestId, 503, "FLEET_REGISTRY_UNAVAILABLE", "Soyuz could not reserve the enrollment proof nonce");
  }
}

async function requestRotation(request: Request, env: Env, body: unknown, requestId: string): Promise<Response> {
  const parsed = EnrollmentSchema.safeParse(body);
  if (!parsed.success) return errorResponse(requestId, 422, "INVALID_FLEET_ROTATION", "Rotation proof requires one lowercase raw Ed25519 public key");
  const proof: FleetEnrollmentProof = parsed.data;
  const candidate = await validateRotationCandidate(request, env, proof.publicKey, requestId);
  if (candidate instanceof Response) return candidate;
  const now = Date.now();
  const expiresAt = now + ENROLLMENT_TTL_MS;
  const pending = await persistRotationProof(request, env, candidate, now, expiresAt, requestId);
  if (pending instanceof Response) return pending;
  return successResponse(requestId, {
    nodeId: candidate.current.node_id,
    generation: candidate.generation,
    state: "pending_rotation",
    fingerprint: await fingerprint(candidate.publicKey),
    expiresAt: new Date(pending.expiresAt).toISOString(),
  }, 202);
}

interface RotationCandidate {
  current: FleetNodeRow;
  generation: number;
  publicKey: string;
}

async function validateRotationCandidate(
  request: Request,
  env: Env,
  publicKey: string,
  requestId: string,
): Promise<RotationCandidate | Response> {
  const registration = await loadRotationRegistration(request, env, requestId);
  if (registration instanceof Response) return registration;
  const proofError = await verifyRotationCandidateProof(request, registration, publicKey, requestId);
  return proofError ?? { ...registration, publicKey };
}

async function loadRotationRegistration(
  request: Request,
  env: Env,
  requestId: string,
): Promise<Omit<RotationCandidate, "publicKey"> | Response> {
  const current = await readNode(env, request.headers.get("x-soyuz-worker-id") ?? "", requestId);
  if (current instanceof Response) return current;
  if (!current || current.state === "revoked" || current.state === "rejected") {
    return errorResponse(requestId, 403, "FLEET_NODE_NOT_ELIGIBLE", "This node cannot request key rotation");
  }
  const generation = current.generation + 1;
  if (generation > 999_999_999) return errorResponse(requestId, 409, "FLEET_GENERATION_EXHAUSTED", "This node cannot use another credential generation");
  return { current, generation };
}

async function verifyRotationCandidateProof(
  request: Request,
  registration: Omit<RotationCandidate, "publicKey">,
  publicKey: string,
  requestId: string,
): Promise<Response | null> {
  const { current, generation } = registration;
  const identity = signedIdentity(request, generation, requestId);
  if (identity instanceof Response) return identity;
  if (identity.nodeId !== current.node_id) return errorResponse(requestId, 401, "FLEET_PROOF_INVALID", "Rotation proof node ID does not match the registered node");
  if (publicKey === current.public_key) return errorResponse(requestId, 409, "FLEET_KEY_UNCHANGED", "Rotation requires a different public key");
  if (!(await verifyCandidateProof(request, publicKey, requestId))) {
    return errorResponse(requestId, 401, "FLEET_PROOF_INVALID", "Rotation proof does not match the proposed public key");
  }
  return null;
}

async function persistRotationProof(
  request: Request,
  env: Env,
  candidate: RotationCandidate,
  now: number,
  expiresAt: number,
  requestId: string,
): Promise<{ expiresAt: number } | Response> {
  const { current, publicKey, generation } = candidate;
  const effectiveExpiresAt = await persistRotationRecord(env, current.node_id, publicKey, generation, now, expiresAt, requestId);
  if (effectiveExpiresAt instanceof Response) return effectiveExpiresAt;
  try {
    const reserved = await env.DB.prepare(`INSERT INTO fleet_nonces(node_id, generation, nonce, expires_at)
      SELECT node_id, ?, ?, ? FROM fleet_rotation_requests
      WHERE node_id = ? AND generation = ? AND public_key = ? AND expires_at > ?
      ON CONFLICT(node_id, generation, nonce) DO NOTHING RETURNING nonce`)
      .bind(generation, request.headers.get("x-fleet-nonce"), Number(request.headers.get("x-fleet-time")) + 300_000,
        current.node_id, generation, publicKey, now).first<{ nonce: string }>();
    if (!reserved) return errorResponse(requestId, 409, "FLEET_REPLAY", "This rotation proof has already been used or is no longer pending");
    return { expiresAt: effectiveExpiresAt };
  } catch (error) {
    const uniqueConflict = error instanceof Error && /unique/i.test(error.message);
    return errorResponse(requestId, uniqueConflict ? 409 : 503,
      uniqueConflict ? "PUBLIC_KEY_ALREADY_REGISTERED" : "FLEET_REGISTRY_UNAVAILABLE",
      uniqueConflict ? "This public key is already assigned to a node or pending rotation" : "Soyuz could not persist the rotation proof");
  }
}

async function persistRotationRecord(
  env: Env,
  nodeId: string,
  publicKey: string,
  generation: number,
  now: number,
  expiresAt: number,
  requestId: string,
): Promise<number | Response> {
  const keyError = await checkRotationKeyOwner(env, nodeId, publicKey, requestId);
  if (keyError) return keyError;
  const existing = await readRotationRecord(env, nodeId, requestId);
  if (existing instanceof Response) return existing;
  if (hasConflictingRotation(existing, generation, publicKey, now)) {
    return errorResponse(requestId, 409, "FLEET_ROTATION_ALREADY_PENDING", "A different exact-key rotation proof is already pending for this node");
  }
  const effectiveExpiresAt = existing && existing.expires_at > now ? existing.expires_at : expiresAt;
  if (!existing || existing.expires_at <= now) {
    const insertError = await insertRotationRecord(env, nodeId, publicKey, generation, now, expiresAt, requestId);
    if (insertError) return insertError;
  }
  return effectiveExpiresAt;
}

async function checkRotationKeyOwner(env: Env, nodeId: string, publicKey: string, requestId: string): Promise<Response | null> {
  try {
    const owner = await env.DB.prepare(`SELECT node_id FROM fleet_nodes WHERE public_key = ?
      UNION ALL SELECT node_id FROM fleet_rotation_requests WHERE public_key = ? AND node_id <> ? LIMIT 1`)
      .bind(publicKey, publicKey, nodeId).first<{ node_id: string }>();
    return owner ? errorResponse(requestId, 409, "PUBLIC_KEY_ALREADY_REGISTERED", "This public key is already assigned to another node") : null;
  } catch {
    return errorResponse(requestId, 503, "FLEET_REGISTRY_UNAVAILABLE", "Soyuz could not verify the rotation key owner");
  }
}

async function readRotationRecord(env: Env, nodeId: string, requestId: string): Promise<RotationRequestRow | null | Response> {
  try {
    return await env.DB.prepare("SELECT generation, public_key, expires_at FROM fleet_rotation_requests WHERE node_id = ?")
      .bind(nodeId).first<RotationRequestRow>();
  } catch {
    return errorResponse(requestId, 503, "FLEET_REGISTRY_UNAVAILABLE", "Soyuz could not read the pending rotation proof");
  }
}

function hasConflictingRotation(
  existing: RotationRequestRow | null,
  generation: number,
  publicKey: string,
  now: number,
): boolean {
  return Boolean(existing && existing.expires_at > now
    && (existing.generation !== generation || existing.public_key !== publicKey));
}

async function insertRotationRecord(
  env: Env,
  nodeId: string,
  publicKey: string,
  generation: number,
  now: number,
  expiresAt: number,
  requestId: string,
): Promise<Response | null> {
  try {
    await env.DB.prepare(`INSERT INTO fleet_rotation_requests(node_id, generation, public_key, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(node_id) DO UPDATE SET generation = excluded.generation, public_key = excluded.public_key,
        created_at = excluded.created_at, expires_at = excluded.expires_at
      WHERE fleet_rotation_requests.expires_at <= excluded.created_at`)
      .bind(nodeId, generation, publicKey, now, expiresAt).run();
    return null;
  } catch (error) {
    const conflict = error instanceof Error && /unique/i.test(error.message);
    return errorResponse(requestId, conflict ? 409 : 503,
      conflict ? "PUBLIC_KEY_ALREADY_REGISTERED" : "FLEET_REGISTRY_UNAVAILABLE",
      conflict ? "This public key is already assigned to a node or pending rotation" : "Soyuz could not persist the rotation proof");
  }
}

async function recordHeartbeat(request: Request, env: Env, body: unknown, requestId: string): Promise<Response> {
  const parsed = HeartbeatSchema.safeParse(body);
  if (!parsed.success) return errorResponse(requestId, 422, "INVALID_FLEET_HEARTBEAT", "Heartbeat fields are invalid");
  const report: FleetHeartbeatReport = parsed.data;
  const principal = await authenticateHeartbeat(request, env, requestId);
  if (principal instanceof Response) return principal;
  const result = await persistHeartbeat(env, principal, report, Date.now(), requestId);
  if (result instanceof Response) return result;
  const data: FleetHeartbeatResult = { accepted: true, ...result, lastHeartbeatAt: iso(result.lastHeartbeatAt) };
  return successResponse(requestId, data);
}

async function authenticateHeartbeat(
  request: Request,
  env: Env,
  requestId: string,
): Promise<NodePrincipal | Response> {
  try {
    const principal = await verifyFleet(request, env.DB);
    return principal ?? errorResponse(requestId, 401, "FLEET_UNAUTHORIZED", "Fleet identity is missing, invalid, revoked, or replayed");
  } catch (error) {
    console.error(JSON.stringify({ event: "soyuz_fleet_heartbeat_auth_unavailable", errorClass: error instanceof Error ? error.name : "Error" }));
    return errorResponse(requestId, 503, "FLEET_IDENTITY_UNAVAILABLE", "Soyuz cannot verify the signed fleet identity");
  }
}

async function persistHeartbeat(
  env: Env,
  principal: NodePrincipal,
  report: FleetHeartbeatReport,
  now: number,
  requestId: string,
): Promise<{ recorded: boolean; lastHeartbeatAt: number | null; state: FleetHeartbeatState } | Response> {
  try {
    const row = await env.DB.prepare(`UPDATE fleet_nodes
      SET last_heartbeat_at = ?, reported_active = ?, software_version = ?, architecture = ?, updated_at = ?
      WHERE node_id = ? AND generation = ? AND state IN ('paused', 'enabled', 'draining')
        AND (last_heartbeat_at IS NULL OR last_heartbeat_at <= ? OR reported_active <> ?
          OR software_version IS NOT ? OR architecture IS NOT ?)
      RETURNING last_heartbeat_at, state`)
      .bind(now, report.active, report.softwareVersion ?? null, report.architecture ?? null, now,
        principal.nodeId, principal.generation, now - HEARTBEAT_WRITE_INTERVAL_MS,
        report.active, report.softwareVersion ?? null, report.architecture ?? null)
      .first<{ last_heartbeat_at: number; state: FleetHeartbeatState }>();
    if (row) return { recorded: true, lastHeartbeatAt: row.last_heartbeat_at, state: row.state };
    return await readThrottledHeartbeat(env, principal, requestId);
  } catch {
    return errorResponse(requestId, 503, "FLEET_HEARTBEAT_UNAVAILABLE", "Soyuz could not record the node heartbeat");
  }
}

async function readThrottledHeartbeat(
  env: Env,
  principal: NodePrincipal,
  requestId: string,
): Promise<{ recorded: false; lastHeartbeatAt: number | null; state: FleetHeartbeatState } | Response> {
  const current = await env.DB.prepare("SELECT last_heartbeat_at, state FROM fleet_nodes WHERE node_id = ? AND generation = ? AND state IN ('paused','enabled','draining')")
    .bind(principal.nodeId, principal.generation).first<{
      last_heartbeat_at: number | null;
      state: FleetHeartbeatState;
    }>();
  return current
    ? { recorded: false, lastHeartbeatAt: current.last_heartbeat_at, state: current.state }
    : errorResponse(requestId, 401, "FLEET_UNAUTHORIZED", "Fleet identity changed before the heartbeat was recorded");
}

async function listFleetNodes(env: Env, requestId: string): Promise<Response> {
  const now = Date.now();
  try {
    const rows = await env.DB.prepare(`SELECT
        n.node_id, n.generation, n.public_key, n.state, n.capabilities, n.capacity,
        n.enrollment_expires_at, n.created_at, n.updated_at, n.last_heartbeat_at,
        n.reported_active, n.software_version, n.architecture,
        (SELECT r.id FROM runs r WHERE r.worker_id = n.node_id
          AND r.status IN ('claimed', 'running', 'cancel_requested')
          ORDER BY r.created_at ASC, r.id ASC LIMIT 1) AS active_run_id,
        rotation.generation AS rotation_generation,
        rotation.public_key AS rotation_public_key,
        rotation.expires_at AS rotation_expires_at
      FROM fleet_nodes n
      LEFT JOIN fleet_rotation_requests rotation ON rotation.node_id = n.node_id AND rotation.expires_at > ?
      ORDER BY CASE n.state WHEN 'pending' THEN 0 WHEN 'enabled' THEN 1 WHEN 'draining' THEN 2
        WHEN 'paused' THEN 3 WHEN 'rejected' THEN 4 ELSE 5 END, n.node_id`)
      .bind(now).all<FleetNodeRow>();
    const nodes = await Promise.all((rows.results ?? []).map(async (row) => ({
      nodeId: row.node_id,
      generation: row.generation,
      state: row.state,
      fingerprint: await fingerprint(row.public_key),
      capacity: row.capacity,
      capabilities: parseCapabilities(row.capabilities),
      presence: presence(row, now),
      lastHeartbeatAt: iso(row.last_heartbeat_at),
      reportedActive: row.reported_active === 1,
      ...(row.active_run_id ? { activeRunId: row.active_run_id } : {}),
      ...(row.software_version ? { softwareVersion: row.software_version } : {}),
      ...(row.architecture ? { architecture: row.architecture } : {}),
      ...(row.enrollment_expires_at ? { enrollmentExpiresAt: new Date(row.enrollment_expires_at).toISOString() } : {}),
      ...(row.rotation_public_key && row.rotation_generation !== null ? {
        rotation: {
          generation: row.rotation_generation,
          fingerprint: await fingerprint(row.rotation_public_key),
          expiresAt: iso(row.rotation_expires_at),
        },
      } : {}),
    })));
    return successResponse(requestId, { nodes, heartbeatStaleAfterSeconds: FLEET_HEARTBEAT_STALE_AFTER_MS / 1_000 });
  } catch (error) {
    console.error(JSON.stringify({ event: "soyuz_fleet_registry_read_failed", errorClass: error instanceof Error ? error.name : "Error" }));
    return errorResponse(requestId, 503, "FLEET_REGISTRY_UNAVAILABLE", "Soyuz could not read the fleet registry");
  }
}

async function operateFleetNode(
  request: Request,
  env: Env,
  nodeId: string,
  requestId: string,
  actor: FleetOperatorActor,
): Promise<Response> {
  const actionResult = await readFleetAction(request, nodeId, requestId);
  if (actionResult instanceof Response) return actionResult;
  const actorId = `github:${actor.githubUserId}:${actor.githubLogin}`.slice(0, 200);
  const now = Date.now();
  const current = await readNode(env, nodeId, requestId);
  if (current instanceof Response) return current;
  if (!current) return errorResponse(requestId, 404, "FLEET_NODE_NOT_FOUND", "Fleet node was not found");
  if (actionResult.action === "rotate") return rotateNode(env, current, actionResult.expectedFingerprint, actorId, now, requestId);
  return applyFleetTransition(env, current, actionResult as FleetLifecycleAction, actorId, now, requestId);
}

async function readFleetAction(
  request: Request,
  nodeId: string,
  requestId: string,
): Promise<z.infer<typeof FleetActionSchema> | Response> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(nodeId)) return errorResponse(requestId, 404, "FLEET_NODE_NOT_FOUND", "Fleet node was not found");
  const body = await readJson(request, requestId);
  if (body instanceof Response) return body;
  const parsed = FleetActionSchema.safeParse(body);
  return parsed.success
    ? parsed.data
    : errorResponse(requestId, 422, "INVALID_FLEET_ACTION", "Fleet node action failed validation");
}

async function applyFleetTransition(
  env: Env,
  current: FleetNodeRow,
  action: FleetLifecycleAction,
  actorId: string,
  now: number,
  requestId: string,
): Promise<Response> {
  const currentFingerprint = await fingerprint(current.public_key);
  if (action.expectedFingerprint !== currentFingerprint) {
    return errorResponse(requestId, 409, "FLEET_KEY_MISMATCH", "The node key changed; refresh the Fleet view and confirm its complete fingerprint");
  }
  if (!transitionAllowed(current, action.action)) {
    return errorResponse(requestId, 409, "FLEET_STATE_CONFLICT", "This lifecycle action is not valid for the node's current state");
  }
  const nextState = nextFleetState(action.action);
  const capabilities = action.action === "approve" ? [...new Set(action.capabilities)].sort() : parseCapabilities(current.capabilities);
  const capacity = action.action === "approve" ? action.capacity : current.capacity;
  const expiry = null;
  const auditId = crypto.randomUUID();
  const details = JSON.stringify({
    fingerprint: currentFingerprint,
    ...(action.action === "approve" ? { capabilities, capacity } : {}),
  });
  const persisted = await persistFleetTransition(env, current, action.action, actorId, now,
    currentFingerprint, nextState, capabilities, capacity, expiry, auditId, details, requestId);
  if (persisted) return persisted;
  return successResponse(requestId, {
    nodeId: current.node_id,
    generation: current.generation,
    state: nextState,
    fingerprint: currentFingerprint,
    capacity,
    capabilities,
  });
}

async function persistFleetTransition(
  env: Env,
  current: FleetNodeRow,
  action: FleetActionInput["action"],
  actorId: string,
  now: number,
  currentFingerprint: string,
  nextState: FleetNodeRow["state"],
  capabilities: string[],
  capacity: number,
  expiry: null,
  auditId: string,
  details: string,
  requestId: string,
): Promise<Response | null> {
  try {
    const results = await env.DB.batch([
      env.DB.prepare(`UPDATE fleet_nodes SET state = ?, capabilities = ?, capacity = ?, enrollment_expires_at = ?, updated_at = ?
        WHERE node_id = ? AND generation = ? AND public_key = ? AND state = ?
          AND (? <> 'pending' OR enrollment_expires_at > ?)`)
        .bind(nextState, JSON.stringify(capabilities), capacity, expiry, now,
          current.node_id, current.generation, current.public_key, current.state,
          action === "approve" ? "pending" : "not-pending", now),
      env.DB.prepare(`INSERT INTO fleet_audit(audit_id,node_id,generation,action,actor,key_fingerprint,occurred_at,details_json)
        SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1`)
        .bind(auditId, current.node_id, current.generation, action, actorId, currentFingerprint, now, details),
    ]);
    return Number(results[0]?.meta?.changes ?? 0) === 1
      ? null
      : errorResponse(requestId, 409, "FLEET_STATE_CONFLICT", "The node changed before this lifecycle action was recorded");
  } catch (error) {
    console.error(JSON.stringify({ event: "soyuz_fleet_transition_failed", nodeId: current.node_id, action, errorClass: error instanceof Error ? error.name : "Error" }));
    return errorResponse(requestId, 503, "FLEET_REGISTRY_UNAVAILABLE", "Soyuz could not atomically record the lifecycle action");
  }
}

async function rotateNode(
  env: Env,
  current: FleetNodeRow,
  expectedFingerprint: string,
  actor: string,
  now: number,
  requestId: string,
): Promise<Response> {
  const result = await validateRotationCommit(env, current, expectedFingerprint, now, requestId);
  if (result instanceof Response) return result;
  const persisted = await commitRotation(env, current, result.rotation, result.fingerprint, actor, now, requestId);
  if (persisted) return persisted;
  return successResponse(requestId, {
    nodeId: current.node_id,
    generation: result.rotation.generation,
    state: "paused",
    fingerprint: result.fingerprint,
    capacity: current.capacity,
    capabilities: parseCapabilities(current.capabilities),
  });
}

async function validateRotationCommit(
  env: Env,
  current: FleetNodeRow,
  expectedFingerprint: string,
  now: number,
  requestId: string,
): Promise<{ rotation: RotationRequestRow; fingerprint: string } | Response> {
  if (current.state !== "paused" && current.state !== "draining") {
    return errorResponse(requestId, 409, "FLEET_NODE_NOT_DRAINED", "Pause or drain the node before rotating its key");
  }
  let active: { id: string } | null;
  try {
    active = await env.DB.prepare(`SELECT id FROM runs WHERE worker_id = ?
      AND status IN ('claimed', 'running', 'cancel_requested') LIMIT 1`)
      .bind(current.node_id).first<{ id: string }>();
  } catch {
    return errorResponse(requestId, 503, "RUN_READ_UNAVAILABLE", "Soyuz could not verify active run state before key rotation");
  }
  if (active) return errorResponse(requestId, 409, "FLEET_NODE_HAS_ACTIVE_RUN", "Reconcile the current run before rotating this node's key");
  let rotation: RotationRequestRow | null;
  try {
    rotation = await env.DB.prepare(`SELECT generation, public_key, expires_at FROM fleet_rotation_requests
      WHERE node_id = ? AND expires_at > ?`).bind(current.node_id, now).first<RotationRequestRow>();
  } catch {
    return errorResponse(requestId, 503, "FLEET_REGISTRY_UNAVAILABLE", "Soyuz could not read the pending rotation proof");
  }
  if (!rotation) return errorResponse(requestId, 409, "FLEET_ROTATION_PROOF_REQUIRED", "A fresh signed proof from the proposed key is required before rotation");
  const nextFingerprint = await fingerprint(rotation.public_key);
  if (nextFingerprint !== expectedFingerprint) {
    return errorResponse(requestId, 409, "FLEET_KEY_MISMATCH", "The proposed rotation key changed; confirm the complete pending fingerprint");
  }
  if (rotation.generation !== current.generation + 1) {
    return errorResponse(requestId, 409, "FLEET_GENERATION_CONFLICT", "The pending key generation is stale");
  }
  return { rotation, fingerprint: nextFingerprint };
}

async function commitRotation(
  env: Env,
  current: FleetNodeRow,
  rotation: RotationRequestRow,
  nextFingerprint: string,
  actor: string,
  now: number,
  requestId: string,
): Promise<Response | null> {
  const auditId = crypto.randomUUID();
  const details = JSON.stringify({ previousFingerprint: await fingerprint(current.public_key), fingerprint: nextFingerprint });
  try {
    const results = await env.DB.batch([
      env.DB.prepare(`UPDATE fleet_nodes SET generation = ?, public_key = ?, state = 'paused',
        enrollment_expires_at = NULL, last_heartbeat_at = NULL, reported_active = 0,
        software_version = NULL, architecture = NULL, updated_at = ?
        WHERE node_id = ? AND generation = ? AND public_key = ? AND state IN ('paused','draining')
          AND EXISTS (SELECT 1 FROM fleet_rotation_requests proof WHERE proof.node_id = fleet_nodes.node_id
            AND proof.generation = ? AND proof.public_key = ? AND proof.expires_at > ?)
          AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.worker_id = fleet_nodes.node_id
            AND r.status IN ('claimed','running','cancel_requested'))`)
        .bind(rotation.generation, rotation.public_key, now,
          current.node_id, current.generation, current.public_key,
          rotation.generation, rotation.public_key, now),
      env.DB.prepare(`INSERT INTO fleet_audit(audit_id,node_id,generation,action,actor,key_fingerprint,occurred_at,details_json)
        SELECT ?, ?, ?, 'rotate', ?, ?, ?, ? WHERE changes() = 1`)
        .bind(auditId, current.node_id, rotation.generation, actor, nextFingerprint, now, details),
      env.DB.prepare(`DELETE FROM fleet_rotation_requests
        WHERE node_id = ? AND generation = ? AND public_key = ?
          AND EXISTS (SELECT 1 FROM fleet_audit audit
            WHERE audit.audit_id = ? AND audit.node_id = ? AND audit.generation = ? AND audit.action = 'rotate')`)
        .bind(current.node_id, rotation.generation, rotation.public_key,
          auditId, current.node_id, rotation.generation),
    ]);
    if (Number(results[0]?.meta?.changes ?? 0) !== 1) {
      return errorResponse(requestId, 409, "FLEET_STATE_CONFLICT", "The node or pending rotation changed before key rotation");
    }
    return null;
  } catch (error) {
    const keyConflict = error instanceof Error && /unique/i.test(error.message);
    if (keyConflict) return errorResponse(requestId, 409, "PUBLIC_KEY_ALREADY_REGISTERED", "The proposed key is already assigned to another node");
    return errorResponse(requestId, 503, "FLEET_REGISTRY_UNAVAILABLE", "Soyuz could not atomically rotate the node key");
  }
}

function transitionAllowed(current: FleetNodeRow, action: FleetLifecycleActionName): boolean {
  const allowedStates: Record<FleetLifecycleActionName, readonly FleetNodeRow["state"][]> = {
    approve: ["pending"],
    reject: ["pending"],
    enable: ["paused"],
    drain: ["enabled"],
    pause: ["enabled", "draining"],
    revoke: ["pending", "paused", "enabled", "draining"],
  };
  if (!allowedStates[action].includes(current.state)) return false;
  return action !== "enable" || current.capacity >= 1 && parseCapabilities(current.capabilities).length > 0;
}

function nextFleetState(action: FleetLifecycleActionName): FleetNodeRow["state"] {
  const next: Record<FleetLifecycleActionName, FleetNodeRow["state"]> = {
    approve: "paused",
    reject: "rejected",
    enable: "enabled",
    drain: "draining",
    pause: "paused",
    revoke: "revoked",
  };
  return next[action];
}

function presence(row: FleetNodeRow, now: number): "online" | "idle" | "busy" | "stale" | "unknown" {
  if (row.last_heartbeat_at === null) return "unknown";
  if (now - row.last_heartbeat_at > FLEET_HEARTBEAT_STALE_AFTER_MS) return "stale";
  if (row.active_run_id) return "busy";
  return row.reported_active === 1 ? "online" : "idle";
}

function workerRunId(pathname: string): string | null {
  const parts = pathname.split("/").filter(Boolean);
  return parts.length >= 4 && parts[0] === "v1" && parts[1] === "worker" && parts[2] === "runs" && isUuid(parts[3]!)
    ? parts[3]! : null;
}

function isWorkerCallbackPath(pathname: string): boolean {
  const parts = pathname.split("/").filter(Boolean);
  return parts.length === 5 && parts[0] === "v1" && parts[1] === "worker" && parts[2] === "runs"
    && ["claim", "started", "events", "completed", "failed", "cancelled"].includes(parts[4]!);
}

async function registeredNodeExists(env: Env, nodeId: string): Promise<boolean> {
  return Boolean(await env.DB.prepare("SELECT 1 AS registered FROM fleet_nodes WHERE node_id = ?").bind(nodeId).first());
}

async function pendingEnrollmentCount(env: Env): Promise<number> {
  const result = await env.DB.prepare("SELECT COUNT(*) AS count FROM fleet_nodes WHERE state = 'pending'")
    .first<{ count: number }>();
  return Number(result?.count ?? MAX_PENDING_ENROLLMENTS);
}

async function readNode(env: Env, nodeId: string, requestId: string): Promise<FleetNodeRow | null | Response> {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(nodeId)) return null;
  try {
    return await env.DB.prepare(`SELECT node_id, generation, public_key, state, capabilities, capacity,
      enrollment_expires_at, created_at, updated_at, last_heartbeat_at, reported_active,
      software_version, architecture, NULL AS active_run_id, NULL AS rotation_generation,
      NULL AS rotation_public_key, NULL AS rotation_expires_at
      FROM fleet_nodes WHERE node_id = ?`).bind(nodeId).first<FleetNodeRow>();
  } catch {
    return errorResponse(requestId, 503, "FLEET_REGISTRY_UNAVAILABLE", "Soyuz could not read the fleet registry");
  }
}

async function readJson(request: Request, requestId: string): Promise<unknown | Response> {
  try {
    return await parseJsonBody(request, requestId);
  } catch (error) {
    return error instanceof ApiError
      ? error.toResponse(requestId)
      : errorResponse(requestId, 400, "INVALID_JSON", "Request body must be valid JSON");
  }
}

function signedIdentity(request: Request, generation: number, requestId: string): { nodeId: string } | Response {
  const nodeId = request.headers.get("x-soyuz-worker-id") ?? "";
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(nodeId)) {
    return errorResponse(requestId, 400, "FLEET_NODE_ID_INVALID", "Node ID must contain 1 to 64 ASCII letters, digits, hyphens, or underscores");
  }
  if (request.headers.get("x-fleet-generation") !== String(generation)) {
    return errorResponse(requestId, 401, "FLEET_GENERATION_INVALID", "The signed generation is not the expected node generation");
  }
  if (!isUuid(request.headers.get("idempotency-key") ?? "")) {
    return errorResponse(requestId, 400, "IDEMPOTENCY_KEY_REQUIRED", "Fleet node requests require a UUID idempotency key");
  }
  return { nodeId };
}

async function verifyCandidateProof(request: Request, publicKey: string, requestId: string): Promise<boolean> {
  try {
    return await verifyFleetProof(request, publicKey);
  } catch (error) {
    console.error(JSON.stringify({ event: "soyuz_fleet_proof_check_failed", requestId, errorClass: error instanceof Error ? error.name : "Error" }));
    return false;
  }
}

async function fingerprint(publicKeyHex: string): Promise<string> {
  const bytes = new Uint8Array(publicKeyHex.match(/.{2}/g)?.map((pair) => Number.parseInt(pair, 16)) ?? []);
  return sha256Hex(bytes);
}

function parseCapabilities(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((item) => typeof item === "string") ? parsed : [];
  } catch {
    return [];
  }
}

function iso(value: number | null): string | null {
  if (value === null || !Number.isFinite(value) || value <= 0) return null;
  try {
    return new Date(value).toISOString();
  } catch {
    return null;
  }
}
