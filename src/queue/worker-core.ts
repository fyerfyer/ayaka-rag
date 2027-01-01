import type { IngestReport, JobProgress } from "../contracts/jobs.js";
import {
  AyakaRagError,
  ConfigError,
  EmbeddingError,
  IndexNotReadyError,
  IngestCancelledError,
  IngestLockedError,
  InvalidArgumentError,
  ParserError,
  StorageError,
  VectorStoreError,
} from "../errors.js";
import type { IngestInput } from "../ingestion/inputs.js";
import { clipText, notifyErrorSafely } from "../logging.js";
import { CANCEL_REASON_PREFIX, DEFAULT_CANCEL_REASON, INGEST_JOB_NAME } from "./constants.js";
import { parseIngestJobData } from "./job-data.js";
import { IngestProgressTracker } from "./progress.js";

export interface IngestEngineLike {
  addDocuments(
    inputs: IngestInput[],
    opts: {
      force?: boolean;
      progress?: (event: import("../domain/ingest.js").IngestEvent) => void;
      signal?: AbortSignal;
    },
  ): Promise<IngestReport>;
  cleanupStagedInputs?(inputs: readonly IngestInput[]): void;
  cleanupOrphanedStagedInputs?(referencedReadPaths: ReadonlySet<string>): void;
}

export interface ExecuteIngestJobInput {
  jobId: string;
  jobName: string;
  rawData: unknown;
  engine: IngestEngineLike;
  signal: AbortSignal;
  onProgress: (progress: JobProgress) => void;
  onError: (error: Error) => void;
}

export type ExecuteIngestJobResult =
  | { status: "completed"; report: IngestReport; finalProgress: JobProgress }
  | {
      status: "failed";
      cancelled: boolean;
      retryable: boolean;
      failedReason: string;
      finalProgress: JobProgress;
    };

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

export function formatJobError(error: unknown): string {
  if (error instanceof Error) {
    const code = errorCode(error) ?? "error";
    return clipText(`${error.name}[${code}]: ${error.message}`, 500);
  }
  return clipText(`Error[error]: ${String(error)}`, 500);
}

function classifyJobError(error: unknown): { retryable: boolean } {
  if (error instanceof IngestCancelledError) return { retryable: false };
  if (
    error instanceof ConfigError ||
    error instanceof InvalidArgumentError ||
    error instanceof IndexNotReadyError
  ) {
    return { retryable: false };
  }
  if (error instanceof AyakaRagError && error.code === "closed") {
    return { retryable: false };
  }
  if (error instanceof StorageError) {
    return { retryable: error.code !== "schema_mismatch" };
  }
  if (
    error instanceof EmbeddingError ||
    error instanceof VectorStoreError ||
    error instanceof ParserError
  ) {
    return { retryable: error.retryable };
  }
  if (error instanceof IngestLockedError) return { retryable: true };
  return { retryable: true };
}

function reasonToString(reason: unknown): string {
  if (typeof reason === "string" && reason.trim().length > 0) return clipText(reason.trim(), 200);
  if (reason instanceof Error && reason.message.trim().length > 0) {
    return clipText(reason.message.trim(), 200);
  }
  return DEFAULT_CANCEL_REASON;
}

function cancelReason(signal: AbortSignal, error: unknown): string {
  if (error instanceof IngestCancelledError && error.cause !== undefined) {
    const fromCause = reasonToString(error.cause);
    if (fromCause !== DEFAULT_CANCEL_REASON || signal.reason === undefined) return fromCause;
  }
  if (signal.aborted) return reasonToString(signal.reason);
  if (error instanceof IngestCancelledError) return reasonToString(error.cause);
  return DEFAULT_CANCEL_REASON;
}

export async function executeIngestJob(
  input: ExecuteIngestJobInput,
): Promise<ExecuteIngestJobResult> {
  const tracker = new IngestProgressTracker();
  const emitProgress = (progress: JobProgress): void => {
    try {
      input.onProgress(progress);
    } catch (error) {
      notifyErrorSafely(input.onError, error instanceof Error ? error : new Error(String(error)));
    }
  };
  emitProgress(tracker.current());

  const permanentFailure = (failedReason: string): ExecuteIngestJobResult => {
    const finalProgress = tracker.markFailed();
    emitProgress(finalProgress);
    return { status: "failed", cancelled: false, retryable: false, failedReason, finalProgress };
  };

  if (input.jobName !== INGEST_JOB_NAME) {
    return permanentFailure(
      clipText(`invalid_job_name: expected ${INGEST_JOB_NAME}, received ${input.jobName}`, 500),
    );
  }
  const parsed = parseIngestJobData(input.rawData);
  if (!parsed.success) {
    return permanentFailure(clipText(`invalid_job_data: ${parsed.message}`, 500));
  }

  try {
    const report = await input.engine.addDocuments(parsed.data.entries, {
      force: parsed.data.force,
      signal: input.signal,
      progress: (event) => {
        emitProgress(tracker.onEvent(event));
      },
    });
    const finalProgress = tracker.markCompleted();
    emitProgress(finalProgress);
    return { status: "completed", report, finalProgress };
  } catch (error) {
    if (input.signal.aborted || error instanceof IngestCancelledError) {
      const reason = cancelReason(input.signal, error);
      const failedReason = clipText(`${CANCEL_REASON_PREFIX}${reason}`, 500);
      const finalProgress = tracker.markCancelled();
      emitProgress(finalProgress);
      return {
        status: "failed",
        cancelled: true,
        retryable: false,
        failedReason,
        finalProgress,
      };
    }
    const finalProgress = tracker.markFailed();
    emitProgress(finalProgress);
    const { retryable } = classifyJobError(error);
    return {
      status: "failed",
      cancelled: false,
      retryable,
      failedReason: formatJobError(error),
      finalProgress,
    };
  }
}
