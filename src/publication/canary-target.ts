/** Fixed destination used by the staged operator preflight and policy configuration. */
export const STAGED_CANARY_TARGET = {
  owner: "CyanAutomation",
  repository: "testacoda",
  baseRef: "main",
  mode: "pr",
} as const;

export const STAGED_CANARY_REPOSITORY = `${STAGED_CANARY_TARGET.owner}/${STAGED_CANARY_TARGET.repository}` as const;
