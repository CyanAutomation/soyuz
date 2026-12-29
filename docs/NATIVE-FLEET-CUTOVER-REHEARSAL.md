# Native fleet intake cutover rehearsal

This is the Soyuz-side preflight and recovery checklist for a future, separately approved switch from the HTTP-pull Queue consumer to the native Worker consumer and signed managed assignments. It documents the production control sequence; this rehearsal changes no production Worker, D1, Queue, DLQ, service binding, fleet node, publication setting, or workload.

The local proof uses the real Soyuz Worker entry points with synthetic signing keys and local D1/Queue fixtures. It does not run a Rusty Fossil controller, inference, Docker, GitHub publication, or a live Queue. Existing contract version 1 and the golden vectors in `fixtures/fleet-v1.json` remain unchanged. Migration 0013–0015 are already in the production migration history; never reapply or edit them for this cutover.

## Local rehearsal coverage

`tests/native-queue.test.ts` exercises `src/index.ts`'s native `queue` handler and the actual submit, assignment, lifecycle, worker callback, and cancellation routes against the Cloudflare Vitest D1 emulator. Covered boundaries include:

- Producer send accepted with a lost response; the run stays `admitting`, receives a durable receipt, and is claimed only after reconciliation sets it to `queued`.
- Durable receipt followed by an ACK exception/crash; redelivery writes no second receipt and later ACKs.
- Duplicate and out-of-order deliveries; receipt identity remains canonical and two distinct eligible runs can be assigned once each.
- Malformed, unknown, mismatched, wrong-Queue, and transient D1 failures; messages are retried rather than ACKed.
- Paused/draining eligibility, disabled assignment mode, rejection of shared-key claim while managed mode is enabled, assignment replay with the same logical request ID, capacity/repository-ref serialization, and claim fencing/recovery.
- Cancellation while draining; the current signed owner can finish the already claimed run while the draining node receives no new assignment.
- Local D1 statement counts and direct result metadata for idle polls and receipt insert/replay. Native `.first()` calls are counted separately because they return no metadata. A read-only local fixture comparison uses a second execution of the same SQL and bindings with `.all()` as an emulator metadata proxy; it does not estimate billed rows for `.first()` or production usage.

Run focused checks with:

```sh
npx vitest run tests/native-queue.test.ts tests/api/fleet-lifecycle.test.ts tests/api/reconciliation-api.test.ts
node --test scripts/fleet-test-config.test.mjs
```

`wrangler.fleet-test.jsonc` declares one native consumer, the same isolated local producer Queue, five retries, and a separate DLQ. `wrangler.jsonc` remains producer-only with managed assignment unset and publication dispatch false. The source configuration test cannot establish remote consumer inventory; the readback gate below is mandatory.

## Contract handoff for the separate Rusty Fossil fixture session

Use the existing versioned fixtures and contract unchanged:

1. Start from a Soyuz-created canonical Queue v1 envelope and the `requestHash` returned by `POST /v1/worker/assignments/claim`.
2. Claim with the synthetic fleet v1 signer and body `{ "requestId": <stable UUID>, "available": 1 }`. Persist the logical request ID and assignment intent before treating the response as durable.
3. Simulate response loss after D1 commits the assignment. Retry the same logical request ID with a new fleet nonce and compare the complete assignment, including run ID, request hash, scope, and claim callback fence.
4. Exercise `/started`, cancellation, and a stale signed callback after an unstarted claim expires and is replaced. Start only after the current `/started` response is accepted and the fixture’s local start authorization is durable.
5. Compare signatures with `fixtures/fleet-v1.json`; Queue envelope fields with `src/contracts/queue-message.ts`; and assignment response fields with the existing OpenAPI contract. Add a new contract version/vector only if an incompatibility is demonstrated and approved. Keep all keys and run IDs synthetic.

The handoff is contract rehearsal only. Rusty Fossil owns its test session, signer persistence, local outbox, runtime integration, scheduler, and execution gates. Soyuz owns this Worker test coverage and this runbook. Coordinated host qualification remains a separate approval.

## Execution record: fill only during an approved operation

Record opaque identifiers and immutable digests at execution time. Do not put credentials or signing material in the record.

| Field | Value at execution |
| --- | --- |
| Approval/change record and operator |  |
| Timestamp and timezone |  |
| Soyuz source SHA and Worker version ID |  |
| Verified Worker bundle/provenance digest |  |
| Old controller image digest and build SHA |  |
| New controller image digest and build SHA |  |
| D1 opaque ID; binding name; observed migrations 0013, 0014, 0015 |  |
| Queue opaque ID/name; producer binding; retention |  |
| Old HTTP-pull consumer identity and full retry/visibility settings |  |
| DLQ opaque ID/name; configured target and current consumer inventory |  |
| Old/new controller durable job-index snapshot/reference |  |
| Native consumer version/config readback and timestamp |  |
| Assignment flag, concurrency cap, publication flag readback |  |
| Account plan and current D1/Worker/Queue usage snapshot |  |

