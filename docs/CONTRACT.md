# Soyuz transport contract

Requirement IDs in this contract are indexed in [the test requirement map](TEST-REQUIREMENTS.md).

All Soyuz↔Kaseki messages use `contractVersion: "1"`, independent from either repository's package version. Unknown versions must be rejected without starting execution. API success responses use `{ "data": ..., "requestId": "..." }`; errors use `{ "error": { "code": ..., "message": ..., "requestId": ... } }` and may include safe validation details.

## Run request

Requirement IDs: `RUN-VALIDATE-01`, `RUN-IDEMPOTENCY-01`, `RUN-ADMISSION-01`, `QUEUE-RETRY-01`, `QUEUE-RECONCILE-01`.

`POST /v1/runs` accepts a JSON Kaseki execution request. Soyuz preserves the current field names and useful execution options: `repoUrl`, `projectName`, `ref`, `taskPrompt`, `changedFilesAllowlist`/`allowlist`, `maxDiffBytes`, validation commands and lint cleanup, `goalSetting`, `scouting`, `goalCheck`, `runEvaluation`, `taskMode`, `publishMode`, startup check settings, tracing IDs, and timeout. It accepts the current selected snake_case aliases and normalizes them to camelCase. The defaults match Kaseki's API: `ref: "main"`, `taskMode: "patch"`, `publishMode: "pr"`.

`taskPrompt` is required unless `startupCheck` is `true`. Validation is structural only. In particular, Soyuz does not assess shell commands, repository contents, publication credentials, or host readiness; Kaseki keeps its current execution-context admission checks.

`repoUrl` must be an absolute HTTPS URL on REST and UTCP agent submission paths. HTTP, SSH, file, and other schemes are rejected. This transport rule does not restrict HTTPS destinations; Kaseki must continue applying its host-side repository and network safety checks.

V1 rejects `webhookConfig`. Kaseki's current webhook option can carry a signing secret. Passing it through both the D1 request record and Queue needs a defined secret-storage and webhook-delivery owner first. Direct Kaseki API callers can continue using that option until a separately versioned migration is designed.

Clients may send an RFC UUID in the request's `idempotencyKey`, the `Idempotency-Key` header, or both (if both are sent they must match). For the same key and equivalent normalized execution request, Soyuz returns the existing run with HTTP 200 while that run is within its 90-day retention window. Reusing a key for different execution input returns 409 `IDEMPOTENCY_KEY_REUSED`. The idempotency ledger expires with the run at its canonical creation deadline; a matching key after that deadline is no longer a duplicate-work guarantee. After migration `0004_run_origin_retry.sql`, keys are scoped by the authenticated origin. The Kaseki host must persist and reuse its key after an uncertain response.

`POST /v1/runs/:id/retry` accepts `{ "idempotencyKey": "<UUID>" }`. It creates one new run only when the source is terminal (`completed`, `failed`, `cancelled`, or `admission_failed`); the new run includes `retryOf` with the source UUID. Reusing that retry key replays the same new run. Retry and cancellation require the caller's origin to match the source run's origin. The scoped Kaseki credential is restricted to create/retry/cancel and must be distinct from `CLIENT_API_TOKEN`.

Retries of historical runs whose stored repository URL is not HTTPS return 409 `RUN_REPOSITORY_URL_UNSUPPORTED`; submit a new run with an HTTPS URL to continue that work.

Each run response includes an `origin` object derived from the matched credential (for example `{ "type": "kaseki", "id": "kaseki-prod" }`) and `retryOf` (null for a non-retry run). Neither field is accepted from the request body. The same trusted origin and retry lineage appear in the read-only dashboard.

Example:

```http
POST /v1/runs
Authorization: Bearer <CLIENT_API_TOKEN>
Idempotency-Key: d744c5a2-1d8f-4a2e-bc4d-6813d6fc0133
Content-Type: application/json
```

```json
{
  "repoUrl": "https://github.com/example/service",
  "ref": "main",
  "taskPrompt": "Add a health endpoint and update the API documentation.",
  "taskMode": "patch",
  "publishMode": "pr",
  "validationCommands": ["npm test"],
  "timeoutSeconds": 1800
}
```

