import { z } from "zod";
import { ConfigError } from "./errors.js";
import type { VectorStore } from "./indexing/vectorstores/types.js";
import type { Parser } from "./ingestion/parsers/types.js";
import type { LanguageCode } from "./resources.js";

export interface EmbeddingConfigInput {
  endpoint: string;
  model: string;
  apiKey?: string;
  apiKeyEnv?: string;
  batchSize?: number;
  timeoutMs?: number;
  normalize?: boolean;
  maxInputChars?: number;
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

export interface RagConfig {
  dataDir: string;
  language?: LanguageCode;
  embedding: EmbeddingConfigInput;
  mineru?: MineruConfigInput;
  qdrant?: QdrantConfigInput;
  retrieval?: { topK?: number; maxContextChars?: number };
  ingest?: { parseConcurrency?: number; upsertBatchSize?: number };
}

export interface RagDependencies {
  parser?: Parser;
  vectorStore?: VectorStore;
}

export interface ResolvedEmbeddingConfig {
  endpoint: string;
  model: string;
  apiKey?: string;
  batchSize: number;
  timeoutMs: number;
  normalize: boolean;
  maxInputChars: number;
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
  retrieval: { topK: number; maxContextChars: number };
  ingest: { parseConcurrency: number; upsertBatchSize: number };
  queue: ResolvedQueueConfig;
}

const DEFAULT_QUEUE_CONFIG: Readonly<ResolvedQueueConfig> = {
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

function resolveQueueConfig(overrides: Partial<ResolvedQueueConfig> = {}): ResolvedQueueConfig {
  return { ...DEFAULT_QUEUE_CONFIG, ...overrides };
}

const SecretFields = {
  apiKey: z.string().min(1).optional(),
  apiKeyEnv: z.string().min(1).optional(),
};

const EmbeddingSchema = z
  .object({
    endpoint: z.string().trim().min(1),
    model: z.string().trim().min(1),
    ...SecretFields,
    batchSize: z.number().int().min(1).default(8),
    timeoutMs: z.number().int().min(1).default(120_000),
    normalize: z.boolean().default(true),
    maxInputChars: z.number().int().min(1).default(12_000),
  })
  .strict();

const MineruSchema = z
  .object({
    baseUrl: z.string().trim().min(1),
    tier: z.enum(["flash", "basic", "standard", "advanced"]).default("standard"),
    ocrMode: z.enum(["auto", "txt", "ocr"]).default("auto"),
    pageRange: z.string().default(""),
    outputFormats: z
      .array(z.string().min(1))
      .min(1)
      .default(["markdown", "structured_content", "middle_json"]),
    pollIntervalMs: z.number().int().min(0).default(2_000),
    timeoutMs: z.number().int().min(1).default(1_800_000),
    requestTimeoutMs: z.number().int().min(1).default(120_000),
    version: z.string().min(1).default("auto"),
  })
  .strict();

const QdrantSchema = z
  .object({
    url: z.string().trim().min(1),
    collection: z.string().trim().min(1).default("ayaka_chunks"),
    ...SecretFields,
    timeoutMs: z.number().int().min(1).default(30_000),
  })
  .strict();

const RetrievalSchema = z
  .object({
    topK: z.number().int().min(1).max(100).default(10),
    maxContextChars: z.number().int().min(1).default(14_000),
  })
  .strict();

const IngestSchema = z
  .object({
    parseConcurrency: z.number().int().min(1).default(2),
    upsertBatchSize: z.number().int().min(1).default(256),
  })
  .strict();

const RawConfigSchema = z
  .object({
    dataDir: z.string().trim().min(1),
    language: z.enum(["en", "zh"]).default("en"),
    embedding: EmbeddingSchema,
    mineru: MineruSchema.optional(),
    qdrant: QdrantSchema.optional(),
    retrieval: RetrievalSchema.optional(),
    ingest: IngestSchema.optional(),
  })
  .strict();

function formatIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const field = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `${field}: ${issue.message}`;
    })
    .join("; ");
}

function resolveSecret(
  apiKey: string | undefined,
  apiKeyEnv: string | undefined,
  env: NodeJS.ProcessEnv,
  label: string,
): string | undefined {
  if (apiKey !== undefined && apiKeyEnv !== undefined) {
    throw new ConfigError(`${label}: apiKey and apiKeyEnv are mutually exclusive`, {
      code: "invalid_config",
    });
  }
  if (apiKeyEnv !== undefined) {
    const value = env[apiKeyEnv];
    if (!value) {
      throw new ConfigError(
        `${label}.apiKeyEnv references ${apiKeyEnv}, but that environment variable is not set`,
        { code: "missing_secret" },
      );
    }
    return value;
  }
  return apiKey;
}

function validateEmbeddingEndpoint(value: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch (error) {
    throw new ConfigError(
      `embedding.endpoint must be a valid http(s) URL (received ${JSON.stringify(value)})`,
      { code: "invalid_config", cause: error },
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(
      `embedding.endpoint must use http or https protocol (received ${JSON.stringify(parsed.protocol)})`,
      { code: "invalid_config" },
    );
  }
  if (parsed.hostname.length === 0) {
    throw new ConfigError("embedding.endpoint must include a hostname", { code: "invalid_config" });
  }
  return value;
}

function isParser(value: unknown): value is Parser {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.name === "string" &&
    candidate.name.length > 0 &&
    typeof candidate.supports === "function" &&
    typeof candidate.fingerprint === "function" &&
    typeof candidate.parse === "function" &&
    typeof candidate.close === "function"
  );
}

