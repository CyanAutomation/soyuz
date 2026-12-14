import { beforeEach, expect, it, vi } from "vitest";
import type { Env } from "../../src/env";
import {
  clearTestacodaDatabase,
  getRun,
  KASEKI_TOKEN,
  memoryArtifactBucket,
  runtimeEnv,
  testEnv,
  call,
  callBinary,
  validRequest,
} from "../support/api-test-helpers";
import { sha256Hex } from "../../src/lib/sha256";

const TESTACODA_BASE = "d3a60d53db788f5148a4645912dc7bd493e34a2e";
const TESTACODA_README_BLOB = "98b66347ab5b709095e62e5d827e3ae9b901f7ac";
const TESTACODA_REPO = "https://github.com/CyanAutomation/testacoda";
const EXPECTED_PATCH = [
  "diff --git a/README.md b/README.md",
  "index 98b6634..4200201 100644",
  "--- a/README.md",
  "+++ b/README.md",
  "@@ -14 +14 @@",
  "-These source counts are estimates. See docs/metrics.md for the scan limits and methodology.",
  "+These source counts are estimates. See [scan limits and methodology](docs/metrics.md) for the scan limits and methodology.",
  "",
].join("\n");
const TEST_CLIENT_TOKEN = "testacoda-client-test-token-value";
const TEST_WORKER_TOKEN = "testacoda-worker-test-token-value";
const WORKER_ID = "released-rusty-fossil-test";
const CLAIM_ID = "00000000-0000-4000-8000-000000000191";
const ARTIFACT_ID = "00000000-0000-4000-8000-000000000192";

type TestacodaEnv = Env & {
  TESTACODA_INTAKE_ENABLED?: string;
  TESTACODA_DB?: D1Database;
  TESTACODA_QUEUE?: Queue;
  TESTACODA_ARTIFACTS?: R2Bucket;
  TESTACODA_CLIENT_API_TOKEN?: string;
  TESTACODA_WORKER_API_TOKEN?: string;
};

function fixedRequest(overrides: Record<string, unknown> = {}) {
  return {
    repoUrl: TESTACODA_REPO,
    ref: TESTACODA_BASE,
    taskPrompt: `On Testacoda base ${TESTACODA_BASE} (README blob ${TESTACODA_README_BLOB}), change only README.md line 14. Replace exactly "These source counts are estimates. See docs/metrics.md for the scan limits and methodology." with "These source counts are estimates. See [scan limits and methodology](docs/metrics.md) for the scan limits and methodology." Do not change any other file.`,
    taskMode: "patch",
    publishMode: "none",
    changedFilesAllowlist: ["README.md"],
    maxDiffBytes: 1024,
    idempotencyKey: crypto.randomUUID(),
    ...overrides,
  };
}

function testacodaFixture() {
  const productionArtifacts = memoryArtifactBucket();
  const testArtifacts = memoryArtifactBucket();
  const production = testEnv({ artifacts: productionArtifacts.bucket });
  const testQueueMessages: unknown[] = [];
  const testQueueSend = vi.fn(async (message: unknown) => {
    testQueueMessages.push(message);
  });
  const senkuFetch = vi.fn(async () => {
    throw new Error("Testacoda intake must not call inference");
  });
  const publish = vi.fn(async () => {
    throw new Error("Testacoda intake must not call publication");
  });
  const verifyCanaryAuthorization = vi.fn(async () => {
    throw new Error("Testacoda intake must not call publication authorization");
  });
  const env: TestacodaEnv = {
    ...production.bindings,
    TESTACODA_INTAKE_ENABLED: "true",
    TESTACODA_DB: (runtimeEnv as unknown as { TESTACODA_DB: D1Database }).TESTACODA_DB,
    TESTACODA_QUEUE: { send: testQueueSend } as unknown as Queue,
    TESTACODA_QUEUE_NAME: "soyuz-testacoda-intake",
    TESTACODA_ARTIFACTS: testArtifacts.bucket,
    TESTACODA_CLIENT_API_TOKEN: TEST_CLIENT_TOKEN,
    TESTACODA_WORKER_API_TOKEN: TEST_WORKER_TOKEN,
    SENKU: { fetch: senkuFetch } as unknown as Env["SENKU"],
    KIRISAME: { publish, verifyCanaryAuthorization },
  };
  return {
    env,
    production,
    productionArtifacts,
    testArtifacts,
    testQueueMessages,
    testQueueSend,
    senkuFetch,
    publish,
    verifyCanaryAuthorization,
  };
}

