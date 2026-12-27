# Cloudflare setup and deployment

## Local setup

Use Node.js 26 or later. Install dependencies, copy the local variable template, and replace both token values with distinct random strings. Soyuz enforces a minimum of 16 characters; the 32-character example values are a stronger recommendation. Then apply the local D1 migration:

```sh
npm install
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev
```

Wrangler's local D1 and Queue bindings are used by local development. HTTP pull is for the external Kaseki host and is not an endpoint served by Soyuz.

## One-time Cloudflare bootstrap

```sh
npx wrangler d1 create soyuz-runs
npx wrangler queues create soyuz-runs
npx wrangler r2 bucket create soyuz-artifacts
```

Dashboard OAuth is optional and uses a Cloudflare KV namespace. Only when enabling the dashboard OAuth flow, create the namespace and add its ID to the `OAUTH_KV` binding in `wrangler.jsonc`:

```sh
npx wrangler kv namespace create soyuz-oauth
```

The checked-in `wrangler.jsonc` already contains a non-zero D1 `database_id`. Verify that it identifies the intended database before deploying. If you create a different D1 database, replace the configured ID with the `database_id` returned by Wrangler and keep the configured database name and Queue name as `soyuz-runs` unless you update the corresponding bindings at the same time.

Set the baseline production Worker secrets before the first deploy. Apply the initial migration as a separately authorized manual operation, generate Worker/binding types, then deploy once with an account administrator so the `soyuz` Worker is created:

```sh
npx wrangler secret put CLIENT_API_TOKEN
npx wrangler secret put WORKER_API_TOKEN
npx wrangler secret put SENKU_SOYUZ_API_TOKEN
npm run db:migrate:remote
npm run cf:types
npm run deploy
```

The `SENKU_SOYUZ_API_TOKEN` secret must match the Soyuz machine identity configured on Senku. Soyuz binds to the Worker named `senku`; Senku must exist, be ready, and accept that identity before the Soyuz switchover is deployed. Soyuz no longer reads an OpenRouter key or model setting for JEV.

Keep optional credentials out of the baseline setup. Only when enabling scoped Kaseki submissions, run `npx wrangler secret put KASEKI_SUBMISSION_API_TOKEN` and configure `KASEKI_SUBMISSION_IDENTITY` as a Worker variable. The dashboard OAuth flow is also opt-in: configure `GITHUB_OAUTH_CLIENT_ID` as a non-secret Worker variable and run `npx wrangler secret put GITHUB_OAUTH_CLIENT_SECRET` only when enabling that flow. `KIRISAME_API_KEY` is needed only for the authenticated Kirisame preflight or when publication dispatch is explicitly enabled; run `npx wrangler secret put KIRISAME_API_KEY` for that path. Keep it paired with the `soyuz` caller entry on Kirisame, and keep test and production values separate.

The checked-in production pipeline deploys successful pushes to `main`. Merge a Soyuz switchover only after Senku's independent deployment and readiness checks have passed. The code has no backend feature flag or automatic provider fallback; deployment immediately routes dashboard JEV requests to Senku. See [Senku integration](SENKU-INTEGRATION.md) for the release gate and rollback procedure.

`npm run db:migrate:remote` changes production D1 and requires D1 Edit access. Run it only with separate authorization from the Worker deployment. CI/CD never runs production migrations.

Set `SOYUZ_ENVIRONMENT=production` and `SOYUZ_PUBLIC_URL` to the canonical HTTPS origin, such as `https://soyuz.example.com`. `GET /utcp` uses this trusted configured origin to publish absolute tool URLs and rejects loopback origins in production; it never trusts inbound Host headers. Only when enabling the existing dashboard OAuth flow, configure `SOYUZ_OAUTH_ALLOWED_GITHUB_IDS` as a comma-separated allowlist of numeric GitHub user IDs, the `OAUTH_KV` binding, the callback origin, and the GitHub OAuth credentials. Set the GitHub OAuth App callback URL to `${SOYUZ_PUBLIC_URL}/oauth/callback`. The dashboard continues to use its current GitHub OAuth implementation; the future Cloudflare Access migration is separate.

