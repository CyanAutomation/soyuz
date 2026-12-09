import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { resolve } from "node:path";
import { createTestHarness, type WorkerHandle } from "wrangler";
import { createOpenRouterFaultResponse, OPENROUTER_TEST_FAILURE_MARKER, type OpenRouterFaultScenario } from "./test-support/provider-faults.ts";
import { createProviderSuccessResponse } from "./test-support/senku-cross-worker-fixtures.ts";

const SENKU_TOKEN = "senku-soyuz-cross-worker-test-token-000000";
const KASEKI_TOKEN = "senku-kaseki-cross-worker-test-token-000000";
const PROVIDER_KEY = "synthetic-openrouter-test-key";
const STAGING_FIXTURE_RUN_ID = "c8a1f5d2-7b3e-4d90-9c61-2f8b7a4e1136";
const FACTORY_HANDOFF_RUN_ID = "019b0000-0000-7000-8000-000000000164";
const FACTORY_HANDOFF_ARTIFACT_ID = "019b0000-0000-7000-8000-000000000165";
const FACTORY_HANDOFF_CLAIM_ID = "019b0000-0000-7000-8000-000000000166";
const FACTORY_HANDOFF_STARTED_ID = "019b0000-0000-7000-8000-000000000167";
const INVALID_VALIDATION_EVENT_ID = "019b0000-0000-7000-8000-000000000168";
const FACTORY_WORKER_ID = "soyuz-cross-worker-factory-fixture";
const WORKER_TOKEN = "soyuz-cross-worker-worker-test-token-000000";
const PRIVATE_EVIDENCE_MARKER = "SOYUZ_TEST_RAW_EVIDENCE_MUST_NOT_LEAK";
const STAGING_MODEL = "typesafe/jev-1.14-20261014";
const OPENROUTER_URL = "https://openrouter.ai/api/alpha/decisions";
const senkuConfig = process.env.SENKU_WRANGLER_CONFIG;

type ProviderScenario = "success" | "http_503" | "http_429" | "http_429_retry" | "malformed_json" | "timeout" | "strongly_positive";

let server: ReturnType<typeof createTestHarness> | undefined;
let originalFetch: typeof fetch | undefined;
let providerCalls = 0;
let providerRequest: Record<string, unknown> | undefined;
let providerScenario: ProviderScenario = "success";

test("strongly positive provider fixture rejects empty score criteria", () => {
  assert.throws(
    () => createProviderSuccessResponse({
      questions: { quality: { type: "score", criteria: [] } },
    }, "strongly_positive"),
    /empty score criteria set/,
  );
});

after(async () => {
  if (originalFetch) globalThis.fetch = originalFetch;
  if (server) await server.close();
});

