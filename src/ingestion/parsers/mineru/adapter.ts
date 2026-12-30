import path from "node:path";
import pRetry from "p-retry";
import type { ResolvedMineruConfig } from "../../../config/index.js";
import { InvalidArgumentError, ParserError } from "../../../errors.js";
import { clipText } from "../../../logging.js";
import {
  extensionOf,
  normalizeMimeType,
  SUPPORTED_EXTENSIONS,
  SUPPORTED_MIME_TYPES,
} from "../../../media-types.js";
import { NORMALIZER_VERSION, stableHash } from "../../../models.js";
import { type NormalizedDocument, normalizeParsed } from "../../normalizer/index.js";
import type { ParseContext, ParseResult, Parser, ParserSource, SourceRef } from "../types.js";
import { type CacheMetadata, readCache, writeCache } from "./cache.js";
import {
  DEFAULT_MAX_TIMEOUT_MS,
  DEFAULT_MIN_TIMEOUT_MS,
  REQUIRED_OUTPUTS,
  RETRIES,
  TERMINAL_STATUSES,
} from "./constants.js";
import {
  decodeOutputBytes,
  decodeUtf8,
  type OutputData,
  type ParsedOutputs,
  parseOutputs,
} from "./outputs.js";
import {
  abortableSleep,
  abortedParserError,
  describeTaskFailure,
  errorText,
  isAbortLike,
  isRecord,
  isSuccessStatus,
  isTimeoutLike,
  parseCompleteFileId,
  parseTaskCreated,
  parseTaskPoll,
  parseUploadInfo,
  raceWithAbort,
  responseStatus,
  type UploadInfo,
} from "./protocol.js";

export interface MinerUAdapterOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  genericTitlePrefixes?: readonly string[];
  retry?: { minTimeout?: number; maxTimeout?: number };
}

interface RemoteResult {
  outputs: Map<string, OutputData>;
  taskId: string;
  rawStatus: string;
  parserVersion: string;
}

interface SelectedPayload {
  outputs: Map<string, OutputData>;
  metadata: CacheMetadata;
  parsed: ParsedOutputs;
  cacheHit: boolean;
}

interface RequestContext {
  method: "GET" | "POST" | "PUT";
  displayPath: string;
  attemptNumber: number;
  signal?: AbortSignal;
  timeoutSignal: AbortSignal;
  combined: AbortSignal;
}

export class MinerUAdapter implements Parser {
  readonly name = "mineru";
  readonly normalizerVersion = NORMALIZER_VERSION;
  private readonly config: ResolvedMineruConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly genericTitlePrefixes: readonly string[];
  private readonly minTimeout: number;
  private readonly maxTimeout: number;

  constructor(config: ResolvedMineruConfig, options: MinerUAdapterOptions = {}) {
    this.config = config;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleep ?? abortableSleep;
    this.genericTitlePrefixes = options.genericTitlePrefixes ?? [];
    this.minTimeout = options.retry?.minTimeout ?? DEFAULT_MIN_TIMEOUT_MS;
    this.maxTimeout = options.retry?.maxTimeout ?? DEFAULT_MAX_TIMEOUT_MS;
  }

  supports(source: SourceRef): boolean {
    const extension = extensionOf(source.filename) ?? extensionOf(source.path);
    if (extension !== undefined && SUPPORTED_EXTENSIONS.has(extension)) return true;
    const mimeType = normalizeMimeType(source.mimeType);
    return mimeType !== undefined && SUPPORTED_MIME_TYPES.has(mimeType);
  }

  async fingerprint(source: ParserSource): Promise<string> {
    void source;
    const outputFormats = [...this.config.outputFormats].sort().join(",");
    return stableHash(
      "mineru",
      this.config.tier,
      this.config.ocrMode,
      this.config.pageRange,
      outputFormats,
      this.config.version,
    );
  }