After deploying the operator preflight route, configure `SOYUZ_OPERATOR_API_TOKEN` as a separate Worker secret through the approved secret manager. It must not equal the client, worker, or Kaseki submission token and must never be mounted on the Kaseki host or coding container. It authorizes only the read-only `POST /v1/operator/kirisame/preflight` check.

For local development, `.dev.vars.example` sets `SOYUZ_ENVIRONMENT=development` and `SOYUZ_PUBLIC_URL=http://127.0.0.1:8787`. Only an explicitly configured loopback origin is accepted over HTTP, and that exception is gated on the development environment value. Do not copy the local override into production.

UTCP discovery is public and contains only tool metadata, schemas, endpoint URLs, and a `CLIENT_API_TOKEN` placeholder. The five `/v1/agent/runs` operations require `Authorization: Bearer <CLIENT_API_TOKEN>`; they reject dashboard OAuth, worker, and scoped Kaseki submission credentials. They share the existing D1, Queue, idempotency, cancellation, and retention mechanisms. See [the UTCP interface](UTCP.md) for the tool/client contract and response data boundary.

### OAuth consent security

**[OAUTH-CONSENT-ESCAPE-01]** The consent page escapes registered client metadata and form values, sends `Cache-Control: no-store`, and forbids framing with Content Security Policy. Approval accepts same-origin form submissions and is bound to the browser with a hashed transaction cookie. The flow requests only GitHub `read:user`; Soyuz stores the GitHub numeric ID/login and does not retain the GitHub access token.

**[OAUTH-CONSENT-COPY-01]** Consent explains dashboard access in plain language and shows human-readable permission descriptions rather than internal scope identifiers.

The `ARTIFACTS` R2 binding stores private run files. Worker uploads are limited to 25,000,000 bytes each, 100 artifacts and 100,000,000 aggregate bytes per run, require the current worker ID and claim fencing token, and expire at canonical run creation plus 90 days. Authenticated client/OAuth reads are streamed as attachments and fail closed at expiry. The minutely cron expires runs, events, artifact metadata and publication records at that same deadline, queues corresponding R2 keys, and retries object deletion in bounded batches. Display pagination defaults to 30 and is independent of retention. The separate OAuth token cleanup remains daily. The new migration adds explicit expiry, schema and retention-policy versions; do not deploy code before the migration is applied by the separately authorized production procedure.

Dashboard assets receive a restrictive Content Security Policy, `no-referrer`, MIME sniffing protection, and frame protections. Dashboard HTML is served with `Cache-Control: no-store`; stable CSS and JavaScript asset URLs use `public, max-age=300, must-revalidate` so browsers refresh deployed bundles within five minutes. Authenticated API responses remain `no-store` because run state and artifact metadata can change. Artifact downloads remain `private, no-store` for clients, while the Worker may cache artifacts up to 1 MB in the per-location Cache API for at most one hour and never beyond their D1 expiry. The Worker checks the caller's authorization, run retention, and artifact expiry before consulting that cache; cache failures fall back to R2. **[HEALTH-SCHEMA-01]** `/health` verifies the D1 schema used by run liveness, retry lineage, request retention, idempotency, and artifact cleanup as well as database connectivity; it reports unavailable until required schema migrations are applied.

## API token configuration

**[AUTH-MINIMUM-01]** Cloudflare secrets are not checked into the repository. Soyuz enforces a 16-character minimum for API tokens; use distinct random values of at least 32 characters as recommended by `.dev.vars.example`. Use the same `WORKER_API_TOKEN` on the Kaseki callback client and status poller. When Kaseki submission routing is enabled, configure a separate `KASEKI_SUBMISSION_API_TOKEN` and set `KASEKI_SUBMISSION_IDENTITY` to a stable deployment label such as `kaseki-prod`. The scoped token is limited to run creation, canonical retry and cancellation; it must differ from `CLIENT_API_TOKEN`. Do not reuse client, worker, or Kaseki credentials.

