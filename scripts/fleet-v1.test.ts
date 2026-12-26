import test from "node:test";
import assert from "node:assert/strict";
import vectors from "../fixtures/fleet-v1.json" with { type: "json" };
import { verifyFleet, verifyFleetProof, type FleetDatabase, type NodePrincipal } from "../src/contracts/fleet-v1.ts";

test("signed bytes bind each header, route, query, body, key and clock", async () => {
  for (const v of vectors) {
    const headers = { ...v.headers, "x-fleet-signature": v.signature };
    const check = (
      changes: Record<string, string> = {},
      url = v.url,
      body = v.body,
      time = 1800000000000,
      key = v.publicKey,
    ) =>
      verifyFleetProof(
        new Request(url, { method: v.method, headers: { ...headers, ...changes }, body: body || undefined }),
        key,
        time,
      );
    assert.ok(await check());
    for (const name of Object.keys(headers))
      assert.equal(await check({ [name]: headers[name as keyof typeof headers] + "x" }), false);
    assert.equal(await check({}, v.url + "?extra"), false);
    if (v.body) assert.equal(await check({}, v.url, v.body + " "), false);
    assert.equal(await check({}, v.url, v.body, 1800000300001), false);
    assert.equal(await check({}, v.url, v.body, 1800000000000, "00".repeat(32)), false);
  }
});

import { DatabaseSync } from "node:sqlite";
const now = 1800000000000;
const vector = vectors[2];
function signed(extra: Record<string, string> = {}) {
  return new Request(vector.url, {
    method: vector.method,
    body: vector.body,
    headers: { ...vector.headers, "x-fleet-signature": vector.signature, ...extra },
  });
}
test("rejects other credentials and folded duplicate signatures", async () => {
  for (const name of [
    "authorization",
    "proxy-authorization",
    "x-api-key",
    "cookie",
    "cf-access-jwt-assertion",
    "cf-access-client-secret",
  ]) {
    assert.equal(
      await verifyFleetProof(signed({ [name]: "credential" }), vector.publicKey, now),
      false,
      name,
    );
  }
  const duplicate = signed();
  duplicate.headers.append("x-fleet-signature", vector.signature);
  assert.equal(await verifyFleetProof(duplicate, vector.publicKey, now), false);
});
test("rejects a forged 64-byte Ed25519 signature", async () => {
  const forged = (vector.signature.startsWith("0") ? "1" : "0") + vector.signature.slice(1);
  assert.match(forged, /^[0-9a-f]{128}$/);
  assert.equal(await verifyFleetProof(signed({ "x-fleet-signature": forged }), vector.publicKey, now), false);
});
test("only one simultaneous attempt receives the registry principal, even at the skew boundary", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE fleet_nodes(node_id TEXT PRIMARY KEY,generation INTEGER,public_key TEXT,state TEXT,capacity INTEGER,capabilities TEXT);
 CREATE TABLE fleet_nonces(node_id TEXT,generation INTEGER,nonce TEXT,expires_at INTEGER,PRIMARY KEY(node_id,generation,nonce))`);
  db.prepare("INSERT INTO fleet_nodes VALUES('host_A',1,?,'enabled',2,'[\"fixture\"]')").run(
    vector.publicKey,
  );
  const adapter = {
    prepare(sql: string) {
      return {
        bind(...args: (string | number)[]) {
          return {
            async first() {
              return db.prepare(sql).get(...args) ?? null;
            },
          };
        },
      };
    },
  } as unknown as FleetDatabase;
  const verify = () => verifyFleet(signed(), adapter, now + 300000);
  const results = await Promise.all([verify(), verify()]);
  assert.deepEqual(results.filter(Boolean), [
    { nodeId: "host_A", generation: 1, state: "enabled", capacity: 2, capabilities: ["fixture"] } satisfies NodePrincipal,
  ]);
  assert.equal(db.prepare("SELECT expires_at FROM fleet_nonces").get()?.expires_at, now + 300000);
  assert.equal(await verify(), null);
  db.exec("DELETE FROM fleet_nonces; UPDATE fleet_nodes SET state='revoked'");
  assert.equal(await verify(), null);
  db.exec("UPDATE fleet_nodes SET state='enabled',generation=2");
  assert.equal(await verify(), null);
  db.close();
  await assert.rejects(verify);
});
