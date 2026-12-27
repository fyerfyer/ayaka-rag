import { ParserError } from "../../../errors.js";
import { clipText } from "../../../logging.js";
import { MAX_DETAIL_CHARS } from "./constants.js";

export interface UploadInfo {
  id: string;
  uploadUrl: string;
  uploadHeaders: Record<string, string>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "unknown error";
}

export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted", "AbortError");
}

export function abortedParserError(
  context: string,
  signal: AbortSignal,
  cause?: unknown,
): ParserError {
  const reason = signal.reason ?? cause;
  return new ParserError(`${context}: aborted`, {
    code: "aborted",
    retryable: false,
    cause: reason,
  });
}

export function isTimeoutLike(error: unknown): boolean {
  if (error instanceof Error) {
    return error.name === "TimeoutError" || /timed?\s*out|timeout/i.test(error.message);
  }
  return false;
}

export function isAbortLike(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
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

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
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

export function normalizeMimeType(mimeType: string | undefined): string | undefined {
  if (!mimeType) return undefined;
  const normalized = mimeType.split(";")[0]?.trim().toLowerCase();
  return normalized && normalized.length > 0 ? normalized : undefined;
}

export function extensionOf(filename: string): string | undefined {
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
    `MinerU ${method} ${displayPath} returned invalid output (attempt ${attemptNumber}): ${clipText(detail, MAX_DETAIL_CHARS)}`,
    { code: "invalid_output", retryable: false },
  );
}

export function parseUploadInfo(raw: unknown, attemptNumber: number): UploadInfo {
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

export function parseCompleteFileId(
  raw: unknown,
  displayPath: string,
  attemptNumber: number,
): string {
  const fail = (detail: string) => invalidOutput("POST", displayPath, attemptNumber, detail);
  if (!isRecord(raw)) throw fail("expected an object");
  if (!isRecord(raw.file)) throw fail("missing file object");
  const fileId = raw.file.id;
  if (typeof fileId !== "string" || fileId.length === 0) throw fail("missing file.id");
  return fileId;
}

export function parseTaskCreated(
  raw: unknown,
  attemptNumber: number,
): { taskId: string; status: string } {
  const fail = (detail: string) => invalidOutput("POST", "/v1/tasks", attemptNumber, detail);
  if (!isRecord(raw)) throw fail("expected an object");
  const taskId = raw.task_id;
  if (typeof taskId !== "string" || taskId.length === 0) throw fail("missing task_id");
  const status = raw.status;
  if (typeof status !== "string" || status.length === 0) throw fail("missing status");
  return { taskId, status };
}

export function parseTaskPoll(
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

export function describeTaskFailure(raw: Record<string, unknown>): string {
  if (typeof raw.error === "string" && raw.error.length > 0) return raw.error;
  if (isRecord(raw.error) && typeof raw.error.message === "string") return raw.error.message;
  if (typeof raw.message === "string" && raw.message.length > 0) return raw.message;
  return "task did not complete";
}

export function responseStatus(response: Response): number {
  if (typeof response.status === "number") return response.status;
  return response.ok === true ? 200 : 0;
}

export function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}