Fresh admission returns HTTP 202 with a canonical RFC 9562 UUIDv7 `id` and a stable, user-facing `displayId` such as `soyuz-213`. Soyuz assigns display IDs in creation order and includes them in run create, read, list, worker-read, dashboard, and UTCP agent responses. Keep using the UUID `id`/`runId` in API paths, worker callbacks, Queue messages, and deduplication; `displayId` is for showing or discussing runs with people. It is separate from Kaseki's host-local `kaseki-N` job ID. Existing Kaseki clients should not depend on the old `kaseki-N` format as Soyuz's canonical ID.

If `Queue.send()` throws, its outcome may be unknown: Cloudflare could have accepted the message while the response was lost. Soyuz returns 503 `QUEUE_PUBLISH_UNCERTAIN`, keeps the run in `admitting`, and retries the same run ID through its scheduled reconciler. After five unsuccessful attempts, the run becomes `admission_failed`; its failure message directs callers to check Queue availability and submit a new run with a new idempotency key. Before then, callers should retry with the same idempotency key to retrieve the pending run.

## Queue message

Requirement IDs: `QUEUE-MESSAGE-01`, `QUEUE-RECONCILE-01`.

Soyuz publishes the validated normalized request, not a D1 row:

```json
{
  "contractVersion": "1",
  "runId": "f8a0c4c5-d628-7b93-a7cf-4b4629a28853",
  "createdAt": "2026-10-02T12:00:00.000Z",
  "correlationId": "15870068-6723-4b70-9e9f-53b8271e032d",
  "requestId": "7867a1e3-ed9d-4f23-81b0-0b47c6831cdd",
  "request": {
    "repoUrl": "https://github.com/example/service",
    "ref": "main",
    "taskPrompt": "Add a health endpoint and update the API documentation.",
    "taskMode": "patch",
    "publishMode": "pr"
  }
}
```

Cloudflare Queues is at-least-once. A consumer must use `runId` as its stable deduplication key and check Soyuz state before execution. Soyuz does not expose a polling `/next-job` endpoint; configure the Queue's HTTP pull consumer directly.

## Worker reads and callbacks

Requirement IDs: `AUTH-REST-01`, `WORKER-READ-01`, `WORKER-CLAIM-01`, `WORKER-START-01`, `WORKER-EVENT-01`, `WORKER-COMPLETE-01`, `WORKER-FAIL-01`, `WORKER-PRESTART-FAIL-01`, `WORKER-CANCEL-01`, `CALLBACK-IDEMPOTENCY-01`, `RUN-LIVENESS-01`.

Every worker request uses `Authorization: Bearer <WORKER_API_TOKEN>`, distinct from the client token.

- `GET /v1/worker/runs/:id` returns both the canonical `runId` and human-facing `displayId`, plus `status`, `cancelRequestedAt`, `claimExpiresAt`, `workerId`, current `claimCallbackId`, stage, update time, `lastHeartbeatAt`, and `operationalHealth` (`unknown`, `healthy`, or `suspect_stalled`). Claim, display, and health fields are additive contract-v1 metadata and do not change lifecycle status.
- `POST /v1/worker/runs/:id/claim` body: `{ contractVersion, callbackId, workerId, leaseSeconds? }`. The default lease is 120 seconds (allowed range 30–300 seconds). A compare-and-set from `queued` to `claimed` selects one execution host.
- `POST /v1/worker/runs/:id/started` body: `{ contractVersion, callbackId, workerId, claimCallbackId?, startedAt?, stage? }`.
- `POST /v1/worker/runs/:id/events` body: `{ contractVersion, eventId, workerId, claimCallbackId?, type, stage?, step?, timestamp?, payload? }`. Event types are bounded operational events: stage/step changes, progress updates, heartbeat, validation completion, and publication completion. Each event is capped at 12 KB.
- `POST /v1/worker/runs/:id/completed` body: `{ contractVersion, callbackId, workerId, claimCallbackId?, completedAt?, exitCode?: 0, summary?, publishedUrl?, changedFileCount?, outcomeSummary? }`. The optional version-1 outcome summary contains bounded scorecard values, aggregate evaluation labels/category counts, and phase durations; it cannot carry rationale, suggestions, prompts, or logs.
- `POST /v1/worker/runs/:id/failed` body: `{ contractVersion, callbackId, workerId, claimCallbackId?, completedAt?, exitCode?, failureClass, failureMessage }`. It accepts an owned, live `claimed` run as well as an active run so Kaseki can persist a pre-execution admission failure without starting Docker.
- `POST /v1/worker/runs/:id/cancelled` body: `{ contractVersion, callbackId, workerId, claimCallbackId?, completedAt?, exitCode?, reason? }`. It accepts an owned, live `claimed` run as well as an active run so a confirmed pre-start cancellation can be recorded.
- `PUT /v1/worker/runs/:id/artifacts/:artifactId` streams an artifact with `Content-Length`, `X-Artifact-Name`, `X-Artifact-Kind`, `X-Soyuz-Worker-Id`, and `X-Soyuz-Claim-Callback-Id` headers. The worker ID and current claim ID must match the active run. Each file is limited to 25,000,000 bytes; a run can retain at most 100 artifacts.