beforeEach(async () => {
  await clearTestacodaDatabase();
});

it("fails closed when the Testacoda intake is not configured", async () => {
  const production = testEnv();
  const response = await call(production.bindings, "/v1/testacoda/runs", {
    method: "POST",
    token: "client-test-token-value-long-enough",
    body: fixedRequest(),
  });

  expect(response.response.status).toBe(503);
  expect(response.body.error.code).toBe("TESTACODA_INTAKE_UNAVAILABLE");
  expect(production.send).not.toHaveBeenCalled();
});

it.each([
  ["feature flag", { TESTACODA_INTAKE_ENABLED: undefined }],
  ["D1 database", { TESTACODA_DB: undefined }],
  ["Queue", { TESTACODA_QUEUE: undefined }],
  ["Queue name", { TESTACODA_QUEUE_NAME: undefined }],
  ["R2 bucket", { TESTACODA_ARTIFACTS: undefined }],
  ["client credential", { TESTACODA_CLIENT_API_TOKEN: undefined }],
  ["worker credential", { TESTACODA_WORKER_API_TOKEN: undefined }],
])("fails closed when the dedicated Testacoda %s binding is missing", async (_name, missing) => {
  const { env, production } = testacodaFixture();
  const incomplete = { ...env, ...missing };
  const response = await call(incomplete, "/v1/testacoda/runs", {
    method: "POST",
    token: TEST_CLIENT_TOKEN,
    body: fixedRequest(),
  });

  expect(response.response.status).toBe(503);
  expect(response.body.error.code).toBe("TESTACODA_INTAKE_UNAVAILABLE");
  expect(production.send).not.toHaveBeenCalled();
});

it("refuses to start when production state, Queue or artifact bindings are reused", async () => {
  const { env, production } = testacodaFixture();
  const aliased = {
    ...env,
    TESTACODA_DB: production.bindings.DB,
    TESTACODA_QUEUE: production.bindings.RUN_QUEUE,
    TESTACODA_ARTIFACTS: production.bindings.ARTIFACTS,
  };
  const response = await call(aliased, "/v1/testacoda/runs", {
    method: "POST",
    token: TEST_CLIENT_TOKEN,
    body: fixedRequest(),
  });
  expect(response.response.status).toBe(503);
  expect(response.body.error.code).toBe("TESTACODA_INTAKE_UNAVAILABLE");
  expect(production.send).not.toHaveBeenCalled();
});

it("leaves the default run route on the production DB and Queue", async () => {
  const fixture = testacodaFixture();
  const response = await call(fixture.env, "/v1/runs", {
    method: "POST",
    token: "client-test-token-value-long-enough",
    body: validRequest(),
  });

  expect(response.response.status).toBe(202);
  const runId = response.body.data.id as string;
  try {
    expect(fixture.production.send).toHaveBeenCalledOnce();
    expect(fixture.testQueueSend).not.toHaveBeenCalled();
    expect(await getRun(fixture.production.bindings.DB, runId)).toBeTruthy();
    expect(await getRun(fixture.env.TESTACODA_DB!, runId)).toBeNull();
  } finally {
    await fixture.production.bindings.DB.batch([
      fixture.production.bindings.DB.prepare("DELETE FROM run_events WHERE run_id = ?").bind(runId),
      fixture.production.bindings.DB.prepare("DELETE FROM runs WHERE id = ?").bind(runId),
    ]);
  }
});