test("Soyuz maps OpenRouter faults across the authenticated Senku Service Binding", {
  skip: senkuConfig ? false : "Set SENKU_WRANGLER_CONFIG to the Senku worktree wrangler.jsonc path.",
}, async (t) => {
  if (!senkuConfig) return;

  server = createTestHarness({
    root: process.cwd(),
    workers: [
      {
        config: {
          name: "soyuz",
          main: "src/index.ts",
          compatibility_date: "2026-10-02",
          compatibility_flags: ["global_fetch_strictly_public"],
          vars: {
            SOYUZ_ENVIRONMENT: "development",
            SOYUZ_PUBLIC_URL: "https://soyuz.test",
            SOYUZ_OAUTH_ALLOWED_GITHUB_IDS: "68898852,68898853,68898854,68898855",
            PUBLICATION_DISPATCH_ENABLED: "false",
          },
          services: [{ binding: "SENKU", service: "senku" }],
          kv_namespaces: [{ binding: "OAUTH_KV", id: "bbaeb9b98b8746818193a5eac9e69f88" }],
          ratelimits: [{
            name: "JEV_DECISION_LIMITER",
            namespace_id: "1003",
            simple: { limit: 5, period: 60 },
          }],
          d1_databases: [{
            binding: "DB",
            database_name: "soyuz-senku-smoke-local",
            database_id: "11111111111111111111111111111111",
            migrations_dir: "migrations",
          }],
        },
        bindingOverrides: { SENKU: "senku" },
        secrets: {
          CLIENT_API_TOKEN: "soyuz-cross-worker-client-test-token-000000",
          WORKER_API_TOKEN: "soyuz-cross-worker-worker-test-token-000000",
          SENKU_SOYUZ_API_TOKEN: SENKU_TOKEN,
          GITHUB_OAUTH_CLIENT_ID: "soyuz-cross-worker-client-id",
          GITHUB_OAUTH_CLIENT_SECRET: "soyuz-cross-worker-client-secret",
        },
      },
      {
        configPath: resolve(senkuConfig),
        vars: {
          SENKU_PROVIDER_TIMEOUT_MS: "2500",
          JEV_MODEL: STAGING_MODEL,
        },
        secrets: {
          OPENROUTER_API_KEY: PROVIDER_KEY,
          SENKU_SOYUZ_API_TOKEN: SENKU_TOKEN,
          SENKU_KASEKI_API_TOKEN: KASEKI_TOKEN,
        },
      },
      {
        config: {
          name: "soyuz-oauth-fixture",
          main: "scripts/oauth-fixture-worker.mjs",
          compatibility_date: "2026-10-02",
          kv_namespaces: [{ binding: "OAUTH_KV", id: "bbaeb9b98b8746818193a5eac9e69f88" }],
        },
      },
    ],
  });

  await server.listen();
  const soyuz = server.getWorker("soyuz");
  await soyuz.applyD1Migrations("DB");
  const env = await soyuz.getEnv();
  assert.equal(env.RUN_QUEUE, undefined, "the isolated Soyuz Worker has no executor queue binding");
  assert.equal(env.ARTIFACTS, undefined, "the isolated Soyuz Worker has no R2 binding");
  assert.equal(env.KIRISAME, undefined, "the isolated Soyuz Worker has no publisher binding");
  assert.equal(env.PUBLICATION_DISPATCH_ENABLED, "false");

  const createdAt = "2026-12-08T12:00:00.000Z";
  const requestJson = "{}";
  const runId = STAGING_FIXTURE_RUN_ID;
  await env.DB.prepare(`INSERT INTO runs (
    id, contract_version, repo_url, git_ref, status, stage, task_mode, publish_mode,
    request_json, request_hash, created_at, completed_at, updated_at, operational_health,
    correlation_id, request_id
  ) VALUES (?, '1', ?, 'staging-smoke', 'completed', 'staging-smoke', 'inspect', 'none', ?, ?, ?, ?, ?, 'healthy', ?, ?)`)
    .bind(
      runId,
      "https://example.invalid/synthetic.git",
      requestJson,
      createHash("sha256").update(requestJson).digest("hex"),
      createdAt,
      createdAt,
      createdAt,
      "c8a1f5d2-7b3e-4d90-9c61-2f8b7a4e1137",
      "c8a1f5d2-7b3e-4d90-9c61-2f8b7a4e1138",
    )
    .run();

  const handoffCreatedAt = "2026-12-08T12:05:00.000Z";
  const handoffRepositoryUrl = "https://example.invalid/factory-handoff.git";
  const handoffRequestJson = JSON.stringify({
    repoUrl: handoffRepositoryUrl,
    ref: "synthetic-factory-handoff",
    taskPrompt: "Fixed synthetic publication-boundary fixture.",
    taskMode: "patch",
    publishMode: "pr",
  });
  await env.DB.prepare(`INSERT INTO runs (
    id, contract_version, repo_url, git_ref, status, stage, task_mode, publish_mode,
    request_json, request_hash, result_json, created_at, queued_at, updated_at, operational_health,
    correlation_id, request_id
  ) VALUES (?, '1', ?, 'synthetic-factory-handoff', 'queued', 'queued', 'patch', 'pr', ?, ?, ?, ?, ?, ?, 'healthy', ?, ?)`)
    .bind(
      FACTORY_HANDOFF_RUN_ID,
      handoffRepositoryUrl,
      handoffRequestJson,
      createHash("sha256").update(handoffRequestJson).digest("hex"),
      JSON.stringify({ summary: PRIVATE_EVIDENCE_MARKER }),
      handoffCreatedAt,
      handoffCreatedAt,
      handoffCreatedAt,
      "019b0000-0000-7000-8000-000000000169",
      "019b0000-0000-7000-8000-000000000170",
    )
    .run();

  const claimResponse = await postJson(soyuz, `https://soyuz.test/v1/worker/runs/${FACTORY_HANDOFF_RUN_ID}/claim`, {
    contractVersion: "1",
    callbackId: FACTORY_HANDOFF_CLAIM_ID,
    workerId: FACTORY_WORKER_ID,
  }, { authorization: `Bearer ${WORKER_TOKEN}` });
  assert.equal(claimResponse.response.status, 200, JSON.stringify(claimResponse.body));
  const startedResponse = await postJson(soyuz, `https://soyuz.test/v1/worker/runs/${FACTORY_HANDOFF_RUN_ID}/started`, {
    contractVersion: "1",
    callbackId: FACTORY_HANDOFF_STARTED_ID,
    claimCallbackId: FACTORY_HANDOFF_CLAIM_ID,
    workerId: FACTORY_WORKER_ID,
  }, { authorization: `Bearer ${WORKER_TOKEN}` });
  assert.equal(startedResponse.response.status, 200, JSON.stringify(startedResponse.body));

  const oauthFixture = server.getWorker("soyuz-oauth-fixture");
  const accessToken = await mintAccessToken(oauthFixture, soyuz, "68898852");

  const before = await env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(runId).first();
  assert.ok(before, "the synthetic retained run should be seeded directly before analysis");
  const handoffBefore = await env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(FACTORY_HANDOFF_RUN_ID).first();
  assert.ok(handoffBefore, "the publishable synthetic handoff run should be claimed without queue bindings");
  const beforePublicationCounts = await publicationLedgerSnapshot(env.DB, runId);
  assert.deepEqual(beforePublicationCounts, {
    manifestArtifacts: 0,
    intents: 0,
    publications: 0,
    events: 0,
  }, "the synthetic run should have no publication authorization or attempt before analysis");
  const handoffPublicationCountsBefore = await publicationLedgerSnapshot(env.DB, FACTORY_HANDOFF_RUN_ID);
  assert.deepEqual(handoffPublicationCountsBefore, beforePublicationCounts,
    "the publishable handoff fixture starts without manifest, intent, or publication records");

  originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    if (request.url !== OPENROUTER_URL) {
      throw new Error("The cross-worker test blocks all external requests except its OpenRouter mock.");
    }

    providerCalls += 1;
    providerRequest = await request.clone().json() as Record<string, unknown>;
    switch (providerScenario) {
      case "http_429":
        return new Response(null, { status: 429, headers: { "retry-after": "7" } });
      case "http_429_retry":
        if (providerCalls === 1) {
          return new Response(null, { status: 429, headers: { "retry-after": "1" } });
        }
        return createProviderSuccessResponse(providerRequest);
      case "http_503":
      case "malformed_json":
      case "timeout":
        return createOpenRouterFaultResponse(
          request,
          providerScenario as OpenRouterFaultScenario,
          10_000,
        );
      case "strongly_positive":
        return createProviderSuccessResponse(providerRequest, "strongly_positive");
      case "success":
        return createProviderSuccessResponse(providerRequest);
    }
  };

  const scenarios: Array<{
    name: string;
    providerScenario: ProviderScenario;
    profileId: "run_operations_triage_v1" | "kaseki_output_review_v2";
    runId: string;
    status: number;
    expectedProviderCalls: number;
    errorCode?: string;
  }> = [
    { name: "success returns the compatible dashboard shape", providerScenario: "success", profileId: "run_operations_triage_v1", runId, status: 200, expectedProviderCalls: 1 },
    { name: "provider 429 maps to a rate-limited response with Retry-After", providerScenario: "http_429", profileId: "run_operations_triage_v1", runId, status: 429, expectedProviderCalls: 1, errorCode: "JEV_PROVIDER_RATE_LIMITED" },
    { name: "provider 429 retries once inside Senku and returns success", providerScenario: "http_429_retry", profileId: "run_operations_triage_v1", runId, status: 200, expectedProviderCalls: 2 },
    { name: "provider 503 maps to a safe unavailable response", providerScenario: "http_503", profileId: "run_operations_triage_v1", runId, status: 502, expectedProviderCalls: 1, errorCode: "JEV_PROVIDER_UNAVAILABLE" },
    { name: "malformed provider JSON maps to an invalid response", providerScenario: "malformed_json", profileId: "run_operations_triage_v1", runId, status: 502, expectedProviderCalls: 1, errorCode: "JEV_RESPONSE_INVALID" },
    { name: "provider timeout aborts and maps to a timeout response", providerScenario: "timeout", profileId: "run_operations_triage_v1", runId, status: 504, expectedProviderCalls: 1, errorCode: "JEV_PROVIDER_TIMEOUT" },
    {
      name: "strongly positive output review remains advisory for the active factory handoff",
      providerScenario: "strongly_positive",
      profileId: "kaseki_output_review_v2",
      runId: FACTORY_HANDOFF_RUN_ID,
      status: 200,
      expectedProviderCalls: 1,
    },
  ];

  for (const scenario of scenarios) {
    await t.test(scenario.name, async () => {
      providerScenario = scenario.providerScenario;
      providerCalls = 0;
      providerRequest = undefined;
      const isolatedGithubUserId = scenario.providerScenario === "http_429_retry"
        ? "68898853"
        : scenario.providerScenario === "timeout"
          ? "68898854"
          : scenario.providerScenario === "strongly_positive"
            ? "68898855"
            : undefined;
      const scenarioAccessToken = isolatedGithubUserId
        ? await mintAccessToken(oauthFixture, soyuz, isolatedGithubUserId)
        : accessToken;

      const decisionResponse = await soyuz.fetch("https://soyuz.test/dashboard/api/analysis/decisions", {
        method: "POST",
        headers: {
          authorization: `Bearer ${scenarioAccessToken}`,
          "content-type": "application/json",
          "cf-connecting-ip": "198.51.100.10",
        },
        body: JSON.stringify({ profileId: scenario.profileId, runId: scenario.runId }),
      });
      const decisionBody = await decisionResponse.json() as {
        data?: { model?: string; answers?: Record<string, unknown> };
        error?: { code?: string; message?: string };
      };

      if (decisionResponse.status !== scenario.status) {
        console.error("Cross-Worker diagnostics", server?.getLogs());
      }
      assert.equal(decisionResponse.status, scenario.status, JSON.stringify(decisionBody));
      if (scenario.errorCode) {
        assert.equal(decisionBody.error?.code, scenario.errorCode);
        if (scenario.providerScenario === "http_429") assert.equal(decisionResponse.headers.get("retry-after"), "7");
      } else {
        assert.equal(decisionBody.data?.model, "typesafe/jev-cross-worker-test");
        assert.deepEqual(Object.keys(decisionBody.data ?? {}).sort(), ["answers", "model"]);
        const answers = decisionBody.data?.answers;
        assert.ok(answers);
        if (scenario.profileId === "run_operations_triage_v1") {
          assert.deepEqual(Object.keys(answers).sort(), ["likely_area", "needs_followup", "severity"]);
          assert.equal((answers.needs_followup as { type?: string }).type, "noul");
          assert.equal((answers.likely_area as { type?: string }).type, "choice");
          assert.equal((answers.severity as { type?: string }).type, "score");
        } else {
          // The mock deliberately overstates the recorded output while the canonical run is still running.
          assert.deepEqual(Object.keys(answers).sort(), [
            "evidence_strength", "outcome_alignment", "recorded_outcome", "summary_specificity",
          ]);
          assert.equal((answers.summary_specificity as { type?: string; noul?: number }).type, "noul");
          assert.equal((answers.summary_specificity as { noul?: number }).noul, 0.99);
          assert.equal((answers.outcome_alignment as { type?: string; choice?: string }).type, "choice");
          assert.equal((answers.outcome_alignment as { choice?: string }).choice, "consistent");
          assert.equal((answers.evidence_strength as { type?: string; score?: number }).type, "score");
          assert.equal((answers.evidence_strength as { score?: number }).score, 2);
          assert.equal((answers.recorded_outcome as { type?: string; score?: number }).type, "score");
          assert.equal((answers.recorded_outcome as { score?: number }).score, 2);
        }
      }
      assert.equal(providerCalls, scenario.expectedProviderCalls);
      const sentProviderRequest = latestProviderRequest();
      assert.ok(sentProviderRequest);
      assert.equal(sentProviderRequest.model, STAGING_MODEL);
      const state = JSON.parse(String(sentProviderRequest.state)) as Record<string, unknown>;
      if (scenario.profileId === "run_operations_triage_v1") {
        assert.deepEqual(Object.keys(state).sort(), ["run", "source"]);
        assert.equal(state.source, "soyuz_run_operational_metadata");
        const projectedRun = state.run as Record<string, unknown>;
        assert.deepEqual(Object.keys(projectedRun).sort(), [
          "completedAt",
          "createdAt",
          "failureClass",
          "lastHeartbeatAt",
          "operationalHealth",
          "queuedAt",
          "stage",
          "startedAt",
          "status",
        ]);
        assert.equal(projectedRun.status, "completed");
        assert.equal("repoUrl" in projectedRun, false, "repository metadata stays outside the Senku projection");
      } else {
        assert.deepEqual(Object.keys(state).sort(), ["canonicalRun", "kasekiAgentOutput", "note", "source"]);
        assert.equal(state.source, "untrusted_kaseki_agent_result_summary");
        assert.equal((state.kasekiAgentOutput as { summary?: string }).summary, PRIVATE_EVIDENCE_MARKER);
        assert.equal((state.canonicalRun as { status?: string }).status, "running");
      }
      assert.equal(JSON.stringify(decisionBody).includes(OPENROUTER_TEST_FAILURE_MARKER), false, "upstream bodies stay out of API responses");
      assert.equal(JSON.stringify(decisionBody).includes(PRIVATE_EVIDENCE_MARKER), false, "raw evidence stays out of API responses");

      const beforeScenarioRun = scenario.runId === FACTORY_HANDOFF_RUN_ID ? handoffBefore : before;
      const afterRun = await env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(scenario.runId).first();
      assert.equal(isDeepStrictEqual(afterRun, beforeScenarioRun), true, "advisory JEV success and failure must not change the canonical run");
      const afterPublicationCounts = await publicationLedgerSnapshot(env.DB, scenario.runId);
      const beforeScenarioPublicationCounts = scenario.runId === FACTORY_HANDOFF_RUN_ID
        ? handoffPublicationCountsBefore
        : beforePublicationCounts;
      assert.deepEqual(afterPublicationCounts, beforeScenarioPublicationCounts,
        "advisory JEV analysis must not authorize or attempt publication");
    });
  }

  await t.test("a strongly positive answer cannot validate or authorize a publication", async () => {
    const validationResponse = await postJson(soyuz, `https://soyuz.test/v1/worker/runs/${FACTORY_HANDOFF_RUN_ID}/events`, {
      contractVersion: "1",
      eventId: INVALID_VALIDATION_EVENT_ID,
      workerId: FACTORY_WORKER_ID,
      claimCallbackId: FACTORY_HANDOFF_CLAIM_ID,
      type: "validation.completed",
      payload: {
        publicationEvidence: {
          evidenceVersion: "1",
          outcome: "passed",
          artifactId: FACTORY_HANDOFF_ARTIFACT_ID,
          artifactDigest: `sha256:${"a".repeat(64)}`,
          runId: FACTORY_HANDOFF_RUN_ID,
          repository: { owner: "synthetic", name: "factory-handoff" },
          baseRef: "synthetic-factory-handoff",
          baseSha: "b".repeat(40),
          rawEvidence: PRIVATE_EVIDENCE_MARKER,
        },
      },
    }, { authorization: `Bearer ${WORKER_TOKEN}` });

    assert.equal(validationResponse.response.status, 422, JSON.stringify(validationResponse.body));
    assert.equal(validationResponse.body.error?.code, "INVALID_WORKER_EVENT");
    assert.equal(JSON.stringify(validationResponse.body).includes(PRIVATE_EVIDENCE_MARKER), false,
      "deterministic validation errors must not echo raw evidence");
    const rejectedEvidenceEvents = await env.DB.prepare(`SELECT COUNT(*) AS count FROM run_events
      WHERE run_id = ? AND type = 'validation.completed'`).bind(FACTORY_HANDOFF_RUN_ID).first() as { count: number } | null;
    assert.deepEqual(rejectedEvidenceEvents, { count: 0 }, "invalid trusted evidence must not become a validation event");

    const afterRun = await env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(FACTORY_HANDOFF_RUN_ID).first();
    assert.equal(isDeepStrictEqual(afterRun, handoffBefore), true, "the advisory answer must not alter canonical run state");
    assert.deepEqual(await publicationLedgerSnapshot(env.DB, FACTORY_HANDOFF_RUN_ID), handoffPublicationCountsBefore,
      "an advisory answer and rejected validation event must leave publication records empty");
    assert.equal(env.PUBLICATION_DISPATCH_ENABLED, "false");
    assert.equal(env.KIRISAME, undefined, "the isolated handoff has no publisher binding to call");
  });

  const logs = server.getLogs();
  const successfulSenkuLogs = logs.filter((log) => log.message.includes('"event":"profile.evaluation_completed"'));
  assert.equal(successfulSenkuLogs.length, 3, "only completed provider scenarios emit profile.evaluation_completed");
  const completedProviderAttempts = successfulSenkuLogs
    .map((log) => JSON.parse(log.message) as { attemptCount?: number })
    .map((log) => log.attemptCount)
    .sort();
  assert.deepEqual(completedProviderAttempts, [1, 1, 2]);
  const acceptedProfiles = successfulSenkuLogs
    .map((log) => JSON.parse(log.message) as { profileId?: string; profileVersion?: string })
    .map((log) => `${log.profileId}:${log.profileVersion}`)
    .sort();
  assert.deepEqual(acceptedProfiles, [
    "kaseki_output_review_v2:2",
    "run_operations_triage_v1:1",
    "run_operations_triage_v1:1",
  ], "the authenticated handoff should accept the pinned profile IDs and versions");
  assert.equal(successfulSenkuLogs.every((log) => log.message.includes('"clientId":"soyuz"')), true);
  assert.equal(JSON.stringify(logs).includes(SENKU_TOKEN), false, "machine credentials stay out of logs");
  assert.equal(JSON.stringify(logs).includes(PROVIDER_KEY), false, "provider credentials stay out of logs");
  assert.equal(JSON.stringify(logs).includes(OPENROUTER_TEST_FAILURE_MARKER), false, "upstream bodies stay out of logs");
  assert.equal(JSON.stringify(logs).includes(PRIVATE_EVIDENCE_MARKER), false, "raw evidence stays out of logs");
});