API tokens do not expire on their own. For a no-downtime rotation, first configure the matching `*_PREVIOUS` token and `*_PREVIOUS_EXPIRES_AT` secrets with the old key and a UTC expiry no more than 14 days away, then replace the current `CLIENT_API_TOKEN`, `WORKER_API_TOKEN`, or `KASEKI_SUBMISSION_API_TOKEN`. Update clients to the new key during that window. The old key is rejected after its expiry even if the previous-key secrets remain configured; remove those secrets after rotation. If the overlap is absent or invalid, old keys stop working as soon as the current secret changes. A missing current Worker-side key makes protected requests return 503 `AUTHENTICATION_UNAVAILABLE`; an outdated client key returns 401 `UNAUTHORIZED`.

## Configure external HTTP pull

Enable HTTP pull for the Queue from Cloudflare, or run:

```sh
npx wrangler queues consumer http add soyuz-runs
```

Create a separate API token for the Kaseki host with Queue read and write permissions. The host needs write permission because it must acknowledge or retry leases. Store that token in the host's secret manager; it is not a Soyuz Worker secret.

Create a separate dead-letter Queue, for example `soyuz-runs-dlq`, and configure the HTTP pull consumer with a finite `max_retries` value (for example, 5) and that DLQ. Verify the consumer settings in Cloudflare before enabling unattended Kaseki polling. Without a DLQ, messages that reach the retry limit are deleted. The host guide explains poison-message review and replay.

The `soyuz-runs` Queue currently retains messages for 24 hours. Soyuz's one-minute reconciler republishes D1 runs that remain `queued` for 12 hours, leaving time for a replacement message to reach Kaseki before Queue retention expires. Keep Queue retention longer than this recovery interval or adjust the interval with it.

## GitHub Actions deployment

`.github/workflows/ci.yml` runs on pull requests to `main`, pushes to `main`, and merge-queue candidates. It lints `.yml` and `.yaml` workflow files with actionlint and scans them with zizmor. Pull requests review dependency changes and report numbered SQL migrations in the `D1 migration impact` job summary. That job rejects edits or deletions of numbered migration files already present on the base branch; add a new numbered migration for schema changes. The check has no production credentials and does not query or change production. Validation requires both PR review checks to pass, then runs `npm ci`, a non-blocking full-tree `npm audit --audit-level=high` report, a blocking production dependency audit (`npm audit --omit=dev --audit-level=high`), `npm run typecheck`, `npm test`, and the Wrangler deployment dry run. Dependency Review remains the blocking gate for high severity changes introduced by a pull request. The validation, production D1 preflight, and deploy jobs use Harden-Runner in audit mode so outbound network requests can be reviewed before applying an egress allowlist. CodeQL also scans pull requests, pushes, merge-queue candidates, and the default branch weekly. OpenSSF Scorecard publishes a weekly repository posture report and SARIF results to code scanning.

On a push to `main`, validation builds the Worker bundle and dashboard assets, generates a CycloneDX SBOM from `package-lock.json`, and writes `provenance.json` into the validated Worker bundle before packaging it in a short-lived archive. The provenance records the full source SHA, app version, publication contract version, and UTC build timestamp. A separate push-only job creates a GitHub build provenance attestation for the archive, covering the bundle, provenance file, and SBOM. The deploy job downloads the same archive, verifies its attestation against this repository, the `main` ref, and `.github/workflows/ci.yml`, validates the embedded Worker provenance, then extracts and deploys it without rebuilding. Wrangler 4.162.0 writes the same source/version/contract/timestamp fields into the Worker deployment message and uses `--keep-vars` to preserve configured dashboard variables. Local `npm run deploy` creates the same metadata and requires a clean checkout; an explicitly supplied `SOURCE_SHA` must match `HEAD`.