it.each([
  ["repository", { repoUrl: "https://github.com/CyanAutomation/other-repo" }],
  ["base commit", { ref: "main" }],
  ["publication mode", { publishMode: "pr" }],
  ["file allowlist", { changedFilesAllowlist: ["README.md", "src/index.ts"] }],
])("rejects a mismatched Testacoda %s before touching state or Queue", async (_name, override) => {
  const fixture = testacodaFixture();
  const response = await call(fixture.env, "/v1/testacoda/runs", {
    method: "POST",
    token: TEST_CLIENT_TOKEN,
    body: fixedRequest(override),
  });

  expect(response.response.status).toBe(422);
  expect(response.body.error.code).toBe("TESTACODA_TARGET_MISMATCH");
  expect(fixture.testQueueSend).not.toHaveBeenCalled();
  const testRunCount = await fixture.env.TESTACODA_DB!.prepare("SELECT COUNT(*) AS count FROM runs")
    .first<{ count: number }>();
  expect(testRunCount?.count).toBe(0);
});

it("keeps run state, Queue delivery and artifacts on dedicated Testacoda bindings", async () => {
  const fixture = testacodaFixture();
  const admission = await call(fixture.env, "/v1/testacoda/runs", {
    method: "POST",
    token: TEST_CLIENT_TOKEN,
    body: fixedRequest(),
  });
  expect(admission.response.status).toBe(202);
  const runId = admission.body.data.id as string;
  expect(fixture.testQueueMessages).toHaveLength(1);
  expect(fixture.testQueueMessages[0]).toMatchObject({
    runId,
    request: { repoUrl: TESTACODA_REPO, ref: TESTACODA_BASE, publishMode: "none" },
  });
  const queuedEvent = await fixture.env.TESTACODA_DB!.prepare("SELECT payload_json FROM run_events WHERE run_id = ? AND type = 'run.queued'")
    .bind(runId).first<{ payload_json: string }>();
  expect(JSON.parse(queuedEvent!.payload_json).queue).toBe("soyuz-testacoda-intake");
  expect(fixture.production.send).not.toHaveBeenCalled();
  expect(await getRun(fixture.env.TESTACODA_DB!, runId)).toBeTruthy();
  expect(await getRun(fixture.production.bindings.DB, runId)).toBeNull();

  const claim = await call(fixture.env, `/v1/testacoda/worker/runs/${runId}/claim`, {
    method: "POST",
    token: TEST_WORKER_TOKEN,
    body: { contractVersion: "1", callbackId: CLAIM_ID, workerId: WORKER_ID },
  });
  expect(claim.response.status).toBe(200);
  const started = await call(fixture.env, `/v1/testacoda/worker/runs/${runId}/started`, {
    method: "POST",
    token: TEST_WORKER_TOKEN,
    body: {
      contractVersion: "1",
      callbackId: "00000000-0000-4000-8000-000000000193",
      workerId: WORKER_ID,
      claimCallbackId: CLAIM_ID,
    },
  });
  expect(started.response.status).toBe(200);

  const artifact = await callBinary(fixture.env, `/v1/testacoda/worker/runs/${runId}/artifacts/${ARTIFACT_ID}`, {
    method: "PUT",
    token: TEST_WORKER_TOKEN,
    headers: {
      "content-type": "text/plain",
      "content-length": String(new TextEncoder().encode(EXPECTED_PATCH).byteLength),
      "x-artifact-name": "testacoda.patch",
      "x-artifact-kind": "patch",
      "x-soyuz-worker-id": WORKER_ID,
      "x-soyuz-claim-callback-id": CLAIM_ID,
    },
    body: EXPECTED_PATCH,
  });
  expect(artifact.response.status).toBe(201);
  expect(fixture.testArtifacts.put).toHaveBeenCalledOnce();
  expect(fixture.productionArtifacts.put).not.toHaveBeenCalled();
  expect(await fixture.testArtifacts.head(`runs/${runId}/${ARTIFACT_ID}`)).toBeTruthy();
  expect(await fixture.productionArtifacts.head(`runs/${runId}/${ARTIFACT_ID}`)).toBeNull();

  const completionBody = {
    contractVersion: "1",
    callbackId: "00000000-0000-4000-8000-000000000194",
    workerId: WORKER_ID,
    claimCallbackId: CLAIM_ID,
    changedFileCount: 1,
  };
  const earlyCompletion = await call(fixture.env, `/v1/testacoda/worker/runs/${runId}/completed`, {
    method: "POST",
    token: TEST_WORKER_TOKEN,
    body: completionBody,
  });
  expect(earlyCompletion.response.status).toBe(409);
  expect(earlyCompletion.body.error.code).toBe("TESTACODA_VALIDATION_REQUIRED");

  const artifactSha256 = await sha256Hex(EXPECTED_PATCH);
  const validation = await call(fixture.env, `/v1/testacoda/worker/runs/${runId}/events`, {
    method: "POST",
    token: TEST_WORKER_TOKEN,
    body: {
      contractVersion: "1",
      eventId: "00000000-0000-4000-8000-000000000195",
      workerId: WORKER_ID,
      claimCallbackId: CLAIM_ID,
      type: "validation.completed",
      payload: {
        outcome: "passed",
        runId,
        claimCallbackId: CLAIM_ID,
        baseCommit: TESTACODA_BASE,
        readmeBlob: TESTACODA_README_BLOB,
        changedFiles: ["README.md"],
        artifactId: ARTIFACT_ID,
        artifactSha256,
      },
    },
  });
  expect(validation.response.status).toBe(202);

  const completed = await call(fixture.env, `/v1/testacoda/worker/runs/${runId}/completed`, {
    method: "POST",
    token: TEST_WORKER_TOKEN,
    body: completionBody,
  });
  expect(completed.response.status, JSON.stringify(completed.body)).toBe(200);
  expect(await getRun(fixture.env.TESTACODA_DB!, runId)).toMatchObject({ status: "completed" });
  expect(await getRun(fixture.production.bindings.DB, runId)).toBeNull();
  const completionCount = await fixture.env.TESTACODA_DB!.prepare("SELECT COUNT(*) AS count FROM run_events WHERE run_id = ? AND type = 'run.completed'")
    .bind(runId).first<{ count: number }>();
  expect(completionCount?.count).toBe(1);
  const testPublicationCount = await fixture.env.TESTACODA_DB!.prepare("SELECT COUNT(*) AS count FROM publications")
    .first<{ count: number }>();
  expect(testPublicationCount?.count).toBe(0);
  expect(fixture.senkuFetch).not.toHaveBeenCalled();
  expect(fixture.publish).not.toHaveBeenCalled();
  expect(fixture.verifyCanaryAuthorization).not.toHaveBeenCalled();
});

