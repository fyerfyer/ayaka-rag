import { isAbortSignalLike } from "../abort-signal.js";
import type { VectorFilters } from "../adapters.js";
import type {
  ChunkType,
  SearchFilters,
  SearchOptions,
  SearchTraceEvent,
} from "../contracts/retrieval.js";
import { EmbeddingError, IndexNotReadyError, InvalidArgumentError } from "../errors.js";
import { validateUserMetadata } from "../metadata.js";

export interface ValidatedSearchOptions {
  topK: number;
  maxContextChars: number;
  filters: SearchFilters | undefined;
  rerank: boolean | undefined;
  onTrace: ((event: SearchTraceEvent) => void | Promise<void>) | undefined;
  signal: AbortSignal | undefined;
}

const KNOWN_FILTER_KEYS = new Set([
  "documentIds",
  "pages",
  "chunkTypes",
  "excludeChunkTypes",
  "metadata",
]);
const KNOWN_CHUNK_TYPES: ReadonlySet<string> = new Set<ChunkType>([
  "text",
  "table_row",
  "table_cell",
  "table_schema",
  "image",
]);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateStringArray(raw: unknown, label: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== "string")) {
    throw new InvalidArgumentError(`filters.${label} must be an array of strings`);
  }
  return [...(raw as string[])];
}

function validateChunkTypeArray(raw: unknown, label: string): ChunkType[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new InvalidArgumentError(
      `filters.${label} must be an array of known chunk types (text, table_row, table_cell, table_schema, image)`,
    );
  }
  const values: ChunkType[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !KNOWN_CHUNK_TYPES.has(item)) {
      throw new InvalidArgumentError(
        `filters.${label} must contain only known chunk types (text, table_row, table_cell, table_schema, image)`,
      );
    }
    values.push(item as ChunkType);
  }
  return values;
}

export function validateFilters(value: unknown): SearchFilters | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) {
    throw new InvalidArgumentError("filters must be an object");
  }
  for (const key of Object.keys(value)) {
    if (!KNOWN_FILTER_KEYS.has(key)) {
      throw new InvalidArgumentError(`Unknown search filter field: ${key}`);
    }
  }
  const filters: SearchFilters = {};
  const documentIds = validateStringArray(value.documentIds, "documentIds");
  if (documentIds !== undefined) filters.documentIds = documentIds;
  const chunkTypes = validateChunkTypeArray(value.chunkTypes, "chunkTypes");
  if (chunkTypes !== undefined) filters.chunkTypes = chunkTypes;
  const excludeChunkTypes = validateChunkTypeArray(value.excludeChunkTypes, "excludeChunkTypes");
  if (excludeChunkTypes !== undefined) filters.excludeChunkTypes = excludeChunkTypes;

  const rawPages = value.pages;
  if (rawPages !== undefined) {
    if (
      !Array.isArray(rawPages) ||
      rawPages.some((page) => typeof page !== "number" || !Number.isInteger(page) || page < 1)
    ) {
      throw new InvalidArgumentError("filters.pages must be an array of positive integers");
    }
    filters.pages = [...(rawPages as number[])];
  }
  if (value.metadata !== undefined) {
    filters.metadata = validateUserMetadata(value.metadata, {
      allowEmpty: false,
      label: "filters.metadata",
    });
  }
  return filters;
}

export function toVectorFilters(
  filters: SearchFilters,
  effectiveDocumentIds: string[] | undefined,
): VectorFilters {
  const vectorFilters: VectorFilters = {};
  if (effectiveDocumentIds !== undefined) vectorFilters.documentIds = [...effectiveDocumentIds];
  if (filters.pages !== undefined) vectorFilters.pages = [...filters.pages];
  if (filters.chunkTypes !== undefined) vectorFilters.chunkTypes = [...filters.chunkTypes];
  if (filters.excludeChunkTypes !== undefined) {
    vectorFilters.excludeChunkTypes = [...filters.excludeChunkTypes];
  }
  return vectorFilters;
}

export function validateSearchOptions(
  rawOptions: unknown,
  defaultTopK: number,
  defaultMaxContextChars: number,
): ValidatedSearchOptions {
  if (rawOptions !== undefined && !isRecord(rawOptions)) {
    throw new InvalidArgumentError("search options must be an object");
  }
  const options = rawOptions as SearchOptions | undefined;
  const topK = options?.topK ?? defaultTopK;
  if (!Number.isInteger(topK) || topK < 1 || topK > 100) {
    throw new InvalidArgumentError("topK must be an integer between 1 and 100");
  }
  const maxContextChars = options?.maxContextChars ?? defaultMaxContextChars;
  if (!Number.isInteger(maxContextChars) || maxContextChars < 1) {
    throw new InvalidArgumentError("maxContextChars must be a positive integer");
  }
  if (options?.rerank !== undefined && typeof options.rerank !== "boolean") {
    throw new InvalidArgumentError("rerank must be a boolean");
  }
  if (options?.onTrace !== undefined && typeof options.onTrace !== "function") {
    throw new InvalidArgumentError("onTrace must be a function");
  }
  if (options?.signal !== undefined && !isAbortSignalLike(options.signal)) {
    throw new InvalidArgumentError("signal must be an AbortSignal");
  }
  const filters = validateFilters(options?.filters);
  return {
    topK,
    maxContextChars,
    filters,
    rerank: options?.rerank,
    onTrace: options?.onTrace,
    signal: options?.signal,
  };
}

export function validateEmbeddingVector(vectorValue: unknown, expectedDimension: number): number[] {
  if (!Array.isArray(vectorValue)) {
    throw new EmbeddingError("Embedder returned a non-array embedding vector", {
      code: "invalid_response",
    });
  }
  const vector: number[] = [];
  for (const value of vectorValue) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new EmbeddingError("Embedder returned a non-finite or non-numeric embedding value", {
        code: "invalid_response",
      });
    }
    vector.push(value);
  }
  if (vector.length !== expectedDimension) {
    throw new IndexNotReadyError(
      `Query embedding dimension ${vector.length} does not match index dimension ${expectedDimension}`,
      { code: "embedding_dimension_mismatch" },
    );
  }
  return vector;
}
