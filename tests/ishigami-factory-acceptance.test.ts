import { beforeEach, describe, expect, it, vi } from "vitest";
import approval from "./fixtures/testacoda-publication-metadata.json";
import readme from "./fixtures/testacoda-readme.md?raw";
import * as support from "./support/api-test-helpers";
import soyuzWorker from "../src/index";
import type { Env } from "../src/env";

const {
  clearDatabase,
  call,
  handleRequest,
  getRun,
  testEnv,
  submit,
  createOAuthAccessToken,
  mockSenku,
  memoryArtifactBucket,
  MockPublisherEntrypoint,
  reconcileAdmissions,
  reconcilePublications,
  canonicalJson,
  digestHex,
} = support;

const TESTACODA_URL = "https://github.com/CyanAutomation/testacoda";
const NODE_ID = "ishigami-fixture-node";
const ARTIFACT_ID = "018f0000-0000-7000-8000-000000000301";
const OLD_CLAIM_ID = "018f0000-0000-7000-8000-000000000302";
const ORIGIN = "https://soyuz.test";

type QueueMessage = {
  body: unknown;
  id: string;
  attempts: number;
  ack: () => void;
  retry: () => void;
};

type WorkerWithQueue = typeof soyuzWorker & {
  queue?: (batch: { queue: string; messages: QueueMessage[] }, env: Env) => Promise<void>;
};

type SigningKey = CryptoKeyPair & { publicHex: string };

const worker = soyuzWorker as WorkerWithQueue;

beforeEach(clearDatabase);

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function gitBlobSha1(contents: string): Promise<string> {
  const bytes = new TextEncoder().encode(contents);
  const header = new TextEncoder().encode("blob " + bytes.byteLength + "\0");
  const object = new Uint8Array(header.byteLength + bytes.byteLength);
  object.set(header);
  object.set(bytes, header.byteLength);
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-1", object)));
}

async function assertPinnedReadmeFixture(contents: string): Promise<void> {
  const actualBlobSha = await gitBlobSha1(contents);
  if (actualBlobSha !== approval.readmeBlobSha) {
    throw new Error("README fixture Git blob SHA mismatch: expected " + approval.readmeBlobSha + ", got " + actualBlobSha + ".");
  }
}

function base64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

async function makeSigningKey(): Promise<SigningKey> {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const publicHex = hex(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  return { ...pair, publicHex };
}

async function registerNode(env: Env, key: SigningKey): Promise<void> {
  const now = Date.now();
  await env.DB.prepare("INSERT INTO fleet_nodes (node_id, generation, public_key, state, capacity, capabilities, created_at, updated_at) VALUES (?, 1, ?, 'enabled', 1, ?, ?, ?)")
    .bind(NODE_ID, key.publicHex, JSON.stringify(["task:patch"]), now, now).run();
}

async function signedNodeRequest(
  key: SigningKey,
  path: string,
  body: unknown,
  options: {
    claimCallbackId?: string;
    idempotencyKey?: string;
    contentType?: string;
    rawBody?: string;
    method?: string;
  } = {},
): Promise<Request> {
  const url = ORIGIN + path;
  const bodyText = options.rawBody ?? JSON.stringify(body);
  const method = options.method ?? "POST";
  const contentType = options.contentType ?? "application/json";
  const claimCallbackId = options.claimCallbackId ?? "";
  const idempotencyKey = options.idempotencyKey ?? crypto.randomUUID();
  const nonce = crypto.randomUUID().replaceAll("-", "");
  const timestamp = Date.now().toString();
  const fields = [NODE_ID, "1", timestamp, nonce, claimCallbackId, contentType, "", "", idempotencyKey];
  const bodyDigest = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(bodyText))));
  const signedText = ["soyuz-fleet-v1", method, url, ...fields, bodyDigest].join("\n");
  const signature = hex(new Uint8Array(await crypto.subtle.sign(
    "Ed25519",
    key.privateKey,
    new TextEncoder().encode(signedText),
  )));
  return new Request(url, {
    method,
    headers: {
      "content-type": contentType,
      "x-soyuz-worker-id": NODE_ID,
      "x-fleet-generation": "1",
      "x-fleet-time": timestamp,
      "x-fleet-nonce": nonce,
      "x-soyuz-claim-callback-id": claimCallbackId,
      "x-artifact-name": "",
      "x-artifact-kind": "",
      "idempotency-key": idempotencyKey,
      "x-fleet-signature": signature,
      ...(method === "PUT" ? { "content-length": String(new TextEncoder().encode(bodyText).byteLength) } : {}),
    },
    body: bodyText,
  });
}

