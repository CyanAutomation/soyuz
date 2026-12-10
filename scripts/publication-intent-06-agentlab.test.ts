import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createTestHarness, type WorkerHandle } from "wrangler";

const EXPORT_DIR = process.env.SOYUZ_AGENTLAB_EXPORT_DIR;
const WORKER_TOKEN = "publication-intent-06-agentlab-worker-test-token-000000";
const CLIENT_TOKEN = "publication-intent-06-agentlab-client-test-token-000000";
const STALE_CLAIM_ID = "01a25c63-65f3-7322-b43f-eacec1ed4010";
const CANCELLED_CALLBACK_ID = "01a25c63-65f3-7322-b43f-eacec1ed4011";
const RECLAIMED_START_ID = "01a25c63-65f3-7322-b43f-eacec1ed4012";
const TITLE = "Agentlab producer handoff integration test";
const BODY = "Test-only publication intent; dispatch remains disabled.";
const EXPECTED_FILES = ["change.diff", "index.json", "manifest.json", "validation-evidence.json"];
let githubOutboundRequests = 0;
let githubOutboundWrites = 0;
let inferenceOutboundRequests = 0;

type WorkerEnv = {
  DB: any;
  ARTIFACTS: any;
  PUBLICATION_DISPATCH_ENABLED: string;
  KIRISAME?: unknown;
  RUN_QUEUE?: unknown;
  SENKU?: unknown;
  WORKER_API_TOKEN?: string;
  CLIENT_API_TOKEN?: string;
  GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  GITHUB_TOKEN?: string;
  OPENROUTER_API_KEY?: string;
};

type WorkerHarness = ReturnType<typeof createTestHarness>;
type ProducerBundle = ReturnType<typeof readProducerBundle>;
type IntentSnapshot = {
  publication_id: string;
  run_id: string;
  request_fingerprint: string;
  artifact_digest: string;
  worker_id: string;
  claim_callback_id: string;
  validation_event_id: string;
  state: string;
  created_at: string;
  updated_at: string;
};

test("[PUBLICATION-INTENT-06A] resets outbound counters between integration cases", () => {
  githubOutboundRequests = 1;
  githubOutboundWrites = 2;
  inferenceOutboundRequests = 3;
  resetOutboundRequestCounters();
  assert.equal(githubOutboundRequests, 0);
  assert.equal(githubOutboundWrites, 0);
  assert.equal(inferenceOutboundRequests, 0);
});

