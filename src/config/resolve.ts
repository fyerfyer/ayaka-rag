import type { Parser, VectorStore } from "../adapters.js";
import type { RagConfig, RagDependencies } from "../contracts/config.js";
import { ConfigError } from "../errors.js";
import { INGEST_DEFAULTS, RETRIEVAL_DEFAULTS, resolveQueueConfig } from "./defaults.js";
import { formatIssues, RawConfigSchema } from "./schemas.js";
import type {
  ResolvedConfig,
  ResolvedEmbeddingConfig,
  ResolvedMineruConfig,
  ResolvedQdrantConfig,
  ResolvedQueueConfig,
  ResolvedRerankConfig,
} from "./types.js";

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

function validateHttpEndpoint(value: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    // Never echo the raw value or attach the native URL TypeError as cause:
    // Node's TypeError.input contains the raw URL including userinfo/query tokens.
    throw new ConfigError(`${label} must be a valid http(s) URL`, {
      code: "invalid_config",
      cause: Object.assign(new Error("Invalid http(s) URL"), { code: "ERR_INVALID_URL" }),
    });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ConfigError(`${label} must use http or https protocol`, {
      code: "invalid_config",
    });
  }
  // URL parsing normalizes hostname; a non-empty hostname is required.
  if (parsed.hostname.length === 0) {
    throw new ConfigError(`${label} must include a hostname`, { code: "invalid_config" });
  }
  return value;
}

function validateEmbeddingEndpoint(value: string): string {
  return validateHttpEndpoint(value, "embedding.endpoint");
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
    queryPrefix: raw.embedding.queryPrefix,
    documentPrefix: raw.embedding.documentPrefix,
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

  let rerank: ResolvedRerankConfig | null = null;
  if (raw.rerank !== undefined) {
    const rerankApiKey = resolveSecret(raw.rerank.apiKey, raw.rerank.apiKeyEnv, env, "rerank");
    const endpoint = validateHttpEndpoint(raw.rerank.endpoint, "rerank.endpoint");
    rerank = {
      endpoint,
      ...(rerankApiKey === undefined ? {} : { apiKey: rerankApiKey }),
      ...(raw.rerank.model === undefined ? {} : { model: raw.rerank.model }),
      timeoutMs: raw.rerank.timeoutMs,
      maxCandidates: raw.rerank.maxCandidates,
      maxTextChars: raw.rerank.maxTextChars,
    };
  }
  const requestedRerank = raw.retrieval?.rerank;
  if (requestedRerank === true && rerank === null) {
    throw new ConfigError(
      "retrieval.rerank=true requires a rerank configuration with a valid endpoint",
      { code: "invalid_config" },
    );
  }
  const rerankEnabled = rerank !== null && (requestedRerank ?? true);

  return {
    dataDir: raw.dataDir,
    language: raw.language,
    embedding,
    parser,
    mineru,
    vectorStore,
    qdrant,
    rerank,
    retrieval: {
      topK: raw.retrieval?.topK ?? RETRIEVAL_DEFAULTS.topK,
      maxContextChars: raw.retrieval?.maxContextChars ?? RETRIEVAL_DEFAULTS.maxContextChars,
      rerank: rerankEnabled,
    },
    ingest: raw.ingest ?? { ...INGEST_DEFAULTS },
    queue: resolveQueueConfig(queueOverrides),
  };
}
