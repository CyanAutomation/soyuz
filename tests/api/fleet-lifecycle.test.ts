import { beforeEach, describe, expect, it } from "vitest";
import * as support from "../support/api-test-helpers";
import type { Env } from "../support/api-test-helpers";
import { purgeExpiredFleetCredentials } from "../../src/api/retention";

const { clearDatabase, handleRequest, handleDashboardApiRequest, testEnv, submit, claimRun, validRequest } = support;
const origin = "https://soyuz.test";
const actorContext = {
  auth: { token: "operator-test-token", audience: `${origin}/`, scope: ["soyuz:read", "soyuz:fleet:manage"] },
  props: { githubUserId: "123", githubLogin: "allowed-test-user" },
} as unknown as ExecutionContext;

type SigningKey = CryptoKeyPair & { publicHex: string };

async function createSigningKey(): Promise<SigningKey> {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { ...pair, publicHex: hex(raw) };
}

function hex(value: Uint8Array): string {
  return Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function keyFingerprint(key: SigningKey): Promise<string> {
  const raw = new Uint8Array(key.publicHex.match(/.{2}/g)!.map((pair) => Number.parseInt(pair, 16)));
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", raw)));
}

async function signedNodeRequest(
  key: SigningKey,
  nodeId: string,
  generation: number,
  path: string,
  body: unknown,
  nonce = crypto.randomUUID().replaceAll("-", ""),
  idempotencyKey = crypto.randomUUID(),
  claimCallbackId = "",
  options: { method?: string; rawBody?: string; contentType?: string; artifactName?: string; artifactKind?: string } = {},
): Promise<Request> {
  const url = `${origin}${path}`;
  const bodyText = options.rawBody ?? (body === undefined ? "" : JSON.stringify(body));
  const method = options.method ?? (body === undefined ? "GET" : "POST");
  const timestamp = Date.now().toString();
  const contentType = options.contentType ?? (body === undefined ? "" : "application/json");
  const artifactName = options.artifactName ?? "";
  const artifactKind = options.artifactKind ?? "";
  const fields = [nodeId, String(generation), timestamp, nonce, claimCallbackId, contentType, artifactName, artifactKind, idempotencyKey];
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bodyText));
  const message = ["soyuz-fleet-v1", method, url, ...fields, hex(new Uint8Array(digest))].join("\n");
  const signature = hex(new Uint8Array(await crypto.subtle.sign("Ed25519", key.privateKey, new TextEncoder().encode(message))));
  const headers = new Headers({
    "x-soyuz-worker-id": nodeId,
    "x-fleet-generation": String(generation),
    "x-fleet-time": timestamp,
    "x-fleet-nonce": nonce,
    "x-soyuz-claim-callback-id": claimCallbackId,
    "x-artifact-name": artifactName,
    "x-artifact-kind": artifactKind,
    "idempotency-key": idempotencyKey,
    "x-fleet-signature": signature,
  });
  if (contentType) headers.set("content-type", contentType);
  return new Request(url, { method, headers, body: bodyText || undefined });
}

async function signedEnroll(env: Env, key: SigningKey, nodeId: string, nonce?: string) {
  const request = await signedNodeRequest(key, nodeId, 1, "/v1/worker/fleet/enroll", { publicKey: key.publicHex }, nonce);
  return handleRequest(request, env);
}

