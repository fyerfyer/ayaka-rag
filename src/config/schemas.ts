import { z } from "zod";
import {
  DEFAULT_LANGUAGE,
  EMBEDDING_DEFAULTS,
  INGEST_DEFAULTS,
  MINERU_DEFAULTS,
  QDRANT_DEFAULTS,
  RERANK_DEFAULTS,
  RETRIEVAL_DEFAULTS,
} from "./defaults.js";

const SecretFields = {
  apiKey: z.string().min(1).optional(),
  apiKeyEnv: z.string().min(1).optional(),
};

const EmbeddingSchema = z
  .object({
    endpoint: z.string().trim().min(1),
    model: z.string().trim().min(1),
    ...SecretFields,
    batchSize: z.number().int().min(1).default(EMBEDDING_DEFAULTS.batchSize),
    timeoutMs: z.number().int().min(1).default(EMBEDDING_DEFAULTS.timeoutMs),
    normalize: z.boolean().default(EMBEDDING_DEFAULTS.normalize),
    maxInputChars: z.number().int().min(1).default(EMBEDDING_DEFAULTS.maxInputChars),
    queryPrefix: z.string().default(EMBEDDING_DEFAULTS.queryPrefix),
    documentPrefix: z.string().default(EMBEDDING_DEFAULTS.documentPrefix),
  })
  .strict();

const MineruSchema = z
  .object({
    baseUrl: z.string().trim().min(1),
    tier: z.enum(["flash", "basic", "standard", "advanced"]).default(MINERU_DEFAULTS.tier),
    ocrMode: z.enum(["auto", "txt", "ocr"]).default(MINERU_DEFAULTS.ocrMode),
    pageRange: z.string().default(MINERU_DEFAULTS.pageRange),
    outputFormats: z
      .array(z.string().min(1))
      .min(1)
      .default([...MINERU_DEFAULTS.outputFormats]),
    pollIntervalMs: z.number().int().min(0).default(MINERU_DEFAULTS.pollIntervalMs),
    timeoutMs: z.number().int().min(1).default(MINERU_DEFAULTS.timeoutMs),
    requestTimeoutMs: z.number().int().min(1).default(MINERU_DEFAULTS.requestTimeoutMs),
    version: z.string().min(1).default(MINERU_DEFAULTS.version),
  })
  .strict();

const QdrantSchema = z
  .object({
    url: z.string().trim().min(1),
    collection: z.string().trim().min(1).default(QDRANT_DEFAULTS.collection),
    ...SecretFields,
    timeoutMs: z.number().int().min(1).default(QDRANT_DEFAULTS.timeoutMs),
  })
  .strict();

const RerankSchema = z
  .object({
    endpoint: z.string().trim().min(1),
    ...SecretFields,
    model: z.string().trim().min(1).optional(),
    timeoutMs: z.number().int().min(1).default(RERANK_DEFAULTS.timeoutMs),
    maxCandidates: z.number().int().min(1).max(100).default(RERANK_DEFAULTS.maxCandidates),
    maxTextChars: z.number().int().min(1).default(RERANK_DEFAULTS.maxTextChars),
  })
  .strict();

const RetrievalSchema = z
  .object({
    topK: z.number().int().min(1).max(100).default(RETRIEVAL_DEFAULTS.topK),
    maxContextChars: z.number().int().min(1).default(RETRIEVAL_DEFAULTS.maxContextChars),
    rerank: z.boolean().optional(),
  })
  .strict();

const IngestSchema = z
  .object({
    parseConcurrency: z.number().int().min(1).default(INGEST_DEFAULTS.parseConcurrency),
    upsertBatchSize: z.number().int().min(1).default(INGEST_DEFAULTS.upsertBatchSize),
  })
  .strict();

export const RawConfigSchema = z
  .object({
    dataDir: z.string().trim().min(1),
    language: z.enum(["en", "zh"]).default(DEFAULT_LANGUAGE),
    embedding: EmbeddingSchema,
    mineru: MineruSchema.optional(),
    qdrant: QdrantSchema.optional(),
    rerank: RerankSchema.optional(),
    retrieval: RetrievalSchema.optional(),
    ingest: IngestSchema.optional(),
  })
  .strict();

export function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const field = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${field}: ${issue.message}`;
    })
    .join("; ");
}
