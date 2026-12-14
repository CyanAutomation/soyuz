# Testacoda workload checklist for the released Rusty Fossil worker

**Status:** documentation-only preparation on 14 December 2026. No task was submitted, no Queue was polled, no inference was sent, and no deployment or settings change was made. This checklist keeps historical fixture evidence separate from a proposed live candidate. The existing checklist's zero-live-Queue and zero-inference expectation remains in force until a separate approval explicitly scopes an isolated exception.

Cloudflare's read-only version check confirmed active Soyuz version `8c6c7dc7-c8ea-43d6-9012-c030267a7855` at 100% with `PUBLICATION_DISPATCH_ENABLED=false`. The source configuration also declares `false`. No settings or versions were changed; verify the flag remains false before any separately approved run.

## Historical provenance — #170, #171 and #175

- The verified #170/#171 producer handoff and Kirisame request-capture evidence remains pinned to Testacoda base `4b744aa54afb1d5acfc9436b8b9865febcb48127` and `README.md` blob `98b66347ab5b709095e62e5d827e3ae9b901f7ac`.
- The #175 Worker-restart fixture remains historical evidence for that same base/blob. None of these producer, capture, or restart results was rewritten or rerun for this checklist update.
- The historical #170 export's exact zero-context edit was:

```diff
diff --git a/README.md b/README.md
index 98b6634..19ec99b 100644
--- a/README.md
+++ b/README.md
@@ -14 +14 @@
-These source counts are estimates. See docs/metrics.md for the scan limits and methodology.
+These source counts are estimates. See [docs/metrics.md](docs/metrics.md) for the scan limits and methodology.
```

The complete three-context diff recorded for that historical export has SHA-256 `0a1d68de3ae5a97f67bcfe5d45877cd27934fe09daf001358038789295ff2bfc`. This digest and edit belong only to the historical #170 evidence; they do not validate the new candidate below.

## Proposed live candidate — not executed or authorized

Read-only Git verification on 14 December 2026 confirmed Testacoda `main` at `d3a60d53db788f5148a4645912dc7bd493e34a2e`. Its `README.md` blob is still `98b66347ab5b709095e62e5d827e3ae9b901f7ac`, and line 14 is unchanged from the historical base. Both commit objects and both README tree entries were checked.

The candidate follows the current released Rusty Fossil Testacoda profile's fixed edit (`fossil-workspace` at Rusty Fossil `962cbe887fda608b7f1e9483b8ab115561c14356`). It is a separate candidate from the historical #170 edit:

```diff
diff --git a/README.md b/README.md
index 98b6634..4200201 100644
--- a/README.md
+++ b/README.md
@@ -14 +14 @@
-These source counts are estimates. See docs/metrics.md for the scan limits and methodology.
+These source counts are estimates. See [scan limits and methodology](docs/metrics.md) for the scan limits and methodology.
```

The candidate diff was generated directly from the `d3a60d53db788f5148a4645912dc7bd493e34a2e` checkout. It changes `README.md` only, with one replaced line. If `main` or the README blob changes before a future run, stop and prepare a new candidate. Do not reuse the historical manifest, claim, validation evidence, or authorization; create fresh run and claim identities only after the approval gates below.

## Required released-controller qualification

Before proposing the real workload for GO, require a separately approved native ARM64 qualification of the released Rusty Fossil controller and its matching worker using a dedicated test Queue and fake Soyuz. The qualification must exercise the released controller's Queue intake, the exact candidate edit, trusted validation, one canonical completion, duplicate delivery without a second launch, and zero publication attempts.

The Rusty Fossil 13 December pilot record is not this qualification: its task integration used a local harness with fake Soyuz and mock inference, while the released controller received only a diagnostics smoke with Queue intake paused. It records no released-controller task receipt or live Queue/Soyuz intake. Do not treat that record as approval or as a substitute for the required qualification.

## Separate GO/NO-GO brief — one real Soyuz → Rusty Fossil workload

**Current decision: NO-GO.** Preparation does not authorize the workload. The released-controller qualification above must pass under its own approval, and this one-run scope needs a separate approval afterward.

**Actual Soyuz intake path:** an authenticated `POST /v1/runs` with a fresh idempotency key creates the canonical D1 run and sends its message through `RUN_QUEUE`. Current Soyuz `wrangler.jsonc` binds `RUN_QUEUE` to `soyuz-runs`; Cloudflare's read-only Worker architecture check on 14 December confirmed production version `8c6c7dc7-c8ea-43d6-9012-c030267a7855` at 100% with that outgoing Queue. A separate read-only version-settings check confirmed dispatch is false. Neither check inspected Queue messages. Soyuz's documented HTTP pull consumer is Kaseki. Rusty Fossil has no task-submission endpoint and keeps Queue intake paused by default. No dedicated Soyuz Queue route to Rusty Fossil is established in current Soyuz source. Do not submit this workload through the production route: that would enqueue work for the existing Kaseki consumer, not establish a Rusty Fossil handoff.

