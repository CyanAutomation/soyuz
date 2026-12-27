export type FleetNodeLifecycleState = "pending" | "paused" | "enabled" | "draining" | "revoked" | "rejected";
export type FleetHeartbeatState = Extract<FleetNodeLifecycleState, "paused" | "enabled" | "draining">;
export type FleetNodePresence = "online" | "idle" | "busy" | "stale" | "unknown";
export type FleetNodeCapability = "task:patch" | "task:inspect";

export interface FleetHeartbeatResult {
  accepted: true;
  recorded: boolean;
  state: FleetHeartbeatState;
  lastHeartbeatAt: string | null;
}

export interface NodePrincipal {
  readonly nodeId: string;
  readonly generation: number;
  readonly state: Exclude<FleetNodeLifecycleState, "pending" | "rejected">;
  readonly capabilities: readonly string[];
  readonly capacity: number;
}

export interface FleetNodeStatus {
  nodeId: string;
  generation: number;
  state: FleetNodeLifecycleState;
  fingerprint: string;
  capacity: number;
  capabilities: string[];
  presence: FleetNodePresence;
  lastHeartbeatAt: string | null;
  reportedActive: boolean;
  activeRunId?: string;
  softwareVersion?: string;
  architecture?: string;
  enrollmentExpiresAt?: string;
  rotation?: { generation: number; fingerprint: string; expiresAt: string | null };
}

export type FleetNodeAction =
  | { action: "approve"; expectedFingerprint: string; capacity: 1; capabilities: FleetNodeCapability[] }
  | { action: "reject" | "enable" | "drain" | "pause" | "revoke" | "rotate"; expectedFingerprint: string };

export interface FleetEnrollmentProof { publicKey: string }

export interface FleetHeartbeatReport {
  active: 0 | 1;
  softwareVersion?: string;
  architecture?: string;
}
const fields = [
  "x-soyuz-worker-id",
  "x-fleet-generation",
  "x-fleet-time",
  "x-fleet-nonce",
  "x-soyuz-claim-callback-id",
  "content-type",
  "x-artifact-name",
  "x-artifact-kind",
  "idempotency-key",
];
function bytes(hex: string) {
  return new Uint8Array(hex.match(/[0-9a-f]{2}/gi)!.map((pair) => parseInt(pair, 16)));
}
const incompatible = [
  "authorization",
  "proxy-authorization",
  "x-api-key",
  "cookie",
  "cf-access-jwt-assertion",
  "cf-access-client-secret",
];

// Proof of possession only. This cannot authorize dispatch.
export async function verifyFleetProof(
  request: Request,
  publicKey: string,
  now = Date.now(),
): Promise<boolean> {
  const values = fields.map((name) => request.headers.get(name) ?? "");
  const [node, generation, timestamp, nonce] = values;
  const signature = request.headers.get("x-fleet-signature") ?? "";
  if (
    !request.url.startsWith("https://") ||
    incompatible.some((name) => request.headers.has(name)) ||
    !/^[a-zA-Z0-9_-]{1,64}$/.test(node) ||
    !/^[1-9]\d{0,8}$/.test(generation) ||
    !/^\d{13}$/.test(timestamp) ||
    Math.abs(now - Number(timestamp)) > 300000 ||
    !/^[a-f0-9]{32}$/.test(nonce) ||
    !/^[a-f0-9]{128}$/.test(signature) ||
    !/^[a-f0-9]{64}$/.test(publicKey)
  )
    return false;
  const digest = await crypto.subtle.digest("SHA-256", await request.clone().arrayBuffer());
  const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  const payload = ["soyuz-fleet-v1", request.method, request.url, ...values, hash].join("\n");
  const key = await crypto.subtle.importKey("raw", bytes(publicKey), "Ed25519", false, ["verify"]);
  return crypto.subtle.verify("Ed25519", key, bytes(signature), new TextEncoder().encode(payload));
}

export interface FleetDatabase {
  prepare(sql: string): { bind(...args: unknown[]): { first<T>(): Promise<T | null> } };
}

interface RegistryRow {
  public_key: string;
  state: NodePrincipal["state"];
  capabilities: string;
  capacity: number;
}

// Recheck the complete snapshot in the same statement that consumes the nonce.
// A concurrent rotation, revocation or policy change must invalidate this proof.
export async function verifyFleet(
  request: Request,
  db: FleetDatabase,
  now = Date.now(),
): Promise<NodePrincipal | null> {
  const nodeId = request.headers.get("x-soyuz-worker-id") ?? "";
  const generation = Number(request.headers.get("x-fleet-generation"));
  if (!Number.isSafeInteger(generation) || generation < 1) return null;
  const row = await db
    .prepare(
      `
    SELECT public_key, state, capabilities, capacity FROM fleet_nodes
    WHERE node_id = ? AND generation = ? AND state IN ('paused','enabled','draining')
  `,
    )
    .bind(nodeId, generation)
    .first<RegistryRow>();
  if (!row || !(await verifyFleetProof(request, row.public_key, now))) return null;
  const capabilities: unknown = JSON.parse(row.capabilities);
  if (
    !Array.isArray(capabilities) ||
    !capabilities.every((value) => typeof value === "string") ||
    !Number.isSafeInteger(row.capacity) ||
    row.capacity < 0
  )
    return null;
  const expiresAt = Number(request.headers.get("x-fleet-time")) + 300000;
  const reserved = await db
    .prepare(
      `
    INSERT INTO fleet_nonces(node_id, generation, nonce, expires_at)
    SELECT node_id, generation, ?, ? FROM fleet_nodes
    WHERE node_id = ? AND generation = ? AND public_key = ? AND state = ?
      AND capabilities = ? AND capacity = ?
    ON CONFLICT(node_id, generation, nonce) DO NOTHING RETURNING nonce
  `,
    )
    .bind(
      request.headers.get("x-fleet-nonce"),
      expiresAt,
      nodeId,
      generation,
      row.public_key,
      row.state,
      row.capabilities,
      row.capacity,
    )
    .first();
  return reserved ? { nodeId, generation, state: row.state, capabilities, capacity: row.capacity } : null;
}