if (!EXPORT_DIR) {
  test("[PUBLICATION-INTENT-06A] consumes the private Agentlab producer export through the real Soyuz Worker", {
    skip: "Set SOYUZ_AGENTLAB_EXPORT_DIR to the private four-file export.",
  }, () => {});
} else {
  test("[PUBLICATION-INTENT-06A] consumes the private Agentlab producer export through the real Soyuz Worker", async (t) => {
    const producer = readProducerBundle(EXPORT_DIR);
    const harness = createTestHarness({
      root: process.cwd(),
      workers: [
        {
          configPath: "tests/fixtures/publication-intent-06.wrangler.jsonc",
          secrets: { WORKER_API_TOKEN: WORKER_TOKEN, CLIENT_API_TOKEN: CLIENT_TOKEN },
          bindingOverrides: { SENKU: "publication-intent-06-senku-mock" },
        },
        { configPath: "tests/fixtures/publication-intent-06-senku.wrangler.jsonc" },
      ],
    });

    const originalFetch = globalThis.fetch;
    resetOutboundRequestCounters();
    globalThis.fetch = async (input, init) => {
      const inputUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(inputUrl);
      const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
      if (url.hostname === "github.com" || url.hostname.endsWith(".github.com") || url.hostname.endsWith(".githubusercontent.com")) {
        githubOutboundRequests += 1;
        if (method !== "GET" && method !== "HEAD") githubOutboundWrites += 1;
        return new Response("External GitHub access is blocked in this test.", { status: 451 });
      }
      if (url.hostname === "openrouter.ai" || url.hostname.endsWith(".openrouter.ai")) {
        inferenceOutboundRequests += 1;
        return new Response("Provider access is blocked in this test.", { status: 451 });
      }
      return originalFetch(input, init);
    };

    const startupDiagnostics = setTimeout(() => harness.debug(), 30_000);
    startupDiagnostics.unref();
    let cleanupEnv: WorkerEnv | undefined;
    try {
      await harness.listen();
      clearTimeout(startupDiagnostics);
      const worker = harness.getWorker<WorkerEnv>("soyuz-publication-intent-06");
      await worker.applyD1Migrations("DB");
      const env = await worker.getEnv();
      cleanupEnv = env;
      assertIsolated(env);

      await t.test("persists one claim-bound intent and recovers an unobserved acknowledgement", async () => {
        resetOutboundRequestCounters();
        await clearRun(env, producer);
        await seedRunAndClaim(harness, worker, env, producer);
        await uploadManifest(harness, producer);
        await recordEvidence(harness, producer, producer.evidence);

        const intentBody = makeIntentBody(producer);
        const intentUrl = `/v1/worker/runs/${producer.manifest.runId}/publication-intents`;
        const lostAcknowledgement = await harness.fetch(intentUrl, {
          method: "POST",
          headers: {
            authorization: `Bearer ${WORKER_TOKEN}`,
            "content-type": "application/json",
            ...workerFenceHeaders(producer),
          },
          body: JSON.stringify(intentBody),
        });
        await lostAcknowledgement.body?.cancel();

        const afterPersistence = await readIntentSnapshot(env, producer.manifest.runId);
        assert.ok(afterPersistence, "the Worker must persist the intent before the simulated response loss");
        assert.match(afterPersistence.request_fingerprint, /^[a-f0-9]{64}$/);
        assert.equal(await countIntents(env, producer.manifest.runId), 1);
        assert.equal(afterPersistence.run_id, producer.manifest.runId);
        assert.equal(afterPersistence.artifact_digest, producer.artifactDigest);
        assert.equal(afterPersistence.worker_id, producer.index.workerId);
        assert.equal(afterPersistence.claim_callback_id, producer.index.claimCallbackId);
        assert.equal(afterPersistence.validation_event_id, producer.index.validationEventId);
        assert.equal(afterPersistence.state, "authorized");

        const persistedManifest = await env.ARTIFACTS.get(`publication-manifests/${producer.manifest.runId}/${producer.manifest.artifactId}`);
        assert.ok(persistedManifest, "the real Worker must retain the uploaded producer bytes in local R2");
        assert.deepEqual(Buffer.from(await persistedManifest.arrayBuffer()), producer.manifestBytes);
        const storedEvidence = await env.DB.prepare("SELECT payload_json FROM run_events WHERE run_id = ? AND event_id = ?")
          .bind(producer.manifest.runId, producer.index.validationEventId)
          .first() as { payload_json: string } | null;
        assert.ok(storedEvidence);
        const storedPayload = JSON.parse(storedEvidence.payload_json) as Record<string, unknown>;
        assert.equal(storedPayload.claimCallbackId, producer.index.claimCallbackId);
        assert.deepEqual(storedPayload.publicationEvidence, producer.evidence.publicationEvidence);

        const retry = await postWorker(harness, intentUrl, intentBody, workerFenceHeaders(producer));
        assert.equal(retry.response.status, 200, JSON.stringify(retry.body));
        assert.equal(retry.body.data.publicationId, afterPersistence.publication_id);
        assert.equal(retry.body.data.runId, producer.manifest.runId);
        assert.equal(await countIntents(env, producer.manifest.runId), 1);
        assert.deepEqual(await readIntentSnapshot(env, producer.manifest.runId), afterPersistence);
        const requestedEvents = await env.DB.prepare(`SELECT COUNT(*) AS count FROM publication_events
          WHERE run_id = ? AND event_type = 'publication.requested'`).bind(producer.manifest.runId)
          .first() as { count: number } | null;
        assert.equal(Number(requestedEvents?.count ?? 0), 1);

        await assertNoPublisherOrGitHubWrites(harness, env, producer.manifest.runId);
      });

      await t.test("rejects evidence from a superseded active claim with no eligible intent", async () => {
        resetOutboundRequestCounters();
        await clearRun(env, producer);
        await seedRunAndClaim(harness, worker, env, producer);
        await uploadManifest(harness, producer);
        await recordEvidence(harness, producer, producer.evidence);

        // Requeue only this local fixture, then let the real Worker establish a newer claim.
        await env.DB.prepare(`UPDATE runs SET status = 'queued', stage = 'queued', worker_id = NULL, claim_expires_at = NULL
          WHERE id = ?`).bind(producer.manifest.runId).run();
        const reclaimed = await postWorker(harness, `/v1/worker/runs/${producer.manifest.runId}/claim`, {
          contractVersion: "1",
          callbackId: STALE_CLAIM_ID,
          workerId: producer.index.workerId,
        });
        assert.equal(reclaimed.response.status, 200, JSON.stringify(reclaimed.body));
        const restarted = await postWorker(harness, `/v1/worker/runs/${producer.manifest.runId}/started`, {
          contractVersion: "1",
          callbackId: RECLAIMED_START_ID,
          claimCallbackId: STALE_CLAIM_ID,
          workerId: producer.index.workerId,
        });
        assert.equal(restarted.response.status, 200, JSON.stringify(restarted.body));
        const currentClaim = await getWorkerState(harness, producer.manifest.runId);
        assert.equal(currentClaim.body.data.claimCallbackId, STALE_CLAIM_ID);

        const staleAttempt = await postWorker(
          harness,
          `/v1/worker/runs/${producer.manifest.runId}/publication-intents`,
          makeIntentBody(producer),
          workerFenceHeaders(producer),
        );
        assert.equal(staleAttempt.response.status, 409);
        assert.equal(staleAttempt.body.error.code, "STALE_CLAIM");
        await assertNoEligibleIntents(env, producer.manifest.runId);
        await assertNoPublisherOrGitHubWrites(harness, env, producer.manifest.runId);
      });

      await t.test("rejects altered validation evidence with no eligible intent", async () => {
        resetOutboundRequestCounters();
        await clearRun(env, producer);
        await seedRunAndClaim(harness, worker, env, producer);
        await uploadManifest(harness, producer);

        const alteredEvidence = structuredClone(producer.evidence) as typeof producer.evidence;
        alteredEvidence.publicationEvidence.artifactDigest = `sha256:${"0".repeat(64)}`;
        await recordEvidence(harness, producer, alteredEvidence);
        const rejected = await postWorker(
          harness,
          `/v1/worker/runs/${producer.manifest.runId}/publication-intents`,
          makeIntentBody(producer),
          workerFenceHeaders(producer),
        );
        assert.equal(rejected.response.status, 409);
        assert.equal(rejected.body.error.code, "VALIDATION_EVIDENCE_REQUIRED");
        await assertNoEligibleIntents(env, producer.manifest.runId);
        await assertNoPublisherOrGitHubWrites(harness, env, producer.manifest.runId);
      });

      await t.test("confirms pre-authorization cancellation with no eligible intent", async () => {
        resetOutboundRequestCounters();
        await clearRun(env, producer);
        await seedRunAndClaim(harness, worker, env, producer);
        await uploadManifest(harness, producer);
        await recordEvidence(harness, producer, producer.evidence);

        const cancellationRequest = await postClient(harness, `/v1/runs/${producer.manifest.runId}/cancel`);
        assert.equal(cancellationRequest.response.status, 202, JSON.stringify(cancellationRequest.body));
        assert.equal(cancellationRequest.body.data.status, "cancel_requested");
        const cancellationConfirmation = await postWorker(harness, `/v1/worker/runs/${producer.manifest.runId}/cancelled`, {
          contractVersion: "1",
          callbackId: CANCELLED_CALLBACK_ID,
          claimCallbackId: producer.index.claimCallbackId,
          workerId: producer.index.workerId,
          summary: "Cancelled before publication authorization.",
        });
        assert.equal(cancellationConfirmation.response.status, 200, JSON.stringify(cancellationConfirmation.body));
        assert.equal(cancellationConfirmation.body.data.status, "cancelled");

        const rejected = await postWorker(
          harness,
          `/v1/worker/runs/${producer.manifest.runId}/publication-intents`,
          makeIntentBody(producer),
          workerFenceHeaders(producer),
        );
        assert.equal(rejected.response.status, 409);
        assert.equal(rejected.body.error.code, "RUN_NOT_ACTIVE");
        await assertNoEligibleIntents(env, producer.manifest.runId);
        await assertNoPublisherOrGitHubWrites(harness, env, producer.manifest.runId);
      });
    } finally {
      clearTimeout(startupDiagnostics);
      try {
        if (cleanupEnv) await clearRun(cleanupEnv, producer);
      } finally {
        try {
          await harness.close();
        } finally {
          globalThis.fetch = originalFetch;
        }
      }
    }
  });
}

