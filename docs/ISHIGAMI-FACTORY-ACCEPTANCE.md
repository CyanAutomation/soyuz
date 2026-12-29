# Offline Ishigami factory acceptance

This acceptance suite joins the existing Soyuz Queue, managed-fleet, Senku, and Kirisame contract tests around one bounded task. It runs against the real Soyuz Worker implementation and a disposable local D1 emulator. Queue, Senku, artifact storage, and the publication RPC are deterministic test fixtures. The test does not call production services.

## Pinned scenario

The approved task fixture is the checked-in tests/fixtures/testacoda-publication-metadata.json plus the README pinned to Git blob 98b66347ab5b709095e62e5d827e3ae9b901f7ac. Before building an artifact, the test computes the Git object SHA-1 over the UTF-8 bytes prefixed by blob, byte length, and a NUL byte; a mutated README fixture is rejected. The scenario metadata names Testacoda base commit 4b744aa54afb1d5acfc9436b8b9865febcb48127 and the exact README sentence replacement.

The normal run request and canonical assignment expose the typed repository URL, ref main, task and publication modes, changedFilesAllowlist containing only README.md, and maxDiffBytes 1024. The expected base commit and README blob are included in the task prompt and publication artifact/evidence values; baseSha is not a separate typed assignment field. The fixture pin proves which local README bytes the test used. A base SHA written in a prompt does not prove that a runtime checked out that commit, and this test does not make that claim.

The inspected compatible source tips and interfaces are:

| Repository | Ref inspected | Compatibility evidence |
| --- | --- | --- |
| Soyuz | 71867ec9906c12f8ca358c2565ea53f3fd6bfd98 | Fetched origin/main before changes; this is the PR base. |
| Rusty Fossil | 831f0f90c272389be25b240bd610ad49e41cee6b | The Rusty Fossil fleet-v1.json fixture is byte-identical to Soyuz fixtures/fleet-v1.json. Its managed node uses signed fleet-v1 assignment and claim callback fences. The opt-in managed-fleet fixture uses the same README-only edit and fake inference, and keeps publication off. |
| Senku | b2312e64388c6d18d801138537ce69622af298e8 | Its profile artifact is byte-identical to Soyuz’s pinned src/jev/senku-profiles.v1.json (db1e8807f541565ecf13d9f53ade754fc0b790bb202d979d5e2daa9c5c9d1f8a). The v1 evaluation endpoint and response envelope match the Soyuz adapter. The scenario calls Soyuz’s approved run_operations_triage_v1 profile through a fake binding. |
| Kirisame | f612f85d472ca873e6250efb9a2c608f2a15aba5 | Kirisame’s private PublisherEntrypoint.publish v1 RPC accepts the canonical request JSON plus caller ID and key. Its publication-artifact schema matches Rusty Fossil’s vendored copy apart from a trailing blank line. Soyuz validates publication contract v1 locally and uses its checked-in compatibility fixture; it has no runtime source dependency on the mutable Kirisame branch. |

These are source-inspection pins for this acceptance record, not runtime dependencies or release pins.

## Run the acceptance set

    npm run test:factory-acceptance

The command runs the joined scenario and the focused existing tests for the isolated exact-task intake, native Queue receipt and assignment, signed fleet lifecycle, publication contract and failure paths, advisory authorization, fleet/run retention, and the separate Worker-restart publication fixture. A required case must execute and pass; a missing or skipped case is not evidence of acceptance.

The joined scenario records these outcomes:

| Boundary | Evidence in the scenario | Failure reason exercised |
| --- | --- | --- |
| Exact task and Queue admission | The canonical assignment carries the typed repo URL, main ref, patch/PR modes, README-only allowlist, and 1024-byte diff limit. The task prompt records the fixture's expected base and blob SHA; the test computes and checks the raw README Git blob SHA before artifact construction. | A send reply is lost after the fake accepts the Queue message; a mutated README fixture fails the blob-pin check. |
| Receipt and assignment | The real queue handler writes one canonical D1 receipt; assignment returns the same run and request hash after an uncertain admission is reconciled. | Receipt exists while admission is still admitting; ACK loss is retried; duplicate delivery leaves one receipt. |
| Signed node and claim fence | Ed25519 node proof is checked by Soyuz; a logical assignment replay returns the same claim. | An old callback claim ID is rejected as STALE_CLAIM. |
| Senku advisory | The fake Senku binding returns a valid advisory while the run remains claimed and unchanged. | No provider call is made to a live inference service. |
| Manifest and validation evidence | Soyuz validates the v1 manifest, artifact digest, current claim, and evidence identity against the canonical run. | A workflow path, missing evidence, a client-authenticated evidence attempt, and a mismatched digest cannot authorize an intent. |
| Publication intent and replay | Identical intent replay preserves the publication ID; changed title conflicts. The fake publisher stores one immutable request and returns the same PR result after a simulated lost response. | The publisher sees the exact same request bytes on retry; Soyuz records one published result and leaves run execution completed. |
| Cancellation | A second exact-task run is assigned, started, cancelled, and acknowledged by the signed owner. | Cancelled work produces no publication row or publisher call. |

The new scenario deliberately reports changedFileCount 99 at completion while the manifest contains one file. That count remains worker-reported run data; only a matching, claim-bound validation evidence event plus the immutable manifest can authorize publication.

## Evidence boundaries

The joined test proves Soyuz’s local request, D1, Queue-consumer, signed request, evidence, publication-ledger, and retry behavior. The signed node row is inserted as an already approved fixture, so operator enrollment approval is covered by the separate fleet lifecycle tests. The Queue service is a deterministic in-process fake, and D1 is the local emulator; these do not establish production Cloudflare state, billing, limits, or runtime configuration.

The signed test node is a fixture that can submit host evidence. It does not prove that an actual Rusty Fossil worker container cannot forge host evidence, nor does Soyuz recompute a Git diff from a physical checkout. Rusty Fossil’s pinned offline managed-fleet Docker fixture exercises its trusted host validation and mock inference path with publication disabled. Its own qualification notes say the fixture does not test two independent signed hosts in one run, the released controller path, or physical-host isolation. Those are separate gates.

Soyuz’s MockPublisherEntrypoint is idempotent at the private RPC seam. It is not Kirisame’s GitHub App adapter and does not create or query a real GitHub PR. The checked-in publication contract tests and Kirisame source ref establish contract compatibility; actual GitHub duplicate-PR reconciliation remains a separate integration gate.

The separate Testacoda intake tests cover repository, exact ref/base commit, publication mode, and file-allowlist mismatches before isolated test state or Queue use. That isolated route intentionally disables inference and publication. The joined publication scenario uses the normal Soyuz run route with the exact approved fixture and an explicit test-only repository/base-ref/mode allowlist. On this normal route, the typed ref is main; the prompt's base SHA is a fixture value, not proof of a physical checkout fence.

No live credentials, inference calls, workload PRs, production D1/Queue/Worker changes, deployment, release/signing, or physical host access are part of this suite. Before any two-host work, the next steps are to use separately reviewed compatible Rusty Fossil runtime and worker image digests, prepare the isolated fixture TLS/CA origin and host route, verify independent node identities and the aggregate cap, then run the documented Agentlab/Rurilab drain, restart, and cleanup checks. The current source fixture is not authorization for those operations.
