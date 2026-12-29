import { beforeEach, describe, expect, it, vi } from "vitest";
import * as support from "./support/api-test-helpers";
import soyuzWorker from "../src/index";
import type { Env } from "../src/env";
import { RunRequestSchema } from "../src/contracts/run-request";

const {
  clearDatabase,
  handleRequest,
  submit,
  testEnv,
  validRequest,
} = support;

type TestMessage = {
  body: unknown;
  id: string;
  attempts: number;
  ack: ReturnType<typeof vi.fn>;
  retry: ReturnType<typeof vi.fn>;
};

type WorkerWithQueue = typeof soyuzWorker & {
  queue?: (batch: { queue: string; messages: TestMessage[] }, env: Env, context: ExecutionContext) => Promise<void>;
};

type D1Work = {
  statements: number;
  unmeasuredFirstCalls: number;
  metadataStatements: number;
  metadataRowsRead: number;
  metadataRowsWritten: number;
  metadataBySource: { all: number; run: number; batch: number };
};

type D1Metadata = { rows_read: number; rows_written: number };

const queueWorker = soyuzWorker as WorkerWithQueue;
const signingKeys = new Map<string, CryptoKey>();

beforeEach(async () => {
  await clearDatabase();
  signingKeys.clear();
  const { bindings } = testEnv();
  await bindings.DB.prepare("DELETE FROM fleet_nonces").run();
  await bindings.DB.prepare("DELETE FROM fleet_nodes").run();
});

function message(body: unknown, id = crypto.randomUUID()): TestMessage {
  return { body, id, attempts: 1, ack: vi.fn(), retry: vi.fn() };
}

async function deliver(env: Env, messages: TestMessage[], queueName = "soyuz-runs") {
  expect(queueWorker.queue).toBeTypeOf("function");
  await queueWorker.queue!({ queue: queueName, messages }, env, { waitUntil() {} } as unknown as ExecutionContext);
}

async function addNode(env: Env, nodeId: string, capabilities = ["task:patch", "task:inspect"], state = "enabled") {
  const keyPair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicKey = Array.from(new Uint8Array(await crypto.subtle.exportKey("raw", keyPair.publicKey)))
    .map((byte) => byte.toString(16).padStart(2, "0")).join("");
  signingKeys.set(nodeId, keyPair.privateKey);
  const createdAt = Date.now();
  await env.DB.prepare(`INSERT INTO fleet_nodes (
    node_id, generation, public_key, state, capacity, capabilities, created_at, updated_at
  ) VALUES (?, 1, ?, ?, 4, ?, ?, ?)`)
    .bind(nodeId, publicKey, state, JSON.stringify(capabilities), createdAt, createdAt).run();
}

async function signedFleetPost(
  nodeId: string,
  path: string,
  bodyValue: unknown,
  idempotencyKey = crypto.randomUUID(),
  claimCallbackId = "",
  nonce = crypto.randomUUID().replaceAll("-", ""),
) {
  const url = `https://soyuz.test${path}`;
  const body = JSON.stringify(bodyValue);
  const now = Date.now().toString();
  const fields = [
    nodeId,
    "1",
    now,
    nonce,
    claimCallbackId,
    "application/json",
    "",
    "",
    idempotencyKey,
  ];
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
  const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const payload = ["soyuz-fleet-v1", "POST", url, ...fields, hash].join("\n");
  const signingKey = signingKeys.get(nodeId);
  if (!signingKey) throw new Error(`No signing key exists for test node ${nodeId}`);
  const signature = await crypto.subtle.sign("Ed25519", signingKey, new TextEncoder().encode(payload));
  const signatureHex = Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return new Request(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-soyuz-worker-id": nodeId,
      "x-fleet-generation": "1",
      "x-fleet-time": now,
      "x-fleet-nonce": nonce,
      "x-soyuz-claim-callback-id": claimCallbackId,
      "x-artifact-name": "",
      "x-artifact-kind": "",
      "idempotency-key": idempotencyKey,
      "x-fleet-signature": signatureHex,
    },
    body,
  });
}

async function signedClaim(nodeId: string, requestId = crypto.randomUUID(), nonce = crypto.randomUUID().replaceAll("-", "")) {
  return signedFleetPost(nodeId, "/v1/worker/assignments/claim", { requestId, available: 1 }, requestId, "", nonce);
}

function instrumentDatabase(database: D1Database) {
  const operations: Array<{ source: "all" | "run" | "batch"; rowsRead: number; rowsWritten: number }> = [];
  const originals = new WeakMap<object, D1PreparedStatement>();
  let statementCount = 0;
  let unmeasuredFirstCalls = 0;
  const record = (
    result: { meta?: { rows_read?: number; rows_written?: number } },
    source: "all" | "run" | "batch",
  ) => {
    const rowsRead = result.meta?.rows_read;
    const rowsWritten = result.meta?.rows_written;
    if (!Number.isSafeInteger(rowsRead) || (rowsRead ?? -1) < 0
      || !Number.isSafeInteger(rowsWritten) || (rowsWritten ?? -1) < 0) {
      throw new Error(`D1 row metadata unavailable or invalid for instrumented ${source}()`);
    }
    operations.push({ rowsRead: rowsRead!, rowsWritten: rowsWritten!, source });
  };
  const unsupported = (method: string) => async () => {
    throw new Error(`instrumentDatabase: D1Database.${method}() is not supported by this local fixture`);
  };
  const wrapped = {
    prepare(sql: string) {
      const statement = database.prepare(sql);
      return {
        bind(...values: unknown[]) {
          const bound = statement.bind(...values);
          const tracked = {
            async first<T>(columnName?: string) {
              statementCount += 1;
              unmeasuredFirstCalls += 1;
              return columnName === undefined
                ? bound.first<T>()
                : bound.first<T>(columnName);
            },
            async all<T>() {
              statementCount += 1;
              const result = await bound.all<T>();
              record(result, "all");
              return result;
            },
            async run() {
              statementCount += 1;
              const result = await bound.run();
              record(result, "run");
              return result;
            },
            async raw() {
              throw new Error("instrumentDatabase: D1PreparedStatement.raw() is not supported by this local fixture");
            },
          } as unknown as D1PreparedStatement;
          originals.set(tracked, bound);
          return tracked;
        },
      };
    },
    async batch(statements: D1PreparedStatement[]) {
      const originalsForBatch = statements.map((statement, index) => {
        const original = originals.get(statement);
        if (!original) {
          throw new Error(`instrumentDatabase.batch received an untracked D1PreparedStatement at index ${index}`);
        }
        return original;
      });
      statementCount += statements.length;
      const results = await database.batch(originalsForBatch);
      if (!Array.isArray(results) || results.length !== statements.length) {
        throw new Error("instrumentDatabase.batch returned incomplete D1 metadata results");
      }
      results.forEach((result) => record(result, "batch"));
      return results;
    },
    exec: unsupported("exec"),
    async dump() {
      throw new Error("instrumentDatabase: D1Database.dump() is not supported by this local fixture");
    },
    withSession() {
      throw new Error("instrumentDatabase: D1Database.withSession() is not supported by this local fixture");
    },
  } as unknown as D1Database;
  const snapshot = (): D1Work => ({
    statements: statementCount,
    unmeasuredFirstCalls,
    metadataStatements: operations.length,
    metadataRowsRead: operations.reduce((total, item) => total + item.rowsRead, 0),
    metadataRowsWritten: operations.reduce((total, item) => total + item.rowsWritten, 0),
    metadataBySource: {
      all: operations.filter((item) => item.source === "all").length,
      run: operations.filter((item) => item.source === "run").length,
      batch: operations.filter((item) => item.source === "batch").length,
    },
  });
  const reset = () => {
    operations.length = 0;
    statementCount = 0;
    unmeasuredFirstCalls = 0;
  };
  return { DB: wrapped, snapshot, reset };
}