function readProducerBundle(directory: string) {
  const entries = readdirSync(directory, { withFileTypes: true });
  assert.deepEqual(entries.map((entry) => entry.name).sort(), [...EXPECTED_FILES].sort(), "the imported bundle must contain exactly the four verified files");
  for (const entry of entries) {
    assert.ok(entry.isFile() && lstatSync(join(directory, entry.name)).isFile(), "the private export must contain regular files only");
  }

  const files = Object.fromEntries(EXPECTED_FILES.map((name) => [name, readFileSync(join(directory, name))])) as Record<string, Buffer>;
  const index = JSON.parse(files["index.json"]!.toString("utf8")) as any;
  const manifestBytes = files["manifest.json"]!;
  const manifest = JSON.parse(manifestBytes.toString("utf8")) as any;
  const evidenceBytes = files["validation-evidence.json"]!;
  const evidence = JSON.parse(evidenceBytes.toString("utf8")) as { publicationEvidence: Record<string, any> };
  const diffBytes = files["change.diff"]!;

  assert.deepEqual(Object.keys(index.files).sort(), ["change.diff", "manifest.json", "validation-evidence.json"].sort());
  assert.equal(index.files["change.diff"], sha256(diffBytes));
  assert.equal(index.files["manifest.json"], sha256(manifestBytes));
  assert.equal(index.files["validation-evidence.json"], sha256(evidenceBytes));
  assert.equal(index.artifactDigest, sha256(manifestBytes));
  assert.equal(index.producerRevision, "38ad8d87b459f355ccb3572fe306b3a4df776391");
  assert.equal(index.producerArch, "aarch64");
  assert.equal(index.baseSha, "4b744aa54afb1d5acfc9436b8b9865febcb48127");
  assert.equal(index.readmeBlob, "98b66347ab5b709095e62e5d827e3ae9b901f7ac");
  assert.equal(index.repository, "https://github.com/CyanAutomation/testacoda");
  assert.equal(manifest.runId, index.runId);
  assert.equal(manifest.artifactId, index.artifactId);
  assert.equal(manifest.baseRef, "main");
  assert.equal(manifest.baseSha, "4b744aa54afb1d5acfc9436b8b9865febcb48127");
  assert.equal(manifest.files.length, 1);
  assert.equal(manifest.files[0].path, "README.md");
  assert.equal(manifest.files[0].baseBlobSha, "98b66347ab5b709095e62e5d827e3ae9b901f7ac");
  assert.equal(evidence.publicationEvidence.artifactDigest, index.artifactDigest);
  assert.equal(evidence.publicationEvidence.artifactId, manifest.artifactId);
  assert.equal(evidence.publicationEvidence.runId, manifest.runId);
  assert.equal(evidence.publicationEvidence.baseRef, manifest.baseRef);
  assert.equal(evidence.publicationEvidence.baseSha, manifest.baseSha);
  assert.ok(diffBytes.toString("utf8").startsWith("diff --git a/README.md b/README.md\n"));

  return { index, manifest, manifestBytes, evidence, evidenceBytes, diffBytes, artifactDigest: index.artifactDigest as string };
}