async function signedJson(
  env: Env,
  key: SigningKey,
  path: string,
  body: unknown,
  claimCallbackId = "",
  idempotencyKey?: string,
  method = "POST",
): Promise<{ response: Response; body: any }> {
  const request = await signedNodeRequest(key, path, body, {
    claimCallbackId,
    ...(idempotencyKey ? { idempotencyKey } : {}),
    method,
  });
  const response = await handleRequest(request, env);
  return { response, body: response.status === 204 ? null : await response.json() };
}

function delivery(body: unknown): QueueMessage {
  return {
    body,
    id: crypto.randomUUID(),
    attempts: 1,
    ack: vi.fn(),
    retry: vi.fn(),
  };
}

async function deliver(env: Env, messages: QueueMessage[]): Promise<void> {
  expect(worker.queue).toBeTypeOf("function");
  await worker.queue!({ queue: "soyuz-runs", messages }, env);
}

function approvedTaskPrompt(): string {
  return [
    "On CyanAutomation/testacoda at base " + approval.baseSha + " (README.md blob " + approval.readmeBlobSha + "),",
    "edit README.md only.",
    "Replace exactly \"" + approval.oldLine + "\" with \"" + approval.approvedLine + "\".",
    "Preserve every other byte and do not change any other path.",
  ].join(" ");
}

async function publicationArtifact(runId: string, sourceReadme = readme) {
  await assertPinnedReadmeFixture(sourceReadme);
  const occurrences = sourceReadme.split(approval.oldLine).length - 1;
  if (occurrences !== 1) throw new Error("Approved README fixture must contain the original line once; found " + occurrences + ".");
  const contents = sourceReadme.replace(approval.oldLine, approval.approvedLine);
  const bytes = new TextEncoder().encode(contents);
  const artifact = {
    contractVersion: "1",
    artifactId: ARTIFACT_ID,
    runId,
    repository: { owner: "cyanautomation", name: "testacoda" },
    baseRef: "main",
    baseSha: approval.baseSha,
    fileCount: 1,
    totalBytes: bytes.byteLength,
    files: [{
      operation: "modify",
      path: "README.md",
      baseBlobSha: approval.readmeBlobSha,
      content: {
        mediaType: "text/plain; charset=utf-8",
        encoding: "base64",
        byteLength: bytes.byteLength,
        sha256: await digestHex(bytes),
        data: base64(bytes),
      },
    }],
  };
  const artifactDigest = "sha256:" + await digestHex(new TextEncoder().encode(canonicalJson(artifact)));
  return { artifact, artifactDigest };
}

