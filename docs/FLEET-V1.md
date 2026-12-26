# Fleet v1 review contract

A owns src/contracts/fleet-v1.ts. B supplies POST /v1/worker/assignments/claim with {requestId, available} and receives a verified NodePrincipal. Only enabled nodes may claim. Recheck generation, state, approved capability, canonical task policy and capacity in the reservation transaction. Retry the same logical requestId with a fresh nonce. Never infer authority from reported capacity, heartbeat, possession or approval.

Sign UTF-8 LF-separated domain soyuz-fleet-v1, uppercase method, absolute HTTPS URL including query, ordered header values from fields in fleet-v1.ts (absent means empty), lowercase SHA-256 hex of exact body. No trailing newline. Public key and Ed25519 signature use lowercase raw hex. Time is Unix milliseconds within ±300 seconds. Reserve each random 128-bit nonce durably through timestamp + 300 seconds inclusive before dispatch. Reject mixed bearer and signed requests. Transport fixtures use a public test seed of 32 repeated 07 bytes. Payloads exercise framing only. Callback schemas and claim fences remain authoritative. Run heartbeat uses events.

Enrollment POST /v1/worker/fleet/enroll signs {publicKey}. Approval pins the exact key and generation paused. POST /v1/worker/fleet/heartbeat signs {active}. Rotation requires fresh proof and invalidates prior generation. No production assignment provider in A.
