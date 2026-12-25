import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import pRetry from "p-retry";
import type { ResolvedMineruConfig } from "../../config.js";
import { InvalidArgumentError, ParserError } from "../../errors.js";
import { NORMALIZER_VERSION, sha256Hex, stableHash } from "../../models.js";
import { type NormalizedDocument, normalizeParsed } from "../normalizer.js";
import type { ParseContext, ParseResult, Parser, ParserSource, SourceRef } from "./types.js";

export interface MinerUAdapterOptions {
  fetchImpl?: typeof fetch;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  genericTitlePrefixes?: readonly string[];
  retry?: { minTimeout?: number; maxTimeout?: number };
}

const RETRIES = 4;
const DEFAULT_MIN_TIMEOUT_MS = 1_000;
const DEFAULT_MAX_TIMEOUT_MS = 8_000;
const MAX_DETAIL_CHARS = 500;

const SUPPORTED_EXTENSIONS = new Set([
  "pdf",
  "doc",
  "docx",
  "ppt",
  "pptx",
  "xls",
  "xlsx",
  "rtf",
  "odt",
  "ods",
  "odp",
  "epub",
  "ofd",
  "html",
  "htm",
  "mhtml",
  "csv",
  "tsv",
  "png",
  "jpg",
  "jpeg",
  "webp",
  "bmp",
]);

const SUPPORTED_MIME_TYPES = new Set([
  "application/pdf",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-powerpoint",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/rtf",
  "text/rtf",
  "application/vnd.oasis.opendocument.text",
  "application/vnd.oasis.opendocument.spreadsheet",
  "application/vnd.oasis.opendocument.presentation",
  "application/epub+zip",
  "application/ofd",
  "text/html",
  "multipart/related",
  "message/rfc822",
  "application/x-mimearchive",
  "text/csv",
  "application/csv",
  "text/tab-separated-values",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/bmp",
  "image/x-ms-bmp",
]);

const REQUIRED_OUTPUTS = ["structured_content", "middle_json"] as const;
const TERMINAL_STATUSES = new Set(["completed", "partial", "failed", "canceled", "cancelled"]);

interface UploadInfo {
  id: string;
  uploadUrl: string;
  uploadHeaders: Record<string, string>;
}

interface OutputData {
  bytes: Uint8Array;
  text: string;
}

interface ParsedOutputs {
  primary: Record<string, unknown>;
  auxiliary: Record<string, unknown> | null;
}

type ParseOutputsResult = ({ ok: true } & ParsedOutputs) | { ok: false; detail: string };

interface CacheMetadata {
  taskId: string;
  rawStatus: string;
  parserVersion: string;
}

interface CacheFileEntry {
  name: string;
  sha256: string;
  bytes: number;
}

