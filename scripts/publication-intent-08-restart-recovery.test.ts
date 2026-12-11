import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createTestHarness, type WorkerHandle } from "wrangler";
import { stableStringify } from "../src/lib/canonical-json.ts";

const TESTACODA = JSON.parse(readFileSync(new URL("../tests/fixtures/testacoda-publication-metadata.json", import.meta.url), "utf8")) as {
  baseSha: string;
  readmeBlobSha: string;
  oldLine: string;
  approvedLine: string;
  title: string;
  body: string;
};
const TESTACODA_README_BASE = readFileSync(new URL("../tests/fixtures/testacoda-readme.md", import.meta.url), "utf8");

const WORKER_TOKEN = "publication-intent-08-worker-test-token-000000";
const CLIENT_TOKEN = "publication-intent-08-client-test-token-000000";
const KIRISAME_API_KEY = "publication-intent-08-synthetic-kirisame-key";
const WORKER_ID = "rusty-fossil-synthetic-testacoda-worker";
const REPOSITORY_URL = "https://github.com/CyanAutomation/testacoda";
const MOCK_NAME = "publication-intent-08-kirisame-mock";
const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const WORKER_CONFIG = "tests/fixtures/publication-intent-08-restart.wrangler.jsonc";
const MOCK_CONFIG = "tests/fixtures/publication-intent-08-kirisame-mock.wrangler.jsonc";

const CASES = {
  recover: {
    runId: "019b8000-0000-7000-8000-000000000081",
    artifactId: "019b8000-0000-7000-8000-000000000082",
    claimId: "019b8000-0000-7000-8000-000000000083",
    startId: "019b8000-0000-7000-8000-000000000084",
    validationId: "019b8000-0000-7000-8000-000000000085",
    completionId: "019b8000-0000-7000-8000-000000000086",
  },
  expired: {
    runId: "019b8000-0000-7000-8000-000000000091",
    artifactId: "019b8000-0000-7000-8000-000000000092",
    claimId: "019b8000-0000-7000-8000-000000000093",
    startId: "019b8000-0000-7000-8000-000000000094",
    validationId: "019b8000-0000-7000-8000-000000000095",
    completionId: "019b8000-0000-7000-8000-000000000096",
  },
  cancelled: {
    runId: "019b8000-0000-7000-8000-0000000000a1",
    artifactId: "019b8000-0000-7000-8000-0000000000a2",
    claimId: "019b8000-0000-7000-8000-0000000000a3",
    startId: "019b8000-0000-7000-8000-0000000000a4",
    validationId: "019b8000-0000-7000-8000-0000000000a5",
    completionId: "019b8000-0000-7000-8000-0000000000a6",
    cancelledId: "019b8000-0000-7000-8000-0000000000a7",
  },
} as const;

type TestEnv = {
  DB: any;
  ARTIFACTS: any;
  PUBLICATION_DISPATCH_ENABLED: string;
  KIRISAME: unknown;
  RUN_QUEUE?: unknown;
  WORKER_API_TOKEN?: string;
  CLIENT_API_TOKEN?: string;
  KIRISAME_API_KEY?: string;
};
type WorkerHarness = ReturnType<typeof createTestHarness>;
type PublicationIdentity = {
  publication_id: string;
  run_id: string;
  request_fingerprint: string;
  artifact_digest: string;
  worker_id: string;
  claim_callback_id: string;
  validation_event_id: string;
  state: string;
};
type FakeRecords = {
  requestCount: number;
  acceptedCount: number;
  publicationIds: string[];
  requests: Array<{ publicationId: string; requestJson: string }>;
};

