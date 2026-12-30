import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import os from "node:os";
import type { ResolvedQueueConfig } from "../config/index.js";
import { AyakaRagError, JobError } from "../errors.js";
import type { IngestInput } from "../ingestion/inputs.js";
import { errorMessage, type LogSink, sanitizeErrorMessage, writeDefaultLog } from "../logging.js";
import type {
  IngestReport,
  JobCancelOutcome,
  JobProgress,
  JobRetryOutcome,
  JobSnapshot,
  WaitForJobOptions,
} from "../models.js";
import type { Db } from "../storage/sqlite.js";
import { CANCEL_REASON_PREFIX, DEFAULT_CANCEL_REASON, INGEST_JOB_NAME } from "./constants.js";
import { autoJobId, buildIngestJobData, parseIngestJobData } from "./job-data.js";
import { jobErrorMessage, parseIngestReportJson, parseJobProgressJson } from "./progress.js";
import {
  cancelJob,
  claimNextJob,
  completeJob,
  enqueueJob,
  failJob,
  getJob,
  readCancelRequest,
  recoverStalled,
  renewLease,
  retryJob,
  type SqliteJobRow,
  updateJobProgress,
} from "./sqlite-store.js";
import {
  type ExecuteIngestJobResult,
  executeIngestJob,
  type IngestEngineLike,
} from "./worker-core.js";

interface SqliteQueueBackendOptions {
  db: Db;
  queueConfig: ResolvedQueueConfig;
  engine: IngestEngineLike;
  now?: () => number;
  logger?: LogSink;
}

interface SqliteWorkerRuntime {
  ownerId: string;
  running: boolean;
  loopPromise: Promise<void>;
  stalledTimer: NodeJS.Timeout | null;
  wake: (() => void) | null;
  wakeListener: () => void;
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(String(error));
}

function toWaitError(error: unknown): Error {
  if (error instanceof AyakaRagError) return error;
  return new JobError(`Queue wait failed: ${errorMessage(error)}`, {
    code: "queue_error",
    cause: error,
  });
}

export class SqliteQueueBackend {
  private readonly db: Db;
  private readonly queueConfig: ResolvedQueueConfig;
  private readonly engine: IngestEngineLike;
  private readonly now: () => number;
  private readonly logger: LogSink;
  private readonly emitter = new EventEmitter();
  private readonly waiters = new Set<(error: Error) => void>();
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private workerRuntime: SqliteWorkerRuntime | null = null;

  constructor(options: SqliteQueueBackendOptions) {
    this.db = options.db;
    this.queueConfig = options.queueConfig;
    this.engine = options.engine;
    this.now = options.now ?? Date.now;
    this.logger = options.logger ?? writeDefaultLog;
  }

  private retention(): { keepCompleted: number; keepFailed: number } {
    return {
      keepCompleted: this.queueConfig.keepCompleted,
      keepFailed: this.queueConfig.keepFailed,
    };
  }

  private assertNotClosed(): void {
    if (this.closed) {
      throw new JobError("Queue is closed", {
        code: "queue_closed",
        retryable: false,
      });
    }
  }