The standalone `Production D1 migration preflight` job verifies the configured D1 database identity and compares `d1_migrations` with every numbered SQL filename in `migrations/`. A missing, unexpected, or out-of-order migration blocks deployment. It uses the separate D1 Read token and does not apply migrations or use the Worker deployment token. The Worker deploy job depends on successful validation, provenance verification, and preflight; its post-deploy `/health` check verifies Worker/D1 connectivity and the schema required by the current Worker version. That check does not exercise the `SENKU` service binding or live JEV provider path, so verify those separately after a provider switchover.

Create a GitHub environment named `production` and add these environment secrets:

- `CLOUDFLARE_ACCOUNT_ID`
- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_D1_READ_API_TOKEN`

Create `CLOUDFLARE_API_TOKEN` with Workers Editor restricted to the existing `soyuz` Worker. Set a one-year expiry and rotate the token in Cloudflare and GitHub before it expires. Give `CLOUDFLARE_D1_READ_API_TOKEN` D1 Read access only, scoped to the production account and `soyuz-runs` database where Cloudflare supports resource-level restriction. Do not grant D1 Edit to either CI token. Restrict the `production` environment to deployments from `main`; production deployments do not require an approval gate. Protect `main` with required pull request checks for `Review dependency changes`, `D1 migration impact`, `Typecheck, tests, and deployment validation`, and `Analyze JavaScript and TypeScript` (CodeQL). Configure code scanning merge protection separately if CodeQL or Scorecard alerts should block merges; requiring a successful analysis check alone ensures the scan ran. Enable GitHub secret scanning and push protection if available for the repository. Keep `CLIENT_API_TOKEN` and `WORKER_API_TOKEN` as Cloudflare Worker secrets, not GitHub repository files. The first deployment creates the Worker and therefore must be done separately with an account administrator. If a Wrangler step fails for missing permissions, record its exact command and Cloudflare error and request only the needed permission. The deploy step uses the same Wrangler 4.158.0 version as CI and enables sanitized debug logs with `WRANGLER_LOG=debug`, `WRANGLER_LOG_PATH=.wrangler/logs`, and `WRANGLER_LOG_SANITIZE=true`; an `if: always()` step uploads `wrangler-debug-<run-id>-<attempt>` for one day. For a generic dashboard-metadata error, download that artifact before expiry to identify the failed request and response. GitHub runner `##[debug]` lines are not Wrangler logs, and secret-presence checks establish only that a value is nonempty, not that the token has the required access.

For an authorized production migration, first verify the target database name and ID in `wrangler.jsonc`, then run `npm run db:migrate:remote` manually. This invokes `wrangler d1 migrations apply soyuz-runs --remote` and requires D1 Edit. The Cloudflare account token interface currently applies D1 Edit account-wide, so use an administrator-approved manual session or another approved migration path; never add this permission to a CI token. After it completes, run `node scripts/verify-production-migrations.ts` with the read-only account and D1 token environment variables, and confirm the reported migration count before deploying. The CI preflight blocks deployment until history matches.

## Authorized live acceptance check

Submitting a run creates executable work that an enabled Kaseki host may immediately consume. Do this only after explicit authorization for the live run and its resource costs, and use a disposable repository, the explicit test-only exception `publishMode: none`, a non-production Queue where available, a short timeout, and a bounded task. Ordinary runs default to `pr`; do not use a non-PR mode to mask missing credentials or avoid normal publication behavior. Do not use the Soyuz or Kaseki source repositories as the smoke-test target.

Use the production smoke helper for a repeatable preflight and run check. It verifies `/health`, checks for active canonical runs, confirms an HTTP pull consumer has a DLQ, and peeks at the Queue without leasing messages. By default it performs only those read-only checks:

```sh
npm run soyuz:smoke
```

