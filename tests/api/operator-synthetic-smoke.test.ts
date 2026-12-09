import { expect, it, vi } from "vitest";
import {
  handleRequest,
  mockSenku,
  SENKU_TOKEN,
  SOYUZ_OPERATOR_API_TEST_TOKEN,
  testEnv,
} from "../support/api-test-helpers";

const SMOKE_URL = "https://soyuz.test/v1/operator/synthetic/jev-smoke";
function enableFor(bindings: ReturnType<typeof testEnv>["bindings"], expiresAt = new Date(Date.now() + 60_000).toISOString()): void {
  bindings.SOYUZ_OPERATOR_API_TOKEN = SOYUZ_OPERATOR_API_TEST_TOKEN;
  bindings.SOYUZ_SYNTHETIC_SMOKE_ENABLED = "true";
  bindings.SOYUZ_SYNTHETIC_SMOKE_EXPIRES_AT = expiresAt;
}

function operatorRequest(url = SMOKE_URL, extra: RequestInit = {}): Request {
  return new Request(url, {
    method: "POST",
    headers: { authorization: `Bearer ${SOYUZ_OPERATOR_API_TEST_TOKEN}` },
    ...extra,
  });
}

it.each([
  ["unconfigured by default", { SOYUZ_SYNTHETIC_SMOKE_ENABLED: undefined, SOYUZ_SYNTHETIC_SMOKE_EXPIRES_AT: undefined }],
  ["disabled", { SOYUZ_SYNTHETIC_SMOKE_ENABLED: "false", SOYUZ_SYNTHETIC_SMOKE_EXPIRES_AT: new Date(Date.now() + 60_000).toISOString() }],
  ["missing expiry", { SOYUZ_SYNTHETIC_SMOKE_ENABLED: "true", SOYUZ_SYNTHETIC_SMOKE_EXPIRES_AT: undefined }],
  ["expired", { SOYUZ_SYNTHETIC_SMOKE_ENABLED: "true", SOYUZ_SYNTHETIC_SMOKE_EXPIRES_AT: "2020-01-01T00:00:00.000Z" }],
  ["expiry beyond maximum window", { SOYUZ_SYNTHETIC_SMOKE_ENABLED: "true", SOYUZ_SYNTHETIC_SMOKE_EXPIRES_AT: new Date(Date.now() + 6 * 60_000).toISOString() }],
] as const)("does not call Senku when activation is %s", async (_label, activation) => {
  const senku = mockSenku("run_operations_triage_v1");
  const { bindings, jevDecisionLimiter } = testEnv({ senku: senku.binding });
  bindings.SOYUZ_OPERATOR_API_TOKEN = SOYUZ_OPERATOR_API_TEST_TOKEN;
  Object.assign(bindings, activation);

  const response = await handleRequest(operatorRequest(), bindings);

  expect(response.status).toBe(404);
  expect(senku.fetch).not.toHaveBeenCalled();
  expect(jevDecisionLimiter.limit).not.toHaveBeenCalled();
});

it("requires the existing operator authentication before the Senku binding", async () => {
  const senku = mockSenku("run_operations_triage_v1");
  const { bindings, jevDecisionLimiter } = testEnv({ senku: senku.binding });
  enableFor(bindings);

  const response = await handleRequest(new Request(SMOKE_URL, { method: "POST" }), bindings);

  expect(response.status).toBe(401);
  expect(senku.fetch).not.toHaveBeenCalled();
  expect(jevDecisionLimiter.limit).not.toHaveBeenCalled();
});

