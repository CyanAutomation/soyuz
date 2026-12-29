import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("fleet local Wrangler config uses an isolated queue and bounded DLQ", () => {
  const config = JSON.parse(readFileSync(new URL("../wrangler.fleet-test.jsonc", import.meta.url), "utf8"));
  const producer = config.queues.producers[0];
  const consumer = config.queues.consumers[0];

  assert.equal(config.name, "soyuz-fleet-intake-local");
  assert.deepEqual(producer, { binding: "RUN_QUEUE", queue: "soyuz-runs-fleet-local" });
  assert.deepEqual(consumer, {
    queue: "soyuz-runs-fleet-local",
    max_batch_size: 10,
    max_batch_timeout: 5,
    max_retries: 5,
    retry_delay: 5,
    dead_letter_queue: "soyuz-runs-fleet-local-dlq",
  });
  assert.notEqual(producer.queue, "soyuz-runs");
  assert.notEqual(consumer.dead_letter_queue, producer.queue);
});

test("production Wrangler config stays producer-only with managed assignment and publication off", () => {
  const config = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"));

  assert.deepEqual(config.queues.producers, [{ binding: "RUN_QUEUE", queue: "soyuz-runs" }]);
  assert.equal(config.queues.consumers?.length ?? 0, 0);
  assert.equal(config.vars.FLEET_ASSIGNMENTS_ENABLED, undefined);
  assert.equal(config.vars.PUBLICATION_DISPATCH_ENABLED, "false");
});

test("OpenAPI publishes the signed assignment request and exact claim fence", () => {
  const contract = JSON.parse(readFileSync(new URL("../public/openapi.json", import.meta.url), "utf8"));
  const operation = contract.paths["/v1/worker/assignments/claim"].post;
  const assignment = contract.components.schemas.FleetAssignment;

  assert.deepEqual(operation.security, [{ FleetNodeSignature: [] }]);
  assert.equal(operation.requestBody.content["application/json"].schema.$ref,
    "#/components/schemas/FleetAssignmentRequest");
  assert.deepEqual(assignment.required, [
    "runId", "contractVersion", "createdAt", "correlationId", "requestId", "requestHash",
    "claimCallbackId", "claimExpiresAt", "request", "scope",
  ]);
  assert.equal(assignment.properties.claimCallbackId.format, "uuid");
  assert.equal(contract.components.securitySchemes.FleetNodeSignature.name, "X-Fleet-Signature");
});