describe("local D1 instrumentation", () => {
  it("[QUEUE-NATIVE-METRICS-01] delegates first() natively, including column projection", async () => {
    const row = { id: "synthetic-row", value: 17 };
    const first = vi.fn(async (columnName?: string) => {
      if (columnName && !Object.hasOwn(row, columnName)) throw new Error("D1_ERROR: unknown column");
      return columnName ? row[columnName as keyof typeof row] : row;
    });
    const all = vi.fn(async () => ({ meta: { rows_read: 2, rows_written: 0 }, results: [row] }));
    const bound = { first, all, run: vi.fn() } as unknown as D1PreparedStatement;
    const statement = { bind: vi.fn(() => bound) } as unknown as D1PreparedStatement;
    const database = {
      prepare: vi.fn(() => statement),
      batch: vi.fn(async () => []),
    } as unknown as D1Database;
    const instrumented = instrumentDatabase(database);

    const objectResult = await instrumented.DB.prepare("SELECT id, value FROM synthetic_rows WHERE id = ?")
      .bind("synthetic-row").first<typeof row>();
    const columnResult = await instrumented.DB.prepare("SELECT id, value FROM synthetic_rows WHERE id = ?")
      .bind("synthetic-row").first<number>("value");

    expect(objectResult).toEqual(row);
    expect(columnResult).toBe(17);
    expect(first).toHaveBeenNthCalledWith(1);
    expect(first).toHaveBeenNthCalledWith(2, "value");
    await expect(instrumented.DB.prepare("SELECT id, value FROM synthetic_rows WHERE id = ?")
      .bind("synthetic-row").first("absent_column")).rejects.toThrow(/D1_ERROR/);
    expect(first).toHaveBeenNthCalledWith(3, "absent_column");
    expect(all).not.toHaveBeenCalled();
  });

  it("[QUEUE-NATIVE-METRICS-01] compares native first() with a same-query local all() proxy", async () => {
    const { bindings } = testEnv();
    const firstRun = await submit(bindings, { ref: "rehearsal/first-proxy-a" }, crypto.randomUUID());
    const secondRun = await submit(bindings, { ref: "rehearsal/first-proxy-b" }, crypto.randomUUID());
    const listSql = `SELECT * FROM runs
      WHERE expires_at > ?
      ORDER BY created_at DESC, id DESC
      LIMIT ?`;
    const listBindings = [new Date().toISOString(), 2];
    const multipleRows = await compareFirstWithAllProxy<Record<string, unknown>>(
      bindings.DB, listSql, listBindings,
    );
    expect(multipleRows.query).toBe(listSql);
    expect(multipleRows.proxyQuery).toBe(multipleRows.query);
    expect(multipleRows.executionCount).toBe(2);
    expect(multipleRows.bindings).toEqual(listBindings);
    expect(multipleRows.proxyBindings).toEqual(multipleRows.bindings);
    expect(multipleRows.resultCount).toBe(2);
    expect(multipleRows.first).toEqual(multipleRows.allFirst);
    expect([firstRun.body.data.id, secondRun.body.data.id]).toContain((multipleRows.first as Record<string, unknown>).id);
    expect(multipleRows.metadataSource).toBe("same-query .all() emulator proxy");
    expect(multipleRows.metadata).toEqual({ rowsRead: 2, rowsWritten: 0 });

    const projectedColumn = await compareFirstWithAllProxy<string>(bindings.DB, listSql, listBindings, "id");
    expect(projectedColumn.query).toBe(listSql);
    expect(projectedColumn.proxyQuery).toBe(projectedColumn.query);
    expect(projectedColumn.executionCount).toBe(2);
    expect(projectedColumn.bindings).toEqual(listBindings);
    expect(projectedColumn.proxyBindings).toEqual(projectedColumn.bindings);
    expect(projectedColumn.resultCount).toBe(2);
    expect(projectedColumn.first).toBe(projectedColumn.allFirst);
    expect(typeof projectedColumn.first).toBe("string");
    expect(projectedColumn.metadata).toEqual({ rowsRead: 2, rowsWritten: 0 });

    const canonicalSql = `SELECT id, contract_version, request_hash, request_json, created_at, correlation_id, request_id, expires_at
      FROM runs WHERE id = ?`;
    const missing = await compareFirstWithAllProxy<Record<string, unknown>>(
      bindings.DB, canonicalSql, ["019b3000-0000-7000-8000-000000000999"],
    );
    expect(missing.query).toBe(canonicalSql);
    expect(missing.proxyQuery).toBe(missing.query);
    expect(missing.executionCount).toBe(2);
    expect(missing.bindings).toEqual(missing.proxyBindings);
    expect(missing.first).toBeNull();
    expect(missing.allFirst).toBeNull();
    expect(missing.resultCount).toBe(0);
    expect(missing.metadata).toEqual({ rowsRead: 0, rowsWritten: 0 });
  });

  it("fails before the underlying batch when a statement was not wrapped", async () => {
    const underlyingBatch = vi.fn(async () => []);
    const database = {
      prepare: vi.fn(() => ({ bind: vi.fn(() => ({})) })),
      batch: underlyingBatch,
    } as unknown as D1Database;
    const instrumented = instrumentDatabase(database);

    await expect(instrumented.DB.batch([{} as D1PreparedStatement]))
      .rejects.toThrow(/untracked D1PreparedStatement/);
    expect(underlyingBatch).not.toHaveBeenCalled();
  });

  it("rejects missing row metadata and unsupported instrumentation methods", async () => {
    const bound = {
      first: vi.fn(async () => null),
      all: vi.fn(async () => ({ success: true, results: [] })),
      run: vi.fn(async () => ({ success: true, results: [] })),
    } as unknown as D1PreparedStatement;
    const database = {
      prepare: vi.fn(() => ({ bind: vi.fn(() => bound) })),
      batch: vi.fn(async () => []),
    } as unknown as D1Database;
    const instrumented = instrumentDatabase(database);

    await expect(instrumented.DB.prepare("SELECT 1 AS value").bind().all())
      .rejects.toThrow(/row metadata unavailable/);
    await expect(instrumented.DB.prepare("SELECT 1 AS value").bind().raw())
      .rejects.toThrow(/raw\(\) is not supported/);
    await expect(instrumented.DB.exec("SELECT 1 AS value"))
      .rejects.toThrow(/exec\(\) is not supported/);
    await expect(instrumented.DB.dump()).rejects.toThrow(/dump\(\) is not supported/);
    expect(() => instrumented.DB.withSession()).toThrow(/withSession\(\) is not supported/);
  });
});