To submit one inspect-only run, provide `SOYUZ_BASE_URL`, `CLIENT_API_TOKEN`, `SOYUZ_WORKER_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `SOYUZ_QUEUE_ID`, `SOYUZ_QUEUE_API_TOKEN`, `SMOKE_IDEMPOTENCY_KEY`, and `DISPOSABLE_REPO_URL` through the existing secret manager. Set `SOYUZ_SMOKE_ACK_EXECUTION=yes` only after authorizing the specific run. The helper fixes `taskMode` to `inspect` and `publishMode` to `none`, defaults to a 180-second run timeout, and verifies both start and completion events. If polling times out, it reports the run ID and does not cancel the job automatically. Reuse the same idempotency key when checking or retrying an uncertain submission.

```sh
SOYUZ_SMOKE_ACK_EXECUTION=yes npm run soyuz:smoke -- --run
```

Before enabling a production consumer, review active D1 runs and read-only peek at Queue messages. Resolve who owns any existing work; do not delete/cancel a run or pull a message to “inspect” it. Cloudflare's `messages/peek` endpoint does not lease messages.

Set `SOYUZ_BASE_URL`, `CLIENT_API_TOKEN`, `SOYUZ_WORKER_API_TOKEN`, `SMOKE_IDEMPOTENCY_KEY` (an RFC UUID), `DISPOSABLE_REPO_URL`, `CLOUDFLARE_ACCOUNT_ID`, `SOYUZ_QUEUE_ID`, and `SOYUZ_QUEUE_API_TOKEN`. Use tokens supplied through the existing secret manager, not shell history or committed files. First check canonical API health, the authenticated run list, Worker detail for a known run, and Queue backlog/peek. Then submit an approved smoke run using a unique idempotency key and inspect its D1/API, Queue, Kaseki mapping, Docker, event, and terminal states independently.

Example bounded request (replace the disposable URL and prompt with the authorized smoke task):

```sh
curl --fail-with-body --silent --show-error \
  --request POST "$SOYUZ_BASE_URL/v1/runs" \
  --header "Authorization: Bearer $CLIENT_API_TOKEN" \
  --header "Content-Type: application/json" \
  --header "Idempotency-Key: $SMOKE_IDEMPOTENCY_KEY" \
  --data "{\"repoUrl\":\"$DISPOSABLE_REPO_URL\",\"taskPrompt\":\"Make one small, bounded change in the disposable test repository and report the result.\",\"taskMode\":\"patch\",\"publishMode\":\"none\"}"

# Set RUN_ID to data.id from the HTTP 202 response, then read canonical state.
curl --fail-with-body --silent --show-error \
  "$SOYUZ_BASE_URL/v1/runs/$RUN_ID" \
  --header "Authorization: Bearer $CLIENT_API_TOKEN"

curl --fail-with-body --silent --show-error \
  "$SOYUZ_BASE_URL/v1/worker/runs/$RUN_ID" \
  --header "Authorization: Bearer $SOYUZ_WORKER_API_TOKEN"
```

Check for a queued message without taking its lease:

```sh
curl --fail-with-body --silent --show-error \
  --request POST "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/queues/$SOYUZ_QUEUE_ID/messages/peek" \
  --header "Authorization: Bearer $SOYUZ_QUEUE_API_TOKEN" \
  --header "Content-Type: application/json" \
  --data '{"batch_size":10}'
