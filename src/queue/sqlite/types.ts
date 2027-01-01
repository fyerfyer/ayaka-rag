import type { EventEmitter } from "node:events";
import type { ResolvedQueueConfig } from "../../config/index.js";
import type { LogSink } from "../../logging.js";
import type { Db } from "../../storage/sqlite.js";
import type { IngestEngineLike } from "../worker-core.js";

export type SqliteJobState = "waiting" | "delayed" | "active" | "completed" | "failed";

export interface SqliteJobRow {
  seq: number;
  id: string;
  name: string;
  dataJson: string;
  state: SqliteJobState;
  attempts: number;
  maxAttempts: number;
  backoffDelayMs: number;
  runAt: number;
  progressJson: string | null;
  resultJson: string | null;
  failedReason: string | null;
  cancelled: boolean;
  cancelReason: string | null;
  stalledCount: number;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface RetentionConfig {
  keepCompleted: number;
  keepFailed: number;
}

export interface RawJobRow {
  seq: number;
  id: string;
  name: string;
  data_json: string;
  state: string;
  attempts: number;
  max_attempts: number;
  backoff_delay_ms: number;
  run_at: number;
  progress_json: string | null;
  result_json: string | null;
  failed_reason: string | null;
  cancelled: number;
  cancel_reason: string | null;
  stalled_count: number;
  lease_owner: string | null;
  lease_expires_at: number | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export interface RecoveredJobs {
  requeued: string[];
  failed: string[];
}

export interface CancelRequestState {
  exists: boolean;
  owned: boolean;
  cancelled: boolean;
  cancelReason: string | null;
}

export type FailTransition =
  | { transition: "failed"; attempts: number }
  | { transition: "retrying"; attempts: number; runAt: number }
  | { transition: "lost" };

export interface QueueContext {
  db: Db;
  queueConfig: ResolvedQueueConfig;
  engine: IngestEngineLike;
  now: () => number;
  logger: LogSink;
  emitter: EventEmitter;
  retention: () => RetentionConfig;
}