test("[PUBLICATION-INTENT-08] recovers pending Testacoda work after a Worker reload without changing identity", async () => {
  const harness = createHarness(false);
  const originalFetch = globalThis.fetch;
  let githubOutboundRequests = 0;
  let inferenceOutboundRequests = 0;
  globalThis.fetch = async (input, init) => {
    const inputUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(inputUrl);
    if (url.hostname === "github.com" || url.hostname.endsWith(".github.com")
      || url.hostname.endsWith(".githubusercontent.com")) {
      githubOutboundRequests += 1;
      return new Response("External GitHub access is blocked in this test.", { status: 451 });
    }
    if (url.hostname === "openrouter.ai" || url.hostname.endsWith(".openrouter.ai")) {
      inferenceOutboundRequests += 1;
      return new Response("Inference access is blocked in this test.", { status: 451 });
    }
    return originalFetch(input, init);
  };

  let cleanupEnv: TestEnv | undefined;
  try {
    await harness.listen();
    let worker = harness.getWorker<TestEnv>("soyuz-publication-intent-08");
    await worker.applyD1Migrations("DB");
    let env = await worker.getEnv();
    cleanupEnv = env;
    assertIsolated(env, false);

    const fake = harness.getWorker(MOCK_NAME);
    await resetFakeRecords(fake);
    const recover = await createAuthorizedIntent(harness, worker, env, CASES.recover);
    await completeRun(harness, CASES.recover);
    const expired = await createAuthorizedIntent(harness, worker, env, CASES.expired);
    await env.DB.prepare("UPDATE publication_intents SET expires_at = ? WHERE publication_id = ?")
      .bind("2000-01-01T00:00:00.000Z", expired.publication_id).run();
    await completeRun(harness, CASES.expired);
    const cancelled = await createAuthorizedIntent(harness, worker, env, CASES.cancelled);
    const cancellation = await postClient(harness, `/v1/runs/${CASES.cancelled.runId}/cancel`);
    assert.equal(cancellation.response.status, 202, JSON.stringify(cancellation.body));
    const cancelledResult = await postWorker(harness, `/v1/worker/runs/${CASES.cancelled.runId}/cancelled`, {
      contractVersion: "1",
      callbackId: CASES.cancelled.cancelledId,
      claimCallbackId: CASES.cancelled.claimId,
      workerId: WORKER_ID,
      summary: "Synthetic Testacoda work cancelled before dispatch.",
    });
    assert.equal(cancelledResult.response.status, 200, JSON.stringify(cancelledResult.body));

    const pendingBeforeRestart = await readPublication(env, CASES.recover.runId);
    assert.ok(pendingBeforeRestart, "completion must materialize the authorized intent before the restart");
    assert.deepEqual(pendingBeforeRestart, {
      publication_id: recover.publication_id,
      run_id: recover.run_id,
      request_fingerprint: recover.request_fingerprint,
      state: "pending",
      attempt_count: 0,
    });
    assert.equal(await publicationEventCount(env, recover.publication_id, "publication.attempt_reserved"), 0);
    assert.equal((await readFakeRecords(fake)).requestCount, 0, "dispatch is off before the Worker reload");
    assert.equal(await runEventCount(env, CASES.recover.runId, "run.completed"), 1);
    const recoverIdentityBeforeRestart = await readIntent(env, CASES.recover.runId);
    assert.deepEqual(recoverIdentityBeforeRestart, { ...recover, state: "consumed" });

    await harness.update(createHarnessOptions(true));
    worker = harness.getWorker<TestEnv>("soyuz-publication-intent-08");
    env = await worker.getEnv();
    cleanupEnv = env;
    assertIsolated(env, true);

    const pendingAfterRestart = await readPublication(env, CASES.recover.runId);
    assert.ok(pendingAfterRestart, "D1 state must survive the Worker reload");
    assert.deepEqual(pendingAfterRestart, pendingBeforeRestart);
    const intentAfterRestart = await readIntent(env, CASES.recover.runId);
    assert.deepEqual(intentAfterRestart, recoverIdentityBeforeRestart,
      "the run, claim, validation evidence, and publication identity must be unchanged");
    const manifestAfterRestart = await env.ARTIFACTS.get(manifestObjectKey(CASES.recover.runId, CASES.recover.artifactId));
    assert.ok(manifestAfterRestart, "the checked-in synthetic manifest must survive in the disposable local R2 bucket");
    const expectedManifest = makeTestacodaPublicationFixture(CASES.recover.runId, CASES.recover.artifactId);
    assert.deepEqual(
      Buffer.from(await manifestAfterRestart.arrayBuffer()),
      expectedManifest.manifestBytes,
      "the original synthetic manifest bytes must survive the Worker reload unchanged",
    );

    const fakeAfterRestart = harness.getWorker(MOCK_NAME);
    await resetFakeRecords(fakeAfterRestart);
    assert.equal((await readFakeRecords(fakeAfterRestart)).requestCount, 0,
      "the reloaded harness phase starts with an empty recording fake");
    await worker.scheduled({ cron: "*/1 * * * *", scheduledTime: new Date() });

    const afterRecovery = await readFakeRecords(fakeAfterRestart);
    assert.equal(afterRecovery.requestCount, 1, JSON.stringify({
      message: "the restarted Worker must dispatch the pending identity once",
      afterRecovery,
      publication: await readPublication(env, CASES.recover.runId),
      lastError: await env.DB.prepare("SELECT last_error_code FROM publications WHERE run_id = ?")
        .bind(CASES.recover.runId).first(),
      dispatchEnabled: env.PUBLICATION_DISPATCH_ENABLED,
      logs: harness.getLogs().slice(-5),
    }));
    assert.equal(afterRecovery.acceptedCount, 1, "the recording fake must accept one completion");
    assert.deepEqual(afterRecovery.publicationIds, [recover.publication_id]);
    const requestJson = afterRecovery.requests[0]!.requestJson;
    const request = JSON.parse(requestJson) as Record<string, any>;
    assert.equal(request.publicationId, recover.publication_id);
    assert.equal(request.runId, recover.run_id);
    assert.equal(request.artifactDigest, recover.artifact_digest);
    assert.equal(sha256(stableStringify(request)), recover.request_fingerprint);
    assert.deepEqual(request.artifact.files.map((file: { path: string }) => file.path), ["README.md"]);
    assert.equal(request.artifact.baseSha, TESTACODA.baseSha);
    const requestFile = request.artifact.files[0] as {
      operation: string;
      path: string;
      baseBlobSha: string;
      content: { byteLength: number; sha256: string; data: string };
    };
    const expectedReadme = Buffer.from(TESTACODA_README_BASE.replace(TESTACODA.oldLine, TESTACODA.approvedLine), "utf8");
    assert.equal(requestFile.operation, "modify");
    assert.equal(requestFile.path, "README.md");
    assert.equal(requestFile.baseBlobSha, TESTACODA.readmeBlobSha);
    assert.equal(requestFile.content.byteLength, expectedReadme.byteLength);
    assert.equal(requestFile.content.sha256, sha256(expectedReadme));
    assert.equal(requestFile.content.data, expectedReadme.toString("base64"));

    const published = await readPublication(env, CASES.recover.runId);
    assert.deepEqual(published, {
      publication_id: recover.publication_id,
      run_id: recover.run_id,
      request_fingerprint: recover.request_fingerprint,
      state: "published",
      attempt_count: 1,
    });
    assert.equal(await publicationEventCount(env, recover.publication_id, "publication.published"), 1);
    assert.equal(await runEventCount(env, CASES.recover.runId, "run.completed"), 1);
    assert.deepEqual(await readRunStatuses(env, [CASES.recover.runId, CASES.expired.runId, CASES.cancelled.runId]), [
      { id: CASES.recover.runId, status: "completed" },
      { id: CASES.expired.runId, status: "completed" },
      { id: CASES.cancelled.runId, status: "cancelled" },
    ]);
    assert.equal(await readPublication(env, CASES.expired.runId), null, "expired authorization must not create a dispatchable publication");
    assert.equal(await readPublication(env, CASES.cancelled.runId), null, "cancelled work must not create a dispatchable publication");
    assert.equal((await readIntent(env, CASES.expired.runId))?.state, "authorized", "expired work remains distinguishable without dispatch");
    assert.equal((await readIntent(env, CASES.cancelled.runId))?.state, "abandoned");

    await worker.scheduled({ cron: "*/1 * * * *", scheduledTime: new Date() });
    const afterSecondSweep = await readFakeRecords(fakeAfterRestart);
    assert.equal(afterSecondSweep.requestCount, 1, "a second scheduler sweep must not redispatch completion");
    assert.equal(await publicationEventCount(env, recover.publication_id, "publication.published"), 1);
    assert.equal(await runEventCount(env, CASES.recover.runId, "run.completed"), 1);
    assert.equal(githubOutboundRequests, 0);
    assert.equal(inferenceOutboundRequests, 0);
  } finally {
    try {
      if (cleanupEnv) await cleanupRuns(cleanupEnv);
    } finally {
      await harness.close();
      globalThis.fetch = originalFetch;
    }
  }
});

