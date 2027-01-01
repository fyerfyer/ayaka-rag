import { randomUUID } from "node:crypto";
import os from "node:os";
import { sanitizeErrorMessage } from "../../logging.js";
import { toWaitError } from "./errors.js";
import { processClaimedJob } from "./job-execution.js";
import { sweepOrphanedStagedInputs } from "./staged-sweep.js";
import { claimNextJob, recoverStalled } from "./store.js";
import type { QueueContext } from "./types.js";

export interface SqliteWorkerRuntime {
  ownerId: string;
  running: boolean;
  loopPromise: Promise<void>;
  stalledTimer: NodeJS.Timeout | null;
  wake: (() => void) | null;
  wakeListener: () => void;
}

export class SqliteQueueWorker {
  private readonly ctx: QueueContext;
  private runtime: SqliteWorkerRuntime | null = null;

  constructor(ctx: QueueContext) {
    this.ctx = ctx;
  }

  async ensureStarted(): Promise<void> {
    if (this.runtime !== null) return;
    const ctx = this.ctx;
    const onError = (error: Error): void => {
      try {
        ctx.logger({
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
    const sweepStagedInputs = (): void => {
      try {
        sweepOrphanedStagedInputs(ctx.db, ctx.engine);
      } catch (error) {
        onError(toWaitError(error));
      }
    };
    ctx.emitter.on("wake", wakeListener);

    try {
      const recovered = recoverStalled(
        ctx.db,
        { now: ctx.now(), maxStalledCount: ctx.queueConfig.maxStalledCount },
        ctx.retention(),
      );
      for (const id of [...recovered.requeued, ...recovered.failed]) {
        ctx.emitter.emit(`job:${id}`);
      }
      if (recovered.requeued.length > 0) ctx.emitter.emit("wake");
      sweepStagedInputs();
    } catch (error) {
      ctx.emitter.off("wake", wakeListener);
      throw toWaitError(error);
    }

    this.runtime = runtime;
    const runStalledScan = (): void => {
      try {
        const recovered = recoverStalled(
          ctx.db,
          { now: ctx.now(), maxStalledCount: ctx.queueConfig.maxStalledCount },
          ctx.retention(),
        );
        for (const id of [...recovered.requeued, ...recovered.failed]) {
          ctx.emitter.emit(`job:${id}`);
        }
        if (recovered.requeued.length > 0) ctx.emitter.emit("wake");
        sweepStagedInputs();
      } catch (error) {
        onError(toWaitError(error));
      }
    };
    runtime.stalledTimer = setInterval(runStalledScan, ctx.queueConfig.stalledIntervalMs);

    const loop = async (): Promise<void> => {
      while (runtime.running) {
        let claim: ReturnType<typeof claimNextJob>;
        try {
          claim = claimNextJob(
            ctx.db,
            {
              owner: runtime.ownerId,
              now: ctx.now(),
              lockDurationMs: ctx.queueConfig.lockDurationMs,
              maxStalledCount: ctx.queueConfig.maxStalledCount,
            },
            ctx.retention(),
          );
        } catch (error) {
          onError(toWaitError(error));
          await this.waitForWake(runtime, ctx.queueConfig.pollIntervalMs);
          continue;
        }
        for (const id of [...claim.recovered.requeued, ...claim.recovered.failed]) {
          ctx.emitter.emit(`job:${id}`);
        }
        if (claim.job === null) {
          await this.waitForWake(runtime, ctx.queueConfig.pollIntervalMs);
          continue;
        }
        try {
          await processClaimedJob(ctx, claim.job, runtime.ownerId, onError);
        } catch (error) {
          onError(toWaitError(error));
        } finally {
          sweepStagedInputs();
        }
      }
    };
    runtime.loopPromise = loop();
  }

  async close(): Promise<void> {
    const runtime = this.runtime;
    if (runtime === null) return;
    await this.closeWorker(runtime);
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
    this.ctx.emitter.off("wake", runtime.wakeListener);
    if (this.runtime === runtime) this.runtime = null;
    if (firstError !== undefined) throw toWaitError(firstError);
  }
}
