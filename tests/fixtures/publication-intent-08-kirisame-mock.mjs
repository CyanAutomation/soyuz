import { WorkerEntrypoint } from "cloudflare:workers";

const requests = [];
const accepted = new Map();

export class PublisherEntrypoint extends WorkerEntrypoint {
  async publish(requestJson, callerId, apiKey) {
    if (callerId !== "soyuz" || apiKey !== "publication-intent-08-synthetic-kirisame-key") {
      throw new Error("The restart fixture received unexpected publisher credentials.");
    }

    const request = JSON.parse(requestJson);
    const prior = accepted.get(request.publicationId);
    if (prior !== undefined && prior !== requestJson) {
      throw new Error("The publication identity was reused with different request bytes.");
    }

    requests.push({ publicationId: request.publicationId, requestJson });
    if (prior === undefined) accepted.set(request.publicationId, requestJson);

    return {
      contractVersion: "1",
      publicationId: request.publicationId,
      runId: request.runId,
      repository: request.repository,
      mode: request.mode,
      outcome: "pr_published",
      retryable: false,
      reconciliation: "pull_request_confirmed",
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
  fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/__test/reset" && request.method === "POST") {
      requests.length = 0;
      accepted.clear();
      return Response.json({ reset: true });
    }
    if (path === "/__test/records" && request.method === "GET") {
      return Response.json({
        requestCount: requests.length,
        acceptedCount: accepted.size,
        publicationIds: [...accepted.keys()],
        requests,
      });
    }
    return new Response("Not found.", { status: 404 });
  },
};
