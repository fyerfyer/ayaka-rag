export type IngestStage =
  | "discover"
  | "parse"
  | "normalize"
  | "chunk"
  | "embed"
  | "upsert"
  | "commit";

export interface IngestErrorInfo {
  stage: IngestStage;
  code: string;
  message: string;
  retryable: boolean;
}

export interface IngestItemReport {
  path: string;
  status: "ingested" | "skipped" | "failed";
  documentId?: string;
  filename?: string;
  sourceHash?: string;
  pageCount?: number;
  blockCount?: number;
  chunkCount?: number;
  parserVersion?: string | null;
  cacheHit?: boolean;
  reason?: "already_ingested" | "no_chunks";
  error?: IngestErrorInfo;
}

export interface IngestReport {
  total: number;
  ingested: number;
  skipped: number;
  failed: number;
  items: IngestItemReport[];
  indexVersion: string | null;
}

type JobProgressStage = "queued" | IngestStage | "completed" | "failed" | "cancelled";

export interface JobProgress {
  stage: JobProgressStage;
  completed: number;
  total: number;
  percent: number;
  currentPath?: string;
  stageCompleted?: number;
  stageTotal?: number;
}

export type JobState = "waiting" | "delayed" | "active" | "completed" | "failed" | "unknown";

export interface JobSnapshot {
  id: string;
  state: JobState;
  attemptsMade: number;
  maxAttempts: number;
  progress: JobProgress | null;
  result: IngestReport | null;
  failedReason: string | null;
  cancelled: boolean;
}

export type JobCancelOutcome = "removed" | "requested" | "already_finished";
export type JobRetryOutcome = "requeued" | "not_failed";

export interface SubmitDocumentsOptions {
  force?: boolean;
}

export interface WaitForJobOptions {
  timeoutMs?: number;
  onProgress?: (progress: JobProgress) => void;
}
