import type { RunRequest } from "./run-request";
import { RunRequestSchema } from "./run-request";
import { z } from "zod";

export const CONTRACT_VERSION = "1" as const;

export interface QueuedRun {
  contractVersion: typeof CONTRACT_VERSION;
  runId: string;
  createdAt: string;
  correlationId: string;
  requestId: string;
  request: RunRequest;
}

export const QueuedRunSchema = z.object({
  contractVersion: z.literal(CONTRACT_VERSION),
  runId: z.string().uuid(),
  createdAt: z.string().datetime(),
  correlationId: z.string().min(1).max(256),
  requestId: z.string().min(1).max(256),
  request: RunRequestSchema,
}).strict();