The supplied read-only snapshot for 29 December reports: latest Soyuz version at 100%; publication dispatch false; `RUN_QUEUE` bound to `soyuz-runs`; one HTTP-pull consumer; the DLQ has no consumer; and native intake/assignments off. These observations are a planning baseline only. Re-read every setting and record opaque IDs during an approved operation. They do not prove current Queue backlog, D1 state, controller leases, or account quota headroom.

## Preflight and gates

### Gate 0: freeze the release inputs

- Pin the Soyuz source SHA, validated bundle digest, Worker version ID, new controller image digest, and old controller image digest. Confirm that these exact artifacts are the ones under review.
- Read the production D1 migration history. Confirm 0013, 0014, and 0015 are already applied and compatible. No migration command is part of this cutover.
- Read back current Worker producer binding, HTTP-pull consumer and retry settings, Queue retention, DLQ destination, DLQ consumer inventory, controller poll state, fleet state, assignment flag, global cap, and publication dispatch setting.
- Check account-plan quota limits and current usage from Cloudflare metrics. Calculate headroom after existing account workloads. Local numbers below are not account headroom.

**Stop** on an unknown resource identity, migration mismatch, artifact digest mismatch, missing DLQ, conflicting setting, or unavailable quota data.

### Gate 1: inventory every outstanding job and lease

- Pause old-controller intake/polling through its approved control. Keep the canonical producer available only if the owning operator’s intake plan allows it; otherwise pause new run admission through that caller’s established control.
- Snapshot the old controller’s durable job index, pending claim intents, local run mappings, Queue lease IDs, ACK/retry outbox, and active execution IDs. Do not rely on process memory.
- Reconcile each Queue message/run ID to canonical Soyuz state, receipt state, owner, claim callback ID, started timestamp, cancellation state, and controller job record. Include `admitting`, `queued`, `claimed`, `running`, `cancel_requested`, terminal, and unresolved records.
- For each lease, prove ACK from the controller’s durable ACK record or reconcile its redelivery with the exact canonical run and durable host mapping. An empty Queue peek/backlog is not evidence that all prior leases were acknowledged.
- Resolve every started or cancellation-requested run with its current owner. Let only a canonical `claimed` run with no `started_at` expire and recover. A stale heartbeat, old lease, or missing host response does not prove that execution stopped.

**Stop** on any unowned message, unmatched host mapping, uncertain send/ACK, active run without a verified owner, stale signed attempt that cannot be fenced, or duplicate local execution record. Preserve unresolved work for operator reconciliation.

### Gate 2: switch one consumer at a time

1. Confirm old-controller intake is paused and all leases/claims are reconciled or explicitly held with an owner and next action.
2. Disable the old HTTP-pull consumer and read back that it is disabled. Record its configuration and identifiers for rollback.
3. Enable the native Worker consumer for the exact Queue binding, with finite retries and the recorded DLQ target. Read back exactly one active consumer for that Queue and no active pull consumer. Confirm the producer still targets the intended Queue.
4. Keep managed assignment off while the native consumer records durable receipts. Keep publication dispatch false.
5. Reconcile `admitting`, `queued`, receipt, claim, and host-index state against the same run IDs. Do not purge receipts or replay the DLQ. Correct the cause before any poison-message redrive.
6. Enable managed assignments only after the separate Rusty Fossil contract/session and durable local intent/outbox checks pass, the signed node is explicitly enabled with capacity/capability reviewed, and the exact worker/code bindings have been read back. Use the approved concurrency cap and preserve repo/ref serialization.

**Stop** on any dual consumer, missing or mismatched DLQ target, producer/consumer Queue mismatch, unexpected Worker version, receipt/hash mismatch, unexplained backlog movement, D1 error, assignment to a paused/draining/revoked node, or evidence of more than one active owner for a run or repository/ref.

## Quota worksheet

