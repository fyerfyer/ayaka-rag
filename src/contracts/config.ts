import type { Parser, VectorStore } from "../adapters.js";

export type LanguageCode = "en" | "zh";

export interface EmbeddingConfigInput {
  endpoint: string;
  model: string;
  apiKey?: string;
  apiKeyEnv?: string;
  batchSize?: number;
  timeoutMs?: number;
  normalize?: boolean;
  maxInputChars?: number;
  queryPrefix?: string;
  documentPrefix?: string;
}

export interface MineruConfigInput {
  baseUrl: string;
  tier?: "flash" | "basic" | "standard" | "advanced";
  ocrMode?: "auto" | "txt" | "ocr";
  pageRange?: string;
  outputFormats?: string[];
  pollIntervalMs?: number;
  timeoutMs?: number;
  requestTimeoutMs?: number;
  version?: string;
}

export interface QdrantConfigInput {
  url: string;
  collection?: string;
  apiKey?: string;
  apiKeyEnv?: string;
  timeoutMs?: number;
}

export interface RerankConfigInput {
  endpoint: string;
  apiKey?: string;
  apiKeyEnv?: string;
  model?: string;
  timeoutMs?: number;
  maxCandidates?: number;
  maxTextChars?: number;
}

export interface RagConfig {
  dataDir: string;
  language?: LanguageCode;
  embedding: EmbeddingConfigInput;
  mineru?: MineruConfigInput;
  qdrant?: QdrantConfigInput;
  rerank?: RerankConfigInput;
  retrieval?: { topK?: number; maxContextChars?: number; rerank?: boolean };
  ingest?: { parseConcurrency?: number; upsertBatchSize?: number };
}

export interface RagDependencies {
  parser?: Parser;
  vectorStore?: VectorStore;
}