async function compareFirstWithAllProxy<T>(
  database: D1Database,
  sql: string,
  bindings: unknown[],
  columnName?: string,
) {
  const executions: Array<{ sql: string; bindings: unknown[] }> = [];
  const observedDatabase = observePreparedStatements(database, executions);
  const firstBindings = [...bindings];
  const proxyBindings = [...bindings];
  const firstStatement = observedDatabase.prepare(sql).bind(...firstBindings);
  const proxyStatement = observedDatabase.prepare(sql).bind(...proxyBindings);
  const first = columnName === undefined
    ? await firstStatement.first<T>()
    : await firstStatement.first<T>(columnName);
  const all = await proxyStatement.all<Record<string, unknown>>();
  const allFirst = firstFromAll<T>(all.results, columnName);
  const metadata = requireD1Metadata(all.meta);
  const firstExecution = executions[0];
  const proxyExecution = executions[1];
  return {
    query: firstExecution?.sql,
    proxyQuery: proxyExecution?.sql,
    bindings: firstExecution?.bindings,
    proxyBindings: proxyExecution?.bindings,
    first,
    allFirst,
    resultCount: all.results.length,
    executionCount: executions.length,
    metadataSource: "same-query .all() emulator proxy",
    metadata: { rowsRead: metadata.rows_read, rowsWritten: metadata.rows_written },
  };
}

function observePreparedStatements(
  database: D1Database,
  executions: Array<{ sql: string; bindings: unknown[] }>,
): D1Database {
  return {
    prepare(sql: string) {
      const statement = database.prepare(sql);
      return {
        bind(...values: unknown[]) {
          executions.push({ sql, bindings: [...values] });
          return statement.bind(...values);
        },
      };
    },
  } as unknown as D1Database;
}

function firstFromAll<T>(results: Array<Record<string, unknown>>, columnName?: string): T | null {
  const row = results[0];
  if (!row) return null;
  return (columnName === undefined ? row : row[columnName]) as T;
}

function requireD1Metadata(meta: { rows_read?: number; rows_written?: number } | undefined): D1Metadata {
  const rowsRead = meta?.rows_read;
  const rowsWritten = meta?.rows_written;
  if (!Number.isSafeInteger(rowsRead) || (rowsRead ?? -1) < 0
    || !Number.isSafeInteger(rowsWritten) || (rowsWritten ?? -1) < 0) {
    throw new Error("D1 .all() emulator proxy did not return complete row metadata");
  }
  return { rows_read: rowsRead!, rows_written: rowsWritten! };
}

async function receiveSubmittedRun(bindings: Env, sent: unknown[], overrides: Record<string, unknown> = {}) {
  const created = await submit(bindings, overrides, crypto.randomUUID());
  const delivery = message(sent.at(-1));
  await deliver(bindings, [delivery]);
  return { runId: created.body.data.id as string, delivery };
}

