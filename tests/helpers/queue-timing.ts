import type { Rag } from "../../src/client.js";
import { openRagInternal } from "../../src/client.js";
import type { ResolvedQueueConfig } from "../../src/config/index.js";
import type { RagConfig, RagDependencies } from "../../src/contracts/config.js";

export const FAST_QUEUE_OVERRIDES: Partial<ResolvedQueueConfig> = {
  pollIntervalMs: 10,
  cancelPollIntervalMs: 10,
  backoffDelayMs: 30,
  lockDurationMs: 300,
  stalledIntervalMs: 100,
  maxStalledCount: 2,
  attempts: 3,
  keepCompleted: 10,
  keepFailed: 10,
};

export async function openRagForTest(
  config: RagConfig,
  deps?: RagDependencies,
  overrides: Partial<ResolvedQueueConfig> = {},
): Promise<Rag> {
  return await openRagInternal(config, deps, { ...FAST_QUEUE_OVERRIDES, ...overrides });
}