### Publication manifest and intent (additive worker contract)

The new-style publication path is separate from generic artifacts. Kaseki source implements the producer, with its feature disabled by default; see the [Phase 2C.1 readiness snapshot](PHASE-2C1-READINESS.md) for the verified host rollout state. These routes use the Worker bearer token and the active claim fence:

- `PUT /v1/worker/runs/:id/publication-manifests/:artifactId` accepts a UTF-8 JSON Kirisame publication artifact v1. Headers: `Content-Length`, `X-Soyuz-Worker-Id`, and `X-Soyuz-Claim-Callback-Id`. The body is capped at 9 MiB; the canonical artifact is capped at 8 MiB and file data at the Kirisame v1 limits. Soyuz derives `publication-manifests/{runId}/{artifactId}` as the private R2 key.
- A claim-fenced `validation.completed` event may include `payload.publicationEvidence` with `evidenceVersion: "1"`, `outcome: "passed"`, `runId`, `artifactId`, `artifactDigest`, repository, `baseRef`, and `baseSha`. The event itself must be sent to the authenticated Worker callback with the current `claimCallbackId`. Soyuz accepts it as trusted host evidence only because the Worker credential is held by the execution host and withheld from the coding container; a free-form event, an uploaded file alone, or `validationPassed: true` does not authorize publication.
- `POST /v1/worker/runs/:id/publication-intents` accepts `{ contractVersion: "1", artifactId, artifactDigest, mode, title?, body? }`. PR mode requires bounded title/body; branch mode rejects them. Soyuz also requires a canonical `patch` run whose `publishMode` exactly matches the explicit publication mode. It checks the canonical run repository/ref, private stored object bytes, canonical RFC 8785 digest, matching host validation event, and an exact `PUBLICATION_REPOSITORY_ALLOWLIST` entry containing owner, name, base refs, and modes. Missing or malformed policy denies registration.
- Intent registration is idempotent per run. Repeating the same manifest and PR metadata returns the same server-generated UUIDv7 publication ID; changed contents, destination, mode, title, or body conflict. Exactly one authorized intent is allowed per run.
- An intent becomes a `pending` publication only after the canonical run is `completed` and its completion has no legacy `publishedUrl`. Failed, cancelled, and legacy-published runs do not enter the Kirisame ledger.
- `GET /v1/runs/:id/publication` uses client bearer authentication and returns safe publication status separately from execution status. It includes a validated legacy `publishedUrl` when one exists. It never returns manifest bytes, R2 keys, raw RPC bodies, or credentials.

The claim request's `callbackId` is also the per-attempt fencing token. New Kaseki hosts echo it on every later callback; Soyuz rejects an older token with 409 `STALE_CLAIM`, including when two controller instances accidentally reuse a `workerId`. The echoed field is optional for contract-v1 compatibility with older hosts; those hosts do not receive stale-callback protection. Lifecycle callback IDs and event IDs must remain stable across retries. Replaying the same ID and payload is safe; reusing an ID for different data returns 409. Worker events are event metadata, not stdout/stderr. Exact artifact retries with the same ID and metadata are idempotent; reusing an ID for different bytes or metadata returns 409.

`artifacts.uploaded` is a bounded terminal event containing only `status` (`complete` or `partial`), `uploadedCount`, `failedCount`, and `skippedCount`. The Kaseki adapter persists the report and its event ID before delivery, so retrying the terminal callback replays the same report safely. It does not include artifact contents or local filesystem paths.

`worker.heartbeat` updates `lastHeartbeatAt` and restores `operationalHealth: "healthy"`. Soyuz's five-minute stale-run reconciler changes only the health classification to `suspect_stalled` and appends `run.suspected_stalled` with the observed heartbeat timestamps and `staleForMs`; it never changes lifecycle status or republishes work. A later heartbeat can restore health. See the [Kaseki integration policy](KASEKI-INTEGRATION.md#heartbeat-and-suspected-stalled-runs).