it("rejects Kaseki credentials and publication endpoints on the Testacoda path", async () => {
  const fixture = testacodaFixture();
  const kaseki = await call(fixture.env, "/v1/testacoda/runs", {
    method: "POST",
    token: KASEKI_TOKEN,
    body: fixedRequest(),
  });
  expect(kaseki.response.status).toBe(401);

  const publication = await call(fixture.env, "/v1/testacoda/worker/runs/00000000-0000-4000-8000-000000000195/publication-intents", {
    method: "POST",
    token: TEST_WORKER_TOKEN,
    body: {},
  });
  expect(publication.response.status).toBe(403);
  expect(publication.body.error.code).toBe("TESTACODA_PUBLICATION_DISABLED");

  const publicationEvent = await call(fixture.env, "/v1/testacoda/worker/runs/00000000-0000-4000-8000-000000000195/events", {
    method: "POST",
    token: TEST_WORKER_TOKEN,
    body: {
      contractVersion: "1",
      eventId: "00000000-0000-4000-8000-000000000196",
      workerId: WORKER_ID,
      type: "publish.completed",
    },
  });
  expect(publicationEvent.response.status).toBe(403);
  expect(publicationEvent.body.error.code).toBe("TESTACODA_PUBLICATION_DISABLED");
  expect(fixture.publish).not.toHaveBeenCalled();
  expect(fixture.verifyCanaryAuthorization).not.toHaveBeenCalled();
  expect(fixture.testQueueSend).not.toHaveBeenCalled();
});
