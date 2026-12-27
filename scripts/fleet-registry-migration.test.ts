import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import test from "node:test";
import vectors from "../fixtures/fleet-v1.json" with { type: "json" };
import { verifyFleet, type FleetDatabase } from "../src/contracts/fleet-v1.ts";

function migratedDb() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  const files = readdirSync(new URL("../migrations/", import.meta.url))
    .filter((name) => /^\d+_[a-z0-9_-]+\.sql$/i.test(name))
    .sort();
  for (const name of files) db.exec(readFileSync(new URL(`../migrations/${name}`, import.meta.url), "utf8"));
  return db;
}

function d1(db: DatabaseSync): FleetDatabase {
  return {
    prepare(sql) {
      return {
        bind(...args: SQLInputValue[]) {
          return {
            async first<T>() {
              return (db.prepare(sql).get(...args) as T | undefined) ?? null;
            },
          };
        },
      };
    },
  };
}

test("0013 registry constraints preserve the 0012 schema and the verifier query", async () => {
  const db = migratedDb();
  const vector = vectors[2];
  db.prepare(`INSERT INTO fleet_nodes(node_id,generation,public_key,state,capabilities,capacity,created_at,updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?)`).run(
      "host_A", 1, vector.publicKey, "enabled", '["fixture"]', 2, 1800000000000, 1800000000000,
    );
  const makeSignedRequest = () => new Request(vector.url, {
    method: vector.method,
    body: vector.body,
    headers: { ...vector.headers, "x-fleet-signature": vector.signature },
  });
  assert.deepEqual(await verifyFleet(makeSignedRequest(), d1(db), 1800000000000), {
    nodeId: "host_A", generation: 1, state: "enabled", capabilities: ["fixture"], capacity: 2,
  });
  assert.deepEqual({ ...db.prepare("SELECT node_id,generation,nonce,expires_at FROM fleet_nonces").get() }, {
    node_id: "host_A", generation: 1, nonce: vector.headers["x-fleet-nonce"], expires_at: 1800000300000,
  });
  assert.equal(await verifyFleet(makeSignedRequest(), d1(db), 1800000000000), null, "same signed nonce is rejected");
  assert.equal(db.prepare("SELECT count(*) AS count FROM fleet_nonces").get()?.count, 1, "replay leaves the original reservation intact");
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='runs'").get()?.name, "runs");
  db.close();
});
test("registry rejects malformed identity, generation, lifecycle, capabilities and capacity", () => {
  const db = migratedDb();
  const insert = db.prepare(`INSERT INTO fleet_nodes(node_id,generation,public_key,state,capabilities,capacity,enrollment_expires_at,created_at,updated_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const key = "a".repeat(64);
  insert.run("host_A", 1, key, "pending", '["fixture"]', 1, 200, 100, 100);
  for (const values of [
    ["host.A", 1, "b".repeat(64), "pending", "[]", 1, 200, 100, 100],
    ["host_B", 0, "b".repeat(64), "pending", "[]", 1, 200, 100, 100],
    ["host_B", 1000000000, "b".repeat(64), "pending", "[]", 1, 200, 100, 100],
    ["host_B", 1, "Z".repeat(64), "pending", "[]", 1, 200, 100, 100],
    ["host_B", 1, "b".repeat(64), "surprise", "[]", 1, null, 100, 100],
    ["host_B", 1, "b".repeat(64), "pending", "{}", 1, 200, 100, 100],
    ["host_B", 1, "b".repeat(64), "pending", '["fixture",1]', 1, 200, 100, 100],
    ["host_B", 1, "b".repeat(64), "pending", '[""]', 1, 200, 100, 100],
    ["host_B", 1, "b".repeat(64), "pending", JSON.stringify(Array.from({ length: 33 }, (_, index) => `cap_${index}`)), 1, 200, 100, 100],
    ["host_B", 1, "b".repeat(64), "pending", JSON.stringify(["c".repeat(65)]), 1, 200, 100, 100],
    ["host_B", 1, "b".repeat(64), "pending", "[]", -1, 200, 100, 100],
    ["host_B", 1, "b".repeat(64), "pending", "[]", 65, 200, 100, 100],
    ["host_B", 1, key, "pending", "[]", 1, 200, 100, 100],
    ["host_B", 1, "b".repeat(64), "pending", "[]", 1, null, 100, 100],
    ["host_B", 1, "b".repeat(64), "pending", "[]", 1, 700101, 100, 100],
    ["host_B", 1, "b".repeat(64), "enabled", "[]", 1, 200, 100, 100],
    ["host_B", 1, "b".repeat(64), "pending", "[]", 1, 200, 100.5, 100],
    ["host_B", 1, "b".repeat(64), "pending", "[]", 1, 200, 100, 100.5],
    ["host_B", 1, "b".repeat(64), "pending", "[]", 1, 200.5, 100, 100],
    ["host_B", 1.5, "b".repeat(64), "pending", "[]", 1, 200, 100, 100],
    ["host_B", 1, "b".repeat(64), "pending", "[]", 1.5, 200, 100, 100],
    ["host_B", 1, "b".repeat(64), "pending", "[]", 1, 200, 100, 99],
  ]) assert.throws(() => insert.run(...values), JSON.stringify(values));
  assert.throws(() => db.prepare("UPDATE fleet_nodes SET state='enabled' WHERE node_id='host_A'").run());
  db.prepare("UPDATE fleet_nodes SET state='enabled', enrollment_expires_at=NULL, updated_at=200 WHERE node_id='host_A'").run();
  assert.equal(db.prepare("SELECT state FROM fleet_nodes WHERE node_id='host_A'").get()?.state, "enabled");
  db.close();
});

test("nonces are unique and audit rows are immutable within bounded retention", () => {
  const db = migratedDb();
  db.prepare(`INSERT INTO fleet_nodes(node_id,generation,public_key,state,capabilities,capacity,created_at,updated_at)
    VALUES('host_A', 1, ?, 'enabled', '["fixture"]', 2, 100, 100)`).run("a".repeat(64));
  db.prepare(`INSERT INTO fleet_nodes(node_id,generation,public_key,state,capabilities,capacity,created_at,updated_at)
    VALUES('retired_host', 2, ?, 'revoked', '[]', 0, 100, 100)`).run("b".repeat(64));
  const nonce = db.prepare("INSERT INTO fleet_nonces(node_id,generation,nonce,expires_at) VALUES(?, ?, ?, ?)");
  nonce.run("host_A", 1, "0".repeat(32), 400000);
  assert.throws(() => nonce.run("host_A", 1, "0".repeat(32), 400000));
  assert.throws(() => nonce.run("host_A", 2, "g".repeat(32), 400000));
  assert.throws(() => nonce.run("host_A", 1.5, "1".repeat(32), 400000));
  assert.throws(() => nonce.run("host_A", 1, "2".repeat(32), 400000.5));
  const addAudit = db.prepare(`INSERT INTO fleet_audit(audit_id,node_id,generation,action,actor,key_fingerprint,occurred_at)
    VALUES(?,?,?,?,?,?,?)`);
  addAudit.run("audit-1", "host_A", 1, "enable", "owner-42", "a".repeat(64), 100);
  addAudit.run("audit-2", "retired_host", 2, "pause", "owner-42", "b".repeat(64), 100);
  for (const values of [
    ["", "host_A", 1, "enable", "owner-42", "a".repeat(64), 100],
    ["x".repeat(129), "host_A", 1, "enable", "owner-42", "a".repeat(64), 100],
    ["audit-3", "bad.node", 1, "enable", "owner-42", "a".repeat(64), 100],
    ["audit-4", "x".repeat(65), 1, "enable", "owner-42", "a".repeat(64), 100],
    ["audit-5", "host_A", 1.5, "enable", "owner-42", "a".repeat(64), 100],
    ["audit-6", "host_A", 1, "enable", "owner-42", "a".repeat(64), 100.5],
  ]) assert.throws(() => addAudit.run(...values), JSON.stringify(values));
  assert.throws(() => db.prepare("UPDATE fleet_audit SET action='revoke' WHERE audit_id='audit-1'").run());
  db.prepare("DELETE FROM fleet_nodes WHERE node_id='retired_host'").run();
  assert.equal(db.prepare("SELECT count(*) AS count FROM fleet_audit WHERE node_id='retired_host'").get()?.count, 1,
    "audit history intentionally survives node deletion");
  addAudit.run("audit-recent", "host_A", 1, "pause", "owner-42", "c".repeat(64), Date.now());
  assert.throws(() => db.prepare("DELETE FROM fleet_audit WHERE audit_id='audit-recent'").run());
  assert.equal(db.prepare("DELETE FROM fleet_audit WHERE audit_id='audit-2'").run().changes, 1,
    "expired audit rows can be pruned after retention");
  db.close();
});

test("0015 adds bounded heartbeat metadata and exact next-generation rotation proofs", () => {
  const db = migratedDb();
  const columns = db.prepare("PRAGMA table_info(fleet_nodes)").all() as Array<{ name: string }>;
  assert.ok(columns.some((column) => column.name === "last_heartbeat_at"));
  assert.ok(columns.some((column) => column.name === "reported_active"));
  assert.ok(columns.some((column) => column.name === "software_version"));
  assert.ok(columns.some((column) => column.name === "architecture"));
  const insertNode = db.prepare(`INSERT INTO fleet_nodes(node_id,generation,public_key,state,capabilities,capacity,created_at,updated_at)
    VALUES(?,1,?,'paused','[]',0,100,100)`);
  insertNode.run("host_A", "a".repeat(64));
  insertNode.run("host_B", "b".repeat(64));
  const defaults = db.prepare("SELECT reported_active,last_heartbeat_at FROM fleet_nodes WHERE node_id='host_A'").get();
  assert.deepEqual({ ...defaults }, { reported_active: 0, last_heartbeat_at: null });
  db.prepare("UPDATE fleet_nodes SET reported_active=1,last_heartbeat_at=200,software_version='1.2.3',architecture='arm64' WHERE node_id='host_A'").run();
  assert.throws(() => db.prepare("UPDATE fleet_nodes SET reported_active=2 WHERE node_id='host_A'").run());
  assert.throws(() => db.prepare("UPDATE fleet_nodes SET software_version='bad version' WHERE node_id='host_A'").run());

  const insertRotation = db.prepare(`INSERT INTO fleet_rotation_requests(node_id,generation,public_key,created_at,expires_at)
    VALUES(?,2,?,100,600100)`);
  insertRotation.run("host_A", "c".repeat(64));
  assert.throws(() => insertRotation.run("host_B", "c".repeat(64)), "a candidate key cannot be pending for two nodes");
  assert.throws(() => db.prepare(`INSERT INTO fleet_rotation_requests(node_id,generation,public_key,created_at,expires_at)
    VALUES('host_B',2,?,?,700101)`).run("d".repeat(64), 100), "rotation expiry cannot exceed ten minutes");
  db.close();
});