Cloudflare [documents that D1 `.first()` returns a row, a requested column value, or `null`, and returns no metadata](https://developers.cloudflare.com/d1/worker-api/prepared-statements/#first). The wrapper therefore calls native `.first()` with the original optional column name and records those calls as unmeasured. Local regressions compare native `.first()` with `.all()` in a separate execution using identical SQL and bindings for the actual run-list and canonical-receipt query shapes. They cover two matching rows, column projection, and no matching row; these comparisons verify result behavior only. The `.all()` `rows_read` and `rows_written` values are labeled a same-query emulator proxy and are not attributed to `.first()` or treated as server-billed usage.

The actual assignment endpoint currently issues **6 D1 statements**, of which **3 are native `.first()` calls with unmeasured row metadata**. The other three are the reservation batch; its local D1 emulator result metadata totals **13 rows read and 0 rows written**. A first native receipt delivery issues **3 statements**, with **2 unmeasured `.first()` calls** and one `.run()` result reporting **1 row read and 3 rows written**. Duplicate/ACK-loss redelivery also issues **3 statements**, with **2 unmeasured `.first()` calls** and one `.run()` result reporting **1 row read and 0 rows written**. These are partial local emulator measurements, not full endpoint totals, production telemetry, or billable D1 rows. In particular, a `.first()` call can execute a write-returning query, so a zero `rows_written` sum for the measured results does not mean the endpoint wrote zero rows.

Use measured workload rates rather than these values as a guarantee:

```text
assignment requests/day/node = 86,400 / assignment_poll_seconds
heartbeat requests/day/node = 86,400 / heartbeat_seconds
D1 rows/day = account metrics for assignment, heartbeat, admission,
              callback, dashboard, reconciliation, cleanup, and retry queries
```

At one assignment poll and one heartbeat each minute, two nodes make **5,760 Worker HTTP requests/day** and five nodes make **14,400**, before claims, callbacks, dashboards, or retries. With a 30-second heartbeat and 60-second assignment polls, five nodes make **21,600 Worker HTTP requests/day** before other calls. No D1 row total is derived from these request counts because the actual endpoints use `.first()` calls whose result metadata is unavailable. Obtain D1 reads and writes from account metrics for the exact approved workload and include other account traffic before making a quota decision.

For Queue operations, a successful sub-64-KB message usually costs one write, one read, and one delete. Each retry adds a read; reaching the retry limit and writing to a DLQ adds a DLQ write. Larger messages count in 64-KB chunks. Polling an idle assignment endpoint does not use Queue operations. Use actual sent/delivered/retried/DLQ counts and account usage; do not treat this formula as an account-specific bill.

Cloudflare’s published docs currently list Workers Free at 100,000 requests/day, D1 Free at 5 million rows read/day and 100,000 rows written/day, and Queues Free at 10,000 operations/day. A typical sub-64-KB consumed Queue message uses one write, one read, and one delete; retries add reads and DLQ transfer adds a write. D1 usage must come from D1 metrics; a local emulator and the `.all()` proxy do not establish billable row counts for `.first()`. D1 query wait time is not Worker CPU time, and local tests do not measure billable CPU. At an approved future test, collect Worker CPU and wall time from invocation metrics and reconcile D1 rows and Queue operations with account-level metrics. Shared-account usage, plan, current headroom, and billable CPU were not measured for this rehearsal. See [Workers limits](https://developers.cloudflare.com/workers/platform/limits/), [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/), and [Queues pricing](https://developers.cloudflare.com/queues/platform/pricing/).

## Rollback and recovery

Rollback is a consumer, controller, and database-state operation; a Worker version rollback alone is insufficient.

1. Stop new managed assignment polling and preserve the signed owner, callback fence, and local durable job state for every active assignment. Do not revoke or rotate a node with an active run.
2. Pause admission as needed. Inventory canonical runs, durable receipts, assignment request rows, controller leases/outboxes, Queue/DLQ state, and every active execution again. Keep unresolved work held with an operator and next action.
3. Disable managed assignment, then disable the native consumer and verify the readback. Restore the recorded HTTP-pull consumer configuration and the matching old controller image only after its lease/job ledger is reconciled. Never run both consumers together.
4. Keep D1 migrations and all receipt/assignment/audit rows. Do not rollback migrations, reset ownership, delete receipts, or re-enqueue from an empty backlog assumption. Resume only after each existing run maps to one durable controller record and exact ACK/recovery state.
5. Allow only the canonical expired, unstarted claim path to recover automatically. Resolve running, cancellation-requested, uncertain, and DLQ work under the existing operator/run lifecycle. Keep publication dispatch false unless separately approved.

**Rollback stop criteria:** mismatch between Worker and controller digest, missing durable host state, an active run with an uncertain executor, contradictory ACK/receipt evidence, unexplained DLQ growth, D1 read/write errors, a stale callback accepted after replacement, or inability to read back exactly one consumer. Leave intake paused until reconciled; do not enable an automatic fallback.
