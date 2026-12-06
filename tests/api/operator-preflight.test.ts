import { expect, it, vi } from "vitest";
import { handleRequest, KIRISAME_API_TEST_KEY, SOYUZ_OPERATOR_API_TEST_TOKEN, testEnv } from "../support/api-test-helpers";

const PREFLIGHT_URL = "https://soyuz.test/v1/operator/kirisame/preflight";

it("requires the separate operator token and never invokes publication", async () => {
  const { bindings } = testEnv();
  const verifyCanaryAuthorization = vi.fn(async () => ({ status: "verified", repository: "CyanAutomation/testacoda" }));
  const publish = vi.fn(async () => ({ outcome: "published" }));
  bindings.SOYUZ_OPERATOR_API_TOKEN = SOYUZ_OPERATOR_API_TEST_TOKEN;
  bindings.KIRISAME = { publish, verifyCanaryAuthorization };

  const missing = await handleRequest(new Request(PREFLIGHT_URL, { method: "POST" }), bindings);
  const incorrect = await handleRequest(new Request(PREFLIGHT_URL, {
    method: "POST", headers: { authorization: "Bearer incorrect-operator-token-value" },
  }), bindings);
  const authorized = await handleRequest(new Request(PREFLIGHT_URL, {
    method: "POST", headers: { authorization: `Bearer ${SOYUZ_OPERATOR_API_TEST_TOKEN}` },
  }), bindings);

  expect(missing.status).toBe(401);
  expect(incorrect.status).toBe(401);
  expect(authorized.status).toBe(200);
  const authorizedBody = await authorized.text();
  expect(JSON.parse(authorizedBody)).toMatchObject({ status: "verified", repository: "CyanAutomation/testacoda" });
  expect(verifyCanaryAuthorization).toHaveBeenCalledWith("soyuz", KIRISAME_API_TEST_KEY);
  expect(publish).not.toHaveBeenCalled();
  expect(authorizedBody).not.toContain(KIRISAME_API_TEST_KEY);
  expect(authorizedBody).not.toContain(SOYUZ_OPERATOR_API_TEST_TOKEN);
});

it.each([
  "CyanAutomation/somatic",
  "CyanAutomation/other",
])("rejects a stale or mismatched Kirisame destination: %s", async (repository) => {
  const { bindings } = testEnv();
  const verifyCanaryAuthorization = vi.fn(async () => ({ status: "verified", repository }));
  const publish = vi.fn(async () => ({ outcome: "pr_published" }));
  bindings.SOYUZ_OPERATOR_API_TOKEN = SOYUZ_OPERATOR_API_TEST_TOKEN;
  bindings.KIRISAME = { publish, verifyCanaryAuthorization };

  const response = await handleRequest(new Request(PREFLIGHT_URL, {
    method: "POST", headers: { authorization: `Bearer ${SOYUZ_OPERATOR_API_TEST_TOKEN}` },
  }), bindings);
  const body = await response.text();

  expect(response.status).toBe(503);
  expect(JSON.parse(body)).toMatchObject({ status: "unavailable", code: "PREFLIGHT_TARGET_MISMATCH" });
  expect(body).not.toContain(repository);
  expect(verifyCanaryAuthorization).toHaveBeenCalledOnce();
  expect(publish).not.toHaveBeenCalled();
});

it("returns only sanitized failure details and fails closed without the private binding", async () => {
  const { bindings } = testEnv();
  const verifyCanaryAuthorization = vi.fn(async () => ({
    status: "rejected", code: "UNAUTHORIZED_CALLER", failureStage: "caller_authentication",
    message: "Do not expose this message or secret.", apiKey: KIRISAME_API_TEST_KEY,
  }));
  bindings.SOYUZ_OPERATOR_API_TOKEN = SOYUZ_OPERATOR_API_TEST_TOKEN;
  bindings.KIRISAME = { publish: vi.fn(async () => ({})), verifyCanaryAuthorization };
  const headers = { authorization: `Bearer ${SOYUZ_OPERATOR_API_TEST_TOKEN}` };

  const rejected = await handleRequest(new Request(PREFLIGHT_URL, { method: "POST", headers }), bindings);
  bindings.KIRISAME = undefined;
  const unavailable = await handleRequest(new Request(PREFLIGHT_URL, { method: "POST", headers }), bindings);

  expect(rejected.status).toBe(503);
  const rejectedBody = await rejected.text();
  expect(JSON.parse(rejectedBody)).toMatchObject({ status: "rejected", code: "UNAUTHORIZED_CALLER", failureStage: "caller_authentication" });
  expect(rejectedBody).not.toContain(KIRISAME_API_TEST_KEY);
  expect(unavailable.status).toBe(503);
  expect(verifyCanaryAuthorization).toHaveBeenCalledTimes(1);
});

it.each(["WORKER_API_TOKEN", "KIRISAME_API_KEY", "SENKU_SOYUZ_API_TOKEN"] as const)(
  "rejects an operator token shared with %s", async (credential) => {
  const { bindings } = testEnv();
  const verifyCanaryAuthorization = vi.fn(async () => ({ status: "verified", repository: "CyanAutomation/testacoda" }));
  bindings.SOYUZ_OPERATOR_API_TOKEN = bindings[credential]!;
  bindings.KIRISAME = { publish: vi.fn(async () => ({})), verifyCanaryAuthorization };

  const response = await handleRequest(new Request(PREFLIGHT_URL, {
    method: "POST", headers: { authorization: `Bearer ${bindings[credential]}` },
  }), bindings);

  expect(response.status).toBe(503);
  expect(verifyCanaryAuthorization).not.toHaveBeenCalled();
  },
);
