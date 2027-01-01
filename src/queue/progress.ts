import { z } from "zod";
import type { IngestItemReport, IngestReport, JobProgress } from "../contracts/jobs.js";
import type { IngestEvent } from "../domain/ingest.js";
import { JobError } from "../errors.js";
import { clipText } from "../logging.js";
import { CANCEL_REASON_PREFIX } from "./constants.js";

const STAGES = [
  "queued",
  "discover",
  "parse",
  "normalize",
  "chunk",
  "embed",
  "upsert",
  "commit",
  "completed",
  "failed",
  "cancelled",
] as const;

const JobProgressSchema = z
  .object({
    stage: z.enum(STAGES),
    completed: z.number().int().min(0),
    total: z.number().int().min(0),
    percent: z.number().min(0).max(100),
    currentPath: z.string().optional(),
    stageCompleted: z.number().int().min(0).optional(),
    stageTotal: z.number().int().min(0).optional(),
  })
  .strict();

export class IngestProgressTracker {
  private stage: JobProgress["stage"] = "queued";
  private completed = 0;
  private total = 0;
  private currentPath: string | undefined;
  private stageCompleted: number | undefined;
  private stageTotal: number | undefined;

  current(): JobProgress {
    const percent =
      this.total > 0 ? Math.min(100, Math.floor((this.completed / this.total) * 100)) : 0;
    const progress: JobProgress = {
      stage: this.stage,
      completed: this.completed,
      total: this.total,
      percent,
    };
    if (this.currentPath !== undefined) progress.currentPath = this.currentPath;
    if (this.stageCompleted !== undefined) progress.stageCompleted = this.stageCompleted;
    if (this.stageTotal !== undefined) progress.stageTotal = this.stageTotal;
    return progress;
  }

  onEvent(event: IngestEvent): JobProgress {
    switch (event.type) {
      case "discover":
        this.stage = "discover";
        this.total = event.total;
        this.completed = 0;
        this.currentPath = undefined;
        this.stageCompleted = undefined;
        this.stageTotal = undefined;
        break;
      case "file": {
        if (event.status === "started") {
          this.stage = event.stage;
          this.currentPath = event.path;
          this.stageCompleted = undefined;
          this.stageTotal = undefined;
        } else {
          this.completed = Math.min(this.total, this.completed + 1);
          this.currentPath = event.path;
          this.stageCompleted = undefined;
          this.stageTotal = undefined;
        }
        break;
      }
      case "progress":
        this.stage = event.stage;
        this.stageCompleted = event.completed;
        this.stageTotal = event.total;
        break;
    }
    return this.current();
  }

  markCompleted(): JobProgress {
    this.stage = "completed";
    this.completed = this.total;
    this.stageCompleted = undefined;
    this.stageTotal = undefined;
    return {
      stage: "completed",
      completed: this.total,
      total: this.total,
      percent: 100,
      ...(this.currentPath === undefined ? {} : { currentPath: this.currentPath }),
    };
  }

  markFailed(): JobProgress {
    this.stage = "failed";
    this.stageCompleted = undefined;
    this.stageTotal = undefined;
    return this.current();
  }

  markCancelled(): JobProgress {
    this.stage = "cancelled";
    this.stageCompleted = undefined;
    this.stageTotal = undefined;
    return this.current();
  }
}

export function parseJobProgress(value: unknown): JobProgress | null {
  if (value === undefined || value === null || typeof value === "number") return null;
  const parsed = JobProgressSchema.safeParse(value);
  if (!parsed.success) {
    throw new JobError("Invalid job progress payload", { code: "queue_error" });
  }
  return parsed.data;
}

export function parseJobProgressJson(raw: string, jobId?: string): JobProgress | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (error) {
    throw new JobError(`Job ${jobId ?? "<unknown>"} has corrupt progress JSON`, {
      code: "queue_error",
      cause: error,
    });
  }
  return parseJobProgress(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseItem(value: unknown): IngestItemReport {
  if (
    !isRecord(value) ||
    typeof value.path !== "string" ||
    !["ingested", "skipped", "failed"].includes(String(value.status))
  ) {
    throw new JobError("Invalid job result item payload", { code: "queue_error" });
  }
  return value as unknown as IngestItemReport;
}

export function parseIngestReport(value: unknown): IngestReport {
  if (!isRecord(value)) {
    throw new JobError("Invalid job result payload", { code: "queue_error" });
  }
  const { total, ingested, skipped, failed, items, indexVersion } = value;
  if (
    typeof total !== "number" ||
    typeof ingested !== "number" ||
    typeof skipped !== "number" ||
    typeof failed !== "number" ||
    !Number.isInteger(total) ||
    !Number.isInteger(ingested) ||
    !Number.isInteger(skipped) ||
    !Number.isInteger(failed) ||
    total < 0 ||
    ingested < 0 ||
    skipped < 0 ||
    failed < 0 ||
    !Array.isArray(items) ||
    (indexVersion !== null && typeof indexVersion !== "string")
  ) {
    throw new JobError("Invalid job result payload", { code: "queue_error" });
  }
  return {
    total,
    ingested,
    skipped,
    failed,
    items: items.map(parseItem),
    indexVersion,
  };
}

export function parseIngestReportJson(raw: string | null, jobId: string): IngestReport {
  if (raw === null) {
    throw new JobError(`Job ${jobId} completed without a result`, { code: "queue_error" });
  }
  try {
    return parseIngestReport(JSON.parse(raw));
  } catch (error) {
    if (error instanceof JobError) throw error;
    throw new JobError(`Job ${jobId} has corrupt result JSON`, {
      code: "queue_error",
      cause: error,
    });
  }
}

export function jobErrorMessage(jobId: string, cancelled: boolean, failedReason: string): string {
  const rawReason =
    cancelled && failedReason.startsWith(CANCEL_REASON_PREFIX)
      ? failedReason.slice(CANCEL_REASON_PREFIX.length)
      : failedReason;
  const reason = clipText(rawReason, 500);
  return cancelled ? `Job ${jobId} cancelled: ${reason}` : `Job ${jobId} failed: ${reason}`;
}
