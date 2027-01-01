import type { Parser, VectorStore } from "../adapters.js";
import type { LanguageCode } from "../contracts/config.js";

export interface ResolvedEmbeddingConfig {
  endpoint: string;
  model: string;
  apiKey?: string;
  batchSize: number;
  timeoutMs: number;
  normalize: boolean;
  maxInputChars: number;
  queryPrefix: string;
  documentPrefix: string;
}

export interface ResolvedMineruConfig {
  baseUrl: string;
  tier: "flash" | "basic" | "standard" | "advanced";
  ocrMode: "auto" | "txt" | "ocr";
  pageRange: string;
  outputFormats: string[];
  pollIntervalMs: number;
  timeoutMs: number;
  requestTimeoutMs: number;
  version: string;
}

export interface ResolvedQdrantConfig {
  url: string;
  collection: string;
  apiKey?: string;
  timeoutMs: number;
}

export interface ResolvedRerankConfig {
  endpoint: string;
  apiKey?: string;
  model?: string;
  timeoutMs: number;
  maxCandidates: number;
  maxTextChars: number;
}

export interface ResolvedQueueConfig {
  attempts: number;
  backoffDelayMs: number;
  lockDurationMs: number;
  stalledIntervalMs: number;
  maxStalledCount: number;
  keepCompleted: number;
  keepFailed: number;
  pollIntervalMs: number;
  cancelPollIntervalMs: number;
}

export interface ResolvedConfig {
  dataDir: string;
  language: LanguageCode;
  embedding: ResolvedEmbeddingConfig;
  parser: Parser | null;
  mineru: ResolvedMineruConfig | null;
  vectorStore: VectorStore | null;
  qdrant: ResolvedQdrantConfig | null;
  rerank: ResolvedRerankConfig | null;
  retrieval: { topK: number; maxContextChars: number; rerank: boolean };
  ingest: { parseConcurrency: number; upsertBatchSize: number };
  queue: ResolvedQueueConfig;
}
