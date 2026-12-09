import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, test } from "node:test";
import { createTestHarness, type WorkerHandle as WranglerWorkerHandle } from "wrangler";

const TESTACODA = JSON.parse(readFileSync(new URL("../tests/fixtures/testacoda-publication-metadata.json", import.meta.url), "utf8")) as {
  baseSha: string;
  readmeBlobSha: string;
  oldLine: string;
  approvedLine: string;
  title: string;
  body: string;
};
const TESTACODA_README_BASE = readFileSync(new URL("../tests/fixtures/testacoda-readme.md", import.meta.url), "utf8");

const WORKER_TOKEN = "publication-intent-06-worker-test-token-000000";
const WORKER_ID = "rusty-fossil-test-host";
const RUN_ID = "019a6000-0000-7000-8000-000000000061";
const ARTIFACT_ID = "019a6000-0000-7000-8000-000000000062";
const CLAIM_ID = "019a6000-0000-7000-8000-000000000063";
const STARTED_ID = "019a6000-0000-7000-8000-000000000064";
const VALIDATION_EVENT_ID = "019a6000-0000-7000-8000-000000000065";
const COMPLETE_ID = "019a6000-0000-7000-8000-000000000066";
const REPOSITORY_URL = "https://github.com/CyanAutomation/testacoda";

type WorkerHarness = ReturnType<typeof createTestHarness>;
type TestEnv = {
  DB: any;
  ARTIFACTS?: unknown;
  PUBLICATION_DISPATCH_ENABLED: string;
  KIRISAME?: unknown;
  RUN_QUEUE?: unknown;
};

let harness: WorkerHarness | undefined;
let worker: WranglerWorkerHandle<TestEnv>;
let env: TestEnv;

before(async () => {
  harness = createTestHarness({
    root: process.cwd(),
    workers: [
      {
        configPath: "tests/fixtures/publication-intent-06.wrangler.jsonc",
        secrets: { WORKER_API_TOKEN: WORKER_TOKEN },
        bindingOverrides: { SENKU: "publication-intent-06-senku-mock" },
      },
      { configPath: "tests/fixtures/publication-intent-06-senku.wrangler.jsonc" },
    ],
  });
  await harness.listen();
  worker = harness.getWorker<TestEnv>("soyuz-publication-intent-06");
  await worker.applyD1Migrations("DB");
  env = await worker.getEnv();
});

after(async () => {
  if (harness) await harness.close();
});