function createHarness(dispatchEnabled: boolean): WorkerHarness {
  return createTestHarness(createHarnessOptions(dispatchEnabled));
}

function createHarnessOptions(dispatchEnabled: boolean) {
  return {
    root: REPO_ROOT,
    workers: [
      {
        configPath: WORKER_CONFIG,
        vars: { PUBLICATION_DISPATCH_ENABLED: dispatchEnabled ? "true" : "false" },
        secrets: {
          WORKER_API_TOKEN: WORKER_TOKEN,
          CLIENT_API_TOKEN: CLIENT_TOKEN,
          KIRISAME_API_KEY,
        },
      },
      { configPath: MOCK_CONFIG },
    ],
  };
}

function assertIsolated(env: TestEnv, dispatchEnabled: boolean): void {
  assert.equal(env.PUBLICATION_DISPATCH_ENABLED, dispatchEnabled ? "true" : "false");
  assert.equal(env.RUN_QUEUE, undefined, "the recovery test has no execution Queue binding");
  assert.ok(env.DB, "the test uses its disposable local D1 database");
  assert.ok(env.ARTIFACTS, "the test uses its disposable local R2 bucket");
  assert.ok(env.KIRISAME, "the only publisher binding is the local recording fake");
  assert.equal(env.WORKER_API_TOKEN, WORKER_TOKEN);
  assert.equal(env.CLIENT_API_TOKEN, CLIENT_TOKEN);
  assert.equal(env.KIRISAME_API_KEY, KIRISAME_API_KEY);
  assert.ok(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8")
    .includes('"PUBLICATION_DISPATCH_ENABLED": "false"'),
    "production dispatch remains off");
}

