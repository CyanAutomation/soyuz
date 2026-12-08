import { describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { buildSenkuInput } from "../src/jev/analysis";
import { JEV_PROFILE_CONTRACTS, validatePinnedProfileVersion, type JevProfileId } from "../src/jev/profiles";
import { JEV_PROFILE_IDS } from "../src/jev/profile-ids";
import pinnedProfiles from "../src/jev/senku-profiles.v1.json";
import {
  requestSenkuDecision,
  requestSenkuDecisionViaRpc,
  SenkuDecisionError,
  SENKU_REQUEST_TIMEOUT_MS,
} from "../src/jev/senku-client";

const TOKEN = "senku-soyuz-test-token-value-long-enough";
const TRIAGE_INPUT = { run: {
  status: "failed",
  stage: "validation",
  operationalHealth: "suspect_stalled",
  failureClass: "provider_failure",
  createdAt: "2026-11-08T12:00:00.000Z",
  queuedAt: "2026-11-08T12:00:01.000Z",
  startedAt: "2026-11-08T12:00:02.000Z",
  completedAt: "2026-11-08T12:00:03.000Z",
  lastHeartbeatAt: "2026-11-08T12:00:02.500Z",
} };

const OUTPUT_REVIEW_INPUT = {
  canonicalRun: { status: "completed", failureClass: null, exitCode: 0, changedFileCount: 3 },
  summary: "Recorded bounded summary.",
};

function answerContractsFromSchema(schema: unknown): Record<string, unknown> {
  const output = schema as { properties?: Record<string, {
    properties?: Record<string, { const?: unknown; enum?: unknown; maximum?: unknown }>;
  }> };
  return Object.fromEntries(Object.entries(output.properties ?? {}).map(([id, answer]) => {
    const properties = answer.properties ?? {};
    const type = properties.type?.const;
    if (type === "noul") return [id, { type }];
    if (type === "choice") return [id, { type, choices: properties.choice?.enum }];
    if (type === "score") {
      const legendProperties = properties.legend as unknown as { properties?: Record<string, { const?: unknown }> };
      const legend = Object.entries(legendProperties.properties ?? {})
        .sort(([left], [right]) => Number(left) - Number(right)).map(([, item]) => item.const);
      return [id, { type, legend }];
    }
    throw new Error(`Unsupported pinned answer type for ${id}.`);
  }));
}

function validAnswers(profileId: JevProfileId): Record<string, unknown> {
  switch (profileId) {
    case "run_operations_triage_v1":
      return {
        needs_followup: { type: "noul", noul: 0.8, probabilities: { false: 0.2, true: 0.8 }, confidence: null },
        likely_area: {
          type: "choice", choice: "execution",
          probabilities: { execution: 0.8, control_plane: 0.1, unknown: 0.1 }, confidence: null,
        },
        severity: {
          type: "score", score: 1,
          legend: { "0": "Routine", "1": "Needs review", "2": "Urgent" },
          probabilities: { "0": 0.1, "1": 0.8, "2": 0.1 }, confidence: null,
        },
      };
    case "kaseki_output_review_v1":
    case "kaseki_output_review_v2": {
      const answers: Record<string, unknown> = {
        summary_specificity: { type: "noul", noul: 0.9, probabilities: { false: 0.1, true: 0.9 }, confidence: null },
        outcome_alignment: {
          type: "choice", choice: "consistent",
          probabilities: { consistent: 0.8, unclear: 0.1, inconsistent: 0.1 }, confidence: null,
        },
        evidence_strength: {
          type: "score", score: 1,
          legend: { "0": "Insufficient", "1": "Some concrete detail", "2": "Clear and specific" },
          probabilities: { "0": 0.1, "1": 0.8, "2": 0.1 }, confidence: null,
        },
      };
      if (profileId === "kaseki_output_review_v2") {
        answers.recorded_outcome = {
          type: "score", score: 2,
          legend: {
            "0": "Outcome unclear or unsuccessful",
            "1": "Partial or limited outcome evidence",
            "2": "Successful and clearly reported outcome",
          },
          probabilities: { "0": 0.05, "1": 0.1, "2": 0.85 }, confidence: 0.85,
        };
      }
      return answers;
    }
    case "run_retry_review_v1":
      return {
        recovery: {
          type: "choice", choice: "recovered",
          probabilities: { recovered: 0.8, partial: 0.1, not_recovered: 0.05, unclear: 0.05 }, confidence: null,
        },
        evidence_strength: {
          type: "score", score: 2,
          legend: { "0": "Insufficient", "1": "Some concrete detail", "2": "Clear and specific" },
          probabilities: { "0": 0.05, "1": 0.1, "2": 0.85 }, confidence: null,
        },
        needs_followup: { type: "noul", noul: 0.1, probabilities: { false: 0.9, true: 0.1 }, confidence: null },
      };
  }
}

function answerRecord(profileId: JevProfileId, key: string): Record<string, unknown> {
  return validAnswers(profileId)[key] as Record<string, unknown>;
}

function senkuResponse(profileId: JevProfileId, overrides: Record<string, unknown> = {}): Response {
  const answers = validAnswers(profileId);
  const payload = {
    schemaVersion: "1",
    requestId: "dec-00000000-0000-4000-8000-000000000001",
    status: "completed",
    profileId,
    profileVersion: JEV_PROFILE_CONTRACTS[profileId].version,
    provider: "jev",
    model: "typesafe/jev-test",
    answers,
    result: answers,
    durationMs: 9,
    attemptCount: 1,
    usage: { input_tokens: 120, output_tokens: 80, cost: 0.002 },
    ...overrides,
  };
  return new Response(JSON.stringify(payload), { headers: { "content-type": "application/json" } });
}

function environment(overrides: Partial<Env> = {}): Env {
  return {
    SENKU_SOYUZ_API_TOKEN: TOKEN,
    SENKU: { fetch: async () => senkuResponse("run_operations_triage_v1") } as unknown as Fetcher,
    ...overrides,
  } as Env;
}

describe("Soyuz to Senku decision client", () => {
  it("rejects unsupported pinned profile versions during contract construction", () => {
    expect(() => validatePinnedProfileVersion("run_operations_triage_v1", "3"))
      .toThrow(/unsupported version: 3/);
  });

  it("keeps Soyuz profile IDs and answer contracts aligned with the pinned artifact", () => {
    const allowedProfiles = pinnedProfiles.profiles.filter((profile) => profile.allowedClients.includes("soyuz"));
    expect(allowedProfiles.map((profile) => profile.id).sort()).toEqual([...JEV_PROFILE_IDS].sort());
    for (const profile of allowedProfiles) {
      expect(JEV_PROFILE_CONTRACTS[profile.id as JevProfileId].answers)
        .toEqual(answerContractsFromSchema(profile.outputSchema));
    }
  });

  it("preserves nullable output evidence, accepts exit code -1, and bounds recorded summaries", () => {
    const summary = "😀".repeat(2_001);
    const row = {
      status: "completed",
      failure_class: null,
      exit_code: -1,
      result_json: JSON.stringify({ summary, changedFileCount: 1_000_001, publishedUrl: "https://private.example.invalid" }),
    } as Parameters<typeof buildSenkuInput>[1];

    expect(buildSenkuInput("kaseki_output_review_v2", row)).toEqual({
      canonicalRun: { status: "completed", failureClass: null, exitCode: -1, changedFileCount: null },
      summary: "😀".repeat(2_000),
    });
  });

  it("[JEV-RETRY-INPUT-01] builds a bounded source/retry comparison without prompts, URLs, or artifacts", () => {
    const source = {
      status: "failed", failure_class: "validation_failure", exit_code: 1,
      result_json: JSON.stringify({ summary: "Original failure summary.", changedFileCount: 2, publishedUrl: "https://private.example.invalid" }),
      request_json: JSON.stringify({ taskPrompt: "private task prompt" }), repo_url: "https://private.example.invalid/repo",
    } as Parameters<typeof buildSenkuInput>[1];
    const retry = {
      status: "completed", failure_class: null, exit_code: 0,
      result_json: JSON.stringify({ summary: "Retry completed with checks passing.", changedFileCount: 3, artifact: "private artifact" }),
      request_json: JSON.stringify({ taskPrompt: "private retry prompt" }), repo_url: "https://private.example.invalid/repo",
    } as Parameters<typeof buildSenkuInput>[1];

    const input = buildSenkuInput("run_retry_review_v1", retry, source);
    expect(input).toEqual({
      retryComparison: {
        source: {
          status: "failed", failureClass: "validation_failure", exitCode: 1,
          changedFileCount: 2, summary: "Original failure summary.",
        },
        retry: {
          status: "completed", failureClass: null, exitCode: 0,
          changedFileCount: 3, summary: "Retry completed with checks passing.",
        },
      },
    });
    const serialized = JSON.stringify(input);
    expect(serialized).not.toContain("private task prompt");
    expect(serialized).not.toContain("private retry prompt");
    expect(serialized).not.toContain("private.example.invalid");
    expect(serialized).not.toContain("private artifact");
  });

  it("sends the versioned profile envelope and machine token through one binding call", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL) => senkuResponse("run_operations_triage_v1"));
    const binding = { fetch: fetchMock } as unknown as Fetcher;
    const result = await requestSenkuDecision(environment(), "run_operations_triage_v1", TRIAGE_INPUT, binding, undefined, "soyuz-request-42");

    expect(binding.fetch).toHaveBeenCalledTimes(1);
    const request = fetchMock.mock.calls[0]![0] as Request;
    expect(request.url).toBe("https://service.example.invalid/v1/profiles/run_operations_triage_v1/evaluate");
    expect(request.method).toBe("POST");
    expect(request.headers.get("authorization")).toBe("Bearer " + TOKEN);
    expect(request.headers.get("x-correlation-id")).toBe("soyuz-request-42");
    expect(Number(request.headers.get("x-senku-deadline-ms"))).toBeGreaterThan(Date.now());
    expect(JSON.parse(await request.clone().text())).toEqual({ schemaVersion: "1", input: TRIAGE_INPUT });
    expect(result).toMatchObject({
      model: "typesafe/jev-test",
      requestId: "dec-00000000-0000-4000-8000-000000000001",
      attemptCount: 1,
      usage: { input_tokens: 120, output_tokens: 80 },
    });
    expect(result.answers).toHaveProperty("needs_followup");
  });

  it("accepts additive envelope fields and reports more than one provider attempt", async () => {
    const binding = {
      fetch: vi.fn(async () => senkuResponse("run_operations_triage_v1", {
        attemptCount: 2,
        serverTiming: { providerAttempts: 2 },
      })),
    } as unknown as Fetcher;

    const result = await requestSenkuDecision(environment(), "run_operations_triage_v1", TRIAGE_INPUT, binding);

    expect(result.attemptCount).toBe(2);
  });

  it.each([
    { retryAfter: "7", seconds: 7 },
    { retryAfter: "0", seconds: 0 },
  ])("maps Senku rate limits to a 429 response with Retry-After $retryAfter metadata", async ({ retryAfter, seconds }) => {
    const binding = {
      fetch: vi.fn(async () => new Response(JSON.stringify({
        error: { code: "PROVIDER_RATE_LIMITED", message: "safe", requestId: "dec-00000000-0000-4000-8000-000000000002" },
      }), { status: 429, headers: { "content-type": "application/json", "retry-after": retryAfter } })),
    } as unknown as Fetcher;
    await expect(requestSenkuDecision(
      environment(), "run_operations_triage_v1", TRIAGE_INPUT, binding, undefined, "soyuz-rate-limit-9",
    )).rejects.toMatchObject({
      code: "PROVIDER_RATE_LIMITED", correlationId: "soyuz-rate-limit-9", retryAfterSeconds: seconds,
    });
  });

  it("uses the existing Soyuz output-review profile IDs and accepts nullable evidence and confidence", async () => {
    for (const profileId of ["kaseki_output_review_v1", "kaseki_output_review_v2"] as const) {
      const fetchMock = vi.fn(async (_input: RequestInfo | URL) => senkuResponse(profileId));
      const binding = { fetch: fetchMock } as unknown as Fetcher;
      const result = await requestSenkuDecision(environment(), profileId, OUTPUT_REVIEW_INPUT, binding);
      const request = fetchMock.mock.calls[0]![0] as Request;
      const body = JSON.parse(await request.clone().text()) as Record<string, unknown>;
      expect(request.url).toContain("/v1/profiles/" + profileId + "/evaluate");
      expect(body).toEqual({ schemaVersion: "1", input: OUTPUT_REVIEW_INPUT });
      expect(result.answers).toHaveProperty("outcome_alignment");
      expect(Object.keys(result.answers)).toHaveLength(profileId === "kaseki_output_review_v1" ? 3 : 4);
    }
  });

  it.each([
    [503, "NOT_CONFIGURED", "NOT_CONFIGURED"],
    [504, "PROVIDER_TIMEOUT", "PROVIDER_TIMEOUT"],
    [502, "PROVIDER_UNAVAILABLE", "PROVIDER_UNAVAILABLE"],
    [502, "INVALID_PROVIDER_RESPONSE", "INVALID_RESPONSE"],
    [400, "INVALID_REQUEST", "INVALID_REQUEST"],
  ])("maps Senku %i %s without exposing the response body", async (status, remoteCode, expectedCode) => {
    const binding = {
      fetch: vi.fn(async () => new Response(JSON.stringify({
        error: { code: remoteCode, message: "private raw error", requestId: "dec-00000000-0000-4000-8000-000000000002" },
      }), { status, headers: { "content-type": "application/json" } })),
    } as unknown as Fetcher;

    let caught: unknown;
    try {
      await requestSenkuDecision(environment(), "run_operations_triage_v1", TRIAGE_INPUT, binding);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SenkuDecisionError);
    expect(caught).toMatchObject({ code: expectedCode });
    expect((caught as Error).message).not.toContain("private raw error");
    expect(binding.fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["wrong schema", { schemaVersion: "2" }],
    ["wrong profile", { profileId: "kaseki_output_review_v1" }],
    ["wrong profile version", { profileVersion: "9" }],
    ["missing answer", { answers: {} }],
    ["unexpected answer", { answers: { ...validAnswers("run_operations_triage_v1"), extra: { type: "noul" } } }],
    ["invalid answer", { answers: { ...validAnswers("run_operations_triage_v1"), needs_followup: { type: "noul", noul: 1.1 } } }],
    ["invalid Noul probability total", { answers: { ...validAnswers("run_operations_triage_v1"), needs_followup: { type: "noul", noul: 0.8, probabilities: { false: 0.1, true: 0.8 }, confidence: null } } }],
    ["invalid choice label", { answers: { ...validAnswers("run_operations_triage_v1"), likely_area: { ...answerRecord("run_operations_triage_v1", "likely_area"), choice: "other" } } }],
    ["invalid score range", { answers: { ...validAnswers("run_operations_triage_v1"), severity: { ...answerRecord("run_operations_triage_v1", "severity"), score: 4 } } }],
    ["mismatched score legend", { answers: { ...validAnswers("run_operations_triage_v1"), severity: { ...answerRecord("run_operations_triage_v1", "severity"), legend: { "0": "Routine", "1": "Urgent", "2": "Needs review" } } } }],
    ["invalid confidence", { answers: { ...validAnswers("run_operations_triage_v1"), likely_area: { ...answerRecord("run_operations_triage_v1", "likely_area"), confidence: 2 } } }],
    ["wrong result", { result: {} }],
    ["invalid attempt count", { attemptCount: 0 }],
    ["invalid usage", { usage: { input_tokens: -1 } }],
    ["invalid output token count", { usage: { output_tokens: -1 } }],
    ["invalid total token count", { usage: { total_tokens: -1 } }],
    ["invalid cost", { usage: { cost: -1 } }],
    ["unexpected usage key", { usage: { provider_token: 1 } }],
    ["negative duration", { durationMs: -1 }],
    ["blank model name", { model: "   " }],
  ])("rejects malformed Senku response: %s", async (_name, overrides) => {
    const binding = { fetch: vi.fn(async () => senkuResponse("run_operations_triage_v1", overrides)) } as unknown as Fetcher;
    await expect(requestSenkuDecision(environment(), "run_operations_triage_v1", TRIAGE_INPUT, binding))
      .rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it.each([
    ["valid correlation ID", "dec-00000000-0000-4000-8000-000000000003", "dec-00000000-0000-4000-8000-000000000003"],
    ["invalid correlation ID", "upstream-private-id", undefined],
  ])("only returns a safe correlation ID for malformed responses with a %s", async (_case, requestId, expectedRequestId) => {
    const binding = {
      fetch: vi.fn(async () => senkuResponse("run_operations_triage_v1", { requestId, answers: {} })),
    } as unknown as Fetcher;

    await expect(requestSenkuDecision(environment(), "run_operations_triage_v1", TRIAGE_INPUT, binding))
      .rejects.toMatchObject({ code: "INVALID_RESPONSE", senkuRequestId: expectedRequestId });
  });

  it("handles invalid JSON and oversized responses", async () => {
    const invalidJson = { fetch: vi.fn(async () => new Response("{", { headers: { "content-type": "application/json" } })) } as unknown as Fetcher;
    await expect(requestSenkuDecision(environment(), "run_operations_triage_v1", TRIAGE_INPUT, invalidJson))
      .rejects.toMatchObject({ code: "INVALID_RESPONSE" });

    const oversized = { fetch: vi.fn(async () => new Response(" ".repeat(64 * 1024 + 1), { headers: { "content-type": "application/json" } })) } as unknown as Fetcher;
    await expect(requestSenkuDecision(environment(), "run_operations_triage_v1", TRIAGE_INPUT, oversized))
      .rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("fails safely for a missing binding, missing token, service outage, and timeout", async () => {
    await expect(requestSenkuDecision(environment({ SENKU: undefined }), "run_operations_triage_v1", TRIAGE_INPUT))
      .rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    await expect(requestSenkuDecision(environment({ SENKU_SOYUZ_API_TOKEN: undefined }), "run_operations_triage_v1", TRIAGE_INPUT))
      .rejects.toMatchObject({ code: "NOT_CONFIGURED" });

    const unavailable = { fetch: vi.fn(async () => { throw new Error("private binding error"); }) } as unknown as Fetcher;
    await expect(requestSenkuDecision(environment(), "run_operations_triage_v1", TRIAGE_INPUT, unavailable))
      .rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(unavailable.fetch).toHaveBeenCalledTimes(1);

    const timeout = {
      fetch: vi.fn((request: Request) => new Promise<Response>((_resolve, reject) => {
        request.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      })),
    } as unknown as Fetcher;
    await expect(requestSenkuDecision(environment(), "run_operations_triage_v1", TRIAGE_INPUT, timeout, 5))
      .rejects.toMatchObject({ code: "PROVIDER_TIMEOUT" });
    expect(SENKU_REQUEST_TIMEOUT_MS).toBeGreaterThan(30_000);
  });

  it("sends a bounded retry evaluation through the explicit RPC binding without a token or caller identity", async () => {
    const response = await senkuResponse("run_retry_review_v1").json();
    const binding = {
      evaluateProfile: vi.fn(async (_request: Record<string, unknown>) => ({ status: 200, body: response })),
    };
    const input = { retryComparison: { source: { status: "failed" }, retry: { status: "completed" } } };

    const result = await requestSenkuDecisionViaRpc(
      binding as never,
      "run_retry_review_v1",
      input,
      100,
      "dec-00000000-0000-4000-8000-000000000003",
    );

    expect(result.answers).toEqual(validAnswers("run_retry_review_v1"));
    expect(binding.evaluateProfile).toHaveBeenCalledTimes(1);
    const call = binding.evaluateProfile.mock.calls[0]?.[0];
    expect(call).toEqual({
      schemaVersion: "1",
      profileId: "run_retry_review_v1",
      input,
      correlationId: "dec-00000000-0000-4000-8000-000000000003",
      deadlineAtMs: expect.any(Number),
    });
    expect(call).not.toHaveProperty("callerId");
    expect(JSON.stringify(call)).not.toContain(TOKEN);
  });

  it("does not fall back when the RPC binding is missing, times out, or returns invalid output", async () => {
    await expect(requestSenkuDecisionViaRpc(undefined as never, "run_retry_review_v1", {}, 5))
      .rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });

    const oversizedRequest = { evaluateProfile: vi.fn(async () => ({ status: 200, body: {} })) };
    await expect(requestSenkuDecisionViaRpc(oversizedRequest as never, "run_retry_review_v1", {
      evidence: "x".repeat(128 * 1024),
    }, 100))
      .rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(oversizedRequest.evaluateProfile).not.toHaveBeenCalled();

    const timeout = { evaluateProfile: vi.fn(() => new Promise<never>(() => undefined)) };
    await expect(requestSenkuDecisionViaRpc(timeout as never, "run_retry_review_v1", {}, 5))
      .rejects.toMatchObject({ code: "PROVIDER_TIMEOUT" });
    expect(timeout.evaluateProfile).toHaveBeenCalledTimes(1);

    const invalid = { evaluateProfile: vi.fn(async () => ({ status: 200, body: { answers: {} } })) };
    await expect(requestSenkuDecisionViaRpc(invalid as never, "run_retry_review_v1", {}, 100))
      .rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    expect(invalid.evaluateProfile).toHaveBeenCalledTimes(1);

    const oversizedResponse = {
      evaluateProfile: vi.fn(async () => ({ status: 200, body: { response: "x".repeat(64 * 1024) } })),
    };
    await expect(requestSenkuDecisionViaRpc(oversizedResponse as never, "run_retry_review_v1", {}, 100))
      .rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    expect(oversizedResponse.evaluateProfile).toHaveBeenCalledTimes(1);
  });

  it("preserves a SenkuDecisionError thrown by the RPC binding", async () => {
    const bindingError = new SenkuDecisionError("INVALID_REQUEST", undefined, "rpc-binding-error");
    const binding = { evaluateProfile: vi.fn(async () => { throw bindingError; }) };

    await expect(requestSenkuDecisionViaRpc(
      binding,
      "run_retry_review_v1",
      {},
      100,
    )).rejects.toBe(bindingError);
  });

  it("counts the complete RPC envelope against the request size limit", async () => {
    const maxRequestBytes = 128 * 1024;
    const profileId = "run_retry_review_v1";
    const correlationId = "rpc-envelope-size-".repeat(8);
    const envelopeBytes = (input: Record<string, unknown>) => new TextEncoder().encode(JSON.stringify({
      schemaVersion: "1",
      profileId,
      input,
      correlationId,
      deadlineAtMs: 1_800_000_000_000,
    })).byteLength;
    let low = 0;
    let high = maxRequestBytes;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      const candidate = { evidence: "x".repeat(middle) };
      const inputOnlyBytes = new TextEncoder().encode(JSON.stringify({ schemaVersion: "1", input: candidate })).byteLength;
      if (inputOnlyBytes <= maxRequestBytes) low = middle;
      else high = middle - 1;
    }
    const input = { evidence: "x".repeat(low) };
    const inputOnlyBytes = new TextEncoder().encode(JSON.stringify({ schemaVersion: "1", input })).byteLength;
    expect(inputOnlyBytes).toBeLessThanOrEqual(maxRequestBytes);
    expect(envelopeBytes(input)).toBeGreaterThan(maxRequestBytes);

    const binding = { evaluateProfile: vi.fn(async () => ({ status: 200, body: {} })) };
    await expect(requestSenkuDecisionViaRpc(
      binding,
      profileId,
      input,
      100,
      correlationId,
    )).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(binding.evaluateProfile).not.toHaveBeenCalled();
  });

  it("classifies a timeout while reading the Senku response body", async () => {
    const timeout = {
      fetch: vi.fn((request: Request) => Promise.resolve(new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          request.signal.addEventListener("abort", () => controller.error(new Error("aborted")), { once: true });
        },
      }), { headers: { "content-type": "application/json" } }))),
    } as unknown as Fetcher;

    await expect(requestSenkuDecision(environment(), "run_operations_triage_v1", TRIAGE_INPUT, timeout, 5))
      .rejects.toMatchObject({ code: "PROVIDER_TIMEOUT" });
  });
});