test("[PUBLICATION-INTENT-06] real Soyuz Worker keeps one pinned Testacoda intent across replay with dispatch off", async () => {
  assert.equal(env.PUBLICATION_DISPATCH_ENABLED, "false");
  assert.equal(env.KIRISAME, undefined, "the isolated Worker has no publisher binding");
  assert.equal(env.RUN_QUEUE, undefined, "the fixture cannot enqueue execution work");
  assert.ok(env.ARTIFACTS, "the manifest is stored in the local R2 fixture");

  const requestJson = JSON.stringify({
    repoUrl: REPOSITORY_URL,
    ref: "main",
    taskPrompt: "Turn the README metrics methodology path into a relative link.",
    taskMode: "patch",
    publishMode: "pr",
  });
  const now = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO runs (
    id, contract_version, repo_url, git_ref, status, stage, task_mode, publish_mode,
    request_json, request_hash, created_at, queued_at, updated_at, correlation_id, request_id
  ) VALUES (?, '1', ?, 'main', 'queued', 'queued', 'patch', 'pr', ?, ?, ?, ?, ?, ?, ?)`)
    .bind(
      RUN_ID,
      REPOSITORY_URL,
      requestJson,
      createHash("sha256").update(requestJson).digest("hex"),
      now,
      now,
      now,
      crypto.randomUUID(),
      crypto.randomUUID(),
    )
    .run();

  const claim = await post(`/v1/worker/runs/${RUN_ID}/claim`, {
    contractVersion: "1", callbackId: CLAIM_ID, workerId: WORKER_ID,
  });
  assert.equal(claim.response.status, 200, JSON.stringify(claim.body));
  const started = await post(`/v1/worker/runs/${RUN_ID}/started`, {
    contractVersion: "1", callbackId: STARTED_ID, claimCallbackId: CLAIM_ID, workerId: WORKER_ID,
  });
  assert.equal(started.response.status, 200, JSON.stringify(started.body));

  const fixture = makeTestacodaPublicationFixture(RUN_ID, ARTIFACT_ID);
  assert.equal(fixture.manifest.baseSha, TESTACODA.baseSha);
  const uploaded = await harness!.fetch(`/v1/worker/runs/${RUN_ID}/publication-manifests/${ARTIFACT_ID}`, {
    method: "PUT",
    headers: workerHeaders({
      "content-type": "application/json; charset=utf-8",
      "content-length": String(fixture.manifestBytes.byteLength),
    }),
    body: fixture.manifestBytes,
  });
  assert.equal(uploaded.status, 201, await uploaded.clone().text());

  const evidence = await post(`/v1/worker/runs/${RUN_ID}/events`, {
    contractVersion: "1",
    eventId: VALIDATION_EVENT_ID,
    workerId: WORKER_ID,
    claimCallbackId: CLAIM_ID,
    type: "validation.completed",
    payload: {
      publicationEvidence: {
        evidenceVersion: "1",
        outcome: "passed",
        artifactId: ARTIFACT_ID,
        artifactDigest: fixture.digest,
        runId: RUN_ID,
        repository: { owner: "cyanautomation", name: "testacoda" },
        baseRef: "main",
        baseSha: TESTACODA.baseSha,
      },
    },
  });
  assert.equal(evidence.response.status, 202, JSON.stringify(evidence.body));

  const intentBody = {
    contractVersion: "1",
    artifactId: ARTIFACT_ID,
    artifactDigest: fixture.digest,
    mode: "pr",
    title: TESTACODA.title,
    body: TESTACODA.body,
  };
  const first = await post(`/v1/worker/runs/${RUN_ID}/publication-intents`, intentBody, workerFenceHeaders());
  const replay = await post(`/v1/worker/runs/${RUN_ID}/publication-intents`, intentBody, workerFenceHeaders());
  assert.equal(first.response.status, 201, JSON.stringify(first.body));
  assert.equal(replay.response.status, 200, JSON.stringify(replay.body));
  assert.equal(replay.body.data.publicationId, first.body.data.publicationId);
  assert.equal(replay.body.data.runId, RUN_ID);

  const beforeCompletion = await env.DB.prepare(`SELECT publication_id, state, worker_id, claim_callback_id
    FROM publication_intents WHERE run_id = ?`).bind(RUN_ID)
    .first() as { publication_id: string; state: string; worker_id: string; claim_callback_id: string } | null;
  const intentCount = await countRows("publication_intents", RUN_ID);
  assert.deepEqual(beforeCompletion, {
    publication_id: first.body.data.publicationId,
    state: "authorized",
    worker_id: WORKER_ID,
    claim_callback_id: CLAIM_ID,
  });
  assert.equal(intentCount, 1);

  const completed = await post(`/v1/worker/runs/${RUN_ID}/completed`, {
    contractVersion: "1", callbackId: COMPLETE_ID, workerId: WORKER_ID, claimCallbackId: CLAIM_ID, exitCode: 0,
  });
  assert.equal(completed.response.status, 200, JSON.stringify(completed.body));
  await worker.scheduled({ cron: "*/1 * * * *", scheduledTime: new Date() });

  const run = await env.DB.prepare("SELECT status FROM runs WHERE id = ?").bind(RUN_ID).first() as { status: string } | null;
  const publication = await env.DB.prepare(`SELECT publication_id, state, attempt_count
    FROM publications WHERE run_id = ?`).bind(RUN_ID)
    .first() as { publication_id: string; state: string; attempt_count: number } | null;
  const attempts = await env.DB.prepare(`SELECT COUNT(*) AS count FROM publication_events
    WHERE publication_id = ? AND event_type IN ('publication.attempt_reserved', 'publication.started')`)
    .bind(first.body.data.publicationId).first() as { count: number } | null;
  assert.deepEqual(run, { status: "completed" });
  assert.deepEqual(publication, {
    publication_id: first.body.data.publicationId,
    state: "pending",
    attempt_count: 0,
  });
  assert.equal(attempts?.count, 0);
  assert.equal(await countRows("publication_intents", RUN_ID), 1);
  assert.equal(await senkuCalls(), 0, "publication registration and replay must not invoke inference");
});

async function post(path: string, body: unknown, extraHeaders: Record<string, string> = {}) {
  const response = await harness!.fetch(path, {
    method: "POST",
    headers: {
      authorization: `Bearer ${WORKER_TOKEN}`,
      "content-type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  return { response, body: await response.json() as any };
}

function workerHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return {
    authorization: `Bearer ${WORKER_TOKEN}`,
    "x-soyuz-worker-id": WORKER_ID,
    "x-soyuz-claim-callback-id": CLAIM_ID,
    ...extra,
  };
}

function workerFenceHeaders(): Record<string, string> {
  return {
    "x-soyuz-worker-id": WORKER_ID,
    "x-soyuz-claim-callback-id": CLAIM_ID,
  };
}

async function countRows(table: "publication_intents", runId: string): Promise<number> {
  const result = await env.DB.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE run_id = ?`)
    .bind(runId).first() as { count: number } | null;
  return result?.count ?? 0;
}

async function senkuCalls(): Promise<number> {
  const mock = harness!.getWorker("publication-intent-06-senku-mock");
  const response = await mock.fetch("https://senku.mock/__test/calls");
  const value = await response.json() as { calls: number };
  return value.calls;
}

function makeTestacodaPublicationFixture(runId: string, artifactId: string) {
  // This deterministic fixture is not Rusty Fossil producer output; that provenance gate remains separate.
  const baseBytes = Buffer.from(TESTACODA_README_BASE, "utf8");
  const calculatedBlobSha = createHash("sha1")
    .update(Buffer.concat([Buffer.from(`blob ${baseBytes.byteLength}\0`), baseBytes]))
    .digest("hex");
  assert.equal(calculatedBlobSha, TESTACODA.readmeBlobSha);
  assert.equal(TESTACODA_README_BASE.split(TESTACODA.oldLine).length, 2, "the approved edit must match exactly one line");

  const updatedReadme = TESTACODA_README_BASE.replace(TESTACODA.oldLine, TESTACODA.approvedLine);
  const content = Buffer.from(updatedReadme, "utf8");
  const manifest = {
    contractVersion: "1",
    artifactId,
    runId,
    repository: { owner: "cyanautomation", name: "testacoda" },
    baseRef: "main",
    baseSha: TESTACODA.baseSha,
    fileCount: 1,
    totalBytes: content.byteLength,
    files: [{
      operation: "modify",
      path: "README.md",
      baseBlobSha: TESTACODA.readmeBlobSha,
      content: {
        mediaType: "text/plain; charset=utf-8",
        encoding: "base64",
        byteLength: content.byteLength,
        sha256: createHash("sha256").update(content).digest("hex"),
        data: content.toString("base64"),
      },
    }],
  };
  const canonicalManifest = canonicalJson(manifest);
  const manifestBytes = Buffer.from(canonicalManifest, "utf8");
  const digest = `sha256:${createHash("sha256").update(canonicalManifest).digest("hex")}`;
  return { manifest, manifestBytes, digest };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}
