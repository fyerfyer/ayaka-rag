import pRetry from "p-retry";
import { RERANK_HTTP_POLICY, type ResolvedRerankConfig } from "../config/index.js";
import { RerankError } from "../errors.js";
import { clipText, redactSecrets } from "../logging.js";

export interface RerankHit {
  index: number;
  score: number;
}

export interface RerankResult {
  hits: RerankHit[];
  attempts: number;
}

interface RerankClientOptions {
  fetchImpl?: typeof fetch;
}

const MAX_ERROR_DETAIL_CHARS = 400;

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
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" || /timed?\s*out|timeout/i.test(error.message))
  );
}

function isAbortLike(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) throw abortReason(signal);
  return await new Promise<T>((resolve, reject) => {
    function cleanup(): void {
      signal.removeEventListener("abort", onAbort);
    }
    function onAbort(): void {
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

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

export class RerankClient {
  readonly maxCandidates: number;
  readonly maxTextChars: number;
  private readonly config: ResolvedRerankConfig;
  private readonly fetchImpl: typeof fetch;

  constructor(config: ResolvedRerankConfig, options: RerankClientOptions = {}) {
    this.config = config;
    this.maxCandidates = config.maxCandidates;
    this.maxTextChars = config.maxTextChars;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async rerank(
    query: string,
    texts: string[],
    options: { signal?: AbortSignal } = {},
  ): Promise<RerankResult> {
    if (texts.length === 0) return { hits: [], attempts: 0 };
    const externalSignal = options.signal;
    if (externalSignal?.aborted) {
      throw new RerankError("rerank request aborted before start", {
        code: "aborted",
        retryable: false,
        attempts: 1,
        cause: abortReason(externalSignal),
      });
    }
    const slicedTexts = texts
      .slice(0, this.config.maxCandidates)
      .map((text) => text.slice(0, this.config.maxTextChars));
    if (slicedTexts.length === 0) return { hits: [], attempts: 0 };

    let lastAttempt = 0;
    try {
      const result = await pRetry(
        async (attemptNumber) => {
          lastAttempt = attemptNumber;
          if (externalSignal?.aborted) {
            throw new RerankError(`rerank request aborted (attempt ${attemptNumber})`, {
              code: "aborted",
              retryable: false,
              attempts: attemptNumber,
              cause: abortReason(externalSignal),
            });
          }
          return await this.request(query, slicedTexts, attemptNumber, externalSignal);
        },
        {
          retries: RERANK_HTTP_POLICY.retries,
          factor: RERANK_HTTP_POLICY.factor,
          minTimeout: RERANK_HTTP_POLICY.minTimeoutMs,
          maxTimeout: RERANK_HTTP_POLICY.maxTimeoutMs,
          ...(externalSignal === undefined ? {} : { signal: externalSignal }),
          shouldRetry: ({ error }) =>
            error instanceof RerankError && error.retryable && externalSignal?.aborted !== true,
        },
      );
      return { hits: result, attempts: lastAttempt };
    } catch (error) {
      if (externalSignal?.aborted) {
        if (error instanceof RerankError && error.code === "aborted") throw error;
        const attempts =
          error instanceof RerankError ? (error.attempts ?? 1) : Math.max(1, lastAttempt);
        throw new RerankError(`rerank request aborted (attempt ${attempts})`, {
          code: "aborted",
          retryable: false,
          attempts,
          cause: error instanceof RerankError ? (error.cause ?? error) : error,
        });
      }
      if (error instanceof RerankError) throw error;
      const attempts = Math.max(1, lastAttempt);
      throw new RerankError(
        clipText(
          `rerank request failed: ${clipText(redactSecrets(errorText(error), [this.config.apiKey, this.config.endpoint]), MAX_ERROR_DETAIL_CHARS)}`,
          500,
        ),
        {
          code: "network_error",
          retryable: true,
          attempts,
          cause: error,
        },
      );
    }
  }

  async close(): Promise<void> {
    return Promise.resolve();
  }

  private sanitizeDetail(bodyText: string): string {
    return clipText(
      redactSecrets(bodyText, [this.config.apiKey, this.config.endpoint])
        .replace(/\s+/g, " ")
        .trim(),
      MAX_ERROR_DETAIL_CHARS,
    );
  }

  private sanitizeErrorMessage(message: string): string {
    return clipText(redactSecrets(message, [this.config.apiKey, this.config.endpoint]), 500);
  }

  private async request(
    query: string,
    texts: string[],
    attemptNumber: number,
    externalSignal: AbortSignal | undefined,
  ): Promise<RerankHit[]> {
    const timeoutSignal = AbortSignal.timeout(this.config.timeoutMs);
    const combined = externalSignal
      ? AbortSignal.any([externalSignal, timeoutSignal])
      : timeoutSignal;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.config.apiKey !== undefined) {
      headers.Authorization = `Bearer ${this.config.apiKey}`;
    }

    const requestBody =
      this.config.model === undefined
        ? { query, texts, truncate: true }
        : { model: this.config.model, query, texts, truncate: true };
    let response: Response;
    try {
      response = await raceWithAbort(
        this.fetchImpl(this.config.endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(requestBody),
          signal: combined,
        }),
        combined,
      );
    } catch (error) {
      throw this.transportError(attemptNumber, error, externalSignal, timeoutSignal);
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
      throw this.transportError(attemptNumber, error, externalSignal, timeoutSignal);
    }

    const status =
      typeof response.status === "number" ? response.status : response.ok === true ? 200 : 0;
    if (status < 200 || status >= 300) {
      const retryable = isRetryableStatus(status);
      throw new RerankError(
        this.sanitizeErrorMessage(
          `rerank request failed with status ${status} (attempt ${attemptNumber}): ${this.sanitizeDetail(bodyText)}`,
        ),
        { code: "http_error", retryable, status, attempts: attemptNumber },
      );
    }
    return this.parseResponse(texts.length, bodyText, attemptNumber);
  }

  private transportError(
    attemptNumber: number,
    error: unknown,
    externalSignal: AbortSignal | undefined,
    timeoutSignal: AbortSignal,
  ): RerankError {
    if (externalSignal?.aborted) {
      return new RerankError(`rerank request aborted (attempt ${attemptNumber})`, {
        code: "aborted",
        retryable: false,
        attempts: attemptNumber,
        cause: error,
      });
    }
    const detail = this.sanitizeDetail(errorText(error));
    if (timeoutSignal.aborted || isTimeoutLike(error)) {
      return new RerankError(
        this.sanitizeErrorMessage(
          `rerank request timed out after ${this.config.timeoutMs}ms (attempt ${attemptNumber}): ${detail}`,
        ),
        { code: "timeout", retryable: true, attempts: attemptNumber, cause: error },
      );
    }
    if (isAbortLike(error)) {
      return new RerankError(
        this.sanitizeErrorMessage(`rerank request aborted (attempt ${attemptNumber}): ${detail}`),
        { code: "aborted", retryable: false, attempts: attemptNumber, cause: error },
      );
    }
    return new RerankError(
      this.sanitizeErrorMessage(
        `rerank request failed with network error (attempt ${attemptNumber}): ${detail}`,
      ),
      { code: "network_error", retryable: true, attempts: attemptNumber, cause: error },
    );
  }

  private parseResponse(
    expectedCount: number,
    bodyText: string,
    attemptNumber: number,
  ): RerankHit[] {
    const detail = this.sanitizeDetail(bodyText);
    const invalid = (reason: string, cause?: unknown): RerankError =>
      new RerankError(
        this.sanitizeErrorMessage(
          `rerank response ${reason} (attempt ${attemptNumber}): ${detail}`,
        ),
        { code: "invalid_response", retryable: false, attempts: attemptNumber, cause },
      );

    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch (error) {
      throw invalid("is not valid JSON", error);
    }
    if (!Array.isArray(parsed)) throw invalid("must be an array");
    if (parsed.length !== expectedCount) {
      throw invalid(`returned ${parsed.length} entries for ${expectedCount} texts`);
    }
    const seenIndices = new Set<number>();
    const hits: RerankHit[] = [];
    for (const item of parsed) {
      if (!isRecord(item)) throw invalid("contains a non-object entry");
      const index = item.index;
      if (
        typeof index !== "number" ||
        !Number.isInteger(index) ||
        index < 0 ||
        index >= expectedCount
      ) {
        throw invalid(`contains an invalid index ${JSON.stringify(index)}`);
      }
      if (seenIndices.has(index)) throw invalid(`contains duplicate index ${index}`);
      seenIndices.add(index);
      const score = item.score;
      if (typeof score !== "number" || !Number.isFinite(score)) {
        throw invalid("contains a missing or non-finite score");
      }
      hits.push({ index, score });
    }
    hits.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return left.index - right.index;
    });
    return hits;
  }
}
