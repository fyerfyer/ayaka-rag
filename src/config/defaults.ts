import type { IndexProjectionInfo } from "../domain/manifest.js";
import type { ResolvedQueueConfig } from "./types.js";

export const DEFAULT_LANGUAGE = "en" as const;

export const EMBEDDING_DEFAULTS = {
  batchSize: 8,
  timeoutMs: 120_000,
  normalize: true,
  maxInputChars: 12_000,
  queryPrefix: "",
  documentPrefix: "",
} as const;

export const MINERU_DEFAULTS = {
  tier: "standard",
  ocrMode: "auto",
  pageRange: "",
  outputFormats: ["markdown", "structured_content", "middle_json"],
  pollIntervalMs: 2_000,
  timeoutMs: 1_800_000,
  requestTimeoutMs: 120_000,
  version: "auto",
} as const;

export const QDRANT_DEFAULTS = {
  collection: "ayaka_chunks",
  timeoutMs: 30_000,
} as const;

export const RERANK_DEFAULTS = {
  timeoutMs: 5_000,
  maxCandidates: 64,
  maxTextChars: 4_000,
} as const;

export const RETRIEVAL_DEFAULTS = {
  topK: 10,
  maxContextChars: 14_000,
} as const;

export const INGEST_DEFAULTS = {
  parseConcurrency: 2,
  upsertBatchSize: 256,
} as const;

export const DEFAULT_QUEUE_CONFIG: Readonly<ResolvedQueueConfig> = {
  attempts: 3,
  backoffDelayMs: 1000,
  lockDurationMs: 30_000,
  stalledIntervalMs: 30_000,
  maxStalledCount: 1,
  keepCompleted: 1000,
  keepFailed: 1000,
  pollIntervalMs: 500,
  cancelPollIntervalMs: 500,
};

export function resolveQueueConfig(
  overrides: Partial<ResolvedQueueConfig> = {},
): ResolvedQueueConfig {
  return { ...DEFAULT_QUEUE_CONFIG, ...overrides };
}

export const CHUNKING_CONFIG = {
  strategy: "section_max",
  maxChars: 1800,
  maxEmbeddingChars: 12000,
} as const;

export const PROJECTION_VERSION = "4" as const;

export const PROJECTION_CONFIG = {
  version: PROJECTION_VERSION,
  table: {
    strategy: "schema_row_cell",
    schemaMaxChars: 2400,
    rowMaxChars: 1200,
    cellMaxChars: 600,
    maxRowsPerTable: 500,
    maxCellsPerTable: 2000,
  },
  multimodal: {
    strategy: "inline_neighbor",
    fallbackChunkType: "image",
    maxBoundImagesPerChunk: 2,
    maxBindingChars: 600,
  },
} as const satisfies IndexProjectionInfo;

export const RETRIEVAL_POLICY = {
  rrfK: 60,
  rrfWeights: { dense: 1.0, lexical: 1.0, exact_lexical: 1.2 },
  channelTopKFloor: 64,
  candidateDepthFloor: 64,
  contextMaxChunks: 14,
  neighborWindow: 1,
  neighborPerAnchor: 2,
  neighborTotal: 6,
  sectionBoundaryMinChars: 20,
  maxTableRowsPerTableInHits: 2,
  smallTableMaxRows: 16,
} as const;

export const RERANK_HTTP_POLICY = {
  retries: 2,
  factor: 2,
  minTimeoutMs: 250,
  maxTimeoutMs: 2_000,
} as const;
