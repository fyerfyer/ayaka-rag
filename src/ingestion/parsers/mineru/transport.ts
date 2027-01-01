import pRetry from "p-retry";
import { isAbortLike, isTimeoutLike, raceWithAbort } from "../../../abort-signal.js";
import type { ResolvedMineruConfig } from "../../../config/index.js";
import { ParserError } from "../../../errors.js";
import { clipText, errorText } from "../../../logging.js";
import { RETRIES } from "./constants.js";
import { abortedParserError, isSuccessStatus, responseStatus } from "./protocol.js";

interface RequestContext {
  method: "GET" | "POST" | "PUT";
  displayPath: string;
  attemptNumber: number;
  signal?: AbortSignal;
  timeoutSignal: AbortSignal;
  combined: AbortSignal;
}

export interface MineruTransportOptions {
  config: ResolvedMineruConfig;
  fetchImpl: typeof fetch;
  minTimeout: number;
  maxTimeout: number;
}

export class MineruTransport {
  private readonly config: ResolvedMineruConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly minTimeout: number;
  private readonly maxTimeout: number;

  constructor(options: MineruTransportOptions) {
    this.config = options.config;
    this.fetchImpl = options.fetchImpl;
    this.minTimeout = options.minTimeout;
    this.maxTimeout = options.maxTimeout;
  }

