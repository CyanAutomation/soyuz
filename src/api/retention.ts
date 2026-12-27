import type { Env } from "../env";
import { MAXIMUM_RETENTION_DAYS } from "../persistence/retention-policy";
import { recordArtifactReconciliationMetric } from "./artifact-reconciliation";
import { sha256Hex } from "../lib/sha256";

const RUN_EXPIRY_BATCH_SIZE = 30;
const ARTIFACT_DELETION_BATCH_SIZE = 100;
const ARTIFACT_DELETION_BATCHES_PER_SWEEP = 10;
const FLEET_AUDIT_EXPIRY_BATCH_SIZE = 100;
const FLEET_CREDENTIAL_EXPIRY_BATCH_SIZE = 100;
const FLEET_PENDING_EXPIRY_BATCH_SIZE = 50;
const FLEET_AUDIT_RETENTION_MS = MAXIMUM_RETENTION_DAYS * 24 * 60 * 60 * 1_000;

/** Prune only expired audit rows, with a bounded D1 batch and no public deletion route. */
export async function purgeExpiredFleetAudit(env: Env, at = new Date()): Promise<number> {
  const now = at.getTime();
  if (!Number.isFinite(now)) throw new TypeError("audit retention time must be valid");
  const cutoff = now - FLEET_AUDIT_RETENTION_MS;
  const result = await env.DB.prepare(`
    DELETE FROM fleet_audit
    WHERE audit_id IN (
      SELECT audit_id FROM fleet_audit
      WHERE occurred_at <= ?
      ORDER BY occurred_at ASC, audit_id ASC
      LIMIT ?
    )
  `).bind(cutoff, FLEET_AUDIT_EXPIRY_BATCH_SIZE).run();
  return Number(result.meta?.changes ?? 0);
}

/** Expire replay proofs and pending node credentials in bounded batches. */
export async function purgeExpiredFleetCredentials(env: Env, at = new Date()): Promise<{
  nonces: number;
  rotations: number;
  pendingEnrollments: number;
}> {
  const now = at.getTime();
  if (!Number.isFinite(now)) throw new TypeError("fleet credential retention time must be valid");
  const expiredPending = await env.DB.prepare(`SELECT node_id, generation, public_key FROM fleet_nodes
    WHERE state = 'pending' AND enrollment_expires_at <= ?
    ORDER BY enrollment_expires_at ASC, node_id ASC LIMIT ?`)
    .bind(now, FLEET_PENDING_EXPIRY_BATCH_SIZE).all<{ node_id: string; generation: number; public_key: string }>();
  const statements: D1PreparedStatement[] = [];
  for (const node of expiredPending.results ?? []) {
    const keyBytes = new Uint8Array(node.public_key.match(/.{2}/g)?.map((pair) => Number.parseInt(pair, 16)) ?? []);
    const keyFingerprint = await sha256Hex(keyBytes);
    statements.push(env.DB.prepare(`UPDATE fleet_nodes SET state = 'rejected', enrollment_expires_at = NULL, updated_at = ?
      WHERE node_id = ? AND generation = ? AND public_key = ? AND state = 'pending' AND enrollment_expires_at <= ?`)
      .bind(now, node.node_id, node.generation, node.public_key, now));
    statements.push(env.DB.prepare(`INSERT INTO fleet_audit(
        audit_id,node_id,generation,action,actor,key_fingerprint,occurred_at,details_json
      ) SELECT ?, ?, ?, 'reject', 'system:enrollment-expiry', ?, ?, ? WHERE changes() = 1`)
      .bind(crypto.randomUUID(), node.node_id, node.generation, keyFingerprint, now,
        JSON.stringify({ reason: "enrollment_expired", fingerprint: keyFingerprint })));
  }
  const pendingResults = statements.length ? await env.DB.batch(statements) : [];
  const pendingEnrollments = pendingResults.reduce((count, result, index) =>
    index % 2 === 0 ? count + Number(result.meta?.changes ?? 0) : count, 0);
  const [nonceResult, rotationResult] = await Promise.all([
    env.DB.prepare(`DELETE FROM fleet_nonces WHERE rowid IN (
      SELECT rowid FROM fleet_nonces WHERE expires_at < ? ORDER BY expires_at ASC, node_id ASC LIMIT ?
    )`).bind(now, FLEET_CREDENTIAL_EXPIRY_BATCH_SIZE).run(),
    env.DB.prepare(`DELETE FROM fleet_rotation_requests WHERE node_id IN (
      SELECT node_id FROM fleet_rotation_requests WHERE expires_at <= ? ORDER BY expires_at ASC, node_id ASC LIMIT ?
    )`).bind(now, FLEET_CREDENTIAL_EXPIRY_BATCH_SIZE).run(),
  ]);
  return {
    nonces: Number(nonceResult.meta?.changes ?? 0),
    rotations: Number(rotationResult.meta?.changes ?? 0),
    pendingEnrollments,
  };
}