interface CachedPayload {
  outputs: Map<string, OutputData>;
  metadata: CacheMetadata;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncate(value: string, max = MAX_DETAIL_CHARS): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max - 3)}...`;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "unknown error";
}

function decodeUtf8(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("utf8");
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

function abortedParserError(context: string, signal: AbortSignal, cause?: unknown): ParserError {
  const reason = signal.reason ?? cause;
  return new ParserError(`${context}: aborted`, {
    code: "aborted",
    retryable: false,
    cause: reason,
  });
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

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(abortReason(signal));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    function onAbort() {
      if (timer !== undefined) clearTimeout(timer);
      reject(abortReason(signal as AbortSignal));
    }
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function normalizeMimeType(mimeType: string | undefined): string | undefined {
  if (!mimeType) return undefined;
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase();
  return normalized && normalized.length > 0 ? normalized : undefined;
}

function extensionOf(filename: string): string | undefined {
  const base = filename.replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return undefined;
  return base.slice(dot + 1).toLowerCase();
}

function invalidOutput(
  method: string,
  displayPath: string,
  attemptNumber: number,
  detail: string,
): ParserError {
  return new ParserError(
    `MinerU ${method} ${displayPath} returned invalid output (attempt ${attemptNumber}): ${truncate(detail)}`,
    { code: "invalid_output", retryable: false },
  );
}

function parseUploadInfo(raw: unknown, attemptNumber: number): UploadInfo {
  const fail = (detail: string) => invalidOutput("POST", "/v1/uploads", attemptNumber, detail);
  if (!isRecord(raw)) throw fail("expected an object");
  const id = raw.id;
  if (typeof id !== "string" || id.length === 0) throw fail("missing id");
  const uploadUrl = raw.upload_url;
  if (typeof uploadUrl !== "string" || uploadUrl.length === 0) throw fail("missing upload_url");
  const uploadHeaders: Record<string, string> = {};
  if (raw.upload_headers !== undefined && raw.upload_headers !== null) {
    if (!isRecord(raw.upload_headers)) throw fail("upload_headers must be an object");
    for (const [key, value] of Object.entries(raw.upload_headers)) {
      if (typeof value !== "string") throw fail(`upload_headers.${key} must be a string`);
      uploadHeaders[key] = value;
    }
  }
  return { id, uploadUrl, uploadHeaders };
}

function parseCompleteFileId(raw: unknown, displayPath: string, attemptNumber: number): string {
  const fail = (detail: string) => invalidOutput("POST", displayPath, attemptNumber, detail);
  if (!isRecord(raw)) throw fail("expected an object");
  if (!isRecord(raw.file)) throw fail("missing file object");
  const fileId = raw.file.id;
  if (typeof fileId !== "string" || fileId.length === 0) throw fail("missing file.id");
  return fileId;
}

function parseTaskCreated(raw: unknown, attemptNumber: number): { taskId: string; status: string } {
  const fail = (detail: string) => invalidOutput("POST", "/v1/tasks", attemptNumber, detail);
  if (!isRecord(raw)) throw fail("expected an object");
  const taskId = raw.task_id;
  if (typeof taskId !== "string" || taskId.length === 0) throw fail("missing task_id");
  const status = raw.status;
  if (typeof status !== "string" || status.length === 0) throw fail("missing status");
  return { taskId, status };
}

function parseTaskPoll(
  raw: unknown,
  displayPath: string,
  attemptNumber: number,
): { status: string; raw: Record<string, unknown> } {
  const fail = (detail: string) => invalidOutput("GET", displayPath, attemptNumber, detail);
  if (!isRecord(raw)) throw fail("expected an object");
  const status = raw.status;
  if (typeof status !== "string" || status.length === 0) throw fail("missing status");
  return { status, raw };
}

function describeTaskFailure(raw: Record<string, unknown>): string {
  if (typeof raw.error === "string" && raw.error.length > 0) return raw.error;
  if (isRecord(raw.error) && typeof raw.error.message === "string") return raw.error.message;
  if (typeof raw.message === "string" && raw.message.length > 0) return raw.message;
  return "task did not complete";
}

function looksLikeJsonBytes(bytes: Uint8Array): boolean {
  for (const byte of bytes) {
    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) continue;
    return byte === 0x7b || byte === 0x5b;
  }
  return false;
}

function decodeOutputBytes(
  rawBytes: Uint8Array,
  outputName: string,
  displayPath: string,
): Uint8Array {
  const isGzip = rawBytes.length >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b;
  if (isGzip && !looksLikeJsonBytes(rawBytes)) {
    try {
      return new Uint8Array(gunzipSync(Buffer.from(rawBytes)));
    } catch (error) {
      throw new ParserError(
        `MinerU GET ${displayPath} returned invalid gzip content for ${outputName}: ${truncate(errorText(error))}`,
        { code: "invalid_output", retryable: false, cause: error },
      );
    }
  }
  return rawBytes;
}

function readOutputPayload(
  output: OutputData | undefined,
  name: string,
): { payload: Record<string, unknown> | null; reason: string } {
  if (!output) return { payload: null, reason: `${name} missing` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(output.text);
  } catch (error) {
    return { payload: null, reason: `${name} is not valid JSON (${truncate(errorText(error))})` };
  }
  if (!isRecord(parsed)) return { payload: null, reason: `${name} is not an object` };
  if (!Array.isArray(parsed.pages) || parsed.pages.length === 0) {
    return { payload: null, reason: `${name} has no pages` };
  }
  return { payload: parsed, reason: "" };
}

function parseOutputs(outputs: Map<string, OutputData>): ParseOutputsResult {
  const structured = readOutputPayload(outputs.get("structured_content"), "structured_content");
  const middle = readOutputPayload(outputs.get("middle_json"), "middle_json");
  if (structured.payload) {
    return { ok: true, primary: structured.payload, auxiliary: middle.payload ?? null };
  }
  if (middle.payload) {
    return { ok: true, primary: middle.payload, auxiliary: null };
  }
  return {
    ok: false,
    detail: `no valid MinerU payload (${structured.reason}; ${middle.reason})`,
  };
}

function cacheFileName(outputName: string): string {
  const cleaned = outputName.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "");
  const base = cleaned.length > 0 ? cleaned : "output";
  return base.endsWith(".json") ? base : `${base}.json`;
}

export class MinerUAdapter implements Parser {
  readonly name = "mineru";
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
      const cached = this.readCache(cacheRoot, source, fingerprint);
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
        throw new ParserError(`MinerU output is invalid: ${truncate(parsed.detail)}`, {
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
        this.writeCache(cacheRoot, source, fingerprint, selected.outputs, selected.metadata);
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
        throw new ParserError(`MinerU output could not be normalized: ${truncate(error.message)}`, {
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
      throw new ParserError(`MinerU upload_url is invalid: ${truncate(upload.uploadUrl)}`, {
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
        `MinerU task ${taskInfo.taskId} ${rawStatus} (GET ${pollPath}): ${truncate(describeTaskFailure(terminal.raw))}`,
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
          throw new ParserError(`MinerU task polling aborted: ${truncate(errorText(error))}`, {
            code: "aborted",
            retryable: false,
            cause: error,
          });
        }
        throw new ParserError(`MinerU task polling sleep failed: ${truncate(errorText(error))}`, {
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
          `MinerU ${method} ${displayPath} failed with status ${status} (attempt ${attemptNumber}): ${truncate(bodyText)}`,
          { code: "http_error", retryable: status === 429 || status >= 500, status },
        );
      }
      const text = await this.readText(response, ctx);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        throw new ParserError(
          `MinerU ${method} ${displayPath} returned invalid JSON (attempt ${attemptNumber}): ${truncate(text)}`,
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
          `MinerU GET ${displayPath} failed with status ${status} (attempt ${attemptNumber}): ${truncate(bodyText)}`,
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
          `MinerU ${method} ${displayPath} failed with status ${status} (attempt ${attemptNumber}): ${truncate(bodyText)}`,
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
        throw new ParserError(`MinerU request aborted: ${truncate(errorText(error))}`, {
          code: "aborted",
          retryable: false,
          cause: error,
        });
      }
      if (error instanceof ParserError) throw error;
      throw new ParserError(`MinerU request failed: ${truncate(errorText(error))}`, {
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
    const detail = truncate(errorText(error));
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

  private readCache(root: string, source: ParserSource, fingerprint: string): CachedPayload | null {
    try {
      const manifestPath = path.join(root, "manifest.json");
      if (!existsSync(manifestPath)) return null;
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as unknown;
      if (!isRecord(manifest) || !isRecord(manifest.files) || !isRecord(manifest.metadata)) {
        return null;
      }
      const meta = manifest.metadata;
      if (
        typeof meta.taskId !== "string" ||
        typeof meta.rawStatus !== "string" ||
        typeof meta.parserVersion !== "string"
      ) {
        return null;
      }
      if (meta.sourceHash !== undefined && meta.sourceHash !== source.sourceHash) return null;
      if (meta.parserFingerprint !== undefined && meta.parserFingerprint !== fingerprint) {
        return null;
      }

      const outputs = new Map<string, OutputData>();
      for (const [outputName, entry] of Object.entries(manifest.files)) {
        if (!isRecord(entry)) return null;
        const name = entry.name;
        const sha = entry.sha256;
        const bytes = entry.bytes;
        if (
          typeof name !== "string" ||
          name.length === 0 ||
          path.basename(name) !== name ||
          name === "." ||
          name === ".."
        ) {
          return null;
        }
        if (typeof sha !== "string" || !/^[0-9a-f]{64}$/i.test(sha)) return null;
        if (typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 0) return null;
        const data = readFileSync(path.join(root, name));
        if (data.byteLength !== bytes) return null;
        if (sha256Hex(data) !== sha.toLowerCase()) return null;
        outputs.set(outputName, { bytes: new Uint8Array(data), text: data.toString("utf8") });
      }
      if (outputs.size === 0) return null;
      return {
        outputs,
        metadata: {
          taskId: meta.taskId,
          rawStatus: meta.rawStatus,
          parserVersion: meta.parserVersion,
        },
      };
    } catch (error) {
      // Corrupted or unreadable cache entries are treated as misses and overwritten.
      void error;
      return null;
    }
  }

  private writeCache(
    root: string,
    source: ParserSource,
    fingerprint: string,
    outputs: Map<string, OutputData>,
    metadata: CacheMetadata,
  ): void {
    const parent = path.dirname(root);
    const tempDir = path.join(parent, `.${path.basename(root)}.${process.pid}.${randomUUID()}.tmp`);
    try {
      mkdirSync(tempDir, { recursive: true });
      const files: Record<string, CacheFileEntry> = {};
      for (const [outputName, output] of outputs) {
        const name = cacheFileName(outputName);
        const bytes = Buffer.from(output.bytes);
        writeFileSync(path.join(tempDir, name), bytes);
        files[outputName] = {
          name,
          sha256: sha256Hex(output.bytes),
          bytes: bytes.byteLength,
        };
      }
      const manifest = {
        files,
        metadata: {
          taskId: metadata.taskId,
          rawStatus: metadata.rawStatus,
          parserVersion: metadata.parserVersion,
          sourceHash: source.sourceHash,
          parserFingerprint: fingerprint,
        },
      };
      writeFileSync(path.join(tempDir, "manifest.json"), JSON.stringify(manifest, null, 2));
      if (existsSync(root)) rmSync(root, { recursive: true, force: true });
      renameSync(tempDir, root);
    } catch (error) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // Preserve the original cache write failure.
      }
      throw new ParserError(
        `Failed to write MinerU cache at ${root}: ${truncate(errorText(error))}`,
        {
          code: "parse_failed",
          retryable: false,
          cause: error,
        },
      );
    }
  }
}

function responseStatus(response: Response): number {
  if (typeof response.status === "number") return response.status;
  return response.ok === true ? 200 : 0;
}

function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}