describe("native Queue intake", () => {
  it("[QUEUE-NATIVE-RECEIPT-01] acknowledges only after a durable canonical receipt", async () => {
    const { bindings, sent } = testEnv();
    const { runId, delivery } = await receiveSubmittedRun(bindings, sent);
    const receipt = await bindings.DB.prepare("SELECT run_id, request_hash, queue_name FROM run_intake_receipts WHERE run_id = ?")
      .bind(runId).first<{ run_id: string; request_hash: string; queue_name: string }>();

    expect(queueWorker.queue).toBeTypeOf("function");
    expect(delivery.ack).toHaveBeenCalledOnce();
    expect(delivery.retry).not.toHaveBeenCalled();
    expect(receipt).toMatchObject({ run_id: runId, queue_name: "soyuz-runs" });

    const duplicate = message(sent[0]);
    await deliver(bindings, [duplicate]);
    expect(duplicate.ack).toHaveBeenCalledOnce();
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS count FROM run_intake_receipts WHERE run_id = ?")
      .bind(runId).first<{ count: number }>()).toMatchObject({ count: 1 });
  });

  it("[QUEUE-NATIVE-METRICS-01] instruments local D1 result metadata for assignment and receipt retries", async () => {
    const { bindings, sent } = testEnv();
    await submit(bindings, { ref: "rehearsal/metrics" }, crypto.randomUUID());
    await addNode(bindings, "fleet-node-metrics");
    const instrumented = instrumentDatabase(bindings.DB);
    const measured = { ...bindings, DB: instrumented.DB, FLEET_ASSIGNMENTS_ENABLED: "true" } as Env;

    const idle = await handleRequest(await signedClaim("fleet-node-metrics"), measured);
    expect(idle.status).toBe(204);
    const idlePoll = instrumented.snapshot();
    expect(idlePoll).toEqual({
      statements: 6,
      unmeasuredFirstCalls: 3,
      metadataStatements: 3,
      metadataRowsRead: 13,
      metadataRowsWritten: 0,
      metadataBySource: { all: 0, run: 0, batch: 3 },
    });

    instrumented.reset();
    const first = message(sent[0]);
    await deliver(measured, [first]);
    const firstReceipt = instrumented.snapshot();
    expect(first.ack).toHaveBeenCalledOnce();
    expect(firstReceipt).toEqual({
      statements: 3,
      unmeasuredFirstCalls: 2,
      metadataStatements: 1,
      metadataRowsRead: 1,
      metadataRowsWritten: 3,
      metadataBySource: { all: 0, run: 1, batch: 0 },
    });

    instrumented.reset();
    const duplicate = message(sent[0]);
    await deliver(measured, [duplicate]);
    const duplicateReceipt = instrumented.snapshot();
    expect(duplicate.ack).toHaveBeenCalledOnce();
    expect(duplicateReceipt).toEqual({
      statements: 3,
      unmeasuredFirstCalls: 2,
      metadataStatements: 1,
      metadataRowsRead: 1,
      metadataRowsWritten: 0,
      metadataBySource: { all: 0, run: 1, batch: 0 },
    });

    instrumented.reset();
    const ackLost = message(sent[0]);
    ackLost.ack = vi.fn(() => { throw new Error("synthetic ACK loss after receipt commit"); });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await deliver(measured, [ackLost]);
    } finally {
      warning.mockRestore();
    }
    const ackRetry = instrumented.snapshot();
    expect(ackLost.retry).toHaveBeenCalledOnce();
    expect(ackRetry).toEqual({
      statements: 3,
      unmeasuredFirstCalls: 2,
      metadataStatements: 1,
      metadataRowsRead: 1,
      metadataRowsWritten: 0,
      metadataBySource: { all: 0, run: 1, batch: 0 },
    });

    instrumented.reset();
    const redelivery = message(sent[0]);
    await deliver(measured, [redelivery]);
    expect(redelivery.ack).toHaveBeenCalledOnce();
    expect(instrumented.snapshot()).toEqual({
      statements: 3,
      unmeasuredFirstCalls: 2,
      metadataStatements: 1,
      metadataRowsRead: 1,
      metadataRowsWritten: 0,
      metadataBySource: { all: 0, run: 1, batch: 0 },
    });
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS count FROM run_intake_receipts")
      .first<{ count: number }>()).toMatchObject({ count: 1 });
  });

  it("[QUEUE-NATIVE-RECONCILE-01] reconciles a lost producer response and keeps an ACK loss idempotent through assignment", async () => {
    const { bindings, sent } = testEnv();
    let sendCalls = 0;
    bindings.RUN_QUEUE = {
      send: vi.fn(async (body: unknown) => {
        sent.push(body as (typeof sent)[number]);
        sendCalls += 1;
        if (sendCalls === 1) throw new Error("message accepted; send response lost");
      }),
    } as unknown as Env["RUN_QUEUE"];

    const admission = await submit(bindings, { ref: "rehearsal/lost-send" }, crypto.randomUUID());
    expect(admission.response.status).toBe(503);
    const run = await bindings.DB.prepare("SELECT id, request_hash, status FROM runs WHERE status = 'admitting'")
      .first<{ id: string; request_hash: string; status: string }>();
    expect(run).toMatchObject({ status: "admitting" });
    expect(sent).toHaveLength(1);

    await addNode(bindings, "fleet-node-recovery");
    const enabled = { ...bindings, FLEET_ASSIGNMENTS_ENABLED: "true" } as Env;
    const held = await handleRequest(await signedClaim("fleet-node-recovery"), enabled);
    expect(held.status).toBe(204);

    const acceptedButUnfinalized = message(sent[0]);
    await deliver(bindings, [acceptedButUnfinalized]);
    expect(acceptedButUnfinalized.ack).toHaveBeenCalledOnce();
    expect((await support.getRun(bindings.DB, run!.id))?.status).toBe("admitting");

    await support.reconcileAdmissions(enabled, new Date(Date.now() + 61_000));
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect((await support.getRun(bindings.DB, run!.id))?.status).toBe("queued");

    const ackLost = message(sent[1]);
    ackLost.ack = vi.fn(() => { throw new Error("simulated consumer crash after durable receipt"); });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await deliver(bindings, [ackLost]);
    } finally {
      warning.mockRestore();
    }
    expect(ackLost.ack).toHaveBeenCalledOnce();
    expect(ackLost.retry).toHaveBeenCalledOnce();

    const redelivery = message(sent[1]);
    await deliver(bindings, [redelivery]);
    expect(redelivery.ack).toHaveBeenCalledOnce();
    expect(redelivery.retry).not.toHaveBeenCalled();
    const receipt = await bindings.DB.prepare("SELECT request_hash, queue_name FROM run_intake_receipts WHERE run_id = ?")
      .bind(run!.id).first<{ request_hash: string; queue_name: string }>();
    expect(receipt).toEqual({ request_hash: run!.request_hash, queue_name: "soyuz-runs" });
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS count FROM run_intake_receipts WHERE run_id = ?")
      .bind(run!.id).first<{ count: number }>()).toMatchObject({ count: 1 });

    const assignmentResponse = await handleRequest(await signedClaim("fleet-node-recovery"), enabled);
    const assignment = await assignmentResponse.json() as any;
    expect(assignmentResponse.status).toBe(200);
    expect(assignment.data.assignment).toMatchObject({ runId: run!.id, requestHash: run!.request_hash });
  });

  it("[QUEUE-NATIVE-REORDER-01] accepts reordered duplicate deliveries once and assigns each canonical run at most once", async () => {
    const { bindings, sent } = testEnv();
    const first = await submit(bindings, { ref: "rehearsal/ref-a" }, crypto.randomUUID());
    const second = await submit(bindings, { ref: "rehearsal/ref-b" }, crypto.randomUUID());
    const firstRunId = first.body.data.id as string;
    const secondRunId = second.body.data.id as string;
    expect(sent).toHaveLength(2);

    const reversed = [message(sent[1]), message(sent[0]), message(sent[1])];
    await deliver(bindings, reversed);
    expect(reversed.map((item) => item.ack).every((ack) => ack.mock.calls.length === 1)).toBe(true);
    const receipts = await bindings.DB.prepare("SELECT run_id, request_hash FROM run_intake_receipts ORDER BY run_id")
      .all<{ run_id: string; request_hash: string }>();
    expect(receipts.results?.map((row) => row.run_id).sort()).toEqual([firstRunId, secondRunId].sort());
    expect(receipts.results).toHaveLength(2);

    await addNode(bindings, "fleet-node-reorder-a");
    await addNode(bindings, "fleet-node-reorder-b");
    const enabled = { ...bindings, FLEET_ASSIGNMENTS_ENABLED: "true", FLEET_GLOBAL_CONCURRENCY_CAP: "2" } as Env;
    const [a, b] = await Promise.all([
      handleRequest(await signedClaim("fleet-node-reorder-a"), enabled),
      handleRequest(await signedClaim("fleet-node-reorder-b"), enabled),
    ]);
    const assignments = await Promise.all([a.json(), b.json()]) as any[];
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(new Set(assignments.map((body) => body.data.assignment.runId))).toEqual(new Set([firstRunId, secondRunId]));
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS count FROM runs WHERE status IN ('claimed','running','cancel_requested')")
      .first<{ count: number }>()).toMatchObject({ count: 2 });
  });
});

