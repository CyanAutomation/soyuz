import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { connect } from "node:net";
import { createTestHarness } from "wrangler";

const OPERATOR_TOKEN = "soyuz-operator-http-test-token-000000";
const SENKU_TOKEN = "soyuz-senku-http-test-token-000000";
const SMOKE_PATH = "/v1/operator/synthetic/jev-smoke";
const HTTP_TIMEOUT_MS = 5_000;

type HttpResponse = { status: number; headers: Map<string, string>; body: string };
type RawRequest = { path?: string; headers?: string[]; body?: string; keepRequestOpen?: boolean };

let server: ReturnType<typeof createTestHarness> | undefined;
let listenerUrl: URL;
let mockSenku: ReturnType<ReturnType<typeof createTestHarness>["getWorker"]>;

before(async () => {
  server = createTestHarness({
    root: process.cwd(),
    workers: [
      {
        configPath: "tests/fixtures/operator-synthetic-smoke-http.wrangler.jsonc",
        vars: {
          SOYUZ_SYNTHETIC_SMOKE_ENABLED: "true",
          SOYUZ_SYNTHETIC_SMOKE_EXPIRES_AT: new Date(Date.now() + 60_000).toISOString(),
          PUBLICATION_DISPATCH_ENABLED: "false",
        },
        secrets: {
          SOYUZ_OPERATOR_API_TOKEN: OPERATOR_TOKEN,
          SENKU_SOYUZ_API_TOKEN: SENKU_TOKEN,
        },
        bindingOverrides: { SENKU: "senku-mock" },
      },
      { configPath: "tests/fixtures/operator-synthetic-smoke-senku.wrangler.jsonc" },
    ],
  });
  ({ url: listenerUrl } = await server.listen());
  mockSenku = server.getWorker("senku-mock");
});

after(async () => {
  if (server) await server.close();
});

test("real Worker HTTP listener handles empty framing and rejects all other inputs before Senku", async (t) => {
  const accepted: Array<{ name: string; headers?: string[]; body?: string }> = [
    { name: "unframed bodyless POST" },
    { name: "Content-Length: 0", headers: ["Content-Length: 0"] },
    { name: "empty chunked POST", headers: ["Transfer-Encoding: chunked"], body: "0\r\n\r\n" },
  ];

  for (const scenario of accepted) {
    await t.test(`accepts ${scenario.name} exactly once`, async () => {
      const beforeCalls = await senkuCalls();
      const response = await rawRequest({ headers: scenario.headers, body: scenario.body });
      assert.equal(response.status, 200, response.body);
      assert.equal(await senkuCalls(), beforeCalls + 1);
    });
  }

  const rejected: Array<{ name: string; request: RawRequest }> = [
    {
      name: "one-byte body",
      request: { headers: ["Content-Length: 1"], body: "x" },
    },
    {
      name: "non-empty chunked body",
      request: { headers: ["Transfer-Encoding: chunked"], body: "1\r\nx\r\n0\r\n\r\n" },
    },
    {
      name: "query parameter",
      request: { path: `${SMOKE_PATH}?model=other` },
    },
    {
      name: "invalid operator auth",
      request: { headers: ["Authorization: Bearer invalid-token"], keepRequestOpen: true },
    },
    {
      name: "stalled chunked body",
      request: { headers: ["Transfer-Encoding: chunked"], keepRequestOpen: true },
    },
  ];

  for (const scenario of rejected) {
    await t.test(`rejects ${scenario.name} without calling Senku`, async () => {
      const beforeCalls = await senkuCalls();
      const response = await rawRequest(scenario.request);
      assert.equal(response.status, scenario.name === "invalid operator auth" ? 401 : 400, response.body);
      assert.equal(await senkuCalls(), beforeCalls);
    });
  }
});

async function senkuCalls(): Promise<number> {
  const response = await mockSenku.fetch("https://senku-mock/__test/calls");
  return Number(await response.text());
}

function rawRequest(options: RawRequest = {}): Promise<HttpResponse> {
  const socket = connect(Number(listenerUrl.port), listenerUrl.hostname);
  const path = options.path ?? SMOKE_PATH;
  const extraHeaders = options.headers ?? [];
  const hasAuthorizationOverride = extraHeaders.some(
    (header) => header.split(":", 1)[0]?.trim().toLowerCase() === "authorization",
  );
  const headers = [
    `Host: ${listenerUrl.host}`,
    "Connection: close",
    ...(hasAuthorizationOverride ? [] : [`Authorization: Bearer ${OPERATOR_TOKEN}`]),
    ...extraHeaders,
  ];
  const request = [`POST ${path} HTTP/1.1`, ...headers, "", ""].join("\r\n") + (options.body ?? "");

  return new Promise((resolve, reject) => {
    let received = Buffer.alloc(0);
    let settled = false;
    const timer = setTimeout(() => finish(new Error("Timed out waiting for the Worker HTTP response.")), HTTP_TIMEOUT_MS);

    const finish = (error?: Error, response?: HttpResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error);
      else if (response) resolve(response);
      else reject(new Error("Worker closed the connection before returning an HTTP response."));
    };

    socket.once("connect", () => {
      socket.write(request);
      if (!options.keepRequestOpen) socket.end();
    });
    socket.on("data", (chunk) => {
      received = Buffer.concat([received, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
      const response = parseHttpResponse(received);
      if (response) finish(undefined, response);
    });
    socket.once("error", (error) => finish(error));
    socket.once("close", () => {
      if (!settled) finish(undefined, parseHttpResponse(received));
    });
  });
}

function parseHttpResponse(data: Buffer): HttpResponse | undefined {
  const separator = data.indexOf("\r\n\r\n");
  if (separator < 0) return undefined;
  const lines = data.subarray(0, separator).toString("latin1").split("\r\n");
  const status = Number(lines[0]?.split(" ")[1]);
  if (!Number.isInteger(status)) return undefined;
  const headers = new Map<string, string>();
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon > 0) headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  const bodyStart = separator + 4;
  const contentLength = Number(headers.get("content-length"));
  if (Number.isFinite(contentLength) && data.byteLength < bodyStart + contentLength) return undefined;
  return { status, headers, body: data.subarray(bodyStart, bodyStart + (contentLength || 0)).toString("utf8") };
}
