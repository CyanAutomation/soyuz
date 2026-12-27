import { QueuedRunSchema } from "../contracts/queue-message";
import type { Env } from "../env";
import { stableStringify } from "../lib/canonical-json";

const MAX_QUEUE_MESSAGE_BYTES = 96 * 1024;
const RETRY_DELAY_SECONDS = 5;

interface QueueMessage<T = unknown> {
  readonly body: T;
  readonly id?: string;
  readonly attempts?: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface QueueBatch<T = unknown> {
  readonly queue: string;
  readonly messages: readonly QueueMessage<T>[];
}

interface CanonicalQueueRun {
  id: string;
  contract_version: string;
  request_hash: string;
  request_json: string;
  created_at: string;
  correlation_id: string;
  request_id: string;
  expires_at: string;
}

type IntakeResult = { accepted: true } | { accepted: false; reason: string };

export async function consumeRunQueue(batch: QueueBatch<unknown>, env: Env): Promise<void> {
  const expectedQueue = env.RUN_QUEUE_NAME?.trim() || "soyuz-runs";
  if (batch.queue !== expectedQueue) {
    for (const message of batch.messages) {
      retry(message, "QUEUE_IDENTITY_MISMATCH");
    }
    return;
  }
  for (const message of batch.messages) {
    try {
      const result = await persistReceipt(env, batch.queue, message.body);
      if (!result.accepted) {
        retry(message, result.reason);
        continue;
      }
      message.ack();
    } catch (error) {
      console.warn(JSON.stringify({
        event: "soyuz_queue_intake_retry",
        reasonCode: "DURABLE_RECEIPT_UNAVAILABLE",
        queue: batch.queue,
        messageId: safeMessageId(message.id),
        errorClass: error instanceof Error ? error.name : "Error",
      }));
      message.retry({ delaySeconds: RETRY_DELAY_SECONDS });
    }
  }
}

async function persistReceipt(env: Env, queueName: string, body: unknown): Promise<IntakeResult> {
  const validated = validateQueueEnvelope(body);
  if ("accepted" in validated) return validated;
  const { envelope, canonicalRequest } = validated;
  const canonical = await env.DB.prepare(`
    SELECT id, contract_version, request_hash, request_json, created_at, correlation_id, request_id, expires_at
    FROM runs WHERE id = ?
  `).bind(envelope.runId).first<CanonicalQueueRun>();
  if (!canonical) return { accepted: false, reason: "CANONICAL_RUN_UNKNOWN" };
  if (!matchesCanonicalEnvelope(canonical, envelope, canonicalRequest)) {
    return { accepted: false, reason: "CANONICAL_RUN_MISMATCH" };
  }
  if (!Number.isFinite(Date.parse(canonical.expires_at)) || Date.parse(canonical.expires_at) <= Date.now()) {
    return { accepted: false, reason: "CANONICAL_RUN_EXPIRED" };
  }

  return storeReceipt(env, queueName, envelope, canonical, canonicalRequest);
}

function validateQueueEnvelope(body: unknown):
  | { accepted: false; reason: string }
  | { envelope: ReturnType<typeof QueuedRunSchema.parse>; canonicalRequest: string } {
  let serialized: string;
  try {
    serialized = JSON.stringify(body);
  } catch {
    return { accepted: false, reason: "INVALID_JSON_OBJECT" };
  }
  if (typeof serialized !== "string" || new TextEncoder().encode(serialized).byteLength > MAX_QUEUE_MESSAGE_BYTES) {
    return { accepted: false, reason: "MESSAGE_SIZE_INVALID" };
  }
  const parsed = QueuedRunSchema.safeParse(body);
  if (!parsed.success || !body || typeof body !== "object" || Array.isArray(body)) {
    return { accepted: false, reason: "ENVELOPE_INVALID" };
  }
  return { envelope: parsed.data, canonicalRequest: stableStringify(parsed.data.request) };
}

function matchesCanonicalEnvelope(
  canonical: CanonicalQueueRun,
  envelope: ReturnType<typeof QueuedRunSchema.parse>,
  canonicalRequest: string,
): boolean {
  return canonical.contract_version === envelope.contractVersion
    && canonical.request_json === canonicalRequest
    && canonical.created_at === envelope.createdAt
    && canonical.correlation_id === envelope.correlationId
    && canonical.request_id === envelope.requestId;
}

async function storeReceipt(
  env: Env,
  queueName: string,
  envelope: ReturnType<typeof QueuedRunSchema.parse>,
  canonical: CanonicalQueueRun,
  canonicalRequest: string,
): Promise<IntakeResult> {
  const receivedAt = new Date().toISOString();
  await env.DB.prepare(`
    INSERT INTO run_intake_receipts (run_id, request_hash, queue_name, received_at)
    SELECT id, request_hash, ?, ? FROM runs
    WHERE id = ? AND contract_version = ? AND request_hash = ? AND request_json = ?
      AND created_at = ? AND correlation_id = ? AND request_id = ? AND expires_at > ?
    ON CONFLICT(run_id) DO NOTHING
  `).bind(
    queueName,
    receivedAt,
    envelope.runId,
    envelope.contractVersion,
    canonical.request_hash,
    canonicalRequest,
    envelope.createdAt,
    envelope.correlationId,
    envelope.requestId,
    receivedAt,
  ).run();
  const receipt = await env.DB.prepare(`
    SELECT run_id, request_hash, queue_name FROM run_intake_receipts WHERE run_id = ?
  `).bind(envelope.runId).first<{ run_id: string; request_hash: string; queue_name: string }>();
  if (!receipt) throw new Error("Durable intake receipt was not visible after insert");
  if (receipt.request_hash !== canonical.request_hash || receipt.queue_name !== queueName) {
    return { accepted: false, reason: "DURABLE_RECEIPT_CONFLICT" };
  }
  return { accepted: true };
}

function retry(message: QueueMessage, reason: string): void {
  console.warn(JSON.stringify({
    event: "soyuz_queue_intake_retry",
    reasonCode: reason,
    messageId: safeMessageId(message.id),
    attempts: Number.isSafeInteger(message.attempts) ? message.attempts : undefined,
  }));
  message.retry({ delaySeconds: RETRY_DELAY_SECONDS });
}

function safeMessageId(value: string | undefined): string | undefined {
  return value && /^[a-zA-Z0-9_-]{1,128}$/.test(value) ? value : undefined;
}