describe("native Queue admission race", () => {
  it("[QUEUE-NATIVE-RECEIPT-01] records send-before-queued delivery without exposing an admitting run", async () => {
    const { bindings } = testEnv();
    await addNode(bindings, "fleet-node-a");
    const request = RunRequestSchema.parse(validRequest());
    const runId = "00000000-0000-4000-8000-000000000101";
    const now = new Date().toISOString();
    await support.insertRun(bindings.DB, {
      id: runId,
      request,
      requestHash: "a".repeat(64),
      idempotencyKey: null,
      correlationId: "00000000-0000-4000-8000-000000000102",
      requestId: "00000000-0000-4000-8000-000000000103",
      createdAt: now,
    });
    const envelope = {
      contractVersion: "1",
      runId,
      createdAt: now,
      correlationId: "00000000-0000-4000-8000-000000000102",
      requestId: "00000000-0000-4000-8000-000000000103",
      request,
    };
    const delivery = message(envelope);
    await deliver(bindings, [delivery]);

    const row = await support.getRun(bindings.DB, runId);
    expect(delivery.ack).toHaveBeenCalledOnce();
    expect(row?.status).toBe("admitting");
    expect(await bindings.DB.prepare("SELECT 1 AS present FROM run_intake_receipts WHERE run_id = ?")
      .bind(runId).first()).not.toBeNull();

    const env = { ...bindings, FLEET_ASSIGNMENTS_ENABLED: "true" } as Env;
    const held = await handleRequest(await signedClaim("fleet-node-a"), env);
    expect(held.status).toBe(204);
    const queuedAt = new Date().toISOString();
    await support.transitionRun(bindings.DB, runId, "queued", { queued_at: queuedAt }, {
      eventId: "system:admission:queued",
      type: "run.queued",
      occurredAt: queuedAt,
      recordedAt: queuedAt,
      payload: { queue: "soyuz-runs" },
    });
    const available = await handleRequest(await signedClaim("fleet-node-a"), env);
    const availableBody = await available.json() as any;
    expect(available.status).toBe(200);
    expect(availableBody.data.assignment.runId).toBe(runId);
  });
});

describe("native Queue failure handling", () => {
  it("retries poison and unknown deliveries, and retries only the failed item in a mixed batch", async () => {
    const { bindings, sent } = testEnv();
    await submit(bindings);
    const valid = message(sent[0]);
    const poison = message({ contractVersion: "v2", runId: "not-a-uuid" });
    await deliver(bindings, [valid, poison]);

    expect(valid.ack).toHaveBeenCalledOnce();
    expect(valid.retry).not.toHaveBeenCalled();
    expect(poison.ack).not.toHaveBeenCalled();
    expect(poison.retry).toHaveBeenCalledOnce();

    const unknown = message({ ...sent[0] as object, runId: "00000000-0000-4000-8000-000000000104" });
    await deliver(bindings, [unknown]);
    expect(unknown.ack).not.toHaveBeenCalled();
    expect(unknown.retry).toHaveBeenCalledOnce();

    const mismatched = message({
      ...sent[0] as object,
      request: { ...(sent[0] as any).request, taskPrompt: "altered after canonical admission" },
    });
    await deliver(bindings, [mismatched]);
    expect(mismatched.ack).not.toHaveBeenCalled();
    expect(mismatched.retry).toHaveBeenCalledOnce();
  });

  it("does not acknowledge when D1 cannot durably persist an intake receipt", async () => {
    const { bindings, sent } = testEnv();
    await submit(bindings);
    const delivery = message(sent[0]);
    const unavailable = { ...bindings, DB: { prepare() { throw new Error("D1 unavailable"); } } } as unknown as Env;
    await deliver(unavailable, [delivery]);
    expect(delivery.ack).not.toHaveBeenCalled();
    expect(delivery.retry).toHaveBeenCalledOnce();
  });

  it("does not consume messages from a different queue identity", async () => {
    const { bindings, sent } = testEnv();
    await submit(bindings);
    const deliveries = [message(sent[0]), message(sent[0])];
    await deliver(bindings, deliveries, "soyuz-runs-production-mismatch");
    for (const delivery of deliveries) {
      expect(delivery.ack).not.toHaveBeenCalled();
      expect(delivery.retry).toHaveBeenCalledOnce();
    }
  });
});