```

Do not manually pull or acknowledge the test message while validating the Kaseki consumer; let the adapter exercise the production handoff and compare its one local mapping and Docker execution with the canonical run ID. Run a controlled failure only after the successful path is proven and explicitly authorized. Do not claim end-to-end success based only on `/health` or D1 connectivity.

## Production verification snapshot (2026-11-10)

The Soyuz production deployment and Senku-backed JEV path were checked after the Wrangler metadata failure:

- [Production deployment run #42811584126](https://github.com/CyanAutomation/soyuz/actions/runs/42811584126) completed successfully with Wrangler 4.157.0, including its post-deploy `/health` check. The earlier failure is recorded in [run #42721635040](https://github.com/CyanAutomation/soyuz/actions/runs/42721635040).
- A read-only Cloudflare Worker settings check confirmed the `SENKU` service binding targets `senku` in `production`; no secret values were read or changed.
- Four intentional JEV requests through Soyuz succeeded. Each recorded `providerAttemptCount: 1`; the three later requests were intentional tests, not unexpected retries.
- Production D1 migrations `0006`–`0008` were already applied. No migration was needed. The assessment check did not alter a canonical run or submit feedback.

This verifies the Soyuz-to-Senku assessment path, not a Kaseki execution or Queue handoff. A future deployment should continue to pair the Worker/D1 health check with a bounded JEV check after provider or binding changes.

## Worker configuration

`wrangler.jsonc` declares the Worker entry point, compatibility date, D1 binding and database ID, Queue producer binding, R2 bucket, static dashboard assets, required secret names, structured observability, and cron triggers for minutely reconciliation/retention cleanup and daily OAuth cleanup. Add an `OAUTH_KV` namespace ID only when enabling dashboard OAuth. Queue pull mode remains an external consumer configuration. The D1 ID is a resource identifier; account IDs and production credentials are not committed here.

Migrations `0002`–`0010` add run liveness, artifact indexing, origin-scoped idempotency, request-payload retention support, deletion outboxes, display IDs, JEV feedback, durable publication records, and JEV retry feedback. Migration `0011_unified_persistence_retention.sql` adds deterministic 90-day expiry, record schema and policy versions, artifact integrity/provenance metadata, aggregate byte enforcement and retention guards. Migration `0012_run_outcome_projection.sql` adds the validated JSON projection used to aggregate retained run outcomes inside D1. Migration `0015_fleet_lifecycle.sql` adds fleet heartbeat projection fields and short-lived proof-backed key rotation requests; it is additive. Migrations `0013` and `0014` are already applied and must not be edited or reapplied.

Before deploying code that reads the new projection, apply all pending migrations with the separately authorized `npm run db:migrate:remote` procedure. Then run `npm run db:backfill-outcome-summaries` with `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_D1_EDIT_API_TOKEN` supplied through the existing secret manager. The backfill reads retained `result_json` rows in bounded pages, validates summaries with the runtime contract, and only fills missing projection values; it is safe to repeat. The Cloudflare D1 Edit token is account-wide, so use an administrator-approved manual session and never add it to CI. Deploy the Worker after the first backfill, then run the backfill once more to catch terminal runs completed by an older Worker during rollout. New terminal runs write the projection atomically with their final status. Verify migration history read-only and check the backfill counts before promoting code. This implementation does not apply remote migrations or perform a remote backfill.

The `0011` migration backfills deadlines from existing canonical run creation times, clamps publication pins, and does not drop existing records or reset D1. Before production, review the authenticated `GET /v1/storage-usage` impact report (or an equivalent reviewed read-only D1 report before the new route is available), including expired records, estimated referenced bytes, publication rows, invalid expiries and checksum gaps. Applying pending migrations still requires explicit operator approval. Never recreate the database or discard run history as a migration repair.

The Worker build that reads `0009` fails health checks if those tables are missing. The required order is: review migration impact, apply pending migrations to local D1 and pass migration tests, separately authorize and apply them to production D1, verify production migration history read-only, then promote Worker code. The main-branch workflow can deploy after merge, so do not merge or otherwise trigger that deployment until the production migration is complete. This implementation does not apply the remote migration.

`wrangler.jsonc` declares the private `KIRISAME` Service Binding only in Soyuz, an exact allowlist, and `PUBLICATION_DISPATCH_ENABLED=false`. Verify the active Worker binding and settings independently; a checked-in variable does not prove the deployed configuration. Keep the allowlist scoped, and verify callback compatibility and identical replay in a canonical-run canary after coordinated rollouts. Applying `0009` alone does not enable publishing. See the [Phase 2C.1 readiness snapshot](PHASE-2C1-READINESS.md) for the latest deployment evidence and its [Phase 2C.2 canary runbook](PHASE-2C1-READINESS.md#phase-2c2-canary-procedure).

Generate runtime and binding types after changing Wrangler bindings:

```sh
npm run cf:types
```

For rollback, deploy the prior Worker version and keep D1 migrations backward compatible. Do not delete the D1 database or Queue as part of a code rollback.