  async parse(source: ParserSource, ctx: ParseContext = {}): Promise<ParseResult> {
    const signal = ctx.signal;
    if (signal?.aborted) throw abortedParserError("MinerU parse aborted", signal);
    const fingerprint = await this.fingerprint(source);
    const cacheRoot = ctx.cacheDir
      ? path.join(ctx.cacheDir, source.sourceHash.slice(0, 2), source.sourceHash, fingerprint)
      : null;

    let selected: SelectedPayload | null = null;
    if (cacheRoot) {
      const cached = readCache(cacheRoot, source, fingerprint);
      if (cached) {
        const parsed = parseOutputs(cached.outputs);
        if (parsed.ok) {
          selected = {
            outputs: cached.outputs,
            metadata: cached.metadata,
            parsed: { primary: parsed.primary, auxiliary: parsed.auxiliary },
            cacheHit: true,
          };
        }
      }
    }

    if (!selected) {
      if (signal?.aborted) throw abortedParserError("MinerU parse aborted", signal);
      const remote = await this.runRemote(source, ctx);
      const parsed = parseOutputs(remote.outputs);
      if (!parsed.ok) {
        throw new ParserError(`MinerU output is invalid: ${clipText(parsed.detail)}`, {
          code: "invalid_output",
          retryable: false,
        });
      }
      selected = {
        outputs: remote.outputs,
        metadata: {
          taskId: remote.taskId,
          rawStatus: remote.rawStatus,
          parserVersion: remote.parserVersion,
        },
        parsed: { primary: parsed.primary, auxiliary: parsed.auxiliary },
        cacheHit: false,
      };
      if (cacheRoot) {
        writeCache(cacheRoot, source, fingerprint, selected.outputs, selected.metadata);
      }
    }

    let normalized: NormalizedDocument;
    try {
      normalized = normalizeParsed({
        payload: selected.parsed.primary,
        auxiliaryPayload: selected.parsed.auxiliary,
        documentId: source.documentId,
        sourcePath: source.path,
        sourceHash: source.sourceHash,
        filename: source.filename,
        parserVersion: selected.metadata.parserVersion,
        genericTitlePrefixes: this.genericTitlePrefixes,
      });
    } catch (error) {
      if (error instanceof InvalidArgumentError) {
        throw new ParserError(`MinerU output could not be normalized: ${clipText(error.message)}`, {
          code: "invalid_output",
          retryable: false,
          cause: error,
        });
      }
      throw error;
    }

    return {
      title: normalized.title,
      pages: normalized.pages,
      blocks: normalized.blocks,
      tables: normalized.tables,
      cells: normalized.cells,
      imageAssets: normalized.imageAssets,
      parserVersion: selected.metadata.parserVersion,
      parserFingerprint: fingerprint,
      normalizerVersion: NORMALIZER_VERSION,
      cacheHit: selected.cacheHit,
      metadata: {
        taskId: selected.metadata.taskId,
        rawStatus: selected.metadata.rawStatus,
      },
    };
  }

  async close(): Promise<void> {
    return Promise.resolve();
  }

  private async runRemote(source: ParserSource, ctx: ParseContext): Promise<RemoteResult> {
    const signal = ctx.signal;
    const baseUrl = this.config.baseUrl.replace(/\/+$/, "");

    const upload = await this.requestJson<UploadInfo>(
      "POST",
      `${baseUrl}/v1/uploads`,
      "/v1/uploads",
      signal,
      {
        filename: source.filename,
        bytes: source.bytes.length,
        mime_type: source.mimeType ?? "application/octet-stream",
      },
      (raw, attempt) => parseUploadInfo(raw, attempt),
    );

    let uploadTarget: URL;
    try {
      uploadTarget = new URL(upload.uploadUrl, `${baseUrl}/`);
    } catch (error) {
      throw new ParserError(`MinerU upload_url is invalid: ${clipText(upload.uploadUrl)}`, {
        code: "invalid_output",
        retryable: false,
        cause: error,
      });
    }
    await this.requestNoContent(
      "PUT",
      uploadTarget.toString(),
      uploadTarget.pathname,
      signal,
      upload.uploadHeaders,
      source.bytes,
    );

    const completePath = `/v1/uploads/${encodeURIComponent(upload.id)}/complete`;
    const fileId = await this.requestJson<string>(
      "POST",
      `${baseUrl}${completePath}`,
      completePath,
      signal,
      {},
      (raw, attempt) => parseCompleteFileId(raw, completePath, attempt),
    );

    const taskInfo = await this.requestJson<{ taskId: string; status: string }>(
      "POST",
      `${baseUrl}/v1/tasks`,
      "/v1/tasks",
      signal,
      {
        files: [
          {
            source: { type: "file_id", file_id: fileId },
            ...(this.config.pageRange.length > 0 ? { page_range: this.config.pageRange } : {}),
          },
        ],
        tier: this.config.tier,
        ocr_mode: this.config.ocrMode,
        output_formats: [...this.config.outputFormats],
      },
      (raw, attempt) => parseTaskCreated(raw, attempt),
    );

    const terminal = await this.pollTask(taskInfo.taskId, signal, baseUrl);
    const pollPath = `/v1/tasks/${encodeURIComponent(taskInfo.taskId)}`;
    const rawStatus = terminal.status;
    if (rawStatus === "failed" || rawStatus === "canceled" || rawStatus === "cancelled") {
      throw new ParserError(
        `MinerU task ${taskInfo.taskId} ${rawStatus} (GET ${pollPath}): ${clipText(describeTaskFailure(terminal.raw))}`,
        { code: "task_failed", retryable: false },
      );
    }

    const files = terminal.raw.files;
    if (!Array.isArray(files) || files.length === 0) {
      throw new ParserError(`MinerU GET ${pollPath} returned invalid output: missing files array`, {
        code: "invalid_output",
        retryable: false,
      });
    }
    const firstFile = files[0];
    if (!isRecord(firstFile)) {
      throw new ParserError(
        `MinerU GET ${pollPath} returned invalid output: files[0] must be an object`,
        { code: "invalid_output", retryable: false },
      );
    }

    const parseInfo = isRecord(firstFile.parse) ? firstFile.parse : {};
    const rawParserVersion = parseInfo.parser_version;
    const parserVersion =
      typeof rawParserVersion === "string" && rawParserVersion.length > 0
        ? rawParserVersion
        : this.config.version;

    const outputFiles = isRecord(firstFile.output_files) ? firstFile.output_files : {};
    const inlineContent = isRecord(firstFile.content) ? firstFile.content : {};
    const outputs = new Map<string, OutputData>();
    for (const outputName of REQUIRED_OUTPUTS) {
      const outputEntry = outputFiles[outputName];
      const contentFileId =
        isRecord(outputEntry) &&
        typeof outputEntry.file_id === "string" &&
        outputEntry.file_id.length > 0
          ? outputEntry.file_id
          : null;
      if (contentFileId !== null) {
        const contentPath = `/v1/files/${encodeURIComponent(contentFileId)}/content`;
        const rawBytes = await this.requestBytes(`${baseUrl}${contentPath}`, contentPath, signal);
        const decoded = decodeOutputBytes(rawBytes, outputName, contentPath);
        outputs.set(outputName, { bytes: decoded, text: decodeUtf8(decoded) });
        continue;
      }
      const inlineValue = inlineContent[outputName];
      if (typeof inlineValue === "string") {
        const bytes = new Uint8Array(Buffer.from(inlineValue, "utf8"));
        outputs.set(outputName, { bytes, text: inlineValue });
      } else if (inlineValue !== undefined) {
        throw new ParserError(
          `MinerU GET ${pollPath} returned invalid output: content.${outputName} must be a string`,
          { code: "invalid_output", retryable: false },
        );
      }
    }

    return {
      outputs,
      taskId: taskInfo.taskId,
      rawStatus,
      parserVersion,
    };
  }