describe("signed fleet assignment", () => {
  it("returns the oldest durably available run with a claim fence and exact request scope", async () => {
    const { bindings, sent } = testEnv();
    await addNode(bindings, "fleet-node-a");
    const { runId } = await receiveSubmittedRun(bindings, sent);
    const env = { ...bindings, FLEET_ASSIGNMENTS_ENABLED: "true", FLEET_GLOBAL_CONCURRENCY_CAP: "2" } as Env;

    const response = await handleRequest(await signedClaim("fleet-node-a"), env);
    const body = await response.json() as any;

    expect(response.status).toBe(200);
    expect(body.data.assignment).toMatchObject({
      runId,
      requestHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      request: { repoUrl: "https://github.com/example/project", ref: "main", taskMode: "patch" },
      scope: { repoUrl: "https://github.com/example/project", ref: "main", taskMode: "patch", publishMode: "pr" },
    });
    expect(body.data.assignment.claimCallbackId).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.data.assignment.claimExpiresAt).toBeTruthy();
  });

  it("recovers a lost claim response for the same logical request ID with a fresh transport nonce", async () => {
    const { bindings, sent } = testEnv();
    await addNode(bindings, "fleet-node-a");
    await receiveSubmittedRun(bindings, sent);
    const env = { ...bindings, FLEET_ASSIGNMENTS_ENABLED: "true" } as Env;
    const requestId = "00000000-0000-4000-8000-000000000110";
    const first = await handleRequest(await signedClaim("fleet-node-a", requestId), env);
    const firstBody = await first.json() as any;
    const replay = await handleRequest(await signedClaim("fleet-node-a", requestId), env);
    const replayBody = await replay.json() as any;

    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(replayBody.data.assignment).toEqual(firstBody.data.assignment);
  });

  it("denies an idempotent replay after the node is paused", async () => {
    const { bindings, sent } = testEnv();
    const nodeId = "fleet-node-a";
    const requestId = "00000000-0000-4000-8000-000000000111";
    await addNode(bindings, nodeId);
    await receiveSubmittedRun(bindings, sent);
    const env = { ...bindings, FLEET_ASSIGNMENTS_ENABLED: "true" } as Env;
    const first = await handleRequest(await signedClaim(nodeId, requestId), env);
    expect(first.status).toBe(200);

    await bindings.DB.prepare("UPDATE fleet_nodes SET state = 'paused' WHERE node_id = ?").bind(nodeId).run();
    const replay = await handleRequest(await signedClaim(nodeId, requestId), env);

    expect(replay.status).toBe(403);
    expect((await replay.json() as any).error.code).toBe("FLEET_NODE_NOT_ELIGIBLE");
  });
});

describe("fleet assignment concurrency", () => {
  it("keeps concurrent claims from two signed node identities fenced to separate runs", async () => {
    const { bindings, sent } = testEnv();
    await addNode(bindings, "fleet-node-a");
    await addNode(bindings, "fleet-node-b");
    const first = await receiveSubmittedRun(bindings, sent, { ref: "fleet/node-a" });
    const second = await receiveSubmittedRun(bindings, sent, { ref: "fleet/node-b" });
    const env = { ...bindings, FLEET_ASSIGNMENTS_ENABLED: "true", FLEET_GLOBAL_CONCURRENCY_CAP: "2" } as Env;
    const [requestA, requestB] = await Promise.all([signedClaim("fleet-node-a"), signedClaim("fleet-node-b")]);
    const [responseA, responseB] = await Promise.all([
      handleRequest(requestA, env),
      handleRequest(requestB, env),
    ]);
    const assignments = await Promise.all([responseA.json(), responseB.json()]) as any[];
    const assignmentA = assignments[0].data.assignment;
    const assignmentB = assignments[1].data.assignment;
    const owners = await bindings.DB.prepare("SELECT id, worker_id, status FROM runs WHERE id IN (?, ?) ORDER BY id")
      .bind(first.runId, second.runId).all<{ id: string; worker_id: string; status: string }>();

    expect([responseA.status, responseB.status]).toEqual([200, 200]);
    expect(new Set([assignmentA.runId, assignmentB.runId])).toEqual(new Set([first.runId, second.runId]));
    expect(assignmentA.claimCallbackId).toMatch(/^[0-9a-f-]{36}$/);
    expect(assignmentB.claimCallbackId).toMatch(/^[0-9a-f-]{36}$/);
    expect(owners.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ worker_id: "fleet-node-a", status: "claimed" }),
      expect.objectContaining({ worker_id: "fleet-node-b", status: "claimed" }),
    ]));
  });

  it("atomically limits one active run per node and one run per global slot under races", async () => {
    const { bindings, sent } = testEnv();
    await addNode(bindings, "fleet-node-a");
    await addNode(bindings, "fleet-node-b");
    await receiveSubmittedRun(bindings, sent, { ref: "fleet/one" });
    await receiveSubmittedRun(bindings, sent, { ref: "fleet/two" });
    await receiveSubmittedRun(bindings, sent, { ref: "fleet/three" });
    const env = { ...bindings, FLEET_ASSIGNMENTS_ENABLED: "true", FLEET_GLOBAL_CONCURRENCY_CAP: "2" } as Env;

    const sameNode = await Promise.all([
      handleRequest(await signedClaim("fleet-node-a"), env),
      handleRequest(await signedClaim("fleet-node-a"), env),
    ]);
    const firstStatuses = sameNode.map((response) => response.status).sort();
    const nodeB = await handleRequest(await signedClaim("fleet-node-b"), env);
    const capped = await handleRequest(await signedClaim("fleet-node-b"), env);
    const active = await bindings.DB.prepare("SELECT COUNT(*) AS count FROM runs WHERE status IN ('claimed','running','cancel_requested')")
      .first<{ count: number }>();

    expect(firstStatuses).toEqual([200, 204]);
    expect(nodeB.status).toBe(200);
    expect(capped.status).toBe(204);
    expect(active?.count).toBe(2);
  });

  it("serializes active assignments for the same repository and ref across nodes", async () => {
    const { bindings, sent } = testEnv();
    await addNode(bindings, "fleet-node-a");
    await addNode(bindings, "fleet-node-b");
    await receiveSubmittedRun(bindings, sent, { ref: "same/ref" });
    await receiveSubmittedRun(bindings, sent, { ref: "same/ref" });
    const env = { ...bindings, FLEET_ASSIGNMENTS_ENABLED: "true" } as Env;
    const first = await handleRequest(await signedClaim("fleet-node-a"), env);
    const competing = await handleRequest(await signedClaim("fleet-node-b"), env);

    expect(first.status).toBe(200);
    expect(competing.status).toBe(204);
  });
});