describe("offline Ishigami factory acceptance", () => {
  it("[ISHIGAMI-FACTORY-ACCEPTANCE-01] keeps one pinned task through receipt, signed assignment, validation, and duplicate-safe publication replay", async () => {
    await expect(gitBlobSha1(readme)).resolves.toBe(approval.readmeBlobSha);
    await expect(publicationArtifact("fixture-mutation-check", readme + "\n"))
      .rejects.toThrow("README fixture Git blob SHA mismatch");

    const artifactStore = memoryArtifactBucket();
    const senku = mockSenku("run_operations_triage_v1");
    const { bindings } = testEnv({ artifacts: artifactStore.bucket, oauth: true, senku: senku.binding });
    const queueEnvelopes: unknown[] = [];
    let sendCount = 0;
    const queueSend = vi.fn(async (envelope: unknown) => {
      queueEnvelopes.push(envelope);
      if (sendCount++ === 0) throw new Error("fixture accepted the Queue send but lost the producer reply");
    });
    bindings.RUN_QUEUE = { send: queueSend } as unknown as Env["RUN_QUEUE"];
    bindings.FLEET_ASSIGNMENTS_ENABLED = "true";
    bindings.FLEET_GLOBAL_CONCURRENCY_CAP = "1";
    bindings.PUBLICATION_REPOSITORY_ALLOWLIST = JSON.stringify([{
      owner: "CyanAutomation",
      name: "testacoda",
      modes: ["pr"],
      baseRefs: ["main"],
    }]);

    const request = {
      repoUrl: TESTACODA_URL,
      ref: "main",
      taskPrompt: approvedTaskPrompt(),
      taskMode: "patch",
      publishMode: "pr",
      changedFilesAllowlist: ["README.md"],
      maxDiffBytes: 1024,
      idempotencyKey: crypto.randomUUID(),
    };
    const admission = await submit(bindings, request, request.idempotencyKey);
    expect(admission.response.status).toBe(503);
    expect(admission.body.error.code).toBe("QUEUE_PUBLISH_UNCERTAIN");
    expect(queueEnvelopes).toHaveLength(1);

    const admittingRun = await bindings.DB.prepare(
      "SELECT id, request_hash, status FROM runs WHERE status = 'admitting'",
    ).first<{ id: string; request_hash: string; status: string }>();
    expect(admittingRun).toMatchObject({ status: "admitting" });
    const runId = admittingRun!.id;

    const signingKey = await makeSigningKey();
    await registerNode(bindings, signingKey);
    const firstQueueDelivery = delivery(queueEnvelopes[0]);
    await deliver(bindings, [firstQueueDelivery]);
    expect(firstQueueDelivery.ack).toHaveBeenCalledOnce();
    expect(await getRun(bindings.DB, runId)).toMatchObject({ status: "admitting" });
    expect(await bindings.DB.prepare("SELECT request_hash FROM run_intake_receipts WHERE run_id = ?")
      .bind(runId).first()).toMatchObject({ request_hash: admittingRun!.request_hash });

    const requestId = crypto.randomUUID();
    const claimWithId = (logicalRequestId: string) => signedJson(bindings, signingKey, "/v1/worker/assignments/claim", {
      requestId: logicalRequestId,
      available: 1,
    }, "", logicalRequestId);
    const claim = () => claimWithId(requestId);
    expect((await claim()).response.status).toBe(204);

    await reconcileAdmissions(bindings, new Date(Date.now() + 61_000));
    expect(queueEnvelopes).toHaveLength(2);
    expect(queueEnvelopes[1]).toEqual(queueEnvelopes[0]);
    expect(await getRun(bindings.DB, runId)).toMatchObject({ status: "queued" });

    const lostAck = delivery(queueEnvelopes[1]);
    lostAck.ack = vi.fn(() => { throw new Error("fixture loses the acknowledgement response"); });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      await deliver(bindings, [lostAck]);
    } finally {
      warning.mockRestore();
    }
    expect(lostAck.ack).toHaveBeenCalledOnce();
    expect(lostAck.retry).toHaveBeenCalledOnce();
    const redelivery = delivery(queueEnvelopes[1]);
    await deliver(bindings, [redelivery]);
    expect(redelivery.ack).toHaveBeenCalledOnce();
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS count FROM run_intake_receipts WHERE run_id = ?")
      .bind(runId).first()).toMatchObject({ count: 1 });

    const firstClaim = await claim();
    expect(firstClaim.response.status).toBe(200);
    expect(firstClaim.body.data.assignment).toMatchObject({
      runId,
      requestHash: admittingRun!.request_hash,
      request: {
        repoUrl: TESTACODA_URL,
        ref: "main",
        taskPrompt: approvedTaskPrompt(),
        taskMode: "patch",
        publishMode: "pr",
        changedFilesAllowlist: ["README.md"],
        maxDiffBytes: 1024,
      },
      scope: { repoUrl: TESTACODA_URL, ref: "main", taskMode: "patch", publishMode: "pr" },
    });
    const replayedClaim = await claim();
    expect(replayedClaim.response.status).toBe(200);
    expect(replayedClaim.body.data.assignment).toEqual(firstClaim.body.data.assignment);
    const assignment = firstClaim.body.data.assignment as { claimCallbackId: string };

    const staleStart = await signedJson(bindings, signingKey, "/v1/worker/runs/" + runId + "/started", {
      contractVersion: "1",
      callbackId: crypto.randomUUID(),
      workerId: NODE_ID,
      claimCallbackId: OLD_CLAIM_ID,
    }, OLD_CLAIM_ID);
    expect(staleStart.response.status).toBe(409);
    expect(staleStart.body.error.code).toBe("STALE_CLAIM");

    const advisoryToken = await createOAuthAccessToken(bindings, ["soyuz:read"]);
    const advisory = await call(bindings, "/dashboard/api/analysis/decisions", {
      method: "POST",
      token: advisoryToken,
      body: { profileId: "run_operations_triage_v1", runId },
    });
    expect(advisory.response.status).toBe(200);
    expect(senku.fetch).toHaveBeenCalledOnce();
    const beforeStart = await getRun(bindings.DB, runId);
    expect(beforeStart).toMatchObject({ status: "claimed", claim_callback_id: assignment.claimCallbackId });

    const started = await signedJson(bindings, signingKey, "/v1/worker/runs/" + runId + "/started", {
      contractVersion: "1",
      callbackId: crypto.randomUUID(),
      workerId: NODE_ID,
      claimCallbackId: assignment.claimCallbackId,
    }, assignment.claimCallbackId);
    expect(started.response.status).toBe(200);
    expect(started.body.data.status).toBe("running");

    const { artifact, artifactDigest } = await publicationArtifact(runId);
    const tampered = structuredClone(artifact);
    tampered.files[0]!.path = ".github/workflows/owned.yml";
    const rejectedManifest = await signedJson(bindings, signingKey,
      "/v1/worker/runs/" + runId + "/publication-manifests/018f0000-0000-7000-8000-000000000303",
      tampered,
      assignment.claimCallbackId,
      undefined,
      "PUT");
    expect(rejectedManifest.response.status).toBe(422);
    expect(rejectedManifest.body.error.code).toBe("MANIFEST_INVALID");
    expect(artifactStore.put).not.toHaveBeenCalled();

    const manifestText = JSON.stringify(artifact);
    const manifestRequest = await signedNodeRequest(
      signingKey,
      "/v1/worker/runs/" + runId + "/publication-manifests/" + ARTIFACT_ID,
      undefined,
      {
        claimCallbackId: assignment.claimCallbackId,
        contentType: "application/json",
        rawBody: manifestText,
        method: "PUT",
      },
    );
    manifestRequest.headers.set("content-length", String(new TextEncoder().encode(manifestText).byteLength));
    const uploadedResponse = await handleRequest(manifestRequest, bindings);
    const uploaded = await uploadedResponse.json() as any;
    expect(uploadedResponse.status).toBe(201);
    expect(uploaded.data.artifactDigest).toBe(artifactDigest);

    const clientEvidence = await call(bindings, "/v1/worker/runs/" + runId + "/events", {
      method: "POST",
      token: "client-test-token-value-long-enough",
      body: {
        contractVersion: "1",
        eventId: crypto.randomUUID(),
        workerId: NODE_ID,
        claimCallbackId: assignment.claimCallbackId,
        type: "validation.completed",
        payload: { publicationEvidence: { evidenceVersion: "1", outcome: "passed" } },
      },
    });
    expect(clientEvidence.response.status).toBe(401);

    const intentBody = {
      contractVersion: "1",
      artifactId: ARTIFACT_ID,
      artifactDigest,
      mode: "pr",
      title: approval.title,
      body: approval.body,
    };
    const missingEvidence = await signedJson(bindings, signingKey,
      "/v1/worker/runs/" + runId + "/publication-intents", intentBody, assignment.claimCallbackId);
    expect(missingEvidence.response.status).toBe(409);
    expect(missingEvidence.body.error.code).toBe("VALIDATION_EVIDENCE_REQUIRED");

    const wrongEvidence = await signedJson(bindings, signingKey, "/v1/worker/runs/" + runId + "/events", {
      contractVersion: "1",
      eventId: crypto.randomUUID(),
      workerId: NODE_ID,
      claimCallbackId: assignment.claimCallbackId,
      type: "validation.completed",
      payload: {
        publicationEvidence: {
          evidenceVersion: "1",
          outcome: "passed",
          artifactId: ARTIFACT_ID,
          artifactDigest: "sha256:" + "0".repeat(64),
          runId,
          repository: artifact.repository,
          baseRef: artifact.baseRef,
          baseSha: artifact.baseSha,
        },
      },
    }, assignment.claimCallbackId);
    expect(wrongEvidence.response.status).toBe(202);
    const rejectedEvidenceIntent = await signedJson(bindings, signingKey,
      "/v1/worker/runs/" + runId + "/publication-intents", intentBody, assignment.claimCallbackId);
    expect(rejectedEvidenceIntent.response.status).toBe(409);
    expect(rejectedEvidenceIntent.body.error.code).toBe("VALIDATION_EVIDENCE_REQUIRED");

    const validEvidence = await signedJson(bindings, signingKey, "/v1/worker/runs/" + runId + "/events", {
      contractVersion: "1",
      eventId: crypto.randomUUID(),
      workerId: NODE_ID,
      claimCallbackId: assignment.claimCallbackId,
      type: "validation.completed",
      payload: {
        publicationEvidence: {
          evidenceVersion: "1",
          outcome: "passed",
          artifactId: ARTIFACT_ID,
          artifactDigest,
          runId,
          repository: artifact.repository,
          baseRef: artifact.baseRef,
          baseSha: artifact.baseSha,
        },
      },
    }, assignment.claimCallbackId);
    expect(validEvidence.response.status).toBe(202);

    const intent = await signedJson(bindings, signingKey,
      "/v1/worker/runs/" + runId + "/publication-intents", intentBody, assignment.claimCallbackId);
    expect(intent.response.status).toBe(201);
    const replayedIntent = await signedJson(bindings, signingKey,
      "/v1/worker/runs/" + runId + "/publication-intents", intentBody, assignment.claimCallbackId);
    expect(replayedIntent.response.status).toBe(200);
    expect(replayedIntent.body.data.publicationId).toBe(intent.body.data.publicationId);
    const changedIntent = await signedJson(bindings, signingKey,
      "/v1/worker/runs/" + runId + "/publication-intents",
      { ...intentBody, title: "Changed after approval" },
      assignment.claimCallbackId);
    expect(changedIntent.response.status).toBe(409);
    expect(changedIntent.body.error.code).toBe("PUBLICATION_INTENT_CONFLICT");

    const completed = await signedJson(bindings, signingKey, "/v1/worker/runs/" + runId + "/completed", {
      contractVersion: "1",
      callbackId: crypto.randomUUID(),
      workerId: NODE_ID,
      claimCallbackId: assignment.claimCallbackId,
      exitCode: 0,
      changedFileCount: 99,
    }, assignment.claimCallbackId);
    expect(completed.response.status).toBe(200);
    expect(completed.body.data.status).toBe("completed");
    expect(completed.body.data.result).toMatchObject({ changedFileCount: 99 });
    const pendingPublication = await bindings.DB.prepare("SELECT * FROM publications WHERE run_id = ?")
      .bind(runId).first<{ state: string; attempt_count: number }>();
    expect(pendingPublication).toMatchObject({ state: "pending", attempt_count: 0 });

    const publisher = new MockPublisherEntrypoint(["lost_response"]);
    const firstDispatchAt = new Date();
    await reconcilePublications(bindings, firstDispatchAt, publisher);
    const uncertain = await bindings.DB.prepare("SELECT state, attempt_count FROM publications WHERE run_id = ?")
      .bind(runId).first<{ state: string; attempt_count: number }>();
    expect(uncertain).toMatchObject({ state: "retryable_failure", attempt_count: 1 });
    await reconcilePublications(bindings, new Date(firstDispatchAt.getTime() + 5_000), publisher);
    const published = await bindings.DB.prepare("SELECT state, attempt_count, pr_number, pr_url FROM publications WHERE run_id = ?")
      .bind(runId).first<{ state: string; attempt_count: number; pr_number: number; pr_url: string }>();
    expect(published).toMatchObject({
      state: "published",
      attempt_count: 2,
      pr_number: 17,
      pr_url: "https://github.com/cyanautomation/testacoda/pull/17",
    });
    expect(publisher.calls).toHaveLength(2);
    expect(publisher.calls[1]).toBe(publisher.calls[0]);
    expect(await getRun(bindings.DB, runId)).toMatchObject({ status: "completed" });

    const cancellationRequest = { ...request, idempotencyKey: crypto.randomUUID() };
    const cancelAdmission = await submit(bindings, cancellationRequest, cancellationRequest.idempotencyKey);
    expect(cancelAdmission.response.status).toBe(202);
    const cancelledRunId = cancelAdmission.body.data.id as string;
    const cancelledEnvelope = queueEnvelopes[2];
    expect(cancelledEnvelope).toBeTruthy();
    const cancelledDelivery = delivery(cancelledEnvelope);
    await deliver(bindings, [cancelledDelivery]);
    expect(cancelledDelivery.ack).toHaveBeenCalledOnce();
    const cancelAssignment = await claimWithId(crypto.randomUUID());
    expect(cancelAssignment.response.status).toBe(200);
    expect(cancelAssignment.body.data.assignment.runId).toBe(cancelledRunId);
    const cancelClaimId = cancelAssignment.body.data.assignment.claimCallbackId as string;
    const cancelStarted = await signedJson(bindings, signingKey, "/v1/worker/runs/" + cancelledRunId + "/started", {
      contractVersion: "1",
      callbackId: crypto.randomUUID(),
      workerId: NODE_ID,
      claimCallbackId: cancelClaimId,
    }, cancelClaimId);
    expect(cancelStarted.response.status).toBe(200);
    const cancelled = await call(bindings, "/v1/runs/" + cancelledRunId + "/cancel", {
      method: "POST",
      token: "client-test-token-value-long-enough",
    });
    expect(cancelled.response.status).toBe(202);
    expect(cancelled.body.data.status).toBe("cancel_requested");
    const cancellationConfirmed = await signedJson(bindings, signingKey, "/v1/worker/runs/" + cancelledRunId + "/cancelled", {
      contractVersion: "1",
      callbackId: crypto.randomUUID(),
      workerId: NODE_ID,
      claimCallbackId: cancelClaimId,
      summary: "Fixture cancellation completed after local cleanup.",
    }, cancelClaimId);
    expect(cancellationConfirmed.response.status).toBe(200);
    expect(cancellationConfirmed.body.data.status).toBe("cancelled");
    expect(await bindings.DB.prepare("SELECT COUNT(*) AS count FROM publications WHERE run_id = ?")
      .bind(cancelledRunId).first()).toMatchObject({ count: 0 });
    expect(publisher.calls).toHaveLength(2);
  });
});
