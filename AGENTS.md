# Soyuz agent guidance

- Use the Node version in `.nvmrc` and install the locked dependencies with `npm ci`.
- After staging JavaScript or TypeScript changes, run `npm run health:changed -- --staged` before committing. Fix or explain introduced findings and report the result in the PR. Report tooling errors as unverified, not a pass.
- Before pushing or declaring a PR complete, set `TARGET_BRANCH` to the actual PR target branch (for example, `main`) and run `test -n "${TARGET_BRANCH:-}" && git fetch --no-tags origin "refs/heads/$TARGET_BRANCH" && base="$(git merge-base HEAD FETCH_HEAD)" && npm run health:changed -- --base "$base" --gate new-only` from the repository root. This must use the successfully fetched target branch; the staged check alone does not cover earlier commits in the branch. Report clean, warnings, introduced findings, or execution error honestly; fix or explain introduced findings and review warnings. If the target branch, merge base, or audit is unavailable, report unverified rather than a pass.
- Do not auto-fix, broaden exclusions, or suppress findings to clear the audit. Keep existing tests and checks. Successful audit execution is required for a green Fallow check; valid findings remain advisory during the pilot. Review the bounded examples and bounded structured JSON in the PR job artifact (7-day retention), and consult the protected raw audit log for complete findings. Fix introduced/worsened results where practical or explain why they are appropriate, and never report an execution or artifact error as a clean result.

## Programmatic capability parity

- For each meaningful user-visible data read or domain action, provide a documented, typed, tested programmatic equivalent where appropriate. Share domain logic, validation, and authorization across callers. Do not weaken authorization, expose privileged operations outside existing authorization/trust boundaries, or add endpoints for presentation-only behavior. New features should demonstrate parity or document a concise rationale.
- Keep dashboard and service callers on existing typed Worker contracts; preserve signed fleet authentication and publication authorization.
