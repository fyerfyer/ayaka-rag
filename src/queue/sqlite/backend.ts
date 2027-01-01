import { EventEmitter } from "node:events";
import type { ResolvedQueueConfig } from "../../config/index.js";
import type {
  IngestReport,
  JobCancelOutcome,
  JobRetryOutcome,
  JobSnapshot,
  WaitForJobOptions,
} from "../../contracts/jobs.js";
import { JobError } from "../../errors.js";
import type { IngestInput } from "../../ingestion/inputs.js";
import { type LogSink, sanitizeErrorMessage, writeDefaultLog } from "../../logging.js";
import type { Db } from "../../storage/sqlite.js";
import { CANCEL_REASON_PREFIX, DEFAULT_CANCEL_REASON, INGEST_JOB_NAME } from "../constants.js";
import { autoJobId, buildIngestJobData } from "../job-data.js";
import { parseIngestReportJson, parseJobProgressJson } from "../progress.js";
import type { IngestEngineLike } from "../worker-core.js";
import { toWaitError } from "./errors.js";
import { sweepOrphanedStagedInputs } from "./staged-sweep.js";
import { cancelJob, enqueueJob, getJob, retryJob } from "./store.js";
import type { RetentionConfig } from "./types.js";
import { waitForJob } from "./wait.js";
import { SqliteQueueWorker } from "./worker.js";

export interface SqliteQueueBackendOptions {
  db: Db;
  queueConfig: ResolvedQueueConfig;
  engine: IngestEngineLike;
  now?: () => number;
  logger?: LogSink;
}

export class SqliteQueueBackend {
  private readonly db: Db;
  private readonly queueConfig: ResolvedQueueConfig;
  private readonly engine: IngestEngineLike;
  private readonly logger: LogSink;
  private readonly now: () => number;
  private readonly emitter = new EventEmitter();
  private readonly waiters = new Set<(error: Error) => void>();
  private readonly worker: SqliteQueueWorker;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(options: SqliteQueueBackendOptions) {
    this.db = options.db;
    this.queueConfig = options.queueConfig;
    this.engine = options.engine;
    this.logger = options.logger ?? writeDefaultLog;
    this.now = options.now ?? Date.now;
    this.worker = new SqliteQueueWorker({
      db: this.db,
      queueConfig: this.queueConfig,
      engine: this.engine,
      now: this.now,
      logger: this.logger,
      emitter: this.emitter,
      retention: () => this.retention(),
    });
  }

  private sweepStagedSubmissions(): void {
    try {
      sweepOrphanedStagedInputs(this.db, this.engine);
    } catch (error) {
      try {
        this.logger({
          level: "error",
          scope: "queue",
          message: sanitizeErrorMessage(error),
          error,
        });
      } catch {
        // A faulty internal log sink must not break queue operations.
      }
    }
  }

  private retention(): RetentionConfig {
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
    await this.worker.ensureStarted();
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
    this.sweepStagedSubmissions();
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
    return waitForJob({
      db: this.db,
      emitter: this.emitter,
      waiters: this.waiters,
      pollIntervalMs: this.queueConfig.pollIntervalMs,
      id,
      options,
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
    this.sweepStagedSubmissions();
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
      try {
        await this.worker.close();
      } catch (error) {
        firstError = error;
      }
      this.emitter.removeAllListeners();
      if (firstError !== undefined) throw toWaitError(firstError);
    })();
    return this.closePromise;
  }
}
