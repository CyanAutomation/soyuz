import { beforeEach, describe, expect, it, vi } from "vitest";
import * as support from "../support/api-test-helpers";
import type { Env } from "../support/api-test-helpers";
import { purgeExpiredFleetCredentials } from "../../src/api/retention";
import fleetVectors from "../../fixtures/fleet-v1.json";

const { clearDatabase, handleRequest, handleDashboardApiRequest, testEnv, submit, claimRun, validRequest } = support;
const origin = "https://soyuz.test";
const fleetHeartbeatVector = (() => {
  const vector = fleetVectors.find((candidate) => new URL(candidate.url).pathname === "/v1/worker/fleet/heartbeat");
  if (!vector) throw new Error("The shared fleet-v1 heartbeat vector is missing");
  return vector;
})();
const fleetVectorTime = 1_800_000_000_000;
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

function fleetHeartbeatVectorRequest(): Request {
  return new Request(fleetHeartbeatVector.url, {
    method: fleetHeartbeatVector.method,
    headers: { ...fleetHeartbeatVector.headers, "x-fleet-signature": fleetHeartbeatVector.signature },
    body: fleetHeartbeatVector.body,
  });
}

async function seedFleetNode(
  env: Env,
  nodeId: string,
  publicKey: string,
  state: "paused" | "enabled" | "draining",
  lastHeartbeatAt: number | null = null,
): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(`INSERT INTO fleet_nodes(
    node_id,generation,public_key,state,capabilities,capacity,created_at,updated_at,
    last_heartbeat_at,reported_active,software_version,architecture
  ) VALUES (?,1,?,?,'[]',1,?,?,?,0,NULL,NULL)`)
    .bind(nodeId, publicKey, state, now, now, lastHeartbeatAt).run();
}

function databaseWithFirstQueryMutation(
  database: Env["DB"],
  queryFragment: string,
  before: () => Promise<void>,
): Env["DB"] {
  const wrapped = {
    prepare(sql: string) {
      const statement = database.prepare(sql);
      if (!sql.includes(queryFragment)) return statement;
      return {
        bind(...values: unknown[]) {
          const bound = statement.bind(...values);
          let mutated = false;
          return {
            async first<T>() {
              if (!mutated) {
                mutated = true;
                await before();
              }
              return bound.first<T>();
            },
          };
        },
      } as unknown as ReturnType<Env["DB"]["prepare"]>;
    },
    batch(statements: Parameters<Env["DB"]["batch"]>[0]) {
      return database.batch(statements);
    },
  };
  return wrapped as unknown as Env["DB"];
}

