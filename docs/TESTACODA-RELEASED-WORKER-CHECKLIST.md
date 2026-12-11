# Testacoda workload checklist for the released Rusty Fossil worker

**Status:** prepared for a later approved workload; no producer run or publication was performed for this checklist.

Use the released Rusty Fossil worker against the pinned Testacoda base below. This is one README edit with one validation result. Soyuz production publication dispatch remains disabled.

## Pinned input and exact edit

- Repository: `CyanAutomation/testacoda`
- Base ref: `main`
- Base commit: `4b744aa54afb1d5acfc9436b8b9865febcb48127`
- `README.md` base blob: `98b66347ab5b709095e62e5d827e3ae9b901f7ac`
- Task: Link the README's metrics methodology path.
- Changed path: `README.md` only, operation `modify`.

Exact changed hunk (zero context):

```diff
diff --git a/README.md b/README.md
index 98b6634..19ec99b 100644
--- a/README.md
+++ b/README.md
@@ -14 +14 @@
-These source counts are estimates. See docs/metrics.md for the scan limits and methodology.
+These source counts are estimates. See [docs/metrics.md](docs/metrics.md) for the scan limits and methodology.
```

The complete three-context diff generated from the checked-in synthetic fixture has SHA-256 `0a1d68de3ae5a97f67bcfe5d45877cd27934fe09daf001358038789295ff2bfc`, matching the verified #170 export's `change.diff` digest. Verify the released worker's output against its trusted evidence and these pins. Do not substitute or recreate the private producer export or Kirisame request capture.

## Evidence and terminal result

- Record the released Rusty Fossil worker revision and host identity from trusted release/runtime evidence.
- Verify the current Testacoda base commit and README blob before editing.
- Require one manifest entry for `README.md`, with the pinned base blob, the exact diff above, and byte length and SHA-256 matching the new README content.
- Require trusted validation evidence bound to the same Soyuz run, worker claim, artifact ID, artifact digest, repository, and base commit. The evidence outcome must be `passed`.
- Require exactly one terminal `run.completed` result with success for that run. Reject a second or conflicting terminal result.
- Keep Soyuz production dispatch off. The run may create one authorized intent, but require zero publication attempts, zero `KIRISAME.publish` calls, zero GitHub writes, and no live Queue or inference call.

## Completion record

Record the run ID, released worker revision/host, base commit, README base blob, artifact ID and digest, validation evidence ID, terminal callback ID, and the observed zero counts for publication, GitHub writes, Queue delivery, and inference. Leave execution and publication to a separately authorized task.
