import type { SearchFilters } from "@ayaka-rag/core";
import { InvalidArgumentError } from "@ayaka-rag/core";
import type {
  GetDocumentToolInput,
  GetMediaToolInput,
  GetTableToolInput,
  RagToolExecutionOptions,
  SearchToolInput,
} from "./types.js";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function isAbortSignalLike(value: unknown): value is AbortSignal {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.aborted === "boolean" &&
    typeof candidate.addEventListener === "function" &&
    typeof candidate.removeEventListener === "function"
  );
}

export function validateExecutionOptions(
  options: unknown,
  label: string,
): RagToolExecutionOptions | undefined {
  if (options === undefined) return undefined;
  if (!isPlainObject(options)) {
    throw new InvalidArgumentError(`${label}: options must be an object`);
  }
  const signal = options.signal;
  if (signal !== undefined && !isAbortSignalLike(signal)) {
    throw new InvalidArgumentError(`${label}: signal must be an AbortSignal`);
  }
  return signal === undefined ? {} : { signal };
}

function assertAllowedKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new InvalidArgumentError(`${label}: unknown field ${key}`);
    }
  }
}

function requireNonEmptyString(
  value: Record<string, unknown>,
  field: string,
  label: string,
): string {
  const raw = value[field];
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new InvalidArgumentError(`${label}: ${field} must be a non-empty string`);
  }
  return raw;
}

function validateFilters(raw: unknown): SearchFilters | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw new InvalidArgumentError("search: filters must be an object");
  }
  // Field-level validation (unknown keys, metadata constraints, chunk types, ...)
  // is enforced by @ayaka-rag/core's public search API to keep one source of truth.
  return raw as unknown as SearchFilters;
}

export function validateSearchInput(input: unknown): SearchToolInput {
  if (!isPlainObject(input)) {
    throw new InvalidArgumentError("search: input must be an object");
  }
  assertAllowedKeys(input, ["query", "topK", "maxContextChars", "filters", "rerank"], "search");
  const query = requireNonEmptyString(input, "query", "search");
  const result: SearchToolInput = { query };
  if (input.topK !== undefined) {
    if (
      typeof input.topK !== "number" ||
      !Number.isInteger(input.topK) ||
      input.topK < 1 ||
      input.topK > 100
    ) {
      throw new InvalidArgumentError("search: topK must be an integer between 1 and 100");
    }
    result.topK = input.topK;
  }
  if (input.maxContextChars !== undefined) {
    if (
      typeof input.maxContextChars !== "number" ||
      !Number.isInteger(input.maxContextChars) ||
      input.maxContextChars < 1
    ) {
      throw new InvalidArgumentError("search: maxContextChars must be a positive integer");
    }
    result.maxContextChars = input.maxContextChars;
  }
  if (input.rerank !== undefined) {
    if (typeof input.rerank !== "boolean") {
      throw new InvalidArgumentError("search: rerank must be a boolean");
    }
    result.rerank = input.rerank;
  }
  const filters = validateFilters(input.filters);
  if (filters !== undefined) result.filters = filters;
  return result;
}

export function validateGetDocumentInput(input: unknown): GetDocumentToolInput {
  if (!isPlainObject(input)) {
    throw new InvalidArgumentError("get_document: input must be an object");
  }
  assertAllowedKeys(input, ["documentId"], "get_document");
  return { documentId: requireNonEmptyString(input, "documentId", "get_document") };
}

export function validateGetTableInput(input: unknown): GetTableToolInput {
  if (!isPlainObject(input)) {
    throw new InvalidArgumentError("get_table: input must be an object");
  }
  assertAllowedKeys(input, ["tableId"], "get_table");
  return { tableId: requireNonEmptyString(input, "tableId", "get_table") };
}

export function validateGetMediaInput(input: unknown): GetMediaToolInput {
  if (!isPlainObject(input)) {
    throw new InvalidArgumentError("get_media: input must be an object");
  }
  assertAllowedKeys(input, ["documentId", "assetName"], "get_media");
  return {
    documentId: requireNonEmptyString(input, "documentId", "get_media"),
    assetName: requireNonEmptyString(input, "assetName", "get_media"),
  };
}