it.each([
  ["query override", `${SMOKE_URL}?model=other`],
  ["body override", SMOKE_URL],
])("rejects caller supplied %s before Senku", async (label, url) => {
  const senku = mockSenku("run_operations_triage_v1");
  const { bindings, jevDecisionLimiter } = testEnv({ senku: senku.binding });
  enableFor(bindings);
  const request = operatorRequest(url, label === "body override" ? {
    headers: { authorization: `Bearer ${SOYUZ_OPERATOR_API_TEST_TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ profileId: "kaseki_output_review_v2", input: { prompt: "caller data" } }),
  } : {});

  const response = await handleRequest(request, bindings);

  expect(response.status).toBe(400);
  expect(senku.fetch).not.toHaveBeenCalled();
  expect(jevDecisionLimiter.limit).not.toHaveBeenCalled();
});

it("fails closed when the existing rate limiter rejects a repeat", async () => {
  const senku = mockSenku("run_operations_triage_v1");
  const { bindings, jevDecisionLimiter } = testEnv({ senku: senku.binding });
  enableFor(bindings);
  jevDecisionLimiter.limit.mockResolvedValue({ success: false });

  const response = await handleRequest(operatorRequest(), bindings);

  expect(response.status).toBe(429);
  expect(senku.fetch).not.toHaveBeenCalled();
});

it("sends the fixed nine-field fixture through the authenticated binding without production side-effect bindings", async () => {
  const senku = mockSenku("run_operations_triage_v1");
  const { bindings, send } = testEnv({ senku: senku.binding });
  enableFor(bindings);
  bindings.PUBLICATION_DISPATCH_ENABLED = "false";
  bindings.DB = undefined as unknown as typeof bindings.DB;
  bindings.RUN_QUEUE = undefined as unknown as typeof bindings.RUN_QUEUE;
  bindings.ARTIFACTS = undefined;
  bindings.KIRISAME = undefined;

  const response = await handleRequest(operatorRequest(), bindings);
  const body = await response.json() as Record<string, unknown>;
  const senkuRequest = senku.fetch.mock.calls[0]?.[0] as Request;
  const senkuEnvelope = await senkuRequest.json() as { schemaVersion: string; input: { run: Record<string, unknown> } };

  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(body).toMatchObject({
    status: "completed",
    profileId: "run_operations_triage_v1",
    profileVersion: "1",
    resolvedModel: "typesafe/jev-test",
    outcome: {
      needs_followup: { type: "noul" },
      likely_area: { type: "choice", choice: "execution" },
      severity: { type: "score", score: 1 },
    },
    usage: { input_tokens: 120, output_tokens: 80, cost: 0.002 },
  });
  expect(body.latencyMs).toEqual(expect.any(Number));
  expect(senkuRequest.url).toBe("https://service.example.invalid/v1/profiles/run_operations_triage_v1/evaluate");
  expect(senkuRequest.headers.get("authorization")).toBe(`Bearer ${SENKU_TOKEN}`);
  expect(senkuEnvelope).toEqual({
    schemaVersion: "1",
    input: { run: {
      status: "failed",
      stage: "validation",
      operationalHealth: "suspect_stalled",
      failureClass: "provider_failure",
      createdAt: "2026-11-08T12:00:00.000Z",
      queuedAt: "2026-11-08T12:00:01.000Z",
      startedAt: "2026-11-08T12:00:02.000Z",
      completedAt: "2026-11-08T12:00:03.000Z",
      lastHeartbeatAt: "2026-11-08T12:00:02.500Z",
    } },
  });
  expect(send).not.toHaveBeenCalled();
});

it("does not invoke Senku if the existing rate limiter is unavailable", async () => {
  const senku = mockSenku("run_operations_triage_v1");
  const { bindings, jevDecisionLimiter } = testEnv({ senku: senku.binding });
  enableFor(bindings);
  jevDecisionLimiter.limit.mockRejectedValue(new Error("local test failure"));

  const response = await handleRequest(operatorRequest(), bindings);

  expect(response.status).toBe(503);
  expect(senku.fetch).not.toHaveBeenCalled();
});

it("logs only a typed provider error outcome, without raw exception text", async () => {
  const { bindings } = testEnv();
  enableFor(bindings);
  const sensitiveDetail = "sensitive provider exception text";
  const failingFetch = vi.fn(async () => { throw new Error(sensitiveDetail); });
  bindings.SENKU = { fetch: failingFetch } as unknown as typeof bindings.SENKU;
  const log = vi.spyOn(console, "info").mockImplementation(() => {});

  const response = await handleRequest(operatorRequest(), bindings);
  const serializedEvent = log.mock.calls[0]?.[0] as string;

  expect(response.status).toBe(502);
  expect(failingFetch).toHaveBeenCalledOnce();
  expect(JSON.parse(serializedEvent)).toMatchObject({
    profileId: "run_operations_triage_v1",
    profileVersion: "1",
    outcome: { status: "error", code: "PROVIDER_UNAVAILABLE" },
    latencyMs: expect.any(Number),
  });
  expect(serializedEvent).not.toContain(sensitiveDetail);
  log.mockRestore();
});
