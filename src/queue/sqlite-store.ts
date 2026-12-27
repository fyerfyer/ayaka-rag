import { JobError } from "../errors.js";
import { errorMessage } from "../logging.js";
import type { IngestReport, JobProgress } from "../models.js";
import type { Db } from "../storage/sqlite.js";
import { CANCEL_REASON_PREFIX, DEFAULT_CANCEL_REASON, STALLED_FATAL_REASON } from "./constants.js";

type SqliteJobState = "waiting" | "delayed" | "active" | "completed" | "failed";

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

interface RetentionConfig {
  keepCompleted: number;
  keepFailed: number;
}

interface RawJobRow {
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

function isSqliteBusy(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  const message = errorMessage(error).toLowerCase();
  return (
    (typeof code === "string" &&
      (code.startsWith("SQLITE_BUSY") || code.startsWith("SQLITE_LOCKED"))) ||
    message.includes("database is locked") ||
    message.includes("database table is locked")
  );
}

function runOp<T>(action: string, fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof JobError) throw error;
    throw new JobError(`SQLite queue operation ${action} failed: ${errorMessage(error)}`, {
      code: "queue_error",
      retryable: isSqliteBusy(error),
      cause: error,
    });
  }
}

function inImmediateTransaction<T>(db: Db, fn: () => T): T {
  return db.transaction(fn).immediate();
}