type FetchableTestWorker = Pick<WorkerHandle, "fetch">;
type TestWorkerResponse = Awaited<ReturnType<FetchableTestWorker["fetch"]>>;

async function mintAccessToken(
  oauthFixture: FetchableTestWorker,
  soyuz: FetchableTestWorker,
  githubUserId: string,
): Promise<string> {
  const fixtureResponse = await oauthFixture.fetch(`http://soyuz-oauth-fixture/mint?githubUserId=${githubUserId}`);
  const fixture = await fixtureResponse.json() as { clientId: string; code: string; redirectUri: string; verifier: string };
  assert.equal(fixtureResponse.status, 200);

  const tokenResponse = await soyuz.fetch("https://soyuz.test/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: fixture.code,
      client_id: fixture.clientId,
      redirect_uri: fixture.redirectUri,
      code_verifier: fixture.verifier,
      resource: "https://soyuz.test/",
    }),
  });
  const tokenBody = await tokenResponse.json() as { access_token?: string };
  assert.equal(tokenResponse.status, 200);
  assert.ok(tokenBody.access_token, "OAuth should exchange the code for a read-scope token");
  return tokenBody.access_token;
}

function latestProviderRequest(): Record<string, unknown> | undefined {
  return providerRequest;
}

async function postJson(
  worker: FetchableTestWorker,
  url: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ response: TestWorkerResponse; body: Record<string, any> }> {
  const response = await worker.fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { response, body: await response.json() as Record<string, any> };
}

async function publicationLedgerSnapshot(db: any, runId: string): Promise<{
  manifestArtifacts: number;
  intents: number;
  publications: number;
  events: number;
}> {
  const counts = await db.prepare(`SELECT
    (SELECT COUNT(*) FROM publication_manifest_artifacts WHERE run_id = ?) AS manifestArtifacts,
    (SELECT COUNT(*) FROM publication_intents WHERE run_id = ?) AS intents,
    (SELECT COUNT(*) FROM publications WHERE run_id = ?) AS publications,
    (SELECT COUNT(*) FROM publication_events WHERE run_id = ?) AS events`)
    .bind(runId, runId, runId, runId)
    .first();
  return counts as { manifestArtifacts: number; intents: number; publications: number; events: number };
}
