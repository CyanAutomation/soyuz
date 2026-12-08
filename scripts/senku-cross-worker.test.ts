import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { resolve } from "node:path";
import { createTestHarness, type WorkerHandle } from "wrangler";
import { createOpenRouterFaultResponse, OPENROUTER_TEST_FAILURE_MARKER, type OpenRouterFaultScenario } from "./test-support/provider-faults.ts";

const SENKU_TOKEN = "senku-soyuz-cross-worker-test-token-000000";
const KASEKI_TOKEN = "senku-kaseki-cross-worker-test-token-000000";
const PROVIDER_KEY = "synthetic-openrouter-test-key";
const STAGING_FIXTURE_RUN_ID = "c8a1f5d2-7b3e-4d90-9c61-2f8b7a4e1136";
const STAGING_MODEL = "typesafe/jev-1.14-20261014";
const OPENROUTER_URL = "https://openrouter.ai/api/alpha/decisions";
const senkuConfig = process.env.SENKU_WRANGLER_CONFIG;

type ProviderScenario = "success" | "http_503" | "http_429" | "http_429_retry" | "malformed_json" | "timeout";

let server: ReturnType<typeof createTestHarness> | undefined;
let originalFetch: typeof fetch | undefined;
let providerCalls = 0;
let providerRequest: Record<string, unknown> | undefined;
let providerScenario: ProviderScenario = "success";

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
            SOYUZ_OAUTH_ALLOWED_GITHUB_IDS: "68898852,68898853,68898854",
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
        vars: {
          SOYUZ_ENVIRONMENT: "development",
          SOYUZ_PUBLIC_URL: "https://soyuz.test",
          SOYUZ_OAUTH_ALLOWED_GITHUB_IDS: "68898852,68898853,68898854",
          PUBLICATION_DISPATCH_ENABLED: "false",
        },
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

  const oauthFixture = server.getWorker("soyuz-oauth-fixture");
  const accessToken = await mintAccessToken(oauthFixture, soyuz, "68898852");

  const before = await env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(runId).first();
  assert.ok(before, "the synthetic retained run should be seeded directly before analysis");
  const publicationCountsQuery = `SELECT
    (SELECT COUNT(*) FROM publication_manifest_artifacts WHERE run_id = ?) AS manifestArtifacts,
    (SELECT COUNT(*) FROM publication_intents WHERE run_id = ?) AS intents,
    (SELECT COUNT(*) FROM publications WHERE run_id = ?) AS publications,
    (SELECT COUNT(*) FROM publication_events WHERE run_id = ?) AS events`;
  const beforePublicationCounts = await env.DB.prepare(publicationCountsQuery)
    .bind(runId, runId, runId, runId)
    .first();
  assert.deepEqual(beforePublicationCounts, {
    manifestArtifacts: 0,
    intents: 0,
    publications: 0,
    events: 0,
  }, "the synthetic run should have no publication authorization or attempt before analysis");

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
      case "success":
        return createProviderSuccessResponse(providerRequest);
    }
  };

  const scenarios: Array<{
    name: string;
    providerScenario: ProviderScenario;
    status: number;
    expectedProviderCalls: number;
    errorCode?: string;
  }> = [
    { name: "success returns the compatible dashboard shape", providerScenario: "success", status: 200, expectedProviderCalls: 1 },
    { name: "provider 429 maps to a rate-limited response with Retry-After", providerScenario: "http_429", status: 429, expectedProviderCalls: 1, errorCode: "JEV_PROVIDER_RATE_LIMITED" },
    { name: "provider 429 retries once inside Senku and returns success", providerScenario: "http_429_retry", status: 200, expectedProviderCalls: 2 },
    { name: "provider 503 maps to a safe unavailable response", providerScenario: "http_503", status: 502, expectedProviderCalls: 1, errorCode: "JEV_PROVIDER_UNAVAILABLE" },
    { name: "malformed provider JSON maps to an invalid response", providerScenario: "malformed_json", status: 502, expectedProviderCalls: 1, errorCode: "JEV_RESPONSE_INVALID" },
    { name: "provider timeout aborts and maps to a timeout response", providerScenario: "timeout", status: 504, expectedProviderCalls: 1, errorCode: "JEV_PROVIDER_TIMEOUT" },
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
        body: JSON.stringify({ profileId: "run_operations_triage_v1", runId }),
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
        assert.deepEqual(Object.keys(answers).sort(), ["likely_area", "needs_followup", "severity"]);
        assert.equal((answers.needs_followup as { type?: string }).type, "noul");
        assert.equal((answers.likely_area as { type?: string }).type, "choice");
        assert.equal((answers.severity as { type?: string }).type, "score");
      }
      assert.equal(providerCalls, scenario.expectedProviderCalls);
      const sentProviderRequest = latestProviderRequest();
      assert.ok(sentProviderRequest);
      assert.equal(sentProviderRequest.model, STAGING_MODEL);
      const state = JSON.parse(String(sentProviderRequest.state)) as Record<string, unknown>;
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
      assert.equal(JSON.stringify(decisionBody).includes(OPENROUTER_TEST_FAILURE_MARKER), false, "upstream bodies stay out of API responses");

      const afterRun = await env.DB.prepare("SELECT * FROM runs WHERE id = ?").bind(runId).first();
      assert.equal(isDeepStrictEqual(afterRun, before), true, "advisory JEV success and failure must not change the canonical run");
      const afterPublicationCounts = await env.DB.prepare(publicationCountsQuery)
        .bind(runId, runId, runId, runId)
        .first();
      assert.deepEqual(afterPublicationCounts, beforePublicationCounts, "advisory JEV analysis must not authorize or attempt publication");
    });
  }

  const logs = server.getLogs();
  const successfulSenkuLogs = logs.filter((log) => log.message.includes('"event":"profile.evaluation_completed"'));
  assert.equal(successfulSenkuLogs.length, 2, "only completed provider scenarios emit profile.evaluation_completed");
  const completedProviderAttempts = successfulSenkuLogs
    .map((log) => JSON.parse(log.message) as { attemptCount?: number })
    .map((log) => log.attemptCount)
    .sort();
  assert.deepEqual(completedProviderAttempts, [1, 2]);
  assert.equal(successfulSenkuLogs.every((log) => log.message.includes('"clientId":"soyuz"')), true);
  assert.equal(JSON.stringify(logs).includes(SENKU_TOKEN), false, "machine credentials stay out of logs");
  assert.equal(JSON.stringify(logs).includes(PROVIDER_KEY), false, "provider credentials stay out of logs");
  assert.equal(JSON.stringify(logs).includes(OPENROUTER_TEST_FAILURE_MARKER), false, "upstream bodies stay out of logs");
});

