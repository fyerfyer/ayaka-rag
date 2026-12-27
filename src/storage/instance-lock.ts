import path from "node:path";
import { RagLockedError } from "../errors.js";
import { LockFile, type LockFileDeps } from "./file-lock.js";

export class RagInstanceLock {
  private readonly lock: LockFile;

  constructor(dataDir: string, deps: LockFileDeps = {}) {
    this.lock = new LockFile(path.join(path.resolve(dataDir), ".rag.lock"), {
      label: "Rag instance lock",
      deps,
      createConflictError: (message, options) =>
        new RagLockedError(message, {
          ...(options?.owner === undefined ? {} : { owner: options.owner }),
          ...(options?.cause === undefined ? {} : { cause: options.cause }),
        }),
    });
  }

  async acquire(owner: string): Promise<void> {
    await this.lock.acquire(owner);
  }

  async release(): Promise<void> {
    await this.lock.release();
  }
}