describe("fleet assignment eligibility", () => {
  it("denies paused nodes and tasks outside their approved capabilities", async () => {
    const { bindings, sent } = testEnv();
    await addNode(bindings, "fleet-node-paused", ["task:patch"], "paused");
    await addNode(bindings, "fleet-node-inspect-only", ["task:inspect"]);
    await receiveSubmittedRun(bindings, sent);
    const env = { ...bindings, FLEET_ASSIGNMENTS_ENABLED: "true" } as Env;

    const paused = await handleRequest(await signedClaim("fleet-node-paused"), env);
    const incompatible = await handleRequest(await signedClaim("fleet-node-inspect-only"), env);

    expect(paused.status).toBe(403);
    expect(incompatible.status).toBe(204);
  });

  it("keeps the endpoint disabled by default and rejects bearer plus signed auth", async () => {
    const { bindings, sent } = testEnv();
    await addNode(bindings, "fleet-node-a");
    await receiveSubmittedRun(bindings, sent);
    const disabled = await handleRequest(await signedClaim("fleet-node-a"), bindings);
    const mixed = await signedClaim("fleet-node-a");
    mixed.headers.set("authorization", "Bearer worker-test-token-value-long-enough");
    const mixedResponse = await handleRequest(mixed, { ...bindings, FLEET_ASSIGNMENTS_ENABLED: "true" } as Env);

    expect(disabled.status).toBe(503);
    expect(mixedResponse.status).toBe(401);
  });

  it("disables shared-key claim callbacks when the managed assignment path is enabled", async () => {
    const { bindings } = testEnv();
    const created = await submit(bindings, {}, crypto.randomUUID());
    const runId = created.body.data.id as string;
    const response = await handleRequest(new Request(`https://soyuz.test/v1/worker/runs/${runId}/claim`, {
      method: "POST",
      headers: { authorization: "Bearer worker-test-token-value-long-enough", "content-type": "application/json" },
      body: JSON.stringify({ contractVersion: "1", callbackId: crypto.randomUUID(), workerId: "legacy-node" }),
    }), { ...bindings, FLEET_ASSIGNMENTS_ENABLED: "true" } as Env);

    expect(response.status).toBe(410);
    expect((await support.getRun(bindings.DB, runId))?.status).toBe("queued");
  });

  it("[FLEET-DRAIN-01] stops new assignments while draining and lets the current signed owner finish cancellation", async () => {
    const { bindings, sent } = testEnv();
    const nodeId = "fleet-node-draining";
    await addNode(bindings, nodeId);
    const { runId } = await receiveSubmittedRun(bindings, sent, { ref: "rehearsal/drain" });
    const enabled = { ...bindings, FLEET_ASSIGNMENTS_ENABLED: "true" } as Env;
    const firstClaim = await handleRequest(await signedClaim(nodeId), enabled);
    const firstBody = await firstClaim.json() as any;
    const claimCallbackId = firstBody.data.assignment.claimCallbackId as string;
    expect(firstClaim.status).toBe(200);

    await bindings.DB.prepare("UPDATE fleet_nodes SET state = 'draining' WHERE node_id = ?").bind(nodeId).run();
    const noNewWork = await handleRequest(await signedClaim(nodeId), enabled);
    expect(noNewWork.status).toBe(403);
    expect((await noNewWork.json() as any).error.code).toBe("FLEET_NODE_NOT_ELIGIBLE");

    const started = await handleRequest(await signedFleetPost(nodeId, `/v1/worker/runs/${runId}/started`, {
      contractVersion: "1", callbackId: crypto.randomUUID(), claimCallbackId, workerId: nodeId,
    }, crypto.randomUUID(), claimCallbackId), enabled);
    expect(started.status).toBe(200);
    const requested = await handleRequest(new Request(`https://soyuz.test/v1/runs/${runId}/cancel`, {
      method: "POST", headers: { authorization: "Bearer client-test-token-value-long-enough" },
    }), enabled);
    expect(requested.status).toBe(202);
    expect((await requested.json() as any).data.status).toBe("cancel_requested");

    const cancelled = await handleRequest(await signedFleetPost(nodeId, `/v1/worker/runs/${runId}/cancelled`, {
      contractVersion: "1", callbackId: crypto.randomUUID(), claimCallbackId, workerId: nodeId,
      summary: "Synthetic local rehearsal cancellation.",
    }, crypto.randomUUID(), claimCallbackId), enabled);
    expect(cancelled.status).toBe(200);
    expect((await support.getRun(bindings.DB, runId))?.status).toBe("cancelled");
  });

  it("[FLEET-CLAIM-RECOVERY-01] recovers an expired unstarted claim and rejects its stale signed start", async () => {
    const { bindings, sent } = testEnv();
    const nodeId = "fleet-node-recovery-fence";
    await addNode(bindings, nodeId);
    const { runId } = await receiveSubmittedRun(bindings, sent, { ref: "rehearsal/claim-expiry" });
    const enabled = { ...bindings, FLEET_ASSIGNMENTS_ENABLED: "true" } as Env;
    const originalClaimResponse = await handleRequest(await signedClaim(nodeId), enabled);
    const original = await originalClaimResponse.json() as any;
    const staleClaimCallbackId = original.data.assignment.claimCallbackId as string;
    expect(originalClaimResponse.status).toBe(200);

    await bindings.DB.prepare("UPDATE runs SET claim_expires_at = ? WHERE id = ?")
      .bind(new Date(Date.now() - 121_000).toISOString(), runId).run();
    await support.reconcileAdmissions(enabled, new Date());
    const recovered = await support.getRun(bindings.DB, runId);
    expect(recovered).toMatchObject({ status: "queued", started_at: null });
    expect(sent).toHaveLength(2);
    expect((sent[1] as any).runId).toBe(runId);

    const recoveredDelivery = message(sent[1]);
    await deliver(bindings, [recoveredDelivery]);
    expect(recoveredDelivery.ack).toHaveBeenCalledOnce();
    const replacementResponse = await handleRequest(await signedClaim(nodeId, crypto.randomUUID()), enabled);
    const replacement = await replacementResponse.json() as any;
    expect(replacementResponse.status).toBe(200);
    expect(replacement.data.assignment.runId).toBe(runId);
    expect(replacement.data.assignment.claimCallbackId).not.toBe(staleClaimCallbackId);

    const staleStart = await handleRequest(await signedFleetPost(nodeId, `/v1/worker/runs/${runId}/started`, {
      contractVersion: "1", callbackId: crypto.randomUUID(), claimCallbackId: staleClaimCallbackId, workerId: nodeId,
    }, crypto.randomUUID(), staleClaimCallbackId), enabled);
    expect(staleStart.status).toBe(409);
    expect((await staleStart.json() as any).error.code).toBe("STALE_CLAIM");

    const currentClaimCallbackId = replacement.data.assignment.claimCallbackId as string;
    const currentStart = await handleRequest(await signedFleetPost(nodeId, `/v1/worker/runs/${runId}/started`, {
      contractVersion: "1", callbackId: crypto.randomUUID(), claimCallbackId: currentClaimCallbackId, workerId: nodeId,
    }, crypto.randomUUID(), currentClaimCallbackId), enabled);
    expect(currentStart.status).toBe(200);
    expect((await support.getRun(bindings.DB, runId))?.status).toBe("running");
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS count FROM runs WHERE status IN ('claimed','running','cancel_requested') AND id = ?")
      .bind(runId).first<{ count: number }>()).toMatchObject({ count: 1 });
  });

  it("[FLEET-ROLLBACK-01] allows the old claim path to take queued work without replacing a managed owner", async () => {
    const { bindings, sent } = testEnv();
    const first = await receiveSubmittedRun(bindings, sent, { ref: "rehearsal/rollback-a" });
    const second = await receiveSubmittedRun(bindings, sent, { ref: "rehearsal/rollback-b" });
    await addNode(bindings, "fleet-node-before-rollback");
    const native = { ...bindings, FLEET_ASSIGNMENTS_ENABLED: "true" } as Env;
    const managed = await handleRequest(await signedClaim("fleet-node-before-rollback"), native);
    const managedBody = await managed.json() as any;
    expect(managed.status).toBe(200);
    const managedRunId = managedBody.data.assignment.runId as string;
    const queuedRunId = [first.runId, second.runId].find((runId) => runId !== managedRunId)!;

    const rollback = { ...bindings, FLEET_ASSIGNMENTS_ENABLED: "false" } as Env;
    const legacyDuplicate = await support.claimRun(rollback, managedBody.data.assignment.runId,
      "legacy-rollback-controller", crypto.randomUUID());
    const afterDuplicateAttempt = await support.getRun(bindings.DB, managedBody.data.assignment.runId);
    expect(legacyDuplicate.response.status).not.toBe(200);
    expect(afterDuplicateAttempt).toMatchObject({
      status: "claimed",
      worker_id: "fleet-node-before-rollback",
      started_at: null,
    });

    const legacyBacklog = await support.claimRun(rollback, queuedRunId, "legacy-rollback-controller", crypto.randomUUID());
    expect(legacyBacklog.response.status).toBe(200);
    expect((await support.getRun(bindings.DB, queuedRunId))?.worker_id).toBe("legacy-rollback-controller");
    expect((await support.getRun(bindings.DB, managedRunId))?.worker_id).toBe("fleet-node-before-rollback");
  });
});

