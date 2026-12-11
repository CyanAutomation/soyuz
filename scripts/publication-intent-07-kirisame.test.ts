import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  closeSync, fstatSync, lstatSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync,
  realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { test } from "node:test";
import { createTestHarness, type WorkerHandle } from "wrangler";
import { stableStringify } from "../src/lib/canonical-json.ts";

const EXPORT_DIR = process.env.SOYUZ_AGENTLAB_EXPORT_DIR;
const CAPTURE_PATH = process.env.SOYUZ_KIRISAME_CAPTURE_PATH;
const WORKER_TOKEN = "publication-intent-07-worker-test-token-000000";
const CLIENT_TOKEN = "publication-intent-07-client-test-token-000000";
const KIRISAME_API_KEY = "synthetic-kirisame-test-key";
const COMPLETE_CALLBACK_ID = "019b6000-0000-7000-8000-000000000071";
const CANCEL_CALLBACK_ID = "019b6000-0000-7000-8000-000000000072";
const TITLE = "Verified Agentlab handoff capture";
const BODY = "Test-only request capture for the verified publication intent.";
const FAKE_WORKER = "publication-intent-07-kirisame-mock";
const EXPECTED_FILES = ["change.diff", "index.json", "manifest.json", "validation-evidence.json"];
const EXPECTED_DIGESTS: Record<string, string> = {
  "change.diff": "sha256:0a1d68de3ae5a97f67bcfe5d45877cd27934fe09daf001358038789295ff2bfc",
  "manifest.json": "sha256:78f7e530420f59ce000dfca69f9d7219e5cc3f1ea4717105e10cd52933b19686",
  "validation-evidence.json": "sha256:d2b03270f7f3cca6e014434eaaf20b053dd1f49e60c129a28dee968ba1e15e33",
};

type WorkerHarness = ReturnType<typeof createTestHarness>;
type WorkerEnv = {
  DB: any; ARTIFACTS: any; PUBLICATION_DISPATCH_ENABLED: string; KIRISAME: unknown;
  KIRISAME_CALLER_ID?: string; KIRISAME_API_KEY?: string; RUN_QUEUE?: unknown; SENKU?: unknown;
  WORKER_API_TOKEN?: string; CLIENT_API_TOKEN?: string; GITHUB_OAUTH_CLIENT_ID?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string; GITHUB_TOKEN?: string; OPENROUTER_API_KEY?: string;
};
type ProducerBundle = ReturnType<typeof readProducerBundle>;
type IntentSnapshot = {
  publication_id: string; run_id: string; request_fingerprint: string; artifact_digest: string;
  worker_id: string; claim_callback_id: string; validation_event_id: string; state: string;
};
type FakeRecords = { requestCount: number; acceptedCount: number; requests: string[] };

test("[PUBLICATION-HANDOFF-07D] rejects a capture path that uses a symlink into the checkout", () => {
  const privateDirectory = mkdtempSync(join(tmpdir(), "soyuz-capture-path-"));
  let repositoryDirectory: string | undefined;
  try {
    repositoryDirectory = mkdtempSync(join(process.cwd(), ".soyuz-capture-guard-"));
    const repositoryAlias = join(privateDirectory, "repository");
    symlinkSync(realpathSync(repositoryDirectory), repositoryAlias, "dir");
    assert.throws(
      () => writePrivateCapture(join(repositoryAlias, "capture.json"), "synthetic test value"),
      /raw request capture must stay outside the repository/,
    );
  } finally {
    if (repositoryDirectory) rmSync(repositoryDirectory, { recursive: true, force: true });
    rmSync(privateDirectory, { recursive: true, force: true });
  }
});

