# Fleet intake ADR B-001

**Status:** implementation merged; production activation remains off pending A/B integration and two-host qualification.
**Contract:** additive fleet-v1 assignment endpoint; frozen Rusty Fossil v1.0.11 remains unchanged.
**Owners:** A owns enrollment, signing, registry, operator controls, and the production signing client. B owns the native Soyuz Queue consumer, durable receipt, assignment reservation, and the managed-intake interface in Rusty Fossil.

## Decision

Soyuz's native Cloudflare Worker Queue consumer records a durable D1 receipt for each delivery only after validating the envelope against the immutable canonical run row and request hash. It never executes work or infers a claim. Poison, unknown, mismatched, and transiently unreadable messages are retried; the isolated consumer config sends exhausted retries to a DLQ. Duplicate delivery is idempotent. If D1 is unavailable, the message is retried rather than acknowledged.

The signed `POST /v1/worker/assignments/claim` endpoint reserves an existing queued run only when the native Queue receipt is durable. Its D1 reservation atomically checks the current node ID and generation, enabled state, approved task capability, canonical unstarted run state, one active slot per node, the global concurrency cap, and the same-repository/ref exclusion. The endpoint records an existing `run.claimed` callback ID as the claim fence. Lost-response recovery returns the same still-current assignment for the same node generation and logical request ID. Every transport attempt still needs a fresh fleet nonce. The existing `/started`, cancellation, artifact, and publication fences remain authoritative.

Managed assignment mode defaults off. When enabled, Soyuz rejects the old shared-worker-key claim route so a node cannot take work through both intake paths. The existing Queue and legacy claim path remain available while the cutover is staged. The controller-side managed client must use a local durable logical request ID/outbox and reconcile uncertain responses before requesting another assignment. The signed transport implementation belongs to A; this change deliberately does not copy or depend on the open #107 signing/key-persistence implementation.

## Schema and recovery

Migrations 0013–0015 add the fleet registry/lifecycle state and the `run_intake_receipts` and `fleet_assignment_requests` tables. The production history is already applied through 0015; a future cutover verifies this read-only and does not reapply migrations. Run receipts are keyed by canonical run ID and immutable request hash. A receipt suppresses re-enqueue after native Queue retention. If no receipt exists after configured retention, Soyuz reserves one recovery event before attempting a single exact-ID re-enqueue. If the send result is uncertain, the row is held for operator reconciliation; there is no blind retry or purge.

Only a claim that is still canonical `claimed`, has no `started_at`, and has expired may be released for another claim. A run that reached `running` and later stopped heartbeating is marked suspect for reconciliation; it is never inferred to be unstarted or automatically re-enqueued. Existing callback IDs, cancellation checks, publication records, and artifact authorization remain in force.

## Cutover and rollback

1. Preserve the merged fleet registry, intake, assignment, and lifecycle implementation and existing contract-v1 vectors. Do not repeat implementation or reopen migrations 0013–0015.
2. Run the local D1/Queue emulator suite against actual Soyuz Worker entry points. Verify generated Worker types, local migrations, replay/failure/cancellation behavior, and the single-consumer synthetic Wrangler config.
3. Keep managed assignments and publication dispatch disabled. Do not stage resources or change service bindings in this rehearsal.
4. Complete a separate Rusty Fossil managed-fleet fixture session and later approved two-host qualification: independent synthetic identities, lost-response replay, capacity/ref serialization, cancellation and callback fences, restart recovery, DLQ handling, and retention behavior.
5. A later authorized rollout must confirm registry state, Queue binding, DLQ, D1/account headroom, exact controller image and signer, and old-controller lease reconciliation before switching one consumer. Roll back consumer and controller configuration only after reconciling receipts and active runs. Never purge receipts, reset claim rows, or blindly re-enqueue. Do not roll back or alter frozen Rusty Fossil v1.0.11. See the [native fleet cutover rehearsal](NATIVE-FLEET-CUTOVER-REHEARSAL.md) for the dry-run gates, exact inventory fields, stop criteria, quota worksheet, and rollback sequence.

## Local D1 request-count estimate