function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function resetOutboundRequestCounters(): void {
  githubOutboundRequests = 0;
  githubOutboundWrites = 0;
  inferenceOutboundRequests = 0;
}

function assertIsolated(env: WorkerEnv): void {
  assert.equal(env.PUBLICATION_DISPATCH_ENABLED, "false");
  assert.equal(env.KIRISAME, undefined, "the local Worker has no publisher binding");
  assert.equal(env.RUN_QUEUE, undefined, "the local Worker has no execution Queue binding");
  assert.equal(env.WORKER_API_TOKEN, WORKER_TOKEN, "only a synthetic worker token is configured");
  assert.equal(env.CLIENT_API_TOKEN, CLIENT_TOKEN, "only a synthetic client token is configured");
  assert.equal(env.GITHUB_OAUTH_CLIENT_ID, undefined);
  assert.equal(env.GITHUB_OAUTH_CLIENT_SECRET, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.OPENROUTER_API_KEY, undefined);
  assert.ok(env.DB, "the Worker uses its local D1 binding");
  assert.ok(env.ARTIFACTS, "the Worker uses its local R2 binding");
  assert.ok(env.SENKU, "the only service binding is the test mock");
}

async function clearRun(env: WorkerEnv, producer: ProducerBundle): Promise<void> {
  const runId = producer.manifest.runId as string;
  const artifactId = producer.manifest.artifactId as string;
  await env.ARTIFACTS.delete(`publication-manifests/${runId}/${artifactId}`);
  await env.DB.prepare("DELETE FROM publication_events WHERE run_id = ?").bind(runId).run();
  await env.DB.prepare("DELETE FROM publications WHERE run_id = ?").bind(runId).run();
  await env.DB.prepare("DELETE FROM publication_intents WHERE run_id = ?").bind(runId).run();
  await env.DB.prepare("DELETE FROM publication_manifest_artifacts WHERE run_id = ?").bind(runId).run();
  await env.DB.prepare("DELETE FROM run_events WHERE run_id = ?").bind(runId).run();
  await env.DB.prepare("DELETE FROM runs WHERE id = ?").bind(runId).run();
}

