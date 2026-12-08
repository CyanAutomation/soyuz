import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const config = JSON.parse(await readFile(new URL("../wrangler.jsonc", import.meta.url), "utf8"));
const varsExample = await readFile(new URL("../.dev.vars.example", import.meta.url), "utf8");
const varsExampleNames = new Set(varsExample.split(/\r?\n/)
  .map((line) => line.match(/^\s*([A-Z][A-Z0-9_]*)=/)?.[1])
  .filter(Boolean));

test("default bootstrap names required credentials and excludes conditional ones", () => {
  const conditionalNames = [
    "KASEKI_SUBMISSION_API_TOKEN",
    "GITHUB_OAUTH_CLIENT_SECRET",
    "SOYUZ_OPERATOR_API_TOKEN",
    "KIRISAME_API_KEY",
  ];

  assert.deepEqual([...config.secrets.required].sort(), [
    "CLIENT_API_TOKEN",
    "SENKU_SOYUZ_API_TOKEN",
    "WORKER_API_TOKEN",
  ]);
  assert.deepEqual(config.secrets.required.filter((name) => !varsExampleNames.has(name)), []);
  assert.deepEqual(conditionalNames.filter((name) =>
    varsExampleNames.has(name) || config.secrets.required.includes(name)), []);
});
