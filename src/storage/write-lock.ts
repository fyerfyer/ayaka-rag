import path from "node:path";
import { IngestLockedError } from "../errors.js";
import { LockFile, type LockFileDeps } from "./file-lock.js";

type IngestWriteLockDeps = LockFileDeps;

export class IngestWriteLock {
  private readonly lock: LockFile;

  constructor(dataDir: string, deps: IngestWriteLockDeps = {}) {
    this.lock = new LockFile(path.join(path.resolve(dataDir), ".ingest.lock"), {
      label: "Ingest lock",
      deps,
      createConflictError: (message, options) =>
        new IngestLockedError(message, {
          ...(options?.owner === undefined ? {} : { owner: options.owner }),
          ...(options?.retryable === undefined ? {} : { retryable: options.retryable }),
          ...(options?.cause === undefined ? {} : { cause: options.cause }),
        }),
    });
  }

  async runExclusive<T>(owner: string, action: () => Promise<T>): Promise<T> {
    await this.lock.acquire(owner);
    let result: T | undefined;
    let actionError: unknown;
    let hasActionError = false;
    try {
      result = await action();
    } catch (error) {
      hasActionError = true;
      actionError = error;
    }
    let releaseError: unknown;
    try {
      await this.lock.release();
    } catch (error) {
      releaseError = error;
    }
    if (hasActionError) throw actionError;
    if (releaseError !== undefined) throw releaseError;
    return result as T;
  }
}