## Public endpoints

Requirement IDs: `HEALTH-DB-01`, `RUN-READ-REST-01`, `CANCEL-QUEUED-01`, `CANCEL-RUNNING-01`, `OPERATOR-JEV-SMOKE-01`.

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | None | Minimal Worker/D1 health |
| `POST /v1/runs` | Client | Validate, persist, and enqueue |
| `POST /v1/runs/:id/retry` | Client or scoped Kaseki | Retry a terminal run from the same origin with a new idempotency key |
| `GET /v1/runs` | Client | Filtered, cursor-paginated history; default limit 30, maximum limit 100 |
| `GET /v1/run-outcomes` | Client | Sanitized outcomes across unexpired runs; returned per-run projections are capped at 100 |
| `GET /v1/runs/:id` | Client | Canonical run and normalized request |
| `GET /v1/runs/:id/events` | Client | Append-only event history |
| `GET /v1/runs/:id/publication` | Client | Safe publication ledger projection, separate from execution state |
| `GET /v1/runs/:id/artifacts` | Client | List retained artifact metadata |
| `GET /v1/runs/:id/artifacts/:artifactId` | Client | Download an artifact as an attachment |
| `POST /v1/runs/:id/cancel` | Client | Cancel queued work or record running cancellation intent |
| `GET /utcp` | None | Public, non-secret UTCP discovery manual |
| `POST /v1/agent/runs` | Client | Admit a bounded, agent-facing run request; publication defaults to `pr` |
| `GET /v1/agent/runs` | Client | List bounded, sanitized run summaries |
| `GET /v1/agent/runs/:id` | Client | Read sanitized detail for one retained run |
| `GET /v1/agent/runs/:id/events` | Client | Read bounded, sanitized operational events |
| `POST /v1/agent/runs/:id/cancel` | Client | Cancel queued work or record running cancellation intent |
| `GET /dashboard/` | Browser | Private run operations workspace; requires OAuth for its API |
| `POST /dashboard/api/analysis/decisions` | OAuth `soyuz:read` | Get validated JEV answers for a server-owned profile and retained run UUID |
| `POST /dashboard/api/analysis/feedback` | OAuth `soyuz:read` | Record or update a user's helpful/not-helpful rating for a retained run assessment |
| `GET /dashboard/api/me` | OAuth `soyuz:read` | Current allowlisted GitHub account login |
| `GET /dashboard/api/fleet/nodes` | OAuth `soyuz:read` | Fleet registry status, approved capabilities/capacity, heartbeat, and canonical active run |
| `POST /dashboard/api/fleet/nodes/:nodeId/actions` | Allowlisted OAuth `soyuz:fleet:manage` | Exact-fingerprint approval, rejection, enable, drain, pause, revoke, or proof-backed key rotation; every transition is audited |
| `GET /dashboard/api/outcomes` | OAuth `soyuz:read` | Aggregate outcome overview across all unexpired runs; per-run projections are capped at the 30 most recent |
| `GET /dashboard/api/**` | OAuth `soyuz:read` | Dashboard run/event/artifact reads |
| `POST /v1/operator/synthetic/jev-smoke` | Operator | Evaluate the fixed synthetic JEV fixture during a bounded activation window |

### Operator synthetic smoke

`POST /v1/operator/synthetic/jev-smoke` requires the operator bearer token and an enabled activation whose canonical expiry is within five minutes. It accepts no query parameters or body bytes. A null body or a stream that reaches EOF without yielding bytes is empty; Soyuz does not trust `Content-Length`, parse, or buffer this body. Query parameters are rejected before body reads. The body read is limited to the smaller of one second and the remaining activation time; non-empty data, a read error, timeout, or request cancellation returns `400 INVALID_REQUEST`. Soyuz rechecks activation after EOF and before calling Senku.

Accepted requests use only the fixed nine-field `run_operations_triage_v1` fixture and the existing JEV rate limiter. The route does not read or mutate retained run state, enqueue work, or authorize publication. Production activation remains disabled by default.

