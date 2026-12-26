export interface NodePrincipal {
  readonly nodeId: string;
  readonly generation: number;
  readonly state: "paused" | "enabled" | "draining" | "revoked";
  readonly capabilities: readonly string[];
  readonly capacity: number;
}
const fields = [
  "x-soyuz-worker-id", "x-fleet-generation", "x-fleet-time", "x-fleet-nonce",
  "x-soyuz-claim-callback-id", "content-type", "x-artifact-name", "x-artifact-kind", "idempotency-key",
];
function bytes(hex: string) {
  return new Uint8Array(hex.match(/../g)!.map(pair => parseInt(pair,16)));
}
export async function verifyFleet(request: Request, publicKey: string, now = Date.now()): Promise<boolean> {
  const values = fields.map(name => request.headers.get(name) ?? "");
  const [node, generation, timestamp, nonce] = values;
  const signature = request.headers.get("x-fleet-signature") ?? "";
  if (!request.url.startsWith("https://") || request.headers.has("authorization")
    || !/^[a-zA-Z0-9_-]{1,64}$/.test(node) || !/^[1-9]\d{0,8}$/.test(generation)
    || !/^\d{13}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > 300000
    || !/^[a-f0-9]{32}$/.test(nonce) || !/^[a-f0-9]{128}$/.test(signature)
    || !/^[a-f0-9]{64}$/.test(publicKey)) return false;
  const digest = await crypto.subtle.digest("SHA-256", await request.clone().arrayBuffer());
  const hash = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,"0")).join("");
  const payload = ["soyuz-fleet-v1",request.method,request.url,...values,hash].join("\n");
  const key = await crypto.subtle.importKey("raw",bytes(publicKey),"Ed25519",false,["verify"]);
  return crypto.subtle.verify("Ed25519",key,bytes(signature),new TextEncoder().encode(payload));
}
