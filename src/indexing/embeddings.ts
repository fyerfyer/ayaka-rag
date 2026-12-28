import pRetry from "p-retry";
import type { ResolvedEmbeddingConfig } from "../config/index.js";
import { EmbeddingError } from "../errors.js";
import { clipText, redactSecrets } from "../logging.js";

interface EmbeddingClientOptions {
  fetchImpl?: typeof fetch;
  retry?: { minTimeout?: number; maxTimeout?: number };
}

const RETRIES = 4;
const DEFAULT_MIN_TIMEOUT_MS = 1_000;
const DEFAULT_MAX_TIMEOUT_MS = 8_000;

interface ParsedEmbeddingItem {
  index: number;
  embedding: number[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "unknown error";
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

function isTimeoutLike(error: unknown): boolean {
  if (error instanceof Error) {
    return error.name === "TimeoutError" || /timed?\s*out|timeout/i.test(error.message);
  }
  return false;
}

function isAbortLike(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortReason(signal);
  return await new Promise<T>((resolve, reject) => {
    function cleanup() {
      signal.removeEventListener("abort", onAbort);
    }
    function onAbort() {
      cleanup();
      reject(abortReason(signal));
    }
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
  });
}

function l2Normalize(vector: number[]): number[] {
  let sumSquares = 0;
  for (const value of vector) {
    sumSquares += value * value;
  }
  if (sumSquares === 0) return vector.map(() => 0);
  const norm = Math.sqrt(sumSquares);
  return vector.map((value) => (value === 0 ? 0 : value / norm));
}

export class EmbeddingClient {
  readonly model: string;
  private readonly config: ResolvedEmbeddingConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly minTimeout: number;
  private readonly maxTimeout: number;

  constructor(config: ResolvedEmbeddingConfig, options: EmbeddingClientOptions = {}) {
    this.config = config;
    this.model = config.model;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.minTimeout = options.retry?.minTimeout ?? DEFAULT_MIN_TIMEOUT_MS;
    this.maxTimeout = options.retry?.maxTimeout ?? DEFAULT_MAX_TIMEOUT_MS;
  }

  async embedQuery(text: string, options: { signal?: AbortSignal } = {}): Promise<number[]> {
    const vectors = await this.embedRequest([text], this.config.queryPrefix, options);
    const vector = vectors[0];
    if (vector === undefined) {
      throw new EmbeddingError("embedding response returned no vector for the query", {
        code: "invalid_response",
        retryable: false,
      });
    }
    return vector;
  }

  async embedDocuments(
    texts: string[],
    options: { signal?: AbortSignal } = {},
  ): Promise<number[][]> {
    return await this.embedRequest(texts, this.config.documentPrefix, options);
  }

  // Compatibility alias: `embed` keeps document semantics.
  async embed(texts: string[], options: { signal?: AbortSignal } = {}): Promise<number[][]> {
    return await this.embedDocuments(texts, options);
  }

  private async embedRequest(
    texts: string[],
    prefix: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<number[][]> {
    if (texts.length === 0) return [];
    const signal = options.signal;
    if (signal?.aborted) {
      throw new EmbeddingError("embedding request aborted before start", {
        code: "aborted",
        retryable: false,
        cause: abortReason(signal),
      });
    }
    // Truncate the original text first, then prepend the prefix; the prefix is not
    // counted against maxInputChars so chunk text truncation semantics stay stable.
    const prepared = texts.map((text) => `${prefix}${text.slice(0, this.config.maxInputChars)}`);
    const vectors: number[][] = [];
    for (let offset = 0; offset < prepared.length; offset += this.config.batchSize) {
      const batch = prepared.slice(offset, offset + this.config.batchSize);
      const batchVectors = await this.embedBatch(batch, signal);
      vectors.push(...batchVectors);
    }
    return vectors;
  }

  async close(): Promise<void> {
    return Promise.resolve();
  }

  private async embedBatch(batch: string[], signal: AbortSignal | undefined): Promise<number[][]> {
    const url = this.config.endpoint;
    try {
      return await pRetry(
        async (attemptNumber) => {
          if (signal?.aborted) {
            throw new EmbeddingError(`embedding request aborted (attempt ${attemptNumber})`, {
              code: "aborted",
              retryable: false,
              cause: abortReason(signal),
            });
          }
          return await this.requestBatch(url, batch, attemptNumber, signal);
        },
        {
          retries: RETRIES,
          factor: 2,
          minTimeout: this.minTimeout,
          maxTimeout: this.maxTimeout,
          signal,
          shouldRetry: ({ error }) => error instanceof EmbeddingError && error.retryable,
        },
      );
    } catch (error) {
      if (signal?.aborted) {
        if (error instanceof EmbeddingError && error.code === "aborted") throw error;
        throw new EmbeddingError(
          `embedding request aborted: ${clipText(redactSecrets(errorText(error), [this.config.apiKey]))}`,
          { code: "aborted", retryable: false, cause: error },
        );
      }
      throw error;
    }
  }

  private async requestBatch(
    url: string,
    batch: string[],
    attemptNumber: number,
    signal: AbortSignal | undefined,
  ): Promise<number[][]> {
    const timeoutSignal = AbortSignal.timeout(this.config.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.config.apiKey !== undefined) {
      headers.Authorization = `Bearer ${this.config.apiKey}`;
    }
    let response: Response;
    try {
      response = await raceWithAbort(
        this.fetchImpl(url, {
          method: "POST",
          headers,
          body: JSON.stringify({ model: this.config.model, input: batch }),
          signal: combined,
        }),
        combined,
      );
    } catch (error) {
      throw this.transportError(url, attemptNumber, error, signal, timeoutSignal);
    }

    let bodyText: string;
    try {
      if (typeof response.text === "function") {
        bodyText = await raceWithAbort(response.text(), combined);
      } else {
        const json = (response as unknown as { json?: () => Promise<unknown> }).json;
        if (typeof json !== "function") {
          throw new TypeError("response body is not readable");
        }
        const parsed = await raceWithAbort(json.call(response), combined);
        bodyText = JSON.stringify(parsed);
      }
    } catch (error) {
      throw this.transportError(url, attemptNumber, error, signal, timeoutSignal);
    }

    const status =
      typeof response.status === "number" ? response.status : response.ok === true ? 200 : 0;
    if (status < 200 || status >= 300) {
      const retryable = status === 429 || status >= 500;
      throw new EmbeddingError(
        `embedding request POST ${url} failed with status ${status} (attempt ${attemptNumber}): ${clipText(redactSecrets(bodyText, [this.config.apiKey]))}`,
        { code: "http_error", retryable, status },
      );
    }
    return this.parseResponse(batch.length, bodyText, url, attemptNumber);
  }

  private transportError(
    url: string,
    attemptNumber: number,
    error: unknown,
    externalSignal: AbortSignal | undefined,
    timeoutSignal: AbortSignal,
  ): EmbeddingError {
    if (externalSignal?.aborted) {
      return new EmbeddingError(
        `embedding request POST ${url} aborted (attempt ${attemptNumber})`,
        { code: "aborted", retryable: false, cause: error },
      );
    }
    const detail = clipText(redactSecrets(errorText(error), [this.config.apiKey]));
    if (timeoutSignal.aborted || isTimeoutLike(error)) {
      return new EmbeddingError(
        `embedding request POST ${url} timed out after ${this.config.timeoutMs}ms (attempt ${attemptNumber}): ${detail}`,
        { code: "timeout", retryable: true, cause: error },
      );
    }
    if (isAbortLike(error)) {
      return new EmbeddingError(
        `embedding request POST ${url} aborted (attempt ${attemptNumber}): ${detail}`,
        { code: "aborted", retryable: false, cause: error },
      );
    }
    return new EmbeddingError(
      `embedding request POST ${url} failed with network error (attempt ${attemptNumber}): ${detail}`,
      { code: "network_error", retryable: true, cause: error },
    );
  }

  private parseResponse(
    expectedCount: number,
    bodyText: string,
    url: string,
    attemptNumber: number,
  ): number[][] {
    const redactedBody = clipText(redactSecrets(bodyText, [this.config.apiKey]));
    const invalid = (detail: string, cause?: unknown): EmbeddingError =>
      new EmbeddingError(
        `embedding response from POST ${url} ${detail} (attempt ${attemptNumber}): ${redactedBody}`,
        { code: "invalid_response", retryable: false, cause },
      );

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch (error) {
      throw invalid("is not valid JSON", error);
    }
    if (!isRecord(parsed) || !Array.isArray(parsed.data)) {
      throw invalid("must be an object with a data array");
    }
    const items = parsed.data;
    if (items.length !== expectedCount) {
      throw invalid(`returned ${items.length} embeddings for a batch of ${expectedCount}`);
    }

    const rows: ParsedEmbeddingItem[] = [];
    const seenIndices = new Set<number>();
    for (const item of items) {
      if (!isRecord(item)) throw invalid("contains a non-object data entry");
      if (!Array.isArray(item.embedding)) throw invalid("contains an entry without an embedding");
      let index: number;
      if (item.index === undefined) {
        if (expectedCount !== 1) {
          throw invalid(
            `contains an entry without index for a batch of ${expectedCount}; explicit unique indices are required`,
          );
        }
        index = 0;
      } else {
        if (
          typeof item.index !== "number" ||
          !Number.isInteger(item.index) ||
          item.index < 0 ||
          item.index >= expectedCount
        ) {
          throw invalid(
            `contains an invalid index ${JSON.stringify(item.index)} for a batch of ${expectedCount}`,
          );
        }
        index = item.index;
      }
      if (seenIndices.has(index)) {
        throw invalid(`contains duplicate index ${index}`);
      }
      seenIndices.add(index);
      if (item.embedding.length === 0) throw invalid("contains an empty embedding");
      const embedding: number[] = [];
      for (const value of item.embedding) {
        if (typeof value !== "number" || !Number.isFinite(value)) {
          throw invalid("contains a non-finite embedding value");
        }
        embedding.push(value);
      }
      rows.push({ index, embedding });
    }

    rows.sort((a, b) => a.index - b.index);
    const expectedDimension = rows[0]?.embedding.length ?? 0;
    for (const row of rows) {
      if (row.embedding.length !== expectedDimension) {
        throw new EmbeddingError(
          `embedding dimension mismatch from POST ${url}: expected ${expectedDimension}, received ${row.embedding.length} (attempt ${attemptNumber})`,
          { code: "dimension_mismatch", retryable: false },
        );
      }
    }
    if (this.config.normalize) {
      return rows.map((row) => l2Normalize(row.embedding));
    }
    return rows.map((row) => row.embedding);
  }
}
