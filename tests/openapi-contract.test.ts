import { describe, expect, it } from "vitest";
import openApiDocument from "../public/openapi.json";
import type { OpenApiPathItem } from "../docs-ui/openapi-types";

const expectedOperations: Record<string, string[]> = {
  "/health": ["get"],
  "/utcp": ["get"],
  "/v1/runs": ["get", "post"],
  "/v1/runs/{runId}": ["get"],
  "/v1/runs/{runId}/retry": ["post"],
  "/v1/runs/{runId}/events": ["get"],
  "/v1/runs/{runId}/cancel": ["post"],
  "/v1/runs/{runId}/artifacts": ["get"],
  "/v1/runs/{runId}/artifacts/{artifactId}": ["get"],
  "/v1/runs/{runId}/publication": ["get"],
  "/v1/run-outcomes": ["get"],
  "/v1/storage-usage": ["get"],
  "/v1/worker/assignments/claim": ["post"],
  "/v1/worker/fleet/enroll": ["post"],
  "/v1/worker/fleet/heartbeat": ["post"],
  "/v1/worker/fleet/rotate-request": ["post"],
  "/dashboard/api/fleet/nodes": ["get"],
  "/dashboard/api/fleet/nodes/{nodeId}/actions": ["post"],
  "/v1/agent/runs": ["get", "post"],
  "/v1/agent/runs/{runId}": ["get"],
  "/v1/agent/runs/{runId}/events": ["get"],
  "/v1/agent/runs/{runId}/cancel": ["post"],
  "/v1/worker/runs/{runId}": ["get"],
  "/v1/worker/runs/{runId}/claim": ["post"],
  "/v1/worker/runs/{runId}/started": ["post"],
  "/v1/worker/runs/{runId}/events": ["post"],
  "/v1/worker/runs/{runId}/completed": ["post"],
  "/v1/worker/runs/{runId}/failed": ["post"],
  "/v1/worker/runs/{runId}/cancelled": ["post"],
  "/v1/worker/runs/{runId}/artifacts/{artifactId}": ["put"],
  "/v1/worker/runs/{runId}/publication-manifests/{artifactId}": ["put"],
  "/v1/worker/runs/{runId}/publication-intents": ["post"],
};

describe("OpenAPI contract", () => {
  it("documents every integration-facing REST operation", () => {
    const actual = Object.fromEntries(
      Object.entries(openApiDocument.paths).map(([path, pathItem]) => [
        path,
        Object.keys(pathItem).filter((method) => ["get", "post", "put", "patch", "delete"].includes(method)).sort(),
      ]),
    );

    expect(actual).toEqual(Object.fromEntries(
      Object.entries(expectedOperations).map(([path, methods]) => [path, [...methods].sort()]),
    ));
  });

  it("gives each operation a stable identifier, tag, and response contract", () => {
    for (const [path, pathItem] of Object.entries(openApiDocument.paths)) {
      for (const [method, operation] of Object.entries(pathItem)) {
        if (!["get", "post", "put", "patch", "delete"].includes(method)) continue;
        expect(operation.operationId, `${method.toUpperCase()} ${path} operationId`).toBeTruthy();
        expect(operation.tags, `${method.toUpperCase()} ${path} tags`).not.toHaveLength(0);
        expect(Object.keys(operation.responses ?? {}), `${method.toUpperCase()} ${path} responses`).not.toHaveLength(0);
      }
    }
  });

  it("documents signed lifecycle proofs, exact claim fencing, and separate dashboard write scope", () => {
    const paths = openApiDocument.paths as unknown as Record<string, OpenApiPathItem>;
    for (const route of ["/v1/worker/fleet/enroll", "/v1/worker/fleet/heartbeat", "/v1/worker/fleet/rotate-request"]) {
      const operation = paths[route]?.post;
      expect(operation?.security).toEqual([{ FleetNodeSignature: [] }]);
      expect(operation?.parameters?.map((parameter) => parameter.$ref)).toContain("#/components/parameters/FleetNonce");
    }
    for (const route of ["/v1/worker/fleet/enroll", "/v1/worker/fleet/rotate-request"]) {
      expect(paths[route]?.post?.parameters?.map((parameter) => parameter.$ref))
        .toContain("#/components/parameters/FleetProofIdempotencyKey");
    }
    for (const route of ["/v1/worker/runs/{runId}", "/v1/worker/runs/{runId}/started", "/v1/worker/runs/{runId}/events",
      "/v1/worker/runs/{runId}/completed", "/v1/worker/runs/{runId}/failed", "/v1/worker/runs/{runId}/cancelled",
      "/v1/worker/runs/{runId}/artifacts/{artifactId}", "/v1/worker/runs/{runId}/publication-manifests/{artifactId}",
      "/v1/worker/runs/{runId}/publication-intents"]) {
      const operation = paths[route]?.get ?? paths[route]?.post ?? paths[route]?.put;
      expect(operation?.security).toEqual([{ WorkerBearer: [] }, { FleetNodeSignature: [] }]);
      const parameters = [...(paths[route]?.parameters ?? []), ...(operation?.parameters ?? [])];
      expect(parameters.some((parameter) => parameter.$ref === "#/components/parameters/FleetClaimCallbackId"
        || parameter.name === "X-Soyuz-Claim-Callback-Id")).toBe(true);
    }
    expect(openApiDocument.info.description).toContain("cannot fall back to the shared worker bearer token");
    expect(paths["/dashboard/api/fleet/nodes"]?.get?.security).toEqual([{ DashboardOAuth: ["soyuz:read"] }]);
    expect(paths["/dashboard/api/fleet/nodes/{nodeId}/actions"]?.post?.security)
      .toEqual([{ DashboardOAuth: ["soyuz:read", "soyuz:fleet:manage"] }]);
  });

  it("documents heartbeat state as the current registry state consumed by the Rusty client", () => {
    const result = openApiDocument.components?.schemas?.FleetHeartbeatResult;
    expect(result?.required).toEqual(["accepted", "recorded", "state", "lastHeartbeatAt"]);
    expect(result?.properties?.state?.enum).toEqual(["paused", "enabled", "draining"]);
  });
});