  async requestJson<T>(
    method: "GET" | "POST",
    url: string,
    displayPath: string,
    signal: AbortSignal | undefined,
    body: unknown,
    validate: (raw: unknown, attemptNumber: number) => T,
  ): Promise<T> {
    return await this.withRetry(signal, async (attemptNumber) => {
      const headers: Record<string, string> | undefined =
        body === undefined ? undefined : { "Content-Type": "application/json" };
      const { response, ctx } = await this.beginAttempt(
        method,
        url,
        displayPath,
        signal,
        {
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
        },
        attemptNumber,
      );
      const status = responseStatus(response);
      if (!isSuccessStatus(status)) {
        const bodyText = await this.readErrorBody(response, ctx);
        throw new ParserError(
          `MinerU ${method} ${displayPath} failed with status ${status} (attempt ${attemptNumber}): ${clipText(bodyText)}`,
          { code: "http_error", retryable: status === 429 || status >= 500, status },
        );
      }
      const text = await this.readText(response, ctx);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        throw new ParserError(
          `MinerU ${method} ${displayPath} returned invalid JSON (attempt ${attemptNumber}): ${clipText(text)}`,
          { code: "invalid_output", retryable: false, cause: error },
        );
      }
      return validate(parsed, attemptNumber);
    });
  }

  async requestBytes(
    url: string,
    displayPath: string,
    signal: AbortSignal | undefined,
  ): Promise<Uint8Array> {
    return await this.withRetry(signal, async (attemptNumber) => {
      const { response, ctx } = await this.beginAttempt(
        "GET",
        url,
        displayPath,
        signal,
        {},
        attemptNumber,
      );
      const status = responseStatus(response);
      if (!isSuccessStatus(status)) {
        const bodyText = await this.readErrorBody(response, ctx);
        throw new ParserError(
          `MinerU GET ${displayPath} failed with status ${status} (attempt ${attemptNumber}): ${clipText(bodyText)}`,
          { code: "http_error", retryable: status === 429 || status >= 500, status },
        );
      }
      return await this.readBytes(response, ctx);
    });
  }

  async requestNoContent(
    method: "PUT",
    url: string,
    displayPath: string,
    signal: AbortSignal | undefined,
    headers: Record<string, string>,
    body: Uint8Array,
  ): Promise<void> {
    await this.withRetry(signal, async (attemptNumber) => {
      const { response, ctx } = await this.beginAttempt(
        method,
        url,
        displayPath,
        signal,
        { headers, body },
        attemptNumber,
      );
      const status = responseStatus(response);
      if (!isSuccessStatus(status)) {
        const bodyText = await this.readErrorBody(response, ctx);
        throw new ParserError(
          `MinerU ${method} ${displayPath} failed with status ${status} (attempt ${attemptNumber}): ${clipText(bodyText)}`,
          { code: "http_error", retryable: status === 429 || status >= 500, status },
        );
      }
    });
  }

  private async beginAttempt(
    method: "GET" | "POST" | "PUT",
    url: string,
    displayPath: string,
    signal: AbortSignal | undefined,
    init: { headers?: Record<string, string>; body?: string | Uint8Array },
    attemptNumber: number,
  ): Promise<{ response: Response; ctx: RequestContext }> {
    const timeoutSignal = AbortSignal.timeout(this.config.requestTimeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const ctx: RequestContext = {
      method,
      displayPath,
      attemptNumber,
      signal,
      timeoutSignal,
      combined,
    };
    try {
      const response = await raceWithAbort(
        this.fetchImpl(url, {
          method,
          headers: init.headers,
          body: init.body,
          signal: combined,
        }),
        combined,
      );
      return { response, ctx };
    } catch (error) {
      throw this.transportError(ctx, error);
    }
  }

  private async readText(response: Response, ctx: RequestContext): Promise<string> {
    try {
      if (typeof response.text === "function") {
        return await raceWithAbort(response.text(), ctx.combined);
      }
      const json = (response as unknown as { json?: () => Promise<unknown> }).json;
      if (typeof json !== "function") throw new TypeError("response body is not readable");
      const parsed = await raceWithAbort(json.call(response), ctx.combined);
      return JSON.stringify(parsed);
    } catch (error) {
      throw this.transportError(ctx, error);
    }
  }

  private async readBytes(response: Response, ctx: RequestContext): Promise<Uint8Array> {
    try {
      if (typeof response.arrayBuffer === "function") {
        const buffer = await raceWithAbort(response.arrayBuffer(), ctx.combined);
        return new Uint8Array(buffer);
      }
      const text = await raceWithAbort(response.text(), ctx.combined);
      return new TextEncoder().encode(text);
    } catch (error) {
      throw this.transportError(ctx, error);
    }
  }

  private async readErrorBody(response: Response, ctx: RequestContext): Promise<string> {
    try {
      if (typeof response.text === "function") {
        return await raceWithAbort(response.text(), ctx.combined);
      }
      return await this.readText(response, ctx);
    } catch (error) {
      if (ctx.signal?.aborted || ctx.timeoutSignal.aborted) {
        throw this.transportError(ctx, error);
      }
      // The HTTP status is authoritative when the error body itself cannot be read.
      return "";
    }
  }

  private async withRetry<T>(
    signal: AbortSignal | undefined,
    run: (attemptNumber: number) => Promise<T>,
  ): Promise<T> {
    try {
      return await pRetry(
        async (attemptNumber) => {
          if (signal?.aborted) throw abortedParserError("MinerU request aborted", signal);
          return await run(attemptNumber);
        },
        {
          retries: RETRIES,
          factor: 2,
          minTimeout: this.minTimeout,
          maxTimeout: this.maxTimeout,
          signal,
          shouldRetry: ({ error }) => error instanceof ParserError && error.retryable,
        },
      );
    } catch (error) {
      if (signal?.aborted) {
        if (error instanceof ParserError && error.code === "aborted") throw error;
        throw new ParserError(`MinerU request aborted: ${clipText(errorText(error))}`, {
          code: "aborted",
          retryable: false,
          cause: error,
        });
      }
      if (error instanceof ParserError) throw error;
      throw new ParserError(`MinerU request failed: ${clipText(errorText(error))}`, {
        code: "parse_failed",
        retryable: false,
        cause: error,
      });
    }
  }

  private transportError(ctx: RequestContext, error: unknown): ParserError {
    const base = `MinerU ${ctx.method} ${ctx.displayPath}`;
    if (ctx.signal?.aborted) {
      return new ParserError(`${base} aborted (attempt ${ctx.attemptNumber})`, {
        code: "aborted",
        retryable: false,
        cause: error,
      });
    }
    const detail = clipText(errorText(error));
    if (ctx.timeoutSignal.aborted || isTimeoutLike(error)) {
      return new ParserError(
        `${base} timed out after ${this.config.requestTimeoutMs}ms (attempt ${ctx.attemptNumber}): ${detail}`,
        { code: "timeout", retryable: true, cause: error },
      );
    }
    if (isAbortLike(error)) {
      return new ParserError(`${base} aborted (attempt ${ctx.attemptNumber}): ${detail}`, {
        code: "aborted",
        retryable: false,
        cause: error,
      });
    }
    return new ParserError(
      `${base} failed with network error (attempt ${ctx.attemptNumber}): ${detail}`,
      { code: "parse_failed", retryable: true, cause: error },
    );
  }
}
