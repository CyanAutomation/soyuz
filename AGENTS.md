# Soyuz agent guidance

- Use the Node version in `.nvmrc` and install the locked dependencies with `npm ci`.
- After staging JavaScript or TypeScript changes, run `npm run health:changed -- --staged` before committing. Fix or explain introduced findings and report the result in the PR. Report tooling errors as unverified, not a pass.
- Before pushing or declaring a PR complete, set `TARGET_BRANCH` to the actual PR target branch (for example, `main`) and run `test -n "${TARGET_BRANCH:-}" && git fetch --no-tags origin "refs/heads/$TARGET_BRANCH" && base="$(git merge-base HEAD FETCH_HEAD)" && npm run health:changed -- --base "$base" --gate new-only` from the repository root. This must use the successfully fetched target branch; the staged check alone does not cover earlier commits in the branch. Report clean, warnings, introduced findings, or execution error honestly; fix or explain introduced findings and review warnings. If the target branch, merge base, or audit is unavailable, report unverified rather than a pass.
- Do not auto-fix, broaden exclusions, or suppress findings to clear the audit. Keep existing tests and checks. The PR audit is advisory during the pilot.