Run list APIs default to 30 and can be raised to 100; this pagination is independent of retention. The dashboard UI requests and displays only the 30 most recent runs, applying its search, status filter, and sort within that set. Run-associated requests, events, artifacts, outcomes, idempotency keys, and publication records expire at the canonical run creation time plus 90 days. APIs stop serving records at that exact boundary; the scheduled cleanup runs every minute and retries R2 object deletion through the durable outbox. Idempotency protection lasts for the same 90-day window and is not indefinite. `GET /v1/run-outcomes` aggregates all unexpired run summaries while limiting returned per-run projections to 100 and identifying truncation in its scope metadata. The dashboard outcomes endpoint preserves the all-retained aggregate while limiting its per-run projections to 30.

`GET /v1/runs` summaries and the OAuth dashboard's run summaries include the stored `failureClass` and `failureMessage` when a run failed, so operators can triage from run history. Dashboard cards show at most 500 characters and the detail view shows at most 1,000; both render the message as text. The sanitized UTCP agent projections continue to omit `failureMessage`.

`POST /dashboard/api/analysis/decisions` and `POST /dashboard/api/analysis/feedback` require an authenticated, allowlisted `soyuz:read` token, use the per-user JEV rate limit, and cannot create or mutate runs. Fleet lifecycle POSTs require the additional `soyuz:fleet:manage` OAuth permission and exact full-key fingerprint; registration approval starts paused. Other non-GET dashboard API methods return 405. Dashboard publication status is added to list/detail projections using only `run_id`, `state`, `attempt_count`, `next_attempt_at`, and `completed_at`; a ledger read failure does not prevent run history from loading. See [run operations](RUN-OPERATIONS.md) for the fixed A2UI template and data boundaries and the [Fleet operator runbook](FLEET-OPERATIONS.md) for registry operations.

The dashboards display the authenticated GitHub login after verifying it through `/dashboard/api/me`. Sign-out revokes the dashboard's active OAuth access token through the OAuth token endpoint and clears the displayed run data. This ends the Soyuz dashboard session; it does not sign the user out of GitHub. The browser keeps the access token in memory, so reloading the page requires signing in again.

Queued cancellation becomes terminal `cancelled` immediately; a later Queue delivery must be skipped. Claimed-but-not-started cancellation also becomes terminal `cancelled`; the Kaseki adapter must wait for `started` to succeed before launching execution. Running cancellation becomes `cancel_requested`; the worker polls and confirms with `/cancelled`. If execution completes or fails first, that terminal result is retained.

## Errors

Requirement IDs: `AUTH-CONFIG-01`, `AUTH-ROTATE-01`, `HTTP-BODY-01`, `ERRORS-01`.

Request bodies larger than 96 KiB return 413 `REQUEST_TOO_LARGE`.

OAuth client registration fails closed with 503 `CLIENT_IP_UNAVAILABLE` if the connecting IP is absent or blank, rather than sharing a fallback rate-limit bucket.

Invalid JSON returns 400; structurally invalid run requests return 422; an absent or invalid caller key returns 401; a valid scoped Kaseki key used outside its create/retry/cancel permissions returns 403 `INSUFFICIENT_SCOPE`; a missing server-side API key returns 503 `AUTHENTICATION_UNAVAILABLE`; unknown runs return 404; expired idempotency replays return 410 `IDEMPOTENCY_KEY_EXPIRED`; idempotency conflicts and invalid lifecycle transitions return 409; temporary D1 or Queue admission problems return 503 with a user-facing message and request ID. Internal stack traces and raw binding errors are not returned. Soyuz keys are static bearer secrets without automatic expiry; rotation or revocation invalidates older values.

The UTCP manual at `/utcp` describes exactly five tools that invoke the `/v1/agent/runs` HTTP routes directly. Tool requests require `Authorization: Bearer <CLIENT_API_TOKEN>`; the manual contains only a client-side credential placeholder. The agent routes accept only the general client bearer token, reject worker and Kaseki submission credentials, and keep dashboard OAuth separate. Successful responses retain the API `{ "data": ..., "requestId": "..." }` envelope; non-success responses use the standard error envelope. Agent run inputs are intentionally narrower than the general REST contract, and omitted `publishMode` defaults to `pr`, matching the general REST route. Other modes are explicit, rare exceptions for narrowly scoped testing. Agent responses use allowlisted projections and do not expose worker lease data, request content, arbitrary errors, raw execution output, repository contents, or private artifacts. See [UTCP discovery and invocation](UTCP.md).
