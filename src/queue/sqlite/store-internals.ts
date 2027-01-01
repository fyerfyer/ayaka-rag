import { JobError } from "../../errors.js";
import { errorMessage } from "../../logging.js";
import type { Db } from "../../storage/sqlite.js";
import { prepareCached } from "../../storage/statement-cache.js";
import { STALLED_FATAL_REASON } from "../constants.js";
import type { RawJobRow, RecoveredJobs, RetentionConfig, SqliteJobRow } from "./types.js";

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

export function runOp<T>(action: string, fn: () => T): T {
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

export function inImmediateTransaction<T>(db: Db, fn: () => T): T {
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

export function selectRow(db: Db, id: string): SqliteJobRow | null {
  const row = prepareCached(db, "SELECT * FROM ingest_jobs WHERE id = ?").get(id) as
    | RawJobRow
    | undefined;
  return row === undefined ? null : mapRow(row);
}

export function pruneJobs(db: Db, retention: RetentionConfig): number {
  let removed = 0;
  for (const [state, keep] of [
    ["completed", retention.keepCompleted],
    ["failed", retention.keepFailed],
  ] as const) {
    if (keep <= 0) {
      removed += prepareCached(db, "DELETE FROM ingest_jobs WHERE state = ?").run(state).changes;
    } else {
      removed += prepareCached(
        db,
        `DELETE FROM ingest_jobs
           WHERE state = ? AND seq NOT IN (
             SELECT seq FROM ingest_jobs WHERE state = ? ORDER BY seq DESC LIMIT ?
           )`,
      ).run(state, state, keep).changes;
    }
  }
  return removed;
}

export function recoverStalledInTx(db: Db, now: number, maxStalledCount: number): RecoveredJobs {
  const rows = prepareCached(
    db,
    `SELECT id, stalled_count FROM ingest_jobs
       WHERE state = 'active' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
       ORDER BY seq ASC`,
  ).all(now) as Array<{ id: string; stalled_count: number }>;
  const recovered: RecoveredJobs = { requeued: [], failed: [] };
  for (const row of rows) {
    const nextCount = row.stalled_count + 1;
    if (nextCount > maxStalledCount) {
      prepareCached(
        db,
        `UPDATE ingest_jobs
         SET state = 'failed', cancelled = 0, cancel_reason = NULL, failed_reason = ?,
             stalled_count = ?, finished_at = ?, lease_owner = NULL, lease_expires_at = NULL
         WHERE id = ?`,
      ).run(STALLED_FATAL_REASON, nextCount, now, row.id);
      recovered.failed.push(row.id);
    } else {
      prepareCached(
        db,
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
