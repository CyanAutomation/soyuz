# Fleet operator runbook

This runbook covers the Soyuz-side node registry and dashboard. It does not authorize production assignment, Queue consumer activation, publication, or a two-host qualification run.

## Access

Sign in with a GitHub account in `SOYUZ_OAUTH_ALLOWED_GITHUB_IDS`. Fleet actions also require the optional OAuth permission `soyuz:fleet:manage`; a session with only `soyuz:read` can view node status but cannot mutate registration or lifecycle state. The dashboard asks for both permissions and displays them on the consent page.

## Enroll and approve

1. A node submits a signed enrollment proof for its stable node ID and lowercase raw Ed25519 public key. Enrollment is pending for ten minutes and starts with no capabilities or assignment capacity.
2. Compare the full SHA-256 fingerprint displayed by Soyuz with the value received through the approved operator channel. Do not approve from node ID alone.
3. Select only the required task capabilities. Approval fixes capacity at one and leaves the node paused.
4. Review heartbeat, software version, architecture, and node identity. Use Enable only after the node is ready for managed assignment.

Pending enrollment expires after ten minutes. The node can retry the same exact key with a fresh signed nonce; Soyuz starts another bounded window. A different key cannot replace the registered node key through enrollment. Use the rotation flow instead.

## Operate lifecycle

- **Drain** stops new managed assignments and permits existing signed run callbacks to finish.
- **Pause** prevents new assignments while keeping the current generation authenticated for existing work.
- **Revoke** immediately denies signed requests. Reconcile an active run before using this emergency action because the node can no longer deliver callbacks.
- **Rotate key** requires a fresh signed proof from the next-generation key, a paused or draining node, and no active claimed, running, or cancellation-requested run. Rotation returns the node to paused state and invalidates the prior generation.
- **Reject** closes a pending enrollment. A rejected ID cannot silently register a different key.

Every action confirms the full key fingerprint and writes an append-only audit record. Audit records, enrollment proofs, and nonce cleanup are bounded by the scheduled retention sweep. Presence comes from signed heartbeat receipt time and canonical run state; a stale or unknown status is not a dispatch authorization signal.

## Activation boundary

Keep `FLEET_ASSIGNMENTS_ENABLED` disabled until a separate production activation has been approved and the native Queue consumer is explicitly configured. Keep publication dispatch disabled unless separately approved. Production D1 migrations `0013`–`0015` are already applied; this repository change does not run or reapply production migrations, change live Worker settings, contact a host, or qualify real inference.

For a future separately approved native consumer switch, use the [native fleet cutover rehearsal](NATIVE-FLEET-CUTOVER-REHEARSAL.md). Its execution worksheet requires runtime resource/version readbacks, exact code and image bindings, D1 receipt/lease reconciliation, a single-consumer gate, and rollback of both controller and consumer configuration.