describe("fleet assignment retention recovery", () => {
  it("does not re-enqueue a received native message after retention age", async () => {
    const { bindings, sent } = testEnv();
    const { runId } = await receiveSubmittedRun(bindings, sent);
    const before = await bindings.DB.prepare("SELECT COUNT(*) AS count FROM run_intake_receipts WHERE run_id = ?")
      .bind(runId).first<{ count: number }>();
    const old = new Date(Date.now() - 2 * 24 * 60 * 60_000).toISOString();
    await bindings.DB.prepare("UPDATE runs SET updated_at = ? WHERE id = ?").bind(old, runId).run();

    await support.reconcileAdmissions({
      ...bindings,
      FLEET_ASSIGNMENTS_ENABLED: "true",
      FLEET_QUEUE_RETENTION_SECONDS: "86400",
    } as Env, new Date());

    expect(before?.count).toBe(1);
    expect(sent).toHaveLength(1);
    expect((await support.getRun(bindings.DB, runId))?.status).toBe("queued");
  });

  it("records a single native retention recovery attempt before re-enqueue and does not blindly repeat it", async () => {
    const { bindings, sent } = testEnv();
    const created = await submit(bindings, {}, crypto.randomUUID());
    const runId = created.body.data.id as string;
    sent.length = 0;
    const old = new Date(Date.now() - 2 * 60_000).toISOString();
    await bindings.DB.prepare("UPDATE runs SET updated_at = ? WHERE id = ?").bind(old, runId).run();
    const nativeEnv = {
      ...bindings,
      FLEET_ASSIGNMENTS_ENABLED: "true",
      FLEET_QUEUE_RETENTION_SECONDS: "60",
    } as Env;

    await support.reconcileAdmissions(nativeEnv, new Date());
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ runId });
    await bindings.DB.prepare("UPDATE runs SET updated_at = ? WHERE id = ?").bind(old, runId).run();
    await support.reconcileAdmissions(nativeEnv, new Date(Date.now() + 2 * 60_000));
    expect(sent).toHaveLength(1);
    expect(await bindings.DB.prepare(`SELECT COUNT(*) AS count FROM run_events
      WHERE run_id = ? AND event_id = 'system:queue-recovery:native-v1'`).bind(runId).first<{ count: number }>())
      .toMatchObject({ count: 1 });
  });
});