function isVectorStore(value: unknown): value is VectorStore {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.name === "string" &&
    candidate.name.length > 0 &&
    (candidate.collection === null || typeof candidate.collection === "string") &&
    typeof candidate.ensureCollection === "function" &&
    typeof candidate.upsert === "function" &&
    typeof candidate.search === "function" &&
    typeof candidate.delete === "function" &&
    typeof candidate.count === "function" &&
    typeof candidate.close === "function"
  );
}

export function resolveConfig(
  input: RagConfig,
  env: NodeJS.ProcessEnv = process.env,
  depsInput: RagDependencies = {},
  queueOverrides?: Partial<ResolvedQueueConfig>,
): ResolvedConfig {
  if (typeof depsInput !== "object" || depsInput === null || Array.isArray(depsInput)) {
    throw new ConfigError("deps must be an object", { code: "invalid_config" });
  }
  const deps = depsInput;
  const parsed = RawConfigSchema.safeParse(input);
  if (!parsed.success) {
    const missingEmbedding = parsed.error.issues.some(
      (issue) => issue.path[0] === "embedding" && issue.code === "invalid_type",
    );
    throw new ConfigError(`Invalid RagConfig: ${formatIssues(parsed.error)}`, {
      code: missingEmbedding ? "missing_embedding" : "invalid_config",
    });
  }
  const raw = parsed.data;

  const embeddingApiKey = resolveSecret(
    raw.embedding.apiKey,
    raw.embedding.apiKeyEnv,
    env,
    "embedding",
  );
  const embedding: ResolvedEmbeddingConfig = {
    endpoint: validateEmbeddingEndpoint(raw.embedding.endpoint),
    model: raw.embedding.model,
    apiKey: embeddingApiKey,
    batchSize: raw.embedding.batchSize,
    timeoutMs: raw.embedding.timeoutMs,
    normalize: raw.embedding.normalize,
    maxInputChars: raw.embedding.maxInputChars,
  };

  const injectedParser = deps.parser;
  if (injectedParser !== undefined && !isParser(injectedParser)) {
    throw new ConfigError("deps.parser must implement the Parser interface", {
      code: "invalid_config",
    });
  }
  let parser: Parser | null = null;
  let mineru: ResolvedMineruConfig | null = null;
  if (injectedParser !== undefined) {
    if (raw.mineru !== undefined) {
      throw new ConfigError("mineru config and injected deps.parser are mutually exclusive", {
        code: "invalid_config",
      });
    }
    parser = injectedParser;
  } else {
    if (!raw.mineru) {
      throw new ConfigError(
        "mineru.baseUrl is required when using the default parser (or inject deps.parser)",
        { code: "invalid_config" },
      );
    }
    mineru = {
      baseUrl: raw.mineru.baseUrl.replace(/\/+$/, ""),
      tier: raw.mineru.tier,
      ocrMode: raw.mineru.ocrMode,
      pageRange: raw.mineru.pageRange,
      outputFormats: [...raw.mineru.outputFormats],
      pollIntervalMs: raw.mineru.pollIntervalMs,
      timeoutMs: raw.mineru.timeoutMs,
      requestTimeoutMs: raw.mineru.requestTimeoutMs,
      version: raw.mineru.version,
    };
  }

  const injectedVectorStore = deps.vectorStore;
  if (injectedVectorStore !== undefined && !isVectorStore(injectedVectorStore)) {
    throw new ConfigError("deps.vectorStore must implement the VectorStore interface", {
      code: "invalid_config",
    });
  }
  let vectorStore: VectorStore | null = null;
  let qdrant: ResolvedQdrantConfig | null = null;
  if (injectedVectorStore !== undefined) {
    if (raw.qdrant !== undefined) {
      throw new ConfigError("qdrant config and injected deps.vectorStore are mutually exclusive", {
        code: "invalid_config",
      });
    }
    vectorStore = injectedVectorStore;
  } else {
    if (!raw.qdrant) {
      throw new ConfigError(
        "qdrant.url is required when using the default vector store (or inject deps.vectorStore)",
        { code: "invalid_config" },
      );
    }
    const qdrantApiKey = resolveSecret(raw.qdrant.apiKey, raw.qdrant.apiKeyEnv, env, "qdrant");
    qdrant = {
      url: raw.qdrant.url.replace(/\/+$/, ""),
      collection: raw.qdrant.collection,
      apiKey: qdrantApiKey,
      timeoutMs: raw.qdrant.timeoutMs,
    };
  }

  return {
    dataDir: raw.dataDir,
    language: raw.language,
    embedding,
    parser,
    mineru,
    vectorStore,
    qdrant,
    retrieval: raw.retrieval ?? { topK: 10, maxContextChars: 14_000 },
    ingest: raw.ingest ?? { parseConcurrency: 2, upsertBatchSize: 256 },
    queue: resolveQueueConfig(queueOverrides),
  };
}