  private async pollTask(
    taskId: string,
    signal: AbortSignal | undefined,
    baseUrl: string,
  ): Promise<{ status: string; raw: Record<string, unknown> }> {
    const taskPath = `/v1/tasks/${encodeURIComponent(taskId)}`;
    const startedAt = Date.now();
    let virtualElapsed = 0;
    let lastStatus = "unknown";
    let firstPoll = true;

    while (true) {
      if (signal?.aborted) throw abortedParserError("MinerU task polling aborted", signal);
      if (!firstPoll) {
        const elapsed = Math.max(Date.now() - startedAt, virtualElapsed);
        if (elapsed >= this.config.timeoutMs) {
          throw new ParserError(
            `MinerU task ${taskId} polling timed out after ${this.config.timeoutMs}ms (last status: ${lastStatus})`,
            { code: "timeout", retryable: true },
          );
        }
      }
      firstPoll = false;

      const poll = await this.requestJson<{ status: string; raw: Record<string, unknown> }>(
        "GET",
        `${baseUrl}${taskPath}`,
        taskPath,
        signal,
        undefined,
        (raw, attempt) => parseTaskPoll(raw, taskPath, attempt),
      );
      lastStatus = poll.status;
      if (TERMINAL_STATUSES.has(poll.status)) {
        return { status: poll.status, raw: poll.raw };
      }

      const elapsed = Math.max(Date.now() - startedAt, virtualElapsed);
      if (elapsed >= this.config.timeoutMs) {
        throw new ParserError(
          `MinerU task ${taskId} polling timed out after ${this.config.timeoutMs}ms (last status: ${lastStatus})`,
          { code: "timeout", retryable: true },
        );
      }
      const remaining = this.config.timeoutMs - elapsed;
      const waitMs = Math.max(0, Math.min(this.config.pollIntervalMs, remaining));
      try {
        const sleepPromise = this.sleep(waitMs, signal);
        if (signal) {
          await raceWithAbort(sleepPromise, signal);
        } else {
          await sleepPromise;
        }
      } catch (error) {
        if (signal?.aborted) {
          throw abortedParserError("MinerU task polling aborted", signal, error);
        }
        if (isAbortLike(error)) {
          throw new ParserError(`MinerU task polling aborted: ${clipText(errorText(error))}`, {
            code: "aborted",
            retryable: false,
            cause: error,
          });
        }
        throw new ParserError(`MinerU task polling sleep failed: ${clipText(errorText(error))}`, {
          code: "parse_failed",
          retryable: false,
          cause: error,
        });
      }
      if (waitMs > 0) virtualElapsed += waitMs;
    }
  }

  private async requestJson<T>(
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

  private async requestBytes(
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

  private async requestNoContent(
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