async function seedRunAndClaim(harness: WorkerHarness, worker: WorkerHandle<WorkerEnv>, env: WorkerEnv, producer: ProducerBundle): Promise<void> {
  const runId = producer.manifest.runId as string;
  const repositoryUrl = "https://github.com/CyanAutomation/testacoda";
  const requestJson = JSON.stringify({
    repoUrl: repositoryUrl,
    ref: "main",
    taskPrompt: "Apply the verified Testacoda README handoff for this local Worker integration test.",
    taskMode: "patch",
    publishMode: "pr",
  });
  const now = new Date().toISOString();
  await env.DB.prepare(`INSERT INTO runs (
    id, contract_version, repo_url, git_ref, status, stage, task_mode, publish_mode,
    request_json, request_hash, created_at, queued_at, updated_at, correlation_id, request_id
  ) VALUES (?, '1', ?, 'main', 'queued', 'queued', 'patch', 'pr', ?, ?, ?, ?, ?, ?, ?)`)
    .bind(
      runId,
      repositoryUrl,
      requestJson,
      createHash("sha256").update(requestJson).digest("hex"),
      now,
      now,
      now,
      crypto.randomUUID(),
      crypto.randomUUID(),
    )
    .run();

  // The index supplies callback IDs as fixture inputs; the Worker still establishes and checks the live claim.
  const claim = await postWorker(harness, `/v1/worker/runs/${runId}/claim`, {
    contractVersion: "1",
    callbackId: producer.index.claimCallbackId,
    workerId: producer.index.workerId,
  });
  assert.equal(claim.response.status, 200, JSON.stringify(claim.body));
  assert.equal(claim.body.data.status, "claimed");
  const started = await postWorker(harness, `/v1/worker/runs/${runId}/started`, {
    contractVersion: "1",
    callbackId: producer.index.startCallbackId,
    claimCallbackId: producer.index.claimCallbackId,
    workerId: producer.index.workerId,
  });
  assert.equal(started.response.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.data.status, "running");
  const currentClaim = await getWorkerState(harness, runId);
  assert.equal(currentClaim.response.status, 200, JSON.stringify(currentClaim.body));
  assert.equal(currentClaim.body.data.claimCallbackId, producer.index.claimCallbackId);
  assert.equal(env.PUBLICATION_DISPATCH_ENABLED, "false");
  assert.equal(env.KIRISAME, undefined);
}

async function uploadManifest(harness: WorkerHarness, producer: ProducerBundle): Promise<void> {
  const response = await harness.fetch(`/v1/worker/runs/${producer.manifest.runId}/publication-manifests/${producer.manifest.artifactId}`, {
    method: "PUT",
    headers: {
      ...workerHeaders(producer),
      "content-type": "application/json; charset=utf-8",
      "content-length": String(producer.manifestBytes.byteLength),
    },
    body: producer.manifestBytes,
  });
  assert.equal(response.status, 201, await response.clone().text());
  const responseBody = await response.json() as { data: { artifactDigest: string; runId: string; artifactId: string } };
  assert.equal(responseBody.data.artifactDigest, producer.artifactDigest);
  assert.equal(responseBody.data.runId, producer.manifest.runId);
  assert.equal(responseBody.data.artifactId, producer.manifest.artifactId);
}

async function recordEvidence(harness: WorkerHarness, producer: ProducerBundle, evidence: ProducerBundle["evidence"]): Promise<void> {
  const result = await postWorker(harness, `/v1/worker/runs/${producer.manifest.runId}/events`, {
    contractVersion: "1",
    eventId: producer.index.validationEventId,
    workerId: producer.index.workerId,
    claimCallbackId: producer.index.claimCallbackId,
    type: "validation.completed",
    payload: evidence,
  });
  assert.equal(result.response.status, 202, JSON.stringify(result.body));
}