async function createAuthorizedIntent(
  harness: WorkerHarness,
  worker: WorkerHandle<TestEnv>,
  env: TestEnv,
  input: (typeof CASES)[keyof typeof CASES],
): Promise<PublicationIdentity> {
  const requestJson = JSON.stringify({
    repoUrl: REPOSITORY_URL,
    ref: "main",
    taskPrompt: TESTACODA.body,
    taskMode: "patch",
    publishMode: "pr",
  });
  const now = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO runs (
    id, contract_version, repo_url, git_ref, status, stage, task_mode, publish_mode,
    request_json, request_hash, created_at, queued_at, updated_at, correlation_id, request_id
  ) VALUES (?, '1', ?, 'main', 'queued', 'queued', 'patch', 'pr', ?, ?, ?, ?, ?, ?, ?)`)
    .bind(input.runId, REPOSITORY_URL, requestJson, sha256(requestJson), now, now, now, crypto.randomUUID(), crypto.randomUUID())
    .run();

  const claim = await postWorker(harness, `/v1/worker/runs/${input.runId}/claim`, {
    contractVersion: "1", callbackId: input.claimId, workerId: WORKER_ID,
  });
  assert.equal(claim.response.status, 200, JSON.stringify(claim.body));
  const started = await postWorker(harness, `/v1/worker/runs/${input.runId}/started`, {
    contractVersion: "1", callbackId: input.startId, claimCallbackId: input.claimId, workerId: WORKER_ID,
  });
  assert.equal(started.response.status, 200, JSON.stringify(started.body));

  const fixture = makeTestacodaPublicationFixture(input.runId, input.artifactId);
  const uploaded = await worker.fetch(`/v1/worker/runs/${input.runId}/publication-manifests/${input.artifactId}`, {
    method: "PUT",
    headers: workerHeaders(input, {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(fixture.manifestBytes.byteLength),
    }),
    body: fixture.manifestBytes,
  });
  assert.equal(uploaded.status, 201, await uploaded.clone().text());

  const evidence = await postWorker(harness, `/v1/worker/runs/${input.runId}/events`, {
    contractVersion: "1",
    eventId: input.validationId,
    workerId: WORKER_ID,
    claimCallbackId: input.claimId,
    type: "validation.completed",
    payload: {
      publicationEvidence: {
        evidenceVersion: "1",
        outcome: "passed",
        artifactId: input.artifactId,
        artifactDigest: fixture.digest,
        runId: input.runId,
        repository: { owner: "cyanautomation", name: "testacoda" },
        baseRef: "main",
        baseSha: TESTACODA.baseSha,
      },
    },
  });
  assert.equal(evidence.response.status, 202, JSON.stringify(evidence.body));

  const authorized = await postWorker(harness, `/v1/worker/runs/${input.runId}/publication-intents`, {
    contractVersion: "1",
    artifactId: input.artifactId,
    artifactDigest: fixture.digest,
    mode: "pr",
    title: TESTACODA.title,
    body: TESTACODA.body,
  }, workerHeaders(input));
  assert.equal(authorized.response.status, 201, JSON.stringify(authorized.body));
  const intent = await readIntent(env, input.runId);
  assert.ok(intent);
  assert.equal(intent.publication_id, authorized.body.data.publicationId);
  assert.equal(intent.state, "authorized");
  return intent;
}

async function completeRun(harness: WorkerHarness, input: (typeof CASES)["recover"] | (typeof CASES)["expired"]): Promise<void> {
  const result = await postWorker(harness, `/v1/worker/runs/${input.runId}/completed`, {
    contractVersion: "1",
    callbackId: input.completionId,
    claimCallbackId: input.claimId,
    workerId: WORKER_ID,
    exitCode: 0,
  });
  assert.equal(result.response.status, 200, JSON.stringify(result.body));
  assert.equal(result.body.data.status, "completed");
}

function makeTestacodaPublicationFixture(runId: string, artifactId: string) {
  const baseBytes = Buffer.from(TESTACODA_README_BASE, "utf8");
  const calculatedBlobSha = createHash("sha1")
    .update(Buffer.concat([Buffer.from(`blob ${baseBytes.byteLength}\0`), baseBytes]))
    .digest("hex");
  assert.equal(calculatedBlobSha, TESTACODA.readmeBlobSha);
  assert.equal(TESTACODA_README_BASE.split(TESTACODA.oldLine).length, 2);

  const content = Buffer.from(TESTACODA_README_BASE.replace(TESTACODA.oldLine, TESTACODA.approvedLine), "utf8");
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
        sha256: sha256(content),
        data: content.toString("base64"),
      },
    }],
  };
  const manifestJson = stableStringify(manifest);
  const manifestBytes = Buffer.from(manifestJson, "utf8");
  return { manifestBytes, digest: `sha256:${sha256(manifestJson)}` };
}

async function postWorker(harness: WorkerHarness, path: string, body: unknown, extraHeaders: Record<string, string> = {}) {
  const response = await harness.fetch(path, {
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

async function postClient(harness: WorkerHarness, path: string) {
  const response = await harness.fetch(path, { method: "POST", headers: { authorization: `Bearer ${CLIENT_TOKEN}` } });
  return { response, body: await response.json() as any };
}

function workerHeaders(input: { claimId: string }, extra: Record<string, string> = {}): Record<string, string> {
  return {
    authorization: `Bearer ${WORKER_TOKEN}`,
    "x-soyuz-worker-id": WORKER_ID,
    "x-soyuz-claim-callback-id": input.claimId,
    ...extra,
  };
}

async function readIntent(env: TestEnv, runId: string): Promise<PublicationIdentity | null> {
  return await env.DB.prepare(`SELECT publication_id, run_id, request_fingerprint, artifact_digest,
    worker_id, claim_callback_id, validation_event_id, state FROM publication_intents WHERE run_id = ?`)
    .bind(runId).first() as PublicationIdentity | null;
}

async function readPublication(env: TestEnv, runId: string) {
  return await env.DB.prepare(`SELECT publication_id, run_id, request_fingerprint, state, attempt_count
    FROM publications WHERE run_id = ?`).bind(runId).first() as {
      publication_id: string;
      run_id: string;
      request_fingerprint: string;
      state: string;
      attempt_count: number;
    } | null;
}

async function readFakeRecords(fake: WorkerHandle<any>): Promise<FakeRecords> {
  const response = await fake.fetch("https://kirisame.mock/__test/records");
  assert.equal(response.status, 200);
  return await response.json() as FakeRecords;
}

async function resetFakeRecords(fake: WorkerHandle<any>): Promise<void> {
  const response = await fake.fetch("https://kirisame.mock/__test/reset", { method: "POST" });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { reset: true });
}

async function publicationEventCount(env: TestEnv, publicationId: string, eventType: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM publication_events WHERE publication_id = ? AND event_type = ?")
    .bind(publicationId, eventType).first() as { count: number } | null;
  return Number(row?.count ?? 0);
}

async function runEventCount(env: TestEnv, runId: string, eventType: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM run_events WHERE run_id = ? AND type = ?")
    .bind(runId, eventType).first() as { count: number } | null;
  return Number(row?.count ?? 0);
}

async function readRunStatuses(env: TestEnv, runIds: string[]) {
  return await env.DB.prepare(`SELECT id, status FROM runs WHERE id IN (${runIds.map(() => "?").join(",")}) ORDER BY id`)
    .bind(...runIds).all().then((result: { results?: Array<{ id: string; status: string }> }) => result.results ?? []);
}

function manifestObjectKey(runId: string, artifactId: string): string {
  return `publication-manifests/${runId}/${artifactId}`;
}

async function cleanupRuns(env: TestEnv): Promise<void> {
  for (const input of Object.values(CASES)) {
    await env.ARTIFACTS.delete(manifestObjectKey(input.runId, input.artifactId));
    await env.DB.prepare("DELETE FROM publication_events WHERE run_id = ?").bind(input.runId).run();
    await env.DB.prepare("DELETE FROM publications WHERE run_id = ?").bind(input.runId).run();
    await env.DB.prepare("DELETE FROM publication_intents WHERE run_id = ?").bind(input.runId).run();
    await env.DB.prepare("DELETE FROM publication_manifest_artifacts WHERE run_id = ?").bind(input.runId).run();
    await env.DB.prepare("DELETE FROM run_events WHERE run_id = ?").bind(input.runId).run();
    await env.DB.prepare("DELETE FROM runs WHERE id = ?").bind(input.runId).run();
  }
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}