**Isolated scope to request after qualification:** one fresh Soyuz admission routed to a dedicated non-production test Queue consumed only by the qualified released Rusty Fossil controller. The approval must name the Soyuz intake/Worker, Queue ID, consumer host, controller and worker digests, exact Testacoda base and diff, and the data-handling route. The fake Soyuz and qualification Queue do not authorize this real run. If the isolated Soyuz-to-Rusty-Fossil route is not configured and verified, the decision remains NO-GO.

The run must use the Testacoda-only profile and `publishMode: none`. The exact task is the single README edit above. Keep production publication dispatch off. The merged checklist still requires zero live Queue and inference calls; the isolated scope below is an explicit exception that needs approval, not a silent change to that checklist.

| Counter or result | Expected for the separately approved run |
| --- | --- |
| Soyuz admission | Exactly one new canonical run with a new idempotency key and run ID. |
| Queue | One message sent to the dedicated test Queue; zero production Queue sends or deliveries. Queue delivery is at-least-once, so retries may increase delivery count, but there must be exactly one accepted claim and one execution launch. |
| Patch | Exactly one changed path (`README.md`) and the one-line candidate diff above; zero other file changes. |
| Validation | Exactly one trusted `passed` result bound to this run, worker, claim, artifact ID/digest, repository, and base commit. |
| Completion | Exactly one successful canonical `run.completed`; zero conflicting terminal results. |
| Senku/JEV | Zero calls. |
| Rusty Fossil model gateway | The real Pi task requires model inference. Current Rusty Fossil source reports observed cost but has no enforced per-run request or cost ceiling. The expected count/cost is therefore not bounded; GO requires a separately approved, enforceable numeric request and cost limit plus the approved data route. Until then, NO-GO. |
| Publication | `publishMode: none`; zero publication intents, zero `KIRISAME.publish` attempts, and zero GitHub writes. |

## Isolated Testacoda intake design in this PR — disabled

The proposed future intake path is `POST /v1/testacoda/runs`, with released-worker callbacks and artifact uploads under `/v1/testacoda/worker/...`. It requires the exact repository, base commit `d3a60d53db788f5148a4645912dc7bd493e34a2e`, README blob `98b66347ab5b709095e62e5d827e3ae9b901f7ac`, fixed one-line README edit, `README.md`-only allowlist, `publishMode: none`, a fresh idempotency key, and the queue label `soyuz-testacoda-intake`.

The handler fails closed unless the explicit Testacoda flag, separate D1, Queue, Queue name, R2 bucket, and distinct client/worker credentials are present. The deployed `TESTACODA_QUEUE` must resolve to the dedicated `soyuz-testacoda-intake` Queue ID, with D1 and R2 IDs separate from production; the name marker alone does not prove those resource IDs. It maps state and artifacts only to those bindings, rejects Kaseki credentials, publication routes and publication outcomes, and disables inference and publication reconciliation for these callbacks. The current production `wrangler.jsonc` does not configure any Testacoda binding; its default `/v1/runs` path and `soyuz-runs` routing remain unchanged.

Local Vitest coverage uses a second local D1 database, fake Queue and R2 bindings, and mocked inference/publication services. It checks target and binding failures, the exact patch artifact and claim-bound validation, one canonical completion, and isolation from the production route. It does not deliver to a live Queue or contact inference, Kaseki, Kirisame, or GitHub.

The checklist's merged zero-live-Queue and zero-inference rule remains active. This adapter and its local fake Queue do not authorize a real Queue delivery. A future delivery on `soyuz-testacoda-intake` needs the separate released-controller ARM64 qualification with its dedicated test Queue and fake Soyuz, followed by a distinct approval for one real Soyuz → Rusty Fossil workload. Immediately before any such run, recheck Testacoda `main`, its README blob, and the exact candidate diff; use fresh run and claim identities and trusted validation bound to that run and claim. This preparation reuses no prior manifest, claim, or authorization.

Only after both approvals and all gates pass may a later task submit work through the isolated path. That task must record the run ID, released controller/worker digests and host, isolated Queue counters, fresh claim and validation IDs, artifact ID/digest, terminal callback ID, model-gateway request/cost counters, and zero Kaseki, publication, and GitHub write counts. No task submission, polling, live inference, deployment, or settings change is part of this preparation.