The local Vitest instrumentation runs the actual assignment and receipt paths against the D1 emulator. An idle signed assignment attempt issues **6 statements**: **3 native `.first()` calls have no result metadata**, while the three-statement reservation batch returns local metadata totaling **13 rows read and 0 written**. A first native receipt delivery issues **3 statements**: **2 `.first()` calls are unmeasured**, and one `.run()` result reports **1 row read and 3 written**. Duplicate and ACK-loss redelivery each issue **3 statements**: **2 `.first()` calls are unmeasured**, and one `.run()` result reports **1 row read and 0 written**. These are partial emulator measurements, not full endpoint totals, production telemetry, account headroom, or Worker CPU. A `.first()` call may execute a write-returning query, so the measured zero write sum is not evidence that the endpoint wrote nothing. See the [cutover rehearsal quota worksheet](NATIVE-FLEET-CUTOVER-REHEARSAL.md#quota-worksheet).

The legacy five-second claim interval makes **86,400 claim Worker requests/day** across five idle nodes. At one empty claim per node per 60 seconds and one presence request per node per 300 seconds, the illustration falls to **8,640 signed requests/day**: 7,200 claims and 1,440 presence requests. These are request counts only. D1 row totals for the claim and presence operations are not extrapolated because native `.first()` calls expose no row metadata. Measure D1 rows through account metrics for the exact approved workload, including nonce/index writes and cleanup, assignment traffic, retries, admissions, receipts, events, and existing account workloads.

## Local lifecycle instrumentation and quota model

The local D1 harness measured a signed heartbeat plus Fleet status read against two registered nodes and one claimed run: **4 statements**, **3 unmeasured `.first()` calls**, and **1 direct result metadata statement** reporting **11 rows read and 0 written**. A signed `run.started` callback in the same fixture measured **10 statements**, **8 unmeasured `.first()` calls**, and **2 direct result metadata statements** reporting **20 rows read and 12 written**. One expired nonce cleanup measured **3 statements** with direct result metadata totaling **8 rows read and 1 written**. These local emulator values report only results that expose D1 metadata; they are not complete endpoint totals or production billing. They exclude Worker CPU and shared-account traffic.

The replay ledger reserves one nonce per signed HTTP attempt. The prior D1 write estimate inferred `.first()` writes from an `.all()` metadata proxy and is withdrawn; `.first()` returns no metadata, including for write-returning statements. Do not estimate total D1 writes from these local fixtures. Use D1 account metrics for a representative approved workload, including index activity, nonce cleanup, callbacks, retries, and other account traffic. With one signed heartbeat and one idle assignment poll per minute, Worker HTTP request counts are **2,880/day per node**, **5,760/day for two nodes**, and **14,400/day for five nodes**, before dashboards, retries, claims, and callbacks.

A 30-second heartbeat with 60-second assignment polls produces **21,600 Worker HTTP requests/day across five nodes**, before other traffic. No D1 write count follows from that request rate. The two-host production qualification and shared-account metrics were not available in this workspace; this model does not establish host readiness or account quota headroom. Keep nonce replay protection intact and make the quota gate from actual account metrics.

Cloudflare currently documents 100,000 Worker requests/day and 100,000 D1 written rows/day on Free, with five million D1 rows read/day. D1 reads/writes count index activity and deletes. See [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) and [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/). **Actual shared-account headroom is not available here and was not measured.** No Queue calls, production deployment, or real workloads were used for this model.

Queues currently include 10,000 Free operations/day; a typical consumed message accounts for one write, one read, and one delete. That is roughly 3,333 successful sub-64-KB message deliveries/day before retries. Each retry adds a read, and a DLQ transfer adds a write; payloads above 64 KB count in 64-KB chunks. Soyuz production's native Queue consumer is not configured, so this is published quota math rather than observed use. See [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/). These products share account-level limits with other workloads.

## Integration gates and limits

- Soyuz migrations 0013–0015, signed fleet lifecycle, native Queue consumer, durable receipts, and managed assignment reservation are already merged and applied to production D1. This workstream adds local rehearsal coverage and operational cutover guidance only.
- The signed Rusty Fossil client, key-persistence recovery, durable local poll outbox, and runtime wiring remain a separate integration gate. No cross-repository wire contract or golden vector was changed here.
- Two-host acceptance requires the separately coordinated local ARM/Docker hosts. This Cloud session has no LAN, Agentlab, or Rurilab access and did not run local inference.
- Shared Cloudflare account D1/Worker/Queue headroom and billable CPU are not observable from the local fixture.
- Queue retention recovery is intentionally at-most-once after uncertain send; operator reconciliation is required before retrying an uncertain enqueue.