/** Delete canonical runs only after their creation-anchored 90-day deadline. */
export async function purgeOldRuns(env: Env, at = new Date()): Promise<number> {
  const cutoff = at.toISOString();
  const page = await env.DB.prepare(`
    SELECT id FROM runs WHERE expires_at <= ?
    ORDER BY expires_at ASC, id ASC LIMIT ?
  `).bind(cutoff, RUN_EXPIRY_BATCH_SIZE).all<{ id: string }>();
  let deleted = 0;
  let queued = 0;

  for (const { id } of page.results ?? []) {
    const results = await env.DB.batch([
      env.DB.prepare(`INSERT OR IGNORE INTO artifact_deletion_queue (object_key, queued_at)
        SELECT object_key, ? FROM run_artifacts WHERE run_id = ? AND expires_at <= ?`)
        .bind(cutoff, id, cutoff),
      env.DB.prepare(`INSERT OR IGNORE INTO artifact_deletion_queue (object_key, queued_at)
        SELECT object_key, ? FROM publication_manifest_artifacts WHERE run_id = ? AND expires_at <= ?`)
        .bind(cutoff, id, cutoff),
      env.DB.prepare(`DELETE FROM publication_events WHERE run_id = ? AND expires_at <= ?`).bind(id, cutoff),
      env.DB.prepare(`DELETE FROM publications WHERE run_id = ? AND expires_at <= ?`).bind(id, cutoff),
      env.DB.prepare(`DELETE FROM publication_intents WHERE run_id = ? AND expires_at <= ?`).bind(id, cutoff),
      env.DB.prepare(`DELETE FROM publication_manifest_artifacts WHERE run_id = ? AND expires_at <= ?`).bind(id, cutoff),
      env.DB.prepare(`DELETE FROM run_events WHERE run_id = ? AND expires_at <= ?`).bind(id, cutoff),
      env.DB.prepare(`DELETE FROM run_artifacts WHERE run_id = ? AND expires_at <= ?`).bind(id, cutoff),
      env.DB.prepare(`DELETE FROM run_idempotency_keys WHERE run_id = ? AND expires_at <= ?`).bind(id, cutoff),
      env.DB.prepare(`DELETE FROM runs WHERE id = ? AND expires_at <= ?`).bind(id, cutoff),
    ]);
    queued += Number(results[0]?.meta?.changes ?? 0) + Number(results[1]?.meta?.changes ?? 0);
    deleted += Number(results[9]?.meta?.changes ?? 0);
  }

  const deletion = await purgeQueuedArtifactObjects(env, cutoff);
  const expiredFleetCredentials = await purgeExpiredFleetCredentials(env, at);
  const expiredFleetAudit = await purgeExpiredFleetAudit(env, at);
  console.info({
    event: "soyuz.retention.sweep",
    expiredRuns: deleted,
    expiredFleetAudit,
    expiredFleetCredentials,
    newlyQueuedObjects: queued,
    deletedObjects: deletion.deleted,
    failedBatches: deletion.failedBatches,
    at: cutoff,
  });
  return deleted;
}

/** Compatibility entry point; publication expiry now follows its canonical run deadline. */
export async function purgeExpiredPublicationManifests(env: Env, at = new Date()): Promise<number> {
  return purgeOldRuns(env, at);
}

/** Request payloads expire with the owning run. There is no separate 365-day redaction window. */
export async function purgeExpiredRunRequests(_env: Env, _at = new Date()): Promise<number> {
  return 0;
}

export async function purgeQueuedArtifactObjects(env: Env, sweepAt: string): Promise<{ deleted: number; failedBatches: number }> {
  if (!env.ARTIFACTS) return { deleted: 0, failedBatches: 0 };
  let deleted = 0;
  let failedBatches = 0;
  for (let batch = 0; batch < ARTIFACT_DELETION_BATCHES_PER_SWEEP; batch += 1) {
    const rows = await env.DB.prepare(`
      SELECT object_key FROM artifact_deletion_queue
      WHERE last_attempt_at IS NULL OR last_attempt_at < ?
      ORDER BY last_attempt_at ASC, queued_at ASC, object_key ASC LIMIT ?
    `).bind(sweepAt, ARTIFACT_DELETION_BATCH_SIZE).all<{ object_key: string }>();
    const objectKeys = (rows.results ?? []).map((row) => row.object_key);
    if (!objectKeys.length) break;
    const placeholders = objectKeys.map(() => "?").join(", ");
    try {
      await env.ARTIFACTS.delete(objectKeys);
      await env.DB.prepare(`DELETE FROM artifact_deletion_queue WHERE object_key IN (${placeholders})`)
        .bind(...objectKeys).run();
      deleted += objectKeys.length;
    } catch {
      await env.DB.prepare(`UPDATE artifact_deletion_queue SET last_attempt_at = ? WHERE object_key IN (${placeholders})`)
        .bind(sweepAt, ...objectKeys).run().catch(() => undefined);
      failedBatches += 1;
    }
  }
  if (failedBatches) {
    await recordArtifactReconciliationMetric(env, "cleanup_failure", new Date(sweepAt), failedBatches).catch(() => undefined);
    console.warn({ event: "soyuz.artifact.cleanup_failed", failedBatches, at: sweepAt });
  }
  return { deleted, failedBatches };
}