function databaseWithBeforeBatch(database: Env["DB"], before: () => Promise<void>): Env["DB"] {
  let mutated = false;
  return {
    prepare: database.prepare.bind(database),
    batch: async (statements: Parameters<Env["DB"]["batch"]>[0]) => {
      if (!mutated) {
        mutated = true;
        await before();
      }
      return database.batch(statements);
    },
  } as unknown as Env["DB"];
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
  const operations: Array<{ source: "all" | "run" | "batch"; rowsRead: number; rowsWritten: number }> = [];
  const statementOriginal = new WeakMap<object, D1PreparedStatement>();
  let statements = 0;
  let unmeasuredFirstCalls = 0;
  const record = (
    result: { meta?: { rows_read?: number; rows_written?: number } },
    source: "all" | "run" | "batch",
  ) => {
    const rowsRead = result.meta?.rows_read;
    const rowsWritten = result.meta?.rows_written;
    if (!Number.isSafeInteger(rowsRead) || (rowsRead ?? -1) < 0
      || !Number.isSafeInteger(rowsWritten) || (rowsWritten ?? -1) < 0) {
      throw new Error(`Fleet lifecycle D1 ${source}() result has no complete row metadata`);
    }
    operations.push({ source, rowsRead: rowsRead!, rowsWritten: rowsWritten! });
  };
  const wrapped = {
    prepare(sql: string) {
      const statement = database.prepare(sql);
      return {
        bind(...values: unknown[]) {
          const bound = statement.bind(...values);
          const tracked = {
            async first<T>(columnName?: string) {
              statements += 1;
              unmeasuredFirstCalls += 1;
              return columnName === undefined ? bound.first<T>() : bound.first<T>(columnName);
            },
            async all<T>() {
              statements += 1;
              const result = await bound.all<T>();
              record(result, "all");
              return result;
            },
            async run() {
              statements += 1;
              const result = await bound.run();
              record(result, "run");
              return result;
            },
            async raw() {
              throw new Error("Fleet lifecycle D1 instrumentation does not support raw()");
            },
          };
          statementOriginal.set(tracked, bound);
          return tracked;
        },
      };
    },
    async batch(batchStatements: D1PreparedStatement[]) {
      const originals = batchStatements.map((statement, index) => {
        const original = statementOriginal.get(statement);
        if (!original) throw new Error(`Fleet lifecycle D1 batch received an untracked statement at index ${index}`);
        return original;
      });
      statements += batchStatements.length;
      const result = await database.batch(originals);
      if (!Array.isArray(result) || result.length !== batchStatements.length) {
        throw new Error("Fleet lifecycle D1 batch returned incomplete row metadata");
      }
      result.forEach((item) => record(item, "batch"));
      return result;
    },
    async exec() {
      throw new Error("Fleet lifecycle D1 instrumentation does not support exec()");
    },
    async dump() {
      throw new Error("Fleet lifecycle D1 instrumentation does not support dump()");
    },
    withSession() {
      throw new Error("Fleet lifecycle D1 instrumentation does not support withSession()");
    },
  } as unknown as Env["DB"];
  const snapshot = () => ({
    statements,
    unmeasuredFirstCalls,
    metadataStatements: operations.length,
    metadataRowsRead: operations.reduce((total, item) => total + item.rowsRead, 0),
    metadataRowsWritten: operations.reduce((total, item) => total + item.rowsWritten, 0),
  });
  const reset = () => {
    operations.length = 0;
    statements = 0;
    unmeasuredFirstCalls = 0;
  };
  return { DB: wrapped, snapshot, reset };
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

  it.each(["paused", "enabled", "draining"] as const)(
    "returns the authoritative %s state using the shared Rusty heartbeat vector",
    async (state) => {
      const { bindings } = testEnv();
      await seedFleetNode(bindings, fleetHeartbeatVector.headers["x-soyuz-worker-id"], fleetHeartbeatVector.publicKey, state);
      vi.useFakeTimers();
      vi.setSystemTime(fleetVectorTime);
      try {
        const response = await handleRequest(fleetHeartbeatVectorRequest(), bindings);
        expect(response.status).toBe(200);
        expect((await response.json() as any).data).toMatchObject({
          accepted: true,
          recorded: true,
          state,
          lastHeartbeatAt: new Date(fleetVectorTime).toISOString(),
        });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("returns state from the generation-guarded throttled read, not the earlier principal snapshot", async () => {
    const { bindings } = testEnv();
    await seedFleetNode(bindings, fleetHeartbeatVector.headers["x-soyuz-worker-id"],
      fleetHeartbeatVector.publicKey, "paused", fleetVectorTime);
    const db = databaseWithFirstQueryMutation(bindings.DB, "SELECT last_heartbeat_at, state FROM fleet_nodes", async () => {
      await bindings.DB.prepare("UPDATE fleet_nodes SET state = ? WHERE node_id = ?")
        .bind("draining", fleetHeartbeatVector.headers["x-soyuz-worker-id"]).run();
    });
    vi.useFakeTimers();
    vi.setSystemTime(fleetVectorTime + 1);
    try {
      const response = await handleRequest(fleetHeartbeatVectorRequest(), { ...bindings, DB: db });
      expect(response.status).toBe(200);
      expect((await response.json() as any).data).toMatchObject({
        accepted: true,
        recorded: false,
        state: "draining",
        lastHeartbeatAt: new Date(fleetVectorTime).toISOString(),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["generation", "revoked"] as const)(
    "rejects a heartbeat when identity changes to %s between verification and persistence",
    async (change) => {
      const { bindings } = testEnv();
      const key = await createSigningKey();
      const nodeId = `node-heartbeat-${change}`;
      await seedFleetNode(bindings, nodeId, key.publicHex, "enabled");
      const db = databaseWithFirstQueryMutation(bindings.DB, "SET last_heartbeat_at =", async () => {
        const sql = change === "generation"
          ? "UPDATE fleet_nodes SET generation = 2 WHERE node_id = ?"
          : "UPDATE fleet_nodes SET state = 'revoked' WHERE node_id = ?";
        await bindings.DB.prepare(sql).bind(nodeId).run();
      });
      const response = await handleRequest(await signedNodeRequest(
        key, nodeId, 1, "/v1/worker/fleet/heartbeat", { active: 0 },
      ), { ...bindings, DB: db });
      expect(response.status).toBe(401);
      expect((await response.json() as any).error.code).toBe("FLEET_UNAUTHORIZED");
      const current = await bindings.DB.prepare("SELECT generation, state, last_heartbeat_at FROM fleet_nodes WHERE node_id = ?")
        .bind(nodeId).first<{ generation: number; state: string; last_heartbeat_at: number | null }>();
      expect(current?.last_heartbeat_at).toBeNull();
      expect(current?.generation).toBe(change === "generation" ? 2 : 1);
      expect(current?.state).toBe(change === "revoked" ? "revoked" : "enabled");
    },
  );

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

  it("records direct local D1 result metadata for heartbeat and Fleet dashboard status", async () => {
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
    const idleTotals = instrumented.snapshot();
    expect(idleTotals).toEqual({
      statements: 4,
      unmeasuredFirstCalls: 3,
      metadataStatements: 1,
      metadataRowsRead: 11,
      metadataRowsWritten: 0,
    });
    instrumented.reset();
    const started = await handleRequest(await signedNodeRequest(activeKey, "node-metrics-active", 1,
      `/v1/worker/runs/${runId}/started`, {
        contractVersion: "1", callbackId: crypto.randomUUID(), claimCallbackId: claimId, workerId: "node-metrics-active",
      }, crypto.randomUUID().replaceAll("-", ""), crypto.randomUUID(), claimId), measuredEnv);
    expect(started.status).toBe(200);
    const activeTotals = instrumented.snapshot();
    expect(activeTotals).toEqual({
      statements: 10,
      unmeasuredFirstCalls: 8,
      metadataStatements: 2,
      metadataRowsRead: 20,
      metadataRowsWritten: 12,
    });
    expect(activeTotals.statements).toBeGreaterThan(4);
    expect(activeTotals.metadataStatements).toBeGreaterThan(0);

    const cleanupAt = Date.now();
    await bindings.DB.prepare("INSERT INTO fleet_nonces(node_id,generation,nonce,expires_at) VALUES (?,1,?,?)")
      .bind("node-metrics-idle", crypto.randomUUID().replaceAll("-", ""), cleanupAt - 1).run();
    instrumented.reset();
    const cleanup = await purgeExpiredFleetCredentials(measuredEnv, new Date(cleanupAt));
    expect(cleanup.nonces).toBe(1);
    const cleanupTotals = instrumented.snapshot();
    expect(cleanupTotals).toEqual({
      statements: 3,
      unmeasuredFirstCalls: 0,
      metadataStatements: 3,
      metadataRowsRead: 8,
      metadataRowsWritten: 1,
    });
  });

  it("rejects untracked statements before calling the lifecycle D1 batch", async () => {
    const underlyingBatch = vi.fn(async () => []);
    const instrumented = instrumentDatabase({
      prepare: vi.fn(),
      batch: underlyingBatch,
    } as unknown as Env["DB"]);

    await expect(instrumented.DB.batch([{} as D1PreparedStatement]))
      .rejects.toThrow(/untracked statement at index 0/);
    expect(underlyingBatch).not.toHaveBeenCalled();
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
    const peerKey = await createSigningKey();
    const peerNextKey = await createSigningKey();
    expect((await signedEnroll(bindings, peerKey, "node-delta")).status).toBe(202);
    const peerFingerprint = await keyFingerprint(peerKey);
    expect((await dashboardCall(bindings, "/dashboard/api/fleet/nodes/node-delta/actions", "POST", {
      action: "approve", expectedFingerprint: peerFingerprint, capacity: 1, capabilities: ["task:patch"],
    })).response.status).toBe(200);
    expect((await handleRequest(await signedNodeRequest(peerNextKey, "node-delta", 2,
      "/v1/worker/fleet/rotate-request", { publicKey: peerNextKey.publicHex }), bindings)).status).toBe(202);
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
    expect(await bindings.DB.prepare("SELECT node_id FROM fleet_rotation_requests WHERE node_id = ?")
      .bind("node-gamma").first()).toBeNull();
    expect(await bindings.DB.prepare("SELECT generation, public_key FROM fleet_rotation_requests WHERE node_id = ?")
      .bind("node-delta").first()).toMatchObject({ generation: 2, public_key: peerNextKey.publicHex });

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

  it("checks candidate possession before revealing whether that key is already registered", async () => {
    const { bindings } = testEnv({ oauth: true });
    const targetKey = await createSigningKey();
    const otherKey = await createSigningKey();
    expect((await signedEnroll(bindings, targetKey, "node-target")).status).toBe(202);
    expect((await signedEnroll(bindings, otherKey, "node-key-owner")).status).toBe(202);
    const targetFingerprint = await keyFingerprint(targetKey);
    expect((await dashboardCall(bindings, "/dashboard/api/fleet/nodes/node-target/actions", "POST", {
      action: "approve", expectedFingerprint: targetFingerprint, capacity: 1, capabilities: ["task:patch"],
    })).response.status).toBe(200);

    const attempt = await handleRequest(await signedNodeRequest(
      targetKey, "node-target", 2, "/v1/worker/fleet/rotate-request", { publicKey: otherKey.publicHex },
    ), bindings);
    expect(attempt.status).toBe(401);
    expect((await attempt.json() as any).error.code).toBe("FLEET_PROOF_INVALID");
    expect(await bindings.DB.prepare("SELECT node_id FROM fleet_rotation_requests WHERE node_id = ?")
      .bind("node-target").first()).toBeNull();
  });

  it("bounds next-key-only rotation requests and requires exact operator approval before recovery", async () => {
    const { bindings } = testEnv({ oauth: true });
    const currentKey = await createSigningKey();
    const nuisanceKey = await createSigningKey();
    const intendedKey = await createSigningKey();
    const nodeId = "node-rotation-recovery";
    expect((await signedEnroll(bindings, currentKey, nodeId)).status).toBe(202);
    const currentFingerprint = await keyFingerprint(currentKey);
    const actionPath = "/dashboard/api/fleet/nodes/" + nodeId + "/actions";
    expect((await dashboardCall(bindings, actionPath, "POST", {
      action: "approve", expectedFingerprint: currentFingerprint, capacity: 1, capabilities: ["task:patch"],
    })).response.status).toBe(200);

    const nuisance = await handleRequest(await signedNodeRequest(
      nuisanceKey, nodeId, 2, "/v1/worker/fleet/rotate-request", { publicKey: nuisanceKey.publicHex },
    ), bindings);
    expect(nuisance.status).toBe(202);
    const before = await bindings.DB.prepare("SELECT generation, public_key, state FROM fleet_nodes WHERE node_id = ?")
      .bind(nodeId).first<{ generation: number; public_key: string; state: string }>();
    expect(before).toMatchObject({ generation: 1, public_key: currentKey.publicHex, state: "paused" });

    const intendedFingerprint = await keyFingerprint(intendedKey);
    const mismatch = await dashboardCall(bindings, actionPath, "POST", {
      action: "rotate", expectedFingerprint: intendedFingerprint,
    });
    expect(mismatch.response.status).toBe(409);
    expect(mismatch.body.error.code).toBe("FLEET_KEY_MISMATCH");
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS count FROM fleet_audit WHERE node_id = ? AND action = 'rotate'")
      .bind(nodeId).first()).toMatchObject({ count: 0 });

    const now = Date.now();
    await bindings.DB.prepare("UPDATE fleet_rotation_requests SET created_at = ?, expires_at = ? WHERE node_id = ?")
      .bind(now - 600_000, now - 1, nodeId).run();
    expect((await handleRequest(await signedNodeRequest(
      intendedKey, nodeId, 2, "/v1/worker/fleet/rotate-request", { publicKey: intendedKey.publicHex },
    ), bindings)).status).toBe(202);
    const recovered = await dashboardCall(bindings, actionPath, "POST", {
      action: "rotate", expectedFingerprint: intendedFingerprint,
    });
    expect(recovered.response.status).toBe(200);
    expect(recovered.body.data).toMatchObject({ generation: 2, fingerprint: intendedFingerprint, state: "paused" });
  });

  it.each(["claimed", "running", "cancel_requested"] as const)(
    "blocks rotation and keeps expired %s work visible until it is reconciled",
    async (status) => {
      const { bindings } = testEnv({ oauth: true });
      const currentKey = await createSigningKey();
      const nextKey = await createSigningKey();
      const nodeId = "node-expired-" + status;
      const run = await submit(bindings, validRequest());
      const runId = run.body.data.id as string;
      expect((await claimRun(bindings, runId, nodeId, crypto.randomUUID())).response.status).toBe(200);
      const claimedRun = await support.getRun(bindings.DB, runId);
      expect(claimedRun).not.toBeNull();
      const runExpiry = Date.parse(claimedRun!.expires_at);
      expect(Number.isFinite(runExpiry)).toBe(true);
      vi.useFakeTimers();
      vi.setSystemTime(runExpiry + 1);
      try {
        expect((await signedEnroll(bindings, currentKey, nodeId)).status).toBe(202);
        const currentFingerprint = await keyFingerprint(currentKey);
        const actionPath = "/dashboard/api/fleet/nodes/" + nodeId + "/actions";
        expect((await dashboardCall(bindings, actionPath, "POST", {
          action: "approve", expectedFingerprint: currentFingerprint, capacity: 1, capabilities: ["task:patch"],
        })).response.status).toBe(200);
        await bindings.DB.prepare("UPDATE runs SET status = ? WHERE id = ?").bind(status, runId).run();
        expect((await handleRequest(await signedNodeRequest(
          nextKey, nodeId, 2, "/v1/worker/fleet/rotate-request", { publicKey: nextKey.publicHex },
        ), bindings)).status).toBe(202);

        const listing = await dashboardCall(bindings, "/dashboard/api/fleet/nodes");
        const node = listing.body.data.nodes.find((item: { nodeId: string }) => item.nodeId === nodeId);
        expect(node.activeRunId).toBe(runId);
        const rotate = await dashboardCall(bindings, actionPath, "POST", {
          action: "rotate", expectedFingerprint: await keyFingerprint(nextKey),
        });
        expect(rotate.response.status).toBe(409);
        expect(rotate.body.error.code).toBe("FLEET_NODE_HAS_ACTIVE_RUN");
        const current = await bindings.DB.prepare("SELECT generation, public_key, state FROM fleet_nodes WHERE node_id = ?")
          .bind(nodeId).first();
        expect(current).toMatchObject({ generation: 1, public_key: currentKey.publicHex, state: "paused" });
        expect(await bindings.DB.prepare("SELECT public_key FROM fleet_rotation_requests WHERE node_id = ?")
          .bind(nodeId).first()).toMatchObject({ public_key: nextKey.publicHex });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("preserves the exact rotation proof and audit history when state changes before atomic commit", async () => {
    const { bindings } = testEnv({ oauth: true });
    const currentKey = await createSigningKey();
    const nextKey = await createSigningKey();
    const nodeId = "node-rotation-race";
    expect((await signedEnroll(bindings, currentKey, nodeId)).status).toBe(202);
    const currentFingerprint = await keyFingerprint(currentKey);
    const nextFingerprint = await keyFingerprint(nextKey);
    const actionPath = "/dashboard/api/fleet/nodes/" + nodeId + "/actions";
    expect((await dashboardCall(bindings, actionPath, "POST", {
      action: "approve", expectedFingerprint: currentFingerprint, capacity: 1, capabilities: ["task:patch"],
    })).response.status).toBe(200);
    expect((await handleRequest(await signedNodeRequest(
      nextKey, nodeId, 2, "/v1/worker/fleet/rotate-request", { publicKey: nextKey.publicHex },
    ), bindings)).status).toBe(202);

    const racedDb = databaseWithBeforeBatch(bindings.DB, async () => {
      await bindings.DB.prepare("UPDATE fleet_nodes SET state = 'enabled' WHERE node_id = ?").bind(nodeId).run();
    });
    const rotate = await dashboardCall({ ...bindings, DB: racedDb }, actionPath, "POST", {
      action: "rotate", expectedFingerprint: nextFingerprint,
    });
    expect(rotate.response.status).toBe(409);
    expect(rotate.body.error.code).toBe("FLEET_STATE_CONFLICT");
    expect(await bindings.DB.prepare("SELECT generation, public_key, state FROM fleet_nodes WHERE node_id = ?")
      .bind(nodeId).first()).toMatchObject({ generation: 1, public_key: currentKey.publicHex, state: "enabled" });
    expect(await bindings.DB.prepare("SELECT generation, public_key FROM fleet_rotation_requests WHERE node_id = ?")
      .bind(nodeId).first()).toMatchObject({ generation: 2, public_key: nextKey.publicHex });
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS count FROM fleet_audit WHERE node_id = ? AND action = 'rotate'")
      .bind(nodeId).first()).toMatchObject({ count: 0 });
  });

  it("does not fall back from partial or invalid fleet credentials to the legacy bearer path", async () => {
    const { bindings } = testEnv({ oauth: true });
    const currentKey = await createSigningKey();
    const nodeId = "node-no-fallback";
    const run = await submit(bindings, validRequest());
    const runId = run.body.data.id as string;
    const claimCallbackId = crypto.randomUUID();
    expect((await claimRun(bindings, runId, nodeId, claimCallbackId)).response.status).toBe(200);
    expect((await signedEnroll(bindings, currentKey, nodeId)).status).toBe(202);
    const fingerprint = await keyFingerprint(currentKey);
    expect((await dashboardCall(bindings, "/dashboard/api/fleet/nodes/" + nodeId + "/actions", "POST", {
      action: "approve", expectedFingerprint: fingerprint, capacity: 1, capabilities: ["task:patch"],
    })).response.status).toBe(200);
    const route = origin + "/v1/worker/runs/" + runId + "/started";
    const callbackId = crypto.randomUUID();
    const callback = {
      contractVersion: "1", callbackId, claimCallbackId, workerId: nodeId, startedAt: new Date().toISOString(),
    };
    const body = JSON.stringify(callback);
    const partial = await handleRequest(new Request(route, {
      method: "POST",
      headers: {
        authorization: `Bearer ${support.WORKER_TOKEN}`,
        "content-type": "application/json",
        "x-soyuz-worker-id": nodeId,
        "x-fleet-generation": "1",
      },
      body,
    }), bindings);
    expect(partial.status, await partial.clone().text()).toBe(401);
    expect((await partial.json() as any).error.code).toBe("FLEET_UNAUTHORIZED");

    const invalid = await signedNodeRequest(currentKey, nodeId, 1, "/v1/worker/runs/" + runId + "/started", callback,
      crypto.randomUUID().replaceAll("-", ""), crypto.randomUUID(), claimCallbackId);
    invalid.headers.set("x-fleet-signature", "0".repeat(128));
    invalid.headers.set("authorization", `Bearer ${support.WORKER_TOKEN}`);
    const invalidResponse = await handleRequest(invalid, bindings);
    expect(invalidResponse.status, await invalidResponse.clone().text()).toBe(401);
    expect((await invalidResponse.json() as any).error.code).toBe("FLEET_UNAUTHORIZED");
    expect(await support.getRun(bindings.DB, runId)).toMatchObject({ status: "claimed", worker_id: nodeId });
    const validSigned = await handleRequest(await signedNodeRequest(
      currentKey, nodeId, 1, "/v1/worker/runs/" + runId + "/started", callback,
      crypto.randomUUID().replaceAll("-", ""), crypto.randomUUID(), claimCallbackId,
    ), bindings);
    expect(validSigned.status).toBe(200);
    expect(await support.getRun(bindings.DB, runId)).toMatchObject({ status: "running", worker_id: nodeId });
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