if (!EXPORT_DIR) {
  test("[PUBLICATION-HANDOFF-07] captures the verified request at the real local dispatch boundary", {
    skip: "Set SOYUZ_AGENTLAB_EXPORT_DIR to the private, verified #170 export.",
  }, () => {});
} else {
  test("[PUBLICATION-HANDOFF-07] captures the verified request at the real local dispatch boundary", async (t) => {
    const producer = readProducerBundle(EXPORT_DIR);
    const harness = createTestHarness({
      root: process.cwd(),
      workers: [
        {
          configPath: "tests/fixtures/publication-intent-07-kirisame.wrangler.jsonc",
          secrets: { WORKER_API_TOKEN: WORKER_TOKEN, CLIENT_API_TOKEN: CLIENT_TOKEN, KIRISAME_API_KEY },
          bindingOverrides: { SENKU: "publication-intent-06-senku-mock" },
        },
        { configPath: "tests/fixtures/publication-intent-06-senku.wrangler.jsonc" },
        { configPath: "tests/fixtures/publication-intent-07-kirisame-mock.wrangler.jsonc" },
      ],
    });

    const originalFetch = globalThis.fetch;
    let githubOutboundRequests = 0;
    let githubOutboundWrites = 0;
    let inferenceOutboundRequests = 0;
    globalThis.fetch = async (input, init) => {
      const inputUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const url = new URL(inputUrl);
      const method = (init?.method ?? (typeof input === "object" && "method" in input ? input.method : "GET")).toUpperCase();
      if (url.hostname === "github.com" || url.hostname.endsWith(".github.com") || url.hostname.endsWith(".githubusercontent.com")) {
        githubOutboundRequests++;
        if (method !== "GET" && method !== "HEAD") githubOutboundWrites++;
        return new Response("External GitHub access is blocked in this test.", { status: 451 });
      }
      if (url.hostname === "openrouter.ai" || url.hostname.endsWith(".openrouter.ai")) {
        inferenceOutboundRequests++;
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
      const worker = harness.getWorker<WorkerEnv>("soyuz-publication-intent-07");
      await worker.applyD1Migrations("DB");
      const env = await worker.getEnv();
      cleanupEnv = env;
      assertIsolated(env);
      const fake = harness.getWorker(FAKE_WORKER);
      await resetFake(fake);

      await t.test("[PUBLICATION-HANDOFF-07A] retries the same accepted request after its acknowledgement is lost", async () => {
        await clearRun(env, producer);
        await resetFake(fake);
        const intent = await createAuthorizedIntent(harness, worker, env, producer);
        await completeRun(harness, producer);

        await worker.scheduled({ cron: "*/1 * * * *", scheduledTime: new Date() });
        const afterLostAcknowledgement = await readFakeRecords(fake);
        assert.equal(afterLostAcknowledgement.requestCount, 1, "the fake must receive the first dispatch");
        assert.equal(afterLostAcknowledgement.acceptedCount, 1, "the fake accepts before dropping its acknowledgement");
        const firstRequest = afterLostAcknowledgement.requests[0]!;
        assertOutboundRequest(firstRequest, producer, intent);

        const failedAttempt = await readPublication(env, producer.manifest.runId);
        assert.ok(failedAttempt);
        assert.ok(failedAttempt.state === "retryable_failure", "the lost acknowledgement must schedule a retry");
        assert.ok(failedAttempt.request_fingerprint === intent.request_fingerprint, "the publication must retain the authorized fingerprint");
        await env.DB.prepare("UPDATE publications SET next_attempt_at = ? WHERE publication_id = ?")
          .bind("2000-01-01T00:00:00.000Z", intent.publication_id).run();

        await worker.scheduled({ cron: "*/1 * * * *", scheduledTime: new Date() });
        const afterRetry = await readFakeRecords(fake);
        assert.equal(afterRetry.requestCount, 2, "the due retry must reach the fake once");
        assert.equal(afterRetry.acceptedCount, 1, "the fake must deduplicate acceptance by publication identity");
        const retryRequest = afterRetry.requests[1]!;
        assert.ok(firstRequest === retryRequest, "the exact serialized request bytes must be identical on retry");
        assertOutboundRequest(retryRequest, producer, intent);

        const completedPublication = await readPublication(env, producer.manifest.runId);
        assert.ok(completedPublication);
        assert.ok(completedPublication.state === "published", "the acknowledged retry must complete the local publication");
        assert.ok(completedPublication.request_fingerprint === intent.request_fingerprint, "completion must preserve the request fingerprint");
        assert.equal(await countIntents(env, producer.manifest.runId), 1, "dispatch retries must not create another durable intent");
        const completedIntent = await readIntentSnapshot(env, producer.manifest.runId);
        assert.ok(completedIntent);
        assert.ok(completedIntent.publication_id === intent.publication_id);
        assert.ok(completedIntent.request_fingerprint === intent.request_fingerprint);

        if (CAPTURE_PATH) writePrivateCapture(CAPTURE_PATH, firstRequest);
        await worker.scheduled({ cron: "*/1 * * * *", scheduledTime: new Date() });
        const afterCompletionSweep = await readFakeRecords(fake);
        assert.equal(afterCompletionSweep.requestCount, 2, "a completed publication must not be dispatched again");
        assert.equal(afterCompletionSweep.acceptedCount, 1);
        await assertNoExternalActivity(harness, env, producer.manifest.runId, {
          githubOutboundRequests, githubOutboundWrites, inferenceOutboundRequests,
        });
      });

      await t.test("[PUBLICATION-HANDOFF-07B] abandons a cancelled intent before dispatch", async () => {
        await clearRun(env, producer);
        await resetFake(fake);
        const intent = await createAuthorizedIntent(harness, worker, env, producer);
        assert.ok(intent.state === "authorized");
        const cancellation = await postClient(harness, "/v1/runs/" + producer.manifest.runId + "/cancel");
        assert.equal(cancellation.response.status, 202, JSON.stringify(cancellation.body));
        const confirmed = await postWorker(harness, "/v1/worker/runs/" + producer.manifest.runId + "/cancelled", {
          contractVersion: "1", callbackId: CANCEL_CALLBACK_ID,
          claimCallbackId: producer.index.claimCallbackId, workerId: producer.index.workerId,
          summary: "Cancelled before execution completed.",
        });
        assert.equal(confirmed.response.status, 200, JSON.stringify(confirmed.body));

        await worker.scheduled({ cron: "*/1 * * * *", scheduledTime: new Date() });
        const abandonedIntent = await readIntentSnapshot(env, producer.manifest.runId);
        assert.ok(abandonedIntent);
        assert.ok(abandonedIntent.state === "abandoned", "the real reconciliation handler must abandon a cancelled intent");
        const records = await readFakeRecords(fake);
        assert.equal(records.requestCount, 0, "a cancelled intent must not reach Kirisame");
        assert.equal(records.acceptedCount, 0);
        assert.equal(await readPublication(env, producer.manifest.runId), null);
      });

      await t.test("[PUBLICATION-HANDOFF-07C] ignores an expired intent before dispatch", async () => {
        await clearRun(env, producer);
        await resetFake(fake);
        const intent = await createAuthorizedIntent(harness, worker, env, producer);
        await env.DB.prepare("UPDATE publication_intents SET expires_at = ? WHERE publication_id = ?")
          .bind("2000-01-01T00:00:00.000Z", intent.publication_id).run();
        await completeRun(harness, producer);

        await worker.scheduled({ cron: "*/1 * * * *", scheduledTime: new Date() });
        const records = await readFakeRecords(fake);
        assert.equal(records.requestCount, 0, "an expired intent must not reach Kirisame");
        assert.equal(records.acceptedCount, 0);
        assert.equal(await readPublication(env, producer.manifest.runId), null);
        const staleIntent = await readIntentSnapshot(env, producer.manifest.runId);
        assert.ok(staleIntent);
        assert.ok(staleIntent.state === "authorized", "the expired row remains distinguishable from an abandoned intent");
      });

      assert.equal(githubOutboundRequests, 0, "no outbound GitHub request is permitted");
      assert.equal(githubOutboundWrites, 0, "no outbound GitHub write is permitted");
      assert.equal(inferenceOutboundRequests, 0, "no live inference call is permitted");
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
  assert.deepEqual(entries.map((entry) => entry.name).sort(), [...EXPECTED_FILES].sort(),
    "the imported bundle must contain exactly the verified four files");
  for (const entry of entries) {
    assert.ok(entry.isFile() && lstatSync(join(directory, entry.name)).isFile(),
      "the private export must contain regular files only");
  }
  const files = Object.fromEntries(EXPECTED_FILES.map((name) => [name, readFileSync(join(directory, name))])) as Record<string, Buffer>;
  const index = JSON.parse(files["index.json"]!.toString("utf8")) as any;
  const manifestBytes = files["manifest.json"]!;
  const manifest = JSON.parse(manifestBytes.toString("utf8")) as any;
  const evidenceBytes = files["validation-evidence.json"]!;
  const evidence = JSON.parse(evidenceBytes.toString("utf8")) as { publicationEvidence: Record<string, any> };
  const diffBytes = files["change.diff"]!;

  assert.deepEqual(Object.keys(index.files).sort(), ["change.diff", "manifest.json", "validation-evidence.json"].sort());
  for (const name of ["change.diff", "manifest.json", "validation-evidence.json"]) {
    assert.ok(index.files[name] === EXPECTED_DIGESTS[name], "the index must preserve each verified export digest");
    assert.ok(sha256(files[name]!) === EXPECTED_DIGESTS[name], "the private export bytes must match the verified digest");
  }
  assert.ok(index.artifactDigest === sha256(manifestBytes));
  assert.ok(index.producerRevision === "38ad8d87b459f355ccb3572fe306b3a4df776391");
  assert.ok(index.producerArch === "aarch64");
  assert.ok(index.baseSha === "4b744aa54afb1d5acfc9436b8b9865febcb48127");
  assert.ok(index.readmeBlob === "98b66347ab5b709095e62e5d827e3ae9b901f7ac");
  assert.ok(index.repository === "https://github.com/CyanAutomation/testacoda");
  assert.ok(manifest.runId === index.runId && manifest.artifactId === index.artifactId);
  assert.ok(manifest.baseRef === "main" && manifest.baseSha === index.baseSha);
  assert.ok(manifest.files.length === 1 && manifest.files[0].path === "README.md");
  assert.ok(manifest.files[0].baseBlobSha === index.readmeBlob);
  assert.ok(evidence.publicationEvidence.artifactDigest === index.artifactDigest);
  assert.ok(evidence.publicationEvidence.artifactId === manifest.artifactId);
  assert.ok(evidence.publicationEvidence.runId === manifest.runId);
  assert.ok(evidence.publicationEvidence.baseRef === manifest.baseRef);
  assert.ok(evidence.publicationEvidence.baseSha === manifest.baseSha);
  assert.ok(diffBytes.toString("utf8").startsWith("diff --git a/README.md b/README.md\n"));
  return { index, manifest, manifestBytes, evidence, evidenceBytes, diffBytes, artifactDigest: index.artifactDigest as string };
}

function sha256(bytes: Uint8Array): string {
  return "sha256:" + createHash("sha256").update(bytes).digest("hex");
}

function assertIsolated(env: WorkerEnv): void {
  assert.ok(env.PUBLICATION_DISPATCH_ENABLED === "true", "dispatch is enabled only in this isolated fixture");
  assert.ok(env.KIRISAME, "the only publisher binding is the local recording fake");
  assert.ok(env.RUN_QUEUE === undefined, "the local Worker has no execution Queue");
  assert.ok(env.WORKER_API_TOKEN === WORKER_TOKEN && env.CLIENT_API_TOKEN === CLIENT_TOKEN,
    "only synthetic Worker and client tokens are configured");
  assert.ok(env.KIRISAME_CALLER_ID === "soyuz" && env.KIRISAME_API_KEY === KIRISAME_API_KEY,
    "the local fake receives only the synthetic caller credential");
  assert.ok(env.GITHUB_OAUTH_CLIENT_ID === undefined && env.GITHUB_OAUTH_CLIENT_SECRET === undefined);
  assert.ok(env.GITHUB_TOKEN === undefined && env.OPENROUTER_API_KEY === undefined);
  assert.ok(env.DB, "the Worker uses its local D1 binding");
  assert.ok(env.ARTIFACTS, "the Worker uses its local R2 binding");
  assert.ok(env.SENKU, "the only other service binding is the existing local test mock");
  const productionConfig = readFileSync("wrangler.jsonc", "utf8");
  assert.ok(productionConfig.includes('"PUBLICATION_DISPATCH_ENABLED": "false'),
    "the production Wrangler config keeps dispatch off");
}


async function seedRunAndClaim(
  harness: WorkerHarness, worker: WorkerHandle<WorkerEnv>, env: WorkerEnv, producer: ProducerBundle,
): Promise<void> {
  const runId = producer.manifest.runId as string;
  const repositoryUrl = "https://github.com/CyanAutomation/testacoda";
  const requestJson = JSON.stringify({
    repoUrl: repositoryUrl, ref: "main",
    taskPrompt: "Forward the verified Testacoda README handoff through the isolated local publisher fake.",
    taskMode: "patch", publishMode: "pr",
  });
  const now = new Date().toISOString();
  await env.DB.prepare("INSERT INTO runs (id, contract_version, repo_url, git_ref, status, stage, task_mode, publish_mode, request_json, request_hash, created_at, queued_at, updated_at, correlation_id, request_id) VALUES (?, '1', ?, 'main', 'queued', 'queued', 'patch', 'pr', ?, ?, ?, ?, ?, ?, ?)")
    .bind(runId, repositoryUrl, requestJson, createHash("sha256").update(requestJson).digest("hex"),
      now, now, now, crypto.randomUUID(), crypto.randomUUID())
    .run();
  const claim = await postWorker(harness, "/v1/worker/runs/" + runId + "/claim", {
    contractVersion: "1", callbackId: producer.index.claimCallbackId, workerId: producer.index.workerId,
  });
  assert.equal(claim.response.status, 200, JSON.stringify(claim.body));
  assert.equal(claim.body.data.status, "claimed");
  const started = await postWorker(harness, "/v1/worker/runs/" + runId + "/started", {
    contractVersion: "1", callbackId: producer.index.startCallbackId,
    claimCallbackId: producer.index.claimCallbackId, workerId: producer.index.workerId,
  });
  assert.equal(started.response.status, 200, JSON.stringify(started.body));
  assert.equal(started.body.data.status, "running");
  const currentClaim = await getWorkerState(harness, runId);
  assert.equal(currentClaim.response.status, 200, JSON.stringify(currentClaim.body));
  assert.equal(currentClaim.body.data.claimCallbackId, producer.index.claimCallbackId);
}

async function createAuthorizedIntent(
  harness: WorkerHarness, worker: WorkerHandle<WorkerEnv>, env: WorkerEnv, producer: ProducerBundle,
): Promise<IntentSnapshot> {
  await seedRunAndClaim(harness, worker, env, producer);
  await uploadManifest(harness, producer);
  await recordEvidence(harness, producer);
  const created = await postWorker(harness, "/v1/worker/runs/" + producer.manifest.runId + "/publication-intents", {
    contractVersion: "1", artifactId: producer.manifest.artifactId,
    artifactDigest: producer.artifactDigest, mode: "pr", title: TITLE, body: BODY,
  }, workerFenceHeaders(producer));
  assert.equal(created.response.status, 201, JSON.stringify(created.body));
  const intent = await readIntentSnapshot(env, producer.manifest.runId);
  assert.ok(intent);
  assert.ok(intent.publication_id === created.body.data.publicationId);
  assert.ok(intent.state === "authorized");
  assert.equal(await countIntents(env, producer.manifest.runId), 1);
  return intent;
}

async function uploadManifest(harness: WorkerHarness, producer: ProducerBundle): Promise<void> {
  const response = await harness.fetch(
    "/v1/worker/runs/" + producer.manifest.runId + "/publication-manifests/" + producer.manifest.artifactId,
    {
      method: "PUT",
      headers: { ...workerHeaders(producer), "content-type": "application/json; charset=utf-8",
        "content-length": String(producer.manifestBytes.byteLength) },
      body: producer.manifestBytes,
    },
  );
  assert.equal(response.status, 201, await response.clone().text());
  const body = await response.json() as any;
  assert.ok(body.data.artifactDigest === producer.artifactDigest);
  assert.ok(body.data.runId === producer.manifest.runId && body.data.artifactId === producer.manifest.artifactId);
}

async function recordEvidence(harness: WorkerHarness, producer: ProducerBundle): Promise<void> {
  const result = await postWorker(harness, "/v1/worker/runs/" + producer.manifest.runId + "/events", {
    contractVersion: "1", eventId: producer.index.validationEventId,
    workerId: producer.index.workerId, claimCallbackId: producer.index.claimCallbackId,
    type: "validation.completed", payload: producer.evidence,
  });
  assert.equal(result.response.status, 202, JSON.stringify(result.body));
}

async function completeRun(harness: WorkerHarness, producer: ProducerBundle): Promise<void> {
  const completed = await postWorker(harness, "/v1/worker/runs/" + producer.manifest.runId + "/completed", {
    contractVersion: "1", callbackId: COMPLETE_CALLBACK_ID, workerId: producer.index.workerId,
    claimCallbackId: producer.index.claimCallbackId, exitCode: 0,
  });
  assert.equal(completed.response.status, 200, JSON.stringify(completed.body));
}

function workerHeaders(producer: ProducerBundle): Record<string, string> {
  return { authorization: "Bearer " + WORKER_TOKEN, "x-soyuz-worker-id": producer.index.workerId,
    "x-soyuz-claim-callback-id": producer.index.claimCallbackId };
}

function workerFenceHeaders(producer: ProducerBundle): Record<string, string> {
  return { "x-soyuz-worker-id": producer.index.workerId, "x-soyuz-claim-callback-id": producer.index.claimCallbackId };
}

async function postWorker(
  harness: WorkerHarness, path: string, body: unknown, extraHeaders: Record<string, string> = {},
) {
  const response = await harness.fetch(path, {
    method: "POST",
    headers: { authorization: "Bearer " + WORKER_TOKEN, "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify(body),
  });
  return { response, body: await response.json() as any };
}

async function postClient(harness: WorkerHarness, path: string) {
  const response = await harness.fetch(path, { method: "POST", headers: { authorization: "Bearer " + CLIENT_TOKEN } });
  return { response, body: await response.json() as any };
}

async function getWorkerState(harness: WorkerHarness, runId: string) {
  const response = await harness.fetch("/v1/worker/runs/" + runId, { headers: { authorization: "Bearer " + WORKER_TOKEN } });
  return { response, body: await response.json() as any };
}

async function readIntentSnapshot(env: WorkerEnv, runId: string): Promise<IntentSnapshot | null> {
  return await env.DB.prepare("SELECT publication_id, run_id, request_fingerprint, artifact_digest, worker_id, claim_callback_id, validation_event_id, state FROM publication_intents WHERE run_id = ?")
    .bind(runId).first() as IntentSnapshot | null;
}

async function readPublication(env: WorkerEnv, runId: string): Promise<any | null> {
  return await env.DB.prepare("SELECT publication_id, request_fingerprint, state, attempt_count FROM publications WHERE run_id = ?")
    .bind(runId).first();
}

async function countIntents(env: WorkerEnv, runId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM publication_intents WHERE run_id = ?")
    .bind(runId).first() as { count: number } | null;
  return Number(row?.count ?? 0);
}

async function assertNoExternalActivity(
  harness: WorkerHarness, env: WorkerEnv, runId: string,
  counts: { githubOutboundRequests: number; githubOutboundWrites: number; inferenceOutboundRequests: number },
): Promise<void> {
  assert.ok(env.PUBLICATION_DISPATCH_ENABLED === "true" && env.KIRISAME);
  assert.ok(env.RUN_QUEUE === undefined);
  const attempts = await env.DB.prepare("SELECT COUNT(*) AS count FROM publication_events WHERE run_id = ? AND event_type IN ('publication.attempt_reserved', 'publication.started')")
    .bind(runId).first() as { count: number } | null;
  assert.equal(Number(attempts?.count ?? 0), 4, "only the lost-ack attempt and successful retry may be recorded");
  assert.equal(counts.githubOutboundRequests, 0, "no outbound GitHub request is permitted");
  assert.equal(counts.githubOutboundWrites, 0, "no outbound GitHub write is permitted");
  assert.equal(counts.inferenceOutboundRequests, 0, "no live inference request is permitted");
  const senku = harness.getWorker("publication-intent-06-senku-mock");
  const response = await senku.fetch("https://senku.mock/__test/calls");
  const calls = await response.json() as { calls: number };
  assert.equal(calls.calls, 0, "the local inference mock must remain unused");
}

function assertOutboundRequest(raw: string, producer: ProducerBundle, intent: IntentSnapshot): void {
  const request = JSON.parse(raw) as any;
  assert.ok(request.contractVersion === "1");
  assert.ok(request.publicationId === intent.publication_id, "the dispatched identity must be the durable intent ID");
  assert.ok(request.runId === producer.manifest.runId);
  assert.ok(typeof request.repository?.owner === "string"
    && request.repository.owner.toLowerCase() === "cyanautomation"
    && request.repository?.name === "testacoda");
  assert.ok(request.mode === "pr");
  assert.ok(request.baseRef === "main" && request.baseSha === "4b744aa54afb1d5acfc9436b8b9865febcb48127");
  assert.ok(request.headRef === "kirisame/p/" + intent.publication_id);
  assert.ok(request.title === TITLE && request.body === BODY);
  assert.ok(request.artifactDigest === producer.artifactDigest);
  assert.ok(request.artifact?.artifactId === producer.manifest.artifactId);
  assert.ok(request.artifact?.runId === producer.manifest.runId);
  assert.ok(request.artifact?.baseRef === "main");
  assert.ok(request.artifact?.baseSha === "4b744aa54afb1d5acfc9436b8b9865febcb48127");
  assert.ok(request.artifact?.fileCount === 1 && request.artifact?.files?.length === 1);
  const file = request.artifact.files[0];
  const sourceFile = producer.manifest.files[0];
  assert.ok(file.operation === "modify" && file.path === "README.md");
  assert.ok(file.baseBlobSha === "98b66347ab5b709095e62e5d827e3ae9b901f7ac");
  assert.ok(file.content?.mediaType === "text/plain; charset=utf-8" && file.content?.encoding === "base64");
  assert.ok(file.content?.byteLength === sourceFile.content.byteLength);
  assert.ok(file.content?.sha256 === sourceFile.content.sha256);
  assert.ok(file.content?.data === sourceFile.content.data, "the request must carry the exact producer content bytes");
  const decodedContent = Buffer.from(file.content.data, "base64");
  assert.ok(decodedContent.byteLength === sourceFile.content.byteLength);
  assert.ok(createHash("sha256").update(decodedContent).digest("hex") === sourceFile.content.sha256);
  const fingerprint = createHash("sha256").update(stableStringify(request)).digest("hex");
  assert.ok(fingerprint === intent.request_fingerprint, "the outbound request must retain the durable request fingerprint");
  assert.ok(!raw.includes(KIRISAME_API_KEY), "caller credentials must stay outside the request body");
  assert.ok(!("callerId" in request) && !("apiKey" in request), "caller credentials are not contract fields");
}

async function resetFake(fake: WorkerHandle<any>): Promise<void> {
  const response = await fake.fetch("https://kirisame.mock/__test/reset", { method: "POST" });
  assert.equal(response.status, 204);
}

async function readFakeRecords(fake: WorkerHandle<any>): Promise<FakeRecords> {
  const response = await fake.fetch("https://kirisame.mock/__test/records");
  assert.equal(response.status, 200);
  return await response.json() as FakeRecords;
}

function resolvePrivateCaptureLocation(pathValue: string): { target: string; parent: string } {
  const requestedTarget = resolve(pathValue);
  const parent = realpathSync(dirname(requestedTarget));
  const target = resolve(parent, basename(requestedTarget));
  const repositoryRoot = realpathSync(resolve(process.cwd()));
  const relativeTarget = relative(repositoryRoot, target);
  const targetIsInsideRepository = relativeTarget === ""
    || (!isAbsolute(relativeTarget) && relativeTarget !== ".." && !relativeTarget.startsWith(".." + sep));
  assert.ok(!targetIsInsideRepository, "raw request capture must stay outside the repository");
  return { target, parent };
}

function writePrivateCapture(pathValue: string, rawRequest: string): void {
  const { target, parent } = resolvePrivateCaptureLocation(pathValue);
  const parentMode = statSync(parent).mode & 0o777;
  assert.ok((parentMode & 0o077) === 0, "raw request capture directory must be owner-only");
  const descriptor = openSync(target, "wx+", 0o600);
  try {
    writeFileSync(descriptor, rawRequest, { encoding: "utf8" });
    const file = fstatSync(descriptor);
    assert.ok(file.isFile(), "raw request capture must be a regular file");
    assert.ok((file.mode & 0o600) === 0o600 && (file.mode & 0o077) === 0,
      "raw request capture must be readable only by its owner");
    const expected = Buffer.from(rawRequest, "utf8");
    const captured = Buffer.alloc(expected.byteLength);
    assert.equal(readSync(descriptor, captured, 0, captured.byteLength, 0), captured.byteLength);
    assert.ok(captured.equals(expected), "the capture file must preserve the sent request bytes");
  } finally {
    closeSync(descriptor);
  }
}

async function clearRun(env: WorkerEnv, producer: ProducerBundle): Promise<void> {
  const runId = producer.manifest.runId as string;
  const artifactId = producer.manifest.artifactId as string;
  await env.ARTIFACTS.delete("publication-manifests/" + runId + "/" + artifactId);
  await env.DB.prepare("DELETE FROM publication_events WHERE run_id = ?").bind(runId).run();
  await env.DB.prepare("DELETE FROM publications WHERE run_id = ?").bind(runId).run();
  await env.DB.prepare("DELETE FROM publication_intents WHERE run_id = ?").bind(runId).run();
  await env.DB.prepare("DELETE FROM publication_manifest_artifacts WHERE run_id = ?").bind(runId).run();
  await env.DB.prepare("DELETE FROM run_events WHERE run_id = ?").bind(runId).run();
  await env.DB.prepare("DELETE FROM runs WHERE id = ?").bind(runId).run();
}
