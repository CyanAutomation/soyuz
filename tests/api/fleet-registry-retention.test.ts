import { beforeEach, expect, it } from "vitest";
import { purgeExpiredFleetAudit } from "../../src/api/retention";
import * as support from "../support/api-test-helpers";

const { clearDatabase, testEnv } = support;

beforeEach(clearDatabase);

it("purges at most 100 fleet audit records older than 90 days per scheduled sweep", async () => {
  const { bindings } = testEnv();
  const now = Date.now();
  const cutoffTimestamp = now - 91 * 24 * 60 * 60 * 1000;
  const testId = `audit-retention-${crypto.randomUUID()}`;
  const fingerprint = "a".repeat(64);
  await bindings.DB.batch(Array.from({ length: 150 }, (_, index) => bindings.DB.prepare(`
    INSERT INTO fleet_audit(audit_id,node_id,generation,action,actor,key_fingerprint,occurred_at)
    VALUES(?, 'host_A', 1, 'pause', 'owner-42', ?, ?)
  `).bind(`${testId}-${index}`, fingerprint, cutoffTimestamp)));

  expect(await purgeExpiredFleetAudit(bindings, new Date(now))).toBe(100);
  const afterFirstSweep = await bindings.DB.prepare("SELECT count(*) AS count FROM fleet_audit WHERE substr(audit_id,1,?) = ?")
    .bind(testId.length + 1, `${testId}-`).first<{ count: number }>();
  expect(afterFirstSweep?.count).toBe(50);

  expect(await purgeExpiredFleetAudit(bindings, new Date(now))).toBe(50);
  const afterSecondSweep = await bindings.DB.prepare("SELECT count(*) AS count FROM fleet_audit WHERE substr(audit_id,1,?) = ?")
    .bind(testId.length + 1, `${testId}-`).first<{ count: number }>();
  expect(afterSecondSweep?.count).toBe(0);
});
