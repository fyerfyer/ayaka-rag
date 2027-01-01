import type { EventEmitter } from "node:events";
import type { IngestReport, JobProgress, WaitForJobOptions } from "../../contracts/jobs.js";
import { JobError } from "../../errors.js";
import type { Db } from "../../storage/sqlite.js";
import { CANCEL_REASON_PREFIX } from "../constants.js";
import { jobErrorMessage, parseIngestReportJson, parseJobProgressJson } from "../progress.js";
import { toWaitError } from "./errors.js";
import { getJob } from "./store.js";
import type { SqliteJobRow } from "./types.js";

function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(String(error));
}

export function waitForJob(input: {
  db: Db;
  emitter: EventEmitter;
  waiters: Set<(error: Error) => void>;
  pollIntervalMs: number;
  id: string;
  options: WaitForJobOptions;
}): Promise<IngestReport> {
  const { db, emitter, waiters, pollIntervalMs, id, options } = input;
  return new Promise<IngestReport>((resolve, reject) => {
    let settled = false;
    let lastProgressKey: string | null = null;
    let checking = false;
    let checkAgain = false;
    let pollTimer: NodeJS.Timeout | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;

    const wakeListener = (): void => {
      void check();
    };

    const waiterReject = (error: Error): void => {
      settleReject(error);
    };

    const cleanup = (): void => {
      if (pollTimer !== null) clearInterval(pollTimer);
      if (timeoutTimer !== null) clearTimeout(timeoutTimer);
      pollTimer = null;
      timeoutTimer = null;
      emitter.off(`job:${id}`, wakeListener);
      waiters.delete(waiterReject);
    };

    const settleResolve = (report: IngestReport): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(report);
    };

    const settleReject = (error: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };

    const deliverProgress = (progress: JobProgress | null): boolean => {
      if (progress === null) return true;
      const key = JSON.stringify(progress);
      if (key === lastProgressKey) return true;
      lastProgressKey = key;
      if (options.onProgress !== undefined) {
        try {
          options.onProgress(progress);
        } catch (error) {
          settleReject(toError(error));
          return false;
        }
      }
      return true;
    };

    const settleFromRow = (row: SqliteJobRow): void => {
      const progress =
        row.progressJson === null ? null : parseJobProgressJson(row.progressJson, id);
      if (!deliverProgress(progress) || settled) return;
      if (row.state === "completed") {
        settleResolve(parseIngestReportJson(row.resultJson, id));
        return;
      }
      if (row.state === "failed") {
        const cancelled =
          row.cancelled || (row.failedReason?.startsWith(CANCEL_REASON_PREFIX) ?? false);
        const message = jobErrorMessage(id, cancelled, row.failedReason ?? "");
        settleReject(
          cancelled
            ? new JobError(message, {
                code: "job_cancelled",
                retryable: false,
                jobId: id,
                attemptsMade: row.attempts,
              })
            : new JobError(message, {
                code: "job_failed",
                retryable: false,
                jobId: id,
                attemptsMade: row.attempts,
              }),
        );
      }
    };

    const check = async (): Promise<void> => {
      if (settled) return;
      if (checking) {
        checkAgain = true;
        return;
      }
      checking = true;
      try {
        const row = getJob(db, id);
        if (row === null) {
          settleReject(
            new JobError(`Job ${id} not found`, {
              code: "job_not_found",
              retryable: false,
              jobId: id,
            }),
          );
          return;
        }
        settleFromRow(row);
      } catch (error) {
        settleReject(toWaitError(error));
      } finally {
        checking = false;
        if (checkAgain && !settled) {
          checkAgain = false;
          void check();
        }
      }
    };

    emitter.on(`job:${id}`, wakeListener);
    waiters.add(waiterReject);
    pollTimer = setInterval(() => {
      void check();
    }, pollIntervalMs);
    if (options.timeoutMs !== undefined) {
      timeoutTimer = setTimeout(() => {
        settleReject(
          new JobError(`Job ${id} did not finish within ${options.timeoutMs}ms`, {
            code: "wait_timeout",
            retryable: true,
            jobId: id,
          }),
        );
      }, options.timeoutMs);
    }
    void check();
  });
}