function makeIntentBody(producer: ProducerBundle): Record<string, string> {
  return {
    contractVersion: "1",
    artifactId: producer.manifest.artifactId,
    artifactDigest: producer.artifactDigest,
    mode: "pr",
    title: TITLE,
    body: BODY,
  };
}

function workerHeaders(producer: ProducerBundle): Record<string, string> {
  return {
    authorization: `Bearer ${WORKER_TOKEN}`,
    "x-soyuz-worker-id": producer.index.workerId,
    "x-soyuz-claim-callback-id": producer.index.claimCallbackId,
  };
}

function workerFenceHeaders(producer: ProducerBundle): Record<string, string> {
  return {
    "x-soyuz-worker-id": producer.index.workerId,
    "x-soyuz-claim-callback-id": producer.index.claimCallbackId,
  };
}

async function postWorker(harness: WorkerHarness, path: string, body: unknown, headers: Record<string, string> = {}) {
  const response = await harness.fetch(path, {
    method: "POST",
    headers: {
      authorization: `Bearer ${WORKER_TOKEN}`,
      "content-type": "application/json",
      ...headers,
    },
    body: JSON.stringify(body),
  });
  return { response, body: await response.json() as any };
}

async function getWorkerState(harness: WorkerHarness, runId: string) {
  const response = await harness.fetch(`/v1/worker/runs/${runId}`, {
    headers: { authorization: `Bearer ${WORKER_TOKEN}` },
  });
  return { response, body: await response.json() as any };
}

async function postClient(harness: WorkerHarness, path: string) {
  const response = await harness.fetch(path, {
    method: "POST",
    headers: { authorization: `Bearer ${CLIENT_TOKEN}` },
  });
  return { response, body: await response.json() as any };
}

async function readIntentSnapshot(env: WorkerEnv, runId: string): Promise<IntentSnapshot | null> {
  return await env.DB.prepare(`SELECT publication_id, run_id, request_fingerprint, artifact_digest, worker_id,
      claim_callback_id, validation_event_id, state, created_at, updated_at
    FROM publication_intents WHERE run_id = ?`).bind(runId).first() as IntentSnapshot | null;
}

async function countIntents(env: WorkerEnv, runId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM publication_intents WHERE run_id = ?")
    .bind(runId).first() as { count: number } | null;
  return Number(row?.count ?? 0);
}

async function assertNoEligibleIntents(env: WorkerEnv, runId: string): Promise<void> {
  const count = await env.DB.prepare(`SELECT COUNT(*) AS count FROM publication_intents
    WHERE run_id = ? AND state IN ('authorized', 'consumed')`).bind(runId).first() as { count: number } | null;
  assert.equal(Number(count?.count ?? 0), 0);
  assert.equal(await countIntents(env, runId), 0, "negative cases must leave no intent row");
}

async function assertNoPublisherOrGitHubWrites(harness: WorkerHarness, env: WorkerEnv, runId: string): Promise<void> {
  assert.equal(env.PUBLICATION_DISPATCH_ENABLED, "false");
  assert.equal(env.KIRISAME, undefined);
  assert.equal(env.RUN_QUEUE, undefined);
  const publications = await env.DB.prepare("SELECT COUNT(*) AS count FROM publications WHERE run_id = ?")
    .bind(runId).first() as { count: number } | null;
  assert.equal(Number(publications?.count ?? 0), 0);
  const attempts = await env.DB.prepare(`SELECT COUNT(*) AS count FROM publication_events
    WHERE run_id = ? AND event_type IN ('publication.attempt_reserved', 'publication.started', 'publication.branch_confirmed', 'publication.pull_request_confirmed')`)
    .bind(runId).first() as { count: number } | null;
  assert.equal(Number(attempts?.count ?? 0), 0, "no publisher or GitHub write attempt may be recorded");
  assert.equal(githubOutboundWrites, 0, "no outbound GitHub write may be attempted");
  assert.equal(githubOutboundRequests, 0, "the integration test must not make GitHub requests");
  assert.equal(inferenceOutboundRequests, 0, "the integration test must not call a live inference provider");
  const senku = harness.getWorker("publication-intent-06-senku-mock");
  const response = await senku.fetch("https://senku.mock/__test/calls");
  const calls = await response.json() as { calls: number };
  assert.equal(calls.calls, 0, "the local inference mock must not be called");
}
