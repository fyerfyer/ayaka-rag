import type {
  IngestReport,
  JobCancelOutcome,
  JobRetryOutcome,
  JobSnapshot,
  WaitForJobOptions,
} from "../contracts/jobs.js";
import { InvalidArgumentError } from "../errors.js";
import { validateWaitOptions } from "./job-data.js";

interface OpenAwareService {
  assertOpen(): void;
}

interface JobHandleBackend {
  snapshot(id: string): Promise<JobSnapshot>;
  wait(id: string, options?: WaitForJobOptions): Promise<IngestReport>;
  cancel(id: string, reason?: string): Promise<JobCancelOutcome>;
  retry(id: string): Promise<JobRetryOutcome>;
}

export const JOB_HANDLE_CONSTRUCTION_TOKEN: unique symbol = Symbol(
  "ayaka-rag.JobHandle.construction",
);

export class JobHandle {
  readonly id: string;
  private readonly service: OpenAwareService;
  private readonly backend: JobHandleBackend;

  constructor(
    token: typeof JOB_HANDLE_CONSTRUCTION_TOKEN,
    service: OpenAwareService,
    backend: JobHandleBackend,
    id: string,
  ) {
    if (token !== JOB_HANDLE_CONSTRUCTION_TOKEN) {
      throw new InvalidArgumentError(
        "JobHandle cannot be constructed directly; obtain it from Rag.submitDocuments()",
      );
    }
    this.service = service;
    this.backend = backend;
    this.id = id;
  }

  async snapshot(): Promise<JobSnapshot> {
    this.service.assertOpen();
    return await this.backend.snapshot(this.id);
  }

  async wait(options?: WaitForJobOptions): Promise<IngestReport> {
    this.service.assertOpen();
    const parsed = validateWaitOptions<WaitForJobOptions>(options);
    return await this.backend.wait(this.id, parsed);
  }

  async cancel(reason?: string): Promise<JobCancelOutcome> {
    this.service.assertOpen();
    if (reason !== undefined) {
      if (typeof reason !== "string" || reason.trim().length === 0) {
        throw new InvalidArgumentError("cancel reason must be a non-empty string");
      }
    }
    return await this.backend.cancel(this.id, reason);
  }

  async retry(): Promise<JobRetryOutcome> {
    this.service.assertOpen();
    return await this.backend.retry(this.id);
  }
}
