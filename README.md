[![CI and deploy](https://github.com/CyanAutomation/soyuz/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/CyanAutomation/soyuz/actions/workflows/ci.yml) [![CodeQL](https://github.com/CyanAutomation/soyuz/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/CyanAutomation/soyuz/actions/workflows/codeql.yml)

# Soyuz

Soyuz is the Cloudflare control plane for Kaseki. It accepts authenticated run requests, persists canonical run state in D1, publishes versioned jobs to Cloudflare Queues, and records callbacks from Kaseki execution hosts. A separate publication ledger authorizes and tracks Kirisame v1 publications after a successful run; publication errors never change execution status. The source declares a private Kirisame Service Binding and exact repository policy. See the [Phase 2C.1 readiness snapshot](docs/PHASE-2C1-READINESS.md) for the latest independently verified production state.

## Local development

Requirements: Node.js 26 or later and npm. The local token check enforces a 16-character minimum; the example values are longer to encourage stronger secrets. Keep the client and worker tokens distinct.

```sh
npm install
cp .dev.vars.example .dev.vars
# Set distinct random values in .dev.vars before starting the Worker.
npm run cf:types
npm run db:migrate:local
npm run dev
```

The local Worker uses Wrangler's local D1 database and Queue binding. `.dev.vars` and the generated `worker-configuration.d.ts` are ignored by Git. To try a local request, keep `npm run dev` running in one terminal, then set `CLIENT_API_TOKEN` in a second terminal to the same value from `.dev.vars` and submit a run:

```sh
export CLIENT_API_TOKEN='the-client-token-from-.dev.vars'
curl --fail-with-body --silent --show-error \
  --request POST http://localhost:8787/v1/runs \
  --header "Authorization: Bearer $CLIENT_API_TOKEN" \
  --header 'Content-Type: application/json' \
  --data '{"repoUrl":"https://github.com/example/demo","taskPrompt":"Verify local Soyuz queue admission.","publishMode":"none"}'
```

An accepted request returns HTTP `202` with a JSON body containing `data.id`, `data.status` (`queued`), and `requestId`. This local request writes to local D1 and the local Queue; it does not execute the request unless a Queue consumer is separately configured. Its explicit `publishMode: "none"` is a test-only exception for admission checks. Ordinary REST, agent and UTCP requests default to `pr`. Each invocation without an idempotency key creates a new run.

The [transport contract](docs/CONTRACT.md) documents request fields, responses, pagination, and errors. The browsable [API reference](/docs/) is rendered from the [OpenAPI 3.1 document](/openapi.json) and covers the integration-facing HTTP API without a third-party documentation UI. For Cloudflare's Worker runtime test harness, run `npm test`; `npm run test:kaseki` runs the local Kaseki protocol simulation against Soyuz's actual Worker routes and D1. It covers queue handoff, duplicate delivery, claim recovery, callbacks, and cancellation without running a container or repository task. `npm run typecheck` refreshes Wrangler's binding/runtime types and checks TypeScript. `npm run dev` and `npm run deploy` compile the TypeScript dashboard and API reference assets first.

## API overview

`GET /health` is public and checks that the Worker can read D1 and that both API keys are configured. If either check fails, it returns HTTP 503 with a message and request ID. Client endpoints use `Authorization: Bearer $CLIENT_API_TOKEN`:

```text
GET  /docs/ (browsable API reference)
GET  /openapi.json (OpenAPI 3.1 document)
GET  /health
POST /v1/runs
GET  /v1/runs?limit=30&status=queued
POST /v1/runs/:id/retry
GET  /v1/run-outcomes
GET  /v1/storage-usage
GET  /v1/runs/:id
GET  /v1/runs/:id/events?after=0&limit=100
GET  /v1/runs/:id/publication
GET  /v1/runs/:id/artifacts
GET  /v1/runs/:id/artifacts/:artifactId
POST /v1/runs/:id/cancel
GET  /utcp (public UTCP tool discovery manual)
POST /v1/agent/runs
GET  /v1/agent/runs?limit=30&status=queued
GET  /v1/agent/runs/:id
GET  /v1/agent/runs/:id/events?after=0&limit=100
POST /v1/agent/runs/:id/cancel
GET  /dashboard/ (GitHub OAuth, read-only)
GET  /dashboard/api/outcomes (OAuth, retained outcome aggregates)
```

Worker callbacks use a separate `Authorization: Bearer $WORKER_API_TOKEN`:

```text
GET  /v1/worker/runs/:id
POST /v1/worker/runs/:id/claim
POST /v1/worker/runs/:id/started
POST /v1/worker/runs/:id/events
POST /v1/worker/runs/:id/completed
POST /v1/worker/runs/:id/failed
POST /v1/worker/runs/:id/cancelled
PUT  /v1/worker/runs/:id/artifacts/:artifactId
PUT  /v1/worker/runs/:id/publication-manifests/:artifactId
POST /v1/worker/runs/:id/publication-intents
```

Artifact uploads require the current worker ID and claim callback ID as headers, are limited to 25 MB each and 100 per run, and expire with the owning run at its canonical 90-day deadline. The dashboard uses OAuth with an explicit GitHub user-ID allowlist; it exposes read-only run and artifact data.

Publication manifests use a separate private R2 prefix, are capped at 9 MiB, and can only be registered under the active worker claim. Soyuz verifies the Kirisame v1 manifest and canonical SHA-256 digest, requires a matching `validation.completed` event authenticated with the Worker API credential, and checks an exact repository/base/mode allowlist. A publication intent is materialized only after a successful execution with no legacy `publishedUrl`. See [Kirisame publication lifecycle](docs/KIRISAME-PUBLICATION.md) for claim fencing, retries, artifact pins, and migration ordering.

The authenticated `/dashboard/` is an event-driven run operations workspace. Fixed A2UI v1.0 templates summarize active, failed/stalled, completed, and publication state from bounded host-loaded data. The dashboard refreshes hourly, when a hidden tab becomes visible, or on demand using **Refresh runs**. Relevant run cards offer an explicit one-click advisory JEV assessment through Senku; assessment answers remain transient and only ratings are persisted. See [run operations](docs/RUN-OPERATIONS.md) and [Senku integration](docs/SENKU-INTEGRATION.md) for the data boundary and deployment order.

All Soyuz↔Kaseki messages carry `contractVersion: "1"`. AI clients discover the five supported tools from `GET /utcp` and invoke the documented HTTP endpoints directly with the client bearer credential. `create_run` defaults to `publishMode: "pr"`; agent results are bounded and sanitized. See [the UTCP interface](docs/UTCP.md), [architecture](docs/ARCHITECTURE.md), [transport contract](docs/CONTRACT.md), [run operations](docs/RUN-OPERATIONS.md), [Fleet operator runbook](docs/FLEET-OPERATIONS.md), [Kaseki integration](docs/KASEKI-INTEGRATION.md), and [Cloudflare setup](docs/DEPLOYMENT.md).

Client and worker keys are static bearer secrets; Soyuz does not assign them an automatic expiry time. Rotating or revoking a configured key makes earlier keys invalid. Authentication errors return 401 with guidance to use the current key; a missing server-side key returns 503 so it is distinguishable from a caller credential error.

The dashboard shows run cards for the newest 30 retained runs and computes its sanitized outcome aggregates across all unexpired runs. It continues to use GitHub OAuth, a user-ID allowlist, and read-only dashboard access. Cloudflare Access migration remains a separate future workstream.

The dashboard's shared design tokens, page headers, toolbars, cards, badges, and DOM helpers are documented in the [dashboard UI foundation](docs/DASHBOARD-UI.md).

## Publication lifecycle

The execution state machine remains unchanged. Kirisame publication has its own `pending`, `publishing`, `published`, `retryable_failure`, and `blocked` states, attempt leases, immutable request fingerprint, and append-only events. The scheduler uses a D1 compare-and-set and bounded retry backoff. It sends the same request and publication ID after uncertain outcomes. `/v1/runs/:id/publication` is a client-authenticated, read-only projection; it does not expose manifests or storage keys. Legacy Kaseki `publishedUrl` remains visible on the run and is never republished.

The checked-in source declares a private `KIRISAME` binding and an exact `CyanAutomation/testacoda` PR-to-`main` allowlist; `PUBLICATION_DISPATCH_ENABLED=false` keeps dispatch off. Production Worker settings require independent verification; source configuration alone does not prove the active route or a secret binding. Kaseki terminal callbacks can carry only bounded admission metadata, while classifier answers and request text stay on the host. Tests inject the `MockPublisherEntrypoint`; they do not contact GitHub. D1 migration `0009_durable_publications.sql` is additive and must be applied locally for tests; production history includes it.

## Provisioning Cloudflare resources

Create a D1 database and Queue, then copy the D1 database ID into `wrangler.jsonc`:

```sh
npx wrangler d1 create soyuz-runs
npx wrangler queues create soyuz-runs
npx wrangler r2 bucket create soyuz-artifacts
npx wrangler secret put CLIENT_API_TOKEN
npx wrangler secret put WORKER_API_TOKEN
npx wrangler secret put SENKU_SOYUZ_API_TOKEN
# Only after separately authorizing a production D1 migration:
npm run db:migrate:remote
npm run deploy
```

Set `SOYUZ_PUBLIC_URL` to the canonical public HTTPS origin and keep `SOYUZ_ENVIRONMENT=production`. Local `.dev.vars` may set `SOYUZ_ENVIRONMENT=development` and `SOYUZ_PUBLIC_URL=http://127.0.0.1:8787`; only an explicitly configured loopback URL is accepted for local discovery. Kaseki submission and dashboard OAuth credentials are opt-in; `GITHUB_OAUTH_CLIENT_ID` is a Worker variable, not a secret. Apply remote D1 migrations only through the separately authorized migration procedure in the [deployment guide](docs/DEPLOYMENT.md).

For the opt-in Kaseki submission route, use `npx wrangler secret put KASEKI_SUBMISSION_API_TOKEN`. Configure dashboard OAuth only when needed: create the `soyuz-oauth` KV namespace and add its ID as `OAUTH_KV` in `wrangler.jsonc`, set `GITHUB_OAUTH_CLIENT_ID` as a Worker variable, and use `npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET`. `KIRISAME_API_KEY` is conditional on the authenticated preflight or explicit publication dispatch; it is excluded from baseline bootstrap.

Enable the Queue's HTTP pull consumer for the Kaseki host separately in Cloudflare. See [deployment and secret setup](docs/DEPLOYMENT.md) and [Kaseki integration](docs/KASEKI-INTEGRATION.md) for the required pull permissions and acknowledgement contract.

## Scope

The opt-in Queue consumer and callback client are implemented in [`kaseki-agent`](https://github.com/CyanAutomation/kaseki-agent/tree/main/src/integrations/soyuz); see the [host integration guide](https://github.com/CyanAutomation/kaseki-agent/blob/main/docs/SOYUZ_INTEGRATION.md) for configuration and recovery. The adapter is disabled by default, and direct Kaseki API and CLI runs remain available. Soyuz owns the control-plane API and canonical run state; the Kaseki host continues to run containers and execute repository code.

## Development and support

Run `npm run typecheck` to generate Wrangler types and check TypeScript, `npm test` to run the Worker runtime test suite, and `npm run build` to compile the browser dashboard and API reference. The browser build targets ES2023-capable browsers. The [CI workflow](.github/workflows/ci.yml) also validates the deployment bundle. See the [license](LICENSE) for reuse terms and [GitHub Issues](https://github.com/CyanAutomation/soyuz/issues) to report a problem.