async function dashboardCall(env: Env, path: string, method = "GET", body?: unknown, context = actorContext) {
  const request = new Request(`${origin}${path}`, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await handleDashboardApiRequest(request, env, context);
  return { response, body: await response.json() as any };
}

function instrumentDatabase(database: Env["DB"]) {
  const operations: Array<{ kind: string; rowsRead: number; rowsWritten: number }> = [];
  const statementSql = new WeakMap<object, string>();
  const statementOriginal = new WeakMap<object, D1PreparedStatement>();
  const record = (sql: string, meta: { rows_read?: number; rows_written?: number }) => operations.push({
    kind: /^\s*(select|insert|update|delete)/i.exec(sql)?.[1]?.toLowerCase() ?? "other",
    rowsRead: Number(meta.rows_read ?? 0),
    rowsWritten: Number(meta.rows_written ?? 0),
  });
  const wrapped = {
    prepare(sql: string) {
      const statement = database.prepare(sql);
      return {
        bind(...values: unknown[]) {
          const bound = statement.bind(...values);
          const proxy = {
            async first<T>() {
              const result = await bound.all<T>();
              record(sql, result.meta ?? {});
              return result.results?.[0] ?? null;
            },
            async all<T>() {
              const result = await bound.all<T>();
              record(sql, result.meta ?? {});
              return result;
            },
            async run() {
              const result = await bound.run();
              record(sql, result.meta ?? {});
              return result;
            },
          };
          statementSql.set(proxy, sql);
          statementOriginal.set(proxy, bound);
          return proxy;
        },
      };
    },
    async batch(statements: object[]) {
      const result = await database.batch(statements.map((statement) => statementOriginal.get(statement)!));
      result.forEach((item, index) => record(statementSql.get(statements[index]!) ?? "", item.meta ?? {}));
      return result;
    },
  } as unknown as Env["DB"];
  return { DB: wrapped, operations };
}

describe("fleet node enrollment and operator lifecycle", () => {
  beforeEach(clearDatabase);

  it("persists signed enrollment as pending, rejects key substitution, and fences nonce replay", async () => {
    const { bindings } = testEnv({ oauth: true });
    const key = await createSigningKey();
    const nonce = crypto.randomUUID().replaceAll("-", "");

    const validProof = await signedNodeRequest(key, "node-alpha", 1, "/v1/worker/fleet/enroll", { publicKey: key.publicHex });
    const tamperedBody = await handleRequest(new Request(validProof.url, {
      method: "POST", headers: validProof.headers, body: JSON.stringify({ publicKey: "0".repeat(64) }),
    }), bindings);
    expect(tamperedBody.status).toBe(401);
    const badSignature = new Request(validProof.url, { method: "POST", headers: validProof.headers, body: JSON.stringify({ publicKey: key.publicHex }) });
    badSignature.headers.set("x-fleet-signature", "0".repeat(128));
    expect((await handleRequest(badSignature, bindings)).status).toBe(401);
    expect((await handleRequest(await signedNodeRequest(key, "node-alpha", 2, "/v1/worker/fleet/enroll", { publicKey: key.publicHex }), bindings)).status).toBe(401);

    const first = await signedEnroll(bindings, key, "node-alpha", nonce);
    expect(first.status).toBe(202);
    expect(await first.json()).toMatchObject({ data: { nodeId: "node-alpha", state: "pending" } });

    const sameIdentity = await signedEnroll(bindings, key, "node-alpha");
    expect(sameIdentity.status).toBe(202);
    const replay = await signedEnroll(bindings, key, "node-alpha", nonce);
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({ error: { code: "FLEET_REPLAY" } });

    const replacement = await createSigningKey();
    const replacedId = await signedEnroll(bindings, replacement, "node-alpha");
    expect(replacedId.status).toBe(409);
    expect(await replacedId.json()).toMatchObject({ error: { code: "NODE_ID_REPLACEMENT_REQUIRED" } });

    const row = await bindings.DB.prepare("SELECT node_id, generation, public_key, state, capacity, capabilities FROM fleet_nodes WHERE node_id = ?")
      .bind("node-alpha").first<Record<string, unknown>>();
    expect(row).toMatchObject({ node_id: "node-alpha", generation: 1, public_key: key.publicHex, state: "pending", capacity: 0, capabilities: "[]" });
  });

  it("lets an expired pending proof restart a bounded enrollment window with a fresh signed nonce", async () => {
    const { bindings } = testEnv();
    const key = await createSigningKey();
    expect((await signedEnroll(bindings, key, "node-retry")).status).toBe(202);
    const now = Date.now();
    await bindings.DB.prepare("UPDATE fleet_nodes SET created_at = ?, updated_at = ?, enrollment_expires_at = ? WHERE node_id = ?")
      .bind(now - 700_000, now - 700_000, now - 100_000, "node-retry").run();

    const retry = await signedEnroll(bindings, key, "node-retry");
    expect(retry.status).toBe(202);
    const row = await bindings.DB.prepare("SELECT created_at, updated_at, enrollment_expires_at FROM fleet_nodes WHERE node_id = ?")
      .bind("node-retry").first<{ created_at: number; updated_at: number; enrollment_expires_at: number }>();
    expect(row?.created_at).toBeGreaterThan(now - 700_000);
    expect(row?.updated_at).toBeGreaterThan(now - 700_000);
    expect(row?.enrollment_expires_at).toBeGreaterThan(Date.now());
    expect(row!.enrollment_expires_at - row!.created_at).toBeLessThanOrEqual(600_000);
  });

  it("requires exact fingerprint approval, starts paused, audits lifecycle, and reports heartbeat status", async () => {
    const { bindings } = testEnv({ oauth: true });
    const key = await createSigningKey();
    const enrolled = await signedEnroll(bindings, key, "node-beta");
    expect(enrolled.status).toBe(202);
    const fingerprint = await keyFingerprint(key);
    const base = "/dashboard/api/fleet/nodes/node-beta/actions";

    const mismatch = await dashboardCall(bindings, base, "POST", {
      action: "approve", expectedFingerprint: "0".repeat(64), capacity: 1, capabilities: ["task:patch"],
    });
    expect(mismatch.response.status).toBe(409);
    expect(mismatch.body.error.code).toBe("FLEET_KEY_MISMATCH");

    const approved = await dashboardCall(bindings, base, "POST", {
      action: "approve", expectedFingerprint: fingerprint, capacity: 1, capabilities: ["task:patch", "task:inspect"],
    });
    expect(approved.response.status).toBe(200);
    expect(approved.body.data).toMatchObject({ nodeId: "node-beta", state: "paused", capacity: 1 });

    const cannotClaim = await handleRequest(
      await signedNodeRequest(key, "node-beta", 1, "/v1/worker/assignments/claim", { requestId: crypto.randomUUID(), available: 1 }),
      { ...bindings, FLEET_ASSIGNMENTS_ENABLED: "true" },
    );
    expect(cannotClaim.status).toBe(403);

    for (const action of ["enable", "drain", "pause", "enable"] as const) {
      const result = await dashboardCall(bindings, base, "POST", { action, expectedFingerprint: fingerprint });
      expect(result.response.status).toBe(200);
    }

    const heartbeat = await handleRequest(
      await signedNodeRequest(key, "node-beta", 1, "/v1/worker/fleet/heartbeat", { active: 0, softwareVersion: "1.2.3", architecture: "arm64" }),
      bindings,
    );
    expect(heartbeat.status).toBe(200);

    const listed = await dashboardCall(bindings, "/dashboard/api/fleet/nodes");
    expect(listed.response.status).toBe(200);
    const node = listed.body.data.nodes.find((item: { nodeId: string }) => item.nodeId === "node-beta");
    expect(node).toMatchObject({
      nodeId: "node-beta", state: "enabled", presence: "idle", capacity: 1,
      capabilities: ["task:inspect", "task:patch"], softwareVersion: "1.2.3", architecture: "arm64",
    });
    expect(node.lastHeartbeatAt).toBeTypeOf("string");

    const audit = await bindings.DB.prepare("SELECT action, actor FROM fleet_audit WHERE node_id = ? ORDER BY occurred_at, audit_id")
      .bind("node-beta").all<{ action: string; actor: string }>();
    expect((audit.results ?? []).map((row) => row.action)).toEqual(["approve", "enable", "drain", "pause", "enable"]);
    expect((audit.results ?? []).every((row) => row.actor.includes("123"))).toBe(true);
  });

  it("records local D1 row-read/write metadata for heartbeat and Fleet dashboard status", async () => {
    const { bindings } = testEnv({ oauth: true });
    const idleKey = await createSigningKey();
    const activeKey = await createSigningKey();
    const activeRun = await submit(bindings, {}, crypto.randomUUID());
    const runId = activeRun.body.data.id as string;
    const claimId = "019b3000-0000-7000-8000-000000000221";
    expect((await claimRun(bindings, runId, "node-metrics-active", claimId)).response.status).toBe(200);
    for (const [key, nodeId] of [[idleKey, "node-metrics-idle"], [activeKey, "node-metrics-active"]] as const) {
      expect((await signedEnroll(bindings, key, nodeId)).status).toBe(202);
      const fingerprint = await keyFingerprint(key);
      const actionPath = `/dashboard/api/fleet/nodes/${nodeId}/actions`;
      expect((await dashboardCall(bindings, actionPath, "POST", {
        action: "approve", expectedFingerprint: fingerprint, capacity: 1, capabilities: ["task:patch"],
      })).response.status).toBe(200);
      expect((await dashboardCall(bindings, actionPath, "POST", { action: "enable", expectedFingerprint: fingerprint })).response.status).toBe(200);
    }

    const instrumented = instrumentDatabase(bindings.DB);
    const measuredEnv = { ...bindings, DB: instrumented.DB };
    const heartbeat = await handleRequest(await signedNodeRequest(idleKey, "node-metrics-idle", 1,
      "/v1/worker/fleet/heartbeat", { active: 0 }), measuredEnv);
    expect(heartbeat.status).toBe(200);
    expect((await dashboardCall(measuredEnv, "/dashboard/api/fleet/nodes")).response.status).toBe(200);
    const idleTotals = instrumented.operations.reduce((result, item) => ({
      statements: result.statements + 1,
      rowsRead: result.rowsRead + item.rowsRead,
      rowsWritten: result.rowsWritten + item.rowsWritten,
    }), { statements: 0, rowsRead: 0, rowsWritten: 0 });
    instrumented.operations.length = 0;
    const started = await handleRequest(await signedNodeRequest(activeKey, "node-metrics-active", 1,
      `/v1/worker/runs/${runId}/started`, {
        contractVersion: "1", callbackId: crypto.randomUUID(), claimCallbackId: claimId, workerId: "node-metrics-active",
      }, crypto.randomUUID().replaceAll("-", ""), crypto.randomUUID(), claimId), measuredEnv);
    expect(started.status).toBe(200);
    const activeTotals = instrumented.operations.reduce((result, item) => ({
      statements: result.statements + 1,
      rowsRead: result.rowsRead + item.rowsRead,
      rowsWritten: result.rowsWritten + item.rowsWritten,
    }), { statements: 0, rowsRead: 0, rowsWritten: 0 });
    expect(idleTotals).toEqual({ statements: 4, rowsRead: 17, rowsWritten: 5 });
    expect(activeTotals).toEqual({ statements: 10, rowsRead: 35, rowsWritten: 15 });
    expect(activeTotals.statements).toBeGreaterThan(4);
    expect(activeTotals.rowsRead).toBeGreaterThan(0);
    expect(activeTotals.rowsWritten).toBeGreaterThan(0);

    const cleanupAt = Date.now();
    await bindings.DB.prepare("INSERT INTO fleet_nonces(node_id,generation,nonce,expires_at) VALUES (?,1,?,?)")
      .bind("node-metrics-idle", crypto.randomUUID().replaceAll("-", ""), cleanupAt - 1).run();
    instrumented.operations.length = 0;
    const cleanup = await purgeExpiredFleetCredentials(measuredEnv, new Date(cleanupAt));
    expect(cleanup.nonces).toBe(1);
    const cleanupTotals = instrumented.operations.reduce((result, item) => ({
      statements: result.statements + 1,
      rowsRead: result.rowsRead + item.rowsRead,
      rowsWritten: result.rowsWritten + item.rowsWritten,
    }), { statements: 0, rowsRead: 0, rowsWritten: 0 });
    expect(cleanupTotals).toEqual({ statements: 3, rowsRead: 8, rowsWritten: 1 });
  });

  it("rejects unauthorized dashboard operators and rotates only to a proof-backed exact key", async () => {
    const { bindings } = testEnv({ oauth: true });
    const original = await createSigningKey();
    expect((await signedEnroll(bindings, original, "node-gamma")).status).toBe(202);
    const fingerprint = await keyFingerprint(original);
    const actionPath = "/dashboard/api/fleet/nodes/node-gamma/actions";
    const denied = await dashboardCall(bindings, actionPath, "POST", {
      action: "approve", expectedFingerprint: fingerprint, capacity: 1, capabilities: ["task:patch"],
    }, {
      auth: { token: "operator-test-token", audience: `${origin}/`, scope: ["soyuz:read"] },
      props: { githubUserId: "456", githubLogin: "other-user" },
    } as unknown as ExecutionContext);
    expect(denied.response.status).toBe(403);
    const readOnly = await dashboardCall(bindings, actionPath, "POST", {
      action: "approve", expectedFingerprint: fingerprint, capacity: 1, capabilities: ["task:patch"],
    }, {
      auth: { token: "read-only-test-token", audience: `${origin}/`, scope: ["soyuz:read"] },
      props: { githubUserId: "123", githubLogin: "allowed-test-user" },
    } as unknown as ExecutionContext);
    expect(readOnly.response.status).toBe(403);

    const approved = await dashboardCall(bindings, actionPath, "POST", {
      action: "approve", expectedFingerprint: fingerprint, capacity: 1, capabilities: ["task:patch"],
    });
    expect(approved.response.status).toBe(200);
    const newKey = await createSigningKey();
    const proposed = await handleRequest(
      await signedNodeRequest(newKey, "node-gamma", 2, "/v1/worker/fleet/rotate-request", { publicKey: newKey.publicHex }),
      bindings,
    );
    expect(proposed.status).toBe(202);

    const newFingerprint = await keyFingerprint(newKey);
    const rotated = await dashboardCall(bindings, actionPath, "POST", { action: "rotate", expectedFingerprint: newFingerprint });
    expect(rotated.response.status).toBe(200);
    expect(rotated.body.data).toMatchObject({ generation: 2, state: "paused", fingerprint: newFingerprint });

    const oldKey = await handleRequest(
      await signedNodeRequest(original, "node-gamma", 1, "/v1/worker/fleet/heartbeat", { active: 0 }),
      bindings,
    );
    expect(oldKey.status).toBe(401);
    const newKeyRequest = await handleRequest(
      await signedNodeRequest(newKey, "node-gamma", 2, "/v1/worker/fleet/heartbeat", { active: 0 }),
      bindings,
    );
    expect(newKeyRequest.status).toBe(200);
  });

  it("expires pending proof material in bounded batches and preserves a nonce at its expiry boundary", async () => {
    const { bindings } = testEnv();
    const at = Date.now();
    const count = 105;
    const nodes = Array.from({ length: count }, (_, index) => {
      const nodeId = `retention-node-${index}`;
      const publicKey = index.toString(16).padStart(64, "0");
      const expiresAt = at - 1;
      const createdAt = expiresAt - 10_000;
      return { nodeId, publicKey, createdAt, expiresAt };
    });
    await bindings.DB.batch(nodes.flatMap((node, index) => [
      bindings.DB.prepare(`INSERT INTO fleet_nodes(node_id,generation,public_key,state,capabilities,capacity,
        enrollment_expires_at,created_at,updated_at) VALUES (?,1,?,'pending','[]',0,?,?,?)`)
        .bind(node.nodeId, node.publicKey, node.expiresAt, node.createdAt, node.createdAt),
      bindings.DB.prepare("INSERT INTO fleet_nonces(node_id,generation,nonce,expires_at) VALUES (?,1,?,?)")
        .bind(node.nodeId, index.toString(16).padStart(32, "0"), at - 1),
      bindings.DB.prepare(`INSERT INTO fleet_rotation_requests(node_id,generation,public_key,created_at,expires_at)
        VALUES (?,2,?,?,?)`)
        .bind(node.nodeId, (index + count).toString(16).padStart(64, "0"), at - 20, at),
    ]));
    await bindings.DB.prepare("INSERT INTO fleet_nonces(node_id,generation,nonce,expires_at) VALUES (?,1,?,?)")
      .bind(nodes[0]!.nodeId, "f".repeat(32), at).run();

    const first = await purgeExpiredFleetCredentials(bindings, new Date(at));
    expect(first).toEqual({ nonces: 100, rotations: 100, pendingEnrollments: 50 });
    const boundaryNonce = await bindings.DB.prepare("SELECT nonce FROM fleet_nonces WHERE node_id = ? AND expires_at = ?")
      .bind(nodes[0]!.nodeId, at).first<{ nonce: string }>();
    expect(boundaryNonce?.nonce).toBe("f".repeat(32));
    const second = await purgeExpiredFleetCredentials(bindings, new Date(at));
    expect(second).toEqual({ nonces: 5, rotations: 5, pendingEnrollments: 50 });
    const remaining = await bindings.DB.prepare("SELECT COUNT(*) AS count FROM fleet_nodes WHERE node_id LIKE 'retention-node-%' AND state = 'pending'")
      .first<{ count: number }>();
    expect(remaining?.count).toBe(5);
    const expiredAudits = await bindings.DB.prepare("SELECT COUNT(*) AS count FROM fleet_audit WHERE actor = 'system:enrollment-expiry' AND node_id LIKE 'retention-node-%'")
      .first<{ count: number }>();
    expect(expiredAudits?.count).toBe(100);
  });
});

describe("signed fleet ownership on worker routes", () => {
  beforeEach(clearDatabase);

  it("requires signed node identity and the exact run and claim fence for reads and callbacks", async () => {
    const { bindings } = testEnv({ oauth: true });
    const keyA = await createSigningKey();
    const keyB = await createSigningKey();
    const created = await submit(bindings, validRequest());
    const runId = created.body.data.id as string;
    const claimCallbackId = "019b3000-0000-7000-8000-000000000111";
    const claim = await claimRun(bindings, runId, "node-a", claimCallbackId);
    expect(claim.response.status).toBe(200);
    for (const [key, nodeId] of [[keyA, "node-a"], [keyB, "node-b"]] as const) {
      expect((await signedEnroll(bindings, key, nodeId)).status).toBe(202);
      const fingerprint = await keyFingerprint(key);
      const approval = await dashboardCall(bindings, `/dashboard/api/fleet/nodes/${nodeId}/actions`, "POST", {
        action: "approve", expectedFingerprint: fingerprint, capacity: 1, capabilities: ["task:patch"],
      });
      expect(approval.response.status).toBe(200);
      const enabled = await dashboardCall(bindings, `/dashboard/api/fleet/nodes/${nodeId}/actions`, "POST", {
        action: "enable", expectedFingerprint: fingerprint,
      });
      expect(enabled.response.status).toBe(200);
    }

    const read = await handleRequest(
      await signedNodeRequest(keyA, "node-a", 1, `/v1/worker/runs/${runId}`, undefined,
        crypto.randomUUID().replaceAll("-", ""), crypto.randomUUID(), claimCallbackId), bindings,
    );
    expect(read.status).toBe(200);

    const otherNode = await handleRequest(
      await signedNodeRequest(keyB, "node-b", 1, `/v1/worker/runs/${runId}`, undefined,
        crypto.randomUUID().replaceAll("-", ""), crypto.randomUUID(), claimCallbackId), bindings,
    );
    expect(otherNode.status).toBe(409);

    const wrongFence = await handleRequest(
      await signedNodeRequest(keyA, "node-a", 1, `/v1/worker/runs/${runId}`, undefined,
        crypto.randomUUID().replaceAll("-", ""), crypto.randomUUID(), "019b3000-0000-7000-8000-000000000112"), bindings,
    );
    expect(wrongFence.status).toBe(409);

    const unsignedLegacy = await handleRequest(new Request(`${origin}/v1/worker/runs/${runId}`, {
      headers: { authorization: `Bearer ${support.WORKER_TOKEN}` },
    }), bindings);
    expect(unsignedLegacy.status).toBe(401);
  });

  it("fences callback, artifact, and publication routes by node and claim, then blocks a revoked node", async () => {
    const storage = support.memoryArtifactBucket();
    const { bindings } = testEnv({ oauth: true, artifacts: storage.bucket });
    const keyA = await createSigningKey();
    const keyB = await createSigningKey();
    const created = await submit(bindings, { taskMode: "patch", publishMode: "pr" });
    const runId = created.body.data.id as string;
    const claimId = "019b3000-0000-7000-8000-000000000211";
    expect((await claimRun(bindings, runId, "node-owner", claimId)).response.status).toBe(200);

    for (const [key, nodeId] of [[keyA, "node-owner"], [keyB, "node-other"]] as const) {
      expect((await signedEnroll(bindings, key, nodeId)).status).toBe(202);
      const fingerprint = await keyFingerprint(key);
      expect((await dashboardCall(bindings, `/dashboard/api/fleet/nodes/${nodeId}/actions`, "POST", {
        action: "approve", expectedFingerprint: fingerprint, capacity: 1, capabilities: ["task:patch"],
      })).response.status).toBe(200);
      expect((await dashboardCall(bindings, `/dashboard/api/fleet/nodes/${nodeId}/actions`, "POST", {
        action: "enable", expectedFingerprint: fingerprint,
      })).response.status).toBe(200);
    }

    const started = await handleRequest(await signedNodeRequest(keyA, "node-owner", 1, `/v1/worker/runs/${runId}/started`, {
      contractVersion: "1", callbackId: crypto.randomUUID(), claimCallbackId: claimId, workerId: "node-owner",
    }, crypto.randomUUID().replaceAll("-", ""), crypto.randomUUID(), claimId), bindings);
    expect(started.status).toBe(200);

    const wrongEvent = await handleRequest(await signedNodeRequest(keyB, "node-other", 1, `/v1/worker/runs/${runId}/events`, {
      contractVersion: "1", eventId: crypto.randomUUID(), claimCallbackId: claimId, workerId: "node-other",
      type: "stage.changed", stage: "validating",
    }, crypto.randomUUID().replaceAll("-", ""), crypto.randomUUID(), claimId), bindings);
    expect(wrongEvent.status).toBe(409);

    const artifactPath = `/v1/worker/runs/${runId}/artifacts/019b3000-0000-7000-8000-000000000212`;
    const artifactOptions = { method: "PUT", rawBody: "node-owned artifact", contentType: "text/plain", artifactName: "result.txt", artifactKind: "report" };
    const wrongArtifact = await signedNodeRequest(keyB, "node-other", 1, artifactPath, undefined,
      crypto.randomUUID().replaceAll("-", ""), crypto.randomUUID(), claimId, artifactOptions);
    wrongArtifact.headers.set("content-length", String(new TextEncoder().encode("node-owned artifact").byteLength));
    expect((await handleRequest(wrongArtifact, bindings)).status).toBe(409);
    expect(storage.put).not.toHaveBeenCalled();

    const ownedArtifact = await signedNodeRequest(keyA, "node-owner", 1, artifactPath, undefined,
      crypto.randomUUID().replaceAll("-", ""), crypto.randomUUID(), claimId, artifactOptions);
    ownedArtifact.headers.set("content-length", String(new TextEncoder().encode("node-owned artifact").byteLength));
    expect((await handleRequest(ownedArtifact, bindings)).status).toBe(201);
    expect(storage.put).toHaveBeenCalledTimes(1);

    const manifestPath = `/v1/worker/runs/${runId}/publication-manifests/019b3000-0000-7000-8000-000000000213`;
    const wrongManifest = await handleRequest(await signedNodeRequest(keyB, "node-other", 1, manifestPath, {},
      crypto.randomUUID().replaceAll("-", ""), crypto.randomUUID(), claimId,
      { method: "PUT", contentType: "application/json" }), bindings);
    expect(wrongManifest.status).toBe(409);

    const revoked = await dashboardCall(bindings, "/dashboard/api/fleet/nodes/node-owner/actions", "POST", {
      action: "revoke", expectedFingerprint: await keyFingerprint(keyA),
    });
    expect(revoked.body.data.state).toBe("revoked");
    const afterRevoke = await handleRequest(await signedNodeRequest(keyA, "node-owner", 1, `/v1/worker/runs/${runId}/events`, {
      contractVersion: "1", eventId: crypto.randomUUID(), claimCallbackId: claimId, workerId: "node-owner",
      type: "stage.changed", stage: "after-revoke",
    }, crypto.randomUUID().replaceAll("-", ""), crypto.randomUUID(), claimId), bindings);
    expect(afterRevoke.status).toBe(401);
  });
});
