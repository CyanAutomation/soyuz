# Soyuz agent guidance

- Use the Node version in `.nvmrc` and install the locked dependencies with `npm ci`.
- After staging JavaScript or TypeScript changes, run `npm run health:changed -- --staged` before committing. Fix or explain introduced findings and report the result in the PR. Report tooling errors as unverified, not a pass.
- Do not auto-fix, broaden exclusions, or suppress findings to clear the audit. Keep existing tests and checks. The PR audit is advisory during the pilot.
