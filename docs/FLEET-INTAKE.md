# Fleet intake ADR B-001

**Status:** implementation draft; activation requires A/B integration and two-host qualification.
**Contract:** additive fleet-v1 assignment endpoint; frozen Rusty Fossil v1.0.11 remains unchanged.
**Owners:** A owns enrollment, signing, registry, operator controls, and the production signing client. B owns the native Soyuz Queue consumer, durable receipt, assignment reservation, and the managed-intake interface in Rusty Fossil.

## Decision

Soyuz's native Cloudflare Worker Queue consumer records a durable D1 receipt for each delivery only after validating the envelope against the immutable canonical run row and request hash. It never executes work or infers a claim. Poison, unknown, mismatched, and transiently unreadable messages are retried; the isolated consumer config sends exhausted retries to a DLQ. Duplicate delivery is idempotent. If D1 is unavailable, the message is retried rather than acknowledged.

The signed `POST /v1/worker/assignments/claim` endpoint reserves an existing queued run only when the native Queue receipt is durable. Its D1 reservation atomically checks the current node ID and generation, enabled state, approved task capability, canonical unstarted run state, one active slot per node, the global concurrency cap, and the same-repository/ref exclusion. The endpoint records an existing `run.claimed` callback ID as the claim fence. Lost-response recovery returns the same still-current assignment for the same node generation and logical request ID. Every transport attempt still needs a fresh fleet nonce. The existing `/started`, cancellation, artifact, and publication fences remain authoritative.

Managed assignment mode defaults off. When enabled, Soyuz rejects the old shared-worker-key claim route so a node cannot take work through both intake paths. The existing Queue and legacy claim path remain available while the cutover is staged. The controller-side managed client must use a local durable logical request ID/outbox and reconcile uncertain responses before requesting another assignment. The signed transport implementation belongs to A; this change deliberately does not copy or depend on the open #107 signing/key-persistence implementation.

## Schema and recovery

Migration 0014 adds `run_intake_receipts`, `fleet_assignment_requests`, and an active-worker index. It follows A's pending migration 0013; migration numbering must be reconciled before either migration is applied outside tests. Run receipts are keyed by canonical run ID and immutable request hash. A receipt suppresses re-enqueue after native Queue retention. If no receipt exists after configured retention, Soyuz reserves one recovery event before attempting a single exact-ID re-enqueue. If the send result is uncertain, the row is held for operator reconciliation; there is no blind retry or purge.

Only a claim that is still canonical `claimed`, has no `started_at`, and has expired may be released for another claim. A run that reached `running` and later stopped heartbeating is marked suspect for reconciliation; it is never inferred to be unstarted or automatically re-enqueued. Existing callback IDs, cancellation checks, publication records, and artifact authorization remain in force.

## Cutover and rollback

1. Merge A's registry migration, signing client, enrollment/control routes, and URL/key-persistence regressions; then merge B's migration and API/consumer changes after resolving the 0013/0014 sequence.
2. Apply both migrations only to the isolated local D1 emulator during qualification. Verify generated Cloudflare types and run the local Queue/D1 concurrency, replay, cancellation, receipt, and failure tests.
3. Keep managed assignments disabled. A separate operator change may stage a dedicated Queue, isolated D1, and signed test principal only after explicit production authorization; this implementation does not do so.
4. Complete two-host acceptance with no live workload: prove independent node identity, lost-response replay, one-slot/global caps, cancellation and callback fences, restart recovery, DLQ handling, and retained-Queue expiration behavior.
5. For a later authorized rollout, enable managed mode only after confirming registry state, Queue binding, DLQ, D1 capacity, and controller signer. Roll back by disabling managed assignment and routing intake to the pre-cutover path after in-flight claims are reconciled. Never purge receipts, reset claim rows, or blindly re-enqueue. Do not roll back or alter frozen Rusty Fossil v1.0.11.

## Local D1 request-count estimate

The local path was reviewed at the SQL boundary; this is a statement-level estimate, not a measurement from a shared Cloudflare account. An empty signed assignment attempt performs a bounded node registry lookup (one matching row read), the nonce `INSERT … SELECT` (one matching node row read and one nonce row written), and an indexed assignment-request lookup that finds no row. Estimated idle total: **2 rows read and 1 table row written per attempt**, plus **1 unique-index row write** for the nonce key. A signed presence request has the same registry and nonce cost; A's heartbeat route and its additional row writes are not on the current main branch and remain an integration gate.