function mapRow(row: RawJobRow): SqliteJobRow {
  const state = row.state;
  if (
    state !== "waiting" &&
    state !== "delayed" &&
    state !== "active" &&
    state !== "completed" &&
    state !== "failed"
  ) {
    throw new JobError(`SQLite queue row ${row.id} has invalid state ${state}`, {
      code: "queue_error",
    });
  }
  return {
    seq: row.seq,
    id: row.id,
    name: row.name,
    dataJson: row.data_json,
    state,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    backoffDelayMs: row.backoff_delay_ms,
    runAt: row.run_at,
    progressJson: row.progress_json,
    resultJson: row.result_json,
    failedReason: row.failed_reason,
    cancelled: row.cancelled !== 0,
    cancelReason: row.cancel_reason,
    stalledCount: row.stalled_count,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function selectRow(db: Db, id: string): SqliteJobRow | null {
  const row = db.prepare("SELECT * FROM ingest_jobs WHERE id = ?").get(id) as RawJobRow | undefined;
  return row === undefined ? null : mapRow(row);
}

function pruneJobs(db: Db, retention: RetentionConfig): number {
  let removed = 0;
  for (const [state, keep] of [
    ["completed", retention.keepCompleted],
    ["failed", retention.keepFailed],
  ] as const) {
    if (keep <= 0) {
      removed += db.prepare("DELETE FROM ingest_jobs WHERE state = ?").run(state).changes;
    } else {
      removed += db
        .prepare(
          `DELETE FROM ingest_jobs
           WHERE state = ? AND seq NOT IN (
             SELECT seq FROM ingest_jobs WHERE state = ? ORDER BY seq DESC LIMIT ?
           )`,
        )
        .run(state, state, keep).changes;
    }
  }
  return removed;
}

interface RecoveredJobs {
  requeued: string[];
  failed: string[];
}

function recoverStalledInTx(db: Db, now: number, maxStalledCount: number): RecoveredJobs {
  const rows = db
    .prepare(
      `SELECT id, stalled_count FROM ingest_jobs
       WHERE state = 'active' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
       ORDER BY seq ASC`,
    )
    .all(now) as Array<{ id: string; stalled_count: number }>;
  const recovered: RecoveredJobs = { requeued: [], failed: [] };
  for (const row of rows) {
    const nextCount = row.stalled_count + 1;
    if (nextCount > maxStalledCount) {
      db.prepare(
        `UPDATE ingest_jobs
         SET state = 'failed', cancelled = 0, cancel_reason = NULL, failed_reason = ?,
             stalled_count = ?, finished_at = ?, lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ?`,
      ).run(STALLED_FATAL_REASON, nextCount, now, row.id);
      recovered.failed.push(row.id);
    } else {
      db.prepare(
        `UPDATE ingest_jobs
         SET state = 'waiting', run_at = ?, stalled_count = ?, failed_reason = NULL,
             lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ?`,
      ).run(now, nextCount, row.id);
      recovered.requeued.push(row.id);
    }
  }
  return recovered;
}

export function enqueueJob(
  db: Db,
  input: {
    id: string;
    name: string;
    dataJson: string;
    maxAttempts: number;
    backoffDelayMs: number;
    now: number;
  },
  retention: RetentionConfig,
): { row: SqliteJobRow; created: boolean } {
  return runOp("enqueue", () =>
    inImmediateTransaction(db, () => {
      const existing = selectRow(db, input.id);
      if (existing !== null) return { row: existing, created: false };
      db.prepare(
        `INSERT INTO ingest_jobs
           (id, name, data_json, state, attempts, max_attempts, backoff_delay_ms, run_at,
            progress_json, result_json, failed_reason, cancelled, cancel_reason,
            stalled_count, lease_owner, lease_expires_at, created_at, started_at, finished_at)
         VALUES (?, ?, ?, 'waiting', 0, ?, ?, ?, NULL, NULL, NULL, 0, NULL, 0, NULL, NULL, ?, NULL, NULL)`,
      ).run(
        input.id,
        input.name,
        input.dataJson,
        input.maxAttempts,
        input.backoffDelayMs,
        input.now,
        input.now,
      );
      pruneJobs(db, retention);
      const row = selectRow(db, input.id);
      if (row === null) {
        throw new JobError(`SQLite queue failed to read job ${input.id} after insert`, {
          code: "queue_error",
        });
      }
      return { row, created: true };
    }),
  );
}

export function getJob(db: Db, id: string): SqliteJobRow | null {
  return runOp("get", () => selectRow(db, id));
}

export function recoverStalled(
  db: Db,
  input: { now: number; maxStalledCount: number },
  retention: RetentionConfig,
): RecoveredJobs {
  return runOp("recoverStalled", () =>
    inImmediateTransaction(db, () => {
      const recovered = recoverStalledInTx(db, input.now, input.maxStalledCount);
      pruneJobs(db, retention);
      return recovered;
    }),
  );
}

export function claimNextJob(
  db: Db,
  input: { owner: string; now: number; lockDurationMs: number; maxStalledCount: number },
  retention: RetentionConfig,
): { job: SqliteJobRow | null; recovered: RecoveredJobs } {
  return runOp("claim", () =>
    inImmediateTransaction(db, () => {
      const recovered = recoverStalledInTx(db, input.now, input.maxStalledCount);
      const active = db
        .prepare(
          `SELECT id FROM ingest_jobs
           WHERE state = 'active' AND (lease_expires_at IS NULL OR lease_expires_at > ?)
           LIMIT 1`,
        )
        .get(input.now) as { id: string } | undefined;
      if (active !== undefined) {
        pruneJobs(db, retention);
        return { job: null, recovered };
      }
      const candidate = db
        .prepare(
          `SELECT id FROM ingest_jobs
           WHERE state IN ('waiting', 'delayed') AND run_at <= ?
           ORDER BY seq ASC LIMIT 1`,
        )
        .get(input.now) as { id: string } | undefined;
      if (candidate === undefined) {
        pruneJobs(db, retention);
        return { job: null, recovered };
      }
      db.prepare(
        `UPDATE ingest_jobs
         SET state = 'active', lease_owner = ?, lease_expires_at = ?,
             started_at = COALESCE(started_at, ?)
         WHERE id = ?`,
      ).run(input.owner, input.now + input.lockDurationMs, input.now, candidate.id);
      const job = selectRow(db, candidate.id);
      if (job === null) {
        throw new JobError(`SQLite queue failed to read claimed job ${candidate.id}`, {
          code: "queue_error",
        });
      }
      pruneJobs(db, retention);
      return { job, recovered };
    }),
  );
}

export function renewLease(
  db: Db,
  input: { id: string; owner: string; now: number; lockDurationMs: number },
): boolean {
  return runOp("renewLease", () => {
    const info = db
      .prepare(
        `UPDATE ingest_jobs
         SET lease_expires_at = ?
         WHERE id = ? AND state = 'active' AND lease_owner = ?`,
      )
      .run(input.now + input.lockDurationMs, input.id, input.owner);
    return info.changes > 0;
  });
}

interface CancelRequestState {
  exists: boolean;
  owned: boolean;
  cancelled: boolean;
  cancelReason: string | null;
}

export function readCancelRequest(
  db: Db,
  input: { id: string; owner: string },
): CancelRequestState {
  return runOp("readCancelRequest", () => {
    const row = db
      .prepare("SELECT state, lease_owner, cancelled, cancel_reason FROM ingest_jobs WHERE id = ?")
      .get(input.id) as
      | {
          state: string;
          lease_owner: string | null;
          cancelled: number;
          cancel_reason: string | null;
        }
      | undefined;
    if (row === undefined) {
      return { exists: false, owned: false, cancelled: false, cancelReason: null };
    }
    return {
      exists: true,
      owned: row.state === "active" && row.lease_owner === input.owner,
      cancelled: row.cancelled !== 0,
      cancelReason: row.cancel_reason,
    };
  });
}

export function updateJobProgress(
  db: Db,
  input: { id: string; owner: string; progress: JobProgress },
): boolean {
  return runOp("updateProgress", () => {
    const info = db
      .prepare(
        `UPDATE ingest_jobs SET progress_json = ?
         WHERE id = ? AND state = 'active' AND lease_owner = ?`,
      )
      .run(JSON.stringify(input.progress), input.id, input.owner);
    return info.changes > 0;
  });
}

export function completeJob(
  db: Db,
  input: {
    id: string;
    owner: string;
    result: IngestReport;
    progress: JobProgress;
    now: number;
  },
  retention: RetentionConfig,
): boolean {
  return runOp("complete", () =>
    inImmediateTransaction(db, () => {
      const info = db
        .prepare(
          `UPDATE ingest_jobs
           SET state = 'completed', result_json = ?, progress_json = ?, failed_reason = NULL,
               cancelled = 0, cancel_reason = NULL, finished_at = ?,
               lease_owner = NULL, lease_expires_at = NULL
           WHERE id = ? AND state = 'active' AND lease_owner = ?`,
        )
        .run(
          JSON.stringify(input.result),
          JSON.stringify(input.progress),
          input.now,
          input.id,
          input.owner,
        );
      if (info.changes === 0) return false;
      pruneJobs(db, retention);
      return true;
    }),
  );
}

type FailTransition =
  | { transition: "failed"; attempts: number }
  | { transition: "retrying"; attempts: number; runAt: number }
  | { transition: "lost" };

export function failJob(
  db: Db,
  input: {
    id: string;
    owner: string;
    cancelled: boolean;
    cancelReason?: string | null;
    retryable: boolean;
    failedReason: string;
    progress: JobProgress;
    now: number;
  },
  retention: RetentionConfig,
): FailTransition {
  return runOp("fail", () =>
    inImmediateTransaction(db, () => {
      const row = selectRow(db, input.id);
      if (row === null || row.state !== "active" || row.leaseOwner !== input.owner) {
        return { transition: "lost" };
      }
      const attempts = row.attempts + 1;
      const progressJson = JSON.stringify(input.progress);
      const effectiveCancelled = input.cancelled || row.cancelled;
      if (effectiveCancelled || !input.retryable || attempts >= row.maxAttempts) {
        const reason = effectiveCancelled
          ? (input.cancelReason ?? row.cancelReason ?? DEFAULT_CANCEL_REASON)
          : null;
        const failedReason =
          effectiveCancelled && !input.failedReason.startsWith(CANCEL_REASON_PREFIX)
            ? `${CANCEL_REASON_PREFIX}${reason}`
            : input.failedReason;
        db.prepare(
          `UPDATE ingest_jobs
           SET state = 'failed', attempts = ?, failed_reason = ?, cancelled = ?,
               cancel_reason = ?, progress_json = ?, finished_at = ?,
               lease_owner = NULL, lease_expires_at = NULL
           WHERE id = ? AND state = 'active' AND lease_owner = ?`,
        ).run(
          attempts,
          failedReason,
          effectiveCancelled ? 1 : 0,
          reason,
          progressJson,
          input.now,
          input.id,
          input.owner,
        );
        pruneJobs(db, retention);
        return { transition: "failed", attempts };
      }
      const delay = row.backoffDelayMs * 2 ** Math.max(0, attempts - 1);
      const runAt = input.now + delay;
      db.prepare(
        `UPDATE ingest_jobs
         SET state = 'delayed', attempts = ?, run_at = ?, failed_reason = NULL,
             cancelled = 0, cancel_reason = NULL, progress_json = ?,
             lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ? AND state = 'active' AND lease_owner = ?`,
      ).run(attempts, runAt, progressJson, input.id, input.owner);
      return { transition: "retrying", attempts, runAt };
    }),
  );
}

export function cancelJob(
  db: Db,
  input: { id: string; reason: string; now: number },
  retention: RetentionConfig,
): "removed" | "requested" | "already_finished" {
  return runOp("cancel", () =>
    inImmediateTransaction(db, () => {
      const row = selectRow(db, input.id);
      if (row === null || row.state === "completed" || row.state === "failed") {
        return "already_finished";
      }
      if (row.state === "active") {
        db.prepare(
          `UPDATE ingest_jobs
           SET cancelled = 1, cancel_reason = COALESCE(cancel_reason, ?)
           WHERE id = ? AND state = 'active'`,
        ).run(input.reason, input.id);
        return "requested";
      }
      const failedReason = `${CANCEL_REASON_PREFIX}${input.reason}`;
      db.prepare(
        `UPDATE ingest_jobs
         SET state = 'failed', cancelled = 1, cancel_reason = ?, failed_reason = ?,
             finished_at = ?, lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ? AND state IN ('waiting', 'delayed')`,
      ).run(input.reason, failedReason, input.now, input.id);
      pruneJobs(db, retention);
      return "removed";
    }),
  );
}

export function retryJob(db: Db, input: { id: string; now: number }): "requeued" | "not_failed" {
  return runOp("retry", () =>
    inImmediateTransaction(db, () => {
      const row = selectRow(db, input.id);
      if (row === null || row.state !== "failed") return "not_failed";
      db.prepare(
        `UPDATE ingest_jobs
         SET state = 'waiting', attempts = 0, stalled_count = 0, cancelled = 0,
             cancel_reason = NULL, failed_reason = NULL, result_json = NULL,
             progress_json = NULL, started_at = NULL, finished_at = NULL,
             run_at = ?, lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ? AND state = 'failed'`,
      ).run(input.now, input.id);
      return "requeued";
    }),
  );
}