type FetchableTestWorker = Pick<WorkerHandle, "fetch">;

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

function createProviderSuccessResponse(providerRequest: Record<string, unknown> | undefined): Response {
  assert.ok(providerRequest);
  const questions = providerRequest.questions as Record<string, Record<string, unknown>>;
  const answers: Record<string, unknown> = {};
  for (const [key, question] of Object.entries(questions)) {
    if (question.type === "noul") {
      answers[key] = { type: "noul", noul: 0.8 };
    } else if (question.type === "choice") {
      const choices = Object.keys(question.criteria as Record<string, unknown>);
      answers[key] = {
        type: "choice",
        choice: choices[0],
        probabilities: Object.fromEntries(choices.map((choice, index) => [choice, index === 0 ? 1 : 0])),
        confidence: null,
      };
    } else {
      const criteria = question.criteria as unknown[];
      const scoreKeys = criteria.map((_criterion, index) => String(index));
      answers[key] = {
        type: "score",
        score: 0,
        legend: Object.fromEntries(criteria.map((criterion, index) => [String(index), criterion])),
        probabilities: Object.fromEntries(scoreKeys.map((score, index) => [score, index === 0 ? 1 : 0])),
        confidence: null,
      };
    }
  }
  return new Response(JSON.stringify({ model: "typesafe/jev-cross-worker-test", answers, usage: { input_tokens: 10, output_tokens: 5 } }), {
    headers: { "content-type": "application/json" },
  });
}
