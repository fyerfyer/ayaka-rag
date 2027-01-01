import type { IngestReport, JobProgress } from "../../contracts/jobs.js";
import { JobError } from "../../errors.js";
import type { Db } from "../../storage/sqlite.js";
import { prepareCached } from "../../storage/statement-cache.js";
import { CANCEL_REASON_PREFIX, DEFAULT_CANCEL_REASON } from "../constants.js";
import {
  inImmediateTransaction,
  pruneJobs,
  recoverStalledInTx,
  runOp,
  selectRow,
} from "./store-internals.js";
import type {
  CancelRequestState,
  FailTransition,
  RecoveredJobs,
  RetentionConfig,
  SqliteJobRow,
} from "./types.js";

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
      prepareCached(
        db,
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
      const active = prepareCached(
        db,
        `SELECT id FROM ingest_jobs
           WHERE state = 'active' AND (lease_expires_at IS NULL OR lease_expires_at > ?)
           LIMIT 1`,
      ).get(input.now) as { id: string } | undefined;
      if (active !== undefined) {
        pruneJobs(db, retention);
        return { job: null, recovered };
      }
      const candidate = prepareCached(
        db,
        `SELECT id FROM ingest_jobs
           WHERE state IN ('waiting', 'delayed') AND run_at <= ?
           ORDER BY seq ASC LIMIT 1`,
      ).get(input.now) as { id: string } | undefined;
      if (candidate === undefined) {
        pruneJobs(db, retention);
        return { job: null, recovered };
      }
      prepareCached(
        db,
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
    const info = prepareCached(
      db,
      `UPDATE ingest_jobs
         SET lease_expires_at = ?
         WHERE id = ? AND state = 'active' AND lease_owner = ?`,
    ).run(input.now + input.lockDurationMs, input.id, input.owner);
    return info.changes > 0;
  });
}

export function readCancelRequest(
  db: Db,
  input: { id: string; owner: string },
): CancelRequestState {
  return runOp("readCancelRequest", () => {
    const row = prepareCached(
      db,
      "SELECT state, lease_owner, cancelled, cancel_reason FROM ingest_jobs WHERE id = ?",
    ).get(input.id) as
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
    const info = prepareCached(
      db,
      `UPDATE ingest_jobs SET progress_json = ?
         WHERE id = ? AND state = 'active' AND lease_owner = ?`,
    ).run(JSON.stringify(input.progress), input.id, input.owner);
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
      const info = prepareCached(
        db,
        `UPDATE ingest_jobs
           SET state = 'completed', result_json = ?, progress_json = ?, failed_reason = NULL,
               cancelled = 0, cancel_reason = NULL, finished_at = ?,
               lease_owner = NULL, lease_expires_at = NULL
           WHERE id = ? AND state = 'active' AND lease_owner = ?`,
      ).run(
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
        prepareCached(
          db,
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
      prepareCached(
        db,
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
        prepareCached(
          db,
          `UPDATE ingest_jobs
           SET cancelled = 1, cancel_reason = COALESCE(cancel_reason, ?)
           WHERE id = ? AND state = 'active'`,
        ).run(input.reason, input.id);
        return "requested";
      }
      const failedReason = `${CANCEL_REASON_PREFIX}${input.reason}`;
      prepareCached(
        db,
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
      prepareCached(
        db,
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
