import { WorkerEntrypoint } from "cloudflare:workers";

let requests = [];
let accepted = new Map();
let loseNextAcknowledgement = false;

export class PublisherEntrypoint extends WorkerEntrypoint {
  async publish(requestJson, callerId, apiKey) {
    if (callerId !== "soyuz" || apiKey !== "synthetic-kirisame-test-key") {
      throw new Error("The isolated Kirisame fake received unexpected caller credentials.");
    }

    requests.push(requestJson);
    const request = JSON.parse(requestJson);
    const prior = accepted.get(request.publicationId);
    if (prior !== undefined && prior !== requestJson) {
      throw new Error("A publication identity was replayed with different request bytes.");
    }
    if (prior === undefined) accepted.set(request.publicationId, requestJson);

    if (loseNextAcknowledgement) {
      loseNextAcknowledgement = false;
      throw new Error("Injected acknowledgement loss after the fake accepted the request.");
    }

    return {
      contractVersion: "1",
      publicationId: request.publicationId,
      runId: request.runId,
      repository: request.repository,
      mode: request.mode,
      outcome: "pr_published",
      retryable: false,
      reconciliation: "not_needed",
      branch: {
        ref: "kirisame/p/" + request.publicationId,
        commitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      },
      pullRequest: {
        number: 1,
        url: "https://github.com/" + request.repository.owner + "/" + request.repository.name + "/pull/1",
        state: "open",
      },
    };
  }
}

export default {
  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/__test/reset" && request.method === "POST") {
      requests = [];
      accepted = new Map();
      loseNextAcknowledgement = true;
      return new Response(null, { status: 204 });
    }
    if (path === "/__test/records" && request.method === "GET") {
      return Response.json({
        requestCount: requests.length,
        acceptedCount: accepted.size,
        requests,
      });
    }
    return new Response("Not found.", { status: 404 });
  },
};
