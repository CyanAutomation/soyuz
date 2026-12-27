# Fleet v1 contract

Fleet v1 uses the existing `soyuz-fleet-v1` Ed25519 request frame and fixture in `fixtures/fleet-v1.json`. Sign the uppercase method, absolute HTTPS URL including query, ordered header values from `src/contracts/fleet-v1.ts` (absent values are empty), and lowercase SHA-256 of the exact body. Join values with LF and no trailing newline. Public keys and signatures are lowercase raw hex. Timestamps are Unix milliseconds within five minutes; each request uses a fresh random 128-bit nonce. Never combine a fleet signature with bearer or proxy credentials.

## Node lifecycle

`POST /v1/worker/fleet/enroll` proves possession of the proposed public key and creates a ten-minute pending enrollment. Repeating an expired pending proof starts a fresh ten-minute window with a fresh signed nonce. Pending enrollment is capped at 100 nodes; expiry cleanup rejects at most 50 pending records per scheduled sweep. The node ID remains stable and public keys are unique across the registry.

Only an allowlisted GitHub account with the OAuth `soyuz:fleet:manage` permission can approve, reject, enable, drain, pause, revoke, or rotate nodes. Every action requires the complete current key fingerprint. Approval pins capacity one and one or both approved capabilities (`task:patch`, `task:inspect`) and leaves the node paused. Enabling is explicit. Draining prevents new assignment while preserving signed callbacks for current work; pausing also prevents new assignment. Revocation invalidates signed requests immediately. Rotation requires a fresh proof from the next key and generation, a paused or draining node, and no claimed, running, or cancellation-requested run.

`POST /v1/worker/fleet/heartbeat` is a signed liveness report. A heartbeat never changes approval, capacity, capabilities, or dispatch eligibility. The dashboard marks presence `unknown` before the first heartbeat, `stale` after 120 seconds, `busy` when canonical run state shows active work, `online` when the node reports activity without an assigned run, and `idle` otherwise. Only server receipt time is used for liveness.

Operator changes are append-only in `fleet_audit`, with GitHub actor ID/login, generation, action, and key fingerprint. Audit retention is 90 days and cleanup deletes at most 100 rows per scheduled sweep. Nonces remain reserved through their signed timestamp plus five minutes, inclusive; cleanup is bounded to 100 expired rows per sweep. Rotation proofs expire within ten minutes and cleanup is bounded to 100 per sweep.

## Worker ownership and assignment

Registered node identities must sign worker run reads, callbacks, artifact uploads, publication manifest uploads, and publication intent requests. The route checks node ID, current generation, current run owner, and exact `run.claimed` callback ID before invoking the existing run-specific authorization. A revoked or rotated generation cannot use the old signature. Registered nodes cannot fall back to the shared worker bearer token. Legacy direct-pull remains available only to unregistered worker identities.

`POST /v1/worker/assignments/claim` requires an enabled `NodePrincipal`. Its reservation checks approved capability, one active slot per node, global concurrency, repository/ref exclusion, canonical run state, and durable Queue receipt. Retry the same logical `requestId` after an uncertain response with a fresh signature nonce. Existing HTTP pull and Queue handling remain intact. Managed assignment is default-off and production activation, publication, and real workload qualification remain separate approvals.

The exact wire types and endpoint security are documented in [`public/openapi.json`](../public/openapi.json). The Rusty Fossil client vectors remain unchanged; this Soyuz change adds no client-side contract requirement. Two-host qualification and live account quota headroom were not measured in this workspace.