The legacy five-second claim interval makes **86,400 claim Worker requests/day** across five idle nodes. At one empty claim per node per 60 seconds and one presence request per node per 300 seconds, the illustration falls to **8,640 signed requests/day**: 7,200 claims and 1,440 presence requests. The B-side estimate is 17,280 rows read/day and 8,640 nonce table rows written/day, plus 8,640 nonce unique-index writes/day. Cleanup of those expired nonce rows adds up to 8,640 table deletes and 8,640 index deletes/day when the full day's rows are eligible. These figures exclude real assignment traffic, retries, A's presence storage writes, run admission, queue receipt and event writes, and existing account workloads.

## Local lifecycle instrumentation and quota model

The local D1 harness measured a signed heartbeat plus Fleet status read against two registered nodes and one claimed run: four statements, 17 D1 rows read, and five rows written. A signed `run.started` callback in the same fixture measured ten statements, 35 rows read, and 15 rows written. One expired nonce cleanup measured three statements, eight rows read, and one row written. D1 metadata includes index effects; these values are local fixture measurements, not production telemetry. The test does not measure Cloudflare Worker CPU time or shared account traffic.

The replay ledger reserves one nonce per signed HTTP attempt. Local D1 metadata measured three rows written for a nonce insert and one for its expiry delete. A heartbeat update adds two written rows. With one signed heartbeat per minute and one idle assignment poll per minute, the expected steady state is 14,400 D1 rows written per node per day: six for each heartbeat (nonce, heartbeat row/index, and later nonce delete) and four for each assignment nonce (insert and later delete). At two nodes that is about 28,800 writes/day (28.8% of the Workers Free/D1 Free 100,000-row daily write limit); at five nodes it is about 72,000/day (72%). This excludes assignment reservation writes, active callbacks/artifacts, dashboard reads, retries, cleanup backlog, and other account traffic. Worker requests for that cadence are 2,880/day at two nodes and 7,200/day at five nodes (2.9% and 7.2% of the 100,000/day Free request limit), before dashboard, retry, and callback requests.

A 30-second heartbeat doubles the heartbeat requests and D1 work. With 60-second assignment polls, five nodes would use about 115,200 D1 write rows/day before active work, above the published Free daily limit. A five-node Free-tier target therefore needs a heartbeat no faster than once per minute and assignment polling slower than the 60-second retry floor, a paid-tier budget, or verified account headroom. The two-host production qualification and shared account metrics were not available in this workspace; this model does not establish that either host can run or that the shared account has quota headroom. Keep nonce replay protection intact.

Cloudflare currently documents 100,000 Worker requests/day and 100,000 D1 written rows/day on Free, with five million D1 rows read/day. D1 reads/writes count index activity and deletes. See [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/). **Actual shared-account headroom is not available here and was not measured.** No Queue calls, production deployment, or real workloads were used for this model.

Queues currently include 10,000 Free operations/day; a typical consumed message accounts for one write, one read, and one delete. That is roughly 3,333 successful sub-64-KB message deliveries/day before retry operations. Soyuz production's native Queue consumer is not configured, so this is published quota math rather than observed use. See [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/). These products share account-level limits with other workloads.

## Integration gates and limits

- A migration 0013 and A's enrollment, signature verification, heartbeat/operator routes, and registry capability convention are not in this B branch. Activation remains off.
- A's signed Rusty Fossil client and key-persistence crash-window fix are still separate work; no B code relies on #107. This branch adds `ManagedFleetAssignmentApi` as the narrow Rust transport contract and validates assignment scope before reconstructing the canonical Queue envelope. The durable local poll outbox and runtime wiring remain unimplemented and require A's signed client integration; Rust contract tests and workspace checks run in this branch.
- Two-host acceptance requires Marc's separately coordinated local ARM/Docker hosts. This Cloud session has no LAN or Docker-host access and did not run local inference.
- Shared Cloudflare account D1/Worker headroom is not observable here.
- Queue retention recovery is intentionally at-most-once after uncertain send; operator reconciliation is required before retrying an uncertain enqueue.