  async ensureWorkerStarted(): Promise<void> {
    this.assertNotClosed();
    if (this.workerRuntime !== null) return;
    const onError = (error: Error): void => {
      try {
        this.logger({
          level: "error",
          scope: "queue",
          message: sanitizeErrorMessage(error),
          error,
        });
      } catch {
        // A faulty internal log sink must not break worker loops or timers.
      }
    };
    const ownerId = `sqlite:${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
    const wakeListener = (): void => {
      runtime.wake?.();
    };
    const runtime: SqliteWorkerRuntime = {
      ownerId,
      running: true,
      loopPromise: Promise.resolve(),
      stalledTimer: null,
      wake: null,
      wakeListener,
    };
    this.emitter.on("wake", wakeListener);

    try {
      const recovered = recoverStalled(
        this.db,
        { now: this.now(), maxStalledCount: this.queueConfig.maxStalledCount },
        this.retention(),
      );
      for (const id of [...recovered.requeued, ...recovered.failed]) {
        this.emitter.emit(`job:${id}`);
      }
      if (recovered.requeued.length > 0) this.emitter.emit("wake");
    } catch (error) {
      this.emitter.off("wake", wakeListener);
      throw toWaitError(error);
    }

    this.workerRuntime = runtime;
    const runStalledScan = (): void => {
      try {
        const recovered = recoverStalled(
          this.db,
          { now: this.now(), maxStalledCount: this.queueConfig.maxStalledCount },
          this.retention(),
        );
        for (const id of [...recovered.requeued, ...recovered.failed]) {
          this.emitter.emit(`job:${id}`);
        }
        if (recovered.requeued.length > 0) this.emitter.emit("wake");
      } catch (error) {
        onError(toWaitError(error));
      }
    };
    runtime.stalledTimer = setInterval(runStalledScan, this.queueConfig.stalledIntervalMs);

    const loop = async (): Promise<void> => {
      while (runtime.running) {
        let claim: ReturnType<typeof claimNextJob>;
        try {
          claim = claimNextJob(
            this.db,
            {
              owner: runtime.ownerId,
              now: this.now(),
              lockDurationMs: this.queueConfig.lockDurationMs,
              maxStalledCount: this.queueConfig.maxStalledCount,
            },
            this.retention(),
          );
        } catch (error) {
          onError(toWaitError(error));
          await this.waitForWake(runtime, this.queueConfig.pollIntervalMs);
          continue;
        }
        for (const id of [...claim.recovered.requeued, ...claim.recovered.failed]) {
          this.emitter.emit(`job:${id}`);
        }
        if (claim.job === null) {
          await this.waitForWake(runtime, this.queueConfig.pollIntervalMs);
          continue;
        }
        try {
          await this.processClaimedJob(claim.job, runtime, onError);
        } catch (error) {
          onError(toWaitError(error));
        }
      }
    };
    runtime.loopPromise = loop();
  }

  async submit(request: { entries: IngestInput[]; force: boolean }): Promise<{ id: string }> {
    this.assertNotClosed();
    const id = autoJobId();
    const data = buildIngestJobData(request.entries, request.force);
    const { created } = enqueueJob(
      this.db,
      {
        id,
        name: INGEST_JOB_NAME,
        dataJson: JSON.stringify(data),
        maxAttempts: this.queueConfig.attempts,
        backoffDelayMs: this.queueConfig.backoffDelayMs,
        now: this.now(),
      },
      this.retention(),
    );
    if (!created) {
      throw new JobError(`SQLite queue job id collision for ${id}`, {
        code: "queue_error",
        retryable: false,
      });
    }
    this.emitter.emit("wake");
    this.emitter.emit(`job:${id}`);
    return { id };
  }

  async snapshot(id: string): Promise<JobSnapshot> {
    this.assertNotClosed();
    const row = getJob(this.db, id);
    if (row === null) {
      return {
        id,
        state: "unknown",
        attemptsMade: 0,
        maxAttempts: 0,
        progress: null,
        result: null,
        failedReason: null,
        cancelled: false,
      };
    }
    const progress = row.progressJson === null ? null : parseJobProgressJson(row.progressJson, id);
    let result: IngestReport | null = null;
    if (row.state === "completed") {
      result = parseIngestReportJson(row.resultJson, id);
    }
    const failedReason = row.state === "failed" ? (row.failedReason ?? "") : null;
    const cancelled =
      row.state === "failed" &&
      (row.cancelled || (failedReason?.startsWith(CANCEL_REASON_PREFIX) ?? false));
    return {
      id,
      state: row.state,
      attemptsMade: row.attempts,
      maxAttempts: row.maxAttempts,
      progress,
      result,
      failedReason,
      cancelled,
    };
  }

  wait(id: string, options: WaitForJobOptions = {}): Promise<IngestReport> {
    this.assertNotClosed();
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
        this.emitter.off(`job:${id}`, wakeListener);
        this.waiters.delete(waiterReject);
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
          const row = getJob(this.db, id);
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

      this.emitter.on(`job:${id}`, wakeListener);
      this.waiters.add(waiterReject);
      pollTimer = setInterval(() => {
        void check();
      }, this.queueConfig.pollIntervalMs);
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

  async cancel(id: string, reason?: string): Promise<JobCancelOutcome> {
    this.assertNotClosed();
    const reasonText = (reason ?? DEFAULT_CANCEL_REASON).trim() || DEFAULT_CANCEL_REASON;
    const outcome = cancelJob(
      this.db,
      { id, reason: reasonText, now: this.now() },
      this.retention(),
    );
    if (outcome === "removed") {
      this.emitter.emit("wake");
      this.emitter.emit(`cancel:${id}`);
      this.emitter.emit(`job:${id}`);
    } else if (outcome === "requested") {
      this.emitter.emit(`cancel:${id}`);
      this.emitter.emit(`job:${id}`);
    }
    return outcome;
  }

  async retry(id: string): Promise<JobRetryOutcome> {
    this.assertNotClosed();
    const outcome = retryJob(this.db, { id, now: this.now() });
    if (outcome === "requeued") {
      this.emitter.emit("wake");
      this.emitter.emit(`job:${id}`);
    }
    return outcome;
  }

  private waitForWake(runtime: SqliteWorkerRuntime, timeoutMs: number): Promise<void> {
    if (!runtime.running) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (runtime.wake === finish) runtime.wake = null;
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      runtime.wake = finish;
    });
  }

  private async closeWorker(runtime: SqliteWorkerRuntime): Promise<void> {
    runtime.running = false;
    const wake = runtime.wake;
    wake?.();
    if (runtime.stalledTimer !== null) {
      clearInterval(runtime.stalledTimer);
      runtime.stalledTimer = null;
    }
    let firstError: unknown;
    try {
      await runtime.loopPromise;
    } catch (error) {
      firstError = error;
    }
    this.emitter.off("wake", runtime.wakeListener);
    if (this.workerRuntime === runtime) this.workerRuntime = null;
    if (firstError !== undefined) throw toWaitError(firstError);
  }

  private async processClaimedJob(
    job: SqliteJobRow,
    runtime: SqliteWorkerRuntime,
    onError: (error: Error) => void,
  ): Promise<void> {
    const id = job.id;
    const owner = runtime.ownerId;
    const controller = new AbortController();
    let leaseLost = false;
    const abortLeaseLost = (): void => {
      if (leaseLost) return;
      leaseLost = true;
      onError(
        new JobError(`Job ${id} lease lost; discarding local attempt`, {
          code: "queue_error",
          retryable: false,
          jobId: id,
        }),
      );
      controller.abort("lease lost");
    };

    let heartbeatBusy = false;
    let heartbeatErrorKey: string | null = null;
    const heartbeat = (): void => {
      if (heartbeatBusy) return;
      heartbeatBusy = true;
      try {
        const ok = renewLease(this.db, {
          id,
          owner,
          now: this.now(),
          lockDurationMs: this.queueConfig.lockDurationMs,
        });
        if (!ok) abortLeaseLost();
        heartbeatErrorKey = null;
      } catch (error) {
        const wrapped = toWaitError(error);
        const key = errorMessage(wrapped);
        if (key !== heartbeatErrorKey) {
          heartbeatErrorKey = key;
          onError(wrapped);
        }
      } finally {
        heartbeatBusy = false;
      }
    };
    const heartbeatTimer = setInterval(
      heartbeat,
      Math.max(10, Math.floor(this.queueConfig.lockDurationMs / 2)),
    );

    let cancelBusy = false;
    let cancelErrorKey: string | null = null;
    const checkCancel = (): void => {
      if (cancelBusy || controller.signal.aborted) return;
      cancelBusy = true;
      try {
        const req = readCancelRequest(this.db, { id, owner });
        cancelErrorKey = null;
        if (!req.exists || !req.owned) {
          abortLeaseLost();
        } else if (req.cancelled) {
          controller.abort(req.cancelReason ?? DEFAULT_CANCEL_REASON);
        }
      } catch (error) {
        const wrapped = toWaitError(error);
        const key = errorMessage(wrapped);
        if (key !== cancelErrorKey) {
          cancelErrorKey = key;
          onError(wrapped);
        }
      } finally {
        cancelBusy = false;
      }
    };
    const cancelListener = (): void => {
      checkCancel();
    };
    this.emitter.on(`cancel:${id}`, cancelListener);
    const cancelTimer = setInterval(checkCancel, this.queueConfig.cancelPollIntervalMs);

    let rawData: unknown = null;
    try {
      rawData = JSON.parse(job.dataJson);
    } catch (error) {
      onError(
        new JobError(`Job ${id} has corrupt data JSON`, {
          code: "queue_error",
          jobId: id,
          cause: error,
        }),
      );
      rawData = null;
    }

    let result: ExecuteIngestJobResult;
    try {
      checkCancel();
      result = await executeIngestJob({
        jobId: id,
        jobName: job.name,
        rawData,
        engine: this.engine,
        signal: controller.signal,
        onProgress: (progress) => {
          try {
            const ok = updateJobProgress(this.db, { id, owner, progress });
            if (!ok) abortLeaseLost();
            else this.emitter.emit(`job:${id}`);
          } catch (error) {
            onError(toWaitError(error));
          }
        },
        onError,
      });
    } finally {
      clearInterval(cancelTimer);
      clearInterval(heartbeatTimer);
      this.emitter.off(`cancel:${id}`, cancelListener);
    }

    if (leaseLost) {
      // Lease was lost: never write a terminal state owned by this attempt; stalled recovery requeues.
      this.emitter.emit(`job:${id}`);
      return;
    }
    const now = this.now();
    if (result.status === "completed") {
      const ok = completeJob(
        this.db,
        { id, owner, result: result.report, progress: result.finalProgress, now },
        this.retention(),
      );
      if (ok) {
        // Cleanup is intentionally gated on persisted completion: if the lease/owner was
        // lost, the job may be requeued and its staged inputs are still needed for retry.
        const parsed = parseIngestJobData(rawData);
        if (parsed.success) {
          this.engine.cleanupStagedInputs?.(parsed.data.entries);
        }
      } else {
        onError(
          new JobError(`Job ${id} completed but lease was lost before persistence`, {
            code: "queue_error",
            jobId: id,
          }),
        );
      }
      this.emitter.emit(`job:${id}`);
      return;
    }
    if (result.cancelled) {
      const reason = result.failedReason.startsWith(CANCEL_REASON_PREFIX)
        ? result.failedReason.slice(CANCEL_REASON_PREFIX.length)
        : DEFAULT_CANCEL_REASON;
      const transition = failJob(
        this.db,
        {
          id,
          owner,
          cancelled: true,
          cancelReason: reason,
          retryable: false,
          failedReason: result.failedReason,
          progress: result.finalProgress,
          now,
        },
        this.retention(),
      );
      if (transition.transition === "lost") {
        onError(
          new JobError(`Job ${id} cancellation could not be persisted (lease lost)`, {
            code: "queue_error",
            jobId: id,
          }),
        );
      }
      this.emitter.emit(`job:${id}`);
      return;
    }
    const transition = failJob(
      this.db,
      {
        id,
        owner,
        cancelled: false,
        retryable: result.retryable,
        failedReason: result.failedReason,
        progress: result.finalProgress,
        now,
      },
      this.retention(),
    );
    if (transition.transition === "lost") {
      onError(
        new JobError(`Job ${id} failure could not be persisted (lease lost)`, {
          code: "queue_error",
          jobId: id,
        }),
      );
    }
    this.emitter.emit(`job:${id}`);
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      const waiters = [...this.waiters];
      this.waiters.clear();
      for (const reject of waiters) {
        reject(
          new JobError("Queue is closed", {
            code: "queue_closed",
            retryable: false,
          }),
        );
      }
      let firstError: unknown;
      const runtime = this.workerRuntime;
      if (runtime !== null) {
        try {
          await this.closeWorker(runtime);
        } catch (error) {
          firstError = error;
        }
      }
      this.emitter.removeAllListeners();
      if (firstError !== undefined) throw toWaitError(firstError);
    })();
    return this.closePromise;
  }
}
