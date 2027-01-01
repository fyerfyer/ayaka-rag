import { JobError } from "../../errors.js";
import { errorMessage } from "../../logging.js";
import { CANCEL_REASON_PREFIX, DEFAULT_CANCEL_REASON } from "../constants.js";
import { parseIngestJobData } from "../job-data.js";
import { type ExecuteIngestJobResult, executeIngestJob } from "../worker-core.js";
import { toWaitError } from "./errors.js";
import { completeJob, failJob, readCancelRequest, renewLease, updateJobProgress } from "./store.js";
import type { QueueContext, SqliteJobRow } from "./types.js";

export async function processClaimedJob(
  ctx: QueueContext,
  job: SqliteJobRow,
  owner: string,
  onError: (error: Error) => void,
): Promise<void> {
  const id = job.id;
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
      const ok = renewLease(ctx.db, {
        id,
        owner,
        now: ctx.now(),
        lockDurationMs: ctx.queueConfig.lockDurationMs,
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
    Math.max(10, Math.floor(ctx.queueConfig.lockDurationMs / 2)),
  );

  let cancelBusy = false;
  let cancelErrorKey: string | null = null;
  const checkCancel = (): void => {
    if (cancelBusy || controller.signal.aborted) return;
    cancelBusy = true;
    try {
      const req = readCancelRequest(ctx.db, { id, owner });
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
  ctx.emitter.on(`cancel:${id}`, cancelListener);
  const cancelTimer = setInterval(checkCancel, ctx.queueConfig.cancelPollIntervalMs);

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
      engine: ctx.engine,
      signal: controller.signal,
      onProgress: (progress) => {
        try {
          const ok = updateJobProgress(ctx.db, { id, owner, progress });
          if (!ok) abortLeaseLost();
          else ctx.emitter.emit(`job:${id}`);
        } catch (error) {
          onError(toWaitError(error));
        }
      },
      onError,
    });
  } finally {
    clearInterval(cancelTimer);
    clearInterval(heartbeatTimer);
    ctx.emitter.off(`cancel:${id}`, cancelListener);
  }

  if (leaseLost) {
    // Lease was lost: never write a terminal state owned by this attempt; stalled recovery requeues.
    ctx.emitter.emit(`job:${id}`);
    return;
  }
  const now = ctx.now();
  if (result.status === "completed") {
    const ok = completeJob(
      ctx.db,
      { id, owner, result: result.report, progress: result.finalProgress, now },
      ctx.retention(),
    );
    if (ok) {
      // Cleanup is intentionally gated on persisted completion: if the lease/owner was
      // lost, the job may be requeued and its staged inputs are still needed for retry.
      const parsed = parseIngestJobData(rawData);
      if (parsed.success) {
        ctx.engine.cleanupStagedInputs?.(parsed.data.entries);
      }
    } else {
      onError(
        new JobError(`Job ${id} completed but lease was lost before persistence`, {
          code: "queue_error",
          jobId: id,
        }),
      );
    }
    ctx.emitter.emit(`job:${id}`);
    return;
  }
  if (result.cancelled) {
    const reason = result.failedReason.startsWith(CANCEL_REASON_PREFIX)
      ? result.failedReason.slice(CANCEL_REASON_PREFIX.length)
      : DEFAULT_CANCEL_REASON;
    const transition = failJob(
      ctx.db,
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
      ctx.retention(),
    );
    if (transition.transition === "lost") {
      onError(
        new JobError(`Job ${id} cancellation could not be persisted (lease lost)`, {
          code: "queue_error",
          jobId: id,
        }),
      );
    }
    ctx.emitter.emit(`job:${id}`);
    return;
  }
  const transition = failJob(
    ctx.db,
    {
      id,
      owner,
      cancelled: false,
      retryable: result.retryable,
      failedReason: result.failedReason,
      progress: result.finalProgress,
      now,
    },
    ctx.retention(),
  );
  if (transition.transition === "lost") {
    onError(
      new JobError(`Job ${id} failure could not be persisted (lease lost)`, {
        code: "queue_error",
        jobId: id,
      }),
    );
  }
  ctx.emitter.emit(`job:${id}`);
}
